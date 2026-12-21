/**
 * Cloudflare Turnstile token check for forms that a bot could abuse, such as one that sends mail.
 *
 * {@link readTurnstileSetup} reads `TURNSTILE_SITE_KEY` and `TURNSTILE_SECRET_KEY`: both unset
 * turns the check off, both set turns it on, and one alone throws so the server does not start half
 * configured; with `{ production: true }` a Cloudflare testing key, which passes every token,
 * throws too. {@link createTurnstileCheck} returns a check whose `verify(token, action, remoteIp)`
 * asks Cloudflare's siteverify whether a person solved the token on one of `hostnames` and on the
 * form `action` (or any of several actions). It fails closed: no usable answer is
 * {@link TurnstileResult.Unavailable}, which a route answers with 503, never a pass. A token
 * longer than Cloudflare's 2048 characters is refused without a request; the request follows no
 * redirect, which would carry the secret elsewhere; an answer over 64 KiB is not read.
 *
 * A missing or wrong secret key (Cloudflare answers HTTP 400) and Cloudflare's `internal-error` are
 * Unavailable too: they are not the visitor's fault. `onError` (default `console.error`) hears why
 * siteverify gave no usable answer, with Cloudflare's error codes when its answer has them. The
 * message never holds the token or the secret.
 *
 * A page that shows the widget needs {@link TURNSTILE_ORIGIN} in its policy's `scriptSrc` and
 * `frameSrc` (`@spy4x/server/http/security-headers`).
 *
 * @example
 * ```ts
 * import {
 *   createTurnstileCheck,
 *   readTurnstileSetup,
 *   TurnstileResult,
 * } from "@spy4x/server/http/turnstile"
 *
 * declare const env: { get(name: string): string | undefined } // the process environment
 *
 * const turnstile = createTurnstileCheck({
 *   setup: readTurnstileSetup(env),
 *   hostnames: ["app.example.com"],
 * })
 * const result = await turnstile.verify("token-from-the-form", "subscribe", "192.0.2.1")
 * if (result === TurnstileResult.Unavailable) console.log("answer 503")
 * ```
 *
 * @module
 */
import { type } from "arktype"
import { readBoundedText } from "@spy4x/net/bounded-body"
import { validate } from "@spy4x/validation"

/** The origin that serves the Turnstile script and frames, for a page's CSP. */
export const TURNSTILE_ORIGIN = "https://challenges.cloudflare.com"

/** Cloudflare's endpoint that checks a Turnstile token. */
export const TURNSTILE_VERIFY_URL = `${TURNSTILE_ORIGIN}/turnstile/v0/siteverify`

/** How long {@link createTurnstileCheck} waits for Cloudflare by default, in milliseconds. */
export const TURNSTILE_TIMEOUT_MS = 5_000

/** The two Turnstile keys. The secret one never leaves the server. */
export interface TurnstileSetup {
  /** The public site key the page's widget uses. */
  siteKey: string
  /** The secret key siteverify takes. Never send it to a browser or a log. */
  secretKey: string
}

/** What the check made of a form's token. */
export enum TurnstileResult {
  /** A person solved it on one of the hosts and forms, or the check is off. */
  Passed = 1,
  /** Missing, invalid, expired, used before, or solved on another host or form. */
  Refused = 2,
  /** Cloudflare gave no usable answer in time: refuse the request as unavailable (503). */
  Unavailable = 3,
}

/** The check a route calls before it acts on a form. */
export interface TurnstileCheck {
  /** Whether the keys are set, for a settings or status page. */
  readonly enabled: boolean
  /**
   * Checks `token` for the form `action`, or for any of several forms that post to the same
   * route, from the client at `remoteIp` when it is known. Throws, while the keys are set, on no
   * action or a blank one.
   */
  verify(
    token: string | undefined,
    action: string | readonly string[],
    remoteIp: string | undefined,
  ): Promise<TurnstileResult>
}

/** Options of {@link createTurnstileCheck}. */
export interface TurnstileCheckOptions {
  /** The keys from {@link readTurnstileSetup}; `null` turns the check off, passing every token. */
  setup: TurnstileSetup | null
  /**
   * The hosts whose pages carry the widget. A token solved on any other host is refused. While
   * the keys are set, an empty list or a blank host throws.
   */
  hostnames: readonly string[]
  /** Default: `globalThis.fetch`. */
  fetch?: typeof globalThis.fetch
  /** Default: {@link TURNSTILE_TIMEOUT_MS}. */
  timeoutMs?: number
  /** Hears what went wrong, without the token or the secret. Default: `console.error`. */
  onError?: (message: string) => void
}

// Cloudflare's testing keys, which pass or fail every token:
// https://developers.cloudflare.com/turnstile/troubleshooting/testing/
const TESTING_SITE_KEYS = new Set([
  "1x00000000000000000000AA",
  "2x00000000000000000000AB",
  "1x00000000000000000000BB",
  "2x00000000000000000000BB",
  "3x00000000000000000000FF",
])
const TESTING_SECRET_KEYS = new Set([
  "1x0000000000000000000000000000000AA",
  "2x0000000000000000000000000000000AA",
  "3x0000000000000000000000000000000AA",
])

/** Options of {@link readTurnstileSetup}. */
export interface TurnstileSetupOptions {
  /** Throw on one of Cloudflare's testing keys, which would pass every token. Default: false. */
  production?: boolean
}

/**
 * Reads `TURNSTILE_SITE_KEY` and `TURNSTILE_SECRET_KEY`: both unset or blank is off (`null`), both
 * set is on. Only one of them throws an error that names both variables and neither value. With
 * `production`, a Cloudflare testing key throws an error that names its variable.
 */
