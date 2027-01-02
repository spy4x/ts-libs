/**
 * The shape every money-app export reader returns: a household's accounts, categories, entries and
 * transfers, read from one file.
 *
 * @module
 */

import type { RowError } from "./statement.ts"

/** What an account is for. An expense or revenue account is a counterparty, not money held. */
export type HistoryAccountKind = "asset" | "expense" | "revenue" | "liability" | "other"

/** One account the file names. */
export interface HistoryAccount {
  /**
   * The account's name as the file writes it, or with a suffix such as ` (2)` when a reader has
   * to tell two accounts of one name apart; entries and transfers refer to it by this name.
   */
  name: string
  /** What the account is for. */
  kind: HistoryAccountKind
  /** The ISO 4217 code, when every row on this asset or liability account uses one currency. */
  currency?: string
  /** The account's IBAN, when the file has one. */
  iban?: string
}

/** One category the file names. */
export interface HistoryCategory {
  /** The category's name as the file writes it. */
  name: string
  /** The group the app files the category under, when it has groups. */
  group?: string
}

/** What an entry and a transfer both carry. */
export interface HistoryItem {
  /** The 1-based line of the file where the row starts, as a text editor shows it. */
  line: number
  /** The booking date, `YYYY-MM-DD`, as the file writes it. */
  date: string
  /** The row's description or memo text. */
  description: string
  /** The name of the row's category, when it has one. */
  category?: string
  /** The row's tags; empty when it has none. */
  tags: string[]
  /** The row's free-text notes, when it has any. */
  notes?: string
  /** The app's own id for this row. */
  sourceId?: string
  /** The app's id for the group this row belongs to; the rows of one split share it. */
  groupId?: string
}

/** The special role of an entry that sets or corrects a balance rather than recording cashflow. */
export type HistoryEntryKind = "opening-balance" | "adjustment"

/** Money in or out of one account. Amounts are whole numbers of the currency's minor unit. */
export interface HistoryEntry extends HistoryItem {
  /** The name of the account the money moved on. */
  account: string
  /** Signed: money in is positive, money out negative. */
  amount: number
  /** The ISO 4217 code of `amount`. */
  currency: string
  /** The amount in the currency it was spent in, with the sign of `amount`. */
  foreignAmount?: number
  /** The ISO 4217 code of `foreignAmount`. */
  foreignCurrency?: string
  /** The other side: who was paid, or who paid. */
  payee?: string
  /** Whether the entry sets an opening balance or adjusts a balance; omitted otherwise. */
  kind?: HistoryEntryKind
}

/** Money moved between two of the household's accounts. Amounts are positive minor units. */
export interface HistoryTransfer extends HistoryItem {
  /** The name of the account the money left. */
  from: string
  /** The name of the account the money reached. */
  to: string
  /** What left `from`, in `currency`. */
  amount: number
  /** The ISO 4217 code of `amount`. */
  currency: string
  /**
   * What reached `to`, when it is another currency, or another amount of the same one, usually
   * because of a lost fee (Zenmoney).
   */
  foreignAmount?: number
  /** The ISO 4217 code of `foreignAmount`. */
  foreignCurrency?: string
}

/** What a reader got from one export file. */
export interface ParsedHistory {
  /** Every account the file names. */
  accounts: HistoryAccount[]
  /** Every category the file names. */
  categories: HistoryCategory[]
  /** Money in or out of one account, in file order. */
  entries: HistoryEntry[]
  /** Money moved between two accounts, in file order. */
  transfers: HistoryTransfer[]
  /** Rows that could not be read, each with its line and why. */
  rowErrors: RowError[]
}
