/**
 * `@spy4x/billing` — one provider-neutral interface for taking payments: start a subscription or a
 * one-time purchase checkout, change how many seats a subscription bills, open the customer
 * portal, turn a verified webhook into a {@link BillingEvent}, read a subscription as the provider
 * holds it, and the operator actions: read and refund the last payment, read a customer's first
 * payment, credit a customer's balance, give time at no charge, and cancel now or at the period's
 * end. Stripe is the first adapter (`./stripe`).
 *
 * ```ts
 * import { BillingEventType, createStripeBilling } from "@spy4x/billing"
 * import { readBoundedBody } from "@spy4x/net/bounded-body"
 * import { formatMoney } from "@spy4x/platform/universal/money"
 *
 * declare const secretKey: string, webhookSecret: string, account: { id: string }
 * declare const subscriptionId: string, idempotencyKey: string
 *
 * const billing = createStripeBilling({
 *   secretKey, // read from your own config; the library never reads the environment
 *   webhookSecret,
 *   plans: [{ planId: "pro", priceId: "price_…" }],
 * })
 *
 * // Checkout: redirect the customer to `result.value.url`.
 * const result = await billing.createCheckout({
 *   planId: "pro",
 *   successUrl: "https://app.example.com/billing/done",
 *   cancelUrl: "https://app.example.com/billing",
 *   reference: account.id, // comes back as `subscription.reference` on every event
 * })
 *
 * // Webhook: pass the raw bytes, never a parsed body. Stripe's events are small; cap the read.
 * // (`readBoundedBody` throws PayloadTooLargeError past the cap: answer it with a 413.)
 * async function handleWebhook(request: Request): Promise<Response> {
 *   const raw = await readBoundedBody(request, { maxBytes: 512 * 1024 })
 *   const parsed = await billing.parseEvent(raw, request.headers)
 *   if (!parsed.ok && parsed.reason === "unsupported_api_version") {
 *     // Signed by Stripe, from an endpoint on another API release. Answer non-2xx so Stripe keeps
 *     // retrying and marks the endpoint failing until it is moved to the right release.
 *     console.error(parsed.message)
 *     return new Response(null, { status: 500 })
 *   }
 *   if (!parsed.ok && parsed.reason !== "malformed_payload") {
 *     return new Response(null, { status: 400 }) // not signed by Stripe with this secret: refuse it
 *   }
 *   if (!parsed.ok) {
 *     // Signed by Stripe, but in a shape this package cannot read. Log it and answer 2xx: a 4xx
 *     // makes Stripe retry for days.
 *     console.error(parsed.message)
 *     return new Response(null, { status: 200 })
 *   }
 *   if (parsed.event?.type === BillingEventType.PaymentSucceeded) {
 *     const { amount, currency, decimals } = parsed.event.payment
 *     formatMoney(amount, currency, "en", { decimals })
 *   }
 *   return new Response(null, { status: 200 })
 * }
 *
 * // Operator actions. Make one idempotency key per intended action, such as when the dialog opens
 * // (`uuidV7()` from `@spy4x/platform/universal/uuid`), so a double click or a retry within Stripe's
 * // 24-hour key window acts once.
 * const last = await billing.readLastPayment({ subscriptionId })
 * if (last.ok && last.value !== null && !last.value.refunded) {
 *   await billing.refundPayment({ paymentId: last.value.id, idempotencyKey })
 * }
 * await billing.setTrialEnd({ subscriptionId, trialEnd: new Date("2027-01-31"), idempotencyKey })
 * await billing.setCancelAtPeriodEnd({ subscriptionId, cancelAtPeriodEnd: true, idempotencyKey })
 * await billing.cancelNow({ subscriptionId, idempotencyKey })
 * ```
 *
 * ## Contracts
 *
 * - **One interface.** `BillingProvider` has `createCheckout`, `updateQuantity`,
 *   `createPortalSession` and `parseEvent`, and the optional `createPurchaseCheckout`,
 *   `readSubscription` and operator actions below, which
 *   `createStripeBilling` always has (its return type is `Required<BillingProvider>`). The app names plans by its own IDs; `PlanRef` maps each
 *   to the provider's price. A price in no `PlanRef` comes back as `planId: null`.
 * - **Monthly and yearly.** A plan sold for several periods is listed once per period, each listing
 *   with its own price and a `period` (`BillingPeriod.Monthly` or `BillingPeriod.Yearly`):
 *   `[{ planId: "pro", priceId: "price_m…", period: BillingPeriod.Monthly }, { planId: "pro",
 *   priceId: "price_y…", period: BillingPeriod.Yearly }]`. `createCheckout({ planId, period })` bills
 *   that period's price; a plan listed for several periods needs `period` (`invalid_request`
 *   without), and a period the plan is not listed for is `unknown_plan`. `Subscription.period` is the
 *   period of the listing that maps the price Stripe reports, never the one the checkout asked for,
 *   and is absent for a price in no `PlanRef` or in one without a period. A plan listed once may leave
 *   `period` out; a plan listed twice for one offer (or for none) and one period, or twice for one
 *   offer with a listing that has no period, throws at start-up.
 * - **Seats.** `updateQuantity({ subscriptionId, quantity, idempotencyKey })` sets how many seats the
 *   plan's item bills, for per-seat pricing. The change adds a charge or a credit for the rest of
 *   the current period to the next invoice; nothing is charged now (Stripe's
 *   `proration_behavior=create_prorations`, sent explicitly). The Stripe adapter reads the
 *   subscription first to find the item of a configured plan, so it makes two calls. A subscription
 *   that bills no configured plan is `unknown_plan`, one that bills two is `invalid_request`, and
 *   nothing changes.
 *   `Subscription.quantity` reports the seats an event's subscription bills, `null` for a metered
 *   price.
 * - **Operator actions.** Each one that changes something takes a required `idempotencyKey`, sent as
 *   Stripe's `Idempotency-Key`, and refuses a call without one as `invalid_request` before calling
 *   Stripe. Stripe keeps a key for 24 hours, so only a retry within that window gets the first call's
 *   answer. None of them changes what the app stores: the webhook that follows does.
 *   - `readLastPayment({ subscriptionId })` answers the newest payment that moved money: its
 *     payment intent or charge ID, invoice, amount, currency, decimals, `paidAt`, `amountRefunded`
 *     and `refunded` (nothing left to refund). It reads up to 20 pages of 100 paid invoices,
 *     compares their payment times and skips an invoice paid with 0, such as a trial's, or paid
 *     outside Stripe; with none left it answers `null`. Past 20 pages it answers `provider_error`.
 *     The refund state comes from the charge, so a refund made in Stripe's dashboard shows. One
 *     call per page, then one for the charge. The charge also gives `disputed` (the customer opened
 *     a chargeback, whatever its outcome) and `cardFingerprint` (the same direct card number gives
 *     the same value across customers; wallet payments such as Apple Pay or Google Pay may carry
 *     the tokenized number's fingerprint instead of the physical card's, so a match is evidence of
 *     the same card while no match proves nothing; `null` for a payment that was not by card). A
 *     charge that does not say whether it is disputed is `malformed_response`, never read as
 *     undisputed.
 *   - `readFirstPayment({ customerId })` answers the customer's first payment that moved money,
 *     in the same shape, across all their invoices. Stripe lists invoices only newest first, so it
 *     reads every page of 100 paid invoices and keeps the one paid earliest, then reads its
 *     charge. Past 20 pages it answers `provider_error` rather than a later payment.
 *   - `readCharge({ chargeId })` answers a charge's `customerId` (`null` when it has none) and
 *     `createdAt`. Use it to find the customer behind a dispute's `chargeId`. A payment intent ID
 *     is `invalid_request`.
 *   - `creditBalance({ customerId, amount, currency, description?, idempotencyKey })` adds credit
 *     the customer's next invoices use before charging: a customer balance transaction of
 *     `-amount`. `amount` is a positive safe integer in the unit `PaidPayment.amount` uses; zero,
 *     a negative or fractional amount is `invalid_request` before any call. The answer is the
 *     `BalanceCredit` with its transaction ID and the positive amount credited.
 *   - `refundPayment({ paymentId, idempotencyKey })` refunds in full: it sends no amount, so Stripe
 *     refunds everything not refunded yet. There are no partial refunds. The answer is the `Refund`
 *     with its real amount and a `RefundStatus`; a status Stripe adds later reads as `Pending`, never
 *     as a failure, because the refund exists. A retry after Stripe's 24-hour key window is refused
 *     by Stripe as already refunded, so on a 4xx the adapter reads the payment back and answers its
 *     newest refund when nothing is left to refund.
 *   - `setTrialEnd({ subscriptionId, trialEnd, idempotencyKey })` gives time at no charge: nothing is
 *     charged before `trialEnd`, and `proration_behavior=none` neither credits nor charges the paid
 *     time left. Stripe refuses a date in the past.
 *   - `setCancelAtPeriodEnd({ subscriptionId, cancelAtPeriodEnd, idempotencyKey })` schedules the end
 *     at the period's end with `true` and takes it back with `false`.
 *   - `cancelNow({ subscriptionId, idempotencyKey })` ends the subscription at once with
 *     `invoice_now=false&prorate=false`: no refund and no final invoice. Stripe ignores an
 *     idempotency key on this `DELETE` and refuses to cancel twice, so when Stripe refuses with a 4xx
 *     the adapter reads the subscription back and answers success if it has ended.
 * - **Results, not throws.** `createCheckout`, `createPurchaseCheckout`, `updateQuantity`,
 *   `createPortalSession`,
 *   `readSubscription` and the operator actions return
 *   `{ ok: true, value }` or `{ ok: false, error: { code, message, status } }`. `code` is
 *   `unknown_plan`, `invalid_request` (nothing was changed), `provider_error`, `network_error` or
 *   `malformed_response`. The secret key is cut out of every message. Only `createStripeBilling`
 *   throws, on a missing secret key, a blank webhook secret or a broken plan or product list, so a
 *   misconfiguration fails at start-up. A process that never receives webhooks, such as a worker,
 *   may leave `webhookSecret` out; its `parseEvent` then answers `invalid_secret`.
 * - **Webhooks.** `parseEvent` checks `Stripe-Signature` with `verifyWebhookRequest` from
 *   `@spy4x/integrations/webhooks` (constant-time, five-minute window) before it reads the body. A
 *   tampered, expired, replayed-after-the-window or unsigned delivery is refused with the verifier's
 *   reason: answer it with a 400. A body that is signed but unreadable is `malformed_payload`: Stripe
 *   did send it, so log it and answer with a 2xx, or Stripe retries it for days. A signed event
 *   from an endpoint on another API release is `unsupported_api_version` (see "API version"). A
 *   verified event of a type not listed below is `{ ok: true, event: null }`: answer it with a 2xx.
 * - **Duplicates.** A delivery Stripe sends twice inside the window passes twice. Record
 *   `event.id`, `dispute.id` or `refundFailure.id` and skip an ID you have seen, as Stripe's
 *   documentation advises.
 * - **Re-read on webhook.** Stripe delivers events out of order, `occurredAt` is per second and no
 *   ordering, and a delivery can be lost. For a subscription event, record what
 *   `readSubscription({ subscriptionId: event.subscription.id })` answers, not
 *   `event.subscription`: it is the subscription as Stripe holds it now, in the same shape. One
 *   `GET /v1/subscriptions/{id}`.
 * - **Money.** `Payment.amount` is the integer Stripe sent, and `Payment.decimals` says how many
 *   decimals it carries. Format it with `formatMoney(amount, currency, locale, { decimals })`, never
 *   with `currency` alone: Stripe writes RSD, AFN and a few others with two decimals where `Intl`
 *   gives none, and ISK and UGX with two decimals always ending in `00`, so the ISO count
 *   would show 100 times the amount.
 * - **Trials.** A trial's first invoice is for zero, and Stripe marks it paid: it arrives as
 *   `PaymentSucceeded` with `amount: 0`. With `trialWithoutPaymentMethod`, checkout asks for no card
 *   (`payment_method_collection=if_required`), and a trial that ends without one is cancelled, so it
 *   arrives as `SubscriptionCanceled`.
 * - **Promotion codes.** With `allowPromotionCodes`, checkout shows a code field
 *   (`allow_promotion_codes=true`). The codes and their limits are created in Stripe's dashboard.
 * - **Tax.** With `automaticTax`, Stripe Tax calculates the tax (`automatic_tax[enabled]=true`),
 *   checkout always asks for the billing address and accepts a tax ID. With `customerId`, it may
 *   update the customer's address and name from the session (`customer_update[address]=auto`,
 *   `[name]=auto`).
 * - **One-time purchases.** `createPurchaseCheckout({ productId, quantity?, … })` sells one of the
 *   `products` (`ProductRef`, `{ productId, priceId }`, a one-time price) once, with no
 *   subscription (`mode=payment`); a product in no `ProductRef` is `unknown_plan`. Stripe creates a
 *   customer when none is given. The paid purchase arrives as `PurchaseCompleted` with a
 *   `Purchase`: its product, quantity, customer, reference, amount and `paymentId`, the payment
 *   intent `refundPayment` takes. The product and quantity travel in the session's metadata,
 *   because Stripe's webhook carries no line items.
 * - **Managed Payments.** With `managedPayments: true` on `createStripeBilling`, Stripe sells as
 *   the merchant of record and handles sales tax, VAT and GST. Both checkouts send
 *   `managed_payments[enabled]=true` and none of the Stripe Tax fields above, even when
 *   `automaticTax` is asked for, since Stripe refuses them together.
 * - **API version.** Requests send `STRIPE_API_VERSION` (`2026-09-30.endive`). A webhook payload
 *   follows the webhook endpoint's version, so the endpoint must be on the same major release (any
 *   `….endive` version). The dashboard offers only the default or the latest version; for an older
 *   exact one, create the endpoint through Stripe's API with `api_version` set. A subscription,
 *   payment, checkout session, refund or dispute event on another major release, or with no
 *   version, parses to `unsupported_api_version`, naming both versions. Answer it with a non-2xx:
 *   Stripe then shows the endpoint as failing and retries the event for up to three days while it
 *   is fixed.
 *
 * | Stripe event                               | `BillingEventType`     |
 * | ------------------------------------------ | ---------------------- |
 * | `customer.subscription.created`            | `SubscriptionCreated`  |
 * | `customer.subscription.updated`            | `SubscriptionUpdated`  |
 * | `customer.subscription.deleted`            | `SubscriptionCanceled` |
 * | `invoice.paid`                             | `PaymentSucceeded`     |
 * | `invoice.payment_failed`                   | `PaymentFailed`        |
 * | `checkout.session.completed`               | `PurchaseCompleted`    |
 * | `checkout.session.async_payment_succeeded` | `PurchaseCompleted`    |
 * | `charge.refunded`                          | `PaymentRefunded`      |
 * | `refund.failed`                            | none (`refundFailure`) |
 *
 * `charge.dispute.created` and `charge.dispute.closed` return a {@link DisputeEvent} in
 * `dispute` with `event: null`. Check `dispute` before ignoring a null event to receive alerts.
 * Its `disputedAmount` is `null` when Stripe sent no readable amount; the dispute still counts.
 *
 * `refund.failed` returns a {@link RefundFailure} in `refundFailure` with `event: null`. Its
 * `amount` is that refund's own, not how much of the payment is still refunded.
 *
 * A checkout session event is a purchase only when `createPurchaseCheckout` started it (its
 * metadata names the product) and it is paid or needed no payment (`payment_status` `paid` or
 * `no_payment_required`). A completed session still `unpaid` waits for a delayed payment method,
 * whose `async_payment_succeeded` follows; it, a subscription checkout and any other session
 * parse to `null`.
 *
 * A refund event comes for a partial refund too (`refunded` is `false`, `amountRefunded` is the
 * total so far) and for any charge, a subscription's included. A refund can fail
 * later, which arrives as `refundFailure`: "Refunds" in the README says how to weigh the two.
 *
 * | Stripe status                    | `SubscriptionStatus` |
 * | -------------------------------- | -------------------- |
 * | `trialing`                       | `Trialing`           |
 * | `active`                         | `Active`             |
 * | `past_due`, `unpaid`             | `PastDue`            |
 * | `canceled`, `incomplete_expired` | `Canceled`           |
 * | `incomplete`                     | `Incomplete`         |
 * | `paused`                         | `Paused`             |
 *
 * `PastDue` does not mean the provider is still trying. Stripe stops retrying an `unpaid`
 * subscription and leaves it open with no end, so an app that keeps the paid plan while a
 * subscription is `PastDue` must end that grace period itself after a fixed number of days.
 *
 * An unknown status is refused as `malformed_payload` rather than guessed.
 *
 * ## Out of scope
 *
 * - **Storage.** The app owns its database and records what an event or `readSubscription` says.
 * - **Tax and invoices.** The provider calculates tax when `automaticTax` is on, and its portal
 *   shows invoices. Tax registrations and filings are the seller's: Stripe Tax must be set up with
 *   registrations in the seller's Stripe dashboard. With `managedPayments`, Stripe is the merchant
 *   of record and handles them instead.
 *
 * @module
 */

