/**
 * IP address parsing and CIDR range checks.
 *
 * `parseIp` accepts exactly one bare IPv4 or IPv6 address and nothing around it: no port, no
 * brackets, no zone id, no whitespace. It returns the address in one canonical spelling, so two
 * spellings of the same address compare equal as strings. `ipInRanges` tells whether an address
 * lies inside any of a list of CIDR ranges, for example a proxy's published edge ranges. `ipHint`
 * masks an address for display, keeping only its network part. `isLoopbackHost` tells whether a
 * URL's host is the machine itself, as a browser decides it.
 *
 * Pure: no DNS, no I/O, no permissions.
 *
 * ```ts
 * import { ipInRanges, normalizeIp } from "@spy4x/net/ip"
 *
 * normalizeIp("::FFFF:192.0.2.1") // "192.0.2.1"
 * normalizeIp("2001:0DB8::0001") // "2001:db8::1"
 * normalizeIp("192.0.2.1:8080") // null
 *
 * const proxies = ["173.245.48.0/20", "2400:cb00::/32"] // the caller's own list
 * ipInRanges("173.245.63.255", proxies) // true
 * ```
 *
 * `parseIp` takes exactly one bare address. It refuses a port, brackets, a zone id
 * (`fe80::1%eth0`), surrounding whitespace, an IPv4 octet with a leading zero, and
 * anything longer than 45 characters, and returns `null` for each. What it accepts
 * comes back in one canonical spelling — dotted decimal, or RFC 5952 for IPv6 — so
 * two spellings of one address are one string. An IPv4-mapped IPv6 address
 * (`::ffff:192.0.2.1`) comes back as the IPv4 address it carries.
 *
 * `ipInRanges(ip, cidrs)` is `false` for anything `parseIp` refuses. An address is
 * compared only with ranges of its own family, and a mapped address counts as
 * IPv4, so write IPv4 ranges in IPv4 notation. A bare address in the list means
 * that one address. A malformed range throws a `RangeError` on every call, whether
 * or not an earlier range matched: a typo in a trusted-proxy list should break
 * loudly, not quietly trust nobody. No provider's range list ships here; those
 * change, so the caller passes its own.
 *
 * ## Is this address the machine itself?
 *
 * ```ts
 * import { isLoopbackHost } from "@spy4x/net/ip"
 *
 * declare const publicUrl: string // the app's `PUBLIC_URL` setting
 * const url = new URL(publicUrl)
 * if (url.protocol !== "https:" && !isLoopbackHost(url.hostname)) {
 *   throw new Error("PUBLIC_URL must be https, or http on this machine")
 * }
 * ```
 *
 * `isLoopbackHost(host)` is true for `localhost`, any name under `.localhost`, an
 * address in `127.0.0.0/8` and `::1`: the hosts a browser treats as secure over
 * plain `http:`, so it keeps a `Secure` cookie there. Use it where `https:` is
 * required but a development address must still work. It is false for `0.0.0.0`,
 * a private network address and a `.local` name. It reads the name and resolves
 * nothing, so it is not an SSRF check; that is `validatePublicUrl`.
 *
 * @module
 */

import { parseIpv6Groups } from "./_ipv6.ts"

/** An address that {@link parseIp} accepted. */
export interface ParsedIp {
  /** `4` for IPv4, `6` for IPv6. An IPv4-mapped IPv6 address is reported as `4`. */
  version: 4 | 6
  /**
   * The canonical spelling: dotted decimal for IPv4, and for IPv6 the RFC 5952 form (lowercase,
   * no leading zeros, the longest run of two or more zero groups written as `::`).
   */
  address: string
  /** The address in network byte order: 4 bytes for IPv4, 16 for IPv6. */
  bytes: Uint8Array
}

/** The longest valid spelling, `ffff:ffff:ffff:ffff:ffff:ffff:255.255.255.255`. */
const MAX_ADDRESS_LENGTH = 45

const DOTTED_QUAD = /^(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})$/
const IPV6_CHARACTERS = /^[0-9a-fA-F:.]+$/
const PREFIX_LENGTH = /^(0|[1-9]\d{0,2})$/

/**
 * Parse one IPv4 or IPv6 address.
 *
 * IPv4 must be four dotted decimal octets, each 0–255 with no leading zero (`010.0.0.1` is
 * refused: some parsers read it as octal). IPv6 takes any RFC 4291 text form, including `::`
 * compression and an embedded dotted quad. An IPv4-mapped IPv6 address (`::ffff:192.0.2.1`) is
 * returned as the IPv4 address it carries, because it is that client.
 *
 * Returns `null` for anything else: a port (`192.0.2.1:80`, `[2001:db8::1]:80`), brackets, a zone
 * id (`fe80::1%eth0`), surrounding whitespace, a hostname, an empty string, or more than 45
 * characters.
 */
