import { expect } from "@std/expect"
import { describe, it } from "@std/testing/bdd"
import { assertLinearGrowth } from "@integration-testing"
import {
  builtInProfiles,
  detectFormat,
  parseCamt053,
  parseMt940,
  parseOfx,
  parseQif,
  readStatement,
  StatementError,
  verifyStatement,
} from "./mod.ts"

const FIXTURES = new URL("./fixtures/", import.meta.url)
const bytes = (name: string) => Deno.readFile(new URL(name, FIXTURES))
const text = (name: string) => Deno.readTextFile(new URL(name, FIXTURES))
/** A UK QIF dated 5 and 7 March 2026: no day is above 12, so day-first and month-first both fit. */
const earlyMarch = "!Type:Bank\nD05/03/2026\nT-4.50\n^\nD07/03/2026\nT-2.00\n^\n"

describe("detectFormat", () => {
  it("names every fixture's format by content", async () => {
    const formats = await Promise.all(
      ["ofx1.ofx", "ofx2.qfx", "bank.qif", "camt053.xml", "mt940.sta", "signed.csv"].map(
        async (name) => detectFormat(await bytes(name)),
      ),
    )
    expect(formats).toEqual(["ofx", "ofx", "qif", "camt053", "mt940", "csv"])
  })

  it("names a PDF and refuses to guess at binary or other XML", () => {
    const encode = (value: string) => new TextEncoder().encode(value)
    expect(detectFormat(encode("%PDF-1.7\n"))).toBe("pdf")
    expect(detectFormat(encode("<html><body></body></html>"))).toBe("unknown")
    expect(detectFormat(Uint8Array.of(0, 1, 2, 3, 0, 0))).toBe("unknown")
  })

  const detect = (value: string) => detectFormat(new TextEncoder().encode(value))

  it("names a CSV whose table starts below a title line", () => {
    expect(detect("Kontoauszug\n\nDatum;Text;Betrag;Saldo\n02.01.2026;Example;-1,00;9,00\n"))
      .toBe("csv")
  })

  it("refuses plain text with no delimited line", () => {
    expect(detect("Dear customer\nthank you for banking with us\n")).toBe("unknown")
  })

  it("refuses a title above a single delimited line", () => {
    expect(detect("Kontoauszug\nDatum;Betrag\n")).toBe("unknown")
  })

  it("refuses a table that starts after 20 non-empty title lines", () => {
    const titles = Array.from({ length: 20 }, (_, index) => `Title ${index}\n`).join("")
    expect(detect(titles + "Datum;Betrag\n" + "02.01.2026;-1,00\n".repeat(25))).toBe("unknown")
  })

  it("refuses a title above lines whose column counts differ", () => {
    expect(detect("Kontoauszug\nDatum;Text;Betrag\n1;2\n3;4\n5;6\n")).toBe("unknown")
  })
})

