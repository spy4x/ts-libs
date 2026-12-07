// Tests for token auth. The two behaviours that matter: a token is compared in
// constant time, and a token never reaches a log line.

import { assert, assertEquals, assertNotMatch, assertThrows } from "@std/assert"
import { describe, it } from "@std/testing/bdd"
import { crypto as stdCrypto } from "@std/crypto/crypto"
import { constantTimeEqualsText } from "@spy4x/platform/tokens"
import {
  bearerTokenFromEnv,
  bearerTokenFromHeaders,
  constantTimeEquals,
  createTokenVerifier,
  formatLogLine,
  REDACTED_TOKEN,
  redactor,
} from "./bearer-auth.ts"

/** An obviously-fake bearer token used across this suite. */
const FAKE_TOKEN = "not-a-real-token"

/** A different token of the same length as {@link FAKE_TOKEN}, for the auth tests. */
const FAKE_TOKEN_WRONG = "not-a-fake-token"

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

describe("constantTimeEquals", () => {
  it("accepts two equal tokens", async () => {
    assertEquals(await constantTimeEquals(FAKE_TOKEN, FAKE_TOKEN), true)
  })

  it("rejects an equal-length wrong token", async () => {
    assertEquals(FAKE_TOKEN.length, FAKE_TOKEN_WRONG.length)
    assertEquals(await constantTimeEquals(FAKE_TOKEN_WRONG, FAKE_TOKEN), false)
  })

  it("rejects tokens of different lengths without throwing", async () => {
    assertEquals(await constantTimeEquals("short", FAKE_TOKEN), false)
    assertEquals(await constantTimeEquals(FAKE_TOKEN, "short"), false)
  })

  it("rejects a shared prefix of any length", async () => {
    for (let length = 1; length < FAKE_TOKEN.length; length += 1) {
      assertEquals(await constantTimeEquals(FAKE_TOKEN.slice(0, length), FAKE_TOKEN), false)
    }
  })

  it("digests both sides on every call, whatever the input length", async () => {
    const { algorithms, inputs } = await recordDigests(() => [
      constantTimeEquals("short", FAKE_TOKEN),
      constantTimeEquals(FAKE_TOKEN, "x".repeat(200)),
    ])

    assertEquals(algorithms, Array(4).fill("SHA-256"))
    assertEquals(inputs, [5, FAKE_TOKEN.length, FAKE_TOKEN.length, 200])
  })

  it("rejects an empty presented token and an empty configured token", async () => {
    assertEquals(await constantTimeEquals("", FAKE_TOKEN), false)
    assertEquals(await constantTimeEquals(FAKE_TOKEN, ""), false)
  })

  it("agrees with platform/tokens' constantTimeEqualsText on every input", async () => {
    // Behaviour proof that the deprecated alias and its home give the same answer,
    // rather than reading the alias's source: a table wide enough to catch a
    // reintroduced difference (empty, equal, prefix, different lengths, unicode).
    const cases: Array<[string, string]> = [
      ["", ""],
      ["", FAKE_TOKEN],
      [FAKE_TOKEN, ""],
      [FAKE_TOKEN, FAKE_TOKEN],
      [FAKE_TOKEN, FAKE_TOKEN_WRONG],
      [FAKE_TOKEN.slice(0, 3), FAKE_TOKEN],
      ["short", FAKE_TOKEN],
      [FAKE_TOKEN, "x".repeat(200)],
      ["café-token-é", "café-token-é"],
      ["café-token-é", "cafe-token-e"],
    ]
    for (const [a, b] of cases) {
      assertEquals(
        await constantTimeEquals(a, b),
        await constantTimeEqualsText(a, b),
        `constantTimeEquals and constantTimeEqualsText disagree on ${JSON.stringify([a, b])}`,
      )
    }
  })
})

