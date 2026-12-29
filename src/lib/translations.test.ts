import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  ensureSiteMessageId: vi.fn(),
  resolveSiteMessageIds: vi.fn(),
  findSiteExternalTranslationUnitsByContext: vi.fn(),
  translationMode: vi.fn(),
  getSiteTranslations: vi.fn(),
  getTranslations: vi.fn(),
  upsertSiteTranslations: vi.fn(),
  upsertTranslations: vi.fn(),
  recordGlobalMessages: vi.fn(),
  requestCdnStoredTranslations: vi.fn(),
  requestPhisTranslationUnit: vi.fn(),
  logRuntimeEvent: vi.fn(),
  offered: vi.fn(() => ["en", "de", "fr", "es", "it", "ja"]),
}));

vi.mock("@/db/translations", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/db/translations")>()),
  // The batch answers per message what the single form would: the id, or the Error it would throw.
  resolveSiteMessageIds: async (siteId: number, entries: ReadonlyArray<{ msg: string }>, options?: { create?: boolean }) => {
    mocks.resolveSiteMessageIds(siteId, entries, options);
    return Promise.all(entries.map(async ({ msg }) => {
      try {
        return await mocks.ensureSiteMessageId(siteId, msg) as number;
      } catch (error) {
        return error as Error;
      }
    }));
  },
  findSiteExternalTranslationUnitsByContext: mocks.findSiteExternalTranslationUnitsByContext,
  getSiteTranslations: mocks.getSiteTranslations,
  getTranslations: mocks.getTranslations,
  recordGlobalMessages: mocks.recordGlobalMessages,
  upsertSiteTranslations: mocks.upsertSiteTranslations,
  upsertTranslations: async (...args: unknown[]) => {
    mocks.upsertTranslations(...args);
    return [];
  },
}));
vi.mock("@/db/sites", () => ({ readSiteAvailableLocales: async () => mocks.offered() }));
vi.mock("@/lib/translation-unit", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/lib/translation-unit")>();
  return {
    ...original,
    requestCdnStoredTranslations: mocks.requestCdnStoredTranslations,
    // The configured mode unless a test named one.
    getConfiguredTranslationMode: () => (mocks.translationMode.getMockImplementation()
      ? mocks.translationMode()
      : original.getConfiguredTranslationMode()),
    // The real unit unless a test gave the provider an answer.
    requestPhisTranslationUnit: (...args: Parameters<typeof original.requestPhisTranslationUnit>) =>
      (mocks.requestPhisTranslationUnit.getMockImplementation()
        ? mocks.requestPhisTranslationUnit(...args)
        : original.requestPhisTranslationUnit(...args)),
  };
});
vi.mock("@/lib/log", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/log")>()),
  logRuntimeEvent: mocks.logRuntimeEvent,
}));

const { readStoredGlobalTranslations, trackTranslationStandIns, translateBatchWithCache, translateSiteBatchWithCache, translateSiteTextsWithCache } =
  await import("@/lib/translations");

/*
 * Catalogue identity can genuinely fail for one message: `tr_site_msg` is unique on
 * (site_id, msg_hash, ctx) and the hash covers a prefix, so two messages sharing an opening are one
 * message to it. That failure used to leave the whole batch, and every other string travelling with it
 * fell back to its source language -- a page lost its translations over one paragraph.
 */
