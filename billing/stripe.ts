/**
 * Stripe adapter for {@link BillingProvider}, over Stripe's REST API with `fetch`. No Stripe SDK:
 * a few calls (Checkout Sessions, Billing Portal Sessions, Subscriptions, Invoices, Payment
 * Intents, Charges, Refunds, Customer balance transactions, webhook events) do not justify a large
 * npm dependency.
 *
 * - **API version.** Every request sends {@link STRIPE_API_VERSION}. A webhook payload follows the
 *   version of the webhook endpoint, not of the request, so the endpoint must be on the same major
 *   release (any `….endive` version). A monthly version of that release has no breaking change and
 *   is accepted. Stripe's dashboard offers only the account's default or the latest version; for
 *   an older exact one, create the endpoint through Stripe's API with `api_version` set. A
 *   subscription, payment, checkout session, refund or dispute event on another major release, or
 *   with no version, is refused as `unsupported_api_version`, naming both.
 * - **Webhooks.** `Stripe-Signature` is checked by `verifyWebhookRequest` from
 *   `@spy4x/integrations/webhooks`, constant-time, with a five-minute window. The body is parsed
 *   only after the signature passes. A delivery that arrives twice inside the window passes twice:
 *   record {@link BillingEvent.id} and skip one you have seen, as Stripe's documentation says.
 * - **Secrets** come in as options and are never read from the environment, logged or put in an
 *   error message.
 *
 * Events handled, one {@link BillingEventType} each: `customer.subscription.created`,
 * `customer.subscription.updated`, `customer.subscription.deleted`, `invoice.paid`,
 * `invoice.payment_failed`, `charge.refunded`, and `checkout.session.completed` and
 * `checkout.session.async_payment_succeeded` for a paid one-time purchase that
 * `createPurchaseCheckout` started. Other verified deliveries have `event: null`, with a
 * `dispute` for `charge.dispute.created` and `charge.dispute.closed`, and a `refundFailure` for
 * `refund.failed`.
 *
 * @module
 */

import { type } from "arktype"
import type { Result } from "@spy4x/platform/universal/result"
import { PayloadTooLargeError, readBoundedJson } from "@spy4x/net/bounded-body"
import { type CombinedSignatureHeader, verifyWebhookRequest } from "@spy4x/integrations/webhooks"
import {
  type BalanceCredit,
  type BillingError,
  type BillingEvent,
  BillingEventType,
  BillingPeriod,
  type BillingProvider,
  type CheckoutRequest,
  type CheckoutSession,
  type CheckoutState,
  CheckoutStatus,
  type PaidPayment,
  type ParseEventResult,
  type Payment,
  type PlanRef,
  type PortalSession,
  type ProductRef,
  type Purchase,
  type PurchaseCheckoutRequest,
  type QuantityRequest,
  type Refund,
  type RefundedPayment,
  RefundStatus,
  type Subscription,
  SubscriptionStatus,
} from "./provider.ts"

/** The Stripe API version every request is pinned to. Change it here, and only here. */
export const STRIPE_API_VERSION = "2026-09-30.endive"

/** Stripe's `Stripe-Signature: t=<seconds>,v1=<hex>[,v1=<hex>][,v0=<hex>]` header layout. */
export const STRIPE_SIGNATURE_HEADER: CombinedSignatureHeader = {
  name: "Stripe-Signature",
  pairSeparator: ",",
  timestampKey: "t",
  signatureKey: "v1",
}

/** Options for {@link createStripeBilling}. */
export interface StripeBillingOptions {
  /** Secret API key (`sk_…` or a restricted `rk_…`). Required. */
  secretKey: string
  /**
   * The webhook endpoint's signing secret (`whsec_…`). A process that never calls `parseEvent`, such
   * as a worker, may leave it out; `parseEvent` then answers `invalid_secret`.
   */
  webhookSecret?: string
  /**
   * The app's plans and their Stripe price IDs. At least one; no price twice, and a plan twice for
   * one {@link PlanRef.offer} (or for none) only with a different {@link PlanRef.period} on each
   * listing.
   */
  plans: readonly PlanRef[]
  /**
   * The app's one-time products and their Stripe prices, for `createPurchaseCheckout`. No product
   * twice and no price twice. Left out, every purchase checkout is `unknown_plan`.
   */
  products?: readonly ProductRef[]
  /**
   * Sells through Stripe Managed Payments, with Stripe as the merchant of record that calculates,
   * collects and files sales tax, VAT and GST. Both checkouts then send
   * `managed_payments[enabled]=true` and leave out every field `automaticTax` sets
   * (`automatic_tax`, `billing_address_collection`, `tax_id_collection`, `customer_update`), even
   * when the request asks for `automaticTax`: Stripe refuses `automatic_tax`, `tax_id_collection`
   * and `customer_update` with Managed Payments, and Managed Payments collects the billing address
   * it needs itself. The account must be approved for Managed Payments first. Default `false`.
   *
   * @see https://docs.stripe.com/payments/managed-payments/update-checkout
   */
  managedPayments?: boolean
  /** Defaults to `globalThis.fetch`. Called with `redirect: "manual"` and a timeout signal. */
  fetch?: typeof fetch
  /** Per-request timeout. Default 10 000 ms. */
  requestTimeoutMs?: number
  /** Millisecond clock for the webhook window. Defaults to `Date.now`. */
  clock?: () => number
  /**
   * Accepted webhook age and future skew, in seconds. Default 300, as Stripe's libraries use. Must
   * be a finite number above 0, or `createStripeBilling` throws.
   */
  toleranceSeconds?: number
}

const API = "https://api.stripe.com/v1"
const DEFAULT_REQUEST_TIMEOUT_MS = 10_000
const MAX_RESPONSE_BYTES = 256 * 1024
/**
 * Ceiling for a 100-invoice page: 100 expanded invoices of realistic size
 * (~3.5 KB each) exceed `MAX_RESPONSE_BYTES`.
 */
const MAX_INVOICES_RESPONSE_BYTES = 2 * 1024 * 1024
/** Metadata key that carries {@link CheckoutRequest.reference} onto the subscription. */
const REFERENCE_KEY = "reference"
/** Session metadata key that carries {@link PurchaseCheckoutRequest.productId} to the event. */
const PRODUCT_KEY = "spy4x_product_id"
/** Session metadata key that carries the purchase's quantity to the event. */
const QUANTITY_KEY = "spy4x_quantity"

/**
 * Currencies Stripe writes with no decimals ("Supported currencies", "Zero-decimal currencies").
 * Every other currency is two-decimal unless {@link STRIPE_THREE_DECIMAL} names it.
 */
const STRIPE_ZERO_DECIMAL = new Set([
  "BIF",
  "CLP",
  "DJF",
  "GNF",
  "JPY",
  "KMF",
  "KRW",
  "MGA",
  "PYG",
  "RWF",
  "UGX",
  "VND",
  "VUV",
  "XAF",
  "XOF",
  "XPF",
])

/**
 * Stripe's special cases: zero-decimal currencies it still writes with two decimals, always ending
 * in `00`, so `500` is 5 ISK. Checked before {@link STRIPE_ZERO_DECIMAL}, which lists UGX too.
 */
const STRIPE_TWO_DECIMAL_SPECIAL = new Set(["ISK", "UGX"])

/** Currencies Stripe writes with three decimals. */
const STRIPE_THREE_DECIMAL = new Set(["BHD", "JOD", "KWD", "OMR", "TND"])

/**
 * How many decimals Stripe's amount in `currency` carries. Not always the `Intl` count: Stripe
 * writes RSD or AFN with two decimals where `Intl` gives none, and ISK and UGX with two where ISO
 * 4217 and `Intl` give none.
 */
const stripeDecimals = (currency: string): number => {
  if (STRIPE_TWO_DECIMAL_SPECIAL.has(currency)) return 2
  if (STRIPE_ZERO_DECIMAL.has(currency)) return 0
  if (STRIPE_THREE_DECIMAL.has(currency)) return 3
  return 2
}

/** Every {@link BillingPeriod}, the only values a period may take. */
const billingPeriodSchema = type.enumerated(BillingPeriod.Monthly, BillingPeriod.Yearly)

