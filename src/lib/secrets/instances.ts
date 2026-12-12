import {
  PHIS_ADDON_EVENTS,
  PHIS_ADDON_SECRET_FIELD_MAX_LENGTH_DEFAULT,
  PHIS_CORE_CAPABILITIES,
  PHIS_SECRET_INSTANCE_BOUND_LABEL_MAX,
  PHIS_SECRET_INSTANCE_LABEL_MAX,
  PhisAddonInstallationFlag,
  PhisAddonSecretFieldFlag,
  PhisAddonSecretKindFlag,
  type PhisAddonManifestV1,
  type PhisAddonSecretKind,
  type PhisSecretInstanceErrorCode,
} from "@phis/contracts/addon";
import { hasPhiBaseRole, hasPhiLevel, PhiBaseRole, type PhiAccessSubject, type PhiLadderKey } from "@phis/contracts/access";
import { PhiGroupMembershipFlags } from "@phis/contracts/site-groups";

/**
 * Secret instances (SERVER_ADDONS.md, `secrets:v1`, "Secret instances"): the rules, without a database.
 *
 * An instance is one set of values of a kind an Add-on's manifest declares (`secretKinds`), created per
 * Site by an operator in Core's own form or with `phis secret instance`. The Add-on keeps only the id and
 * reads the values through `secrets:v1.readInstance`. What is decided here -- who may do what, what a
 * request has to look like, what a refusal says -- is shared by the admin routes, the CLI and the
 * capability, so the three cannot disagree. Plain TypeScript without `server-only`: the CLI loads it.
 *
 * A refusal is a `PhisSecretInstanceError` with a fixed message: it may carry an id, a kind, a version or
 * the name of a field, never a value or anything typed into one.
 */

/** Bits of `server_secret_instances.flags`. */
export const PhisSecretInstanceFlag = {
  /** The values were taken away; the row stays for its metadata and its audit trail. */
  Withdrawn: 1 << 0,
} as const;

/** `server_secret_audit.action`. */
export const PhisSecretAuditAction = {
  Create: 1,
  Replace: 2,
  Withdraw: 3,
  Delete: 4,
  Grant: 5,
  Revoke: 6,
  /** The scheduler deleted an instance nobody bound and nothing read within the purge window. */
  Purge: 7,
} as const;

/** What the instances need of a manifest. */
export type PhisSecretInstanceManifest = Pick<
  PhisAddonManifestV1,
  "addonId" | "name" | "sourceLocale" | "secretKinds" | "secretUses" | "requiredCoreCapabilities" | "eventHandlers"
>;

/**
 * Who acts. A person brings the claims the Site resolved for them; the host operator (the CLI) holds the
 * Site Admin's authority and is recorded as nobody (`actor_user_id` NULL).
 */
export type PhisSecretInstanceActor =
  | { kind: "user"; userId: number; subject: Pick<PhiAccessSubject, "roleClaims" | "levelClaims"> }
  | { kind: "operator" };

class PhisSecretInstanceRefusal extends Error {
  readonly code: PhisSecretInstanceErrorCode;

  constructor(code: PhisSecretInstanceErrorCode, message: string) {
    super(message);
    this.name = "PhisSecretInstanceError";
    this.code = code;
  }
}

/** A refusal (`PhisSecretInstanceError`); `message` is fixed text and never carries a value. */
export function phisSecretInstanceError(code: PhisSecretInstanceErrorCode, message: string): Error & { code: PhisSecretInstanceErrorCode } {
  return new PhisSecretInstanceRefusal(code, message);
}

