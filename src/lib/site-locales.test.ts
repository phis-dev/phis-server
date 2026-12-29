import { describe, expect, it } from "vitest";

import {
  findPhiSiteLocalesOutside,
  listPhiLocaleChoices,
  listPhiOfferableLocales,
  PhiSiteLocaleRefusal,
  resolvePhiOfferableLocale,
  selectPhiSiteLocales,
} from "./locale";

/* The installation lists languages, a Site reads back in the catalog's spellings; no check compares the two as written. */
describe("a locale a Site may offer", () => {
  it.each([
    ["zh-Hans", "zh-Hans"],
    ["zh-CN", "zh-Hans"],
    ["zh", "zh-Hans"],
    ["nb", "nb"],
    ["DE", "de"],
    ["fr", ""],
    ["de-CH", "de-CH"],
    ["de_at", "de-AT"],
    ["en-US", "en-US"],
    ["de-XY", ""],
    ["", ""],
  ])("%s is %j", (input, expected) => {
    expect(resolvePhiOfferableLocale(input, ["en", "de", "zh", "no"])).toBe(expected);
  });

  it("is listed in the catalog's spelling, without a language the catalog lacks", () => {
    expect(listPhiOfferableLocales(["en", "zh", "no", "af"])).toEqual(["en", "zh-Hans", "nb"]);
  });

  it("can be chosen with every region of a supported language, and each choice may be offered", () => {
    const supported = ["it", "fr", "zh"];
    const choices = listPhiLocaleChoices(supported);
    expect(choices).toEqual(["it", "fr", "fr-FR", "fr-CH", "fr-BE", "fr-CA", "zh-Hans", "zh-Hant"]);
    expect(choices.map((code) => resolvePhiOfferableLocale(code, supported))).toEqual(choices);
  });
});

describe("a Site's locales as they are stored", () => {
  const supportedLocales = ["en", "de", "pt", "zh"];

  it("keeps a region, puts the default first and lists nothing twice", () => {
    expect(selectPhiSiteLocales({ defaultLocale: "de", availableLocales: ["en", "pt-br", "zh", "zh-Hans", "DE"], supportedLocales }))
      .toEqual({ defaultLocale: "de", availableLocales: ["de", "en", "pt-BR", "zh-Hans"] });
  });

  it("refuses what the Site may not offer by name instead of leaving it out", () => {
    const select = () => selectPhiSiteLocales({ defaultLocale: "en", availableLocales: ["fr-CH", "xx", "de"], supportedLocales });
    expect(select).toThrow(PhiSiteLocaleRefusal);
    expect(select).toThrow(/"fr-CH", "xx"/u);
  });

  it("keeps what the Site holds already although the installation dropped it", () => {
    expect(selectPhiSiteLocales({ defaultLocale: "en", availableLocales: ["en", "fr"], supportedLocales, heldLocales: ["en", "fr"] }).availableLocales)
      .toEqual(["en", "fr"]);
  });
});

describe("the Sites a list of languages leaves without support", () => {
  it("counts a region and another spelling as their language", () => {
    const sites = [
      { label: "one", locales: ["en", "pt-BR", "zh-Hans"] },
      { label: "two", locales: ["en", "de-CH", "en"] },
    ];
    expect([...findPhiSiteLocalesOutside(["en", "pt", "zh", "de"], sites)]).toEqual([]);
    expect([...findPhiSiteLocalesOutside(["en", "de"], sites)]).toEqual([["pt-BR", ["one"]], ["zh-Hans", ["one"]]]);
  });
});
