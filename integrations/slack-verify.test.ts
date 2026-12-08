import { assert, assertEquals } from "@std/assert"
import { encodeHex } from "@std/encoding"
import { type SlackVerifyReason, verifySlackRequest } from "./slack-verify.ts"

// The worked example from https://docs.slack.dev/authentication/verifying-requests-from-slack
const SLACK_SECRET = "8f742231b10e8888abcd99yyyzzz85a5"
const SLACK_TIMESTAMP = "1531420618"
const SLACK_BODY = "token=xyzz0WbapA4vBCDEFasx0q6G&team_id=T1DC2JH3J&team_domain=testteamnow" +
  "&channel_id=G8PSS9T3V&channel_name=foobar&user_id=U2CERLKJA&user_name=roadrunner" +
  "&command=%2Fwebhook-collect&text=&response_url=https%3A%2F%2Fhooks.slack.com%2Fcommands" +
  "%2FT1DC2JH3J%2F397700885554%2F96rGlfmibIGlgcZRskXaIFfN" +
  "&trigger_id=398738663015.47445629121.803a0bc887a14d10d2c447fce8b6703c"
const SLACK_SIGNATURE = "v0=a2114d57b48eac39b9ad189dd8316235a7b4a8d21a10bd27519666489c69b503"

const NOW_MS = Number(SLACK_TIMESTAMP) * 1000
const now = () => NOW_MS

const slackHeaders = (signature = SLACK_SIGNATURE, timestamp = SLACK_TIMESTAMP) =>
  new Headers({ "X-Slack-Signature": signature, "X-Slack-Request-Timestamp": timestamp })

/** Signs `body` the way Slack does: `v0=` and the hex HMAC-SHA256 of `v0:<ts>:<body>`. */
const sign = async (secret: string, timestamp: string, body: string): Promise<string> => {
  const encoder = new TextEncoder()
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  )
  const mac = await crypto.subtle.sign("HMAC", key, encoder.encode(`v0:${timestamp}:${body}`))
  return `v0=${encodeHex(new Uint8Array(mac))}`
}

Deno.test("accepts Slack's own worked example and returns the body as text", async () => {
  const result = await verifySlackRequest(SLACK_BODY, slackHeaders(), {
    signingSecret: SLACK_SECRET,
    now,
  })
  assertEquals(result, { ok: true, body: SLACK_BODY })
})

Deno.test("accepts the raw body as bytes, with header names in any case", async () => {
  const headers = new Headers({
    "x-slack-signature": SLACK_SIGNATURE,
    "x-slack-request-timestamp": SLACK_TIMESTAMP,
  })
  const result = await verifySlackRequest(new TextEncoder().encode(SLACK_BODY), headers, {
    signingSecret: SLACK_SECRET,
    now,
  })
  assertEquals(result, { ok: true, body: SLACK_BODY })
})

Deno.test("refuses a signature made with another secret or over another body", async () => {
  const other = await sign("another-secret", SLACK_TIMESTAMP, SLACK_BODY)
  const wrongSecret = await verifySlackRequest(SLACK_BODY, slackHeaders(other), {
    signingSecret: SLACK_SECRET,
    now,
  })
  assertEquals(wrongSecret, { ok: false, reason: "signature_mismatch" })
  const tampered = await verifySlackRequest(`${SLACK_BODY}&text=hi`, slackHeaders(), {
    signingSecret: SLACK_SECRET,
    now,
  })
  assertEquals(tampered, { ok: false, reason: "signature_mismatch" })
})

Deno.test("refuses a signature replayed with another timestamp", async () => {
  // The timestamp is part of what is signed: moving it into the window breaks the signature.
  const later = String(Number(SLACK_TIMESTAMP) + 60)
  const result = await verifySlackRequest(SLACK_BODY, slackHeaders(SLACK_SIGNATURE, later), {
    signingSecret: SLACK_SECRET,
    now,
  })
  assertEquals(result, { ok: false, reason: "signature_mismatch" })
})

Deno.test("accepts a timestamp 5 minutes old or ahead, refuses one second more", async () => {
  const cases: Array<[number, string]> = [
    [300, "ok"],
    [-300, "ok"],
    [301, "stale_timestamp"],
    [-301, "future_timestamp"],
  ]
  for (const [ageSec, expected] of cases) {
    const timestamp = String(Number(SLACK_TIMESTAMP) - ageSec)
    const signature = await sign(SLACK_SECRET, timestamp, SLACK_BODY)
    const result = await verifySlackRequest(SLACK_BODY, slackHeaders(signature, timestamp), {
      signingSecret: SLACK_SECRET,
      now,
    })
    assertEquals(result.ok ? "ok" : result.reason, expected, `age ${ageSec}s`)
  }
})

