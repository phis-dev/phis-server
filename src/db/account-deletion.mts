import type { Pool } from "pg";

import { PhisBillingDocumentFlag } from "@phis/contracts/billing";
import { PhisSupportTicketEventFlag, PhisSupportTicketStatus } from "@phis/contracts/support";
import { PhisThreadMessageFlag } from "@phis/contracts/threads";
import { PhisSiteAddressFlags } from "@phis/contracts/users";

import { withPoolTransaction } from "../lib/db-transaction.ts";
import { PhisMediaSpaceKind } from "../lib/constants/media-space-kinds.ts";
import { PHI_SITE_SERVER_ADDON_FLAG_REQUESTED_ENABLED } from "../lib/constants/server-addons.ts";
import { SUPPORT_TICKET_EVENT_CLOSED } from "../lib/constants/support.ts";
import { PHIS_SITE_ADDRESS_DEFAULT_FLAGS } from "../lib/constants/users.ts";

/** The folder of a Site's Space that holds the attachments of its conversations after their author is gone. */
const SUPPORT_ATTACHMENTS_FOLDER = "Support attachments";

/**
 * Removing a person: from one Site, or their whole account (design 2026-12-14, privacy deletion).
 *
 * One procedure, two scopes. Removing a person from a Site runs, for that Site, exactly what deleting
 * their account runs for each of their Sites; deleting the account then removes what belongs to no Site.
 * A removal from the only Site an account belongs to is the account's deletion, as the Site's admin
 * governs such an account whole (AUTHORIZATION.md section 3).
 *
 * Nothing is left to a cascade that has side effects. Each step removes or changes its rows explicitly
 * before the last statement deletes the membership or the account, whose cascade then takes only rows
 * nothing else depends on:
 *
 * - Refused, with nothing changed, while a subscription of the person still runs or an invoice of theirs is
 *   still open (`PhisAccountDeletionRefused`): staff ends the one or settles or writes off the other first.
 * - The person's private Spaces (kind 2) go whole, storage included: every object -- Assets, their variants
 *   and cuts, staged uploads -- is written down in `media_discarded_objects` in this transaction, and then the
 *   Spaces. The one thing that moves out first is an attachment linked to a thread message: it stays with its
 *   ticket, in the Site's Space under `Support attachments`, owned by the Site (owner 2026-12-14). Content
 *   refuses to point into a private Space, so nothing else needs to move.
 * - Their Support tickets lose the requester and the requester's e-mail address and are closed where open;
 *   what was written stays until ticket retention.
 * - Their billing documents are detached (`Detached`, subject gone) and announced as changed, set-based.
 * - Their addresses are deleted, except those a billing document within its retention or an Add-on's share
 *   still names: those become `Removed`, without defaults, until the Core job `addresses.prune` finds
 *   nothing naming them any more.
 * - On the account's deletion, the messages they wrote in conversations and the ticket events they caused are
 *   marked (`AuthorRemoved`, `ActorRemoved`) before the deletion clears the author: a cleared author alone
 *   cannot tell "a person whose account is gone" from "nobody" (`system`), and a reader names the one
 *   "Deleted account". Site removals leave the account, and so its name, alone.
 * - `user.removed` is owed, on every Site where the person has a subject, to the listeners named.
 *
 * Every step is one statement over all the Sites concerned, so the count does not grow with the number of
 * Sites, files, tickets, documents or addresses: 13 statements for a Site removal, 16 for an account.
 *
 * Free of `server-only`: `phis user delete` runs it too. The caller removes the noted objects from storage
 * after the commit (the server does at once; from the command line the serving instance does as it next
 * deletes something on the Site) and schedules the event delivery.
 */

export type PhisAccountDeletionRefusalCode = "account_has_running_subscriptions" | "account_has_open_invoices";

/** The person still owes or is owed something that a deletion would cut off; nothing was changed. */
export class PhisAccountDeletionRefused extends Error {
  readonly code: PhisAccountDeletionRefusalCode;

  constructor(code: PhisAccountDeletionRefusalCode) {
    super(code === "account_has_running_subscriptions"
      ? "This person still has a running subscription. End it first, then delete the account."
      : "This person still has an open invoice. Settle it or write it off first, then delete the account.");
    this.name = "PhisAccountDeletionRefused";
    this.code = code;
  }
}

export type PhisAccountDeletionObject = { id: string; siteId: number; storageProfileId: number; storageKey: string };

