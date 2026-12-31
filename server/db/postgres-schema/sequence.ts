/**
 * Sequence statements and the options that differ from what Postgres would choose by itself.
 *
 * @module
 */

import type { Sequence } from "./catalog.ts"
import { comment } from "./text.ts"

const TYPE_MAX: Record<string, bigint> = {
  smallint: 32767n,
  integer: 2147483647n,
  bigint: 9223372036854775807n,
}

/** The non-default options of a sequence, in the order `CREATE SEQUENCE` lists them. */
export function sequenceOptions(sequence: Sequence): string[] {
  const { type, increment, min, max, start, cache, cycle } = sequence
  const up = BigInt(increment) > 0n
  const typeMax = TYPE_MAX[type]
  const defaultMin = up ? 1n : -typeMax - 1n
  const defaultMax = up ? typeMax : -1n
  return [
    ...(increment === "1" ? [] : [`INCREMENT BY ${increment}`]),
    ...(BigInt(min) === defaultMin ? [] : [`MINVALUE ${min}`]),
    ...(BigInt(max) === defaultMax ? [] : [`MAXVALUE ${max}`]),
    ...(start === (up ? min : max) ? [] : [`START WITH ${start}`]),
    ...(cache === "1" ? [] : [`CACHE ${cache}`]),
    ...(cycle ? ["CYCLE"] : []),
  ]
}

/** `CREATE SEQUENCE` for a sequence that is not an identity column's. */
export function createSequence(sequence: Sequence): string {
  const head = `CREATE ${sequence.unlogged ? "UNLOGGED " : ""}SEQUENCE ${sequence.ident}`
  const type = sequence.type === "bigint" ? [] : [`AS ${sequence.type}`]
  return [head, ...type, ...sequenceOptions(sequence)].join(" ") + ";"
}

/** The sequence's comment statement, if any. */
export function sequenceComment(sequence: Sequence): string[] {
  return comment(`SEQUENCE ${sequence.ident}`, sequence.comment)
}
