/**
 * A household's history read from another money app's export: its accounts, categories, entries
 * and transfers, amounts in minor units. It reads Firefly III's transactions export
 * ({@link parseFireflyIii}), YNAB's "Export Plan", the zip or its register
 * ({@link parseYnab}), Actual Budget's `Export data` zip ({@link parseActualBudget}), and the CSV
 * exports of five phone apps: Wallet by BudgetBakers ({@link parseBudgetBakersWallet}), Toshl
 * ({@link parseToshl}), Spendee ({@link parseSpendee}), Cashew ({@link parseCashew}) and Zenmoney
 * ({@link parseZenmoney}). The buffered readers return {@link ParsedHistory}.
 * {@link readZenmoneyBatches} and {@link readFireflyIiiBatches} yield one per batch for large
 * exports. Merge account and category observations across batches.
 *
 * ```ts
 * import { parseFireflyIii } from "@spy4x/bank-statements/app-exports"
 *
 * const csv = [
 *   "group_id,journal_id,type,currency_code,amount,description,date,source_name,source_type," +
 *   "destination_name,destination_type,category,tags",
 *   "1,1,Withdrawal,EUR,'-12.34,Lunch,2024-03-01T00:00:00+01:00,Checking,Asset account," +
 *   "Cafe,Expense account,Food,work",
 * ].join("\n")
 * const history = parseFireflyIii(csv)
 * // history.entries[0]: { account: "Checking", amount: -1234, currency: "EUR", payee: "Cafe", … }
 * ```
 *
 * YNAB's export names no currency, so the app passes the budget's:
 *
 * ```ts
 * import { parseYnab } from "@spy4x/bank-statements/app-exports"
 *
 * const csv = [
 *   `"Account","Flag","Date","Payee","Category Group/Category","Category Group","Category",` +
 *   `"Memo","Outflow","Inflow","Cleared"`,
 *   `"Checking","","03/15/2024","Cafe","Food: Eating out","Food","Eating out","","$12.34",` +
 *   `"$0.00","Cleared"`,
 * ].join("\n")
 * const history = await parseYnab(csv, { currency: "USD" })
 * // history.entries[0]: { account: "Checking", amount: -1234, category: "Food: Eating out", … }
 * ```
 *
 * Actual Budget's export is a SQLite database in a zip. It is read with sql.js, SQLite compiled to
 * WebAssembly, loaded only on the first call, so an app that reads only Firefly III never loads it:
 *
 * ```ts ignore
 * import { parseActualBudget } from "@spy4x/bank-statements/app-exports"
 *
 * const zip = new Uint8Array(await upload.arrayBuffer())
 * const history = await parseActualBudget(zip, { currency: "EUR" })
 * ```
 *
 * The phone apps write each row's currency, so their readers need none. Zenmoney writes a transfer
 * as one row; the other four readers pair the two rows their app writes for it into one
 * {@link HistoryTransfer}. All five read short dates in `dateOrder`, or in the order the file's
 * dates tell:
 *
 * ```ts
 * import { parseBudgetBakersWallet } from "@spy4x/bank-statements/app-exports"
 *
 * const csv = [
 *   "account;category;currency;amount;ref_currency_amount;type;payment_type;note;date;transfer;" +
 *   "payee;labels",
 *   "Cash;Food;EUR;12.34;12.34;Expenses;CASH;Lunch;2024-03-01T12:00:00.000Z;false;Cafe;work",
 * ].join("\n")
 * const history = parseBudgetBakersWallet(csv)
 * // history.entries[0]: { account: "Cash", amount: -1234, currency: "EUR", payee: "Cafe", … }
 * ```
 *
 * The buffered readers use `maxBytes` (10 MiB for CSV readers, 32 MiB for an
 * Actual zip) and `maxRows` (100,000) by default. A cell is at most 10,000 characters, and
 * no regular expression that can backtrack runs over the input. A zip is read with
 * `DecompressionStream`: an entry is refused before inflating when it declares more than its limit
 * (`maxBytes` for YNAB's register, 128 MiB for Actual's database), and while inflating the moment
 * it passes its declared size. A file refused whole throws a `StatementError` from
 * `@spy4x/bank-statements`; a row that does not read becomes a row error with its line.
 *
 * @module
 */

export { parseFireflyIii, readFireflyIiiBatches } from "./firefly-iii.ts"
export {
  type DateOrder,
  parseYnab,
  parseYnabBatches,
  type ParseYnabBatchesOptions,
  type ParseYnabOptions,
} from "./ynab.ts"
export type { AppExportOptions } from "./app-csv.ts"
export { parseBudgetBakersWallet, readBudgetBakersWalletBatches } from "./budgetbakers-wallet.ts"
export { parseToshl, readToshlBatches } from "./toshl.ts"
export { parseSpendee, readSpendeeBatches } from "./spendee.ts"
export { parseCashew, readCashewBatches } from "./cashew.ts"
export type { TransferScratch } from "./transfer-batches.ts"
export type { AppCsvStreamOptions } from "./app-csv-stream.ts"
export { parseZenmoney, readZenmoneyBatches } from "./zenmoney.ts"
export {
  type ActualBudgetOptions,
  DEFAULT_MAX_ACTUAL_BYTES,
  DEFAULT_MAX_DATABASE_BYTES,
  parseActualBudget,
} from "./actual-budget.ts"
export type {
  HistoryAccount,
  HistoryAccountKind,
  HistoryCategory,
  HistoryEntry,
  HistoryEntryKind,
  HistoryItem,
  HistoryTransfer,
  ParsedHistory,
} from "./history.ts"
