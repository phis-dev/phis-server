import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PhisAddonEventContext, PhisAddonManifestV1 } from "./contract.ts";
import { deliverPhisAddonEvents } from "./event-delivery.ts";
import { digestPhisAddonManifest } from "./manifest.ts";

const state = vi.hoisted(() => ({
  entry: null as unknown, pending: [] as unknown[], handler: vi.fn(), delivered: vi.fn(), failed: vi.fn(),
  build: vi.fn(() => ({})), active: true, lockHeld: false,
}));
vi.mock("./installed.ts", () => ({ getPhisAddonInstalledManifest: () => ({ "@test/consumer": state.entry }), readPhisAddonServability: () => "ok" }));
vi.mock("./registry-state.ts", () => ({ verifyPhisAddonRegistryState: async () => state.active ? "ready" : "hidden" }));
vi.mock("./capabilities.ts", () => ({ buildPhisAddonCapabilities: (...args: unknown[]) => state.build(...args as []) }));
vi.mock("@/db/sites", () => ({ getSiteIdentityById: async () => ({ id: 1, key: "demo", timeZone: "Europe/Zurich" }) }));
vi.mock("@/db/addon-events", () => ({ listPendingPhisAddonEvents: async ({ heldLines = [] }: { heldLines?: string[] }) => state.pending.filter((row) => !heldLines.includes((row as { line: string }).line)), markPhisAddonEventDelivered: (id: string) => {
    state.pending = state.pending.filter((row) => (row as { id: string }).id !== id);
    state.delivered(id);
  },
  markPhisAddonEventFailed: (...args: unknown[]) => state.failed(...args), listPhisAddonEventAddonIds: async () => [],
  withPhisAddonEventDeliveryLock: async (_addonId: string, _siteId: number, body: (holdUntil: () => void) => Promise<unknown>) => state.lockHeld ? null : body(() => undefined) }));
vi.mock("@/lib/log", () => ({ logRuntimeEvent: vi.fn() }));

