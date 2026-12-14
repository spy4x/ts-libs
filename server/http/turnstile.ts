/**
 * Server-side verification of Cloudflare Turnstile tokens that fails closed on every error.
 *
 * {@link verifyTurnstile} sends a token from a public form to Cloudflare's `siteverify` endpoint
 * and reports `success: true` only when Cloudflare answered 2xx with `"success": true`. Every other
 * outcome is a refusal with an error code, never a throw: Cloudflare's own codes pass through, and
 * the module adds `network-error`, `timeout`, `bad-status` and `invalid-reply`. A missing token or
 * one over 2048 characters is refused without a request. The secret appears in no result or error,
 * and the module logs nothing.
 *
 * ```ts
 * import { verifyTurnstile } from "@spy4x/server/http/turnstile"
 *
 * async function handleSignUp(request: Request): Promise<Response> {
 *   const form = await request.formData()
 *   const token = form.get("cf-turnstile-response")
 *   const { success } = await verifyTurnstile({
 *     secret: "1x0000000000000000000000000000000AA",
 *     token: typeof token === "string" ? token : null,
 *     remoteIp: request.headers.get("cf-connecting-ip") ?? undefined,
 *   })
 *   if (!success) return new Response("Please try again.", { status: 400 })
 *   return new Response("Check your inbox.")
 * }
 * ```
 *
 * @module
 */
import { type } from "arktype"
import { readBoundedText } from "@spy4x/net/bounded-body"
import { validate } from "@spy4x/validation"

const VERIFY_URL = "https://challenges.cloudflare.com/turnstile/v0/siteverify"
/** Cloudflare's documented maximum token length. */
const MAX_TOKEN_LENGTH = 2048
/** A real reply is a few hundred bytes; anything past this is not Cloudflare. */
const MAX_REPLY_BYTES = 64 * 1024
const DEFAULT_TIMEOUT_MS = 10_000

const reply = type({
  success: "boolean",
  "error-codes?": "string[]",
})

/** Options for {@link verifyTurnstile}. */
export interface VerifyTurnstileOptions {
  /** The site's Turnstile secret key. Empty → `verifyTurnstile` throws. */
  secret: string
  /** The `cf-turnstile-response` value the visitor's form sent. */
  token: string | null | undefined
  /** The visitor's IP address, sent to Cloudflare as `remoteip` when given. */
  remoteIp?: string
  /** The `fetch` to call; the global one by default. */
  fetch?: typeof fetch
  /** Budget in ms for the whole request, reply included. Defaults to 10 000. */
  timeoutMs?: number
}

/** The outcome of a Turnstile verification. */
export interface TurnstileResult {
  /** `true` only when Cloudflare answered 2xx and said the token is valid. */
  success: boolean
  /**
   * Cloudflare's `error-codes` on a refusal, or one of `missing-input-response`,
   * `invalid-input-response`, `network-error`, `timeout`, `bad-status` and `invalid-reply`.
   */
  errorCodes: string[]
}

function refused(code: string): TurnstileResult {
  return { success: false, errorCodes: [code] }
}

/**
 * Verify a Cloudflare Turnstile token with Cloudflare, failing closed.
 *
 * Never throws for a bad token, an unreachable or slow Cloudflare, a non-2xx status or a malformed
 * reply: each is `{ success: false }` with an error code.
 *
 * @throws `Error` when `secret` is empty.
 *
 * @example
 * ```ts
 * import { verifyTurnstile } from "@spy4x/server/http/turnstile"
 *
 * const result = await verifyTurnstile({
 *   secret: "2x0000000000000000000000000000000AA",
 *   token: null,
 * })
 * console.log(result) // { success: false, errorCodes: ["missing-input-response"] }
 * ```
 */
export async function verifyTurnstile(options: VerifyTurnstileOptions): Promise<TurnstileResult> {
  const { secret, token, remoteIp, timeoutMs = DEFAULT_TIMEOUT_MS } = options
  if (!secret) throw new Error("verifyTurnstile: a Turnstile secret is required")
  if (!token) return refused("missing-input-response")
  if (token.length > MAX_TOKEN_LENGTH) return refused("invalid-input-response")

  const body = new URLSearchParams({ secret, response: token })
  if (remoteIp) body.set("remoteip", remoteIp)
  const deadline = Date.now() + timeoutMs
  const signal = AbortSignal.timeout(timeoutMs)
  const doFetch = options.fetch ?? globalThis.fetch

  let response: Response
  try {
    response = await doFetch(VERIFY_URL, {
      method: "POST",
      headers: { accept: "application/json" },
      body,
      // Following a redirect would send the secret to wherever it points.
      redirect: "manual",
      signal,
    })
  } catch {
    return refused(signal.aborted ? "timeout" : "network-error")
  }
  if (response.status < 200 || response.status > 299) {
    await response.body?.cancel().catch(() => {})
    return refused("bad-status")
  }

  let text: string
  try {
    text = await readBoundedText(response, {
      maxBytes: MAX_REPLY_BYTES,
      deadlineMs: deadline - Date.now(),
    })
  } catch {
    return refused(signal.aborted || Date.now() >= deadline ? "timeout" : "invalid-reply")
  }
  let json: unknown
  try {
    json = JSON.parse(text)
  } catch {
    return refused("invalid-reply")
  }
  const { error, data } = validate(reply, json)
  if (error) return refused("invalid-reply")
  return { success: data.success === true, errorCodes: data["error-codes"] ?? [] }
}
