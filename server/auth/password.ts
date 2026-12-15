/**
 * Sign-in with an email address and a password, built on `AuthStore` and `SessionManager`.
 *
 * The rules this file carries:
 *
 * - **Sign-in takes the same work as an account whose hash the current hasher made, whether or not
 *   the account exists.** A missing account is checked against a fixed dummy hash made once when
 *   the provider is created, so every `signIn` runs exactly one `PasswordHasher.verify`, and a
 *   wrong password and a missing account fail with the same error. A legacy or lower-iteration
 *   hash still verifies faster than the dummy until its first successful sign-in rehashes it.
 * - **Addresses are compared in one form.** Every address goes through `normalizeEmail`, and a key's
 *   `email` is always set to its subject, so eviction can find it.
 * - **A custom subject is never an address.** With `normalizeSubject` set (a username, say), a key
 *   carries its subject with `email: null`, so it never owns, proves or evicts an address, and the
 *   reset operations, which mail an address, refuse to run.
 * - **Password sign-up does not prove the address.** The key starts unproven. Sign-up is refused
 *   when another user owns the address, and a completed reset proves it, taking it away from
 *   whoever registered it first. To keep the account, the signed-in user proves the address with
 *   `requestVerification` and `completeVerification`, or with `proveAddress` of the
 *   email-code provider (`@spy4x/server/auth/email-code`). Either makes the user the address's
 *   owner, so a later reset keeps the same user.
 * - **Create before revoke.** A password change or reset stores the new secret and creates the new
 *   session before it signs out the user's other sessions, so a failure part-way never leaves the
 *   person signed out with the old password still working.
 *
 * This provider sends no mail. `requestReset` returns the code, and the app delivers it.
 *
 * `createPasswordSignIn`, `PasswordSignInError`, `PasswordSignInFailure`, `PASSWORD_METHOD`,
 * `PASSWORD_RESET_PURPOSE`, `PASSWORD_VERIFY_PURPOSE`, `DEFAULT_MIN_PASSWORD_LENGTH`, `DEFAULT_RESET_TTL_MINUTES`,
 * `DEFAULT_MAX_RESET_ATTEMPTS`, and the input and option interfaces.
 *
 * Sign-up, sign-in, password change and password reset with an address and a password, on the
 * `server/auth` store and the `server/sign-in` session manager and hasher. Every refusal is thrown as a
 * `PasswordSignInError` whose `reason` names it.
 *
 * The hasher also works on its own:
 *
 * ```ts
 * import { createPasswordHasher } from "@spy4x/server/sign-in"
 *
 * const hasher = createPasswordHasher({ pepper: Deno.env.get("PASSWORD_PEPPER") ?? "" })
 * const hash = await hasher.hash("correct horse battery staple")
 * const check = await hasher.verify("correct horse battery staple", hash)
 * ```
 *
 * ```ts
 * import { createPasswordHasher } from "@spy4x/server/sign-in"
 * import { createPasswordSignIn } from "@spy4x/server/auth/password"
 * import type { ProviderDeps } from "@spy4x/server/auth"
 *
 * declare const store: ProviderDeps["store"], sessions: ProviderDeps["sessions"]
 * declare const email: string, password: string, sessionUserId: number, typedCode: string
 *
 * const passwords = createPasswordSignIn({
 *   store,
 *   sessions,
 *   hasher: createPasswordHasher({ pepper: Deno.env.get("PASSWORD_PEPPER") ?? "" }),
 * })
 *
 * const { user } = await passwords.signUp({ email, password })
 * const verification = await passwords.requestVerification({ userId: user.id })
 * // The app mails verification.code to verification.email; the signed-in user sends it back:
 * await passwords.completeVerification({ userId: sessionUserId, code: typedCode })
 *
 * const { session } = await passwords.signIn({ email, password })
 * const reset = await passwords.requestReset({ email }) // the app mails reset.code to reset.email
 * ```
 *
 * ## What it does
 *
 * **Sign-in costs the same whether or not the account exists.** A dummy hash is made once, when the
 * provider is created, with the same hasher. Every `signIn` runs exactly one `verify`: against the
 * key's hash, or against the dummy one when there is no key or the address is malformed. A wrong
 * password, a missing account, a malformed address and a deleted user all answer
 * `invalid-credentials`. A legacy or lower-iteration hash still verifies faster than the dummy until
 * its first successful sign-in, which rehashes it.
 *
 * **`checkCredentials` is `signIn` without the session.** It runs the same single verification, gives
 * the same refusals and the same rehash, and returns the user and key. An app that must write rows of
 * its own together with the session (an audit row, a last-login time) checks the password first, then
 * creates the session with `SessionManager.create` inside its own transaction, so a failed row also
 * undoes the session. The hash is verified before the transaction begins, so no connection is held for
 * the length of a hash. It does not call `secondFactorFor`: the caller works out the session's
 * second-factor status itself, as `signIn` would, and sets the cookie only after the transaction
 * commits. Passing `SecondFactorStatus.NotRequired` for a user who needs a second factor skips the
 * second factor.
 *
 * **Sign-up does not prove the address; the verification step does.** The key starts unproven, with
 * `email` equal to its subject, the normalised address. Sign-up is refused as `email-taken` when
 * another user owns the address or a password key for it already exists. Follow every sign-up with the
 * verification step: `requestVerification({ userId })` returns a code for the app to mail to the
 * key's address, and `completeVerification({ userId, code })` checks it and proves the key with
 * `AuthStore.proveKey`. The user keeps their id, password and sessions, and becomes the address's
 * owner. Take `userId` from a validated session. The code is bound to that user and that address, is
 * never a reset code, and uses the reset code's lifetime and the `maxResetAttempts` guess limit. `requestVerification`
 * returns null when the key is already proven. The email-code provider's `requestCode` and
 * `proveAddress` (see `server/auth/email-code`) prove the address the same way.
 *
 * **Without the verification step, a reset moves the person to a new, empty account.** A reset proves
 * the address, and an unproven key loses to that proof (branch 3 below): the password lands on a new
 * user, the old user keeps its id but no keys, and every app row keyed by that id is out of reach.
 *
 * **Sign in by a username with `normalizeSubject`.** The option turns the `email` field of
 * `signUp` and `signIn` into the key's subject, or refuses it by returning null; it defaults to
 * `normalizeEmail`, so an address-based provider behaves exactly as before. A custom subject gets the
 * same dummy-hash verification and rehash as an address. A refused subject answers `invalid-email` at
 * sign-up and `invalid-credentials` at sign-in, and a subject in use answers `email-taken`. The key
 * is written with `email: null`, so it never owns, proves or evicts an address, even when the
 * username looks like one. `requestReset` and `completeReset` throw a plain `Error` in this mode,
 * because they mail the subject; `changePassword` works as usual.
 *
 * Use one normaliser per store. Username keys and address keys share the `password` method and so one
 * subject namespace: a username shaped like an address (`ann@example.com` taken as a username) blocks
 * that address's password sign-up (`email-taken`) and reset (`conflict`) for good, because the username
 * key carries no `email` and proving the address never evicts it. The normaliser must not throw: a
 * throw rejects `signIn` before its one hash verification, so that subject answers faster than a wrong
 * password.
 *
 * ```ts
 * import { createPasswordSignIn, type PasswordSignInOptions } from "@spy4x/server/auth/password"
 *
 * declare const store: PasswordSignInOptions["store"], sessions: PasswordSignInOptions["sessions"]
 * declare const hasher: PasswordSignInOptions["hasher"]
 * declare const username: string, password: string
 *
 * const passwords = createPasswordSignIn({
 *   store,
 *   sessions,
 *   hasher,
 *   normalizeSubject: (raw) => {
 *     if (typeof raw !== "string") return null
 *     const username = raw.trim().toLowerCase()
 *     return [...username].length >= 1 && [...username].length <= 50 ? username : null
 *   },
 * })
 * await passwords.signIn({ email: username, password })
 * ```
 *
 * **Create before revoke.** `changePassword` (which checks the current password) and `completeReset`
 * store the new secret, then create the new session, and only then sign out the user's other sessions.
 * A failure part-way never leaves the person signed out while the old password still works. The
 * caller replaces its cookie with the returned session's.
 * A sign-in or `checkCredentials` call whose password was checked before the change landed is
 * refused as `invalid-credentials`, and a session it made meanwhile is signed out again.
 *
 * **Changing the password without signing anyone out.** `changePassword({ ..., keepSessions: true })`
 * runs the same two checks in the same order (the new password's length, then the current password),
 * stores the new secret and touches no session: none is created and none is signed out, and it
 * returns `{ user, key }` with no session. It is for a person who chose to stay signed in on their
 * other devices. Whoever holds a session of that user keeps it, so offer it only as an explicit
 * choice and keep the default for a password changed because it may have leaked. Only the literal
 * `true` keeps the sessions.
 *
 * **The device of a new session.** `signUp`, `signIn`, `changePassword` and `completeReset` take an
 * optional `device: { deviceName, ipHint }` and record it on the session they create, for the list of
 * signed-in devices (see `server/sign-in`).
 *
 * **A reset hands the address to whoever receives the code.** `requestReset` issues a code for every
 * valid address, whether or not an account uses it, and returns it for the app to deliver: 32 random
 * bytes, of which only the SHA-256 is stored, valid 30 minutes by default. Every request opens a
 * challenge of its own, keyed by a digest of the address and the code, and leaves earlier codes as they
 * were, so a stranger who asks for codes for someone's address, or guesses wrong, can neither replace
 * nor lock the code that person received.
 * `completeReset` checks the new password before it spends a guess, then, on a matching code, takes
 * one of three branches:
 *
 * 1. The password key's own user owns the address: the key is kept, proven if it was not, and given
 *    the new secret.
 * 2. Another user owns the address: a proven password key is added to that owner, and the proven
 *    insert deletes the unproven claim in the same write.
 * 3. Nobody owns the address: a new user is created with a proven password key, which deletes the
 *    unproven claim the same way.
 *
 * So the `user` a reset returns can differ from the one that held the key. A matching code with no
 * password key for the address, or whose account is deleted, answers `no-account`, which only the
 * person who received the code learns. A write that raced the reset answers `conflict`; the code is
 * used by then, so the person asks for a new one.
 *
 * ## What it does not do
 *
 * - **It does not send mail.** `requestReset` returns the code; the app sends it.
 * - **It does not limit guesses per account or per client.** A verification code allows its own few
 *   guesses and a reset code cannot be guessed, but nothing limits how often codes are asked for or passwords tried. Put
 *   `@spy4x/platform/rate-limit` in front of every route that calls this provider.
 * - **It does not hide an address in use at sign-up.** `email-taken` tells the caller; a reset is the
 *   way in for the address's owner.
 * - **It cannot tell a squatter from a person who never proved their own sign-up.** Both lose an
 *   unproven account to a reset by branch 2 or 3, and to a code sign-in with `verifyCode`. Prove the
 *   address after sign-up with `requestVerification` and `completeVerification`, or with the
 *   email-code provider's `proveAddress`, to keep it.
 * - **It does not limit how often a verification code is asked for.** Every `requestVerification`
 *   call is a mail; rate-limit its route like the reset route.
 * - **It cancels the address's other reset codes only with a store that can.** Once a code matches,
 *   the provider deletes the address's other reset codes through the store's optional
 *   `deleteChallenges`, which both stores of this package have. A store of your own without it leaves
 *   every other unexpired code for that address working until it expires (`resetTtlMinutes`), so keep
 *   the lifetime short. Codes issued by 1.82 or earlier still work after the upgrade, until they
 *   expire, and are not cancelled.
 *
 * @module
 */

