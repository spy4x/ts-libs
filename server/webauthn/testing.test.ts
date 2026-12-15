import { describe, it } from "@std/testing/bdd"
import { expect } from "@std/expect"
import { decodeBase64Url } from "@std/encoding/base64url"
import { isoCBOR } from "@simplewebauthn/server/helpers"

import {
  authenticationOptions,
  registrationOptions,
  verifyAuthentication,
  verifyRegistration,
  type WebAuthnRelyingParty,
} from "./mod.ts"
import { BE, BS, SoftAuthenticator, UP, UV } from "./testing.ts"

const RP: WebAuthnRelyingParty = { id: "app.test", name: "Test app", origins: ["https://app.test"] }
const USER = { id: "01928c4e-7b2a-7000-8000-000000000001", name: "ada@example.test" }
const AT = 64

/** Registers `device` and returns the verified result, failing the test on a refusal. */
async function register(device: SoftAuthenticator) {
  const { options, challenge } = registrationOptions(RP, { user: USER })
  const result = await verifyRegistration(RP, { response: await device.create(options), challenge })
  if (!result.ok) throw new Error(`registration refused: ${result.reason}`)
  return { ...result, stored: { ...result.credential, userId: USER.id } }
}

/** The flags byte of the authenticator data in a registration response. */
async function createFlags(device: SoftAuthenticator, flags?: number): Promise<number> {
  const { options } = registrationOptions(RP, { user: USER })
  const response = await device.create(options, flags === undefined ? {} : { flags })
  const attestation = isoCBOR.decodeFirst<Map<string, Uint8Array>>(
    decodeBase64Url(response.response.attestationObject),
  )
  return attestation.get("authData")![32]
}

/** The flags byte of the authenticator data in a sign-in response. */
async function getFlags(device: SoftAuthenticator, flags?: number): Promise<number> {
  const { options } = authenticationOptions(RP)
  const response = await device.get(options, null, flags === undefined ? {} : { flags })
  return decodeBase64Url(response.response.authenticatorData)[32]
}

describe("SoftAuthenticator user handle", () => {
  it("sends the registered user id when no handle is passed, so sign-in works", async () => {
    const device = new SoftAuthenticator()
    const { stored } = await register(device)
    const { options, challenge } = authenticationOptions(RP)
    const response = await device.get(options)
    expect(response.response.userHandle).toBe(device.userHandle)
    expect(device.userHandle).not.toBeNull()
    const result = await verifyAuthentication(RP, { response, challenge, credential: stored })
    expect(result.ok).toBe(true)
  })

  it("sends no handle when none is passed and the device never registered", async () => {
    const device = new SoftAuthenticator()
    const { options } = authenticationOptions(RP)
    expect(device.userHandle).toBeNull()
    expect((await device.get(options)).response.userHandle).toBeNull()
  })

  it("sends no handle when null is passed, even after a registration", async () => {
    const device = new SoftAuthenticator()
    await register(device)
    const { options } = authenticationOptions(RP)
    expect((await device.get(options, null)).response.userHandle).toBeNull()
  })

  it("sends the handle passed instead of the registered one", async () => {
    const device = new SoftAuthenticator()
    await register(device)
    const { options } = authenticationOptions(RP)
    expect((await device.get(options, "b3RoZXI")).response.userHandle).toBe("b3RoZXI")
  })
})

describe("SoftAuthenticator synced flags", () => {
  it("reports a synced passkey by default", async () => {
    const device = new SoftAuthenticator()
    const { multiDevice, backedUp, stored } = await register(device)
    expect({ multiDevice, backedUp }).toEqual({ multiDevice: true, backedUp: true })
    const { options, challenge } = authenticationOptions(RP)
    const response = await device.get(options)
    const result = await verifyAuthentication(RP, { response, challenge, credential: stored })
    expect(result.ok && result.backedUp).toBe(true)
    expect(await createFlags(device)).toBe(UP | UV | BE | BS | AT)
    expect(await getFlags(device)).toBe(UP | UV | BE | BS)
  })

  it("reports a device-bound passkey when synced is false", async () => {
    const device = new SoftAuthenticator()
    device.synced = false
    const { multiDevice, backedUp, stored } = await register(device)
    expect({ multiDevice, backedUp }).toEqual({ multiDevice: false, backedUp: false })
    const { options, challenge } = authenticationOptions(RP)
    const response = await device.get(options)
    const result = await verifyAuthentication(RP, { response, challenge, credential: stored })
    expect(result.ok && result.backedUp).toBe(false)
    expect(result.ok).toBe(true)
    expect(await createFlags(device)).toBe(UP | UV | AT)
    expect(await getFlags(device)).toBe(UP | UV)
  })

  it("sends the bent flags exactly, whatever synced says", async () => {
    for (const synced of [true, false]) {
      const device = new SoftAuthenticator()
      device.synced = synced
      const flags = synced ? UP | UV : UP | UV | BE | BS
      expect(await createFlags(device, flags)).toBe(flags | AT)
      expect(await getFlags(device, flags)).toBe(flags)
    }
  })
})

describe("SoftAuthenticator options", () => {
  it("defaults to an honest ES256 device of the test origin", () => {
    const device = new SoftAuthenticator()
    expect([device.alg, device.counter, device.origin, device.credentialId.byteLength])
      .toEqual([-7, 0, "https://app.test", 32])
  })

  it("takes its settings from an options object", () => {
    const device = new SoftAuthenticator({
      alg: -257,
      counter: 5,
      origin: "https://other.test",
      idBytes: 16,
    })
    expect([device.alg, device.counter, device.origin, device.credentialId.byteLength])
      .toEqual([-257, 5, "https://other.test", 16])
  })
})
