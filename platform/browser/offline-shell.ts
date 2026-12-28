/**
 * App-shell cache for a service worker: the page and its scripts, styles and images stay in the
 * browser's cache, so a single-page app opens with no network.
 *
 * The rules, in order of request:
 *
 * - Never touched: non-GET requests, other origins, and any path under a configured prefix
 *   (default `/api`). Data belongs to the app's own offline store, never to this cache.
 * - Requests with a `Range` header always use the network, even when the whole file is cached.
 * - Files under `/assets/` (a build names them by content hash) are answered cache-first.
 * - Everything else is network-first, so a deploy shows at once; the cache answers only when the
 *   network fails, from a copy stored earlier.
 * - Only shell files are stored, and only complete (status 200), unredirected responses: a page
 *   load (`navigate`) that answers `text/html`, under one key (default `/`) because every route
 *   of a single-page app is the same document; a non-`text/html` file under `/assets/`; and a
 *   non-`text/html` response for a URL of `shellUrls`, query included (install still stores HTML
 *   pages named in `shellUrls`). Install also stores the same-origin, non-`text/html` files the
 *   shell pages link to. Any other response passes through unstored, so the cache stays bounded
 *   and keeps no private data the app forgot to list in `neverCache`.
 * - If `shellUrls` lists `navigationKey` and an older `shell-*` cache exists, install rejects when
 *   it cannot store the page and its linked scripts. Reusing a cache keeps its previous page
 *   until the new scripts are stored. First installs, other links and secondary pages are
 *   best effort. Use content-hashed script URLs so new writes cannot replace older code.
 * - On sign-out, the page calls {@link clearShellRuntimeEntries} to delete every entry that is not
 *   a shell file, such as one an older version of this module stored.
 *
 * The worker's whole file is then the lines below. A browser cannot load a `.ts` URL or a `jsr:`
 * specifier, so bundle the worker (esbuild, Vite's worker build) before serving it:
 *
 * ```ts
 * import { installOfflineShell, type ShellScope } from "@spy4x/platform/browser/offline-shell"
 *
 * declare const self: ShellScope // the service worker's global scope
 * installOfflineShell(self, { shellUrls: ["/", "/config.json"] })
 * ```
 *
 * Nothing touches a global at import time: the worker scope and the cache storage are parameters.
 *
 * @module
 */

/** Cache surface this module needs; a real `Cache` fits. */
export interface ShellCache {
  /** The stored response for `request`, if any. */
  match: (request: Request | string) => Promise<Response | undefined>
  /** Stores `response` for `request`. */
  put: (request: Request | string, response: Response) => Promise<void>
  /** Fetches `request` and stores its response. */
  add: (request: Request | string) => Promise<void>
}

/** Cache storage surface; a real `CacheStorage` fits. */
export interface ShellCacheStorage {
  /** Opens the cache called `name`, creating it when missing. */
  open: (name: string) => Promise<ShellCache>
  /** The names of every cache. */
  keys: () => Promise<string[]>
  /** Deletes the cache called `name`; answers whether there was one. */
  delete: (name: string) => Promise<boolean>
}

/** The parts of an `ExtendableEvent` this module uses. */
export interface ShellEvent {
  /** Keeps the worker alive until `promise` settles. */
  waitUntil: (promise: Promise<unknown>) => void
}

/** The parts of a `FetchEvent` this module uses. */
export interface ShellFetchEvent extends ShellEvent {
  /** The request the page made. */
  request: Request
  /** Answers the request with `response` instead of the network. */
  respondWith: (response: Promise<Response>) => void
}

/** The parts of a `message` event this module uses. */
export interface ShellMessageEvent {
  /** What the page posted, such as {@link SKIP_WAITING_MESSAGE}. */
  data?: unknown
}

