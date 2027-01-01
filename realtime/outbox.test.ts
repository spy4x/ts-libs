import { expect } from "@std/expect"
import { describe, it } from "@std/testing/bdd"
import { isUuid } from "@spy4x/platform/universal/uuid"
import { ConnectionLostError } from "./client-transport.ts"
import { classifyByCode } from "./collections.ts"
import { RealtimeRequestError } from "./errors.ts"
import {
  createMemoryOutboxStore,
  createOutbox,
  createPromiseLock,
  createWebLock,
  type LockManagerLike,
  type Outbox,
  type OutboxChannel,
  type OutboxCommand,
  type OutboxEntry,
  type OutboxLock,
  type OutboxStore,
  type SendFailure,
} from "./outbox.ts"
import { describeOutboxStoreContract } from "./outbox-store-contract.test.ts"
import { flushOutbox } from "./sync-runner.ts"
import { channelPair, drainMicrotasks } from "./testing.ts"

interface Text {
  title: string
  body: string
}

interface Item {
  body?: string
  id: string
  version: number
  title: string
}

type Store = OutboxStore<Text, Item>

function item(id: string, version = 1, title = id): Item {
  return { id, version, title }
}

function text(title: string, body = ""): Text {
  return { title, body }
}

function refused(code: string) {
  return new RealtimeRequestError("conflict", "refused", { code })
}

const CODES: Record<string, SendFailure> = {
  VERSION_CONFLICT: { kind: "version" },
  NOTE_NOT_FOUND: { kind: "not-found" },
  ID_ALREADY_EXISTS: { kind: "already-exists" },
}

/** One refusal code for each way the server refuses: stale, gone, and refused for good. */
const REFUSALS = ["VERSION_CONFLICT", "NOTE_NOT_FOUND", "ROLE_INSUFFICIENT"]

function classify(error: unknown): SendFailure {
  if (!(error instanceof RealtimeRequestError)) return { kind: "unreachable" }
  if (error.code === "internal") return { kind: "unreachable", serverError: true }
  const code = (error.details as { code?: string } | undefined)?.code
  return CODES[code ?? ""] ?? { kind: "rejected", message: error.message }
}

interface Sent {
  command: OutboxCommand<Text>
  key: string
}

/** A cache of server state that records what the outbox told it. */
function fakeCache() {
  const items = new Map<string, Item>()
  const removed: { id: string; payload: Text }[] = []
  return {
    items,
    removed,
    port: {
      put: (server: Item) => {
        items.set(server.id, server)
        return Promise.resolve()
      },
      remove: (id: string, payload: Text) => {
        removed.push({ id, payload })
        items.delete(id)
        return Promise.resolve()
      },
    },
  }
}

/** An outbox over a memory store whose server is a function the test replaces. */
function harness(ready?: () => Promise<boolean>, compare = false) {
  const store: Store = createMemoryOutboxStore()
  const cache = fakeCache()
  const sent: Sent[] = []
  const state = {
    /** Throws to simulate the server; returns the answer otherwise. */
    server: (_sent: Sent): Item | undefined => item("n", 2),
    current: null as Item | null,
    /** The server's copy cannot be read: `fetchServer` loses the connection. */
    fetchFails: false,
    online: true,
    /** Runs when a send starts, before the server answers. */
    onSend: undefined as undefined | (() => Promise<void>),
  }
  let keys = 0
  const outbox = createOutbox<Text, Item>({
    store,
    lock: createPromiseLock(),
    canSend: () => state.online,
    ready,
    matchesUpdate: compare
      ? (payload: Text, server: Item) =>
        payload.title === server.title && payload.body === server.body
      : undefined,
    newKey: () => `key-${++keys}`,
    now: () => "2026-10-03T00:00:00.000Z",
    cache: cache.port,
    classify,
    async send(command, key) {
      const call = { command, key }
      sent.push(call)
      await state.onSend?.()
      return state.server(call)
    },
    fetchServer: () =>
      state.fetchFails
        ? Promise.reject(new ConnectionLostError("lost before the read"))
        : Promise.resolve(state.current),
  })
  const offline = () => {
    state.online = false
    state.server = () => {
      throw new ConnectionLostError("the socket is not open")
    }
  }
  return { store, cache, outbox, sent, state, offline }
}

describe("a merged edit after a lost reply", () => {
  const update = { kind: "update", entityId: "n", version: 1, payload: text("first") } as const
  const latest = { ...update, payload: text("latest") }
  const saved = { ...item("n", 2, "first"), body: "" }

  /** Lose the first reply and refuse subsequent writes based on version one. */
  async function prepare(scenario = "") {
    const test = harness(undefined, scenario !== "no comparison")
    const { outbox, sent, state, offline } = test
    offline()
    state.online = scenario !== "offline"
    const unsubscribe = outbox.subscribe((entries) => {
      if (scenario === "cancelled" && entries[0]?.attempted) state.online = false
    })
    await outbox.submit(scenario === "create" ? { ...update, kind: "create" } : update)
    unsubscribe()
    if (scenario === "truncated") {
      await outbox.submit(update)
      state.online = false
      for (let i = 0; i < 19; i++) await outbox.submit(update)
    }
    state.current = { ...saved }
    if (scenario === "another field") state.current.body = "different"
    if (scenario === "extra version") state.current.version++
    if (scenario === "gone") state.current = null
    state.fetchFails = scenario === "read failure"
    state.online = true
    sent.length = 0
    state.server = ({ command }) => {
      if (command.baseVersion === 1 || scenario === "second refusal") {
        throw refused("VERSION_CONFLICT")
      }
      return item("n", command.baseVersion + 1, command.payload.title)
    }
    return test
  }

  const scenarios = [
    "another field",
    "extra version",
    "no comparison",
    "offline",
    "cancelled",
    "truncated",
    "delete",
    "create",
    "gone",
    "read failure",
    "second refusal",
  ]
  for (const scenario of scenarios) {
    it(`keeps the latest write queued for review or reconnect on ${scenario}`, async () => {
      const { outbox, sent, state, store } = await prepare(scenario)
      const change = scenario === "delete" ? { ...latest, kind: "delete" as const } : latest
      const result = await outbox.submit(change)
      const versions = sent.map(({ command }) => command.baseVersion)
      expect(versions).toEqual(scenario === "second refusal" ? [1, 2] : [1])
      expect(result.kind).toBe(state.fetchFails ? "queued" : "conflict")
      const [entry] = await store.readOutbox()
      expect(entry.payload).toEqual(latest.payload)
      if (scenario === "second refusal") expect(entry.before).toBeUndefined()
      if (scenario === "gone") expect(entry.conflict?.reason).toBe("gone")
    })
  }

  it("settles the submit with the retried update", async () => {
    const { outbox, sent, store } = await prepare()
    const result = await outbox.submit(latest)
    expect(sent.map(({ command }) => command.baseVersion)).toEqual([1, 2])
    expect(result).toEqual({ kind: "sent", server: item("n", 3, "latest") })
    expect(await store.readOutbox()).toEqual([])
  })

  it("advances a late edit waiting for the retry", async () => {
    const { outbox, sent, state, store } = await prepare()
    let late
    state.onSend = () => {
      state.onSend = undefined
      late = outbox.submit({ ...latest, payload: text("later") })
      return Promise.resolve()
    }
    await outbox.submit(latest)
    await late
    expect(sent.map(({ command }) => command.baseVersion)).toEqual([1, 2, 3])
    expect(await store.readOutbox()).toEqual([])
  })
})

describe("outbox while the connection is down", () => {
  it("keeps a create made offline in the queue", async () => {
    const { outbox, offline } = harness()
    offline()
    const outcome = await outbox.submit({
      kind: "create",
      entityId: "n-new",
      payload: text("Written offline"),
    })
    expect(outcome.kind).toBe("queued")
    expect(outbox.entries().map((e) => [e.entityId, e.payload.title])).toEqual([
      ["n-new", "Written offline"],
    ])
  })

  it("gives a write a version 7 UUID as its key when the app passes no newKey", async () => {
    const keys: string[] = []
    const outbox = createOutbox<Text, Item>({
      store: createMemoryOutboxStore(),
      lock: createPromiseLock(),
      canSend: () => true,
      classify,
      send: (_command, key) => {
        keys.push(key)
        return Promise.resolve(item("n-new"))
      },
      fetchServer: () => Promise.resolve(null),
    })
    await outbox.submit({ kind: "create", entityId: "n-new", payload: text("T") })
    expect(keys).toHaveLength(1)
    expect(isUuid(keys[0], 7)).toBe(true)
  })

  it("keeps a queued write across a restart of the layer", async () => {
    const { store, outbox, offline } = harness()
    offline()
    await outbox.submit({ kind: "create", entityId: "n-new", payload: text("T") })
    const again = createOutbox<Text, Item>({
      store,
      lock: createPromiseLock(),
      canSend: () => true,
      classify,
      send: () => Promise.resolve(item("n-new")),
      fetchServer: () => Promise.resolve(null),
    })
    expect((await again.reload()).map((e) => e.entityId)).toEqual(["n-new"])
  })

  it("sends the queue in order with the original keys once the connection is back", async () => {
    const { outbox, sent, state, offline } = harness()
    offline()
    await outbox.submit({ kind: "create", entityId: "a", payload: text("A") })
    await outbox.submit({ kind: "create", entityId: "b", payload: text("B") })
    state.online = true
    state.server = ({ command }) => item(command.entityId)
    await outbox.flush()
    expect(sent.map((s) => [s.command.kind, s.command.entityId, s.key])).toEqual([
      ["create", "a", "key-1"],
      ["create", "b", "key-2"],
    ])
    expect(outbox.entries()).toEqual([])
  })

  it("stops at the first write that cannot reach the server and keeps the rest", async () => {
    const { outbox, sent, state, offline } = harness()
    offline()
    await outbox.submit({ kind: "create", entityId: "a", payload: text("A") })
    await outbox.submit({ kind: "create", entityId: "b", payload: text("B") })
    sent.length = 0
    state.online = true
    await outbox.flush()
    expect(sent.length).toBe(1)
    expect(outbox.entries().length).toBe(2)
  })

  it("tells a subscriber about every change to the queue until it unsubscribes", async () => {
    const { outbox, offline } = harness()
    offline()
    const lengths: number[] = []
    const stop = outbox.subscribe((entries) => lengths.push(entries.length))
    await outbox.submit({ kind: "create", entityId: "a", payload: text("A") })
    stop()
    const seen = lengths.length
    await outbox.submit({ kind: "create", entityId: "b", payload: text("B") })
    expect(seen).toBeGreaterThan(0)
    expect(lengths.length).toBe(seen)
    expect(lengths[lengths.length - 1]).toBe(1)
  })

  it("still tells the second subscriber, and queues the write, when the first throws", async () => {
    const { outbox, offline } = harness()
    offline()
    const lengths: number[] = []
    outbox.subscribe(() => {
      throw new Error("subscriber bug")
    })
    outbox.subscribe((entries) => lengths.push(entries.length))
    const original = console.error
    const logged: unknown[][] = []
    console.error = (...args: unknown[]) => logged.push(args)
    try {
      await outbox.submit({ kind: "create", entityId: "a", payload: text("A") })
    } finally {
      console.error = original
    }

    expect(lengths[lengths.length - 1]).toBe(1)
    expect(outbox.entries().length).toBe(1)
    expect(logged.length).toBeGreaterThan(0)
  })

  it("saves an entry as attempted before the server answers, so a closed page cannot resend it under a new key", async () => {
    const { store, outbox, state } = harness()
    let during: boolean | undefined
    state.onSend = async () => {
      during = (await store.readOutbox())[0]?.attempted
    }
    await outbox.submit({ kind: "create", entityId: "n", payload: text("T") })
    expect(during).toBe(true)
  })
})

describe("outbox as the wrong user", () => {
  it("sends nothing while the page is not signed in as the queue's user", async () => {
    const { outbox, sent, state, offline } = harness()
    offline()
    await outbox.submit({ kind: "create", entityId: "a", payload: text("A") })
    state.online = false
    state.server = () => item("a")
    await outbox.flush()
    expect(sent).toEqual([])
    expect(outbox.entries().map((e) => [e.key, e.attempted])).toEqual([["key-1", false]])
  })

  it("sends the queue once the page is the queue's user again, under the original key", async () => {
    const { outbox, sent, state, offline } = harness()
    offline()
    await outbox.submit({ kind: "create", entityId: "a", payload: text("A") })
    state.online = true
    state.server = () => item("a")
    await outbox.flush()
    expect(sent.map((s) => s.key)).toEqual(["key-1"])
  })

  it("leaves a write unattempted when the user changes during readiness", async () => {
    const { outbox, state, sent } = harness(async () => {
      await Promise.resolve()
      state.online = false
      return true
    })
    const result = await outbox.submit({ kind: "create", entityId: "n", payload: text("N") })
    expect(sent).toEqual([])
    expect(result.kind).toBe("queued")
    expect(outbox.entries()[0].attempted).toBe(false)
  })

  it("resumes once with the same key when the user changes while saving the attempt", async () => {
    const { outbox, state, sent, store } = harness()
    const unsubscribe = outbox.subscribe(([entry]) => {
      if (entry?.attempted) state.online = false
    })
    const result = await outbox.submit({ kind: "create", entityId: "n", payload: text("N") })
    unsubscribe()
    expect(sent).toEqual([])
    expect(result.kind).toBe("queued")
    expect((await store.readOutbox()).map((e) => [e.key, e.status])).toEqual([
      ["key-1", "pending"],
    ])
    state.online = true
    await outbox.flush()
    await outbox.flush()
    expect(sent.map((s) => s.key)).toEqual(["key-1"])
    expect(await store.readOutbox()).toEqual([])
  })

  it("stops in the middle of the queue when the user changes after a send", async () => {
    const { outbox, sent, state, offline } = harness()
    offline()
    await outbox.submit({ kind: "create", entityId: "a", payload: text("A") })
    await outbox.submit({ kind: "create", entityId: "b", payload: text("B") })
    state.online = true
    state.server = ({ command }) => {
      state.online = false
      return item(command.entityId)
    }
    await outbox.flush()
    expect(sent.map((s) => s.command.entityId)).toEqual(["a"])
    expect(outbox.entries().map((e) => e.entityId)).toEqual(["b"])
  })
})

