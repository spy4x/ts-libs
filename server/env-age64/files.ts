/**
 * The disk-touching half of the module: finding `.env`/`.env.age` files under a project root,
 * reading and generating the `.age/key.txt`, and the atomic, permission-checked writes that turn
 * one root's plaintext into ciphertext and back.
 *
 * Safety features: an atomic write through a
 * temp file and rename, fixed file modes (`0600` for `.env`/`key.txt`, `0644` for `.env.age`), and
 * refusing to write through a symlink or over a non-regular file.
 */

import { identityToRecipient } from "@age/age-encryption"
import { dirname, join } from "@std/path"
import { denoFileSystem } from "@spy4x/platform/server/deno-fs"
import {
  decryptValue,
  encryptValue,
  generateIdentityKeyFile,
  indexEncryptedFile,
  parseIdentity,
  renderDecryptedFile,
  renderEncryptedFile,
  resolveKeyFile,
} from "./age64.ts"

/** True if `dir` is itself a git checkout (a worktree, a submodule, or another clone). */
async function isNestedCheckout(dir: string): Promise<boolean> {
  try {
    const info = await Deno.lstat(join(dir, ".git"))
    return info.isDirectory || info.isFile
  } catch {
    return false
  }
}

/**
 * What to do with one non-directory `Deno.readDir` entry that matched the caller's name filter:
 * `"collect"` it, `"skip"` it silently, or `"symlink"`: the name matches but the entry is a
 * symlink, which is never read and is reported to the caller instead.
 *
 * Pulled out of {@link walk} as a pure function so it can be unit-tested against a fake entry —
 * a real named pipe (`mkfifo`) can't be created without `--allow-run`, which neither test tier
 * grants, but the classification itself needs no filesystem access at all.
 */
export function classifyFileEntry(
  entry: Pick<Deno.DirEntry, "name" | "isFile" | "isSymlink">,
  matches: (name: string) => boolean,
): "collect" | "skip" | "symlink" {
  if (!matches(entry.name)) return "skip"
  // Never followed: its target can sit outside the project. One stray link (a compose `app.env`
  // linked from elsewhere) must not stop every other file, so the walk reports it and moves on.
  if (entry.isSymlink) return "symlink"
  // Not a symlink and not a regular file: a named pipe, a socket, a device node, ... Opening one
  // of these can hang forever (a FIFO with nothing writing to it) or simply isn't a file this
  // module has any business reading. Never collected, never an error — same as a directory this
  // walk already skips one branch up.
  if (!entry.isFile) return "skip"
  return "collect"
}

/** Options shared by every function that searches a root for env files. */
export interface EnvSearchOptions {
  /**
   * Called with the path of each env-named symlink the search skips. Defaults to a
   * `console.warn` that names the path; the link's target is never read.
   */
  onSkippedSymlink?: (path: string) => void
}

function warnSkippedSymlink(path: string): void {
  console.warn(`skipped an env file that is a symlink: ${path}`)
}

async function walk(
  dir: string,
  results: string[],
  matches: (name: string) => boolean,
  onSkippedSymlink: (path: string) => void,
): Promise<void> {
  for await (const entry of Deno.readDir(dir)) {
    const path = join(dir, entry.name)
    if (entry.isDirectory) {
      if (entry.name.startsWith(".") || entry.name === "node_modules") continue
      if (await isNestedCheckout(path)) continue
      await walk(path, results, matches, onSkippedSymlink)
      continue
    }
    const kind = classifyFileEntry(entry, matches)
    if (kind === "collect") results.push(path)
    else if (kind === "symlink") onSkippedSymlink(path)
  }
}

// The temp-file prefix atomicWrite uses. Deliberately outside the `.env*` and `*.env` shapes that
// isPlaintextEnvName/isEncryptedEnvName match: a leftover from a crash between makeTempFile and
// remove must never be picked up as a real env file and encrypted or decrypted on the next run.
// Exported so a test can build a realistic leftover name from the actual constant rather than a
// hardcoded string that would keep passing even if this value regressed.
export const TEMP_FILE_PREFIX = ".age64-tmp-"

/**
 * True for a plaintext env file name: `.env`, `.env.<name>` (`.env.prod`) or `<name>.env`
 * (`mig.env`, the per-app file a Compose `env_file:` names), isn't an example, isn't `.age`.
 * Refuses look-alikes such as direnv's `.envrc` and vim's swap files (`.env.swp`).
 */
export function isPlaintextEnvName(name: string): boolean {
  return (/^\.env(\.[\w.-]+)?$/.test(name) || name.endsWith(".env")) &&
    !/\.sw[a-p]$/.test(name) && !name.includes(".example") && !name.endsWith(".age") &&
    !name.includes(".sops-backup")
}

/** True for an encrypted env file name: a plaintext env file name followed by `.age`. */
function isEncryptedEnvName(name: string): boolean {
  return name.endsWith(".age") && isPlaintextEnvName(name.slice(0, -".age".length))
}

/**
 * Every plaintext `.env*` and `*.env` file under `root`, sorted, skipping hidden dirs, nested
 * checkouts and symlinks (each reported through `options.onSkippedSymlink`).
 */
