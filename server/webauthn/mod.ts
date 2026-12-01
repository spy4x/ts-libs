/**
 * `@spy4x/server/webauthn` — passkeys (WebAuthn level 3) for a relying party: the options a browser
 * needs to create or use a passkey, and the checks on what it sends back.
 *
 * Kept small on purpose:
 *
 * - Only ES256 (COSE -7, P-256) and RS256 (COSE -257, a modulus of at least 2048 bits) keys are
 *   accepted. Every mainstream passkey provider offers ES256.
 * - A second factor or a step-up must pass the person's `userId` to `verifyAuthentication`: the
 *   `allow` list only tells the browser what to offer, and is not checked again here.
 * - User verification (the device's fingerprint, face or PIN) is required on every ceremony, so a
 *   passkey alone is a full sign-in, never a weaker factor.
 * - Attestation is neither requested nor checked: options ask for `"none"`, and the attestation
 *   statement of a response is ignored whatever its format, as the specification lets a client do
 *   itself. Nothing here trusts where an authenticator came from, and nothing fetches a
 *   certificate revocation list named by a certificate the client sent.
 * - Every function is pure apart from random bytes and the clock. The caller stores the challenge
 *   and the credential. A challenge is single-use: take it out of the store (get and delete in one
 *   step) before calling a `verify` function, so a second response for it finds nothing.
 *
 * Parsing (CBOR, COSE keys, authenticator data, DER signatures and their WebCrypto import) comes
 * from `@simplewebauthn/server`'s helpers. Each check is written out below, in the order of the
 * specification's "Registering a New Credential" (section 7.1) and "Verifying an Authentication
 * Assertion" (section 7.2). Those helpers are one entry point that also parses X.509 certificates,
 * so importing this module installs the `reflect-metadata` polyfill: it adds `Reflect.metadata`,
 * `Reflect.defineMetadata` and their siblings to the global `Reflect`, once per process.
 *
 * Passkeys for a relying party. Four functions and two response schemas. Adding a
 * passkey, with the app's own storage declared:
 *
 * ```ts
 * import { type } from "arktype"
 * import {
 *   registrationOptions,
 *   registrationResponseSchema,
 *   verifyRegistration,
 *   type WebAuthnChallenge,
 *   type WebAuthnCredential,
 * } from "@spy4x/server/webauthn"
 *
 * declare const challenges: {
 *   put(key: string, challenge: WebAuthnChallenge): Promise<void>
 *   // Get and delete in one step, so a challenge answers one response only.
 *   take(key: string): Promise<WebAuthnChallenge | null>
 * }
 * declare function saveCredential(
 *   userId: string,
 *   credential: Omit<WebAuthnCredential, "userId">,
 * ): Promise<void>
 *
 * const rp = { id: "example.com", name: "Example", origins: ["https://app.example.com"] }
 *
 * // Step 1: the options for `navigator.credentials.create()`.
 * export async function startAddingPasskey(userId: string, email: string) {
 *   const { options, challenge } = registrationOptions(rp, { user: { id: userId, name: email } })
 *   await challenges.put(`add:${userId}`, challenge)
 *   return options
 * }
 *
 * // Step 2: the browser's response.
 * export async function finishAddingPasskey(userId: string, body: unknown): Promise<boolean> {
 *   const response = registrationResponseSchema(body)
 *   if (response instanceof type.errors) return false
 *   const challenge = await challenges.take(`add:${userId}`)
 *   if (!challenge) return false
 *   const result = await verifyRegistration(rp, { response, challenge })
 *   if (!result.ok) return false
 *   // id, publicKey, counter, transports, backupEligible
 *   await saveCredential(userId, result.credential)
 *   return true
 * }
 * ```
 *
 * Signing in is the same shape. `authenticationOptions(rp)` with no `allow` list lets the browser
 * offer every passkey for the site (the picker and autofill); the app looks the credential up by
 * `response.id`, and `verifyAuthentication(rp, { response, challenge, credential })` returns the
 * new counter to store, or a reason (`WebAuthnRefusal`) such as `wrong_origin` or
 * `counter_regressed`.
 *
 * When the app already knows who the person is (a second factor after a password, or a step-up
 * before a sensitive action), it passes that person's id too: `verifyAuthentication(rp, {
 * response, challenge, credential, userId })`. The `allow` list only tells the browser which
 * passkeys to offer; without `userId`, a valid passkey of another account would pass.
 *
 * ## What it checks
 *
 * Every ceremony: the client data's `type` names the right ceremony; its challenge is the stored
 * one and has not expired (five minutes); its origin is one of `rp.origins` exactly, and it ran in
 * no other site's frame; the authenticator data is for `SHA-256(rp.id)`; the person was present
 * and verified (fingerprint, face or PIN); a backed-up flag comes with the backup-eligible flag.
 *
 * Registration also: the attested credential's id is the response's and at most 1023 bytes, and
 * its key is ES256 with a point on P-256 or RS256 with a modulus of at least 2048 bits. At most 16
 * transports of at most 32 characters each are accepted; unknown and repeated ones are dropped.
 * Sign-in also: the response names the stored credential; the credential belongs to `userId` when
 * the app passes one; without `userId`, the response carries a user handle; a user handle that is
 * present is the credential's owner; the backup-eligible flag matches the stored one, when one is
 * stored; the signature over the authenticator data and the client data's hash verifies with the
 * stored key; and the counter went up, unless both it and the stored one are zero, as synced
 * passkeys send. The counter is compared only after the signature verified, so a forged response
 * cannot make a real passkey look cloned.
 *
 * ## What it does not do
 *
 * - No attestation. Options ask for `"none"` and the statement is ignored, so no certificate is
 *   parsed and no revocation list is fetched.
 * - No storage. The app keeps challenges (single-use, so take them out with an atomic
 *   get-and-delete) and credentials, and refuses to register a credential id it already has.
 * - No algorithms but ES256 and RS256, and no ceremony without user verification.
 *
 * @module
 */

