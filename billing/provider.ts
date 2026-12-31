/**
 * The provider-neutral half of `@spy4x/billing`: what an app calls to take a payment, and what a
 * verified webhook turns into. An adapter (Stripe today, `./stripe`) implements
 * {@link BillingProvider}; the app never sees a provider's own payload.
 *
 * Money is a whole number in the provider's unit for that currency, with its decimal count beside
 * it, ready for `formatMoney` from `@spy4x/platform/universal/money`. Nothing here stores
 * anything: the app owns its database and records what an event says.
 *
 * @module
 */

import type { Result } from "@spy4x/platform/universal/result"
import type { WebhookRejectReason } from "@spy4x/integrations/webhooks"

/** Where a subscription stands, as every provider reports it. Starts at 1, like every enum here. */
export enum SubscriptionStatus {
  /** In a free trial; nothing has been charged yet. */
  Trialing = 1,
  /** Paid up. */
  Active,
  /**
   * A payment failed or is overdue. The provider may still be retrying, or may have given up and
   * left the subscription open with no end (Stripe's `unpaid`), so an app that keeps the paid plan
   * during this status must end its own grace period after a fixed time.
   */
  PastDue,
  /** Ended. No further invoices. */
  Canceled,
  /** Created, but the first payment has not gone through yet. */
  Incomplete,
  /** Paused by the provider, for example because a trial ended without a payment method. */
  Paused,
}

/** What happened, as the discriminant of {@link BillingEvent}. */
export enum BillingEventType {
  /** A subscription was created. */
  SubscriptionCreated = 1,
  /** A subscription changed: status, plan, period or cancellation schedule. */
  SubscriptionUpdated,
  /** A subscription ended. */
  SubscriptionCanceled,
  /** An invoice was paid. */
  PaymentSucceeded,
  /** A payment attempt for an invoice failed. */
  PaymentFailed,
  /** A one-time purchase was paid. */
  PurchaseCompleted,
  /** A payment was refunded, in part or in full. */
  PaymentRefunded,
}

/** How often a price bills. Starts at 1, like every enum here. */
export enum BillingPeriod {
  /** Billed every month. */
  Monthly = 1,
  /** Billed every year. */
  Yearly,
}

/** Where a hosted checkout stands, as {@link BillingProvider.readCheckout} reports it. */
export enum CheckoutStatus {
  /** Can still be paid. */
  Open = 1,
  /** Finished by the customer. The payment may still be processing. */
  Complete,
  /**
   * Expired, by running out of time or by being expired early in Stripe. It can no longer be paid.
   */
  Expired,
}

/**
 * One of the app's plans, mapped to the provider's price that bills it. A plan sold for several
 * periods is listed once per period, each with its own price and {@link period}. Another price of
 * the same plan is listed again with an {@link offer}.
 */
export interface PlanRef {
  /** The app's own plan ID, the only plan name the app ever passes in or reads back. */
  planId: string
  /** The provider's price ID for that plan, such as Stripe's `price_…`. */
  priceId: string
  /**
   * How often {@link priceId} bills. Optional: a plan with one price may leave it out, and a
   * {@link Subscription} on that price then has no {@link Subscription.period}. Required on every
   * listing of a plan listed more than once with the same {@link offer}.
   */
  period?: BillingPeriod
  /**
   * Marks another price of the same plan, such as `founding`, 1 to 200 characters. Only a
   * {@link CheckoutRequest} that names the offer is billed at it. Leave it out for the plan's
   * regular price.
   */
  offer?: string
}

/** One of the app's one-time products, mapped to the provider's price that sells it. */
export interface ProductRef {
  /** The app's own product ID, the only product name the app ever passes in or reads back. */
  productId: string
  /** The provider's one-time price ID for that product, such as Stripe's `price_…`. */
  priceId: string
}

