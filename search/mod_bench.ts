import { createIndex, loadIndex } from "./mod.ts"

// deno bench search/mod_bench.ts
// "y" folds to "i". Only the last label earns the full spelling bonus before the typo.
const entries = Array.from({ length: 2_000 }, (_, order) => ({
  label: order === 1_999 ? "The Settings" : "The Settyngs",
}))
const { index } = createIndex(entries).toJSON()
const text = `${"Open this page to change preferences. ".repeat(10)}The Settings`

// Keep the same postings and scores. Only the displayed entries gain text, so the baseline
// includes lookup, spelling, sorting and label marking, and the second run adds snippets.
for (
  const [mode, data] of [
    ["labels", entries],
    ["labels + snippets", entries.map((entry) => ({ ...entry, text }))],
  ] as const
) {
  const built = loadIndex({ entries: data, index })
  for (const query of ["the settings", "the settigns"]) {
    for (const limit of [10, Infinity]) {
      Deno.bench(`${query} | ${mode} | ${limit === Infinity ? "all" : limit}`, () => {
        built.search(query, { limit })
      })
    }
  }
}
