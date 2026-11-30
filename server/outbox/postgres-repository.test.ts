import { assertThrows } from "@std/assert"
import type { Sql } from "../db/index.ts"
import { PostgresOutboxRepository } from "./postgres-repository.ts"

Deno.test("refuses an empty only list, which would claim nothing", () => {
  // The check runs before the client is touched, so no server is needed.
  const sql = (() => {
    throw new Error("the client must not be used")
  }) as unknown as Sql
  assertThrows(
    () => new PostgresOutboxRepository(sql, { kinds: { only: [] } }),
    RangeError,
    "kinds.only",
  )
})

Deno.test("refuses a kind filter with both keys or with neither", () => {
  const sql = (() => {
    throw new Error("the client must not be used")
  }) as unknown as Sql
  const both = { only: ["a"], except: ["b"] }
  // @ts-expect-error: a filter names `only` or `except`, never both.
  const typedBoth: ConstructorParameters<typeof PostgresOutboxRepository>[1] = { kinds: both }
  for (
    const kinds of [both, {}, { only: undefined }, { except: null }, { only: null, except: null }]
  ) {
    assertThrows(
      () => new PostgresOutboxRepository(sql, { kinds } as never),
      RangeError,
      "exactly one of",
    )
  }
  void typedBoth
})