describe("translateSiteBatchWithCache", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getSiteTranslations.mockResolvedValue(new Map([[2, "zwei"], [3, "drei"]]));
    mocks.upsertSiteTranslations.mockResolvedValue(undefined);
  });

  it("keeps the rest of a batch when one message cannot be resolved", async () => {
    mocks.ensureSiteMessageId.mockImplementation(async (_siteId: number, msg: string) => {
      if (msg === "one") throw new Error("Hash collision detected for tr_site_msg");
      return msg === "two" ? 2 : 3;
    });

    await expect(translateSiteBatchWithCache({
      siteId: 1,
      locale: "de",
      sourceLocale: "en",
      msgs: ["one", "two", "three"],
      ctx: "",
      format: "text",
    })).resolves.toEqual(["one", "zwei", "drei"]);
  });

  it("reports the message it skipped rather than swallowing it", async () => {
    mocks.ensureSiteMessageId.mockImplementation(async (_siteId: number, msg: string) => {
      if (msg === "one") throw new Error("Hash collision detected for tr_site_msg");
      return 2;
    });

    await translateSiteBatchWithCache({
      siteId: 1,
      locale: "de",
      sourceLocale: "en",
      msgs: ["one", "two"],
      ctx: "",
      format: "text",
    });

    expect(mocks.logRuntimeEvent).toHaveBeenCalledWith(
      "warn",
      "translation.message_skipped",
      expect.objectContaining({ meta: expect.objectContaining({ stage: "ensureSiteMessageIds" }) }),
    );
  });

  it("does not hide a failure that is not about one message", async () => {
    mocks.ensureSiteMessageId.mockImplementation(async (_siteId: number, msg: string) => msg === "two" ? 2 : 3);
    mocks.getSiteTranslations.mockRejectedValue(new Error("connection terminated"));

    await expect(translateSiteBatchWithCache({
      siteId: 1,
      locale: "de",
      sourceLocale: "en",
      msgs: ["two", "three"],
      ctx: "",
      format: "text",
    })).rejects.toThrow("connection terminated");
  });

  it("leaves a batch alone when every message resolves", async () => {
    mocks.ensureSiteMessageId.mockImplementation(async (_siteId: number, msg: string) => msg === "two" ? 2 : 3);

    await expect(translateSiteBatchWithCache({
      siteId: 1,
      locale: "de",
      sourceLocale: "en",
      msgs: ["two", "three"],
      ctx: "",
      format: "text",
    })).resolves.toEqual(["zwei", "drei"]);
    expect(mocks.logRuntimeEvent).not.toHaveBeenCalled();
  });
});

/*
 * `tr_site_lang.locale` is compared as written: `DE` and `de` were two rows, two paid provider calls, and
 * a locale longer than the column failed the write.
 */
describe("the locale a Site translation is stored under", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.ensureSiteMessageId.mockResolvedValue(2);
    mocks.getSiteTranslations.mockResolvedValue(new Map([[2, "zwei"]]));
  });

  it("is the catalog's spelling, however the caller wrote it", async () => {
    for (const locale of ["DE", "de", " de "]) {
      await translateSiteBatchWithCache({
        siteId: 1, locale, sourceLocale: "en", msgs: ["two"], ctx: "", format: "text",
      });
    }
    await translateSiteBatchWithCache({
      siteId: 1, locale: "pt_br", sourceLocale: "EN", msgs: ["two"], ctx: "", format: "text",
    });

    expect(mocks.getSiteTranslations.mock.calls.map((call) => call[1])).toEqual(["de", "de", "de", "pt-BR"]);
  });

  it("refuses a language the catalog does not know", async () => {
    await expect(translateSiteBatchWithCache({
      siteId: 1, locale: "klingon-ext", sourceLocale: "en", msgs: ["two"], ctx: "", format: "text",
    })).rejects.toThrow(/not a supported translation locale/u);
    expect(mocks.getSiteTranslations).not.toHaveBeenCalled();
  });
});

/*
 * A Site keeps translations without expiry. Source text that stands in for a failure must reach it
 * marked, or the Site would keep it until somebody edited a translation.
 */
describe("trackTranslationStandIns", () => {
  const batch = (msgs: string[]) => translateSiteBatchWithCache({
    siteId: 1,
    locale: "de",
    sourceLocale: "en",
    msgs,
    ctx: "",
    format: "text",
  });

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getSiteTranslations.mockResolvedValue(new Map([[2, "zwei"], [3, "drei"]]));
    mocks.ensureSiteMessageId.mockImplementation(async (_siteId: number, msg: string) => {
      if (msg === "one") throw new Error("Hash collision detected for tr_site_msg");
      return msg === "two" ? 2 : 3;
    });
  });

  it("reports a batch in which a message fell back to its source text", async () => {
    await expect(trackTranslationStandIns(() => batch(["one", "two"]))).resolves.toEqual({
      value: ["one", "zwei"],
      standIn: true,
    });
  });

  it("does not report a batch the store answered in full", async () => {
    await expect(trackTranslationStandIns(() => batch(["two", "three"]))).resolves.toEqual({
      value: ["zwei", "drei"],
      standIn: false,
    });
  });

  it("keeps concurrent requests apart", async () => {
    const [failed, answered] = await Promise.all([
      trackTranslationStandIns(() => batch(["one"])),
      trackTranslationStandIns(() => batch(["two"])),
    ]);
    expect(failed.standIn).toBe(true);
    expect(answered.standIn).toBe(false);
  });
});

