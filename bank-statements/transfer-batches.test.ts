import { assert, assertEquals, assertRejects, assertThrows } from "@std/assert"
import {
  parseBudgetBakersWallet,
  parseCashew,
  parseSpendee,
  parseToshl,
  readBudgetBakersWalletBatches,
  readCashewBatches,
  readSpendeeBatches,
  readToshlBatches,
} from "./app-exports.ts"
import { StatementError } from "./statement.ts"

const encoder = new TextEncoder()
function bytes(text: string) {
  return async function* () {
    for (const byte of encoder.encode(text)) yield Uint8Array.of(byte)
  }
}

class Scratch {
  data = new Map<string, string>()
  cleared = false
  get(key: string) {
    return Promise.resolve(this.data.get(key))
  }
  set(key: string, value: string) {
    this.data.set(key, value)
    return Promise.resolve()
  }
  clear() {
    this.cleared = true
    this.data.clear()
    return Promise.resolve()
  }
}

const date = "30/04/2024"
const header = "date;wallet;type;category name;amount;currency;note\r\n"
const out = date + ";A;Outgoing transfer;;1;USD;out\r\n"
const incoming = date + ";B;Incoming transfer;;1;USD;in\r\n"
const ordinary = "03/04/2024;A;Expense;Food;1;USD;Café\r\n"

Deno.test("phone readers preserve keys, multiline rows, aliases and errors", async () => {
  for (
    const [read, parse, names, first, wrong, partner, entry] of [
      [
        readSpendeeBatches,
        parseSpendee,
        header,
        out,
        incoming.replace(date, date + " 12:00"),
        incoming,
        ordinary,
      ],
      [
        readBudgetBakersWalletBatches,
        parseBudgetBakersWallet,
        "account,category,currency,amount,type,date,transfer,note\r\n",
        "A,,USD,1,expense,30/04/2024,true,first\r\n",
        "B,,USD,1,income,30/04/2024 12:00,true,wrong\r\n",
        "C,,USD,1,income,30/04/2024,true,partner\r\n",
        "A,Food,USD,1,expense,03/04/2024,false,Café\r\n",
      ],
      [
        readToshlBatches,
        parseToshl,
        "date,account,category,expense,income,currency,description," +
        "main currency,in main currency\r\n",
        "30/04/2024,A,Transfer,1,,USD,first,USD,-1\r\n",
        "30/04/2024,B,Transfer,,1,USD,wrong,USD,2\r\n",
        "30/04/2024,C,Transfer,,1,USD,partner,USD,1\r\n",
        "03/04/2024,A,Food,1,,USD,Café,,\r\n",
      ],
      [
        readCashewBatches,
        parseCashew,
        "account,amount,currency,title,note,date,category name\r\n",
        'A,-1,USD,first,"Move\r\nA → C",30/04/2024,\r\n',
        'B,1,USD,wrong,"Move\r\nA → B",30/04/2024,\r\n',
        'C,1,USD,partner,"Move\r\nA → C",30/04/2024,\r\n',
        "A,-1,USD,Café,,03/04/2024,Food\r\n",
      ],
    ] as const
  ) {
    const text = "\uFEFF" + names + entry + first + wrong + entry.replace("Café", '"Café\r\nTea"') +
      partner +
      first.replace(date, "bad") + entry.replace("USD", "?")
    const expected = parse(text)
    assertEquals(expected.transfers.length, 1)
    assertEquals(expected.rowErrors.length, 2)
    const scratch = new Scratch()
    assertEquals(await Array.fromAsync(read(bytes(text), scratch)), [expected])
    assert(scratch.cleared)
    const distant = names + entry.repeat(129) + first + wrong + entry.repeat(257) + partner
    const batches = await Array.fromAsync(read(bytes(distant), new Scratch()))
    const buffered = parse(distant)
    assertEquals(batches.flatMap((batch) => batch.entries), buffered.entries)
    assertEquals(batches.flatMap((batch) => batch.transfers), buffered.transfers)
    assertEquals(batches.flatMap((batch) => batch.rowErrors), buffered.rowErrors)
    for (const limits of [{ maxBytes: 8 }, { maxRows: 0 }]) {
      assertEquals(assertThrows(() => parse(text, limits), StatementError).code, "too-large")
    }
    for (const bad of ["", "no,columns", names + entry]) {
      const error = await assertRejects(
        () => Array.fromAsync(read(bytes(bad), new Scratch())),
        StatementError,
      )
      assertEquals(error.code, "malformed")
    }
  }
})

