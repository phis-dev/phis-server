import "server-only";

import { PhisNoticeSeverity, type PhisNoticeSeverityValue } from "@phis/contracts/notices";

import { PHI_CANONICAL_SOURCE_LOCALE, isPhiSameWrittenLanguage } from "@/lib/locale";
import { translateWithCache } from "@/lib/translations";

/**
 * Core's own words in a notice thread, English source texts translated for each reader like an occasion's
 * frame: the line an escalation writes before the topic's lines, and the names of the severities it names.
 */
export const PHIS_NOTICE_CORE_WORDS = {
  escalated: "Escalated to %1.",
  severity: {
    [PhisNoticeSeverity.Info]: "Info",
    [PhisNoticeSeverity.Warning]: "Warning",
    [PhisNoticeSeverity.Error]: "Error",
  } as Record<PhisNoticeSeverityValue, string>,
} as const;

/** The line of an escalation to `severity`, in `locale` (null or English: as written). */
export async function renderPhisNoticeEscalationLine(severity: PhisNoticeSeverityValue, locale: string | null) {
  const asWritten = locale === null || isPhiSameWrittenLanguage(locale, PHI_CANONICAL_SOURCE_LOCALE);
  const translate = (msg: string, ctx: string) => asWritten ? Promise.resolve(msg) : translateWithCache({ locale, msg, ctx });
  const [line, name] = await Promise.all([
    translate(PHIS_NOTICE_CORE_WORDS.escalated, "notice escalated line"),
    translate(PHIS_NOTICE_CORE_WORDS.severity[severity], "notice severity"),
  ]);
  return line.replaceAll("%1", name);
}
