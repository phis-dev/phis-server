import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { PhiBaseRole } from "@phis/contracts/access";
import { PhisNoticeFlag, PhisNoticeSeverity } from "@phis/contracts/notices";

import {
  closePhiTestPool,
  createPhiTestSite,
  createPhiTestUser,
  dropPhiTestSites,
  requirePhiTestDatabase,
  type PhiTestSite,
} from "../../../test/pg/harness";
import { readPhiAddonEventBacklog } from "@/db/addon-events";
import { readPhiGivenUpMailCounts } from "@/db/notifications";
import { PHIS_NOTICE_REMINDER_DEDUPE_PREFIX } from "@/lib/constants/notifications";

import {
  PHI_ADDON_EVENTS_STALLED_NOTICE,
  PHI_NOTIFICATIONS_UNDELIVERABLE_NOTICE,
  applyPhiCoreNoticeDecisions,
  judgePhiAddonEventsStalled,
  judgePhiNotificationsUndeliverable,
  readOpenPhiCoreNoticeCells,
} from "./core-conditions";

/**
 * Core's condition notices over a real database: what the grouped readers count, and that a judged
 * decision opens, leaves, follows and resolves the notice -- on the test Site only, as the jobs judge
 * every Site of the database.
 */

const ADDON = "@pgtest/conditions";

async function noticeOf(site: PhiTestSite, topic: string) {
  const pool = await requirePhiTestDatabase();
  const { rows } = await pool.query<{ thread_id: number; topic_key: string; severity: number; flags: number; occurrences: number; params: Record<string, string> }>(
    `SELECT thread_id, topic_key, severity, flags, occurrences, params FROM phis.thread_notices
     WHERE site_id = $1 AND provider_id = '@phis/server/core' AND topic = $2`,
    [site.id, topic],
  );
  return rows[0] ?? null;
}

/** The open notices of a topic on this Site only, as the job's map holds them. */
async function openOn(site: PhiTestSite, topic: string) {
  return new Map([...(await readOpenPhiCoreNoticeCells(topic))].filter(([, notice]) => notice.siteId === site.id));
}

