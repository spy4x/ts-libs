import { describe, it } from "@std/testing/bdd"
import { expect } from "@std/expect"
import { decodeBase64Url, encodeBase64Url } from "@std/encoding/base64url"
import { type } from "arktype"
import { isoCBOR } from "@simplewebauthn/server/helpers"

import {
  authenticationOptions,
  authenticationResponseSchema,
  registrationOptions,
  registrationResponseSchema,
  verifyAuthentication,
  verifyRegistration,
  WEBAUTHN_CHALLENGE_TTL_MS,
  type WebAuthnCredential,
  type WebAuthnRelyingParty,
} from "./mod.ts"
import { BE, type Bend, BS, SoftAuthenticator, UP, UV } from "./testing.ts"

const RP: WebAuthnRelyingParty = { id: "app.test", name: "Test app", origins: ["https://app.test"] }
const USER = { id: "01928c4e-7b2a-7000-8000-000000000001", name: "ada@example.test" }
const NOW = 1_800_000_000_000
const now = () => NOW

/** Registers `device` for {@link USER} and returns what the app would store. */
async function register(device: SoftAuthenticator): Promise<WebAuthnCredential> {
  const { options, challenge } = registrationOptions(RP, { user: USER, now })
  const result = await verifyRegistration(RP, {
    response: await device.create(options),
    challenge,
    now,
  })
  if (!result.ok) throw new Error(`registration refused: ${result.reason}`)
  return { ...result.credential, userId: USER.id }
}

/** Runs one registration ceremony with `bend` applied and returns the refusal reason or "ok". */
async function registerWith(device: SoftAuthenticator, bend: Bend, at = NOW) {
  const { options, challenge } = registrationOptions(RP, { user: USER, now })
  const result = await verifyRegistration(RP, {
    response: await device.create(options, bend),
    challenge,
    now: () => at,
  })
  return result.ok ? "ok" : result.reason
}

/** Runs one sign-in ceremony for `credential` with `bend` applied. */
async function signInWith(
  device: SoftAuthenticator,
  credential: WebAuthnCredential,
  bend: Bend = {},
  at = NOW,
  userId?: string,
) {
  const { options, challenge } = authenticationOptions(RP, { now })
  return await verifyAuthentication(RP, {
    response: await device.get(options, handleOf(credential.userId), bend),
    challenge,
    credential,
    now: () => at,
    ...(userId === undefined ? {} : { userId }),
  })
}

/** The user handle a browser sends for `userId`: its UTF-8 bytes, base64url. */
function handleOf(userId: string): string {
  return encodeBase64Url(new TextEncoder().encode(userId))
}

/** A COSE key from its entries, for stored keys no honest registration would produce. */
function coseKey(entries: [number, number | Uint8Array][]): Uint8Array {
  return isoCBOR.encode(new Map(entries))
}

/** 256 bytes with the top bit set: the size of a 2048-bit RSA modulus. */
const MODULUS_2048 = new Uint8Array(256).fill(0xab)

const P256_P = 0xffffffff00000001000000000000000000000000ffffffffffffffffffffffffn
const P256_B = 0x5ac635d8aa3a93e7b3ebbd55769886bc651d06b0cc53b0f63bce3c3e27d2604bn

/** `base ** exponent mod P256_P`, by square and multiply. */
function powModP(base: bigint, exponent: bigint): bigint {
  let result = 1n
  base %= P256_P
  for (; exponent > 0n; exponent >>= 1n) {
    if (exponent & 1n) result = (result * base) % P256_P
    base = (base * base) % P256_P
  }
  return result
}

/** A bigint as 32 big-endian bytes. */
function bytes32(n: bigint): Uint8Array {
  return Uint8Array.from(n.toString(16).padStart(64, "0").match(/../g)!, (h) => parseInt(h, 16))
}

/**
 * A P-256 point whose x coordinate is written as `x + p`: the smallest x on the curve, plus the
 * field prime, still fits 32 bytes. Reduced mod p it satisfies the curve equation, so only the
 * check that a coordinate is below p refuses it.
 */
