import { describe, expect, it } from "vitest";

import {
  PHIS_BILLING_DUNNING_SUGGESTIONS, PhisBillingDunningFlag, PhisBillingDunningLevelFlag, phisBillingDefaultSettings, phisBillingInterestMinor, phisBillingNextDunningStep, phisBillingPaymentCodeForAmount,
  readPhisBillingSettingsInput, type PhisBillingDunningReminderFacts,
  comparePhisBillingDunningPositions, phisBillingDunningSawSite, readPhisBillingDunningCursor, type PhisBillingDunningPosition,
} from "./dunning-rules.ts";
import { phisBillingPaymentCodeIssue } from "./payment-code.ts";
import { PhisBillingError } from "./validation.ts";
import { epcPayload, swissQrPayload } from "../../../test/billing-fixtures";

const DAY = 86_400_000;
const T0 = Date.parse("2026-06-01T00:00:00Z");
const at = (days: number) => new Date(T0 + days * DAY).toISOString();
const sent = (days: number) => ({ channel: "email" as const, at: at(days) });
const reminder = (level: number, dueDay: number, overrides: Partial<PhisBillingDunningReminderFacts> = {}): PhisBillingDunningReminderFacts =>
  ({ level, status: "available", dueAt: at(dueDay), delivery: sent(dueDay - 14), ...overrides });
const step = (now: number, reminders: PhisBillingDunningReminderFacts[], options: { firstLevelDisabled?: boolean; invoiceSent?: boolean } = {}) =>
  phisBillingNextDunningStep({
    now: T0 + now * DAY, invoice: { dueAt: at(0), delivery: options.invoiceSent === false ? { channel: "paper", at: null } : sent(-30) },
    reminders, firstLevelDisabled: options.firstLevelDisabled ?? false,
  });

describe("the step Core's dunning takes with an open invoice", () => {
  it("goes level by level: payment reminder, first reminder, final reminder, then ends", () => {
    expect(step(-1, [])).toEqual({ action: "wait", reason: "not-due" });
    expect(step(1, [])).toEqual({ action: "remind", level: 1 });
    expect(step(10, [reminder(1, 15)])).toEqual({ action: "wait", reason: "not-due" });
    expect(step(16, [reminder(1, 15)])).toEqual({ action: "remind", level: 2 });
    expect(step(31, [reminder(1, 15), reminder(2, 30)])).toEqual({ action: "remind", level: 3 });
    expect(step(40, [reminder(1, 15), reminder(2, 30), reminder(3, 45)])).toEqual({ action: "wait", reason: "not-due" });
    expect(step(46, [reminder(1, 15), reminder(2, 30), reminder(3, 45)])).toEqual({ action: "end" });
  });

  it("skips the payment reminder where the settings switch it off", () => {
    expect(step(1, [], { firstLevelDisabled: true })).toEqual({ action: "remind", level: 2 });
    expect(step(16, [reminder(2, 15)], { firstLevelDisabled: true })).toEqual({ action: "remind", level: 3 });
  });

  it("counts every reminder of the invoice, whoever issued it, but no voided one", () => {
    // An issuer's own first reminder at level 2: Core goes on at 3.
    expect(step(16, [reminder(2, 15)])).toEqual({ action: "remind", level: 3 });
    expect(step(16, [reminder(1, 15, { status: "voided", delivery: null })])).toEqual({ action: "remind", level: 1 });
    // A reminder past the last level ends it too, once its period passed.
    expect(step(16, [reminder(5, 15)])).toEqual({ action: "end" });
  });

  it("waits while the invoice or the latest reminder has not gone out, or a reminder is still being made", () => {
    expect(step(1, [], { invoiceSent: false })).toEqual({ action: "wait", reason: "not-sent" });
    expect(step(16, [reminder(1, 15, { delivery: { channel: "paper", at: null } })])).toEqual({ action: "wait", reason: "not-sent" });
    expect(step(16, [reminder(1, 15, { status: "pending" })])).toEqual({ action: "wait", reason: "pending" });
    // A guest's reminder its issuer delivers (no delivery) does not hold the next level back.
    expect(step(16, [reminder(1, 15, { delivery: null })])).toEqual({ action: "remind", level: 2 });
  });

  it("is the same step asked twice on one day: idempotent per day", () => {
    const reminders = [reminder(1, 15)];
    expect(step(16, reminders)).toEqual(step(16.5, reminders));
  });
});

