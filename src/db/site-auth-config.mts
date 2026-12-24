import type { Pool, PoolClient } from "pg";

import {
  isPhiAuthFactorRequirement,
  isPhiAuthLinkingMode,
  isPhiAuthRegistrationMode,
  isPhiAuthStage,
  PHI_AUTH_FACTOR_AUDIENCE,
  PHI_AUTH_FACTOR_AUDIENCE_MASK,
  PHI_AUTH_PASSWORD_MIN_LENGTH_RANGE,
  PHI_AUTH_SESSION_LIFETIME_DAYS_RANGE,
  isPhiIntegerInRange,
  type PhiAuthPasswordPolicy,
  type PhiAuthRecoveryPolicy,
  type PhiAuthSessionPolicy,
  type PhiAuthLinkingMode,
  type PhiAuthFactorPolicy,
  type PhiAuthFactorRequirement,
  type PhiAuthFactorRule,
  type PhiAuthMethodPresentation,
  type PhiAuthRegistrationMode,
  type PhiAuthStage,
} from "../lib/site-auth/contracts.ts";
import { toPhiRecord } from "../lib/helpers/record.ts";
import { requirePhiString } from "../lib/helpers/string.ts";

/**
 * The Site's auth document (`phis.site_auth_config`): its shape, its strict reader and its one writer, over a
 * passed database handle so that the server (`db/site-auth.ts`) and `phis auth provider` share them.
 */

export type SiteAuthPolicy = {
  siteId: number;
  revision: number;
  registrationMode: PhiAuthRegistrationMode;
  existingAccountLinking: PhiAuthLinkingMode;
  allowPrivilegedAutoLink: boolean;
  passwordPolicy: PhiAuthPasswordPolicy;
  factorPolicy: PhiAuthFactorPolicy;
  recoveryPolicy: PhiAuthRecoveryPolicy;
  sessionPolicy: PhiAuthSessionPolicy;
  allowedCallbackOrigins: string[];
};

export type AuthProviderInstallationValidation = {
  status: "ok" | "failed" | "not-testable";
  testedAt: string;
  detail: string | null;
};

export type AuthProviderInstallation = {
  siteId: number;
  installationKey: string;
  providerKey: string;
  issuer: string;
  clientId: string;
  secretReference: string | null;
  config: Record<string, unknown>;
  enabled: boolean;
  /** Optional per-installation callback origin from the Site's allowedCallbackOrigins policy. */
  callbackOrigin: string | null;
  validation: AuthProviderInstallationValidation | null;
};

export type SiteAuthMethod = {
  siteId: number;
  methodKey: string;
  stage: PhiAuthStage;
  providerInstallationKey: string | null;
  enabled: boolean;
  sortOrder: number;
  presentation: PhiAuthMethodPresentation;
  provider: AuthProviderInstallation | null;
};

export type SiteAuthConfiguration = {
  policy: Omit<SiteAuthPolicy, "siteId" | "revision">;
  methods: Array<Omit<SiteAuthMethod, "siteId" | "provider">>;
  providers: Array<Omit<AuthProviderInstallation, "siteId">>;
};

type ConfigRow = {
  site_id: number;
  config_version: number;
  policy_revision: number;
  config: unknown;
};

function createDefaultSiteAuthConfiguration(): SiteAuthConfiguration {
  return {
    policy: {
      registrationMode: "automatic",
      existingAccountLinking: "verified-email-confirm",
      allowPrivilegedAutoLink: false,
      passwordPolicy: { minLength: PHI_AUTH_PASSWORD_MIN_LENGTH_RANGE.default },
      factorPolicy: { rules: [] },
      recoveryPolicy: { recoveryCodes: true },
      sessionPolicy: { lifetimeDays: PHI_AUTH_SESSION_LIFETIME_DAYS_RANGE.default },
      allowedCallbackOrigins: [],
    },
    // Passkeys are on from the start, for sign-in and as a second factor (owner, 2026-12-09); the
    // authenticator app and the e-mail code as second factors too (owner, 2026-12-24).
    methods: [
      {
        methodKey: "password",
        stage: "primary",
        providerInstallationKey: null,
        enabled: true,
        sortOrder: 10,
        presentation: { label: "Email and password" },
      },
      ...([
        ["totp", "second-factor", 10, "Authenticator app"],
        ["passkey", "primary", 20, "Passkey"],
        ["passkey", "second-factor", 20, "Passkey"],
        ["email-otp", "second-factor", 30, "Email code"],
      ] as const).map(([methodKey, stage, sortOrder, label]) => ({
        methodKey,
        stage,
        providerInstallationKey: null,
        enabled: true,
        sortOrder,
        presentation: { label },
      })),
    ],
    providers: [],
  };
}

