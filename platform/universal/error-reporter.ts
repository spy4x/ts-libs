/**
 * A small error reporter that posts Sentry's envelope format, which GlitchTip and Sentry accept.
 * It runs in a browser, a worker and on a server, and imports nothing.
 *
 * What it never sends: cookies, request or response headers and bodies, form values, query strings
 * or fragments. It reads no `document`, `localStorage` or `navigator`. A message and a stack trace
 * are free text, so secrets named in them (`token=…`, `Bearer …`, a URL's query) are masked first.
 *
 * It fails open: a tracker that is down, slow or unreachable never throws into the app. Without a
 * DSN it is off and makes no request.
 *
 * @module
 */

import { SCHEMELESS_CREDENTIALS, SPACE_IN_PASSWORD } from "./error-reporter-patterns.ts"
import { uuidV7 } from "./uuid.ts"

/** Where a report goes: the envelope URL and the public key a DSN carries. */
export interface ParsedDsn {
  /** `https://host/api/<project>/envelope/`, with any path prefix of the DSN kept. */
  endpoint: string
  /** The DSN's public key. It only identifies the project; it cannot read anything back. */
  publicKey: string
}

/** What the reporter needs; only `dsn` is required, and an empty one turns the reporter off. */
export interface ErrorReporterOptions {
  /** `https://<publicKey>@<host>/<project>`. Missing, empty or invalid means off. */
  dsn: string | undefined
  /** The deployment, such as `prod`. */
  environment?: string
  /** The build, such as a commit sha. */
  release?: string
  /** Share of errors sent, from 0 to 1. Defaults to 1. */
  sampleRate?: number
  /**
   * Most reports sent in one session (one page load, or one process), or in one `windowMs` when
   * that is set. Defaults to 20.
   */
  maxPerSession?: number
  /**
   * Makes the cap a rate: the count starts again every `windowMs` milliseconds, so a process that
   * runs for weeks keeps reporting. Unset, the cap lasts the whole session.
   */
  windowMs?: number
  /** The page's address, read when a report is made. Its query and fragment are masked. */
  pageUrl?: () => string | undefined
  /** Path segments that follow one of these names are secrets (`invite` masks `/invite/<token>`). */
  redactPathAfter?: string[]
  /**
   * Milliseconds a send may take before it is abandoned and `report` resolves to `false`, so a
   * collector that never answers cannot hold up the request being reported. Defaults to 5000.
   */
  timeoutMs?: number
  /** Replaces the global `fetch`; tests use it. */
  fetch?: typeof fetch
  /** Replaces `Math.random`; tests use it. */
  random?: () => number
  /** Replaces the clock, in milliseconds; tests use it. */
  now?: () => number
}

/** Extra facts one report may carry. Nothing else of the surroundings is ever read. */
export interface ReportContext {
  /** Short labels, such as the API's request id. Values are masked like any text. */
  tags?: Record<string, string>
  /** The request that failed on a server: its method and path, never its query or headers. */
  request?: { method: string; path: string }
}

/** The target of `install`: `window`, or anything with `addEventListener`. */
export interface ErrorEventTarget {
  /** Listens for `error` and `unhandledrejection`; `any` because each event has its own type. */
  // deno-lint-ignore no-explicit-any
  addEventListener(type: string, listener: (event: any) => void): void
}

/** What `createErrorReporter` returns. */
export interface ErrorReporter {
  /** `false` when there is no valid DSN: no call to this reporter makes a request. */
  readonly enabled: boolean
  /** Reports one thrown value. Resolves to whether a report was sent; never rejects. */
  report(error: unknown, context?: ReportContext): Promise<boolean>
  /** Reports every `error` and `unhandledrejection` event of `target`. Does nothing when off. */
  install(target: ErrorEventTarget): void
}

/** The DSN's endpoint and key, or `null` when `dsn` is not a valid `https://key@host/project`. */
export function parseDsn(dsn: string | undefined): ParsedDsn | null {
  if (!dsn) return null
  try {
    const url = new URL(dsn)
    if (url.protocol !== "https:" && url.protocol !== "http:") return null
    const parts = url.pathname.split("/").filter(Boolean)
    const project = parts.pop()
    if (!url.username || !project) return null
    const prefix = parts.length ? `/${parts.join("/")}` : ""
    return {
      endpoint: `${url.protocol}//${url.host}${prefix}/api/${project}/envelope/`,
      publicKey: decodeURIComponent(url.username),
    }
  } catch {
    return null
  }
}

const MASK = "<REDACTED>"
/** Longest free text masked and sent: the masking patterns slow down sharply on long input. */
const MAX_TEXT = 4000
/** Longest function name kept in a stack frame. */
const MAX_FUNCTION = 200
/** Most stack frames kept, newest first. */
const MAX_FRAMES = 50
/** Longest stack line matched against the frame patterns. */
const MAX_FRAME_LINE = 1000
const SECRET_NAME = String
  .raw`(?:pass(?:word|wd)?|pwd|token|secret|api[_-]?key|auth(?:orization)?|cookie|session|otp)`

/**
 * An http(s) or ws(s) address whose password may hold a `/`, `?`, `#` or `\`: a host with a `:`
 * followed by a first part (path segment, query or fragment) with an `@` after its start, or a
 * first part with a `:` and then an `@`. Each run stops at its first `:` or break, so the pattern
 * takes linear time.
 */
