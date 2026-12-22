// Behaviour tests for `platform/tokens.ts`.
//
// Every test injects the clock and the randomness: no `Date.now()` in an
// assertion path, no sleeps, no network, no writes, no env reads. The suite
// needs `--allow-read` only because two cases read this module's own source to
// pin the constant-time primitive and its call site.

import { assert, assertEquals, assertFalse, assertRejects, assertThrows } from "@std/assert"
import {
  assertUsableSecret,
  constantTimeEquals,
  constantTimeEqualsText,
  DEFAULT_TOKEN_BYTES,
  deriveSecret,
  MIN_SECRET_LENGTH,
  monotonicUlid,
  newOpaqueToken,
  randomBase64Url,
  sha256Hex,
  TokenError,
  TokenErrorCode,
  ULID_LENGTH,
  verifyOpaqueToken,
} from "./tokens.ts"

/** Obviously fake secret fixtures. Long enough for `MIN_SECRET_LENGTH`, never a realistic key shape. */
const SECRET = "test-secret-not-real-0123456789abcdef"
const OTHER_SECRET = "another-test-secret-0123456789abcdef"

const ULID_PATTERN = /^[0-9A-HJKMNP-TV-Z]{26}$/

/** Flips one hex character of a digest so the result is guaranteed to differ. */
function flipHex(digest: string, index = 0): string {
  const original = digest[index]
  return digest.slice(0, index) + (original === "0" ? "1" : "0") + digest.slice(index + 1)
}

/**
 * Strips block and line comments from source text.
 *
 * Source-reading assertions must never be satisfiable by a comment: a reviewer
 * can add `// timingSafeEqual(leftDigest, rightDigest)` or comment out a
 * hand-rolled loop, and a naive `includes()` would stay green while the
 * implementation got weaker. String and template literals are preserved.
 */
function stripComments(source: string): string {
  let out = ""
  let i = 0
  while (i < source.length) {
    const char = source[i]
    const next = source[i + 1]
    if (char === "/" && next === "/") {
      while (i < source.length && source[i] !== "\n") i += 1
    } else if (char === "/" && next === "*") {
      i += 2
      while (i < source.length && !(source[i] === "*" && source[i + 1] === "/")) i += 1
      i += 2
    } else if (char === '"' || char === "'" || char === "`") {
      const quote = char
      out += char
      i += 1
      while (i < source.length) {
        if (source[i] === "\\") {
          out += source[i] + (source[i + 1] ?? "")
          i += 2
          continue
        }
        out += source[i]
        if (source[i] === quote) {
          i += 1
          break
        }
        i += 1
      }
    } else {
      out += char
      i += 1
    }
  }
  return out
}

/** Reads `./tokens.ts` next to this test file with its comments removed. */
async function readModuleSourceWithoutComments(): Promise<string> {
  const source = await Deno.readTextFile(new URL("./tokens.ts", import.meta.url))
  return stripComments(source)
}

/**
 * Slices a function declaration's body out of source text by brace matching.
 *
 * @param source Source text, expected comment-free.
 * @param signature The declaration line prefix, e.g. `export async function x(`.
 * @returns The text from the opening brace to its matching close.
 */
function sliceFunctionBody(source: string, signature: string): string {
  const start = source.indexOf(signature)
  assert(start >= 0, `${signature} is no longer declared`)
  const bodyStart = source.indexOf("{", start)
  assert(bodyStart >= 0, `${signature} has no body`)
  let depth = 0
  for (let i = bodyStart; i < source.length; i++) {
    if (source[i] === "{") depth += 1
    else if (source[i] === "}") {
      depth -= 1
      if (depth === 0) return source.slice(bodyStart, i + 1)
    }
  }
  throw new Error(`unbalanced braces in ${signature}`)
}

/** Every line of a code snippet that uses `===` or `!==` (not `==`/`!=`, which are separate faults). */
function strictComparisons(code: string): string[] {
  return code
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.includes("===") || line.includes("!=="))
}

/**
 * The strict comparisons `constantTimeEquals` is allowed to contain: input type
 * checks, input emptiness checks, the decoded-digest length check, and the `null`
 * results of the hex decode. Everything else decides on digest content and is a
 * leak.
 */
const ALLOWED_STRICT_COMPARISON_COUNT = 4

/** Every strict comparison a compliant body may contain. */
const ALLOWED_STRICT_COMPARISONS = [
  'typeof a !== "string"',
  'typeof b !== "string"',
  'a === ""',
  'b === ""',
  "left === null",
  "right === null",
  "left.length !== right.length",
]

/**
 * Checks a `constantTimeEquals` body against the delegating-comparator contract.
 *
 * Extracted from the source-reading test so the matcher itself is testable: a
 * matcher that cannot be shown to return `false` for a bad body is worse than no
 * matcher, because it reads as coverage.
 *
 * Known blind spot, deliberately not claimed as coverage: this is a text matcher,
 * so a hand-rolled comparison that uses neither `===` nor a manual byte loop —
 * `Object.is(leftDigest[i], rightDigest[i])` in an early-return loop, which was
 * reproduced at 1 iteration on a mismatch vs 32 on a match — passes it. Only the
 * import plus a green constant-time test on the primitive's output closes that;
 * the text assertion is a shape check, not a proof of constant time.
 *
 * @param body The function body text, comment-free.
 * @returns Every failure found, empty when the body satisfies the contract.
 */