const FACTOR_RULE_FIELDS = ["audienceFlags", "requirement", "interim", "graceUntil"];

function parseSiteAuthFactorRule(value: unknown): PhiAuthFactorRule | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const rule = value as Record<string, unknown>;
  if (
    Object.keys(rule).length !== FACTOR_RULE_FIELDS.length ||
    !FACTOR_RULE_FIELDS.every((field) => Object.hasOwn(rule, field))
  ) {
    return null;
  }
  const { audienceFlags, requirement, interim, graceUntil } = rule;
  if (
    typeof audienceFlags !== "number" ||
    !Number.isInteger(audienceFlags) ||
    audienceFlags < PHI_AUTH_FACTOR_AUDIENCE.staff ||
    audienceFlags > PHI_AUTH_FACTOR_AUDIENCE_MASK ||
    !isPhiAuthFactorRequirement(requirement) ||
    (graceUntil !== null && (typeof graceUntil !== "string" || !Number.isFinite(new Date(graceUntil).getTime()))) ||
    (interim !== null && (interim !== "second-factor" || graceUntil === null || requirement === "second-factor"))
  ) {
    return null;
  }
  return {
    audienceFlags,
    requirement: requirement as PhiAuthFactorRequirement,
    interim: interim as PhiAuthFactorRule["interim"],
    graceUntil: graceUntil as string | null,
  };
}

/**
 * The stored factor policy, strictly: `{ rules }` and nothing else, each rule with all four of its fields,
 * no audience bit in two rules. A policy of another shape is an error, never read as "no rule".
 */
export function parseSiteAuthFactorPolicy(value: unknown): PhiAuthFactorPolicy {
  const policy = toPhiRecord(value);
  const rules = Array.isArray(policy.rules) && Object.keys(policy).length === 1
    ? policy.rules.map(parseSiteAuthFactorRule)
    : null;
  let seen = 0;
  if (
    !rules ||
    rules.some((rule) => {
      if (!rule || (rule.audienceFlags & seen) !== 0) return true;
      seen |= rule.audienceFlags;
      return false;
    })
  ) {
    throw new Error("Invalid Site Auth factor policy.");
  }
  return { rules: rules as PhiAuthFactorRule[] };
}

/** A policy section: an absent one is empty, anything but an object is an error. */
function readPolicySection(value: unknown, name: string): Record<string, unknown> {
  if (value === undefined) {
    return {};
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`Invalid Site Auth ${name} policy.`);
  }
  return value as Record<string, unknown>;
}

/** The stored password, session and recovery policies, strictly: each value absent as its default, wrong as an error. */
export function parseSiteAuthPasswordPolicy(value: unknown): PhiAuthPasswordPolicy {
  const minLength = readPolicySection(value, "password").minLength ?? PHI_AUTH_PASSWORD_MIN_LENGTH_RANGE.default;
  if (!isPhiIntegerInRange(minLength, PHI_AUTH_PASSWORD_MIN_LENGTH_RANGE)) {
    throw new Error("Invalid Site Auth password policy.");
  }
  return { minLength };
}

export function parseSiteAuthSessionPolicy(value: unknown): PhiAuthSessionPolicy {
  const lifetimeDays = readPolicySection(value, "session").lifetimeDays ?? PHI_AUTH_SESSION_LIFETIME_DAYS_RANGE.default;
  if (!isPhiIntegerInRange(lifetimeDays, PHI_AUTH_SESSION_LIFETIME_DAYS_RANGE)) {
    throw new Error("Invalid Site Auth session policy.");
  }
  return { lifetimeDays };
}

export function parseSiteAuthRecoveryPolicy(value: unknown): PhiAuthRecoveryPolicy {
  const recoveryCodes = readPolicySection(value, "recovery").recoveryCodes ?? true;
  if (typeof recoveryCodes !== "boolean") {
    throw new Error("Invalid Site Auth recovery policy.");
  }
  return { recoveryCodes };
}

