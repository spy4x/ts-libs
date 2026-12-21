import { expect } from "@std/expect"
import { describe, it } from "@std/testing/bdd"
import { workspaceDirs } from "./contract.ts"
import {
  assertPackagesListed,
  createDenoTest,
  HOST_IMPORT,
  isUnitTestFile,
  listFiles,
  platformParts,
  prepareBundle,
  RUNTIME_TEST_EXCLUDED,
  RUNTIME_TEST_ROOTS,
  RUNTIME_TEST_SKIPPED,
  type RuntimeSkip,
  selectRuntimeTestFiles,
} from "./test-runtimes.ts"

type Run = (host: unknown) => Promise<void>
const AsyncFunction = (async () => {}).constructor as new (arg: string, body: string) => Run

/**
 * Runs a prepared bundle as Node would, on a fake host, and returns what the host was given: the
 * real header and footer run, only the line that imports `node:test` is swapped.
 */
async function runPrepared(bundle: string, skips: Record<string, RuntimeSkip>) {
  const { host, registered } = fakeHost()
  const code = prepareBundle(bundle, skips).replace(HOST_IMPORT, "const __hostTest = host")
  await new AsyncFunction("host", code)(host)
  return registered
}

/** Runs the footer's test of a prepared bundle and returns its error, if any. */
async function footerError(registered: Awaited<ReturnType<typeof runPrepared>>) {
  const footer = registered.find(({ name }) =>
    name === "every skipped name names a test or step of this file"
  )
  if (!footer) throw new Error("the prepared bundle registered no footer test")
  for (const entry of registered) if (!entry.skipped && entry !== footer) await entry.run()
  return await Promise.resolve().then(footer.run).then(
    () => undefined,
    (reason: unknown) => reason as Error,
  )
}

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
    const files = (await Promise.all(RUNTIME_TEST_ROOTS.map(listFiles))).flat()
    const tests = selectRuntimeTestFiles(files, RUNTIME_TEST_EXCLUDED, RUNTIME_TEST_SKIPPED)
    expect(tests).toContain("platform/universal/text.test.ts")
    expect(tests).toContain("search/mod.test.ts")
    expect(tests).toContain("platform/rate-limit/hono.test.ts")
    expect(tests).toContain("server/db/migrate-reader-runtime.test.ts")
    expect(tests).toContain("server/db/sqlite-runtime.test.ts")
    expect(tests).toContain("server/subscribers/file-store-runtime.test.ts")
  })

  it("lists a root that is a file as itself and throws on a root that is gone", async () => {
    expect(await listFiles("infra/scripts/test-runtimes.ts")).toEqual([
      "infra/scripts/test-runtimes.ts",
    ])
    await expect(listFiles("infra/scripts/gone.test.ts")).rejects.toThrow()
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

  it("fails the file on a skipped name that no test or step has and the file does not spell out", async () => {
    const registered = await runPrepared(`Deno.test("kept", () => {})`, {
      renamed: { reason: "why" },
    })
    expect((await footerError(registered))?.message).toBe("Skipped names not found: renamed")
  })

  it("passes a skipped step inside a skipped test, although the step never runs", async () => {
    const bundle = `Deno.test("outer", async (t) => { await t.step("inner", () => {}) })`
    const registered = await runPrepared(bundle, {
      outer: { reason: "why" },
      inner: { reason: "why" },
    })
    expect(registered.find(({ name }) => name === "outer")?.skipped).toBe(true)
    expect(await footerError(registered)).toBeUndefined()
  })
})

describe("assertPackagesListed", () => {
  it("throws on a package that neither runs on Node and Bun nor is named Deno-only", () => {
    expect(() => assertPackagesListed(["net", "fresh"], ["net"], {})).toThrow("fresh")
    expect(() => assertPackagesListed(["platform"], ["platform/server"], {})).not.toThrow()
  })

  it("throws on a platform subfolder that no root covers unless it is named Deno-only", () => {
    const packages = ["platform", "platform/api"]
    expect(() => assertPackagesListed(packages, ["platform/server"], {})).toThrow("platform/api")
    expect(() => assertPackagesListed(packages, ["platform/server"], { "platform/api": "why" }))
      .not.toThrow()
  })

  it("throws on a Deno-only name that is no package or that a root covers", () => {
    expect(() => assertPackagesListed(["net"], ["net"], { gone: "why" })).toThrow("gone")
    expect(() => assertPackagesListed(["net"], ["net"], { net: "why" })).toThrow("net")
  })

  it("accepts the repository's workspace: every package is run or named Deno-only", async () => {
    const packages = [
      ...workspaceDirs(await Deno.readTextFile("deno.jsonc")),
      ...await platformParts(),
    ]
    expect(packages).toContain("net")
    expect(packages).toContain("platform/api")
    assertPackagesListed(packages)
  })
})
