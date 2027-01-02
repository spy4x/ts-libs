/**
 * A Redis-backed key-value store: `GET`/`SET … EX`/`DEL`/`GETDEL`, plus a scoped `reset`.
 *
 * It does not import `@spy4x/platform/cache`'s `ICacheStorage`; {@link RedisKvStore}
 * matches that interface's shape structurally: `get(key: string): Promise<string |
 * null>`, `set(key, value: string, ttlSec: number): Promise<void>`, `del(key):
 * Promise<void>`, `reset(): Promise<void>`. TypeScript's structural typing makes an
 * instance assignable to `ICacheStorage` without either module importing the other.
 */
import { type Command, RedisClient, RedisError, type Reply } from "@iuioiua/redis"
import { connectTcp, type TcpConnection } from "@spy4x/platform/server/tcp"

/** Keys `{@link RedisKvStore.reset}` asks Redis to look at per `SCAN` round trip. */
const SCAN_COUNT = 200

/**
 * How long {@link RedisKvStore.#openConnection} waits for the TCP connect, and then
 * for `AUTH` and `PING` together to answer, before giving up — in both
 * {@link RedisKvStore.connect} and a reconnect.
 *
 * Not configurable, and not exported. Two different hosts hang two different ways,
 * and both needed a bound: a connect to a host that is unreachable rather than
 * actively refusing (a firewalled address, a host that stopped answering ARP) hangs
 * for as long as the OS's own connect timeout, on the order of minutes; a host that
 * accepts the TCP connection and then never answers at the Redis protocol level (a
 * frozen Redis, a proxy whose backend is down) would hang the `PING` that follows
 * forever instead, even though the TCP connect itself already succeeded. Either way,
 * every caller sharing the reconnect would hang with it. A fixed bound on each step
 * is enough to turn both into an ordinary, catchable
 * {@link RedisKvStoreConnectionError} instead of a hung request; a per-call override
 * would be another parameter on a frozen public interface for a value nothing so far
 * has needed to tune.
 */
const CONNECT_TIMEOUT_MS = 5000

/** Default for `connectAttempts`: the first connect is tried this many times. */
const DEFAULT_CONNECT_ATTEMPTS = 4

/** Default for `connectRetryDelayMs`: 4 attempts wait 6 s in all, on top of the timeouts. */
const DEFAULT_CONNECT_RETRY_DELAY_MS = 2000

/**
 * How long {@link RedisKvStore.#sendOnce} waits for one command's reply on an open
 * connection before it gives the connection up.
 *
 * A Redis that freezes after the connection is open (`docker pause`, a stuck host) never
 * answers, and no OS timeout bounds a stalled read, so without this bound every call
 * waited for as long as the freeze lasted. The same fixed value as
 * {@link CONNECT_TIMEOUT_MS}, for the same reason: not configurable, not exported.
 */
const COMMAND_TIMEOUT_MS = CONNECT_TIMEOUT_MS

/** Redis's `SCAN MATCH` glob metacharacters: escaped so a prefix is matched literally. */
const GLOB_METACHARACTERS = /[\\*?[\]]/g

/**
 * Escapes `\`, `*`, `?`, `[` and `]` with a backslash, so `value` is matched as a
 * literal string rather than a glob pattern by `SCAN`'s `MATCH`.
 */
function escapeGlob(value: string): string {
  return value.replace(GLOB_METACHARACTERS, "\\$&")
}

/** Thrown by every method once {@link RedisKvStore.close} has been called. */
export class RedisKvStoreClosedError extends Error {
  constructor() {
    super("RedisKvStore is closed")
    this.name = "RedisKvStoreClosedError"
  }
}

/**
 * Thrown when a call cannot get its command answered over a live connection: a fresh
 * connection could not be opened in place of a dead one (Redis is still unreachable,
 * or still refuses `PING`), the one resend after a reconnect failed too, or Redis did
 * not answer within the store's fixed command bound.
 *
 * Never thrown for an ordinary error reply from Redis itself (`WRONGTYPE`, an
 * out-of-memory refusal, `READONLY`, `BUSY`): that is a `RedisError` from
 * `@iuioiua/redis`, the socket is fine, and {@link RedisKvStore.#send} rethrows it
 * unchanged instead of treating the connection as dead.
 */