/** The parts of the service-worker global scope this module uses; `self` fits. */
export interface ShellScope {
  /** The worker's location; only its origin is read. */
  location: { origin: string }
  /** Whether the device reports a network connection. */
  navigator: { onLine: boolean }
  /** The origin's cache storage. */
  caches: ShellCacheStorage
  /** The pages this worker controls; `claim` takes over the open ones. */
  clients: { claim: () => Promise<void> }
  /** Activates a waiting worker without waiting for every tab to close. */
  skipWaiting: () => Promise<void> | void
  /** The worker's `fetch`, for requests the shell does not answer from the cache. */
  fetch: (input: Request | string, init?: RequestInit) => Promise<Response>
  /** `any` because the real scope types each event name's listener differently. */
  // deno-lint-ignore no-explicit-any
  addEventListener(type: string, listener: (event: any) => void): void
}

/** Options of {@link installOfflineShell}. */
export interface OfflineShellOptions {
  /** URLs stored when the worker installs: the page and the files it needs before it renders. */
  shellUrls: string[]
  /** Cache name. Caches named `shell-*` with another name are deleted on activate. Default `shell-v1`. */
  cacheName?: string
  /** Paths the worker leaves alone, each matching itself and everything below it. Default `["/api"]`. */
  neverCache?: string[]
  /** Path prefix served cache-first. Default `/assets/`. */
  assetsPrefix?: string
  /** Key a page load is stored and served under. Default `/`. */
  navigationKey?: string
  /**
   * Also store every same-origin file the shell pages name in `src` or `href` (their hashed
   * scripts and styles), so the first offline start has them. Default `true`.
   */
  precacheLinkedFiles?: boolean
}

/** The message `SWUpdater` posts to a waiting worker; {@link installOfflineShell} acts on it. */
export const SKIP_WAITING_MESSAGE: { action: "skipWaiting" } = { action: "skipWaiting" }

/** Whether `pathname` is `base` or below it (`/api` matches `/api` and `/api/x`, not `/apix`). */
export function isUnderPath(pathname: string, base: string): boolean {
  const prefix = base.replace(/\/+$/, "")
  return pathname === prefix || pathname.startsWith(`${prefix}/`)
}

