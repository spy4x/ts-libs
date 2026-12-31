/**
 * `renderPostgresSchema` against a real Postgres server.
 *
 * The text is only worth anything if the server's own definitions come back as runnable, complete
 * SQL, which no fake can show. Every run works in schemas of its own and drops them in a `finally`;
 * the few database-wide objects (a wrapper, an access method, a tablespace) carry the same suffix.
 */

import { assertEquals, assertRejects } from "@std/assert"
import { describe, it } from "@std/testing/bdd"
import postgres from "postgres"
import { postgresSettings, requireReachable, uniqueIdentifier } from "@integration-testing"
import { createSql } from "../postgres.ts"
import type { Sql } from "../ports.ts"
import { renderPostgresSchema } from "../index.ts"

interface Workbench {
  sql: Sql
  /** A new empty schema, with the session's `search_path` set to it. */
  schema(name?: string): Promise<string>
  /** Run `script` with `search_path` set to `schema`. */
  run(schema: string, script: string): Promise<void>
}

/** One connection (the renderer must work on a pool of one), and every schema dropped after. */
async function withDatabase(body: (bench: Workbench) => Promise<void>): Promise<void> {
  const settings = postgresSettings()
  await requireReachable(settings.address)
  const sql = createSql({ connection: settings.connection, max: 1 })
  const made: string[] = []
  const use = async (schema: string) => {
    await sql`SELECT set_config('search_path', quote_ident(${schema}), false)`
  }
  try {
    await sql`SET client_min_messages = warning`
    await body({
      sql,
      async schema(name = uniqueIdentifier("it_render")) {
        await sql`CREATE SCHEMA ${sql(name)}`
        made.push(name)
        await use(name)
        return name
      },
      async run(schema, script) {
        await use(schema)
        await sql.unsafe(script)
      },
    })
  } finally {
    for (const schema of made) await sql`DROP SCHEMA IF EXISTS ${sql(schema)} CASCADE`
    await sql.end()
  }
}

/** Split a rendered file into statements, aware of quotes, dollar quotes, comments and bodies. */
function statements(text: string): string[] {
  const token = new RegExp(
    [
      /--[^\n]*/,
      /E'(?:\\.|''|[^'\\])*'/,
      /'(?:''|[^'])*'/,
      /"(?:""|[^"])*"/,
      /\$(\w*)\$[\s\S]*?\$\1\$/,
      /;|[^'"$;E-]+|[\s\S]/,
    ].map((part) => part.source).join("|"),
    "g",
  )
  const found: string[] = []
  let current = ""
  for (const [part] of text.matchAll(token)) {
    if (part.startsWith("--")) continue
    const inBody = current.includes("BEGIN ATOMIC") && !current.trimEnd().endsWith("\nEND")
    if (part === ";" && !inBody) {
      found.push(current.trim())
      current = ""
    } else current += part
  }
  return [...found, current.trim()].filter((statement) => statement !== "")
}

/**
 * Run rendered files in `schema`. Files depend on each other in cycles, so statements run in
 * passes until none is left.
 */
async function load(bench: Workbench, schema: string, files: Map<string, string>): Promise<void> {
  await bench.run(schema, "SET check_function_bodies = off")
  let left = [...files].filter(([path]) => path.endsWith(".sql")).flatMap(([, text]) =>
    statements(text)
  )
  while (left.length > 0) {
    const failed: string[] = []
    let error: unknown
    for (const statement of left) {
      try {
        await bench.sql.unsafe(statement)
      } catch (cause) {
        failed.push(statement)
        error = cause
      }
    }
    if (failed.length === left.length) {
      throw new Error(`cannot run:\n${failed.join("\n")}`, { cause: error })
    }
    left = failed
  }
}