function findDelegationViolations(body: string): string[] {
  const violations: string[] = []
  if (!body.includes("timingSafeEqual(")) {
    violations.push("does not call timingSafeEqual")
  }
  for (const forbidden of ["charCodeAt", "codePointAt", "^=", "|="]) {
    if (body.includes(forbidden)) violations.push(`hand-rolled comparison: ${forbidden}`)
  }
  const comparisons = strictComparisons(body)
  if (comparisons.length !== ALLOWED_STRICT_COMPARISON_COUNT) {
    violations.push(
      `strict comparison count ${comparisons.length} is not ${ALLOWED_STRICT_COMPARISON_COUNT}`,
    )
  }
  for (const comparison of comparisons) {
    if (!ALLOWED_STRICT_COMPARISONS.some((permitted) => comparison.includes(permitted))) {
      violations.push(`unallowed strict comparison: ${comparison}`)
    }
  }
  for (const digest of ["leftDigest", "rightDigest"]) {
    for (const operator of ["===", "!==", "==", "!="]) {
      if (body.includes(`${digest} ${operator}`) || body.includes(`${operator} ${digest}`)) {
        violations.push(`compares ${digest} with ${operator}`)
      }
    }
  }
  return violations
}

// `monotonicUlid` is `@std/ulid`'s own export (see `tokens.ts`), so these two tests are a wiring
// smoke test, not a re-test of the stdlib package's own monotonicity guarantees — those are
// `@std/ulid`'s tests to carry.
Deno.test("monotonicUlid — id is 26 Crockford base32 characters", () => {
  const id = monotonicUlid()
  assertEquals(id.length, ULID_LENGTH)
  assertEquals(ULID_PATTERN.test(id), true)
  for (const excluded of ["I", "L", "O", "U"]) {
    assertFalse(id.includes(excluded), `excluded character ${excluded} appeared in ${id}`)
  }
})

Deno.test("monotonicUlid — repeated calls sort strictly increasing and stay distinct", () => {
  const ids = Array.from({ length: 50 }, () => monotonicUlid())
  assertEquals(new Set(ids).size, 50)
  for (let i = 1; i < ids.length; i++) {
    assert(ids[i] > ids[i - 1], `id ${i} (${ids[i]}) did not sort after ${ids[i - 1]}`)
    assertEquals(ULID_PATTERN.test(ids[i]), true)
  }
})

Deno.test("randomBase64Url — 16 bytes is 22 unpadded url-safe characters", () => {
  const token = randomBase64Url()
  assertEquals(token.length, 22)
  assertEquals(DEFAULT_TOKEN_BYTES, 16)
  assert(/^[A-Za-z0-9_-]+$/.test(token))
  for (const excluded of ["+", "/", "="]) {
    assertFalse(token.includes(excluded), `base64url output must not contain ${excluded}`)
  }
  assertEquals(new Set(Array.from({ length: 100 }, () => randomBase64Url())).size, 100)
})

Deno.test("randomBase64Url — 1 and 32 bytes stay unpadded and fully random", () => {
  const one = randomBase64Url(1)
  assertEquals(one.length, 2)
  assertFalse(one.includes("="))
  const wide = randomBase64Url(32)
  assertEquals(wide.length, 43)
  assert(/^[A-Za-z0-9_-]+$/.test(wide))
  assertFalse(wide.includes("="))
})

Deno.test("randomBase64Url — accepts exactly 65536 bytes and refuses 65537", () => {
  // 65536 bytes is the widest buffer crypto.getRandomValues fills: ceil(65536 * 4 / 3) characters.
  assertEquals(randomBase64Url(65_536).length, 87_382)
  const error = assertThrows(() => randomBase64Url(65_537), Error)
  assertEquals((error as TokenError).code, TokenErrorCode.InvalidByteCount)
})

Deno.test("randomBase64Url — rejects a zero, negative, fractional or absurd byte count", () => {
  for (const bad of [0, -1, 1.5, Number.NaN, 65_537]) {
    const error = assertThrows(() => randomBase64Url(bad), Error)
    assertEquals((error as TokenError).code, TokenErrorCode.InvalidByteCount)
  }
})

Deno.test("sha256Hex — matches the published digest of the empty string", async () => {
  assertEquals(
    await sha256Hex(""),
    "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
  )
})

Deno.test("sha256Hex — matches the published digest of a known ASCII input", async () => {
  assertEquals(
    await sha256Hex("abc"),
    "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
  )
  assertEquals((await sha256Hex("abc")).length, 64)
})

