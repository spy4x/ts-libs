# @spy4x/billing

Take payments through one provider-neutral interface: start a subscription or a one-time purchase
checkout, open the customer portal,
turn a verified webhook into a provider-neutral event, read a subscription as the provider holds it,
and act for an operator: read and refund the last payment, read a customer's first payment, credit
a customer's balance, give time at no charge, and cancel now
or at the period's end. Stripe is the first adapter, over its REST API with `fetch` and no SDK. Paddle is planned behind the same interface
([spy4x/ts-libs#363](https://github.com/spy4x/ts-libs/issues/363)).

## Install

```bash
deno add jsr:@spy4x/billing
```

Runs on: server.

## Rewards in account credit

A reward such as a referral's free month, paid once the friend's first payment is past the refund
window without a refund or a dispute, uses these members of `createStripeBilling`:

- `readFirstPayment({ customerId })` answers the customer's first payment that moved money, or
  `null`: its `paidAt`, `refunded`, `disputed` and `cardFingerprint`. `readLastPayment` gives the
  same fields for a subscription's newest payment. Stripe lists invoices by creation date, so both
  lookups scan up to 20 pages of 100 paid invoices and fail if more follow. For a refund,
  `readLastPayment` compares payment times, keeping the first listed on a tie. A single payment
  without its own timestamp uses the invoice date. The returned `paidAt` is always the invoice date.
  Incomplete payment details on a positive invoice cause an error unless payment outside Stripe is
  explicit.
- `disputed` is `true` once the customer opened a chargeback, whatever its outcome.
- `cardFingerprint` is the same for one direct card number across customers, so matching values
  identify two accounts that paid with the same card; wallet payments (Apple Pay, Google Pay) may
  carry the tokenized number's fingerprint instead of the physical card's, so a mismatch does not
  rule out the same card. `null` for a payment that was not by card.
- `creditBalance({ customerId, amount, currency, description, idempotencyKey })` adds `amount`
  (a positive integer in the unit `PaidPayment.amount` uses) to the customer's balance, which
  their next invoices use before charging. Use one idempotency key per reward, so a retried job
  grants it once.

```ts
import type { BillingProvider } from "@spy4x/billing"

declare const billing: Required<BillingProvider> // from createStripeBilling
declare const friend: string, referrer: string, rewardId: string

const THIRTY_DAYS_MS = 30 * 24 * 60 * 60 * 1000
const [friendFirst, referrerFirst] = await Promise.all([
  billing.readFirstPayment({ customerId: friend }),
  billing.readFirstPayment({ customerId: referrer }),
])
const payment = friendFirst.ok ? friendFirst.value : null
const referrerCard = referrerFirst.ok ? referrerFirst.value?.cardFingerprint ?? null : null
const sameCard = payment !== null && payment.cardFingerprint !== null &&
  payment.cardFingerprint === referrerCard
if (
  payment !== null && referrerFirst.ok && !payment.disputed && payment.amountRefunded === 0 &&
  !sameCard && Date.now() - payment.paidAt.getTime() > THIRTY_DAYS_MS
) {
  await billing.creditBalance({
    customerId: referrer,
    amount: payment.amount,
    currency: payment.currency,
    description: "Referral reward: one free month",
    idempotencyKey: `${rewardId}-referrer`,
  })
}
```

## Offer prices

A second price of a plan, such as a founding price for the first buyers, is listed with an `offer`.
Only a checkout that names the offer is billed at it, and its subscriptions report the offer. An
offer the plan is not listed with is `unknown_plan`, never the regular price.

To hold a limited place while a checkout can still be paid, set `expiresAt` to more than 30 minutes
and at most 24 hours after Stripe creates the checkout. Save it with the reservation: a retry with
the same `idempotencyKey` must send the same `expiresAt`. Free the place once `readCheckout` answers
`Expired`. A `Complete` checkout never becomes `Expired`, so settle it by reading its subscription.

```ts
import { CheckoutStatus, createStripeBilling } from "@spy4x/billing"

declare const secretKey: string
declare function releasePlace(): Promise<void>

const billing = createStripeBilling({
  secretKey,
  plans: [
    { planId: "pro", priceId: "price_pro" },
    { planId: "pro", priceId: "price_pro_founding", offer: "founding" },
  ],
})

const checkout = await billing.createCheckout({
  planId: "pro",
  offer: "founding",
  expiresAt: new Date(Date.now() + 60 * 60 * 1000),
  successUrl: "https://app.example.com/billing/done",
  cancelUrl: "https://app.example.com/billing",
})

// Later, with the `checkout.value.id` you saved:
if (checkout.ok) {
  const state = await billing.readCheckout({ checkoutId: checkout.value.id })
  if (state.ok && state.value.status === CheckoutStatus.Expired) await releasePlace()
}
```

## Promotion codes

Pass `allowPromotionCodes: true` to `createCheckout` and Stripe Checkout shows a code field. Create
the codes and their limits (first-time customers only, how many, until when) in Stripe's dashboard,
under Product catalog, Coupons.

## Tax

Pass `automaticTax: true` to `createCheckout` and Stripe Tax adds the tax from the buyer's address.
Checkout then always asks for the billing address and lets a business enter its VAT number. With
`customerId`, Checkout may update the customer's address and name from what was typed. Set
up Stripe Tax and your tax registrations in Stripe's dashboard first; registering and filing stay
yours.

## One-time purchases

List the products you sell once, each with its one-time Stripe price, and start a checkout with
`createPurchaseCheckout`. A product in no `ProductRef` is refused as `unknown_plan`.

```ts
import { BillingEventType, createStripeBilling } from "@spy4x/billing"

declare const secretKey: string, webhookSecret: string, rawBody: Uint8Array, headers: Headers

const billing = createStripeBilling({
  secretKey,
  webhookSecret,
  plans: [{ planId: "pro", priceId: "price_pro" }],
  products: [{ productId: "lifetime", priceId: "price_lifetime" }],
})

// Redirect the customer to `checkout.value.url`.
const checkout = await billing.createPurchaseCheckout({
  productId: "lifetime",
  successUrl: "https://app.example.com/billing/done",
  cancelUrl: "https://app.example.com/billing",
  reference: "account_42", // comes back as `purchase.reference`
})

const parsed = await billing.parseEvent(rawBody, headers)
if (parsed.ok && parsed.event?.type === BillingEventType.PurchaseCompleted) {
  const { productId, quantity, reference, paymentId } = parsed.event.purchase
  // Grant the product; keep `paymentId` to refund it later with `refundPayment`.
}
```

`PurchaseCompleted` comes from `checkout.session.completed` once the session is paid, or from
`checkout.session.async_payment_succeeded` when a delayed payment method, such as a bank debit,
pays later. Subscribe the webhook endpoint to both. Subscription checkouts and unpaid sessions
parse to `null`.

`createPurchaseCheckout` sets `spy4x_product_id` and `spy4x_quantity` in session metadata. A paid
payment session without `spy4x_product_id` parses to `null`, even if a Payment Link sets
`product_id` and `quantity`. With `spy4x_product_id` present, an invalid product ID or a missing
or invalid `spy4x_quantity` returns `malformed_payload`.

## Refunds

Subscribe the webhook endpoint to `charge.refunded`. It parses to `PaymentRefunded` for full and
partial refunds in the dashboard and full refunds made with `refundPayment`.

For a one-time purchase, match `refund.paymentId` to the non-null `purchase.paymentId` you saved
from `PurchaseCompleted`. This example revokes the purchase only on a full refund.

```ts
import { BillingEventType, type BillingProvider } from "@spy4x/billing"

declare const billing: BillingProvider, rawBody: Uint8Array, headers: Headers
declare function revokePurchase(paymentId: string): Promise<void>

const parsed = await billing.parseEvent(rawBody, headers)
if (parsed.ok && parsed.event?.type === BillingEventType.PaymentRefunded) {
  const { paymentId, refunded } = parsed.event.refund
  if (refunded) await revokePurchase(paymentId) // the `paymentId` kept at purchase
}
```

For subscriptions, `PaymentSucceeded` gives you `payment.invoiceId` but no payment ID.
`PaymentRefunded` gives you `refund.paymentId` but no invoice ID. If a customer pays $20 in May
and $20 in June, a refund in July can be for May. Matching by customer, amount or latest payment
could revoke June's access.

Save `PaidPayment.id` with `PaidPayment.invoiceId` when you have the pair. If the link is missing,
resolve the exact payment with your provider before revoking access. The optional
`readFirstPayment` and `readLastPayment` only help if the returned `id` matches `refund.paymentId`.

Deliveries can arrive out of order. Record refunds by `paymentId` even before the purchase or
invoice link arrives, then reconcile them when it does. Your app decides how to handle partial
refunds. `amountRefunded` is cumulative, so don't add deliveries together or let an older partial
refund overwrite a full one.

### Refunds that fail

A refund can fail after `PaymentRefunded` arrived, such as when the buyer's bank returns the money
to Stripe. Subscribe the webhook endpoint to `refund.failed` too, or a buyer can end up with neither
the money nor the purchase. It parses to `refundFailure` with `event: null`.

`refundFailure.amount` is the failed refund's own amount, not how much of the payment is still
refunded. You don't need that total to tell whether a payment is refunded in full, as long as Stripe
lowers the charge's refunded total when a refund fails. Check the payment in the dashboard when a
new refund follows a failed one. The payment is refunded in full only while its newest
`PaymentRefunded` with `refunded: true` is later than its newest failure:

```ts
import type { BillingProvider } from "@spy4x/billing"

declare const billing: BillingProvider, rawBody: Uint8Array, headers: Headers
declare function saveRefundFailure(id: string, paymentId: string, occurredAt: Date): Promise<void>

const parsed = await billing.parseEvent(rawBody, headers)
if (parsed.ok && parsed.refundFailure) {
  const { id, paymentId, occurredAt } = parsed.refundFailure
  // Save it even when you have no refund for this payment yet, then decide again.
  if (paymentId !== null) await saveRefundFailure(id, paymentId, occurredAt)
}

/** Both dates are the `occurredAt` of the payment's newest event of that kind. */
function isRefundedInFull(fullRefundAt: Date | null, failureAt: Date | null): boolean {
  if (fullRefundAt === null) return false
  return failureAt === null || fullRefundAt > failureAt // the same second is not refunded
}
```

- Decide with this rule on both events, instead of revoking on `refunded` alone. Give the purchase
  back when the answer turns to `false`.
- Deliveries can arrive out of order, so a failure can come before its refund. Compare the events'
  `occurredAt`, never the order they arrived in.
- `paymentId` is the same ID as `refund.paymentId`, or `null` when Stripe names no payment. Alert
  someone about those: the refund is in Stripe's dashboard under `refundId`.
- Stripe calls a canceled refund a kind of failed refund, but its documentation does not say which
  event reports one. Don't rely on `refund.failed` for it.

## Disputes

Subscribe the webhook endpoint to `charge.dispute.created` and `charge.dispute.closed`. Both parse
to `dispute` with `event: null`. `dispute.disputedAmount` can differ from the charge's amount, and
is `null` when Stripe sent no readable amount.

A dispute names its charge, not its customer. `readCharge` finds the customer:

```ts
import type { BillingProvider } from "@spy4x/billing"

declare const billing: Required<BillingProvider>, rawBody: Uint8Array, headers: Headers
declare function showDispute(customerId: string | null, disputeId: string): Promise<void>

const parsed = await billing.parseEvent(rawBody, headers)
if (parsed.ok && parsed.dispute) {
  const charge = await billing.readCharge({ chargeId: parsed.dispute.chargeId })
  if (charge.ok) await showDispute(charge.value.customerId, parsed.dispute.disputeId)
  // Otherwise keep the dispute and read `charge.error`. A `code` of `network_error` (no whole
  // answer), or a `status` of 429 or 5xx, may pass, so try again later. A `status` of 404 means
  // Stripe has no such charge. `invalid_request` and `malformed_response` are unlikely to pass.
}
```

## Managed Payments

Pass `managedPayments: true` to `createStripeBilling` to sell through Stripe Managed Payments:
Stripe becomes the merchant of record and calculates, collects and files sales tax, VAT and GST, so
you need no tax registrations of your own. Both checkouts then send `managed_payments[enabled]=true`
and leave out every Stripe Tax field, even when `automaticTax` is asked for: Stripe refuses
`automatic_tax`, `tax_id_collection` and `customer_update` with Managed Payments, and collects the
billing address it needs itself. Your Stripe account must be approved for Managed Payments first.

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
