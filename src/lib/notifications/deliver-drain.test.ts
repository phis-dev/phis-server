import { describe, expect, it, vi } from "vitest";

const claim = vi.hoisted(() => vi.fn());

vi.mock("@/db/notifications", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/db/notifications")>()),
  claimDuePhiNotifications: claim,
}));

import { drainPhiNotifications } from "./deliver";

describe("drainPhiNotifications", () => {
  it("claims one row at a time and stops when nothing is due", async () => {
    claim.mockResolvedValue([]);
    await expect(drainPhiNotifications(500)).resolves.toEqual({ claimed: 0, sent: 0, dropped: 0, failed: 0 });
    expect(claim.mock.calls).toEqual([[1]]);
  });
});
