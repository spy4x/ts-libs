/**
 * Tests for the Postgres service base class.
 *
 * Every test here runs against a fake `Sql` that mimics the driver's tagged template:
 * `sql("users")` and `sql({ name })` render inline — as an identifier and a column list —
 * while anything else becomes `$1`, `$2`, …. That nesting is what `buildMethods` uses, so
 * without it these assertions would pass against SQL the driver never produces.
 *
 * That is the limit of this file: **no test opens a Postgres connection**, so column
 * mapping, `RETURNING *` shapes and `NOW()` evaluation are asserted as text, not as
 * behaviour. A live-database suite is the missing piece and it is named in the PR body.
 *
 * The fake is cast to `Sql`. That is unavoidable rather than lazy: `postgres`'s type is a
 * tag function with a dozen embedded properties and overloads, and no honest object
 * satisfies it. The cast is confined to `createFakeSql`.
 */

import {
  assertEquals,
  assertExists,
  assertRejects,
  assertStrictEquals,
  assertThrows,
} from "@std/assert"
import type postgres from "postgres"
import type { RowCache, Sql, Transaction } from "./ports.ts"
import { DbServiceBase, PostgresScopeEndedError, type RowMethods } from "./services.ts"
import { createFakeSql } from "./testing/fake-sql-services.ts"
import { ownedBy, reachableFrom } from "./testing/reachable.ts"

/**
 * A `DbServiceBase` that exposes the client its clone holds.
 *
 * `protected sql` is where a clone's executor lives, so proving `begin` swapped it needs
 * one subclass that reads it. This is also how a consumer uses the class: the base has no
 * query method of its own.
 */
class TestService extends DbServiceBase {
  select(value: number): Promise<unknown> {
    return this.sql`SELECT ${value}`
  }

  /** The executor this instance writes through — the clone's wrapper, on a clone. */
  executor(): FakeExecutor {
    return this.sql as unknown as FakeExecutor
  }
}

/**
 * The transaction-handle surface {@link createFakeSql} offers, as the scope tests reach
 * for it.
 *
 * It lists what a `postgres@4.2.0` transaction handle actually carries and a caller still
 * writes (`array` is there but only throws). `reserve` and `listen` are absent because the
 * driver's handle does not have them.
 */
interface FakeExecutor {
  (strings: TemplateStringsArray, ...values: unknown[]): Promise<unknown>
  (identifier: string): unknown
  unsafe(text: string): Promise<unknown>
  file(path: string): Promise<unknown>
  identifier(...parts: string[]): unknown
  batch(queries: unknown[]): Promise<unknown>
  json(value: unknown): unknown
  notify(channel: string, payload: string): Promise<unknown>
  prepare(name: string): string
  savepoint<T>(callback: (transaction: Transaction) => Promise<T>): Promise<T>
  begin<T>(callback: (transaction: Transaction) => Promise<T>): Promise<T>
  types: { (value: unknown): unknown; shout(value: string): unknown }
  typed: { (value: unknown): unknown; shout(value: string): unknown }
}

/**
 * The own keys of a `postgres@4.2.0` transaction handle, measured against a real server.
 *
 * `length`, `name` and `prototype` are what any ordinary function carries; the rest is what
 * `Sql(handler)` assigns plus the `savepoint`, `begin`, `rollback` and `prepare` that `scope`
 * adds (`postgres@4.2.0/src/index.js:90-114,282-289`). `reserve` and `listen` are not
 * here: they are assigned to the root client alone (`src/index.js:69-80`).
 *
 * `services.integration.test.ts` asserts this same list against the driver itself, so a
 * driver upgrade that changes the shape turns that test red instead of leaving this fake
 * quietly describing a handle nobody has.
 */
const TRANSACTION_HANDLE_KEYS: string[] = [
  "array",
  "batch",
  "begin",
  "file",
  "identifier",
  "json",
  "length",
  "name",
  "notify",
  "prepare",
  "prototype",
  "rollback",
  "savepoint",
  "types",
  "typed",
  "unsafe",
]

/** A template strings array, for the `new sql(template)` route. */
function fakeTemplate(text: string): TemplateStringsArray {
  return Object.assign([text], { raw: [text] }) as unknown as TemplateStringsArray
}

/**
 * A query that is sent only when somebody awaits it, as `postgres`'s queries are.
 *
 * {@link createFakeSql} answers every statement straight away, which is the shape the
 * assertions about rendered SQL want. It cannot express the thing these tests are about: a
 * `postgres@4.2.0` query sends nothing when it is built, and `then` is one of the five
 * methods that reach its `handle()` and put the statement on the connection
 * (`postgres@4.2.0/src/query.js:228-285`).
 *
 * `handle` is on the prototype here because it is on the prototype there. That matters:
 * the guard in `services.ts` shadows it with an own property, and a fake that carried its
 * own would be skipped and would report the route closed while it was open.
 */
class FakeLazyQuery {
  private readonly statement: string
  private readonly log: string[]
  private hasBeenSent = false

  constructor(statement: string, log: string[]) {
    this.statement = statement
    this.log = log
  }

  /** Send the statement, once. A second call is a no-op, as the driver's is. */
  handle(): void {
    if (this.hasBeenSent) return
    this.hasBeenSent = true
    this.log.push(this.statement)
  }

  then<T>(onfulfilled?: ((value: unknown[]) => T | PromiseLike<T>) | null): Promise<T> {
    this.handle()
    return Promise.resolve([]).then(onfulfilled)
  }
}

/**
 * A fake whose transaction handle builds lazy queries, for these tests.
 *
 * Deliberately small: a tag, a `savepoint` and nothing else. `sent` records a statement
 * when it is *sent*, not when it is built, which is the whole point.
 */
function createLazyFakeSql() {
  const sent: string[] = []

  const handle = Object.assign(
    function (strings: unknown): unknown {
      return Array.isArray(strings)
        ? new FakeLazyQuery(String((strings as unknown as string[])[0]), sent)
        : { __identifier: String(strings) }
    },
    {
      savepoint: function <T>(callback: (transaction: Transaction) => Promise<T>): Promise<T> {
        return Promise.resolve().then(() => callback(handle as unknown as Transaction))
      },
    },
  )

  const client = Object.assign(
    function (): unknown {
      return undefined
    },
    {
      begin: function <T>(callback: (transaction: Transaction) => Promise<T>): Promise<T> {
        return Promise.resolve().then(() => callback(handle as unknown as Transaction))
      },
    },
  )

  return { sql: client as unknown as Sql, handle, sent }
}

/** A service that can build a query without awaiting it, and hand out its executor. */
class LazyService extends DbServiceBase {
  /** Build a query and return it unsent — the forgotten `await`. */
  build(statement: string): PromiseLike<unknown> {
    const tag = this.sql as unknown as (strings: TemplateStringsArray) => PromiseLike<unknown>
    return tag(fakeTemplate(statement))
  }

