import { expect } from "@std/expect"
import {
  createTurnstileCheck,
  readTurnstileSetup,
  TURNSTILE_VERIFY_URL,
  type TurnstileCheckOptions,
  TurnstileResult,
} from "./turnstile.ts"

const SETUP = { siteKey: "site-key", secretKey: "secret-key" }
const HOSTNAMES = ["app.example.com", "www.example.com"]
const TOKEN = "token-from-the-form"

/** A fake siteverify that answers `body` as JSON and records what it was sent. */
function cloudflare(body: unknown, status = 200) {
  const sent: { url: string; form: URLSearchParams; redirect?: RequestRedirect }[] = []
  const fetch = (input: RequestInfo | URL, init?: RequestInit) => {
    sent.push({
      url: String(input),
      form: new URLSearchParams(String(init?.body)),
      redirect: init?.redirect,
    })
    return Promise.resolve(new Response(JSON.stringify(body), { status }))
  }
  return { sent, fetch: fetch as typeof globalThis.fetch }
}

/** A check with the keys set, whose error messages are collected in `errors`. */
function check(options: Partial<TurnstileCheckOptions> & Pick<TurnstileCheckOptions, "fetch">) {
  const errors: string[] = []
  const turnstile = createTurnstileCheck({
    setup: SETUP,
    hostnames: HOSTNAMES,
    onError: (message) => errors.push(message),
    ...options,
  })
  return { turnstile, errors }
}

const passed = (extra: Record<string, unknown> = {}) => ({
  success: true,
  hostname: "app.example.com",
  action: "subscribe",
  "error-codes": [],
  ...extra,
})

const env = (values: Record<string, string>) => ({ get: (name: string) => values[name] })

Deno.test("readTurnstileSetup is off when neither key is set", () => {
  expect(readTurnstileSetup(env({}))).toBeNull()
  expect(readTurnstileSetup(env({ TURNSTILE_SITE_KEY: " ", TURNSTILE_SECRET_KEY: "" }))).toBeNull()
})

Deno.test("readTurnstileSetup reads both keys without surrounding whitespace", () => {
  expect(readTurnstileSetup(env({ TURNSTILE_SITE_KEY: " s ", TURNSTILE_SECRET_KEY: " k " })))
    .toEqual({ siteKey: "s", secretKey: "k" })
})

Deno.test("readTurnstileSetup refuses only one key, naming both and neither value", () => {
  const halves: Record<string, string>[] = [
    { TURNSTILE_SITE_KEY: "s-value" },
    { TURNSTILE_SECRET_KEY: "k-value" },
  ]
  for (const values of halves) {
    let message = ""
    try {
      readTurnstileSetup(env(values))
    } catch (error) {
      message = (error as Error).message
    }
    expect(message).toMatch(/TURNSTILE_SITE_KEY.*TURNSTILE_SECRET_KEY/)
    expect(message).not.toMatch(/s-value|k-value/)
  }
})

const TESTING_SITE_KEYS = [
  "1x00000000000000000000AA",
  "2x00000000000000000000AB",
  "1x00000000000000000000BB",
  "2x00000000000000000000BB",
  "3x00000000000000000000FF",
]
const TESTING_SECRET_KEYS = [
  "1x0000000000000000000000000000000AA",
  "2x0000000000000000000000000000000AA",
  "3x0000000000000000000000000000000AA",
]

/** The message `readTurnstileSetup` throws for `values`, or `""` when it returns. */
function setupError(values: Record<string, string>, options?: { production?: boolean }) {
  try {
    readTurnstileSetup(env(values), options)
  } catch (error) {
    return (error as Error).message
  }
  return ""
}

Deno.test("readTurnstileSetup accepts testing keys unless production is set", () => {
  const values = {
    TURNSTILE_SITE_KEY: TESTING_SITE_KEYS[0],
    TURNSTILE_SECRET_KEY: TESTING_SECRET_KEYS[0],
  }
  const setup = { siteKey: TESTING_SITE_KEYS[0], secretKey: TESTING_SECRET_KEYS[0] }
  expect(readTurnstileSetup(env(values))).toEqual(setup)
  expect(readTurnstileSetup(env(values), { production: false })).toEqual(setup)
})

