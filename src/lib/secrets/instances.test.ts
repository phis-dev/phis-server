import { describe, expect, it } from "vitest";

import {
  PHIS_ADDON_EVENTS,
  PHIS_CORE_CAPABILITIES,
  PhisAddonInstallationFlag,
  PhisAddonSecretFieldFlag,
  PhisAddonSecretKindFlag,
  isPhisSecretInstanceError,
  type PhisAddonSecretKind,
} from "@phis/contracts/addon";
import { PHI_CORE_ROLE_PROVIDER_ID, PhiBaseRole } from "@phis/contracts/access";

import {
  isPhisSecretSiteAdmin,
  listPhisSecretInstanceListenersOf,
  mayGrantPhisSecretKind,
  mayManagePhisSecretKind,
  readPhisSecretInstanceId,
  readPhisSecretInstanceValues,
  type PhisSecretInstanceActor,
} from "./instances";

const ADDON = "@acme/domains";
const kind = (flags = 0, fields?: PhisAddonSecretKind["fields"]): PhisAddonSecretKind => ({
  key: "registrar.ionos", label: "IONOS", description: "From the IONOS developer portal.", flags,
  fields: fields ?? [
    { name: "prefix", label: "Public prefix", flags: PhisAddonSecretFieldFlag.Public },
    { name: "apiKey", label: "API key", flags: 0, maxLength: 16 },
    { name: "note", label: "Note", flags: PhisAddonSecretFieldFlag.Optional },
    { name: "pem", label: "PEM", flags: PhisAddonSecretFieldFlag.Optional | PhisAddonSecretFieldFlag.Multiline },
  ],
});

const user = (roleFlags: number, levels: { ladder: string; level: number }[] = []): PhisSecretInstanceActor => ({
  kind: "user",
  userId: 5,
  subject: {
    roleClaims: roleFlags ? [{ providerId: PHI_CORE_ROLE_PROVIDER_ID, flags: roleFlags }] as never : [],
    levelClaims: levels.map((entry) => ({ ladder: entry.ladder, level: entry.level, duties: 0 })) as never,
  },
});

const admin = user(PhiBaseRole.Admin);
const operator: PhisSecretInstanceActor = { kind: "operator" };
const manager = user(PhiBaseRole.Maintainer, [{ ladder: ADDON, level: 15 }]);
const editor = user(PhiBaseRole.Maintainer, [{ ladder: ADDON, level: 7 }]);
const otherManager = user(PhiBaseRole.Maintainer, [{ ladder: "@acme/other", level: 15 }]);
const maintainer = user(PhiBaseRole.Maintainer);
const customer = user(0);

describe("who may do what with secret instances", () => {
  const managerKind = kind(PhisAddonSecretKindFlag.ManagerMayManage);
  const adminOnly = kind(0);
  const shareable = kind(PhisAddonSecretKindFlag.Shareable);

  it("gives the Site Admin and the host operator everything, by kind flags for grants", () => {
    for (const actor of [admin, operator]) {
      expect(isPhisSecretSiteAdmin(actor)).toBe(true);
      expect(mayManagePhisSecretKind(actor, ADDON, adminOnly)).toBe(true);
      expect(mayManagePhisSecretKind(actor, ADDON, managerKind)).toBe(true);
      expect(mayGrantPhisSecretKind(actor, shareable)).toBe(true);
      expect(mayGrantPhisSecretKind(actor, adminOnly)).toBe(false);
    }
  });

  it("lets a Manager of the Add-on's own ladder manage a ManagerMayManage kind, and nothing more", () => {
    expect(isPhisSecretSiteAdmin(manager)).toBe(false);
    expect(mayManagePhisSecretKind(manager, ADDON, managerKind)).toBe(true);
    expect(mayManagePhisSecretKind(manager, ADDON, adminOnly)).toBe(false);
    expect(mayGrantPhisSecretKind(manager, kind(PhisAddonSecretKindFlag.ManagerMayManage | PhisAddonSecretKindFlag.Shareable))).toBe(false);
  });

  it("refuses an Editor, a Manager of another ladder, a Maintainer and a customer", () => {
    for (const actor of [editor, otherManager, maintainer, customer]) {
      expect(isPhisSecretSiteAdmin(actor)).toBe(false);
      expect(mayManagePhisSecretKind(actor, ADDON, managerKind)).toBe(false);
      expect(mayGrantPhisSecretKind(actor, shareable)).toBe(false);
    }
  });
});