describe("owner Payment outbox delivery", () => {
  beforeEach(() => {
    const manifest: PhisAddonManifestV1 = { manifestVersion: 1, addonId: "@test/consumer", name: "Consumer", packageName: "@test/consumer", packageVersion: "0.1.0", serverAbi: "^1",
      capabilities: [], serviceProviders: [], requiredCoreCapabilities: ["@phis/server/payments:v1"], apiRoutes: [], hooks: [], jobs: [], schema: null, migrationVersion: 0,
      eventHandlers: [{ id: "payment", event: "payment.changed", handler: "changed" }, { id: "thread", event: "thread.status.changed", handler: "changed" }, { id: "asset", event: "asset.changed", handler: "changed" }] };
    state.entry = { flags: 1, manifest, manifestDigest: digestPhisAddonManifest(manifest), load: async () => ({ phisAddon: { manifest, eventHandlers: { changed: state.handler } } }) };
    state.pending = [{ id: "receipt-1", siteId: 1, addonId: manifest.addonId, event: "payment.changed", subjectKind: "payment", paymentId: "payment-1", threadId: null,
      payload: { reference: "order-1", version: 3, operationId: "operation-1", refundId: null }, attempts: 0, line: "payment:payment-1" }];
    state.active = true; state.lockHeld = false; state.handler.mockReset(); state.build.mockClear(); state.failed.mockClear(); state.delivered.mockClear();
  });
  it("leaves the rows to the drain that holds the lock", async () => {
    state.lockHeld = true;
    expect(await deliverPhisAddonEvents({ addonId: "@test/consumer", siteId: 1 })).toEqual({ delivered: 0, failed: 0 });
    expect(state.handler).not.toHaveBeenCalled(); expect(state.delivered).not.toHaveBeenCalled();
  });
  it("delivers payment facts and its exact event authority, without manufacturing a thread", async () => {
    expect(await deliverPhisAddonEvents({ addonId: "@test/consumer", siteId: 1 })).toEqual({ delivered: 1, failed: 0 });
    const context = state.handler.mock.calls[0]![0] as PhisAddonEventContext;
    expect(context.event).toBe("payment.changed");
    // The Site's zone travels with it, so the handler can say which of the Site's days the payment fell on.
    expect(context.site).toEqual({ id: 1, key: "demo", timeZone: "Europe/Zurich" });
    expect(context.subject).toEqual({ kind: "payment", paymentId: "payment-1", reference: "order-1", version: 3, operationId: "operation-1", refundId: null });
    expect(state.build).toHaveBeenCalledWith(expect.objectContaining({ paymentAuthority: { kind: "event", id: "payment.changed" }, signal: context.signal }));
    expect(state.delivered).toHaveBeenCalledWith("receipt-1");
  });
  it("retains failed and inactive consumer delivery for a later retry", async () => {
    state.handler.mockRejectedValueOnce(new Error("Consumer fulfilment unavailable"));
    expect(await deliverPhisAddonEvents({ addonId: "@test/consumer", siteId: 1 })).toEqual({ delivered: 0, failed: 1 });
    expect(state.delivered).not.toHaveBeenCalled(); expect(state.failed).toHaveBeenCalledWith("receipt-1", "Consumer fulfilment unavailable");
    state.active = false;
    await deliverPhisAddonEvents({ addonId: "@test/consumer", siteId: 1 }); expect(state.handler).toHaveBeenCalledOnce();
    state.active = true;
    expect(await deliverPhisAddonEvents({ addonId: "@test/consumer", siteId: 1 })).toEqual({ delivered: 1, failed: 0 });
  });
  it("delivers asset.changed with its typed subject, to a handler that runs verified and without an actor", async () => {
    state.pending = [{ id: "asset-receipt", event: "asset.changed", subjectKind: "asset", paymentId: null, threadId: null,
      payload: { table: "offering", ownerId: "7", slot: "package" }, attempts: 0 }];
    expect(await deliverPhisAddonEvents({ addonId: "@test/consumer", siteId: 1 })).toEqual({ delivered: 1, failed: 0 });
    const context = state.handler.mock.calls[0]![0] as PhisAddonEventContext;
    expect(context.subject).toEqual({ kind: "asset", table: "offering", ownerId: "7", slot: "package" });
    // The capabilities are built as for any event: system authority, no actor, and never as an unverified hook.
    expect(state.build).toHaveBeenCalledWith(expect.objectContaining({ actorUserId: null, systemAuthority: true }));
    expect((state.build.mock.calls[0] as unknown[])[0]).not.toHaveProperty("unauthenticated", true);
    state.pending = [{ id: "bad", event: "asset.changed", subjectKind: "thread", paymentId: null, threadId: null, payload: {}, attempts: 0 }];
    expect((await deliverPhisAddonEvents({ addonId: "@test/consumer", siteId: 1 })).failed).toBe(1);
  });
  it("delivers what was written while it was delivering, under the same lock", async () => {
    const event = (id: string) => ({ id, event: "thread.status.changed", subjectKind: "thread", paymentId: null, threadId: 42, payload: {}, attempts: 0 });
    state.pending = [event("first")];
    state.handler.mockImplementationOnce(() => {
      state.pending = [...state.pending, event("second")];
    });
    expect(await deliverPhisAddonEvents({ addonId: "@test/consumer", siteId: 1 })).toEqual({ delivered: 2, failed: 0 });
    expect(state.handler).toHaveBeenCalledTimes(2);
  });
  it("keeps thread events on the thread subject", async () => {
    state.pending = [{ id: "thread-receipt", event: "thread.status.changed", subjectKind: "thread", paymentId: null, threadId: 42, payload: {}, attempts: 0 }];
    await deliverPhisAddonEvents({ addonId: "@test/consumer", siteId: 1 });
    expect(state.handler.mock.calls[0]![0].subject).toEqual({ kind: "thread", threadId: 42, messageId: null });
  });
  describe("order", () => {
    const row = (id: string, line: string) => ({ id, line, siteId: 1, addonId: "@test/consumer", event: "thread.status.changed", subjectKind: "thread", threadId: Number(id), payload: {}, attempts: 0 });
    const tried = () => state.handler.mock.calls.map(([context]) => (context as PhisAddonEventContext).deliveryId);
    const deliver = (maxFailures?: number) => deliverPhisAddonEvents({ addonId: "@test/consumer", siteId: 1, ...(maxFailures ? { maxFailures } : {}) });
    const failing = (...ids: string[]) => state.handler.mockImplementation(async (context: PhisAddonEventContext) => {
      if (ids.includes(context.deliveryId)) throw new Error("No such subscription");
    });

    it("holds what follows a failed event on its own line and delivers the others", async () => {
      state.pending = [row("1", "a"), row("2", "b"), row("3", "a"), row("4", "b")];
      failing("1");
      expect(await deliver()).toEqual({ delivered: 2, failed: 1 });
      expect(tried()).toEqual(["1", "2", "4"]);
      expect(state.pending.map((entry) => (entry as { id: string }).id)).toEqual(["1", "3"]);
      // Once the cause is gone the line goes on where it stopped, in order.
      state.handler.mockReset();
      expect(await deliver()).toEqual({ delivered: 2, failed: 0 });
      expect(tried()).toEqual(["1", "3"]);
    });

    it("ends a drain after as many failures as it may have", async () => {
      state.pending = ["1", "2", "3", "4"].map((id) => row(id, id));
      failing("1", "2", "3", "4");
      expect(await deliver(2)).toEqual({ delivered: 0, failed: 2 });
      expect(tried()).toEqual(["1", "2"]);
    });

    it("ends a drain at a handler that does not finish", async () => {
      vi.useFakeTimers();
      try {
        state.pending = [row("1", "a"), row("2", "b")];
        state.handler.mockImplementation(() => new Promise(() => undefined));
        const result = deliver();
        await vi.advanceTimersByTimeAsync(15_000);
        expect(await result).toEqual({ delivered: 0, failed: 1 });
        expect(tried()).toEqual(["1"]);
      } finally {
        vi.useRealTimers();
      }
    });
  });
});
