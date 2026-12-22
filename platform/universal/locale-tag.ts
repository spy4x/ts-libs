/** The first canonical tag, or undefined if Intl rejects the locale or returns no tags. */
export function canonicalLocaleTag(locale: string): string | undefined {
  try {
    return Intl.getCanonicalLocales(locale)[0]
  } catch {
    return undefined
  }
}