describe("parseOfx", () => {
  it("reads OFX 1 SGML into rows in minor units with its closing balance", async () => {
    const statement = parseOfx(await text("ofx1.ofx"))
    expect(statement.rowErrors).toEqual([])
    expect(statement.rows).toEqual([
      {
        line: 39,
        date: "2026-01-02",
        amount: 150000,
        currency: "USD",
        payee: "Example Employer",
        memo: "Payroll",
        reference: "OFX1-0001",
      },
      {
        line: 47,
        date: "2026-01-05",
        amount: -4210,
        currency: "USD",
        payee: "Corner Store & Deli",
        reference: "OFX1-0002",
      },
      {
        line: 55,
        date: "2026-01-10",
        amount: -9999,
        currency: "USD",
        payee: "Example Utility",
        reference: "OFX1-0003",
        originalCurrency: "EUR",
      },
    ])
    expect(statement.closingBalance).toEqual({ amount: 135791, line: 73 })
  })

  it("reads OFX 2 XML, a credit card statement, the same way", async () => {
    const statement = parseOfx(await text("ofx2.qfx"))
    expect(statement.rows.map(({ date, amount, currency, payee }) => ({
      date,
      amount,
      currency,
      payee,
    }))).toEqual([
      { date: "2026-01-04", amount: -1200, currency: "GBP", payee: "Example Cinema" },
      { date: "2026-01-20", amount: 20000, currency: "GBP", payee: "Payment received" },
    ])
    expect(statement.rows.map((row) => row.line)).toEqual([21, 29])
    expect(statement.closingBalance?.amount).toBe(18800)
  })

  it("refuses an OFX 2 file with a DTD before reading any row", async () => {
    const source = (await text("ofx2.qfx")).replace(
      "<OFX>",
      `<!DOCTYPE OFX [<!ENTITY x "y">]><OFX>`,
    )
    expect(() => parseOfx(source)).toThrow(StatementError)
    try {
      parseOfx(source)
    } catch (error) {
      expect((error as StatementError).code).toBe("forbidden")
    }
  })

  it("refuses a file holding two accounts instead of mixing them", async () => {
    const source = await text("ofx1.ofx")
    const statement = source.slice(source.indexOf("<STMTTRNRS>"), source.indexOf("</BANKMSGSRSV1>"))
    const doubled = source.replace("</BANKMSGSRSV1>", `${statement}</BANKMSGSRSV1>`)
    expect(() => parseOfx(doubled)).toThrow("2 statements")
  })

  it("turns a transaction with a broken amount into a row error with its line", async () => {
    const statement = parseOfx((await text("ofx1.ofx")).replace("-42.10", "-42.1O"))
    expect(statement.rowErrors).toEqual([{ line: 47, reason: `amount "-42.1O" is not a number` }])
    expect(statement.rows).toHaveLength(2)
  })

  /** ofx1.ofx's second transaction (-42.10 USD) with `TRNAMT` set to `amount`, then `extra`. */
  async function secondRow(amount: string, extra: string) {
    const source = (await text("ofx1.ofx")).replace("<TRNAMT>-42.10", `<TRNAMT>${amount}${extra}`)
    const { rows, rowErrors } = parseOfx(source)
    return { row: rows.find((row) => row.line === 47), rowErrors }
  }

  it("reads a transaction without its own currency in the statement currency", async () => {
    const { row, rowErrors } = await secondRow("-42.10", "")
    expect(rowErrors).toEqual([])
    expect([row?.amount, row?.currency]).toEqual([-4210, "USD"])
  })

  it("reads a transaction whose own currency is the statement currency as before", async () => {
    const { row, rowErrors } = await secondRow(
      "-42.10",
      "<CURRENCY><CURRATE>1<CURSYM>USD</CURRENCY>",
    )
    expect(rowErrors).toEqual([])
    expect([row?.amount, row?.currency]).toEqual([-4210, "USD"])
  })

  it("reads a transaction in its own currency, with that currency's decimals", async () => {
    const { row, rowErrors } = await secondRow(
      "-5000",
      "<CURRENCY><CURRATE>0.0065<CURSYM>JPY</CURRENCY>",
    )
    expect(rowErrors).toEqual([])
    expect([row?.amount, row?.currency]).toEqual([-5000, "JPY"])
  })

  it("turns a transaction whose own currency is unknown into a row error", async () => {
    const { row, rowErrors } = await secondRow(
      "-5000",
      "<CURRENCY><CURRATE>1<CURSYM>XYZ</CURRENCY>",
    )
    expect(row).toBeUndefined()
    expect(rowErrors).toEqual([{ line: 47, reason: `unknown currency "XYZ"` }])
  })

  it("keeps an amount with only an original currency in the statement currency", async () => {
    const { row, rowErrors } = await secondRow(
      "-42.10",
      "<ORIGCURRENCY><CURRATE>1.1<CURSYM>EUR</ORIGCURRENCY>",
    )
    expect(rowErrors).toEqual([])
    expect([row?.amount, row?.currency, row?.originalCurrency]).toEqual([-4210, "USD", "EUR"])
  })

  it("reads hostile OFX 1 in linear time instead of hanging", async () => {
    const deep = (size: number) => `OFXHEADER:100\n<OFX>${"<A>".repeat(size)}${"</A>".repeat(size)}`
    const unclosed = (size: number) => `OFXHEADER:100\n<OFX>${"</".repeat(size)}`
    expect(() => parseOfx(deep(1_000))).toThrow("nested too deep")
    expect(() => parseOfx(unclosed(1_000))).toThrow(StatementError)
    await assertLinearGrowth((size) => expect(() => parseOfx(deep(size))).toThrow(), {
      small: 4_000,
      large: 40_000,
    })
    await assertLinearGrowth((size) => expect(() => parseOfx(unclosed(size))).toThrow(), {
      small: 40_000,
      large: 400_000,
    })
  })
})