export async function findEnvFiles(
  root: string,
  options: EnvSearchOptions = {},
): Promise<string[]> {
  const results: string[] = []
  await walk(root, results, isPlaintextEnvName, options.onSkippedSymlink ?? warnSkippedSymlink)
  return results.sort()
}

/**
 * Every `.env*.age` and `*.env.age` file under `root`, sorted, skipping hidden dirs, nested
 * checkouts and symlinks (each reported through `options.onSkippedSymlink`).
 */
export async function findEnvAgeFiles(
  root: string,
  options: EnvSearchOptions = {},
): Promise<string[]> {
  const results: string[] = []
  await walk(root, results, isEncryptedEnvName, options.onSkippedSymlink ?? warnSkippedSymlink)
  return results.sort()
}

/** Throws unless `path` doesn't exist yet, or exists and is a regular file (never a symlink, FIFO, …). */
async function assertRegularOrMissing(path: string): Promise<void> {
  let info: Deno.FileInfo
  try {
    info = await Deno.lstat(path)
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return
    throw error
  }
  if (info.isSymlink) throw new Error(`refusing to write through a symlink: ${path}`)
  if (!info.isFile) throw new Error(`refusing to write over a non-regular file: ${path}`)
}

/**
 * Write `content` to `path` atomically: through a same-directory temp file, `chmod`ped to `mode`,
 * flushed to disk, renamed over the destination, and its parent folder flushed after the rename.
 * Refuses outright when `path` exists and is a symlink or any non-regular file — the rename would
 * otherwise silently replace whatever that pointed to.
 */
export async function atomicWrite(path: string, content: string, mode: number): Promise<void> {
  await assertRegularOrMissing(path)
  const tempPath = await Deno.makeTempFile({ dir: dirname(path), prefix: TEMP_FILE_PREFIX })
  try {
    await Deno.writeTextFile(tempPath, content)
    await Deno.chmod(tempPath, mode)
    await denoFileSystem.sync?.(tempPath)
    await Deno.rename(tempPath, path)
    await denoFileSystem.sync?.(dirname(path))
  } finally {
    // Already renamed, or the write/chmod/sync itself failed.
    await Deno.remove(tempPath).catch(() => {})
  }
}

/** `.age/key.txt`'s two pieces once resolved for a root: where it is, and what it decrypts with. */
export interface AgeKey {
  /** Where the key file is. */
  path: string
  /** The secret identity that decrypts. Never log it. */
  identity: string
  /** The public recipient that encrypts, safe to share. */
  recipient: string
}

/**
 * Read and parse the `.age/key.txt` that applies to `root` (see {@link resolveKeyFile}). The
 * recipient is DERIVED from the identity with `identityToRecipient`, never read from the file's
 * `# public key:` comment: that comment is just text, and if it were ever out of sync with the
 * identity line below it (hand-edited, corrupted, merge-mangled), trusting it would mean
 * encrypting for a recipient the real identity can't decrypt — wrong in a way nothing would catch
 * until the person who needs the value can't read it.
 */
export async function readAgeKey(root: string): Promise<AgeKey> {
  const path = resolveKeyFile(root)
  let content: string
  try {
    content = await Deno.readTextFile(path)
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) {
      throw new Error(`age key not found: ${path} — run the module's \`keygen\` command first`)
    }
    throw error
  }
  const identity = parseIdentity(content)
  try {
    return { path, identity, recipient: await identityToRecipient(identity) }
  } catch {
    // The age library's message quotes the whole identity line: never pass it on, nor as `cause`.
    throw new Error(`age key is damaged: ${path} — its AGE-SECRET-KEY-1 line does not parse`)
  }
}

/** Result of {@link generateAgeKey}: where the key landed, and its recipient (safe to share). */
export interface GenerateAgeKeyResult {
  /** Where the key file was written. */
  path: string
  /** The public recipient, safe to share. */
  recipient: string
}

/**
 * Generate a fresh identity and write it to `<root>/.age/key.txt`, mode `0600`. The temp file is
 * flushed to disk before `Deno.link`, and `.age` is flushed after it succeeds.
 *
 * Refuses to overwrite an existing key — losing the only copy of an identity is unrecoverable —
 * and the check is race-free: the temp file is linked (not renamed) into place, and
 * `Deno.link` fails atomically with `AlreadyExists` if anything is there already, so two
 * concurrent `keygen` runs can't both "see no key" and then both write one, each silently
 * discarding the other's identity.
 *
 * Also refuses when `root` is a worktree whose OWN `.age/key.txt` doesn't exist yet but
 * {@link resolveKeyFile} already finds the main checkout's: generating a local key here wouldn't
 * replace anything, it would silently shadow the key every other worktree (and the main checkout
 * itself) already uses, splitting one project into two incompatible identities.
 */