/** What the server holds in `schema`, read without the renderer's queries. */
async function catalogOf(bench: Workbench, schema: string): Promise<string[]> {
  await bench.run(schema, "SELECT 1")
  const queries = [
    `SELECT 'relation', relname, relkind, relpersistence, relrowsecurity, relforcerowsecurity,
       (SELECT array_agg(o ORDER BY o) FROM unnest(reloptions) o)::text
     FROM pg_class WHERE relnamespace = $1::regnamespace`,
    `SELECT 'column', table_name, column_name,
       row_number() OVER (PARTITION BY table_name ORDER BY ordinal_position),
       data_type, udt_name, is_nullable, column_default, collation_name, is_generated,
       generation_expression, is_identity, identity_generation, identity_start,
       identity_increment, identity_minimum, identity_maximum, identity_cycle
     FROM information_schema.columns WHERE table_schema = $1`,
    `SELECT 'constraint', conrelid::regclass::text, contypid::regtype::text, conname, contype,
       condeferrable, condeferred, convalidated, confdeltype, confupdtype,
       pg_get_constraintdef(oid) FROM pg_constraint WHERE connamespace = $1::regnamespace`,
    `SELECT 'index', indexname, indexdef FROM pg_indexes WHERE schemaname = $1`,
    `SELECT 'trigger', t.tgname, t.tgenabled, pg_get_triggerdef(t.oid)
     FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
     WHERE c.relnamespace = $1::regnamespace AND NOT t.tgisinternal`,
    `SELECT 'policy', tablename, policyname, permissive, roles::text, cmd, qual, with_check
     FROM pg_policies WHERE schemaname = $1`,
    `SELECT 'view', viewname, definition FROM pg_views WHERE schemaname = $1`,
    `SELECT 'function', proname, pg_get_function_arguments(oid), pg_get_function_result(oid),
       prokind, provolatile, prosecdef, proisstrict, proconfig::text, prosrc,
       pg_get_function_sqlbody(oid) FROM pg_proc WHERE pronamespace = $1::regnamespace`,
    `SELECT 'sequence', sequencename, data_type::text, start_value, min_value, max_value,
       increment_by, cycle, cache_size FROM pg_sequences WHERE schemaname = $1`,
    `SELECT 'owner', s.relname, d.refobjid::regclass::text, d.refobjsubid > 0, d.deptype
     FROM pg_class s JOIN pg_depend d ON d.objid = s.oid AND d.classid = 'pg_class'::regclass
     WHERE s.relnamespace = $1::regnamespace AND s.relkind = 'S' AND d.deptype IN ('a', 'i')`,
    `SELECT 'type', t.typname, t.typtype, t.typnotnull, t.typdefault,
       format_type(t.typbasetype, t.typtypmod),
       (SELECT string_agg(enumlabel, ',' ORDER BY enumsortorder) FROM pg_enum
        WHERE enumtypid = t.oid)
     FROM pg_type t WHERE t.typnamespace = $1::regnamespace`,
    `SELECT 'comment', i.type, i.identity, d.description FROM pg_description d
     CROSS JOIN LATERAL pg_identify_object(d.classoid, d.objoid, d.objsubid) i
     WHERE i.schema = $1 OR i.identity LIKE '%' || $1 || '.%'`,
  ]
  const found: string[] = []
  for (const query of queries) {
    const rows = await bench.sql.unsafe(query, [schema]).values()
    found.push(...rows.map((row) => JSON.stringify(row).replaceAll(schema, "?")).sort())
  }
  return found
}

const LIBRARY = `
  CREATE TYPE genre AS ENUM ('novel', 'poetry');
  CREATE TABLE authors (
    id serial PRIMARY KEY,
    name text NOT NULL,
    born_at timestamptz DEFAULT '2000-01-01 00:00+00'
  );
  CREATE TABLE books (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    author_id integer NOT NULL REFERENCES authors ON DELETE CASCADE,
    title text NOT NULL,
    pages integer CONSTRAINT books_pages_positive CHECK (pages > 0),
    genre genre DEFAULT 'novel'
  );
  CREATE INDEX books_long ON books (author_id) WHERE pages > 500;
  CREATE FUNCTION touch() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN new; END $$;
  CREATE TRIGGER books_touch BEFORE UPDATE ON books FOR EACH ROW EXECUTE FUNCTION touch();
  CREATE VIEW titles AS SELECT id, title FROM books;
  ALTER TABLE books ENABLE ROW LEVEL SECURITY;
  CREATE POLICY books_read ON books FOR SELECT TO pg_read_all_data USING ((pages > 0));
  COMMENT ON TABLE books IS 'One row per book';
  COMMENT ON COLUMN books.title IS 'As printed';
`

