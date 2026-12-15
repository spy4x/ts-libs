/**
 * The age64 format and the pure, disk-free half of the module: parsing an env file, encrypting or
 * decrypting one value, and re-rendering a file so an unchanged value keeps its exact ciphertext.
 *
 * `KEY=age64:<base64 of an age ciphertext>` — each value is encrypted on its own, so an unchanged
 * value produces the exact same ciphertext on a re-run (no diff noise in git) and a changed value
 * touches only its own line.
 *
 It supports `export KEY=` lines and rejects unsupported syntax instead of silently mangling it.
 * The cryptography runs in-process: this module calls `jsr:@age/age-encryption` (typage) in-process, so no `--allow-run` is
 * needed anywhere in the module or its callers.
 */

import { Decrypter, Encrypter, generateIdentity, identityToRecipient } from "@age/age-encryption"
import { decodeBase64, encodeBase64 } from "@std/encoding"
import { dirname, isAbsolute, join } from "@std/path"

/** Prefix every encrypted value carries: `KEY=age64:<base64>`. */
export const AGE64_PREFIX = "age64:"

/** True when `value` is an `age64:...` ciphertext rather than plaintext. */
export function isAge64Value(value: string): boolean {
  return value.startsWith(AGE64_PREFIX)
}

/**
 * One `KEY=value` (or `export KEY=value`) assignment. `prefix` is everything up to and including
 * the `=`, kept verbatim so re-rendering never has to guess the original spacing or the `export `
 * keyword back into place.
 */
export interface EnvAssignment {
  /** Text before the value, verbatim — e.g. `FOO=` or `export FOO=`. */
  prefix: string
  /** The variable's name. */
  key: string
  /** Text after `=`, verbatim — including any `age64:` prefix or surrounding quotes. */
  value: string
}

/** One line of a parsed env file. Only an assignment line carries `assignment`. */
export interface EnvEntry {
  /** The original source line, verbatim (no trailing newline). */
  raw: string
  /** The parsed assignment, when the line is one. */
  assignment?: EnvAssignment
}

// Split on the FIRST `=`, exactly like rostok's `line.indexOf("=")` — not restricted to a
// shell-identifier key, so a `.env.age` rostok produced (rostok never validated the key's
// character set) still parses here. `export ` is recognised and kept in `prefix` verbatim (for a
// byte-identical re-render) but stripped from the reported `key`.
const EXPORT_PREFIX = /^\s*export\s+/

// A key must look like this AFTER `export ` is stripped and the result trimmed: rostok-style
// `my-key` and `a.b` still match, but a base64 continuation line of an unquoted multi-line value
// (which can contain `+`, `/`, digits and letters) does not, because `+` and `/` aren't in this
// set. Otherwise such a continuation line would become a "key" whose "value" is encrypted while the
// key itself, a fragment of the secret, stays plaintext.
const KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_.-]*$/

/** Appended to every {@link UnsupportedEnvSyntaxError}: the lines a caller may write instead. */
const SUPPORTED_FORMS =
  `Supported: KEY=value, KEY="value" or KEY='value', each optionally followed by " # comment", ` +
  `and whole-line # comments`

/**
 * Thrown by {@link parseEnvFile} on anything it can't safely round-trip. `reason` is always one
 * of a FIXED set of phrases below, never the line's own text — a rejected line is exactly the
 * shape most likely to be a secret (a multi-line PEM block's continuation, a stray
 * `STRIPE_KEY=sk_live_...` with odd spacing), and an error message is a place secrets leak: it
 * reaches stderr, CI logs, and any error-reporting service a caller has wired up.
 */
export class UnsupportedEnvSyntaxError extends Error {
  /** An error naming the line number and a fixed reason, never the line's text. */
  constructor(
    line: number,
    reason: "no '=' found" | "unterminated quote" | "invalid key name" | "carriage return",
    path?: string,
  ) {
    super(
      `${
        path ? `${path}: ` : ""
      }unsupported env syntax at line ${line}: ${reason}. ${SUPPORTED_FORMS}`,
    )
    this.name = "UnsupportedEnvSyntaxError"
  }
}

/** Thrown by {@link parseEnvFile} when the content uses CRLF line endings. */
export class CrlfNotSupportedError extends Error {
  /** An error naming the file, when `path` is given. */
  constructor(path?: string) {
    super(
      `CRLF line endings are not supported${
        path ? ` (${path})` : ""
      } — convert the file to LF before encrypting or decrypting it`,
    )
    this.name = "CrlfNotSupportedError"
  }
}

