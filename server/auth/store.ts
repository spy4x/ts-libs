/**
 * `AuthStore`: persistence for users, keys and guess-counted challenges.
 *
 * Two implementations ship: `createPostgresAuthStore` (`@spy4x/server/auth/postgres`) for
 * production and `MemoryAuthStore` (`@spy4x/server/auth/memory-store`) for unit tests. One
 * contract suite (`store-contract.test.ts`) runs against both, so a provider tested against the
 * memory store relies only on behaviour Postgres also has.
 *
 * @module
 */

import type { AuthKey, AuthUser, ChallengeOutcome, NewAuthKey } from "./model.ts"

/** Input of {@link AuthStore.issueChallenge}. */
export interface IssueChallengeInput {
  /** What the challenge is for, chosen by the provider, e.g. "email-code" or "password-reset". */
  purpose: string
  /** Whom it is for, e.g. a normalised address. */
  subject: string
  /** A hash of the code. Never the raw code. */
  secretHash: string
  /** When the code stops working. */
  expiresAt: Date
  /** The current time, which decides whether an earlier challenge is still live. */
  now: Date
}

/** Input of {@link AuthStore.attemptChallenge}. */
export interface AttemptChallengeInput {
  /** What the challenge is for, as it was issued. */
  purpose: string
  /** Whom it is for, as it was issued. */
  subject: string
  /** The hash of the guessed code, computed the same way as the issued `secretHash`. */
  secretHash: string
  /** Guesses allowed per challenge, a positive integer. */
  maxAttempts: number
  /** The current time; an expired challenge never matches. */
  now: Date
}

/**
 * Users, keys and challenges. Every method that writes more than one row does so atomically: a
 * refused write changes nothing.
 */
export interface AuthStore {
  /** The user with `id`, deleted or not, or null. */
  findUser(id: number): Promise<AuthUser | null>
  /** Creates a user and its first key atomically. Throws AuthConflictError; creates nothing then. */
  createUserWithKey(key: NewAuthKey): Promise<{ user: AuthUser; key: AuthKey }>
  /** Adds a key to an existing user. Throws AuthConflictError. */
  addKey(userId: number, key: NewAuthKey): Promise<AuthKey>
  /** The key with this `(method, subject)`, or null. */
  findKey(method: string, subject: string): Promise<AuthKey | null>
  /** The key with `id`, or null. */
  findKeyById(id: number): Promise<AuthKey | null>
  /** Every key of the user. */
  listKeys(userId: number): Promise<AuthKey[]>
  /** The user who owns this proven address, or null. At most one user owns a proven address. */
  findUserIdByProvenEmail(email: string): Promise<number | null>
  /**
   * Marks the key proven and makes its user the owner of its address, atomically. In the same
   * transaction it deletes every other user's UNPROVEN key that carries that address (a
   * pre-registered claim loses to the person who proves the address). Throws AuthConflictError
   * ("email-owned") and changes nothing when another user already owns the address. A key with no
   * email throws TypeError.
   */
  proveKey(keyId: number, now: Date): Promise<AuthKey>
  /** Replaces the key's secret. false when the key does not exist. */
  updateKeySecret(keyId: number, secret: string): Promise<boolean>
  /**
   * Replaces the key's secret only while it still equals `expected`, in one atomic step. A
   * caller that verified a password against `expected` writes through this, so a password change
   * or reset that lands between its check and its write is kept, not overwritten. false when the
   * key does not exist or its secret is no longer `expected`. Throws TypeError on an invalid
   * `secret`, as `updateKeySecret` does. Optional until 2.0: an app's own store or test double
   * may lack it.
   */
  replaceKeySecret?(keyId: number, expected: string, secret: string): Promise<boolean>
  /** Deletes exactly this key of this user and nothing else. false when no such key. */
  deleteKey(userId: number, keyId: number): Promise<boolean>
  /**
   * Takes the address off this key of this user: its `email` and `provenAt` become null, and the
   * user stops owning the address once none of their keys carries it proven. The key, its id and
   * its sessions stay, so the person keeps signing in with it. The address is dropped, not left
   * unproven, because an unproven key carrying it would be deleted by the next person who proves
   * it. false when no such key. Throws TypeError and changes nothing for a key named by its
   * address (its `subject` is its `email`: a password or e-mail-code key), which would stay
   * findable by the address and, unproven, block the sign-up of the person who proves it; delete
   * such a key instead. Optional until 2.0: an app's own store or test double may lack it.
   */
  releaseKeyEmail?(userId: number, keyId: number): Promise<boolean>
  /**
   * Stores a new challenge secret (a hash, never the raw code) for (purpose, subject), replacing any
   * earlier secret and expiry. The guess counter is KEPT when a challenge for the same
   * (purpose, subject) exists and has not expired; it starts at 0 only when there was none or the
   * previous one had expired. So asking for a new code never resets the counter.
   */
  issueChallenge(input: IssueChallengeInput): Promise<void>
  /**
   * Checks one guess and counts it in ONE database statement. Counts the guess only while the
   * challenge exists, has not expired and has fewer than `maxAttempts` guesses. Matched consumes
   * the challenge (a second use of the same code is Missing). N parallel calls with maxAttempts M
   * compare at most M guesses.
   */
  attemptChallenge(input: AttemptChallengeInput): Promise<ChallengeOutcome>
  /**
   * Deletes every challenge of `purpose` whose subject starts with `subjectPrefix`, live or
   * expired. The password provider calls it after a reset code matched, to cancel the address's
   * other reset codes.
   *
   * Optional, so a store written before it existed still type-checks: without it, a successful
   * reset leaves the address's other unexpired reset codes working until they expire.
   */
  deleteChallenges?(purpose: string, subjectPrefix: string): Promise<void>
}

/**
 * The names of the required methods of {@link AuthStore}, sorted. It does not list
 * {@link AuthStore.deleteChallenges}, which is optional.
 *
 * @deprecated No app needs it: the `AuthStore` interface is the list, and TypeScript checks a store
 *     against it. It will be removed in 2.0.
 */
export const AUTH_STORE_METHODS: readonly string[] = [
  "addKey",
  "attemptChallenge",
  "createUserWithKey",
  "deleteKey",
  "findKey",
  "findKeyById",
  "findUser",
  "findUserIdByProvenEmail",
  "issueChallenge",
  "listKeys",
  "proveKey",
  "releaseKeyEmail",
  "updateKeySecret",
]
