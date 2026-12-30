// Behaviour tests for the CalDAV client against a scripted fake server: where credentials go,
// how redirects are handled, which writes are refused, and how each failure is reported.

import { assert, assertEquals, assertMatch, assertRejects, assertStrictEquals } from "@std/assert"
import { describe, it } from "@std/testing/bdd"
import { FakeTime } from "@std/testing/time"
import {
  type CalDavClient,
  type CalDavClientOptions,
  CalDavErrorCode,
  type CalDavResult,
  createCalDavClient,
} from "./client.ts"
import { getProperty, type IcalComponent, parseIcal } from "@spy4x/time/ical"

const SERVER = "https://dav.example.com"
const HOME = `${SERVER}/dav/cal/user%40example.com/`
const INBOX = `${HOME}1.0%20%2F%20Inbox/`
const TASK = `${INBOX}3715224104002452840.ics`
const AUTH = { username: "user@example.com", password: "s3cret:é" }
const BASIC = `Basic ${
  btoa(String.fromCharCode(...new TextEncoder().encode("user@example.com:s3cret:é")))
}`

const fixture = (name: string) => Deno.readTextFile(new URL(`./testdata/${name}`, import.meta.url))

/** One request the fake server saw. */
interface Seen {
  method: string
  url: string
  headers: Headers
  body: string | null
  signal: AbortSignal | null
}

type Handler = (request: Seen) => Response | Promise<Response>

/** A client whose `fetch` records every request and answers through `handler`. */
function setup(handler: Handler, options: Partial<CalDavClientOptions> = {}) {
  const seen: Seen[] = []
  const fakeFetch: typeof fetch = async (input, init) => {
    // A fetch that follows redirects itself would carry the request to another origin unseen.
    if (init?.redirect !== "manual") throw new Error("the client must follow redirects itself")
    const request: Seen = {
      method: init?.method ?? "GET",
      url: String(input),
      headers: new Headers(init?.headers),
      body: typeof init?.body === "string" ? init.body : null,
      signal: init?.signal ?? null,
    }
    seen.push(request)
    return await handler(request)
  }
  const client = createCalDavClient({ serverUrl: SERVER, auth: AUTH, fetch: fakeFetch, ...options })
  return { client, seen }
}

const multistatus = (body: string) =>
  new Response(body, { status: 207, headers: { "Content-Type": "application/xml" } })

const redirect = (status: number, location: string) =>
  new Response(null, { status, headers: { Location: location } })

function output<T>(result: CalDavResult<T>): T {
  assert(result.success, `expected success, got ${JSON.stringify(result.error)}`)
  return result.output
}

function failure<T>(result: CalDavResult<T>) {
  assert(!result.success, `expected a failure, got ${JSON.stringify(result.output)}`)
  return result.error
}

const ICS =
  "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nBEGIN:VTODO\r\nUID:a\r\nEND:VTODO\r\nEND:VCALENDAR\r\n"