/**
 * Parse an env file's content into entries. Comments and blank lines pass through verbatim
 * (`raw` only); any other line is split on its FIRST `=` into a key and a value — like rostok's
 * `line.indexOf("=")`, so a `.env.age` rostok produced still parses (rostok never restricted a
 * key's character set; `my-key=value` and `a.b=value` are valid lines here too, matched by
 * {@link KEY_PATTERN}). Three shapes are rejected, each with {@link UnsupportedEnvSyntaxError}:
 *
 * - **No `=` at all** — most commonly a continuation of a multi-line value, which neither source
 *   repo's format supports. Rejecting it is a deliberate change from rostok's permissive parser,
 *   which passed such a line through unchanged (`cli/age.ts:240-244`), quietly mangling the value
 *   instead of rejecting it.
 * - **A value that opens a quote (`"` or `'`) and doesn't close it on the SAME line** — an
 *   unterminated quote is the other shape a multi-line value's first line takes, and a naive
 *   first-`=`-split parser would otherwise treat the SECOND line of that same value as an
 *   unrelated new assignment (see the next point for why that's dangerous, not just wrong).
 * - **A key that doesn't match `^[A-Za-z_][A-Za-z0-9_.-]*$`** (after stripping an `export `
 *   prefix) — this is what closes the actual security hole the key-charset relaxation above
 *   opened: a continuation line of an UNQUOTED multi-line value can itself contain `=` (base64
 *   padding, most commonly), and without this check the first-`=` split would read the text
 *   before that `=` as a "key" and encrypt only the text after it — leaving the REST of the secret
 *   sitting in `.env.age` in PLAINTEXT, as what looks like an ordinary key name. The character set
 *   still accepts every rostok-produced key (hyphens, dots) but excludes `+` and `/`, which is
 *   what a base64 fragment needs to slip through. A continuation line that happens to be made of
 *   ONLY letters and digits (no `+`, `/`, `=`) still isn't caught by this check — that shape was
 *   never valid dotenv and remains the caller's problem.
 *
 * `export KEY=value` is recognised: the keyword stays in `prefix` (so a re-render keeps it) but is
 * stripped from the reported `key` before the character-set check above runs against it.
 *
 * CRLF is rejected outright with {@link CrlfNotSupportedError}: neither source handled it, and
 * silently keeping or stripping `\r` would risk corrupting a value that legitimately ends in one.
 */
export function parseEnvFile(content: string, path?: string): EnvEntry[] {
  if (content.includes("\r\n")) throw new CrlfNotSupportedError(path)
  const lines = content.split("\n")
  const entries: EnvEntry[] = []
  lines.forEach((line, index) => {
    if (line.includes("\r")) throw new UnsupportedEnvSyntaxError(index + 1, "carriage return", path)
    const trimmed = line.trim()
    if (trimmed === "" || trimmed.startsWith("#")) {
      entries.push({ raw: line })
      return
    }
    const eqIndex = line.indexOf("=")
    if (eqIndex === -1) throw new UnsupportedEnvSyntaxError(index + 1, "no '=' found", path)
    const prefix = line.slice(0, eqIndex + 1)
    const value = line.slice(eqIndex + 1)

    const quoted = value.trim()
    const quote = quoted[0]
    if (
      (quote === `"` || quote === "'") &&
      (quoted.length < 2 || !(quoted.endsWith(quote) || commentAfterQuote(quoted)))
    ) {
      throw new UnsupportedEnvSyntaxError(index + 1, "unterminated quote", path)
    }

    const key = prefix.slice(0, -1).replace(EXPORT_PREFIX, "").trim()
    if (!KEY_PATTERN.test(key)) {
      throw new UnsupportedEnvSyntaxError(index + 1, "invalid key name", path)
    }

    entries.push({ raw: line, assignment: { prefix, key, value } })
  })
  return entries
}

/**
 * For a trimmed value that opens a quote: the text after the FIRST closing quote of the same kind,
 * when it is only whitespace and a `# comment` (Docker Compose accepts `KEY="a # b" # note`);
 * otherwise `undefined`.
 */
function commentAfterQuote(quoted: string): string | undefined {
  const close = quoted.indexOf(quoted[0], 1)
  if (close === -1) return undefined
  const rest = quoted.slice(close + 1)
  return /^\s+#/.test(rest) ? rest : undefined
}

/**
 * Applies Docker Compose's value rules to the raw text after `=` (an {@link EnvAssignment}'s
 * `value`): surrounding quotes are removed and a ` # comment` after a closing quote is dropped;
 * an unquoted value ends before ` #` (a space, then `#`), while a `#` after anything else stays
 * (`abc#def`). Escape sequences and `${VAR}` expansion are NOT applied: the text is kept as written.
 */
export function decodeEnvValue(raw: string): string {
  const value = raw.trim()
  const quote = value[0]
  if (quote === `"` || quote === "'") {
    if (commentAfterQuote(value) !== undefined) return value.slice(1, value.indexOf(quote, 1))
    if (value.length >= 2 && value.endsWith(quote)) return value.slice(1, -1)
  }
  const comment = value.indexOf(" #")
  return comment === -1 ? value : value.slice(0, comment).trimEnd()
}