export class RedisKvStoreConnectionError extends Error {
  /** An error that keeps the socket failure as `cause`. */
  constructor(cause: unknown) {
    super("RedisKvStore's connection is no longer usable", { cause })
    this.name = "RedisKvStoreConnectionError"
  }
}

/**
 * Thrown by {@link RedisKvStore.connect} when the server refuses the credentials or demands ones
 * that were not given. Match on {@link code}, not on the message. The message and the code never
 * contain the password, and never the server's own text.
 *
 * A reconnect that hits the same refusal (the password was changed on the server) surfaces as a
 * {@link RedisKvStoreConnectionError} whose `cause` is this error.
 */
export class RedisKvStoreAuthError extends Error {
  /**
   * The first word of the server's error reply: `WRONGPASS` for a wrong password, `NOAUTH` when a
   * password was needed and none was given, `ERR` when the server has no password set at all.
   * `UNEXPECTED_REPLY` when `AUTH` answered something other than `OK`.
   */
  readonly code: string

  /** An error with the reply's first word as `code`. */
  constructor(code: string, message: string) {
    super(message)
    this.name = "RedisKvStoreAuthError"
    this.code = code
  }
}

/** Mutable box a trapped writable and its store share, so either side can record a failure. */
interface ConnectionErrorHolder {
  current: unknown
}

/**
 * A command that failed on its connection rather than with an error reply from Redis.
 * Internal: {@link RedisKvStore.#send} turns it into {@link RedisKvStoreConnectionError}
 * once it decides not to resend.
 */
class SendFailure {
  constructor(
    readonly cause: unknown,
    /** False when the connection died of a command timeout, which a resend would repeat. */
    readonly resendable: boolean,
  ) {}
}

/** Whether `error` is the `TimeoutError` a {@link COMMAND_TIMEOUT_MS} deadline recorded. */
function isCommandTimeout(error: unknown): boolean {
  return error instanceof DOMException && error.name === "TimeoutError"
}

/**
 * Closes `connection` on a failure path. `Deno.Conn.close()` throws `BadResource` on a socket the
 * far end already closed; that is swallowed so the error that led here is the one thrown.
 */
function closeQuietly(connection: TcpConnection): void {
  try {
    connection.close()
  } catch {
    // Already gone, which is what closing it was for.
  }
}

/**
 * Wraps a connection's writable half so a failed write is recorded instead of becoming
 * an unhandled rejection.
 *
 * `RedisClient.sendCommand` calls `this.#writer.write(...)` without awaiting it (see
 * `@iuioiua/redis`'s source), so a write that rejects — a closed or reset socket —
 * becomes an unhandled promise rejection, which crashes the whole process even
 * from inside a caller's `try`/`catch`. This wrapper's `write` never rejects: it
 * records the failure on `holder` instead, and `#send` checks `holder.current` before
 * every command, and records a failed read in its own `catch`, so the failure
 * surfaces as an ordinary rejected promise from the next call rather than as a crash.
 */
function trapWriteErrors(
  writable: WritableStream<Uint8Array>,
  holder: ConnectionErrorHolder,
): WritableStream<Uint8Array> {
  const writer = writable.getWriter()
  return new WritableStream<Uint8Array>({
    async write(chunk) {
      try {
        await writer.write(chunk)
      } catch (error) {
        holder.current ??= error
      }
    },
    async close() {
      try {
        await writer.close()
      } catch {
        // The connection is already gone; nothing left to close.
      }
    },
    async abort(reason) {
      try {
        await writer.abort(reason)
      } catch {
        // Same as close(): nothing left to abort.
      }
    },
  })
}

/** Credentials for {@link RedisKvStore.connect}, for a server with `requirepass` or ACL users. */
export interface RedisKvStoreOptions {
  /** ACL user name (Redis 6+, Valkey). Omit to use the `default` user, as `requirepass` does. */
  username?: string
  /**
   * Sent as `AUTH` before anything else, on the first connection and on every reconnect. Never
   * put into an error message or a log line by this module. An empty string counts as none.
   */
  password?: string
}

