import { afterEach, expect, test } from "bun:test"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import os from "node:os"
import path from "node:path"
import { HttpClientError, HttpClientRequest } from "effect/http"
import { Artifact } from "../src/artifact"
import { save, serveConsole, signIn } from "./support/console"

// `artifact share | pull | list | delete` run as their own process, as a harness's shell runs them, against a Console served
// over real HTTP whose artifact routes stand in for the Console API's.
const cleanup: Array<() => unknown> = []
afterEach(() => cleanup.splice(0).forEach((item) => item()))

function serve(input: Parameters<typeof serveConsole>[0] = { artifacts: {} }) {
  const console = serveConsole(input)
  cleanup.push(console.stop)
  return console
}

function directory() {
  const root = mkdtempSync(path.join(os.tmpdir(), "opencode-console-artifact-"))
  cleanup.push(() => rmSync(root, { recursive: true, force: true }))
  return root
}

/** A folder named `demo` with the files given, by path. */
function folder(files: Record<string, string | Uint8Array>) {
  const root = path.join(directory(), "demo")
  Object.entries(files).forEach(([file, content]) => {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true })
    writeFileSync(path.join(root, file), content)
  })
  return root
}

/** Runs the CLI with a key; `root` holds its data directory, `stdin` is piped in. */
async function cli(
  server: string,
  args: string[],
  options: { readonly cwd?: string; readonly stdin?: string; readonly root?: string } = {},
) {
  const root = options.root ?? directory()
  const child = Bun.spawn([process.execPath, path.join(import.meta.dir, "../src/index.ts"), ...args], {
    cwd: options.cwd ?? root,
    env: {
      ...process.env,
      OPENCODE_API_KEY: "key-1",
      OPENCODE_CONSOLE_SERVER: server,
      OPENCODE_CONSOLE_HARNESS: undefined,
      XDG_DATA_HOME: path.join(root, "data"),
      XDG_CACHE_HOME: path.join(root, "cache"),
    },
    stdin: options.stdin === undefined ? "ignore" : new TextEncoder().encode(options.stdin),
    stdout: "pipe",
    stderr: "pipe",
  })
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])
  return { stdout, stderr, code }
}

/** A data directory for `cli` holding the member's own sign-in to `console`, beside the key `cli` gives it. */
function signedIn(console: ReturnType<typeof serve>) {
  const root = directory()
  save(
    { data: path.join(root, "data", "opencode-console"), cache: path.join(root, "cache", "opencode-console"), env: {} },
    signIn(console, Number.MAX_SAFE_INTEGER, console.url),
  )
  return root
}

const digest = (text: string | Uint8Array) => new Bun.CryptoHasher("sha256").update(text).digest("hex")

test("shares a folder's files without its dotfiles, and prints the link", async () => {
  const console = serve()
  const dir = folder({
    "index.html": "<html><head><title> Launch plan </title></head></html>",
    "assets/app.css": "body {}",
    ".env": "SECRET=1",
    "assets/.cache/x": "cached",
  })

  const shared = await cli(console.url, ["artifact", "share", dir])

  expect([shared.code, shared.stdout]).toEqual([
    0,
    "Shared demo: https://console.test/wrk_test/artifacts/demo\nPrivate: your workspace\n",
  ])
  expect(console.state.published).toEqual([
    {
      title: "Launch plan",
      files: [
        { path: "assets/app.css", sha256: digest("body {}") },
        { path: "index.html", sha256: digest("<html><head><title> Launch plan </title></head></html>") },
      ],
    },
  ])
})

test("names the artifact as Console does, with one dash for each run of other characters", async () => {
  const console = serve()

  const shared = await cli(console.url, ["artifact", "share", folder({ "index.html": "<p>hi</p>" }), "--name", "A - B"])

  expect(shared.stdout.split("\n")[0]).toBe("Shared a-b: https://console.test/wrk_test/artifacts/a-b")
})

test("uploads a file once however many paths hold it, and a re-share only the files that changed", async () => {
  const console = serve()
  const dir = folder({ "index.html": "<p>one</p>", "logo.svg": "<svg/>", "copy.svg": "<svg/>" })
  await cli(console.url, ["artifact", "share", dir])
  const first = console.state.uploads.length
  writeFileSync(path.join(dir, "index.html"), "<p>two</p>")

  const again = await cli(console.url, ["artifact", "share", dir, "--json"])

  expect([first, console.state.uploads.slice(first)]).toEqual([2, [digest("<p>two</p>")]])
  expect(JSON.parse(again.stdout)).toMatchObject({ slug: "demo", revision: 2, updated: true, files: 3, uploaded: 1 })
})

