/**
 * The reader of Actual Budget's `Export data` zip: `db.sqlite`, the budget's SQLite database, read
 * with sql.js (SQLite compiled to WebAssembly), which loads only when an export is read. Its build
 * with the WebAssembly inlined is used, so nothing is read from disk or fetched, on a server or in
 * a browser. Written from the database's documented schema; no Actual Budget code is used.
 *
 * @module
 */

import { currencyDecimals, isCurrencyCode } from "@spy4x/platform/universal/money-core"
import type {
  HistoryAccount,
  HistoryCategory,
  HistoryEntry,
  HistoryItem,
  HistoryTransfer,
  ParsedHistory,
} from "./history.ts"
import {
  DEFAULT_MAX_ROWS,
  quote,
  readIsoDate,
  StatementError,
  type StatementLimits,
} from "./statement.ts"
import { checkSchemaSize } from "./sqlite-schema.ts"
import { isZip, listZipEntries, readZipEntry } from "./zip.ts"

/** Options of {@link parseActualBudget}. */
export interface ActualBudgetOptions extends StatementLimits {
  /** Most bytes the zip may have. Default {@link DEFAULT_MAX_ACTUAL_BYTES}, 32 MiB. */
  maxBytes?: number
  /** Most bytes `db.sqlite` may have once inflated. Default {@link DEFAULT_MAX_DATABASE_BYTES}. */
  maxDatabaseBytes?: number
  /**
   * The ISO 4217 code of every amount. Default: the budget's own currency setting
   * (`defaultCurrencyCode`); a budget without one is refused unless this is given.
   */
  currency?: string
}

/** The default `maxBytes` of an Actual Budget export: 32 MiB of zip. */
export const DEFAULT_MAX_ACTUAL_BYTES = 32 * 1024 * 1024

/** The default `maxDatabaseBytes`: 128 MiB, room for years of history and Actual's sync log. */
export const DEFAULT_MAX_DATABASE_BYTES = 128 * 1024 * 1024

/** The most characters a name or a note may have; a longer one makes its row a row error. */
const MAX_TEXT = 10_000

/** The most characters of text read across all tables of one export: 32 Mi UTF-16 code units. */
export const MAX_TOTAL_TEXT = 32 * 1024 * 1024

/** Shared placeholder returned when a name or note cell exceeds {@link MAX_TEXT} in SQL. */
const OVERLONG = "x".repeat(MAX_TEXT + 1)

/** What every SQLite 3 file starts with. */
const SQLITE_MAGIC = "SQLite format 3\0"

/**
 * SQL expression capping a text column at {@link MAX_TEXT} characters: blobs become `NULL` and
 * overlong text becomes `X''` so SQLite does not allocate or copy the full value into JS.
 */
const boundedText = (column: string) =>
  `CASE WHEN typeof(${column}) = 'blob' THEN NULL ` +
  `WHEN typeof(${column}) = 'text' AND (octet_length(${column}) > ${MAX_TEXT * 3} ` +
  `OR length(${column}) > ${MAX_TEXT}) THEN X'' ELSE ${column} END`

/** SQL expression converting a flag column to 1 or 0 without copying blobs or text. */
const flag = (column: string) =>
  `CASE WHEN typeof(${column}) IN ('integer', 'real') AND ${column} = 1 THEN 1 ELSE 0 END`

const BOUNDED_AMOUNT =
  "CASE WHEN typeof(amount) = 'null' THEN 0 WHEN typeof(amount) IN ('integer', 'real') " +
  "THEN amount WHEN typeof(amount) = 'blob' THEN '' ELSE substr(amount, 1, 41) END"

const BOUNDED_DATE = "CASE WHEN typeof(date) = 'blob' THEN '' WHEN typeof(date) = 'text' " +
  "AND octet_length(date) > 123 THEN substr(date, 1, 41) ELSE date END"

/**
 * The tables read, each by one fixed query that {@link readTable} ends with a `LIMIT`. A table that
 * is missing refuses the file.
 */
