import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";

import type { Pool } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { PhiBaseRole } from "@phis/contracts/access";
import { PhiMemberTokenScope } from "@phis/contracts/member-token";

import {
  closePhiTestPool,
  createPhiTestSite,
  createPhiTestUser,
  dropPhiTestSites,
  requirePhiTestDatabase,
  type PhiTestSite,
} from "../../../../../../../test/pg/harness";
import { DELETE as deleteFactor } from "@/app/api/v1/auth/account/factors/[factorId]/route";
import { GET as readSecurity } from "@/app/api/v1/auth/account/security/route";
import { POST as confirmEmail } from "@/app/api/v1/auth/workflow/email/confirm/route";
import { POST as enrollEmail } from "@/app/api/v1/auth/workflow/email/enroll/route";
import { POST as send } from "@/app/api/v1/auth/workflow/email/send/route";
import { POST as confirmTotp } from "@/app/api/v1/auth/workflow/totp/confirm/route";
import { POST as enrollTotp } from "@/app/api/v1/auth/workflow/totp/enroll/route";
import { POST as verify } from "@/app/api/v1/auth/workflow/verify/route";
import { GET as readWorkflow } from "@/app/api/v1/auth/workflow/route";
import { POST as issueToken } from "@/app/api/v1/auth/account/tokens/route";
import { deleteExpiredAuthEmailCodes } from "@/db/auth-email-codes";
import { resetPhiSecondFactor } from "@/db/second-factor-reset.mts";
import { readSiteAuthSettings, saveSiteAuthFactorSection } from "@/db/site-auth";
import { createUserPasskey } from "@/db/user-passkeys";
import { createUserSession, getSessionById } from "@/db/user-sessions";
import { upsertUserSiteMembership } from "@/db/user-site-memberships";
import { resetApiV1SiteKeyCacheForTest } from "@/lib/api-v1-guard";
import { buildSessionCookieValue, CSRF_COOKIE_NAME, SESSION_COOKIE_NAME } from "@/lib/auth";
import { hashPassword } from "@/lib/password-core";
import { attemptPhiNotificationNow } from "@/lib/notifications/deliver";
import { resetRateLimitsForTest } from "@/lib/rate-limit";
import { beginSiteAuthenticationSession, reevaluateCompleteSession } from "@/lib/site-auth/assurance";
import { PHI_AUTH_SESSION_STATES, type PhiAuthFactorRule } from "@/lib/site-auth/contracts";
import { SITE_FLAG_ACTIVE } from "@/lib/site-flags";

/* The e-mail code and the factor levels against PostgreSQL: one use, five tries, what each level asks. */

vi.mock("server-only", () => ({}));
// The limit notice is queued after the answer, which needs a request scope a test has none of.
vi.mock("next/server", async (actual) => ({ ...(await actual<typeof import("next/server")>()), after: vi.fn() }));
// No mail leaves the machine: what would be sent is kept here.
const mail = vi.hoisted(() => ({
  sent: [] as Array<{ to: string; subject: string; text: string; html?: string }>,
  down: false,
  /** While set, a send waits for it: a mail server that takes its time. */
  hold: null as Promise<void> | null,
}));
vi.mock("@/lib/email", async (actual) => ({
  ...(await actual<typeof import("@/lib/email")>()),
  sendEmail: async (input: { to: string; subject: string; text: string; html?: string }) => {
    if (mail.hold) await mail.hold;
    if (mail.down) throw new Error("relay down");
    mail.sent.push(input);
    return "message-id";
  },
}));

const configured = process.env.PHIS_PG_TEST === "1";
const PASSWORD = "correct horse battery";

function totpCode(manualKey: string, offsetSteps = 0) {
  let bits = 0;
  let value = 0;
  const bytes: number[] = [];
  for (const character of manualKey) {
    value = (value << 5) | "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567".indexOf(character);
    bits += 5;
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30_000) + offsetSteps));
  const digest = createHmac("sha1", Buffer.from(bytes)).update(counter).digest();
  const at = digest.at(-1)! & 15;
  return String((digest.readUInt32BE(at) & 0x7fffffff) % 1_000_000).padStart(6, "0");
}

