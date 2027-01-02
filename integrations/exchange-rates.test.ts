import { assert, assertEquals, assertThrows } from "@std/assert"
import { describe, it } from "@std/testing/bdd"
import { FakeTime } from "@std/testing/time"
import { withProperties } from "@integration-testing"
import {
  createCoinGeckoRates,
  createExchangeRateApiRates,
  createFrankfurterRates,
  type ExchangeRateSource,
  type RatesResult,
  withFallback,
} from "./exchange-rates.ts"

// Every reply below is a file in `fixtures/`: recorded from the live API, except exchangerate-api's
// success, `no-data-available` and `invalid-key` replies, built from its documented shapes.

const KEY = "a1b2c3d4e5f6a7b8c9d0e1f2"
const CG_KEY = "CG-demoKeyExample0123456"

/** The text of a recorded reply. */
const fixture = (path: string): Promise<string> =>
  Deno.readTextFile(new URL(`./fixtures/${path}`, import.meta.url))

/** A recorded reply as the server sent it. */
const recorded = async (path: string, status = 200): Promise<Response> =>
  new Response(await fixture(path), {
    status,
    headers: { "content-type": "application/json" },
  })

interface Call {
  url: URL
  headers: Headers
  redirect: RequestRedirect | undefined
}

/** A fetch stub that records each call and answers it with `respond(url, callIndex)`. */
const stub = (respond: (url: URL, index: number) => Response | Promise<Response>) => {
  const calls: Call[] = []
  const fetcher = ((input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = new URL(String(input))
    calls.push({ url, headers: new Headers(init.headers), redirect: init.redirect })
    return Promise.resolve().then(() => respond(url, calls.length - 1))
  }) as typeof fetch
  return { calls, fetcher }
}

const output = (result: RatesResult) => {
  assert(result.success, `expected success, got ${JSON.stringify(result.error)}`)
  return result.output
}

describe("createFrankfurterRates", () => {
  it("returns a Saturday request's rates dated the Friday before", async () => {
    const { calls, fetcher } = stub(() => recorded("frankfurter/saturday-ecb.json"))
    const source = createFrankfurterRates({ providers: ["ECB"], fetch: fetcher })

    const { rates, missing } = output(
      await source.daily("2026-10-31", "EUR", ["USD", "GBP", "JPY"]),
    )

    assertEquals(missing, [])
    assertEquals(rates.map((rate) => [rate.quote, rate.rate, rate.date]), [
      ["GBP", "0.8338", "2026-10-30"],
      ["JPY", "175.68", "2026-10-30"],
      ["USD", "1.1172", "2026-10-30"],
    ])
    assertEquals(rates[0].source, "frankfurter:ECB")
    assertEquals(source.id, "frankfurter:ECB")
    assertEquals(calls.length, 1)
    assertEquals(
      calls[0].url.origin + calls[0].url.pathname,
      "https://api.frankfurter.dev/v2/rates",
    )
    assertEquals(Object.fromEntries(calls[0].url.searchParams), {
      date: "2026-10-31",
      base: "EUR",
      quotes: "USD,GBP,JPY",
      providers: "ECB",
    })
  })

  it("turns a rate of 1.2907e-5 and one below 1e-6 into plain decimal strings", async () => {
    const replies = ["frankfurter/usd-btc-eth.json", "frankfurter/vnd-btc-usd.json"]
    const { fetcher } = stub((_url, index) => recorded(replies[index]))
    const source = createFrankfurterRates({ fetch: fetcher })

    const usd = output(await source.daily("2026-10-30", "USD", ["BTC", "ETH"]))
    const vnd = output(await source.daily("2026-10-30", "VND", ["BTC", "USD"]))

    assertEquals(usd.rates.map((rate) => rate.rate), ["0.000012907", "0.00044734"])
    assertEquals(vnd.rates.map((rate) => rate.rate), ["0.00000000050112", "0.000038826"])
    assertEquals(usd.rates[0].source, "frankfurter")
  })

  it("writes rates past 1e21 as digits and keeps only finite rates above zero", async () => {
    const { fetcher } = stub(() =>
      new Response(
        `[{"date":"2026-10-30","base":"EUR","quote":"AAA","rate":1.5e21},
          {"date":"2026-10-30","base":"EUR","quote":"BBB","rate":0},
          {"date":"2026-10-30","base":"EUR","quote":"CCC","rate":-1.2},
          {"date":"2026-10-30","base":"EUR","quote":"DDD","rate":"1.2"},
          {"date":"2026-10-30","base":"EUR","quote":"EEE","rate":1e999}]`,
      )
    )
    const source = createFrankfurterRates({ fetch: fetcher })

    const day = output(await source.daily("2026-10-30", "EUR", ["AAA", "BBB", "CCC", "DDD", "EEE"]))

    assertEquals(day.rates.map((rate) => [rate.quote, rate.rate]), [
      ["AAA", "1500000000000000000000"],
    ])
    assertEquals(day.missing, ["BBB", "CCC", "DDD", "EEE"])
  })

  it("lists a quote Frankfurter does not know as missing and asks again for the rest", async () => {
    const replies = [
      () => recorded("frankfurter/invalid-currency.json", 422),
      () => recorded("frankfurter/ecb-lacks-vnd-aed.json"),
    ]
    const { calls, fetcher } = stub((_url, index) => replies[index]())
    const source = createFrankfurterRates({ providers: ["ECB"], fetch: fetcher })

    const day = output(await source.daily("2026-10-31", "EUR", ["USD", "XXX", "VND", "AED"]))

    assertEquals(calls.map((call) => call.url.searchParams.get("quotes")), [
      "USD,XXX,VND,AED",
      "USD,VND,AED",
    ])
    assertEquals(day.rates.map((rate) => rate.quote), ["USD"])
    assertEquals(day.missing, ["XXX", "VND", "AED"])
  })

  it("lists every quote as missing for a base it does not know or a day with no rates", async () => {
    const replies = [
      () => recorded("frankfurter/invalid-currency.json", 422),
      () => recorded("frankfurter/no-rates.json"),
    ]
    const { calls, fetcher } = stub((_url, index) => replies[index]())
    const source = createFrankfurterRates({ fetch: fetcher })

    const unknownBase = output(await source.daily("2026-10-30", "XXX", ["USD"]))
    const future = output(await source.daily("2030-01-01", "EUR", ["USD"]))

    assertEquals(calls.length, 2)
    assertEquals(unknownBase, { rates: [], missing: ["USD"] })
    assertEquals(future, { rates: [], missing: ["USD"] })
  })

  it("lists every currency one refusal names as missing and asks again for the rest", async () => {
    const replies = [
      () => recorded("frankfurter/invalid-currencies.json", 422),
      () => recorded("frankfurter/ecb-lacks-vnd-aed.json"),
    ]
    const { calls, fetcher } = stub((_url, index) => replies[index]())
    const source = createFrankfurterRates({ providers: ["ECB"], fetch: fetcher })

    const day = output(await source.daily("2026-10-30", "EUR", ["USD", "DOGE", "ADA"]))

    assertEquals(calls.map((call) => call.url.searchParams.get("quotes")), ["USD,DOGE,ADA", "USD"])
    assertEquals(day.rates.map((rate) => rate.quote), ["USD"])
    assertEquals(day.missing, ["DOGE", "ADA"])
  })

  it("lists every quote as missing when one refusal names the base and a quote", async () => {
    const { calls, fetcher } = stub(() => recorded("frankfurter/invalid-base-and-quote.json", 422))
    const source = createFrankfurterRates({ fetch: fetcher })

    const day = output(await source.daily("2026-10-30", "XXX", ["USD", "YYY"]))

    assertEquals(calls.length, 1)
    assertEquals(day, { rates: [], missing: ["USD", "YYY"] })
  })

  it("calls a self-hosted Frankfurter at its baseUrl", async () => {
    const { calls, fetcher } = stub(() => recorded("frankfurter/no-rates.json"))
    const source = createFrankfurterRates({
      baseUrl: "https://rates.example.com/fx/",
      fetch: fetcher,
    })

    await source.daily("2026-10-30", "EUR", ["USD"])

    assertEquals(
      calls[0].url.origin + calls[0].url.pathname,
      "https://rates.example.com/fx/v2/rates",
    )
  })

  it("refuses a date or code it cannot ask for, without a call", async () => {
    const { calls, fetcher } = stub(() => recorded("frankfurter/no-rates.json"))
    const source = createFrankfurterRates({ fetch: fetcher })

    for (
      const [date, base, quotes] of [
        ["2026-02-30", "EUR", ["USD"]],
        ["30-10-2026", "EUR", ["USD"]],
        ["2026-10-30", "eur", ["USD"]],
        ["2026-10-30", "EUR", ["US D"]],
      ] as const
    ) {
      const result = await source.daily(date, base, quotes)
      assertEquals(result.success ? null : result.error.code, "invalid-request")
    }
    assertEquals(calls.length, 0)
  })

  it("reports a server error as unavailable, with its status", async () => {
    const { fetcher } = stub(() => new Response("<html>bad gateway</html>", { status: 502 }))
    const source = createFrankfurterRates({ fetch: fetcher })

    const result = await source.daily("2026-10-30", "EUR", ["USD"])

    assertEquals(result.error, {
      source: "frankfurter",
      code: "unavailable",
      message: "the server answered HTTP 502",
      status: 502,
    })
  })

  it("refuses malformed options at creation", () => {
    assertThrows(() => createFrankfurterRates({ baseUrl: "ftp://rates.example.com" }), TypeError)
    assertThrows(
      () => createFrankfurterRates({ baseUrl: "https://u:p@rates.example.com" }),
      TypeError,
    )
    assertThrows(() => createFrankfurterRates({ providers: [] }), TypeError)
    assertThrows(() => createFrankfurterRates({ timeoutMs: 0 }), TypeError)
  })
})

