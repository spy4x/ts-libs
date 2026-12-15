/**
 * A software authenticator for passkey tests: it makes real keys with Web Crypto and builds the
 * bytes a browser sends for `navigator.credentials.create()` and `get()`, so a test runs the
 * relying party's checks end to end. Each {@link Bend} field bends one thing a hostile or broken
 * client could bend.
 *
 * ```ts
 * import {
 *   authenticationOptions,
 *   registrationOptions,
 *   verifyAuthentication,
 *   verifyRegistration,
 * } from "@spy4x/server/webauthn"
 * import { SoftAuthenticator } from "@spy4x/server/webauthn/testing"
 *
 * const rp = { id: "app.test", name: "Test app", origins: ["https://app.test"] }
 * const device = new SoftAuthenticator()
 *
 * const created = registrationOptions(rp, { user: { id: "user-1", name: "ada@example.test" } })
 * const registered = await verifyRegistration(rp, {
 *   response: await device.create(created.options),
 *   challenge: created.challenge,
 * })
 * if (!registered.ok) throw new Error(registered.reason)
 *
 * // With no user handle passed, `get()` sends the one `create()` saw, as a passkey does.
 * const requested = authenticationOptions(rp)
 * const signedIn = await verifyAuthentication(rp, {
 *   response: await device.get(requested.options),
 *   challenge: requested.challenge,
 *   credential: { ...registered.credential, userId: "user-1" },
 * })
 * if (!signedIn.ok) throw new Error(signedIn.reason)
 * ```
 *
 * @module
 */

import { isoCBOR } from "@simplewebauthn/server/helpers"
import { decodeBase64Url, encodeBase64Url } from "@std/encoding/base64url"
import type {
  AuthenticationResponse,
  PublicKeyCredentialCreationOptionsJSON,
  PublicKeyCredentialRequestOptionsJSON,
  RegistrationResponse,
} from "./mod.ts"

/** The user-present flag of the authenticator data. */
export const UP = 1
/** The user-verified flag of the authenticator data. */
export const UV = 4
/** The backup-eligible flag of the authenticator data: the passkey can be synced. */
export const BE = 8
/** The backed-up flag of the authenticator data: the passkey is synced right now. */
export const BS = 16
const AT = 64

/** What a ceremony may bend. Every field defaults to what an honest browser and device send. */
export interface Bend {
  /** The origin in the client data, instead of the device's own. */
  origin?: string
  /** The relying party id whose hash goes into the authenticator data. */
  rpId?: string
  /** The ceremony type in the client data, such as `"webauthn.get"` during a registration. */
  type?: string
  /** The challenge in the client data, instead of the one in the options. */
  challenge?: string
  /** The flags byte exactly (registration still adds the attested-data flag). */
  flags?: number
  /** The signature counter, instead of the device's own. */
  counter?: number
  /** The client data's `crossOrigin`. */
  crossOrigin?: boolean
  /** The client data's `topOrigin`, left out when not given. */
  topOrigin?: string
}

/**
 * A COSE algorithm id, `"-7/P-384"` for a key that claims ES256 on the wrong curve,
 * `"-7/off-curve"` for a P-256 key whose point was moved off the curve, or `"-257/1024"` for an
 * RS256 key with a 1024-bit modulus.
 */
export type SoftAuthenticatorAlgorithm =
  | -7
  | -257
  | -8
  | "-7/P-384"
  | "-7/off-curve"
  | "-257/1024"

/** Settings for a {@link SoftAuthenticator}; each defaults to an honest ES256 device. */
export interface SoftAuthenticatorOptions {
  /** The key's algorithm. Default `-7` (ES256). */
  alg?: SoftAuthenticatorAlgorithm
  /** The signature counter to start from; `0`, the default, never counts up. */
  counter?: number
  /** The origin the device reports in the client data. Default `"https://app.test"`. */
  origin?: string
  /** The length of the random credential id in bytes. Default `32`. */
  idBytes?: number
}

