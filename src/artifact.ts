export * as Artifact from "./artifact"

import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { lstatSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs"
import path from "node:path"
import { Data, Effect, Option, Schema } from "effect"
import { HttpClientError, HttpClientResponse } from "effect/http"
import { ArtifactApp } from "./artifact-app"
import { ConsoleClient } from "./console-client"
import { Contract } from "./contract"
import { ConsoleCredentials } from "./credentials"
import type { ConsoleStore } from "./store"

// Publishes a local folder to the workspace's artifacts in three steps, as OpenCode's Console plugin does:
// `POST /api/artifacts/prepare` answers which files the Console doesn't have yet, each of those goes up as
// `PUT /api/artifacts/blobs/:sha256`, and `PUT /api/artifacts/:slug` publishes the manifest. A re-share uploads only
// the files that changed. A pull reads a revision's manifest and fetches the files it doesn't carry inline. The wire
// shapes are in `contract.ts`.

const TRANSFERS = 4
// Console's limits and slug rules (`packages/schema/src/artifact.ts`), checked here so a share it would refuse stops
// before any upload.
const MAX_SLUG = 54
const MAX_FILE_BYTES = 25 * 1024 * 1024
const MAX_BYTES = 100 * 1024 * 1024
const MAX_FILES = 500
const MIN_TTL_SECONDS = 3600
const MAX_TTL_SECONDS = 365 * 86_400

/** What stopped a command, in words for the person or agent that ran it. */
export class Failed extends Data.TaggedError("Artifact.Failed")<{ readonly message: string }> {}

/**
 * The folder's files to share. An app (an `artifact.json` or a Wrangler project, `ArtifactApp`) shares its assets as
 * files and its server bundle and migrations as server files; any other folder needs an index.html or an index.md and
 * shares every file. Dotfiles are skipped, and Console's limits hold.
 */
export function collect(
  folder: string,
  name?: string,
  options: { readonly build?: boolean; readonly run?: ArtifactApp.Run } = {},
) {
  const root = path.resolve(folder)
  const app = ArtifactApp.read(root, options)
  const listed =
    app?.files ?? ArtifactApp.listFiles(root).map((file) => ({ path: file, absolutePath: path.join(root, file) }))
  const page = ["index.html", "index.md"].find((file) => listed.some((one) => one.path === file))
  if (!page && app === undefined) throw new Failed({ message: `${root} has no index.html or index.md` })
  if (listed.length > MAX_FILES)
    throw new Failed({ message: `The folder has ${listed.length} files; keep a share to ${MAX_FILES}` })
  const all = [...listed, ...(app?.serverFiles ?? [])]
  const sizes = all.map((file) => statSync(file.absolutePath).size)
  const big = all.find((_, index) => sizes[index]! > MAX_FILE_BYTES)
  if (big) throw new Failed({ message: `${big.path} is over 25 MB, the per-file limit` })
  const total = sizes.reduce((sum, size) => sum + size, 0)
  if (total > MAX_BYTES)
    throw new Failed({ message: `The folder is ${(total / 1024 / 1024).toFixed(1)} MB; keep a share under 100 MB` })
  const read = (file: ArtifactApp.File) => {
    const bytes = readFileSync(file.absolutePath)
    return { path: file.path, bytes, sha256: sha256(bytes) }
  }
  const files = listed.map(read)
  const shared = {
    slug: slugify(name ?? path.basename(root)),
    files,
    serverFiles: (app?.serverFiles ?? []).map(read),
    manifest: app?.manifest,
  }
  if (!page) return { ...shared, title: undefined }
  const text = files.find((file) => file.path === page)!.bytes.toString("utf8")
  // An HTML page's `<title>`; a Markdown page's first `# heading`, its emphasis and code marks dropped.
  const title = (
    page === "index.html"
      ? text.match(/<title[^>]*>([^<]*)<\/title>/i)?.[1]
      : text.match(/^# +(.+?)[ #]*$/m)?.[1]?.replace(/[*_`]/g, "")
  )
    ?.slice(0, 200)
    .trim()
  return { ...shared, title: title || undefined }
}

// Lowercase letters, digits and single dashes, as Console names an artifact.
function slugify(name: string) {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, MAX_SLUG)
    .replace(/-+$/, "")
  if (!slug) throw new Failed({ message: "Pass --name with letters, digits and dashes" })
  return slug
}

/** `12h`, `7d` or `2w`, in seconds, up to the year Console keeps an artifact at most. */
function ttlSeconds(ttl: string) {
  const match = /^(\d+)([hdw])$/.exec(ttl)
  const seconds = match ? Number(match[1]) * (match[2] === "h" ? 3600 : match[2] === "d" ? 86_400 : 604_800) : 0
  if (seconds < MIN_TTL_SECONDS || seconds > MAX_TTL_SECONDS)
    throw new Failed({ message: "--ttl takes 1h to 365d in hours, days or weeks, like 7d" })
  return seconds
}

/**
 * Where the folder's git checkout says the share came from: its `origin` remote without anything that could be a
 * secret, its branch and its commit. Nothing outside git.
 */
function source(folder: string) {
  const git = (...args: string[]) => {
    const result = spawnSync("git", ["-C", folder, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] })
    return result.status === 0 ? result.stdout.trim() || undefined : undefined
  }
  const remote = git("config", "--get", "remote.origin.url")
  const repo = remote === undefined ? undefined : remoteOf(remote)
  const branch = git("symbolic-ref", "--quiet", "--short", "HEAD")
  const commitSha = git("rev-parse", "--verify", "--quiet", "HEAD")
  const claims = { ...(repo ? { repo } : {}), ...(branch ? { branch } : {}), ...(commitSha ? { commitSha } : {}) }
  return Object.keys(claims).length === 0 ? undefined : claims
}

