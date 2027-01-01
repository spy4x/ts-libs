import { expect } from "@std/expect"
import { describe, it } from "@std/testing/bdd"
import { loggedErrors } from "@integration-testing"
import { IDBFactory } from "npm:fake-indexeddb@6.2.5"
import { type CallPort, createHttpCallPort } from "./calls.ts"
import { ConnectionLostError } from "./client-transport.ts"
import {
  classifyByCode,
  type Collections,
  type CollectionsOptions,
  createCollections,
  defineCollection,
  type ReferenceRemoved,
} from "./collections.ts"
import { RealtimeRequestError } from "./errors.ts"
import { createIndexedDbOutboxStore } from "./outbox-indexeddb.ts"
import {
  createMemoryOutboxStore,
  createPromiseLock,
  type Outbox,
  type OutboxChannel,
  type OutboxEntry,
  type OutboxLock,
  type OutboxStore,
} from "./outbox.ts"
import { channelPair, FakeChannel } from "./testing.ts"

// Two fake aggregates. A "tag" is the parent; a "note" is the child and names tags by id.

interface Tag {
  id: string
  version: number
  name: string
}
interface TagPayload {
  name: string
}
interface Note {
  id: string
  version: number
  title: string
  tagIds: string[]
  group: string
}
interface NotePayload {
  title: string
  tagIds: string[]
  group: string
}

const VERSION_CONFLICT = "VERSION_CONFLICT"
const REFUSED = "REFUSED"

function refusal(code: string): RealtimeRequestError {
  return new RealtimeRequestError("conflict", `the server said ${code}`, { code })
}

/** A calls port the test steers: it records every call and answers like a small server. */
function fakeServer() {
  const calls: { name: string; payload: Record<string, unknown>; key?: string }[] = []
  const state = {
    /** The page cannot send: `canSend` is false and nothing leaves. */
    offline: false,
    /** A send is made but the connection drops before an answer. */
    lose: false,
    /** Refuses a command; return the error to throw. */
    refuse: undefined as
      | undefined
      | ((name: string, payload: Record<string, unknown>) => Error | undefined),
    /** What a query for an entity answers with. */
    tags: new Map<string, Tag>(),
    /** Refuses every query with this error instead. */
    refuseQuery: undefined as Error | undefined,
  }
  const port: CallPort = {
    command(name, payload, options) {
      const body = payload as Record<string, unknown>
      calls.push({ name, payload: body, key: options?.idempotencyKey })
      if (state.lose) return Promise.reject(new ConnectionLostError(`lost`))
      const error = state.refuse?.(name, body)
      if (error) return Promise.reject(error)
      if (name.endsWith(`.delete`)) return Promise.resolve({})
      const version = (body.version as number | undefined ?? 0) + 1
      return Promise.resolve(
        name.startsWith(`tag.`) ? { tag: { ...body, version } } : { note: { ...body, version } },
      )
    },
    query(_name, payload) {
      if (state.refuseQuery) return Promise.reject(state.refuseQuery)
      const tag = state.tags.get((payload as { id: string }).id)
      return tag ? Promise.resolve({ tag }) : Promise.reject(refusal(`NOT_FOUND`))
    },
  }
  return { calls, state, port, names: () => calls.map((call) => call.name) }
}

const classify = classifyByCode({
  version: VERSION_CONFLICT,
  notFound: `NOT_FOUND`,
  alreadyExists: `ID_TAKEN`,
})

function tagDefinition(
  options: {
    store?: ReturnType<typeof createMemoryOutboxStore<TagPayload, Tag>>
    database?: string
  } = {},
) {
  return defineCollection<TagPayload, Tag>({
    name: `tags`,
    database: options.database ?? `tags`,
    store: options.store,
    toCall: (command) => ({
      name: `tag.${command.kind}`,
      payload: { id: command.entityId, ...command.payload, version: command.baseVersion },
    }),
    toQuery: (entityId) => ({ name: `tag.get`, payload: { id: entityId } }),
    entityFrom: (answer) => (answer as { tag?: Tag }).tag,
    matchesUpdate: (payload: TagPayload, server: Tag) => payload.name === server.name,
    classify,
    messages: { version: `Someone else changed this tag.` },
    itemId: (tag) => tag.id,
    queuedItem: (entry) => ({ id: entry.entityId, version: 0, name: entry.payload.name }),
    applyEdit: (tag, entry) => ({ ...tag, name: entry.payload.name }),
  })
}

function noteDefinition(
  options: { store?: ReturnType<typeof createMemoryOutboxStore<NotePayload, Note>> } = {},
) {
  return defineCollection<NotePayload, Note>({
    name: `notes`,
    database: `notes`,
    store: options.store,
    toCall: (command) => ({
      name: `note.${command.kind}`,
      payload: { id: command.entityId, ...command.payload, version: command.baseVersion },
    }),
    toQuery: (entityId) => ({ name: `note.get`, payload: { id: entityId } }),
    entityFrom: (answer) => (answer as { note?: Note }).note,
    classify,
    itemId: (note) => note.id,
    queuedItem: (entry) => ({ id: entry.entityId, version: 0, ...entry.payload }),
    applyEdit: (note, entry) => ({ ...note, ...entry.payload }),
    inScope: (entry, group) => entry.payload.group === group,
    dependencies: {
      parents: [`tags`],
      on: (entry) =>
        entry.kind === `delete`
          ? []
          : entry.payload.tagIds.map((entityId) => ({ collection: `tags`, entityId })),
      without: (payload, parent) => ({
        ...payload,
        tagIds: payload.tagIds.filter((id) => id !== parent.entityId),
      }),
    },
  })
}

function note(title: string, tagIds: string[] = [], group = `g1`): NotePayload {
  return { title, tagIds, group }
}

/** Two collections over memory stores, a fake server, a counting key source and a fixed clock. */
function setup(overrides: Partial<CollectionsOptions> = {}) {
  const server = fakeServer()
  const stores = {
    tags: createMemoryOutboxStore<TagPayload, Tag>(),
    notes: createMemoryOutboxStore<NotePayload, Note>(),
  }
  const tagsDefinition = tagDefinition({ store: stores.tags })
  const notesDefinition = noteDefinition({ store: stores.notes })
  const removed: ReferenceRemoved[] = []
  let keys = 0
  const layer: Collections = createCollections({
    collections: [tagsDefinition, notesDefinition],
    calls: server.port,
    canSend: () => !server.state.offline,
    newKey: () => `key-${++keys}`,
    now: () => `2026-10-10T00:00:00.000Z`,
    onReferenceRemoved: (event) => removed.push(event),
    ...overrides,
  })
  return {
    server,
    stores,
    removed,
    layer,
    tags: layer.get(tagsDefinition),
    notes: layer.get(notesDefinition),
    /** The note queue as a list of `[id, tag ids]`. */
    queuedNotes: () =>
      layer.get(notesDefinition).outbox.entries().map((e) => [e.entityId, e.payload.tagIds]),
  }
}

/** A tag create the server will keep refusing for good, so it ends as a conflict after a flush. */
function refuseTagCreates(server: ReturnType<typeof fakeServer>) {
  server.state.refuse = (name) => name === `tag.create` ? refusal(REFUSED) : undefined
}

it("saves the latest edit after a lost reply and repeated offline merges", async () => {
  const { server, tags, layer } = setup()
  const edit = (name: string) =>
    tags.outbox.submit({ kind: "update", entityId: "t", version: 1, payload: { name } })
  server.state.lose = true
  await edit("first")
  server.state.tags.set("t", { id: "t", name: "first", version: 2 })
  server.state.offline = true
  for (let i = 1; i <= 20; i++) await edit(String(i))
  server.state.offline = server.state.lose = false
  server.state.refuse = (_, body) => body.version === 1 ? refusal(VERSION_CONFLICT) : undefined
  await layer.flush()
  expect(server.calls.map(({ payload, key }) => [payload.name, payload.version, key])).toEqual([
    ["first", 1, "key-1"],
    ["20", 1, "key-2"],
    ["20", 2, "key-3"],
  ])
  expect(tags.outbox.entries()).toEqual([])
})

describe(`a collection's overlay of its queue on a list`, () => {
  it(`shows a queued create at the top of the list`, async () => {
    const { server, tags } = setup()
    server.state.offline = true
    await tags.outbox.submit({ kind: `create`, entityId: `t-new`, payload: { name: `New` } })

    const list = await tags.overlay([{ id: `t1`, version: 2, name: `One` }])

    expect(list).toEqual([
      { id: `t-new`, version: 0, name: `New` },
      { id: `t1`, version: 2, name: `One` },
    ])
  })

  it(`hides the row of a queued delete`, async () => {
    const { server, tags } = setup()
    server.state.offline = true
    await tags.outbox.submit({
      kind: `delete`,
      entityId: `t1`,
      payload: { name: `One` },
      version: 2,
    })

    const list = await tags.overlay([
      { id: `t1`, version: 2, name: `One` },
      { id: `t2`, version: 1, name: `Two` },
    ])

    expect(list.map((tag) => tag.id)).toEqual([`t2`])
  })

  it(`replaces the row with a queued edit`, async () => {
    const { server, tags } = setup()
    server.state.offline = true
    await tags.outbox.submit({
      kind: `update`,
      entityId: `t1`,
      payload: { name: `Renamed` },
      version: 2,
    })

    const list = await tags.overlay([{ id: `t1`, version: 2, name: `One` }])

    expect(list).toEqual([{ id: `t1`, version: 2, name: `Renamed` }])
  })

  it(`leaves out the queued writes of another scope`, async () => {
    const { server, notes } = setup()
    server.state.offline = true
    await notes.outbox.submit({ kind: `create`, entityId: `n1`, payload: note(`In g1`, [], `g1`) })
    await notes.outbox.submit({ kind: `create`, entityId: `n2`, payload: note(`In g2`, [], `g2`) })

    const list = await notes.overlay([], `g2`)

    expect(list.map((n) => n.id)).toEqual([`n2`])
  })

  it(`shows a create whose answer was lost and that was renamed offline, until the list has it`, async () => {
    const { server, tags } = setup()
    server.state.lose = true
    await tags.outbox.submit({ kind: `create`, entityId: `t-new`, payload: { name: `New` } })
    server.state.offline = true
    await tags.outbox.submit({
      kind: `update`,
      entityId: `t-new`,
      payload: { name: `Renamed` },
      version: 0,
    })

    expect(await tags.overlay([])).toEqual([{ id: `t-new`, version: 0, name: `Renamed` }])
    expect(await tags.overlay([{ id: `t-new`, version: 1, name: `New` }])).toEqual([
      { id: `t-new`, version: 1, name: `Renamed` },
    ])
  })

  it(`applies the entries it is given, without reading the store`, async () => {
    const { server, tags } = setup()
    server.state.offline = true
    await tags.outbox.submit({ kind: `create`, entityId: `t-new`, payload: { name: `New` } })

    const list = tags.applyQueued([], tags.outbox.entries())

    expect(list.map((tag) => tag.id)).toEqual([`t-new`])
  })
})