test("says a re-share updated the artifact, and when a session watches its comments", async () => {
  const console = serve({ artifacts: { watching: true } })
  const dir = folder({ "index.html": "<p>one</p>" })
  await cli(console.url, ["artifact", "share", dir])

  const again = await cli(console.url, ["artifact", "share", dir])

  expect(again.stdout).toBe(
    "Updated demo (revision 2): https://console.test/wrk_test/artifacts/demo\nPrivate: your workspace\nA session is watching its comments\n",
  )
})

test("reports a dropped blob upload's cause and retry guidance without credentials or file contents", async () => {
  const console = serve({ artifacts: { dropUpload: true } })
  const dir = folder({ "index.html": "<p>private file bytes</p>" })

  const shared = await cli(console.url, ["artifact", "share", dir])

  expect(shared.code).toBe(1)
  expect(shared.stderr).toMatch(
    /^Transport error \(PUT .*\/api\/artifacts\/blobs\/[0-9a-f]{64}\): ECONN(?:RESET|REFUSED)\b.* OpenCode Console didn't answer \(no HTTP status\)/,
  )
  expect(shared.stderr).toContain("Files already uploaded are kept, so share again to resume.")
  expect(shared.stderr).not.toContain("key-1")
  expect(shared.stderr).not.toContain("Bearer")
  expect(shared.stderr).not.toContain("private file bytes")
  expect(console.state.published).toEqual([])
})

test("names a nested fetch cause for a transport failure, without credentials or URL query values", () => {
  const request = HttpClientRequest.put(
    "https://ada:secret@console.test/console/api/artifacts/blobs/abc?token=query-secret",
  )
  const cause = new TypeError("fetch failed", {
    cause: Object.assign(new Error("read ECONNRESET from https://ada:secret@host/p?token=abc with Bearer oc_secret"), {
      code: "ECONNRESET",
    }),
  })
  const error = new HttpClientError.TransportError({ request, cause })

  expect(Artifact.transportFailure(error, true)).toBe(
    "Transport error (PUT https://console.test/console/api/artifacts/blobs/abc): read ECONNRESET from https://host/p with Bearer REDACTED. OpenCode Console didn't answer (no HTTP status); check your network or proxy and try again. Files already uploaded are kept, so share again to resume.",
  )
})

test("stops before sharing over a teammate's artifact, naming them, unless --replace says to", async () => {
  const console = serve({ artifacts: { owners: { plan: "grace@example.com" } } })
  const dir = folder({ "index.html": "<p>mine</p>" })

  const refused = await cli(console.url, ["artifact", "share", dir, "--name", "Plan"])
  const replaced = await cli(console.url, ["artifact", "share", dir, "--name", "Plan", "--replace"])

  expect([refused.code, refused.stderr]).toEqual([
    1,
    "plan belongs to grace@example.com; pick another --name or pass --replace\n",
  ])
  expect([replaced.code, console.state.published.map((body) => body.replace)]).toEqual([0, [true]])
})

test("--ttl sends how long the artifact lasts, in seconds", async () => {
  const console = serve()

  await cli(console.url, ["artifact", "share", folder({ "index.html": "<p>hi</p>" }), "--ttl", "2w"])

  expect(console.state.published.map((body) => body.ttlSeconds)).toEqual([1_209_600])
})

test("refuses a --ttl over a year, or a folder without an index.html or index.md, before asking the Console anything", async () => {
  const console = serve()

  const pages = folder({ "page.html": "<p>hi</p>" })

  const ttl = await cli(console.url, ["artifact", "share", folder({ "index.html": "<p>hi</p>" }), "--ttl", "53w"])
  const index = await cli(console.url, ["artifact", "share", pages])

  expect([ttl.code, ttl.stderr]).toEqual([1, "--ttl takes 1h to 365d in hours, days or weeks, like 7d\n"])
  expect([index.code, index.stderr]).toEqual([1, `${pages} has no index.html or index.md\n`])
  expect(console.state.prepared).toEqual([])
})