Deno.test("exact FIFO precedes FX and unmatched entries stay in line order", async () => {
  const fx = incoming.replace("USD", "EUR").replace(";1;", ";9;")
  for (
    const tail of [
      out + out + fx + ordinary.repeat(130) + incoming + incoming.replace(";B;", ";C;"),
      incoming + ordinary.repeat(130) + out + out + fx,
      out + incoming.replace(";B;", ";A;") + out + incoming.replace(";1;", ";2;") + ordinary,
      out.repeat(70) + out.replace(";A;", ";C;") + incoming.replace(";B;", ";A;"),
      out.repeat(63) + out.replace("USD", "EUR") + out.replace("USD", "GBP") +
      incoming.replace(";1;", ";2;").repeat(2),
    ]
  ) {
    const text = header + tail
    const batches = await Array.fromAsync(readSpendeeBatches(bytes(text), new Scratch()))
    const expected = parseSpendee(text)
    assertEquals(batches.flatMap((b) => b.transfers), expected.transfers)
    assertEquals(batches.flatMap((b) => b.entries), expected.entries)
  }
})

Deno.test("a large single queue uses scratch and replay stops at every batch", async () => {
  let pulled = 0
  let size = 0
  const scratch = new Scratch()
  const chunk = encoder.encode(out.replace("out", "x".repeat(260)))
  async function* source() {
    pulled = 0
    size = 0
    yield encoder.encode(header)
    for (let i = 0; i < 20001; i++) {
      pulled++
      size += chunk.length
      yield chunk
    }
    pulled++
    yield encoder.encode(incoming)
  }
  let rows = 0
  for await (const batch of readSpendeeBatches(source, scratch, { dateOrder: "dmy" })) {
    const count = Math.min(128, 20002 - rows)
    assertEquals(
      batch.entries.length + batch.transfers.length,
      count - Number(rows + count === 20002),
    )
    assertEquals(batch.transfers.length, Number(!rows))
    assert(scratch.data.size >= 20001)
    rows += count
    await Promise.resolve()
    assertEquals(pulled, rows)
  }
  assertEquals(rows, 20002)
  assert(size > 5 * 1024 * 1024)
  assert(scratch.cleared)
})

Deno.test("closing, cancellation and source or scratch failure clear staged legs", async () => {
  for (const mode of ["return", "abort", "source", "scratch", "tail", "field", "columns"]) {
    const scratch = new Scratch()
    const controller = new AbortController()
    let passes = 0
    if (mode === "scratch") scratch.set = () => Promise.reject(new Error("disk full"))
    const source = async function* () {
      yield encoder.encode(header + out.repeat(129))
      if (mode === "source" && ++passes === 2) throw new Error("source failed")
      if (mode === "tail") yield encoder.encode('"unfinished')
      if (mode === "field") yield encoder.encode("x".repeat(10001))
      if (mode === "columns") yield encoder.encode(";".repeat(1000))
    }
    const stream = readSpendeeBatches(source, scratch, {
      dateOrder: "dmy",
      signal: controller.signal,
    })
    if (mode === "return" || mode === "abort") {
      assert(!(await stream.next()).done)
      if (mode === "return") await stream.return(undefined)
      else {
        controller.abort()
        await assertRejects(() => stream.next(), DOMException)
      }
    } else if (mode === "source" || mode === "scratch") {
      if (mode === "source") assert(!(await stream.next()).done)
      await assertRejects(
        () => stream.next(),
        Error,
        mode === "source" ? "source failed" : "disk full",
      )
    } else {
      const error = await assertRejects(() => stream.next(), StatementError)
      assertEquals(error.code, mode === "tail" ? "malformed" : "too-large")
    }
    assert(scratch.cleared)
    assertEquals(scratch.data.size, 0)
  }
})