describe("outbox merging edits of one entity", () => {
  it("sends an entity created and edited offline as one create with the last text", async () => {
    const { outbox, sent, state, offline } = harness()
    offline()
    await outbox.submit({ kind: "create", entityId: "n", payload: text("First") })
    await outbox.submit({ kind: "update", entityId: "n", payload: text("Second", "b"), version: 0 })
    state.online = true
    state.server = () => item("n", 1, "Second")
    await outbox.flush()
    expect(sent.map((s) => [s.command.kind, s.command.payload.title])).toEqual([
      ["create", "Second"],
    ])
  })

  it("sends nothing for an entity created and deleted before any send", async () => {
    const { outbox, sent, offline } = harness()
    offline()
    await outbox.submit({ kind: "create", entityId: "n", payload: text("T") })
    const outcome = await outbox.submit({
      kind: "delete",
      entityId: "n",
      payload: text("T"),
      version: 0,
    })
    expect(outcome.kind).toBe("dropped")
    expect(outbox.entries()).toEqual([])
    expect(sent.filter((s) => s.command.kind !== "create").length).toBe(0)
  })

  it("answers dropped to both callers of a create and a delete made without waiting", async () => {
    const { outbox, sent } = harness()
    const created = outbox.submit({ kind: "create", entityId: "n", payload: text("T") })
    const deleted = outbox.submit({ kind: "delete", entityId: "n", payload: text("T"), version: 0 })

    expect(await Promise.all([created, deleted])).toEqual([{ kind: "dropped" }, {
      kind: "dropped",
    }])
    expect(outbox.entries()).toEqual([])
    expect(sent).toEqual([])
  })

  it("sends a second edit as one update on the first edit's base version", async () => {
    const { outbox, sent, state, offline } = harness()
    offline()
    await outbox.submit({ kind: "update", entityId: "n", payload: text("A"), version: 3 })
    await outbox.submit({ kind: "update", entityId: "n", payload: text("B"), version: 3 })
    state.online = true
    state.server = () => item("n", 4, "B")
    await outbox.flush()
    expect(sent.map((s) => [s.command.payload.title, s.command.baseVersion])).toEqual([["B", 3]])
  })

  it("keeps the key of an edit that was never sent", async () => {
    const { outbox, offline } = harness()
    offline()
    await outbox.submit({ kind: "update", entityId: "n", payload: text("A"), version: 3 })
    await outbox.submit({ kind: "update", entityId: "n", payload: text("B"), version: 3 })
    expect(outbox.entries().map((e) => [e.key, e.payload.title])).toEqual([["key-1", "B"]])
  })

  it("uses a new key for an edit made after a send whose outcome is unknown", async () => {
    const { outbox, sent, state } = harness()
    state.server = () => {
      throw new ConnectionLostError("closed after the send")
    }
    await outbox.submit({ kind: "update", entityId: "n", payload: text("A"), version: 3 })
    await outbox.submit({ kind: "update", entityId: "n", payload: text("B"), version: 3 })
    expect(sent.map((s) => s.key)).toEqual(["key-1", "key-2"])
  })

  it("deletes version 1 for an entity created and deleted after a send with unknown outcome", async () => {
    const { outbox, sent, state } = harness()
    state.server = () => {
      throw new ConnectionLostError("closed after the send")
    }
    await outbox.submit({ kind: "create", entityId: "n", payload: text("T") })
    state.server = () => undefined
    const outcome = await outbox.submit({
      kind: "delete",
      entityId: "n",
      payload: text("T"),
      version: 0,
    })
    expect(outcome.kind).toBe("sent")
    expect(sent[sent.length - 1].command).toMatchObject({ kind: "delete", baseVersion: 1 })
  })

  it("sends an edit of a create whose answer was lost as an update on version 1, with no conflict", async () => {
    const { outbox, sent, state } = harness()
    state.server = () => {
      throw new ConnectionLostError("closed after the send")
    }
    await outbox.submit({ kind: "create", entityId: "n", payload: text("Mine") })
    // The create arrived: a second create of the id is refused, an update on version 1 is taken.
    state.server = ({ command }) => {
      if (command.kind === "create") throw refused("ID_ALREADY_EXISTS")
      return item("n", 2, "Edited")
    }
    state.current = item("n", 1, "Mine")
    const outcome = await outbox.submit({
      kind: "update",
      entityId: "n",
      payload: text("Edited"),
      version: 0,
    })

    expect(outcome).toEqual({ kind: "sent", server: item("n", 2, "Edited") })
    expect(sent[1].command).toMatchObject({ kind: "update", baseVersion: 1 })
    expect(sent[1].key).not.toBe(sent[0].key)
    expect(outbox.entries()).toEqual([])
  })

  it("sends an edit as the create when the create it was merged into never arrived", async () => {
    const { outbox, sent, state } = harness()
    state.server = () => {
      throw new ConnectionLostError("lost before the server read it")
    }
    await outbox.submit({ kind: "create", entityId: "n", payload: text("Mine") })
    state.server = ({ command }) => {
      if (command.kind === "update") throw refused("NOTE_NOT_FOUND")
      return item("n", 1, "Edited")
    }
    const outcome = await outbox.submit({
      kind: "update",
      entityId: "n",
      payload: text("Edited"),
      version: 0,
    })

    expect(outcome).toEqual({ kind: "sent", server: item("n", 1, "Edited") })
    expect(sent.map((s) => [s.command.kind, s.command.baseVersion, s.command.payload.title]))
      .toEqual([
        ["create", 0, "Mine"],
        ["update", 1, "Edited"],
        ["create", 0, "Edited"],
      ])
    expect(new Set(sent.map((s) => s.key)).size).toBe(3)
    expect(outbox.entries()).toEqual([])
  })

  it("sends an edit as the create when the lost create was edited more than 20 times offline", async () => {
    const { outbox, sent, state } = harness()
    state.server = () => {
      throw new ConnectionLostError("lost before the server read it")
    }
    await outbox.submit({ kind: "create", entityId: "n", payload: text("Mine") })
    state.online = false
    for (let i = 1; i <= 21; i++) {
      await outbox.submit({ kind: "update", entityId: "n", payload: text(`Edit ${i}`), version: 0 })
    }
    state.online = true
    state.server = ({ command }) => {
      if (command.kind === "update") throw refused("NOTE_NOT_FOUND")
      return item("n", 1, "Edit 21")
    }
    await outbox.flush()

    expect(sent.slice(1).map((s) => [s.command.kind, s.command.payload.title])).toEqual([
      ["update", "Edit 21"],
      ["create", "Edit 21"],
    ])
    expect(outbox.entries()).toEqual([])
  })

  it("still shows a conflict when another edit moved the created entity past version 1", async () => {
    const { outbox, state } = harness()
    state.server = () => {
      throw new ConnectionLostError("closed after the send")
    }
    await outbox.submit({ kind: "create", entityId: "n", payload: text("Mine") })
    state.server = () => {
      throw refused("VERSION_CONFLICT")
    }
    state.current = item("n", 3, "Theirs")
    const outcome = await outbox.submit({
      kind: "update",
      entityId: "n",
      payload: text("Edited"),
      version: 0,
    })

    expect(outcome).toEqual({ kind: "conflict", reason: "version" })
    const [entry] = outbox.entries()
    expect(entry.conflict?.server).toEqual(item("n", 3, "Theirs"))
  })

  it("sends my version as an update, never as the create, after I keep mine over a conflict", async () => {
    const { outbox, sent, state } = harness()
    state.server = () => {
      throw new ConnectionLostError("closed after the send")
    }
    await outbox.submit({ kind: "create", entityId: "n", payload: text("Mine") })
    state.server = () => {
      throw refused("VERSION_CONFLICT")
    }
    state.current = item("n", 3, "Theirs")
    await outbox.submit({ kind: "update", entityId: "n", payload: text("Edited"), version: 0 })
    // The server's copy is gone by the time mine is sent again: that is a conflict to show, not a
    // reason to create the entity again, because the person saw the server's copy and kept theirs.
    state.server = () => {
      throw refused("NOTE_NOT_FOUND")
    }
    state.current = null
    sent.length = 0

    await outbox.keepMine(outbox.entries()[0])

    expect(sent.map((s) => [s.command.kind, s.command.baseVersion])).toEqual([["update", 3]])
    expect(outbox.entries()[0].conflict?.reason).toBe("gone")
  })

  it("gives a delete of an unconfirmed create every payload that create was sent with, oldest first", async () => {
    const { outbox, sent, state } = harness()
    state.server = () => {
      throw new ConnectionLostError("closed after the send")
    }
    await outbox.submit({ kind: "create", entityId: "n", payload: text("First") })
    // Queued while the page cannot send, so this text never leaves the device.
    state.online = false
    await outbox.submit({ kind: "update", entityId: "n", payload: text("Unsent"), version: 0 })
    state.online = true
    // The first create never arrived: the edit sent as an update is not found, so it goes out as
    // a create, and that send is lost too.
    state.server = ({ command }) => {
      if (command.kind === "update") throw refused("NOTE_NOT_FOUND")
      throw new ConnectionLostError("closed after the send")
    }
    await outbox.submit({ kind: "update", entityId: "n", payload: text("Second"), version: 0 })
    state.server = () => undefined
    await outbox.submit({ kind: "delete", entityId: "n", payload: text("Second"), version: 0 })

    expect(sent.map((s) => [s.command.kind, s.command.payload.title])).toEqual([
      ["create", "First"],
      ["update", "Second"],
      ["create", "Second"],
      ["delete", "Second"],
    ])
    expect(sent[3].command.ownCreates).toEqual([text("First"), text("Second")])
    expect(sent[0].command.ownCreates).toBeUndefined()
    expect(outbox.entries()).toEqual([])
  })

  it("gives an edit merged into an unconfirmed create every payload it was sent with", async () => {
    const { outbox, sent, state } = harness()
    state.server = () => {
      throw new ConnectionLostError("closed after the send")
    }
    await outbox.submit({ kind: "create", entityId: "n", payload: text("First") })
    state.server = () => undefined
    await outbox.submit({ kind: "update", entityId: "n", payload: text("Edited"), version: 1 })

    const last = sent[sent.length - 1].command
    expect([last.kind, last.payload.title]).toEqual(["update", "Edited"])
    expect(last.ownCreates).toEqual([text("First")])
  })

  it("names no own create on an edit of an entity the server confirmed", async () => {
    const { outbox, sent, state } = harness()
    state.server = () => {
      throw new ConnectionLostError("closed after the send")
    }
    await outbox.submit({ kind: "update", entityId: "n", payload: text("Edit"), version: 3 })
    state.server = () => undefined
    await outbox.submit({ kind: "update", entityId: "n", payload: text("Again"), version: 3 })

    expect(sent[1].command.kind).toBe("update")
    expect("ownCreates" in sent[1].command).toBe(false)
  })

  it("names no own create on a delete of an entity the server confirmed", async () => {
    const { outbox, sent, state } = harness()
    state.server = () => {
      throw new ConnectionLostError("closed after the send")
    }
    await outbox.submit({ kind: "update", entityId: "n", payload: text("Edit"), version: 3 })
    state.server = () => undefined
    await outbox.submit({ kind: "delete", entityId: "n", payload: text("Edit"), version: 3 })

    expect(sent[1].command.kind).toBe("delete")
    expect("ownCreates" in sent[1].command).toBe(false)
  })

  it("names no own create once the person chose to delete the server's copy", async () => {
    const { outbox, sent, state } = harness()
    state.server = () => {
      throw new ConnectionLostError("closed after the send")
    }
    await outbox.submit({ kind: "create", entityId: "n", payload: text("Mine") })
    state.current = item("n", 7, "Theirs")
    state.server = () => {
      throw refused("VERSION_CONFLICT")
    }
    await outbox.submit({ kind: "delete", entityId: "n", payload: text("Mine"), version: 0 })
    const [conflict] = outbox.entries()
    expect(conflict.status).toBe("conflict")
    expect(sent[1].command.ownCreates).toEqual([text("Mine")])

    state.server = () => undefined
    await outbox.keepMine(conflict)
    expect(sent[2].command).toEqual({
      kind: "delete",
      entityId: "n",
      payload: text("Mine"),
      baseVersion: 7,
    })
  })

  it("does not edit an entity again once it is queued for deletion", async () => {
    const { outbox, offline } = harness()
    offline()
    await outbox.submit({ kind: "delete", entityId: "n", payload: text("T"), version: 2 })
    await outbox.submit({ kind: "update", entityId: "n", payload: text("Later"), version: 2 })
    expect(outbox.entries().map((e) => [e.kind, e.payload.title])).toEqual([["delete", "T"]])
  })
})

describe("outbox when the server answers", () => {
  it("answers a change made online with the server's entity, caches it and leaves nothing queued", async () => {
    const { outbox, state, cache } = harness()
    state.server = () => item("n", 2, "Saved")
    const outcome = await outbox.submit({
      kind: "update",
      entityId: "n",
      payload: text("Saved"),
      version: 1,
    })
    expect(outcome).toEqual({ kind: "sent", server: item("n", 2, "Saved") })
    expect(outbox.entries()).toEqual([])
    expect(cache.items.get("n")).toEqual(item("n", 2, "Saved"))
  })

  it("removes a deleted entity from the cache", async () => {
    const { outbox, state, cache } = harness()
    await cache.port.put(item("n"))
    state.server = () => undefined
    const outcome = await outbox.submit({
      kind: "delete",
      entityId: "n",
      payload: text("n"),
      version: 1,
    })
    expect(outcome).toEqual({ kind: "sent", server: undefined })
    expect(cache.items.has("n")).toBe(false)
    expect(cache.removed).toEqual([{ id: "n", payload: text("n") }])
  })

  for (const code of REFUSALS) {
    it(`hands a ${code} refusal to the person who just made the change and queues nothing`, async () => {
      const { outbox, state } = harness()
      state.server = () => {
        throw refused(code)
      }
      const outcome = await outbox.submit({
        kind: "update",
        entityId: "n",
        payload: text("Mine"),
        version: 1,
      })
      expect(outcome.kind).toBe("failed")
      expect(outbox.entries()).toEqual([])
    })
  }
})

describe("outbox when the server answers internal to one write", () => {
  const internal = () => new RealtimeRequestError("internal", "boom")

  /** A server that answers `internal` to entity "a" while `failA` holds, and succeeds otherwise. */
  function poisoned() {
    const h = harness()
    const control = { failA: true, lost: false }
    h.state.server = (call) => {
      if (control.lost) throw new ConnectionLostError("the socket is not open")
      if (control.failA && call.command.entityId === "a") throw internal()
      return item("n", 2)
    }
    return { ...h, control }
  }

  const sentIds = (sent: Sent[]) => sent.map((s) => s.command.entityId)

  it("keeps the write pending and stops after one and two internal answers", async () => {
    const { outbox, sent } = poisoned()
    await outbox.submit({ kind: "create", entityId: "a", payload: text("A") })
    await outbox.submit({ kind: "create", entityId: "b", payload: text("B") })
    expect(sentIds(sent)).toEqual(["a", "a"])
    expect(outbox.entries().map((e) => e.status)).toEqual(["pending", "pending"])
  })

  it("files a rejected conflict at the third internal answer, then sends on", async () => {
    const { outbox, sent } = poisoned()
    await outbox.submit({ kind: "create", entityId: "a", payload: text("A") })
    await outbox.submit({ kind: "create", entityId: "b", payload: text("B") })
    await outbox.flush()
    expect(sentIds(sent)).toEqual(["a", "a", "a", "b"])
    expect(outbox.entries().map((e) => [e.entityId, e.status, e.conflict?.reason])).toEqual([
      ["a", "conflict", "rejected"],
    ])
    expect(outbox.entries()[0].conflict?.message).toBe("boom")
  })

  it("counts only internal answers: lost connections neither reset nor add", async () => {
    const { outbox, sent, control } = poisoned()
    await outbox.submit({ kind: "create", entityId: "a", payload: text("A") })
    await outbox.submit({ kind: "create", entityId: "b", payload: text("B") })
    control.lost = true
    for (let i = 0; i < 5; i++) await outbox.flush()
    control.lost = false
    await outbox.flush()
    expect(outbox.entries().map((e) => e.status)).toEqual(["conflict"])
    expect(sentIds(sent).at(-1)).toBe("b")
  })

  it("starts counting again for an edit made after an attempted send", async () => {
    const { outbox } = poisoned()
    await outbox.submit({ kind: "update", entityId: "a", payload: text("A"), version: 3 })
    await outbox.flush()
    await outbox.submit({ kind: "update", entityId: "a", payload: text("A2"), version: 3 })
    await outbox.flush()
    expect(outbox.entries().map((e) => e.status)).toEqual(["pending"])
  })

  it("sends the write once the server recovers after two internal answers", async () => {
    const { outbox, control } = poisoned()
    await outbox.submit({ kind: "create", entityId: "a", payload: text("A") })
    await outbox.flush()
    control.failA = false
    await outbox.flush()
    expect(outbox.entries()).toEqual([])
  })
})

describe("outbox after internal errors reading a conflict", () => {
  const internal = new RealtimeRequestError("internal", "read failed")

  /** Queue two unrelated edits while offline, then refuse the first and fail its lookup. */
  async function queued(code = "VERSION_CONFLICT") {
    const h = harness()
    h.offline()
    const entityId = "a"
    const payload = text("A")
    await h.outbox.submit(
      code === "ID_ALREADY_EXISTS"
        ? { kind: "create", entityId, payload }
        : { kind: "update", entityId, payload, version: 1 },
    )
    await h.outbox.submit({ kind: "create", entityId: "b", payload: text("B") })
    const sent: string[] = []
    const state = {
      failure: refused(code),
      read: (): Promise<Item | null> => Promise.reject(internal),
    }
    const outbox = createOutbox<Text, Item>({
      store: h.store,
      lock: createPromiseLock(),
      canSend: () => true,
      classify: classifyByCode({
        version: "VERSION_CONFLICT",
        alreadyExists: "ID_ALREADY_EXISTS",
        notFound: "NOTE_NOT_FOUND",
      }),
      send({ entityId }) {
        sent.push(entityId)
        return entityId === "a" ? Promise.reject(state.failure) : Promise.resolve(item(entityId))
      },
      fetchServer: () => state.read(),
    })
    return { outbox, state, sent, store: h.store }
  }

  for (const code of ["VERSION_CONFLICT", "ID_ALREADY_EXISTS", "NOTE_NOT_FOUND"]) {
    it(`keeps the edit and sends the next after three failed reads for ${code}`, async () => {
      const { outbox, sent } = await queued(code)
      for (let i = 0; i < 2; i++) {
        await outbox.flush()
        expect(outbox.entries().map((e) => e.status)).toEqual(["pending", "pending"])
      }
      expect(sent).toEqual(["a", "a"])
      await outbox.flush()
      expect(sent).toEqual(["a", "a", "a", "b"])
      expect(outbox.entries()).toHaveLength(1)
      expect(outbox.entries()[0]).toMatchObject({
        entityId: "a",
        payload: text("A"),
        status: "conflict",
        conflict: { reason: "rejected", message: "read failed" },
      })
    })
  }

  it("ignores lost connections and rate limits without resetting the read count", async () => {
    const { outbox, state, sent } = await queued()
    await outbox.flush()
    const retryable = [
      new ConnectionLostError("lost"),
      new RealtimeRequestError("rate_limited", "busy"),
    ]
    for (const error of retryable) {
      state.read = () => Promise.reject(error)
      for (let i = 0; i < 3; i++) await outbox.flush()
    }
    state.read = () => Promise.reject(internal)
    await outbox.flush()
    expect(outbox.entries().map((e) => e.status)).toEqual(["pending", "pending"])
    await outbox.flush()
    expect(sent.at(-1)).toBe("b")
  })

  for (const server of [item("a", 2), null]) {
    const reason = server ? "version" : "gone"
    it(`records ${reason} when the third read succeeds`, async () => {
      const { outbox, state, sent } = await queued()
      await outbox.flush()
      await outbox.flush()
      state.read = () => Promise.resolve(server)
      await outbox.flush()
      expect(outbox.entries()[0].conflict).toMatchObject({ reason, server })
      expect(sent.at(-1)).toBe("b")
    })
  }

  it("counts send and read failures independently", async () => {
    const { outbox, state, sent } = await queued()
    await outbox.flush()
    state.failure = internal
    await outbox.flush()
    await outbox.flush()
    state.failure = refused("VERSION_CONFLICT")
    await outbox.flush()
    expect(outbox.entries().map((e) => e.status)).toEqual(["pending", "pending"])
    await outbox.flush()
    expect(sent.at(-1)).toBe("b")
  })

  it("gives an edit replaced between flushes three failed reads of its own", async () => {
    const { outbox, store } = await queued()
    await outbox.flush()
    const [entry] = await store.readOutbox()
    const replacement = { entityId: "a", key: "new", payload: text("new") }
    await store.putEntry({ ...entry, ...replacement })
    for (let i = 0; i < 2; i++) {
      await outbox.flush()
      expect(outbox.entries()[0]).toMatchObject({ ...replacement, status: "pending" })
    }
    await outbox.flush()
    expect(outbox.entries()[0]).toMatchObject({
      ...replacement,
      status: "conflict",
      conflict: { reason: "rejected", message: "read failed" },
    })
  })

  it("preserves an edit replaced during a read and starts its count at zero", async () => {
    const { outbox, state, store } = await queued()
    await outbox.flush()
    await outbox.flush()
    state.read = async () => {
      const [entry] = await store.readOutbox()
      await store.putEntry({ ...entry, key: "new", payload: text("new") })
      throw internal
    }
    await outbox.flush()
    expect((await store.readOutbox())[0]).toMatchObject({
      key: "new",
      payload: text("new"),
      status: "pending",
    })
    state.read = () => Promise.reject(internal)
    await outbox.flush()
    await outbox.flush()
    expect(outbox.entries()[0].status).toBe("pending")
    await outbox.flush()
    expect(outbox.entries()[0].conflict?.reason).toBe("rejected")
  })
})