test("refuses a folder of more than 500 files before asking the Console anything", async () => {
  const console = serve()
  const files = Object.fromEntries(Array.from({ length: 500 }, (_, index) => [`page-${index}.html`, "<p>hi</p>"]))

  const shared = await cli(console.url, ["artifact", "share", folder({ "index.html": "<p>hi</p>", ...files })])

  expect([shared.code, shared.stderr]).toEqual([1, "The folder has 501 files; keep a share to 500\n"])
  expect(console.state.prepared).toEqual([])
})

test("lists the workspace's artifacts", async () => {
  const console = serve()
  await cli(console.url, ["artifact", "share", folder({ "index.html": "<title>Launch plan</title>" })])

  const listed = await cli(console.url, ["artifact", "list"])
  const json = await cli(console.url, ["artifact", "list", "--json"])

  expect(listed.stdout).toBe(
    "demo  https://console.test/wrk_test/artifacts/demo · Launch plan · shared by ada@example.com · 2 open threads\n",
  )
  expect(JSON.parse(json.stdout)).toEqual({
    artifacts: [
      {
        id: "art_demo",
        slug: "demo",
        title: "Launch plan",
        url: "https://console.test/wrk_test/artifacts/demo",
        revision: 1,
        sharedBy: "ada@example.com",
        openThreads: 2,
        expiresAt: null,
        updatedAt: "2026-11-13T12:00:00.000Z",
        canDelete: true,
      },
    ],
  })
})

test("deletes an artifact, and says when there's none of that name", async () => {
  const console = serve()
  await cli(console.url, ["artifact", "share", folder({ "index.html": "<p>hi</p>" })])

  const deleted = await cli(console.url, ["artifact", "delete", "demo", "--json"])
  const again = await cli(console.url, ["artifact", "delete", "demo"])

  expect([deleted.stdout, console.state.shared.size]).toEqual(['{"deleted":"demo"}\n', 0])
  expect([again.code, again.stderr]).toEqual([1, "No artifact named demo\n"])
})

test("says only the person who shared an artifact, or an owner or admin, can delete it", async () => {
  const console = serve({ artifacts: { owners: { plan: "grace@example.com" } } })

  const deleted = await cli(console.url, ["artifact", "delete", "plan"])

  expect([deleted.code, deleted.stderr]).toEqual([
    1,
    "Only the person who shared plan, or a workspace owner or admin, can delete it\n",
  ])
})

test("says when the workspace doesn't have artifacts", async () => {
  const console = serve({})

  const listed = await cli(console.url, ["artifact", "list"])

  expect([listed.code, listed.stderr]).toEqual([1, "Artifacts are off for this OpenCode Console workspace\n"])
})

test("notes the folder's git remote without its credentials, its branch and its commit", async () => {
  const console = serve()
  const dir = folder({ "index.html": "<p>hi</p>" })
  const git = (...args: string[]) =>
    Bun.spawnSync(["git", "-c", "user.name=Ada", "-c", "user.email=ada@example.com", ...args], { cwd: dir })
      .stdout.toString()
      .trim()
  git("init", "--quiet", "--initial-branch=launch")
  git("remote", "add", "origin", "https://ada:ghp_secret@github.com/acme/app.git?token=1#top")
  git("commit", "--quiet", "--allow-empty", "--message", "first")

  await cli(console.url, ["artifact", "share", dir])

  expect(console.state.published.map((body) => body.source)).toEqual([
    { repo: "https://github.com/acme/app.git", branch: "launch", commitSha: git("rev-parse", "HEAD") },
  ])
})

test("keeps a scp-style remote without its user, and no local path at all", () => {
  expect(Artifact.remoteOf("git@github.com:acme/app.git")).toBe("github.com:acme/app.git")
  expect(Artifact.remoteOf("ada:token@github.com:acme/app.git")).toBe("github.com:acme/app.git")
  expect(Artifact.remoteOf("ssh://ada:token@github.com/acme/app.git")).toBe("ssh://github.com/acme/app.git")
  expect(Artifact.remoteOf("/srv/git/app.git")).toBeUndefined()
})

// The bytes a PNG might hold: not UTF-8, so the listing never carries them inline.
const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0xff, 0x00, 0xfe])

