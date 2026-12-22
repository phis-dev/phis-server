import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  createSupportTicket: vi.fn(),
  getSupportTicketWithType: vi.fn(),
  findSupportTicketByExternalRef: vi.fn(),
}));

vi.mock("@/lib/db", () => ({ getPool: () => ({}) }));
vi.mock("@/db/threads", () => ({ canReaderSeeThread: async () => true }));
vi.mock("@/db/server-addon-owner.mts", () => ({ isPhiSiteMember: async () => true }));
vi.mock("@/db/support-allowance", () => ({
  SupportAllowanceError: class extends Error {},
  getSupportAllowance: vi.fn(),
  grantSupportAllowance: vi.fn(),
  revokeSupportAllowanceGrant: vi.fn(),
}));
vi.mock("@/db/support", () => ({
  addSupportTicketTask: vi.fn(),
  createSupportTicket: mocks.createSupportTicket,
  findSupportTicketByExternalRef: mocks.findSupportTicketByExternalRef,
  findSupportTicketByThread: vi.fn(),
  isSupportExternalRefTaken: (error: { code?: string }) => error.code === "23505",
  getSupportQueueIdByKey: async () => 3,
  getSupportTicketDetail: vi.fn(),
  getSupportTicketIdForTask: vi.fn(),
  getSupportTicketTypeIdByKey: async () => 5,
  getSupportTicketWithType: mocks.getSupportTicketWithType,
  markSupportTicketDelivered: vi.fn(),
  setSupportTicketAwaitingDelivery: vi.fn(),
  updateSupportTicketTask: vi.fn(),
  SUPPORT_TICKET_CHANNEL_API: 4,
  SUPPORT_TICKET_CHANNEL_PORTAL: 1,
  SUPPORT_TICKET_TASK_TYPE_ENGINEERING: 2,
}));

import { buildPhisAddonSupportCapability } from "./support-capability.ts";

const capability = () => buildPhisAddonSupportCapability({ addonId: "@phis/github", siteId: 7, actorUserId: null });

/**
 * The language of a ticket's opening message, as an integration declares it.
 *
 * The capability hands it on to where the thread's first message is written, which normalizes it as it
 * does for `threads:v1` -- the refusal of an unknown key is proven against the database in
 * `support-capability.pg.test.ts`.
 */
describe("support:v1 create and the opening message's language", () => {
  beforeEach(() => {
    mocks.createSupportTicket.mockReset().mockResolvedValue({ ticket: { id: 11 } });
    mocks.getSupportTicketWithType.mockReset().mockResolvedValue({
      id: 11, threadId: 90, subject: "s", status: 0, queueId: 3,
      typeId: 5, typeKey: "request", typeFlags: 0, typeClosePolicy: 0,
      createdAt: "2026-11-26T00:00:00.000Z", updatedAt: "2026-11-26T00:00:00.000Z",
    });
  });

  it("hands a declared language on to the ticket's first message", async () => {
    await capability().create({ typeKey: "request", subject: "s", message: "Hallo.", messageSourceLang: "de_de" });
    expect(mocks.createSupportTicket).toHaveBeenCalledWith(expect.objectContaining({ messageSourceLang: "de_de" }));
  });

  it("declares nothing where the integration said nothing", async () => {
    await capability().create({ typeKey: "request", subject: "s", message: "m" });
    expect(mocks.createSupportTicket).toHaveBeenCalledWith(expect.objectContaining({ messageSourceLang: null }));
  });
});

describe("support:v1 create delivered again", () => {
  const ticket = {
    id: 11, threadId: 90, subject: "s", status: 0, queueId: 3,
    typeId: 5, typeKey: "request", typeFlags: 0, typeClosePolicy: 0,
    createdAt: "2026-11-26T00:00:00.000Z", updatedAt: "2026-11-26T00:00:00.000Z",
  };
  const create = () => capability().create({ typeKey: "request", subject: "s", message: "m", externalRef: "issue-1" });

  beforeEach(() => {
    mocks.createSupportTicket.mockReset().mockResolvedValue({ ticket: { id: 11 } });
    mocks.getSupportTicketWithType.mockReset().mockResolvedValue(ticket);
    mocks.findSupportTicketByExternalRef.mockReset().mockResolvedValue(null);
  });

  it("keeps the reference under the Add-on's name", async () => {
    await create();
    expect(mocks.createSupportTicket).toHaveBeenCalledWith(expect.objectContaining({ referenceProviderId: "@phis/github" }));
  });

  it("answers with the ticket the reference opened", async () => {
    mocks.findSupportTicketByExternalRef.mockResolvedValue({ ticketId: 11 });
    await expect(create()).resolves.toMatchObject({ id: 11 });
    expect(mocks.createSupportTicket).not.toHaveBeenCalled();
  });

  it("answers with the other ticket where the reference was taken meanwhile", async () => {
    mocks.findSupportTicketByExternalRef.mockResolvedValueOnce(null).mockResolvedValue({ ticketId: 11 });
    mocks.createSupportTicket.mockRejectedValue(Object.assign(new Error("duplicate"), { code: "23505" }));
    await expect(create()).resolves.toMatchObject({ id: 11 });
  });
});
