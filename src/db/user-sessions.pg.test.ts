import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  closePhiTestPool,
  createPhiTestSite,
  createPhiTestUser,
  dropPhiTestSites,
  requirePhiTestDatabase,
  type PhiTestSite,
} from "../../test/pg/harness";
import type { Pool } from "pg";

import {
  acceptSession,
  createUserSession,
  getSessionById,
  listLiveUserSessionsForSite,
  listUserSessionsForSite,
  revokeOtherDeviceSessions,
  revokeOtherPendingUserSessionsForSite,
  revokeUserSessions,
  updateUserSessionAuthState,
} from "./user-sessions";
import { upsertUserSiteMembership } from "./user-site-memberships";
import { PhiBaseRole } from "@/lib/constants/phi-base-roles";
import { PHI_AUTH_SESSION_STATES } from "@/lib/site-auth/contracts";
import { sha256Hex } from "@/lib/auth";

// One pool for the file: the harness does not reopen one it has closed.
afterAll(async () => {
  await closePhiTestPool();
});

/**
 * Whether a session falls with the password is something only PostgreSQL can answer: the statement
 * compares the session id with the one to spare, and the column is a `uuid`. A fake accepts any
 * comparison; the database refuses one between a uuid and a text, and did, on every call, so the
 * sessions a new password was meant to end stayed open. These run the statement for real.
 */
describe("revokeUserSessions against PostgreSQL", () => {
  let pool: Pool;
  let site: PhiTestSite;
  let userId: number;

  beforeAll(async () => {
    pool = await requirePhiTestDatabase();
    await dropPhiTestSites();
    site = await createPhiTestSite("sessions");
    userId = await createPhiTestUser(site);
  });

  afterAll(async () => {
    await dropPhiTestSites();
  });

  async function openSession() {
    const session = await createUserSession({ userId, siteId: site.id, authMethodKeys: ["password"] });
    return session.id;
  }

  // Straight from the column: the session reader joins the Site's auth configuration, which the test
  // Site does not carry, and a reader that answers "no session" would pass as "revoked".
  async function isRevoked(sessionId: string) {
    const { rows } = await pool.query<{ revoked_at: Date | null }>(
      `SELECT revoked_at FROM phis.user_sessions WHERE id = $1`,
      [sessionId],
    );
    if (rows.length === 0) {
      throw new Error(`Session ${sessionId} is gone; the test expected it revoked or spared, not deleted.`);
    }
    return rows[0]!.revoked_at != null;
  }

  it("ends every session of the account when nobody is spared", async () => {
    const first = await openSession();
    const second = await openSession();

    await revokeUserSessions(userId);

    expect(await isRevoked(first)).toBe(true);
    expect(await isRevoked(second)).toBe(true);
  });

  it("ends only the other waiting sessions when a factor is confirmed", async () => {
    await revokeUserSessions(userId);
    const current = await openSession();
    const complete = await openSession();
    const waiting = await openSession();
    await updateUserSessionAuthState({
      sessionId: waiting,
      authState: PHI_AUTH_SESSION_STATES.factorEnrollmentRequired,
      authPolicyRevision: 1,
    });

    expect(await revokeOtherPendingUserSessionsForSite({ userId, siteId: site.id, exceptSessionId: current })).toBe(1);

    expect(await isRevoked(waiting)).toBe(true);
    expect(await isRevoked(complete)).toBe(false);
    expect(await isRevoked(current)).toBe(false);
  });

  it("spares the session that changed the password and ends the others", async () => {
    const changing = await openSession();
    const stolen = await openSession();

    await revokeUserSessions(userId, { exceptSessionId: changing });

    expect(await isRevoked(changing)).toBe(false);
    expect(await isRevoked(stolen)).toBe(true);
  });

  it("leaves other accounts' sessions alone", async () => {
    const otherUserId = await createPhiTestUser(site);
    const other = await createUserSession({
      userId: otherUserId,
      siteId: site.id,
      authMethodKeys: ["password"],
    });

    await revokeUserSessions(userId);

    expect(await isRevoked(other.id)).toBe(false);
  });
});

/**
 * A factor policy may be scoped to roles, and a role granted after sign-in changes whom it reaches
 * without moving the Site policy revision. The grant is what has to make the sessions look again.
 */