const PASSWORD_IN_WEB_PATH =
  /^[a-z][a-z\d+.-]*:\/\/(?:[^/?#\\:]*:[^/?#\\]*[/?#\\][^/?#\\@]+@|[^/?#\\]*[/?#\\][^/?#\\:]*:[^/?#\\@]*@)/i
/** Schemes whose addresses the platform parses as the web does, with a host, port and path. */
const WEB_SCHEMES = ["http:", "https:", "ws:", "wss:"]

/**
 * `url` as origin and path, with credentials dropped and any query or fragment masked
 * (`?<REDACTED>`, `#<REDACTED>`).
 *
 * A password that holds a `/`, `?`, `#` or `\` ends the host early, so the platform reads the rest
 * of it as the path or query. So an address is masked whole, as `scheme://<REDACTED>`, when a `:`
 * and one of those characters stand anywhere between its `://` and its last `@`
 * (`postgres://app:12/x/a@db/app`, `postgres://ap/p:12@db/app`, `postgres://a/b/c:REST@db`).
 *
 * An http(s) or ws(s) address is masked so only when the `@` stands in the first part after the
 * host and not at its start: `https://app:12/a@db/app`. Such an address with a port and an `@`
 * at the start of a segment (`http://localhost:5173/@fs/…`), in a later segment
 * (`…/.pnpm/react@18.3.1/…`) or in a query after a path (`/page?t=12:30&u=bob@x.com`) is a page or
 * a dev server's module, and stays. The price: an http(s) or ws(s) password that starts with a
 * port number, holds a `/` and has its `@` in a later segment or at the start of one still shows
 * its part after the first `/`: `https://app:12/x/REST@db/app`, `https://app:12/REST/@db`,
 * `https://app:12/@REST@db`. The platform reads each as host `app`, port 12 and a path, the same
 * as a Vite address. Every other scheme is masked in these shapes.
 */
export function scrubUrl(url: string, redactPathAfter: string[] = []): string {
  try {
    const parsed = new URL(url)
    // Any other scheme: a `:` and one of those characters anywhere before the last `@`.
    const beforeAt = /^[a-z][a-z\d+.-]*:\/\/(.*)@/is.exec(url)?.[1] ?? ""
    const hidesPassword = WEB_SCHEMES.includes(parsed.protocol)
      ? PASSWORD_IN_WEB_PATH.test(url)
      : beforeAt.includes(":") && /[/?#\\]/.test(beforeAt)
    if (hidesPassword) return `${parsed.protocol}//${MASK}`
    const segments = parsed.pathname.split("/")
    for (let i = 1; i < segments.length; i++) {
      if (redactPathAfter.includes(segments[i - 1]) && segments[i]) segments[i] = MASK
    }
    // `origin` is "null" for every scheme but http(s) and ws(s), such as `file:` or `postgres:`.
    const origin = parsed.origin !== "null"
      ? parsed.origin
      : `${parsed.protocol}${/^[^:]+:\/\//.test(url) ? `//${parsed.host}` : ""}`
    const query = parsed.search ? `?${MASK}` : ""
    const fragment = parsed.hash ? `#${MASK}` : ""
    return `${origin}${segments.join("/")}${query}${fragment}`
  } catch {
    // Not a URL the platform can parse: a relative script path, or an address an error quotes
    // because it is malformed. Drop everything up to the last `@` after `://`, then mask the query
    // and fragment.
    const clean = url.replace(/^([a-z][a-z\d+.-]*:\/\/)\S*@/i, "$1")
    const hashAt = clean.indexOf("#")
    const beforeHash = hashAt === -1 ? clean : clean.slice(0, hashAt)
    const hash = hashAt === -1 ? "" : clean.slice(hashAt + 1)
    const queryAt = beforeHash.indexOf("?")
    const base = queryAt === -1 ? beforeHash : beforeHash.slice(0, queryAt)
    const query = queryAt === -1 ? "" : beforeHash.slice(queryAt + 1)
    return `${base}${query ? `?${MASK}` : ""}${hash ? `#${MASK}` : ""}`
  }
}

/**
 * An address in free text: its scheme and `://`, then all up to a space, quote or bracket, but a
 * last `:`, which may start the value of a secret name (`postgres://host,password: …`). The scheme
 * may follow a `_` or a digit, as in `_postgres://…`.
 */
const ADDRESS_SCHEME = String.raw`[a-z][a-z\d+.-]{0,30}://`
const ADDRESS = new RegExp(String.raw`(${ADDRESS_SCHEME})[^\s"'<>)]*[^\s"'<>):]`, "gi")
/**
 * Text up to its last character that may end an address or its host: the start of a path, query or
 * fragment, a separator between fields, a quote or a bracket.
 */
const UP_TO_BREAK = /^\S*[/?#&=,;\\"'<>()[\]{}]/
/**
 * The `://` of an unsure address, marked: an empty user name, which `scrubUrl` never keeps. Text
 * that arrives with one is masked the same way.
 */
const UNSURE = "://@"
/** An address marked `UNSURE`, with the rest of its word. */
const UNSURE_TO_END = /:\/\/@\S*/g
/**
 * Matches a value wrapped in `backslashes` backslashes and `quote` (such as `\"…\"` or
 * `\\\"…\\\"`), handling inner escaped quotes and backslashes at that nesting depth. The
 * backslash branches are disjoint on maximal runs so unmatched input stays linear.
 */
function escapedQuotedValue(quote: string, backslashes: number): string {
  const step = (backslashes + 1) * 2
  const lower = backslashes > 1 ? String.raw`|\\{1,${backslashes - 1}}[^\\\n]` : ""
  return String.raw`\\{${backslashes}}${quote}` +
    String.raw`(?:[^\\\n]|\\{${step}}|\\{${backslashes + 1},${step - 1}}[^\\\n]` +
    String.raw`|\\{${backslashes}}[^${quote}\\\n]${lower})*\\{${backslashes}}${quote}`
}
const HEADER_NAME = String.raw`(authorization|proxy-authorization|set-cookie|cookie)`
/**
 * A header line is secret to its end (`Cookie: a=1; b=2`, `Authorization: Basic …`), unless both
 * the header name and its value are quoted or escaped-quoted (as in nested JSON), in which case
 * `SECRET_VALUE` masks the value and keeps sibling fields.
 */
const HEADER_SECRET = new RegExp(
  String.raw`(?:(\\{0,7}["'])\b${HEADER_NAME}\1\s*[:=](?![ \t]*\\{0,7}["'])` +
    String.raw`|\b${HEADER_NAME}\s*[:=])[^\n]*`,
  "gi",
)
/**
 * Anything named like a secret, then its value: quoted (plain or escaped as in nested JSON),
 * with escaped quotes inside, to the end of its line when the quote never closes, or else up to
 * the end of its word. The runs around the name and key backslashes are bounded, so that a long
 * run of names such as `otp-otp-…` or backslashes takes linear time.
 */
const SECRET_VALUE = new RegExp(
  String.raw`((?:\\{0,7}["'])?[\w-]{0,40}${SECRET_NAME}[\w-]{0,40}(?:\\{0,7}["'])?\s*[=:]\s*)` +
    `(${
      [
        String.raw`"(?:[^"\\]|\\.)*"`,
        String.raw`'(?:[^'\\]|\\.)*'`,
        ...[7, 3, 1].flatMap((n) => [escapedQuotedValue(`"`, n), escapedQuotedValue(`'`, n)]),
        String.raw`\\{1,7}["'][^\n]*`,
        String.raw`["'][^\n]*`,
        String.raw`\S+`,
      ].join("|")
    })`,
  "gi",
)

/**
 * One word of free text with its addresses scrubbed by `scrubUrl`, and the unsure ones marked.
 *
 * A password that was not encoded may hold a `/`, `?`, `#`, quote or bracket. The platform ends the
 * host there, or `scrubText` ends the address there, so `scrubUrl` alone would keep a part of the
 * password. The same text may also be an address followed by something else that holds an `@`: a
 * field of a logged body, a second address, a query with an e-mail address. The two cannot be told
 * apart. So an address is unsure when such a character stands after its `://` and an `@` stands
 * later in the word. It gets an `@` after its `://` here, and `scrubText` masks it with the rest of
 * its word once the values of secret names are masked.
 */