Deno.test("assertUsableSecret — rejects missing, non-string, blank or non-ASCII input", () => {
  for (const secret of [undefined, 42, "   ", `${SECRET}\x1fx`, `${SECRET}é`]) {
    const error = assertThrows(() => assertUsableSecret(secret as string), TokenError)
    assertEquals(error.code, TokenErrorCode.InvalidSecret)
    assertEquals(error.message, "secret must be a non-empty string")
  }
})

Deno.test("assertUsableSecret — rejects 31 characters even with padding", () => {
  const error = assertThrows(() => assertUsableSecret(` ${"x".repeat(31)} `), TokenError)
  assertEquals(error.code, TokenErrorCode.InvalidSecret)
  assertEquals(error.message, "secret must be at least 32 characters")
})

Deno.test("assertUsableSecret — accepts 32 printable ASCII characters after trimming", () => {
  assertUsableSecret(`\t${"x".repeat(30)} ~\n`)
})

Deno.test("newOpaqueToken — raw is base64url and hash is 64 lower-case hex characters", async () => {
  const { raw, hash } = await newOpaqueToken(SECRET)
  assert(/^[A-Za-z0-9_-]+$/.test(raw))
  assertEquals(raw.length, 22)
  assertFalse(raw.includes("="))
  assert(/^[0-9a-f]{64}$/.test(hash))
})

Deno.test("newOpaqueToken — two calls differ and the hash is sha256Hex(raw + secret)", async () => {
  const first = await newOpaqueToken(SECRET)
  const second = await newOpaqueToken(SECRET)
  assert(first.raw !== second.raw)
  assert(first.hash !== second.hash)
  assertEquals(first.hash, await sha256Hex(first.raw + SECRET))
  assertEquals(second.hash, await sha256Hex(second.raw + SECRET))
})

Deno.test("newOpaqueToken — a blank secret fails closed", async () => {
  for (const blank of ["", "   ", "\t\n"]) {
    const error = await assertRejects(() => newOpaqueToken(blank), Error)
    assertEquals((error as TokenError).code, TokenErrorCode.InvalidSecret)
    assertEquals(error.message, "secret must be a non-empty string")
  }
})

Deno.test("newOpaqueToken — a secret below the 32-character floor fails closed", async () => {
  assertEquals(MIN_SECRET_LENGTH, 32)
  const tooShort = ["a", "a".repeat(MIN_SECRET_LENGTH - 1)]
  for (const secret of tooShort) {
    const error = await assertRejects(() => newOpaqueToken(secret), Error)
    assertEquals((error as TokenError).code, TokenErrorCode.InvalidSecret)
    assertEquals(error.message, "secret must be at least 32 characters")
  }
  // Length is measured on the trimmed value, so padding cannot smuggle a short
  // secret past the floor.
  const padded = " ".repeat(40) + "a".repeat(MIN_SECRET_LENGTH - 1)
  const paddedError = await assertRejects(() => newOpaqueToken(padded), Error)
  assertEquals((paddedError as TokenError).code, TokenErrorCode.InvalidSecret)

  const accepted = await newOpaqueToken("a".repeat(MIN_SECRET_LENGTH))
  assert(/^[0-9a-f]{64}$/.test(accepted.hash))
})

Deno.test("newOpaqueToken — a NUL or control-character secret fails closed whatever its length", async () => {
  for (
    const secret of ["\u0000", "\u0000".repeat(64), `test-secret-not-real${"\u0007"}0123456789`]
  ) {
    const error = await assertRejects(() => newOpaqueToken(secret), Error)
    assertEquals((error as TokenError).code, TokenErrorCode.InvalidSecret)
    assertEquals(error.message, "secret must be a non-empty string")
  }
})

Deno.test("verifyOpaqueToken — accepts a round-tripped token", async () => {
  const { raw, hash } = await newOpaqueToken(SECRET)
  assertEquals(await verifyOpaqueToken(raw, hash, SECRET), true)
})

Deno.test("verifyOpaqueToken — rejects a wrong secret, a wrong raw token and a tampered hash", async () => {
  const { raw, hash } = await newOpaqueToken(SECRET)
  assertEquals(await verifyOpaqueToken(raw, hash, OTHER_SECRET), false)
  assertEquals(await verifyOpaqueToken("test-secret-not-real-raw-0123456789", hash, SECRET), false)
  const tampered = flipHex(hash)
  assertEquals(await verifyOpaqueToken(raw, tampered, SECRET), false)
  assertEquals(await verifyOpaqueToken(raw, hash.toUpperCase(), SECRET), false)
})

Deno.test("verifyOpaqueToken — rejects a truncated, prefixed, empty or non-hex hash without throwing", async () => {
  const { raw, hash } = await newOpaqueToken(SECRET)
  assertEquals(hash.length, 64)
  for (const malformed of [hash.slice(0, 32), hash.slice(0, 63), "", "0", "abc", "zz".repeat(32)]) {
    assertEquals(await verifyOpaqueToken(raw, malformed, SECRET), false)
  }
})

