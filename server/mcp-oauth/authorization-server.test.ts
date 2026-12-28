/// <reference lib="deno.unstable" />
import { expect } from "@std/expect"
import { describe, it } from "@std/testing/bdd"
import { type Context, Hono } from "hono"
import { loggedErrors } from "@integration-testing"
import { encodeBase64Url } from "@std/encoding/base64url"
import { randomBase64Url, sha256Hex } from "@spy4x/platform/tokens"
import { createApprovalCode } from "./approval-code.ts"
import {
  type AuthorizationServerOptions,
  type ConsentDetails,
  createAuthorizationServer,
  defaultConsentPage,
  OWNER_PASSWORD_FIELD,
} from "./authorization-server.ts"
import {
  createPasswordHasher,
  MIN_PASSWORD_ITERATIONS,
  type PasswordHasher,
} from "../sign-in/password.ts"
import type { ClientMetadata, ClientMetadataSource } from "./client-metadata.ts"
import { KvOAuthStore } from "./kv-store.ts"
import { MemoryOAuthStore } from "./memory-store.ts"
import { type CodeRecord, type OAuthStore, OAuthStoreContentionError } from "./model.ts"
import { CLAUDE_REDIRECT_URI } from "./redirect-uri.ts"
import { createResourceServer, type ResourceGuardEnv } from "./resource-server.ts"

const ISSUER = "https://auth.example.com"
const RESOURCE = "https://mcp.example.com/mcp"
const OTHER_RESOURCE = "https://other.example.com/mcp"
const CLAUDE = "https://claude.example/oauth/client-metadata"
const CLAUDE_CODE = "https://claude.example/oauth/claude-code-client-metadata"

const clients: ClientMetadataSource = {
  load(clientId) {
    if (clientId === CLAUDE) {
      return Promise.resolve({
        clientId,
        clientName: "Claude",
        redirectUris: [CLAUDE_REDIRECT_URI, "https://evil.example/cb"],
      })
    }
    if (clientId === CLAUDE_CODE) {
      return Promise.resolve({
        clientId,
        clientName: "Claude Code",
        redirectUris: ["http://localhost/callback", "http://127.0.0.1/callback"],
      })
    }
    return Promise.resolve(undefined)
  },
}

/** An invented owner password and its hash; the lowest iteration count keeps the tests fast. */
const OWNER_PASSWORD = "an invented owner password"
const hasher = createPasswordHasher({
  pepper: "an-invented-test-pepper-0123456789abcdef",
  iterations: MIN_PASSWORD_ITERATIONS,
})
const ownerPassword = { hash: await hasher.hash(OWNER_PASSWORD), hasher }

async function challengeOf(verifier: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))
  return encodeBase64Url(new Uint8Array(digest))
}

