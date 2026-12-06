import "server-only";

import { PhisTranslationResultFlag } from "@phis/contracts/addon";
import { PHIS_BILLING_RENDERER_TEXTS_CONTEXT } from "@phis/contracts/billing-renderer";

import { readSiteAvailableLocales } from "@/db/sites";
import { buildPhisAddonTranslationsCapability, PhisAddonTranslationsError } from "@/lib/addons/translations-capability";
import { getPhisConfigSync } from "@/lib/config";
import { resolvePhiSiteSourceLocale } from "@/lib/config-core";
import { logRuntimeEvent, normalizeLogThrowable } from "@/lib/log";
import { phisBillingRenderTextsLocale } from "./renderer-rules.ts";

/**
 * A billing renderer's words for one document (`PhisBillingRenderInput.texts`; TRANSLATIONS.md, "Words Core
 * records"): the words its probe declares, recorded in the Site's translation store as the words of the
 * renderer's Add-on -- through the same `translations:v1` Core hands an Add-on, under `<addonId>: billing
 * document` and in the manifest's `sourceLocale` -- and read back in the document's language.
 *
 * The store's locale is the document's where the Site offers it, else the Site's of the same language, else
 * the document's own (`phisBillingRenderTextsLocale`). Each word is a translator's text where one is held,
 * else the Site's translation provider's, asked for the missing ones in one request and kept, else the word
 * as declared; `provisional` says some word is the declared one standing in for a provider that failed.
 *
 * Recording is repeated before every rendering, which changes nothing for a word already recorded and
 * records the words of a renderer upgraded since the operator last probed it. A word the store cannot keep
 * (another of the same context opens with the same 50 characters, a source reworded past its key) is logged
 * and printed as the store answers it -- the rest are recorded and translated all the same.
 */
export async function resolvePhisBillingRenderTexts(input: {
  addonId: string;
  /** The renderer's manifest `sourceLocale`: the language its words are declared in. */
  sourceLocale: string;
  siteId: number;
  siteKey: string;
  /** The document's `content.locale`. */
  locale: string;
  texts: Readonly<Record<string, string>>;
}): Promise<{ texts: Record<string, string>; provisional: boolean }> {
  const translations = buildPhisAddonTranslationsCapability({
    addonId: input.addonId,
    siteId: input.siteId,
    siteSourceLocale: resolvePhiSiteSourceLocale(getPhisConfigSync(), input.siteKey),
    addonSourceLocale: input.sourceLocale,
  });
  const words = [...new Set(Object.values(input.texts))];
  try {
    await translations.record({ context: PHIS_BILLING_RENDERER_TEXTS_CONTEXT, texts: words });
  } catch (error) {
    if (!(error instanceof PhisAddonTranslationsError)) throw error;
    logRuntimeEvent("warn", "billing.render.texts_not_recorded", {
      message: "A billing renderer's word could not be recorded in the Site's translation store; it is printed as the store answers it.",
      siteKey: input.siteKey, error: normalizeLogThrowable(error), meta: { addonId: input.addonId },
    });
  }
  const locale = phisBillingRenderTextsLocale(input.locale, await readSiteAvailableLocales(input.siteId));
  const answer = await translations.translate({ context: PHIS_BILLING_RENDERER_TEXTS_CONTEXT, locale, texts: words });
  const translated = new Map(words.map((word, index) => [word, answer.texts[index] ?? word]));
  return {
    texts: Object.fromEntries(Object.entries(input.texts).map(([key, word]) => [key, translated.get(word) ?? word])),
    provisional: (answer.flags & PhisTranslationResultFlag.Provisional) !== 0,
  };
}
