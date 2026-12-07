import { assert, assertEquals, assertThrows } from "@std/assert"
import { describe, it } from "@std/testing/bdd"
import {
  createTwelveDataPrices,
  type PriceErrorCode,
  type SecurityPrice,
  type SecurityPriceResult,
} from "./security-prices.ts"

// Replies follow Twelve Data's live answers of 2026-12-08: `/eod?symbol=AAPL` with the demo key,
// the same on a Sunday (HTTP 400) and with a bad key (HTTP 401).

const KEY = "SECRETKEY123"
const BODY_MARKER = "BODYMARKER"

const AAPL = {
  symbol: "AAPL",
  exchange: "NASDAQ",
  mic_code: "XNGS",
  currency: "USD",
  datetime: "2026-12-04",
  timestamp: 1796667000,
  close: "345.87000",
}

/** A JSON reply. */
const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })

/** Twelve Data's error body, carrying a marker no error message may repeat. */
const errorBody = (code: number) => ({
  code,
  message: `${BODY_MARKER} No data is available on the specified date.`,
  status: "error",
})

interface Call {
  url: URL
  headers: Headers
  redirect: RequestRedirect | undefined
}

/** A fetch stub that records each call and answers it with `respond()`. */
const stub = (respond: () => Response | Promise<Response>) => {
  const calls: Call[] = []
  const fetcher = ((input: RequestInfo | URL, init: RequestInit = {}) => {
    calls.push({
      url: new URL(String(input)),
      headers: new Headers(init.headers),
      redirect: init.redirect,
    })
    return Promise.resolve().then(respond)
  }) as typeof fetch
  return { calls, fetcher }
}

/** A client answering every call with `respond()`. */
const client = (respond: () => Response | Promise<Response>, timeoutMs?: number) => {
  const { calls, fetcher } = stub(respond)
  return { calls, prices: createTwelveDataPrices({ apiKey: KEY, fetch: fetcher, timeoutMs }) }
}

const output = (result: SecurityPriceResult): SecurityPrice => {
  assert(result.success, `expected success, got ${JSON.stringify(result.error)}`)
  return result.output
}

/** Asserts the failure's code and that its message holds no URL, key or reply body. */
const failed = (result: SecurityPriceResult, code: PriceErrorCode, status?: number) => {
  assert(!result.success, `expected ${code}, got ${JSON.stringify(result.output)}`)
  assertEquals(result.error.code, code)
  assertEquals(result.error.source, "twelvedata")
  assertEquals(result.error.status, status)
  for (const secret of [KEY, "twelvedata.com", "http://", "https://", BODY_MARKER]) {
    assert(!result.error.message.includes(secret), `message leaks ${secret}`)
  }
}

