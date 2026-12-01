import { describe, it } from "@std/testing/bdd"
import { expect } from "@std/expect"
import { type EnvReader as PlatformEnvReader, processEnv } from "@spy4x/platform/server/process"
import {
  createEnvReader,
  type EnvReader,
  MissingEnvError,
  readEnvVar,
  readOptionalEnvVar,
  systemEnv,
} from "./env.ts"

describe("systemEnv", () => {
  it("treats a blank real environment variable as unset, not as a set-but-blank value", () => {
    // A uniquely named variable: the unit tier's --allow-env is unscoped here, but this must not
    // read or clobber anything a real deployment already set.
    const name = "TS_LIBS_SERVER_CONFIG_ENV_TEST_BLANK_VARIABLE"
    Deno.env.set(name, "")
    try {
      expect(systemEnv.get(name)).toBeUndefined()
    } finally {
      Deno.env.delete(name)
    }
  })

  it("returns the value of a real, non-blank environment variable", () => {
    const name = "TS_LIBS_SERVER_CONFIG_ENV_TEST_SET_VARIABLE"
    Deno.env.set(name, "a-real-value")
    try {
      expect(systemEnv.get(name)).toBe("a-real-value")
    } finally {
      Deno.env.delete(name)
    }
  })

  it("reads Deno.env when the runtime has both Deno and process, as Deno 2 does", () => {
    const value = withGlobals({
      Deno: { env: { get: (name: string) => `deno:${name}` } },
      process: { env: { NAME: "process" } },
    }, () => systemEnv.get("NAME"))
    expect(value).toBe("deno:NAME")
  })

  it("reads process.env on a runtime without Deno, as Node and Bun are", () => {
    const value = withGlobals({
      Deno: undefined,
      process: { env: { NAME: "process" } },
    }, () => systemEnv.get("NAME"))
    expect(value).toBe("process")
  })
})

/**
 * Runs `fn` with the named globals replaced, `undefined` removing one, and restores every one
 * before returning, even when `fn` throws.
 */
function withGlobals<T>(globals: Record<string, unknown>, fn: () => T): T {
  const saved = Object.keys(globals).map((name) =>
    [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const
  )
  for (const [name, value] of Object.entries(globals)) {
    if (value === undefined) delete (globalThis as Record<string, unknown>)[name]
    else Object.defineProperty(globalThis, name, { value, configurable: true })
  }
  try {
    return fn()
  } finally {
    for (const [name, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor)
    }
  }
}

describe("createEnvReader", () => {
  it("returns the value of a set variable", () => {
    const env = createEnvReader({ NAME: "value" })

    expect(env.get("NAME")).toBe("value")
  })

  it("returns undefined for a variable that was never set", () => {
    const env = createEnvReader({})

    expect(env.get("MISSING")).toBeUndefined()
  })

  it("treats an empty string the same as an unset variable", () => {
    const env = createEnvReader({ BLANK: "" })

    expect(env.get("BLANK")).toBeUndefined()
  })
})

describe("readEnvVar", () => {
  it("returns the value when the variable is set", () => {
    const env = createEnvReader({ NAME: "value" })

    expect(readEnvVar(env, "NAME")).toBe("value")
  })

  it("throws MissingEnvError, naming the variable, when it is unset", () => {
    const env = createEnvReader({})

    expect(() => readEnvVar(env, "SECRET_TOKEN")).toThrow(MissingEnvError)
    try {
      readEnvVar(env, "SECRET_TOKEN")
      throw new Error("expected readEnvVar to throw")
    } catch (error) {
      expect(error).toBeInstanceOf(MissingEnvError)
      expect((error as Error).message).toContain("SECRET_TOKEN")
    }
  })

  it("throws MissingEnvError for a blank variable exactly as for an unset one", () => {
    const env = createEnvReader({ SECRET_TOKEN: "" })

    expect(() => readEnvVar(env, "SECRET_TOKEN")).toThrow(MissingEnvError)
  })

  it("returns an empty string for an unset optional variable instead of throwing", () => {
    const env = createEnvReader({})

    expect(readEnvVar(env, "OPTIONAL", { optional: true })).toBe("")
  })
})

describe("the config/env entry point", () => {
  it("imports nothing, so @spy4x/server/config/env pulls in no dependency", async () => {
    const source = await Deno.readTextFile(new URL("./env.ts", import.meta.url))
    expect(source.match(/\bfrom\s*["'`]/g)).toBeNull()
    expect(source.match(/^\s*import\b/gm)).toBeNull()
    expect(source.match(/\bimport\s*\(/g)).toBeNull()
  })
})

describe("readOptionalEnvVar", () => {
  it("returns undefined for a missing variable, where readEnvVar with optional returns an empty string", () => {
    const env = createEnvReader({})

    expect(readOptionalEnvVar(env, "MISSING")).toBeUndefined()
    expect(readEnvVar(env, "MISSING", { optional: true })).toBe("")
  })

  it("returns the value of a set variable", () => {
    expect(readOptionalEnvVar(createEnvReader({ NAME: "value" }), "NAME")).toBe("value")
  })

  it("returns undefined for a blank value from a reader that does not fold blanks itself", () => {
    const raw: EnvReader = { get: () => "" }

    expect(readOptionalEnvVar(raw, "NAME")).toBeUndefined()
  })
})

describe("systemEnv and the platform reader", () => {
  it("fits where the platform's EnvReader is expected, and reads the same value", () => {
    const name = "TS_LIBS_SERVER_CONFIG_ENV_TEST_PLATFORM_VARIABLE"
    Deno.env.set(name, "same")
    try {
      const readers: PlatformEnvReader[] = [systemEnv, processEnv]
      expect(readers.map((reader) => reader.get(name))).toEqual(["same", "same"])
    } finally {
      Deno.env.delete(name)
    }
  })
})
