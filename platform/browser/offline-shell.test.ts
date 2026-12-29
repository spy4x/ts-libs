import { describe, it } from "@std/testing/bdd"
import { expect } from "@std/expect"

import {
  clearShellRuntimeEntries,
  installOfflineShell,
  isUnderPath,
  linkedPaths,
  type OfflineShellOptions,
  type ShellCache,
  type ShellEntryCache,
  type ShellFetchEvent,
  type ShellScope,
} from "./offline-shell.ts"

const ORIGIN = "https://app.example.com"

/** Cache key as a string, query included: a request and its URL are the same entry. */
function keyOf(input: Request | string): string {
  const url = new URL(typeof input === "string" ? input : input.url, ORIGIN)
  return url.pathname + url.search
}

/** An in-memory cache whose `add` fetches through the fake network. */
class FakeCache implements ShellCache, ShellEntryCache {
  entries = new Map<string, Response>()
  constructor(private network: (url: string) => Promise<Response>) {}
  keys(): Promise<readonly Request[]> {
    return Promise.resolve([...this.entries.keys()].map((key) => new Request(new URL(key, ORIGIN))))
  }
  delete(input: Request | string): Promise<boolean> {
    return Promise.resolve(this.entries.delete(keyOf(input)))
  }
  match(input: Request | string): Promise<Response | undefined> {
    return Promise.resolve(this.entries.get(keyOf(input))?.clone())
  }
  put(input: Request | string, response: Response): Promise<void> {
    this.entries.set(keyOf(input), response)
    return Promise.resolve()
  }
  async add(input: Request | string): Promise<void> {
    const response = await this.network(typeof input === "string" ? input : input.url)
    if (!response.ok) throw new Error(`bad status ${response.status}`)
    this.entries.set(keyOf(input), response)
  }
}

/** A fake worker scope with a controllable network and cache storage. */
function setup(options: Partial<OfflineShellOptions> = {}, stores = new Map<string, FakeCache>()) {
  const net = {
    online: true,
    navigatorOnLine: false,
    calls: [] as string[],
    hrefs: [] as string[],
    responses: new Map<string, () => Response>(),
  }
  const network = (input: Request | string): Promise<Response> => {
    const url = typeof input === "string" ? new URL(input, ORIGIN).href : input.url
    net.calls.push(new URL(url, ORIGIN).pathname)
    net.hrefs.push(new URL(url, ORIGIN).href)
    if (!net.online) return Promise.reject(new TypeError(`offline`))
    const make = net.responses.get(new URL(url).pathname)
    return Promise.resolve(make ? make() : new Response(`net:${new URL(url).pathname}`))
  }
  net.responses.set("/", () => new Response("net:/", { headers: { "content-type": "text/html" } }))
  const listeners = new Map<string, (event: never) => void>()
  const state = { skipped: 0, claimed: 0 }
  const scope: ShellScope = {
    location: { origin: ORIGIN },
    navigator: {
      get onLine() {
        return net.navigatorOnLine
      },
    },
    caches: {
      open: (name) => {
        if (!stores.has(name)) stores.set(name, new FakeCache(network))
        return Promise.resolve(stores.get(name)!)
      },
      keys: () => Promise.resolve([...stores.keys()]),
      delete: (name) => Promise.resolve(stores.delete(name)),
    },
    clients: { claim: () => Promise.resolve(void state.claimed++) },
    skipWaiting: () => {
      state.skipped++
    },
    fetch: network,
    addEventListener: (type, listener) => void listeners.set(type, listener),
  }
  installOfflineShell(scope, { shellUrls: ["/"], ...options })

  /** Fire a lifecycle event and wait for what the worker asked to wait on. */
  async function lifecycle(type: "install" | "activate"): Promise<void> {
    const waits: Promise<unknown>[] = []
    ;(listeners.get(type) as (e: unknown) => void)({
      waitUntil: (p: Promise<unknown>) => waits.push(p),
    })
    await Promise.all(waits)
  }

  /** Send a request through the fetch listener; `null` when the worker did not respond. */
  async function request(
    url: string,
    init: RequestInit & { mode?: RequestMode; destination?: RequestDestination } = {},
  ): Promise<{ response: Response | null }> {
    const { mode, destination, ...rest } = init
    const req = new Request(new URL(url, ORIGIN), rest)
    // A script cannot build a navigate request, so shadow the getter the worker reads.
    if (mode === "navigate") Object.defineProperty(req, "mode", { value: "navigate" })
    // The browser sets it from the element that asked, so shadow that getter too.
    if (destination) Object.defineProperty(req, "destination", { value: destination })
    let responded: Promise<Response> | null = null
    const waits: Promise<unknown>[] = []
    const event: ShellFetchEvent = {
      request: req,
      respondWith: (p) => {
        responded = p
      },
      waitUntil: (p) => void waits.push(p),
    }
    ;(listeners.get("fetch") as (e: unknown) => void)(event)
    const response = responded ? await responded : null
    await Promise.all(waits)
    return { response }
  }

  const cache = () => {
    const c = stores.get(options.cacheName ?? "shell-v1")
    return c ? c.entries : new Map<string, Response>()
  }

  /** The page's side: clear the shell cache with the options the worker got. */
  const clear = (): Promise<number> =>
    clearShellRuntimeEntries({
      location: { origin: ORIGIN },
      caches: {
        has: (name) => Promise.resolve(stores.has(name)),
        open: (name) => scope.caches.open(name) as Promise<FakeCache>,
      },
    }, { shellUrls: ["/"], ...options })

  return { net, scope, listeners, state, stores, lifecycle, request, cache, clear }
}

