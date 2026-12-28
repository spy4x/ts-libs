/**
 * Everything in this module that needs a real filesystem: file modes, symlink refusal, atomic
 * rename, and worktree-shaped `.git` layouts. The unit tier has no write permission at all
 * (`deno task test` grants only `--allow-read --allow-env`), so every test here needs
 * `deno task test:integration`'s `--allow-write=.volumes` — see `createScratchFolder`.
 *
 * The worktree layouts below are built BY HAND (a `.git` file plus a `commondir` file, matching
 * what `git worktree add` itself writes) rather than by spawning real `git` — the integration
 * tier's task grants no `--allow-run` at all, and `findGitCommonRoot` only ever reads these two
 * files, so building them directly tests exactly what the function reads.
 */

import { assertEquals, assertNotEquals, assertRejects } from "@std/assert"
import { join } from "@std/path"
import { createScratchFolder, removeScratchFolder, withProperties } from "@integration-testing"
import { denoFileSystem } from "@spy4x/platform/server/deno-fs"
import {
  ageStatus,
  atomicWrite,
  decryptEnvFiles,
  encryptEnvFiles,
  findEnvAgeFiles,
  findEnvFiles,
  generateAgeKey,
  readAgeKey,
  TEMP_FILE_PREFIX,
} from "./files.ts"
import { findGitCommonRoot, resolveKeyFile } from "./age64.ts"

/** Write a linked-worktree-shaped `.git` file + `commondir`, pointing `worktree` at `main`. */
async function linkWorktree(main: string, worktree: string, name = "wt"): Promise<void> {
  const mainGitDir = join(main, ".git")
  const worktreeGitDir = join(mainGitDir, "worktrees", name)
  await Deno.mkdir(worktreeGitDir, { recursive: true })
  await Deno.writeTextFile(join(worktreeGitDir, "commondir"), "../..\n")
  await Deno.mkdir(worktree, { recursive: true })
  await Deno.writeTextFile(join(worktree, ".git"), `gitdir: ${worktreeGitDir}\n`)
}

/** Set env vars for the duration of `fn`, restoring them afterward. */
async function withEnv<T>(vars: Record<string, string>, fn: () => Promise<T>): Promise<T> {
  const previous = new Map(Object.keys(vars).map((k) => [k, Deno.env.get(k)]))
  for (const [k, v] of Object.entries(vars)) Deno.env.set(k, v)
  try {
    return await fn()
  } finally {
    for (const [k, v] of previous) {
      if (v === undefined) Deno.env.delete(k)
      else Deno.env.set(k, v)
    }
  }
}

// ─── resolveKeyFile: worktree layout and poisoned-environment regressions ──────────────────

Deno.test("resolveKeyFile: a linked worktree with no key of its own falls back to the main checkout's", async () => {
  const root = await createScratchFolder("age64_worktree")
  try {
    const main = join(root, "main")
    const worktree = join(root, "worktree")
    await Deno.mkdir(join(main, ".git"), { recursive: true })
    await Deno.mkdir(join(main, ".age"), { recursive: true })
    await Deno.writeTextFile(join(main, ".age", "key.txt"), "main-checkout-key")
    await linkWorktree(main, worktree)

    assertEquals(resolveKeyFile(worktree), join(main, ".age", "key.txt"))
  } finally {
    await removeScratchFolder(root)
  }
})

Deno.test("resolveKeyFile: a linked worktree with its OWN key uses it, not the main checkout's", async () => {
  const root = await createScratchFolder("age64_worktree_own")
  try {
    const main = join(root, "main")
    const worktree = join(root, "worktree")
    await Deno.mkdir(join(main, ".git"), { recursive: true })
    await Deno.mkdir(join(main, ".age"), { recursive: true })
    await Deno.writeTextFile(join(main, ".age", "key.txt"), "main-checkout-key")
    await linkWorktree(main, worktree)
    await Deno.mkdir(join(worktree, ".age"), { recursive: true })
    await Deno.writeTextFile(join(worktree, ".age", "key.txt"), "worktrees-own-key")

    assertEquals(resolveKeyFile(worktree), join(worktree, ".age", "key.txt"))
  } finally {
    await removeScratchFolder(root)
  }
})

