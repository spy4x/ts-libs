/**
 * The files of views, functions, free sequences, types and extensions.
 *
 * @module
 */

import {
  type Catalog,
  type Extension,
  type Relation,
  required,
  type Routine,
  type Sequence,
  type Type,
} from "./catalog.ts"
import { isNotValid } from "./render-table.ts"
import { createSequence, sequenceComment } from "./sequence.ts"
import { comment, fileText, sorted } from "./text.ts"
import { triggerStatements } from "./trigger.ts"

/** The text of a view's file. */
export function renderView(view: Relation, catalog: Catalog): string {
  const v = view.ident
  const columns = catalog.columns.filter((column) => column.owner === view.id)
  const triggers = triggerStatements(catalog.triggers.filter((t) => t.owner === view.id), v)
  const options = view.options === null ? "" : ` WITH (${view.options})`
  return fileText([
    [`CREATE VIEW ${v}${options} AS`, required(view.viewDefinition, view.name)],
    triggers.create,
    [
      ...comment(`VIEW ${v}`, view.comment),
      ...columns.flatMap((c) => comment(`COLUMN ${v}.${c.ident}`, c.comment)),
      ...triggers.comments,
    ],
  ])
}

/**
 * The text of one function file: every overload of a name. The server always qualifies the name in
 * a definition's header; `schema`, quoted, is removed from that position only.
 */
export function renderRoutines(routines: Routine[], schema: string): string {
  return fileText(
    sorted(routines, (routine) => routine.args).map((routine) => {
      const definition = required(routine.definition, routine.name)
      const head = `CREATE OR REPLACE ${routine.kind} `
      if (!definition.startsWith(`${head}${schema}.`)) {
        throw new Error(`renderPostgresSchema: unexpected definition header of ${routine.name}`)
      }
      const rest = definition.slice(head.length + schema.length + 1).trimEnd()
      return [
        `${head}${rest};`,
        ...comment(`${routine.kind} ${routine.ident}(${routine.args})`, routine.comment),
      ]
    }),
  )
}

/** The text of a sequence that no column owns. */
export function renderSequence(sequence: Sequence): string {
  return fileText([[createSequence(sequence), ...sequenceComment(sequence)]])
}

/** The text of an enum, domain or composite type. */
export function renderType(type: Type, catalog: Catalog): string {
  const name = type.ident
  if (type.kind === "e") {
    const labels = type.labels === null ? "" : `\n  ${type.labels}\n`
    return fileText([[
      `CREATE TYPE ${name} AS ENUM (${labels});`,
      ...comment(`TYPE ${name}`, type.comment),
    ]])
  }
  if (type.kind === "c") {
    const attributes = catalog.columns.filter((column) => column.owner === type.relation)
    const lines = attributes.map((a) =>
      `  ${a.ident} ${a.type}${a.collation === null ? "" : ` COLLATE ${a.collation}`}`
    )
    return fileText([
      [`CREATE TYPE ${name} AS (`, ...(lines.length ? [lines.join(",\n")] : []), ");"],
      [
        ...comment(`TYPE ${name}`, type.comment),
        ...attributes.flatMap((a) => comment(`COLUMN ${name}.${a.ident}`, a.comment)),
      ],
    ])
  }
  const constraints = sorted(
    catalog.constraints.filter((c) => c.owner === type.id),
    (c) => c.name,
  )
  const create = [`CREATE DOMAIN ${name} AS ${type.base}`]
  if (type.collation !== null) create.push(`COLLATE ${type.collation}`)
  if (type.expression !== null) create.push(`DEFAULT ${type.expression}`)
  for (const c of constraints.filter((c) => !isNotValid(c))) {
    create.push(
      c.defaultNotNull ? "NOT NULL" : `CONSTRAINT ${c.ident} ${required(c.definition, c.name)}`,
    )
  }
  return fileText([
    [`${create.join(" ")};`],
    constraints.filter(isNotValid).map((c) =>
      `ALTER DOMAIN ${name} ADD CONSTRAINT ${c.ident} ${required(c.definition, c.name)};`
    ),
    [
      ...comment(`DOMAIN ${name}`, type.comment),
      ...constraints.flatMap((c) => comment(`CONSTRAINT ${c.ident} ON DOMAIN ${name}`, c.comment)),
    ],
  ])
}

/** The text of an extension's file. The schema comes from `search_path` when it is run. */
export function renderExtension(extension: Extension): string {
  return fileText([[
    `CREATE EXTENSION ${extension.ident};`,
    ...comment(`EXTENSION ${extension.ident}`, extension.comment),
  ]])
}
