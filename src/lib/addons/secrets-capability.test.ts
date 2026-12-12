import { beforeEach, describe, expect, it, vi } from "vitest";

import { PhisAddonSecretFieldFlag, isPhisSecretInstanceError, type PhisAddonSecretKind } from "@phis/contracts/addon";

const mocks = vi.hoisted(() => ({
  resolve: vi.fn(),
  sealed: vi.fn(),
  touch: vi.fn(),
  bind: vi.fn(),
  list: vi.fn(),
}));

vi.mock("@/lib/secrets/resolver", () => ({ resolvePhiSecret: mocks.resolve, requirePhiSecretKeyring: () => { throw new Error("not in tests"); } }));
vi.mock("@/lib/db", () => ({ getPool: () => ({}) }));
vi.mock("./installed.ts", () => ({ getPhisAddonInstalledManifest: () => ({}) }));
vi.mock("@/db/server-secret-instances.mts", () => ({
  readPhisSecretInstanceSealedWithDb: mocks.sealed,
  touchPhisSecretInstanceReadWithDb: mocks.touch,
  setPhisSecretInstanceBindingWithDb: mocks.bind,
  listPhisSecretInstancesForAddonWithDb: mocks.list,
}));

import { encryptPhiSecret, type PhiSecretKeyring } from "@/lib/secrets/crypto";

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
  const build = (secrets: typeof declared | undefined) => buildPhisAddonSecretsCapability({
    addonId: "@phis/github", siteId: 1, siteKey: "acme", manifest: { secrets: secrets ? [...secrets] : undefined }, ownerKind: () => null,
  });
  const secrets = build(declared);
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
    await expect(build(undefined).read("token")).rejects.toThrow(/does not declare/);
    expect(mocks.resolve).not.toHaveBeenCalled();
  });

  it("refuses a scope it does not know", async () => {
    await expect(secrets.read("token", "global" as never)).rejects.toThrow(/scope/);
    expect(mocks.resolve).not.toHaveBeenCalled();
  });
});