describe("parseQif", () => {
  it("reads a QIF file with US dates, apostrophe years and grouped amounts", async () => {
    const statement = parseQif(await text("bank.qif"), { currency: "USD" })
    expect(statement.rowErrors).toEqual([])
    expect(statement.rows).toEqual([
      {
        line: 2,
        date: "2026-01-02",
        amount: 125000,
        currency: "USD",
        payee: "Example Employer",
        memo: "January salary",
        reference: "1001",
      },
      { line: 8, date: "2026-01-15", amount: -7525, currency: "USD", payee: "Example Pharmacy" },
      { line: 13, date: "2026-01-31", amount: -999, currency: "USD", payee: "Example Streaming" },
    ])
  })

  it("reports the date patterns when no day settles the order, and reads month-first", () => {
    const statement = parseQif(earlyMarch, { currency: "GBP" })
    expect(statement.rows.map((row) => row.date)).toEqual(["2026-05-03", "2026-07-03"])
    expect(statement.datePatterns).toEqual(["MM/DD/YYYY", "DD/MM/YYYY"])
  })

  it("reports no date patterns when a day above 12 settles the order", () => {
    const statement = parseQif(`${earlyMarch}D25/03/2026\nT-1.00\n^\n`, { currency: "GBP" })
    expect(statement.rows.map((row) => row.date)).toEqual([
      "2026-03-05",
      "2026-03-07",
      "2026-03-25",
    ])
    expect(statement.datePatterns).toBeUndefined()
  })

  it("reports no date patterns when every fitting pattern reads the same dates", () => {
    const statement = parseQif("!Type:Bank\nD05/05/2026\nT-1.00\n^\n", { currency: "GBP" })
    expect(statement.rows.map((row) => row.date)).toEqual(["2026-05-05"])
    expect(statement.datePatterns).toBeUndefined()
  })

  it("reports no date patterns when no pattern fits a date", () => {
    const statement = parseQif("!Type:Bank\nDsoon\nT-1.00\n^\n", { currency: "GBP" })
    expect(statement.rowErrors).toEqual([{ line: 2, reason: `date "soon" is not MM/DD/YYYY` }])
    expect(statement.datePatterns).toBeUndefined()
  })

  it("ignores malformed dates when detecting day-first order", () => {
    const source = "!Type:Bank\nD25/03/2026\nT-1.00\n^\nD05/04/2026\nT-2.00\n^\nDbad\nT-3.00\n^\n"
    const statement = parseQif(source, { currency: "GBP" })
    expect(statement.rows.map((row) => row.date)).toEqual(["2026-03-25", "2026-04-05"])
    expect(statement.rowErrors).toEqual([{ line: 8, reason: `date "bad" is not DD/MM/YYYY` }])
    expect(statement.datePatterns).toBeUndefined()
  })

  it("still reports rival date patterns when a malformed date is alongside ambiguous ones", () => {
    const source = "!Type:Bank\nD03/04/2026\nT-1.00\n^\nD05/04/2026\nT-2.00\n^\nDbad\nT-3.00\n^\n"
    const statement = parseQif(source, { currency: "GBP" })
    expect(statement.rows.map((row) => row.date)).toEqual(["2026-03-04", "2026-05-04"])
    expect(statement.rowErrors).toEqual([{ line: 8, reason: `date "bad" is not MM/DD/YYYY` }])
    expect(statement.datePatterns).toEqual(["MM/DD/YYYY", "DD/MM/YYYY"])
  })

  it("reports no date patterns when the caller names one", () => {
    const statement = parseQif(earlyMarch, { currency: "GBP", datePattern: "DD/MM/YYYY" })
    expect(statement.rows.map((row) => row.date)).toEqual(["2026-03-05", "2026-03-07"])
    expect(statement.datePatterns).toBeUndefined()
  })

  it("uses the caller's date pattern even when malformed or blank dates are present", () => {
    const source = "!Type:Bank\nD05/03/2026\nT-4.50\n^\nDbad\nT-1.00\n^\nT-2.00\n^\n"
    const statement = parseQif(source, { currency: "GBP", datePattern: "DD/MM/YYYY" })
    expect(statement.rows.map((row) => row.date)).toEqual(["2026-03-05"])
    expect(statement.rowErrors).toEqual([
      { line: 5, reason: `date "bad" is not DD/MM/YYYY` },
      { line: 8, reason: `date "" is not DD/MM/YYYY` },
    ])
    expect(statement.datePatterns).toBeUndefined()
  })

  it("refuses an unknown currency as a StatementError", () => {
    expect(() => parseQif("!Type:Bank\n", { currency: "XYZ" })).toThrow(StatementError)
  })

  it("refuses an investment section", () => {
    expect(() => parseQif("!Type:Invst\nD1/2'26\n^\n", { currency: "USD" })).toThrow(
      "is not an account",
    )
  })
})