describe("outbox when a change made online joins a write queued offline", () => {
  /**
   * An edit queued offline, the server copy changed meanwhile, and a second edit of the same
   * entity made once the connection is back, before the queue was sent: the two merge into one
   * entry, which the server refuses with `code`.
   */
  async function editAfterReconnect(code: string, current: Item | null) {
    const h = harness()
    h.offline()
    await h.outbox.submit({ kind: "update", entityId: "n", payload: text("Offline"), version: 1 })
    h.state.server = () => {
      throw refused(code)
    }
    h.state.current = current
    h.state.online = true
    const outcome = await h.outbox.submit({
      kind: "update",
      entityId: "n",
      payload: text("Online"),
      version: 1,
    })
    return { ...h, outcome }
  }

  const cases = [
    { code: "VERSION_CONFLICT", current: item("n", 2, "Theirs"), reason: "version" },
    { code: "NOTE_NOT_FOUND", current: null, reason: "gone" },
    { code: "ROLE_INSUFFICIENT", current: null, reason: "rejected" },
  ] as const
  for (const { code, current, reason } of cases) {
    it(`keeps the offline edit as a ${reason} conflict and answers conflict, not failed`, async () => {
      const { outbox, outcome } = await editAfterReconnect(code, current)
      expect(outcome).toEqual({ kind: "conflict", reason })
      const [entry] = outbox.entries()
      expect(outbox.entries()).toHaveLength(1)
      expect(entry.status).toBe("conflict")
      expect(entry.conflict?.reason).toBe(reason)
      expect(entry.payload.title).toBe("Online")
      expect(entry.before?.payload.title).toBe("Offline")
    })
  }

  it("sends the merged edit on top of the server's version when I keep mine", async () => {
    const { outbox, sent, state } = await editAfterReconnect(
      "VERSION_CONFLICT",
      item("n", 2, "Theirs"),
    )
    state.server = () => item("n", 3, "Online")
    sent.length = 0
    await outbox.keepMine(outbox.entries()[0])
    expect(sent.map((s) => [s.command.kind, s.command.payload.title, s.command.baseVersion]))
      .toEqual([["update", "Online", 2]])
    expect(outbox.entries()).toEqual([])
  })

  it("drops the merged edit and shows the server's entity when I use theirs", async () => {
    const { outbox, cache } = await editAfterReconnect("VERSION_CONFLICT", item("n", 2, "Theirs"))
    await outbox.useTheirs(outbox.entries()[0])
    expect(outbox.entries()).toEqual([])
    expect(cache.items.get("n")?.title).toBe("Theirs")
  })

  it("keeps the offline edit queued when the server refuses and its copy cannot be read", async () => {
    const h = harness()
    h.offline()
    await h.outbox.submit({ kind: "update", entityId: "n", payload: text("Offline"), version: 1 })
    h.state.server = () => {
      throw refused("VERSION_CONFLICT")
    }
    h.state.fetchFails = true
    h.state.online = true
    const outcome = await h.outbox.submit({
      kind: "update",
      entityId: "n",
      payload: text("Online"),
      version: 1,
    })
    expect(outcome).toEqual({ kind: "queued" })
    expect(h.outbox.entries().map((e) => [e.status, e.payload.title, e.before?.payload.title]))
      .toEqual([["pending", "Online", "Offline"]])
  })

  it("keeps a delete queued offline as a conflict when an edit made online after it is refused", async () => {
    const h = harness()
    h.offline()
    await h.outbox.submit({ kind: "delete", entityId: "n", payload: text("Offline"), version: 1 })
    h.state.server = () => {
      throw refused("VERSION_CONFLICT")
    }
    h.state.current = item("n", 2, "Theirs")
    h.state.online = true
    const outcome = await h.outbox.submit({
      kind: "update",
      entityId: "n",
      payload: text("Online"),
      version: 1,
    })
    expect(outcome).toEqual({ kind: "conflict", reason: "version" })
    expect(h.outbox.entries().map((e) => [e.kind, e.status])).toEqual([["delete", "conflict"]])
  })

  it("keeps an edit another tab merged into my write before its send as a conflict", async () => {
    const store: Store = createMemoryOutboxStore()
    const ports = {
      store,
      classify,
      send: () => Promise.reject(refused("VERSION_CONFLICT")),
      fetchServer: () => Promise.resolve(item("n", 2, "Theirs")),
    }
    const otherTab = createOutbox<Text, Item>({
      ...ports,
      lock: createPromiseLock(),
      canSend: () => false,
    })
    // The third step of this tab's submit is the send: the other tab edits just before it.
    const steps = createPromiseLock()
    let step = 0
    const lock: OutboxLock = (work) =>
      steps(async () => {
        if (++step === 3) {
          await otherTab.submit({
            kind: "update",
            entityId: "n",
            payload: text("Other tab"),
            version: 1,
          })
        }
        return await work()
      })
    const thisTab = createOutbox<Text, Item>({ ...ports, lock, canSend: () => true })
    const outcome = await thisTab.submit({
      kind: "update",
      entityId: "n",
      payload: text("Mine"),
      version: 1,
    })
    expect(outcome).toEqual({ kind: "conflict", reason: "version" })
    const [entry] = await store.readOutbox()
    expect([entry.status, entry.payload.title]).toEqual(["conflict", "Other tab"])
  })
})

describe("outbox conflicts found after a reconnect", () => {
  async function staleUpdate() {
    const h = harness()
    h.offline()
    await h.outbox.submit({
      kind: "update",
      entityId: "n",
      payload: text("Mine", "my body"),
      version: 1,
    })
    h.state.server = () => {
      throw refused("VERSION_CONFLICT")
    }
    h.state.current = item("n", 2, "Theirs")
    h.state.online = true
    await h.outbox.flush()
    return h
  }

  it("keeps an edit the server refused as a visible conflict with both versions", async () => {
    const { outbox } = await staleUpdate()
    const [entry] = outbox.entries()
    expect(entry.status).toBe("conflict")
    expect(entry.conflict?.reason).toBe("version")
    expect(entry.conflict?.server?.title).toBe("Theirs")
    expect(entry.payload.title).toBe("Mine")
  })

  it("sends an edit made while a conflict waits, instead of keeping it behind the conflict", async () => {
    const { outbox, sent, state } = await staleUpdate()
    state.server = () => item("n", 3, "Again")
    sent.length = 0

    const outcome = await outbox.submit({
      kind: "update",
      entityId: "n",
      payload: text("Again"),
      version: 2,
    })

    expect(outcome).toEqual({ kind: "sent", server: item("n", 3, "Again") })
    expect(sent.map((s) => s.command.payload.title)).toEqual(["Again"])
    expect(outbox.entries()).toEqual([])
  })

  it("does not overwrite another creator's entity with an edit made during an already-exists conflict", async () => {
    const { outbox, sent, state, offline } = harness()
    offline()
    await outbox.submit({ kind: "create", entityId: "n", payload: text("Mine") })
    let serverCopy: Item = item("n", 1, "Theirs")
    state.current = serverCopy
    state.online = true
    state.server = ({ command }) => {
      if (command.kind === "create") throw refused("ID_ALREADY_EXISTS")
      if (command.baseVersion !== serverCopy.version) throw refused("VERSION_CONFLICT")
      serverCopy = { id: "n", version: serverCopy.version + 1, title: command.payload.title }
      state.current = serverCopy
      return serverCopy
    }
    await outbox.flush()
    expect(outbox.entries()[0]).toMatchObject({
      status: "conflict",
      conflict: { reason: "version" },
    })
    sent.length = 0

    await outbox.submit({
      kind: "update",
      entityId: "n",
      payload: text("Mine, edited"),
      version: 0,
    })

    expect(serverCopy.title).toBe("Theirs")
    expect(sent.map((s) => [s.command.kind, s.command.baseVersion])).toEqual([["create", 0]])
    expect(outbox.entries()[0]).toMatchObject({
      kind: "create",
      status: "conflict",
      payload: text("Mine, edited"),
    })
  })

  it("drops a create refused as already-exists when the entity is deleted, keeping the other creator's entity", async () => {
    const { store, cache, outbox, sent, state, offline } = harness()
    offline()
    await outbox.submit({ kind: "create", entityId: "n", payload: text("Mine") })
    let serverCopy: Item | null = item("n", 1, "Theirs")
    state.current = serverCopy
    state.online = true
    state.server = ({ command }) => {
      if (command.kind === "create") throw refused("ID_ALREADY_EXISTS")
      if (command.kind === "delete") serverCopy = null
      return serverCopy ?? undefined
    }
    await outbox.flush()
    expect(outbox.entries()[0]).toMatchObject({ kind: "create", status: "conflict" })
    sent.length = 0

    const outcome = await outbox.submit({
      kind: "delete",
      entityId: "n",
      payload: text("Mine"),
      version: 1,
    })

    expect(outcome).toEqual({ kind: "dropped" })
    expect(sent).toEqual([])
    expect(serverCopy).toEqual(item("n", 1, "Theirs"))
    expect(cache.items.get("n")).toEqual(item("n", 1, "Theirs"))
    expect(outbox.entries()).toEqual([])
    const again = createOutbox<Text, Item>({
      store,
      lock: createPromiseLock(),
      canSend: () => true,
      classify,
      send: () => Promise.reject(new Error("nothing may be sent")),
      fetchServer: () => Promise.resolve(null),
    })
    expect(await again.reload()).toEqual([])
  })

  it("does not send a conflicted write again on its own", async () => {
    const { outbox, sent } = await staleUpdate()
    sent.length = 0
    await outbox.flush()
    expect(sent).toEqual([])
  })

  it("sends my version on top of the server's when I keep mine", async () => {
    const { outbox, sent, state } = await staleUpdate()
    state.server = () => item("n", 3, "Mine")
    sent.length = 0
    await outbox.keepMine(outbox.entries()[0])
    expect(sent.map((s) => [s.command.kind, s.command.payload.title, s.command.baseVersion]))
      .toEqual([["update", "Mine", 2]])
    expect(outbox.entries()).toEqual([])
  })

  it("shows the server's entity and drops mine when I use theirs", async () => {
    const { outbox, cache } = await staleUpdate()
    await outbox.useTheirs(outbox.entries()[0])
    expect(outbox.entries()).toEqual([])
    expect([...cache.items.values()].map((i) => i.title)).toEqual(["Theirs"])
  })

  it("drops a create refused as gone when the entity is deleted, sending nothing", async () => {
    const h = harness()
    await h.cache.port.put(item("n", 1, "Mine"))
    h.offline()
    await h.outbox.submit({ kind: "create", entityId: "n", payload: text("Mine") })
    h.state.server = ({ command }) => {
      if (command.kind === "create") throw refused("NOTE_NOT_FOUND")
      throw new Error(`nothing but the create may be sent, got ${command.kind}`)
    }
    h.state.current = null
    h.state.online = true
    await h.outbox.flush()
    expect(h.outbox.entries()[0]).toMatchObject({ kind: "create", status: "conflict" })
    expect(h.outbox.entries()[0].conflict?.reason).toBe("gone")
    h.sent.length = 0

    const outcome = await h.outbox.submit({
      kind: "delete",
      entityId: "n",
      payload: text("Mine"),
      version: 1,
    })

    expect(outcome).toEqual({ kind: "dropped" })
    expect(h.sent).toEqual([])
    expect(h.outbox.entries()).toEqual([])
    expect(h.cache.items.has("n")).toBe(false)
  })

  it("keeps an edit of an entity deleted on the server as a conflict with no server entity", async () => {
    const h = harness()
    h.offline()
    await h.outbox.submit({ kind: "update", entityId: "n", payload: text("Mine"), version: 1 })
    h.state.server = () => {
      throw refused("NOTE_NOT_FOUND")
    }
    h.state.current = null
    h.state.online = true
    await h.outbox.flush()
    expect(h.outbox.entries()[0].conflict?.reason).toBe("gone")
    expect(h.outbox.entries()[0].conflict?.server).toBe(null)
  })

  it("removes the cached entity when I use theirs after it was deleted on the server", async () => {
    const h = harness()
    await h.cache.port.put(item("n"))
    h.offline()
    await h.outbox.submit({ kind: "update", entityId: "n", payload: text("Mine"), version: 1 })
    h.state.server = () => {
      throw refused("NOTE_NOT_FOUND")
    }
    h.state.online = true
    await h.outbox.flush()
    await h.outbox.useTheirs(h.outbox.entries()[0])
    expect(h.cache.items.has("n")).toBe(false)
    expect(h.cache.removed).toEqual([{ id: "n", payload: text("Mine") }])
    expect(h.outbox.entries()).toEqual([])
  })

  it("treats a delete of an entity already gone as done", async () => {
    const h = harness()
    h.offline()
    await h.outbox.submit({ kind: "delete", entityId: "n", payload: text("T"), version: 1 })
    h.state.server = () => {
      throw refused("NOTE_NOT_FOUND")
    }
    h.state.online = true
    await h.outbox.flush()
    expect(h.cache.removed).toEqual([{ id: "n", payload: text("T") }])
    expect(h.outbox.entries()).toEqual([])
  })

  it("treats a create onto a taken id as a version conflict", async () => {
    const h = harness()
    h.offline()
    await h.outbox.submit({ kind: "create", entityId: "n", payload: text("Mine") })
    h.state.server = () => {
      throw refused("ID_ALREADY_EXISTS")
    }
    h.state.current = item("n", 1, "Theirs")
    h.state.online = true
    await h.outbox.flush()
    expect(h.outbox.entries()[0].conflict?.reason).toBe("version")
  })

  it("keeps the queue when the server cannot be asked about a conflict", async () => {
    const h = harness()
    h.offline()
    await h.outbox.submit({ kind: "update", entityId: "n", payload: text("Mine"), version: 1 })
    h.state.server = () => {
      throw refused("VERSION_CONFLICT")
    }
    h.state.online = true
    const outbox = createOutbox<Text, Item>({
      store: h.store,
      lock: createPromiseLock(),
      canSend: () => true,
      classify,
      send: () => Promise.reject(refused("VERSION_CONFLICT")),
      fetchServer: () => Promise.reject(new ConnectionLostError("down")),
    })
    await outbox.flush()
    expect((await h.store.readOutbox()).map((e) => e.status)).toEqual(["pending"])
  })

  it("stops the flush at a stale write whose server copy is unreachable", async () => {
    const h = harness()
    h.offline()
    await h.outbox.submit({ kind: "update", entityId: "x", payload: text("X"), version: 1 })
    await h.outbox.submit({ kind: "create", entityId: "y", payload: text("Y") })
    h.state.online = true
    h.state.server = ({ command }) => {
      if (command.entityId === "x") throw refused("VERSION_CONFLICT")
      return item(command.entityId)
    }
    h.state.fetchFails = true
    await h.outbox.flush()
    expect(h.sent.map((s) => s.command.entityId)).toEqual(["x"])
    expect((await h.store.readOutbox()).map((e) => [e.entityId, e.status])).toEqual([
      ["x", "pending"],
      ["y", "pending"],
    ])
  })

  it("files a stale write whose server copy is refused as a conflict and sends the next", async () => {
    const h = harness()
    h.offline()
    await h.outbox.submit({ kind: "update", entityId: "x", payload: text("X"), version: 1 })
    await h.outbox.submit({ kind: "create", entityId: "y", payload: text("Y") })
    const outbox = createOutbox<Text, Item>({
      store: h.store,
      lock: createPromiseLock(),
      canSend: () => true,
      classify,
      send: (command) =>
        command.entityId === "x"
          ? Promise.reject(refused("VERSION_CONFLICT"))
          : Promise.resolve(item(command.entityId)),
      fetchServer: () =>
        Promise.reject(new RealtimeRequestError("forbidden", "no read", { code: "NO_READ" })),
    })
    await outbox.flush()
    const queue = await h.store.readOutbox()
    expect(queue.map((e) => [e.entityId, e.status])).toEqual([["x", "conflict"]])
    expect(queue[0].conflict).toMatchObject({ reason: "rejected", message: "no read" })
  })

  it("files a stale write whose server copy is refused as not found as gone", async () => {
    const h = harness()
    h.offline()
    await h.outbox.submit({ kind: "update", entityId: "x", payload: text("X"), version: 1 })
    const outbox = createOutbox<Text, Item>({
      store: h.store,
      lock: createPromiseLock(),
      canSend: () => true,
      classify,
      send: () => Promise.reject(refused("VERSION_CONFLICT")),
      fetchServer: () => Promise.reject(refused("NOTE_NOT_FOUND")),
    })
    await outbox.flush()
    expect((await h.store.readOutbox()).map((e) => e.conflict?.reason)).toEqual(["gone"])
  })

  it("keeps a write the server refuses for another reason, with the server's message", async () => {
    const h = harness()
    h.offline()
    await h.outbox.submit({ kind: "create", entityId: "n", payload: text("T") })
    h.state.server = () => {
      throw refused("ROLE_INSUFFICIENT")
    }
    h.state.online = true
    await h.outbox.flush()
    const [entry] = h.outbox.entries()
    expect(entry.status).toBe("conflict")
    expect(entry.conflict).toMatchObject({ reason: "rejected", message: "refused" })
  })

  it("words a conflict with the messages the app gives", async () => {
    const store: Store = createMemoryOutboxStore()
    const outbox = createOutbox<Text, Item>({
      store,
      lock: createPromiseLock(),
      canSend: () => true,
      classify,
      messages: { version: "Changed elsewhere." },
      send: () => Promise.reject(refused("VERSION_CONFLICT")),
      fetchServer: () => Promise.resolve(item("n", 2)),
    })
    await store.putEntry({
      key: "k",
      entityId: "n",
      kind: "update",
      payload: text("Mine"),
      baseVersion: 1,
      attempted: false,
      status: "pending",
      queuedAt: "",
    })
    await outbox.flush()
    expect((await store.readOutbox())[0].conflict?.message).toBe("Changed elsewhere.")
  })
})

/** Two tabs over one store, each with its own outbox and its own idea of the connection. */
function twoTabs(
  settle: (send: Promise<void>, command: OutboxCommand<Text>) => Promise<Item>,
  lock: () => OutboxLock = createPromiseLock,
) {
  const store: Store = createMemoryOutboxStore()
  let finish: () => void = () => {}
  const gate = new Promise<void>((resolve) => (finish = resolve))
  let started: () => void = () => {}
  const sendStarted = new Promise<void>((resolve) => (started = resolve))
  let keys = 0
  const tab = (online: boolean, prefix: string, shared?: OutboxLock) =>
    createOutbox<Text, Item>({
      store,
      lock: shared ?? lock(),
      canSend: () => online,
      newKey: () => `${prefix}-${++keys}`,
      now: () => "2026-10-03T00:00:00.000Z",
      classify,
      async send(command) {
        started()
        return await settle(gate, command)
      },
      fetchServer: () => Promise.resolve(item("n", 2, "Theirs")),
    })
  return { store, tab, finish: () => finish(), sendStarted }
}

