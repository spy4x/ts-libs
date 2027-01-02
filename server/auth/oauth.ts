/**
 * Sign-in with an OAuth2 / OpenID Connect provider (Google, or any provider the app configures).
 *
 * The rules this file carries:
 *
 * - An existing key is matched by the provider's own user id (`sub`), never by email. The key's
 *   `method` is `oauth:<provider id>` and its `subject` is the `sub`, looked up with `findKey`. An
 *   address decides only where a new `sub` lands, and only when the provider vouches for it
 *   (`emailVerified`) and a user already owns that address as a proven one.
 * - An address the provider does not vouch for is not stored on the key at all.
 * - Every flow uses PKCE (S256) and a single-use, expiring `state`, which must also match the value
 *   the app kept in the browser that started the flow. A callback `state` that is not 43 base64url
 *   characters is refused before the flow store is asked.
 * - The pending flow is deleted before anything else happens in the callback, so it is gone on
 *   every exit, including a token or profile request that throws.
 * - `disconnect` deletes one key by id, and only when it is this provider's key of this user.
 * - With `signUp: "confirm"` a callback that would create a user stops instead and returns a
 *   single-use token, kept in the flow store under the key method and the token's SHA-256 hash for
 *   10 minutes, so only the sign-in that issued it can redeem it;
 *   `confirmSignUp(token)` creates the user. Signing in and linking stay automatic.
 * - `connectUrl(userId)` starts a flow bound to a signed-in user, and `handleConnectCallback` adds
 *   the provider identity to exactly that user, whatever its address. It creates no user and no
 *   session. A connect flow is kept under its own key and carries the user id, so it cannot be
 *   completed as a sign-in, nor a sign-in flow as a connect.
 * - A profile's `name` and `avatarUrl` are untrusted provider text. Every profile a provider config
 *   or the flow store returns is cleaned first (`oauth-profile.ts`): the name loses NUL and lone
 *   surrogates and is cut to a length, and the avatar is kept only as an `https:` URL.
 *
 * Pending flows live in an {@link OAuthFlowStore}. The default keeps them in memory inside the
 * object {@link createOAuthSignIn} returns, so a callback must reach the same process that built
 * the authorization URL; pass {@link OAuthSignInOptions.flows} to share them between processes.
 *
 * `createOAuthSignIn`, `OAuthSignInError`, `OAuthFailure`, `OAuthOutcome`, `OAuthProviderConfig`,
 * `OAuthProfile`, `OAuthProfileContext`, `ConfirmableOAuthSignIn`, `ConfirmableOAuthSignInOptions`,
 * `OAuthPendingSignUp`, `OAuthConnectCallbackInput`, `OAuthConnectResult`, `pkceChallenge`, `MAX_PENDING_OAUTH_FLOWS`,
 * `MAX_OAUTH_NAME_LENGTH`, `MAX_OAUTH_AVATAR_URL_LENGTH`, the flow stores
 * (`createMemoryOAuthFlowStore`, `createKvOAuthFlowStore`, `OAuthFlowStore`, `OAuthFlowKv`,
 * `OAuthPendingFlow`, `OAuthTakenFlow`, `DEFAULT_OAUTH_FLOW_KEY_PREFIX`), and the option, input and
 * result interfaces. Google's configuration is `@spy4x/server/auth/oauth-google`:
 * `createGoogleOAuthProvider`, `readGoogleProfile` and Google's endpoint and default-scope constants.
 * GitHub's is `@spy4x/server/auth/oauth-github`: `createGitHubOAuthProvider`, `readGitHubUser`,
 * `readGitHubPrimaryEmail` and GitHub's endpoint and default-scope constants.
 *
 * OAuth2 sign-in with any provider that has a user-info endpoint. The provider is configuration,
 * not an enum: an `id` (lower-case letters, digits and `-`, 1 to 58 characters), the client
 * credentials, three `https:` endpoints, scopes, and a `profile(body)` function that reads the
 * user-info answer. A provider whose user-info answer lacks something adds `completeProfile(profile,
 * { getJson })`, which may send further authenticated `GET`s to `https:` URLs; GitHub's address is
 * read that way. Refusals are `OAuthSignInError`s with a `reason`.
 *
 * ```ts
 * import type { ProviderDeps } from "@spy4x/server/auth"
 * import { createOAuthSignIn } from "@spy4x/server/auth/oauth"
 * import { createGoogleOAuthProvider } from "@spy4x/server/auth/oauth-google"
 *
 * declare const store: ProviderDeps["store"], sessions: ProviderDeps["sessions"]
 * declare const callbackUrl: URL, browserState: string | undefined // the cookie that kept `state`
 *
 * const google = createOAuthSignIn({
 *   store,
 *   sessions,
 *   redirectUri: "https://app.example.com/auth/google/callback",
 *   provider: createGoogleOAuthProvider({
 *     clientId: Deno.env.get("GOOGLE_CLIENT_ID") ?? "",
 *     clientSecret: Deno.env.get("GOOGLE_CLIENT_SECRET") ?? "",
 *   }),
 * })
 *
 * const { url, state } = await google.authorizationUrl() // keep `state` in an HttpOnly cookie
 * // …in the callback route:
 * const result = await google.handleCallback({ query: callbackUrl.searchParams, browserState })
 * ```
 *
 * ## What it does
 *
 * **A person is matched by the provider's `sub`, never by email.** The key's method is
 * `oauth:<provider id>` and its subject is the `sub`. `handleCallback` resolves the person in this
 * order, and reports which in `result.outcome`:
 *
 * 1. A key with this `sub` exists: its user signs in (`SignedIn`), whatever the address says now.
 * 2. The provider vouches for the address (`emailVerified`) and a user owns it proven: a proven key is
 *    added to that user (`Linked`). This is the only way an address links accounts.
 * 3. The provider vouches for the address and nobody owns it: a new user with a proven key
 *    (`SignedUp`), which deletes every other user's unproven claim to the address.
 * 4. Otherwise: a new user whose key carries no address and is unproven (`SignedUp`).
 *
 * **Ask before creating an account: `signUp: "confirm"`.** A person who picks the wrong
 * provider account otherwise gets a silent second account. With this option, a callback that would
 * reach rule 3 or 4 creates nothing and returns `{ outcome: OAuthOutcome.PendingSignUp, profile,
 * token, expiresAt }` instead; rules 1 and 2 still complete in the callback. Show the person the
 * profile, keep `token` server-side or in an HttpOnly cookie, and call `confirmSignUp(token)` when
 * they choose to create the account. The token is 256 random bits, works once and for 10 minutes, and
 * only its SHA-256 hash is kept, in the same flow store as started flows (under `sign-up:<method>:`, so a token works only with the
 * sign-in that issued it, even when several providers share one store). Of
 * parallel confirmations of one token only one proceeds; the others, and an unknown, used or expired
 * token, are refused as `invalid-sign-up`. `confirmSignUp` runs the whole resolution again, so a key
 * or proven address that appeared meanwhile signs in or links instead of creating a duplicate.
 *
 * ```ts
 * import type { ProviderDeps } from "@spy4x/server/auth"
 * import { createOAuthSignIn, type OAuthProviderConfig, OAuthOutcome } from "@spy4x/server/auth/oauth"
 *
 * declare const store: ProviderDeps["store"], sessions: ProviderDeps["sessions"]
 * declare const redirectUri: string, provider: OAuthProviderConfig
 * declare const query: URLSearchParams, browserState: string | undefined
 *
 * const google = createOAuthSignIn({ store, sessions, redirectUri, provider, signUp: "confirm" })
 * const result = await google.handleCallback({ query, browserState })
 * if (result.outcome === OAuthOutcome.PendingSignUp) {
 *   // ask "create a new account for ${result.profile.email}?", then:
 *   const signedUp = await google.confirmSignUp(result.token)
 * }
 * ```
 *
 * An address the provider does not vouch for is not stored on the key at all; the app still sees it
 * in `result.profile`. A deleted user is refused as `user-deleted`, both on sign-in and as a link
 * target. When a parallel callback or a proof changes what the resolution read, it reads again once; a
 * second conflict is thrown. `readGoogleProfile` counts only the boolean `email_verified: true` for
 * a valid `@gmail.com` / `@googlemail.com` address or with a non-empty `hd` claim as vouched for.
 *
 * **The person's name and picture, for display only.** A profile may carry `name` and `avatarUrl`, so
 * an app can show them, for example on its "Create a new account?" page. Google's are `name` and
 * `picture` (scope `profile`, now in `GOOGLE_DEFAULT_SCOPES`); GitHub's are `name`, or `login` when
 * the person set no name, and `avatar_url`. Anyone can set both on their provider account, so they
 * never identify anyone, and `createOAuthSignIn` cleans every profile a provider config or the flow
 * store returns: the name loses NUL and lone surrogates, is trimmed and cut to
 * `MAX_OAUTH_NAME_LENGTH` (200), and the avatar is kept only as an absolute `https:` URL without a
 * user name or password, of at most `MAX_OAUTH_AVATAR_URL_LENGTH` (2048) characters. A field that
 * does not survive is left out. A pending sign-up keeps both in the flow store, so `confirmSignUp`'s
 * `result.profile` carries them too. The name is still outside text: escape it where it is shown.
 *
 * **GitHub.** `createGitHubOAuthProvider({ clientId, clientSecret })` writes method `oauth:github`
 * with GitHub's numeric user id, as a decimal string, as the subject. GitHub's `/user` answer carries
 * only the address the person made public, and does not say whether it is verified, so the address
 * is read from `/user/emails` (scopes `read:user` and `user:email`). Only the address marked both
 * `primary` and `verified` is vouched for; any other address is ignored, and without one the person
 * signs in with no address. A failed `/user/emails` request refuses the sign-in as `profile-failed`.
 *
 * **PKCE and a single-use, expiring `state`.** `authorizationUrl()` makes a 256-bit `state` and a
 * 256-bit verifier and sends the S256 challenge. The flow lives 600 seconds by default
 * (`flowTtlSeconds`). `handleCallback` needs `browserState`, the `state` the app kept in the browser
 * that started the flow, and compares it with the query's in constant time, so a flow cannot be
 * completed in another browser. As soon as the callback names a `state`, its flow is removed: before
 * the browser check, the expiry check and both provider requests, so a failed callback cannot be
 * retried with the same `state`.
 *
 * **Pending flows live in a flow store, memory by default.** A started flow (its `state` and
 * PKCE verifier) waits in the `flows` option's store until its callback. The store's `take` reads and
 * deletes it in one atomic step, so of parallel callbacks with one `state` only one proceeds. `take`
 * also returns the flow's `expiresAt`, and `handleCallback` checks it again, so a third-party store
 * that ignores the expiry still cannot complete a stale flow.
 *
 * - Leave `flows` unset for one process. The default, `createMemoryOAuthFlowStore`, keeps at most
 *   `MAX_PENDING_OAUTH_FLOWS` (10 000) flows in the process; expired flows are dropped first, then the
 *   oldest. A callback must reach the process that built its authorization URL.
 * - Pass `createKvOAuthFlowStore(kv)` when more than one process serves the callback (several
 *   replicas behind a load balancer, or a restart during a deploy), or when a flood of started flows
 *   must not push out other people's. `kv` is a `RedisKvStore` from `server/kv` (Redis 6.2 or later,
 *   for `GETDEL`), or any client with `set(key, value, ttlSec)` and an atomic `take(key)`. Keys
 *   go under `oauth-flow:` unless `keyPrefix` names another, non-empty prefix. The flow's expiry is
 *   stored with it and checked on `take`; the key's time to live only clears flows nobody completed. A
 *   stored value that is not a flow (not JSON, or no valid PKCE verifier and finite expiry) reads as
 *   no flow. Every instance that shares a store must use the same provider configuration.
 *
 * ```ts
 * import type { ProviderDeps } from "@spy4x/server/auth"
 * import {
 *   createKvOAuthFlowStore,
 *   createOAuthSignIn,
 *   type OAuthProviderConfig,
 * } from "@spy4x/server/auth/oauth"
 * import type { RedisKvStore } from "@spy4x/server/kv"
 *
 * declare const store: ProviderDeps["store"], sessions: ProviderDeps["sessions"]
 * declare const redirectUri: string, provider: OAuthProviderConfig, kv: RedisKvStore
 *
 * const google = createOAuthSignIn({
 *   store,
 *   sessions,
 *   redirectUri,
 *   provider,
 *   flows: createKvOAuthFlowStore(kv),
 * })
 * ```
 *
 * **Connect a provider to the signed-in user: `connectUrl` and `handleConnectCallback`.** Signing in
 * links a provider to an account only when the provider vouches for an address the account has
 * proven. A person whose Google address is not their account's address connects it from their
 * settings instead. `connectUrl(userId)` starts a flow bound to that user, with the same PKCE pair and
 * single-use, expiring `state` as a sign-in. `handleConnectCallback({ query, browserState, userId })`
 * completes it, where `userId` is the user signed in on the callback request:
 *
 * - The provider identity is new: its key is added to that user (`Connected`), whatever its address.
 *   The key carries the address, proven, only when the provider vouches for it and no other user
 *   owns it proven; otherwise it carries none. A proven address is exclusive, as it is for a
 *   provider sign-up: when another user holds that address on an unproven key, connecting deletes
 *   that user's key, and a user whose only key it was is left with none.
 * - This user already has it: nothing is written (`AlreadyConnected`).
 * - Another user has it: refused as `identity-taken`, so the app can say "this Google account is
 *   already connected to another account". Nothing is written.
 *
 * It never creates a user and never creates a session: the person stays signed in as they were. A
 * callback whose `userId` is not the user the flow was started for is refused as `invalid-state`, and
 * a deleted or unknown user as `user-deleted`. The two kinds of flow do not mix: a connect flow is
 * kept under `connect:<method>:<state>` and carries the user id, so `handleCallback` refuses its
 * `state`, and `handleConnectCallback` refuses the `state` of a flow `authorizationUrl()` started,
 * both as `invalid-state`. Either callback also refuses, before it asks the flow store, a `state`
 * that is not the 43 base64url characters this module makes, so a crafted `connect:…` or `sign-up:…`
 * store key is never looked up, whatever fields a third-party store keeps. Both callbacks arrive at the one `redirectUri`, so keep the connect flow's
 * `state` in a cookie of its own and call the handler whose cookie holds the query's `state`.
 *
 * ```ts
 * import type { AuthSessionRecord } from "@spy4x/server/auth"
 * import { type OAuthSignIn, OAuthSignInError } from "@spy4x/server/auth/oauth"
 *
 * declare const google: OAuthSignIn, session: AuthSessionRecord
 * declare const query: URLSearchParams, connectCookie: string | undefined
 *
 * // Settings, signed in as `session.userId`:
 * const { url, state } = await google.connectUrl(session.userId) // `state` → the connect cookie
 * // …in the callback route, when the connect cookie holds the query's state:
 * try {
 *   const { outcome } = await google.handleConnectCallback({
 *     query,
 *     browserState: connectCookie,
 *     userId: session.userId,
 *   })
 * } catch (error) {
 *   if (error instanceof OAuthSignInError && error.reason === "identity-taken") {
 *     // show "already connected to another account"
 *   }
 * }
 * ```
 *
 * **`disconnect(userId, keyId)` deletes one key.** Only when the key exists, belongs to `userId`, and
 * has this provider's method; any other id returns `false` and deletes nothing. On the Postgres store
 * the key's sessions end with it, through the cascade.
 *
 * **The provider requests are bounded.** Endpoints must be `https:`. The client secret goes in the
 * token request's form body. Each request has a 10-second limit by default (`timeoutMs`). Every
 * answer (token, profile and `completeProfile`'s `getJson`) is read with `readBoundedJson` from
 * `@spy4x/net/bounded-body`: up to 64 KiB, and with the same `timeoutMs` as the longest wait for its
 * next chunk. An answer that is larger, stalls or is not JSON refuses the step with its own
 * reason (`token-exchange-failed` or `profile-failed`); a parse failure keeps no `cause`, because the
 * parser's message quotes the start of the body. A token answer whose `token_type` is present and not
 * `bearer` is refused. The redirect URI is sent exactly
 * as given, because providers compare it character by character.
 *
 * ## What it does not do
 *
 * - **It does not share pending flows between processes by default.** Without the `flows` option,
 *   a callback must reach the process that built its authorization URL; see the flow store above.
 * - **It does not verify an ID token or send a `nonce`.** The profile comes from the user-info
 *   endpoint, called with the access token the token endpoint returned over TLS.
 * - **It does not update a key's address** when the provider later reports a different one.
 * - **It does not refuse to disconnect a user's last key.** The app decides whether that is allowed.
 *
 * @module
 */

