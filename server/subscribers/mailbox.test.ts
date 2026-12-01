import { expect } from "@std/expect"
import { mailboxOf } from "./mailbox.ts"

Deno.test("cuts the plus-tag at the first plus, so two tags reach one inbox", () => {
  expect(mailboxOf("jane+a+1@example.com")).toBe("jane@example.com")
  expect(mailboxOf("jane+a+2@example.com")).toBe("jane@example.com")
})

Deno.test("keeps the whole local part when a plus-tag cut would leave it empty", () => {
  expect(mailboxOf("+a@example.com")).toBe("+a@example.com")
})

Deno.test("reads a Fastmail subdomain address as the inbox it reaches", () => {
  expect(mailboxOf("news@jane.fastmail.com")).toBe("jane@fastmail.com")
  expect(mailboxOf("shop@jane.fastmail.com")).toBe("jane@fastmail.com")
  expect(mailboxOf("news@jane.fastmail.fm")).toBe("jane@fastmail.fm")
})

Deno.test("leaves a nested Fastmail subdomain alone, since Fastmail delivers one level only", () => {
  expect(mailboxOf("news@a.jane.fastmail.com")).toBe("news@a.jane.fastmail.com")
})

Deno.test("leaves subdomains of other domains alone", () => {
  expect(mailboxOf("news@jane.example.com")).toBe("news@jane.example.com")
})

Deno.test("cuts a Yahoo disposable address at the first hyphen", () => {
  expect(mailboxOf("nick-shop@yahoo.com")).toBe("nick@yahoo.com")
  expect(mailboxOf("nick-news-1@yahoo.com")).toBe("nick@yahoo.com")
})

Deno.test("keeps hyphens in the local part on domains other than Yahoo", () => {
  expect(mailboxOf("mary-jane@example.com")).toBe("mary-jane@example.com")
})

Deno.test("keeps the whole Yahoo local part when the hyphen cut would leave it empty", () => {
  expect(mailboxOf("-shop@yahoo.com")).toBe("-shop@yahoo.com")
})

Deno.test("drops Gmail dots and reads googlemail.com as gmail.com", () => {
  expect(mailboxOf("j.ane+news@googlemail.com")).toBe("jane@gmail.com")
})
