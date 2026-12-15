import { expect } from "@std/expect"
import { describe, it } from "@std/testing/bdd"
import {
  createPasswordHasher,
  type PasswordHasher,
  SecondFactorStatus,
  SessionManager,
  SessionStatus,
} from "../sign-in/mod.ts"
import { createClock, createFakeStore, PEPPER } from "../sign-in/fake-store.test.ts"
import { sha256Hex } from "@spy4x/platform/tokens"
import { MemoryAuthStore } from "./memory-store.ts"
import { AuthConflictError, type AuthSessionRecord } from "./model.ts"
import {
  createPasswordSignIn,
  PASSWORD_METHOD,
  PASSWORD_RESET_PURPOSE,
  type PasswordSignInError,
  type PasswordSignInOptions,
} from "./password.ts"
import type { AuthStore } from "./store.ts"

/** The lowest iteration count the hasher accepts, so the suite stays fast. */
const ITERATIONS = 100_000
const MINUTE = 60_000
const ANN = "ann@example.com"
const BOB = "bob@example.com"
const MALLORY_PASSWORD = "mallory-secret-1"
const LAPTOP = { deviceName: "Firefox on Linux", ipHint: "203.0.113.x" }
const PHONE = { deviceName: "Safari on iOS", ipHint: "2001:db8:1:2::x" }

interface HasherCall {
  name: "hash" | "verify"
  stored?: string
}

/** A real hasher that records each call. Same own keys as `PasswordHasher`, ordinary functions. */
function recordingHasher(inner: PasswordHasher): { hasher: PasswordHasher; calls: HasherCall[] } {
  const calls: HasherCall[] = []
  const hasher = {
    hash(password: string): Promise<string> {
      calls.push({ name: "hash" })
      return inner.hash(password)
    },
    verify(password: string, stored: string) {
      calls.push({ name: "verify", stored })
      return inner.verify(password, stored)
    },
  } satisfies PasswordHasher
  return { hasher, calls }
}

/**
 * A real hasher whose next `verify`, once armed with `pauseNextVerify`, computes its answer and
 * then waits for `release` before returning it: the moment between a check and its write.
 */
function pausingHasher(iterations: number) {
  const real = createPasswordHasher({ pepper: PEPPER, iterations })
  let pause: { entered: () => void; gate: Promise<void> } | null = null
  const hasher = {
    hash: (password: string) => real.hash(password),
    async verify(password: string, stored: string) {
      const result = await real.verify(password, stored)
      const current = pause
      pause = null
      if (current) {
        current.entered()
        await current.gate
      }
      return result
    },
  } satisfies PasswordHasher
  function pauseNextVerify(): { entered: Promise<void>; release: () => void } {
    const entered = Promise.withResolvers<void>()
    const gate = Promise.withResolvers<void>()
    pause = { entered: entered.resolve, gate: gate.promise }
    return { entered: entered.promise, release: gate.resolve }
  }
  return { hasher, pauseNextVerify }
}

/** Ann's account, its password key hashed at `ITERATIONS`, so a stronger hasher rehashes it. */
async function createOutdatedAnn(store: AuthStore, password: string) {
  return await store.createUserWithKey({
    method: PASSWORD_METHOD,
    subject: ANN,
    email: ANN,
    secret: await createPasswordHasher({ pepper: PEPPER, iterations: ITERATIONS }).hash(password),
    provenAt: null,
  })
}

function setup(overrides: Partial<PasswordSignInOptions> = {}) {
  const clock = createClock()
  const store = new MemoryAuthStore({ clock })
  const sessionStore = createFakeStore<AuthSessionRecord>()
  const sessions = new SessionManager<AuthSessionRecord>({
    store: sessionStore.store,
    pepper: PEPPER,
    durationMinutes: 60,
    clock,
  })
  const recorded = recordingHasher(createPasswordHasher({ pepper: PEPPER, iterations: ITERATIONS }))
  const provider = createPasswordSignIn({
    store,
    sessions,
    clock,
    hasher: recorded.hasher,
    ...overrides,
  })
  return { clock, store, sessions, sessionStore, provider, hasherCalls: recorded.calls }
}

async function refusal(promise: Promise<unknown>): Promise<PasswordSignInError> {
  const error = await promise.then(() => null, (caught: unknown) => caught)
  expect(error).toBeInstanceOf(Error)
  expect((error as Error).name).toBe("PasswordSignInError")
  return error as PasswordSignInError
}

/** Every key in the store, across the given users. */
async function allKeys(store: MemoryAuthStore, userIds: number[]) {
  return (await Promise.all(userIds.map((id) => store.listKeys(id)))).flat()
}

describe("createPasswordSignIn: signUp", () => {
  it("creates an unproven password key whose subject and email are the normalised address", async () => {
    const { provider } = setup()
    const result = await provider.signUp({ email: "  Ann@Example.COM ", password: "correct horse" })
    expect(result.key).toMatchObject({
      userId: result.user.id,
      method: PASSWORD_METHOD,
      subject: ANN,
      email: ANN,
      provenAt: null,
    })
    expect(result.key.secret).toMatch(/^pbkdf2-sha256\$/)
    expect(result.session.session).toMatchObject({
      userId: result.user.id,
      keyId: result.key.id,
      status: SessionStatus.Active,
      secondFactor: SecondFactorStatus.NotRequired,
    })
  })

  it("asks the app for the second-factor status of the session", async () => {
    const { provider } = setup({
      secondFactorFor: () => Promise.resolve(SecondFactorStatus.Pending),
    })
    const result = await provider.signUp({ email: ANN, password: "correct horse" })
    expect(result.session.session.secondFactor).toBe(SecondFactorStatus.Pending)
  })

  it("refuses a malformed address and a too-short password", async () => {
    const { provider } = setup()
    expect(
      (await refusal(provider.signUp({ email: "not-an-address", password: "long enough" })))
        .reason,
    ).toBe("invalid-email")
    expect((await refusal(provider.signUp({ email: ANN, password: "short" }))).reason)
      .toBe("invalid-password")
  })

  it("refuses an address another user owns proven, and creates nothing", async () => {
    const { provider, store } = setup()
    const owner = await store.createUserWithKey({
      method: "email-code",
      subject: ANN,
      email: ANN,
      secret: null,
      provenAt: new Date(0),
    })
    const error = await refusal(
      provider.signUp({ email: "ANN@example.com", password: "x".repeat(8) }),
    )
    expect(error.reason).toBe("email-taken")
    expect(await store.findKey(PASSWORD_METHOD, ANN)).toBeNull()
    expect(await store.findUserIdByProvenEmail(ANN)).toBe(owner.user.id)
  })

  it("answers a second sign-up for the same address with email-taken, not a store conflict", async () => {
    const { provider } = setup()
    await provider.signUp({ email: ANN, password: MALLORY_PASSWORD })
    const error = await refusal(provider.signUp({ email: ANN, password: "another-password" }))
    expect(error.reason).toBe("email-taken")
  })
})