describe("a Core role change against the sessions it concerns", () => {
  let pool: Pool;
  let site: PhiTestSite;

  beforeAll(async () => {
    pool = await requirePhiTestDatabase();
    await dropPhiTestSites();
    site = await createPhiTestSite("roles-stale");
  });

  afterAll(async () => {
    await dropPhiTestSites();
  });

  async function revisionOf(sessionId: string) {
    const { rows } = await pool.query<{ auth_policy_revision: number }>(
      `SELECT auth_policy_revision FROM phis.user_sessions WHERE id = $1`,
      [sessionId],
    );
    return rows[0]!.auth_policy_revision;
  }

  it("sets the live sessions of that membership to be reevaluated, and nobody else's", async () => {
    const userId = await createPhiTestUser(site);
    const otherUserId = await createPhiTestUser(site);
    const session = await createUserSession({ userId, siteId: site.id, authMethodKeys: ["password"] });
    const other = await createUserSession({
      userId: otherUserId, siteId: site.id, authMethodKeys: ["password"],
    });

    await upsertUserSiteMembership({ userId, siteId: site.id, coreRoleFlags: PhiBaseRole.Author });

    expect(await revisionOf(session.id)).toBe(0);
    expect(await revisionOf(other.id)).toBe(1);
  });

  it("leaves the sessions alone when the roles stay what they were", async () => {
    const userId = await createPhiTestUser(site);
    await upsertUserSiteMembership({ userId, siteId: site.id, coreRoleFlags: PhiBaseRole.Author });
    const session = await createUserSession({ userId, siteId: site.id, authMethodKeys: ["password"] });

    await upsertUserSiteMembership({ userId, siteId: site.id, coreRoleFlags: PhiBaseRole.Author });

    expect(await revisionOf(session.id)).toBe(1);
  });
});

/**
 * The challenge window is measured from `authenticated_at`, so a signed-in session a policy change sends
 * back to the challenge has to start a fresh one -- measured from the original sign-in it would have
 * lapsed already, and a second step on an hour-old request would answer with a kick to the login page.
 */
describe("entering the factor challenge against PostgreSQL", () => {
  let pool: Pool;
  let site: PhiTestSite;
  let userId: number;

  beforeAll(async () => {
    pool = await requirePhiTestDatabase();
    await dropPhiTestSites();
    site = await createPhiTestSite("challenge");
    userId = await createPhiTestUser(site);
  });

  afterAll(async () => {
    await dropPhiTestSites();
  });

  async function authenticatedAt(sessionId: string) {
    const { rows } = await pool.query<{ authenticated_at: Date }>(
      `SELECT authenticated_at FROM phis.user_sessions WHERE id = $1`,
      [sessionId],
    );
    return rows[0]!.authenticated_at.getTime();
  }

  async function signedInAnHourAgo() {
    const { id } = await createUserSession({ userId, siteId: site.id, authMethodKeys: ["password"] });
    await pool.query(
      `UPDATE phis.user_sessions SET authenticated_at = NOW() - INTERVAL '1 hour' WHERE id = $1`,
      [id],
    );
    return id;
  }

  it("restarts the clock when a signed-in session is sent back to the challenge", async () => {
    const id = await signedInAnHourAgo();
    const before = await authenticatedAt(id);

    await updateUserSessionAuthState({
      sessionId: id,
      authState: PHI_AUTH_SESSION_STATES.factorChallengeRequired,
      authPolicyRevision: 2,
    });

    expect(await authenticatedAt(id)).toBeGreaterThan(before + 30 * 60 * 1000);
  });

  it("leaves the clock alone for a session already waiting", async () => {
    const id = await signedInAnHourAgo();
    await pool.query(`UPDATE phis.user_sessions SET auth_state = 2 WHERE id = $1`, [id]);
    const before = await authenticatedAt(id);

    await updateUserSessionAuthState({
      sessionId: id,
      authState: PHI_AUTH_SESSION_STATES.factorChallengeRequired,
      authPolicyRevision: 3,
    });

    expect(await authenticatedAt(id)).toBe(before);
  });
});

/**
 * The secret half of the session cookie is stored as its SHA-256 in 32 bytes. A session stays valid if
 * its hash was written as hex text before the column became `bytea` -- `decode(hex, 'hex')` is those
 * same bytes -- and the check on the column refuses a value that is not a SHA-256.
 */
