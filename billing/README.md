# @spy4x/billing

Take payments through one provider-neutral interface: start a checkout, open the customer portal,
turn a verified webhook into a provider-neutral event, read a subscription as the provider holds it,
and act for an operator: read and refund the last payment, give time at no charge, and cancel now
or at the period's end. Stripe is the first adapter, over its REST API with `fetch` and no SDK. Paddle is planned behind the same interface
([spy4x/ts-libs#363](https://github.com/spy4x/ts-libs/issues/363)).

## Install

```bash
deno add jsr:@spy4x/billing
```

Runs on: server.

## Promotion codes

Pass `allowPromotionCodes: true` to `createCheckout` and Stripe Checkout shows a code field. Create
the codes and their limits (first-time customers only, how many, until when) in Stripe's dashboard,
under Product catalog, Coupons.

## Re-read on webhook

Stripe delivers events out of order, `occurredAt` is per second and no ordering, and a delivery
can be lost. So treat a subscription event as a signal and store what the provider holds now:

```ts
import type { BillingProvider, Subscription } from "@spy4x/billing"

declare const billing: Required<BillingProvider> // from createStripeBilling
declare function seenEvent(id: string): Promise<boolean>
declare function saveSubscription(subscription: Subscription): Promise<void>
declare function recordEvent(id: string): Promise<void>

async function handleWebhook(rawBody: Uint8Array, request: Request): Promise<Response> {
  const parsed = await billing.parseEvent(rawBody, request.headers)
  if (!parsed.ok && parsed.reason === "unsupported_api_version") {
    // Signed by Stripe, from an endpoint on another API release. Answer non-2xx so Stripe keeps
    // retrying and marks the endpoint failing until it is moved to the right release.
    console.error(parsed.message)
    return new Response(null, { status: 500 })
  }
  if (!parsed.ok && parsed.reason !== "malformed_payload") {
    return new Response(null, { status: 400 }) // not signed by Stripe with this secret: refuse it
  }
  if (!parsed.ok) {
    // Signed by Stripe, but in a shape this package cannot read. Log it and answer 2xx: a 4xx
    // makes Stripe retry for days.
    console.error(parsed.message)
    return new Response(null, { status: 200 })
  }
  const event = parsed.event
  if (event === null || await seenEvent(event.id)) return new Response(null, { status: 200 })
  if ("subscription" in event) {
    const current = await billing.readSubscription({ subscriptionId: event.subscription.id })
    if (!current.ok) return new Response(null, { status: 500 }) // Stripe retries the delivery
    await saveSubscription(current.value) // not `event.subscription`
  }
  await recordEvent(event.id)
  return new Response(null, { status: 200 })
}
```

## Modules

Each module's usage is in its module doc, shown by `deno doc` and on JSR.

- [`@spy4x/billing`](mod.ts): One provider-neutral interface for taking payments.
- [`@spy4x/billing/stripe`](stripe.ts): Stripe adapter for `BillingProvider`, over Stripe's REST API with `fetch`.