import { encodeBase64Url } from "@std/encoding/base64url"
import { type } from "arktype"
import { constantTimeEquals, randomBase64Url, sha256Hex } from "@spy4x/platform/tokens"
import { systemClock } from "@spy4x/platform/universal/time"
import { readBoundedJson } from "@spy4x/net/bounded-body"
import { SecondFactorStatus, type SessionDevice } from "../sign-in/mod.ts"
import { validate } from "@spy4x/validation"

import { isStoreText, MAX_SUBJECT_LENGTH, positiveInteger } from "./input.ts"
import { AuthConflictError, type AuthKey, type AuthUser, normalizeEmail } from "./model.ts"
import {
  createMemoryOAuthFlowStore,
  type OAuthFlowStore,
  type OAuthTakenFlow,
} from "./oauth-flows.ts"
import { cleanOAuthProfile } from "./oauth-profile.ts"
import type { ProviderDeps, SignInResult } from "./provider.ts"
import type { AuthStore } from "./store.ts"

export { MAX_OAUTH_AVATAR_URL_LENGTH, MAX_OAUTH_NAME_LENGTH } from "./oauth-profile.ts"
export {
  createKvOAuthFlowStore,
  createMemoryOAuthFlowStore,
  DEFAULT_OAUTH_FLOW_KEY_PREFIX,
  type KvOAuthFlowStoreOptions,
  MAX_PENDING_OAUTH_FLOWS,
  type MemoryOAuthFlowStoreOptions,
  type OAuthFlowKv,
  type OAuthFlowStore,
  type OAuthPendingFlow,
  type OAuthTakenFlow,
} from "./oauth-flows.ts"

