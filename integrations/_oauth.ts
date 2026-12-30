import { TOKEN_SHAPE, webUrl } from "./_json-request.ts"

export const checkString = (value: unknown, name: string): string | undefined =>
  typeof value === "string" && TOKEN_SHAPE.test(value)
    ? undefined
    : `invalid options: ${name} must be a non-empty string without spaces`

interface AuthorizeOptions {
  clientId: string
  redirectUri: string
  state: string
  scopes?: readonly string[]
}

/** Build a consent URL with the provider's scope syntax and optional consent parameters. */
export const authorizeUrl = (
  options: AuthorizeOptions,
  endpoint: string,
  defaultScopes: readonly string[],
  scopePattern: RegExp,
  extra?: Record<string, string>,
): string => {
  const problem = checkString(options?.clientId, "clientId") ??
    checkString(options?.state, "state") ??
    (webUrl(options?.redirectUri) === undefined
      ? "invalid options: redirectUri must be an http or https URL"
      : undefined)
  if (problem !== undefined) throw new TypeError(problem)
  const scopes = options.scopes ?? defaultScopes
  if (scopes.length === 0 || !scopes.every((scope) => scopePattern.test(scope))) {
    throw new TypeError("invalid options: scopes must be a non-empty list of scope names")
  }
  const url = new URL(endpoint)
  url.search = new URLSearchParams({
    response_type: "code",
    client_id: options.clientId,
    redirect_uri: options.redirectUri,
    state: options.state,
    scope: scopes.join(" "),
    ...extra,
  }).toString()
  return url.href
}
