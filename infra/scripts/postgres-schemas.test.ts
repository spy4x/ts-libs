import { expect } from "@std/expect"
import { describe, it } from "@std/testing/bdd"
import { FAKE_ROOT, fakeFiles } from "./_fake-files.ts"
import {
  addFragments,
  assertNotes,
  collectSchemas,
  discoverSchemas,
  missingNotes,
  parseSnapshot,
  readFragments,
  readSchemaState,
  releaseChangelog,
  snapshotText,
} from "./postgres-schemas.ts"

const root = new URL("../../", import.meta.url)

/** A changelog with an Unreleased section holding `unreleased`, and an older 1.148.0 section. */
function changelog(unreleased: string): string {
  return `# Changelog\n\n## Unreleased\n${unreleased}\n${OLD}`
}
const OLD = `## 1.148.0\n\n### Upgrade\n\n- \`A_POSTGRES_SCHEMA\`\n`
const NOTED = changelog(`\n### Upgrade\n\n- \`A_POSTGRES_SCHEMA\`: run it.\n`)
const snapshot = new Map([["A_POSTGRES_SCHEMA", "one"], ["B_POSTGRES_SCHEMA", "two"]])

describe("missingNotes", () => {
  it("passes when every export equals the snapshot and Unreleased is empty", () => {
    expect(missingNotes(snapshot, snapshot, changelog(""))).toEqual([])
  })

  it("passes when a changed export is named under Unreleased, Upgrade", () => {
    const current = new Map([...snapshot, ["A_POSTGRES_SCHEMA", "changed"]])
    expect(missingNotes(current, snapshot, NOTED)).toEqual([])
  })

  it("fails naming a changed export that has no note", () => {
    const current = new Map([...snapshot, ["B_POSTGRES_SCHEMA", "changed"]])
    expect(missingNotes(current, snapshot, NOTED)).toEqual(["B_POSTGRES_SCHEMA"])
  })

  it("fails when the only note sits under an older section", () => {
    const current = new Map([...snapshot, ["A_POSTGRES_SCHEMA", "changed"]])
    expect(missingNotes(current, snapshot, changelog(""))).toEqual(["A_POSTGRES_SCHEMA"])
  })

  it("fails when the note is under Unreleased but outside an Upgrade subsection", () => {
    const current = new Map([...snapshot, ["A_POSTGRES_SCHEMA", "changed"]])
    const text = changelog(`\n### Added\n\n- \`A_POSTGRES_SCHEMA\`\n`)
    expect(missingNotes(current, snapshot, text)).toEqual(["A_POSTGRES_SCHEMA"])
  })

  it("fails on a new export that is not in the snapshot and has no note", () => {
    const current = new Map([...snapshot, ["C_POSTGRES_SCHEMA", "new"]])
    expect(missingNotes(current, snapshot, changelog(""))).toEqual(["C_POSTGRES_SCHEMA"])
  })

  it("fails on an export in the snapshot that is gone from the code", () => {
    const current = new Map([["A_POSTGRES_SCHEMA", "one"]])
    expect(missingNotes(current, snapshot, changelog(""))).toEqual(["B_POSTGRES_SCHEMA"])
  })

  it("passes when a note names an export that did not change", () => {
    expect(missingNotes(snapshot, snapshot, NOTED)).toEqual([])
  })

  it("counts a whitespace-only difference as a change", () => {
    const current = new Map([...snapshot, ["A_POSTGRES_SCHEMA", "one "]])
    expect(missingNotes(current, snapshot, changelog(""))).toEqual(["A_POSTGRES_SCHEMA"])
  })

  it("passes without an Unreleased heading when nothing changed", () => {
    expect(missingNotes(snapshot, snapshot, "# Changelog\n")).toEqual([])
  })

  it("fails saying the heading is missing when something changed and there is none", () => {
    const current = new Map([...snapshot, ["A_POSTGRES_SCHEMA", "changed"]])
    expect(() => missingNotes(current, snapshot, "# Changelog\n")).toThrow("## Unreleased")
  })
})

describe("parseSnapshot", () => {
  it("reads a JSON object of strings", () => {
    expect(parseSnapshot(`{"A": "x"}`)).toEqual(new Map([["A", "x"]]))
  })

  it("rejects text that is not JSON, not an object, or holds a non-string", () => {
    for (const text of [``, `nope`, `[]`, `null`, `{"A": 1}`]) {
      expect(() => parseSnapshot(text)).toThrow("postgres-schemas.json")
    }
  })
})

