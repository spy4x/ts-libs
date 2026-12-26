import { expect } from "@std/expect"
import { Hono } from "hono"
import {
  inlineBlockHashes,
  nginxAddHeaders,
  securityHeaderList,
  securityHeaders,
  withScriptNonce,
  withSecurityHeaders,
} from "./security-headers.ts"

const STYLE = `\nbody {\n  margin: 0;\n}\n`
const SCRIPT = `\ndocument.documentElement.dataset.ready = "1"\n`
const SHELL = `<html><head><style>${STYLE}</style><script>${SCRIPT}</script>` +
  `<script src="/app.js">fallback()</script><script></script></head></html>`

async function sha(body: string): Promise<string> {
  const digest = new Uint8Array(
    await crypto.subtle.digest(`SHA-256`, new TextEncoder().encode(body)),
  )
  return `'sha256-${btoa(String.fromCharCode(...digest))}'`
}

async function policy(options?: Parameters<typeof securityHeaders>[0]) {
  const app = new Hono()
  app.use(await securityHeaders(options))
  app.get(`/`, (c) => c.text(`ok`))
  const response = await app.request(`/`)
  await response.body?.cancel()
  return response
}

Deno.test(`hashes each inline block and skips external scripts and empty blocks`, async () => {
  expect(await inlineBlockHashes(SHELL, `script`)).toEqual([await sha(SCRIPT)])
  expect(await inlineBlockHashes(SHELL, `style`)).toEqual([await sha(STYLE)])
})

Deno.test(`denies framing, sniffing and referrers on every response`, async () => {
  const response = await policy()
  expect(response.headers.get(`x-frame-options`)).toBe(`DENY`)
  expect(response.headers.get(`x-content-type-options`)).toBe(`nosniff`)
  expect(response.headers.get(`referrer-policy`)).toBe(`no-referrer`)
  expect(response.headers.get(`content-security-policy`)).toContain(`frame-ancestors 'none'`)
})

Deno.test(`allows the shell's inline blocks by hash and never unsafe-inline`, async () => {
  const csp = (await policy({ shellHtml: SHELL })).headers.get(`content-security-policy`) ?? ``
  expect(csp).toContain(`script-src 'self' ${await sha(SCRIPT)}`)
  expect(csp).toContain(`style-src 'self' ${await sha(STYLE)}`)
  expect(csp).not.toContain(`unsafe-inline`)
  expect(csp).not.toContain(`unsafe-eval`)
})

Deno.test(`a consumer's extra sources are appended to the defaults, not replacing them`, async () => {
  const csp = (await policy({
    extraSources: {
      imgSrc: [`https://img.example.com`],
      connectSrc: [`https://api.example.com`],
      fontSrc: [`https://fonts.example.com`],
    },
  })).headers.get(`content-security-policy`) ?? ``
  expect(csp).toContain(`img-src 'self' data: https://img.example.com`)
  expect(csp).toContain(`connect-src 'self' https://api.example.com`)
  expect(csp).toContain(`font-src 'self' https://fonts.example.com`)
  expect(csp).toContain(`default-src 'self'`)
})

Deno.test(`without extra sources no font, media, worker or manifest directive is added`, async () => {
  const csp = (await policy()).headers.get(`content-security-policy`) ?? ``
  for (const name of [`font-src`, `media-src`, `worker-src`, `manifest-src`]) {
    expect(csp).not.toContain(name)
  }
  expect(csp).toContain(`object-src 'none'`)
})

Deno.test(`widening workerSrc, mediaSrc or manifestSrc keeps the app's own origin allowed`, async () => {
  const csp = (await policy({
    extraSources: {
      workerSrc: [`blob:`],
      mediaSrc: [`https://media.example.com`],
      manifestSrc: [`https://cdn.example.com`],
    },
  })).headers.get(`content-security-policy`) ?? ``
  expect(csp).toContain(`worker-src 'self' blob:`)
  expect(csp).toContain(`media-src 'self' https://media.example.com`)
  expect(csp).toContain(`manifest-src 'self' https://cdn.example.com`)
})