describe("createTokenVerifier", () => {
  it("accepts the configured token", async () => {
    const verifier = createTokenVerifier(FAKE_TOKEN)
    assertEquals(await verifier.verify(FAKE_TOKEN), true)
  })

  it("rejects an equal-length wrong token", async () => {
    const verifier = createTokenVerifier(FAKE_TOKEN)
    assertEquals(await verifier.verify(FAKE_TOKEN_WRONG), false)
  })

  it("rejects the empty token", async () => {
    const verifier = createTokenVerifier(FAKE_TOKEN)
    assertEquals(await verifier.verify(""), false)
  })

  it("never compares the plaintext on the production path", async () => {
    // The verifier used to pre-digest the configured token once and digest only the
    // presented one, which made the number of digest calls depend on the secret rather
    // than on the request. Both sides are now hashed per call, so this counts 2 per
    // verification and a short presented token cannot skip the digest.
    // `verifySync` does precompute, safely: its per-call work depends only on the presented
    // token, so the count no longer follows the secret.
    //
    // What this establishes, exactly: **which** values reach `crypto.subtle.digest` and how
    // many times — the presented value and the configured token, always both, whatever the
    // presented length. It does **not** establish comparison safety. A comparison of the
    // two digests that is behaviourally equivalent on a digested 32-byte input passes it,
    // and one such comparison is not constant time:
    //
    //   const [p, e] = [await digest(presented), await digest(expected)]
    //   return new TextDecoder().decode(p) === new TextDecoder().decode(e)   // green here
    //
    // Measured: that mutant leaves this file green, 6 passed (26 steps) / 0 failed. Equal
    // bytes decode to equal strings, so no input can separate it from a byte-wise
    // comparison — the two are observationally identical from outside
    // `constantTimeEquals`, and timing is not measurable on a shared runner. So the
    // constant-time property rests on `@std/crypto`'s `timingSafeEqual`, named in
    // `bearer-auth.ts:54`, and two things carry the safety this test cannot: that call, and
    // digesting both sides first — a leak from a non-constant-time comparison is then a
    // leak of SHA-256 output, not of token bytes. The counting assertions below pin the
    // second half of that; nothing in this suite pins the first.
    const { algorithms, inputs } = await recordDigests(() => [
      createTokenVerifier(FAKE_TOKEN).verify("ab"),
    ])

    assertEquals(algorithms, ["SHA-256", "SHA-256"])
    assertEquals(inputs, [2, FAKE_TOKEN.length])
  })

  it("digests the configured token per call rather than once at construction", async () => {
    // The same production-path property on the axis that a pre-digested secret would show
    // up on: three verifications must be three digest pairs, in order, not one pair and
    // then presented-only digests.
    const { inputs } = await recordDigests(() => [
      createTokenVerifier(FAKE_TOKEN).verify("ab"),
      createTokenVerifier(FAKE_TOKEN).verify("abc"),
      createTokenVerifier(FAKE_TOKEN).verify(FAKE_TOKEN_WRONG),
    ])

    assertEquals(inputs, [
      2,
      FAKE_TOKEN.length,
      3,
      FAKE_TOKEN.length,
      FAKE_TOKEN_WRONG.length,
      FAKE_TOKEN.length,
    ])
  })

  it("refuses to be built from an empty secret rather than failing open", () => {
    let thrown: unknown
    try {
      createTokenVerifier("")
    } catch (error) {
      thrown = error
    }
    assert(thrown instanceof Error)
    assert((thrown as Error).message.includes("fail open"))
  })
})

describe("createTokenVerifier verifySync", () => {
  it("accepts the exact configured token", () => {
    assertEquals(createTokenVerifier(FAKE_TOKEN).verifySync(FAKE_TOKEN), true)
  })

  it("refuses an equal-length wrong token", () => {
    assertEquals(createTokenVerifier(FAKE_TOKEN).verifySync(FAKE_TOKEN_WRONG), false)
  })

  it("refuses every prefix of the configured token", () => {
    const verifier = createTokenVerifier(FAKE_TOKEN)
    for (let length = 1; length < FAKE_TOKEN.length; length += 1) {
      assertEquals(verifier.verifySync(FAKE_TOKEN.slice(0, length)), false)
    }
  })

  it("refuses a token that extends the configured one", () => {
    assertEquals(createTokenVerifier(FAKE_TOKEN).verifySync(`${FAKE_TOKEN}x`), false)
  })

  it("refuses the empty token", () => {
    assertEquals(createTokenVerifier(FAKE_TOKEN).verifySync(""), false)
  })

  it("returns a plain boolean, not a promise", () => {
    const verifier = createTokenVerifier(FAKE_TOKEN)
    assertEquals(typeof verifier.verifySync(FAKE_TOKEN), "boolean")
    assertEquals(typeof verifier.verifySync(FAKE_TOKEN_WRONG), "boolean")
  })

  it("agrees with the async verify on every input", async () => {
    const verifier = createTokenVerifier(FAKE_TOKEN)
    for (const presented of ["", "ab", FAKE_TOKEN, FAKE_TOKEN_WRONG, `${FAKE_TOKEN}x`]) {
      assertEquals(verifier.verifySync(presented), await verifier.verify(presented), presented)
    }
  })

  it("digests the configured token once and each presented token once", () => {
    // The work per call depends only on the presented token, which the client already knows,
    // so precomputing the configured digest is safe. A raw `===` would skip every digest.
    const realDigestSync = stdCrypto.subtle.digestSync
    const algorithms: string[] = []
    const inputs: number[] = []
    stdCrypto.subtle.digestSync = ((algorithm, data) => {
      algorithms.push(String(algorithm))
      inputs.push(new Uint8Array(data as ArrayBuffer).byteLength)
      return realDigestSync.call(stdCrypto.subtle, algorithm, data)
    }) as typeof realDigestSync
    try {
      const verifier = createTokenVerifier(FAKE_TOKEN)
      assertEquals(inputs, [FAKE_TOKEN.length])
      for (const presented of ["ab", FAKE_TOKEN, `${FAKE_TOKEN}x`, ""]) {
        verifier.verifySync(presented)
      }
      assertEquals(inputs, [FAKE_TOKEN.length, 2, FAKE_TOKEN.length, FAKE_TOKEN.length + 1])
      assertEquals(algorithms, ["SHA-256", "SHA-256", "SHA-256", "SHA-256"])
    } finally {
      stdCrypto.subtle.digestSync = realDigestSync
    }
  })
})

