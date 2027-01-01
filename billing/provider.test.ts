import { expect } from "@std/expect"
import { describe, it } from "@std/testing/bdd"
import { BillingEventType, BillingPeriod, SubscriptionStatus } from "./provider.ts"

/** Every member's name and value, without the number-to-name keys TypeScript adds at runtime. */
function members(values: object): Record<string, unknown> {
  return Object.fromEntries(Object.entries(values).filter(([name]) => isNaN(Number(name))))
}

// Apps save these numbers in their databases, so an existing number never changes its meaning.
// A new value goes at the end of its enum, takes the next free number, and is added here.
describe("billing enum numbers that apps save", () => {
  it("keeps the number of every subscription status", () => {
    expect(members(SubscriptionStatus)).toEqual({
      Trialing: 1,
      Active: 2,
      PastDue: 3,
      Canceled: 4,
      Incomplete: 5,
      Paused: 6,
    })
  })

  it("keeps the number of every billing event type", () => {
    expect(members(BillingEventType)).toEqual({
      SubscriptionCreated: 1,
      SubscriptionUpdated: 2,
      SubscriptionCanceled: 3,
      PaymentSucceeded: 4,
      PaymentFailed: 5,
      PurchaseCompleted: 6,
      PaymentRefunded: 7,
    })
  })

  it("keeps the number of every billing period", () => {
    expect(members(BillingPeriod)).toEqual({ Monthly: 1, Yearly: 2 })
  })
})