import {
  cose,
  decodeAttestationObject,
  decodeCredentialPublicKey,
  parseAuthenticatorData,
  verifySignature,
} from "@simplewebauthn/server/helpers"
import type {
  PublicKeyCredentialCreationOptionsJSON,
  PublicKeyCredentialRequestOptionsJSON,
} from "@simplewebauthn/server"
import { decodeBase64Url, encodeBase64Url } from "@std/encoding/base64url"
import { encodeHex } from "@std/encoding/hex"
import { type Type, type } from "arktype"
import { type NowFn, systemNow } from "@spy4x/platform/universal/time"

export type { PublicKeyCredentialCreationOptionsJSON, PublicKeyCredentialRequestOptionsJSON }

/**
 * How a browser can reach an authenticator, as `AuthenticatorAttestationResponse.getTransports()`
 * says.
 */
export type AuthenticatorTransport =
  | "ble"
  | "cable"
  | "hybrid"
  | "internal"
  | "nfc"
  | "smart-card"
  | "usb"

/** COSE algorithm ids accepted for a passkey's key: ES256 (-7) and RS256 (-257). */
export const WEBAUTHN_ALGORITHMS: readonly number[] = [-7, -257]
/** How long a challenge stays valid, and the `timeout` the browser is given: five minutes. */
export const WEBAUTHN_CHALLENGE_TTL_MS = 5 * 60_000
/** Longest credential id the specification allows, in bytes. */
const MAX_CREDENTIAL_ID_BYTES = 1023
const CHALLENGE_BYTES = 32
/** The smallest RSA modulus accepted, in bits (NIST SP 800-131A). */
const MIN_RSA_BITS = 2048
const TRANSPORTS: readonly string[] = [
  "ble",
  "cable",
  "hybrid",
  "internal",
  "nfc",
  "smart-card",
  "usb",
]

