/**
 * Read one schema from `pg_catalog` with a fixed number of queries.
 *
 * Every row is read through `.values()`, so a column-name transform on the caller's client cannot
 * change it. Every name arrives quoted by the server (`ident`) next to its raw form (`name`).
 *
 * @module
 */

import type postgres from "postgres"
import type { Transaction } from "../ports.ts"

/** Run a catalog query and read its rows by position. */
export async function rows<T extends unknown[]>(
  query: postgres.PendingQuery<postgres.Row[]>,
): Promise<T[]> {
  return await query.values() as unknown[] as T[]
}

/** SQL true when the object is not a member of an extension. */
export function notMember(
  tx: Transaction,
  catalog: string | postgres.Fragment,
  oid: postgres.Fragment,
) {
  const classId = typeof catalog === "string" ? tx`${catalog}::text::regclass` : catalog
  return tx`NOT EXISTS (
    SELECT 1 FROM pg_depend m
    WHERE m.classid = ${classId} AND m.objid = ${oid} AND m.deptype = 'e')`
}

/** The server's definition of an object. It is `NULL` when the object was dropped meanwhile. */
export function required(definition: string | null, what: string): string {
  if (definition === null) {
    throw new Error(`renderPostgresSchema: the server returned no definition for ${what}`)
  }
  return definition
}

/** A table or a view. */
export interface Relation {
  id: string
  isView: boolean
  name: string
  ident: string
  unlogged: boolean
  options: string | null
  rowSecurity: boolean
  forceRowSecurity: boolean
  comment: string | null
  viewDefinition: string | null
}

/** A column of a table or a view, or an attribute of a composite type. */
export interface Column {
  owner: string
  position: string
  ident: string
  type: string
  collation: string | null
  hasDefault: boolean
  expression: string | null
  generated: string
  identity: string
  comment: string | null
}

/** A constraint of a table or a domain. */
export interface Constraint {
  owner: string
  name: string
  ident: string
  kind: string
  definition: string | null
  /** The column of a table's `NOT NULL`. */
  position: string | null
  /** A `NOT NULL` under the name Postgres gives it by itself. */
  defaultNotNull: boolean
  comment: string | null
}

/** A foreign key seen from the table it points at. */
export interface Incoming {
  target: string
  source: string
  ident: string
  definition: string | null
}

/** An index or a trigger. */
export interface Attached {
  owner: string
  name: string
  ident: string
  definition: string | null
  comment: string | null
}

/** An index, and whether a constraint owns it. */
export interface Index extends Attached {
  ofConstraint: boolean
}

/** A trigger and its `tgenabled` state. */
export interface Trigger extends Attached {
  enabled: string
}

/** A row level security policy. */
export interface Policy {
  owner: string
  name: string
  ident: string
  permissive: boolean
  command: string
  roles: string
  using: string | null
  check: string | null
  comment: string | null
}

/** A sequence, with the column that owns it when one does. */
export interface Sequence {
  name: string
  ident: string
  unlogged: boolean
  type: string
  start: string
  increment: string
  min: string
  max: string
  cache: string
  cycle: boolean
  owner: string | null
  ownerPosition: string | null
  ownerColumn: string | null
  isIdentity: boolean
  defaultIdentityName: boolean | null
  comment: string | null
}

/** A function or a procedure. */
export interface Routine {
  name: string
  ident: string
  kind: "FUNCTION" | "PROCEDURE"
  args: string
  definition: string | null
  comment: string | null
}

/** An enum, a domain or a composite type. */
export interface Type {
  id: string
  name: string
  ident: string
  kind: "e" | "d" | "c"
  relation: string
  labels: string | null
  base: string | null
  collation: string | null
  expression: string | null
  comment: string | null
}

/** An extension installed in the schema. */
export interface Extension {
  name: string
  ident: string
  comment: string | null
}

/** Everything the renderers need. */
export interface Catalog {
  relations: Relation[]
  columns: Column[]
  constraints: Constraint[]
  incoming: Incoming[]
  indexes: Index[]
  triggers: Trigger[]
  policies: Policy[]
  sequences: Sequence[]
  routines: Routine[]
  types: Type[]
  extensions: Extension[]
}

/** Map each positional row onto an object with these keys. */
function records<T>(found: unknown[][], keys: (keyof T)[]): T[] {
  return found.map((row) => Object.fromEntries(keys.map((key, i) => [key, row[i]])) as T)
}

