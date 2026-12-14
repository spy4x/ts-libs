/**
 * Refuses HTTP redirects on outbound authenticated requests. Private to the package: clients import
 * it so a `3xx` or `opaqueredirect` response has its body cancelled and fails closed without
 * naming `Location`.
 * @module
 */

import { releaseResponseBody } from "./retry.ts"

/** A 3xx to a `redirect: "manual"` request; a browser reports it as `opaqueredirect`. */
export const isRedirect = (response: Response): boolean =>
  response.type === "opaqueredirect" || (response.status >= 300 && response.status < 400)

/**
 * Cancels the body and returns a failure reason when `response` is a redirect (`3xx` or
 * `opaqueredirect`); returns `undefined` otherwise. Never names `Location`, which can carry a
 * credential.
 */
export const readRedirectFailure = async (response: Response): Promise<string | undefined> => {
  if (!isRedirect(response)) return undefined
  await releaseResponseBody(response).catch(() => undefined)
  return `answered with a redirect (${response.status})`
}
