import { afterEach, expect, test } from "bun:test"
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { createRequire } from "node:module"
import os from "node:os"
import path from "node:path"
import { Effect } from "effect"
import type { HttpClient } from "effect/http"
import { parse } from "jsonc-parser/lib/esm/main.js"
import { OpenClaw } from "../src/openclaw"
import { WorkspaceSync } from "../src/workspace-sync"
import { against, fakeConsole, removeStores, save, signIn, temporaryStore } from "./support/console"

const homes: string[] = []
afterEach(() => {
  removeStores()
  homes.splice(0).forEach((home) => rmSync(home, { recursive: true, force: true }))
})

const command = ["/opt/node/bin/node", "/data/opencode-console/cli/index.js"]
// `GET /api/v1/models`: Zen's models on the gateway's protocol paths, and one of Go's.
const workspaceModels = {
  opencode: {
    name: "OpenCode",
    models: {
      "gpt-5.2": {
        id: "gpt-5.2",
        name: "GPT-5.2",
        limit: { context: 400000, output: 128000 },
        modalities: { input: ["text", "image/png", "image/jpeg"], output: ["text"] },
        api: { responses: { base_url: "https://console.test/inference/openai/v1" } },
      },
      "claude-sonnet-4-6": {
        id: "claude-sonnet-4-6",
        release_date: "2026-02-01",
        api: { messages: { base_url: "https://console.test/inference/anthropic/v1" } },
      },
    },
  },
  "opencode-go": {
    name: "OpenCode Go",
    models: {
      "kimi-k2.5": {
        id: "kimi-k2.5",
        name: "Kimi K2.5",
        api: { "chat-completions": { base_url: "https://console.test/inference/go/v1" } },
      },
    },
  },
}
const gateway = {
  web_search: {
    type: "remote",
    url: "https://console.test/console/api/integration-gateway/web_search/mcp",
    headers: { Authorization: "Bearer ocgw_secret" },
  },
  console: { type: "remote", url: "https://console.test/console/mcp" },
}

/**
 * A member of Acme signed in, and an empty OpenClaw state directory. `run` is setup's sync and refresh, and `sync` a later
 * sync's, against a Console serving `config`, the models, `instructions`, `skills` and their `bundles`.
 */
function member(
  input: {
    readonly config?: Record<string, unknown>
    readonly instructions?: readonly unknown[]
    readonly skills?: readonly unknown[]
    readonly bundles?: Record<string, unknown>
  } = {},
) {
  const console = fakeConsole({
    config: () => Response.json(input.config ?? { providers: { opencode: {} } }),
    models: () => Response.json(workspaceModels),
    instructions: () => Response.json({ instructions: input.instructions ?? [] }),
    skills: () => Response.json({ skills: input.skills ?? [] }),
    ...(input.bundles === undefined ? {} : { bundles: input.bundles }),
  })
  const store = temporaryStore()
  save(store, signIn(console, Number.MAX_SAFE_INTEGER))
  const home = mkdtempSync(path.join(os.tmpdir(), "opencode-console-openclaw-"))
  homes.push(home)
  const paths = OpenClaw.paths({ env: {}, home })
  const synced = <A, E>(refresh: Effect.Effect<A, E, HttpClient.HttpClient>) =>
    Effect.runPromise(WorkspaceSync.sync(store, { force: true }).pipe(Effect.andThen(refresh), against(console)))
  const setup = (target = paths, cli = command) =>
    synced(OpenClaw.refresh(store, { paths: target, command: cli, environment: {} }))
  return {
    store,
    home,
    paths,
    run: () => setup(),
    setup,
    sync: () => synced(OpenClaw.refresh(store)),
    remove: (target = paths) => OpenClaw.remove(store, target.config),
  }
}

const read = (file: string) => readFileSync(file, "utf8")
const json = (file: string) => parse(read(file))
const write = (file: string, text: string) => {
  mkdirSync(path.dirname(file), { recursive: true })
  writeFileSync(file, text)
}

// `OPENCLAW_CONFIG_PATH` is how a Gateway's service environment names the install the plugin's helpers run for.
const hooksOff = (openclaw: {
  readonly store: Parameters<typeof OpenClaw.hooksOff>[0]
  readonly paths: OpenClaw.Paths
}) =>
  OpenClaw.hooksOff(openclaw.store, {
    env: { OPENCLAW_STATE_DIR: openclaw.paths.state, OPENCLAW_CONFIG_PATH: openclaw.paths.config },
    cwd: openclaw.paths.state,
  })