test("pulls the latest revision into ./<name>, fetching only the files the listing doesn't carry inline", async () => {
  const console = serve()
  await cli(console.url, ["artifact", "share", folder({ "index.html": "<p>hi</p>", "assets/logo.png": png })])
  const cwd = directory()

  const pulled = await cli(console.url, ["artifact", "pull", "demo"], { cwd })

  const dir = path.join(cwd, "demo")
  expect([pulled.code, pulled.stdout.replace(/into .*\n/, "into <dir>\n")]).toEqual([
    0,
    "Pulled demo (revision 1) into <dir>\n  assets/logo.png\n  index.html\n",
  ])
  expect([readFileSync(path.join(dir, "index.html"), "utf8"), readFileSync(path.join(dir, "assets/logo.png"))]).toEqual(
    ["<p>hi</p>", Buffer.from(png)],
  )
  expect(console.state.downloads).toEqual([`${digest(png)}?revision=1`])
})

test("shares a Markdown folder titled by its first heading, and pulls its PNG back byte for byte", async () => {
  const console = serve()
  await cli(console.url, [
    "artifact",
    "share",
    folder({ "index.md": "Draft\n\n# Launch *plan*\n\n![Chart](img/chart.png)", "img/chart.png": png }),
  ])
  const cwd = directory()

  await cli(console.url, ["artifact", "pull", "demo"], { cwd })

  expect(console.state.published.map((body) => body.title)).toEqual(["Launch plan"])
  expect(readFileSync(path.join(cwd, "demo/img/chart.png"))).toEqual(Buffer.from(png))
})

test("--revision pulls an earlier revision, and says when the artifact doesn't keep it", async () => {
  const console = serve()
  const dir = folder({ "index.html": "<p>one</p>" })
  await cli(console.url, ["artifact", "share", dir])
  writeFileSync(path.join(dir, "index.html"), "<p>two</p>")
  await cli(console.url, ["artifact", "share", dir])
  const target = path.join(directory(), "old")

  const pulled = await cli(console.url, ["artifact", "pull", "demo", target, "--revision", "1", "--json"])
  const gone = await cli(console.url, ["artifact", "pull", "demo", path.join(directory(), "x"), "--revision", "9"])

  expect(JSON.parse(pulled.stdout)).toEqual({ slug: "demo", revision: 1, dir: target, files: ["index.html"] })
  expect(readFileSync(path.join(target, "index.html"), "utf8")).toBe("<p>one</p>")
  expect([gone.code, gone.stderr]).toEqual([1, "demo has no revision 9\n"])
})

test("writes only into a new or empty folder unless --force, keeping the folder's other files", async () => {
  const console = serve()
  await cli(console.url, ["artifact", "share", folder({ "index.html": "<p>hi</p>" })])
  const target = folder({ "notes.txt": "mine" })

  const refused = await cli(console.url, ["artifact", "pull", "demo", target])
  const forced = await cli(console.url, ["artifact", "pull", "demo", target, "--force"])

  expect([refused.code, refused.stderr]).toEqual([1, `${target} isn't empty; pass --force to write into it\n`])
  expect([forced.code, readdirSync(target).sort()]).toEqual([0, ["index.html", "notes.txt"]])
})

test("refuses a listed path that could land outside the folder, writing nothing", async () => {
  const console = serve()
  await cli(console.url, ["artifact", "share", folder({ "index.html": "<p>hi</p>" })])
  const parent = directory()

  const runs = []
  for (const unsafe of ["../escape.html", "/tmp/escape.html", "a\\escape.html", "a/./escape.html"]) {
    console.state.revisions.set("demo", [[{ path: unsafe, sha256: digest("<p>hi</p>") }]])
    runs.push(await cli(console.url, ["artifact", "pull", "demo", path.join(parent, "out")]))
  }

  expect(runs.map((run) => run.code)).toEqual([1, 1, 1, 1])
  expect(runs.map((run) => run.stderr).every((stderr) => stderr.startsWith("Refusing to write"))).toBe(true)
  expect(readdirSync(parent)).toEqual([])
})

