import { expect } from "@std/expect"
import { describe, it } from "@std/testing/bdd"
import { workspaceDirs } from "./contract.ts"
import { isGreater, planBumps, planRelease, setVersion } from "./release-bump.ts"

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

describe("planRelease", () => {
  const configs = new Map([["net", CONFIG]])

  it("renders llms.txt at the new version and plans that text with the configs", async () => {
    const versions: string[] = []
    const render = (version: string) => {
      versions.push(version)
      return Promise.resolve(`llms at ${version}\n`)
    }
    expect(await planRelease("1.131.0", configs, render)).toEqual({
      configs: new Map([["net", config("net", "1.131.0")]]),
      llms: "llms at 1.131.0\n",
    })
    expect(versions).toEqual(["1.131.0"])
  })

  it("refuses a bad version before it renders anything", async () => {
    let rendered = false
    const render = () => {
      rendered = true
      return Promise.resolve("")
    }
    await expect(planRelease("1.130.0", configs, render)).rejects.toThrow("not greater")
    expect(rendered).toBe(false)
  })

  it("returns no plan when the render fails, so nothing is written", async () => {
    const render = () => Promise.reject(new Error("blank summary"))
    await expect(planRelease("1.131.0", configs, render)).rejects.toThrow("blank summary")
  })
})