/**
 * The request without its keys set to `undefined`. A schema's optional key (`"customerId?"`)
 * accepts a missing key but refuses one present as `undefined`, which TypeScript allows for
 * `customerId?: string`. Anything but a plain object passes through for the schema to refuse.
 */
const withoutUndefined = (request: unknown): unknown =>
  typeof request === "object" && request !== null && !Array.isArray(request)
    ? Object.fromEntries(Object.entries(request).filter(([, value]) => value !== undefined))
    : request

/** {@link PlanRef.offer} and {@link CheckoutRequest.offer}. */
const offerSchema = type("0 < string <= 200")

const checkoutRequestSchema = type({
  planId: "string > 0",
  "period?": billingPeriodSchema,
  "offer?": offerSchema,
  "expiresAt?": "Date",
  successUrl: "string.url",
  cancelUrl: "string.url",
  "customerId?": "string > 0",
  "customerEmail?": "string.email",
  "reference?": "0 < string <= 200",
  "quantity?": "number.integer > 0",
  "trialDays?": "number.integer > 0",
  "trialWithoutPaymentMethod?": "boolean",
  "allowPromotionCodes?": "boolean",
  "automaticTax?": "boolean",
  "idempotencyKey?": "0 < string <= 255",
})

/** A product ID: it travels in Stripe metadata and comes back from a webhook, so it is bounded. */
const productIdSchema = type("0 < string <= 200")

const purchaseCheckoutRequestSchema = type({
  productId: productIdSchema,
  "quantity?": "number.integer > 0",
  successUrl: "string.url",
  cancelUrl: "string.url",
  "customerId?": "string > 0",
  "customerEmail?": "string.email",
  "reference?": "0 < string <= 200",
  "allowPromotionCodes?": "boolean",
  "automaticTax?": "boolean",
  "idempotencyKey?": "0 < string <= 255",
})

/** A Stripe ID that goes into a URL path: letters, digits and `_` only, so it cannot leave it. */
const STRIPE_ID = /^[A-Za-z0-9_]+$/

const quantityRequestSchema = type({
  subscriptionId: STRIPE_ID,
  quantity: "number.integer > 0",
  "idempotencyKey?": "0 < string <= 255",
})

/** Stripe's limit for an `Idempotency-Key`. Required on every operator action. */
const IDEMPOTENCY_KEY = "0 < string <= 255"

/** A payment intent or a charge: the two things Stripe's Refunds endpoint refunds. */
const PAYMENT_ID = /^(pi|ch)_[A-Za-z0-9_]+$/

/** A request that names one subscription: `readSubscription`'s and `readLastPayment`'s. */
const subscriptionIdSchema = type({ subscriptionId: STRIPE_ID })

/** A request that names one customer: `readFirstPayment`'s. */
const customerIdSchema = type({ customerId: STRIPE_ID })

/** `readCharge`'s request: any {@link STRIPE_ID} but a payment intent's, which is no charge. */
const chargeIdSchema = type({ chargeId: /^(?!pi_)[A-Za-z0-9_]+$/ })

const refundRequestSchema = type({
  paymentId: PAYMENT_ID,
  idempotencyKey: IDEMPOTENCY_KEY,
})

const trialEndRequestSchema = type({
  subscriptionId: STRIPE_ID,
  trialEnd: "Date",
  idempotencyKey: IDEMPOTENCY_KEY,
})

const cancelRequestSchema = type({ subscriptionId: STRIPE_ID, idempotencyKey: IDEMPOTENCY_KEY })

const cancelAtPeriodEndRequestSchema = type({
  subscriptionId: STRIPE_ID,
  cancelAtPeriodEnd: "boolean",
  idempotencyKey: IDEMPOTENCY_KEY,
})

const checkoutStateRequestSchema = type({ checkoutId: STRIPE_ID })

/** The part of a checkout session that `readCheckout` answers. */
const stripeCheckoutStateSchema = type({
  id: "string > 0",
  status: "string",
  subscription: "string > 0 | null",
})

const portalRequestSchema = type({
  customerId: "string > 0",
  returnUrl: "string.url",
})

const sessionResponseSchema = type({
  id: "string > 0",
  url: type("string.url").narrow((url, ctx) =>
    url.startsWith("https://") || ctx.mustBe("an https URL")
  ),
})

// JavaScript dates can represent up to 100 million days from the epoch.
const timestampSeconds = "0 <= number.integer <= 8640000000000"

const eventSchema = type({
  id: "string > 0",
  type: "string > 0",
  created: timestampSeconds,
  "api_version?": "string | null",
  data: { object: "object" },
})

const expandableId = type(STRIPE_ID).or({ id: STRIPE_ID }).pipe((ref) =>
  typeof ref === "string" ? ref : ref.id
)

/**
 * Names the fields a check refused, without their values. Apps log these messages, and the errors'
 * `summary` quotes a refused {@link expandableId} object whole, with a customer's email and name.
 */
const refusedFields = (errors: type.errors): string => {
  const fields = Object.keys(errors.byPath).join(", ")
  return fields === "" ? "not an object" : `missing or invalid ${fields}`
}

const stripeDisputeSchema = type({
  id: STRIPE_ID,
  charge: expandableId,
  "payment_intent?": expandableId.or("null"),
  status: "string > 0",
  evidence_details: { "due_by?": type(timestampSeconds).or("null") },
})

/** Read apart from {@link stripeDisputeSchema}, so an unreadable amount never loses the dispute. */
const stripeDisputedAmountSchema = type({
  // 9007199254740991 is Number.MAX_SAFE_INTEGER.
  amount: "0 <= number.integer <= 9007199254740991",
  currency: /^[A-Za-z]{3}$/,
}).pipe((disputed) => {
  const currency = disputed.currency.toUpperCase()
  return { amount: disputed.amount, currency, decimals: stripeDecimals(currency) }
})

/** The refund a `refund.failed` event carries. */
const stripeFailedRefundSchema = type({
  id: STRIPE_ID,
  "payment_intent?": expandableId.or("null"),
  "charge?": expandableId.or("null"),
  // 9007199254740991 is Number.MAX_SAFE_INTEGER.
  amount: "0 <= number.integer <= 9007199254740991",
  currency: /^[A-Za-z]{3}$/,
})

/** The part of a charge that `readCharge` answers. */
const stripeChargeOwnerSchema = type({
  id: STRIPE_ID,
  customer: expandableId.or("null"),
  created: timestampSeconds,
})

const stripeSubscriptionSchema = type({
  id: "string > 0",
  customer: "string > 0",
  status: "string",
  cancel_at_period_end: "boolean",
  "cancel_at?": "number.integer | null",
  trial_end: "number.integer | null",
  "metadata?": "Record<string, string> | null",
  items: {
    data: type({
      "id?": "string > 0",
      price: { id: "string > 0" },
      "quantity?": "number.integer >= 0 | null",
      "current_period_end?": "number.integer | null",
    }).array(),
  },
})

const stripeInvoiceSchema = type({
  id: "string > 0",
  customer: "string | null",
  currency: "string == 3",
  amount_paid: "number.integer >= 0",
  amount_due: "number.integer >= 0",
  "parent?": type({
    type: "string",
    "subscription_details?": type({ subscription: "string > 0" }).or("null"),
  }).or("null"),
})

/** What decides whether a checkout session reports a purchase, read before anything else. */
const stripeSessionKindSchema = type({
  mode: "string",
  payment_status: "string",
  "metadata?": "Record<string, string> | null",
})

/** A checkout session that reports a purchase. */
const stripePurchaseSessionSchema = type({
  id: "string > 0",
  amount_total: "number.integer >= 0",
  currency: "string == 3",
  customer: "string | null",
  payment_intent: "string | null",
  client_reference_id: "string | null",
})

/** A quantity as session metadata carries it: a positive integer in decimal. */
const METADATA_QUANTITY = /^[1-9][0-9]*$/

/** A page of paid invoices, each with its payments (`expand[]=data.payments`). */
const stripePaidInvoicesSchema = type({
  has_more: "boolean",
  data: type({
    id: "string > 0",
    amount_paid: "number.integer >= 0",
    status_transitions: { paid_at: "number.integer | null" },
    "paid_out_of_band?": "boolean",
    "payments?": type({
      "has_more?": "boolean",
      "total_count?": "number.integer >= 0",
      data: type({
        amount_paid: "number.integer >= 0 | null",
        currency: "string == 3",
        status: "string",
        "status_transitions?": { paid_at: "number.integer | null" },
        payment: {
          type: "string",
          "payment_intent?": "string | null",
          "payment_record?": "string | null",
          "charge?": "string | null",
        },
      }).array(),
    }).or("null"),
  }).array(),
})

