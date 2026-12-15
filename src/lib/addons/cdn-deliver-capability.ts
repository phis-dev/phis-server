import "server-only";

import type { PhisCdnDeliverCapabilityV1, PhisCdnMintRequestV1, PhisCdnMintResultV1 } from "./contract.ts";
import { readPhisSecret } from "@/db/server-secrets";
import { mintPhisCdnAddress, phisCdnError } from "@/lib/cdn-deliver.mts";
import { getPool } from "@/lib/db";
import { logRuntimeEvent } from "@/lib/log";
import { requirePhiSecretKeyring } from "@/lib/secrets/resolver";

/**
 * `cdn-deliver:v1`: a short-lived signed address for a Private file of the Site's CDN (`mintPhisCdnAddress`).
 *
 * Bound to the Site, the calling Add-on and the acting user. Minting for the acting user needs nothing but
 * the capability; another subject needs the manifest's `cdn.deliver.onBehalf`, and Core still checks the
 * file's `requires` against it. A job, a route or a command gets it; an unverified hook gets calls that
 * throw `forbidden`, because nobody stands behind such a request to hand bytes to.
 */
export function buildPhisAddonCdnDeliverCapability(input: {
  addonId: string;
  siteId: number;
  siteKey: string | null;
  actorUserId: number | null;
  /** The manifest declares `cdn.deliver.onBehalf`. */
  onBehalf: boolean;
  unauthenticated?: boolean;
}): PhisCdnDeliverCapabilityV1 {
  return Object.freeze({
    async mint(request: PhisCdnMintRequestV1): Promise<PhisCdnMintResultV1> {
      if (input.unauthenticated) {
        throw phisCdnError("forbidden", `${input.addonId} called cdnDeliver.mint from an unverified hook; minting needs a job, a route or a command.`);
      }
      const result = await mintPhisCdnAddress(getPool(), {
        siteId: input.siteId,
        addonId: input.addonId,
        actorUserId: input.actorUserId,
        onBehalf: input.onBehalf,
        readSecret: (reference) => readPhisSecret(reference, requirePhiSecretKeyring()),
      }, request);
      if (!result.ok && result.refusal === "not-configured") {
        logRuntimeEvent("warn", "cdn.mint.not_configured", {
          message: result.message,
          ...(input.siteKey ? { siteKey: input.siteKey } : {}),
          pluginKey: input.addonId,
          meta: { addonId: input.addonId, key: request?.key ?? null },
        });
      }
      return result;
    },
  } satisfies PhisCdnDeliverCapabilityV1);
}