const QUERIES = {
  accounts: `SELECT ${boundedText("id")}, ${boundedText("name")}, ${flag("tombstone")}, ` +
    `${boundedText("sort_order")} FROM accounts`,
  payees: `SELECT ${boundedText("id")}, ${boundedText("name")}, ${boundedText("transfer_acct")}, ` +
    `${flag("tombstone")} FROM payees`,
  payee_mapping: `SELECT ${boundedText("id")}, ${boundedText("targetId")} FROM payee_mapping`,
  categories: `SELECT ${boundedText("id")}, ${boundedText("name")}, ${boundedText("cat_group")}, ` +
    `${flag("tombstone")}, ${boundedText("sort_order")} FROM categories`,
  category_groups: `SELECT ${boundedText("id")}, ${boundedText("name")}, ${flag("tombstone")} ` +
    `FROM category_groups`,
  category_mapping: `SELECT ${boundedText("id")}, ${boundedText("transferId")} ` +
    `FROM category_mapping`,
  transactions: `SELECT ${boundedText("id")}, ${flag("isParent")}, ${flag("isChild")}, ` +
    `${boundedText("acct")}, ${boundedText("category")}, ${BOUNDED_AMOUNT}, ` +
    `${boundedText("description")}, ${boundedText("notes")}, ${BOUNDED_DATE}, ` +
    `${boundedText("parent_id")}, ${boundedText("transferred_id")}, ` +
    `${flag("starting_balance_flag")} FROM transactions ` +
    `WHERE typeof(tombstone) = 'null' ` +
    `OR (typeof(tombstone) IN ('integer', 'real') AND tombstone = 0)`,
} as const

/** Column index holding a name or note in tables that turn overlong ones into row errors. */
const NAME_OR_NOTE_COLUMN: Partial<Record<keyof typeof QUERIES, number>> = {
  accounts: 1,
  payees: 1,
  categories: 1,
  category_groups: 1,
  transactions: 7,
}

/**
 * The columns, by place in its query, that {@link readTable} sorts a table's rows by, as Actual
 * lists them: by `sort_order`, or by `date`, then by `id`. The sort runs in JS on the rows read,
 * since an `ORDER BY` makes SQLite look at every row of the table to find the first ones.
 */
const ORDER: { [table in keyof typeof QUERIES]?: number[] } = {
  accounts: [3, 0],
  categories: [4, 0],
  transactions: [8, 0],
}

/** Each table's columns, by a fixed query, to find a generated column, which runs code on read. */
const COLUMN_QUERIES = {
  accounts: "SELECT hidden FROM pragma_table_xinfo('accounts')",
  payees: "SELECT hidden FROM pragma_table_xinfo('payees')",
  payee_mapping: "SELECT hidden FROM pragma_table_xinfo('payee_mapping')",
  categories: "SELECT hidden FROM pragma_table_xinfo('categories')",
  category_groups: "SELECT hidden FROM pragma_table_xinfo('category_groups')",
  category_mapping: "SELECT hidden FROM pragma_table_xinfo('category_mapping')",
  transactions: "SELECT hidden FROM pragma_table_xinfo('transactions')",
  preferences: "SELECT hidden FROM pragma_table_xinfo('preferences')",
} as const

const CURRENCY_QUERY =
  "SELECT CASE WHEN typeof(value) = 'text' AND octet_length(value) <= 16 THEN value END " +
  "FROM preferences WHERE id = 'defaultCurrencyCode' LIMIT 1"
/**
 * The SQL that SQLite builds each table read from. It matches names in any letter case, and the
 * `LIMIT` stops one row past one per table: any more means a name is defined twice.
 */
const SCHEMA_QUERY = "SELECT lower(name), sql FROM sqlite_master WHERE lower(name) IN (" +
  Object.keys(COLUMN_QUERIES).map((table) => `'${table}'`).join(", ") +
  `) LIMIT ${Object.keys(COLUMN_QUERIES).length + 1}`

/** One SQLite value as sql.js returns it. */
type SqlValue = number | string | Uint8Array | null

/** One prepared SQLite statement as sql.js exposes it. */
interface SqlStatement {
  step(): boolean
  get(): SqlValue[]
  free(): boolean
}

/** The part of sql.js this reader uses. */
interface SqlDatabase {
  exec(sql: string): { columns: string[]; values: SqlValue[][] }[]
  prepare(sql: string): SqlStatement
  close(): void
}

/** sql.js, loaded on the first export read and kept for the next. */
let sqlJs: Promise<{ Database: new (data: Uint8Array) => SqlDatabase }> | undefined