describe("createPasswordSignIn: signIn", () => {
  it("signs in with the password, whatever the address's case", async () => {
    const { provider } = setup()
    const signedUp = await provider.signUp({ email: ANN, password: "correct horse" })
    const result = await provider.signIn({ email: "ANN@EXAMPLE.com", password: "correct horse" })
    expect(result.user.id).toBe(signedUp.user.id)
    expect(result.key.id).toBe(signedUp.key.id)
    expect(result.session.session.keyId).toBe(signedUp.key.id)
  })

  it("refuses a wrong password and a missing account with the same error", async () => {
    const { provider } = setup()
    await provider.signUp({ email: ANN, password: "correct horse" })
    const wrong = await refusal(provider.signIn({ email: ANN, password: "wrong horse" }))
    const missing = await refusal(
      provider.signIn({ email: "nobody@example.com", password: "wrong horse" }),
    )
    expect(missing.reason).toBe("invalid-credentials")
    expect(wrong.reason).toBe(missing.reason)
    expect(wrong.message).toBe(missing.message)
  })

  it("runs one verification against the dummy hash made once, when the account is missing", async () => {
    const { provider, hasherCalls } = setup()
    // The dummy hash is made when the provider is created.
    expect(hasherCalls).toEqual([{ name: "hash" }])
    for (const email of ["nobody@example.com", "else@example.com", "not-an-address"]) {
      hasherCalls.length = 0
      await refusal(provider.signIn({ email, password: "wrong horse" }))
      expect(hasherCalls.map((call) => call.name)).toEqual(["verify"])
      expect(hasherCalls[0].stored).toMatch(/^pbkdf2-sha256\$100000\$/)
    }
  })

  it("verifies the same dummy hash for every missing account", async () => {
    const { provider, hasherCalls } = setup()
    await refusal(provider.signIn({ email: "one@example.com", password: "wrong horse" }))
    await refusal(provider.signIn({ email: "two@example.com", password: "wrong horse" }))
    const stored = hasherCalls.filter((call) => call.name === "verify").map((call) => call.stored)
    expect(stored).toHaveLength(2)
    expect(stored[0]).toBe(stored[1])
  })

  it("runs one verification against the stored hash for an existing account", async () => {
    const { provider, hasherCalls } = setup()
    const signedUp = await provider.signUp({ email: ANN, password: "correct horse" })
    hasherCalls.length = 0
    await refusal(provider.signIn({ email: ANN, password: "wrong horse" }))
    expect(hasherCalls).toEqual([{ name: "verify", stored: signedUp.key.secret! }])
  })

  it("refuses a deleted user", async () => {
    const { provider, store } = setup()
    const signedUp = await provider.signUp({ email: ANN, password: "correct horse" })
    const findUser = store.findUser.bind(store)
    store.findUser = async (id) => {
      const user = await findUser(id)
      return user && { ...user, deletedAt: new Date(0) }
    }
    expect(signedUp.user.deletedAt).toBeNull()
    const error = await refusal(provider.signIn({ email: ANN, password: "correct horse" }))
    expect(error.reason).toBe("invalid-credentials")
  })

  it("replaces an outdated hash on a successful sign-in", async () => {
    const { provider, store } = setup({
      hasher: createPasswordHasher({ pepper: PEPPER, iterations: ITERATIONS + 1 }),
    })
    const oldHash = await createPasswordHasher({ pepper: PEPPER, iterations: ITERATIONS })
      .hash("correct horse")
    const created = await store.createUserWithKey({
      method: PASSWORD_METHOD,
      subject: ANN,
      email: ANN,
      secret: oldHash,
      provenAt: null,
    })
    const result = await provider.signIn({ email: ANN, password: "correct horse" })
    expect(result.key.secret).toMatch(/^pbkdf2-sha256\$100001\$/)
    expect((await store.findKeyById(created.key.id))?.secret).toBe(result.key.secret)
    await provider.signIn({ email: ANN, password: "correct horse" })
  })
})

describe("createPasswordSignIn: a key deleted during sign-in", () => {
  it("refuses with invalid-credentials, not conflict", async () => {
    const { provider, store } = setup()
    await provider.signUp({ email: ANN, password: "correct horse" })
    // The key is read once, then gone by the time the provider reads it again.
    store.findKeyById = () => Promise.resolve(null)
    const error = await refusal(provider.signIn({ email: ANN, password: "correct horse" }))
    expect(error.reason).toBe("invalid-credentials")
  })
})

describe("createPasswordSignIn: a password change racing a sign-in", () => {
  /** A `secondFactorFor` whose next call waits until released, so a change can land meanwhile. */
  function pausingSecondFactor() {
    let pause: { entered: () => void; gate: Promise<void> } | null = null
    async function secondFactorFor() {
      const current = pause
      pause = null
      if (current) {
        current.entered()
        await current.gate
      }
      return SecondFactorStatus.NotRequired
    }
    function pauseNext(): { entered: Promise<void>; release: () => void } {
      const entered = Promise.withResolvers<void>()
      const gate = Promise.withResolvers<void>()
      pause = { entered: entered.resolve, gate: gate.promise }
      return { entered: entered.promise, release: gate.resolve }
    }
    return { secondFactorFor, pauseNext }
  }

  it("refuses a sign-in whose password changed after its verify, with no session", async () => {
    const paused = pausingHasher(ITERATIONS)
    const { provider, sessions, sessionStore } = setup({ hasher: paused.hasher })
    const { user } = await provider.signUp({ email: ANN, password: "correct horse" })
    const { entered, release } = paused.pauseNextVerify()
    const signingIn = provider.signIn({ email: ANN, password: "correct horse" })
    await entered
    const changed = await provider.changePassword({
      userId: user.id,
      currentPassword: "correct horse",
      newPassword: "battery staple",
    })
    sessionStore.calls.length = 0
    release()
    expect((await refusal(signingIn)).reason).toBe("invalid-credentials")
    expect(sessionStore.calls).not.toContain("create")
    expect((await sessions.listForUser(user.id)).map((entry) => entry.id))
      .toEqual([changed.session.session.id])
  })

  it("refuses checkCredentials when the password changed after its verify", async () => {
    const paused = pausingHasher(ITERATIONS)
    const { provider } = setup({ hasher: paused.hasher })
    const { user } = await provider.signUp({ email: ANN, password: "correct horse" })
    const { entered, release } = paused.pauseNextVerify()
    const checking = provider.checkCredentials({ email: ANN, password: "correct horse" })
    await entered
    await provider.changePassword({
      userId: user.id,
      currentPassword: "correct horse",
      newPassword: "battery staple",
      keepSessions: true,
    })
    release()
    expect((await refusal(checking)).reason).toBe("invalid-credentials")
  })

  for (const keepSessions of [false, true]) {
    it(`signs out a session made after a change landed, keepSessions ${keepSessions}`, async () => {
      const second = pausingSecondFactor()
      const { provider, sessions } = setup({ secondFactorFor: second.secondFactorFor })
      const { user, session: own } = await provider.signUp({
        email: ANN,
        password: "correct horse",
      })
      const { entered, release } = second.pauseNext()
      const signingIn = provider.signIn({ email: ANN, password: "correct horse" })
      await entered
      const change = {
        userId: user.id,
        currentPassword: "correct horse",
        newPassword: "battery staple",
      }
      const kept = keepSessions
        ? (await provider.changePassword({ ...change, keepSessions: true }), own.session.id)
        : (await provider.changePassword(change)).session.session.id
      release()
      expect((await refusal(signingIn)).reason).toBe("invalid-credentials")
      expect((await sessions.listForUser(user.id)).map((entry) => entry.id)).toEqual([kept])
    })
  }

  it("keeps the session of a sign-in no change raced", async () => {
    const second = pausingSecondFactor()
    const { provider, sessions } = setup({ secondFactorFor: second.secondFactorFor })
    const { user } = await provider.signUp({ email: ANN, password: "correct horse" })
    const { entered, release } = second.pauseNext()
    const signingIn = provider.signIn({ email: ANN, password: "correct horse" })
    await entered
    release()
    const result = await signingIn
    expect((await sessions.listForUser(user.id)).map((entry) => entry.id))
      .toContain(result.session.session.id)
    expect(await sessions.validate(result.session.cookieValue)).not.toBeNull()
  })
})