export function parseSiteAuthConfiguration(siteId: number, value: unknown): SiteAuthConfiguration {
  const root = toPhiRecord(value);
  const policyValue = toPhiRecord(root.policy);
  const registrationMode = policyValue.registrationMode;
  const existingAccountLinking = policyValue.existingAccountLinking;
  if (!isPhiAuthRegistrationMode(registrationMode) || !isPhiAuthLinkingMode(existingAccountLinking)) {
    throw new Error(`Invalid Site Auth policy for site ${siteId}.`);
  }
  if (!Array.isArray(policyValue.allowedCallbackOrigins) ||
      policyValue.allowedCallbackOrigins.some((origin) => typeof origin !== "string")) {
    throw new Error(`Invalid Site Auth callback origins for site ${siteId}.`);
  }
  if (!Array.isArray(root.providers) || !Array.isArray(root.methods)) {
    throw new Error(`Invalid Site Auth configuration for site ${siteId}.`);
  }
  const providers = root.providers.map((raw, index) => {
    const provider = toPhiRecord(raw);
    const secretReference = provider.secretReference == null
      ? null
      : requirePhiString(provider.secretReference, `Auth provider ${index} secretReference`);
    if (typeof provider.enabled !== "boolean") {
      throw new Error(`Invalid Auth provider ${index} enabled state.`);
    }
    const callbackOrigin = provider.callbackOrigin == null
      ? null
      : requirePhiString(provider.callbackOrigin, `Auth provider ${index} callbackOrigin`);
    const validationValue = provider.validation == null ? null : toPhiRecord(provider.validation);
    const validationStatus = validationValue?.status;
    const validation: AuthProviderInstallationValidation | null = validationValue &&
      (validationStatus === "ok" || validationStatus === "failed" || validationStatus === "not-testable") &&
      typeof validationValue.testedAt === "string"
        ? {
            status: validationStatus,
            testedAt: validationValue.testedAt,
            detail: typeof validationValue.detail === "string" ? validationValue.detail : null,
          }
        : null;
    return {
      installationKey: requirePhiString(
        provider.installationKey,
        `Auth provider ${index} installationKey`,
      ),
      providerKey: requirePhiString(provider.providerKey, `Auth provider ${index} providerKey`),
      issuer: requirePhiString(provider.issuer, `Auth provider ${index} issuer`),
      clientId: requirePhiString(provider.clientId, `Auth provider ${index} clientId`),
      secretReference,
      config: toPhiRecord(provider.config),
      enabled: provider.enabled,
      callbackOrigin,
      validation,
    };
  });
  if (new Set(providers.map((provider) => provider.installationKey)).size !== providers.length) {
    throw new Error(`Duplicate Auth provider installation for site ${siteId}.`);
  }
  const providerKeys = new Set(providers.map((provider) => provider.installationKey));
  const methods = root.methods.map((raw, index) => {
    const method = toPhiRecord(raw);
    const stage = method.stage;
    if (!isPhiAuthStage(stage) || typeof method.enabled !== "boolean" || !Number.isInteger(method.sortOrder)) {
      throw new Error(`Invalid Auth method ${index} for site ${siteId}.`);
    }
    const providerInstallationKey = method.installationKey == null
      ? null
      : requirePhiString(method.installationKey, `Auth method ${index} installationKey`);
    if (providerInstallationKey && !providerKeys.has(providerInstallationKey)) {
      throw new Error(`Unknown Auth provider installation ${providerInstallationKey}.`);
    }
    return {
      methodKey: requirePhiString(method.methodKey, `Auth method ${index} methodKey`),
      stage,
      providerInstallationKey,
      enabled: method.enabled,
      sortOrder: method.sortOrder as number,
      presentation: toPhiRecord(method.presentation) as PhiAuthMethodPresentation,
    };
  });
  if (
    new Set(methods.map((method) =>
      `${method.methodKey}\u0000${method.stage}\u0000${method.providerInstallationKey ?? ""}`,
    )).size !== methods.length
  ) {
    throw new Error(`Duplicate Auth method/stage/installation for site ${siteId}.`);
  }
  return {
    policy: {
      registrationMode,
      existingAccountLinking,
      allowPrivilegedAutoLink: policyValue.allowPrivilegedAutoLink === true,
      passwordPolicy: parseSiteAuthPasswordPolicy(policyValue.passwordPolicy),
      factorPolicy: parseSiteAuthFactorPolicy(policyValue.factorPolicy),
      recoveryPolicy: parseSiteAuthRecoveryPolicy(policyValue.recoveryPolicy),
      sessionPolicy: parseSiteAuthSessionPolicy(policyValue.sessionPolicy),
      allowedCallbackOrigins: policyValue.allowedCallbackOrigins as string[],
    },
    methods,
    providers,
  };
}

