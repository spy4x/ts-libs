import { assert, assertEquals, assertRejects, assertThrows } from "@std/assert"
import { parseZenmoney, readZenmoneyBatches } from "./app-exports.ts"
import { StatementError } from "./statement.ts"

const header =
  "date;categoryName;payee;comment;outcomeAccountName;outcome;outcomeCurrencyShortTitle;" +
  "incomeAccountName;income;incomeCurrencyShortTitle\r\n"
const row = "2024-03-01;Food;Cafe;;Card;5;EUR;;;\r\n"
const encoder = new TextEncoder()

function bytes(text: string) {
  return async function* () {
    for (const byte of encoder.encode(text)) yield Uint8Array.of(byte)
  }
}

Deno.test("Zenmoney keeps split text, source lines, operations and row errors", async () => {
  for (const delimiter of [";", ","]) {
    const text = ("\uFEFF\r\n  \r\n" + header + [
      '2024-03-01;Food;Café;"a\r\nb";Card;5;EUR;;;',
      "  ",
      "2024-03-01;Food;;;;;;Card;7;EUR",
      "2024-03-01;;;;Card;0;EUR;;;",
      "2024-03-01;;;;Card;2;EUR;Card;3;EUR",
      "2024-03-01;;;;Card;2;EUR;Cash;1;EUR",
      "2024-03-01;;;;Card;2;EUR;Cash;3;USD",
      "2024-03-01;;;;Card;2;EUR;Card;3;USD",
      "bad;;;;Card;1;EUR;;;",
      "2024-03-01;;;;Card;bad;EUR;;;",
      "2024-03-01;;;;Card;2;?;;;",
      "2024-03-01;;;;;2;EUR;;;",
      "2024-03-01;;;;;;;;;",
      '""',
    ].join("\r\n")).replaceAll(";", delimiter)
    const batches = await Array.fromAsync(readZenmoneyBatches(bytes(text)))
    assertEquals(batches, [parseZenmoney(text)])
    const [history] = batches
    assertEquals(history.entries.map((entry) => entry.amount), [-500, 700, 0, 100, -200, 300])
    assertEquals(history.entries[0].notes, "a\nb")
    assertEquals(history.rowErrors.map((error) => error.line), [13, 14, 15, 16, 17, 18])
    assertEquals(history.accounts, [{ name: "Card", kind: "asset" }, {
      name: "Cash",
      kind: "asset",
    }])
    assertEquals(history.categories, [{ name: "Food" }])
    assertEquals(history.transfers.map((t) => [t.foreignCurrency, t.foreignAmount]), [
      ["EUR", 100],
      ["USD", 300],
    ])
  }
})

Deno.test("Zenmoney replays ambiguous dates after a later date decides their order", async () => {
  const first = row.replace("2024-03-01", "03/04/2024")
  for (const [date, expected] of [["30/04/2024", "2024-04-03"], ["04/30/2024", "2024-03-04"]]) {
    const source = bytes(header + first.repeat(129) + row.replace("2024-03-01", date))
    const batches = await Array.fromAsync(readZenmoneyBatches(source))
    assertEquals(batches[0].entries[0].date, expected)
    assertEquals(batches[1].accounts, [{ name: "Card", kind: "asset", currency: "EUR" }])
    assertEquals(batches[1].categories, [{ name: "Food" }])
    assertEquals(batches.at(-1)?.entries.at(-1)?.date, "2024-04-30")
  }
  const explicit = readZenmoneyBatches(bytes(header + first), { dateOrder: "dmy" })
  assertEquals((await Array.fromAsync(explicit))[0].entries[0].date, "2024-04-03")
  assertEquals(await Array.fromAsync(readZenmoneyBatches(bytes(header))), [])
  for (const text of ["", "date;payee", header + first, header + "30/04/2024\n04/30/2024"]) {
    const error = await assertRejects(
      () => Array.fromAsync(readZenmoneyBatches(bytes(text))),
      StatementError,
    )
    assertEquals(error.code, "malformed")
  }
})

Deno.test("Zenmoney bounds rows and metadata under slow consumption", async () => {
  let pulled = 0
  let total = 0
  const padding = "x".repeat(260)
  async function* source() {
    yield encoder.encode(header)
    for (let i = 0; i < 20001; i++) {
      const chunk = encoder.encode(`2024-01-01;C${i};;${padding};A${i};2;USD;A${i};1;EUR\n`)
      pulled++
      total += chunk.length
      yield chunk
    }
  }
  let rows = 0
  for await (const batch of readZenmoneyBatches(source, { dateOrder: "ymd" })) {
    const count = Math.min(128, 20001 - rows)
    assertEquals(batch.entries.length, count * 2)
    assertEquals(batch.categories.length, count)
    assertEquals(batch.accounts.length, count)
    assertEquals(batch.accounts[0], { name: `A${rows}`, kind: "asset" })
    rows += count
    await Promise.resolve()
    assertEquals(pulled, rows)
  }
  assertEquals(rows, 20001)
  assert(total > 5 * 1024 * 1024)
  for (const limits of [{ maxBytes: 8 }, { maxRows: 0 }]) {
    assertEquals(
      assertThrows(() => parseZenmoney(header + row, limits), StatementError).code,
      "too-large",
    )
  }
})

Deno.test("Zenmoney abort and early return close the source and never resume staging", async () => {
  for (const abort of [true, false]) {
    const controller = new AbortController()
    let closed = false
    const source = async function* () {
      yield encoder.encode(header)
      try {
        yield encoder.encode(row.repeat(129))
      } finally {
        closed = true
      }
    }
    const batches = readZenmoneyBatches(source, { dateOrder: "ymd", signal: controller.signal })
    assertEquals((await batches.next()).done, false)
    if (abort) {
      controller.abort()
      await assertRejects(() => batches.next(), DOMException)
    } else await batches.return(undefined)
    assert(closed)
  }
})

Deno.test("Zenmoney rejects late source, encoding and CSV errors", async () => {
  for (
    const tail of [null, Uint8Array.of(255), '"unfinished', "x".repeat(10001), ";".repeat(1000)]
  ) {
    let closed = false
    const source = async function* () {
      yield encoder.encode(header)
      try {
        yield encoder.encode(row.repeat(128))
        if (tail === null) throw new Error("read failed")
        yield typeof tail === "string" ? encoder.encode(tail) : tail
      } finally {
        closed = true
      }
    }
    const batches = readZenmoneyBatches(source, { dateOrder: "ymd" })
    assertEquals((await batches.next()).done, false)
    const error = await assertRejects(() => batches.next(), Error)
    if (tail === null) assertEquals(error.message, "read failed")
    else if (typeof tail === "string") {
      assert(error instanceof StatementError)
      assertEquals(error.code, tail.startsWith('"') ? "malformed" : "too-large")
    } else assert(error instanceof TypeError)
    assert(closed)
  }
})

Deno.test("Zenmoney abort after a partial batch prevents successful completion", async () => {
  const controller = new AbortController()
  const batches = readZenmoneyBatches(bytes(header + row), { signal: controller.signal })
  assertEquals((await batches.next()).done, false)
  controller.abort()
  await assertRejects(() => batches.next(), DOMException)
})
