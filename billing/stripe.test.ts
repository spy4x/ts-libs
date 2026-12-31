import { expect } from "@std/expect"
import { describe, it } from "@std/testing/bdd"
import { FakeTime } from "@std/testing/time"
import {
  BillingEventType,
  BillingPeriod,
  CheckoutStatus,
  type ParseEventResult,
  RefundStatus,
  SubscriptionStatus,
} from "./provider.ts"
import { createStripeBilling, STRIPE_API_VERSION, type StripeBillingOptions } from "./stripe.ts"
import { formatMoney } from "@spy4x/platform/universal/money"

const SECRET_KEY = "sk_test_not_a_real_key_0000"
const WEBHOOK_SECRET = "whsec_not_a_real_secret_0000"
const PLANS = [
  { planId: "pro", priceId: "price_1MowQULkdIwHu7ixraBm864M" },
  { planId: "team", priceId: "price_team_0000" },
]
/** A second inside every fixture's five-minute window. */
const NOW_SECONDS = 1_800_000_000

interface RecordedCall {
  url: string
  init: RequestInit
}

/** A `fetch` that records each call and answers with `respond`. Never touches the network. */
const fakeFetch = (respond: () => Response | Promise<Response>) => {
  const calls: RecordedCall[] = []
  const fetcher = ((input: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(input), init: init ?? {} })
    return Promise.resolve(respond())
  }) as typeof fetch
  return { calls, fetcher }
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } })

const billing = (overrides: Partial<StripeBillingOptions> = {}) =>
  createStripeBilling({
    secretKey: SECRET_KEY,
    webhookSecret: WEBHOOK_SECRET,
    plans: PLANS,
    clock: () => NOW_SECONDS * 1000,
    ...overrides,
  })

const hmacHex = async (secret: string, message: Uint8Array<ArrayBuffer>) => {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  )
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, message))
  return [...mac].map((byte) => byte.toString(16).padStart(2, "0")).join("")
}

/** What Stripe sends: `Stripe-Signature: t=<seconds>,v1=<hmac of "<seconds>.<body>">`. */
const stripeSignature = async (
  body: Uint8Array,
  seconds = NOW_SECONDS,
  secret = WEBHOOK_SECRET,
) => {
  const prefix = new TextEncoder().encode(`${seconds}.`)
  const signed = new Uint8Array(prefix.length + body.length)
  signed.set(prefix, 0)
  signed.set(body, prefix.length)
  return `t=${seconds},v1=${await hmacHex(secret, signed)}`
}

const fixture = (name: string) =>
  Deno.readFile(new URL(`./fixtures/stripe/${name}.json`, import.meta.url))

const signedFixture = async (name: string) => {
  const body = await fixture(name)
  return { body, headers: { "Stripe-Signature": await stripeSignature(body) } }
}

/** Edits a fixture's `data.object` and returns the re-encoded body. */
const editedFixture = async (name: string, edit: (object: Record<string, unknown>) => void) => {
  const event = JSON.parse(new TextDecoder().decode(await fixture(name)))
  edit(event.data.object)
  return new TextEncoder().encode(JSON.stringify(event))
}

const parsedEvent = (result: ParseEventResult) => {
  if (!result.ok) throw new Error(`expected an event, got ${result.reason}: ${result.message}`)
  return result.event
}

describe("createStripeBilling", () => {
  it("refuses to start without a secret key or a usable plan list", () => {
    const base = { secretKey: SECRET_KEY, webhookSecret: WEBHOOK_SECRET, plans: PLANS }
    expect(() => createStripeBilling({ ...base, secretKey: " " })).toThrow("secretKey is required")
    expect(() => createStripeBilling({ ...base, plans: [] })).toThrow("at least one plan")
    expect(() =>
      createStripeBilling({ ...base, plans: [PLANS[0], { ...PLANS[1], planId: "pro" }] })
    )
      .toThrow("plan pro is listed twice")
    expect(() =>
      createStripeBilling({
        ...base,
        plans: [PLANS[0], { ...PLANS[1], priceId: PLANS[0].priceId }],
      })
    ).toThrow("mapped to two plans")
  })

  it("starts without a webhook secret, left out or undefined", () => {
    expect(() => createStripeBilling({ secretKey: SECRET_KEY, plans: PLANS })).not.toThrow()
    expect(() => billing({ webhookSecret: undefined })).not.toThrow()
  })

  it("refuses to start with an empty webhook secret", () => {
    expect(() => billing({ webhookSecret: "" })).toThrow("webhookSecret is required")
  })

  it("refuses to start with a whitespace-only webhook secret", () => {
    expect(() => billing({ webhookSecret: "   " })).toThrow("webhookSecret is required")
  })

  it("refuses to start with a webhook secret that is not a string", () => {
    expect(() => billing({ webhookSecret: 42 as unknown as string }))
      .toThrow("webhookSecret is required")
  })

  it("answers invalid_secret to a validly signed delivery when started without a webhook secret", async () => {
    const { body, headers } = await signedFixture("invoice.paid")
    const result = await billing({ webhookSecret: undefined }).parseEvent(body, headers)
    expect(result).toEqual({
      ok: false,
      reason: "invalid_secret",
      message: "this provider was created without a webhook secret",
    })
  })

  it("still calls Stripe for a portal session when started without a webhook secret", async () => {
    const { calls, fetcher } = fakeFetch(() =>
      json({ id: "bps_1", url: "https://billing.stripe.com/p/session/test_1" })
    )
    const result = await billing({ webhookSecret: undefined, fetch: fetcher }).createPortalSession({
      customerId: "cus_Na6dX7aXxi11N4",
      returnUrl: "https://app.example.com/account",
    })
    expect(result.ok).toBe(true)
    expect(calls.length).toBe(1)
  })

  it("refuses a webhook window that is not a finite number above 0, which would accept replays", () => {
    const base = { secretKey: SECRET_KEY, webhookSecret: WEBHOOK_SECRET, plans: PLANS }
    for (const toleranceSeconds of [Number.NaN, Number.POSITIVE_INFINITY, 0, -1]) {
      expect(() => createStripeBilling({ ...base, toleranceSeconds }))
        .toThrow("toleranceSeconds must be a positive finite number")
    }
  })

  it("refuses a request timeout that is not a positive number, which would never time out", () => {
    const base = { secretKey: SECRET_KEY, webhookSecret: WEBHOOK_SECRET, plans: PLANS }
    for (const requestTimeoutMs of [Number.NaN, Number.POSITIVE_INFINITY, 0, -1]) {
      expect(() => createStripeBilling({ ...base, requestTimeoutMs }))
        .toThrow("requestTimeoutMs must be a positive number")
    }
  })
})

describe("createCheckout", () => {
  it("posts the exact form body, version and key to Stripe's Checkout Sessions endpoint", async () => {
    const { calls, fetcher } = fakeFetch(() =>
      json({ id: "cs_test_1", url: "https://checkout.stripe.com/c/pay/cs_test_1" })
    )
    const result = await billing({ fetch: fetcher }).createCheckout({
      planId: "pro",
      successUrl: "https://app.example.com/billing/done",
      cancelUrl: "https://app.example.com/billing",
    })
    expect(result).toEqual({
      ok: true,
      value: { id: "cs_test_1", url: "https://checkout.stripe.com/c/pay/cs_test_1" },
    })
    expect(calls.length).toBe(1)
    expect(calls[0].url).toBe("https://api.stripe.com/v1/checkout/sessions")
    expect(calls[0].init.method).toBe("POST")
    expect(calls[0].init.redirect).toBe("manual")
    expect(calls[0].init.headers).toEqual({
      Authorization: `Bearer ${SECRET_KEY}`,
      "Content-Type": "application/x-www-form-urlencoded",
      "Stripe-Version": STRIPE_API_VERSION,
    })
    expect(calls[0].init.body).toBe(
      "mode=subscription" +
        "&line_items%5B0%5D%5Bprice%5D=price_1MowQULkdIwHu7ixraBm864M" +
        "&line_items%5B0%5D%5Bquantity%5D=1" +
        "&success_url=https%3A%2F%2Fapp.example.com%2Fbilling%2Fdone" +
        "&cancel_url=https%3A%2F%2Fapp.example.com%2Fbilling",
    )
  })

  it("sends the customer, reference, quantity, trial and idempotency key when given", async () => {
    const { calls, fetcher } = fakeFetch(() =>
      json({ id: "cs_test_2", url: "https://checkout.stripe.com/c/pay/cs_test_2" })
    )
    await billing({ fetch: fetcher }).createCheckout({
      planId: "team",
      successUrl: "https://app.example.com/ok",
      cancelUrl: "https://app.example.com/no",
      customerId: "cus_Na6dX7aXxi11N4",
      reference: "acct_42",
      quantity: 3,
      trialDays: 14,
      idempotencyKey: "checkout-acct_42-1",
    })
    expect(new URLSearchParams(String(calls[0].init.body)).toString()).toBe(
      new URLSearchParams([
        ["mode", "subscription"],
        ["line_items[0][price]", "price_team_0000"],
        ["line_items[0][quantity]", "3"],
        ["success_url", "https://app.example.com/ok"],
        ["cancel_url", "https://app.example.com/no"],
        ["customer", "cus_Na6dX7aXxi11N4"],
        ["client_reference_id", "acct_42"],
        ["subscription_data[metadata][reference]", "acct_42"],
        ["subscription_data[trial_period_days]", "14"],
      ]).toString(),
    )
    expect((calls[0].init.headers as Record<string, string>)["Idempotency-Key"])
      .toBe("checkout-acct_42-1")
  })

  it("starts a trial without a card, cancelled at its end when no card was added", async () => {
    const { calls, fetcher } = fakeFetch(() =>
      json({ id: "cs_test_4", url: "https://checkout.stripe.com/c/pay/cs_test_4" })
    )
    await billing({ fetch: fetcher }).createCheckout({
      planId: "pro",
      successUrl: "https://app.example.com/ok",
      cancelUrl: "https://app.example.com/no",
      trialDays: 14,
      trialWithoutPaymentMethod: true,
    })
    const form = new URLSearchParams(String(calls[0].init.body))
    expect(form.get("subscription_data[trial_period_days]")).toBe("14")
    expect(form.get("payment_method_collection")).toBe("if_required")
    expect(form.get("subscription_data[trial_settings][end_behavior][missing_payment_method]"))
      .toBe("cancel")
  })

  it("asks for a card before a trial unless told otherwise", async () => {
    const { calls, fetcher } = fakeFetch(() =>
      json({ id: "cs_test_5", url: "https://checkout.stripe.com/c/pay/cs_test_5" })
    )
    await billing({ fetch: fetcher }).createCheckout({
      planId: "pro",
      successUrl: "https://app.example.com/ok",
      cancelUrl: "https://app.example.com/no",
      trialDays: 14,
      trialWithoutPaymentMethod: false,
    })
    const form = new URLSearchParams(String(calls[0].init.body))
    expect(form.has("payment_method_collection")).toBe(false)
    expect(form.has("subscription_data[trial_settings][end_behavior][missing_payment_method]"))
      .toBe(false)
  })

  it("shows the promotion code field only when asked", async () => {
    const { calls, fetcher } = fakeFetch(() =>
      json({ id: "cs_test_6", url: "https://checkout.stripe.com/c/pay/cs_test_6" })
    )
    const provider = billing({ fetch: fetcher })
    const urls = {
      successUrl: "https://app.example.com/ok",
      cancelUrl: "https://app.example.com/no",
    }
    await provider.createCheckout({ planId: "pro", ...urls, allowPromotionCodes: true })
    await provider.createCheckout({ planId: "pro", ...urls, allowPromotionCodes: false })
    await provider.createCheckout({ planId: "pro", ...urls })
    const sent = calls.map((call) =>
      new URLSearchParams(String(call.init.body)).getAll("allow_promotion_codes")
    )
    expect(sent).toEqual([["true"], [], []])
  })

  it("sends the Stripe Tax fields, and customer_update only with a customer ID", async () => {
    const { calls, fetcher } = fakeFetch(() =>
      json({ id: "cs_test_7", url: "https://checkout.stripe.com/c/pay/cs_test_7" })
    )
    const provider = billing({ fetch: fetcher })
    const urls = {
      successUrl: "https://app.example.com/ok",
      cancelUrl: "https://app.example.com/no",
    }
    await provider.createCheckout({ planId: "pro", ...urls, automaticTax: true })
    await provider.createCheckout({
      planId: "pro",
      ...urls,
      customerId: "cus_1",
      automaticTax: true,
    })
    const base = [
      ["mode", "subscription"],
      ["line_items[0][price]", "price_1MowQULkdIwHu7ixraBm864M"],
      ["line_items[0][quantity]", "1"],
      ["success_url", "https://app.example.com/ok"],
      ["cancel_url", "https://app.example.com/no"],
    ]
    const tax = [
      ["automatic_tax[enabled]", "true"],
      ["billing_address_collection", "required"],
      ["tax_id_collection[enabled]", "true"],
    ]
    expect([...new URLSearchParams(String(calls[0].init.body)).entries()])
      .toEqual([...base, ...tax])
    expect([...new URLSearchParams(String(calls[1].init.body)).entries()]).toEqual([
      ...base,
      ["customer", "cus_1"],
      ...tax,
      ["customer_update[address]", "auto"],
      ["customer_update[name]", "auto"],
    ])
  })

  it("sends the same form body as before when automatic tax is off or left out", async () => {
    const { calls, fetcher } = fakeFetch(() =>
      json({ id: "cs_test_8", url: "https://checkout.stripe.com/c/pay/cs_test_8" })
    )
    const provider = billing({ fetch: fetcher })
    const request = {
      planId: "pro",
      successUrl: "https://app.example.com/ok",
      cancelUrl: "https://app.example.com/no",
      customerId: "cus_1",
    }
    await provider.createCheckout(request)
    await provider.createCheckout({ ...request, automaticTax: false })
    expect(calls[1].init.body).toBe(calls[0].init.body)
    const form = new URLSearchParams(String(calls[1].init.body))
    const taxKeys = [
      "automatic_tax[enabled]",
      "billing_address_collection",
      "tax_id_collection[enabled]",
      "customer_update[address]",
      "customer_update[name]",
    ]
    expect(taxKeys.filter((key) => form.has(key))).toEqual([])
  })

  it("sends a new customer's e-mail as customer_email", async () => {
    const { calls, fetcher } = fakeFetch(() =>
      json({ id: "cs_test_3", url: "https://checkout.stripe.com/c/pay/cs_test_3" })
    )
    await billing({ fetch: fetcher }).createCheckout({
      planId: "pro",
      successUrl: "https://app.example.com/ok",
      cancelUrl: "https://app.example.com/no",
      customerEmail: "jenny@example.com",
    })
    expect(new URLSearchParams(String(calls[0].init.body)).get("customer_email"))
      .toBe("jenny@example.com")
  })

  it("refuses an unknown plan without calling Stripe", async () => {
    const { calls, fetcher } = fakeFetch(() => json({}))
    const result = await billing({ fetch: fetcher }).createCheckout({
      planId: "enterprise",
      successUrl: "https://app.example.com/ok",
      cancelUrl: "https://app.example.com/no",
    })
    expect(result.ok === false && result.error.code).toBe("unknown_plan")
    expect(calls.length).toBe(0)
  })

  it("refuses a relative URL, a zero quantity, a card-free trial without days, or a customer ID with an e-mail, without calling Stripe", async () => {
    const { calls, fetcher } = fakeFetch(() => json({}))
    const provider = billing({ fetch: fetcher })
    const urls = {
      successUrl: "https://app.example.com/ok",
      cancelUrl: "https://app.example.com/no",
    }
    const requests = [
      { planId: "pro", ...urls, successUrl: "/billing/done" },
      { planId: "pro", ...urls, quantity: 0 },
      { planId: "pro", ...urls, trialDays: 1.5 },
      { planId: "pro", ...urls, trialWithoutPaymentMethod: true },
      { planId: "pro", ...urls, allowPromotionCodes: "yes" as unknown as boolean },
      { planId: "pro", ...urls, automaticTax: "yes" as unknown as boolean },
      { planId: "pro", ...urls, customerId: "cus_1", customerEmail: "jenny@example.com" },
    ]
    for (const request of requests) {
      const result = await provider.createCheckout(request)
      expect({ request, code: result.ok === false && result.error.code })
        .toEqual({ request, code: "invalid_request" })
    }
    expect(calls.length).toBe(0)
  })

  it("treats every optional key set to undefined as absent", async () => {
    const { calls, fetcher } = fakeFetch(() =>
      json({ id: "cs_test_1", url: "https://checkout.stripe.com/c/pay/cs_test_1" })
    )
    const provider = billing({ fetch: fetcher })
    const urls = {
      successUrl: "https://app.example.com/ok",
      cancelUrl: "https://app.example.com/no",
    }
    const absent = {
      period: undefined,
      customerId: undefined,
      customerEmail: undefined,
      reference: undefined,
      quantity: undefined,
      trialDays: undefined,
      trialWithoutPaymentMethod: undefined,
      allowPromotionCodes: undefined,
      automaticTax: undefined,
      idempotencyKey: undefined,
    }
    await provider.createCheckout({ planId: "pro", ...urls })
    const result = await provider.createCheckout({ planId: "pro", ...urls, ...absent })
    expect(result.ok).toBe(true)
    expect(calls.length).toBe(2)
    expect(calls[1].init.body).toBe(calls[0].init.body)
    expect(calls[1].init.headers).toEqual(calls[0].init.headers)

    await provider.createCheckout({
      planId: "pro",
      ...urls,
      customerId: undefined,
      customerEmail: "a@example.com",
    })
    expect(new URLSearchParams(String(calls[2].init.body)).get("customer_email"))
      .toBe("a@example.com")
    expect(new URLSearchParams(String(calls[2].init.body)).has("customer")).toBe(false)
  })

  it("still refuses an empty or null customer ID, without calling Stripe", async () => {
    const { calls, fetcher } = fakeFetch(() => json({}))
    const provider = billing({ fetch: fetcher })
    const urls = {
      successUrl: "https://app.example.com/ok",
      cancelUrl: "https://app.example.com/no",
    }
    for (const customerId of ["", null as unknown as string]) {
      const result = await provider.createCheckout({ planId: "pro", ...urls, customerId })
      expect({ customerId, code: result.ok === false && result.error.code })
        .toEqual({ customerId, code: "invalid_request" })
    }
    expect(calls.length).toBe(0)
  })

  it("reports Stripe's error message and status, with the secret key cut out", async () => {
    const { fetcher } = fakeFetch(() =>
      json({
        error: {
          type: "invalid_request_error",
          message: `Invalid API Key provided: ${SECRET_KEY}`,
        },
      }, 401)
    )
    const result = await billing({ fetch: fetcher }).createCheckout({
      planId: "pro",
      successUrl: "https://app.example.com/ok",
      cancelUrl: "https://app.example.com/no",
    })
    expect(result).toEqual({
      ok: false,
      error: {
        code: "provider_error",
        message: "Stripe answered 401: Invalid API Key provided: <REDACTED:STRIPE_KEY>",
        status: 401,
      },
    })
  })

  it("reports a failed connection and a timeout as network errors", async () => {
    const request = {
      planId: "pro",
      successUrl: "https://app.example.com/ok",
      cancelUrl: "https://app.example.com/no",
    }
    const refused = await billing({
      fetch: (() => Promise.reject(new TypeError("connection refused"))) as typeof fetch,
    }).createCheckout(request)
    expect(refused).toEqual({
      ok: false,
      error: {
        code: "network_error",
        message: "request to Stripe failed: connection refused",
        status: null,
      },
    })
    const timedOut = await billing({
      requestTimeoutMs: 1234,
      fetch: (() => Promise.reject(new DOMException("timed out", "TimeoutError"))) as typeof fetch,
    }).createCheckout(request)
    expect(timedOut.ok === false && timedOut.error.message)
      .toBe("Stripe did not answer within 1234 ms")
  })

  it("aborts a Stripe call that never answers once the request timeout passes", async () => {
    // Settles only when the signal it was given aborts: without one it fails at once.
    const hung =
      ((_input: string | URL | Request, init?: RequestInit) =>
        new Promise<Response>((_, reject) => {
          const signal = init?.signal
          if (!signal) return reject(new TypeError("no abort signal"))
          signal.addEventListener("abort", () => reject(signal.reason), { once: true })
        })) as typeof fetch
    const result = await billing({ requestTimeoutMs: 20, fetch: hung }).createCheckout({
      planId: "pro",
      successUrl: "https://app.example.com/ok",
      cancelUrl: "https://app.example.com/no",
    })
    expect(result).toEqual({
      ok: false,
      error: { code: "network_error", message: "Stripe did not answer within 20 ms", status: null },
    })
  })

  it("reads no answer over 256 KiB, reporting it as malformed with the byte limit", async () => {
    const { fetcher } = fakeFetch(() =>
      json({ id: "cs_big", url: "https://checkout.stripe.com/c/big", pad: "x".repeat(300 * 1024) })
    )
    const result = await billing({ fetch: fetcher }).createCheckout({
      planId: "pro",
      successUrl: "https://app.example.com/ok",
      cancelUrl: "https://app.example.com/no",
    })
    expect(result).toEqual({
      ok: false,
      error: {
        code: "malformed_response",
        message: "Stripe's answer exceeded 262144 bytes",
        status: 200,
      },
    })
  })

  it("keeps provider_error and status when a non-2xx answer exceeds 256 KiB", async () => {
    const { fetcher } = fakeFetch(() => json({ error: { pad: "x".repeat(300 * 1024) } }, 500))
    const result = await billing({ fetch: fetcher }).createCheckout({
      planId: "pro",
      successUrl: "https://app.example.com/ok",
      cancelUrl: "https://app.example.com/no",
    })
    expect(result).toEqual({
      ok: false,
      error: { code: "provider_error", message: "Stripe answered 500", status: 500 },
    })
  })

  it("reports a 2xx answer without a session URL as malformed", async () => {
    const { fetcher } = fakeFetch(() => json({ id: "cs_test_4", url: null }))
    const result = await billing({ fetch: fetcher }).createCheckout({
      planId: "pro",
      successUrl: "https://app.example.com/ok",
      cancelUrl: "https://app.example.com/no",
    })
    expect(result.ok === false && result.error.code).toBe("malformed_response")
  })

  it("reports a session URL that is not https as malformed, so no customer is sent to it", async () => {
    const { fetcher } = fakeFetch(() => json({ id: "cs_test_5", url: "http://checkout.example/x" }))
    const result = await billing({ fetch: fetcher }).createCheckout({
      planId: "pro",
      successUrl: "https://app.example.com/ok",
      cancelUrl: "https://app.example.com/no",
    })
    expect(result.ok === false && result.error.code).toBe("malformed_response")
  })
})