export function parseIp(input: string): ParsedIp | null {
  if (input.length === 0 || input.length > MAX_ADDRESS_LENGTH) return null
  const v4 = parseIpv4(input)
  if (v4) return fromIpv4(v4)
  if (!input.includes(":") || !IPV6_CHARACTERS.test(input)) return null
  // `parseIpv6Groups` is lenient about an embedded dotted quad (`::1.2.3.0004`); hold it to the
  // same rule as a bare IPv4 address.
  if (input.includes(".") && !parseIpv4(input.slice(input.lastIndexOf(":") + 1))) return null
  const groups = parseIpv6Groups(input)
  if (!groups) return null
  const bytes = new Uint8Array(16)
  groups.forEach((group, i) => {
    bytes[i * 2] = group >> 8
    bytes[i * 2 + 1] = group & 0xff
  })
  const mapped = bytes.subarray(0, 10).every((b) => b === 0) && bytes[10] === 0xff &&
    bytes[11] === 0xff
  if (mapped) return fromIpv4(bytes.slice(12))
  return { version: 6, address: formatIpv6(groups), bytes }
}

/**
 * True when `host` names the machine itself the way a browser decides it: `localhost`, any name
 * under `.localhost`, an address in `127.0.0.0/8`, or `::1`. Pass a `URL`'s `hostname`; the
 * brackets it puts around an IPv6 address and one trailing dot are accepted, and letter case is
 * ignored.
 *
 * A browser treats a page on such a host as secure over plain `http:`, so it keeps a `Secure`
 * cookie there. Use it to decide whether an `http:` address can stand where `https:` is required:
 * an app's own public address in development, say. Every other host is `false`, among them
 * `0.0.0.0`, a private network address, a `.local` name and an IPv4-mapped `::ffff:127.0.0.1`,
 * none of which a browser trusts.
 *
 * It reads the name only and resolves nothing, so it is not an SSRF check: use `validatePublicUrl`
 * from `./url-policy.ts` before fetching an address somebody else supplied.
 */
export function isLoopbackHost(host: string): boolean {
  const name = host.toLowerCase().replace(/\.$/, "")
  if (name === "localhost" || name.endsWith(".localhost")) return true
  const bracketed = name.startsWith("[") && name.endsWith("]")
  const parsed = parseIp(bracketed ? name.slice(1, -1) : name)
  if (!parsed) return false
  // `parseIp` hands back an IPv4-mapped IPv6 address as IPv4; a browser does not trust that form.
  if (parsed.version === 4) return !bracketed && !name.includes(":") && parsed.bytes[0] === 127
  return parsed.address === "::1"
}

/** The canonical spelling of `input` ({@link parseIp}), or `null` when it is not an address. */
export function normalizeIp(input: string): string | null {
  return parseIp(input)?.address ?? null
}

/**
 * The address with only its network part shown, for display in a list of signed-in devices: the
 * first three parts of an IPv4 address (`203.0.113.*`) or the first two groups of an IPv6 one
 * (`2001:db8:*`). Not three IPv6 groups: a provider often gives one household a whole /48. Enough
 * to tell a home network from a phone network, too little to point at one machine.
 *
 * `address` goes through {@link parseIp}, so an IPv4-mapped IPv6 address (`::ffff:198.51.100.7`)
 * is shown as the IPv4 address it carries. Returns `null` for a missing value and for anything
 * `parseIp` refuses; the input is never echoed back.
 */
export function ipHint(address: string | null | undefined): string | null {
  const parsed = address ? parseIp(address) : null
  if (!parsed) return null
  const bytes = parsed.bytes
  if (parsed.version === 4) return `${bytes[0]}.${bytes[1]}.${bytes[2]}.*`
  const groups = [0, 2].map((at) => ((bytes[at] << 8) | bytes[at + 1]).toString(16))
  return `${groups.join(":")}:*`
}

/**
 * True when `ip` lies inside at least one of `cidrs`.
 *
 * `ip` goes through {@link parseIp}; anything it refuses is in no range, so the answer is `false`.
 * An IPv4-mapped IPv6 address counts as the IPv4 address it carries and is compared with IPv4
 * ranges only; write IPv4 ranges in IPv4 notation. An address is never compared with a range of
 * the other family.
 *
 * Each entry is `<address>/<prefix length>` (`104.16.0.0/13`, `2606:4700::/32`) or a bare address,
 * which means that one address. Bits after the prefix are ignored, so `10.0.0.1/8` is `10.0.0.0/8`.
 *
 * @throws {RangeError} when an entry is not a valid range. A typo in a trusted-proxy list must
 *   fail loudly, not quietly match nothing.
 */
