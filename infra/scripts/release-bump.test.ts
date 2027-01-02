import { expect } from "@std/expect"
import { describe, it } from "@std/testing/bdd"
import { workspaceDirs } from "./contract.ts"
import { FAKE_ROOT, fakeFiles } from "./_fake-files.ts"
import { checkPackageJson } from "./package-json.ts"
import { snapshotText } from "./postgres-schemas.ts"
import {
  isGreater,
  planBumps,
  planRelease,
  readRelease,
  setVersion,
  writeRelease,
} from "./release-bump.ts"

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
  const sql = new Map([["A_POSTGRES_SCHEMA", "one"]])
  const unchanged = { current: sql, snapshot: sql, changelog: "## Unreleased\n\n## 1.130.0\n" }
  const changed = {
    current: new Map([["A_POSTGRES_SCHEMA", "two"]]),
    snapshot: sql,
    changelog: "## Unreleased\n\n### Upgrade\n\n- `A_POSTGRES_SCHEMA`\n\n## 1.130.0\n",
  }
  const render = () => Promise.resolve("llms\n")

  it("refuses a missing upgrade note before it renders anything", async () => {
    let rendered = false
    const spy = () => {
      rendered = true
      return Promise.resolve("")
    }
    const noNote = { ...changed, changelog: unchanged.changelog }
    await expect(planRelease("1.131.0", configs, spy, noNote)).rejects.toThrow("A_POSTGRES_SCHEMA")
    expect(rendered).toBe(false)
  })

  it("plans the current SQL as the snapshot and renames Unreleased to the version", async () => {
    const plan = await planRelease("1.131.0", configs, render, changed)
    expect(plan.snapshot).toBe(snapshotText(changed.current))
    expect(plan.changelog).toBe(
      "## Unreleased\n\n## 1.131.0\n\n### Upgrade\n\n- `A_POSTGRES_SCHEMA`\n\n## 1.130.0\n",
    )
  })

  it("keeps the changelog and rewrites an identical snapshot when nothing changed", async () => {
    const plan = await planRelease("1.131.0", configs, render, unchanged)
    expect(plan.changelog).toBe(unchanged.changelog)
    expect(plan.snapshot).toBe(snapshotText(unchanged.snapshot))
  })

  it("renders llms.txt at the new version and plans that text with the configs", async () => {
    const versions: string[] = []
    const render = (version: string) => {
      versions.push(version)
      return Promise.resolve(`llms at ${version}\n`)
    }
    expect(await planRelease("1.131.0", configs, render, unchanged)).toEqual({
      configs: new Map([["net", config("net", "1.131.0")]]),
      llms: "llms at 1.131.0\n",
      snapshot: snapshotText(unchanged.current),
      changelog: unchanged.changelog,
    })
    expect(versions).toEqual(["1.131.0"])
  })

  it("refuses a bad version before it renders anything", async () => {
    let rendered = false
    const render = () => {
      rendered = true
      return Promise.resolve("")
    }
    await expect(planRelease("1.130.0", configs, render, unchanged)).rejects.toThrow("not greater")
    expect(rendered).toBe(false)
  })

  it("returns no plan when the render fails, so nothing is written", async () => {
    const render = () => Promise.reject(new Error("blank summary"))
    await expect(planRelease("1.131.0", configs, render, unchanged)).rejects.toThrow(
      "blank summary",
    )
  })
})

describe("a release with note files", () => {
  const current = new Map([["A_POSTGRES_SCHEMA", "two"]])
  const render = () => Promise.resolve("llms\n")
  const note = "- `A_POSTGRES_SCHEMA`: run `SELECT $1`.\n"
  const repository = () =>
    fakeFiles({
      "deno.jsonc": `{ "workspace": ["./net"] }`,
      "net/deno.json": CONFIG,
      "infra/postgres-schemas.json": snapshotText(new Map([["A_POSTGRES_SCHEMA", "one"]])),
      "CHANGELOG.md": "# Changelog\n\n## Unreleased\n\n## 1.130.0\n",
      "changelog.d/b.md": "- second\n",
      "changelog.d/a.md": note,
    })

  /** What `release:bump` does, over `repo`. */
  async function bump(repo: ReturnType<typeof repository>, version: string): Promise<void> {
    const release = await readRelease(FAKE_ROOT, version, render, current, repo.port)
    await writeRelease(FAKE_ROOT, release, repo.port)
  }

  it("moves the notes into the version's section and deletes their files last", async () => {
    const repo = repository()
    await bump(repo, "1.131.0")
    expect(repo.files.get("CHANGELOG.md")).toBe(
      `# Changelog\n\n## Unreleased\n\n## 1.131.0\n\n### Upgrade\n\n${note}- second\n\n` +
        `## 1.130.0\n`,
    )
    expect(repo.files.get("net/deno.json")).toBe(config("net", "1.131.0"))
    expect(repo.log).toEqual([
      "write net/deno.json",
      "write package.json",
      "write llms.txt",
      "write infra/postgres-schemas.json",
      "write CHANGELOG.md",
      "remove changelog.d/b.md",
      "remove changelog.d/a.md",
    ])
    await expect(checkPackageJson(FAKE_ROOT, repo.port)).resolves.toBeUndefined()
  })

  it("writes and deletes nothing when the version is refused", async () => {
    const repo = repository()
    await expect(bump(repo, "1.130.0")).rejects.toThrow("not greater")
    expect(repo.log).toEqual([])
  })

  it("keeps every note file when a write fails", async () => {
    const repo = repository()
    repo.port.writeTextFile = () => Promise.reject(new Error("disk full"))
    await expect(bump(repo, "1.131.0")).rejects.toThrow("disk full")
    expect(repo.log).toEqual([])
    expect(repo.files.get("changelog.d/a.md")).toBe(note)
  })
})