import { randomBase64Url, sha256Hex } from "@spy4x/platform/tokens"
import { systemClock } from "@spy4x/platform/universal/time"
import { type PasswordHasher, SecondFactorStatus, type SessionDevice } from "../sign-in/mod.ts"
import {
  AuthConflictError,
  type AuthKey,
  type AuthUser,
  ChallengeOutcome,
  type NewAuthKey,
  normalizeEmail,
} from "./model.ts"
import { isStoreText, MAX_SUBJECT_LENGTH, positiveInteger } from "./input.ts"
import type { ProviderDeps, SignInResult } from "./provider.ts"

/** The `AuthKey.method` of every key this provider writes. */
export const PASSWORD_METHOD = "password"

/** The challenge purpose of a password-reset code. */
export const PASSWORD_RESET_PURPOSE = "password-reset"

/** The challenge purpose of an address-verification code. */
export const PASSWORD_VERIFY_PURPOSE = "password-verify"

/** Shortest new password accepted by default, in characters (code points). */
export const DEFAULT_MIN_PASSWORD_LENGTH = 8

/** How long a reset code lives by default, in minutes. */
export const DEFAULT_RESET_TTL_MINUTES = 30

/** Guesses allowed per verification code by default. */
export const DEFAULT_MAX_RESET_ATTEMPTS = 5