/** A subscription as an event or {@link BillingProvider.readSubscription} reports it. */
export interface Subscription {
  /** The provider's subscription ID. */
  id: string
  /** The provider's customer ID. */
  customerId: string
  /** Where the subscription stands now. */
  status: SubscriptionStatus
  /** The app's plan ID, or `null` when the subscription's price is in no {@link PlanRef}. */
  planId: string | null
  /** The provider's price ID the subscription bills, or `null` when it has no item. */
  priceId: string | null
  /**
   * The {@link PlanRef.period} of the {@link PlanRef} that maps {@link priceId}. Absent when the
   * price is in no {@link PlanRef}, or in one without a period. It comes from the price the
   * provider reports, never from the checkout request.
   */
  period?: BillingPeriod
  /**
   * The {@link PlanRef.offer} of the {@link PlanRef} that maps {@link priceId}. Absent when the
   * price is in no {@link PlanRef}, or in one without an offer. Optional so that an app's existing
   * doubles of this type still compile.
   */
  offer?: string
  /** End of the period already paid for, or `null` when the provider gives none. */
  currentPeriodEnd: Date | null
  /** `true` when the subscription ends at {@link currentPeriodEnd} instead of renewing. */
  cancelAtPeriodEnd: boolean
  /**
   * The date the subscription is scheduled to end on, or `null` when none is set. Set even while
   * {@link cancelAtPeriodEnd} is `false`, as when an operator picks a custom end date. Optional
   * so that an app's existing doubles of this type still compile; the Stripe adapter always sets
   * it.
   */
  cancelAt?: Date | null
  /** End of the trial, or `null` when there is none. */
  trialEnd: Date | null
  /**
   * Seats or units the plan's item bills, or `null` when the provider gives none (a metered price).
   */
  quantity: number | null
  /** The {@link CheckoutRequest.reference} the checkout carried, or `null`. */
  reference: string | null
}

/** A payment, successful or failed, as an event reports it. */
export interface Payment {
  /** The provider's invoice ID. */
  invoiceId: string
  /** The provider's customer ID, or `null` when the invoice has none. */
  customerId: string | null
  /** The subscription the invoice bills, or `null` for a one-off invoice. */
  subscriptionId: string | null
  /**
   * Paid amount for a success, amount due for a failure: an integer exactly as the provider writes
   * it, in units of 10^-{@link decimals}. A trial's zero-amount invoice is a success with 0.
   */
  amount: number
  /** ISO 4217 code, upper case: `"EUR"`. */
  currency: string
  /**
   * How many decimals {@link amount} carries. Not always the `Intl` count: Stripe writes RSD with
   * two where `Intl` gives none. Pass it on: `formatMoney(amount, currency, locale, { decimals })`.
   */
  decimals: number
}

/** A paid one-time purchase, as an event reports it. */
export interface Purchase {
  /** The provider's checkout session ID. */
  checkoutId: string
  /**
   * The app's product ID the checkout was started for, as the checkout recorded it, even when it is
   * no longer in the adapter's {@link ProductRef} list.
   */
  productId: string
  /** How many units were bought, a positive integer. */
  quantity: number
  /** The provider's customer ID, or `null` when the purchase has none. */
  customerId: string | null
  /**
   * The provider's ID of the payment, the one {@link BillingProvider.refundPayment} takes (a Stripe
   * payment intent, `pi_…`), or `null` when nothing was charged.
   */
  paymentId: string | null
  /** The {@link PurchaseCheckoutRequest.reference} the checkout carried, or `null`. */
  reference: string | null
  /**
   * The total paid, after discounts and with tax: an integer exactly as the provider writes it, in
   * units of 10^-{@link decimals}. A purchase that needed no payment, such as one fully
   * discounted, has 0.
   */
  amount: number
  /** ISO 4217 code, upper case: `"EUR"`. */
  currency: string
  /** How many decimals {@link amount} carries; see {@link Payment.decimals}. */
  decimals: number
}

/** A payment's refunds so far, as an event reports them. */
export interface RefundedPayment {
  /**
   * The provider's ID of the payment, as {@link Purchase.paymentId} names it (a Stripe payment
   * intent, `pi_…`) or, for a charge without one, the charge (`ch_…`).
   */
  paymentId: string
  /** The provider's customer ID, or `null` when the payment has none. */
  customerId: string | null
  /** The charge total, an integer in units of 10^-{@link decimals}. */
  amount: number
  /** The total refunded so far, not the latest refund alone, in the same unit. */
  amountRefunded: number
  /** `true` when the whole {@link amount} has been refunded. */
  refunded: boolean
  /** ISO 4217 code, upper case: `"EUR"`. */
  currency: string
  /** Decimals of {@link amount} and {@link amountRefunded}; see {@link Payment.decimals}. */
  decimals: number
}