describe("bearerTokenFromHeaders", () => {
  it("reads a Bearer token", () => {
    const headers = new Headers({ Authorization: `Bearer ${FAKE_TOKEN}` })
    assertEquals(bearerTokenFromHeaders(headers), FAKE_TOKEN)
  })

  it("reads a bare token", () => {
    const headers = new Headers({ Authorization: FAKE_TOKEN })
    assertEquals(bearerTokenFromHeaders(headers), FAKE_TOKEN)
  })

  it("reads a lowercase bearer scheme", () => {
    const headers = new Headers({ Authorization: `bearer ${FAKE_TOKEN}` })
    assertEquals(bearerTokenFromHeaders(headers), FAKE_TOKEN)
  })

  it("returns undefined when the header is absent", () => {
    assertEquals(bearerTokenFromHeaders(new Headers()), undefined)
  })

  it("returns undefined for an empty header value", () => {
    assertEquals(bearerTokenFromHeaders(new Headers({ Authorization: "   " })), undefined)
  })
})

describe("bearerTokenFromEnv", () => {
  it("takes the environment as a required argument, so no import reads it", () => {
    // The one assertion that keeps a credential read out of module scope: calling it
    // without an environment is a type error and a runtime failure, never a silent read of
    // the ambient process environment. The single-argument call is made through a
    // deliberately wrong, locally declared signature — no `any`, and nothing in `src`
    // loses its types for it.
    const wrongArity = bearerTokenFromEnv as unknown as (name: string) => string
    assertThrows(() => wrongArity("MCP_BEARER_TOKEN"), TypeError)
  })

  it("reads the value of the named variable", () => {
    const env = { get: (name: string) => (name === "MCP_BEARER_TOKEN" ? FAKE_TOKEN : undefined) }
    assertEquals(bearerTokenFromEnv("MCP_BEARER_TOKEN", env), FAKE_TOKEN)
  })

  it("throws instead of returning undefined for a missing variable", () => {
    const env = { get: () => undefined }
    let thrown: unknown
    try {
      bearerTokenFromEnv("MCP_BEARER_TOKEN", env)
    } catch (error) {
      thrown = error
    }
    assert(thrown instanceof Error)
    assert((thrown as Error).message.includes("MCP_BEARER_TOKEN is not set"))
  })

  it("throws for an empty variable", () => {
    const env = { get: () => "" }
    let thrown: unknown
    try {
      bearerTokenFromEnv("MCP_BEARER_TOKEN", env)
    } catch (error) {
      thrown = error
    }
    assert(thrown instanceof Error)
  })

  it("refuses a token shorter than 16 characters without echoing it", () => {
    const short = "a".repeat(15)
    const env = { get: () => short }
    const error = assertThrows(() => bearerTokenFromEnv("MCP_BEARER_TOKEN", env), Error)
    assert(error.message.includes("MCP_BEARER_TOKEN"))
    assert(!error.message.includes(short))
    assertEquals(bearerTokenFromEnv("MCP_BEARER_TOKEN", { get: () => "a".repeat(16) }).length, 16)
  })
})

