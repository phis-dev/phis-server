import { NextResponse, type NextRequest } from "next/server";

import type { PhisGroupLevel } from "@phis/contracts/addon";
import { PHI_LADDER_GRANTABLE_LEVEL_MAX, isPhisLadderLevelOffered, phisLevelValue } from "@phis/contracts/levels";
import { PhiGroupMembershipFlags } from "@phis/contracts/site-groups";

import { isPhiLadderManager, isPhiSiteAdmin, type PhiCountingLadder } from "@/lib/addons/ladders";
import { isPhiCoreLadder } from "@/lib/authorization";
import { readPhiGrantLocale, requirePhiGrantContext, translatePhiLadderLabels } from "@/lib/grants-api";
import { logRuntimeEvent, normalizeLogThrowable } from "@/lib/log";
import { translateBatchWithCache } from "@/lib/translations";

export const dynamic = "force-dynamic";

/** The four level names, lowest first, as a ladder's `levelDescriptions` key them. */
const LEVEL_NAMES = ["member", "author", "editor", "manager"] as const satisfies readonly PhisGroupLevel[];

/**
 * A ladder's level descriptions and duties in the reader's language: the description of each offered level and
 * the label and description of each duty, translated in one batch from the Add-on's `sourceLocale` (Core's own
 * ladders: English) through the platform catalogue, as an Add-on's other words are (context `<ladder> duty`).
 * A translation that fails leaves the words as written -- the list is still right, only less readable.
 */
async function translateLadderTexts(ladder: PhiCountingLadder, locale: string | null) {
  const names = LEVEL_NAMES.filter((name) => ladder.levelDescriptions[name] !== undefined && isPhisLadderLevelOffered(ladder.levels, phisLevelValue(name)));
  const levelTexts = names.map((name) => ladder.levelDescriptions[name]!);
  const dutyTexts = ladder.duties.flatMap((duty) => [duty.label, duty.description]);
  const written = { levelDescriptions: Object.fromEntries(names.map((name, index) => [name, levelTexts[index]!])), duties: ladder.duties };
  const texts = [...levelTexts, ...dutyTexts];
  if (!locale || texts.length === 0) return written;
  try {
    const translated = await translateBatchWithCache({
      locale, sourceLocale: isPhiCoreLadder(ladder.ladder) ? "en" : ladder.sourceLocale ?? undefined, msgs: texts, ctx: `${ladder.ladder} duty`,
    });
    const dutyAt = levelTexts.length;
    return {
      levelDescriptions: Object.fromEntries(names.map((name, index) => [name, translated[index] ?? levelTexts[index]!])),
      duties: ladder.duties.map((duty, index) => ({
        ...duty,
        label: translated[dutyAt + index * 2] ?? duty.label,
        description: translated[dutyAt + index * 2 + 1] ?? duty.description,
      })),
    };
  } catch (error) {
    logRuntimeEvent("warn", "grants.duties.translate_failed", {
      message: "Level and duty texts could not be translated; answered in the Add-on's source language.",
      meta: { ladder: ladder.ladder, locale },
      error: normalizeLogThrowable(error),
    });
    return written;
  }
}

/**
 * The ladders that count on this Site, for a surface that shows or hands out levels and duties: each with its
 * `label` (Core's ladders an English label such as "Accounting", an Add-on's its package name), the levels it
 * offers (`levels`, `PhisLadderLevels` flags with Member among them: Member 1, Author 2, Editor 4, Manager 8 --
 * only these are granted), `levelDescriptions` (one sentence per offered level, keyed `member`, `author`, `editor`,
 * `manager`: what that level lets a person do), its duties (bit, label, description) and what the caller may grant on it -- `grantableLevelMax` 15 for the Admin, 7
 * (Editor) for the ladder's Manager, 0 for anybody else. `?locale=` translates Core's ladder labels, the level
 * descriptions and the duties' label and description from the Add-on's `sourceLocale` into that language (`400` for a language the
 * catalogue does not know); without it they stand as written. Any signed-in member of the Site may read it:
 * it names the Add-ons' vocabulary, nobody's standing. An Add-on that declares no levels has no ladder and is
 * not listed.
 */
export async function GET(request: NextRequest) {
  const { error, context } = await requirePhiGrantContext(request);
  if (error) return error;
  const asked = readPhiGrantLocale(request);
  if (asked.error) return asked.error;
  const locale = asked.locale;
  const admin = isPhiSiteAdmin(context.subject);
  const ladders = [...context.ladders.values()];
  const labels = await translatePhiLadderLabels(ladders, locale);
  return NextResponse.json({
    ladders: await Promise.all(ladders.map(async (ladder) => {
      const texts = await translateLadderTexts(ladder, locale);
      return {
        ladder: ladder.ladder,
        label: labels.get(ladder.ladder) ?? ladder.label,
        sourceLocale: ladder.sourceLocale,
        levels: ladder.levels,
        levelDescriptions: texts.levelDescriptions,
        duties: texts.duties,
        grantableLevelMax: admin
          ? PhiGroupMembershipFlags.Manager
          : isPhiLadderManager(context.subject, ladder.ladder) ? PHI_LADDER_GRANTABLE_LEVEL_MAX : 0,
      };
    })),
  });
}
