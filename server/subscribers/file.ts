/**
 * The mailing-list store in a JSON file, compatible with the files antonshubin.com wrote: list,
 * unsubscribe marks, quarantine and a lock between processes.
 *
 * With the default file system this module is Deno-only: it requires advisory file locking and
 * throws at construction on Node and Bun (or with `nodeFileSystem`) unless a custom `fs` with
 * `lock()` is passed.
 *
 * @module
 */

export { LockUnavailableError } from "@spy4x/platform/server/file-lock"
export {
  createFileSubscriberStore,
  type FileSubscriberStore,
  type FileSubscriberStoreOptions,
  SubscriberFileError,
} from "./file-store.ts"
export { createFileSendLog, type FileSendLogOptions } from "./file-send-log.ts"