describe(`a collection over a queue an app wrote before`, () => {
  it(`sends an entry found in the database the adapter names, with its stored key`, async () => {
    const indexedDB = new IDBFactory() as unknown as IDBFactory
    const database = `offline:user:7:outbox`
    const earlier = createIndexedDbOutboxStore<TagPayload, Tag>({ name: database, indexedDB })
    const entry: OutboxEntry<TagPayload, Tag> = {
      key: `stored-key`,
      entityId: `t-old`,
      kind: `create`,
      payload: { name: `From before` },
      baseVersion: 0,
      attempted: false,
      status: `pending`,
      queuedAt: `2026-10-01T00:00:00.000Z`,
    }
    await earlier.putEntry(entry)
    const server = fakeServer()
    const layer = createCollections({
      collections: [tagDefinition({ database })],
      calls: server.port,
      canSend: () => true,
      indexedDB,
    })

    await layer.reload()
    await layer.flush()

    expect(server.calls).toEqual([{
      name: `tag.create`,
      payload: { id: `t-old`, name: `From before`, version: 0 },
      key: `stored-key`,
    }])
    expect(await earlier.readOutbox()).toEqual([])
  })
})

describe(`collections sent through one ordered flush`, () => {
  it(`sends a parent's queue before a child's, whatever order they were queued in`, async () => {
    const { server, tags, notes, layer } = setup()
    server.state.offline = true
    await notes.outbox.submit({ kind: `create`, entityId: `n1`, payload: note(`Note`, [`t-new`]) })
    await tags.outbox.submit({ kind: `create`, entityId: `t-new`, payload: { name: `Tag` } })

    server.state.offline = false
    await layer.flush()

    expect(server.names()).toEqual([`tag.create`, `note.create`])
  })

  it("skips the conflict query when the user changes during a refused write", async () => {
    const { server, tags, layer, stores } = setup()
    server.state.offline = true
    await tags.outbox.submit({
      kind: "update",
      entityId: "t1",
      payload: { name: "Mine" },
      version: 2,
    })
    server.state.offline = false
    server.state.refuse = () => {
      server.state.offline = true
      return refusal(VERSION_CONFLICT)
    }
    let queries = 0
    server.port.query = () => {
      queries++
      return Promise.resolve({ tag: { id: "t1", name: "Theirs", version: 3 } })
    }
    await layer.flush()
    expect(server.names()).toEqual(["tag.update"])
    expect(queries).toBe(0)
    expect((await stores.tags.readOutbox()).map((e) => [e.key, e.status])).toEqual([
      ["key-1", "pending"],
    ])
  })

  it(`files a stale write as a conflict when the read of the server's copy is forbidden`, async () => {
    const { server, tags, layer } = setup()
    server.state.offline = true
    await tags.outbox.submit({
      kind: `update`,
      entityId: `t1`,
      payload: { name: `Mine` },
      version: 2,
    })
    await tags.outbox.submit({ kind: `create`, entityId: `t-new`, payload: { name: `Tag` } })
    server.state.offline = false
    server.state.refuse = (name) => name === `tag.update` ? refusal(VERSION_CONFLICT) : undefined
    server.state.refuseQuery = new RealtimeRequestError(`forbidden`, `no access`, { code: `NO` })

    await layer.flush()

    expect(server.names()).toEqual([`tag.update`, `tag.create`])
    expect(tags.outbox.entries().map((e) => [e.entityId, e.status, e.conflict?.reason])).toEqual([
      [`t1`, `conflict`, `rejected`],
    ])
  })

  it(`holds a note made online back while a tag it names is still queued`, async () => {
    const { server, tags, notes, layer } = setup()
    server.state.lose = true
    const tagOutcome = await tags.outbox.submit({
      kind: `create`,
      entityId: `t-new`,
      payload: { name: `Tag` },
    })
    expect(tagOutcome.kind).toBe(`queued`)

    const outcome = await notes.outbox.submit({
      kind: `create`,
      entityId: `n1`,
      payload: note(`Note`, [`t-new`]),
    })

    expect(outcome.kind).toBe(`queued`)
    expect(server.names()).toEqual([`tag.create`, `tag.create`])
    server.state.lose = false
    await layer.flush()
    expect(server.names().slice(2)).toEqual([`tag.create`, `note.create`])
  })

  it(`sends the whole queue, parents first, when a write is made online`, async () => {
    const { server, tags, notes } = setup()
    server.state.offline = true
    await notes.outbox.submit({
      kind: `create`,
      entityId: `n1`,
      payload: note(`Queued`, [`t-new`]),
    })
    await tags.outbox.submit({ kind: `create`, entityId: `t-new`, payload: { name: `Tag` } })
    server.state.offline = false

    const outcome = await notes.outbox.submit({
      kind: `create`,
      entityId: `n2`,
      payload: note(`Made online`, [`t-new`]),
    })

    expect(outcome.kind).toBe(`sent`)
    expect(server.calls.map((c) => [c.name, c.payload.id])).toEqual([
      [`tag.create`, `t-new`],
      [`note.create`, `n1`],
      [`note.create`, `n2`],
    ])
  })

  it(`sends nothing while the app says it cannot send`, async () => {
    const { server, tags, notes, layer } = setup()
    server.state.offline = true
    await tags.outbox.submit({ kind: `create`, entityId: `t-new`, payload: { name: `Tag` } })
    await notes.outbox.submit({ kind: `create`, entityId: `n1`, payload: note(`Note`) })

    await layer.flush()

    expect(server.calls).toEqual([])
    expect(tags.outbox.entries().length + notes.outbox.entries().length).toBe(2)
  })

  it(`runs every collection's steps under the one lock it was given`, async () => {
    let holders = 0
    let mostAtOnce = 0
    const inner = createPromiseLock()
    const lock: OutboxLock = (work) =>
      inner(async () => {
        holders++
        mostAtOnce = Math.max(mostAtOnce, holders)
        try {
          return await work()
        } finally {
          holders--
        }
      })
    let used = 0
    const counted: OutboxLock = (work) => {
      used++
      return lock(work)
    }
    const { server, tags, notes } = setup({ lock: counted })
    server.state.offline = true
    await tags.outbox.submit({ kind: `create`, entityId: `t-new`, payload: { name: `Tag` } })
    await notes.outbox.submit({ kind: `create`, entityId: `n1`, payload: note(`Note`, [`t-new`]) })
    server.state.offline = false
    used = 0

    await Promise.all([tags.outbox.flush(), notes.outbox.flush()])

    expect(used).toBeGreaterThan(0)
    expect(mostAtOnce).toBe(1)
    expect(server.names()).toEqual([`tag.create`, `note.create`])
  })
})

describe(`a child waiting for its parent`, () => {
  it(`reports a note behind a queued tag as waiting, not on the person`, async () => {
    const { server, tags, notes, layer } = setup()
    server.state.lose = true
    await tags.outbox.submit({ kind: `create`, entityId: `t-new`, payload: { name: `Tag` } })
    await notes.outbox.submit({ kind: `create`, entityId: `n1`, payload: note(`Note`, [`t-new`]) })

    expect(layer.waiting()).toEqual([{
      collection: `notes`,
      entityId: `n1`,
      blockedBy: [{ collection: `tags`, entityId: `t-new`, status: `pending` }],
      onPerson: false,
    }])
  })

  it(`holds a note back while a tag it names is in conflict, and says the person must choose`, async () => {
    const { server, tags, notes, layer } = setup()
    server.state.tags.set(`t1`, { id: `t1`, version: 5, name: `Theirs` })
    server.state.offline = true
    await tags.outbox.submit({
      kind: `update`,
      entityId: `t1`,
      payload: { name: `Mine` },
      version: 2,
    })
    await notes.outbox.submit({ kind: `create`, entityId: `n1`, payload: note(`Note`, [`t1`]) })
    server.state.offline = false
    server.state.refuse = (name) => name === `tag.update` ? refusal(VERSION_CONFLICT) : undefined

    await layer.flush()

    expect(tags.outbox.entries()[0].status).toBe(`conflict`)
    expect(tags.outbox.entries()[0].conflict?.message).toBe(`Someone else changed this tag.`)
    expect(server.names()).toEqual([`tag.update`])
    expect(layer.waiting()).toEqual([{
      collection: `notes`,
      entityId: `n1`,
      blockedBy: [{ collection: `tags`, entityId: `t1`, status: `conflict` }],
      onPerson: true,
    }])
  })

  it(`sends the note once the person keeps their tag`, async () => {
    const { server, tags, notes, layer } = setup()
    server.state.tags.set(`t1`, { id: `t1`, version: 5, name: `Theirs` })
    server.state.offline = true
    await tags.outbox.submit({
      kind: `update`,
      entityId: `t1`,
      payload: { name: `Mine` },
      version: 2,
    })
    await notes.outbox.submit({ kind: `create`, entityId: `n1`, payload: note(`Note`, [`t1`]) })
    server.state.offline = false
    server.state.refuse = (name) => name === `tag.update` ? refusal(VERSION_CONFLICT) : undefined
    await layer.flush()
    server.state.refuse = undefined

    await tags.outbox.keepMine(tags.outbox.entries()[0])

    expect(server.names()).toEqual([`tag.update`, `tag.update`, `note.create`])
    expect(layer.waiting()).toEqual([])
    expect(notes.outbox.entries()).toEqual([])
  })

  it(`still sends a note that names no waiting tag`, async () => {
    const { server, tags, notes, layer } = setup()
    server.state.lose = true
    await tags.outbox.submit({ kind: `create`, entityId: `t-new`, payload: { name: `Tag` } })
    server.state.lose = false
    server.state.refuse = (name) => name === `tag.create` ? refusal(REFUSED) : undefined
    await notes.outbox.submit({
      kind: `create`,
      entityId: `n-waits`,
      payload: note(`Waits`, [`t-new`]),
    })
    await notes.outbox.submit({ kind: `create`, entityId: `n-free`, payload: note(`Free`) })

    await layer.flush()

    expect(server.calls.filter((c) => c.name === `note.create`).map((c) => c.payload.id)).toEqual([
      `n-free`,
    ])
    expect(layer.waiting().map((w) => w.entityId)).toEqual([`n-waits`])
  })

  it(`does not list a note that is itself in conflict as waiting`, async () => {
    const { server, tags, stores, layer } = setup()
    server.state.offline = true
    await tags.outbox.submit({ kind: `create`, entityId: `t-new`, payload: { name: `Tag` } })
    await stores.notes.putEntry({
      key: `k`,
      entityId: `n1`,
      kind: `update`,
      payload: note(`One`, [`t-new`]),
      baseVersion: 2,
      attempted: true,
      status: `conflict`,
      conflict: { reason: `version`, message: `changed`, server: null },
      queuedAt: `2026-10-10T00:00:00.000Z`,
    })
    await layer.reload()

    expect(layer.waiting()).toEqual([])
  })

  it(`tells subscribers when a queue changes`, async () => {
    const { server, tags, layer } = setup()
    server.state.offline = true
    let told = 0
    const stop = layer.subscribe(() => told++)

    await tags.outbox.submit({ kind: `create`, entityId: `t-new`, payload: { name: `Tag` } })
    const afterSubmit = told
    stop()
    await tags.outbox.withdraw(`t-new`)

    expect(afterSubmit).toBeGreaterThan(0)
    expect(told).toBe(afterSubmit)
  })

  it(`still tells the second subscriber when the first throws`, async () => {
    const { server, tags, layer } = setup()
    server.state.offline = true
    let told = 0
    layer.subscribe(() => {
      throw new Error(`subscriber bug`)
    })
    layer.subscribe(() => told++)
    const original = console.error
    const logged: unknown[][] = []
    console.error = (...args: unknown[]) => logged.push(args)
    try {
      await tags.outbox.submit({ kind: `create`, entityId: `t-new`, payload: { name: `Tag` } })
    } finally {
      console.error = original
    }

    expect(told).toBeGreaterThan(0)
    expect(logged.length).toBeGreaterThan(0)
    expect(String(logged[0][0])).toContain(`collections`)
  })
})

