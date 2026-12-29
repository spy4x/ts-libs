/**
 * The SMTP adapter: `npm:nodemailer` behind the {@link EmailSender} port.
 *
 * Why nodemailer rather than a hand-rolled client: the repo's dependency policy ("own the small,
 * keep the huge … also an SMTP lib") and that SMTP is a tarpit: EHLO capability
 * parsing, SASL mechanism selection, STARTTLS with a downgrade-resistant upgrade,
 * MAIL FROM/RCPT TO per-recipient status, MIME assembly, RFC 2047 header encoding
 * and RFC 2231 filename encoding.
 *
 * Three decisions worth reading before changing anything here:
 *
 * 1. **Nothing is created at module scope.** No `Deno.env`, no transporter, no
 *    connection. A transport belongs to the sender that was constructed from a
 *    configuration, it is built on the first send and memoised *in that sender's
 *    closure*, and two senders never share one, so a second configuration never
 *    reuses the first one's connection.
 * 2. **nodemailer is imported lazily**, on the first send through the default
 *    factory. A caller that injects a factory never loads it, so importing this
 *    module costs nothing, and nothing here reads the environment.
 * 3. **Credentials are redacted, not just unlogged.** `debug` and `logger` are
 *    never set — nodemailer's `debug` passes the whole SMTP conversation,
 *    AUTH exchange included, to the logger — and every string that leaves this
 *    module through `error` is scrubbed of the password, the `user:pass` pair,
 *    and their base64 AUTH-LOGIN encodings. A send error counts the recipients
 *    and masks any address of theirs the server echoes; the addresses
 *    themselves come back only in `accepted` and `rejected`. Transport diagnostics
 *    over 4096 characters or containing both a credential and an `@` are omitted.
 *
 * The repo dependency policy is _own the small, keep the huge_ — and it names an
 * SMTP lib among the things to keep rather than write, because SMTP is a tarpit:
 * EHLO capability parsing, SASL mechanism selection, STARTTLS with a
 * downgrade-resistant upgrade, per-recipient `MAIL FROM`/`RCPT TO` status, MIME
 * assembly, RFC 2047 header encoding, RFC 2231 parameter encoding. Generic email is
 * a huge, well-solved problem.
 *
 * The port is what keeps that choice reversible. `EmailSender` mentions nothing from
 * nodemailer, so a Deno-native client, an SES adapter or a fan-out decorator can
 * replace the transport without touching a caller. Every vendor-specific type lives
 * in `smtp.ts` — the injected `SmtpTransportFactory` is deliberately the only place
 * nodemailer's typings appear.
 *
 * ## Configuration
 *
 * | Option                | Default              | Notes                                      |
 * | --------------------- | -------------------- | ------------------------------------------ |
 * | `host`                | —                    | Relay hostname.                            |
 * | `port`                | —                    | `465` selects implicit TLS.                |
 * | `user` / `pass`       | —                    | SMTP AUTH credentials.                     |
 * | `from`                | —                    | `a@example.com` or `Name <a@example.com>`. |
 * | `secure`              | `port === 465`       | Implicit TLS before EHLO.                  |
 * | `requireTls`          | `true` unless secure | Force STARTTLS; `false` allows plain text. |
 * | `name`                | nodemailer's         | EHLO name.                                 |
 * | `connectionTimeoutMs` | `10_000`             | TCP connect timeout.                       |
 * | `greetingTimeoutMs`   | `10_000`             | Server greeting timeout.                   |
 * | `socketTimeoutMs`     | `60_000`             | Socket inactivity timeout.                 |
 *
 * The timeouts are bounded because nodemailer's own defaults are two minutes to connect and ten
 * minutes of silence, which would hold a request that awaits `send()` just as long. Each must be a
 * positive number of milliseconds no larger than `2 ** 31 - 1`, the most a timer holds: a larger
 * one fires at once on Node.
 *
 * **The library never reads the environment** — no `Deno.env`, at module scope or
 * anywhere else. Read your configuration in the application and pass it in.
 *
 * `requireTls` defaults to `true` on a non-implicit-TLS port: an opportunistic
 * STARTTLS upgrade is stripped by any on-path attacker, who then reads the AUTH exchange. A
 * relay that genuinely cannot do STARTTLS needs `requireTls: false`.
 *
 * This package imports nodemailer lazily, on the first send through the default factory,
 * so a process that injects its own factory never loads nodemailer _through this
 * package_. Since nodemailer 10.1.0, loading it no longer reads the environment, so the
 * default factory needs no `--allow-env` either. (This package's own test
 * suite does import nodemailer statically, to compile real MIME offline through its
 * `streamTransport`; that is a test-only path.)
 *
 * ## Transport is injectable
 *
 * `createSmtpSender(options, factory?)` takes an optional `SmtpTransportFactory`. It
 * exists so the adapter's argument assembly can be asserted on the exact connection
 * configuration and the exact message object that would have reached the network,
 * with no socket and no `--allow-net`:
 *
 * ```ts
 * declare const options: SmtpOptions
 *
 * const sender = createSmtpSender(options, (config) => ({
 *   sendMail: (message) => {
 *     // assert on `config` and `message`, or forward to a real transport
 *     return Promise.resolve({ accepted: [] })
 *   },
 * }))
 * ```
 *
 * `createConsoleSender()` implements the port by logging the envelope, a body preview
 * and the attachment count. Local and test flows need no mail server. Pass `log` to
 * capture the output somewhere else.
 *
 * @module
 */