/*
 * The global store read by a request that may not fill it, which is what a mirror behind `cdn.phis.dev`
 * answers. A miss there is the one case where source text travels back without anybody having failed,
 * and the installation that asked has DeepL waiting after this step: unmarked, the English string
 * arrives there as the translation and is never translated at all.
 */
describe("a read of the global store that may not write", () => {
  const read = (msgs: string[]) => trackTranslationStandIns(() => translateBatchWithCache({
    locale: "de",
    sourceLocale: "en",
    msgs,
    ctx: "",
    write: "none",
    format: "text",
  }));

  beforeEach(() => {
    vi.clearAllMocks();
    // The store holds every message but "one".
    mocks.getTranslations.mockImplementation(async (
      _locale: string,
      entries: Array<{ msg: string; hash: string }>,
    ) => new Map(
      entries.filter((entry) => entry.msg !== "one").map((entry) => [entry.hash, `${entry.msg}-de`]),
    ));
  });

  it("marks a batch it could not answer in full", async () => {
    await expect(read(["one", "two"])).resolves.toEqual({
      value: ["one", "two-de"],
      standIn: true,
    });
  });

  it("marks nothing in a batch the store held", async () => {
    await expect(read(["two", "three"])).resolves.toEqual({
      value: ["two-de", "three-de"],
      standIn: false,
    });
  });
});

/*
 * What the global store keeps of a provider's answer. A message it does not hold is asked of the provider
 * on every render, so what is kept decides what is paid for twice.
 */
describe("a provider's answer for the global store", () => {
  const translate = (msgs: string[]) => translateBatchWithCache({
    locale: "de",
    sourceLocale: "en",
    msgs,
    ctx: "",
    write: "extend",
    format: "text",
  });
  const stored = () => mocks.upsertTranslations.mock.calls.flatMap((call) =>
    (call[2] as Array<{ msg: string; translation: string }>).map((entry) => [entry.msg, entry.translation]));

  beforeEach(() => {
    vi.resetAllMocks();
    mocks.getTranslations.mockResolvedValue(new Map());
  });

  it("is kept also where the translation reads like the source", async () => {
    mocks.requestPhisTranslationUnit.mockImplementation(async () => ({
      translations: ["Dashboard", "Hallo"], succeeded: true, outcome: "translated", detectedSourceLocales: [],
    }));

    await expect(translate(["Dashboard", "Hello"])).resolves.toEqual(["Dashboard", "Hallo"]);

    expect(stored()).toEqual([["Dashboard", "Dashboard"], ["Hello", "Hallo"]]);
  });

  it("is not kept where the provider did not answer and the source text stands in", async () => {
    mocks.requestPhisTranslationUnit.mockImplementation(async () => ({
      translations: ["Dashboard", "Hello"], succeeded: false, outcome: "failed", detectedSourceLocales: [],
    }));

    await expect(translate(["Dashboard", "Hello"])).resolves.toEqual(["Dashboard", "Hello"]);

    expect(stored()).toEqual([]);
  });
});

/*
 * A structured-document unit is read back by its `%n` tokens and inline tags. An answer that broke them
 * is a provider failure for that unit: its source text stands in, and nothing is stored that every later
 * render would read.
 */
