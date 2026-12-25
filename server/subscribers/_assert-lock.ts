import type { FileSystemPort } from "@spy4x/platform/server/ports"
import { nodeFileSystem, runtimeFileSystem } from "@spy4x/platform/server/runtime-fs"

/**
 * Throws synchronously when `fs` is known not to support advisory file locking on this runtime.
 * `runtimeFileSystem` delegates to `denoFileSystem` on Deno and `nodeFileSystem` on Node and Bun;
 * neither Node nor Bun provides advisory file locking.
 */
export function assertLockSupported(fs: FileSystemPort, caller: string): void {
  const isNodeFs = fs === nodeFileSystem ||
    (fs === runtimeFileSystem && !(globalThis as { Deno?: unknown }).Deno)
  if (isNodeFs) {
    throw new Error(
      `${caller} requires advisory file locking, which is supported on Deno only (neither Node ` +
        `nor Bun provides it): run on Deno or pass a custom fs with lock()`,
    )
  }
}
