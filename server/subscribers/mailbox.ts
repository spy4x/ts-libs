/** Domains Google delivers to one inbox, which ignores dots in the local part. */
const GMAIL_DOMAINS = new Set(["gmail.com", "googlemail.com"])

/**
 * The inbox a lowercased bare address reaches, for counting mails per recipient: the plus-tag
 * (from the first `+` to the `@`) is cut, and for `gmail.com` and `googlemail.com` the dots in the
 * local part go and both domains read as `gmail.com`. So `j.ane+news@googlemail.com` and
 * `jane@gmail.com` share one budget. Only a limiter key: mail still goes to the address as typed.
 */
export function mailboxOf(address: string): string {
  const at = address.lastIndexOf("@")
  let local = address.slice(0, at)
  let domain = address.slice(at + 1)
  const plus = local.indexOf("+")
  if (plus !== -1) local = local.slice(0, plus)
  if (GMAIL_DOMAINS.has(domain)) {
    local = local.replaceAll(".", "")
    domain = "gmail.com"
  }
  return `${local}@${domain}`
}
