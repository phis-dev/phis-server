import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import net from "node:net";
import tls from "node:tls";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { runPhiEmailTest } from "../cli/email-test.mts";
import { readPhiEmailTestStatus } from "../cli/setup.mts";
import { validatePhiConfig } from "./config-core.ts";
import { readPhiEmailTestRecord, resolvePhiEmailTestRecordPath } from "./email-test-record.ts";
import { sendPhiTestEmail } from "./email-test.ts";
import { attemptPhiMailDelivery, classifyPhiSmtpError, readPhiSmtpQueueId, sendPhiMail } from "./email-transport.ts";

type Refuse = "mail" | "rcpt" | null;

type FakeSmtpOptions = {
  /** Offers STARTTLS (with a throwaway self-signed certificate) and, when `login` is set, AUTH PLAIN after it. */
  starttls?: boolean;
  login?: { user: string; password: string };
};

// A throwaway self-signed certificate for the loopback fake server; it protects nothing.
const FAKE_CERT = `-----BEGIN CERTIFICATE-----
MIIDCzCCAfOgAwIBAgIUPvzwIuONpPpgt7zowErmoWN5megwDQYJKoZIhvcNAQEL
BQAwFDESMBAGA1UEAwwJbG9jYWxob3N0MCAXDTI2MTIwNDE2MDY1MloYDzIxMjYx
MTEwMTYwNjUyWjAUMRIwEAYDVQQDDAlsb2NhbGhvc3QwggEiMA0GCSqGSIb3DQEB
AQUAA4IBDwAwggEKAoIBAQCtSV15lB45SITCwpI2hZ5IU0lBdX4PkfHD0aO2GQ0s
yXBaJuPpnexa9ibBT6dndsUAXNvI3NEkZOYH00X4WNuy5KebFmNr1MWfVW6Mx1HJ
8OZ8Qx7yNu+6N2y7kl/WE9n/kAJq/NKbpgynedOJTmezVmbz9/dKy08mU6ZAk6jO
XMywYx8nNJ/KHIU4Vo94jiEEOceezBlUIMzs5/lBuSV6lHuqaiHRTpc/qOEzPntC
X306vfBIh16W/ckvoXgwkD6Q8BNpoXa2XnKcJKgLt6YGFzhO39b2HHq++KRV2Rjo
6rggHGtH7MUJxJBYA9VfzmacBtqba5H9TgHOO/FE6p2/AgMBAAGjUzBRMB0GA1Ud
DgQWBBQ4LQ6UJi0qUM9qKEjryxGvSaZAizAfBgNVHSMEGDAWgBQ4LQ6UJi0qUM9q
KEjryxGvSaZAizAPBgNVHRMBAf8EBTADAQH/MA0GCSqGSIb3DQEBCwUAA4IBAQCr
FJ6URMH0A+KJIdZ79J94XSfvkXqocXxGvtcy96G5ucLmNqmX756ST5XTRThl1I/o
ccZ/JxI3FpRPYpil3ehImNiFr0RfHHUk+O9y4C4sDLp3Utv2Dfz0XF+mQW5ZX2Pm
74gTYsl6oImCrW9Ftjbi7hsjxFLn9n4qA8/6/3/a5xZ7XCjiVVXu/+mxmA+V4P40
WjsN1DPZW8WthY++VS/UBH7qOleh06SP78Qq37gE8obHi2zxzlq7J8KvNEpZkI/V
X69HTQz8uEKWfsp/uKMG0zXZn6hVgHt/JBwmLhQHgNBzK264juiFE5WP/4McAxtW
lO8QIzLybH1LGib2VZIb
-----END CERTIFICATE-----`;
const FAKE_KEY = `-----BEGIN PRIVATE KEY-----
MIIEvAIBADANBgkqhkiG9w0BAQEFAASCBKYwggSiAgEAAoIBAQCtSV15lB45SITC
wpI2hZ5IU0lBdX4PkfHD0aO2GQ0syXBaJuPpnexa9ibBT6dndsUAXNvI3NEkZOYH
00X4WNuy5KebFmNr1MWfVW6Mx1HJ8OZ8Qx7yNu+6N2y7kl/WE9n/kAJq/NKbpgyn
edOJTmezVmbz9/dKy08mU6ZAk6jOXMywYx8nNJ/KHIU4Vo94jiEEOceezBlUIMzs
5/lBuSV6lHuqaiHRTpc/qOEzPntCX306vfBIh16W/ckvoXgwkD6Q8BNpoXa2XnKc
JKgLt6YGFzhO39b2HHq++KRV2Rjo6rggHGtH7MUJxJBYA9VfzmacBtqba5H9TgHO
O/FE6p2/AgMBAAECggEAUTOkZGEGyrQTVkqkBn2VvvGcTdrXYEd1IdxemWni1R5u
EijQOzygMb3QSlzfpumuhi19ZoInVSUc8ATOcIJ/LTTd35xdqX2Sv8fiXoDWcEl9
UDSJz1nz+3CWeM0uMJyr1oiuwWDI9lwY6O/7Mwf1K0ItS1zi2n8sD1s6eF9ZRp3L
XbzUzgHpobWHi1J9EVf0giyor+cxOjLWOZOHGWmcO8TiCPH6rNWcSU+lAN0Oc/u3
2cplkGSvEL0KBt0bCVss2Rv9VzeQ+8wDNg+pmExUQYykz/WVAVMa+IrCebmUJGWp
+972ubUm4jZ5akz6FMo2w7XeE04SmYhQ2FEeqP/Q5QKBgQDaQhQ24fH89TMTmFsB
F7U1EbGWXn328kMgaTsx1FmkL0DUW0Kc4q91cCW7Yh1FIWZCNX4jXmkUuzqNZjJE
vBvBV5vcflAEyxXwUyD8Znu5a+OV01PxhTb6LpN4KSrCCM1JuElJ+ov5uKryZ57O
qZ17d8tUaxhXyR3TRmqspQw+tQKBgQDLQHi5W32IQ52Y8lhoGNdwaYrbW4GclE5U
h4+/a8zM1dTFJiZgUXQ2sEQFe1pLCgLH3S471XsPKFkS0RCW2CNlTTpnHaBK7uN4
IrhgBKoKiaF4RdoBCJ0CumKr8G24cX2ezsgxTCU5my/JBVodkQgDhUHbaed4Rr6h
iSwd/8G/IwKBgDaNv7m8Hh1JOJwUP+L1BxEdvBLGyZt5EHhAdVBOMJ3ORdkOeob2
Tj7/ah79Ni26XHH+Juo2RfOtnMQNIFF350QbXtTtKZkZHgG09ZDBGPnO0tL3QIsk
7gn4rFmjiJF5W76qdn8sReKEWw4+Aj7LvJZI6iTOpAYFOhQ+DJnco0PlAoGAPJM+
Z5/Ize+47HhtuLiOnMYXyECBZHUe0zqDsP0j0Hh6LTetgE9GX3YxD6Evy+Vz5rUY
rmR1hJL12RHN6+cGxY46tbiyqSKBULCoWpWJSBK0uO+4hU5X3RRHjA7f5HSOh+IA
8BBNl9mUaEjcDqvGw6XXdtkdT09mSSZkq5wp1hkCgYBxUr6nzwJszTj4vSVaKbjz
PFoMJaRDqE3MDa5kN+ML2GJ9RROSNw/0dRjQkC4D07kY24tFJtGtJQvVNP9CHbri
lOYLJfhP0LtS3xr5rYjKbNnBXVHBaykTxPwE/EV31MHICSafuLeQKNRItH3cBUvb
whkZGAjF5uw1iK3x99ZU6g==
-----END PRIVATE KEY-----`;