const off = (openclaw: { readonly paths: OpenClaw.Paths }) => ({
  reason: `the opencode-console plugin isn't enabled in ${openclaw.paths.config}`,
})

test("finds the plugin running once setup has enabled it", async () => {
  const openclaw = member()
  await openclaw.run()

  expect(hooksOff(openclaw)).toBeUndefined()
})

test("says nothing about an OpenClaw that was never set up", () => {
  expect(hooksOff(member())).toBeUndefined()
})

test("finds hooks off when the plugin's entry is disabled, and the next sync turns it back on", async () => {
  const openclaw = member()
  await openclaw.run()
  const config = json(openclaw.paths.config)
  write(
    openclaw.paths.config,
    JSON.stringify({ ...config, plugins: { ...config.plugins, entries: { "opencode-console": { enabled: false } } } }),
  )
  expect(hooksOff(openclaw)).toEqual(off(openclaw))

  await openclaw.sync()

  expect(hooksOff(openclaw)).toBeUndefined()
})

test("finds hooks off when the member denies the plugin or keeps an allowlist without it", async () => {
  const openclaw = member()
  await openclaw.run()
  const config = json(openclaw.paths.config)
  write(
    openclaw.paths.config,
    JSON.stringify({ ...config, plugins: { ...config.plugins, deny: ["opencode-console"] } }),
  )
  expect(hooksOff(openclaw)).toEqual(off(openclaw))

  write(openclaw.paths.config, JSON.stringify({ ...config, plugins: { ...config.plugins, allow: ["mine"] } }))
  expect(hooksOff(openclaw)).toEqual(off(openclaw))
})

test("finds hooks off when the plugin's files are gone", async () => {
  const openclaw = member()
  await openclaw.run()
  rmSync(OpenClaw.pluginDirectory(openclaw.store, openclaw.paths.config), { recursive: true })

  expect(hooksOff(openclaw)).toEqual(off(openclaw))
})

test("leaves the models to OpenClaw's own sign-in: no model provider, and the member's model stays", async () => {
  const openclaw = member()
  write(openclaw.paths.config, '{ "agents": { "defaults": { "model": { "primary": "openai/gpt-5.5" } } } }\n')

  await openclaw.run()

  const config = json(openclaw.paths.config)
  expect(config.models).toBeUndefined()
  expect(config.agents).toEqual({ defaults: { model: { primary: "openai/gpt-5.5" } } })
  expect(read(path.join(OpenClaw.pluginDirectory(openclaw.store, openclaw.paths.config), "index.cjs"))).not.toContain(
    "token --json",
  )
})

test("signs in to OpenClaw's provider for each OpenCode catalog the workspace offers, Zen's first", () => {
  expect(OpenClaw.signInProviders(workspaceModels)).toEqual(["opencode", "opencode-go"])
  expect(OpenClaw.signInProviders({ "opencode-go": workspaceModels["opencode-go"] })).toEqual(["opencode-go"])
  expect(OpenClaw.signInProviders({})).toEqual([])
})

test("with --go, signs in to Go's provider only and starts new sessions on Go's strongest model, else its first", () => {
  const go = { "opencode-go": { models: { "kimi-k3": {}, "glm-5.3": {} } } }

  expect(OpenClaw.signInProviders({ ...workspaceModels, ...go }, true)).toEqual(["opencode-go"])
  expect(OpenClaw.goModel({ ...workspaceModels, ...go })).toBe("opencode-go/glm-5.3")
  expect(OpenClaw.goModel({ "opencode-go": { models: { "kimi-k3": {} } } })).toBe("opencode-go/kimi-k3")
  expect(OpenClaw.goModel({ opencode: workspaceModels.opencode })).toBeUndefined()
  expect(OpenClaw.setModelCommand("opencode-go/glm-5.3")).toEqual(["models", "set", "opencode-go/glm-5.3"])
})

test("runs OpenClaw's browser sign-in for the install, setting a starter model only where none is named", () => {
  const paths = OpenClaw.paths({ profile: "work", env: {}, home: "/home/ada" })

  expect(OpenClaw.signInCommand(paths, "opencode-go", true)).toEqual({
    args: ["models", "auth", "login", "--provider", "opencode-go", "--method", "oauth", "--set-default"],
    env: {
      OPENCLAW_STATE_DIR: "/home/ada/.openclaw-work",
      OPENCLAW_CONFIG_PATH: "/home/ada/.openclaw-work/openclaw.json",
    },
  })
  expect(OpenClaw.signInCommand(paths, "opencode", false).args).not.toContain("--set-default")
})