  /** The executor this instance writes through — the clone's wrapper, on a clone. */
  executor(): { savepoint: (callback: (handle: unknown) => Promise<void>) => Promise<void> } {
    return this.sql as unknown as {
      savepoint: (callback: (handle: unknown) => Promise<void>) => Promise<void>
    }
  }
}

/**
 * Every way a caller can reach the driver through the clone's executor and get an answer.
 *
 * Table-driven on purpose. The `Proxy` exists so that a property nobody listed cannot
 * become a way around the check, and a test that named only `savepoint` could not show
 * that: letting `unsafe` through the `get` trap unchecked left both tiers green.
 *
 * Every form here works while the clone is live and is refused once it is not, which is
 * why one table drives both tests. Construction is the exception and has a table of its
 * own; see {@link constructForms}.
 */
function callForms(sql: FakeExecutor): Array<[string, () => unknown]> {
  return [
    ["tagged template", () => sql`SELECT ${1}`],
    ["identifier helper", () => sql("users")],
    ["unsafe", () => sql.unsafe("SELECT 1")],
    ["file", () => sql.file("/migrations/0001.sql")],
    ["json", () => sql.json({ a: 1 })],
    ["identifier", () => sql.identifier("public", "users")],
    ["batch", () => sql.batch([])],
    ["notify", () => sql.notify("channel", "payload")],
    ["prepare", () => sql.prepare("tx1")],
    ["savepoint", () => sql.savepoint(() => Promise.resolve(undefined))],
    ["the handle's own begin", () => sql.begin(() => Promise.resolve(undefined))],
    ["a custom type helper", () => sql.types.shout("hello")],
    ["the typed alias of the same helper", () => sql.typed.shout("hello")],
    [
      "a property descriptor's own value",
      () => {
        const descriptor = Object.getOwnPropertyDescriptor(sql, "unsafe")
        return (descriptor?.value as (text: string) => unknown)("SELECT 1")
      },
    ],
  ]
}

/**
 * Every way the review found to reach the driver through a `prototype` object.
 *
 * Its own table because none of these is a call on the handle or on something read off it:
 * each one walks to the `prototype` object every ordinary function carries and takes the
 * `constructor` back off it, which is the function itself. All six wrote a row after the
 * transaction had ended, reported success, and lost it to the next rollback.
 */
function prototypeForms(sql: FakeExecutor): Array<[string, () => unknown]> {
  const raw = sql as unknown as Record<string, Raw>
  return [
    ["sql.prototype.constructor", () => raw.prototype.constructor(fakeTemplate("SELECT 1"))],
    [
      "sql.prototype.constructor.unsafe",
      () => raw.prototype.constructor.unsafe("SELECT 1"),
    ],
    ["unsafe.prototype.constructor", () => raw.unsafe.prototype.constructor("SELECT 1")],
    [
      "savepoint.prototype.constructor",
      () => raw.savepoint.prototype.constructor(() => Promise.resolve(undefined)),
    ],
    [
      "a descriptor's prototype value, then its constructor",
      () => Object.getOwnPropertyDescriptor(raw.unsafe, "prototype")?.value.constructor("SELECT 1"),
    ],
    [
      "types.prototype.constructor",
      () => raw.types.prototype.constructor("hello"),
    ],
  ]
}

/** The untyped view the prototype walk needs; every step of it is a property read. */
// deno-lint-ignore no-explicit-any
type Raw = any

/**
 * Every way to reach the driver through `new`.
 *
 * Apart on purpose: these are refused whether the clone is live or not, so they cannot
 * join {@link callForms}, which every live test expects to succeed. A `TypeError` while
 * the clone is live, {@link PostgresScopeEndedError} once it is not.
 */
function constructForms(sql: FakeExecutor): Array<[string, () => unknown]> {
  return [
    [
      "new on unsafe",
      () => new (sql.unsafe as unknown as new (text: string) => unknown)("SELECT 1"),
    ],
    ["new on the handle itself", () =>
      new (sql as unknown as new (s: unknown) => unknown)(
        fakeTemplate("SELECT 1"),
      )],
    [
      "Reflect.construct on unsafe",
      () => Reflect.construct(sql.unsafe as unknown as new (text: string) => unknown, ["SELECT 1"]),
    ],
    [
      "Reflect.construct on the handle itself",
      () =>
        Reflect.construct(sql as unknown as new (s: unknown) => unknown, [
          fakeTemplate("SELECT 1"),
        ]),
    ],
  ]
}

/** A `RowCache` that records its calls. */
function createFakeCache<T>() {
  const calls: string[] = []
  const stored = new Map<string | number, T>()
  const cache: RowCache<T> = {
    wrap: (key, compute) => {
      calls.push(`wrap:${key}`)
      const cached = stored.get(key)
      if (cached !== undefined) return Promise.resolve(cached)
      return compute().then((value) => {
        stored.set(key, value)
        return value
      })
    },
    set: (key, value) => {
      calls.push(`set:${key}`)
      stored.set(key, value)
      return Promise.resolve()
    },
    delete: (key) => {
      calls.push(`delete:${key}`)
      stored.delete(key)
      return Promise.resolve()
    },
  }
  return { cache, calls, stored }
}

Deno.test("connect runs SELECT 1 and shutdown closes the pool with a five second bound", async () => {
  const fake = createFakeSql()
  const service = new DbServiceBase({ sql: fake.sql })

  await service.connect()
  await service.shutdown()

  assertEquals(fake.topLevel, ["SELECT 1", "end(5)"])
})

Deno.test("isConnected reports false instead of throwing when the query fails", async () => {
  const fake = createFakeSql({ failOn: ["SELECT 1"] })
  const service = new DbServiceBase({ sql: fake.sql })

  assertStrictEquals(await service.isConnected(), false)
  assertEquals(fake.topLevel, ["SELECT 1"])
})

Deno.test("sanitize drops undefined fields and always drops updatedAt", () => {
  const service = new DbServiceBase({ sql: createFakeSql().sql })

  assertEquals(service.sanitize({ name: "kept", missing: undefined }), { name: "kept" })
  assertEquals(service.sanitize({ name: "kept", updatedAt: new Date(0) }), { name: "kept" })
  assertEquals(service.sanitize({}), {})
  assertEquals(service.sanitize({ zero: 0, empty: "", no: false }), {
    zero: 0,
    empty: "",
    no: false,
  })
})

Deno.test("findOne reads through the cache outside a transaction", async () => {
  const fake = createFakeSql({ answers: [[{ id: 7, name: "cached" }]] })
  const service = new DbServiceBase({ sql: fake.sql })
  const { cache, calls } = createFakeCache<{ id: number; name: string }>()

  const row = await service.findOne(cache, 7, fake.sql`SELECT * FROM users WHERE id = ${7}`)

  assertEquals(row, { id: 7, name: "cached" })
  assertEquals(calls, ["wrap:7"])
})