Deno.test(
  "resolveKeyFile: GIT_DIR/GIT_COMMON_DIR/GIT_WORK_TREE/GIT_INDEX_FILE pointed at a decoy never affect resolution",
  async () => {
    // The module reads no environment variable at all for this lookup — it can't be poisoned by
    // construction. This proves it: pointing every git-common env var this rostok's own history
    // warned about at a decoy still resolves to the real main checkout's key.
    const root = await createScratchFolder("age64_poison")
    try {
      const main = join(root, "main")
      const worktree = join(root, "worktree")
      const decoy = join(root, "decoy")
      await Deno.mkdir(join(main, ".git"), { recursive: true })
      await Deno.mkdir(join(main, ".age"), { recursive: true })
      await Deno.writeTextFile(join(main, ".age", "key.txt"), "main-checkout-key")
      await linkWorktree(main, worktree)

      await Deno.mkdir(join(decoy, ".git"), { recursive: true })
      await Deno.mkdir(join(decoy, ".age"), { recursive: true })
      await Deno.writeTextFile(join(decoy, ".age", "key.txt"), "decoy-key-must-never-be-read")

      const resolved = await withEnv(
        {
          GIT_DIR: join(decoy, ".git"),
          GIT_COMMON_DIR: join(decoy, ".git"),
          GIT_WORK_TREE: decoy,
          GIT_INDEX_FILE: join(decoy, ".git", "index"),
        },
        () => Promise.resolve(resolveKeyFile(worktree)),
      )
      assertEquals(resolved, join(main, ".age", "key.txt"))
    } finally {
      await removeScratchFolder(root)
    }
  },
)

Deno.test("findGitCommonRoot: a relative gitdir: pointer resolves relative to the worktree", async () => {
  const root = await createScratchFolder("age64_relative_gitdir")
  try {
    const main = join(root, "main")
    const worktree = join(root, "worktree")
    await Deno.mkdir(join(main, ".git", "worktrees", "wt"), { recursive: true })
    await Deno.writeTextFile(join(main, ".git", "worktrees", "wt", "commondir"), "../..\n")
    await Deno.mkdir(worktree, { recursive: true })
    // Relative to `worktree` itself (real git sometimes writes a relative gitdir: line too) —
    // not absolute, unlike every other test's `linkWorktree` helper.
    await Deno.writeTextFile(join(worktree, ".git"), `gitdir: ../main/.git/worktrees/wt\n`)

    assertEquals(findGitCommonRoot(worktree), main)
  } finally {
    await removeScratchFolder(root)
  }
})

Deno.test("findGitCommonRoot: undefined for a plain checkout, whose own .git is a directory", async () => {
  // A version of this test used to read THIS repo's own .git and silently skip its assertion
  // when the repo turned out to be a linked worktree (a common case for anyone doing this
  // extraction work) — moved here, built by hand, so it always actually asserts something.
  const root = await createScratchFolder("age64_plain_checkout")
  try {
    await Deno.mkdir(join(root, ".git"), { recursive: true })
    assertEquals(findGitCommonRoot(root), undefined)
  } finally {
    await removeScratchFolder(root)
  }
})

// ─── discovery: hidden dirs, examples, nested checkouts ────────────────────────────────────

Deno.test("findEnvFiles: skips hidden directories, .example files, and nested checkouts", async () => {
  const root = await createScratchFolder("age64_discovery")
  try {
    await Deno.writeTextFile(join(root, ".env"), "A=1")
    await Deno.writeTextFile(join(root, ".env.example"), "A=example")
    await Deno.mkdir(join(root, "service"))
    await Deno.writeTextFile(join(root, "service", ".env.prod"), "B=2")
    await Deno.mkdir(join(root, ".hidden"))
    await Deno.writeTextFile(join(root, ".hidden", ".env"), "HIDDEN=1")
    await Deno.mkdir(join(root, "nested"))
    await Deno.writeTextFile(join(root, "nested", ".git"), "gitdir: elsewhere")
    await Deno.writeTextFile(join(root, "nested", ".env"), "NESTED=1")

    assertEquals(await findEnvFiles(root), [
      join(root, ".env"),
      join(root, "service", ".env.prod"),
    ])
  } finally {
    await removeScratchFolder(root)
  }
})

Deno.test("findEnvAgeFiles: only matches .env*.age files, not the plaintext siblings", async () => {
  const root = await createScratchFolder("age64_discovery_age")
  try {
    await Deno.writeTextFile(join(root, ".env"), "A=1")
    await Deno.writeTextFile(join(root, ".env.age"), "A=age64:x")
    await Deno.writeTextFile(join(root, ".env.example"), "A=example")

    assertEquals(await findEnvAgeFiles(root), [join(root, ".env.age")])
  } finally {
    await removeScratchFolder(root)
  }
})

Deno.test("findEnvFiles: finds a <name>.env file in a subdirectory, skipping its .example", async () => {
  // rostok keeps one env file per app at `servers/<server>/configs/<app>.env`, named by a
  // Compose `env_file:` entry; a name that only ends in `.env` must be found like `.env` itself.
  const root = await createScratchFolder("age64_named_env")
  try {
    await Deno.mkdir(join(root, "configs"))
    await Deno.writeTextFile(join(root, "configs", "mig.env"), "A=1\n")
    await Deno.writeTextFile(join(root, "configs", "mig.env.example"), "A=example\n")
    await Deno.writeTextFile(join(root, "configs", "mig.example.env"), "A=example\n")
    await Deno.writeTextFile(join(root, "configs", "mig.envrc"), "A=1\n")

    assertEquals(await findEnvFiles(root), [join(root, "configs", "mig.env")])
  } finally {
    await removeScratchFolder(root)
  }
})

