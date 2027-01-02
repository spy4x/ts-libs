import { expect } from "@std/expect"
import { describe, it } from "@std/testing/bdd"
import {
  builtInProfiles,
  guessProfile,
  guessProfileAndDates,
  matchProfile,
  parseMt940,
  parseWithProfile,
  readStatement,
  type StatementProfile,
  verifyStatement,
} from "./mod.ts"

const FIXTURES = new URL("./fixtures/", import.meta.url)
const text = (name: string) => Deno.readTextFile(new URL(name, FIXTURES))
const [signed, debitCredit, preamble] = builtInProfiles

describe("built-in profiles", () => {
  it("read the signed-amount fixture into rows in minor units that verify", async () => {
    const statement = parseWithProfile(await text("signed.csv"), signed)
    expect(statement.rowErrors).toEqual([])
    expect(statement.rows.map(({ line, date, amount, currency, memo, balance }) => ({
      line,
      date,
      amount,
      currency,
      memo,
      balance,
    }))).toEqual([
      {
        line: 2,
        date: "2026-01-02",
        amount: 250000,
        currency: "EUR",
        memo: "Salary",
        balance: 350000,
      },
      {
        line: 3,
        date: "2026-01-03",
        amount: -8437,
        currency: "EUR",
        memo: "Groceries, weekly",
        balance: 341563,
      },
      {
        line: 4,
        date: "2026-01-05",
        amount: -120000,
        currency: "EUR",
        memo: "Rent",
        balance: 221563,
      },
      {
        line: 5,
        date: "2026-01-07",
        amount: -350,
        currency: "EUR",
        memo: "Coffee",
        balance: 221213,
      },
    ])
    expect(verifyStatement(statement)).toEqual({ status: "verified" })
  })

  it("read debit and credit columns newest first, a negative debit included, and verify", async () => {
    const file = await Deno.readFile(new URL("debit-credit.csv", FIXTURES))
    const statement = readStatement(file, { profile: debitCredit })
    expect(statement.rows.map(({ date, amount, balance }) => ({ date, amount, balance }))).toEqual([
      { date: "2026-01-07", amount: -104520, balance: 95000 },
      { date: "2026-01-05", amount: -480, balance: 199520 },
      { date: "2026-01-03", amount: 200000, balance: 200000 },
    ])
    expect(verifyStatement(statement)).toEqual({ status: "verified" })
  })

  it("skip preamble lines and read parenthesised and original amounts", async () => {
    const statement = parseWithProfile(await text("preamble.csv"), preamble)
    expect(statement.rowErrors).toEqual([])
    expect(statement.rows).toEqual([
      {
        line: 5,
        date: "2026-01-02",
        amount: -123456,
        currency: "USD",
        payee: "Online Shop",
        reference: "REF-001",
      },
      {
        line: 6,
        date: "2026-01-10",
        amount: -11000,
        currency: "USD",
        payee: "Hotel Example",
        reference: "REF-002",
        originalAmount: -10000,
        originalCurrency: "EUR",
      },
      {
        line: 7,
        date: "2026-01-15",
        amount: 2500,
        currency: "USD",
        payee: "Refund Example",
        reference: "REF-003",
      },
    ])
  })
})

describe("verifyStatement", () => {
  it("fails a statement with one amount changed and names that row's line", async () => {
    const source = (await text("signed.csv")).replace("-1200.00", "-1210.00")
    expect(verifyStatement(parseWithProfile(source, signed))).toEqual({
      status: "failed",
      failures: [{ type: "running", line: 4, expected: 220563, found: 221563 }],
    })
  })

  it("fails a closing balance one cent off with the expected and the found closing", async () => {
    const source = (await text("mt940.sta")).replace(
      ":62F:C260131EUR1469,50",
      ":62F:C260131EUR1469,51",
    )
    expect(verifyStatement(parseMt940(source))).toEqual({
      status: "failed",
      failures: [{ type: "closing", line: 13, expected: 146950, found: 146951 }],
    })
  })

  it("fails a closing balance that does not follow the last running balance", async () => {
    const statement = parseWithProfile(await text("signed.csv"), signed)
    statement.closingBalance = { amount: 221214, line: 6 }
    expect(verifyStatement(statement)).toEqual({
      status: "failed",
      failures: [{ type: "closing", line: 6, expected: 221213, found: 221214 }],
    })
  })

  it("returns unverifiable for one row whose balance nothing else states", async () => {
    const source = (await text("signed.csv")).split("\n").slice(0, 2).join("\n")
    const statement = parseWithProfile(source, signed)
    expect(statement.rows).toHaveLength(1)
    expect(verifyStatement(statement)).toEqual({ status: "unverifiable" })
  })

  it("returns unverifiable for a file without balances", async () => {
    expect(verifyStatement(parseWithProfile(await text("preamble.csv"), preamble))).toEqual({
      status: "unverifiable",
    })
  })

  it("never verifies a statement with a row error, even when the balances add up", async () => {
    const source = `${await text("signed.csv")}2026-02-30,Bad date,0.00,EUR,2212.13\n`
    const statement = parseWithProfile(source, signed)
    expect(statement.rows).toHaveLength(4)
    expect(verifyStatement(statement)).toEqual({
      status: "failed",
      failures: [{ type: "row-error", line: 6, reason: `date "2026-02-30" is not YYYY-MM-DD` }],
    })
  })
})

