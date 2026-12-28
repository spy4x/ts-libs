/**
 * The SMTP adapter against a real mail server.
 *
 * The audit's line about this adapter was "no real SMTP or STARTTLS exchange has
 * ever run on Deno": `email/smtp.test.ts` injects a transport factory and never
 * opens a socket. These tests run the real nodemailer transport against Mailpit —
 * greeting, EHLO, AUTH, MAIL FROM, RCPT TO, DATA — and read the delivered message
 * back over Mailpit's HTTP API, so what is asserted is what a mail server received
 * rather than what an object looked like on the way out.
 *
 * One honest gap remains: Mailpit serves no STARTTLS without a certificate, so
 * every test here passes `requireTls: false` and the upgrade path is still
 * untested. That is a limitation of the sink, not of the adapter, and it is
 * recorded here rather than papered over. `email/smtp.test.ts` still covers the
 * configuration side of it — that `requireTLS` is set unless a caller turns it
 * off — which is the part that can be checked without a certificate.
 *
 * Isolation: every recipient carries a random suffix in the reserved `.test`
 * domain, each message is found by searching for that address, and it is deleted
 * in a `finally` — including when an assertion fails, so a failed run leaves the
 * shared mailbox as it found it.
 */

import {
  assert,
  assertEquals,
  assertFalse,
  assertRejects,
  assertStringIncludes,
  assertThrows,
} from "@std/assert"
import { describe, it } from "@std/testing/bdd"
import { HealthcheckTimeoutError, withDeadline } from "@spy4x/server/healthcheck"
import {
  deleteMail,
  mailpitSettings,
  requireReachable,
  RESERVED_EMAIL_DOMAIN,
  smtpSettings,
  uniqueRecipient,
  uniqueSuffix,
  waitForMail,
} from "@integration-testing"
import { createSmtpSender, type SmtpOptions, type SmtpTransportFactory } from "./smtp.ts"

/** The password the adapter is configured with; no error may ever carry it. */
const SENDER_PASSWORD = "integration-test-only"

/** Greeting timeout handed to the transport by the silent-server test. */
const GREETING_TIMEOUT_MS = 500

/**
 * How long that send may take. Twenty times the injected timeout leaves room for
 * a loaded machine, and it is far below nodemailer's own 30-second default — which
 * is what the bound is really testing, since the option not reaching the transport
 * is the failure this test exists to catch.
 */
const GREETING_BOUND_MS = 10_000

/**
 * How long a send with no timeout options may take: the 10-second defaults plus slack for a loaded
 * CI agent, and still below nodemailer's own 30-second greeting default.
 */
const DEFAULT_GREETING_BOUND_MS = 25_000

