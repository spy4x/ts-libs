import { expect } from "@std/expect"
import { describe, it } from "@std/testing/bdd"
import { decodeBase64Url, encodeBase64Url } from "@std/encoding"
import { decrypt } from "@negrel/http-ece"
import { encryptPayload } from "./push-crypto.ts"

/** RFC 8291 section 5 and appendix A: the worked example, every input and the output. */
const RFC = {
  plaintext: "When I grow up, I want to be a watermelon",
  asPrivate: "yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw",
  asPublic:
    "BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8",
  uaPublic:
    "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4",
  auth: "BTBZMqHH6r4Tts7J_aSIgg",
  salt: "DGv6ra1nlYgDCS1FRnbzlw",
  body:
    "DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN",
}

const ECDH = { name: "ECDH", namedCurve: "P-256" }

const jwkOf = (publicKey: string) => {
  const raw = decodeBase64Url(publicKey)
  return {
    kty: "EC",
    crv: "P-256",
    x: encodeBase64Url(raw.slice(1, 33)),
    y: encodeBase64Url(raw.slice(33, 65)),
  }
}

const keyPairWith = async (asPrivate: string, asPublic: string): Promise<CryptoKeyPair> => {
  const jwk = jwkOf(asPublic)
  return {
    publicKey: await crypto.subtle.importKey("jwk", jwk, ECDH, true, []),
    privateKey: await crypto.subtle.importKey("jwk", { ...jwk, d: asPrivate }, ECDH, false, [
      "deriveBits",
    ]),
  }
}

const rfcPinned = async () => ({
  salt: decodeBase64Url(RFC.salt),
  keyPair: await keyPairWith(RFC.asPrivate, RFC.asPublic),
})

/** The sender's public key, read from the RFC 8188 header: salt(16) rs(4) idlen(1) keyid. */
const keyIdOf = (body: Uint8Array) => body.slice(21, 21 + body[20])

describe("encryptPayload", () => {
  it("reproduces the RFC 8291 section 5 message byte for byte", async () => {
    const body = await encryptPayload(
      { auth: RFC.auth, p256dh: RFC.uaPublic },
      new TextEncoder().encode(RFC.plaintext),
      await rfcPinned(),
    )
    expect(encodeBase64Url(body)).toBe(RFC.body)
  })

  it("changes with the authentication secret", async () => {
    const pinned = await rfcPinned()
    const encrypt = async (auth: string) =>
      encodeBase64Url(
        await encryptPayload(
          { auth, p256dh: RFC.uaPublic },
          new TextEncoder().encode(RFC.plaintext),
          pinned,
        ),
      )
    expect(await encrypt(encodeBase64Url(new Uint8Array(16)))).not.toBe(await encrypt(RFC.auth))
  })

  it("uses a fresh random salt when none is pinned", async () => {
    const keys = { auth: RFC.auth, p256dh: RFC.uaPublic }
    const message = new TextEncoder().encode("x")
    const a = new Uint8Array(await encryptPayload(keys, message))
    const b = new Uint8Array(await encryptPayload(keys, message))
    expect(a.slice(0, 16)).not.toEqual(b.slice(0, 16))
  })

  it("uses a fresh key pair for every message when none is pinned", async () => {
    const keys = { auth: RFC.auth, p256dh: RFC.uaPublic }
    const message = new TextEncoder().encode("x")
    const a = new Uint8Array(await encryptPayload(keys, message))
    const b = new Uint8Array(await encryptPayload(keys, message))
    expect(keyIdOf(a).length).toBe(65)
    expect(keyIdOf(a)).not.toEqual(keyIdOf(b))
  })

  it("is decrypted by the subscriber with its private key", async () => {
    const uaPrivate = "q1dXpw3UpT5VOmu_cf_v6ih07Aems3njxI-JWgLcM94"
    const ua = await keyPairWith(uaPrivate, RFC.uaPublic)
    const body = new Uint8Array(
      await encryptPayload(
        { auth: RFC.auth, p256dh: RFC.uaPublic },
        new TextEncoder().encode(RFC.plaintext),
      ),
    )
    const asPublic = keyIdOf(body)
    const asKey = await crypto.subtle.importKey("raw", asPublic, ECDH, false, [])
    const ecdh = await crypto.subtle.deriveBits({ name: "ECDH", public: asKey }, ua.privateKey, 256)
    const info = new Uint8Array([
      ...new TextEncoder().encode("WebPush: info\0"),
      ...decodeBase64Url(RFC.uaPublic),
      ...asPublic,
    ])
    const ikm = await crypto.subtle.deriveBits(
      {
        name: "HKDF",
        hash: "SHA-256",
        salt: decodeBase64Url(RFC.auth),
        info,
      },
      await crypto.subtle.importKey("raw", ecdh, "HKDF", false, ["deriveBits"]),
      256,
    )
    const plain = await decrypt(body.buffer, ikm)
    expect(new TextDecoder().decode(plain)).toBe(RFC.plaintext)
  })

  it("rejects keys that are not a P-256 point", async () => {
    await expect(
      encryptPayload({ auth: RFC.auth, p256dh: "AAAA" }, new Uint8Array(1)),
    ).rejects.toThrow()
  })

  it("rejects a p256dh that is not base64url", async () => {
    await expect(
      encryptPayload({ auth: RFC.auth, p256dh: "!!not base64url!!" }, new Uint8Array(1)),
    ).rejects.toThrow()
  })

  it("rejects an auth secret that is not base64url", async () => {
    await expect(
      encryptPayload({ auth: "!!not base64url!!", p256dh: RFC.uaPublic }, new Uint8Array(1)),
    ).rejects.toThrow()
  })
})