describe("isUnderPath", () => {
  it("matches the path itself and everything below, not a longer sibling", () => {
    expect([
      isUnderPath("/api", "/api"),
      isUnderPath("/api/tasks", "/api"),
      isUnderPath("/apix", "/api"),
      isUnderPath("/api/x", "/api/"),
    ]).toEqual([true, true, false, true])
  })
})

describe("linkedPaths", () => {
  it("lists same-origin src and href paths, without fragments or other origins", () => {
    const html =
      `<script src="/assets/a.js"></script><link href="/assets/a.css"><a href="/x#top"></a><img src="https://cdn.example.com/i.png"><script src="//cdn.example.com/y.js">`
    expect(linkedPaths(html)).toEqual(["/assets/a.js", "/assets/a.css", "/x"])
  })
})

describe("install", () => {
  const invalidPages = [
    ["204 HTML", new Response(null, { status: 204, headers: { "content-type": "text/html" } })],
    ["200 plain text", new Response("maintenance")],
  ] as const
  for (const [label, response] of invalidPages) {
    it(`keeps the old page and rejects an update with ${label}`, async () => {
      const s = setup({ cacheName: "shell-v2" })
      const old = await s.scope.caches.open("shell-v1")
      await old.put("/", new Response("old shell"))
      s.net.responses.set("/", () => response.clone())
      await expect(s.lifecycle("install")).rejects.toThrow("could not cache /")
      expect([...s.stores.keys()]).toEqual(["shell-v1"])
      expect(await (await old.match("/"))!.text()).toBe("old shell")
    })

    it(`skips ${label} on first install`, async () => {
      const s = setup()
      s.net.responses.set("/", () => response.clone())
      await s.lifecycle("install")
      expect(s.cache().size).toBe(0)
    })
  }

  it("does not store a non-HTML navigation page through a link on another page", async () => {
    const s = setup({ navigationKey: "/app", shellUrls: ["/", "/app"] })
    s.net.responses.set(
      "/",
      () => new Response('<a href="/app">App</a>', { headers: { "content-type": "text/html" } }),
    )
    await s.lifecycle("install")
    expect([...s.cache().keys()]).toEqual(["/"])
  })

  it("stores the shell URLs and the files the page names", async () => {
    const s = setup({ shellUrls: ["/", "/config.json"] })
    s.net.responses.set(
      "/",
      () =>
        new Response(`<script src="/assets/app-1.js"></script>`, {
          headers: { "content-type": "text/html" },
        }),
    )
    await s.lifecycle("install")
    expect([...s.cache().keys()].sort()).toEqual(["/", "/assets/app-1.js", "/config.json"])
  })

  it("does not store a shell URL that answers with an error", async () => {
    const s = setup({ shellUrls: ["/", "/config.json"] })
    s.net.responses.set("/config.json", () => new Response("nope", { status: 404 }))
    await s.lifecycle("install")
    expect([...s.cache().keys()]).toEqual(["/"])
  })

  it("still installs when a linked file fails to load", async () => {
    const s = setup()
    s.net.responses.set(
      "/",
      () =>
        new Response(`<script src="/assets/a.js"></script><script src="/assets/b.js"></script>`, {
          headers: { "content-type": "text/html" },
        }),
    )
    s.net.responses.set("/assets/b.js", () => new Response("", { status: 500 }))
    await s.lifecycle("install")
    expect([...s.cache().keys()].sort()).toEqual(["/", "/assets/a.js"])
  })

  it("skips a linked file that answers HTML", async () => {
    const s = setup()
    s.net.responses.set(
      "/",
      () =>
        new Response(
          `<script src="/assets/ok.js"></script>` +
            `<script src="/assets/html.js"></script>` +
            `<script src="/assets/upper.js"></script>`,
          { headers: { "content-type": "text/html" } },
        ),
    )
    s.net.responses.set(
      "/assets/ok.js",
      () => new Response("ok", { headers: { "content-type": "text/javascript" } }),
    )
    s.net.responses.set(
      "/assets/html.js",
      () => new Response("<html>", { headers: { "content-type": "text/html; charset=utf-8" } }),
    )
    s.net.responses.set(
      "/assets/upper.js",
      () => new Response("<html>", { headers: { "content-type": "TEXT/HTML" } }),
    )
    await s.lifecycle("install")
    expect([...s.cache().keys()].sort()).toEqual(["/", "/assets/ok.js"])
  })

  it("skips a linked file that was redirected", async () => {
    const s = setup()
    s.net.responses.set(
      "/",
      () =>
        new Response(
          `<script src="/assets/ok.js"></script><script src="/assets/redir.js"></script>`,
          { headers: { "content-type": "text/html" } },
        ),
    )
    s.net.responses.set("/assets/redir.js", () => {
      const response = new Response("login")
      Object.defineProperty(response, "redirected", { value: true })
      return response
    })
    await s.lifecycle("install")
    expect([...s.cache().keys()].sort()).toEqual(["/", "/assets/ok.js"])
  })

  it("skips a linked file with a non-200 status without failing install", async () => {
    const s = setup()
    s.net.responses.set(
      "/",
      () =>
        new Response(
          `<script src="/assets/ok.js"></script>` +
            `<script src="/assets/partial.js"></script>` +
            `<script src="/assets/missing.js"></script>`,
          { headers: { "content-type": "text/html" } },
        ),
    )
    s.net.responses.set("/assets/partial.js", () => new Response("slice", { status: 206 }))
    s.net.responses.set("/assets/missing.js", () => new Response("nope", { status: 404 }))
    await s.lifecycle("install")
    expect([...s.cache().keys()].sort()).toEqual(["/", "/assets/ok.js"])
  })

  it("installs with no network at all", async () => {
    const s = setup()
    s.net.online = false
    await s.lifecycle("install")
    expect(s.cache().size).toBe(0)
  })

  it("never requests or stores a linked file in a neverCache path or on another host", async () => {
    const s = setup()
    const html = [
      `/api/logout`,
      `/\\evil.example/x.js`,
      `/\t/tab.example/y.png`,
      `/assets/ok.js`,
    ].map((path) => `<script src="${path}"></script>`).join("")
    s.net.responses.set(
      "/",
      () => new Response(html, { headers: { "content-type": "text/html" } }),
    )
    await s.lifecycle("install")
    expect(s.net.hrefs.every((href) => href.startsWith(ORIGIN))).toBe(true)
    expect(s.net.calls.sort()).toEqual(["/", "/assets/ok.js"])
    expect([...s.cache().keys()].sort()).toEqual(["/", "/assets/ok.js"])
  })

  it("reads links only from HTML responses", async () => {
    const s = setup({ shellUrls: ["/", "/data.txt"] })
    s.net.responses.set(
      "/data.txt",
      () =>
        new Response(`<script src="/assets/a.js"></script>`, {
          headers: { "content-type": "text/plain" },
        }),
    )
    await s.lifecycle("install")
    expect([...s.cache().keys()].sort()).toEqual(["/", "/data.txt"])
  })

  it("does not keep a redirected shell response", async () => {
    const s = setup()
    s.net.responses.set("/", () => {
      const response = new Response("login page", { headers: { "content-type": "text/html" } })
      Object.defineProperty(response, "redirected", { value: true })
      return response
    })
    await s.lifecycle("install")
    expect(s.cache().size).toBe(0)
  })

  it("reads linked files from a shell page whose Content-Type case differs", async () => {
    const s = setup()
    s.net.responses.set(
      "/",
      () =>
        new Response(`<script src="/assets/a.js"></script>`, {
          headers: { "content-type": "TEXT/HTML" },
        }),
    )
    await s.lifecycle("install")
    expect([...s.cache().keys()].sort()).toEqual(["/", "/assets/a.js"])
  })

  it("skips linked files when precacheLinkedFiles is off", async () => {
    const s = setup({ precacheLinkedFiles: false })
    s.net.responses.set(
      "/",
      () =>
        new Response(`<script src="/assets/a.js"></script>`, {
          headers: { "content-type": "text/html" },
        }),
    )
    await s.lifecycle("install")
    expect([...s.cache().keys()]).toEqual(["/"])
  })

  it("rejects install and keeps the older shell cache when offline during an update", async () => {
    const s = setup({ cacheName: "shell-v2" })
    const oldCache = await s.scope.caches.open("shell-v1")
    await oldCache.put("/", new Response("old shell"))
    s.net.online = false
    await expect(s.lifecycle("install")).rejects.toThrow("could not cache /")
    expect([...s.stores.keys()]).toEqual(["shell-v1"])
    expect(await (await oldCache.match("/"))!.text()).toBe("old shell")
  })

  it("rejects an offline update and keeps both existing shell caches", async () => {
    const s = setup({ cacheName: "shell-v2" })
    const oldCache = await s.scope.caches.open("shell-v1")
    const ownCache = await s.scope.caches.open("shell-v2")
    await oldCache.put("/", new Response("old shell"))
    await ownCache.put("/", new Response("waiting shell"))
    s.net.online = false
    await expect(s.lifecycle("install")).rejects.toThrow("could not cache /")
    expect([...s.stores.keys()]).toEqual(["shell-v1", "shell-v2"])
    expect(await (await oldCache.match("/"))!.text()).toBe("old shell")
    expect(await (await ownCache.match("/"))!.text()).toBe("waiting shell")
  })

  it("rejects install and keeps the older shell cache when the page answers 502", async () => {
    const s = setup({ cacheName: "shell-v2" })
    const oldCache = await s.scope.caches.open("shell-v1")
    await oldCache.put("/", new Response("old shell"))
    s.net.responses.set("/", () => new Response("bad gateway", { status: 502 }))
    await expect(s.lifecycle("install")).rejects.toThrow("could not cache /")
    expect([...s.stores.keys()]).toEqual(["shell-v1"])
    expect(await (await oldCache.match("/"))!.text()).toBe("old shell")
  })

  it("rejects install and keeps the older shell cache when the page redirects", async () => {
    const s = setup({ cacheName: "shell-v2" })
    const oldCache = await s.scope.caches.open("shell-v1")
    await oldCache.put("/", new Response("old shell"))
    s.net.responses.set("/", () => {
      const response = new Response("login page", { headers: { "content-type": "text/html" } })
      Object.defineProperty(response, "redirected", { value: true })
      return response
    })
    await expect(s.lifecycle("install")).rejects.toThrow("could not cache /")
    expect([...s.stores.keys()]).toEqual(["shell-v1"])
    expect(await (await oldCache.match("/"))!.text()).toBe("old shell")
  })

  it("rejects install and keeps the older shell cache when cache.put fails", async () => {
    const s = setup({ cacheName: "shell-v2" })
    const oldCache = await s.scope.caches.open("shell-v1")
    await oldCache.put("/", new Response("old shell"))
    const open = s.scope.caches.open
    s.scope.caches.open = async (name) => {
      const cache = await open(name)
      if (name === "shell-v2") {
        cache.put = () => Promise.reject(new Error("quota"))
      }
      return cache
    }
    await expect(s.lifecycle("install")).rejects.toThrow("could not cache /")
    expect([...s.stores.keys()]).toEqual(["shell-v1"])
    expect(await (await oldCache.match("/"))!.text()).toBe("old shell")
  })

  it("rejects install when a custom navigationKey fails during an update", async () => {
    const s = setup({
      cacheName: "shell-v2",
      navigationKey: "/app",
      shellUrls: ["/app", "/config.json"],
    })
    const oldCache = await s.scope.caches.open("shell-v1")
    await oldCache.put("/app", new Response("old app"))
    s.net.responses.set("/app", () => new Response("bad gateway", { status: 502 }))
    await expect(s.lifecycle("install")).rejects.toThrow("could not cache /app")
    expect([...s.stores.keys()]).toEqual(["shell-v1"])
    expect(await (await oldCache.match("/app"))!.text()).toBe("old app")
  })

  it("stores the updated HTML page and skips a secondary 204 response", async () => {
    const s = setup({ cacheName: "shell-v2", shellUrls: ["/", "/config.json"] })
    const oldCache = await s.scope.caches.open("shell-v1")
    await oldCache.put("/", new Response("old shell"))
    s.net.responses.set("/config.json", () => new Response(null, { status: 204 }))
    await s.lifecycle("install")
    expect(await s.cache().get("/")!.text()).toBe("net:/")
    expect([...s.cache().keys()]).toEqual(["/"])
  })

  const html = (body: string) => new Response(body, { headers: { "content-type": "text/html" } })
  const oldPage = '<script src="/assets/old.js"></script>'
  const newPage = '<script src="/assets/new.js"></script>'

  async function offlineWorker() {
    const active = setup()
    active.net.responses.set("/", () => html(oldPage))
    await active.lifecycle("install")
    active.net.online = false
    return active
  }

  async function expectOldShell(active: ReturnType<typeof setup>) {
    const page = await active.request("/", { mode: "navigate" })
    expect(await page.response!.text()).toBe(oldPage)
    const script = await active.request("/assets/old.js", { destination: "script" })
    expect(await script.response!.text()).toBe("net:/assets/old.js")
  }

  // #1792
  for (const fails of [false, true]) {
    const outcome = fails ? "fails" : "succeeds"
    it(`serves the old page while a shared-cache script write waits then ${outcome}`, async () => {
      const active = await offlineWorker()
      const next = setup({}, active.stores)
      next.net.responses.set("/", () => html(newPage))
      const cache = await next.scope.caches.open("shell-v1")
      const started = Promise.withResolvers<void>()
      const resume = Promise.withResolvers<void>()
      const put = cache.put.bind(cache)
      cache.put = async (key, response) => {
        if (keyOf(key) === "/assets/new.js") {
          started.resolve()
          await resume.promise
          if (fails) throw new Error("quota")
        }
        await put(key, response)
      }
      const install = next.lifecycle("install")
      await started.promise
      try {
        await expectOldShell(active)
      } finally {
        resume.resolve()
        await install
      }
      if (fails) return await expectOldShell(active)
      const page = await active.request("/", { mode: "navigate" })
      expect(await page.response!.text()).toBe(newPage)
      const script = await active.request("/assets/new.js", { destination: "script" })
      expect(await script.response!.text()).toBe("net:/assets/new.js")
    })
  }

  for (
    const [label, make] of [
      ["unavailable", () => {
        throw new TypeError("offline")
      }],
      ["partial", () => new Response("", { status: 206 })],
      ["redirected", () => Object.defineProperty(new Response(), "redirected", { value: true })],
      ["HTML", () => html("fallback")],
    ] as const
  ) {
    it(`keeps the active shell when a new cache gets a script that is ${label}`, async () => {
      const active = await offlineWorker()
      const next = setup({ cacheName: "shell-v2" }, active.stores)
      next.net.responses.set("/", () =>
        html(
          newPage + '<link href="/b.js"><SCRIPT type="module" src="/b.js#entry"></SCRIPT>',
        ))
      next.net.responses.set("/b.js", make)
      await expect(next.lifecycle("install")).rejects.toThrow("could not cache /")
      expect([...active.stores.keys()]).toEqual(["shell-v1"])
      await expectOldShell(active)
    })
  }

  it("activates despite failed optional links and secondary scripts", async () => {
    const active = await offlineWorker()
    const s = setup({ cacheName: "shell-v2", shellUrls: ["/", "/help"] }, active.stores)
    s.net.responses.set("/", () =>
      html(
        newPage + newPage + '<link href="/missing"><script src="/api/private"></script>' +
          '<script src="//cdn.example.com/x"></script><script>start()</script>',
      ))
    s.net.responses.set("/help", () => html('<script src="/secondary.js"></script>'))
    for (const path of ["/missing", "/secondary.js"]) {
      s.net.responses.set(path, () => new Response("", { status: 500 }))
    }
    await s.lifecycle("install")
    await s.lifecycle("activate")
    expect([...s.stores.keys()]).toEqual(["shell-v2"])
    expect(s.net.calls.sort()).toEqual([
      "/",
      "/assets/new.js",
      "/help",
      "/missing",
      "/secondary.js",
    ])
    s.net.online = false
    const page = await s.request("/", { mode: "navigate" })
    expect(await page.response!.text()).toContain(newPage)
    const script = await s.request("/assets/new.js", { destination: "script" })
    expect(await script.response!.text()).toBe("net:/assets/new.js")
  })

  it("keeps a shared script when its shell URL returns fallback HTML", async () => {
    const active = await offlineWorker()
    const next = setup({ shellUrls: ["/", "/assets/old.js"] }, active.stores)
    next.net.responses.set("/", () => html(oldPage + newPage))
    next.net.responses.set("/assets/old.js", () => html("fallback"))
    await next.lifecycle("install")
    await expectOldShell(active)
  })

  it("activates when a commented script is missing", async () => {
    const active = await offlineWorker()
    const next = setup({ cacheName: "shell-v2" }, active.stores)
    const page = newPage + '<!-- <script src="/removed.js"></script> -->'
    next.net.responses.set("/", () => html(page))
    next.net.responses.set("/removed.js", () => new Response("", { status: 404 }))
    await next.lifecycle("install")
    await next.lifecycle("activate")
    expect([...next.stores.keys()]).toEqual(["shell-v2"])
    next.net.online = false
    const result = await next.request("/", { mode: "navigate" })
    expect(await result.response!.text()).toBe(page)
  })

  it("still installs when cacheName matches the existing cache and the page fails", async () => {
    const s = setup({ cacheName: "shell-v1" })
    const oldCache = await s.scope.caches.open("shell-v1")
    await oldCache.put("/", new Response("old shell"))
    s.net.online = false
    await s.lifecycle("install")
    expect([...s.stores.keys()]).toEqual(["shell-v1"])
    expect(await (await oldCache.match("/"))!.text()).toBe("old shell")
  })

  it("still installs offline when only an unrelated cache exists", async () => {
    const s = setup({ cacheName: "shell-v2" })
    await s.scope.caches.open("other")
    s.net.online = false
    await s.lifecycle("install")
    expect(s.cache().size).toBe(0)
  })

  it("still installs an update when navigationKey is not in shellUrls", async () => {
    const s = setup({
      cacheName: "shell-v2",
      navigationKey: "/",
      shellUrls: ["/config.json"],
    })
    const oldCache = await s.scope.caches.open("shell-v1")
    await oldCache.put("/", new Response("old shell"))
    await s.lifecycle("install")
    expect([...s.cache().keys()]).toEqual(["/config.json"])
  })
})

