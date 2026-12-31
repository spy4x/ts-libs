/**
 * One table's file: its sequences, `CREATE TABLE`, then everything attached to it, and the foreign
 * keys that point at it.
 *
 * @module
 */

import {
  type Catalog,
  type Column,
  type Constraint,
  type Policy,
  type Relation,
  required,
  type Sequence,
} from "./catalog.ts"
import { createSequence, sequenceComment, sequenceOptions } from "./sequence.ts"
import { comment, compare, fileText, oneLine, sorted } from "./text.ts"
import { triggerStatements } from "./trigger.ts"

/** Primary key first, then unique, exclusion, check and `NOT NULL`. */
const CONSTRAINT_ORDER = "puxcnf"

const POLICY_COMMANDS: Record<string, string> = {
  r: "SELECT",
  a: "INSERT",
  w: "UPDATE",
  d: "DELETE",
}

/** `true` when `ADD CONSTRAINT` must carry it: `CREATE TABLE` ignores `NOT VALID`. */
export function isNotValid(constraint: Constraint): boolean {
  return constraint.definition?.endsWith(" NOT VALID") ?? false
}

/** The text of a table's file. */
export function renderTable(table: Relation, catalog: Catalog): string {
  const t = table.ident
  const mine = <T extends { owner: string }>(items: T[]) =>
    items.filter((item) => item.owner === table.id)
  const columns = mine(catalog.columns)
  const constraints = mine(catalog.constraints).sort((a, b) =>
    CONSTRAINT_ORDER.indexOf(a.kind) - CONSTRAINT_ORDER.indexOf(b.kind) || compare(a.name, b.name)
  )
  const sequences = sorted(
    catalog.sequences.filter((sequence) => sequence.owner === table.id),
    (sequence) => sequence.name,
  )
  const serials = sequences.filter((sequence) => !sequence.isIdentity)
  const notNull = new Map(
    constraints.filter((c) => c.kind === "n" && !isNotValid(c)).map((c) => [c.position, c]),
  )
  const inline = constraints.filter((c) => !["n", "f"].includes(c.kind) && !isNotValid(c))
  const added = [
    ...constraints.filter((c) => c.kind !== "f" && isNotValid(c)),
    ...constraints.filter((c) => c.kind === "f"),
  ]
  const indexes = sorted(mine(catalog.indexes), (index) => index.name)
  const policies = sorted(mine(catalog.policies), (policy) => policy.name)
  const triggers = triggerStatements(mine(catalog.triggers), t)

  const body = [
    ...columns.map((column) => columnLine(column, notNull.get(column.position), sequences)),
    ...inline.map((c) => `CONSTRAINT ${c.ident} ${definitionOf(c)}`),
  ]
  const create = `CREATE ${table.unlogged ? "UNLOGGED " : ""}TABLE ${t} (`

  return fileText([
    serials.map(createSequence),
    [create, ...body.map((line, i) => `  ${line}${i < body.length - 1 ? "," : ""}`), ");"],
    serials.map((s) => `ALTER SEQUENCE ${s.ident} OWNED BY ${t}.${s.ownerColumn};`),
    indexes.filter((index) => !index.ofConstraint).map((index) =>
      `${required(index.definition, index.name)};`
    ),
    added.map((c) => `ALTER TABLE ${t} ADD CONSTRAINT ${c.ident} ${definitionOf(c)};`),
    triggers.create,
    [
      ...(table.rowSecurity ? [`ALTER TABLE ${t} ENABLE ROW LEVEL SECURITY;`] : []),
      ...(table.forceRowSecurity ? [`ALTER TABLE ${t} FORCE ROW LEVEL SECURITY;`] : []),
      ...policies.map((policy) => createPolicy(policy, t)),
    ],
    [
      ...comment(`TABLE ${t}`, table.comment),
      ...columns.flatMap((c) => comment(`COLUMN ${t}.${c.ident}`, c.comment)),
      ...sequences.flatMap(sequenceComment),
      ...constraints.flatMap((c) => comment(`CONSTRAINT ${c.ident} ON ${t}`, c.comment)),
      ...indexes.flatMap((i) => comment(`INDEX ${i.ident}`, i.comment)),
      ...triggers.comments,
      ...policies.flatMap((p) => comment(`POLICY ${p.ident} ON ${t}`, p.comment)),
    ],
    sorted(
      catalog.incoming.filter((key) => key.target === table.id),
      (key) => `${key.source}\0${key.ident}`,
    ).map((key) =>
      oneLine(
        `-- Referenced by: ${key.source} CONSTRAINT ${key.ident} ${
          required(key.definition, key.ident)
        }`,
      )
    ),
  ])
}

function definitionOf(constraint: Constraint): string {
  return required(constraint.definition, constraint.name)
}

/** A column inside `CREATE TABLE`. */
function columnLine(
  column: Column,
  notNull: Constraint | undefined,
  sequences: Sequence[],
): string {
  const parts = [column.ident, column.type]
  if (column.collation !== null) parts.push(`COLLATE ${column.collation}`)
  if (column.identity !== "") {
    parts.push(identityClause(column, sequences))
  } else if (column.generated !== "") {
    const storage = column.generated === "s" ? "STORED" : "VIRTUAL"
    parts.push(`GENERATED ALWAYS AS (${required(column.expression, column.ident)}) ${storage}`)
  } else if (column.hasDefault) {
    parts.push(`DEFAULT ${required(column.expression, column.ident)}`)
  }
  if (notNull) {
    if (!notNull.defaultNotNull) parts.push(`CONSTRAINT ${notNull.ident}`)
    parts.push("NOT NULL")
  }
  return parts.join(" ")
}

function identityClause(column: Column, sequences: Sequence[]): string {
  const sequence = sequences.find((s) => s.isIdentity && s.ownerPosition === column.position)
  if (!sequence) {
    throw new Error(`renderPostgresSchema: no sequence found for identity column ${column.ident}`)
  }
  const options = [
    ...(sequence.defaultIdentityName ? [] : [`SEQUENCE NAME ${sequence.ident}`]),
    ...sequenceOptions(sequence),
  ]
  const when = column.identity === "a" ? "ALWAYS" : "BY DEFAULT"
  return `GENERATED ${when} AS IDENTITY` + (options.length ? ` (${options.join(" ")})` : "")
}

function createPolicy(policy: Policy, table: string): string {
  const parts = [`CREATE POLICY ${policy.ident} ON ${table}`]
  if (!policy.permissive) parts.push("AS RESTRICTIVE")
  if (policy.command !== "*") parts.push(`FOR ${POLICY_COMMANDS[policy.command]}`)
  if (policy.roles !== "PUBLIC") parts.push(`TO ${policy.roles}`)
  if (policy.using !== null) parts.push(`USING (${policy.using})`)
  if (policy.check !== null) parts.push(`WITH CHECK (${policy.check})`)
  return parts.join(" ") + ";"
}
