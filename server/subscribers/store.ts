/**
 * One address on a mailing list.
 *
 * `key` is the address's `SubscriptionCrypto.subscriberKey` under the secret current when the row
 * was added: a version 2 unsubscribe link finds the row by it. It is an opaque lookup id that
 * survives a secret rotation, so mint a listed subscriber's link with it. A row written before
 * keys existed has none: only a version 1 link, which scans the list, can find it until its key is
 * backfilled.
 */
export interface Subscriber {
  /** Trimmed and lowercased, as `parseBareAddress` returns it. */
  email: string
  /** The subscriber's `SubscriptionCrypto.subscriberKey`; unset on a row stored before keys. */
  key?: string
  /** When the subscription was confirmed. */
  subscribedAt: Date
}

/** What {@link SubscriberStore.add} did: stored the address, found it already there, or refused a
 * confirm link issued before the address last unsubscribed. */
export type AddSubscriberResult = "added" | "known" | "replay"

/** The input of {@link SubscriberStore.add}. */
export interface AddSubscriberInput {
  /** The normalised address. */
  email: string
  /** The address's `SubscriptionCrypto.subscriberKey`. */
  key: string
  /** The address's `SubscriptionCrypto.unsubscribeMark`, matched against recorded
   * unsubscribes. */
  mark: string
  /** When the confirm link was issued, in Unix milliseconds. */
  issuedAt: number
  /** Stored as {@link Subscriber.subscribedAt}. */
  at: Date
}

/** The input of {@link SubscriberStore.remove}. */
export interface RemoveSubscriberInput {
  /** The normalised address. */
  email: string
  /** The address's `SubscriptionCrypto.unsubscribeMark`, recorded with `at`. */
  mark: string
  /** When the address unsubscribed. */
  at: Date
  /** Recorded unsubscribes older than this are dropped: no confirm link issued before it still
   * verifies, so none can be replayed. */
  pruneBefore: Date
}

/**
 * Where a mailing list lives. Each method is one intent, so an adapter can do it atomically: a
 * Postgres store in one statement or transaction, a file store under its lock.
 *
 * The replay rule lives in every adapter: `add` answers `"replay"`, and stores nothing, when the
 * address has a recorded unsubscribe at or after `issuedAt`. `remove` records that unsubscribe by
 * its mark, never by address, in the same atomic step that removes the row, and records it even
 * when the row was already gone. `describeSubscriberStoreContract` in `store-contract.test.ts`
 * pins every rule.
 *
 * `add` and `remove` for one address must not overlap. Otherwise an `add` that found neither row
 * nor mark can store the address after a concurrent `remove` recorded its mark, letting a replayed
 * confirm link back in. A Postgres store takes a row lock or an advisory lock on the address, and
 * a file store runs each call under its lock.
 */
export interface SubscriberStore {
  /** Every subscriber, oldest first. */
  list(): Promise<Subscriber[]>
  /** The subscriber with this `key`, or `undefined`. */
  findByKey(key: string): Promise<Subscriber | undefined>
  /** Checks, in this order: the address is already listed (`"known"`), the link is a replay
   * (`"replay"`), else stores it (`"added"`). */
  add(input: AddSubscriberInput): Promise<AddSubscriberResult>
  /** Removes the address and records the unsubscribe. True when a row was removed. */
  remove(input: RemoveSubscriberInput): Promise<boolean>
  /** How many subscribers the list holds. */
  count(): Promise<number>
}
