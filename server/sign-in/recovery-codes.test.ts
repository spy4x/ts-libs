import { expect } from "@std/expect"
import { describe, it } from "@std/testing/bdd"
import { generateRecoveryCodes, hashRecoveryCode } from "./recovery-codes.ts"

const CODE = "ABCD-EFGH-IJKL-MN27"
// printf 'spy4x.recovery-code.v1\n42\nABCDEFGHIJKLMN27' | sha256sum
const HASH = "4bf231c95d0aadee78b6bc916aa88bbb35065ca07ad2f665083f851cc1649142"

describe("generateRecoveryCodes", () => {
  it("makes ten different codes of four groups of four base32 characters", async () => {
    const { codes } = await generateRecoveryCodes("42")
    expect(new Set(codes).size).toBe(10)
    for (const code of codes) expect(code).toMatch(/^[A-Z2-7]{4}(-[A-Z2-7]{4}){3}$/)
  })

  it("puts the hash of each code at the code's own index", async () => {
    const { codes, hashes } = await generateRecoveryCodes("42", 3)
    expect(hashes).toHaveLength(3)
    for (const [i, code] of codes.entries()) {
      expect(hashes[i]).toBe(await hashRecoveryCode("42", code))
    }
  })

  it("makes from 1 to 100 codes and refuses any other count", async () => {
    expect((await generateRecoveryCodes("42", 1)).codes).toHaveLength(1)
    expect((await generateRecoveryCodes("42", 100)).codes).toHaveLength(100)
    for (const count of [0, -1, 1.5, NaN, Infinity, 101]) {
      await expect(generateRecoveryCodes("42", count)).rejects.toThrow(RangeError)
    }
  })

  it("refuses an empty subject", async () => {
    await expect(generateRecoveryCodes("")).rejects.toThrow(TypeError)
  })
})

describe("hashRecoveryCode", () => {
  it("gives the same SHA-256 in every release, so stored hashes keep working", async () => {
    expect(await hashRecoveryCode("42", CODE)).toBe(HASH)
  })

  it("ignores case, whitespace and dashes", async () => {
    for (
      const typed of [
        "abcd-efgh-ijkl-mn27",
        "ABCDEFGHIJKLMN27",
        "  abcd efgh\tijkl\u00a0mn27\n",
        "a-b-c-d--efghijklmn27-",
      ]
    ) {
      expect(await hashRecoveryCode("42", typed)).toBe(HASH)
    }
  })

  it("gives another hash for another subject", async () => {
    expect(await hashRecoveryCode("43", CODE)).not.toBe(await hashRecoveryCode("42", CODE))
  })

  it("answers null for text that cannot be a code", async () => {
    for (
      const typed of [
        "",
        "----",
        "ABCDEFGHIJKLMN2",
        "ABCDEFGHIJKLMN277",
        "ABCDEFGHIJKLMN20", // 0, 1, 8 and 9 are not base32
        "ABCDEFGHIJKLMN2=",
        "ABCDEFGH_IJKLMN27",
        "ABCDEFGHıJKLMN27", // dotless i upper-cases to I
        "ABCDEFGHIJKLMNſ7", // long s upper-cases to S
        "АBCDEFGHIJKLMN27", // Cyrillic A
        "ＡBCDEFGHIJKLMN27", // full-width A
      ]
    ) {
      expect(await hashRecoveryCode("42", typed)).toBeNull()
    }
  })

  it("answers null for typed text over 64 characters, even around a valid code", async () => {
    expect(await hashRecoveryCode("42", CODE.padEnd(64))).toBe(HASH)
    expect(await hashRecoveryCode("42", CODE.padEnd(65))).toBeNull()
  })

  it("refuses an empty subject", async () => {
    await expect(hashRecoveryCode("", CODE)).rejects.toThrow(TypeError)
    await expect(hashRecoveryCode("", "not a code")).rejects.toThrow(TypeError)
  })
})