describe("maxRows", () => {
  /** Runs `parse` and returns the code of the `StatementError` it throws. */
  function refusal(parse: () => unknown): string {
    try {
      parse()
    } catch (error) {
      if (error instanceof StatementError) return error.code
      throw error
    }
    throw new Error("the file was read")
  }

  it("counts QIF records that end in an indented ^", () => {
    const source = `!Type:Bank\n${" D1/2'26\n T1.00\n ^\n".repeat(3)}`
    expect(refusal(() => parseQif(source, { currency: "USD", maxRows: 2 }))).toBe("too-large")
  })

  it("counts self-closing OFX 2 transactions", async () => {
    const source = (await text("ofx2.qfx")).replace("</BANKTRANLIST>", "<STMTTRN/></BANKTRANLIST>")
    expect(refusal(() => parseOfx(source, { maxRows: 2 }))).toBe("too-large")
  })

  it("counts CAMT.053 entries with a namespace prefix of any length", async () => {
    const prefix = "p".repeat(100)
    const entry =
      `<${prefix}:Ntry xmlns:${prefix}="urn:iso:std:iso:20022:tech:xsd:camt.053.001.08"/>`
    const source = (await text("camt053.xml")).replace("</Stmt>", `${entry}</Stmt>`)
    expect(refusal(() => parseCamt053(source, { maxRows: 3 }))).toBe("too-large")
  })

  /**
   * A CAMT.053 statement with one booked entry split into `count` payments of 1.00 EUR, then
   * `unbalanced` booked entries of 1.00 EUR, each one row since its two 1.00 EUR payments do not
   * add up to it.
   */
  function oneBatch(count: number, unbalanced = 0): string {
    const payment = `<TxDtls><Amt Ccy="EUR">1.00</Amt></TxDtls>`
    return `<Document xmlns="urn:iso:std:iso:20022:tech:xsd:camt.053.001.08">` +
      `<BkToCstmrStmt><Stmt><Ntry><Amt Ccy="EUR">${count}.00</Amt><CdtDbtInd>CRDT</CdtDbtInd>` +
      `<Sts><Cd>BOOK</Cd></Sts><BookgDt><Dt>2026-01-05</Dt></BookgDt>` +
      `<NtryDtls>${payment.repeat(count)}</NtryDtls></Ntry>` +
      (`<Ntry><Amt Ccy="EUR">1.00</Amt><CdtDbtInd>CRDT</CdtDbtInd><Sts><Cd>BOOK</Cd></Sts>` +
        `<BookgDt><Dt>2026-01-06</Dt></BookgDt><NtryDtls>${payment.repeat(2)}</NtryDtls></Ntry>`)
        .repeat(unbalanced) +
      `</Stmt></BkToCstmrStmt></Document>`
  }

  it("counts the rows a CAMT.053 batch entry splits into", () => {
    expect(refusal(() => parseCamt053(oneBatch(3), { maxRows: 2 }))).toBe("too-large")
  })

  it("counts an unbalanced CAMT.053 batch entry after a split one", () => {
    expect(refusal(() => parseCamt053(oneBatch(2, 1), { maxRows: 2 }))).toBe("too-large")
  })

  it("reads a CAMT.053 file whose rows reach exactly maxRows", () => {
    expect(parseCamt053(oneBatch(2, 1), { maxRows: 3 }).rows.length).toBe(3)
  })
})

