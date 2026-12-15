/**
 * Slack's request signature check (the `v0` scheme): HMAC-SHA256 with the app's signing secret
 * over `v0:<X-Slack-Request-Timestamp>:<raw body>`, sent as `X-Slack-Signature: v0=<hex>`, as
 * https://docs.slack.dev/authentication/verifying-requests-from-slack describes.
 *
 * `webhooks.ts` cannot read it: Slack puts `v0:` before the timestamp of the signed string.
 *
 * @module
 */

import { decodeHex } from "@std/encoding"

/** Why a request was refused. Every value is a refusal. */
export type SlackVerifyReason =
  | "invalid_secret"
  | "invalid_options"
  | "missing_signature"
  | "malformed_signature"
  | "missing_timestamp"
  | "malformed_timestamp"
  | "stale_timestamp"
  | "future_timestamp"
  | "malformed_body"
  | "signature_mismatch"

/** What {@link verifySlackRequest} answers: the body as text, or why it was refused. */
export type SlackVerifyResult =
  | { ok: true; body: string }
  | { ok: false; reason: SlackVerifyReason }

/** Options for {@link verifySlackRequest}. */
export interface SlackVerifyOptions {
  /** The app's Signing Secret, from "Basic Information". Never logged. */
  signingSecret: string
  /** Current time in milliseconds; `Date.now` by default. */
  now?: () => number
  /** How far the timestamp may be from `now`, either way, in seconds; 300 by default. */
  toleranceSec?: number
}

const SIGNATURE = /^v0=[0-9a-f]{64}$/
const TIMESTAMP = /^\d{1,12}$/
const DEFAULT_TOLERANCE_SEC = 300

const encoder = new TextEncoder()
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })

const refuse = (reason: SlackVerifyReason): SlackVerifyResult => ({ ok: false, reason })

/**
 * Checks that a request came from Slack, and returns its body as text only then, so nothing
 * unverified gets parsed. Never throws and never logs.
 *
 * Pass the body exactly as it arrived, before any parsing: bytes, or the text they decode to.
 * The check costs one HMAC over the body, so read it under a cap first (Slack's payloads are a
 * few kilobytes; 1 MiB is generous).
 *
 * @example
 * ```ts
 * import { readBoundedBody } from "@spy4x/net/bounded-body"
 * declare const request: Request, signingSecret: string
 *
 * const raw = await readBoundedBody(request, { maxBytes: 1024 * 1024 })
 * const verified = await verifySlackRequest(raw, request.headers, { signingSecret })
 * if (!verified.ok) console.warn(`refused: ${verified.reason}`)
 * ```
 */
export const verifySlackRequest = async (
  rawBody: Uint8Array | string,
  headers: Headers,
  options: SlackVerifyOptions,
): Promise<SlackVerifyResult> => {
  // An empty key throws in `importKey`, and a blank or non-string one would make a usable key
  // that anyone can sign with: both are refused before any crypto.
  const secret: unknown = options?.signingSecret
  if (typeof secret !== "string" || secret.trim() === "") return refuse("invalid_secret")
  const tolerance = options.toleranceSec ?? DEFAULT_TOLERANCE_SEC
  if (typeof tolerance !== "number" || !Number.isFinite(tolerance) || tolerance <= 0) {
    return refuse("invalid_options")
  }
  const now = options.now ?? Date.now
  if (typeof now !== "function") return refuse("invalid_options")

  let bytes: Uint8Array
  if (typeof rawBody === "string") bytes = encoder.encode(rawBody)
  else if (rawBody instanceof Uint8Array) bytes = rawBody
  else return refuse("malformed_body")

  const signature = headers.get("X-Slack-Signature")
  if (signature === null) return refuse("missing_signature")
  if (!SIGNATURE.test(signature)) return refuse("malformed_signature")
  const timestamp = headers.get("X-Slack-Request-Timestamp")
  if (timestamp === null) return refuse("missing_timestamp")
  if (!TIMESTAMP.test(timestamp)) return refuse("malformed_timestamp")

  // A clock that throws or answers NaN would skip the window below, so it fails closed.
  let nowMs: number
  try {
    nowMs = now()
  } catch {
    return refuse("invalid_options")
  }
  if (!Number.isFinite(nowMs)) return refuse("invalid_options")
  const ageSec = Math.floor(nowMs / 1000) - Number(timestamp)
  if (ageSec > tolerance) return refuse("stale_timestamp")
  if (ageSec < -tolerance) return refuse("future_timestamp")

  const prefix = encoder.encode(`v0:${timestamp}:`)
  const signed = new Uint8Array(prefix.length + bytes.length)
  signed.set(prefix)
  signed.set(bytes, prefix.length)
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["verify"],
  )
  // `verify` compares inside the platform's HMAC in constant time. Never compare digests with
  // `===` or a byte loop that stops early: its timing gives the signature away byte by byte.
  // No test can see timing, so this comment is the guard.
  const valid = await crypto.subtle.verify("HMAC", key, decodeHex(signature.slice(3)), signed)
  if (!valid) return refuse("signature_mismatch")
  try {
    return { ok: true, body: decoder.decode(bytes) }
  } catch {
    return refuse("malformed_body")
  }
}