Deno.test("honours a narrower toleranceSec and refuses an unusable one", async () => {
  const timestamp = String(Number(SLACK_TIMESTAMP) - 61)
  const signature = await sign(SLACK_SECRET, timestamp, SLACK_BODY)
  const headers = slackHeaders(signature, timestamp)
  const narrow = await verifySlackRequest(SLACK_BODY, headers, {
    signingSecret: SLACK_SECRET,
    now,
    toleranceSec: 60,
  })
  assertEquals(narrow, { ok: false, reason: "stale_timestamp" })
  for (const toleranceSec of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
    const result = await verifySlackRequest(SLACK_BODY, headers, {
      signingSecret: SLACK_SECRET,
      now,
      toleranceSec,
    })
    assertEquals(result, { ok: false, reason: "invalid_options" }, String(toleranceSec))
  }
  const noClock = await verifySlackRequest(SLACK_BODY, headers, {
    signingSecret: SLACK_SECRET,
    now: 1_531_420_618_000 as unknown as () => number,
  })
  assertEquals(noClock, { ok: false, reason: "invalid_options" })
  // A clock that answers NaN would skip the window and accept a replay from any time.
  const clocks = [() => Number.NaN, () => Infinity, () => {
    throw new Error(`clock`)
  }]
  for (const bad of clocks) {
    const result = await verifySlackRequest(SLACK_BODY, headers, {
      signingSecret: SLACK_SECRET,
      now: bad,
    })
    assertEquals(result, { ok: false, reason: "invalid_options" })
  }
})

Deno.test("refuses an empty, blank or non-string secret without throwing", async () => {
  // A body signed with the empty key would verify if the empty secret were used as a key.
  const forged = await sign("", SLACK_TIMESTAMP, SLACK_BODY).catch(() => SLACK_SIGNATURE)
  for (const signingSecret of ["", "   ", null, undefined, 42]) {
    const result = await verifySlackRequest(SLACK_BODY, slackHeaders(forged), {
      signingSecret: signingSecret as string,
      now,
    })
    assertEquals(result, { ok: false, reason: "invalid_secret" }, String(signingSecret))
  }
  const noOptions = await verifySlackRequest(
    SLACK_BODY,
    slackHeaders(),
    undefined as unknown as { signingSecret: string },
  )
  assertEquals(noOptions, { ok: false, reason: "invalid_secret" })
})

Deno.test("refuses missing or malformed headers", async () => {
  const cases: Array<[Headers, SlackVerifyReason]> = [
    [new Headers({ "X-Slack-Request-Timestamp": SLACK_TIMESTAMP }), "missing_signature"],
    [new Headers({ "X-Slack-Signature": SLACK_SIGNATURE }), "missing_timestamp"],
    [slackHeaders(SLACK_SIGNATURE.slice(3)), "malformed_signature"],
    [slackHeaders(`v1=${SLACK_SIGNATURE.slice(3)}`), "malformed_signature"],
    [slackHeaders(SLACK_SIGNATURE.slice(0, -2)), "malformed_signature"],
    [slackHeaders(`${SLACK_SIGNATURE}00`), "malformed_signature"],
    [slackHeaders(`${SLACK_SIGNATURE.slice(0, -1)}g`), "malformed_signature"],
    [slackHeaders(SLACK_SIGNATURE.toUpperCase().replace("V0", "v0")), "malformed_signature"],
    [slackHeaders(`v0=${"a".repeat(10_000)}`), "malformed_signature"],
    [slackHeaders(SLACK_SIGNATURE, "1531420618.5"), "malformed_timestamp"],
    [slackHeaders(SLACK_SIGNATURE, "-1531420618"), "malformed_timestamp"],
    [slackHeaders(SLACK_SIGNATURE, "1".repeat(40)), "malformed_timestamp"],
    [slackHeaders(SLACK_SIGNATURE, "soon"), "malformed_timestamp"],
  ]
  for (const [headers, reason] of cases) {
    const result = await verifySlackRequest(SLACK_BODY, headers, {
      signingSecret: SLACK_SECRET,
      now,
    })
    assertEquals(result, { ok: false, reason }, JSON.stringify([...headers]))
  }
})

Deno.test("refuses a body that is neither text nor bytes, or is not UTF-8", async () => {
  const notBody = await verifySlackRequest(42 as unknown as string, slackHeaders(), {
    signingSecret: SLACK_SECRET,
    now,
  })
  assertEquals(notBody, { ok: false, reason: "malformed_body" })

  const bytes = new Uint8Array([0xff, 0xfe, 0x00])
  const text = new TextDecoder().decode(bytes) // lossy: only the bytes were signed
  const signature = await (async () => {
    const key = await crypto.subtle.importKey(
      "raw",
      new TextEncoder().encode(SLACK_SECRET),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign"],
    )
    const prefix = new TextEncoder().encode(`v0:${SLACK_TIMESTAMP}:`)
    const signed = new Uint8Array([...prefix, ...bytes])
    return `v0=${encodeHex(new Uint8Array(await crypto.subtle.sign("HMAC", key, signed)))}`
  })()
  const invalidUtf8 = await verifySlackRequest(bytes, slackHeaders(signature), {
    signingSecret: SLACK_SECRET,
    now,
  })
  assertEquals(invalidUtf8, { ok: false, reason: "malformed_body" })
  assert(text.includes("�"))
})

Deno.test("uses the wall clock when no clock is passed", async () => {
  const timestamp = String(Math.floor(Date.now() / 1000))
  const signature = await sign(SLACK_SECRET, timestamp, SLACK_BODY)
  const result = await verifySlackRequest(SLACK_BODY, slackHeaders(signature, timestamp), {
    signingSecret: SLACK_SECRET,
  })
  assertEquals(result, { ok: true, body: SLACK_BODY })
})