const REMOTE_PROTOCOLS = new Set(["https:", "http:", "ssh:", "git:", "git+ssh:", "git+https:"])

/**
 * A git remote as Console keeps one (`remoteOf` in its `packages/schema/src/artifact.ts`), so no credential leaves the
 * machine: a remote helper's `<helper>::` dropped, a URL's user, password, query and fragment cleared, an scp-style
 * remote's user dropped. Anything else, such as a local path, is undefined.
 */
export function remoteOf(repo: string) {
  const remote = repo.replace(/^[A-Za-z][A-Za-z0-9+.-]*::/, "")
  const url = URL.parse(remote)
  if (url !== null && url.host !== "" && REMOTE_PROTOCOLS.has(url.protocol)) {
    url.username = ""
    url.password = ""
    url.search = ""
    url.hash = ""
    return url.toString()
  }
  return /^(?:[^/]+@)?([A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+:[^\s?#]+)$/.exec(remote)?.[1]
}

/**
 * Shares `folder` as the workspace artifact `name` (the folder's name by default), uploading only the files the Console
 * doesn't have yet. Sharing over someone else's artifact of the same name needs `replace`.
 */
export const share = Effect.fnUntraced(function* (
  store: ConsoleStore.Info,
  folder: string,
  options: {
    readonly name?: string | undefined
    readonly ttl?: string | undefined
    readonly replace?: boolean
    /** Who opens a new one; the workspace's default when absent. An update keeps the one it has. */
    readonly visibility?: typeof Contract.ArtifactVisibility.Type | undefined
    /** Runs a Wrangler project's build and bundling, its own code, first. */
    readonly build?: boolean
  } = {},
) {
  const collected = yield* attempt(() => ({
    ...collect(folder, options.name, { build: options.build === true }),
    ttl: options.ttl === undefined ? undefined : ttlSeconds(options.ttl),
    source: source(folder),
  }))
  const credential = yield* signedIn(store)
  const replace = options.replace ? { replace: true } : {}
  const manifest = collected.manifest === undefined ? {} : { manifest: collected.manifest }
  const sized = (file: { readonly path: string; readonly sha256: string; readonly bytes: Uint8Array }) => ({
    path: file.path,
    sha256: file.sha256,
    bytes: file.bytes.length,
  })
  const prepared = yield* call(
    credential,
    "POST",
    "/api/artifacts/prepare",
    {
      slug: collected.slug,
      files: collected.files.map(sized),
      ...(collected.serverFiles.length === 0 ? {} : { serverFiles: collected.serverFiles.map(sized) }),
      ...manifest,
      ...(options.visibility === undefined ? {} : { visibility: options.visibility }),
      ...replace,
    } satisfies typeof Contract.ArtifactPrepare.Type,
    collected.slug,
  ).pipe(Effect.flatMap(HttpClientResponse.schemaBodyJson(Contract.ArtifactPrepared)), Effect.scoped)
  const missing = new Set(prepared.missing)
  // Console names a default only for a new artifact; an update keeps the visibility it has.
  const visibility =
    options.visibility ??
    (Schema.is(Contract.ArtifactVisibility)(prepared.defaultVisibility) ? prepared.defaultVisibility : undefined)
  // Two files with the same bytes upload once.
  const uploads = [
    ...new Map([...collected.files, ...collected.serverFiles].map((file) => [file.sha256, file])).values(),
  ].filter((file) => missing.has(file.sha256))
  yield* Effect.forEach(
    uploads,
    (file) =>
      call(credential, "PUT", `/api/artifacts/blobs/${file.sha256}`, file.bytes, collected.slug).pipe(Effect.scoped),
    { concurrency: TRANSFERS, discard: true },
  )
  const published = yield* call(
    credential,
    "PUT",
    `/api/artifacts/${collected.slug}`,
    {
      ...(collected.title ? { title: collected.title } : {}),
      files: collected.files.map((file) => ({ path: file.path, sha256: file.sha256 })),
      ...(collected.ttl === undefined ? {} : { ttlSeconds: collected.ttl }),
      ...(collected.source ? { source: collected.source } : {}),
      ...(collected.serverFiles.length === 0
        ? {}
        : { serverFiles: collected.serverFiles.map((file) => ({ path: file.path, sha256: file.sha256 })) }),
      ...manifest,
      ...(visibility === undefined ? {} : { visibility }),
      ...replace,
    } satisfies typeof Contract.ArtifactPublish.Type,
    collected.slug,
  ).pipe(Effect.flatMap(HttpClientResponse.schemaBodyJson(Contract.ArtifactPublished)), Effect.scoped)
  const shown = published.visibility ?? "private"
  return {
    ...published,
    // A Console before apps says none, and keeps every artifact private.
    visibility: shown,
    // Its own address, where it's served: for server code or a public artifact; a private page opens in Console.
    appUrl: collected.manifest?.server !== undefined || shown === "public" ? published.originUrl : undefined,
    files: collected.files.length,
    uploaded: uploads.length,
  }
})

/** An app's secrets by name, which its sharer and the workspace's owners and admins manage. */
export const secrets = Effect.fnUntraced(function* (store: ConsoleStore.Info, name: string) {
  const slug = yield* attempt(() => slugify(name))
  const listed = yield* call(
    yield* signedIn(store, true),
    "GET",
    `/api/artifacts/${slug}/secrets`,
    undefined,
    slug,
    `No artifact named ${slug}`,
  ).pipe(Effect.flatMap(HttpClientResponse.schemaBodyJson(Contract.ArtifactSecrets)), Effect.scoped)
  return listed.secrets
})

/** Sets an app's secret, which its server code reads on `env`, on its live Worker too. */
export const setSecret = Effect.fnUntraced(function* (
  store: ConsoleStore.Info,
  name: string,
  secret: string,
  value: string,
) {
  const slug = yield* attempt(() => slugify(name))
  const valid = yield* attempt(() => secretName(secret))
  return yield* call(
    yield* signedIn(store, true),
    "PUT",
    `/api/artifacts/${slug}/secrets/${valid}`,
    { value },
    slug,
    `No artifact named ${slug}`,
  ).pipe(Effect.flatMap(HttpClientResponse.schemaBodyJson(Contract.ArtifactSecret)), Effect.scoped)
})

export const deleteSecret = Effect.fnUntraced(function* (store: ConsoleStore.Info, name: string, secret: string) {
  const slug = yield* attempt(() => slugify(name))
  const valid = yield* attempt(() => secretName(secret))
  yield* call(
    yield* signedIn(store, true),
    "DELETE",
    `/api/artifacts/${slug}/secrets/${valid}`,
    undefined,
    slug,
    `No artifact named ${slug}`,
  ).pipe(Effect.scoped)
  return { deleted: valid }
})

/** What an app's server code logged in the last `since` (`30m`, `6h`; an hour by default, a day at most), newest first. */
export const logs = Effect.fnUntraced(function* (store: ConsoleStore.Info, name: string, since?: string) {
  const slug = yield* attempt(() => slugify(name))
  const minutes = since === undefined ? undefined : yield* attempt(() => sinceMinutes(since))
  const read = yield* call(
    yield* signedIn(store),
    "GET",
    `/api/artifacts/${slug}/logs${minutes === undefined ? "" : `?minutes=${minutes}`}`,
    undefined,
    slug,
    `No artifact named ${slug}`,
  ).pipe(Effect.flatMap(HttpClientResponse.schemaBodyJson(Contract.ArtifactLogs)), Effect.scoped)
  return read.logs
})

function secretName(name: string) {
  if (!/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(name))
    throw new Failed({ message: "A secret's name is a JavaScript identifier, such as API_KEY" })
  return name
}

/** `30m` or `6h`, in minutes, up to the day Console reads logs back. */
function sinceMinutes(since: string) {
  const match = /^(\d+)([mh])$/.exec(since)
  const minutes = match ? Number(match[1]) * (match[2] === "h" ? 60 : 1) : 0
  if (minutes < 1 || minutes > 24 * 60) throw new Failed({ message: "--since takes 1m to 24h, like 30m or 6h" })
  return minutes
}

/** The workspace's live artifacts. */
export const list = Effect.fnUntraced(function* (store: ConsoleStore.Info) {
  const listed = yield* call(yield* signedIn(store), "GET", "/api/artifacts").pipe(
    Effect.flatMap(HttpClientResponse.schemaBodyJson(Contract.ArtifactList)),
    Effect.scoped,
  )
  return listed.artifacts
})

/** Deletes the artifact `name`, which its creator and the workspace's owners and admins may do. */
export const remove = Effect.fnUntraced(function* (store: ConsoleStore.Info, name: string) {
  const slug = yield* attempt(() => slugify(name))
  yield* call(
    yield* signedIn(store),
    "DELETE",
    `/api/artifacts/${slug}`,
    undefined,
    slug,
    `No artifact named ${slug}`,
  ).pipe(Effect.scoped)
  return { deleted: slug }
})

/**
 * Writes revision `revision` of the artifact `name` (its latest by default) into `dir`, `./<name>` by default, which
 * must be new or empty unless `force`. Every file's bytes must match the manifest's digest before any is written, and
 * a path that would leave `dir` or pass through a symlink stops the pull.
 */
export const pull = Effect.fnUntraced(function* (
  store: ConsoleStore.Info,
  name: string,
  options: {
    readonly dir?: string | undefined
    readonly revision?: string | undefined
    readonly force?: boolean
  } = {},
) {
  const slug = yield* attempt(() => slugify(name))
  const root = path.resolve(options.dir ?? slug)
  const revision = options.revision
  yield* attempt(() => {
    if (revision !== undefined && !/^[1-9]\d*$/.test(revision))
      throw new Failed({ message: "--revision takes a revision number, like 3" })
    if (!options.force) empty(root)
  })
  const credential = yield* signedIn(store)
  const missing = revision === undefined ? `No artifact named ${slug}` : `${slug} has no revision ${revision}`
  const listed = yield* call(
    credential,
    "GET",
    `/api/artifacts/${slug}/files${revision === undefined ? "" : `?revision=${revision}`}`,
    undefined,
    slug,
    missing,
  ).pipe(Effect.flatMap(HttpClientResponse.schemaBodyJson(Contract.ArtifactFiles)), Effect.scoped)
  const unsafe = listed.files.find((file) => !isSafePath(file.path))
  if (unsafe) return yield* new Failed({ message: `Refusing to write ${JSON.stringify(unsafe.path)}, outside ${root}` })
  const files = yield* Effect.forEach(
    listed.files,
    Effect.fnUntraced(function* (file) {
      // Inline text is the file's bytes when it encodes back to the same digest; otherwise fetch the bytes themselves.
      const inline = file.text === undefined ? undefined : new TextEncoder().encode(file.text)
      if (inline && sha256(inline) === file.sha256) return { path: file.path, bytes: inline }
      const bytes = yield* call(
        credential,
        "GET",
        `/api/artifacts/${slug}/blobs/${file.sha256}?revision=${listed.revision}`,
        undefined,
        slug,
        missing,
      ).pipe(
        Effect.flatMap((response) => response.arrayBuffer),
        Effect.map((buffer) => new Uint8Array(buffer)),
        Effect.scoped,
      )
      if (sha256(bytes) !== file.sha256)
        return yield* new Failed({ message: `${file.path} doesn't match its SHA-256; nothing was written` })
      return { path: file.path, bytes }
    }),
    { concurrency: TRANSFERS },
  )
  yield* attempt(() => files.forEach((file) => write(root, file.path, file.bytes)))
  return { slug, revision: listed.revision, dir: root, files: files.map((file) => file.path) }
})

const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex")

// Relative, with no `.` or `..` segment, backslash or control character, so it can only name a file under the folder.
function isSafePath(file: string) {
  return (
    !/[\p{Cc}\\]/u.test(file) &&
    !path.posix.isAbsolute(file) &&
    !path.win32.isAbsolute(file) &&
    file.split("/").every((segment) => segment !== "" && segment !== "." && segment !== "..")
  )
}

function empty(root: string) {
  const stat = statSync(root, { throwIfNoEntry: false })
  if (stat === undefined) return
  if (!stat.isDirectory()) throw new Failed({ message: `${root} isn't a folder` })
  if (readdirSync(root).length > 0) throw new Failed({ message: `${root} isn't empty; pass --force to write into it` })
}

// Writes one file under `root`, creating its folders, and stops at a symlink anywhere on the way rather than follow it.
function write(root: string, file: string, bytes: Uint8Array) {
  mkdirSync(root, { recursive: true })
  const target = file.split("/").reduce((parent, segment, index, segments) => {
    const next = path.join(parent, segment)
    const stat = lstatSync(next, { throwIfNoEntry: false })
    if (stat?.isSymbolicLink()) throw new Failed({ message: `Refusing to write ${file} through the symlink ${next}` })
    if (index < segments.length - 1 && stat === undefined) mkdirSync(next)
    return next
  }, root)
  writeFileSync(target, bytes)
}

// A folder that can't be read, or input the Console would refuse anyway, stops the command before any request.
function attempt<A>(body: () => A) {
  return Effect.try({
    try: body,
    catch: (error) =>
      error instanceof Failed ? error : new Failed({ message: error instanceof Error ? error.message : String(error) }),
  })
}

/** The caller's credential; with `device`, their own sign-in alone, as Console takes an app's secrets from no key. */
const signedIn = Effect.fnUntraced(function* (store: ConsoleStore.Info, device = false) {
  const credential = yield* ConsoleCredentials.fresh(store, device)
  if (credential) return credential
  return yield* new Failed({
    message: device
      ? "An app's secrets take your own sign-in, never an API key. Run `npx @opencode/console login` first."
      : "Not signed in. Run `npx @opencode/console login` or set OPENCODE_API_KEY.",
  })
})

// The response when the Console took the request, otherwise what it said. `slug` names the artifact a 403 or 409 is
// about, and `notFound` is what a 404 means; without it, a 404 means the workspace has artifacts off.
function call(
  credential: ConsoleClient.Credential,
  method: "GET" | "POST" | "PUT" | "DELETE",
  path: string,
  body?: unknown,
  slug?: string,
  notFound?: string,
) {
  return ConsoleClient.send(credential, method, path, body).pipe(
    Effect.mapError((error) =>
      error instanceof HttpClientError.HttpClientError && error.reason._tag === "TransportError"
        ? new Failed({
            message: transportFailure(error.reason, method === "PUT" && path.startsWith("/api/artifacts/blobs/")),
          })
        : error,
    ),
    Effect.flatMap((response) =>
      response.status < 300
        ? Effect.succeed(response)
        : refused(response, method, slug, notFound, /^\/api\/artifacts\/[^/]+\/(secrets|logs)\b/.test(path)),
    ),
  )
}

/** The message for a request whose connection failed before OpenCode Console answered. */
export function transportFailure(error: HttpClientError.TransportError, resume: boolean) {
  const cause = causeText(error.cause)
  const retry = resume
    ? "check your network or proxy and try again. Files already uploaded are kept, so share again to resume."
    : "check your network or proxy and try again."
  return `${stripUrlSecrets(error.message)}${cause === undefined ? "" : `: ${cause}`}. OpenCode Console didn't answer (no HTTP status); ${retry}`
}

function causeText(cause: unknown): string | undefined {
  const details: Array<{
    readonly code?: string | undefined
    readonly name?: string | undefined
    readonly message?: string | undefined
  }> = []
  const seen = new Set<object>()
  const visit = (value: unknown, depth: number) => {
    if (depth > 5 || typeof value !== "object" || value === null || seen.has(value)) return
    seen.add(value)
    const detail = causeDetail(value)
    if (detail !== undefined) details.push(detail)
    if ("cause" in value) visit(value.cause, depth + 1)
    if ("errors" in value && Array.isArray(value.errors)) for (const item of value.errors) visit(item, depth + 1)
  }
  visit(cause, 0)
  if (details.length === 0) return typeof cause === "string" ? cleanCause(cause) : undefined
  const first = details[0]!
  const code = first.code?.trim()
  const message = first.message?.trim()
  const name = first.name !== undefined && first.name !== "Error" && first.name !== "TypeError" ? first.name : undefined
  const named = (text: string) => (name === undefined || text.includes(name) ? text : `${name}: ${text}`)
  const text =
    message === undefined || message === ""
      ? (code ?? name)
      : code !== undefined && !message.toUpperCase().includes(code.toUpperCase())
        ? named(`${code}: ${message}`)
        : named(message)
  return text === undefined ? undefined : cleanCause(text)
}

function causeDetail(value: object) {
  const code = "code" in value && typeof value.code === "string" && value.code !== "" ? value.code : undefined
  const message =
    "message" in value && typeof value.message === "string" && value.message !== "" ? value.message : undefined
  const name = "name" in value && typeof value.name === "string" && value.name !== "" ? value.name : undefined
  if (code === undefined && (message === undefined || message.toLowerCase() === "fetch failed")) return undefined
  return { code, name, message }
}

function cleanCause(text: string) {
  const firstLine = text.split(/\r?\n/, 1)[0] ?? ""
  return stripUrlSecrets(firstLine)
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi, "$1 REDACTED")
    .replace(
      /\b([A-Za-z0-9_-]*(?:token|secret|password|api[-_]?key)[A-Za-z0-9_-]*)\s*([:=])\s*[^\s,;]+/gi,
      "$1$2REDACTED",
    )
    .replace(/\s+/g, " ")
    .replace(/\s*For more information.*$/i, "")
    .trim()
    .replace(/[.?!]+$/, "")
    .slice(0, 180)
}

function stripUrlSecrets(text: string) {
  return text.replace(/\bhttps?:\/\/[^\s"'<>)]+/gi, (url) => url.replace(/\/\/[^/@\s]*@/, "//").replace(/[?#].*$/, ""))
}

function refused(
  response: HttpClientResponse.HttpClientResponse,
  method: string,
  slug: string | undefined,
  notFound: string | undefined,
  // An app's secrets and logs, which only its sharer and the workspace's owners and admins manage.
  manage: boolean,
) {
  return HttpClientResponse.schemaBodyJson(Contract.ArtifactProblem)(response).pipe(
    Effect.option,
    Effect.flatMap((problem) => {
      const body = Option.getOrUndefined(problem)
      const message =
        body?._tag === "ArtifactOwned"
          ? `${slug} belongs to ${body.owner}; pick another --name or pass --replace`
          : body?._tag === "ArtifactMissing"
            ? "OpenCode Console no longer has some of the files it just took; share again"
            : (body?.message ??
              (response.status === 403 && method === "DELETE"
                ? `Only the person who shared ${slug}, or a workspace owner or admin, can delete it`
                : response.status === 403 && manage
                  ? `Only the person who shared ${slug}, or a workspace owner or admin, can manage its secrets and logs`
                  : response.status !== 404
                    ? `OpenCode Console answered ${response.status}`
                    : (notFound ?? "Artifacts are off for this OpenCode Console workspace")))
      return Effect.fail(new Failed({ message }))
    }),
  )
}
