import "server-only";

import type { PhisNoticesCapabilityV1 } from "@phis/contracts/notices";

import { listOpenPhisNoticeStates, PhisNoticeError, raisePhisNotice, resolvePhisNotice } from "@/lib/notices/raise";
import { phisAddonNoticeTopic, type PhisNoticeTopic } from "@/lib/notices/topics";

import type { PhisAddonManifestV1 } from "./contract.ts";

/**
 * `@phis/server/notices:v1`: telling this Add-on's own staff that something needs a person.
 *
 * Bound to the Site and to the topics the manifest declares (`notices`), whose audience the manifest fixed
 * on the Add-on's own ladder and the digest sealed: the call names a topic, a key and values, never a
 * person, a group or a ladder. Works with and without an actor; an unverified hook may change nothing and
 * is refused `raise` and `resolve`. The Add-on reads its own notices' state and nothing of the thread --
 * not who was addressed, not what staff replied.
 */
export function buildPhisAddonNoticesCapability(input: {
  manifest: PhisAddonManifestV1;
  siteId: number;
  unauthenticated: boolean;
}): PhisNoticesCapabilityV1 {
  const { manifest, siteId, unauthenticated } = input;
  const topics = new Map<string, PhisNoticeTopic>(
    (manifest.notices ?? []).map((descriptor) => [descriptor.name, phisAddonNoticeTopic(manifest, descriptor)]),
  );
  const topicOf = (call: unknown, method: string) => {
    if (unauthenticated) {
      throw new PhisNoticeError(`An unverified hook may not ${method} a notice.`);
    }
    if (typeof call !== "object" || call === null || Array.isArray(call)) {
      throw new PhisNoticeError(`${method} takes an object.`);
    }
    const name = (call as { topic?: unknown }).topic;
    const topic = typeof name === "string" ? topics.get(name) : undefined;
    if (!topic) {
      throw new PhisNoticeError(`${manifest.addonId} declares no notice topic "${String(name)}".`);
    }
    return topic;
  };

  return Object.freeze({
    async raise(call) {
      const topic = topicOf(call, "raise");
      return raisePhisNotice(topic, { siteId, key: call.key, params: call.params });
    },
    async resolve(call) {
      const topic = topicOf(call, "resolve");
      return resolvePhisNotice(topic, { siteId, key: call.key, params: call.params });
    },
    async listOpen() {
      return listOpenPhisNoticeStates(siteId, manifest.addonId);
    },
  } satisfies PhisNoticesCapabilityV1);
}