/**
 * A minimal SMTP server on the loopback: enough of RFC 5321 for nodemailer to deliver one message, and
 * able to refuse the sender or the recipient. Records what it was sent.
 */
async function startFakeSmtp(refuse: Refuse = null, options: FakeSmtpOptions = {}) {
  const received: { from: string; to: string; data: string }[] = [];
  /** Every AUTH line seen, and whether it came over TLS. */
  const logins: { line: string; encrypted: boolean }[] = [];
  const serve = (socket: net.Socket | tls.TLSSocket, encrypted: boolean) => {
    let buffer = "";
    let inData = false;
    let current = { from: "", to: "", data: "" };
    let upgraded = false;
    socket.on("data", (chunk) => {
      if (upgraded) return;
      buffer += chunk.toString("utf8");
      let index: number;
      while ((index = buffer.indexOf("\r\n")) >= 0) {
        const line = buffer.slice(0, index);
        buffer = buffer.slice(index + 2);
        if (inData) {
          if (line === ".") {
            inData = false;
            received.push(current);
            current = { from: "", to: "", data: "" };
            socket.write("250 2.0.0 Ok: queued as 4ABCDEF123\r\n");
          } else {
            current.data += `${line}\n`;
          }
          continue;
        }
        const verb = line.slice(0, 4).toUpperCase();
        if (verb === "EHLO" || verb === "HELO") {
          const extensions = ["8BITMIME"];
          if (options.starttls && !encrypted) extensions.push("STARTTLS");
          if (options.login && (encrypted || !options.starttls)) extensions.push("AUTH PLAIN");
          const lines = extensions.map((name, i) => `250${i === extensions.length - 1 ? " " : "-"}${name}`);
          socket.write(`250-fake.test\r\n${lines.join("\r\n")}\r\n`);
        } else if (verb === "STAR" && options.starttls && !encrypted) {
          socket.write("220 2.0.0 Ready to start TLS\r\n");
          upgraded = true;
          socket.removeAllListeners("data");
          serve(new tls.TLSSocket(socket as net.Socket, { isServer: true, key: FAKE_KEY, cert: FAKE_CERT }), true);
        } else if (verb === "AUTH") {
          logins.push({ line, encrypted });
          const expected = options.login
            ? `AUTH PLAIN ${Buffer.from(`\0${options.login.user}\0${options.login.password}`).toString("base64")}`
            : null;
          if (expected && line === expected) {
            authenticated = true;
            socket.write("235 2.7.0 Authentication successful\r\n");
          } else socket.write("535 5.7.8 Authentication credentials invalid\r\n");
        } else if (verb === "MAIL") {
          if (options.login && !authenticated) socket.write("530 5.7.0 Authentication required\r\n");
          else if (refuse === "mail") socket.write("553 5.7.1 Sender address rejected: not owned by user\r\n");
          else {
            current.from = line;
            socket.write("250 2.1.0 Ok\r\n");
          }
        } else if (verb === "RCPT") {
          if (refuse === "rcpt") socket.write("550 5.1.1 Recipient address rejected: User unknown\r\n");
          else {
            current.to = line;
            socket.write("250 2.1.5 Ok\r\n");
          }
        } else if (verb === "DATA") {
          inData = true;
          socket.write("354 End data with <CR><LF>.<CR><LF>\r\n");
        } else if (verb === "RSET" || verb === "NOOP") socket.write("250 2.0.0 Ok\r\n");
        else if (verb === "QUIT") {
          socket.write("221 2.0.0 Bye\r\n");
          socket.end();
        } else socket.write("502 5.5.2 Error: command not recognized\r\n");
      }
    });
    socket.on("error", () => undefined);
  };
  let authenticated = false;
  const server = net.createServer((socket) => {
    socket.write("220 fake.test ESMTP\r\n");
    serve(socket, false);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as net.AddressInfo).port;
  servers.push(server);
  return { target: `127.0.0.1:${port}`, received, logins };
}

/** A port on the loopback nothing listens on. */
async function closedTarget() {
  const server = net.createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as net.AddressInfo).port;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return `127.0.0.1:${port}`;
}