function p256PointWithXAboveP(): Uint8Array {
  for (let x = 0n;; x++) {
    const rhs = (((x * x * x - 3n * x + P256_B) % P256_P) + P256_P) % P256_P
    const y = powModP(rhs, (P256_P + 1n) / 4n)
    if ((y * y) % P256_P !== rhs) continue
    return coseKey([[1, 2], [3, -7], [-1, 1], [-2, bytes32(x + P256_P)], [-3, bytes32(y)]])
  }
}

describe("registrationOptions", () => {
  it("asks for a discoverable passkey with user verification, ES256 or RS256, no attestation", () => {
    const { options, challenge } = registrationOptions(RP, { user: USER, now })
    expect(options.pubKeyCredParams.map((p) => p.alg)).toEqual([-7, -257])
    expect(options.authenticatorSelection).toEqual({
      residentKey: "required",
      requireResidentKey: true,
      userVerification: "required",
    })
    expect(options.attestation).toBe("none")
    expect(options.rp).toEqual({ id: "app.test", name: "Test app" })
    expect(new TextDecoder().decode(decodeBase64Url(options.user.id))).toBe(USER.id)
    expect(options.challenge).toBe(challenge.value)
    expect(decodeBase64Url(challenge.value).byteLength).toBe(32)
    expect(challenge.expiresAt).toBe(NOW + WEBAUTHN_CHALLENGE_TTL_MS)
  })

  it("makes a fresh challenge every time", () => {
    const a = registrationOptions(RP, { user: USER }).challenge.value
    const b = registrationOptions(RP, { user: USER }).challenge.value
    expect(a).not.toBe(b)
  })

  it("lists the person's existing passkeys to exclude", () => {
    const { options } = registrationOptions(RP, {
      user: USER,
      exclude: [{ id: "AAAA", transports: ["internal"] }],
    })
    expect(options.excludeCredentials).toEqual([
      { id: "AAAA", type: "public-key", transports: ["internal"] },
    ])
  })
})

describe("authenticationOptions", () => {
  it("requires user verification and names the RP ID", () => {
    const { options } = authenticationOptions(RP, { now })
    expect(options.userVerification).toBe("required")
    expect(options.rpId).toBe("app.test")
    expect(options.allowCredentials).toEqual([])
  })
})

describe("register then sign in", () => {
  for (const alg of [-7, -257] as const) {
    it(`accepts a round trip with an ${alg === -7 ? "ES256" : "RS256"} passkey`, async () => {
      const device = new SoftAuthenticator({ alg })
      const credential = await register(device)
      expect(credential.id).toBe(device.id)
      expect(credential.counter).toBe(0)
      expect(credential.transports).toEqual(["internal", "hybrid"])
      expect(await signInWith(device, credential)).toEqual({ ok: true, counter: 0, backedUp: true })
    })
  }

  it("reports a synced passkey as multi-device and backed up", async () => {
    const device = new SoftAuthenticator()
    const { options, challenge } = registrationOptions(RP, { user: USER, now })
    const result = await verifyRegistration(RP, {
      response: await device.create(options),
      challenge,
      now,
    })
    expect(result.ok && [result.multiDevice, result.backedUp]).toEqual([true, true])
  })

  it("accepts a counter that goes up and returns it to store", async () => {
    const device = new SoftAuthenticator({ counter: 5 })
    const credential = await register(device)
    expect(credential.counter).toBe(5)
    expect(await signInWith(device, credential)).toEqual({ ok: true, counter: 6, backedUp: true })
  })

  it("accepts a synced passkey that always sends a counter of zero", async () => {
    const device = new SoftAuthenticator()
    const credential = await register(device)
    expect((await signInWith(device, credential)).ok).toBe(true)
    expect((await signInWith(device, credential)).ok).toBe(true)
  })
})

