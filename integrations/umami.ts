/**
 * A small client for a self-hosted Umami (v3): short links, a reachability check, sending a custom
 * event, reads of a website's numbers (totals, breakdowns, series and event properties), and its
 * saved goals and funnels kept as code.
 *
 * Umami's Links (`POST /api/links`) count every visit to `<umami>/q/<slug>` and then redirect to
 * the link's `url`. A product makes one link per place it shares an address in (a group, a social
 * network, a friend), so Umami can tell the places apart.
 *
 * Behaviour:
 *
 *  - Every function never throws and returns `{ success, output, error }`.
 *  - Every request is bounded by `AbortSignal.timeout`.
 *  - {@link createUmamiLink} with an `id` is idempotent: when the create fails over HTTP (Umami
 *    refuses an id it already has), it reads the link by that id, and a link with the same slug
 *    and url counts as created. A retry after a lost answer, or two presses at once, make one link.
 *    A refused token (401, 403) is not read back, and a read-back that is no link with that id
 *    (an administrator gets `200 null` for an unknown id) reports the create's own failure.
 *  - No error or output contains the token or a request header: transport failures are reported
 *    by a fixed description, prefixed with the error's name only when it is a known platform
 *    error name (`describeTransportError`), and API failures by the status and Umami's
 *    message, with control characters removed, the token replaced by `<REDACTED:TOKEN>` and the
 *    length capped. Answers are read under a 64 KiB cap.
 *
 * Shapes checked against Umami's source, `src/app/api/links/route.ts`,
 * `src/app/(collect)/q/[slug]/route.ts` and `src/app/api/websites/[websiteId]/{stats,metrics,
 * pageviews,event-data/values}/route.ts` (v3.4).
 *
 * ## `createUmamiLink`, `checkUmami`, `umamiLinkUrl` — Umami links
 *
 * A self-hosted Umami (v3) counts every visit to a link's `<umami>/q/<slug>` and redirects it to the
 * link's `url`. A product makes one link per place it shares an address in, so Umami tells the
 * places apart. Each function returns `{ success, output, error }` and never throws.
 *
 * - **`createUmamiLink({ baseUrl, token, id?, name, url, slug, teamId?, fetch?, requestTimeoutMs? })`**
 *   posts to `/api/links` with the token as `Authorization: Bearer` and returns the stored link
 *   (`id`, `name`, `url`, `slug`) as `output`. `baseUrl` is the instance, with its base path if any.
 *   Umami's limits are checked first: a name of 1 to 100 characters, an `http`/`https` url of at most
 *   500, and a slug of 8 to 100 letters, digits, `-` and `_`.
 * - **Idempotent with an `id`.** Pass a UUID as `id`, kept with the product's own row. A retry after
 *   a lost answer, or two creates at once, then make one link: when Umami refuses the create, the
 *   link is read back by its id, and one with the same slug and url counts as created.
 * - **`checkUmami({ baseUrl, fetch?, requestTimeoutMs? })`** asks `/api/heartbeat`, with no token,
 *   whether the instance answers, so a redirect can skip Umami while it is down.
 * - **`umamiLinkUrl(baseUrl, slug)`** is the link's public address, `<baseUrl>/q/<slug>`.
 * - **Secrets.** The token never appears in `error` or `output`: Umami's message is cleaned
 *   (control characters removed, the token replaced by `<REDACTED:TOKEN>`, cut to 200 characters),
 *   and a transport failure names only the error class. Answers are read under a 64 KiB cap.
 * - **Timeout.** Each request runs under `AbortSignal.timeout(requestTimeoutMs)`, 10 s by default.
 *
 * ## `sendUmamiEvent` — a custom event
 *
 * **`sendUmamiEvent(options)`** takes `{ baseUrl, websiteId, name, data?, url, hostname, language?,
 * screen?, title?, referrer?, fetch?, requestTimeoutMs? }` and posts
 * `{ type: "event", payload: { website, name, data, url, hostname, … } }` to `/api/send`, Umami's
 * public collect endpoint, with no token and `keepalive: true`, so it runs in a browser and
 * survives the page closing. Absent optional fields are left out. It returns
 * `{ success, output: null, error }`, plus the HTTP `status` on a failure, and never throws.
 *
 * - **Checked first, no request on a refusal:** a UUID `websiteId`, an `http`/`https` `baseUrl` and
 *   a `name` of 1 to 50 characters (`UMAMI_EVENT_NAME_MAX`; Umami cuts a longer one silently).
 * - **A 2xx answer is a success**; Umami's body is not read. Redirects (`3xx` and `opaqueredirect`)
 *   are not followed and fail closed without naming `Location`. Umami also answers 200 to a request
 *   it takes for a bot, and drops that event.
 * - Shape checked against `src/app/api/send/route.ts`, its `request-schema.ts` and
 *   `FIELD_LENGTH.eventName` in `src/lib/constants.ts` (v3.5.1).
 *
 * ## `readUmamiStats`, `readUmamiMetrics`, `readUmamiPageviews`, `readUmamiEventValues`, `checkUmamiWebsite` — a website's numbers
 *
 * Each read takes `{ baseUrl, token, websiteId, startAt, endAt, filters?, fetch?, requestTimeoutMs? }`
 * (times in milliseconds) and returns `{ success, output, error }`, plus the HTTP `status` on a
 * failure (`null` when Umami did not answer), so a caller tells a refused token from an outage.
 * `filters` narrows every count to events whose value equals the one given, such as
 * `{ utmSource: "zalo-a" }` or `{ path: "/shirts/linen" }`. Each is sent as Umami's `eq.<value>`, so a
 * value that starts like one of Umami's operators (`c.`, `re.`) is still matched as written. A value
 * with a comma (which Umami reads as a list), an empty one, or a name outside `UMAMI_FILTER_NAMES` is
 * refused before any request, as are a `type`, `unit`, `limit` or time zone Umami does not take.
 *
 * - **`readUmamiStats`**: the period's `pageviews`, `visitors`, `visits`, `bounces` and `totaltime`,
 *   and the same under `comparison` for the period of the same length just before.
 * - **`readUmamiMetrics({ type, limit? })`**: rows `{ x, y }`, largest first. For `type: "event"`, `y`
 *   counts the custom events of each name; for the others (`path`, `utmSource` and the rest), the
 *   visitors who viewed a page with that value.
 * - **`readUmamiPageviews({ unit, timezone, compare? })`**: `pageviews` and `sessions` per unit, and
 *   the previous period's under `compare`. Umami leaves out a unit with nothing in it.
 * - **`readUmamiEventValues({ eventName, propertyName })`**: how many events carried each value of a
 *   property, such as the item of an `order-telegram` event.
 * - **`checkUmamiWebsite({ baseUrl, token, websiteId })`** says why a website cannot be read:
 *   `problem` is `settings` (a base address or token that cannot work), `token` (Umami refuses it),
 *   `website` (an id that is no UUID, or one the working token does not see) or `unreachable`
 *   (including a 404 at a base address where Umami's heartbeat does not answer either).
 *
 * ## `syncUmamiReports` — goals and funnels as code
 *
 * **`syncUmamiReports({ baseUrl, token, websiteId, reports, dryRun?, retire?, fetch?, requestTimeoutMs? })`**
 * makes a website's saved Goal and Funnel reports match a declared list, so a site rebuilds them
 * from its repository instead of clicking them together. It returns `{ success, output, error }`,
 * plus the HTTP `status` on a failure, and never throws.
 *
 * - **Idempotent.** It lists every saved report (all pages of `GET /api/reports`), matches each
 *   declared one by name, updates a match whose type, description or parameters differ
 *   (`POST /api/reports/<id>`), creates a missing one (`POST /api/reports`) and leaves every other
 *   report alone. `output` lists `create`, `update`, `unchanged` or `delete` per report, so a second
 *   run shows only `unchanged`. Key order in the parameters never counts as a change.
 * - **Reports.** A goal's `parameters` are one step; a funnel's are `{ window, steps }`, a window of
 *   whole minutes and two or more steps. A step is `{ type: "path" | "event", value }`.
 * - **`dryRun`** returns the plan after the list and sends no write.
 * - **`retire: { names, marker }`** deletes (`DELETE /api/reports/<id>`) a saved report whose name is
 *   exactly one of `names`, that `reports` does not declare, and whose description contains
 *   `marker`, so a report made by hand under the same name stays.
 * - **Failures.** A failed write ends the run and names the report and its action; the writes before
 *   it stay, and a second run finishes the rest. The token is redacted as above.
 *
 * Shapes follow Umami's reports API as of v3.4: a write body of `websiteId`, `type`, `name`,
 * `description` and `parameters` (`reportSchema`), a goal's parameters `{ type, value }` and a
 * funnel's `{ window, steps }`.
 *
 * @module
 */

export type { UmamiConnection, UmamiReadResult } from "./_umami-shared.ts"
export * from "./umami-links.ts"
export * from "./umami-read.ts"
export * from "./umami-reports.ts"
export * from "./umami-send.ts"