describe("updateQuantity", () => {
  /** Stripe's recorded subscription object, its plan's item `si_Na6dzxczY5fwHx` billing one seat. */
  const recorded = async (quantity = 1) => {
    const event = JSON.parse(
      new TextDecoder().decode(await fixture("customer.subscription.created")),
    )
    const object = event.data.object
    object.items.data[0].quantity = quantity
    return object
  }
  /** A `fetch` that answers each call with the next response, and records every call. */
  const scriptedFetch = (responses: Response[]) => {
    let next = 0
    return fakeFetch(() => responses[next++] ?? json({ error: { message: "unexpected" } }, 500))
  }

  it("reads which item bills the plan, then posts its new quantity, and answers the subscription", async () => {
    const { calls, fetcher } = scriptedFetch([json(await recorded(1)), json(await recorded(4))])
    const result = await billing({ fetch: fetcher }).updateQuantity({
      subscriptionId: "sub_1MowQVLkdIwHu7ixeRlqHVzs",
      quantity: 4,
      idempotencyKey: "seats-group-1-4",
    })
    expect(result.ok && result.value).toMatchObject({
      id: "sub_1MowQVLkdIwHu7ixeRlqHVzs",
      planId: "pro",
      quantity: 4,
    })
    expect(calls.map((call) => [call.init.method, call.url])).toEqual([
      ["GET", "https://api.stripe.com/v1/subscriptions/sub_1MowQVLkdIwHu7ixeRlqHVzs"],
      ["POST", "https://api.stripe.com/v1/subscriptions/sub_1MowQVLkdIwHu7ixeRlqHVzs"],
    ])
    expect(calls[0].init.body).toBe(undefined)
    expect(calls[0].init.headers).toEqual({
      Authorization: `Bearer ${SECRET_KEY}`,
      "Stripe-Version": STRIPE_API_VERSION,
    })
    expect(calls[1].init.body).toBe(
      "items%5B0%5D%5Bid%5D=si_Na6dzxczY5fwHx&items%5B0%5D%5Bquantity%5D=4" +
        "&proration_behavior=create_prorations",
    )
    expect(calls[1].init.headers).toEqual({
      Authorization: `Bearer ${SECRET_KEY}`,
      "Content-Type": "application/x-www-form-urlencoded",
      "Stripe-Version": STRIPE_API_VERSION,
      "Idempotency-Key": "seats-group-1-4",
    })
  })

  it("treats an idempotency key set to undefined as absent", async () => {
    const { calls, fetcher } = scriptedFetch([json(await recorded(1)), json(await recorded(4))])
    const result = await billing({ fetch: fetcher }).updateQuantity({
      subscriptionId: "sub_1MowQVLkdIwHu7ixeRlqHVzs",
      quantity: 4,
      idempotencyKey: undefined,
    })
    expect(result.ok).toBe(true)
    expect(calls.length).toBe(2)
    expect(calls[1].init.headers).not.toHaveProperty("Idempotency-Key")
  })

  it("refuses a zero quantity or an ID that is not a subscription's, without calling Stripe", async () => {
    const { calls, fetcher } = fakeFetch(() => json({}))
    const provider = billing({ fetch: fetcher })
    for (
      const request of [
        { subscriptionId: "sub_1", quantity: 0 },
        { subscriptionId: "sub_1", quantity: 1.5 },
        { subscriptionId: "../customers/cus_1", quantity: 2 },
        { subscriptionId: "", quantity: 2 },
      ]
    ) {
      const result = await provider.updateQuantity(request)
      expect(!result.ok && result.error.code).toBe("invalid_request")
    }
    expect(calls.length).toBe(0)
  })

  /** The recorded subscription with an unconfigured add-on item put before its plan's item. */
  const withAddOnFirst = async (planPriceId = "price_1MowQULkdIwHu7ixraBm864M") => {
    const object = await recorded(3)
    const plan = object.items.data[0]
    plan.price.id = planPriceId
    const addOn = { ...plan, id: "si_addon", price: { ...plan.price, id: "price_addon" } }
    addOn.quantity = 7
    object.items.data = [addOn, plan]
    return object
  }

  it("posts the quantity of the item that bills the plan, even when another item comes first", async () => {
    const { calls, fetcher } = scriptedFetch([
      json(await withAddOnFirst()),
      json(await withAddOnFirst()),
    ])
    const result = await billing({ fetch: fetcher }).updateQuantity({
      subscriptionId: "sub_1MowQVLkdIwHu7ixeRlqHVzs",
      quantity: 3,
    })
    expect(new URLSearchParams(String(calls[1].init.body)).get("items[0][id]"))
      .toBe("si_Na6dzxczY5fwHx")
    expect(result.ok && result.value).toMatchObject({ planId: "pro", quantity: 3 })
  })

  it("refuses a subscription that bills two configured plans, and posts nothing", async () => {
    const object = await withAddOnFirst()
    object.items.data[0].price.id = "price_team_0000"
    const { calls, fetcher } = scriptedFetch([json(object)])
    const result = await billing({ fetch: fetcher }).updateQuantity({
      subscriptionId: "sub_1MowQVLkdIwHu7ixeRlqHVzs",
      quantity: 2,
    })
    expect(!result.ok && result.error.code).toBe("invalid_request")
    expect(calls.length).toBe(1)
  })

  it("reports a plan item without an ID as malformed, and posts nothing", async () => {
    const object = await recorded()
    delete object.items.data[0].id
    const { calls, fetcher } = scriptedFetch([json(object)])
    const result = await billing({ fetch: fetcher }).updateQuantity({
      subscriptionId: "sub_1MowQVLkdIwHu7ixeRlqHVzs",
      quantity: 2,
    })
    expect(!result.ok && result.error.code).toBe("malformed_response")
    expect(calls.length).toBe(1)
  })

  it("changes nothing on a subscription that bills no configured plan", async () => {
    const other = await recorded()
    other.items.data[0].price.id = "price_unmapped"
    const { calls, fetcher } = scriptedFetch([json(other)])
    const result = await billing({ fetch: fetcher }).updateQuantity({
      subscriptionId: "sub_1MowQVLkdIwHu7ixeRlqHVzs",
      quantity: 2,
    })
    expect(!result.ok && result.error.code).toBe("unknown_plan")
    expect(calls.length).toBe(1)
  })

  it("reports Stripe's error on the read and posts nothing", async () => {
    const { calls, fetcher } = scriptedFetch([
      json({ error: { message: "No such subscription: 'sub_gone'" } }, 404),
    ])
    const result = await billing({ fetch: fetcher }).updateQuantity({
      subscriptionId: "sub_gone",
      quantity: 2,
    })
    expect(result).toEqual({
      ok: false,
      error: {
        code: "provider_error",
        message: "Stripe answered 404: No such subscription: 'sub_gone'",
        status: 404,
      },
    })
    expect(calls.length).toBe(1)
  })

  it("reports a failed post as the provider's error, so the caller retries it", async () => {
    const { fetcher } = scriptedFetch([
      json(await recorded()),
      json({ error: { message: "Try again later" } }, 503),
    ])
    const result = await billing({ fetch: fetcher }).updateQuantity({
      subscriptionId: "sub_1MowQVLkdIwHu7ixeRlqHVzs",
      quantity: 2,
    })
    expect(!result.ok && result.error).toEqual({
      code: "provider_error",
      message: "Stripe answered 503: Try again later",
      status: 503,
    })
  })
})

describe("createPortalSession", () => {
  it("posts the customer and return URL to Stripe's Billing Portal Sessions endpoint", async () => {
    const { calls, fetcher } = fakeFetch(() =>
      json({ id: "bps_1", url: "https://billing.stripe.com/p/session/test_1" })
    )
    const result = await billing({ fetch: fetcher }).createPortalSession({
      customerId: "cus_Na6dX7aXxi11N4",
      returnUrl: "https://app.example.com/account",
    })
    expect(result).toEqual({
      ok: true,
      value: { id: "bps_1", url: "https://billing.stripe.com/p/session/test_1" },
    })
    expect(calls[0].url).toBe("https://api.stripe.com/v1/billing_portal/sessions")
    expect(calls[0].init.body).toBe(
      "customer=cus_Na6dX7aXxi11N4&return_url=https%3A%2F%2Fapp.example.com%2Faccount",
    )
    expect((calls[0].init.headers as Record<string, string>)["Stripe-Version"])
      .toBe(STRIPE_API_VERSION)
  })

  it("refuses a missing customer without calling Stripe", async () => {
    const { calls, fetcher } = fakeFetch(() => json({}))
    const result = await billing({ fetch: fetcher }).createPortalSession({
      customerId: "",
      returnUrl: "https://app.example.com/account",
    })
    expect(result.ok === false && result.error.code).toBe("invalid_request")
    expect(calls.length).toBe(0)
  })
})

describe("parseEvent: Stripe's recorded payloads", () => {
  const subscription = {
    id: "sub_1MowQVLkdIwHu7ixeRlqHVzs",
    customerId: "cus_Na6dX7aXxi11N4",
    planId: "pro",
    priceId: "price_1MowQULkdIwHu7ixraBm864M",
    currentPeriodEnd: new Date(1682288167 * 1000),
    cancelAt: null,
    trialEnd: null,
    quantity: 1,
    reference: "acct_42",
  }

  it("maps customer.subscription.created to SubscriptionCreated", async () => {
    const { body, headers } = await signedFixture("customer.subscription.created")
    expect(parsedEvent(await billing().parseEvent(body, headers))).toEqual({
      id: "evt_1MowQXLkdIwHu7ixsub0001",
      type: BillingEventType.SubscriptionCreated,
      occurredAt: new Date(1679609768 * 1000),
      subscription: {
        ...subscription,
        status: SubscriptionStatus.Active,
        cancelAtPeriodEnd: false,
      },
    })
  })

  it("maps customer.subscription.updated to SubscriptionUpdated", async () => {
    const { body, headers } = await signedFixture("customer.subscription.updated")
    expect(parsedEvent(await billing().parseEvent(body, headers))).toEqual({
      id: "evt_1MowQXLkdIwHu7ixsub0002",
      type: BillingEventType.SubscriptionUpdated,
      occurredAt: new Date(1682288200 * 1000),
      subscription: {
        ...subscription,
        status: SubscriptionStatus.PastDue,
        cancelAtPeriodEnd: true,
      },
    })
  })

  it("maps customer.subscription.deleted to SubscriptionCanceled", async () => {
    const { body, headers } = await signedFixture("customer.subscription.deleted")
    expect(parsedEvent(await billing().parseEvent(body, headers))).toEqual({
      id: "evt_1MowQXLkdIwHu7ixsub0003",
      type: BillingEventType.SubscriptionCanceled,
      occurredAt: new Date(1682288300 * 1000),
      subscription: {
        ...subscription,
        status: SubscriptionStatus.Canceled,
        cancelAtPeriodEnd: false,
      },
    })
  })

  it("maps invoice.paid to PaymentSucceeded with the paid amount", async () => {
    const { body, headers } = await signedFixture("invoice.paid")
    expect(parsedEvent(await billing().parseEvent(body, headers))).toEqual({
      id: "evt_1MtHbFLkdIwHu7ixinv00001",
      type: BillingEventType.PaymentSucceeded,
      occurredAt: new Date(1680644470 * 1000),
      payment: {
        invoiceId: "in_1MtHbELkdIwHu7ixl4OzzPMv",
        customerId: "cus_Na6dX7aXxi11N4",
        subscriptionId: "sub_1MowQVLkdIwHu7ixeRlqHVzs",
        amount: 1000,
        currency: "USD",
        decimals: 2,
      },
    })
  })

  it("maps invoice.payment_failed to PaymentFailed with the amount still due", async () => {
    const { body, headers } = await signedFixture("invoice.payment_failed")
    expect(parsedEvent(await billing().parseEvent(body, headers))).toEqual({
      id: "evt_1MtHbFLkdIwHu7ixinv00002",
      type: BillingEventType.PaymentFailed,
      occurredAt: new Date(1680644470 * 1000),
      payment: {
        invoiceId: "in_1MtHbELkdIwHu7ixl4OzzPMv",
        customerId: "cus_Na6dX7aXxi11N4",
        subscriptionId: "sub_1MowQVLkdIwHu7ixeRlqHVzs",
        amount: 1000,
        currency: "USD",
        decimals: 2,
      },
    })
  })

  it("returns no event for a verified type it does not handle", async () => {
    const { body, headers } = await signedFixture("setup_intent.created")
    expect(await billing().parseEvent(body, headers)).toEqual({ ok: true, event: null })
  })

  it("returns no event for a type named like an Object.prototype member", async () => {
    for (const eventType of ["constructor", "toString", "hasOwnProperty"]) {
      const event = JSON.parse(new TextDecoder().decode(await fixture("invoice.paid")))
      event.type = eventType
      const body = new TextEncoder().encode(JSON.stringify(event))
      const headers = { "Stripe-Signature": await stripeSignature(body) }
      expect({ eventType, result: await billing().parseEvent(body, headers) })
        .toEqual({ eventType, result: { ok: true, event: null } })
    }
  })
})

