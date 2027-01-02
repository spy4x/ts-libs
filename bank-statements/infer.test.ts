import { expect } from "@std/expect"
import { describe, it } from "@std/testing/bdd"
import { builtInProfiles, guessProfile, type StatementProfile } from "./mod.ts"
import {
  inferProfile,
  maskSample,
  profilePrompt,
  type ProfileProposalRequest,
  type ProposeProfile,
} from "./infer.ts"
import type { PdfLine, PdfPage } from "./pdf-read.ts"

const FIXTURES = new URL("./fixtures/", import.meta.url)
const bytes = (name: string) => Deno.readFile(new URL(name, FIXTURES))
const encode = (text: string) => new TextEncoder().encode(text)

/** A fake model that records every request and answers with `reply`. */
function recordingPort(
  reply: unknown = null,
): { propose: ProposeProfile; calls: ProfileProposalRequest[] } {
  const calls: ProfileProposalRequest[] = []
  return {
    calls,
    propose: (request) => {
      calls.push(request)
      return Promise.resolve(reply)
    },
  }
}

/** The masked lines a prompt carries, and the file line of the first one. */
function sampleOf(prompt: string): { lines: string[]; firstLine: number } {
  const block = /<sample>\n([\s\S]*?)\n<\/sample>/.exec(prompt)
  if (!block) throw new Error("the prompt has no sample block")
  const firstLine = Number(/Its first line is line (\d+) of the file/.exec(prompt)?.[1] ?? 1)
  return { lines: block[1].split("\n"), firstLine }
}

const codePoints = (text: string) => [...text].length

describe("maskSample", () => {
  it("keeps the header row's letters, masks its digits, and masks every other line", () => {
    expect(maskSample(["Datum;Empfänger;Betrag2", "05.01.2026;Anna Kowalska;-45,10"], {
      headerRow: 0,
    })).toEqual(["Datum;Empfänger;Betrag9", "99.99.9999;Xxxx Xxxxxxxx;-99,99"])
  })

  it("keeps the header row's letters only when no cell reads as a date or an amount", () => {
    expect(maskSample(["Date,Payee,Amount", "2026-01-05,Coffee,-3.50"], { headerRow: 0 }))
      .toEqual(["Date,Payee,Amount", "9999-99-99,Xxxxxx,-9.99"])
    expect(maskSample(["2026-01-05,Saldo,-3.50"], { headerRow: 0 }))
      .toEqual(["9999-99-99,Xxxxx,-9.99"])
    expect(maskSample(["Иванов С. В.,Saldo"], { headerRow: 0 })).toEqual(["Xxxxxx X. X.,Saldo"])
    expect(maskSample(["Anna Kowalska,1 200,00"], { headerRow: 0 }))
      .toEqual(["Xxxx Xxxxxxxx,9 999,99"])
  })

  it("masks Unicode letters by case and Unicode digits as 9, keeping each line's length", () => {
    const lines = ["Иван Петров ΣΩ ǅ 张伟 é ٣٤ ½ 🍕 𝐀𝐛 EUR 1.234,56€"]
    const [masked] = maskSample(lines)
    expect(masked).toBe("Xxxx Xxxxxx XX X xx x 99 9 x Xx XXX 9.999,99€")
    expect(codePoints(masked)).toBe(codePoints(lines[0]))
  })

  it("keeps only the header row's whole column-name words, masking a name that contains one", () => {
    expect(maskSample(["Datum der Buchung;Anna Kowalska;Betrag;Inessa Dateman"], { headerRow: 0 }))
      .toEqual(["Datum der Buchung;Xxxx Xxxxxxxx;Betrag;Xxxxxx Xxxxxxx"])
  })

  it("keeps the letters of a real German and a real Russian header row", () => {
    const german = "Buchungstag;Valutadatum;Auftraggeber/Empfänger;Buchungstext;Verwendungszweck;" +
      "Betrag;Währung;Kontostand"
    const russian = "Дата операции;Описание;Сумма;Валюта;Остаток"
    expect(maskSample([german], { headerRow: 0 })).toEqual([german])
    expect(maskSample([russian], { headerRow: 0 })).toEqual([russian])
  })

  it("masks invisible tag characters, format characters, lone surrogates and line separators", () => {
    const tags = [..."Anna 42"].map((char) => String.fromCodePoint(0xE0000 + char.codePointAt(0)!))
      .join("")
    const line = `Saldo${tags};\u00AD\u200D\uFEFF;\uD800;\u2028\u2029`
    for (const headerRow of [0, undefined]) {
      const [masked] = maskSample([line], { headerRow })
      expect(masked).toBe(`${headerRow === 0 ? "Saldo" : "Xxxxx"}xxxxxxx;xxx;x;xx`)
      expect(codePoints(masked)).toBe(codePoints(line))
    }
  })

  it("masks private-use and unassigned code points", () => {
    expect(maskSample(["\uE000\u{F0000};\u0378\u{10FFFF}"])).toEqual(["xx;xx"])
  })

  it("returns at most maxRows lines, 20 by default", () => {
    const lines = Array.from({ length: 30 }, (_, index) => `line ${index}`)
    expect(maskSample(lines)).toHaveLength(20)
    expect(maskSample(lines, { maxRows: 3 })).toEqual(["xxxx 9", "xxxx 9", "xxxx 9"])
    expect(() => maskSample(lines, { maxRows: 0 })).toThrow(RangeError)
  })
})

