import type { AuthProviderInstallation, SiteAuthMethod } from "../../db/site-auth-config.mts";
import { buildPhiAuthSecretReference } from "../secrets/reference.ts";
import {
  buildAuthInstallationConfig,
  deriveAuthInstallationIssuer,
  findAuthProviderCatalogEntry,
  normalizeAuthInstallationKey,
  normalizeAuthInstallationSecret,
  wouldRetainPrimaryLogin,
} from "./installation-config.ts";

/**
 * Creating and changing an identity provider installation: the one set of checks and writes behind the Admin
 * routes and `phis auth provider add|set`. The body is the routes' JSON body.
 */

export type PhiAuthInstallationStore = {
  listInstallations: () => Promise<AuthProviderInstallation[]>;
  /** The primary-stage methods. */
  listMethods: () => Promise<Pick<SiteAuthMethod, "methodKey" | "providerInstallationKey" | "enabled" | "sortOrder" | "presentation">[]>;
  allowedCallbackOrigins: () => Promise<readonly string[]>;
  configuredSecrets: (references: (string | null)[]) => Promise<ReadonlySet<string>>;
  writeSecret: (reference: string, value: string) => Promise<unknown>;
  upsertInstallation: (installation: AuthProviderInstallation) => Promise<unknown>;
  upsertMethod: (method: Omit<SiteAuthMethod, "provider">) => Promise<unknown>;
};

type Site = { siteId: number; siteKey: string };

export type PhiAuthInstallationWriteResult =
  | { ok: true; installationKey: string; providerKey: string }
  | { ok: false; status: 400 | 404 | 409; error: string };

function normalizeString(value: unknown) {
  return typeof value === "string" ? value.trim() : "";
}

function refuse(status: 400 | 404 | 409, error: string): PhiAuthInstallationWriteResult {
  return { ok: false, status, error };
}

const CALLBACK_REFUSAL = "callbackOrigin must be listed in the Site's allowedCallbackOrigins policy.";

export async function createPhiAuthInstallation(
  store: PhiAuthInstallationStore,
  site: Site,
  body: Record<string, unknown>,
): Promise<PhiAuthInstallationWriteResult> {
  const installationKey = normalizeAuthInstallationKey(body.installationKey);
  if (!installationKey) {
    return refuse(400, "installationKey must be a lowercase slug.");
  }
  const catalogEntry = findAuthProviderCatalogEntry(normalizeString(body.providerKey));
  if (!catalogEntry) {
    return refuse(400, "Unknown provider.");
  }
  const clientId = normalizeString(body.clientId);
  if (!clientId) {
    return refuse(400, "clientId is required.");
  }
  if (typeof body.enabled !== "boolean") {
    return refuse(400, "enabled must be a boolean.");
  }
  const existing = await store.listInstallations();
  if (existing.some((entry) => entry.installationKey === installationKey)) {
    return refuse(409, "installationKey is already in use.");
  }

  const configResult = buildAuthInstallationConfig(catalogEntry, {}, body);
  if ("error" in configResult) {
    return refuse(400, configResult.error);
  }
  const { config } = configResult;
  const issuer = deriveAuthInstallationIssuer(catalogEntry.providerKey, config);
  if (!issuer) {
    return refuse(400, "Invalid provider tenant.");
  }

  let callbackOrigin: string | null = null;
  if (body.callbackOrigin != null && normalizeString(body.callbackOrigin)) {
    const requestedOrigin = normalizeString(body.callbackOrigin);
    if (!(await store.allowedCallbackOrigins()).includes(requestedOrigin)) {
      return refuse(400, CALLBACK_REFUSAL);
    }
    callbackOrigin = requestedOrigin;
  }

  let secretReference: string | null = null;
  const clientSecret = normalizeString(body.clientSecret);
  if (clientSecret) {
    const secret = normalizeAuthInstallationSecret(catalogEntry, clientSecret);
    if ("error" in secret) {
      return refuse(400, secret.error);
    }
    secretReference = buildPhiAuthSecretReference(site.siteKey, installationKey);
    await store.writeSecret(secretReference, secret.secret);
  }

  await store.upsertInstallation({
    siteId: site.siteId,
    installationKey,
    providerKey: catalogEntry.providerKey,
    issuer,
    clientId,
    secretReference,
    config,
    enabled: body.enabled,
    callbackOrigin,
    validation: null,
  });
  await store.upsertMethod({
    siteId: site.siteId,
    methodKey: catalogEntry.providerKey,
    stage: "primary",
    providerInstallationKey: installationKey,
    enabled: false,
    sortOrder: 10,
    presentation: { label: catalogEntry.label },
  });
  return { ok: true, installationKey, providerKey: catalogEntry.providerKey };
}