/** Everything else the renderer prints, for the determinism and round-trip tests. */
const EXTRAS = `
  CREATE DOMAIN isbn AS varchar(13) COLLATE "C" DEFAULT '0'
    CONSTRAINT isbn_required NOT NULL CHECK (length(value) > 0);
  ALTER DOMAIN isbn ADD CONSTRAINT isbn_digits CHECK (value ~ '^[0-9]+$') NOT VALID;
  CREATE TYPE money_range AS (low numeric(10,2), high numeric(10,2), note text COLLATE "C");
  CREATE SEQUENCE ticket;
  CREATE SEQUENCE countdown AS smallint INCREMENT BY -2 MINVALUE -10 MAXVALUE 10
    START WITH 8 CACHE 5 CYCLE;
  CREATE UNLOGGED SEQUENCE scratch;
  CREATE TABLE orders (
    id integer GENERATED BY DEFAULT AS IDENTITY
      (SEQUENCE NAME order_numbers START WITH 100 INCREMENT BY 5) PRIMARY KEY,
    reprint_of integer REFERENCES orders,
    book bigint CONSTRAINT orders_book_needed NOT NULL,
    code isbn,
    budget money_range,
    total numeric GENERATED ALWAYS AS (book * 2) STORED,
    label text GENERATED ALWAYS AS ('#' || book::text) VIRTUAL,
    placed date DEFAULT current_date,
    urgent boolean DEFAULT (1 IS NULL),
    UNIQUE NULLS NOT DISTINCT (code),
    CONSTRAINT orders_no_overlap EXCLUDE USING btree (id WITH =) DEFERRABLE INITIALLY DEFERRED,
    CONSTRAINT orders_book_small CHECK (book < 1000000) NOT ENFORCED
  );
  ALTER TABLE orders ADD CONSTRAINT orders_book_positive CHECK (book > 0) NOT VALID;
  CREATE TABLE stores (id integer PRIMARY KEY, manager integer,
    CHECK (id > 0 AND manager BETWEEN 1 AND 100));
  CREATE TABLE staff (id integer PRIMARY KEY, store integer REFERENCES stores);
  ALTER TABLE stores ADD FOREIGN KEY (manager) REFERENCES staff ON UPDATE CASCADE DEFERRABLE;
  CREATE UNLOGGED TABLE drafts (id serial, body text COLLATE "C" NOT NULL);
  ALTER TABLE drafts FORCE ROW LEVEL SECURITY;
  CREATE POLICY drafts_write ON drafts AS RESTRICTIVE FOR INSERT WITH CHECK (body <> '');
  CREATE UNIQUE INDEX drafts_body ON drafts (lower(body)) NULLS NOT DISTINCT;
  CREATE FUNCTION price(pages integer) RETURNS integer LANGUAGE sql IMMUTABLE STRICT
    RETURN pages * 2;
  CREATE FUNCTION price(pages integer, rate numeric DEFAULT 1.5) RETURNS numeric
    LANGUAGE sql BEGIN ATOMIC SELECT pages * rate; END;
  CREATE PROCEDURE restock(amount integer) LANGUAGE plpgsql SECURITY DEFINER
    AS $body$ BEGIN PERFORM amount; END $body$;
  CREATE VIEW cheap WITH (security_invoker = true) AS
    SELECT id, total FROM orders WHERE total < 10 WITH CASCADED CHECK OPTION;
  CREATE FUNCTION refuse_delete() RETURNS trigger LANGUAGE plpgsql
    AS $$ BEGIN RETURN NULL; END $$;
  CREATE TRIGGER cheap_delete INSTEAD OF DELETE ON cheap
    FOR EACH ROW EXECUTE FUNCTION refuse_delete();
  CREATE TRIGGER stores_delete BEFORE DELETE ON stores
    FOR EACH ROW EXECUTE FUNCTION refuse_delete();
  ALTER TABLE stores DISABLE TRIGGER stores_delete;
  CREATE TRIGGER stores_replica BEFORE INSERT ON stores
    FOR EACH ROW EXECUTE FUNCTION refuse_delete();
  ALTER TABLE stores ENABLE REPLICA TRIGGER stores_replica;
  CREATE TRIGGER stores_always BEFORE UPDATE ON stores
    FOR EACH ROW EXECUTE FUNCTION refuse_delete();
  ALTER TABLE stores ENABLE ALWAYS TRIGGER stores_always;
  CREATE FUNCTION place() RETURNS bigint LANGUAGE internal WINDOW AS 'window_row_number';
  CREATE CONSTRAINT TRIGGER staff_check AFTER INSERT ON staff DEFERRABLE
    FOR EACH ROW EXECUTE FUNCTION refuse_delete();
  COMMENT ON VIEW cheap IS 'Under ten';
  COMMENT ON COLUMN cheap.total IS 'Sum';
  COMMENT ON TRIGGER cheap_delete ON cheap IS 'Keeps rows';
  COMMENT ON FUNCTION price(integer) IS 'Flat rate';
  COMMENT ON PROCEDURE restock(integer) IS 'Restock';
  COMMENT ON SEQUENCE ticket IS 'Queue';
  COMMENT ON SEQUENCE order_numbers IS 'Printed on receipts';
  COMMENT ON TYPE genre IS 'Shelf';
  COMMENT ON DOMAIN isbn IS 'Code';
  COMMENT ON CONSTRAINT isbn_digits ON DOMAIN isbn IS 'Digits';
  COMMENT ON COLUMN money_range.low IS 'Floor';
  COMMENT ON CONSTRAINT orders_pkey ON orders IS 'Key';
  COMMENT ON INDEX drafts_body IS 'No twins';
  COMMENT ON POLICY drafts_write ON drafts IS 'Never blank';
`