describe("parseWithProfile", () => {
  it("turns a row with an unclosed quote into a row error and keeps the rows before it", async () => {
    const statement = parseWithProfile(
      `${await text("signed.csv")}2026-01-08,"Broken,-1.00,EUR,2211.13\n`,
      signed,
    )
    expect(statement.rows).toHaveLength(4)
    expect(statement.rowErrors).toEqual([{ line: 6, reason: "csv: unclosed-quote" }])
  })

  it("refuses a profile that does not match the schema", () => {
    const broken = { ...signed, date: { column: -1, pattern: "YYYY-MM-DD" } } as StatementProfile
    expect(() => parseWithProfile("", broken)).toThrow(TypeError)
  })

  it("refuses a file with more rows than maxRows before reading one", async () => {
    const source = await text("signed.csv")
    expect(() => parseWithProfile(source, signed, { maxRows: 3 })).toThrow(
      "4 rows, over the limit of 3",
    )
  })
})

describe("matchProfile", () => {
  it("ranks the profile whose fingerprint the file has first", async () => {
    const decode = new TextDecoder("windows-1252")
    const samples = [
      await text("signed.csv"),
      decode.decode(await Deno.readFile(new URL("debit-credit.csv", FIXTURES))),
      await text("preamble.csv"),
    ]
    expect(samples.map((sample) => matchProfile(sample, builtInProfiles)[0]?.profile.id)).toEqual(
      builtInProfiles.map((profile) => profile.id),
    )
    expect(matchProfile(await text("signed.csv"), builtInProfiles)[0].score).toBe(1)
  })

  it("leaves out a profile whose column count differs", () => {
    expect(matchProfile("Date,Description,Amount\n2026-01-01,x,1.00\n", [signed])).toEqual([])
  })
})

