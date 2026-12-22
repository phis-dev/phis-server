import { describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ connect: vi.fn() }));

vi.mock("@/lib/db", () => ({ getPool: () => ({ connect: mocks.connect }) }));

import { withPhisAddonEventDeliveryLock } from "./addon-events";

describe("the event delivery lock", () => {
  it("holds only a few connections at once, so that handlers find one", async () => {
    mocks.connect.mockImplementation(async () => ({ query: async () => ({ rows: [{ locked: true }] }), release: () => {} }));
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const drains = [1, 2, 3, 4].map((siteId) => withPhisAddonEventDeliveryLock("@unit/lock", siteId, () => held));
    const body = vi.fn(async () => "ran");
    await expect(withPhisAddonEventDeliveryLock("@unit/lock", 5, body)).resolves.toBeNull();
    expect(body).not.toHaveBeenCalled();
    expect(mocks.connect).toHaveBeenCalledTimes(4);
    release();
    await Promise.all(drains);
    await expect(withPhisAddonEventDeliveryLock("@unit/lock", 5, body)).resolves.toBe("ran");
  });
});

describe("a handler Core stopped waiting for", () => {
  it("keeps its lock until it settles, without keeping the caller", async () => {
    const release = vi.fn();
    mocks.connect.mockImplementation(async () => ({ query: async () => ({ rows: [{ locked: true }] }), release }));
    let settle!: () => void;
    const running = new Promise<void>((resolve) => { settle = resolve; });
    await expect(withPhisAddonEventDeliveryLock("@unit/lock", 1, async (holdUntil) => {
      holdUntil(running);
      return "failed";
    })).resolves.toBe("failed");
    expect(release).not.toHaveBeenCalled();
    settle();
    await vi.waitFor(() => expect(release).toHaveBeenCalledOnce());
  });
});
