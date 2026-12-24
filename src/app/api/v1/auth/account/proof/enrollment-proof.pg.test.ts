import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";

import type { Pool } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

import {
  closePhiTestPool,
  createPhiTestSite,
  createPhiTestUser,
  dropPhiTestSites,
  requirePhiTestDatabase,
  type PhiTestSite,
} from "../../../../../../../test/pg/harness";
import { POST as passkeyOptions } from "@/app/api/v1/auth/account/passkeys/register/options/route";
import { POST as proofOptions } from "@/app/api/v1/auth/account/proof/options/route";
import { POST as regenerate } from "@/app/api/v1/auth/account/recovery-codes/regenerate/route";
import { POST as enrollTotp } from "@/app/api/v1/auth/workflow/totp/enroll/route";
import { linkExternalIdentity, upsertSiteAuthMethod } from "@/db/site-auth";
import { confirmPendingTotpFactor, createPendingTotpFactor } from "@/db/user-auth-factors";
import { createUserPasskey } from "@/db/user-passkeys";
import { createUserSession } from "@/db/user-sessions";
import { resetApiV1SiteKeyCacheForTest } from "@/lib/api-v1-guard";
import { buildSessionCookieValue, CSRF_COOKIE_NAME, SESSION_COOKIE_NAME } from "@/lib/auth";
import { PhiUserAccountFlag } from "@/lib/constants/user-account-flags";
import { hashPassword } from "@/lib/password-core";
import { resetRateLimitsForTest } from "@/lib/rate-limit";
import { PHI_AUTH_SESSION_STATES } from "@/lib/site-auth/contracts";
import { PHI_ENROLLMENT_FRESH_SIGN_IN_SECONDS } from "@/lib/site-auth/enrollment-proof";
import { SITE_FLAG_ACTIVE } from "@/lib/site-flags";

/* Adding a passkey, an authenticator app or new recovery codes asks for proof; a stolen session has none. */

vi.mock("server-only", () => ({}));
const assertion = vi.hoisted(() => ({ good: true }));
vi.mock("@/lib/site-auth/passkeys", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/site-auth/passkeys")>();
  return {
    ...actual,
    // The signature itself is `passkeys.test.ts`'s.
    verifyPasskeyAuthentication: async () => {
      if (!assertion.good) throw new actual.PasskeyError("verification_failed");
      return { factorId: "factor", userId: 0 };
    },
  };
});

const configured = process.env.PHIS_PG_TEST === "1";
const PASSWORD = "correct horse battery";

/** The code an authenticator app shows for the key, now. */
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