/** Random bytes in a reset code: 256 bits, 43 base64url characters. */
const RESET_CODE_BYTES = 32

/** Longest reset TTL accepted: one day. */
const MAX_RESET_TTL_MINUTES = 24 * 60

/**
 * Why a password operation was refused. The same reason never depends on whether an account
 * exists, except where noted.
 */
export type PasswordSignInFailure =
  /** The address is not one `normalizeEmail` accepts. */
  | "invalid-email"
  /** The new password is too short, too long, or not a string. */
  | "invalid-password"
  /**
   * Sign-up only: another user owns the address, or a password account already exists for it.
   * Sign-up necessarily tells the caller the address is in use; `requestReset` is the way in for its
   * owner.
   */
  | "email-taken"
  /** Sign-in and password change: wrong password, no such account, or a deleted user. */
  | "invalid-credentials"
  /** Reset and verification: the code is wrong, expired, already used, or was never issued. */
  | "invalid-code"
  /** Reset and verification: this code has used up its guesses. Ask for a new one after it expires. */
  | "locked-out"
  /**
   * Reset: the code matched, but no password account uses this address. Only the person who
   * received the code learns this. Verification: the user is missing or deleted, or has no password
   * key with an address; checked before a guess is spent.
   */
  | "no-account"
  /**
   * Reset: another write for this address committed at the same moment. Ask for a new code.
   * Verification: the key went, or another user took the address, between the check and the proof.
   */
  | "conflict"

/**
 * Thrown by every method of {@link PasswordSignIn} on a refusal. `reason` names which. With a custom
 * {@link PasswordSignInOptions.normalizeSubject}, `invalid-email` means the normaliser refused the
 * subject and `email-taken` means the subject is in use.
 */
export class PasswordSignInError extends Error {
  /** Why the call was refused. */
  readonly reason: PasswordSignInFailure

  /** An error for `reason`, with a message naming it unless `message` is given. */
  constructor(reason: PasswordSignInFailure, message?: string) {
    super(message ?? `password sign-in refused: ${reason}`)
    this.name = "PasswordSignInError"
    this.reason = reason
  }
}

/** What {@link createPasswordSignIn} needs: the shared provider deps plus a hasher and limits. */
export interface PasswordSignInOptions extends ProviderDeps {
  /** Hashes and verifies passwords. Its iteration count also sets the cost of the dummy hash. */
  hasher: PasswordHasher
  /** Shortest new password, in code points. Defaults to {@link DEFAULT_MIN_PASSWORD_LENGTH}. */
  minPasswordLength?: number
  /** Minutes a reset code lives, 1 to 1440. Defaults to {@link DEFAULT_RESET_TTL_MINUTES}. */
  resetTtlMinutes?: number
  /**
   * Guesses per verification code, a positive integer. Defaults to
   * {@link DEFAULT_MAX_RESET_ATTEMPTS}. A reset code needs no guess limit: each one has a challenge
   * of its own, which a wrong code never reaches.
   */
  maxResetAttempts?: number
  /**
   * Turns the raw `email` field of {@link PasswordCredentials} into the key's subject, or returns
   * null to refuse it. Defaults to `normalizeEmail`, and leaving it unset keeps every behaviour of
   * an address-based provider.
   *
   * Set it to sign in by something other than an address, such as a username. Then:
   *
   * - `signUp` and `signIn` use it, with the same dummy-hash verification for an unknown subject and
   *   the same rehash. A null answer, or a value the store cannot hold (empty, over 255 characters,
   *   a NUL or a lone surrogate), is refused as `invalid-email` at sign-up and as
   *   `invalid-credentials` at sign-in. A duplicate subject is `email-taken`.
   * - The key is written with `email: null` and stays unproven, even when the subject looks like an
   *   address. It never owns an address, `findUserIdByProvenEmail` never finds it, and proving an
   *   address elsewhere never evicts it.
   * - `requestReset` and `completeReset` throw a plain `Error` before doing any work: they deliver a
   *   code to the subject as an address, which a username is not. `changePassword` works as before.
   *
   * Pick one normaliser per store. Keys of both kinds share the `password` method and so one subject
   * namespace. A username shaped like an address (`ann@example.com` taken as a username) then
   * blocks that address's password sign-up (`email-taken`) and reset (`conflict`) for good: the
   * username key carries no `email`, so proving the address never evicts it.
   *
   * The normaliser must not throw. A throw rejects `signIn` before its one hash verification, so a
   * subject that makes it throw answers faster than a wrong password.
   */
  normalizeSubject?: (raw: unknown) => string | null
}

