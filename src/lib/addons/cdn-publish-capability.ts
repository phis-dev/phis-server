import "server-only";

import type {
  PhisCdnImportRequestV1,
  PhisCdnImportResultV1,
  PhisCdnLinkRequestV1,
  PhisCdnLinkResultV1,
  PhisCdnPublishCapabilityV1,
  PhisCdnPutRequestV1,
  PhisCdnPutResultV1,
  PhisCdnWithdrawRequestV1,
  PhisCdnWithdrawResultV1,
} from "./contract.ts";
import type { SiteCdnRecord } from "@/db/site-cdn.mts";
import { withdrawPhisAddonCdnFile } from "@/lib/cdn-catalogue.mts";
import { importPhisCdnFile, linkPhisCdnFile, putPhisCdnFile, type PhisCdnAddonCaller } from "@/lib/cdn-publish.mts";
import { openPhisCdnTarget, readPhisCdnSiteLimits } from "@/lib/cdn-server";
import { getPool } from "@/lib/db";
import { logRuntimeEvent } from "@/lib/log";

export class PhisAddonCdnPublishError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PhisAddonCdnPublishError";
  }
}

/**
 * `cdn-publish:v1`: putting a file into the Site's CDN catalogue from an address Core fetches itself,
 * recording it as a link, or storing small bytes the Add-on generated (`put`), and withdrawing what the
 * Add-on put there (`withdraw`).
 *
 * Bound to the Site and to the calling Add-on, which becomes the file's origin -- and which can therefore
 * only publish under a name that is new or holds nothing but its own. Every hop of an import is on the
 * Site's import hosts (`phis cdn import-hosts`), read at each call so an operator's change applies without a restart. A job, a
 * route or a command gets it; an unverified hook gets a capability whose every call throws, as
 * `mediaRelease` does, because nobody stands behind such a request.
 */
export function buildPhisAddonCdnPublishCapability(input: {
  addonId: string;
  siteId: number;
  siteKey: string;
  unauthenticated?: boolean;
}): PhisCdnPublishCapabilityV1 {
  const { addonId, siteId, siteKey } = input;

  const refuseUnverified = (call: string) => {
    if (input.unauthenticated) {
      throw new PhisAddonCdnPublishError(
        `${addonId} called cdnPublish.${call} from an unverified hook; publishing under the Site's name needs a job, a route or a command.`,
      );
    }
  };

  async function caller(cdn: SiteCdnRecord | undefined): Promise<PhisCdnAddonCaller> {
    const { maxObjectBytes } = await readPhisCdnSiteLimits(siteId);
    return {
      addonId,
      importHosts: cdn?.importHosts ?? [],
      maxObjectBytes,
      onRefusal: ({ code, message, key }) => {
        logRuntimeEvent("warn", "cdn.import.refused", {
          message,
          siteKey,
          pluginKey: addonId,
          meta: { addonId, refusal: code, key },
        });
      },
      onLinkMoved: ({ key, from, to }) => {
        logRuntimeEvent("info", "cdn.link.moved", {
          message: `${addonId} linked ${key} again from another address of the same bytes.`,
          siteKey,
          pluginKey: addonId,
          meta: { addonId, key, storage: "link", previousSourceUrl: from, sourceUrl: to },
        });
      },
      onInterrupted: ({ key, reason, message, partsHeld, partsTotal }) => {
        logRuntimeEvent("warn", "cdn.import.interrupted", {
          message: `The import of ${key} was interrupted and is kept to be carried on: ${message}`,
          siteKey,
          pluginKey: addonId,
          meta: { addonId, key, reason, partsHeld, partsTotal },
        });
      },
      onResumed: ({ key, partsReused }) => {
        logRuntimeEvent("info", "cdn.import.resumed", {
          message: `${addonId} carries on the import of ${key}.`,
          siteKey,
          pluginKey: addonId,
          meta: { addonId, key, partsReused },
        });
      },
    };
  }

  return Object.freeze({
    async import(request: PhisCdnImportRequestV1, options?: { signal?: AbortSignal }): Promise<PhisCdnImportResultV1> {
      refuseUnverified("import");
      const target = await openPhisCdnTarget(siteId, siteKey);
      const result = await importPhisCdnFile(getPool(), target, request, await caller(target?.cdn), options?.signal ? { signal: options.signal } : {});
      if (result.ok && result.flags === 0) {
        logRuntimeEvent("info", "cdn.published", {
          message: `${addonId} imported ${result.file.key}.`,
          siteKey,
          pluginKey: addonId,
          meta: { addonId, key: result.file.key, sizeBytes: result.file.sizeBytes, sourceUrl: request.url },
        });
      }
      return result;
    },

    async link(request: PhisCdnLinkRequestV1): Promise<PhisCdnLinkResultV1> {
      refuseUnverified("link");
      const target = await openPhisCdnTarget(siteId, siteKey);
      const result = await linkPhisCdnFile(getPool(), target, request, await caller(target?.cdn));
      if (result.ok && result.flags === 0) {
        logRuntimeEvent("info", "cdn.published", {
          message: `${addonId} linked ${result.file.key}.`,
          siteKey,
          pluginKey: addonId,
          meta: { addonId, key: result.file.key, storage: "link", sourceUrl: request.url },
        });
      }
      return result;
    },

    async put(request: PhisCdnPutRequestV1): Promise<PhisCdnPutResultV1> {
      refuseUnverified("put");
      const target = await openPhisCdnTarget(siteId, siteKey);
      const result = await putPhisCdnFile(getPool(), target, request, await caller(target?.cdn));
      if (result.ok && result.flags === 0) {
        logRuntimeEvent("info", "cdn.published", {
          message: `${addonId} put ${result.file.key}.`,
          siteKey,
          pluginKey: addonId,
          meta: { addonId, key: result.file.key, sizeBytes: result.file.sizeBytes, sha256: result.file.sha256, storage: "put" },
        });
      }
      return result;
    },

    async withdraw(request: PhisCdnWithdrawRequestV1): Promise<PhisCdnWithdrawResultV1> {
      refuseUnverified("withdraw");
      const target = await openPhisCdnTarget(siteId, siteKey);
      const result = await withdrawPhisAddonCdnFile(getPool(), target, request, addonId);
      if (result.ok && !result.already) {
        logRuntimeEvent("info", "cdn.deleted", {
          message: `${addonId} withdrew ${request.key} and deleted its bytes.`,
          siteKey,
          pluginKey: addonId,
          meta: { addonId, key: request.key },
        });
      }
      return result;
    },
  } satisfies PhisCdnPublishCapabilityV1);
}