/** sql.js's module, loaded once. */
function loadSqlJs() {
  sqlJs ??= import("sql.js/dist/sql-wasm-inline.js").then(({ default: init }) => init())
  return sqlJs
}

/**
 * Read Actual Budget's `Export data` zip. Every account is an asset account, since Actual marks no
 * debt; closed and off-budget accounts are listed too. Repeated live account names get a ` (2)`
 * suffix (or `(2)` when empty), skipping any name already taken, so entries and transfers tell
 * them apart. Every category is listed, with its group.
 * Each transaction becomes an entry on its account, its payee as both `payee` and `description`;
 * rows with `starting_balance_flag = 1` carry `kind: "opening-balance"`;
 * the parent of a split is left out and its parts are entries sharing `groupId`, the parent's id.
 * The two sides of a transfer become one transfer, from the account the money left. A transfer
 * whose other side is gone is an entry, so its account still adds up. Merged payees and categories
 * read as the one they were merged into; deleted rows are skipped. Tags stay inside `notes`, as
 * Actual keeps them.
 *
 * Actual stores every amount in hundredths. They become `currency`'s minor units: multiplied for a
 * currency with three decimals, divided for one with none, and a row error when that leaves a
 * fraction (¥1,500.50). `line` is the 1-based place of the transaction among the live ones, by
 * date and then id; `sourceId` is Actual's id.
 *
 * `maxRows` caps every table read, not only the live transactions: accounts, payees, categories,
 * category groups and the two merge tables may each hold at most that many rows, deleted ones
 * included (default 100,000; a real budget has a few thousand payees at most). Each table is read
 * with a `LIMIT` one past `maxRows`, so no read loads more rows than that, whatever the file's
 * indexes claim.
 *
 * Throws a {@link StatementError}: `"too-large"` over `maxBytes` or `maxDatabaseBytes`, checked
 * before the database opens, over 1,000 tables, indexes, views and triggers, counted in the
 * file's bytes before SQLite loads them, over `maxRows` in any table, found when its read returns
 * one row past the limit, when an ID or sort order exceeds 10,000 characters, or when total text
 * across all tables exceeds {@link MAX_TOTAL_TEXT} characters; `"malformed"` when the file is not
 * a zip, holds no `db.sqlite`, or that is not SQLite or has broken schema pages, or lacks one of
 * Actual's tables or defines one twice; `"unsupported"` for a zip it does not read (encrypted,
 * zip64), a table that is a view or a virtual table or computes a column, or a budget without a
 * currency when `currency` is not given. A `currency` that is not an ISO 4217 code, or a `maxRows`
 * that is not a positive whole number, throws a `RangeError`.
 */
export async function parseActualBudget(
  zip: Uint8Array,
  options: ActualBudgetOptions = {},
): Promise<ParsedHistory> {
  if (options.currency !== undefined && !isCurrencyCode(options.currency)) {
    throw new RangeError(`currency ${quote(options.currency)} is not an ISO 4217 code`)
  }
  // It is written into each query's LIMIT.
  const maxRows = options.maxRows ?? DEFAULT_MAX_ROWS
  if (!Number.isSafeInteger(maxRows) || maxRows < 1) {
    throw new RangeError(`maxRows ${maxRows} is not a positive whole number`)
  }
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_ACTUAL_BYTES
  if (zip.length > maxBytes) {
    throw new StatementError("too-large", `file is over ${maxBytes} bytes`)
  }
  if (!isZip(zip)) throw new StatementError("malformed", "not an Actual Budget export: not a zip")
  const entry = listZipEntries(zip).find((entry) => entry.name === `db.sqlite`)
  if (!entry) throw new StatementError("malformed", "not an Actual Budget export: no db.sqlite")
  const file = await readZipEntry(
    zip,
    entry,
    options.maxDatabaseBytes ?? DEFAULT_MAX_DATABASE_BYTES,
  )
  if (new TextDecoder().decode(file.subarray(0, SQLITE_MAGIC.length)) !== SQLITE_MAGIC) {
    throw new StatementError("malformed", "db.sqlite is not a SQLite database")
  }
  // SQLite loads the whole schema on open, before any check below can run.
  checkSchemaSize(file)

  const { Database } = await loadSqlJs()
  let db: SqlDatabase | undefined
  try {
    db = new Database(file)
    return readBudget(db, options.currency, maxRows)
  } catch (error) {
    if (error instanceof StatementError) throw error
    throw new StatementError("malformed", "db.sqlite is not an Actual Budget database")
  } finally {
    db?.close()
  }
}