test("installs OpenClaw's Zen provider plugin, which OpenClaw ships apart from its release, by its own command", () => {
  expect(OpenClaw.pluginInspectCommand("opencode")).toEqual(["plugins", "inspect", "opencode", "--json"])
  expect(OpenClaw.pluginInstallCommand("opencode")).toEqual(["plugins", "install", "@openclaw/opencode-provider"])
  expect(OpenClaw.pluginInstallCommand("opencode-go")).toEqual(["plugins", "install", "@openclaw/opencode-go-provider"])
})

test("finds an install's default model and its saved sign-ins as OpenClaw reports them", () => {
  const openclaw = member()
  expect(OpenClaw.hasDefaultModel(openclaw.paths)).toBe(false)
  write(openclaw.paths.config, '{ "agents": { "defaults": { "model": "openai/gpt-5.5" } } }\n')
  expect(OpenClaw.hasDefaultModel(openclaw.paths)).toBe(true)

  expect(OpenClaw.signedIn('{"provider":"opencode-go","profiles":[{"id":"opencode-go:default"}]}')).toBe(true)
  expect(OpenClaw.signedIn('Config warnings\n{"provider":"opencode-go","profiles":[]}')).toBe(false)
  expect(OpenClaw.signedIn("not json")).toBe(false)
})

test("keeps the member's own settings and comments in openclaw.json as they wrote them", async () => {
  const openclaw = member()
  write(
    openclaw.paths.config,
    '{\n  // my settings\n  "gateway": { "port": 18789 }, // keep\n  "agents": { "defaults": { "model": "openai/gpt-5.5" } },\n}\n',
  )

  await openclaw.run()

  expect(read(openclaw.paths.config)).toStartWith('{\n  // my settings\n  "gateway": { "port": 18789 }, // keep\n')
  expect(json(openclaw.paths.config).agents.defaults.model).toBe("openai/gpt-5.5")
})

test("puts openclaw.json back byte for byte on --remove", async () => {
  const openclaw = member({ config: { providers: { opencode: {} }, mcp: { servers: gateway } } })
  const before =
    '{\n    // mine\n    "agents": { "defaults": { "model": { "primary": "openai/gpt-5.5" } } },\n    "plugins": { "load": { "paths": ["/srv/my-plugin"] } },\n    "skills": {},\n}\n'
  write(openclaw.paths.config, before)
  await openclaw.run()

  expect(openclaw.remove()).toBe(true)

  expect(read(openclaw.paths.config)).toBe(before)
  expect(existsSync(OpenClaw.directory(openclaw.store, openclaw.paths.config))).toBe(false)
  expect(existsSync(OpenClaw.manifestFile(openclaw.store))).toBe(false)
})

test("keeps what the member changed since setup when it's removed, and takes out only setup's own", async () => {
  const openclaw = member()
  await openclaw.run()
  const config = json(openclaw.paths.config)
  write(
    openclaw.paths.config,
    JSON.stringify({
      ...config,
      gateway: { port: 1 },
      agents: { defaults: { model: { primary: "opencode-go/kimi-k3" } } },
    }),
  )

  openclaw.remove()

  expect(json(openclaw.paths.config)).toEqual({
    agents: { defaults: { model: { primary: "opencode-go/kimi-k3" } } },
    gateway: { port: 1 },
  })
})

test("leaves a JSON5 openclaw.json it can't edit safely as it is", async () => {
  const openclaw = member()
  const theirs = "{ gateway: { port: 18789 } }\n"
  write(openclaw.paths.config, theirs)

  await expect(openclaw.run()).rejects.toThrow("isn't JSON setup can edit")
  expect(read(openclaw.paths.config)).toBe(theirs)
})

