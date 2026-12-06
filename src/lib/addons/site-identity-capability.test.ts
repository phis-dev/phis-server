import { beforeEach, describe, expect, it, vi } from "vitest";

const store = vi.hoisted(() => ({ ensure: vi.fn(), sign: vi.fn() }));
vi.mock("@/db/site-identity.mts", () => ({
  ensurePhisSiteIdentityWithDb: (...args: unknown[]) => store.ensure(...args),
  signWithPhisSiteIdentityWithDb: (...args: unknown[]) => store.sign(...args),
}));
vi.mock("@/lib/db", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/db")>()),
  getPool: () => ({}),
}));

import { PHIS_CORE_CAPABILITIES } from "@phis/contracts/addon";

import { buildPhisAddonCapabilities } from "./capabilities.ts";
import { buildPhisAddonSiteIdentityCapability, PhisAddonSiteIdentityError } from "./site-identity-capability.ts";

const manifest = (required: string[]) => ({ addonId: "@acme/crm", requiredCoreCapabilities: required, roles: [] }) as never;

describe("site-identity:v1", () => {
  beforeEach(() => {
    store.ensure.mockResolvedValue({ siteUuid: "u" });
    store.sign.mockResolvedValue({ signature: "s", kid: "k", signedAt: "t" });
  });

  it("is handed only to an Add-on that requires it", () => {
    const without = buildPhisAddonCapabilities({ manifest: manifest([PHIS_CORE_CAPABILITIES.cdn]), manifestDigest: "d", siteId: 3, siteKey: "s", actorUserId: null });
    expect(without.siteIdentity).toBeUndefined();
    const withIt = buildPhisAddonCapabilities({ manifest: manifest([PHIS_CORE_CAPABILITIES.siteIdentity]), manifestDigest: "d", siteId: 3, siteKey: "s", actorUserId: null });
    expect(Object.keys(withIt.siteIdentity!).sort()).toEqual(["read", "sign"]);
  });

  it("signs under the manifest's Add-on id and the bound Site, whatever the call carries", async () => {
    const capability = buildPhisAddonSiteIdentityCapability({ addonId: "@acme/crm", siteId: 3 });
    await capability.sign({ purpose: "licence.activate", payload: "x", addonId: "@other/crm", siteId: 9 } as never);
    expect(store.sign).toHaveBeenCalledWith({}, { siteId: 3, addonId: "@acme/crm", purpose: "licence.activate", payload: "x" }, expect.any(Function));
    await capability.read();
    expect(store.ensure).toHaveBeenCalledWith({}, 3, expect.any(Function));
  });

  it("refuses every call from an unverified hook and lets a verified one through", async () => {
    const refused = buildPhisAddonCapabilities({ manifest: manifest([PHIS_CORE_CAPABILITIES.siteIdentity]), manifestDigest: "d", siteId: 3, siteKey: "s", actorUserId: null, unauthenticated: true });
    await expect(refused.siteIdentity!.read()).rejects.toBeInstanceOf(PhisAddonSiteIdentityError);
    await expect(refused.siteIdentity!.sign({ purpose: "a", payload: "x" })).rejects.toBeInstanceOf(PhisAddonSiteIdentityError);
    expect(store.ensure).not.toHaveBeenCalled();
    expect(store.sign).not.toHaveBeenCalled();
    const verified = buildPhisAddonCapabilities({ manifest: manifest([PHIS_CORE_CAPABILITIES.siteIdentity]), manifestDigest: "d", siteId: 3, siteKey: "s", actorUserId: null, unauthenticated: true, systemAuthority: true });
    await expect(verified.siteIdentity!.sign({ purpose: "a", payload: "x" })).resolves.toEqual({ signature: "s", kid: "k", signedAt: "t" });
  });
});
