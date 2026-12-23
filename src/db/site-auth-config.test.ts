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
  factorPolicy: {},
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

  it("normalizes the required-factor policy", () => {
    const config = parseSiteAuthConfiguration(7, {
      policy: {
        ...policy,
        factorPolicy: {
          requirement: "second-factor",
          graceUntil: "2026-12-31T23:00:00.000Z",
          audienceFlags: 1,
        },
      },
      providers: [],
      methods: [{
        methodKey: "totp",
        stage: "second-factor",
        installationKey: null,
        enabled: true,
        sortOrder: 10,
        presentation: {},
      }],
    });

    expect(config.policy.factorPolicy).toEqual({
      requirement: "second-factor",
      graceUntil: "2026-12-31T23:00:00.000Z",
      audienceFlags: 1,
    });
  });

  it("reads an absent audience as nobody and ignores fields the policy no longer has", () => {
    const config = parseSiteAuthConfiguration(7, {
      policy: {
        ...policy,
        factorPolicy: { requirement: "second-factor", enforcement: "immediate", roleFlags: 4 },
      },
      providers: [],
      methods: [],
    });

    expect(config.policy.factorPolicy).toEqual({
      requirement: "second-factor",
      graceUntil: null,
      audienceFlags: 0,
    });
  });

  it("rejects an audience bit Core does not know, and a deadline that is no instant", () => {
    for (const factorPolicy of [
      { requirement: "second-factor", audienceFlags: 4 },
      { requirement: "second-factor", audienceFlags: -1 },
      { requirement: "second-factor", audienceFlags: "3" },
      { requirement: "second-factor", audienceFlags: 1, graceUntil: "soon" },
    ]) {
      expect(() => parseSiteAuthConfiguration(7, {
        policy: { ...policy, factorPolicy },
        providers: [],
        methods: [],
      })).toThrow("Invalid Site Auth factor policy.");
    }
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