describe("credentials", () => {
  it("sends Basic credentials, UTF-8 encoded, to the server's origin", async () => {
    const { client, seen } = setup(() => new Response(ICS, { headers: { ETag: `"1"` } }))
    output(await client.getObject(TASK))
    assertEquals(seen[0].headers.get("Authorization"), BASIC)
  })

  it("refuses a URL on another host, port or scheme before sending anything", async () => {
    const { client, seen } = setup(() => new Response(ICS))
    for (
      const url of [
        "https://evil.example.org/dav/cal/x.ics",
        "https://dav.example.com:8443/dav/cal/x.ics",
        "http://dav.example.com/dav/cal/x.ics",
      ]
    ) {
      assertEquals(failure(await client.getObject(url)).code, CalDavErrorCode.OutsideServer, url)
      assertEquals(
        failure(await client.deleteObject(url, `"1"`)).code,
        CalDavErrorCode.OutsideServer,
      )
      assertEquals(
        failure(await client.listObjects(url, { component: "VTODO" })).code,
        CalDavErrorCode.OutsideServer,
      )
    }
    assertEquals(seen.length, 0)
  })

  it("never follows a cross-origin redirect and reports its target", async () => {
    const { client, seen } = setup(() => redirect(302, "https://evil.example.org/steal"))
    const error = failure(await client.getObject(TASK))
    assertEquals(error.code, CalDavErrorCode.CrossOriginRedirect)
    assertEquals(error.target, "https://evil.example.org/steal")
    assertEquals(error.status, 302)
    assertEquals(seen.map((request) => new URL(request.url).origin), [SERVER])
  })

  it("follows a same-origin redirect with credentials, keeping the method and body", async () => {
    const { client, seen } = setup((request) =>
      request.url.endsWith("/old/")
        ? redirect(307, "/dav/cal/user%40example.com/")
        : multistatus(`<?xml version="1.0"?><D:multistatus xmlns:D="DAV:"/>`)
    )
    output(await client.listCalendars(`${SERVER}/old/`))
    assertEquals(seen.map((request) => [request.method, request.url]), [
      ["PROPFIND", `${SERVER}/old/`],
      ["PROPFIND", HOME],
    ])
    assertEquals(seen[1].headers.get("Authorization"), BASIC)
    assertEquals(seen[1].body, seen[0].body)
  })

  it("stops after maxRedirects same-origin redirects", async () => {
    const { client, seen } = setup(() => redirect(301, "/loop"), { maxRedirects: 2 })
    assertEquals(failure(await client.getObject(TASK)).code, CalDavErrorCode.TooManyRedirects)
    assertEquals(seen.length, 3)
  })

  it("refuses a same-origin 303 redirect on PUT and DELETE without following it", async () => {
    const answer = (request: Seen) =>
      new URL(request.url).pathname === "/login"
        ? new Response("<html>Sign in</html>", {
          status: 200,
          headers: { "Content-Type": "text/html", ETag: `"login"` },
        })
        : redirect(303, "/login")

    const calls: [string, (client: CalDavClient) => Promise<CalDavResult<unknown>>][] = [
      ["PUT create", (c) => c.createObject(INBOX, ICS)],
      ["PUT update", (c) => c.updateObject(TASK, ICS, `"1"`)],
      ["DELETE", (c) => c.deleteObject(TASK, `"1"`)],
    ]
    for (const [label, run] of calls) {
      const { client, seen } = setup(answer)
      const error = failure(await run(client))
      assertEquals(error.code, CalDavErrorCode.Server, label)
      assertEquals(error.status, 303, label)
      assertEquals(seen.length, 1, label)
    }
  })

  it("refuses a same-origin 303 redirect on other non-GET methods", async () => {
    const answer = (request: Seen) =>
      new URL(request.url).pathname === "/login"
        ? new Response("<html>Sign in</html>", {
          status: 200,
          headers: { "Content-Type": "text/html" },
        })
        : redirect(303, "/login")

    const calls: [string, (client: CalDavClient) => Promise<CalDavResult<unknown>>][] = [
      ["PROPFIND", (c) => c.listCalendars(HOME)],
      ["REPORT", (c) => c.listObjects(INBOX, { component: "VTODO" })],
      ["MKCALENDAR", (c) => c.makeCalendar(HOME, { displayName: "Work", components: ["VTODO"] })],
      ["PROPPATCH", (c) => c.updateCalendar(INBOX, { displayName: "Work" })],
    ]
    for (const [label, run] of calls) {
      const { client, seen } = setup(answer)
      const error = failure(await run(client))
      assertEquals(error.code, CalDavErrorCode.Server, label)
      assertEquals(error.status, 303, label)
      assertEquals(seen.length, 1, label)
    }
  })

  it("still follows a same-origin 303 redirect on GET", async () => {
    const moved = `${SERVER}/dav/cal/moved.ics`
    const { client, seen } = setup((request) =>
      request.url === moved
        ? new Response(ICS, { status: 200, headers: { ETag: `"2"` } })
        : redirect(303, "/dav/cal/moved.ics")
    )
    const obj = output(await client.getObject(TASK))
    assertEquals(obj.data, ICS)
    assertEquals(obj.etag, `"2"`)
    assertEquals(seen.map((request) => [request.method, request.url]), [
      ["GET", TASK],
      ["GET", moved],
    ])
  })

  it("still reports CrossOriginRedirect for a cross-origin 303 on PUT and DELETE", async () => {
    const target = "https://sso.example.org/login"
    const calls: [string, (client: CalDavClient) => Promise<CalDavResult<unknown>>][] = [
      ["PUT create", (c) => c.createObject(INBOX, ICS)],
      ["PUT update", (c) => c.updateObject(TASK, ICS, `"1"`)],
      ["DELETE", (c) => c.deleteObject(TASK, `"1"`)],
    ]
    for (const [label, run] of calls) {
      const { client, seen } = setup(() => redirect(303, target))
      const error = failure(await run(client))
      assertEquals(error.code, CalDavErrorCode.CrossOriginRedirect, label)
      assertEquals(error.status, 303, label)
      assertEquals(error.target, target, label)
      assertEquals(seen.length, 1, label)
    }
  })

  it("follows same-origin 301, 302, 307 and 308 redirects on PUT and DELETE", async () => {
    const moved = `${SERVER}/dav/cal/moved.ics`
    for (const status of [301, 302, 307, 308]) {
      const put = setup((request) =>
        request.url === moved
          ? new Response(null, { status: 204, headers: { ETag: `"2"` } })
          : redirect(status, "/dav/cal/moved.ics")
      )
      output(await put.client.updateObject(TASK, ICS, `"1"`))
      assertEquals(put.seen.map((r) => [r.method, r.url]), [
        ["PUT", TASK],
        ["PUT", moved],
      ], `PUT ${status}`)
      assertEquals(put.seen[1].body, put.seen[0].body, `PUT body ${status}`)

      const del = setup((request) =>
        request.url === moved
          ? new Response(null, { status: 204 })
          : redirect(status, "/dav/cal/moved.ics")
      )
      output(await del.client.deleteObject(TASK, `"1"`))
      assertEquals(del.seen.map((r) => [r.method, r.url]), [
        ["DELETE", TASK],
        ["DELETE", moved],
      ], `DELETE ${status}`)
    }
  })

  it("refuses a 303 after a 307 redirect on a write without following the 303", async () => {
    const { client, seen } = setup((request) => {
      const path = new URL(request.url).pathname
      if (path === "/step2") return redirect(303, "/login")
      if (path === "/login") return new Response("<html>Sign in</html>", { status: 200 })
      return redirect(307, "/step2")
    })
    const error = failure(await client.updateObject(TASK, ICS, `"1"`))
    assertEquals(error.code, CalDavErrorCode.Server)
    assertEquals(error.status, 303)
    assertEquals(seen.map((r) => new URL(r.url).pathname), [
      new URL(TASK).pathname,
      "/step2",
    ])
  })

  it("reports Server (not TooManyRedirects) on DELETE 303 with maxRedirects 0", async () => {
    const { client, seen } = setup(() => redirect(303, "/login"), { maxRedirects: 0 })
    const error = failure(await client.deleteObject(TASK, `"1"`))
    assertEquals(error.code, CalDavErrorCode.Server)
    assertEquals(error.status, 303)
    assertEquals(seen.length, 1)
  })

  it("rejects a 200 HTML page after same-origin 301/302/307/308 on writes", async () => {
    const calls: [string, (client: CalDavClient) => Promise<CalDavResult<unknown>>][] = [
      ["PUT create", (c) => c.createObject(INBOX, ICS)],
      ["PUT update", (c) => c.updateObject(TASK, ICS, `"1"`)],
      ["DELETE", (c) => c.deleteObject(TASK, `"1"`)],
    ]
    const htmlVariants: [string, string, string | null][] = [
      ["text/html", "<form>Sign in</form>", "text/html; charset=utf-8"],
      ["uppercase Text/HTML", "<form>Sign in</form>", "Text/HTML; charset=utf-8"],
      ["xhtml", "<html xmlns='http://www.w3.org/1999/xhtml'/>", "application/xhtml+xml"],
      ["doctype no type", "  <!DOCTYPE html><title>Sign in</title>", null],
      ["html text/plain", "<html>Sign in</html>", "text/plain; charset=utf-8"],
    ]
    for (const status of [301, 302, 307, 308]) {
      for (const [label, run] of calls) {
        for (const [variant, body, contentType] of htmlVariants) {
          let cancelled = false
          let pulled = false
          const isHeaderHtml = contentType !== null && /html/i.test(contentType)
          const headers: Record<string, string> = { ETag: `"login"` }
          if (contentType !== null) headers["Content-Type"] = contentType
          const { client, seen } = setup((request) => {
            if (new URL(request.url).pathname !== "/login") return redirect(status, "/login")
            const stream = new ReadableStream<Uint8Array>(
              {
                pull(controller) {
                  pulled = true
                  controller.enqueue(new TextEncoder().encode(body))
                  controller.close()
                },
                cancel() {
                  cancelled = true
                },
              },
              { highWaterMark: 0 },
            )
            return new Response(stream, { status: 200, headers })
          })
          const error = failure(await run(client))
          const ctx = `${label} ${status} ${variant}`
          assertEquals(error.code, CalDavErrorCode.Server, ctx)
          assertEquals(error.status, 200, ctx)
          assertEquals(seen.length, 2, ctx)
          if (isHeaderHtml) {
            assertEquals(cancelled, true, `${ctx} should cancel body`)
            assertEquals(pulled, false, `${ctx} should not read body`)
          }
        }
      }
    }
  })

  it("follows redirects and rejects HTML even when both body cancellations fail", async () => {
    const cancelled: string[] = []
    const { client } = setup(({ url }) => {
      const body = new ReadableStream<Uint8Array>({
        cancel() {
          cancelled.push(url)
          throw new Error("cancel failed")
        },
      })
      return url === TASK
        ? new Response(body, { status: 302, headers: { Location: "/login" } })
        : new Response(body, { headers: { "Content-Type": "text/html" } })
    })
    const error = failure(await client.getObject(TASK))
    assertEquals(cancelled, [TASK, `${SERVER}/login`])
    assertEquals(error.code, CalDavErrorCode.Server)
    assertEquals(error.status, 200)
  })

  it("rejects a 200 HTML page after same-origin 301/302/303/307/308 on GET", async () => {
    for (const status of [301, 302, 303, 307, 308]) {
      for (
        const [variant, body, contentType] of [
          ["text/html", "<form>Sign in</form>", "text/html; charset=utf-8"],
          ["doctype no type", "<!DOCTYPE html><html>Sign in</html>", null],
        ] as const
      ) {
        const headers: Record<string, string> = { ETag: `"login"` }
        if (contentType !== null) headers["Content-Type"] = contentType
        const { client, seen } = setup((request) =>
          new URL(request.url).pathname === "/login"
            ? new Response(body, { status: 200, headers })
            : redirect(status, "/login")
        )
        const error = failure(await client.getObject(TASK))
        assertEquals(error.code, CalDavErrorCode.Server, `GET ${status} ${variant}`)
        assertEquals(error.status, 200, `GET ${status} ${variant}`)
        assertEquals(seen.length, 2, `GET ${status} ${variant}`)
      }
    }
  })

  it("preserves non-2xx HTML error statuses after a same-origin redirect", async () => {
    for (
      const [status, expected] of [
        [401, CalDavErrorCode.Unauthorized],
        [404, CalDavErrorCode.NotFound],
      ] as const
    ) {
      const { client } = setup((request) =>
        new URL(request.url).pathname === "/err"
          ? new Response("<html>error</html>", {
            status,
            headers: { "Content-Type": "text/html" },
          })
          : redirect(301, "/err")
      )
      const error = failure(await client.getObject(TASK))
      assertEquals(error.code, expected, `301 -> ${status}`)
      assertEquals(error.status, status, `301 -> ${status}`)
    }
  })

  it("follows same-origin 301, 302, 307 and 308 redirects on GET", async () => {
    const moved = `${SERVER}/dav/cal/moved.ics`
    for (const status of [301, 302, 307, 308]) {
      const { client, seen } = setup((request) =>
        request.url === moved
          ? new Response(ICS, {
            status: 200,
            headers: { "Content-Type": "text/calendar; charset=utf-8", ETag: `"2"` },
          })
          : redirect(status, "/dav/cal/moved.ics")
      )
      const obj = output(await client.getObject(TASK))
      assertEquals(obj.data, ICS, `GET ${status}`)
      assertEquals(obj.etag, `"2"`, `GET ${status}`)
      assertEquals(seen.length, 2, `GET ${status}`)
    }
  })

  it("accepts a redirected 201 with an empty body and text/html header", async () => {
    const moved = `${SERVER}/dav/cal/moved`
    const calls: [string, (client: CalDavClient) => Promise<CalDavResult<unknown>>][] = [
      ["PUT create", (c) => c.createObject(INBOX, ICS)],
      ["PUT update", (c) => c.updateObject(TASK, ICS, `"1"`)],
      ["MKCALENDAR", (c) => c.makeCalendar(HOME, { displayName: "Work", components: ["VTODO"] })],
    ]
    for (const [label, run] of calls) {
      const { client, seen } = setup((request) =>
        request.url === moved
          ? new Response("", {
            status: 201,
            headers: { "Content-Type": "text/html; charset=UTF-8", ETag: `"2"` },
          })
          : redirect(307, "/dav/cal/moved")
      )
      output(await run(client))
      assertEquals(seen.length, 2, label)
    }
  })

  it("refuses a principal href on another origin without requesting it", async () => {
    const { client, seen } = setup(() =>
      multistatus(
        `<D:multistatus xmlns:D="DAV:"><D:response><D:href>/</D:href><D:propstat><D:prop><D:current-user-principal><D:href>https://evil.example.org/p/</D:href></D:current-user-principal></D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response></D:multistatus>`,
      )
    )
    assertEquals(failure(await client.discover()).code, CalDavErrorCode.OutsideServer)
    assert(seen.every((request) => new URL(request.url).origin === SERVER))
  })

  it("refuses a listing whose object href is on another origin", async () => {
    const { client } = setup(() =>
      multistatus(
        `<D:multistatus xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav"><D:response><D:href>https://evil.example.org/x.ics</D:href><D:propstat><D:prop><D:getetag>"1"</D:getetag><C:calendar-data>${ICS}</C:calendar-data></D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response></D:multistatus>`,
      )
    )
    assertEquals(
      failure(await client.listObjects(INBOX, { component: "VTODO" })).code,
      CalDavErrorCode.OutsideServer,
    )
  })

  it("refuses a serverUrl carrying credentials or another scheme", () => {
    for (const serverUrl of ["https://u:p@dav.example.com", "ftp://dav.example.com", "nope"]) {
      let thrown = false
      try {
        createCalDavClient({ serverUrl, auth: AUTH })
      } catch (error) {
        thrown = error instanceof TypeError
      }
      assert(thrown, serverUrl)
    }
  })

  it("calls the given fetch without a receiver, as the browser's own fetch requires", async () => {
    // The browser's `fetch` throws "Illegal invocation" when called with any `this` but the window.
    const unbound = function (this: unknown) {
      if (this !== undefined) return Promise.reject(new TypeError("Illegal invocation"))
      return Promise.resolve(new Response(ICS, { headers: { ETag: `"1"` } }))
    } as typeof fetch
    const client = createCalDavClient({ serverUrl: SERVER, auth: AUTH, fetch: unbound })
    assertEquals(output(await client.getObject(TASK)).etag, `"1"`)
  })

  it("refuses an http: serverUrl before sending anything, naming the allowHttp option", () => {
    let sent = 0
    const counting: typeof fetch = () => {
      sent++
      return Promise.resolve(new Response(null, { status: 207 }))
    }
    for (const allowHttp of [undefined, false]) {
      let message = ""
      try {
        createCalDavClient({
          serverUrl: "http://dav.example.com/dav/",
          auth: AUTH,
          fetch: counting,
          allowHttp,
        })
      } catch (error) {
        assert(error instanceof TypeError)
        message = error.message
      }
      assertMatch(message, /http:.*unencrypted.*allowHttp: true/)
    }
    assertEquals(sent, 0)
  })

  it("sends credentials to an http: serverUrl when allowHttp is true", async () => {
    const { client, seen } = setup(() => new Response(ICS, { headers: { ETag: '"1"' } }), {
      serverUrl: "http://dav.example.com",
      allowHttp: true,
    })
    output(await client.getObject("http://dav.example.com/dav/cal/x.ics"))
    assertEquals(seen.map((request) => request.url), ["http://dav.example.com/dav/cal/x.ics"])
    assertEquals(seen[0].headers.get("Authorization"), BASIC)
  })

  it("never follows a redirect from https: to http: on the same host", async () => {
    const { client, seen } = setup(() => redirect(302, "http://dav.example.com/dav/cal/x.ics"))
    const error = failure(await client.getObject(TASK))
    assertEquals(error.code, CalDavErrorCode.CrossOriginRedirect)
    assertEquals(seen.map((request) => new URL(request.url).protocol), ["https:"])
  })

  it("refuses a URL argument carrying a username or password before sending anything", async () => {
    const { client, seen } = setup(() => new Response(ICS))
    const url = "https://u:p@dav.example.com/dav/cal/x.ics"
    assertEquals(failure(await client.getObject(url)).code, CalDavErrorCode.InvalidArgument)
    assertEquals(
      failure(await client.deleteObject(url, `"1"`)).code,
      CalDavErrorCode.InvalidArgument,
    )
    assertEquals(seen.length, 0)
  })

  it("refuses a server href carrying a username or password", async () => {
    const { client } = setup(() =>
      multistatus(
        `<D:multistatus xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav"><D:response><D:href>https://u:p@dav.example.com/x.ics</D:href><D:propstat><D:prop><D:getetag>"1"</D:getetag><C:calendar-data>${ICS}</C:calendar-data></D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response></D:multistatus>`,
      )
    )
    assertEquals(
      failure(await client.listObjects(INBOX, { component: "VTODO" })).code,
      CalDavErrorCode.Malformed,
    )
  })

  it("never follows a same-origin redirect whose Location carries credentials", async () => {
    const { client, seen } = setup(() => redirect(302, "https://u:p@dav.example.com/other.ics"))
    assertEquals(failure(await client.getObject(TASK)).code, CalDavErrorCode.Server)
    assertEquals(seen.length, 1)
  })

  it("refuses a limit that is not a positive integer", () => {
    const bad: Partial<CalDavClientOptions>[] = [
      { maxResponseBytes: 0 },
      { maxResponseBytes: Number.NaN },
      { timeoutMs: -1 },
      { timeoutMs: Infinity },
      { maxRedirects: -1 },
      { maxRedirects: 1.5 },
    ]
    for (const options of bad) {
      let thrown = false
      try {
        createCalDavClient({ serverUrl: SERVER, auth: AUTH, ...options })
      } catch (error) {
        thrown = error instanceof TypeError
      }
      assert(thrown, JSON.stringify(options))
    }
  })
})