/** Input of {@link PasswordSignIn.signUp} and {@link PasswordSignIn.signIn}. */
export interface PasswordCredentials {
  /**
   * The address, or the subject {@link PasswordSignInOptions.normalizeSubject} accepts (a username)
   * when it is set.
   */
  email: string
  /** The password as the person typed it. */
  password: string
  /**
   * What the new session shows in the user's list of signed-in devices. `checkCredentials` creates
   * no session and ignores it.
   */
  device?: SessionDevice
}

/** What {@link PasswordSignIn.checkCredentials} returns: whose password matched, and its key. */
export interface CheckedCredentials {
  /** The user whose password matched. */
  user: AuthUser
  /** The password key that matched. */
  key: AuthKey
}

/** Input of {@link PasswordSignIn.changePassword}. */
export interface ChangePasswordInput {
  /** The signed-in user, from a validated session. */
  userId: number
  /** The password the person has now, checked before anything changes. */
  currentPassword: string
  /** The password that replaces it. */
  newPassword: string
  /** What the new session shows in the user's list of signed-in devices. */
  device?: SessionDevice
  /** Leave it out, or pass `false`: every other session is signed out. */
  keepSessions?: false
}

/**
 * Input of {@link PasswordSignIn.changePassword} for a person who chose to stay signed in on their
 * other devices.
 */
export interface ChangePasswordKeepingSessionsInput {
  /** The signed-in user, from a validated session. */
  userId: number
  /** The password the person has now, checked before anything changes. */
  currentPassword: string
  /** The password that replaces it. */
  newPassword: string
  /**
   * Replaces the password and touches no session: the caller's and every other one stay as they
   * are, and none is created. Offer it only as the person's explicit choice. Whoever holds a
   * session of this user keeps it, which is what signing the others out is there to prevent.
   */
  keepSessions: true
}

/** Input of {@link PasswordSignIn.completeReset}. */
export interface CompleteResetInput {
  /** The address the reset code was sent to. */
  email: string
  /** The code {@link PasswordSignIn.requestReset} returned, as the person entered it. */
  code: string
  /** The password that replaces the old one. */
  newPassword: string
  /** What the new session shows in the user's list of signed-in devices. */
  device?: SessionDevice
}

/** A reset code for the app to deliver to `email`. */
export interface IssuedReset {
  /** The normalised address the code must be sent to. */
  email: string
  /** The raw code. Only its hash is stored; send it and forget it. */
  code: string
  /** When the code stops working. */
  expiresAt: Date
}

/** Input of {@link PasswordSignIn.requestVerification}. */
export interface RequestVerificationInput {
  /** The signed-in user, from a validated session. Never from the request body. */
  userId: number
}

/** Input of {@link PasswordSignIn.completeVerification}. */
export interface CompleteVerificationInput {
  /** The signed-in user, from a validated session. Never from the request body. */
  userId: number
  /** The code {@link PasswordSignIn.requestVerification} returned, as the person entered it. */
  code: string
}

/** A verification code for the app to deliver to `email`. */
export interface IssuedVerification {
  /** The address of the user's password key, which the code proves. Send the code here. */
  email: string
  /** The raw code. Only its hash is stored; send it and forget it. */
  code: string
  /** When the code stops working. */
  expiresAt: Date
}