describe("the values of a create or replace", () => {
  const read = (fields: unknown) => readPhisSecretInstanceValues(kind(), fields);
  const refusal = (fields: unknown) => {
    try {
      read(fields);
    } catch (error) {
      if (isPhisSecretInstanceError(error)) return error;
      throw error;
    }
    throw new Error("not refused");
  };

  it("splits public from secret fields and clears an empty optional field", () => {
    expect(read({ prefix: "pk_live", apiKey: "s3cr3t", note: "", pem: "-----BEGIN-----\nx" })).toEqual({
      publicFields: { prefix: "pk_live" },
      secretFields: [{ name: "apiKey", value: "s3cr3t" }, { name: "pem", value: "-----BEGIN-----\nx" }],
    });
  });

  it("refuses an unknown or missing field, a wrong type, too long a value and a line break where none is allowed", () => {
    expect(refusal({ prefix: "p", apiKey: "k", extra: "x" }).code).toBe("invalid");
    expect(refusal({ prefix: "p" }).message).toMatch(/fields\.apiKey is required/u);
    expect(refusal({ prefix: "p", apiKey: 5 }).message).toMatch(/fields\.apiKey must be text/u);
    expect(refusal({ prefix: "p", apiKey: "x".repeat(17) }).message).toMatch(/longer than 16 bytes/u);
    expect(refusal({ prefix: "p", apiKey: "a\nb" }).message).toMatch(/one line/u);
    expect(refusal("nope").code).toBe("invalid");
    expect(refusal(null).code).toBe("invalid");
  });

  it("names the field and never echoes what was sent", () => {
    const canary = "canary-secret-value-123";
    for (const fields of [
      { prefix: "p", apiKey: `${canary}${"x".repeat(20)}` },
      { prefix: "p", apiKey: `${canary}\n` },
      { prefix: "p", apiKey: "k", [canary]: canary },
      { prefix: `${canary}\u0000`, apiKey: "k" },
    ]) {
      expect(refusal(fields).message).not.toContain("canary");
    }
  });

  it("counts the limit in UTF-8 bytes", () => {
    expect(refusal({ prefix: "p", apiKey: "ä".repeat(9) }).message).toMatch(/16 bytes/u);
    expect(read({ prefix: "p", apiKey: "ä".repeat(8) }).secretFields).toHaveLength(1);
  });
});

describe("instance ids and listeners", () => {
  it("reads a UUID in lowercase and refuses anything else", () => {
    expect(readPhisSecretInstanceId("0B6F3A52-6A7F-4B38-9C43-2C1B9D3C1E11")).toBe("0b6f3a52-6a7f-4b38-9c43-2c1b9d3c1e11");
    for (const bad of ["", "1", "0b6f3a52-6a7f-4b38-9c43-2c1b9d3c1e1", "' OR 1=1 --", 5, null]) {
      expect(readPhisSecretInstanceId(bad)).toBeNull();
    }
  });

  it("writes the event for enabled Add-ons that require secrets:v1 and declare a handler", () => {
    const handler = [{ id: "on", event: PHIS_ADDON_EVENTS.secretInstanceChanged, handler: "on" }];
    expect(listPhisSecretInstanceListenersOf({
      "@acme/a": { flags: PhisAddonInstallationFlag.Enabled, manifest: { requiredCoreCapabilities: [PHIS_CORE_CAPABILITIES.secrets], eventHandlers: handler } },
      "@acme/b": { flags: 0, manifest: { requiredCoreCapabilities: [PHIS_CORE_CAPABILITIES.secrets], eventHandlers: handler } },
      "@acme/c": { flags: PhisAddonInstallationFlag.Enabled, manifest: { requiredCoreCapabilities: [], eventHandlers: handler } },
      "@acme/d": { flags: PhisAddonInstallationFlag.Enabled, manifest: { requiredCoreCapabilities: [PHIS_CORE_CAPABILITIES.secrets], eventHandlers: [] } },
    } as never)).toEqual(["@acme/a"]);
  });
});
