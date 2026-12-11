import { afterEach, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { ArtifactApp } from "../src/artifact-app"

const cleanup: Array<() => void> = []
afterEach(() => cleanup.splice(0).forEach((item) => item()))

/** A project with the files given, by path. */
function project(files: Record<string, string>) {
  const root = mkdtempSync(path.join(os.tmpdir(), "opencode-console-app-"))
  cleanup.push(() => rmSync(root, { recursive: true, force: true }))
  Object.entries(files).forEach(([file, content]) => {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true })
    writeFileSync(path.join(root, file), content)
  })
  return root
}

/** Stands in for the project's own commands: Wrangler's dry run writes `modules` to its outdir. */
function runner(modules: ReadonlyArray<string> = ["index.js"]) {
  const ran: Array<string> = []
  const envs: Array<Readonly<Record<string, string | undefined>>> = []
  const run: ArtifactApp.Run = (command, _cwd, env) => {
    ran.push(command.join(" "))
    envs.push(env)
    const outdir = command[command.indexOf("--outdir") + 1]
    if (command.includes("--outdir") && outdir !== undefined)
      for (const name of [...modules, "index.js.map", "README.md"]) {
        mkdirSync(outdir, { recursive: true })
        writeFileSync(path.join(outdir, name), "// " + name)
      }
  }
  return { ran, envs, run }
}

const paths = (files: ReadonlyArray<ArtifactApp.File>) => files.map((file) => file.path)

test("reads a Wrangler project's assets, storage and bundled Worker, and none of its account's names or IDs", () => {
  const root = project({
    "wrangler.jsonc": JSON.stringify({
      name: "notes",
      account_id: "acct",
      main: "src/index.ts",
      compatibility_date: "2026-11-01",
      assets: { directory: "./public", not_found_handling: "single-page-application" },
      d1_databases: [{ binding: "DB", database_id: "uuid", migrations_dir: "db" }],
      kv_namespaces: [{ binding: "CACHE", id: "kv-id" }],
      r2_buckets: [{ binding: "FILES", bucket_name: "my-bucket" }],
    }),
    "public/index.html": "<h1>Notes</h1>",
    "db/0001_init.sql": "CREATE TABLE notes (id INTEGER);",
    "db/README.md": "notes",
  })

  const app = ArtifactApp.read(root, { build: true, run: runner().run })

  expect(app?.manifest).toEqual({
    assets: "public",
    spa: true,
    server: "worker/index.js",
    bindings: [
      { name: "DB", kind: "sqlite", migrations: ["migrations/DB"] },
      { name: "CACHE", kind: "kv" },
      { name: "FILES", kind: "blob" },
    ],
    crons: [],
  })
  expect([paths(app?.files ?? []), paths(app?.serverFiles ?? [])]).toEqual([
    ["index.html"],
    ["worker/index.js", "migrations/DB/0001_init.sql"],
  ])
})

test("builds a project with a build script before reading its assets", () => {
  const { ran, run } = runner()
  const root = project({
    "wrangler.toml": 'assets = { directory = "dist" }\n',
    "package.json": JSON.stringify({ scripts: { build: "vite build" } }),
    "dist/index.html": "<h1>Built</h1>",
  })

  ArtifactApp.read(root, { build: true, run })

  expect(ran).toEqual(["npm run build"])
})

test("refuses settings an app on Console can't have, such as vars", () => {
  const root = project({ "wrangler.json": JSON.stringify({ main: "src/index.ts", vars: { API_KEY: "x" } }) })

  expect(() => ArtifactApp.read(root, { build: true, run: runner().run })).toThrow("sets vars")
})

test("refuses a Worker Wrangler bundled into more than one module", () => {
  const root = project({ "wrangler.json": JSON.stringify({ main: "src/index.ts" }) })

  expect(() => ArtifactApp.read(root, { build: true, run: runner(["index.js", "chunk.js"]).run })).toThrow("2 modules")
})

