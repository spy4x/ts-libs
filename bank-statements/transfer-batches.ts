import {
  type AppCsvFormat,
  type AppRow,
  collectHistory,
  type HistoryCollector,
  PAIR_SCAN,
  type TransferLeg,
} from "./app-csv.ts"
import { type AppCsvStreamOptions, readAppCsvStream } from "./app-csv-stream.ts"
import type { ParsedHistory } from "./history.ts"

/**
 * Private, initially empty temporary storage for one import. Use disk-backed storage with
 * exact string keys (including multiline notes), read-after-write consistency and no eviction.
 * Reject on failure. The reader awaits clear on completion, failure and early return.
 *
 * Supply the same UTF-8 bytes in bounded chunks on every open. Pass the signal to pending I/O
 * too. Stage batches until normal exhaustion and discard on failure or early return. Merge
 * accounts and categories by name in first-seen order, dropping missing or conflicting
 * account currencies permanently. CSV and encoding errors abort the import.
 */
export interface TransferScratch {
  /** Read a value, or undefined for a missing key. */
  get(key: string): Promise<string | undefined>
  /** Insert or replace a value. */
  set(key: string, value: string): Promise<void>
  /** Delete this import's temporary data. */
  clear(): Promise<void>
}

export type MapTransferRow = (
  row: AppRow,
  date: string | null,
  collector: HistoryCollector,
  legs: TransferLeg[],
) => void

interface Queue {
  next: number
  other: number
  length: number
}

/**
 * Mirror pairTransferLegs with disk-backed slots. A matched slot becomes a hole, still
 * counting toward the FX window until the head advances. In the exact pass all live slots
 * between next and other belong to the head account, so each cursor only moves forward.
 */
async function pair(
  scratch: TransferScratch,
  index: number,
  leg: TransferLeg,
  exact: boolean,
  signal?: AbortSignal,
) {
  const key = exact ? `exact:${leg.key}\n${leg.currency}\n${Math.abs(leg.amount)}` : `fx:${leg.key}`
  const waiting = key + (leg.amount < 0 ? "+" : "-")
  const meta = await scratch.get(waiting)
  if (meta) {
    const queue: Queue = JSON.parse(meta)
    const end = exact ? queue.length : Math.min(queue.length, queue.next + PAIR_SCAN)
    for (let at = queue.next; at < end; at++) {
      signal?.throwIfAborted()
      const slot = `${at}:${waiting}`
      const id = await scratch.get(slot)
      if (!id) continue
      const candidate: TransferLeg = JSON.parse((await scratch.get("leg:" + id))!)
      if (candidate.account === leg.account || (!exact && candidate.currency === leg.currency)) {
        if (exact) at = Math.max(at, queue.other - 1)
        continue
      }
      await scratch.set(slot, "")
      await scratch.set("match:" + index, id)
      await scratch.set("match:" + id, String(index))
      if (at === queue.next) {
        queue.next++
        while (queue.next < queue.length && !await scratch.get(`${queue.next}:${waiting}`)) {
          signal?.throwIfAborted()
          queue.next++
        }
      } else if (exact) queue.other = at + 1
      await scratch.set(waiting, JSON.stringify(queue))
      return
    }
    if (exact) {
      queue.other = end
      await scratch.set(waiting, JSON.stringify(queue))
    }
  }
  const own = key + (leg.amount < 0 ? "-" : "+")
  const state = await scratch.get(own)
  const queue: Queue = state ? JSON.parse(state) : { next: 0, other: 0, length: 0 }
  await scratch.set(`${queue.length++}:${own}`, String(index))
  await scratch.set(own, JSON.stringify(queue))
}

/** Pair exact amounts while scanning, then resolve FX before replaying in source order. */
export async function* readTransferBatches(
  open: () => AsyncIterable<Uint8Array>,
  scratch: TransferScratch,
  options: AppCsvStreamOptions,
  format: AppCsvFormat,
  addRow: MapTransferRow,
): AsyncGenerator<ParsedHistory> {
  const { signal } = options
  try {
    let length = 0
    for await (const { row, date } of readAppCsvStream(open, format, "date", options)) {
      const legs: TransferLeg[] = []
      addRow(row, date, collectHistory([]), legs)
      if (!legs.length) continue
      await scratch.set("leg:" + length, JSON.stringify(legs[0]))
      await pair(scratch, length++, legs[0], true, signal)
    }
    for (let i = 0; i < length; i++) {
      signal?.throwIfAborted()
      if (await scratch.get("match:" + i)) continue
      await pair(scratch, i, JSON.parse((await scratch.get("leg:" + i))!), false, signal)
    }

    let collector = collectHistory([])
    let count = 0
    let index = 0
    for await (const { row, date } of readAppCsvStream(open, format, "date", options)) {
      const legs: TransferLeg[] = []
      addRow(row, date, collector, legs)
      if (legs.length) {
        const { account, amount, currency, item } = legs[0]
        const id = await scratch.get("match:" + index++)
        if (!id) collector.history.entries.push({ ...item, account, amount, currency })
        else if (amount < 0) {
          const into: TransferLeg = JSON.parse((await scratch.get("leg:" + id))!)
          collector.history.transfers.push({
            ...item,
            from: account,
            to: into.account,
            amount: -amount,
            currency,
            ...(currency === into.currency
              ? {}
              : { foreignAmount: Math.abs(into.amount), foreignCurrency: into.currency }),
          })
        }
      }
      if (++count === 128) {
        signal?.throwIfAborted()
        yield collector.history
        signal?.throwIfAborted()
        collector = collectHistory([])
        count = 0
      }
    }
    signal?.throwIfAborted()
    if (count) yield collector.history
  } finally {
    await scratch.clear()
  }
  signal?.throwIfAborted()
}