describe("parseEvent: mapping edge cases", () => {
  const parseEdited = async (name: string, edit: (object: Record<string, unknown>) => void) => {
    const body = await editedFixture(name, edit)
    return await billing().parseEvent(body, { "Stripe-Signature": await stripeSignature(body) })
  }

  it("maps every Stripe subscription status to one status", async () => {
    const expected: Record<string, SubscriptionStatus> = {
      trialing: SubscriptionStatus.Trialing,
      active: SubscriptionStatus.Active,
      past_due: SubscriptionStatus.PastDue,
      unpaid: SubscriptionStatus.PastDue,
      canceled: SubscriptionStatus.Canceled,
      incomplete_expired: SubscriptionStatus.Canceled,
      incomplete: SubscriptionStatus.Incomplete,
      paused: SubscriptionStatus.Paused,
    }
    for (const [stripeStatus, status] of Object.entries(expected)) {
      const event = parsedEvent(
        await parseEdited("customer.subscription.updated", (object) => {
          object.status = stripeStatus
        }),
      )
      expect({
        stripeStatus,
        status: event && "subscription" in event && event.subscription.status,
      })
        .toEqual({ stripeStatus, status })
    }
  })

  it("refuses a subscription status it does not know rather than guessing", async () => {
    for (const status of ["frozen", "toString", "constructor", "__proto__"]) {
      const result = await parseEdited("customer.subscription.updated", (object) => {
        object.status = status
      })
      expect(result).toEqual({
        ok: false,
        reason: "malformed_payload",
        message: `customer.subscription.updated: unknown subscription status "${status}"`,
      })
    }
  })

  it("reports a price in no plan as planId null, keeping the price ID", async () => {
    const event = parsedEvent(
      await parseEdited("customer.subscription.created", (object) => {
        const items = object.items as { data: { price: { id: string } }[] }
        items.data[0].price.id = "price_unmapped"
      }),
    )
    expect(event && "subscription" in event && event.subscription).toMatchObject({
      planId: null,
      priceId: "price_unmapped",
    })
  })

  it("reports an end scheduled on a custom date as cancelAt, not as renewing", async () => {
    const event = parsedEvent(
      await parseEdited("customer.subscription.updated", (object) => {
        object.cancel_at = 1_801_000_000
        object.cancel_at_period_end = false
      }),
    )
    expect(event && "subscription" in event && event.subscription).toMatchObject({
      cancelAt: new Date(1_801_000_000_000),
      cancelAtPeriodEnd: false,
    })
  })

  it("reports the period end of the item that bills the plan, even when another item comes first", async () => {
    const event = parsedEvent(
      await parseEdited("customer.subscription.created", (object) => {
        const items = object.items as { data: Record<string, unknown>[] }
        const plan = { ...items.data[0], current_period_end: 1_801_000_000 }
        const addOn = {
          ...plan,
          id: "si_addon",
          price: { id: "price_addon" },
          current_period_end: 1_900_000_000,
        }
        items.data = [addOn, plan]
      }),
    )
    expect(event && "subscription" in event && event.subscription.currentPeriodEnd)
      .toEqual(new Date(1_801_000_000_000))
  })

  it("reports a metered item, which has no quantity, as quantity null", async () => {
    const event = parsedEvent(
      await parseEdited("customer.subscription.created", (object) => {
        const items = object.items as { data: { quantity?: number }[] }
        delete items.data[0].quantity
      }),
    )
    expect(event && "subscription" in event && event.subscription.quantity).toBe(null)
  })

  it("reports the quantity of the item that bills the plan, even when another item comes first", async () => {
    const event = parsedEvent(
      await parseEdited("customer.subscription.created", (object) => {
        const items = object.items as { data: Record<string, unknown>[] }
        const plan = { ...items.data[0], quantity: 3 }
        const addOn = { ...plan, id: "si_addon", price: { id: "price_addon" }, quantity: 7 }
        items.data = [addOn, plan]
      }),
    )
    expect(event && "subscription" in event && event.subscription).toMatchObject({
      planId: "pro",
      quantity: 3,
    })
  })

  it("reports a quantity that is not a whole number as malformed", async () => {
    for (const quantity of [1.5, "2"]) {
      const result = await parseEdited("customer.subscription.created", (object) => {
        const items = object.items as { data: Record<string, unknown>[] }
        items.data[0].quantity = quantity
      })
      expect({ quantity, ok: result.ok, reason: !result.ok && result.reason })
        .toEqual({ quantity, ok: false, reason: "malformed_payload" })
    }
  })

  it("reports a subscription without a reference as reference null", async () => {
    const event = parsedEvent(
      await parseEdited("customer.subscription.created", (object) => {
        object.metadata = {}
      }),
    )
    expect(event && "subscription" in event && event.subscription.reference).toBe(null)
  })

  const paymentIn = async (currency: string, amount: number) => {
    const event = parsedEvent(
      await parseEdited("invoice.paid", (object) => {
        object.currency = currency
        object.amount_paid = amount
      }),
    )
    return event && "payment" in event ? event.payment : null
  }

  it("reports RSD with the two decimals Stripe writes, so formatMoney shows the real amount", async () => {
    const payment = await paymentIn("rsd", 12345)
    expect(payment).toMatchObject({ amount: 12345, currency: "RSD", decimals: 2 })
    const { amount, currency, decimals } = payment!
    expect(formatMoney(amount, currency, "en", { decimals })).toBe("RSD\u00a0123.45")
  })

  it("reports ISK and UGX with two decimals, as Stripe writes them although ISO gives none", async () => {
    expect(await paymentIn("isk", 50000)).toMatchObject({ amount: 50000, decimals: 2 })
    expect(await paymentIn("ugx", 50000)).toMatchObject({ amount: 50000, decimals: 2 })
  })

  it("reports a zero-decimal, a two-decimal and a three-decimal currency with Stripe's decimals", async () => {
    expect(await paymentIn("jpy", 500)).toMatchObject({ amount: 500, currency: "JPY", decimals: 0 })
    expect(await paymentIn("eur", 1999)).toMatchObject({
      amount: 1999,
      currency: "EUR",
      decimals: 2,
    })
    expect(await paymentIn("kwd", 12340)).toMatchObject({ amount: 12340, decimals: 3 })
  })

  it("reports a one-off invoice with no subscription parent as subscriptionId null", async () => {
    const event = parsedEvent(
      await parseEdited("invoice.paid", (object) => {
        object.parent = null
      }),
    )
    expect(event && "payment" in event && event.payment.subscriptionId).toBe(null)
  })

  it("refuses an event whose object lacks a field it maps", async () => {
    const result = await parseEdited("invoice.paid", (object) => {
      delete object.amount_paid
    })
    expect(result.ok === false && result.reason).toBe("malformed_payload")
  })

  it("accepts a subscription or payment event on a newer monthly version of the same release", async () => {
    // Stripe makes no breaking change inside a major release, and the dashboard creates an
    // endpoint on the latest version: refusing it would lose every event.
    for (const name of ["customer.subscription.updated", "invoice.paid"]) {
      const event = JSON.parse(new TextDecoder().decode(await fixture(name)))
      event.api_version = "2026-11-18.endive"
      const body = new TextEncoder().encode(JSON.stringify(event))
      const result = await billing().parseEvent(body, {
        "Stripe-Signature": await stripeSignature(body),
      })
      const recorded = await signedFixture(name)
      const expected = await billing().parseEvent(recorded.body, recorded.headers)
      expect({ name, result }).toEqual({ name, result: expected })
      expect({ name, ok: result.ok && result.event !== null }).toEqual({ name, ok: true })
    }
  })

  it("refuses a subscription or payment event from an endpoint on another major release or none", async () => {
    // An older release puts the period end and the subscription link elsewhere, so the event
    // would pass with both silently null: a renewal recorded as a one-off payment.
    for (const name of ["customer.subscription.updated", "invoice.paid"]) {
      for (const version of ["2024-06-20", "2025-03-31.basil", null, undefined]) {
        const event = JSON.parse(new TextDecoder().decode(await fixture(name)))
        if (version === undefined) delete event.api_version
        else event.api_version = version
        const body = new TextEncoder().encode(JSON.stringify(event))
        const result = await billing().parseEvent(body, {
          "Stripe-Signature": await stripeSignature(body),
        })
        expect({ name, version, result }).toEqual({
          name,
          version,
          result: {
            ok: false,
            reason: "unsupported_api_version",
            message: `${name}: API version ${
              JSON.stringify(version ?? null)
            }, expected a ".endive" version: put the webhook endpoint on that release`,
          },
        })
      }
    }
  })
})

describe("parseEvent: signature", () => {
  it("rejects a tampered body", async () => {
    const { body, headers } = await signedFixture("invoice.paid")
    const tampered = new TextEncoder().encode(
      new TextDecoder().decode(body).replace(`"amount_paid": 1000`, `"amount_paid": 1`),
    )
    expect(tampered.length).not.toBe(body.length)
    const result = await billing().parseEvent(tampered, headers)
    expect(result.ok === false && result.reason).toBe("signature_mismatch")
  })

  it("rejects an expired delivery, older than five minutes", async () => {
    const body = await fixture("invoice.paid")
    const headers = { "Stripe-Signature": await stripeSignature(body, NOW_SECONDS - 301) }
    const result = await billing().parseEvent(body, headers)
    expect(result.ok === false && result.reason).toBe("stale_timestamp")
  })

  it("rejects a replayed delivery once the window has passed", async () => {
    const { body, headers } = await signedFixture("invoice.paid")
    const later = billing({ clock: () => (NOW_SECONDS + 3600) * 1000 })
    const result = await later.parseEvent(body, headers)
    expect(result.ok === false && result.reason).toBe("stale_timestamp")
  })

  it("accepts a delivery inside a webhook window the caller widened", async () => {
    const body = await fixture("invoice.paid")
    const headers = { "Stripe-Signature": await stripeSignature(body, NOW_SECONDS - 600) }
    const result = await billing({ toleranceSeconds: 900 }).parseEvent(body, headers)
    expect(result.ok && result.event?.type).toBe(BillingEventType.PaymentSucceeded)
  })

  it("rejects a delivery signed with another endpoint's secret, or with no signature", async () => {
    const body = await fixture("invoice.paid")
    const other = { "Stripe-Signature": await stripeSignature(body, NOW_SECONDS, "whsec_other") }
    const wrong = await billing().parseEvent(body, other)
    expect(wrong.ok === false && wrong.reason).toBe("signature_mismatch")
    const missing = await billing().parseEvent(body, {})
    expect(missing.ok === false && missing.reason).toBe("missing_signature")
  })

  it("checks the signature before reading the body", async () => {
    // Not JSON at all: with a bad signature the answer is the signature's, so
    // the body was never parsed; with a good one it is the payload's.
    const garbage = new TextEncoder().encode("not json")
    const unsigned = await billing().parseEvent(garbage, {
      "Stripe-Signature": `t=${NOW_SECONDS},v1=${"0".repeat(64)}`,
    })
    expect(unsigned.ok === false && unsigned.reason).toBe("signature_mismatch")
    const signed = await billing().parseEvent(garbage, {
      "Stripe-Signature": await stripeSignature(garbage),
    })
    expect(signed).toEqual({
      ok: false,
      reason: "malformed_payload",
      message: "event body is not JSON",
    })
  })
})

/** Stripe's recorded subscription object, edited by `edit`. */
const recordedSubscription = async (edit: (object: Record<string, unknown>) => void = () => {}) => {
  const event = JSON.parse(new TextDecoder().decode(await fixture("customer.subscription.created")))
  edit(event.data.object)
  return event.data.object
}

/** A recorded Stripe API object from `fixtures/stripe/<name>.json`, edited by `edit`. */
const recorded = async (
  name: string,
  edit: (object: Record<string, unknown>) => void = () => {},
): Promise<Record<string, unknown>> => {
  const object = JSON.parse(new TextDecoder().decode(await fixture(name)))
  edit(object)
  return object
}

/** Stripe's recorded card charge of 27 EUR, undisputed and unrefunded, edited by `edit`. */
const cardCharge = (edit?: (object: Record<string, unknown>) => void) =>
  recorded("charge.card", edit)

/** A `fetch` that answers each call with the next response, and records every call. */
const scripted = (responses: Response[]) => {
  let next = 0
  return fakeFetch(() => responses[next++] ?? json({ error: { message: "unexpected" } }, 500))
}

const SUBSCRIPTION_ID = "sub_1MowQVLkdIwHu7ixeRlqHVzs"
const READ_HEADERS = { Authorization: `Bearer ${SECRET_KEY}`, "Stripe-Version": STRIPE_API_VERSION }
const writeHeaders = (idempotencyKey: string) => ({
  Authorization: `Bearer ${SECRET_KEY}`,
  "Content-Type": "application/x-www-form-urlencoded",
  "Stripe-Version": STRIPE_API_VERSION,
  "Idempotency-Key": idempotencyKey,
})

/** A paid invoice in the shape of Stripe's invoice list with `expand[]=data.payments`. */
const paidInvoice = (
  id: string,
  amount: number,
  payment: Record<string, string>,
  paidAt = 1_799_000_000,
) => ({
  id,
  object: "invoice",
  amount_paid: amount,
  currency: "eur",
  status: "paid",
  status_transitions: { paid_at: paidAt },
  payments: {
    object: "list",
    data: amount === 0 ? [] : [{
      id: `inpay_${id}`,
      object: "invoice_payment",
      amount_paid: amount,
      currency: "eur",
      is_default: true,
      status: "paid",
      payment,
    }],
  },
})

describe("readSubscription", () => {
  it("reads the subscription with a plain GET and answers what parseEvent gives for it", async () => {
    const { calls, fetcher } = scripted([json(await recordedSubscription())])
    const result = await billing({ fetch: fetcher }).readSubscription({
      subscriptionId: SUBSCRIPTION_ID,
    })
    const { body, headers } = await signedFixture("customer.subscription.created")
    const event = parsedEvent(await billing().parseEvent(body, headers))
    if (event?.type !== BillingEventType.SubscriptionCreated) throw new Error("expected an event")
    expect(result).toEqual({ ok: true, value: event.subscription })
    expect(calls.map((call) => [call.init.method, call.url])).toEqual([[
      "GET",
      `https://api.stripe.com/v1/subscriptions/${SUBSCRIPTION_ID}`,
    ]])
    expect(calls[0].init.body).toBe(undefined)
    expect(calls[0].init.headers).toEqual(READ_HEADERS)
  })

  it("refuses an ID that could leave the URL path, or none, without calling Stripe", async () => {
    const { calls, fetcher } = fakeFetch(() => json({}))
    const provider = billing({ fetch: fetcher })
    for (const subscriptionId of ["sub_1/cancel", "sub_1?expand[]=customer", "..", ""]) {
      const result = await provider.readSubscription({ subscriptionId })
      expect(!result.ok && result.error.code).toBe("invalid_request")
    }
    expect(calls.length).toBe(0)
  })

  it("reports Stripe's 404 for an unknown subscription as a provider error", async () => {
    const { fetcher } = scripted([
      json({ error: { message: "No such subscription: 'sub_missing'" } }, 404),
    ])
    const result = await billing({ fetch: fetcher }).readSubscription({
      subscriptionId: "sub_missing",
    })
    expect(result).toEqual({
      ok: false,
      error: {
        code: "provider_error",
        message: "Stripe answered 404: No such subscription: 'sub_missing'",
        status: 404,
      },
    })
  })

  it("refuses an answer that is not a subscription as malformed", async () => {
    const { fetcher } = scripted([json({})])
    const result = await billing({ fetch: fetcher }).readSubscription({
      subscriptionId: SUBSCRIPTION_ID,
    })
    expect(!result.ok && result.error.code).toBe("malformed_response")
  })

  it("refuses a subscription with a status it does not know rather than guess", async () => {
    const { fetcher } = scripted([
      json(await recordedSubscription((object) => (object.status = "frozen"))),
    ])
    const result = await billing({ fetch: fetcher }).readSubscription({
      subscriptionId: SUBSCRIPTION_ID,
    })
    expect(!result.ok && result.error.code).toBe("malformed_response")
  })

  it("reports a failed connection as a network error", async () => {
    const result = await billing({
      fetch: (() => Promise.reject(new TypeError("connection refused"))) as typeof fetch,
    }).readSubscription({ subscriptionId: SUBSCRIPTION_ID })
    expect(result).toEqual({
      ok: false,
      error: {
        code: "network_error",
        message: "request to Stripe failed: connection refused",
        status: null,
      },
    })
  })
})

describe("readLastPayment", () => {
  const LIST_URL = "https://api.stripe.com/v1/invoices?subscription=sub_1MowQVLkdIwHu7ixeRlqHVzs" +
    "&status=paid&limit=100&expand%5B%5D=data.payments"

  it("keeps the first listed payment on a tie and reads its refund state", async () => {
    const { calls, fetcher } = scripted([
      json({
        has_more: false,
        object: "list",
        data: [
          paidInvoice("in_trial", 0, {}),
          paidInvoice("in_paid", 2700, { type: "payment_intent", payment_intent: "pi_paid" }),
          paidInvoice("in_older", 2700, { type: "payment_intent", payment_intent: "pi_older" }),
        ],
      }),
      json({ id: "pi_paid", latest_charge: await cardCharge() }),
    ])
    const result = await billing({ fetch: fetcher }).readLastPayment({
      subscriptionId: SUBSCRIPTION_ID,
    })
    expect(result).toEqual({
      ok: true,
      value: {
        id: "pi_paid",
        invoiceId: "in_paid",
        amount: 2700,
        currency: "EUR",
        decimals: 2,
        paidAt: new Date(1_799_000_000_000),
        amountRefunded: 0,
        refunded: false,
        disputed: false,
        cardFingerprint: "mToisGZ01V71BCos",
      },
    })
    expect(calls.map((call) => [call.init.method, call.url])).toEqual([
      ["GET", LIST_URL],
      ["GET", "https://api.stripe.com/v1/payment_intents/pi_paid?expand[]=latest_charge"],
    ])
    expect(calls.map((call) => call.init.headers)).toEqual([READ_HEADERS, READ_HEADERS])
  })

  it("reads an older charge-paid invoice's refund state from the charge", async () => {
    const { calls, fetcher } = scripted([
      json({
        has_more: false,
        data: [paidInvoice("in_old", 1500, { type: "charge", charge: "ch_old" })],
      }),
      json(
        await cardCharge((charge) => {
          Object.assign(charge, { id: "ch_old", amount: 1500, amount_refunded: 1500 })
          charge.refunded = true
        }),
      ),
    ])
    const result = await billing({ fetch: fetcher }).readLastPayment({
      subscriptionId: SUBSCRIPTION_ID,
    })
    expect(result.ok && result.value).toMatchObject({
      id: "ch_old",
      amount: 1500,
      amountRefunded: 1500,
      refunded: true,
    })
    expect(calls[1].url).toBe("https://api.stripe.com/v1/charges/ch_old")
  })

  it("answers null for a subscription whose paid invoices moved no money, such as a trial", async () => {
    const { calls, fetcher } = scripted([
      json({ has_more: false, data: [paidInvoice("in_trial", 0, {})] }),
    ])
    const result = await billing({ fetch: fetcher }).readLastPayment({
      subscriptionId: SUBSCRIPTION_ID,
    })
    expect(result).toEqual({ ok: true, value: null })
    expect(calls.length).toBe(1)
  })

  it("refuses an ID that is not a subscription's, without calling Stripe", async () => {
    const { calls, fetcher } = fakeFetch(() => json({}))
    for (const subscriptionId of ["", "sub_1&status=open", "../charges/ch_1"]) {
      const result = await billing({ fetch: fetcher }).readLastPayment({ subscriptionId })
      expect(!result.ok && result.error.code).toBe("invalid_request")
    }
    expect(calls.length).toBe(0)
  })

  it("reports Stripe's error with its status and the secret key cut out", async () => {
    const { fetcher } = scripted([
      json({ error: { message: `Invalid API Key provided: ${SECRET_KEY}` } }, 401),
    ])
    const result = await billing({ fetch: fetcher }).readLastPayment({
      subscriptionId: SUBSCRIPTION_ID,
    })
    expect(result).toEqual({
      ok: false,
      error: {
        code: "provider_error",
        message: "Stripe answered 401: Invalid API Key provided: <REDACTED:STRIPE_KEY>",
        status: 401,
      },
    })
  })

  it("reports a payment intent whose charge came back unexpanded as malformed", async () => {
    const { fetcher } = scripted([
      json({
        has_more: false,
        data: [paidInvoice("in_1", 2700, { type: "payment_intent", payment_intent: "pi_1" })],
      }),
      json({ id: "pi_1", latest_charge: "ch_1" }),
    ])
    const result = await billing({ fetch: fetcher }).readLastPayment({
      subscriptionId: SUBSCRIPTION_ID,
    })
    expect(!result.ok && result.error.code).toBe("malformed_response")
  })

  const recent = paidInvoice("in_new", 2700, { type: "charge", charge: "ch_new" }, 100)
  const late = paidInvoice("in_old", 2700, { type: "charge", charge: "ch_old" }, 200)
  const trial = Array.from({ length: 10 }, (_, i) => paidInvoice(`in_free${i}`, 0, {}))
  const request = { subscriptionId: SUBSCRIPTION_ID }

  for (
    const [name, pages, urls] of [
      ["chooses the older invoice paid later", [[recent, late, { ...recent, id: "in_earliest" }]], [
        LIST_URL,
      ]],
      ["compares payment times across pages", [[recent], [late]], [
        LIST_URL,
        LIST_URL + "&starting_after=in_new",
      ]],
      ["finds a payment after ten free invoices", [trial, [late]], [
        LIST_URL,
        LIST_URL + "&starting_after=in_free9",
      ]],
    ] as const
  ) {
    it(name, async () => {
      const { calls, fetcher } = scripted([
        ...pages.map((data, i) => json({ data, has_more: i + 1 < pages.length })),
        json(await cardCharge()),
      ])
      const result = await billing({ fetch: fetcher }).readLastPayment(request)
      expect(result.ok && result.value?.id).toBe("ch_old")
      expect(calls.map((call) => call.url)).toEqual([
        ...urls,
        "https://api.stripe.com/v1/charges/ch_old",
      ])
    })
  }

  const entry = recent.payments.data[0]
  const split = {
    ...late,
    amount_paid: 5400,
    payments: {
      data: [
        {
          ...entry,
          payment: { type: "charge", charge: "ch_split" },
          status_transitions: { paid_at: 40 },
        },
        { ...late.payments.data[0], status_transitions: { paid_at: 80 } },
      ],
    },
  }

  it("compares individual payments and returns the invoice date", async () => {
    const { calls, fetcher } = scripted([
      json({ has_more: false, data: [split, { ...recent, status_transitions: { paid_at: 60 } }] }),
      json(await cardCharge()),
    ])
    const result = await billing({ fetch: fetcher }).readLastPayment(request)
    expect(result.ok && result.value).toMatchObject({ id: "ch_old", paidAt: new Date(200000) })
    expect(calls[1].url).toBe("https://api.stripe.com/v1/charges/ch_old")
  })

  it("orders by payment time even when the invoice settled later", async () => {
    const { fetcher } = scripted([
      json({ has_more: false, data: [split, recent] }),
      json(await cardCharge()),
    ])
    const result = await billing({ fetch: fetcher }).readLastPayment(request)
    expect(result.ok && result.value?.id).toBe("ch_new")
  })

  it("skips an explicitly external payment", async () => {
    const outside = { ...late, paid_out_of_band: true, payments: null }
    const { calls, fetcher } = scripted([
      json({ has_more: false, data: [outside, recent] }),
      json(await cardCharge()),
    ])
    const result = await billing({ fetch: fetcher }).readLastPayment(request)
    expect(result.ok && result.value?.id).toBe("ch_new")
    expect(calls.length).toBe(2)
  })

  it("never falls back to an older charge when the newer expansion is missing", async () => {
    const { calls, fetcher } = scripted([
      json({ has_more: false, data: [{ ...late, payments: null }, recent] }),
      json(await cardCharge()),
    ])
    const result = await billing({ fetch: fetcher }).readLastPayment(request)
    expect(!result.ok && result.error.code).toBe("malformed_response")
    expect(calls.length).toBe(1)
  })

  it("returns null for an empty history", async () => {
    const { fetcher } = scripted([json({ has_more: false, data: [] })])
    expect(await billing({ fetch: fetcher }).readLastPayment(request)).toEqual({
      ok: true,
      value: null,
    })
  })

  for (
    const [name, payments] of Object.entries({
      absent: undefined,
      null: null,
      empty: { data: [] },
      canceled: { data: [{ ...entry, status: "canceled" }] },
      open: { data: [{ ...entry, status: "open" }] },
      unknown: { data: [{ ...entry, payment: { type: "other" } }] },
      undated: { data: [{ ...entry, status_transitions: { paid_at: null } }] },
      short: { data: [{ ...entry, amount_paid: 100 }] },
      record: {
        data: [{ ...entry, payment: { type: "payment_record", payment_record: "pyr_x" } }],
      },
      truncated: { ...late.payments, has_more: true },
      partial: { ...late.payments, total_count: 2 },
      ambiguous: { data: [entry, late.payments.data[0]] },
      invalid: { data: [{ ...entry, payment: { type: "charge", charge: "pi_wrong" } }] },
    })
  ) {
    it(`rejects ${name} payment details even after a candidate`, async () => {
      const { calls, fetcher } = scripted([
        json({ has_more: false, data: [recent, { ...late, payments }] }),
        json(await cardCharge()),
      ])
      const result = await billing({ fetch: fetcher }).readLastPayment(request)
      expect(!result.ok && result.error.code).toBe("malformed_response")
      expect(calls.length).toBe(1)
    })
  }

  for (
    const [name, page] of Object.entries({
      "a missing pagination flag": { data: [late] },
      "an empty continuing page": { data: [], has_more: true },
      "an invalid invoice date": {
        data: [{ ...late, status_transitions: { paid_at: 1e14 } }],
        has_more: false,
      },
    })
  ) {
    it(`rejects ${name}`, async () => {
      const { calls, fetcher } = scripted([json(page), json(await cardCharge())])
      const result = await billing({ fetch: fetcher }).readLastPayment(request)
      expect(!result.ok && result.error.code).toBe("malformed_response")
      expect(calls.length).toBe(1)
    })
  }

  it("propagates a later page failure without reading a charge", async () => {
    const { calls, fetcher } = scripted([
      json({ has_more: true, data: [recent] }),
      json({ error: { message: "busy" } }, 503),
    ])
    const result = await billing({ fetch: fetcher }).readLastPayment(request)
    expect(!result.ok && result.error.status).toBe(503)
    expect(calls.map((call) => call.url)).toEqual([LIST_URL, LIST_URL + "&starting_after=in_new"])
  })

  it("stops at 20 pages without returning a partial result", async () => {
    let page = 0
    const { calls, fetcher } = fakeFetch(() =>
      json({ has_more: true, data: [{ ...recent, id: `in_${++page}` }] })
    )
    const result = await billing({ fetch: fetcher }).readLastPayment(request)
    expect(!result.ok && result.error.code).toBe("provider_error")
    expect(calls.length).toBe(20)
  })

  /** Reads the last payment whose payment intent's charge is `charge`. */
  const lastPaymentWith = async (charge: Record<string, unknown>) => {
    const { fetcher } = scripted([
      json({
        has_more: false,
        data: [paidInvoice("in_1", 2700, { type: "payment_intent", payment_intent: "pi_1" })],
      }),
      json({ id: "pi_1", latest_charge: charge }),
    ])
    return await billing({ fetch: fetcher }).readLastPayment({ subscriptionId: SUBSCRIPTION_ID })
  }

  it("reads a disputed charge as disputed, and an undisputed one as not", async () => {
    const disputed = await lastPaymentWith(await cardCharge((charge) => (charge.disputed = true)))
    expect(disputed.ok && disputed.value?.disputed).toBe(true)
    const undisputed = await lastPaymentWith(await cardCharge())
    expect(undisputed.ok && undisputed.value?.disputed).toBe(false)
  })

  it("refuses a charge that does not say whether it is disputed", async () => {
    const result = await lastPaymentWith(await cardCharge((charge) => delete charge.disputed))
    expect(!result.ok && result.error.code).toBe("malformed_response")
  })

  it("reads the card's fingerprint, and null for a payment that was not by card", async () => {
    const card = await lastPaymentWith(await cardCharge())
    expect(card.ok && card.value?.cardFingerprint).toBe("mToisGZ01V71BCos")
    const sepa = await lastPaymentWith(await recorded("charge.sepa_debit"))
    expect(sepa.ok && sepa.value).toMatchObject({ cardFingerprint: null, disputed: false })
  })

  it("reads null for a card charge that carries no fingerprint or no payment details", async () => {
    const noFingerprint = await lastPaymentWith(
      await cardCharge((charge) => {
        const details = charge.payment_method_details as { card: Record<string, unknown> }
        details.card.fingerprint = null
      }),
    )
    expect(noFingerprint.ok && noFingerprint.value?.cardFingerprint).toBe(null)
    const noDetails = await lastPaymentWith(
      await cardCharge((charge) => (charge.payment_method_details = null)),
    )
    expect(noDetails.ok && noDetails.value?.cardFingerprint).toBe(null)
  })

  it("reads an older payment's dispute and card from the charge itself", async () => {
    const { fetcher } = scripted([
      json({
        has_more: false,
        data: [paidInvoice("in_old", 2700, { type: "charge", charge: "ch_old" })],
      }),
      json(await cardCharge((charge) => (charge.disputed = true))),
    ])
    const result = await billing({ fetch: fetcher }).readLastPayment({
      subscriptionId: SUBSCRIPTION_ID,
    })
    expect(result.ok && result.value).toMatchObject({
      id: "ch_old",
      disputed: true,
      cardFingerprint: "mToisGZ01V71BCos",
    })
  })
})

