import { expect } from "@std/expect"
import { describe, it } from "@std/testing/bdd"
import { workspaceDirs } from "./contract.ts"
import { header } from "./llms.ts"
import { bumpLlmsHeader, currentVersion, isGreater, planBumps, setVersion } from "./release-bump.ts"

const root = new URL("../../", import.meta.url)

/** A member config at `version`. */
function config(name: string, version: string): string {
  return `{\n  "name": "@spy4x/${name}",\n  "version": "${version}",\n  "exports": "./mod.ts"\n}\n`
}

const CONFIG = config("net", "1.130.0")

describe("isGreater", () => {
  it("compares each part as a number, not as text", () => {
    expect(isGreater("1.130.0", "1.99.0")).toBe(true)
    expect(isGreater("2.0.0", "1.999.999")).toBe(true)
    expect(isGreater("1.130.1", "1.130.0")).toBe(true)
    expect(isGreater("1.99.0", "1.130.0")).toBe(false)
    expect(isGreater("1.130.0", "1.130.0")).toBe(false)
  })
})

describe("setVersion", () => {
  it("sets the new version and keeps every other byte", () => {
    expect(setVersion(CONFIG, "1.131.0")).toBe(CONFIG.replace(`"1.130.0"`, `"1.131.0"`))
  })

  it("refuses a version that is not a plain X.Y.Z", () => {
    for (const version of ["1.131", "v1.131.0", "1.131.0-beta.1", "1.0131.0", "", "1.131.0 "]) {
      expect(() => setVersion(CONFIG, version)).toThrow("not a plain X.Y.Z")
    }
  })

  it("refuses a version not greater than the current one", () => {
    expect(() => setVersion(CONFIG, "1.130.0")).toThrow("not greater")
    expect(() => setVersion(CONFIG, "1.99.9")).toThrow("not greater")
  })

  it("refuses a config with no version line", () => {
    expect(() => setVersion(`{ "name": "@spy4x/net" }\n`, "1.131.0")).toThrow("found 0")
  })

  it("refuses a config with two version lines", () => {
    const twice = CONFIG.replace(`"exports"`, `"version": "1.130.0",\n  "exports"`)
    expect(() => setVersion(twice, "1.131.0")).toThrow("found 2")
  })
})

describe("planBumps", () => {
  it("plans the new version for every member", () => {
    const configs = new Map([["net", CONFIG], ["time", config("time", "1.130.0")]])
    expect(planBumps("1.131.0", configs)).toEqual(
      new Map([["net", config("net", "1.131.0")], ["time", config("time", "1.131.0")]]),
    )
  })

  it("refuses members that do not share one current version", () => {
    const configs = new Map([["net", CONFIG], ["time", config("time", "1.129.0")]])
    expect(() => planBumps("1.131.0", configs)).toThrow("different versions: net 1.130.0, time")
  })

  it("names the member whose config refuses the version", () => {
    const configs = new Map([["net", CONFIG], ["time", `{ "name": "@spy4x/time" }\n`]])
    expect(() => planBumps("1.131.0", configs)).toThrow(`time/: expected one "version" line`)
  })

  it("refuses a malformed version before reading any member", () => {
    expect(() => planBumps("v1.131.0", new Map())).toThrow(/^"v1\.131\.0" is not a plain/)
  })

  it("refuses an empty workspace", () => {
    expect(() => planBumps("1.131.0", new Map())).toThrow("no members")
  })

  it("accepts every real member's config", async () => {
    const dirs = workspaceDirs(await Deno.readTextFile(new URL("deno.jsonc", root)))
    const configs = new Map<string, string>()
    for (const dir of dirs) {
      configs.set(dir, await Deno.readTextFile(new URL(`${dir}/deno.json`, root)))
    }
    expect(planBumps("999.0.0", configs).size).toBe(dirs.length)
  })
})

describe("bumpLlmsHeader", () => {
  const body =
    "@spy4x/net\tmodule\tjsr:@spy4x/net\tNetwork helpers.\n# export surface: sha256 abc\n"
  const at = (version: string) => header(version).join("\n") + "\n" + body

  it("swaps the header to the new version and keeps every other byte", () => {
    expect(bumpLlmsHeader(at("1.130.0"), "1.130.0", "1.131.0")).toBe(at("1.131.0"))
  })

  it("refuses a header at another version than the current one", () => {
    expect(() => bumpLlmsHeader(at("1.129.0"), "1.130.0", "1.131.0")).toThrow("deno task llms")
  })

  it("refuses a text with no header", () => {
    expect(() => bumpLlmsHeader("", "1.130.0", "1.131.0")).toThrow("deno task llms")
    expect(() => bumpLlmsHeader(body, "1.130.0", "1.131.0")).toThrow("deno task llms")
  })

  it("bumps the real llms.txt to a header llms.test.ts accepts", async () => {
    const text = await Deno.readTextFile(new URL("llms.txt", root))
    const current = currentVersion(await Deno.readTextFile(new URL("net/deno.json", root)))
    const bumped = bumpLlmsHeader(text, current, "999.0.0")
    expect(bumped.startsWith(header("999.0.0").join("\n") + "\n")).toBe(true)
  })
})