/** Read the schema whose `pg_namespace` oid is `schemaOid`. */
export async function readCatalog(tx: Transaction, schemaOid: string): Promise<Catalog> {
  const ns = tx`${schemaOid}::oid`

  const relations = records<Relation>(
    await rows(tx`
      SELECT c.oid::text, c.relkind = 'v', c.relname, quote_ident(c.relname),
        c.relpersistence = 'u',
        (SELECT string_agg(o, ', ' ORDER BY o COLLATE "C") FROM unnest(c.reloptions) o),
        c.relrowsecurity,
        c.relforcerowsecurity, quote_literal(obj_description(c.oid, 'pg_class')),
        CASE WHEN c.relkind = 'v' THEN pg_get_viewdef(c.oid) END
      FROM pg_class c
      WHERE c.relnamespace = ${ns} AND c.relkind IN ('r', 'v')
        AND ${notMember(tx, "pg_class", tx`c.oid`)}`),
    [
      "id",
      "isView",
      "name",
      "ident",
      "unlogged",
      "options",
      "rowSecurity",
      "forceRowSecurity",
      "comment",
      "viewDefinition",
    ],
  )

  const columns = records<Column>(
    await rows(tx`
      SELECT a.attrelid::text, a.attnum::text, quote_ident(a.attname),
        format_type(a.atttypid, a.atttypmod),
        CASE WHEN a.attcollation <> t.typcollation THEN a.attcollation::regcollation::text END,
        a.atthasdef, pg_get_expr(d.adbin, d.adrelid), a.attgenerated, a.attidentity,
        quote_literal(col_description(a.attrelid, a.attnum))
      FROM pg_class c
      JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
      JOIN pg_type t ON t.oid = a.atttypid
      LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
      WHERE c.relnamespace = ${ns} AND c.relkind IN ('r', 'v', 'c')
      ORDER BY a.attrelid, a.attnum`),
    [
      "owner",
      "position",
      "ident",
      "type",
      "collation",
      "hasDefault",
      "expression",
      "generated",
      "identity",
      "comment",
    ],
  )

  const constraints = records<Constraint>(
    await rows(tx`
      SELECT coalesce(nullif(k.conrelid, 0), k.contypid)::text, k.conname, quote_ident(k.conname),
        k.contype, pg_get_constraintdef(k.oid),
        CASE WHEN k.contype = 'n' AND k.conrelid <> 0 THEN k.conkey[1]::text END,
        k.contype = 'n'
          AND k.conname = coalesce(c.relname || '_' || a.attname, t.typname) || '_not_null',
        quote_literal(obj_description(k.oid, 'pg_constraint'))
      FROM pg_constraint k
      LEFT JOIN pg_class c ON c.oid = k.conrelid
      LEFT JOIN pg_type t ON t.oid = k.contypid
      LEFT JOIN pg_attribute a ON a.attrelid = k.conrelid AND a.attnum = k.conkey[1]
      WHERE k.connamespace = ${ns} AND k.contype <> 't' AND k.conparentid = 0`),
    [
      "owner",
      "name",
      "ident",
      "kind",
      "definition",
      "position",
      "defaultNotNull",
      "comment",
    ],
  )

  const incoming = records<Incoming>(
    await rows(tx`
      SELECT k.confrelid::text, k.conrelid::regclass::text, quote_ident(k.conname),
        pg_get_constraintdef(k.oid)
      FROM pg_constraint k JOIN pg_class c ON c.oid = k.confrelid
      WHERE k.contype = 'f' AND c.relnamespace = ${ns} AND k.conparentid = 0`),
    ["target", "source", "ident", "definition"],
  )

  const indexes = records<Index>(
    await rows(tx`
      SELECT i.indrelid::text, x.relname, quote_ident(x.relname),
        pg_get_indexdef(i.indexrelid, 0, true), quote_literal(obj_description(x.oid, 'pg_class')),
        EXISTS (SELECT 1 FROM pg_constraint k
          WHERE k.conindid = i.indexrelid AND k.conrelid = i.indrelid
            AND k.contype IN ('p', 'u', 'x'))
      FROM pg_index i JOIN pg_class x ON x.oid = i.indexrelid
      WHERE x.relnamespace = ${ns}`),
    ["owner", "name", "ident", "definition", "comment", "ofConstraint"],
  )

  const triggers = records<Trigger>(
    await rows(tx`
      SELECT g.tgrelid::text, g.tgname, quote_ident(g.tgname), pg_get_triggerdef(g.oid, true),
        quote_literal(obj_description(g.oid, 'pg_trigger')), g.tgenabled
      FROM pg_trigger g JOIN pg_class c ON c.oid = g.tgrelid
      WHERE c.relnamespace = ${ns} AND NOT g.tgisinternal`),
    ["owner", "name", "ident", "definition", "comment", "enabled"],
  )

  const policies = records<Policy>(
    await rows(tx`
      SELECT p.polrelid::text, p.polname, quote_ident(p.polname), p.polpermissive, p.polcmd,
        (SELECT string_agg(role, ', ' ORDER BY role COLLATE "C") FROM (
          SELECT CASE WHEN r = 0 THEN 'PUBLIC' ELSE quote_ident(pg_get_userbyid(r)) END AS role
          FROM unnest(p.polroles) r) roles),
        pg_get_expr(p.polqual, p.polrelid), pg_get_expr(p.polwithcheck, p.polrelid),
        quote_literal(obj_description(p.oid, 'pg_policy'))
      FROM pg_policy p JOIN pg_class c ON c.oid = p.polrelid
      WHERE c.relnamespace = ${ns}`),
    [
      "owner",
      "name",
      "ident",
      "permissive",
      "command",
      "roles",
      "using",
      "check",
      "comment",
    ],
  )

  const sequences = records<Sequence>(
    await rows(tx`
      SELECT c.relname, quote_ident(c.relname), c.relpersistence = 'u',
        format_type(s.seqtypid, NULL), s.seqstart::text, s.seqincrement::text, s.seqmin::text,
        s.seqmax::text, s.seqcache::text, s.seqcycle, d.refobjid::text, d.refobjsubid::text,
        quote_ident(a.attname), coalesce(d.deptype = 'i', false),
        c.relname = o.relname || '_' || a.attname || '_seq',
        quote_literal(obj_description(c.oid, 'pg_class'))
      FROM pg_sequence s
      JOIN pg_class c ON c.oid = s.seqrelid
      LEFT JOIN pg_depend d ON d.classid = 'pg_class'::regclass AND d.objid = c.oid
        AND d.refclassid = 'pg_class'::regclass AND d.refobjsubid > 0 AND d.deptype IN ('a', 'i')
      LEFT JOIN pg_class o ON o.oid = d.refobjid
      LEFT JOIN pg_attribute a ON a.attrelid = d.refobjid AND a.attnum = d.refobjsubid
      WHERE c.relnamespace = ${ns} AND ${notMember(tx, "pg_class", tx`c.oid`)}`),
    [
      "name",
      "ident",
      "unlogged",
      "type",
      "start",
      "increment",
      "min",
      "max",
      "cache",
      "cycle",
      "owner",
      "ownerPosition",
      "ownerColumn",
      "isIdentity",
      "defaultIdentityName",
      "comment",
    ],
  )

  const routines = records<Routine>(
    await rows(tx`
      SELECT p.proname, quote_ident(p.proname),
        CASE p.prokind WHEN 'p' THEN 'PROCEDURE' ELSE 'FUNCTION' END,
        pg_get_function_identity_arguments(p.oid),
        CASE WHEN p.prokind <> 'a' THEN pg_get_functiondef(p.oid) END,
        quote_literal(obj_description(p.oid, 'pg_proc'))
      FROM pg_proc p
      WHERE p.pronamespace = ${ns} AND ${notMember(tx, "pg_proc", tx`p.oid`)}`),
    ["name", "ident", "kind", "args", "definition", "comment"],
  )

  const types = records<Type>(
    await rows(tx`
      SELECT t.oid::text, t.typname, quote_ident(t.typname), t.typtype, t.typrelid::text,
        (SELECT string_agg(quote_literal(e.enumlabel), E',\n  ' ORDER BY e.enumsortorder)
          FROM pg_enum e WHERE e.enumtypid = t.oid),
        CASE WHEN t.typtype = 'd' THEN format_type(t.typbasetype, t.typtypmod) END,
        CASE WHEN t.typtype = 'd' AND t.typcollation <> b.typcollation
          THEN t.typcollation::regcollation::text END,
        pg_get_expr(t.typdefaultbin, 0), quote_literal(obj_description(t.oid, 'pg_type'))
      FROM pg_type t
      LEFT JOIN pg_type b ON b.oid = t.typbasetype
      LEFT JOIN pg_class c ON c.oid = t.typrelid
      WHERE t.typnamespace = ${ns} AND (t.typtype IN ('e', 'd') OR c.relkind = 'c')
        AND ${notMember(tx, "pg_type", tx`t.oid`)}`),
    [
      "id",
      "name",
      "ident",
      "kind",
      "relation",
      "labels",
      "base",
      "collation",
      "expression",
      "comment",
    ],
  )

  // An extension sets its own comment when created, so only a changed one is part of the schema.
  const extensions = records<Extension>(
    await rows(tx`
      SELECT e.extname, quote_ident(e.extname),
        quote_literal(nullif(obj_description(e.oid, 'pg_extension'), x.comment))
      FROM pg_extension e LEFT JOIN pg_available_extensions x ON x.name = e.extname
      WHERE e.extnamespace = ${ns}`),
    ["name", "ident", "comment"],
  )

  return {
    relations,
    columns,
    constraints,
    incoming,
    indexes,
    triggers,
    policies,
    sequences,
    routines,
    types,
    extensions,
  }
}