/** A subscription created, changed or ended. */
export interface SubscriptionEvent {
  /** The provider's event ID. Record it to skip a delivery that arrives twice. */
  id: string
  /** What happened to the subscription. */
  type:
    | BillingEventType.SubscriptionCreated
    | BillingEventType.SubscriptionUpdated
    | BillingEventType.SubscriptionCanceled
  /** When the provider created the event. Not an ordering: several events share a second. */
  occurredAt: Date
  /** The subscription as the event carries it; re-read it with `readSubscription` before storing. */
  subscription: Subscription
}

/** A payment that went through or failed. */
export interface PaymentEvent {
  /** The provider's event ID. Record it to skip a delivery that arrives twice. */
  id: string
  /** Whether the payment went through or failed. */
  type: BillingEventType.PaymentSucceeded | BillingEventType.PaymentFailed
  /** When the provider created the event. Not an ordering: several events share a second. */
  occurredAt: Date
  /** The payment the event is about. */
  payment: Payment
}

/** A one-time purchase that was paid. */
export interface PurchaseEvent {
  /** The provider's event ID. Record it to skip a delivery that arrives twice. */
  id: string
  /** The purchase was paid. */
  type: BillingEventType.PurchaseCompleted
  /** When the provider created the event. Not an ordering: several events share a second. */
  occurredAt: Date
  /** The purchase the event is about. */
  purchase: Purchase
}

/**
 * A payment that was refunded, in part or in full. It comes for any refunded payment, a
 * subscription's included, so match {@link RefundedPayment.paymentId} against what you sold.
 */
export interface RefundEvent {
  /** The provider's event ID. Record it to skip a delivery that arrives twice. */
  id: string
  /** The payment was refunded. */
  type: BillingEventType.PaymentRefunded
  /** When the provider created the event. Not an ordering: several events share a second. */
  occurredAt: Date
  /** The payment's refunds as of this event. */
  refund: RefundedPayment
}

/** A verified dispute notification, separate from events that affect billing. */
export interface DisputeEvent {
  /** The provider's event ID. Record it to skip a duplicate delivery. */
  id: string
  /** When the provider created the event. */
  occurredAt: Date
  /** Which change triggered the notification. */
  phase: "created" | "closed"
  /** The provider's dispute ID, shared by both notifications. */
  disputeId: string
  /** The disputed charge. */
  chargeId: string
  /** The charge's payment intent, if any. */
  paymentIntentId: string | null
  /** The provider's dispute status at the time of the event. */
  status: string
  /** The deadline to submit evidence, if given. */
  evidenceDueBy: Date | null
  /**
   * How much is disputed, which can differ from the charge's amount: an integer in units of
   * 10^-`decimals` (see {@link Payment.decimals}) and an upper-case ISO 4217 code. `null` when the
   * provider sent no readable amount. Optional so that an app's existing doubles of this type
   * still compile; the Stripe adapter always sets it.
   */
  disputedAmount?: { amount: number; currency: string; decimals: number } | null
}

/**
 * A verified notice that a refund failed, so the customer did not get its money. It is separate
 * from {@link BillingEvent}, so an app's exhaustive switch over that type still compiles.
 */
export interface RefundFailure {
  /** The provider's event ID. Record it to skip a duplicate delivery. */
  id: string
  /** When the provider created the event. */
  occurredAt: Date
  /** The provider's ID of the refund that failed. */
  refundId: string
  /**
   * The payment the refund was for, the same ID as {@link RefundedPayment.paymentId}, or `null`
   * when the provider names none.
   */
  paymentId: string | null
  /**
   * What this refund alone would have returned, not the payment's total: an integer in units of
   * 10^-{@link decimals}.
   */
  amount: number
  /** ISO 4217 code, upper case: `"EUR"`. */
  currency: string
  /** Decimals of {@link amount}; see {@link Payment.decimals}. */
  decimals: number
}

