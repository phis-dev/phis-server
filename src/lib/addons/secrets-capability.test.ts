import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ resolve: vi.fn() }));

vi.mock("@/lib/secrets/resolver", () => ({ resolvePhiSecret: mocks.resolve }));

import { buildPhisAddonSecretsCapability } from "./secrets-capability";

/**
 * Which secret a read names. The two an operator can set are distinct records, and a read must name
 * exactly the one it asked for -- never the other in its place.
 */
describe("secrets capability", () => {
  const declared = [
    { name: "token", scope: "site", description: "The Site's GitHub token.", flags: 1 },
    { name: "app-private-key", scope: "addon", description: "The GitHub App's private key.", flags: 1 },
  ] as const;
  const secrets = buildPhisAddonSecretsCapability({ addonId: "@phis/github", siteKey: "acme", declared });
  const owner = { kind: "addon", addonId: "@phis/github" };

  beforeEach(() => {
    mocks.resolve.mockReset();
  });

  it("reads the Site's own secret by default", async () => {
    mocks.resolve.mockResolvedValue("site-value");
    expect(await secrets.read("token")).toBe("site-value");
    expect(mocks.resolve).toHaveBeenCalledWith(owner, "site:acme:addon:@phis/github:token");
  });

  it("reads the secret shared by every Site when asked for it", async () => {
    mocks.resolve.mockResolvedValue("shared-value");
    expect(await secrets.read("app-private-key", "addon")).toBe("shared-value");
    expect(mocks.resolve).toHaveBeenCalledWith(owner, "addon:@phis/github:app-private-key");
  });

  it("answers a missing Site secret with null, not with the shared one", async () => {
    mocks.resolve.mockResolvedValue(null);
    expect(await secrets.read("token", "site")).toBeNull();
    expect(mocks.resolve).toHaveBeenCalledTimes(1);
  });

  it("refuses a name or a scope the manifest does not declare, and every name without a declaration", async () => {
    await expect(secrets.read("webhook-secret")).rejects.toThrow(/does not declare/);
    await expect(secrets.read("token", "addon")).rejects.toThrow(/does not declare/);
    await expect(secrets.read("app-private-key", "site")).rejects.toThrow(/does not declare/);
    const undeclared = buildPhisAddonSecretsCapability({ addonId: "@phis/github", siteKey: "acme", declared: undefined });
    await expect(undeclared.read("token")).rejects.toThrow(/does not declare/);
    expect(mocks.resolve).not.toHaveBeenCalled();
  });

  it("refuses a scope it does not know", async () => {
    await expect(secrets.read("token", "global" as never)).rejects.toThrow(/scope/);
    expect(mocks.resolve).not.toHaveBeenCalled();
  });
});