describe("secret instances through the capability", () => {
  const id = "0b6f3a52-6a7f-4b38-9c43-2c1b9d3c1e11";
  const kind: PhisAddonSecretKind = {
    key: "smtp.relay", label: "SMTP relay", description: "From the relay provider.", flags: 0,
    fields: [
      { name: "username", label: "User", flags: PhisAddonSecretFieldFlag.Public },
      { name: "password", label: "Password", flags: 0 },
      { name: "clientCert", label: "Client certificate", flags: PhisAddonSecretFieldFlag.Optional | PhisAddonSecretFieldFlag.Multiline },
    ],
  };
  const keyring: PhiSecretKeyring = { current: { keyHex: "e".repeat(64), version: 2 }, previous: [] };
  const reference = (field: string, addonId = "@acme/mail") => `site:acme:addon:${addonId}:i.${id.replaceAll("-", "")}.${field}`;
  const sealedRow = (field: string, value: string, sealedAt = reference(field)) => {
    const record = encryptPhiSecret(value, keyring.current, sealedAt);
    return { reference: reference(field), keyVersion: record.keyVersion, ciphertext: record.ciphertext, iv: record.iv, authTag: record.authTag };
  };
  const capability = (manifest: Parameters<typeof buildPhisAddonSecretsCapability>[0]["manifest"] = { secretKinds: [kind] }) => buildPhisAddonSecretsCapability({
    addonId: "@acme/mail", siteId: 7, siteKey: "acme", manifest, ownerKind: (_owner, key) => (key === kind.key ? kind : null), keyring: () => keyring,
  });

  beforeEach(() => {
    for (const mock of [mocks.sealed, mocks.touch, mocks.bind, mocks.list]) mock.mockReset();
  });

  it("answers missing for what the reader cannot read, after one statement", async () => {
    mocks.sealed.mockResolvedValue(null);
    expect(await capability().readInstance({ kind: kind.key, id })).toEqual({ state: "missing" });
    expect(mocks.sealed).toHaveBeenCalledTimes(1);
    expect(mocks.sealed.mock.calls[0]![1]).toMatchObject({ siteId: 7, addonId: "@acme/mail", kind: kind.key, ownsKind: true, usedFrom: [] });
    expect(mocks.touch).not.toHaveBeenCalled();
  });

  it("throws invalid for a kind the manifest declares neither as its own nor as a use", async () => {
    const error = await capability().readInstance({ kind: "registrar.ionos", id }).catch((thrown: unknown) => thrown);
    expect(isPhisSecretInstanceError(error) && error.code).toBe("invalid");
    expect(mocks.sealed).not.toHaveBeenCalled();
    // Declared as a use of another Add-on's kind: the reader may be granted it.
    mocks.sealed.mockResolvedValue(null);
    await capability({ secretUses: [{ from: "@acme/domains", kind: "registrar.ionos" }] }).readInstance({ kind: "registrar.ionos", id });
    expect(mocks.sealed.mock.calls[0]![1]).toMatchObject({ ownsKind: false, usedFrom: ["@acme/domains"] });
  });

  it("answers withdrawn with its version, nothing else", async () => {
    mocks.sealed.mockResolvedValue({ addonId: "@acme/mail", version: 3, withdrawn: true, publicFields: {}, rows: [] });
    expect(await capability().readInstance({ kind: kind.key, id })).toEqual({ state: "withdrawn", version: 3 });
  });

  it("hands out the whole set, public and secret by declared name, frozen, and notes the read", async () => {
    mocks.sealed.mockResolvedValue({
      addonId: "@acme/mail", version: 2, withdrawn: false, publicFields: { username: "relay-user" },
      rows: [sealedRow("password", "hunter2"), sealedRow("clientcert", "-----BEGIN-----\nabc")],
    });
    const read = await capability().readInstance({ kind: kind.key, id: id.toUpperCase() });
    expect(read).toEqual({ state: "active", version: 2, fields: { username: "relay-user", password: "hunter2", clientCert: "-----BEGIN-----\nabc" } });
    expect(Object.isFrozen(read)).toBe(true);
    expect(read.state === "active" && Object.isFrozen(read.fields)).toBe(true);
    expect(mocks.touch).toHaveBeenCalledWith({}, 7, id);
  });

  it("decrypts on every read and keeps nothing", async () => {
    mocks.sealed.mockResolvedValue({ addonId: "@acme/mail", version: 1, withdrawn: false, publicFields: { username: "u" }, rows: [sealedRow("password", "one")] });
    const first = await capability().readInstance({ kind: kind.key, id });
    mocks.sealed.mockResolvedValue({ addonId: "@acme/mail", version: 2, withdrawn: false, publicFields: { username: "u" }, rows: [sealedRow("password", "two")] });
    const second = await capability().readInstance({ kind: kind.key, id });
    expect(first.state === "active" && first.fields.password).toBe("one");
    expect(second.state === "active" && second.fields.password).toBe("two");
    expect(mocks.sealed).toHaveBeenCalledTimes(2);
  });

  it("throws unreadable, never missing, for a value moved from another place, and says nothing of it", async () => {
    mocks.sealed.mockResolvedValue({
      addonId: "@acme/mail", version: 4, withdrawn: false, publicFields: { username: "u" },
      // The password's ciphertext was sealed for another instance's row and copied here.
      rows: [sealedRow("password", "canary-value-xyz", "site:acme:addon:@acme/mail:i.ffffffffffffffffffffffffffffffff.password")],
    });
    const error = await capability().readInstance({ kind: kind.key, id }).catch((thrown: unknown) => thrown);
    expect(isPhisSecretInstanceError(error) && error.code).toBe("unreadable");
    expect(String((error as Error).message)).not.toContain("canary");
    expect(String((error as Error).message)).toContain("version 4");
    expect(mocks.touch).not.toHaveBeenCalled();
  });

  it("throws unreadable where a required secret field has no row", async () => {
    mocks.sealed.mockResolvedValue({ addonId: "@acme/mail", version: 1, withdrawn: false, publicFields: { username: "u" }, rows: [] });
    const error = await capability().readInstance({ kind: kind.key, id }).catch((thrown: unknown) => thrown);
    expect(isPhisSecretInstanceError(error) && error.code).toBe("unreadable");
  });

  it("binds and releases what it can read, and refuses what it cannot", async () => {
    mocks.bind.mockResolvedValue(true);
    await capability().bindInstance({ kind: kind.key, id }, "  Profile Main relay ");
    expect(mocks.bind.mock.calls[0]!.slice(2)).toEqual([id, "Profile Main relay"]);
    await capability().releaseInstance({ kind: kind.key, id });
    expect(mocks.bind.mock.calls[1]!.slice(2)).toEqual([id, null]);
    mocks.bind.mockResolvedValue(false);
    const error = await capability().bindInstance({ kind: kind.key, id }, "x").catch((thrown: unknown) => thrown);
    expect(isPhisSecretInstanceError(error) && error.code).toBe("not_found");
    const tooLong = await capability().bindInstance({ kind: kind.key, id }, "x".repeat(161)).catch((thrown: unknown) => thrown);
    expect(isPhisSecretInstanceError(tooLong) && tooLong.code).toBe("invalid");
  });

  it("lists its own kinds and its uses", async () => {
    mocks.list.mockResolvedValue([]);
    await capability({ secretKinds: [kind], secretUses: [{ from: "@acme/domains", kind: "registrar.ionos" }] }).listInstances({ kind: kind.key });
    expect(mocks.list.mock.calls[0]![1]).toEqual({
      siteId: 7, addonId: "@acme/mail", ownKinds: [kind.key], uses: [{ from: "@acme/domains", kind: "registrar.ionos" }], kind: kind.key,
    });
  });
});