test("refuses an artifact.json whose assets folder holds its server bundle, which would be served to anyone", () => {
  const root = project({
    "artifact.json": JSON.stringify({ assets: "dist", server: "dist/worker.js" }),
    "dist/index.html": "<h1>App</h1>",
    "dist/worker.js": "export default {}",
  })

  expect(() => ArtifactApp.read(root)).toThrow("overlaps dist/worker.js")
})

test("builds a Wrangler project only when asked, as its build runs the project's own code", () => {
  const { ran, run } = runner()
  const root = project({ "wrangler.json": JSON.stringify({ main: "src/index.ts" }) })

  expect(() => ArtifactApp.read(root, { run })).toThrow("Pass --build")
  expect(ran).toEqual([])
})

test("builds without the caller's Console or Cloudflare credentials, and without Wrangler's metrics", () => {
  const { envs, run } = runner()
  const root = project({ "wrangler.json": JSON.stringify({ main: "src/index.ts" }) })

  ArtifactApp.read(root, {
    build: true,
    run,
    env: { PATH: "/usr/bin", OPENCODE_API_KEY: "key-1", CLOUDFLARE_API_TOKEN: "cf-token" },
  })

  expect(envs).toEqual([{ PATH: "/usr/bin", WRANGLER_SEND_METRICS: "false" }])
})

test("refuses a build that bundles no module for main", () => {
  const root = project({ "wrangler.json": JSON.stringify({ main: "src/index.ts" }) })

  expect(() => ArtifactApp.read(root, { build: true, run: runner([]).run })).toThrow("0 modules")
})

test("refuses a configured path outside the project, by .. or by a symlink", () => {
  const outside = project({ "secret.txt": "not yours" })
  const dotted = project({ "artifact.json": JSON.stringify({ assets: "../" + path.basename(outside) }) })
  const linked = project({ "artifact.json": JSON.stringify({ assets: "public" }) })
  symlinkSync(outside, path.join(linked, "public"))

  expect(() => ArtifactApp.read(dotted)).toThrow("outside the project")
  expect(() => ArtifactApp.read(linked)).toThrow("outside the project")
})

test("refuses a Wrangler project whose Worker source sits in its assets, which would serve it", () => {
  const root = project({
    "wrangler.json": JSON.stringify({ main: "public/worker.ts", assets: { directory: "public" } }),
    "public/index.html": "<h1>App</h1>",
  })

  expect(() => ArtifactApp.read(root, { build: true, run: runner().run })).toThrow("overlaps public/worker.ts")
})

test("refuses a Wrangler project with an .assetsignore, whose patterns Console doesn't read", () => {
  const root = project({
    "wrangler.json": JSON.stringify({ assets: { directory: "public" } }),
    "public/index.html": "<h1>App</h1>",
    "public/.assetsignore": "drafts/",
  })

  expect(() => ArtifactApp.read(root)).toThrow(".assetsignore")
})

test("refuses migrations outside the project, by ..", () => {
  const root = project({
    "artifact.json": JSON.stringify({
      assets: "public",
      bindings: [{ name: "DB", kind: "sqlite", migrations: ["../db"] }],
    }),
    "public/index.html": "<h1>App</h1>",
  })

  expect(() => ArtifactApp.read(root)).toThrow("migrations ../db is outside the project")
})

test("reads a folder with neither an artifact.json nor a Wrangler config as no app", () => {
  expect(ArtifactApp.read(project({ "index.html": "<h1>Page</h1>" }))).toBeUndefined()
})

test("refuses assets that hold the folder Wrangler bundles the Worker into, which would serve the bundle", () => {
  const root = project({
    "wrangler.json": JSON.stringify({ main: "src/index.ts", assets: { directory: ".wrangler" } }),
    ".wrangler/index.html": "<h1>App</h1>",
  })

  expect(() => ArtifactApp.read(root, { build: true, run: runner().run })).toThrow("overlaps .wrangler/artifact")
})
