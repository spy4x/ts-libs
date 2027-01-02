import { assertEquals, assertRejects, assertThrows } from "@std/assert"
import initSqlJs from "sql.js/dist/sql-wasm-inline.js"
import { parseActualBudget } from "./app-exports.ts"
import { MAX_SCHEMA_BYTES, MAX_SCHEMA_ENTRIES, MAX_SCHEMA_PAGES } from "./sqlite-schema.ts"
import { StatementError } from "./statement.ts"

/** Actual Budget's tables, cut to the columns the reader uses and a few it does not. */
const SCHEMA = `
  CREATE TABLE accounts (id TEXT PRIMARY KEY, name TEXT, offbudget INTEGER DEFAULT 0,
    closed INTEGER DEFAULT 0, sort_order REAL, tombstone INTEGER DEFAULT 0);
  CREATE TABLE payees (id TEXT PRIMARY KEY, name TEXT, category TEXT,
    tombstone INTEGER DEFAULT 0, transfer_acct TEXT);
  CREATE TABLE payee_mapping (id TEXT PRIMARY KEY, targetId TEXT);
  CREATE TABLE categories (id TEXT PRIMARY KEY, name TEXT, is_income INTEGER DEFAULT 0,
    cat_group TEXT, sort_order REAL, tombstone INTEGER DEFAULT 0);
  CREATE TABLE category_groups (id TEXT PRIMARY KEY, name TEXT, is_income INTEGER DEFAULT 0,
    sort_order REAL, tombstone INTEGER DEFAULT 0);
  CREATE TABLE category_mapping (id TEXT PRIMARY KEY, transferId TEXT);
  CREATE TABLE transactions (id TEXT PRIMARY KEY, isParent INTEGER DEFAULT 0,
    isChild INTEGER DEFAULT 0, acct TEXT, category TEXT, amount INTEGER, description TEXT,
    notes TEXT, date INTEGER, starting_balance_flag INTEGER DEFAULT 0, transferred_id TEXT,
    sort_order REAL, tombstone INTEGER DEFAULT 0, parent_id TEXT);
  CREATE TABLE preferences (id TEXT PRIMARY KEY, value TEXT);
`

/**
 * A synthetic budget in EUR: Checking and an off-budget Savings, a deleted account, a rent
 * payment, a split shop whose second part uses a merged payee and a merged category, a transfer
 * from Checking to Savings, and a deleted transaction.
 */
const BUDGET = `
  INSERT INTO preferences VALUES ('defaultCurrencyCode', 'EUR');
  INSERT INTO accounts (id, name, offbudget, sort_order, tombstone) VALUES
    ('a1', 'Checking', 0, 1, 0), ('a2', 'Savings', 1, 2, 0), ('a3', 'Old card', 0, 3, 1);
  INSERT INTO category_groups (id, name, sort_order) VALUES ('g1', 'Food', 1), ('g2', 'Home', 2);
  INSERT INTO categories (id, name, cat_group, sort_order, tombstone) VALUES
    ('c1', 'Groceries', 'g1', 1, 0), ('c2', 'Restaurants', 'g1', 2, 0), ('c3', 'Rent', 'g2', 3, 0),
    ('c4', 'Dining', 'g1', 4, 1);
  INSERT INTO category_mapping VALUES ('c1', 'c1'), ('c2', 'c2'), ('c3', 'c3'), ('c4', 'c2');
  INSERT INTO payees (id, name, transfer_acct, tombstone) VALUES
    ('p1', 'Market', NULL, 0), ('p2', 'Landlord', NULL, 0), ('p3', 'Old Market', NULL, 1),
    ('pt1', '', 'a2', 0), ('pt2', '', 'a1', 0);
  INSERT INTO payee_mapping VALUES ('p1', 'p1'), ('p2', 'p2'), ('p3', 'p1'), ('pt1', 'pt1'),
    ('pt2', 'pt2');
  INSERT INTO transactions
    (id, isParent, isChild, acct, category, amount, description, notes, date, parent_id,
     transferred_id, tombstone) VALUES
    ('t1', 0, 0, 'a1', 'c3', -150000, 'p2', 'March', 20240301, NULL, NULL, 0),
    ('t2', 1, 0, 'a1', NULL, -5000, 'p1', NULL, 20240302, NULL, NULL, 0),
    ('t2/1', 0, 1, 'a1', 'c1', -3000, 'p1', NULL, 20240302, 't2', NULL, 0),
    ('t2/2', 0, 1, 'a1', 'c4', -2000, 'p3', 'lunch', 20240302, 't2', NULL, 0),
    ('t3', 0, 0, 'a1', NULL, -10000, 'pt1', 'monthly saving', 20240303, NULL, 't4', 0),
    ('t4', 0, 0, 'a2', NULL, 10000, 'pt2', NULL, 20240303, NULL, 't3', 0),
    ('t5', 0, 0, 'a1', 'c1', -999, 'p1', NULL, 20240304, NULL, NULL, 1);
`

const SQL = await initSqlJs()

/** The bytes of a SQLite database built from `sql`, after the schema unless `schema` replaces it. */
function database(sql: string, schema = SCHEMA): Uint8Array {
  const db = new SQL.Database()
  try {
    db.run(schema + sql)
    return db.export()
  } finally {
    db.close()
  }
}

/** The page size sql.js writes. */
const PAGE = 4096

/** How many rows `sqlite_master` has once `schema` runs. */
function schemaEntries(schema: string): number {
  const db = new SQL.Database()
  try {
    db.run(schema)
    return Number(db.exec("SELECT count(*) FROM sqlite_master")[0].values[0][0])
  } finally {
    db.close()
  }
}

/**
 * The budget, with 40 views of long SQL besides its tables, so `sqlite_master` spans several leaf
 * pages under an interior page 1.
 */
function interiorSchema(): Uint8Array {
  const views = Array.from(
    { length: 40 },
    (_, index) => `CREATE VIEW long${index} AS SELECT '${"x".repeat(400)}' AS x;`,
  )
  return database(BUDGET, SCHEMA + views.join(""))
}

/**
 * A SQLite file of 512-byte pages, page 1 first: a number is a leaf page with that many entries, a
 * list an interior page whose children are those pages, the last one right-most. Only what the
 * schema walk reads is written.
 */
function schemaTree(pages: (number | number[])[]): Uint8Array {
  const size = 512
  const file = new Uint8Array(pages.length * size)
  file.set(new TextEncoder().encode("SQLite format 3\0"))
  const view = new DataView(file.buffer)
  view.setUint16(16, size)
  pages.forEach((page, index) => {
    const start = index * size
    const header = start + (index === 0 ? 100 : 0)
    if (typeof page === "number") {
      file[header] = 0x0d
      view.setUint16(header + 3, page)
      return
    }
    file[header] = 0x05
    view.setUint16(header + 3, page.length - 1)
    view.setUint32(header + 8, page[page.length - 1])
    page.slice(0, -1).forEach((child, cell) => {
      // Each cell is its child's number and a 1-byte key, packed from the page's end.
      const offset = size - 5 * (cell + 1)
      view.setUint32(start + offset, child)
      view.setUint16(header + 12 + 2 * cell, offset)
    })
  })
  return file
}