describe("readFirstPayment", () => {
  const CUSTOMER_ID = "cus_NffrFeUfNV2Hib"
  const listUrl = (startingAfter?: string) =>
    `https://api.stripe.com/v1/invoices?customer=${CUSTOMER_ID}&status=paid&limit=100` +
    `&expand%5B%5D=data.payments${
      startingAfter === undefined ? "" : `&starting_after=${startingAfter}`
    }`
  const pi = (id: string) => ({ type: "payment_intent", payment_intent: id })

  const invoice = paidInvoice("in_split", 3700, { type: "charge", charge: "ch_first" }, 40)
  const entry = invoice.payments.data[0]
  const first = { ...entry, amount_paid: 2700, status_transitions: { paid_at: 10 } }
  const last = {
    ...entry,
    id: "inpay_last",
    amount_paid: 1000,
    payment: { type: "charge", charge: "ch_last" },
    status_transitions: { paid_at: 30 },
  }
  const split = { ...invoice, payments: { data: [last, first] } }
  const other = paidInvoice("in_other", 2700, { type: "charge", charge: "ch_other" }, 20)
  const tied = {
    ...invoice,
    payments: { data: [last, { ...first, status_transitions: last.status_transitions }] },
  }
  const same = { ...other, status_transitions: last.status_transitions }
  const later = { ...other, status_transitions: { paid_at: 50 } }

  for (
    const [kind, payments] of Object.entries({
      missing: undefined,
      null: null,
      empty: { data: [] },
    })
  ) {
    const older = { ...other, payments }
    for (
      const [order, data] of Object.entries({
        alone: [older],
        "newer first": [invoice, older],
        "newer last": [older, invoice],
      })
    ) {
      it(`rejects ${kind} payment details (${order}) before reading a charge (#1807)`, async () => {
        const { calls, fetcher } = scripted([
          json({ has_more: false, data }),
          json(await cardCharge()),
        ])
        const result = await billing({ fetch: fetcher }).readFirstPayment({
          customerId: CUSTOMER_ID,
        })
        expect(!result.ok && result.error.code).toBe("malformed_response")
        expect(calls.length).toBe(1)
      })
    }
  }

  for (
    const [kind, older, id] of [
      ["zero amount", { ...other, amount_paid: 0, payments: null }, "ch_first"],
      ["external payment", { ...other, paid_out_of_band: true, payments: null }, "ch_first"],
      ["complete payment", other, "ch_other"],
    ] as const
  ) {
    it(`reads the first charge with an older ${kind} (#1807)`, async () => {
      const { calls, fetcher } = scripted([
        json({ has_more: false, data: [invoice, older] }),
        json(await cardCharge()),
      ])
      const result = await billing({ fetch: fetcher }).readFirstPayment({ customerId: CUSTOMER_ID })
      expect(result.ok && result.value?.id).toBe(id)
      expect(calls.map((call) => call.url)).toEqual([
        listUrl(),
        `https://api.stripe.com/v1/charges/${id}`,
      ])
    })
  }

  for (
    const [name, pages] of Object.entries({
      "after the winner": [[other, tied]],
      "before the winner": [[tied, other]],
      "on the next page": [[other], [tied]],
      "on the previous page": [[tied], [other]],
    })
  ) {
    it(`reads only the earlier charge with a later tie ${name} (#1779)`, async () => {
      const { calls, fetcher } = scripted([
        ...pages.map((data, i) => json({ has_more: i + 1 < pages.length, data })),
        json(await cardCharge()),
      ])
      const result = await billing({ fetch: fetcher }).readFirstPayment({ customerId: CUSTOMER_ID })
      expect(result.ok && result.value?.id).toBe("ch_other")
      expect(calls.map((call) => call.url)).toEqual([
        listUrl(),
        ...(pages.length > 1 ? [listUrl(pages[0][0].id)] : []),
        "https://api.stripe.com/v1/charges/ch_other",
      ])
    })
  }

  for (
    const [name, data] of Object.entries({
      alone: [tied],
      "with a later payment": [tied, later],
      "before an equal single payment": [tied, same],
      "after an equal single payment": [same, tied],
    })
  ) {
    it(`rejects an earliest split tie ${name} before reading a charge`, async () => {
      const { calls, fetcher } = scripted([
        json({ has_more: false, data }),
        json(await cardCharge()),
      ])
      const result = await billing({ fetch: fetcher }).readFirstPayment({ customerId: CUSTOMER_ID })
      expect(!result.ok && result.error.code).toBe("malformed_response")
      expect(calls.length).toBe(1)
    })
  }

  it("reads the refunded first split payment in either order (#1742)", async () => {
    for (const data of [[last, first], [first, last]]) {
      const { calls, fetcher } = scripted([
        json({ has_more: false, data: [{ ...invoice, payments: { data } }] }),
        json(
          await cardCharge((charge) => {
            charge.refunded = true
            charge.amount_refunded = 2700
          }),
        ),
      ])
      const result = await billing({ fetch: fetcher }).readFirstPayment({ customerId: CUSTOMER_ID })
      expect(result.ok && result.value).toMatchObject({
        id: "ch_first",
        amount: 2700,
        refunded: true,
        amountRefunded: 2700,
      })
      expect(calls[1].url).toBe("https://api.stripe.com/v1/charges/ch_first")
    }
  })

  it("compares split times across invoices and returns the invoice date", async () => {
    const { fetcher } = scripted([
      json({ has_more: false, data: [other, split] }),
      json(await cardCharge()),
    ])
    const result = await billing({ fetch: fetcher }).readFirstPayment({ customerId: CUSTOMER_ID })
    expect(result.ok && result.value).toMatchObject({ id: "ch_first", paidAt: new Date(40000) })
  })

  it("ignores a tie between later split payments", async () => {
    const extra = { ...last, id: "inpay_extra", payment: { type: "charge", charge: "ch_extra" } }
    const payments = { data: [last, extra, first] }
    const { fetcher } = scripted([
      json({ has_more: false, data: [{ ...invoice, amount_paid: 4700, payments }] }),
      json(await cardCharge()),
    ])
    const result = await billing({ fetch: fetcher }).readFirstPayment({ customerId: CUSTOMER_ID })
    expect(result.ok && result.value?.id).toBe("ch_first")
  })

  it("orders a single payment by its explicit time", async () => {
    const payments = { data: [{ ...entry, status_transitions: first.status_transitions }] }
    const { fetcher } = scripted([
      json({ has_more: false, data: [other, { ...invoice, payments }] }),
      json(await cardCharge()),
    ])
    const result = await billing({ fetch: fetcher }).readFirstPayment({ customerId: CUSTOMER_ID })
    expect(result.ok && result.value?.id).toBe("ch_first")
  })

  it("uses the invoice time for an earlier single payment without a timestamp", async () => {
    const { fetcher } = scripted([
      json({
        has_more: false,
        data: [
          split,
          {
            ...other,
            status_transitions: { paid_at: 5 },
            payments: {
              data: [
                { ...entry, status: "open" },
                { ...entry, status: "canceled" },
                { ...entry, amount_paid: 0 },
                ...other.payments.data,
              ],
            },
          },
        ],
      }),
      json(await cardCharge()),
    ])
    const result = await billing({ fetch: fetcher }).readFirstPayment({ customerId: CUSTOMER_ID })
    expect(result.ok && result.value?.id).toBe("ch_other")
  })

  for (
    const [name, payments] of Object.entries({
      missing: { data: [last, { ...first, status_transitions: undefined }] },
      undated: { data: [last, { ...first, status_transitions: { paid_at: null } }] },
      unidentified: { data: [last, { ...first, payment: { type: "charge" } }] },
      truncated: { ...split.payments, has_more: true },
      partial: { ...split.payments, total_count: 3 },
      short: { data: [last] },
      excess: { data: [last, { ...first, amount_paid: 2701 }] },
      unknown: { data: [...split.payments.data, { ...entry, status: "unknown" }] },
      unpriced: { data: [...split.payments.data, { ...entry, amount_paid: null }] },
    })
  ) {
    it(`rejects ${name} split payment details before reading a charge`, async () => {
      const { calls, fetcher } = scripted([
        json({ has_more: false, data: [other, { ...invoice, payments }] }),
        json(await cardCharge()),
      ])
      const result = await billing({ fetch: fetcher }).readFirstPayment({ customerId: CUSTOMER_ID })
      expect(!result.ok && result.error.code).toBe("malformed_response")
      expect(calls.length).toBe(1)
    })
  }

  it("reads the oldest paid invoice that moved money, skipping a trial's", async () => {
    const { calls, fetcher } = scripted([
      json({
        object: "list",
        has_more: false,
        data: [
          paidInvoice("in_3", 2700, pi("pi_3"), 1_799_200_000),
          paidInvoice("in_2", 2700, pi("pi_2"), 1_799_100_000),
          paidInvoice("in_trial", 0, {}, 1_799_000_000),
        ],
      }),
      json({ id: "pi_2", latest_charge: await cardCharge((charge) => (charge.disputed = true)) }),
    ])
    const result = await billing({ fetch: fetcher }).readFirstPayment({ customerId: CUSTOMER_ID })
    expect(result).toEqual({
      ok: true,
      value: {
        id: "pi_2",
        invoiceId: "in_2",
        amount: 2700,
        currency: "EUR",
        decimals: 2,
        paidAt: new Date(1_799_100_000_000),
        amountRefunded: 0,
        refunded: false,
        disputed: true,
        cardFingerprint: "mToisGZ01V71BCos",
      },
    })
    expect(calls.map((call) => [call.init.method, call.url])).toEqual([
      ["GET", listUrl()],
      ["GET", "https://api.stripe.com/v1/payment_intents/pi_2?expand[]=latest_charge"],
    ])
    expect(calls.map((call) => call.init.headers)).toEqual([READ_HEADERS, READ_HEADERS])
  })

  it("follows Stripe's pages, newest first, to the customer's first payment", async () => {
    const { calls, fetcher } = scripted([
      json({
        has_more: true,
        data: [
          paidInvoice("in_3", 2700, pi("pi_3"), 1_799_200_000),
          paidInvoice("in_2", 2700, pi("pi_2"), 1_799_100_000),
        ],
      }),
      json({ has_more: false, data: [paidInvoice("in_1", 1500, pi("pi_1"), 1_799_000_000)] }),
      json({ id: "pi_1", latest_charge: await cardCharge((charge) => (charge.amount = 1500)) }),
    ])
    const result = await billing({ fetch: fetcher }).readFirstPayment({ customerId: CUSTOMER_ID })
    expect(result.ok && result.value).toMatchObject({ id: "pi_1", invoiceId: "in_1", amount: 1500 })
    expect(calls.map((call) => call.url)).toEqual([
      listUrl(),
      listUrl("in_2"),
      "https://api.stripe.com/v1/payment_intents/pi_1?expand[]=latest_charge",
    ])
  })

  it("picks the earliest paid invoice when an older invoice was paid later", async () => {
    const { calls, fetcher } = scripted([
      json({
        has_more: false,
        data: [
          paidInvoice("in_new", 2700, pi("pi_new"), 1_799_000_000),
          paidInvoice("in_late", 2700, pi("pi_late"), 1_799_500_000),
        ],
      }),
      json({ id: "pi_new", latest_charge: await cardCharge() }),
    ])
    const result = await billing({ fetch: fetcher }).readFirstPayment({ customerId: CUSTOMER_ID })
    expect(result.ok && result.value?.invoiceId).toBe("in_new")
    expect(calls[1].url).toBe(
      "https://api.stripe.com/v1/payment_intents/pi_new?expand[]=latest_charge",
    )
  })

  it("picks the older invoice, listed later, when two were paid in the same second", async () => {
    const { calls, fetcher } = scripted([
      json({
        has_more: false,
        data: [
          paidInvoice("in_newer", 2700, pi("pi_newer"), 1_799_000_000),
          paidInvoice("in_older", 2700, pi("pi_older"), 1_799_000_000),
        ],
      }),
      json({ id: "pi_older", latest_charge: await cardCharge() }),
    ])
    const result = await billing({ fetch: fetcher }).readFirstPayment({ customerId: CUSTOMER_ID })
    expect(result.ok && result.value?.invoiceId).toBe("in_older")
    expect(calls[1].url).toBe(
      "https://api.stripe.com/v1/payment_intents/pi_older?expand[]=latest_charge",
    )
  })

  it("answers null for a customer whose paid invoices moved no money", async () => {
    const { calls, fetcher } = scripted([
      json({ has_more: false, data: [paidInvoice("in_trial", 0, {})] }),
    ])
    const result = await billing({ fetch: fetcher }).readFirstPayment({ customerId: CUSTOMER_ID })
    expect(result).toEqual({ ok: true, value: null })
    expect(calls.length).toBe(1)
  })

  it("refuses an ID that is not a customer's, without calling Stripe", async () => {
    const { calls, fetcher } = fakeFetch(() => json({}))
    for (
      const customerId of ["", "cus_1&status=open", "../charges/ch_1", 42 as unknown as string]
    ) {
      const result = await billing({ fetch: fetcher }).readFirstPayment({ customerId })
      expect(!result.ok && result.error.code).toBe("invalid_request")
    }
    expect(calls.length).toBe(0)
  })

  it("refuses a page that does not say whether more pages follow", async () => {
    const { calls, fetcher } = scripted([
      json({ data: [paidInvoice("in_1", 2700, pi("pi_1"))] }),
    ])
    const result = await billing({ fetch: fetcher }).readFirstPayment({ customerId: CUSTOMER_ID })
    expect(!result.ok && result.error.code).toBe("malformed_response")
    expect(calls.length).toBe(1)
  })

  it("refuses an empty page that claims more follow, rather than loop", async () => {
    const { calls, fetcher } = scripted([json({ has_more: true, data: [] })])
    const result = await billing({ fetch: fetcher }).readFirstPayment({ customerId: CUSTOMER_ID })
    expect(!result.ok && result.error.code).toBe("malformed_response")
    expect(calls.length).toBe(1)
  })

  it("stops after 20 pages with an error instead of reading without end", async () => {
    let page = 0
    const { calls, fetcher } = fakeFetch(() => {
      page++
      return json({ has_more: true, data: [paidInvoice(`in_${page}`, 2700, pi(`pi_${page}`))] })
    })
    const result = await billing({ fetch: fetcher }).readFirstPayment({ customerId: CUSTOMER_ID })
    expect(!result.ok && result.error.code).toBe("provider_error")
    expect(calls.length).toBe(20)
  })

  it("reads a 100-invoice page larger than 256 KiB in one page", async () => {
    const page = Array.from({ length: 100 }, (_, index) => ({
      ...paidInvoice(
        `in_${index + 1}`,
        2700,
        pi(`pi_${index + 1}`),
        1_799_200_000 - index * 86_400,
      ),
      // Realistic expanded invoice size (~3.5 KB each, > 256 KiB per 100-invoice page).
      description: "x".repeat(3200),
    }))
    const body = JSON.stringify({ object: "list", has_more: false, data: page })
    expect(body.length).toBeGreaterThan(256 * 1024)
    const { calls, fetcher } = scripted([
      new Response(body, { status: 200, headers: { "Content-Type": "application/json" } }),
      json({ id: "pi_100", latest_charge: await cardCharge() }),
    ])
    const result = await billing({ fetch: fetcher }).readFirstPayment({ customerId: CUSTOMER_ID })
    expect(result.ok && result.value).toMatchObject({
      id: "pi_100",
      invoiceId: "in_100",
      paidAt: new Date((1_799_200_000 - 99 * 86_400) * 1000),
    })
    expect(calls.map((call) => call.url)).toEqual([
      listUrl(),
      "https://api.stripe.com/v1/payment_intents/pi_100?expand[]=latest_charge",
    ])
  })

  it("refuses an invoice page over 2 MiB with the byte limit and status 200", async () => {
    const { calls, fetcher } = scripted([
      json({ object: "list", has_more: false, data: [], pad: "x".repeat(2 * 1024 * 1024) }),
    ])
    const result = await billing({ fetch: fetcher }).readFirstPayment({ customerId: CUSTOMER_ID })
    expect(result).toEqual({
      ok: false,
      error: {
        code: "malformed_response",
        message: "Stripe's answer exceeded 2097152 bytes",
        status: 200,
      },
    })
    expect(calls.length).toBe(1)
  })

  it("reports Stripe's error with its status", async () => {
    const { fetcher } = scripted([
      json({ error: { message: "No such customer: 'cus_NffrFeUfNV2Hib'" } }, 404),
    ])
    const result = await billing({ fetch: fetcher }).readFirstPayment({ customerId: CUSTOMER_ID })
    expect(!result.ok && result.error).toEqual({
      code: "provider_error",
      message: "Stripe answered 404: No such customer: 'cus_NffrFeUfNV2Hib'",
      status: 404,
    })
  })
})