describe("collectSchemas", () => {
  it("fails when the same export name is in two modules", () => {
    const module = { A_POSTGRES_SCHEMA: "x" }
    expect(() =>
      collectSchemas([
        { file: "a/x.ts", names: ["A_POSTGRES_SCHEMA"], module },
        { file: "b/y.ts", names: ["A_POSTGRES_SCHEMA"], module },
      ])
    ).toThrow("A_POSTGRES_SCHEMA")
  })

  it("fails when an export is not a string", () => {
    expect(() =>
      collectSchemas([{
        file: "a/x.ts",
        names: ["A_POSTGRES_SCHEMA"],
        module: { A_POSTGRES_SCHEMA: 1 },
      }])
    ).toThrow("A_POSTGRES_SCHEMA")
  })
})

describe("releaseChangelog", () => {
  it("renames Unreleased to the version and puts a fresh empty Unreleased above it", () => {
    expect(releaseChangelog(NOTED, "1.149.0")).toBe(
      `# Changelog\n\n## Unreleased\n\n## 1.149.0\n\n### Upgrade\n\n` +
        `- \`A_POSTGRES_SCHEMA\`: run it.\n\n${OLD}`,
    )
  })

  it("leaves the changelog as it is when Unreleased has no content", () => {
    expect(releaseChangelog(changelog(""), "1.149.0")).toBe(changelog(""))
  })
})

/** The notes folder as `addFragments` takes it, from name and text pairs. */
function notes(...entries: [string, string][]): Map<string, string> {
  return new Map(entries)
}

describe("schemas:check with note files", () => {
  const current = new Map([...snapshot, ["A_POSTGRES_SCHEMA", "changed"]])
  const note = "- `A_POSTGRES_SCHEMA`: run it.\n"

  /** `schemas:check` over a repository with this changelog and these other files. */
  async function check(text: string, files: Record<string, string> = {}): Promise<void> {
    const repo = fakeFiles({
      "infra/postgres-schemas.json": snapshotText(snapshot),
      "CHANGELOG.md": text,
      ...files,
    })
    const state = await readSchemaState(FAKE_ROOT, current, repo.port)
    assertNotes(state.current, state.snapshot, state.changelog)
    expect(repo.files.get("CHANGELOG.md")).toBe(text)
  }

  it("refuses a changed schema with no note, naming the export and changelog.d/", async () => {
    await expect(check(changelog(""))).rejects.toThrow(
      /changelog\.d\/<slug>\.md[\s\S]*`A_POSTGRES_SCHEMA`/,
    )
  })

  it("passes a changed schema that a note file names, leaving CHANGELOG.md as it was", async () => {
    await check(changelog(""), { "changelog.d/a.md": note })
  })

  it("passes a changed schema noted by hand under Unreleased", async () => {
    await check(NOTED)
  })

  it("refuses a malformed note file even when no schema changed", async () => {
    const repo = fakeFiles({
      "infra/postgres-schemas.json": snapshotText(snapshot),
      "CHANGELOG.md": changelog(""),
      "changelog.d/a.md": "prose\n",
    })
    await expect(readSchemaState(FAKE_ROOT, snapshot, repo.port)).rejects.toThrow(
      "changelog.d/a.md",
    )
  })
})