/** One file in a test zip, with what its records may claim about it. */
interface ZipFile {
  name: string
  data: Uint8Array
  /** 8 deflates the data, anything else stores it under that method number. Default 8. */
  method?: number
  flags?: number
  /** The uncompressed size the records claim. Default the real size. */
  declaredSize?: number
}

/** A zip archive of `files`, as Actual's exporter writes one. The checksums are left 0. */
async function zipOf(files: ZipFile[]): Promise<Uint8Array> {
  const parts: Uint8Array[] = []
  const directory: Uint8Array[] = []
  let offset = 0
  for (const file of files) {
    const method = file.method ?? 8
    const data = method === 8
      ? new Uint8Array(
        await new Response(
          new Blob([file.data as Uint8Array<ArrayBuffer>]).stream().pipeThrough(
            new CompressionStream("deflate-raw"),
          ),
        ).arrayBuffer(),
      )
      : file.data
    const name = new TextEncoder().encode(file.name)
    const size = file.declaredSize ?? file.data.length
    const local = new Uint8Array(30 + name.length)
    const lv = new DataView(local.buffer)
    lv.setUint32(0, 0x04034b50, true)
    lv.setUint16(6, file.flags ?? 0, true)
    lv.setUint16(8, method, true)
    lv.setUint32(18, data.length, true)
    lv.setUint32(22, size, true)
    lv.setUint16(26, name.length, true)
    local.set(name, 30)
    const central = new Uint8Array(46 + name.length)
    const cv = new DataView(central.buffer)
    cv.setUint32(0, 0x02014b50, true)
    cv.setUint16(8, file.flags ?? 0, true)
    cv.setUint16(10, method, true)
    cv.setUint32(20, data.length, true)
    cv.setUint32(24, size, true)
    cv.setUint16(28, name.length, true)
    cv.setUint32(42, offset, true)
    central.set(name, 46)
    parts.push(local, data)
    directory.push(central)
    offset += local.length + data.length
  }
  const directorySize = directory.reduce((sum, part) => sum + part.length, 0)
  const end = new Uint8Array(22)
  const ev = new DataView(end.buffer)
  ev.setUint32(0, 0x06054b50, true)
  ev.setUint16(8, files.length, true)
  ev.setUint16(10, files.length, true)
  ev.setUint32(12, directorySize, true)
  ev.setUint32(16, offset, true)
  const all = [...parts, ...directory, end]
  const zip = new Uint8Array(all.reduce((sum, part) => sum + part.length, 0))
  let at = 0
  for (const part of all) {
    zip.set(part, at)
    at += part.length
  }
  return zip
}

/** An Actual export of the database built from `sql`, with its metadata. */
function exportOf(sql: string, method = 8, schema = SCHEMA): Promise<Uint8Array> {
  return zipOf([
    { name: "metadata.json", data: new TextEncoder().encode(`{"budgetName":"Test"}`), method },
    { name: "db.sqlite", data: database(sql, schema), method },
  ])
}

/**
 * `file` with every record broken whose two columns are stored as bytes starting with `text`: its
 * header claims more bytes than the record holds, so SQLite fails reading any of its columns.
 */
function breakRecords(file: Uint8Array, text: string): Uint8Array {
  const marker = new TextEncoder().encode(text)
  const broken = file.slice()
  let found = 0
  for (let at = 3; at + marker.length <= broken.length; at++) {
    if (marker.every((byte, index) => broken[at + index] === byte)) {
      // A record starts with its header's size, 3 bytes before the values for two short columns.
      broken[at - 3] = 0x7f
      found++
    }
  }
  if (found === 0) throw new Error(`no record holds ${text}`)
  return broken
}

/**
 * An index on payee_mapping that lists none of its rows: made on an empty table, then moved over by
 * rewriting the schema, as a crafted file can. SQLite counts payee_mapping through it.
 */
const LYING_INDEX = `
  CREATE TABLE empty (id TEXT);
  CREATE INDEX lying ON empty (id);
  PRAGMA writable_schema = ON;
  UPDATE sqlite_master SET tbl_name = 'payee_mapping',
    sql = 'CREATE INDEX lying ON payee_mapping (id)' WHERE name = 'lying';
`

/** Asserts that reading `zip` is refused with `code`, and returns the error. */
async function refused(
  zip: Uint8Array | Promise<Uint8Array>,
  code: string,
  options: Parameters<typeof parseActualBudget>[1] = {},
): Promise<StatementError> {
  const bytes = await zip
  const error = await assertRejects(() => parseActualBudget(bytes, options), StatementError)
  assertEquals(error.code, code)
  return error
}

Deno.test("an export with two accounts, a transfer and a split reads into accounts, categories, entries and transfers", async () => {
  const history = await parseActualBudget(await exportOf(BUDGET))
  assertEquals(history.rowErrors, [])
  assertEquals(history.accounts, [
    { name: "Checking", kind: "asset", currency: "EUR" },
    { name: "Savings", kind: "asset", currency: "EUR" },
  ])
  assertEquals(history.categories, [
    { name: "Groceries", group: "Food" },
    { name: "Restaurants", group: "Food" },
    { name: "Rent", group: "Home" },
  ])
  assertEquals(history.entries, [
    {
      line: 1,
      date: "2024-03-01",
      description: "Landlord",
      tags: [],
      sourceId: "t1",
      category: "Rent",
      notes: "March",
      account: "Checking",
      amount: -150000,
      currency: "EUR",
      payee: "Landlord",
    },
    {
      line: 3,
      date: "2024-03-02",
      description: "Market",
      tags: [],
      sourceId: "t2/1",
      category: "Groceries",
      groupId: "t2",
      account: "Checking",
      amount: -3000,
      currency: "EUR",
      payee: "Market",
    },
    {
      line: 4,
      date: "2024-03-02",
      description: "Market",
      tags: [],
      sourceId: "t2/2",
      category: "Restaurants",
      notes: "lunch",
      groupId: "t2",
      account: "Checking",
      amount: -2000,
      currency: "EUR",
      payee: "Market",
    },
  ])
  assertEquals(history.transfers, [{
    line: 5,
    date: "2024-03-03",
    description: "",
    tags: [],
    sourceId: "t3",
    notes: "monthly saving",
    from: "Checking",
    to: "Savings",
    amount: 10000,
    currency: "EUR",
  }])
})

Deno.test("a stored zip reads the same as a deflated one", async () => {
  assertEquals(
    await parseActualBudget(await exportOf(BUDGET, 0)),
    await parseActualBudget(await exportOf(BUDGET)),
  )
})

Deno.test("deleted rows are skipped: transactions, accounts, categories, payees and split parts", async () => {
  const history = await parseActualBudget(
    await exportOf(
      BUDGET + `
      UPDATE category_groups SET tombstone = 1 WHERE id = 'g2';
      INSERT INTO transactions (id, isParent, acct, amount, description, date, tombstone)
        VALUES ('t6', 1, 'a1', -100, 'p1', 20240305, 1);
      INSERT INTO transactions (id, isChild, acct, amount, description, date, parent_id)
        VALUES ('t6/1', 1, 'a1', -100, 'p1', 20240305, 't6');
      INSERT INTO transactions (id, acct, amount, description, date)
        VALUES ('t7', 'a1', -100, 'p3', 20240306);
      UPDATE payee_mapping SET targetId = 'p3' WHERE id = 'p3';
    `,
    ),
  )
  assertEquals(history.accounts.map(({ name }) => name), ["Checking", "Savings"])
  assertEquals(history.categories.at(-1), { name: "Rent" })
  assertEquals(history.entries.map(({ sourceId }) => sourceId), ["t1", "t2/1", "t2/2", "t7"])
  // t7's payee is deleted and no longer merged, so it has none.
  assertEquals(history.entries.at(-1)?.payee, undefined)
  assertEquals(history.entries.at(-1)?.description, "")
})