describe("profilePrompt", () => {
  it("contains the word json, an example reply, the sample and its first line", () => {
    const prompt = profilePrompt(["Date,Amount", "9999-99-99,-9.99"], { firstLine: 3 })
    expect(prompt).toContain("json")
    expect(prompt).toContain(`{"delimiter": ";", "headerLine": 1`)
    expect(prompt).toContain("<sample>\nDate,Amount\n9999-99-99,-9.99\n</sample>")
    expect(prompt).toContain("Its first line is line 3 of the file")
  })
})

/** A deterministic random source, so a failing case reproduces. */
function random(seed: number): () => number {
  return () => {
    seed = (seed + 0x6D2B79F5) | 0
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const LATIN = "abcdefghijklmnopqrstuvwxyzäöüß"
const CYRILLIC = "абвгдежзиклмнопрстуфхцчшщэюя"
const HEADERS = [
  ["Datum", "Date", "Дата"],
  ["Empfänger", "Counterparty", "Контрагент"],
  ["Text", "Details", "Описание"],
  ["Konto", "Account", "Счёт"],
  ["Umsatz", "Value", "Сумма", "Betrag2", "Betrag 2"],
]

/**
 * A synthetic CSV statement with names, IBANs, card numbers and amounts in Latin and Cyrillic, no
 * balance column, and sometimes preamble lines; with every value that must not leave the host.
 */
function generatedStatement(
  next: () => number,
): { text: string; header: string; secrets: string[] } {
  const pick = <T>(items: readonly T[]): T => items[Math.floor(next() * items.length)]
  const digits = (count: number) =>
    Array.from({ length: count }, () => pick([..."0123456789"])).join("")
  const word = () => {
    const alphabet = pick([LATIN, CYRILLIC])
    const letters = Array.from({ length: 5 + Math.floor(next() * 4) }, () => pick([...alphabet]))
    return letters[0].toUpperCase() + letters.slice(1).join("")
  }
  const delimiter = pick([",", ";", "\t", "|"])
  const decimal = delimiter === "," ? "." : pick([".", ","])
  const secrets: string[] = []
  const field = (value: string) => value.includes(delimiter) ? `"${value}"` : value
  const header = HEADERS.map(pick).join(delimiter)
  const lines: string[] = []
  for (let index = Math.floor(next() * 3); index > 0; index--) {
    const holder = `${word()} ${word()}`
    secrets.push(holder)
    lines.push(`Inhaber${delimiter}${holder}`)
  }
  lines.push(header)
  for (let row = 0; row < 3 + Math.floor(next() * 25); row++) {
    const date = `${pick(["0", "1", "2"])}${1 + Math.floor(next() * 8)}.${pick(["01", "11"])}.2026`
    const payee = `${word()} ${word()}`
    const card = [digits(4), digits(4), digits(4), digits(4)].join(" ")
    const iban = `DE${digits(20)}`
    const amount = `${pick(["-", ""])}${1 + Math.floor(next() * 9000)}${decimal}${digits(2)}`
    secrets.push(payee, card, iban, amount)
    lines.push(
      [date, payee, `Karte ${card} ${word()}`, iban, amount].map(field).join(delimiter),
    )
  }
  return { text: lines.join(pick(["\n", "\r\n"])) + "\n", header, secrets }
}

describe("inferProfile, what the model sees", () => {
  it("never receives a digit from the file or a letter from outside the header row", async () => {
    const next = random(822)
    let headersKept = 0
    for (let run = 0; run < 150; run++) {
      const { text, header, secrets } = generatedStatement(next)
      const port = recordingPort()
      await inferProfile(encode(text), { currency: "EUR", propose: port.propose })
      expect(port.calls).toHaveLength(1)
      const { prompt } = port.calls[0]
      for (const secret of secrets) expect(prompt).not.toContain(secret)
      const fileLines = text.split(/\r?\n/)
      const { lines, firstLine } = sampleOf(prompt)
      expect(lines.length).toBeLessThanOrEqual(20)
      lines.forEach((masked, index) => {
        const original = fileLines[firstLine - 1 + index]
        expect(codePoints(masked)).toBe(codePoints(original))
        expect(masked).not.toMatch(/[\p{N}--9]/v)
        if (original !== header) expect(masked).not.toMatch(/[\p{L}--[xX]]/v)
        else if (masked === original) headersKept++
      })
    }
    // The header rule is exercised: most generated headers have no digit and keep their letters.
    expect(headersKept).toBeGreaterThan(50)
  })

  it("masks a file without a header row whole", async () => {
    const port = recordingPort()
    const text = "05.01.2026;Anna Kowalska;-45,10\n06.01.2026;Иван Петров;12,00\n"
    await inferProfile(encode(text), { currency: "EUR", propose: port.propose })
    expect(sampleOf(port.calls[0].prompt).lines).toEqual([
      "99.99.9999;Xxxx Xxxxxxxx;-99,99",
      "99.99.9999;Xxxx Xxxxxx;99,99",
    ])
  })
})

describe("inferProfile, a wrong header guess", () => {
  const rows = "05.01.2026;Coffee;-3,50\n06.01.2026;Rent;-450,00\n"
  const files = {
    "a name line in a file without a header": `Anna Kowalska;Main account;Berlin\n${rows}`,
    "a quoted name with the delimiter in it": `Holder;"Kowalska; Anna";X\n${rows}`,
    "a name line between the header and the first row":
      `Datum;Text;Betrag\nVorgemerkt;Anna Kowalska;offen\n${rows}`,
  }
  for (const [name, text] of Object.entries(files)) {
    it(`never sends the model a name from ${name}`, async () => {
      const port = recordingPort()
      await inferProfile(encode(text), { currency: "EUR", propose: port.propose })
      expect(port.calls).toHaveLength(1)
      expect(port.calls[0].prompt).not.toMatch(/anna|kowalska/i)
    })
  }

  it("masks a line above the first row with another cell count, even its column names", async () => {
    const port = recordingPort()
    await inferProfile(encode(`Datum;Betrag\n${rows}`), { currency: "EUR", propose: port.propose })
    expect(sampleOf(port.calls[0].prompt).lines[0]).toBe("Xxxxx;Xxxxxx")
  })
})

/** A file no built-in profile reads and whose balance column `guessProfile` cannot name. */
const UNKNOWN = [
  "Kontoauszug;Anna Kowalska",
  "Datum;Gegenseite;Umsatz;Kontostand",
  "13.01.2026;Arbeitgeber GmbH;2.000,00;2.150,00",
  "14.01.2026;Bäckerei;-4,80;2.145,20",
  "15.01.2026;Stadtwerke;-45,10;2.100,10",
  "",
].join("\n")

const PROPOSAL = {
  delimiter: ";",
  headerLine: 2,
  date: { column: 0 },
  payee: 1,
  amount: { column: 2 },
  balance: 3,
}

describe("inferProfile, the model's proposal", () => {
  for (const limit of ["maxBytes", "maxRows"] as const) {
    it(`checks ${limit} before asking about CSV with a quoted newline`, async () => {
      const input = encode('Name;Memo\nJane;"Back\nstube"\nJohn;Tea')
      const port = recordingPort()
      const options = { propose: port.propose, currency: "EUR", maxBytes: input.length, maxRows: 2 }
      await expect(inferProfile(input, { ...options, [limit]: options[limit] - 1 }))
        .rejects.toMatchObject({ code: "too-large" })
      expect(port.calls).toHaveLength(0)
      const result = await inferProfile(input, options)
      expect(result).toMatchObject({ ok: false, error: { code: "invalid-reply" } })
      expect(port.calls).toHaveLength(1)
    })
  }

  it("accepts a proposal that reads every row and verifies, with formats read locally", async () => {
    const port = recordingPort({ ...PROPOSAL, extra: "ignored" })
    const result = await inferProfile(encode(UNKNOWN), { currency: "EUR", propose: port.propose })
    expect(port.calls).toHaveLength(1)
    if (!result.ok) throw new Error(`refused: ${JSON.stringify(result.error)}`)
    expect(result.value.source).toBe("model")
    if (result.value.source === "standard") throw new Error("no profile")
    const { profile, statement } = result.value
    expect(profile.date).toEqual({ column: 0, pattern: "DD.MM.YYYY" })
    expect(profile.numberFormat).toEqual({ decimal: ",", group: "." })
    expect(profile.currency).toEqual({ code: "EUR" })
    expect(profile.fingerprint.headers).toEqual(["datum", "gegenseite", "umsatz", "kontostand"])
    expect(statement.rows.map((row) => row.amount)).toEqual([200000, -480, -4510])
  })

  it("refuses a proposal whose balances do not add up, naming the failing lines", async () => {
    const port = recordingPort(PROPOSAL)
    const broken = UNKNOWN.replace("2.145,20", "2.145,00")
    const result = await inferProfile(encode(broken), { currency: "EUR", propose: port.propose })
    expect(port.calls).toHaveLength(1)
    if (result.ok || result.error.code !== "failed") {
      throw new Error(`expected failed, got ${JSON.stringify(result)}`)
    }
    expect(result.error.failures.map((failure) => failure.line)).toEqual([4, 5])
  })

  it("refuses a proposal that leaves rows unread as parse-errors", async () => {
    const port = recordingPort(PROPOSAL)
    const broken = UNKNOWN.replace("-4,80", "n/a")
    const result = await inferProfile(encode(broken), { currency: "EUR", propose: port.propose })
    if (result.ok || result.error.code !== "parse-errors") {
      throw new Error(`expected parse-errors, got ${JSON.stringify(result)}`)
    }
    expect(result.error.rowErrors.map((error) => error.line)).toEqual([4])
  })

  it("refuses a proposal for a file without balances as unverifiable", async () => {
    const { balance: _, ...withoutBalance } = PROPOSAL
    const port = recordingPort(withoutBalance)
    const text = UNKNOWN.replace(/^(.*;.*;.*);[^;\n]*$/gm, "$1")
    const result = await inferProfile(encode(text), { currency: "EUR", propose: port.propose })
    expect(port.calls).toHaveLength(1)
    expect(result.ok ? "verified" : result.error.code).toBe("unverifiable")
  })

  it("refuses no reply, and a reply that fails the schema, as invalid-reply", async () => {
    for (const reply of [null, { delimiter: ";" }, { ...PROPOSAL, date: { column: -1 } }]) {
      const port = recordingPort(reply)
      const result = await inferProfile(encode(UNKNOWN), { currency: "EUR", propose: port.propose })
      expect(port.calls).toHaveLength(1)
      expect(result.ok ? "verified" : result.error.code).toBe("invalid-reply")
    }
  })

  it("ignores a currency code the model proposes and applies the account's", async () => {
    const port = recordingPort({ ...PROPOSAL, currency: { code: "XXX" } })
    const result = await inferProfile(encode(UNKNOWN), { currency: "EUR", propose: port.propose })
    if (!result.ok || result.value.source !== "model") {
      throw new Error(`expected a model profile, got ${JSON.stringify(result)}`)
    }
    expect(result.value.profile.currency).toEqual({ code: "EUR" })
  })

  it("refuses a proposal whose date column holds no dates as invalid-reply", async () => {
    const port = recordingPort({ ...PROPOSAL, date: { column: 1 } })
    const result = await inferProfile(encode(UNKNOWN), { currency: "EUR", propose: port.propose })
    expect(result.ok ? "verified" : result.error.code).toBe("invalid-reply")
  })
})

describe("inferProfile, when the model is asked", () => {
  it("never asks the model when a known profile verifies", async () => {
    const port = recordingPort(PROPOSAL)
    const result = await inferProfile(await bytes("signed.csv"), {
      currency: "EUR",
      propose: port.propose,
    })
    expect(port.calls).toHaveLength(0)
    expect(result.ok && result.value.source).toBe("known")
  })

  it("never asks the model when a guessed profile verifies", async () => {
    const port = recordingPort(PROPOSAL)
    const text = UNKNOWN.replace("Kontostand", "Saldo")
    const result = await inferProfile(encode(text), {
      currency: "EUR",
      propose: port.propose,
      profiles: [],
    })
    expect(port.calls).toHaveLength(0)
    expect(result.ok && result.value.source).toBe("guessed")
  })

  it("never asks the model for a standard format", async () => {
    const port = recordingPort(PROPOSAL)
    const result = await inferProfile(await bytes("ofx1.ofx"), {
      currency: "EUR",
      propose: port.propose,
    })
    expect(port.calls).toHaveLength(0)
    expect(result.ok && result.value.source).toBe("standard")
  })
})

/** A PDF line from words at the given x, each 40 points wide. */
function pdfLine(line: number, words: [number, string][]): PdfLine {
  return {
    line,
    page: 1,
    y: 800 - line * 12,
    words: words.map(([x, text]) => ({ text, x, width: 40 })),
    text: words.map(([, text]) => text).join(" "),
  }
}

const PDF: PdfPage[] = [{
  page: 1,
  lines: [
    pdfLine(1, [[50, "Anna"], [80, "Kowalska"]]),
    pdfLine(2, [[50, "Datum"], [120, "Text"], [300, "Betrag"], [400, "Saldo"]]),
    pdfLine(3, [[50, "13.01.2026"], [120, "Arbeitgeber"], [300, "2.000,00"], [400, "2.150,00"]]),
    pdfLine(4, [[50, "14.01.2026"], [120, "Иван"], [160, "Петров"], [300, "-4,80"], [
      400,
      "2.145,20",
    ]]),
  ],
}]

const PDF_PROPOSAL = {
  pdf: {
    pattern: [{ type: "date" }, { type: "text" }, { type: "amount" }, { type: "amount" }],
  },
  date: { column: 0 },
  description: 1,
  amount: { column: 2 },
  balance: 3,
}

describe("inferProfile, PDF statements", () => {
  it("checks the first PDF read budget before asking and allows empty or exact input", async () => {
    const port = recordingPort()
    const options = { currency: "EUR", propose: port.propose }
    const lines = Array(250).fill(pdfLine(1, [[50, "a".repeat(4000)]]))
    await expect(inferProfile([{ page: 1, lines: [...lines, pdfLine(251, [[50, "a"]])] }], options))
      .rejects.toMatchObject({ code: "too-large" })
    expect(port.calls).toHaveLength(0)
    for (const pages of [[], [{ page: 1, lines }]]) {
      const result = await inferProfile(pages, options)
      expect(result).toMatchObject({ ok: false, error: { code: "invalid-reply" } })
    }
    expect(port.calls).toHaveLength(2)
  })

  it("checks the PDF line limit before searching for a header or asking", async () => {
    const port = recordingPort()
    const lines = [pdfLine(1, [[50, "a".repeat(4097)]])]
    await expect(inferProfile([{ page: 1, lines }], { currency: "EUR", propose: port.propose }))
      .rejects.toMatchObject({ code: "too-large" })
    expect(port.calls).toHaveLength(0)
  })

  it("caps the masked PDF sample at whole lines including positions and separators", async () => {
    const port = recordingPort()
    const lines = Array(20).fill(pdfLine(1, [[50, "a".repeat(4096)]]))
    await inferProfile([{ page: 1, lines }], { currency: "EUR", propose: port.propose })
    const sample = sampleOf(port.calls[0].prompt).lines
    expect(sample).toHaveLength(15)
    expect(sample.join("\n").length).toBeLessThanOrEqual(65_536)
  })

  for (const source of ["known", "model"]) {
    it(`shares the PDF work limit across ${source} trials`, async () => {
      const port = recordingPort(PDF_PROPOSAL)
      const lines = [PDF[0].lines[2], ...Array(125).fill(pdfLine(4, [[50, "a".repeat(4096)]]))]
      const profile = { ...builtInProfiles[0], pdf: PDF_PROPOSAL.pdf as StatementProfile["pdf"] }
      await expect(inferProfile([{ page: 1, lines }], {
        currency: "EUR",
        propose: port.propose,
        profiles: source === "known" ? [profile, profile] : [],
      })).rejects.toMatchObject({ code: "too-large" })
      expect(port.calls).toHaveLength(source === "known" ? 0 : 1)
    })
  }

  it("sends masked words with their positions and accepts a pdf layout that verifies", async () => {
    const port = recordingPort(PDF_PROPOSAL)
    const result = await inferProfile(PDF, { currency: "EUR", propose: port.propose })
    expect(port.calls).toHaveLength(1)
    expect(sampleOf(port.calls[0].prompt).lines).toEqual([
      `[[50,90,"Xxxx"],[80,120,"Xxxxxxxx"]]`,
      `[[50,90,"Xxxxx"],[120,160,"Xxxx"],[300,340,"Xxxxxx"],[400,440,"Xxxxx"]]`,
      `[[50,90,"99.99.9999"],[120,160,"Xxxxxxxxxxx"],[300,340,"9.999,99"],[400,440,"9.999,99"]]`,
      `[[50,90,"99.99.9999"],[120,160,"Xxxx"],[160,200,"Xxxxxx"],[300,340,"-9,99"],[400,440,"9.999,99"]]`,
    ])
    if (!result.ok || result.value.source !== "model") {
      throw new Error(`expected a model profile, got ${JSON.stringify(result)}`)
    }
    expect(result.value.profile.pdf).toEqual(PDF_PROPOSAL.pdf)
    expect(result.value.profile.numberFormat).toEqual({ decimal: ",", group: "." })
    expect(result.value.statement.rows.map((row) => row.amount)).toEqual([200000, -480])
  })

  it("masks a name line right above the first pdf row, with no header between", async () => {
    const port = recordingPort(PDF_PROPOSAL)
    const pages = [{ page: 1, lines: PDF[0].lines.filter((line) => line.line !== 2) }]
    await inferProfile(pages, { currency: "EUR", propose: port.propose })
    expect(port.calls).toHaveLength(1)
    expect(port.calls[0].prompt).not.toMatch(/Anna|Kowalska/)
    expect(sampleOf(port.calls[0].prompt).lines[0]).toBe(`[[50,90,"Xxxx"],[80,120,"Xxxxxxxx"]]`)
  })

  it("refuses a pdf pattern of literals only, which fills no column, as invalid-reply", async () => {
    const port = recordingPort({
      pdf: { pattern: [{ literal: "Saldo" }] },
      date: { column: 0 },
      amount: { column: 0 },
    })
    const result = await inferProfile(PDF, { currency: "EUR", propose: port.propose })
    expect(result.ok ? "verified" : result.error.code).toBe("invalid-reply")
  })

  it("never asks the model when a known pdf profile verifies", async () => {
    const port = recordingPort(PDF_PROPOSAL)
    const known: StatementProfile = {
      ...builtInProfiles[0],
      date: { column: 0, pattern: "DD.MM.YYYY" },
      amount: { column: 2 },
      numberFormat: { decimal: ",", group: "." },
      currency: { code: "EUR" },
      description: 1,
      balance: 3,
      pdf: PDF_PROPOSAL.pdf as StatementProfile["pdf"],
    }
    const result = await inferProfile(PDF, {
      currency: "EUR",
      propose: port.propose,
      profiles: [known],
    })
    expect(port.calls).toHaveLength(0)
    expect(result.ok && result.value.source).toBe("known")
  })
})

describe("infer.ts", () => {
  it("imports only web standards, @std, @spy4x, arktype and its own package, and no Deno API", async () => {
    const source = await Deno.readTextFile(new URL("./infer.ts", import.meta.url))
    const specifiers = [...source.matchAll(/^import\s(?:[^"]*?\sfrom\s)?"([^"]+)"/gm)].map((
      match,
    ) => match[1])
    expect(specifiers.length).toBeGreaterThan(0)
    for (const specifier of specifiers) {
      expect(specifier).toMatch(/^(\.\/(?!pdf\.ts)|@std\/|@spy4x\/|arktype$)/)
    }
    expect(source).not.toMatch(/\bDeno\.|unpdf|pdfjs/)
  })
})

describe("inferProfile, a date order the file does not settle", () => {
  const csv = (first: string) =>
    [
      "Date,Description,Amount,Balance",
      `${first},A,-1.00,99.00`,
      "01/05/2026,B,-2.00,97.00",
      "01/09/2026,C,-3.00,94.00",
      "01/12/2026,D,-4.00,90.00",
      "",
    ].join("\n")
  const infer = (text: string, options: Partial<Parameters<typeof inferProfile>[1]> = {}) =>
    inferProfile(encode(text), {
      currency: "USD",
      propose: () => Promise.resolve(null),
      profiles: [],
      ...options,
    })

  it("lists both orders of a guessed profile when every day is 12 or lower", async () => {
    const result = await infer(csv("01/02/2026"))
    if (!result.ok) throw new Error(`refused: ${JSON.stringify(result.error)}`)
    expect(result.value.source).toBe("guessed")
    expect(result.value.statement.datePatterns).toEqual(["DD/MM/YYYY", "MM/DD/YYYY"])
  })

  it("lists none for a guessed profile when one day is above 12", async () => {
    const result = await infer(csv("21/02/2026"))
    if (!result.ok) throw new Error(`refused: ${JSON.stringify(result.error)}`)
    expect(result.value.source).toBe("guessed")
    expect(result.value.statement.datePatterns).toBeUndefined()
  })

  it("lists none for a guessed profile when a day above 12 comes after line 60", async () => {
    const rows = Array.from({ length: 70 }, (_, index) => {
      const day = index < 65 ? 1 + (index % 12) : 13 + (index % 12)
      return `${String(day).padStart(2, "0")}/01/2026,A,-1.00,${(999 - index).toFixed(2)}`
    })
    const result = await infer(["Date,Description,Amount,Balance", ...rows, ""].join("\n"))
    if (!result.ok) throw new Error(`refused: ${JSON.stringify(result.error)}`)
    expect(result.value.source).toBe("guessed")
    expect(result.value.statement.datePatterns).toBeUndefined()
  })

  it("never second-guesses the date pattern of a known profile", async () => {
    const text = csv("01/02/2026")
    const known = guessProfile(text, "USD")!
    const result = await infer(text, { profiles: [known] })
    if (!result.ok) throw new Error(`refused: ${JSON.stringify(result.error)}`)
    expect(result.value.source).toBe("known")
    expect(result.value.statement.datePatterns).toBeUndefined()
  })

  const unknown = (first: string) =>
    UNKNOWN.replace("13.01.2026", first).replace("14.01.2026", "03/07/2026")
      .replace("15.01.2026", "03/11/2026")

  it("lists both orders of a proposed profile when every day is 12 or lower", async () => {
    const result = await infer(unknown("03/05/2026"), {
      currency: "EUR",
      propose: recordingPort(PROPOSAL).propose,
    })
    if (!result.ok) throw new Error(`refused: ${JSON.stringify(result.error)}`)
    expect(result.value.source).toBe("model")
    if (result.value.source === "standard") throw new Error("no profile")
    expect(result.value.profile.date.pattern).toBe("DD/MM/YYYY")
    expect(result.value.statement.datePatterns).toEqual(["DD/MM/YYYY", "MM/DD/YYYY"])
  })

  it("lists none for a proposed profile when the other order fails the balances", async () => {
    const text = [
      "Kontoauszug;Anna Kowalska",
      "Datum;Gegenseite;Umsatz;Kontostand",
      "01/02/2026;A;-1,00;99,00",
      "02/01/2026;B;-2,00;97,00",
      "",
    ].join("\n")
    const result = await infer(text, {
      currency: "EUR",
      propose: recordingPort(PROPOSAL).propose,
    })
    if (!result.ok) throw new Error(`refused: ${JSON.stringify(result.error)}`)
    expect(result.value.source).toBe("model")
    if (result.value.source === "standard") throw new Error("no profile")
    expect(result.value.profile.date.pattern).toBe("MM/DD/YYYY")
    expect(result.value.statement.datePatterns).toBeUndefined()
  })

  it("lists none for a proposed profile when both orders read the same dates", async () => {
    const result = await infer(
      unknown("03/03/2026").replace("03/07/2026", "03/03/2026").replace("03/11/2026", "03/03/2026"),
      { currency: "EUR", propose: recordingPort(PROPOSAL).propose },
    )
    if (!result.ok) throw new Error(`refused: ${JSON.stringify(result.error)}`)
    expect(result.value.source).toBe("model")
    expect(result.value.statement.datePatterns).toBeUndefined()
  })

  it("lists none for a proposed profile when one day is above 12", async () => {
    const result = await infer(unknown("25/03/2026"), {
      currency: "EUR",
      propose: recordingPort(PROPOSAL).propose,
    })
    if (!result.ok) throw new Error(`refused: ${JSON.stringify(result.error)}`)
    expect(result.value.source).toBe("model")
    expect(result.value.statement.datePatterns).toBeUndefined()
  })

  it("lists none for a pdf whose other order reads only the rows up to day 12", async () => {
    const days = ["01", "05", "10", "20", "25"]
    const pages: PdfPage[] = [{
      page: 1,
      lines: days.map((day, index) =>
        pdfLine(index + 1, [
          [50, `${day}/03/2026`],
          [120, "Shop"],
          [300, "-1,00"],
          [400, `${99 - index},00`],
        ])
      ),
    }]
    const result = await inferProfile(pages, {
      currency: "EUR",
      propose: recordingPort(PDF_PROPOSAL).propose,
    })
    if (!result.ok) throw new Error(`refused: ${JSON.stringify(result.error)}`)
    expect(result.value.source).toBe("model")
    expect(result.value.statement.rows).toHaveLength(5)
    expect(result.value.statement.datePatterns).toBeUndefined()
  })
})

describe("inferProfile, currency decimals", () => {
  const proposal = {
    delimiter: ";",
    headerLine: 2,
    date: { column: 0 },
    payee: 1,
    amount: { column: 2 },
    balance: 3,
  }
  const currencyProposal = {
    ...proposal,
    currency: { column: 3 },
    balance: 4,
  }

  it("reads dot-grouped whole thousands as grouped integers for VND proposals", async () => {
    const text = [
      "Statement;Holder",
      "Datum;Gegenseite;Umsatz;Endwert",
      "13.01.2026;Coffee;-50.000;100.000",
      "14.01.2026;Tea;-20.000;80.000",
      "",
    ].join("\n")
    const result = await inferProfile(encode(text), {
      currency: "VND",
      propose: recordingPort(proposal).propose,
    })
    if (!result.ok) throw new Error(`refused: ${JSON.stringify(result.error)}`)
    expect(result.value.source).toBe("model")
    if (result.value.source === "standard") throw new Error("no profile")
    expect(result.value.profile.numberFormat).toEqual({ decimal: ",", group: "." })
    expect(result.value.statement.rows.map((row) => row.amount)).toEqual([-50000, -20000])
  })

  it("uses a uniform VND currency column over a 3-decimal currency argument", async () => {
    const text = [
      "Statement;Holder",
      "Datum;Gegenseite;Umsatz;Devise;Endwert",
      "13.01.2026;Coffee;-50.000;VND;100.000",
      "14.01.2026;Tea;-20.000;VND;80.000",
      "",
    ].join("\n")
    const result = await inferProfile(encode(text), {
      currency: "KWD",
      propose: recordingPort(currencyProposal).propose,
    })
    if (!result.ok) throw new Error(`refused: ${JSON.stringify(result.error)}`)
    expect(result.value.source).toBe("model")
    if (result.value.source === "standard") throw new Error("no profile")
    expect(result.value.profile.numberFormat).toEqual({ decimal: ",", group: "." })
    expect(result.value.statement.rows.map((row) => row.amount)).toEqual([-50000, -20000])

    const withBlank = [
      "Statement;Holder",
      "Datum;Gegenseite;Umsatz;Devise;Endwert",
      "13.01.2026;Coffee;-50.000;;100.000",
      "14.01.2026;Tea;-20.000;VND;80.000",
      "",
    ].join("\n")
    const blankResult = await inferProfile(encode(withBlank), {
      currency: "KWD",
      propose: recordingPort(currencyProposal).propose,
    })
    expect(blankResult.ok).toBe(false)
    if (blankResult.ok || blankResult.error.code !== "parse-errors") {
      throw new Error("expected parse-errors")
    }
    expect(blankResult.error.profile.numberFormat).toEqual({ decimal: ",", group: "." })
  })

  it("falls back to the currency argument when the proposed currency column is mixed", async () => {
    const text = [
      "Statement;Holder",
      "Datum;Gegenseite;Umsatz;Devise;Endwert",
      "13.01.2026;Coffee;-50.000;VND;100.000",
      "14.01.2026;Tea;-20.000;USD;80.000",
      "",
    ].join("\n")
    const kwdResult = await inferProfile(encode(text), {
      currency: "KWD",
      propose: recordingPort(currencyProposal).propose,
    })
    expect(kwdResult.ok).toBe(false)
    if (kwdResult.ok || kwdResult.error.code === "invalid-reply") {
      throw new Error("expected profile failure")
    }
    expect(kwdResult.error.profile.numberFormat).toEqual({ decimal: ".", group: "" })

    const vndResult = await inferProfile(encode(text), {
      currency: "VND",
      propose: recordingPort(currencyProposal).propose,
    })
    expect(vndResult.ok).toBe(false)
    if (vndResult.ok || vndResult.error.code === "invalid-reply") {
      throw new Error("expected profile failure")
    }
    expect(vndResult.error.profile.numberFormat).toEqual({ decimal: ",", group: "." })
  })

  it("falls back without throwing for non-ISO values in the currency column", async () => {
    const text = [
      "Statement;Holder",
      "Datum;Gegenseite;Umsatz;Note;Endwert",
      "13.01.2026;Coffee;-50.000;not-a-code;100.000",
      "14.01.2026;Tea;-20.000;not-a-code;80.000",
      "",
    ].join("\n")
    const result = await inferProfile(encode(text), {
      currency: "KWD",
      propose: recordingPort(currencyProposal).propose,
    })
    expect(result.ok).toBe(false)
    if (result.ok) throw new Error("expected failure")
    expect(result.error.code).toBe("parse-errors")
  })

  it("keeps dot-decimal format for 3-decimal proposals with no currency column", async () => {
    const text = [
      "Statement;Holder",
      "Datum;Gegenseite;Umsatz;Endwert",
      "13.01.2026;Coffee;-50.000;100.000",
      "14.01.2026;Tea;-20.000;80.000",
      "",
    ].join("\n")
    const result = await inferProfile(encode(text), {
      currency: "KWD",
      propose: recordingPort(proposal).propose,
    })
    if (!result.ok) throw new Error(`refused: ${JSON.stringify(result.error)}`)
    expect(result.value.source).toBe("model")
    if (result.value.source === "standard") throw new Error("no profile")
    expect(result.value.profile.numberFormat).toEqual({ decimal: ".", group: "" })
  })
})
