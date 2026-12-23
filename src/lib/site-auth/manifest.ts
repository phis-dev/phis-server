import "server-only";

import { readSiteAuthSettings } from "@/db/site-auth";
import {
  PHI_CORE_AUTH_METHODS,
  isPhiCoreAuthMethodStage,
  PHI_AUTH_PASSWORD_MIN_LENGTH_RANGE,
  type PhiPublicAuthManifest,
} from "@/lib/site-auth/contracts";
import { hasSiteAuthSecrets } from "@/lib/site-auth/secret-store";

const IMPLEMENTED_METHODS = new Set(["password", "passkey", "google", "apple", "github", "microsoft"]);

/** Where each method without a provider installation starts: the password form posts, a passkey asks for options. */
const LOCAL_METHOD_START_PATHS: Record<string, string> = {
  password: "/api/auth/password/login",
  passkey: "/api/auth/passkey/login/options",
};

export async function buildPublicAuthManifest(siteId: number): Promise<PhiPublicAuthManifest> {
  const { policy, methods } = await readSiteAuthSettings(siteId);
  // Whether a provider is configured, asked once for all of them. This is a public endpoint, and the
  // answer is a row count rather than a plaintext -- decrypting per provider to learn it would be work
  // nobody asked for.
  const configuredSecrets = await hasSiteAuthSecrets(
    methods.map((method) => method.provider?.secretReference ?? null),
  );
  return {
    version: 1,
    registrationMode: policy?.registrationMode ?? "disabled",
    passwordMinLength: policy?.passwordPolicy.minLength ?? PHI_AUTH_PASSWORD_MIN_LENGTH_RANGE.default,
    methods: methods
      .filter((method) => {
        if (
          !method.enabled ||
          !IMPLEMENTED_METHODS.has(method.methodKey) ||
          !isPhiCoreAuthMethodStage(method.methodKey, method.stage)
        ) {
          return false;
        }
        if (!method.providerInstallationKey) {
          // A passkey is listed for passwordless sign-in only; as a second factor the workflow offers it.
          return method.methodKey === "password" ||
            (method.methodKey === "passkey" && method.stage === "primary");
        }
        return Boolean(
          method.provider?.enabled &&
          method.provider.secretReference &&
          configuredSecrets.has(method.provider.secretReference),
        );
      })
      .map((method) => {
        const fallback = PHI_CORE_AUTH_METHODS[method.methodKey as keyof typeof PHI_CORE_AUTH_METHODS];
        return {
          methodKey: method.methodKey,
          stage: method.stage,
          label: typeof method.presentation.label === "string"
            ? method.presentation.label
            : fallback?.label ?? method.methodKey,
          // The Site's own mark if it set one, the provider's otherwise -- the same fall back the label
          // above takes, because a button with a name and no mark reads as the odd one out in a row.
          ...(typeof method.presentation.icon === "string"
            ? { icon: method.presentation.icon }
            : "icon" in (fallback ?? {}) && typeof (fallback as { icon?: unknown }).icon === "string"
              ? { icon: (fallback as { icon: string }).icon }
              : {}),
          ...(method.providerInstallationKey
            ? { installationKey: method.providerInstallationKey }
            : {}),
          startPath: !method.providerInstallationKey
            ? LOCAL_METHOD_START_PATHS[method.methodKey]!
            : `/api/auth/providers/${encodeURIComponent(method.methodKey)}/start?installation=${encodeURIComponent(method.providerInstallationKey ?? "")}`,
        };
      }),
  };
}