export async function generateAgeKey(root: string): Promise<GenerateAgeKeyResult> {
  const dir = join(root, ".age")
  const path = join(dir, "key.txt")
  const resolved = resolveKeyFile(root)
  if (resolved !== path && await Deno.stat(resolved).then(() => true, () => false)) {
    throw new Error(
      `refusing to generate a key at ${path}: this worktree already uses the main checkout's ` +
        `key at ${resolved} — remove that key first if you really want a separate one`,
    )
  }
  await Deno.mkdir(dir, { recursive: true })
  const { recipient, keyFileContent } = await generateIdentityKeyFile()
  const tempPath = await Deno.makeTempFile({ dir, prefix: TEMP_FILE_PREFIX })
  try {
    await Deno.writeTextFile(tempPath, keyFileContent)
    await Deno.chmod(tempPath, 0o600)
    await denoFileSystem.sync?.(tempPath)
    try {
      await Deno.link(tempPath, path)
    } catch (error) {
      if (error instanceof Deno.errors.AlreadyExists) {
        throw new Error(`age key already exists, refusing to overwrite it: ${path}`)
      }
      throw error
    }
    await denoFileSystem.sync?.(dir)
  } finally {
    await Deno.remove(tempPath).catch(() => {})
  }
  return { path, recipient }
}

/** A project's env-encryption posture: what files exist and whether a key is available. */
export interface AgeStatus {
  /** Whether a key file was found. */
  keyPresent: boolean
  /** The key's recipient, when a key is present (safe to log or display). */
  recipient?: string
  /** The plain env files found. */
  envFiles: string[]
  /** The encrypted `.age` env files found. */
  ageFiles: string[]
}

/**
 * Inspect `root`'s env files and key, without decrypting anything. A symlinked env file is left
 * out and reported through `options.onSkippedSymlink`.
 */
export async function ageStatus(
  root: string,
  options: EnvSearchOptions = {},
): Promise<AgeStatus> {
  const [envFiles, ageFiles] = await Promise.all([
    findEnvFiles(root, options),
    findEnvAgeFiles(root, options),
  ])
  try {
    const key = await readAgeKey(root)
    return { keyPresent: true, recipient: key.recipient, envFiles, ageFiles }
  } catch {
    return { keyPresent: false, envFiles, ageFiles }
  }
}

/**
 * Re-encrypt every `.env*` and `*.env` file under `root` to its `.age` sibling, mode `0644`,
 * reusing unchanged ciphertext byte-for-byte. Every file is attempted even if one fails; if any
 * did, the combined error is thrown after the rest have run (fail loudly, but don't let one bad
 * value in one file block every other file from being encrypted). A symlinked `.env` file is
 * skipped and reported through `options.onSkippedSymlink`; a symlinked `.age` target is refused.
 */
export async function encryptEnvFiles(
  root: string,
  options: EnvSearchOptions = {},
): Promise<string[]> {
  const key = await readAgeKey(root)
  const envFiles = await findEnvFiles(root, options)
  const written: string[] = []
  const errors: string[] = []
  for (const envPath of envFiles) {
    const agePath = `${envPath}.age`
    try {
      const content = await Deno.readTextFile(envPath)
      // Read the previous ciphertext only when `agePath` is a plain file. A symlink or a
      // directory there is left for `atomicWrite`'s own check below to refuse with a clear
      // message — reading it as text first would surface a confusing raw I/O error instead
      // (e.g. "Is a directory") for exactly the case this function means to reject.
      let previousContent = ""
      try {
        const existing = await Deno.lstat(agePath)
        if (existing.isFile) previousContent = await Deno.readTextFile(agePath)
      } catch (error) {
        if (!(error instanceof Deno.errors.NotFound)) throw error
      }
      const previous = await indexEncryptedFile(
        previousContent,
        (value) => decryptValue(value, key.identity),
      )
      const rendered = await renderEncryptedFile(
        content,
        previous,
        (value) => encryptValue(value, key.recipient),
      )
      await atomicWrite(agePath, rendered, 0o644)
      written.push(agePath)
    } catch (error) {
      errors.push(`${envPath}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  if (errors.length > 0) throw new Error(`env:encrypt failed for:\n${errors.join("\n")}`)
  return written
}

/**
 * Decrypt every `.env*.age` and `*.env.age` file under `root` to its plaintext sibling, mode
 * `0600`. Same fail-loudly-after-attempting-every-file behaviour as {@link encryptEnvFiles}. A
 * symlinked `.age` file is skipped and reported through `options.onSkippedSymlink`; a symlinked
 * plaintext target is refused.
 */
export async function decryptEnvFiles(
  root: string,
  options: EnvSearchOptions = {},
): Promise<string[]> {
  const key = await readAgeKey(root)
  const ageFiles = await findEnvAgeFiles(root, options)
  const written: string[] = []
  const errors: string[] = []
  for (const agePath of ageFiles) {
    const envPath = agePath.slice(0, -".age".length)
    try {
      const content = await Deno.readTextFile(agePath)
      const rendered = await renderDecryptedFile(
        content,
        (value) => decryptValue(value, key.identity),
      )
      await atomicWrite(envPath, rendered, 0o600)
      written.push(envPath)
    } catch (error) {
      errors.push(`${agePath}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  if (errors.length > 0) throw new Error(`env:decrypt failed for:\n${errors.join("\n")}`)
  return written
}