function scrubAddresses(word: string, redactPathAfter: string[], command: boolean): string {
  const upToAt = word.slice(0, word.lastIndexOf("@") + 1)
  // Where the last such character before the word's last `@` ends, or 0 without one.
  const unsureBefore = UP_TO_BREAK.exec(upToAt)?.[0].length ?? 0
  return word.replace(ADDRESS, (url: string, scheme: string, offset: number) => {
    // Keep escapes before a closing quote or whitespace. URL would turn the backslash
    // into a path separator or discard it with the query.
    const escaped = command && url.endsWith("\\") &&
      ((word.slice(offset - 2, offset) === '\\"' && word[offset + url.length] === '"') ||
        (offset + url.length === word.length && /(?:^|[^\\])(?:\\\\)*\\$/.test(url)))
    const clean = escaped
      ? scrubUrl(url.slice(0, -1), redactPathAfter) + "\\"
      : scrubUrl(url, redactPathAfter)
    // An address's own `://` ends where its credentials start, so its slashes do not count.
    if (offset + scheme.length < unsureBefore) return clean.replace("://", UNSURE)
    // Undo only the slash URL added to a quoted origin. Keep every other scrubUrl change.
    const quote = word[offset - 1]
    // ADDRESS includes a closing backtick. A bare host placeholder also loses its case.
    // Only undo those normalizations when no credentials or suffix were scrubbed.
    if (command && quote === "`" && url.endsWith("`") && clean === url + "/") return url
    if (
      command && /^https?:\/\/\$\{[A-Za-z_]\w*\}$/.test(url) && clean === url.toLowerCase() + "/"
    ) return url
    if (
      command && (quote === '"' || quote === "'") && word[offset + url.length] === quote &&
      clean === url + "/"
    ) return clean.slice(0, -1)
    return clean
  })
}

/** The longest word a cut drops whole: longer than any token, shorter than a blob of text. */
const MAX_CUT_WORD = 200

/**
 * `text` cut to `MAX_TEXT` characters. A word of at most `MAX_CUT_WORD` characters that the cut
 * splits is dropped, so the first part of a token, too short for its pattern, is never kept; a
 * longer one stays, so a message without spaces is not emptied.
 */
function cutAtWord(text: string): string {
  if (text.length <= MAX_TEXT) return text
  const cut = text.slice(0, MAX_TEXT)
  const last = /\S+$/.exec(cut)?.[0] ?? ""
  return /\S/.test(text[MAX_TEXT]) && last.length <= MAX_CUT_WORD
    ? cut.slice(0, cut.length - last.length)
    : cut
}

