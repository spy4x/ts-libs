/**
 * Sign-in with a one-time code sent by email.
 *
 * `requestCode` issues a guess-counted challenge for the normalised address and hands the raw code
 * to the app's `sendCode`. `verifyCode` checks one guess; on a match it signs the person in to the
 * account that owns the address, or creates one, and never deletes the login method: the key stays,
 * so the same person signs in again with the next code and no second account is created.
 *
 * Who a matched code signs in:
 *
 * 1. The email-code key for the address, proven again with `proveKey`, when its user owns the
 *    address. `proveKey` also deletes any unproven claim another user registered on it since.
 * 2. Otherwise the user who owns the proven address, through a new proven email-code key.
 * 3. Otherwise a new user with a proven email-code key.
 *
 * An email-code key whose user does not own the address is an unproven claim somebody registered
 * without receiving mail there. It is never proven for its user, because that would sign the
 * mailbox owner in to the account of whoever registered it. Cases 2 and 3 write a proven key, which
 * deletes such a claim in the same write.
 *
 * `proveAddress` is the other way to use a code: a signed-in user proves an address for their own
 * account, and no user is created. A person who signed up with a password (an unproven key) calls
 * it to keep that account: the password key becomes proven, the user owns the address, and a later
 * code sign-in or password reset lands in the same user. Without it, `verifyCode` for that address
 * creates a new user and evicts the unproven password key.
 *
 * `proveAddress` on the sign-in provider uses the sign-in code that `requestCode` sends, which is
 * bound to the address alone: anyone can spend that code's guesses by guessing for the address. A
 * signed-in user who proves an address for their own account should use {@link createEmailProof}
 * instead. Its codes are bound to the user and the address, each pair keeps its own guess counter,
 * and it needs no session manager.
 *
 * **Bind the sign-in code to the browser that asked for it.** A code from `requestCode` is bound to
 * the address alone, so anyone who knows the address can send five wrong codes, lock its challenge,
 * and keep it locked by asking for a new code before it expires: the owner cannot sign in with a
 * code for as long as that goes on. To close this, the app does three things:
 *
 * 1. Its route that sends a code calls `requestBoundCode` instead of `requestCode`, and never
 *    `requestCode`.
 * 2. It keeps the returned value in the browser that asked, in a cookie that is `HttpOnly`, `Secure`
 *    and `SameSite=Lax` and lives as long as the code. The value never goes into the mail.
 * 3. Its route that checks a code reads that cookie and passes it as `binding` in the options of
 *    `verifyCode`, always: an empty string when the cookie is missing, never `undefined`.
 *
 * Each `requestBoundCode` then opens a challenge of its own, with its own code and guess counter,
 * which only a caller holding its binding can reach. A stranger's wrong codes count against the
 * challenge the stranger opened, or against none, and the owner's own five wrong codes still lock
 * the owner's challenge. An app that keeps calling `requestCode` keeps the behaviour above.
 *
 * **Rate-limit the route that asks for a code.** This module limits guesses per challenge, not how
 * often a code is asked for. With `requestCode`, every new code moves the expiry of a locked
 * challenge; with `requestBoundCode`, every call opens a new challenge with a full set of guesses
 * and one more row in the store until it expires. Put two budgets in front of that route, each its
 * own `createRateLimitMiddleware` from `@spy4x/platform/rate-limit` (one middleware takes one
 * limiter). A tight one keyed by the client's network,
 * `clientIpBucket(clientIp(...), { ipv6Prefix: 48 })` from `@spy4x/platform/rate-limit`, so one
 * client cannot flood a mailbox or walk through many addresses: keyed by the bare address, a
 * stranger with one IPv6 /64 would rotate addresses and get a fresh budget each time. And a
 * separate, looser one keyed by the normalised address (`normalizeEmail` of the submitted value),
 * which caps the mail and the guesses one address can draw from many clients. Never a limiter
 * keyed by the address alone: a stranger who knows the address spends its whole budget in a few
 * requests, and the owner's own request is refused for the rest of the window, every window. The
 * per-client budget in front does not make that lock-out impossible; it raises how many networks
 * a stranger needs to drain the per-address budget. Rate-limit the route that calls `verifyCode`
 * by the same `clientIpBucket(clientIp(...), { ipv6Prefix: 48 })` key too, for the same reason.
 * For {@link createEmailProof}, key the
 * `requestCode` limiters by the user id and by the normalised target address, so a signed-in user
 * can neither flood one mailbox nor walk through many.
 *
 * **Both sign-in routes are `POST` and refuse a cross-site request.** The routes that call
 * `requestBoundCode` and `verifyCode` run before any session exists, so no `SameSite` session
 * cookie protects them. Left open, another page can make the victim's browser ask for a new code,
 * which replaces the binding cookie so the code the victim was about to type is refused; and a code
 * checked on a `GET` lets another page sign the victim in to the attacker's account. Mount
 * `createSameOriginMutationGuard` from `@spy4x/server/http/same-origin` on both, with
 * `requireSessionCookie: false`, since no session cookie exists yet.
 *
 * **Delete expired challenges on a schedule.** The Postgres store does not remove a challenge when
 * it expires, and every `requestBoundCode` adds one. An app on the Postgres store runs
 * `DELETE FROM auth_challenges WHERE expires_at <= now() - interval '5 minutes'` from a scheduled
 * job (hourly is plenty), or the table grows by one row per code for ever. The margin is for clock
 * skew: the store compares expiry with the app's clock and the `DELETE` with the database's, so
 * without it a database clock that runs ahead deletes a live challenge seconds early.
 *
 * Binding a code to the browser stops a stranger from locking the owner out; it does not stop a
 * phished code. A person who types their code into an attacker's page signs the attacker in,
 * because the attacker's browser is the one that asked for it.
 *
 * `createEmailCodeSignIn`, `EmailCodeError`, `EmailCodeErrorReason`, `EMAIL_CODE_METHOD`,
 * `EMAIL_CODE_PURPOSE`, `EMAIL_CODE_BYTES`, `DEFAULT_CODE_TTL_MINUTES`, `DEFAULT_CODE_MAX_ATTEMPTS`,
 * `EmailCodeSignIn`, `EmailCodeSignInDeps`, `VerifyCodeOptions`.
 *
 * Sign-in with a one-time code sent by email. `requestCode(email)` issues a guess-counted
 * challenge and hands the raw code to the app's `sendCode`; `requestBoundCode(email)` does the same
 * for a code only the browser that asked can spend, and is the one a sign-in page should call (see
 * "Bind the code to the browser that asked for it" below); `verifyCode(email, code)` checks one guess
 * and, on a match, signs the person in and creates a session; `proveAddress(userId, email, code)`
 * checks one guess and proves the address for a user who is already signed in. Refusals are `EmailCodeError`s with a
 * fixed message per `reason`, which never echoes the input.
 *
 * ```ts
 * import type { ProviderDeps } from "@spy4x/server/auth"
 * import { createEmailCodeSignIn } from "@spy4x/server/auth/email-code"
 *
 * declare const store: ProviderDeps["store"], sessions: ProviderDeps["sessions"]
 * declare const mailer: { send(to: string, text: string): Promise<void> }
 * declare const email: string, typedCode: string, userId: number
 *
 * const codes = createEmailCodeSignIn({
 *   store,
 *   sessions,
 *   sendCode: (email, code) => mailer.send(email, `Your sign-in code: ${code}`),
 * })
 *
 * await codes.requestCode(email)
 * const { session } = await codes.verifyCode(email, typedCode)
 *
 * // A signed-in user proves their own address; userId comes from the validated session.
 * await codes.proveAddress(userId, email, typedCode)
 * ```
 *
 * ## What it does
 *
 * **A code login never deletes the login method.** A matched code signs in, in this order:
 *
 * 1. The email-code key for the address, proven again with `proveKey`, when its user owns the address.
 *    Every repeat login takes this path, so the same person keeps one key and one account.
 * 2. Otherwise the user who owns the proven address, through a new proven email-code key.
 * 3. Otherwise a new user with a proven email-code key.
 *
 * An email-code key whose user does not own the address is an unproven claim made without receiving
 * mail there. It is never proven for its user, because that would sign the mailbox owner in to the
 * account of whoever registered it; the proven write of path 2 or 3 deletes it instead.
 *
 * **A signed-in user proves an address without changing accounts.** `proveAddress(userId, email,
 * code)` checks the code exactly as `verifyCode` does, then proves every key of that user that carries
 * the address with `proveKey`, or adds a proven email-code key when none does. It creates no user and
 * no session. This is the step a password sign-up needs: the unproven password key becomes proven, the
 * user owns the address, and a later password sign-in, code sign-in or reset lands in the same user.
 * Without it, `verifyCode` for that address creates a new user and evicts the unproven key.
 *
 * - The code is the same one `requestCode` sends, under the same challenge: it is bound to the
 *   address, not to a user. The session proves who asks and the code proves the mailbox, and a code
 *   works once, so it only ever serves the person who received it. Binding it to a user as well would
 *   add nothing: a person who hands their code to someone else has already handed over a sign-in by
 *   `verifyCode`.
 * - Another user owning the address is refused with the store's `AuthConflictError("email-owned")`,
 *   checked only after the code matched, so the answer never tells someone without the code that the
 *   address is taken. Every other user's unproven claim to the address is deleted.
 * - An address the user already owns is a success that writes nothing.
 * - A soft-deleted user answers `account-deleted` and an unknown id throws a `RangeError`, both before
 *   a guess is spent.
 * - The returned keys carry `secret`, a password hash for a password key. Keep them on the server and
 *   never put them in a response body. Several keys are proven with one `proveKey` each, not in one
 *   transaction; a retry with a new code finishes a run that failed part-way.
 *
 * The route that calls `proveAddress` must:
 *
 * 1. **Take `userId` from the validated session, never from the request.** A user id from the body
 *    would let anyone prove an address onto any account.
 * 2. **Be a state-changing `POST` protected against cross-site submission.** The session cookie of
 *    `@spy4x/server/sign-in` is `SameSite=Lax`, which keeps it off a cross-site `POST`, so a
 *    POST-only route is covered. An app that authenticates with a bearer token instead needs its own
 *    check.
 * 3. **Show which account is signed in before asking for the code.** Someone can sign a victim in to
 *    the attacker's own account (login CSRF); a victim who then types a code would prove their
 *    address onto the attacker's account.
 * 4. **Pass the address it means to verify.** An `email` taken from the form lets a signed-in user
 *    attach any address they receive mail at as a new sign-in method. An app that means "verify the
 *    address on file" passes the address of the user's key instead.
 *
 * **Bind the code to the browser that asked for it.** A code from `requestCode` is bound to the
 * address alone. Anyone who knows the address can send five wrong codes, lock its challenge, and keep
 * it locked by asking for a new code before it expires, so the owner cannot sign in with a code for as
 * long as that goes on. `requestBoundCode` closes this. The app does five things:
 *
 * 1. Its route that sends a code calls `requestBoundCode`, and never `requestCode`.
 * 2. It keeps the returned binding in the browser that asked, in a cookie that is `HttpOnly`, `Secure`
 *    and `SameSite=Lax` and lives as long as the code. The binding never goes into the mail. The
 *    library sets no cookie: the name, the path and the framework are the app's.
 * 3. Its route that checks a code reads the cookie and always passes it as `binding`: an empty string
 *    when the cookie is missing, never `undefined`.
 * 4. Both routes are `POST` and refuse a cross-site request with `createSameOriginMutationGuard`
 *    from `@spy4x/server/http/same-origin`, `requireSessionCookie: false`.
 * 5. A scheduled job deletes expired challenges:
 *    `DELETE FROM auth_challenges WHERE expires_at <= now() - interval '5 minutes'`, the margin
 *    covering a database clock that runs ahead of the app's.
 *
 * ```ts
 * import type { Context } from "hono"
 * import { getCookie, setCookie } from "hono/cookie"
 * import type { EmailCodeSignIn } from "@spy4x/server/auth/email-code"
 *
 * declare const codes: Required<EmailCodeSignIn> // from createEmailCodeSignIn, as above
 * declare const c: Context, email: string, typedCode: string
 *
 * const binding = await codes.requestBoundCode(email)
 * setCookie(c, "code_binding", binding, {
 *   httpOnly: true,
 *   secure: true,
 *   sameSite: "Lax",
 *   maxAge: 10 * 60,
 * })
 *
 * // Later, in the route that checks the code:
 * const { session } = await codes.verifyCode(email, typedCode, {
 *   binding: getCookie(c, "code_binding") ?? "",
 * })
 * ```
 *
 * - Each `requestBoundCode` opens a challenge of its own, with its own code and guess counter, next to
 *   any other live code for the address. A stranger's request never replaces the person's code, and a
 *   stranger's wrong codes count against the challenge the stranger opened, or against none. The
 *   person's own five wrong codes still lock the person's challenge; a new request from their browser
 *   then gives them a new code.
 * - The binding is 32 random bytes as base64url. The store keeps only a digest of the address and the
 *   binding, as the challenge's subject, so neither the binding nor the address is in the row.
 * - `verifyCode` with a `binding` that is not one (the empty string, a wrong length) answers `no-code`
 *   and counts nothing. `verifyCode` without `binding` only ever reaches a code from `requestCode`.
 * - The person must open the code in the browser they asked from. A code typed into another browser
 *   or device answers `no-code`.
 * - It does not stop a phished code: on an attacker's page, the attacker's browser asked for it.
 * - `proveAddress` on this provider does not take a bound code; a signed-in user proves an address
 *   with `createEmailProof`.
 * - An app that still calls `requestCode` anywhere keeps the lock-out for the codes sent there.
 *
 * **Asking again never buys more guesses of one challenge.** A new code from `requestCode` replaces a
 * live one and keeps its guess counter. A new code from `requestBoundCode` is a new challenge with a
 * full set of guesses, so the limiter on that route is what bounds the guesses at an address's codes.
 * A code is 6 random bytes (8 base64url characters, case-sensitive), valid 10 minutes and for 5
 * guesses by default; surrounding whitespace in the typed code is ignored. The stored hash binds the
 * address, so one digest never stands for the same code at two addresses.
 *
 * **A deleted owner is refused before any key is written.** When the address's owner is
 * soft-deleted, `verifyCode` answers `account-deleted` and adds or proves no key, whichever method the
 * owner signed in with.
 *
 * **The same answer with or without an account.** `requestCode` issues a code for every address
 * `normalizeEmail` accepts and refuses nothing else. `sendCode` receives the normalised address; if it
 * rejects, the rejection reaches the caller and the code is already issued.
 *
 * ## What it does not do
 *
 * - **It does not rate-limit, and that is the caller's job.** It limits guesses per challenge, not how
 *   often a code is asked for. Every new code from `requestCode` moves the expiry of a locked
 *   challenge, and every `requestBoundCode` opens a new challenge with a full set of guesses and adds
 *   one row to `auth_challenges`, which in the Postgres store stays after it expires until the app
 *   deletes it. Put two `createRateLimitMiddleware`s from `@spy4x/platform/rate-limit` in front of
 *   the route that asks for a code: a tight budget keyed by
 *   `clientIpBucket(clientIp(...), { ipv6Prefix: 48 })` and a separate, looser one keyed by the
 *   normalised address, never the per-address one alone (a stranger would spend the owner's budget;
 *   the per-client one only raises how many networks that takes). Put one keyed by the same
 *   `clientIpBucket` key in front of the `verifyCode` and `proveAddress` routes. The guess counter
 *   of a code from `requestCode` is per address and shared by `verifyCode` and `proveAddress`. No
 *   limiter is built in: the client address exists only in the HTTP layer, and a built-in one
 *   would force a choice of store into the provider.
 * - **It does not retry a race.** When another sign-in for the same address writes between the lookup
 *   and the write, `verifyCode` throws the store's `AuthConflictError`; the code is used by then, and a
 *   new code succeeds. The same error is thrown on every verification when an email-code key for the
 *   address that the owner does not hold carries no `email`, because the proven write cannot evict
 *   it. This provider never writes such a key.
 * - **It does not write the mail.** Sender, text and transport are the app's, inside `sendCode`.
 *
 * @module
 */