describe("verifyRegistration refuses", () => {
  it("a response from an origin that is not listed", async () => {
    expect(await registerWith(new SoftAuthenticator(), { origin: "https://evil.test" }))
      .toBe("wrong_origin")
  })

  it("a ceremony inside another site's frame", async () => {
    expect(await registerWith(new SoftAuthenticator(), { crossOrigin: true })).toBe("wrong_origin")
  })

  it("a ceremony that names another site as its top origin", async () => {
    expect(await registerWith(new SoftAuthenticator(), { topOrigin: "https://evil.test" }))
      .toBe("wrong_origin")
  })

  it("an RS256 key with a modulus under 2048 bits", async () => {
    expect(await registerWith(new SoftAuthenticator({ alg: "-257/1024" }), {})).toBe(
      "unsupported_algorithm",
    )
  })

  it("a credential id over 1023 bytes, and accepts one of exactly 1023", async () => {
    const long = (bytes: number) => new SoftAuthenticator({ idBytes: bytes })
    expect(await registerWith(long(1024), {})).toBe("malformed")
    expect(await registerWith(long(1023), {})).toBe("ok")
  })

  it("a key made for another RP ID", async () => {
    expect(await registerWith(new SoftAuthenticator(), { rpId: "evil.test" })).toBe("wrong_rp_id")
  })

  it("a response to an earlier challenge", async () => {
    const old = registrationOptions(RP, { user: USER, now }).options.challenge
    expect(await registerWith(new SoftAuthenticator(), { challenge: old }))
      .toBe("challenge_mismatch")
  })

  it("a response after the challenge expired", async () => {
    const late = NOW + WEBAUTHN_CHALLENGE_TTL_MS + 1
    expect(await registerWith(new SoftAuthenticator(), {}, late)).toBe("challenge_expired")
  })

  it("a sign-in response sent to registration", async () => {
    expect(await registerWith(new SoftAuthenticator(), { type: "webauthn.get" })).toBe("wrong_type")
  })

  it("a key that is neither ES256 nor RS256", async () => {
    expect(await registerWith(new SoftAuthenticator({ alg: -8 }), {})).toBe("unsupported_algorithm")
  })

  it("an ES256 key on a curve other than P-256", async () => {
    expect(await registerWith(new SoftAuthenticator({ alg: "-7/P-384" }), {})).toBe(
      "unsupported_algorithm",
    )
  })

  it("an ES256 key whose point is not on P-256", async () => {
    expect(await registerWith(new SoftAuthenticator({ alg: "-7/off-curve" }), {})).toBe("malformed")
  })

  it("an authenticator that did not verify the person", async () => {
    expect(await registerWith(new SoftAuthenticator(), { flags: UP })).toBe("user_not_verified")
  })

  it("an authenticator that did not see the person", async () => {
    expect(await registerWith(new SoftAuthenticator(), { flags: UV })).toBe("user_not_present")
  })

  it("a backed-up credential that is not backup eligible", async () => {
    expect(await registerWith(new SoftAuthenticator(), { flags: UP | UV | 16 })).toBe("malformed")
  })

  it("a response whose id is not the credential's", async () => {
    const device = new SoftAuthenticator()
    const { options, challenge } = registrationOptions(RP, { user: USER, now })
    const response = await device.create(options)
    const other = new SoftAuthenticator().id
    const result = await verifyRegistration(RP, {
      response: { ...response, id: other, rawId: other },
      challenge,
      now,
    })
    expect(result).toEqual({ ok: false, reason: "malformed" })
  })

  it("bytes that do not parse", async () => {
    const device = new SoftAuthenticator()
    const { options, challenge } = registrationOptions(RP, { user: USER, now })
    const response = await device.create(options)
    response.response.attestationObject = "AAAA"
    expect(await verifyRegistration(RP, { response, challenge, now }))
      .toEqual({ ok: false, reason: "malformed" })
  })
})

