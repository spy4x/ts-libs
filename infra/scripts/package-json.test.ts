import { expect } from "@std/expect"
import { describe, it } from "@std/testing/bdd"
import { FAKE_ROOT, fakeFiles } from "./_fake-files.ts"
import {
  buildPackageJson,
  checkPackageJson,
  DEV_DEPENDENCIES,
  formatPackageJson,
  generatePackageJsonText,
  parseJsonc,
} from "./package-json.ts"

describe("parseJsonc", () => {
  it("strips line comments, block comments, and trailing commas", () => {
    const input = `{
      // line comment
      "a": 1, /* inline block */
      "b": [
        "one",
        "two",
      ],
      /*
        multi-line
        block comment
      */
      "c": "ok",
    }`
    expect(parseJsonc(input)).toEqual({ a: 1, b: ["one", "two"], c: "ok" })
  })

  it("preserves comment-like sequences and escaped quotes inside strings", () => {
    const input = `{
      "url": "https://example.com/a/*not-a-comment*/b",
      "quote": "say \\"hi\\" // still string",
    }`
    expect(parseJsonc(input)).toEqual({
      url: "https://example.com/a/*not-a-comment*/b",
      quote: 'say "hi" // still string',
    })
  })

  it("throws on an unterminated block comment", () => {
    expect(() => parseJsonc(`{ "a": 1 /* never closed }`)).toThrow(/unterminated block comment/i)
  })
})

