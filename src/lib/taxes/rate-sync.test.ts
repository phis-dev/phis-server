import { describe, expect, it } from "vitest";
import { PhisTaxRateSourceFeatureFlag, type PhisTaxRateReport, type PhisTaxRateSourceProbe, type PhisTaxRateSourceV1 } from "@phis/contracts/taxes";
import { askPhisTaxRateSources } from "./rate-sync.ts";
import type { PhisTaxRateSourceRecord } from "./types.ts";

type Answer = Record<string, { rate: string } | "unknown">;

/** A source answering from a table per date; it records what it was asked. */
function source(answers: Record<string, Answer>, fails = false) {
  const asked: { jurisdictions: readonly string[]; categories: readonly string[]; date: string }[] = [];
  const adapter: PhisTaxRateSourceV1 = {
    async probe() { throw new Error("not used"); },
    async reportRates(input) {
      asked.push({ jurisdictions: input.jurisdictions, categories: input.categories, date: input.date });
      if (fails) throw new Error("down");
      return input.jurisdictions.flatMap(jurisdiction => input.categories.map((category): PhisTaxRateReport => {
        const answer = answers[input.date]?.[`${jurisdiction}|${category}`] ?? "unknown";
        return answer === "unknown" ? { jurisdiction, category, outcome: "unknown", rate: null, taxability: null, label: null }
          : { jurisdiction, category, outcome: "reported", rate: answer.rate, taxability: "taxable", label: null };
      }));
    },
  };
  return { adapter, asked };
}

const record = (key: string): PhisTaxRateSourceRecord => ({ siteId: 1, key, providerAddonId: `@test/${key}`, providerKey: `@test/${key}/rates`,
  credentialReferences: {}, position: 1, probe: null, probedAt: null });
const probe = (countries: string[], flags = 0): PhisTaxRateSourceProbe => ({ accountIdentity: null, flags, presets: [],
  coverage: countries.map(country => ({ country, categories: ["general", "digital-goods"] })) });

describe("asking the rate sources in the administrator's order", () => {
  const today = "2026-12-06";
  const ahead = "2027-02-04";
  const pairs = [{ jurisdiction: "DE", category: "general" as const }, { jurisdiction: "FR", category: "general" as const },
    { jurisdiction: "CH", category: "general" as const }, { jurisdiction: "IT", category: "digital-goods" as const }];

  it("lets the first source that reports a rate decide, and a later one fill only what is left", async () => {
    const first = source({ [today]: { "DE|general": { rate: "19" }, "FR|general": "unknown" } });
    const second = source({ [today]: { "DE|general": { rate: "18" }, "FR|general": { rate: "20" } } });
    const found = await askPhisTaxRateSources({ pairs, date: today, aheadDate: ahead, signal: () => new AbortController().signal, sources: [
      { record: record("first"), source: first.adapter, probe: probe(["DE", "FR"]) },
      { record: record("second"), source: second.adapter, probe: probe(["DE", "FR", "IT"]) },
    ] });
    expect(found.answers.get("DE|general")).toMatchObject({ sourceKey: "first", report: { rate: "19" } });
    expect(found.answers.get("FR|general")).toMatchObject({ sourceKey: "second", report: { rate: "20" } });
    // Asked only about what it covers, one category per call: never CH, never DE once the first one answered.
    expect(first.asked).toEqual([{ jurisdictions: ["DE", "FR"], categories: ["general"], date: today }]);
    expect(second.asked).toEqual([{ jurisdictions: ["FR"], categories: ["general"], date: today }, { jurisdictions: ["IT"], categories: ["digital-goods"], date: today }]);
    expect([...found.silent].sort()).toEqual(["CH|general", "IT|digital-goods"]);
  });

  it("does not let a later source stand in for one that covers a pair and failed", async () => {
    const down = source({}, true);
    const second = source({ [today]: { "DE|general": { rate: "18" } } });
    const found = await askPhisTaxRateSources({ pairs, date: today, aheadDate: ahead, signal: () => new AbortController().signal, sources: [
      { record: record("down"), source: down.adapter, probe: probe(["DE"]) },
      { record: record("second"), source: second.adapter, probe: probe(["DE", "FR"]) },
    ] });
    expect(found.blocked.has("DE|general")).toBe(true);
    expect(found.answers.has("DE|general")).toBe(false);
    expect(found.outcomes.map(outcome => outcome.outcome)).toEqual(["failed", "answered"]);
  });

  it("asks a source that looks ahead about the pairs it decided, on the later date", async () => {
    const tedb = source({ [today]: { "DE|general": { rate: "19" } }, [ahead]: { "DE|general": { rate: "21" } } });
    const found = await askPhisTaxRateSources({ pairs, date: today, aheadDate: ahead, signal: () => new AbortController().signal, sources: [
      { record: record("tedb"), source: tedb.adapter, probe: probe(["DE", "FR"], PhisTaxRateSourceFeatureFlag.LooksAhead) },
    ] });
    expect(found.ahead.get("DE|general")?.report.rate).toBe("21");
    expect(tedb.asked.at(-1)).toEqual({ jurisdictions: ["DE"], categories: ["general"], date: ahead });
  });

  it("treats an answer of another shape as the source not answering", async () => {
    const odd: PhisTaxRateSourceV1 = { async probe() { throw new Error(); }, async reportRates() { return [{ jurisdiction: "XX", category: "general", outcome: "reported", rate: "1", taxability: "taxable", label: null }]; } };
    const found = await askPhisTaxRateSources({ pairs: [pairs[0]!], date: today, aheadDate: ahead, signal: () => new AbortController().signal, sources: [
      { record: record("odd"), source: odd, probe: probe(["DE"]) },
    ] });
    expect(found.blocked.has("DE|general")).toBe(true);
  });
});