describe("parseCamt053", () => {
  it("reads booked entries with balances, payees and original amounts, and skips pending ones", async () => {
    const statement = parseCamt053(await text("camt053.xml"))
    expect(statement.rowErrors).toEqual([])
    expect(statement.openingBalance).toEqual({ amount: 100000, line: 16 })
    expect(statement.closingBalance).toEqual({ amount: 120010, line: 28 })
    expect(statement.rows).toEqual([
      {
        line: 40,
        date: "2026-01-05",
        amount: 25000,
        currency: "EUR",
        payee: "Example Client Ltd",
        memo: "Invoice 2026-001",
        reference: "BANK-REF-0001",
      },
      {
        line: 69,
        date: "2026-01-12",
        amount: -4990,
        currency: "EUR",
        payee: "Example Software Inc",
        memo: "Licence January",
        reference: "BANK-REF-0002",
        originalAmount: -5400,
        originalCurrency: "USD",
      },
    ])
    expect(verifyStatement(statement)).toEqual({ status: "verified" })
  })

  it("refuses a file with a DTD before reading any entry", async () => {
    const source = (await text("camt053.xml")).replace(
      "<Document",
      `<!DOCTYPE Document [<!ENTITY big "x">]><Document`,
    )
    try {
      parseCamt053(source)
      throw new Error("parsed a document with a DTD")
    } catch (error) {
      expect(error).toBeInstanceOf(StatementError)
      expect((error as StatementError).code).toBe("forbidden")
    }
  })

  /** A CAMT.053 statement from 1000.00 EUR to 700.00 EUR with one 300.00 EUR debit entry. */
  function batch(...transactions: string[]): string {
    return `<?xml version="1.0" encoding="UTF-8"?>
<Document xmlns="urn:iso:std:iso:20022:tech:xsd:camt.053.001.08"><BkToCstmrStmt><Stmt>
<Bal><Tp><CdOrPrtry><Cd>OPBD</Cd></CdOrPrtry></Tp>
<Amt Ccy="EUR">1000.00</Amt><CdtDbtInd>CRDT</CdtDbtInd></Bal>
<Bal><Tp><CdOrPrtry><Cd>CLBD</Cd></CdOrPrtry></Tp>
<Amt Ccy="EUR">700.00</Amt><CdtDbtInd>CRDT</CdtDbtInd></Bal>
<Ntry><NtryRef>E-1</NtryRef><Amt Ccy="EUR">300.00</Amt><CdtDbtInd>DBIT</CdtDbtInd>
<Sts><Cd>BOOK</Cd></Sts><BookgDt><Dt>2026-01-05</Dt></BookgDt><AcctSvcrRef>BATCH-1</AcctSvcrRef>
<AddtlNtryInf>Batch payment</AddtlNtryInf>
<NtryDtls>${transactions.join("")}</NtryDtls></Ntry>
</Stmt></BkToCstmrStmt></Document>`
  }

  /** One `TxDtls` paying `name`, with `amount` (an `Amt` or `AmtDtls` element) when given. */
  function payment(name: string, amount = ""): string {
    return `<TxDtls>${amount}<RltdPties><Cdtr><Nm>${name}</Nm></Cdtr>` +
      `<Dbtr><Nm>${name} as payer</Nm></Dbtr></RltdPties>` +
      `<RmtInf><Ustrd>Rent ${name}</Ustrd></RmtInf></TxDtls>`
  }

  it("reads an entry with one transaction as one row with its payee and memo", () => {
    const statement = parseCamt053(batch(payment("Alice")))
    expect(statement.rowErrors).toEqual([])
    expect(statement.rows.map(({ amount, payee, memo }) => ({ amount, payee, memo }))).toEqual([
      { amount: -30000, payee: "Alice", memo: "Rent Alice" },
    ])
  })

  it("splits a batch entry into one row per transaction when their amounts add up to it", () => {
    const statement = parseCamt053(batch(
      payment("Alice", `<Amt Ccy="EUR">100.00</Amt>`),
      payment("Bob", `<AmtDtls><TxAmt><Amt Ccy="EUR">200.00</Amt></TxAmt></AmtDtls>`),
    ))
    expect(statement.rowErrors).toEqual([])
    expect(statement.rows).toEqual([
      {
        line: 7,
        date: "2026-01-05",
        amount: -10000,
        currency: "EUR",
        payee: "Alice",
        memo: "Rent Alice",
        reference: "BATCH-1",
      },
      {
        line: 7,
        date: "2026-01-05",
        amount: -20000,
        currency: "EUR",
        payee: "Bob",
        memo: "Rent Bob",
        reference: "BATCH-1",
      },
    ])
    expect(verifyStatement(statement)).toEqual({ status: "verified" })
  })

  it("signs each split transaction by its own credit or debit mark", () => {
    const statement = parseCamt053(batch(
      payment("Alice", `<Amt Ccy="EUR">400.00</Amt>`),
      payment("Bob", `<Amt Ccy="EUR">100.00</Amt><CdtDbtInd>CRDT</CdtDbtInd>`),
    ))
    expect(statement.rows.map(({ amount, payee }) => ({ amount, payee }))).toEqual([
      { amount: -40000, payee: "Alice" },
      { amount: 10000, payee: "Bob as payer" },
    ])
  })

  it("keeps a batch whose amounts do not add up as one row with no payee", () => {
    const statement = parseCamt053(batch(
      payment("Alice", `<Amt Ccy="EUR">100.00</Amt>`),
      payment("Bob", `<Amt Ccy="EUR">150.00</Amt>`),
    ))
    expect(statement.rows).toEqual([
      {
        line: 7,
        date: "2026-01-05",
        amount: -30000,
        currency: "EUR",
        memo: "Batch payment",
        reference: "BATCH-1",
      },
    ])
  })

  it("keeps a batch with a transaction that states no amount as one row with no payee", () => {
    const statement = parseCamt053(batch(
      payment("Alice", `<Amt Ccy="EUR">300.00</Amt>`),
      payment("Bob"),
    ))
    expect(statement.rows.map(({ amount, payee, memo }) => ({ amount, payee, memo }))).toEqual([
      { amount: -30000, payee: undefined, memo: "Batch payment" },
    ])
  })

  it("keeps a batch with a transaction in another currency as one row with no payee", () => {
    const statement = parseCamt053(batch(
      payment("Alice", `<Amt Ccy="EUR">100.00</Amt>`),
      payment("Bob", `<Amt Ccy="USD">200.00</Amt>`),
    ))
    expect(statement.rows.map(({ amount, payee }) => ({ amount, payee }))).toEqual([
      { amount: -30000, payee: undefined },
    ])
  })

  it("reads an entry with an empty NtryDtls element as one row without a payee", () => {
    const statement = parseCamt053(batch())
    expect(statement.rowErrors).toEqual([])
    expect(statement.rows).toEqual([
      {
        line: 7,
        date: "2026-01-05",
        amount: -30000,
        currency: "EUR",
        memo: "Batch payment",
        reference: "BATCH-1",
      },
    ])
    expect(statement.rows[0].payee).toBeUndefined()
  })

  it("splits transactions spread across multiple NtryDtls blocks", () => {
    const source = `<?xml version="1.0" encoding="UTF-8"?>
<Document xmlns="urn:iso:std:iso:20022:tech:xsd:camt.053.001.08"><BkToCstmrStmt><Stmt>
<Ntry><NtryRef>E-1</NtryRef><Amt Ccy="EUR">300.00</Amt><CdtDbtInd>DBIT</CdtDbtInd>
<Sts><Cd>BOOK</Cd></Sts><BookgDt><Dt>2026-01-05</Dt></BookgDt><AcctSvcrRef>BATCH-1</AcctSvcrRef>
<AddtlNtryInf>Batch payment</AddtlNtryInf>
<NtryDtls>${payment("Alice", `<Amt Ccy="EUR">100.00</Amt>`)}</NtryDtls>
<NtryDtls>${payment("Bob", `<Amt Ccy="EUR">200.00</Amt>`)}</NtryDtls>
</Ntry></Stmt></BkToCstmrStmt></Document>`
    const statement = parseCamt053(source)
    expect(statement.rowErrors).toEqual([])
    expect(statement.rows.map(({ amount, payee, memo }) => ({ amount, payee, memo }))).toEqual([
      { amount: -10000, payee: "Alice", memo: "Rent Alice" },
      { amount: -20000, payee: "Bob", memo: "Rent Bob" },
    ])
  })

  it("keeps multiple NtryDtls whose amounts do not add up as one row with no payee", () => {
    const source = `<?xml version="1.0" encoding="UTF-8"?>
<Document xmlns="urn:iso:std:iso:20022:tech:xsd:camt.053.001.08"><BkToCstmrStmt><Stmt>
<Ntry><NtryRef>E-1</NtryRef><Amt Ccy="EUR">300.00</Amt><CdtDbtInd>DBIT</CdtDbtInd>
<Sts><Cd>BOOK</Cd></Sts><BookgDt><Dt>2026-01-05</Dt></BookgDt><AcctSvcrRef>BATCH-1</AcctSvcrRef>
<AddtlNtryInf>Batch payment</AddtlNtryInf>
<NtryDtls>${payment("Alice", `<Amt Ccy="EUR">100.00</Amt>`)}</NtryDtls>
<NtryDtls>${payment("Bob", `<Amt Ccy="EUR">150.00</Amt>`)}</NtryDtls>
</Ntry></Stmt></BkToCstmrStmt></Document>`
    const statement = parseCamt053(source)
    expect(statement.rows.map(({ amount, payee, memo }) => ({ amount, payee, memo }))).toEqual([
      { amount: -30000, payee: undefined, memo: "Batch payment" },
    ])
  })

  it("reads a single TxDtls when another NtryDtls block is empty", () => {
    const source = `<?xml version="1.0" encoding="UTF-8"?>
<Document xmlns="urn:iso:std:iso:20022:tech:xsd:camt.053.001.08"><BkToCstmrStmt><Stmt>
<Ntry><NtryRef>E-1</NtryRef><Amt Ccy="EUR">300.00</Amt><CdtDbtInd>DBIT</CdtDbtInd>
<Sts><Cd>BOOK</Cd></Sts><BookgDt><Dt>2026-01-05</Dt></BookgDt><AcctSvcrRef>BATCH-1</AcctSvcrRef>
<NtryDtls></NtryDtls>
<NtryDtls>${payment("Bob")}</NtryDtls>
</Ntry></Stmt></BkToCstmrStmt></Document>`
    const statement = parseCamt053(source)
    expect(statement.rows.map(({ amount, payee, memo }) => ({ amount, payee, memo }))).toEqual([
      { amount: -30000, payee: "Bob", memo: "Rent Bob" },
    ])
  })
})