Deno.test("accounts, categories and transactions come in Actual's order, not the order the file stores them in", async () => {
  const history = await parseActualBudget(
    await exportOf(
      BUDGET + `
      INSERT INTO accounts (id, name, sort_order) VALUES
        ('a9', 'Wallet', NULL), ('a0', 'Cash', 1), ('a8', 'Card', 'last');
      INSERT INTO categories (id, name, cat_group, sort_order) VALUES
        ('c9', 'Tea', 'g1', NULL), ('c0', 'Bread', 'g1', 1);
      INSERT INTO transactions (id, acct, amount, description, date) VALUES
        ('t0', 'a1', -100, 'p1', 20240302), ('t00', 'a1', -100, 'p1', 20240229);
    `,
    ),
  )
  // Null first, then numbers, then text, as SQLite orders them; a tie goes to the lower id.
  assertEquals(
    history.accounts.map(({ name }) => name),
    ["Wallet", "Cash", "Checking", "Savings", "Card"],
  )
  assertEquals(
    history.categories.map(({ name }) => name),
    ["Tea", "Bread", "Groceries", "Restaurants", "Rent"],
  )
  assertEquals(
    history.entries.map(({ sourceId, line }) => [sourceId, line]),
    [["t00", 1], ["t1", 2], ["t0", 3], ["t2/1", 5], ["t2/2", 6]],
  )
})

Deno.test("a merged payee and a merged category read as the ones they were merged into", async () => {
  const history = await parseActualBudget(await exportOf(BUDGET))
  const merged = history.entries.find(({ sourceId }) => sourceId === "t2/2")
  assertEquals([merged?.payee, merged?.category], ["Market", "Restaurants"])
  assertEquals(history.categories.some(({ name }) => name === "Dining"), false)
})

Deno.test("a transfer whose other side is deleted is an entry paid to the other account", async () => {
  const history = await parseActualBudget(
    await exportOf(BUDGET + "UPDATE transactions SET tombstone = 1 WHERE id = 't4';"),
  )
  assertEquals(history.transfers, [])
  const entry = history.entries.find(({ sourceId }) => sourceId === "t3")
  assertEquals([entry?.amount, entry?.payee, entry?.description], [-10000, "Savings", "Savings"])
})

Deno.test("a transfer whose other side does not link back is an entry", async () => {
  const history = await parseActualBudget(
    await exportOf(BUDGET + "UPDATE transactions SET transferred_id = NULL WHERE id = 't4';"),
  )
  assertEquals(history.transfers, [])
  assertEquals(
    history.entries.filter(({ sourceId }) => sourceId === "t3" || sourceId === "t4").map((
      { account, amount },
    ) => [account, amount]),
    [["Checking", -10000], ["Savings", 10000]],
  )
})

Deno.test("a transfer is written once, from the side the money left, whichever side comes first", async () => {
  const history = await parseActualBudget(
    await exportOf(BUDGET + "UPDATE transactions SET date = 20240310 WHERE id = 't3';"),
  )
  assertEquals(
    history.transfers.map(({ sourceId, from, to, amount, line }) => ({
      sourceId,
      from,
      to,
      amount,
      line,
    })),
    [{ sourceId: "t3", from: "Checking", to: "Savings", amount: 10000, line: 6 }],
  )
})

Deno.test("a zero transfer is written once, as 0", async () => {
  const history = await parseActualBudget(
    await exportOf(BUDGET + "UPDATE transactions SET amount = 0 WHERE id IN ('t3', 't4');"),
  )
  assertEquals(history.transfers.map(({ sourceId, amount }) => [sourceId, amount]), [["t3", 0]])
  assertEquals(Object.is(history.transfers[0].amount, -0), false)
})

Deno.test("the currency option is used when the budget names none, and wins over the budget's", async () => {
  const none = await exportOf(BUDGET.replace("'EUR'", "''"))
  await refused(none, "unsupported")
  assertEquals((await parseActualBudget(none, { currency: "USD" })).entries[0].currency, "USD")
  const eur = await exportOf(BUDGET)
  assertEquals((await parseActualBudget(eur, { currency: "GBP" })).accounts[0].currency, "GBP")
})

Deno.test("only the first currency preference is read, so a broken one after it is never reached", async () => {
  const schema = SCHEMA.replace("preferences (id TEXT PRIMARY KEY,", "preferences (id TEXT,")
  const file = breakRecords(
    database(BUDGET + "INSERT INTO preferences VALUES ('defaultCurrencyCode', 'BROKEN');", schema),
    "defaultCurrencyCodeBROKEN",
  )
  const db = new SQL.Database(file)
  try {
    assertThrows(() => db.exec("SELECT value FROM preferences"), Error, "malformed")
  } finally {
    db.close()
  }
  const history = await parseActualBudget(await zipOf([{ name: "db.sqlite", data: file }]))
  assertEquals(history.accounts[0].currency, "EUR")
})

Deno.test("a budget made before the preferences table reads with the currency option", async () => {
  const schema = SCHEMA.replace("CREATE TABLE preferences (id TEXT PRIMARY KEY, value TEXT);", "")
  const zip = await exportOf(BUDGET.split("\n").slice(2).join("\n"), 8, schema)
  await refused(zip, "unsupported")
  assertEquals((await parseActualBudget(zip, { currency: "EUR" })).entries.length, 3)
})

Deno.test("a currency option that is not an ISO 4217 code throws a RangeError", async () => {
  const zip = await exportOf(BUDGET)
  await assertRejects(() => parseActualBudget(zip, { currency: "EURO" }), RangeError)
})

Deno.test("hundredths become yen by dividing, and a yen fraction is a row error", async () => {
  const history = await parseActualBudget(
    await exportOf(BUDGET + "UPDATE transactions SET amount = -150050 WHERE id = 't2/1';"),
    { currency: "JPY" },
  )
  assertEquals(history.entries.map(({ amount }) => amount), [-1500, -20])
  assertEquals(history.transfers[0].amount, 100)
  assertEquals(history.rowErrors, [{
    line: 3,
    reason: "amount -1500.5 has a fraction JPY does not have",
  }])
})

Deno.test("hundredths become fils of a three-decimal currency by multiplying, unless that overflows", async () => {
  const history = await parseActualBudget(
    await exportOf(BUDGET + `UPDATE transactions SET amount = ${2 ** 53 - 1} WHERE id = 't1';`),
    { currency: "KWD" },
  )
  assertEquals(history.entries.map(({ amount }) => amount), [-30000, -20000])
  assertEquals(history.rowErrors, [{ line: 1, reason: `amount ${2 ** 53 - 1} is too large` }])
})

