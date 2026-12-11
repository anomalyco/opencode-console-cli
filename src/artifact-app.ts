export * as ArtifactApp from "./artifact-app"

import { spawnSync } from "node:child_process"
import { existsSync, readdirSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs"
import path from "node:path"
import { Option, Schema } from "effect"
import { parse as parseJsonc, type ParseError } from "jsonc-parser/lib/esm/main.js"
import { parse as parseToml } from "smol-toml"
import type { Contract } from "./contract"

// An app's folder as Console deploys it: from its `artifact.json`, as OpenCode reads one, or from a Wrangler project,
// whose own Wrangler builds and bundles it. Either way the result is OpenCode's `Artifact.Manifest`, the public files
// under its `assets` folder, and its server files (the bundle and the migrations), never a Wrangler account, route or ID.

/** A file to share: its path in the artifact, and where it is on disk. */
export interface File {
  readonly path: string
  readonly absolutePath: string
}

export interface App {
  readonly manifest: Contract.ArtifactManifest
  readonly files: ReadonlyArray<File>
  readonly serverFiles: ReadonlyArray<File>
}

/** Runs a command in the project with `env`, and throws when it fails. */
export type Run = (
  command: ReadonlyArray<string>,
  cwd: string,
  env: Readonly<Record<string, string | undefined>>,
) => void

const MANIFEST = "artifact.json"
// In Wrangler's order of precedence.
const WRANGLER = ["wrangler.json", "wrangler.jsonc", "wrangler.toml"]
// Where Wrangler's dry run writes the bundle, under the project.
const OUTDIR = ".wrangler/artifact"

/** The name server code reads a binding by on `env`, as Console checks it. */
const BindingName = Schema.String.check(Schema.isPattern(/^[A-Za-z_][A-Za-z0-9_]{0,63}$/))
const ManifestFile = Schema.fromJsonString(
  Schema.Struct({
    assets: Schema.optionalKey(Schema.String),
    server: Schema.optionalKey(Schema.String),
    spa: Schema.optionalKey(Schema.Boolean),
    bindings: Schema.optionalKey(
      Schema.Array(
        Schema.Struct({
          name: BindingName,
          kind: Schema.Literals(["sqlite", "kv", "blob"]),
          migrations: Schema.optionalKey(Schema.Array(Schema.String)),
        }),
      ),
    ),
    crons: Schema.optionalKey(
      Schema.Array(Schema.Struct({ schedule: Schema.String, path: Schema.optionalKey(Schema.String) })),
    ),
  }),
)

/** The Wrangler settings an app may use. The rest of a section, IDs and names included, is never read. */
const WranglerConfig = Schema.Struct({
  main: Schema.optionalKey(Schema.String),
  assets: Schema.optionalKey(
    Schema.Struct({ directory: Schema.String, not_found_handling: Schema.optionalKey(Schema.String) }),
  ),
  d1_databases: Schema.optionalKey(
    Schema.Array(Schema.Struct({ binding: BindingName, migrations_dir: Schema.optionalKey(Schema.String) })),
  ),
  kv_namespaces: Schema.optionalKey(Schema.Array(Schema.Struct({ binding: BindingName }))),
  r2_buckets: Schema.optionalKey(Schema.Array(Schema.Struct({ binding: BindingName }))),
  triggers: Schema.optionalKey(Schema.Struct({ crons: Schema.optionalKey(Schema.Array(Schema.String)) })),
})
const SUPPORTED = new Set(Object.keys(WranglerConfig.fields))
/**
 * Top-level keys read past: where Wrangler would deploy, which Console picks, and settings Console owns or Wrangler's
 * bundling has applied. Any other key stops the read, `vars` (use secrets), `env` sections and bindings an app can't
 * have (Durable Objects, queues, services and the like) included.
 */
const IGNORED = new Set([
  "$schema",
  "name",
  "account_id",
  "zone_id",
  "route",
  "routes",
  "workers_dev",
  "preview_urls",
  "compatibility_date",
  "compatibility_flags",
  "observability",
  "logpush",
  "limits",
  "placement",
  "send_metrics",
  "upload_source_maps",
  "dev",
  "build",
  "minify",
  "rules",
  "find_additional_modules",
  "base_dir",
  "tsconfig",
  "define",
  "alias",
])

/** Every file under `root` but dotfiles, by its path from there, sorted. */
export const listFiles = (root: string) =>
  readdirSync(root, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => path.relative(root, path.join(entry.parentPath, entry.name)).split(path.sep).join("/"))
    .filter((file) => !file.split("/").some((part) => part.startsWith(".")))
    .sort()

/**
 * The app in `folder`, or undefined when it has neither an artifact.json nor a Wrangler config and shares as files. A
 * Wrangler project's build and bundling run only with `build`: they run the project's own code, without the caller's
 * Console or Cloudflare credentials.
 */
export function read(
  folder: string,
  options: {
    readonly build?: boolean
    readonly run?: Run
    readonly env?: Readonly<Record<string, string | undefined>>
  } = {},
): App | undefined {
  const root = realpathSync(path.resolve(folder))
  if (existsSync(path.join(root, MANIFEST))) return fromManifest(root)
  const config = WRANGLER.find((name) => existsSync(path.join(root, name)))
  if (config === undefined) return undefined
  const { OPENCODE_API_KEY: _key, CLOUDFLARE_API_TOKEN: _token, ...env } = options.env ?? process.env
  return fromWrangler(root, config, options.build === true, (command) =>
    (options.run ?? exec)(command, root, { ...env, WRANGLER_SEND_METRICS: "false" }),
  )
}

function fromManifest(root: string): App {
  const declared = Option.getOrThrowWith(
    Schema.decodeUnknownOption(ManifestFile)(readFileSync(path.join(root, MANIFEST), "utf8")),
    () => new Error("artifact.json isn't valid: see the artifacts skill for its fields"),
  )
  const assets = declared.assets === undefined ? undefined : contained(root, declared.assets, "assets")
  const server = declared.server === undefined ? undefined : contained(root, declared.server, "server")
  if (assets === undefined && server === undefined)
    throw new Error("artifact.json must name an assets folder, a server bundle, or both")
  if (server !== undefined && !existsSync(path.join(root, server)))
    throw new Error(`artifact.json's server bundle ${server} is missing`)
  const bindings = declared.bindings ?? []
  const migrations = bindings.flatMap((binding) =>
    (binding.migrations ?? []).map((folder) => contained(root, folder, "migrations")),
  )
  apart(MANIFEST, assets, [MANIFEST, ...(server === undefined ? [] : [server]), ...migrations])
  return {
    manifest: {
      ...(assets === undefined ? {} : { assets }),
      spa: declared.spa ?? false,
      ...(server === undefined ? {} : { server }),
      bindings: bindings.map((binding) => ({
        ...binding,
        ...(binding.migrations === undefined ? {} : { migrations: binding.migrations.map(normalize) }),
      })),
      crons: declared.crons ?? [],
    },
    files: assets === undefined ? [] : stripped(root, assets),
    serverFiles: [
      ...(server === undefined ? [] : [{ path: server, absolutePath: path.join(root, server) }]),
      ...migrations.flatMap((folder) => under(root, folder)),
    ],
  }
}

function fromWrangler(root: string, file: string, build: boolean, run: (command: ReadonlyArray<string>) => void): App {
  const text = readFileSync(path.join(root, file), "utf8")
  const value = file.endsWith(".toml") ? parseToml(text) : json(file, text)
  const unsupported = Object.keys(value).find((key) => !SUPPORTED.has(key) && !IGNORED.has(key))
  if (unsupported !== undefined)
    throw new Error(
      `${file} sets ${unsupported}, which an app on Console can't have. It reads ${[...SUPPORTED].join(", ")}.`,
    )
  const config = Schema.decodeUnknownSync(WranglerConfig)(value)
  if (config.main === undefined && config.assets === undefined)
    throw new Error(`${file} sets neither main nor assets, so there's nothing to serve`)
  const main = config.main === undefined ? undefined : contained(root, config.main, "main")
  const assets = config.assets === undefined ? undefined : contained(root, config.assets.directory, "assets")
  const databases = (config.d1_databases ?? []).map((database) => ({
    binding: database.binding,
    folder: contained(root, database.migrations_dir ?? "migrations", "migrations_dir"),
  }))
  apart(file, assets, [
    file,
    ...(main === undefined ? [] : [main, OUTDIR]),
    ...databases.map((database) => database.folder),
  ])
  if (assets !== undefined && existsSync(path.join(root, assets, ".assetsignore")))
    throw new Error(
      `${assets}/.assetsignore isn't supported: every file in the assets folder is shared. Move the ignored files out.`,
    )
  const scripted = assets !== undefined && buildScript(root)
  if ((main !== undefined || scripted) && !build)
    throw new Error(
      `${file} needs a build, which runs the project's own code. Pass --build to run its build and Wrangler's bundling.`,
    )
  if (scripted) run([existsSync(path.join(root, "bun.lock")) ? "bun" : "npm", "run", "build"])
  if (assets !== undefined && !existsSync(path.join(root, assets)))
    throw new Error(`${assets}, the assets directory, doesn't exist`)
  const outdir = path.join(root, OUTDIR)
  const modules = main === undefined ? [] : bundle(outdir, run)
  if (main !== undefined && modules.length !== 1)
    throw new Error(
      `Wrangler bundled ${modules.length} modules; an app's server code is exactly one module (no dynamic imports)`,
    )
  const module = modules[0]
  return {
    manifest: {
      ...(assets === undefined ? {} : { assets }),
      spa: config.assets?.not_found_handling === "single-page-application",
      ...(module === undefined ? {} : { server: `worker/${module}` }),
      bindings: [
        ...databases.map((database) => ({
          name: database.binding,
          kind: "sqlite" as const,
          migrations: [`migrations/${database.binding}`],
        })),
        ...(config.kv_namespaces ?? []).map((namespace) => ({ name: namespace.binding, kind: "kv" as const })),
        ...(config.r2_buckets ?? []).map((bucket) => ({ name: bucket.binding, kind: "blob" as const })),
      ],
      crons: (config.triggers?.crons ?? []).map((schedule) => ({ schedule })),
    },
    files: assets === undefined ? [] : stripped(root, assets),
    serverFiles: [
      ...(module === undefined ? [] : [{ path: `worker/${module}`, absolutePath: path.join(outdir, module) }]),
      // Each database's top-level .sql files, as Wrangler applies them.
      ...databases.flatMap((database) =>
        under(root, database.folder)
          .filter((one) => one.path.endsWith(".sql") && !one.path.slice(database.folder.length + 1).includes("/"))
          .map((one) => ({ ...one, path: `migrations/${database.binding}${one.path.slice(database.folder.length)}` })),
      ),
    ],
  }
}

/** The project's own Wrangler bundles its Worker; its modules, without the source maps and README it writes beside them. */
function bundle(outdir: string, run: (command: ReadonlyArray<string>) => void) {
  rmSync(outdir, { recursive: true, force: true })
  run(["npx", "--no", "wrangler", "deploy", "--dry-run", "--outdir", outdir])
  return existsSync(outdir) ? listFiles(outdir).filter((name) => !name.endsWith(".map") && name !== "README.md") : []
}

const normalize = (folder: string) => folder.replace(/^(\.\/)+/, "").replace(/\/+$/, "")

/**
 * A path the config names, relative to the project's real root, refused when it (or what a symlink points it to) is
 * outside the project: an app shares only its own files.
 */
function contained(root: string, relative: string, what: string) {
  const resolved = path.resolve(root, relative)
  const real = existsSync(resolved) ? realpathSync(resolved) : resolved
  if (real !== root && !real.startsWith(root + path.sep)) throw new Error(`${what} ${relative} is outside the project`)
  return normalize(path.relative(root, resolved).split(path.sep).join("/"))
}

/**
 * Refuses an assets folder that holds the server code, a migrations folder or the config, as OpenCode does: everything
 * in it is served to anyone who opens the app.
 */
function apart(file: string, assets: string | undefined, roots: ReadonlyArray<string>) {
  if (assets === undefined) return
  if (assets === "" || assets === ".") throw new Error(`${file}'s assets must be a folder of their own, such as dist`)
  const overlap = roots.find((one) => assets === one || one.startsWith(`${assets}/`) || assets.startsWith(`${one}/`))
  if (overlap !== undefined) throw new Error(`${file}'s assets folder ${assets} overlaps ${overlap}; keep them apart`)
}

/** The files under `folder`, each checked to be inside the project, by their path from the project. */
function under(root: string, folder: string): ReadonlyArray<File> {
  const absolute = path.join(root, folder)
  if (!existsSync(absolute) || !statSync(absolute).isDirectory()) return []
  return listFiles(absolute).map((name) => {
    const file = `${folder}/${name}`
    contained(root, file, "The file")
    return { path: file, absolutePath: path.join(absolute, name) }
  })
}

/** The assets folder's files, by their path from it, as the artifact serves them. */
const stripped = (root: string, assets: string) =>
  under(root, assets).map((file) => ({ ...file, path: file.path.slice(assets.length + 1) }))

function json(file: string, text: string): object {
  const errors: ParseError[] = []
  const value: unknown = parseJsonc(text, errors, { allowTrailingComma: true })
  if (errors.length > 0 || typeof value !== "object" || value === null) throw new Error(`${file} isn't valid JSON`)
  return value
}

const PackageJson = Schema.fromJsonString(
  Schema.Struct({ scripts: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)) }),
)

function buildScript(root: string) {
  const file = path.join(root, "package.json")
  if (!existsSync(file)) return false
  const scripts = Option.getOrUndefined(Schema.decodeUnknownOption(PackageJson)(readFileSync(file, "utf8")))?.scripts
  return scripts?.build !== undefined
}

// The command's output goes to stderr, so stdout carries only what the CLI prints.
function exec(command: ReadonlyArray<string>, cwd: string, env: Readonly<Record<string, string | undefined>>) {
  const result = spawnSync(command[0]!, command.slice(1), { cwd, env, stdio: ["ignore", 2, 2] })
  if (result.status !== 0)
    throw new Error(`\`${command.join(" ")}\` failed${result.error ? `: ${result.error.message}` : ""}`)
}