describe("verifyAuthentication refuses", () => {
  it("a response from an origin that is not listed", async () => {
    const device = new SoftAuthenticator()
    const credential = await register(device)
    expect(await signInWith(device, credential, { origin: "https://evil.test" }))
      .toEqual({ ok: false, reason: "wrong_origin" })
  })

  it("another person's passkey when the app already identified who signs in", async () => {
    const theirs = new SoftAuthenticator()
    const theirCredential = { ...(await register(theirs)), userId: "someone-else" }
    expect(await signInWith(theirs, theirCredential, {}, NOW, USER.id))
      .toEqual({ ok: false, reason: "wrong_credential" })
    expect((await signInWith(theirs, theirCredential, {}, NOW, "someone-else")).ok).toBe(true)
  })

  it("a response whose id and rawId differ", async () => {
    const device = new SoftAuthenticator()
    const credential = await register(device)
    const { options, challenge } = authenticationOptions(RP, { now })
    const response = await device.get(options, null)
    response.rawId = new SoftAuthenticator().id
    expect(await verifyAuthentication(RP, { response, challenge, credential, now }))
      .toEqual({ ok: false, reason: "malformed" })
  })

  it("an authenticator that did not see the person", async () => {
    const device = new SoftAuthenticator()
    const credential = await register(device)
    expect(await signInWith(device, credential, { flags: UV | BE | BS }))
      .toEqual({ ok: false, reason: "user_not_present" })
  })

  it("a backed-up credential that is not backup eligible", async () => {
    const device = new SoftAuthenticator()
    const credential = await register(device)
    expect(await signInWith(device, credential, { flags: UP | UV | BS }))
      .toEqual({ ok: false, reason: "malformed" })
  })

  it("a stored key that is neither ES256 nor RS256", async () => {
    const device = new SoftAuthenticator()
    const credential = await register(device)
    const ed25519 = coseKey([[1, 1], [3, -8], [-1, 6], [-2, new Uint8Array(32)]])
    expect(await signInWith(device, { ...credential, publicKey: ed25519 }))
      .toEqual({ ok: false, reason: "unsupported_algorithm" })
  })

  it("a stored ES256 key whose key type is not EC2", async () => {
    const device = new SoftAuthenticator()
    const credential = await register(device)
    const key = coseKey([[1, 3], [3, -7], [-1, 1], [-2, MODULUS_2048], [-3, new Uint8Array(32)]])
    expect(await signInWith(device, { ...credential, publicKey: key }))
      .toEqual({ ok: false, reason: "unsupported_algorithm" })
  })

  it("a stored RS256 key whose key type is not RSA", async () => {
    const device = new SoftAuthenticator({ alg: -257 })
    const credential = await register(device)
    const key = coseKey([[1, 2], [3, -257], [-1, MODULUS_2048], [-2, new Uint8Array([1, 0, 1])]])
    expect(await signInWith(device, { ...credential, publicKey: key }))
      .toEqual({ ok: false, reason: "unsupported_algorithm" })
  })

  it("a signature made for another RP ID", async () => {
    const device = new SoftAuthenticator()
    const credential = await register(device)
    expect(await signInWith(device, credential, { rpId: "evil.test" }))
      .toEqual({ ok: false, reason: "wrong_rp_id" })
  })

  it("a response to an earlier challenge", async () => {
    const device = new SoftAuthenticator()
    const credential = await register(device)
    const old = authenticationOptions(RP, { now }).options.challenge
    expect(await signInWith(device, credential, { challenge: old }))
      .toEqual({ ok: false, reason: "challenge_mismatch" })
  })

  it("a response after the challenge expired", async () => {
    const device = new SoftAuthenticator()
    const credential = await register(device)
    expect(await signInWith(device, credential, {}, NOW + WEBAUTHN_CHALLENGE_TTL_MS + 1))
      .toEqual({ ok: false, reason: "challenge_expired" })
  })

  it("a registration response sent to sign-in", async () => {
    const device = new SoftAuthenticator()
    const credential = await register(device)
    expect(await signInWith(device, credential, { type: "webauthn.create" }))
      .toEqual({ ok: false, reason: "wrong_type" })
  })

  it("an authenticator that did not verify the person", async () => {
    const device = new SoftAuthenticator()
    const credential = await register(device)
    expect(await signInWith(device, credential, { flags: UP }))
      .toEqual({ ok: false, reason: "user_not_verified" })
  })

  it("a tampered signature", async () => {
    const device = new SoftAuthenticator()
    const credential = await register(device)
    const { options, challenge } = authenticationOptions(RP, { now })
    const response = await device.get(options, handleOf(USER.id))
    const signature = decodeBase64Url(response.response.signature)
    signature[signature.length - 1] ^= 1
    response.response.signature = encodeBase64Url(signature)
    expect(await verifyAuthentication(RP, { response, challenge, credential, now }))
      .toEqual({ ok: false, reason: "bad_signature" })
  })

  it("authenticator data changed after signing", async () => {
    const device = new SoftAuthenticator()
    const credential = await register(device)
    const { options, challenge } = authenticationOptions(RP, { now })
    const response = await device.get(options, handleOf(USER.id))
    const data = decodeBase64Url(response.response.authenticatorData)
    data[36] = 9 // the low byte of the counter
    response.response.authenticatorData = encodeBase64Url(data)
    expect(await verifyAuthentication(RP, { response, challenge, credential, now }))
      .toEqual({ ok: false, reason: "bad_signature" })
  })

  it("a signature from another key under the same credential id", async () => {
    const device = new SoftAuthenticator()
    const credential = await register(device)
    const stranger = new SoftAuthenticator()
    const other = await register(stranger)
    expect(
      await signInWith(stranger, { ...other, id: credential.id, publicKey: credential.publicKey }),
    )
      .toEqual({ ok: false, reason: "wrong_credential" })
    expect(await signInWith(device, { ...credential, publicKey: other.publicKey }))
      .toEqual({ ok: false, reason: "bad_signature" })
  })

  it("a counter that went backwards, after the signature checked out", async () => {
    const device = new SoftAuthenticator({ counter: 5 })
    const credential = await register(device)
    expect(await signInWith(device, credential, { counter: 5 }))
      .toEqual({ ok: false, reason: "counter_regressed" })
    expect(await signInWith(device, credential, { counter: 0 }))
      .toEqual({ ok: false, reason: "counter_regressed" })
  })

  it("a forged response with an old counter as a bad signature, not a cloned device", async () => {
    const device = new SoftAuthenticator({ counter: 5 })
    const credential = await register(device)
    const { options, challenge } = authenticationOptions(RP, { now })
    const response = await device.get(options, handleOf(USER.id), { counter: 1 })
    response.response.signature = encodeBase64Url(new Uint8Array(70))
    expect(await verifyAuthentication(RP, { response, challenge, credential, now }))
      .toEqual({ ok: false, reason: "bad_signature" })
  })

  it("a user handle that is not the credential owner's", async () => {
    const device = new SoftAuthenticator()
    const credential = await register(device)
    const { options, challenge } = authenticationOptions(RP, { now })
    const response = await device.get(options, handleOf("other"))
    expect(await verifyAuthentication(RP, { response, challenge, credential, now }))
      .toEqual({ ok: false, reason: "wrong_credential" })
  })

  it("a picker sign-in with no user handle, and accepts one when the app passes userId", async () => {
    const device = new SoftAuthenticator()
    const credential = await register(device)
    const signIn = async (userId?: string) => {
      const { options, challenge } = authenticationOptions(RP, { now })
      const response = await device.get(options, null)
      return await verifyAuthentication(RP, {
        response,
        challenge,
        credential,
        now,
        ...(userId === undefined ? {} : { userId }),
      })
    }
    expect(await signIn()).toEqual({ ok: false, reason: "wrong_credential" })
    expect((await signIn(USER.id)).ok).toBe(true)
  })

  it("a stored RS256 key with a modulus under 2048 bits", async () => {
    const device = new SoftAuthenticator({ alg: -257 })
    const credential = await register(device)
    const modulus1024 = new Uint8Array(128).fill(0xab)
    const key = coseKey([[1, 3], [3, -257], [-1, modulus1024], [-2, new Uint8Array([1, 0, 1])]])
    expect(await signInWith(device, { ...credential, publicKey: key }))
      .toEqual({ ok: false, reason: "unsupported_algorithm" })
  })

  it("a passkey whose backup eligibility changed since registration", async () => {
    const device = new SoftAuthenticator()
    const credential = await register(device)
    expect(credential.backupEligible).toBe(true)
    expect(await signInWith(device, credential, { flags: UP | UV }))
      .toEqual({ ok: false, reason: "malformed" })
    const { backupEligible: _, ...storedBeforeTheField } = credential
    expect((await signInWith(device, storedBeforeTheField, { flags: UP | UV })).ok).toBe(true)
  })

  it("a passkey stored as not backup eligible that now says it is", async () => {
    const device = new SoftAuthenticator()
    const credential = await register(device)
    expect(
      await signInWith(device, { ...credential, backupEligible: false }, { flags: UP | UV | BE }),
    )
      .toEqual({ ok: false, reason: "malformed" })
  })

  it("a stored ES256 key whose point is not on P-256", async () => {
    const device = new SoftAuthenticator()
    const credential = await register(device)
    const key = isoCBOR.decodeFirst<Map<number, number | Uint8Array>>(
      new Uint8Array(credential.publicKey),
    )
    const y = new Uint8Array(key.get(-3) as Uint8Array)
    y[31] ^= 1
    key.set(-3, y)
    expect(await signInWith(device, { ...credential, publicKey: isoCBOR.encode(key) }))
      .toEqual({ ok: false, reason: "unsupported_algorithm" })
  })

  it("a stored ES256 key with a coordinate at or above the field prime", async () => {
    const device = new SoftAuthenticator()
    const credential = await register(device)
    expect(await signInWith(device, { ...credential, publicKey: p256PointWithXAboveP() }))
      .toEqual({ ok: false, reason: "unsupported_algorithm" })
  })
})