const servers: net.Server[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
});

function emailConfig(targets: string[]) {
  return { from: "noreply@phis.test", fromName: "phis test", smtp: { targets, secure: false, ignoreTls: false } };
}

function scratchStage(runtime: object) {
  const root = path.join(mkdtempSync(path.join(tmpdir(), "phis-email-test-")), "stage");
  mkdirSync(path.join(root, "config"), { recursive: true });
  writeFileSync(path.join(root, "config", "phis-config.json"), "{}\n");
  writeFileSync(path.join(root, "config", "phis-runtime.json"), `${JSON.stringify(runtime)}\n`);
  return root;
}

const message = { to: "someone@phis.test", subject: "s", text: "t" };

describe("attemptPhiMailDelivery", () => {
  it("tries the targets in order and reports each, stopping at the first that accepts", async () => {
    const down = await closedTarget();
    const refusing = await startFakeSmtp("rcpt");
    const accepting = await startFakeSmtp();
    const unused = await startFakeSmtp();

    const report = await attemptPhiMailDelivery(message, emailConfig([down, refusing.target, accepting.target, unused.target]));

    expect(report.from).toBe("phis test <noreply@phis.test>");
    expect(report.attempts.map((attempt) => [attempt.target, attempt.ok ? "ok" : attempt.stage])).toEqual([
      [down, "connect"],
      [refusing.target, "recipient"],
      [accepting.target, "ok"],
    ]);
    const refused = report.attempts[1];
    expect(refused.ok === false && refused.response).toMatch(/^550 5\.1\.1/);
    expect(report.accepted).toMatchObject({
      target: accepting.target,
      response: "250 2.0.0 Ok: queued as 4ABCDEF123",
      queueId: "4ABCDEF123",
    });
    expect(accepting.received).toHaveLength(1);
    expect(accepting.received[0].from).toContain("noreply@phis.test");
    expect(unused.received).toHaveLength(0);
  });

  it("names a refused sender, and accepts nothing when every target fails", async () => {
    const refusing = await startFakeSmtp("mail");
    const report = await attemptPhiMailDelivery(message, emailConfig([refusing.target]));
    expect(report.accepted).toBeNull();
    expect(report.attempts).toMatchObject([{ ok: false, stage: "sender" }]);
  });

  it("has no attempt when no target is configured", async () => {
    expect((await attemptPhiMailDelivery(message, emailConfig([]))).attempts).toEqual([]);
  });
});