export function readTurnstileSetup(
  env: { get(name: string): string | undefined },
  options: TurnstileSetupOptions = {},
): TurnstileSetup | null {
  const siteKey = env.get("TURNSTILE_SITE_KEY")?.trim() ?? ""
  const secretKey = env.get("TURNSTILE_SECRET_KEY")?.trim() ?? ""
  if (siteKey === "" && secretKey === "") return null
  if (siteKey === "" || secretKey === "") {
    throw new Error(
      "Set both TURNSTILE_SITE_KEY and TURNSTILE_SECRET_KEY to turn the bot check on, or neither",
    )
  }
  if (options.production) {
    const refusal = "is a Cloudflare testing key, which a production server must not use"
    if (TESTING_SITE_KEYS.has(siteKey)) throw new Error(`TURNSTILE_SITE_KEY ${refusal}`)
    if (TESTING_SECRET_KEYS.has(secretKey)) throw new Error(`TURNSTILE_SECRET_KEY ${refusal}`)
  }
  return { siteKey, secretKey }
}

/**
 * Codes that are not the visitor's fault: the site's secret key is missing or wrong, or Cloudflare
 * failed. Each one is {@link TurnstileResult.Unavailable}, logged with its codes.
 */
const NOT_THE_VISITORS_FAULT = ["missing-input-secret", "invalid-input-secret", "internal-error"]

/** The `error-codes` of a body siteverify sent with an error status, joined, or `""`. */
function errorCodes(text: string): string {
  try {
    const { data } = validate(type({ "error-codes": "string[]" }), JSON.parse(text))
    return data?.["error-codes"].join(", ") ?? ""
  } catch {
    return ""
  }
}

/** Cloudflare's documented maximum token length. A longer one is refused without a request. */
const MAX_TOKEN_LENGTH = 2048

/** A real answer is a few hundred bytes; a longer one is not read past this. */
const MAX_ANSWER_BYTES = 64 * 1024

/** The part of siteverify's answer the check reads. Other fields are ignored. */
const siteverifyAnswer = type({
  success: "boolean",
  "error-codes?": "string[]",
  "hostname?": "string",
  "action?": "string",
  "metadata?": { "result_with_testing_key?": "boolean" },
})

/**
 * Makes the check that asks Cloudflare's siteverify about a form's token. Cloudflare's testing
 * keys answer the host `example.com` and no action, so a
 * token they mark as a test (`metadata.result_with_testing_key`) skips the host and form checks.
 */
export function createTurnstileCheck(options: TurnstileCheckOptions): TurnstileCheck {
  const {
    setup,
    hostnames,
    fetch = globalThis.fetch,
    timeoutMs = TURNSTILE_TIMEOUT_MS,
    onError = console.error,
  } = options
  if (setup === null) {
    return { enabled: false, verify: () => Promise.resolve(TurnstileResult.Passed) }
  }
  // An empty list or a blank entry would refuse every token, so it is a setup mistake.
  const blank = (list: readonly string[]) => list.length === 0 || list.some((s) => !s.trim())
  if (blank(hostnames)) throw new Error("createTurnstileCheck: hostnames needs non-blank hosts")
  const report = (message: string) => {
    try {
      onError(`Turnstile: ${message}`)
    } catch {
      // A failing logger must not turn a refusal into a crash.
    }
  }
  const unavailable = (message: string) => {
    report(message)
    return TurnstileResult.Unavailable
  }
  return {
    enabled: true,
    async verify(token, action, remoteIp) {
      const forms: readonly string[] = typeof action === "string" ? [action] : action
      if (blank(forms)) throw new Error("TurnstileCheck.verify: action needs non-blank form names")
      if (!token || token.length > MAX_TOKEN_LENGTH) return TurnstileResult.Refused
      const form = new URLSearchParams({ secret: setup.secretKey, response: token })
      if (remoteIp) form.set("remoteip", remoteIp)
      const deadline = Date.now() + timeoutMs
      let text: string
      try {
        const response = await fetch(TURNSTILE_VERIFY_URL, {
          method: "POST",
          body: form,
          // Following a redirect would send the secret wherever it points.
          redirect: "manual",
          signal: AbortSignal.timeout(timeoutMs),
        })
        text = await readBoundedText(response, {
          maxBytes: MAX_ANSWER_BYTES,
          deadlineMs: Math.max(1, deadline - Date.now()),
        })
        // Cloudflare answers a missing or wrong secret with 400 and its codes in the body.
        if (!response.ok) {
          const codes = errorCodes(text)
          return unavailable(
            `siteverify answered HTTP ${response.status}${codes ? `: ${codes}` : ""}`,
          )
        }
      } catch (error) {
        const name = error instanceof Error ? error.name : typeof error
        return unavailable(`siteverify could not be reached or read (${name})`)
      }
      let json: unknown
      try {
        json = JSON.parse(text)
      } catch {
        return unavailable(`siteverify answered no JSON`)
      }
      const { error, data: answer } = validate(siteverifyAnswer, json)
      if (error) return unavailable(`siteverify answered an unexpected shape`)
      if (!answer.success) {
        const codes = answer["error-codes"] ?? []
        if (codes.some((code) => NOT_THE_VISITORS_FAULT.includes(code))) {
          return unavailable(`siteverify failed: ${codes.join(", ")}`)
        }
        return TurnstileResult.Refused
      }
      if (answer.metadata?.result_with_testing_key === true) return TurnstileResult.Passed
      const fromHere = answer.hostname !== undefined && hostnames.includes(answer.hostname)
      return fromHere && answer.action !== undefined && forms.includes(answer.action)
        ? TurnstileResult.Passed
        : TurnstileResult.Refused
    },
  }
}