import type { SendMailOptions, SMTPTransportOptions } from "nodemailer"
import { decodeBase64, encodeBase64 } from "@std/encoding"
import { type EmailAddress, parseAddress } from "./address.ts"
import { cacheUntilRejected } from "./cache-until-rejected.ts"
import { type MessageAddresses, parseMessageAddresses } from "./message-addresses.ts"
import {
  assertSendableMessage,
  type EmailMessage,
  hasBody,
  listUnsubscribeHeaders,
} from "./message.ts"
import type { EmailSender, SendResult } from "./sender.ts"
// `@std/uuid`, not `@spy4x/platform`'s `uuidV7`: platform already imports this package.
import { generate as uuidV7 } from "@std/uuid/v7"
import { parseIp } from "@spy4x/net/ip"

export type { EmailSender, SendFailure, SendResult, SendSuccess } from "./sender.ts"

/** The request ids Hono's `hono/request-id` middleware accepts; no space or line break. */
const REQUEST_ID = /^[\w=-]{1,255}$/

/** Placeholder that replaces a credential in any string this module reports. */
export const REDACTED_CREDENTIAL = "<REDACTED:CREDENTIAL>"

/** Connection settings. Explicit by design: this library never reads the environment. */
export interface SmtpOptions {
  /** Relay hostname, e.g. `smtp.example.com`. */
  host: string
  /** Relay port. `465` selects implicit TLS; every other port starts in the clear. */
  port: number
  /** SMTP AUTH username. */
  user: string
  /** SMTP AUTH password. Never logged, never returned in a result. */
  pass: string
  /** `From` mailbox: a bare address, or `Name <addr>` / `"Name" <addr>` for a display name. */
  from: string
  /**
   * Implicit TLS. Defaults to `true` for port 465 and `false` otherwise, which is
   * the only port where implicit TLS is deployed. Set it explicitly for a relay on
   * a non-standard implicit-TLS port.
   */
  secure?: boolean
  /**
   * Require STARTTLS on a non-implicit-TLS connection. Defaults to `true`.
   *
   * Not nodemailer's default opportunistic upgrade: an opportunistic STARTTLS is stripped by any on-path
   * attacker, who then reads the AUTH exchange. A relay that genuinely cannot do
   * STARTTLS needs `requireTls: false` and an explicit decision to send in the
   * clear.
   */
  requireTls?: boolean
  /** Name announced in EHLO. Defaults to nodemailer's. */
  name?: string
  /** Milliseconds before the TCP connect is abandoned. Defaults to 10 000. */
  connectionTimeoutMs?: number
  /** Milliseconds to wait for the server greeting. Defaults to 10 000. */
  greetingTimeoutMs?: number
  /** Milliseconds of socket inactivity before the connection is dropped. Defaults to 60 000. */
  socketTimeoutMs?: number
  /**
   * Sink for the one line each send attempt logs: `[email:smtp]
   * outcome=<sent|rejected|failed|refused> requestId=<id> ip=<ip>`, `ip=` only when the
   * message's `trace` has one. `refused` is a message that failed validation before any send.
   * A replaced request id adds `requestIdReplaced=1`; an `ip` that is not an IP logs `ip=invalid`.
   * Defaults to `console.log`. The line names no recipient unless {@link logRecipients} is set,
   * and never a credential. A sink that throws never changes the send's result.
   */
  log?: (line: string) => void
  /**
   * Append ` to=<recipients>` (the envelope, comma-joined) to the `sent`, `rejected` and
   * `failed` lines. Defaults to `false`: a log keeps no subscriber's address. A `refused`
   * line never carries it.
   */
  logRecipients?: boolean
}