Deno.test(`frameSrc lets the page frame another origin and keeps its own`, async () => {
  const csp = (await policy({ extraSources: { frameSrc: [`https://widget.example.com`] } }))
    .headers.get(`content-security-policy`) ?? ``
  expect(csp).toContain(`frame-src 'self' https://widget.example.com`)
  expect(csp).toContain(`frame-ancestors 'none'`)
})

Deno.test(`without frameSrc no frame-src is added: frames fall back to default-src`, async () => {
  const csp = (await policy()).headers.get(`content-security-policy`) ?? ``
  expect(csp).not.toMatch(/(^|; )frame-src /)
})

const OPTION_SETS: Parameters<typeof securityHeaders>[0][] = [
  undefined,
  {},
  { shellHtml: SHELL },
  {
    shellHtml: SHELL,
    extraSources: {
      scriptSrc: [`https://js.example.com`],
      styleSrc: [`https://css.example.com`],
      imgSrc: [`https://img.example.com`],
      connectSrc: [`https://api.example.com`, `wss://ws.example.com`],
      fontSrc: [`https://fonts.example.com`],
      mediaSrc: [`https://media.example.com`],
      workerSrc: [`blob:`],
      manifestSrc: [`https://cdn.example.com`],
      formAction: [`https://app.example.com`],
      frameSrc: [`https://widget.example.com`],
    },
  },
]

Deno.test(`the header list and the middleware give the same headers for the same options`, async () => {
  for (const options of OPTION_SETS) {
    const app = new Hono()
    app.use(await securityHeaders(options))
    app.get(`/`, (c) => c.body(null))
    const sent = [...(await app.request(`/`)).headers]

    const list = await securityHeaderList(options)

    expect(sent).toEqual(list)
    expect(list.map(([name]) => name)).toContain(`content-security-policy`)
    expect(list.length).toBeGreaterThanOrEqual(5)
  }
})

Deno.test(`the header list carries the policy and the fixed headers under lower-case names`, async () => {
  const headers = new Map(await securityHeaderList({ shellHtml: SHELL }))
  expect(headers.get(`content-security-policy`)).toContain(`script-src 'self' ${await sha(SCRIPT)}`)
  expect(headers.get(`x-frame-options`)).toBe(`DENY`)
  expect(headers.get(`x-content-type-options`)).toBe(`nosniff`)
  expect(headers.get(`referrer-policy`)).toBe(`no-referrer`)
  expect(headers.get(`strict-transport-security`)).toBe(`max-age=15552000; includeSubDomains`)
})

Deno.test(`the middleware replaces a header the route set and removes X-Powered-By`, async () => {
  const app = new Hono()
  app.use(await securityHeaders())
  app.get(`/`, (c) => {
    c.header(`X-Frame-Options`, `ALLOWALL`)
    c.header(`X-Powered-By`, `Hono`)
    return c.text(`ok`)
  })
  const response = await app.request(`/`)
  await response.body?.cancel()
  expect(response.headers.get(`x-frame-options`)).toBe(`DENY`)
  expect(response.headers.has(`x-powered-by`)).toBe(false)
})

Deno.test(`forms may post to the app's own origin only, unless formAction adds an origin`, async () => {
  const csp = async (options?: Parameters<typeof securityHeaderList>[0]) =>
    new Map(await securityHeaderList(options)).get(`content-security-policy`)?.split(`; `)
  expect(await csp()).toContain(`form-action 'self'`)
  expect(await csp({ extraSources: { formAction: [`https://app.example.com`] } }))
    .toContain(`form-action 'self' https://app.example.com`)
})