import { randomBase64Url, sha256Hex } from "@spy4x/platform/tokens"
import { systemClock } from "@spy4x/platform/universal/time"
import { SecondFactorStatus, type SessionDevice } from "../sign-in/mod.ts"
import {
  AuthConflictError,
  type AuthKey,
  type AuthUser,
  ChallengeOutcome,
  normalizeEmail,
} from "./model.ts"
import type { Clock } from "@spy4x/platform/universal/time"
import { positiveInteger } from "./input.ts"
import type { ProviderDeps, SignInResult } from "./provider.ts"
import type { AuthStore } from "./store.ts"

/** The `AuthKey.method` of an email-code key. Its subject and email are the normalised address. */
export const EMAIL_CODE_METHOD = "email-code"

/** The challenge purpose `requestCode` issues and `verifyCode` checks. */
export const EMAIL_CODE_PURPOSE = "email-code"

/** The challenge purpose {@link createEmailProof} issues and checks. */
export const EMAIL_PROOF_PURPOSE = "email-proof"

/** Random bytes in a code: 48 bits, rendered as 8 base64url characters. */
export const EMAIL_CODE_BYTES = 6

/** Default lifetime of a code. */
export const DEFAULT_CODE_TTL_MINUTES = 10

/** Default number of guesses one challenge allows. */
export const DEFAULT_CODE_MAX_ATTEMPTS = 5