describe("createPasswordSignIn: checkCredentials", () => {
  it("returns the user and key the password matches, and creates no session", async () => {
    const { provider, sessionStore } = setup()
    const signedUp = await provider.signUp({ email: ANN, password: "correct horse" })
    sessionStore.calls.length = 0
    const checked = await provider.checkCredentials({
      email: "Ann@Example.com",
      password: "correct horse",
    })
    expect(checked.user.id).toBe(signedUp.user.id)
    expect(checked.key.id).toBe(signedUp.key.id)
    expect(sessionStore.calls).toEqual([])
  })

  it("refuses a wrong password and a missing account as signIn does, with one verification each", async () => {
    const { provider, hasherCalls } = setup()
    await provider.signUp({ email: ANN, password: "correct horse" })
    for (const email of [ANN, "nobody@example.com", "not-an-address"]) {
      hasherCalls.length = 0
      const error = await refusal(provider.checkCredentials({ email, password: "wrong horse" }))
      expect(error.reason).toBe("invalid-credentials")
      expect(hasherCalls.map((call) => call.name)).toEqual(["verify"])
    }
  })

  it("replaces an outdated hash and returns the key with the new one", async () => {
    const { provider, store } = setup({
      hasher: createPasswordHasher({ pepper: PEPPER, iterations: ITERATIONS + 1 }),
    })
    const created = await store.createUserWithKey({
      method: PASSWORD_METHOD,
      subject: ANN,
      email: ANN,
      secret: await createPasswordHasher({ pepper: PEPPER, iterations: ITERATIONS })
        .hash("correct horse"),
      provenAt: null,
    })
    const checked = await provider.checkCredentials({ email: ANN, password: "correct horse" })
    expect(checked.key.secret).toMatch(/^pbkdf2-sha256\$100001\$/)
    expect((await store.findKeyById(created.key.id))?.secret).toBe(checked.key.secret)
  })
})

describe("createPasswordSignIn: the rehash on sign-in", () => {
  it("keeps the new password and refuses the sign-in that checked the old one", async () => {
    const paused = pausingHasher(ITERATIONS + 1)
    const { provider, store } = setup({ hasher: paused.hasher })
    const { user } = await createOutdatedAnn(store, "correct horse")
    const { entered, release } = paused.pauseNextVerify()
    const signingIn = provider.signIn({ email: ANN, password: "correct horse" })
    await entered
    await provider.changePassword({
      userId: user.id,
      currentPassword: "correct horse",
      newPassword: "battery staple",
    })
    release()
    expect((await refusal(signingIn)).reason).toBe("invalid-credentials")
    await provider.signIn({ email: ANN, password: "battery staple" })
    expect((await refusal(provider.signIn({ email: ANN, password: "correct horse" }))).reason)
      .toBe("invalid-credentials")
  })

  it("falls back to updateKeySecret for a store without replaceKeySecret", async () => {
    const { clock } = setup()
    const inner = new MemoryAuthStore({ clock })
    const created = await createOutdatedAnn(inner, "correct horse")
    const updated: number[] = []
    // An app's own store, written before replaceKeySecret existed: every method but that one.
    const store = new Proxy(inner, {
      get(target, name) {
        if (name === "replaceKeySecret") return undefined
        if (name === "updateKeySecret") {
          return (keyId: number, secret: string) => {
            updated.push(keyId)
            return target.updateKeySecret(keyId, secret)
          }
        }
        const value = Reflect.get(target, name)
        return typeof value === "function" ? value.bind(target) : value
      },
    }) as AuthStore
    const { provider } = setup({
      store,
      hasher: createPasswordHasher({ pepper: PEPPER, iterations: ITERATIONS + 1 }),
    })
    const result = await provider.signIn({ email: ANN, password: "correct horse" })
    expect(updated).toEqual([created.key.id])
    expect(result.key.secret).toMatch(/^pbkdf2-sha256\$100001\$/)
    expect((await inner.findKeyById(created.key.id))?.secret).toBe(result.key.secret)
  })

  it("writes no secret when the stored hash is current", async () => {
    const { provider, store } = setup()
    await provider.signUp({ email: ANN, password: "correct horse" })
    const writes: string[] = []
    const replaceKeySecret = store.replaceKeySecret.bind(store)
    const updateKeySecret = store.updateKeySecret.bind(store)
    store.replaceKeySecret = (keyId, expected, secret) => {
      writes.push("replaceKeySecret")
      return replaceKeySecret(keyId, expected, secret)
    }
    store.updateKeySecret = (keyId, secret) => {
      writes.push("updateKeySecret")
      return updateKeySecret(keyId, secret)
    }
    await provider.signIn({ email: ANN, password: "correct horse" })
    expect(writes).toEqual([])
  })
})

describe("createPasswordSignIn: changePassword", () => {
  it("keeps another change made between its check and its write", async () => {
    const paused = pausingHasher(ITERATIONS)
    const { provider } = setup({ hasher: paused.hasher })
    const { user } = await provider.signUp({ email: ANN, password: "correct horse" })
    const { entered, release } = paused.pauseNextVerify()
    const changing = provider.changePassword({
      userId: user.id,
      currentPassword: "correct horse",
      newPassword: "late staple",
    })
    await entered
    await provider.changePassword({
      userId: user.id,
      currentPassword: "correct horse",
      newPassword: "battery staple",
    })
    release()
    expect((await refusal(changing)).reason).toBe("invalid-credentials")
    await provider.signIn({ email: ANN, password: "battery staple" })
    expect((await refusal(provider.signIn({ email: ANN, password: "late staple" }))).reason)
      .toBe("invalid-credentials")
  })

  it("refuses a wrong current password and keeps the old one", async () => {
    const { provider } = setup()
    const { user } = await provider.signUp({ email: ANN, password: "correct horse" })
    const error = await refusal(provider.changePassword({
      userId: user.id,
      currentPassword: "wrong horse",
      newPassword: "battery staple",
    }))
    expect(error.reason).toBe("invalid-credentials")
    await provider.signIn({ email: ANN, password: "correct horse" })
  })

  it("replaces the password, then signs out every other session", async () => {
    const { provider, sessions } = setup()
    const first = await provider.signUp({ email: ANN, password: "correct horse" })
    const second = await provider.signIn({ email: ANN, password: "correct horse" })
    const changed = await provider.changePassword({
      userId: first.user.id,
      currentPassword: "correct horse",
      newPassword: "battery staple",
    })
    expect(await sessions.validate(first.session.cookieValue)).toBeNull()
    expect(await sessions.validate(second.session.cookieValue)).toBeNull()
    expect((await sessions.validate(changed.session.cookieValue))?.session.id)
      .toBe(changed.session.session.id)
    expect((await refusal(provider.signIn({ email: ANN, password: "correct horse" }))).reason)
      .toBe("invalid-credentials")
    await provider.signIn({ email: ANN, password: "battery staple" })
  })

  it("creates the new session before it revokes the others", async () => {
    const { provider, sessionStore } = setup()
    const { user } = await provider.signUp({ email: ANN, password: "correct horse" })
    sessionStore.calls.length = 0
    await provider.changePassword({
      userId: user.id,
      currentPassword: "correct horse",
      newPassword: "battery staple",
    })
    expect(sessionStore.calls).toEqual(["create", "signOutUser"])
  })
})