test("points gateway MCP servers at the plugin's in-memory auth profile, so no token is written to openclaw.json", async () => {
  const openclaw = member({ config: { providers: { opencode: {} }, mcp: { servers: gateway } } })

  await openclaw.run()

  expect(json(openclaw.paths.config).mcp.servers).toEqual({
    web_search: {
      url: "https://console.test/console/api/integration-gateway/web_search/mcp",
      transport: "streamable-http",
      auth: "oauth",
      oauth: { authProfileId: "opencode-console:web_search" },
    },
    console: { url: "https://console.test/console/mcp", transport: "streamable-http", auth: "oauth" },
  })
  expect(read(openclaw.paths.config)).not.toContain("ocgw_")
  const plugin = OpenClaw.pluginDirectory(openclaw.store, openclaw.paths.config)
  expect(read(path.join(plugin, "index.cjs"))).not.toContain("ocgw_")
  expect(JSON.parse(read(path.join(plugin, "openclaw.plugin.json")))).toMatchObject({
    activation: { onStartup: true },
    contracts: { externalAuthProviders: ["opencode-console"] },
  })
})

test("leaves out an MCP server whose secret is in a header OpenClaw can't take from the plugin", async () => {
  const servers = { tracker: { type: "remote", url: "https://tracker.test/mcp", headers: { "X-Api-Key": "k_secret" } } }
  const openclaw = member({ config: { providers: { opencode: {} }, mcp: { servers } } })

  const applied = await openclaw.run()

  expect(applied?.skipped).toEqual(["tracker"])
  expect(json(openclaw.paths.config).mcp).toBeUndefined()
  expect(read(openclaw.paths.config)).not.toContain("k_secret")
})

test("keeps an MCP server the member already has under the same name", async () => {
  const openclaw = member({ config: { providers: { opencode: {} }, mcp: { servers: gateway } } })
  write(openclaw.paths.config, '{ "mcp": { "servers": { "web_search": { "url": "https://mine.test/mcp" } } } }\n')

  const applied = await openclaw.run()

  expect(applied?.skipped).toEqual(["web_search"])
  expect(json(openclaw.paths.config).mcp.servers.web_search).toEqual({ url: "https://mine.test/mcp" })
})

test("enables the plugin beside the member's own, even one they had turned off or left off their allowlist", async () => {
  const openclaw = member()
  write(
    openclaw.paths.config,
    '{ "plugins": { "allow": ["mine"], "deny": ["opencode-console"], "load": { "paths": ["/srv/mine"] }, "entries": { "opencode-console": { "enabled": false } } } }\n',
  )

  await openclaw.run()

  const plugin = OpenClaw.pluginDirectory(openclaw.store, openclaw.paths.config)
  expect(json(openclaw.paths.config).plugins).toEqual({
    allow: ["mine", "opencode-console"],
    deny: [],
    load: { paths: ["/srv/mine", plugin] },
    entries: { "opencode-console": { enabled: true } },
  })
  expect(read(path.join(plugin, "index.cjs"))).toContain(`const COMMAND = ${JSON.stringify(command)};`)
})

test("takes the plugin back off an allowlist setup added it to on --remove, and leaves one the member listed it on", async () => {
  const added = member()
  const listed = member()
  const before = '{ "plugins": { "allow": ["mine"] } }\n'
  write(added.paths.config, before)
  write(listed.paths.config, '{ "plugins": { "allow": ["mine", "opencode-console"] } }\n')
  await added.run()
  await listed.run()

  added.remove()
  listed.remove()

  expect(read(added.paths.config)).toBe(before)
  expect(json(listed.paths.config).plugins.allow).toEqual(["mine", "opencode-console"])
})

test("writes a new openclaw.json readable only by the member, since it names their helper commands", async () => {
  const openclaw = member()

  await openclaw.run()

  expect(statSync(openclaw.paths.config).mode & 0o777).toBe(0o600)
})

test("adds the workspace's instructions to the default agent's AGENTS.md beside the member's own", async () => {
  const openclaw = member({ instructions: [{ name: "Style", content: "Use tabs." }] })
  const workspace = path.join(openclaw.home, "work")
  write(openclaw.paths.config, JSON.stringify({ agents: { defaults: { workspace } } }))
  write(path.join(workspace, "AGENTS.md"), "You are OpenClaw.\n")

  const applied = await openclaw.run()

  const agents = path.join(workspace, "AGENTS.md")
  expect(applied?.agents).toBe(agents)
  expect(read(agents)).toStartWith("You are OpenClaw.\n\n<!-- opencode-console:start -->")
  expect(read(agents)).toContain("## Style\n\nUse tabs.")
  openclaw.remove()
  expect(read(agents)).toBe("You are OpenClaw.\n")
})

