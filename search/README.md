# `@spy4x/search`

A forgiving full-text search for site and app search boxes. It is built on
[MiniSearch](https://github.com/lucaong/minisearch) 7.2.0 (MIT, no dependencies, about 6 KB gzipped)
and adds folding, aliases, a wrong-keyboard-layout pass, a typo pass and text the UI can mark
without HTML strings.

## Install

```bash
deno add jsr:@spy4x/search
```

Runs on: shared. Its sources use web standards only and no `Deno.*` API; a server builds the
index and a browser loads it.

## Module

- [`@spy4x/search`](mod.ts): `createIndex`, `loadIndex` and the entry and result types. Usage is
  in its module doc, shown by `deno doc` and on JSR.

## Example: an entry with aliases

```ts
import { createIndex, loadIndex } from "@spy4x/search"

const index = createIndex([
  { label: "Тёмная тема", aliases: ["dark mode", "night theme"], href: "/settings/theme" },
  { label: "ГосУслуги", detail: "Public services portal", href: "/gosuslugi" },
])

index.search("dark").hits[0].alias // "dark mode"
index.search("gosuslugy").hits[0].entry.href // "/gosuslugi"
index.search("ujceckeub").correction // "layout": typed in the wrong layout

// The server writes `JSON.stringify(index)` to `/search.json`; the browser loads it.
const loaded = loadIndex(await (await fetch("/search.json")).text())
loaded.search("темная", { limit: 10 }).hits[0].labelParts
// [{ text: "Тёмная", match: true }, { text: " тема", match: false }]
```

## How it matches

- Index and query words fold to one form: lower case, accents removed, `ё` as `е`, Cyrillic in
  Latin letters, `kh` as `h`, and `y` and `j` as `i`.
- A hit whose label, aliases, keywords or detail match the query as spelled (only case and accents
  ignored) scores up to a quarter more, so it ranks above an otherwise equal hit that matches only
  after folding: `jam` lists "Jam recipes" before "Yam recipes". The body text is left out of this
  comparison.
- A hyphenated word is indexed whole and in parts, and a hyphenated query word matches joined or
  as all its parts, so `email` and `e-mail` both find "E-mail" and "Email", and `sign-up` finds
  "Sign up". An index built by an older version lacks the
  joined words until it is built again.
- Field weights: aliases = label > keywords > detail > text.
- Three passes, stopping at the first that finds anything: every word as a word prefix; the query
  read in the other keyboard layout (ЙЦУКЕН and QWERTY); one typo in words of four letters or
  more, a swap of two neighbouring letters counting as one (`settigns` finds "Settings").
  `correction` says which pass answered.
- Equal scores keep the order the entries were passed in.
- `search(query, { marks: false })` skips the spelling bonus and the marking, most of the time of a
  query that matches many entries: hits keep MiniSearch's order and score, `labelParts` and
  `detailParts` are empty, and there is no `snippet` or `alias`. Without a `limit` it finds the
  same entries; with one, the top hits can differ, as the spelling bonus is skipped.
- A hit names an alias only when the alias matched a query word the label does not hold.
- Words keep their combining marks, so Hindi and Thai labels are marked word by word.
- `loadIndex` refuses an index whose entries and documents differ in number, or an entry with no
  label, so a stale file fails at load rather than on the first search. A `limit` that is not a
  whole number of zero or more throws a `RangeError`.