describe("activate", () => {
  it("deletes older shell caches, keeps unrelated ones, and claims clients", async () => {
    const s = setup({ cacheName: "shell-v2" })
    await s.scope.caches.open("shell-v1")
    await s.scope.caches.open("shell-v2")
    await s.scope.caches.open("other")
    await s.lifecycle("activate")
    expect([...s.stores.keys()].sort()).toEqual(["other", "shell-v2"])
    expect(s.state.claimed).toBe(1)
  })
})

describe("fetch", () => {
  it("returns network HTML or the network error when cache open fails", async () => {
    const s = setup()
    s.scope.caches.open = () => Promise.reject(new Error("storage"))
    const { response } = await s.request("/", { mode: "navigate" })
    expect(await response!.text()).toBe("net:/")
    s.net.online = false
    await expect(s.request("/", { mode: "navigate" })).rejects.toThrow("offline")
  })

  it("forwards Range and returns 206 when cache open fails", async () => {
    const s = setup()
    s.scope.caches.open = () => Promise.reject(new Error("storage"))
    s.scope.fetch = (request) => {
      expect((request as Request).headers.get("range")).toBe("bytes=3-5")
      return Promise.resolve(new Response("abc", { status: 206 }))
    }
    const { response } = await s.request("/assets/audio.mp3", { headers: { range: "bytes=3-5" } })
    expect([response!.status, await response!.text()]).toEqual([206, "abc"])
  })

  it("fetches an asset when cache match fails", async () => {
    const s = setup()
    const cache = await s.scope.caches.open("shell-v1")
    cache.match = () => Promise.reject(new Error("storage"))
    const { response } = await s.request("/assets/app.js")
    expect(await response!.text()).toBe("net:/assets/app.js")
    s.net.online = false
    await expect(s.request("/assets/app.js")).rejects.toThrow("offline")
  })

  it("answers a file under /assets/ from the cache without asking the network", async () => {
    const s = setup()
    const cache = await s.scope.caches.open("shell-v1")
    await cache.put("/assets/app-1.js", new Response("cached"))
    const { response } = await s.request("/assets/app-1.js")
    expect(await response!.text()).toBe("cached")
    expect(s.net.calls).toEqual([])
  })

  it("replaces a cached text/html entry under /assets/ with the network response", async () => {
    const s = setup()
    const cache = await s.scope.caches.open("shell-v1")
    await cache.put(
      "/assets/app.js",
      new Response("<!doctype html>", { headers: { "content-type": "text/html" } }),
    )
    const { response } = await s.request("/assets/app.js")
    expect(await response!.text()).toBe("net:/assets/app.js")
    expect(s.net.calls).toEqual(["/assets/app.js"])
    expect(await (await cache.match("/assets/app.js"))!.text()).toBe("net:/assets/app.js")
  })

  it("keeps serving an HTML shell file under /assets/ from the cache", async () => {
    const s = setup({ shellUrls: ["/", "/assets/help.html"] })
    const cache = await s.scope.caches.open("shell-v1")
    await cache.put(
      "/assets/help.html",
      new Response("cached help", { headers: { "content-type": "text/html" } }),
    )
    const { response } = await s.request("/assets/help.html")
    expect(await response!.text()).toBe("cached help")
    expect(s.net.calls).toEqual([])
  })

  it("replaces HTML cached for a script listed in shellUrls", async () => {
    const s = setup({ shellUrls: ["/", "/assets/app.js?v=1"] })
    const cache = await s.scope.caches.open("shell-v1")
    await cache.put(
      "/assets/app.js?v=1",
      new Response("<!doctype html>", { headers: { "content-type": "text/html" } }),
    )
    const { response } = await s.request("/assets/app.js?v=1", { destination: "script" })
    expect(await response!.text()).toBe("net:/assets/app.js")
    expect(await (await cache.match("/assets/app.js?v=1"))!.text()).toBe("net:/assets/app.js")
  })

  it("opens a cached HTML page under /assets/ without replacing the offline page", async () => {
    const s = setup()
    const html = { headers: { "content-type": "text/html" } }
    const cache = await s.scope.caches.open("shell-v1")
    await cache.put("/", new Response("home", html))
    await cache.put("/assets/help.html", new Response("cached help", html))
    s.net.responses.set("/assets/help.html", () => new Response("new help", html))
    const { response } = await s.request("/assets/help.html", { mode: "navigate" })
    expect(await response!.text()).toBe("cached help")
    expect(await (await cache.match("/"))!.text()).toBe("home")
    expect(s.net.calls).toEqual([])
  })

  it("asks the network for a partial (Range) request, even for a cached /assets/ file", async () => {
    const s = setup()
    const cache = await s.scope.caches.open("shell-v1")
    await cache.put("/assets/movie.mp4", new Response("whole file"))
    const { response } = await s.request("/assets/movie.mp4", { headers: { range: "bytes=0-9" } })
    expect(await response!.text()).toBe("net:/assets/movie.mp4")
  })

  it("rejects offline Range requests but serves the same file for an ordinary GET", async () => {
    const s = setup({ shellUrls: ["/", "/movie.mp4"] })
    const cache = await s.scope.caches.open("shell-v1")
    s.net.online = false
    for (const path of ["/assets/movie.mp4", "/movie.mp4"]) {
      const headers = { range: "bytes=3-5" }
      await expect(s.request(path, { headers })).rejects.toThrow("offline")
      await cache.put(path, new Response("whole file"))
      await expect(s.request(path, { headers })).rejects.toThrow("offline")
      await expect(s.request(path, { headers: { range: "" } })).rejects.toThrow("offline")
      const { response } = await s.request(path)
      expect(await response!.text()).toBe("whole file")
    }
  })

  it("returns a 206 partial answer to the page without storing it", async () => {
    const s = setup()
    s.net.responses.set(
      "/assets/movie.mp4",
      () => new Response("slice", { status: 206 }),
    )
    const { response } = await s.request("/assets/movie.mp4", { headers: { range: "bytes=0-4" } })
    expect([response!.status, await response!.text()]).toEqual([206, "slice"])
    expect(s.cache().size).toBe(0)
  })

  it("fetches an /assets/ file that is not cached yet, and stores it", async () => {
    const s = setup()
    const { response } = await s.request("/assets/new.js")
    expect(await response!.text()).toBe("net:/assets/new.js")
    expect([...s.cache().keys()]).toEqual(["/assets/new.js"])
  })

  it(
    "passes through a 200 text/html answer for an /assets/ file and fetches the script next time",
    async () => {
      const s = setup()
      s.net.responses.set(
        "/assets/app.js",
        () =>
          new Response("<html>fallback</html>", {
            headers: { "content-type": "text/html; charset=utf-8" },
          }),
      )
      const first = await s.request("/assets/app.js")
      expect(await first.response!.text()).toBe("<html>fallback</html>")
      expect(s.cache().size).toBe(0)

      s.net.responses.set(
        "/assets/app.js",
        () => new Response("console.log('ok')", { headers: { "content-type": "text/javascript" } }),
      )
      const second = await s.request("/assets/app.js")
      expect(await second.response!.text()).toBe("console.log('ok')")
      expect(s.net.calls).toEqual(["/assets/app.js", "/assets/app.js"])
      expect([...s.cache().keys()]).toEqual(["/assets/app.js"])
    },
  )

  it("passes through uppercase TEXT/HTML for a shell URL without storing it", async () => {
    const s = setup({ shellUrls: ["/", "/manifest.json"] })
    s.net.responses.set(
      "/manifest.json",
      () => new Response("<html>fallback</html>", { headers: { "content-type": "TEXT/HTML" } }),
    )
    const { response } = await s.request("/manifest.json")
    expect(await response!.text()).toBe("<html>fallback</html>")
    expect(s.cache().size).toBe(0)
  })

  it(
    "passes through a redirected /assets/ answer and fetches the real script next time",
    async () => {
      const s = setup()
      s.net.responses.set("/assets/app.js", () => {
        const response = new Response("login page", {
          headers: { "content-type": "text/javascript" },
        })
        Object.defineProperty(response, "redirected", { value: true })
        return response
      })
      const first = await s.request("/assets/app.js")
      expect(await first.response!.text()).toBe("login page")
      expect(s.cache().size).toBe(0)

      s.net.responses.set(
        "/assets/app.js",
        () => new Response("console.log('ok')", { headers: { "content-type": "text/javascript" } }),
      )
      const second = await s.request("/assets/app.js")
      expect(await second.response!.text()).toBe("console.log('ok')")
      expect(s.net.calls).toEqual(["/assets/app.js", "/assets/app.js"])
      expect([...s.cache().keys()]).toEqual(["/assets/app.js"])
    },
  )

  it("does not store a redirected shell URL fetch", async () => {
    const s = setup({ shellUrls: ["/", "/manifest.json"] })
    s.net.responses.set("/manifest.json", () => {
      const response = new Response("login page")
      Object.defineProperty(response, "redirected", { value: true })
      return response
    })
    const { response } = await s.request("/manifest.json")
    expect(await response!.text()).toBe("login page")
    expect(s.cache().size).toBe(0)
  })

  it("does not store a redirected page load", async () => {
    const s = setup()
    const cache = await s.scope.caches.open("shell-v1")
    await cache.put("/", new Response("shell"))
    s.net.responses.set("/tasks/42", () => {
      const response = new Response("login", { headers: { "content-type": "text/html" } })
      Object.defineProperty(response, "redirected", { value: true })
      return response
    })
    await s.request("/tasks/42", { mode: "navigate" })
    s.net.online = false
    const { response } = await s.request("/lists", { mode: "navigate" })
    expect(await response!.text()).toBe("shell")
  })

  it("prefers the network for a shell URL, so a deploy shows at once, and stores it", async () => {
    const s = setup({ shellUrls: ["/", "/manifest.json"] })
    const cache = await s.scope.caches.open("shell-v1")
    await cache.put("/manifest.json", new Response("old"))
    const { response } = await s.request("/manifest.json")
    expect(await response!.text()).toBe("net:/manifest.json")
    expect(await (await cache.match("/manifest.json"))!.text()).toBe("net:/manifest.json")
  })

  it("answers a page load from the cache when the network is off", async () => {
    const s = setup()
    const cache = await s.scope.caches.open("shell-v1")
    await cache.put("/", new Response("shell"))
    s.net.online = false
    const { response } = await s.request("/tasks/42", { mode: "navigate" })
    expect(await response!.text()).toBe("shell")
  })

  it("stores every page load under one key", async () => {
    const s = setup()
    s.net.responses.set(
      "/tasks/42",
      () => new Response("app", { headers: { "content-type": "text/html; charset=utf-8" } }),
    )
    await s.request("/tasks/42", { mode: "navigate" })
    expect([...s.cache().keys()]).toEqual(["/"])
  })

  it("keeps the offline page when a page load answers something other than HTML", async () => {
    const s = setup()
    const cache = await s.scope.caches.open("shell-v1")
    await cache.put("/", new Response("shell"))
    s.net.responses.set(
      "/icons/icon.svg",
      () => new Response("<svg/>", { headers: { "content-type": "image/svg+xml" } }),
    )
    await s.request("/icons/icon.svg", { mode: "navigate" })
    s.net.online = false
    const { response } = await s.request("/lists", { mode: "navigate" })
    expect(await response!.text()).toBe("shell")
  })

  it("fails when the network is off and nothing is cached", async () => {
    const s = setup()
    s.net.online = false
    await expect(s.request("/other.json")).rejects.toThrow("offline")
  })

  it("retries once while the browser says it is online", async () => {
    const s = setup()
    s.net.navigatorOnLine = true
    let calls = 0
    s.scope.fetch = () => {
      calls++
      return calls === 1
        ? Promise.reject(new TypeError("blip"))
        : Promise.resolve(new Response("ok"))
    }
    const { response } = await s.request("/other.json")
    expect(await response!.text()).toBe("ok")
    expect(calls).toBe(2)
  })

  it("does not retry while the browser says it is offline", async () => {
    const s = setup()
    let calls = 0
    s.scope.fetch = () => {
      calls++
      return Promise.reject(new TypeError("down"))
    }
    await expect(s.request("/other.json")).rejects.toThrow("down")
    expect(calls).toBe(1)
  })

  it("never touches /api, below it, and answers nothing for it", async () => {
    const s = setup()
    const results = await Promise.all([s.request("/api"), s.request("/api/tasks?x=1")])
    expect(results.map((r) => r.response)).toEqual([null, null])
    expect(s.net.calls).toEqual([])
    expect(s.cache().size).toBe(0)
  })

  it("never touches the prefixes the caller configures instead", async () => {
    const s = setup({ neverCache: ["/api", "/ws"] })
    const { response } = await s.request("/ws/live")
    expect(response).toBeNull()
  })

  it("treats a path that only starts with the prefix as a shell file", async () => {
    const s = setup()
    const { response } = await s.request("/apix.json")
    expect(response).not.toBeNull()
  })

  it("never touches a request that is not GET", async () => {
    const s = setup()
    const { response } = await s.request("/assets/app.js", { method: "POST", body: "x" })
    expect(response).toBeNull()
    expect(s.cache().size).toBe(0)
  })

  it("never touches another origin", async () => {
    const s = setup()
    const { response } = await s.request("https://cdn.example.com/lib.js")
    expect(response).toBeNull()
  })

  it("returns an error response to the page without storing it", async () => {
    const s = setup()
    s.net.responses.set("/gone.json", () => new Response("x", { status: 404 }))
    const { response } = await s.request("/gone.json")
    expect(response!.status).toBe(404)
    expect(s.cache().size).toBe(0)
  })

  it("still returns the response when the cache write fails", async () => {
    const s = setup()
    const cache = await s.scope.caches.open("shell-v1")
    cache.put = () => Promise.reject(new Error("quota"))
    const { response } = await s.request("/assets/other.js")
    expect(await response!.text()).toBe("net:/assets/other.js")
  })

  it("stores a shell URL that is fetched with its exact query", async () => {
    const s = setup({ shellUrls: ["/", "/config.json"] })
    await s.request("/config.json")
    expect([...s.cache().keys()]).toEqual(["/config.json"])
  })

  it("does not store a shell URL's path fetched with another query", async () => {
    const s = setup({ shellUrls: ["/", "/config.json"] })
    const { response } = await s.request("/config.json?x=1")
    expect(await response!.text()).toBe("net:/config.json")
    expect(s.cache().size).toBe(0)
  })

  it("stores nothing for another path fetched twice with different query strings", async () => {
    const s = setup()
    const first = await s.request("/files/a?sig=1")
    const second = await s.request("/files/a?sig=2")
    expect([await first.response!.text(), await second.response!.text()])
      .toEqual(["net:/files/a", "net:/files/a"])
    expect([...s.cache().keys()]).toEqual([])
  })

  it("answers a linked file from its install copy offline, never re-storing it", async () => {
    const s = setup()
    s.net.responses.set(
      "/",
      () =>
        new Response(`<link rel="icon" href="/favicon.svg">`, {
          headers: { "content-type": "text/html" },
        }),
    )
    await s.lifecycle("install")
    s.net.responses.set("/favicon.svg", () => new Response("new icon"))
    const online = await s.request("/favicon.svg")
    expect(await online.response!.text()).toBe("new icon")
    s.net.online = false
    const offline = await s.request("/favicon.svg")
    expect(await offline.response!.text()).toBe("net:/favicon.svg")
  })
})

