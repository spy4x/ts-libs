import { assertEquals, assertRejects, assertThrows } from "@std/assert"
import { describe, it } from "@std/testing/bdd"
import { loggedErrors, withProperties } from "./properties.ts"

describe("withProperties", () => {
  it("replaces a property inside the callback and restores it afterwards", () => {
    const target = { name: "real" }
    const seen = withProperties(target, { name: "fake" }, () => target.name)
    assertEquals(seen, "fake")
    assertEquals(target.name, "real")
  })

  it("deletes a property that did not exist before", () => {
    const target: Record<string, unknown> = {}
    withProperties(target, { added: 1 }, () => assertEquals(target.added, 1))
    assertEquals("added" in target, false)
  })

  it("removes a property set to undefined and brings it back afterwards", () => {
    const target: Record<string, unknown> = { Deno: "real" }
    withProperties(target, { Deno: undefined }, () => assertEquals("Deno" in target, false))
    assertEquals(target.Deno, "real")
  })

  it("restores every property when the callback throws", () => {
    const target: Record<string, unknown> = { name: "real" }
    assertThrows(
      () =>
        withProperties(target, { name: "fake", added: 1 }, () => {
          throw new Error("boom")
        }),
      Error,
      "boom",
    )
    assertEquals(target, { name: "real" })
  })

  it("keeps the swap until an async callback settles, then restores it", async () => {
    const target = { name: "real" }
    let release = () => {}
    const pending = withProperties(target, { name: "fake" }, async () => {
      await new Promise<void>((resolve) => release = resolve)
      return target.name
    })
    assertEquals(target.name, "fake")
    release()
    assertEquals(await pending, "fake")
    assertEquals(target.name, "real")
  })

  it("restores every property when an async callback rejects", async () => {
    const target: Record<string, unknown> = { name: "real" }
    await assertRejects(
      () =>
        withProperties(target, { name: "fake", added: 1 }, () => Promise.reject(new Error("x"))),
      Error,
      "x",
    )
    assertEquals(target, { name: "real" })
  })

  it("rejects a key the typed target does not have", () => {
    const target = { name: "real" }
    // @ts-expect-error `nmae` is not a property of the target
    withProperties(target, { nmae: "fake" }, () => {})
  })

  it("restores at once for a thenable that is not a Promise", () => {
    const target = { name: "real" }
    const thenable = { then: () => {} }
    const result = withProperties(target, { name: "fake" }, () => thenable)
    assertEquals(result, thenable)
    assertEquals(target.name, "real")
  })

  it("restores the outer swap when a nested swap of the same property ends", () => {
    const target = { name: "real" }
    withProperties(target, { name: "outer" }, () => {
      withProperties(target, { name: "inner" }, () => assertEquals(target.name, "inner"))
      assertEquals(target.name, "outer")
    })
    assertEquals(target.name, "real")
  })

  it("throws instead of leaving a property it cannot remove in place", () => {
    const target = Object.defineProperty({}, "fixed", { value: 1, configurable: false })
    assertThrows(() => withProperties(target, { fixed: undefined }, () => {}), TypeError, "fixed")
  })
})

describe("loggedErrors", () => {
  it("records what console.error got instead of printing it, and restores it", async () => {
    const original = console.error
    const logged = await loggedErrors(() => {
      console.error("first", 1)
      console.error(new Error("second"))
      return Promise.resolve()
    })
    assertEquals(logged.length, 2)
    assertEquals(logged[0], ["first", 1])
    assertEquals((logged[1][0] as Error).message, "second")
    assertEquals(console.error, original)
  })

  it("restores console.error when the callback rejects", async () => {
    const original = console.error
    await assertRejects(() => loggedErrors(() => Promise.reject(new Error("boom"))), Error, "boom")
    assertEquals(console.error, original)
  })
})
