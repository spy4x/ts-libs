// The background lead publishes the packages listed in `.ringmaster/release.json`. A member
// missing from that list would never be checked on JSR after a release.

import { expect } from "@std/expect"
import { describe, it } from "@std/testing/bdd"
import { workspaceDirs } from "./contract.ts"

const root = new URL("../../", import.meta.url)

describe(".ringmaster/release.json", () => {
  it("lists exactly the workspace members' package names for JSR", async () => {
    const recipe = JSON.parse(
      await Deno.readTextFile(new URL(".ringmaster/release.json", root)),
    ) as { jsr: string[] }
    const dirs = workspaceDirs(await Deno.readTextFile(new URL("deno.jsonc", root)))
    const names: string[] = []
    for (const dir of dirs) {
      names.push(JSON.parse(await Deno.readTextFile(new URL(`${dir}/deno.json`, root))).name)
    }
    expect(dirs.length).toBeGreaterThan(0)
    expect([...recipe.jsr].sort()).toEqual(names.sort())
  })
})