Deno.test(`writes style-src-attr only when styleSrcAttr lists a source, and leaves style-src alone`, async () => {
  const csp = async (options?: Parameters<typeof securityHeaderList>[0]) =>
    new Map(await securityHeaderList(options)).get(`content-security-policy`)?.split(`; `)
  const without = await csp()
  expect(without?.some((d) => d.startsWith(`style-src-attr`))).toBe(false)
  expect(
    (await csp({ extraSources: { styleSrcAttr: [] } }))?.some((d) =>
      d.startsWith(`style-src-attr`)
    ),
  ).toBe(false)
  const withAttr = await csp({ extraSources: { styleSrcAttr: [`'unsafe-inline'`] } })
  expect(withAttr).toContain(`style-src-attr 'unsafe-inline'`)
  expect(withAttr).toContain(`style-src 'self'`)
})

Deno.test(`allows one render's nonce in script-src and changes nothing else`, async () => {
  const list = await securityHeaderList({ extraSources: { scriptSrc: [`https://a.example.com`] } })
  const csp = (headers: [string, string][]) =>
    new Map(headers).get(`content-security-policy`)?.split(`; `)
  for (const nonce of [`0f9a3c`, `aB3+/x_-==`]) {
    const allowed = withScriptNonce(list, nonce)
    expect(csp(allowed)).toContain(`script-src 'self' https://a.example.com 'nonce-${nonce}'`)
    expect(csp(allowed)?.filter((d) => d.includes(`nonce-`))).toHaveLength(1)
    expect(allowed.filter(([name]) => name !== `content-security-policy`))
      .toEqual(list.filter(([name]) => name !== `content-security-policy`))
  }
})

Deno.test(`ignores a nonce that is not base64 or hex, so it cannot add a source or a directive`, async () => {
  const list = await securityHeaderList()
  for (const nonce of [`abc'; script-src *`, `abc *`, `abc;x`, ``, `ab=c`, 42, undefined, null]) {
    expect(withScriptNonce(list, nonce)).toEqual(list)
  }
})

const NOT_ONE_SOURCE: [why: string, value: string][] = [
  [`a second directive`, `https://a.example.com;script-src`],
  [`a second policy`, `https://a.example.com,default-src`],
  [`a second source`, `https://a.example.com 'unsafe-inline'`],
  [`a tab`, `https://a.example.com\t*`],
  [`a newline`, `https://a.example.com\nx`],
  [`a carriage return`, `https://a.example.com\rx`],
  [`a character outside ASCII`, `https://é.example.com`],
  [`nothing`, ``],
]

for (const [why, value] of NOT_ONE_SOURCE) {
  Deno.test(`refuses a formAction value that holds ${why}, without repeating the value`, async () => {
    const error = await securityHeaderList({
      extraSources: { formAction: [`https://ok.example`, value] },
    })
      .then(() => undefined, (thrown: Error) => thrown)
    expect(error?.message).toContain(`extraSources.formAction[1]`)
    if (value !== ``) expect(error?.message).not.toContain(value)
  })
}

Deno.test(`refuses a value that is not one source in every directive, in the list and the middleware`, async () => {
  const keys = [
    `scriptSrc`,
    `styleSrc`,
    `imgSrc`,
    `connectSrc`,
    `fontSrc`,
    `mediaSrc`,
    `workerSrc`,
    `manifestSrc`,
    `formAction`,
    `frameSrc`,
    `styleSrcAttr`,
  ] as const
  for (const key of keys) {
    const options = { extraSources: { [key]: [`https://a.example.com;script-src`] } }
    await expect(securityHeaderList(options)).rejects.toThrow(`extraSources.${key}[0]`)
    await expect(securityHeaders(options)).rejects.toThrow(`extraSources.${key}[0]`)
  }
})

Deno.test(`accepts the source forms a policy uses, an nginx variable among them`, async () => {
  const sources = [
    `https://cdn.example.com`,
    `https://*.example.com:8443/path/`,
    `wss://ws.example.com`,
    `blob:`,
    `'sha256-AAAA+/=='`,
    `$csp_error_tracker`,
  ]
  const csp = new Map(await securityHeaderList({ extraSources: { connectSrc: sources } }))
    .get(`content-security-policy`)
  expect(csp?.split(`; `)).toContain(`connect-src 'self' ${sources.join(` `)}`)
})