describe("createPasswordSignIn: changePassword with keepSessions", () => {
  it("refuses a wrong current password, keeps the old one and every session", async () => {
    const { provider, sessions } = setup()
    const first = await provider.signUp({ email: ANN, password: "correct horse" })
    const error = await refusal(provider.changePassword({
      userId: first.user.id,
      currentPassword: "wrong horse",
      newPassword: "battery staple",
      keepSessions: true,
    }))
    expect(error.reason).toBe("invalid-credentials")
    expect(await sessions.validate(first.session.cookieValue)).not.toBeNull()
    await provider.signIn({ email: ANN, password: "correct horse" })
    expect((await refusal(provider.signIn({ email: ANN, password: "battery staple" }))).reason)
      .toBe("invalid-credentials")
  })

  it("refuses a new password shorter than the minimum and keeps the old one", async () => {
    const { provider } = setup()
    const { user } = await provider.signUp({ email: ANN, password: "correct horse" })
    const error = await refusal(provider.changePassword({
      userId: user.id,
      currentPassword: "correct horse",
      newPassword: "1234567",
      keepSessions: true,
    }))
    expect(error.reason).toBe("invalid-password")
    await provider.signIn({ email: ANN, password: "correct horse" })
    expect((await refusal(provider.signIn({ email: ANN, password: "1234567" }))).reason)
      .toBe("invalid-credentials")
  })

  it("refuses a user who does not exist", async () => {
    const { provider } = setup()
    const error = await refusal(provider.changePassword({
      userId: 999,
      currentPassword: "correct horse",
      newPassword: "battery staple",
      keepSessions: true,
    }))
    expect(error.reason).toBe("invalid-credentials")
  })

  it("replaces the password and leaves every session signed in", async () => {
    const { provider, sessions } = setup()
    const first = await provider.signUp({ email: ANN, password: "correct horse" })
    const second = await provider.signIn({ email: ANN, password: "correct horse" })
    await provider.changePassword({
      userId: first.user.id,
      currentPassword: "correct horse",
      newPassword: "battery staple",
      keepSessions: true,
    })
    expect(await sessions.validate(first.session.cookieValue)).not.toBeNull()
    expect(await sessions.validate(second.session.cookieValue)).not.toBeNull()
    expect((await refusal(provider.signIn({ email: ANN, password: "correct horse" }))).reason)
      .toBe("invalid-credentials")
    await provider.signIn({ email: ANN, password: "battery staple" })
  })

  it("touches the session store not at all, and returns the user and key without a session", async () => {
    const { provider, sessionStore } = setup()
    const { user, key } = await provider.signUp({ email: ANN, password: "correct horse" })
    sessionStore.calls.length = 0
    const changed = await provider.changePassword({
      userId: user.id,
      currentPassword: "correct horse",
      newPassword: "battery staple",
      keepSessions: true,
    })
    expect(sessionStore.calls).toEqual([])
    expect(Object.keys(changed).sort()).toEqual(["key", "user"])
    expect(changed.user.id).toBe(user.id)
    expect(changed.key.id).toBe(key.id)
    expect(changed.key.secret).not.toBe(key.secret)
  })

  it("signs the other sessions out for any keepSessions value but true", async () => {
    const { provider, sessions } = setup()
    const first = await provider.signUp({ email: ANN, password: "correct horse" })
    for (const keepSessions of [false, undefined, "true", 1]) {
      const other = await provider.signIn({ email: ANN, password: "correct horse" })
      const changed = await provider.changePassword({
        userId: first.user.id,
        currentPassword: "correct horse",
        newPassword: "correct horse",
        keepSessions: keepSessions as false,
      })
      expect(await sessions.validate(other.session.cookieValue)).toBeNull()
      expect(await sessions.validate(changed.session.cookieValue)).not.toBeNull()
    }
  })
})

describe("createPasswordSignIn: the device of a new session", () => {
  it("records the device given to signUp and signIn", async () => {
    const { provider, sessions } = setup()
    const { user } = await provider.signUp({
      email: ANN,
      password: "correct horse",
      device: LAPTOP,
    })
    await provider.signIn({ email: ANN, password: "correct horse", device: PHONE })
    const listed = (await sessions.listForUser(user.id)).map((entry) => entry.deviceName).sort()
    expect(listed).toEqual([LAPTOP.deviceName, PHONE.deviceName])
  })

  it("records the device given to changePassword on the session it creates", async () => {
    const { provider, sessions } = setup()
    const { user } = await provider.signUp({
      email: ANN,
      password: "correct horse",
      device: LAPTOP,
    })
    const changed = await provider.changePassword({
      userId: user.id,
      currentPassword: "correct horse",
      newPassword: "battery staple",
      device: PHONE,
    })
    expect(await sessions.listForUser(user.id)).toMatchObject([
      { id: changed.session.session.id, ...PHONE },
    ])
  })

  it("records the device given to completeReset on the session it creates", async () => {
    const { provider, sessions, store } = setup()
    const signedUp = await provider.signUp({ email: ANN, password: "correct horse" })
    await store.proveKey(signedUp.key.id, new Date(0))
    const { code } = await provider.requestReset({ email: ANN })
    const reset = await provider.completeReset({
      email: ANN,
      code,
      newPassword: "battery staple",
      device: PHONE,
    })
    expect(await sessions.listForUser(signedUp.user.id)).toMatchObject([
      { id: reset.session.session.id, ...PHONE },
    ])
  })

  it("records the device when a reset creates the account for the address", async () => {
    const { provider, sessions } = setup()
    await provider.signUp({ email: ANN, password: MALLORY_PASSWORD })
    const { code } = await provider.requestReset({ email: ANN })
    const ann = await provider.completeReset({
      email: ANN,
      code,
      newPassword: "ann-password",
      device: PHONE,
    })
    expect(await sessions.listForUser(ann.user.id)).toMatchObject([PHONE])
  })

  it("records the device when a reset adds the password to the address's owner", async () => {
    const { provider, sessions, store } = setup()
    const owner = await store.createUserWithKey({
      method: "email-code",
      subject: ANN,
      email: ANN,
      secret: null,
      provenAt: new Date(0),
    })
    await store.createUserWithKey({
      method: PASSWORD_METHOD,
      subject: ANN,
      email: ANN,
      secret: "unused",
      provenAt: null,
    })
    const { code } = await provider.requestReset({ email: ANN })
    await provider.completeReset({ email: ANN, code, newPassword: "ann-password", device: PHONE })
    expect(await sessions.listForUser(owner.user.id)).toMatchObject([PHONE])
  })

  it("creates the session with no device when none is given", async () => {
    const { provider, sessionStore } = setup()
    await provider.signUp({ email: ANN, password: "correct horse" })
    await provider.signIn({ email: ANN, password: "correct horse" })
    expect(sessionStore.createArguments.map((args) => args.length)).toEqual([1, 1])
  })
})