Deno.test("createOne, updateOne and deleteOne write the row through the cache", async () => {
  const fake = createFakeSql({
    answers: [[{ id: 1, name: "created" }], [{ id: 1, name: "updated" }], [{ id: 1 }]],
  })
  const service = new DbServiceBase({ sql: fake.sql })
  const { cache, calls, stored } = createFakeCache<{ id: number; name: string }>()

  await service.createOne(cache, fake.sql`INSERT INTO users DEFAULT VALUES RETURNING *`)
  assertEquals(stored.get(1), { id: 1, name: "created" })

  await service.updateOne(cache, fake.sql`UPDATE users SET name = ${"x"} RETURNING *`)
  assertEquals(stored.get(1), { id: 1, name: "updated" })

  await service.deleteOne(cache, fake.sql`UPDATE users SET deleted_at = NOW() RETURNING *`)
  assertEquals(stored.has(1), false)

  assertEquals(calls, ["set:1", "set:1", "delete:1"])
})

Deno.test("findOne inside a transaction reads the database and leaves the cache alone", async () => {
  const fake = createFakeSql({ answers: [[{ id: 5 }]] })
  const service = new DbServiceBase({ sql: fake.sql })
  const { cache, calls } = createFakeCache<{ id: number }>()

  const row = await service.begin(async (tx) =>
    await tx.findOne(cache, 5, fake.sql`SELECT * FROM users WHERE id = ${5}`)
  )

  assertEquals(row, { id: 5 })
  assertEquals(calls, [])
  assertEquals(fake.inner, ["SELECT * FROM users WHERE id = $1"])
})

Deno.test("a cache write made inside a transaction runs only after the commit", async () => {
  const fake = createFakeSql({ answers: [[{ id: 3, name: "inside" }]] })
  const service = new DbServiceBase({ sql: fake.sql })
  const { cache, calls } = createFakeCache<Record<string, unknown>>()

  await service.begin(async (tx) => {
    await tx.createOne(cache, fake.sql`INSERT INTO users DEFAULT VALUES RETURNING *`)
    // Queued, not written: the row is not committed yet.
    assertEquals(calls, [])
  })

  assertEquals(calls, ["set:3"])
  assertEquals(fake.topLevel, ["BEGIN", "COMMIT"])
  assertEquals(fake.inner, ["INSERT INTO users DEFAULT VALUES RETURNING *"])
})

Deno.test("a cache write made inside a failed transaction is discarded", async () => {
  const fake = createFakeSql({ answers: [[{ id: 9, name: "rolled back" }]] })
  const service = new DbServiceBase({ sql: fake.sql })
  const { cache, calls } = createFakeCache<Record<string, unknown>>()

  let message = ""
  try {
    await service.begin(async (tx) => {
      await tx.createOne(cache, fake.sql`INSERT INTO users DEFAULT VALUES RETURNING *`)
      throw new Error("constraint violated")
    })
  } catch (error) {
    message = (error as Error).message
  }

  assertStrictEquals(message, "constraint violated")
  assertEquals(calls, [])
  assertEquals(fake.topLevel, ["BEGIN", "ROLLBACK"])
})

Deno.test("a failing cache write is logged and does not fail the query", async () => {
  const fake = createFakeSql({ answers: [[{ id: 12 }]] })
  const service = new DbServiceBase({ sql: fake.sql })
  const cache: RowCache<{ id: number }> = {
    wrap: (_key, compute) => compute(),
    set: () => Promise.reject(new Error("cache down")),
    delete: () => Promise.resolve(),
  }

  const logged: unknown[][] = []
  const original = console.error
  console.error = (...args: unknown[]) => {
    logged.push(args)
  }
  try {
    const row = await service.createOne(
      cache,
      fake.sql`INSERT INTO users DEFAULT VALUES RETURNING *`,
    )
    assertEquals(row, { id: 12 })
  } finally {
    console.error = original
  }

  assertEquals(logged.length, 1)
  assertEquals((logged[0][1] as Error).message, "cache down")
})

Deno.test("begin routes the callback's queries through the transaction handle", async () => {
  const fake = createFakeSql()
  const service = new TestService({ sql: fake.sql })

  const result = await service.begin(async (tx) => {
    await tx.select(1)
    return "done"
  })

  assertStrictEquals(result, "done")
  assertEquals(fake.topLevel, ["BEGIN", "COMMIT"])
  assertEquals(fake.inner, ["SELECT $1"])
})

Deno.test("a nested begin opens a savepoint on the transaction, not a second transaction", async () => {
  const fake = createFakeSql()
  const service = new TestService({ sql: fake.sql })

  await service.begin(async (tx) => {
    await tx.begin(async (innerTx) => {
      await innerTx.select(2)
    })
  })

  // One BEGIN and one COMMIT, on the client. A second BEGIN here would be a second
  // connection out of the pool carrying a transaction of its own, which commits
  // separately and survives the outer rollback; that is what this used to do.
  assertEquals(fake.topLevel, ["BEGIN", "COMMIT"])
  assertEquals(fake.inner, ["SAVEPOINT", "SELECT $1", "RELEASE SAVEPOINT"])
})

Deno.test("a nested begin that throws rolls back to the savepoint and leaves the outer open", async () => {
  const fake = createFakeSql()
  const service = new TestService({ sql: fake.sql })

  await service.begin(async (tx) => {
    let message = ""
    try {
      await tx.begin(async (innerTx) => {
        await innerTx.select(2)
        throw new Error("the savepoint fails")
      })
    } catch (error) {
      message = (error as Error).message
    }
    assertStrictEquals(message, "the savepoint fails")
    await tx.select(3)
  })

  assertEquals(fake.topLevel, ["BEGIN", "COMMIT"])
  assertEquals(fake.inner, [
    "SAVEPOINT",
    "SELECT $1",
    "ROLLBACK TO SAVEPOINT",
    "SELECT $1",
  ])
})

Deno.test("the fake transaction handle carries the driver's own keys and no others", () => {
  // The fake is the shape a contributor reads to learn the driver's surface. It used to
  // offer `reserve` on the transaction handle, with a comment saying the driver does too,
  // and that put a call form nobody can write into the list of refusals `services.ts`
  // documents.
  const fake = createFakeSql()

  assertEquals(
    [...Reflect.ownKeys(fake.handle)].map(String).sort(),
    [
      ...TRANSACTION_HANDLE_KEYS,
    ].sort(),
  )

  for (const clientOnly of ["reserve", "listen", "end"]) {
    assertStrictEquals(
      clientOnly in fake.handle,
      false,
      `the transaction handle must not carry ${clientOnly}`,
    )
    assertStrictEquals(
      typeof (fake.sql as unknown as Record<string, unknown>)[clientOnly],
      "function",
      `the client must carry ${clientOnly}`,
    )
  }

  // The client and the handle are two objects, as they are in the driver.
  assertStrictEquals(fake.sql as unknown === fake.handle, false)
})