describe("creditBalance", () => {
  const CUSTOMER_ID = "cus_NffrFeUfNV2Hib"
  const URL_ = `https://api.stripe.com/v1/customers/${CUSTOMER_ID}/balance_transactions`
  const request = {
    customerId: CUSTOMER_ID,
    amount: 2700,
    currency: "EUR",
    description: "Referral reward: one free month",
    idempotencyKey: "referral-0193-a",
  }

  it("posts a negative balance transaction with the idempotency key", async () => {
    const { calls, fetcher } = scripted([json(await recorded("customer_balance_transaction"))])
    const result = await billing({ fetch: fetcher }).creditBalance(request)
    expect(result).toEqual({
      ok: true,
      value: { id: "cbtxn_1MrUb3LkdIwHu7ixo2KNXfWb", amount: 2700, currency: "EUR", decimals: 2 },
    })
    expect(calls.length).toBe(1)
    expect(calls[0].url).toBe(URL_)
    expect(calls[0].init.method).toBe("POST")
    expect(calls[0].init.headers).toEqual(writeHeaders("referral-0193-a"))
    expect(Object.fromEntries(new URLSearchParams(calls[0].init.body as string))).toEqual({
      amount: "-2700",
      currency: "eur",
      description: "Referral reward: one free month",
    })
  })

  it("sends no description when none is given", async () => {
    const { calls, fetcher } = scripted([json(await recorded("customer_balance_transaction"))])
    const { description: _, ...withoutDescription } = request
    const result = await billing({ fetch: fetcher }).creditBalance(withoutDescription)
    expect(result.ok).toBe(true)
    expect(calls[0].init.body).toBe("amount=-2700&currency=eur")
  })

  it("treats a description set to undefined as absent", async () => {
    const { calls, fetcher } = scripted([json(await recorded("customer_balance_transaction"))])
    const result = await billing({ fetch: fetcher }).creditBalance({
      ...request,
      description: undefined,
    })
    expect(result.ok).toBe(true)
    expect(calls[0].init.body).toBe("amount=-2700&currency=eur")
  })

  it("refuses an amount that is not a positive safe integer, without a call", async () => {
    const { calls, fetcher } = fakeFetch(() => json({}))
    const amounts = [0, -2700, 12.5, Number.NaN, Infinity, -Infinity, 2 ** 53, "2700", undefined]
    for (const amount of amounts) {
      const result = await billing({ fetch: fetcher }).creditBalance({
        ...request,
        amount: amount as number,
      })
      expect([String(amount), !result.ok && result.error.code])
        .toEqual([String(amount), "invalid_request"])
    }
    expect(calls.length).toBe(0)
  })

  it("refuses a bad customer, currency, description or key, without calling Stripe", async () => {
    const { calls, fetcher } = fakeFetch(() => json({}))
    const bad = [
      { customerId: "" },
      { customerId: "cus_1/../charges" },
      { customerId: "cus_1?amount=1" },
      { currency: "" },
      { currency: "euro" },
      { currency: "e1r" },
      { description: "" },
      { description: "x".repeat(351) },
      { idempotencyKey: "" },
      { idempotencyKey: undefined },
      { idempotencyKey: "k".repeat(256) },
    ]
    for (const change of bad) {
      const result = await billing({ fetch: fetcher }).creditBalance(
        { ...request, ...change } as typeof request,
      )
      expect([change, !result.ok && result.error.code]).toEqual([change, "invalid_request"])
    }
    expect(calls.length).toBe(0)
  })

  it("refuses an answer that is not a credit as malformed", async () => {
    for (
      const edit of [
        (object: Record<string, unknown>) => (object.amount = 2700),
        (object: Record<string, unknown>) => (object.amount = -1),
        (object: Record<string, unknown>) => delete object.id,
      ]
    ) {
      const { fetcher } = scripted([json(await recorded("customer_balance_transaction", edit))])
      const result = await billing({ fetch: fetcher }).creditBalance(request)
      expect(!result.ok && result.error.code).toBe("malformed_response")
    }
  })

  it("reports Stripe's refusal with its status and the secret key cut out", async () => {
    const { fetcher } = scripted([
      json({ error: { message: `Invalid API Key provided: ${SECRET_KEY}` } }, 401),
    ])
    const result = await billing({ fetch: fetcher }).creditBalance(request)
    expect(!result.ok && result.error).toEqual({
      code: "provider_error",
      message: "Stripe answered 401: Invalid API Key provided: <REDACTED:STRIPE_KEY>",
      status: 401,
    })
  })
})

describe("refundPayment", () => {
  const refund = (status: string | null = "succeeded") => ({
    id: "re_1",
    object: "refund",
    amount: 2700,
    currency: "eur",
    payment_intent: "pi_paid",
    status,
  })

  it("posts the payment intent with the idempotency key and no amount, so the refund is full", async () => {
    const { calls, fetcher } = scripted([json(refund())])
    const result = await billing({ fetch: fetcher }).refundPayment({
      paymentId: "pi_paid",
      idempotencyKey: "0199f1c2-refund",
    })
    expect(result).toEqual({
      ok: true,
      value: {
        id: "re_1",
        paymentId: "pi_paid",
        amount: 2700,
        currency: "EUR",
        decimals: 2,
        status: RefundStatus.Succeeded,
      },
    })
    expect(calls.map((call) => [call.init.method, call.url]))
      .toEqual([["POST", "https://api.stripe.com/v1/refunds"]])
    expect(calls[0].init.body).toBe("payment_intent=pi_paid")
    expect(calls[0].init.headers).toEqual(writeHeaders("0199f1c2-refund"))
  })

  it("refunds a charge by its charge ID", async () => {
    const { calls, fetcher } = scripted([json(refund("pending"))])
    const result = await billing({ fetch: fetcher }).refundPayment({
      paymentId: "ch_old",
      idempotencyKey: "key-1",
    })
    expect(calls[0].init.body).toBe("charge=ch_old")
    expect(result.ok && result.value.status).toBe(RefundStatus.Pending)
  })

  it("reports a refund made with a status it does not know as pending, never as nothing changed", async () => {
    const { fetcher } = scripted([json(refund("something_new"))])
    const result = await billing({ fetch: fetcher }).refundPayment({
      paymentId: "pi_paid",
      idempotencyKey: "key-1",
    })
    expect(result.ok && result.value.status).toBe(RefundStatus.Pending)
  })

  it("reports a refund Stripe canceled as failed", async () => {
    const { fetcher } = scripted([json(refund("canceled"))])
    const result = await billing({ fetch: fetcher }).refundPayment({
      paymentId: "pi_paid",
      idempotencyKey: "key-1",
    })
    expect(result.ok && result.value.status).toBe(RefundStatus.Failed)
  })

  it("reports a refund Stripe failed as failed", async () => {
    const { fetcher } = scripted([json(refund("failed"))])
    const result = await billing({ fetch: fetcher }).refundPayment({
      paymentId: "pi_paid",
      idempotencyKey: "key-1",
    })
    expect(result.ok && result.value.status).toBe(RefundStatus.Failed)
  })

  it("reports a successful answer that is no refund as malformed", async () => {
    const { id: _id, ...noId } = refund()
    for (const body of [noId, { ...refund(), amount: "2700" }]) {
      const { fetcher } = scripted([json(body)])
      const result = await billing({ fetch: fetcher }).refundPayment({
        paymentId: "pi_paid",
        idempotencyKey: "key-1",
      })
      expect({ body, code: !result.ok && result.error.code })
        .toEqual({ body, code: "malformed_response" })
    }
  })

  it("refuses a missing idempotency key or an ID that is no payment's, without calling Stripe", async () => {
    const { calls, fetcher } = fakeFetch(() => json(refund()))
    const provider = billing({ fetch: fetcher })
    for (
      const request of [
        { paymentId: "pi_paid" },
        { paymentId: "pi_paid", idempotencyKey: "" },
        { paymentId: "pi_paid", idempotencyKey: "k".repeat(256) },
        { paymentId: "sub_1", idempotencyKey: "key-1" },
        { paymentId: "in_1", idempotencyKey: "key-1" },
      ]
    ) {
      const result = await provider.refundPayment(request as never)
      expect({ request, code: !result.ok && result.error.code })
        .toEqual({ request, code: "invalid_request" })
    }
    expect(calls.length).toBe(0)
  })

  it("reports Stripe refusing a refund as the provider's error with its status", async () => {
    const { fetcher } = scripted([
      json({ error: { message: "Charge ch_1 has already been refunded." } }, 400),
    ])
    const result = await billing({ fetch: fetcher }).refundPayment({
      paymentId: "pi_paid",
      idempotencyKey: "key-1",
    })
    expect(result).toEqual({
      ok: false,
      error: {
        code: "provider_error",
        message: "Stripe answered 400: Charge ch_1 has already been refunded.",
        status: 400,
      },
    })
  })

  const alreadyRefunded = () =>
    json(
      { error: { message: "Charge ch_1 has already been refunded." } },
      400,
    )

  it("answers the refund a retry finds already made, once Stripe's key window has passed", async () => {
    const { calls, fetcher } = scripted([
      alreadyRefunded(),
      json({
        id: "pi_paid",
        latest_charge: { id: "ch_1", amount: 2700, amount_refunded: 2700, refunded: true },
      }),
      json({ object: "list", data: [refund()] }),
    ])
    const result = await billing({ fetch: fetcher }).refundPayment({
      paymentId: "pi_paid",
      idempotencyKey: "key-1",
    })
    expect(result).toEqual({
      ok: true,
      value: {
        id: "re_1",
        paymentId: "pi_paid",
        amount: 2700,
        currency: "EUR",
        decimals: 2,
        status: RefundStatus.Succeeded,
      },
    })
    expect(calls.map((call) => [call.init.method, call.url])).toEqual([
      ["POST", "https://api.stripe.com/v1/refunds"],
      ["GET", "https://api.stripe.com/v1/payment_intents/pi_paid?expand[]=latest_charge"],
      ["GET", "https://api.stripe.com/v1/refunds?payment_intent=pi_paid&limit=1"],
    ])
  })

  it("answers the newest refund when the read-back lists two", async () => {
    const { fetcher } = scripted([
      alreadyRefunded(),
      json({
        id: "pi_paid",
        latest_charge: { id: "ch_1", amount: 2700, amount_refunded: 2700, refunded: true },
      }),
      // Stripe lists refunds newest first.
      json({
        object: "list",
        data: [{ ...refund(), id: "re_new" }, { ...refund("failed"), id: "re_old" }],
      }),
    ])
    const result = await billing({ fetch: fetcher }).refundPayment({
      paymentId: "pi_paid",
      idempotencyKey: "key-1",
    })
    expect(result.ok && result.value).toMatchObject({
      id: "re_new",
      status: RefundStatus.Succeeded,
    })
  })

  it("reports the refusal when the read-back of a refused retry fails or finds no refund", async () => {
    const refundedIntent = () =>
      json({
        id: "pi_paid",
        latest_charge: { id: "ch_1", amount: 2700, amount_refunded: 2700, refunded: true },
      })
    const cases: [string, Response[]][] = [
      ["the payment cannot be read", [json({ error: { message: "down" } }, 503)]],
      ["the payment is malformed", [json({ id: "pi_paid", latest_charge: { id: "ch_1" } })]],
      ["the refunds cannot be read", [refundedIntent(), json({ error: { message: "down" } }, 503)]],
      ["the refund list is malformed", [refundedIntent(), json({ object: "list", data: "none" })]],
      ["the refund list is empty", [refundedIntent(), json({ object: "list", data: [] })]],
    ]
    for (const [name, readBack] of cases) {
      const { fetcher } = scripted([alreadyRefunded(), ...readBack])
      const result = await billing({ fetch: fetcher }).refundPayment({
        paymentId: "pi_paid",
        idempotencyKey: "key-1",
      })
      expect(result, name).toEqual({
        ok: false,
        error: {
          code: "provider_error",
          message: "Stripe answered 400: Charge ch_1 has already been refunded.",
          status: 400,
        },
      })
    }
  })

  it("reports the refusal when the payment read back still has money left to refund", async () => {
    const { calls, fetcher } = scripted([
      alreadyRefunded(),
      json({ id: "ch_old", amount: 1500, amount_refunded: 500, refunded: false }),
      json({ object: "list", data: [refund()] }),
    ])
    const result = await billing({ fetch: fetcher }).refundPayment({
      paymentId: "ch_old",
      idempotencyKey: "key-1",
    })
    expect(!result.ok && result.error.status).toBe(400)
    expect(calls.map((call) => call.url)).toEqual([
      "https://api.stripe.com/v1/refunds",
      "https://api.stripe.com/v1/charges/ch_old",
    ])
  })

  it("reports a Stripe server error on a refund without reading the payment back", async () => {
    const { calls, fetcher } = scripted([json({ error: { message: "down" } }, 503)])
    const result = await billing({ fetch: fetcher }).refundPayment({
      paymentId: "pi_paid",
      idempotencyKey: "key-1",
    })
    expect(!result.ok && result.error.status).toBe(503)
    expect(calls.length).toBe(1)
  })
})

describe("setTrialEnd", () => {
  it("posts the new trial end in seconds with no proration and the idempotency key", async () => {
    const trialEnd = new Date(1_801_000_000_000)
    const { calls, fetcher } = scripted([
      json(
        await recordedSubscription((object) => {
          object.status = "trialing"
          object.trial_end = 1_801_000_000
        }),
      ),
    ])
    const result = await billing({ fetch: fetcher }).setTrialEnd({
      subscriptionId: SUBSCRIPTION_ID,
      trialEnd,
      idempotencyKey: "key-trial",
    })
    expect(result.ok && result.value).toMatchObject({
      id: SUBSCRIPTION_ID,
      status: SubscriptionStatus.Trialing,
      trialEnd,
    })
    expect(calls.map((call) => [call.init.method, call.url]))
      .toEqual([["POST", `https://api.stripe.com/v1/subscriptions/${SUBSCRIPTION_ID}`]])
    expect(calls[0].init.body).toBe("trial_end=1801000000&proration_behavior=none")
    expect(calls[0].init.headers).toEqual(writeHeaders("key-trial"))
  })

  it("refuses an invalid date, a missing key or an ID that is not a subscription's, without calling Stripe", async () => {
    const { calls, fetcher } = fakeFetch(() => json({}))
    const provider = billing({ fetch: fetcher })
    for (
      const request of [
        { subscriptionId: SUBSCRIPTION_ID, trialEnd: new Date(NaN), idempotencyKey: "k" },
        { subscriptionId: SUBSCRIPTION_ID, trialEnd: 1_801_000_000, idempotencyKey: "k" },
        { subscriptionId: SUBSCRIPTION_ID, trialEnd: new Date(1_801_000_000_000) },
        {
          subscriptionId: "../customers/c",
          trialEnd: new Date(1_801_000_000_000),
          idempotencyKey: "k",
        },
      ]
    ) {
      const result = await provider.setTrialEnd(request as never)
      expect({ request, code: !result.ok && result.error.code })
        .toEqual({ request, code: "invalid_request" })
    }
    expect(calls.length).toBe(0)
  })

  it("reports Stripe's refusal as the provider's error", async () => {
    const { fetcher } = scripted([
      json({ error: { message: "Invalid timestamp: must be in the future" } }, 400),
    ])
    const result = await billing({ fetch: fetcher }).setTrialEnd({
      subscriptionId: SUBSCRIPTION_ID,
      trialEnd: new Date(1_000_000_000_000),
      idempotencyKey: "k",
    })
    expect(!result.ok && result.error).toEqual({
      code: "provider_error",
      message: "Stripe answered 400: Invalid timestamp: must be in the future",
      status: 400,
    })
  })
})