Deno.test(`writes each header as one add_header line that nginx also sends with an error page`, async () => {
  const headers = await securityHeaderList({ shellHtml: SHELL })
  const text = nginxAddHeaders(headers)
  expect(text.endsWith(`\n`)).toBe(true)
  expect(text.slice(0, -1).split(`\n`)).toEqual(
    headers.map(([name, value]) => `add_header ${name} "${value}" always;`),
  )
  expect(text).toContain(`add_header x-frame-options "DENY" always;\n`)
  expect(nginxAddHeaders([])).toBe(``)
})

const REFUSED_BY_NGINX: [why: string, value: string][] = [
  [`a double quote`, `ok" always; add_header x-evil "1`],
  [`a backslash`, `ok\\`],
  [`a newline`, `ok\nadd_header x-evil 1;`],
  [`a carriage return`, `ok\rreturn 200;`],
  [`a NUL character`, `ok\u0000`],
  [`a tab`, `ok\tok`],
  [`a DEL character`, `ok\u007f`],
  [`a variable that is not allowed`, `default-src $http_x_evil`],
  [`a variable whose name starts with an allowed one`, `default-src $csp_error_tracker_2`],
  [`an allowed name in braces`, `default-src \${csp_error_tracker}`],
  [`a lone dollar sign`, `costs 5$ here`],
  [`a dollar sign before an allowed variable`, `default-src $$csp_error_tracker`],
  [
    `an allowed variable followed by one that is not`,
    `default-src $csp_error_tracker $http_x_evil`,
  ],
]

for (const [why, value] of REFUSED_BY_NGINX) {
  Deno.test(`the nginx rendering refuses a value that holds ${why}, naming the header only`, () => {
    let message = ``
    try {
      nginxAddHeaders([[`x-ok`, `fine`], [`x-custom`, value]], {
        allowedVariables: [`$csp_error_tracker`],
      })
    } catch (error) {
      message = (error as Error).message
    }
    expect(message).toContain(`The value of x-custom cannot be written`)
    expect(message).not.toContain(value)
  })
}

Deno.test(`the nginx rendering writes a declared variable and refuses it when not declared`, () => {
  const headers: [string, string][] = [
    [`content-security-policy`, `connect-src 'self' $csp_error_tracker; img-src 'self' data:`],
  ]
  expect(nginxAddHeaders(headers, { allowedVariables: [`$csp_error_tracker`] })).toBe(
    `add_header content-security-policy "connect-src 'self' $csp_error_tracker; img-src 'self' data:" always;\n`,
  )
  expect(() => nginxAddHeaders(headers)).toThrow(`content-security-policy`)
  expect(() => nginxAddHeaders(headers, { allowedVariables: [`$csp_other`] })).toThrow(
    `content-security-policy`,
  )
})

Deno.test(`the nginx rendering accepts what a real policy holds: quotes, colons, semicolons, hashes`, async () => {
  const [hash] = await inlineBlockHashes(SHELL, `script`)
  const value =
    `script-src 'self' ${hash} https://*.example.com:8443/a?b=c&d=e#f; max-age=1, x=(y) {z}`
  expect(nginxAddHeaders([[`X_Custom-1`, value]])).toBe(
    `add_header X_Custom-1 "${value}" always;\n`,
  )
})

Deno.test(`the nginx rendering writes a value of 4093 bytes, the longest nginx loads`, () => {
  const value = `a`.repeat(4093)
  expect(nginxAddHeaders([[`content-security-policy`, value]])).toBe(
    `add_header content-security-policy "${value}" always;\n`,
  )
})

Deno.test(`the nginx rendering refuses a value over 4093 bytes, naming the header and its length`, () => {
  for (const value of [`a`.repeat(4094), `é` + `a`.repeat(4092)]) {
    let message = ``
    try {
      nginxAddHeaders([[`x-ok`, `fine`], [`content-security-policy`, value]])
    } catch (error) {
      message = (error as Error).message
    }
    expect(message).toContain(`The value of content-security-policy cannot be written`)
    expect(message).toContain(`4094 bytes`)
    expect(message).toContain(`4093 bytes`)
    expect(message).not.toContain(value)
  }
})

