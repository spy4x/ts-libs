// Behaviour tests for mailbox parsing and header safety.
//
// The two cases that matter most are the last two groups: a CRLF in a display
// name must be rejected rather than emitted, and a list with one broken entry
// must fail whole rather than quietly mailing the rest.

import { assertEquals, assertFalse, assertStringIncludes, assertThrows } from "@std/assert"
import {
  assertNoControlCharacters,
  formatAddress,
  isAddress,
  isExampleAddress,
  MAX_ADDR_SPEC_LENGTH,
  parseAddress,
  parseAddresses,
  parseBareAddress,
} from "./address.ts"

Deno.test("parses a bare addr-spec", () => {
  assertEquals(parseAddress("jane@example.com"), { address: "jane@example.com" })
  assertEquals(parseAddress("  jane@example.com  "), { address: "jane@example.com" })
})

Deno.test("parses a display name before an angle-addr", () => {
  assertEquals(parseAddress("Jane Doe <jane@example.com>"), {
    address: "jane@example.com",
    name: "Jane Doe",
  })
  assertEquals(parseAddress("Jane Doe<jane@example.com>"), {
    address: "jane@example.com",
    name: "Jane Doe",
  })
})

Deno.test("unquotes a display name that contains a comma", () => {
  assertEquals(parseAddress('"Doe, Jane" <jane@example.com>'), {
    address: "jane@example.com",
    name: "Doe, Jane",
  })
})

Deno.test("accepts `<` and `>` inside a quoted display name", () => {
  assertEquals(parseAddress('"Smith <Jr>" <j@example.com>'), {
    address: "j@example.com",
    name: "Smith <Jr>",
  })
  assertEquals(parseAddress('"a \\" <b" <j@example.com>'), {
    address: "j@example.com",
    name: 'a " <b',
  })
})

Deno.test("still refuses `<` in an unquoted display name", () => {
  assertThrows(() => parseAddress("Smith <Jr> <j@example.com>"), TypeError)
})

Deno.test("accepts an unquoted display name containing a comma", () => {
  assertEquals(parseAddress("Doe, Jane <jane@example.com>"), {
    address: "jane@example.com",
    name: "Doe, Jane",
  })
})

Deno.test("keeps a non-ASCII display name unencoded", () => {
  assertEquals(parseAddress("Jörg Müller <joerg@example.com>"), {
    address: "joerg@example.com",
    name: "Jörg Müller",
  })
})

Deno.test("resolves a backslash escape inside a quoted display name", () => {
  assertEquals(parseAddress('"a\\"b" <x@example.com>'), {
    address: "x@example.com",
    name: 'a"b',
  })
})

Deno.test("treats an empty quoted display name as no name", () => {
  assertEquals(parseAddress('"" <x@example.com>'), { address: "x@example.com" })
})

Deno.test("rejects a malformed mailbox", () => {
  for (
    const value of [
      "",
      "   ",
      "nonsense",
      "jane@example",
      "jane@",
      "@example.com",
      "jane@@example.com",
      "Jane <jane@example.com> trailing",
      "Jane <jane@example.com",
      "Jane jane@example.com>",
      "Jane <jane@example",
      "Jane <ja ne@example.com>",
      "Jane <a@b.c> <d@e.f>",
    ]
  ) {
    assertThrows(() => parseAddress(value), TypeError, undefined, `expected a throw for ${value}`)
  }
})

Deno.test("rejects a CRLF that would inject a header into a display name", () => {
  assertThrows(
    () => parseAddress("Jane\r\nBcc: victim@example.com"),
    TypeError,
    undefined,
    "bare CRLF display name",
  )
  assertThrows(
    () => parseAddress("Jane\r\nBcc: victim@example.com <jane@example.com>"),
    TypeError,
    undefined,
    "CRLF display name with a valid addr-spec behind it",
  )
  assertThrows(
    () => parseAddress('"Jane\nBcc: victim@example.com" <jane@example.com>'),
    TypeError,
    undefined,
    "CRLF inside a quoted display name",
  )
  assertThrows(
    () => parseAddress("jane@example.com\r\nBcc: victim@example.com"),
    TypeError,
    undefined,
    "CRLF appended to a bare addr-spec",
  )
})

Deno.test("rejects a NUL and a bare tab in a mailbox", () => {
  assertThrows(() => parseAddress("Jane\u0000 <jane@example.com>"), TypeError)
  assertThrows(() => parseAddress("Ja\tne <jane@example.com>"), TypeError)
})

Deno.test("rejects an unbalanced quote in a display name", () => {
  assertThrows(() => parseAddress('"Jane <jane@example.com>'), TypeError)
  assertThrows(() => parseAddress('Jane" <jane@example.com>'), TypeError)
  assertThrows(() => parseAddress('Doe "JJ" Smith <jane@example.com>'), TypeError)
})