describe("createTwelveDataPrices", () => {
  it("asks /eod with the key only in the Authorization header and returns the close as sent", async () => {
    const { calls, prices } = client(() => json({ ...AAPL, currency: "usd" }))

    const price = output(await prices.endOfDay("AAPL"))

    assertEquals(price, {
      symbol: "AAPL",
      exchange: "NASDAQ",
      mic: "XNGS",
      currency: "USD",
      date: "2026-12-04",
      close: "345.87000",
      source: "twelvedata",
    })
    assertEquals(prices.id, "twelvedata")
    assertEquals(calls.length, 1)
    assertEquals(calls[0].url.origin + calls[0].url.pathname, "https://api.twelvedata.com/eod")
    assertEquals(Object.fromEntries(calls[0].url.searchParams), { symbol: "AAPL" })
    assert(!calls[0].url.href.includes(KEY), "the key is in the URL")
    assertEquals(calls[0].headers.get("authorization"), `apikey ${KEY}`)
    assertEquals(calls[0].redirect, "manual")
  })

  it("sends the exchange and the date asked, and accepts the close of that date", async () => {
    const { calls, prices } = client(() =>
      json({ ...AAPL, symbol: "VOD", exchange: "London Stock Exchange", datetime: "2026-12-03" })
    )

    const price = output(
      await prices.endOfDay("vod", { exchange: "London Stock Exchange", date: "2026-12-03" }),
    )

    assertEquals([price.symbol, price.date], ["VOD", "2026-12-03"])
    assertEquals(Object.fromEntries(calls[0].url.searchParams), {
      symbol: "vod",
      exchange: "London Stock Exchange",
      date: "2026-12-03",
    })
  })

  it("refuses a malformed symbol, exchange or date without sending a request", async () => {
    const { calls, prices } = client(() => json(AAPL))
    const asks: Array<[string, { exchange?: string; date?: string }?]> = [
      [""],
      [" AAPL"],
      ["-AAPL"],
      ["AAPL?apikey=x"],
      ["A".repeat(33)],
      [7 as unknown as string],
      ["AAPL", { exchange: "" }],
      ["AAPL", { exchange: "NAS/DAQ" }],
      ["AAPL", { exchange: "N".repeat(33) }],
      ["AAPL", { date: "2026-02-30" }],
      ["AAPL", { date: "2026-12-4" }],
      ["AAPL", null as unknown as { date?: string }],
    ]
    for (const [symbol, options] of asks) {
      failed(await prices.endOfDay(symbol, options), "invalid-request")
    }
    assertEquals(calls.length, 0)
  })

  it("sends a symbol of 32 characters, with dots, colons and dashes", async () => {
    const symbol = `BRK.B:X_${"a-".repeat(12)}`
    assertEquals(symbol.length, 32)
    output(await client(() => json({ ...AAPL, symbol })).prices.endOfDay(symbol))
  })

  it("rejects a close for another date than the one asked, or a reply date that is no date", async () => {
    failed(
      await client(() => json(AAPL)).prices.endOfDay("AAPL", { date: "2026-12-03" }),
      "invalid-reply",
    )
    failed(
      await client(() => json({ ...AAPL, datetime: "2026-12-04 16:00:00" })).prices.endOfDay(
        "AAPL",
      ),
      "invalid-reply",
    )
  })

  it("rejects a reply for another symbol, comparing without case", async () => {
    failed(await client(() => json(AAPL)).prices.endOfDay("MSFT"), "invalid-reply")
    output(await client(() => json({ ...AAPL, symbol: "aapl" })).prices.endOfDay("AAPL"))
  })

  it("rejects a close that is not a plain positive decimal", async () => {
    for (const close of ["0", "0.000", "-1", "1e3", "", "1.", ".5", "1,5", 345.87]) {
      failed(await client(() => json({ ...AAPL, close })).prices.endOfDay("AAPL"), "invalid-reply")
    }
  })

  it("turns a close in pence, cents or agorot into the major currency by moving the point", async () => {
    const cases: Array<[string, string, string, string]> = [
      ["GBp", "1234.5", "GBP", "12.345"],
      ["GBX", "5", "GBP", "0.05"],
      ["ZAc", "12", "ZAR", "0.12"],
      ["ILA", "0012.30", "ILS", "0.1230"],
    ]
    for (const [currency, close, major, converted] of cases) {
      const price = output(
        await client(() => json({ ...AAPL, currency, close })).prices.endOfDay("AAPL"),
      )
      assertEquals([price.currency, price.close], [major, converted])
    }
  })

  it("rejects a currency that is not three letters", async () => {
    for (const currency of ["US", "USDT", "U$D", "", "GBp "]) {
      failed(
        await client(() => json({ ...AAPL, currency })).prices.endOfDay("AAPL"),
        "invalid-reply",
      )
    }
  })

  it("rejects a reply missing a field", async () => {
    const { mic_code: _, ...noMic } = AAPL
    failed(await client(() => json(noMic)).prices.endOfDay("AAPL"), "invalid-reply")
  })

  it("maps an error status, sent as HTTP or in an error body with HTTP 200", async () => {
    const cases: Array<[number, PriceErrorCode]> = [
      [400, "not-found"],
      [404, "not-found"],
      [401, "unauthorized"],
      [403, "plan-limit"],
      [429, "rate-limited"],
      [500, "unavailable"],
      [503, "unavailable"],
      [418, "http-error"],
    ]
    for (const [status, code] of cases) {
      failed(
        await client(() => json(errorBody(status), status)).prices.endOfDay("AAPL"),
        code,
        status,
      )
      failed(await client(() => json(errorBody(status))).prices.endOfDay("AAPL"), code, status)
    }
    failed(
      await client(() => new Response(`${BODY_MARKER} gateway`, { status: 502 })).prices
        .endOfDay("AAPL"),
      "unavailable",
      502,
    )
  })

  it("reports a redirect, an oversized or non-JSON reply, a timeout and a network throw", async () => {
    failed(
      await client(() =>
        new Response(null, {
          status: 302,
          headers: { location: `https://evil.example/?apikey=${KEY}` },
        })
      ).prices.endOfDay("AAPL"),
      "redirected",
    )
    failed(
      await client(() => new Response(`"${BODY_MARKER}${"x".repeat(300 * 1024)}"`)).prices
        .endOfDay("AAPL"),
      "invalid-reply",
    )
    failed(
      await client(() => new Response(`${BODY_MARKER} <html>`)).prices.endOfDay("AAPL"),
      "invalid-reply",
    )
    failed(
      await client(() => new Promise<Response>(() => {}), 20).prices.endOfDay("AAPL"),
      "timeout",
    )
    failed(
      await client(() => {
        throw new TypeError(
          `error sending request for url (https://api.twelvedata.com/eod?apikey=${KEY})`,
        )
      }).prices.endOfDay("AAPL"),
      "network-error",
    )
  })

  it("refuses a malformed key or option at creation, naming the option and not the key", () => {
    for (const apiKey of ["has space", "", "ключ", "tab\tkey", undefined]) {
      const error = assertThrows(
        () => createTwelveDataPrices({ apiKey: apiKey as string }),
        TypeError,
        "apiKey",
      )
      assert(apiKey === undefined || apiKey === "" || !error.message.includes(apiKey))
    }
    assertThrows(
      () => createTwelveDataPrices({ apiKey: KEY, timeoutMs: 0 }),
      TypeError,
      "timeoutMs",
    )
    assertThrows(
      () => createTwelveDataPrices(null as unknown as { apiKey: string }),
      TypeError,
      "options",
    )
  })
})
