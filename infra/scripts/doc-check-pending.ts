/**
 * Files `doc-check.ts` does not check yet, because their docs failed when the check arrived
 * (#1056) or when `examples` grew to the files entry points re-export from (#1069). Fix a file and
 * remove it here; never add one. Paths are relative to the repository.
 *
 * @module
 */

/**
 * Entry points, READMEs and the files entry points re-export from, whose code examples do not
 * type-check yet.
 */
export const PENDING_EXAMPLES: string[] = []

/** Source files where `deno doc --lint` over every entry point still reports an error. */
export const PENDING_LINT: string[] = [
  "platform/browser/storage.ts",
  "platform/cache/cache.ts",
  "platform/keyset-cursor.ts",
  // `Default` from `platform/model/default.ts`, which no entry point exports.
  "platform/model/base-model.ts",
  "platform/model/push.ts",
  "platform/signed-payload.ts",
  "platform/universal/contact.ts",
  "platform/universal/settings.ts",
  "realtime/codec.ts",
  // `McpCqrsToolBase`, which both tool interfaces extend, is not exported.
  "server/mcp/cqrs.ts",
]