describe("redactor", () => {
  it("replaces every occurrence of a known secret", () => {
    const redact = redactor([FAKE_TOKEN])
    assertEquals(
      redact(`a ${FAKE_TOKEN} b ${FAKE_TOKEN}`),
      `a ${REDACTED_TOKEN} b ${REDACTED_TOKEN}`,
    )
  })

  it("leaves an unrelated line untouched", () => {
    const redact = redactor([FAKE_TOKEN])
    assertEquals(redact("nothing sensitive here"), "nothing sensitive here")
  })

  it("ignores undefined and empty secrets", () => {
    const redact = redactor([undefined, ""])
    assertEquals(redact("plain text"), "plain text")
  })

  it("skips a secret of 1 to 3 characters, so the line stays readable", () => {
    assertEquals(redactor(["p"])("caldav-mcp stopped"), "caldav-mcp stopped")
    assertEquals(redactor(["123"])("pin 123"), "pin 123")
  })

  it("replaces a secret of 4 characters or more everywhere it appears", () => {
    assertEquals(
      redactor(["1234"])("a 1234 b 1234"),
      `a ${REDACTED_TOKEN} b ${REDACTED_TOKEN}`,
    )
    assertEquals(redactor(["hunter2"])("password hunter2"), `password ${REDACTED_TOKEN}`)
  })

  it("redacts several secrets in one line", () => {
    const redact = redactor([FAKE_TOKEN, FAKE_TOKEN_WRONG])
    const line = redact(`${FAKE_TOKEN} and ${FAKE_TOKEN_WRONG}`)
    assertNotMatch(line, new RegExp(FAKE_TOKEN))
    assertNotMatch(line, new RegExp(FAKE_TOKEN_WRONG))
  })

  it("covers partially overlapping secrets in either order (#1084)", () => {
    const left = "abcde"
    const right = "defg"
    for (const secrets of [[left, right], [right, left]]) {
      assertEquals(redactor(secrets)("token abcdefg end"), `token ${REDACTED_TOKEN} end`)
    }
    assertEquals(redactor(["defghi", left])("abcdefghi"), REDACTED_TOKEN)
  })

  it("covers nested matches even when they start at the same position", () => {
    assertEquals(
      redactor(["bcde", "abcdef", "abcd"])("token abcdef end"),
      `token ${REDACTED_TOKEN} end`,
    )
  })

  it("puts a chain of overlapping matches behind one marker", () => {
    assertEquals(
      redactor(["ghij", "abcd", "defg"])("before abcdefghij after"),
      `before ${REDACTED_TOKEN} after`,
    )
  })

  it("covers overlapping occurrences of the same secret", () => {
    assertEquals(redactor(["ababa"])("abababa"), REDACTED_TOKEN)
  })

  it("keeps a separate marker for each adjacent occurrence", () => {
    assertEquals(
      redactor(["abcd", "wxyz"])("abcdabcdwxyz"),
      REDACTED_TOKEN.repeat(3),
    )
  })

  it("matches case-sensitive literal text, including punctuation and Unicode", () => {
    assertEquals(redactor(["[é]."])("[é]. [É]. [é]x"), `${REDACTED_TOKEN} [É]. [é]x`)
  })

  it("redacts marker text in the input without rescanning inserted markers", () => {
    assertEquals(
      redactor(["REDACTED", "fake-credential", "N>tail"])("REDACTED fake-credentialtail"),
      `${REDACTED_TOKEN} ${REDACTED_TOKEN}tail`,
    )
  })
})

describe("formatLogLine", () => {
  it("covers the full region of overlapping secrets in the formatted message", () => {
    assertEquals(
      formatLogLine("warn", "Auth failed: abcdefg", ["abcd", "defg"]),
      `[WARN] Auth failed: ${REDACTED_TOKEN}`,
    )
  })

  it("prefixes the level in upper case and redacts the token", () => {
    const line = formatLogLine("warn", `Auth failed: Authorization="Bearer ${FAKE_TOKEN}"`, [
      FAKE_TOKEN,
    ])
    assertEquals(line, `[WARN] Auth failed: Authorization="Bearer ${REDACTED_TOKEN}"`)
  })

  it("emits no token for a line that interpolates the header, the api key and a query value", () => {
    const line = formatLogLine(
      "debug",
      `Auth failed: Authorization="${FAKE_TOKEN}" X-Api-Key="${FAKE_TOKEN}" query="${FAKE_TOKEN}"`,
      [FAKE_TOKEN],
    )
    assertNotMatch(line, new RegExp(FAKE_TOKEN))
    assertEquals(line.split(REDACTED_TOKEN).length - 1, 3)
  })
})