/** The slice of a nodemailer transport this adapter calls. */
export interface SmtpTransport {
  /** Hand one already-assembled message to the transport. */
  sendMail(message: SendMailOptions): Promise<SmtpSendInfo>
}

/** Nodemailer attaches individual refusal errors to the envelope error. */
interface SmtpError {
  code?: string
  command?: string
  responseCode?: number
  recipient?: string
  rejected?: string[]
  rejectedErrors?: SmtpError[]
}

/** The slice of a nodemailer send result this adapter reads. */
export interface SmtpSendInfo {
  /** Recipients the server accepted, when the transport reports them. */
  accepted?: readonly string[]
  /** Recipients the server refused, when the transport reports them. */
  rejected?: readonly string[]
  /** Message id the transport assigned. */
  messageId?: string
}

/**
 * Builds a transport from a connection configuration.
 *
 * The injection point that makes this adapter testable without a socket. The
 * default one loads nodemailer and calls `createTransport`; a test passes a
 * function that records the configuration and the message and returns a stub, so
 * argument assembly is asserted on the real object that would have reached the
 * network.
 */
export interface SmtpTransportFactory {
  (config: SMTPTransportOptions): SmtpTransport
}

/**
 * Create a sender for one SMTP configuration.
 *
 * @param options Connection settings and the `from` mailbox.
 * @param factory Transport builder. Defaults to nodemailer; inject one in a test
 * (or to wrap the transport) and this module never loads nodemailer.
 * @throws {TypeError|RangeError} on an empty `host`/`user`/`pass`/`from`, an
 * out-of-range `port`, or a malformed `from` mailbox — a configuration error is a
 * deploy-time bug and fails here rather than on the first message.
 */