function setup(overrides: Partial<AuthorizationServerOptions> = {}) {
  let now = 1_000_000
  const clock = { now: () => now }
  const store = new MemoryOAuthStore({ clock })
  const server = createAuthorizationServer({
    issuer: ISSUER,
    resources: [RESOURCE, OTHER_RESOURCE],
    store,
    clients,
    scopes: ["tasks"],
    clock,
    confirmOwner: (c) => c.req.header("remote-user") === "owner",
    ...overrides,
  })
  const app = new Hono()
  app.route("/", server.app)
  const mcp = new Hono<ResourceGuardEnv>()
  const rs = createResourceServer({ resource: RESOURCE, issuer: ISSUER, verifier: server.verifier })
  mcp.use("/mcp", rs.guard)
  mcp.post("/mcp", (c) => c.json({ ok: true, scope: c.var.oauth.scope }))
  const other = new Hono<ResourceGuardEnv>()
  const ors = createResourceServer({
    resource: OTHER_RESOURCE,
    issuer: ISSUER,
    verifier: server.verifier,
  })
  other.use("/mcp", ors.guard)
  other.post("/mcp", (c) => c.json({ ok: true }))

  const verifier = randomBase64Url(32)

  async function authorizeParams(extra: Record<string, string | undefined> = {}) {
    const params: Record<string, string | undefined> = {
      response_type: "code",
      client_id: CLAUDE,
      redirect_uri: CLAUDE_REDIRECT_URI,
      code_challenge: await challengeOf(verifier),
      code_challenge_method: "S256",
      resource: RESOURCE,
      state: "state-123",
      scope: "tasks",
      ...extra,
    }
    const query = new URLSearchParams()
    for (const [name, value] of Object.entries(params)) {
      if (value !== undefined) query.set(name, value)
    }
    return query
  }

  function getAuthorize(query: URLSearchParams, owner = true) {
    return app.request(`${ISSUER}/authorize?${query}`, {
      headers: owner ? { "remote-user": "owner" } : {},
    })
  }

  function postConsent(
    body: Record<string, string>,
    headers: Record<string, string> = { origin: ISSUER, "sec-fetch-site": "same-origin" },
  ) {
    return app.request(`${ISSUER}/authorize`, {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        "remote-user": "owner",
        ...headers,
      },
      body: new URLSearchParams(body).toString(),
    })
  }

  async function consentId(response: Response): Promise<string> {
    expect(response.status).toBe(200)
    const match = /name="consent_id" value="([^"]+)"/.exec(await response.text())
    if (!match) throw new Error("consent page has no consent_id")
    return match[1]
  }

  /** Runs the browser part and returns the redirect URL carrying the code. */
  async function approve(extra: Record<string, string | undefined> = {}): Promise<URL> {
    const id = await consentId(await getAuthorize(await authorizeParams(extra)))
    const response = await postConsent({ consent_id: id, decision: "approve" })
    expect(response.status).toBe(302)
    return new URL(response.headers.get("location")!)
  }

  function token(body: Record<string, string>, headers: Record<string, string> = {}) {
    return app.request(`${ISSUER}/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", ...headers },
      body: new URLSearchParams(body).toString(),
    })
  }

  function redeem(code: string, extra: Record<string, string> = {}) {
    return token({
      grant_type: "authorization_code",
      code,
      code_verifier: verifier,
      client_id: CLAUDE,
      redirect_uri: CLAUDE_REDIRECT_URI,
      resource: RESOURCE,
      ...extra,
    })
  }

  function callMcp(accessToken: string, target: Hono<ResourceGuardEnv> = mcp, url = RESOURCE) {
    return target.request(url, {
      method: "POST",
      headers: { authorization: `Bearer ${accessToken}` },
    })
  }

  return {
    app,
    other,
    server,
    store,
    verifier,
    clock,
    advance: (ms: number) => (now += ms),
    authorizeParams,
    getAuthorize,
    postConsent,
    consentId,
    approve,
    token,
    redeem,
    callMcp,
  }
}

/**
 * After a replay raced the first redemption, no token may work: every response is refused, or the
 * tokens it carries are refused by the guard and by the token endpoint.
 */
async function expectNoWorkingToken(t: ReturnType<typeof setup>, responses: Response[]) {
  let refused = 0
  for (const response of responses) {
    const body = await response.json()
    if (response.status !== 200) {
      expect(body.error).toBe("invalid_grant")
      refused++
      continue
    }
    expect((await t.callMcp(body.access_token)).status).toBe(401)
    const refresh = await t.token({
      grant_type: "refresh_token",
      refresh_token: body.refresh_token,
      client_id: CLAUDE,
    })
    expect((await refresh.json()).error).toBe("invalid_grant")
  }
  expect(refused).toBeGreaterThanOrEqual(1)
}

describe("createAuthorizationServer", () => {
  it("completes a full flow: consent, code, tokens, a guarded call and a refresh", async () => {
    const t = setup()
    const page = await t.getAuthorize(await t.authorizeParams())
    expect(page.headers.get("x-frame-options")).toBe("DENY")
    expect(page.headers.get("cache-control")).toBe("no-store")
    expect(page.headers.get("content-security-policy")).toBe(
      "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'",
    )
    const html = await page.clone().text()
    expect(html).toContain("claude.example")
    expect(html).toContain("claude.ai")
    const id = await t.consentId(page)

    const approved = await t.postConsent({ consent_id: id, decision: "approve" })
    expect(approved.status).toBe(302)
    const callback = new URL(approved.headers.get("location")!)
    expect(callback.origin + callback.pathname).toBe(CLAUDE_REDIRECT_URI)
    expect(callback.searchParams.get("state")).toBe("state-123")
    expect(callback.searchParams.get("iss")).toBe(ISSUER)
    const code = callback.searchParams.get("code")!

    const issued = await t.redeem(code)
    expect(issued.status).toBe(200)
    expect(issued.headers.get("cache-control")).toBe("no-store")
    const tokens = await issued.json()
    expect(tokens.token_type).toBe("Bearer")
    expect(tokens.expires_in).toBe(900)
    expect(tokens.scope).toBe("tasks")

    const call = await t.callMcp(tokens.access_token)
    expect(call.status).toBe(200)
    expect(await call.json()).toEqual({ ok: true, scope: "tasks" })

    const refreshed = await t.token({
      grant_type: "refresh_token",
      refresh_token: tokens.refresh_token,
      client_id: CLAUDE,
      resource: RESOURCE,
    })
    expect(refreshed.status).toBe(200)
    const next = await refreshed.json()
    expect(next.refresh_token).not.toBe(tokens.refresh_token)
    expect((await t.callMcp(next.access_token)).status).toBe(200)
  })

  it("serves metadata that makes Claude pick CIMD with S256 PKCE", async () => {
    const t = setup()
    const response = await t.app.request(`${ISSUER}/.well-known/oauth-authorization-server`)
    expect(await response.json()).toEqual({
      issuer: ISSUER,
      authorization_endpoint: `${ISSUER}/authorize`,
      token_endpoint: `${ISSUER}/token`,
      revocation_endpoint: `${ISSUER}/revoke`,
      revocation_endpoint_auth_methods_supported: ["none"],
      response_types_supported: ["code"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none"],
      client_id_metadata_document_supported: true,
      authorization_response_iss_parameter_supported: true,
      scopes_supported: ["tasks"],
    })
  })

  it("accepts Claude Code's loopback redirect on any port", async () => {
    const t = setup()
    const callback = await t.approve({
      client_id: CLAUDE_CODE,
      redirect_uri: "http://localhost:53682/callback",
    })
    expect(callback.host).toBe("localhost:53682")
    const issued = await t.redeem(callback.searchParams.get("code")!, {
      client_id: CLAUDE_CODE,
      redirect_uri: "http://localhost:53682/callback",
    })
    expect(issued.status).toBe(200)
  })

  it("warns on the consent page when the code goes to a loopback address", async () => {
    const t = setup()
    const page = await t.getAuthorize(
      await t.authorizeParams({
        client_id: CLAUDE_CODE,
        redirect_uri: "http://127.0.0.1:4000/callback",
      }),
    )
    expect(await page.text()).toContain("a program on this computer")
  })

  it("asks the owner to approve only a sign-in they started, for every client", async () => {
    const t = setup()
    const html = await (await t.getAuthorize(await t.authorizeParams())).text()
    expect(html).toContain("Approve only if you just started this sign-in yourself.")
    expect(html).not.toContain("a program on this computer")
  })

  describe("refuses the authorization request", () => {
    it("on a host other than the issuer's, even with a forged Remote-User", async () => {
      const t = setup()
      const query = await t.authorizeParams()
      const response = await t.app.request(`https://mcp.example.com/authorize?${query}`, {
        headers: { "remote-user": "owner" },
      })
      expect(response.status).toBe(403)
    })

    it("when the owner is not confirmed, and stores nothing", async () => {
      const t = setup()
      const response = await t.getAuthorize(await t.authorizeParams(), false)
      expect(response.status).toBe(403)
      expect(response.headers.get("location")).toBeNull()
    })

    it("for an unknown client, without redirecting", async () => {
      const t = setup()
      const query = await t.authorizeParams({ client_id: "https://unknown.example/client" })
      const response = await t.getAuthorize(query)
      expect(response.status).toBe(400)
      expect(response.headers.get("location")).toBeNull()
    })

    it("for a redirect URI the client lists but the allowlist does not, without redirecting", async () => {
      const t = setup()
      const query = await t.authorizeParams({ redirect_uri: "https://evil.example/cb" })
      const response = await t.getAuthorize(query)
      expect(response.status).toBe(400)
      expect(response.headers.get("location")).toBeNull()
    })

    it("for an allowlisted redirect URI the client does not list, without redirecting", async () => {
      const t = setup()
      const query = await t.authorizeParams({ redirect_uri: "http://localhost:4000/callback" })
      const response = await t.getAuthorize(query)
      expect(response.status).toBe(400)
      expect(response.headers.get("location")).toBeNull()
    })

    it("for a redirect URI that differs from the registered one only by a suffix", async () => {
      const t = setup()
      const query = await t.authorizeParams({ redirect_uri: `${CLAUDE_REDIRECT_URI}/x` })
      expect((await t.getAuthorize(query)).status).toBe(400)
    })

    it("when a parameter is repeated", async () => {
      const t = setup()
      const query = await t.authorizeParams()
      query.append("state", "second")
      expect((await t.getAuthorize(query)).status).toBe(400)
    })

    async function redirectError(
      extra: Record<string, string | undefined>,
    ): Promise<URLSearchParams> {
      const t = setup()
      const response = await t.getAuthorize(await t.authorizeParams(extra))
      expect(response.status).toBe(302)
      const location = new URL(response.headers.get("location")!)
      expect(location.origin + location.pathname).toBe(CLAUDE_REDIRECT_URI)
      expect(location.searchParams.get("state")).toBe("state-123")
      expect(location.searchParams.get("code")).toBeNull()
      return location.searchParams
    }

    it("without PKCE", async () => {
      const params = await redirectError({
        code_challenge: undefined,
        code_challenge_method: undefined,
      })
      expect(params.get("error")).toBe("invalid_request")
    })

    it("with a challenge but no method, which would mean plain", async () => {
      const params = await redirectError({ code_challenge_method: undefined })
      expect(params.get("error")).toBe("invalid_request")
    })

    it("with plain PKCE", async () => {
      const params = await redirectError({
        code_challenge_method: "plain",
        code_challenge: randomBase64Url(32),
      })
      expect(params.get("error")).toBe("invalid_request")
    })

    it("with a challenge that is not an S256 digest", async () => {
      const params = await redirectError({ code_challenge: "short" })
      expect(params.get("error")).toBe("invalid_request")
    })

    it("without a resource when the server has several", async () => {
      const params = await redirectError({ resource: undefined })
      expect(params.get("error")).toBe("invalid_target")
    })

    it("for a resource this server does not serve", async () => {
      const params = await redirectError({ resource: "https://elsewhere.example/mcp" })
      expect(params.get("error")).toBe("invalid_target")
    })

    it("for an unknown scope", async () => {
      const params = await redirectError({ scope: "tasks admin" })
      expect(params.get("error")).toBe("invalid_scope")
    })

    it("for a response type other than code", async () => {
      const params = await redirectError({ response_type: "token" })
      expect(params.get("error")).toBe("unsupported_response_type")
    })
  })

  describe("refuses the consent submission", () => {
    it("on a host other than the issuer's, even with forged headers", async () => {
      const t = setup()
      const id = await t.consentId(await t.getAuthorize(await t.authorizeParams()))
      const forged = await t.app.request("https://mcp.example.com/authorize", {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          "remote-user": "owner",
          origin: ISSUER,
          "sec-fetch-site": "same-origin",
        },
        body: new URLSearchParams({ consent_id: id, decision: "approve" }).toString(),
      })
      expect(forged.status).toBe(403)
      expect(forged.headers.get("location")).toBeNull()
    })

    it("from another site", async () => {
      const t = setup()
      const id = await t.consentId(await t.getAuthorize(await t.authorizeParams()))
      const response = await t.postConsent(
        { consent_id: id, decision: "approve" },
        { origin: "https://evil.example", "sec-fetch-site": "cross-site" },
      )
      expect(response.status).toBe(403)
      expect(response.headers.get("location")).toBeNull()
    })

    it("when the owner is not confirmed", async () => {
      const t = setup({ confirmOwner: (c) => c.req.method === "GET" })
      const id = await t.consentId(await t.getAuthorize(await t.authorizeParams()))
      const response = await t.postConsent({ consent_id: id, decision: "approve" })
      expect(response.status).toBe(403)
    })

    it("a second time with the same consent id", async () => {
      const t = setup()
      const id = await t.consentId(await t.getAuthorize(await t.authorizeParams()))
      expect((await t.postConsent({ consent_id: id, decision: "approve" })).status).toBe(302)
      expect((await t.postConsent({ consent_id: id, decision: "approve" })).status).toBe(400)
    })

    it("after the consent page expired", async () => {
      const t = setup()
      const id = await t.consentId(await t.getAuthorize(await t.authorizeParams()))
      t.advance(10 * 60_000)
      expect((await t.postConsent({ consent_id: id, decision: "approve" })).status).toBe(400)
    })

    it("for an unknown consent id", async () => {
      const t = setup()
      const response = await t.postConsent({ consent_id: "nope", decision: "approve" })
      expect(response.status).toBe(400)
    })
  })

  it("redirects with access_denied when the owner denies", async () => {
    const t = setup()
    const id = await t.consentId(await t.getAuthorize(await t.authorizeParams()))
    const response = await t.postConsent({ consent_id: id, decision: "deny" })
    const location = new URL(response.headers.get("location")!)
    expect(location.searchParams.get("error")).toBe("access_denied")
    expect(location.searchParams.get("code")).toBeNull()
  })

  describe("with an owner password", () => {
    const withPassword = () => setup({ confirmOwner: undefined, ownerPassword })

    it("shows the consent page without forward-auth, with a labelled password input", async () => {
      const t = withPassword()
      const page = await t.getAuthorize(await t.authorizeParams(), false)
      expect(page.status).toBe(200)
      const html = await page.clone().text()
      expect(html).toContain(`<label for="owner-password">Owner password</label>`)
      expect(html).toMatch(
        /<input id="owner-password" type="password" name="owner_password" autocomplete="current-password">/,
      )
      expect(html).not.toContain(`role="alert"`)
    })

    it("approves with the right password", async () => {
      const t = withPassword()
      const id = await t.consentId(await t.getAuthorize(await t.authorizeParams(), false))
      const response = await t.postConsent({
        consent_id: id,
        decision: "approve",
        [OWNER_PASSWORD_FIELD]: OWNER_PASSWORD,
      })
      expect(response.status).toBe(302)
      const code = new URL(response.headers.get("location")!).searchParams.get("code")!
      expect((await t.redeem(code)).status).toBe(200)
    })

    it("shows the page again with an accessible error on a wrong password, and the consent still works", async () => {
      const t = withPassword()
      const id = await t.consentId(await t.getAuthorize(await t.authorizeParams(), false))
      const wrong = await t.postConsent({
        consent_id: id,
        decision: "approve",
        [OWNER_PASSWORD_FIELD]: "an invented wrong password",
      })
      expect(wrong.status).toBe(403)
      expect(wrong.headers.get("location")).toBeNull()
      expect(wrong.headers.get("x-frame-options")).toBe("DENY")
      const html = await wrong.text()
      expect(html).toContain(
        `<p id="owner-password-error" role="alert">Wrong password. Try again.</p>`,
      )
      expect(html).toContain(`aria-invalid="true" aria-describedby="owner-password-error"`)
      expect(html).toContain(`name="consent_id" value="${id}"`)
      const right = await t.postConsent({
        consent_id: id,
        decision: "approve",
        [OWNER_PASSWORD_FIELD]: OWNER_PASSWORD,
      })
      expect(right.status).toBe(302)
      expect(new URL(right.headers.get("location")!).searchParams.get("code")).not.toBeNull()
    })

    it("shows the page again on an empty password, and the consent still works", async () => {
      const t = withPassword()
      const id = await t.consentId(await t.getAuthorize(await t.authorizeParams(), false))
      const bodies: Record<string, string>[] = [{}, { [OWNER_PASSWORD_FIELD]: "" }]
      for (const body of bodies) {
        const empty = await t.postConsent({ consent_id: id, decision: "approve", ...body })
        expect(empty.status).toBe(400)
        expect(await empty.text()).toContain(`role="alert">Enter the owner password.</p>`)
      }
      const right = await t.postConsent({
        consent_id: id,
        decision: "approve",
        [OWNER_PASSWORD_FIELD]: OWNER_PASSWORD,
      })
      expect(right.status).toBe(302)
    })

    it("denies without a password", async () => {
      const t = withPassword()
      const id = await t.consentId(await t.getAuthorize(await t.authorizeParams(), false))
      const response = await t.postConsent({ consent_id: id, decision: "deny" })
      expect(response.status).toBe(302)
      const location = new URL(response.headers.get("location")!)
      expect(location.searchParams.get("error")).toBe("access_denied")
    })

    it("requires both confirmOwner and the password when both are set", async () => {
      const t = setup({ ownerPassword })
      expect((await t.getAuthorize(await t.authorizeParams(), false)).status).toBe(403)
      const id = await t.consentId(await t.getAuthorize(await t.authorizeParams()))
      const noPassword = await t.postConsent({ consent_id: id, decision: "approve" })
      expect(noPassword.status).toBe(400)
      const notOwner = await t.app.request(`${ISSUER}/authorize`, {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          origin: ISSUER,
          "sec-fetch-site": "same-origin",
        },
        body: new URLSearchParams({
          consent_id: id,
          decision: "approve",
          [OWNER_PASSWORD_FIELD]: OWNER_PASSWORD,
        }).toString(),
      })
      expect(notOwner.status).toBe(403)
      const both = await t.postConsent({
        consent_id: id,
        decision: "approve",
        [OWNER_PASSWORD_FIELD]: OWNER_PASSWORD,
      })
      expect(both.status).toBe(302)
    })

    describe("caps wrong passwords", () => {
      /** The shared hasher, counting how often it checks a password. */
      function countingHasher() {
        const counter = { verifies: 0 }
        const counted: PasswordHasher = {
          hash: (password) => hasher.hash(password),
          verify: (password, stored) => {
            counter.verifies++
            return hasher.verify(password, stored)
          },
        }
        return { counter, ownerPassword: { hash: ownerPassword.hash, hasher: counted } }
      }
      const WRONG = "an invented wrong password"
      const approve = (t: ReturnType<typeof setup>, id: string, password: string) =>
        t.postConsent({ consent_id: id, decision: "approve", [OWNER_PASSWORD_FIELD]: password })
      const newConsent = async (t: ReturnType<typeof setup>) =>
        await t.consentId(await t.getAuthorize(await t.authorizeParams(), false))

      it("refuses approvals with 429 and Retry-After after maxFailures wrong passwords, until the window ends, then counts again", async () => {
        const t = setup({
          confirmOwner: undefined,
          ownerPassword: { ...ownerPassword, maxFailures: 3, windowMs: 60_000 },
        })
        const id = await newConsent(t)
        for (let i = 0; i < 3; i++) expect((await approve(t, id, WRONG)).status).toBe(403)
        const locked = await approve(t, id, OWNER_PASSWORD)
        expect(locked.status).toBe(429)
        expect(locked.headers.get("retry-after")).toBe("60")
        t.advance(59_000)
        const stillLocked = await approve(t, id, OWNER_PASSWORD)
        expect(stillLocked.status).toBe(429)
        expect(stillLocked.headers.get("retry-after")).toBe("1")
        t.advance(1_000)
        for (let i = 0; i < 3; i++) expect((await approve(t, id, WRONG)).status).toBe(403)
        expect((await approve(t, id, OWNER_PASSWORD)).status).toBe(429)
        t.advance(60_000)
        expect((await approve(t, id, OWNER_PASSWORD)).status).toBe(302)
      })

      it("locks out after 10 wrong passwords for 15 minutes by default", async () => {
        const t = withPassword()
        const id = await newConsent(t)
        for (let i = 0; i < 10; i++) expect((await approve(t, id, WRONG)).status).toBe(403)
        const locked = await approve(t, id, OWNER_PASSWORD)
        expect(locked.status).toBe(429)
        expect(locked.headers.get("retry-after")).toBe("900")
      })

      it("does not run the hasher while locked out", async () => {
        const { counter, ownerPassword } = countingHasher()
        const t = setup({
          confirmOwner: undefined,
          ownerPassword: { ...ownerPassword, maxFailures: 2 },
        })
        const id = await newConsent(t)
        for (let i = 0; i < 2; i++) await approve(t, id, WRONG)
        expect(counter.verifies).toBe(2)
        for (let i = 0; i < 5; i++) expect((await approve(t, id, WRONG)).status).toBe(429)
        expect(counter.verifies).toBe(2)
      })

      it("runs the hasher at most maxFailures times for wrong passwords sent in parallel", async () => {
        const { counter, ownerPassword } = countingHasher()
        const t = setup({
          confirmOwner: undefined,
          ownerPassword: { ...ownerPassword, maxFailures: 3 },
        })
        const ids = await Promise.all(Array.from({ length: 8 }, () => newConsent(t)))
        const statuses = (await Promise.all(ids.map((id) => approve(t, id, WRONG))))
          .map((r) => r.status)
        expect(counter.verifies).toBe(3)
        expect(statuses.filter((s) => s === 403)).toHaveLength(3)
        expect(statuses.filter((s) => s === 429)).toHaveLength(5)
      })

      it("counts neither right nor empty passwords", async () => {
        const t = setup({
          confirmOwner: undefined,
          ownerPassword: { ...ownerPassword, maxFailures: 2 },
        })
        expect((await approve(t, await newConsent(t), OWNER_PASSWORD)).status).toBe(302)
        const id = await newConsent(t)
        expect((await t.postConsent({ consent_id: id, decision: "approve" })).status).toBe(400)
        expect((await approve(t, id, WRONG)).status).toBe(403)
        expect((await approve(t, id, WRONG)).status).toBe(403)
        expect((await approve(t, id, OWNER_PASSWORD)).status).toBe(429)
      })

      describe("per client address", () => {
        const fromAddress = (
          t: ReturnType<typeof setup>,
          id: string,
          password: string,
          ip: string,
        ) =>
          t.postConsent(
            { consent_id: id, decision: "approve", [OWNER_PASSWORD_FIELD]: password },
            { origin: ISSUER, "sec-fetch-site": "same-origin", "x-test-address": ip },
          )
        const perAddress = (
          cap: { maxFailures?: number; maxTotalFailures?: number; totalWindowMs?: number },
        ) =>
          setup({
            confirmOwner: undefined,
            ownerPassword: {
              ...ownerPassword,
              ...cap,
              clientAddress: (c) => c.req.header("x-test-address"),
            },
          })

        it("lets the owner approve from another address while one address is locked out", async () => {
          const t = perAddress({ maxFailures: 2 })
          const id = await newConsent(t)
          for (let i = 0; i < 2; i++) {
            expect((await fromAddress(t, id, WRONG, "198.51.100.7")).status).toBe(403)
          }
          expect((await fromAddress(t, id, OWNER_PASSWORD, "198.51.100.7")).status).toBe(429)
          expect((await fromAddress(t, id, OWNER_PASSWORD, "203.0.113.9")).status).toBe(302)
        })

        it("locks every address out once maxTotalFailures wrong passwords come from many", async () => {
          const t = perAddress({ maxFailures: 2, maxTotalFailures: 5 })
          const id = await newConsent(t)
          for (let i = 0; i < 5; i++) {
            expect((await fromAddress(t, id, WRONG, `198.51.100.${i}`)).status).toBe(403)
          }
          const locked = await fromAddress(t, id, OWNER_PASSWORD, "203.0.113.9")
          expect(locked.status).toBe(429)
          expect(locked.headers.get("retry-after")).toBe(String(24 * 60 * 60))
        })

        describe("with a one-time approval code", () => {
          /** A server whose server-wide ceiling is reached, a consent, and the hasher's count. */
          async function lockedOut() {
            const { counter, ownerPassword: counted } = countingHasher()
            const t = setup({
              confirmOwner: undefined,
              ownerPassword: {
                ...counted,
                maxFailures: 2,
                maxTotalFailures: 3,
                clientAddress: (c) => c.req.header("x-test-address"),
              },
            })
            const id = await newConsent(t)
            for (let i = 0; i < 3; i++) {
              expect((await fromAddress(t, id, WRONG, `198.51.100.${i}`)).status).toBe(403)
            }
            expect((await fromAddress(t, id, OWNER_PASSWORD, "203.0.113.9")).status).toBe(429)
            counter.verifies = 0
            return { t, id, counter }
          }

          it("approves while the server-wide limit is reached, without running the hasher", async () => {
            const { t, id, counter } = await lockedOut()
            const { code } = await createApprovalCode(t.store, { clock: t.clock })
            const approved = await fromAddress(t, id, code, "203.0.113.9")
            expect(approved.status).toBe(302)
            const location = new URL(approved.headers.get("location")!)
            expect((await t.redeem(location.searchParams.get("code")!)).status).toBe(200)
            expect(counter.verifies).toBe(0)
            const next = await newConsent(t)
            expect((await fromAddress(t, next, OWNER_PASSWORD, "203.0.113.9")).status).toBe(429)
          })

          it("never hands the store a typed value that is not shaped like a code", async () => {
            const t = withPassword()
            const taken: string[] = []
            const take = t.store.takeApprovalCode.bind(t.store)
            t.store.takeApprovalCode = (key) => {
              taken.push(key)
              return take(key)
            }
            const { code } = await createApprovalCode(t.store, { clock: t.clock })
            for (const typed of [OWNER_PASSWORD, WRONG, code.slice("approve_".length)]) {
              await approve(t, await newConsent(t), typed)
            }
            expect(taken).toEqual([])
            expect((await approve(t, await newConsent(t), code)).status).toBe(302)
            expect(taken).toEqual([await sha256Hex(code)])
          })

          it("counts a wrong code-shaped value as a wrong password, up to the lockout", async () => {
            const t = setup({
              confirmOwner: undefined,
              ownerPassword: { ...ownerPassword, maxFailures: 3, windowMs: 60_000 },
            })
            const fake = `approve_${`A`.repeat(43)}`
            for (let i = 0; i < 3; i++) {
              expect((await approve(t, await newConsent(t), fake)).status).toBe(403)
            }
            expect((await approve(t, await newConsent(t), OWNER_PASSWORD)).status).toBe(429)
          })

          it("works once: a second approval with the same code is refused", async () => {
            const { t, id } = await lockedOut()
            const { code } = await createApprovalCode(t.store, { clock: t.clock })
            expect((await fromAddress(t, id, code, "203.0.113.9")).status).toBe(302)
            const next = await newConsent(t)
            expect((await fromAddress(t, next, code, "203.0.113.9")).status).toBe(429)
          })

          it("stops working once its lifetime has passed", async () => {
            const { t, id } = await lockedOut()
            const { code, expiresAt } = await createApprovalCode(t.store, {
              clock: t.clock,
              ttlMs: 60_000,
            })
            expect(expiresAt).toBe(t.clock.now() + 60_000)
            t.advance(60_000)
            expect((await fromAddress(t, id, code, "203.0.113.9")).status).toBe(429)
          })

          it("is spent only by an approval, not by a denial", async () => {
            const { t, id } = await lockedOut()
            const { code } = await createApprovalCode(t.store, { clock: t.clock })
            const denied = await t.postConsent({
              consent_id: id,
              decision: "deny",
              [OWNER_PASSWORD_FIELD]: code,
            })
            expect(denied.status).toBe(302)
            const next = await newConsent(t)
            expect((await fromAddress(t, next, code, "203.0.113.9")).status).toBe(302)
          })
        })

        it("does not count an address's refused attempts toward the server-wide ceiling", async () => {
          const t = perAddress({ maxFailures: 1, maxTotalFailures: 2 })
          const id = await newConsent(t)
          expect((await fromAddress(t, id, WRONG, "198.51.100.7")).status).toBe(403)
          for (let i = 0; i < 3; i++) {
            expect((await fromAddress(t, id, WRONG, "198.51.100.7")).status).toBe(429)
          }
          expect((await fromAddress(t, id, OWNER_PASSWORD, "203.0.113.9")).status).toBe(302)
        })

        it("does not count against an address an attempt the server-wide ceiling refused", async () => {
          const t = perAddress({ maxFailures: 1, maxTotalFailures: 2, totalWindowMs: 60_000 })
          const id = await newConsent(t)
          for (const ip of ["198.51.100.1", "198.51.100.2"]) {
            expect((await fromAddress(t, id, WRONG, ip)).status).toBe(403)
          }
          expect((await fromAddress(t, id, WRONG, "203.0.113.9")).status).toBe(429)
          t.advance(60_000)
          expect((await fromAddress(t, id, OWNER_PASSWORD, "203.0.113.9")).status).toBe(302)
        })

        it("does not count right passwords toward the server-wide ceiling", async () => {
          const t = perAddress({ maxFailures: 1, maxTotalFailures: 2 })
          for (let i = 0; i < 3; i++) {
            const id = await newConsent(t)
            expect((await fromAddress(t, id, OWNER_PASSWORD, `203.0.113.${i}`)).status).toBe(302)
          }
        })

        /**
         * A server whose store throws `fail.error` from `fail.method` for the server-wide count
         * while `fail.error` is set, and otherwise behaves as `MemoryOAuthStore`.
         */
        const failingStore = (fail: {
          method: "takeAttempt" | "releaseAttempt"
          error?: Error
        }) => {
          const shared = perAddress({ maxFailures: 1 })
          const store = new Proxy(shared.store, {
            get(target, name) {
              if (name === fail.method) {
                return (key: string, ...rest: number[]) =>
                  fail.error !== undefined && key === "total"
                    ? Promise.reject(fail.error)
                    : (target[fail.method] as (key: string, ...rest: number[]) => Promise<unknown>)
                      .call(target, key, ...rest)
              }
              const value = Reflect.get(target, name, target)
              return typeof value === "function" ? value.bind(target) : value
            },
          })
          return setup({
            confirmOwner: undefined,
            store,
            ownerPassword: {
              ...ownerPassword,
              maxFailures: 1,
              clientAddress: (c) => c.req.header("x-test-address"),
            },
          })
        }

        it("answers 429, keeps the consent and uncounts the address when the store gives up", async () => {
          const fail: { method: "takeAttempt"; error?: Error } = {
            method: "takeAttempt",
            error: new OAuthStoreContentionError("gave up after conflicting writes"),
          }
          const t = failingStore(fail)
          const id = await newConsent(t)
          const refused = await fromAddress(t, id, OWNER_PASSWORD, "203.0.113.9")
          expect(refused.status).toBe(429)
          expect(refused.headers.get("retry-after")).toBe("1")
          fail.error = undefined
          expect((await fromAddress(t, id, OWNER_PASSWORD, "203.0.113.9")).status).toBe(302)
        })

        it("approves when the store gives up releasing the server-wide count", async () => {
          const t = failingStore({
            method: "releaseAttempt",
            error: new OAuthStoreContentionError("gave up after conflicting writes"),
          })
          const id = await newConsent(t)
          expect((await fromAddress(t, id, OWNER_PASSWORD, "203.0.113.9")).status).toBe(302)
        })

        it("answers 500 and logs the error when the store fails for any reason other than giving up", async () => {
          // Hono's default error handler logs the error; the stub keeps that expected stack
          // trace out of a passing run and proves the error is still reported.
          const logged: unknown[] = []
          const consoleError = console.error
          console.error = (first: unknown) => logged.push(first)
          try {
            for (const method of ["takeAttempt", "releaseAttempt"] as const) {
              const t = failingStore({ method, error: new Error("disk I/O error") })
              const id = await newConsent(t)
              expect((await fromAddress(t, id, OWNER_PASSWORD, "203.0.113.9")).status).toBe(500)
            }
          } finally {
            console.error = consoleError
          }
          expect(logged.map(String)).toEqual([
            "Error: disk I/O error",
            "Error: disk I/O error",
          ])
        })

        describe("on Deno KV", () => {
          const START = 1_000_000
          const onKv = async (cap: { maxFailures?: number; maxTotalFailures?: number }) => {
            const kv = await Deno.openKv(":memory:")
            const t = setup({
              confirmOwner: undefined,
              store: new KvOAuthStore(kv, { clock: { now: () => START } }),
              ownerPassword: {
                ...ownerPassword,
                ...cap,
                clientAddress: (c) => c.req.header("x-test-address"),
              },
            })
            return { kv, t }
          }

          it("never answers 500 to a parallel burst of wrong passwords, and the owner still gets in", async () => {
            const { kv, t } = await onKv({ maxTotalFailures: 1_000 })
            try {
              const ids = await Promise.all(Array.from({ length: 100 }, () => newConsent(t)))
              const ownerId = await newConsent(t)
              const [owner, ...attackers] = await Promise.all([
                fromAddress(t, ownerId, OWNER_PASSWORD, "203.0.113.9"),
                ...ids.map((id, i) => fromAddress(t, id, WRONG, `198.51.${i >> 8}.${i & 255}`)),
              ])
              const statuses = attackers.map((r) => r.status)
              expect(statuses.filter((s) => s !== 403 && s !== 429)).toEqual([])
              expect(statuses.filter((s) => s === 429).length).toBeGreaterThan(0)
              if (owner.status === 429) {
                const retry = await fromAddress(t, ownerId, OWNER_PASSWORD, "203.0.113.9")
                expect(retry.status).toBe(302)
              } else {
                expect(owner.status).toBe(302)
              }
            } finally {
              kv.close()
            }
          })

          it("lets the owner in again once the documented server-wide count key is deleted", async () => {
            const { kv, t } = await onKv({ maxFailures: 2, maxTotalFailures: 3 })
            try {
              const id = await newConsent(t)
              for (let i = 0; i < 3; i++) {
                expect((await fromAddress(t, id, WRONG, `198.51.100.${i}`)).status).toBe(403)
              }
              expect((await fromAddress(t, id, OWNER_PASSWORD, "203.0.113.9")).status).toBe(429)
              await kv.delete(["mcp-oauth", "attempts", "total"])
              expect((await fromAddress(t, id, OWNER_PASSWORD, "203.0.113.9")).status).toBe(302)
            } finally {
              kv.close()
            }
          })
        })
      })

      it("keeps counting wrong passwords across a restart that keeps the store", async () => {
        const first = setup({ confirmOwner: undefined, ownerPassword })
        const id = await newConsent(first)
        for (let i = 0; i < 10; i++) expect((await approve(first, id, WRONG)).status).toBe(403)
        const restarted = setup({ confirmOwner: undefined, ownerPassword, store: first.store })
        const locked = await approve(restarted, await newConsent(restarted), OWNER_PASSWORD)
        expect(locked.status).toBe(429)
      })

      it("still denies, and keeps issued tokens working, while locked out", async () => {
        const t = setup({
          confirmOwner: undefined,
          ownerPassword: { ...ownerPassword, maxFailures: 1 },
        })
        const response = await approve(t, await newConsent(t), OWNER_PASSWORD)
        const code = new URL(response.headers.get("location")!).searchParams.get("code")!
        const id = await newConsent(t)
        expect((await approve(t, id, WRONG)).status).toBe(403)
        expect((await approve(t, id, OWNER_PASSWORD)).status).toBe(429)
        const denied = await t.postConsent({ consent_id: id, decision: "deny" })
        expect(denied.status).toBe(302)
        expect(new URL(denied.headers.get("location")!).searchParams.get("error"))
          .toBe("access_denied")
        expect((await t.redeem(code)).status).toBe(200)
      })
    })
  })

  describe("refuses the code exchange", () => {
    it("for a replayed code, and revokes the tokens the first exchange issued", async () => {
      const t = setup()
      const code = (await t.approve()).searchParams.get("code")!
      const first = await (await t.redeem(code)).json()
      const replay = await t.redeem(code)
      expect(replay.status).toBe(400)
      expect((await replay.json()).error).toBe("invalid_grant")
      expect((await t.callMcp(first.access_token)).status).toBe(401)
      const refresh = await t.token({
        grant_type: "refresh_token",
        refresh_token: first.refresh_token,
        client_id: CLAUDE,
      })
      expect((await refresh.json()).error).toBe("invalid_grant")
    })

    it("for a code redeemed twice at once, leaving no working token", async () => {
      const t = setup()
      const code = (await t.approve()).searchParams.get("code")!
      const responses = await Promise.all([t.redeem(code), t.redeem(code)])
      await expectNoWorkingToken(t, responses)
    })

    it("when the store refuses the tokens because the grant was revoked", async () => {
      const store = new MemoryOAuthStore({ clock: { now: () => 1_000_000 } })
      store.saveRefreshToken = () => Promise.resolve(false)
      const t = setup({ store })
      const code = (await t.approve()).searchParams.get("code")!
      const response = await t.redeem(code)
      expect(response.status).toBe(400)
      expect((await response.json()).error).toBe("invalid_grant")
    })

    it("for an expired code", async () => {
      const t = setup()
      const code = (await t.approve()).searchParams.get("code")!
      t.advance(60_000)
      const response = await t.redeem(code)
      expect((await response.json()).error).toBe("invalid_grant")
    })

    it("for a wrong code_verifier", async () => {
      const t = setup()
      const code = (await t.approve()).searchParams.get("code")!
      const response = await t.redeem(code, { code_verifier: randomBase64Url(32) })
      expect((await response.json()).error).toBe("invalid_grant")
    })

    it("without a code_verifier", async () => {
      const t = setup()
      const code = (await t.approve()).searchParams.get("code")!
      const response = await t.token({
        grant_type: "authorization_code",
        code,
        client_id: CLAUDE,
        redirect_uri: CLAUDE_REDIRECT_URI,
      })
      expect((await response.json()).error).toBe("invalid_request")
    })

    it("for another redirect URI", async () => {
      const t = setup()
      const code = (await t.approve()).searchParams.get("code")!
      const response = await t.redeem(code, { redirect_uri: "https://evil.example/cb" })
      expect((await response.json()).error).toBe("invalid_grant")
    })

    it("for another client", async () => {
      const t = setup()
      const code = (await t.approve()).searchParams.get("code")!
      const response = await t.redeem(code, { client_id: CLAUDE_CODE })
      expect((await response.json()).error).toBe("invalid_grant")
    })

    it("for another public client without spending the code", async () => {
      const t = setup()
      const code = (await t.approve()).searchParams.get("code")!
      const wrong = await t.redeem(code, { client_id: CLAUDE_CODE })
      expect(wrong.status).toBe(400)
      expect((await wrong.json()).error).toBe("invalid_grant")
      const right = await t.redeem(code)
      expect(right.status).toBe(200)
      const tokens = await right.json()
      expect((await t.callMcp(tokens.access_token)).status).toBe(200)
    })

    it("for another public client on a used code without revoking the grant", async () => {
      const t = setup()
      const code = (await t.approve()).searchParams.get("code")!
      const first = await (await t.redeem(code)).json()
      const wrong = await t.redeem(code, { client_id: CLAUDE_CODE })
      expect(wrong.status).toBe(400)
      expect((await wrong.json()).error).toBe("invalid_grant")
      expect((await t.callMcp(first.access_token)).status).toBe(200)
    })

    it("for another client on a store without findCode", async () => {
      const base = new MemoryOAuthStore({ clock: { now: () => 1_000_000 } })
      const store: OAuthStore = {
        savePending: (key, record) => base.savePending(key, record),
        takePending: (key) => base.takePending(key),
        saveCode: (key, record) => base.saveCode(key, record),
        consumeCode: (key) => base.consumeCode(key),
        saveAccessToken: (key, record) => base.saveAccessToken(key, record),
        findAccessToken: (key) => base.findAccessToken(key),
        deleteAccessToken: (key) => base.deleteAccessToken(key),
        saveRefreshToken: (key, record) => base.saveRefreshToken(key, record),
        findRefreshToken: (key) => base.findRefreshToken(key),
        consumeRefreshToken: (key) => base.consumeRefreshToken(key),
        revokeGrant: (grantId, until) => base.revokeGrant(grantId, until),
        saveGrant: (record) => base.saveGrant(record),
        listGrants: () => base.listGrants(),
        takeAttempt: (key, at, limit, windowMs) => base.takeAttempt(key, at, limit, windowMs),
        releaseAttempt: (key, at) => base.releaseAttempt(key, at),
        saveApprovalCode: (key, record) => base.saveApprovalCode(key, record),
        takeApprovalCode: (key) => base.takeApprovalCode(key),
      }
      const t = setup({ store })
      const code = (await t.approve()).searchParams.get("code")!
      const wrong = await t.redeem(code, { client_id: CLAUDE_CODE })
      expect(wrong.status).toBe(400)
      expect((await wrong.json()).error).toBe("invalid_grant")
    })

    it("for another resource", async () => {
      const t = setup()
      const code = (await t.approve()).searchParams.get("code")!
      const response = await t.redeem(code, { resource: OTHER_RESOURCE })
      expect((await response.json()).error).toBe("invalid_target")
    })

    it("with HTTP client authentication", async () => {
      const t = setup()
      const code = (await t.approve()).searchParams.get("code")!
      const response = await t.token(
        {
          grant_type: "authorization_code",
          code,
          code_verifier: t.verifier,
          client_id: CLAUDE,
          redirect_uri: CLAUDE_REDIRECT_URI,
        },
        { authorization: "Basic eDp5" },
      )
      expect(response.status).toBe(401)
      expect(response.headers.get("www-authenticate")).toBe(`Basic realm="token"`)
      expect((await response.json()).error).toBe("invalid_client")
    })

    it("naming the scheme the client tried, but never echoing other text", async () => {
      const t = setup()
      const body = { grant_type: "authorization_code", code: "x", client_id: CLAUDE }
      const digest = await t.token(body, { authorization: `Digest username="a"` })
      expect(digest.headers.get("www-authenticate")).toBe(`Digest realm="token"`)
      const odd = await t.token(body, { authorization: `x"y, z` })
      expect(odd.headers.get("www-authenticate")).toBe(`Basic realm="token"`)
    })

    it("for a JSON body", async () => {
      const t = setup()
      const response = await t.app.request(`${ISSUER}/token`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ grant_type: "authorization_code" }),
      })
      expect(await response.json()).toEqual({
        error: "invalid_request",
        error_description: "body must be application/x-www-form-urlencoded",
      })
    })

    it("for an unsupported grant type", async () => {
      const t = setup()
      const response = await t.token({ grant_type: "client_credentials", client_id: CLAUDE })
      expect((await response.json()).error).toBe("unsupported_grant_type")
    })
  })

  describe("revokes a token (RFC 7009)", () => {
    async function signedIn(t: ReturnType<typeof setup>) {
      const code = (await t.approve()).searchParams.get("code")!
      return await (await t.redeem(code)).json()
    }

    function revoke(
      t: ReturnType<typeof setup>,
      body: Record<string, string>,
      headers: Record<string, string> = {},
    ) {
      return t.app.request(`${ISSUER}/revoke`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", ...headers },
        body: new URLSearchParams(body).toString(),
      })
    }

    const refreshWith = (t: ReturnType<typeof setup>, refreshToken: string) =>
      t.token({ grant_type: "refresh_token", refresh_token: refreshToken, client_id: CLAUDE })

    it("with a refresh token: the next refresh fails with invalid_grant and the access token stops", async () => {
      const t = setup()
      const tokens = await signedIn(t)
      const response = await revoke(t, { token: tokens.refresh_token, client_id: CLAUDE })
      expect(response.status).toBe(200)
      expect(response.headers.get("cache-control")).toBe("no-store")
      const refreshed = await refreshWith(t, tokens.refresh_token)
      expect(refreshed.status).toBe(400)
      expect((await refreshed.json()).error).toBe("invalid_grant")
      expect((await t.callMcp(tokens.access_token)).status).toBe(401)
      expect(await t.store.listGrants()).toEqual([])
    })

    async function revokesGrantByAccessToken(t: ReturnType<typeof setup>, store: OAuthStore) {
      const tokens = await signedIn(t)
      expect((await revoke(t, { token: tokens.access_token })).status).toBe(200)
      expect((await t.callMcp(tokens.access_token)).status).toBe(401)
      const refreshed = await refreshWith(t, tokens.refresh_token)
      expect(refreshed.status).toBe(400)
      expect((await refreshed.json()).error).toBe("invalid_grant")
      expect(await store.listGrants()).toEqual([])
    }

    it("with an access token: the whole grant ends and its refresh token fails", async () => {
      const t = setup()
      await revokesGrantByAccessToken(t, t.store)
    })

    it("with an access token on Deno KV: the whole grant ends", async () => {
      const kv = await Deno.openKv(":memory:")
      try {
        // The setup's clock starts at 1_000_000 and stays there in this test.
        const store = new KvOAuthStore(kv, { clock: { now: () => 1_000_000 } })
        await revokesGrantByAccessToken(setup({ store }), store)
      } finally {
        kv.close()
      }
    })

    it("revokes a refresh token sent with an access_token hint, since the hint is only a hint", async () => {
      const t = setup()
      const tokens = await signedIn(t)
      const response = await revoke(t, {
        token: tokens.refresh_token,
        token_type_hint: "access_token",
      })
      expect(response.status).toBe(200)
      expect((await (await refreshWith(t, tokens.refresh_token)).json()).error).toBe(
        "invalid_grant",
      )
    })

    it("with a rotated-out refresh token: the whole grant ends, newer tokens included", async () => {
      const t = setup()
      const first = await signedIn(t)
      const second = await (await refreshWith(t, first.refresh_token)).json()
      expect((await revoke(t, { token: first.refresh_token })).status).toBe(200)
      expect((await t.callMcp(second.access_token)).status).toBe(401)
      expect((await (await refreshWith(t, second.refresh_token)).json()).error).toBe(
        "invalid_grant",
      )
    })

    it("answers an unknown or already revoked token exactly as a live one", async () => {
      const t = setup()
      const tokens = await signedIn(t)
      const answers = []
      for (const token of [tokens.refresh_token, tokens.refresh_token, randomBase64Url(32)]) {
        const response = await revoke(t, { token })
        answers.push([response.status, await response.text()])
      }
      expect(answers).toEqual([[200, ""], [200, ""], [200, ""]])
    })

    it("refuses client authentication, a missing token and a JSON body without revoking", async () => {
      const t = setup()
      const tokens = await signedIn(t)
      const authenticated = await revoke(t, { token: tokens.refresh_token }, {
        authorization: "Basic Y2xpZW50OnNlY3JldA==",
      })
      expect(authenticated.status).toBe(401)
      expect((await authenticated.json()).error).toBe("invalid_client")
      const missing = await revoke(t, { token_type_hint: "refresh_token" })
      expect(missing.status).toBe(400)
      expect((await missing.json()).error).toBe("invalid_request")
      const json = await t.app.request(`${ISSUER}/revoke`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ token: tokens.refresh_token }),
      })
      expect(json.status).toBe(400)
      expect((await json.json()).error).toBe("invalid_request")
      expect((await refreshWith(t, tokens.refresh_token)).status).toBe(200)
    })
  })

  describe("refuses the refresh", () => {
    async function signedIn(t: ReturnType<typeof setup>) {
      const code = (await t.approve()).searchParams.get("code")!
      return await (await t.redeem(code)).json()
    }

    it("for a reused refresh token, and revokes the grant", async () => {
      const t = setup()
      const first = await signedIn(t)
      const body = {
        grant_type: "refresh_token",
        refresh_token: first.refresh_token,
        client_id: CLAUDE,
      }
      const second = await (await t.token(body)).json()
      const reuse = await t.token(body)
      expect(reuse.status).toBe(400)
      expect((await reuse.json()).error).toBe("invalid_grant")
      expect((await t.callMcp(second.access_token)).status).toBe(401)
      const next = await t.token({ ...body, refresh_token: second.refresh_token })
      expect((await next.json()).error).toBe("invalid_grant")
    })

    it("for a refresh token redeemed twice at once, leaving no working token", async () => {
      const t = setup()
      const first = await signedIn(t)
      const body = {
        grant_type: "refresh_token",
        refresh_token: first.refresh_token,
        client_id: CLAUDE,
      }
      const responses = await Promise.all([t.token(body), t.token(body)])
      await expectNoWorkingToken(t, responses)
    })

    it("for an expired refresh token", async () => {
      const t = setup()
      const first = await signedIn(t)
      t.advance(30 * 24 * 60 * 60_000)
      const response = await t.token({
        grant_type: "refresh_token",
        refresh_token: first.refresh_token,
        client_id: CLAUDE,
      })
      expect((await response.json()).error).toBe("invalid_grant")
    })

    it("for another resource, without spending the token", async () => {
      const t = setup()
      const first = await signedIn(t)
      const body = {
        grant_type: "refresh_token",
        refresh_token: first.refresh_token,
        client_id: CLAUDE,
      }
      const response = await t.token({ ...body, resource: OTHER_RESOURCE })
      expect((await response.json()).error).toBe("invalid_target")
      expect((await t.token({ ...body, resource: RESOURCE })).status).toBe(200)
    })

    it("for another client, and spends the token as a theft signal", async () => {
      const t = setup()
      const first = await signedIn(t)
      const response = await t.token({
        grant_type: "refresh_token",
        refresh_token: first.refresh_token,
        client_id: CLAUDE_CODE,
      })
      expect((await response.json()).error).toBe("invalid_grant")
      const retry = await t.token({
        grant_type: "refresh_token",
        refresh_token: first.refresh_token,
        client_id: CLAUDE,
      })
      expect((await retry.json()).error).toBe("invalid_grant")
    })

    it("for a scope wider than the grant, without spending the token", async () => {
      const t = setup({ scopes: ["tasks", "admin"] })
      const first = await signedIn(t)
      const body = {
        grant_type: "refresh_token",
        refresh_token: first.refresh_token,
        client_id: CLAUDE,
      }
      const response = await t.token({ ...body, scope: "tasks admin" })
      expect((await response.json()).error).toBe("invalid_scope")
      expect((await t.token({ ...body, scope: "tasks" })).status).toBe(200)
    })
  })

  describe("ends every grant", () => {
    const DAY = 24 * 60 * 60_000
    async function signedIn(t: ReturnType<typeof setup>) {
      const code = (await t.approve()).searchParams.get("code")!
      return await (await t.redeem(code)).json()
    }
    const refreshWith = (t: ReturnType<typeof setup>, refreshToken: string) =>
      t.token({ grant_type: "refresh_token", refresh_token: refreshToken, client_id: CLAUDE })

    it("at grantTtlMs after approval, however often the client refreshes", async () => {
      const t = setup({ grantTtlMs: 3 * DAY, refreshTokenTtlMs: 2 * DAY })
      let tokens = await signedIn(t)
      for (let day = 1; day < 3; day++) {
        t.advance(DAY)
        const response = await refreshWith(t, tokens.refresh_token)
        expect(response.status).toBe(200)
        tokens = await response.json()
      }
      t.advance(DAY - 1)
      const last = await refreshWith(t, tokens.refresh_token)
      expect(last.status).toBe(200)
      const lastTokens = await last.json()
      expect(lastTokens.expires_in).toBe(0)
      t.advance(1)
      expect((await t.callMcp(lastTokens.access_token)).status).toBe(401)
      const after = await refreshWith(t, lastTokens.refresh_token)
      expect((await after.json()).error).toBe("invalid_grant")
    })

    it("cuts the access token short when the grant ends first", async () => {
      const t = setup({ grantTtlMs: 10 * 60_000 })
      const tokens = await signedIn(t)
      expect(tokens.expires_in).toBe(10 * 60)
      t.advance(10 * 60_000)
      expect((await t.callMcp(tokens.access_token)).status).toBe(401)
    })

    it("after 90 days by default", async () => {
      const t = setup({ refreshTokenTtlMs: 100 * DAY })
      const tokens = await signedIn(t)
      t.advance(90 * DAY - 1)
      const before = await refreshWith(t, tokens.refresh_token)
      expect(before.status).toBe(200)
      t.advance(1)
      const after = await refreshWith(t, (await before.json()).refresh_token)
      expect((await after.json()).error).toBe("invalid_grant")
    })

    it("and gives a grant issued before grants had an end one at its first refresh", async () => {
      const t = setup({ grantTtlMs: 3 * DAY })
      const legacy = randomBase64Url(32)
      await t.store.saveRefreshToken(await sha256Hex(legacy), {
        grantId: "legacy",
        clientId: CLAUDE,
        resource: RESOURCE,
        scope: "tasks",
        expiresAt: 1_000_000 + 30 * DAY,
      })
      const rotated = await refreshWith(t, legacy)
      expect(rotated.status).toBe(200)
      expect(await t.store.listGrants()).toEqual([{
        grantId: "legacy",
        clientId: CLAUDE,
        resource: RESOURCE,
        scope: "tasks",
        createdAt: 1_000_000,
        expiresAt: 1_000_000 + 3 * DAY,
      }])
      t.advance(3 * DAY)
      const after = await refreshWith(t, (await rotated.json()).refresh_token)
      expect((await after.json()).error).toBe("invalid_grant")
    })
  })

  describe("lists grants", () => {
    it("one per approved client, and revoking one signs out that client only", async () => {
      const t = setup()
      const first = await (await t.redeem((await t.approve()).searchParams.get("code")!)).json()
      t.advance(1_000)
      const second = await (await t.redeem((await t.approve()).searchParams.get("code")!)).json()
      const grants = await t.store.listGrants()
      expect(grants.map((g) => [g.clientId, g.resource, g.scope, g.createdAt])).toEqual([
        [CLAUDE, RESOURCE, "tasks", 1_000_000],
        [CLAUDE, RESOURCE, "tasks", 1_001_000],
      ])
      expect(grants[0].expiresAt).toBe(1_000_000 + 90 * 24 * 60 * 60_000)
      await t.store.revokeGrant(grants[0].grantId, grants[0].expiresAt)
      expect((await t.callMcp(first.access_token)).status).toBe(401)
      const refreshed = await t.token({
        grant_type: "refresh_token",
        refresh_token: first.refresh_token,
        client_id: CLAUDE,
      })
      expect((await refreshed.json()).error).toBe("invalid_grant")
      expect((await t.callMcp(second.access_token)).status).toBe(200)
      expect((await t.store.listGrants()).map((g) => g.grantId)).toEqual([grants[1].grantId])
    })

    it("keeps the grant's start and scope when the client refreshes with a narrower scope", async () => {
      const t = setup()
      const tokens = await (await t.redeem((await t.approve()).searchParams.get("code")!)).json()
      t.advance(1_000)
      const response = await t.token({
        grant_type: "refresh_token",
        refresh_token: tokens.refresh_token,
        client_id: CLAUDE,
        scope: "",
      })
      expect(response.status).toBe(200)
      const [grant] = await t.store.listGrants()
      expect([grant.createdAt, grant.scope]).toEqual([1_000_000, "tasks"])
    })
  })

  describe("binds tokens to their resource", () => {
    it("so a token for one MCP server is refused by another", async () => {
      const t = setup()
      const code = (await t.approve()).searchParams.get("code")!
      const tokens = await (await t.redeem(code)).json()
      expect((await t.callMcp(tokens.access_token)).status).toBe(200)
      const refused = await t.callMcp(tokens.access_token, t.other, OTHER_RESOURCE)
      expect(refused.status).toBe(401)
      expect(refused.headers.get("www-authenticate")).toContain('error="invalid_token"')
    })

    it("and expires the access token", async () => {
      const t = setup()
      const code = (await t.approve()).searchParams.get("code")!
      const tokens = await (await t.redeem(code)).json()
      t.advance(15 * 60_000)
      expect((await t.callMcp(tokens.access_token)).status).toBe(401)
    })
  })

  describe("binds an app subject to the grant", () => {
    /** A server whose `approveSubject` answers `answer` and records every call. */
    function withSubject(
      answer: () => string | Response,
      overrides: Partial<AuthorizationServerOptions> = {},
    ) {
      const calls: { consent: ConsentDetails; form: URLSearchParams }[] = []
      const t = setup({
        approveSubject: (_c, consent, form) => {
          calls.push({ consent, form })
          return answer()
        },
        ...overrides,
      })
      const codes: CodeRecord[] = []
      const saveCode = t.store.saveCode.bind(t.store)
      t.store.saveCode = (key, record) => {
        codes.push(record)
        return saveCode(key, record)
      }
      return { ...t, calls, codes }
    }

    async function signIn(t: ReturnType<typeof setup>) {
      const code = (await t.approve()).searchParams.get("code")!
      return await (await t.redeem(code)).json()
    }

    function refresh(t: ReturnType<typeof setup>, refreshToken: string) {
      return t.token({
        grant_type: "refresh_token",
        refresh_token: refreshToken,
        client_id: CLAUDE,
      })
    }

    it("without approveSubject, issues tokens with no subject and names the grant", async () => {
      const t = setup()
      const tokens = await signIn(t)
      const [grant] = await t.store.listGrants()
      expect(grant).not.toHaveProperty("subject")
      const verified = await t.server.verifier.verify(tokens.access_token)
      expect(verified?.grantId).toBe(grant.grantId)
      expect(verified).not.toHaveProperty("subject")
    })

    it("puts the subject on the code, both tokens, the grant and the verified token", async () => {
      const t = withSubject(() => "s1")
      const tokens = await signIn(t)
      expect(t.codes.map((record) => record.subject)).toEqual(["s1"])
      const [grant] = await t.store.listGrants()
      expect(grant.subject).toBe("s1")
      const access = await t.store.findAccessToken(await sha256Hex(tokens.access_token))
      expect(access?.subject).toBe("s1")
      const stored = await t.store.findRefreshToken(await sha256Hex(tokens.refresh_token))
      expect(stored?.subject).toBe("s1")
      const verified = await t.server.verifier.verify(tokens.access_token)
      expect(verified).toMatchObject({ subject: "s1", grantId: grant.grantId })
    })

    it("keeps the subject and the grant id through two refresh rotations", async () => {
      const t = withSubject(() => "s1")
      const first = await signIn(t)
      const grantId = (await t.server.verifier.verify(first.access_token))?.grantId
      const second = await (await refresh(t, first.refresh_token)).json()
      const third = await (await refresh(t, second.refresh_token)).json()
      const verified = await t.server.verifier.verify(third.access_token)
      expect(verified).toMatchObject({ subject: "s1", grantId })
      const stored = await t.store.findRefreshToken(await sha256Hex(third.refresh_token))
      expect(stored?.subject).toBe("s1")
    })

    it("sends approveSubject's Response as it is, issues no code, keeps the consent", async () => {
      const answers = [new Response("Pick a group.", { status: 422 }), "s1"]
      const t = withSubject(() => answers.shift()!)
      const id = await t.consentId(await t.getAuthorize(await t.authorizeParams()))
      const refused = await t.postConsent({ consent_id: id, decision: "approve" })
      expect(refused.status).toBe(422)
      expect(await refused.text()).toBe("Pick a group.")
      expect(t.codes).toEqual([])
      expect(await t.store.listGrants()).toEqual([])
      const retried = await t.postConsent({ consent_id: id, decision: "approve" })
      expect(retried.status).toBe(302)
      expect(new URL(retried.headers.get("location")!).searchParams.has("code")).toBe(true)
    })

    it("issues no code and spends the consent when approveSubject throws", async () => {
      const t = withSubject(() => {
        throw new Error("the grant row could not be written")
      })
      const id = await t.consentId(await t.getAuthorize(await t.authorizeParams()))
      let failed!: Response
      const logged = await loggedErrors(async () => {
        failed = await t.postConsent({ consent_id: id, decision: "approve" })
      })
      expect(logged.map(([error]) => (error as Error).message)).toEqual([
        "the grant row could not be written",
      ])
      expect(failed.status).toBe(500)
      expect(failed.headers.has("location")).toBe(false)
      expect(t.codes).toEqual([])
      expect(await t.store.listGrants()).toEqual([])
      expect((await t.postConsent({ consent_id: id, decision: "approve" })).status).toBe(400)
    })

    it("issues no code when approveSubject returns an empty subject", async () => {
      const t = withSubject(() => "")
      const id = await t.consentId(await t.getAuthorize(await t.authorizeParams()))
      let failed!: Response
      const logged = await loggedErrors(async () => {
        failed = await t.postConsent({ consent_id: id, decision: "approve" })
      })
      expect(logged.map(([error]) => (error as Error).message)).toEqual([
        "approveSubject must return a non-empty string or a Response",
      ])
      expect(failed.status).toBe(500)
      expect(t.codes).toEqual([])
    })

    it("does not call approveSubject on a denial", async () => {
      const t = withSubject(() => "s1")
      const id = await t.consentId(await t.getAuthorize(await t.authorizeParams()))
      const denied = await t.postConsent({ consent_id: id, decision: "deny" })
      expect(denied.status).toBe(302)
      const callback = new URL(denied.headers.get("location")!)
      expect(callback.searchParams.get("error")).toBe("access_denied")
      expect(t.calls).toEqual([])
    })

    it("does not call approveSubject when an earlier check of the approval fails", async () => {
      const t = withSubject(() => "s1", { ownerPassword })
      const id = await t.consentId(await t.getAuthorize(await t.authorizeParams()))
      const approval = { consent_id: id, decision: "approve", [OWNER_PASSWORD_FIELD]: "wrong" }
      const crossSite = { origin: "https://evil.example", "sec-fetch-site": "cross-site" }
      expect((await t.postConsent(approval, crossSite)).status).toBe(403)
      expect((await t.postConsent({ ...approval, consent_id: "unknown" })).status).toBe(400)
      expect((await t.postConsent(approval)).status).toBe(403)
      expect(t.calls).toEqual([])
      const right = { ...approval, [OWNER_PASSWORD_FIELD]: OWNER_PASSWORD }
      expect((await t.postConsent(right)).status).toBe(302)
      expect((await t.postConsent(right)).status).toBe(400)
      expect(t.calls).toHaveLength(1)
    })

    it("refuses a form over 4 KiB or repeating a field before approveSubject", async () => {
      const t = withSubject(() => "s1")
      const id = await t.consentId(await t.getAuthorize(await t.authorizeParams()))
      const approval = { consent_id: id, decision: "approve" }
      const large = await t.postConsent({ ...approval, group: "g".repeat(4 * 1024) })
      expect(large.status).toBe(400)
      const repeated = await t.app.request(`${ISSUER}/authorize`, {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          "remote-user": "owner",
          origin: ISSUER,
          "sec-fetch-site": "same-origin",
        },
        body: `consent_id=${id}&decision=approve&group=g1&group=g2`,
      })
      expect(repeated.status).toBe(400)
      expect(t.calls).toEqual([])
      expect((await t.postConsent(approval)).status).toBe(302)
    })

    it("hands approveSubject the consent and the app's form fields, not the password", async () => {
      const t = withSubject(() => "s1", { ownerPassword })
      const id = await t.consentId(await t.getAuthorize(await t.authorizeParams()))
      const approved = await t.postConsent({
        consent_id: id,
        decision: "approve",
        group: "g7",
        access: "read",
        [OWNER_PASSWORD_FIELD]: OWNER_PASSWORD,
      })
      expect(approved.status).toBe(302)
      const [{ consent, form }] = t.calls
      expect(consent).toMatchObject({ consentId: id, clientId: CLAUDE, resource: RESOURCE })
      expect(form.get("group")).toBe("g7")
      expect(form.get("access")).toBe("read")
      expect(form.has(OWNER_PASSWORD_FIELD)).toBe(false)
    })

    it("keeps an approval code across approveSubject Responses, then spends it once", async () => {
      const answers: (string | Response)[] = [
        new Response("Pick a group.", { status: 422 }),
        new Response("Pick an allowed group.", { status: 422 }),
        "s1",
      ]
      const t = withSubject(() => answers.shift()!, {
        ownerPassword: { ...ownerPassword, maxFailures: 1, windowMs: 60_000 },
      })
      const { code } = await createApprovalCode(t.store, { clock: t.clock, ttlMs: 60_000 })
      const id = await t.consentId(await t.getAuthorize(await t.authorizeParams()))
      const approval = { consent_id: id, decision: "approve", [OWNER_PASSWORD_FIELD]: code }
      const first = await t.postConsent(approval)
      expect(first.status).toBe(422)
      expect(await first.text()).toBe("Pick a group.")
      const second = await t.postConsent(approval)
      expect(second.status).toBe(422)
      expect(await second.text()).toBe("Pick an allowed group.")
      expect(t.codes).toEqual([])
      const approved = await t.postConsent(approval)
      expect(approved.status).toBe(302)
      expect(new URL(approved.headers.get("location")!).searchParams.has("code")).toBe(true)
      expect(t.codes.map((record) => record.subject)).toEqual(["s1"])
      const next = await t.consentId(await t.getAuthorize(await t.authorizeParams()))
      const reused = await t.postConsent({
        consent_id: next,
        decision: "approve",
        [OWNER_PASSWORD_FIELD]: code,
      })
      expect(reused.status).toBe(403)
    })

    it("keeps the original expiry of an approval code restored after a Response", async () => {
      const answers: (string | Response)[] = [
        new Response("Pick a group.", { status: 422 }),
        new Response("Still wrong.", { status: 422 }),
        "s1",
      ]
      const t = withSubject(() => answers.shift()!, { ownerPassword })
      const { code } = await createApprovalCode(t.store, { clock: t.clock, ttlMs: 60_000 })
      const id = await t.consentId(await t.getAuthorize(await t.authorizeParams()))
      t.advance(30_000)
      const approval = { consent_id: id, decision: "approve", [OWNER_PASSWORD_FIELD]: code }
      expect((await t.postConsent(approval)).status).toBe(422)
      t.advance(29_999)
      expect((await t.postConsent(approval)).status).toBe(422)
      t.advance(1)
      expect((await t.postConsent(approval)).status).toBe(403)
    })

    it("does not restore an approval code that expires while approveSubject runs", async () => {
      const saved: string[] = []
      const t = setup({
        ownerPassword,
        approveSubject: () => {
          t.advance(60_000)
          return new Response("Pick a group.", { status: 422 })
        },
      })
      const { code } = await createApprovalCode(t.store, { clock: t.clock, ttlMs: 60_000 })
      const saveApprovalCode = t.store.saveApprovalCode.bind(t.store)
      t.store.saveApprovalCode = (key, record) => {
        saved.push(key)
        return saveApprovalCode(key, record)
      }
      const id = await t.consentId(await t.getAuthorize(await t.authorizeParams()))
      const approval = { consent_id: id, decision: "approve", [OWNER_PASSWORD_FIELD]: code }
      expect((await t.postConsent(approval)).status).toBe(422)
      expect(saved).toEqual([])
      expect((await t.postConsent(approval)).status).toBe(403)
    })

    it("does not restore an approval code when approveSubject throws or is empty", async () => {
      for (
        const outcome of [
          () => {
            throw new Error("the grant row could not be written")
          },
          () => "",
        ]
      ) {
        const saved: string[] = []
        const t = withSubject(outcome, { ownerPassword })
        const { code } = await createApprovalCode(t.store, { clock: t.clock, ttlMs: 60_000 })
        const saveApprovalCode = t.store.saveApprovalCode.bind(t.store)
        t.store.saveApprovalCode = (key, record) => {
          saved.push(key)
          return saveApprovalCode(key, record)
        }
        const id = await t.consentId(await t.getAuthorize(await t.authorizeParams()))
        let failed!: Response
        await loggedErrors(async () => {
          failed = await t.postConsent({
            consent_id: id,
            decision: "approve",
            [OWNER_PASSWORD_FIELD]: code,
          })
        })
        expect(failed.status).toBe(500)
        expect(saved).toEqual([])
        const next = await t.consentId(await t.getAuthorize(await t.authorizeParams()))
        expect(
          (await t.postConsent({
            consent_id: next,
            decision: "approve",
            [OWNER_PASSWORD_FIELD]: code,
          })).status,
        ).toBe(403)
      }
    })

    it("does not save an approval code when approveSubject responds for a password", async () => {
      const saved: string[] = []
      const answers: (string | Response)[] = [new Response("Pick a group.", { status: 422 }), "s1"]
      const t = withSubject(() => answers.shift()!, { ownerPassword })
      const saveApprovalCode = t.store.saveApprovalCode.bind(t.store)
      t.store.saveApprovalCode = (key, record) => {
        saved.push(key)
        return saveApprovalCode(key, record)
      }
      const id = await t.consentId(await t.getAuthorize(await t.authorizeParams()))
      const approval = {
        consent_id: id,
        decision: "approve",
        [OWNER_PASSWORD_FIELD]: OWNER_PASSWORD,
      }
      expect((await t.postConsent(approval)).status).toBe(422)
      expect(saved).toEqual([])
      expect((await t.postConsent(approval)).status).toBe(302)
    })
  })

  describe("lets confirmOwner answer for itself", () => {
    const signInFirst = () => new Response(null, { status: 303, headers: { location: "/sign-in" } })

    it("sends its Response as it is on the consent page", async () => {
      const t = setup({ confirmOwner: signInFirst })
      const page = await t.getAuthorize(await t.authorizeParams())
      expect(page.status).toBe(303)
      expect(page.headers.get("location")).toBe("/sign-in")
    })

    it("sends its Response on the approval, with no code and no approveSubject call", async () => {
      let signedIn = true
      const calls: string[] = []
      const t = setup({
        confirmOwner: () => signedIn || signInFirst(),
        approveSubject: () => {
          calls.push("approveSubject")
          return "s1"
        },
      })
      const id = await t.consentId(await t.getAuthorize(await t.authorizeParams()))
      signedIn = false
      const refused = await t.postConsent({ consent_id: id, decision: "approve" })
      expect(refused.status).toBe(303)
      expect(refused.headers.get("location")).toBe("/sign-in")
      expect(calls).toEqual([])
      signedIn = true
      expect((await t.postConsent({ consent_id: id, decision: "approve" })).status).toBe(302)
    })

    it("answers 403 when it returns false", async () => {
      const t = setup({ confirmOwner: () => false })
      const page = await t.getAuthorize(await t.authorizeParams())
      expect(page.status).toBe(403)
      expect(await page.text()).toBe("Only the owner can approve access.")
    })
  })

  describe("ties a consent to the account that opened it", () => {
    it("refuses approval from another account and keeps the consent", async () => {
      let current: string | boolean = "alice"
      const calls: string[] = []
      const spyHasher: PasswordHasher = {
        hash: (password) => hasher.hash(password),
        verify: (password, hash) => {
          calls.push("verify")
          return hasher.verify(password, hash)
        },
      }
      const t = setup({
        confirmOwner: () => current,
        ownerPassword: { hash: ownerPassword.hash, hasher: spyHasher },
        approveSubject: () => {
          calls.push("approveSubject")
          return "s1"
        },
      })
      const id = await t.consentId(await t.getAuthorize(await t.authorizeParams()))
      current = "bob"
      const refused = await t.postConsent({
        consent_id: id,
        decision: "approve",
        [OWNER_PASSWORD_FIELD]: OWNER_PASSWORD,
      })
      expect(refused.status).toBe(403)
      expect(refused.headers.get("location")).toBeNull()
      expect(await refused.text()).toBe("Only the owner can approve access.")
      expect(calls).toEqual([])
      current = "alice"
      const approved = await t.postConsent({
        consent_id: id,
        decision: "approve",
        [OWNER_PASSWORD_FIELD]: OWNER_PASSWORD,
      })
      expect(approved.status).toBe(302)
      expect(new URL(approved.headers.get("location")!).searchParams.get("code")).not.toBeNull()
      expect(calls).toEqual(["verify", "approveSubject"])
    })

    it("refuses denial from another account and keeps the consent", async () => {
      let current = "alice"
      const t = setup({ confirmOwner: () => current })
      const id = await t.consentId(await t.getAuthorize(await t.authorizeParams()))
      current = "bob"
      const refused = await t.postConsent({ consent_id: id, decision: "deny" })
      expect(refused.status).toBe(403)
      expect(refused.headers.get("location")).toBeNull()
      expect(await refused.text()).toBe("Only the owner can approve access.")
      current = "alice"
      const approved = await t.postConsent({ consent_id: id, decision: "approve" })
      expect(approved.status).toBe(302)
      expect(new URL(approved.headers.get("location")!).searchParams.get("code")).not.toBeNull()
    })

    it("refuses an unnamed confirmation when an account opened the consent", async () => {
      let current: string | boolean = "alice"
      const t = setup({ confirmOwner: () => current })
      const id = await t.consentId(await t.getAuthorize(await t.authorizeParams()))
      current = true
      const refused = await t.postConsent({ consent_id: id, decision: "approve" })
      expect(refused.status).toBe(403)
      expect(refused.headers.get("location")).toBeNull()
      current = "alice"
      const approved = await t.postConsent({ consent_id: id, decision: "approve" })
      expect(approved.status).toBe(302)
    })

    it("refuses an empty account id on GET and POST", async () => {
      let current = ""
      const t = setup({ confirmOwner: () => current })
      const getRefused = await t.getAuthorize(await t.authorizeParams())
      expect(getRefused.status).toBe(403)
      expect(await getRefused.text()).toBe("Only the owner can approve access.")
      current = "alice"
      const id = await t.consentId(await t.getAuthorize(await t.authorizeParams()))
      current = ""
      const postRefused = await t.postConsent({ consent_id: id, decision: "approve" })
      expect(postRefused.status).toBe(403)
      expect(postRefused.headers.get("location")).toBeNull()
      expect(await postRefused.text()).toBe("Only the owner can approve access.")
      current = "alice"
      expect((await t.postConsent({ consent_id: id, decision: "approve" })).status).toBe(302)
    })

    it("answers expired_request without re-saving an expired consent", async () => {
      let current = "alice"
      const t = setup({ confirmOwner: () => current })
      const id = await t.consentId(await t.getAuthorize(await t.authorizeParams()))
      t.advance(10 * 60_000)
      current = "bob"
      const expired = await t.postConsent({ consent_id: id, decision: "approve" })
      expect(expired.status).toBe(400)
      expect(await expired.text()).toBe("This request has expired. Start again from the app.")
      expect(await t.store.takePending(await sha256Hex(id))).toBeUndefined()
    })
  })

  describe("configuration", () => {
    const base = {
      resources: [RESOURCE],
      store: new MemoryOAuthStore(),
      confirmOwner: () => true,
    }

    it("refuses an issuer with a path", () => {
      expect(() => createAuthorizationServer({ ...base, issuer: `${ISSUER}/oauth` })).toThrow(
        "must be a bare https origin",
      )
    })

    it("refuses a plain-http issuer off loopback", () => {
      expect(() => createAuthorizationServer({ ...base, issuer: "http://auth.example.com" }))
        .toThrow(TypeError)
    })

    it("approves on a plain-http issuer and resource under .localhost", async () => {
      const issuer = "http://app.localhost:8080"
      const resource = `${issuer}/mcp`
      const t = setup({ issuer, resources: [resource] })
      const query = await t.authorizeParams({ resource })
      const headers = { "remote-user": "owner", origin: issuer, "sec-fetch-site": "same-origin" }
      const page = await t.app.request(`${issuer}/authorize?${query}`, { headers })
      const approved = await t.app.request(`${issuer}/authorize`, {
        method: "POST",
        headers,
        body: new URLSearchParams({ consent_id: await t.consentId(page), decision: "approve" }),
      })
      const callback = new URL(approved.headers.get("location")!)
      expect(callback.searchParams.get("iss")).toBe(issuer)
      expect(callback.searchParams.get("code")).not.toBeNull()
    })

    it("refuses a plain-http redirect URI off loopback", () => {
      expect(() =>
        createAuthorizationServer({
          ...base,
          issuer: ISSUER,
          redirectUris: ["http://claude.example/cb"],
        })
      ).toThrow(TypeError)
    })

    it("refuses a server with neither confirmOwner nor ownerPassword", () => {
      expect(() => createAuthorizationServer({ ...base, issuer: ISSUER, confirmOwner: undefined }))
        .toThrow("set confirmOwner, ownerPassword or both")
    })

    it("refuses an empty owner password hash", () => {
      expect(() =>
        createAuthorizationServer({
          ...base,
          issuer: ISSUER,
          ownerPassword: { hash: "", hasher },
        })
      ).toThrow("ownerPassword.hash must be a password hash")
    })

    it("refuses a wrong-password cap that is not a positive integer or window", () => {
      const server = (cap: { maxFailures?: number; windowMs?: number }) => () =>
        createAuthorizationServer({
          ...base,
          issuer: ISSUER,
          ownerPassword: { ...ownerPassword, ...cap },
        })
      for (const maxFailures of [0, -1, 1.5, Number.NaN]) {
        expect(server({ maxFailures })).toThrow(
          "ownerPassword.maxFailures must be a positive integer",
        )
      }
      for (const windowMs of [0, -1, Number.POSITIVE_INFINITY]) {
        expect(server({ windowMs })).toThrow("ownerPassword.windowMs must be positive")
      }
    })

    it("refuses a server-wide cap that does not exceed the per-address one, or an empty window", () => {
      const server = (cap: { maxTotalFailures?: number; totalWindowMs?: number }) => () =>
        createAuthorizationServer({
          ...base,
          issuer: ISSUER,
          ownerPassword: { ...ownerPassword, maxFailures: 5, ...cap },
        })
      for (const maxTotalFailures of [5, 4, 5.5, Number.NaN]) {
        expect(server({ maxTotalFailures })).toThrow(
          "ownerPassword.maxTotalFailures must be an integer above maxFailures",
        )
      }
      expect(server({ maxTotalFailures: 6 })).not.toThrow()
      for (const totalWindowMs of [0, -1, Number.POSITIVE_INFINITY]) {
        expect(server({ totalWindowMs })).toThrow("ownerPassword.totalWindowMs must be positive")
      }
    })

    it("refuses a grant lifetime that is not positive", () => {
      for (const grantTtlMs of [0, -1, Number.NaN]) {
        expect(() => createAuthorizationServer({ ...base, issuer: ISSUER, grantTtlMs })).toThrow(
          "grantTtlMs must be positive",
        )
      }
    })

    it("refuses an empty resource list", () => {
      expect(() => createAuthorizationServer({ ...base, issuer: ISSUER, resources: [] })).toThrow(
        TypeError,
      )
    })
  })
})