describe("guessProfile", () => {
  it("guesses a profile for the signed fixture that reads the same rows", async () => {
    const source = await text("signed.csv")
    const guess = guessProfile(source, "USD")
    expect(guess).not.toBeNull()
    const { id: _id, name: _name, ...shape } = guess!
    expect(shape).toEqual({
      encoding: "utf-8",
      delimiter: ",",
      headerLine: 1,
      date: { column: 0, pattern: "YYYY-MM-DD" },
      amount: { column: 2 },
      numberFormat: { decimal: ".", group: "" },
      negatives: ["minus", "parentheses", "trailing-minus"],
      currency: { column: 3 },
      description: 1,
      balance: 4,
      fingerprint: {
        headers: ["date", "description", "amount", "currency", "balance"],
        columns: 5,
        delimiter: ",",
      },
    })
    expect(parseWithProfile(source, guess!).rows).toEqual(parseWithProfile(source, signed).rows)
  })

  it("finds a debit and credit pair, the number format and a preamble", () => {
    const source = [
      "Statement of account",
      "",
      "Datum;Empfänger;Soll;Haben;Saldo",
      "03.01.2026;Arbeitgeber;;2.000,00;2.000,00",
      "05.01.2026;Bäckerei;4,80;;1.995,20",
      "07.01.2026;Stadtwerke;1.045,20;;950,00",
    ].join("\n")
    const guess = guessProfile(source, "EUR")!
    expect(guess.headerLine).toBe(3)
    expect(guess.amount).toEqual({ debit: 2, credit: 3 })
    expect(guess.numberFormat).toEqual({ decimal: ",", group: "." })
    expect(guess.currency).toEqual({ code: "EUR" })
    expect(guess.payee).toBe(1)
    expect(verifyStatement(parseWithProfile(source, guess))).toEqual({ status: "verified" })
  })

  const rows = (header: string, ...lines: string[]) => [header, ...lines].join("\n") + "\n"

  it("guesses the same number format for 1.200 and 2.300 whether or not they are negative", () => {
    const format = (...values: string[]) =>
      guessProfile(rows("Date,Amount", ...values.map((value) => `2026-01-15,${value}`)), "EUR")!
        .numberFormat
    expect(format("1.200", "2.300")).toEqual(format("-1.200", "-2.300"))
  })

  it("takes the amount column, never a numeric reference column left of it", () => {
    const source = rows(
      "Date,Reference,Description,Amount",
      "2026-01-15,100234,Coffee,-4.50",
      "2026-01-16,100235,Tea,-3.20",
      "2026-01-17,100236,Salary,1500.00",
    )
    const guess = guessProfile(source, "EUR")!
    expect(guess.amount).toEqual({ column: 3 })
    expect(guess.reference).toBe(1)
  })

  it("never takes the reference column as the amount, even with no amount header", () => {
    const source = rows(
      "Date,Ref,Description,Value",
      "2026-01-15,100234,Coffee,-4.50",
      "2026-01-16,100235,Tea,-3.20",
    )
    expect(guessProfile(source, "EUR")!.amount).toEqual({ column: 3 })
  })

  it("prefers the column named amount over a numeric column left of it", () => {
    const source = rows(
      "Date,Cheque No,Description,Amount",
      "2026-01-15,100234,Coffee,-4.50",
      "2026-01-16,100235,Tea,-3.20",
    )
    expect(guessProfile(source, "EUR")!.amount).toEqual({ column: 3 })
  })

  it("takes Betrag as the amount, never an Originalbetrag column left of it", () => {
    const source = rows(
      "Datum,Originalbetrag,Beschreibung,Betrag",
      "2026-01-15,-5.00,Kaffee,-4.50",
      "2026-01-16,-3.00,Tee,-3.20",
    )
    expect(guessProfile(source, "EUR")!.amount).toEqual({ column: 3 })
  })

  it("prefers a header with amount as a whole word over one that only contains it", () => {
    const source = rows(
      "Datum,Umsatzsteuer,Text,Umsatz",
      "2026-01-15,-0.50,Kaffee,-4.50",
      "2026-01-16,-0.30,Tee,-3.20",
    )
    expect(guessProfile(source, "EUR")!.amount).toEqual({ column: 3 })
  })

  it("never counts an amount word inside a longer word as whole", () => {
    const source = rows(
      "Datum,Buchungsbetrag,Text,Betrag",
      "2026-01-15,-5.00,Kaffee,-4.50",
      "2026-01-16,-3.00,Tee,-3.20",
    )
    expect(guessProfile(source, "EUR")!.amount).toEqual({ column: 3 })
  })

  it("never takes a column that names an original amount as the amount by its name", () => {
    const source = rows(
      "Date,Description,Value,Original Amount",
      "2026-01-15,Coffee,-4.50,-5.00",
      "2026-01-16,Tea,-3.20,-3.00",
    )
    expect(guessProfile(source, "EUR")!.amount).toEqual({ column: 2 })
  })

  it("takes Amount, never a Foreign Amount column left of it", () => {
    const source = rows(
      "Date,Foreign Amount,Description,Amount",
      "2026-01-15,-5.00,Coffee,-4.50",
      "2026-01-16,-3.00,Tea,-3.20",
    )
    expect(guessProfile(source, "EUR")!.amount).toEqual({ column: 3 })
  })

  it("picks Currency over an Original Currency column left of it", () => {
    const source = rows(
      "Date,Description,Amount,Original Amount,Original Currency,Currency",
      "2026-01-15,Hotel,-110.00,-100.00,EUR,USD",
      "2026-01-16,Cafe,-5.50,-5.00,EUR,USD",
    )
    const guess = guessProfile(source, "GBP")!
    expect(guess.currency).toEqual({ column: 5 })
    expect(guess.originalAmount).toBe(3)
    expect(guess.originalCurrency).toBe(4)
    const statement = parseWithProfile(source, guess)
    expect(statement.rowErrors).toEqual([])
    expect(statement.rows[0].currency).toBe("USD")
    expect(statement.rows[0].originalAmount).toBe(-10000)
    expect(statement.rows[0].originalCurrency).toBe("EUR")
  })

  it("uses the caller currency when only Original Currency is present", () => {
    const source = rows(
      "Date,Description,Amount,Original Amount,Original Currency",
      "2026-01-15,Hotel,-110.00,-100.00,EUR",
      "2026-01-16,Cafe,-5.50,-5.00,EUR",
    )
    const guess = guessProfile(source, "USD")!
    expect(guess.currency).toEqual({ code: "USD" })
    expect(guess.originalAmount).toBe(3)
    expect(guess.originalCurrency).toBe(4)
    const statement = parseWithProfile(source, guess)
    expect(statement.rowErrors).toEqual([])
    expect(statement.rows[0].currency).toBe("USD")
    expect(statement.rows[0].originalAmount).toBe(-10000)
    expect(statement.rows[0].originalCurrency).toBe("EUR")
  })

  it("skips Foreign Currency and Fremdwährung for account currency", () => {
    for (const name of ["Foreign Currency", "Fremdwährung"]) {
      const withCurrency = rows(
        `Date,Description,Amount,${name},Currency`,
        "2026-01-15,Hotel,-110.00,EUR,USD",
        "2026-01-16,Cafe,-5.50,EUR,USD",
      )
      expect(guessProfile(withCurrency, "GBP")!.currency).toEqual({ column: 4 })

      const withoutCurrency = rows(
        `Date,Description,Amount,${name}`,
        "2026-01-15,Hotel,-110.00,EUR",
        "2026-01-16,Cafe,-5.50,EUR",
      )
      expect(guessProfile(withoutCurrency, "USD")!.currency).toEqual({ code: "USD" })
    }
  })

  it("sets originalAmount and originalCurrency when rows only partially fill them", async () => {
    const source = await text("preamble.csv")
    const guess = guessProfile(source, "USD")!
    expect(guess.currency).toEqual({ code: "USD" })
    expect(guess.originalAmount).toBe(4)
    expect(guess.originalCurrency).toBe(5)
    const statement = parseWithProfile(source, guess)
    expect(statement.rowErrors).toEqual([])
    expect(statement.rows[1].currency).toBe("USD")
    expect(statement.rows[1].originalAmount).toBe(-10000)
    expect(statement.rows[1].originalCurrency).toBe("EUR")
  })

  it("omits original fields when only one is present or a row lacks originalCurrency", () => {
    const onlyCurrency = rows(
      "Date,Description,Amount,Original Currency",
      "2026-01-15,Hotel,-110.00,EUR",
      "2026-01-16,Cafe,-5.50,EUR",
    )
    const guessCurrency = guessProfile(onlyCurrency, "USD")!
    expect(guessCurrency.originalAmount).toBeUndefined()
    expect(guessCurrency.originalCurrency).toBeUndefined()

    const onlyAmount = rows(
      "Date,Description,Amount,Original Amount",
      "2026-01-15,Hotel,-110.00,-100.00",
      "2026-01-16,Cafe,-5.50,-5.00",
    )
    const guessAmount = guessProfile(onlyAmount, "USD")!
    expect(guessAmount.originalAmount).toBeUndefined()
    expect(guessAmount.originalCurrency).toBeUndefined()

    const missingOriginalCurrency = rows(
      "Date,Description,Amount,Original Amount,Original Currency",
      "2026-01-15,Hotel,-110.00,-100.00,EUR",
      "2026-01-16,Cafe,-5.50,-5.00,",
    )
    const guessMissing = guessProfile(missingOriginalCurrency, "USD")!
    expect(guessMissing.originalAmount).toBeUndefined()
    expect(guessMissing.originalCurrency).toBeUndefined()
  })

  it("ignores foreign non-amount columns such as exchange rate for originalAmount", () => {
    const withRateAndAmount = rows(
      "Date,Description,Amount,Foreign Exchange Rate,Original Amount,Original Currency",
      "2026-01-15,Hotel,-110.00,1.10,-100.00,EUR",
      "2026-01-16,Cafe,-5.50,1.10,-5.00,EUR",
    )
    const guess = guessProfile(withRateAndAmount, "USD")!
    expect(guess.originalAmount).toBe(4)
    expect(guess.originalCurrency).toBe(5)

    const withRateOnly = rows(
      "Date,Description,Amount,Foreign Exchange Rate,Original Currency",
      "2026-01-15,Hotel,-110.00,1.10,EUR",
      "2026-01-16,Cafe,-5.50,1.10,EUR",
    )
    const guessNoOrig = guessProfile(withRateOnly, "USD")!
    expect(guessNoOrig.originalAmount).toBeUndefined()
    expect(guessNoOrig.originalCurrency).toBeUndefined()
  })

  it("takes a Refund column as the amount, never as the reference", () => {
    const source = rows(
      "Date,Description,Refund",
      "2026-01-15,Coffee,4.50",
      "2026-01-16,Tea,3.20",
    )
    const guess = guessProfile(source, "EUR")!
    expect(guess.reference).toBeUndefined()
    expect(guess.amount).toEqual({ column: 2 })
  })

  it("names Ref., Ref No, RefNo, Refnr and Referenz columns the reference", () => {
    for (const name of ["Ref.", "Ref No", "RefNo", "Refnr", "Referenz"]) {
      const source = rows(
        `Date,${name},Description,Amount`,
        "2026-01-15,A-1,Coffee,-4.50",
        "2026-01-16,A-2,Tea,-3.20",
      )
      expect(guessProfile(source, "EUR")!.reference).toBe(1)
    }
  })

  it("takes the first numeric column when no column is named amount", () => {
    const source = rows(
      "Date,Description,Value,Fee",
      "2026-01-15,Coffee,-4.50,0.10",
      "2026-01-16,Tea,-3.20,0.10",
    )
    expect(guessProfile(source, "EUR")!.amount).toEqual({ column: 2 })
  })

  it("keeps a debit and credit pair over a column named amount", () => {
    const source = rows(
      "Date,Debit,Credit,Amount",
      "2026-01-15,4.50,,-4.50",
      "2026-01-16,,1500.00,1500.00",
    )
    expect(guessProfile(source, "EUR")!.amount).toEqual({ debit: 1, credit: 2 })
  })

  it("returns null for text with no date column", () => {
    expect(guessProfile("Name,Age\nAnna,30\nBen,41\n", "EUR")).toBeNull()
  })
})