/** Who the passkeys belong to: the site, as the browser sees it. */
export interface WebAuthnRelyingParty {
  /** The RP ID: the site's registrable domain or a host under it, such as `"example.com"`. */
  id: string
  /** The name a passkey dialog shows, such as the product's name. */
  name: string
  /** Every origin a ceremony may come from, such as `["https://app.example.com"]`. Exact match. */
  origins: readonly string[]
}

/** A challenge the caller stores between the options and the response. */
export interface WebAuthnChallenge {
  /** The challenge, base64url, as it appears in the options and in the client data. */
  value: string
  /** Epoch milliseconds after which a response to it is refused. */
  expiresAt: number
}

/** A stored passkey, as {@link verifyRegistration} returned it and the caller kept it. */
export interface WebAuthnCredential {
  /** The credential id, base64url. */
  id: string
  /** The COSE public key, exactly as {@link verifyRegistration} returned it. */
  publicKey: Uint8Array
  /** The last signature counter accepted for it. */
  counter: number
  /** The user id it was registered for: the `user.id` given to {@link registrationOptions}. */
  userId: string
  /** How the browser can reach the authenticator, if it said. */
  transports?: AuthenticatorTransport[]
  /**
   * Whether the passkey can be synced (the backup-eligible flag at registration). An authenticator
   * never changes it, so when it is stored, a sign-in that reports otherwise is refused. Absent on
   * credentials stored before it existed, and then not checked.
   */
  backupEligible?: boolean
}

/** Why a response was refused. */
export type WebAuthnRefusal =
  /**
   * Not a WebAuthn response, one whose bytes do not parse, an EC key off its curve, or flags that
   * contradict each other or the stored credential's backup eligibility.
   */
  | "malformed"
  /** A response to the other ceremony: a sign-in sent to registration, or the reverse. */
  | "wrong_type"
  /** The response answers a different challenge (another ceremony's, or an old one). */
  | "challenge_mismatch"
  /** The challenge outlived {@link WEBAUTHN_CHALLENGE_TTL_MS}. */
  | "challenge_expired"
  /** The ceremony ran on an origin that is not listed, or inside another site's frame. */
  | "wrong_origin"
  /** The authenticator signed for another RP ID. */
  | "wrong_rp_id"
  /** The authenticator did not report the person present. */
  | "user_not_present"
  /** The authenticator did not verify the person (no fingerprint, face or PIN). */
  | "user_not_verified"
  /** The key is not ES256 on P-256, nor RS256 with a modulus of at least 2048 bits. */
  | "unsupported_algorithm"
  /** The response names another credential, or another user than the credential's. */
  | "wrong_credential"
  /** The signature does not verify with the stored key. */
  | "bad_signature"
  /**
   * The signature counter did not go up. A valid signature with an old counter can mean a cloned
   * authenticator; the caller should log it against the credential.
   */
  | "counter_regressed"

/** The result of a `verify` function. */
export type WebAuthnResult<T> = { ok: true } & T | { ok: false; reason: WebAuthnRefusal }

/** What {@link registrationOptions} and {@link authenticationOptions} produce. */
export interface WebAuthnOptions<T> {
  /** Send these to the browser, as JSON. */
  options: T
  /** Store this until the response comes back. */
  challenge: WebAuthnChallenge
}

/** Parameters of {@link registrationOptions}. */
export interface RegistrationOptionsInput {
  /** The person adding a passkey. `id` is the app's user id; it must not be an e-mail address. */
  user: { id: string; name: string; displayName?: string }
  /** The person's existing passkeys, so the same authenticator is not registered twice. */
  exclude?: readonly Pick<WebAuthnCredential, "id" | "transports">[]
  /** The time source for the challenge's expiry. Defaults to the system clock. */
  now?: NowFn
}

