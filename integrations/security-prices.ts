/**
 * End-of-day prices of stocks, funds and other listed securities from Twelve Data, behind one
 * interface, {@link SecurityPriceSource}.
 *
 * ```ts
 * import { createTwelveDataPrices } from "@spy4x/integrations/security-prices"
 *
 * declare const apiKey: string // a Twelve Data key
 *
 * const prices = createTwelveDataPrices({ apiKey })
 * const result = await prices.endOfDay("AAPL", { exchange: "NASDAQ" })
 * if (result.success) {
 *   result.output.close // "345.87000": a decimal string, never a float
 *   result.output.date // "2026-12-04": the trading day the close is for
 * } else {
 *   result.error.code // "not-found" for an unknown symbol or a day with no trading
 * }
 * ```
 *
 * - **`endOfDay` never throws.** It returns `{ success, output, error }`; branch on `error.code`.
 * - **The close is a decimal string** as Twelve Data sent it, kept only when it is a plain
 *   decimal above zero. A close in a minor unit (pence `GBp`/`GBX`, South African cents `ZAc`,
 *   agorot `ILA`) is turned into the major currency by moving the decimal point, never by float
 *   division.
 * - **A reply for another symbol or another date than the one asked is refused** as
 *   `invalid-reply`, so a wrong price is never stored under the asked key.
 * - **No error holds a URL, the key or the reply body.** The key travels only in the
 *   `Authorization` header. Replies are read under a 256 KiB cap, every request has one timeout for
 *   its headers and body (10 s by default), and redirects are not followed.
 *
 * @module
 */

import { type } from "arktype"
import type { ExchangeRateClientOptions, RatesErrorCode } from "./exchange-rates.ts"
import {
  checkOptions,
  failure,
  getJson,
  HEADER_VALUE,
  isCalendarDate,
  isFailure,
  statusFailure,
  transportOf,
} from "./_json-get.ts"

/** Why a price call failed: a {@link RatesErrorCode}, or `not-found`. Branch on it. */
export type PriceErrorCode = RatesErrorCode | "not-found"

/** A failed price call: which source, and why. `message` never holds a URL, a key or a body. */
export interface PriceError {
  /** The source that failed, such as `twelvedata`. */
  source: string
  /** What kind of failure it was. */
  code: PriceErrorCode
  /** What went wrong, for a log. */
  message: string
  /** The HTTP status, or the status in the provider's error body. */
  status?: number
}

/** One security's closing price on one trading day. */
export interface SecurityPrice {
  /** The symbol as the source returned it, such as `AAPL`. */
  symbol: string
  /** The source's name of the exchange, such as `NASDAQ`. */
  exchange: string
  /** The exchange's market identifier code (ISO 10383), such as `XNGS`. */
  mic: string
  /** The ISO 4217 code of the close, upper case, after a minor unit is turned into the major. */
  currency: string
  /** The trading day the close is for, `YYYY-MM-DD`. */
  date: string
  /** The closing price as a plain decimal string above zero, such as `"345.87000"`. */
  close: string
  /** The id of the source that priced it, such as `twelvedata`. */
  source: string
}

/** Outcome of {@link SecurityPriceSource.endOfDay}. */
export type SecurityPriceResult =
  | { success: true; output: SecurityPrice; error: null }
  | { success: false; output: null; error: PriceError }

/** A provider of end-of-day security prices. */
export interface SecurityPriceSource {
  /** Names the source in every error and in each price's `source`. */
  readonly id: string
  /**
   * The close of `symbol` on `date` (`YYYY-MM-DD`), or on the last trading day when no date is
   * given. `exchange` picks the listing when a symbol trades in several places.
   */
  endOfDay(
    symbol: string,
    options?: { exchange?: string; date?: string },
  ): Promise<SecurityPriceResult>
}

/** Options of {@link createTwelveDataPrices}. */
export interface TwelveDataPricesOptions extends ExchangeRateClientOptions {
  /** The Twelve Data API key. Sent only in the `Authorization` header, never logged. */
  apiKey: string
}

const TWELVE_DATA_EOD = "https://api.twelvedata.com/eod"
const SYMBOL = /^[A-Za-z0-9][A-Za-z0-9./:_-]{0,31}$/
const EXCHANGE = /^[A-Za-z0-9][A-Za-z0-9 ._-]{0,31}$/
const CLOSE = /^\d+(\.\d+)?$/
const ZERO = /^0+(\.0+)?$/
const CURRENCY = /^[A-Z]{3}$/
/** Minor units Twelve Data may quote in, by their exact spelling, and their major currency. */
const MINOR_UNITS: Readonly<Record<string, string>> = {
  GBp: "GBP",
  GBX: "GBP",
  ZAc: "ZAR",
  ILA: "ILS",
}