Deno.test("verifyOpaqueToken — a blank secret fails closed", async () => {
  for (const blank of ["", "  ", "\n"]) {
    const error = await assertRejects(
      () => verifyOpaqueToken("any-raw", "a".repeat(64), blank),
      Error,
    )
    assertEquals((error as TokenError).code, TokenErrorCode.InvalidSecret)
  }
})

Deno.test("verifyOpaqueToken — a secret below the 32-character floor fails closed", async () => {
  for (const secret of ["a", "a".repeat(MIN_SECRET_LENGTH - 1)]) {
    const error = await assertRejects(
      () => verifyOpaqueToken("any-raw", "a".repeat(64), secret),
      Error,
    )
    assertEquals((error as TokenError).code, TokenErrorCode.InvalidSecret)
    assertEquals(error.message, "secret must be at least 32 characters")
  }
  const nulError = await assertRejects(
    () => verifyOpaqueToken("any-raw", "a".repeat(64), "\u0000"),
    Error,
  )
  assertEquals((nulError as TokenError).code, TokenErrorCode.InvalidSecret)
  // Exactly the floor is accepted, so the rule is a floor and not an off-by-one.
  assertEquals(
    await verifyOpaqueToken("any-raw", "a".repeat(64), "a".repeat(MIN_SECRET_LENGTH)),
    false,
  )
})

Deno.test("constantTimeEquals — true for equal digests, false for one differing character", async () => {
  const digest = await sha256Hex("abc")
  assertEquals(await constantTimeEquals(digest, digest), true)
  const flipped = flipHex(digest)
  assertEquals(await constantTimeEquals(digest, flipped), false)
  assertEquals(await constantTimeEquals(digest, flipHex(digest, 63)), false)
})

Deno.test("constantTimeEquals — false for unusual lengths instead of throwing", async () => {
  const digest = await sha256Hex("abc")
  const cases: Array<[string, string]> = [
    ["", ""],
    ["", digest],
    [digest, ""],
    ["abc", digest],
    ["abc", "abd"],
    ["0", "0"],
    ["0", "00"],
    [digest, digest.slice(0, 32)],
    [digest + "a", digest],
    ["zz".repeat(32), digest],
  ]
  for (const [a, b] of cases) {
    const result = await constantTimeEquals(a, b)
    assertEquals(result, false, `expected false for ${JSON.stringify([a.length, b.length])}`)
  }
})

Deno.test("constantTimeEquals — delegates the comparison to timingSafeEqual and hand-rolls nothing", async () => {
  const module = await readModuleSourceWithoutComments()
  const body = sliceFunctionBody(module, "export async function constantTimeEquals(")

  // The one and only comparison primitive. The matcher's own true/false behaviour
  // is pinned by "scanner self-test — the delegation matcher" below, so a matcher
  // that could never fail cannot pass silently.
  assertEquals(
    findDelegationViolations(body),
    [],
    `constantTimeEquals violates the delegation contract: ${
      findDelegationViolations(body).join("; ")
    }`,
  )
  assert(
    module.includes('import { timingSafeEqual } from "@std/crypto/timing-safe-equal"'),
    "timingSafeEqual must be imported from @std/crypto/timing-safe-equal",
  )

  // `===` and `!==` are allowed only where the decision cannot depend on digest
  // content: the input type checks, the input emptiness checks, the decoded-digest
  // length check, and the `null` results of the hex decode. Every other strict
  // comparison — in particular any comparison of `leftDigest`/`rightDigest`, the
  // values the constant-time call is supposed to own — is a leak.
  const comparisons = strictComparisons(body)
  assertEquals(
    comparisons.length,
    ALLOWED_STRICT_COMPARISON_COUNT,
    `unexpected strict comparisons: ${comparisons.join(" | ")}`,
  )
  for (const comparison of comparisons) {
    assert(
      ALLOWED_STRICT_COMPARISONS.some((permitted) => comparison.includes(permitted)),
      `constantTimeEquals has a strict comparison that is not a type, emptiness, length or decode check: ${comparison}`,
    )
  }
  for (const digest of ["leftDigest", "rightDigest"]) {
    for (const operator of ["===", "!==", "==", "!="]) {
      assertFalse(
        body.includes(`${digest} ${operator}`) || body.includes(`${operator} ${digest}`),
        `constantTimeEquals must not compare ${digest} with ${operator}`,
      )
    }
  }
})

/** A synthetic body that satisfies the delegation contract, for the matcher self-test. */
function compliantConstantTimeBody(): string {
  return [
    "{",
    '  if (typeof a !== "string" || typeof b !== "string") return false',
    '  if (a === "" || b === "") return false',
    "  const left = decodeDigestHex(a)",
    "  const right = decodeDigestHex(b)",
    "  if (left === null || right === null) return false",
    "  if (left.length !== right.length) return false",
    "  return timingSafeEqual(leftDigest, rightDigest)",
    "}",
  ].join("\n")
}

