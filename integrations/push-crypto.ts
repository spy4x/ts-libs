/**
 * Web Push message encryption (RFC 8291) and VAPID header (RFC 8292), without any network.
 *
 * Not an entry point: `push.ts` uses it and the known-answer test imports it. The key
 * agreement, key info and HKDF come from WebCrypto, VAPID signing from `@negrel/webpush`, and the
 * aes128gcm coding (RFC 8188) from `@negrel/http-ece`. The library's own `pushMessage` is not
 * used because it calls the global `fetch` with redirects followed and no signal.
 * @module
 */

import { type ApplicationServer } from "@negrel/webpush"
import { decodeBase64Url, encodeBase64Url } from "@std/encoding"
import * as ece from "@negrel/http-ece"
import type { PushSubscriptionKeys } from "@spy4x/platform/model"

/** The default `TTL` header, four weeks, as in the library. */
export const DEFAULT_TTL_SECONDS = 2_419_200

const RECORD_SIZE = 4096

/**
 * Encrypts `plaintext` for one subscription, returning the request body. Every call makes a new
 * application server key pair (RFC 8291 section 3.1), so one leaked key exposes one message.
 * `pinned` fixes the key pair or the salt, for tests only.
 *
 * @throws when the subscription's keys are not valid base64url or not a P-256 point.
 */
export const encryptPayload = async (
  keys: PushSubscriptionKeys,
  plaintext: Uint8Array,
  pinned?: { salt?: Uint8Array; keyPair?: CryptoKeyPair },
): Promise<ArrayBuffer> => {
  const ecdh = { name: "ECDH", namedCurve: "P-256" }
  const uaPublic = decodeBase64Url(keys.p256dh)
  const authSecret = decodeBase64Url(keys.auth)
  const { publicKey, privateKey } = pinned?.keyPair ??
    await crypto.subtle.generateKey(ecdh, true, ["deriveBits"])
  const asPublic = new Uint8Array(await crypto.subtle.exportKey("raw", publicKey))
  const shared = await crypto.subtle.deriveBits(
    { name: "ECDH", public: await crypto.subtle.importKey("raw", uaPublic, ecdh, false, []) },
    privateKey,
    256,
  )
  // "WebPush: info" || 0x00 || ua_public || as_public: RFC 8291 section 3.4.
  const info = new Uint8Array([
    ...new TextEncoder().encode("WebPush: info\0"),
    ...uaPublic,
    ...asPublic,
  ])
  // HKDF-Extract(auth, ecdh) then Expand(key_info || 0x01, 32): RFC 8291 section 3.4.
  const ikm = await crypto.subtle.deriveBits(
    { name: "HKDF", hash: "SHA-256", salt: authSecret, info },
    await crypto.subtle.importKey("raw", shared, "HKDF", false, ["deriveBits"]),
    256,
  )
  // Record size 4096: the maximum RFC 8291 section 4 allows. The coding's default is 65536,
  // which a push service is entitled to refuse.
  return ece.encrypt(plaintext.slice().buffer, ikm, {
    header: {
      keyid: asPublic,
      rs: RECORD_SIZE,
      ...(pinned?.salt ? { salt: pinned.salt } : {}),
    },
  })
}

/** The `Authorization` header value for a request to `endpoint`. */
export const vapidAuthorization = async (
  server: ApplicationServer,
  endpoint: string,
): Promise<string> => {
  const subscriber = server.subscribe({ endpoint, keys: { auth: "", p256dh: "" } })
  const token = await subscriber.forgeVapidToken()
  return `vapid t=${token}, k=${encodeBase64Url(await server.getVapidPublicKeyRaw())}`
}
