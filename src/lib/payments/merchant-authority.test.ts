import { beforeEach, describe, expect, it, vi } from "vitest";
import { PhiBaseRole } from "@phis/contracts/access";
import type { PhisAddonManifestV1 } from "@phis/contracts/addon";
import type { PhisPaymentMerchantActionPolicy } from "@phis/contracts/payments";
import { authorizesPhisMerchantAction } from "./merchant-authority.ts";
import type { PhisPaymentAuthority } from "./types.ts";

const person = vi.hoisted(() => ({ role: 0, level: 0, read: vi.fn() }));
vi.mock("../addons/levels-capability.ts", () => ({ phisOwnLadderOf: () => undefined, readPhisActingSubject: async () => {
  person.read();
  return { authenticated: true, enabled: true, coreRoleFlags: person.role,
    roleClaims: person.role ? [{ providerId: "@phis/server/core", flags: person.role }] : [],
    levelClaims: person.level ? [{ ladder: "@test/shop", level: person.level, duties: 0 }] : [] };
} }));

const manifest = { addonId: "@test/shop", jobs: [{ id: "settle" }], eventHandlers: [{ event: "payment.changed" }] } as unknown as PhisAddonManifestV1;
const empty: PhisPaymentMerchantActionPolicy = { requires: [], jobs: [], events: [] };
const manager: PhisPaymentMerchantActionPolicy = { requires: [{ ladder: "@test/shop", minLevel: "manager" }], jobs: ["settle"], events: ["payment.changed"] };
const request: PhisPaymentAuthority = { kind: "request", operator: false, actorUserId: 7 };
const ask = (policy: PhisPaymentMerchantActionPolicy, authority: PhisPaymentAuthority) =>
  authorizesPhisMerchantAction({ siteId: 1, manifest, authority }, policy);

describe("who may take a merchant action under a stated policy", () => {
  beforeEach(() => { person.role = 0; person.level = 0; person.read.mockClear(); });

  it.each([
    // who, Core role, level on the consumer's ladder, admitted under an empty policy, under `manager`
    ["the Site Admin", PhiBaseRole.Admin, 0, true, true],
    ["a Maintainer", PhiBaseRole.Maintainer, 0, false, false],
    ["a member holding the named level", 0, 15, false, true],
    ["a member below it", 0, 7, false, false],
    ["a member without a level", 0, 0, false, false],
  ] as const)("judges %s", async (_who, role, level, underEmpty, underManager) => {
    person.role = role; person.level = level;
    expect(await ask(empty, request)).toBe(underEmpty);
    expect(await ask(manager, request)).toBe(underManager);
  });

  it.each([
    ["the operator", { kind: "request", operator: true, actorUserId: null }, true, true],
    ["nobody signed in", { kind: "request", operator: false, actorUserId: null }, false, false],
    ["a listed job", { kind: "job", id: "settle" }, false, true],
    ["a job the manifest does not declare", { kind: "job", id: "other" }, false, false],
    ["a listed event handler", { kind: "event", id: "payment.changed" }, false, true],
    ["a verified hook", { kind: "hook" }, false, false],
  ] as const)("judges %s without reading a person", async (_who, authority, underEmpty, underManager) => {
    expect(await ask(empty, authority)).toBe(underEmpty);
    expect(await ask(manager, authority)).toBe(underManager);
    expect(person.read).not.toHaveBeenCalled();
  });
});