/** The rows of one fixed query. */
function rows(db: SqlDatabase, sql: string): SqlValue[][] {
  return db.exec(sql)[0]?.values ?? []
}

/**
 * The rows of `table`, read by its query in {@link QUERIES} with a `LIMIT` one past `maxRows`, then
 * sorted as {@link ORDER} says. A count would not do: SQLite counts through an index, and the file
 * brings its own, which may list none of the rows. Throws `"too-large"` when the read returns more
 * than `maxRows` rows, when an ID or sort order exceeds {@link MAX_TEXT} characters, or when
 * `textBudget` runs out.
 */
function readTable(
  db: SqlDatabase,
  table: keyof typeof QUERIES,
  maxRows: number,
  textBudget: { remaining: number },
): SqlValue[][] {
  const result: SqlValue[][] = []
  const nameOrNote = NAME_OR_NOTE_COLUMN[table]
  const stmt = db.prepare(`${QUERIES[table]} LIMIT ${maxRows + 1}`)
  try {
    while (stmt.step()) {
      if (result.length >= maxRows) {
        throw new StatementError("too-large", `${table} holds more than ${maxRows} rows`)
      }
      const row = stmt.get()
      for (let col = 0; col < row.length; col++) {
        const value = row[col]
        if (value instanceof Uint8Array) {
          if (col === nameOrNote) {
            row[col] = OVERLONG
          } else {
            throw new StatementError(
              "too-large",
              `${table} holds a cell over ${MAX_TEXT} characters`,
            )
          }
        } else if (typeof value === "string") {
          textBudget.remaining -= value.length
          if (textBudget.remaining < 0) {
            throw new StatementError(
              "too-large",
              `budget text is over ${MAX_TOTAL_TEXT} characters`,
            )
          }
        }
      }
      result.push(row)
    }
  } finally {
    stmt.free()
  }
  const keys = ORDER[table]
  if (keys) result.sort((a, b) => keys.reduce((order, key) => order || compare(a[key], b[key]), 0))
  return result
}

/**
 * SQLite's order of two values: null, then numbers, then text, then blobs, which keep their read
 * order. Text is compared by UTF-16 code unit, which differs from SQLite's UTF-8 bytes only past
 * U+FFFF; Actual's ids are ASCII.
 */
function compare(a: SqlValue, b: SqlValue): number {
  if (typeof a === "number" && typeof b === "number") return a < b ? -1 : a > b ? 1 : 0
  if (typeof a === "string" && typeof b === "string") return a < b ? -1 : a > b ? 1 : 0
  const rank = (value: SqlValue) =>
    value === null ? 0 : typeof value === "number" ? 1 : typeof value === "string" ? 2 : 3
  return rank(a) - rank(b)
}

/** A cell as text: `""` for null, a number written out, and a blob as nothing. */
function text(value: SqlValue): string {
  return typeof value === "string" ? value : typeof value === "number" ? String(value) : ""
}

/** The history in an open Actual Budget database. */
function readBudget(
  db: SqlDatabase,
  currencyOption: string | undefined,
  maxRows: number,
): ParsedHistory {
  const hasPreferences = checkSchema(db)
  const fromFile = hasPreferences ? rows(db, CURRENCY_QUERY)[0]?.[0] : undefined
  const currency = currencyOption ?? (isCurrencyCode(fromFile) ? fromFile : undefined)
  if (!currency) {
    throw new StatementError(
      "unsupported",
      "the budget names no currency; pass the currency option",
    )
  }
  // Actual stores hundredths whatever the currency.
  const decimals = currencyDecimals(currency)

  const history: ParsedHistory = {
    accounts: [],
    categories: [],
    entries: [],
    transfers: [],
    rowErrors: [],
  }

  const textBudget = { remaining: MAX_TOTAL_TEXT }
  const read = (table: keyof typeof QUERIES) => readTable(db, table, maxRows, textBudget)
  const accounts = readAccounts(read("accounts"), currency, history)
  const lookups = readLookups(read, history)
  readTransactions(read("transactions"), accounts, lookups, currency, decimals, history)
  return history
}

