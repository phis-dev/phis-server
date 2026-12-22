import { describe, expect, it, beforeAll, afterAll } from "vitest";

import { isEffectiveMediaGroupMember } from "@/db/media-spaces";
import {
  PhisSiteThreadKindFlag,
  PhisThreadFlag,
  PhisThreadKind,
  PhisThreadMessageFlag,
  PhisThreadStatus,
} from "@phis/contracts/threads";
import { PhiBaseRole } from "@phis/contracts/access";

import {
  addPhiTestGroupMember,
  closePhiTestPool,
  createPhiTestGroup,
  createPhiTestSite,
  createPhiTestUser,
  dropPhiTestSites,
  requirePhiTestDatabase,
  withPhiTestClient,
  type PhiTestSite,
} from "../../test/pg/harness";
import { setSiteGroupFlags } from "./site-groups";
import {
  addThreadMessage,
  addThreadParticipants,
  createThread,
  createThreadWithDb,
  getThreadDetail,
  listThreadsForUser,
  markThreadRead,
  recordDetectedThreadMessageSourceLang,
  setThreadLocked,
  setThreadStatus,
} from "./threads";
import { buildPhisAddonThreadsCapability } from "@/lib/addons/threads-capability";
import { readPhisSiteAccessHolder } from "@/lib/addons/site-access";
import { ensureEntitlementSubject } from "./entitlements.mts";
import { PhiSiteGroupFlags } from "@/lib/constants/site-groups";

/**
 * Threads as the three readers reach them: a person, an Add-on acting for one, and an Add-on acting for
 * nobody. Every rule here is one PostgreSQL decides and a unit test would have to reimplement -- the
 * group that resolves at read time, the Site flag that decides whether a kind exists at all, and the
 * link that is the whole of an actorless Add-on's reach.
 */

const ADDON_ID = "@probe/threads";

/** The Site accesses of an actor these tests give none; the file's tests hand their own. */
const holdsNothing = async () => () => false;

async function offerAllThreadKinds(site: PhiTestSite) {
  const pool = await requirePhiTestDatabase();
  await pool.query(
    `INSERT INTO phis.site_thread_config (site_id, flags)
     VALUES ($1, $2)
     ON CONFLICT (site_id) DO UPDATE SET flags = EXCLUDED.flags`,
    [
      site.id,
      PhisSiteThreadKindFlag.Direct
      | PhisSiteThreadKindFlag.Group
      | PhisSiteThreadKindFlag.CrossGroup
      | PhisSiteThreadKindFlag.Support,
    ],
  );
}

async function grantCoreRole(site: PhiTestSite, userId: number, roleFlags: number) {
  const pool = await requirePhiTestDatabase();
  await pool.query(
    `INSERT INTO phis.user_site_role_claims (site_id, user_id, provider_id, role_flags)
     VALUES ($1, $2, '@phis/server/core', $3)
     ON CONFLICT (site_id, user_id, provider_id) DO UPDATE SET role_flags = EXCLUDED.role_flags`,
    [site.id, userId, roleFlags],
  );
}

/**
 * Staff who share a group: what a Direct thread takes on both ends. A person is visible to another only
 * through a group they share, and only Staff may be written to, so every fixture that opens one starts
 * from here rather than from two accounts that happen to exist on the same Site.
 */
async function createStaffWhoShareAGroup(site: PhiTestSite, key: string, count: number) {
  const group = await createPhiTestGroup(site, key);
  const users: number[] = [];
  for (let index = 0; index < count; index += 1) {
    const userId = await createPhiTestUser(site);
    await grantCoreRole(site, userId, PhiBaseRole.Staff);
    await addPhiTestGroupMember({ site, groupId: group, userId });
    users.push(userId);
  }
  return { group, users };
}

/** A Support thread the way a ticket opens one: on the ticket's own transaction, requester and all. */
async function openSupportThread(site: PhiTestSite, input: { requester: number; supporter: number }) {
  const { id } = await withPhiTestClient((client) => createThreadWithDb(client, {
    siteId: site.id,
    kind: PhisThreadKind.Support,
    subject: "Something broke",
    message: "It broke.",
    participantUserIds: [input.requester, input.supporter],
    requesterUserId: input.requester,
    createdByUserId: input.requester,
  }));
  return id;
}

async function linkAddonToThread(site: PhiTestSite, threadId: number, userId: number) {
  const pool = await requirePhiTestDatabase();
  await pool.query(
    `INSERT INTO phis.resource_links (
       site_id, thread_id, provider_id, type, external_id, flags, created_by_user_id
     ) VALUES ($1, $2, $3, 20, 'issue-1', 1, $4)`,
    [site.id, threadId, ADDON_ID, userId],
  );
}

