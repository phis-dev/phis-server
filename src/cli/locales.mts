import type { Pool } from "pg";

import { listPhiCliSites } from "../db/cli-sites.mts";
import { readMergedPhiConfigSync, readPhiRuntimeConfigSync, writePhiRuntimeConfigSync } from "../lib/config-files-cli.ts";
import {
  findPhiSiteLocalesOutside,
  PHI_CANONICAL_SOURCE_LOCALE,
  readPhiCatalogLocale,
  resolvePhiLocaleBase,
  resolvePhiLocaleCapability,
  resolvePhiOfferableLocale,
} from "../lib/locale.ts";

/**
 * `phis locale list|add|del`: the languages every Site of the installation may choose from
 * (`translation.supportedLocales` in `phis-runtime.json`), which the operator console's Translations page
 * writes as well. What one Site offers of them is `phis site locale` and `phis-site locale`.
 */

type LocaleConfig = ReturnType<typeof readMergedPhiConfigSync>;

/** What the list holds, as it is written there. */
function readConfiguredLocales(config: LocaleConfig): string[] {
  return config.translation?.supportedLocales ?? config.translation?.allowedLocales ?? [PHI_CANONICAL_SOURCE_LOCALE];
}

/** The installation's languages: the list without regions, and the source language. */
export function readPhiCliSupportedLocales(config: LocaleConfig) {
  return [...new Set([PHI_CANONICAL_SOURCE_LOCALE, ...readConfiguredLocales(config).map(resolvePhiLocaleBase).filter(Boolean)])];
}

/** Whether a code is of this language, however it is written (`no` is `nb`, `pt-BR` is `pt`). */
const isOfLanguage = (code: string, language: string) => Boolean(resolvePhiOfferableLocale(code, [language]));

/** The language a command names. The list holds languages; a region or a script is a Site's choice. */
function readLanguage(given: string) {
  const locale = readPhiCatalogLocale(given);
  if (!locale) {
    throw new Error(`${given} is not a locale PhiS knows.`);
  }
  const language = resolvePhiLocaleCapability(locale)!.language;
  if (/[-_]/u.test(given.trim())) {
    throw new Error(`${given} names a region or script; the installation lists languages. Name ${language}: a Site may then offer ${locale}.`);
  }
  return language;
}

export async function runPhisLocaleCommand(
  deps: { pool: () => Pool; configRoot: string },
  command: "list" | "add" | "del",
  given: string,
): Promise<{ answer: Record<string, unknown>; lines: string[] }> {
  const config = readMergedPhiConfigSync(deps.configRoot);
  const supported = readPhiCliSupportedLocales(config);
  const readSites = async () => (await listPhiCliSites(deps.pool()))
    .map((site) => ({ label: site.key, locales: [site.defaultLocale, ...site.availableLocales] }));
  const write = (supportedLocales: string[]) => {
    const runtime = readPhiRuntimeConfigSync(deps.configRoot);
    writePhiRuntimeConfigSync({ ...runtime, translation: { ...runtime.translation, supportedLocales } }, deps.configRoot);
    return readPhiCliSupportedLocales(readMergedPhiConfigSync(deps.configRoot));
  };

  if (command === "list") {
    const sites = await readSites();
    const locales = supported.map((locale) => ({
      locale,
      sites: sites.filter((site) => site.locales.some((code) => isOfLanguage(code, locale))).map((site) => site.label),
    }));
    return {
      answer: { action: "locale.list", locales },
      lines: locales.map((entry) => `${entry.locale}: ${entry.sites.length > 0 ? `offered by ${entry.sites.join(", ")}` : "offered by no Site"}`),
    };
  }

  const language = readLanguage(given);
  const listed = supported.some((code) => isOfLanguage(code, language));

  if (command === "add") {
    if (listed) {
      throw new Error(`${language} is supported already.`);
    }
    const locales = write([...new Set([PHI_CANONICAL_SOURCE_LOCALE, ...readConfiguredLocales(config), language])]);
    return {
      answer: { action: "locale.add", locale: language, locales },
      lines: [`Sites may now offer ${language} (phis site locale add); supported: ${locales.join(", ")}.`],
    };
  }

  if (language === PHI_CANONICAL_SOURCE_LOCALE) {
    throw new Error(`${language} is the source language of every installation and stays.`);
  }
  if (!listed) {
    throw new Error(`${language} is not among the supported languages (${supported.join(", ")}).`);
  }
  // `config validate` wants every source language in the list, so one that is written in stays.
  const written = [
    ...(isOfLanguage(config.translation?.sourceLocale ?? "", language) ? ["the installation (translation.sourceLocale)"] : []),
    ...Object.entries(config.sites?.overrides ?? {})
      .filter(([, override]) => isOfLanguage(override.sourceLocale ?? "", language))
      .map(([key]) => key),
  ];
  if (written.length > 0) {
    throw new Error(`${language} is the source language of ${written.join(", ")}; it cannot be taken out.`);
  }
  // Only what this removal leaves without support; a gap that was there before is not this command's to report.
  const offering = [...findPhiSiteLocalesOutside(supported.filter((code) => !isOfLanguage(code, language)), await readSites())]
    .filter(([locale]) => isOfLanguage(locale, language));
  if (offering.length > 0) {
    throw new Error(
      `Still offered: ${offering.map(([locale, sites]) => `${locale} by ${sites.join(", ")}`).join("; ")}. `
      + "Take it out of the Site first (phis site locale del).",
    );
  }
  const locales = write(readConfiguredLocales(config).filter((code) => !isOfLanguage(code, language)));
  return {
    answer: { action: "locale.del", locale: language, locales },
    lines: [`${language} is no longer supported; its translations stay stored. Supported: ${locales.join(", ")}.`],
  };
}