/** Why {@link EmailCodeSignIn} refused a request. */
export type EmailCodeErrorReason =
  /** The address is not one `normalizeEmail` accepts. */
  | "invalid-email"
  /** The code did not match (a compared guess was counted), or was not a string (nothing was
   * compared). */
  | "wrong-code"
  /** The code has used up its guesses. Nothing was compared. */
  | "locked-out"
  /** No live code for this address, or for this address and binding: never asked for, already
   * used, or expired. */
  | "no-code"
  /** The code matched, but the account it belongs to is deleted. */
  | "account-deleted"

/** Thrown by {@link EmailCodeSignIn}. The message is fixed per reason and never echoes input. */
export class EmailCodeError extends Error {
  /** Why the call was refused. */
  readonly reason: EmailCodeErrorReason

  /** An error for `reason`, with a message naming it. */
  constructor(reason: EmailCodeErrorReason) {
    super(ERROR_MESSAGES[reason])
    this.name = "EmailCodeError"
    this.reason = reason
  }
}

const ERROR_MESSAGES: Record<EmailCodeErrorReason, string> = {
  "invalid-email": "the email address is not valid",
  "wrong-code": "the code is not correct",
  "locked-out": "too many wrong codes; ask for a new code later",
  "no-code": "no valid code for this address; ask for a new one",
  "account-deleted": "this account is deleted",
}