Deno.test("a clone kept past begin refuses every later statement", async () => {
  // The clone is the one handle on the connection the transaction ran on. A service that
  // stores it — `this.db = tx` — keeps that handle for the rest of the process, and a
  // write through it later lands inside whatever transaction that connection is running
  // then and goes with that transaction's rollback, after reporting success.
  const fake = createFakeSql()
  const service = new TestService({ sql: fake.sql })

  let kept: TestService | undefined
  await service.begin(async (tx) => {
    kept = tx
    await tx.select(1)
  })

  assertExists(kept)
  // Thrown, not rejected: the check sits on the executor, which the driver also calls
  // synchronously. `select` returns the tagged template unawaited, so the throw reaches
  // the caller directly; an `async` method turns the same throw into a rejection.
  assertThrows(
    () => kept!.select(2),
    PostgresScopeEndedError,
    "belonged to a transaction that has already committed or rolled back",
  )
  // A nested `begin` on the kept clone is the same door, and closes with it.
  await assertRejects(() => kept!.begin(() => Promise.resolve(undefined)), PostgresScopeEndedError)
  assertEquals(fake.topLevel, ["BEGIN", "COMMIT"])
  assertEquals(fake.inner, ["SELECT $1"])
})

Deno.test("every call form through a kept clone is refused, not only the ones we thought of", async () => {
  const fake = createFakeSql()
  const service = new TestService({ sql: fake.sql })

  let kept: TestService | undefined
  await service.begin((tx) => {
    kept = tx
    return Promise.resolve()
  })
  assertExists(kept)
  const sql = kept.executor()

  for (
    const [name, call] of [...callForms(sql), ...constructForms(sql), ...prototypeForms(sql)]
  ) {
    assertThrows(call, PostgresScopeEndedError, undefined, `${name} was not refused`)
  }
  // Nothing reached the driver: neither the transaction that ended nor the client.
  assertEquals(fake.inner, [])
  assertEquals(fake.topLevel, ["BEGIN", "COMMIT"])
})

Deno.test("reads off the clone's executor never give back the fake's own function or object", async () => {
  // A regression test over the property graph, and the reason it is a walk rather than a
  // list: round 3 of the review found `sql.prototype.constructor`, which no list of call
  // forms had, because every ordinary function carries a `prototype` object whose
  // `constructor` is the function itself. A list can only ever cover the routes somebody
  // thought of. It covers *reads* only; what a call returns is left as the driver built
  // it on purpose, and the route that opens is listed on `PostgresScopeEndedError`.
  const fake = createFakeSql()
  const service = new TestService({ sql: fake.sql })

  let walk: ReturnType<typeof reachableFrom> | undefined
  await service.begin((tx) => {
    walk = reachableFrom(tx.executor())
    return Promise.resolve()
  })

  assertExists(walk)
  assertStrictEquals(walk.truncated, false, "the walk hit its limit instead of finishing")
  assertEquals(walk.refused, [], "a read refused while the clone was live")

  // Everything the raw fake owns, minus what any function at all can reach: the fake's own
  // tags, `unsafe`, `file`, `json`, `array`, `notify`, `savepoint`, `prepare`, the type
  // helpers and every object hanging off them.
  //
  // Both roots, and that is not tidiness. The client and the transaction handle are two
  // separate function objects, as they are in the driver, so a set built from `fake.sql`
  // alone holds none of the functions that send a statement on *this* transaction — and a
  // leak of one of those is exactly what this test is for.
  const driverOwned = ownedBy(fake.sql, fake.handle)
  assertStrictEquals(driverOwned.size > 0, true, "the fake owns nothing, so this proves nothing")

  const leaked = [...walk.values].filter((value) => driverOwned.has(value))
  assertEquals(
    leaked.map((value) => (typeof value === "function" ? value.name || "anonymous" : "object")),
    [],
    "a read off the handle gave back something the fake owns",
  )
})

Deno.test("a property descriptor taken while the clone was live dies with it", async () => {
  // Reading the descriptor early used to be the way to keep the driver's own function
  // rather than the wrapper, so the check was gone before the transaction was.
  const fake = createFakeSql()
  const service = new TestService({ sql: fake.sql })

  let kept: PropertyDescriptor | undefined
  await service.begin((tx) => {
    kept = Object.getOwnPropertyDescriptor(tx.executor(), "unsafe")
    return Promise.resolve()
  })

  assertExists(kept)
  assertThrows(
    () => (kept!.value as (text: string) => unknown)("SELECT 1"),
    PostgresScopeEndedError,
  )
  assertEquals(fake.inner, [])
})

Deno.test("a getter planted on a live clone runs with the wrapper as this, not the raw handle", async () => {
  // A read through the wrapper must not be a way to obtain the handle the wrapper stands
  // in for. `Reflect.get` without a receiver runs an accessor with the *target* as `this`,
  // so a getter planted through the live clone was handed the driver's own handle and
  // could write through it after the transaction had ended.
  const fake = createFakeSql()
  const service = new TestService({ sql: fake.sql })

  let receiver: unknown
  let kept: TestService | undefined
  await service.begin((tx) => {
    const sql = tx.executor() as unknown as Record<string, unknown>
    Object.defineProperty(sql, "planted", {
      get: function (this: unknown): number {
        receiver = this
        return 1
      },
      configurable: true,
    })
    void sql.planted
    kept = tx
    return Promise.resolve()
  })

  // Not the driver's handle, and not something that still works after the scope: the
  // receiver is this scope's wrapper, so every call through it is checked like any other.
  assertStrictEquals(receiver === fake.handle, false, "the getter received the raw handle")
  assertExists(kept)
  assertStrictEquals(receiver, kept!.executor())
  assertThrows(
    () => (receiver as { unsafe: (text: string) => unknown }).unsafe("SELECT 1"),
    PostgresScopeEndedError,
  )
})