Deno.test("readTurnstileSetup in production refuses every testing site key by name", () => {
  for (const siteKey of TESTING_SITE_KEYS) {
    const message = setupError({ TURNSTILE_SITE_KEY: siteKey, TURNSTILE_SECRET_KEY: "k" }, {
      production: true,
    })
    expect(message).toContain("TURNSTILE_SITE_KEY")
    expect(message).not.toContain("TURNSTILE_SECRET_KEY")
  }
})

Deno.test("readTurnstileSetup in production refuses every testing secret key by name", () => {
  for (const secretKey of TESTING_SECRET_KEYS) {
    const message = setupError({ TURNSTILE_SITE_KEY: "s", TURNSTILE_SECRET_KEY: secretKey }, {
      production: true,
    })
    expect(message).toContain("TURNSTILE_SECRET_KEY")
    expect(message).not.toContain("TURNSTILE_SITE_KEY")
  }
})

Deno.test("readTurnstileSetup in production refuses a padded testing key", () => {
  const padded = { TURNSTILE_SITE_KEY: ` ${TESTING_SITE_KEYS[0]} `, TURNSTILE_SECRET_KEY: "k" }
  expect(setupError(padded, { production: true })).toContain("TURNSTILE_SITE_KEY")
})

Deno.test("readTurnstileSetup in production accepts real keys and keeps the other outcomes", () => {
  expect(
    readTurnstileSetup(env({ TURNSTILE_SITE_KEY: "s", TURNSTILE_SECRET_KEY: "k" }), {
      production: true,
    }),
  ).toEqual({ siteKey: "s", secretKey: "k" })
  expect(readTurnstileSetup(env({}), { production: true })).toBeNull()
  expect(setupError({ TURNSTILE_SITE_KEY: TESTING_SITE_KEYS[0] }, { production: true }))
    .toMatch(/Set both/)
})

Deno.test("passes every request without asking Cloudflare while the keys are unset", async () => {
  const fake = cloudflare(passed())
  const { turnstile } = check({ setup: null, fetch: fake.fetch })
  expect(turnstile.enabled).toBe(false)
  expect(await turnstile.verify(undefined, "subscribe", undefined)).toBe(TurnstileResult.Passed)
  expect(fake.sent).toHaveLength(0)
})

Deno.test("sends the secret, the token and the client's address to siteverify", async () => {
  const fake = cloudflare(passed())
  const { turnstile } = check({ fetch: fake.fetch })
  expect(turnstile.enabled).toBe(true)
  expect(await turnstile.verify(TOKEN, "subscribe", "192.0.2.1")).toBe(TurnstileResult.Passed)
  expect(fake.sent).toHaveLength(1)
  expect(fake.sent[0].url).toBe(TURNSTILE_VERIFY_URL)
  expect(Object.fromEntries(fake.sent[0].form)).toEqual({
    secret: "secret-key",
    response: TOKEN,
    remoteip: "192.0.2.1",
  })
})

Deno.test("leaves the client's address out when it is unknown", async () => {
  const fake = cloudflare(passed())
  const { turnstile } = check({ fetch: fake.fetch })
  await turnstile.verify(TOKEN, "subscribe", undefined)
  expect(fake.sent[0].form.has("remoteip")).toBe(false)
})

Deno.test("refuses a missing or empty token without asking Cloudflare", async () => {
  const fake = cloudflare(passed())
  const { turnstile } = check({ fetch: fake.fetch })
  expect(await turnstile.verify(undefined, "subscribe", undefined)).toBe(TurnstileResult.Refused)
  expect(await turnstile.verify("", "subscribe", undefined)).toBe(TurnstileResult.Refused)
  expect(fake.sent).toHaveLength(0)
})

Deno.test("refuses a token Cloudflare calls invalid, without logging it", async () => {
  const fake = cloudflare({ success: false, "error-codes": ["invalid-input-response"] })
  const { turnstile, errors } = check({ fetch: fake.fetch })
  expect(await turnstile.verify(TOKEN, "subscribe", undefined)).toBe(TurnstileResult.Refused)
  expect(errors).toEqual([])
})

Deno.test("refuses a token solved on another site", async () => {
  const { turnstile } = check({ fetch: cloudflare(passed({ hostname: "evil.example.net" })).fetch })
  expect(await turnstile.verify(TOKEN, "subscribe", undefined)).toBe(TurnstileResult.Refused)
})