export function ipInRanges(ip: string, cidrs: readonly string[]): boolean {
  const parsed = parseIp(ip)
  let found = false
  for (const cidr of cidrs) {
    const range = parseCidr(cidr)
    if (!found && parsed && range.bytes.length === parsed.bytes.length) {
      found = matchesPrefix(parsed.bytes, range.bytes, range.prefix)
    }
  }
  return found
}

/**
 * Cloudflare's published edge ranges, IPv4 then IPv6, from https://www.cloudflare.com/ips-v4 and
 * https://www.cloudflare.com/ips-v6 as of 2026-09-26. Pass it to {@link ipInRanges}, or as
 * `trustedProxies` to `@spy4x/platform/rate-limit/client-ip`'s `clientIp`, so `CF-Connecting-IP` is
 * read only from a real Cloudflare edge. Cloudflare changes the list rarely; a range missing here
 * makes that edge's visitors look like the edge itself, and never makes a forged header trusted.
 * To refresh it, replace the entries with the contents of the two URLs above, IPv4 first, each in
 * the order Cloudflare lists it, then bump the date.
 */
export const CLOUDFLARE_IP_RANGES: readonly string[] = Object.freeze([
  "173.245.48.0/20",
  "103.21.244.0/22",
  "103.22.200.0/22",
  "103.31.4.0/22",
  "141.101.64.0/18",
  "108.162.192.0/18",
  "190.93.240.0/20",
  "188.114.96.0/20",
  "197.234.240.0/22",
  "198.41.128.0/17",
  "162.158.0.0/15",
  "104.16.0.0/13",
  "104.24.0.0/14",
  "172.64.0.0/13",
  "131.0.72.0/22",
  "2400:cb00::/32",
  "2606:4700::/32",
  "2803:f800::/32",
  "2405:b500::/32",
  "2405:8100::/32",
  "2a06:98c0::/29",
  "2c0f:f248::/32",
])

interface Cidr {
  bytes: Uint8Array
  prefix: number
}

function parseCidr(cidr: string): Cidr {
  const slash = cidr.indexOf("/")
  const base = slash === -1 ? cidr : cidr.slice(0, slash)
  const bytes = parseIpv4(base) ?? parseIpv6Bytes(base)
  if (!bytes) throw new RangeError(`not an IP range: ${JSON.stringify(cidr)}`)
  const bits = bytes.length * 8
  if (slash === -1) return { bytes, prefix: bits }
  const prefixText = cidr.slice(slash + 1)
  const prefix = Number(prefixText)
  if (!PREFIX_LENGTH.test(prefixText) || prefix > bits) {
    throw new RangeError(`not an IP range: ${JSON.stringify(cidr)}`)
  }
  return { bytes, prefix }
}

/** An IPv6 range base as written, without folding a mapped address into IPv4. */
function parseIpv6Bytes(base: string): Uint8Array | null {
  const parsed = parseIp(base)
  if (!parsed) return null
  if (parsed.version === 6) return parsed.bytes
  if (!base.includes(":")) return null
  const bytes = new Uint8Array(16)
  bytes[10] = 0xff
  bytes[11] = 0xff
  bytes.set(parsed.bytes, 12)
  return bytes
}

function matchesPrefix(address: Uint8Array, base: Uint8Array, prefix: number): boolean {
  const whole = prefix >> 3
  for (let i = 0; i < whole; i++) {
    if (address[i] !== base[i]) return false
  }
  const rest = prefix & 7
  if (rest === 0) return true
  const mask = (0xff << (8 - rest)) & 0xff
  return (address[whole] & mask) === (base[whole] & mask)
}

function parseIpv4(text: string): Uint8Array | null {
  const match = DOTTED_QUAD.exec(text)
  if (!match) return null
  const octets = match.slice(1).map(Number)
  if (octets.some((octet) => octet > 255)) return null
  return Uint8Array.from(octets)
}

function fromIpv4(bytes: Uint8Array): ParsedIp {
  return { version: 4, address: Array.from(bytes).join("."), bytes }
}

/** RFC 5952 §4: lowercase hex, no leading zeros, the longest (first on a tie) zero run of two
 * or more groups compressed to `::`. */
function formatIpv6(groups: number[]): string {
  let bestStart = -1
  let bestLength = 1
  for (let i = 0; i < 8;) {
    if (groups[i] !== 0) {
      i++
      continue
    }
    let end = i
    while (end < 8 && groups[end] === 0) end++
    if (end - i > bestLength) {
      bestStart = i
      bestLength = end - i
    }
    i = end
  }
  const hex = groups.map((group) => group.toString(16))
  if (bestStart === -1) return hex.join(":")
  const head = hex.slice(0, bestStart).join(":")
  const tail = hex.slice(bestStart + bestLength).join(":")
  return `${head}::${tail}`
}