Deno.test("a property the engine will not let the wrapper stand in for is refused after the scope", async () => {
  // The one shape the wrapper cannot serve: a non-configurable, non-writable own data
  // property has to be read back as the target's own value, so a proxy that answered with
  // a wrapper would get a `TypeError` from the engine instead of refusing on its own
  // terms. No property of a driver function is shaped that way — `length` and `name` are
  // configurable, `prototype` is writable — so this builds one to pin what happens.
  const fake = createFakeSql()
  // On the transaction handle, because that is what the clone's executor wraps.
  Object.defineProperty(fake.handle, "frozenHelper", {
    value: (): string => "the driver's own function",
    writable: false,
    enumerable: false,
    configurable: false,
  })
  const service = new TestService({ sql: fake.sql })

  let kept: TestService | undefined
  await service.begin((tx) => {
    const sql = tx.executor() as unknown as Record<string, unknown>
    // While live it is handed over unwrapped, which is what the caller would have had
    // without the clone at all. That is the limit, written down rather than implied.
    assertStrictEquals(typeof sql.frozenHelper, "function")
    assertStrictEquals(
      Object.getOwnPropertyDescriptor(sql, "frozenHelper")?.value,
      sql.frozenHelper,
    )
    kept = tx
    return Promise.resolve()
  })

  assertExists(kept)
  const retired = kept!.executor() as unknown as Record<string, unknown>
  assertThrows(() => retired.frozenHelper, PostgresScopeEndedError)
  assertThrows(
    () => Object.getOwnPropertyDescriptor(retired, "frozenHelper"),
    PostgresScopeEndedError,
  )
})

Deno.test("every call form works while the clone is still live", async () => {
  // The other half of the same table, walked rather than sampled. A wrapper that refused
  // everything would pass the test above and be useless, and the custom type helper is
  // the one that was actually lost: replacing each function with a plain arrow threw away
  // the properties it carried, so `sql.types.shout` did not exist inside a transaction
  // although it does outside one.
  const fake = createFakeSql()
  const service = new TestService({ sql: fake.sql })

  await service.begin(async (tx) => {
    const sql = tx.executor()
    for (const [name, call] of callForms(sql)) {
      let answer: unknown
      try {
        answer = call()
      } catch (error) {
        throw new Error(`${name} threw while the clone was live: ${String(error)}`)
      }
      // Several of these are queries; awaiting them keeps the fake's recording in order
      // and leaves nothing pending behind the test.
      if (answer instanceof Promise) await answer
    }

    // The values the wrapper has to carry through unchanged, spelled out.
    assertEquals(sql.types.shout("hello"), { __shout: "HELLO" })
    assertEquals(sql.typed.shout("hello"), { __shout: "HELLO" })
    assertEquals(sql.json({ a: 1 }), { __json: { a: 1 } })
    assertEquals((sql("users") as { __identifier?: string }).__identifier, "users")
    // Reading the same helper twice gives the same function, so an identity comparison
    // still holds through the wrapper.
    assertStrictEquals(sql.types.shout, sql.types.shout)
    // And the descriptor read hands out the wrapper, not the driver's own function.
    assertStrictEquals(Object.getOwnPropertyDescriptor(sql, "unsafe")?.value, sql.unsafe)
  })
})

Deno.test("construction through a live clone is refused as well, by name", async () => {
  // `postgres` exposes no constructor. `new sql.unsafe(...)` runs the statement only
  // because any plain function can be constructed, so it is refused outright rather than
  // passed through and checked — one rule, and no route that exists only after the scope.
  const fake = createFakeSql()
  const service = new TestService({ sql: fake.sql })

  await service.begin((tx) => {
    for (const [name, call] of constructForms(tx.executor())) {
      assertThrows(call, TypeError, "is not a constructor", `${name} was not refused`)
    }
    return Promise.resolve()
  })

  assertEquals(fake.inner, [])
})

Deno.test("a clone kept past a begin that rolled back refuses too", async () => {
  const fake = createFakeSql()
  const service = new TestService({ sql: fake.sql })

  let kept: TestService | undefined
  await assertRejects(
    () =>
      service.begin((tx) => {
        kept = tx
        return Promise.reject(new Error("the callback failed"))
      }),
    Error,
    "the callback failed",
  )

  assertExists(kept)
  assertThrows(() => kept!.select(1), PostgresScopeEndedError)
  assertEquals(fake.topLevel, ["BEGIN", "ROLLBACK"])
  assertEquals(fake.inner, [])
})

Deno.test("a write through a kept clone cannot land in a later transaction", async () => {
  // As a statement count: before the fix the kept
  // clone's `SELECT` was recorded inside the second transaction — three inner
  // statements and a COMMIT — and it disappeared when that transaction rolled back.
  const fake = createFakeSql()
  const service = new TestService({ sql: fake.sql })

  let kept: TestService | undefined
  await service.begin(async (tx) => {
    kept = tx
    await tx.select(1)
  })

  await assertRejects(
    () =>
      service.begin(async (tx) => {
        await tx.select(2)
        await kept!.select(3)
      }),
    PostgresScopeEndedError,
  )

  assertEquals(fake.inner, ["SELECT $1", "SELECT $1"])
  assertEquals(fake.topLevel, ["BEGIN", "COMMIT", "BEGIN", "ROLLBACK"])
})

Deno.test("a query built inside begin and awaited after it is never sent", async () => {
  // A forgotten `await` is enough to write this. The
  // query is lazy, so building it inside the callback runs nothing; awaiting it after the
  // transaction has returned would put the statement on that connection, inside
  // whatever transaction was open there by then.
  const fake = createLazyFakeSql()
  const service = new LazyService({ sql: fake.sql })

  let pending: PromiseLike<unknown> | undefined
  await service.begin((tx) => {
    pending = tx.build("INSERT INTO note VALUES (3)")
    return Promise.resolve()
  })

  assertExists(pending)
  // Nothing was sent while the clone was live, which is what makes the late send possible.
  assertEquals(fake.sent, [])
  await assertRejects(() => Promise.resolve(pending), PostgresScopeEndedError)
  assertEquals(fake.sent, [])
})

Deno.test("a query built and awaited inside the callback still runs, and reads back after", async () => {
  // The other half: only the *first* send is checked, so a result awaited again after the
  // transaction is not refused — the statement had already run inside it.
  const fake = createLazyFakeSql()
  const service = new LazyService({ sql: fake.sql })

  let settled: PromiseLike<unknown> | undefined
  await service.begin(async (tx) => {
    const query = tx.build("INSERT INTO note VALUES (1)")
    await query
    settled = query
  })

  assertEquals(fake.sent, ["INSERT INTO note VALUES (1)"])
  assertExists(settled)
  await settled
  assertEquals(fake.sent, ["INSERT INTO note VALUES (1)"])
})

Deno.test("a handle taken from sql.savepoint is retired when that savepoint returns", async () => {
  // `savepoint` calls its callback with a handle the driver
  // built, so that handle never passed through the wrapper; the clone's own `begin` was
  // guarded and this way round was not.
  const fake = createLazyFakeSql()
  const service = new LazyService({ sql: fake.sql })

  let raw: unknown
  await service.begin(async (tx) => {
    await tx.executor().savepoint((inside) => {
      raw = inside
      return Promise.resolve()
    })

    assertExists(raw)
    // Not the driver's own handle, and dead as soon as the savepoint returned — while the
    // transaction it sat inside is still open and still usable.
    assertStrictEquals(raw === fake.handle, false, "savepoint handed over the raw handle")
    assertThrows(
      () => (raw as (strings: TemplateStringsArray) => unknown)(fakeTemplate("INSERT INTO note")),
      PostgresScopeEndedError,
    )
    await tx.build("INSERT INTO note VALUES (2)")
  })

  assertEquals(fake.sent, ["INSERT INTO note VALUES (2)"])
})