Deno.test("a bad or overlong date, a non-integer amount and an unknown account are row errors", async () => {
  const history = await parseActualBudget(
    await exportOf(
      BUDGET + `
      UPDATE transactions SET date = 20240231 WHERE id = 't1';
      UPDATE transactions SET amount = 12.5 WHERE id = 't2/1';
      UPDATE transactions SET acct = 'a3' WHERE id = 't2/2';
      INSERT INTO transactions (id, acct, amount, description, date)
        VALUES ('t8', 'a1', -100, 'p1', 202403011);
    `,
    ),
  )
  assertEquals(history.rowErrors, [
    { line: 1, reason: `date "20240231" is not YYYYMMDD` },
    { line: 3, reason: `amount "12.5" is not a whole number of hundredths` },
    { line: 4, reason: `account "a3" is not in the budget` },
    { line: 7, reason: `date "202403011" is not YYYYMMDD` },
  ])
  assertEquals(history.transfers.length, 1)
})

Deno.test("a note over 10,000 characters is a row error, and one at 10,000 reads", async () => {
  const history = await parseActualBudget(
    await exportOf(
      BUDGET + `
      UPDATE transactions SET notes = '${"x".repeat(10_001)}' WHERE id = 't1';
      UPDATE transactions SET notes = '${"x".repeat(10_000)}' WHERE id = 't2/1';
    `,
    ),
  )
  assertEquals(history.rowErrors, [{ line: 1, reason: "a name or note is over 10000 characters" }])
  assertEquals(history.entries[0].notes?.length, 10_000)
})

Deno.test("an account or category named with over 10,000 characters is left out, and its rows are row errors", async () => {
  const long = "x".repeat(10_001)
  const history = await parseActualBudget(
    await exportOf(
      BUDGET + `
      UPDATE accounts SET name = '${long}' WHERE id = 'a2';
      UPDATE categories SET name = '${long}' WHERE id = 'c3';
    `,
    ),
  )
  assertEquals(history.accounts.map(({ name }) => name), ["Checking"])
  assertEquals(history.categories.map(({ name }) => name), ["Groceries", "Restaurants"])
  assertEquals(history.transfers, [])
  assertEquals(history.rowErrors.map(({ line }) => line), [1, 5, 6])
})

Deno.test("a group over 10,000 characters rejects direct and merged category rows", async () => {
  const atCap = "x".repeat(10_000)
  const history = await parseActualBudget(
    await exportOf(
      BUDGET + `
      UPDATE category_groups SET name = '${atCap}' WHERE id = 'g2';
      UPDATE category_groups SET name = '${atCap}x' WHERE id = 'g1';
    `,
    ),
  )
  assertEquals(history.categories, [{ name: "Rent", group: atCap }])
  assertEquals(history.entries.map(({ category }) => category), ["Rent"])
  const reason = "a name or note is over 10000 characters"
  assertEquals(history.rowErrors, [{ line: 3, reason }, { line: 4, reason }])
})

Deno.test("missing and empty groups keep their categories and entries", async () => {
  const history = await parseActualBudget(
    await exportOf(
      BUDGET + `
      DELETE FROM category_groups WHERE id = 'g2';
      UPDATE category_groups SET name = '' WHERE id = 'g1';
    `,
    ),
  )
  assertEquals(history.categories.map(({ name }) => name), ["Groceries", "Restaurants", "Rent"])
  assertEquals(history.entries.map(({ category }) => category), [
    "Rent",
    "Groceries",
    "Restaurants",
  ])
  assertEquals(history.rowErrors, [])
})

Deno.test("a file that is not a zip is refused whole", async () => {
  for (const bytes of [new TextEncoder().encode("date,amount\n2024-03-01,1\n"), new Uint8Array()]) {
    assertEquals(
      (await refused(bytes, "malformed")).message,
      "not an Actual Budget export: not a zip",
    )
  }
})

Deno.test("a zip without db.sqlite is refused whole", async () => {
  const zip = zipOf([{ name: "metadata.json", data: new TextEncoder().encode("{}") }])
  const error = await refused(zip, "malformed")
  assertEquals(error.message, "not an Actual Budget export: no db.sqlite")
})

Deno.test("a db.sqlite that is not SQLite is refused whole", async () => {
  const zip = zipOf([{
    name: "db.sqlite",
    data: new TextEncoder().encode("SQLite format 2\0 and more"),
  }])
  assertEquals((await refused(zip, "malformed")).message, "db.sqlite is not a SQLite database")
})

Deno.test("a db.sqlite whose table page is broken is refused whole", async () => {
  const data = database(BUDGET)
  // Page 2 is the root of the first table, accounts.
  data.fill(0xff, PAGE, 2 * PAGE)
  const zip = zipOf([{ name: "db.sqlite", data }])
  assertEquals(
    (await refused(zip, "malformed")).message,
    "db.sqlite is not an Actual Budget database",
  )
})

Deno.test("a schema of up to 1,000 entries reads, and one more is refused before SQLite loads it", async () => {
  const entries = schemaEntries(SCHEMA)
  const views = (count: number) =>
    Array.from({ length: count }, (_, index) => `CREATE VIEW v${index} AS SELECT 1;`).join("")
  const atCap = await exportOf(BUDGET, 8, SCHEMA + views(MAX_SCHEMA_ENTRIES - entries))
  assertEquals((await parseActualBudget(atCap)).entries.length, 3)
  const overCap = exportOf(BUDGET, 8, SCHEMA + views(MAX_SCHEMA_ENTRIES - entries + 1))
  assertEquals(
    (await refused(overCap, "too-large")).message,
    "db.sqlite has more than 1000 tables, indexes, views and triggers",
  )
})

Deno.test("a schema whose SQL passes 1 MiB is refused before SQLite parses it", async () => {
  // The view's SQL is the size of its string literal; a real Actual schema is tens of KiB.
  const view = (bytes: number) => `CREATE VIEW big AS SELECT '${"x".repeat(bytes)}';`
  const small = await exportOf(BUDGET, 8, SCHEMA + view(100_000))
  assertEquals((await parseActualBudget(small)).entries.length, 3)
  const big = exportOf(BUDGET, 8, SCHEMA + view(MAX_SCHEMA_BYTES))
  assertEquals(
    (await refused(big, "too-large")).message,
    `db.sqlite's schema holds more than ${MAX_SCHEMA_BYTES} bytes of SQL`,
  )
})

Deno.test("a schema that spans interior pages reads like one on a single page", async () => {
  const data = interiorSchema()
  assertEquals(data[100], 0x05)
  assertEquals(
    await parseActualBudget(await zipOf([{ name: "db.sqlite", data }])),
    await parseActualBudget(await exportOf(BUDGET)),
  )
})

Deno.test("a database of 65,536-byte pages, whose header stores the size as 1, reads", async () => {
  const data = database(BUDGET, "PRAGMA page_size = 65536;" + SCHEMA)
  assertEquals(new DataView(data.buffer).getUint16(16), 1)
  assertEquals(
    await parseActualBudget(await zipOf([{ name: "db.sqlite", data }])),
    await parseActualBudget(await exportOf(BUDGET)),
  )
})

Deno.test("a db.sqlite cut short inside its header or its first page is refused", async () => {
  const magic = new TextEncoder().encode("SQLite format 3\0")
  const header = new Uint8Array(100)
  header.set(magic)
  new DataView(header.buffer).setUint16(16, 4096)
  for (
    const [data, reason] of [[magic, "its header is cut short"], [
      header,
      "its first page is cut short",
    ]] as const
  ) {
    assertEquals(
      (await refused(zipOf([{ name: "db.sqlite", data }]), "malformed")).message,
      `db.sqlite is not a valid SQLite database: ${reason}`,
    )
  }
})

