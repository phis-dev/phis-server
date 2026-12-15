import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const query = vi.hoisted(() => vi.fn());

vi.mock("@/lib/db", () => ({ getPool: () => ({ query }) }));

import {
  claimPhisAddonHookDelivery,
  releasePhisAddonHookDelivery,
} from "./addon-hook-deliveries";

describe("verified Add-on hook delivery claims", () => {
  beforeEach(() => query.mockReset());

  it("returns the database timestamp receipt for a newly inserted claim", async () => {
    query.mockResolvedValueOnce({ rows: [{ received_at: "2026-12-12 20:00:00.123456+00" }] });

    await expect(claimPhisAddonHookDelivery("@acme/github", "delivery-1"))
      .resolves.toBe("2026-12-12 20:00:00.123456+00");
    expect(query).toHaveBeenCalledWith(
      expect.stringMatching(/INSERT INTO phis\.addon_hook_deliveries[\s\S]*NOT EXISTS[\s\S]*addon_hook_delivery_attempts[\s\S]*ON CONFLICT \(addon_id, delivery_id\) DO NOTHING[\s\S]*RETURNING received_at::text/u),
      ["@acme/github", "delivery-1"],
    );
  });

  it("returns null when the delivery already has a claim", async () => {
    query.mockResolvedValueOnce({ rows: [] });

    await expect(claimPhisAddonHookDelivery("@acme/github", "delivery-1")).resolves.toBeNull();
  });

  it("releases only the exact attempt timestamp, preserving a newer claim", async () => {
    query.mockResolvedValueOnce({ rowCount: 0 });

    await releasePhisAddonHookDelivery("@acme/github", "delivery-1", "2026-12-12 20:00:00.123456+00");

    expect(query).toHaveBeenCalledWith(
      expect.stringMatching(/DELETE FROM phis\.addon_hook_deliveries[\s\S]*addon_id = \$1 AND delivery_id = \$2 AND received_at = \$3::timestamptz/u),
      ["@acme/github", "delivery-1", "2026-12-12 20:00:00.123456+00"],
    );
  });
});
