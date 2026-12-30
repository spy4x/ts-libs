import { isLoopbackHost } from "@spy4x/net/ip"
import { TOKEN_SHAPE } from "./_json-request.ts"
/** Resolve a bare URL or preset before checking any client-specific endpoint fields. */
export const modelEndpoint = <T extends { baseUrl: string }>(
  client: string,
  options: { baseUrl: string | T },
  presets: string,
  fromUrl: (baseUrl: string) => T,
): { endpoint: T; url: URL } => {
  if (typeof options !== "object" || options === null) {
    throw new TypeError(`${client}: expected an options object`)
  }
  const endpoint = typeof options.baseUrl === "string" ? fromUrl(options.baseUrl) : options.baseUrl
  if (typeof endpoint !== "object" || endpoint === null || typeof endpoint.baseUrl !== "string") {
    throw new TypeError(`${client}: baseUrl must be a URL or an endpoint from ${presets}`)
  }
  let url: URL
  try {
    url = new URL(endpoint.baseUrl)
  } catch {
    throw new TypeError(`${client}: baseUrl is not a valid URL`)
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new TypeError(`${client}: baseUrl must be http or https`)
  }
  if (url.username !== "" || url.password !== "" || url.search !== "" || url.hash !== "") {
    throw new TypeError(`${client}: baseUrl must not carry credentials, a query or a hash`)
  }
  return { endpoint, url }
}

/** Validate the key and its destination before the model, including for key-optional endpoints. */
export const modelApiKey = (
  client: string,
  options: { apiKey?: string; model: string },
  endpoint: { keyRequired: boolean },
  url: URL,
): string | undefined => {
  const { apiKey } = options
  if (apiKey !== undefined && (typeof apiKey !== "string" || !TOKEN_SHAPE.test(apiKey))) {
    throw new TypeError(`${client}: apiKey must be printable ASCII without spaces`)
  }
  if (apiKey === undefined && endpoint.keyRequired !== false) {
    throw new TypeError(`${client}: apiKey is required for this endpoint`)
  }
  if (apiKey !== undefined && url.protocol === "http:" && !isLoopbackHost(url.hostname)) {
    throw new TypeError(`${client}: an apiKey is sent only over https or to localhost`)
  }
  if (typeof options.model !== "string" || options.model.trim() === "") {
    throw new TypeError(`${client}: model is required`)
  }
  return apiKey
}

export const modelTimeout = (client: string, timeoutMs: number): number => {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new TypeError(`${client}: timeoutMs must be a positive number`)
  }

  return timeoutMs
}
