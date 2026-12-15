import { createHash } from "node:crypto";

import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import {
  claimPhisAddonHookDelivery,
  claimPhisAddonHookDeliveryAttempt,
  PhisAddonHookAttemptState,
  renewPhisAddonHookDeliveryAttempt,
  settlePhisAddonHookDeliveryAttempt,
} from "./addon-hook-deliveries";
import {
  closePhiTestPool,
  createPhiTestSite,
  dropPhiTestSites,
  requirePhiTestDatabase,
  type PhiTestSite,
} from "../../test/pg/harness";

/**
 * The claims of a hook with `deliveryRetry: "onFailure"`, as PostgreSQL decides them: concurrent claimers,
 * leases that run out, bindings, and tokens that no longer hold.
 */

const ADDON = "@pgtest/hook-retry";
const digest = (body: string) => createHash("sha256").update(body).digest();

describe("redelivery claims of verified hooks", () => {
  let siteA: PhiTestSite;
  let siteB: PhiTestSite;
  let sequence = 0;
  let deliveryId = "";

  const claim = (overrides: Partial<Parameters<typeof claimPhisAddonHookDeliveryAttempt>[0]> = {}) =>
    claimPhisAddonHookDeliveryAttempt({
      addonId: ADDON,
      deliveryId,
      siteId: siteA.id,
      hookId: "webhook",
      bodySha256: digest("{}"),
      leaseMs: 60_000,
      ...overrides,
    });
  const settle = (token: string, settlement: "complete" | "release") =>
    settlePhisAddonHookDeliveryAttempt({ addonId: ADDON, deliveryId, token, settlement });
  const row = async () => {
    const pool = await requirePhiTestDatabase();
    const { rows } = await pool.query<{ state: number; token: string | null; attempts: number; completed: boolean }>(
      `SELECT state, token::text AS token, attempts, completed_at IS NOT NULL AS completed
         FROM phis.addon_hook_delivery_attempts WHERE addon_id = $1 AND delivery_id = $2`,
      [ADDON, deliveryId],
    );
    return rows[0];
  };

  beforeAll(async () => {
    const pool = await requirePhiTestDatabase();
    siteA = await createPhiTestSite("hook-retry-a");
    siteB = await createPhiTestSite("hook-retry-b");
    await pool.query(
      `INSERT INTO phis.server_addons
         (addon_id, package_name, package_version, server_abi, manifest_digest, release_build_id)
       VALUES ($1, $1, '0.1.0', '1', repeat('0', 64), 'pgtest')
       ON CONFLICT (addon_id) DO NOTHING`,
      [ADDON],
    );
  });

  beforeEach(() => {
    sequence += 1;
    deliveryId = `delivery-${process.pid}-${sequence}`;
  });

  afterAll(async () => {
    const pool = await requirePhiTestDatabase();
    await pool.query(`DELETE FROM phis.addon_hook_delivery_attempts WHERE addon_id = $1`, [ADDON]);
    await pool.query(`DELETE FROM phis.addon_hook_deliveries WHERE addon_id = $1`, [ADDON]);
    await dropPhiTestSites();
    await pool.query(`DELETE FROM phis.server_addons WHERE addon_id = $1`, [ADDON]);
    await closePhiTestPool();
  });

  it("lets exactly one of concurrent claimers hold the delivery; the others hear it is running", async () => {
    const answers = await Promise.all(Array.from({ length: 6 }, () => claim()));

    expect(answers.filter((answer) => answer.outcome === "claimed")).toHaveLength(1);
    expect(answers.filter((answer) => answer.outcome === "running")).toHaveLength(5);
    expect((await row())?.state).toBe(PhisAddonHookAttemptState.Running);
  });

  it("completes on the current token and acknowledges every later delivery as a duplicate", async () => {
    const first = await claim();
    if (first.outcome !== "claimed") throw new Error("expected a claim");

    await expect(settle(first.token, "complete")).resolves.toBe(true);
    expect(await row()).toMatchObject({ state: PhisAddonHookAttemptState.Completed, token: null, completed: true });
    await expect(claim()).resolves.toEqual({ outcome: "duplicate" });
  });

  it("releases a failed handler, and a redelivery takes the claim with a new token", async () => {
    const first = await claim();
    if (first.outcome !== "claimed") throw new Error("expected a claim");
    await expect(settle(first.token, "release")).resolves.toBe(true);
    expect(await row()).toMatchObject({ state: PhisAddonHookAttemptState.Failed, token: null });

    const second = await claim();
    expect(second.outcome).toBe("claimed");
    if (second.outcome !== "claimed") return;
    expect(second.token).not.toBe(first.token);
    expect((await row())?.attempts).toBe(2);
  });

  it("lets a redelivery take over an attempt whose lease ran out; the late worker's token settles nothing", async () => {
    const pool = await requirePhiTestDatabase();
    const first = await claim();
    if (first.outcome !== "claimed") throw new Error("expected a claim");
    await pool.query(
      `UPDATE phis.addon_hook_delivery_attempts SET lease_until = NOW() - interval '1 second'
        WHERE addon_id = $1 AND delivery_id = $2`,
      [ADDON, deliveryId],
    );

    const second = await claim();
    if (second.outcome !== "claimed") throw new Error("expected a takeover");
    await expect(settle(first.token, "complete")).resolves.toBe(false);
    await expect(settle(first.token, "release")).resolves.toBe(false);
    expect(await row()).toMatchObject({ state: PhisAddonHookAttemptState.Running, token: second.token });

    await expect(settle(second.token, "complete")).resolves.toBe(true);
    await expect(settle(second.token, "release")).resolves.toBe(false);
    expect((await row())?.state).toBe(PhisAddonHookAttemptState.Completed);
  });

  it("renews the lease of the current token only, never shortening it", async () => {
    const pool = await requirePhiTestDatabase();
    const leaseSeconds = async () => (await pool.query<{ seconds: number }>(
      `SELECT EXTRACT(EPOCH FROM (lease_until - NOW()))::float8 AS seconds
         FROM phis.addon_hook_delivery_attempts WHERE addon_id = $1 AND delivery_id = $2`,
      [ADDON, deliveryId],
    )).rows[0]?.seconds ?? 0;
    const renew = (token: string, leaseMs: number) =>
      renewPhisAddonHookDeliveryAttempt({ addonId: ADDON, deliveryId, token, leaseMs });

    const first = await claim({ leaseMs: 5_000 });
    if (first.outcome !== "claimed") throw new Error("expected a claim");
    await expect(renew(first.token, 90_000)).resolves.toBe(true);
    expect(await leaseSeconds()).toBeGreaterThan(80);
    await expect(renew(first.token, 1_000)).resolves.toBe(true);
    expect(await leaseSeconds()).toBeGreaterThan(80);
    await expect(renew("00000000-0000-4000-8000-000000000000", 90_000)).resolves.toBe(false);

    await settle(first.token, "complete");
    await expect(renew(first.token, 90_000)).resolves.toBe(false);
    expect(await row()).toMatchObject({ state: PhisAddonHookAttemptState.Completed, token: null });
  });

  it("answers running with the seconds the lease has left", async () => {
    await claim({ leaseMs: 90_000 });
    const answer = await claim();
    expect(answer.outcome).toBe("running");
    if (answer.outcome === "running") {
      expect(answer.retryAfterSeconds).toBeGreaterThan(80);
      expect(answer.retryAfterSeconds).toBeLessThanOrEqual(90);
    }
  });

  it("refuses the id for another Site, hook or body, also after a failure", async () => {
    const first = await claim();
    if (first.outcome !== "claimed") throw new Error("expected a claim");
    await settle(first.token, "release");

    await expect(claim({ siteId: siteB.id })).resolves.toEqual({ outcome: "mismatch" });
    await expect(claim({ hookId: "other" })).resolves.toEqual({ outcome: "mismatch" });
    await expect(claim({ bodySha256: digest('{"x":1}') })).resolves.toEqual({ outcome: "mismatch" });
    expect(await row()).toMatchObject({ state: PhisAddonHookAttemptState.Failed, attempts: 1 });
  });

  it("does not replay a delivery claimed before the hook opted in, nor one claimed after it dropped the opt-in", async () => {
    await expect(claimPhisAddonHookDelivery(ADDON, deliveryId)).resolves.not.toBeNull();
    await expect(claim()).resolves.toEqual({ outcome: "duplicate" });
    expect(await row()).toBeUndefined();

    deliveryId = `${deliveryId}-later`;
    expect((await claim()).outcome).toBe("claimed");
    await expect(claimPhisAddonHookDelivery(ADDON, deliveryId)).resolves.toBeNull();
  });
});