describe("guarded outbox updates", () => {
  const update = (title: string) =>
    ({ kind: "update", entityId: "n", payload: text(title), version: 1 }) as const

  it("lets only the first of two saves based on an empty queue write or send", async () => {
    let sends = 0
    const t = twoTabs(() => {
      sends++
      return Promise.resolve(item("n"))
    })
    let writes = 0
    const put = t.store.putEntry
    t.store.putEntry = (entry) => {
      writes++
      return put(entry)
    }
    const lock = createPromiseLock()
    const first = t.tab(false, "a", lock)
    const second = t.tab(true, "b", lock)
    const seen: (Text | undefined)[] = []
    const empty = (current?: OutboxEntry<Text, Item>) => {
      seen.push(current?.payload)
      return current === undefined
    }
    const results = await Promise.all([
      first.submit(update("First"), empty),
      second.submit(update("Second"), empty),
    ])
    expect(results).toEqual([{ kind: "queued" }, { kind: "dropped" }])
    expect(seen).toEqual([undefined, text("First")])
    expect([writes, sends]).toEqual([1, 0])
    expect((await t.store.readOutbox()).map((e) => e.payload)).toEqual([text("First")])
  })

  it("keeps a conflict when this tab sends another tab's unseen draft during a save", async () => {
    let server = item("n")
    const t = twoTabs(async (gate, command) => {
      await gate
      if (command.baseVersion !== server.version) throw refused("VERSION_CONFLICT")
      server = item("n", server.version + 1, command.payload.title)
      return server
    })
    const lock = createPromiseLock()
    const first = t.tab(false, "a", lock)
    const second = t.tab(true, "b", lock)
    await first.submit(update("Theirs"))
    const flush = second.flush()
    await t.sendStarted
    const save = second.submit(update("Mine"), (entry) => entry === undefined)
    t.finish()
    await flush
    expect(await save).toEqual({ kind: "conflict", reason: "version" })
    expect(server).toEqual(item("n", 2, "Theirs"))
    expect(second.entries()[0].payload).toEqual(text("Mine"))
  })

  it("detects a replacement under the same key in another tab", async () => {
    const t = twoTabs(() => Promise.resolve(item("n")))
    const lock = createPromiseLock()
    const first = t.tab(false, "a", lock)
    const second = t.tab(false, "b", lock)
    await first.submit(update("Original"))
    const [base] = await second.reload()
    const unchanged = (entry?: OutboxEntry<Text, Item>) =>
      entry?.key === base.key && entry.payload.title === base.payload.title
    expect(await first.submit(update("First"), unchanged)).toEqual({ kind: "queued" })
    expect(first.entries()[0].key).toBe(base.key)
    expect(await second.submit(update("Second"), unchanged)).toEqual({ kind: "dropped" })
    expect((await t.store.readOutbox())[0].payload).toEqual(text("First"))
  })

  it("checks each latest draft and sends only the last one on reconnect", async () => {
    const { outbox, state, sent } = harness()
    state.online = false
    const seen: (string | undefined)[] = []
    for (const title of ["First", "Next", "Last"]) {
      await outbox.submit(update(title), (entry) => {
        seen.push(entry?.payload.title)
        return true
      })
    }
    expect(seen).toEqual([undefined, "First", "Next"])
    expect(outbox.entries()).toHaveLength(1)
    state.online = true
    await outbox.flush()
    expect(sent.map((s) => s.command.payload)).toEqual([text("Last")])
  })

  it("checks only updates and sees the pending create or its absence after deletion", async () => {
    const { outbox, offline } = harness()
    offline()
    const seen: (string | undefined)[] = []
    const refuse = (entry?: OutboxEntry<Text, Item>) => {
      seen.push(entry?.kind)
      return false
    }
    await outbox.submit({ kind: "create", entityId: "other", payload: text("Other") })
    await outbox.submit({ kind: "create", entityId: "n", payload: text("New") }, refuse)
    await outbox.submit(update("Edit"), refuse)
    await outbox.submit({ ...update("Delete"), kind: "delete" }, refuse)
    await outbox.submit(update("Late"), refuse)
    expect(seen).toEqual(["create", undefined])
    expect(outbox.entries().map((e) => e.entityId)).toEqual(["other"])
  })

  it("preserves the draft when the guard throws", async () => {
    const { outbox, store, state, sent } = harness()
    state.online = false
    await outbox.submit(update("Original"))
    const before = await store.readOutbox()
    state.online = true
    await expect(outbox.submit(update("Edit"), () => {
      throw new Error("comparison failed")
    })).rejects.toThrow("comparison failed")
    expect(await store.readOutbox()).toEqual(before)
    expect(sent).toEqual([])
  })
})

describe("outbox shared by two tabs", () => {
  it("keeps an edit made in one tab while another tab's send of the same entity is running", async () => {
    const t = twoTabs(async (gate) => {
      await gate
      return item("n", 2, "From tab B")
    })
    const tabA = t.tab(false, "key-a")
    const tabB = t.tab(true, "key-b")
    await tabA.submit({ kind: "update", entityId: "n", payload: text("Old"), version: 1 })
    const flushing = tabB.flush()
    await t.sendStarted
    // Tab A, offline, edits the same entity while tab B's send is in flight.
    await tabA.submit({ kind: "update", entityId: "n", payload: text("Edit in A"), version: 1 })
    t.finish()
    await flushing
    const [kept] = await t.store.readOutbox()
    expect(kept?.payload.title).toBe("Edit in A")
  })

  it("keeps an edit made in one tab when another tab's send of the same entity is refused", async () => {
    const t = twoTabs(async (gate) => {
      await gate
      throw refused("VERSION_CONFLICT")
    })
    const tabA = t.tab(false, "key-a")
    const tabB = t.tab(true, "key-b")
    await tabA.submit({ kind: "update", entityId: "n", payload: text("Old"), version: 1 })
    const flushing = tabB.flush()
    await t.sendStarted
    await tabA.submit({ kind: "update", entityId: "n", payload: text("Edit in A"), version: 1 })
    t.finish()
    await flushing
    const [kept] = await t.store.readOutbox()
    expect([kept?.payload.title, kept?.status]).toEqual(["Edit in A", "pending"])
  })

  it("makes a tab wait for the send of another tab when they share a lock", async () => {
    const locks = fakeLockManager()
    const t = twoTabs(async (gate) => {
      await gate
      return item("n", 2, "From tab B")
    })
    const tabA = t.tab(false, "key-a", createWebLock(locks, "outbox:1"))
    const tabB = t.tab(true, "key-b", createWebLock(locks, "outbox:1"))
    await tabA.submit({ kind: "update", entityId: "n", payload: text("Old"), version: 1 })
    const flushing = tabB.flush()
    await t.sendStarted
    let edited = false
    const editing = tabA.submit({
      kind: "update",
      entityId: "n",
      payload: text("Edit in A"),
      version: 1,
    }).then(() => (edited = true))
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(edited).toBe(false)
    t.finish()
    await flushing
    await editing
    expect((await t.store.readOutbox()).map((e) => e.payload.title)).toEqual(["Edit in A"])
  })
})

/** A `LockManager` for tests: one holder per name, the rest wait in order. */
function fakeLockManager(): LockManagerLike & { requested: string[] } {
  const tails = new Map<string, Promise<unknown>>()
  const requested: string[] = []
  return {
    requested,
    request<T>(name: string, callback: () => Promise<T>): Promise<T> {
      requested.push(name)
      const run = (tails.get(name) ?? Promise.resolve()).then(callback)
      tails.set(name, run.catch(() => {}))
      return run
    },
  }
}

describe("outbox conflicts settled from two tabs", () => {
  const conflicted = {
    key: "k-conflict",
    entityId: "n",
    kind: "update" as const,
    payload: text("Mine"),
    baseVersion: 1,
    attempted: true,
    status: "conflict" as const,
    conflict: { reason: "version" as const, message: "m", server: item("n", 2, "Theirs") },
    queuedAt: "",
  }

  it("keeps a newer edit when another tab's stale conflict card chooses the server's version", async () => {
    const locks = fakeLockManager()
    const store: Store = createMemoryOutboxStore()
    const cache = fakeCache()
    let keys = 0
    const tab = (name: string) =>
      createOutbox<Text, Item>({
        store,
        lock: createWebLock(locks, "outbox:1"),
        canSend: () => false,
        newKey: () => `${name}-${++keys}`,
        cache: cache.port,
        classify,
        send: () => Promise.reject(new ConnectionLostError("down")),
        fetchServer: () => Promise.resolve(null),
      })
    const tabA = tab("a")
    const tabB = tab("b")
    const saved = await store.putEntry(conflicted)
    const [cardInA] = await tabA.reload()
    // Tab B keeps its version, then the person edits the item again there.
    await tabB.reload()
    await tabB.keepMine(saved)
    await tabB.submit({
      kind: "update",
      entityId: "n",
      payload: text("Mine, edited again"),
      version: 2,
    })
    // Tab A still shows the old conflict card and chooses the server's version.
    await tabA.useTheirs(cardInA)
    expect((await store.readOutbox()).map((e) => [e.payload.title, e.status])).toEqual([
      ["Mine, edited again", "pending"],
    ])
    expect(cache.items.get("n")).toEqual(item("n", 2, "Theirs"))
  })

  /** An outbox that is online and records every send; `sent` is what reached the server. */
  function online(store: Store) {
    const sent: Sent[] = []
    const cache = fakeCache()
    const outbox = createOutbox<Text, Item>({
      store,
      lock: createPromiseLock(),
      canSend: () => true,
      classify,
      cache: cache.port,
      send: (command, key) => {
        sent.push({ command, key })
        return Promise.resolve(item(command.entityId, command.baseVersion + 1))
      },
      fetchServer: () => Promise.resolve(null),
    })
    return { outbox, sent, cache }
  }

  it("sends the replacement payload on the server's version when I keep mine with one", async () => {
    const store: Store = createMemoryOutboxStore()
    const { outbox, sent, cache } = online(store)
    const saved = await store.putEntry(conflicted)
    await outbox.keepMine(saved, text("Theirs", "My body"))
    expect(sent.map((s) => [s.command.kind, s.command.payload, s.command.baseVersion])).toEqual([
      ["update", text("Theirs", "My body"), 2],
    ])
    expect(sent[0].key).not.toBe("k-conflict")
    expect(await store.readOutbox()).toEqual([])
    expect(cache.items.get("n")).toEqual(item("n", 3))
  })

  it("stores the replacement payload on the server's version, in the entry's place, while offline", async () => {
    const store: Store = createMemoryOutboxStore()
    const outbox = createOutbox<Text, Item>({
      store,
      lock: createPromiseLock(),
      canSend: () => false,
      classify,
      send: () => Promise.reject(new ConnectionLostError("down")),
      fetchServer: () => Promise.resolve(null),
    })
    const first = await store.putEntry({ ...conflicted, before: { ...conflicted, key: "k-old" } })
    await store.putEntry({ ...conflicted, key: "k-other", entityId: "o", status: "pending" })
    await outbox.keepMine(first, text("Merged"))
    const queue = await store.readOutbox()
    expect(queue.map((e) => [e.seq, e.entityId, e.payload.title, e.status, e.baseVersion]))
      .toEqual([
        [first.seq, "n", "Merged", "pending", 2],
        [first.seq! + 1, "o", "Mine", "pending", 1],
      ])
    expect(queue[0].conflict).toBeUndefined()
    expect(queue[0].before).toBeUndefined()
    expect(queue[0].attempted).toBe(false)
  })

  it("keeps the entry's own payload when I keep mine without a replacement", async () => {
    const store: Store = createMemoryOutboxStore()
    const { outbox, sent } = online(store)
    const saved = await store.putEntry(conflicted)
    await outbox.keepMine(saved)
    expect(sent.map((s) => [s.command.payload, s.command.baseVersion])).toEqual([
      [text("Mine"), 2],
    ])
  })

  it("stores and sends nothing when I keep mine with a replacement after another tab used theirs", async () => {
    const store: Store = createMemoryOutboxStore()
    const tabA = online(store)
    const tabB = online(store)
    const saved = await store.putEntry(conflicted)
    await tabB.outbox.useTheirs(saved)
    await tabA.outbox.keepMine(saved, text("Merged"))
    expect(tabA.sent).toEqual([])
    expect(tabB.sent).toEqual([])
    expect(await store.readOutbox()).toEqual([])
    expect(tabA.cache.items.size).toBe(0)
  })

  it("does not put a replacement payload into a newer conflict of the same entry", async () => {
    const store: Store = createMemoryOutboxStore()
    const { outbox, sent } = online(store)
    const saved = await store.putEntry(conflicted)
    await store.putEntry({ ...saved, key: "k-newer", payload: text("Newer") })
    await outbox.keepMine(saved, text("Merged"))
    expect(sent).toEqual([])
    expect((await store.readOutbox()).map((e) => [e.key, e.status, e.payload.title])).toEqual([
      ["k-newer", "conflict", "Newer"],
    ])
  })

  it("ignores a stale conflict card when the entry has since become a newer conflict", async () => {
    const store: Store = createMemoryOutboxStore()
    const sent: string[] = []
    const outbox = createOutbox<Text, Item>({
      store,
      lock: createPromiseLock(),
      canSend: () => true,
      classify,
      send: (command) => {
        sent.push(command.payload.title)
        return Promise.resolve(item("n", 3))
      },
      fetchServer: () => Promise.resolve(null),
    })
    const saved = await store.putEntry(conflicted)
    await store.putEntry({ ...saved, key: "k-newer" })
    await outbox.keepMine(saved)
    await outbox.useTheirs(saved)
    expect(sent).toEqual([])
    expect((await store.readOutbox()).map((e) => [e.key, e.status])).toEqual([
      ["k-newer", "conflict"],
    ])
  })

  it("ignores a conflict card once the entry is no longer a conflict, even under the same key", async () => {
    const store: Store = createMemoryOutboxStore()
    const outbox = createOutbox<Text, Item>({
      store,
      lock: createPromiseLock(),
      canSend: () => false,
      classify,
      send: () => Promise.reject(new ConnectionLostError("down")),
      fetchServer: () => Promise.resolve(null),
    })
    const saved = await store.putEntry(conflicted)
    await store.putEntry({ ...saved, status: "pending", conflict: undefined })
    await outbox.useTheirs(saved)
    await outbox.keepMine(saved)
    expect((await store.readOutbox()).map((e) => [e.key, e.status, e.baseVersion])).toEqual([
      ["k-conflict", "pending", 1],
    ])
  })

  it("keeps an edit made in another tab while the server is asked about a refusal", async () => {
    const store: Store = createMemoryOutboxStore()
    let answer: () => void = () => {}
    const gate = new Promise<void>((resolve) => (answer = resolve))
    let asked: () => void = () => {}
    const fetchStarted = new Promise<void>((resolve) => (asked = resolve))
    let keys = 0
    const tab = (canSend: boolean, name: string) =>
      createOutbox<Text, Item>({
        store,
        lock: createPromiseLock(),
        canSend: () => canSend,
        newKey: () => `${name}-${++keys}`,
        classify,
        send: () => Promise.reject(refused("VERSION_CONFLICT")),
        async fetchServer() {
          asked()
          await gate
          return item("n", 2, "Theirs")
        },
      })
    const tabA = tab(false, "a")
    const tabB = tab(true, "b")
    await tabA.submit({ kind: "update", entityId: "n", payload: text("Old"), version: 1 })
    const flushing = tabB.flush()
    await fetchStarted
    await tabA.submit({ kind: "update", entityId: "n", payload: text("Edit in A"), version: 1 })
    answer()
    await flushing
    const [kept] = await store.readOutbox()
    expect([kept?.payload.title, kept?.status]).toEqual(["Edit in A", "pending"])
  })
})

describe("createWebLock", () => {
  it("takes the lock under the name it was given", async () => {
    const locks = fakeLockManager()
    const lock = createWebLock(locks, "outbox:7")
    expect(await lock(() => Promise.resolve("done"))).toBe("done")
    expect(locks.requested).toEqual(["outbox:7"])
  })

  it("does not make two users of one browser wait for each other", async () => {
    const locks = fakeLockManager()
    let release: () => void = () => {}
    const held = new Promise<void>((resolve) => (release = resolve))
    const first = createWebLock(locks, "outbox:1")(() => held)
    const other = await createWebLock(locks, "outbox:2")(() => Promise.resolve("ran"))
    expect(other).toBe("ran")
    release()
    await first
  })
})

describe("createPromiseLock", () => {
  it("runs pieces of work one at a time in the order asked, even after one fails", async () => {
    const lock = createPromiseLock()
    const order: string[] = []
    const a = lock(async () => {
      await new Promise((resolve) => setTimeout(resolve, 5))
      order.push("a")
      throw new Error("a failed")
    })
    const b = lock(() => {
      order.push("b")
      return Promise.resolve()
    })
    await expect(a).rejects.toThrow("a failed")
    await b
    expect(order).toEqual(["a", "b"])
  })
})

