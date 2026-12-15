import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { PhiBaseRole } from "@phis/contracts/access";
import { PHIS_TAX_RATES_PROVIDER_KEY, type PhisTaxCalculateInput } from "@phis/contracts/taxes";

import {
  closePhiTestPool, createPhiTestSite, createPhiTestUser, dropPhiTestSites, requirePhiTestDatabase, type PhiTestSite,
} from "../../../../../../test/pg/harness";

const state = vi.hoisted(() => ({ site: null as null | { id: number; key: string; timeZone: string }, userId: 0 }));

vi.mock("@/lib/guards/site-admin-api", () => {
  const pass = async () => ({ context: { site: state.site, session: { userId: state.userId }, siteRole: {}, tokenMode: null }, error: null });
  return { requireSiteBillingApiContext: pass, requireSiteAccountingSettingsApiContext: pass };
});
vi.mock("@/lib/log", () => ({ logRuntimeEvent: () => {}, normalizeLogThrowable: (error: unknown) => error }));

import { PHI_CORE_ACCOUNTING_LADDER, PHI_CORE_ROLE_PROVIDER_ID } from "@/lib/authorization";
import { writePhiLadderGrant } from "@/db/ladder-grants.mts";
import { readPhisTaxProfile, setPhisTaxProfileState, writePhisTaxGrant, writePhisTaxProfile } from "@/db/taxes.mts";
import { PhisTaxEngine } from "@/lib/taxes/engine";
import { raisePhiCoreNotice } from "@/lib/notices/raise";
import { noticePhisTaxRatesProposed, settlePhisTaxRatesNotice } from "@/lib/taxes/notice";
import { addPhisTaxRegistrations, confirmPhisTaxRateChange, proposePhisTaxRateChange, recordPhisTaxRatesFeatures } from "@/lib/taxes/rate-table";
import { GET as rates } from "./profiles/[key]/rates/route";
import { GET as changes, POST as propose } from "./profiles/[key]/changes/route";
import { POST as confirm } from "./changes/[id]/confirm/route";
import { POST as sync } from "./sources/sync/route";
import { GET as transactions } from "./transactions/route";
import { GET as transaction } from "./transactions/[id]/route";
import { GET as recordings } from "./recordings/route";
import { POST as retry } from "./recordings/[paymentId]/retry/route";
import { PUT as schedule } from "../../settings/taxes/sources/schedule/route";

const configured = process.env.PHIS_PG_TEST === "1";
const SHOP = "@pgtest/tax-routes-shop";

const call = (handler: (request: NextRequest, context: { params: Promise<never> }) => Promise<Response>, path: string,
  init: { method?: string; body?: unknown; params?: Record<string, string> } = {}) =>
  handler(new NextRequest(`https://site.test${path}`, { method: init.method ?? "GET", body: init.body === undefined ? undefined : JSON.stringify(init.body) }),
    { params: Promise.resolve(init.params ?? {}) as Promise<never> });

const sale = (): PhisTaxCalculateInput => ({
  profileKey: "rates", reference: `order-${randomUUID()}`, currency: "CHF", basis: "final", taxDate: "2026-06-01",
  customer: { country: "CH", postalCode: null, region: null, addressSource: "billing", taxIds: [], name: null, line1: null, line2: null, city: null },
  businessTaxIds: "charge", lineItems: [{ reference: "print", description: "print", quantity: 1, unitMinor: "10810", taxCategory: "general", providerTaxCodes: null, product: null, payee: null }],
  shipping: null, discounts: [], evidence: { ipCountry: "CH" },
});