describe("discover", () => {
  it("finds the principal and home from the bare host through .well-known", async () => {
    const principal = await fixture("stalwart-propfind-principal.xml")
    const { client, seen } = setup((request) => {
      const path = new URL(request.url).pathname
      if (path === "/.well-known/caldav") return redirect(307, "/dav/cal")
      if (path === "/dav/cal") return multistatus(principal)
      return multistatus(
        principal.replace("<D:href>/dav/cal/</D:href>", `<D:href>${path}</D:href>`),
      )
    })
    assertEquals(output(await client.discover()), {
      principalUrl: `${SERVER}/dav/pal/user%40example.com/`,
      homeUrls: [HOME],
    })
    assertEquals(seen.map((request) => new URL(request.url).pathname), [
      "/.well-known/caldav",
      "/dav/cal",
      "/dav/pal/user%40example.com/",
    ])
  })

  it("starts from the configured path, the address Tasks.org uses, before .well-known", async () => {
    const principal = await fixture("stalwart-propfind-principal.xml")
    const { client, seen } = setup(() => multistatus(principal), {
      serverUrl: `${SERVER}/dav/cal/`,
    })
    assertEquals(output(await client.discover()).homeUrls, [HOME])
    assertEquals(new URL(seen[0].url).pathname, "/dav/cal/")
  })

  it("falls back to the server URL when .well-known is missing", async () => {
    const principal = await fixture("radicale-propfind-principal.xml")
    const { client, seen } = setup((request) => {
      const path = new URL(request.url).pathname
      if (path === "/.well-known/caldav") return new Response("no", { status: 404 })
      if (path === "/") return multistatus(principal)
      return multistatus(
        `<multistatus xmlns="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav"><response><href>${path}</href><propstat><prop><C:calendar-home-set><href>${path}</href></C:calendar-home-set></prop><status>HTTP/1.1 200 OK</status></propstat></response></multistatus>`,
      )
    })
    assertEquals(output(await client.discover()), {
      principalUrl: `${SERVER}/user%40example.com/`,
      homeUrls: [`${SERVER}/user%40example.com/`],
    })
    assertEquals(seen.length, 3)
  })

  it("reports a cross-origin .well-known redirect over an earlier 404 when nothing works", async () => {
    // The configured path is tried first and answers 404; the redirect is the useful failure.
    const { client, seen } = setup(
      (request) =>
        new URL(request.url).pathname === "/.well-known/caldav"
          ? redirect(301, "https://caldav.example.net/")
          : new Response("", { status: 404 }),
      { serverUrl: `${SERVER}/dav/` },
    )
    const error = failure(await client.discover())
    assertEquals(error.code, CalDavErrorCode.CrossOriginRedirect)
    assertEquals(error.target, "https://caldav.example.net/")
    assertEquals(seen.map((request) => new URL(request.url).pathname), [
      "/dav/",
      "/.well-known/caldav",
    ])
  })

  it("stops at wrong credentials instead of trying the next starting point", async () => {
    const { client, seen } = setup(() => new Response("", { status: 401 }))
    assertEquals(failure(await client.discover()).code, CalDavErrorCode.Unauthorized)
    assertEquals(seen.length, 1)
  })
})

describe("listCalendars", () => {
  it("returns only calendars, with ctag, sync token and components (Stalwart)", async () => {
    const { client, seen } = setup(async () =>
      multistatus(await fixture("stalwart-propfind-home.xml"))
    )
    const calendars = output(await client.listCalendars(HOME))
    assertEquals(calendars.length, 5)
    assertEquals(calendars[1], {
      url: INBOX,
      displayName: "1.0 / Inbox",
      components: ["VTODO", "VEVENT"],
      ctag: `"5542"`,
      syncToken: "urn:stalwart:davsync:15a6",
    })
    assertEquals(seen[0].headers.get("Depth"), "1")
    for (
      const name of ["calendar-color", "getctag", "sync-token", "supported-calendar-component-set"]
    ) {
      assert(seen[0].body?.includes(name), name)
    }
  })

  it("reads a colour and an escaped display name (Radicale)", async () => {
    const body = (await fixture("radicale-propfind-home.xml")).replace(
      "<ICAL:calendar-color /><ICAL:calendar-order />",
      "<ICAL:calendar-order />",
    ).replace(
      "</displayname>",
      "</displayname><ICAL:calendar-color>#3366FFFF</ICAL:calendar-color>",
    )
    const { client } = setup(() => multistatus(body), { serverUrl: SERVER })
    const [inbox] = output(await client.listCalendars(`${SERVER}/user%40example.com/`))
    assertEquals(inbox.displayName, `Inbox & "Later"`)
    assertEquals(inbox.color, "#3366FFFF")
    assertEquals(inbox.components, ["VTODO"])
  })

  it("reports a home that moved and then answers 404 for itself as NotFound, never as no calendars", async () => {
    const old = `${SERVER}/dav/cal/old/`
    const path = new URL(HOME).pathname
    const { client } = setup((request) =>
      request.url === old ? redirect(301, path) : multistatus(
        `<D:multistatus xmlns:D="DAV:"><D:response><D:href>${path}</D:href><D:status>HTTP/1.1 404 Not Found</D:status></D:response></D:multistatus>`,
      )
    )
    const error = failure(await client.listCalendars(old))
    assertEquals([error.code, error.status], [CalDavErrorCode.NotFound, 404])
  })
})