/** A verified webhook delivery, in provider-neutral terms. Narrow it on `type`. */
export type BillingEvent = SubscriptionEvent | PaymentEvent | PurchaseEvent | RefundEvent

/**
 * Why a delivery was refused: the signature check's reasons, a payload it cannot read
 * (`malformed_payload`), or an event from a webhook endpoint on an API release the adapter does
 * not read (`unsupported_api_version`).
 */
export type BillingEventRejectReason =
  | WebhookRejectReason
  | "malformed_payload"
  | "unsupported_api_version"

/**
 * Result of {@link BillingProvider.parseEvent}. Dispute notifications have `event: null` and a
 * `dispute`; a refund that failed has `event: null` and a `refundFailure`. A verified delivery with
 * none of the three can be acknowledged with a 2xx and ignored.
 */
export type ParseEventResult =
  | {
    ok: true
    event: BillingEvent | null
    dispute?: DisputeEvent
    refundFailure?: RefundFailure
  }
  | { ok: false; reason: BillingEventRejectReason; message: string }

/** What {@link BillingProvider.createCheckout} needs to start a subscription checkout. */
export interface CheckoutRequest {
  /** The app's plan ID; it must be in the adapter's {@link PlanRef} list. */
  planId: string
  /**
   * Which of the plan's prices to bill, by its {@link PlanRef.period}. Leave it out for a plan
   * listed once; a plan listed for several periods needs it (`invalid_request` without), and a
   * period the plan is not listed for is `unknown_plan`.
   */
  period?: BillingPeriod
  /**
   * Bills the plan's {@link PlanRef.offer} price of this name instead of its regular one, and
   * {@link period} picks among that offer's listings. An offer the plan is not listed with is
   * `unknown_plan`; the regular price is never billed in its place.
   */
  offer?: string
  /**
   * When the checkout stops being payable, sent in whole seconds, rounded down. Stripe accepts 30
   * minutes to 24 hours after it creates the checkout and refuses anything else as
   * `provider_error`; left out, the checkout lasts 24 hours.
   */
  expiresAt?: Date
  /** Absolute URL the provider sends the customer to after paying. */
  successUrl: string
  /** Absolute URL the provider sends the customer to when they go back without paying. */
  cancelUrl: string
  /** An existing provider customer to bill. Leave it out and the provider creates one. */
  customerId?: string
  /** Prefills the e-mail of a new customer. Not allowed together with {@link customerId}. */
  customerEmail?: string
  /**
   * The app's own ID for whoever is subscribing, such as its account ID. It comes back on every
   * {@link Subscription} this checkout creates, as {@link Subscription.reference}.
   */
  reference?: string
  /** Seats or units, a positive integer. Default 1. */
  quantity?: number
  /** Days of free trial, a positive integer. */
  trialDays?: number
  /**
   * Starts the trial without asking for a card; needs {@link trialDays}. The provider asks for a
   * payment method only when one is due, and a trial that ends without one cancels the
   * subscription, so it arrives as `SubscriptionCanceled` instead of a failed charge. Default
   * `false`: the customer enters a card before the trial starts.
   */
  trialWithoutPaymentMethod?: boolean
  /**
   * Lets the customer type a promotion code on the checkout page. The codes, and their limits, are
   * kept in the provider's dashboard. Default `false`: checkout shows no code field.
   */
  allowPromotionCodes?: boolean
  /**
   * Lets the provider calculate and charge tax from the customer's address. Default `false`: no
   * tax is added.
   *
   * On Stripe it turns on Stripe Tax, which must be set up with tax registrations in the seller's
   * dashboard. Checkout then always asks for the billing address and lets a business enter its tax
   * ID. With {@link customerId}, Checkout may update that customer's address and name from what was
   * typed at checkout, and uses the typed address for tax when the customer has none saved.
   *
   * @see https://docs.stripe.com/api/checkout/sessions/create
   * @see https://docs.stripe.com/tax/checkout/tax-ids
   */
  automaticTax?: boolean
  /**
   * Makes a retried call safe: the provider returns the first call's session instead of creating
   * a second one, as long as the retry comes within the provider's key window (24 hours on
   * Stripe). Use one key per intended checkout.
   */
  idempotencyKey?: string
}

