import { describe, expect, it, vi } from "vitest";

const update = vi.hoisted(() => vi.fn());

vi.mock("server-only", () => ({}));
vi.mock("@/db/support", () => ({
  SupportAdministrationError: class extends Error {},
  listSupportTicketTypes: async () => [{ id: 3 }],
  updateSupportTicketType: update,
}));
vi.mock("@/lib/guards/site-admin-api", () => ({
  requireSiteMaintainerApiContext: async () => ({ context: { site: { id: 1 } }, error: null }),
}));

import { NextRequest } from "next/server";

import { PATCH } from "./route";

function patch(body: unknown) {
  return PATCH(
    new NextRequest("http://localhost/api/site/support/ticket-types/3", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
    { params: Promise.resolve({ typeId: "3" }) },
  );
}

describe("the ticket type write", () => {
  it("refuses a number that is not one instead of clearing the window", async () => {
    for (const value of ["30 days", "1.5", 1.5]) {
      expect((await patch({ requesterWindowDays: value })).status).toBe(400);
    }
    expect(update).not.toHaveBeenCalled();
  });

  it("clears the window for null and blank", async () => {
    for (const value of [null, ""]) {
      update.mockClear();
      expect((await patch({ requesterWindowDays: value })).status).toBe(200);
      expect(update).toHaveBeenCalledWith(expect.objectContaining({ requesterWindowDays: null }));
    }
  });
});