describe("createPasswordSignIn: requestReset and completeReset", () => {
  it("issues a 43-character code that expires after the configured minutes", async () => {
    const { provider, clock } = setup({ resetTtlMinutes: 15 })
    const issued = await provider.requestReset({ email: " Ann@Example.com" })
    expect(issued.email).toBe(ANN)
    expect(issued.code).toMatch(/^[A-Za-z0-9_-]{43}$/)
    expect(issued.expiresAt.getTime()).toBe(clock.now() + 15 * MINUTE)
  })

  it("issues a code whether or not an account uses the address", async () => {
    const { provider } = setup()
    const issued = await provider.requestReset({ email: "nobody@example.com" })
    expect(issued.code).toHaveLength(43)
    const error = await refusal(
      provider.completeReset({ email: issued.email, code: issued.code, newPassword: "new-pass-1" }),
    )
    expect(error.reason).toBe("no-account")
  })

  it("sets the new password on a proven key and signs out every other session", async () => {
    const { provider, sessions, sessionStore, store } = setup()
    const signedUp = await provider.signUp({ email: ANN, password: "correct horse" })
    await store.proveKey(signedUp.key.id, new Date(0))
    const { code } = await provider.requestReset({ email: ANN })
    sessionStore.calls.length = 0
    const reset = await provider.completeReset({ email: ANN, code, newPassword: "battery staple" })
    expect(sessionStore.calls).toEqual(["create", "signOutUser"])
    expect(reset.user.id).toBe(signedUp.user.id)
    expect(reset.key.id).toBe(signedUp.key.id)
    expect(reset.key.provenAt?.getTime()).toBe(0)
    expect(await sessions.validate(signedUp.session.cookieValue)).toBeNull()
    expect(await sessions.validate(reset.session.cookieValue)).not.toBeNull()
    await provider.signIn({ email: ANN, password: "battery staple" })
  })

  it("accepts a code once", async () => {
    const { provider } = setup()
    await provider.signUp({ email: ANN, password: "correct horse" })
    const { code } = await provider.requestReset({ email: ANN })
    await provider.completeReset({ email: ANN, code, newPassword: "battery staple" })
    const error = await refusal(
      provider.completeReset({ email: ANN, code, newPassword: "again-123" }),
    )
    expect(error.reason).toBe("invalid-code")
  })

  it("lets the person's fresh code work after a stranger's request and wrong guesses", async () => {
    // Five wrong guesses: the default guess limit, which locked the address's challenge before.
    const { provider, clock } = setup()
    await provider.signUp({ email: ANN, password: "correct horse" })
    await provider.requestReset({ email: ANN })
    for (let i = 0; i < 5; i++) {
      const wrong = await refusal(
        provider.completeReset({ email: ANN, code: `guess-${i}`, newPassword: "battery staple" }),
      )
      expect(wrong.reason).toBe("invalid-code")
    }
    clock.advance(20 * MINUTE)
    const { code } = await provider.requestReset({ email: ANN })
    await provider.completeReset({ email: ANN, code, newPassword: "battery staple" })
    await provider.signIn({ email: ANN, password: "battery staple" })
  })

  it("keeps the person's code working when a stranger asks for another one", async () => {
    const { provider } = setup()
    await provider.signUp({ email: ANN, password: "correct horse" })
    const { code } = await provider.requestReset({ email: ANN })
    await provider.requestReset({ email: ANN })
    await provider.completeReset({ email: ANN, code, newPassword: "battery staple" })
    await provider.signIn({ email: ANN, password: "battery staple" })
  })

  it("refuses a reset code issued for another address", async () => {
    const { provider } = setup()
    await provider.signUp({ email: ANN, password: "correct horse" })
    const { code } = await provider.requestReset({ email: "bob@example.com" })
    const error = await refusal(
      provider.completeReset({ email: ANN, code, newPassword: "battery staple" }),
    )
    expect(error.reason).toBe("invalid-code")
    await provider.signIn({ email: ANN, password: "correct horse" })
  })

  it("refuses an expired code", async () => {
    const { provider, clock } = setup()
    await provider.signUp({ email: ANN, password: "correct horse" })
    const { code } = await provider.requestReset({ email: ANN })
    clock.advance(30 * MINUTE)
    const error = await refusal(
      provider.completeReset({ email: ANN, code, newPassword: "battery staple" }),
    )
    expect(error.reason).toBe("invalid-code")
  })

  it("cancels the address's other reset codes once one of them resets the password", async () => {
    const { provider } = setup()
    await provider.signUp({ email: ANN, password: "correct horse" })
    await provider.signUp({ email: BOB, password: "correct horse" })
    const first = await provider.requestReset({ email: ANN })
    const second = await provider.requestReset({ email: ANN })
    const bobs = await provider.requestReset({ email: BOB })
    await provider.completeReset({ email: ANN, code: first.code, newPassword: "battery staple" })

    const error = await refusal(
      provider.completeReset({ email: ANN, code: second.code, newPassword: "mallory-pass" }),
    )
    expect(error.reason).toBe("invalid-code")
    await provider.signIn({ email: ANN, password: "battery staple" })
    await provider.completeReset({ email: BOB, code: bobs.code, newPassword: "battery staple" })
  })

  it("keeps the address's other reset codes when hashing the new password throws", async () => {
    const real = createPasswordHasher({ pepper: PEPPER, iterations: ITERATIONS })
    let hashFails = false
    const hasher = {
      hash: (password: string) =>
        hashFails ? Promise.reject(new Error("hasher down")) : real.hash(password),
      verify: (password: string, stored: string) => real.verify(password, stored),
    } satisfies PasswordHasher
    const { provider } = setup({ hasher })
    await provider.signUp({ email: ANN, password: "correct horse" })
    const first = await provider.requestReset({ email: ANN })
    const second = await provider.requestReset({ email: ANN })

    hashFails = true
    await expect(
      provider.completeReset({ email: ANN, code: first.code, newPassword: "battery staple" }),
    ).rejects.toThrow("hasher down")
    hashFails = false

    await provider.completeReset({ email: ANN, code: second.code, newPassword: "battery staple" })
    await provider.signIn({ email: ANN, password: "battery staple" })
  })

  it("leaves the other codes working with a store that has no deleteChallenges", async () => {
    const memory = new MemoryAuthStore({ clock: createClock() })
    const { deleteChallenges: _, ...methods } = Object.fromEntries(
      Object.getOwnPropertyNames(MemoryAuthStore.prototype)
        .filter((name) => name !== "constructor")
        .map((name) => {
          const method =
            (memory as unknown as Record<string, (...args: unknown[]) => unknown>)[name]
          return [name, method.bind(memory)]
        }),
    )
    const { provider } = setup({ store: methods as unknown as AuthStore })
    await provider.signUp({ email: ANN, password: "correct horse" })
    const first = await provider.requestReset({ email: ANN })
    const second = await provider.requestReset({ email: ANN })
    await provider.completeReset({ email: ANN, code: first.code, newPassword: "battery staple" })
    await provider.completeReset({ email: ANN, code: second.code, newPassword: "second staple" })
    await provider.signIn({ email: ANN, password: "second staple" })
  })

  it("still accepts a code issued before the subject carried the address", async () => {
    const { provider, store, clock } = setup()
    await provider.signUp({ email: ANN, password: "correct horse" })
    const code = "a-code-issued-by-version-1-82-or-earlier-xyz"
    await store.issueChallenge({
      purpose: PASSWORD_RESET_PURPOSE,
      subject: await sha256Hex(`${PASSWORD_RESET_PURPOSE}\nsubject\n${ANN}\n${code}`),
      secretHash: await sha256Hex(code),
      expiresAt: new Date(clock.now() + 10 * MINUTE),
      now: new Date(clock.now()),
    })
    await provider.completeReset({ email: ANN, code, newPassword: "battery staple" })
    await provider.signIn({ email: ANN, password: "battery staple" })
  })

  it("hashes no new password for a wrong code", async () => {
    const { provider, hasherCalls } = setup()
    await provider.signUp({ email: ANN, password: "correct horse" })
    await provider.requestReset({ email: ANN })
    hasherCalls.length = 0
    const error = await refusal(
      provider.completeReset({ email: ANN, code: "wrong", newPassword: "battery staple" }),
    )
    expect(error.reason).toBe("invalid-code")
    expect(hasherCalls).toEqual([])
  })

  it("does not spend a matching code on a refused new password", async () => {
    const { provider } = setup()
    await provider.signUp({ email: ANN, password: "correct horse" })
    const { code } = await provider.requestReset({ email: ANN })
    const error = await refusal(provider.completeReset({ email: ANN, code, newPassword: "short" }))
    expect(error.reason).toBe("invalid-password")
    await provider.completeReset({ email: ANN, code, newPassword: "battery staple" })
  })
})