describe(`a parent that will never exist`, () => {
  /** A tag create and two notes naming it, queued offline. */
  async function queued() {
    const h = setup()
    h.server.state.offline = true
    await h.tags.outbox.submit({ kind: `create`, entityId: `t-new`, payload: { name: `Tag` } })
    await h.notes.outbox.submit({
      kind: `create`,
      entityId: `n1`,
      payload: note(`One`, [`t-new`, `t-old`]),
    })
    await h.notes.outbox.submit({ kind: `create`, entityId: `n2`, payload: note(`Two`, [`t-old`]) })
    return h
  }

  it(`removes the tag from the queued notes when its create is withdrawn`, async () => {
    const h = await queued()

    const withdrawn = await h.tags.outbox.withdraw(`t-new`)

    expect(withdrawn).toBe(true)
    expect(h.queuedNotes()).toEqual([[`n1`, [`t-old`]], [`n2`, [`t-old`]]])
    expect(h.removed).toEqual([{
      parent: { collection: `tags`, entityId: `t-new` },
      reason: `withdrawn`,
      children: [{ collection: `notes`, entityId: `n1` }],
    }])
  })

  it(`removes the tag from the queued notes when it is created and deleted before any send`, async () => {
    const h = await queued()

    const outcome = await h.tags.outbox.submit({
      kind: `delete`,
      entityId: `t-new`,
      payload: { name: `Tag` },
      version: 1,
    })

    expect(outcome.kind).toBe(`dropped`)
    expect(h.queuedNotes()).toEqual([[`n1`, [`t-old`]], [`n2`, [`t-old`]]])
    expect(h.removed.map((e) => e.reason)).toEqual([`dropped`])
  })

  it(`removes the tag from the queued notes when the person discards a refused create`, async () => {
    const h = await queued()
    refuseTagCreates(h.server)
    h.server.state.offline = false
    await h.layer.flush()
    expect(h.tags.outbox.entries()[0].status).toBe(`conflict`)
    // Note two names no tag in the way and went; note one waits for the person's choice.
    expect(h.server.calls.map((c) => [c.name, c.payload.id])).toEqual([
      [`tag.create`, `t-new`],
      [`note.create`, `n2`],
    ])

    await h.tags.outbox.useTheirs(h.tags.outbox.entries()[0])
    h.server.state.refuse = undefined
    await h.layer.flush()

    expect(h.removed.map((e) => e.reason)).toEqual([`discarded`])
    expect(h.server.calls.at(-1)).toMatchObject({
      name: `note.create`,
      payload: { id: `n1`, tagIds: [`t-old`] },
    })
  })

  it(`removes the tag from the queued notes when the create is refused to the person who made it`, async () => {
    const h = setup()
    h.server.state.offline = true
    await h.notes.outbox.submit({ kind: `create`, entityId: `n1`, payload: note(`One`, [`t-new`]) })
    h.server.state.offline = false
    refuseTagCreates(h.server)

    const outcome = await h.tags.outbox.submit({
      kind: `create`,
      entityId: `t-new`,
      payload: { name: `Tag` },
    })

    expect(outcome.kind).toBe(`failed`)
    expect(h.removed.map((e) => e.reason)).toEqual([`discarded`])
    expect(h.server.calls.find((c) => c.name === `note.create`)?.payload.tagIds).toEqual([])
  })

  it(`sends the notes without the tag once it is gone`, async () => {
    const h = await queued()
    await h.tags.outbox.withdraw(`t-new`)
    h.server.state.offline = false

    await h.layer.flush()

    expect(h.server.calls.map((c) => [c.name, c.payload.tagIds])).toEqual([
      [`note.create`, [`t-old`]],
      [`note.create`, [`t-old`]],
    ])
  })

  /** A note whose create was sent once and may have arrived, queued behind a tag. */
  async function attemptedNote() {
    const h = setup()
    h.server.state.offline = true
    await h.tags.outbox.submit({ kind: `create`, entityId: `t-new`, payload: { name: `Tag` } })
    await h.stores.notes.putEntry({
      key: `old-key`,
      entityId: `n1`,
      kind: `create`,
      payload: note(`One`, [`t-new`]),
      baseVersion: 0,
      attempted: true,
      status: `pending`,
      queuedAt: `2026-10-10T00:00:00.000Z`,
    })
    await h.layer.reload()
    await h.tags.outbox.withdraw(`t-new`)
    return h
  }

  it(`keeps the key and the attempted mark of a note whose send may have reached the server`, async () => {
    const h = await attemptedNote()

    const [entry] = await h.stores.notes.readOutbox()

    expect(entry.payload.tagIds).toEqual([])
    expect(entry.key).toBe(`old-key`)
    expect(entry.attempted).toBe(true)
  })

  it(`still queues a delete, not a drop, for a stripped note whose send may have arrived`, async () => {
    const h = await attemptedNote()

    const outcome = await h.notes.outbox.submit({
      kind: `delete`,
      entityId: `n1`,
      payload: note(`One`),
      version: 1,
    })

    expect(outcome.kind).not.toBe(`dropped`)
    expect(h.notes.outbox.entries().map((e) => [e.entityId, e.kind])).toEqual([[`n1`, `delete`]])
  })

  it(`still refuses to withdraw a stripped note whose send may have arrived`, async () => {
    const h = await attemptedNote()

    expect(await h.notes.outbox.withdraw(`n1`)).toBe(false)
    expect(h.notes.outbox.entries().length).toBe(1)
  })

  it(`also removes the tag from the earlier text of an edited note, so withdrawing the edit does not bring it back`, async () => {
    const h = setup()
    h.server.state.offline = true
    await h.tags.outbox.submit({ kind: `create`, entityId: `t-new`, payload: { name: `Tag` } })
    await h.notes.outbox.submit({ kind: `create`, entityId: `n1`, payload: note(`One`, [`t-new`]) })
    await h.notes.outbox.submit({
      kind: `update`,
      entityId: `n1`,
      payload: note(`One, edited`, [`t-new`, `t-old`]),
      version: 0,
    })

    await h.tags.outbox.withdraw(`t-new`)
    await h.notes.outbox.withdraw(`n1`)

    expect(h.queuedNotes()).toEqual([[`n1`, []]])
  })

  it("undo cannot restore a withdrawn tag omitted by the latest edit", async () => {
    const h = await queued()
    await h.notes.outbox.submit({
      kind: "update",
      entityId: "n1",
      payload: note("Edited"),
      version: 0,
    })
    await h.tags.outbox.withdraw("t-new")
    await h.notes.outbox.withdraw("n1")

    expect(h.queuedNotes()).toEqual([["n1", ["t-old"]], ["n2", ["t-old"]]])
  })

  it("cleans two notes but leaves the delete payload alone", async () => {
    const h = await queued()
    await h.notes.outbox.submit({
      kind: "update",
      entityId: "n3",
      payload: note("Earlier", ["t-new"]),
      version: 2,
    })
    const payload = note("Deleted", ["t-new"])
    await h.notes.outbox.submit({ kind: "delete", entityId: "n3", payload, version: 2 })
    await h.tags.outbox.withdraw("t-new")

    expect(h.notes.outbox.entries().find((entry) => entry.entityId === "n3")).toMatchObject({
      kind: "delete",
      payload,
      before: { payload: note("Earlier"), baseVersion: 2 },
    })
    expect(h.removed.map((event) => event.children.map((child) => child.entityId))).toEqual([
      ["n1", "n3"],
    ])
  })

  it("sends a clean create after reopening IndexedDB and undoing two edits", async () => {
    const indexedDB = new IDBFactory() as unknown as IDBFactory
    const server = fakeServer()
    server.state.offline = true
    const tags = tagDefinition()
    const notes = noteDefinition()
    const events: ReferenceRemoved[] = []
    const channel = new FakeChannel()
    const options = {
      collections: [tags, notes],
      indexedDB,
      calls: server.port,
      canSend: () => !server.state.offline,
      onReferenceRemoved: (event: ReferenceRemoved) => events.push(event),
    }
    const layer = createCollections({
      ...options,
      channel: (name) => name === "notes" ? channel : new FakeChannel(),
    })
    const outbox = layer.get(notes).outbox
    await layer.get(tags).outbox.submit({
      kind: "create",
      entityId: "t-new",
      payload: { name: "Tag" },
    })
    await outbox.submit({
      kind: "create",
      entityId: "n1",
      payload: note("Original", ["t-new", "t-old"], "g2"),
    })
    for (const title of ["Middle", "Latest"]) {
      await outbox.submit({ kind: "update", entityId: "n1", payload: note(title), version: 0 })
    }
    const [entry] = outbox.entries()
    const posted = channel.posted
    await layer.get(tags).outbox.withdraw("t-new")
    channel.close()

    const reopened = createCollections(options)
    await reopened.reload()
    const restored = reopened.get(notes).outbox
    await restored.withdraw("n1")
    await restored.withdraw("n1")
    server.state.offline = false
    await reopened.flush()

    expect(server.calls).toEqual([{
      name: "note.create",
      payload: { id: "n1", ...note("Original", ["t-old"], "g2"), version: 0 },
      key: entry.before!.before!.key,
    }])
    expect(channel.posted).toBe(posted + 1)
    expect(events.map((event) => event.children)).toEqual([[{
      collection: "notes",
      entityId: "n1",
    }]])
    expect(outbox.entries()).toEqual([{
      ...entry,
      before: {
        ...entry.before,
        before: { ...entry.before!.before, payload: note("Original", ["t-old"], "g2") },
      },
    }])
  })

  it("skips unrelated edits even when the adapter always copies the payload", async () => {
    const h = setup()
    h.server.state.offline = true
    await h.tags.outbox.submit({ kind: "create", entityId: "t-new", payload: { name: "Tag" } })
    await h.notes.outbox.submit({ kind: "create", entityId: "n1", payload: note("One", ["t-old"]) })
    await h.notes.outbox.submit({
      kind: "update",
      entityId: "n1",
      payload: note("Edited"),
      version: 0,
    })
    let writes = 0
    const put = h.stores.notes.putEntry
    h.stores.notes.putEntry = (entry) => {
      writes++
      return put(entry)
    }

    await h.tags.outbox.withdraw("t-new")

    expect(h.removed).toEqual([])
    expect(writes).toBe(0)
  })

  it(`leaves a note that does not name the tag untouched`, async () => {
    const h = setup()
    h.server.state.offline = true
    await h.tags.outbox.submit({ kind: `create`, entityId: `t-new`, payload: { name: `Tag` } })
    await h.notes.outbox.submit({ kind: `create`, entityId: `n1`, payload: note(`One`, [`t-old`]) })

    await h.tags.outbox.withdraw(`t-new`)

    expect(h.removed).toEqual([])
    expect(h.queuedNotes()).toEqual([[`n1`, [`t-old`]]])
  })

  it(`does not touch the notes when a queued tag edit is withdrawn`, async () => {
    const h = setup()
    h.server.state.offline = true
    await h.tags.outbox.submit({
      kind: `update`,
      entityId: `t1`,
      payload: { name: `Mine` },
      version: 2,
    })
    await h.notes.outbox.submit({ kind: `create`, entityId: `n1`, payload: note(`One`, [`t1`]) })

    await h.tags.outbox.withdraw(`t1`)

    expect(h.queuedNotes()).toEqual([[`n1`, [`t1`]]])
  })
})