// ---------------------------------------------------------------------------
// Scanner self-tests.
//
// Every source-reading assertion in this file is only as good as its scanner, and
// a scanner that is unreachable-true (or unreachable-false) reads as coverage while
// providing none — a sibling guard shipped a probe that answered `false` for `===`,
// `==`, `!==` and `<=`. Each helper below is fed the exact input it claims to
// detect, plus a negative control, and the observed result is asserted. If one of
// these goes red, the source-reading assertions above it are not evidence.
// ---------------------------------------------------------------------------

Deno.test("scanner self-test — stripComments drops comments carrying the primitive and preserves literals", () => {
  // A block comment or line comment mentioning the call must not keep a
  // `timingSafeEqual(` assertion green.
  const block = stripComments("/* call timingSafeEqual(x, y) here */\nreturn other(z)")
  assertFalse(block.includes("timingSafeEqual("), `block comment survived: ${block}`)
  assertEquals(block.trim(), "return other(z)")

  const line = stripComments("return other(z) // timingSafeEqual(x, y)")
  assertFalse(line.includes("timingSafeEqual("), `line comment survived: ${line}`)
  assertEquals(line.trim(), "return other(z)")

  // Literals are preserved verbatim, which the docblock claims and every
  // downstream assertion depends on.
  for (const literal of ['"timingSafeEqual("', "'timingSafeEqual('", "`timingSafeEqual(`"]) {
    const preserved = stripComments(`return ${literal}`)
    assert(preserved.includes("timingSafeEqual("), `literal was stripped: ${preserved}`)
    assertEquals(preserved.trim(), `return ${literal}`)
  }

  // Documented corner of "literals are preserved": because a literal body is copied
  // verbatim, `//` inside it is NOT a comment start, so `"a//timingSafeEqual("`
  // survives intact. Observed, not assumed — the first version of this assertion
  // guessed the opposite and was wrong.
  const withSlashes = stripComments('const marker = "a//timingSafeEqual(" + rest')
  assert(
    withSlashes.includes('"a//timingSafeEqual("'),
    `paired quotes should keep the literal intact: ${withSlashes}`,
  )
  assertEquals(withSlashes.trim(), 'const marker = "a//timingSafeEqual(" + rest')
  assertEquals(
    stripComments('const marker = "// still a literal"'),
    'const marker = "// still a literal"',
  )

  // Negative control: clean input round-trips and keeps the call.
  const clean = "const value = timingSafeEqual(left, right)"
  assertEquals(stripComments(clean), clean)
  assert(stripComments(clean).includes("timingSafeEqual("))
})

Deno.test("scanner self-test — strictComparisons counts real === and !== lines and ignores comments", () => {
  // Positive controls: the operators it exists to catch.
  assertEquals(strictComparisons("if (a === b) return true").length, 1)
  assertEquals(strictComparisons("if (a !== b) return true").length, 1)
  assertEquals(strictComparisons("if (a === b) return true\nif (c !== d) return true").length, 2)

  // Documented exclusion: loose `==`/`!=` are not `===`/`!==` hits. They are still
  // faults in a digest compare; catching them is the matcher's digest-operand check.
  assertEquals(strictComparisons("if (a == b) return true").length, 0)
  assertEquals(strictComparisons("if (a != b) return true").length, 0)

  // A comparison inside a comment must not count once comments are stripped.
  const line = stripComments("// if (a === b) return true\nreturn a === b")
  assertEquals(strictComparisons(line).length, 1)
  assertEquals(strictComparisons(line)[0], "return a === b")
  assertEquals(strictComparisons(stripComments("/* if (a === b) return true */")).length, 0)

  // Inside a string literal this scanner reports a hit, because it has no literal
  // context. Stated explicitly and deliberately: it errs toward flagging, so it can
  // never be the thing that lets a real comparison through.
  const inLiteral = stripComments('const marker = "a !== b"')
  assertEquals(strictComparisons(inLiteral).length, 1)
  assertEquals(strictComparisons(inLiteral)[0], 'const marker = "a !== b"')

  // Negative control.
  assertEquals(strictComparisons("const value = timingSafeEqual(left, right)").length, 0)
})