/** Parameters of {@link authenticationOptions}. */
export interface AuthenticationOptionsInput {
  /**
   * The passkeys the browser should offer, when the app already knows who the person is (a
   * second factor, or a step-up before a sensitive action). The browser uses this list; the server
   * does not see it again, so pass the same person's id as `userId` to
   * {@link verifyAuthentication}. Leave it empty for a sign-in where the person has not said who
   * they are yet (the passkey picker or autofill): the browser then offers every passkey for the
   * site.
   */
  allow?: readonly Pick<WebAuthnCredential, "id" | "transports">[]
  /** The time source for the challenge's expiry. Defaults to the system clock. */
  now?: NowFn
}

const base64Url: Type<string> = type(/^[A-Za-z0-9_-]{1,65536}$/)

/** A registration response that passed {@link registrationResponseSchema}. */
export interface RegistrationResponse {
  /** The credential id, base64url. */
  id: string
  /** The same id, as the browser sent it raw, base64url. */
  rawId: string
  /** Always `"public-key"`. */
  type: "public-key"
  /** What the authenticator answered, each part base64url. */
  response: { clientDataJSON: string; attestationObject: string; transports?: string[] }
}

/** An authentication response that passed {@link authenticationResponseSchema}. */
export interface AuthenticationResponse {
  /** The credential id, base64url. */
  id: string
  /** The same id, as the browser sent it raw, base64url. */
  rawId: string
  /** Always `"public-key"`. */
  type: "public-key"
  /** What the authenticator answered, each part base64url. */
  response: {
    clientDataJSON: string
    authenticatorData: string
    signature: string
    userHandle?: string | null
  }
}

/** A registration response, as `PublicKeyCredential.toJSON()` makes it after `create()`. */
export const registrationResponseSchema: Type<RegistrationResponse> = type({
  id: base64Url,
  rawId: base64Url,
  type: "'public-key'",
  response: {
    clientDataJSON: base64Url,
    attestationObject: base64Url,
    "transports?": "(string <= 32)[] <= 16",
  },
})

/** An authentication response, as `PublicKeyCredential.toJSON()` makes it after `get()`. */
export const authenticationResponseSchema: Type<AuthenticationResponse> = type({
  id: base64Url,
  rawId: base64Url,
  type: "'public-key'",
  response: {
    clientDataJSON: base64Url,
    authenticatorData: base64Url,
    signature: base64Url,
    "userHandle?": base64Url.or("null"),
  },
})

const clientDataSchema = type({
  type: "string",
  challenge: "string",
  origin: "string",
  "crossOrigin?": "boolean",
  "topOrigin?": "string",
})

/** What {@link verifyRegistration} returns on success: store all of it. */
export interface RegisteredPasskey {
  /** The new passkey; the app adds the user id and stores it. */
  credential: Omit<WebAuthnCredential, "userId">
  /** The passkey can be synced to the person's other devices (backup eligible). */
  multiDevice: boolean
  /** The passkey is synced right now (backed up). */
  backedUp: boolean
}

/** What {@link verifyAuthentication} returns on success. */
export interface AuthenticatedPasskey {
  /** Store this as the credential's new `counter`. */
  counter: number
  /** The passkey is synced right now (backed up); it can change between sign-ins. */
  backedUp: boolean
}

/**
 * Options for `navigator.credentials.create()`, asking for a discoverable passkey with user
 * verification, ES256 or RS256, and no attestation.
 */
export function registrationOptions(
  rp: WebAuthnRelyingParty,
  input: RegistrationOptionsInput,
): WebAuthnOptions<PublicKeyCredentialCreationOptionsJSON> {
  if (!input.user.id) throw new Error("registrationOptions: user.id is required")
  if (!input.user.name) throw new Error("registrationOptions: user.name is required")
  const challenge = newChallenge(input.now)
  return {
    challenge,
    options: {
      challenge: challenge.value,
      rp: { id: rp.id, name: rp.name },
      user: {
        id: userHandle(input.user.id),
        name: input.user.name,
        displayName: input.user.displayName ?? input.user.name,
      },
      pubKeyCredParams: WEBAUTHN_ALGORITHMS.map((alg) => ({ alg, type: "public-key" })),
      timeout: WEBAUTHN_CHALLENGE_TTL_MS,
      attestation: "none",
      excludeCredentials: (input.exclude ?? []).map(descriptor),
      authenticatorSelection: {
        residentKey: "required",
        requireResidentKey: true,
        userVerification: "required",
      },
    },
  }
}