Deno.test("refuses a token solved on another form, and accepts any of several forms", async () => {
  const { turnstile } = check({ fetch: cloudflare(passed({ action: "sign-up" })).fetch })
  expect(await turnstile.verify(TOKEN, "subscribe", undefined)).toBe(TurnstileResult.Refused)
  expect(await turnstile.verify(TOKEN, ["subscribe", "sign-up"], undefined))
    .toBe(TurnstileResult.Passed)
})

Deno.test("accepts Cloudflare's testing keys, which answer no action and example.com", async () => {
  const fake = cloudflare({
    success: true,
    hostname: "example.com",
    metadata: { result_with_testing_key: true },
  })
  const { turnstile } = check({ fetch: fake.fetch })
  expect(await turnstile.verify(TOKEN, "subscribe", undefined)).toBe(TurnstileResult.Passed)
})

Deno.test("is unavailable and logs the codes for a wrong secret key (HTTP 400)", async () => {
  for (const code of ["invalid-input-secret", "missing-input-secret"]) {
    const fake = cloudflare({ success: false, "error-codes": [code] }, 400)
    const { turnstile, errors } = check({ fetch: fake.fetch })
    expect(await turnstile.verify(TOKEN, "subscribe", undefined))
      .toBe(TurnstileResult.Unavailable)
    expect(errors).toHaveLength(1)
    expect(errors[0]).toContain("400")
    expect(errors[0]).toContain(code)
    expect(errors[0]).not.toContain(TOKEN)
    expect(errors[0]).not.toContain(SETUP.secretKey)
  }
})

Deno.test("a 400 whose body has no codes still logs the status", async () => {
  const notJson =
    (() => Promise.resolve(new Response("<html>", { status: 400 }))) as typeof globalThis.fetch
  const { turnstile, errors } = check({ fetch: notJson })
  expect(await turnstile.verify(TOKEN, "subscribe", undefined)).toBe(TurnstileResult.Unavailable)
  expect(errors).toEqual(["Turnstile: siteverify answered HTTP 400"])
})

Deno.test("throws on no hostname or a blank one while the keys are set", () => {
  for (const hostnames of [[], [""], ["app.example.com", " "]]) {
    expect(() => createTurnstileCheck({ setup: SETUP, hostnames })).toThrow("hostnames")
  }
  expect(createTurnstileCheck({ setup: null, hostnames: [] }).enabled).toBe(false)
})

Deno.test("throws on no action or a blank one, before asking Cloudflare", async () => {
  const fake = cloudflare(passed())
  const { turnstile } = check({ fetch: fake.fetch })
  for (const action of ["", [], ["subscribe", ""]]) {
    await expect(turnstile.verify(TOKEN, action, undefined)).rejects.toThrow("action")
  }
  expect(fake.sent).toHaveLength(0)
})

Deno.test("is unavailable and logs the codes when Cloudflare reports its own error", async () => {
  const fake = cloudflare({ success: false, "error-codes": ["internal-error"] })
  const { turnstile, errors } = check({ fetch: fake.fetch })
  expect(await turnstile.verify(TOKEN, "subscribe", undefined)).toBe(TurnstileResult.Unavailable)
  expect(errors).toHaveLength(1)
  expect(errors[0]).toContain("internal-error")
})

Deno.test("is unavailable and logs the status when Cloudflare answers an error", async () => {
  const { turnstile, errors } = check({ fetch: cloudflare({}, 502).fetch })
  expect(await turnstile.verify(TOKEN, "subscribe", undefined)).toBe(TurnstileResult.Unavailable)
  expect(errors).toHaveLength(1)
  expect(errors[0]).toContain("502")
})

Deno.test("is unavailable, not a crash, when Cloudflare answers no JSON object", async () => {
  for (const body of [null, [], "ok", 1]) {
    const { turnstile, errors } = check({ fetch: cloudflare(body).fetch })
    expect(await turnstile.verify(TOKEN, "subscribe", undefined))
      .toBe(TurnstileResult.Unavailable)
    expect(errors).toHaveLength(1)
  }
  const notJson = (() => Promise.resolve(new Response("<html>"))) as typeof globalThis.fetch
  const { turnstile } = check({ fetch: notJson })
  expect(await turnstile.verify(TOKEN, "subscribe", undefined)).toBe(TurnstileResult.Unavailable)
})

