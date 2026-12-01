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
export const PENDING_EXAMPLES: string[] = [
]

/** Source files where `deno doc --lint` over every entry point still reports an error. */
export const PENDING_LINT: string[] = [
  "bank-statements/infer.ts",
  "bank-statements/profile.ts",
  "email/smtp.ts",
  "integrations/llm.ts",
  "platform/api/offline-fetch.ts",
  "platform/browser/runtime-config.ts",
  "platform/browser/storage.ts",
  "platform/cache/cache.ts",
  "platform/keyset-cursor.ts",
  "platform/model/base-model.ts",
  "platform/model/date.ts",
  "platform/model/push.ts",
  "platform/server/atomic-json.ts",
  "platform/signed-payload.ts",
  "platform/universal/color.ts",
  "platform/universal/contact.ts",
  "platform/universal/money.ts",
  "platform/universal/schema.ts",
  "platform/universal/settings.ts",
  "platform/validation/predicates.ts",
  "realtime/changes.ts",
  "realtime/codec.ts",
  "realtime/operations.ts",
  // arktype's `Type`, `Out` and `SchemaOutput` in public signatures; clears only with a re-export.
  "server/config/config.ts",
  // arktype's `Type` in public signatures.
  "server/db/notify.ts",
  // postgres.js's `Sql` and `TransactionSql` in public signatures.
  "server/db/ports.ts",
  // postgres.js's `camel`, `Options` and `PostgresType` in public signatures.
  "server/db/postgres.ts",
  // postgres.js's `Row` and `PendingQuery` in public signatures.
  "server/db/services.ts",
  // arktype's `Type` in `McpCqrsToolBase.input`, which both tool interfaces extend.
  "server/mcp/cqrs.ts",
  // arktype's `Type` in the two response schemas.
  "server/webauthn/mod.ts",
  "validation/fields.ts",
  "validation/model.ts",
  "validation/redact.ts",
  "validation/validate.ts",
]