describe("cancelNow", () => {
  const canceled = () => recordedSubscription((object) => (object.status = "canceled"))

  it("deletes the subscription with no proration or final invoice, and answers it ended", async () => {
    const { calls, fetcher } = scripted([json(await canceled())])
    const result = await billing({ fetch: fetcher }).cancelNow({
      subscriptionId: SUBSCRIPTION_ID,
      idempotencyKey: "key-cancel",
    })
    expect(result.ok && result.value).toMatchObject({
      id: SUBSCRIPTION_ID,
      status: SubscriptionStatus.Canceled,
    })
    expect(calls.map((call) => [call.init.method, call.url])).toEqual([[
      "DELETE",
      `https://api.stripe.com/v1/subscriptions/${SUBSCRIPTION_ID}?invoice_now=false&prorate=false`,
    ]])
    expect(calls[0].init.body).toBe(undefined)
    expect(calls[0].init.headers).toEqual({ ...READ_HEADERS, "Idempotency-Key": "key-cancel" })
  })

  it("answers success to a retry of a cancel that already went through", async () => {
    const { calls, fetcher } = scripted([
      json({ error: { message: "This subscription has already been canceled." } }, 400),
      json(await canceled()),
    ])
    const result = await billing({ fetch: fetcher }).cancelNow({
      subscriptionId: SUBSCRIPTION_ID,
      idempotencyKey: "key-cancel",
    })
    expect(result.ok && result.value.status).toBe(SubscriptionStatus.Canceled)
    expect(calls.map((call) => call.init.method)).toEqual(["DELETE", "GET"])
  })

  it("reports Stripe's refusal when the subscription is still running", async () => {
    const { fetcher } = scripted([
      json({ error: { message: "Something else is wrong" } }, 400),
      json(await recordedSubscription()),
    ])
    const result = await billing({ fetch: fetcher }).cancelNow({
      subscriptionId: SUBSCRIPTION_ID,
      idempotencyKey: "key-cancel",
    })
    expect(!result.ok && result.error).toEqual({
      code: "provider_error",
      message: "Stripe answered 400: Something else is wrong",
      status: 400,
    })
  })

  it("reports a server error without reading back, so the caller retries", async () => {
    const { calls, fetcher } = scripted([json({ error: { message: "Try again later" } }, 503)])
    const result = await billing({ fetch: fetcher }).cancelNow({
      subscriptionId: SUBSCRIPTION_ID,
      idempotencyKey: "key-cancel",
    })
    expect(!result.ok && result.error.status).toBe(503)
    expect(calls.length).toBe(1)
  })

  it("refuses a missing idempotency key or an ID that is not a subscription's, without calling Stripe", async () => {
    const { calls, fetcher } = fakeFetch(() => json({}))
    const provider = billing({ fetch: fetcher })
    for (
      const request of [
        { subscriptionId: SUBSCRIPTION_ID },
        { subscriptionId: "sub_1?prorate=true", idempotencyKey: "k" },
      ]
    ) {
      const result = await provider.cancelNow(request as never)
      expect(!result.ok && result.error.code).toBe("invalid_request")
    }
    expect(calls.length).toBe(0)
  })
})

describe("setCancelAtPeriodEnd", () => {
  it("schedules the end at the period's end, and takes it back, each with its idempotency key", async () => {
    const { calls, fetcher } = scripted([
      json(await recordedSubscription((object) => (object.cancel_at_period_end = true))),
      json(await recordedSubscription()),
    ])
    const provider = billing({ fetch: fetcher })
    const scheduled = await provider.setCancelAtPeriodEnd({
      subscriptionId: SUBSCRIPTION_ID,
      cancelAtPeriodEnd: true,
      idempotencyKey: "key-end",
    })
    const undone = await provider.setCancelAtPeriodEnd({
      subscriptionId: SUBSCRIPTION_ID,
      cancelAtPeriodEnd: false,
      idempotencyKey: "key-undo",
    })
    expect(scheduled.ok && scheduled.value.cancelAtPeriodEnd).toBe(true)
    expect(undone.ok && undone.value.cancelAtPeriodEnd).toBe(false)
    expect(calls.map((call) => [call.init.method, call.url, call.init.body])).toEqual([
      [
        "POST",
        `https://api.stripe.com/v1/subscriptions/${SUBSCRIPTION_ID}`,
        "cancel_at_period_end=true",
      ],
      [
        "POST",
        `https://api.stripe.com/v1/subscriptions/${SUBSCRIPTION_ID}`,
        "cancel_at_period_end=false",
      ],
    ])
    expect(calls.map((call) => call.init.headers))
      .toEqual([writeHeaders("key-end"), writeHeaders("key-undo")])
  })

  it("refuses a missing idempotency key or a flag that is not a boolean, without calling Stripe", async () => {
    const { calls, fetcher } = fakeFetch(() => json({}))
    const provider = billing({ fetch: fetcher })
    for (
      const request of [
        { subscriptionId: SUBSCRIPTION_ID, cancelAtPeriodEnd: true },
        { subscriptionId: SUBSCRIPTION_ID, cancelAtPeriodEnd: "true", idempotencyKey: "k" },
      ]
    ) {
      const result = await provider.setCancelAtPeriodEnd(request as never)
      expect(!result.ok && result.error.code).toBe("invalid_request")
    }
    expect(calls.length).toBe(0)
  })

  it("reports a 2xx answer that is not a subscription as malformed", async () => {
    const { fetcher } = scripted([json({ id: SUBSCRIPTION_ID })])
    const result = await billing({ fetch: fetcher }).setCancelAtPeriodEnd({
      subscriptionId: SUBSCRIPTION_ID,
      cancelAtPeriodEnd: true,
      idempotencyKey: "k",
    })
    expect(!result.ok && result.error.code).toBe("malformed_response")
  })
})

describe("plans sold monthly and yearly", () => {
  const MONTHLY = "price_1MowQULkdIwHu7ixraBm864M"
  const YEARLY = "price_pro_yearly_0000"
  const PERIOD_PLANS = [
    { planId: "pro", priceId: MONTHLY, period: BillingPeriod.Monthly },
    { planId: "pro", priceId: YEARLY, period: BillingPeriod.Yearly },
    { planId: "team", priceId: "price_team_0000" },
  ]
  const base = { secretKey: SECRET_KEY, webhookSecret: WEBHOOK_SECRET }
  const urls = { successUrl: "https://app.example.com/ok", cancelUrl: "https://app.example.com/no" }

  /** The subscription a signed `customer.subscription.created` for `priceId` parses to. */
  const subscriptionOn = async (priceId: string) => {
    const body = await editedFixture("customer.subscription.created", (object) => {
      const items = object.items as { data: { price: { id: string } }[] }
      items.data[0].price.id = priceId
    })
    const event = parsedEvent(
      await billing({ plans: PERIOD_PLANS }).parseEvent(body, {
        "Stripe-Signature": await stripeSignature(body),
      }),
    )
    return event && "subscription" in event ? event.subscription : undefined
  }

  it("accepts one plan listed once per period", () => {
    expect(() => createStripeBilling({ ...base, plans: PERIOD_PLANS })).not.toThrow()
  })

  it("refuses a plan listed twice for one period, or twice with a listing that has no period", () => {
    const monthly = { planId: "pro", priceId: MONTHLY, period: BillingPeriod.Monthly }
    const cases = [
      [monthly, { ...monthly, priceId: YEARLY }],
      [{ planId: "pro", priceId: MONTHLY }, { ...monthly, priceId: YEARLY }],
      [monthly, { planId: "pro", priceId: YEARLY }],
      [{ planId: "pro", priceId: MONTHLY }, { planId: "pro", priceId: YEARLY }],
    ]
    for (const plans of cases) {
      expect(() => createStripeBilling({ ...base, plans })).toThrow("plan pro is listed twice")
    }
  })

  it("refuses a price mapped to both periods, and a period that is no BillingPeriod", () => {
    expect(() =>
      createStripeBilling({
        ...base,
        plans: [PERIOD_PLANS[0], { ...PERIOD_PLANS[1], priceId: MONTHLY }],
      })
    ).toThrow("mapped to two plans")
    for (const period of [0, 3, "yearly"]) {
      expect(() =>
        createStripeBilling({
          ...base,
          plans: [{ planId: "pro", priceId: MONTHLY, period: period as BillingPeriod }],
        })
      ).toThrow("plan pro has an unknown period")
    }
  })

  it("bills the price of the period the checkout asks for", async () => {
    for (
      const [period, priceId] of [[BillingPeriod.Monthly, MONTHLY], [BillingPeriod.Yearly, YEARLY]]
    ) {
      const { calls, fetcher } = fakeFetch(() =>
        json({ id: "cs_test_1", url: "https://checkout.stripe.com/c/pay/cs_test_1" })
      )
      const result = await billing({ plans: PERIOD_PLANS, fetch: fetcher }).createCheckout({
        planId: "pro",
        period: period as BillingPeriod,
        ...urls,
      })
      expect(result.ok).toBe(true)
      expect(new URLSearchParams(String(calls[0].init.body)).get("line_items[0][price]"))
        .toBe(priceId)
    }
  })

  it("refuses a checkout without a period for a plan sold for two, without calling Stripe", async () => {
    const { calls, fetcher } = fakeFetch(() => json({}))
    const result = await billing({ plans: PERIOD_PLANS, fetch: fetcher }).createCheckout({
      planId: "pro",
      ...urls,
    })
    expect(result.ok === false && result.error.code).toBe("invalid_request")
    expect(calls.length).toBe(0)
  })

  it("refuses a period the plan is not listed for, or no BillingPeriod, without calling Stripe", async () => {
    const { calls, fetcher } = fakeFetch(() => json({}))
    const provider = billing({
      plans: [{ planId: "pro", priceId: MONTHLY, period: BillingPeriod.Monthly }, PERIOD_PLANS[2]],
      fetch: fetcher,
    })
    const yearly = await provider.createCheckout({
      planId: "pro",
      period: BillingPeriod.Yearly,
      ...urls,
    })
    expect(yearly.ok === false && yearly.error.code).toBe("unknown_plan")
    const team = await provider.createCheckout({
      planId: "team",
      period: BillingPeriod.Monthly,
      ...urls,
    })
    expect(team.ok === false && team.error.code).toBe("unknown_plan")
    const bogus = await provider.createCheckout({
      planId: "pro",
      period: 3 as BillingPeriod,
      ...urls,
    })
    expect(bogus.ok === false && bogus.error.code).toBe("invalid_request")
    expect(calls.length).toBe(0)
  })

  it("bills a plan listed once for its only period when the checkout names none", async () => {
    const { calls, fetcher } = fakeFetch(() =>
      json({ id: "cs_test_1", url: "https://checkout.stripe.com/c/pay/cs_test_1" })
    )
    const result = await billing({
      plans: [{ planId: "pro", priceId: YEARLY, period: BillingPeriod.Yearly }],
      fetch: fetcher,
    }).createCheckout({ planId: "pro", ...urls })
    expect(result.ok).toBe(true)
    expect(new URLSearchParams(String(calls[0].init.body)).get("line_items[0][price]"))
      .toBe(YEARLY)
  })

  it("reports the plan and period of the price Stripe reports on the subscription", async () => {
    expect(await subscriptionOn(YEARLY)).toMatchObject({
      planId: "pro",
      priceId: YEARLY,
      period: BillingPeriod.Yearly,
    })
    expect(await subscriptionOn(MONTHLY)).toMatchObject({
      planId: "pro",
      priceId: MONTHLY,
      period: BillingPeriod.Monthly,
    })
  })

  it("puts a subscription on an unknown price on no plan and no period", async () => {
    const subscription = await subscriptionOn("price_unmapped")
    expect(subscription).toMatchObject({ planId: null, priceId: "price_unmapped" })
    expect(subscription !== undefined && "period" in subscription).toBe(false)
  })

  it("reports no period for a price whose listing has none", async () => {
    const subscription = await subscriptionOn("price_team_0000")
    expect(subscription).toMatchObject({ planId: "team", priceId: "price_team_0000" })
    expect(subscription !== undefined && "period" in subscription).toBe(false)
  })

  it("reports the period on the subscription a quantity change answers", async () => {
    const yearly = await recordedSubscription((object) => {
      const items = object.items as { data: { price: { id: string } }[] }
      items.data[0].price.id = YEARLY
    })
    const { fetcher } = scripted([json(yearly), json(yearly)])
    const result = await billing({ plans: PERIOD_PLANS, fetch: fetcher }).updateQuantity({
      subscriptionId: SUBSCRIPTION_ID,
      quantity: 2,
    })
    expect(result.ok && result.value).toMatchObject({ planId: "pro", period: BillingPeriod.Yearly })
  })
})

const PRODUCTS = [
  { productId: "lifetime", priceId: "price_lifetime_0000" },
  { productId: "credits", priceId: "price_credits_0000" },
]
const PURCHASE_URLS = {
  successUrl: "https://app.example.com/ok",
  cancelUrl: "https://app.example.com/no",
}
const sessionAnswer = () =>
  json({ id: "cs_test_p", url: "https://checkout.stripe.com/c/pay/cs_test_p" })
const formEntries = (call: RecordedCall) => [...new URLSearchParams(String(call.init.body))]

describe("createPurchaseCheckout", () => {
  it("refuses to start with a product list it cannot sell from", () => {
    const base = { secretKey: SECRET_KEY, plans: PLANS }
    expect(() =>
      createStripeBilling({ ...base, products: [{ productId: "", priceId: "price_1" }] })
    )
      .toThrow("every product needs a productId")
    expect(() =>
      createStripeBilling({
        ...base,
        products: [{ productId: "x".repeat(201), priceId: "price_1" }],
      })
    ).toThrow("every product needs a productId")
    expect(() => createStripeBilling({ ...base, products: [{ productId: "a", priceId: "" }] }))
      .toThrow("product a needs a priceId")
    expect(() =>
      createStripeBilling({
        ...base,
        products: [PRODUCTS[0], { ...PRODUCTS[1], productId: "lifetime" }],
      })
    ).toThrow("product lifetime is listed twice")
    expect(() =>
      createStripeBilling({
        ...base,
        products: [PRODUCTS[0], { ...PRODUCTS[1], priceId: PRODUCTS[0].priceId }],
      })
    ).toThrow("mapped to two products")
  })

  it("posts a payment session with product and quantity in metadata", async () => {
    const { calls, fetcher } = fakeFetch(sessionAnswer)
    const result = await billing({ products: PRODUCTS, fetch: fetcher }).createPurchaseCheckout({
      productId: "credits",
      quantity: 3,
      ...PURCHASE_URLS,
      customerEmail: "jenny@example.com",
      reference: "acct_42",
      allowPromotionCodes: true,
      idempotencyKey: "purchase-acct_42-1",
    })
    expect(result).toEqual({
      ok: true,
      value: { id: "cs_test_p", url: "https://checkout.stripe.com/c/pay/cs_test_p" },
    })
    expect(calls[0].url).toBe("https://api.stripe.com/v1/checkout/sessions")
    expect(calls[0].init.headers).toEqual({
      Authorization: `Bearer ${SECRET_KEY}`,
      "Content-Type": "application/x-www-form-urlencoded",
      "Idempotency-Key": "purchase-acct_42-1",
      "Stripe-Version": STRIPE_API_VERSION,
    })
    expect(formEntries(calls[0])).toEqual([
      ["mode", "payment"],
      ["line_items[0][price]", "price_credits_0000"],
      ["line_items[0][quantity]", "3"],
      ["success_url", "https://app.example.com/ok"],
      ["cancel_url", "https://app.example.com/no"],
      ["customer_email", "jenny@example.com"],
      ["customer_creation", "always"],
      ["client_reference_id", "acct_42"],
      ["payment_intent_data[metadata][reference]", "acct_42"],
      ["metadata[spy4x_product_id]", "credits"],
      ["metadata[spy4x_quantity]", "3"],
      ["allow_promotion_codes", "true"],
    ])
  })

  it("bills an existing customer without creating one, one unit by default", async () => {
    const { calls, fetcher } = fakeFetch(sessionAnswer)
    await billing({ products: PRODUCTS, fetch: fetcher }).createPurchaseCheckout({
      productId: "lifetime",
      ...PURCHASE_URLS,
      customerId: "cus_1",
    })
    expect(formEntries(calls[0])).toEqual([
      ["mode", "payment"],
      ["line_items[0][price]", "price_lifetime_0000"],
      ["line_items[0][quantity]", "1"],
      ["success_url", "https://app.example.com/ok"],
      ["cancel_url", "https://app.example.com/no"],
      ["customer", "cus_1"],
      ["metadata[spy4x_product_id]", "lifetime"],
      ["metadata[spy4x_quantity]", "1"],
    ])
  })

  it("sends the Stripe Tax fields when asked, as a subscription checkout does", async () => {
    const { calls, fetcher } = fakeFetch(sessionAnswer)
    await billing({ products: PRODUCTS, fetch: fetcher }).createPurchaseCheckout({
      productId: "lifetime",
      ...PURCHASE_URLS,
      customerId: "cus_1",
      automaticTax: true,
    })
    expect(formEntries(calls[0]).slice(-5)).toEqual([
      ["automatic_tax[enabled]", "true"],
      ["billing_address_collection", "required"],
      ["tax_id_collection[enabled]", "true"],
      ["customer_update[address]", "auto"],
      ["customer_update[name]", "auto"],
    ])
  })

  it("refuses an unlisted product as unknown_plan without calling Stripe", async () => {
    const { calls, fetcher } = fakeFetch(sessionAnswer)
    const listed = await billing({ products: PRODUCTS, fetch: fetcher }).createPurchaseCheckout({
      productId: "enterprise",
      ...PURCHASE_URLS,
    })
    const none = await billing({ fetch: fetcher }).createPurchaseCheckout({
      productId: "lifetime",
      ...PURCHASE_URLS,
    })
    expect(listed.ok === false && listed.error.code).toBe("unknown_plan")
    expect(none.ok === false && none.error.code).toBe("unknown_plan")
    expect(calls.length).toBe(0)
  })

  it("refuses a bad URL, quantity or customer pair without calling Stripe", async () => {
    const { calls, fetcher } = fakeFetch(sessionAnswer)
    const provider = billing({ products: PRODUCTS, fetch: fetcher })
    const requests = [
      { productId: "lifetime", ...PURCHASE_URLS, successUrl: "/billing/done" },
      { productId: "lifetime", ...PURCHASE_URLS, quantity: 0 },
      { productId: "lifetime", ...PURCHASE_URLS, quantity: 1.5 },
      {
        productId: "lifetime",
        ...PURCHASE_URLS,
        customerId: "cus_1",
        customerEmail: "jenny@example.com",
      },
    ]
    for (const request of requests) {
      const result = await provider.createPurchaseCheckout(request)
      expect({ request, code: result.ok === false && result.error.code })
        .toEqual({ request, code: "invalid_request" })
    }
    expect(calls.length).toBe(0)
  })
})

describe("managedPayments", () => {
  const TAX_KEYS = [
    "automatic_tax[enabled]",
    "billing_address_collection",
    "tax_id_collection[enabled]",
    "customer_update[address]",
    "customer_update[name]",
  ]

  it("sends Managed Payments and no tax field on both checkouts", async () => {
    const { calls, fetcher } = fakeFetch(sessionAnswer)
    const provider = billing({ products: PRODUCTS, managedPayments: true, fetch: fetcher })
    const asked = { ...PURCHASE_URLS, customerId: "cus_1", automaticTax: true }
    await provider.createCheckout({ planId: "pro", ...asked })
    await provider.createPurchaseCheckout({ productId: "lifetime", ...asked })
    const sent = calls.map((call) => {
      const form = new URLSearchParams(String(call.init.body))
      return {
        mode: form.get("mode"),
        managed: form.getAll("managed_payments[enabled]"),
        tax: TAX_KEYS.filter((key) => form.has(key)),
      }
    })
    expect(sent).toEqual([
      { mode: "subscription", managed: ["true"], tax: [] },
      { mode: "payment", managed: ["true"], tax: [] },
    ])
  })

  it("sends no managed_payments field when the option is off", async () => {
    const { calls, fetcher } = fakeFetch(sessionAnswer)
    const provider = billing({ products: PRODUCTS, managedPayments: false, fetch: fetcher })
    await provider.createCheckout({ planId: "pro", ...PURCHASE_URLS })
    await provider.createPurchaseCheckout({ productId: "lifetime", ...PURCHASE_URLS })
    expect(
      calls.map((call) =>
        new URLSearchParams(String(call.init.body)).has("managed_payments[enabled]")
      ),
    )
      .toEqual([false, false])
  })
})

