/**
 * The shared test harness, imported as `@integration-testing`: the integration tier's services,
 * and the growth check that unit tests use too.
 *
 * Six jobs, and nothing else belongs here:
 *
 * 1. **Addresses.** Where Postgres, MinIO, Garage, Mailpit, the two Redis servers, Radicale
 *    and Stalwart are, from one `TS_LIBS_IT_*` environment variable each, which
 *    `deno task test:integration` fills from the ports `infra/compose.integration.yml` published.
 *    `createStalwartUser` adds a per-run Stalwart login.
 * 2. **Failing loudly.** `requireReachable` turns a missing container into a red
 *    test that names the service, the address and the command that starts it.
 * 3. **Isolation.** Unique schema names, key prefixes and recipients, so several
 *    worktrees can run the tier against the same containers at the same time.
 * 4. **A real folder.** `createScratchFolder`/`removeScratchFolder` for the rare test
 *    that needs an actual filesystem, inside the tier's `--allow-write=.volumes` grant.
 * 5. **Speed by growth.** `assertLinearGrowth` checks that code stays linear without a time
 *    budget, so unit tests that guard against slow inputs pass on a loaded machine too.
 * 6. **Swapped globals.** `withProperties` replaces globals such as `Deno` and `process`, or a
 *    shared object's methods, for one callback and restores them, so a test that checks which
 *    runtime a default picks cannot leak its fakes into the next test. `loggedErrors` uses it to
 *    record `console.error` instead of printing it, so a passing run stays quiet.
 *
 * It lives in `infra/` because `infra/` is not a workspace member: nothing here is
 * published to JSR and nothing here is reachable from a `@spy4x/*` entry point.
 */

export {
  type CalDavServerSettings,
  GARAGE_CREDENTIALS,
  garageSettings,
  IntegrationEnvName,
  LOCAL_DEFAULTS,
  type MailpitSettings,
  mailpitSettings,
  type PostgresSettings,
  postgresSettings,
  radicaleSettings,
  type RedisAuthSettings,
  redisAuthSettings,
  type RedisSettings,
  redisSettings,
  requireReachable,
  type S3Settings,
  s3Settings,
  type ServiceAddress,
  type SmtpSettings,
  smtpSettings,
  stalwartSettings,
  THROWAWAY_CREDENTIAL,
} from "./services.ts"

export {
  RESERVED_EMAIL_DOMAIN,
  uniqueIdentifier,
  uniqueKeyPrefix,
  uniqueRecipient,
  uniqueSuffix,
} from "./isolation.ts"

export {
  deleteMail,
  type MailpitAddress,
  type MailpitMessage,
  type MailpitSummary,
  readMail,
  searchMail,
  waitForMail,
} from "./mailpit.ts"

export { deleteObject, ensureBucket } from "./s3.ts"
export { putPart } from "./s3-upload-part.ts"

export {
  createStalwartUser,
  deleteStalwartUser,
  type StalwartUser,
  waitForStalwart,
} from "./stalwart.ts"

export { createScratchFolder, removeScratchFolder } from "./scratch.ts"

export { assertLinearGrowth, type GrowthOptions } from "./growth.ts"

export { loggedErrors, withProperties } from "./properties.ts"