Deno.test("scanner self-test — sliceFunctionBody picks the asked-for function and reports a missing one", () => {
  const source = [
    "export function constantTimeEqualsHelper() {",
    '  return "helper body"',
    "}",
    "",
    "export function constantTimeEquals(a: string, b: string): boolean {",
    "  return timingSafeEqual(a, b)",
    "}",
  ].join("\n")

  // Two similarly named functions, the helper first and a prefix of the real name:
  // a first-match scanner returns the wrong body.
  const wanted = sliceFunctionBody(source, "export function constantTimeEquals(")
  assert(wanted.includes("timingSafeEqual(a, b)"), `wrong body sliced: ${wanted}`)
  assertFalse(wanted.includes("helper body"), `sliced the prefix-matching helper: ${wanted}`)

  const helper = sliceFunctionBody(source, "export function constantTimeEqualsHelper(")
  assert(helper.includes("helper body"), `wrong body sliced: ${helper}`)
  assertFalse(helper.includes("timingSafeEqual("), `helper slice leaked its neighbour: ${helper}`)

  // Nested braces stay inside the slice.
  const nested = sliceFunctionBody(
    "export function outer() {\n  if (x) { return { a: 1 } }\n  return y\n}\nconst after = 1",
    "export function outer(",
  )
  assert(nested.includes("return y"), `nested slice truncated: ${nested}`)
  assertFalse(nested.includes("const after"), `nested slice overshot: ${nested}`)

  // A missing declaration, a declaration with no body, and unbalanced braces are
  // each reported with a message, never a silent empty string.
  assertThrows(
    () => sliceFunctionBody(source, "export function absent("),
    Error,
    "export function absent( is no longer declared",
  )
  assertThrows(
    () => sliceFunctionBody("declare function f(x: string): void", "declare function f("),
    Error,
    "declare function f( has no body",
  )
  assertThrows(
    () => sliceFunctionBody("function f() {", "function f("),
    Error,
    "unbalanced braces in function f(",
  )
})

Deno.test("scanner self-test — the delegation matcher is true for a compliant body and false for each fault", () => {
  const compliant = compliantConstantTimeBody()
  assertEquals(strictComparisons(compliant).length, ALLOWED_STRICT_COMPARISON_COUNT)
  assertEquals(findDelegationViolations(compliant), [])

  // Not unreachable-true: every fault shape it claims to detect is shown detected.
  const call = "  return timingSafeEqual(leftDigest, rightDigest)"
  const faults: Array<[string, string, string]> = [
    ["no primitive call", "  return true", "does not call timingSafeEqual"],
    [
      "charCodeAt loop",
      "  if (leftDigest.charCodeAt(0) !== rightDigest.charCodeAt(0)) return false\n  return true",
      "hand-rolled comparison: charCodeAt",
    ],
    [
      "xor accumulator",
      "  let diff = 0\n  diff ^= leftDigest[0] ^ rightDigest[0]\n  return diff === 0",
      "hand-rolled comparison: ^=",
    ],
    [
      "or accumulator",
      "  let diff = 0\n  diff |= leftDigest[0] ^ rightDigest[0]\n  return diff === 0",
      "hand-rolled comparison: |=",
    ],
    [
      "extra strict comparison",
      "  if (leftDigest.length === 0) return false\n  return timingSafeEqual(leftDigest, rightDigest)",
      `strict comparison count ${
        ALLOWED_STRICT_COMPARISON_COUNT + 1
      } is not ${ALLOWED_STRICT_COMPARISON_COUNT}`,
    ],
    [
      "digest compared with ===",
      "  return leftDigest === rightDigest",
      "compares leftDigest with ===",
    ],
    [
      "digest compared with loose ==",
      "  return leftDigest == rightDigest",
      "compares leftDigest with ==",
    ],
  ]
  for (const [label, replacement, expected] of faults) {
    const body = compliant.replace(call, replacement)
    assert(body !== compliant, `fixture for ${label} did not replace the call`)
    const violations = findDelegationViolations(body)
    assert(violations.length > 0, `matcher stayed true for ${label}`)
    assert(
      violations.some((violation) => violation.includes(expected)),
      `matcher missed ${label}; reported ${violations.join(" | ")}`,
    )
  }

  // A comment cannot carry compliance, because the body is stripped first.
  const commentOnly = stripComments(
    compliant.replace(call, "  // return timingSafeEqual(leftDigest, rightDigest)\n  return true"),
  )
  assert(
    findDelegationViolations(commentOnly).includes("does not call timingSafeEqual"),
    `a comment satisfied the matcher: ${findDelegationViolations(commentOnly).join(" | ")}`,
  )
})