/**
 * Parses env-file content into `{ KEY: value }` with {@link decodeEnvValue} applied; a later line
 * wins over an earlier one. `path` only names the file in an error.
 *
 * @throws {UnsupportedEnvSyntaxError} On a line outside the supported forms.
 */
export function parseEnvValues(content: string, path?: string): Record<string, string> {
  const values: Record<string, string> = {}
  for (const entry of parseEnvFile(content, path)) {
    if (entry.assignment) values[entry.assignment.key] = decodeEnvValue(entry.assignment.value)
  }
  return values
}

/** Encrypt one value for `recipient` (an `age1...` string). Returns `age64:<base64>`. */
export async function encryptValue(value: string, recipient: string): Promise<string> {
  const encrypter = new Encrypter()
  encrypter.addRecipient(recipient)
  const ciphertext = await encrypter.encrypt(value)
  return AGE64_PREFIX + encodeBase64(ciphertext)
}

/** Decrypt an `age64:<base64>` value with `identity` (an `AGE-SECRET-KEY-1...` string). */
export async function decryptValue(age64Value: string, identity: string): Promise<string> {
  if (!isAge64Value(age64Value)) {
    throw new Error(`not an age64 value — no '${AGE64_PREFIX}' prefix`)
  }
  const ciphertext = decodeBase64(age64Value.slice(AGE64_PREFIX.length))
  const decrypter = new Decrypter()
  try {
    decrypter.addIdentity(identity)
  } catch {
    // The age library's message quotes the whole identity line; in CI that publishes a private
    // key the secret mask misses, because it is damaged. No `cause` either: it would print too.
    throw new Error(`the age identity does not parse — the AGE-SECRET-KEY-1 line is damaged`)
  }
  return await decrypter.decrypt(ciphertext, "text")
}

/** A freshly generated identity and its recipient, in `age-keygen`'s own key-file format. */
export interface GeneratedAgeKey {
  identity: string
  recipient: string
  /** `key.txt` content: a `# created`/`# public key` comment pair, then the identity. */
  keyFileContent: string
}

/** Generate a new X25519 identity, formatted the way `age-keygen -o key.txt` would write it. */
export async function generateIdentityKeyFile(): Promise<GeneratedAgeKey> {
  const identity = await generateIdentity()
  const recipient = await identityToRecipient(identity)
  const keyFileContent = `# created: ${new Date().toISOString()}\n` +
    `# public key: ${recipient}\n` +
    `${identity}\n`
  return { identity, recipient, keyFileContent }
}

/** Parse the `AGE-SECRET-KEY-1...` identity line out of a `key.txt`'s content. */
export function parseIdentity(keyFileContent: string): string {
  const identity = keyFileContent.split("\n").map((line) => line.trim()).find((line) =>
    line.startsWith("AGE-SECRET-KEY-1") && !line.startsWith("#")
  )
  if (!identity) throw new Error("no AGE-SECRET-KEY-1... line found in key file")
  return identity
}

