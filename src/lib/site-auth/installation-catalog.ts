import "server-only";

import {
  countSiteUserIdentitiesByIssuers,
  listAuthProviderInstallations,
  listSiteAuthMethods,
  type AuthProviderInstallation,
} from "@/db/site-auth";
import { buildAppleClientSecret } from "@/lib/site-auth/apple-client-secret";
import {
  findAuthProviderCatalogEntry,
  serializeAuthInstallation,
  wouldRetainPrimaryLogin,
  type PhiAuthLoginChange,
} from "@/lib/site-auth/installation-config";
import { hasSiteAuthSecrets, readSiteAuthSecret } from "@/lib/site-auth/secret-store";
import { normalizeString } from "@/lib/helpers/request";

export {
  PHI_AUTH_PROVIDER_CATALOG,
  buildAuthInstallationCallbackUrl,
  buildAuthInstallationConfig,
  deriveAuthInstallationIssuer,
  findAuthProviderCatalogEntry,
  normalizeAuthInstallationKey,
  normalizeAuthInstallationSecret,
  serializeAuthInstallation,
  type PhiAuthProviderCatalogEntry,
} from "@/lib/site-auth/installation-config";

/**
 * The client secret a token request sends: the stored secret itself, or for Apple one signed with the
 * stored key just now.
 */
export function resolveAuthInstallationClientSecret(
  installation: Pick<AuthProviderInstallation, "providerKey" | "clientId" | "config">,
  storedSecret: string,
) {
  if (!findAuthProviderCatalogEntry(installation.providerKey)?.signingKeyMode) {
    return storedSecret;
  }
  return buildAppleClientSecret({
    teamId: typeof installation.config.teamId === "string" ? installation.config.teamId : "",
    keyId: typeof installation.config.keyId === "string" ? installation.config.keyId : "",
    clientId: installation.clientId,
    signingKey: storedSecret,
  });
}

export async function listSerializedAuthInstallations(siteId: number, sitePublicUrl: string) {
  const [installations, methods] = await Promise.all([
    listAuthProviderInstallations(siteId),
    listSiteAuthMethods(siteId, "primary"),
  ]);
  const methodByInstallation = new Map(
    methods
      .filter((method) => method.providerInstallationKey)
      .map((method) => [method.providerInstallationKey!, method]),
  );
  const identityCountByIssuer = await countSiteUserIdentitiesByIssuers(
    siteId,
    [...new Set(installations.map((installation) => installation.issuer))],
  );
  const configuredSecrets = await hasSiteAuthSecrets(
    installations.map((installation) => installation.secretReference),
  );
  return installations.map((installation) =>
    serializeAuthInstallation(
      installation,
      methodByInstallation.get(installation.installationKey) ?? null,
      sitePublicUrl,
      configuredSecrets,
      identityCountByIssuer.get(installation.issuer) ?? 0,
    ));
}

/** `wouldRetainPrimaryLogin` over the Site's stored installations and methods. */
export async function siteWouldRetainPrimaryLogin(siteId: number, change: PhiAuthLoginChange) {
  const [installations, methods] = await Promise.all([
    listAuthProviderInstallations(siteId),
    listSiteAuthMethods(siteId, "primary"),
  ]);
  const configuredSecrets = await hasSiteAuthSecrets(
    installations.map((entry) => entry.secretReference),
  );
  return wouldRetainPrimaryLogin(installations, methods, configuredSecrets, change);
}

/**
 * Validates one installation according to the provider's declared test capability. Microsoft
 * runs a real client-credentials round trip; discovery providers verify issuer metadata; a
 * provider without a probe reports not-testable rather than a fake pass.
 */
export async function testAuthInstallation(
  installation: AuthProviderInstallation,
): Promise<{ status: "ok" | "failed" | "not-testable"; detail: string | null }> {
  const catalogEntry = findAuthProviderCatalogEntry(installation.providerKey);
  if (!catalogEntry || catalogEntry.testCapability === "none") {
    return { status: "not-testable", detail: null };
  }
  const storedSecret = await readSiteAuthSecret(installation.secretReference);
  if (!storedSecret) {
    return { status: "failed", detail: "Client secret is not configured." };
  }
  let clientSecret: string;
  try {
    clientSecret = resolveAuthInstallationClientSecret(installation, storedSecret);
  } catch {
    return {
      status: "failed",
      detail: "The client secret cannot be signed: Team ID, Key ID and the .p8 key are all needed.",
    };
  }

  try {
    const discoveryUrl = new URL(
      ".well-known/openid-configuration",
      `${installation.issuer.replace(/\/+$/, "")}/`,
    );
    const discoveryResponse = await fetch(discoveryUrl, {
      headers: { accept: "application/json" },
      cache: "no-store",
      signal: AbortSignal.timeout(10_000),
    });
    const discovery = (await discoveryResponse.json().catch(() => null)) as
      | { issuer?: string; token_endpoint?: string }
      | null;
    if (!discoveryResponse.ok || typeof discovery?.issuer !== "string") {
      return { status: "failed", detail: `Discovery failed (${discoveryResponse.status}).` };
    }
    if (catalogEntry.testCapability === "discovery") {
      if (discovery.issuer !== installation.issuer) {
        return { status: "failed", detail: "Discovery issuer does not match the installation." };
      }
      return { status: "ok", detail: "Discovery verified." };
    }

    // Round-trip providers: the multi-tenant Microsoft issuers (common/organizations/consumers)
    // publish a templated discovery issuer and cannot mint client-credentials tokens, so only a
    // concrete tenant id gets the real round trip; the shared tenants verify discovery reachability.
    const tenant = normalizeString(installation.config.tenant) || "common";
    if (!/^[a-f0-9-]{36}$/i.test(tenant)) {
      return { status: "ok", detail: "Discovery verified. A credential round trip requires a tenant id." };
    }
    if (typeof discovery.token_endpoint !== "string") {
      return { status: "failed", detail: "Discovery exposes no token endpoint." };
    }
    const tokenResponse = await fetch(discovery.token_endpoint, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
      body: new URLSearchParams({
        grant_type: "client_credentials",
        client_id: installation.clientId,
        client_secret: clientSecret,
        scope: "https://graph.microsoft.com/.default",
      }),
      cache: "no-store",
      signal: AbortSignal.timeout(10_000),
    });
    const tokenPayload = (await tokenResponse.json().catch(() => null)) as
      | { access_token?: string; error?: string; error_description?: string }
      | null;
    if (tokenResponse.ok && typeof tokenPayload?.access_token === "string") {
      return { status: "ok", detail: "Client credentials verified." };
    }
    return {
      status: "failed",
      detail: tokenPayload?.error_description?.slice(0, 256) ??
        tokenPayload?.error ??
        `Token endpoint rejected the credentials (${tokenResponse.status}).`,
    };
  } catch (error) {
    return {
      status: "failed",
      detail: error instanceof Error ? error.message.slice(0, 256) : "Validation request failed.",
    };
  }
}