describe("outbox withdraw", () => {
  it("removes a waiting delete so it is never sent", async () => {
    const h = harness()
    h.offline()
    await h.outbox.submit({ kind: "delete", entityId: "n", payload: text("T"), version: 3 })

    expect(await h.outbox.withdraw("n")).toBe(true)
    expect(h.outbox.entries()).toEqual([])
    expect(await h.store.readOutbox()).toEqual([])

    h.state.online = true
    h.state.server = () => item("n", 4)
    await h.outbox.flush()
    expect(h.sent).toEqual([])
  })

  it("removes a waiting create or update of any kind", async () => {
    const h = harness()
    h.offline()
    await h.outbox.submit({ kind: "create", entityId: "a", payload: text("A") })
    await h.outbox.submit({ kind: "update", entityId: "b", payload: text("B"), version: 1 })

    expect(await h.outbox.withdraw("a")).toBe(true)
    expect(h.outbox.entries().map((e) => e.entityId)).toEqual(["b"])
    expect(await h.outbox.withdraw("b")).toBe(true)
    expect(h.outbox.entries()).toEqual([])
  })

  it("leaves the other entities' entries queued", async () => {
    const h = harness()
    h.offline()
    await h.outbox.submit({ kind: "update", entityId: "a", payload: text("A"), version: 1 })
    await h.outbox.submit({ kind: "update", entityId: "b", payload: text("B"), version: 1 })

    await h.outbox.withdraw("a")

    expect((await h.store.readOutbox()).map((e) => e.entityId)).toEqual(["b"])
  })

  it("answers false for an entity with no waiting entry", async () => {
    const h = harness()
    expect(await h.outbox.withdraw("nothing")).toBe(false)
  })

  it("answers false and changes nothing for an entry that was already sent", async () => {
    const h = harness()
    await h.outbox.submit({ kind: "update", entityId: "n", payload: text("T"), version: 1 })
    expect(h.sent.length).toBe(1)

    expect(await h.outbox.withdraw("n")).toBe(false)
    expect(h.sent.length).toBe(1)
  })

  it("answers false and keeps an entry whose send was started but did not finish", async () => {
    const h = harness()
    h.state.server = () => {
      throw new ConnectionLostError("the socket closed mid-send")
    }
    await h.outbox.submit({ kind: "update", entityId: "n", payload: text("T"), version: 1 })
    const before = await h.store.readOutbox()
    expect(before[0].attempted).toBe(true)

    expect(await h.outbox.withdraw("n")).toBe(false)
    expect(await h.store.readOutbox()).toEqual(before)
  })

  it("waits for a send in progress and then answers false, the send completing", async () => {
    const h = harness()
    let asked: Promise<boolean> | undefined
    h.state.onSend = () => {
      // The send holds the lock, so the withdraw can only run after it.
      asked = h.outbox.withdraw("n")
      return Promise.resolve()
    }
    const outcome = await h.outbox.submit({
      kind: "update",
      entityId: "n",
      payload: text("T"),
      version: 1,
    })

    expect(await asked).toBe(false)
    expect(outcome.kind).toBe("sent")
  })

  it("takes back only a delete merged into an earlier edit, and the edit is still sent", async () => {
    const h = harness()
    h.offline()
    await h.outbox.submit({
      kind: "update",
      entityId: "n",
      payload: text("Edited offline"),
      version: 3,
    })
    await h.outbox.submit({
      kind: "delete",
      entityId: "n",
      payload: text("Edited offline"),
      version: 3,
    })

    expect(await h.outbox.withdraw("n")).toBe(true)
    expect(h.outbox.entries().map((e) => [e.kind, e.payload.title])).toEqual([
      ["update", "Edited offline"],
    ])

    h.state.online = true
    h.state.server = () => item("n", 4, "Edited offline")
    await h.outbox.flush()
    expect(h.sent.map((s) => [s.command.kind, s.command.payload.title])).toEqual([
      ["update", "Edited offline"],
    ])
  })

  it("takes back only a second edit, and the first edit is still sent", async () => {
    const h = harness()
    h.offline()
    await h.outbox.submit({ kind: "create", entityId: "n", payload: text("First") })
    await h.outbox.submit({ kind: "update", entityId: "n", payload: text("Second"), version: 1 })

    expect(await h.outbox.withdraw("n")).toBe(true)

    h.state.online = true
    await h.outbox.flush()
    expect(h.sent.map((s) => [s.command.kind, s.command.payload.title])).toEqual([
      ["create", "First"],
    ])
  })

  it("answers dropped to a create's submit still waiting when the create is withdrawn", async () => {
    const h = harness()
    h.offline()
    const created = h.outbox.submit({ kind: "create", entityId: "n", payload: text("T") })

    expect(await h.outbox.withdraw("n")).toBe(true)
    expect(await created).toEqual({ kind: "dropped" })
    expect(h.outbox.entries()).toEqual([])
  })

  it("answers dropped to an edit's submit still waiting when the edit is withdrawn", async () => {
    const h = harness()
    h.offline()
    const edited = h.outbox.submit({
      kind: "update",
      entityId: "n",
      payload: text("T"),
      version: 3,
    })

    expect(await h.outbox.withdraw("n")).toBe(true)
    expect(await edited).toEqual({ kind: "dropped" })
    expect(h.outbox.entries()).toEqual([])
  })

  it("answers dropped to a waiting submit of a lone delete when it is withdrawn", async () => {
    const h = harness()
    h.offline()
    const deleted = h.outbox.submit({
      kind: "delete",
      entityId: "n",
      payload: text("T"),
      version: 3,
    })

    expect(await h.outbox.withdraw("n")).toBe(true)
    expect(await deleted).toEqual({ kind: "dropped" })
    expect(h.outbox.entries()).toEqual([])
  })

  it("answers queued to an edit's submit still waiting when the edit merged into a create is withdrawn", async () => {
    const h = harness()
    h.offline()
    await h.outbox.submit({ kind: "create", entityId: "n", payload: text("First") })
    const edited = h.outbox.submit({
      kind: "update",
      entityId: "n",
      payload: text("Second"),
      version: 1,
    })

    expect(await h.outbox.withdraw("n")).toBe(true)
    // The create it joined stays queued under the same entry, so the waiting submit's answer stands.
    expect(await edited).toEqual({ kind: "queued" })
    expect(h.outbox.entries().map((e) => [e.kind, e.payload.title])).toEqual([
      ["create", "First"],
    ])
  })

  async function lostSend(kind: "update" | "create") {
    const h = harness()
    h.state.server = () => {
      throw new ConnectionLostError("the socket closed mid-send")
    }
    await h.outbox.submit(
      kind === "create"
        ? { kind, entityId: "n", payload: text("Sent, answer lost") }
        : { kind, entityId: "n", payload: text("Sent, answer lost"), version: 1 },
    )
    const original = (await h.store.readOutbox())[0]
    expect(original.attempted).toBe(true)
    h.state.online = false // the next changes wait in the queue
    return { h, original }
  }

  for (const kind of ["update", "create"] as const) {
    it(`keeps a ${kind} whose send was lost when an edit merged into it is withdrawn`, async () => {
      const { h, original } = await lostSend(kind)
      await h.outbox.submit({ kind: "update", entityId: "n", payload: text("Edit"), version: 1 })
      expect((await h.store.readOutbox())[0].key).not.toBe(original.key)

      expect(await h.outbox.withdraw("n")).toBe(true)

      const [kept] = await h.store.readOutbox()
      expect([kept.kind, kept.key, kept.attempted, kept.payload.title]).toEqual([
        kind,
        original.key,
        true,
        "Sent, answer lost",
      ])
      expect(await h.outbox.withdraw("n")).toBe(false)
      expect((await h.store.readOutbox()).length).toBe(1)
    })

    it(`keeps a ${kind} whose send was lost when a delete merged into it is withdrawn`, async () => {
      const { h, original } = await lostSend(kind)
      await h.outbox.submit({ kind: "delete", entityId: "n", payload: text("x"), version: 1 })
      expect((await h.store.readOutbox())[0].kind).toBe("delete")

      expect(await h.outbox.withdraw("n")).toBe(true)

      const [kept] = await h.store.readOutbox()
      expect([kept.kind, kept.key, kept.attempted]).toEqual([kind, original.key, true])
      h.state.online = true
      h.state.server = () => item("n", 2)
      await h.outbox.flush()
      expect(h.sent[h.sent.length - 1].key).toBe(original.key)
      expect(h.sent.some((s, i) => i > 0 && s.command.kind === "delete")).toBe(false)
    })
  }

  it("sends an edited lost create as a create again when its delete is withdrawn", async () => {
    const { h } = await lostSend("create")
    await h.outbox.submit({ kind: "update", entityId: "n", payload: text("Edit"), version: 1 })
    await h.outbox.submit({ kind: "delete", entityId: "n", payload: text("Edit"), version: 1 })

    expect(await h.outbox.withdraw("n")).toBe(true)

    const [restored] = await h.store.readOutbox()
    expect([restored.kind, restored.ownCreate]).toEqual(["update", true])
    h.state.online = true
    h.state.server = ({ command }) => {
      if (command.kind === "update") throw refused("NOTE_NOT_FOUND")
      return item("n", 1, "Edit")
    }
    await h.outbox.flush()

    const last = h.sent[h.sent.length - 1].command
    expect([last.kind, last.payload.title]).toEqual(["create", "Edit"])
    expect(await h.store.readOutbox()).toEqual([])
  })

  const unmarked = {
    key: "k-old",
    kind: "update" as const,
    payload: text("Old"),
    baseVersion: 1,
    attempted: false,
  }
  const stored = {
    key: "k",
    entityId: "n",
    payload: text("Now"),
    baseVersion: 1,
    attempted: false,
    status: "pending" as const,
    queuedAt: "",
  }

  it("keeps an update unmarked when a snapshot from before ownCreate is withdrawn", async () => {
    const h = harness()
    await h.store.putEntry({ ...stored, kind: "delete", before: unmarked })

    expect(await h.outbox.withdraw("n")).toBe(true)

    const [restored] = await h.store.readOutbox()
    expect([restored.kind, restored.key, restored.ownCreate]).toEqual([
      "update",
      "k-old",
      undefined,
    ])
  })

  it("keeps ownCreate on an update when a snapshot from before it is withdrawn", async () => {
    const h = harness()
    await h.store.putEntry({ ...stored, kind: "update", ownCreate: true, before: unmarked })

    expect(await h.outbox.withdraw("n")).toBe(true)

    const [restored] = await h.store.readOutbox()
    expect([restored.kind, restored.ownCreate]).toEqual(["update", true])
  })

  it("clears ownCreate when a snapshot that records no mark is withdrawn", async () => {
    const h = harness()
    await h.store.putEntry({
      ...stored,
      kind: "update",
      ownCreate: true,
      before: { ...unmarked, ownCreate: undefined },
    })

    expect(await h.outbox.withdraw("n")).toBe(true)

    const [restored] = await h.store.readOutbox()
    expect(restored.ownCreate).toBeUndefined()
  })

  it("takes back one change per withdraw, so edit, edit, delete and two withdraws send the first edit", async () => {
    const h = harness()
    h.offline()
    await h.outbox.submit({ kind: "update", entityId: "n", payload: text("E1"), version: 3 })
    await h.outbox.submit({ kind: "update", entityId: "n", payload: text("E2"), version: 3 })
    await h.outbox.submit({ kind: "delete", entityId: "n", payload: text("E2"), version: 3 })

    expect(await h.outbox.withdraw("n")).toBe(true)
    expect(h.outbox.entries().map((e) => [e.kind, e.payload.title])).toEqual([["update", "E2"]])
    expect(await h.outbox.withdraw("n")).toBe(true)
    expect(h.outbox.entries().map((e) => [e.kind, e.payload.title])).toEqual([["update", "E1"]])

    h.state.online = true
    h.state.server = () => item("n", 4, "E1")
    await h.outbox.flush()
    expect(h.sent.map((s) => [s.command.kind, s.command.payload.title, s.key])).toEqual([
      ["update", "E1", "key-1"],
    ])
  })

  it("never drops an update whose send was lost, however many withdraws follow an edit and a delete", async () => {
    const { h, original } = await lostSend("update")
    await h.outbox.submit({ kind: "update", entityId: "n", payload: text("U2"), version: 1 })
    await h.outbox.submit({ kind: "delete", entityId: "n", payload: text("U2"), version: 1 })

    expect(await h.outbox.withdraw("n")).toBe(true)
    expect(await h.outbox.withdraw("n")).toBe(true)
    expect(await h.outbox.withdraw("n")).toBe(false)
    const [kept] = await h.store.readOutbox()
    expect([kept.kind, kept.key, kept.attempted, kept.payload.title]).toEqual([
      "update",
      original.key,
      true,
      "Sent, answer lost",
    ])

    h.state.online = true
    h.state.server = () => item("n", 2)
    await h.outbox.flush()
    expect(h.sent.slice(1).map((s) => [s.command.kind, s.command.payload.title, s.key])).toEqual([
      ["update", "Sent, answer lost", original.key],
    ])
  })

  it("sends a delete for a create whose send was lost, then edited and deleted offline", async () => {
    const { h } = await lostSend("create")
    await h.outbox.submit({ kind: "update", entityId: "n", payload: text("Edit"), version: 1 })
    await h.outbox.submit({ kind: "delete", entityId: "n", payload: text("Edit"), version: 1 })

    expect(h.outbox.entries().map((e) => [e.kind, e.baseVersion])).toEqual([["delete", 1]])

    h.state.online = true
    h.state.server = () => undefined
    await h.outbox.flush()
    expect(h.sent.slice(1).map((s) => [s.command.kind, s.command.entityId])).toEqual([
      ["delete", "n"],
    ])
  })

  it("keeps the last 20 steps of an entity edited offline 100 times, and no more", async () => {
    const h = harness()
    h.offline()
    for (let i = 0; i <= 100; i++) {
      await h.outbox.submit({ kind: "update", entityId: "n", payload: text(`E${i}`), version: 3 })
    }
    const [entry] = await h.store.readOutbox()
    let depth = 0
    for (let step = entry.before; step; step = step.before) depth++
    expect(depth).toBe(20)

    for (let i = 0; i < 20; i++) expect(await h.outbox.withdraw("n")).toBe(true)
    expect(await h.outbox.withdraw("n")).toBe(false)
    expect(h.outbox.entries().map((e) => e.payload.title)).toEqual(["E80"])
  })

  it("sends a delete for a lost create whose send fell out of the last 20 steps", async () => {
    const { h } = await lostSend("create")
    for (let i = 0; i < 25; i++) {
      await h.outbox.submit({ kind: "update", entityId: "n", payload: text(`E${i}`), version: 1 })
    }
    await h.outbox.submit({ kind: "delete", entityId: "n", payload: text("E24"), version: 1 })

    expect(h.outbox.entries().map((e) => [e.kind, e.baseVersion])).toEqual([["delete", 1]])
  })

  it("does not name a payload as sent when its send fell out of the last 20 steps", async () => {
    const { h } = await lostSend("create")
    for (let i = 0; i < 25; i++) {
      await h.outbox.submit({ kind: "update", entityId: "n", payload: text(`E${i}`), version: 1 })
    }
    h.state.online = true
    h.state.server = () => undefined
    await h.outbox.submit({ kind: "delete", entityId: "n", payload: text("E24"), version: 1 })

    const last = h.sent[h.sent.length - 1].command
    expect(last.kind).toBe("delete")
    expect("ownCreates" in last).toBe(false)
  })

  it("names no payload on an edit when the create fell out of the last 20 steps", async () => {
    const { h } = await lostSend("create")
    for (let i = 0; i < 25; i++) {
      await h.outbox.submit({ kind: "update", entityId: "n", payload: text(`E${i}`), version: 1 })
    }
    h.state.online = true
    h.state.server = () => undefined
    await h.outbox.submit({ kind: "update", entityId: "n", payload: text("E25"), version: 1 })

    const last = h.sent[h.sent.length - 1].command
    expect([last.kind, last.payload.title]).toEqual(["update", "E25"])
    expect("ownCreates" in last).toBe(false)
  })

  it("answers false for a conflict that waits for a person", async () => {
    const h = harness()
    h.offline()
    await h.outbox.submit({ kind: "update", entityId: "n", payload: text("T"), version: 1 })
    h.state.online = true
    h.state.current = item("n", 5)
    h.state.server = () => {
      throw refused("VERSION_CONFLICT")
    }
    await h.outbox.flush()
    expect(h.outbox.entries()[0].status).toBe("conflict")

    expect(await h.outbox.withdraw("n")).toBe(false)
    expect(h.outbox.entries().length).toBe(1)
  })
})

describe("outbox with two overlapping submits for one entity", () => {
  const edits = (h: ReturnType<typeof harness>) => [
    h.outbox.submit({ kind: "update", entityId: "n", payload: text("A"), version: 1 }),
    h.outbox.submit({ kind: "update", entityId: "n", payload: text("B"), version: 1 }),
  ]

  it("answers sent to both callers when the server accepts the shared write", async () => {
    const h = harness()
    const [a, b] = await Promise.all(edits(h))
    expect(a.kind).toBe("sent")
    expect(b.kind).toBe("sent")
    expect(h.outbox.entries()).toEqual([])
  })

  it("answers conflict to both callers when the server refuses the shared write", async () => {
    const h = harness()
    h.state.current = item("n", 5)
    h.state.server = () => {
      throw refused("VERSION_CONFLICT")
    }
    const [a, b] = await Promise.all(edits(h))
    expect(a).toEqual({ kind: "conflict", reason: "version" })
    expect(b).toEqual({ kind: "conflict", reason: "version" })
  })

  it("answers conflict to a waiting submit when theirs is used before it returns", async () => {
    const h = harness()
    h.offline()
    for (const id of ["n", "m", "k"]) {
      await h.outbox.submit({ kind: "update", entityId: id, payload: text(id), version: 1 })
    }
    h.state.online = true
    h.state.current = item("n", 5, "Theirs")
    const order: string[] = []
    let chose: Promise<void> | undefined
    h.state.server = ({ command }) => {
      if (command.entityId === "n") throw refused("VERSION_CONFLICT")
      // The conflict is on screen while the queue still sends: the person uses theirs now.
      if (command.entityId === "m") {
        const conflict = h.outbox.entries().find((e) => e.entityId === "n")!
        chose = h.outbox.useTheirs(conflict).then(() => void order.push("theirs used"))
      }
      return item(command.entityId, 2)
    }

    const mine = await h.outbox.submit({
      kind: "update",
      entityId: "n",
      payload: text("Mine"),
      version: 1,
    })
    order.push("n answered")
    await chose

    expect(order).toEqual(["theirs used", "n answered"])
    expect(mine).toEqual({ kind: "conflict", reason: "version" })
    expect(h.sent.map((s) => s.command.entityId)).toEqual(["n", "m", "k"])
    expect(h.outbox.entries()).toEqual([])
    expect(h.cache.items.get("n")?.title).toBe("Theirs")
  })

  it("answers queued to the caller whose send was lost and sent to the one whose retry landed", async () => {
    const h = harness()
    let calls = 0
    h.state.server = () => {
      if (++calls === 1) throw new ConnectionLostError("the socket dropped")
      return item("n", 2)
    }
    const [a, b] = await Promise.all(edits(h))
    expect(a.kind).toBe("queued")
    expect(b.kind).toBe("sent")
    expect(h.outbox.entries()).toEqual([])
  })
})