test("writes the workspace's skills to a folder OpenClaw scans after its own, named as OpenClaw needs", async () => {
  const openclaw = member({
    skills: [{ slug: "deploy", version: "v1" }],
    bundles: {
      deploy: {
        format: 2,
        slug: "deploy",
        version: "v1",
        files: [{ path: "SKILL.md", kind: "text", content: "---\ntitle: Deploy\n---\nShip it." }],
      },
    },
  })

  await openclaw.run()

  const directory = OpenClaw.skillsDirectory(openclaw.store, openclaw.paths.config)
  expect(json(openclaw.paths.config).skills.load.extraDirs).toEqual([directory])
  expect(read(path.join(directory, "deploy", "SKILL.md"))).toStartWith("---\nname: deploy\ndescription: deploy\n")
  openclaw.remove()
  expect(existsSync(directory)).toBe(false)
})

test("updates every install setup connected on sync, and --remove takes out only the one named", async () => {
  const openclaw = member({ instructions: [{ name: "Style", content: "Use tabs." }] })
  const work = OpenClaw.paths({ profile: "work", env: {}, home: openclaw.home })
  const agents = (target: OpenClaw.Paths) => path.join(target.workspace, "AGENTS.md")
  write(agents(openclaw.paths), "Mine.\n")
  write(agents(work), "Work.\n")
  await openclaw.run()
  await openclaw.setup(work)
  write(agents(openclaw.paths), "Mine.\n")
  write(agents(work), "Work.\n")

  await openclaw.sync()
  openclaw.remove(work)

  expect(read(agents(openclaw.paths))).toContain("Use tabs.")
  expect(read(agents(work))).toBe("Work.\n")
  expect(existsSync(work.config)).toBe(false)
  expect(Object.keys(OpenClaw.manifest(openclaw.store)?.profiles ?? {})).toEqual([openclaw.paths.config])
})

test("updates the other installs on sync when one's openclaw.json can't be read, and still fails the sync", async () => {
  const openclaw = member({ instructions: [{ name: "Style", content: "Use tabs." }] })
  const work = OpenClaw.paths({ profile: "work", env: {}, home: openclaw.home })
  const agents = path.join(work.workspace, "AGENTS.md")
  write(agents, "Work.\n")
  await openclaw.run()
  await openclaw.setup(work)
  write(openclaw.paths.config, "{ unquoted: 1 }\n")
  write(agents, "Work.\n")

  await expect(openclaw.sync()).rejects.toThrow("isn't JSON setup can edit")

  expect(read(agents)).toContain("Use tabs.")
})

test("leaves out an install --remove took out while a sync was fetching its skills", async () => {
  const skills: unknown[] = []
  const removing = { during: () => {} }
  const openclaw = member({
    skills,
    bundles: {
      get deploy() {
        removing.during()
        return {
          format: 2,
          slug: "deploy",
          version: "v1",
          files: [{ path: "SKILL.md", kind: "text", content: "---\ntitle: Deploy\n---\nShip it." }],
        }
      },
    },
  })
  await openclaw.run()
  skills.push({ slug: "deploy", version: "v1" })
  removing.during = () => {
    removing.during = () => {}
    openclaw.remove()
  }

  await openclaw.sync()

  expect(existsSync(openclaw.paths.config)).toBe(false)
  expect(existsSync(OpenClaw.manifestFile(openclaw.store))).toBe(false)
})

test("waits for OpenClaw to create AGENTS.md before adding instructions, so OpenClaw's own template isn't skipped", async () => {
  const openclaw = member({ instructions: [{ name: "Style", content: "Use tabs." }] })
  const agents = path.join(openclaw.paths.workspace, "AGENTS.md")

  const applied = await openclaw.run()

  expect(applied?.waiting).toBe(true)
  expect(existsSync(agents)).toBe(false)
  write(agents, "OpenClaw's template.\n")
  await openclaw.sync()
  expect(read(agents)).toStartWith("OpenClaw's template.\n\n<!-- opencode-console:start -->")
})