describe("createPasswordSignIn: an address registered by someone else", () => {
  it("gives the address to the person who resets it, not to whoever signed up first", async () => {
    const { provider, store, sessions } = setup()
    const mallory = await provider.signUp({ email: ANN, password: MALLORY_PASSWORD })

    expect((await refusal(provider.signUp({ email: ANN, password: "ann-password" }))).reason)
      .toBe("email-taken")

    const { code } = await provider.requestReset({ email: ANN })
    const ann = await provider.completeReset({ email: ANN, code, newPassword: "ann-password" })

    expect(ann.user.id).not.toBe(mallory.user.id)
    expect(ann.key).toMatchObject({ subject: ANN, email: ANN, userId: ann.user.id })
    expect(ann.key.provenAt).not.toBeNull()
    expect(await store.findUserIdByProvenEmail(ANN)).toBe(ann.user.id)
    expect(await store.listKeys(mallory.user.id)).toEqual([])
    expect((await refusal(provider.signIn({ email: ANN, password: MALLORY_PASSWORD }))).reason)
      .toBe("invalid-credentials")
    expect((await provider.signIn({ email: ANN, password: "ann-password" })).user.id)
      .toBe(ann.user.id)
    expect((await sessions.validate(ann.session.cookieValue))?.session.userId).toBe(ann.user.id)
  })

  it("puts the password on the owner's account when a stale claim holds the address", async () => {
    const { provider, store } = setup()
    const owner = await store.createUserWithKey({
      method: "email-code",
      subject: ANN,
      email: ANN,
      secret: null,
      provenAt: new Date(0),
    })
    // The store allows an unproven key for an owned address; only a proof or proven insert evicts it.
    const mallory = await store.createUserWithKey({
      method: PASSWORD_METHOD,
      subject: ANN,
      email: ANN,
      secret: await createPasswordHasher({ pepper: PEPPER, iterations: ITERATIONS })
        .hash(MALLORY_PASSWORD),
      provenAt: null,
    })
    const { code } = await provider.requestReset({ email: ANN })
    const reset = await provider.completeReset({ email: ANN, code, newPassword: "ann-password" })
    expect(reset.user.id).toBe(owner.user.id)
    expect(reset.key).toMatchObject({ userId: owner.user.id, subject: ANN, email: ANN })
    expect(await store.listKeys(mallory.user.id)).toEqual([])
    expect((await refusal(provider.signIn({ email: ANN, password: MALLORY_PASSWORD }))).reason)
      .toBe("invalid-credentials")
  })

  it("proves the owner's own unproven password key in place", async () => {
    const { provider, store } = setup()
    const signedUp = await provider.signUp({ email: ANN, password: "correct horse" })
    await store.addKey(signedUp.user.id, {
      method: "email-code",
      subject: ANN,
      email: ANN,
      secret: null,
      provenAt: new Date(0),
    })
    const { code } = await provider.requestReset({ email: ANN })
    const reset = await provider.completeReset({ email: ANN, code, newPassword: "battery staple" })
    expect(reset.key.id).toBe(signedUp.key.id)
    expect(reset.key.provenAt).not.toBeNull()
  })

  it("writes every key with its address as both subject and email", async () => {
    const { provider, store } = setup()
    const mallory = await provider.signUp({ email: "Ann@Example.com", password: MALLORY_PASSWORD })
    const bob = await provider.signUp({ email: "BOB@example.com ", password: "bob-password" })
    const { code } = await provider.requestReset({ email: ANN })
    const ann = await provider.completeReset({ email: ANN, code, newPassword: "ann-password" })
    const keys = await allKeys(store, [mallory.user.id, bob.user.id, ann.user.id])
    expect(keys).toHaveLength(2)
    for (const key of keys) {
      expect(key.method).toBe(PASSWORD_METHOD)
      expect(key.email).toBe(key.subject)
    }
  })
})