describe("createFrankfurterRates timeSeries", () => {
  /** `first`, then made-up codes up to 1000 quotes, so each request covers two days (2000 / 1000). */
  const thousandQuotes = (...first: string[]) => [
    ...first,
    ...Array.from(
      { length: 1000 - first.length },
      (_, index) => `Q${String(index).padStart(3, "0")}`,
    ),
  ]

  it("returns each day's rates in the order asked, starting with the Friday before a Saturday", async () => {
    const { calls, fetcher } = stub(() =>
      recorded("frankfurter/range-saturday-to-tuesday-ecb.json")
    )
    const source = createFrankfurterRates({ providers: ["ECB"], fetch: fetcher })

    const range = output(await source.timeSeries("2026-10-31", "2026-11-03", "USD", ["GBP", "EUR"]))

    assertEquals(range.rates.map((rate) => [rate.date, rate.quote, rate.rate]), [
      ["2026-10-30", "GBP", "0.74633"],
      ["2026-10-30", "EUR", "0.89509"],
      ["2026-11-02", "GBP", "0.74519"],
      ["2026-11-02", "EUR", "0.89158"],
      ["2026-11-03", "GBP", "0.74567"],
      ["2026-11-03", "EUR", "0.89453"],
    ])
    assertEquals(range.missing, [])
    assertEquals(range.rates[0].source, "frankfurter:ECB")
    assertEquals(calls.length, 1)
    assertEquals(
      calls[0].url.origin + calls[0].url.pathname,
      "https://api.frankfurter.dev/v2/rates",
    )
    assertEquals(Object.fromEntries(calls[0].url.searchParams), {
      from: "2026-10-31",
      to: "2026-11-03",
      base: "USD",
      quotes: "GBP,EUR",
      providers: "ECB",
    })
  })

  it("splits a long range into requests and keeps one rate of the day both replies hold", async () => {
    const replies = [
      "frankfurter/range-friday-saturday-ecb.json",
      "frankfurter/range-sunday-monday-ecb.json",
    ]
    const { calls, fetcher } = stub((_url, index) => recorded(replies[index]))
    const source = createFrankfurterRates({ providers: ["ECB"], fetch: fetcher })
    const quotes = thousandQuotes("EUR")

    const range = output(await source.timeSeries("2026-10-30", "2026-11-02", "USD", quotes))

    assertEquals(
      calls.map((call) => [call.url.searchParams.get("from"), call.url.searchParams.get("to")]),
      [
        ["2026-10-30", "2026-10-31"],
        ["2026-11-01", "2026-11-02"],
      ],
    )
    assertEquals(calls[1].url.searchParams.get("quotes"), quotes.join(","))
    assertEquals(range.rates.map((rate) => [rate.date, rate.quote, rate.rate]), [
      ["2026-10-30", "EUR", "0.89509"],
      ["2026-11-02", "EUR", "0.89158"],
    ])
    assertEquals(range.missing, quotes.slice(1))
  })

  it("keeps only finite rates above zero as plain decimals, of the base asked, up to the end", async () => {
    const { fetcher } = stub(() =>
      new Response(
        `[{"date":"2026-10-30","base":"USD","quote":"AAA","rate":5.0112e-10},
          {"date":"2026-10-30","base":"USD","quote":"BBB","rate":0},
          {"date":"2026-10-30","base":"USD","quote":"CCC","rate":-1.2},
          {"date":"2026-10-30","base":"USD","quote":"DDD","rate":"1.2"},
          {"date":"2026-10-30","base":"USD","quote":"EEE","rate":1e999},
          {"date":"2026-10-30","base":"EUR","quote":"FFF","rate":1.1},
          {"date":"2026-11-03","base":"USD","quote":"FFF","rate":1.1}]`,
      )
    )
    const source = createFrankfurterRates({ fetch: fetcher })

    const range = output(
      await source.timeSeries("2026-10-30", "2026-11-02", "USD", [
        "AAA",
        "BBB",
        "CCC",
        "DDD",
        "EEE",
        "FFF",
      ]),
    )

    assertEquals(range.rates.map((rate) => [rate.quote, rate.rate]), [["AAA", "0.00000000050112"]])
    assertEquals(range.missing, ["BBB", "CCC", "DDD", "EEE", "FFF"])
  })

  it("lists a quote Frankfurter does not know as missing and leaves it out of later requests", async () => {
    const replies = [
      () => recorded("frankfurter/invalid-currency.json", 422),
      () => recorded("frankfurter/range-friday-saturday-ecb.json"),
      () => recorded("frankfurter/range-sunday-monday-ecb.json"),
    ]
    const { calls, fetcher } = stub((_url, index) => replies[index]())
    const source = createFrankfurterRates({ providers: ["ECB"], fetch: fetcher })
    const quotes = thousandQuotes("EUR", "XXX")

    const range = output(await source.timeSeries("2026-10-30", "2026-11-02", "USD", quotes))

    const known = quotes.filter((quote) => quote !== "XXX").join(",")
    assertEquals(calls.map((call) => call.url.searchParams.get("quotes")), [
      quotes.join(","),
      known,
      known,
    ])
    assertEquals(range.rates.map((rate) => [rate.date, rate.quote]), [
      ["2026-10-30", "EUR"],
      ["2026-11-02", "EUR"],
    ])
    assert(range.missing.includes("XXX"))
  })

  it("refuses a start after the end or a malformed date, without a call", async () => {
    const { calls, fetcher } = stub(() => recorded("frankfurter/no-rates.json"))
    const source = createFrankfurterRates({ fetch: fetcher })

    for (
      const [from, to] of [
        ["2026-11-03", "2026-11-02"],
        ["2026-02-30", "2026-03-02"],
        ["2026-10-30", "2026-11-31"],
      ] as const
    ) {
      const result = await source.timeSeries(from, to, "EUR", ["USD"])
      assertEquals(result.success ? null : result.error.code, "invalid-request")
    }
    assertEquals(calls.length, 0)
  })

  it("fails the whole call when a later request fails", async () => {
    const replies = [
      () => recorded("frankfurter/range-friday-saturday-ecb.json"),
      () => new Response("<html>bad gateway</html>", { status: 502 }),
    ]
    const { calls, fetcher } = stub((_url, index) => replies[index]())
    const source = createFrankfurterRates({ fetch: fetcher })

    const result = await source.timeSeries("2026-10-30", "2026-11-02", "USD", thousandQuotes("EUR"))

    assertEquals(calls.length, 2)
    assertEquals(result.error, {
      source: "frankfurter",
      code: "unavailable",
      message: "the server answered HTTP 502",
      status: 502,
    })
  })

  it("answers no quotes with no rates and no call", async () => {
    const { calls, fetcher } = stub(() => recorded("frankfurter/no-rates.json"))
    const source = createFrankfurterRates({ fetch: fetcher })

    assertEquals(output(await source.timeSeries("2026-10-30", "2026-11-02", "EUR", [])), {
      rates: [],
      missing: [],
    })
    assertEquals(calls.length, 0)
  })
})