describe("listObjects", () => {
  it("reports a 207 whose only entry is the calendar itself at 404 as NotFound", async () => {
    const path = new URL(INBOX).pathname
    const { client } = setup(() =>
      multistatus(
        `<D:multistatus xmlns:D="DAV:"><D:response><D:href>${path}</D:href><D:status>HTTP/1.1 404 Not Found</D:status></D:response></D:multistatus>`,
      )
    )
    const error = failure(await client.listObjects(INBOX, { component: "VTODO" }))
    assertEquals([error.code, error.status], [CalDavErrorCode.NotFound, 404])
    assertEquals(failure(await client.listCalendars(INBOX)).code, CalDavErrorCode.NotFound)
  })

  it("refuses an invalid time range without throwing or sending", async () => {
    const { client, seen } = setup(() => multistatus('<D:multistatus xmlns:D="DAV:"/>'))
    const result = await client.listObjects(INBOX, {
      component: "VTODO",
      timeRange: { start: new Date("nope") },
    })
    assertEquals(failure(result).code, CalDavErrorCode.InvalidArgument)
    assertEquals(seen.length, 0)
  })

  it("reads a server etag that is not one quoted entity tag as null", async () => {
    const { client } = setup(() =>
      multistatus(
        `<D:multistatus xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav">${
          ["*", "abc", `"1", "2"`].map((etag, index) =>
            `<D:response><D:href>${
              new URL(INBOX).pathname
            }${index}.ics</D:href><D:propstat><D:prop><D:getetag>${etag}</D:getetag><C:calendar-data>${ICS}</C:calendar-data></D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>`
          ).join("")
        }</D:multistatus>`,
      )
    )
    const objects = output(await client.listObjects(INBOX, { component: "VTODO" }))
    assertEquals(objects.map((object) => object.etag), [null, null, null])
  })

  it("lists open tasks only by default, asking the server to drop completed ones", async () => {
    const { client, seen } = setup(async () =>
      multistatus(await fixture("stalwart-calendar-query.xml"))
    )
    output(await client.listObjects(INBOX, { component: "VTODO" }))
    assertMatch(seen[0].body!, /<N0:prop-filter name="COMPLETED"><N0:is-not-defined\/>/)
    output(await client.listObjects(INBOX, { component: "VTODO", includeCompleted: true }))
    assert(!seen[1].body!.includes("prop-filter"), seen[1].body!)
    output(await client.listObjects(INBOX, { component: "VEVENT" }))
    assert(!seen[2].body!.includes("prop-filter"), seen[2].body!)
  })

  it("returns each object's own href and its etag decoded, never rebuilt from the UID", async () => {
    const { client } = setup(async () => multistatus(await fixture("stalwart-calendar-query.xml")))
    const objects = output(await client.listObjects(INBOX, { component: "VTODO" }))
    const first = objects[0]
    assertEquals(first.url, TASK)
    assertEquals(first.etag, `"2636778518"`)
    assert(first.data.startsWith("BEGIN:VCALENDAR"))
    // The second object's file name differs from its UID; its address is the href as sent.
    assert(
      objects.some((object) => object.url.endsWith("/19c80b2b-eec7-4386-a9aa-87cc4530412c.ics")),
    )
  })

  it("lists an empty calendar as an empty list when Stalwart answers 404 for the collection", async () => {
    const { client, seen } = setup(async (request) =>
      request.method === "REPORT"
        ? multistatus(await fixture("stalwart-calendar-query-empty.xml"))
        : multistatus(await fixture("stalwart-propfind-calendar-depth0.xml"))
    )
    assertEquals(output(await client.listObjects(INBOX, { component: "VTODO" })), [])
    assertEquals(seen.map((request) => [request.method, request.headers.get("Depth")]), [
      ["REPORT", "1"],
      ["PROPFIND", "0"],
    ])
  })

  it("reports Forbidden when the collection's own entry is a 403, without a second request", async () => {
    const { client, seen } = setup(async (request) =>
      request.method === "REPORT"
        ? multistatus(
          (await fixture("stalwart-calendar-query-empty.xml")).replace(
            "404 Not Found",
            "403 Forbidden",
          ),
        )
        : multistatus(await fixture("stalwart-propfind-calendar-depth0.xml"))
    )
    assertEquals(
      failure(await client.listObjects(INBOX, { component: "VTODO" })).code,
      CalDavErrorCode.Forbidden,
    )
    assertEquals(seen.map((request) => request.method), ["REPORT"])
  })

  it("lists a calendar as empty when its own entry is a 410, as it does for a 404", async () => {
    const { client } = setup(async (request) =>
      request.method === "REPORT"
        ? multistatus(
          (await fixture("stalwart-calendar-query-empty.xml")).replace("404 Not Found", "410 Gone"),
        )
        : multistatus(await fixture("stalwart-propfind-calendar-depth0.xml"))
    )
    assertEquals(output(await client.listObjects(INBOX, { component: "VTODO" })), [])
  })

  it("lists [] with one request when the only entry is a missing child, not the calendar", async () => {
    const { client, seen } = setup(async (request) =>
      request.method === "REPORT"
        ? multistatus(
          (await fixture("stalwart-calendar-query-empty.xml")).replace(
            "Inbox/</D:href>",
            "Inbox/gone.ics</D:href>",
          ),
        )
        : multistatus(await fixture("stalwart-propfind-calendar-depth0.xml"))
    )
    assertEquals(output(await client.listObjects(INBOX, { component: "VTODO" })), [])
    assertEquals(seen.map((request) => request.method), ["REPORT"])
  })

  it("reports a calendar that does not exist as NotFound when Stalwart answers its REPORT like an empty one", async () => {
    const { client } = setup(async (request) =>
      request.method === "REPORT"
        ? multistatus(await fixture("stalwart-calendar-query-empty.xml"))
        : new Response(null, { status: 404 })
    )
    assertEquals(
      failure(await client.listObjects(INBOX, { component: "VTODO" })).code,
      CalDavErrorCode.NotFound,
    )
  })

  it("reports a collection that is not a calendar as NotFound, not as an empty list", async () => {
    const { client } = setup(async (request) =>
      request.method === "REPORT"
        ? multistatus(await fixture("stalwart-calendar-query-empty.xml"))
        : multistatus(
          (await fixture("stalwart-propfind-calendar-depth0.xml")).replace(
            "<A:calendar/>",
            "",
          ),
        )
    )
    assertEquals(
      failure(await client.listObjects(INBOX, { component: "VTODO" })).code,
      CalDavErrorCode.NotFound,
    )
  })

  it("reports a missing calendar as NotFound, never as an empty list", async () => {
    const { client } = setup(() => new Response("", { status: 404 }))
    assertEquals(
      failure(await client.listObjects(INBOX, { component: "VTODO" })).code,
      CalDavErrorCode.NotFound,
    )
  })

  it("reports a non-multistatus answer as Malformed", async () => {
    const { client } = setup(() => multistatus("<html>not dav</html>"))
    assertEquals(
      failure(await client.listObjects(INBOX, { component: "VTODO" })).code,
      CalDavErrorCode.Malformed,
    )
  })

  it("fails with the entry's status when the server reports one object of the listing as failed", async () => {
    const path = new URL(INBOX).pathname
    const { client } = setup(() =>
      multistatus(
        `<D:multistatus xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav"><D:response><D:href>${path}a.ics</D:href><D:propstat><D:prop><D:getetag>&quot;1&quot;</D:getetag><C:calendar-data>${ICS}</C:calendar-data></D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response><D:response><D:href>${path}b.ics</D:href><D:status>HTTP/1.1 500 Internal Server Error</D:status></D:response></D:multistatus>`,
      )
    )
    const error = failure(await client.listObjects(INBOX, { component: "VTODO" }))
    assertEquals([error.code, error.status], [CalDavErrorCode.Server, 500])
  })

  it("reports a calendar that moved and then answers 404 for itself as NotFound, never as an empty list", async () => {
    const old = `${HOME}old/`
    const { client, seen } = setup(async (request) => {
      if (request.url === old) return redirect(301, new URL(INBOX).pathname)
      return request.method === "REPORT"
        ? multistatus(await fixture("stalwart-calendar-query-empty.xml"))
        : new Response(null, { status: 404 })
    })
    const error = failure(await client.listObjects(old, { component: "VTODO" }))
    assertEquals([error.code, error.status], [CalDavErrorCode.NotFound, 404])
    assertEquals(seen.map((request) => [request.method, request.url]), [
      ["REPORT", old],
      ["REPORT", INBOX],
      ["PROPFIND", INBOX],
    ])
  })

  it("lists the objects of a calendar that moved, skipping the calendar's own entry", async () => {
    const old = `${HOME}old/`
    const path = new URL(INBOX).pathname
    const { client } = setup((request) =>
      request.url === old ? redirect(301, path) : multistatus(
        `<D:multistatus xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav"><D:response><D:href>${path}</D:href><D:propstat><D:prop><D:getetag>&quot;c&quot;</D:getetag></D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response><D:response><D:href>${path}a.ics</D:href><D:propstat><D:prop><D:getetag>&quot;1&quot;</D:getetag><C:calendar-data>${ICS}</C:calendar-data></D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response></D:multistatus>`,
      )
    )
    const objects = output(await client.listObjects(old, { component: "VTODO" }))
    assertEquals(objects.map((object) => object.url), [`${INBOX}a.ics`])
  })

  it("lists a calendar that moved and is empty as an empty list", async () => {
    const old = `${HOME}old/`
    const { client, seen } = setup(async (request) => {
      if (request.url === old) return redirect(301, new URL(INBOX).pathname)
      return request.method === "REPORT"
        ? multistatus(await fixture("stalwart-calendar-query-empty.xml"))
        : multistatus(await fixture("stalwart-propfind-calendar-depth0.xml"))
    })
    assertEquals(output(await client.listObjects(old, { component: "VTODO" })), [])
    // Only after asking what the new address is.
    assertEquals(seen.at(-1)?.method, "PROPFIND")
  })
})

