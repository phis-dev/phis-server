import type { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

import { PhiBaseRole } from "@phis/contracts/access";
import { PhiSiteGroupKind } from "@phis/contracts/site-groups";
import { PhisSupportQueueFlag } from "@phis/contracts/support";
import { PhisSiteThreadKindFlag } from "@phis/contracts/threads";

import {
  addPhiTestGroupMember,
  closePhiTestPool,
  createPhiTestGroup,
  createPhiTestSite,
  createPhiTestUser,
  dropPhiTestSites,
  requirePhiTestDatabase,
  type PhiTestSite,
} from "../../../../../test/pg/harness";

/*
 * Support queues are Teams, and the reader's level in a queue's group says what they do with its tickets:
 * Member reads, Editor works, the queue's Manager also renames the queue. Through the real guards; only the
 * session read and the Site lookup are stood in for.
 */
const state = vi.hoisted(() => ({
  site: null as null | { id: number; key: string; name: string; defaultLocale: string; sourceLocale: string; timeZone: string },
}));

vi.mock("@/lib/api-v1-guard", () => ({ guardApiV1: async () => null, readApiV1TokenMode: async () => null }));
vi.mock("@/lib/site-context", () => ({ resolveSiteFromHeaders: async () => state.site }));
vi.mock("@/lib/log", () => ({ logRuntimeEvent: () => {}, normalizeLogThrowable: (error: unknown) => error }));
vi.mock("@/lib/addons/event-trigger", () => ({ schedulePhisAddonEventDelivery: () => {} }));
vi.mock("@/db/site-request-actor", () => ({
  getSiteRequestActorFromRequest: async (request: Request, siteId: number) => {
    const userId = Number(request.headers.get("x-pgtest-user"));
    if (!userId) return null;
    const { getEffectiveUserSiteAuthorization } = await import("@/db/user-site-memberships");
    return {
      session: { id: "pgtest", userId, siteId, lastSeenAt: new Date().toISOString() },
      siteRole: await getEffectiveUserSiteAuthorization(userId, siteId),
    };
  },
}));

import { PHI_CORE_ROLE_PROVIDER_ID } from "@/lib/authorization";
import { createSupportTicket } from "@/db/support";
import { addThreadMessage, PhisThreadError } from "@/db/threads";
import { GET as tickets, POST as openTicket } from "./tickets/route";
import { GET as ticket, PATCH as patchTicket } from "./tickets/[ticketId]/route";
import { POST as assignment } from "./tickets/[ticketId]/assignment/route";
import { GET as queues } from "./queues/route";
import { PATCH as patchQueue } from "./queues/[queueId]/route";

const configured = process.env.PHIS_PG_TEST === "1";

async function call(
  handler: (request: NextRequest, context: { params: Promise<never> }) => Promise<Response>,
  actor: number,
  path: string,
  init: { method?: string; body?: unknown; params?: Record<string, string> } = {},
) {
  const response = await handler(new NextRequest(`https://site.test${path}`, {
    method: init.method ?? "GET",
    headers: { "x-pgtest-user": String(actor), "content-type": "application/json" },
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  }), { params: Promise.resolve(init.params ?? {}) as Promise<never> });
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : null };
}

