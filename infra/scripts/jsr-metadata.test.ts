import { describe, it } from "@std/testing/bdd"
import { expect } from "@std/expect"

import {
  buildAllRequests,
  buildPackageRequests,
  loadMetadata,
  packageDifferences,
  requireApiToken,
  runCheck,
  sendRequest,
} from "./jsr-metadata.ts"
import { workspaceDirs } from "./contract.ts"
import { RUNTIME_DENO_ONLY } from "./test-runtimes.ts"

const REPOSITORY = { owner: "spy4x", name: "ts-libs" }

describe("buildPackageRequests", () => {
  it("builds one PATCH request per field, description first", () => {
    const requests = buildPackageRequests(
      "time",
      { description: "IANA time-zone arithmetic on Intl.", runtimeCompat: { deno: true } },
      REPOSITORY,
    )

    expect(requests).toHaveLength(3)
    expect(requests[0]).toEqual({
      method: "PATCH",
      url: "https://api.jsr.io/scopes/spy4x/packages/time",
      body: { description: "IANA time-zone arithmetic on Intl." },
    })
    expect(requests[1]).toEqual({
      method: "PATCH",
      url: "https://api.jsr.io/scopes/spy4x/packages/time",
      body: { githubRepository: REPOSITORY },
    })
    expect(requests[2]).toEqual({
      method: "PATCH",
      url: "https://api.jsr.io/scopes/spy4x/packages/time",
      body: { runtimeCompat: { deno: true } },
    })
  })

  it("never mixes two fields into one request body", () => {
    const requests = buildPackageRequests(
      "net",
      { description: "SSRF guards.", runtimeCompat: { deno: true } },
      REPOSITORY,
    )

    for (const request of requests) {
      expect(Object.keys(request.body)).toHaveLength(1)
    }
  })
})

describe("buildAllRequests", () => {
  it("builds three requests per package in the metadata file", () => {
    const requests = buildAllRequests({
      repository: REPOSITORY,
      packages: {
        net: { description: "SSRF guards.", runtimeCompat: { deno: true } },
        time: { description: "Time zones.", runtimeCompat: { deno: true, browser: true } },
      },
    })

    expect(requests).toHaveLength(6)
    expect(requests.filter((r) => r.url.endsWith("/net"))).toHaveLength(3)
    expect(requests.filter((r) => r.url.endsWith("/time"))).toHaveLength(3)
  })
})

describe("requireApiToken", () => {
  it("throws when JSR_API_TOKEN is not set", () => {
    const original = Deno.env.get("JSR_API_TOKEN")
    Deno.env.delete("JSR_API_TOKEN")
    try {
      expect(() => requireApiToken()).toThrow("JSR_API_TOKEN")
    } finally {
      if (original !== undefined) Deno.env.set("JSR_API_TOKEN", original)
    }
  })

  it("returns the token when it is set", () => {
    const original = Deno.env.get("JSR_API_TOKEN")
    Deno.env.set("JSR_API_TOKEN", "test-token-value")
    try {
      expect(requireApiToken()).toBe("test-token-value")
    } finally {
      if (original === undefined) Deno.env.delete("JSR_API_TOKEN")
      else Deno.env.set("JSR_API_TOKEN", original)
    }
  })
})

/**
 * `sendRequest` calls the module-global `fetch`, so this test swaps `globalThis.fetch` for a fake
 * and restores the original in `finally` — same approach as `platform/api/api.test.ts`.
 */
function withFakeFetch(
  handler: (input: RequestInfo | URL, init?: RequestInit) => Response | Promise<Response>,
  run: () => Promise<void>,
): Promise<void> {
  const real = globalThis.fetch
  function fetch(...args: [input: RequestInfo | URL, init?: RequestInit]): Promise<Response> {
    return Promise.resolve(handler(args[0], args[1]))
  }
  globalThis.fetch = fetch
  return run().finally(() => {
    globalThis.fetch = real
  })
}

describe("sendRequest", () => {
  it("sends the bearer token and the request body as JSON", async () => {
    let capturedInit: RequestInit | undefined
    let capturedUrl: RequestInfo | URL | undefined

    await withFakeFetch(
      (input, init) => {
        capturedUrl = input
        capturedInit = init
        return new Response(null, { status: 200 })
      },
      async () => {
        await sendRequest(
          {
            method: "PATCH",
            url: "https://api.jsr.io/scopes/spy4x/packages/time",
            body: { description: "IANA time-zone arithmetic." },
          },
          "secret-token",
        )
      },
    )

    expect(capturedUrl).toBe("https://api.jsr.io/scopes/spy4x/packages/time")
    expect(capturedInit?.method).toBe("PATCH")
    const headers = new Headers(capturedInit?.headers)
    expect(headers.get("authorization")).toBe("Bearer secret-token")
    expect(capturedInit?.body).toBe(JSON.stringify({ description: "IANA time-zone arithmetic." }))
  })

  it("rejects with the status and body when JSR returns an error", async () => {
    await withFakeFetch(
      () => new Response("scope member required", { status: 403 }),
      async () => {
        await expect(
          sendRequest(
            {
              method: "PATCH",
              url: "https://api.jsr.io/scopes/spy4x/packages/time",
              body: { description: "x" },
            },
            "secret-token",
          ),
        ).rejects.toThrow("403")
      },
    )
  })
})