Deno.test("findEnvAgeFiles: finds a <name>.env.age file, not its plaintext sibling", async () => {
  const root = await createScratchFolder("age64_named_env_age")
  try {
    await Deno.mkdir(join(root, "configs"))
    await Deno.writeTextFile(join(root, "configs", "mig.env"), "A=1\n")
    await Deno.writeTextFile(join(root, "configs", "mig.env.age"), "A=age64:x\n")
    await Deno.writeTextFile(join(root, "configs", "mig.example.env.age"), "A=age64:x\n")
    await Deno.writeTextFile(join(root, "configs", "notes.age"), "A=age64:x\n")

    assertEquals(await findEnvAgeFiles(root), [join(root, "configs", "mig.env.age")])
  } finally {
    await removeScratchFolder(root)
  }
})

Deno.test("findEnvFiles: skips a .sops-backup file, matching rostok's own exclusion", async () => {
  const root = await createScratchFolder("age64_sops_backup")
  try {
    await Deno.writeTextFile(join(root, ".env"), "A=1\n")
    await Deno.writeTextFile(join(root, ".env.sops-backup"), "A=1\n")
    assertEquals(await findEnvFiles(root), [join(root, ".env")])
  } finally {
    await removeScratchFolder(root)
  }
})

Deno.test("findEnvAgeFiles: skips a .sops-backup.age file, matching rostok's own exclusion", async () => {
  const root = await createScratchFolder("age64_sops_backup_age")
  try {
    await Deno.writeTextFile(join(root, ".env.age"), "A=age64:x\n")
    await Deno.writeTextFile(join(root, ".env.sops-backup.age"), "A=age64:x\n")
    assertEquals(await findEnvAgeFiles(root), [join(root, ".env.age")])
  } finally {
    await removeScratchFolder(root)
  }
})

Deno.test("findEnvFiles: a leftover atomicWrite temp file is never picked up as a real env file", async () => {
  // The old temp prefix (`.env-age64.tmp-`) itself started with `.env`, so a crash between
  // makeTempFile and remove left a file the NEXT run's findEnvFiles would happily encrypt or
  // decrypt as if it were real. The prefix is `.age64-tmp-` now, deliberately outside the
  // `.env*` shape both discovery functions match.
  const root = await createScratchFolder("age64_temp_leftover")
  try {
    await Deno.writeTextFile(
      join(root, `${TEMP_FILE_PREFIX}leftover-from-a-crash`),
      "FOO=leftover\n",
    )
    assertEquals(await findEnvFiles(root), [])
    assertEquals(await findEnvAgeFiles(root), [])
  } finally {
    await removeScratchFolder(root)
  }
})

// `Deno.symlink` itself needs UNSCOPED read/write permission ("path-scoped grants are not
// supported because a symlink's target is only resolved when the link is traversed") — the
// integration tier's own task grants only `--allow-write=.volumes`, so a symlink can't be
// created at test time here. These two cases use a symlink committed to the repo instead
// (`__fixtures__/symlink-discovery`, `__fixtures__/symlink-encrypt` — built with `ln -s`, not
// `Deno.symlink`), which needs no write permission to read.
const FIXTURES_URL = new URL("./__fixtures__", import.meta.url)

Deno.test("findEnvFiles: skips a symlinked env file, reports it, and still finds the others", async () => {
  // The fixture holds `.env -> real-target.env` beside the regular `real-target.env`.
  const root = join(FIXTURES_URL.pathname, "symlink-discovery")
  const skipped: string[] = []
  const found = await findEnvFiles(root, { onSkippedSymlink: (path) => skipped.push(path) })
  assertEquals(found, [join(root, "real-target.env")])
  assertEquals(skipped, [join(root, ".env")])
})

Deno.test("ageStatus: a symlinked env file is reported, not listed, and does not stop it", async () => {
  const root = join(FIXTURES_URL.pathname, "symlink-discovery")
  const skipped: string[] = []
  const status = await ageStatus(root, { onSkippedSymlink: (path) => skipped.push(path) })
  assertEquals(status.envFiles, [join(root, "real-target.env")])
  assertEquals(skipped, [join(root, ".env")])
})

Deno.test("findEnvFiles: without a callback, warns on stderr with the symlink's path", async () => {
  const root = join(FIXTURES_URL.pathname, "symlink-discovery")
  const warnings: unknown[][] = []
  const original = console.warn
  console.warn = (...args: unknown[]) => warnings.push(args)
  try {
    await findEnvFiles(root)
  } finally {
    console.warn = original
  }
  assertEquals(warnings, [[`skipped an env file that is a symlink: ${join(root, ".env")}`]])
})

// ─── atomic write: modes, symlink and non-regular refusal ──────────────────────────────────