describe("createExchangeRateApiRates", () => {
  const latest = {
    result: "success",
    base_code: "USD",
    time_last_update_unix: 1585267200,
    conversion_rates: { EUR: 0.9013, GBP: 0, JPY: -1, CAD: "bad", AUD: 1.6 },
  }

  it("reads only requested positive rates with the latest update's UTC date", async () => {
    const { calls, fetcher } = stub(() => Response.json(latest))
    const source = createExchangeRateApiRates({ apiKey: KEY, fetch: fetcher })
    const quotes = ["EUR", "GBP", "JPY", "EUR", "XXX", "CAD", "XXX"]

    assertEquals(output(await source.latest("USD", quotes)), {
      rates: [
        { base: "USD", quote: "EUR", rate: "0.9013", date: "2020-03-27", source: source.id },
      ],
      missing: ["GBP", "JPY", "XXX", "CAD"],
    })
    assertEquals(calls.map(({ url }) => url.href), [
      `https://v6.exchangerate-api.com/v6/${KEY}/latest/USD`,
    ])
  })

  it("skips the latest request for empty or invalid inputs", async () => {
    const { calls, fetcher } = stub(() => Response.json(latest))
    const source = createExchangeRateApiRates({ apiKey: KEY, fetch: fetcher })
    assertEquals(output(await source.latest("USD", [])), { rates: [], missing: [] })
    for (const result of [await source.latest(KEY, ["EUR"]), await source.latest("USD", [KEY])]) {
      assertEquals(result.error?.code, "invalid-request")
      assert(!JSON.stringify(result).includes(KEY))
    }
    assertEquals(calls.length, 0)
  })

  it("rejects the wrong base, malformed rates and invalid latest update seconds", async () => {
    for (
      const change of [
        { base_code: KEY },
        { conversion_rates: null },
        ...[undefined, KEY, 0, -1, 1.5, 1585267200000, 1e20].map((time_last_update_unix) => ({
          time_last_update_unix,
        })),
      ]
    ) {
      const { fetcher } = stub(() => Response.json({ ...latest, ...change }))
      const source = createExchangeRateApiRates({ apiKey: KEY, fetch: fetcher })
      const result = await source.latest("USD", ["EUR"])
      assertEquals(result.error?.code, "invalid-reply")
      assert(!JSON.stringify(result).includes(KEY))
    }
  })

  it("keeps the key out of latest refusals, HTTP errors and transport failures", async () => {
    const replies = [
      Response.json({ result: "error", "error-type": "quota-reached", detail: KEY }),
      Response.json({ result: "error", "error-type": KEY }),
      new Response(KEY, { status: 503 }),
    ]
    const { fetcher } = stub((url, index) => {
      if (index === replies.length) throw new Error(url.href)
      return replies[index]
    })
    const source = createExchangeRateApiRates({ apiKey: KEY, fetch: fetcher })
    for (const code of ["quota-reached", "http-error", "unavailable", "network-error"]) {
      const result = await source.latest("USD", ["EUR"])
      assertEquals(result.error?.code, code)
      assert(!JSON.stringify(result).includes(KEY))
    }
  })

  it("never substitutes latest rates when history requires an upgrade", async () => {
    const { calls, fetcher } = stub((_url, index) =>
      index === 0
        ? Response.json({ result: "error", "error-type": "plan-upgrade-required" }, { status: 403 })
        : Response.json(latest)
    )
    const source = createExchangeRateApiRates({ apiKey: KEY, fetch: fetcher })
    const history = await source.daily("2026-10-31", "USD", ["EUR"])
    assertEquals(history.error?.code, "plan-limit")
    assertEquals(calls.length, 1)
    assertEquals(output(await source.latest("USD", ["EUR"])).rates[0].date, "2020-03-27")
  })

  it("reads a day of rates from the history endpoint", async () => {
    const { calls, fetcher } = stub(() => recorded("exchangerate-api/history-eur-2026-10-31.json"))
    const source = createExchangeRateApiRates({ apiKey: KEY, fetch: fetcher })

    const day = output(await source.daily("2026-10-31", "EUR", ["VND", "AED", "XXX"]))

    assertEquals(
      String(calls[0].url),
      `https://v6.exchangerate-api.com/v6/${KEY}/history/EUR/2026/10/31`,
    )
    assertEquals(day.rates, [
      {
        base: "EUR",
        quote: "VND",
        rate: "28790.5",
        date: "2026-10-31",
        source: "exchangerate-api",
      },
      { base: "EUR", quote: "AED", rate: "4.1046", date: "2026-10-31", source: "exchangerate-api" },
    ])
    assertEquals(day.missing, ["XXX"])
  })

  it("maps the provider's error types", async () => {
    const cases: [string, number, string | null][] = [
      ["exchangerate-api/invalid-key.json", 403, "unauthorized"],
      ["exchangerate-api/inactive-account.json", 403, "unauthorized"],
      ["exchangerate-api/no-data-available.json", 404, null],
    ]
    for (const [path, status, code] of cases) {
      const { fetcher } = stub(() => recorded(path, status))
      const source = createExchangeRateApiRates({ apiKey: KEY, fetch: fetcher })

      const result = await source.daily("2026-10-31", "EUR", ["USD"])

      if (code === null) {
        assertEquals(output(result), { rates: [], missing: ["USD"] })
      } else {
        assertEquals(
          result.success ? null : `${result.error.code} ${result.error.status}`,
          `${code} ${status}`,
        )
      }
    }
  })

  it("refuses a key that is not letters and digits, without echoing it", () => {
    const error = assertThrows(() => createExchangeRateApiRates({ apiKey: "../secret" }), TypeError)
    assert(!error.message.includes("secret"))
  })
})

