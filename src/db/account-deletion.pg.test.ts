import { randomUUID } from "node:crypto";

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Pool, PoolClient } from "pg";

import { PhisSupportQueueFlag, PhisSupportTicketEventFlag, PhisSupportTicketStatus } from "@phis/contracts/support";
import { PhisSiteThreadKindFlag, PhisThreadMessageFlag } from "@phis/contracts/threads";
import { PhisSiteAddressFlags } from "@phis/contracts/users";

import {
  closePhiTestPool,
  createPhiTestAsset,
  createPhiTestGroup,
  createPhiTestSite,
  createPhiTestUser,
  dropPhiTestSites,
  enablePhiTestAddonForSite,
  requirePhiTestDatabase,
  type PhiTestSite,
} from "../../test/pg/harness";
import { createPhiDraftCmsInstanceId } from "@/lib/cms/instance-id";
import { PhisMediaSpaceKind } from "@/lib/constants/media-space-kinds";
import { SUPPORT_TICKET_EVENT_CLOSED } from "@/lib/constants/support";
import { deletePhisAccount, PhisAccountDeletionRefused } from "./account-deletion.mts";
import { ensureEntitlementSubject } from "./entitlements.mts";
import { listSupportTicketEvents } from "./support-ticket-events";
import { getThreadDetail } from "./threads";
import { prunePhisSiteAddresses } from "./maintenance.mts";
import { SiteContentPrivateAssetError, saveSiteWidgetContent } from "./site-widget-content";
import { createSupportTicket } from "./support";

/**
 * Removing a person (privacy design 2026-12-14): the private Space goes whole with its objects noted, the
 * thread attachments that used to abort the deletion are unlinked, tickets lose their requester, documents
 * are detached and announced, addresses are kept only where something retained names them, `user.removed`
 * is owed, the account or the membership goes -- all in a fixed number of statements -- and nothing moves
 * while a subscription runs or an invoice is open. Content refuses a private file on save, and
 * `addresses.prune` deletes what nothing names any more.
 */

const LISTENER = "@pgtest/removal-listener";
const DEAF = "@pgtest/removal-deaf";
const SELLER = "@pgtest/removal-seller";
const HOME = ["Ada Lovelace", "12 St James's Square", "London", "GB"];