describe(`a parent that will never exist, for an adapter that keeps the reference`, () => {
  it(`rewrites nothing and reports nothing when the adapter returns the payload as it was`, async () => {
    const server = fakeServer()
    const stores = {
      tags: createMemoryOutboxStore<TagPayload, Tag>(),
      notes: createMemoryOutboxStore<NotePayload, Note>(),
    }
    const notesDefinition = noteDefinition({ store: stores.notes })
    const stubborn = {
      ...notesDefinition,
      dependencies: { ...notesDefinition.dependencies!, without: (p: NotePayload) => p },
    }
    const removed: ReferenceRemoved[] = []
    const tagsDefinition = tagDefinition({ store: stores.tags })
    const layer = createCollections({
      collections: [tagsDefinition, stubborn],
      calls: server.port,
      canSend: () => !server.state.offline,
      onReferenceRemoved: (event) => removed.push(event),
    })
    server.state.offline = true
    await layer.get(tagsDefinition).outbox.submit({
      kind: `create`,
      entityId: `t-new`,
      payload: { name: `Tag` },
    })
    await layer.get(stubborn).outbox.submit({
      kind: `create`,
      entityId: `n1`,
      payload: note(`One`, [`t-new`]),
    })
    await layer.get(stubborn).outbox.submit({
      kind: "update",
      entityId: "n1",
      payload: note("Edited", ["t-new"]),
      version: 0,
    })
    const before = await stores.notes.readOutbox()
    let writes = 0
    const put = stores.notes.putEntry
    stores.notes.putEntry = (entry) => {
      writes++
      return put(entry)
    }

    await layer.get(tagsDefinition).outbox.withdraw(`t-new`)

    expect(removed).toEqual([])
    expect(writes).toBe(0)
    expect(await stores.notes.readOutbox()).toEqual(before)
  })
})

describe(`a refused write that is not a create`, () => {
  it(`keeps the tag in the notes when a tag edit is refused to the person who made it`, async () => {
    const h = setup()
    h.server.state.offline = true
    await h.notes.outbox.submit({ kind: `create`, entityId: `n1`, payload: note(`One`, [`t1`]) })
    h.server.state.offline = false
    h.server.state.refuse = (name) => name === `tag.update` ? refusal(REFUSED) : undefined

    const outcome = await h.tags.outbox.submit({
      kind: `update`,
      entityId: `t1`,
      payload: { name: `Mine` },
      version: 2,
    })

    expect(outcome.kind).toBe(`failed`)
    expect(h.removed).toEqual([])
    expect(h.queuedNotes()).toEqual([])
    expect(h.server.calls.find((c) => c.name === `note.create`)?.payload.tagIds).toEqual([`t1`])
  })

  it(`keeps the tag in the notes when the person discards a refused tag edit`, async () => {
    const h = setup()
    h.server.state.offline = true
    await h.tags.outbox.submit({
      kind: `update`,
      entityId: `t1`,
      payload: { name: `Mine` },
      version: 2,
    })
    await h.notes.outbox.submit({ kind: `create`, entityId: `n1`, payload: note(`One`, [`t1`]) })
    h.server.state.offline = false
    h.server.state.refuse = (name) => name === `tag.update` ? refusal(REFUSED) : undefined
    await h.layer.flush()
    expect(h.tags.outbox.entries()[0].status).toBe(`conflict`)
    h.server.state.refuse = undefined

    await h.tags.outbox.useTheirs(h.tags.outbox.entries()[0])
    await h.layer.flush()

    expect(h.removed).toEqual([])
    expect(h.server.calls.find((c) => c.name === `note.create`)?.payload.tagIds).toEqual([`t1`])
  })

  it(`keeps the tag in the notes when the person takes the server's tag over a lost create`, async () => {
    const h = setup()
    h.server.state.lose = true
    await h.tags.outbox.submit({ kind: `create`, entityId: `t`, payload: { name: `First` } })
    h.server.state.lose = false
    // The lost create arrived, and another device renamed the tag since.
    h.server.state.tags.set(`t`, { id: `t`, version: 2, name: `Theirs` })
    h.server.state.offline = true
    await h.tags.outbox.submit({
      kind: `update`,
      entityId: `t`,
      payload: { name: `Renamed` },
      version: 0,
    })
    await h.notes.outbox.submit({ kind: `create`, entityId: `n`, payload: note(`Note`, [`t`]) })
    h.server.state.offline = false
    h.server.state.refuse = (name) => name === `tag.update` ? refusal(VERSION_CONFLICT) : undefined
    await h.layer.flush()
    expect(h.tags.outbox.entries()[0].conflict?.reason).toBe(`version`)

    await h.tags.outbox.useTheirs(h.tags.outbox.entries()[0])
    h.server.state.refuse = undefined
    await h.layer.flush()

    expect(h.removed).toEqual([])
    expect(h.server.calls.find((c) => c.name === `note.create`)?.payload.tagIds).toEqual([`t`])
  })

  it(`takes the tag out of the notes when the person drops a renamed lost create the server lacks`, async () => {
    const h = setup()
    h.server.state.lose = true
    await h.tags.outbox.submit({ kind: `create`, entityId: `t`, payload: { name: `First` } })
    h.server.state.lose = false
    h.server.state.offline = true
    await h.tags.outbox.submit({
      kind: `update`,
      entityId: `t`,
      payload: { name: `Renamed` },
      version: 0,
    })
    await h.notes.outbox.submit({ kind: `create`, entityId: `n`, payload: note(`Note`, [`t`]) })
    h.server.state.offline = false
    // The server has no such tag, yet answers the edit as stale: the person sees it as gone.
    h.server.state.refuse = (name) => name === `tag.update` ? refusal(VERSION_CONFLICT) : undefined
    await h.layer.flush()
    expect(h.tags.outbox.entries()[0].conflict?.reason).toBe(`gone`)

    await h.tags.outbox.useTheirs(h.tags.outbox.entries()[0])
    h.server.state.refuse = undefined
    await h.layer.flush()

    expect(h.removed.map((event) => event.parent.entityId)).toEqual([`t`])
    expect(h.server.calls.find((c) => c.name === `note.create`)?.payload.tagIds).toEqual([])
  })
})

describe(`answers the library reads from the server`, () => {
  it(`shows a note the server no longer has as gone, not as an error`, async () => {
    const h = setup()
    h.server.state.offline = true
    await h.notes.outbox.submit({
      kind: `update`,
      entityId: `n1`,
      payload: note(`Mine`),
      version: 2,
    })
    h.server.state.offline = false
    h.server.state.refuse = (name) => name === `note.update` ? refusal(`NOT_FOUND`) : undefined

    await h.layer.flush()

    expect(h.notes.outbox.entries()[0].conflict?.reason).toBe(`gone`)
  })

  it(`does not read the answer to a delete as an entity`, async () => {
    // A strict adapter refuses any answer that is not an entity; a delete answers with none.
    const definition = {
      ...tagDefinition({ store: createMemoryOutboxStore<TagPayload, Tag>() }),
      entityFrom: (answer: unknown) => {
        const tag = (answer as { tag?: Tag }).tag
        if (!tag) throw new Error(`not an entity`)
        return tag
      },
    }
    const server = fakeServer()
    const layer = createCollections({
      collections: [definition],
      calls: server.port,
      canSend: () => true,
    })

    const outcome = await layer.get(definition).outbox.submit({
      kind: `delete`,
      entityId: `t1`,
      payload: { name: `One` },
      version: 2,
    })

    expect(outcome.kind).toBe(`sent`)
    expect(layer.get(definition).outbox.entries()).toEqual([])
  })
})

describe(`two tabs of one browser`, () => {
  /** Two layers over the same queues and the same lock, as two tabs share IndexedDB and Web Locks. */
  function twoTabs() {
    const server = fakeServer()
    const stores = {
      tags: createMemoryOutboxStore<TagPayload, Tag>(),
      notes: createMemoryOutboxStore<NotePayload, Note>(),
    }
    const lock = createPromiseLock()
    const tab = () => {
      const tags = tagDefinition({ store: stores.tags })
      const notes = noteDefinition({ store: stores.notes })
      let keys = 0
      const layer = createCollections({
        collections: [tags, notes],
        calls: server.port,
        canSend: () => !server.state.offline,
        lock,
        newKey: () => `key-${++keys}`,
      })
      return { layer, tags: layer.get(tags), notes: layer.get(notes) }
    }
    return { server, a: tab(), b: tab() }
  }

  it(`does not let one tab send a note before a tag the other tab queued`, async () => {
    const { server, a, b } = twoTabs()
    server.state.offline = true
    await a.tags.outbox.submit({ kind: `create`, entityId: `t-new`, payload: { name: `Tag` } })
    await a.notes.outbox.submit({
      kind: `create`,
      entityId: `n1`,
      payload: note(`Note`, [`t-new`]),
    })
    server.state.offline = false

    // Tab B never saw the tag queue; its own copy of it is empty.
    await b.notes.outbox.flush()

    expect(server.names()).toEqual([])
    await b.layer.flush()
    expect(server.names()).toEqual([`tag.create`, `note.create`])
  })

  it(`sends each entry once, parents first, when both tabs flush at the same time`, async () => {
    const { server, a, b } = twoTabs()
    server.state.offline = true
    await a.notes.outbox.submit({
      kind: `create`,
      entityId: `n1`,
      payload: note(`Note`, [`t-new`]),
    })
    await a.tags.outbox.submit({ kind: `create`, entityId: `t-new`, payload: { name: `Tag` } })
    server.state.offline = false

    await Promise.all([a.layer.flush(), b.layer.flush(), b.notes.outbox.flush()])

    expect(server.names()).toEqual([`tag.create`, `note.create`])
  })
})