describe("a provider's answer to an HTML unit", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.getTranslations.mockResolvedValue(new Map());
    mocks.getSiteTranslations.mockResolvedValue(new Map());
    mocks.ensureSiteMessageId.mockImplementation(async (_siteId: number, msg: string) => msg.startsWith("%1") ? 1 : 2);
    mocks.requestPhisTranslationUnit.mockImplementation(async () => ({
      translations: ['%1 liest eine <a href="%2">Seite</a>', "<b>Speicher</b> und Dienste"],
      succeeded: true,
      outcome: "translated",
      detectedSourceLocales: [],
    }));
  });
  const msgs = ['%1 reads a <a href="%2">Page</a>', "<b>Storage</b> and %1"];

  it("is kept where it keeps its tokens, and stands in with the source where it lost one", async () => {
    const { value, standIn } = await trackTranslationStandIns(() => translateSiteBatchWithCache({
      siteId: 1, locale: "de", sourceLocale: "en", msgs, ctx: "", format: "html",
    }));

    expect(value).toEqual(['%1 liest eine <a href="%2">Seite</a>', "<b>Storage</b> and %1"]);
    expect(standIn).toBe(true);
    expect(mocks.upsertSiteTranslations).toHaveBeenCalledWith([
      { msgId: 1, locale: "de", translation: '%1 liest eine <a href="%2">Seite</a>' },
    ]);
    expect(mocks.logRuntimeEvent).toHaveBeenCalledWith(
      "warn",
      "translation.answer_rejected",
      expect.objectContaining({ meta: expect.objectContaining({ defect: "tokens" }) }),
    );
  });

  it("is not stored in the global store either", async () => {
    await expect(translateBatchWithCache({
      locale: "de", sourceLocale: "en", msgs, ctx: "", write: "extend", format: "html",
    })).resolves.toEqual(['%1 liest eine <a href="%2">Seite</a>', "<b>Storage</b> and %1"]);

    expect(mocks.upsertTranslations.mock.calls.flatMap((call) =>
      (call[2] as Array<{ msg: string }>).map((entry) => entry.msg))).toEqual(['%1 reads a <a href="%2">Page</a>']);
  });

  it("is not checked for a text unit", async () => {
    mocks.requestPhisTranslationUnit.mockImplementation(async () => ({
      translations: ["Nimm 50 Prozent"], succeeded: true, outcome: "translated", detectedSourceLocales: [],
    }));
    await expect(translateBatchWithCache({
      locale: "de", sourceLocale: "en", msgs: ["Take %1"], ctx: "", write: "extend", format: "text",
    })).resolves.toEqual(["Nimm 50 Prozent"]);
  });
});

/*
 * A reworded message whose opening matches the stored one is one key to the catalogue. Reading the store
 * used to throw for the whole request, so a renamed Widget description took the Builder's labels down.
 */
describe("a collision on reading the global store", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.getTranslations.mockImplementation(async (
      _locale: string,
      entries: Array<{ msg: string; hash: string }>,
    ) => new Map(entries.map((entry) => [
      entry.hash,
      entry.msg === "one" ? new Error("Hash collision detected for tr_msg") : `${entry.msg}-de`,
    ])));
    mocks.requestPhisTranslationUnit.mockImplementation(async (input: { msgs: string[] }) => ({
      translations: input.msgs.map((msg) => `${msg}-fresh`), succeeded: true, outcome: "translated", detectedSourceLocales: [],
    }));
  });

  it("answers that message with its source text, the others stay translated, nothing is asked", async () => {
    await expect(trackTranslationStandIns(() => translateBatchWithCache({
      locale: "de",
      sourceLocale: "en",
      msgs: ["one", "two"],
      ctx: "",
      write: "extend",
      format: "text",
    }))).resolves.toEqual({ value: ["one", "two-de"], standIn: true });

    expect(mocks.requestPhisTranslationUnit).not.toHaveBeenCalled();
    expect(mocks.logRuntimeEvent).toHaveBeenCalledWith("warn", "translation.message_skipped", expect.anything());
  });
});

/*
 * The one choice every reader of a Site's texts makes as the TR route does: the Site path for texts in the
 * Site's language, the external path for texts in another.
 */