Deno.test("accepts only a real addr-spec as an address", () => {
  assertEquals(isAddress("jane@example.com"), true)
  assertEquals(isAddress("jane+tag@sub.example.co.uk"), true)
  assertEquals(isAddress("jane@localhost"), false)
  assertEquals(isAddress("Jane <jane@example.com>"), false)
  assertEquals(isAddress("jane@example.com "), false)
})

Deno.test("re-quotes a display name that carries a comma or a quote", () => {
  assertEquals(
    formatAddress({ address: "jane@example.com", name: "Doe, Jane" }),
    '"Doe, Jane" <jane@example.com>',
  )
  assertEquals(
    formatAddress({ address: "jane@example.com", name: 'Jane "JJ" Doe' }),
    '"Jane \\"JJ\\" Doe" <jane@example.com>',
  )
  assertEquals(
    formatAddress({ address: "jane@example.com", name: "Jane Doe" }),
    "Jane Doe <jane@example.com>",
  )
  assertEquals(formatAddress({ address: "jane@example.com" }), "jane@example.com")
})

Deno.test("parses a list and preserves input order", () => {
  const parsed = parseAddresses(["b@example.com", "A <a@example.com>"])
  assertEquals(parsed.addresses, [
    { address: "b@example.com" },
    { address: "a@example.com", name: "A" },
  ])
  assertEquals(parsed.duplicates, [])
})

Deno.test("treats a single string as a one-entry list", () => {
  assertEquals(parseAddresses("a@example.com").addresses, [{ address: "a@example.com" }])
})

Deno.test("deduplicates recipients case-insensitively and reports them", () => {
  const parsed = parseAddresses(["Jane@example.com", "jane@example.com", "b@example.com"])
  assertEquals(parsed.addresses, [{ address: "Jane@example.com" }, { address: "b@example.com" }])
  assertEquals(parsed.duplicates, ["jane@example.com"])
})

Deno.test("rejects an empty recipient list", () => {
  assertThrows(() => parseAddresses([]), TypeError)
})

Deno.test("fails the whole list when one recipient is invalid", () => {
  assertThrows(
    () => parseAddresses(["good@example.com", "not an address", "also@example.com"]),
    TypeError,
    "Invalid email address",
  )
})

Deno.test("assertNoControlCharacters names the field and the character, not the value", () => {
  const error = assertThrows(
    () => assertNoControlCharacters("a\r\nBcc: b@example.com", "Subject"),
    TypeError,
  )
  assertEquals(
    error.message,
    "Subject contains a control character (U+000D at index 1), which would inject a header",
  )
})

// Errors end up in logs, and a refused address there is personal data.
Deno.test("keeps the refused mailbox out of every validation error", () => {
  const secret = "jane.secret"
  for (
    const refused of [
      `${secret}@example`,
      `Jane <${secret}@example.com`,
      `Jane < ${secret}@example.com> trailing`,
      `Ja<ne <${secret}@example.com>`,
      `Doe "JJ" Smith <${secret}@example.com>`,
      `"Jane <${secret}@example.com>`,
      `"Ja"ne" <${secret}@example.com>`,
      `Jane\r\nBcc: x <${secret}@example.com>`,
      `Jane Bcc: x <${secret}@example.com>`,
      `${"a".repeat(250)}${secret}@example.com`,
    ]
  ) {
    const error = assertThrows(() => parseAddress(refused), TypeError)
    assertFalse(error.message.includes(secret), error.message)
    assertFalse(error.message.includes("Jane"), error.message)
  }
})

Deno.test("refuses NEL and the Unicode line separators in a mailbox", () => {
  for (const separator of ["\u0085", "\u2028", "\u2029"]) {
    assertThrows(
      () => parseAddress(`Jane${separator}Bcc: victim@example.com <jane@example.com>`),
      TypeError,
      "control character",
    )
  }
})

Deno.test("refuses U+0080 and U+009F, the edges of the C1 range, in a mailbox", () => {
  for (const character of ["\u0080", "\u009f"]) {
    assertThrows(
      () => parseAddress(`Jane${character}Doe <jane@example.com>`),
      TypeError,
      "C1 control character",
    )
  }
})

Deno.test("accepts a no-break space, just past the C1 range, in a display name", () => {
  assertEquals(parseAddress("Jane\u00a0Doe <jane@example.com>"), {
    name: "Jane\u00a0Doe",
    address: "jane@example.com",
  })
})

Deno.test("names a refused line separator by code point instead of quoting it raw", () => {
  const error = assertThrows(
    () => parseAddress("Jane\u2028Bcc: victim@example.com <jane@example.com>"),
    TypeError,
  )

  assertStringIncludes(error.message, "(U+2028 at index 4)")
  assertFalse(error.message.includes("\u2028"))
  assertFalse(error.message.includes("inject a header"))
})