describe("smtp transport against a real mail server", () => {
  it("delivers a message the server hands back with the same subject and body", async () => {
    const smtp = smtpSettings()
    const mailpit = mailpitSettings()
    await requireReachable(smtp.address)
    await requireReachable(mailpit.address)

    const recipient = uniqueRecipient("smtp")
    const subject = `ts-libs integration ${uniqueSuffix()}`
    const body = "Sent over a real socket by the integration tier."
    const sender = createSmtpSender({
      host: smtp.host,
      port: smtp.port,
      user: smtp.user,
      pass: smtp.pass,
      from: `ts-libs <no-reply@${RESERVED_EMAIL_DOMAIN}>`,
      requireTls: false,
    })

    const result = await sender.send({ to: recipient, subject, text: body })
    if (!result.ok) throw new Error(`SMTP send failed: ${result.error}`)

    const delivered = await waitForMail(mailpit, recipient)
    try {
      // Everything the send reported is asserted in here as well, so a failure
      // still reaches the cleanup below instead of leaving the message behind.
      assertEquals(result.accepted, [recipient])
      assertEquals(delivered.Subject, subject)
      assertEquals(delivered.To.map((address) => address.Address), [recipient])
      assertStringIncludes(delivered.Text, body)
    } finally {
      await deleteMail(mailpit, [delivered.ID])
    }
  })

  it("delivers a non-ASCII subject, several recipients and both body parts", async () => {
    // The three things a caller would notice going wrong on the wire: a subject
    // that needs RFC 2047 encoding coming back mangled, a second recipient
    // disappearing from the envelope, and a multipart/alternative message losing
    // one of its halves. None of them can be seen from the options object the
    // unit tests assert on.
    const smtp = smtpSettings()
    const mailpit = mailpitSettings()
    await requireReachable(smtp.address)
    await requireReachable(mailpit.address)

    const first = uniqueRecipient("smtp-multi")
    const second = uniqueRecipient("smtp-multi")
    const subject = `Réservation confirmée — 会議 ${uniqueSuffix()}`
    const text = "Your meeting is booked. Ihre Besprechung ist gebucht."
    const html = `<p>Your meeting is <strong>booked</strong>. 会議は予約されました。</p>`
    const sender = createSmtpSender({
      host: smtp.host,
      port: smtp.port,
      user: smtp.user,
      pass: smtp.pass,
      from: `ts-libs Bökung <no-reply@${RESERVED_EMAIL_DOMAIN}>`,
      requireTls: false,
    })

    const result = await sender.send({ to: [first, second], subject, text, html })
    if (!result.ok) throw new Error(`SMTP send failed: ${result.error}`)

    const delivered = await waitForMail(mailpit, first)
    try {
      assertEquals(result.accepted, [first, second])
      // Mailpit decodes the header it received, so an equal subject means the
      // encoding round-tripped rather than being avoided.
      assertEquals(delivered.Subject, subject)
      assertEquals(delivered.To.map((address) => address.Address).sort(), [first, second].sort())
      assertEquals(delivered.From?.Name, "ts-libs Bökung")
      assertEquals(delivered.From?.Address, `no-reply@${RESERVED_EMAIL_DOMAIN}`)
      assertStringIncludes(delivered.Text, "Ihre Besprechung ist gebucht.")
      assertStringIncludes(delivered.HTML, "<strong>booked</strong>")
      assertStringIncludes(delivered.HTML, "会議は予約されました。")
    } finally {
      await deleteMail(mailpit, [delivered.ID])
    }
  })

  it("reports a refused connection instead of hanging", async () => {
    // A port nobody is listening on, chosen by binding one and closing it again,
    // so the test cannot collide with a service that happens to be running. The
    // send has to come back as a failure: the whole point of the port returning a
    // SendResult rather than throwing is that a caller can log it and move on.
    const closed = Deno.listen({ hostname: "127.0.0.1", port: 0 })
    const port = closed.addr as Deno.NetAddr
    closed.close()

    const sender = createSmtpSender({
      host: "127.0.0.1",
      port: port.port,
      user: "integration-test-only",
      pass: SENDER_PASSWORD,
      from: `ts-libs <no-reply@${RESERVED_EMAIL_DOMAIN}>`,
      requireTls: false,
      connectionTimeoutMs: 5_000,
    })

    const result = await sender.send({
      to: uniqueRecipient("smtp-refused"),
      subject: "never delivered",
      text: "never delivered",
    })

    assertFalse(result.ok, "a closed port must not report a successful send")
    if (result.ok) return
    assertStringIncludes(result.error, "SMTP send failed")
    assertStringIncludes(result.error, "127.0.0.1")
    assertEquals(result.accepted, [])
    // The real transport's error text has never been scrubbed by a test before.
    assertFalse(
      result.error.includes(SENDER_PASSWORD),
      `the password must not reach the error: ${result.error}`,
    )
  })
})

describe("SMTP greeting on loopback", () => {
  it("excludes slow connection setup from the silent greeting wait", async () => {
    const slowConnect: SmtpTransportFactory = (config) => ({
      async sendMail() {
        await new Promise((resolve) => setTimeout(resolve, GREETING_TIMEOUT_MS + 50))
        using _client = await Deno.connect({ hostname: "127.0.0.1", port: Number(config.port) })
        // Give the listener a turn to accept the connection.
        await new Promise((resolve) => setTimeout(resolve, 10))
        throw new Error("Greeting never received")
      },
    })
    const timeouts = { greetingTimeoutMs: GREETING_TIMEOUT_MS }
    await assertRejects(
      () => assertGreeting(timeouts, GREETING_BOUND_MS, "silent", slowConnect),
      Error,
      `before the ${GREETING_TIMEOUT_MS}ms greeting timeout`,
    )
  })

  it("rejects an unrelated failure even after a full greeting wait", () => {
    assertThrows(
      () => assertSilentTimeout("Connection closed", 0, GREETING_TIMEOUT_MS, GREETING_TIMEOUT_MS),
      Error,
      "expected a greeting timeout",
    )
  })

  for (const phase of ["acceptance", "EHLO", "send completion"]) {
    it(`reports a stall awaiting ${phase} and closes sockets`, async () => {
      let client: Deno.TcpConn | undefined
      try {
        const stall: SmtpTransportFactory = (config) => ({
          async sendMail() {
            if (phase !== "acceptance") {
              client = await Deno.connect({ hostname: "127.0.0.1", port: Number(config.port) })
            }
            return await new Promise<never>(() => {})
          },
        })
        const error = await assertRejects(
          () => assertGreeting({}, 1_000, phase === "EHLO" ? "delayed" : "silent", stall),
          Error,
        )
        assertEquals(error.message, `SMTP deadline after 1000ms awaiting ${phase}`)
        if (client) {
          // Drain the delayed greeting, if any. Only EOF proves the peer closed.
          const buffer = new Uint8Array(64)
          while (true) {
            const n = await withDeadline(client.read(buffer), 1_000, () => {}).catch((error) => {
              if (!(error instanceof HealthcheckTimeoutError)) throw error
            })
            assert(n !== undefined, "expected the fixture to close its socket")
            if (n === null) break
          }
        }
      } finally {
        client?.close()
      }
    })
  }

  it("sends EHLO after a delayed greeting", async () => {
    await assertGreeting({ greetingTimeoutMs: GREETING_TIMEOUT_MS }, GREETING_BOUND_MS, "delayed")
  })

  it("gives up on a server that accepts the connection and never greets", async () => {
    // The connection timeout also covers the greeting. Keep it past the test
    // deadline so it cannot mask a missing greeting timeout.
    await assertGreeting(
      { connectionTimeoutMs: 60_000, greetingTimeoutMs: GREETING_TIMEOUT_MS },
      GREETING_BOUND_MS,
      "silent",
    )
  })

  it("gives up on a silent server within the default timeouts", async () => {
    // No timeout passed: the documented 10-second defaults must end the send.
    await assertGreeting({}, DEFAULT_GREETING_BOUND_MS, "silent")
  })
})

