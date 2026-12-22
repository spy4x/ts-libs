/**
 * The public-host check of a client that talks to an operator-entered origin, such as a Mastodon
 * instance: a mistyped origin, or one that names a private host, must not reach a private network.
 *
 * It does not stop DNS rebinding. The check resolves the host, and the request that follows
 * resolves it again inside `fetch`, which cannot be pinned to the checked address. A host whose
 * DNS answers a public address first and a private one second passes. Every client that uses it
 * says so in its module doc and points at `denyNetFlag()` from `@spy4x/net/url-policy` or an
 * egress proxy.
 *
 * @module
 */

import {
  defaultResolver,
  DnsResolutionError,
  type DnsResolver,
  UrlValidationError,
  validatePublicUrl,
} from "@spy4x/net/url-policy"

/**
 * Checks that `origin`'s host is public and resolves within `timeoutMs`. The DNS lookup gets a
 * signal that aborts at the deadline, so it stops instead of running on. Returns why the check
 * failed, or `undefined`. The message names the field only: never the host or the resolver's text.
 */
export const checkPublicOrigin = async (
  origin: string,
  field: string,
  timeoutMs: number,
  resolver: DnsResolver = defaultResolver,
): Promise<string | undefined> => {
  const controller = new AbortController()
  const deadline = new Promise<never>((_, reject) => {
    controller.signal.addEventListener("abort", () => reject(controller.signal.reason), {
      once: true,
    })
  })
  const timer = setTimeout(() => controller.abort(new Error("timed out")), timeoutMs)
  const signalled: DnsResolver = {
    resolve: (hostname) => resolver.resolve(hostname, { signal: controller.signal }),
  }
  try {
    await Promise.race([
      validatePublicUrl(origin, { allowHttp: false, resolver: signalled }),
      deadline,
    ])
    return undefined
  } catch (error) {
    if (controller.signal.aborted) return `invalid options: ${field} did not resolve in time`
    if (error instanceof DnsResolutionError) return `invalid options: ${field} does not resolve`
    if (error instanceof UrlValidationError && error.code === `unsupported_protocol`) {
      return `invalid options: ${field} must use https`
    }
    return `invalid options: ${field} must be a public address`
  } finally {
    clearTimeout(timer)
    // Frees a lookup still running; the deadline's rejection is already handled by the race.
    controller.abort()
  }
}