Deno.test("a bad page or usable size, a schema page pointer that is 0, past the file or back to page 1, a bad page type, too many cells or a cell outside its page is refused", async () => {
  const data = interiorSchema()
  const view = new DataView(data.buffer)
  const pages = data.length / PAGE
  const rightChild = view.getUint32(108)
  const cases: [(file: DataView) => void, string][] = [
    [(file) => file.setUint32(108, 0), "schema page 0 is not in the file"],
    [(file) => file.setUint32(108, pages + 1), `schema page ${pages + 1} is not in the file`],
    [(file) => file.setUint32(108, 1), "schema page 1 is reached twice"],
    [
      (file) => file.setUint8((rightChild - 1) * PAGE, 0x02),
      `schema page ${rightChild} has type 2`,
    ],
    [(file) => file.setUint16(112, PAGE - 2), "a cell of schema page 1 is outside the page"],
    [(file) => file.setUint16(112, 0), "a cell of schema page 1 is outside the page"],
    [(file) => file.setUint16(103, 0xffff), "schema page 1 lists too many cells"],
    [(file) => file.setUint16(16, 1000), "page size 1000 is not a power of two"],
    [(file) => {
      file.setUint16(16, 512)
      file.setUint8(20, 40)
    }, "only 472 bytes of each page are usable"],
  ]
  for (const [patch, reason] of cases) {
    const broken = data.slice()
    patch(new DataView(broken.buffer))
    const error = await refused(zipOf([{ name: "db.sqlite", data: broken }]), "malformed")
    assertEquals(
      error.message.startsWith(`db.sqlite is not a valid SQLite database: ${reason}`),
      true,
      error.message,
    )
  }
})

Deno.test("a schema deeper than 20 pages is refused, and one 20 deep is walked", async () => {
  // Page n points to page n + 1; the last page is an empty leaf.
  const chain = (depth: number) =>
    schemaTree([...Array.from({ length: depth - 1 }, (_, index) => [index + 2]), 0])
  const deep = await refused(zipOf([{ name: "db.sqlite", data: chain(21) }]), "malformed")
  assertEquals(
    deep.message,
    "db.sqlite is not a valid SQLite database: the schema is more than 20 pages deep",
  )
  const walked = await refused(zipOf([{ name: "db.sqlite", data: chain(20) }]), "malformed")
  assertEquals(walked.message, "db.sqlite is not an Actual Budget database")
})

Deno.test("a schema spread over more than 2,000 pages is refused, even when they hold no entries", async () => {
  // Page 1 points to 29 interior pages, each to 70 empty leaves.
  const interior = Array.from(
    { length: 29 },
    (_, index) => Array.from({ length: 70 }, (_, leaf) => 31 + 70 * index + leaf),
  )
  const data = schemaTree([
    Array.from({ length: 29 }, (_, index) => index + 2),
    ...interior,
    ...Array.from({ length: 29 * 70 }, () => 0),
  ])
  assertEquals(
    (await refused(zipOf([{ name: "db.sqlite", data }]), "too-large")).message,
    `db.sqlite's schema spans more than ${MAX_SCHEMA_PAGES} pages`,
  )
})

Deno.test("a SQLite database without Actual's tables is refused whole", async () => {
  const zip = exportOf("", 8, "CREATE TABLE notes (id TEXT);")
  assertEquals(
    (await refused(zip, "malformed")).message,
    "not an Actual Budget database: no accounts table",
  )
})

Deno.test("a table that is a view, a virtual table or computes a column is refused before it is read", async () => {
  for (
    const object of [
      "CREATE VIEW payee_mapping AS SELECT id, id AS targetId FROM payees;",
      "CREATE VIRTUAL TABLE payee_mapping USING fts3 (id, targetId);",
    ]
  ) {
    const schema = SCHEMA.replace(
      "CREATE TABLE payee_mapping (id TEXT PRIMARY KEY, targetId TEXT);",
      object,
    )
    assertEquals(
      (await refused(exportOf("", 8, schema), "unsupported", { currency: "EUR" })).message,
      "payee_mapping is not a plain table",
    )
  }
  const generated = SCHEMA.replace(
    "CREATE TABLE payee_mapping (id TEXT PRIMARY KEY, targetId TEXT);",
    "CREATE TABLE payee_mapping (id TEXT PRIMARY KEY, targetId TEXT AS (zeroblob(1000)));",
  )
  assertEquals(
    (await refused(exportOf("", 8, generated), "unsupported")).message,
    "payee_mapping has a generated column",
  )
})

Deno.test("a table defined twice, in any letter case, is refused, so a view cannot hide behind a table", async () => {
  for (const view of ["payee_mapping", "PAYEE_MAPPING"]) {
    // SQLite loads the view first and skips the table, which only exists "IF NOT EXISTS".
    const schema = SCHEMA.replace(
      "CREATE TABLE payee_mapping (id TEXT PRIMARY KEY, targetId TEXT);",
      `CREATE VIEW ${view} AS SELECT id, 'view' AS targetId FROM payees;
      CREATE TABLE decoy (id TEXT, targetId TEXT);
      PRAGMA writable_schema = ON;
      UPDATE sqlite_master SET name = 'payee_mapping', tbl_name = 'payee_mapping',
        sql = 'CREATE TABLE IF NOT EXISTS payee_mapping (id TEXT, targetId TEXT)'
        WHERE name = 'decoy';`,
    )
    const db = new SQL.Database(database(`INSERT INTO payees (id) VALUES ('p');`, schema))
    try {
      const types = db.exec("SELECT type FROM sqlite_master WHERE lower(name) = 'payee_mapping'")
      assertEquals(types[0].values, [["view"], ["table"]])
      assertEquals(db.exec("SELECT targetId FROM payee_mapping")[0].values, [["view"]])
    } finally {
      db.close()
    }
    const error = await refused(exportOf("", 8, schema), "malformed", { currency: "EUR" })
    assertEquals(error.message, "not an Actual Budget database: payee_mapping is defined twice")
  }
})

Deno.test("a database whose tables lack a column Actual has is refused whole", async () => {
  const schema = SCHEMA.replace("closed INTEGER DEFAULT 0, sort_order REAL,", "")
  assertEquals(
    (await refused(exportOf("", 8, schema), "malformed", { currency: "EUR" })).message,
    "db.sqlite is not an Actual Budget database",
  )
})

Deno.test("a zip over maxBytes is refused whole", async () => {
  const zip = await exportOf(BUDGET)
  await refused(zip, "too-large", { maxBytes: zip.length - 1 })
  assertEquals((await parseActualBudget(zip, { maxBytes: zip.length })).entries.length, 3)
})

Deno.test("a db.sqlite that declares more than maxDatabaseBytes is refused before it inflates", async () => {
  const data = database(BUDGET)
  const zip = await zipOf([{ name: "db.sqlite", data }])
  await refused(zip, "too-large", { maxDatabaseBytes: data.length - 1 })
  assertEquals((await parseActualBudget(zip, { maxDatabaseBytes: data.length })).entries.length, 3)
})