/** What {@link createEmailCodeSignIn} needs from the app, on top of {@link ProviderDeps}. */
export interface EmailCodeSignInDeps extends ProviderDeps {
  /**
   * Sends `code` to `email`, the normalised address. The app owns the mail: its sender, its text and
   * its transport. A rejection reaches the caller of `requestCode`; the code is already issued then.
   */
  sendCode(email: string, code: string): Promise<void>
  /** How long a code stays valid, in whole minutes. Defaults to {@link DEFAULT_CODE_TTL_MINUTES}. */
  codeTtlMinutes?: number
  /** Guesses one challenge allows. Defaults to {@link DEFAULT_CODE_MAX_ATTEMPTS}. */
  maxAttempts?: number
}

/** Options of {@link EmailCodeSignIn.verifyCode}. */
export interface VerifyCodeOptions {
  /** What the new session shows in the user's list of signed-in devices. */
  device?: SessionDevice
  /**
   * The value {@link EmailCodeSignIn.requestBoundCode} returned to this browser. With it, the guess
   * is checked against, and counted on, the challenge that call opened and no other. Any other
   * string, the empty one included, answers `no-code` and counts nothing. Left out, the guess goes
   * to the challenge `requestCode` issued for the address.
   */
  binding?: string
}

/** The email-code sign-in provider. */
export interface EmailCodeSignIn {
  /**
   * Issues a new code for the address and sends it. A code asked for while an earlier one is live
   * replaces it and keeps its guess counter, so asking again never buys more guesses. The outcome
   * is the same whether or not the address has an account.
   *
   * @throws {EmailCodeError} `invalid-email` when `normalizeEmail` rejects the address.
   */
  requestCode(email: string): Promise<void>
  /**
   * Issues a code that only the browser that asked for it can spend, and sends it. Each call opens
   * a challenge of its own, with its own guess counter, next to any other live code for the
   * address, and returns the challenge's binding: 32 random bytes as base64url. Keep it in that
   * browser (see the module documentation) and pass it to `verifyCode` as `binding`. Wrong codes
   * sent without it, or with another one, never reach this challenge. The outcome is the same
   * whether or not the address has an account.
   *
   * Optional in the interface only so that an app's test double without it still compiles; the
   * provider {@link createEmailCodeSignIn} returns always has it.
   *
   * @throws {EmailCodeError} `invalid-email` when `normalizeEmail` rejects the address.
   */
  requestBoundCode?(email: string): Promise<string>
  /**
   * Checks one guess and, on a match, signs in and creates a session. Surrounding whitespace in the
   * code is ignored.
   *
   * @throws {EmailCodeError} `invalid-email`, `wrong-code`, `locked-out`, `no-code`, or
   *     `account-deleted`.
   * @throws {AuthConflictError} When another sign-in for the same address wrote first (a new code
   *     then succeeds), or an email-code key for the address carries no `email` and so cannot be
   *     evicted.
   */
  verifyCode(email: string, code: string, options?: VerifyCodeOptions): Promise<SignInResult>
  /**
   * Proves `email` for the signed-in user `userId` with a code from `requestCode`, and creates no
   * user and no session. On a match, every key of the user that carries the address is proven with
   * `proveKey`; when none does, a proven email-code key is added to the user. The user keeps their
   * id and keys and becomes the owner of the address, and every other user's unproven claim to it
   * is deleted. An address the user already owns is a success that writes nothing.
   *
   * Prefer {@link createEmailProof} for this: the code here is the sign-in code, and anyone may
   * spend its guesses by guessing for the address, so another account can lock the owner out.
   *
   * The code is the one `requestCode` sends for sign-in: it is bound to the address, not to a user.
   * A code from `requestBoundCode` is not accepted here.
   * The session proves who asks and the code proves the mailbox, so a code only ever works for the
   * person who received it, once. Take `userId` from a validated session, never from the request.
   *
   * Several keys that carry the address are proven with one `proveKey` each, not in one
   * transaction. A failure part-way leaves some proven; calling again with a new code finishes the
   * rest.
   *
   * @returns The user's keys that carry the address, all proven, sorted by id. They carry `secret`
   *     (a password hash for a password key): keep them on the server, never in a response body.
   * @throws {EmailCodeError} `invalid-email`, `wrong-code`, `locked-out`, `no-code`, or
   *     `account-deleted` when the user is soft-deleted (checked before a guess is spent).
   * @throws {AuthConflictError} `email-owned` when another user owns the address; the code is used
   *     by then. `key-exists` when an email-code key for the address carries no `email`.
   * @throws {RangeError} When no user has the id `userId`. No guess is spent.
   * @deprecated Use {@link createEmailProof}: its codes are bound to the user, so another account
   *     cannot spend them.
   */
  proveAddress(userId: number, email: string, code: string): Promise<AuthKey[]>
}