describe("clearShellRuntimeEntries", () => {
  /** A shell cache as an older worker left it: shell files plus runtime entries. */
  async function seeded(options: Partial<OfflineShellOptions> = {}) {
    const s = setup({ shellUrls: ["/", "/config.json"], ...options })
    const cache = await s.scope.caches.open("shell-v1")
    await cache.put(
      "/",
      new Response(`<link rel="icon" href="/favicon.svg">`, {
        headers: { "content-type": "text/html" },
      }),
    )
    for (
      const path of ["/config.json", "/assets/x.js", "/favicon.svg", "/files/a?sig=1", "/api/x"]
    ) {
      await cache.put(path, new Response(path))
    }
    return s
  }

  it("keeps the page, shell URLs, assets and linked files, and deletes the rest", async () => {
    const s = await seeded()
    expect(await s.clear()).toBe(2)
    expect([...s.cache().keys()].sort())
      .toEqual(["/", "/assets/x.js", "/config.json", "/favicon.svg"])
  })

  it("deletes a linked file that is not an asset when precacheLinkedFiles is off", async () => {
    const s = await seeded({ precacheLinkedFiles: false })
    expect(await s.clear()).toBe(3)
    expect([...s.cache().keys()].sort()).toEqual(["/", "/assets/x.js", "/config.json"])
  })

  it("returns 0 and creates no cache when the worker never installed one", async () => {
    const s = setup()
    expect(await s.clear()).toBe(0)
    expect(s.stores.size).toBe(0)
  })
})

describe("message", () => {
  it("takes over when SWUpdater posts { action: 'skipWaiting' }", () => {
    const s = setup()
    ;(s.listeners.get("message") as (e: unknown) => void)({ data: { action: "skipWaiting" } })
    expect(s.state.skipped).toBe(1)
  })

  it("ignores any other message", () => {
    const s = setup()
    const send = s.listeners.get("message") as (e: unknown) => void
    send({ data: { type: "SKIP_WAITING" } })
    send({ data: null })
    send({})
    expect(s.state.skipped).toBe(0)
  })
})
