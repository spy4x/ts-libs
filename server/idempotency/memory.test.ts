import { expect } from "@std/expect"
import { describe, it } from "@std/testing/bdd"
import { MemoryIdempotencyStore } from "./memory.ts"
import { describeIdempotencyStoreContract } from "./store-contract.test.ts"

describeIdempotencyStoreContract("MemoryIdempotencyStore", () => {
  let now = Date.UTC(2001, 0, 1)
  const store = new MemoryIdempotencyStore({ now: () => now })
  return Promise.resolve({
    store,
    advance: (ms: number) => {
      now += ms
      return Promise.resolve()
    },
    close: () => Promise.resolve(),
  })
})

describe("MemoryIdempotencyStore options", () => {
  const claim = { userId: 1, key: "k", commandName: "C", requestHash: "h" }

  it("takes over an unfinished claim after the configured lease", async () => {
    let now = 0
    const store = new MemoryIdempotencyStore({ leaseSeconds: 2, now: () => now })
    await store.begin(claim)
    now = 1_000
    expect((await store.begin(claim)).status).toBe("in_progress")
    now = 3_000
    expect((await store.begin(claim)).status).toBe("claimed")
  })

  it("forgets a key after the configured retention", async () => {
    let now = 0
    const store = new MemoryIdempotencyStore({ retentionDays: 1, now: () => now })
    const outcome = await store.begin(claim)
    if (outcome.status !== "claimed") throw new Error(`expected a claim`)
    await store.complete(1, "k", outcome.token, 1)
    now = 2 * 86_400_000
    expect((await store.begin(claim)).status).toBe("claimed")
  })

  it('keeps the user 1 apart from the user "1", and a colon in an id from the key', async () => {
    const store = new MemoryIdempotencyStore()
    const claimOf = (userId: number | string, key: string) => ({ ...claim, userId, key })
    expect((await store.begin(claimOf(1, "k"))).status).toBe("claimed")
    expect((await store.begin(claimOf("1", "k"))).status).toBe("claimed")
    expect((await store.begin(claimOf("a:b", "c"))).status).toBe("claimed")
    expect((await store.begin(claimOf("a", "b:c"))).status).toBe("claimed")
  })

  it("refuses a lease that is not a finite number above zero", () => {
    for (const bad of [0, -1, NaN, Infinity]) {
      expect(() => new MemoryIdempotencyStore({ leaseSeconds: bad })).toThrow(RangeError)
    }
  })

  it("refuses a retention that is not a finite number above zero", () => {
    for (const bad of [0, -1, NaN, Infinity]) {
      expect(() => new MemoryIdempotencyStore({ retentionDays: bad })).toThrow(RangeError)
    }
  })

  it("refuses a lease at or above the retention, naming both values", () => {
    expect(() => new MemoryIdempotencyStore({ leaseSeconds: 86_400, retentionDays: 1 })).toThrow(
      "leaseSeconds (86400) must be below retentionDays (1 days = 86400 seconds)",
    )
    expect(() => new MemoryIdempotencyStore({ leaseSeconds: 90_000, retentionDays: 1 })).toThrow(
      RangeError,
    )
    expect(() => new MemoryIdempotencyStore({ leaseSeconds: 86_399, retentionDays: 1 })).not
      .toThrow()
  })
})