describe(`a flush for the sync runner`, () => {
  it(`answers nothing once every queue is sent`, async () => {
    const { server, tags, layer } = setup()
    server.state.offline = true
    await tags.outbox.submit({ kind: `create`, entityId: `t-new`, payload: { name: `Tag` } })
    server.state.offline = false
    const flush = layer.syncFlush

    expect(await flush()).toBeUndefined()
    expect(server.names()).toEqual([`tag.create`])
  })

  it(`answers unreachable while an entry that nothing holds back is still pending`, async () => {
    const { server, tags, notes, layer } = setup()
    server.state.lose = true
    await tags.outbox.submit({ kind: `create`, entityId: `t-new`, payload: { name: `Tag` } })
    await notes.outbox.submit({ kind: `create`, entityId: `n1`, payload: note(`Note`, [`t-new`]) })

    expect(await layer.syncFlush()).toBe(`unreachable`)
  })

  for (const code of [`rate_limited`, `internal`] as const) {
    it(`keeps a queued write pending when its send is answered ${code}`, async () => {
      const { server, tags, layer } = setup()
      server.state.offline = true
      await tags.outbox.submit({ kind: `create`, entityId: `t-new`, payload: { name: `Tag` } })
      server.state.offline = false
      server.state.refuse = () => new RealtimeRequestError(code, `not now`)

      expect(await layer.syncFlush()).toBe(`unreachable`)
      expect(tags.outbox.entries().map((entry) => entry.status)).toEqual([`pending`])

      server.state.refuse = undefined
      expect(await layer.syncFlush()).toBeUndefined()
      expect(tags.outbox.entries()).toEqual([])
    })
  }

  for (const code of [`rate_limited`, `unauthorized`] as const) {
    it(`keeps a write pending however often its send is answered ${code}`, async () => {
      const { server, tags, layer } = setup()
      server.state.refuse = () => new RealtimeRequestError(code, `no`)
      await tags.outbox.submit({ kind: `create`, entityId: `t-new`, payload: { name: `Tag` } })
      for (let i = 0; i < 5; i++) await layer.syncFlush()

      expect(tags.outbox.entries().map((entry) => entry.status)).toEqual([`pending`])
    })
  }

  it(`sends the write queued behind one the server always answers internal`, async () => {
    const { server, tags, layer } = setup()
    server.state.offline = true
    await tags.outbox.submit({ kind: `create`, entityId: `t-bad`, payload: { name: `Bad` } })
    await tags.outbox.submit({ kind: `create`, entityId: `t-ok`, payload: { name: `Ok` } })
    server.state.offline = false
    server.state.refuse = (_name, payload) =>
      payload.id === `t-bad` ? new RealtimeRequestError(`internal`, `boom`) : undefined

    expect(await layer.syncFlush()).toBe(`unreachable`)
    expect(await layer.syncFlush()).toBe(`unreachable`)
    expect(server.calls.filter((call) => call.payload.id === `t-ok`)).toEqual([])
    expect(await layer.syncFlush()).toBeUndefined()

    expect(server.calls.filter((call) => call.payload.id === `t-ok`)).toHaveLength(1)
    expect(tags.outbox.entries().map((e) => [e.entityId, e.status, e.conflict?.reason])).toEqual([
      [`t-bad`, `conflict`, `rejected`],
    ])
  })

  it(`rejects an unserialisable payload at once and sends the next write`, async () => {
    const requests: string[] = []
    const calls = createHttpCallPort({
      baseUrl: `https://app.test/api`,
      userId: `u-1`,
      fetch: (_input, init) => {
        requests.push(String(init?.body))
        return Promise.resolve(Response.json({ result: { tag: { id: `t-ok`, version: 1 } } }))
      },
    })
    const { server, tags, layer } = setup({ calls })
    server.state.offline = true
    const unserialisable = { name: 1n } as unknown as TagPayload
    await tags.outbox.submit({ kind: `create`, entityId: `t-bad`, payload: unserialisable })
    await tags.outbox.submit({ kind: `create`, entityId: `t-ok`, payload: { name: `Ok` } })
    server.state.offline = false

    expect(await layer.syncFlush()).toBeUndefined()

    expect(requests).toHaveLength(1)
    expect(tags.outbox.entries().map((e) => [e.entityId, e.status, e.conflict?.reason])).toEqual([
      [`t-bad`, `conflict`, `rejected`],
    ])
  })

  it(`answers unreachable for a free entry even while another is held back`, async () => {
    const { server, tags, notes, layer } = setup()
    server.state.tags.set(`t1`, { id: `t1`, version: 5, name: `Theirs` })
    server.state.offline = true
    await tags.outbox.submit({
      kind: `update`,
      entityId: `t1`,
      payload: { name: `Mine` },
      version: 2,
    })
    await notes.outbox.submit({ kind: `create`, entityId: `n-waits`, payload: note(`W`, [`t1`]) })
    server.state.offline = false
    server.state.refuse = (name) => name === `tag.update` ? refusal(VERSION_CONFLICT) : undefined
    await layer.flush()
    server.state.lose = true
    server.state.refuse = undefined
    await notes.outbox.submit({ kind: `create`, entityId: `n-free`, payload: note(`F`) })

    expect(await layer.syncFlush()).toBe(`unreachable`)
  })

  it(`does not answer unreachable for a note that waits for the person's choice about a tag`, async () => {
    const { server, tags, notes, layer } = setup()
    server.state.tags.set(`t1`, { id: `t1`, version: 5, name: `Theirs` })
    server.state.offline = true
    await tags.outbox.submit({
      kind: `update`,
      entityId: `t1`,
      payload: { name: `Mine` },
      version: 2,
    })
    await notes.outbox.submit({ kind: `create`, entityId: `n1`, payload: note(`Note`, [`t1`]) })
    server.state.offline = false
    server.state.refuse = (name) => name === `tag.update` ? refusal(VERSION_CONFLICT) : undefined

    expect(await layer.syncFlush()).toBeUndefined()
    expect(layer.waiting().map((w) => w.onPerson)).toEqual([true])
  })
})

describe(`a cleanup that fails`, () => {
  it(`still answers withdraw, logs the failure and leaves it to the next flush`, async () => {
    const h = setup()
    h.server.state.offline = true
    await h.tags.outbox.submit({ kind: `create`, entityId: `t-new`, payload: { name: `Tag` } })
    await h.notes.outbox.submit({ kind: `create`, entityId: `n1`, payload: note(`One`, [`t-new`]) })
    const failure = new Error(`disk full`)
    h.stores.notes.putEntry = () => Promise.reject(failure)

    let withdrawn: boolean | undefined
    const logged = await loggedErrors(async () => {
      withdrawn = await h.tags.outbox.withdraw(`t-new`)
    })

    expect(withdrawn).toBe(true)
    expect(h.tags.outbox.entries()).toEqual([])
    expect(logged).toEqual([[`realtime: an outbox onAbandoned listener threw`, failure]])
  })

  it(`reports the failed cleanup to onError with the collection and the create`, async () => {
    const failure = new Error(`disk full`)
    const reported: [unknown, string, string, string][] = []
    const h = setup({
      onError: (error, { collection, entry, reason }) =>
        reported.push([error, collection, entry.entityId, reason]),
    })
    h.server.state.offline = true
    await h.tags.outbox.submit({ kind: `create`, entityId: `t-new`, payload: { name: `Tag` } })
    await h.notes.outbox.submit({ kind: `create`, entityId: `n1`, payload: note(`One`, [`t-new`]) })
    h.stores.notes.putEntry = () => Promise.reject(failure)

    await h.tags.outbox.withdraw(`t-new`)

    expect(reported).toEqual([[failure, `tags`, `t-new`, `withdrawn`]])
  })

  it(`still settles useTheirs and logs the failure when the cleanup fails`, async () => {
    const h = setup()
    h.server.state.offline = true
    await h.tags.outbox.submit({ kind: `create`, entityId: `t-new`, payload: { name: `Tag` } })
    await h.notes.outbox.submit({ kind: `create`, entityId: `n1`, payload: note(`One`, [`t-new`]) })
    h.server.state.offline = false
    refuseTagCreates(h.server)
    await h.layer.flush()
    const failure = new Error(`disk full`)
    h.stores.notes.putEntry = () => Promise.reject(failure)

    const logged = await loggedErrors(() => h.tags.outbox.useTheirs(h.tags.outbox.entries()[0]))

    expect(h.tags.outbox.entries()).toEqual([])
    expect(logged).toEqual([[`realtime: an outbox onAbandoned listener threw`, failure]])
  })
})

describe(`registering collections`, () => {
  it(`refuses a child registered before its parent`, () => {
    const server = fakeServer()

    expect(() =>
      createCollections({
        collections: [noteDefinition(), tagDefinition()],
        calls: server.port,
        canSend: () => true,
      })
    ).toThrow(`depends on "tags", which must be registered before it`)
  })

  it(`refuses two collections of one name`, () => {
    const server = fakeServer()

    expect(() =>
      createCollections({
        collections: [tagDefinition(), tagDefinition()],
        calls: server.port,
        canSend: () => true,
      })
    ).toThrow(`registered twice`)
  })

  it(`refuses a definition that was not registered`, () => {
    const server = fakeServer()
    const layer = createCollections({
      collections: [tagDefinition()],
      calls: server.port,
      canSend: () => true,
    })

    expect(() => layer.get(noteDefinition())).toThrow(`not registered`)
  })
})