/** Reserve literal names before assigning suffixes so later accounts keep their names. */
function readAccounts(accountRows: SqlValue[][], currency: string, history: ParsedHistory) {
  const reserved = new Set<string>()
  for (const [, name, tombstone] of accountRows) {
    if (tombstone === 1) continue
    const rawName = text(name)
    if (rawName.length <= MAX_TEXT) reserved.add(rawName)
  }
  const used = new Set<string>()
  const nextSuffix = new Map<string, number>()
  const disambiguatedName = (base: string, n: number) => (base ? `${base} (${n})` : `(${n})`)
  const accounts = new Map<string, string>()
  for (const [id, name, tombstone] of accountRows) {
    if (tombstone === 1) continue
    const rawName = text(name)
    if (rawName.length > MAX_TEXT) {
      accounts.set(text(id), OVERLONG)
      continue
    }
    let uniqueName = rawName
    if (used.has(rawName)) {
      let n = nextSuffix.get(rawName) ?? 2
      uniqueName = disambiguatedName(rawName, n)
      while (used.has(uniqueName) || reserved.has(uniqueName)) {
        n++
        uniqueName = disambiguatedName(rawName, n)
      }
      nextSuffix.set(rawName, n + 1)
    }
    used.add(uniqueName)
    accounts.set(text(id), uniqueName)
    const account: HistoryAccount = { name: uniqueName, kind: "asset", currency }
    history.accounts.push(account)
  }
  return accounts
}

/** Index live payees and categories alongside their merge targets. */
function readLookups(read: (table: keyof typeof QUERIES) => SqlValue[][], history: ParsedHistory) {
  const payeeTargets = new Map(
    read("payee_mapping").map(([id, to]) => [text(id), text(to)]),
  )
  const payees = new Map<string, { name: string; transferAccount: string }>()
  for (const [id, name, transferAccount, tombstone] of read("payees")) {
    if (tombstone !== 1) {
      payees.set(text(id), { name: text(name), transferAccount: text(transferAccount) })
    }
  }

  const groups = new Map<string, string>()
  for (const [id, name, tombstone] of read("category_groups")) {
    if (tombstone !== 1) groups.set(text(id), text(name))
  }
  const categoryTargets = new Map(
    read("category_mapping").map(([id, to]) => [text(id), text(to)]),
  )
  const categories = new Map<string, HistoryCategory>()
  for (const [id, name, group, tombstone] of read("categories")) {
    if (tombstone === 1) continue
    const category: HistoryCategory = { name: text(name) }
    const groupName = groups.get(text(group))
    if (groupName) category.group = groupName
    categories.set(text(id), category)
    if (category.name.length <= MAX_TEXT && (groupName ?? "").length <= MAX_TEXT) {
      history.categories.push(category)
    }
  }
  return { payeeTargets, payees, categoryTargets, categories }
}