describe("sendPhiMail, the server's path", () => {
  it("still falls through to the next target and throws only the last error", async () => {
    const accepting = await startFakeSmtp();
    await expect(sendPhiMail(message, emailConfig([await closedTarget(), accepting.target]))).resolves.toEqual(
      expect.any(String),
    );
    const refusing = await startFakeSmtp("rcpt");
    await expect(sendPhiMail(message, emailConfig([await closedTarget(), refusing.target]))).rejects.toMatchObject({
      command: "RCPT TO",
    });
  });
});

describe("email.smtp.auth", () => {
  const login = { user: "mailer", password: "s3cret pass" };
  const withAuth = (targets: string[], smtp: object = {}) => ({
    ...emailConfig(targets),
    smtp: { targets, secure: false, ignoreTls: false, auth: login, ...smtp },
  });

  it("logs in over STARTTLS, and only after the connection is encrypted", async () => {
    const relay = await startFakeSmtp(null, { starttls: true, login });
    const report = await attemptPhiMailDelivery(message, withAuth([relay.target]));
    expect(report.accepted?.target).toBe(relay.target);
    expect(relay.logins).toHaveLength(1);
    expect(relay.logins[0].encrypted).toBe(true);
    expect(relay.received).toHaveLength(1);
  });

  it("reports a wrong password as an auth failure without printing it", async () => {
    const relay = await startFakeSmtp(null, { starttls: true, login });
    const report = await attemptPhiMailDelivery(message, withAuth([relay.target], { auth: { user: "mailer", password: "wrong" } }));
    expect(report.accepted).toBeNull();
    expect(report.attempts).toMatchObject([{ ok: false, stage: "auth" }]);
    expect(JSON.stringify(report)).not.toContain("wrong");
  });

  it("refuses a relay without STARTTLS and never sends the login", async () => {
    const relay = await startFakeSmtp(null, { login });
    const report = await attemptPhiMailDelivery(message, withAuth([relay.target]));
    expect(report.accepted).toBeNull();
    expect(report.attempts).toMatchObject([{ ok: false, stage: "tls" }]);
    expect(relay.logins).toEqual([]);
    expect(relay.received).toEqual([]);
  });

  it("refuses ignoreTls with a login before connecting", async () => {
    const relay = await startFakeSmtp(null, { login });
    const report = await attemptPhiMailDelivery(message, withAuth([relay.target], { ignoreTls: true }));
    expect(report.attempts[0]).toMatchObject({ ok: false });
    expect(JSON.stringify(report.attempts[0])).toContain("ignoreTls");
    expect(relay.logins).toEqual([]);
  });

  it("refuses half-set credentials instead of sending without a login", async () => {
    const relay = await startFakeSmtp();
    for (const auth of [{ user: "mailer" }, { password: "x" }, { user: "mailer", password: "" }]) {
      await expect(sendPhiMail(message, withAuth([relay.target], { auth }))).rejects.toThrow(/needs both user and password/);
    }
    expect(relay.received).toEqual([]);
  });

  it("is validated by phis config validate", () => {
    const issues = (smtp: object) => validatePhiConfig({ email: { smtp } });
    expect(issues({ auth: { user: "u" } })).toEqual([expect.stringContaining("password is missing")]);
    expect(issues({ auth: { password: "p" } })).toEqual([expect.stringContaining("user is missing")]);
    expect(issues({ auth: { user: "u", password: "p" }, ignoreTls: true })).toEqual([expect.stringContaining("ignoreTls")]);
    expect(issues({ auth: { user: "u", password: "p" } })).toEqual([]);
    expect(issues({ auth: { user: "", password: "" } })).toEqual([]);
    expect(issues({})).toEqual([]);
  });

  it("changes nothing without auth: no login, no TLS demanded", async () => {
    const plain = await startFakeSmtp();
    expect((await attemptPhiMailDelivery(message, emailConfig([plain.target]))).accepted?.target).toBe(plain.target);
    expect(plain.logins).toEqual([]);
    const offering = await startFakeSmtp(null, { starttls: true });
    expect((await attemptPhiMailDelivery(message, emailConfig([offering.target]))).accepted?.target).toBe(offering.target);
  });
});