describe("the session secret hash against PostgreSQL", () => {
  let pool: Pool;
  let site: PhiTestSite;
  let userId: number;

  beforeAll(async () => {
    pool = await requirePhiTestDatabase();
    await dropPhiTestSites();
    site = await createPhiTestSite("session-hash");
    userId = await createPhiTestUser(site);
    // The session reader joins the Site's auth configuration.
    await pool.query(`INSERT INTO phis.site_auth_config (site_id) VALUES ($1)`, [site.id]);
  });

  afterAll(async () => {
    await dropPhiTestSites();
  });

  it("accepts the secret it issued and no other", async () => {
    const created = await createUserSession({ userId, siteId: site.id, authMethodKeys: ["password"] });
    const parsed = { sessionId: created.id, sessionSecret: created.secret };

    expect(await acceptSession(await getSessionById(created.id), parsed, site.id, {})).not.toBeNull();
    expect(await acceptSession(
      await getSessionById(created.id), { ...parsed, sessionSecret: `${created.secret}0` }, site.id, {},
    )).toBeNull();

    const { rows } = await pool.query<{ size: number }>(
      `SELECT octet_length(session_secret_hash) AS size FROM phis.user_sessions WHERE id = $1`,
      [created.id],
    );
    expect(rows[0]!.size).toBe(32);
  });

  it("accepts a session whose hash was stored as hex text before the conversion", async () => {
    const id = "00000000-0000-4000-8000-0000000000a1";
    const secret = "f".repeat(64);
    await pool.query(
      `INSERT INTO phis.user_sessions (id, user_id, site_id, session_secret_hash, expires_at)
       VALUES ($1, $2, $3, decode($4, 'hex'), NOW() + INTERVAL '1 day')`,
      [id, userId, site.id, sha256Hex(secret)],
    );
    expect(await acceptSession(
      await getSessionById(id), { sessionId: id, sessionSecret: secret }, site.id, {},
    )).not.toBeNull();
  });

  it("refuses a hash that is not 32 bytes", async () => {
    await expect(pool.query(
      `INSERT INTO phis.user_sessions (id, user_id, site_id, session_secret_hash, expires_at)
       VALUES ($1, $2, $3, $4, NOW() + INTERVAL '1 day')`,
      ["00000000-0000-4000-8000-0000000000a2", userId, site.id, Buffer.alloc(31)],
    )).rejects.toMatchObject({ code: "23514" });
  });
});

/**
 * The account sees its live sessions and nothing of its history (owner, 2026-11-26); the Site Admin's
 * history read keeps every row. Which rows count as live is the statement's answer, so it runs for real.
 */
describe("the live sessions against the login history", () => {
  let pool: Pool;
  let site: PhiTestSite;
  let userId: number;

  beforeAll(async () => {
    pool = await requirePhiTestDatabase();
    await dropPhiTestSites();
    site = await createPhiTestSite("live-sessions");
    userId = await createPhiTestUser(site);
  });

  afterAll(async () => {
    await dropPhiTestSites();
  });

  it("leaves revoked, expired and lapsed-challenge sessions out of the live list only", async () => {
    const open = async () => (await createUserSession({ userId, siteId: site.id, authMethodKeys: ["password"] })).id;
    const live = await open();
    const revoked = await open();
    const expired = await open();
    const lapsed = await open();
    const waiting = await open();
    await pool.query(`UPDATE phis.user_sessions SET revoked_at = NOW() WHERE id = $1`, [revoked]);
    await pool.query(`UPDATE phis.user_sessions SET expires_at = NOW() - INTERVAL '1 minute' WHERE id = $1`, [expired]);
    await pool.query(
      `UPDATE phis.user_sessions SET auth_state = $2, authenticated_at = NOW() - INTERVAL '1 day' WHERE id = $1`,
      [lapsed, PHI_AUTH_SESSION_STATES.factorChallengeRequired],
    );
    await pool.query(
      `UPDATE phis.user_sessions SET auth_state = $2, authenticated_at = NOW() WHERE id = $1`,
      [waiting, PHI_AUTH_SESSION_STATES.factorChallengeRequired],
    );

    const liveIds = (await listLiveUserSessionsForSite(userId, site.id)).map((session) => session.id);
    expect(liveIds.sort()).toEqual([live, waiting].sort());

    const historyIds = (await listUserSessionsForSite(userId, site.id)).map((session) => session.id);
    expect(historyIds.sort()).toEqual([live, revoked, expired, lapsed, waiting].sort());

    // The account's own list is whole, past the page the Admin's history is cut to.
    for (let index = 0; index < 30; index += 1) await open();
    expect(await listLiveUserSessionsForSite(userId, site.id)).toHaveLength(32);
  });
});