describe("one origin for the issuer and the resource, many people", () => {
  it("signs a person in, binds their group's grant and shows it to the guard", async () => {
    const origin = "https://app.example.com"
    const resource = `${origin}/api/v1/mcp`
    const as = createAuthorizationServer({
      issuer: origin,
      resources: [resource],
      store: new MemoryOAuthStore(),
      clients,
      confirmOwner: (c) => {
        if (c.req.header("cookie") === "session=person-1") return true
        return c.redirect(`/sign-in?next=${encodeURIComponent(c.req.url)}`, 303)
      },
      renderConsent: (details) =>
        defaultConsentPage(details).replace(
          "<button",
          `<select name="group"><option value="g1">Family</option></select><button`,
        ),
      approveSubject: (_c, _consent, form) =>
        form.get("group") === "g1" ? "grant-row-1" : new Response("Pick a group.", { status: 422 }),
    })
    const rs = createResourceServer({ resource, issuer: origin, verifier: as.verifier })
    const app = new Hono<ResourceGuardEnv>()
    app.route("/", as.app)
    app.get(rs.metadataPath, rs.metadataHandler)
    app.use("/api/v1/mcp", rs.guard)
    app.post("/api/v1/mcp", (c) => c.json({ subject: c.var.oauth.subject }))

    const verifier = randomBase64Url(32)
    const query = new URLSearchParams({
      response_type: "code",
      client_id: CLAUDE,
      redirect_uri: CLAUDE_REDIRECT_URI,
      code_challenge: await challengeOf(verifier),
      code_challenge_method: "S256",
      resource,
    })
    const authorizeUrl = `${origin}/authorize?${query}`
    const anonymous = await app.request(authorizeUrl)
    expect(anonymous.status).toBe(303)
    expect(anonymous.headers.get("location")).toBe(
      `/sign-in?next=${encodeURIComponent(authorizeUrl)}`,
    )

    const session = { cookie: "session=person-1" }
    const page = await app.request(authorizeUrl, { headers: session })
    const html = await page.text()
    expect(html).toContain(`<select name="group">`)
    const consentId = /name="consent_id" value="([^"]+)"/.exec(html)![1]
    const approved = await app.request(`${origin}/authorize`, {
      method: "POST",
      headers: {
        ...session,
        "content-type": "application/x-www-form-urlencoded",
        origin,
        "sec-fetch-site": "same-origin",
      },
      body: new URLSearchParams({ consent_id: consentId, decision: "approve", group: "g1" }),
    })
    expect(approved.status).toBe(302)
    const code = new URL(approved.headers.get("location")!).searchParams.get("code")!

    const issued = await app.request(`${origin}/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        code_verifier: verifier,
        client_id: CLAUDE,
        redirect_uri: CLAUDE_REDIRECT_URI,
        resource,
      }),
    })
    const tokens = await issued.json()
    expect(issued.status).toBe(200)
    const metadata = await (await app.request(`${origin}${rs.metadataPath}`)).json()
    expect(metadata.authorization_servers).toEqual([origin])
    const called = await app.request(resource, {
      method: "POST",
      headers: { authorization: `Bearer ${tokens.access_token}` },
    })
    expect(called.status).toBe(200)
    expect(await called.json()).toEqual({ subject: "grant-row-1" })
  })
})

describe("an async renderConsent that reads the request", () => {
  /** Waits a turn, then adds the request's method to the built-in page. */
  async function withMethod(details: ConsentDetails, c: Context): Promise<string> {
    await Promise.resolve()
    return defaultConsentPage(details).replace("<button", `<p>via ${c.req.method}</p><button`)
  }

  function expectConsentHeaders(response: Response) {
    expect(response.headers.get("cache-control")).toBe("no-store")
    expect(response.headers.get("referrer-policy")).toBe("no-referrer")
    expect(response.headers.get("x-frame-options")).toBe("DENY")
    expect(response.headers.get("content-security-policy")).toBe(
      "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'",
    )
  }

  it("renders the page on GET /authorize with the consent page's headers", async () => {
    const t = setup({ renderConsent: withMethod })
    const page = await t.getAuthorize(await t.authorizeParams())
    expect(page.status).toBe(200)
    expectConsentHeaders(page)
    expect(await page.clone().text()).toContain("<p>via GET</p>")
    const id = await t.consentId(page)
    expect((await t.postConsent({ consent_id: id, decision: "approve" })).status).toBe(302)
  })

  it("renders the page again after a wrong password, with 403 and the same headers", async () => {
    const t = setup({ confirmOwner: undefined, ownerPassword, renderConsent: withMethod })
    const id = await t.consentId(await t.getAuthorize(await t.authorizeParams(), false))
    const wrong = await t.postConsent({
      consent_id: id,
      decision: "approve",
      [OWNER_PASSWORD_FIELD]: "an invented wrong password",
    })
    expect(wrong.status).toBe(403)
    expectConsentHeaders(wrong)
    const html = await wrong.text()
    expect(html).toContain("<p>via POST</p>")
    expect(html).toContain(`<p id="owner-password-error" role="alert">`)
  })

  it("answers 500 when it rejects, and the pending consent stays usable", async () => {
    let id = ""
    const t = setup({
      renderConsent: async (details) => {
        await Promise.resolve()
        id = details.consentId
        throw new Error("the page could not be rendered")
      },
    })
    let failed!: Response
    const logged = await loggedErrors(async () => {
      failed = await t.getAuthorize(await t.authorizeParams())
    })
    expect(logged.map(([error]) => (error as Error).message)).toEqual([
      "the page could not be rendered",
    ])
    expect(failed.status).toBe(500)
    expect((await t.postConsent({ consent_id: id, decision: "approve" })).status).toBe(302)
  })
})

describe("renderError", () => {
  type Setup = ReturnType<typeof setup>
  const approval = { consent_id: "nope", decision: "approve" }
  const authorize = async (t: Setup, extra: Record<string, string> = {}, owner = true) =>
    t.getAuthorize(await t.authorizeParams(extra), owner)

  /** Each page a person can get instead of the consent page, with today's plain text. */
  const cases: {
    code: string
    status: number
    message: string
    send: (t: Setup) => Response | Promise<Response>
  }[] = [
    {
      code: "wrong_host",
      status: 403,
      message: "Approve access on the authorization server's host.",
      send: (t) => t.app.request("https://mcp.example.com/authorize"),
    },
    {
      code: "wrong_host",
      status: 403,
      message: "Approve access on the authorization server's host.",
      send: (t) => t.app.request("https://mcp.example.com/authorize", { method: "POST" }),
    },
    {
      code: "not_owner",
      status: 403,
      message: "Only the owner can approve access.",
      send: (t) => authorize(t, {}, false),
    },
    {
      code: "malformed_request",
      status: 400,
      message: "Malformed authorization request.",
      send: async (t) => {
        const query = await t.authorizeParams()
        query.append("state", "second")
        return t.getAuthorize(query)
      },
    },
    {
      code: "unknown_client",
      status: 400,
      message: "Unknown client.",
      send: (t) => authorize(t, { client_id: "https://unknown.example/client" }),
    },
    {
      code: "redirect_not_allowed",
      status: 400,
      message: "This redirect URI is not allowed.",
      send: (t) => authorize(t, { redirect_uri: "https://evil.example/cb" }),
    },
    {
      code: "cross_site",
      status: 403,
      message: "Cross-site request refused.",
      send: (t) =>
        t.postConsent(approval, {
          origin: "https://evil.example",
          "sec-fetch-site": "cross-site",
        }),
    },
    {
      code: "malformed_consent",
      status: 400,
      message: "Malformed consent.",
      send: (t) => t.postConsent({ consent_id: "nope", decision: "maybe" }),
    },
    {
      code: "expired_request",
      status: 400,
      message: "This request has expired. Start again from the app.",
      send: (t) => t.postConsent(approval),
    },
    {
      code: "locked_out",
      status: 429,
      message: "Too many wrong passwords. Try again later.",
      send: async (t) => {
        const id = await t.consentId(await authorize(t))
        const wrong = {
          consent_id: id,
          decision: "approve",
          [OWNER_PASSWORD_FIELD]: "an invented wrong password",
        }
        await t.postConsent(wrong)
        const locked = await t.postConsent(wrong)
        expect(locked.headers.get("retry-after")).toBe("900")
        return locked
      },
    },
  ]
  const lockout = { ownerPassword: { ...ownerPassword, maxFailures: 1 } }

  for (const { code, status, message, send } of cases) {
    it(`draws the ${code} page (${message}) with the consent page's headers`, async () => {
      const response = await send(setup({
        ...lockout,
        renderError: async (error, c) => {
          await Promise.resolve()
          return `<h1>${error.code}</h1><p>${error.message}</p><i>${c.req.method}</i>`
        },
      }))
      expect(response.status).toBe(status)
      expect(await response.text()).toMatch(
        new RegExp(`^<h1>${code}</h1><p>${message}</p><i>(GET|POST)</i>$`),
      )
      expect(response.headers.get("content-type")).toBe("text/html; charset=UTF-8")
      expect(response.headers.get("cache-control")).toBe("no-store")
      expect(response.headers.get("referrer-policy")).toBe("no-referrer")
      expect(response.headers.get("x-frame-options")).toBe("DENY")
      expect(response.headers.get("content-security-policy")).toBe(
        "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'",
      )
      expect(response.headers.get("location")).toBeNull()
    })

    it(`answers the ${code} page (${message}) as plain text without the option`, async () => {
      const response = await send(setup(lockout))
      expect(response.status).toBe(status)
      expect(await response.text()).toBe(message)
      expect(response.headers.get("content-type")).toContain("text/plain")
      expect(response.headers.get("cache-control")).toBe("no-store")
    })
  }
})