Deno.test("generateAgeKey: writes key.txt with mode 0600", async () => {
  const root = await createScratchFolder("age64_keygen_mode")
  try {
    const result = await generateAgeKey(root)
    const info = await Deno.stat(result.path)
    assertEquals((info.mode ?? 0) & 0o777, 0o600)
  } finally {
    await removeScratchFolder(root)
  }
})

Deno.test("generateAgeKey: refuses to overwrite an existing key", async () => {
  const root = await createScratchFolder("age64_keygen_no_overwrite")
  try {
    await generateAgeKey(root)
    await assertRejects(() => generateAgeKey(root), Error, "already exists")
  } finally {
    await removeScratchFolder(root)
  }
})

Deno.test("generateAgeKey: two concurrent calls never both succeed and silently overwrite each other", async () => {
  // The old check-then-write ("does the file exist? no -> write it") had a race: two concurrent
  // callers can both see "no key" before either has written one, and both then "succeed",
  // the second silently discarding the first identity. generateAgeKey now links a temp file into
  // place with Deno.link, which fails atomically with AlreadyExists when it loses the race — so
  // of two concurrent calls, exactly one must succeed and the other must throw.
  const root = await createScratchFolder("age64_keygen_race")
  try {
    const results = await Promise.allSettled([generateAgeKey(root), generateAgeKey(root)])
    const fulfilled = results.filter((r) => r.status === "fulfilled")
    const rejected = results.filter((r) => r.status === "rejected")
    assertEquals(fulfilled.length, 1)
    assertEquals(rejected.length, 1)
  } finally {
    await removeScratchFolder(root)
  }
})

Deno.test("generateAgeKey: refuses in a worktree that already resolves to the main checkout's key", async () => {
  const root = await createScratchFolder("age64_keygen_worktree_shadow")
  try {
    const main = join(root, "main")
    const worktree = join(root, "worktree")
    await Deno.mkdir(join(main, ".git"), { recursive: true })
    await generateAgeKey(main)
    await linkWorktree(main, worktree)

    // The worktree has no .age/key.txt of its own, but resolveKeyFile already finds the main
    // checkout's — generating a local one here would shadow it instead of ever being used.
    await assertRejects(
      () => generateAgeKey(worktree),
      Error,
      "already uses the main checkout's",
    )
    assertEquals(
      await Deno.stat(join(worktree, ".age", "key.txt")).then(() => true, () => false),
      false,
    )
  } finally {
    await removeScratchFolder(root)
  }
})

Deno.test("encryptEnvFiles: writes .env.age with mode 0644", async () => {
  const root = await createScratchFolder("age64_encrypt_mode")
  try {
    await generateAgeKey(root)
    await Deno.writeTextFile(join(root, ".env"), "FOO=bar\n")
    const written = await encryptEnvFiles(root)
    assertEquals(written, [join(root, ".env.age")])
    const info = await Deno.stat(join(root, ".env.age"))
    assertEquals((info.mode ?? 0) & 0o777, 0o644)
  } finally {
    await removeScratchFolder(root)
  }
})

Deno.test("decryptEnvFiles: writes .env with mode 0600", async () => {
  const root = await createScratchFolder("age64_decrypt_mode")
  try {
    await generateAgeKey(root)
    await Deno.writeTextFile(join(root, ".env"), "FOO=bar\n")
    await encryptEnvFiles(root)
    await Deno.remove(join(root, ".env"))
    const written = await decryptEnvFiles(root)
    assertEquals(written, [join(root, ".env")])
    const info = await Deno.stat(join(root, ".env"))
    assertEquals((info.mode ?? 0) & 0o777, 0o600)
    assertEquals(await Deno.readTextFile(join(root, ".env")), "FOO=bar\n")
  } finally {
    await removeScratchFolder(root)
  }
})

Deno.test("encryptEnvFiles: refuses to write .env.age through a symlink", async () => {
  // Same reasoning as the discovery test above: the fixture folder is named "symlink-encrypt",
  // so asserting on the bare word "symlink" would pass even if the guard were removed and some
  // OTHER error surfaced instead (a permission error naming this same path, say). The exact
  // refusal phrase is the only thing that actually proves the guard fired.
  const root = join(FIXTURES_URL.pathname, "symlink-encrypt")
  const protectedPath = join(root, "protected-target.txt")
  const before = await Deno.readTextFile(protectedPath)

  await assertRejects(() => encryptEnvFiles(root), Error, "refusing to write through a symlink")
  assertEquals(await Deno.readTextFile(protectedPath), before)
})

Deno.test("encryptEnvFiles: refuses to write .env.age over a non-regular file (a directory)", async () => {
  const root = await createScratchFolder("age64_encrypt_nonregular")
  try {
    await generateAgeKey(root)
    await Deno.writeTextFile(join(root, ".env"), "FOO=bar\n")
    await Deno.mkdir(join(root, ".env.age"))

    await assertRejects(() => encryptEnvFiles(root), Error, "non-regular")
  } finally {
    await removeScratchFolder(root)
  }
})