type Session = { id: string; cookie: string };

describe.skipIf(!configured)("e-mail codes and factor levels against PostgreSQL", () => {
  let pool: Pool;
  let site: PhiTestSite;
  let key: string;

  beforeAll(async () => {
    pool = await requirePhiTestDatabase();
    await dropPhiTestSites();
    site = await createPhiTestSite("email-code");
    await pool.query(`INSERT INTO phis.site_auth_config (site_id) VALUES ($1) ON CONFLICT DO NOTHING`, [site.id]);
    await pool.query(`UPDATE phis.sites SET flags = flags | $2 WHERE id = $1`, [site.id, SITE_FLAG_ACTIVE]);
    key = randomBytes(32).toString("hex");
    await pool.query(
      `INSERT INTO phis.site_credentials (id, site_id, secret_hash) VALUES ($1, $2, $3)`,
      [randomUUID(), site.id, createHash("sha256").update(key).digest()],
    );
  });

  beforeEach(async () => {
    resetApiV1SiteKeyCacheForTest();
    resetRateLimitsForTest();
    mail.sent.length = 0;
    mail.down = false;
    mail.hold = null;
    await rules([]);
  });

  afterAll(async () => {
    await dropPhiTestSites();
    await closePhiTestPool();
  });

  const rules = (next: PhiAuthFactorRule[], emailCode = true) => saveSiteAuthFactorSection(site.id, {
    factorPolicy: () => ({ rules: next }),
    recoveryCodes: true,
    emailCode,
  });
  const level = (requirement: PhiAuthFactorRule["requirement"], change: Partial<PhiAuthFactorRule> = {}) =>
    ({ audienceFlags: 3, requirement, interim: null, graceUntil: null, ...change });

  async function account() {
    const userId = await createPhiTestUser(site);
    await pool.query(`INSERT INTO phis.user_password_credentials (user_id, password_hash) VALUES ($1, $2)`,
      [userId, await hashPassword(PASSWORD)]);
    return userId;
  }

  async function signIn(
    userId: number,
    authState: 1 | 2 | 3 = PHI_AUTH_SESSION_STATES.complete,
    methods = ["password"],
  ): Promise<Session> {
    const made = await createUserSession({
      userId,
      siteId: site.id,
      authMethodKeys: methods,
      authState,
      assuranceLevel: authState === PHI_AUTH_SESSION_STATES.complete ? 1 : 0,
    });
    return { id: made.id, cookie: `${SESSION_COOKIE_NAME}=${buildSessionCookieValue(made.id, made.secret)}` };
  }
  const waiting = (userId: number) => signIn(userId, PHI_AUTH_SESSION_STATES.factorChallengeRequired);

  async function call(
    route: (request: NextRequest, context: never) => Promise<Response>,
    session: Session,
    body?: unknown,
    options: { method?: string; context?: unknown } = {},
  ) {
    const csrf = "c".repeat(32);
    const response = await route(new NextRequest("https://site.test/api/v1/auth/x", {
      method: options.method ?? "POST",
      headers: {
        "user-agent": "phis-site/test", "x-phis-site-key": site.key, "x-phis-token": key,
        cookie: `${session.cookie}; ${CSRF_COOKIE_NAME}=${csrf}`, "x-csrf-token": csrf,
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }), options.context as never);
    return { status: response.status, body: await response.json() };
  }

  // The paragraph that holds nothing else: the Site's name carries a process id, which can be six digits too.
  const lastCode = () => />(\d{6})<\/p>/.exec(mail.sent.at(-1)!.html!)![1]!;
  const wrong = (code: string) => String((Number(code) + 1) % 1_000_000).padStart(6, "0");
  const ask = (session: Session, resend = false, purpose = "sign-in") => call(send, session, { purpose, resend });
  const answer = (session: Session, code: string, methodKey = "email-otp") => call(verify, session, { methodKey, code });
  const age = (session: Session, seconds: number) => pool.query(
    `UPDATE phis.auth_email_codes
     SET sent_at = sent_at - make_interval(secs => $2), created_at = created_at - make_interval(secs => $2)
     WHERE session_id = $1`,
    [session.id, seconds],
  );
  const factorTypes = async (userId: number) => (await pool.query<{ factor_type: number }>(
    `SELECT factor_type FROM phis.user_auth_factors WHERE user_id = $1 AND factor_type <> 3 ORDER BY 1`, [userId],
  )).rows.map((row) => row.factor_type);

  async function turnOn(userId: number) {
    const session = await signIn(userId);
    expect((await call(enrollEmail, session, { password: PASSWORD })).status).toBe(200);
    const confirmed = await call(confirmEmail, session, { code: lastCode() });
    expect(confirmed.status).toBe(200);
    mail.sent.length = 0;
    return { session, recoveryCodes: confirmed.body.recoveryCodes as string[] };
  }

  async function addTotp(session: Session) {
    const enrolled = await call(enrollTotp, session, { password: PASSWORD });
    expect(enrolled.status).toBe(200);
    expect((await call(confirmTotp, session, {
      factorId: enrolled.body.factorId,
      code: totpCode(enrolled.body.manualKey, -1),
    })).status).toBe(200);
    return enrolled.body.manualKey as string;
  }

  it("has app and e-mail code on from the start", async () => {
    const { rows } = await pool.query(`SELECT column_default FROM information_schema.columns
      WHERE table_schema = 'phis' AND table_name = 'site_auth_config' AND column_name = 'config'`);
    expect(rows[0].column_default).toContain('"email-otp"');
    const { methods, policy } = await readSiteAuthSettings(site.id);
    expect(policy!.factorPolicy).toEqual({ rules: [] });
    expect(methods.filter((method) => method.stage === "second-factor" && method.enabled).map((method) => method.methodKey))
      .toEqual(["totp", "passkey", "email-otp"]);
  });

  it("turns on with proof and a typed code, and brings recovery codes", async () => {
    const userId = await account();
    const session = await signIn(userId);
    expect(await call(enrollEmail, session)).toMatchObject({ status: 403, body: { code: "proof_required" } });
    expect(await ask(session, false, "enrolment")).toMatchObject({ status: 409, body: { code: "email_code_not_available" } });
    const sent = await call(enrollEmail, session, { password: PASSWORD });
    expect(sent).toMatchObject({ status: 200, body: { sentTo: "p…@example.invalid", resendAfter: 60 } });
    expect(mail.sent).toHaveLength(1);
    expect(mail.sent[0]!.subject).not.toContain(lastCode());
    // The outbox holds the code's id, and nothing once the mail is out.
    const { rows } = await pool.query(`SELECT occasion, params FROM phis.notification_outbox WHERE recipient_user_id = $1`, [userId]);
    expect(rows).toEqual([{ occasion: "confirmation_code", params: {} }]);
    expect(await factorTypes(userId)).toEqual([]);
    expect(await ask(session, false, "enrolment")).toMatchObject({ status: 200 });
    expect(mail.sent).toHaveLength(1);
    const confirmed = await call(confirmEmail, session, { code: lastCode() });
    expect(confirmed).toMatchObject({ status: 200, body: { complete: false } });
    expect(confirmed.body.recoveryCodes).toHaveLength(10);
    expect(await factorTypes(userId)).toEqual([4]);
    expect((await call(readSecurity, session, undefined, { method: "GET" })).body).toMatchObject({
      signInFactorMethods: ["email-otp"],
      factors: [{ type: 4 }],
    });
  });

  it("signs in with a code sent once, and only once", async () => {
    const userId = await account();
    await turnOn(userId);
    const session = await waiting(userId);
    // One sends; the other is told to wait, not that a mail went out which may still fail.
    const together = await Promise.all([ask(session), ask(session)]);
    expect(together.map((entry) => entry.status).sort()).toEqual([200, 429]);
    // Once it is out, the live code is answered without a second mail.
    expect(await ask(session)).toMatchObject({ status: 200, body: { sentTo: "p…@example.invalid" } });
    expect(mail.sent).toHaveLength(1);
    expect(await ask(session, true)).toMatchObject({ status: 429, body: { code: "too_many_attempts" } });
    const code = lastCode();
    const answers = await Promise.all([answer(session, code), answer(session, code)]);
    expect(answers.map((entry) => entry.status).sort()).toEqual([200, 400]);
    expect(answers.find((entry) => entry.status === 200)!.body).toMatchObject({ complete: true });
    expect((await getSessionById(session.id))!.authState).toBe(PHI_AUTH_SESSION_STATES.complete);
  });

  it("refuses the right code after five wrong ones", async () => {
    const userId = await account();
    await turnOn(userId);
    const session = await waiting(userId);
    await ask(session);
    const code = lastCode();
    for (let attempt = 0; attempt < 5; attempt += 1) {
      expect(await answer(session, wrong(code))).toMatchObject({ status: 400, body: { code: "email_code_refused" } });
    }
    expect(await answer(session, code)).toMatchObject({ status: 400, body: { code: "email_code_expired" } });
  });

  it("counts ten parallel wrong tries as five", async () => {
    const userId = await account();
    await turnOn(userId);
    const session = await waiting(userId);
    await ask(session);
    const code = lastCode();
    // Turning the factor on was one try of the account's ten a minute.
    resetRateLimitsForTest();
    const answers = await Promise.all(Array.from({ length: 10 }, () => answer(session, wrong(code))));
    expect(answers.filter((entry) => entry.body.code === "email_code_refused")).toHaveLength(5);
    expect(answers.filter((entry) => entry.body.code === "email_code_expired")).toHaveLength(5);
  });

  it("drops the old code on a resend, and takes no code of another session", async () => {
    const userId = await account();
    await turnOn(userId);
    const session = await waiting(userId);
    await ask(session);
    const old = lastCode();
    await age(session, 61);
    expect((await ask(session, true)).status).toBe(200);
    const fresh = lastCode();
    if (fresh !== old) expect(await answer(session, old)).toMatchObject({ status: 400 });
    const other = await waiting(userId);
    expect(await answer(other, fresh)).toMatchObject({ status: 400, body: { code: "email_code_expired" } });
    expect((await answer(session, fresh)).status).toBe(200);
  });

  it("stops at five mails an hour", async () => {
    const userId = await account();
    await turnOn(userId);
    resetRateLimitsForTest();
    const session = await waiting(userId);
    for (let mails = 0; mails < 5; mails += 1) {
      expect((await ask(session, true)).status).toBe(200);
      await age(session, 61);
    }
    expect((await ask(session, true)).status).toBe(429);
    expect(mail.sent).toHaveLength(5);
  });

  it("is dead once the address changed", async () => {
    const userId = await account();
    await turnOn(userId);
    const session = await waiting(userId);
    await ask(session);
    await pool.query(`UPDATE phis.user_emails SET email_normalized = 'pgtest-moved-' || email_normalized WHERE user_id = $1`, [userId]);
    expect(await answer(session, lastCode())).toMatchObject({ status: 400, body: { code: "email_code_expired" } });
  });

  it("answers 503 where the mail does not go out, and lets the next try go at once", async () => {
    const userId = await account();
    await turnOn(userId);
    const session = await waiting(userId);
    mail.down = true;
    expect(await ask(session)).toMatchObject({ status: 503, body: { code: "email_code_not_sent" } });
    mail.down = false;
    expect((await ask(session)).status).toBe(200);
    expect(mail.sent).toHaveLength(1);
    // The mail of the replaced code is still owed, and is dropped rather than sent.
    const { rows } = await pool.query<{ id: string }>(
      `UPDATE phis.notification_outbox SET next_attempt_at = NOW()
       WHERE recipient_user_id = $1 AND sent_at IS NULL AND params ? 'emailCodeId' RETURNING id`,
      [userId],
    );
    expect(rows).toHaveLength(1);
    expect(await attemptPhiNotificationNow(rows[0]!.id)).toBe("dropped");
    expect(mail.sent).toHaveLength(1);
  });

  it("rests beside an authenticator app and counts again without it", async () => {
    const userId = await account();
    const { session } = await turnOn(userId);
    await addTotp(session);
    const challenged = await waiting(userId);
    expect(await ask(challenged)).toMatchObject({ status: 409, body: { code: "email_code_not_available" } });
    expect(await answer(challenged, "000000")).toMatchObject({ status: 409, body: { code: "email_code_not_available" } });
    const { rows } = await pool.query<{ id: string }>(
      `SELECT id FROM phis.user_auth_factors WHERE user_id = $1 AND factor_type = 2`, [userId]);
    expect((await call(deleteFactor, session, undefined, {
      method: "DELETE",
      context: { params: Promise.resolve({ factorId: rows[0]!.id }) },
    })).status).toBe(200);
    expect((await ask(await waiting(userId))).status).toBe(200);
  });

  it("leads from password and code to setting up an app under level 3", async () => {
    const userId = await account();
    await turnOn(userId);
    await rules([level("strong-second-factor")]);
    const session = await waiting(userId);
    // The password alone sets up nothing.
    expect((await call(enrollTotp, session)).status).toBe(409);
    await ask(session);
    const answered = await answer(session, lastCode());
    expect(answered).toMatchObject({
      status: 200,
      body: { complete: false, workflow: { state: "factor-enrollment-required", methodKeys: ["totp", "passkey"] } },
    });
    expect(await getSessionById(session.id)).toMatchObject({
      authState: PHI_AUTH_SESSION_STATES.factorEnrollmentRequired,
      assuranceLevel: 0,
      authMethodKeys: ["password", "email-otp"],
    });
    expect(await call(enrollEmail, session)).toMatchObject({ status: 409, body: { code: "email_code_not_available" } });
    const enrolled = await call(enrollTotp, session);
    expect(enrolled.status).toBe(200);
    expect(await call(confirmTotp, session, { factorId: enrolled.body.factorId, code: totpCode(enrolled.body.manualKey) }))
      .toMatchObject({ status: 200, body: { complete: true } });
  });

  it("takes a recovery code on level 3 as strong only beside a strong factor", async () => {
    const userId = await account();
    const { session, recoveryCodes } = await turnOn(userId);
    await rules([level("strong-second-factor")]);
    expect(await answer(await waiting(userId), recoveryCodes[0]!, "recovery-code"))
      .toMatchObject({ status: 200, body: { complete: false, workflow: { state: "factor-enrollment-required" } } });
    await rules([]);
    resetRateLimitsForTest();
    await addTotp(session);
    const { rows } = await pool.query(`SELECT count(*)::int AS count FROM phis.user_auth_factors
      WHERE user_id = $1 AND factor_type = 3`, [userId]);
    expect(rows[0].count).toBe(10);
    await rules([level("strong-second-factor")]);
    const codes = (await call(
      (await import("@/app/api/v1/auth/account/recovery-codes/regenerate/route")).POST,
      session,
      { password: PASSWORD },
    )).body.recoveryCodes as string[];
    expect(await answer(await waiting(userId), codes[0]!, "recovery-code"))
      .toMatchObject({ status: 200, body: { complete: true } });
  });

  it("enrolls the first factor by e-mail code under level 2", async () => {
    const userId = await account();
    await rules([level("second-factor")]);
    const session = await signIn(userId, PHI_AUTH_SESSION_STATES.factorEnrollmentRequired);
    expect((await call(enrollEmail, session)).status).toBe(200);
    expect(await call(confirmEmail, session, { code: lastCode() }))
      .toMatchObject({ status: 200, body: { complete: true } });
  });

  it("is neither offered nor accepted where the Site switched it off", async () => {
    const userId = await account();
    await turnOn(userId);
    await rules([], false);
    const session = await waiting(userId);
    expect(await ask(session)).toMatchObject({ status: 403, body: { code: "method_disabled" } });
    expect(await answer(session, "000000")).toMatchObject({ status: 403, body: { code: "method_disabled" } });
  });

  it("does not let a date for staff excuse a customer's running session", async () => {
    const userId = await account();
    const session = await signIn(userId);
    await rules([
      level("strong-second-factor", { audienceFlags: 1, graceUntil: new Date(Date.now() + 86_400_000).toISOString() }),
      level("second-factor", { audienceFlags: 2, graceUntil: new Date(Date.now() - 1_000).toISOString() }),
    ]);
    const row = (await getSessionById(session.id))!;
    expect(new Date(row.factorGraceUntil!).getTime()).toBeLessThan(Date.now());
    expect(await reevaluateCompleteSession({
      sessionId: row.id, siteId: row.siteId, userId: row.userId, coreRoleFlags: row.coreRoleFlags,
      authMethodKeys: row.authMethodKeys, authPolicyRevision: row.authPolicyRevision,
    })).toBe(PHI_AUTH_SESSION_STATES.factorEnrollmentRequired);
  });

  const workflowOf = async (session: Session) =>
    (await call(readWorkflow, session, undefined, { method: "GET" })).body.workflow;
  const signInWithPassword = (userId: number) => beginSiteAuthenticationSession({
    request: new NextRequest("https://site.test/api/v1/auth/password/login", { method: "POST" }),
    userId, siteId: site.id, coreRoleFlags: 0, authMethodKeys: ["password"], nextPath: "/",
  });
  const asSession = (made: { id: string; secret: string }): Session =>
    ({ id: made.id, cookie: `${SESSION_COOKIE_NAME}=${buildSessionCookieValue(made.id, made.secret)}` });

  it.each(["second-factor", "strong-second-factor"] as const)(
    "asks a switched-off e-mail code, under %s, only to get to setting up an app or passkey",
    async (requirement) => {
      const userId = await account();
      await turnOn(userId);
      await rules([level(requirement)], false);
      const made = await signInWithPassword(userId);
      expect(made).toMatchObject({ authState: PHI_AUTH_SESSION_STATES.factorChallengeRequired, workflowMethodKeys: ["email-otp"] });
      const session = asSession(made);
      expect(await workflowOf(session)).toMatchObject({ methodKeys: ["email-otp"] });
      // The password alone sets up nothing.
      expect((await call(enrollTotp, session)).status).toBe(409);
      expect((await ask(session)).status).toBe(200);
      expect(await answer(session, lastCode())).toMatchObject({
        status: 200,
        body: { complete: false, workflow: { state: "factor-enrollment-required", methodKeys: ["totp", "passkey"] } },
      });
      // Nothing else: it cannot be turned on again while the Site has it off.
      expect((await call(enrollEmail, session)).status).toBe(403);
      const enrolled = await call(enrollTotp, session);
      expect(enrolled.status).toBe(200);
      expect(await call(confirmTotp, session, { factorId: enrolled.body.factorId, code: totpCode(enrolled.body.manualKey) }))
        .toMatchObject({ status: 200, body: { complete: true } });
    },
  );

  it("never takes an e-mail code as proof or step-up, and gives no token for one", async () => {
    const userId = await account();
    await upsertUserSiteMembership({ userId, siteId: site.id, coreRoleFlags: PhiBaseRole.Builder });
    await turnOn(userId);
    const session = await signIn(userId);
    const factor = { method: "email-otp", code: "000000" };
    const token = (given: unknown) => call(issueToken, session, {
      label: "agent", scopeFlags: PhiMemberTokenScope.Read, days: 7, factor: given,
    });
    expect(await call(enrollTotp, session, { factor })).toMatchObject({ status: 400, body: { code: "invalid_proof" } });
    expect(await call(enrollTotp, session, {}))
      .toMatchObject({ status: 403, body: { code: "proof_required", methods: ["password"] } });
    expect(await token(factor)).toMatchObject({ status: 400, body: { code: "invalid_token_input" } });
    expect(await token({ method: "totp", code: "000000" }))
      .toMatchObject({ status: 409, body: { code: "second_factor_required" } });
    await addTotp(session);
    expect(await call(enrollTotp, session, { factor })).toMatchObject({ status: 400, body: { code: "invalid_proof" } });
    expect(await token(factor)).toMatchObject({ status: 400, body: { code: "invalid_token_input" } });
  });

  it("tells the holder of a lapsed sign-in that it lapsed, and nobody else", async () => {
    const userId = await account();
    await turnOn(userId);
    const read = async (session: Session) => {
      const { status, body } = await call(readWorkflow, session, undefined, { method: "GET" });
      return { status, body };
    };
    const lapse = (session: Session) => pool.query(
      `UPDATE phis.user_sessions SET authenticated_at = NOW() - INTERVAL '11 minutes' WHERE id = $1`, [session.id]);
    const plain = { status: 401, body: { authenticated: false } };

    const complete = await signIn(userId);
    expect(await read(complete)).toMatchObject({ status: 200, body: { authenticated: true } });
    const session = await waiting(userId);
    expect(await read(session)).toMatchObject({ status: 200, body: { authenticated: false } });

    await lapse(session);
    mail.sent.length = 0;
    expect(await read(session)).toEqual({ status: 401, body: { authenticated: false, code: "sign_in_lapsed" } });
    expect(mail.sent).toHaveLength(0);
    // No cookie, an unknown session, the right session with a wrong secret, a revoked one.
    expect(await read({ id: session.id, cookie: "x=1" })).toEqual(plain);
    const unknown = buildSessionCookieValue(randomUUID(), "s".repeat(43));
    expect(await read({ id: session.id, cookie: `${SESSION_COOKIE_NAME}=${unknown}` })).toEqual(plain);
    const forged = buildSessionCookieValue(session.id, "s".repeat(43));
    expect(await read({ id: session.id, cookie: `${SESSION_COOKIE_NAME}=${forged}` })).toEqual(plain);
    await pool.query(`UPDATE phis.user_sessions SET revoked_at = NOW() WHERE id = $1`, [session.id]);
    expect(await read(session)).toEqual(plain);
  });

  it("sends no second mail while the first is still on its way", async () => {
    const userId = await account();
    await turnOn(userId);
    const session = await waiting(userId);
    let release!: () => void;
    mail.hold = new Promise<void>((resolve) => { release = resolve; });
    const first = ask(session);
    await vi.waitFor(async () => expect((await pool.query(
      `SELECT 1 FROM phis.auth_email_codes WHERE session_id = $1`, [session.id])).rowCount).toBe(1));
    // Nor is a reload told of a mail that may still fail.
    for (const again of [await ask(session), await ask(session, true)]) {
      expect(again).toMatchObject({ status: 429, body: { code: "too_many_attempts" } });
      expect(again.body).not.toHaveProperty("sentTo");
    }
    release();
    expect((await first).status).toBe(200);
    expect(mail.sent).toHaveLength(1);
    expect((await answer(session, lastCode())).status).toBe(200);
  });

  it("takes a code only for the purpose it was sent for", async () => {
    const userId = await account();
    await turnOn(userId);
    const session = await waiting(userId);
    await ask(session);
    // The same session asked for a sign-in code; it confirms no enrolment.
    await pool.query(`UPDATE phis.user_sessions SET auth_state = 3 WHERE id = $1`, [session.id]);
    expect(await call(confirmEmail, session, { code: lastCode() }))
      .toMatchObject({ status: 400, body: { code: "email_code_expired" } });
  });

  it("rests beside a passkey of this host and counts beside one of a former host", async () => {
    const addPasskey = (userId: number, rpId: string) => createUserPasskey({
      userId, siteId: site.id, label: "key", publicKey: new Uint8Array(32), userHandle: "handle", signCount: 0,
      transports: [], flags: 0, aaguid: null, credentialId: randomBytes(16), rpId,
    });
    for (const [rpId, status] of [[`${site.key}.invalid`, 409], ["old.invalid", 200]] as const) {
      const userId = await account();
      await turnOn(userId);
      await addPasskey(userId, rpId);
      expect((await ask(await waiting(userId))).status).toBe(status);
    }
  });

  it("goes with a reset and with the hourly prune", async () => {
    const userId = await account();
    await turnOn(userId);
    const session = await waiting(userId);
    await ask(session);
    await pool.query(`UPDATE phis.auth_email_codes
      SET created_at = NOW() - INTERVAL '20 minutes', expires_at = NOW() - INTERVAL '10 minutes' WHERE session_id = $1`, [session.id]);
    await deleteExpiredAuthEmailCodes();
    const { rows } = await pool.query(`SELECT 1 FROM phis.auth_email_codes WHERE session_id = $1`, [session.id]);
    expect(rows).toHaveLength(0);
    await resetPhiSecondFactor(pool, { userId, siteId: site.id });
    expect(await factorTypes(userId)).toEqual([]);
  });
});