/** Options for `navigator.credentials.get()`, requiring user verification. */
export function authenticationOptions(
  rp: WebAuthnRelyingParty,
  input: AuthenticationOptionsInput = {},
): WebAuthnOptions<PublicKeyCredentialRequestOptionsJSON> {
  const challenge = newChallenge(input.now)
  return {
    challenge,
    options: {
      challenge: challenge.value,
      rpId: rp.id,
      timeout: WEBAUTHN_CHALLENGE_TTL_MS,
      allowCredentials: (input.allow ?? []).map(descriptor),
      userVerification: "required",
    },
  }
}

/**
 * Checks a registration response against the challenge taken from the store. On success the
 * caller stores the credential for the user, after making sure no stored credential has its id.
 */
export async function verifyRegistration(
  rp: WebAuthnRelyingParty,
  input: { response: RegistrationResponse; challenge: WebAuthnChallenge; now?: NowFn },
): Promise<WebAuthnResult<RegisteredPasskey>> {
  const { response } = input
  if (response.id !== response.rawId) return refuse("malformed")
  const client = checkClientData(rp, response.response.clientDataJSON, "webauthn.create", input)
  if (client !== true) return refuse(client)

  let auth
  try {
    const attestation = decodeAttestationObject(
      decodeBase64Url(response.response.attestationObject),
    )
    const authData = attestation.get("authData")
    if (!(authData instanceof Uint8Array)) return refuse("malformed")
    auth = parseAuthenticatorData(authData)
  } catch {
    return refuse("malformed")
  }
  const flags = checkAuthenticatorData(auth)
  if (flags !== true) return refuse(flags)
  if (!(await rpIdMatches(rp.id, auth.rpIdHash))) return refuse("wrong_rp_id")
  if (!auth.flags.up) return refuse("user_not_present")
  if (!auth.flags.uv) return refuse("user_not_verified")

  const { credentialID, credentialPublicKey } = auth
  if (!auth.flags.at || !credentialID || !credentialPublicKey) return refuse("malformed")
  if (credentialID.byteLength > MAX_CREDENTIAL_ID_BYTES) return refuse("malformed")
  if (encodeBase64Url(credentialID) !== response.id) return refuse("malformed")
  const key = keyAlgorithm(credentialPublicKey)
  if (key === "malformed") return refuse("malformed")
  if (key === "unsupported") return refuse("unsupported_algorithm")

  // Unknown transports are dropped rather than refused: a newer browser may name one. Duplicates
  // go too, so what is stored is at most the seven known values.
  const transports = response.response.transports && [
    ...new Set(
      response.response.transports.filter((t): t is AuthenticatorTransport =>
        TRANSPORTS.includes(t)
      ),
    ),
  ]
  return {
    ok: true,
    credential: {
      id: response.id,
      publicKey: credentialPublicKey,
      counter: auth.counter,
      ...(transports ? { transports } : {}),
      backupEligible: auth.flags.be,
    },
    multiDevice: auth.flags.be,
    backedUp: auth.flags.bs,
  }
}

/**
 * Checks an authentication response against the challenge taken from the store and the stored
 * credential whose id is `response.id`. On success the caller stores the returned counter.
 */