test("never writes through a symlink in the folder", async () => {
  const console = serve()
  await cli(console.url, ["artifact", "share", folder({ "index.html": "<p>hi</p>", "assets/app.css": "body {}" })])
  const outside = folder({ "keep.html": "outside" })
  const linked = directory()
  symlinkSync(outside, path.join(linked, "assets"))
  const page = directory()
  symlinkSync(path.join(outside, "keep.html"), path.join(page, "index.html"))

  const throughFolder = await cli(console.url, ["artifact", "pull", "demo", linked, "--force"])
  const throughFile = await cli(console.url, ["artifact", "pull", "demo", page, "--force"])

  expect([throughFolder.code, throughFolder.stderr]).toEqual([
    1,
    `Refusing to write assets/app.css through the symlink ${path.join(linked, "assets")}\n`,
  ])
  expect([throughFile.code, throughFile.stderr]).toEqual([
    1,
    `Refusing to write index.html through the symlink ${path.join(page, "index.html")}\n`,
  ])
  expect([readdirSync(outside), readFileSync(path.join(outside, "keep.html"), "utf8")]).toEqual([
    ["keep.html"],
    "outside",
  ])
})

test("refuses a file whose bytes don't match the listing's SHA-256, writing nothing", async () => {
  const console = serve()
  await cli(console.url, ["artifact", "share", folder({ "index.html": "<p>hi</p>", "logo.png": png })])
  console.state.blobs.set(digest(png), new Uint8Array([1, 2, 3]))
  const target = path.join(directory(), "out")

  const pulled = await cli(console.url, ["artifact", "pull", "demo", target])

  expect([pulled.code, pulled.stderr, existsSync(target)]).toEqual([
    1,
    "logo.png doesn't match its SHA-256; nothing was written\n",
    false,
  ])
})

test("shares an app from its artifact.json: its assets as files, its bundle and migrations as server files", async () => {
  const console = serve({ artifacts: { visibility: "private" } })
  const manifest = {
    assets: "dist",
    server: "server.js",
    bindings: [{ name: "DB", kind: "sqlite", migrations: ["migrations"] }],
  }
  const dir = folder({
    "artifact.json": JSON.stringify(manifest),
    "dist/index.html": "<title>Notes</title>",
    "server.js": "export default {}",
    "migrations/0001_init.sql": "CREATE TABLE notes (id INTEGER);",
    "notes.md": "not shared",
  })

  const shared = await cli(console.url, ["artifact", "share", dir, "--public"])

  expect([shared.code, shared.stdout]).toEqual([
    0,
    "Shared demo: https://console.test/wrk_test/artifacts/demo\nPublic: anyone with the link\nApp: https://demo.artifacts.test/\n",
  ])
  expect(console.state.published).toEqual([
    {
      title: "Notes",
      files: [{ path: "index.html", sha256: digest("<title>Notes</title>") }],
      serverFiles: [
        { path: "server.js", sha256: digest("export default {}") },
        { path: "migrations/0001_init.sql", sha256: digest("CREATE TABLE notes (id INTEGER);") },
      ],
      manifest: { ...manifest, spa: false, crons: [] },
      visibility: "public",
    },
  ])
  expect(console.state.prepared[0]).toMatchObject({ manifest: { ...manifest, spa: false, crons: [] } })
  expect(console.state.uploads).toContain(digest("CREATE TABLE notes (id INTEGER);"))
})

test("follows the workspace's default visibility without --private or --public, and says which it got", async () => {
  const console = serve({ artifacts: { visibility: "public" } })
  const dir = folder({ "index.md": "# Hi" })

  const shared = await cli(console.url, ["artifact", "share", dir])
  const again = await cli(console.url, ["artifact", "share", dir])
  const kept = await cli(console.url, ["artifact", "share", dir, "--name", "kept", "--private"])

  expect([shared, again, kept].map((run) => run.stdout.split("\n")[1])).toEqual([
    "Public: anyone with the link",
    "Public: anyone with the link",
    "Private: your workspace",
  ])
  expect(console.state.prepared.map((body) => body.visibility)).toEqual([undefined, undefined, "private"])
  expect(console.state.published.map((body) => body.visibility)).toEqual(["public", undefined, "private"])
})

test("says plainly when Console refuses to change a shared artifact's visibility", async () => {
  const console = serve({ artifacts: { visibility: "private" } })
  const dir = folder({ "index.md": "# Hi" })
  await cli(console.url, ["artifact", "share", dir])

  const changed = await cli(console.url, ["artifact", "share", dir, "--public"])

  expect([changed.code, changed.stderr]).toEqual([
    1,
    "demo is private. Change who can open it on its page in Console.\n",
  ])
})

