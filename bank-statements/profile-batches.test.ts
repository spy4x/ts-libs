import { expect } from "@std/expect"
import { it } from "@std/testing/bdd"
import { builtInProfiles, parseProfileBatches, parseWithProfile, StatementError } from "./mod.ts"

const profile = builtInProfiles[0]
const header = "Date,Description,Amount,Currency,Balance\r\n"
const row = "2026-01-02,Shop,-3,EUR,7\r\n"
const encoder = new TextEncoder()
const open = (text: string) => () => new Blob([text]).stream()

for (const detect of [false, true]) {
  it(`matches buffered output with a ${detect ? "detected" : "given"} profile`, async () => {
    const source = '"unclosed\r\n\r\n' + header + '\r\n2026-01-02,"Café\r\n🍵",3,EUR,10\r\n' +
      "bad date,x,1,EUR,1\r\n" + row
    const chosen = { ...profile, headerLine: 3 }
    let reads = 0
    async function* bytes() {
      reads++
      for (const byte of encoder.encode("\uFEFF" + source)) yield Uint8Array.of(byte)
    }
    const batches = parseProfileBatches(bytes, detect ? [builtInProfiles[1], chosen] : chosen)
    expect(await Array.fromAsync(batches)).toEqual([parseWithProfile(source, chosen)])
    expect(reads).toBe(detect ? 2 : 1)
  })
}

it("detects and reads a split legacy header and payee", async () => {
  const source = "Buchungstag;Empfänger;Verwendungszweck;Soll;Haben;Saldo\n17.01.2026;Café;x;3;;7"
  async function* bytes() {
    for (const char of source) yield Uint8Array.of(char.charCodeAt(0))
  }
  expect(await Array.fromAsync(parseProfileBatches(bytes, builtInProfiles)))
    .toEqual([parseWithProfile(source, builtInProfiles[1])])
})

it("rejects missing, mismatched, partial and invalid profiles before yielding", async () => {
  const partial = header.replace("Amount", "Other")
  for (const text of ["", "date,amount\n", partial]) {
    await expect(parseProfileBatches(open(text), profile).next()).rejects.toThrow(StatementError)
  }
  await expect(parseProfileBatches(open(partial), [profile]).next())
    .rejects.toMatchObject({ code: "unsupported" })
  await expect(parseProfileBatches(open(header), { ...profile, headerLine: 0 }).next())
    .rejects.toThrow(TypeError)
})

it("accepts an explicit column-count-only fingerprint", async () => {
  const fingerprint = { ...profile.fingerprint, headers: [] }
  const given = { ...profile, fingerprint }
  expect(await Array.fromAsync(parseProfileBatches(open(header + row), given)))
    .toEqual([parseWithProfile(header + row, given)])
})

it("counts a quoted empty record as a failed mapping", async () => {
  const source = header + '""\n'
  expect(await Array.fromAsync(parseProfileBatches(open(source), profile)))
    .toEqual([parseWithProfile(source, profile)])
})

it("rejects a fingerprint that only names part of the header", async () => {
  const fingerprint = { ...profile.fingerprint, headers: ["date"] }
  await expect(parseProfileBatches(open(header), [{ ...profile, fingerprint }]).next())
    .rejects.toThrow(TypeError)
})

it("rechecks the fingerprint when the source reopens", async () => {
  let reads = 0
  const batches = parseProfileBatches(() => open(reads++ ? "other\n" : header)(), [profile])
  await expect(batches.next()).rejects.toThrow(StatementError)
  expect(reads).toBe(2)
})

it("emits nothing for a header and blank lines", async () => {
  expect(await Array.fromAsync(parseProfileBatches(open(header + "\n \n"), profile))).toEqual([])
})

it("bounds detection, reads and mixed batches over 5 MiB and flushes the remainder", async () => {
  const record = row.replace("Shop", "x".repeat(270))
  const total = 20_003
  const counts: number[] = []
  async function* source() {
    const pass = counts.push(0) - 1
    yield encoder.encode(header)
    for (let i = 0; i < total; i++) {
      counts[pass]++
      yield encoder.encode(i % 2 ? record : record.replace("2026", "oops"))
    }
  }
  let seen = 0
  for await (const batch of parseProfileBatches(source, [profile])) {
    const size = Math.min(256, total - seen)
    expect(batch.rows.length).toBe(Math.floor(size / 2))
    expect(batch.rowErrors.length).toBe(Math.ceil(size / 2))
    seen += size
    await Promise.resolve()
    expect(counts[0]).toBeLessThan(700)
    expect(counts[1]).toBe(seen)
  }
  expect(seen).toBe(total)
  expect(record.length * seen).toBeGreaterThan(5 * 1024 * 1024)
})

for (
  const [reason, tail] of [
    ["unclosed-quote", '"open'],
    ["field-too-long", "x".repeat(10_001)],
    ["too-many-columns", ",".repeat(1_000)],
    ["decode", Uint8Array.of(0xc3)],
    ["producer", null],
  ] as const
) {
  it(`rejects a late ${reason} failure after a full batch`, async () => {
    async function* source() {
      yield encoder.encode(header + row.repeat(256))
      if (tail === null) throw new Error("producer")
      yield typeof tail === "string" ? encoder.encode(tail) : tail
    }
    const batches = parseProfileBatches(source, profile)
    expect((await batches.next()).done).toBe(false)
    await expect(batches.next()).rejects.toThrow(reason === "decode" ? TypeError : reason)
  })
}

it("counts input bytes and failed mappings against limits", async () => {
  const bytes = open(header + "bad\n" + row)
  for (const limits of [{ maxBytes: header.length }, { maxRows: 1 }]) {
    await expect(Array.fromAsync(parseProfileBatches(bytes, profile, limits)))
      .rejects.toMatchObject({ code: "too-large" })
  }
})

it("closes the producer on return and rejects on abort between batches", async () => {
  for (const abort of [false, true]) {
    let closed = false
    const source = async function* () {
      try {
        yield encoder.encode(header + row.repeat(512))
      } finally {
        closed = true
      }
    }
    const controller = new AbortController()
    const batches = parseProfileBatches(source, profile, { signal: controller.signal })
    expect((await batches.next()).done).toBe(false)
    if (abort) {
      controller.abort(new Error("cancelled"))
      await expect(batches.next()).rejects.toThrow("cancelled")
    } else await batches.return(undefined)
    expect(closed).toBe(true)
  }
})