Deno.test(`the nginx rendering refuses a header name that is more than one word`, () => {
  for (const name of [``, `x evil`, `x-a;`, `x-a"`, `x-$a`, `x-a\n`, `x-a{`, `x:a`]) {
    expect(() => nginxAddHeaders([[name, `ok`]])).toThrow(`header name`)
  }
})

Deno.test(`the nginx rendering refuses an allowed variable that is not a dollar sign and a name`, () => {
  for (const variable of [`csp_error_tracker`, `$`, `$a b`, `$a;`, `\${a}`, ``]) {
    expect(() => nginxAddHeaders([], { allowedVariables: [variable] })).toThrow(`allowedVariables`)
  }
})

Deno.test(`a copied response carries the list, its own other headers, its status and its body`, async () => {
  const list = await securityHeaderList()
  const original = new Response(`gone`, {
    status: 410,
    statusText: `Gone for good`,
    headers: { "content-type": `text/plain`, "x-request-id": `r1` },
  })

  const copy = withSecurityHeaders(original, list)

  expect(copy).not.toBe(original)
  for (const [name, value] of list) expect(copy.headers.get(name)).toBe(value)
  expect(copy.headers.get(`content-type`)).toBe(`text/plain`)
  expect(copy.headers.get(`x-request-id`)).toBe(`r1`)
  expect(copy.status).toBe(410)
  expect(copy.statusText).toBe(`Gone for good`)
  expect(await copy.text()).toBe(`gone`)
})

Deno.test(`a copied response has the same headers as the middleware sends for the same route`, async () => {
  const route = () =>
    new Response(`ok`, {
      headers: { "X-Frame-Options": `ALLOWALL`, "X-Powered-By": `Hono`, "x-own": `kept` },
    })
  const app = new Hono()
  app.use(await securityHeaders())
  app.get(`/`, route)
  const sent = await app.request(`/`)
  await sent.body?.cancel()

  const copy = withSecurityHeaders(route(), await securityHeaderList())
  await copy.body?.cancel()

  expect([...copy.headers].sort()).toEqual([...sent.headers].sort())
  expect(copy.headers.get(`x-frame-options`)).toBe(`DENY`)
  expect(copy.headers.has(`x-powered-by`)).toBe(false)
  expect(copy.headers.get(`x-own`)).toBe(`kept`)
})

const SANDBOX = `sandbox; default-src 'none'`

/** Each way the library adds its headers to a route's response, by the name a test title uses. */
const APPLIERS: [way: string, apply: (route: () => Response) => Promise<Response>][] = [
  [`the middleware`, async (route) => {
    const app = new Hono()
    app.use(await securityHeaders())
    app.get(`/`, route)
    const sent = await app.request(`/`)
    await sent.body?.cancel()
    return sent
  }],
  [`a copied response`, async (route) => {
    const copy = withSecurityHeaders(route(), await securityHeaderList())
    await copy.body?.cancel()
    return copy
  }],
]

for (const [way, apply] of APPLIERS) {
  Deno.test(`${way} keeps the Content-Security-Policy a route set itself`, async () => {
    const sent = await apply(() =>
      new Response(`ok`, { headers: { "Content-Security-Policy": SANDBOX } })
    )
    expect(sent.headers.get(`content-security-policy`)).toBe(SANDBOX)
  })

  Deno.test(`${way} sends the library policy when the route set none`, async () => {
    const policy = new Map(await securityHeaderList()).get(`content-security-policy`)
    const sent = await apply(() => new Response(`ok`))
    expect(sent.headers.get(`content-security-policy`)).toBe(policy)
  })

  Deno.test(`${way} keeps a route's policy set under a lower-case header name`, async () => {
    const sent = await apply(() =>
      new Response(`ok`, { headers: [[`content-security-policy`, SANDBOX]] })
    )
    expect(sent.headers.get(`Content-Security-Policy`)).toBe(SANDBOX)
  })

  Deno.test(`${way} keeps a route's policy but still replaces its other headers`, async () => {
    const sent = await apply(() =>
      new Response(`ok`, {
        headers: {
          "Content-Security-Policy": SANDBOX,
          "X-Frame-Options": `ALLOWALL`,
          "X-Powered-By": `Hono`,
        },
      })
    )
    expect(sent.headers.get(`content-security-policy`)).toBe(SANDBOX)
    expect(sent.headers.get(`x-frame-options`)).toBe(`DENY`)
    expect(sent.headers.has(`x-powered-by`)).toBe(false)
  })
}

