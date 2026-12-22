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

import { createSupportTicket, SupportAdministrationError } from "./support";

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
