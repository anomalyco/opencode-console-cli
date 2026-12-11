import { afterEach, expect, test } from "bun:test"
import { Effect } from "effect"
import { ConsoleStore } from "../src/store"
import { removeStores, temporaryStore } from "./support/console"

afterEach(removeStores)

/** `unchanged` over the sign-in and the stored watches, with how many times it read them. */
function counted() {
  const store = temporaryStore()
  const files = [ConsoleStore.credentialFile(store), ConsoleStore.watchesFile(store)] as const
  const reads = { count: 0 }
  const read = ConsoleStore.unchanged(
    files,
    Effect.sync(() => {
      reads.count += 1
      return files.map((file) => ConsoleStore.read(file) ?? null)
    }),
  )
  return { files, reads, read: () => Effect.runSync(read) }
}

test("answers from its last read while neither file changed", () => {
  const { files, reads, read } = counted()
  ConsoleStore.write(files[0], "signed-in")

  const answers = [read(), read(), read()]

  expect([answers, reads.count]).toEqual([Array.from({ length: 3 }, () => ["signed-in", null]), 1])
})

test("reads again once a file is written with the same contents, straight after the last write", () => {
  const { files, reads, read } = counted()
  ConsoleStore.write(files[1], "{}")
  read()

  ConsoleStore.write(files[1], "{}")
  read()

  expect(reads.count).toBe(2)
})

test("reads the new contents once a file it watches appears", () => {
  const { files, read } = counted()
  read()

  ConsoleStore.write(files[1], "watching")

  expect(read()).toEqual([null, "watching"])
})

test("reads again once a file it watches is removed", () => {
  const { files, read } = counted()
  ConsoleStore.write(files[0], "signed-in")
  read()

  ConsoleStore.remove(files[0])

  expect(read()).toEqual([null, null])
})