/** What {@link RedisKvStore.connect} takes: the server, the key prefix and credentials. */
export interface RedisKvStoreConnectOptions extends RedisKvStoreOptions {
  /** Host name or address of the Redis or Valkey server. */
  hostname: string
  /** TCP port of the server. */
  port: number
  /** Scopes every key the store touches. Must be non-empty. */
  keyPrefix: string
  /**
   * Initial connection attempts. Must be a positive integer. Default 4. Each try is bounded by
   * the connect timeout (5 s for the TCP connect, 5 s more for `AUTH` and `PING`).
   */
  connectAttempts?: number
  /** Pause between attempts in milliseconds. Must be finite and non-negative. Default 2000. */
  connectRetryDelayMs?: number
}

/**
 * What {@link RedisKvStore.#openConnection} hands back: one live, authenticated, PING-checked
 * socket.
 */
interface OpenedConnection {
  connection: TcpConnection
  client: RedisClient
  connectionError: ConnectionErrorHolder
}

/**
 * A key-value store scoped to one Redis connection and one key prefix.
 *
 * **The prefix, and why `reset` needs one.** `FLUSHDB` would delete every key in
 * the database — including keys another
 * application, or another test run, put there. That is not a safe operation for a
 * shared library to offer: this store instead takes a mandatory `keyPrefix` at
 * {@link connect} and every key it touches is scoped under it (`<prefix>:<key>`), so
 * `reset()` can delete "this store's keys" with `SCAN`/`DEL` and never reach anything
 * outside that prefix. `SCAN` is used rather than the simpler `KEYS`, because `KEYS`
 * blocks the whole server for the duration of the scan on a large database — exactly
 * the kind of shared-resource risk the prefix scoping exists to avoid. A prefix is a
 * plain string match, not a namespace: a store prefixed `app` also reaches a store
 * prefixed `app:sub`'s keys, since `app`'s own key `sub:k` and `app:sub`'s own key `k`
 * are the same Redis key, `app:sub:k`.
 *
 * **Reconnects itself once its connection dies.** Nothing watches the connection on
 * its own — a dropped socket is noticed only when a call next tries to use it. The
 * call whose command fails on a dead connection (a failed write or read, not an error
 * reply from Redis) reconnects and sends that command once more on the fresh
 * connection, so a Redis restart no longer costs the first call after it. A
 * resend is not free when the first send did reach Redis: `GET`, `SCAN` and
 * `CLIENT ID` only read, but a resent `SET … EX` or `DEL` can overwrite a write
 * another client made in between, a resent `SET … EX … NX` (`setIfAbsent`) finds
 * the key already written and returns `false`, and a resent `GETDEL` finds the key
 * already gone, so the caller gets `null` and the value is lost. Each call reconnects at most once:
 * a call that already reconnected before its first send, or whose one reconnect fails, throws
 * {@link RedisKvStoreConnectionError}, so while Redis stays unreachable every call
 * fails after one bounded attempt, never a loop. A command that got no reply within
 * {@link COMMAND_TIMEOUT_MS} closes the connection and throws without a resend:
 * a frozen Redis would only freeze the resend too. A call that finds the connection
 * dead before it sends anything opens a fresh connection the same way {@link connect}
 * does — a TCP connect (`connectTcp`), then `AUTH` when a password was given, then a `PING` that must answer
 * `PONG`; the connect and the AUTH/PING pair are each bounded to {@link CONNECT_TIMEOUT_MS}, so
 * neither a host that never answers TCP nor one that accepts the connection and then never answers
 * `PING` (a frozen Redis, a proxy whose backend is down) can hang the caller. That attempt either replaces the
 * dead connection and the call proceeds, or it fails and the call throws
 * {@link RedisKvStoreConnectionError} with the failed reconnect as its `cause`,
 * leaving the store exactly where the next call tries its own reconnect again.
 * Concurrent calls that all find the connection dead share one in-flight reconnect
 * instead of racing to open several sockets.
 */
