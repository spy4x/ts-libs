import { expect } from "@std/expect"
import { describe, it } from "@std/testing/bdd"
import { type } from "arktype"
import { IDBFactory } from "npm:fake-indexeddb@6.2.5"
import { createDataCache } from "@spy4x/platform/browser/data-cache"
import {
  changesAfterSchema,
  type ChangesAnswer,
  changesAnswerSchema,
  type ChangesKinds,
  createChangesCopy,
  createChangesPull,
  planChangesPage,
} from "./changes.ts"

interface Note {
  id: string
  title: string
}
interface Tag {
  id: string
  name: string
}
interface Rows {
  notes: Note
  tags: Tag
}

const kinds: ChangesKinds<Rows> = {
  notes: { row: type({ id: "string", title: "string" }), id: (note) => note.id },
  tags: { row: type({ id: "string", name: "string" }), id: (tag) => tag.id },
}

/**
 * One group on a server, kept as the module's recipe reads it: a table of live rows, each at the
 * sequence it was last written at, and a table of tombstones, each at the sequence of the row's
 * latest deletion. Restoring a row keeps its older tombstone, so a page covering both carries
 * both. `forget` cuts the tombstones as a retention window does.
 */
function fakeServer(limit: number) {
  type Change =
    | { sequence: number; kind: keyof Rows; row: Note | Tag; gone?: never }
    | { sequence: number; kind: keyof Rows; gone: string; row?: never }
  let current = 0
  let oldest = 0
  const rows = new Map<string, Change>()
  const tombstones = new Map<string, Change>()
  const requests: number[] = []
  return {
    requests,
    /** Writes the rows (one sequence for all of them). */
    write(kind: keyof Rows, ...written: (Note | Tag)[]) {
      current++
      for (const row of written) rows.set(`${kind}:${row.id}`, { sequence: current, kind, row })
    },
    remove(kind: keyof Rows, id: string) {
      current++
      rows.delete(`${kind}:${id}`)
      tombstones.set(`${kind}:${id}`, { sequence: current, kind, gone: id })
    },
    /** Forgets every tombstone: a cursor before now is too old. */
    forget() {
      tombstones.clear()
      oldest = current
    },
    fetch(
      _groupId: string,
      after: number,
      read?: { full: boolean; fullReadSince?: number },
    ): Promise<ChangesAnswer> {
      requests.push(after)
      const after_ = [...rows.values(), ...tombstones.values()]
        .filter((change) => change.sequence > after)
        .sort((a, b) => a.sequence - b.sequence)
      const plan = planChangesPage({
        after,
        current,
        oldest,
        boundary: after_.length > limit ? after_[limit].sequence : null,
        fullReadSince: read?.fullReadSince,
      })
      if (plan.status === "too-old") return Promise.resolve({ status: "too-old", current })
      const window = after_.filter((change) => change.sequence <= plan.through)
      const upserts: Record<string, unknown[]> = {}
      for (const change of window) {
        if (change.row) (upserts[change.kind] ??= []).push(change.row)
      }
      return Promise.resolve({
        status: "changes",
        after,
        through: plan.through,
        current,
        more: plan.more,
        upserts,
        tombstones: window.filter((change) => change.gone !== undefined && after !== 0)
          .map((change) => ({ kind: change.kind, id: change.gone! })),
      })
    },
  }
}

function setup(limit = 100) {
  const server = fakeServer(limit)
  const copy = createChangesCopy<Rows>({
    name: "changes:u1",
    kinds,
    indexedDB: new IDBFactory() as unknown as IDBFactory,
  })
  const reads: boolean[] = []
  const pull = createChangesPull<Rows>({
    kinds,
    copy,
    fetch: (g, a, read) => {
      reads.push(read.full)
      return server.fetch(g, a, read)
    },
  })
  return { server, copy, pull, reads }
}

const note = (id: string, title = `note ${id}`): Note => ({ id, title })
const ids = (rows: readonly { id: string }[]) => rows.map((row) => row.id).sort()