export async function patchPhiAuthInstallation(
  store: PhiAuthInstallationStore,
  site: Site,
  installationKey: string,
  body: Record<string, unknown>,
): Promise<PhiAuthInstallationWriteResult> {
  const installations = await store.listInstallations();
  const existing = installations.find((entry) => entry.installationKey === installationKey);
  if (!existing) {
    return refuse(404, "Unknown installation.");
  }
  const catalogEntry = findAuthProviderCatalogEntry(existing.providerKey);
  if (!catalogEntry) {
    return refuse(400, "Unknown provider.");
  }

  const clientId = body.clientId === undefined ? existing.clientId : normalizeString(body.clientId);
  if (!clientId) {
    return refuse(400, "clientId is required.");
  }
  if (body.enabled !== undefined && typeof body.enabled !== "boolean") {
    return refuse(400, "enabled must be a boolean.");
  }
  if (body.loginEnabled !== undefined && typeof body.loginEnabled !== "boolean") {
    return refuse(400, "loginEnabled must be a boolean.");
  }
  const sortOrder = body.sortOrder === undefined || body.sortOrder === null ? undefined : body.sortOrder;
  if (sortOrder !== undefined && !Number.isSafeInteger(sortOrder)) {
    return refuse(400, "sortOrder must be an integer.");
  }

  const configResult = buildAuthInstallationConfig(catalogEntry, existing.config, body);
  if ("error" in configResult) {
    return refuse(400, configResult.error);
  }
  const { config } = configResult;
  const issuer = deriveAuthInstallationIssuer(existing.providerKey, config);
  if (!issuer) {
    return refuse(400, "Invalid provider tenant.");
  }

  let callbackOrigin = existing.callbackOrigin;
  if (body.callbackOrigin !== undefined) {
    const requestedOrigin = normalizeString(body.callbackOrigin);
    if (!requestedOrigin) {
      callbackOrigin = null;
    } else {
      if (!(await store.allowedCallbackOrigins()).includes(requestedOrigin)) {
        return refuse(400, CALLBACK_REFUSAL);
      }
      callbackOrigin = requestedOrigin;
    }
  }

  const enabled = body.enabled === undefined ? existing.enabled : body.enabled === true;
  const methods = await store.listMethods();
  const currentMethod = methods.find((method) =>
    method.methodKey === existing.providerKey && method.providerInstallationKey === installationKey) ?? null;
  const loginEnabled = body.loginEnabled === undefined
    ? currentMethod?.enabled ?? false
    : body.loginEnabled === true;

  if ((!enabled && existing.enabled) || (!loginEnabled && currentMethod?.enabled)) {
    const configured = await store.configuredSecrets(installations.map((entry) => entry.secretReference));
    const retains = wouldRetainPrimaryLogin(installations, methods, configured, {
      ...(enabled ? {} : { disabledInstallationKey: installationKey }),
      ...(loginEnabled ? {} : { disabledLoginInstallationKey: installationKey }),
    });
    if (!retains) {
      return refuse(409, "This change would leave the site without any enabled login method.");
    }
  }

  let secretReference = existing.secretReference;
  const clientSecret = normalizeString(body.clientSecret);
  // The signing ids are credentials too: a changed Team ID or Key ID is a different client secret.
  const configChanged = issuer !== existing.issuer ||
    clientId !== existing.clientId ||
    ["teamId", "keyId"].some((key) => config[key] !== existing.config[key]);
  if (clientSecret) {
    const secret = normalizeAuthInstallationSecret(catalogEntry, clientSecret);
    if ("error" in secret) {
      return refuse(400, secret.error);
    }
    secretReference = buildPhiAuthSecretReference(site.siteKey, installationKey);
    await store.writeSecret(secretReference, secret.secret);
  }

  await store.upsertInstallation({
    siteId: site.siteId,
    installationKey,
    providerKey: existing.providerKey,
    issuer,
    clientId,
    secretReference,
    config,
    enabled,
    callbackOrigin,
    // A credential or issuer change invalidates the last test result.
    validation: configChanged || clientSecret ? null : existing.validation,
  });
  await store.upsertMethod({
    siteId: site.siteId,
    methodKey: existing.providerKey,
    stage: "primary",
    providerInstallationKey: installationKey,
    enabled: loginEnabled,
    sortOrder: (sortOrder as number | undefined) ?? currentMethod?.sortOrder ?? 10,
    presentation: currentMethod?.presentation ?? { label: catalogEntry.label },
  });
  return { ok: true, installationKey, providerKey: existing.providerKey };
}