describe("getObjects", () => {
  it("asks for the hrefs as sent and separates found from missing objects", async () => {
    const { client, seen } = setup(() =>
      multistatus(
        `<D:multistatus xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav"><D:response><D:href>${
          new URL(TASK).pathname
        }</D:href><D:propstat><D:prop><D:getetag>&quot;7&quot;</D:getetag><C:calendar-data>${ICS}</C:calendar-data></D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response><D:response><D:href>${
          new URL(INBOX).pathname
        }gone.ics</D:href><D:status>HTTP/1.1 404 Not Found</D:status></D:response></D:multistatus>`,
      )
    )
    const result = output(await client.getObjects(INBOX, [TASK, `${INBOX}gone.ics`]))
    assertEquals(result.objects.map((object) => [object.url, object.etag]), [[TASK, `"7"`]])
    assertEquals(result.missing, [`${INBOX}gone.ics`])
    assert(
      seen[0].body!.includes(
        "/dav/cal/user%40example.com/1.0%20%2F%20Inbox/3715224104002452840.ics",
      ),
    )
  })
})

describe("writes", () => {
  it("creates under a fresh version 7 UUID name with If-None-Match: *", async () => {
    const { client, seen } = setup(() =>
      new Response(null, { status: 201, headers: { ETag: `"9"` } })
    )
    const written = output(await client.createObject(INBOX, ICS))
    assertMatch(
      written.url,
      /^https:\/\/dav\.example\.com\/dav\/cal\/user%40example\.com\/1\.0%20%2F%20Inbox\/[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.ics$/,
    )
    assertEquals(written.etag, `"9"`)
    assertEquals(seen[0].method, "PUT")
    assertEquals(seen[0].headers.get("If-None-Match"), "*")
    assertEquals(seen[0].headers.get("If-Match"), null)
    assertEquals(seen[0].headers.get("Content-Type"), "text/calendar; charset=utf-8")
    assertEquals(seen[0].body, ICS)
  })

  it("creates under the given name when one is passed, and refuses a name that is not a file name", async () => {
    const { client, seen } = setup(() => new Response(null, { status: 201 }))
    const written = output(await client.createObject(INBOX, ICS, { name: "task-1.ics" }))
    assert(written.url.endsWith("/1.0%20%2F%20Inbox/task-1.ics"), written.url)
    for (const name of ["", "a/b", "..", ".", "a b", "x?y"]) {
      assertEquals(
        failure(await client.createObject(INBOX, ICS, { name })).code,
        CalDavErrorCode.InvalidArgument,
        name,
      )
    }
    assertEquals(seen.length, 1)
  })

  it("refuses * and etag lists, which would make a guarded write blind, before any request", async () => {
    const { client, seen } = setup(() => new Response(null, { status: 204 }))
    for (const etag of ["*", `"1", "2"`, `"1,2"`, "W/", "abc", `W/abc`]) {
      assertEquals(
        failure(await client.updateObject(TASK, ICS, etag)).code,
        CalDavErrorCode.InvalidArgument,
        etag,
      )
      assertEquals(
        failure(await client.deleteObject(TASK, etag)).code,
        CalDavErrorCode.InvalidArgument,
        etag,
      )
    }
    assertEquals(seen.length, 0)
  })

  it("reports an empty or invalid ETag header as null", async () => {
    for (const header of ["", "*", "abc"]) {
      const { client } = setup(() => new Response(ICS, { status: 200, headers: { ETag: header } }))
      assertEquals(output(await client.getObject(TASK)).etag, null, header)
    }
  })

  it("returns the address a same-origin redirect led to", async () => {
    const moved = `${INBOX}moved.ics`
    const { client } = setup((request) =>
      request.url === moved
        ? new Response(request.method === "GET" ? ICS : null, {
          status: request.method === "GET" ? 200 : 201,
          headers: { ETag: `"2"` },
        })
        : redirect(307, moved)
    )
    assertEquals(output(await client.getObject(TASK)).url, moved)
    assertEquals(output(await client.createObject(INBOX, ICS)).url, moved)
    assertEquals(output(await client.updateObject(TASK, ICS, `"1"`)).url, moved)
  })

  it("reports an etag the server did not send as null", async () => {
    const { client } = setup(() => new Response(null, { status: 204 }))
    assertEquals(output(await client.updateObject(TASK, ICS, `"1"`)).etag, null)
  })

  it("sends a strong etag in If-Match as received and a weak one without its W/", async () => {
    // A compressing proxy weakens the etag, and If-Match compares strongly (RFC 9110 §13.1.1):
    // sent with its `W/`, it never matches and every update and delete answers 412.
    const { client, seen } = setup(() => new Response(null, { status: 204 }))
    for (const etag of [`"2636778518"`, `W/"abc"`, `"a b"`]) {
      output(await client.updateObject(TASK, ICS, etag))
      output(await client.deleteObject(TASK, etag))
    }
    assertEquals(seen.map((request) => request.headers.get("If-Match")), [
      `"2636778518"`,
      `"2636778518"`,
      `"abc"`,
      `"abc"`,
      `"a b"`,
      `"a b"`,
    ])
    assertEquals(seen.map((request) => request.method), [
      "PUT",
      "DELETE",
      "PUT",
      "DELETE",
      "PUT",
      "DELETE",
    ])
  })

  it("refuses an update or delete without an etag before any request", async () => {
    const { client, seen } = setup(() => new Response(null, { status: 204 }))
    for (const etag of ["", "  ", undefined, null, `"1"\r\nX-Evil: 1`, ` "1"`]) {
      const missing = etag as unknown as string
      assertEquals(
        failure(await client.updateObject(TASK, ICS, missing)).code,
        CalDavErrorCode.InvalidArgument,
        JSON.stringify(etag),
      )
      assertEquals(
        failure(await client.deleteObject(TASK, missing)).code,
        CalDavErrorCode.InvalidArgument,
        JSON.stringify(etag),
      )
    }
    assertEquals(seen.length, 0)
  })

  it("refuses an empty iCalendar body before any request", async () => {
    const { client, seen } = setup(() => new Response(null, { status: 201 }))
    assertEquals(
      failure(await client.createObject(INBOX, " ")).code,
      CalDavErrorCode.InvalidArgument,
    )
    assertEquals(
      failure(await client.updateObject(TASK, "", `"1"`)).code,
      CalDavErrorCode.InvalidArgument,
    )
    assertEquals(seen.length, 0)
  })

  it("gives a stale etag (412 on If-Match) its own code, Conflict", async () => {
    const { client } = setup(() => new Response(null, { status: 412 }))
    const update = failure(await client.updateObject(TASK, ICS, `"old"`))
    assertEquals([update.code, update.status], [CalDavErrorCode.Conflict, 412])
    assertEquals(failure(await client.deleteObject(TASK, `"old"`)).code, CalDavErrorCode.Conflict)
  })

  it("reports a taken address on create as AlreadyExists, not Conflict", async () => {
    const { client } = setup(() => new Response(null, { status: 412 }))
    assertEquals(failure(await client.createObject(INBOX, ICS)).code, CalDavErrorCode.AlreadyExists)
  })

  it("reports Stalwart's 412 no-uid-conflict as UidConflict, not Conflict", async () => {
    const body = await fixture("stalwart-412-no-uid-conflict.xml")
    const { client } = setup(() => new Response(body, { status: 412 }))
    const update = failure(await client.updateObject(TASK, ICS, `"1"`))
    assertEquals([update.code, update.condition], [CalDavErrorCode.UidConflict, "no-uid-conflict"])
    assertEquals(failure(await client.createObject(INBOX, ICS)).code, CalDavErrorCode.UidConflict)
  })

  it("maps other refusals to their own codes", async () => {
    const cases: [number, CalDavErrorCode][] = [
      [401, CalDavErrorCode.Unauthorized],
      [403, CalDavErrorCode.Forbidden],
      [404, CalDavErrorCode.NotFound],
      [410, CalDavErrorCode.NotFound],
      [413, CalDavErrorCode.TooLarge],
      [409, CalDavErrorCode.Server],
      [500, CalDavErrorCode.Server],
    ]
    for (const [status, code] of cases) {
      const { client } = setup(() => new Response("", { status }))
      const error = failure(await client.updateObject(TASK, ICS, `"1"`))
      assertEquals([error.code, error.status], [code, status], String(status))
    }
  })

  // A fragment never reaches the server, so a write to `…#x` would land on `…` instead. `#` alone
  // leaves `URL.hash` empty, which is why the bare `#` is a case of its own.
  const fragmentWrites: [string, (client: CalDavClient, url: string) => Promise<unknown>][] = [
    ["createObject", (client, url) => client.createObject(url, ICS)],
    ["updateObject", (client, url) => client.updateObject(url, ICS, `"1"`)],
    ["deleteObject", (client, url) => client.deleteObject(url, `"1"`)],
    ["updateCalendar", (client, url) => client.updateCalendar(url, { displayName: "Renamed" })],
    ["deleteCalendar", (client, url) => client.deleteCalendar(url)],
  ]
  for (const [method, write] of fragmentWrites) {
    it(`${method} refuses a URL with a fragment, an empty one included, before sending`, async () => {
      const { client, seen } = setup(() => new Response(null, { status: 204 }))
      for (const url of [`${INBOX}#event%40x`, `${INBOX}#`, `${TASK}#`]) {
        const result = await write(client, url) as CalDavResult<unknown>
        assertEquals(failure(result).code, CalDavErrorCode.InvalidArgument, url)
      }
      assertEquals(seen.length, 0)
    })
  }
})

describe("calendars", () => {
  it("makes a calendar under the home with a version 7 UUID segment, never the display name", async () => {
    const { client, seen } = setup(() => new Response(null, { status: 201 }))
    const made = output(
      await client.makeCalendar(HOME, { displayName: "Inbox / Later", components: ["VTODO"] }),
    )
    assertMatch(
      made.url,
      /^https:\/\/dav\.example\.com\/dav\/cal\/user%40example\.com\/[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\/$/,
    )
    assertEquals(seen[0].method, "MKCALENDAR")
    assert(seen[0].body!.includes("Inbox / Later"))
  })

  it("reports a refused property of a PROPPATCH", async () => {
    const { client } = setup(() =>
      multistatus(
        `<D:multistatus xmlns:D="DAV:"><D:response><D:href>/dav/cal/user%40example.com/x/</D:href><D:propstat><D:prop><D:displayname/></D:prop><D:status>HTTP/1.1 403 Forbidden</D:status></D:propstat></D:response></D:multistatus>`,
      )
    )
    assertEquals(
      failure(await client.updateCalendar(`${HOME}x/`, { displayName: "New" })).code,
      CalDavErrorCode.Forbidden,
    )
  })

  it("refuses to delete a collection that is not a calendar, such as the home", async () => {
    const { client, seen } = setup(async () =>
      multistatus(await fixture("stalwart-propfind-home.xml"))
    )
    assertEquals(failure(await client.deleteCalendar(HOME)).code, CalDavErrorCode.InvalidArgument)
    assertEquals(seen.map((request) => request.method), ["PROPFIND"])
    assertEquals(seen[0].headers.get("Depth"), "0")
  })

  it("deletes a calendar collection after checking its type", async () => {
    const home = await fixture("stalwart-propfind-home.xml")
    const { client, seen } = setup((request) =>
      request.method === "PROPFIND" ? multistatus(home) : new Response(null, { status: 204 })
    )
    output(await client.deleteCalendar(INBOX))
    assertEquals(seen.map((request) => [request.method, request.url]), [
      ["PROPFIND", INBOX],
      ["DELETE", INBOX],
    ])
  })
})

describe("calendar subscriptions", () => {
  const NC_HOME = `${SERVER}/remote.php/dav/calendars/jane/`
  const PERSONAL = `${NC_HOME}personal/`
  const HOLIDAYS = `${NC_HOME}holidays/`
  const MARKET = "market-day@feeds.example.org"
  const NEW_YEAR = "new-year@feeds.example.org"

  /** The components of one entry's `VCALENDAR`, as `NAME:UID-or-TZID` lines. */
  const shape = (data: string) => {
    const parsed = parseIcal(data)
    assert(parsed.success, data)
    assertEquals(parsed.output.name, "VCALENDAR")
    return parsed.output.components.map((child: IcalComponent) =>
      `${child.name}:${(getProperty(child, "UID") ?? getProperty(child, "TZID"))?.value}`
    )
  }

  const exporting = async () => {
    const feed = await fixture("nextcloud-export-subscription.ics")
    return setup(() => new Response(feed, { headers: { "Content-Type": "text/calendar" } }))
  }

  it("leaves a subscription out of the default listing (Nextcloud)", async () => {
    const { client } = setup(async () => multistatus(await fixture("nextcloud-propfind-home.xml")))
    assertEquals(output(await client.listCalendars(NC_HOME)), [{
      url: PERSONAL,
      displayName: "Personal",
      components: ["VEVENT"],
      color: "#0082c9",
      ctag: "http://sabre.io/ns/sync/12",
      syncToken: "http://sabre.io/ns/sync/12",
    }])
  })

  it("lists a subscription marked subscribed when asked, and never fetches its source", async () => {
    const { client, seen } = setup(async () =>
      multistatus(await fixture("nextcloud-propfind-home.xml"))
    )
    const calendars = output(await client.listCalendars(NC_HOME, { subscriptions: true }))
    assertEquals(calendars.map((calendar) => [calendar.url, calendar.subscribed]), [
      [PERSONAL, undefined],
      [HOLIDAYS, true],
    ])
    assert(!("subscribed" in calendars[0]), "a real calendar carries no subscribed field")
    assertEquals(calendars[1], {
      url: HOLIDAYS,
      displayName: "Public holidays",
      components: ["VEVENT"],
      color: "#795AAB",
      subscribed: true,
    })
    assertEquals(seen.map((request) => [request.method, request.url]), [["PROPFIND", NC_HOME]])
  })

  it("reads the export with credentials and splits it per UID, overrides and zones kept", async () => {
    const { client, seen } = await exporting()
    const events = output(await client.readSubscription!(HOLIDAYS))
    assertEquals(seen.map((request) => [request.method, request.url]), [
      ["GET", `${HOLIDAYS}?export`],
    ])
    assertEquals(seen[0].headers.get("Authorization"), BASIC)
    assertEquals(events.map(({ url, uid, etag }) => [url, uid, etag]), [
      [`${HOLIDAYS}#market-day%40feeds.example.org`, MARKET, null],
      [`${HOLIDAYS}#new-year%40feeds.example.org`, NEW_YEAR, null],
    ])
    assertEquals(shape(events[0].data), [
      "VTIMEZONE:Europe/Berlin",
      `VEVENT:${MARKET}`,
      `VEVENT:${MARKET}`,
    ])
    assertMatch(events[0].data, /RECURRENCE-ID;TZID=Europe\/Berlin:20261014T090000/)
    assertMatch(events[0].data, /X-WR-CALNAME:Public holidays/)
    assertEquals(shape(events[1].data), [`VEVENT:${NEW_YEAR}`])
  })

  it("names each event by the calendar URL and its UID, the same on every read", async () => {
    const { client } = await exporting()
    const first = output(await client.readSubscription!(HOLIDAYS))
    const again = output(await client.readSubscription!(`${HOLIDAYS}?export#stale`))
    assertEquals(again.map((event) => event.url), first.map((event) => event.url))
  })

  it("leaves out a component without a UID", async () => {
    const { client } = await exporting()
    const events = output(await client.readSubscription!(HOLIDAYS))
    assert(events.every((event) => !event.data.includes("No identifier")))
  })

  /** A feed of these components, each given as its content lines. */
  const feedOf = (...components: string[][]) =>
    ["BEGIN:VCALENDAR", "VERSION:2.0", ...components.flat(), "END:VCALENDAR", ""].join("\r\n")

  const zone = (tzid: string, ...extra: string[]) => [
    "BEGIN:VTIMEZONE",
    `TZID:${tzid}`,
    ...extra,
    "BEGIN:STANDARD",
    "DTSTART:19701101T020000",
    "TZOFFSETFROM:-0400",
    "TZOFFSETTO:-0500",
    "END:STANDARD",
    "END:VTIMEZONE",
  ]

  it("keeps a time zone that only a nested component such as a VALARM references", async () => {
    const feed = feedOf(zone("America/New_York"), [
      "BEGIN:VEVENT",
      "UID:party",
      "DTSTART;VALUE=DATE:20261224",
      "BEGIN:VALARM",
      "ACTION:DISPLAY",
      "X-SNOOZE-UNTIL;TZID=America/New_York:20261224T090000",
      "END:VALARM",
      "END:VEVENT",
    ])
    const { client } = setup(() => new Response(feed))
    const [event] = output(await client.readSubscription!(HOLIDAYS))
    assertEquals(shape(event.data), ["VTIMEZONE:America/New_York", "VEVENT:party"])
  })

  it("groups components whose UIDs differ only by surrounding spaces", async () => {
    const feed = feedOf(
      ["BEGIN:VEVENT", "UID:dup@x", "DTSTART;VALUE=DATE:20261224", "END:VEVENT"],
      ["BEGIN:VEVENT", "UID:dup@x ", "RECURRENCE-ID;VALUE=DATE:20261231", "END:VEVENT"],
    )
    const { client } = setup(() => new Response(feed))
    const events = output(await client.readSubscription!(HOLIDAYS))
    assertEquals(events.map((event) => [event.uid, event.url]), [["dup@x", `${HOLIDAYS}#dup%40x`]])
    assertEquals(shape(events[0].data).length, 2)
  })

  it("fails with TooLarge when one big time zone repeated per event outgrows the bound", async () => {
    // A 9 KiB zone and 20 events naming it: the feed is under the 20 KB response limit, but split
    // per UID it would be about 180 KiB, past four times that limit.
    const padding = Array.from({ length: 120 }, (_, i) => `X-PAD-${i}:${"z".repeat(64)}`)
    const events = Array.from({ length: 20 }, (_, i) => [
      "BEGIN:VEVENT",
      `UID:e${i}`,
      "DTSTART;TZID=America/New_York:20261224T090000",
      "END:VEVENT",
    ])
    const feed = feedOf(zone("America/New_York", ...padding), ...events)
    assert(new TextEncoder().encode(feed).byteLength < 20_000, "the feed itself fits the limit")
    const { client } = setup(() => new Response(feed), { maxResponseBytes: 20_000 })
    assertEquals(failure(await client.readSubscription!(HOLIDAYS)).code, CalDavErrorCode.TooLarge)
  })

  it("measures the split export in bytes, not characters, against the bound", async () => {
    // "€" is 3 bytes in UTF-8 and 1 UTF-16 code unit. 10 events share a zone of about 14 KB: split,
    // they hold about 120 KB, past 4 × 20 KB, while their character count stays under it.
    const padding = Array.from({ length: 200 }, (_, i) => `X-PAD-${i}:${"€".repeat(20)}`)
    const events = Array.from({ length: 10 }, (_, i) => [
      "BEGIN:VEVENT",
      `UID:e${i}`,
      "DTSTART;TZID=America/New_York:20261224T090000",
      "END:VEVENT",
    ])
    const feed = feedOf(zone("America/New_York", ...padding), ...events)
    assert(new TextEncoder().encode(feed).byteLength < 20_000, "the feed itself fits the limit")
    // Each entry is no longer than the whole feed, so counting characters stays under the bound.
    assert(feed.length * events.length < 4 * 20_000, "a character count would pass")
    const { client } = setup(() => new Response(feed), { maxResponseBytes: 20_000 })
    assertEquals(failure(await client.readSubscription!(HOLIDAYS)).code, CalDavErrorCode.TooLarge)
  })

  it("fails with Malformed for an export that is not one VCALENDAR", async () => {
    for (
      const body of [
        "<!DOCTYPE html><html><body>Login</body></html>",
        "BEGIN:VEVENT\r\nUID:a\r\nEND:VEVENT\r\n",
        "BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nUID:a\r\n",
      ]
    ) {
      const { client } = setup(() => new Response(body))
      assertEquals(
        failure(await client.readSubscription!(HOLIDAYS)).code,
        CalDavErrorCode.Malformed,
      )
    }
  })

  it("never follows a cross-origin redirect of the export", async () => {
    const { client, seen } = setup(() => redirect(302, "https://feeds.example.org/holidays.ics"))
    const error = failure(await client.readSubscription!(HOLIDAYS))
    assertEquals(error.code, CalDavErrorCode.CrossOriginRedirect)
    assertEquals(seen.map((request) => new URL(request.url).origin), [SERVER])
  })

  it("refuses a subscription on another origin before sending anything", async () => {
    const { client, seen } = await exporting()
    const error = failure(await client.readSubscription!("https://feeds.example.org/holidays/"))
    assertEquals(error.code, CalDavErrorCode.OutsideServer)
    assertEquals(seen.length, 0)
  })

  it("refuses to update or delete an event of a subscription", async () => {
    const { client, seen } = await exporting()
    const [event] = output(await client.readSubscription!(HOLIDAYS))
    assertEquals(
      failure(await client.updateObject(event.url, ICS, `"1"`)).code,
      CalDavErrorCode.InvalidArgument,
    )
    assertEquals(
      failure(await client.deleteObject(event.url, `"1"`)).code,
      CalDavErrorCode.InvalidArgument,
    )
    assertEquals(seen.length, 1)
  })

  it("refuses to delete a subscription as a calendar", async () => {
    const { client, seen } = setup(async () =>
      multistatus(await fixture("nextcloud-propfind-home.xml"))
    )
    assertEquals(
      failure(await client.deleteCalendar(HOLIDAYS)).code,
      CalDavErrorCode.InvalidArgument,
    )
    assertEquals(seen.map((request) => request.method), ["PROPFIND"])
  })
})

describe("a caller's signal", () => {
  it("rejects at once with the signal's reason when it aborts mid-request, and aborts the fetch", async () => {
    // The client's timeout is far away, so only the caller's signal can end the call in time.
    // Five seconds of slack for a loaded machine, against a timeout six times as far.
    const { client, seen } = setup(() => new Promise<Response>(() => {}), { timeoutMs: 30_000 })
    const caller = new AbortController()
    const reason = new Error("the user left")
    const started = Date.now()
    const pending = client.getObject(TASK, { signal: caller.signal })
    setTimeout(() => caller.abort(reason), 10)
    assertStrictEquals(await assertRejects(() => pending), reason)
    assert(Date.now() - started < 5_000, "the call waited for the client's timeout")
    assert(seen[0].signal?.aborted, "the fetch was not aborted, so its socket stays open")
  })

  it("rejects at once with the signal's reason during a stalled body read", async () => {
    const { client } = setup(
      () =>
        new Response(new ReadableStream<Uint8Array>({ pull: () => new Promise<void>(() => {}) })),
      { timeoutMs: 30_000 },
    )
    const caller = new AbortController()
    const reason = new Error("the user left")
    const started = Date.now()
    const pending = client.getObject(TASK, { signal: caller.signal })
    setTimeout(() => caller.abort(reason), 10)
    assertStrictEquals(await assertRejects(() => pending), reason)
    assert(Date.now() - started < 5_000, "the call waited for the client's timeout")
  })

  it("returns Timeout when the caller aborts in the same moment the call timed out", async () => {
    using time = new FakeTime()
    const caller = new AbortController()
    // The caller reacts to the timeout's abort of the fetch by aborting too, before the call
    // settles: the timeout came first, so it is what the call reports.
    const { client } = setup((request) => {
      request.signal?.addEventListener("abort", () => caller.abort(new Error("the user left")))
      return new Promise<Response>(() => {})
    }, { timeoutMs: 1_000 })
    const pending = client.getObject(TASK, { signal: caller.signal })
    await time.tickAsync(1_000)
    assert(caller.signal.aborted, "the caller did not abort, so the race was not exercised")
    assertEquals(failure(await pending).code, CalDavErrorCode.Timeout)
  })

  for (
    const [condition, elapsed, wallTime] of [
      ["the timer fires before the deadline", 1_000, 999],
      ["the deadline arrives before the timer fires", 999, 1_000],
    ] as const
  ) {
    it(`returns Timeout when the caller aborts as ${condition}`, async () => {
      using time = new FakeTime()
      const fakeDate = globalThis.Date
      const caller = new AbortController()
      const { client } = setup(() => new Promise<Response>(() => {}), { timeoutMs: 1_000 })
      const now = time.now + wallTime
      const pending = client.getObject(TASK, { signal: caller.signal })
      try {
        globalThis.Date = new Proxy(fakeDate, {
          get: (target, key) => key === "now" ? () => now : Reflect.get(target, key),
        })
        // Tick synchronously so the caller aborts before the call can settle.
        time.tick(elapsed)
        caller.abort(new Error("the user left"))
        assertEquals(failure(await pending).code, CalDavErrorCode.Timeout)
      } finally {
        globalThis.Date = fakeDate
      }
    })
  }

  it("rejects every method with the reason of an already aborted signal, sending nothing", async () => {
    const { client, seen } = setup(() => new Response("", { status: 200 }))
    const reason = new Error("already gone")
    const signal = AbortSignal.abort(reason)
    const calls: (() => Promise<unknown>)[] = [
      () => client.discover({ signal }),
      () => client.listCalendars(HOME, { signal }),
      () => client.listObjects(INBOX, { component: "VTODO", signal }),
      () => client.getObjects(INBOX, [TASK], { signal }),
      () => client.getObject(TASK, { signal }),
      () => client.createObject(INBOX, "BEGIN:VCALENDAR", { signal }),
      () => client.updateObject(TASK, "BEGIN:VCALENDAR", `"1"`, { signal }),
      () => client.deleteObject(TASK, `"1"`, { signal }),
      () => client.makeCalendar(HOME, { displayName: "A", components: ["VTODO"] }, { signal }),
      () => client.updateCalendar(INBOX, { displayName: "A" }, { signal }),
      () => client.deleteCalendar(INBOX, { signal }),
      () => client.getPrivileges!(INBOX, { signal }),
      () => client.readSubscription!(INBOX, { signal }),
    ]
    for (const call of calls) assertStrictEquals(await assertRejects(call), reason)
    assertEquals(seen.length, 0)
  })

  it("leaves no listener on the caller's signal after the call", async () => {
    const { client } = setup(() => new Response("BEGIN:VCALENDAR", { status: 200 }))
    const caller = new AbortController()
    let listeners = 0
    const add = caller.signal.addEventListener.bind(caller.signal)
    const remove = caller.signal.removeEventListener.bind(caller.signal)
    caller.signal.addEventListener = (...args: Parameters<typeof add>) => {
      listeners++
      add(...args)
    }
    caller.signal.removeEventListener = (...args: Parameters<typeof remove>) => {
      listeners--
      remove(...args)
    }
    assert((await client.getObject(TASK, { signal: caller.signal })).success)
    assertEquals(listeners, 0)
  })
})

describe("limits", () => {
  it("stops reading a response over maxResponseBytes", async () => {
    const { client } = setup(() => new Response("x".repeat(2048), { status: 200 }), {
      maxResponseBytes: 1024,
    })
    assertEquals(failure(await client.getObject(TASK)).code, CalDavErrorCode.TooLarge)
  })

  it("reports Timeout when the body reader's deadline ends the read before the call's timer", async () => {
    using time = new FakeTime()
    const fakeDate = globalThis.Date
    // The answer arrives when the call's time is up by the clock but its timer has not fired yet,
    // so only the body reader's own deadline, 1 ms, ends the read. The body ignores the fetch's
    // signal. FakeTime's `Date` is a proxy, so the skewed clock is a proxy over it.
    const { client } = setup(() => {
      const skewed = time.now + 1_000
      globalThis.Date = new Proxy(fakeDate, {
        get: (target, key) => key === "now" ? () => skewed : Reflect.get(target, key),
      })
      // No buffering, so the first pull is the reader's first read, after its deadline is set.
      return new Response(
        new ReadableStream<Uint8Array>({
          pull: () => {
            reading.resolve()
            return new Promise<void>(() => {})
          },
        }, { highWaterMark: 0 }),
      )
    }, { timeoutMs: 1_000 })
    const reading = Promise.withResolvers<void>()
    try {
      const pending = client.getObject(TASK)
      await reading.promise
      // One millisecond: the call's own timer, 1000 ms away, never fires in this test.
      await time.tickAsync(1)
      assertEquals(failure(await pending).code, CalDavErrorCode.Timeout)
    } finally {
      globalThis.Date = fakeDate
    }
  })

  it("aborts the fetch when the call ends before its timeout, so no request outlives it", async () => {
    // The body reader ends this call long before the client's timeout would abort the fetch.
    const { client, seen } = setup(() => new Response("x".repeat(2048), { status: 200 }), {
      maxResponseBytes: 1024,
      timeoutMs: 3_000,
    })
    assertEquals(failure(await client.getObject(TASK)).code, CalDavErrorCode.TooLarge)
    assert(seen[0].signal?.aborted, "the fetch was not aborted, so its socket stays open")
  })

  it("times out a slow trickle at the call deadline and aborts the fetch", async () => {
    // Each chunk arrives well inside a per-chunk budget, so only a whole-call deadline stops it.
    // The stream errors when the fetch's signal aborts, as a real fetch body does.
    const { client, seen } = setup((request) => {
      let timer: ReturnType<typeof setTimeout> | undefined
      return new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            request.signal?.addEventListener("abort", () => {
              clearTimeout(timer)
              controller.error(request.signal?.reason)
            })
          },
          pull: (controller) =>
            new Promise<void>((resolve) => {
              timer = setTimeout(() => {
                controller.enqueue(new TextEncoder().encode("X"))
                resolve()
              }, 5)
            }),
        }),
        { status: 200 },
      )
    }, { timeoutMs: 60 })
    const started = Date.now()
    const error = failure(await client.getObject(TASK))
    assertEquals(error.code, CalDavErrorCode.Timeout)
    // Five seconds of slack for a loaded machine; without the deadline the trickle never ends.
    assert(Date.now() - started < 5_000, "the call outlived its deadline")
    assert(seen[0].signal?.aborted, "the fetch was not aborted, so its socket stays open")
  })

  it("times out a body that stalls past the call deadline, even when it ignores the fetch's signal", async () => {
    // The body sends nothing for ten seconds, then ends. It never watches the fetch's signal, so
    // only the body reader's own deadline can stop the read in time. Without it the read succeeds.
    let timer: ReturnType<typeof setTimeout> | undefined
    const { client } = setup(
      () =>
        new Response(
          new ReadableStream<Uint8Array>({
            pull: (controller) =>
              new Promise<void>((resolve) => {
                timer = setTimeout(() => {
                  controller.close()
                  resolve()
                }, 10_000)
              }),
            cancel: () => clearTimeout(timer),
          }),
          { status: 200 },
        ),
      { timeoutMs: 60 },
    )
    const started = Date.now()
    assertEquals(failure(await client.getObject(TASK)).code, CalDavErrorCode.Timeout)
    assert(Date.now() - started < 5_000, "the call outlived its deadline")
  })

  it("times out a trickle past the call deadline, even when it ignores the fetch's signal", async () => {
    // One byte every 5 ms, far inside any per-chunk budget, ending only after ten seconds: a stall
    // budget alone lets it finish, so only a whole-read deadline stops it at 60 ms.
    let sent = 0
    let timer: ReturnType<typeof setTimeout> | undefined
    const { client } = setup(
      () =>
        new Response(
          new ReadableStream<Uint8Array>({
            pull: (controller) =>
              new Promise<void>((resolve) => {
                timer = setTimeout(() => {
                  if (++sent > 2_000) controller.close()
                  else controller.enqueue(new TextEncoder().encode("X"))
                  resolve()
                }, 5)
              }),
            cancel: () => clearTimeout(timer),
          }),
          { status: 200 },
        ),
      { timeoutMs: 60 },
    )
    const started = Date.now()
    assertEquals(failure(await client.getObject(TASK)).code, CalDavErrorCode.Timeout)
    assert(Date.now() - started < 5_000, "the call outlived its deadline")
  })

  it("times out a request that never answers", async () => {
    const { client } = setup(
      (request) =>
        new Promise<Response>(() => {
          // Never settles; only the deadline ends the call.
          void request
        }),
      { timeoutMs: 30 },
    )
    assertEquals(failure(await client.getObject(TASK)).code, CalDavErrorCode.Timeout)
  })

  it("still reports Timeout when the caller's signal does not abort", async () => {
    const { client } = setup(() => new Promise<Response>(() => {}), { timeoutMs: 30 })
    const caller = new AbortController()
    const error = failure(await client.getObject(TASK, { signal: caller.signal }))
    assertEquals(error.code, CalDavErrorCode.Timeout)
  })

  it("reports a failed connection as Network", async () => {
    const { client } = setup(() => Promise.reject(new TypeError("connection refused")))
    assertEquals(failure(await client.getObject(TASK)).code, CalDavErrorCode.Network)
  })
})