describe("translateSiteTextsWithCache", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.upsertSiteTranslations.mockResolvedValue(undefined);
  });

  it("takes the Site path for texts in the Site's language, however the region is written", async () => {
    mocks.ensureSiteMessageId.mockResolvedValue(2);
    mocks.getSiteTranslations.mockResolvedValue(new Map([[2, "zwei"]]));

    await expect(translateSiteTextsWithCache({
      siteId: 1, locale: "de", sourceLocale: "en-US", canonicalLocale: "en", msgs: ["two"], ctx: "hint", format: "text", create: false,
    })).resolves.toEqual(["zwei"]);
    // The message itself under its context, never an [extern] unit; create goes to the Site path.
    expect(mocks.resolveSiteMessageIds).toHaveBeenCalledWith(1, [{ msg: "two", ctx: "hint" }], { create: false });
    expect(mocks.findSiteExternalTranslationUnitsByContext).not.toHaveBeenCalled();
  });

  it("with recordedMessages, in another language: a held translation wins, a never recorded text stays, the rest goes external", async () => {
    mocks.translationMode.mockReturnValue("deepl");
    const ids: Record<string, number | null> = { Bonjour: 2, Merci: 5, jamais: null };
    mocks.ensureSiteMessageId.mockImplementation(async (_siteId: number, msg: string) => ids[msg] ?? null);
    const held: Record<number, string> = { 2: "Hallo", 9: "Danke" };
    mocks.getSiteTranslations.mockImplementation(async (msgIds: number[]) =>
      new Map(msgIds.flatMap((msgId) => (held[msgId] ? [[msgId, held[msgId]!] as const] : []))));
    mocks.findSiteExternalTranslationUnitsByContext.mockImplementation(async (input: { entries: unknown[] }) =>
      input.entries.map(() => ({ msgId: 9, canonicalMsg: "Thanks" })));

    await expect(translateSiteTextsWithCache({
      siteId: 1, locale: "de", sourceLocale: "fr", canonicalLocale: "en", msgs: ["Bonjour", "Merci", "jamais", ""],
      ctx: "@acme/shop: hint", storedContexts: Array(4).fill("@acme/shop: hint"), format: "text",
      create: false, recordedMessages: true,
    })).resolves.toEqual(["Hallo", "Danke", "jamais", ""]);
    // The recorded messages are read, nothing recorded; only the one without a held translation goes external.
    expect(mocks.resolveSiteMessageIds).toHaveBeenCalledWith(1, [
      { msg: "Bonjour", ctx: "@acme/shop: hint" },
      { msg: "Merci", ctx: "@acme/shop: hint" },
      { msg: "jamais", ctx: "@acme/shop: hint" },
    ], { create: false });
    expect(mocks.findSiteExternalTranslationUnitsByContext).toHaveBeenCalledTimes(1);
    expect(mocks.findSiteExternalTranslationUnitsByContext).toHaveBeenCalledWith(expect.objectContaining({
      locale: "fr", entries: [expect.objectContaining({ source: "Merci", ctx: "[extern]@acme/shop: hint" })],
    }));
    expect(mocks.requestPhisTranslationUnit).not.toHaveBeenCalled();
  });

  it("without recordedMessages, in another language, sends every text the external way and reads no message", async () => {
    mocks.translationMode.mockReturnValue("deepl");
    mocks.getSiteTranslations.mockResolvedValue(new Map([[9, "Danke"]]));
    mocks.findSiteExternalTranslationUnitsByContext.mockImplementation(async (input: { entries: unknown[] }) =>
      input.entries.map(() => ({ msgId: 9, canonicalMsg: "Thanks" })));

    await expect(translateSiteTextsWithCache({
      siteId: 1, locale: "de", sourceLocale: "fr", canonicalLocale: "en", msgs: ["Merci"], ctx: "hint", format: "text", create: false,
    })).resolves.toEqual(["Danke"]);
    expect(mocks.resolveSiteMessageIds).not.toHaveBeenCalled();
  });

  it("reads and keeps only under a locale the Site offers: de-CH is de, an unoffered one is the Site's default", async () => {
    mocks.offered.mockReturnValue(["en", "de", "fr"]);
    mocks.ensureSiteMessageId.mockResolvedValue(2);
    mocks.getSiteTranslations.mockResolvedValue(new Map([[2, "zwei"]]));

    await translateSiteTextsWithCache({ siteId: 1, locale: "de-CH", sourceLocale: "en", canonicalLocale: "en", msgs: ["two"], ctx: "hint", format: "text" });
    expect(mocks.getSiteTranslations).toHaveBeenLastCalledWith([2], "de");
    // "it" is not offered: the Site's default is en, the source, so the text stands as written.
    await expect(translateSiteTextsWithCache({ siteId: 1, locale: "it", sourceLocale: "en", canonicalLocale: "en", msgs: ["two"], ctx: "hint", format: "text" }))
      .resolves.toEqual(["two"]);
  });

  it("translates text declared in a language the Site does not offer into an offered target, never into the source", async () => {
    mocks.offered.mockReturnValue(["en", "de", "fr"]);
    mocks.translationMode.mockReturnValue("deepl");
    mocks.getSiteTranslations.mockResolvedValue(new Map([[9, "Danke"]]));
    mocks.findSiteExternalTranslationUnitsByContext.mockImplementation(async (input: { entries: unknown[] }) =>
      input.entries.map(() => ({ msgId: 9, canonicalMsg: "Thanks" })));

    await expect(translateSiteTextsWithCache({
      siteId: 1, locale: "it", sourceLocale: "it", canonicalLocale: "en", msgs: ["Grazie"], ctx: "hint", format: "text",
    })).resolves.toEqual(["Thanks"]);
    await expect(translateSiteTextsWithCache({
      siteId: 1, locale: "de", sourceLocale: "it", canonicalLocale: "en", msgs: ["Grazie"], ctx: "hint", format: "text",
    })).resolves.toEqual(["Danke"]);
    expect(mocks.getSiteTranslations).toHaveBeenLastCalledWith([9], "de");
    for (const [, locale] of mocks.getSiteTranslations.mock.calls) expect(locale).not.toBe("it");
  });
});

