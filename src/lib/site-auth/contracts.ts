export const PHI_AUTH_STAGES = [
  "primary",
  "second-factor",
  "step-up",
  "recovery",
] as const;

export type PhiAuthStage = (typeof PHI_AUTH_STAGES)[number];

export const PHI_AUTH_REGISTRATION_MODES = [
  "disabled",
  "invite-only",
  "automatic",
] as const;

export type PhiAuthRegistrationMode = (typeof PHI_AUTH_REGISTRATION_MODES)[number];

export const PHI_AUTH_LINKING_MODES = [
  "disabled",
  "verified-email-confirm",
  "verified-email-auto",
] as const;

export type PhiAuthLinkingMode = (typeof PHI_AUTH_LINKING_MODES)[number];

/**
 * What a Site's factor policy can ask for, beyond nothing (`AUTHENTICATION.md`, "Factor levels").
 * `second-factor` is met by any method in `PHI_AUTH_SECOND_FACTOR_METHOD_KEYS`; `strong-second-factor`
 * only by an authenticator app or a passkey.
 */
export const PHI_AUTH_FACTOR_REQUIREMENTS = ["second-factor", "strong-second-factor"] as const;

export type PhiAuthFactorRequirement = (typeof PHI_AUTH_FACTOR_REQUIREMENTS)[number];

/**
 * Whom a Site's factor policy asks, as bits of `audienceFlags`. Staff is an account with at least one Core
 * role (its effective Core role flags are not 0), a customer one without. Every account is exactly one
 * of the two.
 */
export const PHI_AUTH_FACTOR_AUDIENCE = {
  staff: 1,
  customers: 2,
} as const;

export type PhiAuthFactorAudienceKey = keyof typeof PHI_AUTH_FACTOR_AUDIENCE;

export const PHI_AUTH_FACTOR_AUDIENCE_KEYS = Object.keys(PHI_AUTH_FACTOR_AUDIENCE) as PhiAuthFactorAudienceKey[];

/** Every audience bit Core knows; a stored policy with any other bit is invalid. */
export const PHI_AUTH_FACTOR_AUDIENCE_MASK = PHI_AUTH_FACTOR_AUDIENCE.staff | PHI_AUTH_FACTOR_AUDIENCE.customers;

/** The audience an account falls in: staff where it holds any Core role, a customer where it holds none. */
export function readPhiAuthFactorAudience(coreRoleFlags: number) {
  return coreRoleFlags !== 0 ? PHI_AUTH_FACTOR_AUDIENCE.staff : PHI_AUTH_FACTOR_AUDIENCE.customers;
}

export type PhiAuthFactorRule = {
  /** `PHI_AUTH_FACTOR_AUDIENCE` bits, 1 to 3; no bit is in two rules. */
  audienceFlags: number;
  requirement: PhiAuthFactorRequirement;
  /** What holds until `graceUntil`: a lower level already in force when the higher one was announced. */
  interim: "second-factor" | null;
  /**
   * `null`: the requirement holds from each person's next sign-in, and a session that is already
   * complete stays so. An instant: until then only `interim` is asked, of a sign-in; from then on every
   * sign-in and every running session needs `requirement`. An instant already passed asks it at once.
   */
  graceUntil: string | null;
};

/** An audience without a rule is asked for no second factor. */
export type PhiAuthFactorPolicy = { rules: PhiAuthFactorRule[] };

/** What the policy asks of one person, and whether its date is still ahead. */
export type PhiAuthFactorDemand = {
  requirement: PhiAuthFactorRequirement | null;
  interim: "second-factor" | null;
  graceUntil: string | null;
  running: boolean;
};

/**
 * The person's rule, picked by their audience. Every place that enforces or protects a factor asks this
 * one question, so a rule for staff cannot bind a customer in one place and free a Supporter in another.
 */