const TwelveDataEod = type({
  symbol: "string",
  exchange: "string",
  mic_code: "string",
  currency: "string",
  datetime: "string",
  close: "string",
})
const TwelveDataError = type({ status: "'error'", code: "number.integer" })

/** `close` divided by 100, by moving its decimal point: `"1234.5"` → `"12.345"`, `"5"` → `"0.05"`. */
const hundredth = (close: string): string => {
  const [whole, fraction = ""] = close.split(".")
  const digits = whole.padStart(3, "0")
  return `${digits.slice(0, -2).replace(/^0+(?=\d)/, "")}.${digits.slice(-2)}${fraction}`
}

/**
 * End-of-day prices from Twelve Data's `GET /eod`. Its id is `twelvedata`.
 *
 * Each `endOfDay` call is one request and costs one API credit. Per Twelve Data's pricing page,
 * December 2026, the free key allows 800 credits a day and 8 a minute, and prices from exchanges
 * outside the US need a paid plan. The client does not count or cap calls: the caller caps them.
 *
 * @throws {TypeError} When an option is malformed; the message names the option, not its value.
 */
export const createTwelveDataPrices = (options: TwelveDataPricesOptions): SecurityPriceSource => {
  const name = "createTwelveDataPrices"
  checkOptions(name, options)
  if (typeof options.apiKey !== "string" || !HEADER_VALUE.test(options.apiKey)) {
    throw new TypeError(`${name}: apiKey must be printable ASCII without spaces`)
  }
  const id = "twelvedata"
  const transport = {
    ...transportOf(name, id, options),
    headers: { Authorization: `apikey ${options.apiKey}` },
  }

  const invalid = (message: string): SecurityPriceResult => failure(id, "invalid-reply", message)

  return {
    id,
    async endOfDay(symbol, ask = {}) {
      if (typeof ask !== "object" || ask === null) {
        return failure(id, "invalid-request", "options must be an object")
      }
      const { exchange, date } = ask
      if (typeof symbol !== "string" || !SYMBOL.test(symbol)) {
        return failure(id, "invalid-request", "symbol must be 1 to 32 letters, digits or ./:_-")
      }
      if (exchange !== undefined && (typeof exchange !== "string" || !EXCHANGE.test(exchange))) {
        return failure(
          id,
          "invalid-request",
          "exchange must be 1 to 32 letters, digits, spaces or ._-",
        )
      }
      if (date !== undefined && !isCalendarDate(date)) {
        return failure(id, "invalid-request", "date must be a calendar date, YYYY-MM-DD")
      }
      const params = new URLSearchParams({ symbol })
      if (exchange !== undefined) params.set("exchange", exchange)
      if (date !== undefined) params.set("date", date)

      const reply = await getJson(transport, `${TWELVE_DATA_EOD}?${params}`)
      if (isFailure(reply)) return reply
      // Twelve Data may answer an error with HTTP 200 and the real status in the body.
      const error = TwelveDataError(reply.body)
      const status = error instanceof type.errors ? reply.status : error.code
      if (!(error instanceof type.errors) || status < 200 || status >= 300) {
        if (status === 400 || status === 404) {
          return failure(
            id,
            "not-found",
            "no end-of-day price for this symbol, exchange and date",
            status,
          )
        }
        if (status === 403) {
          return failure(id, "plan-limit", "the plan does not cover this symbol", status)
        }
        return statusFailure(id, status)
      }

      const body = TwelveDataEod(reply.body)
      if (body instanceof type.errors) return invalid("the reply is not an end-of-day price")
      if (body.symbol.toUpperCase() !== symbol.toUpperCase()) {
        return invalid("the reply is for another symbol")
      }
      if (!isCalendarDate(body.datetime)) return invalid("the reply's date is not a calendar date")
      if (date !== undefined && body.datetime !== date) {
        return invalid("the reply is for another date")
      }
      if (!CLOSE.test(body.close) || ZERO.test(body.close)) {
        return invalid("the close is not a decimal above zero")
      }
      const major = Object.hasOwn(MINOR_UNITS, body.currency)
        ? MINOR_UNITS[body.currency]
        : undefined
      const currency = major ?? body.currency.toUpperCase()
      if (!CURRENCY.test(currency)) return invalid("the currency is not a three-letter code")
      return {
        success: true,
        output: {
          symbol: body.symbol,
          exchange: body.exchange,
          mic: body.mic_code,
          currency,
          date: body.datetime,
          close: major === undefined ? body.close : hundredth(body.close),
          source: id,
        },
        error: null,
      }
    },
  }
}