/** One paid invoice of {@link stripePaidInvoicesSchema}. */
type PaidInvoice = typeof stripePaidInvoicesSchema.infer["data"][number]

/** What a paid invoice says about the payment that paid it, before its charge is read. */
interface InvoicePayment {
  paymentId: string
  invoiceId: string
  amount: number
  currency: string
  paidAt: Date
  paymentTime: number
  tied: boolean
}

/** The refund state of a charge: what a payment intent's `latest_charge` or a charge holds. */
const stripeChargeSchema = type({
  amount: "number.integer >= 0",
  amount_refunded: "number.integer >= 0",
  refunded: "boolean",
})

/**
 * A charge as a {@link PaidPayment} reads it: its refund state, whether it was disputed (required,
 * so a charge that does not say is refused rather than read as undisputed) and how it was paid.
 */
const stripePaidChargeSchema = stripeChargeSchema.and({
  disputed: "boolean",
  "payment_method_details?": type({
    type: "string",
    "card?": type({ "fingerprint?": "string | null" }).or("null"),
  }).or("null"),
})

/** The charge a `charge.refunded` event carries. */
const stripeRefundedChargeSchema = stripeChargeSchema.and({
  id: "string > 0",
  customer: "string | null",
  payment_intent: "string > 0 | null",
  currency: "string == 3",
})

/** Stripe's maximum page size and the page budget for either payment lookup. */
const PAYMENT_PAGE_SIZE = 100
const PAYMENT_PAGES = 20

const creditBalanceRequestSchema = type({
  customerId: STRIPE_ID,
  // A positive safe integer: 9007199254740991 is Number.MAX_SAFE_INTEGER.
  amount: "0 < number.integer <= 9007199254740991",
  currency: /^[A-Za-z]{3}$/,
  "description?": "0 < string <= 350",
  idempotencyKey: IDEMPOTENCY_KEY,
})

/** Stripe's customer balance transaction; a credit has a negative amount. */
const stripeBalanceTransactionSchema = type({
  id: "string > 0",
  amount: "number.integer",
  currency: "string == 3",
})

const stripeRefundSchema = type({
  id: "string > 0",
  amount: "number.integer >= 0",
  currency: "string == 3",
  status: "string | null",
})

/** One page of Stripe's refund list, newest first. */
const stripeRefundListSchema = type({ data: stripeRefundSchema.array() })

/** Maps a Stripe refund of `paymentId` to the provider-neutral {@link Refund}. */
const toRefund = (refund: typeof stripeRefundSchema.infer, paymentId: string): Refund => {
  const currency = refund.currency.toUpperCase()
  return {
    id: refund.id,
    paymentId,
    amount: refund.amount,
    currency,
    decimals: stripeDecimals(currency),
    // Stripe made the refund; a status it adds later must not read as "nothing changed".
    status: REFUND_STATUS.get(refund.status ?? "") ?? RefundStatus.Pending,
  }
}

/** Stripe's refund statuses; `requires_action` waits on the customer's bank like `pending`. */
const REFUND_STATUS = new Map<string, RefundStatus>(Object.entries({
  pending: RefundStatus.Pending,
  requires_action: RefundStatus.Pending,
  succeeded: RefundStatus.Succeeded,
  failed: RefundStatus.Failed,
  canceled: RefundStatus.Failed,
}))

/** Stripe's checkout session statuses. */
const CHECKOUT_STATUS = new Map<string, CheckoutStatus>(Object.entries({
  open: CheckoutStatus.Open,
  complete: CheckoutStatus.Complete,
  expired: CheckoutStatus.Expired,
}))

/** Stripe's subscription statuses, each mapped to one {@link SubscriptionStatus}. */
const STATUS = new Map<string, SubscriptionStatus>(Object.entries({
  trialing: SubscriptionStatus.Trialing,
  active: SubscriptionStatus.Active,
  past_due: SubscriptionStatus.PastDue,
  // Retries are exhausted but the subscription is kept open: the customer still owes money.
  unpaid: SubscriptionStatus.PastDue,
  canceled: SubscriptionStatus.Canceled,
  // The first payment never arrived and Stripe ended the subscription for good.
  incomplete_expired: SubscriptionStatus.Canceled,
  incomplete: SubscriptionStatus.Incomplete,
  paused: SubscriptionStatus.Paused,
}))

const SUBSCRIPTION_EVENTS = new Map<string, BillingEventType>(Object.entries({
  "customer.subscription.created": BillingEventType.SubscriptionCreated,
  "customer.subscription.updated": BillingEventType.SubscriptionUpdated,
  "customer.subscription.deleted": BillingEventType.SubscriptionCanceled,
}))

const PAYMENT_EVENTS = new Map<string, BillingEventType>(Object.entries({
  "invoice.paid": BillingEventType.PaymentSucceeded,
  "invoice.payment_failed": BillingEventType.PaymentFailed,
}))

/** The checkout session events that may report a paid purchase; the session says whether. */
const PURCHASE_EVENTS = new Set([
  "checkout.session.completed",
  "checkout.session.async_payment_succeeded",
])

/** A session's `payment_status` once nothing more is owed: paid, or nothing to pay. */
const PAID_SESSION = new Set(["paid", "no_payment_required"])

/**
 * The major release name of a Stripe API version, the part after the dot (`endive` in
 * `2026-09-30.endive`), or `""` for a version from before release names (`2024-06-20`).
 */
const majorRelease = (version: string): string => version.split(".")[1] ?? ""

const fromSeconds = (seconds: number | null | undefined): Date | null =>
  seconds === null || seconds === undefined ? null : new Date(seconds * 1000)

/** Rejects the plan list a provider cannot work with, at construction rather than at checkout. */
const checkedPlans = (plans: readonly PlanRef[]): readonly PlanRef[] => {
  if (!Array.isArray(plans) || plans.length === 0) {
    throw new Error("createStripeBilling: plans must list at least one plan")
  }
  /**
   * The periods each plan and offer pair is listed for so far; `undefined` stands for a listing
   * without one.
   */
  const periods = new Map<string, (BillingPeriod | undefined)[]>()
  const priceIds = new Set<string>()
  for (const plan of plans) {
    if (typeof plan?.planId !== "string" || plan.planId === "") {
      throw new Error("createStripeBilling: every plan needs a planId")
    }
    if (typeof plan.priceId !== "string" || plan.priceId === "") {
      throw new Error(`createStripeBilling: plan ${plan.planId} needs a priceId`)
    }
    if (plan.period !== undefined && billingPeriodSchema(plan.period) instanceof type.errors) {
      throw new Error(`createStripeBilling: plan ${plan.planId} has an unknown period`)
    }
    if (plan.offer !== undefined && offerSchema(plan.offer) instanceof type.errors) {
      throw new Error(
        `createStripeBilling: plan ${plan.planId} needs an offer of 1 to 200 characters`,
      )
    }
    const pair = JSON.stringify([plan.planId, plan.offer])
    const listed = periods.get(pair) ?? []
    // A plan listed again needs a new period on every listing, or checkout could not pick a price.
    if (listed.length > 0 && [...listed, plan.period].some((period) => period === undefined)) {
      throw new Error(`createStripeBilling: plan ${plan.planId} is listed twice`)
    }
    if (plan.period !== undefined && listed.includes(plan.period)) {
      throw new Error(`createStripeBilling: plan ${plan.planId} is listed twice for one period`)
    }
    if (priceIds.has(plan.priceId)) {
      throw new Error(`createStripeBilling: price ${plan.priceId} is mapped to two plans`)
    }
    periods.set(pair, [...listed, plan.period])
    priceIds.add(plan.priceId)
  }
  return plans.map((plan) => ({
    planId: plan.planId,
    priceId: plan.priceId,
    ...(plan.period === undefined ? {} : { period: plan.period }),
    ...(plan.offer === undefined ? {} : { offer: plan.offer }),
  }))
}