/** What a provider says about the person who signed in, read from its user-info response. */
export interface OAuthProfile {
  /** The provider's own, stable user id (`sub`). */
  subject: string
  /** The address the provider reports, as it sent it, or null. */
  email: string | null
  /**
   * True only when the provider vouches that the person receives mail at `email`. A provider that
   * does not own the address (or does not say) must report false: a true value can link this sign-in
   * to an existing account that owns the address.
   */
  emailVerified: boolean
  /**
   * The person's name as the provider gives it, for display only, such as on a "Create a new
   * account?" page. Anyone can set it on their provider account, so it never identifies anyone.
   * `createOAuthSignIn` drops NUL and lone surrogates from it, trims it and cuts it to
   * {@link MAX_OAUTH_NAME_LENGTH}; it is absent when the provider gives none or nothing is left.
   * It is still text from outside: escape it where it is shown.
   */
  name?: string
  /**
   * The provider's picture of the person, for display only. `createOAuthSignIn` keeps it only as
   * an absolute `https:` URL without a user name or password, of at most
   * {@link MAX_OAUTH_AVATAR_URL_LENGTH} characters; otherwise it is absent.
   */
  avatarUrl?: string
}

/** What {@link OAuthProviderConfig.completeProfile} may use. */
export interface OAuthProfileContext {
  /**
   * Sends a GET to the `https:` URL `url` with the sign-in's access token and returns the JSON
   * answer, within the same time limit as the other provider requests.
   *
   * @throws {OAuthSignInError} `profile-failed` when the request fails, or the answer is not JSON,
   * is larger than 64 KiB or stalls.
   */
  getJson(url: string): Promise<unknown>
}