export function createSmtpSender(
  options: SmtpOptions,
  factory?: SmtpTransportFactory,
): EmailSender {
  const config = transportConfig(options)
  const from = parseAddress(options.from)
  const matcher = credentialMatcher(options)
  const log = options.log ?? ((line: string) => console.log(line))

  // Per-sender, not per-module: one transport belongs to this configuration and is
  // built on the first send, so constructing a sender opens nothing. A failed load
  // is not kept, so the next send tries again instead of failing until a restart.
  const resolveTransport = cacheUntilRejected(() =>
    factory === undefined ? loadNodemailerTransport(config) : Promise.resolve(factory(config))
  )

  return {
    async send(message: EmailMessage): Promise<SendResult> {
      // Tracing never stops a mail: a value that could inject a header or a log line is
      // replaced or masked instead of failing the send. A refused message is traced too, and
      // its `trace` is unchecked, so any shape is read without throwing.
      const given: unknown = message?.trace
      const { requestId: givenId, ip: givenIp }: Record<string, unknown> =
        typeof given === "object" && given !== null ? given as Record<string, unknown> : {}
      const replaced = givenId !== undefined &&
        (typeof givenId !== "string" || !REQUEST_ID.test(givenId))
      const requestId = givenId === undefined || replaced ? uuidV7() : givenId as string
      const ip = givenIp === undefined
        ? ""
        : ` ip=${typeof givenIp === "string" && parseIp(givenIp) !== null ? givenIp : "invalid"}`
      const trace = `requestId=${requestId}${replaced ? " requestIdReplaced=1" : ""}${ip}`
      // A log sink that throws never changes what a send returns: the mail may already be out.
      const logSend = (outcome: string, to = "") => {
        try {
          log(`[email:smtp] outcome=${outcome} ${trace}${to}`)
        } catch { /* logging never changes a send */ }
      }

      let parsed: MessageAddresses
      try {
        assertSendableMessage(message)
        parsed = parseMessageAddresses(message)
      } catch (error) {
        // Nothing was sent and nothing will be: a bad recipient list fails the
        // whole message rather than quietly dropping the entry that did not parse.
        // No `to=`: the recipients did not parse and could inject a log line.
        logSend("refused")
        return {
          ok: false,
          error: redact(describeError(error), matcher),
          accepted: [],
          rejected: [],
          duplicates: [],
        }
      }

      const { recipients, replyTo } = parsed
      const envelope = recipients.addresses.map((address) => address.address)
      const to = options.logRecipients ? ` to=${envelope.join(",")}` : ""

      try {
        const info = await (await resolveTransport()).sendMail(
          mailOptions(message, from, recipients.addresses, replyTo?.addresses, requestId),
        )
        let accepted = info.accepted?.slice()
        const rejected = info.rejected === undefined ? [] : [...info.rejected]

        // A partial send is a failure. Reporting the accepted subset as success
        // would hide the recipients who never got the mail.
        if (rejected.length > 0) {
          if (accepted === undefined) {
            const refused = new Set(rejected.map((address) => address.toLowerCase()))
            accepted = envelope.filter((address) => !refused.has(address.toLowerCase()))
          }
          logSend("rejected", to)
          return {
            ok: false,
            accepted,
            rejected,
            duplicates: recipients.duplicates,
            error: redact(
              `SMTP send failed (${options.host}): server rejected ${rejected.length} of ` +
                `${envelope.length} recipient(s)`,
              matcher,
            ),
          }
        }

        logSend("sent", to)
        return {
          ok: true,
          accepted: accepted ?? envelope,
          duplicates: recipients.duplicates,
          messageId: info.messageId,
        }
      } catch (error) {
        logSend("failed", to)
        const smtp = error as SmtpError | null
        const code = smtp?.responseCode
        const responseCode = typeof code === "number" && Number.isInteger(code) &&
            code >= 200 && code < 600
          ? code
          : undefined
        const refused = smtp?.code === "EENVELOPE" && smtp.command === "RCPT TO" &&
            Array.isArray(smtp.rejected)
          ? smtp.rejected
          : []
        // Nodemailer picks one reply for a group. Only classify a single, unambiguous refusal.
        const refusedAddresses = new Set(refused)
        const rejected = envelope.filter((address) => refusedAddresses.has(address))
        const details = smtp?.rejectedErrors
        const soleRefusal = envelope.length === 1 && refused.length === 1 &&
          rejected.length === 1 &&
          (smtp?.recipient === undefined || smtp.recipient === envelope[0]) &&
          (details === undefined ||
            (Array.isArray(details) && details.length === 1 &&
              details[0]?.recipient === envelope[0] && details[0].code === "EENVELOPE" &&
              details[0].command === "RCPT TO" &&
              details[0].responseCode === responseCode))
        return {
          ok: false,
          accepted: [],
          rejected,
          kind: soleRefusal && responseCode !== undefined && responseCode >= 400
            ? responseCode >= 500 ? "permanent" : "temporary"
            : "unknown",
          ...(responseCode !== undefined && { responseCode }),
          duplicates: recipients.duplicates,
          error: smtpDiagnostic(
            `SMTP send failed (${options.host}, ${envelope.length} recipient(s)): ` +
              describeError(error),
            matcher,
            envelope,
          ),
        }
      }
    },
  }
}

