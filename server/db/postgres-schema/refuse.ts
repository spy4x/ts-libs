/**
 * Refuse a schema that holds something the renderer would otherwise leave out without a word: an
 * object of a kind it does not render, or a non-default property it does not print.
 *
 * @module
 */

import type { Transaction } from "../ports.ts"
import { notMember, rows } from "./catalog.ts"

/** The `pg_identify_object` kinds that are rendered; `default acl` is a grant, not rendered. */
const RENDERED_KINDS = [
  "table",
  "view",
  "sequence",
  "function",
  "procedure",
  "type",
  "extension",
  "default acl",
]

/** Throw an `Error` naming the first object in the schema that cannot be rendered faithfully. */
export async function refuseUnsupported(tx: Transaction, schemaOid: string): Promise<void> {
  const rel = tx`
    SELECT c.* FROM pg_class c
    WHERE c.relnamespace = ${schemaOid}::oid AND ${notMember(tx, "pg_class", tx`c.oid`)}`

  // Properties first: a range type also creates functions, and the error must name the type.
  const [property] = await rows<[string, string]>(tx`
    WITH rel AS (${rel}), found(object, property) AS (
      SELECT typname::text, 'range type' FROM pg_type
      WHERE typnamespace = ${schemaOid}::oid AND typtype = 'r'
        AND ${notMember(tx, "pg_type", tx`pg_type.oid`)}
      UNION ALL
      SELECT typname::text, 'base or shell type' FROM pg_type
      WHERE typnamespace = ${schemaOid}::oid AND typtype IN ('b', 'p')
        AND NOT EXISTS (SELECT 1 FROM pg_type e WHERE e.typarray = pg_type.oid)
        AND ${notMember(tx, "pg_type", tx`pg_type.oid`)}
      UNION ALL
      SELECT t.typname, 'comment on a row or array type' FROM pg_type t
      LEFT JOIN pg_class c ON c.oid = t.typrelid
      WHERE t.typnamespace = ${schemaOid}::oid AND obj_description(t.oid, 'pg_type') IS NOT NULL
        AND (c.relkind IN ('r', 'v') OR EXISTS (SELECT 1 FROM pg_type e WHERE e.typarray = t.oid))
        AND ${notMember(tx, "pg_type", tx`t.oid`)}
      UNION ALL
      SELECT r.relname, p.property FROM rel r CROSS JOIN LATERAL (VALUES
        (r.relkind = 'p', 'partitioned table'),
        (r.relispartition, 'partition'),
        (r.relkind = 'r' AND NOT r.relispartition AND EXISTS (
          SELECT 1 FROM pg_inherits i WHERE r.oid IN (i.inhrelid, i.inhparent)), 'inheritance'),
        (r.reloftype <> 0, 'typed table (OF)'),
        (r.relkind = 'r' AND r.relam <> (SELECT oid FROM pg_am WHERE amname = 'heap'),
          'access method'),
        (r.reltablespace <> 0, 'tablespace'),
        (r.relkind IN ('r', 'i') AND (r.reloptions IS NOT NULL OR EXISTS (
          SELECT 1 FROM pg_class t WHERE t.oid = r.reltoastrelid AND t.reloptions IS NOT NULL)),
          'storage parameters'),
        (r.relkind = 'r' AND r.relreplident <> 'd', 'replica identity')
      ) p(found, property) WHERE p.found
      UNION ALL
      SELECT r.relname, p.property FROM rel r JOIN pg_index i ON i.indexrelid = r.oid
      CROSS JOIN LATERAL (VALUES
        (i.indisclustered, 'clustered index'),
        (NOT (i.indisvalid AND i.indisready AND i.indislive), 'invalid index')
      ) p(found, property) WHERE p.found
      UNION ALL
      SELECT r.relname || '.' || a.attname, p.property
      FROM rel r
      JOIN pg_attribute a ON a.attrelid = r.oid AND a.attnum > 0 AND NOT a.attisdropped
      JOIN pg_type t ON t.oid = a.atttypid
      CROSS JOIN LATERAL (VALUES
        (r.relkind = 'r' AND a.attstorage <> t.typstorage, 'column storage'),
        (r.relkind = 'r' AND a.attcompression <> '', 'column compression'),
        (r.relkind IN ('r', 'i') AND a.attstattarget IS NOT NULL, 'column statistics target'),
        (r.relkind = 'r' AND EXISTS (
          SELECT 1 FROM unnest(a.attoptions) o WHERE NOT starts_with(o, 'pg_')), 'column options'),
        (r.relkind = 'v' AND a.atthasdef, 'view column default')
      ) p(found, property) WHERE p.found
      UNION ALL
      SELECT w.rulename, 'rule' FROM rel r JOIN pg_rewrite w ON w.ev_class = r.oid
      WHERE w.rulename <> '_RETURN'
      UNION ALL
      SELECT conname, 'NO INHERIT constraint' FROM pg_constraint
      WHERE connamespace = ${schemaOid}::oid AND contype IN ('c', 'n') AND connoinherit
      UNION ALL
      SELECT conname, 'comment on the constraint of a constraint trigger' FROM pg_constraint
      WHERE connamespace = ${schemaOid}::oid AND contype = 't'
        AND obj_description(oid, 'pg_constraint') IS NOT NULL
      UNION ALL
      SELECT r.relname, 'disabled constraint enforcement trigger'
      FROM rel r JOIN pg_trigger g ON g.tgrelid = r.oid
      WHERE g.tgisinternal AND g.tgenabled <> 'O'
      UNION ALL
      SELECT r.relname, p.property
      FROM rel r
      JOIN pg_sequence s ON s.seqrelid = r.oid
      JOIN pg_depend d ON d.classid = 'pg_class'::regclass AND d.objid = r.oid
        AND d.refclassid = 'pg_class'::regclass AND d.refobjsubid > 0 AND d.deptype IN ('a', 'i')
      JOIN pg_class o ON o.oid = d.refobjid
      JOIN pg_attribute a ON a.attrelid = o.oid AND a.attnum = d.refobjsubid
      CROSS JOIN LATERAL (VALUES
        (o.relkind <> 'r', 'sequence owned by something other than a table'),
        (NOT ${notMember(tx, "pg_class", tx`o.oid`)}, 'sequence owned by an extension''s table'),
        (d.deptype = 'i' AND r.relpersistence <> o.relpersistence,
          'identity sequence persistence unlike its table'),
        (d.deptype = 'i' AND s.seqtypid <> a.atttypid, 'identity sequence type unlike its column')
      ) p(found, property) WHERE p.found
    )
    SELECT object, property FROM found
    ORDER BY property COLLATE "C", object COLLATE "C" LIMIT 1
  `)
  if (property) throw refusal(property[1], property[0])

  const [object] = await rows<[string, string]>(tx`
    SELECT i.type, i.identity
    FROM pg_depend d
    CROSS JOIN LATERAL pg_identify_object(d.classid, d.objid, 0) i
    WHERE d.refclassid = 'pg_namespace'::regclass AND d.refobjid = ${schemaOid}::oid
      AND ${notMember(tx, tx`d.classid`, tx`d.objid`)}
      AND i.type NOT IN ${tx(RENDERED_KINDS)}
    ORDER BY i.type COLLATE "C", i.identity COLLATE "C" LIMIT 1
  `)
  if (object) throw refusal(object[0], object[1])
}

function refusal(kind: string, object: string): Error {
  return new Error(`renderPostgresSchema: cannot render ${kind}: ${object}`)
}