/**
 * Rejects the product list a provider cannot work with, at construction rather than at checkout.
 * Answers each product's price by its product ID.
 */
const checkedProducts = (products: readonly ProductRef[]): Map<string, string> => {
  const priceForProduct = new Map<string, string>()
  const priceIds = new Set<string>()
  for (const product of products) {
    if (productIdSchema(product?.productId) instanceof type.errors) {
      throw new Error("createStripeBilling: every product needs a productId of 1 to 200 characters")
    }
    if (typeof product.priceId !== "string" || product.priceId === "") {
      throw new Error(`createStripeBilling: product ${product.productId} needs a priceId`)
    }
    if (priceForProduct.has(product.productId)) {
      throw new Error(`createStripeBilling: product ${product.productId} is listed twice`)
    }
    if (priceIds.has(product.priceId)) {
      throw new Error(`createStripeBilling: price ${product.priceId} is mapped to two products`)
    }
    priceForProduct.set(product.productId, product.priceId)
    priceIds.add(product.priceId)
  }
  return priceForProduct
}

const requireSecret = (value: unknown, name: string): string => {
  if (typeof value !== "string" || value.trim() === "") {
    throw new Error(`createStripeBilling: ${name} is required`)
  }
  return value
}

/** Builds the Checkout Session form body, in a fixed order so a test can compare it exactly. */
const checkoutForm = (
  request: CheckoutRequest,
  priceId: string,
  managedPayments: boolean,
): URLSearchParams => {
  const form = new URLSearchParams()
  form.set("mode", "subscription")
  form.set("line_items[0][price]", priceId)
  form.set("line_items[0][quantity]", String(request.quantity ?? 1))
  form.set("success_url", request.successUrl)
  form.set("cancel_url", request.cancelUrl)
  if (request.customerId !== undefined) form.set("customer", request.customerId)
  if (request.customerEmail !== undefined) form.set("customer_email", request.customerEmail)
  if (request.reference !== undefined) {
    form.set("client_reference_id", request.reference)
    form.set(`subscription_data[metadata][${REFERENCE_KEY}]`, request.reference)
  }
  if (request.trialDays !== undefined) {
    form.set("subscription_data[trial_period_days]", String(request.trialDays))
  }
  if (request.trialWithoutPaymentMethod === true) {
    form.set("payment_method_collection", "if_required")
    form.set("subscription_data[trial_settings][end_behavior][missing_payment_method]", "cancel")
  }
  if (request.allowPromotionCodes === true) form.set("allow_promotion_codes", "true")
  if (request.expiresAt !== undefined) {
    form.set("expires_at", String(Math.floor(request.expiresAt.getTime() / 1000)))
  }
  setTax(form, request, managedPayments)
  return form
}

/**
 * Adds the Stripe Tax fields when the request asks for them, or turns on Managed Payments, which
 * calculates tax itself and refuses those fields.
 */
const setTax = (
  form: URLSearchParams,
  request: { customerId?: string; automaticTax?: boolean },
  managedPayments: boolean,
): void => {
  if (managedPayments) {
    form.set("managed_payments[enabled]", "true")
    return
  }
  if (request.automaticTax === true) {
    form.set("automatic_tax[enabled]", "true")
    form.set("billing_address_collection", "required")
    form.set("tax_id_collection[enabled]", "true")
    if (request.customerId !== undefined) {
      form.set("customer_update[address]", "auto")
      form.set("customer_update[name]", "auto")
    }
  }
}

/** Builds the one-time purchase Checkout Session form body, in a fixed order like the other. */
const purchaseForm = (
  request: PurchaseCheckoutRequest,
  priceId: string,
  managedPayments: boolean,
): URLSearchParams => {
  const quantity = String(request.quantity ?? 1)
  const form = new URLSearchParams()
  form.set("mode", "payment")
  form.set("line_items[0][price]", priceId)
  form.set("line_items[0][quantity]", quantity)
  form.set("success_url", request.successUrl)
  form.set("cancel_url", request.cancelUrl)
  if (request.customerId !== undefined) form.set("customer", request.customerId)
  if (request.customerEmail !== undefined) form.set("customer_email", request.customerEmail)
  // Payment mode creates no customer unless asked, and a refund or a later purchase needs one.
  if (request.customerId === undefined) form.set("customer_creation", "always")
  if (request.reference !== undefined) {
    form.set("client_reference_id", request.reference)
    form.set(`payment_intent_data[metadata][${REFERENCE_KEY}]`, request.reference)
  }
  // Webhook payloads carry no line items, so the event reads what was bought from here.
  form.set(`metadata[${PRODUCT_KEY}]`, request.productId)
  form.set(`metadata[${QUANTITY_KEY}]`, quantity)
  if (request.allowPromotionCodes === true) form.set("allow_promotion_codes", "true")
  setTax(form, request, managedPayments)
  return form
}

/**
 * A Stripe {@link BillingProvider}.
 *
 * Throws when `secretKey` is missing or blank, when `webhookSecret` is given but blank or not a
 * string (left out is allowed), or when `plans` is empty, lacks
 * an ID, has an unknown period or an offer that is not 1 to 200 characters, maps a price twice, or
 * lists a plan twice for one offer without a different period on each listing, or when `products`
 * lacks an ID, has one longer than 200 characters, or lists a product or a price twice: each is a
 * configuration error to catch at start-up, not on a
 * customer's checkout. Every other failure is a returned result. It has every optional member of
 * {@link BillingProvider}, so a caller needs no check before the operator actions.
 */