/** Same-origin paths named by `src="..."` and `href="..."` in `html`. */
export function linkedPaths(html: string): string[] {
  return [...html.matchAll(/(?:src|href)="(\/(?!\/)[^"#]+)(?:#[^"]*)?"/g)].map((match) => match[1])
}

/**
 * Register the install, activate, fetch and message listeners that keep the app shell offline.
 *
 * @param scope The worker global scope (`self`).
 * @param options See {@link OfflineShellOptions}.
 */
export function installOfflineShell(scope: ShellScope, options: OfflineShellOptions): void {
  const { cacheName, neverCache, assetsPrefix, navigationKey, linked } = withDefaults(options)
  const isShellUrl = (url: URL): boolean => isWorkerUrl(url, scope.location.origin, neverCache)
  const shellHrefs = new Set(
    options.shellUrls.map((url) => new URL(url, scope.location.origin).href),
  )

  const navigationHref = new URL(navigationKey, scope.location.origin).href
  const isOlderShellCache = (name: string): boolean =>
    name.startsWith("shell-") && name !== cacheName

  const isShellRequest = (request: Request): boolean =>
    request.method === "GET" && isShellUrl(new URL(request.url))

  /** `fetch`, tried once more while the browser says it is online (a network change mid-request). */
  const fetchWithRetry = async (request: Request): Promise<Response> => {
    try {
      return await scope.fetch(request.clone())
    } catch (error) {
      if (scope.navigator.onLine) return await scope.fetch(request)
      throw error
    }
  }

  const precache = async (): Promise<void> => {
    const existingCaches = await scope.caches.keys()
    const hasOlderCache = existingCaches.some(isOlderShellCache)
    const hadOwnCache = existingCaches.includes(cacheName)
    const cache = await scope.caches.open(cacheName)
    const linkedUrls = new Set<string>()
    const pendingScripts = new Set<string>()
    let page: Response | undefined
    await Promise.allSettled([...shellHrefs].map(async (url) => {
      const response = await scope.fetch(url, { cache: "reload" })
      const navigation = url === navigationHref
      if (response.status !== 200 || response.redirected) return
      if (navigation && !isHtml(response)) return
      if (!navigation) {
        // A secondary shell URL may also be a script used by the active page.
        if (hadOwnCache && isHtml(response)) {
          const previous = await cache.match(url)
          if (previous && !isHtml(previous)) return
        }
        await cache.put(url, response.clone())
      }
      if (linked && isHtml(response)) {
        const html = await (navigation ? response.clone() : response).text()
        const scripts = new Set<string>()
        if (navigation) {
          for (const [tag] of html.matchAll(/<!--.*?(?:-->|$)|<script\s[^<>]*>/gis)) {
            if (tag.startsWith("<!--")) continue
            const path = /\ssrc="([^"#]+)/.exec(tag)?.[1]
            if (path) scripts.add(path)
          }
        }
        for (const path of linkedPaths(html)) {
          // A link may resolve to another host (`/\host/x`) or into an API path.
          const target = new URL(path, scope.location.origin)
          if (target.href !== navigationHref && isShellUrl(target)) {
            linkedUrls.add(target.href)
            if (scripts.has(path)) pendingScripts.add(target.href)
          }
        }
      }
      if (navigation) page = response
    }))
    await Promise.allSettled([...linkedUrls].map(async (href) => {
      const response = await scope.fetch(href)
      if (response.status === 200 && !response.redirected && !isHtml(response)) {
        await cache.put(href, response)
        pendingScripts.delete(href)
      }
    }))
    // Publishing the page last also protects the active worker reading this same cache.
    if (page && (pendingScripts.size === 0 || (!hasOlderCache && !hadOwnCache))) {
      try {
        await cache.put(navigationKey, page)
        return
      } catch {
        // Handle a failed page write like a failed download.
      }
    }
    if (shellHrefs.has(navigationHref) && hasOlderCache) {
      if (!hadOwnCache) await scope.caches.delete(cacheName).catch(() => {})
      throw new Error(`Offline shell install failed: could not cache ${navigationKey}`)
    }
  }

  scope.addEventListener("install", (event: ShellEvent) => {
    event.waitUntil(precache())
  })

  scope.addEventListener("activate", (event: ShellEvent) => {
    event.waitUntil((async () => {
      for (const name of await scope.caches.keys()) {
        if (isOlderShellCache(name)) await scope.caches.delete(name)
      }
      // Take over the page that registered this worker, so its next requests are cached too.
      await scope.clients.claim()
    })())
  })

  scope.addEventListener("fetch", (event: ShellFetchEvent) => {
    const { request } = event
    if (!isShellRequest(request)) return
    const url = new URL(request.url)
    event.respondWith((async () => {
      const cache = await scope.caches.open(cacheName).catch(() => undefined)
      if (!cache) return fetchWithRetry(request)
      const hasRange = request.headers.has("range")
      // HTML cached for a script or style is a poisoned entry (stored before a file-type check
      // existed): it is a miss, so the network answer below replaces it. A page load may be HTML,
      // and so may a `shellUrls` file read by `fetch()`, which names no destination.
      const navigate = request.mode === "navigate"
      const mayBeHtml = navigate || (shellHrefs.has(url.href) && !request.destination)
      if (url.pathname.startsWith(assetsPrefix) && !hasRange) {
        const cached = await cache.match(request).catch(() => undefined)
        if (cached && (mayBeHtml || !isHtml(cached))) return cached
      }
      const key = navigate ? navigationKey : request
      try {
        const response = await fetchWithRetry(request)
        // A failed cache write must not fail a response that arrived.
        // Only a whole answer (200) is kept: a 206 slice would later answer a request for the file.
        // Only HTML may become the offline page: opening an icon's URL must not replace the app.
        // Non-page responses must not be HTML either: an SPA fallback must not replace a script.
        // Only shell files are kept: anything else would grow the cache without bound and could
        // keep a person's data on the device after sign-out.
        const isShellFile = navigate
          ? isHtml(response)
          : !isHtml(response) && (url.pathname.startsWith(assetsPrefix) || shellHrefs.has(url.href))
        if (response.status === 200 && !response.redirected && isShellFile) {
          event.waitUntil(cache.put(key, response.clone()).catch(() => {}))
        }
        return response
      } catch (error) {
        if (hasRange) throw error
        const cached = await cache.match(key).catch(() => undefined)
        if (cached) return cached
        throw error
      }
    })())
  })

  scope.addEventListener("message", (event: ShellMessageEvent) => {
    const data = event.data as { action?: unknown } | null | undefined
    if (data?.action === SKIP_WAITING_MESSAGE.action) void scope.skipWaiting()
  })
}

/** Cache surface {@link clearShellRuntimeEntries} needs; a real `Cache` fits. */
export interface ShellEntryCache {
  /** The request of every stored entry. */
  keys: () => Promise<readonly Request[]>
  /** Deletes the entry for `request`; answers whether there was one. */
  delete: (request: Request | string) => Promise<boolean>
  /** The stored response for `request`, if any. */
  match: (request: Request | string) => Promise<Response | undefined>
}

/** Cache storage surface {@link clearShellRuntimeEntries} needs; a real `CacheStorage` fits. */
export interface ShellEntryCacheStorage {
  /** Whether a cache called `name` exists. */
  has: (name: string) => Promise<boolean>
  /** Opens the cache called `name`. */
  open: (name: string) => Promise<ShellEntryCache>
}

/** The parts of a page's global scope {@link clearShellRuntimeEntries} uses; `window` fits. */
export interface ShellClearScope {
  /** The origin's cache storage. */
  caches: ShellEntryCacheStorage
  /** The page's location; only its origin is read. */
  location: { origin: string }
}

/**
 * Delete every entry of the shell cache that is not a shell file, for an app's sign-out: anything
 * but the page-load key, the `shellUrls`, files under `assetsPrefix`, and (unless
 * `precacheLinkedFiles` is `false`) the same-origin files the cached shell pages link to. Such
 * entries come from an older version of this module, which stored every same-origin response.
 * Does nothing, and creates no cache, when the worker never installed one.
 *
 * @param scope The page's global scope (`window`).
 * @param options The same options the worker passed to {@link installOfflineShell}.
 * @returns How many entries were deleted.
 */
export async function clearShellRuntimeEntries(
  scope: ShellClearScope,
  options: OfflineShellOptions,
): Promise<number> {
  const { cacheName, neverCache, assetsPrefix, navigationKey, linked } = withDefaults(options)
  if (!await scope.caches.has(cacheName)) return 0
  const cache = await scope.caches.open(cacheName)
  const origin = scope.location.origin
  const keep = new Set(
    [navigationKey, ...options.shellUrls].map((url) => new URL(url, origin).href),
  )
  if (linked) {
    for (const url of options.shellUrls) {
      const response = await cache.match(url)
      if (!response || !isHtml(response)) continue
      for (const path of linkedPaths(await response.text())) {
        const target = new URL(path, origin)
        if (isWorkerUrl(target, origin, neverCache)) keep.add(target.href)
      }
    }
  }
  let deleted = 0
  for (const request of await cache.keys()) {
    const url = new URL(request.url)
    if (keep.has(url.href) || url.pathname.startsWith(assetsPrefix)) continue
    if (await cache.delete(request)) deleted++
  }
  return deleted
}

/** {@link OfflineShellOptions} with every default filled in, shared by the worker and the page. */
function withDefaults(options: OfflineShellOptions) {
  return {
    cacheName: options.cacheName ?? "shell-v1",
    neverCache: options.neverCache ?? ["/api"],
    assetsPrefix: options.assetsPrefix ?? "/assets/",
    navigationKey: options.navigationKey ?? "/",
    linked: options.precacheLinkedFiles ?? true,
  }
}

/** Whether the worker may handle this URL: same origin and outside every `neverCache` path. */
function isWorkerUrl(url: URL, origin: string, neverCache: readonly string[]): boolean {
  return url.origin === origin && !neverCache.some((base) => isUnderPath(url.pathname, base))
}

function isHtml(response: Response): boolean {
  return response.headers.get("content-type")?.toLowerCase().startsWith("text/html") ?? false
}