/**
 * Assemble the nodemailer connection configuration.
 *
 * `debug` and `logger` are absent on purpose and must stay absent: `debug: true`
 * writes the full SMTP conversation to the logger, and that conversation contains
 * the base64 AUTH-LOGIN exchange — a transporter with `debug` on leaks the
 * password to whatever collects stdout.
 *
 * `disableFileAccess` and `disableUrlAccess` are set because nodemailer will read
 * `path` and fetch `href` for an attachment. {@link EmailMessage} has neither
 * field, but an option object is only a type at compile time, so the transport is
 * told to refuse both rather than trusting the shape of what it is handed.
 *
 * @throws {TypeError|RangeError} on a missing or out-of-range setting.
 */
function transportConfig(options: SmtpOptions): SMTPTransportOptions {
  requireSetting(options.host, "host")
  requireSetting(options.user, "user")
  requireSetting(options.pass, "pass")
  requireSetting(options.from, "from")
  if (!Number.isInteger(options.port) || options.port < 1 || options.port > 65535) {
    throw new RangeError(`SmtpOptions.port must be 1–65535, got ${options.port}`)
  }

  const secure = options.secure ?? options.port === 465
  const config: SMTPTransportOptions = {
    host: options.host,
    port: options.port,
    secure,
    auth: { user: options.user, pass: options.pass },
    disableFileAccess: true,
    disableUrlAccess: true,
  }

  // Only meaningful on a plaintext port: with `secure: true` the connection is
  // already TLS before EHLO.
  if (!secure && (options.requireTls ?? true)) config.requireTLS = true
  if (options.name !== undefined) config.name = options.name
  config.connectionTimeout = timeout(options.connectionTimeoutMs, `connectionTimeoutMs`, 10_000)
  config.greetingTimeout = timeout(options.greetingTimeoutMs, `greetingTimeoutMs`, 10_000)
  config.socketTimeout = timeout(options.socketTimeoutMs, `socketTimeoutMs`, 60_000)

  return config
}

/**
 * Assemble the message nodemailer sends.
 *
 * The one behavioural fix carried here: `text` and `html` are each set only when
 * the caller supplied a non-blank one, and neither is derived from the other.
 * Deriving `html` from `text` would send a text-only message as
 * `multipart/alternative` whose HTML half is the plain text verbatim, so any `<`
 * in the body would be parsed as markup.
 *
 * `replyTo` arrives already parsed by the same function as `to`, and
 * the key is set only when the caller gave one, so an omitted `replyTo` leaves the
 * options object exactly as it was before the field existed.
 */
function mailOptions(
  message: EmailMessage,
  from: EmailAddress,
  recipients: readonly EmailAddress[],
  replyTo: readonly EmailAddress[] | undefined,
  requestId: string,
): SendMailOptions {
  const options: SendMailOptions = {
    from: mailbox(from),
    to: recipients.map(mailbox),
    subject: message.subject,
    headers: {
      ...(message.listUnsubscribe && listUnsubscribeHeaders(message.listUnsubscribe)),
      "X-Request-Id": requestId,
    },
  }

  if (replyTo !== undefined) options.replyTo = replyTo.map(mailbox)
  if (hasBody(message.text)) options.text = message.text
  if (hasBody(message.html)) options.html = message.html
  if (message.attachments !== undefined && message.attachments.length > 0) {
    options.attachments = message.attachments.map((attachment) => ({
      filename: attachment.filename,
      content: attachment.content,
      contentType: attachment.contentType,
      encoding: "utf8",
    }))
  }

  return options
}

