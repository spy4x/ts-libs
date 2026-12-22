// Configuration-secret check shared by the sign-in set. Internal: not exported from `mod.ts`.

import { assertUsableSecret, MIN_SECRET_LENGTH } from "@spy4x/platform/tokens"

/**
 * Throws unless `value` is a printable-ASCII string of at least {@link MIN_SECRET_LENGTH}
 * characters after trimming.
 *
 * A pepper or cookie secret arrives from untyped configuration, so a missing variable must stop the
 * app at start-up instead of hashing against `"undefined"` or an empty key. The message names the
 * option and never echoes the rejected value.
 *
 * @param name The option name, used in the error message.
 * @param value The configured secret.
 * @throws {TypeError} When the secret is missing, not a string, blank, not printable ASCII, or too
 *     short.
 */
export function requireSecret(name: string, value: unknown): string {
  const message = `${name} must be a string of at least ${MIN_SECRET_LENGTH} characters`
  if (typeof value !== "string") throw new TypeError(message)
  try {
    assertUsableSecret(value)
  } catch {
    throw new TypeError(message)
  }
  return value
}