export async function verifyAuthentication(
  rp: WebAuthnRelyingParty,
  input: {
    response: AuthenticationResponse
    challenge: WebAuthnChallenge
    credential: WebAuthnCredential
    /**
     * The person the app already identified, for a second factor or a step-up. When set, a
     * passkey of anyone else is refused as `wrong_credential`, even with a valid signature. Leave
     * it out only for a sign-in that identifies the person by the passkey itself; the response
     * must then carry a user handle, or it is refused as `wrong_credential`.
     */
    userId?: string
    now?: NowFn
  },
): Promise<WebAuthnResult<AuthenticatedPasskey>> {
  const { response, credential } = input
  if (response.id !== response.rawId) return refuse("malformed")
  if (response.id !== credential.id) return refuse("wrong_credential")
  if (input.userId !== undefined && input.userId !== credential.userId) {
    return refuse("wrong_credential")
  }
  // Section 7.2 step 6: a sign-in that identifies the person by the passkey alone needs the user
  // handle, and it must name the credential's owner.
  const handle = response.response.userHandle
  if (!handle && input.userId === undefined) return refuse("wrong_credential")
  if (handle && handle !== userHandle(credential.userId)) return refuse("wrong_credential")
  const client = checkClientData(rp, response.response.clientDataJSON, "webauthn.get", input)
  if (client !== true) return refuse(client)

  let authData, auth, signature, clientData
  try {
    authData = decodeBase64Url(response.response.authenticatorData)
    auth = parseAuthenticatorData(authData)
    signature = decodeBase64Url(response.response.signature)
    clientData = decodeBase64Url(response.response.clientDataJSON)
  } catch {
    return refuse("malformed")
  }
  const flags = checkAuthenticatorData(auth)
  if (flags !== true) return refuse(flags)
  if (!(await rpIdMatches(rp.id, auth.rpIdHash))) return refuse("wrong_rp_id")
  if (!auth.flags.up) return refuse("user_not_present")
  if (!auth.flags.uv) return refuse("user_not_verified")
  if (credential.backupEligible !== undefined && credential.backupEligible !== auth.flags.be) {
    return refuse("malformed")
  }
  if (keyAlgorithm(credential.publicKey) !== "ok") return refuse("unsupported_algorithm")

  const clientDataHash = new Uint8Array(await crypto.subtle.digest("SHA-256", clientData))
  const signed = new Uint8Array(authData.byteLength + clientDataHash.byteLength)
  signed.set(authData)
  signed.set(clientDataHash, authData.byteLength)
  let valid = false
  try {
    valid = await verifySignature({
      signature,
      data: signed,
      credentialPublicKey: new Uint8Array(credential.publicKey),
    })
  } catch {
    valid = false
  }
  if (!valid) return refuse("bad_signature")

  // Section 6.1.1: a counter of zero on both sides means the authenticator keeps none, which is
  // what synced passkeys send. Otherwise the new value must be greater than the stored one.
  if ((auth.counter > 0 || credential.counter > 0) && auth.counter <= credential.counter) {
    return refuse("counter_regressed")
  }
  return { ok: true, counter: auth.counter, backedUp: auth.flags.bs }
}

/** The user handle the options carry for an app user id: its UTF-8 bytes, base64url. */
function userHandle(userId: string): string {
  return encodeBase64Url(new TextEncoder().encode(userId))
}

function newChallenge(now: NowFn = systemNow): WebAuthnChallenge {
  const bytes = crypto.getRandomValues(new Uint8Array(CHALLENGE_BYTES))
  return { value: encodeBase64Url(bytes), expiresAt: now() + WEBAUTHN_CHALLENGE_TTL_MS }
}

function descriptor(credential: Pick<WebAuthnCredential, "id" | "transports">) {
  return {
    id: credential.id,
    type: "public-key" as const,
    ...(credential.transports ? { transports: credential.transports } : {}),
  }
}

function refuse(reason: WebAuthnRefusal): { ok: false; reason: WebAuthnRefusal } {
  return { ok: false, reason }
}