Deno.test("atomicWrite via encryptEnvFiles: a failed write never leaves a temp file behind", async () => {
  const root = await createScratchFolder("age64_atomic_cleanup")
  try {
    await generateAgeKey(root)
    await Deno.writeTextFile(join(root, ".env"), "FOO=bar\n")
    await Deno.mkdir(join(root, ".env.age")) // forces the write to fail
    await assertRejects(() => encryptEnvFiles(root))

    const leftovers = []
    for await (const entry of Deno.readDir(root)) {
      if (entry.name.startsWith(".age64-tmp-")) leftovers.push(entry.name)
    }
    assertEquals(leftovers, [])
  } finally {
    await removeScratchFolder(root)
  }
})

Deno.test("encryptEnvFiles: writes .env.age through rename, never mutates an existing hardlink in place", async () => {
  // Proves atomicWrite is actually atomic (a rename onto a fresh inode), not a plain
  // Deno.writeTextFile(path, ...) that would truncate and rewrite the SAME inode. A hardlink to
  // the pre-existing .env.age is the witness: a rename leaves the old inode (and everything
  // linked to it) exactly as it was; an in-place write would change what the hardlink reads too.
  const root = await createScratchFolder("age64_atomic_hardlink")
  try {
    await generateAgeKey(root)
    await Deno.writeTextFile(join(root, ".env"), "A=one\n")
    await encryptEnvFiles(root)
    const before = await Deno.readTextFile(join(root, ".env.age"))

    const pinned = join(root, "pinned-inode")
    await Deno.link(join(root, ".env.age"), pinned)

    await Deno.writeTextFile(join(root, ".env"), "A=changed\n")
    await encryptEnvFiles(root)

    assertEquals(await Deno.readTextFile(pinned), before)
    assertNotEquals(await Deno.readTextFile(join(root, ".env.age")), before)
    assertNotEquals(
      await Deno.readTextFile(pinned),
      await Deno.readTextFile(join(root, ".env.age")),
    )
  } finally {
    await removeScratchFolder(root)
  }
})

Deno.test(
  "atomicWrite: flushes the temp file before rename and the parent folder after, keeping mode",
  async () => {
    const root = await createScratchFolder("age64_atomic_sync_order")
    try {
      const realSync = denoFileSystem.sync!
      const realChmod = Deno.chmod
      const realRename = Deno.rename
      for (const [name, mode] of [[".env.age", 0o644], [".env", 0o600]] as const) {
        const target = join(root, name)
        const calls: { op: string; path: string; extra?: string | number }[] = []
        await withProperties(
          denoFileSystem,
          {
            sync: (path: string) => {
              calls.push({ op: "sync", path })
              return realSync.call(denoFileSystem, path)
            },
          },
          () =>
            withProperties(
              Deno,
              {
                chmod: (path: string | URL, chmodMode: number) => {
                  calls.push({ op: "chmod", path: String(path), extra: chmodMode })
                  return realChmod(path, chmodMode)
                },
                rename: (oldpath: string | URL, newpath: string | URL) => {
                  calls.push({ op: "rename", path: String(oldpath), extra: String(newpath) })
                  return realRename(oldpath, newpath)
                },
              },
              () => atomicWrite(target, `A=${name}\n`, mode),
            ),
        )
        const chmodIdx = calls.findIndex((c) => c.op === "chmod" && c.extra === mode)
        assertNotEquals(chmodIdx, -1)
        const tempPath = calls[chmodIdx].path
        const syncTempIdx = calls.findIndex((c) => c.op === "sync" && c.path === tempPath)
        const renameIdx = calls.findIndex(
          (c) => c.op === "rename" && c.path === tempPath && c.extra === target,
        )
        const syncDirIdx = calls.findIndex((c) => c.op === "sync" && c.path === root)
        assertEquals(syncTempIdx > chmodIdx, true)
        assertEquals(renameIdx > syncTempIdx, true)
        assertEquals(syncDirIdx > renameIdx, true)
        const info = await Deno.stat(target)
        assertEquals((info.mode ?? 0) & 0o777, mode)
        assertEquals(await Deno.readTextFile(target), `A=${name}\n`)
      }
    } finally {
      await removeScratchFolder(root)
    }
  },
)