describe("the SMTP error classes", () => {
  it("follow nodemailer's code and command", () => {
    expect(classifyPhiSmtpError({ code: "ECONNECTION", command: "CONN", message: "connect ECONNREFUSED" })).toBe("connect");
    expect(classifyPhiSmtpError({ code: "ETLS", command: "STARTTLS", message: "x" })).toBe("tls");
    expect(classifyPhiSmtpError({ code: "ESOCKET", command: "CONN", message: "self-signed certificate" })).toBe("tls");
    expect(classifyPhiSmtpError({ code: "EAUTH", command: "AUTH PLAIN", message: "Invalid login" })).toBe("auth");
    expect(classifyPhiSmtpError({ code: "EENVELOPE", command: "MAIL FROM", message: "x" })).toBe("sender");
    expect(classifyPhiSmtpError({ code: "EENVELOPE", command: "RCPT TO", message: "x" })).toBe("recipient");
    expect(classifyPhiSmtpError({ code: "EMESSAGE", command: "DATA", message: "x" })).toBe("data");
  });

  it("read the queue id from the answers relays give", () => {
    expect(readPhiSmtpQueueId("250 2.0.0 Ok: queued as 4ABCDEF123")).toBe("4ABCDEF123");
    expect(readPhiSmtpQueueId("250 OK id=1tAbCd-000123-Xy")).toBe("1tAbCd-000123-Xy");
    expect(readPhiSmtpQueueId("250 2.0.0 Ok")).toBeNull();
  });
});

describe("a test email", () => {
  it("records the accepted target in config/, and setup status reads it", async () => {
    const accepting = await startFakeSmtp();
    const root = scratchStage({ email: emailConfig([accepting.target]) });
    expect(readPhiEmailTestStatus(root).record).toBeNull();

    const result = await runPhiEmailTest(root, { to: "Operator@Phis.Test", siteKey: null }, async () => null);

    expect(result.report.accepted?.target).toBe(accepting.target);
    expect(result.recordPath).toBe(resolvePhiEmailTestRecordPath(root));
    expect(readPhiEmailTestRecord(root)).toMatchObject({
      version: 1,
      to: "operator@phis.test",
      from: "phis test <noreply@phis.test>",
      siteKey: null,
      target: accepting.target,
      queueId: "4ABCDEF123",
      via: "cli",
    });
    expect(readPhiEmailTestStatus(root).detail).toContain(`accepted by ${accepting.target}`);
    expect(accepting.received[0].data).toContain("Subject: phis test email");
  });

  it("uses the Site's own sender with a Site, and records nothing when no target accepted", async () => {
    const refusing = await startFakeSmtp("rcpt");
    const root = scratchStage({ email: emailConfig([refusing.target]) });
    const result = await runPhiEmailTest(root, { to: "a@phis.test", siteKey: "acme" }, async (key) =>
      key === "acme" ? { mailFrom: "no-reply@acme.test", mailFromName: "Acme" } : null);

    expect(result.report.from).toBe("Acme <no-reply@acme.test>");
    expect(result.report.accepted).toBeNull();
    expect(result.recordPath).toBeNull();
    expect(readPhiEmailTestRecord(root)).toBeNull();
    await expect(runPhiEmailTest(root, { to: "a@phis.test", siteKey: "nope" }, async () => null)).rejects.toThrow(
      "No Site nope.",
    );
  });

  it("refuses an address that is none before connecting", async () => {
    const root = scratchStage({});
    await expect(sendPhiTestEmail({ root, emailConfig: emailConfig([]), to: "nobody", site: null, via: "operator" }))
      .rejects.toThrow("no email address");
    expect(() => readFileSync(resolvePhiEmailTestRecordPath(root))).toThrow();
  });
});