describe.skipIf(process.env.PHIS_PG_TEST !== "1")("account deletion", () => {
  let pool: Pool;
  let site: PhiTestSite;
  let other: PhiTestSite;
  let typeId: number;
  let sequence = 0;

  const remove = (userId: number, siteId: number | null, on: Pick<Pool, "connect"> = pool) =>
    deletePhisAccount(on as Pool, { userId, siteId, userRemovedListeners: [LISTENER], billingListeners: [SELLER] });

  async function privateSpace(target: PhiTestSite, userId: number) {
    const { rows } = await pool.query<{ id: number }>(
      `INSERT INTO phis.media_spaces (site_id, kind, user_id, default_storage_profile_id) VALUES ($1, 2, $2, $3) RETURNING id`,
      [target.id, userId, target.storageProfileId],
    );
    return rows[0]!.id;
  }

  async function ticket(target: PhiTestSite, requester: number, subject = "Help") {
    const created = await createSupportTicket({
      siteId: target.id, typeId, channel: 0, subject, message: "My device fails.", requesterUserId: requester, createdByUserId: requester,
    });
    const { id, threadId } = created!.ticket as { id: number; threadId: number };
    await pool.query(`UPDATE phis.support_tickets SET requester_email = 'ada@example.invalid' WHERE id = $1`, [id]);
    const { rows } = await pool.query<{ id: number }>(`SELECT id FROM phis.thread_messages WHERE thread_id = $1 ORDER BY id LIMIT 1`, [threadId]);
    return { id, threadId, messageId: rows[0]!.id };
  }

  async function address(target: PhiTestSite, userId: number | null, flags = PhisSiteAddressFlags.Billing, createdAt: string | null = null) {
    const { rows } = await pool.query<{ id: number }>(
      `INSERT INTO phis.site_addresses (site_id, user_id, flags, name, line1, city, country, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, COALESCE($8::timestamptz, NOW())) RETURNING id`,
      [target.id, userId, flags, ...HOME, createdAt],
    );
    return rows[0]!.id;
  }

  async function document(target: PhiTestSite, input: {
    subjectId?: number | null; buyerAddressId?: number | null; retainUntil?: string; kind?: string; paymentState?: string | null;
  }) {
    const id = randomUUID();
    await pool.query(
      `INSERT INTO phis.billing_documents (id, site_id, kind, label, issuer_kind, issuer_name, source_kind, source_addon_id, consumer_addon_id,
         reference, subject_id, issued_at, currency, total_minor, status, payment_state, buyer_address_id, retain_until)
       VALUES ($1, $2, $3, 'Order', 'merchant', 'Seller', 'addon', $4, $4, $5, $6, NOW(), 'CHF', 1000, 'available', $7::jsonb, $8, $9::timestamptz)`,
      [id, target.id, input.kind ?? "confirmation", SELLER, `R-${++sequence}`, input.subjectId ?? null,
        input.paymentState ? JSON.stringify({ state: input.paymentState, paidMinor: "0", at: new Date().toISOString() }) : null,
        input.buyerAddressId ?? null, input.retainUntil ?? "2037-01-01T00:00:00Z"],
    );
    return id;
  }

  async function subjectIdOf(target: PhiTestSite, userId: number) {
    const reference = await ensureEntitlementSubject(pool, target.id, userId);
    const { rows } = await pool.query<{ id: number }>(`SELECT id FROM phis.entitlement_subjects WHERE reference = $1`, [reference]);
    return { reference, id: rows[0]!.id };
  }

  /** A pool whose clients count what they are asked, BEGIN and COMMIT left out. */
  function countingPool() {
    const counted = { statements: 0 };
    const connect = async () => {
      const client = await pool.connect();
      const query = client.query.bind(client) as (...args: unknown[]) => unknown;
      return new Proxy(client, {
        get(target, property, receiver) {
          if (property !== "query") return Reflect.get(target, property, receiver);
          return (...args: unknown[]) => {
            if (typeof args[0] !== "string" || !/^(BEGIN|COMMIT|ROLLBACK)$/.test(args[0])) counted.statements += 1;
            return query(...args);
          };
        },
      }) as PoolClient;
    };
    return { counted, pool: { connect } };
  }

  beforeAll(async () => {
    pool = await requirePhiTestDatabase();
    site = await createPhiTestSite("removal");
    other = await createPhiTestSite("removal-other");
    for (const target of [site, other]) {
      await enablePhiTestAddonForSite(target, LISTENER);
      await enablePhiTestAddonForSite(target, DEAF);
      await enablePhiTestAddonForSite(target, SELLER);
    }
    // A Site that takes Support tickets: the kind switched on, an entry queue, a ticket type.
    await pool.query(
      `INSERT INTO phis.site_thread_config (site_id, flags, requester_window_days) VALUES ($1, $2, 14)
       ON CONFLICT (site_id) DO UPDATE SET flags = EXCLUDED.flags`,
      [site.id, PhisSiteThreadKindFlag.Support | PhisSiteThreadKindFlag.Group],
    );
    const groupId = await createPhiTestGroup(site, "pgtest-removal-queue");
    await pool.query(`INSERT INTO phis.support_queues (site_id, group_id, key, name, flags) VALUES ($1, $2, 'entry', 'Entry', $3)`,
      [site.id, groupId, PhisSupportQueueFlag.Entry]);
    const { rows } = await pool.query<{ id: number }>(
      `INSERT INTO phis.support_ticket_types (site_id, key, name, flags, close_policy) VALUES ($1, 'request', 'Request', 0, 0) RETURNING id`,
      [site.id],
    );
    typeId = rows[0]!.id;
    await pool.query(`INSERT INTO phis.payment_profiles (site_id, key, provider_addon_id, draft) VALUES ($1, 'removal', $2, '{}'::jsonb)`, [site.id, SELLER]);
  });

  afterAll(async () => {
    // Payments restrict the Site's removal; the fixture removes its own first.
    await pool.query(`DELETE FROM phis.addon_event_outbox WHERE site_id = ANY($1::smallint[])`, [[site.id, other.id]]);
    await pool.query(`DELETE FROM phis.payment_subscriptions WHERE site_id = $1`, [site.id]);
    await pool.query(`DELETE FROM phis.payment_profiles WHERE site_id = $1`, [site.id]);
    // A content version holds on to its file against the Site's removal.
    await pool.query(`DELETE FROM phis.site_content WHERE site_id = $1`, [site.id]);
    await dropPhiTestSites();
    await closePhiTestPool();
  });

  it("deletes a person with a ticket attachment: the private Space goes whole, its objects are noted, the attachments stay with the ticket", async () => {
    const ada = await createPhiTestUser(site);
    const staff = await createPhiTestUser(site);
    const customer = await createPhiTestUser(site);
    const space = await privateSpace(site, ada);
    const attachment = await createPhiTestAsset(site, `removal/attachment-${ada}`, { spaceId: space });
    const sentAsStaff = await createPhiTestAsset(site, `removal/staff-${ada}`, { spaceId: space });
    const avatar = await createPhiTestAsset(site, `removal/avatar-${ada}`, { spaceId: space });
    await pool.query(`INSERT INTO phis.image_asset_variants (asset_id, variant_key, storage_profile_id, storage_key, content_type, bytes, width, height)
      VALUES ($1, 1, $2, $3, 'image/webp', 10, 64, 64)`, [avatar, site.storageProfileId, `removal/avatar-${ada}-64.webp`]);
    await pool.query(`INSERT INTO phis.user_site_avatars (user_id, site_id, asset_id) VALUES ($1, $2, $3)`, [ada, site.id, avatar]);
    const own = await ticket(site, ada);
    const theirs = await ticket(site, customer, "Not Ada's");
    await pool.query(`INSERT INTO phis.thread_message_assets (message_id, asset_id) VALUES ($1, $2), ($3, $4)`,
      [own.messageId, attachment, theirs.messageId, sentAsStaff]);
    const loose = await createPhiTestAsset(site, `removal/loose-${ada}`, { spaceId: space });
    const kept = await createPhiTestAsset(site, `removal/site-${ada}`);
    const staffSpace = await privateSpace(site, staff);
    await pool.query(`UPDATE phis.media_assets SET bytes = 100 WHERE id = ANY($1::int[])`, [[attachment, sentAsStaff]]);
    const siteUsage = async () => Number((await pool.query(`SELECT used_bytes FROM phis.media_spaces WHERE id = $1`, [site.siteSpaceId])).rows[0].used_bytes);
    const movedBytes = Number((await pool.query(`SELECT SUM(bytes) AS bytes FROM phis.media_assets WHERE id = ANY($1::int[])`, [[attachment, sentAsStaff]])).rows[0].bytes);
    const usedBefore = await siteUsage();

    const result = await remove(ada, site.id);

    expect(result).toMatchObject({ userId: ada, accountDeleted: true, siteIds: [site.id], remainingSiteIds: [], ticketsClosed: 1 });
    expect((await pool.query(`SELECT 1 FROM phis.user_accounts WHERE id = $1`, [ada])).rowCount).toBe(0);
    expect((await pool.query(`SELECT 1 FROM phis.media_spaces WHERE id = $1`, [space])).rowCount).toBe(0);
    // The other private files are gone, the avatar and one nobody attached.
    expect((await pool.query(`SELECT 1 FROM phis.media_assets WHERE id = ANY($1::int[])`, [[avatar, loose]])).rowCount).toBe(0);
    // The ticket's attachments, the requester's and the staff member's, stay: in the Site's Space under
    // "Support attachments", owned by the Site, and still linked to their messages.
    const { rows: stayed } = await pool.query<{ id: number; space_id: number; owner_user_id: number | null; folder: string }>(
      `SELECT a.id, a.space_id, a.owner_user_id, f.name AS folder FROM phis.media_assets a
         JOIN phis.media_folders f ON f.id = a.folder_id AND f.space_id = a.space_id
        WHERE a.id = ANY($1::int[]) ORDER BY a.id`, [[attachment, sentAsStaff]]);
    expect(stayed).toEqual([attachment, sentAsStaff].sort((x, y) => x - y)
      .map((id) => ({ id, space_id: site.siteSpaceId, owner_user_id: null, folder: "Support attachments" })));
    expect((await pool.query(`SELECT 1 FROM phis.media_folders WHERE space_id = $1 AND LOWER(name) = 'support attachments'`, [site.siteSpaceId])).rowCount).toBe(1);
    expect(movedBytes).toBeGreaterThan(0);
    expect(await siteUsage()).toBe(usedBefore + movedBytes);
    // Nothing else moved into the Site's library, and nobody else's Space or file was touched.
    expect((await pool.query(`SELECT 1 FROM phis.media_assets WHERE space_id = $1 AND storage_key LIKE $2`, [site.siteSpaceId, `removal/%-${ada}`])).rowCount).toBe(3);
    expect((await pool.query(`SELECT 1 FROM phis.media_assets WHERE id = $1`, [kept])).rowCount).toBe(1);
    expect((await pool.query(`SELECT 1 FROM phis.media_spaces WHERE id = $1`, [staffSpace])).rowCount).toBe(1);
    // Every object is written down for the store, in the same commit.
    const { rows: notes } = await pool.query<{ storage_key: string }>(
      `SELECT storage_key FROM phis.media_discarded_objects WHERE site_id = $1 AND storage_key LIKE $2 ORDER BY storage_key`,
      [site.id, `removal/%-${ada}%`]);
    expect(notes.map((row) => row.storage_key)).toEqual(expect.arrayContaining([`removal/avatar-${ada}`, `removal/loose-${ada}`]));
    // What a ticket keeps is not written down for the store.
    expect(notes.map((row) => row.storage_key)).not.toEqual(expect.arrayContaining([`removal/attachment-${ada}`]));
    expect(notes.map((row) => row.storage_key)).not.toEqual(expect.arrayContaining([`removal/staff-${ada}`]));
    expect(result!.objects.map((object) => object.storageKey)).toEqual(expect.arrayContaining(notes.map((row) => row.storage_key)));
    // The messages and their links stay: the ticket still lists its attachments.
    expect((await pool.query(`SELECT 1 FROM phis.thread_messages WHERE id = ANY($1::int[])`, [[own.messageId, theirs.messageId]])).rowCount).toBe(2);
    expect((await pool.query(`SELECT 1 FROM phis.thread_message_assets WHERE message_id = ANY($1::int[])`, [[own.messageId, theirs.messageId]])).rowCount).toBe(2);
    const detail = await getThreadDetail(site.id, { kind: "user", userId: customer }, theirs.threadId);
    expect(detail!.messages.flatMap((message) => message.assets.map((asset) => asset.assetId))).toEqual([sentAsStaff]);
    // Their ticket: no requester, no e-mail, closed with the reason; the other person's ticket is as it was.
    const { rows: [closed] } = await pool.query<{ requester_user_id: number | null; requester_email: string | null; status: number; closed_at: Date | null }>(
      `SELECT requester_user_id, requester_email, status, closed_at FROM phis.support_tickets WHERE id = $1`, [own.id]);
    expect(closed).toMatchObject({ requester_user_id: null, requester_email: null, status: PhisSupportTicketStatus.Closed });
    expect(closed!.closed_at).not.toBeNull();
    const { rows: events } = await pool.query<{ payload: { reason: string } }>(
      `SELECT payload FROM phis.support_ticket_events WHERE ticket_id = $1 AND event_type = $2`, [own.id, SUPPORT_TICKET_EVENT_CLOSED]);
    expect(events.map((row) => row.payload.reason)).toEqual(["requester_removed"]);
    expect((await pool.query(`SELECT requester_email FROM phis.support_tickets WHERE id = $1`, [theirs.id])).rows[0].requester_email).toBe("ada@example.invalid");
  });

  it("detaches and announces the documents, keeps only the addresses something retained names, and owes user.removed", async () => {
    const ada = await createPhiTestUser(site);
    const { reference, id: subjectId } = await subjectIdOf(site, ada);
    const invoiced = await address(site, ada, PhisSiteAddressFlags.Billing | PhisSiteAddressFlags.DefaultBilling);
    const shared = await address(site, ada, PhisSiteAddressFlags.Shipping | PhisSiteAddressFlags.DefaultShipping);
    const expired = await address(site, ada);
    const plain = await address(site, ada);
    await pool.query(`INSERT INTO phis.addon_address_shares (site_id, addon_id, address_id, subject) VALUES ($1, $2, $3, $4)`, [site.id, SELLER, shared, reference]);
    const sold = await document(site, { subjectId, buyerAddressId: invoiced });
    await document(site, { buyerAddressId: expired, retainUntil: "2020-01-01T00:00:00Z" });

    const result = await remove(ada, null);

    expect(result).toMatchObject({ accountDeleted: true, documentsDetached: 1, addressesDeleted: 2, addressesKept: 2 });
    const { rows: [detached] } = await pool.query<{ subject_id: number | null; flags: number; version: number }>(
      `SELECT subject_id, flags, version FROM phis.billing_documents WHERE id = $1`, [sold]);
    expect(detached).toMatchObject({ subject_id: null, version: 2 });
    expect(detached!.flags & 4).toBe(4);
    const { rows: announced } = await pool.query<{ addon_id: string; payload: { documentId: string; version: number } }>(
      `SELECT addon_id, payload FROM phis.addon_event_outbox WHERE site_id = $1 AND event = 'billing-document.changed' AND payload->>'documentId' = $2`,
      [site.id, sold]);
    expect(announced).toEqual([{ addon_id: SELLER, payload: { documentId: sold, reference: expect.any(String), version: 2 } }]);
    const { rows: addresses } = await pool.query<{ id: number; user_id: number | null; flags: number }>(
      `SELECT id, user_id, flags FROM phis.site_addresses WHERE id = ANY($1::int[]) ORDER BY id`, [[invoiced, shared, expired, plain]]);
    expect(addresses.map((row) => row.id)).toEqual([invoiced, shared]);
    for (const row of addresses) {
      expect(row.user_id).toBeNull();
      expect(row.flags & PhisSiteAddressFlags.Removed).toBe(PhisSiteAddressFlags.Removed);
      expect(row.flags & (PhisSiteAddressFlags.DefaultBilling | PhisSiteAddressFlags.DefaultShipping)).toBe(0);
    }
    // To the listener only, by subject and scope, once however often it is owed.
    const { rows: told } = await pool.query<{ addon_id: string; subject_kind: string; payload: unknown; dedupe_key: string }>(
      `SELECT addon_id, subject_kind, payload, dedupe_key FROM phis.addon_event_outbox WHERE site_id = $1 AND event = 'user.removed' AND payload->>'subject' = $2`,
      [site.id, reference]);
    expect(told).toEqual([{ addon_id: LISTENER, subject_kind: "user", payload: { subject: reference, scope: "account" }, dedupe_key: `user.removed:${reference}` }]);
    expect(result!.eventSiteIds).toEqual([site.id]);
  });

  it("announces no document to an Add-on the Site has disabled", async () => {
    const ada = await createPhiTestUser(site);
    const { id: subjectId } = await subjectIdOf(site, ada);
    const sold = await document(site, { subjectId });
    const setFlags = (flags: number) => pool.query(`UPDATE phis.site_server_addons SET flags = $3 WHERE site_id = $1 AND addon_id = $2`, [site.id, SELLER, flags]);
    await setFlags(0);
    try {
      expect(await remove(ada, null)).toMatchObject({ documentsDetached: 1 });
    } finally {
      await setFlags(1);
    }
    const { rows } = await pool.query(
      `SELECT 1 FROM phis.addon_event_outbox WHERE site_id = $1 AND event = 'billing-document.changed' AND payload->>'documentId' = $2`,
      [site.id, sold]);
    expect(rows).toEqual([]);
  });

  it("marks the messages and ticket events of a deleted account, and only those: the system's stay the system's", async () => {
    const ada = await createPhiTestUser(site);
    const bob = await createPhiTestUser(site);
    const customer = await createPhiTestUser(site);
    const theirs = await ticket(site, customer, "Marked");
    const insertMessage = async (kind: number, author: number | null) => (await pool.query<{ id: number }>(
      `INSERT INTO phis.thread_messages (thread_id, author_kind, author_user_id, body_text) VALUES ($1, $2, $3, 'Hello') RETURNING id`,
      [theirs.threadId, kind, author])).rows[0]!.id;
    const byAda = await insertMessage(0, ada);
    const byBob = await insertMessage(0, bob);
    const bySystem = await insertMessage(2, null);
    const insertEvent = async (actor: number | null) => (await pool.query<{ id: number }>(
      `INSERT INTO phis.support_ticket_events (ticket_id, event_type, created_by_user_id) VALUES ($1, $2, $3) RETURNING id`,
      [theirs.id, SUPPORT_TICKET_EVENT_CLOSED, actor])).rows[0]!.id;
    const adaEvent = await insertEvent(ada);
    const bobEvent = await insertEvent(bob);
    const systemEvent = await insertEvent(null);

    await remove(ada, null);

    const { rows: messages } = await pool.query<{ id: number; flags: number; author_user_id: number | null }>(
      `SELECT id, flags, author_user_id FROM phis.thread_messages WHERE id = ANY($1::int[])`, [[byAda, byBob, bySystem]]);
    const flagOf = (id: number) => messages.find((row) => row.id === id)!.flags & PhisThreadMessageFlag.AuthorRemoved;
    expect(messages.find((row) => row.id === byAda)!.author_user_id).toBeNull();
    expect(flagOf(byAda)).toBe(PhisThreadMessageFlag.AuthorRemoved);
    expect(flagOf(byBob)).toBe(0);
    expect(flagOf(bySystem)).toBe(0);
    // What a reader is handed: the marker on the person's message, none on the system's.
    const detail = await getThreadDetail(site.id, { kind: "user", userId: customer }, theirs.threadId);
    const read = new Map(detail!.messages.map((message) => [message.id, message]));
    expect(read.get(byAda)).toMatchObject({ author: { kind: "user", user: { userId: 0, displayName: null } } });
    expect(read.get(byAda)!.flags & PhisThreadMessageFlag.AuthorRemoved).toBe(PhisThreadMessageFlag.AuthorRemoved);
    expect(read.get(bySystem)).toMatchObject({ author: { kind: "system" } });
    expect(read.get(bySystem)!.flags & PhisThreadMessageFlag.AuthorRemoved).toBe(0);
    expect(read.get(byBob)!.flags & PhisThreadMessageFlag.AuthorRemoved).toBe(0);

    const events = new Map((await listSupportTicketEvents(site.id, theirs.id))!.map((event) => [event.id, event]));
    expect(events.get(adaEvent)).toMatchObject({ actor: null, flags: PhisSupportTicketEventFlag.ActorRemoved });
    expect(events.get(bobEvent)).toMatchObject({ flags: 0 });
    expect(events.get(bobEvent)!.actor).not.toBeNull();
    expect(events.get(systemEvent)).toMatchObject({ actor: null, flags: 0 });
  });

  it("removes a shared account from one Site only, with the same steps there, in a fixed number of statements", async () => {
    const ada = await createPhiTestUser(site);
    await pool.query(`INSERT INTO phis.user_site_memberships (user_id, site_id) VALUES ($1, $2)`, [ada, other.id]);
    const { reference } = await subjectIdOf(site, ada);
    const { reference: elsewhere } = await subjectIdOf(other, ada);
    const here = await privateSpace(site, ada);
    const there = await privateSpace(other, ada);
    for (let index = 0; index < 5; index += 1) await createPhiTestAsset(site, `removal/many-${ada}-${index}`, { spaceId: here });
    for (let index = 0; index < 3; index += 1) await address(site, ada);
    const kept = await address(other, ada);
    for (const [target, subject] of [[site, reference], [other, elsewhere]] as const) {
      await pool.query(
        `INSERT INTO phis.entitlements (site_id, subject_id, product, source, reference)
         SELECT $1, id, '@pgtest/removal-seller:licence', '@pgtest/removal-seller', 'order-1' FROM phis.entitlement_subjects WHERE reference = $2`,
        [target.id, subject]);
    }

    const counting = countingPool();
    const result = await remove(ada, site.id, counting.pool);

    expect(result).toMatchObject({ accountDeleted: false, siteIds: [site.id], remainingSiteIds: [other.id], addressesDeleted: 3 });
    expect(counting.counted.statements).toBe(13);
    expect((await pool.query(`SELECT site_id FROM phis.user_site_memberships WHERE user_id = $1`, [ada])).rows).toEqual([{ site_id: other.id }]);
    // Their standing on this Site ends -- subject and entitlements -- and the other Site keeps everything.
    expect((await pool.query(`SELECT 1 FROM phis.entitlement_subjects WHERE reference = $1`, [reference])).rowCount).toBe(0);
    expect((await pool.query(`SELECT 1 FROM phis.entitlements WHERE site_id = $1 AND source = '@pgtest/removal-seller'`, [site.id])).rowCount).toBe(0);
    expect((await pool.query(`SELECT 1 FROM phis.entitlement_subjects WHERE reference = $1`, [elsewhere])).rowCount).toBe(1);
    expect((await pool.query(`SELECT 1 FROM phis.entitlements WHERE site_id = $1 AND source = '@pgtest/removal-seller'`, [other.id])).rowCount).toBe(1);
    expect((await pool.query(`SELECT 1 FROM phis.media_spaces WHERE id = $1`, [here])).rowCount).toBe(0);
    expect((await pool.query(`SELECT 1 FROM phis.media_spaces WHERE id = $1`, [there])).rowCount).toBe(1);
    expect((await pool.query(`SELECT 1 FROM phis.site_addresses WHERE id = $1 AND flags = $2`, [kept, PhisSiteAddressFlags.Billing])).rowCount).toBe(1);
    const { rows: told } = await pool.query<{ site_id: number; payload: { subject: string; scope: string } }>(
      `SELECT site_id, payload FROM phis.addon_event_outbox WHERE event = 'user.removed' AND payload->>'subject' = ANY($1::text[])`, [[reference, elsewhere]]);
    expect(told).toEqual([{ site_id: site.id, payload: { subject: reference, scope: "site" } }]);

    // The account's deletion counts the same however many Sites and rows: 16 statements.
    const rest = countingPool();
    expect(await remove(ada, null, rest.pool)).toMatchObject({ accountDeleted: true, siteIds: [other.id] });
    expect(rest.counted.statements).toBe(16);
  });

  it("refuses while a subscription runs or an invoice is open, and changes nothing", async () => {
    const ada = await createPhiTestUser(site);
    const { reference, id: subjectId } = await subjectIdOf(site, ada);
    const space = await privateSpace(site, ada);
    const subscription = randomUUID();
    await pool.query(
      `INSERT INTO phis.payment_subscriptions (id, site_id, consumer_addon_id, profile_key, idempotency_key, request, record)
       VALUES ($1::uuid, $2, $3, 'removal', $1::text, $4::jsonb, $5::jsonb)`,
      [subscription, site.id, SELLER, JSON.stringify({ documentSubject: reference }), JSON.stringify({
        id: subscription, reference: `sub-${subscription}`, status: "active", collection: { mode: "automatic" }, graceDays: 0,
      })],
    );
    await expect(remove(ada, null)).rejects.toMatchObject({ code: "account_has_running_subscriptions" });
    await expect(remove(ada, null)).rejects.toBeInstanceOf(PhisAccountDeletionRefused);
    expect((await pool.query(`SELECT 1 FROM phis.user_accounts WHERE id = $1`, [ada])).rowCount).toBe(1);
    expect((await pool.query(`SELECT 1 FROM phis.media_spaces WHERE id = $1`, [space])).rowCount).toBe(1);

    await pool.query(`UPDATE phis.payment_subscriptions SET record = jsonb_set(record, '{status}', '"canceled"') WHERE id = $1`, [subscription]);
    const invoice = await document(site, { subjectId, kind: "invoice", paymentState: "open" });
    await expect(remove(ada, null)).rejects.toMatchObject({ code: "account_has_open_invoices" });
    await pool.query(`UPDATE phis.billing_documents SET payment_state = jsonb_set(payment_state, '{state}', '"paid"') WHERE id = $1`, [invoice]);
    expect(await remove(ada, null)).toMatchObject({ accountDeleted: true, documentsDetached: 1 });
  });

  it("answers null for a person who is no member of the Site named", async () => {
    const stranger = await createPhiTestUser(other);
    expect(await remove(stranger, site.id)).toBeNull();
    expect((await pool.query(`SELECT 1 FROM phis.user_accounts WHERE id = $1`, [stranger])).rowCount).toBe(1);
  });

  it("deletes with addresses.prune what nothing names any more, and only that", async () => {
    const living = await createPhiTestUser(site);
    const removedFree = await address(site, living, PhisSiteAddressFlags.Billing | PhisSiteAddressFlags.Removed);
    const removedInvoiced = await address(site, living, PhisSiteAddressFlags.Billing | PhisSiteAddressFlags.Removed);
    await document(site, { buyerAddressId: removedInvoiced });
    const removedShared = await address(site, null, PhisSiteAddressFlags.Billing | PhisSiteAddressFlags.Removed);
    await pool.query(`INSERT INTO phis.addon_address_shares (site_id, addon_id, address_id, subject) VALUES ($1, $2, $3, 'sub_pgtestpgtestpgtestpgtest')`,
      [site.id, SELLER, removedShared]);
    const removedPastRetention = await address(site, null, PhisSiteAddressFlags.Billing | PhisSiteAddressFlags.Removed);
    await document(site, { buyerAddressId: removedPastRetention, retainUntil: "2020-01-01T00:00:00Z" });
    const guestOld = await address(site, null, PhisSiteAddressFlags.Billing, "2026-01-01T00:00:00Z");
    const guestNew = await address(site, null);
    const guestOldInvoiced = await address(site, null, PhisSiteAddressFlags.Billing, "2026-01-01T00:00:00Z");
    await document(site, { buyerAddressId: guestOldInvoiced });
    const current = await address(site, living, PhisSiteAddressFlags.Billing, "2026-01-01T00:00:00Z");

    expect((await prunePhisSiteAddresses(pool, { dryRun: true })).cleared).toBe(0);
    await prunePhisSiteAddresses(pool);

    const { rows } = await pool.query<{ id: number }>(`SELECT id FROM phis.site_addresses WHERE id = ANY($1::int[]) ORDER BY id`,
      [[removedFree, removedInvoiced, removedShared, removedPastRetention, guestOld, guestNew, guestOldInvoiced, current]]);
    expect(rows.map((row) => row.id)).toEqual([removedInvoiced, removedShared, guestNew, guestOldInvoiced, current]);
  });

  it("refuses content that would show a file of a private Space, and takes one of the Site's library", async () => {
    const ada = await createPhiTestUser(site);
    const personal = await createPhiTestAsset(site, `removal/content-${ada}`, { spaceId: await privateSpace(site, ada) });
    const library = await createPhiTestAsset(site, `removal/library-${ada}`);
    const write = (assetId: number) => saveSiteWidgetContent({
      siteId: site.id, instanceId: createPhiDraftCmsInstanceId({ domain: "page", draftRevisionId: 7, sequence: ++sequence }),
      storage: "asset", value: assetId, baseVersionId: null, slug: `removal-${assetId}`, referenceAreaId: 1, asset: null,
    });
    await expect(write(personal)).rejects.toBeInstanceOf(SiteContentPrivateAssetError);
    expect((await pool.query(`SELECT 1 FROM phis.site_content_versions WHERE asset_id = $1`, [personal])).rowCount).toBe(0);
    expect((await write(library)).written).toBe(true);
    // The kind is the Space's, never the uploader's: the person's file is theirs alone.
    expect((await pool.query(`SELECT kind FROM phis.media_spaces s JOIN phis.media_assets a ON a.space_id = s.id WHERE a.id = $1`, [personal])).rows[0].kind)
      .toBe(PhisMediaSpaceKind.User);
  });
});