/**
 * A software passkey for tests, kept in memory. `create()` answers registration options and
 * `get()` authentication options with the response a browser would send for them.
 */
export class SoftAuthenticator {
  /** The key's algorithm. */
  readonly alg: SoftAuthenticatorAlgorithm
  /** The origin the device reports in the client data. */
  readonly origin: string
  /** The credential id's bytes. */
  readonly credentialId: Uint8Array
  /** The signature counter; when above `0`, each `get()` counts it up first. */
  counter: number
  /** The `user.id` of the last `create()`, sent by `get()` when no user handle is passed. */
  userHandle: string | null = null
  /** Sets the backup-eligible and backed-up flags by default, as a synced passkey does. */
  synced = true
  #keys: CryptoKeyPair | null = null

  /** Makes a device with a fresh random credential id; its key is made on first use. */
  constructor(options: SoftAuthenticatorOptions = {}) {
    this.alg = options.alg ?? -7
    this.counter = options.counter ?? 0
    this.origin = options.origin ?? "https://app.test"
    this.credentialId = crypto.getRandomValues(new Uint8Array(options.idBytes ?? 32))
  }

  get #flags(): number {
    return this.synced ? UP | UV | BE | BS : UP | UV
  }

  get #rsa(): boolean {
    return this.alg === -257 || this.alg === "-257/1024"
  }

  get #p256(): boolean {
    return this.alg === -7 || this.alg === "-7/off-curve"
  }

  /** The credential id, base64url. */
  get id(): string {
    return encodeBase64Url(this.credentialId)
  }

  /** Answers registration options as `navigator.credentials.create()` would; keeps `user.id`. */
  async create(
    options: PublicKeyCredentialCreationOptionsJSON,
    bend: Bend = {},
  ): Promise<RegistrationResponse> {
    this.userHandle = options.user.id
    const key = await this.#coseKey()
    const idLength = new Uint8Array([
      this.credentialId.byteLength >> 8,
      this.credentialId.byteLength,
    ])
    const authData = concat(
      await this.#authDataHeader(
        bend.rpId ?? options.rp.id!,
        (bend.flags ?? this.#flags) | AT,
        bend.counter,
      ),
      new Uint8Array(16),
      idLength,
      this.credentialId,
      key,
    )
    const attestationObject = isoCBOR.encode(
      new Map<string, unknown>([["fmt", "none"], ["attStmt", new Map()], [
        "authData",
        authData,
      ]]) as Map<string, string>,
    )
    return {
      id: this.id,
      rawId: this.id,
      type: "public-key",
      response: {
        clientDataJSON: this.#clientData("webauthn.create", options.challenge, bend),
        attestationObject: encodeBase64Url(attestationObject),
        transports: ["internal", "hybrid"],
      },
    }
  }

  /**
   * Answers authentication options, as `navigator.credentials.get()` would. `userHandle` left out
   * sends {@link SoftAuthenticator.userHandle}; `null` sends none.
   */
  async get(
    options: PublicKeyCredentialRequestOptionsJSON,
    userHandle: string | null = this.userHandle,
    bend: Bend = {},
  ): Promise<AuthenticationResponse> {
    if (bend.counter === undefined && this.counter > 0) this.counter++
    const authData = await this.#authDataHeader(
      bend.rpId ?? options.rpId!,
      bend.flags ?? this.#flags,
      bend.counter ?? this.counter,
    )
    const clientDataJSON = this.#clientData("webauthn.get", options.challenge, bend)
    const hash = new Uint8Array(
      await crypto.subtle.digest("SHA-256", decodeBase64Url(clientDataJSON)),
    )
    const signature = await this.#sign(concat(authData, hash))
    return {
      id: this.id,
      rawId: this.id,
      type: "public-key",
      response: {
        clientDataJSON,
        authenticatorData: encodeBase64Url(authData),
        signature: encodeBase64Url(signature),
        userHandle,
      },
    }
  }

  #clientData(ceremony: string, challenge: string, bend: Bend): string {
    const data = {
      type: bend.type ?? ceremony,
      challenge: bend.challenge ?? challenge,
      origin: bend.origin ?? this.origin,
      crossOrigin: bend.crossOrigin ?? false,
      ...(bend.topOrigin ? { topOrigin: bend.topOrigin } : {}),
    }
    return encodeBase64Url(new TextEncoder().encode(JSON.stringify(data)))
  }

  async #authDataHeader(
    rpId: string,
    flags: number,
    counter = this.counter,
  ): Promise<Uint8Array<ArrayBuffer>> {
    const rpIdHash = new Uint8Array(
      await crypto.subtle.digest("SHA-256", new TextEncoder().encode(rpId)),
    )
    const count = new Uint8Array(4)
    new DataView(count.buffer).setUint32(0, counter)
    return concat(rpIdHash, new Uint8Array([flags]), count)
  }

  async #keyPair(): Promise<CryptoKeyPair> {
    if (this.#keys) return this.#keys
    const params = this.#p256 ? { name: "ECDSA", namedCurve: "P-256" } : this.#rsa
      ? {
        name: "RSASSA-PKCS1-v1_5",
        modulusLength: this.alg === -257 ? 2048 : 1024,
        publicExponent: new Uint8Array([1, 0, 1]),
        hash: "SHA-256",
      }
      : this.alg === "-7/P-384"
      ? { name: "ECDSA", namedCurve: "P-384" }
      : { name: "Ed25519" }
    this.#keys = await crypto.subtle.generateKey(params, true, ["sign", "verify"]) as CryptoKeyPair
    return this.#keys
  }

  async #coseKey(): Promise<Uint8Array> {
    const jwk = await crypto.subtle.exportKey("jwk", (await this.#keyPair()).publicKey)
    const b = (value?: string) => decodeBase64Url(value!)
    const y = b(jwk.y)
    if (this.alg === "-7/off-curve") y[31] ^= 1
    const entries: [number, number | Uint8Array][] = this.#p256
      ? [[1, 2], [3, -7], [-1, 1], [-2, b(jwk.x)], [-3, y]]
      : this.#rsa
      ? [[1, 3], [3, -257], [-1, b(jwk.n)], [-2, b(jwk.e)]]
      : this.alg === "-7/P-384"
      ? [[1, 2], [3, -7], [-1, 2], [-2, b(jwk.x)], [-3, b(jwk.y)]]
      : [[1, 1], [3, -8], [-1, 6], [-2, b(jwk.x)]]
    return isoCBOR.encode(new Map(entries))
  }

  async #sign(data: Uint8Array<ArrayBuffer>): Promise<Uint8Array> {
    const { privateKey } = await this.#keyPair()
    if (this.#rsa) {
      return new Uint8Array(await crypto.subtle.sign("RSASSA-PKCS1-v1_5", privateKey, data))
    }
    const raw = new Uint8Array(
      await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, privateKey, data),
    )
    return derSignature(raw)
  }
}

/** WebAuthn sends ES256 signatures as ASN.1 DER, WebCrypto makes them as raw `r || s`. */
function derSignature(raw: Uint8Array): Uint8Array {
  const integer = (bytes: Uint8Array) => {
    let start = 0
    while (start < bytes.length - 1 && bytes[start] === 0) start++
    let value = bytes.slice(start)
    if (value[0] & 0x80) value = concat(new Uint8Array([0]), value)
    return concat(new Uint8Array([0x02, value.length]), value)
  }
  const body = concat(integer(raw.slice(0, 32)), integer(raw.slice(32)))
  return concat(new Uint8Array([0x30, body.length]), body)
}

function concat(...parts: Uint8Array[]): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.byteLength, 0))
  let offset = 0
  for (const part of parts) {
    out.set(part, offset)
    offset += part.byteLength
  }
  return out
}