describe("renderPostgresSchema", () => {
  it("renders each object into its own file with its exact text", async () => {
    await withDatabase(async (bench) => {
      const schema = await bench.schema()
      await bench.run(schema, LIBRARY)

      const files = await renderPostgresSchema(bench.sql, schema)

      assertEquals(Object.fromEntries(files), {
        "INDEX.md": `# Index

- function touch(): functions/touch.sql
- table authors: tables/authors.sql
- table books: tables/books.sql
- enum genre: types/genre.sql
- view titles: views/titles.sql
`,
        "functions/touch.sql": `CREATE OR REPLACE FUNCTION touch()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$ BEGIN RETURN new; END $function$;
`,
        "tables/authors.sql": `CREATE SEQUENCE authors_id_seq AS integer;

CREATE TABLE authors (
  id integer DEFAULT nextval('authors_id_seq'::regclass) NOT NULL,
  name text NOT NULL,
  born_at timestamp with time zone DEFAULT '2000-01-01 00:00:00+00'::timestamp with time zone,
  CONSTRAINT authors_pkey PRIMARY KEY (id)
);

ALTER SEQUENCE authors_id_seq OWNED BY authors.id;

-- Referenced by: books CONSTRAINT books_author_id_fkey FOREIGN KEY \
(author_id) REFERENCES authors(id) ON DELETE CASCADE
`,
        "tables/books.sql": `CREATE TABLE books (
  id bigint GENERATED ALWAYS AS IDENTITY NOT NULL,
  author_id integer NOT NULL,
  title text NOT NULL,
  pages integer,
  genre genre DEFAULT 'novel'::genre,
  CONSTRAINT books_pkey PRIMARY KEY (id),
  CONSTRAINT books_pages_positive CHECK ((pages > 0))
);

CREATE INDEX books_long ON books USING btree (author_id) WHERE pages > 500;

ALTER TABLE books ADD CONSTRAINT books_author_id_fkey FOREIGN KEY (author_id) REFERENCES \
authors(id) ON DELETE CASCADE;

CREATE TRIGGER books_touch BEFORE UPDATE ON books FOR EACH ROW EXECUTE FUNCTION touch();

ALTER TABLE books ENABLE ROW LEVEL SECURITY;
CREATE POLICY books_read ON books FOR SELECT TO pg_read_all_data USING ((pages > 0));

COMMENT ON TABLE books IS 'One row per book';
COMMENT ON COLUMN books.title IS 'As printed';
`,
        "types/genre.sql": `CREATE TYPE genre AS ENUM (
  'novel',
  'poetry'
);
`,
        "views/titles.sql": `CREATE VIEW titles AS
 SELECT id,
    title
   FROM books;
`,
      })
    })
  })

  it("rebuilds the same catalog when the text runs on an empty schema", async () => {
    await withDatabase(async (bench) => {
      const source = await bench.schema()
      await bench.run(source, LIBRARY + EXTRAS)
      const files = await renderPostgresSchema(bench.sql, source)
      const target = await bench.schema()

      await load(bench, target, files)

      assertEquals(await catalogOf(bench, target), await catalogOf(bench, source))
      assertEquals(await renderPostgresSchema(bench.sql, target), files)
    })
  })

  it("gives identical text whatever the creation order and the session settings", async () => {
    await withDatabase(async (bench) => {
      const first = await bench.schema()
      await bench.run(first, LIBRARY + EXTRAS)
      const files = await renderPostgresSchema(bench.sql, first)
      assertEquals(await renderPostgresSchema(bench.sql, first), files)

      // Another name, one that needs quoting, and the objects created last file first.
      const second = await bench.schema(`It Other ${uniqueIdentifier("x")}`)
      await load(bench, second, new Map([...files].reverse()))
      await bench.sql.unsafe(`SET TimeZone = 'Asia/Tokyo'`)
      await bench.sql.unsafe(`SET DateStyle = 'German'`)
      await bench.sql.unsafe(`SET search_path = public`)
      await bench.sql.unsafe(`SET quote_all_identifiers = on`)

      assertEquals(await renderPostgresSchema(bench.sql, second), files)

      const [kept] = await bench.sql`
        SELECT current_setting('TimeZone') AS zone, current_setting('search_path') AS path,
          current_setting('quote_all_identifiers') AS quoted`
      assertEquals({ ...kept }, { zone: "Asia/Tokyo", path: "public", quoted: "on" })
    })
  })

  it("lists every overload of a name in one file, sorted, and each in the index", async () => {
    await withDatabase(async (bench) => {
      const schema = await bench.schema()
      await bench.run(schema, LIBRARY + EXTRAS)

      const files = await renderPostgresSchema(bench.sql, schema)

      assertEquals(
        files.get("functions/price.sql")?.match(/^CREATE .*$/gm),
        [
          "CREATE OR REPLACE FUNCTION price(pages integer)",
          "CREATE OR REPLACE FUNCTION price(pages integer, rate numeric DEFAULT 1.5)",
        ],
      )
      assertEquals(files.get("INDEX.md")?.match(/^- (function price|procedure|sequence).*$/gm), [
        "- function price(pages integer): functions/price.sql",
        "- function price(pages integer, rate numeric): functions/price.sql",
        "- procedure restock(IN amount integer): functions/restock.sql",
        "- sequence countdown: sequences/countdown.sql",
        "- sequence scratch: sequences/scratch.sql",
        "- sequence ticket: sequences/ticket.sql",
      ])
      assertEquals(
        files.get("sequences/countdown.sql"),
        "CREATE SEQUENCE countdown AS smallint INCREMENT BY -2 MINVALUE -10 MAXVALUE 10 " +
          "START WITH 8 CACHE 5 CYCLE;\n",
      )
      assertEquals(
        files.get("tables/orders.sql")?.split("\n")[1],
        "  id integer GENERATED BY DEFAULT AS IDENTITY (SEQUENCE NAME order_numbers " +
          "INCREMENT BY 5 START WITH 100) NOT NULL,",
      )
      assertEquals(
        files.get("types/isbn.sql")?.split("\n")[0],
        `CREATE DOMAIN isbn AS character varying(13) COLLATE "C" DEFAULT '0'::character varying ` +
          "CONSTRAINT isbn_check CHECK ((length((VALUE)::text) > 0)) " +
          "CONSTRAINT isbn_required NOT NULL;",
      )
    })
  })

  it("orders what hangs off a table by name, not by creation", async () => {
    await withDatabase(async (bench) => {
      const base = `
        CREATE TABLE books (id integer PRIMARY KEY, a integer, b integer);
        CREATE FUNCTION noop() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN RETURN new; END';`
      const parts = [
        "CREATE INDEX first_index ON books (a)",
        "CREATE INDEX second_index ON books (b)",
        "ALTER TABLE books ADD CONSTRAINT first_check CHECK (a > 0)",
        "ALTER TABLE books ADD CONSTRAINT second_check CHECK (b > 0)",
        "ALTER TABLE books ADD CONSTRAINT first_key FOREIGN KEY (a) REFERENCES books",
        "ALTER TABLE books ADD CONSTRAINT second_key FOREIGN KEY (b) REFERENCES books",
        "CREATE TRIGGER first_trigger BEFORE INSERT ON books " +
        "FOR EACH ROW EXECUTE FUNCTION noop()",
        "CREATE TRIGGER second_trigger BEFORE UPDATE ON books " +
        "FOR EACH ROW EXECUTE FUNCTION noop()",
        "CREATE POLICY first_policy ON books USING (a > 0)",
        "CREATE POLICY second_policy ON books USING (b > 0)",
        "CREATE FUNCTION price(a integer) RETURNS integer RETURN a",
        "CREATE FUNCTION price(a integer, b integer) RETURNS integer RETURN b",
      ]
      const forward = await bench.schema()
      // The same view options, stored in the opposite order.
      const view = "CREATE VIEW ids WITH"
      const select = "AS SELECT id FROM books"
      await bench.run(
        forward,
        [base, ...parts, `${view} (security_barrier = true, security_invoker = true) ${select}`]
          .join(";\n"),
      )
      const backward = await bench.schema()
      await bench.run(
        backward,
        [
          base,
          ...parts.toReversed(),
          `${view} (security_invoker = true) ${select}`,
          "ALTER VIEW ids SET (security_barrier = true)",
        ].join(";\n"),
      )

      assertEquals(
        await renderPostgresSchema(bench.sql, backward),
        await renderPostgresSchema(bench.sql, forward),
      )
    })
  })

  it("lists a foreign key from another schema on the table it points at", async () => {
    await withDatabase(async (bench) => {
      const home = await bench.schema()
      await bench.run(home, "CREATE TABLE authors (id integer PRIMARY KEY)")
      const other = await bench.schema()
      await bench.run(
        other,
        `CREATE TABLE fans (author integer REFERENCES "${home}".authors ON DELETE SET NULL)`,
      )

      const files = await renderPostgresSchema(bench.sql, home)

      assertEquals(
        files.get("tables/authors.sql")?.split("\n").at(-2),
        `-- Referenced by: ${other}.fans CONSTRAINT fans_author_fkey ` +
          "FOREIGN KEY (author) REFERENCES authors(id) ON DELETE SET NULL",
      )
    })
  })

  it("gives an extension its own file and skips the extension's objects", async () => {
    await withDatabase(async (bench) => {
      const schema = await bench.schema()
      await bench.run(schema, "CREATE EXTENSION isn SCHEMA " + schema)
      // A table and its serial's sequence that belong to the extension.
      await bench.run(
        schema,
        "CREATE TABLE codes (id serial); ALTER EXTENSION isn ADD TABLE codes; " +
          "ALTER EXTENSION isn ADD SEQUENCE codes_id_seq",
      )

      const files = await renderPostgresSchema(bench.sql, schema)

      assertEquals(Object.fromEntries(files), {
        "INDEX.md": "# Index\n\n- extension isn: extensions/isn.sql\n",
        "extensions/isn.sql": "CREATE EXTENSION isn;\n",
      })
    })
  })

  it("keeps odd names inside their folder and on their line, and their SQL valid", async () => {
    await withDatabase(async (bench) => {
      const source = await bench.schema()
      await bench.run(
        source,
        `CREATE TABLE "Order ""x""" ("select" integer PRIMARY KEY);
         CREATE TABLE "a/b" (ref integer REFERENCES "Order ""x""");
         CREATE TABLE ".." ("two
lines" text);
         CREATE TABLE "two
lines" (id integer REFERENCES "Order ""x""");
         COMMENT ON TABLE ".." IS E'it''s a \\\\ backslash;\\nsecond line';`,
      )

      const files = await renderPostgresSchema(bench.sql, source)

      assertEquals([...files.keys()], [
        "INDEX.md",
        "tables/%2E%2E.sql",
        "tables/%4Frder%20%22x%22.sql",
        "tables/a%2Fb.sql",
        "tables/two%0Alines.sql",
      ])
      assertEquals(files.get("INDEX.md")?.split("\n").length, 7)
      assertEquals(
        files.get("tables/%4Frder%20%22x%22.sql")?.match(/^-- .*$/gm)?.length,
        2,
      )
      const target = await bench.schema()
      await load(bench, target, files)
      assertEquals(await renderPostgresSchema(bench.sql, target), files)
    })
  })

  it("gives the same text through a client that renames columns", async () => {
    await withDatabase(async (bench) => {
      const schema = await bench.schema()
      await bench.run(schema, LIBRARY)
      const settings = postgresSettings()
      const camel = createSql({
        connection: settings.connection,
        max: 1,
        transform: postgres.camel,
      })
      try {
        assertEquals(
          await renderPostgresSchema(camel, schema),
          await renderPostgresSchema(bench.sql, schema),
        )
      } finally {
        await camel.end()
      }
    })
  })

  it("renders a table with a dropped column like one that never had it", async () => {
    await withDatabase(async (bench) => {
      const dropped = await bench.schema()
      await bench.run(
        dropped,
        "CREATE TABLE books (a integer, b integer, c integer); ALTER TABLE books DROP b",
      )
      const never = await bench.schema()
      await bench.run(never, "CREATE TABLE books (a integer, c integer)")

      assertEquals(
        await renderPostgresSchema(bench.sql, dropped),
        await renderPostgresSchema(bench.sql, never),
      )
    })
  })

  it("renders an empty schema as an index alone and refuses a missing one by name", async () => {
    await withDatabase(async (bench) => {
      const schema = await bench.schema()

      assertEquals([...await renderPostgresSchema(bench.sql, schema)], [["INDEX.md", "# Index\n"]])
      await assertRejects(
        () => renderPostgresSchema(bench.sql, "no such schema"),
        Error,
        `schema "no such schema" does not exist`,
      )
    })
  })

  it("refuses what it cannot render, naming the kind or property and the object", async () => {
    await withDatabase(async (bench) => {
      const global = uniqueIdentifier("it_render_global")
      const table = "CREATE TABLE t (id integer PRIMARY KEY, body text);"
      const cases: [string, string][] = [
        [
          "CREATE TABLE ledger (id integer) PARTITION BY RANGE (id)",
          "partitioned table: ledger",
        ],
        [
          "CREATE TABLE ledger (id integer) PARTITION BY RANGE (id); " +
          "CREATE TABLE ledger_rest PARTITION OF ledger DEFAULT",
          "partition: ledger_rest",
        ],
        [`${table} CREATE TABLE child () INHERITS (t)`, "inheritance: child"],
        [
          "CREATE TYPE shape AS (a integer); CREATE TABLE typed OF shape",
          "typed table (OF): typed",
        ],
        [
          `CREATE FOREIGN DATA WRAPPER ${global}; ` +
          `CREATE SERVER ${global} FOREIGN DATA WRAPPER ${global}; ` +
          `CREATE FOREIGN TABLE remote (a integer) SERVER ${global}`,
          "foreign table: SCHEMA.remote",
        ],
        ["CREATE MATERIALIZED VIEW totals AS SELECT 1 AS a", "materialized view: SCHEMA.totals"],
        [`${table} CREATE RULE keep AS ON DELETE TO t DO INSTEAD NOTHING`, "rule: keep"],
        [
          "CREATE AGGREGATE total(integer) (sfunc = int4pl, stype = integer)",
          "aggregate: SCHEMA.total(integer)",
        ],
        ["CREATE TYPE span AS RANGE (subtype = integer)", "range type: span"],
        ["CREATE TYPE pending", "base or shell type: pending"],
        [`${table} CREATE STATISTICS pair ON id, body FROM t`, "statistics object: SCHEMA.pair"],
        [`CREATE COLLATION plain FROM "C"`, "collation: SCHEMA.plain"],
        [
          `CREATE ACCESS METHOD ${global} TYPE TABLE HANDLER heap_tableam_handler; ` +
          `CREATE TABLE t (id integer) USING ${global}`,
          "access method: t",
        ],
        [`CREATE TABLE t (id integer) TABLESPACE ${global}`, "tablespace: t"],
        ["CREATE TABLE t (id integer) WITH (fillfactor = 50)", "storage parameters: t"],
        [
          "CREATE TABLE t (b text) WITH (toast.autovacuum_enabled = false)",
          "storage parameters: t",
        ],
        [
          `${table} CREATE INDEX slim ON t (body) WITH (fillfactor = 50)`,
          "storage parameters: slim",
        ],
        [`${table} ALTER TABLE t ALTER body SET STORAGE EXTERNAL`, "column storage: t.body"],
        [`${table} ALTER TABLE t ALTER body SET COMPRESSION pglz`, "column compression: t.body"],
        [`${table} ALTER TABLE t ALTER body SET STATISTICS 10`, "column statistics target: t.body"],
        [`${table} ALTER TABLE t ALTER body SET (n_distinct = 1)`, "column options: t.body"],
        [
          `${table} CREATE INDEX low ON t (lower(body)); ALTER INDEX low ALTER 1 SET STATISTICS 10`,
          "column statistics target: low.lower",
        ],
        [`${table} ALTER TABLE t REPLICA IDENTITY FULL`, "replica identity: t"],
        [`${table} CLUSTER t USING t_pkey`, "clustered index: t_pkey"],
        [
          `${table} UPDATE pg_index SET indisvalid = false WHERE indexrelid = 't_pkey'::regclass`,
          "invalid index: t_pkey",
        ],
        [
          "CREATE VIEW v AS SELECT 1 AS a; ALTER VIEW v ALTER a SET DEFAULT 2",
          "view column default: v.a",
        ],
        [
          "CREATE TABLE t (a integer CONSTRAINT own CHECK (a > 0) NO INHERIT)",
          "NO INHERIT constraint: own",
        ],
        [
          `${table} ALTER TABLE t ADD parent integer REFERENCES t; ` +
          "ALTER TABLE t DISABLE TRIGGER ALL",
          "disabled constraint enforcement trigger: t",
        ],
        [
          `${table} CREATE FUNCTION f() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN END'; ` +
          "CREATE CONSTRAINT TRIGGER late AFTER INSERT ON t FOR EACH ROW EXECUTE FUNCTION f(); " +
          "COMMENT ON CONSTRAINT late ON t IS 'x'",
          "comment on the constraint of a constraint trigger: late",
        ],
        [
          "CREATE TABLE t (id integer GENERATED ALWAYS AS IDENTITY); " +
          "ALTER SEQUENCE t_id_seq SET UNLOGGED",
          "identity sequence persistence unlike its table: t_id_seq",
        ],
        [
          "CREATE TABLE t (id integer GENERATED ALWAYS AS IDENTITY); " +
          "ALTER SEQUENCE t_id_seq AS bigint",
          "identity sequence type unlike its column: t_id_seq",
        ],
        [
          "CREATE TABLE t (id bigint GENERATED ALWAYS AS IDENTITY); " +
          "ALTER SEQUENCE t_id_seq AS smallint",
          "identity sequence type unlike its column: t_id_seq",
        ],
        [
          "CREATE VIEW v AS SELECT 1 AS id; CREATE SEQUENCE ticket OWNED BY v.id",
          "sequence owned by something other than a table: ticket",
        ],
        [
          "CREATE EXTENSION citext; CREATE TABLE t (id integer); " +
          "ALTER EXTENSION citext ADD TABLE t; CREATE SEQUENCE ticket OWNED BY t.id",
          "sequence owned by an extension's table: ticket",
        ],
        [
          "CREATE TYPE flags; " +
          "CREATE FUNCTION flags_in(cstring) RETURNS flags LANGUAGE internal STRICT AS 'int4in'; " +
          "CREATE FUNCTION flags_out(flags) RETURNS cstring LANGUAGE internal STRICT " +
          "AS 'int4out'; " +
          "CREATE TYPE flags (INPUT = flags_in, OUTPUT = flags_out, LIKE = int4, CATEGORY = 'A')",
          "base or shell type: flags",
        ],
        [`${table} COMMENT ON TYPE t IS 'x'`, "comment on a row or array type: t"],
        [
          "CREATE VIEW v AS SELECT 1 AS a; COMMENT ON TYPE v IS 'x'",
          "comment on a row or array type: v",
        ],
        [
          "CREATE TYPE color AS ENUM ('red'); COMMENT ON TYPE color[] IS 'x'",
          "comment on a row or array type: _color",
        ],
      ]
      await bench.sql`SET allow_in_place_tablespaces = on`
      await bench.sql.unsafe(`CREATE TABLESPACE ${global} LOCATION ''`)
      const schemas: string[] = []
      try {
        for (const [setup, message] of cases) {
          const schema = await bench.schema()
          schemas.push(schema)
          await bench.run(schema, setup)

          await assertRejects(
            () => renderPostgresSchema(bench.sql, schema),
            Error,
            `cannot render ${message.replace("SCHEMA", schema)}`,
          )
        }
      } finally {
        // These outlive a schema, so their users go first.
        for (const schema of schemas) await bench.sql`DROP SCHEMA ${bench.sql(schema)} CASCADE`
        await bench.sql.unsafe(`DROP FOREIGN DATA WRAPPER IF EXISTS ${global} CASCADE`)
        await bench.sql.unsafe(`DROP ACCESS METHOD IF EXISTS ${global}`)
        await bench.sql.unsafe(`DROP TABLESPACE ${global}`)
      }
    })
  })
})