describe("planChangesPage", () => {
  it("covers everything up to the current sequence when the changes fit one page", () => {
    expect(planChangesPage({ after: 3, current: 9, oldest: 0, boundary: null }))
      .toEqual({ status: "changes", through: 9, more: false })
  })

  it("stops before the sequence that does not fit, so a page never splits a sequence", () => {
    expect(planChangesPage({ after: 3, current: 9, oldest: 0, boundary: 7 }))
      .toEqual({ status: "changes", through: 6, more: true })
  })

  it("takes a whole sequence that alone is larger than a page", () => {
    expect(planChangesPage({ after: 3, current: 9, oldest: 0, boundary: 4 }))
      .toEqual({ status: "changes", through: 4, more: true })
  })

  it("answers too old for a cursor below the oldest it can answer", () => {
    expect(planChangesPage({ after: 2, current: 9, oldest: 3, boundary: null }))
      .toEqual({ status: "too-old" })
  })

  it("answers a full read from 0 after deletions were forgotten", () => {
    expect(planChangesPage({ after: 0, current: 9, oldest: 5, boundary: null }))
      .toEqual({ status: "changes", through: 9, more: false })
  })

  it("answers too old for a cursor ahead of the server, as after a restore", () => {
    expect(planChangesPage({ after: 10, current: 9, oldest: 0, boundary: null }))
      .toEqual({ status: "too-old" })
  })

  it("answers page 2+ of a full read when after is below oldest but fullReadSince is above", () => {
    expect(
      planChangesPage({ after: 2, current: 9, oldest: 5, boundary: null, fullReadSince: 9 }),
    ).toEqual({ status: "changes", through: 9, more: false })
  })

  it("answers page 2+ of a full read when oldest equals fullReadSince", () => {
    expect(
      planChangesPage({ after: 2, current: 9, oldest: 5, boundary: null, fullReadSince: 5 }),
    ).toEqual({ status: "changes", through: 9, more: false })
  })

  it("answers too old when oldest rose above fullReadSince during a full read", () => {
    expect(
      planChangesPage({ after: 2, current: 9, oldest: 6, boundary: null, fullReadSince: 5 }),
    ).toEqual({ status: "too-old" })
  })

  it("answers too old when fullReadSince is ahead of current, as after a restore", () => {
    expect(
      planChangesPage({ after: 2, current: 5, oldest: 0, boundary: null, fullReadSince: 9 }),
    ).toEqual({ status: "too-old" })
  })

  it("answers a full read page when after moved past fullReadSince and oldest did not", () => {
    expect(
      planChangesPage({ after: 6, current: 9, oldest: 5, boundary: null, fullReadSince: 5 }),
    ).toEqual({ status: "changes", through: 9, more: false })
  })

  it("answers too old when after moved past fullReadSince and oldest rose above it", () => {
    expect(
      planChangesPage({ after: 6, current: 9, oldest: 6, boundary: null, fullReadSince: 5 }),
    ).toEqual({ status: "too-old" })
  })

  it("answers after=0 even when oldest is above fullReadSince", () => {
    expect(
      planChangesPage({ after: 0, current: 9, oldest: 5, boundary: null, fullReadSince: 2 }),
    ).toEqual({ status: "changes", through: 9, more: false })
  })

  it("answers too old for after=0 when fullReadSince is ahead of current", () => {
    expect(
      planChangesPage({ after: 0, current: 5, oldest: 0, boundary: null, fullReadSince: 9 }),
    ).toEqual({ status: "too-old" })
  })
})

describe("changesAfterSchema", () => {
  it("reads a non-negative integer in plain digits", () => {
    expect(changesAfterSchema("0")).toBe(0)
    expect(changesAfterSchema("4096")).toBe(4096)
  })

  it("rejects a sign, a fraction, an exponent, a leading zero and an unsafe integer", () => {
    for (const raw of ["-1", "+1", "1.5", "1e3", "01", "", " 1", "abc", "9007199254740993"]) {
      expect(changesAfterSchema(raw)).toBeInstanceOf(type.errors)
    }
  })
})

describe("changesAnswerSchema", () => {
  it("rejects a page with a negative cursor", () => {
    const page = {
      status: "changes",
      after: 0,
      through: -1,
      current: 0,
      more: false,
      upserts: {},
      tombstones: [],
    }
    expect(changesAnswerSchema(page)).toBeInstanceOf(type.errors)
  })
})