/**
 * One provider, supplied by the app. `oauth-google.ts` ships Google's; any other OAuth2 provider
 * with a user-info endpoint is added the same way, without editing an enum.
 */
export interface OAuthProviderConfig {
  /**
   * Short name: lower-case letters, digits and `-`, 1 to 58 characters. The key method is
   * `oauth:<id>`.
   */
  id: string
  /** The client id the provider issued for the app. */
  clientId: string
  /** The client secret the provider issued for the app. Keep it in the server's env. */
  clientSecret: string
  /** `https:` URL the browser is sent to. */
  authorizationEndpoint: string
  /** `https:` URL the code is exchanged at. The client secret goes in the form body. */
  tokenEndpoint: string
  /** `https:` URL that answers the person's profile for the access token. */
  userInfoEndpoint: string
  /** The scopes the authorization URL asks for. */
  scopes: readonly string[]
  /**
   * Extra query parameters for the authorization URL, such as `prompt`. They cannot replace the
   * parameters this module sets (`client_id`, `state`, the PKCE pair, …).
   */
  authorizationParams?: Readonly<Record<string, string>>
  /** Reads the user-info response body; null when it does not describe a person. */
  profile(body: unknown): OAuthProfile | null
  /**
   * Completes the profile `profile` read with further requests, for a provider whose user-info
   * answer lacks something, such as GitHub's address. Returns the profile to use, or null when the
   * person cannot be keyed. Optional: without it the profile is used as read.
   */
  completeProfile?(
    profile: OAuthProfile,
    context: OAuthProfileContext,
  ): Promise<OAuthProfile | null>
}

/** Options of {@link createOAuthSignIn}. */
export interface OAuthSignInOptions extends ProviderDeps {
  /** The provider to sign in with. */
  provider: OAuthProviderConfig
  /** Absolute `http:` or `https:` URL of the app's callback route, registered with the provider. */
  redirectUri: string
  /** How long a started flow can be completed, in whole seconds. Defaults to 600. */
  flowTtlSeconds?: number
  /**
   * Time limit of each request to the provider, in milliseconds, and the longest wait for the next
   * chunk of its answer. Defaults to 10 000. An answer is read up to 64 KiB; a larger one refuses
   * the step.
   */
  timeoutMs?: number
  /** Sends the requests to the provider. Defaults to the global `fetch`. */
  fetch?: (request: Request) => Promise<Response>
  /**
   * Where started flows wait for their callback. Defaults to
   * `createMemoryOAuthFlowStore({ clock })`: in this process, at most
   * {@link MAX_PENDING_OAUTH_FLOWS}. Pass `createKvOAuthFlowStore` on a shared Redis when more than
   * one process serves the callback, or when a flood of started flows must not push out others.
   * Instances that share a store must share the provider config too.
   */
  flows?: OAuthFlowStore
}

/** Options of {@link createOAuthSignIn} for a sign-in that asks before it creates a user. */
export interface ConfirmableOAuthSignInOptions extends OAuthSignInOptions {
  /**
   * Stops a callback that would create a user and returns an {@link OAuthPendingSignUp} instead,
   * so the app can ask before a new account exists. Without it the callback creates the user.
   */
  signUp: "confirm"
}

/** A started flow: send the browser to `url`, and keep `state` in an HttpOnly cookie until the callback. */
export interface OAuthAuthorization {
  /** The provider's authorization URL to redirect the browser to. */
  url: URL
  /** The flow's secret, for the HttpOnly cookie. */
  state: string
  /** When the flow can no longer be completed. */
  expiresAt: Date
}

/** What the app passes from the callback request. */
export interface OAuthCallbackInput {
  /** The callback URL's query: `code` and `state`, or `error`. */
  query: URLSearchParams
  /** The `state` the app kept in the browser (the cookie), or null/undefined when it has none. */
  browserState: string | null | undefined
  /**
   * What the new session shows in the user's list of signed-in devices. A callback that only
   * returns a sign-up token creates no session: pass the device to `confirmSignUp` then.
   */
  device?: SessionDevice
}

/** How a successful callback resolved the person. Numbered from 1 so no value is falsy. */
export enum OAuthOutcome {
  /** A key with this `sub` existed; its user is signed in. */
  SignedIn = 1,
  /** A new user was created with this key. */
  SignedUp = 2,
  /** The key was added to the existing user who owns the verified address. */
  Linked = 3,
  /** Nobody was created yet: the callback returned a token for `confirmSignUp` (`signUp: "confirm"`). */
  PendingSignUp = 4,
  /** `handleConnectCallback` added the key to the signed-in user who started the flow. */
  Connected = 5,
  /** `handleConnectCallback` found the key already on that user, and wrote nothing. */
  AlreadyConnected = 6,
}

/** A successful callback: the session, plus how the person was resolved and what the provider said. */
export interface OAuthSignInResult extends SignInResult {
  /** Whether the person signed in, signed up, or had the key linked to their user. */
  outcome: OAuthOutcome.SignedIn | OAuthOutcome.SignedUp | OAuthOutcome.Linked
  /** What the provider said about the person. */
  profile: OAuthProfile
}

/**
 * A callback that would have created a user, with `signUp: "confirm"`. Nothing is written yet: show
 * the person `profile`, and call `confirmSignUp(token)` when they choose to create the account.
 */
export interface OAuthPendingSignUp {
  /** Always `PendingSignUp`. */
  outcome: OAuthOutcome.PendingSignUp
  /** What the provider said about the person. */
  profile: OAuthProfile
  /**
   * Single-use, 256-bit secret. Keep it server-side or in an HttpOnly cookie, never in a URL. Only
   * its SHA-256 hash is stored.
   */
  token: string
  /** When `token` stops working: 10 minutes after the callback. */
  expiresAt: Date
}

