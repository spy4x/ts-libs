import { expect } from "@std/expect"
import { Hono } from "hono"
import {
  nginxAddHeaders,
  securityHeaderList,
  securityHeaders,
  type SecurityHeadersOptions,
} from "./security-headers.ts"

const CORP = `cross-origin-resource-policy`

async function sent(options?: SecurityHeadersOptions): Promise<string | null> {
  const app = new Hono()
  app.use(await securityHeaders(options))
  app.get(`/`, (c) => c.body(null))
  return (await app.request(`/`)).headers.get(CORP)
}

Deno.test(`without the option Cross-Origin-Resource-Policy stays same-origin`, async () => {
  expect(new Map(await securityHeaderList()).get(CORP)).toBe(`same-origin`)
  expect(await sent()).toBe(`same-origin`)
  expect(nginxAddHeaders(await securityHeaderList())).toContain(
    `add_header ${CORP} "same-origin" always;\n`,
  )
})

for (const value of [`same-origin`, `same-site`, `cross-origin`] as const) {
  Deno.test(`crossOriginResourcePolicy ${value} sets the header in the list, the middleware and nginx`, async () => {
    const options = { crossOriginResourcePolicy: value }
    const list = await securityHeaderList(options)
    expect(list.filter(([name]) => name === CORP)).toEqual([[CORP, value]])
    expect(await sent(options)).toBe(value)
    expect(nginxAddHeaders(list)).toContain(`add_header ${CORP} "${value}" always;\n`)
  })
}

for (const value of [``, `Cross-Origin`, `cross-origin\r\nx-evil: 1`, true, 1]) {
  Deno.test(`refuses crossOriginResourcePolicy ${JSON.stringify(value)}, without repeating it`, async () => {
    const options = { crossOriginResourcePolicy: value } as unknown as SecurityHeadersOptions
    const error = await securityHeaderList(options).then(() => null, (e: Error) => e)
    expect(error?.message).toBe(
      `crossOriginResourcePolicy must be "same-origin", "same-site" or "cross-origin"`,
    )
    await expect(securityHeaders(options)).rejects.toThrow(`crossOriginResourcePolicy must be`)
  })
}
