import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import {
  parseSiteAuthConfiguration,
  parseSiteAuthPasswordPolicy,
  parseSiteAuthRecoveryPolicy,
  parseSiteAuthSessionPolicy,
} from "@/db/site-auth";

const policy = {
  registrationMode: "automatic",
  existingAccountLinking: "verified-email-confirm",
  allowPrivilegedAutoLink: false,
  passwordPolicy: {},
  factorPolicy: { rules: [] },
  recoveryPolicy: {},
  sessionPolicy: {},
  allowedCallbackOrigins: [],
};

describe("Site Auth JSON configuration", () => {
  it("normalizes policy, methods, and provider installations from one document", () => {
    const config = parseSiteAuthConfiguration(7, {
      policy,
      providers: [{
        installationKey: "google",
        providerKey: "google",
        issuer: "https://accounts.google.com",
        clientId: "client-id",
        secretReference: "site:skeleton:google",
        config: { hostedDomains: ["example.com"] },
        enabled: true,
      }],
      methods: [{
        methodKey: "google",
        stage: "primary",
        installationKey: "google",
        enabled: true,
        sortOrder: 20,
        presentation: { label: "Google" },
      }],
    });

    expect(config.providers[0]?.installationKey).toBe("google");
    expect(config.methods[0]?.providerInstallationKey).toBe("google");
    expect(config.policy.registrationMode).toBe("automatic");
  });

  it("rejects a method that points to an unknown provider installation", () => {
    expect(() => parseSiteAuthConfiguration(7, {
      policy,
      providers: [],
      methods: [{
        methodKey: "google",
        stage: "primary",
        installationKey: "missing",
        enabled: true,
        sortOrder: 20,
        presentation: {},
      }],
    })).toThrow("Unknown Auth provider installation missing");
  });

  it("rejects duplicate method/stage entries", () => {
    const method = {
      methodKey: "password",
      stage: "primary",
      installationKey: null,
      enabled: true,
      sortOrder: 10,
      presentation: {},
    };
    expect(() => parseSiteAuthConfiguration(7, {
      policy,
      providers: [],
      methods: [method, method],
    })).toThrow("Duplicate Auth method/stage");
  });

  const read = (factorPolicy: unknown) =>
    parseSiteAuthConfiguration(7, { policy: { ...policy, factorPolicy }, providers: [], methods: [] }).policy.factorPolicy;
  const rule = { audienceFlags: 1, requirement: "strong-second-factor", interim: null, graceUntil: null };
  const date = "2027-02-01T00:00:00.000Z";

  it("reads one rule per audience as stored", () => {
    const rules = [
      { ...rule, interim: "second-factor", graceUntil: date },
      { audienceFlags: 2, requirement: "second-factor", interim: null, graceUntil: null },
    ];
    expect(read({ rules })).toEqual({ rules });
    expect(read({ rules: [{ ...rule, audienceFlags: 3 }] })).toEqual({ rules: [{ ...rule, audienceFlags: 3 }] });
  });

  it.each([
    ["the old shape", { requirement: "second-factor", graceUntil: null, audienceFlags: 1 }],
    ["no rules at all", {}],
    ["rules that are no list", { rules: {} }],
    ["a field beside the rules", { rules: [], requirement: null }],
    ["an unknown field in a rule", { rules: [{ ...rule, roleFlags: 4 }] }],
    ["a missing field", { rules: [{ audienceFlags: 1, requirement: "second-factor", graceUntil: null }] }],
    ["an audience Core does not know", { rules: [{ ...rule, audienceFlags: 4 }] }],
    ["no audience", { rules: [{ ...rule, audienceFlags: 0 }] }],
    ["an audience as text", { rules: [{ ...rule, audienceFlags: "1" }] }],
    ["one audience in two rules", { rules: [rule, { ...rule, audienceFlags: 3 }] }],
    ["an unknown requirement", { rules: [{ ...rule, requirement: null }] }],
    ["a date that is no instant", { rules: [{ ...rule, graceUntil: "soon" }] }],
    ["an interim without a date", { rules: [{ ...rule, interim: "second-factor" }] }],
    ["an interim on level 2", { rules: [{ ...rule, requirement: "second-factor", interim: "second-factor", graceUntil: date }] }],
    ["an interim of another level", { rules: [{ ...rule, interim: "strong-second-factor", graceUntil: date }] }],
  ])("rejects %s", (_name, factorPolicy) => {
    expect(() => read(factorPolicy)).toThrow("Invalid Site Auth factor policy.");
  });
});

describe("password, session and recovery policies", () => {
  it("reads an absent value as its default and takes the range's ends", () => {
    expect(parseSiteAuthPasswordPolicy({})).toEqual({ minLength: 10 });
    expect(parseSiteAuthPasswordPolicy({ minLength: 64 })).toEqual({ minLength: 64 });
    expect(parseSiteAuthSessionPolicy(undefined)).toEqual({ lifetimeDays: 14 });
    expect(parseSiteAuthSessionPolicy({ lifetimeDays: 90 })).toEqual({ lifetimeDays: 90 });
    expect(parseSiteAuthRecoveryPolicy({})).toEqual({ recoveryCodes: true });
    expect(parseSiteAuthRecoveryPolicy({ recoveryCodes: false })).toEqual({ recoveryCodes: false });
  });

  it.each([9, 65, 12.5, "12", true])("refuses a password length of %s", (minLength) => {
    expect(() => parseSiteAuthPasswordPolicy({ minLength })).toThrow();
  });

  it.each([0, 91, "14"])("refuses a session lifetime of %s", (lifetimeDays) => {
    expect(() => parseSiteAuthSessionPolicy({ lifetimeDays })).toThrow();
  });

  it("refuses a recovery switch that is no boolean, and a section that is no object", () => {
    expect(() => parseSiteAuthRecoveryPolicy({ recoveryCodes: 1 })).toThrow();
    expect(() => parseSiteAuthSessionPolicy([])).toThrow();
  });
});