test("prints an app's own address when it runs server code or is public, never for a private page", async () => {
  const console = serve({ artifacts: { visibility: "private" } })
  const app = folder({ "artifact.json": JSON.stringify({ server: "server.js" }), "server.js": "export default {}" })

  const server = await cli(console.url, ["artifact", "share", app, "--name", "server"])
  const page = await cli(console.url, ["artifact", "share", folder({ "index.md": "# Hi" }), "--name", "page"])

  expect([server.stdout, page.stdout]).toEqual([
    "Shared server: https://console.test/wrk_test/artifacts/server\nPrivate: your workspace\nApp: https://server.artifacts.test/\n",
    "Shared page: https://console.test/wrk_test/artifacts/page\nPrivate: your workspace\n",
  ])
})

test("refuses a share asked to be both private and public", async () => {
  const console = serve()

  const shared = await cli(console.url, ["artifact", "share", folder({ "index.md": "# Hi" }), "--private", "--public"])

  expect(shared.code).toBe(1)
  expect(console.state.prepared).toEqual([])
})

test("sets an app's secret from stdin with the member's own sign-in, never the key it's given", async () => {
  const console = serve()
  await cli(console.url, ["artifact", "share", folder({ "index.md": "# App" })])

  const set = await cli(console.url, ["artifact", "secret", "set", "demo", "API_KEY"], {
    stdin: "s3cret\n",
    root: signedIn(console),
  })

  expect([set.code, set.stdout, set.stderr]).toEqual([0, "Set API_KEY on demo\n", ""])
  expect(console.state.secrets.get("demo")?.get("API_KEY")).toBe("s3cret")
})

test("lists an app's secrets by name, and deletes one", async () => {
  const console = serve()
  await cli(console.url, ["artifact", "share", folder({ "index.md": "# App" })])
  const root = signedIn(console)
  await cli(console.url, ["artifact", "secret", "set", "demo", "API_KEY"], { stdin: "one", root })
  await cli(console.url, ["artifact", "secret", "set", "demo", "TOKEN"], { stdin: "two", root })

  const deleted = await cli(console.url, ["artifact", "secret", "delete", "demo", "TOKEN"], { root })
  const listed = await cli(console.url, ["artifact", "secret", "list", "demo"], { root })

  expect([deleted.stdout, listed.stdout]).toEqual(["Deleted TOKEN\n", "API_KEY\n"])
})

test("refuses an app's secrets without the member's own sign-in, though it has a key, asking Console nothing", async () => {
  const console = serve()
  await cli(console.url, ["artifact", "share", folder({ "index.md": "# App" })])
  const before = console.state.requests.length

  const set = await cli(console.url, ["artifact", "secret", "set", "demo", "API_KEY"], { stdin: "s3cret" })

  expect([set.code, set.stderr]).toEqual([
    1,
    "An app's secrets take your own sign-in, never an API key. Run `npx @opencode/console login` first.\n",
  ])
  expect([console.state.requests.length, console.state.secrets.size]).toEqual([before, 0])
})

test("asks for a secret's value piped in when stdin holds none", async () => {
  const console = serve()

  const set = await cli(console.url, ["artifact", "secret", "set", "demo", "API_KEY"], {
    stdin: "",
    root: signedIn(console),
  })

  expect([set.code, set.stderr]).toEqual([
    1,
    'Pipe the value in: printf %s "$VALUE" | npx @opencode/console artifact secret set demo API_KEY\n',
  ])
})

test("prints what an app logged, newest first, as far back as asked, with no gap where a line has no revision", async () => {
  const console = serve()
  await cli(console.url, ["artifact", "share", folder({ "index.md": "# App" })])

  const read = await cli(console.url, ["artifact", "logs", "demo", "--since", "2h"])
  const wrong = await cli(console.url, ["artifact", "logs", "demo", "--since", "2d"])

  expect(read.stdout).toBe("2026-12-10T12:01:00.000Z error r2 boom\n2026-12-10T12:00:00.000Z log started\n")
  expect([wrong.code, wrong.stderr]).toEqual([1, "--since takes 1m to 24h, like 30m or 6h\n"])
  expect(console.state.logReads).toEqual([120])
})