describe(`classifyByCode`, () => {
  const read = classifyByCode({ version: `V`, notFound: `N`, alreadyExists: `E` })
  const coded = (code: string) => new RealtimeRequestError(`conflict`, `no: ${code}`, { code })

  it(`reads the server's codes as the kinds of refusal they name`, () => {
    expect(read(coded(`V`))).toEqual({ kind: `version` })
    expect(read(coded(`N`))).toEqual({ kind: `not-found` })
    expect(read(coded(`E`))).toEqual({ kind: `already-exists` })
  })

  it(`reads any other refusal as final, with the server's message`, () => {
    expect(read(coded(`OTHER`))).toEqual({ kind: `rejected`, message: `no: OTHER` })
  })

  it(`reads a lost connection, a late answer and a foreign error as unreachable`, () => {
    expect(read(new ConnectionLostError(`lost`))).toEqual({ kind: `unreachable` })
    expect(read(new RealtimeRequestError(`timeout`, `late`))).toEqual({ kind: `unreachable` })
    expect(read(new TypeError(`fetch failed`))).toEqual({ kind: `unreachable` })
  })

  it(`reads a rate limit as unreachable`, () => {
    expect(classifyByCode({})(new RealtimeRequestError(`rate_limited`, `slow down`))).toEqual({
      kind: `unreachable`,
    })
  })

  it(`reads an unexpected server error as unreachable`, () => {
    expect(read(new RealtimeRequestError(`internal`, `internal error`))).toEqual({
      kind: `unreachable`,
      serverError: true,
    })
  })

  it(`keeps a write answered unauthorized pending by default`, () => {
    const unauthorized = new RealtimeRequestError(`unauthorized`, `sign in`)
    expect(read(unauthorized)).toEqual({ kind: `unreachable` })
  })

  it(`still files a forbidden write as rejected`, () => {
    expect(read(new RealtimeRequestError(`forbidden`, `no`))).toEqual({
      kind: `rejected`,
      message: `no`,
    })
  })

  it(`files an unauthorized write as rejected when the app asks for it`, () => {
    const strict = classifyByCode({ unauthorized: `rejected` })
    expect(strict(new RealtimeRequestError(`unauthorized`, `sign in`))).toEqual({
      kind: `rejected`,
      message: `sign in`,
    })
  })
})

describe("collections in two tabs with a channel per collection", () => {
  /** Two offline layers over the same stores and one lock, a channel pair per collection. */
  function twoTabs() {
    const server = fakeServer()
    server.state.offline = true
    const stores = {
      tags: createMemoryOutboxStore<TagPayload, Tag>(),
      notes: createMemoryOutboxStore<NotePayload, Note>(),
    }
    const tags = tagDefinition({ store: stores.tags })
    const notes = noteDefinition({ store: stores.notes })
    const lock = createPromiseLock()
    const pairs = new Map<string, [FakeChannel, FakeChannel]>()
    const pair = (name: string) => {
      if (!pairs.has(name)) pairs.set(name, channelPair())
      return pairs.get(name)!
    }
    const layer = (end: 0 | 1) =>
      createCollections({
        collections: [tags, notes],
        calls: server.port,
        canSend: () => false,
        lock,
        channel: (name) => pair(name)[end],
      })
    const a = layer(0)
    const b = layer(1)
    return {
      a,
      b,
      tags,
      notes,
      pairs,
      close: () => pairs.forEach((ends) => ends.forEach((end) => end.close())),
    }
  }

  /** Resolves with the entries `outbox` tells its subscribers next that satisfy `done`. */
  function next<P, S extends { version: number }>(
    outbox: Outbox<P, S>,
    done: (entries: readonly OutboxEntry<P, S>[]) => boolean,
  ) {
    return new Promise<readonly OutboxEntry<P, S>[]>((resolve) => {
      const stop = outbox.subscribe((entries) => {
        if (!done(entries)) return
        stop()
        resolve(entries)
      })
    })
  }

  it("shows a write from one tab in the other tab's same collection, and reloads no other", async () => {
    const t = twoTabs()
    try {
      let tagsTold = 0
      t.b.get(t.tags).outbox.subscribe(() => tagsTold++)
      const seen = next(t.b.get(t.notes).outbox, (entries) => entries.length > 0)
      await t.a.get(t.notes).outbox.submit({
        kind: "create",
        entityId: "n1",
        payload: note("From A"),
      })
      expect((await seen).map((e) => e.entityId)).toEqual(["n1"])
      await new Promise((resolve) => setTimeout(resolve, 0))
      expect(tagsTold).toBe(0)
      expect(t.pairs.get("tags")?.map((end) => end.posted)).toEqual([0, 0])
    } finally {
      t.close()
    }
  })

  it("shows the other tab a note whose withdrawn tag was removed from it", async () => {
    const t = twoTabs()
    try {
      await t.a.get(t.tags).outbox.submit({
        kind: "create",
        entityId: "t1",
        payload: { name: "Tag" },
      })
      const queued = next(t.b.get(t.notes).outbox, (entries) => entries.length > 0)
      await t.a.get(t.notes).outbox.submit({
        kind: "create",
        entityId: "n1",
        payload: note("From A", ["t1"]),
      })
      await queued
      const stripped = next(
        t.b.get(t.notes).outbox,
        (entries) => entries[0]?.payload.tagIds.length === 0,
      )
      expect(await t.a.get(t.tags).outbox.withdraw("t1")).toBe(true)
      expect((await stripped).map((e) => e.payload.tagIds)).toEqual([[]])
    } finally {
      t.close()
    }
  })

  it("removes a withdrawn tag from a note after the notes channel closed", async () => {
    const server = fakeServer()
    server.state.offline = true
    const tags = tagDefinition({ store: createMemoryOutboxStore<TagPayload, Tag>() })
    const notes = noteDefinition({ store: createMemoryOutboxStore<NotePayload, Note>() })
    const channels = new Map<string, FakeChannel>()
    const removed: ReferenceRemoved[] = []
    const layer = createCollections({
      collections: [tags, notes],
      calls: server.port,
      canSend: () => false,
      channel: (name) => {
        const [end] = channelPair()
        channels.set(name, end)
        return end
      },
      onReferenceRemoved: (event) => removed.push(event),
    })
    await layer.get(tags).outbox.submit({
      kind: "create",
      entityId: "t1",
      payload: { name: "Tag" },
    })
    await layer.get(notes).outbox.submit({
      kind: "create",
      entityId: "n1",
      payload: note("One", ["t1"]),
    })
    channels.get("notes")!.close()

    expect(await layer.get(tags).outbox.withdraw("t1")).toBe(true)

    expect(removed.map((event) => event.children)).toEqual([[{
      collection: "notes",
      entityId: "n1",
    }]])
  })
})

describe("collection cache updates", () => {
  function setupWithCache(options: {
    tagPut?: (tag: Tag) => Promise<void>
    tagRemove?: (id: string) => Promise<void>
    notePut?: (note: Note) => Promise<void>
    noteRemove?: NonNullable<ReturnType<typeof noteDefinition>["cache"]>["remove"]
    collectionsOptions?: Partial<CollectionsOptions>
  }) {
    const server = fakeServer()
    const stores = {
      tags: createMemoryOutboxStore<TagPayload, Tag>(),
      notes: createMemoryOutboxStore<NotePayload, Note>(),
    }
    const tagsDefinition: ReturnType<typeof tagDefinition> = {
      ...tagDefinition({ store: stores.tags }),
      cache: {
        put: options.tagPut ?? (() => Promise.resolve()),
        remove: options.tagRemove ?? (() => Promise.resolve()),
      },
    }
    const notesDefinition: ReturnType<typeof noteDefinition> = {
      ...noteDefinition({ store: stores.notes }),
      cache: {
        put: options.notePut ?? (() => Promise.resolve()),
        remove: options.noteRemove ?? (() => Promise.resolve()),
      },
    }
    const layerOptions: CollectionsOptions = {
      collections: [tagsDefinition, notesDefinition],
      calls: server.port,
      canSend: () => !server.state.offline,
      now: () => "2026-10-10T00:00:00.000Z",
      ...options.collectionsOptions,
    }
    const layer = createCollections(layerOptions)
    return {
      server,
      stores,
      layer,
      layerOptions,
      tags: layer.get(tagsDefinition),
      notes: layer.get(notesDefinition),
    }
  }

  it("discarding a gone edit keeps the same id cached in another group", async () => {
    const cached = new Set(["a/n", "b/n"])
    const h = setupWithCache({
      noteRemove: (id, payload) => {
        expect(payload).toBeDefined()
        cached.delete(`${payload.group}/${id}`)
        return Promise.resolve()
      },
    })
    h.server.state.offline = true
    await h.notes.outbox.submit({
      kind: "update",
      entityId: "n",
      payload: note("Mine", [], "a"),
      version: 1,
    })
    h.server.state.refuse = () => refusal("NOT_FOUND")
    h.server.state.offline = false
    await h.notes.outbox.flush()
    await h.notes.outbox.useTheirs(h.notes.outbox.entries()[0])
    expect([...cached]).toEqual(["b/n"])
  })

  it("reports onCacheError with collection and entry on put and remove failures", async () => {
    const tagPutBoom = new Error("tag put failed")
    const tagRemoveBoom = new Error("tag remove failed")
    const notePutBoom = new Error("note put failed")
    const noteRemoveBoom = new Error("note remove failed")
    const reported: { error: unknown; collection: string; entityId: string; kind: string }[] = []
    const h = setupWithCache({
      tagPut: () => Promise.reject(tagPutBoom),
      tagRemove: () => Promise.reject(tagRemoveBoom),
      notePut: () => Promise.reject(notePutBoom),
      noteRemove: () => Promise.reject(noteRemoveBoom),
      collectionsOptions: {
        onCacheError: (error, { collection, entry }) =>
          reported.push({ error, collection, entityId: entry.entityId, kind: entry.kind }),
      },
    })

    const tagCreate = await h.tags.outbox.submit({
      kind: "create",
      entityId: "t1",
      payload: { name: "Tag" },
    })
    const noteCreate = await h.notes.outbox.submit({
      kind: "create",
      entityId: "n1",
      payload: note("One"),
    })
    const tagDelete = await h.tags.outbox.submit({
      kind: "delete",
      entityId: "t1",
      payload: { name: "Tag" },
      version: 1,
    })
    const noteDelete = await h.notes.outbox.submit({
      kind: "delete",
      entityId: "n1",
      payload: note("One"),
      version: 1,
    })

    expect(tagCreate.kind).toBe("sent")
    expect(noteCreate.kind).toBe("sent")
    expect(tagDelete.kind).toBe("sent")
    expect(noteDelete.kind).toBe("sent")
    expect(h.tags.outbox.entries()).toEqual([])
    expect(h.notes.outbox.entries()).toEqual([])
    expect(reported).toEqual([
      { error: tagPutBoom, collection: "tags", entityId: "t1", kind: "create" },
      { error: notePutBoom, collection: "notes", entityId: "n1", kind: "create" },
      { error: tagRemoveBoom, collection: "tags", entityId: "t1", kind: "delete" },
      { error: noteRemoveBoom, collection: "notes", entityId: "n1", kind: "delete" },
    ])
  })

  it("keeps calling the original onCacheError after options.onCacheError is mutated", async () => {
    const boom = new Error("put failed")
    const reported: { error: unknown; collection: string; entityId: string }[] = []
    const h = setupWithCache({
      tagPut: () => Promise.reject(boom),
      collectionsOptions: {
        onCacheError: (error, { collection, entry }) =>
          reported.push({ error, collection, entityId: entry.entityId }),
      },
    })

    h.layerOptions.onCacheError = undefined

    const outcome = await h.tags.outbox.submit({
      kind: "create",
      entityId: "t1",
      payload: { name: "Tag" },
    })
    expect(outcome.kind).toBe("sent")
    expect(h.tags.outbox.entries()).toEqual([])
    expect(reported).toEqual([{ error: boom, collection: "tags", entityId: "t1" }])
  })

  it("falls back to console.error and continues when onCacheError is omitted", async () => {
    const boom = new Error("disk full")
    const h = setupWithCache({
      tagPut: (tag) => (tag.id === "t1" ? Promise.reject(boom) : Promise.resolve()),
    })

    h.server.state.offline = true
    await h.tags.outbox.submit({ kind: "create", entityId: "t1", payload: { name: "One" } })
    await h.tags.outbox.submit({ kind: "create", entityId: "t2", payload: { name: "Two" } })
    h.server.state.offline = false

    const logged = await loggedErrors(() => h.layer.flush())

    expect(h.server.calls.map((c) => c.payload.id)).toEqual(["t1", "t2"])
    expect(h.tags.outbox.entries()).toEqual([])
    expect(logged).toEqual([["realtime: an outbox cache update failed", boom]])
  })
})

