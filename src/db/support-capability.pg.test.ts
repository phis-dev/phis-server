import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  PhisSupportQueueFlag,
  PhisSupportTicketFlag,
  PhisSupportTicketStatus,
  PhisSupportTicketTypeFlag,
} from "@phis/contracts/support";
import { PhisResourceLinkFlag } from "@phis/contracts/resource-links";
import { PhisSiteThreadKindFlag, PhisThreadFlag, PhisThreadMessageFlag } from "@phis/contracts/threads";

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
import { createSupportTicket, updateSupportTicket } from "./support";
import { upsertResourceLink } from "./resource-links";
import { buildPhisAddonSupportCapability } from "@/lib/addons/support-capability";
import { buildPhisAddonResourceLinksCapability } from "@/lib/addons/resource-links-capability";

const configured = process.env.PHIS_PG_TEST === "1";
const ADDON = "@phis/github";

/**
 * What an Add-on may see of a Site's Support work, and what it may not.
 *
 * The capability exists so a package in its own repository can reach tickets without depending on
 * `@phis/support`, and the whole of its safety is that reach is the thread's answer rather than a second
 * rule over the ticket row. So these are the cases that would distinguish the two.
 */
describe.skipIf(!configured)("support capability", () => {
  let site: PhiTestSite;
  let queueId: number;
  let typeId: number;
  let supporter: number;

  async function openTicket(subject: string, ownerProviderId?: string) {
    const created = await createSupportTicket({
      siteId: site.id,
      typeId,
      queueId,
      channel: 0,
      subject,
      message: "opened by the test",
      ownerProviderId: ownerProviderId ?? null,
    });
    return created!.ticket;
  }

  /** With nobody behind it, which is how a hook or a job reaches anything. */
  const actorless = () => buildPhisAddonSupportCapability({
    addonId: ADDON,
    siteId: site.id,
    actorUserId: null,
  });

  beforeAll(async () => {
    const pool = await requirePhiTestDatabase();
    site = await createPhiTestSite("support-cap");
    await pool.query(
      `INSERT INTO phis.site_thread_config (site_id, flags) VALUES ($1, $2)
       ON CONFLICT (site_id) DO UPDATE SET flags = EXCLUDED.flags`,
      [site.id, PhisSiteThreadKindFlag.Support],
    );
    const groupId = await createPhiTestGroup(site, "pgtest-support-cap");
    supporter = await createPhiTestUser(site);
    await addPhiTestGroupMember({ site, groupId, userId: supporter });
    const queues = await pool.query<{ id: number }>(
      `INSERT INTO phis.support_queues (site_id, group_id, key, name, flags)
       VALUES ($1, $2, 'entry', 'Support', $3) RETURNING id`,
      [site.id, groupId, PhisSupportQueueFlag.Entry],
    );
    queueId = queues.rows[0]!.id;
    const types = await pool.query<{ id: number }>(
      `INSERT INTO phis.support_ticket_types (site_id, key, name, flags, close_policy)
       VALUES ($1, 'request', 'Request', $2, 0) RETURNING id`,
      [site.id, PhisSupportTicketTypeFlag.External],
    );
    typeId = types.rows[0]!.id;
  });

  afterAll(async () => {
    await dropPhiTestSites();
    await closePhiTestPool();
  });

  it("reaches nothing it neither opened nor was linked to", async () => {
    const ticket = await openTicket("somebody else's work");
    expect(await actorless().get(ticket.id)).toBeNull();
    expect(await actorless().findByThread(ticket.threadId)).toBeNull();
    // Absent and out of reach end the same way, so asking does not reveal that a ticket exists.
    await expect(actorless().listTasks(ticket.id)).rejects.toThrow(/cannot reach/);
  });

  it("reaches what it opened, and is told the type it has to decide from", async () => {
    const ticket = await openTicket("arrived from the repository", ADDON);
    const read = await actorless().get(ticket.id);
    expect(read).not.toBeNull();
    // The flags are what says whether anything may leave the Site at all.
    expect(read!.type).toMatchObject({ key: "request", flags: PhisSupportTicketTypeFlag.External });
    expect(read!.threadId).toBe(ticket.threadId);
    expect(await actorless().findByThread(ticket.threadId)).toMatchObject({ id: ticket.id });
  });

  it("reaches a ticket somebody linked to it, and loses it when the link stops being synced", async () => {
    const ticket = await openTicket("linked by a person");
    const link = await upsertResourceLink({
      siteId: site.id,
      providerId: ADDON,
      subject: { kind: "ticket", id: ticket.id },
      type: 1,
      externalId: "issue-1",
      flags: PhisResourceLinkFlag.Synced,
      createdByUserId: supporter,
    });
    expect(await actorless().get(ticket.id)).toMatchObject({ id: ticket.id });

    const pool = await requirePhiTestDatabase();
    await pool.query(`UPDATE phis.resource_links SET flags = 0 WHERE id = $1`, [link.id]);
    // The link is the consent, so withdrawing it ends the reach rather than merely hiding a pointer.
    expect(await actorless().get(ticket.id)).toBeNull();
  });

  it("links what it opened itself without anybody behind it, and nothing else", async () => {
    const links = buildPhisAddonResourceLinksCapability({ addonId: ADDON, siteId: site.id, actorUserId: null });
    const mine = await openTicket("arrived as an issue", ADDON);
    const task = await actorless().addTask({ ticketId: mine.id, type: 2, title: "The issue" });
    const link = await links.link({
      subject: { kind: "ticketTask", id: task.id }, type: 1, externalId: "acme/app#7", flags: 1,
    });
    expect(link.subject).toEqual({ kind: "ticketTask", id: task.id });

    // Somebody else's ticket still needs a person to say the two belong together.
    const theirs = await openTicket("a customer's");
    await expect(links.link({ subject: { kind: "ticket", id: theirs.id }, type: 1, externalId: "acme/app#8" }))
      .rejects.toThrow(/no acting user/);
  });

  it("finds a task's ticket from the task a link names, and nothing it cannot reach", async () => {
    const mine = await openTicket("forwarded work", ADDON);
    const capability = actorless();
    const task = await capability.addTask({ ticketId: mine.id, type: 2, title: "Fix it" });
    expect(await capability.getTask(task.id)).toMatchObject({ id: task.id, ticketId: mine.id });

    const theirs = await openTicket("not linked");
    const pool = await requirePhiTestDatabase();
    const { rows } = await pool.query<{ id: number }>(
      `INSERT INTO phis.support_ticket_tasks (ticket_id, type, status, title) VALUES ($1, 2, 0, 'x') RETURNING id`,
      [theirs.id],
    );
    expect(await capability.getTask(rows[0]!.id)).toBeNull();
  });

  it("records work on a ticket it reaches, and moves the task without moving the ticket", async () => {
    const ticket = await openTicket("work to do", ADDON);
    const capability = actorless();
    const task = await capability.addTask({ ticketId: ticket.id, type: 2, title: "Fix the export" });
    expect(await capability.listTasks(ticket.id)).toHaveLength(1);

    const moved = await capability.setTaskStatus({ taskId: task.id, status: 3 });
    expect(moved.status).toBe(3);
    // An issue completes its task; whether that finishes the Support work is the ticket's own rule,
    // and this capability offers no way to decide it from outside.
    expect((await capability.get(ticket.id))!.status).toBe(ticket.status);
    expect("setStatus" in capability).toBe(false);
  });

  it("refuses everything to an unverified hook", async () => {
    const ticket = await openTicket("not for an unsigned caller", ADDON);
    const unsigned = buildPhisAddonSupportCapability({
      addonId: ADDON,
      siteId: site.id,
      actorUserId: null,
      unauthenticated: true,
    });
    // Reads included: a ticket says what a Site is working on for a customer.
    await expect(unsigned.get(ticket.id)).rejects.toThrow(/unverified hook/);
    await expect(unsigned.findByThread(ticket.threadId)).rejects.toThrow(/unverified hook/);
  });

  it("leaves a ticket opened for a person with that person, not with the Add-on", async () => {
    // Opened on somebody's behalf, the ticket must not hand the Add-on actorless reach for good.
    const forPerson = buildPhisAddonSupportCapability({
      addonId: ADDON,
      siteId: site.id,
      actorUserId: supporter,
    });
    const ticket = await forPerson.create({ typeKey: "request", subject: "for a person", message: "m" });
    expect(await actorless().get(ticket.id)).toBeNull();

    const own = await actorless().create({ typeKey: "request", subject: "from outside", message: "m" });
    expect(await actorless().get(own.id)).not.toBeNull();
  });

  it("keeps the language an integration declared for the opening message, and opens nothing on an unknown one", async () => {
    const pool = await requirePhiTestDatabase();
    const openingMessage = async (threadId: number) => (await pool.query<{ source_lang: string | null; flags: number }>(
      `SELECT source_lang, flags FROM phis.thread_messages WHERE thread_id = $1 ORDER BY id ASC LIMIT 1`,
      [threadId],
    )).rows[0]!;
    const ticketCount = async () => (await pool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM phis.support_tickets WHERE site_id = $1`,
      [site.id],
    )).rows[0]!.n;

    // Stored as the key resolves, and as a declaration: no `LangDetected`.
    const declared = await actorless().create({
      typeKey: "request", subject: "Sprache", message: "Hallo.", messageSourceLang: "de_de",
    });
    const written = await openingMessage(declared.threadId);
    expect(written.source_lang).toBe("de-DE");
    expect(written.flags & PhisThreadMessageFlag.LangDetected).toBe(0);

    // Absent, null and empty all declare nothing.
    for (const messageSourceLang of [undefined, null, ""]) {
      const undeclared = await actorless().create({
        typeKey: "request", subject: "undeclared", message: "m", messageSourceLang,
      });
      expect((await openingMessage(undeclared.threadId)).source_lang).toBeNull();
    }

    // A key the platform does not know is refused, not stored as nothing -- and no ticket is left behind.
    const before = await ticketCount();
    await expect(actorless().create({
      typeKey: "request", subject: "s", message: "m", messageSourceLang: "xx",
    })).rejects.toThrow(/Unknown message language/u);
    expect(await ticketCount()).toBe(before);
  });

  it("refuses a type or a queue this Site does not have", async () => {
    await expect(actorless().create({
      typeKey: "nonesuch", subject: "s", message: "m",
    })).rejects.toThrow(/does not have/);
    await expect(actorless().create({
      typeKey: "request", queueKey: "nonesuch", subject: "s", message: "m",
    })).rejects.toThrow(/does not have/);
  });

  /*
   * `announceDelivery` (F1): the release reply and the start of the requester window are one transaction,
   * asked against the resolution the integration saw.
   */
  describe("announceDelivery", () => {
    const setStatus = (ticketId: number, status: number) =>
      updateSupportTicket({ siteId: site.id, ticketId, status, updatedByUserId: supporter });

    async function resolvedTicket(subject: string) {
      const ticket = await openTicket(subject, ADDON);
      await setStatus(ticket.id, PhisSupportTicketStatus.Resolved);
      const read = await actorless().get(ticket.id);
      expect(read!.resolutionToken).toMatch(/^[A-Za-z0-9_-]{24}$/u);
      return read!;
    }

    async function state(ticketId: number, threadId: number) {
      const pool = await requirePhiTestDatabase();
      const ticket = (await pool.query<{ delivered_at: Date | null; flags: number }>(
        `SELECT delivered_at, flags FROM phis.support_tickets WHERE id = $1`, [ticketId],
      )).rows[0]!;
      // The announcements: the Add-on's messages under a reference of its own (the opening message has none).
      const messages = (await pool.query<{ body_text: string; flags: number }>(
        `SELECT m.body_text, m.flags FROM phis.thread_messages m
         JOIN phis.thread_message_refs r ON r.message_id = m.id AND r.provider_id = $2
         WHERE m.thread_id = $1 ORDER BY m.id`,
        [threadId, ADDON],
      )).rows;
      return { deliveredAt: ticket.delivered_at, awaiting: (ticket.flags & PhisSupportTicketFlag.AwaitingDelivery) !== 0, messages };
    }

    it("answers a token only while the ticket stands at Resolved, and a new one at each resolution", async () => {
      const ticket = await openTicket("token", ADDON);
      expect((await actorless().get(ticket.id))!.resolutionToken).toBeNull();
      await setStatus(ticket.id, PhisSupportTicketStatus.Resolved);
      const first = (await actorless().get(ticket.id))!.resolutionToken;
      expect(first).not.toBeNull();
      await setStatus(ticket.id, PhisSupportTicketStatus.InProgress);
      expect((await actorless().get(ticket.id))!.resolutionToken).toBeNull();
      await setStatus(ticket.id, PhisSupportTicketStatus.Resolved);
      const second = (await actorless().get(ticket.id))!.resolutionToken;
      expect(second).not.toBeNull();
      expect(second).not.toBe(first);
    });

    it("writes the reply and starts the window together, after a held window too", async () => {
      const ticket = await resolvedTicket("released");
      expect(await actorless().awaitDelivery(ticket.id)).toBe(true);
      expect(await actorless().announceDelivery({
        ticketId: ticket.id, expectedResolution: ticket.resolutionToken!, message: "Fixed in 1.2.0.", externalRef: "release:1.2.0:t1",
      })).toBe("announced");
      const after = await state(ticket.id, ticket.threadId);
      expect(after.deliveredAt).not.toBeNull();
      expect(after.awaiting).toBe(false);
      expect(after.messages.map((message) => message.body_text)).toEqual(["Fixed in 1.2.0."]);
      // Readable by the requester: no Internal flag.
      expect(after.messages[0]!.flags & PhisThreadMessageFlag.Internal).toBe(0);
    });

    it("rolls the window back with a reply that could not be written", async () => {
      const ticket = await resolvedTicket("reply fails");
      await actorless().awaitDelivery(ticket.id);
      // A NUL character is refused by PostgreSQL inside the insert, after the ticket was locked and checked.
      await expect(actorless().announceDelivery({
        ticketId: ticket.id, expectedResolution: ticket.resolutionToken!, message: "broken\u0000text", externalRef: "release:broken",
      })).rejects.toThrow();
      const after = await state(ticket.id, ticket.threadId);
      expect(after.deliveredAt).toBeNull();
      expect(after.awaiting).toBe(true);
      expect(after.messages).toEqual([]);
    });

    it("refuses a locked or archived thread and does not start the window", async () => {
      const pool = await requirePhiTestDatabase();
      for (const [subject, sql] of [
        ["locked", `UPDATE phis.threads SET flags = flags | ${PhisThreadFlag.Locked} WHERE id = $1`],
        ["archived", `UPDATE phis.threads SET status = 1 WHERE id = $1`],
      ] as const) {
        const ticket = await resolvedTicket(subject);
        await pool.query(sql, [ticket.threadId]);
        await expect(actorless().announceDelivery({
          ticketId: ticket.id, expectedResolution: ticket.resolutionToken!, message: "Out.", externalRef: `release:${subject}`,
        })).rejects.toThrow(new RegExp(`thread is ${subject}`, "u"));
        const after = await state(ticket.id, ticket.threadId);
        expect(after.deliveredAt).toBeNull();
        expect(after.messages).toEqual([]);
      }
    });

    it("answers alreadyDelivered to the same release again, as when the first answer was lost after the commit", async () => {
      const ticket = await resolvedTicket("answer lost");
      const call = () => actorless().announceDelivery({
        ticketId: ticket.id, expectedResolution: ticket.resolutionToken!, message: "Out in 2.0.", externalRef: "release:2.0:lost",
      });
      // The first answer never reaches the integration; it asks again with the same reference.
      await call();
      expect(await call()).toBe("alreadyDelivered");
      // Another release for the same resolution writes nothing either.
      expect(await actorless().announceDelivery({
        ticketId: ticket.id, expectedResolution: ticket.resolutionToken!, message: "Also in 2.0.1.", externalRef: "release:2.0.1",
      })).toBe("alreadyDelivered");
      expect((await state(ticket.id, ticket.threadId)).messages).toHaveLength(1);
    });

    it("delivers a resolution once: a hold after the delivery is refused, and a second release answers alreadyDelivered", async () => {
      const announced = await resolvedTicket("held after the release");
      expect(await actorless().announceDelivery({
        ticketId: announced.id, expectedResolution: announced.resolutionToken!, message: "Out in 3.0.", externalRef: "release:3.0:held",
      })).toBe("announced");
      const delivered = (await state(announced.id, announced.threadId)).deliveredAt;
      // Holding again would undo a delivery that nothing could make again.
      expect(await actorless().awaitDelivery(announced.id)).toBe(false);
      expect(await actorless().announceDelivery({
        ticketId: announced.id, expectedResolution: announced.resolutionToken!, message: "Out in 3.0.1.", externalRef: "release:3.0.1:held",
      })).toBe("alreadyDelivered");
      expect(await actorless().markDelivered(announced.id)).toBe(false);
      const after = await state(announced.id, announced.threadId);
      expect(after).toMatchObject({ deliveredAt: delivered, awaiting: false });
      expect(after.messages.map((message) => message.body_text)).toEqual(["Out in 3.0."]);

      // Marked without a reply: the same, and an announcement after it writes nothing.
      const marked = await resolvedTicket("marked, then held");
      expect(await actorless().markDelivered(marked.id)).toBe(true);
      expect(await actorless().awaitDelivery(marked.id)).toBe(false);
      expect(await actorless().announceDelivery({
        ticketId: marked.id, expectedResolution: marked.resolutionToken!, message: "Out.", externalRef: "release:marked",
      })).toBe("alreadyDelivered");
      expect((await state(marked.id, marked.threadId)).messages).toEqual([]);

      // A new resolution is delivered anew.
      await setStatus(marked.id, PhisSupportTicketStatus.InProgress);
      await setStatus(marked.id, PhisSupportTicketStatus.Resolved);
      expect(await actorless().awaitDelivery(marked.id)).toBe(true);
    });

    it("refuses a reference that names another ticket's announcement, also where two calls race for it", async () => {
      const first = await resolvedTicket("reference owner");
      const second = await resolvedTicket("reference reused");
      expect(await actorless().announceDelivery({
        ticketId: first.id, expectedResolution: first.resolutionToken!, message: "Out.", externalRef: "release:shared",
      })).toBe("announced");
      await expect(actorless().announceDelivery({
        ticketId: second.id, expectedResolution: second.resolutionToken!, message: "Out.", externalRef: "release:shared",
      })).rejects.toThrow(/externalRef already names another message/u);
      expect(await state(second.id, second.threadId)).toMatchObject({ deliveredAt: null, messages: [] });

      // Both look before either writes: the key decides, and the call it refuses is answered as above.
      const racing = await Promise.all([resolvedTicket("race a"), resolvedTicket("race b")]);
      const outcomes = await Promise.allSettled(racing.map((ticket) => actorless().announceDelivery({
        ticketId: ticket.id, expectedResolution: ticket.resolutionToken!, message: "Raced.", externalRef: "release:raced",
      })));
      expect(outcomes.filter((outcome) => outcome.status === "fulfilled").map((outcome) => outcome.value)).toEqual(["announced"]);
      const refused = outcomes.filter((outcome): outcome is PromiseRejectedResult => outcome.status === "rejected");
      expect(refused).toHaveLength(1);
      expect(String(refused[0]!.reason)).toMatch(/externalRef already names another message/u);
    });

    it("answers resolutionChanged to a stale token or a reopened ticket, and announces against the later resolution", async () => {
      const ticket = await resolvedTicket("resolved twice");
      expect(await actorless().announceDelivery({
        ticketId: ticket.id, expectedResolution: "AAAAAAAAAAAAAAAAAAAAAAAA", message: "Stale.", externalRef: "release:stale",
      })).toBe("resolutionChanged");

      await setStatus(ticket.id, PhisSupportTicketStatus.InProgress);
      expect(await actorless().announceDelivery({
        ticketId: ticket.id, expectedResolution: ticket.resolutionToken!, message: "Reopened.", externalRef: "release:reopened",
      })).toBe("resolutionChanged");

      // Resolved again: the release of the first resolution does not speak for the second.
      await setStatus(ticket.id, PhisSupportTicketStatus.Resolved);
      const later = (await actorless().get(ticket.id))!;
      expect(later.resolutionToken).not.toBe(ticket.resolutionToken);
      expect(await actorless().announceDelivery({
        ticketId: ticket.id, expectedResolution: ticket.resolutionToken!, message: "Old release.", externalRef: "release:old",
      })).toBe("resolutionChanged");
      expect((await state(ticket.id, ticket.threadId)).messages).toEqual([]);

      expect(await actorless().announceDelivery({
        ticketId: ticket.id, expectedResolution: later.resolutionToken!, message: "Fixed for real.", externalRef: "release:later",
      })).toBe("announced");
      expect((await state(ticket.id, ticket.threadId)).messages.map((message) => message.body_text)).toEqual(["Fixed for real."]);
    });

    it("reaches no ticket the Add-on cannot see, and no unverified hook", async () => {
      const theirs = await openTicket("not linked");
      await setStatus(theirs.id, PhisSupportTicketStatus.Resolved);
      await expect(actorless().announceDelivery({
        ticketId: theirs.id, expectedResolution: "x", message: "m", externalRef: "release:theirs",
      })).rejects.toThrow(/cannot reach/u);
      const unsigned = buildPhisAddonSupportCapability({ addonId: ADDON, siteId: site.id, actorUserId: null, unauthenticated: true });
      await expect(unsigned.announceDelivery({
        ticketId: theirs.id, expectedResolution: "x", message: "m", externalRef: "release:unsigned",
      })).rejects.toThrow(/unverified hook/u);
    });
  });
});