Deno.test("is unavailable when Cloudflare cannot be reached", async () => {
  const fetch = (() => Promise.reject(new TypeError("network down"))) as typeof globalThis.fetch
  const { turnstile, errors } = check({ fetch })
  expect(await turnstile.verify(TOKEN, "subscribe", undefined)).toBe(TurnstileResult.Unavailable)
  expect(errors).toHaveLength(1)
  expect(errors[0]).not.toContain(TOKEN)
})

Deno.test("is unavailable when Cloudflare does not answer before the deadline", async () => {
  const fetch = ((_: RequestInfo | URL, init?: RequestInit) =>
    new Promise((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(init.signal?.reason))
    })) as typeof globalThis.fetch
  const { turnstile, errors } = check({ fetch, timeoutMs: 10 })
  expect(await turnstile.verify(TOKEN, "subscribe", undefined)).toBe(TurnstileResult.Unavailable)
  expect(errors[0]).toContain("TimeoutError")
})

Deno.test("an onError that throws does not change the result", async () => {
  const turnstile = createTurnstileCheck({
    setup: SETUP,
    hostnames: HOSTNAMES,
    fetch: cloudflare({}, 502).fetch,
    onError: () => {
      throw new Error("logger down")
    },
  })
  expect(await turnstile.verify(TOKEN, "subscribe", undefined)).toBe(TurnstileResult.Unavailable)
})

Deno.test("refuses a token over 2048 characters without asking Cloudflare", async () => {
  const fake = cloudflare(passed())
  const { turnstile } = check({ fetch: fake.fetch })
  expect(await turnstile.verify("x".repeat(2049), "subscribe", undefined))
    .toBe(TurnstileResult.Refused)
  expect(fake.sent).toHaveLength(0)
  expect(await turnstile.verify("x".repeat(2048), "subscribe", undefined))
    .toBe(TurnstileResult.Passed)
  expect(fake.sent).toHaveLength(1)
})

Deno.test("does not follow a redirect, which would send the secret elsewhere", async () => {
  const fake = cloudflare(passed())
  const { turnstile } = check({ fetch: fake.fetch })
  await turnstile.verify(TOKEN, "subscribe", undefined)
  expect(fake.sent[0].redirect).toBe("manual")
  const moved = check({ fetch: cloudflare(passed(), 302).fetch })
  expect(await moved.turnstile.verify(TOKEN, "subscribe", undefined))
    .toBe(TurnstileResult.Unavailable)
})

Deno.test("is unavailable when Cloudflare answers more than 64 KiB", async () => {
  const { turnstile, errors } = check({
    fetch: cloudflare(passed({ padding: "x".repeat(64 * 1024) })).fetch,
  })
  expect(await turnstile.verify(TOKEN, "subscribe", undefined)).toBe(TurnstileResult.Unavailable)
  expect(errors).toHaveLength(1)
})

Deno.test("is unavailable when Cloudflare's success is not a boolean", async () => {
  const { turnstile } = check({ fetch: cloudflare(passed({ success: "true" })).fetch })
  expect(await turnstile.verify(TOKEN, "subscribe", undefined)).toBe(TurnstileResult.Unavailable)
})

Deno.test("no message it logs holds the secret key or the token", async () => {
  const errors: string[] = []
  const answers: [unknown, number][] = [
    [{}, 502],
    [null, 200],
    [{ success: "yes" }, 200],
    [{ success: false, "error-codes": ["invalid-input-secret"] }, 200],
    [{ success: false, "error-codes": ["internal-error"] }, 200],
  ]
  for (const [body, status] of answers) {
    const turnstile = createTurnstileCheck({
      setup: SETUP,
      hostnames: HOSTNAMES,
      fetch: cloudflare(body, status).fetch,
      onError: (message) => errors.push(message),
    })
    await turnstile.verify(TOKEN, "subscribe", undefined)
  }
  expect(errors).toHaveLength(answers.length)
  for (const message of errors) {
    expect(message).not.toContain(SETUP.secretKey)
    expect(message).not.toContain(TOKEN)
  }
})