/** What the app passes from the callback request of a flow started with `connectUrl`. */
export interface OAuthConnectCallbackInput {
  /** The callback URL's query: `code` and `state`, or `error`. */
  query: URLSearchParams
  /** The `state` the app kept in the browser (the cookie), or null/undefined when it has none. */
  browserState: string | null | undefined
  /**
   * The id of the user signed in on the callback request, read from the session. It must be the
   * user the flow was started for; any other is refused as `invalid-state`.
   */
  userId: number
  /**
   * Runs after the flow, user id and provider profile have been verified. Open a transaction,
   * recheck the session if needed, await `connect(transactionStore)` once, write any audit row
   * and return the result. Throw to roll back both writes. The flow stays consumed.
   * Without this hook the key is linked directly through the configured store.
   */
  withTransaction?(
    connect: (store: AuthStore) => Promise<OAuthConnectResult>,
  ): Promise<OAuthConnectResult>
}

/**
 * A successful connect callback: the user the flow was started for and this provider's key on it.
 * There is no session: the person stays signed in as they were.
 */
export interface OAuthConnectResult {
  /** The user the flow was started for. */
  user: AuthUser
  /** This provider's key on that user. */
  key: AuthKey
  /** `Connected` when the key was added now, `AlreadyConnected` when this user already had it. */
  outcome: OAuthOutcome.Connected | OAuthOutcome.AlreadyConnected
  /** What the provider said about the person. */
  profile: OAuthProfile
}

/** Why a callback was refused. */
export type OAuthFailure =
  /** The query has no `code` or no `state`. */
  | "invalid-request"
  /** No live flow for this `state`, or the browser's `state` differs. */
  | "invalid-state"
  /** The provider sent `error` instead of a code (for example the person declined). */
  | "provider-error"
  /** The token request failed or its answer was unusable. */
  | "token-exchange-failed"
  /** The user-info request failed, or its answer was not JSON, too large or stalled. */
  | "profile-failed"
  /** The user-info answer does not describe a person the store can key. */
  | "invalid-profile"
  /** The user this sign-in resolves to is deleted. */
  | "user-deleted"
  /** `confirmSignUp` got a token that is unknown, already used or expired. */
  | "invalid-sign-up"
  /** `handleConnectCallback`: this provider identity already belongs to another user. */
  | "identity-taken"

/**
 * Thrown by {@link OAuthSignIn.handleCallback}, `confirmSignUp`, `connectUrl` and
 * `handleConnectCallback`. `reason` says why; the message is not an API.
 */
export class OAuthSignInError extends Error {
  /** Why the callback was refused. */
  readonly reason: OAuthFailure

  /** An error for `reason`, with the underlying failure as `cause` when there is one. */
  constructor(reason: OAuthFailure, options?: { cause?: unknown }) {
    super(`OAuth sign-in failed: ${reason}`, options)
    this.name = "OAuthSignInError"
    this.reason = reason
  }
}

/** Sign-in with one provider. */
export interface OAuthSignIn {
  /** The key method this provider writes: `oauth:<id>`. */
  readonly method: string
  /** Starts a flow: a fresh `state` and PKCE pair, and the URL to send the browser to. */
  authorizationUrl(): Promise<OAuthAuthorization>
  /**
   * Completes a flow: checks `state`, exchanges the code with the PKCE verifier, reads the profile,
   * then signs the person in, signs them up, or links the key to the owner of the verified address.
   *
   * @throws {OAuthSignInError} When the callback is refused. The flow is consumed either way.
   */
  handleCallback(input: OAuthCallbackInput): Promise<OAuthSignInResult>
  /**
   * Deletes the key `keyId` when it is this provider's key of `userId`, and nothing else. false
   * when there is no such key. Its sessions end with it on the Postgres store, which cascades the
   * delete; the in-memory store has no sessions to cascade.
   */
  disconnect(userId: number, keyId: number): Promise<boolean>
  /**
   * Starts a flow that connects this provider to the signed-in user `userId`, instead of signing
   * anyone in: a fresh `state` and PKCE pair, as {@link OAuthSignIn.authorizationUrl} makes. Keep
   * `state` in an HttpOnly cookie of its own, so the callback route can tell which of
   * `handleCallback` and `handleConnectCallback` the flow belongs to.
   *
   * @throws {TypeError} When `userId` is not a positive integer.
   * @throws {OAuthSignInError} `user-deleted` when there is no such user, or it is deleted.
   */
  connectUrl(userId: number): Promise<OAuthAuthorization>
  /**
   * Completes a flow started with `connectUrl`: checks `state` and that `input.userId` is the user
   * the flow was started for, exchanges the code with the PKCE verifier, reads the profile, then
   * adds the provider identity to that user, whatever its address. Never creates a user or a
   * session. The identity already on this user succeeds as `AlreadyConnected` and writes nothing.
   *
   * @throws {OAuthSignInError} When the callback is refused: `identity-taken` when the identity
   * belongs to another user, `invalid-state` for a flow that was not started with `connectUrl` for
   * this user. The flow is consumed either way.
   */
  handleConnectCallback(input: OAuthConnectCallbackInput): Promise<OAuthConnectResult>
}

/** Sign-in with one provider, created with `signUp: "confirm"`. */
export interface ConfirmableOAuthSignIn extends Omit<OAuthSignIn, "handleCallback"> {
  /**
   * Like {@link OAuthSignIn.handleCallback}, but returns an {@link OAuthPendingSignUp} instead of
   * creating a user. Signing in an existing key and linking to the owner of a vouched-for address
   * still complete here.
   *
   * @throws {OAuthSignInError} When the callback is refused. The flow is consumed either way.
   */
  handleCallback(input: OAuthCallbackInput): Promise<OAuthSignInResult | OAuthPendingSignUp>
  /**
   * Redeems a pending sign-up's token and creates the user, then starts the session. The token is
   * removed in the same step it is read, so of parallel calls only one proceeds. Resolution runs in
   * full again, so a key or proven address that appeared since the callback signs in or links instead.
   *
   * @throws {OAuthSignInError} `invalid-sign-up` when the token is unknown, used or expired.
   */
  confirmSignUp(token: string, device?: SessionDevice): Promise<OAuthSignInResult>
}

const DEFAULT_FLOW_TTL_SECONDS = 600
const DEFAULT_TIMEOUT_MS = 10_000
/**
 * Most bytes read from one provider answer. A token, profile or address list is a few KiB at most;
 * anything larger refuses the step instead of being buffered.
 */