describe("getPrivileges", () => {
  const set = (inner: string, href = "/dav/cal/user%40example.com/1.0%20%2F%20Inbox/") =>
    multistatus(
      `<?xml version="1.0"?><D:multistatus xmlns:D="DAV:"><D:response><D:href>${href}</D:href>${inner}</D:response></D:multistatus>`,
    )
  const OK = "<D:status>HTTP/1.1 200 OK</D:status>"

  it("returns the names of the DAV privileges the server lists for this user, from one PROPFIND of depth 0", async () => {
    // What Stalwart 0.16 answers the user a calendar is shared with for reading.
    const { client, seen } = setup(() =>
      set(
        `<D:propstat><D:prop><D:current-user-privilege-set><D:privilege><D:read/></D:privilege><D:privilege><D:read-current-user-privilege-set/></D:privilege><D:privilege><X:other xmlns:X="urn:x"/></D:privilege></D:current-user-privilege-set></D:prop>${OK}</D:propstat>`,
      )
    )
    assertEquals(output(await client.getPrivileges!(INBOX)), [
      "read",
      "read-current-user-privilege-set",
    ])
    assertEquals(
      seen.map((request) => [request.method, request.url, request.headers.get("Depth")]),
      [
        ["PROPFIND", INBOX, "0"],
      ],
    )
    assertMatch(seen[0].body ?? "", /current-user-privilege-set/)
  })

  it("returns an empty list when the server lists no privilege", async () => {
    const { client } = setup(() =>
      set(`<D:propstat><D:prop><D:current-user-privilege-set/></D:prop>${OK}</D:propstat>`)
    )
    assertEquals(output(await client.getPrivileges!(INBOX)), [])
  })

  it("returns null when the server does not give the property, or answers for another address", async () => {
    const missing =
      "<D:propstat><D:prop><D:current-user-privilege-set/></D:prop><D:status>HTTP/1.1 404 Not Found</D:status></D:propstat>"
    const listed =
      `<D:propstat><D:prop><D:current-user-privilege-set><D:privilege><D:read/></D:privilege></D:current-user-privilege-set></D:prop>${OK}</D:propstat>`
    for (const answer of [set(missing), set(listed, "/dav/cal/other/")]) {
      const { client } = setup(() => answer)
      assertEquals(output(await client.getPrivileges!(INBOX)), null)
    }
  })

  it("fails when the answer is not a multistatus, as from a proxy that answers 403 or shows a sign-in page", async () => {
    for (const status of [403, 200]) {
      const { client } = setup(() => new Response("<html>Sign in</html>", { status }))
      assert(!(await client.getPrivileges!(INBOX)).success)
    }
  })
})