describe("createCoinGeckoRates", () => {
  it("prices a coin base in each quote with one call", async () => {
    const { calls, fetcher } = stub(() => recorded("coingecko/bitcoin-2026-10-30.json"))
    const source = createCoinGeckoRates({ apiKey: CG_KEY, plan: "demo", fetch: fetcher })

    const day = output(await source.daily("2026-10-30", "BTC", ["USD", "VND", "XXX"]))

    assertEquals(calls.length, 1)
    assertEquals(
      String(calls[0].url),
      "https://api.coingecko.com/api/v3/coins/bitcoin/history?date=30-10-2026&localization=false",
    )
    assertEquals(calls[0].headers.get("x-cg-demo-api-key"), CG_KEY)
    assertEquals(day.rates, [
      {
        base: "BTC",
        quote: "USD",
        rate: "77838.81456587692",
        date: "2026-10-30",
        source: "coingecko",
      },
      {
        base: "BTC",
        quote: "VND",
        rate: "2010040435.4333348",
        date: "2026-10-30",
        source: "coingecko",
      },
    ])
    assertEquals(day.missing, ["XXX"])
  })

  it("asks a currency base's price of each coin, coin first, on the paid host", async () => {
    const { calls, fetcher } = stub((url) =>
      recorded(`coingecko/${url.pathname.split("/")[4]}-2026-10-30.json`)
    )
    const source = createCoinGeckoRates({ apiKey: CG_KEY, plan: "pro", fetch: fetcher })

    const day = output(await source.daily("2026-10-30", "USD", ["BTC", "EUR", "ETH"]))

    assertEquals(calls.map((call) => call.url.origin + call.url.pathname), [
      "https://pro-api.coingecko.com/api/v3/coins/bitcoin/history",
      "https://pro-api.coingecko.com/api/v3/coins/ethereum/history",
    ])
    assertEquals(calls[0].headers.get("x-cg-pro-api-key"), CG_KEY)
    assertEquals(calls[0].headers.get("x-cg-demo-api-key"), null)
    assertEquals(day.rates.map((rate) => [rate.base, rate.quote]), [["BTC", "USD"], ["ETH", "USD"]])
    assertEquals(day.missing, ["EUR"])
  })

  it("lists a coin CoinGecko does not know as missing", async () => {
    const { fetcher } = stub(() => recorded("coingecko/coin-not-found.json", 404))
    const source = createCoinGeckoRates({
      apiKey: CG_KEY,
      plan: "demo",
      coins: { NOPE: "nope-coin" },
      fetch: fetcher,
    })

    assertEquals(output(await source.daily("2026-10-30", "USD", ["NOPE"])), {
      rates: [],
      missing: ["NOPE"],
    })
  })

  /** A coin map of `count` coins, `C1` to `C<count>`, and its codes. */
  const manyCoins = (count: number) => {
    const codes = Array.from({ length: count }, (_, index) => `C${index + 1}`)
    return { codes, coins: Object.fromEntries(codes.map((code) => [code, code.toLowerCase()])) }
  }

  it("asks 25 coins against a currency base, one call each", async () => {
    const { codes, coins } = manyCoins(25)
    const { calls, fetcher } = stub(() => recorded("coingecko/coin-not-found.json", 404))
    const source = createCoinGeckoRates({ apiKey: CG_KEY, plan: "demo", coins, fetch: fetcher })

    const day = output(await source.daily("2026-10-30", "USD", [...codes, "EUR"]))

    assertEquals(calls.length, 25)
    assertEquals(day.missing, [...codes, "EUR"])
  })

  it("refuses 26 coins against a currency base without sending a request", async () => {
    const { codes, coins } = manyCoins(26)
    const { calls, fetcher } = stub(() => recorded("coingecko/coin-not-found.json", 404))
    const source = createCoinGeckoRates({ apiKey: CG_KEY, plan: "demo", coins, fetch: fetcher })

    const result = await source.daily("2026-10-30", "USD", codes)

    assertEquals(result.success ? null : result.error.code, "invalid-request")
    assertEquals(calls.length, 0)
  })

  it("reports a date past the plan's history as a plan limit", async () => {
    const { fetcher } = stub(() => recorded("coingecko/past-plan-range.json", 401))
    const source = createCoinGeckoRates({ apiKey: CG_KEY, plan: "demo", fetch: fetcher })

    const result = await source.daily("2005-01-01", "BTC", ["USD"])

    assertEquals(result.success ? null : [result.error.code, result.error.status], [
      "plan-limit",
      401,
    ])
  })

  it("keeps the rates already read when a later coin fails, and stops asking", async () => {
    const { calls, fetcher } = stub((url) =>
      url.pathname.includes("/bitcoin/")
        ? recorded("coingecko/bitcoin-2026-10-30.json")
        : new Response("", { status: 429 })
    )
    const source = createCoinGeckoRates({ apiKey: CG_KEY, plan: "demo", fetch: fetcher })

    const day = output(await source.daily("2026-10-30", "USD", ["BTC", "ETH", "SOL"]))

    assertEquals(calls.length, 2)
    assertEquals(day.rates.map((rate) => [rate.base, rate.quote]), [["BTC", "USD"]])
    assertEquals(day.missing, ["ETH", "SOL"])
    assertEquals(day.failures?.map((err) => [err.source, err.code, err.status]), [
      ["coingecko", "rate-limited", 429],
    ])
  })

  it("keeps the first two rates when the third coin fails", async () => {
    const { calls, fetcher } = stub((url) =>
      url.pathname.includes("/solana/")
        ? new Response("", { status: 503 })
        : recorded(`coingecko/${url.pathname.split("/")[4]}-2026-10-30.json`)
    )
    const source = createCoinGeckoRates({ apiKey: CG_KEY, plan: "demo", fetch: fetcher })

    const day = output(await source.daily("2026-10-30", "USD", ["BTC", "ETH", "SOL"]))

    assertEquals(calls.length, 3)
    assertEquals(day.rates.map((rate) => [rate.base, rate.quote]), [["BTC", "USD"], ["ETH", "USD"]])
    assertEquals(day.missing, ["SOL"])
    assertEquals(day.failures?.map((err) => [err.source, err.code, err.status]), [
      ["coingecko", "unavailable", 503],
    ])
  })

  it("keeps non-coin quotes in missing alongside failed and unrequested coins", async () => {
    const { calls, fetcher } = stub((url) =>
      url.pathname.includes("/bitcoin/")
        ? recorded("coingecko/bitcoin-2026-10-30.json")
        : new Response("", { status: 503 })
    )
    const source = createCoinGeckoRates({ apiKey: CG_KEY, plan: "demo", fetch: fetcher })

    const day = output(await source.daily("2026-10-30", "USD", ["EUR", "BTC", "ETH", "SOL"]))

    assertEquals(calls.length, 2)
    assertEquals(day.rates.map((rate) => [rate.base, rate.quote]), [["BTC", "USD"]])
    assertEquals(day.missing, ["EUR", "ETH", "SOL"])
    assertEquals(day.failures?.map((err) => [err.source, err.code, err.status]), [
      ["coingecko", "unavailable", 503],
    ])
  })

  it("returns a plain failure when no rate was read before a coin fails", async () => {
    const { fetcher: firstFails } = stub(() => new Response("", { status: 503 }))
    const single = createCoinGeckoRates({ apiKey: CG_KEY, plan: "demo", fetch: firstFails })
    const singleResult = await single.daily("2026-10-30", "USD", ["BTC", "ETH"])
    assertEquals(
      singleResult.success ? null : [singleResult.error.code, singleResult.error.status],
      [
        "unavailable",
        503,
      ],
    )

    const { fetcher: after404 } = stub((url) =>
      url.pathname.includes("/nope-coin/")
        ? recorded("coingecko/coin-not-found.json", 404)
        : new Response("", { status: 503 })
    )
    const withMissingFirst = createCoinGeckoRates({
      apiKey: CG_KEY,
      plan: "demo",
      coins: { NOPE: "nope-coin", BTC: "bitcoin" },
      fetch: after404,
    })
    const missingFirstResult = await withMissingFirst.daily("2026-10-30", "USD", ["NOPE", "BTC"])
    assertEquals(
      missingFirstResult.success
        ? null
        : [missingFirstResult.error.code, missingFirstResult.error.status],
      ["unavailable", 503],
    )
  })

  it("leaves failures absent when every coin succeeds", async () => {
    const { fetcher } = stub((url) =>
      recorded(`coingecko/${url.pathname.split("/")[4]}-2026-10-30.json`)
    )
    const source = createCoinGeckoRates({ apiKey: CG_KEY, plan: "demo", fetch: fetcher })

    const day = output(await source.daily("2026-10-30", "USD", ["BTC", "ETH"]))

    assertEquals(day.failures, undefined)
    assert(!("failures" in day))
  })

  it("returns a plain failure when a coin base request fails", async () => {
    const { fetcher } = stub(() => new Response("", { status: 503 }))
    const source = createCoinGeckoRates({ apiKey: CG_KEY, plan: "demo", fetch: fetcher })

    const result = await source.daily("2026-10-30", "BTC", ["USD"])

    assertEquals(result.success ? null : [result.error.code, result.error.status], [
      "unavailable",
      503,
    ])
  })
})