/**
 * Creates the email-code sign-in provider.
 *
 * @throws {RangeError} When `codeTtlMinutes` or `maxAttempts` is not a positive integer.
 */
export function createEmailCodeSignIn(deps: EmailCodeSignInDeps): Required<EmailCodeSignIn> {
  const ttlMinutes = positiveInteger(
    deps.codeTtlMinutes ?? DEFAULT_CODE_TTL_MINUTES,
    "codeTtlMinutes",
  )
  const maxAttempts = positiveInteger(deps.maxAttempts ?? DEFAULT_CODE_MAX_ATTEMPTS, "maxAttempts")
  const clock = deps.clock ?? systemClock
  const { store, sessions } = deps

  /** Issues a code for `address` under the challenge `subject`, and sends it. */
  async function issue(address: string, subject: string): Promise<void> {
    const now = new Date(clock.now())
    const code = randomBase64Url(EMAIL_CODE_BYTES)
    await store.issueChallenge({
      purpose: EMAIL_CODE_PURPOSE,
      subject,
      secretHash: await hashCode(address, code),
      expiresAt: new Date(now.getTime() + ttlMinutes * 60_000),
      now,
    })
    await deps.sendCode(address, code)
  }

  return {
    async requestCode(email: string): Promise<void> {
      const address = requireEmail(email)
      await issue(address, address)
    },

    async requestBoundCode(email: string): Promise<string> {
      const address = requireEmail(email)
      const binding = randomBase64Url(EMAIL_CODE_BINDING_BYTES)
      await issue(address, await boundSubject(address, binding))
      return binding
    },

    async verifyCode(
      email: string,
      code: string,
      options?: VerifyCodeOptions,
    ): Promise<SignInResult> {
      const address = requireEmail(email)
      if (typeof code !== "string") throw new EmailCodeError("wrong-code")
      const binding = options?.binding
      const now = new Date(clock.now())
      const outcome = await store.attemptChallenge({
        purpose: EMAIL_CODE_PURPOSE,
        subject: binding === undefined ? address : await boundSubject(address, binding),
        secretHash: await hashCode(address, code.trim()),
        maxAttempts,
        now,
      })
      if (outcome !== ChallengeOutcome.Matched) throw new EmailCodeError(refusalOf(outcome))

      const { user, key } = await signInKey(store, address, now)
      const secondFactor = deps.secondFactorFor
        ? await deps.secondFactorFor(user)
        : SecondFactorStatus.NotRequired
      const session = await sessions.create(
        { userId: user.id, keyId: key.id, secondFactor },
        options?.device,
      )
      return { user, key, session }
    },

    async proveAddress(userId: number, email: string, code: string): Promise<AuthKey[]> {
      const address = requireEmail(email)
      if (typeof code !== "string") throw new EmailCodeError("wrong-code")
      const user = await store.findUser(userId)
      if (user === null) throw new RangeError(`no auth user with id ${userId}`)
      if (user.deletedAt !== null) throw new EmailCodeError("account-deleted")
      const now = new Date(clock.now())
      const outcome = await store.attemptChallenge({
        purpose: EMAIL_CODE_PURPOSE,
        subject: address,
        secretHash: await hashCode(address, code.trim()),
        maxAttempts,
        now,
      })
      if (outcome !== ChallengeOutcome.Matched) throw new EmailCodeError(refusalOf(outcome))
      return await proveFor(store, user.id, address, now)
    },
  }
}