/** Section 7.1 steps 5–10 and 7.2 steps 10–14: the client data says what, where and for which. */
function checkClientData(
  rp: WebAuthnRelyingParty,
  clientDataJSON: string,
  ceremony: "webauthn.create" | "webauthn.get",
  input: { challenge: WebAuthnChallenge; now?: NowFn },
): true | WebAuthnRefusal {
  let parsed: unknown
  try {
    parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(
      decodeBase64Url(clientDataJSON),
    ))
  } catch {
    return "malformed"
  }
  const data = clientDataSchema(parsed)
  if (data instanceof type.errors) return "malformed"
  if (data.type !== ceremony) return "wrong_type"
  if (data.challenge !== input.challenge.value) return "challenge_mismatch"
  if ((input.now ?? systemNow)() > input.challenge.expiresAt) return "challenge_expired"
  if (!rp.origins.includes(data.origin)) return "wrong_origin"
  if (data.crossOrigin === true || data.topOrigin !== undefined) return "wrong_origin"
  return true
}

/** Section 6.3.3: a credential that is backed up must be backup eligible. */
function checkAuthenticatorData(
  auth: ReturnType<typeof parseAuthenticatorData>,
): true | WebAuthnRefusal {
  return auth.flags.bs && !auth.flags.be ? "malformed" : true
}

async function rpIdMatches(rpId: string, rpIdHash: Uint8Array): Promise<boolean> {
  const expected = new Uint8Array(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(rpId)),
  )
  return rpIdHash.byteLength === expected.byteLength &&
    expected.every((byte, i) => byte === rpIdHash[i])
}

/**
 * Whether a COSE key is ES256 on P-256 or RS256 with a modulus of at least 2048 bits, with the key
 * type that algorithm needs.
 */
function keyAlgorithm(publicKey: Uint8Array): "ok" | "unsupported" | "malformed" {
  let key
  try {
    key = decodeCredentialPublicKey(new Uint8Array(publicKey))
  } catch {
    return "malformed"
  }
  if (!(key instanceof Map)) return "malformed"
  const alg = key.get(cose.COSEKEYS.alg)
  const kty = key.get(cose.COSEKEYS.kty)
  if (alg === cose.COSEALG.ES256) {
    if (kty !== cose.COSEKTY.EC2 || key.get(cose.COSEKEYS.crv) !== cose.COSECRV.P256) {
      return "unsupported"
    }
    return onP256(key.get(cose.COSEKEYS.x), key.get(cose.COSEKEYS.y)) ? "ok" : "malformed"
  }
  if (alg === cose.COSEALG.RS256) {
    const n = key.get(cose.COSEKEYS.n)
    return kty === cose.COSEKTY.RSA && n instanceof Uint8Array && bitLength(n) >= MIN_RSA_BITS
      ? "ok"
      : "unsupported"
  }
  return "unsupported"
}

const P256_P = 0xffffffff00000001000000000000000000000000ffffffffffffffffffffffffn
const P256_B = 0x5ac635d8aa3a93e7b3ebbd55769886bc651d06b0cc53b0f63bce3c3e27d2604bn

/**
 * Whether `(x, y)` is a point on P-256: two 32-byte coordinates below the field prime with
 * y² = x³ − 3x + b. Deno's WebCrypto imports an off-curve point without complaint, so the check
 * is written out instead of left to `importKey`.
 */
function onP256(x: unknown, y: unknown): boolean {
  if (!(x instanceof Uint8Array) || !(y instanceof Uint8Array)) return false
  if (x.byteLength !== 32 || y.byteLength !== 32) return false
  const big = (bytes: Uint8Array) => BigInt(`0x${encodeHex(bytes)}`)
  const [px, py] = [big(x), big(y)]
  if (px >= P256_P || py >= P256_P) return false
  const mod = (n: bigint) => ((n % P256_P) + P256_P) % P256_P
  return mod(py * py) === mod(px * px * px - 3n * px + P256_B)
}

/** The bit length of a big-endian unsigned integer, leading zero bytes ignored. */
function bitLength(bytes: Uint8Array): number {
  const start = bytes.findIndex((byte) => byte !== 0)
  if (start === -1) return 0
  return (bytes.length - start - 1) * 8 + (32 - Math.clz32(bytes[start]))
}
