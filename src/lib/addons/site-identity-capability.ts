import "server-only";

import type { PhisSiteIdentityCapabilityV1 } from "./contract.ts";
import { ensurePhisSiteIdentityWithDb, signWithPhisSiteIdentityWithDb } from "@/db/site-identity.mts";
import { getPool } from "@/lib/db";
import { readPhiSecretEncryptionKey } from "@/lib/secrets/resolver";

export class PhisAddonSiteIdentityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PhisAddonSiteIdentityError";
  }
}

/**
 * `site-identity:v1`: the Site's stable UUID and public key, and signing under the calling Add-on's id.
 *
 * Bound to the Site and to the Add-on: the Add-on id that goes into the signed text is the manifest's,
 * closed over here, so no argument can name another Add-on, and no call names another Site. The private key
 * is read, used and dropped inside Core (`src/db/site-identity.mts`). Core decides nothing about licences:
 * what the statement means is between the Add-on and whoever verifies it.
 *
 * A job, a route, a command, an event handler and a verified hook get it; an unverified hook gets a
 * capability whose every call throws, as `cdnPublish` does -- nobody stands behind such a request, and the
 * first call makes a key, which is a change.
 */
export function buildPhisAddonSiteIdentityCapability(input: {
  addonId: string;
  siteId: number;
  unauthenticated?: boolean;
}): PhisSiteIdentityCapabilityV1 {
  const { addonId, siteId } = input;
  const refuseUnverified = (call: string) => {
    if (input.unauthenticated) {
      throw new PhisAddonSiteIdentityError(
        `${addonId} called siteIdentity.${call} from an unverified hook; the Site's identity needs a job, a route, a command or a verified hook.`,
      );
    }
  };
  return Object.freeze({
    async read() {
      refuseUnverified("read");
      return ensurePhisSiteIdentityWithDb(getPool(), siteId, readPhiSecretEncryptionKey);
    },
    async sign(request) {
      refuseUnverified("sign");
      return signWithPhisSiteIdentityWithDb(
        getPool(),
        { siteId, addonId, purpose: request?.purpose, payload: request?.payload },
        readPhiSecretEncryptionKey,
      );
    },
  } satisfies PhisSiteIdentityCapabilityV1);
}
