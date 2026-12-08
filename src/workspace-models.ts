export * as WorkspaceModels from "./workspace-models"

import { Effect } from "effect"
import { ConsoleClient } from "./console-client"
import { ConsoleCredentials } from "./credentials"
import { SettingsFile } from "./settings-file"
import type { ConsoleStore } from "./store"

/** A model a member may run a coding agent on, from `GET /api/v1/models`. */
export interface Listed {
  /** The provider ID config gives it: `opencode`, `opencode-go` or `console-<slug>`. */
  readonly provider: string
  readonly providerName: string | undefined
  readonly id: string
  /** Its models.dev v2 entry, with `api` naming the Console URL that serves it. */
  readonly entry: Record<string, unknown>
}

/**
 * The chat models a member may run an agent on, OpenCode's own first, then Go's, then the workspace's connections':
 * models that take tools (`capabilities.tools.supported`) and answer in text without audio (`modalities.output`).
 * Moderation and audio models a provider lists as chat models drop out here, even when they also answer in text.
 */
export function list(document: ConsoleClient.ModelsDocument): Listed[] {
  return Object.entries(document)
    .toSorted(([left], [right]) => rank(left) - rank(right))
    .flatMap(([provider, item]) =>
      Object.entries(item.models).flatMap(([id, entry]) =>
        agentic(entry) ? [{ provider, providerName: item.name, id, entry }] : [],
      ),
    )
}

/**
 * The newest Claude model of the first family that has one, from the first provider with one (OpenCode's, then Go's,
 * then the workspace's connections), else the first model listed, so a default always names a model the member may use.
 */
export function newest(listed: readonly Listed[], ...families: string[]) {
  const pick = (family: string) =>
    listed
      .filter((model) => model.id.toLowerCase().includes("claude") && model.id.toLowerCase().includes(family))
      .toSorted(
        (left, right) => rank(left.provider) - rank(right.provider) || released(right).localeCompare(released(left)),
      )[0]
  return families.map(pick).find((model) => model !== undefined) ?? listed[0]
}

/**
 * The default models for `setup --go`, which a Go subscription covers. `strong` is the main and `opus` default, `second`
 * the `sonnet` one and `fast` the `haiku` (background) one; each preference list names Go's featured models, so a slot
 * doesn't follow whichever Go model shipped last. No slot takes a model that needs the Global region, which a workspace
 * allows only once it opts in, so a slot whose models the catalog doesn't list takes the first Go model any workspace
 * can use. Undefined without one, so no Go access.
 */
export function go(listed: readonly Listed[]) {
  const models = goModels(listed).filter((model) => !GO_NEEDS_GLOBAL.includes(model.id))
  if (models.length === 0) return undefined
  const pick = (...ids: string[]) =>
    ids.map((id) => models.find((model) => model.id === id)).find((model) => model !== undefined) ?? models[0]!
  return {
    strong: pick(...GO_STRONG),
    second: pick(...GO_STRONG.toReversed()),
    fast: pick(...GO_FAST),
  }
}

/** Go's models, which the Console lists only with a Go subscription. */
export function goModels(listed: readonly Listed[]) {
  return listed.filter((model) => model.provider === "opencode-go")
}

/**
 * What `setup --go` can use: `none` without Go's models, `global` when every one needs the Global region, else `ok`.
 */
export const goAccess = Effect.fn("WorkspaceModels.goAccess")(function* (store: ConsoleStore.Info) {
  const credential = yield* ConsoleCredentials.fresh(store)
  const listed = credential ? list(yield* ConsoleClient.fetchModels(credential)) : []
  if (goModels(listed).length === 0) return "none" as const
  return go(listed) ? ("ok" as const) : ("global" as const)
})

/** Go's strongest featured models, strongest first, and its fastest, cheapest one. */
export const GO_STRONG = ["glm-5.3", "kimi-k3.1-pro"]
export const GO_FAST = ["hy4-flash"]

/**
 * Go models hosted outside Europe and the United States, which the gateway refuses a workspace whose privacy settings
 * don't allow the Global region (the default): Console's built-in list, `globalRegionDefaults` in opencode-console's
 * packages/schema/src/model-compliance.ts, and the models the live registry flags `globalRegion` (revision 2831).
 */
export const GO_NEEDS_GLOBAL = [
  "deepseek-v4-flash",
  "deepseek-v4-pro",
  "deepseek-flash",
  "deepseek-v4.1-flash",
  "longcat-2.5",
  "longcat-2.5-free",
]

/** The gateway's root, from any model's base URL: Zen's and Go's protocol paths, or a connection's. */
export function inferenceRoot(listed: readonly Listed[]) {
  return listed
    .flatMap((model) => Object.values(SettingsFile.record(model.entry.api)))
    .flatMap((api) => SettingsFile.text(SettingsFile.record(api).base_url) ?? [])
    .map(
      (baseURL) =>
        baseURL.match(/^(https?:\/\/.+?)\/(?:go\/)?(?:anthropic\/v1|openai\/v1|google\/v1beta|v1)\/?$/)?.[1] ??
        baseURL.match(/^(https?:\/\/.+?)\/custom\/[^/]+(?:\/.*)?$/)?.[1],
    )
    .find((item) => item !== undefined)
}

function agentic(entry: Record<string, unknown>) {
  const tools = SettingsFile.record(SettingsFile.record(entry.capabilities).tools).supported
  const output = SettingsFile.record(entry.modalities).output
  return (
    (entry.type ?? "chat") === "chat" &&
    tools !== false &&
    (!Array.isArray(output) || (output.includes("text") && !output.includes("audio")))
  )
}

function released(model: Listed) {
  return SettingsFile.text(model.entry.release_date) ?? ""
}

// OpenCode's own models first, then Go's, then the workspace's connections.
function rank(provider: string) {
  return provider === "opencode" ? 0 : provider === "opencode-go" ? 1 : 2
}