/**
 * A PEM private key block or a PGP private key block, to its end line or, cut short, to the end of
 * the text: a key cut before its end line never shows its rest, even past a blank line or a header
 * line such as `Proc-Type:`, which an encrypted key holds before its body.
 */
const PEM_PRIVATE_KEY =
  /-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY( BLOCK)?-----[\s\S]*?(?:-----END [A-Z0-9 ]{0,40}PRIVATE KEY\1-----|$)/g
/** The name of an on-off setting, such as ssh's `PasswordAuthentication`, up to its `=` or `:`. */
const SETTING_NAME = /authentication["']?\s*[=:]\s*$/i
/** The value of an on-off setting, with the quote that may close it. */
const SETTING_VALUE = /^(?:yes|no)["']?$/i

/**
 * Whether `name` and `value` are an on-off setting whose name only looks secret:
 * `PasswordAuthentication=no`. Any other value of such a name is still masked.
 */
function isOnOffSetting(name: string, value: string): boolean {
  return SETTING_NAME.test(name) && SETTING_VALUE.test(value)
}
/** An age secret key, as `age-keygen` prints it. */
const AGE_SECRET_KEY = /\bAGE-SECRET-KEY-1[0-9A-Z]+/gi
/**
 * Tokens known by their prefix, each matched in its own alphabet and length and as a whole word,
 * so a name such as `npm_config_user_agent` or `sk-learn-model` stays: GitHub (`ghp_`, `gho_`,
 * `ghs_`, `ghu_`, `ghr_` and 36 letters or digits; `github_pat_`), GitLab (`glpat-`), Anthropic
 * (`sk-ant-`), OpenAI (`sk-` and 48 letters or digits; `sk-proj-` and the like), Stripe
 * (`sk_live_`, `sk_test_`, `rk_live_`, `rk_test_`), Slack (`xoxb-` and the like), npm (`npm_` and
 * 36 letters or digits) and AWS access key ids (`AKIA`, `ASIA` and 16 capitals or digits).
 */
const PREFIXED_TOKEN = new RegExp(
  String.raw`\b(?:${
    [
      String.raw`gh[opsur]_[A-Za-z0-9]{36}`,
      String.raw`github_pat_[A-Za-z0-9]{20,}_[A-Za-z0-9]{50,}`,
      String.raw`glpat-[\w-]{20,}`,
      String.raw`sk-ant-[a-z]+\d*-[\w-]{40,}`,
      String.raw`sk-(?:proj|svcacct|admin)-[\w-]{40,}`,
      String.raw`sk-[A-Za-z0-9]{48}`,
      String.raw`[rs]k_(?:live|test)_[A-Za-z0-9]{20,}`,
      String.raw`xox[abeprs]-\d+-[A-Za-z0-9-]{10,}`,
      String.raw`npm_[A-Za-z0-9]{36}`,
      String.raw`(?:AKIA|ASIA)[A-Z0-9]{16}`,
    ].join("|")
  })\b`,
  "g",
)

/** A value in a command: quoted, past escaped quotes, or else up to the next space. */
const COMMAND_VALUE = String.raw`("(?:[^"\\]|\\.)*"|'[^']*'|\S+)`
// Match quoted URLs as a whole, including spaces in a path. Track other quotes so a
// closing quote after a header or flag is distinct from the start of a quoted value.
const QUOTED_URL = String.raw`"${ADDRESS_SCHEME}(?:[^"\\]|\\[\s\S])*"?|'${ADDRESS_SCHEME}[^']*'?`
const BARE_URL = String.raw`${ADDRESS_SCHEME}(?:${MASK}|[^\s"';&|<>()])+`

/** Mask the rest of a URL split by shell quotes, after scrub has masked each address. */
function scrubUrlSuffixes(command: string): string {
  const tokens = new RegExp(`${QUOTED_URL}|${BARE_URL}|\\\\[\\s\\S]|["'\\n(){}[\\]]`, "gi")
  // Shell quotes can contain their own JSON. Keep its brackets local to the quote.
  const structures: string[] = []
  const quoted: string[] = []
  const objectKey = /\s*(?:\\?["']|[\w$]+\s*:)/y
  let inner = ""
  const field = /&[^\s=;&|<>()]+=/y
  let outer = ""
  let result = ""
  let kept = 0
  for (let match; (match = tokens.exec(command));) {
    const [url] = match
    const context = outer ? quoted : structures
    if (outer && context.length && (url === '\\"' || (url !== outer && /^["']$/.test(url)))) {
      if (!inner || inner === url) inner = inner ? "" : url
      continue
    }
    if (url.startsWith("\\")) continue
    if (url.length === 1) {
      if (inner && url !== outer && url !== "\n") continue
      if ("([{".includes(url)) {
        // A shell group like { curl -H Accept: ...; } has no object key.
        objectKey.lastIndex = tokens.lastIndex
        context.push(url === "{" && !objectKey.test(command) ? "" : url)
        continue
      }
      if (")]}".includes(url)) {
        context.pop()
        continue
      }
      // Keep multiline payloads together, but forget stray quotes in shell comments.
      if ((url === "\n" && !quoted.length) || outer === url) {
        inner = ""
        quoted.length = 0
        outer = ""
      } else if (!outer) {
        outer = url
      }
      continue
    }

    let start = tokens.lastIndex
    if (/^["']/.test(url)) {
      // scrubAddresses saw only the first word. Mask the suffix inside the quotes
      // before checking whether the shell word continues outside them.
      const suffix = url.search(/[?#]/)
      if (suffix !== -1 && /\s/.test(url)) {
        const end = url.endsWith(url[0]) ? start - 1 : start
        const at = match.index + suffix
        result += command.slice(kept, at) + scrubUrl(command.slice(at, end))
        kept = end
      }
    } else if (url.endsWith("\\") && /\s/.test(command[start])) {
      // Let the suffix scan consume the escape and its space together.
      start--
    } else {
      if (!/["']/.test(command[start])) continue
      if (url.endsWith("\\") && command[start] === '"') {
        tokens.lastIndex = ++start
        inner = ""
      } else if (command[start] === outer) {
        tokens.lastIndex = ++start
        inner = ""
        quoted.length = 0
        outer = ""
      }
    }

    // Commas, colons and closing brackets can continue a shell word. Treat them as
    // delimiters only where the URL also starts as a property, argument or array item.
    const masked = /[?#]/.test(url)
    if (masked && command[start] === "`") continue
    if (/[,:\]}]/.test(command[start])) {
      let before = match.index - 1
      if (command[before] === '"' && command[before - 1] === "\\") before -= 2
      while (before >= 0 && /\s/.test(command[before])) before--
      const open = context.at(-1)
      const previous = command[before]
      if (
        open && (previous === open || previous === "," || (open === "{" && previous === ":")) &&
        (command[start] === "," || (open === "{" && ":}".includes(command[start])) ||
          (open === "[" && command[start] === "]"))
      ) continue
    }
    let quote = ""
    let pathEnd = start
    let pathQuote = ""
    let part = ""
    let hasQuery = false
    let hasHash = false
    let end = start
    for (; end < command.length; end++) {
      let c = command[end]
      if (c === "\\" && quote !== "'" && end + 1 < command.length) {
        c = command[++end]
      } else if (c === quote) {
        quote = ""
        if (!part) {
          pathEnd = end + 1
          pathQuote = ""
        }
        continue
      } else if (!quote && (c === '"' || c === "'")) {
        if (c === outer) break
        quote = c
        continue
      } else if (command.startsWith(MASK, end)) {
        end += MASK.length - 1
      } else {
        if (!quote && /[\s;|<>()]/.test(c)) break
        field.lastIndex = end
        if (!quote && c === "&" && !field.test(command)) break
      }
      if (part === "#") hasHash = true
      else if (c === "#") part = "#"
      else if (part === "?") hasQuery = true
      else if (c === "?") part = "?"
      else {
        pathEnd = end + 1
        pathQuote = quote
      }
    }
    tokens.lastIndex = end
    if (!masked && !hasQuery && !hasHash) continue
    result += command.slice(kept, masked ? start : pathEnd)
    if (!masked) result += pathQuote
    if (!masked && hasQuery) result += "?" + MASK
    if (hasHash && !url.includes("#")) result += "#" + MASK
    kept = end
  }
  return result + command.slice(kept)
}
/** Where a command word starts: the text's start, a space, a quote or a shell separator. */
const WORD_START = String.raw`(^|[\s;&|("'])`
/** Words that make a name secret in a command, wider than `SECRET_NAME`: `KEY`, `PASS`, `AUTH`. */
const COMMAND_SECRET_NAME = String
  .raw`(?:key|token|secret|pass(?:word|wd)?|pwd|credentials?|auth|cookie|session|otp)`
/** `NAME=value` whose name holds a secret word: `GH_TOKEN=…`, `DB_PASS=…`, `NTFY_KEY=…`. */
const SECRET_ASSIGNMENT = new RegExp(
  String
    .raw`${WORD_START}((?:[A-Za-z_][\w.-]{0,60}?)?${COMMAND_SECRET_NAME}[\w.-]{0,60}=)${COMMAND_VALUE}`,
  "gi",
)
/**
 * Flags that read their secret from standard input and take no value: `--password-stdin`,
 * `--with-token`, followed by a space, a quote or the end. With `=` attached, the value is masked.
 */
const NO_VALUE_FLAG = String.raw`(?!--?[\w-]{0,80}-stdin(?=[\s"']|$)|--with-token(?=[\s"']|$))`
/** A flag that names a secret and its value, after `=` or a space: `--token x`, `--api-key=x`. */
const SECRET_FLAG = new RegExp(
  String
    .raw`${WORD_START}${NO_VALUE_FLAG}(--?[\w-]{0,40}(?:password|passwd|token|secret|api-key|auth-token)[\w-]{0,40}(?:=|\s+))${COMMAND_VALUE}`,
  "gi",
)
/** `-u user:password`, `-uuser:password`, `--user user:password` and `--user=…`, as curl takes them. */
const USER_FLAG = new RegExp(
  String.raw`${WORD_START}(-u\s*|--user(?:=|\s+))("[^"]*"|'[^']*'|[^\s:]+:\S+)`,
  "g",
)
/**
 * A command up to its `-u` or `--user`, when that flag belongs to a container tool: the command
 * word, after an optional `sudo` and `NAME=value` prefixes, is `docker`, `podman` or `nerdctl`,
 * then `run`, `exec` or `create` (after `container` or `compose`), then only flags, with any value
 * attached by `=`. A word that is no flag may be a flag's value or the image, after which the flags
 * belong to the command run inside it, so it ends the match.
 */
const CONTAINER_USER_FLAG =
  /^[\s(]*(?:sudo\s+)?(?:[A-Za-z_]\w*=\S*\s+)*(?:docker|podman|nerdctl)\s+(?:(?:container|compose)\s+)?(?:run|exec|create)(?:\s+-\S+)*\s*$/
/** Tools whose `-u user:password` a container command may carry inside it. */
const USER_PASSWORD_TOOL = /\b(?:curl|wget)\b/

/**
 * Whether `value`, given to the `-u` or `--user` that starts at `flagAt` in `command`, is a
 * uid:gid of a container tool rather than a user:password: digits on both sides, the flag comes
 * before the image of `docker`, `podman` or `nerdctl` (`CONTAINER_USER_FLAG`), and neither curl
 * nor wget stands anywhere in the same command, up to a `|`, `;`, `&` or line break. When in doubt,
 * the value is masked.
 */
function isUidGid(value: string, flagAt: number, command: string): boolean {
  if (!/^\d+:\d+$/.test(value)) return false
  const before = command.slice(0, flagAt).split(/[|;&\n]/).at(-1) ?? ""
  const after = command.slice(flagAt).split(/[|;&\n]/)[0]
  return CONTAINER_USER_FLAG.test(before) && !USER_PASSWORD_TOOL.test(before + after)
}
/** The password MySQL's tools take attached to `-p`: `mysql -pX`, `mysqldump -u a -pX`. */
const MYSQL_PASSWORD = /(\bmysql\w*\b[^|;&\n]*?\s-p)([^\s-]\S*)/g
/** The password after `-p` or attached to it, for the tools whose `-p` is one: `sshpass`, `docker login`. */
const PASSWORD_P_FLAG = new RegExp(
  String
    .raw`(\b(?:sshpass|(?:docker|podman|nerdctl|buildah|skopeo|helm registry|oras) login)\b[^|;&\n]*?\s-p\s*)${COMMAND_VALUE}`,
  "g",
)
/** The secret `aws configure set` writes: `aws configure set aws_secret_access_key X`. */
const AWS_CONFIGURE_SECRET = new RegExp(
  String
    .raw`(\baws\s+configure\s+set\s+(?:[\w.-]+\.)?(?:aws_secret_access_key|aws_session_token)\s+)${COMMAND_VALUE}`,
  "g",
)

/**
 * A shell command with secrets masked. Unlike {@link scrubText}, this preserves wildcard
 * character classes ending in a literal opening bracket and noncapturing word alternatives
 * between word boundaries, heading patterns, strict null comparisons and bare URL host
 * placeholders. A quoted bare origin keeps its spelling if URL parsing only added
 * a slash. Queries and fragments stay masked across adjoining quoted and unquoted pieces.
 *
 * It also masks `NAME=value` whose name holds a secret word, flags that name a secret
 * (`--password x`, `--token=x`), `-u user:password`, MySQL's attached `-pX`, and the `-p X` of
 * `sshpass` and the registry logins, and the secret `aws configure set` writes. Kept apart from
 * `scrubText`, which masks error text: there a `-p` or a `key=` means something else, and masking
 * it would hide what the error says.
 *
 * The following command arguments stay because they hold no secret. These include
 * the word after `--password-stdin` and
 * `--with-token`, which take no value; the `yes` or `no` of an ssh option such as
 * `PasswordAuthentication=no`; and a numeric uid:gid given to `-u` or `--user` of `docker`,
 * `podman` or `nerdctl`.
 */
export function scrubCommand(command: string): string {
  const masked = scrub(command, [], true)
    .replace(
      SECRET_ASSIGNMENT,
      (found: string, start: string, name: string, value: string) =>
        isOnOffSetting(name, value) ? found : `${start}${name}${MASK}`,
    )
    .replace(SECRET_FLAG, `$1$2${MASK}`)
    .replace(
      USER_FLAG,
      (found: string, start: string, flag: string, value: string, at: number, all: string) =>
        isUidGid(value, at + start.length, all) ? found : `${start}${flag}${MASK}`,
    )
    .replace(MYSQL_PASSWORD, `$1${MASK}`)
    .replace(PASSWORD_P_FLAG, `$1${MASK}`)
    .replace(AWS_CONFIGURE_SECRET, `$1${MASK}`)
  return scrubUrlSuffixes(masked)
}

/**
 * A relative path's query or fragment in free text: `/notes?a=1`, `/cb#top`, `/a?b=c#d`. Skips
 * `://` so an already-scrubbed full address is not re-matched, and consumes `<REDACTED>` produced
 * by earlier steps so a secret inside a query does not leave two markers. A `?` or `#` before the
 * end, a space or regular-expression syntax is no query ({@link NOT_A_QUERY}), so a regular
 * expression such as `/[.*+?^${}()|]/` stays. A `$` and a letter start an OData query
 * (`?$select=id`), so that is masked.
 */
const NOT_A_QUERY = String.raw`(?![\s^(){}|*+\\]|\$(?![A-Za-z])|$)`
const RELATIVE_QUERY_OR_FRAGMENT = new RegExp(
  String.raw`(^|[\s"'(=[]|:(?!\/\/))(\/[^\s"'<>)?#]*)` +
    String.raw`(?:\?${NOT_A_QUERY}((?:${MASK}|[^\s"'<>#)])*)` +
    String.raw`(?:#${NOT_A_QUERY}((?:${MASK}|[^\s"'<>)])*))?` +
    String.raw`|#${NOT_A_QUERY}((?:${MASK}|[^\s"'<>)])*))`,
  "g",
)

/**
 * Free text with the secrets it may carry masked: query strings and fragments (`?<REDACTED>`,
 * `#<REDACTED>`), `Bearer` values, and the value of anything named like a password, token, cookie
 * or key.
 *
 * Such a value is masked up to its closing quote when quoted (including values with escaped quotes
 * such as `\"` or `\\\"` in nested JSON strings), past any escaped quote at that level, to the
 * end of its line when the quote never closes, and otherwise up to the end of its word, past a `,`,
 * `;`, `&` or brace: `password=a,b` loses `a,b`. An unquoted value at the end of a JSON object
 * written without spaces takes the closing brace with it. A header written as `authorization=` is
 * masked to the end of its line, as one written with `:`, unless both the quoted header name and
 * its value are quoted.
 *
 * A URL's credentials go too. Where they end cannot always be told, so a URL is masked with the
 * rest of its word, as `scheme://<REDACTED>`, when a `/`, `?`, `#`, `&`, `=`, `,`, `;`, `\`, quote
 * or bracket stands after its `://` and an `@` stands later in the same word. That is a password
 * that holds such a character, and also a URL with an `@` in its path or query, or one followed
 * without a space by text that holds an `@`. A password with up to three spaces is dropped when
 * no `/`, `?`, `#` or `@` stands before its `@`. Credentials without a scheme (`//app:pass@db`,
 * `app:pass@db.example.com`) become `<REDACTED>@`, except after `npm:`, `jsr:`, `node:` and
 * `mailto:`.
 *
 * Secrets known by their shape go whatever names them: a PEM private key block to its end line
 * (or the end of the text), an age secret key, and tokens known by their prefix
 * ({@link PREFIXED_TOKEN}). Text longer than 4,000 characters is cut there ({@link cutAtWord}).
 *
 * A relative path's query or fragment (`/reset?code=…`, `/#/reset?code=…`) is masked, except where
 * its `?` or `#` ends the text or stands before a space, `^`, `(`, `)`, `{`, `}`, `|`, `*`, `+`,
 * `\`, or a `$` with no letter after it: there it is regular-expression syntax, as in `/a?(b)/`.
 */
export function scrubText(text: string, redactPathAfter: string[] = []): string {
  return scrub(text, redactPathAfter, false)
}

/** Shared masking. Only commands preserve quoted origins and source regex literals. */
function scrub(text: string, redactPathAfter: string[], command: boolean): string {
  return cutAtWord(text)
    .replace(PEM_PRIVATE_KEY, MASK)
    // A header line is secret to its end: `Cookie: a=1; b=2`, `Authorization: Basic …`.
    .replace(
      HEADER_SECRET,
      (
        _found: string,
        quote: string | undefined,
        quoted: string | undefined,
        plain: string | undefined,
      ) => quote ? `${quote}${quoted}${quote}: ${MASK}` : `${plain}: ${MASK}`,
    )
    .replace(SPACE_IN_PASSWORD, "$1@")
    // Before the addresses: their unsure marker `://@` reads as credentials without a scheme.
    .replace(SCHEMELESS_CREDENTIALS, `$1$2${MASK}@`)
    .replace(/\S+/g, (word) => scrubAddresses(word, redactPathAfter, command))
    .replace(/\beyJ[\w-]+\.[\w-]+\.[\w-]*/g, MASK)
    .replace(AGE_SECRET_KEY, MASK)
    .replace(PREFIXED_TOKEN, MASK)
    .replace(/\bBearer\s+[\w.~+/=-]+/gi, `Bearer ${MASK}`)
    .replace(
      SECRET_VALUE,
      (found: string, name: string, value: string, at: number, all: string) => {
        if (isOnOffSetting(name, value)) return found
        // Require spaces on both sides. An assignment's value can itself start with "=".
        if (
          command && name.endsWith(" =") && value === "==" &&
          /^ null\b/.test(all.slice(at + found.length))
        ) return found
        // A quoted value may close inside an unsure address, before the end of its word: the
        // marker stays for the next step to mask the rest of the word.
        const wordGoesOn = /\S/.test(all[at + found.length] ?? "")
        return `${name}${MASK}${wordGoesOn && value.includes(UNSURE) ? UNSURE : ""}`
      },
    )
    // After the names: masked earlier, an unsure address would take the name of a secret out of
    // the text before the step above masks the value in the next word.
    .replace(UNSURE_TO_END, `://${MASK}`)
    // A relative path's query and fragment are masked (`GET /reset?<REDACTED>`). After the unsure
    // addresses: a query ends at a quote, which would cut their marker off.
    .replace(
      RELATIVE_QUERY_OR_FRAGMENT,
      (
        found: string,
        start: string,
        path: string,
        query: string | undefined,
        hashAfterQuery: string | undefined,
        hashOnly: string | undefined,
        at: number,
        all: string,
      ) => {
        const hash = hashAfterQuery ?? hashOnly ?? ""
        if (!query && !hash) return found
        if (
          command && path === "/^" && hashOnly === "#" &&
          /^ [A-Za-z]+\//.test(all.slice(at + found.length))
        ) return found
        // Require the closing syntax too: a query can start with a bracket or a colon.
        if (command && query && !hash) {
          if (/^\/\[\**$/.test(path) && /^[*?]*\[\]\/$/.test(query)) return found
          if (
            path === "/\\b(" && /^:[\w-]+(?:\|[\w-]+)+$/.test(query) &&
            all.startsWith(")\\b/", at + found.length)
          ) return found
        }
        return `${start}${path}${query ? `?${MASK}` : ""}${hash ? `#${MASK}` : ""}`
      },
    )
}

/** One frame of Sentry's stack trace. */
interface Frame {
  filename?: string
  function?: string
  lineno?: number
  colno?: number
}

/** Frames of a V8 or Firefox/Safari stack, oldest call first as Sentry wants them. */
function parseFrames(stack: string, redactPathAfter: string[]): Frame[] {
  const frames: Frame[] = []
  for (const raw of stack.split("\n").slice(0, MAX_FRAMES + 1)) {
    // A real frame line is short; the first line carries the whole message, and the patterns
    // below slow down sharply on long input.
    const line = raw.trim().slice(0, MAX_FRAME_LINE)
    const v8 = /^at (?:(.*?) \()?(.*?):(\d+):(\d+)\)?$/.exec(line)
    // A function name never holds a `:`; an address with credentials in a message line does
    // (`postgres://app:12/a@db/app:1:2`), and its part before the `@` would be kept as the name.
    const gecko = /^([^:]*?)@(.*?):(\d+):(\d+)$/.exec(line)
    const match = v8 ?? gecko
    if (!match) continue
    const [, fn, file, lineno, colno] = match
    frames.push({
      filename: scrubUrl(file.replace(/^async /, ""), redactPathAfter),
      function: fn ? scrubText(fn.slice(0, MAX_FUNCTION), redactPathAfter) : undefined,
      lineno: Number(lineno),
      colno: Number(colno),
    })
  }
  return frames.reverse()
}

function hex32(): string {
  return uuidV7().replace(/-/g, "")
}

function asError(value: unknown): { type: string; message: string; stack?: string } {
  if (value instanceof Error) {
    return { type: value.name || "Error", message: value.message, stack: value.stack }
  }
  if (typeof value === "string") return { type: "Error", message: value }
  try {
    return { type: "Error", message: `Non-error thrown: ${String(value)}` }
  } catch {
    return { type: "Error", message: "Non-error thrown" }
  }
}

/** Creates the reporter. Cheap and side-effect free until `report` or `install` is called. */
export function createErrorReporter(options: ErrorReporterOptions): ErrorReporter {
  const dsn = parseDsn(options.dsn)
  const redact = options.redactPathAfter ?? []
  const sampleRate = options.sampleRate ?? 1
  const maxPerSession = options.maxPerSession ?? 20
  const timeoutMs = options.timeoutMs ?? 5_000
  const random = options.random ?? Math.random
  const now = options.now ?? Date.now
  let sent = 0
  let windowStart = now()

  async function report(error: unknown, context: ReportContext = {}): Promise<boolean> {
    try {
      if (!dsn) return false
      if (options.windowMs !== undefined && now() - windowStart >= options.windowMs) {
        windowStart = now()
        sent = 0
      }
      if (sent >= maxPerSession) return false
      if (random() >= sampleRate) return false
      sent++
      const { type, message, stack } = asError(error)
      const pageUrl = options.pageUrl?.()
      const tags: Record<string, string> = {}
      for (const [name, value] of Object.entries(context.tags ?? {})) {
        tags[name] = scrubText(String(value), redact)
      }
      const event = {
        event_id: hex32(),
        timestamp: now() / 1000,
        platform: "javascript",
        level: "error",
        environment: options.environment,
        release: options.release,
        tags,
        exception: {
          values: [{
            type: scrubText(type, redact),
            value: scrubText(message, redact),
            stacktrace: stack ? { frames: parseFrames(stack, redact) } : undefined,
          }],
        },
        request: context.request
          ? {
            method: context.request.method,
            url: scrubUrl(`http://host${context.request.path}`, redact).replace("http://host", ""),
          }
          : pageUrl
          ? { url: scrubUrl(pageUrl, redact) }
          : undefined,
      }
      const envelope = [
        JSON.stringify({ event_id: event.event_id, sent_at: new Date(now()).toISOString() }),
        JSON.stringify({ type: "event" }),
        JSON.stringify(event),
      ].join("\n")
      const url = `${dsn.endpoint}?sentry_version=7&sentry_key=${encodeURIComponent(dsn.publicKey)}`
      const response = await (options.fetch ?? fetch)(url, {
        method: "POST",
        // Not application/json or a custom header: a plain text post needs no CORS preflight.
        headers: { "Content-Type": "text/plain;charset=UTF-8" },
        body: envelope,
        keepalive: true,
        credentials: "omit",
        signal: AbortSignal.timeout(timeoutMs),
      })
      // The body is never read; letting go of it frees the connection on a long-running server.
      await response.body?.cancel()
      return response.ok
    } catch {
      return false
    }
  }

  return {
    enabled: dsn !== null,
    report,
    install(target) {
      if (!dsn) return
      target.addEventListener("error", (event: { error?: unknown; message?: string }) => {
        void report(event.error ?? event.message ?? "Unknown error")
      })
      target.addEventListener("unhandledrejection", (event: { reason?: unknown }) => {
        void report(event.reason)
      })
    },
  }
}