describe("createPasswordSignIn: requestVerification and completeVerification", () => {
  it("keeps the same user id through sign-up, verification, then a reset", async () => {
    const { provider, store } = setup()
    const signedUp = await provider.signUp({ email: ANN, password: "correct horse" })
    const issued = await provider.requestVerification({ userId: signedUp.user.id })
    const proven = await provider.completeVerification({
      userId: signedUp.user.id,
      code: issued!.code,
    })
    expect(proven.id).toBe(signedUp.key.id)
    expect(proven.provenAt).not.toBeNull()
    expect(await store.findUserIdByProvenEmail(ANN)).toBe(signedUp.user.id)

    const { code } = await provider.requestReset({ email: ANN })
    const reset = await provider.completeReset({ email: ANN, code, newPassword: "battery staple" })
    expect(reset.user.id).toBe(signedUp.user.id)
    expect(reset.key.id).toBe(signedUp.key.id)
    await provider.signIn({ email: ANN, password: "battery staple" })
  })

  it("issues a 43-character code for the key's address that expires after the reset TTL", async () => {
    const { provider, clock } = setup({ resetTtlMinutes: 15 })
    const signedUp = await provider.signUp({ email: " Ann@Example.com", password: "correct horse" })
    const issued = await provider.requestVerification({ userId: signedUp.user.id })
    expect(issued?.email).toBe(ANN)
    expect(issued?.code).toMatch(/^[A-Za-z0-9_-]{43}$/)
    expect(issued?.expiresAt.getTime()).toBe(clock.now() + 15 * MINUTE)
  })

  it("keeps the user's sessions and password when it proves the address", async () => {
    const { provider, sessions, sessionStore } = setup()
    const signedUp = await provider.signUp({ email: ANN, password: "correct horse" })
    const issued = await provider.requestVerification({ userId: signedUp.user.id })
    sessionStore.calls.length = 0
    await provider.completeVerification({ userId: signedUp.user.id, code: issued!.code })
    expect(sessionStore.calls).toEqual([])
    expect(await sessions.validate(signedUp.session.cookieValue)).not.toBeNull()
    await provider.signIn({ email: ANN, password: "correct horse" })
  })

  it("returns null and issues nothing when the password key is already proven", async () => {
    const { provider, store } = setup()
    const signedUp = await provider.signUp({ email: ANN, password: "correct horse" })
    await store.proveKey(signedUp.key.id, new Date(0))
    let issued = 0
    const issueChallenge = store.issueChallenge.bind(store)
    store.issueChallenge = (input) => {
      issued++
      return issueChallenge(input)
    }
    expect(await provider.requestVerification({ userId: signedUp.user.id })).toBeNull()
    expect(issued).toBe(0)
  })

  it("accepts a code once", async () => {
    const { provider } = setup()
    const signedUp = await provider.signUp({ email: ANN, password: "correct horse" })
    const issued = await provider.requestVerification({ userId: signedUp.user.id })
    await provider.completeVerification({ userId: signedUp.user.id, code: issued!.code })
    const again = provider.completeVerification({ userId: signedUp.user.id, code: issued!.code })
    expect((await refusal(again)).reason).toBe("invalid-code")
  })

  it("refuses the right code after the configured number of wrong guesses", async () => {
    const { provider, store } = setup({ maxResetAttempts: 3 })
    const signedUp = await provider.signUp({ email: ANN, password: "correct horse" })
    const issued = await provider.requestVerification({ userId: signedUp.user.id })
    for (let i = 0; i < 3; i++) {
      const wrong = provider.completeVerification({ userId: signedUp.user.id, code: "guess" })
      expect((await refusal(wrong)).reason).toBe("invalid-code")
    }
    const locked = provider.completeVerification({ userId: signedUp.user.id, code: issued!.code })
    expect((await refusal(locked)).reason).toBe("locked-out")
    expect(await store.findUserIdByProvenEmail(ANN)).toBeNull()
  })

  it("refuses an expired code", async () => {
    const { provider, clock } = setup()
    const signedUp = await provider.signUp({ email: ANN, password: "correct horse" })
    const issued = await provider.requestVerification({ userId: signedUp.user.id })
    clock.advance(30 * MINUTE)
    const late = provider.completeVerification({ userId: signedUp.user.id, code: issued!.code })
    expect((await refusal(late)).reason).toBe("invalid-code")
  })

  it("refuses a code issued to another user for the same address", async () => {
    const { provider, store } = setup()
    const mallory = await provider.signUp({ email: ANN, password: MALLORY_PASSWORD })
    const issued = await provider.requestVerification({ userId: mallory.user.id })
    await store.deleteKey(mallory.user.id, mallory.key.id)
    const bob = await provider.signUp({ email: ANN, password: "bob-password" })
    const stolen = provider.completeVerification({ userId: bob.user.id, code: issued!.code })
    expect((await refusal(stolen)).reason).toBe("invalid-code")
    expect(await store.findUserIdByProvenEmail(ANN)).toBeNull()
  })

  it("keeps verification and reset codes apart", async () => {
    const { provider, store } = setup()
    const signedUp = await provider.signUp({ email: ANN, password: "correct horse" })
    const reset = await provider.requestReset({ email: ANN })
    const asVerification = provider.completeVerification({
      userId: signedUp.user.id,
      code: reset.code,
    })
    expect((await refusal(asVerification)).reason).toBe("invalid-code")

    const verification = await provider.requestVerification({ userId: signedUp.user.id })
    const asReset = provider.completeReset({
      email: ANN,
      code: verification!.code,
      newPassword: "battery staple",
    })
    expect((await refusal(asReset)).reason).toBe("invalid-code")
    expect(await store.findUserIdByProvenEmail(ANN)).toBeNull()
  })

  it("refuses a missing or deleted user, or one with no password key, before a guess is spent", async () => {
    const { provider, store } = setup()
    const signedUp = await provider.signUp({ email: ANN, password: "correct horse" })
    const issued = await provider.requestVerification({ userId: signedUp.user.id })
    const codeOnly = await store.createUserWithKey({
      method: "email-code",
      subject: "bob@example.com",
      email: "bob@example.com",
      secret: null,
      provenAt: new Date(0),
    })
    let attempts = 0
    const attemptChallenge = store.attemptChallenge.bind(store)
    store.attemptChallenge = (input) => {
      attempts++
      return attemptChallenge(input)
    }
    for (const userId of [9999, codeOnly.user.id]) {
      expect((await refusal(provider.requestVerification({ userId }))).reason).toBe("no-account")
      const complete = provider.completeVerification({ userId, code: issued!.code })
      expect((await refusal(complete)).reason).toBe("no-account")
    }
    const findUser = store.findUser.bind(store)
    store.findUser = async (id) => {
      const user = await findUser(id)
      return user && { ...user, deletedAt: new Date(0) }
    }
    const deleted = provider.completeVerification({ userId: signedUp.user.id, code: issued!.code })
    expect((await refusal(deleted)).reason).toBe("no-account")
    expect(attempts).toBe(0)
  })

  it("answers conflict when the address is proven by another user after the code matched", async () => {
    const { provider, store } = setup()
    const mallory = await provider.signUp({ email: ANN, password: MALLORY_PASSWORD })
    const issued = await provider.requestVerification({ userId: mallory.user.id })
    const attemptChallenge = store.attemptChallenge.bind(store)
    let owner = 0
    store.attemptChallenge = async (input) => {
      const outcome = await attemptChallenge(input)
      // Ann proves the address in between; that evicts Mallory's unproven key.
      const ann = await store.createUserWithKey({
        method: "email-code",
        subject: ANN,
        email: ANN,
        secret: null,
        provenAt: new Date(0),
      })
      owner = ann.user.id
      return outcome
    }
    const late = provider.completeVerification({ userId: mallory.user.id, code: issued!.code })
    expect((await refusal(late)).reason).toBe("conflict")
    expect(await store.findUserIdByProvenEmail(ANN)).toBe(owner)
  })

  it("answers conflict when the store finds the address owned by another user", async () => {
    const { provider, store } = setup()
    const mallory = await provider.signUp({ email: ANN, password: MALLORY_PASSWORD })
    const issued = await provider.requestVerification({ userId: mallory.user.id })
    // Postgres reads the key without a lock, so a racing proof surfaces as a conflict error.
    store.proveKey = () => Promise.reject(new AuthConflictError("email-owned"))
    const late = provider.completeVerification({ userId: mallory.user.id, code: issued!.code })
    expect((await refusal(late)).reason).toBe("conflict")
  })
})

describe("createPasswordSignIn: options", () => {
  it("refuses limits that are not positive integers", () => {
    for (
      const bad of [
        { minPasswordLength: 0 },
        { resetTtlMinutes: 1.5 },
        { resetTtlMinutes: 24 * 60 + 1 },
        { maxResetAttempts: -1 },
      ]
    ) {
      expect(() => setup(bad)).toThrow(RangeError)
    }
  })
})

/** Longest username {@link normalizeUsername} accepts, in code points. */
const USERNAME_MAX_LENGTH = 50

/** A username normaliser like spy4x/seed's: trimmed, lower-cased, 1 to 50 code points. */
function normalizeUsername(raw: unknown): string | null {
  if (typeof raw !== "string") return null
  const username = raw.trim().toLowerCase()
  const length = [...username].length
  return length >= 1 && length <= USERNAME_MAX_LENGTH ? username : null
}

function usernameSetup(overrides: Partial<PasswordSignInOptions> = {}) {
  return setup({ normalizeSubject: normalizeUsername, ...overrides })
}