Deno.test("a db.sqlite that inflates past its declared size stops at that size", async () => {
  // 64 MiB of zeros deflate to about 64 KiB; the records claim 1 KiB.
  const zip = await zipOf([{
    name: "db.sqlite",
    data: new Uint8Array(64 << 20),
    declaredSize: 1024,
  }])
  const error = await refused(zip, "too-large", { maxDatabaseBytes: 2048 })
  assertEquals(
    error.message,
    `zip entry "db.sqlite" inflates past its declared 1024 bytes`,
  )
})

Deno.test("more live transactions than maxRows are refused whole, and deleted ones do not count", async () => {
  const zip = await exportOf(BUDGET)
  // Six live transactions, the split's parent among them, and one deleted.
  await refused(zip, "too-large", { maxRows: 5 })
  assertEquals((await parseActualBudget(zip, { maxRows: 6 })).entries.length, 3)
})

Deno.test("each lookup table with more rows than maxRows is refused whole, deleted rows included", async () => {
  // The budget's largest table is transactions, with six live rows, so maxRows 6 reads it.
  const tables = {
    accounts: true,
    payees: true,
    payee_mapping: false,
    categories: true,
    category_groups: true,
    category_mapping: false,
  }
  for (const [table, hasTombstone] of Object.entries(tables)) {
    const columns = hasTombstone ? "id, tombstone" : "id"
    const values = hasTombstone ? "'extra' || i, 1" : "'extra' || i"
    const zip = await exportOf(
      BUDGET + `INSERT INTO ${table} (${columns})
        WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 7)
        SELECT ${values} FROM n;`,
    )
    const error = await refused(zip, "too-large", { maxRows: 6 })
    assertEquals(error.message, `${table} holds more than 6 rows`)
  }
})

Deno.test("a table whose index lists none of its rows is still refused over maxRows", async () => {
  // payee_mapping's 5 rows and 2 more make 7.
  const sql = BUDGET + "INSERT INTO payee_mapping VALUES ('x1', NULL), ('x2', NULL);" + LYING_INDEX
  const db = new SQL.Database(database(sql))
  try {
    assertEquals(db.exec("SELECT COUNT(*) FROM payee_mapping")[0].values, [[0]])
  } finally {
    db.close()
  }
  const error = await refused(exportOf(sql), "too-large", { maxRows: 6 })
  assertEquals(error.message, "payee_mapping holds more than 6 rows")
})

Deno.test("a table is read only one row past maxRows, so a broken row after that is never reached", async () => {
  // payee_mapping's 5 rows, x1 and x2 make 7, one past maxRows 6; the broken row is the 8th.
  const file = breakRecords(
    database(
      BUDGET + "INSERT INTO payee_mapping VALUES ('x1', NULL), ('x2', NULL), ('broken', NULL);",
    ),
    "broken",
  )
  const db = new SQL.Database(file)
  try {
    assertThrows(() => db.exec("SELECT id, targetId FROM payee_mapping"), Error, "malformed")
  } finally {
    db.close()
  }
  const zip = zipOf([{ name: "db.sqlite", data: file }])
  const error = await refused(zip, "too-large", { maxRows: 6 })
  assertEquals(error.message, "payee_mapping holds more than 6 rows")
})

Deno.test("a maxRows that is not a positive whole number throws a RangeError, and the largest safe one reads", async () => {
  const zip = await exportOf(BUDGET)
  for (const maxRows of [0, -1, 6.5, NaN, Infinity]) {
    await assertRejects(() => parseActualBudget(zip, { maxRows }), RangeError)
  }
  const history = await parseActualBudget(zip, { maxRows: Number.MAX_SAFE_INTEGER })
  assertEquals(history.entries.length, 3)
})

Deno.test("a transaction without an amount reads as 0, as Actual reads it", async () => {
  const history = await parseActualBudget(
    await exportOf(BUDGET + "UPDATE transactions SET amount = NULL WHERE id = 't1';"),
  )
  assertEquals(history.rowErrors, [])
  assertEquals(history.entries.find((entry) => entry.sourceId === "t1")?.amount, 0)
})

/**
 * A SQLite database of 65,536-byte pages with `sql`, where the leaf cell in `transactions` holding
 * `marker` is pointed to `extra` more times in the page's cell pointer array.
 */
function aliasedTransactionsDb(sql: string, marker: string, extra: number): Uint8Array {
  const db = new SQL.Database()
  let file: Uint8Array
  let rootPage: number
  try {
    db.run("PRAGMA page_size = 65536;" + SCHEMA + sql)
    rootPage = Number(
      db.exec("SELECT rootpage FROM sqlite_master WHERE name = 'transactions'")[0].values[0][0],
    )
    file = db.export()
  } finally {
    db.close()
  }
  const view = new DataView(file.buffer)
  const rawPageSize = view.getUint16(16)
  const pageSize = rawPageSize === 1 ? 65536 : rawPageSize
  const pageStart = (rootPage - 1) * pageSize
  if (file[pageStart] !== 0x0d) throw new Error(`transactions root page ${rootPage} is not a leaf`)
  const cellCount = view.getUint16(pageStart + 3)
  const rawContentStart = view.getUint16(pageStart + 5)
  const contentStart = rawContentStart === 0 ? pageSize : rawContentStart
  const needle = new TextEncoder().encode(marker)
  let targetPtr = -1
  for (let i = 0; i < cellCount; i++) {
    const ptr = view.getUint16(pageStart + 8 + 2 * i)
    const slice = file.subarray(pageStart + ptr, pageStart + Math.min(pageSize, ptr + 256))
    for (let j = 0; j + needle.length <= slice.length; j++) {
      if (needle.every((byte, k) => slice[j + k] === byte)) {
        targetPtr = ptr
        break
      }
    }
    if (targetPtr !== -1) break
  }
  if (targetPtr === -1) throw new Error(`no cell holds ${marker}`)
  const totalCells = cellCount + extra
  if (8 + 2 * totalCells > contentStart) {
    throw new Error(`not enough space on leaf page for ${totalCells} cells`)
  }
  view.setUint16(pageStart + 3, totalCells)
  for (let i = 0; i < extra; i++) {
    view.setUint16(pageStart + 8 + 2 * (cellCount + i), targetPtr)
  }
  return file
}

/** Current JS heap usage in bytes across Deno, Node and Bun. */
function heapUsed(): number {
  const runtime = globalThis as {
    Deno?: { memoryUsage(): { heapUsed: number } }
    process?: { memoryUsage(): { heapUsed: number } }
  }
  return runtime.Deno?.memoryUsage().heapUsed ?? runtime.process?.memoryUsage().heapUsed ?? 0
}

Deno.test("many rows sharing a 500k-char note become row errors without copying", async () => {
  const file = aliasedTransactionsDb(
    BUDGET + `UPDATE transactions SET notes = '${"n".repeat(500_000)}' WHERE id = 't1';`,
    "nnnnnnnn",
    199,
  )
  const zip = await zipOf([{ name: "db.sqlite", data: file }])
  const before = heapUsed()
  const history = await parseActualBudget(zip)
  const heapDelta = heapUsed() - before
  const noteErrors = history.rowErrors.filter(
    (error) => error.reason === "a name or note is over 10000 characters",
  )
  assertEquals(noteErrors.length, 200)
  assertEquals(
    heapDelta < 25 * 1024 * 1024,
    true,
    `heapUsed grew by ${Math.round(heapDelta / 1024 / 1024)} MiB`,
  )
})