describe("parseEvent: one-time purchases", () => {
  const parse = async (
    name: string,
    edit: (object: Record<string, unknown>) => void = () => {},
  ) => {
    const body = await editedFixture(name, edit)
    return await billing().parseEvent(body, { "Stripe-Signature": await stripeSignature(body) })
  }

  it("maps a paid checkout.session.completed to PurchaseCompleted", async () => {
    const { body, headers } = await signedFixture("checkout.session.completed")
    expect(parsedEvent(await billing().parseEvent(body, headers))).toEqual({
      id: "evt_1MtHbFLkdIwHu7ixcs000001",
      type: BillingEventType.PurchaseCompleted,
      occurredAt: new Date(1680644470 * 1000),
      purchase: {
        checkoutId: "cs_test_a1b2c3d4e5f6g7h8i9j0",
        productId: "lifetime",
        quantity: 1,
        customerId: "cus_Na6dX7aXxi11N4",
        paymentId: "pi_3MtwBwLkdIwHu7ix28a3tqPa",
        reference: "account_42",
        amount: 4900,
        currency: "EUR",
        decimals: 2,
      },
    })
  })

  it("maps a session that needed no payment to a purchase of 0", async () => {
    const event = parsedEvent(
      await parse("checkout.session.completed", (object) => {
        object.payment_status = "no_payment_required"
        object.amount_total = 0
        object.payment_intent = null
      }),
    )
    expect(event?.type === BillingEventType.PurchaseCompleted && event.purchase)
      .toMatchObject({ amount: 0, paymentId: null, productId: "lifetime" })
  })

  it("parses a completed session still unpaid, a delayed payment method, to null", async () => {
    const result = await parse("checkout.session.completed", (object) => {
      object.payment_status = "unpaid"
    })
    expect(result).toEqual({ ok: true, event: null })
  })

  it("parses a completed subscription-mode session to null", async () => {
    const result = await parse("checkout.session.completed", (object) => {
      object.mode = "subscription"
      object.subscription = "sub_1MowQVLkdIwHu7ixeRlqHVzs"
    })
    expect(result).toEqual({ ok: true, event: null })
  })

  it("maps checkout.session.async_payment_succeeded to PurchaseCompleted", async () => {
    const { body, headers } = await signedFixture("checkout.session.async_payment_succeeded")
    const event = parsedEvent(await billing().parseEvent(body, headers))
    expect(event).toEqual({
      id: "evt_1MtHbFLkdIwHu7ixcs000002",
      type: BillingEventType.PurchaseCompleted,
      occurredAt: new Date(1680817270 * 1000),
      purchase: {
        checkoutId: "cs_test_b1c2d3e4f5g6h7i8j9k0",
        productId: "credits",
        quantity: 2,
        customerId: "cus_NffrFeUfNV2Hib",
        paymentId: "pi_3MtwBwLkdIwHu7ix0sepa001",
        reference: "account_43",
        amount: 9800,
        currency: "EUR",
        decimals: 2,
      },
    })
  })

  it("parses checkout.session.async_payment_failed to null", async () => {
    const { body, headers } = await signedFixture("checkout.session.async_payment_failed")
    expect(await billing().parseEvent(body, headers)).toEqual({ ok: true, event: null })
  })

  it("ignores paid sessions without spy4x_product_id even with product_id", async () => {
    const cases = [
      undefined,
      null,
      {},
      { product_id: "lifetime" },
      { product_id: "lifetime", quantity: "1" },
    ]
    for (const metadata of cases) {
      const result = await parse("checkout.session.completed", (object) => {
        object.metadata = metadata
      })
      expect({ metadata, result }).toEqual({ metadata, result: { ok: true, event: null } })
    }
  })

  it("reports the product ID from metadata even when it is no longer configured", async () => {
    const event = parsedEvent(
      await parse("checkout.session.completed", (object) => {
        object.metadata = { spy4x_product_id: "retired", spy4x_quantity: "1" }
      }),
    )
    expect(event?.type === BillingEventType.PurchaseCompleted && event.purchase.productId)
      .toBe("retired")
  })

  it("accepts a 200-character product ID and the largest safe quantity", async () => {
    const productId = "x".repeat(200)
    const quantity = Number.MAX_SAFE_INTEGER
    const event = parsedEvent(
      await parse("checkout.session.completed", (object) => {
        object.metadata = { spy4x_product_id: productId, spy4x_quantity: String(quantity) }
      }),
    )
    expect(event?.type === BillingEventType.PurchaseCompleted && event.purchase)
      .toMatchObject({ productId, quantity })
  })

  it("refuses a purchase with bad metadata or a missing field as malformed", async () => {
    const edits: Record<string, (object: Record<string, unknown>) => void> = {
      "quantity 0": (object) =>
        object.metadata = { spy4x_product_id: "lifetime", spy4x_quantity: "0", quantity: "1" },
      "quantity 1.5": (object) =>
        object.metadata = { spy4x_product_id: "lifetime", spy4x_quantity: "1.5" },
      "unsafe quantity": (object) =>
        object.metadata = { spy4x_product_id: "lifetime", spy4x_quantity: "9007199254740992" },
      "quantity missing": (object) => object.metadata = { spy4x_product_id: "lifetime" },
      "bare quantity": (object) =>
        object.metadata = { spy4x_product_id: "lifetime", quantity: "1" },
      "empty product": (object) => object.metadata = { spy4x_product_id: "", spy4x_quantity: "1" },
      "product over 200": (object) =>
        object.metadata = { spy4x_product_id: "x".repeat(201), spy4x_quantity: "1" },
      "no id": (object) => delete object.id,
      "no currency": (object) => delete object.currency,
      "no amount_total": (object) => delete object.amount_total,
    }
    for (const [name, edit] of Object.entries(edits)) {
      const result = await parse("checkout.session.completed", edit)
      expect({ name, reason: result.ok === false && result.reason })
        .toEqual({ name, reason: "malformed_payload" })
    }
  })

  it("refuses a purchase event from an endpoint on another major release", async () => {
    const event = JSON.parse(new TextDecoder().decode(await fixture("checkout.session.completed")))
    event.api_version = "2025-03-31.basil"
    const body = new TextEncoder().encode(JSON.stringify(event))
    const result = await billing().parseEvent(body, {
      "Stripe-Signature": await stripeSignature(body),
    })
    expect(result.ok === false && result.reason).toBe("unsupported_api_version")
  })
})

describe("parseEvent: disputes", () => {
  const dispute = {
    id: "du_1",
    charge: "ch_1",
    payment_intent: "pi_1",
    amount: 1500,
    currency: "eur",
    status: "needs_response",
    evidence_details: { due_by: 1800100000 },
  }
  const event = {
    id: "evt_1",
    type: "charge.dispute.created",
    created: 1800000000,
    api_version: STRIPE_API_VERSION,
    data: { object: dispute },
  }
  const encode = (value: unknown) => new TextEncoder().encode(JSON.stringify(value))
  const provider = billing()
  const parse = async (value: unknown) => {
    const body = encode(value)
    return await provider.parseEvent(body, { "Stripe-Signature": await stripeSignature(body) })
  }
  const expected = {
    id: "evt_1",
    occurredAt: new Date(1800000000000),
    phase: "created",
    disputeId: "du_1",
    chargeId: "ch_1",
    paymentIntentId: "pi_1",
    status: "needs_response",
    evidenceDueBy: new Date(1800100000000),
    disputedAmount: { amount: 1500, currency: "EUR", decimals: 2 },
  }

  it("returns the same created dispute on each signed delivery", async () => {
    for (let delivery = 0; delivery < 2; delivery++) {
      expect(await parse(event)).toEqual({ ok: true, event: null, dispute: expected })
    }
  })

  it("reads expanded references on a closed dispute", async () => {
    const object = {
      ...dispute,
      charge: { id: "ch_2" },
      payment_intent: { id: "pi_2" },
      status: "won",
      evidence_details: { due_by: null },
    }
    expect(await parse({ ...event, type: "charge.dispute.closed", data: { object } })).toEqual({
      ok: true,
      event: null,
      dispute: {
        ...expected,
        phase: "closed",
        status: "won",
        chargeId: "ch_2",
        paymentIntentId: "pi_2",
        evidenceDueBy: null,
      },
    })
  })

  for (const missing of [null, undefined]) {
    it(`accepts intent and deadline set to ${missing}`, async () => {
      const object = { ...dispute, payment_intent: missing, evidence_details: { due_by: missing } }
      expect(await parse({ ...event, data: { object } })).toEqual({
        ok: true,
        event: null,
        dispute: { ...expected, paymentIntentId: null, evidenceDueBy: null },
      })
    })
  }

  for (
    const disputedAmount of [
      { amount: 0, currency: "EUR", decimals: 2 },
      { amount: 500, currency: "JPY", decimals: 0 },
      { amount: 1500, currency: "KWD", decimals: 3 },
    ]
  ) {
    const { amount, currency, decimals } = disputedAmount
    it(`reads a disputed ${amount} ${currency} with ${decimals} decimals`, async () => {
      const object = { ...dispute, amount, currency: currency.toLowerCase() }
      expect(await parse({ ...event, data: { object } }))
        .toEqual({ ok: true, event: null, dispute: { ...expected, disputedAmount } })
    })
  }

  const personal: Record<string, [Record<string, unknown>, string]> = {
    "an expanded intent": [
      { payment_intent: { id: "", receipt_email: "jane@example.com" } },
      "payment_intent",
    ],
    "an expanded charge": [
      { charge: { id: "jane@example.com", receipt_email: "jane@example.com" } },
      "charge.id",
    ],
  }
  for (const [name, [fields, field]] of Object.entries(personal)) {
    it(`names the field but no value when it refuses a dispute with ${name}`, async () => {
      expect(await parse({ ...event, data: { object: { ...dispute, ...fields } } })).toEqual({
        ok: false,
        reason: "malformed_payload",
        message: `charge.dispute.created: missing or invalid ${field}`,
      })
    })
  }

  const unreadableAmount = {
    "no amount": { amount: undefined },
    "a null amount": { amount: null },
    "a fractional amount": { amount: 15.5 },
    "a text amount": { amount: "1500" },
    "a negative amount": { amount: -1 },
    "an amount past the safe integers": { amount: 9007199254740992 },
    "no currency": { currency: undefined },
    "a null currency": { currency: null },
    "a currency that is not three letters": { currency: "eu1" },
    "a currency that is too long": { currency: "euro" },
  }
  for (const [name, fields] of Object.entries(unreadableAmount)) {
    it(`still reports a dispute with ${name}, with a null disputed amount`, async () => {
      expect(await parse({ ...event, data: { object: { ...dispute, ...fields } } })).toEqual({
        ok: true,
        event: null,
        dispute: { ...expected, disputedAmount: null },
      })
    })
  }

  const invalid = {
    "empty id": { id: "" },
    "missing charge": { charge: undefined },
    "empty charge": { charge: "" },
    "invalid charge": { charge: { id: "" } },
    "invalid intent": { payment_intent: {} },
    "empty intent": { payment_intent: "" },
    "empty status": { status: "" },
    "invalid evidence": { evidence_details: "bad" },
    "negative deadline": { evidence_details: { due_by: -1 } },
    "fractional deadline": { evidence_details: { due_by: 1.5 } },
    "out-of-range deadline": { evidence_details: { due_by: 8640000000001 } },
  }
  for (const [name, fields] of Object.entries(invalid)) {
    it(`rejects a dispute with ${name}`, async () => {
      const result = await parse({ ...event, data: { object: { ...dispute, ...fields } } })
      expect(result.ok === false && result.reason).toBe("malformed_payload")
    })
  }

  for (const fields of [{ id: "" }, { created: 8640000000001 }, { created: 1.5 }]) {
    it(`rejects a malformed dispute envelope ${JSON.stringify(fields)}`, async () => {
      const result = await parse({ ...event, ...fields })
      expect(result.ok === false && result.reason).toBe("malformed_payload")
    })
  }

  for (const api_version of ["2020-08-27", undefined]) {
    it(`rejects dispute API version ${api_version}`, async () => {
      const result = await parse({ ...event, api_version })
      expect(result.ok === false && result.reason).toBe("unsupported_api_version")
    })
  }

  it("refuses unsigned disputes", async () => {
    const result = await provider.parseEvent(encode(event), {})
    expect(result.ok === false && result.reason).toBe("missing_signature")
  })

  it("ignores dispute updates even without a version", async () => {
    expect(await parse({ ...event, type: "charge.dispute.updated", api_version: undefined }))
      .toEqual({ ok: true, event: null })
  })
})

describe("parseEvent: refunds", () => {
  const parse = async (edit: (charge: Record<string, unknown>) => void) => {
    const body = await editedFixture("charge.refunded", edit)
    return await billing().parseEvent(body, { "Stripe-Signature": await stripeSignature(body) })
  }

  const refundOf = async (edit: (charge: Record<string, unknown>) => void) => {
    const event = parsedEvent(await parse(edit))
    if (event?.type !== BillingEventType.PaymentRefunded) throw new Error("expected a refund")
    return event.refund
  }

  it("maps a fully refunded charge.refunded to PaymentRefunded", async () => {
    const { body, headers } = await signedFixture("charge.refunded")
    expect(parsedEvent(await billing().parseEvent(body, headers))).toEqual({
      id: "evt_1MtHbFLkdIwHu7ixrf000001",
      type: BillingEventType.PaymentRefunded,
      occurredAt: new Date(1680730870 * 1000),
      refund: {
        paymentId: "pi_3MtwBwLkdIwHu7ix28a3tqPa",
        customerId: "cus_Na6dX7aXxi11N4",
        amount: 4900,
        amountRefunded: 4900,
        refunded: true,
        currency: "EUR",
        decimals: 2,
      },
    })
  })

  it("reports a partial refund as not refunded in full", async () => {
    const refund = await refundOf((charge) => {
      charge.amount_refunded = 1000
      charge.refunded = false
    })
    expect(refund).toMatchObject({ amount: 4900, amountRefunded: 1000, refunded: false })
  })

  it("names a charge without a payment intent by its charge id", async () => {
    const refund = await refundOf((charge) => {
      charge.payment_intent = null
      charge.customer = null
    })
    expect(refund).toMatchObject({ paymentId: "ch_3MtwBwLkdIwHu7ix0ref0001", customerId: null })
  })

  it("carries the decimals of a zero-decimal currency", async () => {
    const refund = await refundOf((charge) => charge.currency = "jpy")
    expect(refund).toMatchObject({ currency: "JPY", decimals: 0 })
  })

  it("refuses a charge with a missing or bad field as malformed", async () => {
    const edits: Record<string, (charge: Record<string, unknown>) => void> = {
      "no id": (charge) => delete charge.id,
      "no customer": (charge) => delete charge.customer,
      "no payment_intent": (charge) => delete charge.payment_intent,
      "empty payment_intent": (charge) => charge.payment_intent = "",
      "no amount": (charge) => delete charge.amount,
      "negative amount_refunded": (charge) => charge.amount_refunded = -1,
      "fractional amount_refunded": (charge) => charge.amount_refunded = 1.5,
      "no refunded": (charge) => delete charge.refunded,
      "no currency": (charge) => delete charge.currency,
    }
    for (const [name, edit] of Object.entries(edits)) {
      const result = await parse(edit)
      expect({ name, reason: result.ok === false && result.reason })
        .toEqual({ name, reason: "malformed_payload" })
    }
  })

  it("refuses a refund event from an endpoint on another major release", async () => {
    const event = JSON.parse(new TextDecoder().decode(await fixture("charge.refunded")))
    event.api_version = "2025-03-31.basil"
    const body = new TextEncoder().encode(JSON.stringify(event))
    const result = await billing().parseEvent(body, {
      "Stripe-Signature": await stripeSignature(body),
    })
    expect(result.ok === false && result.reason).toBe("unsupported_api_version")
  })
})

describe("parseEvent: failed refunds", () => {
  const refund = {
    id: "re_1",
    amount: 1500,
    currency: "eur",
    payment_intent: "pi_1",
    charge: "ch_1",
    status: "failed",
  }
  const event = {
    id: "evt_1",
    type: "refund.failed",
    created: 1800000000,
    api_version: STRIPE_API_VERSION,
    data: { object: refund },
  }
  const encode = (value: unknown) => new TextEncoder().encode(JSON.stringify(value))
  const provider = billing()
  const parse = async (value: unknown) => {
    const body = encode(value)
    return await provider.parseEvent(body, { "Stripe-Signature": await stripeSignature(body) })
  }
  const parseRefund = (fields: Record<string, unknown>) =>
    parse({ ...event, data: { object: { ...refund, ...fields } } })
  const expected = {
    id: "evt_1",
    occurredAt: new Date(1800000000000),
    refundId: "re_1",
    paymentId: "pi_1",
    amount: 1500,
    currency: "EUR",
    decimals: 2,
  }

  it("returns the same failed refund on each signed delivery", async () => {
    for (let delivery = 0; delivery < 2; delivery++) {
      expect(await parse(event)).toEqual({ ok: true, event: null, refundFailure: expected })
    }
  })

  const payments: Record<string, [Record<string, unknown>, string | null]> = {
    "an expanded payment intent": [{ payment_intent: { id: "pi_2" } }, "pi_2"],
    "an expanded charge and a null intent": [
      { payment_intent: null, charge: { id: "ch_2" } },
      "ch_2",
    ],
    "a charge and a null intent": [{ payment_intent: null }, "ch_1"],
    "a charge and no intent": [{ payment_intent: undefined }, "ch_1"],
    "a null intent and a null charge": [{ payment_intent: null, charge: null }, null],
    "no intent and no charge": [{ payment_intent: undefined, charge: undefined }, null],
  }
  for (const [name, [fields, paymentId]] of Object.entries(payments)) {
    it(`gives payment ${paymentId} for a failed refund with ${name}`, async () => {
      expect(await parseRefund(fields))
        .toEqual({ ok: true, event: null, refundFailure: { ...expected, paymentId } })
    })
  }

  it("gives the failed refund's own amount, in yen with no decimals", async () => {
    expect(await parseRefund({ amount: 500, currency: "jpy" })).toEqual({
      ok: true,
      event: null,
      refundFailure: { ...expected, amount: 500, currency: "JPY", decimals: 0 },
    })
  })

  it("names the payment as charge.refunded does, with and without an intent", async () => {
    for (const payment_intent of ["pi_1", null]) {
      const object = {
        id: "ch_1",
        customer: null,
        payment_intent,
        amount: 4900,
        amount_refunded: 1500,
        refunded: false,
        currency: "eur",
      }
      const refunded = parsedEvent(
        await parse({ ...event, type: "charge.refunded", data: { object } }),
      )
      if (refunded?.type !== BillingEventType.PaymentRefunded) throw new Error("expected a refund")
      const failed = await parseRefund({ payment_intent })
      expect(failed.ok && failed.refundFailure?.paymentId).toBe(refunded.refund.paymentId)
    }
  })

  it("names the field but no value when it refuses an expanded charge", async () => {
    const charge = { id: "", billing_details: { email: "jane@example.com" } }
    expect(await parseRefund({ charge })).toEqual({
      ok: false,
      reason: "malformed_payload",
      message: "refund.failed: missing or invalid charge",
    })
  })

  const invalid = {
    "no id": { id: undefined },
    "an empty id": { id: "" },
    "an id with a slash": { id: "re/1" },
    "no amount": { amount: undefined },
    "a negative amount": { amount: -1 },
    "a fractional amount": { amount: 15.5 },
    "an amount past the safe integers": { amount: 9007199254740992 },
    "no currency": { currency: undefined },
    "an empty currency": { currency: "" },
    "a currency that is not three letters": { currency: "eu1" },
    "an intent without an id": { payment_intent: {} },
    "an empty intent": { payment_intent: "" },
    "a charge without an id": { charge: {} },
    "an empty charge": { charge: "" },
  }
  for (const [name, fields] of Object.entries(invalid)) {
    it(`rejects a failed refund with ${name}`, async () => {
      const result = await parseRefund(fields)
      expect(result.ok === false && result.reason).toBe("malformed_payload")
    })
  }

  for (const api_version of ["2025-03-31.basil", undefined]) {
    it(`rejects a failed refund on API version ${api_version}`, async () => {
      const result = await parse({ ...event, api_version })
      expect(result.ok === false && result.reason).toBe("unsupported_api_version")
    })
  }

  it("refuses a failed refund that is unsigned or changed after signing", async () => {
    const unsigned = await provider.parseEvent(encode(event), {})
    expect(unsigned.ok === false && unsigned.reason).toBe("missing_signature")
    const signature = await stripeSignature(encode(event))
    const changed = encode({ ...event, data: { object: { ...refund, amount: 1 } } })
    const tampered = await provider.parseEvent(changed, { "Stripe-Signature": signature })
    expect(tampered.ok === false && tampered.reason).toBe("signature_mismatch")
  })

  for (const type of ["refund.updated", "refund.created"]) {
    it(`ignores ${type} even without a version`, async () => {
      expect(await parse({ ...event, type, api_version: undefined }))
        .toEqual({ ok: true, event: null })
    })
  }

  it("reports no failed refund for charge.refunded", async () => {
    const { body, headers } = await signedFixture("charge.refunded")
    const result = await provider.parseEvent(body, headers)
    expect(parsedEvent(result)?.type).toBe(BillingEventType.PaymentRefunded)
    expect("refundFailure" in result).toBe(false)
  })

  it("leaves an app's exhaustive switch over billing events compiling", async () => {
    // Fails the type check when `BillingEventType` gains a member, as a new `BillingEvent` needs.
    const handledBy = (type: BillingEventType): string => {
      switch (type) {
        case BillingEventType.SubscriptionCreated:
        case BillingEventType.SubscriptionUpdated:
        case BillingEventType.SubscriptionCanceled:
          return "subscription"
        case BillingEventType.PaymentSucceeded:
        case BillingEventType.PaymentFailed:
          return "payment"
        case BillingEventType.PurchaseCompleted:
          return "purchase"
        case BillingEventType.PaymentRefunded:
          return "refund"
        default: {
          const unknown: never = type
          return unknown
        }
      }
    }
    const failed = parsedEvent(await parse(event))
    expect(failed === null ? "ignored" : handledBy(failed.type)).toBe("ignored")
  })
})