describe("buildPackageJson", () => {
  it("maps root npm, aliased npm, jsr, aliased jsr, subpath jsr, and member imports", () => {
    const rootConfig = `{
      "workspace": ["./email", "./net"],
      "imports": {
        "@integration-testing": "./infra/testing/+lib.ts",
        "relative-parent": "../shared/mod.ts",
        "arktype": "npm:arktype@2.2.3",
        "my-ws": "npm:ws@8.23.4",
        "@std/path": "jsr:@std/path@1.1.6",
        "@std/testing/bdd": "jsr:@std/testing@1.0.20/bdd",
        "@std/testing/time": "jsr:@std/testing@1.0.20/time",
        "hono": "jsr:@hono/hono@4.13.8",
        "otpauth": "jsr:@hectorm/otpauth@9.5.2",
        "sql.js": "npm:sql.js@1.16.0"
      }
    }`
    const members = new Map<string, string>([
      [
        "email",
        `{
          "name": "@spy4x/email",
          "version": "1.0.0",
          "imports": {
            "nodemailer": "npm:nodemailer@10.6.1"
          }
        }`,
      ],
      [
        "net",
        `{
          "name": "@spy4x/net",
          "version": "1.0.0"
        }`,
      ],
    ])

    const pkg = buildPackageJson(rootConfig, members)
    expect(Object.keys(pkg)).toEqual([
      "name",
      "private",
      "type",
      "scripts",
      "dependencies",
      "devDependencies",
      "packageManager",
      "trustedDependencies",
    ])
    expect(pkg).toEqual({
      name: "ts-libs",
      private: true,
      type: "module",
      packageManager: "bun@1.5.0",
      scripts: {
        fmt: "dprint fmt",
        "fmt:check": "dprint check",
      },
      dependencies: {
        "@std/path": "npm:@jsr/std__path@1.1.6",
        "@std/testing": "npm:@jsr/std__testing@1.0.20",
        arktype: "2.2.3",
        hono: "npm:@jsr/hono__hono@4.13.8",
        "my-ws": "npm:ws@8.23.4",
        nodemailer: "10.6.1",
        otpauth: "npm:@jsr/hectorm__otpauth@9.5.2",
        "sql.js": "1.16.0",
      },
      devDependencies: DEV_DEPENDENCIES,
      trustedDependencies: [],
    })
  })

  it("collapses npm subpath imports to the package root", () => {
    const rootConfig = `{
      "workspace": [],
      "imports": {
        "foo/bar": "npm:foo@1.2.3/bar"
      }
    }`
    const pkg = buildPackageJson(rootConfig, new Map())
    expect(pkg.dependencies).toEqual({ foo: "1.2.3" })
  })

  it("maps scoped npm packages", () => {
    const rootConfig = `{
      "workspace": [],
      "imports": {
        "@scope/pkg": "npm:@scope/pkg@1.2.3",
        "@scope/sub/path": "npm:@scope/sub@2.0.0/path"
      }
    }`
    const pkg = buildPackageJson(rootConfig, new Map())
    expect(pkg.dependencies).toEqual({
      "@scope/pkg": "1.2.3",
      "@scope/sub": "2.0.0",
    })
  })

  it("sorts dependencies and formats with 2-space indent and trailing newline", () => {
    const rootConfig = `{
      "workspace": [],
      "imports": {
        "zod-like": "npm:zod-like@1.0.0",
        "arktype": "npm:arktype@2.2.3",
        "@std/path": "jsr:@std/path@1.1.6"
      }
    }`
    const text = formatPackageJson(buildPackageJson(rootConfig, new Map()))
    expect(text.endsWith("\n")).toBe(true)
    const keys = Object.keys(JSON.parse(text).dependencies)
    expect(keys).toEqual(["@std/path", "arktype", "zod-like"])
  })

  it("throws on conflicting versions across root and members", () => {
    const rootConfig = `{
      "workspace": ["./email"],
      "imports": {
        "nodemailer": "npm:nodemailer@10.6.0"
      }
    }`
    const members = new Map([
      ["email", `{ "imports": { "nodemailer": "npm:nodemailer@10.6.1" } }`],
    ])
    expect(() => buildPackageJson(rootConfig, members)).toThrow(/conflict/i)
  })

  it("throws on conflicting versions across npm subpaths", () => {
    const rootConfig = `{
      "workspace": [],
      "imports": {
        "foo/a": "npm:foo@1.2.3/a",
        "foo/b": "npm:foo@1.2.4/b"
      }
    }`
    expect(() => buildPackageJson(rootConfig, new Map())).toThrow(/conflict/i)
  })

  it("throws on conflicting versions across jsr subpaths", () => {
    const rootConfig = `{
      "workspace": [],
      "imports": {
        "@std/testing/bdd": "jsr:@std/testing@1.0.19/bdd",
        "@std/testing/time": "jsr:@std/testing@1.0.20/time"
      }
    }`
    expect(() => buildPackageJson(rootConfig, new Map())).toThrow(/conflict/i)
  })

  it("throws on invalid npm or jsr specifiers", () => {
    for (
      const spec of [
        "npm:@scope-only",
        "npm:",
        "jsr:unscoped@1.0.0",
        "jsr:@scope-only",
        "jsr:",
      ]
    ) {
      const rootConfig = JSON.stringify({ workspace: [], imports: { x: spec } })
      expect(() => buildPackageJson(rootConfig, new Map()), spec).toThrow(/invalid/i)
    }
  })

  it("throws on unpinned or missing versions", () => {
    for (
      const spec of [
        "npm:arktype@^2.2.3",
        "npm:arktype@~2.2.3",
        "npm:arktype@*",
        "npm:arktype",
        "jsr:@std/path@^1.1.6",
        "jsr:@std/path@~1.1.6",
        "jsr:@std/path",
      ]
    ) {
      const rootConfig = JSON.stringify({ workspace: [], imports: { x: spec } })
      expect(() => buildPackageJson(rootConfig, new Map()), spec).toThrow(/pin/i)
    }
  })

  it("throws on unsupported specifier scheme", () => {
    const rootConfig = JSON.stringify({
      workspace: [],
      imports: { x: "https://example.com/x.ts" },
    })
    expect(() => buildPackageJson(rootConfig, new Map())).toThrow(/unsupported/i)
  })

  it("passes checkPackageJson when in sync and rejects missing or stale package.json", async () => {
    const repo = fakeFiles({
      "deno.jsonc":
        `{ "workspace": ["./email", "./absent"], "imports": { "arktype": "npm:arktype@2.2.3" } }\n`,
      "email/deno.json": `{ "name": "@spy4x/email", "version": "1.0.0", ` +
        `"imports": { "nodemailer": "npm:nodemailer@10.6.1" } }\n`,
    })

    await expect(checkPackageJson(FAKE_ROOT, repo.port)).rejects.toThrow(/missing/i)

    const generated = await generatePackageJsonText(FAKE_ROOT, repo.port)
    repo.files.set("package.json", generated)
    await expect(checkPackageJson(FAKE_ROOT, repo.port)).resolves.toBeUndefined()

    repo.files.set("package.json", `{"name":"stale"}\n`)
    await expect(checkPackageJson(FAKE_ROOT, repo.port)).rejects.toThrow(/out of sync/i)
  })
})