describe("Core's condition notices", () => {
  let site: PhiTestSite;
  let admin: number;

  beforeAll(async () => {
    const pool = await requirePhiTestDatabase();
    site = await createPhiTestSite("conditions");
    admin = await createPhiTestUser(site);
    await pool.query(
      `INSERT INTO phis.user_site_role_claims (site_id, user_id, provider_id, role_flags) VALUES ($1, $2, '@phis/server/core', $3)`,
      [site.id, admin, PhiBaseRole.Admin],
    );
    await pool.query(
      `INSERT INTO phis.server_addons (addon_id, package_name, package_version, server_abi, manifest_digest, release_build_id)
       VALUES ($1, $1, '0.1.0', '1', repeat('0', 64), 'pgtest') ON CONFLICT (addon_id) DO NOTHING`,
      [ADDON],
    );
  });

  afterAll(async () => {
    const pool = await requirePhiTestDatabase();
    await pool.query(`DELETE FROM phis.addon_event_outbox WHERE site_id = $1`, [site.id]);
    await pool.query(`DELETE FROM phis.notification_outbox WHERE site_id = $1`, [site.id]);
    await dropPhiTestSites();
    await pool.query(`DELETE FROM phis.server_addons WHERE addon_id = $1`, [ADDON]);
    await closePhiTestPool();
  });

  it("addon-events-stalled: opens for an Add-on whose events wait, writes nothing while the values hold, resolves once delivered", async () => {
    const pool = await requirePhiTestDatabase();
    for (const owner of ["a", "b"]) {
      await pool.query(
        `INSERT INTO phis.addon_event_outbox (site_id, addon_id, event, subject_kind, payload, attempts, created_at, last_error)
         VALUES ($1, $2, 'asset.changed', 'asset', $3::jsonb, 3, NOW() - interval '45 minutes', 'handler failed')`,
        [site.id, ADDON, JSON.stringify({ table: "t", ownerId: owner, slot: "s" })],
      );
    }
    const judge = async () => {
      const backlog = (await readPhiAddonEventBacklog()).filter((entry) => entry.siteId === site.id);
      const open = await openOn(site, PHI_ADDON_EVENTS_STALLED_NOTICE);
      return { open, decisions: judgePhiAddonEventsStalled({ backlog, open: open.values(), enabled: () => true, stallMinutes: () => 30, now: new Date(), invalid: (_entry, error) => { throw error; } }) };
    };

    let { open, decisions } = await judge();
    expect(decisions).toEqual([{ siteId: site.id, key: "pgtest:conditions", raise: { addon: ADDON, waiting: "2", minutes: "30" } }]);
    expect(await applyPhiCoreNoticeDecisions(PHI_ADDON_EVENTS_STALLED_NOTICE, open, decisions)).toEqual({ raised: 1, resolved: 0 });
    expect(await noticeOf(site, PHI_ADDON_EVENTS_STALLED_NOTICE)).toMatchObject({
      topic_key: "pgtest:conditions", severity: PhisNoticeSeverity.Error, flags: 0, occurrences: 1, params: { addon: ADDON, waiting: "2", minutes: "30" },
    });
    // The Admins are the audience: the opening of an Error is mailed to them.
    const mailed = await pool.query(`SELECT recipient_user_id FROM phis.notification_outbox WHERE site_id = $1 AND occasion = 'staff_notice'`, [site.id]);
    expect(mailed.rows.map((row) => row.recipient_user_id)).toEqual([admin]);

    ({ open, decisions } = await judge());
    expect(await applyPhiCoreNoticeDecisions(PHI_ADDON_EVENTS_STALLED_NOTICE, open, decisions)).toEqual({ raised: 0, resolved: 0 });
    expect((await noticeOf(site, PHI_ADDON_EVENTS_STALLED_NOTICE))!.occurrences).toBe(1);

    await pool.query(`UPDATE phis.addon_event_outbox SET delivered_at = NOW() WHERE site_id = $1`, [site.id]);
    ({ open, decisions } = await judge());
    expect(decisions).toEqual([{ siteId: site.id, key: "pgtest:conditions", resolve: { addon: ADDON } }]);
    expect(await applyPhiCoreNoticeDecisions(PHI_ADDON_EVENTS_STALLED_NOTICE, open, decisions)).toEqual({ raised: 0, resolved: 1 });
    expect((await noticeOf(site, PHI_ADDON_EVENTS_STALLED_NOTICE))!.flags).toBe(PhisNoticeFlag.Resolved);
  });

  it("notifications-undeliverable: counts the mails given up within a day, not one in flight or older", async () => {
    const pool = await requirePhiTestDatabase();
    const mail = (attempts: number, nextAttempt: string, dedupeKey: string | null = null) => pool.query(
      `INSERT INTO phis.notification_outbox (site_id, occasion, flags, recipient_address, locale, attempts, next_attempt_at, last_error, dedupe_key)
       VALUES ($1, 'pgtest.undeliverable', 0, 'who@example.invalid', 'en', $2, NOW() + $3::interval, 'refused', $4)`,
      [site.id, attempts, nextAttempt, dedupeKey],
    );
    await mail(8, "-1 hour");
    await mail(8, "-2 hours");
    await mail(8, "-3 hours");
    await mail(8, "+20 minutes");
    await mail(8, "-30 hours");
    await mail(5, "-1 hour");
    // The daily mail of a notice still open: a notice about mails would otherwise keep itself open.
    await mail(8, "-1 hour", `${PHIS_NOTICE_REMINDER_DEDUPE_PREFIX}1:1:1:2026-12-29`);

    const failed = new Map([...(await readPhiGivenUpMailCounts())].filter(([siteId]) => siteId === site.id));
    expect(failed.get(site.id)).toBe(3);
    let open = await openOn(site, PHI_NOTIFICATIONS_UNDELIVERABLE_NOTICE);
    await applyPhiCoreNoticeDecisions(PHI_NOTIFICATIONS_UNDELIVERABLE_NOTICE, open, judgePhiNotificationsUndeliverable({ failed, open: open.values() }));
    expect(await noticeOf(site, PHI_NOTIFICATIONS_UNDELIVERABLE_NOTICE)).toMatchObject({ topic_key: "", flags: 0, params: { failed: "3" } });

    open = await openOn(site, PHI_NOTIFICATIONS_UNDELIVERABLE_NOTICE);
    await applyPhiCoreNoticeDecisions(PHI_NOTIFICATIONS_UNDELIVERABLE_NOTICE, open, judgePhiNotificationsUndeliverable({ failed: new Map(), open: open.values() }));
    expect((await noticeOf(site, PHI_NOTIFICATIONS_UNDELIVERABLE_NOTICE))!.flags).toBe(PhisNoticeFlag.Resolved);
  });
});