Deno.test(`a copied response has the same headers as the middleware for a route with its own policy`, async () => {
  const route = () =>
    new Response(`ok`, {
      headers: { "Content-Security-Policy": SANDBOX, "X-Frame-Options": `ALLOWALL` },
    })
  const [[, middleware], [, copy]] = APPLIERS
  const sent = await middleware(route)
  const copied = await copy(route)
  expect([...copied.headers].sort()).toEqual([...sent.headers].sort())
})

Deno.test(`a response with immutable headers is copied, not changed`, async () => {
  const redirect = Response.redirect(`https://example.com/next`, 303)
  expect(() => redirect.headers.set(`x-frame-options`, `DENY`)).toThrow(TypeError)

  const copy = withSecurityHeaders(redirect, await securityHeaderList())

  expect(copy.status).toBe(303)
  expect(copy.headers.get(`location`)).toBe(`https://example.com/next`)
  expect(copy.headers.get(`x-frame-options`)).toBe(`DENY`)
  expect(redirect.headers.has(`x-frame-options`)).toBe(false)
})

/**
 * A response whose headers refuse every change, as a `fetch` response's do, but which carries any
 * headers and body a test needs.
 */
function immutableResponse(body: string, init: ResponseInit): Response {
  const response = new Response(body, init)
  const headers = new Headers(response.headers)
  for (const change of [`set`, `append`, `delete`] as const) {
    headers[change] = () => {
      throw new TypeError(`Headers are immutable`)
    }
  }
  Object.defineProperty(response, `headers`, { value: headers })
  return response
}

Deno.test(`the middleware adds its headers to a redirect, whose headers are immutable`, async () => {
  const [[, middleware]] = APPLIERS
  const sent = await middleware(() => Response.redirect(`https://example.com/next`, 303))

  expect(sent.status).toBe(303)
  expect(sent.headers.get(`location`)).toBe(`https://example.com/next`)
  expect(sent.headers.get(`x-frame-options`)).toBe(`DENY`)
  expect(sent.headers.get(`content-security-policy`)).toContain(`frame-ancestors 'none'`)
})

Deno.test(`the middleware copies an immutable response with its status, body and own headers`, async () => {
  const app = new Hono()
  app.use(await securityHeaders())
  app.get(`/`, () => {
    const response = immutableResponse(`proxied`, {
      status: 202,
      statusText: `Accepted Later`,
      headers: [
        [`content-security-policy`, SANDBOX],
        [`x-frame-options`, `ALLOWALL`],
        [`x-powered-by`, `upstream`],
        [`x-own`, `kept`],
        [`set-cookie`, `session=1; Path=/; HttpOnly`],
        [`set-cookie`, `theme=dark; Path=/`],
      ],
    })
    expect(() => response.headers.set(`x-frame-options`, `DENY`)).toThrow(TypeError)
    return response
  })
  const sent = await app.request(`/`)

  expect(sent.status).toBe(202)
  expect(sent.statusText).toBe(`Accepted Later`)
  expect(await sent.text()).toBe(`proxied`)
  expect(sent.headers.get(`content-security-policy`)).toBe(SANDBOX)
  expect(sent.headers.get(`x-frame-options`)).toBe(`DENY`)
  expect(sent.headers.get(`referrer-policy`)).toBe(`no-referrer`)
  expect(sent.headers.has(`x-powered-by`)).toBe(false)
  expect(sent.headers.get(`x-own`)).toBe(`kept`)
  expect(sent.headers.getSetCookie()).toEqual([`session=1; Path=/; HttpOnly`, `theme=dark; Path=/`])
})