Deno.test("many rows sharing a 10k-char note past MAX_TOTAL_TEXT are refused", async () => {
  const file = aliasedTransactionsDb(
    BUDGET + `UPDATE transactions SET notes = '${"m".repeat(10_000)}' WHERE id = 't1';`,
    "mmmmmmmm",
    3_400,
  )
  const zip = await zipOf([{ name: "db.sqlite", data: file }])
  const error = await refused(zip, "too-large")
  assertEquals(error.message, `budget text is over ${32 * 1024 * 1024} characters`)
})

Deno.test("an overlong non-name/note cell is refused", async () => {
  const longId = "a".repeat(10_001)
  const zip = exportOf(BUDGET + `UPDATE accounts SET id = '${longId}' WHERE id = 'a1';`)
  const error = await refused(zip, "too-large")
  assertEquals(error.message, "accounts holds a cell over 10000 characters")
})

Deno.test("an overlong or blob currency preference is ignored", async () => {
  for (
    const valueSql of [
      `'${"U".repeat(100_000)}'`,
      `X'${"55".repeat(100_000)}'`,
    ]
  ) {
    const zip = await exportOf(
      BUDGET.replace("'EUR'", valueSql),
    )
    await refused(zip, "unsupported")
    const history = await parseActualBudget(zip, { currency: "USD" })
    assertEquals(history.entries[0].currency, "USD")
  }
})

Deno.test("huge blobs in notes, name, amount, date and tombstone read as empty/null", async () => {
  const bigBlob = `zeroblob(100000)`
  const history = await parseActualBudget(
    await exportOf(
      BUDGET + `
      UPDATE accounts SET name = ${bigBlob}, tombstone = ${bigBlob} WHERE id = 'a2';
      UPDATE transactions SET notes = ${bigBlob} WHERE id = 't2/1';
      UPDATE transactions SET amount = ${bigBlob} WHERE id = 't1';
      UPDATE transactions SET date = ${bigBlob} WHERE id = 't2/2';
    `,
    ),
  )
  assertEquals(history.accounts.map(({ name }) => name), ["Checking", ""])
  assertEquals(history.entries.find(({ sourceId }) => sourceId === "t2/1")?.notes, undefined)
  assertEquals(history.rowErrors, [
    { line: 1, reason: `amount "" is not a whole number of hundredths` },
    { line: 6, reason: `date "" is not YYYYMMDD` },
  ])
})

Deno.test("overlong text in amount and date produces the truncated row error", async () => {
  const longAmount = "a".repeat(200)
  const longDate = "b".repeat(200)
  const history = await parseActualBudget(
    await exportOf(
      BUDGET + `
      UPDATE transactions SET amount = '${longAmount}' WHERE id = 't1';
      UPDATE transactions SET date = '${longDate}' WHERE id = 't2/2';
    `,
    ),
  )
  assertEquals(history.rowErrors, [
    { line: 1, reason: `amount "${"a".repeat(40)}…" is not a whole number of hundredths` },
    { line: 6, reason: `date "${"b".repeat(40)}…" is not YYYYMMDD` },
  ])
})

Deno.test("multi-byte UTF-8 notes respect the 10,000 UTF-16 code-unit boundary", async () => {
  const bmp = "あ".repeat(10_000)
  const emojiOk = "😀".repeat(5_000)
  const emojiOver = "😀".repeat(5_001)
  const history = await parseActualBudget(
    await exportOf(
      BUDGET + `
      UPDATE transactions SET notes = '${bmp}' WHERE id = 't1';
      UPDATE transactions SET notes = '${emojiOk}' WHERE id = 't2/1';
      UPDATE transactions SET notes = '${emojiOver}' WHERE id = 't2/2';
    `,
    ),
  )
  assertEquals(history.entries.find(({ sourceId }) => sourceId === "t1")?.notes?.length, 10_000)
  assertEquals(history.entries.find(({ sourceId }) => sourceId === "t2/1")?.notes?.length, 10_000)
  assertEquals(history.rowErrors, [
    { line: 4, reason: "a name or note is over 10000 characters" },
  ])
})

Deno.test("two accounts of one name differ in entries and transfers", async () => {
  const history = await parseActualBudget(
    await exportOf(
      BUDGET + `
      INSERT INTO accounts (id, name, offbudget, sort_order, tombstone) VALUES
        ('a4', 'Savings', 0, 2, 0);
      INSERT INTO payees (id, name, transfer_acct, tombstone) VALUES
        ('pt4', '', 'a4', 0);
      INSERT INTO payee_mapping VALUES ('pt4', 'pt4');
      INSERT INTO transactions
        (id, isParent, isChild, acct, category, amount, description, notes, date, parent_id,
         transferred_id, tombstone) VALUES
        ('t10', 0, 0, 'a2', 'c1', -1000, 'p1', NULL, 20240305, NULL, NULL, 0),
        ('t11', 0, 0, 'a4', 'c1', -2000, 'p1', NULL, 20240306, NULL, NULL, 0),
        ('t12', 0, 0, 'a2', NULL, -5000, 'pt4', NULL, 20240307, NULL, 't13', 0),
        ('t13', 0, 0, 'a4', NULL, 5000, 'pt1', NULL, 20240307, NULL, 't12', 0),
        ('t14', 0, 0, 'a4', NULL, -3000, 'pt1', NULL, 20240308, NULL, 't15', 0),
        ('t15', 0, 0, 'a2', NULL, 3000, 'pt4', NULL, 20240308, NULL, 't14', 0),
        ('t16', 0, 0, 'a1', NULL, -4000, 'pt4', NULL, 20240309, NULL, NULL, 0);
    `,
    ),
  )
  assertEquals(history.rowErrors, [])
  assertEquals(
    history.accounts.map(({ name }) => name),
    ["Checking", "Savings", "Savings (2)"],
  )
  const entry = (id: string) => history.entries.find(({ sourceId }) => sourceId === id)
  assertEquals(entry("t10")?.account, "Savings")
  assertEquals(entry("t11")?.account, "Savings (2)")
  assertEquals(
    [entry("t16")?.account, entry("t16")?.payee, entry("t16")?.description],
    ["Checking", "Savings (2)", "Savings (2)"],
  )
  assertEquals(
    history.transfers.filter(({ sourceId }) => sourceId === "t12" || sourceId === "t14").map(
      ({ sourceId, from, to, amount }) => ({ sourceId, from, to, amount }),
    ),
    [
      { sourceId: "t12", from: "Savings", to: "Savings (2)", amount: 5000 },
      { sourceId: "t14", from: "Savings (2)", to: "Savings", amount: 3000 },
    ],
  )
})

Deno.test("three live accounts of one name get sequential suffixes", async () => {
  const history = await parseActualBudget(
    await exportOf(
      BUDGET + `
      INSERT INTO accounts (id, name, sort_order, tombstone) VALUES
        ('a4', 'Savings', 2, 0),
        ('a5', 'Savings', 2, 0);
    `,
    ),
  )
  assertEquals(
    history.accounts.map(({ name }) => name),
    ["Checking", "Savings", "Savings (2)", "Savings (3)"],
  )
})