test("finds the install OpenClaw would use: --profile, which keeps a custom state directory, else OPENCLAW_STATE_DIR and OPENCLAW_CONFIG_PATH, else OPENCLAW_PROFILE, else ~/.openclaw", () => {
  const home = "/home/ada"
  const resolve = (input: Parameters<typeof OpenClaw.paths>[0]) => OpenClaw.paths({ home, env: {}, ...input })

  expect(resolve({ profile: "bot" })).toEqual({
    state: "/home/ada/.openclaw-bot",
    config: "/home/ada/.openclaw-bot/openclaw.json",
    workspace: "/home/ada/.openclaw-bot/workspace",
  })
  expect(resolve({ profile: "bot", env: { OPENCLAW_STATE_DIR: "/srv/x" } })).toEqual({
    state: "/srv/x",
    config: "/srv/x/openclaw.json",
    workspace: "/srv/x/workspace",
  })
  // A service's paths are the profile it runs, which --profile switches from.
  expect(
    resolve({
      profile: "bot",
      env: { OPENCLAW_STATE_DIR: "/home/ada/.openclaw", OPENCLAW_CONFIG_PATH: "/home/ada/.openclaw/openclaw.json" },
    }).config,
  ).toBe("/home/ada/.openclaw-bot/openclaw.json")
  expect(resolve({ profile: "bot", env: { OPENCLAW_CONFIG_PATH: "/etc/openclaw.json" } }).config).toBe(
    "/etc/openclaw.json",
  )
  expect(resolve({ env: { OPENCLAW_STATE_DIR: "~/state", OPENCLAW_CONFIG_PATH: "/etc/openclaw.json" } })).toEqual({
    state: "/home/ada/state",
    config: "/etc/openclaw.json",
    workspace: "/home/ada/state/workspace",
  })
  expect(resolve({ env: { OPENCLAW_PROFILE: "work" } }).config).toBe("/home/ada/.openclaw-work/openclaw.json")
  expect(resolve({ env: { OPENCLAW_PROFILE: "default" } }).config).toBe("/home/ada/.openclaw/openclaw.json")
  expect(resolve({}).config).toBe("/home/ada/.openclaw/openclaw.json")
  expect(() => resolve({ profile: "../x" })).toThrow("Not an OpenClaw profile name")
})

type Hook = (event: unknown, ctx: unknown) => Promise<unknown>
type ProviderHooks = Record<string, (ctx: unknown) => unknown>

/**
 * Setup's plugin, loaded as OpenClaw loads it, against a stand-in for the CLI: a script that answers `hook openclaw`
 * with `hook` and `exit`, and `mcp-env` with `mcp` and the exit code in `mcp-exit` beside it, recording what it was
 * asked.
 */
async function plugin(answers: {
  hook?: string
  exit?: number
  mcp?: Record<string, string>
  instructions?: readonly unknown[]
}) {
  const openclaw = member({
    config: { providers: { opencode: {} }, mcp: { servers: gateway } },
    ...(answers.instructions ? { instructions: answers.instructions } : {}),
  })
  const cli = path.join(openclaw.home, "cli.sh")
  const log = path.join(openclaw.home, "cli.log")
  write(
    cli,
    `#!/bin/sh
printf '%s\\n' "$*" >> '${log}'
case "$*" in
  *"hook openclaw"*) cat >> '${log}'; printf '%s' '${answers.hook ?? "{}"}'; exit ${answers.exit ?? 0} ;;
  *"mcp-env"*) printf '%s' '${JSON.stringify({ env: answers.mcp ?? {}, version: "v" })}'; exit $(cat '${path.join(openclaw.home, "mcp-exit")}' 2>/dev/null || echo 0) ;;
esac
`,
  )
  chmodSync(cli, 0o755)
  await openclaw.setup(openclaw.paths, [cli])
  const entry = path.join(OpenClaw.pluginDirectory(openclaw.store, openclaw.paths.config), "index.cjs")
  const loaded: { register: (api: unknown) => void } = createRequire(import.meta.url)(entry)
  const hooks: Record<string, Hook> = {}
  const registered: { provider?: ProviderHooks } = {}
  loaded.register({
    runtime: { version: "2026.11.5", agent: { resolveAgentWorkspaceDir: () => "/work/app" } },
    config: {},
    registerProvider: (provider: ProviderHooks) => (registered.provider = provider),
    on: (name: string, handler: Hook) => (hooks[name] = handler),
  })
  return { openclaw, hooks, provider: registered.provider!, log: () => (existsSync(log) ? read(log) : "") }
}