/** The password provider. Every refusal is a {@link PasswordSignInError}. */
export interface PasswordSignIn {
  /**
   * Creates a user with an unproven password key and signs them in.
   *
   * @throws {PasswordSignInError} `invalid-email`, `invalid-password`, `email-taken`.
   */
  signUp(input: PasswordCredentials): Promise<SignInResult>
  /**
   * Signs in with an address and password. Runs one hash verification whether or not the account
   * exists, and rehashes a stored hash the hasher reports as outdated. With a store that has
   * `replaceKeySecret`, the rehash writes only while the key still holds the hash it checked, so a
   * password change or reset that lands in between is kept and this sign-in refused.
   *
   * @throws {PasswordSignInError} `invalid-credentials` for a malformed address too, so the answer
   *     never depends on whether the account exists, and when the password changed during the
   *     rehash.
   */
  signIn(input: PasswordCredentials): Promise<SignInResult>
  /**
   * The password check of {@link PasswordSignIn.signIn}, without the session: the same single hash
   * verification, the same refusals and the same rehash, and nothing else written. For an app that
   * creates the session itself, with `SessionManager.create`, in a database transaction that also
   * writes its own rows (an audit row, a last-login time), so that all of them are kept or none.
   * The hash is verified before that transaction begins, so it holds no connection for the length
   * of a hash.
   *
   * It does not call the provider's `secondFactorFor`. The caller must work out the session's
   * second-factor status itself, the same way `signIn` would, create the session inside its
   * transaction, and set the cookie only after that transaction commits. Passing
   * `SecondFactorStatus.NotRequired` for a user who needs a second factor skips the second factor.
   *
   * @returns The live user and the password key that matched, re-read after any rehash. The key
   *     carries `secret` (the password hash): keep it on the server, never in a response body.
   * @throws {PasswordSignInError} `invalid-credentials`, exactly as `signIn`.
   */
  checkCredentials(input: PasswordCredentials): Promise<CheckedCredentials>
  /**
   * With `keepSessions: true`: replaces the password after the same two checks as below, in the
   * same order (the new password's length, then the current password), and leaves every session of
   * the user as it is. No session is created, so there is no cookie to replace.
   *
   * @returns The user and the password key with its new secret. The key carries `secret` (the
   *     password hash): keep it on the server, never in a response body.
   * @throws {PasswordSignInError} `invalid-password`, `invalid-credentials`.
   */
  changePassword(input: ChangePasswordKeepingSessionsInput): Promise<CheckedCredentials>
  /**
   * Replaces the password after checking the current one, creates a new session, then signs out
   * every other session of the user. The caller replaces its cookie with the returned one. With a
   * store that has `replaceKeySecret`, the write lands only while the key still holds the hash the
   * current password was checked against, so a change or reset that lands in between is kept and
   * this one refused.
   *
   * @throws {PasswordSignInError} `invalid-password`, `invalid-credentials`.
   */
  changePassword(input: ChangePasswordInput): Promise<SignInResult>
  /**
   * Issues a reset code for the address, whether or not an account uses it, so the answer tells
   * nothing about existence. The app delivers the code and should rate-limit this call.
   *
   * Every call opens a challenge of its own and leaves earlier codes as they were: each code works
   * once, until it expires. So a stranger who asks for a code for someone else's address, then
   * guesses, neither replaces nor locks the code that person received.
   *
   * @throws {PasswordSignInError} `invalid-email`.
   * @throws {Error} When {@link PasswordSignInOptions.normalizeSubject} is set.
   */
  requestReset(input: { email: string }): Promise<IssuedReset>
  /**
   * Checks the reset code, sets the new password, proves the address,
   * creates a new session, then signs out every other session of the user.
   *
   * When the password key was unproven and belonged to someone who is not the address's owner, that
   * claim loses: the key goes, and the password is set on the owner's account, or on a new account
   * when nobody owns the address yet. The returned `user` can therefore differ from the one that
   * held the key. The provider cannot tell a squatter from a person who signed up and never proved
   * the address, so both lose the unproven account this way. To keep it, prove the address after
   * sign-up with {@link PasswordSignIn.requestVerification} and
   * {@link PasswordSignIn.completeVerification}, or with `proveAddress` of the email-code provider
   * (`@spy4x/server/auth/email-code`).
   *
   * @throws {PasswordSignInError} `invalid-email`, `invalid-password`, `invalid-code`, `no-account`,
   *     `conflict`.
   * @throws {Error} When {@link PasswordSignInOptions.normalizeSubject} is set.
   */
  completeReset(input: CompleteResetInput): Promise<SignInResult>
  /**
   * Issues a code that proves the address of the signed-in user's password key, for the app to
   * deliver to the returned `email`. Proving it makes the user the address's owner, so a later
   * reset keeps the same user instead of moving the password to a new one.
   *
   * The code is bound to this user and this address: it works only in
   * {@link PasswordSignIn.completeVerification} for the same `userId`, never as a reset code. It
   * uses the reset settings: {@link PasswordSignInOptions.resetTtlMinutes} and
   * {@link PasswordSignInOptions.maxResetAttempts}. Asking again replaces the code and keeps its
   * guess counter, so asking never buys more guesses. Rate-limit the route that calls this: every
   * call sends mail.
   *
   * Takes the user's unproven password key with the lowest id. Returns null, and issues nothing,
   * when every password key of the user is already proven.
   *
   * @throws {PasswordSignInError} `no-account` when the user is missing or deleted, or has no
   *     password key with an address.
   * @throws {Error} When {@link PasswordSignInOptions.normalizeSubject} is set.
   */
  requestVerification(input: RequestVerificationInput): Promise<IssuedVerification | null>
  /**
   * Checks the code (guess-counted by the store) and, on a match, proves the password key's address
   * with `AuthStore.proveKey`: the key is marked proven, the user becomes the address's owner, and
   * every other user's unproven claim to it is deleted. The user keeps their id, keys, password and
   * sessions. A key that is already proven stays as it is, and the code is still spent.
   *
   * The user and key are checked before a guess is spent.
   *
   * @returns The proven password key. It carries `secret` (the password hash): keep it on the
   *     server, never in a response body.
   * @throws {PasswordSignInError} `no-account` (checked first), `invalid-code`, `locked-out`,
   *     `conflict`.
   * @throws {Error} When {@link PasswordSignInOptions.normalizeSubject} is set.
   */
  completeVerification(input: CompleteVerificationInput): Promise<AuthKey>
}

/**
 * Creates the password provider.
 *
 * A dummy hash is made here, once, with the same hasher, so a sign-in for a missing account costs a
 * full verification like any other.
 *
 * @throws {RangeError} When `minPasswordLength`, `resetTtlMinutes` or `maxResetAttempts` is not a
 *     positive integer in range.
 */