Deno.test("duplicate suffix skips a literal suffixed name sorted before or after", async () => {
  for (const order of [0.5, 9]) {
    const history = await parseActualBudget(
      await exportOf(
        BUDGET + `
        INSERT INTO accounts (id, name, sort_order, tombstone) VALUES
          ('a4', 'Savings', 2, 0),
          ('a5', 'Savings (2)', ${order}, 0);
        INSERT INTO transactions (id, acct, amount, description, date) VALUES
          ('t10', 'a4', -100, 'p1', 20240305),
          ('t11', 'a5', -200, 'p1', 20240306);
      `,
      ),
    )
    const expected = order < 2
      ? ["Savings (2)", "Checking", "Savings", "Savings (3)"]
      : ["Checking", "Savings", "Savings (3)", "Savings (2)"]
    assertEquals(history.accounts.map(({ name }) => name), expected)
    assertEquals(history.entries.find(({ sourceId }) => sourceId === "t10")?.account, "Savings (3)")
    assertEquals(history.entries.find(({ sourceId }) => sourceId === "t11")?.account, "Savings (2)")
  }
})

Deno.test("deleted accounts do not rename live accounts or reserve suffixes", async () => {
  const history = await parseActualBudget(
    await exportOf(
      BUDGET + `
      INSERT INTO accounts (id, name, sort_order, tombstone) VALUES
        ('a0', 'Checking', 0, 1),
        ('a4', 'Savings', 2, 0),
        ('a5', 'Savings (2)', 3, 1);
    `,
    ),
  )
  assertEquals(
    history.accounts.map(({ name }) => name),
    ["Checking", "Savings", "Savings (2)"],
  )
})

Deno.test("empty account names disambiguate with (2) and skip an existing (2)", async () => {
  const history = await parseActualBudget(
    await exportOf(
      BUDGET + `
      INSERT INTO accounts (id, name, sort_order, tombstone) VALUES
        ('a4', '', 4, 0),
        ('a5', NULL, 5, 0),
        ('a6', '(2)', 6, 0);
    `,
    ),
  )
  assertEquals(
    history.accounts.map(({ name }) => name),
    ["Checking", "Savings", "", "(3)", "(2)"],
  )
})

Deno.test("duplicate names at MAX_TEXT keep valid rows and overlong ones fail", async () => {
  const atCap = "s".repeat(10_000)
  const overCap = "o".repeat(10_001)
  const history = await parseActualBudget(
    await exportOf(
      BUDGET + `
      INSERT INTO accounts (id, name, sort_order, tombstone) VALUES
        ('a4', '${atCap}', 4, 0),
        ('a5', '${atCap}', 5, 0),
        ('a6', '${overCap}', 6, 0),
        ('a7', '${overCap}', 7, 0);
      INSERT INTO transactions (id, acct, amount, description, date) VALUES
        ('t10', 'a4', -100, 'p1', 20240305),
        ('t11', 'a5', -200, 'p1', 20240306),
        ('t12', 'a6', -300, 'p1', 20240307),
        ('t13', 'a7', -400, 'p1', 20240308);
    `,
    ),
  )
  assertEquals(
    history.accounts.map(({ name }) => name),
    ["Checking", "Savings", atCap, `${atCap} (2)`],
  )
  assertEquals(history.entries.find(({ sourceId }) => sourceId === "t10")?.account, atCap)
  assertEquals(history.entries.find(({ sourceId }) => sourceId === "t11")?.account, `${atCap} (2)`)
  assertEquals(
    history.rowErrors,
    [
      { line: 9, reason: "a name or note is over 10000 characters" },
      { line: 10, reason: "a name or note is over 10000 characters" },
    ],
  )
})

Deno.test("two thousand accounts of one name parse sequentially in linear time", async () => {
  const count = 2000
  const history = await parseActualBudget(
    await exportOf(
      BUDGET + `
      INSERT INTO accounts (id, name, sort_order, tombstone)
        WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${count - 1})
        SELECT printf('dup%04d', i), 'Savings', 10 + i, 0 FROM n;
    `,
    ),
  )
  assertEquals(history.accounts.length, 1 + count)
  assertEquals(history.accounts[1].name, "Savings")
  assertEquals(history.accounts[2].name, "Savings (2)")
  assertEquals(history.accounts[count].name, `Savings (${count})`)
})

Deno.test("the main entry imports no sql.js and no Actual Budget reader, and app-exports loads sql.js only when called", async () => {
  const seen = new Set<string>()
  const visit = async (url: URL) => {
    if (seen.has(url.href)) return
    seen.add(url.href)
    const source = await Deno.readTextFile(url)
    // Static imports and re-exports, with or without names; a dynamic `import()` is not one.
    const statements = /^(?:import|export)\b[^"]*?\bfrom "([^"]+)"|^import "([^"]+)"/gm
    for (const [, named, bare] of source.matchAll(statements)) {
      const specifier = named ?? bare
      if (specifier.startsWith(".")) await visit(new URL(specifier, url))
      else seen.add(specifier)
    }
  }
  await visit(new URL("./mod.ts", import.meta.url))
  assertEquals([...seen].filter((name) => /sql\.js|actual-budget|zip\.ts/.test(name)), [])
  seen.clear()
  await visit(new URL("./app-exports.ts", import.meta.url))
  assertEquals(seen.has(new URL("./actual-budget.ts", import.meta.url).href), true)
  assertEquals([...seen].filter((name) => name.startsWith("sql.js")), [])
})

Deno.test("starting_balance_flag marks opening balances and keeps transfers", async () => {
  const history = await parseActualBudget(
    await exportOf(
      BUDGET + `
      INSERT INTO transactions
        (id, isParent, isChild, acct, category, amount, description, notes, date,
         starting_balance_flag, transferred_id, tombstone) VALUES
        ('sb-pos', 0, 0, 'a1', NULL, 25000, 'p1', NULL, 20240305, 1, NULL, 0),
        ('sb-neg', 0, 0, 'a2', NULL, -10000, 'p1', NULL, 20240306, 1, NULL, 0),
        ('sb-zero', 0, 0, 'a1', 'c1', -500, 'p1', NULL, 20240307, 0, NULL, 0),
        ('sb-null', 0, 0, 'a1', 'c1', -600, 'p1', NULL, 20240308, NULL, NULL, 0),
        ('sb-tr1', 0, 0, 'a1', NULL, -4000, 'pt1', NULL, 20240309, 1, 'sb-tr2', 0),
        ('sb-tr2', 0, 0, 'a2', NULL, 4000, 'pt2', NULL, 20240309, 1, 'sb-tr1', 0);
    `,
    ),
  )
  const byId = new Map(history.entries.map((entry) => [entry.sourceId, entry]))
  for (const id of ["sb-pos", "sb-neg"]) {
    const entry = byId.get(id)!
    assertEquals(entry.kind, "opening-balance")
  }
  assertEquals(byId.get("sb-pos")?.amount, 25000)
  assertEquals(byId.get("sb-neg")?.amount, -10000)
  for (const id of ["sb-zero", "sb-null", "t1"]) {
    const entry = byId.get(id)!
    assertEquals("kind" in entry, false)
  }
  assertEquals(byId.has("sb-tr1"), false)
  assertEquals(byId.has("sb-tr2"), false)
  const transfer = history.transfers.find((t) => t.sourceId === "sb-tr1")
  assertEquals(transfer?.from, "Checking")
  assertEquals(transfer?.to, "Savings")
  assertEquals(transfer?.amount, 4000)
})