describe("guessProfileAndDates", () => {
  const file = (...dates: string[]) =>
    ["Date,Description,Amount", ...dates.map((date) => `${date},Shop,-4.50`), ""].join("\n")

  it("lists both orders when every day is 12 or lower, the profile keeping the first", () => {
    const guess = guessProfileAndDates(file("03/05/2026", "03/07/2026", "03/11/2026"), "USD")
    expect(guess?.profile.date.pattern).toBe("DD/MM/YYYY")
    expect(guess?.datePatterns).toEqual(["DD/MM/YYYY", "MM/DD/YYYY"])
  })

  it("lists none when one date has a day above 12", () => {
    const guess = guessProfileAndDates(
      file("03/05/2026", "25/03/2026", "03/11/2026"),
      "USD",
    )
    expect(guess?.profile.date.pattern).toBe("DD/MM/YYYY")
    expect(guess?.datePatterns).toBeUndefined()
  })

  it("lists none when every fitting pattern reads the same dates", () => {
    const guess = guessProfileAndDates(file("05/05/2026", "05/05/2026"), "USD")
    expect(guess?.datePatterns).toBeUndefined()
  })

  it("lists none for ISO dates", () => {
    const guess = guessProfileAndDates(file("2026-03-05", "2026-03-07"), "USD")
    expect(guess?.profile.date.pattern).toBe("YYYY-MM-DD")
    expect(guess?.datePatterns).toBeUndefined()
  })

  it("is null where guessProfile is null", () => {
    expect(guessProfileAndDates("Name,Age\nAnna,30\n", "USD")).toBeNull()
  })

  it("leaves guessProfile returning the profile alone for an ambiguous file", () => {
    const source = file("03/05/2026", "03/07/2026", "03/11/2026")
    const guess = guessProfile(source, "USD")
    expect(guess).not.toBeNull()
    expect(Object.keys(guess!)).not.toContain("datePatterns")
    expect(guess).toEqual({ ...guessProfileAndDates(source, "USD")!.profile, id: guess!.id })
  })

  it("sets unsignedAmounts true when a single-column file has no negative amounts", () => {
    const source = [
      "Date,Description,Amount",
      "2026-01-15,Coffee,4.50",
      "2026-01-16,Lunch,12.00",
      "",
    ].join("\n")
    expect(guessProfileAndDates(source, "USD")?.unsignedAmounts).toBe(true)
  })

  it("omits unsignedAmounts when a single-column file has a negative amount", () => {
    for (const negative of ["-4.50", "(4.50)", "4.50-"]) {
      const source = [
        "Date,Description,Amount",
        `2026-01-15,Coffee,${negative}`,
        "2026-01-16,Lunch,12.00",
        "",
      ].join("\n")
      expect(guessProfileAndDates(source, "USD")?.unsignedAmounts).toBeUndefined()
    }
  })

  it("omits unsignedAmounts for a debit and credit pair", () => {
    const source = [
      "Date,Debit,Credit",
      "2026-01-15,4.50,",
      "2026-01-16,,12.00",
      "",
    ].join("\n")
    expect(guessProfileAndDates(source, "USD")?.unsignedAmounts).toBeUndefined()
  })

  it("returns both datePatterns and unsignedAmounts when both apply", () => {
    const source = [
      "Date,Description,Amount",
      "03/05/2026,Coffee,4.50",
      "03/07/2026,Lunch,12.00",
      "",
    ].join("\n")
    const guess = guessProfileAndDates(source, "USD")
    expect(guess?.datePatterns).toEqual(["DD/MM/YYYY", "MM/DD/YYYY"])
    expect(guess?.unsignedAmounts).toBe(true)
  })

  it("reads dot-grouped whole thousands as grouped integers for zero-decimal VND", () => {
    const source = [
      "Date,Description,Amount,Balance",
      "2026-01-15,Coffee,-50.000,100.000",
      "2026-01-16,Tea,-20.000,80.000",
      "",
    ].join("\n")
    const guess = guessProfileAndDates(source, "VND")
    expect(guess?.profile.numberFormat).toEqual({ decimal: ",", group: "." })
    const statement = parseWithProfile(source, guess!.profile)
    expect(statement.rows.map((row) => row.amount)).toEqual([-50000, -20000])
    expect(verifyStatement(statement)).toEqual({ status: "verified" })
  })

  it("uses a uniform VND Currency column over a 3-decimal currency argument", () => {
    const source = [
      "Date,Description,Amount,Currency,Balance",
      "2026-01-15,Coffee,-50.000,VND,100.000",
      "2026-01-16,Tea,-20.000,VND,80.000",
      "",
    ].join("\n")
    const guess = guessProfileAndDates(source, "KWD")
    expect(guess?.profile.numberFormat).toEqual({ decimal: ",", group: "." })
    const statement = parseWithProfile(source, guess!.profile)
    expect(statement.rows[0].amount).toBe(-50000)
  })

  it("uses a uniform KWD Currency column over a 0-decimal currency argument", () => {
    const source = [
      "Date,Description,Amount,Currency,Balance",
      "2026-01-15,Coffee,-50.000,KWD,100.000",
      "2026-01-16,Tea,-20.000,KWD,80.000",
      "",
    ].join("\n")
    const guess = guessProfileAndDates(source, "VND")
    expect(guess?.profile.numberFormat).toEqual({ decimal: ".", group: "" })
  })

  it("falls back to the currency argument when the Currency column is mixed", () => {
    const source = [
      "Date,Description,Amount,Currency,Balance",
      "2026-01-15,Coffee,-50.000,VND,100.000",
      "2026-01-16,Tea,-20.000,USD,80.000",
      "",
    ].join("\n")
    expect(guessProfileAndDates(source, "KWD")?.profile.numberFormat).toEqual({
      decimal: ".",
      group: "",
    })
    expect(guessProfileAndDates(source, "VND")?.profile.numberFormat).toEqual({
      decimal: ",",
      group: ".",
    })
  })

  it("keeps dot-decimal format for a 3-decimal currency with no currency column", () => {
    const source = [
      "Date,Description,Amount,Balance",
      "2026-01-15,Coffee,-50.000,100.000",
      "2026-01-16,Tea,-20.000,80.000",
      "",
    ].join("\n")
    expect(guessProfileAndDates(source, "KWD")?.profile.numberFormat).toEqual({
      decimal: ".",
      group: "",
    })
  })

  it("reads dot-grouped whole thousands in a VND debit and credit pair", () => {
    const source = [
      "Date,Debit,Credit,Balance",
      "2026-01-15,50.000,,100.000",
      "2026-01-16,,100.000,200.000",
      "",
    ].join("\n")
    expect(guessProfileAndDates(source, "VND")?.profile.numberFormat).toEqual({
      decimal: ",",
      group: ".",
    })
  })
})