/**
 * A parsed mailbox in the shape nodemailer's address fields accept.
 *
 * The object form, not a formatted string, is what gets a display name encoded
 * per RFC 2047 and folded correctly — formatting it here would hand nodemailer a
 * pre-encoded string it then encodes again.
 */
function mailbox(address: EmailAddress): string | { name: string; address: string } {
  return address.name === undefined
    ? address.address
    : { name: address.name, address: address.address }
}

/**
 * What `redact` needs to recognise a credential.
 *
 * Three different things, because a credential reaches an error string in three
 * shapes and they are not reducible to one another: the raw `user:pass`, a base64
 * SASL blob, and a base64 blob whose password is not a substring of any
 * enumerable form.
 */
interface CredentialMatcher {
  /** Exact strings to replace, longest first so `user:pass` goes before the bare `pass`. */
  forms: string[]
  /** AUTH PLAIN structurally: `\0user\0`, which identifies a PLAIN blob at any password length. */
  plainSentinel: string
  /** `user:pass`, the connection-string form, for the decoded scan. */
  userPass: string
  /** The raw password, for the decoded scan. */
  pass: string
}

/**
 * The shortest credential form redaction looks for, exact or inside a decoded base64 run.
 *
 * Shorter values are skipped because a one- or two-character password would otherwise
 * match inside ordinary words and turn `b@example.com` into `b@exam<REDACTED>le.com`,
 * hiding what went wrong. A password that short is guessable anyway, and every blob
 * nodemailer sends for it is still matched: padded base64 is at least four characters, and
 * the PLAIN and `user:pass` blobs carry the user name. {@link CredentialMatcher.plainSentinel}
 * keeps the PLAIN case covered at any password length.
 */
const MIN_SCANNABLE_CREDENTIAL = 4

/** A run long enough to be a SASL blob: base64, base64url, padded or not. */
const BASE64_RUN_PATTERN = /[A-Za-z0-9+/=_-]{12,}/g

/**
 * Every textual form of the credentials that could reach an error string.
 *
 * The blob list is the fix for the bug this shipped with. AUTH LOGIN sends
 * `base64(pass)` on its own, so covering it looked sufficient. But nodemailer's
 * `smtp-connection` lists PLAIN *first* among the advertised mechanisms, picks the
 * first one it can run or falls back to `'PLAIN'`, and the PLAIN payload is
 * `base64("\0" + user + "\0" + pass)`. Base64 groups by three bytes, so
 * `base64(pass)` is a substring of the PLAIN blob only when `len(user) ≡ 1 (mod 3)`
 * — for every other username length the password was recoverable from the error
 * by decoding the blob. All three blobs are therefore enumerated, each in every
 * mangling a logging or transport layer applies: padded, unpadded, base64url
 * (`-_`), `+` rewritten to a space by `application/x-www-form-urlencoded`, and
 * percent-encoded.
 */
function credentialMatcher(options: SmtpOptions): CredentialMatcher {
  const forms = new Set<string>()

  for (const blob of [options.pass, `${options.user}:${options.pass}`, plainPayload(options)]) {
    if (blob === "") continue
    forms.add(blob)
    forms.add(encodeURIComponent(blob))
    for (const encoded of base64Variants(blob)) forms.add(encoded)
  }

  return {
    forms: [...forms]
      .filter((form) => form.length >= MIN_SCANNABLE_CREDENTIAL)
      .sort((a, b) => b.length - a.length),
    plainSentinel: options.user.length >= 2 ? `\0${options.user}\0` : "",
    userPass: `${options.user}:${options.pass}`,
    pass: options.pass,
  }
}

/** The AUTH PLAIN payload nodemailer builds: `\0user\0pass`, authorization identity omitted. */
function plainPayload(options: SmtpOptions): string {
  return `\0${options.user}\0${options.pass}`
}