/** Index both sides of splits and transfers before appending entries, transfers and row errors. */
function readTransactions(
  transactionRows: SqlValue[][],
  accounts: Map<string, string>,
  { payeeTargets, payees, categoryTargets, categories }: ReturnType<typeof readLookups>,
  currency: string,
  decimals: number,
  history: ParsedHistory,
) {
  const transactions = transactionRows.map((
    [
      id,
      isParent,
      isChild,
      account,
      category,
      amount,
      payee,
      notes,
      date,
      parent,
      transfer,
      startingBalance,
    ],
    index,
  ) => ({
    line: index + 1,
    id: text(id),
    isParent: isParent === 1,
    isChild: isChild === 1,
    account: text(account),
    category: text(category),
    amount,
    payee: text(payee),
    notes: text(notes),
    date: text(date),
    parent: text(parent),
    transfer: text(transfer),
    startingBalance: startingBalance === 1,
  }))
  const byId = new Map(transactions.map((row) => [row.id, row]))
  type Row = typeof transactions[number]

  /** `row`'s amount in minor units of `currency`, or why not. */
  const minorUnits = (row: Row): number | string => {
    if (typeof row.amount !== "number" || !Number.isSafeInteger(row.amount)) {
      return `amount ${quote(text(row.amount))} is not a whole number of hundredths`
    }
    if (decimals >= 2) {
      const scaled = row.amount * 10 ** (decimals - 2)
      return Number.isSafeInteger(scaled) ? scaled : `amount ${row.amount} is too large`
    }
    const divisor = 10 ** (2 - decimals)
    if (row.amount % divisor !== 0) {
      return `amount ${row.amount / 100} has a fraction ${currency} does not have`
    }
    return row.amount / divisor
  }

  for (const row of transactions) {
    if (row.isParent) continue
    if (row.isChild) {
      const parent = byId.get(row.parent)
      // Actual itself hides the parts of a deleted split.
      if (!parent?.isParent) continue
    }
    const fail = (reason: string) => history.rowErrors.push({ line: row.line, reason })
    const account = accounts.get(row.account)
    if (account === undefined) {
      fail(`account ${quote(row.account)} is not in the budget`)
      continue
    }
    const date = readIsoDate(row.date, true)
    if (!date || row.date.length !== 8) {
      fail(`date ${quote(row.date)} is not YYYYMMDD`)
      continue
    }
    const amount = minorUnits(row)
    if (typeof amount === "string") {
      fail(amount)
      continue
    }

    const category = categories.get(categoryTargets.get(row.category) ?? row.category)
    const payee = payees.get(payeeTargets.get(row.payee) ?? row.payee)
    const item: HistoryItem = { line: row.line, date, description: "", tags: [], sourceId: row.id }
    if (category) item.category = category.name
    if (row.notes) item.notes = row.notes
    if (row.isChild) item.groupId = row.parent

    const other = row.transfer ? byId.get(row.transfer) : undefined
    const otherAccount = other?.transfer === row.id ? accounts.get(other.account) : undefined
    // A transfer whose other side is gone is paid to the account its payee stands for.
    const payeeAccount = payee?.transferAccount ? accounts.get(payee.transferAccount) : undefined
    const payeeName = payeeAccount ?? payee?.name ?? ""
    const overlong = account === OVERLONG || otherAccount === OVERLONG ||
      (payeeAccount !== undefined ? payeeAccount === OVERLONG : payeeName.length > MAX_TEXT) ||
      row.notes.length > MAX_TEXT || (category?.name ?? "").length > MAX_TEXT ||
      (category?.group ?? "").length > MAX_TEXT
    if (overlong) {
      fail(`a name or note is over ${MAX_TEXT} characters`)
      continue
    }

    if (other && otherAccount !== undefined) {
      // One transfer, written from the side the money left; the other side is skipped.
      if (amount > 0 || amount === 0 && row.id > other.id) continue
      const transfer: HistoryTransfer = {
        ...item,
        from: account,
        to: otherAccount,
        amount: -amount || 0,
        currency,
      }
      history.transfers.push(transfer)
      continue
    }

    const entry: HistoryEntry = { ...item, account, amount, currency }
    if (payeeName) {
      entry.payee = payeeName
      entry.description = payeeName
    }
    if (row.startingBalance) entry.kind = "opening-balance"
    history.entries.push(entry)
  }
}

/**
 * Throws unless every table read is a plain table: a view runs a query of the file's choosing, and
 * a generated column runs an expression on each read. A missing table is `"malformed"`, except
 * `preferences`, which budgets made before 2024 lack. Returns whether `preferences` is there.
 */
function checkSchema(db: SqlDatabase): boolean {
  const objects = new Map<string, string>()
  for (const [name, sql] of rows(db, SCHEMA_QUERY)) {
    // SQLite keeps the first row of a name and skips a later `CREATE TABLE IF NOT EXISTS`, so a
    // second row could pass this check while a query reads the first.
    if (objects.has(text(name))) {
      throw new StatementError(
        "malformed",
        `not an Actual Budget database: ${text(name)} is defined twice`,
      )
    }
    objects.set(text(name), text(sql))
  }
  for (const [table, columns] of Object.entries(COLUMN_QUERIES)) {
    const sql = objects.get(table)
    if (sql === undefined) {
      if (table === "preferences") continue
      throw new StatementError("malformed", `not an Actual Budget database: no ${table} table`)
    }
    // A view's SQL starts `CREATE VIEW`, and a virtual table, which runs a module's code on read,
    // `CREATE VIRTUAL TABLE`.
    if (!/^create table/i.test(sql)) {
      throw new StatementError("unsupported", `${table} is not a plain table`)
    }
    if (rows(db, columns).some(([hidden]) => hidden === 2 || hidden === 3)) {
      throw new StatementError("unsupported", `${table} has a generated column`)
    }
  }
  return objects.has("preferences")
}