/** What {@link BillingProvider.createPurchaseCheckout} needs to start a one-time checkout. */
export interface PurchaseCheckoutRequest {
  /** The app's product ID; it must be in the adapter's {@link ProductRef} list. */
  productId: string
  /** Units to buy, a positive integer. Default 1. */
  quantity?: number
  /** Absolute URL the provider sends the customer to after paying. */
  successUrl: string
  /** Absolute URL the provider sends the customer to when they go back without paying. */
  cancelUrl: string
  /** An existing provider customer to bill. Leave it out and the provider creates one. */
  customerId?: string
  /** Prefills the e-mail of a new customer. Not allowed together with {@link customerId}. */
  customerEmail?: string
  /**
   * The app's own ID for whoever is buying, such as its account ID. It comes back on the
   * {@link Purchase} this checkout creates, as {@link Purchase.reference}.
   */
  reference?: string
  /**
   * Lets the customer type a promotion code on the checkout page. The codes, and their limits, are
   * kept in the provider's dashboard. Default `false`: checkout shows no code field.
   */
  allowPromotionCodes?: boolean
  /**
   * Lets the provider calculate and charge tax from the customer's address. Default `false`: no
   * tax is added. On Stripe it works as {@link CheckoutRequest.automaticTax} does.
   */
  automaticTax?: boolean
  /**
   * Makes a retried call safe: the provider returns the first call's session instead of creating
   * a second one, as long as the retry comes within the provider's key window (24 hours on
   * Stripe). Use one key per intended checkout.
   */
  idempotencyKey?: string
}

/** What {@link BillingProvider.updateQuantity} needs to change how many seats a plan bills. */
export interface QuantityRequest {
  /** The provider's subscription ID, from a {@link Subscription}. */
  subscriptionId: string
  /** The new number of seats or units, a positive integer. */
  quantity: number
  /**
   * Makes a retried call safe: the provider applies the first call once, as long as the retry
   * comes within the provider's key window (24 hours on Stripe). Use one key per intended change,
   * such as the subscription, the quantity and the change that asked for it.
   */
  idempotencyKey?: string
}

/** What {@link BillingProvider.readSubscription} needs. */
export interface SubscriptionRequest {
  /** The provider's subscription ID, from a {@link Subscription}. */
  subscriptionId: string
}

/** What {@link BillingProvider.readCheckout} needs. */
export interface CheckoutStateRequest {
  /** The provider's checkout session ID, from a {@link CheckoutSession}. */
  checkoutId: string
}

/** A checkout as {@link BillingProvider.readCheckout} reports it. */
export interface CheckoutState {
  /** The provider's checkout session ID. */
  id: string
  /** Whether it can still be paid. */
  status: CheckoutStatus
  /** The subscription it created, or `null` when there is none. */
  subscriptionId: string | null
}

/** What {@link BillingProvider.readLastPayment} needs. */
export interface LastPaymentRequest {
  /** The provider's subscription ID, from a {@link Subscription}. */
  subscriptionId: string
}

/** What {@link BillingProvider.readFirstPayment} needs. */
export interface FirstPaymentRequest {
  /** The provider's customer ID, from a {@link Subscription} or {@link Payment}. */
  customerId: string
}

/**
 * A payment that moved money, read from the provider when asked rather than from an event, so it
 * shows refunds and disputes made anywhere, the provider's dashboard included. The newest one of a
 * subscription comes from {@link BillingProvider.readLastPayment}, the first one of a customer from
 * {@link BillingProvider.readFirstPayment}.
 */