describe("the interest a reminder charges", () => {
  it("is simple interest for whole days on what is open, rounded half up", () => {
    // 1000.00 at 5 % for 73 days: 10.00.
    expect(phisBillingInterestMinor(BigInt(100_000), "5", T0, T0 + 73 * DAY)).toBe(BigInt(1000));
    // 36.00 at 9.12 % for 30 days: 0.2698... -> 0.27.
    expect(phisBillingInterestMinor(BigInt(3600), "9.12", T0, T0 + 30 * DAY)).toBe(BigInt(27));
    expect(phisBillingInterestMinor(BigInt(3600), "5", T0, T0 + DAY - 1)).toBe(BigInt(0));
    expect(phisBillingInterestMinor(BigInt(0), "5", T0, T0 + 99 * DAY)).toBe(BigInt(0));
  });
});

describe("the payment code a reminder carries", () => {
  it("is the invoice's with the amount asked now, still a code Core accepts", () => {
    const swiss = phisBillingPaymentCodeForAmount({ scheme: "swiss-qr-bill", payload: swissQrPayload() }, BigInt(5600), "CHF")!;
    expect(swiss.payload.split("\n")[18]).toBe("56.00");
    expect(phisBillingPaymentCodeIssue(swiss, { currency: "CHF", iban: "CH4431999123000889012", reference: "210000000003139471430009017", referenceType: "qr-reference" })).toBeNull();
    const epc = phisBillingPaymentCodeForAmount({ scheme: "epc-qr", payload: epcPayload() }, BigInt(1530), "EUR")!;
    expect(epc.payload.split("\n")[7]).toBe("EUR15.30");
    expect(phisBillingPaymentCodeIssue(epc, { currency: "EUR", iban: "DE71110220330123456789", reference: "RF18539007547034", referenceType: "iso11649" })).toBeNull();
  });

  it("is none where the invoice had none", () => {
    expect(phisBillingPaymentCodeForAmount(null, BigInt(100), "CHF")).toBeNull();
  });
});

describe("the countries' suggestions", () => {
  it("make the fee taxable in Switzerland and Liechtenstein, not in Germany and Austria", () => {
    const taxable = Object.fromEntries(PHIS_BILLING_DUNNING_SUGGESTIONS.map(entry => [entry.country, (entry.dunningFlags & PhisBillingDunningFlag.FeeTaxable) !== 0]));
    expect(taxable).toEqual({ CH: true, LI: true, DE: false, AT: false });
  });
});

describe("the billing settings as staff write them", () => {
  const valid = () => ({
    version: 0, delivery: "email", dueDays: 14,
    dunning: { series: "reminders", interestRate: "5", flags: PhisBillingDunningFlag.FeeTaxable, levels: [
      { graceDays: 10, fees: {}, delivery: null, flags: PhisBillingDunningLevelFlag.Disabled },
      { graceDays: 14, fees: { CHF: "2000", EUR: "0" }, delivery: null, flags: PhisBillingDunningLevelFlag.Interest },
      { graceDays: 14, fees: { CHF: "3000" }, delivery: "paper", flags: PhisBillingDunningLevelFlag.Interest },
    ] },
  });
  const code = (value: unknown) => { try { readPhisBillingSettingsInput(value); return "accepted"; } catch (error) { return error instanceof PhisBillingError ? error.code : String(error); } };

  it("are read with a fee of nothing as no fee", () => {
    const read = readPhisBillingSettingsInput(valid());
    expect(read.dunning.levels[1]!.fees).toEqual({ CHF: "2000" });
    expect(read.dunning.levels[2]!.delivery).toBe("paper");
    expect(read.dunning.flags).toBe(PhisBillingDunningFlag.FeeTaxable);
    expect(read.dueDays).toBe(14);
  });

  it("take a payment term of 0 to 90 whole days, nothing else", () => {
    const withDays = (dueDays: unknown) => ({ ...valid(), dueDays });
    expect(code(withDays(0))).toBe("accepted");
    expect(code(withDays(90))).toBe("accepted");
    for (const bad of [-1, 91, 1.5, "30", null, undefined, Number.NaN]) expect(code(withDays(bad))).toBe("invalid_input");
  });

  it("are refused where a rule breaks", () => {
    const broken = (change: (value: ReturnType<typeof valid>) => void) => { const value = valid(); change(value); return code(value); };
    expect(broken(value => { value.dunning.levels.pop(); })).toBe("invalid_input");
    expect(broken(value => { value.dunning.levels[1]!.flags = PhisBillingDunningLevelFlag.Disabled; })).toBe("invalid_input");
    expect(broken(value => { value.dunning.levels[0]!.graceDays = 0; })).toBe("invalid_input");
    expect(broken(value => { (value.dunning.levels[0] as { fees: Record<string, string> }).fees = { XXX: "1" }; })).toBe("invalid_input");
    expect(broken(value => { value.dunning.interestRate = "0"; })).toBe("invalid_input");
    expect(broken(value => { value.dunning.interestRate = "5,5"; })).toBe("invalid_input");
    expect(broken(value => { value.delivery = "fax"; })).toBe("invalid_input");
    expect(broken(value => { value.dunning.series = "Not a key"; })).toBe("invalid_input");
    expect(broken(value => { value.dunning.flags = 2; })).toBe("invalid_input");
    expect(broken(value => { delete (value.dunning as { flags?: number }).flags; })).toBe("invalid_input");
  });

  it("default to e-mail, no series, no interest, 14 days a level and nothing charged", () => {
    expect(phisBillingDefaultSettings()).toEqual({ delivery: "email", dueDays: 30, dunning: { series: null, interestRate: null, flags: 0, levels: [
      { graceDays: 14, fees: {}, delivery: null, flags: 0 }, { graceDays: 14, fees: {}, delivery: null, flags: 0 }, { graceDays: 14, fees: {}, delivery: null, flags: 0 },
    ] } });
  });
});