export function readPhiFactorDemand(
  policy: PhiAuthFactorPolicy,
  coreRoleFlags: number,
  now = Date.now(),
): PhiAuthFactorDemand {
  const audience = readPhiAuthFactorAudience(coreRoleFlags);
  const rule = policy.rules.find((entry) => (entry.audienceFlags & audience) !== 0);
  return rule
    ? {
        requirement: rule.requirement,
        interim: rule.interim,
        graceUntil: rule.graceUntil,
        running: rule.graceUntil !== null && new Date(rule.graceUntil).getTime() > now,
      }
    : { requirement: null, interim: null, graceUntil: null, running: false };
}

/**
 * The methods a person enrolls and is challenged with as a second factor. A passkey proves possession
 * and, with user verification, the person too -- so a passkey sign-in on its own meets the requirement,
 * and a passkey after a password does as well. An e-mail code counts only while the account has neither
 * an authenticator app nor a passkey the Site can check ("strong" factors).
 */
export const PHI_AUTH_SECOND_FACTOR_METHOD_KEYS = ["totp", "passkey", "email-otp"] as const;

export type PhiAuthSecondFactorMethodKey = (typeof PHI_AUTH_SECOND_FACTOR_METHOD_KEYS)[number];

/** The methods that meet `strong-second-factor`. */
export const PHI_AUTH_STRONG_FACTOR_METHOD_KEYS = ["totp", "passkey"] as const;

export function isPhiAuthStrongFactorMethodKey(key: string) {
  return (PHI_AUTH_STRONG_FACTOR_METHOD_KEYS as readonly string[]).includes(key);
}

/**
 * The method keys that, recorded on a session, mean it carries a second factor: the enrollable
 * methods, and a recovery code, which stands in for them.
 */
export const PHI_AUTH_SECOND_FACTOR_SESSION_METHOD_KEYS = ["totp", "passkey", "email-otp", "recovery-code"] as const;

/**
 * What a passkey says about itself. `backupEligible` and `backedUp` are the authenticator's BE and BS
 * flags (a synced passkey has both) and are stored with the credential; `otherDomain` is answered at
 * read time: the passkey was registered for a host the Site no longer answers on and cannot sign in.
 */
export const PHI_PASSKEY_FLAGS = {
  backupEligible: 1,
  backedUp: 2,
  otherDomain: 4,
} as const;

export function isPhiAuthFactorRequirement(value: unknown): value is PhiAuthFactorRequirement {
  return typeof value === "string" && PHI_AUTH_FACTOR_REQUIREMENTS.includes(value as PhiAuthFactorRequirement);
}

export const PHI_AUTH_SESSION_STATES = {
  factorEnrollmentRequired: 1,
  factorChallengeRequired: 2,
  complete: 3,
} as const;

export type PhiAuthSessionState =
  (typeof PHI_AUTH_SESSION_STATES)[keyof typeof PHI_AUTH_SESSION_STATES];

/**
 * The methods Core knows, and how each one presents itself when the Site says nothing.
 *
 * `icon` is the provider's own mark, because that is what a person scans a row of sign-in buttons for:
 * the word "Google" and the word "GitHub" are the same shape from a metre away, the marks are not. It
 * sits beside the label for the same reason the label is here -- a Site may override either through
 * `PhiAuthMethodPresentation`, and what it does not override has to come from somewhere.
 *
 * The names are the `antd:` set, which the icon registry bundles. Not `iconify:`, although that prefix
 * is supported: these are Core defaults on a public Login page, so every Site ships them without anyone
 * choosing them, and an Iconify icon is fetched from Iconify's API by the visitor's browser. A Builder
 * picking one opts into that; a default may not opt in on their behalf. A method with no mark of its own
 * (a password, a code) states none and its button stays text.
 */