/** A `site_auth_config` row as the configuration it holds; for a read that fetches several Sites at once. */
export function parseSiteAuthConfigurationRow(row: ConfigRow) {
  if (row.config_version !== 1) {
    throw new Error(`Unsupported Site Auth config version ${row.config_version}.`);
  }
  return {
    ...parseSiteAuthConfiguration(row.site_id, row.config),
    revision: row.policy_revision,
  };
}

export async function readSiteAuthConfigurationWithDb(db: Pick<Pool, "query">, siteId: number) {
  const { rows } = await db.query<ConfigRow>(
    `SELECT site_id, config_version, policy_revision, config
     FROM phis.site_auth_config
     WHERE site_id = $1
     LIMIT 1`,
    [siteId],
  );
  return rows[0] ? parseSiteAuthConfigurationRow(rows[0]) : null;
}

/** What a running session is judged by: the factor policy and the second-factor methods switched on. */
function sessionRelevantAuthConfiguration(config: SiteAuthConfiguration) {
  return JSON.stringify([
    config.policy.factorPolicy,
    config.methods
      .filter((method) => method.stage === "second-factor" && method.enabled)
      .map((method) => method.methodKey)
      .sort(),
  ]);
}

/** Locks the Site's row, applies `update` and stores the validated result; call inside a transaction. */
export async function updateSiteAuthConfigurationWithDb(
  client: Pick<PoolClient, "query">,
  siteId: number,
  update: (current: SiteAuthConfiguration) => SiteAuthConfiguration,
) {
  await client.query(
    `INSERT INTO phis.site_auth_config (site_id)
     VALUES ($1)
     ON CONFLICT (site_id) DO NOTHING`,
    [siteId],
  );
  const { rows } = await client.query<ConfigRow>(
    `SELECT site_id, config_version, policy_revision, config
     FROM phis.site_auth_config
     WHERE site_id = $1
     FOR UPDATE`,
    [siteId],
  );
  const current = rows[0] ? parseSiteAuthConfigurationRow(rows[0]) : createDefaultSiteAuthConfiguration();
  const before = sessionRelevantAuthConfiguration(current);
  const next = update(current);
  const validated = parseSiteAuthConfiguration(siteId, {
    policy: next.policy,
    methods: next.methods.map((method) => ({
      ...method,
      installationKey: method.providerInstallationKey,
    })),
    providers: next.providers,
  });
  const revisionStep = sessionRelevantAuthConfiguration(validated) === before ? 0 : 1;
  await client.query(
    `UPDATE phis.site_auth_config
     SET config = $2::jsonb,
         policy_revision = policy_revision + $3::int,
         updated_at = NOW()
     WHERE site_id = $1`,
    [siteId, JSON.stringify({
      policy: validated.policy,
      methods: validated.methods.map((method) => ({
        methodKey: method.methodKey,
        stage: method.stage,
        installationKey: method.providerInstallationKey,
        enabled: method.enabled,
        sortOrder: method.sortOrder,
        presentation: method.presentation,
      })),
      providers: validated.providers,
    }), revisionStep],
  );
  return {
    ...validated,
    revision: rows[0].policy_revision + revisionStep,
  };
}

export function withSiteAuthProvider(
  current: SiteAuthConfiguration,
  provider: SiteAuthConfiguration["providers"][number],
): SiteAuthConfiguration {
  return {
    ...current,
    providers: [
      ...current.providers.filter((entry) => entry.installationKey !== provider.installationKey),
      provider,
    ],
  };
}

export function withSiteAuthMethod(
  current: SiteAuthConfiguration,
  method: SiteAuthConfiguration["methods"][number],
): SiteAuthConfiguration {
  return {
    ...current,
    methods: [
      ...current.methods.filter((entry) =>
        entry.methodKey !== method.methodKey ||
        entry.stage !== method.stage ||
        entry.providerInstallationKey !== method.providerInstallationKey),
      method,
    ],
  };
}

export function projectSiteAuthMethods(
  siteId: number,
  config: SiteAuthConfiguration,
  stage?: PhiAuthStage,
) {
  const providers = new Map(config.providers.map((provider) => [provider.installationKey, provider]));
  return config.methods
    .filter((method) => !stage || method.stage === stage)
    .sort((left, right) => left.sortOrder - right.sortOrder || left.methodKey.localeCompare(right.methodKey))
    .map((method): SiteAuthMethod => ({
      siteId,
      ...method,
      provider: method.providerInstallationKey
        ? { siteId, ...providers.get(method.providerInstallationKey)! }
        : null,
    }));
}