describe("addFragments", () => {
  const upgrade = `\n### Upgrade\n\n- old\n  wrapped\n`

  it("folds two note files, each export covered, in file-name order", () => {
    const b: [string, string] = ["b.md", "- `B_POSTGRES_SCHEMA`\n"]
    const a: [string, string] = ["a.md", "- `A_POSTGRES_SCHEMA`\n"]
    const folded = addFragments(changelog(""), notes(b, a))
    expect(folded).toBe(
      changelog(`\n### Upgrade\n\n- \`A_POSTGRES_SCHEMA\`\n- \`B_POSTGRES_SCHEMA\`\n`),
    )
    expect(addFragments(changelog(""), notes(a, b))).toBe(folded)
    const both = new Map([["A_POSTGRES_SCHEMA", "x"], ["B_POSTGRES_SCHEMA", "y"]])
    expect(missingNotes(both, snapshot, folded)).toEqual([])
  })

  it("orders file names by code unit, not by locale", () => {
    const folded = addFragments(changelog(""), notes(["a1.md", "- one"], ["a-2.md", "- two"]))
    expect(folded).toContain("- two\n- one")
  })

  it("appends after the content of the existing Upgrade subsection", () => {
    expect(addFragments(changelog(upgrade), notes(["a.md", "- new"]))).toBe(
      changelog(`\n### Upgrade\n\n- old\n  wrapped\n- new\n`),
    )
  })

  it("keeps a note in Upgrade when another subsection follows it", () => {
    const text = changelog(`${upgrade}\n### Added\n\n- thing\n`)
    expect(addFragments(text, notes(["a.md", "- new"]))).toBe(
      changelog(`\n### Upgrade\n\n- old\n  wrapped\n- new\n\n### Added\n\n- thing\n`),
    )
  })

  it("adds an Upgrade subsection after the other subsections when there is none", () => {
    const text = changelog(`\n### Added\n\n- thing\n`)
    expect(addFragments(text, notes(["a.md", "- new"]))).toBe(
      changelog(`\n### Added\n\n- thing\n\n### Upgrade\n\n- new\n`),
    )
  })

  it("fills an empty Unreleased that is the last section", () => {
    expect(addFragments("# Changelog\n\n## Unreleased\n", notes(["a.md", "- new"]))).toBe(
      "# Changelog\n\n## Unreleased\n\n### Upgrade\n\n- new\n",
    )
  })

  it("separates a list from a paragraph above it with a blank line", () => {
    const text = changelog(`\n### Upgrade\n\nRead this.\n`)
    const folded = addFragments(text, notes(["a.md", "- one\n\nMore.\n"], ["b.md", "- two\n"]))
    expect(folded).toBe(changelog(`\n### Upgrade\n\nRead this.\n\n- one\n\nMore.\n\n- two\n`))
  })

  it("copies `$` sequences in a note literally", () => {
    const note = "- run `SELECT $1` and `$$ $& $' $$`"
    expect(addFragments(changelog(upgrade), notes(["a.md", note]))).toContain(note)
    expect(releaseChangelog(addFragments(changelog(""), notes(["a.md", note])), "1.149.0"))
      .toContain(note)
  })

  it("refuses a blank note, prose first or a heading at column 0, naming the file", () => {
    for (const text of ["", " \n\n", "prose\n- x", "\n- x", "- x\n## 9.9.9", "- x\n# y"]) {
      expect(() => addFragments(changelog(""), notes(["bad.md", text]))).toThrow(
        "changelog.d/bad.md",
      )
    }
  })

  it("refuses notes when there is no Unreleased heading", () => {
    expect(() => addFragments("# Changelog\n", notes(["a.md", "- x"]))).toThrow("## Unreleased")
  })

  it("returns the changelog byte for byte when there are no notes", () => {
    for (const text of [NOTED, "# Changelog\n", "## Unreleased\n\n\n"]) {
      expect(addFragments(text, notes())).toBe(text)
    }
  })
})

describe("readFragments", () => {
  it("reads every note file in changelog.d/", async () => {
    const repo = fakeFiles({ "changelog.d/a.md": "- a", "changelog.d/b-2.md": "- b" })
    expect(await readFragments(FAKE_ROOT, repo.port)).toEqual(
      notes(["a.md", "- a"], ["b-2.md", "- b"]),
    )
  })

  it("reads no notes when the folder is missing", async () => {
    expect(await readFragments(new URL("infra/", root))).toEqual(new Map())
  })

  it("refuses a subfolder, another extension or a bad name, naming the entry", async () => {
    for (const path of ["nested/a.md", "note.txt", "Bad Name.md", "-a.md", ".gitkeep"]) {
      const repo = fakeFiles({ [`changelog.d/${path}`]: "- x" })
      await expect(readFragments(FAKE_ROOT, repo.port)).rejects.toThrow(
        `changelog.d/${path.split("/")[0]}`,
      )
    }
  })
})

describe("the repository as committed", () => {
  it("has a snapshot and changelog that cover the current schemas", async () => {
    const current = await discoverSchemas(root)
    const { snapshot: committed, changelog: text } = await readSchemaState(root, current)
    expect(current.size).toBeGreaterThanOrEqual(7)
    expect(missingNotes(current, committed, text)).toEqual([])
    expect(snapshotText(committed)).toBe(
      await Deno.readTextFile(new URL("infra/postgres-schemas.json", root)),
    )
  })
})