export const PHI_CORE_AUTH_METHODS = {
  password: { stages: ["primary", "step-up"], label: "Email and password" },
  passkey: { stages: ["primary", "second-factor", "step-up"], label: "Passkey" },
  google: { stages: ["primary", "step-up"], label: "Google", icon: "antd:google" },
  apple: { stages: ["primary", "step-up"], label: "Apple", icon: "antd:apple" },
  github: { stages: ["primary", "step-up"], label: "GitHub", icon: "antd:github" },
  microsoft: { stages: ["primary", "step-up"], label: "Microsoft", icon: "antd:windows" },
  totp: { stages: ["second-factor", "step-up"], label: "Authenticator app" },
  "email-otp": { stages: ["primary", "second-factor", "recovery"], label: "Email code" },
  "sms-otp": { stages: ["second-factor", "recovery"], label: "SMS code" },
  "recovery-code": { stages: ["recovery"], label: "Recovery code" },
} as const satisfies Record<string, { stages: readonly PhiAuthStage[]; label: string; icon?: string }>;

export type PhiCoreAuthMethodKey = keyof typeof PHI_CORE_AUTH_METHODS;

export const PHI_OIDC_PROVIDER_ISSUERS = {
  google: "https://accounts.google.com",
  apple: "https://appleid.apple.com",
} as const;

export const PHI_GITHUB_IDENTITY_ISSUER = "https://github.com";
export const PHI_MICROSOFT_IDENTITY_ORIGIN = "https://login.microsoftonline.com";
export const PHI_MICROSOFT_CONSUMER_TENANT_ID = "9188040d-6c67-4c5b-b112-36a304b66dad";

export function buildMicrosoftIssuer(tenant: string) {
  return `${PHI_MICROSOFT_IDENTITY_ORIGIN}/${encodeURIComponent(tenant)}/v2.0`;
}

/**
 * A list in a provider installation's config, read in the one shape it is stored in.
 *
 * Scopes and the per-provider restriction are lists of words -- `read:user`, an organization login, a
 * hosted domain -- and they arrive two ways. The Admin Form posts what an operator typed into one field,
 * separated by spaces or commas; a scripted caller posts the array. Both become the same array in the
 * config, which is the only shape the provider flow ever reads.
 *
 * `null` means the value was neither, which is a caller's mistake and has to be refused rather than read
 * as "no list": silently dropping a restriction somebody wrote down opens the Site wider than they think
 * it is open. An empty list and an absent key are the same thing and both say "no list".
 */
export function readPhiAuthConfigList(value: unknown): string[] | null {
  if (typeof value === "string") {
    return value.split(/[\s,]+/u).filter(Boolean);
  }
  if (!Array.isArray(value)) {
    return null;
  }
  if (value.some((entry) => typeof entry !== "string")) {
    return null;
  }
  return (value as string[]).map((entry) => entry.trim()).filter(Boolean);
}

/**
 * Reads a list the Installation already stored. Only `readPhiAuthConfigList` writes it, so an absent key
 * is "no list" and anything else that is not a list is a broken row: refused, because reading it as no
 * list would drop a restriction somebody wrote down.
 */
export function readStoredPhiAuthConfigList(config: Record<string, unknown>, key: string): string[] {
  if (config[key] === undefined) {
    return [];
  }
  const list = readPhiAuthConfigList(config[key]);
  if (!list) {
    throw new Error("AUTH_PROVIDER_CONFIG_INVALID");
  }
  return list;
}

export type PhiAuthMethodPresentation = {
  label?: string;
  icon?: string;
};

export type PhiPublicAuthMethod = {
  methodKey: string;
  stage: PhiAuthStage;
  label: string;
  icon?: string;
  installationKey?: string;
  startPath: string;
};

export type PhiPublicAuthManifest = {
  version: 1;
  registrationMode: PhiAuthRegistrationMode;
  /** The shortest password the Site accepts, for the forms that set one to check and say. */
  passwordMinLength: number;
  methods: readonly PhiPublicAuthMethod[];
};

export function isPhiAuthStage(value: unknown): value is PhiAuthStage {
  return typeof value === "string" && PHI_AUTH_STAGES.includes(value as PhiAuthStage);
}