describe("parseMt940", () => {
  it("reads :61: rows with reversals and :86: details, and the :60F: and :62F: balances", async () => {
    const statement = parseMt940(await text("mt940.sta"))
    expect(statement.rowErrors).toEqual([])
    expect(statement.openingBalance).toEqual({ amount: 50000, line: 5 })
    expect(statement.closingBalance).toEqual({ amount: 146950, line: 13 })
    expect(statement.rows).toEqual([
      {
        line: 6,
        date: "2026-01-02",
        amount: 100000,
        currency: "EUR",
        reference: "BANK-0001",
        memo: "Salary January from Example Employer",
      },
      {
        line: 9,
        date: "2026-01-05",
        amount: -3550,
        currency: "EUR",
        reference: "BANK-0002",
        memo: "Example Supermarket",
      },
      {
        line: 11,
        date: "2026-01-31",
        amount: 500,
        currency: "EUR",
        reference: "BANK-0003",
        memo: "Fee refund",
      },
    ])
    expect(verifyStatement(statement)).toEqual({ status: "verified" })
  })

  it("dates an entry in December by the year before a January value date", () => {
    const source =
      ":20:X\n:25:A\n:60F:C260101EUR0,00\n:61:2601011231D1,00NTRFNONREF\n:62F:D260101EUR1,00\n"
    expect(parseMt940(source).rows[0].date).toBe("2025-12-31")
  })

  /** The memo of each row of a one-row statement whose fields after `:61:` are `after`. */
  function memos(after: string): (string | undefined)[] {
    const source = ":20:X\n:25:A\n:60F:C260101EUR0,00\n:61:2601020102D1,00NTRFNONREF\n" + after
    return parseMt940(source).rows.map((row) => row.memo)
  }

  it("reads a :86: right after a :61: as that row's memo", () => {
    expect(memos(":86:Coffee\n:62F:D260102EUR1,00\n")).toEqual(["Coffee"])
  })

  it("keeps a row's own memo when a statement-level :86: follows :62F:", () => {
    expect(memos(":86:Coffee\n:62F:D260102EUR1,00\n:86:Statement info\n")).toEqual(["Coffee"])
  })

  it("does not read a statement-level :86: after :62F: as the memo of a row without one", () => {
    expect(memos(":62F:D260102EUR1,00\n:86:Statement info: interest rate changes\n"))
      .toEqual([undefined])
  })

  /** The first row of a one-row statement whose `:61:` line ends with `refTail`. */
  function rowWithRef(refTail: string) {
    const source = `:20:X\n:25:A\n:60F:C260101EUR0,00\n:61:2601020102D1,00NTRF${refTail}\n` +
      ":62F:D260102EUR1,00\n"
    return parseMt940(source).rows[0]
  }

  it("distinguishes rows that share a customer reference by their bank reference", () => {
    expect(rowWithRef("RENT//BANK-JAN-01").reference).toBe("BANK-JAN-01")
    expect(rowWithRef("RENT//BANK-FEB-01").reference).toBe("BANK-FEB-01")
  })

  it("falls back to the customer reference when there is no bank reference separator", () => {
    expect(rowWithRef("RENT").reference).toBe("RENT")
  })

  it("falls back to the customer reference when the bank reference is empty or whitespace", () => {
    expect(rowWithRef("RENT//").reference).toBe("RENT")
    expect(rowWithRef("RENT//   ").reference).toBe("RENT")
  })

  it("falls back to the customer reference when the bank reference is NONREF", () => {
    expect(rowWithRef("RENT//NONREF").reference).toBe("RENT")
  })

  it("omits reference when both customer and bank references are absent or NONREF", () => {
    for (const tail of ["NONREF", "NONREF//NONREF", "//", ""]) {
      const row = rowWithRef(tail)
      expect("reference" in row).toBe(false)
    }
  })

  it("preserves // inside the bank reference", () => {
    expect(rowWithRef("RENT//BANK//0001").reference).toBe("BANK//0001")
  })

  it("trims leading and trailing spaces from both references", () => {
    expect(rowWithRef("  RENT  //  BANK-0001  ").reference).toBe("BANK-0001")
    expect(rowWithRef("  RENT  //   ").reference).toBe("RENT")
  })

  it("reads the bank reference from the first line of a multi-line :61:", () => {
    expect(rowWithRef("RENT//BANK-0001\nSUPP INFO").reference).toBe("BANK-0001")
  })
})

