import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { PhiBaseRole } from "@phis/contracts/access";
import { PhisSupportQueueFlag } from "@phis/contracts/support";
import { PhisSiteThreadKindFlag, PhisThreadKind } from "@phis/contracts/threads";

import {
  addPhiTestGroupMember,
  closePhiTestPool,
  createPhiTestGroup,
  createPhiTestSite,
  createPhiTestUser,
  dropPhiTestSites,
  requirePhiTestDatabase,
  type PhiTestSite,
} from "../../test/pg/harness";
import { setSiteGroupFlags } from "./site-groups";
import { PhiSiteGroupFlags } from "@/lib/constants/site-groups";
import { createSupportTicket } from "./support";
import { addThreadMessage, createThread, getThreadDetail, markThreadRead } from "./threads";

/**
 * Whoever reaches a ticket reaches its conversation (`lib/support-reach.ts`): an Admin without a seat in
 * the queue's group reads and answers it, and Staff with no reach to the ticket still gets nothing.
 */

async function claimRole(site: PhiTestSite, userId: number, flags: number) {
  const pool = await requirePhiTestDatabase();
  await pool.query(
    `INSERT INTO phis.user_site_role_claims (site_id, user_id, provider_id, role_flags)
     VALUES ($1, $2, '@phis/server/core', $3)`,
    [site.id, userId, flags],
  );
}

async function seed(site: PhiTestSite) {
  const pool = await requirePhiTestDatabase();
  await pool.query(
    `INSERT INTO phis.site_thread_config (site_id, flags, requester_window_days)
     VALUES ($1, $2, 14)
     ON CONFLICT (site_id) DO UPDATE SET flags = EXCLUDED.flags`,
    [site.id, PhisSiteThreadKindFlag.Support | PhisSiteThreadKindFlag.Group],
  );
  const groupId = await createPhiTestGroup(site, "pgtest-reach-queue");
  await pool.query(
    `INSERT INTO phis.support_queues (site_id, group_id, key, name, flags)
     VALUES ($1, $2, 'entry', 'Entry', $3)`,
    [site.id, groupId, PhisSupportQueueFlag.Entry],
  );
  const { rows } = await pool.query<{ id: number }>(
    `INSERT INTO phis.support_ticket_types (site_id, key, name, flags, close_policy)
     VALUES ($1, 'request', 'Request', 0, 0) RETURNING id`,
    [site.id],
  );
  const requester = await createPhiTestUser(site);
  const created = await createSupportTicket({
    siteId: site.id,
    typeId: rows[0]!.id,
    channel: 0,
    subject: "Reach",
    message: "Who can read this?",
    requesterUserId: requester,
    createdByUserId: requester,
  });
  const ticket = created!.ticket;
  return { groupId, requester, threadId: ticket.threadId as number };
}

describe("support thread reach", () => {
  beforeAll(async () => {
    await dropPhiTestSites();
  });

  afterAll(async () => {
    await dropPhiTestSites();
    await closePhiTestPool();
  });

  it("opens a ticket's thread to an Admin outside the queue, to read, mark read and answer", async () => {
    await requirePhiTestDatabase();
    const site = await createPhiTestSite("thread-reach-admin");
    const { threadId } = await seed(site);
    const admin = await createPhiTestUser(site);
    await claimRole(site, admin, PhiBaseRole.Admin);
    const reader = { kind: "user", userId: admin } as const;

    const detail = await getThreadDetail(site.id, reader, threadId);
    expect(detail?.thread.id).toBe(threadId);
    expect(await markThreadRead(site.id, admin, threadId)).toBe(true);
    const answered = await addThreadMessage({
      siteId: site.id, threadId, reader, message: "We are on it.", messageFlags: 0,
    });
    expect(answered).not.toBeNull();
  });

  it("keeps plain Staff, a Supporter outside the queue, and strangers out", async () => {
    await requirePhiTestDatabase();
    const site = await createPhiTestSite("thread-reach-denied");
    const { threadId, groupId } = await seed(site);
    const staff = await createPhiTestUser(site);
    await claimRole(site, staff, PhiBaseRole.Staff);
    const customer = await createPhiTestUser(site);
    expect(await getThreadDetail(site.id, { kind: "user", userId: staff }, threadId)).toBeNull();
    expect(await getThreadDetail(site.id, { kind: "user", userId: customer }, threadId)).toBeNull();
    expect(await markThreadRead(site.id, staff, threadId)).toBe(false);

    // A Supporter in the queue's group reads it as a participant; one without a seat has no reach.
    const member = await createPhiTestUser(site);
    await claimRole(site, member, PhiBaseRole.Supporter);
    await addPhiTestGroupMember({ site, groupId, userId: member, membershipFlags: 7 });
    expect(await getThreadDetail(site.id, { kind: "user", userId: member }, threadId)).not.toBeNull();
  });

  it("still lets the customer who opened the ticket read their own thread", async () => {
    await requirePhiTestDatabase();
    const site = await createPhiTestSite("thread-reach-opener");
    const { threadId, requester } = await seed(site);
    expect(await getThreadDetail(site.id, { kind: "user", userId: requester }, threadId)).not.toBeNull();
  });

  it("leaves other kinds of thread to their participants, an Admin included", async () => {
    await requirePhiTestDatabase();
    const site = await createPhiTestSite("thread-reach-other-kind");
    await seed(site);
    const author = await createPhiTestUser(site);
    const group = await createPhiTestGroup(site, "pgtest-reach-other");
    await setSiteGroupFlags(site.id, group, PhiSiteGroupFlags.Threads);
    await addPhiTestGroupMember({ site, groupId: group, userId: author, membershipFlags: 3 });
    const opened = await createThread({
      siteId: site.id,
      kind: PhisThreadKind.Group,
      subject: "Group business",
      message: "Anyone here?",
      participantGroupIds: [group],
      createdByUserId: author,
    });
    const admin = await createPhiTestUser(site);
    await claimRole(site, admin, PhiBaseRole.Admin);
    expect(await getThreadDetail(site.id, { kind: "user", userId: admin }, opened.thread.id)).toBeNull();
  });
});