Deno.test("assertNoControlCharacters keeps the 1.4.0 rule for U+2028 and C1", () => {
  assertNoControlCharacters("Line one\u2028line two \u0085 \u0080 \u009f", "Subject")
})

Deno.test("accepts a 254-character addr-spec and refuses a 255-character one", () => {
  const local = (length: number) => "a".repeat(length - "@example.com".length)
  const longest = `${local(254)}@example.com`
  assertEquals(longest.length, 254)
  assertEquals(parseAddress(longest), { address: longest })

  assertThrows(
    () => parseAddress(`Jane <${local(255)}@example.com>`),
    TypeError,
    "255 characters, over the 254 limit",
  )
})

Deno.test("exports the addr-spec limit parseAddress enforces, 254 characters", () => {
  assertEquals(MAX_ADDR_SPEC_LENGTH, 254)
  const local = (length: number) => "a".repeat(length - "@example.com".length)
  assertEquals(parseAddress(`${local(MAX_ADDR_SPEC_LENGTH)}@example.com`).address.length, 254)
  assertThrows(() => parseAddress(`${local(MAX_ADDR_SPEC_LENGTH + 1)}@example.com`), TypeError)
})

Deno.test("assertNoControlCharacters allows a plain value", () => {
  assertNoControlCharacters("Meeting <draft> — 10:00", "Subject")
})

Deno.test("a rejected display name never reaches a formatted string", () => {
  const injected = "Jane\r\nBcc: victim@example.com"
  assertThrows(() => parseAddress(injected), TypeError)
  assertStringIncludes(parseAddress("Jane <jane@example.com>").address, "jane@example.com")
})

Deno.test("parseBareAddress returns a trimmed, lowercased bare address", () => {
  assertEquals(parseBareAddress("  Jane.Doe+News@Example.COM \n"), "jane.doe+news@example.com")
})

Deno.test("parseBareAddress refuses a display name or angle brackets", () => {
  assertEquals(parseBareAddress("Jane <jane@example.com>"), null)
  assertEquals(parseBareAddress('"Account locked" <victim@example.com>'), null)
  assertEquals(parseBareAddress("<jane@example.com>"), null)
})

Deno.test("parseBareAddress refuses a value that is not a string", () => {
  for (
    const value of [undefined, null, 42, ["jane@example.com"], { address: "jane@example.com" }]
  ) {
    assertEquals(parseBareAddress(value), null)
  }
})

Deno.test("parseBareAddress refuses a malformed or control-character address", () => {
  for (const value of ["", "jane", "jane@localhost", "jane@exa mple.com", "jane\r\n@example.com"]) {
    assertEquals(parseBareAddress(value), null)
  }
})

Deno.test("parseBareAddress refuses an address over 254 characters", () => {
  const domain = `${"d".repeat(60)}.${"d".repeat(60)}.${"d".repeat(60)}.${"d".repeat(60)}.com`
  const fits = `${"a".repeat(254 - domain.length - 1)}@${domain}`
  assertEquals(fits.length, 254)
  assertEquals(parseBareAddress(fits), fits)
  assertEquals(parseBareAddress(`  ${fits}\n`), fits)
  assertEquals(parseBareAddress(`a${fits}`), null)
})

Deno.test("parseBareAddress refuses a local part over 64 characters", () => {
  assertEquals(parseBareAddress(`${"a".repeat(64)}@example.com`), `${"a".repeat(64)}@example.com`)
  assertEquals(parseBareAddress(`${"a".repeat(65)}@example.com`), null)
})

Deno.test("parseBareAddress refuses a non-ASCII character that lowercases to ASCII", () => {
  // U+212A KELVIN SIGN lowercases to "k", so lowercasing first would register kevin@example.com.
  assertEquals(parseBareAddress("\u212Aevin@example.com"), null)
})

Deno.test("isExampleAddress recognises every domain reserved for examples", () => {
  for (
    const address of [
      "ann@example.com",
      "ann@EXAMPLE.ORG",
      "ann@example.net",
      "ann@mail.example.com",
      "ann@shop.example",
      "ann@example.com.",
    ]
  ) {
    assertEquals({ address, example: isExampleAddress(address) }, { address, example: true })
  }
})

Deno.test("isExampleAddress leaves real domains and the testing domain mailable", () => {
  for (
    const address of [
      "ann@gmail.com",
      "ann@example.co",
      "ann@myexample.com",
      "ann@example.com.au",
      "ann@seed.test",
      "ann@shopexample",
    ]
  ) {
    assertEquals({ address, example: isExampleAddress(address) }, { address, example: false })
  }
})