Deno.test(
  "atomicWrite: stops before rename and cleans up the temp file when temp sync fails",
  async () => {
    const root = await createScratchFolder("age64_atomic_sync_fail")
    try {
      const target = join(root, ".env")
      await Deno.writeTextFile(target, "OLD=1\n")
      let renamed = false
      const realRename = Deno.rename
      await assertRejects(
        () =>
          withProperties(
            denoFileSystem,
            {
              sync: (path: string) => Promise.reject(new Error(`sync refused: ${path}`)),
            },
            () =>
              withProperties(
                Deno,
                {
                  rename: (oldpath: string | URL, newpath: string | URL) => {
                    renamed = true
                    return realRename(oldpath, newpath)
                  },
                },
                () => atomicWrite(target, "NEW=2\n", 0o600),
              ),
          ),
        Error,
        "sync refused",
      )
      assertEquals(renamed, false)
      assertEquals(await Deno.readTextFile(target), "OLD=1\n")
      const leftovers = []
      for await (const entry of Deno.readDir(root)) {
        if (entry.name.startsWith(TEMP_FILE_PREFIX)) leftovers.push(entry.name)
      }
      assertEquals(leftovers, [])
    } finally {
      await removeScratchFolder(root)
    }
  },
)

Deno.test(
  "generateAgeKey: flushes the temp file before link and the .age folder after",
  async () => {
    const root = await createScratchFolder("age64_keygen_sync_order")
    try {
      const dir = join(root, ".age")
      const keyPath = join(dir, "key.txt")
      const realSync = denoFileSystem.sync!
      const realChmod = Deno.chmod
      const realLink = Deno.link
      const calls: { op: string; path: string; extra?: string | number }[] = []
      await withProperties(
        denoFileSystem,
        {
          sync: (path: string) => {
            calls.push({ op: "sync", path })
            return realSync.call(denoFileSystem, path)
          },
        },
        () =>
          withProperties(
            Deno,
            {
              chmod: (path: string | URL, mode: number) => {
                calls.push({ op: "chmod", path: String(path), extra: mode })
                return realChmod(path, mode)
              },
              link: (oldpath: string, newpath: string) => {
                calls.push({ op: "link", path: oldpath, extra: newpath })
                return realLink(oldpath, newpath)
              },
            },
            () => generateAgeKey(root),
          ),
      )
      const chmodIdx = calls.findIndex((c) => c.op === "chmod" && c.extra === 0o600)
      assertNotEquals(chmodIdx, -1)
      const tempPath = calls[chmodIdx].path
      const syncTempIdx = calls.findIndex((c) => c.op === "sync" && c.path === tempPath)
      const linkIdx = calls.findIndex(
        (c) => c.op === "link" && c.path === tempPath && c.extra === keyPath,
      )
      const syncDirIdx = calls.findIndex((c) => c.op === "sync" && c.path === dir)
      assertEquals(syncTempIdx > chmodIdx, true)
      assertEquals(linkIdx > syncTempIdx, true)
      assertEquals(syncDirIdx > linkIdx, true)
      const info = await Deno.stat(keyPath)
      assertEquals((info.mode ?? 0) & 0o777, 0o600)
    } finally {
      await removeScratchFolder(root)
    }
  },
)

Deno.test(
  "generateAgeKey: stops before link on sync failure and skips dir sync when key exists",
  async () => {
    const root = await createScratchFolder("age64_keygen_sync_fail")
    try {
      const dir = join(root, ".age")
      const keyPath = join(dir, "key.txt")
      const realSync = denoFileSystem.sync!
      const realLink = Deno.link
      let linked = false
      await assertRejects(
        () =>
          withProperties(
            denoFileSystem,
            { sync: (path: string) => Promise.reject(new Error(`sync refused: ${path}`)) },
            () =>
              withProperties(
                Deno,
                {
                  link: (oldpath: string, newpath: string) => {
                    linked = true
                    return realLink(oldpath, newpath)
                  },
                },
                () => generateAgeKey(root),
              ),
          ),
        Error,
        "sync refused",
      )
      assertEquals(linked, false)
      assertEquals(await Deno.stat(keyPath).then(() => true, () => false), false)
      const leftovers = []
      for await (const entry of Deno.readDir(dir)) {
        if (entry.name.startsWith(TEMP_FILE_PREFIX)) leftovers.push(entry.name)
      }
      assertEquals(leftovers, [])

      await generateAgeKey(root)
      const syncedPaths: string[] = []
      await assertRejects(
        () =>
          withProperties(
            denoFileSystem,
            {
              sync: (path: string) => {
                syncedPaths.push(path)
                return realSync.call(denoFileSystem, path)
              },
            },
            () => generateAgeKey(root),
          ),
        Error,
        "already exists",
      )
      assertEquals(syncedPaths.includes(dir), false)
    } finally {
      await removeScratchFolder(root)
    }
  },
)

// ─── end-to-end: encrypt/decrypt round trip, duplicate keys, export lines, CRLF ────────────