describe("applyQueued scaling and edge cases", () => {
  function entry(
    overrides:
      & Partial<OutboxEntry<TagPayload, Tag>>
      & Pick<OutboxEntry<TagPayload, Tag>, "entityId" | "kind">,
  ): OutboxEntry<TagPayload, Tag> {
    return {
      key: `k-${overrides.entityId}-${overrides.kind}`,
      payload: { name: overrides.entityId },
      baseVersion: overrides.kind === "create" ? 0 : 1,
      attempted: false,
      status: "pending",
      queuedAt: "2026-10-03T00:00:00.000Z",
      ...overrides,
    }
  }

  function makeLayer(itemId: (tag: Tag) => string = (tag) => tag.id) {
    const server = fakeServer()
    const def = defineCollection<TagPayload, Tag>({
      name: "tags",
      database: "tags",
      store: createMemoryOutboxStore<TagPayload, Tag>(),
      toCall: (command) => ({
        name: `tag.${command.kind}`,
        payload: { id: command.entityId, ...command.payload, version: command.baseVersion },
      }),
      toQuery: (entityId) => ({ name: "tag.get", payload: { id: entityId } }),
      entityFrom: (answer) => (answer as { tag?: Tag }).tag,
      classify,
      messages: { version: "Conflict" },
      itemId,
      queuedItem: (e) => ({ id: e.entityId, version: 0, name: e.payload.name }),
      applyEdit: (item, e) => ({ ...item, name: e.payload.name }),
      inScope: (e, scope) => e.payload.name.startsWith(scope),
    })
    const layer = createCollections({
      collections: [def],
      calls: server.port,
      canSend: () => false,
      lock: createPromiseLock(),
    })
    return layer.get(def)
  }

  it("calls itemId once per base row regardless of queued edit count", () => {
    let calls = 0
    const tags = makeLayer((tag) => {
      calls++
      return tag.id
    })
    const base: Tag[] = Array.from({ length: 200 }, (_, i) => ({
      id: `t-${i}`,
      version: 1,
      name: `Tag ${i}`,
    }))
    const entries: OutboxEntry<TagPayload, Tag>[] = []
    for (let i = 0; i < 40; i++) {
      entries.push(entry({ entityId: `new-${i}`, kind: "create", payload: { name: `New ${i}` } }))
    }
    for (let i = 0; i < 40; i++) {
      entries.push(entry({ entityId: `t-${i}`, kind: "update", payload: { name: `Upd ${i}` } }))
    }
    for (let i = 40; i < 60; i++) {
      entries.push(entry({ entityId: `t-${i}`, kind: "delete" }))
    }

    const result = tags.applyQueued(base, entries)

    expect(calls).toBe(200)
    expect(result.length).toBe(220)
    expect(result[0]).toEqual({ id: "new-39", version: 0, name: "New 39" })
    expect(result[39]).toEqual({ id: "new-0", version: 0, name: "New 0" })
    expect(result[40]).toEqual({ id: "t-0", version: 1, name: "Upd 0" })
    expect(result.some((t) => t.id === "t-40")).toBe(false)
  })

  it(
    "handles create order, update, delete, re-create, missing update, scope, and empty inputs",
    () => {
      const tags = makeLayer()
      const base: Tag[] = [
        { id: "a", version: 1, name: "s:A" },
        { id: "b", version: 1, name: "s:B" },
        { id: "c", version: 1, name: "x:C" },
      ]

      expect(tags.applyQueued([], [])).toEqual([])
      expect(tags.applyQueued(base, [])).toEqual(base)

      const result = tags.applyQueued(base, [
        entry({ entityId: "n1", kind: "create", payload: { name: "s:One" } }),
        entry({ entityId: "n2", kind: "create", payload: { name: "s:Two" } }),
        entry({ entityId: "n1", kind: "update", payload: { name: "s:One edited" } }),
        entry({ entityId: "n3", kind: "create", payload: { name: "s:Three" } }),
        entry({ entityId: "n3", kind: "delete", payload: { name: "s:Three" } }),
        entry({ entityId: "b", kind: "delete", payload: { name: "s:B" } }),
        entry({
          entityId: "b",
          kind: "update",
          ownCreate: true,
          payload: { name: "s:B recreated" },
        }),
        entry({ entityId: "missing", kind: "update", payload: { name: "s:Ignored" } }),
        entry({ entityId: "missing-delete", kind: "delete", payload: { name: "s:Missing" } }),
        entry({ entityId: "out", kind: "create", payload: { name: "x:Out of scope" } }),
      ], "s:")

      expect(result.map((t) => [t.id, t.name])).toEqual([
        ["b", "s:B recreated"],
        ["n2", "s:Two"],
        ["n1", "s:One edited"],
        ["a", "s:A"],
        ["c", "x:C"],
      ])
    },
  )

  it("removes all duplicate ids in base on delete, updates first, and keeps itemId O(N)", () => {
    let calls = 0
    const tags = makeLayer((tag) => {
      calls++
      return tag.id
    })
    const base: Tag[] = [
      { id: "x", version: 1, name: "First X" },
      { id: "y", version: 1, name: "Y" },
      { id: "x", version: 2, name: "Second X" },
    ]

    const deleted = tags.applyQueued(base, [entry({ entityId: "x", kind: "delete" })])
    expect(calls).toBe(3)
    expect(deleted.map((t) => t.id)).toEqual(["y"])

    const updated = tags.applyQueued(base, [
      entry({ entityId: "x", kind: "update", payload: { name: "Updated X" } }),
    ])
    expect(updated.map((t) => [t.id, t.name])).toEqual([
      ["x", "Updated X"],
      ["y", "Y"],
      ["x", "Second X"],
    ])

    const recreated = tags.applyQueued(base, [
      entry({ entityId: "x", kind: "delete" }),
      entry({
        entityId: "x",
        kind: "update",
        ownCreate: true,
        payload: { name: "New X" },
      }),
    ])
    expect(recreated.map((t) => [t.id, t.name])).toEqual([
      ["x", "New X"],
      ["y", "Y"],
    ])
  })
})