describe("response schemas", () => {
  it("accept what a browser sends and refuse anything else", async () => {
    const device = new SoftAuthenticator()
    const reg = await device.create(registrationOptions(RP, { user: USER }).options)
    const auth = await device.get(authenticationOptions(RP).options, null)
    expect(registrationResponseSchema(reg)).toEqual(reg)
    expect(authenticationResponseSchema(auth)).toEqual(auth)
    expect(registrationResponseSchema(auth) instanceof type.errors).toBe(true)
    expect(authenticationResponseSchema({ ...auth, type: "password" }) instanceof type.errors)
      .toBe(true)
    expect(authenticationResponseSchema({ ...auth, id: "not base64url!" }) instanceof type.errors)
      .toBe(true)
  })

  it("cap transports at 16 entries of 32 characters each", async () => {
    const reg = await new SoftAuthenticator().create(
      registrationOptions(RP, { user: USER }).options,
    )
    const withTransports = (transports: string[]) =>
      registrationResponseSchema({ ...reg, response: { ...reg.response, transports } })
    expect(withTransports(["x".repeat(32)]) instanceof type.errors).toBe(false)
    expect(withTransports(["x".repeat(33)]) instanceof type.errors).toBe(true)
    expect(withTransports(Array(16).fill("usb")) instanceof type.errors).toBe(false)
    expect(withTransports(Array(17).fill("usb")) instanceof type.errors).toBe(true)
  })
})

describe("verifyRegistration stores", () => {
  it("each known transport once, and drops unknown ones", async () => {
    const device = new SoftAuthenticator()
    const { options, challenge } = registrationOptions(RP, { user: USER, now })
    const response = await device.create(options)
    response.response.transports = ["usb", "usb", "warp-drive", "internal", "usb"]
    const result = await verifyRegistration(RP, { response, challenge, now })
    expect(result.ok && result.credential.transports).toEqual(["usb", "internal"])
  })

  it("whether the passkey is backup eligible", async () => {
    for (const [flags, eligible] of [[UP | UV | BE, true], [UP | UV, false]] as const) {
      const { options, challenge } = registrationOptions(RP, { user: USER, now })
      const response = await new SoftAuthenticator().create(options, { flags })
      const result = await verifyRegistration(RP, { response, challenge, now })
      expect(result.ok && result.credential.backupEligible).toBe(eligible)
    }
  })
})