describe("createChangesPull", () => {
  it("reads a group in full from 0 when the device has no copy", async () => {
    const { server, copy, pull } = setup()
    server.write("notes", note("a"), note("b"))
    server.write("tags", { id: "t", name: "home" })

    const result = await pull("g1")

    expect(result).toMatchObject({ mode: "full", cursor: 2, pages: 1, upserts: 3 })
    expect(server.requests).toEqual([0])
    expect(ids(await copy.read("notes", "g1"))).toEqual(["a", "b"])
    expect(ids(await copy.read("tags", "g1"))).toEqual(["t"])
    expect(await copy.cursor("g1")).toBe(2)
  })

  it("downloads only the one change made after the device's cursor", async () => {
    const { server, copy, pull } = setup()
    server.write("notes", ...Array.from({ length: 50 }, (_, i) => note(`n${i}`)))
    await pull("g1")
    server.write("notes", note("n7", "edited"))

    const result = await pull("g1")

    expect(result).toEqual({ mode: "incremental", cursor: 2, pages: 1, upserts: 1, tombstones: 0 })
    expect(server.requests).toEqual([0, 1])
    const notes = await copy.read("notes", "g1")
    expect(notes).toHaveLength(50)
    expect(notes.find((n) => n.id === "n7")?.title).toBe("edited")
  })

  it("asks only for what came after the cursor when the copy is several changes behind", async () => {
    const { server, copy, pull } = setup()
    server.write("notes", note("a"))
    await pull("g1")
    server.write("notes", note("b"))
    server.write("notes", note("c"))
    server.write("tags", { id: "t", name: "work" })

    await pull("g1")

    expect(server.requests).toEqual([0, 1])
    expect(ids(await copy.read("notes", "g1"))).toEqual(["a", "b", "c"])
    expect(await copy.cursor("g1")).toBe(4)
  })

  it("removes a row deleted on another device, without a full read", async () => {
    const { server, copy, pull } = setup()
    server.write("notes", note("a"), note("b"))
    await pull("g1")
    server.remove("notes", "a")

    const result = await pull("g1")

    expect(result).toMatchObject({ mode: "incremental", tombstones: 1 })
    expect(ids(await copy.read("notes", "g1"))).toEqual(["b"])
  })

  it("keeps a row deleted and restored within one page of an incremental pull", async () => {
    const copy = createChangesCopy<Rows>({
      name: "changes:u1",
      kinds,
      indexedDB: new IDBFactory() as unknown as IDBFactory,
    })
    await copy.replace("g1", { notes: [note("a")], tags: [] }, 1)
    // Deleted at 2 and restored at 3: the live row and its older tombstone are both in (1, 3].
    const answer: ChangesAnswer = {
      status: "changes",
      after: 1,
      through: 3,
      current: 3,
      more: false,
      upserts: { notes: [note("a", "restored")] },
      tombstones: [{ kind: "notes", id: "a" }],
    }
    const pull = createChangesPull<Rows>({ kinds, copy, fetch: () => Promise.resolve(answer) })

    const result = await pull("g1")

    expect(result).toMatchObject({ mode: "incremental", cursor: 3, upserts: 1, tombstones: 1 })
    expect(await copy.read("notes", "g1")).toEqual([note("a", "restored")])
  })

  it("keeps a row deleted and restored between two pulls", async () => {
    const { server, copy, pull } = setup()
    server.write("notes", note("a"))
    await pull("g1")
    server.remove("notes", "a")
    server.write("notes", note("a", "restored"))

    const result = await pull("g1")

    expect(result).toMatchObject({ mode: "incremental", cursor: 3, upserts: 1, tombstones: 1 })
    expect(await copy.read("notes", "g1")).toEqual([note("a", "restored")])
  })

  it("keeps a row deleted and restored on a later page of a full read", async () => {
    const { server, copy, pull } = setup(2)
    server.write("notes", note("x"))
    server.write("notes", note("y"))
    server.write("notes", note("a"))
    server.remove("notes", "a")
    server.write("notes", note("a", "restored"))

    const result = await pull("g1")

    // Page (0, 3] holds x and y; page (3, 5] holds a's tombstone at 4 and its row at 5.
    expect(server.requests).toEqual([0, 3])
    expect(await server.fetch("g1", 3)).toMatchObject({
      through: 5,
      upserts: { notes: [note("a", "restored")] },
      tombstones: [{ kind: "notes", id: "a" }],
    })
    expect(result).toMatchObject({ mode: "full", cursor: 5, pages: 2, upserts: 3 })
    const notes = await copy.read("notes", "g1")
    expect(ids(notes)).toEqual(["a", "x", "y"])
    expect(notes.find((n) => n.id === "a")?.title).toBe("restored")
  })

  it("replaces a copy held at cursor 0, dropping a row the server deleted before the first pull", async () => {
    const { server, copy, pull } = setup()
    server.write("notes", note("a"), note("b"))
    // The app keeps a write's answer at cursor 0 before the group's first pull.
    await copy.apply("g1", {
      upserts: { notes: [note("a")], tags: [] },
      tombstones: [],
      through: 0,
    })
    server.remove("notes", "a")

    const result = await pull("g1")

    expect(result).toMatchObject({ mode: "full", cursor: 2 })
    expect(ids(await copy.read("notes", "g1"))).toEqual(["b"])
  })

  it("follows every page until the server has no more, storing each page's cursor", async () => {
    const { server, copy, pull } = setup(2)
    server.write("notes", note("a"))
    await pull("g1")
    for (const id of ["b", "c", "d", "e", "f"]) server.write("notes", note(id))

    const result = await pull("g1")

    expect(server.requests).toEqual([0, 1, 3, 5])
    expect(result).toMatchObject({ mode: "incremental", pages: 3, cursor: 6, upserts: 5 })
    expect(ids(await copy.read("notes", "g1"))).toEqual(["a", "b", "c", "d", "e", "f"])
  })

  it("reads every page of a full read, however many rows the group holds", async () => {
    const { server, copy, pull } = setup(100)
    for (let i = 0; i < 25; i++) {
      server.write("notes", ...Array.from({ length: 100 }, (_, j) => note(`n${i}-${j}`)))
    }

    const result = await pull("g1")

    expect(result).toMatchObject({ mode: "full", pages: 25, cursor: 25, upserts: 2500 })
    expect(await copy.read("notes", "g1")).toHaveLength(2500)
  })

  it("falls back to one full read when the cursor is too old, and drops what the copy lost", async () => {
    const { server, copy, pull } = setup()
    server.write("notes", note("a"), note("b"))
    await pull("g1")
    server.remove("notes", "a")
    server.write("notes", note("c"))
    server.forget()

    const result = await pull("g1")

    expect(result).toMatchObject({ mode: "full", cursor: 3 })
    expect(server.requests).toEqual([0, 1, 0])
    expect(ids(await copy.read("notes", "g1"))).toEqual(["b", "c"])
    expect(await copy.cursor("g1")).toBe(3)
  })

  it("tells fetch on every page of a full read that it is a full read", async () => {
    const { server, pull, reads } = setup(1)
    for (const id of ["a", "b", "c"]) server.write("notes", note(id))

    await pull("g1")

    expect(server.requests).toEqual([0, 1, 2])
    expect(reads).toEqual([true, true, true])
  })

  it("tells fetch on every page of an incremental pull that it is not a full read", async () => {
    const { server, pull, reads } = setup(1)
    server.write("notes", note("a"))
    await pull("g1")
    reads.length = 0
    for (const id of ["b", "c", "d"]) server.write("notes", note(id))

    await pull("g1")

    expect(reads).toEqual([false, false, false])
  })

  it("tells fetch a too-old call was incremental and the full read after it is full", async () => {
    const { server, pull, reads } = setup(2)
    server.write("notes", note("a"))
    await pull("g1")
    reads.length = 0
    server.write("notes", note("b"))
    server.forget()
    server.write("notes", note("c"), note("d"))

    await pull("g1")

    expect(server.requests).toEqual([0, 1, 0, 2])
    expect(reads).toEqual([false, true, true])
  })

  it("tells fetch the pages of a full read restarted after a cut are full too", async () => {
    const { server, copy } = setup(1)
    server.write("notes", note("a"))
    server.write("notes", note("b"))
    const reads: boolean[] = []
    let cut = false
    const pull = createChangesPull<Rows>({
      kinds,
      copy,
      fetch: (g, after, read) => {
        reads.push(read.full)
        if (after === 1 && !cut) {
          cut = true
          server.remove("notes", "a")
          server.forget()
        }
        return server.fetch(g, after)
      },
    })

    await pull("g1")

    expect(server.requests).toEqual([0, 1, 0])
    expect(reads).toEqual([true, true, true])
  })

  it("rejects an answer that does not match the wire and leaves the copy as it was", async () => {
    const copy = createChangesCopy<Rows>({
      name: "changes:u1",
      kinds,
      indexedDB: new IDBFactory() as unknown as IDBFactory,
    })
    await copy.replace("g1", { notes: [note("a")], tags: [] }, 1)
    const answers: unknown[] = [
      {
        status: "changes",
        after: 1,
        through: 2,
        current: 2,
        more: false,
        upserts: {},
        tombstones: [{ kind: "notes", id: 7 }],
      },
      {
        status: "changes",
        after: 1,
        through: 2,
        current: 2,
        more: false,
        upserts: { notes: [{ id: "b" }] },
        tombstones: [],
      },
    ]
    for (const answer of answers) {
      const pull = createChangesPull<Rows>({ kinds, copy, fetch: () => Promise.resolve(answer) })
      await expect(pull("g1")).rejects.toThrow()
    }
    expect(ids(await copy.read("notes", "g1"))).toEqual(["a"])
    expect(await copy.cursor("g1")).toBe(1)
  })

  it("rejects a page that claims more but does not move forward, instead of looping", async () => {
    const copy = createChangesCopy<Rows>({
      name: "changes:u1",
      kinds,
      indexedDB: new IDBFactory() as unknown as IDBFactory,
    })
    await copy.replace("g1", { notes: [], tags: [] }, 4)
    let calls = 0
    const pull = createChangesPull<Rows>({
      kinds,
      copy,
      fetch: (_g, after) => {
        calls++
        if (calls > 3) return Promise.reject(new Error(`looped`))
        return Promise.resolve({
          status: "changes",
          after,
          through: after,
          current: 9,
          more: true,
          upserts: {},
          tombstones: [],
        })
      },
    })

    await expect(pull("g1")).rejects.toThrow(/do not move forward/)
    expect(calls).toBe(1)
  })

  /**
   * A copy at cursor 4 and a pull whose server answers `answer` to the first request, when it asks
   * after 4, and rejects every other request, so a pull that does not move forward fails instead
   * of looping.
   */
  async function pullAnswering(answer: Record<string, unknown>) {
    const copy = createChangesCopy<Rows>({
      name: "changes:u1",
      kinds,
      indexedDB: new IDBFactory() as unknown as IDBFactory,
    })
    await copy.replace("g1", { notes: [note("a")], tags: [] }, 4)
    let asked = 0
    const pull = createChangesPull<Rows>({
      kinds,
      copy,
      fetch: (_g, after) =>
        after === 4 && ++asked === 1
          ? Promise.resolve({
            status: "changes",
            after: 4,
            through: 5,
            current: 5,
            more: false,
            upserts: { notes: [note("b")] },
            tombstones: [{ kind: "notes", id: "a" }],
            ...answer,
          })
          : Promise.reject(new Error(`asked after ${after}`)),
    })
    return { copy, pull }
  }

  it("rejects a page that answers another cursor than the one asked for", async () => {
    const { copy, pull } = await pullAnswering({ after: 3 })

    await expect(pull("g1")).rejects.toThrow(/do not move forward/)
    expect(ids(await copy.read("notes", "g1"))).toEqual(["a"])
    expect(await copy.cursor("g1")).toBe(4)
  })

  it("rejects a page complete through a sequence past the group's current one", async () => {
    const { copy, pull } = await pullAnswering({ through: 9, current: 5, more: true })

    await expect(pull("g1")).rejects.toThrow(/do not move forward/)
    expect(ids(await copy.read("notes", "g1"))).toEqual(["a"])
    expect(await copy.cursor("g1")).toBe(4)
  })

  it("rejects a last page that stops short of the group's current sequence", async () => {
    const { copy, pull } = await pullAnswering({ through: 5, current: 9, more: false })

    await expect(pull("g1")).rejects.toThrow(/do not move forward/)
    expect(ids(await copy.read("notes", "g1"))).toEqual(["a"])
    expect(await copy.cursor("g1")).toBe(4)
  })

  it("drops a row deleted on the server while a full read pages through the group", async () => {
    const { server, copy } = setup(1)
    server.write("notes", note("a"))
    server.write("notes", note("b"))
    const pull = createChangesPull<Rows>({
      kinds,
      copy,
      fetch: (g, after) => {
        if (after === 1) server.remove("notes", "a")
        return server.fetch(g, after)
      },
    })

    const result = await pull("g1")

    expect(server.requests).toEqual([0, 1, 2])
    expect(result).toMatchObject({ mode: "full", cursor: 3, pages: 3 })
    expect(ids(await copy.read("notes", "g1"))).toEqual(["b"])
  })

  it("restarts a full read once when the server cuts its log meanwhile", async () => {
    const { server, copy } = setup(1)
    server.write("notes", note("a"))
    server.write("notes", note("b"))
    let cut = false
    const pull = createChangesPull<Rows>({
      kinds,
      copy,
      fetch: (g, after) => {
        if (after === 1 && !cut) {
          cut = true
          server.remove("notes", "a")
          server.forget()
        }
        return server.fetch(g, after)
      },
    })

    const result = await pull("g1")

    expect(server.requests).toEqual([0, 1, 0])
    expect(result).toMatchObject({ mode: "full", cursor: 3 })
    expect(ids(await copy.read("notes", "g1"))).toEqual(["b"])
    expect(await copy.cursor("g1")).toBe(3)
  })

  it("finishes a multi-page full read when the server already forgot old deletions", async () => {
    const { server, copy, pull } = setup(1)
    server.write("notes", note("a"))
    server.write("notes", note("b"))
    server.write("notes", note("c"))
    server.remove("notes", "a")
    server.forget()
    server.write("notes", note("d"))

    const result = await pull("g1")

    expect(server.requests).toEqual([0, 2, 4])
    expect(result).toMatchObject({ mode: "full", cursor: 5, pages: 3, upserts: 3 })
    expect(ids(await copy.read("notes", "g1"))).toEqual(["b", "c", "d"])
    expect(await copy.cursor("g1")).toBe(5)
  })

  it("passes fullReadSince from page 1 to later pages of a full read only", async () => {
    const { server, copy } = setup(1)
    server.write("notes", note("a"))
    server.write("notes", note("b"))
    server.write("notes", note("c"))
    const seen: { after: number; read: { full: boolean; fullReadSince?: number } }[] = []
    const pull = createChangesPull<Rows>({
      kinds,
      copy,
      fetch: (g, after, read) => {
        seen.push({ after, read })
        return server.fetch(g, after, read)
      },
    })

    await pull("g1")
    expect(seen).toEqual([
      { after: 0, read: { full: true } },
      { after: 1, read: { full: true, fullReadSince: 3 } },
      { after: 2, read: { full: true, fullReadSince: 3 } },
    ])
    expect(Object.hasOwn(seen[0].read, "fullReadSince")).toBe(false)

    seen.length = 0
    server.write("notes", note("d"))
    server.write("notes", note("e"))
    await pull("g1")
    expect(seen).toEqual([
      { after: 3, read: { full: false } },
      { after: 4, read: { full: false } },
    ])
    expect(seen.every((entry) => !Object.hasOwn(entry.read, "fullReadSince"))).toBe(true)
  })

  it("resets fullReadSince on a full read restarted after a cut", async () => {
    const { server, copy } = setup(1)
    server.write("notes", note("a"))
    server.write("notes", note("b"))
    const seen: { after: number; read: { full: boolean; fullReadSince?: number } }[] = []
    let cut = false
    const pull = createChangesPull<Rows>({
      kinds,
      copy,
      fetch: (g, after, read) => {
        seen.push({ after, read })
        if (after === 1 && !cut) {
          cut = true
          server.remove("notes", "a")
          server.forget()
        }
        return server.fetch(g, after, read)
      },
    })

    const result = await pull("g1")

    expect(result).toMatchObject({ mode: "full", cursor: 3 })
    expect(seen).toEqual([
      { after: 0, read: { full: true } },
      { after: 1, read: { full: true, fullReadSince: 2 } },
      { after: 0, read: { full: true } },
    ])
    expect(Object.hasOwn(seen[2].read, "fullReadSince")).toBe(false)
    expect(ids(await copy.read("notes", "g1"))).toEqual(["b"])
  })

  it("uses attempt 2 page 1 current as fullReadSince after a restart", async () => {
    const { server, copy } = setup(1)
    server.write("notes", note("a"))
    server.write("notes", note("b"))
    const seen: { after: number; read: { full: boolean; fullReadSince?: number } }[] = []
    let cut = false
    const pull = createChangesPull<Rows>({
      kinds,
      copy,
      fetch: (g, after, read) => {
        seen.push({ after, read })
        if (after === 1 && !cut) {
          cut = true
          server.remove("notes", "a")
          server.forget()
          server.write("notes", note("c"))
        }
        return server.fetch(g, after, read)
      },
    })

    const result = await pull("g1")

    expect(result).toMatchObject({ mode: "full", cursor: 4 })
    expect(seen).toEqual([
      { after: 0, read: { full: true } },
      { after: 1, read: { full: true, fullReadSince: 2 } },
      { after: 0, read: { full: true } },
      { after: 3, read: { full: true, fullReadSince: 4 } },
    ])
    expect(ids(await copy.read("notes", "g1"))).toEqual(["b", "c"])
  })

  it("rejects a full read that the server cuts again after its one restart", async () => {
    const copy = createChangesCopy<Rows>({
      name: "changes:u1",
      kinds,
      indexedDB: new IDBFactory() as unknown as IDBFactory,
    })
    const asked: number[] = []
    const pull = createChangesPull<Rows>({
      kinds,
      copy,
      fetch: (_g, after) => {
        asked.push(after)
        if (asked.length > 6) return Promise.reject(new Error(`looped`))
        return Promise.resolve(
          after === 0
            ? {
              status: "changes",
              after,
              through: 1,
              current: 2,
              more: true,
              upserts: { notes: [note("a")] },
              tombstones: [],
            }
            : { status: "too-old", current: 2 },
        )
      },
    })

    await expect(pull("g1")).rejects.toThrow(/too old/)
    expect(asked).toEqual([0, 1, 0, 1])
    expect(await copy.cursor("g1")).toBeUndefined()
  })

  it("reads a group in full on every pull while the server's cursor stays at 0", async () => {
    const { server, copy, pull } = setup()

    expect(await pull("g1")).toMatchObject({ mode: "full", cursor: 0 })
    expect(await copy.cursor("g1")).toBe(0)
    expect(await pull("g1")).toMatchObject({ mode: "full", cursor: 0 })
    expect(server.requests).toEqual([0, 0])
  })

  it("ignores rows and tombstones of a kind the app does not know", async () => {
    const copy = createChangesCopy<Rows>({
      name: "changes:u1",
      kinds,
      indexedDB: new IDBFactory() as unknown as IDBFactory,
    })
    await copy.replace("g1", { notes: [note("a")], tags: [] }, 1)
    const pull = createChangesPull<Rows>({
      kinds,
      copy,
      fetch: () =>
        Promise.resolve({
          status: "changes",
          after: 1,
          through: 2,
          current: 2,
          more: false,
          upserts: { budgets: [{ anything: true }], notes: [note("b")] },
          tombstones: [{ kind: "budgets", id: "a" }],
        }),
    })

    expect(await pull("g1")).toMatchObject({ upserts: 1, tombstones: 0 })
    expect(ids(await copy.read("notes", "g1"))).toEqual(["a", "b"])
  })

  it("runs two pulls of one group one after the other, so the later never goes first", async () => {
    const { server, copy } = setup()
    server.write("notes", note("a"))
    const seen: number[] = []
    let release!: () => void
    const held = new Promise<void>((resolve) => release = resolve)
    const pull = createChangesPull<Rows>({
      kinds,
      copy,
      fetch: async (g, after) => {
        seen.push(after)
        if (seen.length === 1) await held
        return server.fetch(g, after)
      },
    })

    const first = pull("g1")
    const second = pull("g1")
    // Let IndexedDB and the second pull run as far as they can while the first one waits.
    for (let turn = 0; turn < 20; turn++) await new Promise((resolve) => setTimeout(resolve, 0))
    expect(seen).toEqual([0])
    release()
    await Promise.all([first, second])

    expect(seen).toEqual([0, 1])
  })

  it("drops one group's rows and cursor, so its next pull reads in full", async () => {
    const { server, copy, pull } = setup()
    server.write("notes", note("a"))
    await pull("g1")
    await copy.drop("g1")

    expect(await copy.cursor("g1")).toBeUndefined()
    expect(await copy.read("notes", "g1")).toEqual([])
    expect((await pull("g1")).mode).toBe("full")
  })
})