describe("the walk of billing.dunning", () => {
  const at = (siteId: number, dueAt = "2026-07-01T00:00:00.000Z", id = "00000000-0000-4000-8000-000000000001"): PhisBillingDunningPosition => ({ siteId, dueAt, id });

  it("orders positions as the candidates are listed: Site, due date, id", () => {
    expect(comparePhisBillingDunningPositions(at(1, "2026-08-01T00:00:00.000Z"), at(2))).toBeLessThan(0);
    expect(comparePhisBillingDunningPositions(at(2, "2026-06-01T00:00:00.000Z"), at(2))).toBeLessThan(0);
    expect(comparePhisBillingDunningPositions(at(2, undefined, "00000000-0000-4000-8000-000000000002"), at(2))).toBeGreaterThan(0);
    expect(comparePhisBillingDunningPositions(at(2), at(2))).toBe(0);
  });

  it("reads back only the cursor it wrote", () => {
    expect(readPhisBillingDunningCursor(null)).toBeNull();
    expect(readPhisBillingDunningCursor(at(3))).toEqual(at(3));
    for (const value of [{}, [], "x", { ...at(3), extra: 1 }, { ...at(3), siteId: "3" }, { ...at(3), dueAt: "later" }, { ...at(3), id: "not-a-uuid" }]) {
      expect(() => readPhisBillingDunningCursor(value)).toThrow(/cursor of billing\.dunning/u);
    }
  });

  it("sees a Site whole where it walked past it, never the one it began or stopped within", () => {
    const sites = [1, 2, 3, 4, 5, 6];
    const seen = (walk: Parameters<typeof phisBillingDunningSawSite>[0]) => sites.filter((siteId) => phisBillingDunningSawSite(walk, siteId));
    // From the beginning, stopped by its limit within Site 4.
    expect(seen({ start: null, wrapped: false, complete: false, lastBefore: at(4), lastAfter: null })).toEqual([1, 2, 3]);
    // Went on within Site 2 and stopped within Site 5: the Sites in between, those without candidates too.
    expect(seen({ start: at(2), wrapped: false, complete: false, lastBefore: at(5), lastAfter: null })).toEqual([3, 4]);
    // Reached the end, wrapped, and stopped within Site 2 on the way back.
    expect(seen({ start: at(4), wrapped: true, complete: false, lastBefore: at(6), lastAfter: at(2) })).toEqual([1, 5, 6]);
    // Nothing looked at: nothing seen.
    expect(seen({ start: at(4), wrapped: false, complete: false, lastBefore: null, lastAfter: null })).toEqual([]);
    // Came round to where it began: every Site.
    expect(seen({ start: at(4), wrapped: true, complete: true, lastBefore: at(6), lastAfter: at(4) })).toEqual(sites);
  });
});
