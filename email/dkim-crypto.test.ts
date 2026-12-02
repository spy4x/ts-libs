// Behaviour tests for the base64url rule the RSA modulus check decodes a JWK `n` with.

import { assertEquals, assertThrows } from "@std/assert"
import { base64UrlDecode } from "./dkim-crypto.ts"
import { DkimParseError } from "./dkim-types.ts"

Deno.test("decodes base64url without padding, as JWK writes it", () => {
  assertEquals(base64UrlDecode("_-8"), new Uint8Array([0xff, 0xef]))
  assertEquals(base64UrlDecode("YQ"), new Uint8Array([0x61]))
})

Deno.test("decodes base64url with full or single padding", () => {
  assertEquals(base64UrlDecode("_-8="), new Uint8Array([0xff, 0xef]))
  assertEquals(base64UrlDecode("YQ=="), new Uint8Array([0x61]))
  assertEquals(base64UrlDecode("YQ="), new Uint8Array([0x61]))
})

Deno.test("refuses base64url that cannot be decoded", () => {
  assertThrows(() => base64UrlDecode("Y"), DkimParseError, "value is not valid base64url")
  assertThrows(() => base64UrlDecode("YQ==="), DkimParseError, "value is not valid base64url")
})
