import "server-only";

import type { PhisAccessLogCapabilityV1 } from "./contract.ts";
import { readPhisAddonAccessLogGrant } from "@/db/access-log-grants.mts";
import { listPhisAccessSources, readPhisAccessRecords } from "@/db/access-records";
import { loadPhisAccessSiteState } from "@/lib/site-access-log";
import { getPool } from "@/lib/db";
import { phisAccessFieldBitsOf } from "@/lib/constants/access-log";
import { readPhisAccessLogAsked } from "./access-log-access.ts";
import type { PhisAddonManifestV1 } from "./contract.ts";

export class PhisAddonAccessLogError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PhisAddonAccessLogError";
  }
}

/**
 * `access-log:v1`: the Site's access records by cursor (SERVER_ADDONS.md).
 *
 * Bound to the Site and to the Add-on. Every call looks the Site's grant up again, so a withdrawal takes effect
 * at once; what the Add-on sees of the optional fields is the grant's intersection with the manifest's
 * `accessLog.fields`, and the rest is null in every record. Without a grant a call throws: no grant, no records.
 * Core keeps no consumer state. An unverified hook gets calls that throw.
 */
export function buildPhisAddonAccessLogCapability(input: {
  addonId: string;
  siteId: number;
  manifest: Pick<PhisAddonManifestV1, "accessLog">;
  unauthenticated?: boolean;
}): PhisAccessLogCapabilityV1 {
  const { addonId, siteId } = input;
  const asked = phisAccessFieldBitsOf(readPhisAccessLogAsked(input.manifest));
  const requireGrant = async (call: string) => {
    if (input.unauthenticated) {
      throw new PhisAddonAccessLogError(
        `${addonId} called accessLog.${call} from an unverified hook; reading access records needs a job, a route, a command or a verified hook.`,
      );
    }
    const grant = await readPhisAddonAccessLogGrant(getPool(), { siteId, addonId });
    if (!grant) {
      throw new PhisAddonAccessLogError(`${addonId} holds no access-log grant on this Site; the Site's admin grants it (phis addon access-log).`);
    }
    return grant.fields & asked;
  };
  return Object.freeze({
    async read({ after, limit }) {
      const fields = await requireGrant("read");
      if (!Number.isInteger(limit) || limit < 1) {
        throw new PhisAddonAccessLogError("accessLog.read: limit must be a positive integer.");
      }
      if (after !== null && typeof after !== "string") {
        throw new PhisAddonAccessLogError("accessLog.read: after is the next of a previous answer, or null.");
      }
      return readPhisAccessRecords(siteId, { after, limit, fields });
    },
    async sources() {
      await requireGrant("sources");
      const state = await loadPhisAccessSiteState(siteId);
      if (!state) return [];
      return (await listPhisAccessSources(siteId, state)).map((source) => ({
        id: source.id,
        kind: source.kind,
        origin: source.origin,
        lastAt: source.lastAt,
        oldestTs: source.oldestTs,
        lagging: source.lagging,
        dropped: source.dropped,
      }));
    },
  } satisfies PhisAccessLogCapabilityV1);
}