/**
 * One browser, one session: a completed sign-in revokes the user's other live sessions on the Site that
 * carry the same device id. Which rows that reaches is the statement's answer, so it runs for real.
 */
describe("the sessions of one browser against PostgreSQL", () => {
  let pool: Pool;
  let site: PhiTestSite;
  let otherSite: PhiTestSite;
  let userId: number;

  const deviceA = "0f1e2d3c-4b5a-4968-8776-655443322110";
  const deviceB = "1f1e2d3c-4b5a-4968-8776-655443322111";

  beforeAll(async () => {
    pool = await requirePhiTestDatabase();
    await dropPhiTestSites();
    site = await createPhiTestSite("device-sessions");
    otherSite = await createPhiTestSite("device-sessions-other");
    userId = await createPhiTestUser(site);
    await pool.query(
      `INSERT INTO phis.user_site_memberships (user_id, site_id) VALUES ($1, $2)`,
      [userId, otherSite.id],
    );
  });

  afterAll(async () => {
    await dropPhiTestSites();
  });

  async function open(input: { deviceId: string | null; user?: number; siteId?: number }) {
    const session = await createUserSession({
      userId: input.user ?? userId,
      siteId: input.siteId ?? site.id,
      authMethodKeys: ["password"],
      deviceId: input.deviceId,
    });
    return session.id;
  }

  async function revokedAt(sessionId: string) {
    const { rows } = await pool.query<{ revoked_at: Date | null }>(
      `SELECT revoked_at FROM phis.user_sessions WHERE id = $1`,
      [sessionId],
    );
    if (rows.length === 0) {
      throw new Error(`Session ${sessionId} is gone; revoking must not delete it.`);
    }
    return rows[0]!.revoked_at;
  }

  it("records the device id the session was signed in with", async () => {
    const id = await open({ deviceId: deviceA });
    const { rows } = await pool.query<{ device_id: string | null }>(
      `SELECT device_id FROM phis.user_sessions WHERE id = $1`,
      [id],
    );
    expect(rows[0]!.device_id).toBe(deviceA);
  });

  it("revokes the older sessions of the same user on the same browser and keeps the newest", async () => {
    const older = await open({ deviceId: deviceA });
    const old = await open({ deviceId: deviceA });
    const newest = await open({ deviceId: deviceA });

    expect(await revokeOtherDeviceSessions(newest)).toBeGreaterThanOrEqual(2);

    expect(await revokedAt(older)).not.toBeNull();
    expect(await revokedAt(old)).not.toBeNull();
    expect(await revokedAt(newest)).toBeNull();
  });

  it("leaves another browser, another account, another Site and a session without a device alone", async () => {
    const otherUserId = await createPhiTestUser(site);
    const otherBrowser = await open({ deviceId: deviceB });
    const otherAccount = await open({ deviceId: deviceA, user: otherUserId });
    const elsewhere = await open({ deviceId: deviceA, siteId: otherSite.id });
    const unknown = await open({ deviceId: null });
    const newest = await open({ deviceId: deviceA });

    await revokeOtherDeviceSessions(newest);

    expect(await revokedAt(otherBrowser)).toBeNull();
    expect(await revokedAt(otherAccount)).toBeNull();
    expect(await revokedAt(elsewhere)).toBeNull();
    expect(await revokedAt(unknown)).toBeNull();
  });

  it("matches nothing for a session without a device id, not even other sessions without one", async () => {
    const first = await open({ deviceId: null });
    const second = await open({ deviceId: null });

    expect(await revokeOtherDeviceSessions(second)).toBe(0);
    expect(await revokedAt(first)).toBeNull();
  });

  it("leaves an expired or already revoked session as it was", async () => {
    const expired = await open({ deviceId: deviceA });
    const revoked = await open({ deviceId: deviceA });
    await pool.query(`UPDATE phis.user_sessions SET expires_at = NOW() - INTERVAL '1 minute' WHERE id = $1`, [expired]);
    await pool.query(`UPDATE phis.user_sessions SET revoked_at = NOW() - INTERVAL '1 day' WHERE id = $1`, [revoked]);
    const before = await revokedAt(revoked);
    const newest = await open({ deviceId: deviceA });

    await revokeOtherDeviceSessions(newest);

    expect(await revokedAt(expired)).toBeNull();
    expect((await revokedAt(revoked))!.getTime()).toBe(before!.getTime());
  });
});