export function isPhiAuthRegistrationMode(value: unknown): value is PhiAuthRegistrationMode {
  return typeof value === "string" &&
    PHI_AUTH_REGISTRATION_MODES.includes(value as PhiAuthRegistrationMode);
}

export function isPhiAuthLinkingMode(value: unknown): value is PhiAuthLinkingMode {
  return typeof value === "string" && PHI_AUTH_LINKING_MODES.includes(value as PhiAuthLinkingMode);
}

export function isPhiAuthSessionState(value: unknown): value is PhiAuthSessionState {
  return typeof value === "number" && Number.isInteger(value) &&
    Object.values(PHI_AUTH_SESSION_STATES).includes(value as PhiAuthSessionState);
}

export function isPhiCoreAuthMethodStage(methodKey: string, stage: PhiAuthStage) {
  const method = PHI_CORE_AUTH_METHODS[methodKey as PhiCoreAuthMethodKey];
  return Boolean(method?.stages.includes(stage as never));
}

/** The longest `next` kept; it rides in a cookie and a redirect, and no page address is longer in practice. */
export const AUTH_NEXT_PATH_MAX_LENGTH = 2048;

export function normalizeAuthNextPath(value: unknown, fallback = "/") {
  if (typeof value !== "string" || value.length > AUTH_NEXT_PATH_MAX_LENGTH) {
    return fallback;
  }
  const normalized = value.trim();
  if (
    !normalized.startsWith("/") ||
    normalized.startsWith("//") ||
    normalized.includes("\\") ||
    /[\u0000-\u001f\u007f]/.test(normalized)
  ) {
    return fallback;
  }
  try {
    const parsed = new URL(normalized, "https://phi.invalid");
    // Dot segments collapse in the parser, so `/..//host` only now shows as the protocol-relative `//host`.
    return parsed.origin === "https://phi.invalid" && !parsed.pathname.startsWith("//")
      ? `${parsed.pathname}${parsed.search}${parsed.hash}`
      : fallback;
  } catch {
    return fallback;
  }
}

export function normalizeProviderKey(value: unknown) {
  const normalized = typeof value === "string" ? value.trim().toLowerCase() : "";
  return /^[a-z0-9][a-z0-9-]{0,63}$/.test(normalized) ? normalized : null;
}

/**
 * The three auth policies a Site sets: the shortest password it takes (10 is the floor Core holds), how
 * many days a sign-in lasts, and whether recovery codes stand in for a lost second factor.
 */
export const PHI_AUTH_PASSWORD_MIN_LENGTH_RANGE = { min: 10, max: 64, default: 10 } as const;
export const PHI_AUTH_SESSION_LIFETIME_DAYS_RANGE = { min: 1, max: 90, default: 14 } as const;

export type PhiAuthPasswordPolicy = { minLength: number };
export type PhiAuthSessionPolicy = { lifetimeDays: number };
export type PhiAuthRecoveryPolicy = { recoveryCodes: boolean };

export function isPhiIntegerInRange(value: unknown, range: { min: number; max: number }): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= range.min && value <= range.max;
}

/** A password the Site refuses as too short, naming its length. */
export function phiPasswordTooShortResponse(minLength: number) {
  return { code: "password_too_short", error: `Use at least ${minLength} characters.` } as const;
}

export const RECOVERY_CODES_DISABLED_RESPONSE = {
  code: "recovery_codes_disabled",
  error: "Recovery codes are not available on this site.",
} as const;

export const EMAIL_CODE_METHOD_DISABLED_RESPONSE = {
  code: "method_disabled",
  error: "Email codes are not available on this site.",
} as const;

export const EMAIL_CODE_NOT_AVAILABLE_RESPONSE = {
  code: "email_code_not_available",
  error: "An email code is not available here.",
} as const;

export const TOTP_METHOD_DISABLED_RESPONSE = {
  code: "method_disabled",
  error: "Authenticator app codes are not available on this site.",
} as const;