/** What {@link createEmailProof} needs from the app. */
export interface EmailProofDeps {
  /** Users, keys and challenges. */
  store: AuthStore
  /**
   * Sends `code` to `email`, the normalised address. A rejection reaches the caller of
   * `requestCode`; the code is already issued then.
   */
  sendCode(email: string, code: string): Promise<void>
  /** The time source. Defaults to the system clock. */
  clock?: Clock
  /** How long a code stays valid, in whole minutes. Defaults to {@link DEFAULT_CODE_TTL_MINUTES}. */
  codeTtlMinutes?: number
  /** Guesses one code allows. Defaults to {@link DEFAULT_CODE_MAX_ATTEMPTS}. */
  maxAttempts?: number
}

/**
 * Codes a signed-in user proves an address with, for their own account. Unlike the sign-in code,
 * each code is bound to the user and the address: two users proving the same address hold two
 * separate codes with separate guess counters, so one user's wrong guesses never spend another's
 * code. It creates no user and no session.
 */
export interface EmailProof {
  /**
   * Issues a new code for `userId` and the address, and sends it. A code asked for while an earlier
   * one for the same user and address is live replaces it and keeps its guess counter.
   *
   * @throws {EmailCodeError} `invalid-email`, or `account-deleted` when the user is soft-deleted.
   * @throws {RangeError} When no user has the id `userId`. Nothing is issued or sent.
   */
  requestCode(userId: number, email: string): Promise<void>
  /**
   * Checks one guess of a code from `requestCode` for the same user and address and, on a match,
   * proves the address for the user exactly as {@link EmailCodeSignIn.proveAddress} does. Take
   * `userId` from a validated session, never from the request. Surrounding whitespace in the code
   * is ignored.
   *
   * @returns The user's keys that carry the address, all proven, sorted by id. They carry `secret`:
   *     keep them on the server.
   * @throws {EmailCodeError} `invalid-email`, `wrong-code`, `locked-out`, `no-code`, or
   *     `account-deleted` (checked before a guess is spent).
   * @throws {AuthConflictError} `email-owned` when another user owns the address; the code is used
   *     by then. `key-exists` when an email-code key for the address carries no `email`.
   * @throws {RangeError} When no user has the id `userId`. No guess is spent.
   */
  proveAddress(userId: number, email: string, code: string): Promise<AuthKey[]>
}

