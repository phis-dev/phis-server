import "server-only";

import type { PhiLadderKey } from "@phis/contracts/access";
import type { PhisGroupLevel } from "@phis/contracts/addon";
import { phisLevelValue } from "@phis/contracts/levels";
import {
  PHIS_NOTICE_AUDIENCE_ADMINS,
  PHIS_NOTICE_SEVERITY_BY_NAME,
  type PhisAddonNoticeDescriptor,
  type PhisNoticeSeverityValue,
} from "@phis/contracts/notices";

import { PHIS_NOTICE_CORE_PROVIDER_ID, type PhisNoticeAudienceRow } from "@/db/thread-notices";
import { getPhisAddonInstalledManifest } from "@/lib/addons/installed";
import { PHI_CANONICAL_SOURCE_LOCALE } from "@/lib/locale";

import { PHI_CORE_NOTICE_TOPICS, type PhiCoreNoticeTopicDescriptor } from "./core-topics";

/**
 * A topic as raising, rendering and mailing take it, whoever declared it: the sender, the language its
 * words are written in, the words and parameters, and the audience as `thread_notices` stores it.
 */
export type PhisNoticeTopic = {
  providerId: string;
  sourceLocale: string;
  name: string;
  severity: PhisNoticeSeverityValue;
  audience: PhisNoticeAudienceRow;
  subject: PhisAddonNoticeDescriptor["subject"];
  lines: PhisAddonNoticeDescriptor["lines"];
  resolved: PhisAddonNoticeDescriptor["resolved"];
  parameters: PhisAddonNoticeDescriptor["parameters"];
};

function levelAudience(ladderKey: string, level: PhisGroupLevel): PhisNoticeAudienceRow {
  return { ladderKey, minLevel: phisLevelValue(level), duties: 0 };
}

const ADMINS: PhisNoticeAudienceRow = { ladderKey: null, minLevel: 0, duties: 0 };

/**
 * One topic of an Add-on's manifest. The ladder is always the Add-on's own: the manifest names a level it
 * offers, one of its duties or the Admins (`readPhisAddonNotices` checked which at install).
 */
export function phisAddonNoticeTopic(
  manifest: { addonId: string; sourceLocale?: string },
  descriptor: PhisAddonNoticeDescriptor,
): PhisNoticeTopic {
  const audience = descriptor.audience;
  if (!manifest.sourceLocale) {
    throw new Error(`${manifest.addonId} declares notices without a sourceLocale.`);
  }
  return {
    providerId: manifest.addonId,
    sourceLocale: manifest.sourceLocale,
    name: descriptor.name,
    severity: PHIS_NOTICE_SEVERITY_BY_NAME[descriptor.severity],
    audience: audience === PHIS_NOTICE_AUDIENCE_ADMINS
      ? ADMINS
      : audience.level !== undefined
        ? levelAudience(manifest.addonId, audience.level)
        : { ladderKey: manifest.addonId, minLevel: 0, duties: 1 << audience.duty! },
    subject: descriptor.subject,
    lines: descriptor.lines,
    resolved: descriptor.resolved,
    parameters: descriptor.parameters,
  };
}

/** One of Core's own topics, written in Core's source language and addressed to a Core ladder or the Admins. */
export function phiCoreNoticeTopic(descriptor: PhiCoreNoticeTopicDescriptor): PhisNoticeTopic {
  const audience = descriptor.audience;
  return {
    providerId: PHIS_NOTICE_CORE_PROVIDER_ID,
    sourceLocale: PHI_CANONICAL_SOURCE_LOCALE,
    name: descriptor.name,
    severity: PHIS_NOTICE_SEVERITY_BY_NAME[descriptor.severity],
    audience: audience === PHIS_NOTICE_AUDIENCE_ADMINS ? ADMINS : levelAudience(audience.ladder satisfies PhiLadderKey, audience.level),
    subject: descriptor.subject,
    lines: descriptor.lines,
    resolved: descriptor.resolved,
    parameters: descriptor.parameters,
  };
}

/** Core's topic of this name, or null. */
export function findPhiCoreNoticeTopic(name: string) {
  const descriptor = PHI_CORE_NOTICE_TOPICS.find((topic) => topic.name === name);
  return descriptor ? phiCoreNoticeTopic(descriptor) : null;
}

/**
 * The topic a stored notice was raised under, for rendering it again: Core's, or the one the sender's
 * installed manifest declares now. Null where the sender no longer declares it (uninstalled, or the topic
 * withdrawn); the thread then shows what was written when it was raised.
 */
export function findPhisNoticeTopic(providerId: string, name: string): PhisNoticeTopic | null {
  if (providerId === PHIS_NOTICE_CORE_PROVIDER_ID) {
    return findPhiCoreNoticeTopic(name);
  }
  const manifest = getPhisAddonInstalledManifest()[providerId]?.manifest;
  const descriptor = manifest?.notices?.find((topic) => topic.name === name);
  return manifest && descriptor && manifest.sourceLocale ? phisAddonNoticeTopic(manifest, descriptor) : null;
}
