/**
 * Alias forms that providers document, by domain. `gmail` ignores dots in the local part;
 * `subdomain` delivers `anything@jane.<domain>` to `jane@<domain>` (one level only); `hyphen`
 * delivers `nick-anything@<domain>` to the owner of the disposable nickname `nick`.
 */
const ALIASES = new Map<string, "gmail" | "subdomain" | "hyphen">([
  ["gmail.com", "gmail"],
  ["googlemail.com", "gmail"],
  ["fastmail.com", "subdomain"],
  ["fastmail.fm", "subdomain"],
  ["yahoo.com", "hyphen"],
])

/** Cut `local` at the first `separator`, unless that would leave nothing. */
function cutAt(local: string, separator: string): string {
  const index = local.indexOf(separator)
  return index > 0 ? local.slice(0, index) : local
}

/**
 * The inbox a lowercased bare address reaches, for counting mails per recipient. It folds:
 *
 * - the plus-tag, from the first `+` to the `@`, on every domain;
 * - Gmail dots: on `gmail.com` and `googlemail.com` the dots in the local part go and both
 *   domains read as `gmail.com`;
 * - Fastmail subdomain addressing: `anything@jane.fastmail.com` reads as `jane@fastmail.com`,
 *   and the same on `fastmail.fm`;
 * - Yahoo disposable addresses: on `yahoo.com` the local part is cut at the first `-`.
 *
 * A cut that would leave the local part empty keeps it whole. So `j.ane+news@googlemail.com` and
 * `jane@gmail.com` share one budget. Only a limiter key: mail still goes to the address as typed.
 */
export function mailboxOf(address: string): string {
  const at = address.lastIndexOf("@")
  let local = cutAt(address.slice(0, at), "+")
  let domain = address.slice(at + 1)
  const dot = domain.indexOf(".")
  const parent = domain.slice(dot + 1)
  const form = ALIASES.get(domain)
  if (dot > 0 && ALIASES.get(parent) === "subdomain") {
    local = domain.slice(0, dot)
    domain = parent
  } else if (form === "gmail") {
    local = local.replaceAll(".", "")
    domain = "gmail.com"
  } else if (form === "hyphen") {
    local = cutAt(local, "-")
  }
  return `${local}@${domain}`
}
