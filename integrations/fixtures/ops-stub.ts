/** Test helpers for the operations clients' tests: a recording `fetch` and recorded replies. */

/** One request a stub saw. */
export interface StubCall {
  url: URL
  headers: Headers
  redirect: RequestRedirect | undefined
}

/** A fetch stub that records every call and answers the n-th call with `respond(n)`. */
export const stub = (respond: (n: number) => Response | Promise<Response>) => {
  const calls: StubCall[] = []
  const fetcher = ((input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({
      url: new URL(String(input)),
      headers: new Headers(init?.headers),
      redirect: init?.redirect,
    })
    return Promise.resolve(respond(calls.length))
  }) as typeof fetch
  return { calls, fetcher }
}

/** A sleeper that waits for nothing, so retries run at once. */
export const noSleep = (): Promise<void> => Promise.resolve()

/** The text of a recorded reply in `fixtures/`. */
export const fixture = (path: string): Promise<string> =>
  Deno.readTextFile(new URL(`./${path}`, import.meta.url))

/** A recorded reply as the server sent it. */
export const recorded = async (path: string, type = "application/json"): Promise<Response> =>
  new Response(await fixture(path), { status: 200, headers: { "content-type": type } })

/** A JSON reply. */
export const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })
