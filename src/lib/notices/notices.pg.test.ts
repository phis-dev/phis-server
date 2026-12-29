import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { PhiBaseRole } from "@phis/contracts/access";
import { PHI_CMS_AREA_BIT_BY_KEY, PhiCmsAreaRevisionFlags, type PhiCmsAreaKey } from "@phis/contracts/cms";
import type { PhisAddonManifestV1 } from "@phis/contracts/addon";
import { PhisNoticeFlag, PhisNoticeSeverity } from "@phis/contracts/notices";
import { PhisThreadKind, PhisThreadReaderFlag, PhisThreadStatus } from "@phis/contracts/threads";

import {
  closePhiTestPool,
  createPhiTestSite,
  createPhiTestUser,
  dropPhiTestSites,
  requirePhiTestDatabase,
  type PhiTestSite,
} from "../../../test/pg/harness";

/**
 * Notices over a real database: one thread per cause, who is addressed and who may open it, the Admins'
 * fallback, the limits, the mail rule, and that nobody but the sender opens or closes one.
 */

const ADDON = "@pgtest/notices-shop";
const state = vi.hoisted(() => ({ available: new Set<string>() }));

const line = (text: string, parameters?: string[]) => (parameters ? { text, parameters } : { text });
const manifest = {
  addonId: ADDON,
  name: "Notices shop",
  packageName: ADDON,
  sourceLocale: "en",
  levels: 1 | 4 | 8,
  duties: [{ bit: 0, label: "Issue invoices" }],
  requiredCoreCapabilities: ["@phis/server/notices:v1"],
  notices: [
    {
      name: "series-missing", severity: "warning", audience: { duty: 0 },
      subject: line("Invoices cannot be issued (%1)", ["kind"]),
      lines: [line("%1 sales wait for a number series of kind %2.", ["waiting", "kind"]), line("Settings: %1", ["settings"])],
      resolved: [line("Fixed. %1 invoices were issued late.", ["issued"])],
      parameters: [{ name: "kind", type: "text" }, { name: "waiting", type: "text" }, { name: "settings", type: "path" }, { name: "issued", type: "text" }],
    },
    {
      name: "editors-only", severity: "error", audience: { level: "editor" },
      subject: line("Editors look"), lines: [line("Something.")], resolved: [line("Gone.")], parameters: [],
    },
    {
      name: "admins-only", severity: "info", audience: "admins",
      subject: line("For the Admins"), lines: [line("Only them.")], resolved: [line("Done.")], parameters: [],
    },
    {
      name: "third", severity: "info", audience: { level: "member" },
      subject: line("Third"), lines: [line("Third.")], resolved: [line("Done.")], parameters: [],
    },
  ],
} as unknown as PhisAddonManifestV1;

vi.mock("@/lib/addons/capability-snapshot", async (original) => ({
  ...(await original<typeof import("@/lib/addons/capability-snapshot")>()),
  readAvailablePhisProviderIds: async () => state.available,
}));
vi.mock("@/lib/addons/installed", async (original) => ({
  ...(await original<typeof import("@/lib/addons/installed")>()),
  getPhisAddonInstalledManifest: () => ({ [ADDON]: { flags: 1, manifest } }),
}));

import {
  addThreadMessage,
  createThread,
  getThreadDetail,
  listThreadsForUser,
  setThreadLocked,
  setThreadStatus,
} from "@/db/threads";
import { buildPhisAddonNoticesCapability } from "@/lib/addons/notices-capability";
import { PHI_CORE_ACCOUNTING_LADDER } from "@/lib/authorization";

import { composePhisStaffNoticeMail } from "./occasion";
import { raisePhiCoreNotice, remindOpenPhisNotices, resolvePhiCoreNotice } from "./raise";

async function claimRole(site: PhiTestSite, userId: number, flags: number) {
  const pool = await requirePhiTestDatabase();
  await pool.query(
    `INSERT INTO phis.user_site_role_claims (site_id, user_id, provider_id, role_flags)
     VALUES ($1, $2, '@phis/server/core', $3)
     ON CONFLICT (site_id, user_id, provider_id) DO UPDATE SET role_flags = EXCLUDED.role_flags`,
    [site.id, userId, flags],
  );
}

async function grant(site: PhiTestSite, userId: number, ladder: string, level: number, duties = 0) {
  const pool = await requirePhiTestDatabase();
  await pool.query(
    `INSERT INTO phis.site_ladder_grants (site_id, user_id, ladder_key, level, duties) VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (site_id, user_id, ladder_key) DO UPDATE SET level = EXCLUDED.level, duties = EXCLUDED.duties`,
    [site.id, userId, ladder, level, duties],
  );
}

/** Publishes a Module selection running the threads Module in each of these Areas. */
async function runThreadsIn(site: PhiTestSite, areas: readonly PhiCmsAreaKey[]) {
  const pool = await requirePhiTestDatabase();
  for (const area of areas) {
    const { rows: [scope] } = await pool.query<{ id: number }>(
      `INSERT INTO phis.site_area_scopes (site_id, area_id) VALUES ($1, $2) RETURNING id`, [site.id, PHI_CMS_AREA_BIT_BY_KEY[area]],
    );
    const tree = { area, preset: { config: { modules: { seed: [], mediaSpaces: {}, threadKinds: ["direct"], runtimeModules: ["@phis/ui/modules/threads"] } } } };
    const { rows: [revision] } = await pool.query<{ id: number }>(
      `INSERT INTO phis.site_area_revisions (area_scope_id, flags, tree_json) VALUES ($1, $2, $3::jsonb) RETURNING id`,
      [scope!.id, PhiCmsAreaRevisionFlags.Modules, JSON.stringify(tree)],
    );
    await pool.query(`UPDATE phis.site_area_scopes SET published_modules_revision_id = $2 WHERE id = $1`, [scope!.id, revision!.id]);
  }
}

async function person(site: PhiTestSite, roles: number) {
  const userId = await createPhiTestUser(site);
  if (roles !== 0) await claimRole(site, userId, roles);
  return userId;
}

async function inbox(site: PhiTestSite, userId: number) {
  return (await listThreadsForUser(site.id, userId, { kind: PhisThreadKind.Notice })).rows.map((row) => row.id);
}

async function threadOf(site: PhiTestSite, topic: string, key = "") {
  const pool = await requirePhiTestDatabase();
  const { rows } = await pool.query<{ thread_id: number }>(
    `SELECT thread_id FROM phis.thread_notices WHERE site_id = $1 AND provider_id = $2 AND topic = $3 AND topic_key = $4`,
    [site.id, topic === "tax-rates-proposed" ? "@phis/server/core" : ADDON, topic, key],
  );
  return rows[0]!.thread_id;
}

async function mails(site: PhiTestSite) {
  const pool = await requirePhiTestDatabase();
  const { rows } = await pool.query<{ recipient_user_id: number; params: { threadId: number; messageId: number; area: string } }>(
    `SELECT recipient_user_id, params FROM phis.notification_outbox
     WHERE site_id = $1 AND occasion = 'staff_notice' ORDER BY id`,
    [site.id],
  );
  return rows;
}

const capability = (site: PhiTestSite, unauthenticated = false) =>
  buildPhisAddonNoticesCapability({ manifest, siteId: site.id, unauthenticated });