describe("errors never carry a key or a URL", () => {
  /** Every way a call can fail, each with the URL (and so the key) in what the failure carries. */
  const failures = (url: URL, index: number): Response => {
    const href = String(url)
    switch (index) {
      case 0: {
        const error = new TypeError(`error sending request for url (${href})`, {
          cause: new Error(`dns error: ${href}`),
        })
        throw error
      }
      case 1:
        throw new DOMException(`signal timed out: ${href}`, "TimeoutError")
      case 2:
        return new Response(JSON.stringify({ error: href }), { status: 500 })
      case 3:
        return new Response(null, { status: 302, headers: { location: href } })
      case 4:
        return new Response(`not json ${href}`, { status: 200 })
      case 5:
        return new Response(JSON.stringify({ result: "error", "error-type": href }), {
          status: 400,
        })
      default:
        return new Response(JSON.stringify([{ unexpected: href }]), { status: 200 })
    }
  }

  const sources: [string, string, (fetcher: typeof fetch) => ExchangeRateSource][] = [
    [
      KEY,
      "v6.exchangerate-api.com",
      (fetcher) => createExchangeRateApiRates({ apiKey: KEY, fetch: fetcher }),
    ],
    [
      CG_KEY,
      "api.coingecko.com",
      (fetcher) => createCoinGeckoRates({ apiKey: CG_KEY, plan: "demo", fetch: fetcher }),
    ],
  ]

  for (const [key, host, create] of sources) {
    it(`${host}: no failure's whole text, cause included, holds the key or the URL`, async () => {
      const { calls, fetcher } = stub(failures)
      const source = withFallback(create(fetcher))
      for (let index = 0; index < 7; index++) {
        const base = host.includes("coingecko") ? "BTC" : "EUR"
        const result = await source.daily("2026-10-30", base, ["USD"])
        assert(!result.success, `failure ${index} should fail`)
        const text = Deno.inspect(result, { depth: Infinity, showHidden: true, colors: false })
        assert(!text.includes(key), `failure ${index} leaks the key: ${text}`)
        assert(!text.includes(host), `failure ${index} leaks the URL: ${text}`)
      }
      assertEquals(calls.length, 7)
      assert(String(calls[0].url).includes(host))
    })
  }
})