describe("createChangesCopy get", () => {
  const upserts = (notes: Note[], tags: Tag[] = []) => ({ notes, tags })
  const page = (rows: ReturnType<typeof upserts>, through = 1) => ({
    upserts: rows,
    tombstones: [],
    through,
  })
  const newCopy = () =>
    createChangesCopy<Rows>({
      name: "changes:u1",
      kinds,
      indexedDB: new IDBFactory() as unknown as IDBFactory,
    })

  it("returns the row an apply put, the one read returns", async () => {
    const copy = newCopy()
    await copy.apply("g1", page(upserts([note("a"), note("b")])))

    expect(await copy.get!("notes", "g1", "a")).toEqual(note("a"))
    expect(await copy.get!("notes", "g1", "a")).toEqual(
      (await copy.read("notes", "g1")).find((row) => row.id === "a"),
    )
  })

  it("returns the row a replace put, the one read returns", async () => {
    const copy = newCopy()
    await copy.replace("g1", upserts([note("a")]), 1)

    expect(await copy.get!("notes", "g1", "a")).toEqual(note("a"))
    expect(await copy.get!("notes", "g1", "a")).toEqual((await copy.read("notes", "g1"))[0])
  })

  it("returns undefined for an id, group or kind that holds no such row", async () => {
    const copy = newCopy()
    await copy.apply("g1", page(upserts([note("a")], [{ id: "t", name: "tag" }])))
    await copy.apply("g2", page(upserts([note("c")])))

    expect(await copy.get!("notes", "g1", "missing")).toBeUndefined()
    expect(await copy.get!("notes", "g2", "a")).toBeUndefined()
    expect(await copy.get!("tags", "g1", "a")).toBeUndefined()
    expect(await copy.get!("notes", "g1", "t")).toBeUndefined()
    expect(await copy.get!("notes", "never", "a")).toBeUndefined()
  })

  it("returns undefined for a row a later apply tombstoned", async () => {
    const copy = newCopy()
    await copy.apply("g1", page(upserts([note("a")])))
    await copy.apply("g1", {
      upserts: upserts([]),
      tombstones: [{ kind: "notes", id: "a" }],
      through: 2,
    })

    expect(await copy.get!("notes", "g1", "a")).toBeUndefined()
  })

  it("returns undefined for a row of a group dropped since", async () => {
    const copy = newCopy()
    await copy.apply("g1", page(upserts([note("a")])))
    await copy.drop("g1")

    expect(await copy.get!("notes", "g1", "a")).toBeUndefined()
  })
})