describe("notices", () => {
  beforeAll(async () => {
    await requirePhiTestDatabase();
  });

  beforeEach(() => {
    state.available = new Set([ADDON]);
  });

  afterAll(async () => {
    await dropPhiTestSites();
    await closePhiTestPool();
  });

  it("keeps one thread per cause: a repeat counts, resolve closes, the next raise reopens", async () => {
    const site = await createPhiTestSite("notices-cause");
    const notices = capability(site);
    const raise = { topic: "series-missing", key: "invoice", params: { kind: "invoice", waiting: "4", settings: "/admin/shop/settings" } };

    const opened = await notices.raise(raise);
    expect(opened).toMatchObject({ topic: "series-missing", key: "invoice", severity: PhisNoticeSeverity.Warning, flags: 0, occurrences: 1, resolvedAt: null });
    const threadId = await threadOf(site, "series-missing", "invoice");
    const admin = await person(site, PhiBaseRole.Admin);
    const reader = { kind: "user", userId: admin } as const;
    let detail = (await getThreadDetail(site.id, reader, threadId))!;
    expect(detail.thread).toMatchObject({ kind: PhisThreadKind.Notice, status: PhisThreadStatus.Open, subject: "Invoices cannot be issued (invoice)" });
    expect(detail.thread.notice).toMatchObject({ providerId: ADDON, topic: "series-missing", key: "invoice", occurrences: 1, flags: 0 });
    expect(detail.participants).toEqual([]);
    expect(detail.messages).toHaveLength(1);
    expect(detail.messages[0]).toMatchObject({
      author: { kind: "system" },
      bodyText: "4 sales wait for a number series of kind invoice.\n\nSettings: /admin/shop/settings",
      sourceLang: "en",
    });
    expect(detail.messages[0]!.bodyMarkdown).toContain("[/admin/shop/settings](</admin/shop/settings>)");

    const repeated = await notices.raise({ ...raise, params: { ...raise.params, waiting: "6" } });
    expect(repeated.occurrences).toBe(2);
    detail = (await getThreadDetail(site.id, reader, threadId))!;
    expect(detail.messages).toHaveLength(1);
    expect(detail.thread.notice?.occurrences).toBe(2);
    // No new message: the opening shows the values of the latest raise, as the subject does.
    expect(detail.messages[0]!.bodyText).toBe("6 sales wait for a number series of kind invoice.\n\nSettings: /admin/shop/settings");
    const stored = await (await requirePhiTestDatabase()).query<{ body_text: string; params: Record<string, string> }>(
      `SELECT body_text, meta #> '{notice,params}' AS params FROM phis.thread_messages WHERE thread_id = $1`, [threadId],
    );
    expect(stored.rows).toEqual([{ body_text: "6 sales wait for a number series of kind invoice.\n\nSettings: /admin/shop/settings", params: { ...raise.params, waiting: "6" } }]);

    const resolved = await notices.resolve({ topic: "series-missing", key: "invoice", params: { issued: "6" } });
    expect(resolved).toMatchObject({ flags: PhisNoticeFlag.Resolved, occurrences: 2 });
    expect(resolved!.resolvedAt).not.toBeNull();
    detail = (await getThreadDetail(site.id, reader, threadId))!;
    expect(detail.thread.status).toBe(PhisThreadStatus.Archived);
    expect(detail.messages.map((message) => message.bodyText)).toEqual([
      "6 sales wait for a number series of kind invoice.\n\nSettings: /admin/shop/settings",
      "Fixed. 6 invoices were issued late.",
    ]);
    expect(await notices.resolve({ topic: "series-missing", key: "invoice", params: { issued: "6" } })).toBeNull();
    expect(await notices.listOpen()).toEqual([]);

    const reopened = await notices.raise(raise);
    expect(reopened).toMatchObject({ flags: 0, occurrences: 1 });
    expect(reopened.resolvedAt).not.toBeNull();
    detail = (await getThreadDetail(site.id, reader, threadId))!;
    expect(detail.thread.status).toBe(PhisThreadStatus.Open);
    expect(detail.messages).toHaveLength(3);
    expect((await notices.listOpen()).map((notice) => notice.key)).toEqual(["invoice"]);
  });

  it("addresses the audience on the Add-on's own ladder, and the Admins only where nobody holds it", async () => {
    const site = await createPhiTestSite("notices-audience");
    const admin = await person(site, PhiBaseRole.Admin);
    const holder = await person(site, PhiBaseRole.Staff);
    const manager = await person(site, PhiBaseRole.Staff);
    const staff = await person(site, PhiBaseRole.Staff);
    const customer = await person(site, 0);
    await capability(site).raise({ topic: "series-missing", params: { kind: "invoice", waiting: "1", settings: "/admin/x" } });
    const threadId = await threadOf(site, "series-missing");

    // Nobody holds the duty: the Admins are addressed, nobody else even reaches it.
    expect(await inbox(site, admin)).toEqual([threadId]);
    for (const userId of [holder, staff, customer]) {
      expect(await inbox(site, userId)).toEqual([]);
      expect(await getThreadDetail(site.id, { kind: "user", userId }, threadId)).toBeNull();
    }

    // The duty holder and a Manager (who holds every duty) are addressed; the Admin no longer, but may open it.
    await grant(site, holder, ADDON, 1, 1);
    await grant(site, manager, ADDON, 15);
    await grant(site, staff, ADDON, 7);
    expect(await inbox(site, holder)).toEqual([threadId]);
    expect(await inbox(site, manager)).toEqual([threadId]);
    expect(await inbox(site, staff)).toEqual([]);
    expect(await inbox(site, admin)).toEqual([]);
    expect(await getThreadDetail(site.id, { kind: "user", userId: admin }, threadId)).not.toBeNull();
    expect(await getThreadDetail(site.id, { kind: "user", userId: staff }, threadId)).toBeNull();
    // Unread for whoever is addressed, until they read it.
    const listed = await listThreadsForUser(site.id, holder, { unreadOnly: true });
    expect(listed.rows.map((row) => row.id)).toEqual([threadId]);

    // A holder who replies writes into it like any conversation.
    const replied = await addThreadMessage({ siteId: site.id, threadId, reader: { kind: "user", userId: holder }, message: "Looking." });
    expect(replied?.messages.at(-1)?.bodyText).toBe("Looking.");

    // The Add-on's ladder stops counting: its grants count for nothing and the Admins are addressed again.
    state.available = new Set();
    expect(await inbox(site, holder)).toEqual([]);
    expect(await getThreadDetail(site.id, { kind: "user", userId: holder }, threadId)).toBeNull();
    expect(await inbox(site, admin)).toEqual([threadId]);
    state.available = new Set([ADDON]);

    // Holders disabled: the Admins again.
    const pool = await requirePhiTestDatabase();
    await pool.query(`UPDATE phis.user_site_memberships SET user_site_flags = user_site_flags | 1 WHERE site_id = $1 AND user_id = ANY($2)`,
      [site.id, [holder, manager]]);
    expect(await inbox(site, admin)).toEqual([threadId]);

    // A level audience: Editor and above, not a Member.
    await capability(site).raise({ topic: "editors-only", params: {} });
    const editors = await threadOf(site, "editors-only");
    const member = await person(site, PhiBaseRole.Staff);
    await grant(site, member, ADDON, 1);
    expect(await inbox(site, staff)).toEqual([editors]);
    expect(await inbox(site, member)).toEqual([]);

    // An audience of Admins only.
    await capability(site).raise({ topic: "admins-only", params: {} });
    const admins = await threadOf(site, "admins-only");
    expect(await inbox(site, admin)).toEqual(expect.arrayContaining([admins]));
    expect(await inbox(site, staff)).not.toContain(admins);
  });

  it("mails a Warning on opening, never a repeat or an Info, a reopening once a day, and a resolve where the opening was mailed", async () => {
    const site = await createPhiTestSite("notices-mail");
    await runThreadsIn(site, ["admin", "accounting", "app"]);
    const admin = await person(site, PhiBaseRole.Admin);
    const holder = await person(site, PhiBaseRole.Staff);
    await grant(site, holder, ADDON, 1, 1);
    const notices = capability(site);
    const raise = { topic: "series-missing", params: { kind: "invoice", waiting: "2", settings: "/admin/x" } };

    await notices.raise(raise);
    expect((await mails(site)).map((row) => row.recipient_user_id)).toEqual([holder]);
    // The mail as the drain renders it: the topic's words, the values, a link to the conversation -- in the
    // App, as the holder enters neither Accounting nor Admin.
    const [opening] = await mails(site);
    expect(opening!.params.area).toBe("app");
    const mail = await composePhisStaffNoticeMail({
      siteId: site.id, siteName: "Shop", params: opening!.params, locale: "en", recipientName: "Ann",
      publicBaseUrl: "https://shop.invalid/",
    });
    expect(mail).toMatchObject({ subject: "Invoices cannot be issued (invoice)" });
    const text = (mail as { text: string }).text;
    expect(text).toContain("Hello Ann,");
    expect(text).toContain("Something at Shop needs a person:");
    expect(text).toContain("2 sales wait for a number series of kind invoice.");
    expect(text).toContain("Settings: https://shop.invalid/admin/x");
    expect(text).toContain(`https://shop.invalid/app/conversations?thread=${opening!.params.threadId}`);
    expect((mail as { html: string }).html).toContain('<a href="https://shop.invalid/admin/x">');
    await notices.raise(raise);
    expect(await mails(site)).toHaveLength(1);
    await notices.resolve({ topic: "series-missing", params: { issued: "2" } });
    expect(await mails(site)).toHaveLength(2);
    // Reopened within a day of the last mail: a thread message, no mail; and so no mail at its resolve.
    await notices.raise(raise);
    expect(await mails(site)).toHaveLength(2);
    await notices.resolve({ topic: "series-missing", params: { issued: "0" } });
    expect(await mails(site)).toHaveLength(2);

    await notices.raise({ topic: "admins-only", params: {} });
    expect(await mails(site)).toHaveLength(2);
    expect(admin).toBeGreaterThan(0);

    // That opening is resolved since: its mail is no longer sent.
    const [first] = await mails(site);
    expect(await composePhisStaffNoticeMail({
      siteId: site.id, siteName: "Shop", params: first!.params, locale: "en", recipientName: "Ann", publicBaseUrl: "https://shop.invalid",
    })).toMatchObject({ drop: expect.any(String) });
  });

  it("mails an open Warning again once a day, and neither an Info nor a resolved one", async () => {
    const pool = await requirePhiTestDatabase();
    const site = await createPhiTestSite("notices-reminder");
    await person(site, PhiBaseRole.Admin);
    const holder = await person(site, PhiBaseRole.Staff);
    await grant(site, holder, ADDON, 1, 1);
    const notices = capability(site);
    await notices.raise({ topic: "series-missing", params: { kind: "invoice", waiting: "2", settings: "/admin/x" } });
    await notices.raise({ topic: "series-missing", key: "gone", params: { kind: "invoice", waiting: "2", settings: "/admin/x" } });
    await notices.resolve({ topic: "series-missing", key: "gone", params: { issued: "2" } });
    await notices.raise({ topic: "admins-only", params: {} });
    const before = (await mails(site)).length;
    const aDayPasses = async () => {
      await pool.query(
        `UPDATE phis.thread_notices SET first_raised_at = first_raised_at - INTERVAL '25 hours', last_mailed_at = last_mailed_at - INTERVAL '25 hours' WHERE site_id = $1`, [site.id]);
      // The daily mail's outbox key names its day.
      await pool.query(`UPDATE phis.notification_outbox SET dedupe_key = dedupe_key || ':earlier' WHERE site_id = $1`, [site.id]);
    };

    await remindOpenPhisNotices();
    expect(await mails(site)).toHaveLength(before);

    await aDayPasses();
    await notices.raise({ topic: "series-missing", params: { kind: "invoice", waiting: "7", settings: "/admin/x" } });
    // Two runs at once, as two instances would: one mail.
    await Promise.all([remindOpenPhisNotices(), remindOpenPhisNotices()]);
    await remindOpenPhisNotices();
    const sent = (await mails(site)).slice(before);
    expect(sent.map((row) => row.recipient_user_id)).toEqual([holder]);
    expect(await composePhisStaffNoticeMail({
      siteId: site.id, siteName: "Shop", params: sent[0]!.params, locale: "en", recipientName: "Ann", publicBaseUrl: "https://shop.invalid",
    })).toMatchObject({
      subject: "Still open: Invoices cannot be issued (invoice)",
      text: expect.stringContaining("This still needs a person at Shop:\n\n7 sales wait"),
    });

    // The next day once more, then its resolve is mailed and nothing follows.
    await aDayPasses();
    await remindOpenPhisNotices();
    expect(await mails(site)).toHaveLength(before + 2);
    await notices.resolve({ topic: "series-missing", params: { issued: "7" } });
    expect(await mails(site)).toHaveLength(before + 3);
    await aDayPasses();
    await remindOpenPhisNotices();
    expect(await mails(site)).toHaveLength(before + 3);
  });

  it("refuses what the topic does not declare, a bad key or value, beyond its limits, and an unverified hook", async () => {
    const site = await createPhiTestSite("notices-refuse");
    const notices = capability(site);
    const params = { kind: "invoice", waiting: "1", settings: "/admin/x" };
    await expect(notices.raise({ topic: "nope", params: {} })).rejects.toThrow(/declares no notice topic/);
    await expect(notices.raise({ topic: "series-missing", params: { ...params, other: "x" } })).rejects.toThrow(/declares no parameter/);
    await expect(notices.raise({ topic: "series-missing", params: { kind: "invoice", settings: "/x" } })).rejects.toThrow(/"waiting" .* is missing/);
    await expect(notices.raise({ topic: "series-missing", params: { ...params, waiting: "x".repeat(501) } })).rejects.toThrow(/longer than 500/);
    await expect(notices.raise({ topic: "series-missing", params: { ...params, settings: "https://elsewhere" } })).rejects.toThrow(/Site-relative path/);
    // A browser reads a backslash as a slash: each of these leaves the Site.
    for (const settings of ["//elsewhere", "/\\elsewhere", "/admin\\..\\x", "\\\\elsewhere"]) {
      await expect(notices.raise({ topic: "series-missing", params: { ...params, settings } })).rejects.toThrow(/Site-relative path/);
    }
    await expect(notices.raise({ topic: "series-missing", key: "Not A Key", params })).rejects.toThrow(/key/);
    await expect(notices.resolve({ topic: "series-missing" })).rejects.toThrow(/"issued" .* is missing/);
    await expect(capability(site, true).raise({ topic: "series-missing", params })).rejects.toThrow(/unverified hook/);

    for (let index = 0; index < 20; index += 1) {
      await notices.raise({ topic: "series-missing", key: `k${index}`, params });
    }
    await expect(notices.raise({ topic: "series-missing", key: "k20", params })).rejects.toThrow(/keeps 20 keys open/);
    // A repeat of an open one is no new notice.
    expect((await notices.raise({ topic: "series-missing", key: "k3", params })).occurrences).toBe(2);
    for (let index = 0; index < 20; index += 1) {
      await notices.raise({ topic: "third", key: `k${index}`, params: {} });
    }
    for (let index = 0; index < 10; index += 1) {
      await notices.raise({ topic: "editors-only", key: `k${index}`, params: {} });
    }
    await expect(notices.raise({ topic: "admins-only", params: {} })).rejects.toThrow(/keeps 50 notices open/);
    await notices.resolve({ topic: "third", key: "k0" });
    expect((await notices.raise({ topic: "admins-only", params: {} })).occurrences).toBe(1);
  });

  it("is opened and closed by its sender alone and out of every Add-on's reach", async () => {
    const site = await createPhiTestSite("notices-sender");
    const admin = await person(site, PhiBaseRole.Admin);
    await capability(site).raise({ topic: "admins-only", params: {} });
    const threadId = await threadOf(site, "admins-only");
    const reader = { kind: "user", userId: admin } as const;
    await expect(setThreadStatus({ siteId: site.id, threadId, reader, status: PhisThreadStatus.Archived })).rejects.toThrow(/its sender/);
    await expect(setThreadLocked({ siteId: site.id, threadId, reader, locked: true })).rejects.toThrow(/its sender/);
    await expect(createThread({
      siteId: site.id, kind: PhisThreadKind.Notice, subject: "x", message: "x", participantUserIds: [admin], createdByUserId: admin,
    })).rejects.toThrow(/notices:v1/);
    expect(await getThreadDetail(site.id, { kind: "provider", providerId: ADDON }, threadId)).toBeNull();
  });

  it("raises Core's own notices to a Core ladder, with the link into Accounting", async () => {
    const site = await createPhiTestSite("notices-core");
    await runThreadsIn(site, ["accounting", "admin"]);
    const accountant = await person(site, PhiBaseRole.Accountant);
    const reader = await person(site, PhiBaseRole.Accountant);
    await grant(site, accountant, PHI_CORE_ACCOUNTING_LADDER, 15);
    await grant(site, reader, PHI_CORE_ACCOUNTING_LADDER, 1);
    const raised = await raisePhiCoreNotice({ siteId: site.id, topic: "tax-rates-proposed", params: { waiting: "3" } });
    expect(raised).toMatchObject({ severity: PhisNoticeSeverity.Warning, occurrences: 1 });
    const threadId = await threadOf(site, "tax-rates-proposed");
    expect(await inbox(site, accountant)).toEqual([threadId]);
    expect(await inbox(site, reader)).toEqual([]);
    const [mail] = await mails(site);
    expect(mail!.recipient_user_id).toBe(accountant);
    const rendered = await composePhisStaffNoticeMail({
      siteId: site.id, siteName: "Shop", params: mail!.params, locale: "en", recipientName: "Ann", publicBaseUrl: "https://shop.invalid",
    });
    expect((rendered as { text: string }).text).toContain(`https://shop.invalid/accounting/conversations?thread=${threadId}`);
    expect((await resolvePhiCoreNotice({ siteId: site.id, topic: "tax-rates-proposed" }))?.flags).toBe(PhisNoticeFlag.Resolved);
  });
  it("escalates an open notice whose severity rose: a message, unread again, a mail at once; a fall changes the field only", async () => {
    const site = await createPhiTestSite("notices-escalate");
    await runThreadsIn(site, ["admin"]);
    const holder = await person(site, PhiBaseRole.Staff);
    await grant(site, holder, ADDON, 1, 1);
    // Built per call, as an upgraded manifest builds a new capability.
    const notices = { raise: (call: Parameters<ReturnType<typeof capability>["raise"]>[0]) => capability(site).raise(call) };
    const raise = { topic: "series-missing", params: { kind: "invoice", waiting: "2", settings: "/admin/x" } };
    const topic = (manifest.notices as { name: string; severity: string }[]).find((entry) => entry.name === "series-missing")!;
    const pool = await requirePhiTestDatabase();
    const markRead = async (threadId: number) => pool.query(
      `INSERT INTO phis.thread_reads (thread_id, user_id, last_read_message_id, read_at)
       SELECT id, $2, last_message_id, NOW() FROM phis.threads WHERE id = $1
       ON CONFLICT (thread_id, user_id) DO UPDATE SET last_read_message_id = EXCLUDED.last_read_message_id`,
      [threadId, holder],
    );
    const unread = async (threadId: number) => {
      const row = (await listThreadsForUser(site.id, holder, { kind: PhisThreadKind.Notice })).rows.find((entry) => entry.id === threadId);
      return (row!.readerFlags & PhisThreadReaderFlag.Unread) !== 0;
    };

    await notices.raise(raise);
    const threadId = await threadOf(site, "series-missing");
    await markRead(threadId);
    expect(await unread(threadId)).toBe(false);
    expect(await mails(site)).toHaveLength(1);
    try {
      topic.severity = "error";
      const escalated = await notices.raise({ ...raise, params: { ...raise.params, waiting: "3" } });
      expect(escalated).toMatchObject({ severity: PhisNoticeSeverity.Error, occurrences: 2 });
      const reader = { kind: "user", userId: holder } as const;
      const detail = (await getThreadDetail(site.id, reader, threadId))!;
      expect(detail.messages.map((message) => message.bodyText)).toEqual([
        "2 sales wait for a number series of kind invoice.\n\nSettings: /admin/x",
        "Escalated to Error.\n\n3 sales wait for a number series of kind invoice.\n\nSettings: /admin/x",
      ]);
      expect(await unread(threadId)).toBe(true);
      // Mailed within a day of the opening's mail: a rise is not held back like a reopening.
      const sent = await mails(site);
      expect(sent).toHaveLength(2);
      const mail = await composePhisStaffNoticeMail({
        siteId: site.id, siteName: "Shop", params: sent[1]!.params, locale: "en", recipientName: "Ann", publicBaseUrl: "https://shop.invalid",
      });
      expect(mail).toMatchObject({ subject: "Escalated: Invoices cannot be issued (invoice)" });
      expect((mail as { text: string }).text).toContain("This became more urgent at Shop:\n\nEscalated to Error.\n\n3 sales wait");

      // A repeat at Error refreshes the escalation's lines and keeps its first line.
      await notices.raise({ ...raise, params: { ...raise.params, waiting: "4" } });
      expect((await getThreadDetail(site.id, reader, threadId))!.messages.at(-1)!.bodyText)
        .toBe("Escalated to Error.\n\n4 sales wait for a number series of kind invoice.\n\nSettings: /admin/x");

      await markRead(threadId);
      topic.severity = "warning";
      expect(await notices.raise(raise)).toMatchObject({ severity: PhisNoticeSeverity.Warning, occurrences: 4 });
      expect((await getThreadDetail(site.id, reader, threadId))!.messages).toHaveLength(2);
      expect(await unread(threadId)).toBe(false);
      expect(await mails(site)).toHaveLength(2);
    } finally {
      topic.severity = "warning";
    }
  });

  it("links each person's mail into the first of Accounting and Admin they enter where conversations run, else the App", async () => {
    const site = await createPhiTestSite("notices-area");
    await runThreadsIn(site, ["admin", "app"]);
    const admin = await person(site, PhiBaseRole.Admin);
    const maintainer = await person(site, PhiBaseRole.Maintainer | PhiBaseRole.Accountant);
    const accountant = await person(site, PhiBaseRole.Accountant);
    for (const userId of [admin, maintainer, accountant]) await grant(site, userId, ADDON, 15);
    // `editors-only` is an Error on the Add-on's Editor level: all three hold it and are mailed.
    await capability(site).raise({ topic: "editors-only", params: {} });
    const areas = new Map((await mails(site)).map((row) => [row.recipient_user_id, row.params.area]));
    // Accounting runs no conversations here: the Admin and the Maintainer land in Admin, the Accountant, without
    // Admin access, in the App.
    expect(Object.fromEntries(areas)).toEqual({ [admin]: "admin", [maintainer]: "admin", [accountant]: "app" });
  });
});