describe("outbox ports for a group of outboxes", () => {
  /** An outbox with the group ports under the test's control. */
  function grouped(ports: {
    ready?: (entry: { entityId: string }) => boolean
    onAbandoned?: Parameters<typeof createOutbox<Text, Item>>[0]["onAbandoned"]
    onError?: Parameters<typeof createOutbox<Text, Item>>[0]["onError"]
    flushQueues?: () => Promise<void>
    server?: (command: OutboxCommand<Text>) => Item | undefined
    fetched?: Item | null
  } = {}) {
    const sent: string[] = []
    let held = false
    const inner = createPromiseLock()
    const outbox = createOutbox<Text, Item>({
      store: createMemoryOutboxStore(),
      lock: (work) =>
        inner(async () => {
          held = true
          try {
            return await work()
          } finally {
            held = false
          }
        }),
      canSend: () => true,
      classify,
      newKey: (() => {
        let n = 0
        return () => `key-${++n}`
      })(),
      send(command) {
        sent.push(`${command.kind}:${command.entityId}`)
        if (ports.server) return Promise.resolve(ports.server(command))
        return Promise.resolve(command.kind === "delete" ? undefined : item(command.entityId))
      },
      fetchServer: () => Promise.resolve(ports.fetched ?? null),
      ready: ports.ready,
      onAbandoned: ports.onAbandoned,
      onError: ports.onError,
      flushQueues: ports.flushQueues,
    })
    return { outbox, sent, isHeld: () => held }
  }

  const create = (entityId: string) => ({
    kind: "create" as const,
    entityId,
    payload: text(entityId),
  })

  it("skips a write that is not ready and still sends the writes after it", async () => {
    const waiting = new Set(["a"])
    const { outbox, sent } = grouped({ ready: (entry) => !waiting.has(entry.entityId) })
    await outbox.submit(create("a"))
    await outbox.submit(create("b"))

    expect(sent).toEqual(["create:b"])
    expect(outbox.entries().map((e) => [e.entityId, e.status, e.attempted])).toEqual([
      ["a", "pending", false],
    ])
  })

  it("sends a write that was held back once it is ready", async () => {
    const waiting = new Set(["a"])
    const { outbox, sent } = grouped({ ready: (entry) => !waiting.has(entry.entityId) })
    await outbox.submit(create("a"))
    waiting.clear()

    await outbox.flush()

    expect(sent).toEqual(["create:a"])
    expect(outbox.entries()).toEqual([])
  })

  it("runs the group's flush, not its own, after a submit", async () => {
    let groupFlushes = 0
    const { outbox, sent } = grouped({
      flushQueues: () => {
        groupFlushes++
        return Promise.resolve()
      },
    })

    const outcome = await outbox.submit(create("a"))

    expect(groupFlushes).toBe(1)
    expect(sent).toEqual([])
    expect(outcome.kind).toBe("queued")
  })

  it("runs the group's flush after keepMine", async () => {
    let groupFlushes = 0
    let held = true
    let refuse = true
    const { outbox } = grouped({
      ready: () => !held,
      flushQueues: () => {
        groupFlushes++
        return Promise.resolve()
      },
      server: () => {
        if (refuse) throw refused("VERSION_CONFLICT")
        return item("n", 6)
      },
      fetched: item("n", 5),
    })
    await outbox.submit({ kind: "update", entityId: "n", payload: text("Mine"), version: 2 })
    held = false
    await outbox.flush()
    expect(outbox.entries()[0].status).toBe("conflict")
    refuse = false
    groupFlushes = 0

    await outbox.keepMine(outbox.entries()[0])

    expect(groupFlushes).toBe(1)
  })

  it("tells that a create was withdrawn before any send, after the lock is released", async () => {
    const told: [string, string, boolean][] = []
    let isHeld = () => true
    const h = grouped({
      ready: () => false,
      onAbandoned: (entry, reason) => {
        told.push([entry.entityId, reason, isHeld()])
      },
    })
    isHeld = h.isHeld
    await h.outbox.submit(create("a"))

    await h.outbox.withdraw("a")

    expect(told).toEqual([["a", "withdrawn", false]])
  })

  it("tells that a create was dropped when it was deleted before any send", async () => {
    const told: [string, string][] = []
    const { outbox } = grouped({
      ready: () => false,
      onAbandoned: (entry, reason) => {
        told.push([entry.entityId, reason])
      },
    })
    await outbox.submit(create("a"))

    await outbox.submit({ kind: "delete", entityId: "a", payload: text("a"), version: 1 })

    expect(told).toEqual([["a", "dropped"]])
  })

  it("tells that a create was discarded when the server refused it to the person who made it", async () => {
    const told: [string, string][] = []
    const { outbox } = grouped({
      onAbandoned: (entry, reason) => {
        told.push([entry.entityId, reason])
      },
      server: () => {
        throw refused("ROLE_INSUFFICIENT")
      },
    })

    const outcome = await outbox.submit(create("a"))

    expect(outcome.kind).toBe("failed")
    expect(told).toEqual([["a", "discarded"]])
  })

  it("tells that a create was discarded when the person chose the server's side", async () => {
    const told: [string, string][] = []
    let held = true
    const { outbox } = grouped({
      ready: () => !held,
      onAbandoned: (entry, reason) => {
        told.push([entry.entityId, reason])
      },
      server: () => {
        throw refused("ROLE_INSUFFICIENT")
      },
    })
    await outbox.submit(create("a"))
    held = false
    await outbox.flush()
    expect(outbox.entries()[0].status).toBe("conflict")
    expect(told).toEqual([])

    await outbox.useTheirs(outbox.entries()[0])

    expect(told).toEqual([["a", "discarded"]])
  })

  it("tells that a create was discarded when it was deleted after the server refused it", async () => {
    const told: [string, string][] = []
    let held = true
    const { outbox, sent } = grouped({
      ready: () => !held,
      onAbandoned: (entry, reason) => {
        told.push([entry.entityId, reason])
      },
      server: () => {
        throw refused("ROLE_INSUFFICIENT")
      },
    })
    await outbox.submit(create("a"))
    held = false
    await outbox.flush()
    expect(outbox.entries()[0].status).toBe("conflict")
    sent.length = 0

    await outbox.submit({ kind: "delete", entityId: "a", payload: text("a"), version: 1 })

    expect(sent).toEqual([])
    expect(outbox.entries()).toEqual([])
    expect(told).toEqual([["a", "discarded"]])
  })

  it("does not tell about a create that was sent, or about an edit or a delete that left", async () => {
    const told: string[] = []
    const { outbox } = grouped({
      onAbandoned: (entry, reason) => {
        told.push(`${entry.entityId}:${reason}`)
      },
    })

    await outbox.submit(create("a"))
    await outbox.submit({ kind: "update", entityId: "a", payload: text("a2"), version: 1 })
    await outbox.submit({ kind: "delete", entityId: "a", payload: text("a2"), version: 2 })

    expect(told).toEqual([])
  })

  it("does not tell about an edit the server refused to the person who made it", async () => {
    const told: string[] = []
    const { outbox } = grouped({
      onAbandoned: (entry, reason) => {
        told.push(`${entry.entityId}:${reason}`)
      },
      server: (command) => {
        if (command.kind === "update") throw refused("ROLE_INSUFFICIENT")
        return item(command.entityId)
      },
    })
    await outbox.submit(create("a"))

    const outcome = await outbox.submit({
      kind: "update",
      entityId: "a",
      payload: text("a2"),
      version: 1,
    })

    expect(outcome.kind).toBe("failed")
    expect(told).toEqual([])
  })

  it("does not tell about an edit when the person chose the server's side", async () => {
    const told: string[] = []
    let held = false
    const { outbox } = grouped({
      ready: () => !held,
      onAbandoned: (entry, reason) => {
        told.push(`${entry.entityId}:${reason}`)
      },
      server: (command) => {
        if (command.kind === "update") throw refused("ROLE_INSUFFICIENT")
        return item(command.entityId)
      },
    })
    await outbox.submit(create("a"))
    held = true
    await outbox.submit({ kind: "update", entityId: "a", payload: text("a2"), version: 1 })
    held = false
    await outbox.flush()
    expect(outbox.entries()[0].status).toBe("conflict")

    await outbox.useTheirs(outbox.entries()[0])

    expect(told).toEqual([])
  })

  it("does not tell about a create when the person chose the server's side over a delete of it", async () => {
    const told: string[] = []
    let held = false
    let createLost = true
    const { outbox } = grouped({
      ready: () => !held,
      onAbandoned: (entry, reason) => {
        told.push(`${entry.entityId}:${reason}`)
      },
      server: (command) => {
        if (command.kind === "create" && createLost) {
          throw new ConnectionLostError("closed after the send")
        }
        if (command.kind === "delete") throw refused("ROLE_INSUFFICIENT")
        return item(command.entityId)
      },
    })
    await outbox.submit(create("a"))
    createLost = false
    held = true
    await outbox.submit({ kind: "update", entityId: "a", payload: text("a2"), version: 0 })
    await outbox.submit({ kind: "delete", entityId: "a", payload: text("a2"), version: 1 })
    held = false
    await outbox.flush()
    expect(outbox.entries()[0]).toMatchObject({ kind: "delete", status: "conflict" })

    await outbox.useTheirs(outbox.entries()[0])

    expect(told).toEqual([])
  })

  it("does not tell about a create when the person takes the server's entity that holds its id", async () => {
    const told: string[] = []
    let held = true
    const { outbox } = grouped({
      ready: () => !held,
      onAbandoned: (entry, reason) => {
        told.push(`${entry.entityId}:${reason}`)
      },
      server: () => {
        throw refused("ID_ALREADY_EXISTS")
      },
      fetched: item("a"),
    })
    await outbox.submit(create("a"))
    held = false
    await outbox.flush()
    expect(outbox.entries()[0].status).toBe("conflict")

    await outbox.useTheirs(outbox.entries()[0])

    expect(told).toEqual([])
  })

  it("reports a throwing abandon listener to onError and still resolves the submit", async () => {
    const failure = new Error("disk full")
    const reported: [unknown, string, string][] = []
    const { outbox } = grouped({
      ready: () => false,
      onAbandoned: () => Promise.reject(failure),
      onError: (error, { entry, reason }) => {
        reported.push([error, entry.entityId, reason])
      },
    })
    await outbox.submit(create("a"))

    const outcome = await outbox.submit({
      kind: "delete",
      entityId: "a",
      payload: text("a"),
      version: 1,
    })

    expect(outcome.kind).toBe("dropped")
    expect(reported).toEqual([[failure, "a", "dropped"]])
  })

  it("logs a throwing abandon listener with console.error when no onError is given", async () => {
    const failure = new Error("disk full")
    const { outbox } = grouped({
      ready: () => false,
      onAbandoned: () => {
        throw failure
      },
    })
    await outbox.submit(create("a"))

    const logged = await withConsoleErrors(async () => {
      expect(await outbox.withdraw("a")).toBe(true)
    })

    expect(logged).toHaveLength(1)
    expect(logged[0]).toContain(failure)
  })

  it("logs an onError that throws and still answers withdraw", async () => {
    const failure = new Error("logger down")
    const { outbox } = grouped({
      ready: () => false,
      onAbandoned: () => Promise.reject(new Error("disk full")),
      onError: () => {
        throw failure
      },
    })
    await outbox.submit(create("a"))

    const logged = await withConsoleErrors(async () => {
      expect(await outbox.withdraw("a")).toBe(true)
    })

    expect(logged).toHaveLength(1)
    expect(logged[0]).toContain(failure)
  })

  it("logs an async onError that rejects instead of leaving the rejection unhandled", async () => {
    const failure = new Error("logger down")
    const { outbox } = grouped({
      ready: () => false,
      onAbandoned: () => Promise.reject(new Error("disk full")),
      onError: () => Promise.reject(failure),
    })
    await outbox.submit(create("a"))

    const logged = await withConsoleErrors(async () => {
      expect(await outbox.withdraw("a")).toBe(true)
      await new Promise((resolve) => setTimeout(resolve, 0))
    })

    expect(logged).toHaveLength(1)
    expect(logged[0]).toContain(failure)
  })

  it("still answers withdraw when the listener that is told about it throws", async () => {
    const { outbox } = grouped({
      ready: () => false,
      onAbandoned: () => Promise.reject(new Error("disk full")),
      onError: () => {},
    })
    await outbox.submit(create("a"))

    expect(await outbox.withdraw("a")).toBe(true)
    expect(outbox.entries()).toEqual([])
  })

  it("still settles useTheirs when the listener that is told about it throws", async () => {
    let held = true
    const { outbox } = grouped({
      ready: () => !held,
      onAbandoned: () => Promise.reject(new Error("disk full")),
      onError: () => {},
      server: () => {
        throw refused("ROLE_INSUFFICIENT")
      },
    })
    await outbox.submit(create("a"))
    held = false
    await outbox.flush()

    await outbox.useTheirs(outbox.entries()[0])

    expect(outbox.entries()).toEqual([])
  })
})

/** Run `action` with `console.error` captured, so a logged throw stays out of the run. */
async function withConsoleErrors(action: () => void | Promise<void>): Promise<unknown[][]> {
  const original = console.error
  const logged: unknown[][] = []
  console.error = (...args: unknown[]) => logged.push(args)
  try {
    await action()
  } finally {
    console.error = original
  }
  return logged
}

/** The entries `outbox` tells its subscribers next that satisfy `done`. */
function nextEntries<P, S extends { version: number }>(
  outbox: Outbox<P, S>,
  done: (entries: readonly OutboxEntry<P, S>[]) => boolean = () => true,
): Promise<readonly OutboxEntry<P, S>[]> {
  return new Promise((resolve) => {
    const stop = outbox.subscribe((entries) => {
      if (!done(entries)) return
      stop()
      resolve(entries)
    })
  })
}

describe("outbox tabs told of each other's changes", () => {
  /** Two offline tabs over one store and one Web Lock, each with its end of a channel. */
  function broadcastTabs(storeOf: (store: Store) => Store = (store) => store) {
    const store: Store = createMemoryOutboxStore()
    const locks = fakeLockManager()
    const [channelA, channelB] = channelPair()
    let keys = 0
    const tab = (channel: OutboxChannel | undefined, tabStore: Store) =>
      createOutbox<Text, Item>({
        store: tabStore,
        lock: createWebLock(locks, "outbox:1"),
        canSend: () => false,
        newKey: () => `key-${++keys}`,
        classify,
        send: () => Promise.resolve(undefined),
        fetchServer: () => Promise.resolve(null),
        channel,
      })
    return {
      store,
      channelA,
      channelB,
      a: tab(channelA, store),
      b: tab(channelB, storeOf(store)),
      close: () => {
        channelA.close()
        channelB.close()
      },
    }
  }
  const edit = (title: string) =>
    ({ kind: "update", entityId: "n", payload: text(title), version: 1 }) as const

  it("shows another tab's offline write to this tab's subscribers without a reload", async () => {
    const t = broadcastTabs()
    try {
      const seen = nextEntries(t.b, (entries) => entries.length > 0)
      await t.a.submit(edit("Offline in A"))
      expect((await seen).map((e) => e.payload.title)).toEqual(["Offline in A"])
      expect(t.b.entries().map((e) => e.payload.title)).toEqual(["Offline in A"])
    } finally {
      t.close()
    }
  })

  it("removes a conflict from another tab's screen once one tab chose the server's version", async () => {
    const t = broadcastTabs()
    try {
      await t.store.putEntry({
        key: "k-conflict",
        entityId: "n",
        kind: "update",
        payload: text("Mine"),
        baseVersion: 1,
        attempted: true,
        status: "conflict",
        conflict: { reason: "version", message: "m", server: item("n", 2, "Theirs") },
        queuedAt: "",
      })
      await t.a.reload()
      await t.b.reload()
      expect(t.b.entries()).toHaveLength(1)
      const gone = nextEntries(t.b, (entries) => entries.length === 0)
      await t.a.useTheirs(t.a.entries()[0])
      expect(await gone).toEqual([])
    } finally {
      t.close()
    }
  })

  it("removes a withdrawn write from another tab's screen", async () => {
    const t = broadcastTabs()
    try {
      const queued = nextEntries(t.b, (entries) => entries.length === 1)
      await t.a.submit(edit("Offline in A"))
      await queued
      const gone = nextEntries(t.b, (entries) => entries.length === 0)
      expect(await t.a.withdraw("n")).toBe(true)
      expect(await gone).toEqual([])
    } finally {
      t.close()
    }
  })

  it("posts nothing when it reloads because of another tab's message", async () => {
    const t = broadcastTabs()
    try {
      const seen = nextEntries(t.b, (entries) => entries.length > 0)
      await t.a.submit(edit("Offline in A"))
      await seen
      // Microtasks only: a reload that posted would start an endless ping-pong of microtasks, and
      // a timer would never fire to show it.
      await drainMicrotasks()
      expect([t.channelA.posted, t.channelB.posted]).toEqual([1, 0])
    } finally {
      t.close()
    }
  })

  it("logs a reload after another tab's message that fails, without an unhandled rejection", async () => {
    let failing = false
    let failed!: () => void
    const read = new Promise<void>((resolve) => (failed = resolve))
    const t = broadcastTabs((store) => ({
      ...store,
      readOutbox: () => {
        if (!failing) return store.readOutbox()
        failed()
        return Promise.reject(new Error("the disk is gone"))
      },
    }))
    try {
      const logged = await withConsoleErrors(async () => {
        failing = true
        await t.a.submit(edit("Offline in A"))
        await read
        await new Promise((resolve) => setTimeout(resolve, 0))
      })
      expect(logged.map(([message]) => message)).toEqual([
        "realtime: an outbox reload after another tab's change failed",
      ])
    } finally {
      t.close()
    }
  })

  it("leaves another tab's screen as it was when the outbox has no channel", async () => {
    const store: Store = createMemoryOutboxStore()
    const tab = () =>
      createOutbox<Text, Item>({
        store,
        lock: createPromiseLock(),
        canSend: () => false,
        classify,
        send: () => Promise.resolve(undefined),
        fetchServer: () => Promise.resolve(null),
      })
    const a = tab()
    const b = tab()
    await a.submit(edit("Offline in A"))
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect([a.entries().length, b.entries().length]).toEqual([1, 0])
  })

  /** One offline tab over its own store, with the given channel and `send`. */
  function soloTab(
    channel: OutboxChannel,
    send = (): Promise<Item | undefined> => Promise.resolve(undefined),
    canSend = () => false,
  ) {
    return createOutbox<Text, Item>({
      store: createMemoryOutboxStore(),
      lock: createPromiseLock(),
      canSend,
      classify,
      send,
      fetchServer: () => Promise.resolve(null),
      channel,
    })
  }

  it("throws InvalidStateError from a fake channel posted to after close", () => {
    const [channel] = channelPair()
    channel.close()
    let error: unknown
    try {
      channel.postMessage("changed")
    } catch (thrown) {
      error = thrown
    }
    expect(error).toBeInstanceOf(DOMException)
    expect((error as DOMException).name).toBe("InvalidStateError")
    expect(channel.posted).toBe(0)
  })

  it("tells subscribers a send finished after the channel closed", async () => {
    const [channel] = channelPair()
    let online = false
    let started!: () => void
    const sending = new Promise<void>((resolve) => (started = resolve))
    let answer!: () => void
    const answered = new Promise<void>((resolve) => (answer = resolve))
    const outbox = soloTab(channel, async () => {
      started()
      await answered
      return item("n", 2)
    }, () => online)
    await outbox.submit(edit("Offline"))
    online = true
    const heard: number[] = []
    outbox.subscribe((entries) => heard.push(entries.length))
    const flushed = outbox.flush()
    await sending
    channel.close()
    answer()
    await flushed
    expect(heard.at(-1)).toBe(0)
    expect(outbox.entries()).toEqual([])
  })

  it("queues a write made after the channel closed", async () => {
    const [channel] = channelPair()
    channel.close()
    const outbox = soloTab(channel)
    await outbox.submit(edit("After sign-out"))
    expect(outbox.entries().map((e) => e.payload.title)).toEqual(["After sign-out"])
  })

  it("rejects a write whose channel post fails for another reason", async () => {
    const outbox = soloTab({
      postMessage: () => {
        throw new DOMException("cannot clone", "DataCloneError")
      },
      addEventListener: () => {},
    })
    await expect(outbox.submit(edit("Offline"))).rejects.toThrow("cannot clone")
  })

  it("takes a real BroadcastChannel as its channel", () => {
    const channel = new BroadcastChannel("outbox-test")
    try {
      createOutbox<Text, Item>({
        store: createMemoryOutboxStore(),
        lock: createPromiseLock(),
        canSend: () => false,
        classify,
        send: () => Promise.resolve(undefined),
        fetchServer: () => Promise.resolve(null),
        channel,
      })
    } finally {
      channel.close()
    }
  })
})