describe("readStatement", () => {
  it("refuses a file past maxBytes before decoding it", () => {
    const file = new TextEncoder().encode("Date,Amount\n2026-01-01,1.00\n")
    try {
      readStatement(file, { maxBytes: 10, profile: builtInProfiles[0] })
      throw new Error("read a file past maxBytes")
    } catch (error) {
      expect(error).toBeInstanceOf(StatementError)
      expect((error as StatementError).code).toBe("too-large")
    }
  })

  it("refuses a file with more rows than maxRows before reading one", async () => {
    const file = await bytes("mt940.sta")
    expect(() => readStatement(file, { maxRows: 2 })).toThrow(
      "3 rows, over the limit of 2",
    )
  })

  it("reads a CSV that is not UTF-8 in its profile's encoding", () => {
    // "Магазин" in Windows-1251: `А`–`я` are 0xC0–0xFF. Read as Windows-1252, the default, it
    // would come out as "Ìàãàçèí".
    const shop = Uint8Array.from("Магазин", (char) => 0xc0 + char.charCodeAt(0) - 0x410)
    const head = new TextEncoder().encode(
      "Buchungstag;Empfänger;Verwendungszweck;Soll;Haben;Saldo\n03.01.2026;".replace("ä", "a"),
    )
    const tail = new TextEncoder().encode(";x;1,00;;-1,00\n")
    const file = Uint8Array.from([...head, ...shop, ...tail])
    const { fingerprint } = builtInProfiles[1]
    const profile = {
      ...builtInProfiles[1],
      encoding: "windows-1251" as const,
      // The header above has `a` for `ä`, so its names are not checked, only its column count.
      fingerprint: { ...fingerprint, headers: [] },
    }
    expect(readStatement(file, { profile }).rows.map((row) => row.payee)).toEqual(["Магазин"])
  })

  it("says a QIF's day and month order was not settled, and reads it with a given pattern", () => {
    const file = new TextEncoder().encode(earlyMarch)
    const guessed = readStatement(file, { currency: "GBP" })
    expect(guessed.datePatterns).toEqual(["MM/DD/YYYY", "DD/MM/YYYY"])
    const told = readStatement(file, { currency: "GBP", datePattern: "DD/MM/YYYY" })
    expect(told.rows.map((row) => row.date)).toEqual(["2026-03-05", "2026-03-07"])
    expect(told.datePatterns).toBeUndefined()
  })

  it("asks for a profile for CSV and refuses a PDF", () => {
    const encode = (value: string) => new TextEncoder().encode(value)
    expect(() => readStatement(encode("a,b\n1,2\n"))).toThrow("needs a profile")
    expect(() => readStatement(encode("%PDF-1.7\n"))).toThrow("cannot read a pdf file")
  })
})

describe("detectFormat MT940 bank header", () => {
  const detect = (value: string) => detectFormat(new TextEncoder().encode(value))
  const body = ":20:REF\n:25:ACC\n:28C:1\n:60F:C240101EUR100,00\n:62F:C240101EUR100,00\n"

  it("names an MT940 file with bank header lines above the :20: line", () => {
    expect(detect(`ABNANL2A\n940\nABNANL2A\n${body}`)).toBe("mt940")
  })

  it("does not look for :20: below the fifth non-blank line", () => {
    expect(detect(`A\nB\nC\nD\nE\n${body}`)).not.toBe("mt940")
  })

  it("still names an ordinary CSV", () => {
    expect(detect("Date,Amount\n2024-01-01,1.00\n")).toBe("csv")
  })
})
