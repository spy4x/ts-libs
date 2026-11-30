import { expect } from "@std/expect"
import { mailboxOf } from "./mailbox.ts"

Deno.test("cuts the plus-tag at the first plus, so two tags reach one inbox", () => {
  expect(mailboxOf("jane+a+1@example.com")).toBe("jane@example.com")
  expect(mailboxOf("jane+a+2@example.com")).toBe("jane@example.com")
})