describe("readStoredGlobalTranslations", () => {
  const read = (extra: Partial<Parameters<typeof readStoredGlobalTranslations>[0]> = {}) => trackTranslationStandIns(() =>
    readStoredGlobalTranslations({ locale: "de", msgs: ["Scope", "", "Liability"], ctx: "", write: "extend", ...extra }));

  beforeEach(() => {
    vi.resetAllMocks();
    // Held under the hash the read asked with.
    mocks.getTranslations.mockImplementation(async (_locale: string, entries: Array<{ msg: string; hash: string }>) =>
      new Map(entries.filter((entry) => entry.msg === "Scope").map((entry) => [entry.hash, "Geltungsbereich"])));
  });

  it("answers what is held and null for the rest, makes no translation and records what it lacks", async () => {
    await expect(read()).resolves.toEqual({ value: ["Geltungsbereich", "", null], standIn: false });
    expect(mocks.requestPhisTranslationUnit).not.toHaveBeenCalled();
    expect(mocks.recordGlobalMessages).toHaveBeenCalledWith("", [expect.objectContaining({ msg: "Liability" })]);
  });

  it("takes and keeps what the CDN holds", async () => {
    mocks.requestCdnStoredTranslations.mockResolvedValue(["Haftung"]);
    await expect(read()).resolves.toEqual({ value: ["Geltungsbereich", "", "Haftung"], standIn: false });
    expect(mocks.requestCdnStoredTranslations).toHaveBeenCalledWith(expect.objectContaining({ msgs: ["Liability"] }));
    expect(mocks.upsertTranslations).toHaveBeenCalledWith("de", "", [expect.objectContaining({ msg: "Liability", translation: "Haftung" })]);
    expect(mocks.recordGlobalMessages).not.toHaveBeenCalled();
  });

  it("is a stand-in where the CDN could not be asked", async () => {
    mocks.requestCdnStoredTranslations.mockResolvedValue(null);
    await expect(read()).resolves.toEqual({ value: ["Geltungsbereich", "", null], standIn: true });
  });

  it("only reads for a caller that may not extend the store, and answers the source language as written", async () => {
    await expect(read({ write: "none" })).resolves.toEqual({ value: ["Geltungsbereich", "", null], standIn: false });
    await expect(read({ locale: "en" })).resolves.toEqual({ value: ["Scope", "", "Liability"], standIn: false });
    expect(mocks.requestCdnStoredTranslations).not.toHaveBeenCalled();
    expect(mocks.recordGlobalMessages).not.toHaveBeenCalled();
  });
});