const MAX_RESPONSE_BYTES = 64 * 1024
/** 256 bits each; base64url renders them as 43 characters, the PKCE verifier's minimum length. */
const STATE_BYTES = 32
const VERIFIER_BYTES = 32
/**
 * What `randomBase64Url(STATE_BYTES)` gives: 43 base64url characters. A callback's `state` of any
 * other shape was not made here and is refused before the flow store is asked, so a crafted
 * `connect:…` or `sign-up:…` store key cannot be taken as a `state`.
 */
const STATE_SHAPE = /^[A-Za-z0-9_-]{43}$/
const PROVIDER_ID = /^[a-z0-9][a-z0-9-]{0,57}$/
/** Tries of the account resolution when a parallel write changed what it read. */
const RESOLVE_ATTEMPTS = 2
/** How long a pending sign-up's token can be confirmed. */
const SIGN_UP_TTL_MS = 600_000
/**
 * Flow-store key prefix of pending sign-ups, before the key method and the token's hash. The method
 * binds a token to the sign-in that issued it, so a sign-in sharing the store cannot redeem it.
 */
const SIGN_UP_KEY_PREFIX = "sign-up:"
/**
 * Flow-store key prefix of connect flows, before the key method and the `state`. A sign-in callback
 * looks its `state` up without the prefix, and a `state` that is not of the shape {@link STATE_SHAPE}
 * never reaches the store, so no `state` a sign-in callback accepts can name a connect flow's key,
 * even in a store that drops the flow's `connect` field.
 */
const CONNECT_KEY_PREFIX = "connect:"

const tokenResponse = type({
  access_token: "0 < string <= 4096",
  "token_type?": "string",
})

/**
 * Creates sign-in with one provider. Validates the configuration once, here.
 *
 * @throws {TypeError} When the provider id, a credential, an endpoint, the redirect URI, `signUp`
 *     or a number option is not valid.
 */
export function createOAuthSignIn(options: ConfirmableOAuthSignInOptions): ConfirmableOAuthSignIn
/**
 * Creates sign-in with one provider, whose callback creates a user without asking.
 *
 * @throws {TypeError} When the provider id, a credential, an endpoint, the redirect URI or a
 *     number option is not valid.
 */