describe("createChangesCopy kinds", () => {
  const notesOnly: ChangesKinds<Pick<Rows, "notes">> = { notes: kinds.notes }
  const tagsFirst: ChangesKinds<Rows> = { tags: kinds.tags, notes: kinds.notes }

  /** One device's IndexedDB, opened by app versions that know different kinds. */
  function device() {
    const server = fakeServer(100)
    const indexedDB = new IDBFactory() as unknown as IDBFactory
    const open = <R>(appKinds: ChangesKinds<R>) => {
      const copy = createChangesCopy<R>({ name: "changes:u1", kinds: appKinds, indexedDB })
      const pull = createChangesPull<R>({
        kinds: appKinds,
        copy,
        fetch: (g, a) => server.fetch(g, a),
      })
      return { copy, pull }
    }
    const storeCursor = (value: unknown) =>
      createDataCache<{ key: string; value: unknown }>({
        name: "changes:u1",
        getId: (stored) => stored.key,
        indexedDB,
      }).put("cursors", { key: "g1", value })
    return { server, open, storeCursor }
  }

  for (const operation of ["drop", "replace"] as const) {
    it(`${operation} removes rows of kinds the app stopped syncing`, async () => {
      const { open } = device()
      const old = open(kinds).copy
      const rows = { notes: [note("a")], tags: [{ id: "t", name: "home" }] }
      await old.replace("other", rows, 1)
      await old.replace("g1", rows, 1)
      const narrow = open(notesOnly).copy
      if (operation === "drop") {
        await narrow.drop("g1")
        await narrow.drop("g1")
      } else {
        await narrow.replace("g1", { notes: [note("b")] }, 2)
      }
      const reopened = open(kinds).copy
      expect(await reopened.read("tags", "g1")).toEqual([])
      expect(await reopened.read("notes", "g1")).toEqual(operation === "drop" ? [] : [note("b")])
      expect(await reopened.cursor("g1")).toBeUndefined()
      expect(await narrow.cursor("g1")).toBe(operation === "drop" ? undefined : 2)
      expect((await reopened.groupIds?.())?.sort()).toEqual(
        operation === "drop" ? ["other"] : ["g1", "other"],
      )
      expect(await reopened.read("tags", "other")).toEqual(rows.tags)
      expect(await reopened.cursor("other")).toBe(1)
    })
  }

  for (const mode of ["full", "incremental"] as const) {
    it(`drop cancels a delayed ${mode} response and a queued pull across handles`, async () => {
      const { open, server } = device()
      const { copy } = open(kinds)
      server.write("notes", note("a"))
      if (mode === "incremental") await open(kinds).pull("g1")
      server.write("notes", note("b"))
      const started = Promise.withResolvers<boolean>()
      const resume = Promise.withResolvers<void>()
      const pull = createChangesPull<Rows>({
        copy,
        kinds,
        async fetch(group, after, read) {
          started.resolve(read.full)
          await resume.promise
          return server.fetch(group, after, read)
        },
      })
      const pending = pull("g1")
      expect(await started.promise).toBe(mode === "full")
      const queued = pull("g1")
      const other = pull("other")
      await open(notesOnly).copy.drop("g1")
      resume.resolve()
      const results = await Promise.allSettled([pending, queued])
      await other
      expect(await copy.cursor("g1")).toBeUndefined()
      expect(await copy.read("notes", "g1")).toEqual([])
      expect(await copy.groupIds?.()).toEqual(["other"])
      for (const result of results) {
        expect(result).toMatchObject({ status: "rejected", reason: { name: "AbortError" } })
      }
      expect(await pull("g1")).toMatchObject({ mode: "full", cursor: 2 })
      expect(await copy.read("notes", "g1")).toEqual([note("a"), note("b")])
    })
  }

  it("restores every row when a fresh pull starts during drop", async () => {
    const { open, server } = device()
    const { copy, pull } = open(kinds)
    server.write("notes", note("a"))
    await pull("g1")
    server.write("notes", note("b"))

    await Promise.all([copy.drop("g1"), pull("g1")])

    expect(await copy.cursor("g1")).toBe(2)
    expect(await copy.read("notes", "g1")).toEqual([note("a"), note("b")])
  })

  it("lists each saved group once across reopens and kind changes until dropped", async () => {
    const { open } = device()
    const { copy } = open(notesOnly)
    expect(await copy.groupIds?.()).toEqual([])

    await copy.replace("empty", { notes: [] }, 0)
    await copy.replace("empty", { notes: [] }, 0)
    await copy.apply("live", { upserts: { notes: [note("a")] }, tombstones: [], through: 1 })
    await copy.apply("live", { upserts: { notes: [] }, tombstones: [], through: 2 })

    expect((await copy.groupIds?.())?.sort()).toEqual(["empty", "live"])
    const reopened = open(kinds).copy
    expect((await reopened.groupIds?.())?.sort()).toEqual(["empty", "live"])
    expect(await copy.cursor("empty")).toBe(0)
    expect(await copy.cursor("live")).toBe(2)
    expect(await copy.read("notes", "live")).toEqual([note("a")])

    await reopened.drop("live")
    expect(await reopened.groupIds?.()).toEqual(["empty"])
  })

  it("keeps a pull for the same group in another database", async () => {
    const indexedDB = new IDBFactory()
    const copy = createChangesCopy<Rows>({ name: "first", kinds, indexedDB })
    const other = createChangesCopy<Rows>({ name: "second", kinds, indexedDB })
    const server = fakeServer(100)
    server.write("notes", note("a"))
    const pull = createChangesPull<Rows>({
      kinds,
      copy,
      async fetch(group, after) {
        await other.drop(group)
        return server.fetch(group, after)
      },
    })
    await pull("g1")
    expect(await copy.read("notes", "g1")).toEqual([note("a")])
    expect(await other.groupIds?.()).toEqual([])
  })

  it("drops rows from an overlapping write before the cursor names their kind", async () => {
    const { open } = device()
    const old = open(kinds).copy
    const narrow = open(notesOnly).copy
    const write = old.replace("g1", { notes: [], tags: [{ id: "t", name: "home" }] }, 1)
    await Promise.all([write, narrow.drop("g1")])
    expect(await old.read("tags", "g1")).toEqual([])
    expect(await old.groupIds?.()).toEqual([])
  })

  it("rejects listing, dropping and replacing when storage cannot open", async () => {
    const indexedDB = new IDBFactory()
    indexedDB.open = () => {
      throw new Error("storage unavailable")
    }
    const copy = createChangesCopy<Rows>({ name: "changes:u1", kinds, indexedDB })
    await expect(copy.groupIds?.()).rejects.toThrow("storage unavailable")
    await expect(copy.drop("g1")).rejects.toThrow("storage unavailable")
    await expect(copy.replace("g1", { notes: [], tags: [] }, 1)).rejects.toThrow(
      "storage unavailable",
    )
  })

  it("has no cursor and reads in full when the device has no copy", async () => {
    const { server, open } = device()
    server.write("notes", note("a"))
    const { copy, pull } = open(notesOnly)

    expect(await copy.cursor("g1")).toBeUndefined()
    expect((await pull("g1")).mode).toBe("full")
  })

  it("pulls incrementally when the app knows the same kinds as the copy", async () => {
    const { server, open } = device()
    server.write("notes", note("a"))
    await open(notesOnly).pull("g1")
    server.write("notes", note("b"))
    const { copy, pull } = open(notesOnly)

    expect(await copy.cursor("g1")).toBe(1)
    expect(await pull("g1")).toMatchObject({ mode: "incremental", cursor: 2, upserts: 1 })
    expect(server.requests).toEqual([0, 1])
  })

  it("reads in full and gets the old rows of a kind the app added since the last pull", async () => {
    const { server, open } = device()
    server.write("notes", note("a"))
    server.write("tags", { id: "t1", name: "home" })
    await open(notesOnly).pull("g1")
    const { copy, pull } = open(kinds)

    expect(await copy.cursor("g1")).toBeUndefined()
    expect(await pull("g1")).toMatchObject({ mode: "full", cursor: 2 })
    expect(ids(await copy.read("tags", "g1"))).toEqual(["t1"])
    expect(ids(await copy.read("notes", "g1"))).toEqual(["a"])
    expect(await copy.cursor("g1")).toBe(2)
  })

  it("reads in full when the app removed a kind since the last pull", async () => {
    const { server, open } = device()
    server.write("notes", note("a"))
    await open(kinds).pull("g1")
    const { copy, pull } = open(notesOnly)

    expect(await copy.cursor("g1")).toBeUndefined()
    expect((await pull("g1")).mode).toBe("full")
  })

  it("reads in full once a cursor stored as a plain number before kinds were kept", async () => {
    const { server, open, storeCursor } = device()
    server.write("notes", note("a"))
    await storeCursor(1)
    const { copy, pull } = open(notesOnly)

    expect(await copy.cursor("g1")).toBeUndefined()
    expect((await pull("g1")).mode).toBe("full")
    expect(await copy.cursor("g1")).toBe(1)
  })

  it("has no cursor, without throwing, for a stored value of any other shape", async () => {
    const { open, storeCursor } = device()
    const { copy } = open(notesOnly)
    const shapes = [
      null,
      "5",
      [],
      {},
      { through: "5", kinds: ["notes"] },
      { through: 5, kinds: "notes" },
      { through: 5, kinds: [1] },
    ]
    for (const value of shapes) {
      await storeCursor(value)
      expect(await copy.cursor("g1")).toBeUndefined()
    }
  })

  it("keeps the cursor when the app lists the same kinds in another order", async () => {
    const { server, open } = device()
    server.write("notes", note("a"))
    await open(kinds).pull("g1")
    server.write("tags", { id: "t1", name: "home" })
    const { copy, pull } = open(tagsFirst)

    expect(await copy.cursor("g1")).toBe(1)
    expect((await pull("g1")).mode).toBe("incremental")
  })
})