describe("threads", () => {
  beforeAll(async () => {
    await dropPhiTestSites();
  });

  afterAll(async () => {
    await dropPhiTestSites();
    await closePhiTestPool();
  });

  it("offers nothing until the Site declares the kind", async () => {
    await requirePhiTestDatabase();
    const site = await createPhiTestSite("threads-kinds");
    const author = await createPhiTestUser(site);
    const recipient = await createPhiTestUser(site);

    await expect(createThread({
      siteId: site.id,
      kind: PhisThreadKind.Direct,
      message: "Nobody offers this yet.",
      participantUserIds: [recipient],
      createdByUserId: author,
    })).rejects.toThrow(/does not offer threads of this kind/u);
  });

  it("resolves a group participant when the thread is read, not when it is named", async () => {
    await requirePhiTestDatabase();
    const site = await createPhiTestSite("threads-group");
    await offerAllThreadKinds(site);
    const author = await createPhiTestUser(site);
    const early = await createPhiTestUser(site);
    const late = await createPhiTestUser(site);
    const stranger = await createPhiTestUser(site);
    const group = await createPhiTestGroup(site, "pgtest-threads-group");
    await setSiteGroupFlags(site.id, group, PhiSiteGroupFlags.Threads);
    // Flag 3 is Member and Author; opening the group's thread is the Author's.
    await addPhiTestGroupMember({ site, groupId: group, userId: author, membershipFlags: 3 });
    await addPhiTestGroupMember({ site, groupId: group, userId: early });

    const opened = await createThread({
      siteId: site.id,
      kind: PhisThreadKind.Group,
      subject: "Group business",
      message: "Anyone here?",
      participantGroupIds: [group],
      createdByUserId: author,
    });

    expect(await getThreadDetail(site.id, { kind: "user", userId: early }, opened.thread.id))
      .not.toBeNull();
    expect(await getThreadDetail(site.id, { kind: "user", userId: late }, opened.thread.id))
      .toBeNull();

    // Joining the group joins the conversation: nothing about the thread changes.
    await addPhiTestGroupMember({ site, groupId: group, userId: late });
    expect(await getThreadDetail(site.id, { kind: "user", userId: late }, opened.thread.id))
      .not.toBeNull();
    expect(await getThreadDetail(site.id, { kind: "user", userId: stranger }, opened.thread.id))
      .toBeNull();

    // A page past the end still answers the listing's totals.
    expect(await listThreadsForUser(site.id, late, { page: 5 })).toMatchObject({ rows: [], total: 1, unread: 1 });

    // A membership whose source is not available on the Site counts nowhere.
    expect(await isEffectiveMediaGroupMember(site.id, group, late)).toBe(true);
    await (await requirePhiTestDatabase()).query(
      `UPDATE phis.site_group_members SET source_provider_id = '@pgtest/gone' WHERE group_id = $1 AND user_id = $2`,
      [group, late],
    );
    expect(await getThreadDetail(site.id, { kind: "user", userId: late }, opened.thread.id)).toBeNull();
    expect((await listThreadsForUser(site.id, late)).total).toBe(0);
    expect(await isEffectiveMediaGroupMember(site.id, group, late)).toBe(false);
  });

  it("keeps the language a writer declared, resolved and unflagged, and never trades it for a guess", async () => {
    await requirePhiTestDatabase();
    const site = await createPhiTestSite("threads-lang");
    await offerAllThreadKinds(site);
    const { users: [opener, colleague] } = await createStaffWhoShareAGroup(site, "pgtest-lang", 2);
    const reader = { kind: "user", userId: colleague } as const;

    const opened = await createThread({
      siteId: site.id,
      kind: PhisThreadKind.Direct,
      subject: "Sprache",
      message: "Hallo.",
      messageSourceLang: "de_de",
      participantUserIds: [colleague],
      createdByUserId: opener,
    });
    await addThreadMessage({
      siteId: site.id,
      threadId: opened.thread.id,
      reader,
      message: "Nihao.",
      messageSourceLang: "zh-CN",
    });
    await addThreadMessage({ siteId: site.id, threadId: opened.thread.id, reader, message: "Undeclared." });

    const messages = (await getThreadDetail(site.id, reader, opened.thread.id))?.messages ?? [];
    expect(messages.map((message) => message.sourceLang)).toEqual(["de-DE", "zh-Hans", null]);
    // Declared, not recognised: none of them carries the flag a translator's guess comes with.
    expect(messages.every((message) => (message.flags & PhisThreadMessageFlag.LangDetected) === 0)).toBe(true);

    // A translation recognising something else afterwards writes over nothing that was declared ...
    const [declared, , undeclared] = messages;
    expect(await recordDetectedThreadMessageSourceLang({
      siteId: site.id, threadId: opened.thread.id, messageId: declared!.id, locale: "en",
    })).toBe(false);
    // ... and fills only the message that said nothing, flagged as the guess it is.
    expect(await recordDetectedThreadMessageSourceLang({
      siteId: site.id, threadId: opened.thread.id, messageId: undeclared!.id, locale: "en",
    })).toBe(true);
    const after = (await getThreadDetail(site.id, reader, opened.thread.id))?.messages ?? [];
    expect(after.map((message) => message.sourceLang)).toEqual(["de-DE", "zh-Hans", "en"]);
    expect((after[2]!.flags & PhisThreadMessageFlag.LangDetected) !== 0).toBe(true);

    // A key the platform does not know is refused, not stored as nothing.
    await expect(addThreadMessage({
      siteId: site.id, threadId: opened.thread.id, reader, message: "?", messageSourceLang: "xx",
    })).rejects.toThrow(/Unknown message language/u);
  });

  it("names a person without a profile name by nothing, never by their address", async () => {
    await requirePhiTestDatabase();
    const site = await createPhiTestSite("threads-names");
    await offerAllThreadKinds(site);
    const { users: [opener, colleague] } = await createStaffWhoShareAGroup(site, "pgtest-names", 2);
    const pool = await requirePhiTestDatabase();
    await pool.query(`DELETE FROM phis.user_profiles WHERE user_id = ANY($1::int[])`, [[opener, colleague]]);

    const opened = await createThread({
      siteId: site.id,
      kind: PhisThreadKind.Direct,
      subject: "Names",
      message: "Hello.",
      participantUserIds: [colleague],
      createdByUserId: opener,
    });
    const detail = await getThreadDetail(site.id, { kind: "user", userId: colleague }, opened.thread.id);

    const participantNames = (detail?.participants ?? []).flatMap((participant) =>
      participant.kind === "user" ? [participant.user.displayName] : []);
    const authorNames = (detail?.messages ?? []).flatMap((message) =>
      message.author.kind === "user" ? [message.author.user.displayName] : []);
    expect(participantNames).toEqual([null, null]);
    expect(authorNames).toEqual([null]);
  });

  it("keeps a Direct thread to Staff who share a group, and lets an Admin reach any Staff", async () => {
    await requirePhiTestDatabase();
    const site = await createPhiTestSite("threads-reach");
    await offerAllThreadKinds(site);
    const { users: [opener, colleague] } = await createStaffWhoShareAGroup(site, "pgtest-reach", 2);
    const elsewhere = await createPhiTestUser(site);
    await grantCoreRole(site, elsewhere, PhiBaseRole.Staff);
    const customer = await createPhiTestUser(site);
    const admin = await createPhiTestUser(site);
    await grantCoreRole(site, admin, PhiBaseRole.Admin);

    const open = (createdByUserId: number, participantUserIds: number[]) => createThread({
      siteId: site.id,
      kind: PhisThreadKind.Direct,
      subject: "Reach",
      message: "Can you look at this?",
      participantUserIds,
      createdByUserId,
    });

    // A customer is not Staff and opens nothing; Staff reach Staff through a shared group only.
    await expect(open(customer, [opener])).rejects.toThrow(/Only Staff may open/u);
    await expect(open(opener, [customer])).rejects.toThrow(/Only Staff can be brought/u);
    await expect(open(opener, [elsewhere])).rejects.toThrow(/share no group/u);
    expect((await open(opener, [colleague])).participants).toHaveLength(2);

    // Admin's reach is every Staff member, and no group is needed for it.
    expect((await open(admin, [elsewhere])).participants).toHaveLength(2);

    // Bringing somebody in afterwards is held to the same answer.
    const between = await open(opener, [colleague]);
    await expect(addThreadParticipants({
      siteId: site.id,
      threadId: between.thread.id,
      reader: { kind: "user", userId: opener },
      participantUserIds: [elsewhere],
    })).rejects.toThrow(/share no group/u);
    await expect(addThreadParticipants({
      siteId: site.id,
      threadId: between.thread.id,
      reader: { kind: "user", userId: opener },
      participantGroupIds: [(await createStaffWhoShareAGroup(site, "pgtest-reach-other", 0)).group],
    })).rejects.toThrow(/between people/u);
  });

  it("opens a group's thread to its Author, where the group holds threads at all", async () => {
    await requirePhiTestDatabase();
    const site = await createPhiTestSite("threads-group-authority");
    await offerAllThreadKinds(site);
    const group = await createPhiTestGroup(site, "pgtest-authority");
    const member = await createPhiTestUser(site);
    const author = await createPhiTestUser(site);
    const admin = await createPhiTestUser(site);
    await addPhiTestGroupMember({ site, groupId: group, userId: member, membershipFlags: 1 });
    await addPhiTestGroupMember({ site, groupId: group, userId: author, membershipFlags: 3 });
    await grantCoreRole(site, admin, PhiBaseRole.Admin);

    const open = (createdByUserId: number) => createThread({
      siteId: site.id,
      kind: PhisThreadKind.Group,
      subject: "Group business",
      message: "Anyone here?",
      participantGroupIds: [group],
      createdByUserId,
    });

    // The flag comes first: five thousand customers grouped for Page access are not a chat room.
    await expect(open(author)).rejects.toThrow(/does not hold threads/u);
    await setSiteGroupFlags(site.id, group, PhiSiteGroupFlags.Threads);
    await expect(open(member)).rejects.toThrow(/Author level/u);
    const opened = await open(author);
    expect(opened.thread.kind).toBe(PhisThreadKind.Group);
    // Admin needs no level in the group, but the group still has to hold threads.
    expect((await open(admin)).thread.kind).toBe(PhisThreadKind.Group);

    // A group's thread is the group's: nobody is added to it, and nobody but the group is named.
    await expect(addThreadParticipants({
      siteId: site.id,
      threadId: opened.thread.id,
      reader: { kind: "user", userId: author },
      participantUserIds: [admin],
    })).rejects.toThrow(/join the group/u);
    await expect(createThread({
      siteId: site.id,
      kind: PhisThreadKind.Group,
      subject: "Plus one",
      message: "And you.",
      participantGroupIds: [group],
      participantUserIds: [admin],
      createdByUserId: author,
    })).rejects.toThrow(/nobody else/u);
  });

  it("lets groups talk to each other only where every one of them may be addressed", async () => {
    await requirePhiTestDatabase();
    const site = await createPhiTestSite("threads-cross");
    await offerAllThreadKinds(site);
    const ours = await createPhiTestGroup(site, "pgtest-ours");
    const theirs = await createPhiTestGroup(site, "pgtest-theirs");
    const author = await createPhiTestUser(site);
    await addPhiTestGroupMember({ site, groupId: ours, userId: author, membershipFlags: 3 });
    await setSiteGroupFlags(site.id, ours, PhiSiteGroupFlags.CrossGroupThreads | PhiSiteGroupFlags.Threads);

    const open = () => createThread({
      siteId: site.id,
      kind: PhisThreadKind.CrossGroup,
      subject: "Between us",
      message: "Shall we?",
      participantGroupIds: [ours, theirs],
      createdByUserId: author,
    });

    await expect(open()).rejects.toThrow(/may not address other groups/u);
    await setSiteGroupFlags(site.id, theirs, PhiSiteGroupFlags.CrossGroupThreads | PhiSiteGroupFlags.Threads);
    expect((await open()).thread.kind).toBe(PhisThreadKind.CrossGroup);
  });

  it("opens a Support thread only with its ticket", async () => {
    await requirePhiTestDatabase();
    const site = await createPhiTestSite("threads-support-door");
    await offerAllThreadKinds(site);
    const customer = await createPhiTestUser(site);
    const queueGroup = await createPhiTestGroup(site, "pgtest-queue");

    // What any signed-in member could do before: name the queue's group and skip the ticket.
    await expect(createThread({
      siteId: site.id,
      kind: PhisThreadKind.Support,
      subject: "Help",
      message: "Straight to the queue.",
      participantGroupIds: [queueGroup],
      createdByUserId: customer,
    })).rejects.toThrow(/opens with its ticket/u);
  });

  it("withholds an internal note from everyone but Staff", async () => {
    await requirePhiTestDatabase();
    const site = await createPhiTestSite("threads-internal");
    await offerAllThreadKinds(site);
    const supporter = await createPhiTestUser(site);
    const customer = await createPhiTestUser(site);
    await grantCoreRole(site, supporter, PhiBaseRole.Supporter);

    const threadId = await openSupportThread(site, { requester: customer, supporter });

    await addThreadMessage({
      siteId: site.id,
      threadId,
      reader: { kind: "user", userId: supporter },
      message: "Looks like the payment provider again.",
      messageFlags: PhisThreadMessageFlag.Internal,
    });

    const asStaff = await getThreadDetail(site.id, { kind: "user", userId: supporter }, threadId);
    const asCustomer = await getThreadDetail(site.id, { kind: "user", userId: customer }, threadId);
    expect(asStaff?.messages).toHaveLength(2);
    expect(asCustomer?.messages).toHaveLength(1);

    // A customer may not write one either, whatever they ask for.
    await addThreadMessage({
      siteId: site.id,
      threadId,
      reader: { kind: "user", userId: customer },
      message: "Any news?",
      messageFlags: PhisThreadMessageFlag.Internal,
    });
    const afterCustomer = await getThreadDetail(
      site.id,
      { kind: "user", userId: customer },
      threadId,
    );
    expect(afterCustomer?.messages).toHaveLength(2);
  });

  it("does not show a customer their thread as changed by a note they cannot read", async () => {
    await requirePhiTestDatabase();
    const site = await createPhiTestSite("threads-internal-unread");
    await offerAllThreadKinds(site);
    const supporter = await createPhiTestUser(site);
    const customer = await createPhiTestUser(site);
    await grantCoreRole(site, supporter, PhiBaseRole.Supporter);
    const threadId = await openSupportThread(site, { requester: customer, supporter });
    expect(await markThreadRead(site.id, customer, threadId)).toBe(true);
    const before = (await listThreadsForUser(site.id, customer)).rows.find((row) => row.id === threadId);

    await addThreadMessage({
      siteId: site.id,
      threadId,
      reader: { kind: "user", userId: supporter },
      message: "Internal only.",
      messageFlags: PhisThreadMessageFlag.Internal,
    });

    const customerUnread = await listThreadsForUser(site.id, customer, { unreadOnly: true });
    expect(customerUnread.rows.map((row) => row.id)).not.toContain(threadId);
    // The unread count says the same, over everything the listing matches.
    expect(customerUnread.unread).toBe(customerUnread.rows.length);
    expect((await listThreadsForUser(site.id, customer)).unread).toBe(customerUnread.rows.length);
    const after = (await listThreadsForUser(site.id, customer)).rows.find((row) => row.id === threadId);
    expect(after?.latestMessageAt).toEqual(before?.latestMessageAt);
    const staffUnread = await listThreadsForUser(site.id, supporter, { unreadOnly: true });
    expect(staffUnread.rows.map((row) => row.id)).not.toContain(threadId);
  });

  it("tracks unread against the newest message", async () => {
    await requirePhiTestDatabase();
    const site = await createPhiTestSite("threads-unread");
    await offerAllThreadKinds(site);
    const { users: [author, reader] } = await createStaffWhoShareAGroup(site, "pgtest-unread", 2);

    const opened = await createThread({
      siteId: site.id,
      kind: PhisThreadKind.Direct,
      message: "First.",
      participantUserIds: [reader],
      createdByUserId: author,
    });

    const unread = await listThreadsForUser(site.id, reader, { unreadOnly: true });
    expect(unread.rows.map((thread) => thread.id)).toContain(opened.thread.id);

    expect(await markThreadRead(site.id, reader, opened.thread.id)).toBe(true);
    const afterRead = await listThreadsForUser(site.id, reader, { unreadOnly: true });
    expect(afterRead.rows.map((thread) => thread.id)).not.toContain(opened.thread.id);

    await addThreadMessage({
      siteId: site.id,
      threadId: opened.thread.id,
      reader: { kind: "user", userId: author },
      message: "Second.",
    });
    const afterReply = await listThreadsForUser(site.id, reader, { unreadOnly: true });
    expect(afterReply.rows.map((thread) => thread.id)).toContain(opened.thread.id);

    // A read mark is a message of this thread: one of another thread's would move it by its id.
    const elsewhere = await createThread({
      siteId: site.id,
      kind: PhisThreadKind.Direct,
      message: "Elsewhere.",
      participantUserIds: [reader],
      createdByUserId: author,
    });
    const foreignMessageId = elsewhere.messages.at(-1)?.id ?? 0;
    await expect(markThreadRead(site.id, reader, opened.thread.id, foreignMessageId))
      .rejects.toThrow(/not part of this thread/u);
  });

  it("leaves a Support thread's status to the queue, not to its requester", async () => {
    await requirePhiTestDatabase();
    const site = await createPhiTestSite("threads-support-status");
    await offerAllThreadKinds(site);
    const requester = await createPhiTestUser(site);
    const supporter = await createPhiTestUser(site);
    await grantCoreRole(site, supporter, PhiBaseRole.Staff);
    const threadId = await openSupportThread(site, { requester, supporter });

    await expect(setThreadStatus({
      siteId: site.id,
      threadId,
      reader: { kind: "user", userId: requester },
      status: PhisThreadStatus.Archived,
    })).rejects.toThrow(/requester of a Support thread/u);
    expect(await setThreadStatus({
      siteId: site.id,
      threadId,
      reader: { kind: "user", userId: supporter },
      status: PhisThreadStatus.Archived,
    })).toBe(true);
  });

  it("archives for everyone and refuses new messages", async () => {
    await requirePhiTestDatabase();
    const site = await createPhiTestSite("threads-archive");
    await offerAllThreadKinds(site);
    const { users: [author, other] } = await createStaffWhoShareAGroup(site, "pgtest-archive", 2);

    const opened = await createThread({
      siteId: site.id,
      kind: PhisThreadKind.Direct,
      message: "Settled.",
      participantUserIds: [other],
      createdByUserId: author,
    });

    expect(await setThreadStatus({
      siteId: site.id,
      threadId: opened.thread.id,
      reader: { kind: "user", userId: author },
      status: PhisThreadStatus.Archived,
    })).toBe(true);

    const asOther = await getThreadDetail(site.id, { kind: "user", userId: other }, opened.thread.id);
    expect(asOther?.thread.status).toBe(PhisThreadStatus.Archived);

    await expect(addThreadMessage({
      siteId: site.id,
      threadId: opened.thread.id,
      reader: { kind: "user", userId: other },
      message: "One more thing.",
    })).rejects.toThrow(/archived/u);
  });

  it("locks against new messages without archiving, and takes them again once unlocked", async () => {
    await requirePhiTestDatabase();
    const site = await createPhiTestSite("threads-lock");
    await offerAllThreadKinds(site);
    const { users: [author, other] } = await createStaffWhoShareAGroup(site, "pgtest-lock", 2);
    const opened = await createThread({
      siteId: site.id,
      kind: PhisThreadKind.Direct,
      message: "Read this.",
      participantUserIds: [other],
      createdByUserId: author,
    });
    const asAuthor = { kind: "user", userId: author } as const;
    const asOther = { kind: "user", userId: other } as const;

    // Who may lock is who may change the status, decided by the same function; that rule has its own case.
    expect(await setThreadLocked({ siteId: site.id, threadId: opened.thread.id, reader: asAuthor, locked: true }))
      .toBe(true);

    const locked = await getThreadDetail(site.id, asOther, opened.thread.id);
    // Still open and still readable: a lock is not an archive.
    expect(locked?.thread.status).toBe(PhisThreadStatus.Open);
    expect((locked?.thread.flags ?? 0) & PhisThreadFlag.Locked).toBe(PhisThreadFlag.Locked);
    expect(locked?.messages).toHaveLength(1);
    // Nobody writes into it, the one who locked it included.
    for (const reader of [asOther, asAuthor]) {
      await expect(addThreadMessage({ siteId: site.id, threadId: opened.thread.id, reader, message: "One more." }))
        .rejects.toThrow(/locked/u);
    }

    await setThreadLocked({ siteId: site.id, threadId: opened.thread.id, reader: asAuthor, locked: false });
    const reopened = await addThreadMessage({
      siteId: site.id,
      threadId: opened.thread.id,
      reader: asOther,
      message: "Now it goes through.",
    });
    expect(reopened?.messages).toHaveLength(2);
    expect((reopened?.thread.flags ?? 0) & PhisThreadFlag.Locked).toBe(0);
  });

  it("leaves closing a group's thread to its opener, Staff and the group's Managers", async () => {
    await requirePhiTestDatabase();
    const site = await createPhiTestSite("threads-archive-authority");
    await offerAllThreadKinds(site);
    const group = await createPhiTestGroup(site, "pgtest-archive-authority");
    await setSiteGroupFlags(site.id, group, PhiSiteGroupFlags.Threads);
    const author = await createPhiTestUser(site);
    const member = await createPhiTestUser(site);
    const manager = await createPhiTestUser(site);
    const staff = await createPhiTestUser(site);
    await addPhiTestGroupMember({ site, groupId: group, userId: author, membershipFlags: 3 });
    await addPhiTestGroupMember({ site, groupId: group, userId: member, membershipFlags: 1 });
    await addPhiTestGroupMember({ site, groupId: group, userId: manager, membershipFlags: 15 });
    // Staff in the group at the lowest level, so that only the Core role can be what admits them.
    await addPhiTestGroupMember({ site, groupId: group, userId: staff, membershipFlags: 1 });
    await grantCoreRole(site, staff, PhiBaseRole.Staff);

    const opened = await createThread({
      siteId: site.id,
      kind: PhisThreadKind.Group,
      subject: "Group business",
      message: "Anyone here?",
      participantGroupIds: [group],
      createdByUserId: author,
    });
    const set = (userId: number, status: Parameters<typeof setThreadStatus>[0]["status"]) => setThreadStatus({
      siteId: site.id,
      threadId: opened.thread.id,
      reader: { kind: "user", userId },
      status,
    });

    // A member reads and writes like everybody else, and still may not end it for all of them.
    await expect(set(member, PhisThreadStatus.Archived)).rejects.toThrow(/Only whoever opened this thread/u);
    expect(await set(manager, PhisThreadStatus.Archived)).toBe(true);
    await expect(set(member, PhisThreadStatus.Open)).rejects.toThrow(/Only whoever opened this thread/u);
    expect(await set(author, PhisThreadStatus.Open)).toBe(true);
    expect(await set(staff, PhisThreadStatus.Archived)).toBe(true);
  });

  it("brings people in without letting them read what came before they could be seen", async () => {
    await requirePhiTestDatabase();
    const site = await createPhiTestSite("threads-participants");
    await offerAllThreadKinds(site);
    const { users: [author, first, second] } = await createStaffWhoShareAGroup(site, "pgtest-widen", 3);

    const opened = await createThread({
      siteId: site.id,
      kind: PhisThreadKind.Direct,
      message: "Just us.",
      participantUserIds: [first],
      createdByUserId: author,
    });
    expect(await getThreadDetail(site.id, { kind: "user", userId: second }, opened.thread.id))
      .toBeNull();

    const widened = await addThreadParticipants({
      siteId: site.id,
      threadId: opened.thread.id,
      reader: { kind: "user", userId: author },
      participantUserIds: [second],
    });
    expect(widened?.participants).toHaveLength(3);
    expect(await getThreadDetail(site.id, { kind: "user", userId: second }, opened.thread.id))
      .not.toBeNull();
  });

  it("bounds an Add-on by its actor", async () => {
    await requirePhiTestDatabase();
    const site = await createPhiTestSite("threads-capability");
    await offerAllThreadKinds(site);
    // An Add-on acting for a person is that person: the two ends of its Direct thread are Staff who
    // share a group, exactly as if the person had opened it.
    const { users: [actor, recipient] } = await createStaffWhoShareAGroup(site, "pgtest-capability", 2);
    const outsider = await createPhiTestUser(site);

    const asActor = buildPhisAddonThreadsCapability({ addonId: ADDON_ID, siteId: site.id, actorUserId: actor, readSiteAccess: holdsNothing });
    const opened = await asActor.create({
      kind: PhisThreadKind.Direct,
      subject: "From an Add-on",
      message: "Hello from a handler.",
      participantUserIds: [recipient],
    });
    expect(opened.thread.subject).toBe("From an Add-on");
    expect((await asActor.list()).map((thread) => thread.id)).toContain(opened.thread.id);

    const asOutsider = buildPhisAddonThreadsCapability({
      addonId: ADDON_ID,
      siteId: site.id,
      actorUserId: outsider,
      readSiteAccess: holdsNothing,
    });
    expect(await asOutsider.get(opened.thread.id)).toBeNull();
    expect(await asOutsider.setStatus({
      threadId: opened.thread.id,
      status: PhisThreadStatus.Archived,
    })).toBe(false);
  });

  it("gives an actorless Add-on what it owns, what it is linked to, and no listing", async () => {
    await requirePhiTestDatabase();
    const site = await createPhiTestSite("threads-actorless");
    await offerAllThreadKinds(site);
    const { users: [person, recipient] } = await createStaffWhoShareAGroup(site, "pgtest-actorless", 2);

    const asJob = buildPhisAddonThreadsCapability({ addonId: ADDON_ID, siteId: site.id, actorUserId: null, readSiteAccess: holdsNothing });

    const owned = await asJob.create({
      kind: PhisThreadKind.Group,
      message: "A job reporting an outside event.",
      participantUserIds: [recipient],
      externalRef: "delivery-1",
      externalAuthor: { name: "octocat", url: "https://example.invalid/octocat" },
    });
    expect(owned.thread.id).toBeGreaterThan(0);
    expect(owned.messages[0]?.author).toMatchObject({ kind: "integration", externalName: "octocat" });

    // The same delivery twice writes one message.
    const again = await asJob.reply({
      threadId: owned.thread.id,
      message: "A job reporting an outside event.",
      externalRef: "delivery-1",
    });
    expect(again?.messages).toHaveLength(1);

    expect((await asJob.findByExternalRef("delivery-1"))?.thread.id).toBe(owned.thread.id);
    await expect(asJob.list()).rejects.toThrow(/no acting user/u);

    // A thread a person opened is out of reach until that person links it.
    const theirs = await createThread({
      siteId: site.id,
      kind: PhisThreadKind.Direct,
      message: "Between us.",
      participantUserIds: [recipient],
      createdByUserId: person,
    });
    expect(await asJob.get(theirs.thread.id)).toBeNull();

    await linkAddonToThread(site, theirs.thread.id, person);
    expect(await asJob.get(theirs.thread.id)).not.toBeNull();
    expect(await asJob.reply({ threadId: theirs.thread.id, message: "Mirrored back." }))
      .not.toBeNull();
  });

  it("withholds a confidential message from an Add-on and keeps it for people", async () => {
    await requirePhiTestDatabase();
    const site = await createPhiTestSite("threads-confidential");
    await offerAllThreadKinds(site);
    const { users: [person, recipient] } = await createStaffWhoShareAGroup(site, "pgtest-confidential", 2);

    const opened = await createThread({
      siteId: site.id,
      kind: PhisThreadKind.Direct,
      message: "The password is hunter2.",
      messageFlags: PhisThreadMessageFlag.Confidential,
      participantUserIds: [recipient],
      createdByUserId: person,
    });

    await linkAddonToThread(site, opened.thread.id, person);
    const asJob = buildPhisAddonThreadsCapability({ addonId: ADDON_ID, siteId: site.id, actorUserId: null, readSiteAccess: holdsNothing });
    const seen = await asJob.get(opened.thread.id);

    expect(seen?.messages[0]?.bodyText).toBeNull();
    expect((seen?.messages[0]?.flags ?? 0) & PhisThreadMessageFlag.Confidential).not.toBe(0);

    const asPerson = await getThreadDetail(site.id, { kind: "user", userId: recipient }, opened.thread.id);
    expect(asPerson?.messages[0]?.bodyText).toBe("The password is hunter2.");
  });

  it("lets an actorless Add-on keep what it imports from the requester, and nothing else", async () => {
    await requirePhiTestDatabase();
    const site = await createPhiTestSite("threads-imported-internal");
    await offerAllThreadKinds(site);
    const supporter = await createPhiTestUser(site);
    const customer = await createPhiTestUser(site);
    await grantCoreRole(site, supporter, PhiBaseRole.Supporter);
    const threadId = await openSupportThread(site, { requester: customer, supporter });
    await linkAddonToThread(site, threadId, supporter);
    const asJob = buildPhisAddonThreadsCapability({ addonId: ADDON_ID, siteId: site.id, actorUserId: null, readSiteAccess: holdsNothing });

    // What it brings in from outside may be an internal note: Staff read it, the requester does not.
    await asJob.reply({
      threadId,
      message: "Root cause is yesterday's migration.",
      messageFlags: PhisThreadMessageFlag.Internal,
      externalRef: "comment-1",
      externalAuthor: { name: "octocat" },
    });
    const asStaff = await getThreadDetail(site.id, { kind: "user", userId: supporter }, threadId);
    const asCustomer = await getThreadDetail(site.id, { kind: "user", userId: customer }, threadId);
    expect(asStaff?.messages).toHaveLength(2);
    expect(asCustomer?.messages).toHaveLength(1);

    // Its own word, written without a reference, is not an import: the flag is dropped, not honoured.
    await asJob.reply({ threadId, message: "Status update.", messageFlags: PhisThreadMessageFlag.Internal });
    const afterOwn = await getThreadDetail(site.id, { kind: "user", userId: customer }, threadId);
    expect(afterOwn?.messages).toHaveLength(2);
  });

  describe("a person's file", () => {
    /** The capability as an Add-on acting for this person, with their real Site accesses. */
    const actingAs = (site: PhiTestSite, actorUserId: number | null) => buildPhisAddonThreadsCapability({
      addonId: ADDON_ID,
      siteId: site.id,
      actorUserId,
      readSiteAccess: () => (actorUserId == null ? holdsNothing() : readPhisSiteAccessHolder(site.id, actorUserId)),
    });

    async function staffOf(site: PhiTestSite, roleFlags: number) {
      const userId = await createPhiTestUser(site);
      await grantCoreRole(site, userId, roleFlags);
      return userId;
    }

    async function fileRows(site: PhiTestSite, userId: number) {
      const pool = await requirePhiTestDatabase();
      const { rows } = await pool.query<{ thread_id: number; kind: number; owner_provider_id: string | null; participants: number }>(
        `SELECT f.thread_id, t.kind, t.owner_provider_id,
                (SELECT COUNT(*)::int FROM phis.thread_participants p WHERE p.thread_id = t.id) AS participants
         FROM phis.thread_files f JOIN phis.threads t ON t.id = f.thread_id
         WHERE f.site_id = $1 AND f.user_id = $2`,
        [site.id, userId],
      );
      return rows;
    }

    it("opens one file per person on first asking, also when asked twice at once, with nobody in it", async () => {
      // No Module declares anything here: a file is always offered.
      const site = await createPhiTestSite("threads-file-open");
      const accountant = await staffOf(site, PhiBaseRole.Accountant);
      const customer = await createPhiTestUser(site);
      const pool = await requirePhiTestDatabase();
      const subject = await ensureEntitlementSubject(pool, site.id, customer);

      const [first, second] = await Promise.all([
        actingAs(site, accountant).fileOf({ subject }),
        actingAs(site, accountant).fileOf({ subject }),
      ]);
      expect(first).not.toBeNull();
      expect(second).toEqual(first);
      expect(await actingAs(site, accountant).fileOf({ subject })).toEqual(first);
      expect(await fileRows(site, customer)).toEqual([
        { thread_id: first!.threadId, kind: PhisThreadKind.File, owner_provider_id: null, participants: 0 },
      ]);
    });

    it("is read by Staff holding support or accounting and never by the person, whatever they hold", async () => {
      const site = await createPhiTestSite("threads-file-read");
      const accountant = await staffOf(site, PhiBaseRole.Accountant);
      const supporter = await staffOf(site, PhiBaseRole.Supporter);
      const admin = await staffOf(site, PhiBaseRole.Admin);
      const author = await staffOf(site, PhiBaseRole.Author);
      const member = await createPhiTestUser(site);
      const customer = await createPhiTestUser(site);
      const pool = await requirePhiTestDatabase();
      const file = (await actingAs(site, supporter).fileOf({ subject: await ensureEntitlementSubject(pool, site.id, customer) }))!;

      // What an Add-on reports goes in as Internal, whatever it asked for.
      const written = await actingAs(site, accountant).reply({ threadId: file.threadId, message: "Order 1 paid.", messageFlags: 0 });
      expect(written?.messages.map((message) => message.flags & PhisThreadMessageFlag.Internal)).toEqual([PhisThreadMessageFlag.Internal]);
      await addThreadMessage({
        siteId: site.id, threadId: file.threadId, reader: { kind: "user", userId: supporter }, message: "Called them.",
      });

      for (const keeper of [accountant, supporter, admin]) {
        const detail = await getThreadDetail(site.id, { kind: "user", userId: keeper }, file.threadId);
        expect(detail?.messages.map((message) => message.bodyText)).toEqual(["Order 1 paid.", "Called them."]);
        expect(detail?.participants).toEqual([]);
        // Reached by its id, listed in nobody's inbox.
        expect((await listThreadsForUser(site.id, keeper)).rows.map((row) => row.id)).not.toContain(file.threadId);
        expect((await listThreadsForUser(site.id, keeper, { kind: PhisThreadKind.File })).rows).toEqual([]);
      }
      for (const outsider of [author, member, customer]) {
        expect(await getThreadDetail(site.id, { kind: "user", userId: outsider }, file.threadId)).toBeNull();
        expect(await markThreadRead(site.id, outsider, file.threadId)).toBe(false);
      }
      // The person is never shown their own file, even once they keep everybody else's.
      await grantCoreRole(site, customer, PhiBaseRole.Accountant | PhiBaseRole.Supporter);
      expect(await getThreadDetail(site.id, { kind: "user", userId: customer }, file.threadId)).toBeNull();
      expect(await addThreadMessage({
        siteId: site.id, threadId: file.threadId, reader: { kind: "user", userId: customer }, message: "Let me see.",
      })).toBeNull();
    });

    it("takes no participants, stays open and unlocked, and is never opened as a new thread", async () => {
      const site = await createPhiTestSite("threads-file-rules");
      await offerAllThreadKinds(site);
      const accountant = await staffOf(site, PhiBaseRole.Accountant);
      const supporter = await staffOf(site, PhiBaseRole.Supporter);
      const customer = await createPhiTestUser(site);
      const pool = await requirePhiTestDatabase();
      const { threadId } = (await actingAs(site, accountant).fileOf({ subject: await ensureEntitlementSubject(pool, site.id, customer) }))!;
      const reader = { kind: "user" as const, userId: accountant };

      await expect(addThreadParticipants({ siteId: site.id, threadId, reader, participantUserIds: [customer] }))
        .rejects.toThrow(/has no participants/u);
      await expect(addThreadParticipants({ siteId: site.id, threadId, reader, participantUserIds: [supporter] }))
        .rejects.toThrow(/has no participants/u);
      await expect(setThreadStatus({ siteId: site.id, threadId, reader, status: PhisThreadStatus.Archived }))
        .rejects.toThrow(/stays open/u);
      await expect(setThreadLocked({ siteId: site.id, threadId, reader, locked: true }))
        .rejects.toThrow(/stays open/u);
      await expect(createThread({
        siteId: site.id, kind: PhisThreadKind.File, message: "A second file.", participantUserIds: [supporter], createdByUserId: accountant,
      })).rejects.toThrow(/opens on first asking/u);
      await expect(actingAs(site, accountant).create({ kind: PhisThreadKind.File, message: "Another.", participantUserIds: [supporter] }))
        .rejects.toThrow(/opens on first asking/u);
      expect(await fileRows(site, customer)).toHaveLength(1);
    });

    it("writes a message an Add-on sends for a person once per reference, however often the event is delivered", async () => {
      const site = await createPhiTestSite("threads-file-reference");
      const accountant = await staffOf(site, PhiBaseRole.Accountant);
      const customer = await createPhiTestUser(site);
      const pool = await requirePhiTestDatabase();
      const asAccountant = actingAs(site, accountant);
      const { threadId } = (await asAccountant.fileOf({ subject: await ensureEntitlementSubject(pool, site.id, customer) }))!;

      const reply = { threadId, message: "Order 1001 refunded.", externalRef: "order-1001-refunded" };
      await asAccountant.reply(reply);
      const again = await asAccountant.reply(reply);
      expect(again?.messages.map((message) => message.bodyText)).toEqual(["Order 1001 refunded."]);
      // The message is the person's, the reference the Add-on's: no import, nothing for the Add-on to amend.
      const { rows } = await pool.query<{ flags: number; author_user_id: number | null; author_provider_id: string | null }>(
        `SELECT ref.flags, message.author_user_id, message.author_provider_id
         FROM phis.thread_message_refs ref JOIN phis.thread_messages message ON message.id = ref.message_id
         WHERE ref.site_id = $1 AND ref.provider_id = $2 AND ref.external_id = $3`,
        [site.id, ADDON_ID, reply.externalRef],
      );
      expect(rows).toEqual([{ flags: 0, author_user_id: accountant, author_provider_id: null }]);
      expect(await actingAs(site, null).amendImported({ externalRef: reply.externalRef, message: "Changed." })).toBe(false);
    });

    it("answers only staff holding support or accounting, nobody without an actor, null for whoever is no member here", async () => {
      const site = await createPhiTestSite("threads-file-refuse");
      const elsewhere = await createPhiTestSite("threads-file-elsewhere");
      const accountant = await staffOf(site, PhiBaseRole.Accountant);
      const author = await staffOf(site, PhiBaseRole.Author);
      const customer = await createPhiTestUser(site);
      const leaver = await createPhiTestUser(site);
      const pool = await requirePhiTestDatabase();
      const subject = await ensureEntitlementSubject(pool, site.id, customer);

      await expect(actingAs(site, author).fileOf({ subject })).rejects.toThrow(/support or accounting/u);
      await expect(actingAs(site, null).fileOf({ subject })).rejects.toThrow(/no acting user/u);
      await expect(actingAs(site, accountant).fileOf({ subject: await ensureEntitlementSubject(pool, site.id, accountant) }))
        .rejects.toThrow(/own file/u);
      expect(await actingAs(site, accountant).fileOf({ subject: "sub_000000000000000000000000" })).toBeNull();
      // A subject of another Site is nobody here.
      const foreign = await ensureEntitlementSubject(pool, elsewhere.id, await createPhiTestUser(elsewhere));
      expect(await actingAs(site, accountant).fileOf({ subject: foreign })).toBeNull();
      // Nor is somebody who left the Site, and nothing is opened for them.
      const left = await ensureEntitlementSubject(pool, site.id, leaver);
      await pool.query(`DELETE FROM phis.user_site_memberships WHERE site_id = $1 AND user_id = $2`, [site.id, leaver]);
      expect(await actingAs(site, accountant).fileOf({ subject: left })).toBeNull();
      expect(await fileRows(site, leaver)).toEqual([]);
      expect(await fileRows(site, customer)).toEqual([]);
    });

    it("stays out of an actorless Add-on's reach, linked or not", async () => {
      const site = await createPhiTestSite("threads-file-actorless");
      const accountant = await staffOf(site, PhiBaseRole.Accountant);
      const customer = await createPhiTestUser(site);
      const pool = await requirePhiTestDatabase();
      const { threadId } = (await actingAs(site, accountant).fileOf({ subject: await ensureEntitlementSubject(pool, site.id, customer) }))!;
      await linkAddonToThread(site, threadId, accountant);
      const asJob = actingAs(site, null);
      expect(await asJob.get(threadId)).toBeNull();
      expect(await asJob.reply({ threadId, message: "From nowhere.", externalRef: "evt-1" })).toBeNull();
    });
  });
});
