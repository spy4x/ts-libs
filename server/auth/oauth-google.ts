/**
 * Google's {@link OAuthProviderConfig} for `createOAuthSignIn` from `@spy4x/server/auth/oauth`.
 *
 * The endpoints are the ones Google's OpenID Connect discovery document
 * (`https://accounts.google.com/.well-known/openid-configuration`) names. The person is read from
 * the user-info endpoint: `sub` is Google's stable user id, and `email_verified` must be the boolean
 * `true` for a valid `@gmail.com` / `@googlemail.com` address or with a non-empty `hd` claim before
 * the address counts as vouched for. `name` and `picture` (scope `profile`) become the profile's
 * display `name` and `avatarUrl`, cleaned as `OAuthProfile` describes.
 *
 * @module
 */

import { type } from "arktype"
import { validate } from "@spy4x/validation"

import { normalizeEmail } from "./model.ts"
import type { OAuthProfile, OAuthProviderConfig } from "./oauth.ts"
import { cleanOAuthProfile } from "./oauth-profile.ts"

/** Google's authorization endpoint. */
export const GOOGLE_AUTHORIZATION_ENDPOINT = "https://accounts.google.com/o/oauth2/v2/auth"
/** Google's token endpoint. */
export const GOOGLE_TOKEN_ENDPOINT = "https://oauth2.googleapis.com/token"
/** Google's OpenID Connect user-info endpoint. */
export const GOOGLE_USERINFO_ENDPOINT = "https://openidconnect.googleapis.com/v1/userinfo"
/**
 * The scopes that make Google answer `sub`, `email` and `email_verified` (`openid`, `email`), and
 * the person's `name` and `picture` (`profile`).
 */
export const GOOGLE_DEFAULT_SCOPES: readonly string[] = ["openid", "email", "profile"]

/** Options of {@link createGoogleOAuthProvider}. */
export interface GoogleOAuthOptions {
  /** The OAuth client id from the Google Cloud console. */
  clientId: string
  /** The OAuth client secret. Read it from the environment; never commit it. */
  clientSecret: string
  /** Defaults to {@link GOOGLE_DEFAULT_SCOPES}. Keep `openid` and `email` when you replace them. */
  scopes?: readonly string[]
  /** Extra authorization parameters, such as `{ prompt: "select_account" }`. */
  authorizationParams?: Readonly<Record<string, string>>
}

const googleUserInfo = type({
  sub: "string",
  "email?": "string",
  // Read as unknown: only the boolean `true` vouches, and any other value still signs the person in.
  "email_verified?": "unknown",
  // Read as unknown: a non-string `hd` is ignored as absent, and the person still signs in.
  "hd?": "unknown",
  // Read as unknown: a name or picture of another type is dropped, and the person still signs in.
  "name?": "unknown",
  "picture?": "unknown",
})

function isAuthoritativeGoogleEmail(
  email: string | null,
  emailVerified: unknown,
  hd: unknown,
): boolean {
  if (email === null || emailVerified !== true) return false
  const normalized = normalizeEmail(email)
  if (normalized === null) return false
  if (normalized.endsWith("@gmail.com") || normalized.endsWith("@googlemail.com")) return true
  return typeof hd === "string" && hd.trim().length > 0
}

/**
 * Reads Google's user-info answer. `emailVerified` is true only when `email_verified` is boolean
 * `true`, `email` is a valid address, and either its domain is `@gmail.com` or `@googlemail.com` or
 * `hd` is a non-empty string; `name` and `picture` become `name` and `avatarUrl`, cleaned, and are
 * left out when they do not survive. Null when `sub` is missing or the body is not an object of the
 * expected shape.
 */
export function readGoogleProfile(body: unknown): OAuthProfile | null {
  const { error, data } = validate(googleUserInfo, body)
  if (error) return null
  const email = data.email ?? null
  return cleanOAuthProfile({
    subject: data.sub,
    email,
    emailVerified: isAuthoritativeGoogleEmail(email, data.email_verified, data.hd),
    name: data.name,
    avatarUrl: data.picture,
  })
}

/** Google as an {@link OAuthProviderConfig}, method `oauth:google`. */
export function createGoogleOAuthProvider(options: GoogleOAuthOptions): OAuthProviderConfig {
  return {
    id: "google",
    clientId: options.clientId,
    clientSecret: options.clientSecret,
    authorizationEndpoint: GOOGLE_AUTHORIZATION_ENDPOINT,
    tokenEndpoint: GOOGLE_TOKEN_ENDPOINT,
    userInfoEndpoint: GOOGLE_USERINFO_ENDPOINT,
    scopes: options.scopes ?? GOOGLE_DEFAULT_SCOPES,
    authorizationParams: options.authorizationParams,
    profile: readGoogleProfile,
  }
}