describe.skipIf(!configured)("proof before a factor is added", () => {
  let pool: Pool;
  let site: PhiTestSite;
  let key: string;

  beforeAll(async () => {
    pool = await requirePhiTestDatabase();
    site = await createPhiTestSite("enrol-proof");
    await pool.query(`INSERT INTO phis.site_auth_config (site_id) VALUES ($1) ON CONFLICT DO NOTHING`, [site.id]);
    await pool.query(`UPDATE phis.sites SET flags = flags | $2 WHERE id = $1`, [site.id, SITE_FLAG_ACTIVE]);
    key = randomBytes(32).toString("hex");
    await pool.query(
      `INSERT INTO phis.site_credentials (id, site_id, secret_hash) VALUES ($1, $2, $3)`,
      [randomUUID(), site.id, createHash("sha256").update(key).digest()],
    );
    for (const [methodKey, stage] of [["password", "primary"], ["passkey", "primary"], ["passkey", "second-factor"], ["totp", "second-factor"]] as const) {
      await upsertSiteAuthMethod({
        siteId: site.id, methodKey, stage, enabled: true, sortOrder: 10, presentation: {}, providerInstallationKey: null,
      });
    }
  });

  beforeEach(() => {
    resetApiV1SiteKeyCacheForTest();
    resetRateLimitsForTest();
    assertion.good = true;
  });

  afterAll(async () => {
    await dropPhiTestSites();
    await closePhiTestPool();
  });

  async function account(options: { password?: boolean; mustChange?: boolean; provider?: boolean } = {}) {
    const userId = await createPhiTestUser(site);
    if (options.password) {
      await pool.query(`INSERT INTO phis.user_password_credentials (user_id, password_hash) VALUES ($1, $2)`,
        [userId, await hashPassword(PASSWORD)]);
    }
    if (options.mustChange) {
      await pool.query(`UPDATE phis.user_accounts SET flags = flags | $2 WHERE id = $1`, [userId, PhiUserAccountFlag.MustChangePassword]);
    }
    if (options.provider) {
      await linkExternalIdentity({ userId, providerKey: "github", issuer: "https://github.com", subject: `s-${userId}-${site.key}` });
    }
    return userId;
  }

  async function signIn(
    userId: number,
    options: { methods?: string[]; authState?: 1 | 3; assuranceLevel?: number; ageSeconds?: number } = {},
  ) {
    const made = await createUserSession({
      userId,
      siteId: site.id,
      authMethodKeys: options.methods ?? ["password"],
      authState: options.authState ?? PHI_AUTH_SESSION_STATES.complete,
      assuranceLevel: options.assuranceLevel ?? (options.authState === PHI_AUTH_SESSION_STATES.factorEnrollmentRequired ? 0 : 1),
    });
    if (options.ageSeconds) {
      await pool.query(`UPDATE phis.user_sessions SET created_at = NOW() - make_interval(secs => $2) WHERE id = $1`,
        [made.id, options.ageSeconds]);
    }
    const csrf = "c".repeat(32);
    return {
      id: made.id,
      cookie: `${SESSION_COOKIE_NAME}=${buildSessionCookieValue(made.id, made.secret)}; ${CSRF_COOKIE_NAME}=${csrf}`,
      csrf,
    };
  }

  async function call(route: (request: NextRequest) => Promise<Response>, session: { cookie: string; csrf: string }, body?: unknown) {
    const response = await route(new NextRequest("https://site.test/api/v1/auth/x", {
      method: "POST",
      headers: {
        "user-agent": "phis-site/test", "x-phis-site-key": site.key, "x-phis-token": key,
        cookie: session.cookie, "x-csrf-token": session.csrf,
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }));
    return { status: response.status, body: await response.json() };
  }

  const ROUTES = [["passkeys/register/options", passkeyOptions], ["totp/enroll", enrollTotp], ["recovery-codes/regenerate", regenerate]] as const;
  const factorCount = async (userId: number) => (await pool.query<{ count: number }>(
    `SELECT count(*)::int AS count FROM phis.user_auth_factors WHERE user_id = $1`, [userId],
  )).rows[0]!.count;

  async function addTotp(userId: number) {
    const factor = await createPendingTotpFactor({ userId, siteId: site.id });
    // The step before now confirms it, so the current code is still unspent.
    await confirmPendingTotpFactor({ factorId: factor.id, userId, siteId: site.id, code: totpCode(factor.manualKey, -1) });
    return factor.manualKey;
  }

  async function addPasskey(userId: number, rpId = `${site.key}.invalid`) {
    await createUserPasskey({
      userId, siteId: site.id, label: "key", publicKey: new Uint8Array(32), userHandle: "handle", signCount: 0,
      transports: [], flags: 0, aaguid: null, credentialId: randomBytes(16), rpId,
    });
  }

  it.each(ROUTES)("%s gives a session alone nothing", async (_name, route) => {
    const userId = await account({ password: true });
    const stolen = await signIn(userId);
    for (const body of [undefined, {}]) {
      expect(await call(route, stolen, body)).toMatchObject({ status: 403, body: { code: "proof_required", methods: ["password"] } });
    }
    expect(await call(route, stolen, { password: "guess" })).toMatchObject({ status: 401, body: { code: "password_refused" } });
    expect(await factorCount(userId)).toBe(0);
  });

  it("takes the password, on each of the three", async () => {
    const userId = await account({ password: true });
    const session = await signIn(userId);
    expect((await call(passkeyOptions, session, { password: PASSWORD })).body.options.rp.id).toBe(`${site.key}.invalid`);
    expect((await call(enrollTotp, session, { password: PASSWORD })).status).toBe(200);
    // Past the proof, to the answer of an account without a second factor.
    expect(await call(regenerate, session, { password: PASSWORD })).toMatchObject({ status: 409, body: { code: "second_factor_required" } });
  });

  it("refuses a body that is anything but one proof", async () => {
    const session = await signIn(await account({ password: true }));
    for (const body of [
      [], "x", { password: "" }, { password: 1 }, { password: PASSWORD, factor: { method: "totp", code: "1" } },
      { password: PASSWORD, label: "x" }, { factor: "totp" }, { factor: { method: "recovery-code", code: "AAAAA-00000" } },
      { factor: { method: "totp", code: 1 } }, { factor: { method: "passkey" } },
    ]) {
      expect(await call(enrollTotp, session, body), JSON.stringify(body)).toMatchObject({ status: 400, body: { code: "invalid_proof" } });
    }
  });

  it("takes an authenticator code or a passkey of the host, and names what counts", async () => {
    const userId = await account();
    const manualKey = await addTotp(userId);
    await addPasskey(userId);
    const session = await signIn(userId, { methods: ["github"] });
    // A factor there is: a fresh provider sign-in is not enough.
    expect(await call(enrollTotp, session)).toMatchObject({ status: 403, body: { code: "proof_required", methods: ["totp", "passkey"] } });
    expect(await call(enrollTotp, session, { password: "x" })).toMatchObject({ status: 403, body: { code: "proof_required" } });
    expect(await call(enrollTotp, session, { factor: { method: "totp", code: "000000" } }))
      .toMatchObject({ status: 401, body: { code: "factor_refused" } });
    expect((await call(passkeyOptions, session, { factor: { method: "totp", code: totpCode(manualKey) } })).status).toBe(200);
    expect((await call(proofOptions, session)).body.options.allowCredentials).toHaveLength(1);
    expect((await call(enrollTotp, session, { factor: { method: "passkey", response: {} } })).status).toBe(200);
    assertion.good = false;
    expect(await call(enrollTotp, session, { factor: { method: "passkey", response: {} } }))
      .toMatchObject({ status: 401, body: { code: "factor_refused" } });
  });

  it("does not count a passkey of a host the Site has left", async () => {
    const userId = await account({ password: true });
    await addPasskey(userId, "old.invalid");
    const session = await signIn(userId);
    expect((await call(enrollTotp, session)).body.methods).toEqual(["password"]);
    expect(await call(proofOptions, session)).toMatchObject({ body: { code: "no_passkey" } });
  });

  it("asks an account with neither for a provider sign-in of the last ten minutes", async () => {
    expect(PHI_ENROLLMENT_FRESH_SIGN_IN_SECONDS).toBe(600);
    const userId = await account({ provider: true });
    const old = await signIn(userId, { methods: ["github"], ageSeconds: 601 });
    for (const [, route] of ROUTES) {
      expect(await call(route, old)).toMatchObject({ status: 403, body: { code: "fresh_sign_in_required" } });
    }
    // A young session that no provider signed in is no proof either.
    expect((await call(enrollTotp, await signIn(userId, { methods: ["password"] }))).body.code).toBe("fresh_sign_in_required");
    expect((await call(enrollTotp, await signIn(userId, { methods: ["github"], ageSeconds: 590 }))).status).toBe(200);
  });

  it("counts no password that has to be changed", async () => {
    const userId = await account({ password: true, mustChange: true });
    const session = await signIn(userId);
    for (const body of [undefined, { password: PASSWORD }]) {
      expect(await call(enrollTotp, session, body)).toMatchObject({ status: 403, body: { code: "password_change_required" } });
    }
    expect((await call(enrollTotp, await signIn(userId, { methods: ["github"] }))).status).toBe(200);
  });

  it("lets a sign-in enroll the factor its Site requires, and only one that never was complete and is young", async () => {
    const waiting = PHI_AUTH_SESSION_STATES.factorEnrollmentRequired;
    for (const [, route] of ROUTES.slice(0, 2)) {
      const userId = await account({ password: true });
      expect((await call(route, await signIn(userId, { authState: waiting }))).status).toBe(200);
      // A finished session that a changed policy sent back: the stolen one.
      expect(await call(route, await signIn(userId, { authState: waiting, assuranceLevel: 1 })))
        .toMatchObject({ status: 403, body: { code: "proof_required" } });
      const late = await signIn(userId, { authState: waiting, ageSeconds: 601 });
      expect(await call(route, late)).toMatchObject({ status: 403, body: { code: "proof_required" } });
      expect((await call(route, late, { password: PASSWORD })).status).toBe(200);
    }
  });

  it("limits the guesses at the password", async () => {
    const session = await signIn(await account({ password: true }));
    let last = 0;
    for (let attempt = 0; attempt < 11; attempt += 1) last = (await call(enrollTotp, session, { password: "guess" })).status;
    expect(last).toBe(429);
  });
});