describe.skipIf(!configured)("Support queue levels on the database", () => {
  let pool: Pool;
  let site: PhiTestSite;
  const people = { admin: 0, member: 0, editor: 0, manager: 0, requester: 0 };
  const queue = { first: 0, second: 0 };
  const ticketOf = { first: 0, second: 0, triage: 0, firstThread: 0 };
  let typeId = 0;

  beforeAll(async () => {
    pool = await requirePhiTestDatabase();
    site = await createPhiTestSite("queue-levels");
    state.site = { id: site.id, key: site.key, name: site.key, defaultLocale: "en", sourceLocale: "en", timeZone: "UTC" };
    await pool.query(
      `INSERT INTO phis.site_thread_config (site_id, flags) VALUES ($1, $2)
       ON CONFLICT (site_id) DO UPDATE SET flags = EXCLUDED.flags`,
      [site.id, PhisSiteThreadKindFlag.Support],
    );
    for (const name of Object.keys(people) as (keyof typeof people)[]) people[name] = await createPhiTestUser(site);
    const roles: [number, number][] = [
      [people.admin, PhiBaseRole.Admin], [people.member, PhiBaseRole.Supporter],
      [people.editor, PhiBaseRole.Supporter], [people.manager, PhiBaseRole.Supporter],
    ];
    for (const [userId, flags] of roles) {
      await pool.query(
        `INSERT INTO phis.user_site_role_claims (user_id, site_id, provider_id, role_flags) VALUES ($1, $2, $3, $4)`,
        [userId, site.id, PHI_CORE_ROLE_PROVIDER_ID, flags],
      );
    }
    const firstGroup = await createPhiTestGroup(site, "queue-first", PhiSiteGroupKind.Team);
    const secondGroup = await createPhiTestGroup(site, "queue-second", PhiSiteGroupKind.Team);
    await addPhiTestGroupMember({ site, groupId: firstGroup, userId: people.member, membershipFlags: 1 });
    await addPhiTestGroupMember({ site, groupId: firstGroup, userId: people.editor, membershipFlags: 7 });
    await addPhiTestGroupMember({ site, groupId: firstGroup, userId: people.manager, membershipFlags: 15 });
    const inserted = await pool.query<{ id: number }>(
      `INSERT INTO phis.support_queues (site_id, group_id, key, name, flags) VALUES
         ($1, $2, 'first', 'First', $4), ($1, $3, 'second', 'Second', 0)
       RETURNING id`,
      [site.id, firstGroup, secondGroup, PhisSupportQueueFlag.Entry],
    );
    [queue.first, queue.second] = inserted.rows.map((row) => row.id) as [number, number];
    typeId = (await pool.query<{ id: number }>(
      `INSERT INTO phis.support_ticket_types (site_id, key, name, flags, close_policy) VALUES ($1, 'question', 'Question', 0, 0) RETURNING id`,
      [site.id],
    )).rows[0]!.id;
    const open = async (queueId: number) => (await createSupportTicket({
      siteId: site.id, typeId, channel: 0, subject: "Help", message: "Please help.", queueId,
      requesterUserId: people.requester, createdByUserId: people.requester,
    }))!.ticket;
    const first = await open(queue.first);
    ticketOf.first = first.id;
    ticketOf.firstThread = first.threadId;
    ticketOf.second = (await open(queue.second)).id;
    ticketOf.triage = (await open(queue.first)).id;
    await pool.query(`UPDATE phis.support_tickets SET queue_id = NULL WHERE id = $1`, [ticketOf.triage]);
  });

  afterAll(async () => {
    await dropPhiTestSites();
    await closePhiTestPool();
  });

  const levels = (body: { rows: { id: number; queueLevel: number | null }[] }) =>
    Object.fromEntries(body.rows.map((row) => [row.id, row.queueLevel]));

  it("lists each ticket with the reader's level: their queue's, triage at Editor, everything at Manager for the Admin", async () => {
    expect(levels((await call(tickets, people.member, "/x")).body)).toEqual({ [ticketOf.first]: 1, [ticketOf.triage]: 7 });
    expect(levels((await call(tickets, people.editor, "/x")).body)).toEqual({ [ticketOf.first]: 7, [ticketOf.triage]: 7 });
    expect(levels((await call(tickets, people.admin, "/x")).body)).toEqual({
      [ticketOf.first]: 15, [ticketOf.second]: 15, [ticketOf.triage]: 15,
    });
    expect((await call(ticket, people.member, "/x", { params: { ticketId: String(ticketOf.first) } })).body.ticket.ticket.queueLevel).toBe(1);
  });

  it("lets a queue's Member read and not work, its Editor work, and nobody outside reach the ticket", async () => {
    const params = { ticketId: String(ticketOf.first) };
    expect((await call(patchTicket, people.member, "/x", { method: "PATCH", body: { priority: 2 }, params })).body.error).toBe("queue_level_too_low");
    expect((await call(assignment, people.member, "/x", { method: "POST", body: { action: "assign_to_me" }, params })).status).toBe(403);
    expect((await call(patchTicket, people.editor, "/x", { method: "PATCH", body: { priority: 2 }, params })).status).toBe(200);
    expect((await call(patchTicket, people.editor, "/x", {
      method: "PATCH", body: { priority: 2 }, params: { ticketId: String(ticketOf.second) },
    })).status).toBe(404);
    // Triage is worked with the Supporter role, as before.
    expect((await call(patchTicket, people.member, "/x", {
      method: "PATCH", body: { priority: 2 }, params: { ticketId: String(ticketOf.triage) },
    })).status).toBe(200);
  });

  it("opens a ticket into a named queue only from Editor there", async () => {
    const body = (queueId: number) => ({ subject: "New", typeId, message: "Opened by staff.", queueId });
    expect((await call(openTicket, people.member, "/x", { method: "POST", body: body(queue.first) })).status).toBe(403);
    expect((await call(openTicket, people.editor, "/x", { method: "POST", body: body(queue.first) })).status).toBe(201);
    expect((await call(openTicket, people.editor, "/x", { method: "POST", body: body(queue.second) })).status).toBe(403);
  });

  it("answers a queue's members in the conversation from Editor on", async () => {
    const reply = (userId: number) => addThreadMessage({
      siteId: site.id, threadId: ticketOf.firstThread, reader: { kind: "user", userId }, message: "On it.",
    });
    await expect(reply(people.member)).rejects.toBeInstanceOf(PhisThreadError);
    expect(await reply(people.editor)).not.toBeNull();
    expect(await reply(people.requester)).not.toBeNull();
  });

  it("lists a Supporter's own queues with their level, and lets the queue's Manager rename it and nothing more", async () => {
    expect((await call(queues, people.member, "/x")).body.rows.map((row: { id: number; level: number }) => [row.id, row.level]))
      .toEqual([[queue.first, 1]]);
    expect((await call(queues, people.admin, "/x")).body.rows).toHaveLength(2);
    const first = { queueId: String(queue.first) };
    expect((await call(patchQueue, people.manager, "/x", { method: "PATCH", body: { name: "First line" }, params: first })).status).toBe(200);
    expect((await call(patchQueue, people.manager, "/x", { method: "PATCH", body: { sortOrder: 3 }, params: first })).body.error).toBe("not_permitted");
    expect((await call(patchQueue, people.editor, "/x", { method: "PATCH", body: { name: "Mine" }, params: first })).status).toBe(403);
    expect((await call(patchQueue, people.manager, "/x", {
      method: "PATCH", body: { name: "Theirs" }, params: { queueId: String(queue.second) },
    })).status).toBe(404);
    expect((await call(patchQueue, people.admin, "/x", { method: "PATCH", body: { sortOrder: 3 }, params: first })).status).toBe(200);
    const { rows } = await pool.query<{ name: string }>(`SELECT name FROM phis.support_queues WHERE id = $1`, [queue.first]);
    expect(rows[0]!.name).toBe("First line");
  });
});