/** Parse the `# public key: age1...` recipient comment out of a `key.txt`'s content. */
export function parsePublicKey(keyFileContent: string): string {
  const match = keyFileContent.match(/^#\s*public key:\s*(\S+)\s*$/m)
  if (!match) throw new Error("no '# public key: age1...' line found in key file")
  return match[1]
}

/**
 * Find the git common directory for `cwd` by reading `.git` and, in a linked worktree, the
 * `commondir` file next to it — never by running `git` or reading a `GIT_*` environment variable.
 * Returns the MAIN checkout's root (the directory that holds its `.git`), or `undefined` when
 * `cwd` has no `.git` at all, or already IS the main checkout (its own `.git` is a directory, not a
 * worktree pointer file), or the pointer/`commondir` files don't parse.
 *
 * This closes the poisoned-environment case by construction rather than by a guard:
 * there is no `Deno.env.get` call anywhere in this function for a `GIT_DIR` (or similar) to
 * poison — a parent process exporting one has nothing to affect here.
 */
export function findGitCommonRoot(cwd: string): string | undefined {
  const gitPath = join(cwd, ".git")
  let info: Deno.FileInfo
  try {
    info = Deno.lstatSync(gitPath)
  } catch {
    return undefined
  }
  if (!info.isFile) return undefined // a directory here means cwd is already the main checkout

  const pointer = Deno.readTextFileSync(gitPath)
  const gitDirMatch = pointer.match(/^gitdir:\s*(.+?)\s*$/m)
  if (!gitDirMatch) return undefined
  const gitDir = isAbsolute(gitDirMatch[1]) ? gitDirMatch[1] : join(cwd, gitDirMatch[1])

  let commonDirContent: string
  try {
    commonDirContent = Deno.readTextFileSync(join(gitDir, "commondir")).trim()
  } catch {
    return undefined
  }
  const commonGitDir = isAbsolute(commonDirContent)
    ? commonDirContent
    : join(gitDir, commonDirContent)
  return dirname(commonGitDir)
}

/**
 * Resolve the `.age/key.txt` this `cwd` should use: `<cwd>/.age/key.txt` when it exists, otherwise
 * the main checkout's, found via {@link findGitCommonRoot}, otherwise `<cwd>/.age/key.txt` again
 * (a path that may not exist — callers find out by reading it).
 */
export function resolveKeyFile(cwd: string): string {
  const local = join(cwd, ".age", "key.txt")
  try {
    if (Deno.statSync(local).isFile) return local
  } catch { /* fall through to the git-common-dir lookup */ }

  const mainRoot = findGitCommonRoot(cwd)
  if (mainRoot !== undefined) return join(mainRoot, ".age", "key.txt")
  return local
}

/** One occurrence of a key's value in a previously encrypted file. */
interface PreviousOccurrence {
  ciphertext?: string
  plaintext: string
}

/**
 * Index a `.env.age`'s content by key, occurrence by occurrence (not just by key) — a `.env` may
 * legitimately define the same key twice, and a plain key → value map would keep only the last one,
 * so every earlier occurrence would compare unequal and get re-encrypted on every run.
 *
 * An occurrence that was NOT age64 ciphertext (a plaintext value that leaked into `.env.age`
 * somehow) is still indexed, positionally, but with no `ciphertext` — {@link renderEncryptedFile}
 * never reuses it, so a plaintext secret in `.env.age` is healed into real ciphertext on the very
 * next encrypt rather than being carried forward forever.
 */
export async function indexEncryptedFile(
  content: string,
  decrypt: (value: string) => Promise<string>,
): Promise<Map<string, PreviousOccurrence[]>> {
  const byKey = new Map<string, PreviousOccurrence[]>()
  for (const entry of parseEnvFile(content)) {
    if (!entry.assignment) continue
    const { key, value } = entry.assignment
    const occurrences = byKey.get(key) ?? []
    occurrences.push({
      ciphertext: isAge64Value(value) ? value : undefined,
      plaintext: isAge64Value(value) ? await decrypt(value) : value,
    })
    byKey.set(key, occurrences)
  }
  return byKey
}

/**
 * Render a `.env`'s content as its encrypted `.env.age` form, reusing `previous`'s ciphertext
 * byte-for-byte for every value that hasn't changed (so a re-encrypt of an unchanged file produces
 * no git diff), and encrypting anything new or changed.
 */
export async function renderEncryptedFile(
  content: string,
  previous: Map<string, PreviousOccurrence[]>,
  encrypt: (value: string) => Promise<string>,
): Promise<string> {
  const counts = new Map<string, number>()
  const lines: string[] = []
  for (const entry of parseEnvFile(content)) {
    if (!entry.assignment) {
      lines.push(entry.raw)
      continue
    }
    const { prefix, key, value } = entry.assignment
    const occurrence = counts.get(key) ?? 0
    counts.set(key, occurrence + 1)
    const old = previous.get(key)?.[occurrence]
    const reuse = old?.ciphertext !== undefined && old.plaintext === value
    lines.push(prefix + (reuse ? old.ciphertext! : await encrypt(value)))
  }
  return lines.join("\n").replace(/\n*$/, "") + "\n"
}

/**
 * Render a `.env.age`'s content as its decrypted `.env` form. Throws if any assignment's value is
 * not age64 ciphertext — a plaintext value inside a committed `.env.age` is a sign the file was
 * hand-edited or corrupted, and silently passing it through would hide that.
 *
 * Also throws if a decrypted value itself contains `\n` or `\r`: written verbatim, either would
 * inject one or more extra lines into the plaintext `.env` — a line that a later parse could read
 * back as an unrelated assignment or comment. Neither source repo guarded against this; nothing
 * stops a ciphertext (however it got there) from decrypting to a value that isn't safe to place on
 * a single line, so this module never writes one out.
 */
export async function renderDecryptedFile(
  content: string,
  decrypt: (value: string) => Promise<string>,
): Promise<string> {
  const lines: string[] = []
  for (const entry of parseEnvFile(content)) {
    if (!entry.assignment) {
      lines.push(entry.raw)
      continue
    }
    const { prefix, key, value } = entry.assignment
    if (!isAge64Value(value)) {
      throw new Error(`${key}: plaintext value found in an encrypted file, refusing to decrypt`)
    }
    const decrypted = await decrypt(value)
    if (decrypted.includes("\n") || decrypted.includes("\r")) {
      throw new Error(`${key}: decrypted value contains a line break, refusing to write it`)
    }
    lines.push(prefix + decrypted)
  }
  return lines.join("\n").replace(/\n*$/, "") + "\n"
}
