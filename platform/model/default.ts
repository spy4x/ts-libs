/**
 * The type arktype gives a key with a default (`"number | null = null"`), rebuilt from arktype's
 * public API. Importing it from `arktype/internal/attributes.ts` worked, but an internal path can
 * move in any arktype release; deriving its key from the type of a schema made with the public
 * `type` keeps this module on the public surface, and a change to the shape fails `deno check` here
 * instead of slipping through. `@spy4x/platform/model` exports it, since its schemas' types name
 * it.
 *
 * @module
 */
import type { type } from "arktype"

/**
 * A value of type `T` whose key defaults to `V` when it is absent; arktype's own `Default`. Its
 * key is the marker arktype puts on the property `value` of `type({ value: "null = null" })`,
 * read at the type level only, inline so that the exported type names no private one.
 */
export type Default<T = unknown, V = unknown> = {
  [K in keyof ReturnType<typeof type<{ value: "null = null" }>>["t"]["value"]]: [T, V]
}
