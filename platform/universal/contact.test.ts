import { describe, it } from "@std/testing/bdd"
import { expect } from "@std/expect"
import { type } from "arktype"

import {
  CONTACT_KINDS,
  contactHref,
  contactJsonLd,
  type ContactKind,
  contactKind,
  contactText,
  contactValueProblem,
  contactValueProblemCode,
  normalizeContactValue,
} from "./contact.ts"

/** One valid value and two invalid ones per kind, as the form would hold them after normalising. */
const CASES: Record<ContactKind, { valid: string; invalid: [string, string] }> = {
  telegram: { valid: "my_shop", invalid: ["my shop", "shop"] },
  zalo: { valid: "0912345678", invalid: ["09123abc78", "1234"] },
  whatsapp: { valid: "84912345678", invalid: ["0912345678", "+84912345678"] },
  instagram: { valid: "my.shop_vn", invalid: ["my..shop", ".myshop"] },
  facebook: { valid: "myshop.vn", invalid: ["my_shop", "profile.php"] },
  phone: { valid: "+84912345678", invalid: ["+84 91234 abc", "12345"] },
  email: { valid: "hello@example.com", invalid: ["hello@", "hello example.com"] },
  url: {
    valid: "https://example.com/shop",
    invalid: ["http://example.com", "javascript:alert(1)"],
  },
}

describe("contactValueProblem", () => {
  for (const kind of CONTACT_KINDS) {
    it(`accepts a valid ${kind} value and refuses two invalid ones with a sentence`, () => {
      const { valid, invalid } = CASES[kind]
      expect(contactValueProblem(kind, valid)).toBeNull()
      for (const value of invalid) {
        const problem = contactValueProblem(kind, value)
        expect(problem).toMatch(/^Enter .+\.$/)
      }
    })
  }

  it("refuses a web page that carries a user name and password", () => {
    expect(contactValueProblem("url", "https://user:secret@example.com/")).not.toBeNull()
  })

  /** Each kind's English sentence, word for word, so no kind can borrow another's. */
  const SENTENCES: Record<ContactKind, string> = {
    telegram: "Enter a Telegram username: 5 to 32 letters, digits and underscores, such as " +
      "my_shop.",
    zalo: "Enter the phone number of the Zalo account, digits only, such as 0912345678.",
    whatsapp: "Enter the WhatsApp number with its country code, digits only, such as 84912345678.",
    instagram: "Enter an Instagram username: up to 30 letters, digits, periods and underscores.",
    facebook: "Enter a Facebook page username: 5 to 50 letters, digits and periods, such as " +
      "myshop.",
    phone: "Enter a phone number of 6 to 15 digits, with + and the country code if it has one, " +
      "such as +84912345678.",
    email: "Enter an email address, such as hello@example.com.",
    url: "Enter a full https:// link, such as https://example.com.",
  }

  for (const kind of CONTACT_KINDS) {
    it(`keeps the ${kind} sentence word for word`, () => {
      expect(contactValueProblem(kind, CASES[kind].invalid[0])).toBe(SENTENCES[kind])
    })
  }
})

describe("contactValueProblemCode", () => {
  for (const kind of CONTACT_KINDS) {
    it(`names the ${kind} rule a refused value breaks and answers null for a valid one`, () => {
      const { valid, invalid } = CASES[kind]
      expect(contactValueProblemCode(kind, valid)).toBeNull()
      for (const value of invalid) expect(contactValueProblemCode(kind, value)).toBe(kind)
    })
  }
})

describe("normalizeContactValue", () => {
  it("reduces a pasted profile link or an @handle to the username", () => {
    expect(normalizeContactValue("telegram", " https://t.me/my_shop ")).toBe("my_shop")
    expect(normalizeContactValue("telegram", "t.me/my_shop")).toBe("my_shop")
    expect(normalizeContactValue("telegram", "@my_shop")).toBe("my_shop")
    expect(normalizeContactValue("instagram", "https://www.instagram.com/my.shop/")).toBe("my.shop")
    expect(normalizeContactValue("facebook", "https://m.facebook.com/myshop.vn")).toBe("myshop.vn")
  })

  it("keeps an Instagram highlight or post link whole, so the user-name check refuses it", () => {
    for (const link of ["https://instagram.com/s/aGlnaGxpZ2h0", "instagram.com/p/C0abc/"]) {
      const value = normalizeContactValue("instagram", link)
      expect(value).toBe(link)
      expect(contactValueProblemCode("instagram", value)).toBe("instagram")
    }
  })

  it("reduces a Telegram preview link to the username", () => {
    expect(normalizeContactValue("telegram", "https://t.me/s/my_shop")).toBe("my_shop")
  })

  it("reduces a Zalo link whose number has encoded spaces to the digits", () => {
    expect(normalizeContactValue("zalo", "zalo.me/0912 345 678")).toBe("0912345678")
  })

  it("leaves a link to another host as typed, for the check to refuse", () => {
    const typed = "https://evil.example/my_shop"
    expect(normalizeContactValue("telegram", typed)).toBe(typed)
    expect(contactValueProblem("telegram", typed)).not.toBeNull()
  })

  it("strips a phone number's separators, and the + of a Zalo or WhatsApp number", () => {
    expect(normalizeContactValue("phone", "+84 (91) 234-56.78")).toBe("+84912345678")
    expect(normalizeContactValue("zalo", "091 234 5678")).toBe("0912345678")
    expect(normalizeContactValue("zalo", "+84 912 345 678")).toBe("84912345678")
    expect(normalizeContactValue("whatsapp", "+84 912 345 678")).toBe("84912345678")
    expect(normalizeContactValue("zalo", "https://zalo.me/0912345678")).toBe("0912345678")
  })

  it("lowercases an e-mail address and keeps a value it cannot read", () => {
    expect(normalizeContactValue("email", " Hello@Example.com ")).toBe("hello@example.com")
    expect(normalizeContactValue("email", "not an address")).toBe("not an address")
  })
})

