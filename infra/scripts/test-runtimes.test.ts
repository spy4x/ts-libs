import { expect } from "@std/expect"
import { describe, it } from "@std/testing/bdd"
import {
  createDenoTest,
  isUnitTestFile,
  prepareBundle,
  RUNTIME_TEST_EXCLUDED,
  RUNTIME_TEST_ROOTS,
  RUNTIME_TEST_SKIPPED,
  selectRuntimeTestFiles,
} from "./test-runtimes.ts"

/** A host `test` that records what it is given, and runs nothing until asked. */
function fakeHost() {
  const registered: { name: string; skipped: boolean; run: () => Promise<void> }[] = []
  const host = Object.assign(
    (name: string, run: () => Promise<void>) => registered.push({ name, skipped: false, run }),
    {
      skip: (name: string, run: () => Promise<void>) =>
        registered.push({ name, skipped: true, run }),
    },
  )
  return { host, registered }
}

async function listUnder(root: string): Promise<string[]> {
  const files: string[] = []
  for await (const entry of Deno.readDir(root)) {
    const path = `${root}/${entry.name}`
    if (entry.isDirectory) files.push(...await listUnder(path))
    else files.push(path)
  }
  return files
}

describe("selectRuntimeTestFiles", () => {
  it("keeps unit test files only, leaves out the excluded ones, and sorts them", () => {
    const files = [
      "net/b.test.ts",
      "net/a.test.ts",
      "net/a.ts",
      "net/c.integration.test.ts",
      "net/d.vips.test.ts",
      "net/e.test.ts",
    ]
    expect(selectRuntimeTestFiles(files, { "net/e.test.ts": "why" }, {}))
      .toEqual(["net/a.test.ts", "net/b.test.ts"])
    expect(isUnitTestFile("net/c.integration.test.ts")).toBe(false)
  })

  it("throws on an excluded or skipped-in file that is not a unit test file", () => {
    expect(() => selectRuntimeTestFiles(["net/a.test.ts"], { "net/gone.test.ts": "why" }, {}))
      .toThrow("net/gone.test.ts")
    expect(() => selectRuntimeTestFiles(["net/a.test.ts"], {}, { "net/moved.test.ts": {} }))
      .toThrow("net/moved.test.ts")
  })

  it("accepts the repository's own lists: every file they name exists", async () => {
    const files = (await Promise.all(RUNTIME_TEST_ROOTS.map(listUnder))).flat()
    const tests = selectRuntimeTestFiles(files, RUNTIME_TEST_EXCLUDED, RUNTIME_TEST_SKIPPED)
    expect(tests).toContain("platform/universal/text.test.ts")
    expect(tests).toContain("search/mod.test.ts")
  })
})

describe("createDenoTest", () => {
  it("takes every call shape of Deno.test and skips an ignored test", async () => {
    const { host, registered } = fakeHost()
    const { test } = createDenoTest(host, [])
    const ran: string[] = []
    test("by name", () => void ran.push("by name"))
    test("with options", { ignore: false }, () => void ran.push("with options"))
    test({ name: "by definition", fn: () => void ran.push("by definition") })
    test({ name: "options first" }, () => void ran.push("options first"))
    test(function byFunction() {
      ran.push("byFunction")
    })
    test({ name: "ignored", ignore: true, fn: () => void ran.push("ignored") })
    for (const entry of registered) if (!entry.skipped) await entry.run()
    expect(registered.map(({ name, skipped }) => [name, skipped])).toEqual([
      ["by name", false],
      ["with options", false],
      ["by definition", false],
      ["options first", false],
      ["byFunction", false],
      ["ignored", true],
    ])
    expect(ran).toEqual(["by name", "with options", "by definition", "options first", "byFunction"])
  })

  it("runs every step after a failing one, then fails the test naming the failed steps", async () => {
    const { host, registered } = fakeHost()
    const { test } = createDenoTest(host, [])
    const ran: string[] = []
    test("steps", async (t: unknown) => {
      const context = t as { step: (name: string, fn: () => void) => Promise<boolean> }
      expect(
        await context.step("first", () => {
          throw new Error("first broke")
        }),
      ).toBe(false)
      expect(await context.step("second", () => void ran.push("second"))).toBe(true)
      await context.step("third", () => {
        throw new Error("third broke")
      })
    })
    const error = await registered[0].run().then(() => undefined, (reason: unknown) => reason)
    expect(ran).toEqual(["second"])
    expect(error).toBeInstanceOf(AggregateError)
    expect((error as AggregateError).message).toBe(`steps failed: "first", "third"`)

    test("one step", async (t: unknown) => {
      await (t as { step: (name: string, fn: () => void) => Promise<boolean> }).step("only", () => {
        throw new Error("only broke")
      })
    })
    const single = await registered[1].run().then(() => undefined, (reason: unknown) => reason)
    expect((single as Error).message).toBe(`step "only" failed`)
    expect(((single as Error).cause as Error).message).toBe("only broke")
  })

  it("skips a test or a step whose name is listed, and reports a listed name it never saw", async () => {
    const { host, registered } = fakeHost()
    const runtime = createDenoTest(host, ["skipped test", "skipped step", "renamed"])
    const ran: string[] = []
    runtime.test("skipped test", () => void ran.push("skipped test"))
    runtime.test("kept", async (t: unknown) => {
      const context = t as { step: (name: string, fn: () => void) => Promise<boolean> }
      expect(await context.step("skipped step", () => void ran.push("skipped step"))).toBe(false)
      await context.step("kept step", () => void ran.push("kept step"))
    })
    for (const entry of registered) if (!entry.skipped) await entry.run()
    expect(registered.map(({ skipped }) => skipped)).toEqual([true, false])
    expect(ran).toEqual(["kept step"])
    expect(runtime.unused()).toEqual(["renamed"])
  })
})

describe("prepareBundle", () => {
  it("replaces Deno.test only, and leaves every other use of Deno as it is", () => {
    const prepared = prepareBundle(
      `Deno.test("a", () => {})\nDeno.testing()\nnew Deno.errors.NotFound()`,
    )
    expect(prepared).toContain(`__runtimeDenoTest("a", () => {})`)
    expect(prepared).not.toContain(`Deno.test(`)
    expect(prepared).toContain("Deno.testing()")
    expect(prepared).toContain("new Deno.errors.NotFound()")
  })

  it("gives each runtime the names skipped on it, both when none is named", () => {
    const prepared = prepareBundle("", {
      both: { reason: "why" },
      "on Bun": { reason: "why", runtimes: ["bun"] },
    })
    expect(prepared).toContain(`{"node":["both"],"bun":["both","on Bun"]}`)
    expect(prepared).toContain("every skipped name names a test or step of this file")
  })
})