describe("offer prices", () => {
  const MONTHLY = "price_pro_monthly_0000"
  const YEARLY = "price_pro_yearly_0000"
  const FOUNDING_MONTHLY = "price_pro_founding_monthly_0000"
  const FOUNDING_YEARLY = "price_pro_founding_yearly_0000"
  const REGULAR = [
    { planId: "pro", priceId: MONTHLY, period: BillingPeriod.Monthly },
    { planId: "pro", priceId: YEARLY, period: BillingPeriod.Yearly },
  ]
  const OFFER = [
    { planId: "pro", priceId: FOUNDING_MONTHLY, period: BillingPeriod.Monthly, offer: "founding" },
    { planId: "pro", priceId: FOUNDING_YEARLY, period: BillingPeriod.Yearly, offer: "founding" },
  ]
  const request = {
    planId: "pro",
    successUrl: "https://app.example.com/ok",
    cancelUrl: "https://app.example.com/no",
  }

  it("bills each period's offer price for the offer and the regular price without it", async () => {
    const { calls, fetcher } = fakeFetch(sessionAnswer)
    const provider = billing({ plans: [...OFFER, ...REGULAR], fetch: fetcher })
    for (const period of [BillingPeriod.Monthly, BillingPeriod.Yearly]) {
      await provider.createCheckout({ ...request, period })
      await provider.createCheckout({ ...request, period, offer: "founding" })
    }
    expect(calls.map((call) => formEntries(call)[1][1]))
      .toEqual([MONTHLY, FOUNDING_MONTHLY, YEARLY, FOUNDING_YEARLY])
  })

  it("answers unknown_plan for a missing offer and never bills the regular price", async () => {
    const { calls, fetcher } = fakeFetch(sessionAnswer)
    const provider = billing({ plans: [...REGULAR, OFFER[0]], fetch: fetcher })
    for (
      const missing of [
        { period: BillingPeriod.Monthly, offer: "launch" },
        { period: BillingPeriod.Yearly, offer: "founding" },
        { offer: "launch" },
      ]
    ) {
      const result = await provider.createCheckout({ ...request, ...missing })
      expect(!result.ok && result.error.code).toBe("unknown_plan")
    }
    expect(calls.length).toBe(0)
  })

  it("never bills an offer price to a request without an offer", async () => {
    const { calls, fetcher } = fakeFetch(sessionAnswer)
    const provider = billing({ plans: [OFFER[0]], fetch: fetcher })
    for (const extra of [{}, { period: BillingPeriod.Monthly }]) {
      const result = await provider.createCheckout({ ...request, ...extra })
      expect(!result.ok && result.error.code).toBe("unknown_plan")
    }
    expect(calls.length).toBe(0)
  })

  it("refuses a plan listed twice for one offer and period", () => {
    expect(() => billing({ plans: [...OFFER, { ...OFFER[0], priceId: "price_other" }] }))
      .toThrow("plan pro is listed twice for one period")
  })

  it("refuses one price on a regular and an offer listing", () => {
    expect(() => billing({ plans: [...REGULAR, { ...OFFER[0], priceId: MONTHLY }] }))
      .toThrow("mapped to two plans")
  })

  it("refuses to start with an offer that is empty, over 200 characters or not a string", () => {
    for (const offer of ["", "x".repeat(201), 1 as unknown as string]) {
      expect(() => billing({ plans: [{ ...OFFER[0], offer }] }))
        .toThrow("plan pro needs an offer of 1 to 200 characters")
    }
    expect(() => billing({ plans: [{ ...OFFER[0], offer: "x".repeat(200) }] })).not.toThrow()
  })

  it("reports the offer and period of the price a webhook's subscription bills", async () => {
    const body = await editedFixture("customer.subscription.created", (object) => {
      const items = object.items as { data: { price: { id: string } }[] }
      items.data[0].price.id = FOUNDING_YEARLY
    })
    const event = parsedEvent(
      await billing({ plans: [...REGULAR, ...OFFER] }).parseEvent(body, {
        "Stripe-Signature": await stripeSignature(body),
      }),
    )
    expect(event && "subscription" in event && event.subscription).toMatchObject({
      planId: "pro",
      offer: "founding",
      period: BillingPeriod.Yearly,
    })
  })
})

describe("createCheckout with expiresAt", () => {
  const request = { planId: "pro", ...PURCHASE_URLS }

  it("sends expires_at in whole seconds, rounded down", async () => {
    const { calls, fetcher } = fakeFetch(sessionAnswer)
    await billing({ fetch: fetcher }).createCheckout({
      ...request,
      expiresAt: new Date(1_800_001_800_999),
    })
    expect(formEntries(calls[0]).filter(([key]) => key === "expires_at"))
      .toEqual([["expires_at", "1800001800"]])
  })

  it("refuses an invalid date without calling Stripe", async () => {
    const { calls, fetcher } = fakeFetch(sessionAnswer)
    const result = await billing({ fetch: fetcher }).createCheckout({
      ...request,
      expiresAt: new Date("never"),
    })
    expect(!result.ok && result.error.code).toBe("invalid_request")
    expect(calls.length).toBe(0)
  })
})

describe("readCharge", () => {
  const chargeId = "ch_3MmlLrLkdIwHu7ix0snN0B15"
  const read = async (edit?: (object: Record<string, unknown>) => void) => {
    const { fetcher } = scripted([json(await cardCharge(edit))])
    return await billing({ fetch: fetcher }).readCharge({ chargeId })
  }
  const charge = {
    id: chargeId,
    customerId: "cus_NffrFeUfNV2Hib",
    createdAt: new Date(1_799_000_000_000),
  }

  it("reads the charge's customer and creation time with one plain GET", async () => {
    const { calls, fetcher } = scripted([json(await cardCharge())])
    const result = await billing({ fetch: fetcher }).readCharge({ chargeId })
    expect(result).toEqual({ ok: true, value: charge })
    expect(calls.map((call) => [call.init.method, call.url])).toEqual([
      ["GET", `https://api.stripe.com/v1/charges/${chargeId}`],
    ])
    expect(calls[0].init.body).toBe(undefined)
    expect(calls[0].init.headers).toEqual(READ_HEADERS)
  })

  it("reads the ID of an expanded customer", async () => {
    const result = await read((object) => (object.customer = { id: "cus_2", object: "customer" }))
    expect(result).toEqual({ ok: true, value: { ...charge, customerId: "cus_2" } })
  })

  it("answers a null customer for a charge that has none", async () => {
    const result = await read((object) => (object.customer = null))
    expect(result).toEqual({ ok: true, value: { ...charge, customerId: null } })
  })

  it("does not require the ch_ prefix", async () => {
    const { calls, fetcher } = scripted([
      json(await cardCharge((object) => (object.id = "py_1"))),
    ])
    const result = await billing({ fetch: fetcher }).readCharge({ chargeId: "py_1" })
    expect(result).toEqual({ ok: true, value: { ...charge, id: "py_1" } })
    expect(calls.map((call) => call.url)).toEqual(["https://api.stripe.com/v1/charges/py_1"])
  })

  const malformed: Record<string, (object: Record<string, unknown>) => void> = {
    "no customer key": (object) => delete object.customer,
    "an empty customer": (object) => (object.customer = ""),
    "another charge's ID": (object) => (object.id = "ch_other"),
    "no ID": (object) => delete object.id,
    "no creation time": (object) => delete object.created,
    "a null creation time": (object) => (object.created = null),
    "a fractional creation time": (object) => (object.created = 1.5),
    "a negative creation time": (object) => (object.created = -1),
    "a creation time past the last date": (object) => (object.created = 8640000000001),
  }
  for (const [name, edit] of Object.entries(malformed)) {
    it(`refuses an answer with ${name} as malformed`, async () => {
      const result = await read(edit)
      expect(!result.ok && result.error.code).toBe("malformed_response")
    })
  }

  const expanded = { id: "", email: "jane@example.com", name: "Jane Doe" }
  const refused: Record<string, [Record<string, unknown>, string]> = {
    "an expanded customer": [{ customer: expanded }, "customer"],
    "an email as the customer": [{ customer: "jane@example.com" }, "customer"],
    "two refused fields": [{ customer: expanded, created: -1 }, "created, customer"],
  }
  for (const [name, [fields, named]] of Object.entries(refused)) {
    it(`names the refused fields but no value for ${name}`, async () => {
      expect(await read((object) => Object.assign(object, fields))).toEqual({
        ok: false,
        error: {
          code: "malformed_response",
          message: `Stripe's charge: missing or invalid ${named}`,
          status: null,
        },
      })
    })
  }

  for (const answer of ["jane@example.com", null]) {
    it(`refuses the answer ${JSON.stringify(answer)} as not an object`, async () => {
      const { fetcher } = scripted([json(answer)])
      expect(await billing({ fetch: fetcher }).readCharge({ chargeId })).toEqual({
        ok: false,
        error: {
          code: "malformed_response",
          message: "Stripe's charge: not an object",
          status: null,
        },
      })
    })
  }

  for (const id of ["", "pi_1", "ch_1/refunds", "ch_1?expand[]=customer", "ch-1", ".."]) {
    it(`refuses the ID ${JSON.stringify(id)} without calling Stripe`, async () => {
      const { calls, fetcher } = fakeFetch(() => json({}))
      const result = await billing({ fetch: fetcher }).readCharge({ chargeId: id })
      expect(!result.ok && result.error.code).toBe("invalid_request")
      expect(calls.length).toBe(0)
    })
  }

  for (const status of [404, 500]) {
    it(`reports Stripe's ${status} as a provider error with its status`, async () => {
      const { fetcher } = scripted([json({ error: { message: "refused" } }, status)])
      expect(await billing({ fetch: fetcher }).readCharge({ chargeId })).toEqual({
        ok: false,
        error: { code: "provider_error", message: `Stripe answered ${status}: refused`, status },
      })
    })
  }

  it("reports a failed connection as a network error with no status", async () => {
    const result = await billing({
      fetch: (() => Promise.reject(new TypeError("connection refused"))) as typeof fetch,
    }).readCharge({ chargeId })
    expect(result).toEqual({
      ok: false,
      error: {
        code: "network_error",
        message: "request to Stripe failed: connection refused",
        status: null,
      },
    })
  })
})

describe("readCheckout", () => {
  const checkoutId = "cs_test_1"
  const session = (status: unknown, subscription: string | null = null) => ({
    id: checkoutId,
    status,
    subscription,
    url: "https://checkout.stripe.com/c/pay/cs_test_1",
    customer_details: { email: "buyer@example.com" },
  })

  it("answers only the session's ID, status and subscription, from a plain GET", async () => {
    for (
      const [status, subscription, expected] of [
        ["open", null, CheckoutStatus.Open],
        ["complete", SUBSCRIPTION_ID, CheckoutStatus.Complete],
        ["expired", null, CheckoutStatus.Expired],
      ] as const
    ) {
      const { calls, fetcher } = scripted([json(session(status, subscription))])
      const result = await billing({ fetch: fetcher }).readCheckout({ checkoutId })
      expect(result).toStrictEqual({
        ok: true,
        value: { id: checkoutId, status: expected, subscriptionId: subscription },
      })
      expect(calls.map((call) => [call.init.method, call.url])).toEqual([[
        "GET",
        `https://api.stripe.com/v1/checkout/sessions/${checkoutId}`,
      ]])
      expect(calls[0].init.headers).toEqual(READ_HEADERS)
    }
  })

  it("refuses an ID that could leave the URL path, or none, without calling Stripe", async () => {
    const { calls, fetcher } = fakeFetch(() => json(session("open")))
    const provider = billing({ fetch: fetcher })
    for (const bad of ["cs_1/expire", "cs_1?expand[]=customer", "..", ""]) {
      const result = await provider.readCheckout({ checkoutId: bad })
      expect(!result.ok && result.error.code).toBe("invalid_request")
    }
    expect(calls.length).toBe(0)
  })

  it("refuses an unknown or null status, or an answer without a subscription field", async () => {
    for (
      const answer of [
        session("paused"),
        session("toString"),
        session(null),
        { id: checkoutId, status: "open" },
      ]
    ) {
      const { fetcher } = scripted([json(answer)])
      const result = await billing({ fetch: fetcher }).readCheckout({ checkoutId })
      expect(!result.ok && result.error.code).toBe("malformed_response")
    }
  })

  it("refuses another session's answer", async () => {
    const { fetcher } = scripted([json(session("expired"))])
    const result = await billing({ fetch: fetcher }).readCheckout({ checkoutId: "cs_test_2" })
    expect(!result.ok && result.error.code).toBe("malformed_response")
  })

  it("reports Stripe's 404 for an unknown session as a provider error", async () => {
    const { fetcher } = scripted([json({ error: { message: "No such session" } }, 404)])
    const result = await billing({ fetch: fetcher }).readCheckout({ checkoutId })
    expect(!result.ok && result.error).toEqual({
      code: "provider_error",
      message: "Stripe answered 404: No such session",
      status: 404,
    })
  })
})

describe("an answer that stops arriving", () => {
  const chargeId = "ch_3MmlLrLkdIwHu7ix0snN0B15"
  /** An answer whose first bytes arrive before its connection drops with `cause`. */
  const dropped = (status = 200, cause: Error = new TypeError("connection reset")) => {
    let started = false
    return new Response(
      new ReadableStream<Uint8Array>({
        pull(controller) {
          if (started) return controller.error(cause)
          started = true
          controller.enqueue(new TextEncoder().encode(`{"id":"`))
        },
      }),
      { status },
    )
  }
  const networkError = (cause: string) => ({
    ok: false,
    error: {
      code: "network_error",
      message: `Stripe's answer stopped arriving: ${cause}`,
      status: null,
    },
  })

  it("is a network error for every kind of call, after exactly one request", async () => {
    type Provider = ReturnType<typeof billing>
    const subscriptionId = SUBSCRIPTION_ID
    const customerId = "cus_Na6dX7aXxi11N4"
    const idempotencyKey = "key_1"
    const urls = {
      successUrl: "https://app.example.com/ok",
      cancelUrl: "https://app.example.com/no",
    }
    const calls: Record<string, (provider: Provider) => Promise<unknown>> = {
      readCharge: (p) => p.readCharge({ chargeId }),
      readSubscription: (p) => p.readSubscription({ subscriptionId }),
      readCheckout: (p) => p.readCheckout({ checkoutId: "cs_test_1" }),
      readLastPayment: (p) => p.readLastPayment({ subscriptionId }),
      readFirstPayment: (p) => p.readFirstPayment({ customerId }),
      createCheckout: (p) => p.createCheckout({ planId: "pro", ...urls }),
      createPortalSession: (p) =>
        p.createPortalSession({ customerId, returnUrl: "https://app.example.com/account" }),
      updateQuantity: (p) => p.updateQuantity({ subscriptionId, quantity: 2 }),
      creditBalance: (p) =>
        p.creditBalance({ customerId, amount: 500, currency: "USD", idempotencyKey }),
      refundPayment: (p) => p.refundPayment({ paymentId: chargeId, idempotencyKey }),
      setTrialEnd: (p) =>
        p.setTrialEnd({ subscriptionId, trialEnd: new Date(1_900_000_000_000), idempotencyKey }),
      cancelNow: (p) => p.cancelNow({ subscriptionId, idempotencyKey }),
      setCancelAtPeriodEnd: (p) =>
        p.setCancelAtPeriodEnd({ subscriptionId, cancelAtPeriodEnd: true, idempotencyKey }),
    }
    for (const [name, call] of Object.entries(calls)) {
      const { calls: requests, fetcher } = fakeFetch(() => dropped())
      const result = await call(billing({ fetch: fetcher }))
      expect({ name, result, requests: requests.length })
        .toEqual({ name, result: networkError("connection reset"), requests: 1 })
    }
  })

  it("is a network error when the request timeout aborts the body", async () => {
    // The body never ends by itself: it errors only when the request's signal aborts.
    let reason = new Error("never aborted")
    const hanging = ((_input: string | URL | Request, init?: RequestInit) =>
      Promise.resolve(
        new Response(
          new ReadableStream({
            start(controller) {
              const signal = init?.signal
              if (!signal) return controller.error(new TypeError("no abort signal"))
              signal.addEventListener("abort", () => {
                reason = signal.reason
                controller.error(reason)
              }, { once: true })
            },
          }),
        ),
      )) as typeof fetch
    const result = await billing({ requestTimeoutMs: 20, fetch: hanging }).readCharge({ chargeId })
    expect(reason.name).toBe("TimeoutError")
    expect(result).toEqual(networkError(reason.message))
  })

  it("is a network error when no byte arrives for five seconds", async () => {
    using time = new FakeTime()
    const { fetcher } = fakeFetch(() => new Response(new ReadableStream()))
    const pending = billing({ fetch: fetcher }).readCharge({ chargeId })
    await time.runMicrotasks()
    await time.tickAsync(5_000)
    expect(await pending).toEqual(networkError("Body read stalled for 5000ms"))
  })

  it("never shows the secret key when the connection's error quotes it", async () => {
    const { fetcher } = fakeFetch(() => dropped(200, new TypeError(`reset for ${SECRET_KEY}`)))
    const result = await billing({ fetch: fetcher }).readCharge({ chargeId })
    expect(result).toEqual(networkError("reset for <REDACTED:STRIPE_KEY>"))
  })

  it("stays malformed when the whole body arrived but is not JSON", async () => {
    for (const body of ["<html></html>", "", `{"id":"ch_`]) {
      const { fetcher } = fakeFetch(() => new Response(body))
      const result = await billing({ fetch: fetcher }).readCharge({ chargeId })
      expect({ body, code: !result.ok && result.error.code })
        .toEqual({ body, code: "malformed_response" })
    }
  })

  it("keeps provider_error and the status when an error answer is cut off", async () => {
    for (const status of [404, 429, 503]) {
      const { fetcher } = fakeFetch(() => dropped(status))
      const result = await billing({ fetch: fetcher }).readCharge({ chargeId })
      expect(result).toEqual({
        ok: false,
        error: { code: "provider_error", message: `Stripe answered ${status}`, status },
      })
    }
  })
})