Deno.test("a clone kept past a savepoint refuses every later statement", async () => {
  const fake = createFakeSql()
  const service = new TestService({ sql: fake.sql })

  let kept: TestService | undefined
  await service.begin(async (tx) => {
    await tx.begin(async (innerTx) => {
      kept = innerTx
      await innerTx.select(1)
    })
    assertExists(kept)
    assertThrows(() => kept!.select(2), PostgresScopeEndedError)
    // The transaction the savepoint sat inside is untouched by the refusal.
    await tx.select(3)
  })

  assertEquals(fake.topLevel, ["BEGIN", "COMMIT"])
  assertEquals(fake.inner, ["SAVEPOINT", "SELECT $1", "RELEASE SAVEPOINT", "SELECT $1"])
})

Deno.test("a cache write made inside a savepoint waits for the outermost commit", async () => {
  const fake = createFakeSql({ answers: [[{ id: 21, name: "inner" }]] })
  const service = new DbServiceBase({ sql: fake.sql })
  const { cache, calls } = createFakeCache<Record<string, unknown>>()

  await service.begin(async (tx) => {
    await tx.begin(async (innerTx) => {
      await innerTx.createOne(cache, fake.sql`INSERT INTO users DEFAULT VALUES RETURNING *`)
    })
    // The savepoint has returned and the row is still not committed: the outer
    // transaction can roll it back, so nothing may reach the cache yet.
    assertEquals(calls, [])
  })

  assertEquals(calls, ["set:21"])
})

Deno.test("a cache write made inside a savepoint that threw never runs", async () => {
  const fake = createFakeSql({ answers: [[{ id: 22, name: "discarded" }]] })
  const service = new DbServiceBase({ sql: fake.sql })
  const { cache, calls } = createFakeCache<Record<string, unknown>>()

  await service.begin(async (tx) => {
    let message = ""
    try {
      await tx.begin(async (innerTx) => {
        await innerTx.createOne(cache, fake.sql`INSERT INTO users DEFAULT VALUES RETURNING *`)
        throw new Error("the savepoint fails")
      })
    } catch (error) {
      message = (error as Error).message
    }
    assertStrictEquals(message, "the savepoint fails")
  })

  // The outer transaction committed, and the row the savepoint rolled back is not in
  // the cache. A cache holding a row the database never kept is the failure the whole
  // deferral exists to prevent.
  assertEquals(calls, [])
  assertEquals(fake.topLevel, ["BEGIN", "COMMIT"])
})

Deno.test("a cache write made inside a savepoint is discarded when the outer transaction fails", async () => {
  const fake = createFakeSql({ answers: [[{ id: 23, name: "rolled back" }]] })
  const service = new DbServiceBase({ sql: fake.sql })
  const { cache, calls } = createFakeCache<Record<string, unknown>>()

  let message = ""
  try {
    await service.begin(async (tx) => {
      await tx.begin(async (innerTx) => {
        await innerTx.createOne(cache, fake.sql`INSERT INTO users DEFAULT VALUES RETURNING *`)
      })
      throw new Error("the outer transaction fails")
    })
  } catch (error) {
    message = (error as Error).message
  }

  assertStrictEquals(message, "the outer transaction fails")
  assertEquals(calls, [])
  assertEquals(fake.topLevel, ["BEGIN", "ROLLBACK"])
})

Deno.test("buildMethods produces the template SQL for read, create, update and soft delete", async () => {
  const fake = createFakeSql({
    answers: [[{ id: 4 }], [{ id: 4 }], [{ id: 4 }], [{ id: 4 }], [{ id: 4 }], [{ id: 4 }]],
  })
  const service = new DbServiceBase({ sql: fake.sql })
  const { cache } = createFakeCache<{ id: number }>()
  const methods = service.buildMethods<{ id: number }, { name: string }, { name: string }>(
    "users",
    cache,
  )

  await methods.findOne({ id: 4 })
  await methods.createOne({ data: { name: "created" } })
  await methods.updateOne({ id: 4, data: { name: "updated" } })
  await methods.deleteOne({ id: 4 })
  await methods.undeleteOne({ id: 4 })
  await methods.findChanged(new Date("2026-01-01T00:00:00Z"))

  assertEquals(fake.topLevel, [
    `SELECT * FROM "users" WHERE id = $1 AND deleted_at IS NULL`,
    `INSERT INTO "users" "name" = $1 RETURNING *`,
    `UPDATE "users" SET updated_at = NOW(), "name" = $1 WHERE id = $2 AND deleted_at IS NULL ` +
    `RETURNING *`,
    `UPDATE "users" SET updated_at = NOW(), deleted_at = NOW() WHERE id = $1 RETURNING *`,
    // `undeleteOne` keeps a statement of its own, and it is the one update that has to
    // reach a deleted row.
    `UPDATE "users" SET updated_at = NOW(), deleted_at = NULL WHERE id = $1 RETURNING *`,
    `SELECT * FROM "users" WHERE updated_at > $1 ORDER BY updated_at DESC`,
  ])
})

Deno.test("updateOne with no fields touches updated_at instead of building invalid SQL", async () => {
  const fake = createFakeSql({ answers: [[{ id: 4 }]] })
  const service = new DbServiceBase({ sql: fake.sql })
  const { cache } = createFakeCache<{ id: number }>()
  const methods = service.buildMethods<{ id: number }, { name: string }, { name?: string }>(
    "users",
    cache,
  )

  // `sql({})` renders an empty column list, so the general form produced
  // `SET updated_at = NOW(), WHERE id = $1` and the server answered with a syntax error.
  await methods.updateOne({ id: 4, data: {} })
  await methods.updateOne({ id: 4, data: { name: undefined } })

  assertEquals(fake.topLevel, [
    `UPDATE "users" SET updated_at = NOW() WHERE id = $1 AND deleted_at IS NULL RETURNING *`,
    `UPDATE "users" SET updated_at = NOW() WHERE id = $1 AND deleted_at IS NULL RETURNING *`,
  ])
})

/**
 * A fake server holding exactly one soft-deleted row.
 *
 * A statement carrying `deleted_at IS NULL` matches nothing; every other statement
 * matches the row. That is the difference the filter makes, and a queue of answers
 * cannot express it — with a queue, a `findOne` that forgot the filter still reads
 * `null` simply because the queue ran out.
 */
const DELETED_ROW = { id: 4, name: "deleted" }

function createServerHoldingADeletedRow() {
  return createFakeSql({
    answerFor: (query) => (query.includes("deleted_at IS NULL") ? [] : [DELETED_ROW]),
  })
}