describe.skipIf(!configured)("Accounting > Taxes routes on the database", () => {
  let pool: Pool;
  let site: PhiTestSite;
  const people = { admin: 0, accountant: 0, maintainer: 0, disabled: 0, manager: 0, editor: 0 };

  beforeAll(async () => {
    pool = await requirePhiTestDatabase();
    site = await createPhiTestSite("tax-routes");
    await pool.query("UPDATE phis.sites SET time_zone = 'Europe/Zurich' WHERE id = $1", [site.id]);
    state.site = { id: site.id, key: site.key, timeZone: "Europe/Zurich" };
    const roles = {
      admin: PhiBaseRole.Admin, accountant: PhiBaseRole.Accountant, maintainer: PhiBaseRole.Maintainer, disabled: PhiBaseRole.Accountant,
      manager: PhiBaseRole.Accountant, editor: PhiBaseRole.Accountant,
    };
    for (const [name, flags] of Object.entries(roles) as [keyof typeof people, number][]) {
      people[name] = await createPhiTestUser(site);
      await pool.query("INSERT INTO phis.user_site_role_claims (user_id, site_id, provider_id, role_flags) VALUES ($1, $2, $3, $4)",
        [people[name], site.id, PHI_CORE_ROLE_PROVIDER_ID, flags]);
    }
    await pool.query("UPDATE phis.user_site_memberships SET user_site_flags = user_site_flags | 1 WHERE user_id = $1 AND site_id = $2", [people.disabled, site.id]);
    // Who defines the taxes: Manager on Core's accounting ladder; an Editor there and a disabled Manager do not.
    for (const [userId, level] of [[people.manager, 15], [people.editor, 7], [people.disabled, 15]] as const) {
      await writePhiLadderGrant(pool, { siteId: site.id, userId, grant: { ladder: PHI_CORE_ACCOUNTING_LADDER, level, duties: 0 }, grantedByUserId: null });
    }
    state.userId = people.accountant;

    await pool.query(`INSERT INTO phis.server_addons (addon_id, package_name, package_version, server_abi, manifest_digest, release_build_id)
      VALUES ($1, $1, '0.1.0', '^1', repeat('0', 64), 'pgtest') ON CONFLICT (addon_id) DO NOTHING`, [SHOP]);
    const profile = await writePhisTaxProfile(pool, site.id, null, { key: "rates", providerKey: PHIS_TAX_RATES_PROVIDER_KEY, mode: "live", homeCountry: "CH", credentialReferences: {} }, false);
    await recordPhisTaxRatesFeatures(pool, profile);
    await addPhisTaxRegistrations(pool, site.id, "rates", { jurisdictions: ["CH"], kind: "domestic", taxId: "CHE-123.456.788 MWST", activeFrom: "2024-01-01", expiresAt: null });
    const opened = await proposePhisTaxRateChange(pool, site.id, "rates", { kind: "open", validFrom: "2024-01-01",
      row: { country: "CH", region: null, category: "*", taxability: "taxable", rate: "8.1", jurisdiction: "CH", label: "MWST", flags: 0 } }, { kind: "operator" });
    await confirmPhisTaxRateChange(pool, site.id, opened.id, { kind: "operator" });
    await setPhisTaxProfileState(pool, (await readPhisTaxProfile(pool, site.id, "rates"))!, "enabled");
    await writePhisTaxGrant(pool, site.id, "rates", { consumerAddonId: SHOP, operations: ["calculate", "record", "reverse", "read"], merchantActions: {} });
  });

  afterAll(async () => {
    if (site) {
      // Fixture-only teardown; the product keeps its ledger.
      await pool.query("DELETE FROM phis.notification_outbox WHERE site_id = $1", [site.id]);
      await pool.query("DELETE FROM phis.tax_transaction_lines WHERE transaction_id IN (SELECT id FROM phis.tax_transactions WHERE site_id = $1)", [site.id]);
      await pool.query("DELETE FROM phis.tax_operations WHERE site_id = $1", [site.id]);
      await pool.query("DELETE FROM phis.tax_transactions WHERE site_id = $1 AND kind = 'reversal'", [site.id]);
      await pool.query("DELETE FROM phis.tax_transactions WHERE site_id = $1", [site.id]);
      for (const table of ["tax_calculations", "tax_id_checks", "tax_rate_changes", "tax_rates", "tax_registrations", "tax_rate_sources", "tax_rate_sync", "tax_profile_grants", "tax_profiles"]) {
        await pool.query(`DELETE FROM phis.${table} WHERE site_id = $1`, [site.id]);
      }
    }
    await pool.query("DELETE FROM phis.server_addons WHERE addon_id = $1", [SHOP]);
    await dropPhiTestSites(); await closePhiTestPool();
  });

  it("records the acting person as proposer and as decider, the same Accountant for both", async () => {
    const row = (await (await call(rates, "/x?on=2026-06-01", { params: { key: "rates" } })).json()).rows[0];
    const proposed = await call(propose, "/x", { method: "POST", body: { kind: "replace", rateId: row.id, validFrom: "2027-01-01", rate: "8.5" }, params: { key: "rates" } });
    expect(proposed.status).toBe(201);
    const { change } = await proposed.json();
    expect(change).toMatchObject({ kind: "replace", state: "proposed", proposedBy: "user", proposedByUserId: people.accountant, effectiveOn: "2027-01-01" });
    const confirmed = await (await call(confirm, "/x", { method: "POST", body: {}, params: { id: change.id } })).json();
    expect(confirmed.change).toMatchObject({ state: "confirmed", decidedBy: "user", decidedByUserId: people.accountant });
    expect(confirmed.recordedSince).toBe(0);
    expect((await (await call(rates, "/x?on=2027-01-01", { params: { key: "rates" } })).json()).rows).toMatchObject([{ rate: "8.5", validFrom: "2027-01-01" }]);
    expect((await call(confirm, "/x", { method: "POST", body: {}, params: { id: change.id } })).status).toBe(409);
  });

  it("pages the change log by its cursor without repeating or skipping a change", async () => {
    const row = (await (await call(rates, "/x?on=2027-06-01", { params: { key: "rates" } })).json()).rows[0];
    for (const rate of ["9", "9.5", "10"]) {
      await call(propose, "/x", { method: "POST", body: { kind: "replace", rateId: row.id, validFrom: "2028-01-01", rate }, params: { key: "rates" } });
    }
    const seen: string[] = [];
    let cursor: string | null = "";
    while (cursor !== null) {
      const page: { changes: { id: string }[]; cursor: string | null } = await (await call(changes, `/x?limit=2${cursor ? `&cursor=${cursor}` : ""}`, { params: { key: "rates" } })).json();
      seen.push(...page.changes.map(entry => entry.id));
      cursor = page.cursor;
    }
    const all = (await pool.query<{ id: string }>("SELECT id::text FROM phis.tax_rate_changes WHERE site_id = $1 ORDER BY proposed_at DESC, id DESC", [site.id])).rows.map(entry => entry.id);
    expect(seen).toEqual(all);
    expect(all.length).toBe(5);
    // A newer proposal superseded the earlier ones for the row; only the last is pending.
    expect((await (await call(changes, "/x?state=proposed", { params: { key: "rates" } })).json()).changes).toHaveLength(1);
  });

  it("checks now once, then answers 429 within ten minutes; the schedule is set under Settings", async () => {
    const first = await call(sync, "/x", { method: "POST" });
    expect(first.status).toBe(200);
    expect((await first.json()).result).toMatchObject({ sources: [], proposed: 0 });
    const second = await call(sync, "/x", { method: "POST" });
    expect(second.status).toBe(429);
    expect((await second.json()).code).toBe("rate_limited");
    const set = await (await call(schedule, "/x", { method: "PUT", body: { everyDays: 3 } })).json();
    expect(set.schedule).toMatchObject({ everyDays: 3, lastResult: { proposed: 0 } });
    expect(set.schedule.lastRunAt).not.toBeNull();
  });

  it("raises Core's notice of proposed rates to the enabled Managers of Core's accounting ladder, and a decision that leaves nothing waiting resolves it", async () => {
    const waiting = async () => (await pool.query<{ n: number }>(
      "SELECT COUNT(*)::int AS n FROM phis.tax_rate_changes WHERE site_id = $1 AND state = 'proposed'", [site.id])).rows[0]!.n;
    const notice = async () => (await pool.query<{ flags: number; params: Record<string, string> }>(
      "SELECT flags, params FROM phis.thread_notices WHERE site_id = $1 AND provider_id = '@phis/server/core' AND topic = 'tax-rates-proposed'", [site.id])).rows[0];
    const pending = await waiting();
    expect(pending).toBeGreaterThan(0);
    expect(await noticePhisTaxRatesProposed(site.id)).toBe(pending);
    expect(await notice()).toEqual({ flags: 0, params: { waiting: String(pending) } });
    // Addressed: the enabled Manager; the Admin only where nobody is one, the Editor and the disabled Manager never.
    const { rows } = await pool.query<{ recipient_user_id: number; provider_id: string; flags: number }>(
      "SELECT recipient_user_id, provider_id, flags FROM phis.notification_outbox WHERE site_id = $1 AND occasion = 'staff_notice'", [site.id]);
    expect(rows).toEqual([{ recipient_user_id: people.manager, provider_id: "@phis/server/core", flags: 0 }]);
    // A run that proposed nothing new counts a repeat: open, no second mail.
    expect(await noticePhisTaxRatesProposed(site.id)).toBe(pending);
    expect((await notice())!.flags).toBe(0);
    expect((await pool.query("SELECT 1 FROM phis.notification_outbox WHERE site_id = $1 AND occasion = 'staff_notice'", [site.id])).rowCount).toBe(1);
    // Deciding the last waiting proposal resolves it.
    const open = (await pool.query<{ id: string }>("SELECT id::text FROM phis.tax_rate_changes WHERE site_id = $1 AND state = 'proposed'", [site.id])).rows;
    for (const { id } of open) {
      expect((await call(confirm, "/x", { method: "POST", body: {}, params: { id } })).status).toBe(200);
    }
    expect(await waiting()).toBe(0);
    expect((await notice())!.flags).toBe(1);
  });

  it("settles the notice by what waits once it holds the sender's lock, not by what waited when it was asked (M3)", async () => {
    const notice = async () => (await pool.query<{ flags: number }>(
      "SELECT flags FROM phis.thread_notices WHERE site_id = $1 AND provider_id = '@phis/server/core' AND topic = 'tax-rates-proposed'", [site.id])).rows[0];
    const proposed = async () => (await pool.query<{ id: string }>(
      "SELECT id::text FROM phis.tax_rate_changes WHERE site_id = $1 AND state = 'proposed'", [site.id])).rows;
    for (const { id } of await proposed()) {
      expect((await call(confirm, "/x", { method: "POST", body: {}, params: { id } })).status).toBe(200);
    }
    // Nothing waits; a run resolves the notice.
    expect(await noticePhisTaxRatesProposed(site.id)).toBe(0);
    expect((await notice())!.flags).toBe(1);

    // A decision's settle is asked while nothing waits, but a run's proposal commits before it gets the lock:
    // counted under the lock it sees the proposal and leaves the notice to the run.
    await raisePhiCoreNotice({ siteId: site.id, topic: "tax-rates-proposed", params: { waiting: "1" } });
    expect((await notice())!.flags).toBe(0);
    const holder = await pool.connect();
    try {
      await holder.query("BEGIN");
      await holder.query("SELECT pg_advisory_xact_lock(hashtext('phis.thread_notices'), hashtext($1::text || ':' || $2::text))", [site.id, PHI_CORE_ROLE_PROVIDER_ID]);
      const settling = settlePhisTaxRatesNotice({ id: site.id, key: site.key });
      // The settle waits on the lock now.
      for (let tries = 0; ; tries += 1) {
        const { rows } = await pool.query<{ n: number }>(
          `SELECT count(*)::int AS n FROM pg_locks
           WHERE locktype = 'advisory' AND NOT granted AND objsubid = 2
             AND classid = (hashtext('phis.thread_notices')::bigint & 4294967295)::oid
             AND objid = (hashtext($1::text || ':' || $2::text)::bigint & 4294967295)::oid`,
          [site.id, PHI_CORE_ROLE_PROVIDER_ID]);
        if (rows[0]!.n > 0) break;
        if (tries > 200) throw new Error("The settle never waited on the sender's lock.");
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      const row = (await (await call(rates, "/x?on=2029-06-01", { params: { key: "rates" } })).json()).rows[0];
      expect((await call(propose, "/x", { method: "POST", body: { kind: "replace", rateId: row.id, validFrom: "2030-01-01", rate: "11" }, params: { key: "rates" } })).status).toBe(201);
      await holder.query("COMMIT");
      await settling;
    } finally {
      holder.release();
    }
    expect(await proposed()).toHaveLength(1);
    expect((await notice())!.flags).toBe(0);
  });

  it("pages the live ledger by its cursor, and shows a sale with its reversal", async () => {
    const engine = new PhisTaxEngine({ pool, scope: { siteId: site.id, siteKey: site.key, consumerAddonId: SHOP }, signal: new AbortController().signal,
      resolveProvider: async () => { throw new Error("not used"); }, merchantAuthorized: async () => true });
    const recorded = [];
    for (const day of ["02", "03", "04"]) {
      const calculation = await engine.calculate(sale());
      recorded.push(await engine.record({ calculationId: calculation.id, idempotencyKey: `rec-${day}`, postedAt: `2026-06-${day}T08:00:00Z` }));
    }
    const reversal = await engine.reverse({ transactionId: recorded[0]!.id, idempotencyKey: "rev-1", reference: "credit-1", lines: [{ reference: "print", minor: "10810" }] });

    const seen: string[] = [];
    let cursor: string | null = "";
    while (cursor !== null) {
      const page: { transactions: { id: string }[]; cursor: string | null } = await (await call(transactions, `/x?limit=2&from=2026-06-01${cursor ? `&cursor=${cursor}` : ""}`)).json();
      seen.push(...page.transactions.map(entry => entry.id));
      cursor = page.cursor;
    }
    expect(new Set(seen).size).toBe(4);
    expect(seen.slice(1)).toEqual([recorded[2]!.id, recorded[1]!.id, recorded[0]!.id]);
    expect((await (await call(transactions, "/x?mode=test")).json()).transactions).toEqual([]);

    const shown = await (await call(transaction, "/x", { params: { id: recorded[0]!.id } })).json();
    expect(shown.transaction.id).toBe(recorded[0]!.id);
    expect(shown.reversals.map((entry: { id: string }) => entry.id)).toEqual([reversal.id]);
    expect((await call(transaction, "/x", { params: { id: randomUUID() } })).status).toBe(404);
  });

  it("reads the failed recordings past a cursor and answers 404 for a retry of nothing that failed", async () => {
    const cursor = Buffer.from(`${randomUUID()}|`).toString("base64url");
    expect(await (await call(recordings, `/x?cursor=${cursor}`)).json()).toEqual({ recordings: [], cursor: null });
    expect((await call(retry, "/x", { method: "POST", body: {}, params: { paymentId: randomUUID() } })).status).toBe(404);
  });
});
