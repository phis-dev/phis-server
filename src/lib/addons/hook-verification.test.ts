import { createHash, createHmac } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const state = vi.hoisted(() => ({
  secret: "hook-secret" as string | null,
  secretUnavailable: false,
  claimReceipt: null as string | null,
  claimCalls: [] as Array<[string, string]>,
  attemptCalls: [] as Array<Record<string, unknown>>,
  attemptAnswer: { outcome: "claimed", token: "token-1" } as Record<string, unknown>,
}));

vi.mock("@/lib/secrets/resolver", () => ({
  resolvePhiSecret: async () => {
    if (state.secretUnavailable) throw new Error("secret store unavailable");
    return state.secret;
  },
}));
vi.mock("@/db/addon-hook-deliveries", () => ({
  claimPhisAddonHookDelivery: async (addonId: string, deliveryId: string) => {
    state.claimCalls.push([addonId, deliveryId]);
    return state.claimReceipt;
  },
  claimPhisAddonHookDeliveryAttempt: async (input: Record<string, unknown>) => {
    state.attemptCalls.push(input);
    return state.attemptAnswer;
  },
}));

import { verifyPhisAddonHookDelivery } from "./hook-verification";

const body = new TextEncoder().encode('{"action":"created"}');
const deliveryId = "github-delivery-1";
const secret = "hook-secret";

function signature(key = secret) {
  return `sha256=${createHmac("sha256", key).update(body).digest("hex")}`;
}

function verify(options: { signature?: string; includeDeliveryId?: boolean; declared?: boolean; retry?: boolean } = {}) {
  const headers = new Headers({ "x-github-signature-256": options.signature ?? signature() });
  if (options.includeDeliveryId !== false) headers.set("x-github-delivery", deliveryId);
  return verifyPhisAddonHookDelivery({
    addonId: "@acme/github",
    hookId: "webhook",
    timeoutMs: 15_000,
    siteId: 3,
    siteKey: "demo",
    descriptor: {
      secret: "webhook-secret",
      header: "x-github-signature-256",
      prefix: "sha256=",
      ...(options.includeDeliveryId === false ? {} : { deliveryIdHeader: "x-github-delivery" }),
      ...(options.retry ? { deliveryRetry: "onFailure" } : {}),
    } as never,
    declaredSecrets: options.declared === false ? [] : [{ name: "webhook-secret", scope: "site" }] as never,
    headers,
    body,
  });
}

beforeEach(() => {
  state.secret = secret;
  state.secretUnavailable = false;
  state.claimReceipt = "2026-12-12 20:00:00.123456+00";
  state.claimCalls = [];
  state.attemptCalls = [];
  state.attemptAnswer = { outcome: "claimed", token: "token-1" };
});

describe("verified hook claims", () => {
  it("returns the exact database receipt with a valid signature and delivery id", async () => {
    await expect(verify()).resolves.toEqual({
      outcome: "verified",
      claim: { kind: "once", deliveryId, receivedAt: "2026-12-12 20:00:00.123456+00" },
    });
    expect(state.claimCalls).toEqual([["@acme/github", deliveryId]]);
  });

  it("reports an existing claim as a duplicate", async () => {
    state.claimReceipt = null;

    await expect(verify()).resolves.toEqual({ outcome: "duplicate" });
    expect(state.claimCalls).toEqual([["@acme/github", deliveryId]]);
  });

  it("rejects an invalid signature without attempting a claim", async () => {
    await expect(verify({ signature: signature("wrong-secret") })).resolves.toMatchObject({ outcome: "rejected" });
    expect(state.claimCalls).toEqual([]);
  });

  it("reports an undeclared or unavailable Site secret without claiming", async () => {
    await expect(verify({ declared: false })).resolves.toMatchObject({ outcome: "unavailable" });
    state.secret = null;
    await expect(verify()).resolves.toMatchObject({ outcome: "unavailable" });
    state.secretUnavailable = true;
    await expect(verify()).resolves.toMatchObject({ outcome: "unavailable" });
    expect(state.claimCalls).toEqual([]);
  });

  it("verifies a hook without a delivery-id header and does not create a claim", async () => {
    await expect(verify({ includeDeliveryId: false })).resolves.toEqual({ outcome: "verified" });
    expect(state.claimCalls).toEqual([]);
  });

  it("claims an attempt bound to Site, hook and body digest for deliveryRetry onFailure", async () => {
    await expect(verify({ retry: true })).resolves.toEqual({
      outcome: "verified",
      claim: { kind: "attempt", deliveryId, token: "token-1" },
    });
    expect(state.claimCalls).toEqual([]);
    expect(state.attemptCalls).toEqual([{
      addonId: "@acme/github",
      deliveryId,
      siteId: 3,
      hookId: "webhook",
      bodySha256: createHash("sha256").update(body).digest(),
      leaseMs: 75_000,
    }]);
  });

  it.each([
    { outcome: "duplicate" },
    { outcome: "running", retryAfterSeconds: 12 },
    { outcome: "mismatch" },
  ])("passes the attempt store's answer $outcome through", async (answer) => {
    state.attemptAnswer = answer;
    await expect(verify({ retry: true })).resolves.toEqual(answer);
  });

  it("checks the signature before every attempt claim", async () => {
    await expect(verify({ retry: true, signature: signature("wrong-secret") })).resolves.toMatchObject({ outcome: "rejected" });
    expect(state.attemptCalls).toEqual([]);
  });
});