export function createPasswordSignIn(options: PasswordSignInOptions): PasswordSignIn {
  const { store, sessions, hasher } = options
  const clock = options.clock ?? systemClock
  const minLength = positiveInteger(
    options.minPasswordLength ?? DEFAULT_MIN_PASSWORD_LENGTH,
    "minPasswordLength",
    Number.MAX_SAFE_INTEGER,
  )
  const ttlMs = positiveInteger(
    options.resetTtlMinutes ?? DEFAULT_RESET_TTL_MINUTES,
    "resetTtlMinutes",
    MAX_RESET_TTL_MINUTES,
  ) * 60_000
  const maxAttempts = positiveInteger(
    options.maxResetAttempts ?? DEFAULT_MAX_RESET_ATTEMPTS,
    "maxResetAttempts",
    1000,
  )

  const customSubject = options.normalizeSubject

  // Made once, never per call. The catch only keeps an early failure from being reported as an
  // unhandled rejection; awaiting `dummyHash` still rethrows it.
  const dummyHash = hasher.hash(randomBase64Url(RESET_CODE_BYTES))
  dummyHash.catch(() => {})

  function now(): Date {
    const value = clock.now()
    if (!Number.isFinite(value)) throw new TypeError("clock.now() must return a finite number")
    return new Date(value)
  }

  /** Throws `invalid-password` unless `password` is a string of at least `minLength` characters. */
  function checkNewPassword(password: unknown): asserts password is string {
    if (typeof password !== "string" || [...password].length < minLength) {
      throw new PasswordSignInError("invalid-password")
    }
  }

  /** Hashes a new password, or refuses it as `invalid-password`. */
  async function hashNewPassword(password: unknown): Promise<string> {
    checkNewPassword(password)
    try {
      return await hasher.hash(password)
    } catch (error) {
      if (error instanceof RangeError || error instanceof TypeError) {
        throw new PasswordSignInError("invalid-password")
      }
      throw error
    }
  }

  function requireEmail(raw: unknown): string {
    const email = normalizeEmail(raw)
    if (email === null) throw new PasswordSignInError("invalid-email")
    return email
  }

  /**
   * The key subject for sign-up and sign-in, or null. The default is `normalizeEmail`, untouched; a
   * custom normaliser's answer must also be text the store accepts as a subject.
   */
  function toSubject(raw: unknown): string | null {
    if (!customSubject) return normalizeEmail(raw)
    const subject = customSubject(raw)
    if (
      typeof subject !== "string" || subject.length === 0 || subject.length > MAX_SUBJECT_LENGTH ||
      !isStoreText(subject)
    ) {
      return null
    }
    return subject
  }

  /** Reset delivers a code to the subject as an address, so a custom subject cannot use it. */
  function requireAddressSubjects(operation: string): void {
    if (customSubject) {
      throw new Error(
        `${operation} is not available when normalizeSubject is set: it mails the subject`,
      )
    }
  }

  /** Creates a session for `key`. The second-factor status is the app's, or NotRequired. */
  async function signInWith(
    user: AuthUser,
    key: AuthKey,
    device: SessionDevice | undefined,
  ): Promise<SignInResult> {
    const secondFactor = await options.secondFactorFor?.(user) ?? SecondFactorStatus.NotRequired
    const session = await sessions.create({ userId: user.id, keyId: key.id, secondFactor }, device)
    return { user, key, session }
  }

  /** Create before revoke: the new session exists before every other session is signed out. */
  async function replaceSessions(
    user: AuthUser,
    key: AuthKey,
    device: SessionDevice | undefined,
  ): Promise<SignInResult> {
    const result = await signInWith(user, key, device)
    await sessions.signOutUser(user.id, { except: result.session.session.id })
    return result
  }

  async function liveUser(userId: number): Promise<AuthUser | null> {
    const user = await store.findUser(userId)
    return user && user.deletedAt === null ? user : null
  }

  async function reloadKey(keyId: number): Promise<AuthKey> {
    const key = await store.findKeyById(keyId)
    if (!key) throw new PasswordSignInError("conflict")
    return key
  }

  function passwordKey(email: string, secret: string, provenAt: Date | null): NewAuthKey {
    // The subject is an address, so `email` carries it too: eviction matches on `email`.
    return { method: PASSWORD_METHOD, subject: email, email, secret, provenAt }
  }

  /**
   * The password key a verification is for: the user's unproven address key with the lowest id, or,
   * when all are proven, the lowest-id proven one. Null when the user is missing or deleted or has
   * no password key with an address.
   */
  async function verificationKey(userId: unknown): Promise<AuthKey | null> {
    if (typeof userId !== "number") return null
    const user = await liveUser(userId)
    if (!user) return null
    const keys = (await store.listKeys(user.id))
      .filter((key) => key.method === PASSWORD_METHOD && key.email !== null)
      .sort((a, b) => a.id - b.id)
    return keys.find((key) => key.provenAt === null) ?? keys[0] ?? null
  }

  /**
   * The stored form of a verification code. Binding the user id and the address means a code
   * issued for one user never proves an address for another, and never matches a reset.
   */
  function verificationHash(userId: number, email: string, code: string): Promise<string> {
    return sha256Hex(`${PASSWORD_VERIFY_PURPOSE}\n${userId}\n${email}\n${code}`)
  }

  /** A new, unproven sign-up key: an address key by default, an address-free one otherwise. */
  function signUpKey(subject: string, secret: string): NewAuthKey {
    if (!customSubject) return passwordKey(subject, secret, null)
    return { method: PASSWORD_METHOD, subject, email: null, secret, provenAt: null }
  }

  /**
   * Replaces a key's secret only while it is still `verified`, the hash a password was just checked
   * against, so a change or reset that landed since is kept. false when the key is gone or its
   * secret changed. A store without `replaceKeySecret` (optional until 2.0) writes by id instead.
   */
  function replaceVerifiedSecret(
    keyId: number,
    verified: string,
    secret: string,
  ): Promise<boolean> {
    if (store.replaceKeySecret) return store.replaceKeySecret(keyId, verified, secret)
    return store.updateKeySecret(keyId, secret)
  }

  /** Checks the password with exactly one hash verification. See {@link PasswordSignIn.checkCredentials}. */
  async function checkCredentials(
    { email: rawEmail, password }: PasswordCredentials,
  ): Promise<CheckedCredentials> {
    const subject = toSubject(rawEmail)
    const key = subject === null ? null : await store.findKey(PASSWORD_METHOD, subject)
    // Exactly one verification on every path: the key's own hash, or the dummy one.
    const stored = key?.secret ?? await dummyHash
    const check = await hasher.verify(password, stored)
    if (key === null || key.secret === null || !check.valid) {
      throw new PasswordSignInError("invalid-credentials")
    }
    const user = await liveUser(key.userId)
    if (!user) throw new PasswordSignInError("invalid-credentials")
    // The password was checked against `key.secret`; a change since then makes it no longer this
    // key's, so the sign-in is refused rather than the change undone.
    let checked = key.secret
    if (check.needsRehash) {
      const rehashed = await hasher.hash(password)
      if (!(await replaceVerifiedSecret(key.id, key.secret, rehashed))) {
        throw new PasswordSignInError("invalid-credentials")
      }
      checked = rehashed
    }
    // A key deleted, or its password changed, since it was read no longer signs anyone in: the
    // same refusal as a wrong password, not the `conflict` that `reloadKey` throws.
    const current = await store.findKeyById(key.id)
    if (current?.secret !== checked) throw new PasswordSignInError("invalid-credentials")
    return { user, key: current }
  }

  return {
    async signUp({ email: rawEmail, password, device }) {
      const subject = toSubject(rawEmail)
      if (subject === null) throw new PasswordSignInError("invalid-email")
      const secret = await hashNewPassword(password)
      // Only an address can be owned; a custom subject is never one.
      if (!customSubject && await store.findUserIdByProvenEmail(subject) !== null) {
        throw new PasswordSignInError("email-taken")
      }
      let created: { user: AuthUser; key: AuthKey }
      try {
        created = await store.createUserWithKey(signUpKey(subject, secret))
      } catch (error) {
        if (error instanceof AuthConflictError) throw new PasswordSignInError("email-taken")
        throw error
      }
      return await signInWith(created.user, created.key, device)
    },

    async signIn(input) {
      const { user, key } = await checkCredentials(input)
      const result = await signInWith(user, key, input.device)
      // A change or reset that landed while this session was being made may have signed the
      // user's other sessions out before it existed, so it is checked again and ended too.
      if ((await store.findKeyById(key.id))?.secret !== key.secret) {
        await sessions.signOut(result.session.cookieValue)
        throw new PasswordSignInError("invalid-credentials")
      }
      return result
    },

    checkCredentials,

    // One implementation for both overloads. `SignInResult` has every field of
    // `CheckedCredentials`, so the declared return type covers the keeping-sessions answer too.
    async changePassword(
      input: ChangePasswordInput | ChangePasswordKeepingSessionsInput,
    ): Promise<SignInResult> {
      const { userId, currentPassword, newPassword } = input
      const secret = await hashNewPassword(newPassword)
      const user = await liveUser(userId)
      const keys = user ? await store.listKeys(user.id) : []
      // The key the current password matches, and the hash it was checked against.
      let matched: { id: number; secret: string } | null = null
      for (const key of keys) {
        if (key.method !== PASSWORD_METHOD || key.secret === null) continue
        if ((await hasher.verify(currentPassword, key.secret)).valid) {
          matched = { id: key.id, secret: key.secret }
          break
        }
      }
      if (!user || !matched) throw new PasswordSignInError("invalid-credentials")
      if (!(await replaceVerifiedSecret(matched.id, matched.secret, secret))) {
        throw new PasswordSignInError("invalid-credentials")
      }
      const key = await reloadKey(matched.id)
      // Only the literal `true` keeps the sessions: any other value signs the others out.
      if (input.keepSessions === true) return { user, key } as SignInResult
      return await replaceSessions(user, key, input.device)
    },

    async requestReset({ email: rawEmail }) {
      requireAddressSubjects("requestReset")
      const email = requireEmail(rawEmail)
      const code = randomBase64Url(RESET_CODE_BYTES)
      const issuedAt = now()
      const expiresAt = new Date(issuedAt.getTime() + ttlMs)
      await store.issueChallenge({
        purpose: PASSWORD_RESET_PURPOSE,
        subject: `${await resetAddressPrefix(email)}${await resetCodeDigest(email, code)}`,
        secretHash: await sha256Hex(code),
        expiresAt,
        now: issuedAt,
      })
      return { email, code, expiresAt }
    },

    async completeReset({ email: rawEmail, code, newPassword, device }) {
      requireAddressSubjects("completeReset")
      const email = requireEmail(rawEmail)
      // The length rule is checked before the guess is spent, so a too-short password does not
      // consume a matching code. The hash itself waits for a matching code, so a wrong code costs
      // no hash. Timing then tells a match from a miss, which the answer tells anyway.
      checkNewPassword(newPassword)
      if (typeof code !== "string" || code.length === 0) {
        throw new PasswordSignInError("invalid-code")
      }
      const at = now()
      const prefix = await resetAddressPrefix(email)
      const codeDigest = await resetCodeDigest(email, code)
      const secretHash = await sha256Hex(code)
      const attempt = (subject: string) =>
        store.attemptChallenge({
          purpose: PASSWORD_RESET_PURPOSE,
          subject,
          secretHash,
          maxAttempts,
          now: at,
        })
      let outcome = await attempt(`${prefix}${codeDigest}`)
      // A code issued by 1.82 or earlier has the bare code digest as its subject. Such a row expires
      // within `resetTtlMinutes` (one day at most), after which this second lookup finds nothing.
      if (outcome === ChallengeOutcome.Missing) outcome = await attempt(codeDigest)
      if (outcome === ChallengeOutcome.LockedOut) throw new PasswordSignInError("locked-out")
      if (outcome !== ChallengeOutcome.Matched) throw new PasswordSignInError("invalid-code")
      // Hash before cancelling anything: a hasher that throws must leave the address's other codes
      // working, or the person is left with no code at all.
      const secret = await hashNewPassword(newPassword)
      // The code is spent: cancel the address's other reset codes. A store without the optional
      // method leaves them working until they expire.
      await store.deleteChallenges?.(PASSWORD_RESET_PURPOSE, prefix)

      const key = await store.findKey(PASSWORD_METHOD, email)
      if (!key) throw new PasswordSignInError("no-account")
      const owner = await store.findUserIdByProvenEmail(email)
      try {
        if (owner === key.userId) {
          // The key's own user owns the address: keep the key, prove it if it is not yet, then set
          // the secret, so a refused proof changes nothing.
          const user = await liveUser(key.userId)
          if (!user) throw new PasswordSignInError("no-account")
          if (key.provenAt === null) await store.proveKey(key.id, at)
          await store.updateKeySecret(key.id, secret)
          return await replaceSessions(user, await reloadKey(key.id), device)
        }
        // The key is an unproven claim by someone who does not own the address. A proven insert
        // deletes it in the same write and puts the password on the owner's account, or on a new
        // one when nobody owns the address yet.
        if (owner !== null) {
          const user = await liveUser(owner)
          if (!user) throw new PasswordSignInError("no-account")
          const added = await store.addKey(owner, passwordKey(email, secret, at))
          return await replaceSessions(user, added, device)
        }
        const created = await store.createUserWithKey(passwordKey(email, secret, at))
        return await replaceSessions(created.user, created.key, device)
      } catch (error) {
        if (error instanceof AuthConflictError) throw new PasswordSignInError("conflict")
        throw error
      }
    },

    async requestVerification({ userId }) {
      requireAddressSubjects("requestVerification")
      const key = await verificationKey(userId)
      if (!key || key.email === null) throw new PasswordSignInError("no-account")
      if (key.provenAt !== null) return null
      const code = randomBase64Url(RESET_CODE_BYTES)
      const issuedAt = now()
      const expiresAt = new Date(issuedAt.getTime() + ttlMs)
      await store.issueChallenge({
        purpose: PASSWORD_VERIFY_PURPOSE,
        subject: key.email,
        secretHash: await verificationHash(key.userId, key.email, code),
        expiresAt,
        now: issuedAt,
      })
      return { email: key.email, code, expiresAt }
    },

    async completeVerification({ userId, code }) {
      requireAddressSubjects("completeVerification")
      const key = await verificationKey(userId)
      if (!key || key.email === null) throw new PasswordSignInError("no-account")
      if (typeof code !== "string" || code.length === 0) {
        throw new PasswordSignInError("invalid-code")
      }
      const at = now()
      const outcome = await store.attemptChallenge({
        purpose: PASSWORD_VERIFY_PURPOSE,
        subject: key.email,
        secretHash: await verificationHash(key.userId, key.email, code),
        maxAttempts,
        now: at,
      })
      if (outcome === ChallengeOutcome.LockedOut) throw new PasswordSignInError("locked-out")
      if (outcome !== ChallengeOutcome.Matched) throw new PasswordSignInError("invalid-code")
      try {
        return await store.proveKey(key.id, at)
      } catch (error) {
        // Another user proved the address, or the key was deleted, since it was looked up.
        if (error instanceof AuthConflictError || error instanceof RangeError) {
          throw new PasswordSignInError("conflict")
        }
        throw error
      }
    },
  }
}

/**
 * The challenge subject of a reset code is {@link resetAddressPrefix} followed by
 * {@link resetCodeDigest}: 129 characters. Every `requestReset` opens a challenge of its own, so a
 * stranger who asks for codes or guesses wrong never replaces, counts against or locks the code the
 * person received. A wrong code reaches no challenge at all, and a 256-bit code cannot be guessed,
 * so no guess counter is needed. The address part lets a successful reset delete the address's
 * other codes (`AuthStore.deleteChallenges`) without knowing them.
 *
 * Up to 1.82 the subject was the code digest alone (64 hex characters); `completeReset` still
 * looks those up. Older still, the subject was the address, which never matches either form.
 */
async function resetAddressPrefix(email: string): Promise<string> {
  return `${await sha256Hex(`${PASSWORD_RESET_PURPOSE}\naddress\n${email}`)}.`
}

/** The code half of a reset challenge's subject. See {@link resetAddressPrefix}. */
function resetCodeDigest(email: string, code: string): Promise<string> {
  return sha256Hex(`${PASSWORD_RESET_PURPOSE}\nsubject\n${email}\n${code}`)
}