/** The HTTP status a refusal answers with. */
export function phisSecretInstanceErrorStatus(code: PhisSecretInstanceErrorCode) {
  switch (code) {
    case "invalid": return 400;
    case "forbidden": return 403;
    case "not_found": return 404;
    case "conflict": return 409;
    default: return 500;
  }
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;

/** An instance id as Core writes it (a lowercase UUID), or null for anything else. */
export function readPhisSecretInstanceId(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const id = value.trim().toLowerCase();
  return UUID_PATTERN.test(id) ? id : null;
}

/** The kind `key` of a manifest, or null. */
export function findPhisSecretKind(manifest: Pick<PhisAddonManifestV1, "secretKinds"> | undefined, key: string): PhisAddonSecretKind | null {
  return manifest?.secretKinds?.find((kind) => kind.key === key) ?? null;
}

/** Whether the actor holds the Site Admin's authority over secrets: the Admin role, or the host operator. */
export function isPhisSecretSiteAdmin(actor: PhisSecretInstanceActor) {
  return actor.kind === "operator" || hasPhiBaseRole(actor.subject, PhiBaseRole.Admin);
}

/**
 * Whether the actor may create, replace and withdraw instances of a kind: the Site Admin always, a
 * Manager on the owner Add-on's own ladder where the kind says `ManagerMayManage`, nobody else.
 */
export function mayManagePhisSecretKind(actor: PhisSecretInstanceActor, addonId: string, kind: PhisAddonSecretKind) {
  if (isPhisSecretSiteAdmin(actor)) return true;
  if (actor.kind !== "user" || (kind.flags & PhisAddonSecretKindFlag.ManagerMayManage) === 0) return false;
  return hasPhiLevel(actor.subject, addonId as PhiLadderKey, PhiGroupMembershipFlags.Manager);
}

/** Whether the actor may grant instances of a kind: the Site Admin, for a `Shareable` kind. */
export function mayGrantPhisSecretKind(actor: PhisSecretInstanceActor, kind: PhisAddonSecretKind) {
  return isPhisSecretSiteAdmin(actor) && (kind.flags & PhisAddonSecretKindFlag.Shareable) !== 0;
}

const CONTROL = /[\u0000-\u001f\u007f]/u;

/** A label as the instance keeps it: trimmed, one line, 1 to `max` characters. */
export function readPhisSecretInstanceText(value: unknown, max: number, what: string): string {
  const text = typeof value === "string" ? value.trim() : "";
  if (!text || text.length > max || CONTROL.test(text)) {
    throw phisSecretInstanceError("invalid", `${what} must be one line of 1 to ${max} characters.`);
  }
  return text;
}

/** An instance's label. */
export const readPhisSecretInstanceLabel = (value: unknown) =>
  readPhisSecretInstanceText(value, PHIS_SECRET_INSTANCE_LABEL_MAX, "label");

/** What `bindInstance` records. */
export const readPhisSecretInstanceBoundLabel = (value: unknown) =>
  readPhisSecretInstanceText(value, PHIS_SECRET_INSTANCE_BOUND_LABEL_MAX, "boundLabel");

/** The whole set of a kind's values, split as Core keeps them. */
export type PhisSecretInstanceValues = {
  /** Public fields that are set, by declared name: stored in plain text on the instance. */
  publicFields: Record<string, string>;
  /** Secret fields that are set, by declared name: each sealed into its own row. */
  secretFields: { name: string; value: string }[];
};

/**
 * Reads the values of one create or replace against the kind: every declared field and nothing else,
 * each a text within its `maxLength` (UTF-8 bytes), a required field set, a field that is not `Multiline`
 * on one line. An optional field that is absent or empty is cleared. Errors name the field and never
 * echo what was sent.
 */
export function readPhisSecretInstanceValues(kind: PhisAddonSecretKind, value: unknown): PhisSecretInstanceValues {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw phisSecretInstanceError("invalid", "fields must be an object of the kind's fields.");
  }
  const sent = value as Record<string, unknown>;
  for (const name of Object.keys(sent)) {
    if (!kind.fields.some((field) => field.name === name)) {
      throw phisSecretInstanceError("invalid", `fields carries a field kind ${kind.key} does not declare.`);
    }
  }
  const result: PhisSecretInstanceValues = { publicFields: {}, secretFields: [] };
  for (const field of kind.fields) {
    const raw = sent[field.name];
    if (raw !== undefined && typeof raw !== "string") {
      throw phisSecretInstanceError("invalid", `fields.${field.name} must be text.`);
    }
    const text = raw ?? "";
    if (text.trim() === "") {
      if ((field.flags & PhisAddonSecretFieldFlag.Optional) === 0) {
        throw phisSecretInstanceError("invalid", `fields.${field.name} is required.`);
      }
      continue;
    }
    if (text.includes("\u0000")) {
      throw phisSecretInstanceError("invalid", `fields.${field.name} carries a character no field may hold.`);
    }
    if ((field.flags & PhisAddonSecretFieldFlag.Multiline) === 0 && /[\r\n]/u.test(text)) {
      throw phisSecretInstanceError("invalid", `fields.${field.name} must be one line.`);
    }
    const max = field.maxLength ?? PHIS_ADDON_SECRET_FIELD_MAX_LENGTH_DEFAULT;
    if (Buffer.byteLength(text, "utf8") > max) {
      throw phisSecretInstanceError("invalid", `fields.${field.name} is longer than ${max} bytes.`);
    }
    if ((field.flags & PhisAddonSecretFieldFlag.Public) !== 0) {
      result.publicFields[field.name] = text;
    } else {
      result.secretFields.push({ name: field.name, value: text });
    }
  }
  return result;
}

/**
 * The enabled Add-ons that require `secrets:v1` and declare a handler for `secret-instance.changed`: the
 * only ones the event is written for. Pure, so the server and the CLI read their entries the same way.
 */
export function listPhisSecretInstanceListenersOf(
  entries: Record<string, { flags: number; manifest: Pick<PhisAddonManifestV1, "eventHandlers" | "requiredCoreCapabilities"> }>,
): string[] {
  return Object.entries(entries)
    .filter(([, entry]) => (entry.flags & PhisAddonInstallationFlag.Enabled) !== 0
      && entry.manifest.requiredCoreCapabilities.includes(PHIS_CORE_CAPABILITIES.secrets)
      && (entry.manifest.eventHandlers ?? []).some((handler) => handler.event === PHIS_ADDON_EVENTS.secretInstanceChanged))
    .map(([addonId]) => addonId)
    .sort();
}

/** The manifests of the enabled Add-ons, by id, as the instances read them. */
export function phisSecretInstanceManifestsOf(
  entries: Record<string, { flags: number; manifest: PhisSecretInstanceManifest }>,
): Map<string, PhisSecretInstanceManifest> {
  return new Map(Object.entries(entries)
    .filter(([, entry]) => (entry.flags & PhisAddonInstallationFlag.Enabled) !== 0)
    .map(([addonId, entry]) => [addonId, entry.manifest]));
}