/**
 * Creates the codes a signed-in user proves an address with. See {@link EmailProof}.
 *
 * @throws {RangeError} When `codeTtlMinutes` or `maxAttempts` is not a positive integer.
 */
export function createEmailProof(deps: EmailProofDeps): EmailProof {
  const ttlMinutes = positiveInteger(
    deps.codeTtlMinutes ?? DEFAULT_CODE_TTL_MINUTES,
    "codeTtlMinutes",
  )
  const maxAttempts = positiveInteger(deps.maxAttempts ?? DEFAULT_CODE_MAX_ATTEMPTS, "maxAttempts")
  const clock = deps.clock ?? systemClock
  const { store } = deps

  async function liveUser(userId: number): Promise<AuthUser> {
    const user = await store.findUser(userId)
    if (user === null) throw new RangeError(`no auth user with id ${userId}`)
    if (user.deletedAt !== null) throw new EmailCodeError("account-deleted")
    return user
  }

  return {
    async requestCode(userId: number, email: string): Promise<void> {
      const address = requireEmail(email)
      await liveUser(userId)
      const now = new Date(clock.now())
      const code = randomBase64Url(EMAIL_CODE_BYTES)
      await store.issueChallenge({
        purpose: EMAIL_PROOF_PURPOSE,
        subject: await proofSubject(userId, address),
        secretHash: await hashProof(userId, address, code),
        expiresAt: new Date(now.getTime() + ttlMinutes * 60_000),
        now,
      })
      await deps.sendCode(address, code)
    },

    async proveAddress(userId: number, email: string, code: string): Promise<AuthKey[]> {
      const address = requireEmail(email)
      if (typeof code !== "string") throw new EmailCodeError("wrong-code")
      const user = await liveUser(userId)
      const now = new Date(clock.now())
      const outcome = await store.attemptChallenge({
        purpose: EMAIL_PROOF_PURPOSE,
        subject: await proofSubject(user.id, address),
        secretHash: await hashProof(user.id, address, code.trim()),
        maxAttempts,
        now,
      })
      if (outcome !== ChallengeOutcome.Matched) throw new EmailCodeError(refusalOf(outcome))
      return await proveFor(store, user.id, address, now)
    },
  }
}

