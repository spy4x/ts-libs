import { expect } from "@std/expect"
import { describe, it } from "@std/testing/bdd"
import { IDBFactory, IDBIndex, IDBObjectStore } from "npm:fake-indexeddb@6.2.5"
import { createDataCache, type DataCache } from "./data-cache.ts"
import { idbRequest } from "./indexeddb.ts"

interface Task {
  id: string
  title: string
}

const task = (id: string, title = id): Task => ({ id, title })

function open(indexedDB: IDBFactory = new IDBFactory(), name = "data:u1"): DataCache<Task> {
  return createDataCache<Task>({
    name,
    getId: (t) => t.id,
    indexedDB: indexedDB as unknown as globalThis.IDBFactory,
  })
}

describe("createDataCache", () => {
  /** Record value reads and key seeks only while the write runs. */
  async function readsDuring(write: () => Promise<void>) {
    const reads: unknown[] = []
    const { get } = IDBObjectStore.prototype
    const { getAll, openKeyCursor, openCursor } = IDBIndex.prototype
    IDBObjectStore.prototype.get = function (key) {
      reads.push(key)
      return get.call(this, key)
    }
    IDBIndex.prototype.getAll = function (...args) {
      reads.push("getAll")
      return getAll.apply(this, args)
    }
    IDBIndex.prototype.openCursor = function (...args) {
      reads.push("openCursor")
      return openCursor.apply(this, args)
    }
    IDBIndex.prototype.openKeyCursor = function (...args) {
      reads.push(args[1])
      return openKeyCursor.apply(this, args)
    }
    try {
      await write()
      return reads
    } finally {
      IDBObjectStore.prototype.get = get
      Object.assign(IDBIndex.prototype, { getAll, openKeyCursor, openCursor })
    }
  }

  it("reads only the target row on a single put and seeks a key only for an insert", async () => {
    const cache = open()
    await cache.replace("cal", [task("z"), task("b"), task("y")])
    await cache.delete("cal", "b")
    await cache.replace("calendar", [task("a")])
    const update = await readsDuring(() => cache.put("cal", task("z", "updated")))
    expect(update).toEqual([["cal", "z"]])
    const insert = await readsDuring(() =>
      cache.batch([{ op: "put", scope: "cal", item: task("a") }])
    )
    expect(insert).toEqual([["cal", "a"], "prev"])
    expect(await cache.read("cal")).toEqual([task("z", "updated"), task("y"), task("a")])
  })

  it("reads only the changed row and cursor and keeps both in place", async () => {
    const cache = open()
    const rows = Array.from({ length: 100 }, (_, i) => task(String(i)))
    await cache.replace("rows", rows)
    await cache.replace("cursors", rows)
    const reads = await readsDuring(() =>
      cache.batch([
        { op: "put", scope: "rows", item: task("42", "updated") },
        { op: "put", scope: "cursors", item: task("3", "next") },
      ])
    )
    expect(reads).toEqual([["rows", "42"], ["cursors", "3"]])
    expect(await cache.read("rows")).toEqual(rows.with(42, task("42", "updated")))
    expect(await cache.read("cursors")).toEqual(rows.with(3, task("3", "next")))
  })

  it("appends concurrent pairs in batch order and keeps the last duplicate", async () => {
    const cache = open()
    await cache.replace("cal", [task("z")])
    await Promise.all(
      [["y", "b"], ["a", "a"]].map((ids) =>
        cache.batch(ids.map((id, i) => ({ op: "put", scope: "cal", item: task(id, String(i)) })))
      ),
    )
    expect(await cache.read("cal")).toEqual([
      task("z"),
      task("y", "0"),
      task("b", "1"),
      task("a", "1"),
    ])
  })

  it("rolls back the row when the cursor cannot be cloned", async () => {
    const cache = open()
    await cache.put("rows", task("a"))
    await cache.put("cursors", task("b"))
    const invalid = { ...task("b", "next"), callback: () => {} }
    await expect(cache.batch([
      { op: "put", scope: "rows", item: task("a", "updated") },
      { op: "put", scope: "cursors", item: invalid },
    ])).rejects.toThrow()
    expect(await cache.read("rows")).toEqual([task("a")])
    expect(await cache.read("cursors")).toEqual([task("b")])
  })

  it("skips reads for an empty batch and reads a scope once for three puts", async () => {
    const cache = open()
    expect(await readsDuring(() => cache.batch([]))).toEqual([])
    const reads = await readsDuring(() =>
      cache.batch(
        ["c", "b", "a"].map((id) => ({ op: "put", scope: "cal", item: task(id) })),
      )
    )
    expect(reads).toEqual(["getAll"])
    expect(await cache.read("cal")).toEqual([task("c"), task("b"), task("a")])
  })

  it("upgrades version 1 in place and appends after the last stored position", async () => {
    const factory = new IDBFactory() as unknown as globalThis.IDBFactory
    const request = factory.open("data:u1", 1)
    request.onupgradeneeded = () => {
      const items = request.result.createObjectStore("items", { keyPath: ["scope", "id"] })
      items.createIndex("byScope", "scope")
      items.put({ scope: "cal", id: "z", position: 0, item: task("z") })
      items.put({ scope: "cal", id: "y", position: 5, item: task("y") })
    }
    const old = await idbRequest(request)
    old.close()
    const cache = createDataCache<Task>({ name: "data:u1", indexedDB: factory, getId: (t) => t.id })
    await cache.put("cal", task("a"))
    const db = await idbRequest(factory.open("data:u1"))
    try {
      expect(db.version).toBe(2)
      const row = await idbRequest(db.transaction("items").objectStore("items").get(["cal", "a"]))
      expect(row.position).toBe(6)
    } finally {
      db.close()
    }
    expect(await cache.read("cal")).toEqual([task("z"), task("y"), task("a")])
  })

  it("serializes concurrent inserts into an empty scope between populated scopes", async () => {
    const factory = new IDBFactory() as unknown as globalThis.IDBFactory
    const cache = createDataCache<Task>({ name: "data:u1", indexedDB: factory, getId: (t) => t.id })
    await cache.replace("a", [task("a")])
    await cache.replace("z", [task("z")])
    await Promise.all([cache.put("cal", task("z")), cache.put("cal", task("a"))])
    expect(await cache.read("cal")).toEqual([task("z"), task("a")])
    const db = await idbRequest(factory.open("data:u1"))
    try {
      const items = db.transaction("items").objectStore("items")
      expect((await idbRequest(items.get(["cal", "z"]))).position).toBe(0)
      expect((await idbRequest(items.get(["cal", "a"]))).position).toBe(1)
    } finally {
      db.close()
    }
  })

  it("keeps the old item when a single put cannot clone its replacement", async () => {
    const cache = open()
    await cache.put("cal", task("a"))
    const invalid = { ...task("a", "changed"), callback: () => {} }
    await expect(cache.put("cal", invalid)).rejects.toThrow()
    expect(await cache.read("cal")).toEqual([task("a")])
  })

  it("reads nothing from a scope that was never written", async () => {
    expect(await open().read("calendar-1")).toEqual([])
  })

  it("replaces a scope with exactly the items given", async () => {
    const cache = open()
    await cache.replace("cal", [task("a"), task("b")])

    await cache.replace("cal", [task("b", "B2"), task("c")])

    expect(await cache.read("cal")).toEqual([task("b", "B2"), task("c")])
  })

  it("empties a scope when it is replaced with no items", async () => {
    const cache = open()
    await cache.replace("cal", [task("a")])

    await cache.replace("cal", [])

    expect(await cache.read("cal")).toEqual([])
  })

  it("keeps other scopes when one is replaced, cleared or changed", async () => {
    const cache = open()
    await cache.replace("one", [task("a")])
    await cache.replace("two", [task("x"), task("y")])

    await cache.replace("one", [task("b")])
    await cache.put("one", task("c"))
    await cache.delete("one", "b")
    await cache.clear("one")

    expect(await cache.read("one")).toEqual([])
    expect(await cache.read("two")).toEqual([task("x"), task("y")])
  })

  it("keeps a scope whose name is a prefix of another's apart", async () => {
    const cache = open()
    await cache.replace("cal", [task("a")])
    await cache.replace("cal-2", [task("b")])

    expect(await cache.read("cal")).toEqual([task("a")])
    await cache.clear("cal")
    expect(await cache.read("cal-2")).toEqual([task("b")])
  })

  it("adds an item and replaces the one with the same id", async () => {
    const cache = open()
    await cache.put("cal", task("a"))
    await cache.put("cal", task("b"))

    await cache.put("cal", task("a", "A2"))

    expect(await cache.read("cal")).toEqual([task("a", "A2"), task("b")])
  })

  it("deletes one item, and ignores an item that is not there", async () => {
    const cache = open()
    await cache.replace("cal", [task("a"), task("b")])

    await cache.delete("cal", "a")
    await cache.delete("cal", "nothing")

    expect(await cache.read("cal")).toEqual([task("b")])
  })

  it("gets one item by id", async () => {
    const cache = open()
    await cache.replace("cal", [task("a", "A")])

    expect(await cache.get("cal", "a")).toEqual(task("a", "A"))
    expect(await cache.get("cal", "b")).toBeUndefined()
    expect(await cache.get("other", "a")).toBeUndefined()
  })

  it("returns items in the order replace wrote them, not in order of id", async () => {
    const cache = open()
    await cache.replace("cal", [task("c"), task("a"), task("b")])

    expect((await cache.read("cal")).map((t) => t.id)).toEqual(["c", "a", "b"])
  })

  it("puts a new item after the others and keeps the place of one put again", async () => {
    const cache = open()
    await cache.replace("cal", [task("c"), task("a")])

    await cache.put("cal", task("b"))
    await cache.put("cal", task("c", "C2"))

    expect(await cache.read("cal")).toEqual([task("c", "C2"), task("a"), task("b")])
  })

  it("starts the order again when a scope is replaced", async () => {
    const cache = open()
    await cache.replace("cal", [task("a"), task("b")])

    await cache.replace("cal", [task("b"), task("a")])

    expect((await cache.read("cal")).map((t) => t.id)).toEqual(["b", "a"])
  })

  it("lists the scopes that hold items", async () => {
    const cache = open()
    await cache.replace("one", [task("a")])
    await cache.replace("two", [task("b")])
    await cache.replace("empty", [task("c")])
    await cache.clear("empty")

    expect((await cache.scopes()).sort()).toEqual(["one", "two"])
  })

  it("clears every scope at once", async () => {
    const cache = open()
    await cache.replace("one", [task("a")])
    await cache.replace("two", [task("b")])

    await cache.clearAll()

    expect(await cache.scopes()).toEqual([])
    expect(await cache.read("one")).toEqual([])
  })

  it("stays usable after clearAll", async () => {
    const cache = open()
    await cache.clearAll()

    await cache.put("cal", task("a"))

    expect(await cache.read("cal")).toEqual([task("a")])
  })

  it("removes every item of every scope on finish", async () => {
    const cache = open()
    await cache.replace("one", [task("a")])
    await cache.replace("two", [task("b")])

    await cache.finish()

    expect(await cache.scopes()).toEqual([])
    expect(await cache.read("one")).toEqual([])
    expect(await cache.get("two", "b")).toBeUndefined()
  })

  const writers: Record<string, (cache: DataCache<Task>) => Promise<void>> = {
    batch: (cache) => cache.batch([{ op: "put", scope: "cal", item: task("late") }]),
    replace: (cache) => cache.replace("cal", [task("late")]),
    put: (cache) => cache.put("cal", task("late")),
    delete: (cache) => cache.delete("cal", "a"),
    clear: (cache) => cache.clear("cal"),
  }
  for (const [name, call] of Object.entries(writers)) {
    it(`writes nothing with ${name} after finish`, async () => {
      const indexedDB = new IDBFactory()
      const finished = open(indexedDB)
      await finished.finish()
      // The next user's cache, here on the same database, shows what the finished one changes.
      const other = open(indexedDB)
      await other.replace("cal", [task("a"), task("b")])

      await call(finished)

      expect(await other.read("cal")).toEqual([task("a"), task("b")])
    })
  }

  it("does not start a write that was waiting for the database when finish was called", async () => {
    const read: string[] = []
    const cache = createDataCache<Task>({
      name: "data:u1",
      getId: (t) => (read.push(t.id), t.id),
      indexedDB: new IDBFactory() as unknown as globalThis.IDBFactory,
    })

    const put = cache.put("cal", task("late"))
    const finish = cache.finish()
    await Promise.all([put, finish])

    expect(read).toEqual([])
    expect(await cache.read("cal")).toEqual([])
  })

  it("removes a write whose transaction was already open when finish was called", async () => {
    let finish: Promise<void> | undefined
    const cache: DataCache<Task> = createDataCache<Task>({
      name: "data:u1",
      // The cache reads the id inside the put's transaction, so finish is called while it is open.
      getId: (t) => (finish ??= cache.finish(), t.id),
      indexedDB: new IDBFactory() as unknown as globalThis.IDBFactory,
    })

    await cache.put("cal", task("late"))
    await finish

    expect(finish).toBeDefined()
    expect(await cache.read("cal")).toEqual([])
  })

  it("leaves no database behind when a write comes after finish and deleteDatabase", async () => {
    const indexedDB = new IDBFactory()
    const cache = open(indexedDB)
    await cache.put("cal", task("a"))
    await cache.finish()
    await new Promise((resolve, reject) => {
      const request = indexedDB.deleteDatabase("data:u1")
      request.onsuccess = resolve
      request.onerror = reject
    })
    expect(await indexedDB.databases()).toEqual([])

    await cache.put("cal", task("late"))

    expect(await indexedDB.databases()).toEqual([])
  })

  it("finishes one instance only: another on the same database still writes", async () => {
    const indexedDB = new IDBFactory()
    await open(indexedDB).finish()

    const next = open(indexedDB)
    await next.put("cal", task("a"))

    expect(await next.read("cal")).toEqual([task("a")])
  })

  it("applies puts, deletes and replaces across scopes in one batch, in order", async () => {
    const cache = open()
    await cache.replace("cal-1", [task("a"), task("b")])
    await cache.replace("old", [task("z")])

    await cache.batch([
      { op: "put", scope: "cal-1", item: task("a", "A2") },
      { op: "delete", scope: "cal-1", id: "b" },
      { op: "put", scope: "cal-1", item: task("c") },
      { op: "replace", scope: "cal-2", items: [task("x"), task("y")] },
      { op: "clear", scope: "old" },
    ])

    expect(await cache.read("cal-1")).toEqual([task("a", "A2"), task("c")])
    expect(await cache.read("cal-2")).toEqual([task("x"), task("y")])
    expect(await cache.scopes()).toEqual(["cal-1", "cal-2"])
  })

  it("keeps order within a batch that replaces a scope and then puts into it", async () => {
    const cache = open()

    await cache.batch([
      { op: "replace", scope: "cal", items: [task("b"), task("a")] },
      { op: "put", scope: "cal", item: task("c") },
      { op: "put", scope: "cal", item: task("b", "B2") },
    ])

    expect(await cache.read("cal")).toEqual([task("b", "B2"), task("a"), task("c")])
  })

  it("applies none of a batch when one step fails", async () => {
    const cache = createDataCache<Task>({
      name: "data:u1",
      getId: (t) => {
        if (!t.id) throw new Error("item without id")
        return t.id
      },
      indexedDB: new IDBFactory() as unknown as globalThis.IDBFactory,
    })
    await cache.replace("cal", [task("a")])

    await expect(cache.batch([
      { op: "put", scope: "cal", item: task("b") },
      { op: "replace", scope: "other", items: [task("x")] },
      { op: "clear", scope: "cal" },
      { op: "put", scope: "cal", item: task("") },
    ])).rejects.toThrow("item without id")

    expect(await cache.read("cal")).toEqual([task("a")])
    expect(await cache.scopes()).toEqual(["cal"])
  })

  it("shows the last data to a cache opened again after a restart", async () => {
    const indexedDB = new IDBFactory()
    await open(indexedDB).replace("cal", [task("a")])

    expect(await open(indexedDB).read("cal")).toEqual([task("a")])
  })

  it("keeps one user's database apart from another's", async () => {
    const indexedDB = new IDBFactory()
    await open(indexedDB, "data:alice").replace("cal", [task("a")])

    expect(await open(indexedDB, "data:bob").read("cal")).toEqual([])
  })

  it("leaves the scope as it was when an item has no usable id", async () => {
    const indexedDB = new IDBFactory()
    const cache = createDataCache<Task>({
      name: "data:u1",
      getId: (t) => {
        if (!t.id) throw new Error("item without id")
        return t.id
      },
      indexedDB: indexedDB as unknown as globalThis.IDBFactory,
    })
    await cache.replace("cal", [task("a")])

    await expect(cache.replace("cal", [task("b"), task("")])).rejects.toThrow("item without id")

    expect(await cache.read("cal")).toEqual([task("a")])
  })

  it("rejects with the browser's reason when storage cannot be opened", async () => {
    const cache = createDataCache<Task>({
      name: "data:u1",
      getId: (t) => t.id,
      indexedDB: {
        open: () => {
          throw new Error("storage is blocked")
        },
      } as unknown as globalThis.IDBFactory,
    })

    await expect(cache.read("cal")).rejects.toThrow("storage is blocked")
  })
})

