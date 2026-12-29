// Recovery codes: the single-use codes a person keeps on paper for the day they lose the phone
// that makes their authenticator codes.

import { encodeBase32 } from "@std/encoding/base32"
import { sha256Hex } from "@spy4x/platform/tokens"

const CODE_BYTES = 10
const MAX_COUNT = 100
/** Longest typed text that is looked at. A code with its dashes is 19 characters. */
const MAX_TYPED_LENGTH = 64
/** Without the `u` flag, `i` matches ASCII letters only: `ı` and `ſ` are refused. */
const CODE = /^[A-Z2-7]{16}$/i

/** A new set of recovery codes, from {@link generateRecoveryCodes}. */
export interface RecoveryCodes {
  /** The codes to show the user once, like `ABCD-EFGH-IJKL-MNOP`. Never store them. */
  codes: string[]
  /** The hashes to store. `hashes[i]` belongs to `codes[i]`. */
  hashes: string[]
}

/**
 * Makes a set of single-use recovery codes for one user.
 *
 * Show the codes once and store only the hashes. A new set should replace the user's old one.
 * A code is 80 random bits, too many to guess even from a stolen hash, so the hash is plain SHA-256
 * and not a slow password hash.
 *
 * @param subject Whose codes these are, for example the user's id. It is part of every hash, so
 *     pass the same value to {@link hashRecoveryCode}.
 * @param count How many codes to make, from 1 to 100.
 * @throws {TypeError} When the subject is empty.
 * @throws {RangeError} When the count is not a whole number from 1 to 100.
 */
export async function generateRecoveryCodes(subject: string, count = 10): Promise<RecoveryCodes> {
  requireSubject(subject)
  if (!(Number.isSafeInteger(count) && count >= 1 && count <= MAX_COUNT)) {
    throw new RangeError(`count must be a whole number from 1 to ${MAX_COUNT}`)
  }
  const plain = Array.from(
    { length: count },
    () => encodeBase32(crypto.getRandomValues(new Uint8Array(CODE_BYTES))),
  )
  return {
    codes: plain.map((code) => code.replace(/.{4}(?!$)/g, "$&-")),
    hashes: await Promise.all(plain.map((code) => hash(subject, code))),
  }
}

/**
 * The stored hash of a code the user typed, or `null` when the text cannot be a code. Case,
 * whitespace and dashes are ignored.
 *
 * Spend the code with one conditional write: delete the row with this user and hash, and accept
 * the code only if a row was deleted. Two requests with the same code then cannot both succeed.
 * Limit guesses with `@spy4x/server/lockout`, and count a `null` as a wrong guess.
 *
 * @param subject The value given to {@link generateRecoveryCodes}.
 * @throws {TypeError} When the subject is empty.
 */
export async function hashRecoveryCode(subject: string, code: string): Promise<string | null> {
  requireSubject(subject)
  const plain = code.length > MAX_TYPED_LENGTH ? "" : code.replace(/[\s-]/g, "")
  // Checked before upper-casing, which would turn `ı` into `I`.
  return CODE.test(plain) ? await hash(subject, plain.toUpperCase()) : null
}

/** The code has a fixed length and no newline, so a newline in the subject cannot cause a clash. */
function hash(subject: string, code: string): Promise<string> {
  return sha256Hex(`spy4x.recovery-code.v1\n${subject}\n${code}`)
}

function requireSubject(subject: string): void {
  if (subject === "") throw new TypeError("subject must not be empty")
}