Deno.test("a soft-deleted row read with the opt-out does not leak into the next plain read", async () => {
  const fake = createServerHoldingADeletedRow()
  const service = new DbServiceBase({ sql: fake.sql })
  const { cache, stored } = createFakeCache<{ id: number; name: string }>()
  const methods = service.buildMethods<{ id: number; name: string }, never, never>("users", cache)

  assertEquals(await methods.findOne({ id: 4, includeDeleted: true }), DELETED_ROW)

  assertStrictEquals(stored.has(4), false)
  assertStrictEquals(await methods.findOne({ id: 4 }), null)
})

Deno.test("an update cannot put a soft-deleted row back where a plain read finds it", async () => {
  const fake = createServerHoldingADeletedRow()
  const service = new DbServiceBase({ sql: fake.sql })
  const { cache, stored } = createFakeCache<{ id: number; name: string }>()
  const methods = service.buildMethods<{ id: number; name: string }, never, { name: string }>(
    "users",
    cache,
  )

  await methods.deleteOne({ id: 4 })
  // The update matches nothing, so it returns no row and writes nothing to the cache.
  // Without `AND deleted_at IS NULL` it matched the deleted row, returned it, and stored
  // it — and the next plain read then answered from the cache, where no filter applies.
  await methods.updateOne({ id: 4, data: { name: "resurrected" } })

  assertStrictEquals(stored.has(4), false)
  assertStrictEquals(await methods.findOne({ id: 4 }), null)
})

Deno.test("the includeDeleted read neither reads the cache nor writes to it", async () => {
  const fake = createFakeSql({ answers: [[{ id: 5, name: "deleted" }]] })
  const service = new DbServiceBase({ sql: fake.sql })
  const { cache, calls, stored } = createFakeCache<{ id: number; name: string }>()
  const methods = service.buildMethods<{ id: number; name: string }, never, never>("users", cache)

  const row = await methods.findOne({ id: 5, includeDeleted: true })

  assertEquals(row, { id: 5, name: "deleted" })
  // No `wrap` and no `set`: a deleted row that entered the cache would be handed to the
  // next plain `findOne` as if it were live.
  assertEquals(calls, [])
  assertStrictEquals(stored.has(5), false)
  assertEquals(fake.topLevel, [`SELECT * FROM "users" WHERE id = $1`])
})

Deno.test("findOne reports a miss as null whether or not a transaction is open", async () => {
  const fake = createFakeSql({ answers: [[], []] })
  const service = new DbServiceBase({ sql: fake.sql })
  const { cache } = createFakeCache<{ id: number }>()

  const outside = await service.findOne(cache, 8, fake.sql`SELECT * FROM users WHERE id = ${8}`)
  const inside = await service.begin((tx) =>
    tx.findOne(cache, 9, fake.sql`SELECT * FROM users WHERE id = ${9}`)
  )

  // It used to be `undefined` outside a transaction and `null` inside one, although the
  // declared return type said `null | T` on both paths.
  assertStrictEquals(outside, null)
  assertStrictEquals(inside, null)
})

/** The row the helper-set tests write. */
interface Note {
  id: number
  name: string
}

/**
 * A `RowCache` that writes its calls into `log`, the same list the fake client writes
 * `BEGIN` and `COMMIT` into, so a test can read whether a cache write came before or
 * after the commit.
 */
function createLoggingCache(log: string[]): RowCache<Note> {
  return {
    wrap: (key, compute) => {
      log.push(`cache wrap:${key}`)
      return compute()
    },
    set: (key) => {
      log.push(`cache set:${key}`)
      return Promise.resolve()
    },
    delete: (key) => {
      log.push(`cache delete:${key}`)
      return Promise.resolve()
    },
  }
}

/**
 * The client, with every call made on it written into `log`.
 *
 * The fake sends a statement to `inner` whenever a transaction is open, whichever handle
 * it came through, so `inner` cannot tell a helper that ran on the transaction from one
 * that ran on the root client. This can: the transaction handle is a different function,
 * so a call through it never reaches this `Proxy`.
 */
function watchClientCalls(sql: Sql, log: string[]): Sql {
  return new Proxy(sql, {
    apply(target, thisArg, parameters) {
      log.push("statement on the client")
      return Reflect.apply(target, thisArg, parameters)
    },
  })
}

/** The helper set a notes service exposes, with the method some forms add to it. */
interface NotesService extends DbServiceBase {
  notes: RowMethods<Note, { name: string }, { name: string }> & {
    byName?: (name: string) => Promise<string>
  }
}

/** The method the extending forms add. It touches nothing, so only its presence is tested. */
const byName = (name: string): Promise<string> => Promise.resolve(`byName:${name}`)

/** The ways a service keeps its helper set that do not add a method. */
const PLAIN_FORMS: Array<[string, (sql: Sql, cache: RowCache<Note>) => NotesService]> = [
  ["a class field", (sql, cache) => {
    class FieldService extends DbServiceBase {
      notes = this.buildMethods<Note, { name: string }, { name: string }>("notes", cache)
    }
    return new FieldService({ sql })
  }],
  ["a getter", (sql, cache) => {
    class GetterService extends DbServiceBase {
      get notes(): RowMethods<Note, { name: string }, { name: string }> {
        return this.buildMethods<Note, { name: string }, { name: string }>("notes", cache)
      }
    }
    return new GetterService({ sql })
  }],
]

/** The ways a service keeps its helper set that add `byName` to it. */
const EXTENDING_FORMS: Array<[string, (sql: Sql, cache: RowCache<Note>) => NotesService]> = [
  // pursekin's shape: every table there is written this way.
  ["a spread class field", (sql, cache) => {
    class SpreadService extends DbServiceBase {
      notes = {
        ...this.buildMethods<Note, { name: string }, { name: string }>("notes", cache),
        byName,
      }
    }
    return new SpreadService({ sql })
  }],
  ["an Object.assign class field", (sql, cache) => {
    class AssignService extends DbServiceBase {
      notes = Object.assign(
        this.buildMethods<Note, { name: string }, { name: string }>("notes", cache),
        { byName },
      )
    }
    return new AssignService({ sql })
  }],
  ["a class field built by an overriding buildMethods", (sql, cache) => {
    class OverrideService extends DbServiceBase {
      override buildMethods<
        M extends postgres.Row,
        C extends Partial<unknown>,
        U extends Partial<unknown>,
      >(table: string, rowCache: RowCache<M>): RowMethods<M, C, U> {
        return Object.assign(super.buildMethods<M, C, U>(table, rowCache), { byName })
      }
      notes = this.buildMethods<Note, { name: string }, { name: string }>("notes", cache)
    }
    return new OverrideService({ sql }) as unknown as NotesService
  }],
]

/** Every form a service keeps its helper set in. */
const HELPER_FORMS = [...PLAIN_FORMS, ...EXTENDING_FORMS]