describe("the checks on a request and its reply", () => {
  const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200 })

  /** `run` while `Object.prototype` carries `key`, as after a prototype-pollution bug elsewhere. */
  const withInherited = async <T>(key: string, value: unknown, run: () => Promise<T>) => {
    Object.defineProperty(Object.prototype, key, { value, configurable: true })
    try {
      return await run()
    } finally {
      delete (Object.prototype as Record<string, unknown>)[key]
    }
  }

  /** `promise`, or a failure when it has not settled after `ms`: a hang fails, never stalls. */
  const within = async <T>(ms: number, promise: Promise<T>): Promise<T> => {
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      return await Promise.race([
        promise,
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => reject(new Error(`no answer within ${ms} ms`)), ms)
        }),
      ])
    } finally {
      clearTimeout(timer)
    }
  }

  it("refuses a redirect instead of following it", async () => {
    const { calls, fetcher } = stub(() =>
      new Response(null, { status: 302, headers: { location: "https://example.com/" } })
    )
    const source = createFrankfurterRates({ fetch: fetcher })

    const result = await source.daily("2026-10-30", "EUR", ["USD"])

    assertEquals(result.success ? null : [result.error.code, result.error.source], [
      "redirected",
      "frankfurter",
    ])
    assertEquals(calls.map((call) => call.redirect), ["manual"])
  })

  it("keeps only the rows of the base and quotes asked from a Frankfurter reply", async () => {
    const { fetcher } = stub(() =>
      json([
        { date: "2026-10-30", base: "EUR", quote: "USD", rate: 1.1172 },
        { date: "2026-10-30", base: "EUR", quote: "CHF", rate: 0.93 },
        { date: "2026-10-30", base: "GBP", quote: "USD", rate: 1.34 },
      ])
    )
    const source = createFrankfurterRates({ fetch: fetcher })

    const { rates, missing } = output(await source.daily("2026-10-30", "EUR", ["USD"]))

    assertEquals(rates.map((rate) => [rate.base, rate.quote, rate.rate]), [[
      "EUR",
      "USD",
      "1.1172",
    ]])
    assertEquals(missing, [])
  })

  it("drops a Frankfurter row whose date is not YYYY-MM-DD and lists its quote as missing", async () => {
    const { fetcher } = stub(() =>
      json([
        { date: "30.10.2026", base: "EUR", quote: "USD", rate: 1.1172 },
        { date: "2026-10-30", base: "EUR", quote: "GBP", rate: 0.8338 },
      ])
    )
    const source = createFrankfurterRates({ fetch: fetcher })

    const { rates, missing } = output(await source.daily("2026-10-30", "EUR", ["USD", "GBP"]))

    assertEquals(rates.map((rate) => rate.quote), ["GBP"])
    assertEquals(missing, ["USD"])
  })

  it("refuses an exchangerate-api reply for another base", async () => {
    const reply = JSON.parse(await fixture("exchangerate-api/history-eur-2026-10-31.json"))
    const { fetcher } = stub(() => json({ ...reply, base_code: "USD" }))
    const source = createExchangeRateApiRates({ apiKey: KEY, fetch: fetcher })

    const result = await source.daily("2026-10-31", "EUR", ["VND"])

    assertEquals(result.success ? null : result.error.code, "invalid-reply")
  })

  it("ignores a rate or a coin that only Object.prototype carries", async () => {
    const { fetcher } = stub(() => recorded("exchangerate-api/history-eur-2026-10-31.json"))
    const rateApi = createExchangeRateApiRates({ apiKey: KEY, fetch: fetcher })
    const day = await withInherited("XAU", 2, () => rateApi.daily("2026-10-31", "EUR", ["XAU"]))
    assertEquals(output(day), { rates: [], missing: ["XAU"] })

    const coinCalls = stub(() => recorded("coingecko/bitcoin-2026-10-30.json"))
    const coinGecko = createCoinGeckoRates({
      apiKey: CG_KEY,
      plan: "demo",
      fetch: coinCalls.fetcher,
    })
    const coin = await withInherited(
      "ZZCOIN",
      "bitcoin",
      () => coinGecko.daily("2026-10-30", "USD", ["ZZCOIN"]),
    )
    assertEquals(output(coin), { rates: [], missing: ["ZZCOIN"] })
    assertEquals(coinCalls.calls.length, 0)

    const price = await withInherited("zzz", 5, () => coinGecko.daily("2026-10-30", "BTC", ["ZZZ"]))
    assertEquals(output(price), { rates: [], missing: ["ZZZ"] })
  })

  it("times out a fetch that ignores its signal and never answers", async () => {
    const fetcher = (() => new Promise<Response>(() => {})) as typeof fetch
    const source = createFrankfurterRates({ fetch: fetcher, timeoutMs: 50 })

    const result = await within(5_000, source.daily("2026-10-30", "EUR", ["USD"]))

    assertEquals(result.success ? null : result.error.code, "timeout")
  })

  it("clears its deadline timer when the fetch answers or fails in time", async () => {
    const original = { set: globalThis.setTimeout, clear: globalThis.clearTimeout }
    const started = new Set<unknown>()
    const cleared = new Set<unknown>()
    const fakes = {
      setTimeout: ((fn: () => void, delay?: number) => {
        const id = original.set(fn, delay)
        if (delay === 4_321) started.add(id)
        return id
      }) as typeof setTimeout,
      clearTimeout: ((id?: number) => {
        cleared.add(id)
        original.clear(id)
      }) as typeof clearTimeout,
    }
    await withProperties(globalThis, fakes, async () => {
      for (
        const respond of [
          () => new Response("", { status: 500 }),
          () => Promise.reject(new Error("reset")),
        ]
      ) {
        const { fetcher } = stub(respond)
        const source = createFrankfurterRates({ fetch: fetcher, timeoutMs: 4_321 })
        const result = await source.daily("2026-10-30", "EUR", ["USD"])
        assertEquals(result.success, false)
      }
    })
    // One fetch deadline per call; a body read that starts in the same millisecond adds its own.
    assert(started.size >= 2, `started ${started.size} deadline timers`)
    assertEquals([...started].filter((id) => !cleared.has(id)), [])
  })

  it("releases the body of a reply that arrives after the deadline", async () => {
    let answer: (response: Response) => void = () => {}
    let cancelled = false
    const fetcher = (() => new Promise<Response>((resolve) => answer = resolve)) as typeof fetch
    const source = createFrankfurterRates({ fetch: fetcher, timeoutMs: 50 })

    const result = await within(5_000, source.daily("2026-10-30", "EUR", ["USD"]))
    answer(new Response(new ReadableStream({ cancel: () => void (cancelled = true) })))
    await new Promise((resolve) => setTimeout(resolve, 0))

    assertEquals(result.success ? null : result.error.code, "timeout")
    assertEquals(cancelled, true)
  })

  it("times out a reply whose body stalls after the headers", async () => {
    const { fetcher } = stub(() => new Response(new ReadableStream({ start() {} })))
    const source = createFrankfurterRates({ fetch: fetcher, timeoutMs: 50 })

    const result = await within(5_000, source.daily("2026-10-30", "EUR", ["USD"]))

    assertEquals(result.success ? null : result.error.code, "timeout")
  })

  it("ends a body that drips a byte at a time within one timeoutMs of the call", async () => {
    let drip: ReturnType<typeof setInterval> | undefined
    let end: ReturnType<typeof setTimeout> | undefined
    // Headers take most of the budget, so a body read that got a fresh timeoutMs would end late.
    const { fetcher } = stub(async () => {
      await new Promise((resolve) => setTimeout(resolve, 300))
      return new Response(
        new ReadableStream({
          start(controller) {
            drip = setInterval(() => controller.enqueue(new TextEncoder().encode(" ")), 10)
            // The body ends 250 ms after the headers: past the call's 400 ms, but before a fresh
            // timeoutMs from the headers would run out, which would read it and fail otherwise
            // than "timeout". So the outcome tells them apart.
            end = setTimeout(() => {
              clearInterval(drip)
              controller.enqueue(new TextEncoder().encode("[]"))
              controller.close()
            }, 250)
          },
          cancel() {
            clearInterval(drip)
            clearTimeout(end)
          },
        }),
      )
    })
    const source = createFrankfurterRates({ fetch: fetcher, timeoutMs: 400 })
    using time = new FakeTime()

    try {
      const pending = within(5_000, source.daily("2026-10-30", "EUR", ["USD"]))
      // Past the body's end at 550 ms, one drip at a time: the reader must get to run between them.
      for (let elapsed = 0; elapsed < 600; elapsed += 10) await time.tickAsync(10)
      const result = await pending
      assertEquals(result.success ? null : result.error.code, "timeout")
    } finally {
      clearInterval(drip)
      clearTimeout(end)
    }
  })
})

