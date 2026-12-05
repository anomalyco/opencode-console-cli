import { afterEach, expect, test } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { SettingsFile } from "../src/settings-file"

const roots: string[] = []
afterEach(() => {
  roots.splice(0).forEach((root) => rmSync(root, { recursive: true, force: true }))
})

function temporaryFile(contents: string) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "opencode-console-settings-"))
  roots.push(dir)
  const file = path.join(dir, "settings.json")
  writeFileSync(file, contents, "utf8")
  return file
}

test("reads a JSON settings file prefixed with a UTF-8 BOM", () => {
  const file = temporaryFile('\uFEFF{"env":{"ANTHROPIC_BASE_URL":"https://console.test"}}\n')

  expect(SettingsFile.read(file)).toEqual({ env: { ANTHROPIC_BASE_URL: "https://console.test" } })
})

test("treats a file containing only a UTF-8 BOM and whitespace as empty", () => {
  const file = temporaryFile("\uFEFF  \r\n")

  expect(SettingsFile.read(file)).toBeUndefined()
})

test("rejects a UTF-8 BOM file whose contents are not a JSON object", () => {
  const file = temporaryFile("\uFEFF[1, 2, 3]\n")

  expect(() => SettingsFile.read(file)).toThrow("isn't valid JSON")
})