describe("outbox when a second edit arrives during a send", () => {
  /** A harness whose server calls can be paused one send at a time. */
  function pausedHarness() {
    const store: Store = createMemoryOutboxStore()
    const cache = fakeCache()
    const sent: Sent[] = []
    let releaseCurrent: (() => void) | undefined
    let onFirstSendStarted: (() => void) | undefined
    const firstSendStarted = new Promise<void>((resolve) => (onFirstSendStarted = resolve))
    let pauseFirst = true
    const state = {
      server: (_sent: Sent): Item | undefined => item("n", 4),
      current: null as Item | null,
    }
    let keys = 0
    const outbox = createOutbox<Text, Item>({
      store,
      lock: createPromiseLock(),
      canSend: () => true,
      newKey: () => `key-${++keys}`,
      now: () => "2026-10-03T00:00:00.000Z",
      cache: cache.port,
      classify,
      async send(command, key) {
        const call = { command, key }
        sent.push(call)
        if (pauseFirst) {
          pauseFirst = false
          const gate = new Promise<void>((resolve) => (releaseCurrent = resolve))
          onFirstSendStarted?.()
          await gate
        }
        return state.server(call)
      },
      fetchServer: () => Promise.resolve(state.current),
    })
    return {
      store,
      cache,
      outbox,
      sent,
      state,
      firstSendStarted,
      release: () => releaseCurrent?.(),
    }
  }

  it("advances a second edit's baseVersion after the first succeeds", async () => {
    const h = pausedHarness()
    h.state.server = (call) => {
      if (call.command.baseVersion === 3) return item("n", 4, call.command.payload.title)
      if (call.command.baseVersion === 4) return item("n", 5, call.command.payload.title)
      throw refused("VERSION_CONFLICT")
    }
    const first = h.outbox.submit({
      kind: "update",
      entityId: "n",
      payload: text("One"),
      version: 3,
    })
    await h.firstSendStarted
    const second = h.outbox.submit({
      kind: "update",
      entityId: "n",
      payload: text("Two"),
      version: 3,
    })
    h.release()
    const [o1, o2] = await Promise.all([first, second])
    expect(o1).toEqual({ kind: "sent", server: item("n", 4, "One") })
    expect(o2).toEqual({ kind: "sent", server: item("n", 5, "Two") })
    expect(h.sent.map((s) => s.command.baseVersion)).toEqual([3, 4])
  })

  it("keeps a second edit as a conflict after another server write", async () => {
    const h = pausedHarness()
    h.state.current = item("n", 5, "From someone else")
    h.state.server = (call) => {
      if (call.command.baseVersion === 3) return item("n", 4, call.command.payload.title)
      throw refused("VERSION_CONFLICT")
    }
    const first = h.outbox.submit({
      kind: "update",
      entityId: "n",
      payload: text("One"),
      version: 3,
    })
    await h.firstSendStarted
    const second = h.outbox.submit({
      kind: "update",
      entityId: "n",
      payload: text("Two"),
      version: 3,
    })
    h.release()
    const [o1, o2] = await Promise.all([first, second])
    expect(o1).toEqual({ kind: "sent", server: item("n", 4, "One") })
    expect(o2).toEqual({ kind: "conflict", reason: "version" })
    expect(h.sent.map((s) => s.command.baseVersion)).toEqual([3, 4])
    const [entry] = await h.store.readOutbox()
    expect(entry?.status).toBe("conflict")
    expect(entry?.payload.title).toBe("Two")
  })

  it("advances a delete submitted while an update on the same base is in flight", async () => {
    const h = pausedHarness()
    h.state.server = (call) => {
      if (call.command.kind === "update" && call.command.baseVersion === 3) {
        return item("n", 4, call.command.payload.title)
      }
      if (call.command.kind === "delete" && call.command.baseVersion === 4) return undefined
      throw refused("VERSION_CONFLICT")
    }
    const first = h.outbox.submit({
      kind: "update",
      entityId: "n",
      payload: text("One"),
      version: 3,
    })
    await h.firstSendStarted
    const second = h.outbox.submit({
      kind: "delete",
      entityId: "n",
      payload: text("One"),
      version: 3,
    })
    h.release()
    const [o1, o2] = await Promise.all([first, second])
    expect(o1).toEqual({ kind: "sent", server: item("n", 4, "One") })
    expect(o2).toEqual({ kind: "sent", server: undefined })
    expect(h.sent.map((s) => [s.command.kind, s.command.baseVersion])).toEqual([
      ["update", 3],
      ["delete", 4],
    ])
  })

  it("advances an update based on 0 submitted while the create is in flight", async () => {
    const h = pausedHarness()
    h.state.server = (call) => {
      if (call.command.kind === "create") return item("n", 1, call.command.payload.title)
      if (call.command.kind === "update" && call.command.baseVersion === 1) {
        return item("n", 2, call.command.payload.title)
      }
      throw refused("VERSION_CONFLICT")
    }
    const first = h.outbox.submit({ kind: "create", entityId: "n", payload: text("Draft") })
    await h.firstSendStarted
    const second = h.outbox.submit({
      kind: "update",
      entityId: "n",
      payload: text("Edited"),
      version: 0,
    })
    h.release()
    const [o1, o2] = await Promise.all([first, second])
    expect(o1).toEqual({ kind: "sent", server: item("n", 1, "Draft") })
    expect(o2).toEqual({ kind: "sent", server: item("n", 2, "Edited") })
    expect(h.sent.map((s) => [s.command.kind, s.command.baseVersion])).toEqual([
      ["create", 0],
      ["update", 1],
    ])
  })

  it("does not advance a second edit based on a different version", async () => {
    const h = pausedHarness()
    h.state.current = item("n", 4, "One")
    h.state.server = (call) => {
      if (call.command.baseVersion === 3) return item("n", 4, call.command.payload.title)
      throw refused("VERSION_CONFLICT")
    }
    const first = h.outbox.submit({
      kind: "update",
      entityId: "n",
      payload: text("One"),
      version: 3,
    })
    await h.firstSendStarted
    const second = h.outbox.submit({
      kind: "update",
      entityId: "n",
      payload: text("Stale"),
      version: 2,
    })
    h.release()
    const [o1, o2] = await Promise.all([first, second])
    expect(o1).toEqual({ kind: "sent", server: item("n", 4, "One") })
    expect(o2).toEqual({ kind: "conflict", reason: "version" })
    expect(h.sent.map((s) => s.command.baseVersion)).toEqual([3, 2])
  })

  it("does not advance a second edit when the first edit was refused", async () => {
    const h = pausedHarness()
    h.state.current = item("n", 5, "Server")
    h.state.server = () => {
      throw refused("VERSION_CONFLICT")
    }
    const first = h.outbox.submit({
      kind: "update",
      entityId: "n",
      payload: text("One"),
      version: 3,
    })
    await h.firstSendStarted
    const second = h.outbox.submit({
      kind: "update",
      entityId: "n",
      payload: text("Two"),
      version: 3,
    })
    h.release()
    const [o1, o2] = await Promise.all([first, second])
    expect(o1.kind).toBe("failed")
    expect(o2).toEqual({ kind: "conflict", reason: "version" })
    expect(h.sent.map((s) => s.command.baseVersion)).toEqual([3, 3])
  })

  it("keeps a second tab's edit as a conflict after waiting on the lock", async () => {
    const store: Store = createMemoryOutboxStore()
    const sharedLock = createPromiseLock()
    let release!: () => void
    const gate = new Promise<void>((resolve) => (release = resolve))
    let started!: () => void
    const firstStarted = new Promise<void>((resolve) => (started = resolve))
    const sent: Sent[] = []
    let keys = 0
    const makeTab = (prefix: string) =>
      createOutbox<Text, Item>({
        store,
        lock: sharedLock,
        canSend: () => true,
        newKey: () => `${prefix}-${++keys}`,
        now: () => "2026-10-03T00:00:00.000Z",
        classify,
        async send(command, key) {
          sent.push({ command, key })
          if (prefix === "tab1") {
            started()
            await gate
            return item("n", 4, command.payload.title)
          }
          throw refused("VERSION_CONFLICT")
        },
        fetchServer: () => Promise.resolve(item("n", 4, "From tab 1")),
      })
    const tab1 = makeTab("tab1")
    const tab2 = makeTab("tab2")
    const first = tab1.submit({ kind: "update", entityId: "n", payload: text("Tab 1"), version: 3 })
    await firstStarted
    const second = tab2.submit({
      kind: "update",
      entityId: "n",
      payload: text("Tab 2"),
      version: 3,
    })
    await drainMicrotasks()
    release()
    const [o1, o2] = await Promise.all([first, second])
    expect(o1).toEqual({ kind: "sent", server: item("n", 4, "Tab 1") })
    expect(o2).toEqual({ kind: "conflict", reason: "version" })
    const [kept] = await store.readOutbox()
    expect(kept?.status).toBe("conflict")
    expect(kept?.payload.title).toBe("Tab 2")
  })
})

describe("outbox when cache updates fail after a send", () => {
  function cacheHarness(options: {
    put?: (server: Item) => Promise<void>
    remove?: (id: string) => Promise<void>
    onCacheError?: (error: unknown, entry: OutboxEntry<Text, Item>) => void
    server?: (call: Sent) => Item | undefined
  }) {
    const store: Store = createMemoryOutboxStore()
    const sent: Sent[] = []
    let keys = 0
    const outbox = createOutbox<Text, Item>({
      store,
      lock: createPromiseLock(),
      canSend: () => true,
      newKey: () => `key-${++keys}`,
      now: () => "2026-10-03T00:00:00.000Z",
      classify,
      cache: {
        put: options.put ?? (() => Promise.resolve()),
        remove: options.remove ?? (() => Promise.resolve()),
      },
      ...(options.onCacheError ? { onCacheError: options.onCacheError } : {}),
      send(command, key) {
        const call = { command, key }
        sent.push(call)
        return Promise.resolve(
          options.server ? options.server(call) : item(command.entityId, command.baseVersion + 1),
        )
      },
      fetchServer: () => Promise.resolve(null),
    })
    return { store, outbox, sent }
  }

  it("reports onCacheError and keeps flushing when cache.put rejects", async () => {
    const boom = new Error("quota exceeded")
    const reported: { error: unknown; entityId: string }[] = []
    const h = cacheHarness({
      put: (server) => (server.id === "n1" ? Promise.reject(boom) : Promise.resolve()),
      onCacheError: (error, entry) => reported.push({ error, entityId: entry.entityId }),
    })
    await h.store.putEntry({
      key: "k1",
      entityId: "n1",
      kind: "update",
      payload: text("First"),
      baseVersion: 1,
      attempted: false,
      status: "pending",
      queuedAt: "2026-10-03T00:00:00.000Z",
    })
    await h.store.putEntry({
      key: "k2",
      entityId: "n2",
      kind: "update",
      payload: text("Second"),
      baseVersion: 1,
      attempted: false,
      status: "pending",
      queuedAt: "2026-10-03T00:00:00.000Z",
    })
    await h.outbox.flush()
    expect(h.sent.map((s) => s.command.entityId)).toEqual(["n1", "n2"])
    expect(await h.store.readOutbox()).toEqual([])
    expect(reported).toEqual([{ error: boom, entityId: "n1" }])

    const outcome = await h.outbox.submit({
      kind: "update",
      entityId: "n1",
      payload: text("Again"),
      version: 2,
    })
    expect(outcome).toEqual({ kind: "sent", server: item("n1", 3) })
    expect(await h.store.readOutbox()).toEqual([])
  })

  it("logs cache.put failures with console.error when onCacheError is omitted", async () => {
    const boom = new Error("disk full")
    const h = cacheHarness({
      put: () => Promise.reject(boom),
    })
    const logged = await withConsoleErrors(async () => {
      const outcome = await h.outbox.submit({
        kind: "update",
        entityId: "n1",
        payload: text("First"),
        version: 1,
      })
      expect(outcome).toEqual({ kind: "sent", server: item("n1", 2) })
    })
    expect(await h.store.readOutbox()).toEqual([])
    expect(logged.length).toBe(1)
    expect(logged[0]?.[1]).toBe(boom)
  })

  it("reports and keeps flushing when cache.remove rejects after delete", async () => {
    const boom = new Error("remove failed")
    const reported: { error: unknown; entityId: string }[] = []
    const h = cacheHarness({
      remove: () => Promise.reject(boom),
      onCacheError: (error, entry) => reported.push({ error, entityId: entry.entityId }),
      server: (
        call,
      ) => (call.command.kind === "delete" ? undefined : item(call.command.entityId, 2)),
    })
    await h.store.putEntry({
      key: "k1",
      entityId: "n1",
      kind: "delete",
      payload: text("Gone"),
      baseVersion: 1,
      attempted: false,
      status: "pending",
      queuedAt: "2026-10-03T00:00:00.000Z",
    })
    await h.store.putEntry({
      key: "k2",
      entityId: "n2",
      kind: "update",
      payload: text("Second"),
      baseVersion: 1,
      attempted: false,
      status: "pending",
      queuedAt: "2026-10-03T00:00:00.000Z",
    })
    await h.outbox.flush()
    expect(h.sent.map((s) => s.command.entityId)).toEqual(["n1", "n2"])
    expect(await h.store.readOutbox()).toEqual([])
    expect(reported).toEqual([{ error: boom, entityId: "n1" }])

    const outcome = await h.outbox.submit({
      kind: "delete",
      entityId: "n1",
      payload: text("Gone"),
      version: 2,
    })
    expect(outcome).toEqual({ kind: "sent", server: undefined })
  })

  it("reports and keeps flushing when cache.remove rejects after not-found", async () => {
    const boom = new Error("remove failed")
    const reported: { error: unknown; entityId: string }[] = []
    const h = cacheHarness({
      remove: () => Promise.reject(boom),
      onCacheError: (error, entry) => reported.push({ error, entityId: entry.entityId }),
      server: (call) => {
        if (call.command.kind === "delete") throw refused("NOTE_NOT_FOUND")
        return item(call.command.entityId, 2)
      },
    })
    await h.store.putEntry({
      key: "k1",
      entityId: "n1",
      kind: "delete",
      payload: text("Gone"),
      baseVersion: 1,
      attempted: false,
      status: "pending",
      queuedAt: "2026-10-03T00:00:00.000Z",
    })
    await h.store.putEntry({
      key: "k2",
      entityId: "n2",
      kind: "update",
      payload: text("Second"),
      baseVersion: 1,
      attempted: false,
      status: "pending",
      queuedAt: "2026-10-03T00:00:00.000Z",
    })
    await h.outbox.flush()
    expect(h.sent.map((s) => s.command.entityId)).toEqual(["n1", "n2"])
    expect(await h.store.readOutbox()).toEqual([])
    expect(reported).toEqual([{ error: boom, entityId: "n1" }])

    const outcome = await h.outbox.submit({
      kind: "delete",
      entityId: "n1",
      payload: text("Gone"),
      version: 2,
    })
    expect(outcome).toEqual({ kind: "sent" })
  })

  it("logs and continues when onCacheError itself throws or rejects", async () => {
    const boom = new Error("cache failed")
    const listenerBoom = new Error("listener failed")
    const h = cacheHarness({
      put: (server) => (server.id === "n1" ? Promise.reject(boom) : Promise.resolve()),
      onCacheError: () => {
        throw listenerBoom
      },
    })
    await h.store.putEntry({
      key: "k1",
      entityId: "n1",
      kind: "update",
      payload: text("First"),
      baseVersion: 1,
      attempted: false,
      status: "pending",
      queuedAt: "2026-10-03T00:00:00.000Z",
    })
    await h.store.putEntry({
      key: "k2",
      entityId: "n2",
      kind: "update",
      payload: text("Second"),
      baseVersion: 1,
      attempted: false,
      status: "pending",
      queuedAt: "2026-10-03T00:00:00.000Z",
    })
    const logged = await withConsoleErrors(async () => {
      await h.outbox.flush()
    })
    expect(h.sent.map((s) => s.command.entityId)).toEqual(["n1", "n2"])
    expect(await h.store.readOutbox()).toEqual([])
    expect(logged.length).toBe(1)
    expect(logged[0]?.[1]).toBe(listenerBoom)
  })

  it("logs and continues when onCacheError rejects asynchronously", async () => {
    const boom = new Error("cache failed")
    const listenerBoom = new Error("async listener failed")
    const h = cacheHarness({
      put: (server) => (server.id === "n1" ? Promise.reject(boom) : Promise.resolve()),
      onCacheError: () => Promise.reject(listenerBoom),
    })
    await h.store.putEntry({
      key: "k1",
      entityId: "n1",
      kind: "update",
      payload: text("First"),
      baseVersion: 1,
      attempted: false,
      status: "pending",
      queuedAt: "2026-10-03T00:00:00.000Z",
    })
    await h.store.putEntry({
      key: "k2",
      entityId: "n2",
      kind: "update",
      payload: text("Second"),
      baseVersion: 1,
      attempted: false,
      status: "pending",
      queuedAt: "2026-10-03T00:00:00.000Z",
    })
    const logged = await withConsoleErrors(async () => {
      await h.outbox.flush()
      await Promise.resolve()
    })
    expect(h.sent.map((s) => s.command.entityId)).toEqual(["n1", "n2"])
    expect(await h.store.readOutbox()).toEqual([])
    expect(logged.length).toBe(1)
    expect(logged[0]?.[1]).toBe(listenerBoom)
  })

  it("clears sentVersions when a delete is refused as not-found", async () => {
    const store: Store = createMemoryOutboxStore()
    const baseLock = createPromiseLock()
    let deferNext = false
    let releaseDeferred: () => void = () => {}
    const deferredGate = new Promise<void>((resolve) => (releaseDeferred = resolve))
    const lock: OutboxLock = async <T>(work: () => Promise<T>): Promise<T> => {
      if (deferNext) {
        deferNext = false
        await deferredGate
      }
      return await baseLock(work)
    }

    let firstSendStarted: () => void = () => {}
    const sendStarted = new Promise<void>((resolve) => (firstSendStarted = resolve))
    let releaseFirstSend: () => void = () => {}
    const firstSendGate = new Promise<void>((resolve) => (releaseFirstSend = resolve))
    const sent: Sent[] = []
    let keys = 0

    const outbox = createOutbox<Text, Item>({
      store,
      lock,
      canSend: () => true,
      newKey: () => `key-${++keys}`,
      now: () => "2026-10-03T00:00:00.000Z",
      classify,
      async send(command, key) {
        sent.push({ command, key })
        if (command.kind === "update" && command.payload.title === "First") {
          firstSendStarted()
          await firstSendGate
          return item(command.entityId, 2, "First")
        }
        if (command.kind === "delete") throw refused("NOTE_NOT_FOUND")
        return item(command.entityId, command.baseVersion + 1, command.payload.title)
      },
      fetchServer: () => Promise.resolve(null),
    })

    const update1 = outbox.submit({
      kind: "update",
      entityId: "n",
      payload: text("First"),
      version: 1,
    })
    await sendStarted

    await store.putEntry({
      key: "k-del",
      entityId: "n",
      kind: "delete",
      payload: text("Gone"),
      baseVersion: 2,
      attempted: false,
      status: "pending",
      queuedAt: "2026-10-03T00:00:00.000Z",
    })

    deferNext = true
    const update2 = outbox.submit({
      kind: "update",
      entityId: "n",
      payload: text("Second"),
      version: 1,
    })

    releaseFirstSend()
    expect((await update1).kind).toBe("sent")
    await outbox.flush()
    releaseDeferred()
    await update2

    expect(
      sent.map((s) => [s.command.kind, s.command.payload.title, s.command.baseVersion]),
    ).toEqual([
      ["update", "First", 1],
      ["delete", "Gone", 2],
      ["update", "Second", 1],
    ])
  })
})