/** One credential string in every base64 mangling a downstream layer can produce. */
function base64Variants(text: string): string[] {
  const padded = encodeBase64(new TextEncoder().encode(text))
  const unpadded = padded.replace(/=+$/, "")

  return [
    padded,
    unpadded,
    unpadded.replaceAll("+", "-").replaceAll("/", "_"),
    padded.replaceAll("+", " "),
    encodeURIComponent(padded),
    encodeURIComponent(unpadded),
  ]
}

/**
 * Replace every credential in `text` with {@link REDACTED_CREDENTIAL}.
 *
 * Two layers, and the second is what makes this a closed class rather than a
 * fixed list. The first replaces the exact forms above. The second walks every
 * base64-ish run in what is left, decodes it — padding restored, base64url
 * normalized, percent-encoding undone — and replaces the run when the decoded
 * bytes obviously contain the credentials. A matcher that only knew pre-computed
 * forms is always one encoding behind the layer that produced the string; this
 * one decodes and looks.
 */
function redact(text: string, matcher: CredentialMatcher): string {
  let redacted = text
  for (const form of matcher.forms) redacted = redacted.replaceAll(form, REDACTED_CREDENTIAL)
  return redacted.replace(
    BASE64_RUN_PATTERN,
    (run) => revealsCredential(run, matcher) ? REDACTED_CREDENTIAL : run,
  )
}

/**
 * True when decoding `run` surfaces a credential.
 *
 * The `plainSentinel` test carries the PLAIN case at any password length; the
 * `userPass` and `pass` tests catch payloads that are not one of the enumerated
 * blobs, and are length-gated per {@link MIN_SCANNABLE_CREDENTIAL}. Over-redaction
 * is the safe direction here: a diagnostic loses a token, the credential does not
 * leave the process.
 */
function revealsCredential(run: string, matcher: CredentialMatcher): boolean {
  for (const decoded of decodeCandidates(run)) {
    if (matcher.plainSentinel !== "" && decoded.includes(matcher.plainSentinel)) return true
    if (matcher.userPass.length >= MIN_SCANNABLE_CREDENTIAL) {
      if (decoded.includes(matcher.userPass)) return true
    }
    if (matcher.pass.length >= MIN_SCANNABLE_CREDENTIAL && decoded.includes(matcher.pass)) {
      return true
    }
  }
  return false
}

/**
 * Every plausible meaning of a run of base64-ish characters.
 *
 * `decodeBase64` throws on anything that is not base64, so each attempt is
 * guarded: a run that is really a message id or a hostname decodes to nothing and
 * is left alone.
 */
function decodeCandidates(run: string): string[] {
  const decoded: string[] = []
  const utf8 = new TextDecoder()

  for (const variant of [run, run.replaceAll("-", "+").replaceAll("_", "/")]) {
    const bytes = tryDecodeBase64(variant)
    if (bytes !== undefined) decoded.push(utf8.decode(bytes))
  }

  const percentDecoded = tryDecodePercent(run)
  if (percentDecoded !== undefined) {
    decoded.push(percentDecoded)
    // The order matters downstream: a URL layer wrapping a base64 blob leaves a
    // percent-encoded base64 string, so percent-decode then base64-decode.
    const bytes = tryDecodeBase64(percentDecoded)
    if (bytes !== undefined) decoded.push(utf8.decode(bytes))
  }

  return decoded
}

/**
 * Base64-decode, or `undefined` when `value` is not base64. Padding is optional: `@std/encoding`
 * accepts a blob with its `=` stripped, all or one of two, as a logging layer leaves it.
 */
function tryDecodeBase64(value: string): Uint8Array | undefined {
  try {
    return decodeBase64(value)
  } catch {
    return undefined
  }
}

/** Percent-decode, or `undefined` when the value is not percent-encoded. */
function tryDecodePercent(value: string): string | undefined {
  if (!value.includes("%")) return undefined
  try {
    return decodeURIComponent(value)
  } catch {
    return undefined
  }
}

/** Placeholder for a recipient address in an error: callers log that text. */
const REDACTED_EMAIL = "<REDACTED:EMAIL>"

