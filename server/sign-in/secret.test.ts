import { assertEquals, assertThrows } from "@std/assert"
import { requireSecret } from "./secret.ts"

const minimum = "!" + "a".repeat(29) + " ~"

Deno.test("requireSecret rejects invalid configuration with only the option name and rule", () => {
  const invalid = [
    undefined,
    42,
    " ".repeat(32),
    ` ${minimum.slice(1)} `,
    `a\0${minimum}`,
    `aé${minimum}`,
  ]
  for (const value of invalid) {
    for (const name of ["pepper", "secret"]) {
      const error = assertThrows(() => requireSecret(name, value), TypeError)
      assertEquals(error.message, `${name} must be a string of at least 32 characters`)
    }
  }
})

Deno.test("requireSecret preserves printable secrets and their surrounding whitespace", () => {
  for (const value of [minimum, `\t${minimum}!\n`]) {
    assertEquals(requireSecret("pepper", value), value)
  }
})