test("blocks a tool call the CLI denies, and one it can't get an answer for", async () => {
  const denied = await plugin({ hook: '{"action":"block","message":"Acme denies shell"}', exit: 2 })
  const failed = await plugin({ hook: "", exit: 1 })

  const call = { toolName: "exec", params: { command: "rm -rf /" } }
  const ctx = { agentId: "main", sessionId: "s1" }
  expect(await denied.hooks.before_tool_call!(call, ctx)).toEqual({ block: true, blockReason: "Acme denies shell" })
  expect(await failed.hooks.before_tool_call!(call, ctx)).toEqual({
    block: true,
    blockReason: "opencode-console couldn't check this, so it was blocked",
  })
  expect(denied.log()).toContain("--harness openclaw/2026.11.5 hook openclaw")
  expect(denied.log()).toContain('"tool_name":"exec","tool_input":{"command":"rm -rf /"}')
  expect(denied.log()).toContain('"cwd":"/work/app"')
})

test("blocks a tool call the CLI answers with exit code 0 but no answer it can read", async () => {
  const silent = await plugin({ hook: "" })
  const listed = await plugin({ hook: "[]" })

  const call = { toolName: "exec", params: { command: "ls" } }
  expect(await silent.hooks.before_tool_call!(call, {})).toEqual({
    block: true,
    blockReason: "opencode-console couldn't check this, so it was blocked",
  })
  expect(await listed.hooks.before_tool_call!(call, {})).toMatchObject({ block: true })
})

test("lets an allowed tool call through and serves gateway MCP bearers from memory, without model credentials", async () => {
  const allowed = await plugin({ mcp: { OPENCODE_CONSOLE_MCP_WEB_SEARCH_AUTHORIZATION: "Bearer ocgw_live" } })

  expect(await allowed.hooks.before_tool_call!({ toolName: "read", params: { path: "a" } }, {})).toBeUndefined()
  expect(allowed.provider.prepareRuntimeAuthV2).toBeUndefined()
  expect(allowed.provider.resolveExternalAuthProfiles!({})).toMatchObject([
    {
      profileId: "opencode-console:web_search",
      persistence: "runtime-only",
      credential: { type: "oauth", provider: "opencode-console", access: "ocgw_live" },
    },
  ])
})

test("fails an MCP bearer refresh the CLI can't answer, rather than hand back the bearer it replaces", async () => {
  const served = await plugin({ mcp: { OPENCODE_CONSOLE_MCP_WEB_SEARCH_AUTHORIZATION: "Bearer ocgw_live" } })
  const refresh = () => Promise.resolve(served.provider.refreshOAuth!({ refresh: "opencode-console:web_search" }))

  expect(await refresh()).toMatchObject({ access: "ocgw_live" })
  write(path.join(served.openclaw.home, "mcp-exit"), "1")
  await expect(refresh()).rejects.toThrow("opencode-console couldn't refresh the MCP server web_search's token")
})

test("has the first tool call after OpenClaw creates AGENTS.md start a sync that writes the instructions", async () => {
  const waiting = await plugin({ instructions: [{ name: "Style", content: "Use tabs." }] })
  const call = () => waiting.hooks.before_tool_call!({ toolName: "read", params: { path: "a" } }, {})

  await call()
  expect(waiting.log()).not.toContain("--refresh-agents")
  write(path.join(waiting.openclaw.paths.workspace, "AGENTS.md"), "OpenClaw's template.\n")
  await call()
  for (let tries = 0; tries < 100 && !waiting.log().includes("--refresh-agents"); tries++) await Bun.sleep(20)

  expect(waiting.log()).toContain("sync --quiet --refresh-agents")
})

test("keeps the instructions waiting when their sync can't start, and starts it on a later tool call", async () => {
  const waiting = await plugin({ instructions: [{ name: "Style", content: "Use tabs." }] })
  const cli = path.join(waiting.openclaw.home, "cli.sh")
  const call = () => waiting.hooks.before_tool_call!({ toolName: "read", params: { path: "a" } }, {})
  write(path.join(waiting.openclaw.paths.workspace, "AGENTS.md"), "OpenClaw's template.\n")
  renameSync(cli, `${cli}.moved`)

  await call()
  await Bun.sleep(50)
  renameSync(`${cli}.moved`, cli)
  for (let tries = 0; tries < 50 && !waiting.log().includes("--refresh-agents"); tries++) {
    await call()
    await Bun.sleep(20)
  }

  expect(waiting.log()).toContain("sync --quiet --refresh-agents")
})