export type PhisAccountDeletionResult = {
  userId: number;
  /** Whether the account itself is gone (`account` scope); false where only the Sites named lost the person. */
  accountDeleted: boolean;
  /** The Sites the person was removed from. */
  siteIds: number[];
  /** The Sites the account still belongs to. */
  remainingSiteIds: number[];
  /** The Sites an Add-on event was written for, to schedule a delivery on after the commit. */
  eventSiteIds: number[];
  /** The storage objects written down, to remove after the commit. */
  objects: PhisAccountDeletionObject[];
  ticketsClosed: number;
  documentsDetached: number;
  addressesDeleted: number;
  addressesKept: number;
};

export async function deletePhisAccount(pool: Pool, input: {
  userId: number;
  /** The Site to remove the person from; null for the whole account. */
  siteId: number | null;
  /** The enabled Add-ons declaring a handler for `user.removed` and requiring `users:v1` or `entitlements:v1`. */
  userRemovedListeners: readonly string[];
  /** The Add-ons declaring a handler for `billing-document.changed`. */
  billingListeners: readonly string[];
}): Promise<PhisAccountDeletionResult | null> {
  const { userId } = input;
  return withPoolTransaction(pool, async (client) => {
    // 1. One deletion of a person at a time, and the memberships held still while it runs.
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [JSON.stringify(["account-delete", userId])]);
    const { rows: memberships } = await client.query<{ site_id: number }>(
      `SELECT site_id FROM phis.user_site_memberships WHERE user_id = $1 ORDER BY site_id FOR UPDATE`,
      [userId],
    );
    const memberOf = memberships.map((row) => row.site_id);
    if (input.siteId !== null && !memberOf.includes(input.siteId)) {
      return null;
    }
    const account = input.siteId === null || (memberOf.length === 1 && memberOf[0] === input.siteId);
    const siteIds = account ? memberOf : [input.siteId!];
    const scope = account ? "account" : "site";

    // 2. What a deletion would cut off is refused, before anything changes.
    const { rows: [blocked] } = await client.query<{ running: boolean; open: boolean }>(
      `SELECT
         EXISTS (
           SELECT 1 FROM phis.payment_subscriptions ps
           JOIN phis.entitlement_subjects s ON s.site_id = ps.site_id AND s.reference = ps.request->>'documentSubject'
           WHERE s.user_id = $1 AND s.site_id = ANY($2::smallint[]) AND ps.record->>'status' <> 'canceled'
         ) AS running,
         EXISTS (
           SELECT 1 FROM phis.billing_documents d
           JOIN phis.entitlement_subjects s ON s.id = d.subject_id
           WHERE s.user_id = $1 AND s.site_id = ANY($2::smallint[])
             AND d.kind = 'invoice' AND d.status <> 'voided' AND d.written_off_at IS NULL
             AND d.payment_state->>'state' IN ('open', 'partially-paid')
         ) AS open`,
      [userId, siteIds],
    );
    if (blocked?.running) throw new PhisAccountDeletionRefused("account_has_running_subscriptions");
    if (blocked?.open) throw new PhisAccountDeletionRefused("account_has_open_invoices");

    /*
     * 3. The private Spaces, storage included -- except what a conversation holds. An attachment linked to a
     * thread message stays with its ticket, whether the person was its requester or staff (owner decision
     * 2026-12-14): it moves into the Site's Space, into the folder `Support attachments` (made where
     * missing), with the Site as its owner (`owner_user_id` NULL). The link and the delivery rules stay, so
     * whoever may read the ticket still reads its files; the ticket retention job deletes them with it.
     * Nothing else moves.
     *
     * Then every object left in the private Spaces is written down, while rows still name it: the Assets,
     * their variants and font cuts, and staged uploads, as the Add-on purge notes an Add-on Space's
     * (`server-addon-migrate.mts`). A moved Asset is no longer in a private Space, so it is not written
     * down; the staged upload that produced it is not either, as a finished upload keeps its staging key as
     * the Asset's key (`DISTINCT ON` for the same reason). Then the Spaces go, whose cascade takes folders,
     * Assets, variants, cuts, the avatar and the upload sessions.
     */
    await client.query(
      `WITH spaces AS (
         SELECT id, site_id FROM phis.media_spaces
          WHERE kind = ${PhisMediaSpaceKind.User} AND user_id = $1 AND site_id = ANY($2::smallint[])
       ), sites AS (
         SELECT id, site_id FROM phis.media_spaces
          WHERE kind = ${PhisMediaSpaceKind.Site} AND site_id = ANY($2::smallint[])
       ), made AS (
         INSERT INTO phis.media_folders (site_id, space_id, name)
         SELECT site_id, id, '${SUPPORT_ATTACHMENTS_FOLDER}' FROM sites
         WHERE EXISTS (
           SELECT 1 FROM phis.thread_message_assets link
             JOIN phis.media_assets a ON a.id = link.asset_id
             JOIN spaces s ON s.id = a.space_id AND s.site_id = a.site_id
          WHERE a.site_id = sites.site_id
         )
         ON CONFLICT DO NOTHING
         RETURNING id, site_id, space_id
       ), target AS (
         SELECT id, site_id, space_id FROM made
         UNION ALL
         SELECT f.id, f.site_id, f.space_id FROM phis.media_folders f JOIN sites ON sites.id = f.space_id AND sites.site_id = f.site_id
          WHERE f.parent_id IS NULL AND LOWER(f.name) = LOWER('${SUPPORT_ATTACHMENTS_FOLDER}')
       ), moved AS (
       UPDATE phis.media_assets a
          SET space_id = target.space_id, folder_id = target.id, owner_user_id = NULL, updated_at = NOW()
         FROM spaces s, target
        WHERE a.space_id = s.id AND a.site_id = s.site_id AND target.site_id = a.site_id
          AND EXISTS (SELECT 1 FROM phis.thread_message_assets link WHERE link.asset_id = a.id)
       RETURNING a.space_id, a.bytes
       )
       -- The Site Space carries the moved bytes now; discarding the files later gives them back.
       UPDATE phis.media_spaces space
          SET used_bytes = space.used_bytes + taken.bytes, updated_at = NOW()
         FROM (SELECT space_id, SUM(COALESCE(bytes, 0)) AS bytes FROM moved GROUP BY space_id) AS taken
        WHERE space.id = taken.space_id`,
      [userId, siteIds],
    );
    const { rows: noted } = await client.query<{ id: string; site_id: number; storage_profile_id: number; storage_key: string }>(
      `WITH spaces AS (
         SELECT id, site_id FROM phis.media_spaces
          WHERE kind = ${PhisMediaSpaceKind.User} AND user_id = $1 AND site_id = ANY($2::smallint[])
       ), objects AS (
         SELECT a.site_id, a.storage_profile_id, a.storage_key
           FROM phis.media_assets a JOIN spaces s ON s.id = a.space_id AND s.site_id = a.site_id
         UNION ALL
         SELECT a.site_id, v.storage_profile_id, v.storage_key
           FROM phis.image_asset_variants v
           JOIN phis.media_assets a ON a.id = v.asset_id
           JOIN spaces s ON s.id = a.space_id AND s.site_id = a.site_id
         UNION ALL
         SELECT a.site_id, f.storage_profile_id, f.storage_key
           FROM phis.font_asset_subsets f
           JOIN phis.media_assets a ON a.id = f.asset_id
           JOIN spaces s ON s.id = a.space_id AND s.site_id = a.site_id
         UNION ALL
         SELECT u.site_id, u.storage_profile_id, u.staging_storage_key AS storage_key
           FROM phis.media_upload_sessions u JOIN spaces s ON s.id = u.space_id AND s.site_id = u.site_id
          WHERE NOT EXISTS (
            SELECT 1 FROM phis.media_assets kept
             WHERE kept.storage_profile_id = u.storage_profile_id AND kept.storage_key = u.staging_storage_key
               AND kept.space_id NOT IN (SELECT id FROM spaces)
          )
       )
       INSERT INTO phis.media_discarded_objects (site_id, storage_profile_id, storage_key)
       SELECT DISTINCT ON (storage_profile_id, storage_key) site_id, storage_profile_id, storage_key FROM objects
       ON CONFLICT (storage_profile_id, storage_key) DO UPDATE SET discarded_at = NOW()
       RETURNING id, site_id, storage_profile_id, storage_key`,
      [userId, siteIds],
    );
    await client.query(
      `DELETE FROM phis.media_spaces WHERE kind = ${PhisMediaSpaceKind.User} AND user_id = $1 AND site_id = ANY($2::smallint[])`,
      [userId, siteIds],
    );

    /*
     * 4. Support: the tickets they asked keep what was written, until ticket retention, but no longer name
     * who asked or where to reach them; an open one is closed as the requester window closes one, with the
     * reason `requester_removed`. A ticket that names neither is how a removed requester's ticket is known.
     */
    const { rows: [support] } = await client.query<{ count: number }>(
      `WITH mine AS (
         SELECT id, status FROM phis.support_tickets
          WHERE requester_user_id = $1 AND site_id = ANY($2::smallint[])
          FOR UPDATE
       ), changed AS (
         UPDATE phis.support_tickets ticket
            SET requester_user_id = NULL, requester_email = NULL, status = ${PhisSupportTicketStatus.Closed},
                closed_at = CASE WHEN mine.status = ${PhisSupportTicketStatus.Closed} THEN ticket.closed_at ELSE NOW() END,
                updated_at = NOW()
           FROM mine
          WHERE ticket.id = mine.id
         RETURNING ticket.id, mine.status AS before
       ), recorded AS (
         INSERT INTO phis.support_ticket_events (ticket_id, event_type, payload, created_by_user_id)
         SELECT id, ${SUPPORT_TICKET_EVENT_CLOSED},
                jsonb_build_object('fromStatus', before, 'toStatus', ${PhisSupportTicketStatus.Closed}, 'reason', 'requester_removed'),
                NULL
           FROM changed
          WHERE before <> ${PhisSupportTicketStatus.Closed}
         RETURNING ticket_id
       )
       SELECT (SELECT COUNT(*) FROM recorded)::int AS count`,
      [userId, siteIds],
    );

    /*
     * 5. Billing: the documents are kept for their retention, detached -- nobody's own, reached by staff
     * through the sale's reference -- and `billing-document.changed` is owed to their source and seller
     * where they listen, as every change of a document owes it (`enqueuePhisBillingDocumentChanged`).
     */
    const { rows: [billing] } = await client.query<{ detached: number; sites: number[] }>(
      `WITH detached AS (
         UPDATE phis.billing_documents d
            SET subject_id = NULL, flags = d.flags | ${PhisBillingDocumentFlag.Detached}, version = d.version + 1, updated_at = NOW()
           FROM phis.entitlement_subjects s
          WHERE d.subject_id = s.id AND s.user_id = $1 AND s.site_id = ANY($2::smallint[])
         RETURNING d.id, d.site_id, d.reference, d.version, d.source_addon_id, d.consumer_addon_id
       ), announced AS (
         INSERT INTO phis.addon_event_outbox (site_id, addon_id, event, subject_kind, payload)
         SELECT d.site_id, installed.addon_id, 'billing-document.changed', 'billing-document',
                jsonb_build_object('documentId', d.id::text, 'reference', d.reference, 'version', d.version)
           FROM detached d
           JOIN phis.site_server_addons installed
             ON installed.site_id = d.site_id
            AND installed.addon_id IN (d.source_addon_id, d.consumer_addon_id)
            AND installed.addon_id = ANY($3::text[])
            AND installed.configuration_status = 'ready'
          ORDER BY d.site_id, d.id, installed.addon_id
         RETURNING site_id
       )
       SELECT (SELECT COUNT(*) FROM detached)::int AS detached,
              ARRAY(SELECT DISTINCT site_id FROM announced)::int[] AS sites`,
      [userId, siteIds, [...input.billingListeners]],
    );

    // 6. Addresses: deleted, unless a retained document or a share still names one; that one is `Removed`.
    const named = `(EXISTS (SELECT 1 FROM phis.billing_documents d WHERE d.buyer_address_id = a.id AND d.retain_until > NOW())
      OR EXISTS (SELECT 1 FROM phis.addon_address_shares share WHERE share.address_id = a.id))`;
    const { rowCount: addressesDeleted } = await client.query(
      `DELETE FROM phis.site_addresses a WHERE a.user_id = $1 AND a.site_id = ANY($2::smallint[]) AND NOT ${named}`,
      [userId, siteIds],
    );
    const { rowCount: addressesKept } = await client.query(
      `UPDATE phis.site_addresses
          SET flags = (flags | ${PhisSiteAddressFlags.Removed}) & ~${PHIS_SITE_ADDRESS_DEFAULT_FLAGS}
        WHERE user_id = $1 AND site_id = ANY($2::smallint[])`,
      [userId, siteIds],
    );

    /*
     * 7. `user.removed`, where the person has a subject: an Add-on knows a person by nothing else, so none
     * is issued for the occasion. Once per subject and listener (`dedupe_key`), however often this runs.
     */
    const { rows: told } = await client.query<{ site_id: number }>(
      `INSERT INTO phis.addon_event_outbox (site_id, addon_id, event, subject_kind, payload, dedupe_key)
       SELECT s.site_id, installed.addon_id, 'user.removed', 'user',
              jsonb_build_object('subject', s.reference, 'scope', $3::text), 'user.removed:' || s.reference
         FROM phis.entitlement_subjects s
         JOIN phis.site_server_addons installed
           ON installed.site_id = s.site_id
          AND installed.addon_id = ANY($4::text[])
          AND (installed.flags & ${PHI_SITE_SERVER_ADDON_FLAG_REQUESTED_ENABLED}) <> 0
          AND installed.configuration_status = 'ready'
        WHERE s.user_id = $1 AND s.site_id = ANY($2::smallint[])
        ORDER BY s.site_id, installed.addon_id
       ON CONFLICT (site_id, addon_id, event, dedupe_key) WHERE dedupe_key IS NOT NULL DO NOTHING
       RETURNING site_id`,
      [userId, siteIds, scope, [...input.userRemovedListeners]],
    );

    if (account) {
      /*
       * 8. What the person wrote is marked while the author still names them: the delete below clears the
       * author (`ON DELETE SET NULL`), after which the marker is all that tells their words from a
       * system's. Across all Sites, since the account goes from all of them.
       */
      await client.query(
        `UPDATE phis.thread_messages SET flags = flags | ${PhisThreadMessageFlag.AuthorRemoved}
          WHERE author_user_id = $1 AND author_kind = 0`,
        [userId],
      );
      await client.query(
        `UPDATE phis.support_ticket_events SET flags = flags | ${PhisSupportTicketEventFlag.ActorRemoved}
          WHERE created_by_user_id = $1`,
        [userId],
      );
      // 9. What the person left outside any membership: registrations and invitations under their addresses.
      await client.query(
        `DELETE FROM phis.registration_intents
          WHERE user_id = $1 OR email IN (SELECT email_normalized FROM phis.user_emails WHERE user_id = $1)`,
        [userId],
      );
      await client.query(
        `DELETE FROM phis.site_team_invitations
          WHERE accepted_user_id = $1 OR email_normalized IN (SELECT email_normalized FROM phis.user_emails WHERE user_id = $1)`,
        [userId],
      );
      // 10. The account; its cascade takes sign-in data, the profile, memberships, sessions and subjects.
      await client.query(`DELETE FROM phis.user_accounts WHERE id = $1`, [userId]);
    } else {
      /*
       * 8. The person's standing on this Site ends, and the account's other Sites keep theirs: their subject
       * here goes, and its cascade takes their entitlements (a running subscription was refused above, and
       * `user.removed` with `scope: "site"` is owed for the subject, so an Add-on ends what it issued for
       * it). A subject belongs to the account, not to the membership, so the membership's cascade does
       * not reach it; the account's deletion does, which is what this does for one Site.
       * Documents already let go of it (detached above); no `entitlement.changed`, as the account's
       * deletion emits none either.
       */
      await client.query(`DELETE FROM phis.entitlement_subjects WHERE user_id = $1 AND site_id = $2`, [userId, input.siteId]);
      // 9. The membership; its cascade takes roles, groups, factors, sessions and notifications on the Site.
      await client.query(`DELETE FROM phis.user_site_memberships WHERE user_id = $1 AND site_id = $2`, [userId, input.siteId]);
    }

    return {
      userId,
      accountDeleted: account,
      siteIds,
      remainingSiteIds: account ? [] : memberOf.filter((siteId) => siteId !== input.siteId),
      eventSiteIds: [...new Set([...told.map((row) => row.site_id), ...(billing?.sites ?? [])])].sort((a, b) => a - b),
      objects: noted.map((row) => ({ id: String(row.id), siteId: row.site_id, storageProfileId: row.storage_profile_id, storageKey: row.storage_key })),
      ticketsClosed: support?.count ?? 0,
      documentsDetached: billing?.detached ?? 0,
      addressesDeleted: addressesDeleted ?? 0,
      addressesKept: addressesKept ?? 0,
    };
  });
}
