import { assert, assertEquals, assertRejects } from "@std/assert"
import {
  type ParsedHistory,
  parseYnab,
  parseYnabBatches,
  type ParseYnabBatchesOptions,
} from "./app-exports.ts"
import { StatementError } from "./statement.ts"

const header = "Account,Date,Payee,Outflow,Inflow,Memo,Category\r\n"
const entry = "A,2024-01-02,Bob,1,,Lunch,Food\r\n"
const encoder = new TextEncoder()

function options(): ParseYnabBatchesOptions {
  const store = new Map<string, string>()
  return {
    batchSize: 1,
    currency: "KWD",
    scratch: {
      get(key) {
        return Promise.resolve(store.get(key))
      },
      set(key, value) {
        store.set(key, value)
        return Promise.resolve()
      },
    },
  }
}

function source(text: string) {
  return async function* () {
    for (const byte of encoder.encode(text)) yield Uint8Array.of(byte)
  }
}

/** Concatenate each list independently, as a consumer staging the batches would. */
async function collect(text: string, settings = options()): Promise<ParsedHistory> {
  const history: ParsedHistory = {
    accounts: [],
    categories: [],
    entries: [],
    transfers: [],
    rowErrors: [],
  }
  for await (const batch of parseYnabBatches(source(text), settings)) {
    assert(
      batch.entries.length + batch.transfers.length + batch.rowErrors.length <= settings.batchSize,
    )
    history.accounts.push(...batch.accounts)
    history.categories.push(...batch.categories)
    history.entries.push(...batch.entries)
    history.transfers.push(...batch.transfers)
    history.rowErrors.push(...batch.rowErrors)
  }
  return history
}

for (const delimiter of [",", "\t"]) {
  Deno.test(
    "one-byte chunks preserve lines, errors, names and late date evidence with " +
      JSON.stringify(delimiter),
    async () => {
      const text = ("\uFEFF\t\t\r\n" + header +
        'A,01/02/2024,Café,1.234,,"one\r\ntwo",Food\r\n' +
        "A,01/02/2024,Bob,no,,Lunch,Food\r\n" +
        "B,bad,Shop,1,,Lunch,Food\r\n" +
        ",01/02/2024,Bob,1,,Lunch,Food\r\n" +
        "A,01/23/2024,Bob,2,,Lunch,Food").replaceAll(",", delimiter)
      assertEquals(await collect(text), await parseYnab(text, options()))
    },
  )
}

Deno.test("split groups continue across batches and reset on an intervening entry", async () => {
  const text = header + ["Split (1/2) a", "Split (2/2) b", "Split (1/2)", "", "Split (2/2)"]
    .map((memo) => entry.replace("Lunch", memo)).join("")
  assertEquals(await collect(text), await parseYnab(text, options()))
})

Deno.test("distant transfers pair FIFO and retain split and unmatched legs", async () => {
  const text = header +
    "A,2024-01-02,Transfer : B,,1,Split (1/2) group,Food\n" +
    entry.replace("Lunch", "Split (2/2)") +
    "A,2024-01-02,Transfer : B,,1,second,\n" +
    "C,2024-01-02,Transfer : D,2,,out,\n" +
    "E,2024-01-02,Transfer : F,,3,alone,\n" + entry.repeat(100) +
    "D,2024-01-02,Transfer : C,,2,in,\n" +
    "B,2024-01-02,Transfer : A,1,,first,\n" +
    "B,2024-01-02,Transfer : A,1,,last,\n"
  assertEquals(await collect(text), await parseYnab(text, options()))
})

Deno.test("explicit date order resolves ambiguous dates", async () => {
  const text = header + entry.replace("2024-01-02", "01/02/2024")
  const settings = { ...options(), dateOrder: "dmy" as const }
  assertEquals(await collect(text, settings), await parseYnab(text, settings))
})

for (
  const [name, text] of Object.entries({
    empty: "",
    missing: "Account,Date\n",
    ambiguous: header + entry.replace("2024-01-02", "01/02/2024"),
    mixed: header + "A,23/01/2024,x,1,\nA,01/23/2024,x,1,",
    field: header + "x".repeat(10_001),
    columns: header + ",".repeat(1000),
    record: header + entry + 'A,2024-01-02,Bob,1,,"unfinished',
  })
) {
  Deno.test("rejects the whole register for " + name, async () => {
    await assertRejects(
      () => collect(text, { ...options(), dateOrder: name === "record" ? "ymd" : undefined }),
      StatementError,
    )
  })
}

Deno.test("invalid batch sizes and currency fail before reading", async () => {
  for (const batchSize of [0, -1, 1.5, Infinity]) {
    await assertRejects(() => collect(header, { ...options(), batchSize }), RangeError)
  }
  await assertRejects(() => collect(header, { ...options(), currency: "bad" }), RangeError)
})

for (const failure of ["abort", "scratch", "source", "break"]) {
  Deno.test(failure + " closes every opened source and stops output", async () => {
    let active = 0
    async function* open() {
      active++
      try {
        yield encoder.encode(header)
        yield encoder.encode(entry)
        if (failure === "source") throw new Error("source failed")
        yield encoder.encode(entry)
      } finally {
        active--
      }
    }
    const controller = new AbortController()
    const settings = { ...options(), dateOrder: "ymd" as const, signal: controller.signal }
    if (failure === "scratch") {
      settings.scratch.set = () => Promise.reject(new Error("scratch failed"))
    }
    const batches = parseYnabBatches(open, settings)
    if (failure === "scratch") await assertRejects(() => batches.next(), Error, "scratch failed")
    else {
      assertEquals((await batches.next()).done, false)
      if (failure === "abort") controller.abort(new Error("abort failed"))
      if (failure === "break") await batches.return(undefined)
      else await assertRejects(() => batches.next(), Error, failure + " failed")
    }
    assertEquals(active, 0)
  })
}

Deno.test("a slow consumer bounds reads and output above 5 MiB and 20,000 rows", async () => {
  const row = encoder.encode(entry.replace("Lunch", "x".repeat(256)))
  const count = 20_001
  assert(row.length * count > 5 * 1024 * 1024)
  let reads = 0
  async function* open() {
    yield encoder.encode(header)
    for (let i = 0; i < count; i++) {
      reads++
      yield row
    }
  }
  let seen = 0
  const settings = { ...options(), batchSize: 100, dateOrder: "ymd" as const }
  for await (const batch of parseYnabBatches(open, settings)) {
    assert(batch.entries.length <= settings.batchSize)
    seen += batch.entries.length
    await new Promise((resolve) => setTimeout(resolve, 0))
    assert(reads <= seen + 1)
  }
  assertEquals(seen, count)
})

Deno.test("batches mark Starting Balance and omit kind on regular entries", async () => {
  const text = header +
    "A,2024-01-01,Starting Balance,,100,,Inflow: Ready to Assign\r\n" +
    entry
  const history = await collect(text)
  assertEquals(history.entries.map((e) => ({ hasKind: "kind" in e, kind: e.kind })), [
    { hasKind: true, kind: "opening-balance" },
    { hasKind: false, kind: undefined },
  ])
  assertEquals(history, await parseYnab(text, options()))
})