describe("ownOriginAssets", () => {
  it("lets both pages load only fonts and images from the server's own origin", async () => {
    const t = setup({ ownOriginAssets: true, renderError: (error) => error.message })
    const consent = await t.getAuthorize(await t.authorizeParams())
    const error = await t.getAuthorize(await t.authorizeParams({ client_id: "unknown" }))
    expect([consent.status, error.status]).toEqual([200, 400])
    for (const page of [consent, error]) {
      expect(page.headers.get("content-security-policy")).toBe(
        "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; " +
          "base-uri 'none'; font-src 'self'; img-src 'self'",
      )
    }
  })
})

describe("clients with a secret", () => {
  const DAY = 24 * 60 * 60_000
  const APP = "app-made-client"
  const SECRET = "an invented client secret"
  const APP_REDIRECT = "https://connector.example/oauth/callback"
  const CREDENTIALS = { client_id: APP, client_secret: SECRET }
  const REQUEST = { client_id: APP, redirect_uri: APP_REDIRECT }

  /** A server with one client the app made, beside the public clients. */
  async function setupApp(overrides: Partial<AuthorizationServerOptions> = {}) {
    const registered = new Map<string, ClientMetadata>([[APP, {
      clientId: APP,
      clientName: "Connector",
      redirectUris: [APP_REDIRECT],
      secretHash: await sha256Hex(SECRET),
    }]])
    const loaded: string[] = []
    const t = setup({
      confidentialClients: true,
      clients: {
        load(clientId) {
          loaded.push(clientId)
          const client = registered.get(clientId)
          return client === undefined ? clients.load(clientId) : Promise.resolve(client)
        },
      },
      ...overrides,
    })
    const code = async () => (await t.approve(REQUEST)).searchParams.get("code")!
    /** Redeems a code; an empty `client_secret` counts as a missing one. */
    const redeem = (code: string, extra: Record<string, string> = {}) =>
      t.redeem(code, { ...REQUEST, client_secret: SECRET, ...extra })
    const refresh = (refreshToken: string, extra: Record<string, string> = {}) =>
      t.token({
        grant_type: "refresh_token",
        refresh_token: refreshToken,
        ...CREDENTIALS,
        ...extra,
      })
    const revoke = (token: string, credentials: Record<string, string> = CREDENTIALS) =>
      t.app.request(`${ISSUER}/revoke`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ token, ...credentials }).toString(),
      })
    const signedIn = async () => await (await redeem(await code())).json()
    return { ...t, registered, loaded, code, redeem, refresh, revoke, signedIn }
  }

  async function expectInvalidClient(response: Response) {
    expect(response.status).toBe(401)
    expect((await response.json()).error).toBe("invalid_client")
  }

  async function expectInvalidGrant(response: Response) {
    expect(response.status).toBe(400)
    expect((await response.json()).error).toBe("invalid_grant")
  }

  it("redeems a code and refreshes twice with the same refresh token", async () => {
    const t = await setupApp()
    const tokens = await t.signedIn()
    expect((await t.callMcp(tokens.access_token)).status).toBe(200)
    for (let use = 0; use < 2; use++) {
      const refreshed = await t.refresh(tokens.refresh_token)
      expect(refreshed.status).toBe(200)
      const next = await refreshed.json()
      expect(next.refresh_token).toBe(tokens.refresh_token)
      expect(next.access_token).not.toBe(tokens.access_token)
      expect((await t.callMcp(next.access_token)).status).toBe(200)
    }
  })

  it("lists client_secret_post in the metadata only when they are turned on", async () => {
    const on = (await setupApp()).server.metadata
    expect(on.token_endpoint_auth_methods_supported).toEqual(["none", "client_secret_post"])
    expect(on.revocation_endpoint_auth_methods_supported).toEqual(["none", "client_secret_post"])
    const off = (await setupApp({ confidentialClients: undefined })).server.metadata
    expect(off.token_endpoint_auth_methods_supported).toEqual(["none"])
    expect(off.revocation_endpoint_auth_methods_supported).toEqual(["none"])
  })

  it("are refused at /authorize when they are not turned on", async () => {
    const t = await setupApp({ confidentialClients: undefined })
    const response = await t.getAuthorize(await t.authorizeParams(REQUEST))
    expect(response.status).toBe(400)
    expect(response.headers.get("location")).toBeNull()
  })

  it("are refused at /token and /revoke once they are turned off again", async () => {
    const t = await setupApp()
    const tokens = await t.signedIn()
    const off = await setupApp({ store: t.store, confidentialClients: false })
    await expectInvalidClient(await off.refresh(tokens.refresh_token))
    await expectInvalidClient(await off.revoke(tokens.refresh_token))
  })

  describe("consent page", () => {
    it("names the redirect host as who is asking, since the id proves no host", async () => {
      for (const id of [APP, "https://claude.ai/spoofed"]) {
        const t = await setupApp()
        t.registered.set(id, { ...t.registered.get(APP)!, clientId: id })
        const page = await t.getAuthorize(await t.authorizeParams({ ...REQUEST, client_id: id }))
        expect(page.status).toBe(200)
        expect(await page.text()).toContain("<h1>Allow connector.example to use")
      }
    })
  })

  describe("redirect URIs", () => {
    it("must match one of the client's own exactly", async () => {
      const t = await setupApp()
      for (const uri of [`${APP_REDIRECT}/x`, `${APP_REDIRECT}?x=1`, CLAUDE_REDIRECT_URI]) {
        const query = await t.authorizeParams({ ...REQUEST, redirect_uri: uri })
        const response = await t.getAuthorize(query)
        expect(response.status).toBe(400)
        expect(response.headers.get("location")).toBeNull()
      }
    })

    it("on loopback match on any port", async () => {
      const t = await setupApp()
      const client = t.registered.get(APP)!
      t.registered.set(APP, { ...client, redirectUris: ["http://127.0.0.1/cb"] })
      const callback = await t.approve({ ...REQUEST, redirect_uri: "http://127.0.0.1:4000/cb" })
      expect(callback.host).toBe("127.0.0.1:4000")
    })

    it("are refused when the record holds one that is neither https nor loopback", async () => {
      const t = await setupApp()
      const bad = [
        "http://connector.example/cb",
        "http://app.localhost/cb",
        "javascript:alert(1)",
        "myapp://cb",
        "not a url",
      ]
      t.registered.set(APP, { ...t.registered.get(APP)!, redirectUris: bad })
      for (const uri of bad) {
        const query = await t.authorizeParams({ ...REQUEST, redirect_uri: uri })
        const response = await t.getAuthorize(query)
        expect(response.status).toBe(400)
        expect(response.headers.get("location")).toBeNull()
      }
    })

    it("still need the server's list for a public client", async () => {
      const t = await setupApp()
      const query = await t.authorizeParams({ redirect_uri: "https://evil.example/cb" })
      expect((await t.getAuthorize(query)).status).toBe(400)
    })
  })

  describe("wrong or missing secret", () => {
    // The digest itself is tried too: a leaked database must not work as the secret.
    const wrong = async () => ["", "wrong", await sha256Hex(SECRET)]

    it("is refused at /token without spending the code", async () => {
      const t = await setupApp()
      const code = await t.code()
      for (const client_secret of await wrong()) {
        await expectInvalidClient(await t.redeem(code, { client_secret }))
      }
      expect((await t.redeem(code)).status).toBe(200)
    })

    it("is refused on a used code without revoking the grant", async () => {
      const t = await setupApp()
      const code = await t.code()
      const tokens = await (await t.redeem(code)).json()
      await expectInvalidClient(await t.redeem(code, { client_secret: "" }))
      expect((await t.callMcp(tokens.access_token)).status).toBe(200)
    })

    it("is refused on a refresh, which then still works", async () => {
      const t = await setupApp()
      const tokens = await t.signedIn()
      for (const client_secret of await wrong()) {
        await expectInvalidClient(await t.refresh(tokens.refresh_token, { client_secret }))
      }
      expect((await t.refresh(tokens.refresh_token)).status).toBe(200)
    })

    it("is refused at /revoke for either token, without revoking", async () => {
      const t = await setupApp()
      const tokens = await t.signedIn()
      for (const token of [tokens.refresh_token, tokens.access_token]) {
        await expectInvalidClient(await t.revoke(token, {}))
        for (const client_secret of await wrong()) {
          await expectInvalidClient(await t.revoke(token, { client_id: APP, client_secret }))
        }
      }
      expect((await t.callMcp(tokens.access_token)).status).toBe(200)
      expect((await t.refresh(tokens.refresh_token)).status).toBe(200)
    })
  })

  describe("cannot be passed off as public", () => {
    it("by naming a public client, for a code, a refresh token or a revocation", async () => {
      const t = await setupApp()
      for (const client_secret of ["", "anything"]) {
        const asPublic = { client_id: CLAUDE, client_secret }
        const code = await t.code()
        await expectInvalidClient(await t.redeem(code, asPublic))
        const tokens = await (await t.redeem(code)).json()
        await expectInvalidClient(await t.refresh(tokens.refresh_token, asPublic))
        await expectInvalidClient(await t.revoke(tokens.refresh_token, asPublic))
        expect((await t.refresh(tokens.refresh_token)).status).toBe(200)
      }
    })

    it("by the source no longer holding a secret for the client", async () => {
      const t = await setupApp()
      const tokens = await t.signedIn()
      t.registered.set(APP, { ...t.registered.get(APP)!, secretHash: undefined })
      await expectInvalidClient(await t.refresh(tokens.refresh_token))
      await expectInvalidClient(await t.refresh(tokens.refresh_token, { client_secret: "" }))
    })

    it("by altering the token, which then is an unknown one", async () => {
      const t = await setupApp()
      const tokens = await t.signedIn()
      const altered = tokens.refresh_token.split(".").at(-1)!
      expect(altered).not.toBe(tokens.refresh_token)
      await expectInvalidGrant(await t.refresh(altered, { client_secret: "" }))
    })
  })

  it("cannot use or revoke another such client's tokens", async () => {
    const t = await setupApp({ scopes: ["tasks", "admin"] })
    const other = { client_id: "other-client", client_secret: "another invented secret" }
    t.registered.set(other.client_id, {
      clientId: other.client_id,
      clientName: "Other",
      redirectUris: [APP_REDIRECT],
      secretHash: await sha256Hex(other.client_secret),
    })
    const tokens = await t.signedIn()
    const requests: Record<string, string>[] = [
      {},
      { resource: RESOURCE, scope: "tasks" },
      { scope: "tasks admin" },
      { resource: OTHER_RESOURCE },
      { resource: OTHER_RESOURCE, scope: "tasks admin" },
    ]
    for (const request of requests) {
      await expectInvalidGrant(await t.refresh(tokens.refresh_token, { ...other, ...request }))
      expect((await t.refresh(tokens.refresh_token)).status).toBe(200)
    }
    const malformed = await t.refresh(tokens.refresh_token, { ...other, resource: "not a url" })
    expect((await malformed.json()).error).toBe("invalid_target")
    expect((await t.revoke(tokens.refresh_token, other)).status).toBe(200)
    expect((await t.refresh(tokens.refresh_token)).status).toBe(200)
    await expectInvalidGrant(await t.redeem(await t.code(), other))
  })

  it("lets the owner correct a refresh resource or scope and retry", async () => {
    const t = await setupApp({ scopes: ["tasks", "admin"] })
    const tokens = await t.signedIn()
    const target = await t.refresh(tokens.refresh_token, { resource: OTHER_RESOURCE })
    expect((await target.json()).error).toBe("invalid_target")
    expect((await t.refresh(tokens.refresh_token)).status).toBe(200)
    const scope = await t.refresh(tokens.refresh_token, { scope: "tasks admin" })
    expect((await scope.json()).error).toBe("invalid_scope")
    expect((await t.refresh(tokens.refresh_token)).status).toBe(200)
  })

  it("refuses another client with a secret without spending the code", async () => {
    const t = await setupApp()
    const other = { client_id: "other-client", client_secret: "another invented secret" }
    t.registered.set(other.client_id, {
      clientId: other.client_id,
      clientName: "Other",
      redirectUris: [APP_REDIRECT],
      secretHash: await sha256Hex(other.client_secret),
    })
    const code = await t.code()
    await expectInvalidGrant(await t.redeem(code, other))
    const right = await t.redeem(code)
    expect(right.status).toBe(200)
    const tokens = await right.json()
    expect((await t.callMcp(tokens.access_token)).status).toBe(200)
    await expectInvalidGrant(await t.redeem(code, other))
    expect((await t.callMcp(tokens.access_token)).status).toBe(200)
  })

  it("cannot refresh once the app has deleted them", async () => {
    const t = await setupApp()
    const tokens = await t.signedIn()
    t.registered.delete(APP)
    await expectInvalidClient(await t.refresh(tokens.refresh_token))
  })

  it("are refused over HTTP Basic", async () => {
    const t = await setupApp()
    const tokens = await t.signedIn()
    const response = await t.token(
      { grant_type: "refresh_token", refresh_token: tokens.refresh_token },
      { authorization: `Basic ${btoa(`${APP}:${SECRET}`)}` },
    )
    await expectInvalidClient(response)
  })

  describe("grant", () => {
    it("lasts to its end from the start, with one refresh token", async () => {
      const t = await setupApp({ grantTtlMs: 60 * DAY })
      const tokens = await t.signedIn()
      t.advance(60 * DAY - 1)
      expect((await t.refresh(tokens.refresh_token)).status).toBe(200)
      t.advance(1)
      await expectInvalidGrant(await t.refresh(tokens.refresh_token))
    })

    it("ends when it is revoked, by the client or by the app", async () => {
      const t = await setupApp()
      const byClient = await t.signedIn()
      expect((await t.revoke(byClient.refresh_token)).status).toBe(200)
      await expectInvalidGrant(await t.refresh(byClient.refresh_token))
      expect((await t.callMcp(byClient.access_token)).status).toBe(401)
      const byApp = await t.signedIn()
      const [grant] = await t.store.listGrants()
      await t.store.revokeGrant(grant.grantId, grant.expiresAt)
      await expectInvalidGrant(await t.refresh(byApp.refresh_token))
    })

    it("ends when its code is replayed", async () => {
      const t = await setupApp()
      const code = await t.code()
      const tokens = await (await t.redeem(code)).json()
      await expectInvalidGrant(await t.redeem(code))
      await expectInvalidGrant(await t.refresh(tokens.refresh_token))
      expect((await t.callMcp(tokens.access_token)).status).toBe(401)
    })

    it("is revoked until its end at least, as its refresh token lasts that long", async () => {
      const t = await setupApp()
      const tokens = await t.signedIn()
      const revoked: number[] = []
      const revokeGrant = t.store.revokeGrant.bind(t.store)
      t.store.revokeGrant = (grantId, until) => {
        revoked.push(until)
        return revokeGrant(grantId, until)
      }
      const [grant] = await t.store.listGrants()
      await t.revoke(tokens.refresh_token)
      expect(revoked).toHaveLength(1)
      expect(revoked[0]).toBeGreaterThanOrEqual(grant.expiresAt)
    })

    it("gives no token to a refresh that a revocation overtakes", async () => {
      const t = await setupApp()
      const tokens = await t.signedIn()
      const [grant] = await t.store.listGrants()
      const find = t.store.findRefreshToken.bind(t.store)
      t.store.findRefreshToken = async (key) => {
        const record = await find(key)
        await t.store.revokeGrant(grant.grantId, grant.expiresAt)
        return record
      }
      await expectInvalidGrant(await t.refresh(tokens.refresh_token))
    })

    it("survives parallel refreshes", async () => {
      const t = await setupApp()
      const tokens = await t.signedIn()
      const responses = await Promise.all([1, 2, 3].map(() => t.refresh(tokens.refresh_token)))
      for (const response of responses) {
        expect(response.status).toBe(200)
        expect((await t.callMcp((await response.json()).access_token)).status).toBe(200)
      }
    })

    it("keeps its full scope after a refresh that asked for less", async () => {
      const t = await setupApp({ scopes: ["tasks", "notes"] })
      const code = (await t.approve({ ...REQUEST, scope: "tasks notes" })).searchParams.get("code")!
      const tokens = await (await t.redeem(code)).json()
      const narrow = await (await t.refresh(tokens.refresh_token, { scope: "tasks" })).json()
      expect(narrow.scope).toBe("tasks")
      const full = await (await t.refresh(tokens.refresh_token)).json()
      expect(full.scope).toBe("tasks notes")
    })
  })

  it("leave public clients rotating, ignoring a secret, with no lookup at /token", async () => {
    const t = await setupApp()
    const callback = await t.approve()
    t.loaded.length = 0
    const secret = { client_id: CLAUDE, client_secret: SECRET }
    const code = callback.searchParams.get("code")!
    const first = await (await t.redeem(code, {
      ...secret,
      redirect_uri: CLAUDE_REDIRECT_URI,
    })).json()
    const second = await (await t.refresh(first.refresh_token, secret)).json()
    expect(second.refresh_token).not.toBe(first.refresh_token)
    await expectInvalidGrant(await t.refresh(first.refresh_token, secret))
    await expectInvalidGrant(await t.refresh(second.refresh_token, secret))
    expect(t.loaded).toEqual([])
  })
})