/** UTF-16 code units of diagnostic to scan, including the prefix and redaction markers. */
const MAX_SMTP_DIAGNOSTIC_LENGTH = 4096

/**
 * Anything shaped like an address: a quoted or unquoted local part, `@`, a domain.
 * A server may echo a recipient in a form the envelope does not hold (the domain in
 * punycode, the local part quoted), so the exact match cannot be the only one. Each part is
 * capped at 254 characters, the longest addr-spec, so a long error without an `@` costs a
 * bounded scan from every position rather than one to the end of the text.
 */
const ADDRESS_SHAPE_PATTERN =
  /(?:"(?:[^"\\\r\n]|\\.){0,254}"|[^\s<>()[\]\\,;:"']{1,254})@[^\s<>()[\]\\,;:"']{1,254}/g

/** `text` with every address of `addresses` replaced, in any letter case, as a server echoes it. */
function hideAddresses(text: string, addresses: readonly string[]): string {
  let hidden = text
  for (const address of addresses) {
    const pattern = new RegExp(address.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "gi")
    hidden = hidden.replace(pattern, REDACTED_EMAIL)
  }
  return hidden
}

/** `text` with every address-shaped token replaced. Over-masking is the safe direction. */
function hideAddressShapes(text: string): string {
  return text.replace(ADDRESS_SHAPE_PATTERN, REDACTED_EMAIL)
}

/**
 * A credential can consume any part of a mailbox, including the @ itself. When both
 * occur in the original diagnostic, keep only the count and the credential marker.
 */
function smtpDiagnostic(
  text: string,
  matcher: CredentialMatcher,
  envelope: readonly string[],
): string {
  const summary = `SMTP send failed (${envelope.length} recipient(s)): `
  const tooLong = summary + "server diagnostic omitted (too long)"
  if (text.length > MAX_SMTP_DIAGNOSTIC_LENGTH) return tooLong
  const scrubbed = redact(text, matcher)
  if (scrubbed.length > MAX_SMTP_DIAGNOSTIC_LENGTH) return tooLong
  if (!text.includes("@")) return scrubbed
  if (scrubbed !== text) return summary + REDACTED_CREDENTIAL

  const masked = hideAddresses(text, envelope)
  if (masked.length > MAX_SMTP_DIAGNOSTIC_LENGTH) return tooLong
  const result = hideAddressShapes(masked)
  return result.length > MAX_SMTP_DIAGNOSTIC_LENGTH ? tooLong : result
}

/** A message for a thrown value that may not be an `Error`. */
function describeError(error: unknown): string {
  if (error instanceof Error) return error.message === "" ? error.name : error.message
  return String(error)
}

/** The most milliseconds a timer holds; Node fires a larger delay after 1 ms. */
const MAX_TIMER_MS = 2 ** 31 - 1

/**
 * A timeout option, or its default when omitted.
 *
 * @throws {RangeError} when the value is not between 1 and {@link MAX_TIMER_MS}.
 */
function timeout(value: number | undefined, name: string, fallback: number): number {
  if (value === undefined) return fallback
  if (!(value >= 1 && value <= MAX_TIMER_MS)) {
    throw new RangeError(`SmtpOptions.${name} must be 1–${MAX_TIMER_MS} ms, got ${value}`)
  }
  return value
}

/** Reject a configuration value the transport cannot use. */
function requireSetting(value: string, name: string): void {
  if (typeof value !== "string" || value.trim() === "") {
    throw new TypeError(`SmtpOptions.${name} is required`)
  }
}

/**
 * Load nodemailer and build a transport, on first use.
 *
 * The import is dynamic so that a caller that injects its own factory never evaluates
 * nodemailer. Loaded here, it costs one module evaluation on the first real send and
 * nothing else.
 */
async function loadNodemailerTransport(config: SMTPTransportOptions): Promise<SmtpTransport> {
  const { default: nodemailer } = await import("nodemailer")
  return nodemailer.createTransport(config)
}