Deno.test("scanner self-test — the import assertion is exact text, so an aliased import is not coverage", () => {
  // The real module's import, which the source-reading test matches literally.
  const exact = 'import { timingSafeEqual } from "@std/crypto/timing-safe-equal"'
  assert(exact.includes('import { timingSafeEqual } from "@std/crypto/timing-safe-equal"'))

  // An aliased import binds the same primitive but does NOT satisfy the exact-text
  // assertion. Measured by probe: with `import { timingSafeEqual as tse }` plus a
  // `tse(...)` call in tokens.ts, the source-reading test goes red on the import
  // assertion, so the alias cannot hide behind it.
  const aliased = 'import { timingSafeEqual as compareBytes } from "@std/crypto/timing-safe-equal"'
  assertFalse(
    aliased.includes('import { timingSafeEqual } from "@std/crypto/timing-safe-equal"'),
    "an aliased import still matched the exact-text assertion",
  )

  // A disguised sink — a local variable named `timingSafeEqual` fed by a hand-rolled
  // loop — is reported, but by the allowance and count checks, NOT by the name check:
  // the observed violations are asserted exactly, because claiming the name check
  // caught it would overstate the matcher.
  const compliant = compliantConstantTimeBody()
  assertEquals(findDelegationViolations(compliant), [], "positive control regressed")
  const loopWithSinkName = compliant.replace(
    "  return timingSafeEqual(leftDigest, rightDigest)",
    "  let timingSafeEqual = true\n  for (const byte of leftDigest) if (byte !== 0) timingSafeEqual = false\n  return timingSafeEqual",
  )
  const violations = findDelegationViolations(loopWithSinkName)
  assertEquals(violations.length, 3, `unexpected violations: ${violations.join(" | ")}`)
  assert(
    violations.includes("does not call timingSafeEqual"),
    `expected the (false-positive) name check to fire: ${violations.join(" | ")}`,
  )
  assert(
    violations.includes(
      `strict comparison count ${
        ALLOWED_STRICT_COMPARISON_COUNT + 1
      } is not ${ALLOWED_STRICT_COMPARISON_COUNT}`,
    ),
    `expected the count check to fire: ${violations.join(" | ")}`,
  )
  assert(
    violations.some((violation) =>
      violation.startsWith("unallowed strict comparison:") && violation.includes("leftDigest")
    ),
    `expected the allowance check to fire: ${violations.join(" | ")}`,
  )
})

Deno.test("scanner self-test — the matcher's Object.is blind spot is measured, not claimed as closed", () => {
  // Reproduced here so the limitation cannot silently drift into a false claim of
  // coverage: an early-return loop using `Object.is` has no `===`, no `!==`, no
  // `charCodeAt` and no accumulator, so the text matcher reports no violations at
  // all — while the function is measurably not constant-time (1 iteration on an
  // early mismatch vs 32 on an identical pair, measured below).
  const body = [
    "{",
    '  if (typeof a !== "string" || typeof b !== "string") return false',
    '  if (a === "" || b === "") return false',
    "  const left = decodeDigestHex(a)",
    "  const right = decodeDigestHex(b)",
    "  if (left === null || right === null) return false",
    "  if (left.length !== right.length) return false",
    "  for (let i = 0; i < leftDigest.length; i++) {",
    "    if (!Object.is(leftDigest[i], rightDigest[i])) return false",
    "  }",
    "  return timingSafeEqual(leftDigest, rightDigest)",
    "}",
  ].join("\n")

  // Negative-control-shaped result: the matcher is BLIND here, asserted explicitly.
  assertEquals(
    findDelegationViolations(body),
    [],
    "the Object.is loop became detectable — update the documented limitation",
  )
  assertEquals(strictComparisons(body).length, ALLOWED_STRICT_COMPARISON_COUNT)

  // The leak, measured on the same loop shape: an early mismatch costs one
  // iteration, an identical pair costs all 32. `Object.is` is not `!==`, so no
  // text rule in this file can see it; only a real timing test or a byte-count
  // measurement on the primitive can.
  const countIterations = (x: Uint8Array, y: Uint8Array): number => {
    let iterations = 0
    for (let i = 0; i < x.length; i++) {
      iterations += 1
      if (!Object.is(x[i], y[i])) return iterations
    }
    return iterations
  }
  const digest = new Uint8Array(32).fill(7)
  const mismatched = new Uint8Array(32).fill(7)
  mismatched[0] = 9
  assertEquals(countIterations(digest, mismatched), 1)
  assertEquals(countIterations(digest, digest), 32)
})

Deno.test("verifyOpaqueToken — the production call site goes through the constant-time primitive", async () => {
  const module = await readModuleSourceWithoutComments()
  const body = sliceFunctionBody(module, "export async function verifyOpaqueToken(")
  assert(
    body.includes("constantTimeEquals("),
    "verifyOpaqueToken must compare through constantTimeEquals",
  )
  assertFalse(body.includes("computed === hash"), "verifyOpaqueToken must not compare with ===")
  assertFalse(body.includes("computed !== hash"), "verifyOpaqueToken must not compare with !==")
})

// ---------------------------------------------------------------------------
// constantTimeEqualsText — the arbitrary-text counterpart to constantTimeEquals.
//
// `server/http/bearer-auth.ts`'s `constantTimeEquals` is a deprecated alias of
// this one. Unlike the
// hex-digest `constantTimeEquals` above, this function makes no claim about
// its inputs' shape — it digests whatever string it is given.
// ---------------------------------------------------------------------------

/**
 * Run `action` with `crypto.subtle.digest` instrumented, and report which algorithms and
 * input lengths went through it. Restores the real implementation afterwards.
 */
async function recordDigests(
  action: () => Array<Promise<unknown>>,
): Promise<{ algorithms: string[]; inputs: number[] }> {
  const realDigest = crypto.subtle.digest.bind(crypto.subtle)
  const algorithms: string[] = []
  const inputs: number[] = []
  crypto.subtle.digest = ((algorithm: AlgorithmIdentifier, data: BufferSource) => {
    algorithms.push(String(algorithm))
    inputs.push(new Uint8Array(data as ArrayBuffer).byteLength)
    return realDigest(algorithm, data)
  }) as typeof crypto.subtle.digest

  try {
    await Promise.all(action())
  } finally {
    crypto.subtle.digest = realDigest as typeof crypto.subtle.digest
  }
  return { algorithms, inputs }
}