for (const [form, build] of EXTENDING_FORMS) {
  Deno.test(`the method added in ${form} is still there inside begin`, async () => {
    const fake = createFakeSql({ answers: structuredClone(NOTE_ANSWERS) })
    const service = build(
      watchClientCalls(fake.sql, fake.topLevel),
      createLoggingCache(fake.topLevel),
    )

    const answer = await service.begin((tx) => tx.notes.byName!("ada"))

    assertStrictEquals(answer, "byName:ada")
  })
}

/** Answers for createOne, updateOne, deleteOne and findOne, in that order. */
const NOTE_ANSWERS = [
  [{ id: 1, name: "created" }],
  [{ id: 1, name: "updated" }],
  [{ id: 1, name: "updated" }],
  [{ id: 1, name: "updated" }],
]

for (const [form, build] of HELPER_FORMS) {
  Deno.test(`helpers kept in ${form} run on the transaction and leave nothing on rollback`, async () => {
    const fake = createFakeSql({ answers: structuredClone(NOTE_ANSWERS) })
    const service = build(
      watchClientCalls(fake.sql, fake.topLevel),
      createLoggingCache(fake.topLevel),
    )

    let message = ""
    try {
      await service.begin(async (tx) => {
        await tx.notes.createOne({ data: { name: "created" } })
        await tx.notes.updateOne({ id: 1, data: { name: "updated" } })
        await tx.notes.deleteOne({ id: 1 })
        await tx.notes.findOne({ id: 1 })
        throw new Error("the transaction fails")
      })
    } catch (error) {
      message = (error as Error).message
    }

    assertStrictEquals(message, "the transaction fails")
    // No statement on the client and no cache call: all four went through the
    // transaction, and the rollback discarded the writes they queued.
    assertEquals(fake.topLevel, ["BEGIN", "ROLLBACK"])
    assertEquals(fake.inner.length, 4)
  })

  Deno.test(`helpers kept in ${form} write the cache only after the commit`, async () => {
    const fake = createFakeSql({ answers: structuredClone(NOTE_ANSWERS) })
    const service = build(
      watchClientCalls(fake.sql, fake.topLevel),
      createLoggingCache(fake.topLevel),
    )

    await service.begin(async (tx) => {
      await tx.notes.createOne({ data: { name: "created" } })
      await tx.notes.updateOne({ id: 1, data: { name: "updated" } })
      await tx.notes.deleteOne({ id: 1 })
      await tx.notes.findOne({ id: 1 })
    })

    assertEquals(fake.topLevel, [
      "BEGIN",
      "COMMIT",
      "cache set:1",
      "cache set:1",
      "cache delete:1",
    ])
  })

  Deno.test(`helpers kept in ${form} follow a savepoint and leave nothing when it fails`, async () => {
    const fake = createFakeSql({ answers: [[{ id: 2, name: "kept" }], [{ id: 3, name: "lost" }]] })
    const service = build(
      watchClientCalls(fake.sql, fake.topLevel),
      createLoggingCache(fake.topLevel),
    )

    await service.begin(async (tx) => {
      await tx.notes.createOne({ data: { name: "kept" } })
      try {
        await tx.begin(async (innerTx) => {
          await innerTx.notes.createOne({ data: { name: "lost" } })
          throw new Error("the savepoint fails")
        })
      } catch {
        // The outer transaction carries on and commits.
      }
    })

    assertEquals(fake.topLevel, ["BEGIN", "COMMIT", "cache set:2"])
  })
}

Deno.test("helpers another service built stay on that service inside begin", async () => {
  const fake = createFakeSql()
  const otherFake = createFakeSql({ answers: [[{ id: 5, name: "elsewhere" }]] })
  const other = new DbServiceBase({ sql: otherFake.sql })
  const cache = createLoggingCache(otherFake.topLevel)
  class BorrowingService extends DbServiceBase {
    notes = other.buildMethods<Note, { name: string }, { name: string }>("notes", cache)
  }
  const service = new BorrowingService({ sql: fake.sql })

  await service.begin(async (tx) => {
    await tx.notes.createOne({ data: { name: "elsewhere" } })
  })

  // The set closes over `other`, whose client is not the one `begin` opened, so it is
  // not rebuilt on the clone: rebuilding it would move a write onto another database.
  assertEquals(otherFake.topLevel, [`INSERT INTO "notes" "name" = $1 RETURNING *`, "cache set:5"])
  assertEquals(fake.inner, [])
})

Deno.test(
  "sibling savepoints on the same clone run sequentially and isolate failures",
  async () => {
    const fake = createFakeSql({
      answers: [[{ id: 1, name: "a" }], [{ id: 2, name: "b" }]],
    })
    const service = new DbServiceBase({ sql: fake.sql })
    const cache = createLoggingCache(fake.topLevel)
    const events: string[] = []
    let releaseA!: () => void
    let aStartResolve: () => void = () => {}
    const aStarted = new Promise<void>((resolve) => {
      aStartResolve = resolve
    })
    const aGate = new Promise<void>((resolve) => {
      releaseA = resolve
    })

    await service.begin(async (tx) => {
      const first = tx.begin(async (spA) => {
        events.push("a:start")
        aStartResolve()
        await aGate
        await spA.buildMethods<Note, { name: string }, { name: string }>("notes", cache)
          .createOne({ data: { name: "a" } })
        events.push("a:fail")
        throw new Error("savepoint A failed")
      })
      const second = tx.begin(async (spB) => {
        events.push("b:start")
        await spB.buildMethods<Note, { name: string }, { name: string }>("notes", cache)
          .createOne({ data: { name: "b" } })
        events.push("b:end")
        return "b-ok"
      })
      await aStarted
      // Give B a microtask turn to attempt to start while A is still open.
      await Promise.resolve()
      releaseA()

      const [outcomeA, outcomeB] = await Promise.allSettled([first, second])
      assertEquals(outcomeA.status, "rejected")
      assertEquals(outcomeB, { status: "fulfilled", value: "b-ok" })
    })

    assertEquals(events, ["a:start", "a:fail", "b:start", "b:end"])
    assertEquals(fake.topLevel, ["BEGIN", "COMMIT", "cache set:2"])
  },
)

Deno.test("a nested savepoint inside a sibling savepoint does not deadlock", async () => {
  const fake = createFakeSql()
  const service = new TestService({ sql: fake.sql })

  const result = await service.begin(async (tx) => {
    return await tx.begin(async (sp1) => {
      return await sp1.begin(async (sp1a) => {
        await sp1a.select(1)
        return "nested-ok"
      })
    })
  })

  assertStrictEquals(result, "nested-ok")
  assertEquals(fake.inner, [
    "SAVEPOINT",
    "SAVEPOINT",
    "SELECT $1",
    "RELEASE SAVEPOINT",
    "RELEASE SAVEPOINT",
  ])
})