describe("DataCache.batch trim", () => {
  /** Ranks a task by the number in its title. */
  const byTitle = (t: Task) => Number(t.title)

  it("reads once per capped save and protects the new key after a clock rollback", async () => {
    const cache = open()
    const reads: number[] = []
    const getAll = IDBIndex.prototype.getAll
    IDBIndex.prototype.getAll = function (...args) {
      reads[reads.length - 1]++
      return getAll.apply(this, args)
    }
    try {
      for (const item of [task("a", "1000"), task("b", "1000"), task("c", "10"), task("d", "11")]) {
        reads.push(0)
        await cache.batch([
          { op: "put", scope: "cal", item },
          { op: "trim", scope: "cal", keep: 1, rank: byTitle, matches: (id) => id !== item.id },
        ])
      }
    } finally {
      IDBIndex.prototype.getAll = getAll
    }
    expect(reads).toEqual([1, 1, 1, 1])
    expect(await cache.read("cal")).toEqual([task("b", "1000"), task("d", "11")])
  })

  it("ranks snapshots isolated from the caller and earlier trims", async () => {
    const cache = open()
    const item = task("b", "2")
    await cache.replace("cal", [task("a", "1"), task("c", "0")])
    await cache.batch([
      { op: "put", scope: "cal", item },
      {
        op: "trim",
        scope: "cal",
        keep: 2,
        rank(t) {
          item.title = "0"
          const rank = byTitle(t)
          t.title = t.id === "b" ? "0" : "9"
          return rank
        },
      },
      { op: "trim", scope: "cal", keep: 1, rank: byTitle },
    ])
    expect(await cache.read("cal")).toEqual([task("b", "2")])
  })

  it("trims after replaces, updates, deletes and clears across scopes", async () => {
    const cache = open()
    await cache.batch([
      {
        op: "replace",
        scope: "cal",
        items: [task("b", "0"), task("a", "1"), task("b", "3"), task("d", "2")],
      },
      { op: "put", scope: "cal", item: task("a", "3") },
      { op: "put", scope: "other", item: task("a", "9") },
      { op: "clear", scope: "other" },
      {
        op: "trim",
        scope: "other",
        keep: 0,
        rank: () => {
          throw new Error("empty")
        },
      },
      { op: "put", scope: "cal", item: task("c", "9") },
      { op: "delete", scope: "cal", id: "c" },
      { op: "trim", scope: "cal", keep: 2, rank: byTitle },
    ])
    expect(await cache.read("cal")).toEqual([task("b", "3"), task("a", "3")])
    expect(await cache.read("other")).toEqual([])
  })

  it("keeps the highest ranked, counting the puts made earlier in the batch", async () => {
    const cache = open()
    await cache.replace("cal", [task("a", "3"), task("b", "1")])

    await cache.batch([
      { op: "put", scope: "cal", item: task("c", "4") },
      { op: "put", scope: "cal", item: task("d", "2") },
      { op: "trim", scope: "cal", keep: 2, rank: byTitle },
    ])

    expect(await cache.read("cal")).toEqual([task("a", "3"), task("c", "4")])
  })

  it("removes only items whose id matches, and leaves other scopes alone", async () => {
    const cache = open()
    await cache.replace("cal", [task("keep-a", "0"), task("x-1", "1"), task("x-2", "2")])
    await cache.replace("other", [task("x-1", "1"), task("x-2", "2")])

    await cache.batch([
      { op: "trim", scope: "cal", keep: 1, rank: byTitle, matches: (id) => id.startsWith("x-") },
    ])

    expect(await cache.read("cal")).toEqual([task("keep-a", "0"), task("x-2", "2")])
    expect(await cache.read("other")).toEqual([task("x-1", "1"), task("x-2", "2")])
  })

  it("removes the item placed earlier first when ranks are equal", async () => {
    const cache = open()
    await cache.replace("cal", [task("b", "1"), task("a", "1"), task("c", "1")])

    await cache.batch([{ op: "trim", scope: "cal", keep: 2, rank: byTitle }])

    expect(await cache.read("cal")).toEqual([task("a", "1"), task("c", "1")])
  })

  it("lets a later step of the batch put a removed item again, after the others", async () => {
    const cache = open()
    await cache.replace("cal", [task("a", "1"), task("b", "2")])

    await cache.batch([
      { op: "trim", scope: "cal", keep: 1, rank: byTitle },
      { op: "put", scope: "cal", item: task("a", "3") },
    ])

    expect(await cache.read("cal")).toEqual([task("b", "2"), task("a", "3")])
  })

  it("removes every matching item when keep is 0", async () => {
    const cache = open()
    await cache.replace("cal", [task("a", "1"), task("b", "2")])

    await cache.batch([{ op: "trim", scope: "cal", keep: 0, rank: byTitle }])

    expect(await cache.read("cal")).toEqual([])
  })

  it("removes nothing and ranks nothing at or under keep", async () => {
    const cache = open()
    await cache.replace("cal", [task("a"), task("b")])
    const rank = () => {
      throw new Error("ranked")
    }

    await cache.batch([{ op: "trim", scope: "cal", keep: 2, rank }])
    await cache.batch([{ op: "trim", scope: "cal", keep: 3, rank }])

    expect(await cache.read("cal")).toEqual([task("a"), task("b")])
  })

  it("leaves the cache as it was when rank throws", async () => {
    const cache = open()
    await cache.replace("cal", [task("a"), task("b")])
    const rank = () => {
      throw new Error("no rank")
    }

    await expect(cache.batch([
      { op: "put", scope: "cal", item: task("c") },
      { op: "trim", scope: "cal", keep: 1, rank },
    ])).rejects.toThrow("no rank")

    expect(await cache.read("cal")).toEqual([task("a"), task("b")])
  })
})