describe("contactText", () => {
  it("writes a handle as the channel and @handle, with one @", () => {
    expect(contactText("telegram", "vishop_hn")).toBe("Telegram @vishop_hn")
    expect(contactText("instagram", "my.shop")).toBe("Instagram @my.shop")
  })

  it("keeps the channel, a colon and the value for a messenger number or a page", () => {
    expect(contactText("zalo", "0912345678")).toBe("Zalo: 0912345678")
    expect(contactText("whatsapp", "84912345678")).toBe("WhatsApp: 84912345678")
    expect(contactText("facebook", "myshop")).toBe("Facebook: myshop")
  })

  it("shows a phone number or an address as it is, and a web address as its host", () => {
    expect(contactText("phone", "+84912345678")).toBe("+84912345678")
    expect(contactText("email", "hello@example.com")).toBe("hello@example.com")
    expect(contactText("url", "https://shop.example.com:8443/order")).toBe("shop.example.com:8443")
  })

  it("shows a label instead, and treats an empty or missing label as none", () => {
    expect(contactText("telegram", "my_shop", "Order on Telegram")).toBe("Order on Telegram")
    expect(contactText("telegram", "my_shop", "")).toBe("Telegram @my_shop")
    expect(contactText("telegram", "my_shop", null)).toBe("Telegram @my_shop")
  })

  it("throws on a web address it cannot read", () => {
    expect(() => contactText("url", "not a url")).toThrow(TypeError)
  })
})

describe("contactHref", () => {
  it("builds each kind's link", () => {
    expect(contactHref("telegram", "my_shop")).toBe("https://t.me/my_shop")
    expect(contactHref("zalo", "0912345678")).toBe("https://zalo.me/0912345678")
    expect(contactHref("whatsapp", "84912345678")).toBe("https://wa.me/84912345678")
    expect(contactHref("instagram", "my.shop")).toBe("https://www.instagram.com/my.shop/")
    expect(contactHref("facebook", "myshop.vn")).toBe("https://www.facebook.com/myshop.vn")
    expect(contactHref("phone", "+84912345678")).toBe("tel:+84912345678")
    expect(contactHref("email", "hello@example.com")).toBe("mailto:hello@example.com")
    expect(contactHref("url", "https://Example.com")).toBe("https://example.com/")
  })

  it("percent-encodes ?, #, & and % in an e-mail address, so the link adds no header", () => {
    expect(contactHref("email", "a?cc=x@example.com")).toBe("mailto:a%3Fcc%3Dx@example.com")
    expect(contactHref("email", "a%b#c&d@example.com")).toBe("mailto:a%25b%23c%26d@example.com")
  })

  it("percent-encodes every character RFC 6068 refuses unencoded in the local part", () => {
    expect(contactHref("email", "a/b={c}|d^e`f@example.com"))
      .toBe("mailto:a%2Fb%3D%7Bc%7D%7Cd%5Ee%60f@example.com")
  })

  it("throws rather than build a javascript: or credential-bearing link", () => {
    expect(() => contactHref("url", "javascript:alert(1)")).toThrow(TypeError)
    expect(() => contactHref("url", "https://user:secret@example.com/")).toThrow(TypeError)
    expect(() => contactHref("telegram", "x/../../evil")).toThrow(TypeError)
  })
})

describe("contactJsonLd", () => {
  it("puts profiles into sameAs and phone, Zalo, WhatsApp and e-mail only into contact points", () => {
    const answer = contactJsonLd([
      { kind: "telegram", value: "my_shop" },
      { kind: "zalo", value: "0912345678" },
      { kind: "phone", value: "+84912345678" },
      { kind: "email", value: "hello@example.com" },
      { kind: "whatsapp", value: "84912345678" },
      { kind: "instagram", value: "my.shop" },
      { kind: "url", value: "https://example.com/" },
      { kind: "telegram", value: "my_shop" },
    ])
    expect(answer.sameAs).toEqual([
      "https://t.me/my_shop",
      "https://www.instagram.com/my.shop/",
      "https://example.com/",
    ])
    expect(answer.telephone).toBe("+84912345678")
    expect(answer.email).toBe("hello@example.com")
    expect(answer.contactPoint).toEqual([
      {
        "@type": "ContactPoint",
        contactType: "customer service",
        name: "Zalo",
        telephone: "0912345678",
        url: "https://zalo.me/0912345678",
      },
      {
        "@type": "ContactPoint",
        contactType: "customer service",
        name: "Phone",
        telephone: "+84912345678",
      },
      {
        "@type": "ContactPoint",
        contactType: "customer service",
        name: "Email",
        email: "hello@example.com",
      },
      {
        "@type": "ContactPoint",
        contactType: "customer service",
        name: "WhatsApp",
        telephone: "+84912345678",
        url: "https://wa.me/84912345678",
      },
    ])
  })

  it("answers no keys for no links", () => {
    expect(contactJsonLd([])).toEqual({})
  })

  it("throws on a link whose value is not valid for its kind", () => {
    expect(() => contactJsonLd([{ kind: "email", value: "nope" }])).toThrow(TypeError)
  })
})

describe("contactKind", () => {
  it("accepts every kind and refuses any other word", () => {
    for (const kind of CONTACT_KINDS) expect(contactKind(kind)).toBe(kind)
    expect(contactKind("skype")).toBeInstanceOf(type.errors)
  })
})