describe("createPasswordSignIn: a custom normalizeSubject (a username)", () => {
  it("signs up with an unproven key whose subject is the username and whose email is null", async () => {
    const { provider } = usernameSetup()
    const result = await provider.signUp({ email: "  Ann ", password: "correct horse" })
    expect(result.key).toMatchObject({
      userId: result.user.id,
      method: PASSWORD_METHOD,
      subject: "ann",
      email: null,
      provenAt: null,
    })
    expect(result.session.session.keyId).toBe(result.key.id)
  })

  it("signs in with the username, whatever its case", async () => {
    const { provider } = usernameSetup()
    const signedUp = await provider.signUp({ email: "ann", password: "correct horse" })
    const result = await provider.signIn({ email: " ANN", password: "correct horse" })
    expect(result.user.id).toBe(signedUp.user.id)
    expect(result.key.id).toBe(signedUp.key.id)
  })

  it("refuses a wrong password and an unknown username with the same error", async () => {
    const { provider } = usernameSetup()
    await provider.signUp({ email: "ann", password: "correct horse" })
    const wrong = await refusal(provider.signIn({ email: "ann", password: "wrong horse" }))
    const missing = await refusal(provider.signIn({ email: "nobody", password: "wrong horse" }))
    expect(wrong.reason).toBe("invalid-credentials")
    expect(missing.reason).toBe(wrong.reason)
    expect(missing.message).toBe(wrong.message)
  })

  it("refuses a duplicate username as email-taken and creates nothing", async () => {
    const { provider, store } = usernameSetup()
    const first = await provider.signUp({ email: "ann", password: "correct horse" })
    const error = await refusal(provider.signUp({ email: "ANN ", password: "other horse" }))
    expect(error.reason).toBe("email-taken")
    expect(await store.findUser(first.user.id + 1)).toBeNull()
  })

  it("refuses an input the normaliser or the store would reject", async () => {
    const { provider, hasherCalls } = usernameSetup({
      normalizeSubject: (raw) => raw === "overlong" ? "x".repeat(256) : normalizeUsername(raw),
    })
    for (const email of ["   ", "a".repeat(USERNAME_MAX_LENGTH + 1), "overlong"]) {
      expect((await refusal(provider.signUp({ email, password: "correct horse" }))).reason)
        .toBe("invalid-email")
    }
    const nul = usernameSetup({ normalizeSubject: () => "a\u0000b" }).provider
    expect((await refusal(nul.signUp({ email: "ab", password: "correct horse" }))).reason)
      .toBe("invalid-email")
    hasherCalls.length = 0
    expect((await refusal(provider.signIn({ email: "   ", password: "correct horse" }))).reason)
      .toBe("invalid-credentials")
    expect(hasherCalls.map((call) => call.name)).toEqual(["verify"])
  })

  it("does the same hashing work for an unknown username as for a wrong password", async () => {
    const { provider, hasherCalls } = usernameSetup()
    // The dummy hash is made when the provider is created, and never again.
    expect(hasherCalls).toEqual([{ name: "hash" }])
    const signedUp = await provider.signUp({ email: "ann", password: "correct horse" })

    hasherCalls.length = 0
    await refusal(provider.signIn({ email: "ann", password: "wrong horse" }))
    const known = [...hasherCalls]
    hasherCalls.length = 0
    await refusal(provider.signIn({ email: "nobody", password: "wrong horse" }))
    const unknown = [...hasherCalls]

    expect(known).toEqual([{ name: "verify", stored: signedUp.key.secret! }])
    expect(unknown.map((call) => call.name)).toEqual(["verify"])
    const dummy = unknown[0].stored!
    expect(dummy).not.toBe(signedUp.key.secret)
    // The same scheme and iteration count as a real hash, so the verification costs the same.
    const cost = (stored: string) => stored.split("$").slice(0, 2).join("$")
    expect(cost(dummy)).toBe(`pbkdf2-sha256$${ITERATIONS}`)
    expect(cost(dummy)).toBe(cost(signedUp.key.secret!))
  })

  it("replaces an outdated hash on a successful sign-in", async () => {
    const { provider, store } = usernameSetup({
      hasher: createPasswordHasher({ pepper: PEPPER, iterations: ITERATIONS + 1 }),
    })
    const created = await store.createUserWithKey({
      method: PASSWORD_METHOD,
      subject: "ann",
      email: null,
      secret: await createPasswordHasher({ pepper: PEPPER, iterations: ITERATIONS })
        .hash("correct horse"),
      provenAt: null,
    })
    const result = await provider.signIn({ email: "ann", password: "correct horse" })
    expect(result.key.secret).toMatch(/^pbkdf2-sha256\$100001\$/)
    expect((await store.findKeyById(created.key.id))?.secret).toBe(result.key.secret)
  })

  it("changes the password of a username key", async () => {
    const { provider } = usernameSetup()
    const { user } = await provider.signUp({ email: "ann", password: "correct horse" })
    await provider.changePassword({
      userId: user.id,
      currentPassword: "correct horse",
      newPassword: "battery staple",
    })
    expect((await provider.signIn({ email: "ann", password: "battery staple" })).user.id)
      .toBe(user.id)
  })

  it("never treats an address-shaped username as an address", async () => {
    const { provider, store } = usernameSetup()
    const provenKey = (address: string) => ({
      method: "email-code",
      subject: address,
      email: address,
      secret: null,
      provenAt: new Date(0),
    })
    // Taken before the owner proves the address: the proven insert that evicts unproven claims on
    // the address leaves the username alone, because the username key carries no address.
    const early = await provider.signUp({ email: ANN, password: "correct horse" })
    expect(early.key.email).toBeNull()
    const owner = await store.createUserWithKey(provenKey(ANN))
    expect(await store.findKeyById(early.key.id)).not.toBeNull()
    expect(await store.findUserIdByProvenEmail(ANN)).toBe(owner.user.id)

    // Taken after another user owns the address: sign-up does not refuse it as an owned address.
    const bobOwner = await store.createUserWithKey(provenKey("bob@example.com"))
    const late = await provider.signUp({ email: "bob@example.com", password: "correct horse" })
    expect(late.user.id).not.toBe(bobOwner.user.id)
    expect(await store.findUserIdByProvenEmail("bob@example.com")).toBe(bobOwner.user.id)

    // It can never become an owned address either.
    await expect(store.proveKey(early.key.id, new Date(0))).rejects.toThrow(TypeError)
  })

  it("lets an address-shaped username block that address's password sign-up and reset", async () => {
    const { provider, store, sessions, clock } = usernameSetup()
    await provider.signUp({ email: ANN, password: "correct horse" })
    const addresses = createPasswordSignIn({
      store,
      sessions,
      clock,
      hasher: createPasswordHasher({ pepper: PEPPER, iterations: ITERATIONS }),
    })

    expect((await refusal(addresses.signUp({ email: ANN, password: "battery staple" }))).reason)
      .toBe("email-taken")
    const { code } = await addresses.requestReset({ email: ANN })
    const reset = addresses.completeReset({ email: ANN, code, newPassword: "battery staple" })
    expect((await refusal(reset)).reason).toBe("conflict")
  })

  it("refuses both reset operations with a plain Error before any store write", async () => {
    const { provider, store } = usernameSetup()
    await provider.signUp({ email: "ann", password: "correct horse" })
    let challenges = 0
    store.issueChallenge = () => {
      challenges++
      return Promise.resolve()
    }
    store.attemptChallenge = () => {
      challenges++
      throw new Error("unreachable")
    }
    for (
      const call of [
        () => provider.requestReset({ email: "ann" }),
        () => provider.completeReset({ email: "ann", code: "x", newPassword: "battery staple" }),
      ]
    ) {
      const error = await call().then(() => null, (caught: unknown) => caught)
      expect(error).toBeInstanceOf(Error)
      expect((error as Error).name).toBe("Error")
      expect((error as Error).message).toMatch(/not available when normalizeSubject is set/)
    }
    expect(challenges).toBe(0)
  })

  it("refuses both verification operations with a plain Error before any store write", async () => {
    const { provider, store } = usernameSetup()
    const signedUp = await provider.signUp({ email: "ann", password: "correct horse" })
    let challenges = 0
    store.issueChallenge = () => {
      challenges++
      return Promise.resolve()
    }
    store.attemptChallenge = () => {
      challenges++
      throw new Error("unreachable")
    }
    for (
      const call of [
        () => provider.requestVerification({ userId: signedUp.user.id }),
        () => provider.completeVerification({ userId: signedUp.user.id, code: "x" }),
      ]
    ) {
      const error = await call().then(() => null, (caught: unknown) => caught)
      expect(error).toBeInstanceOf(Error)
      expect((error as Error).name).toBe("Error")
      expect((error as Error).message).toMatch(/not available when normalizeSubject is set/)
    }
    expect(challenges).toBe(0)
  })
})