export function createStripeBilling(options: StripeBillingOptions): Required<BillingProvider> {
  const secretKey = requireSecret(options?.secretKey, "secretKey")
  const webhookSecret = options.webhookSecret === undefined
    ? undefined
    : requireSecret(options.webhookSecret, "webhookSecret")
  const plans = checkedPlans(options.plans)
  const priceForProduct = checkedProducts(options.products ?? [])
  const managedPayments = options.managedPayments === true
  const doFetch = options.fetch ?? globalThis.fetch
  const requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS
  if (!Number.isFinite(requestTimeoutMs) || requestTimeoutMs <= 0) {
    throw new Error("createStripeBilling: requestTimeoutMs must be a positive number")
  }
  const toleranceSeconds = options.toleranceSeconds
  if (
    toleranceSeconds !== undefined && (!Number.isFinite(toleranceSeconds) || toleranceSeconds <= 0)
  ) {
    throw new Error("createStripeBilling: toleranceSeconds must be a positive finite number")
  }

  /** Each configured price's listing: the only source of a subscription's period and offer. */
  const planForPrice = new Map(plans.map((plan) => [plan.priceId, plan]))

  /** The error, with any copy of the secret key cut out before it can reach a log. */
  const failure = (
    code: BillingError["code"],
    message: string,
    status: number | null = null,
  ): { ok: false; error: BillingError } => ({
    ok: false,
    error: { code, message: message.replaceAll(secretKey, "<REDACTED:STRIPE_KEY>"), status },
  })

  /**
   * Sends one request to Stripe and returns its JSON body, or the failure: no answer, a 2xx
   * answer cut off midway, an error status (with Stripe's own message), or a 2xx body that is not
   * JSON or exceeds `maxBytes`.
   */
  const send = async (
    method: "GET" | "POST" | "DELETE",
    path: string,
    form: URLSearchParams | undefined,
    idempotencyKey: string | undefined,
    maxBytes = MAX_RESPONSE_BYTES,
  ): Promise<Result<unknown, BillingError>> => {
    const headers: Record<string, string> = {
      Authorization: `Bearer ${secretKey}`,
      "Stripe-Version": STRIPE_API_VERSION,
    }
    if (form !== undefined) headers["Content-Type"] = "application/x-www-form-urlencoded"
    if (idempotencyKey !== undefined) headers["Idempotency-Key"] = idempotencyKey
    let response: Response
    try {
      response = await doFetch(`${API}${path}`, {
        method,
        headers,
        body: form?.toString(),
        redirect: "manual",
        signal: AbortSignal.timeout(requestTimeoutMs),
      })
    } catch (cause) {
      const timedOut = cause instanceof Error && cause.name === "TimeoutError"
      return failure(
        "network_error",
        timedOut
          ? `Stripe did not answer within ${requestTimeoutMs} ms`
          : `request to Stripe failed: ${cause instanceof Error ? cause.message : String(cause)}`,
      )
    }
    let body: unknown
    try {
      body = await readBoundedJson(response, { maxBytes, timeoutMs: 5_000 })
    } catch (cause) {
      await response.body?.cancel().catch(() => undefined)
      if (cause instanceof PayloadTooLargeError && response.ok) {
        return failure(
          "malformed_response",
          `Stripe's answer exceeded ${maxBytes} bytes`,
          response.status,
        )
      }
      // Only a body that arrived whole reaches the JSON parser, so on a 2xx answer any error but a
      // SyntaxError means it was cut off.
      if (response.ok && !(cause instanceof SyntaxError)) {
        return failure(
          "network_error",
          `Stripe's answer stopped arriving: ${
            cause instanceof Error ? cause.message : String(cause)
          }`,
        )
      }
      body = undefined
    }
    if (!response.ok) {
      const stripeMessage = (body as { error?: { message?: unknown } } | undefined)?.error?.message
      return failure(
        "provider_error",
        typeof stripeMessage === "string"
          ? `Stripe answered ${response.status}: ${stripeMessage}`
          : `Stripe answered ${response.status}`,
        response.status,
      )
    }
    return { ok: true, value: body }
  }

  /** POSTs a form to Stripe and returns the `{ id, url }` every session endpoint answers. */
  const postSession = async (
    path: string,
    form: URLSearchParams,
    idempotencyKey: string | undefined,
  ): Promise<Result<{ id: string; url: string }, BillingError>> => {
    const answer = await send("POST", path, form, idempotencyKey)
    if (!answer.ok) return answer
    const session = sessionResponseSchema(answer.value)
    if (session instanceof type.errors) {
      return failure("malformed_response", `Stripe's answer has no session: ${session.summary}`)
    }
    return { ok: true, value: { id: session.id, url: session.url } }
  }

  /** Maps a verified Stripe subscription object, or explains why it cannot. */
  const toSubscription = (object: unknown): Result<Subscription, string> => {
    const stripe = stripeSubscriptionSchema(object)
    if (stripe instanceof type.errors) return { ok: false, error: stripe.summary }
    const status = STATUS.get(stripe.status)
    if (status === undefined) {
      return { ok: false, error: `unknown subscription status ${JSON.stringify(stripe.status)}` }
    }
    const items = stripe.items.data
    const item = items.find((candidate) => planForPrice.has(candidate.price.id)) ?? items[0]
    const priceId = item?.price.id ?? null
    const plan = priceId === null ? undefined : planForPrice.get(priceId)
    const reference = stripe.metadata?.[REFERENCE_KEY]
    return {
      ok: true,
      value: {
        id: stripe.id,
        customerId: stripe.customer,
        status,
        planId: plan?.planId ?? null,
        priceId,
        ...(plan?.period === undefined ? {} : { period: plan.period }),
        ...(plan?.offer === undefined ? {} : { offer: plan.offer }),
        currentPeriodEnd: fromSeconds(item?.current_period_end),
        cancelAtPeriodEnd: stripe.cancel_at_period_end,
        cancelAt: fromSeconds(stripe.cancel_at),
        trialEnd: fromSeconds(stripe.trial_end),
        quantity: item?.quantity ?? null,
        reference: typeof reference === "string" && reference !== "" ? reference : null,
      },
    }
  }

  /**
   * Maps a verified Stripe invoice to the payment of a payment event, or explains why it cannot.
   * A succeeded payment carries what was paid; a failed one what was due.
   */
  const toPayment = (paymentType: BillingEventType, object: unknown): Result<Payment, string> => {
    const invoice = stripeInvoiceSchema(object)
    if (invoice instanceof type.errors) return { ok: false, error: invoice.summary }
    const currency = invoice.currency.toUpperCase()
    const parent = invoice.parent
    return {
      ok: true,
      value: {
        invoiceId: invoice.id,
        customerId: invoice.customer,
        subscriptionId: parent?.type === "subscription_details"
          ? parent.subscription_details?.subscription ?? null
          : null,
        amount: paymentType === BillingEventType.PaymentSucceeded
          ? invoice.amount_paid
          : invoice.amount_due,
        currency,
        decimals: stripeDecimals(currency),
      },
    }
  }

  /**
   * Maps a verified checkout session to a paid purchase, or `null` when it reports none: a
   * subscription checkout, a payment still on its way (a delayed method; its
   * `async_payment_succeeded` follows), or a session without `spy4x_product_id` in metadata.
   * With that key present, a paid payment session must carry valid purchase data.
   */
  const toPurchase = (object: unknown): Result<Purchase | null, string> => {
    const kind = stripeSessionKindSchema(object)
    if (kind instanceof type.errors) return { ok: false, error: kind.summary }
    if (kind.mode !== "payment" || !PAID_SESSION.has(kind.payment_status)) {
      return { ok: true, value: null }
    }
    const productId = kind.metadata?.[PRODUCT_KEY]
    if (productId === undefined) return { ok: true, value: null }
    if (productIdSchema(productId) instanceof type.errors) {
      return { ok: false, error: "metadata product ID is empty or longer than 200 characters" }
    }
    const quantity = kind.metadata?.[QUANTITY_KEY] ?? ""
    if (!METADATA_QUANTITY.test(quantity) || !Number.isSafeInteger(Number(quantity))) {
      return { ok: false, error: "metadata quantity is not a positive integer" }
    }
    const session = stripePurchaseSessionSchema(object)
    if (session instanceof type.errors) return { ok: false, error: session.summary }
    const currency = session.currency.toUpperCase()
    return {
      ok: true,
      value: {
        checkoutId: session.id,
        productId,
        quantity: Number(quantity),
        customerId: session.customer,
        paymentId: session.payment_intent,
        reference: session.client_reference_id,
        amount: session.amount_total,
        currency,
        decimals: stripeDecimals(currency),
      },
    }
  }

  /** Maps a verified, refunded Stripe charge to the refund of a refund event. */
  const toRefundedPayment = (object: unknown): Result<RefundedPayment, string> => {
    const charge = stripeRefundedChargeSchema(object)
    if (charge instanceof type.errors) return { ok: false, error: charge.summary }
    const currency = charge.currency.toUpperCase()
    return {
      ok: true,
      value: {
        paymentId: charge.payment_intent ?? charge.id,
        customerId: charge.customer,
        amount: charge.amount,
        amountRefunded: charge.amount_refunded,
        refunded: charge.refunded,
        currency,
        decimals: stripeDecimals(currency),
      },
    }
  }

  /**
   * POSTs a change to a subscription and returns the subscription after it. The path is built from
   * an ID that already passed {@link STRIPE_ID}.
   */
  const postSubscription = async (
    subscriptionId: string,
    form: URLSearchParams,
    idempotencyKey: string,
  ): Promise<Result<Subscription, BillingError>> => {
    const updated = await send("POST", `/subscriptions/${subscriptionId}`, form, idempotencyKey)
    if (!updated.ok) return updated
    const after = toSubscription(updated.value)
    if (!after.ok) return failure("malformed_response", `Stripe's subscription: ${after.error}`)
    return after
  }

  /** Reads a payment intent's latest charge, or a charge, as Stripe holds it, still unchecked. */
  const fetchCharge = async (paymentId: string): Promise<Result<unknown, BillingError>> => {
    const isIntent = paymentId.startsWith("pi_")
    const answer = await send(
      "GET",
      isIntent ? `/payment_intents/${paymentId}?expand[]=latest_charge` : `/charges/${paymentId}`,
      undefined,
      undefined,
    )
    if (!answer.ok) return answer
    return {
      ok: true,
      value: isIntent
        ? (answer.value as { latest_charge?: unknown } | null)?.latest_charge
        : answer.value,
    }
  }

  /**
   * Picks the invoice's earliest payment by settlement time, or its newest with `latest`. The
   * answer's `paidAt` is the invoice date.
   */
  const invoicePayment = (
    invoice: PaidInvoice,
    latest: boolean,
  ): Result<InvoicePayment | null, BillingError> => {
    if (invoice.amount_paid === 0) return { ok: true, value: null }
    const { payments } = invoice
    const incomplete = () =>
      failure(
        "malformed_response",
        `Stripe's invoice ${invoice.id} has incomplete payment details`,
      )
    if (
      payments?.has_more ||
      (payments?.total_count !== undefined && payments.total_count !== payments.data.length)
    ) {
      return incomplete()
    }
    let selected: InvoicePayment | null = null
    let accounted = 0
    const entries = payments?.data ?? []
    const split = entries.reduce(
      (count, entry) => entry.status === "paid" && entry.amount_paid !== 0 ? count + 1 : count,
      0,
    ) > 1
    const strict = latest || split
    const paidAt = fromSeconds(invoice.status_transitions.paid_at)

    const hasMatchingPaymentId = (payment: typeof entries[number]["payment"]): boolean => {
      const charge = payment.type === "charge" && payment.charge?.startsWith("ch_") &&
        !payment.payment_intent
      const intent = payment.type === "payment_intent" &&
        payment.payment_intent?.startsWith("pi_") &&
        !payment.charge
      return !!(charge || intent) && !payment.payment_record
    }

    /** Only a single payment can safely inherit its invoice's timestamp. */
    const settlementTime = (entry: typeof entries[number], invoiceDate: Date): number | null => {
      const seconds = entry.status_transitions?.paid_at
      if (
        (seconds === null && strict) ||
        (seconds === undefined && (split || (latest && entries.length > 1)))
      ) {
        return null
      }
      const time = typeof seconds === "number" ? seconds * 1000 : invoiceDate.getTime()
      return Number.isFinite(new Date(time).getTime()) ? time : null
    }

    for (const entry of entries) {
      if (entry.status !== "paid") {
        if (entry.status !== "open" && entry.status !== "canceled") return incomplete()
        continue
      }
      const { payment, amount_paid: amount } = entry
      if (!amount) {
        if (strict && amount === null) return incomplete()
        continue
      }
      accounted += amount
      const paymentId = payment.payment_intent ?? payment.charge
      if (strict && !hasMatchingPaymentId(payment)) return incomplete()
      if (paymentId === undefined || paymentId === null) continue
      if (!PAYMENT_ID.test(paymentId)) {
        return failure("malformed_response", "Stripe's invoice payment has an unknown ID")
      }
      if (!paidAt || !Number.isFinite(paidAt.getTime())) return incomplete()
      const paymentTime = settlementTime(entry, paidAt)
      if (paymentTime === null) return incomplete()
      if (selected && paymentTime === selected.paymentTime) selected.tied = true
      if (
        selected === null ||
        (latest ? paymentTime > selected.paymentTime : paymentTime < selected.paymentTime)
      ) {
        selected = {
          tied: false,
          paymentId,
          invoiceId: invoice.id,
          amount,
          currency: entry.currency.toUpperCase(),
          paidAt,
          paymentTime,
        }
      }
    }
    if (
      !invoice.paid_out_of_band &&
      (latest ? accounted < invoice.amount_paid : accounted !== invoice.amount_paid)
    ) {
      return incomplete()
    }
    return { ok: true, value: selected }
  }

  /** Reads the charge of an invoice's payment: its refund state, dispute and card. */
  const toPaidPayment = async (
    found: InvoicePayment,
  ): Promise<Result<PaidPayment, BillingError>> => {
    const object = await fetchCharge(found.paymentId)
    if (!object.ok) return object
    const charge = stripePaidChargeSchema(object.value)
    if (charge instanceof type.errors) {
      return failure(
        "malformed_response",
        `Stripe's charge of ${found.paymentId}: ${charge.summary}`,
      )
    }
    const details = charge.payment_method_details
    return {
      ok: true,
      value: {
        id: found.paymentId,
        invoiceId: found.invoiceId,
        amount: found.amount,
        currency: found.currency,
        decimals: stripeDecimals(found.currency),
        paidAt: found.paidAt,
        amountRefunded: charge.amount_refunded,
        refunded: charge.refunded,
        disputed: charge.disputed,
        // Wallet payments (Apple Pay, Google Pay) are card payments too, though Stripe may report
        // the tokenized number's fingerprint instead of the physical card's.
        cardFingerprint: details?.type === "card" ? details.card?.fingerprint ?? null : null,
      },
    }
  }

  /** Stripe sorts by invoice creation, so a later page can still change either answer. */
  const readPayment = async (
    scope: "customer" | "subscription",
    id: string,
  ): Promise<Result<PaidPayment | null, BillingError>> => {
    const latest = scope === "subscription"
    let best: InvoicePayment | null = null
    let startingAfter: string | undefined
    for (let page = 0; page < PAYMENT_PAGES; page++) {
      const query = new URLSearchParams()
      query.set(scope, id)
      query.set("status", "paid")
      query.set("limit", String(PAYMENT_PAGE_SIZE))
      query.append("expand[]", "data.payments")
      if (startingAfter !== undefined) query.set("starting_after", startingAfter)
      const answer = await send(
        "GET",
        `/invoices?${query}`,
        undefined,
        undefined,
        MAX_INVOICES_RESPONSE_BYTES,
      )
      if (!answer.ok) return answer
      const invoices = stripePaidInvoicesSchema(answer.value)
      if (invoices instanceof type.errors) {
        return failure("malformed_response", `Stripe's invoices: ${invoices.summary}`)
      }
      for (const invoice of invoices.data) {
        const found = invoicePayment(invoice, latest)
        if (!found.ok) return found
        const candidate = found.value
        if (candidate === null) continue
        // Equal times favor the older invoice for first, but cannot resolve a split tie.
        if (
          best === null ||
          (latest
            ? candidate.paymentTime > best.paymentTime
            : candidate.paymentTime < best.paymentTime ||
              (candidate.paymentTime === best.paymentTime && !best.tied))
        ) best = candidate
      }
      if (!invoices.has_more) {
        if (!latest && best?.tied) {
          return failure("malformed_response", "Stripe's first payment is ambiguous")
        }
        return best === null ? { ok: true, value: null } : await toPaidPayment(best)
      }
      const last = invoices.data.at(-1)
      if (last === undefined) {
        return failure(
          "malformed_response",
          `Stripe's invoices: an empty page with more after it`,
        )
      }
      startingAfter = last.id
    }
    return failure(
      "provider_error",
      `Stripe's ${scope} invoice history exceeds ${PAYMENT_PAGES} pages`,
    )
  }

  /**
   * The newest refund of a payment that has nothing left to refund, or `null` when money is still
   * left on it or Stripe cannot be read. Only a full refund is offered, so a fully refunded
   * payment is what a refund that went through leaves behind.
   */
  const readDoneRefund = async (paymentId: string): Promise<Refund | null> => {
    const object = await fetchCharge(paymentId)
    const charge = object.ok ? stripeChargeSchema(object.value) : undefined
    if (charge === undefined || charge instanceof type.errors || !charge.refunded) return null
    const query = new URLSearchParams()
    query.set(paymentId.startsWith("pi_") ? "payment_intent" : "charge", paymentId)
    query.set("limit", "1")
    const answer = await send("GET", `/refunds?${query}`, undefined, undefined)
    if (!answer.ok) return null
    const list = stripeRefundListSchema(answer.value)
    const newest = list instanceof type.errors ? undefined : list.data[0]
    return newest === undefined ? null : toRefund(newest, paymentId)
  }

  return {
    async createCheckout(request) {
      const checked = checkoutRequestSchema(withoutUndefined(request))
      if (checked instanceof type.errors) {
        return failure("invalid_request", `checkout request: ${checked.summary}`)
      }
      if (checked.customerId !== undefined && checked.customerEmail !== undefined) {
        return failure("invalid_request", "checkout request: pass customerId or customerEmail")
      }
      if (checked.trialWithoutPaymentMethod === true && checked.trialDays === undefined) {
        return failure(
          "invalid_request",
          "checkout request: trialWithoutPaymentMethod needs trialDays",
        )
      }
      const listings = plans.filter((plan) =>
        plan.planId === checked.planId && plan.offer === checked.offer
      )
      const name = `plan ${JSON.stringify(checked.planId)}` +
        (checked.offer === undefined ? "" : ` offer ${JSON.stringify(checked.offer)}`)
      if (checked.period === undefined && listings.length > 1) {
        return failure(
          "invalid_request",
          `checkout request: ${name} needs a period`,
        )
      }
      const listing = checked.period === undefined
        ? listings[0]
        : listings.find((plan) => plan.period === checked.period)
      if (listing === undefined) {
        return failure(
          "unknown_plan",
          checked.period === undefined
            ? `${name} is not configured`
            : `${name} is not configured for that period`,
        )
      }
      const result = await postSession(
        "/checkout/sessions",
        checkoutForm(checked, listing.priceId, managedPayments),
        checked.idempotencyKey,
      )
      return result.ok ? { ok: true, value: result.value satisfies CheckoutSession } : result
    },

    async readCheckout(request) {
      const checked = checkoutStateRequestSchema(request)
      if (checked instanceof type.errors) {
        return failure("invalid_request", `checkout state request: ${checked.summary}`)
      }
      const path = `/checkout/sessions/${checked.checkoutId}`
      const answer = await send("GET", path, undefined, undefined)
      if (!answer.ok) return answer
      const session = stripeCheckoutStateSchema(answer.value)
      if (session instanceof type.errors) {
        return failure("malformed_response", `Stripe's checkout session: ${session.summary}`)
      }
      const status = CHECKOUT_STATUS.get(session.status)
      if (status === undefined) {
        return failure(
          "malformed_response",
          `Stripe's checkout session: unknown status ${JSON.stringify(session.status)}`,
        )
      }
      if (session.id !== checked.checkoutId) {
        return failure("malformed_response", "Stripe answered with another checkout session")
      }
      const value: CheckoutState = { id: session.id, status, subscriptionId: session.subscription }
      return { ok: true, value }
    },

    async createPurchaseCheckout(request) {
      const checked = purchaseCheckoutRequestSchema(withoutUndefined(request))
      if (checked instanceof type.errors) {
        return failure("invalid_request", `purchase checkout request: ${checked.summary}`)
      }
      if (checked.customerId !== undefined && checked.customerEmail !== undefined) {
        return failure(
          "invalid_request",
          "purchase checkout request: pass customerId or customerEmail",
        )
      }
      const priceId = priceForProduct.get(checked.productId)
      if (priceId === undefined) {
        return failure(
          "unknown_plan",
          `product ${JSON.stringify(checked.productId)} is not configured`,
        )
      }
      const result = await postSession(
        "/checkout/sessions",
        purchaseForm(checked, priceId, managedPayments),
        checked.idempotencyKey,
      )
      return result.ok ? { ok: true, value: result.value satisfies CheckoutSession } : result
    },

    async updateQuantity(request: QuantityRequest) {
      const checked = quantityRequestSchema(withoutUndefined(request))
      if (checked instanceof type.errors) {
        return failure("invalid_request", `quantity request: ${checked.summary}`)
      }
      const path = `/subscriptions/${checked.subscriptionId}`
      // The change names the subscription item, so read which item bills the plan first.
      const current = await send("GET", path, undefined, undefined)
      if (!current.ok) return current
      const before = stripeSubscriptionSchema(current.value)
      if (before instanceof type.errors) {
        return failure("malformed_response", `Stripe's subscription: ${before.summary}`)
      }
      const billed = before.items.data.filter((candidate) => planForPrice.has(candidate.price.id))
      const item = billed[0]
      if (item === undefined) {
        return failure("unknown_plan", `subscription bills no configured plan`)
      }
      // Two seat counts would leave the change ambiguous; the subscription is fixed in Stripe.
      if (billed.length > 1) {
        return failure("invalid_request", `subscription bills ${billed.length} configured plans`)
      }
      if (item.id === undefined) {
        return failure("malformed_response", `Stripe's subscription item has no ID`)
      }
      const form = new URLSearchParams()
      form.set("items[0][id]", item.id)
      form.set("items[0][quantity]", String(checked.quantity))
      // Pinned rather than left to Stripe's default: the rest of the period goes to the next
      // invoice as a charge or a credit, and nothing is charged now.
      form.set("proration_behavior", "create_prorations")
      const updated = await send("POST", path, form, checked.idempotencyKey)
      if (!updated.ok) return updated
      const after = toSubscription(updated.value)
      if (!after.ok) return failure("malformed_response", `Stripe's subscription: ${after.error}`)
      return after
    },

    async readSubscription(request) {
      const checked = subscriptionIdSchema(request)
      if (checked instanceof type.errors) {
        return failure("invalid_request", `subscription request: ${checked.summary}`)
      }
      const path = `/subscriptions/${checked.subscriptionId}`
      const answer = await send("GET", path, undefined, undefined)
      if (!answer.ok) return answer
      const subscription = toSubscription(answer.value)
      if (!subscription.ok) {
        return failure("malformed_response", `Stripe's subscription: ${subscription.error}`)
      }
      return subscription
    },

    async readLastPayment(request) {
      const checked = subscriptionIdSchema(request)
      if (checked instanceof type.errors) {
        return failure("invalid_request", `last payment request: ${checked.summary}`)
      }
      return await readPayment("subscription", checked.subscriptionId)
    },

    async readFirstPayment(request) {
      const checked = customerIdSchema(request)
      if (checked instanceof type.errors) {
        return failure("invalid_request", `first payment request: ${checked.summary}`)
      }
      return await readPayment("customer", checked.customerId)
    },

    async readCharge(request) {
      const checked = chargeIdSchema(request)
      if (checked instanceof type.errors) {
        return failure("invalid_request", `charge request: ${checked.summary}`)
      }
      const answer = await fetchCharge(checked.chargeId)
      if (!answer.ok) return answer
      const charge = stripeChargeOwnerSchema(answer.value)
      if (charge instanceof type.errors) {
        return failure("malformed_response", `Stripe's charge: ${refusedFields(charge)}`)
      }
      if (charge.id !== checked.chargeId) {
        return failure("malformed_response", "Stripe answered another charge")
      }
      return {
        ok: true,
        value: {
          id: charge.id,
          customerId: charge.customer,
          createdAt: new Date(charge.created * 1000),
        },
      }
    },

    async creditBalance(request) {
      const checked = creditBalanceRequestSchema(withoutUndefined(request))
      if (checked instanceof type.errors) {
        return failure("invalid_request", `credit request: ${checked.summary}`)
      }
      const currency = checked.currency.toUpperCase()
      const form = new URLSearchParams()
      // Stripe writes a credit as a negative amount: it lowers what the customer owes.
      form.set("amount", String(-checked.amount))
      form.set("currency", currency.toLowerCase())
      if (checked.description !== undefined) form.set("description", checked.description)
      const answer = await send(
        "POST",
        `/customers/${checked.customerId}/balance_transactions`,
        form,
        checked.idempotencyKey,
      )
      if (!answer.ok) return answer
      const transaction = stripeBalanceTransactionSchema(answer.value)
      if (transaction instanceof type.errors) {
        return failure("malformed_response", `Stripe's balance transaction: ${transaction.summary}`)
      }
      if (
        transaction.amount !== -checked.amount || transaction.currency.toUpperCase() !== currency
      ) {
        return failure(
          "malformed_response",
          `Stripe's balance transaction is ${transaction.amount} ${transaction.currency}, ` +
            `not the credit of ${-checked.amount} ${currency.toLowerCase()} asked for`,
        )
      }
      return {
        ok: true,
        value: {
          id: transaction.id,
          amount: checked.amount,
          currency,
          decimals: stripeDecimals(currency),
        } satisfies BalanceCredit,
      }
    },

    async refundPayment(request) {
      const checked = refundRequestSchema(request)
      if (checked instanceof type.errors) {
        return failure("invalid_request", `refund request: ${checked.summary}`)
      }
      // No amount: Stripe refunds everything not refunded yet, which is the only refund offered.
      const form = new URLSearchParams()
      form.set(checked.paymentId.startsWith("pi_") ? "payment_intent" : "charge", checked.paymentId)
      const answer = await send("POST", "/refunds", form, checked.idempotencyKey)
      if (!answer.ok) {
        // A retry after Stripe's 24-hour key window is a new request, which Stripe refuses because
        // the payment is refunded already. Read it back, so a refund that went through answers
        // success.
        if (answer.error.code !== "provider_error" || (answer.error.status ?? 500) >= 500) {
          return answer
        }
        const done = await readDoneRefund(checked.paymentId)
        return done === null ? answer : { ok: true, value: done }
      }
      const refund = stripeRefundSchema(answer.value)
      if (refund instanceof type.errors) {
        return failure("malformed_response", `Stripe's refund: ${refund.summary}`)
      }
      return { ok: true, value: toRefund(refund, checked.paymentId) }
    },

    async setTrialEnd(request) {
      const checked = trialEndRequestSchema(request)
      if (checked instanceof type.errors) {
        return failure("invalid_request", `trial end request: ${checked.summary}`)
      }
      // arktype's `Date` refuses an invalid date, so this is always a whole number of seconds.
      const form = new URLSearchParams()
      form.set("trial_end", String(Math.floor(checked.trialEnd.getTime() / 1000)))
      // Pinned: moving the trial end neither credits the paid time left nor charges for it.
      form.set("proration_behavior", "none")
      return await postSubscription(checked.subscriptionId, form, checked.idempotencyKey)
    },

    async cancelNow(request) {
      const checked = cancelRequestSchema(request)
      if (checked instanceof type.errors) {
        return failure("invalid_request", `cancel request: ${checked.summary}`)
      }
      const path = `/subscriptions/${checked.subscriptionId}`
      // Pinned to Stripe's defaults: no credit for the unused time and no final invoice.
      const cancelled = await send(
        "DELETE",
        `${path}?invoice_now=false&prorate=false`,
        undefined,
        checked.idempotencyKey,
      )
      if (cancelled.ok) {
        const after = toSubscription(cancelled.value)
        if (!after.ok) return failure("malformed_response", `Stripe's subscription: ${after.error}`)
        return after
      }
      // Stripe ignores the idempotency key on DELETE, and a second cancel of an ended subscription
      // is an error. Read it back, so a retry of a cancel that went through answers success.
      if (cancelled.error.code !== "provider_error" || (cancelled.error.status ?? 500) >= 500) {
        return cancelled
      }
      const current = await send("GET", path, undefined, undefined)
      if (!current.ok) return cancelled
      const now = toSubscription(current.value)
      return now.ok && now.value.status === SubscriptionStatus.Canceled ? now : cancelled
    },

    async setCancelAtPeriodEnd(request) {
      const checked = cancelAtPeriodEndRequestSchema(request)
      if (checked instanceof type.errors) {
        return failure("invalid_request", `cancel at period end request: ${checked.summary}`)
      }
      const form = new URLSearchParams()
      form.set("cancel_at_period_end", String(checked.cancelAtPeriodEnd))
      return await postSubscription(checked.subscriptionId, form, checked.idempotencyKey)
    },

    async createPortalSession(request) {
      const checked = portalRequestSchema(request)
      if (checked instanceof type.errors) {
        return failure("invalid_request", `portal request: ${checked.summary}`)
      }
      const form = new URLSearchParams()
      form.set("customer", checked.customerId)
      form.set("return_url", checked.returnUrl)
      const result = await postSession("/billing_portal/sessions", form, undefined)
      return result.ok ? { ok: true, value: result.value satisfies PortalSession } : result
    },

    async parseEvent(rawBody, headers): Promise<ParseEventResult> {
      if (webhookSecret === undefined) {
        return {
          ok: false,
          reason: "invalid_secret",
          message: "this provider was created without a webhook secret",
        }
      }
      // Nothing reads the body before this line: an unverified payload is never parsed.
      const verified = await verifyWebhookRequest(rawBody, headers, {
        secret: webhookSecret,
        combinedHeader: STRIPE_SIGNATURE_HEADER,
        clock: options.clock,
        toleranceSeconds,
      })
      if (!verified.ok) return verified

      const malformed = (message: string): ParseEventResult => ({
        ok: false,
        reason: "malformed_payload",
        message,
      })
      let json: unknown
      try {
        json = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(verified.body))
      } catch {
        return malformed("event body is not JSON")
      }
      const event = eventSchema(json)
      if (event instanceof type.errors) return malformed(`event: ${event.summary}`)
      const occurredAt = new Date(event.created * 1000)

      const subscriptionType = SUBSCRIPTION_EVENTS.get(event.type)
      const paymentType = PAYMENT_EVENTS.get(event.type)
      const purchaseEvent = PURCHASE_EVENTS.has(event.type)
      const refundEvent = event.type === "charge.refunded"
      const disputeEvent = event.type === "charge.dispute.created" ||
        event.type === "charge.dispute.closed"
      const refundFailedEvent = event.type === "refund.failed"
      // Another major release moves fields this adapter reads as optional, so the event would
      // pass with them silently null. A monthly version of the same release has no breaking
      // change. Only handled events are checked: the rest parse to `null`.
      const version = event.api_version ?? null
      if (
        (subscriptionType !== undefined || paymentType !== undefined || purchaseEvent ||
          refundEvent || disputeEvent || refundFailedEvent) &&
        (version === null || majorRelease(version) !== majorRelease(STRIPE_API_VERSION))
      ) {
        return {
          ok: false,
          reason: "unsupported_api_version",
          message: `${event.type}: API version ${JSON.stringify(version)}, expected a ` +
            `".${
              majorRelease(STRIPE_API_VERSION)
            }" version: put the webhook endpoint on that release`,
        }
      }

      if (disputeEvent) {
        const dispute = stripeDisputeSchema(event.data.object)
        if (dispute instanceof type.errors) {
          return malformed(`${event.type}: ${refusedFields(dispute)}`)
        }
        const disputedAmount = stripeDisputedAmountSchema(event.data.object)
        return {
          ok: true,
          event: null,
          dispute: {
            id: event.id,
            occurredAt,
            phase: event.type === "charge.dispute.created" ? "created" : "closed",
            disputeId: dispute.id,
            chargeId: dispute.charge,
            paymentIntentId: dispute.payment_intent ?? null,
            status: dispute.status,
            evidenceDueBy: fromSeconds(dispute.evidence_details.due_by),
            disputedAmount: disputedAmount instanceof type.errors ? null : disputedAmount,
          },
        }
      }

      if (refundFailedEvent) {
        const refund = stripeFailedRefundSchema(event.data.object)
        if (refund instanceof type.errors) {
          return malformed(`${event.type}: ${refusedFields(refund)}`)
        }
        const currency = refund.currency.toUpperCase()
        return {
          ok: true,
          event: null,
          refundFailure: {
            id: event.id,
            occurredAt,
            refundId: refund.id,
            paymentId: refund.payment_intent ?? refund.charge ?? null,
            amount: refund.amount,
            currency,
            decimals: stripeDecimals(currency),
          },
        }
      }

      if (subscriptionType !== undefined) {
        const subscription = toSubscription(event.data.object)
        if (!subscription.ok) return malformed(`${event.type}: ${subscription.error}`)
        const parsed: BillingEvent = {
          id: event.id,
          type: subscriptionType as
            | BillingEventType.SubscriptionCreated
            | BillingEventType.SubscriptionUpdated
            | BillingEventType.SubscriptionCanceled,
          occurredAt,
          subscription: subscription.value,
        }
        return { ok: true, event: parsed }
      }

      if (paymentType !== undefined) {
        const payment = toPayment(paymentType, event.data.object)
        if (!payment.ok) return malformed(`${event.type}: ${payment.error}`)
        const parsed: BillingEvent = {
          id: event.id,
          type: paymentType as BillingEventType.PaymentSucceeded | BillingEventType.PaymentFailed,
          occurredAt,
          payment: payment.value,
        }
        return { ok: true, event: parsed }
      }

      if (purchaseEvent) {
        const purchase = toPurchase(event.data.object)
        if (!purchase.ok) return malformed(`${event.type}: ${purchase.error}`)
        if (purchase.value === null) return { ok: true, event: null }
        const parsed: BillingEvent = {
          id: event.id,
          type: BillingEventType.PurchaseCompleted,
          occurredAt,
          purchase: purchase.value,
        }
        return { ok: true, event: parsed }
      }

      if (refundEvent) {
        const refund = toRefundedPayment(event.data.object)
        if (!refund.ok) return malformed(`${event.type}: ${refund.error}`)
        const parsed: BillingEvent = {
          id: event.id,
          type: BillingEventType.PaymentRefunded,
          occurredAt,
          refund: refund.value,
        }
        return { ok: true, event: parsed }
      }

      return { ok: true, event: null }
    },
  }
}
