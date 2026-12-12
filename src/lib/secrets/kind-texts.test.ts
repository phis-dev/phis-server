import { beforeEach, describe, expect, it, vi } from "vitest";

import type { PhisSecretKindViewV1 } from "@phis/contracts/addon";

const state = vi.hoisted(() => ({ asked: [] as Array<{ locale: string; sourceLocale?: string; msgs: string[]; ctx?: string | null }>, fail: false, log: vi.fn() }));

vi.mock("server-only", () => ({}));
vi.mock("@/lib/log", () => ({ logRuntimeEvent: state.log, normalizeLogThrowable: (error: unknown) => ({ name: error instanceof Error ? error.name : "x" }) }));
vi.mock("@/lib/translations", () => ({
  translateBatchWithCache: async (input: { locale: string; sourceLocale?: string; msgs: string[]; ctx?: string | null }) => {
    state.asked.push(input);
    if (state.fail) throw new Error("catalogue down");
    return input.msgs.map((msg) => `[${input.locale}] ${msg}`);
  },
}));

import { translatePhisSecretKindViews } from "./kind-texts";

const view = (addonId: string, key: string): PhisSecretKindViewV1 => ({
  addonId, addonName: addonId, flags: 1, consumers: [],
  kind: {
    key, label: `${key} label`, description: `Where to get ${key}`, flags: 1,
    fields: [
      { name: "apiKey", label: "API key", description: "The secret part.", flags: 0 },
      { name: "account", label: "Account", flags: 4 },
    ],
  },
});

describe("the credential kinds in the reader's language", () => {
  beforeEach(() => { state.asked = []; state.fail = false; state.log.mockReset(); });

  it("translates kind and field texts in one batch per Add-on from its source locale, keeping identifiers", async () => {
    const views = [view("@a/one", "k.one"), view("@a/one", "k.two"), view("@a/two", "k.three")];
    const out = await translatePhisSecretKindViews(views, new Map([["@a/one", "en"], ["@a/two", "fr"]]), "de");
    expect(state.asked).toHaveLength(2);
    expect(state.asked[0]).toMatchObject({ locale: "de", sourceLocale: "en", ctx: "@a/one secret kind" });
    expect(state.asked[0]!.msgs).toEqual([
      "k.one label", "Where to get k.one", "API key", "The secret part.", "Account",
      "k.two label", "Where to get k.two", "API key", "The secret part.", "Account",
    ]);
    expect(state.asked[1]).toMatchObject({ sourceLocale: "fr", ctx: "@a/two secret kind" });
    expect(out[0]!.kind).toMatchObject({
      key: "k.one", flags: 1, label: "[de] k.one label", description: "[de] Where to get k.one",
    });
    expect(out[0]!.kind.fields).toEqual([
      { name: "apiKey", label: "[de] API key", description: "[de] The secret part.", flags: 0 },
      { name: "account", label: "[de] Account", flags: 4 },
    ]);
    expect(out[2]!.kind.label).toBe("[de] k.three label");
  });

  it("answers as written without a locale, and when the translation fails", async () => {
    const views = [view("@a/one", "k.one")];
    expect(await translatePhisSecretKindViews(views, new Map(), null)).toEqual(views);
    expect(state.asked).toHaveLength(0);
    state.fail = true;
    expect(await translatePhisSecretKindViews(views, new Map(), "de")).toEqual(views);
    expect(state.log).toHaveBeenCalledWith("warn", "secrets.kinds.translate_failed", expect.anything());
  });
});