describe("outbox read scaling and cross-tab visibility", () => {
  function countingStore<P, S>(inner: OutboxStore<P, S>) {
    let reads = 0
    const store: OutboxStore<P, S> = {
      readOutbox() {
        reads++
        return inner.readOutbox()
      },
      ...(inner.getEntry ? { getEntry: (seq: number) => inner.getEntry!(seq) } : {}),
      putEntry: (entry) => inner.putEntry(entry),
      removeEntry: (seq) => inner.removeEntry(seq),
    }
    return {
      store,
      reads: () => reads,
      reset: () => {
        reads = 0
      },
    }
  }

  async function flushReadsFor(count: number): Promise<number> {
    const counted = countingStore(createMemoryOutboxStore<Text, Item>())
    let online = false
    let keys = 0
    const outbox = createOutbox<Text, Item>({
      store: counted.store,
      lock: createPromiseLock(),
      canSend: () => online,
      newKey: () => `key-${++keys}`,
      now: () => "2026-10-03T00:00:00.000Z",
      classify,
      send: (command) =>
        Promise.resolve(item(command.entityId, command.baseVersion + 1, command.payload.title)),
      fetchServer: () => Promise.resolve(null),
    })

    for (let i = 0; i < count; i++) {
      await outbox.submit({
        kind: "create",
        entityId: `e-${i}`,
        payload: text(`Item ${i}`),
      })
    }
    expect(outbox.entries().length).toBe(count)

    counted.reset()
    online = true
    await outbox.flush()
    expect(outbox.entries()).toEqual([])
    return counted.reads()
  }

  it("reads the full outbox once when flushing 5 or 50 entries", async () => {
    const reads5 = await flushReadsFor(5)
    const reads50 = await flushReadsFor(50)

    expect(reads5).toBe(1)
    expect(reads50).toBe(1)
  })

  it("sees another tab's edit to a later entry while flushing without a channel", async () => {
    const store = createMemoryOutboxStore<Text, Item>()
    const sent: Sent[] = []
    let online = false
    let keys = 0
    const tabB = createOutbox<Text, Item>({
      store,
      lock: createPromiseLock(),
      canSend: () => false,
      newKey: () => `b-${++keys}`,
      now: () => "2026-10-03T00:00:00.000Z",
      classify,
      send: () => Promise.resolve(undefined),
      fetchServer: () => Promise.resolve(null),
    })
    const tabA = createOutbox<Text, Item>({
      store,
      lock: createPromiseLock(),
      canSend: () => online,
      newKey: () => `a-${++keys}`,
      now: () => "2026-10-03T00:00:00.000Z",
      classify,
      async send(command, key) {
        sent.push({ command, key })
        if (command.entityId === "a") {
          await tabB.submit({ kind: "update", entityId: "b", payload: text("B new"), version: 1 })
        }
        return item(command.entityId, command.baseVersion + 1, command.payload.title)
      },
      fetchServer: () => Promise.resolve(null),
    })

    await tabA.submit({ kind: "create", entityId: "a", payload: text("A") })
    await tabA.submit({ kind: "create", entityId: "b", payload: text("B old") })

    online = true
    await tabA.flush()

    expect(sent.map((s) => [s.command.entityId, s.command.payload.title])).toEqual([
      ["a", "A"],
      ["b", "B new"],
    ])
    expect(tabA.entries()).toEqual([])
  })

  it("skips a later entry withdrawn by another tab while flushing without a channel", async () => {
    const store = createMemoryOutboxStore<Text, Item>()
    const sent: Sent[] = []
    let online = false
    let keys = 0
    const tabB = createOutbox<Text, Item>({
      store,
      lock: createPromiseLock(),
      canSend: () => false,
      newKey: () => `b-${++keys}`,
      now: () => "2026-10-03T00:00:00.000Z",
      classify,
      send: () => Promise.resolve(undefined),
      fetchServer: () => Promise.resolve(null),
    })
    const tabA = createOutbox<Text, Item>({
      store,
      lock: createPromiseLock(),
      canSend: () => online,
      newKey: () => `a-${++keys}`,
      now: () => "2026-10-03T00:00:00.000Z",
      classify,
      async send(command, key) {
        sent.push({ command, key })
        if (command.entityId === "a") {
          expect(await tabB.withdraw("b")).toBe(true)
        }
        return item(command.entityId, command.baseVersion + 1, command.payload.title)
      },
      fetchServer: () => Promise.resolve(null),
    })

    await tabA.submit({ kind: "create", entityId: "a", payload: text("A") })
    await tabA.submit({ kind: "create", entityId: "b", payload: text("B") })

    online = true
    await tabA.flush()

    expect(sent.map((s) => s.command.entityId)).toEqual(["a"])
    expect(await tabA.reload()).toEqual([])
    expect(tabA.entries()).toEqual([])
  })

  it(
    "prunes a withdrawn entry before reload and finishes flushOutbox without a channel",
    async () => {
      const store = createMemoryOutboxStore<Text, Item>()
      const sent: Sent[] = []
      let online = false
      let keys = 0
      const tabB = createOutbox<Text, Item>({
        store,
        lock: createPromiseLock(),
        canSend: () => false,
        newKey: () => `b-${++keys}`,
        now: () => "2026-10-03T00:00:00.000Z",
        classify,
        send: () => Promise.resolve(undefined),
        fetchServer: () => Promise.resolve(null),
      })
      const tabA = createOutbox<Text, Item>({
        store,
        lock: createPromiseLock(),
        canSend: () => online,
        newKey: () => `a-${++keys}`,
        now: () => "2026-10-03T00:00:00.000Z",
        classify,
        async send(command, key) {
          sent.push({ command, key })
          if (command.entityId === "a") {
            expect(await tabB.withdraw("b")).toBe(true)
          }
          return item(command.entityId, command.baseVersion + 1, command.payload.title)
        },
        fetchServer: () => Promise.resolve(null),
      })
      const snapshots: string[][] = []
      tabA.subscribe((entries) => snapshots.push(entries.map((e) => e.entityId)))

      await tabA.submit({ kind: "create", entityId: "a", payload: text("A") })
      await tabA.submit({ kind: "create", entityId: "b", payload: text("B") })
      await tabA.submit({ kind: "create", entityId: "c", payload: text("C") })
      snapshots.length = 0

      online = true
      const result = await flushOutbox(tabA)()

      expect(result).toBeUndefined()
      expect(sent.map((s) => s.command.entityId)).toEqual(["a", "c"])
      // Checked BEFORE reload() — b must already be pruned from entries() and notified.
      expect(tabA.entries()).toEqual([])
      expect(snapshots.some((ids) => ids.length === 1 && ids[0] === "c")).toBe(true)
    },
  )

  it(
    "refreshes an entry moved to conflict by another tab while flushing without a channel",
    async () => {
      const store = createMemoryOutboxStore<Text, Item>()
      const sent: Sent[] = []
      let online = false
      let keys = 0
      const tabB = createOutbox<Text, Item>({
        store,
        lock: createPromiseLock(),
        canSend: () => true,
        newKey: () => `b-${++keys}`,
        now: () => "2026-10-03T00:00:00.000Z",
        classify,
        send: () => Promise.reject(refused("VERSION_CONFLICT")),
        fetchServer: () => Promise.resolve(item("b", 5, "Server B")),
      })
      const tabA = createOutbox<Text, Item>({
        store,
        lock: createPromiseLock(),
        canSend: () => online,
        newKey: () => `a-${++keys}`,
        now: () => "2026-10-03T00:00:00.000Z",
        classify,
        async send(command, key) {
          sent.push({ command, key })
          if (command.entityId === "a") {
            await tabB.flush()
          }
          return item(command.entityId, command.baseVersion + 1, command.payload.title)
        },
        fetchServer: () => Promise.resolve(null),
      })
      const seenStatuses: (string | undefined)[] = []
      tabA.subscribe((entries) => {
        seenStatuses.push(entries.find((e) => e.entityId === "b")?.status)
      })

      await tabA.submit({ kind: "create", entityId: "a", payload: text("A") })
      await tabA.submit({ kind: "update", entityId: "b", payload: text("B"), version: 1 })
      seenStatuses.length = 0

      online = true
      const result = await flushOutbox(tabA)()

      expect(result).toBeUndefined()
      expect(sent.map((s) => s.command.entityId)).toEqual(["a"])
      expect(tabA.entries().map((e) => [e.entityId, e.status])).toEqual([["b", "conflict"]])
      expect(seenStatuses).toContain("conflict")
    },
  )

  it("inserts an entry with a lower seq in sorted order in entries()", async () => {
    const inner = createMemoryOutboxStore<Text, Item>()
    const seqs = [10, 5]
    const store: Store = {
      readOutbox: () => inner.readOutbox(),
      getEntry: (seq) => inner.getEntry!(seq),
      putEntry(entry) {
        const assigned = entry.seq ?? seqs.shift() ?? 20
        return inner.putEntry({ ...entry, seq: assigned })
      },
      removeEntry: (seq) => inner.removeEntry(seq),
    }
    let keys = 0
    const outbox = createOutbox<Text, Item>({
      store,
      lock: createPromiseLock(),
      canSend: () => false,
      newKey: () => `k-${++keys}`,
      now: () => "2026-10-03T00:00:00.000Z",
      classify,
      send: () => Promise.resolve(undefined),
      fetchServer: () => Promise.resolve(null),
    })
    const snapshots: [number | undefined, string][][] = []
    outbox.subscribe((entries) => snapshots.push(entries.map((e) => [e.seq, e.entityId])))

    await outbox.submit({ kind: "create", entityId: "high", payload: text("High") })
    snapshots.length = 0
    await outbox.submit({ kind: "create", entityId: "low", payload: text("Low") })

    // First snapshot after submit("low") comes directly from save()'s middle-insert branch.
    expect(snapshots[0]).toEqual([
      [5, "low"],
      [10, "high"],
    ])
  })

  it("refreshes current from store on submit and withdraw without a channel", async () => {
    const store = createMemoryOutboxStore<Text, Item>()
    let keys = 0
    const makeTab = (prefix: string) =>
      createOutbox<Text, Item>({
        store,
        lock: createPromiseLock(),
        canSend: () => false,
        newKey: () => `${prefix}-${++keys}`,
        now: () => "2026-10-03T00:00:00.000Z",
        classify,
        send: () => Promise.resolve(undefined),
        fetchServer: () => Promise.resolve(null),
      })
    const tabA = makeTab("a")
    const tabB = makeTab("b")

    await tabB.submit({ kind: "create", entityId: "b1", payload: text("B1") })
    expect(tabA.entries()).toEqual([])

    // submit refreshes current from store before adding a1
    await tabA.submit({ kind: "create", entityId: "a1", payload: text("A1") })
    expect(tabA.entries().map((e) => e.entityId)).toEqual(["b1", "a1"])

    // withdraw returning false (missing entry) still refreshes current
    await tabB.submit({ kind: "create", entityId: "b2", payload: text("B2") })
    expect(await tabA.withdraw("missing")).toBe(false)
    expect(tabA.entries().map((e) => e.entityId)).toEqual(["b1", "a1", "b2"])

    // withdraw returning true removes b2 and keeps current fresh with b3 added by tabB
    await tabB.submit({ kind: "create", entityId: "b3", payload: text("B3") })
    expect(await tabA.withdraw("b2")).toBe(true)
    expect(tabA.entries().map((e) => e.entityId)).toEqual(["b1", "a1", "b3"])
  })

  it("works end-to-end with a store that omits getEntry", async () => {
    const raw = createMemoryOutboxStore<Text, Item>()
    const store: Store = {
      readOutbox: () => raw.readOutbox(),
      putEntry: (entry) => raw.putEntry(entry),
      removeEntry: (seq) => raw.removeEntry(seq),
    }
    const sent: Sent[] = []
    let online = false
    let keys = 0
    let mode: "ok" | "conflict" = "ok"
    let serverCopy: Item | null = item("k", 5, "Server")
    const outbox = createOutbox<Text, Item>({
      store,
      lock: createPromiseLock(),
      canSend: () => online,
      newKey: () => `k-${++keys}`,
      now: () => "2026-10-03T00:00:00.000Z",
      classify,
      send(command, key) {
        sent.push({ command, key })
        if (mode === "conflict") return Promise.reject(refused("VERSION_CONFLICT"))
        return Promise.resolve(
          item(command.entityId, command.baseVersion + 1, command.payload.title),
        )
      },
      fetchServer: () => Promise.resolve(serverCopy),
    })

    // submit + withdraw offline
    await outbox.submit({ kind: "create", entityId: "w", payload: text("W") })
    expect(await outbox.withdraw("w")).toBe(true)
    expect(outbox.entries()).toEqual([])

    // submit offline, flush into conflict, then keepMine
    await outbox.submit({ kind: "update", entityId: "k", payload: text("Mine"), version: 1 })
    mode = "conflict"
    online = true
    await outbox.flush()
    expect(outbox.entries()[0].status).toBe("conflict")

    mode = "ok"
    await outbox.keepMine(outbox.entries()[0])
    expect(outbox.entries()).toEqual([])
    expect(sent.at(-1)?.command.baseVersion).toBe(5)

    // submit offline, flush into conflict, then useTheirs
    online = false
    serverCopy = item("u", 9, "Theirs")
    await outbox.submit({ kind: "update", entityId: "u", payload: text("Local"), version: 1 })
    mode = "conflict"
    online = true
    await outbox.flush()
    expect(outbox.entries()[0].status).toBe("conflict")

    await outbox.useTheirs(outbox.entries()[0])
    expect(outbox.entries()).toEqual([])
  })
})

describeOutboxStoreContract("createMemoryOutboxStore", () => createMemoryOutboxStore())
describeOutboxStoreContract("store without getEntry", () => {
  const inner = createMemoryOutboxStore<{ title: string }, { version: number }>()
  return {
    readOutbox: () => inner.readOutbox(),
    putEntry: (entry) => inner.putEntry(entry),
    removeEntry: (seq) => inner.removeEntry(seq),
  }
})