Deno.test("encryptEnvFiles -> decryptEnvFiles: round-trips duplicate keys and export lines", async () => {
  const root = await createScratchFolder("age64_roundtrip")
  try {
    await generateAgeKey(root)
    const source = "# header\nexport FOO=bar\nDUP=one\nDUP=two\n"
    await Deno.writeTextFile(join(root, ".env"), source)
    await encryptEnvFiles(root)

    const encrypted = await Deno.readTextFile(join(root, ".env.age"))
    // The plain line is not in .env.age. Compare whole lines: base64 ciphertext can hold the
    // letters "bar" by chance, so a substring search fails at random.
    assertEquals(encrypted.split("\n").includes("export FOO=bar"), false)
    assertEquals(encrypted.startsWith("# header\nexport FOO=age64:"), true)

    await Deno.remove(join(root, ".env"))
    await decryptEnvFiles(root)
    assertEquals(await Deno.readTextFile(join(root, ".env")), source)
  } finally {
    await removeScratchFolder(root)
  }
})

Deno.test("encryptEnvFiles -> decryptEnvFiles: round-trips a <name>.env file byte for byte", async () => {
  const root = await createScratchFolder("age64_named_env_roundtrip")
  try {
    await generateAgeKey(root)
    await Deno.mkdir(join(root, "configs"))
    const envPath = join(root, "configs", "mig.env")
    const source = "# mig\nSESSION_SECRET=s3cret\nSMTP_PASSWORD='p # w'\n"
    await Deno.writeTextFile(envPath, source)

    assertEquals(await encryptEnvFiles(root), [`${envPath}.age`])
    const encrypted = await Deno.readTextFile(`${envPath}.age`)
    assertEquals(encrypted.split("\n").includes("SESSION_SECRET=s3cret"), false)
    assertEquals(encrypted.startsWith("# mig\nSESSION_SECRET=age64:"), true)

    await Deno.remove(envPath)
    assertEquals(await decryptEnvFiles(root), [envPath])
    assertEquals(await Deno.readTextFile(envPath), source)
  } finally {
    await removeScratchFolder(root)
  }
})

Deno.test("encryptEnvFiles: re-encrypting an unchanged .env leaves .env.age byte-identical", async () => {
  const root = await createScratchFolder("age64_stable_reencrypt")
  try {
    await generateAgeKey(root)
    await Deno.writeTextFile(join(root, ".env"), "A=one\nB=two\n")
    await encryptEnvFiles(root)
    const first = await Deno.readTextFile(join(root, ".env.age"))

    await encryptEnvFiles(root)
    const second = await Deno.readTextFile(join(root, ".env.age"))
    assertEquals(second, first)
  } finally {
    await removeScratchFolder(root)
  }
})

Deno.test("encryptEnvFiles: changing one value changes only that line's ciphertext", async () => {
  const root = await createScratchFolder("age64_partial_reencrypt")
  try {
    await generateAgeKey(root)
    await Deno.writeTextFile(join(root, ".env"), "A=one\nB=two\n")
    await encryptEnvFiles(root)
    const first = await Deno.readTextFile(join(root, ".env.age"))

    await Deno.writeTextFile(join(root, ".env"), "A=one\nB=changed\n")
    await encryptEnvFiles(root)
    const second = await Deno.readTextFile(join(root, ".env.age"))

    assertEquals(second.split("\n")[0], first.split("\n")[0])
    assertEquals(second.split("\n")[1] === first.split("\n")[1], false)
  } finally {
    await removeScratchFolder(root)
  }
})

Deno.test("decryptEnvFiles: a .env.age produced by the age 1.3.x CLI decrypts unchanged with a copied key", async () => {
  const root = await createScratchFolder("age64_cli_fixture")
  try {
    const fixtures = join(new URL("./__fixtures__", import.meta.url).pathname)
    await Deno.mkdir(join(root, ".age"), { recursive: true })
    await Deno.copyFile(join(fixtures, "test-only-key.txt"), join(root, ".age", "key.txt"))
    await Deno.copyFile(join(fixtures, "cli-produced.env.age"), join(root, ".env.age"))

    const written = await decryptEnvFiles(root)
    assertEquals(written, [join(root, ".env")])
    assertEquals(
      await Deno.readTextFile(join(root, ".env")),
      "# fixture produced by the age 1.3.x CLI for the unit test's decrypt-unchanged proof.\n" +
        "FOO=hello-from-age-cli\nBAR=second-value\n",
    )
  } finally {
    await removeScratchFolder(root)
  }
})

Deno.test("decryptEnvFiles: a .env.age produced by rostok's current code decrypts unchanged with a copied key", async () => {
  const root = await createScratchFolder("age64_rostok_fixture")
  try {
    const fixtures = join(new URL("./__fixtures__", import.meta.url).pathname)
    await Deno.mkdir(join(root, ".age"), { recursive: true })
    await Deno.copyFile(join(fixtures, "test-only-key.txt"), join(root, ".age", "key.txt"))
    await Deno.copyFile(join(fixtures, "rostok-produced.env.age"), join(root, ".env.age"))

    const written = await decryptEnvFiles(root)
    assertEquals(written, [join(root, ".env")])
    assertEquals(
      await Deno.readTextFile(join(root, ".env")),
      "FOO=hello-from-age-cli\nBAR=second-value\n",
    )
  } finally {
    await removeScratchFolder(root)
  }
})

