import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ query: vi.fn(), createThread: vi.fn() }));

vi.mock("@/lib/db", () => ({
  getPool: () => ({ query: mocks.query }),
  withTransaction: (run: (client: { query: typeof mocks.query }) => unknown) => run({ query: mocks.query }),
}));
vi.mock("@/db/threads", async (importOriginal) => ({
  ...await importOriginal<typeof import("./threads")>(),
  createThreadWithDb: mocks.createThread,
}));

import { createSupportTicket, SupportAdministrationError, updateSupportTicket, updateSupportTicketTask } from "./support";

/** Opening a ticket checks what it points at, as updating one does. */
describe("the references of a new support ticket", () => {
  const input = { siteId: 1, typeId: 5, subject: "s", message: "m", channel: 1 };

  beforeEach(() => {
    mocks.createThread.mockReset().mockRejectedValue(new Error("thread opened"));
    // This Site: one queue, the ticket type 5, and the member 7.
    mocks.query.mockImplementation(async (sql: string, params: unknown[]) => {
      if (sql.includes("FROM phis.support_queues")) return { rows: [{ id: 1, group_id: 2 }] };
      if (sql.includes("FROM phis.support_ticket_types")) return { rows: params[1] === 5 ? [{ id: 5 }] : [] };
      if (sql.includes("FROM phis.user_site_memberships")) {
        return { rows: (params[1] as number[]).filter((id) => id === 7).map((id) => ({ user_id: id })) };
      }
      return { rows: [] };
    });
  });

  it("refuses an assignee who is not a member of this Site", async () => {
    const created = createSupportTicket({ ...input, assigneeUserId: 4711 });
    await expect(created).rejects.toThrow(SupportAdministrationError);
    await expect(created).rejects.toThrow("not members of this Site");
    expect(mocks.createThread).not.toHaveBeenCalled();
  });

  it("refuses a ticket type this Site does not offer any more", async () => {
    await expect(createSupportTicket({ ...input, typeId: 6 })).rejects.toThrow("no such ticket type");
    expect(mocks.createThread).not.toHaveBeenCalled();
  });

  it("goes on with a member and a live type", async () => {
    await expect(createSupportTicket({ ...input, assigneeUserId: 7 })).rejects.toThrow("thread opened");
  });
});

/** PATCH follows the assignment actions, and a new requester takes the former one's place. */
describe("updating a support ticket", () => {
  const ticket = {
    id: 9, site_id: 1, thread_id: 40, queue_id: 1, assignee_user_id: 7, requester_user_id: 7,
    status: 2, settled_status: 2, settled_closed_at: null, type_id: 5,
  };
  const writes: { sql: string; params: unknown[] }[] = [];
  let task = { id: 3, status: 0 };

  beforeEach(() => {
    writes.length = 0;
    mocks.query.mockReset().mockImplementation(async (statement: string | { text: string }, params: unknown[] = []) => {
      const sql = typeof statement === "string" ? statement : statement.text;
      if (/^\s*(UPDATE|INSERT|DELETE)/u.test(sql)) writes.push({ sql, params });
      if (sql.includes("FOR UPDATE OF t")) return { rows: [ticket] };
      if (sql.includes("FROM phis.support_ticket_tasks t")) return { rows: [task] };
      if (sql.includes("FROM phis.user_site_memberships")) {
        return { rows: (params[1] as number[]).map((id) => ({ user_id: id })) };
      }
      if (sql.includes("SELECT id FROM phis.support_queues")) return { rows: [{ id: params[1] }] };
      if (sql.includes("role_flags")) return { rows: [{ role_flags: 0 }] };
      return { rows: [], rowCount: 0 };
    });
  });

  const update = (patch: Record<string, unknown>) => updateSupportTicket({ siteId: 1, ticketId: 9, ...patch });
  const ticketUpdate = () => writes.find((write) => write.sql.includes("UPDATE phis.support_tickets"))!;

  it("puts the ticket down when it moves to another queue", async () => {
    await update({ queueId: 2 });
    expect(ticketUpdate().sql).toMatch(/assignee_user_id = \$3/u);
    expect(ticketUpdate().params[2]).toBeNull();
  });

  it("refuses an assignee who is not in the ticket's queue", async () => {
    await expect(update({ assigneeUserId: 8 })).rejects.toThrow("assigned queue");
    expect(writes).toEqual([]);
  });

  it("keeps an assignee named with the queue they are in, and refuses one outside it", async () => {
    await expect(update({ queueId: 2, assigneeUserId: 7 })).rejects.toThrow("assigned queue");
    expect(writes).toEqual([]);
    const answer = mocks.query.getMockImplementation()!;
    mocks.query.mockImplementation(async (statement: string | { text: string }, params: unknown[] = []) => {
      const sql = typeof statement === "string" ? statement : statement.text;
      return sql.includes("JOIN phis.site_group_members member") && params[1] === 2
        ? { rows: [{}], rowCount: 1 }
        : answer(statement, params);
    });
    await update({ queueId: 2, assigneeUserId: 7 });
    expect(ticketUpdate().params[2]).toBe(7);
  });

  it("moves the requester's place in the thread", async () => {
    await update({ requesterUserId: 8 });
    const participants = writes.filter((write) => write.sql.includes("phis.thread_participants"));
    expect(participants).toHaveLength(2);
    expect(participants[1]!.params).toEqual([40, 0, 8]);
  });

  it("logs a task as reopened only when it had been finished", async () => {
    const events = () => writes.filter((write) => write.sql.includes("support_ticket_events"));
    await updateSupportTicketTask({ siteId: 1, ticketId: 9, taskId: 3, status: 1 });
    expect(events()).toEqual([]);
    task = { id: 3, status: 3 };
    await updateSupportTicketTask({ siteId: 1, ticketId: 9, taskId: 3, status: 1 });
    expect(events().length).toBeGreaterThan(0);
  });
});