Deno.test(`the middleware leaves a response with changeable headers in place`, async () => {
  const route = new Response(`ok`, { headers: { "X-Own": `kept` } })
  const app = new Hono()
  app.use(await securityHeaders())
  app.get(`/`, () => route)
  const sent = await app.request(`/`)
  await sent.body?.cancel()

  expect(sent).toBe(route)
  expect(sent.headers.get(`x-frame-options`)).toBe(`DENY`)
})

Deno.test(`a response without a body is copied without one`, async () => {
  const copy = withSecurityHeaders(new Response(null, { status: 204 }), await securityHeaderList())

  expect(copy.status).toBe(204)
  expect(copy.body).toBe(null)
  expect(copy.headers.get(`referrer-policy`)).toBe(`no-referrer`)
})

Deno.test(`a response that cannot be rebuilt is returned as it is`, async () => {
  const list = await securityHeaderList()
  // A WebSocket upgrade answers 101, which `new Response` refuses to build on Node; a stand-in
  // with that status is all the helper reads.
  const upgrade = { status: 101, headers: new Headers({ upgrade: `websocket` }) } as Response
  const failed = Response.error()

  expect(withSecurityHeaders(upgrade, list)).toBe(upgrade)
  expect(withSecurityHeaders(failed, list)).toBe(failed)
})

Deno.test(`a copied response keeps every Set-Cookie header`, async () => {
  const headers = new Headers()
  headers.append(`set-cookie`, `session=1; Path=/; HttpOnly`)
  headers.append(`set-cookie`, `theme=dark; Path=/`)
  const copy = withSecurityHeaders(new Response(`ok`, { headers }), await securityHeaderList())
  expect(copy.headers.getSetCookie()).toEqual([`session=1; Path=/; HttpOnly`, `theme=dark; Path=/`])
})

Deno.test(`strictTransportSecurity overrides header in list, middleware and nginx`, async () => {
  const list = await securityHeaderList({ strictTransportSecurity: `max-age=31536000` })
  expect(new Map(list).get(`strict-transport-security`)).toBe(`max-age=31536000`)

  const response = await policy({ strictTransportSecurity: `max-age=31536000` })
  expect(response.headers.get(`strict-transport-security`)).toBe(`max-age=31536000`)

  expect(nginxAddHeaders(list)).toContain(
    `add_header strict-transport-security "max-age=31536000" always;\n`,
  )
})

Deno.test(`strictTransportSecurity: false omits it from list, middleware and nginx`, async () => {
  const list = await securityHeaderList({ strictTransportSecurity: false })
  expect(new Map(list).has(`strict-transport-security`)).toBe(false)

  const response = await policy({ strictTransportSecurity: false })
  expect(response.headers.has(`strict-transport-security`)).toBe(false)

  expect(nginxAddHeaders(list)).not.toContain(`strict-transport-security`)
})

const INVALID_HSTS: [why: string, value: unknown][] = [
  [`an empty string`, ``],
  [`only whitespace`, `   `],
  [`a control character`, `max-age=60\r\nx-evil: 1`],
  [`a non-ASCII character`, `max-age=60; é`],
  [`true`, true],
  [`a number`, 123],
]

for (const [why, value] of INVALID_HSTS) {
  Deno.test(`refuses strictTransportSecurity with ${why} without repeating it`, async () => {
    const options = { strictTransportSecurity: value as string | false }
    const listError = await securityHeaderList(options).then(
      () => undefined,
      (thrown: Error) => thrown,
    )
    expect(listError?.message).toContain(`printable ASCII`)
    if (typeof value === `string` && value.trim() !== ``) {
      expect(listError?.message).not.toContain(value)
    }

    const mwError = await securityHeaders(options).then(
      () => undefined,
      (thrown: Error) => thrown,
    )
    expect(mwError?.message).toContain(`strictTransportSecurity`)
    if (typeof value === `string` && value.trim() !== ``) {
      expect(mwError?.message).not.toContain(value)
    }
  })
}