describe("withFallback", () => {
  /** A source that records the quotes it was asked for. */
  const spy = (source: ExchangeRateSource) => {
    const asked: string[][] = []
    const wrapped: ExchangeRateSource = {
      id: source.id,
      daily: (date, base, quotes) => {
        asked.push([...quotes])
        return source.daily(date, base, quotes)
      },
    }
    return { asked, wrapped }
  }

  const frankfurterEcb = () => {
    const replies = [
      () => recorded("frankfurter/invalid-currency.json", 422),
      () => recorded("frankfurter/ecb-lacks-vnd-aed.json"),
    ]
    const { fetcher } = stub((_url, index) => replies[index]())
    return createFrankfurterRates({ providers: ["ECB"], fetch: fetcher })
  }

  const exchangeRateApi = (path = "exchangerate-api/history-eur-2026-10-31.json", status = 200) => {
    const { calls, fetcher } = stub(() => recorded(path, status))
    return { calls, source: createExchangeRateApiRates({ apiKey: KEY, fetch: fetcher }) }
  }

  it("asks the second source only for the quotes the first lacked, and lists a quote neither has as missing", async () => {
    const second = spy(exchangeRateApi().source)
    const chain = withFallback(frankfurterEcb(), second.wrapped)

    const day = output(await chain.daily("2026-10-31", "EUR", ["USD", "XXX", "VND", "AED"]))

    assertEquals(second.asked, [["XXX", "VND", "AED"]])
    assertEquals(day.rates.map((rate) => [rate.quote, rate.rate, rate.date, rate.source]), [
      ["USD", "1.1172", "2026-10-30", "frankfurter:ECB"],
      ["VND", "28790.5", "2026-10-31", "exchangerate-api"],
      ["AED", "4.1046", "2026-10-31", "exchangerate-api"],
    ])
    assertEquals(day.missing, ["XXX"])
    assert(!day.rates.some((rate) => rate.quote === "XXX"))
    assertEquals(day.failures, [])
    assertEquals(chain.id, "frankfurter:ECB > exchangerate-api")
  })

  it("counts a rate quoted the other way round as covering its quote", async () => {
    const { fetcher } = stub(() => recorded("coingecko/bitcoin-2026-10-30.json"))
    const coins = spy(createCoinGeckoRates({ apiKey: CG_KEY, plan: "demo", fetch: fetcher }))
    const later = spy(exchangeRateApi().source)

    const day = output(
      await withFallback(coins.wrapped, later.wrapped).daily("2026-10-30", "EUR", ["BTC"]),
    )

    assertEquals(day.rates.map((rate) => [rate.base, rate.quote]), [["BTC", "EUR"]])
    assertEquals(later.asked, [])
  })

  it("skips a failing source, lists its failure and asks the next", async () => {
    const failing = exchangeRateApi("exchangerate-api/invalid-key.json", 403).source
    const day = output(
      await withFallback(failing, frankfurterEcb()).daily("2026-10-31", "EUR", ["USD", "XXX"]),
    )

    assertEquals(day.rates.map((rate) => rate.quote), ["USD"])
    assertEquals(day.missing, ["XXX"])
    assertEquals(day.failures?.map((failure) => [failure.source, failure.code]), [
      ["exchangerate-api", "unauthorized"],
    ])
  })

  it("fails with the first source's error when every source fails", async () => {
    const first = exchangeRateApi("exchangerate-api/invalid-key.json", 403).source
    const { fetcher } = stub(() => new Response("", { status: 503 }))
    const second = createFrankfurterRates({ fetch: fetcher })

    const result = await withFallback(first, second).daily("2026-10-31", "EUR", ["USD"])

    assertEquals(result.success ? null : [result.error.source, result.error.code], [
      "exchangerate-api",
      "unauthorized",
    ])
  })

  it("asks no further source once every quote has a rate", async () => {
    const later = spy(exchangeRateApi().source)
    const { fetcher } = stub(() => recorded("frankfurter/saturday-ecb.json"))
    const chain = withFallback(createFrankfurterRates({ fetch: fetcher }), later.wrapped)

    output(await chain.daily("2026-10-31", "EUR", ["USD", "GBP", "JPY"]))

    assertEquals(later.asked, [])
  })

  it("refuses to be built without a source", () => {
    assertThrows(() => withFallback(), TypeError)
  })

  it("keeps failures from a partial source and asks the next only for missing", async () => {
    const partialError = {
      source: "coingecko",
      code: "rate-limited" as const,
      message: "rate limited",
      status: 429,
    }
    const first: ExchangeRateSource = {
      id: "coingecko",
      daily: () =>
        Promise.resolve({
          success: true,
          output: {
            rates: [{
              base: "BTC",
              quote: "USD",
              rate: "77838.8",
              date: "2026-10-30",
              source: "coingecko",
            }],
            missing: ["ETH"],
            failures: [partialError],
          },
          error: null,
        }),
    }
    const second = spy({
      id: "backup",
      daily: () =>
        Promise.resolve({
          success: true,
          output: {
            rates: [{
              base: "ETH",
              quote: "USD",
              rate: "3000",
              date: "2026-10-30",
              source: "backup",
            }],
            missing: [],
          },
          error: null,
        }),
    })

    const day = output(
      await withFallback(first, second.wrapped).daily("2026-10-30", "USD", [
        "BTC",
        "ETH",
      ]),
    )

    assertEquals(second.asked, [["ETH"]])
    assertEquals(day.rates.map((rate) => [rate.base, rate.quote, rate.source]), [
      ["BTC", "USD", "coingecko"],
      ["ETH", "USD", "backup"],
    ])
    assertEquals(day.missing, [])
    assertEquals(day.failures, [partialError])
  })

  it("joins failures from a partial source and a later failing source", async () => {
    const partialError = {
      source: "coingecko",
      code: "rate-limited" as const,
      message: "rate limited",
      status: 429,
    }
    const secondError = {
      source: "backup",
      code: "unavailable" as const,
      message: "service unavailable",
      status: 503,
    }
    const first: ExchangeRateSource = {
      id: "coingecko",
      daily: () =>
        Promise.resolve({
          success: true,
          output: {
            rates: [{
              base: "BTC",
              quote: "USD",
              rate: "77838.8",
              date: "2026-10-30",
              source: "coingecko",
            }],
            missing: ["ETH"],
            failures: [partialError],
          },
          error: null,
        }),
    }
    const second: ExchangeRateSource = {
      id: "backup",
      daily: () => Promise.resolve({ success: false, output: null, error: secondError }),
    }

    const day = output(await withFallback(first, second).daily("2026-10-30", "USD", ["BTC", "ETH"]))

    assertEquals(day.rates.map((rate) => [rate.base, rate.quote]), [["BTC", "USD"]])
    assertEquals(day.missing, ["ETH"])
    assertEquals(day.failures, [partialError, secondError])
  })
})
