// The streamed write of `nodeFileSystem.writeStream`, apart from `node:fs/promises` so a test can
// hand it a fake handle. Not exported from the package.

import { currentHost, fsErrorOver } from "./_runtime-host.ts"

/** A file handle open for writing, as far as {@link writeChunks} uses it. */
export interface ChunkWriter {
  /** Writes the start of `data`; resolves to how many bytes landed, which can be fewer. */
  write(data: Uint8Array): Promise<{ bytesWritten: number }>
}

/**
 * Write every chunk of `source` to `file` in full and resolve to the total byte count.
 *
 * A handle may write only part of a chunk (a nearly full disk, or a chunk over the kernel's
 * per-call cap), so the rest of the chunk is written again until it has all landed. A write that
 * makes no progress rejects with the platform's `WriteZero` error instead of looping forever.
 */
export async function writeChunks(
  file: ChunkWriter,
  source: AsyncIterable<Uint8Array>,
): Promise<number> {
  let total = 0
  for await (const chunk of source) {
    let offset = 0
    while (offset < chunk.byteLength) {
      const { bytesWritten } = await file.write(chunk.subarray(offset))
      if (!(bytesWritten > 0)) {
        throw fsErrorOver(
          currentHost(),
          "WriteZero",
          `write made no progress after ${total + offset} bytes`,
        )
      }
      offset += bytesWritten
    }
    total += chunk.byteLength
  }
  return total
}