export interface PaidPayment {
  /**
   * The provider's ID of the payment itself, the one {@link BillingProvider.refundPayment} takes:
   * a Stripe payment intent (`pi_…`) or, for an older payment, a charge (`ch_…`).
   */
  id: string
  /** The provider's invoice ID the payment paid. */
  invoiceId: string
  /** The paid amount, an integer in units of 10^-{@link decimals}, never 0. */
  amount: number
  /** ISO 4217 code, upper case: `"EUR"`. */
  currency: string
  /** How many decimals {@link amount} and {@link amountRefunded} carry; see {@link Payment.decimals}. */
  decimals: number
  /** When the invoice was paid. */
  paidAt: Date
  /** How much of {@link amount} has been refunded already, in the same unit. 0 when nothing. */
  amountRefunded: number
  /** `true` when the whole {@link amount} has been refunded, so nothing is left to refund. */
  refunded: boolean
  /**
   * `true` when the customer disputed the payment with their bank (a chargeback), whatever the
   * dispute's outcome; `false` when no dispute was opened. Optional so that an app's existing
   * doubles of this type still compile; the Stripe adapter always sets it.
   */
  disputed?: boolean
  /**
   * The provider's fingerprint of the card that paid: one direct card number gives one value
   * across all customers of a provider account, so two accounts that share a fingerprint paid with
   * the same card. Wallet payments (Apple Pay, Google Pay) may carry the tokenized number's
   * fingerprint instead of the physical card's, so one physical card can show more than one value:
   * a match is evidence of the same card, while no match proves nothing. `null` when the payment
   * was not by card or the provider gives none. Optional so that an app's existing doubles of this
   * type still compile; the Stripe adapter always sets it.
   */
  cardFingerprint?: string | null
}

/** What {@link BillingProvider.readCharge} needs. */
export interface ChargeRequest {
  /** The provider's charge ID, from {@link DisputeEvent.chargeId}. Not a payment intent's. */
  chargeId: string
}

/** Whose charge it is and when it was made, from {@link BillingProvider.readCharge}. */
export interface Charge {
  /** The provider's charge ID, the one asked for. */
  id: string
  /** The provider's customer ID, or `null` when the charge has no customer. */
  customerId: string | null
  /** When the charge was made. */
  createdAt: Date
}

/** What {@link BillingProvider.creditBalance} needs to give a customer account credit. */
export interface CreditBalanceRequest {
  /** The provider's customer ID, from a {@link Subscription} or {@link Payment}. */
  customerId: string
  /**
   * The credit, a positive whole number in the provider's unit for {@link currency}, the unit
   * {@link PaidPayment.amount} uses (see {@link Payment.decimals}). Zero, a negative or fractional
   * number, or one past `Number.MAX_SAFE_INTEGER` is refused as `invalid_request`.
   */
  amount: number
  /**
   * ISO 4217 code, three letters in either case: `"EUR"`. Stripe keeps one balance currency per
   * customer and refuses a credit in another once the customer has one.
   */
  currency: string
  /** Shown to the customer next to the credit. At most 350 characters. */
  description?: string
  /**
   * Required. Makes a retried call safe: the provider grants the credit once and answers a retry
   * with the same transaction, as long as the retry comes within the provider's key window (24
   * hours on Stripe). Make one key per intended credit, such as the reward it pays.
   */
  idempotencyKey: string
}

/** Credit the provider added to a customer's balance; the customer's next invoices use it first. */
export interface BalanceCredit {
  /** The provider's balance transaction ID. */
  id: string
  /**
   * The credit, a positive integer in units of 10^-{@link decimals}, as it was requested. Stripe
   * itself writes a credit as a negative amount; the sign is turned here.
   */
  amount: number
  /** ISO 4217 code, upper case: `"EUR"`. */
  currency: string
  /** How many decimals {@link amount} carries; see {@link Payment.decimals}. */
  decimals: number
}

/** What {@link BillingProvider.refundPayment} needs to refund a payment in full. */
export interface RefundRequest {
  /** {@link PaidPayment.id}: the payment to refund. */
  paymentId: string
  /**
   * Required. Makes a retried call safe: the provider refunds once and answers a retry with the
   * same refund, as long as the retry comes within the provider's key window (24 hours on Stripe).
   * Make one key per intended refund, such as when the operator opens the dialog.
   */
  idempotencyKey: string
}