Deno.test("encryptEnvFiles: rejects CRLF line endings with a clear error, writes nothing", async () => {
  const root = await createScratchFolder("age64_crlf")
  try {
    await generateAgeKey(root)
    await Deno.writeTextFile(join(root, ".env"), "FOO=bar\r\n")

    await assertRejects(() => encryptEnvFiles(root), Error, "CRLF")
    assertEquals(await Deno.stat(join(root, ".env.age")).then(() => true, () => false), false)
  } finally {
    await removeScratchFolder(root)
  }
})

Deno.test(
  "encryptEnvFiles: an unquoted multi-line value's base64 continuation is refused, not half-encrypted as a fake key",
  async () => {
    // The exact review-round repro: an SSH key pasted across two lines with no surrounding
    // quotes. Line 2's "SECONDHALF+q9x/Zk4Tb8ZzW1vA==" would, without the quote/key-name checks,
    // parse as its own assignment — key "SECONDHALF+q9x/Zk4Tb8ZzW1vA" (kept in PLAINTEXT, since
    // only the "value" after ITS `=` gets encrypted), silently splitting the real secret between
    // a plaintext "key name" and a separately encrypted fragment in .env.age.
    const root = await createScratchFolder("age64_multiline_leak")
    try {
      await generateAgeKey(root)
      await Deno.writeTextFile(
        join(root, ".env"),
        'SSH_KEY="AAAAB3NzaC1yc2EFIRSTHALF\nSECONDHALF+q9x/Zk4Tb8ZzW1vA==\n',
      )

      const error = await assertRejects(() => encryptEnvFiles(root), Error)
      assertEquals(error.message.includes("AAAAB3NzaC1yc2E"), false)
      assertEquals(error.message.includes("SECONDHALF"), false)
      assertEquals(error.message.includes("q9x/Zk4Tb8ZzW1vA"), false)
      assertEquals(await Deno.stat(join(root, ".env.age")).then(() => true, () => false), false)
    } finally {
      await removeScratchFolder(root)
    }
  },
)

Deno.test("encryptEnvFiles: without a key, fails loudly rather than skipping silently", async () => {
  const root = await createScratchFolder("age64_no_key")
  try {
    await Deno.writeTextFile(join(root, ".env"), "FOO=bar\n")
    await assertRejects(() => encryptEnvFiles(root), Error, "age key not found")
  } finally {
    await removeScratchFolder(root)
  }
})

Deno.test("readAgeKey: the public key parsed back matches the one generateAgeKey returned", async () => {
  const root = await createScratchFolder("age64_readkey")
  try {
    const generated = await generateAgeKey(root)
    const key = await readAgeKey(root)
    assertEquals(key.recipient, generated.recipient)
  } finally {
    await removeScratchFolder(root)
  }
})

Deno.test("readAgeKey: derives the recipient from the identity, ignoring a stale '# public key:' comment", async () => {
  // If the comment were trusted instead of derived, a hand-edited or merge-mangled comment that
  // no longer matches the identity below it would make encryptEnvFiles encrypt for a recipient
  // the real identity can't decrypt — wrong in a way nothing catches until someone can't read a
  // value back.
  const root = await createScratchFolder("age64_stale_comment")
  try {
    const generated = await generateAgeKey(root)
    const keyPath = join(root, ".age", "key.txt")
    const content = await Deno.readTextFile(keyPath)
    const tampered = content.replace(
      /^# public key: .+$/m,
      "# public key: age1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq0zsg2v",
    )
    await Deno.writeTextFile(keyPath, tampered)

    const key = await readAgeKey(root)
    assertEquals(key.recipient, generated.recipient)
    assertNotEquals(
      key.recipient,
      "age1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq0zsg2v",
    )
  } finally {
    await removeScratchFolder(root)
  }
})

Deno.test(
  "readAgeKey: a damaged identity line fails naming the file, never quoting the line",
  async () => {
    const root = await createScratchFolder("age64_damaged_key")
    try {
      const keyPath = (await generateAgeKey(root)).path
      const content = await Deno.readTextFile(keyPath)
      const line = content.split("\n").find((l) => l.startsWith("AGE-SECRET-KEY-1"))!
      const last = line.at(-1) === `Q` ? `P` : `Q`
      for (const damaged of [line.slice(0, -1) + last, line.slice(0, -5)]) {
        await Deno.writeTextFile(keyPath, content.replace(line, damaged))
        const error = await assertRejects(() => readAgeKey(root), Error)
        assertEquals(
          error.message,
          `age key is damaged: ${keyPath} — its AGE-SECRET-KEY-1 line does not parse`,
        )
        assertEquals(error.cause, undefined)
      }
    } finally {
      await removeScratchFolder(root)
    }
  },
)