export function createOAuthSignIn(options: OAuthSignInOptions): OAuthSignIn
export function createOAuthSignIn(
  options: OAuthSignInOptions | ConfirmableOAuthSignInOptions,
): OAuthSignIn | ConfirmableOAuthSignIn {
  const { provider, store, sessions } = options
  if (typeof provider.id !== "string" || !PROVIDER_ID.test(provider.id)) {
    throw new TypeError("provider.id must be 1 to 58 lower-case letters, digits or '-'")
  }
  requireText(provider.clientId, "provider.clientId")
  requireText(provider.clientSecret, "provider.clientSecret")
  const authorizationEndpoint = requireUrl(provider.authorizationEndpoint, "authorizationEndpoint")
  const tokenEndpoint = requireUrl(provider.tokenEndpoint, "tokenEndpoint")
  const userInfoEndpoint = requireUrl(provider.userInfoEndpoint, "userInfoEndpoint")
  const redirectUri = requireRedirectUri(options.redirectUri)
  const ttlMs = positiveInteger(
    options.flowTtlSeconds ?? DEFAULT_FLOW_TTL_SECONDS,
    "flowTtlSeconds",
    undefined,
    TypeError,
  ) *
    1000
  const timeoutMs = positiveInteger(
    options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    "timeoutMs",
    undefined,
    TypeError,
  )
  const send = options.fetch ?? ((request: Request) => fetch(request))
  const clock = options.clock ?? systemClock
  const method = `oauth:${provider.id}`
  const flows = options.flows ?? createMemoryOAuthFlowStore({ clock })
  const signUp = "signUp" in options ? options.signUp : undefined
  if (signUp !== undefined && signUp !== "confirm") {
    throw new TypeError(`signUp must be "confirm" or left out`)
  }

  /** Where the flow of `state` is kept: under the state itself, or under the connect prefix. */
  function flowKey(state: string, connect: boolean): string {
    return connect ? `${CONNECT_KEY_PREFIX}${method}:${state}` : state
  }

  function authorizationUrl(): Promise<OAuthAuthorization> {
    return startFlow(undefined)
  }

  async function connectUrl(userId: number): Promise<OAuthAuthorization> {
    if (!Number.isSafeInteger(userId) || userId < 1) {
      throw new TypeError("userId must be a positive integer")
    }
    await liveUser(userId)
    return await startFlow(userId)
  }

  /** Keeps a fresh flow, bound to the user `connect` when given, and builds its URL. */
  async function startFlow(connect: number | undefined): Promise<OAuthAuthorization> {
    const state = randomBase64Url(STATE_BYTES)
    const verifier = randomBase64Url(VERIFIER_BYTES)
    const expiresAt = clock.now() + ttlMs
    await flows.put(
      flowKey(state, connect !== undefined),
      connect === undefined ? { verifier } : { verifier, connect },
      new Date(expiresAt),
    )

    const url = new URL(authorizationEndpoint)
    for (const [name, value] of Object.entries(provider.authorizationParams ?? {})) {
      url.searchParams.set(name, value)
    }
    url.searchParams.set("response_type", "code")
    url.searchParams.set("client_id", provider.clientId)
    url.searchParams.set("redirect_uri", redirectUri)
    url.searchParams.set("scope", provider.scopes.join(" "))
    url.searchParams.set("state", state)
    url.searchParams.set("code_challenge", await pkceChallenge(verifier))
    url.searchParams.set("code_challenge_method", "S256")
    return { url, state, expiresAt: new Date(expiresAt) }
  }

  /**
   * Removes the flow for `state` and returns it when it is live and the browser holds the same state.
   * The store's `take` deletes it first, so it is gone on every exit. With `connect` it must be a
   * flow `connectUrl` started, and without it one that `authorizationUrl` started.
   */
  async function takeFlow(
    state: string,
    browserState: unknown,
    connect: boolean,
  ): Promise<OAuthTakenFlow> {
    if (!STATE_SHAPE.test(state)) throw new OAuthSignInError("invalid-state")
    const flow = await flows.take(flowKey(state, connect))
    const rightKind = connect ? flow?.connect !== undefined : flow?.connect === undefined
    if (!flow || flow.signUp || !rightKind || typeof browserState !== "string") {
      throw new OAuthSignInError("invalid-state")
    }
    const same = await constantTimeEquals(await sha256Hex(state), await sha256Hex(browserState))
    // Checked here too, so a store that ignores `expiresAt` still cannot complete a stale flow.
    const live = flow.expiresAt instanceof Date && flow.expiresAt.getTime() > clock.now()
    if (!same || !live) throw new OAuthSignInError("invalid-state")
    return flow
  }

  async function request(
    build: () => Request,
    failure: OAuthFailure,
  ): Promise<unknown> {
    let response: Response
    try {
      response = await send(build())
    } catch (cause) {
      throw new OAuthSignInError(failure, { cause })
    }
    if (isRedirect(response) || !response.ok) {
      await response.body?.cancel().catch(() => undefined)
      throw new OAuthSignInError(failure)
    }
    try {
      return await readBoundedJson(response, { maxBytes: MAX_RESPONSE_BYTES, timeoutMs })
    } catch (cause) {
      // JSON.parse quotes the start of the body in its message, and a token answer carries secrets,
      // so a parse failure keeps no cause. The size and stall errors name only their limits.
      if (cause instanceof SyntaxError) throw new OAuthSignInError(failure)
      throw new OAuthSignInError(failure, { cause })
    }
  }

  async function exchangeCode(code: string, verifier: string): Promise<string> {
    const body = await request(() =>
      new Request(tokenEndpoint, {
        method: "POST",
        headers: { accept: "application/json" },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          code,
          redirect_uri: redirectUri,
          client_id: provider.clientId,
          client_secret: provider.clientSecret,
          code_verifier: verifier,
        }),
        // Following a redirect would carry the client secret or authorization code elsewhere.
        redirect: "manual",
        signal: AbortSignal.timeout(timeoutMs),
      }), "token-exchange-failed")
    const { error, data } = validate(tokenResponse, body)
    if (error) throw new OAuthSignInError("token-exchange-failed")
    if (data.token_type !== undefined && data.token_type.toLowerCase() !== "bearer") {
      throw new OAuthSignInError("token-exchange-failed")
    }
    return data.access_token
  }

  function getJson(url: string, accessToken: string): Promise<unknown> {
    return request(() =>
      new Request(url, {
        headers: { accept: "application/json", authorization: `Bearer ${accessToken}` },
        // Following a redirect would carry the bearer access token to wherever `Location` points.
        redirect: "manual",
        signal: AbortSignal.timeout(timeoutMs),
      }), "profile-failed")
  }

  async function fetchProfile(accessToken: string): Promise<OAuthProfile> {
    const body = await getJson(userInfoEndpoint, accessToken)
    let profile: OAuthProfile | null
    try {
      profile = keyable(provider.profile(body))
      if (profile && provider.completeProfile) {
        const context: OAuthProfileContext = {
          getJson: (url) => getJson(requireUrl(url, "completeProfile URL"), accessToken),
        }
        profile = keyable(await provider.completeProfile(profile, context))
      }
    } catch (cause) {
      if (cause instanceof OAuthSignInError) throw cause
      throw new OAuthSignInError("invalid-profile", { cause })
    }
    if (!profile) throw new OAuthSignInError("invalid-profile")
    return profile
  }

  async function liveUser(userId: number, source = store): Promise<AuthUser> {
    const user = await source.findUser(userId)
    if (!user || user.deletedAt !== null) throw new OAuthSignInError("user-deleted")
    return user
  }

  /**
   * Finds or creates the key for this `sub`. The decision, in order:
   *
   * 1. A key with this method and `sub` exists → sign in its user, whatever the email says now.
   * 2. The provider vouches for the address and a user owns it proven → add a proven key to that
   *    user (linking).
   * 3. The provider vouches for the address and nobody owns it → a new user with a proven key; the
   *    store evicts every other user's unproven claim to the address.
   * 4. Otherwise → a new user with a key that carries no address.
   *
   * With `create` false it stops before 3 and 4 and returns null.
   */
  async function resolveKey(profile: OAuthProfile, create: true): Promise<Resolved>
  async function resolveKey(profile: OAuthProfile, create: boolean): Promise<Resolved | null>
  async function resolveKey(profile: OAuthProfile, create: boolean): Promise<Resolved | null> {
    const email = profile.emailVerified === true ? normalizeEmail(profile.email) : null
    for (let attempt = 1;; attempt++) {
      try {
        const existing = await store.findKey(method, profile.subject)
        if (existing) {
          return {
            user: await liveUser(existing.userId),
            key: existing,
            outcome: OAuthOutcome.SignedIn,
          }
        }
        const now = new Date(clock.now())
        const newKey = {
          method,
          subject: profile.subject,
          email,
          secret: null,
          provenAt: email === null ? null : now,
        }
        const ownerId = email === null ? null : await store.findUserIdByProvenEmail(email)
        if (ownerId !== null) {
          const user = await liveUser(ownerId)
          return { user, key: await store.addKey(user.id, newKey), outcome: OAuthOutcome.Linked }
        }
        if (!create) return null
        const created = await store.createUserWithKey(newKey)
        return { ...created, outcome: OAuthOutcome.SignedUp }
      } catch (error) {
        // A parallel callback created this key, or someone proved the address, between the reads
        // and the write. Reading again resolves it.
        if (!(error instanceof AuthConflictError) || attempt >= RESOLVE_ATTEMPTS) throw error
      }
    }
  }

  async function handleCallback(
    input: OAuthCallbackInput,
  ): Promise<OAuthSignInResult | OAuthPendingSignUp> {
    const state = input.query.get("state")
    if (state === null || state === "") throw new OAuthSignInError("invalid-request")
    const profile = await redeem(input.query, await takeFlow(state, input.browserState, false))
    const resolved = await resolveKey(profile, signUp === undefined)
    if (!resolved) return await holdSignUp(profile)
    return await startSession(resolved, profile, input.device)
  }

  /** Reads the profile the callback's code stands for, once its flow was taken. */
  async function redeem(query: URLSearchParams, flow: OAuthTakenFlow): Promise<OAuthProfile> {
    if (query.has("error")) throw new OAuthSignInError("provider-error")
    const code = query.get("code")
    if (code === null || code === "") throw new OAuthSignInError("invalid-request")
    return await fetchProfile(await exchangeCode(code, flow.verifier))
  }

  async function handleConnectCallback(
    input: OAuthConnectCallbackInput,
  ): Promise<OAuthConnectResult> {
    const state = input.query.get("state")
    if (state === null || state === "") throw new OAuthSignInError("invalid-request")
    const flow = await takeFlow(state, input.browserState, true)
    // The flow is bound to the user who started it: another user's session cannot complete it.
    const userId = flow.connect
    if (userId !== input.userId) throw new OAuthSignInError("invalid-state")
    const profile = await redeem(input.query, flow)
    if (input.withTransaction) {
      return await input.withTransaction((tx) => connectKey(tx, userId, profile))
    }
    return await connectKey(store, userId, profile)
  }

  /**
   * Puts the key for this `sub` on the user `userId`, and on nobody else:
   *
   * 1. A key with this method and `sub` exists on this user → nothing is written.
   * 2. It exists on another user → refused as `identity-taken`.
   * 3. Otherwise → the key is added to this user. It carries the address, proven, only when the
   *    provider vouches for it and no other user owns it proven; otherwise it carries none.
   */
  async function connectKey(
    store: AuthStore,
    userId: number,
    profile: OAuthProfile,
  ): Promise<OAuthConnectResult> {
    const vouched = profile.emailVerified === true ? normalizeEmail(profile.email) : null
    for (let attempt = 1;; attempt++) {
      try {
        const user = await liveUser(userId, store)
        const existing = await store.findKey(method, profile.subject)
        if (existing) {
          if (existing.userId !== user.id) throw new OAuthSignInError("identity-taken")
          return { user, key: existing, outcome: OAuthOutcome.AlreadyConnected, profile }
        }
        const ownerId = vouched === null ? null : await store.findUserIdByProvenEmail(vouched)
        const email = ownerId === null || ownerId === user.id ? vouched : null
        const key = await store.addKey(user.id, {
          method,
          subject: profile.subject,
          email,
          secret: null,
          provenAt: email === null ? null : new Date(clock.now()),
        })
        return { user, key, outcome: OAuthOutcome.Connected, profile }
      } catch (error) {
        // A parallel callback added this key, or someone proved the address, between the reads and
        // the write. Reading again resolves it.
        if (!(error instanceof AuthConflictError) || attempt >= RESOLVE_ATTEMPTS) throw error
      }
    }
  }

  async function startSession(
    { user, key, outcome }: Resolved,
    profile: OAuthProfile,
    device: SessionDevice | undefined,
  ): Promise<OAuthSignInResult> {
    const secondFactor = options.secondFactorFor
      ? await options.secondFactorFor(user)
      : SecondFactorStatus.NotRequired
    const session = await sessions.create(
      { userId: user.id, keyId: key.id, secondFactor },
      device,
    )
    return { user, key, session, outcome, profile }
  }

  /** Where a pending sign-up's token is kept: this sign-in's method and the token's hash. */
  async function signUpKey(token: string): Promise<string> {
    return `${SIGN_UP_KEY_PREFIX}${method}:${await sha256Hex(token)}`
  }

  /** Keeps `profile` under the hash of a fresh token until the person confirms the sign-up. */
  async function holdSignUp(profile: OAuthProfile): Promise<OAuthPendingSignUp> {
    const token = randomBase64Url(STATE_BYTES)
    const expiresAt = new Date(clock.now() + SIGN_UP_TTL_MS)
    const { subject, email, emailVerified, name, avatarUrl } = profile
    const signUp: OAuthProfile = { subject, email, emailVerified }
    if (name !== undefined) signUp.name = name
    if (avatarUrl !== undefined) signUp.avatarUrl = avatarUrl
    await flows.put(
      await signUpKey(token),
      { verifier: randomBase64Url(VERIFIER_BYTES), signUp },
      expiresAt,
    )
    return { outcome: OAuthOutcome.PendingSignUp, profile, token, expiresAt }
  }

  async function confirmSignUp(
    token: string,
    device?: SessionDevice,
  ): Promise<OAuthSignInResult> {
    if (typeof token !== "string" || token === "") throw new OAuthSignInError("invalid-sign-up")
    const entry = await flows.take(await signUpKey(token))
    // Checked here too, so a store that ignores `expiresAt` still cannot confirm a stale sign-up.
    const live = entry?.expiresAt instanceof Date && entry.expiresAt.getTime() > clock.now()
    const profile = live ? keyable(entry.signUp ?? null) : null
    if (!profile) throw new OAuthSignInError("invalid-sign-up")
    return await startSession(await resolveKey(profile, true), profile, device)
  }

  async function disconnect(userId: number, keyId: number): Promise<boolean> {
    const key = await store.findKeyById(keyId)
    if (!key || key.userId !== userId || key.method !== method) return false
    return await store.deleteKey(userId, key.id)
  }

  const signIn: ConfirmableOAuthSignIn = {
    method,
    authorizationUrl,
    handleCallback,
    confirmSignUp,
    disconnect,
    connectUrl,
    handleConnectCallback,
  }
  return signIn
}