Deno.test("constantTimeEqualsText — true for equal strings, false for one differing character", async () => {
  const text = "correct horse battery staple"
  assertEquals(await constantTimeEqualsText(text, text), true)
  assertEquals(await constantTimeEqualsText(text, "correct horse battery staplf"), false)
})

Deno.test("constantTimeEqualsText — false for an empty presented or expected value", async () => {
  assertEquals(await constantTimeEqualsText("", "anything"), false)
  assertEquals(await constantTimeEqualsText("anything", ""), false)
  // Two empty strings are not "equal" here: a digest is never empty, and a caller with
  // an unset expected value must not verify against an unset presented value.
  assertEquals(await constantTimeEqualsText("", ""), false)
})

Deno.test("constantTimeEqualsText — rejects a null or undefined argument as a TypeError", async () => {
  await assertRejects(
    () => constantTimeEqualsText(undefined as unknown as string, "x"),
    TypeError,
  )
  await assertRejects(
    () => constantTimeEqualsText("x", null as unknown as string),
    TypeError,
  )
})

Deno.test("constantTimeEqualsText — rejects tokens of different lengths without throwing", async () => {
  assertEquals(await constantTimeEqualsText("short", "a-much-longer-value"), false)
  assertEquals(await constantTimeEqualsText("a-much-longer-value", "short"), false)
})

Deno.test("constantTimeEqualsText — rejects a shared prefix of any length", async () => {
  const text = "not-a-real-token"
  for (let length = 1; length < text.length; length += 1) {
    assertEquals(await constantTimeEqualsText(text.slice(0, length), text), false)
  }
})

Deno.test("constantTimeEqualsText — digests both sides on every call, whatever the input length", async () => {
  const { algorithms, inputs } = await recordDigests(() => [
    constantTimeEqualsText("short", "not-a-real-token"),
    constantTimeEqualsText("not-a-real-token", "x".repeat(200)),
  ])

  assertEquals(algorithms, Array(4).fill("SHA-256"))
  assertEquals(inputs, [5, "not-a-real-token".length, "not-a-real-token".length, 200])
})

Deno.test("constantTimeEqualsText — delegates the comparison to timingSafeEqual and hand-rolls nothing", async () => {
  const module = await readModuleSourceWithoutComments()
  const body = sliceFunctionBody(module, "export async function constantTimeEqualsText(")

  assert(body.includes("timingSafeEqual("), "must call timingSafeEqual")
  for (const forbidden of ["charCodeAt", "codePointAt", "^=", "|="]) {
    assertFalse(body.includes(forbidden), `hand-rolled comparison: ${forbidden}`)
  }
  // Only two strict-comparison lines are allowed: the input-emptiness check and the
  // digest byteLength guard. Anything else comparing the digests themselves is what
  // the delegation to `timingSafeEqual` exists to own instead.
  const comparisons = strictComparisons(body)
  assertEquals(comparisons.length, 2, `unexpected strict comparisons: ${comparisons.join(" | ")}`)
  assert(comparisons.some((line) => line.includes("a.length === 0")))
  assert(comparisons.some((line) => line.includes("digestA.byteLength !== digestB.byteLength")))
})

Deno.test("deriveSecret — matches an HKDF-SHA-256 computed independently with openssl", async () => {
  // openssl kdf -keylen 32 -kdfopt digest:SHA256 -kdfopt key:<32 x k>
  //   -kdfopt salt:spy4x.derive-secret.v1 -kdfopt info:label HKDF
  const expected = "460cf40d9df52c942d273cc0575cfb484d058efd57cfc91fe3bf989ff605300d"
  assertEquals(await deriveSecret("k".repeat(32), "label"), expected)
})

Deno.test("deriveSecret — differs from the HMAC of the label a signed cookie would carry", async () => {
  // printf 'label' | openssl dgst -sha256 -hmac "<32 x k>"
  const cookieSignature = "49c63fd6abff65aae8b15e4b926b2ffa1e629d9ded54af82b9388746ff3e87cd"
  assertFalse(await deriveSecret("k".repeat(32), "label") === cookieSignature)
})

Deno.test("deriveSecret — different labels and different secrets give different values", async () => {
  const a = await deriveSecret(SECRET, "cookie")
  assertFalse(a === await deriveSecret(SECRET, "csrf"))
  assertFalse(a === await deriveSecret(OTHER_SECRET, "cookie"))
})

Deno.test("deriveSecret — refuses an unusable secret and an empty label", async () => {
  const error = await assertRejects(() => deriveSecret("short", "cookie"), Error)
  assertEquals((error as TokenError).code, TokenErrorCode.InvalidSecret)
  await assertRejects(() => deriveSecret(SECRET, ""), TypeError)
})