export class RedisKvStore {
  #closed = false
  #connection: TcpConnection
  #client: RedisClient
  #connectionError: ConnectionErrorHolder
  #reconnecting: Promise<void> | null = null
  #credentials: RedisKvStoreOptions

  private constructor(
    private readonly hostname: string,
    private readonly port: number,
    private readonly keyPrefix: string,
    opened: OpenedConnection,
    // A `#private` field on purpose: not visible to `console.log(store)` or `JSON.stringify`.
    credentials: RedisKvStoreOptions,
  ) {
    this.#credentials = credentials
    this.#connection = opened.connection
    this.#client = opened.client
    this.#connectionError = opened.connectionError
  }

  /**
   * Opens one Redis connection, authenticates it with `AUTH` when a password was given, and
   * confirms it with `PING`.
   *
   * Shared by {@link connect} and {@link #doReconnect}. The connect, and then `AUTH` and `PING`
   * together, are each bounded by {@link CONNECT_TIMEOUT_MS}, so a host that never answers, or a
   * server that accepts the connection and then stays silent, fails instead of hanging every
   * caller. The writable half is wrapped so a failed write is recorded rather than an unhandled
   * rejection (see {@link trapWriteErrors}). On any failure the socket opened here is closed
   * before the error is thrown.
   */
  static async #openConnection(
    hostname: string,
    port: number,
    credentials: RedisKvStoreOptions,
  ): Promise<OpenedConnection> {
    const connection = await connectTcp({
      hostname,
      port,
      signal: AbortSignal.timeout(CONNECT_TIMEOUT_MS),
    })
    const connectionError: ConnectionErrorHolder = { current: undefined }
    const client = new RedisClient({
      readable: connection.readable,
      writable: trapWriteErrors(connection.writable, connectionError),
    })
    let reply: Reply
    let timedOut = false
    const deadline = setTimeout(() => {
      timedOut = true
      closeQuietly(connection)
    }, CONNECT_TIMEOUT_MS)
    let step: "AUTH" | "PING" = "PING"
    try {
      if (credentials.password) {
        step = "AUTH"
        const authReply = await client.sendCommand(
          credentials.username
            ? ["AUTH", credentials.username, credentials.password]
            : ["AUTH", credentials.password],
        )
        if (authReply !== "OK") {
          throw new RedisKvStoreAuthError(
            "UNEXPECTED_REPLY",
            "KV server did not accept the credentials (UNEXPECTED_REPLY)",
          )
        }
        step = "PING"
      }
      reply = await client.sendCommand(["PING"])
    } catch (error) {
      if (timedOut) {
        throw new DOMException(`${step} got no reply in time`, "TimeoutError")
      }
      closeQuietly(connection)
      // Redis error replies name the failure by their first word (`WRONGPASS`, `NOAUTH`). The
      // rethrown errors carry that word only, never the server's text and never the password.
      if (error instanceof RedisError) {
        const code = error.message.split(" ")[0]
        if (step === "AUTH") {
          throw new RedisKvStoreAuthError(code, `KV server refused the credentials (${code})`)
        }
        if (code === "NOAUTH") {
          throw new RedisKvStoreAuthError(
            code,
            "KV server requires a password: pass options.password to connect()",
          )
        }
      }
      throw error
    } finally {
      clearTimeout(deadline)
    }
    if (reply !== "PONG") {
      closeQuietly(connection)
      throw new Error(`Failed to connect to KV: ${reply}`)
    }
    return { connection, client, connectionError }
  }

  /**
   * Connects to Redis and scopes every key this store touches under `keyPrefix`.
   *
   * With `options.password` the store sends `AUTH` first, on every reconnect too. A wrong or
   * missing password rejects with a {@link RedisKvStoreAuthError} (its `code` is `WRONGPASS` or
   * `NOAUTH`) that never contains the password, and is never retried. A `username` without a
   * `password` throws a `TypeError`.
   *
   * Any other failure to open the first connection (a timeout, a refusal, a failed lookup) is
   * retried: `connectAttempts` tries in all, `connectRetryDelayMs` apart. When the last one fails
   * this throws an `Error` that names `hostname:port` and the attempt count (and the
   * {@link CONNECT_TIMEOUT_MS} bound when the cause is a timeout), with the last error as `cause`.
   * The message never contains the user name or the password. A reconnect after the store is
   * open makes one attempt, as before.
   *
   * `keyPrefix` must be non-empty: a store with an empty prefix would make
   * {@link reset} equivalent to the `FLUSHDB` this module deliberately does not send.
   */
  public static connect(options: RedisKvStoreConnectOptions): Promise<RedisKvStore>
  /**
   * @deprecated Use `RedisKvStore.connect({ hostname, port, keyPrefix, ...options })`; 2.0
   * removes this form.
   * @param hostname Host name or address of the server.
   * @param port TCP port of the server.
   * @param keyPrefix Scopes every key the store touches. Must be non-empty.
   * @param options Credentials.
   */
  public static connect(
    hostname: string,
    port: number,
    keyPrefix: string,
    options?: RedisKvStoreOptions,
  ): Promise<RedisKvStore>
  public static async connect(
    first: string | RedisKvStoreConnectOptions,
    portArg?: number,
    keyPrefixArg?: string,
    optionsArg: RedisKvStoreOptions = {},
  ): Promise<RedisKvStore> {
    const { hostname, port, keyPrefix, ...options }: RedisKvStoreConnectOptions =
      typeof first === "string"
        ? { ...optionsArg, hostname: first, port: portArg!, keyPrefix: keyPrefixArg! }
        : first
    if (keyPrefix.length === 0) {
      throw new TypeError("keyPrefix must be a non-empty string")
    }
    if (options.username && !options.password) {
      throw new TypeError("options.username needs options.password")
    }
    const credentials = { username: options.username, password: options.password }
    const attempts = options.connectAttempts ?? DEFAULT_CONNECT_ATTEMPTS
    if (!Number.isInteger(attempts) || attempts < 1) {
      throw new TypeError("connectAttempts must be a positive integer")
    }
    const retryDelayMs = options.connectRetryDelayMs ?? DEFAULT_CONNECT_RETRY_DELAY_MS
    if (!Number.isFinite(retryDelayMs) || retryDelayMs < 0) {
      throw new TypeError("connectRetryDelayMs must be finite and non-negative")
    }
    let lastError: unknown
    for (let attempt = 1; attempt <= attempts; attempt++) {
      try {
        const opened = await RedisKvStore.#openConnection(hostname, port, credentials)
        return new RedisKvStore(hostname, port, keyPrefix, opened, credentials)
      } catch (error) {
        if (error instanceof RedisKvStoreAuthError) throw error
        lastError = error
      }
      if (attempt < attempts) {
        await new Promise((resolve) => setTimeout(resolve, retryDelayMs))
      }
    }
    throw new Error(
      `Redis connect to ${hostname}:${port} failed after ${attempts} attempt${
        attempts === 1 ? "" : "s"
      }${isCommandTimeout(lastError) ? `: timed out after ${CONNECT_TIMEOUT_MS} ms` : ""}`,
      { cause: lastError },
    )
  }

  #prefixed(key: string): string {
    return `${this.keyPrefix}:${key}`
  }

  /**
   * Opens a replacement connection and swaps it in, once per dead connection.
   *
   * Concurrent callers that all find `#connectionError.current` set share this single
   * attempt: the first caller starts it and stores the promise on `#reconnecting`,
   * every other caller awaits that same promise instead of opening its own socket, and
   * the field is cleared once it settles so the *next* dead connection gets its own
   * fresh attempt. `close()` can run while this is in flight; the check right after
   * the new connection opens (with no `await` between it and the field swap below, so
   * nothing else can run in between) is what makes that safe — a store closed mid
   * reconnect gets its brand new socket closed immediately instead of leaked, and
   * throws {@link RedisKvStoreClosedError} rather than pretending the reconnect
   * succeeded.
   */
  #reconnect(): Promise<void> {
    if (!this.#reconnecting) {
      this.#reconnecting = this.#doReconnect().finally(() => {
        this.#reconnecting = null
      })
    }
    return this.#reconnecting
  }

  async #doReconnect(): Promise<void> {
    const opened = await RedisKvStore.#openConnection(this.hostname, this.port, this.#credentials)
    if (this.#closed) {
      closeQuietly(opened.connection)
      throw new RedisKvStoreClosedError()
    }
    try {
      this.#connection.close()
    } catch {
      // The old connection is already gone — that failure is exactly why a
      // reconnect was needed.
    }
    this.#connection = opened.connection
    this.#client = opened.client
    this.#connectionError = opened.connectionError
  }

  /**
   * Opens a fresh connection when the current one is recorded dead; returns whether it
   * did.
   *
   * A recorded connection error (an earlier write failure trapped by
   * {@link trapWriteErrors}, or an earlier failed or timed-out read recorded by
   * {@link #sendOnce}) sends this call through {@link #reconnect}. On failure it throws
   * {@link RedisKvStoreConnectionError} with the reconnect's own error as `cause`, and
   * `#connectionError.current` is still set afterwards, so the next call tries its own
   * reconnect too. `#doReconnect` throws {@link RedisKvStoreClosedError} instead,
   * unwrapped, when `close()` ran during the attempt — that is reported as what it is,
   * not as a connection failure.
   */
  async #reconnectIfDead(): Promise<boolean> {
    if (this.#connectionError.current === undefined) {
      return false
    }
    try {
      await this.#reconnect()
    } catch (error) {
      if (error instanceof RedisKvStoreClosedError) {
        throw error
      }
      throw new RedisKvStoreConnectionError(error)
    }
    return true
  }

  /**
   * Sends one command on the current connection, bounded by {@link COMMAND_TIMEOUT_MS}.
   *
   * `connection`, `client` and `connectionError` are captured into locals before the
   * send, and it is `connectionError` — not `this.#connectionError` — that a failure is
   * recorded on. Reading `this.#connectionError` again inside the `catch` would name
   * whichever holder is current *then*: if a concurrent call's reconnect had already
   * swapped in a new connection by the time this command's own send fails late, that
   * would wrongly mark the brand new connection dead over a failure that happened on
   * the old one.
   *
   * When the reply does not arrive in time, the timer records a `TimeoutError` on the
   * holder and closes the connection, so the pending read — and every command queued
   * behind it on the same connection — fails instead of waiting for a Redis that may
   * never answer. The next call finds the recorded error and reconnects.
   *
   * A `RedisError` — an ordinary error reply from Redis itself, such as `WRONGTYPE` or
   * an out-of-memory refusal — is rethrown unchanged and not recorded: the connection
   * answered fine, only the command was refused. Any other failure is recorded and
   * thrown as a {@link SendFailure}, which says whether the command may be resent.
   */
  async #sendOnce<T extends Reply>(command: Command): Promise<T> {
    const connection = this.#connection
    const client = this.#client
    const connectionError = this.#connectionError
    let deadline: ReturnType<typeof setTimeout> | undefined
    const timeout = new Promise<never>((_resolve, reject) => {
      deadline = setTimeout(() => {
        const error = new DOMException(
          `Redis did not answer ${command[0]} within ${COMMAND_TIMEOUT_MS} ms`,
          "TimeoutError",
        )
        connectionError.current ??= error
        try {
          connection.close()
        } catch {
          // Already closed from the far end; the recorded error is what matters.
        }
        reject(error)
      }, COMMAND_TIMEOUT_MS)
    })
    try {
      return await Promise.race([client.sendCommand<T>(command), timeout])
    } catch (error) {
      if (error instanceof RedisError) {
        throw error
      }
      connectionError.current ??= error
      throw new SendFailure(error, !isCommandTimeout(connectionError.current))
    } finally {
      clearTimeout(deadline)
    }
  }

  /**
   * Sends one command, reconnecting and resending it at most once when the connection
   * turns out to be dead.
   *
   * `#closed` is checked first, so a call after `close()` never touches the client at
   * all. A connection already recorded dead is replaced before the first send. When the
   * first send then fails on the connection itself — not an error reply, and not a
   * {@link COMMAND_TIMEOUT_MS} timeout — and this call has not reconnected yet, it
   * reconnects (or joins a reconnect already in flight, or finds a concurrent call
   * already swapped a fresh connection in) and sends the command once more.
   * A first send that did reach Redis before the socket died is repeated; what that
   * costs per command is described on {@link RedisKvStore}.
   *
   * No loop: a call reconnects at most once. A call that reconnected before its first
   * send, a call whose one reconnect fails, and a resend that fails again all throw
   * {@link RedisKvStoreConnectionError}. A timeout is not resent, because a frozen
   * Redis would only hold the caller for another full bound; and a call on a store that
   * `close()` closed mid-send is not resent either.
   */
  async #send<T extends Reply = Reply>(command: Command): Promise<T> {
    if (this.#closed) {
      throw new RedisKvStoreClosedError()
    }
    const reconnected = await this.#reconnectIfDead()
    try {
      return await this.#sendOnce<T>(command)
    } catch (error) {
      if (!(error instanceof SendFailure)) {
        throw error
      }
      if (reconnected || !error.resendable || this.#closed) {
        throw new RedisKvStoreConnectionError(error.cause)
      }
    }
    await this.#reconnectIfDead()
    try {
      return await this.#sendOnce<T>(command)
    } catch (error) {
      if (error instanceof SendFailure) {
        throw new RedisKvStoreConnectionError(error.cause)
      }
      throw error
    }
  }

  /**
   * Gets a value, or `null` when the key does not exist.
   *
   * Not generic: `GET` never returns anything but a bulk string or `null`, so the
   * return type is fixed to what the protocol actually sends.
   */
  public async get(key: string): Promise<string | null> {
    return await this.#send<string | null>(["GET", this.#prefixed(key)])
  }

  /**
   * Sets a key with an expiration time.
   *
   * `ttlSec` must be a positive integer. Redis refuses `EX 0`, a negative `EX` and a fractional `EX`
   * with a protocol error (`ERR invalid expire time in 'set' command`), and `EX NaN`
   * or `EX Infinity` fail the same way once stringified — `Number.isInteger` rejects
   * all of them up front with a message naming the value, rather than an opaque
   * protocol error or a request Redis never sees a sane reply to.
   */
  public async set(key: string, value: string, ttlSec: number): Promise<void> {
    if (!Number.isInteger(ttlSec) || ttlSec <= 0) {
      throw new RangeError(`ttlSec must be a positive integer, got ${ttlSec}`)
    }
    await this.#send(["SET", this.#prefixed(key), value, "EX", ttlSec])
  }

  /**
   * Sets a key with an expiration time only when the key does not already exist
   * (`SET … EX … NX`). Returns `true` when this call stored the value, or `false` when
   * another write already held the key.
   *
   * `ttlSec` must be a positive integer, rejected up front with `RangeError` for the
   * same reason as {@link set}.
   *
   * On a dead connection (see {@link RedisKvStore}), if the lost first send already
   * wrote the key, the resend gets `null` from Redis and returns `false`. Callers that
   * need the winning value should follow up with {@link get}.
   */
  public async setIfAbsent(key: string, value: string, ttlSec: number): Promise<boolean> {
    if (!Number.isInteger(ttlSec) || ttlSec <= 0) {
      throw new RangeError(`ttlSec must be a positive integer, got ${ttlSec}`)
    }
    const reply = await this.#send<string | null>([
      "SET",
      this.#prefixed(key),
      value,
      "EX",
      ttlSec,
      "NX",
    ])
    return reply === "OK"
  }

  /**
   * Sets a value that never expires (`SET` without `EX`), replacing any earlier value and
   * dropping its TTL. For callers that manage lifetime themselves; {@link set} is the
   * default for anything that should go away by itself.
   */
  public async setWithoutExpiry(key: string, value: string): Promise<void> {
    await this.#send(["SET", this.#prefixed(key), value])
  }

  /** Deletes a key. Deleting a key that does not exist is not an error. */
  public async del(key: string): Promise<void> {
    await this.#send(["DEL", this.#prefixed(key)])
  }

  /**
   * Gets a value and deletes its key in one atomic step (`GETDEL`), or returns `null`
   * when the key does not exist. Needs Redis 6.2 or later.
   *
   * For one-time values such as a pending sign-in flow: two concurrent calls for the
   * same key never both receive the value. A resend after a dead connection (see
   * {@link RedisKvStore}) keeps that promise, at a cost: if the lost first send already
   * deleted the key, the resend returns `null` and the value is gone.
   */
  public async take(key: string): Promise<string | null> {
    return await this.#send<string | null>(["GETDEL", this.#prefixed(key)])
  }

  /**
   * Runs a Lua script in one atomic step (`EVAL`) and returns its reply.
   *
   * Redis runs a script to completion before it serves any other client, so a script that reads
   * and writes several keys cannot interleave with another instance's. `keys` are prefixed with
   * this store's prefix exactly like every other method's key, and reach the script as `KEYS`;
   * `args` reach it as `ARGV`, as strings. The script text travels with every call (plain
   * `EVAL`, never `EVALSHA`), so a Redis restart or failover cannot answer `NOSCRIPT`.
   *
   * A resend after a dead connection (see {@link RedisKvStore}) runs the script a second time if
   * the lost first send had already executed it, so use scripts that tolerate that.
   */
  public async eval<T extends Reply = Reply>(
    script: string,
    keys: string[],
    args: Array<string | number> = [],
  ): Promise<T> {
    return await this.#send<T>([
      "EVAL",
      script,
      keys.length,
      ...keys.map((key) => this.#prefixed(key)),
      ...args,
    ])
  }

  /**
   * This store's own Redis connection id, as `CLIENT ID` reports it.
   *
   * Not needed by an ordinary caller — it exists for the integration tier, which has
   * to kill one exact connection (`CLIENT KILL ID <id>`) to prove this store recovers
   * rather than crashes or stays dead once its connection dies, and must never target
   * a filter broad enough to also match another worktree's connection to the same
   * shared Redis container.
   */
  public async clientId(): Promise<number> {
    return await this.#send<number>(["CLIENT", "ID"])
  }

  /**
   * Deletes every key under this store's prefix, and nothing outside it.
   *
   * The prefix is escaped before it is used as `SCAN`'s `MATCH` pattern: without
   * escaping, a prefix containing `*`, `?`, `[` or `]` is a glob, not a literal
   * string, and could match another store's keys that merely look similar (a prefix
   * `app*` matching a sibling store's `app2:...` keys, for example).
   */
  public async reset(): Promise<void> {
    const pattern = `${escapeGlob(this.keyPrefix)}:*`
    let cursor = "0"
    do {
      const [nextCursor, keys] = await this.#send<[string, string[]]>([
        "SCAN",
        cursor,
        "MATCH",
        pattern,
        "COUNT",
        SCAN_COUNT,
      ])
      cursor = nextCursor
      if (keys.length > 0) {
        await this.#send(["DEL", ...keys])
      }
    } while (cursor !== "0")
  }

  /**
   * Closes the connection.
   *
   * Safe to call more than once: `Deno.Conn.close()` throws `BadResource` on a connection
   * already closed — a real risk for a caller that closes on both a normal shutdown
   * path and a signal handler. It also throws `BadResource` on a connection the far
   * end already killed, which is why this is wrapped rather than only guarded by
   * `#closed`. Calling this while a reconnect is in flight (see {@link #reconnect})
   * still leaves no socket open: `#doReconnect` checks `#closed` right after its new
   * connection opens and closes that socket itself when it finds the store already
   * closed.
   */
  public close(): void {
    if (this.#closed) return
    this.#closed = true
    try {
      this.#connection.close()
    } catch {
      // Already closed from the far end — a killed or reset connection — so there is
      // nothing left for this call to release.
    }
  }
}