/** How {@link createOAuthSignIn} resolved a profile to a user and key. */
interface Resolved {
  user: AuthUser
  key: AuthKey
  outcome: OAuthSignInResult["outcome"]
}

/**
 * `profile` with its display fields cleaned (`cleanOAuthProfile`) when the store can key its
 * subject, otherwise null.
 */
function keyable(profile: OAuthProfile | null): OAuthProfile | null {
  if (
    !profile || !isStoreText(profile.subject) || profile.subject.length === 0 ||
    profile.subject.length > MAX_SUBJECT_LENGTH
  ) {
    return null
  }
  return cleanOAuthProfile(profile)
}

/** The S256 code challenge: base64url (unpadded) of the SHA-256 of the verifier (RFC 7636). */
export async function pkceChallenge(verifier: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))
  return encodeBase64Url(new Uint8Array(digest))
}

function requireText(value: unknown, name: string): void {
  if (typeof value !== "string" || value.trim() === "") {
    throw new TypeError(`${name} must be a non-empty string`)
  }
}

/** A 3xx to a `redirect: "manual"` request; a browser reports it as `opaqueredirect`. */
function isRedirect(response: Response): boolean {
  return response.type === "opaqueredirect" || (response.status >= 300 && response.status < 400)
}

function requireUrl(value: unknown, name: string): string {
  const url = typeof value === "string" && URL.canParse(value) ? new URL(value) : null
  if (!url || url.protocol !== "https:") throw new TypeError(`${name} must be an https: URL`)
  return url.href
}

function requireRedirectUri(value: unknown): string {
  const url = typeof value === "string" && URL.canParse(value) ? new URL(value) : null
  if (!url || (url.protocol !== "https:" && url.protocol !== "http:")) {
    throw new TypeError("redirectUri must be an absolute http: or https: URL")
  }
  // As given, not `url.href`: the provider compares it with the registered URI character by
  // character, and `href` can add a trailing slash.
  return value as string
}