/** Allow timer jitter only in the interval between acceptance and send settlement. */
function assertSilentTimeout(
  error: string,
  acceptedAt: number,
  settledAt: number,
  timeoutMs: number,
) {
  assert(error.endsWith("Greeting never received"), "expected a greeting timeout")
  const elapsed = settledAt - acceptedAt
  assert(
    elapsed >= timeoutMs * 0.8,
    `send failed after ${Math.round(elapsed)}ms before the ${timeoutMs}ms greeting timeout`,
  )
}

/**
 * A silent peer must trigger the greeting timeout. A delayed greeting must get
 * EHLO before we end the exchange. Bound both sides independently of the transport.
 */
async function assertGreeting(
  timeouts: Pick<SmtpOptions, `connectionTimeoutMs` | `greetingTimeoutMs`>,
  boundMs: number,
  greeting: "silent" | "delayed",
  factory?: SmtpTransportFactory,
): Promise<void> {
  const listener = Deno.listen({ hostname: "127.0.0.1", port: 0 })
  const address = listener.addr
  const accepted: Deno.Conn[] = []
  const first = Promise.withResolvers<Deno.Conn>()
  let phase = "acceptance"
  let acceptedAt = 0
  const accepting = (async () => {
    for await (const connection of listener) {
      if (!accepted.length) acceptedAt = performance.now()
      accepted.push(connection)
      first.resolve(connection)
    }
  })().catch((error) => first.reject(error))
  let delay: ReturnType<typeof setTimeout> | undefined

  try {
    const sender = createSmtpSender(
      {
        host: address.hostname,
        port: address.port,
        user: "integration-test-only",
        pass: SENDER_PASSWORD,
        from: `ts-libs <no-reply@${RESERVED_EMAIL_DOMAIN}>`,
        requireTls: false,
        ...timeouts,
      },
      factory,
    )

    const started = performance.now()
    const send = sender.send({
      to: uniqueRecipient("smtp-silent"),
      subject: "never delivered",
      text: "never delivered",
    }).then((result) => ({ result, settledAt: performance.now() }))
    const exchange = first.promise.then(async (connection) => {
      phase = greeting === "silent" ? "send completion" : "greeting"
      if (greeting === "silent") return
      await new Promise((resolve) => {
        delay = setTimeout(resolve, 100)
      })
      await connection.write(new TextEncoder().encode("220 localhost ready\r\n"))
      phase = "EHLO"
      const command = new Uint8Array(5)
      let offset = 0
      while (offset < command.length) {
        const n = await connection.read(command.subarray(offset))
        assert(n !== null, "expected EHLO after the greeting")
        offset += n
      }
      assert(new TextDecoder().decode(command) === "EHLO ", "expected EHLO after the greeting")
      phase = "send completion"
      await connection.closeWrite()
    })
    const [{ result, settledAt }] = await withDeadline(
      Promise.all([send, exchange]),
      boundMs,
      () => {},
    ).catch((error) => {
      if (!(error instanceof HealthcheckTimeoutError)) throw error
      throw new Error(`SMTP deadline after ${boundMs}ms awaiting ${phase}`)
    })
    const elapsed = performance.now() - started

    assertFalse(result.ok, "an incomplete SMTP exchange must not report a successful send")
    if (result.ok) return
    assert(result.error.includes("SMTP send failed"), "expected an SMTP send failure")
    assert(result.error.includes(address.hostname), "expected the loopback host")
    assertEquals(result.accepted.length, 0)
    assertFalse(
      result.error.includes(SENDER_PASSWORD),
      "the password must not reach the error",
    )
    assertEquals(accepted.length, 1, "the transport must have reached the listener")
    if (greeting === "silent") {
      assertSilentTimeout(result.error, acceptedAt, settledAt, timeouts.greetingTimeoutMs ?? 10_000)
    }
    assert(
      elapsed < boundMs,
      `the send took ${Math.round(elapsed)}ms against a ${boundMs}ms bound, so the timeout ` +
        `did not reach the transport`,
    )
  } finally {
    listener.close()
    await accepting
    clearTimeout(delay)
    for (const connection of accepted) {
      try {
        connection.close()
      } catch {
        // The transport may have closed its end first; nothing left to do.
      }
    }
  }
}