describe("an authorization request without a resource", () => {
  it("gets the server's only one, for a public client too", async () => {
    const t = setup({ resources: [RESOURCE] })
    const callback = await t.approve({ resource: undefined })
    const issued = await t.redeem(callback.searchParams.get("code")!)
    expect((await t.callMcp((await issued.json()).access_token)).status).toBe(200)
  })
})

describe("defaultConsentPage", () => {
  it("escapes every value it shows", () => {
    const hostile = (field: string) => `"><x-${field}>`
    const html = defaultConsentPage({
      consentId: hostile("consent"),
      action: `/authorize${hostile("action")}`,
      clientId: `https://claude.example/c${hostile("client-id")}`,
      clientHost: hostile("client-host"),
      clientName: hostile("client-name"),
      redirectUri: `${CLAUDE_REDIRECT_URI}${hostile("redirect-uri")}`,
      redirectHost: hostile("redirect-host"),
      loopbackRedirect: true,
      resource: `${RESOURCE}${hostile("resource")}`,
      scopes: [hostile("scope")],
      passwordField: `owner_password${hostile("password-field")}`,
      passwordError: hostile("password-error"),
    })
    for (
      const field of [
        "consent",
        "action",
        "client-id",
        "client-host",
        "client-name",
        "redirect-uri",
        "redirect-host",
        "resource",
        "scope",
        "password-field",
        "password-error",
      ]
    ) {
      expect(html).not.toContain(`<x-${field}>`)
      expect(html).toContain(`&lt;x-${field}&gt;`)
    }
  })
})