export {
  BillingEventType,
  BillingPeriod,
  CheckoutStatus,
  RefundStatus,
  SubscriptionStatus,
} from "./provider.ts"
export type {
  BalanceCredit,
  BillingError,
  BillingErrorCode,
  BillingEvent,
  BillingEventRejectReason,
  BillingProvider,
  CancelAtPeriodEndRequest,
  CancelRequest,
  Charge,
  ChargeRequest,
  CheckoutRequest,
  CheckoutSession,
  CheckoutState,
  CheckoutStateRequest,
  CreditBalanceRequest,
  DisputeEvent,
  FirstPaymentRequest,
  LastPaymentRequest,
  PaidPayment,
  ParseEventResult,
  Payment,
  PaymentEvent,
  PlanRef,
  PortalRequest,
  PortalSession,
  ProductRef,
  Purchase,
  PurchaseCheckoutRequest,
  PurchaseEvent,
  QuantityRequest,
  Refund,
  RefundedPayment,
  RefundEvent,
  RefundFailure,
  RefundRequest,
  Subscription,
  SubscriptionEvent,
  SubscriptionRequest,
  TrialEndRequest,
} from "./provider.ts"
export { createStripeBilling, STRIPE_API_VERSION, STRIPE_SIGNATURE_HEADER } from "./stripe.ts"
export type { StripeBillingOptions } from "./stripe.ts"