describe("collections read scaling and live parent checks", () => {
  function countingStore<P, S>(
    inner = createMemoryOutboxStore<P, S>(),
    options?: { withoutHasEntity?: boolean },
  ) {
    let reads = 0
    const hasEntity = !options?.withoutHasEntity && inner.hasEntity
      ? (entityId: string) => inner.hasEntity!(entityId)
      : undefined
    const store: OutboxStore<P, S> = {
      readOutbox: () => {
        reads++
        return inner.readOutbox()
      },
      getEntry: inner.getEntry ? (seq: number) => inner.getEntry!(seq) : undefined,
      hasEntity,
      putEntry: (entry: OutboxEntry<P, S>) => inner.putEntry(entry),
      removeEntry: (seq: number) => inner.removeEntry(seq),
    }
    return {
      get reads() {
        return reads
      },
      reset() {
        reads = 0
      },
      store,
    }
  }

  function makeParentChild(options?: {
    parentStore?: ReturnType<typeof countingStore<TagPayload, Tag>>
    childStore?: ReturnType<typeof countingStore<NotePayload, Note>>
    lock?: OutboxLock
    channel?: (collection: string) => OutboxChannel
    onChildRef?: (
      entry: OutboxEntry<NotePayload, Note>,
    ) => { collection: string; entityId: string }[]
    wrapCommand?: (
      name: string,
      payload: Record<string, unknown>,
      opts: { idempotencyKey?: string } | undefined,
      next: CallPort["command"],
    ) => Promise<unknown>
  }) {
    const server = fakeServer()
    const parentStore = options?.parentStore ?? countingStore<TagPayload, Tag>()
    const childStore = options?.childStore ?? countingStore<NotePayload, Note>()
    const tagsDef = tagDefinition({ store: parentStore.store })
    const notesDef = defineCollection<NotePayload, Note>({
      name: "notes",
      database: "notes",
      store: childStore.store,
      toCall: (command) => ({
        name: `note.${command.kind}`,
        payload: { id: command.entityId, ...command.payload, version: command.baseVersion },
      }),
      toQuery: (entityId) => ({ name: "note.get", payload: { id: entityId } }),
      entityFrom: (answer) => (answer as { note?: Note }).note,
      classify,
      messages: { version: "Conflict" },
      itemId: (note) => note.id,
      queuedItem: (e) => ({
        id: e.entityId,
        version: 0,
        title: e.payload.title,
        tagIds: e.payload.tagIds,
        group: e.payload.group,
      }),
      applyEdit: (item, e) => ({ ...item, ...e.payload }),
      dependencies: {
        parents: ["tags"],
        on: options?.onChildRef ??
          ((e) => e.payload.tagIds.map((id) => ({ collection: "tags", entityId: id }))),
        without: (payload, parent) =>
          parent.collection === "tags"
            ? { ...payload, tagIds: payload.tagIds.filter((id) => id !== parent.entityId) }
            : payload,
      },
    })
    const port: CallPort = options?.wrapCommand
      ? {
        command: (name, payload, opts) =>
          options.wrapCommand!(name, payload as Record<string, unknown>, opts, server.port.command),
        query: server.port.query,
      }
      : server.port
    const layer = createCollections({
      collections: [tagsDef, notesDef],
      calls: port,
      canSend: () => !server.state.offline,
      lock: options?.lock ?? createPromiseLock(),
      channel: options?.channel,
    })
    return {
      server,
      parentStore,
      childStore,
      layer,
      tags: layer.get(tagsDef),
      notes: layer.get(notesDef),
    }
  }

  it(
    "reads parent store O(1) times while flushing 5 or 50 child entries and 0 for unreferenced",
    async () => {
      const measure = async (count: number, withParentRefs: boolean) => {
        const h = makeParentChild()
        h.server.state.offline = true
        for (let i = 0; i < count; i++) {
          await h.notes.outbox.submit({
            kind: "create",
            entityId: `n-${i}`,
            payload: {
              title: `Note ${i}`,
              tagIds: withParentRefs ? [`t-${i}`] : [],
              group: "g",
            },
          })
        }
        h.parentStore.reset()
        h.server.state.offline = false
        await h.layer.flush()
        expect(h.notes.outbox.entries()).toEqual([])
        return h.parentStore.reads
      }

      expect(await measure(5, true)).toBe(1) // only parent flush reload; hasEntity skips full read
      expect(await measure(50, true)).toBe(1)
      expect(await measure(5, false)).toBe(1)
    },
  )

  it(
    "falls back to readOutbox when the parent store does not implement hasEntity",
    async () => {
      const parentRaw = createMemoryOutboxStore<TagPayload, Tag>()
      const h = makeParentChild({
        parentStore: countingStore(parentRaw, { withoutHasEntity: true }),
      })
      h.server.state.offline = true
      await h.tags.outbox.submit({ kind: "create", entityId: "t1", payload: { name: "Tag 1" } })
      await h.notes.outbox.submit({
        kind: "create",
        entityId: "n1",
        payload: { title: "N1", tagIds: ["t1"], group: "g" },
      })

      h.parentStore.reset()
      h.server.state.offline = false
      await h.notes.outbox.flush()
      expect(h.parentStore.reads).toBe(1)
      expect(h.notes.outbox.entries().map((e) => e.entityId)).toEqual(["n1"])

      await h.layer.flush()
      expect(h.tags.outbox.entries()).toEqual([])
      expect(h.notes.outbox.entries()).toEqual([])
    },
  )

  it("sees a parent entry added by another tab without a channel before child flush", async () => {
    const sharedParentRaw = createMemoryOutboxStore<TagPayload, Tag>()
    const tabA = makeParentChild({ parentStore: countingStore(sharedParentRaw) })
    const tabB = makeParentChild({ parentStore: countingStore(sharedParentRaw) })
    tabA.server.state.offline = true
    tabB.server.state.offline = true

    await tabA.notes.outbox.submit({
      kind: "create",
      entityId: "n1",
      payload: { title: "Note 1", tagIds: ["t1"], group: "g" },
    })
    await tabB.tags.outbox.submit({ kind: "create", entityId: "t1", payload: { name: "Tag 1" } })
    expect(tabA.tags.outbox.entries()).toEqual([])

    tabA.server.state.offline = false
    await tabA.notes.outbox.flush()
    expect(tabA.notes.outbox.entries().map((e) => e.entityId)).toEqual(["n1"])
  })

  it(
    "holds back n2 when another tab queues its parent t2 mid-flush without a channel",
    async () => {
      const sharedParentRaw = createMemoryOutboxStore<TagPayload, Tag>()
      const sharedChildRaw = createMemoryOutboxStore<NotePayload, Note>()
      const lock = createPromiseLock()
      let tabBSubmit: Promise<unknown> | undefined
      const state: { tabB?: ReturnType<typeof makeParentChild> } = {}

      const tabA = makeParentChild({
        parentStore: countingStore(sharedParentRaw),
        childStore: countingStore(sharedChildRaw),
        lock,
        wrapCommand(name, payload, opts, next) {
          if (name === "note.create" && payload.id === "n1" && !tabBSubmit) {
            tabBSubmit = state.tabB!.tags.outbox.submit({
              kind: "create",
              entityId: "t2",
              payload: { name: "Tag 2" },
            })
          }
          return next(name, payload, opts)
        },
      })
      const tabB = makeParentChild({
        parentStore: countingStore(sharedParentRaw),
        childStore: countingStore(sharedChildRaw),
        lock,
      })
      state.tabB = tabB

      tabA.server.state.offline = true
      tabB.server.state.offline = true
      await tabA.notes.outbox.submit({
        kind: "create",
        entityId: "n1",
        payload: { title: "N1", tagIds: ["t0"], group: "g" },
      })
      await tabA.notes.outbox.submit({
        kind: "create",
        entityId: "n2",
        payload: { title: "N2", tagIds: ["t2"], group: "g" },
      })

      tabA.server.state.offline = false
      await tabA.notes.outbox.flush()
      await tabBSubmit
      expect(tabA.notes.outbox.entries().map((e) => e.entityId)).toEqual(["n2"])
    },
  )

  it(
    "holds back n2 when another tab queues its parent t2 mid-flush with a BroadcastChannel",
    async () => {
      const sharedParentRaw = createMemoryOutboxStore<TagPayload, Tag>()
      const sharedChildRaw = createMemoryOutboxStore<NotePayload, Note>()
      const lock = createPromiseLock()
      const pairs = new Map<string, [FakeChannel, FakeChannel]>()
      const pair = (name: string) => {
        if (!pairs.has(name)) pairs.set(name, channelPair())
        return pairs.get(name)!
      }
      let tabBSubmit: Promise<unknown> | undefined
      const state: { tabB?: ReturnType<typeof makeParentChild> } = {}

      const tabA = makeParentChild({
        parentStore: countingStore(sharedParentRaw),
        childStore: countingStore(sharedChildRaw),
        lock,
        channel: (name) => pair(name)[0],
        wrapCommand(name, payload, opts, next) {
          if (name === "note.create" && payload.id === "n1" && !tabBSubmit) {
            tabBSubmit = state.tabB!.tags.outbox.submit({
              kind: "create",
              entityId: "t2",
              payload: { name: "Tag 2" },
            })
          }
          return next(name, payload, opts)
        },
      })
      const tabB = makeParentChild({
        parentStore: countingStore(sharedParentRaw),
        childStore: countingStore(sharedChildRaw),
        lock,
        channel: (name) => pair(name)[1],
      })
      state.tabB = tabB

      tabA.server.state.offline = true
      tabB.server.state.offline = true
      await tabA.notes.outbox.submit({
        kind: "create",
        entityId: "n1",
        payload: { title: "N1", tagIds: ["t0"], group: "g" },
      })
      await tabA.notes.outbox.submit({
        kind: "create",
        entityId: "n2",
        payload: { title: "N2", tagIds: ["t2"], group: "g" },
      })

      tabA.server.state.offline = false
      await tabA.notes.outbox.flush()
      await tabBSubmit
      expect(tabA.notes.outbox.entries().map((e) => e.entityId)).toEqual(["n2"])
    },
  )

  it(
    "holds back n2 on an overlapping second flush started after another tab queues t2",
    async () => {
      const sharedParentRaw = createMemoryOutboxStore<TagPayload, Tag>()
      const sharedChildRaw = createMemoryOutboxStore<NotePayload, Note>()
      const lock = createPromiseLock()
      let tabBSubmit: Promise<unknown> | undefined
      let overlappingFlush: Promise<unknown> | undefined
      const state: {
        tabA?: ReturnType<typeof makeParentChild>
        tabB?: ReturnType<typeof makeParentChild>
      } = {}

      const tabA = makeParentChild({
        parentStore: countingStore(sharedParentRaw),
        childStore: countingStore(sharedChildRaw),
        lock,
        wrapCommand(name, payload, opts, next) {
          if (name === "note.create" && payload.id === "n1" && !tabBSubmit) {
            tabBSubmit = state.tabB!.tags.outbox.submit({
              kind: "create",
              entityId: "t2",
              payload: { name: "Tag 2" },
            })
            overlappingFlush = state.tabA!.notes.outbox.flush()
          }
          return next(name, payload, opts)
        },
      })
      const tabB = makeParentChild({
        parentStore: countingStore(sharedParentRaw),
        childStore: countingStore(sharedChildRaw),
        lock,
      })
      state.tabA = tabA
      state.tabB = tabB

      tabA.server.state.offline = true
      tabB.server.state.offline = true
      await tabA.notes.outbox.submit({
        kind: "create",
        entityId: "n1",
        payload: { title: "N1", tagIds: ["t0"], group: "g" },
      })
      await tabA.notes.outbox.submit({
        kind: "create",
        entityId: "n2",
        payload: { title: "N2", tagIds: ["t2"], group: "g" },
      })

      tabA.server.state.offline = false
      await tabA.notes.outbox.flush()
      await tabBSubmit
      await overlappingFlush
      expect(tabA.notes.outbox.entries().map((e) => e.entityId)).toEqual(["n2"])
    },
  )

  it("throws when a child entry refers to an undeclared parent collection", async () => {
    const h = makeParentChild({
      onChildRef: () => [{ collection: "unknown", entityId: "u1" }],
    })
    h.server.state.offline = true
    await h.notes.outbox.submit({
      kind: "create",
      entityId: "n1",
      payload: { title: "N1", tagIds: [], group: "g" },
    })
    h.server.state.offline = false
    await expect(h.notes.outbox.flush()).rejects.toThrow(
      `Collection "notes" refers to "unknown", which is not one of its parents`,
    )
  })

  it("reads store.readOutbox() O(1) times when flushing 5 or 50 conflicting entries", async () => {
    const measure = async (count: number) => {
      const store = countingStore<TagPayload, Tag>()
      const server = fakeServer()
      server.state.offline = true
      const tagsDef = tagDefinition({ store: store.store })
      const layer = createCollections({
        collections: [tagsDef],
        calls: server.port,
        canSend: () => !server.state.offline,
        lock: createPromiseLock(),
      })
      const tags = layer.get(tagsDef)
      for (let i = 0; i < count; i++) {
        server.state.tags.set(`t-${i}`, { id: `t-${i}`, version: 2, name: `Server ${i}` })
        await tags.outbox.submit({
          kind: "update",
          entityId: `t-${i}`,
          version: 1,
          payload: { name: `Local ${i}` },
        })
      }
      store.reset()
      server.state.refuse = () => refusal(VERSION_CONFLICT)
      server.state.offline = false
      await tags.outbox.flush()
      expect(tags.outbox.entries().length).toBe(count)
      expect(tags.outbox.entries().every((e) => e.status === "conflict")).toBe(true)
      return store.reads
    }

    expect(await measure(5)).toBe(1)
    expect(await measure(50)).toBe(1)
  })
})