/** Where a refund stands. Starts at 1, like every enum here. */
export enum RefundStatus {
  /** Accepted; the money is on its way back, or the provider waits for the bank. */
  Pending = 1,
  /** The money went back to the customer. */
  Succeeded,
  /** The refund failed or was cancelled; no money went back. */
  Failed,
}

/** A refund the provider created. */
export interface Refund {
  /** The provider's refund ID. */
  id: string
  /** The refunded payment, as {@link RefundRequest.paymentId} named it. */
  paymentId: string
  /** The refunded amount, an integer in units of 10^-{@link decimals}. */
  amount: number
  /** ISO 4217 code, upper case: `"EUR"`. */
  currency: string
  /** How many decimals {@link amount} carries; see {@link Payment.decimals}. */
  decimals: number
  /** Whether the money is on its way, went back, or did not. */
  status: RefundStatus
}

/** What {@link BillingProvider.setTrialEnd} needs to give a subscription time at no charge. */
export interface TrialEndRequest {
  /** The provider's subscription ID, from a {@link Subscription}. */
  subscriptionId: string
  /** The new end of the trial, in the future. Nothing is charged before it. */
  trialEnd: Date
  /** Required. Makes a retried call safe; one key per intended change. */
  idempotencyKey: string
}

/** What {@link BillingProvider.cancelNow} needs. */
export interface CancelRequest {
  /** The provider's subscription ID, from a {@link Subscription}. */
  subscriptionId: string
  /** Required. Makes a retried call safe; one key per intended cancellation. */
  idempotencyKey: string
}

/** What {@link BillingProvider.setCancelAtPeriodEnd} needs. */
export interface CancelAtPeriodEndRequest {
  /** The provider's subscription ID, from a {@link Subscription}. */
  subscriptionId: string
  /**
   * `true` ends the subscription at the end of the period already paid for instead of renewing it;
   * `false` takes such a pending cancellation back, so it renews again.
   */
  cancelAtPeriodEnd: boolean
  /** Required. Makes a retried call safe; one key per intended change. */
  idempotencyKey: string
}

/** A hosted checkout page to send the customer to. */
export interface CheckoutSession {
  /** The provider's checkout session ID. */
  id: string
  /** Where to redirect the customer. */
  url: string
}

/** What {@link BillingProvider.createPortalSession} needs. */
export interface PortalRequest {
  /** The provider's customer ID, from a {@link Subscription} or {@link Payment}. */
  customerId: string
  /** Absolute URL the portal's back link returns to. */
  returnUrl: string
}

/** A customer portal page, where the customer changes plan, card or cancels and sees invoices. */
export interface PortalSession {
  /** The provider's portal session ID. */
  id: string
  /** Where to redirect the customer. */
  url: string
}

/** Why a request to the provider failed. */
export type BillingErrorCode =
  /**
   * The plan or product ID is in no {@link PlanRef} or {@link ProductRef}, or the subscription
   * bills none. Nothing was changed.
   */
  | "unknown_plan"
  /**
   * The request failed its own checks, such as a relative URL, or the subscription it names cannot
   * take it, such as one billing two configured plans. Nothing was changed.
   */
  | "invalid_request"
  /** The provider answered with an error status. */
  | "provider_error"
  /**
   * No whole answer: the connection failed or timed out, before the answer or midway through a 2xx
   * one. A change may have been made.
   */
  | "network_error"
  /** The provider answered 2xx with a body this package cannot read. */
  | "malformed_response"

/** A failed request, safe to log: it never carries the secret key. */
export interface BillingError {
  /** What kind of failure it was. */
  code: BillingErrorCode
  /** What went wrong, for the log. */
  message: string
  /**
   * The provider's HTTP status for a `provider_error` or an answer over the size limit, else
   * `null`.
   */
  status: number | null
}

/**
 * One payment provider behind one interface. An adapter such as `createStripeBilling` builds it.
 */