/**
 * The challenge subject of a proof code: the user id and a digest of the address, so the subject
 * stays within the store's 255 characters for any valid address and holds no raw address.
 */
async function proofSubject(userId: number, address: string): Promise<string> {
  return `${userId}:${await sha256Hex(address)}`
}

/** The stored form of a proof code: SHA-256 of the purpose, the user, the address and the code. */
function hashProof(userId: number, address: string, code: string): Promise<string> {
  return sha256Hex(`${EMAIL_PROOF_PURPOSE}\n${userId}\n${address}\n${code}`)
}

/**
 * Proves `address` for `userId`, who showed a matching code: proves each of the user's own keys
 * that carry it, or adds a proven email-code key when none does. Never touches another user's key
 * except through the eviction `proveKey` and a proven `addKey` perform.
 *
 * Ownership is checked only after the code matched, so the answer `email-owned` never tells a
 * caller without the code that somebody owns the address.
 */
async function proveFor(
  store: AuthStore,
  userId: number,
  address: string,
  now: Date,
): Promise<AuthKey[]> {
  const owner = await store.findUserIdByProvenEmail(address)
  if (owner !== null && owner !== userId) throw new AuthConflictError("email-owned")
  const carrying = (await store.listKeys(userId)).filter((key) => key.email === address)
  if (carrying.length === 0) {
    const key = await store.addKey(userId, {
      method: EMAIL_CODE_METHOD,
      subject: address,
      email: address,
      secret: null,
      provenAt: now,
    })
    return [key]
  }
  const proven: AuthKey[] = []
  for (const key of carrying) {
    proven.push(key.provenAt === null ? await store.proveKey(key.id, now) : key)
  }
  return proven
}

/**
 * The user and key a matched code for `address` signs in, written as described in the module
 * documentation. Never deletes a key of the user it signs in.
 */
async function signInKey(
  store: AuthStore,
  address: string,
  now: Date,
): Promise<{ user: AuthUser; key: AuthKey }> {
  const owner = await store.findUserIdByProvenEmail(address)
  const existing = await store.findKey(EMAIL_CODE_METHOD, address)
  const newKey = {
    method: EMAIL_CODE_METHOD,
    subject: address,
    email: address,
    secret: null,
    provenAt: now,
  }
  if (owner === null) return await store.createUserWithKey(newKey)

  const user = await store.findUser(owner)
  if (user === null) throw new Error(`the owner of a proven address, user ${owner}, is missing`)
  if (user.deletedAt !== null) throw new EmailCodeError("account-deleted")
  const key = existing !== null && existing.userId === owner
    ? await store.proveKey(existing.id, now)
    : await store.addKey(owner, newKey)
  return { user, key }
}

/** Random bytes in a binding: 256 bits, so a binding cannot be guessed. */
const EMAIL_CODE_BINDING_BYTES = 32

/**
 * The challenge subject of a bound code: a digest of the address and the binding. The store finds
 * a challenge by its subject, so a guess reaches a bound challenge only with its binding, and the
 * binding itself is neither stored nor compared: a lookup by digest tells a caller nothing about a
 * binding they do not hold. 64 hex characters, so it never equals an address, the subject of an
 * unbound code. A `binding` that is not one, the empty string included, gives a subject no
 * challenge has.
 */
function boundSubject(address: string, binding: string): Promise<string> {
  return sha256Hex(`${EMAIL_CODE_PURPOSE}\nbinding\n${address}\n${binding}`)
}

/**
 * The stored form of a code: SHA-256 of the address and the code. Binding the address means one
 * digest never stands for the same code sent to two addresses.
 */
function hashCode(address: string, code: string): Promise<string> {
  return sha256Hex(`${EMAIL_CODE_PURPOSE}\n${address}\n${code}`)
}

function requireEmail(email: string): string {
  const address = normalizeEmail(email)
  if (address === null) throw new EmailCodeError("invalid-email")
  return address
}

function refusalOf(outcome: ChallengeOutcome): EmailCodeErrorReason {
  if (outcome === ChallengeOutcome.WrongGuess) return "wrong-code"
  if (outcome === ChallengeOutcome.LockedOut) return "locked-out"
  return "no-code"
}
