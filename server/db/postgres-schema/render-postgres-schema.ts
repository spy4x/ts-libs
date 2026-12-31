/**
 * The entry point: one read-only snapshot of a Postgres schema as small text files.
 *
 * @module
 */

import type { Sql, Transaction } from "../ports.ts"
import { type Catalog, readCatalog, rows } from "./catalog.ts"
import { refuseUnsupported } from "./refuse.ts"
import {
  renderExtension,
  renderRoutines,
  renderSequence,
  renderType,
  renderView,
} from "./render-objects.ts"
import { renderTable } from "./render-table.ts"
import { oneLine, pathSegment, sorted } from "./text.ts"

/**
 * Render one schema of a Postgres database (18 or newer) as text: path to file content, in path
 * order, with `INDEX.md` listing every object. It reads `pg_catalog` in one read-only transaction,
 * writes no file and leaves the session's settings as they were. It needs a client that can
 * `begin`, not a transaction handle.
 *
 * The same objects give the same text, whatever order they were created in. The schema's name does
 * not appear, except where a function body, a function's `SET` or a literal holds it. Owners,
 * grants, security labels and the schema's own comment are left out on purpose.
 * An extension's version, and publication membership, are left out too. Indexes, triggers,
 * policies, rules and constraints on an extension's own table are neither rendered nor refused:
 * Postgres does not record whether the extension made them.
 *
 * It throws, naming the object, when the schema is missing or holds anything it would not render
 * faithfully, such as a partitioned table, a materialized view or a range type. Do not run it while
 * a migration runs: Postgres reads definitions outside the transaction's snapshot.
 */
export async function renderPostgresSchema(
  sql: Sql,
  schema: string,
): Promise<Map<string, string>> {
  return await sql.begin("isolation level repeatable read read only", async (tx) => {
    const [found] = await rows<[string, string]>(tx`
      SELECT oid::text, quote_ident(nspname) FROM pg_namespace WHERE nspname = ${schema}
    `)
    if (!found) {
      throw new Error(`renderPostgresSchema: schema ${JSON.stringify(schema)} does not exist`)
    }
    const [oid, quoted] = found
    await pinSettings(tx, quoted)
    await refuseUnsupported(tx, oid)
    return files(await readCatalog(tx, oid), quoted)
  })
}

/** Every session setting that changes how the server prints a definition, for this transaction. */
async function pinSettings(tx: Transaction, schema: string): Promise<void> {
  await tx`
    SELECT set_config('search_path', ${schema} || ', pg_temp', true),
      set_config('TimeZone', 'UTC', true),
      set_config('DateStyle', 'ISO, YMD', true),
      set_config('IntervalStyle', 'postgres', true),
      set_config('extra_float_digits', '1', true),
      set_config('bytea_output', 'hex', true),
      set_config('lc_monetary', 'C', true),
      set_config('standard_conforming_strings', 'on', true),
      set_config('quote_all_identifiers', 'off', true)
  `
}

/** One object's line in the index and the file that holds it. */
interface Entry {
  path: string
  line: string
}

/** Lay the catalog out as files. `schema` is the quoted schema name. */
function files(catalog: Catalog, schema: string): Map<string, string> {
  const texts = new Map<string, string>()
  const entries: Entry[] = []
  const path = (folder: string, name: string) => `${folder}/${pathSegment(name)}.sql`
  const add = (kind: string, label: string, file: string, text: string) => {
    texts.set(file, text)
    entries.push({ path: file, line: `- ${kind} ${oneLine(label)}: ${file}` })
  }

  for (const relation of catalog.relations) {
    if (relation.isView) {
      const file = path("views", relation.name)
      add("view", relation.ident, file, renderView(relation, catalog))
    } else {
      const file = path("tables", relation.name)
      add("table", relation.ident, file, renderTable(relation, catalog))
    }
  }
  const byName = Map.groupBy(catalog.routines, (routine) => routine.name)
  for (const [name, routines] of byName) {
    const file = path("functions", name)
    const text = renderRoutines(routines, schema)
    for (const routine of routines) {
      const label = `${routine.ident}(${routine.args})`
      add(routine.kind.toLowerCase(), label, file, text)
    }
  }
  for (const sequence of catalog.sequences.filter((s) => s.owner === null)) {
    add("sequence", sequence.ident, path("sequences", sequence.name), renderSequence(sequence))
  }
  const typeKinds = { e: "enum", d: "domain", c: "composite" }
  for (const type of catalog.types) {
    add(typeKinds[type.kind], type.ident, path("types", type.name), renderType(type, catalog))
  }
  for (const extension of catalog.extensions) {
    const file = path("extensions", extension.name)
    add("extension", extension.ident, file, renderExtension(extension))
  }

  const lines = sorted(entries, (entry) => `${entry.path}\0${entry.line}`).map((e) => e.line)
  texts.set("INDEX.md", ["# Index", "", ...lines].join("\n").trimEnd() + "\n")
  return new Map(sorted([...texts], ([file]) => file))
}