const TIME = { description: `Time zones.`, runtimeCompat: { deno: true, browser: true } }

describe(`packageDifferences`, () => {
  it(`finds nothing when the live package matches the file`, () => {
    const live = {
      description: `Time zones.`,
      runtimeCompat: { browser: true, deno: true, node: null },
      githubRepository: { id: 1, owner: `spy4x`, name: `ts-libs` },
    }
    expect(packageDifferences(`time`, TIME, REPOSITORY, live)).toEqual([])
  })

  it(`names each field that differs`, () => {
    const live = {
      description: ``,
      runtimeCompat: {},
      githubRepository: null,
    }
    const differences = packageDifferences(`time`, TIME, REPOSITORY, live)
    expect(differences).toHaveLength(3)
    expect(differences[0]).toContain(`time: description`)
    expect(differences[1]).toContain(`time: runtimeCompat`)
    expect(differences[2]).toContain(`time: githubRepository`)
  })

  it(`names a repository with the right owner but another name`, () => {
    const live = { ...TIME, githubRepository: { owner: `spy4x`, name: `other` } }
    const differences = packageDifferences(`time`, TIME, REPOSITORY, live)
    expect(differences).toEqual([
      `time: githubRepository is spy4x/other, the file has spy4x/ts-libs`,
    ])
  })

  it(`treats a runtime marked false on JSR as different from one the file leaves out`, () => {
    const live = {
      description: `Time zones.`,
      runtimeCompat: { browser: true, deno: true, node: false },
      githubRepository: REPOSITORY,
    }
    expect(packageDifferences(`time`, TIME, REPOSITORY, live)).toHaveLength(1)
  })
})

describe(`runCheck`, () => {
  const metadata = { repository: REPOSITORY, packages: { time: TIME } }

  it(`returns 0 when every package matches`, async () => {
    const lines: string[] = []
    await withFakeFetch(
      () => Response.json({ ...TIME, githubRepository: REPOSITORY }),
      async () => {
        expect(await runCheck(metadata, (line) => lines.push(line))).toBe(0)
      },
    )
  })

  it(`returns 1 and prints each difference when a package differs`, async () => {
    const lines: string[] = []
    await withFakeFetch(
      () => Response.json({ description: ``, runtimeCompat: {}, githubRepository: REPOSITORY }),
      async () => {
        expect(await runCheck(metadata, (line) => lines.push(line))).toBe(1)
      },
    )
    expect(lines.join(`\n`)).toContain(`time: description`)
    expect(lines.join(`\n`)).toContain(`time: runtimeCompat`)
  })

  it(`returns 1 when JSR does not answer with the package`, async () => {
    const lines: string[] = []
    await withFakeFetch(
      () => new Response(`not found`, { status: 404 }),
      async () => {
        expect(await runCheck(metadata, (line) => lines.push(line))).toBe(1)
      },
    )
    expect(lines.join(`\n`)).toContain(`404`)
  })
})

describe(`infra/jsr-metadata.json`, () => {
  const root = new URL(`../../`, import.meta.url)

  it(`lists every workspace package and nothing else`, async () => {
    const metadata = await loadMetadata(new URL(`infra/jsr-metadata.json`, root).pathname)
    const workspace = workspaceDirs(await Deno.readTextFile(new URL(`deno.jsonc`, root)))
    expect(Object.keys(metadata.packages).sort()).toEqual([...workspace].sort())
  })

  it(`claims Node and Bun exactly for the packages CI tests on them`, async () => {
    const metadata = await loadMetadata(new URL(`infra/jsr-metadata.json`, root).pathname)
    for (const [name, { runtimeCompat }] of Object.entries(metadata.packages)) {
      const tested = !(name in RUNTIME_DENO_ONLY)
      expect({ name, node: runtimeCompat.node === true }).toEqual({ name, node: tested })
      expect({ name, bun: runtimeCompat.bun === true }).toEqual({ name, bun: tested })
      expect({ name, deno: runtimeCompat.deno }).toEqual({ name, deno: true })
    }
  })

  it(`keeps every description within JSR's 250 characters`, async () => {
    const metadata = await loadMetadata(new URL(`infra/jsr-metadata.json`, root).pathname)
    for (const [name, { description }] of Object.entries(metadata.packages)) {
      expect({ name, length: description.length <= 250 && description.length > 0 }).toEqual({
        name,
        length: true,
      })
    }
  })
})