export interface BillingProvider {
  /** Starts a hosted subscription checkout for one plan. */
  createCheckout(request: CheckoutRequest): Promise<Result<CheckoutSession, BillingError>>
  /**
   * Starts a hosted checkout that sells one of the app's products once, with no subscription. The
   * paid purchase arrives as a {@link PurchaseEvent}. Optional, like {@link readLastPayment}.
   */
  createPurchaseCheckout?(
    request: PurchaseCheckoutRequest,
  ): Promise<Result<CheckoutSession, BillingError>>
  /**
   * Sets how many seats or units a subscription's plan bills. The change adds a charge or a credit
   * for the rest of the current period to the next invoice; nothing is charged now. The answer is
   * the subscription as it stands after the change.
   */
  updateQuantity(request: QuantityRequest): Promise<Result<Subscription, BillingError>>
  /** Opens the provider's customer portal for one customer. */
  createPortalSession(request: PortalRequest): Promise<Result<PortalSession, BillingError>>
  /**
   * Reads a subscription as the provider holds it now, in the shape {@link parseEvent} gives. Call
   * it from a webhook handler and record its answer instead of the event's own copy: deliveries
   * arrive out of order and can be lost. Optional, like {@link readLastPayment}.
   */
  readSubscription?(request: SubscriptionRequest): Promise<Result<Subscription, BillingError>>
  /**
   * Reads whether a checkout can still be paid, and the subscription it created. Optional, like
   * {@link readLastPayment}.
   */
  readCheckout?(request: CheckoutStateRequest): Promise<Result<CheckoutState, BillingError>>
  /**
   * Reads the newest payment that moved money for a subscription, with how much of it is refunded.
   * The answer is `null` when the subscription has no such payment yet, such as during a trial.
   * Optional: an adapter written before it existed may lack it; `createStripeBilling` has it.
   */
  readLastPayment?(
    request: LastPaymentRequest,
  ): Promise<Result<PaidPayment | null, BillingError>>
  /**
   * Reads a customer's first payment that moved money, across all their invoices, with its refund
   * state, dispute and card. The answer is `null` when the customer has no such payment yet.
   * Optional, like {@link readLastPayment}.
   */
  readFirstPayment?(
    request: FirstPaymentRequest,
  ): Promise<Result<PaidPayment | null, BillingError>>
  /**
   * Reads which customer a charge belongs to and when it was made. Use it to find the customer
   * behind {@link DisputeEvent.chargeId}. Optional, like {@link readLastPayment}.
   */
  readCharge?(request: ChargeRequest): Promise<Result<Charge, BillingError>>
  /**
   * Adds credit to a customer's balance, which the customer's next invoices use before anything is
   * charged. Optional, like {@link readLastPayment}.
   */
  creditBalance?(request: CreditBalanceRequest): Promise<Result<BalanceCredit, BillingError>>
  /**
   * Refunds a payment in full, to where it came from: the whole amount not refunded yet. The
   * subscription keeps running. Optional, like {@link readLastPayment}.
   */
  refundPayment?(request: RefundRequest): Promise<Result<Refund, BillingError>>
  /**
   * Moves a subscription's trial end, which gives time at no charge: nothing is charged until
   * then, the time already paid for is neither credited nor charged, and billing starts again at
   * the new end. The answer is the subscription after the change. Optional, like
   * {@link readLastPayment}.
   */
  setTrialEnd?(request: TrialEndRequest): Promise<Result<Subscription, BillingError>>
  /**
   * Ends a subscription at once. Nothing is refunded and no final invoice is made. The answer is
   * the ended subscription. Optional, like {@link readLastPayment}.
   */
  cancelNow?(request: CancelRequest): Promise<Result<Subscription, BillingError>>
  /**
   * Schedules a subscription to end at the end of its paid period, or takes that back. The answer
   * is the subscription after the change. Optional, like {@link readLastPayment}.
   */
  setCancelAtPeriodEnd?(
    request: CancelAtPeriodEndRequest,
  ): Promise<Result<Subscription, BillingError>>
  /**
   * Verifies a webhook delivery and reads its billing event, dispute or failed refund, if any.
   * Pass the raw body bytes exactly as received: the body is parsed only after the signature
   * passes.
   */
  parseEvent(
    rawBody: Uint8Array | ArrayBuffer,
    headers: Headers | Record<string, string>,
  ): Promise<ParseEventResult>
}
