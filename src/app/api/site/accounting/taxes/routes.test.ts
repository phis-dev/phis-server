import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest, NextResponse } from "next/server";

vi.mock("server-only", () => ({}));

const mocks = vi.hoisted(() => ({
  billing: vi.fn(),
  settings: vi.fn(),
  listProfiles: vi.fn(),
  readProfile: vi.fn(),
  listRates: vi.fn(),
  listRegistrations: vi.fn(),
  listChanges: vi.fn(),
  listSources: vi.fn(),
  readSync: vi.fn(),
  setSync: vi.fn(),
  order: vi.fn(),
  claim: vi.fn(),
  journal: vi.fn(),
  readTransaction: vi.fn(),
  transactionsOf: vi.fn(),
  report: vi.fn(),
  tasks: vi.fn(),
  retry: vi.fn(),
  addRegistrations: vi.fn(),
  endRegistration: vi.fn(),
  propose: vi.fn(),
  confirm: vi.fn(),
  reject: vi.fn(),
  importPreset: vi.fn(),
  sync: vi.fn(),
  preset: vi.fn(),
  settle: vi.fn(),
}));

vi.mock("@/lib/guards/site-admin-api", () => ({
  requireSiteBillingApiContext: mocks.billing, requireSiteAccountingSettingsApiContext: mocks.settings,
}));
vi.mock("@/lib/db", () => ({ getPool: () => ({}) }));
vi.mock("@/db/taxes.mts", () => ({
  listPhisTaxProfiles: mocks.listProfiles, readPhisTaxProfile: mocks.readProfile, listPhisTaxRates: mocks.listRates, listPhisTaxRegistrations: mocks.listRegistrations,
  listPhisTaxRateChanges: mocks.listChanges, listPhisTaxRateSources: mocks.listSources, readPhisTaxRateSync: mocks.readSync, setPhisTaxRateSyncEvery: mocks.setSync,
  orderPhisTaxRateSources: mocks.order, claimPhisTaxRateSyncCheck: mocks.claim,
}));
vi.mock("@/db/tax-ledger.mts", () => ({
  listPhisTaxJournal: mocks.journal, readPhisTaxTransaction: mocks.readTransaction, listPhisTaxTransactionsOf: mocks.transactionsOf, sumPhisTaxReport: mocks.report,
}));
vi.mock("@/db/payment-records.mts", () => ({ listPhisPaymentRecordTasks: mocks.tasks, retryPhisPaymentRecordTasks: mocks.retry }));
vi.mock("@/lib/taxes/rate-table", () => ({
  addPhisTaxRegistrations: mocks.addRegistrations, endPhisTaxRegistrationOf: mocks.endRegistration, proposePhisTaxRateChange: mocks.propose,
  confirmPhisTaxRateChange: mocks.confirm, rejectPhisTaxRateChange: mocks.reject, importPhisTaxPreset: mocks.importPreset,
}));
vi.mock("@/lib/taxes/runtime", () => ({ runPhisTaxRateSync: mocks.sync, readPhisTaxRatePreset: mocks.preset }));
vi.mock("@/lib/taxes/notice", () => ({ settlePhisTaxRatesNotice: mocks.settle }));
vi.mock("@/lib/addons/services", () => ({
  PhiServiceProviderUnavailableError: class PhiServiceProviderUnavailableError extends Error {},
}));

import { PhiServiceProviderUnavailableError } from "@/lib/addons/services";
import { PhisTaxError } from "@/lib/taxes/validation";
import { GET as profiles } from "./profiles/route";
import { GET as rates } from "./profiles/[key]/rates/route";
import { GET as registrations, POST as addRegistration } from "./profiles/[key]/registrations/route";
import { POST as endRegistration } from "./profiles/[key]/registrations/[id]/end/route";
import { GET as changes, POST as propose } from "./profiles/[key]/changes/route";
import { POST as importPreset } from "./profiles/[key]/import/route";
import { POST as confirm } from "./changes/[id]/confirm/route";
import { POST as reject } from "./changes/[id]/reject/route";
import { GET as sources } from "./sources/route";
import { POST as sync } from "./sources/sync/route";
import { GET as preset } from "./sources/[key]/presets/[preset]/route";
import { GET as transactions } from "./transactions/route";
import { GET as transaction } from "./transactions/[id]/route";
import { GET as report } from "./report/route";
import { GET as recordings } from "./recordings/route";
import { POST as retry } from "./recordings/[paymentId]/retry/route";
import { PUT as order } from "../../settings/taxes/sources/order/route";
import { PUT as schedule } from "../../settings/taxes/sources/schedule/route";

const SITE = { id: 7, key: "shop", timeZone: "Europe/Zurich" };
const USER = 41;
const CHANGE_ID = "7d0f8d3e-27c5-4f0a-9d0e-1b2c3d4e5f60";
const OTHER_ID = "8e1f9e4f-38d6-4a1b-8e1f-2c3d4e5f6071";
const PAYMENT = "9f2a0f50-49e7-4b2c-9f2a-3d4e5f607182";
const REFUND = "a03b1061-5af8-4c3d-a03b-4e5f60718293";

const call = (handler: (request: NextRequest, context: { params: Promise<never> }) => Promise<Response>, path: string,
  init: { method?: string; body?: unknown; params?: Record<string, string> } = {}) =>
  handler(new NextRequest(`https://site.test${path}`, { method: init.method ?? "GET", body: init.body === undefined ? undefined : JSON.stringify(init.body) }),
    { params: Promise.resolve(init.params ?? {}) as Promise<never> });

const profile = { siteId: 7, key: "rates", providerKey: "phis-rates", providerAddonId: null, mode: "live", homeCountry: "CH", credentialReferences: { token: "secret:x" },
  accountIdentity: "acct", revision: 3, enabled: true, retired: false, probedAt: "2026-12-01T00:00:00.000Z", features: null };
const source = { siteId: 7, key: "estv", providerAddonId: "@acme/rates", providerKey: "@acme/rates/ch", credentialReferences: { key: "secret:y" }, position: 1, probe: null, probedAt: null };
const changeOf = (id: string) => ({ id, profileKey: "rates", kind: "open", state: "proposed" });

beforeEach(() => {
  vi.clearAllMocks();
  const pass = { context: { site: SITE, session: { userId: USER }, siteRole: {}, tokenMode: null }, error: null };
  mocks.billing.mockResolvedValue(pass);
  mocks.settings.mockResolvedValue(pass);
  mocks.readProfile.mockResolvedValue(profile);
  mocks.listRegistrations.mockResolvedValue([{ id: "r1", jurisdiction: "CH", kind: "domestic", taxId: null, activeFrom: "2024-01-01", expiresAt: null }]);
  mocks.readSync.mockResolvedValue({ everyDays: 7, lastRunAt: null, lastResult: null });
});

describe("Accounting > Taxes routes", () => {
  it("answers the guard's refusal on every route before reading anything: daily work and Settings", async () => {
    const refusal = NextResponse.json({ error: "Site accountant or admin role required." }, { status: 403 });
    mocks.billing.mockResolvedValue({ context: null, error: refusal });
    const daily = [
      call(profiles, "/api/site/accounting/taxes/profiles"), call(transactions, "/x"), call(transaction, "/x", { params: { id: CHANGE_ID } }),
      call(report, "/x?from=2026-01-01&to=2026-03-31"), call(recordings, "/x"), call(retry, "/x", { method: "POST", body: {}, params: { paymentId: PAYMENT } }),
    ];
    for (const response of await Promise.all(daily)) expect(response.status).toBe(403);
    // What defines the taxes is Accounting > Settings: a Manager on the accounting ladder, whom an Accountant
    // passing the daily guard is not.
    mocks.billing.mockResolvedValue({ context: { site: SITE, session: { userId: USER } }, error: null });
    mocks.settings.mockImplementation(async () => ({ context: null, error: NextResponse.json({ error: "Not permitted." }, { status: 403 }) }));
    const settings = [
      call(rates, "/x", { params: { key: "rates" } }), call(registrations, "/x", { params: { key: "rates" } }),
      call(addRegistration, "/x", { method: "POST", body: {}, params: { key: "rates" } }), call(endRegistration, "/x", { method: "POST", body: {}, params: { key: "rates", id: "r1" } }),
      call(changes, "/x", { params: { key: "rates" } }), call(propose, "/x", { method: "POST", body: {}, params: { key: "rates" } }),
      call(importPreset, "/x", { method: "POST", body: {}, params: { key: "rates" } }), call(confirm, "/x", { method: "POST", body: {}, params: { id: CHANGE_ID } }),
      call(reject, "/x", { method: "POST", body: {}, params: { id: CHANGE_ID } }), call(sources, "/x"), call(sync, "/x", { method: "POST" }),
      call(preset, "/x", { params: { key: "estv", preset: "ch" } }),
    ];
    for (const response of await Promise.all(settings)) {
      expect(response.status).toBe(403);
      expect(await response.json()).toEqual({ error: "Not permitted." });
    }
    // The sources' order and schedule are Settings as well (owner, 2026-12-09).
    for (const response of [
      await call(order, "/x", { method: "PUT", body: { keys: ["estv"] } }), await call(schedule, "/x", { method: "PUT", body: { everyDays: 3 } }),
    ]) expect(response.status).toBe(403);
    for (const mock of [mocks.listProfiles, mocks.readProfile, mocks.listChanges, mocks.propose, mocks.claim, mocks.sync, mocks.order, mocks.setSync, mocks.retry]) {
      expect(mock).not.toHaveBeenCalled();
    }
  });

  it("shows profiles and sources without credentials, account identity or grants", async () => {
    mocks.listProfiles.mockResolvedValue([profile, { ...profile, key: "old", enabled: false, retired: true }]);
    expect(await (await call(profiles, "/x")).json()).toEqual({ profiles: [
      { key: "rates", providerKey: "phis-rates", providerAddonId: null, mode: "live", state: "enabled", homeCountry: "CH", probedAt: "2026-12-01T00:00:00.000Z", features: null },
      { key: "old", providerKey: "phis-rates", providerAddonId: null, mode: "live", state: "retired", homeCountry: "CH", probedAt: "2026-12-01T00:00:00.000Z", features: null },
    ] });
    mocks.listSources.mockResolvedValue([source]);
    const body = await (await call(sources, "/x")).json();
    expect(body).toEqual({ sources: [{ key: "estv", providerKey: "@acme/rates/ch", providerAddonId: "@acme/rates", position: 1, probe: null, probedAt: null }],
      schedule: { everyDays: 7, lastRunAt: null, lastResult: null } });
    expect(JSON.stringify(body)).not.toContain("secret");
  });

  it("reads the rates on today in the Site's time zone, a day, or all, without the internal milli rate", async () => {
    vi.useFakeTimers({ now: new Date("2026-12-31T23:30:00Z"), toFake: ["Date"] });
    try {
      mocks.listRates.mockResolvedValue([{ id: "row", rate: "8.1", rateMilli: 8100, silentSince: null }]);
      expect(await (await call(rates, "/x", { params: { key: "rates" } })).json()).toEqual({ on: "2027-01-01", rows: [{ id: "row", rate: "8.1", silentSince: null }] });
      expect((await (await call(rates, "/x?on=2026-06-01", { params: { key: "rates" } })).json()).on).toBe("2026-06-01");
      expect((await (await call(rates, "/x?all=1", { params: { key: "rates" } })).json()).on).toBeNull();
      expect(mocks.listRates.mock.calls.map(args => args[3])).toEqual(["2027-01-01", "2026-06-01", null]);
    } finally { vi.useRealTimers(); }
    expect((await call(rates, "/x?all=1&on=2026-06-01", { params: { key: "rates" } })).status).toBe(400);
    expect((await call(rates, "/x?on=June", { params: { key: "rates" } })).status).toBe(400);
    mocks.readProfile.mockResolvedValue(null);
    expect(await (await call(rates, "/x", { params: { key: "nope" } })).json()).toEqual({ error: "No such tax profile.", code: "not_found" });
  });

  it("adds registrations with 201 and the list, refuses a malformed body, and answers 409 where a taxable row depends on one", async () => {
    mocks.addRegistrations.mockResolvedValue(["r2"]);
    const body = { jurisdictions: ["CH", "LI"], kind: "domestic", taxId: "CHE-123.456.788 MWST", activeFrom: "2025-01-01", expiresAt: null };
    const added = await call(addRegistration, "/x", { method: "POST", body, params: { key: "rates" } });
    expect(added.status).toBe(201);
    expect(await added.json()).toMatchObject({ ids: ["r2"], registrations: [{ id: "r1" }] });
    expect(mocks.addRegistrations).toHaveBeenCalledWith({}, 7, "rates", body);
    mocks.addRegistrations.mockClear();
    await call(addRegistration, "/x", { method: "POST", body: { ...body, taxId: "", expiresAt: "" }, params: { key: "rates" } });
    expect(mocks.addRegistrations).toHaveBeenCalledWith({}, 7, "rates", { ...body, taxId: null, expiresAt: null });
    expect((await call(addRegistration, "/x", { method: "POST", body: { ...body, taxId: 5 }, params: { key: "rates" } })).status).toBe(400);
    mocks.endRegistration.mockRejectedValue(new PhisTaxError("invalid_state", "Taxable row x of CH applies past 2025-12-31; close it first."));
    const ended = await call(endRegistration, "/x", { method: "POST", body: { expiresAt: "2025-12-31" }, params: { key: "rates", id: "r1" } });
    expect(ended.status).toBe(409);
    expect((await ended.json()).code).toBe("invalid_state");
  });

  it("pages the change log newest first by an opaque cursor", async () => {
    mocks.listChanges.mockResolvedValueOnce([changeOf(CHANGE_ID), changeOf(OTHER_ID)]);
    const first = await (await call(changes, "/x?limit=1&state=proposed", { params: { key: "rates" } })).json();
    expect(first.changes).toEqual([changeOf(CHANGE_ID)]);
    expect(mocks.listChanges).toHaveBeenLastCalledWith({}, 7, { profileKey: "rates", state: "proposed", limit: 2, after: null });
    mocks.listChanges.mockResolvedValueOnce([changeOf(OTHER_ID)]);
    const second = await (await call(changes, `/x?limit=1&cursor=${first.cursor}`, { params: { key: "rates" } })).json();
    expect(mocks.listChanges).toHaveBeenLastCalledWith({}, 7, { profileKey: "rates", state: null, limit: 2, after: CHANGE_ID });
    expect(second).toEqual({ changes: [changeOf(OTHER_ID)], cursor: null });
    expect((await call(changes, "/x?state=open", { params: { key: "rates" } })).status).toBe(400);
    expect((await call(changes, "/x?cursor=bm9wZQ", { params: { key: "rates" } })).status).toBe(400);
    expect((await call(changes, "/x?limit=101", { params: { key: "rates" } })).status).toBe(400);
  });

  it("proposes as the acting person, only with the fields a kind takes", async () => {
    mocks.propose.mockResolvedValue(changeOf(CHANGE_ID));
    const row = { country: "CH", region: null, category: "general", taxability: "taxable", rate: "8.1", jurisdiction: "CH", label: "MWST", flags: ["reverse-charge", "sourced"] };
    const opened = await call(propose, "/x", { method: "POST", body: { kind: "open", ...row, validFrom: "2027-01-01", validTo: "" }, params: { key: "rates" } });
    expect(opened.status).toBe(201);
    expect(mocks.propose).toHaveBeenLastCalledWith({}, 7, "rates", { kind: "open", row: { ...row, flags: 3 }, validFrom: "2027-01-01", validTo: null }, { kind: "user", userId: USER });
    await call(propose, "/x", { method: "POST", body: { kind: "open", ...row, region: "", flags: [], validFrom: "2027-01-01" }, params: { key: "rates" } });
    expect(mocks.propose).toHaveBeenLastCalledWith({}, 7, "rates", { kind: "open", row: { ...row, flags: 0 }, validFrom: "2027-01-01", validTo: null }, { kind: "user", userId: USER });
    await call(propose, "/x", { method: "POST", body: { kind: "replace", rateId: "row", validFrom: "2027-01-01", rate: "8.5", label: "", taxability: null }, params: { key: "rates" } });
    expect(mocks.propose).toHaveBeenLastCalledWith({}, 7, "rates", { kind: "replace", rateId: "row", validFrom: "2027-01-01", changes: { rate: "8.5" } }, { kind: "user", userId: USER });
    await call(propose, "/x", { method: "POST", body: { kind: "replace", rateId: "row", validFrom: "2027-01-01", flags: [] }, params: { key: "rates" } });
    expect(mocks.propose).toHaveBeenLastCalledWith({}, 7, "rates", { kind: "replace", rateId: "row", validFrom: "2027-01-01", changes: { flags: 0 } }, { kind: "user", userId: USER });
    await call(propose, "/x", { method: "POST", body: { kind: "close", rateId: "row", validTo: "2027-06-30" }, params: { key: "rates" } });
    expect(mocks.propose).toHaveBeenLastCalledWith({}, 7, "rates", { kind: "close", rateId: "row", validTo: "2027-06-30" }, { kind: "user", userId: USER });
    mocks.propose.mockClear();
    // A replacement keeps the row's country, region and category: naming them is refused, not ignored.
    for (const body of [
      { kind: "replace", rateId: "row", validFrom: "2027-01-01", country: "DE", rate: "19" },
      { kind: "replace", rateId: "row", validFrom: "2027-01-01" },
      { kind: "replace", rateId: "row", validFrom: "2027-01-01", rate: "", label: "", flags: null },
      { kind: "replace", rateId: "row", validFrom: "2027-01-01", changes: { rate: "8.5" } },
      { kind: "open", ...row, id: "x", validFrom: "2027-01-01" },
      { kind: "open", ...row, label: "", validFrom: "2027-01-01" },
      { kind: "open", ...row, flags: ["nope"], validFrom: "2027-01-01" },
      { kind: "open", row, validFrom: "2027-01-01" },
      { kind: "open", ...row, validFrom: "" },
      { kind: "close", validTo: "2027-06-30" },
      { kind: "close", rateId: "row", validTo: "" },
      { kind: "edit" },
    ]) expect((await call(propose, "/x", { method: "POST", body, params: { key: "rates" } })).status).toBe(400);
    expect((await (await call(propose, "/x", { method: "POST", body: { kind: "open", ...row, label: "", validFrom: "2027-01-01" }, params: { key: "rates" } })).json()).error).toBe("label is required.");
    expect(mocks.propose).not.toHaveBeenCalled();
  });

  it("confirms and rejects as the acting person, the same person who proposed may confirm", async () => {
    mocks.confirm.mockResolvedValue({ change: changeOf(CHANGE_ID), openedRateId: "row-2", recordedSince: 3 });
    const confirmed = await call(confirm, "/x", { method: "POST", body: { effectiveOn: "2026-11-01" }, params: { id: CHANGE_ID } });
    expect(await confirmed.json()).toEqual({ change: changeOf(CHANGE_ID), openedRateId: "row-2", recordedSince: 3 });
    expect(mocks.confirm).toHaveBeenLastCalledWith({}, 7, CHANGE_ID, { kind: "user", userId: USER }, "2026-11-01");
    // A decision settles the notice of proposed rates.
    expect(mocks.settle).toHaveBeenLastCalledWith(expect.objectContaining({ id: 7 }));
    await call(confirm, "/x", { method: "POST", body: {}, params: { id: CHANGE_ID } });
    expect(mocks.confirm).toHaveBeenLastCalledWith({}, 7, CHANGE_ID, { kind: "user", userId: USER }, null);
    await call(confirm, "/x", { method: "POST", body: { effectiveOn: "" }, params: { id: CHANGE_ID } });
    expect(mocks.confirm).toHaveBeenLastCalledWith({}, 7, CHANGE_ID, { kind: "user", userId: USER }, null);
    mocks.confirm.mockRejectedValue(new PhisTaxError("invalid_state", "The change is confirmed."));
    expect((await call(confirm, "/x", { method: "POST", body: {}, params: { id: CHANGE_ID } })).status).toBe(409);
    mocks.reject.mockResolvedValue(changeOf(CHANGE_ID));
    expect(await (await call(reject, "/x", { method: "POST", body: { reason: "Wrong rate." }, params: { id: CHANGE_ID } })).json()).toEqual({ change: changeOf(CHANGE_ID) });
    expect(mocks.reject).toHaveBeenLastCalledWith({}, 7, CHANGE_ID, { kind: "user", userId: USER }, "Wrong rate.");
    mocks.reject.mockRejectedValue(new PhisTaxError("not_found", "No such change."));
    expect((await call(reject, "/x", { method: "POST", body: { reason: "x" }, params: { id: OTHER_ID } })).status).toBe(404);
  });

  it("checks now at most once in ten minutes and answers the run", async () => {
    const result = { date: "2026-12-06", sources: [], checked: 1, proposed: 2, pending: 0, silent: 0, blocked: 0, unasked: 0 };
    mocks.claim.mockResolvedValueOnce(true);
    mocks.sync.mockResolvedValue(result);
    expect(await (await call(sync, "/x", { method: "POST" })).json()).toEqual({ result });
    expect(mocks.claim).toHaveBeenCalledWith({}, 7, 600);
    expect(mocks.sync).toHaveBeenCalledWith({ siteId: 7, siteKey: "shop", timeZone: "Europe/Zurich" }, expect.any(AbortSignal));
    mocks.claim.mockResolvedValueOnce(false);
    const limited = await call(sync, "/x", { method: "POST" });
    expect(limited.status).toBe(429);
    expect((await limited.json()).code).toBe("rate_limited");
    expect(mocks.sync).toHaveBeenCalledTimes(1);
  });

  it("asks a source for a preset, 503 where it is unavailable, and imports as the acting person", async () => {
    const shown = { key: "ch", label: "Switzerland", asOf: "2026-01-01", countries: ["CH"], rows: [] };
    mocks.preset.mockResolvedValue({ sourceKey: "estv", preset: shown });
    expect(await (await call(preset, "/x", { params: { key: "estv", preset: "ch" } })).json()).toEqual({ preset: shown });
    expect(mocks.preset).toHaveBeenCalledWith({ siteId: 7, siteKey: "shop" }, "estv", "ch");
    mocks.preset.mockRejectedValueOnce(new PhiServiceProviderUnavailableError("tax-rates", "@acme/rates/ch", "not installed"));
    const unavailable = await call(preset, "/x", { params: { key: "estv", preset: "ch" } });
    expect(unavailable.status).toBe(503);
    expect((await unavailable.json()).code).toBe("provider_unavailable");

    mocks.importPreset.mockResolvedValue({ preset: { source: "estv", key: "ch", asOf: "2026-01-01" }, rows: ["row-1"] });
    const imported = await call(importPreset, "/x", { method: "POST", body: { source: "estv", preset: "ch", from: "2027-01-01", sourced: true }, params: { key: "rates" } });
    expect(imported.status).toBe(201);
    expect(await imported.json()).toEqual({ preset: { source: "estv", key: "ch", asOf: "2026-01-01" }, rows: ["row-1"] });
    expect(mocks.importPreset).toHaveBeenCalledWith({}, 7, "rates", shown, { sourceKey: "estv", from: "2027-01-01", sourced: true, actor: { kind: "user", userId: USER } });
    await call(importPreset, "/x", { method: "POST", body: { source: "estv", preset: "ch", from: "", sourced: false }, params: { key: "rates" } });
    expect(mocks.importPreset).toHaveBeenLastCalledWith({}, 7, "rates", shown, { sourceKey: "estv", from: null, sourced: false, actor: { kind: "user", userId: USER } });
    for (const body of [{ source: "estv", preset: "ch", from: null }, { source: "estv", preset: "ch", from: "soon", sourced: false }]) {
      expect((await call(importPreset, "/x", { method: "POST", body, params: { key: "rates" } })).status).toBe(400);
    }
  });

  it("orders the sources and sets the schedule under Settings, Admin only", async () => {
    mocks.order.mockResolvedValue([source]);
    expect(await (await call(order, "/x", { method: "PUT", body: { keys: ["estv"] } })).json()).toEqual({ sources: [
      { key: "estv", providerKey: "@acme/rates/ch", providerAddonId: "@acme/rates", position: 1, probe: null, probedAt: null }] });
    expect(mocks.order).toHaveBeenCalledWith({}, 7, ["estv"]);
    mocks.order.mockRejectedValue(new PhisTaxError("invalid_input", "Name every rate source of the Site once, in order: estv."));
    expect((await call(order, "/x", { method: "PUT", body: { keys: [] } })).status).toBe(400);
    expect((await call(order, "/x", { method: "PUT", body: { keys: "estv" } })).status).toBe(400);
    mocks.readSync.mockResolvedValue({ everyDays: 3, lastRunAt: null, lastResult: null });
    expect(await (await call(schedule, "/x", { method: "PUT", body: { everyDays: 3 } })).json()).toEqual({ schedule: { everyDays: 3, lastRunAt: null, lastResult: null } });
    expect(mocks.setSync).toHaveBeenCalledWith({}, 7, 3);
    for (const everyDays of [0, 367, 1.5, "7"]) expect((await call(schedule, "/x", { method: "PUT", body: { everyDays } })).status).toBe(400);
    expect(mocks.billing).not.toHaveBeenCalled();
  });

  it("lists the ledger live by default with a cursor, and one transaction with its reversals", async () => {
    mocks.journal.mockResolvedValue([{ id: CHANGE_ID }, { id: OTHER_ID }]);
    const page = await (await call(transactions, "/x?limit=1&from=2026-01-01&to=2026-12-31&profile=rates&addon=@acme/shop")).json();
    expect(page.transactions).toEqual([{ id: CHANGE_ID }]);
    expect(mocks.journal).toHaveBeenLastCalledWith({}, 7, "Europe/Zurich", { profileKey: "rates", consumerAddonId: "@acme/shop", from: "2026-01-01", to: "2026-12-31", mode: "live", limit: 2, after: null });
    await call(transactions, `/x?mode=test&cursor=${page.cursor}`);
    expect(mocks.journal).toHaveBeenLastCalledWith({}, 7, "Europe/Zurich", { profileKey: null, consumerAddonId: null, from: null, to: null, mode: "test", limit: 51, after: CHANGE_ID });
    expect((await call(transactions, "/x?mode=all")).status).toBe(400);
    expect((await call(transactions, "/x?from=2026-02-01&to=2026-01-01")).status).toBe(400);

    mocks.readTransaction.mockResolvedValue({ consumerAddonId: "@acme/shop", record: { id: CHANGE_ID, kind: "sale" } });
    mocks.transactionsOf.mockResolvedValue([{ id: OTHER_ID, kind: "reversal" }]);
    expect(await (await call(transaction, "/x", { params: { id: CHANGE_ID } })).json()).toEqual({ transaction: { id: CHANGE_ID, kind: "sale" }, reversals: [{ id: OTHER_ID, kind: "reversal" }] });
    expect(mocks.transactionsOf).toHaveBeenCalledWith({}, { siteId: 7, consumerAddonId: "@acme/shop" }, { reversesId: CHANGE_ID });
    mocks.readTransaction.mockResolvedValue(null);
    expect((await call(transaction, "/x", { params: { id: OTHER_ID } })).status).toBe(404);
  });

  it("answers the report as JSON or as a CSV download, and requires the period", async () => {
    mocks.report.mockResolvedValue([{ profileKey: "rates", jurisdiction: "CH", rateMilli: 8100, currency: "CHF", taxability: "taxable", kind: "sale", baseMinor: "10000", taxMinor: "810", lines: 1 }]);
    const json = await (await call(report, "/x?from=2026-01-01&to=2026-03-31")).json();
    expect(json).toMatchObject({ from: "2026-01-01", to: "2026-03-31", rows: [{ jurisdiction: "CH", rate: "8.1", net: { baseMinor: "10000", taxMinor: "810" } }] });
    const csv = await call(report, "/x?from=2026-01-01&to=2026-03-31&format=csv&profile=rates");
    expect(csv.headers.get("content-type")).toBe("text/csv; charset=utf-8");
    expect(csv.headers.get("content-disposition")).toBe("attachment; filename=\"taxes-2026-01-01-2026-03-31.csv\"");
    expect((await csv.text()).split("\n")[1]).toBe("rates,CH,8.1,CHF,taxable,100.00,8.10,0.00,0.00,100.00,8.10,1");
    expect(mocks.report).toHaveBeenLastCalledWith({}, 7, "Europe/Zurich", { from: "2026-01-01", to: "2026-03-31", profileKey: "rates" });
    for (const query of ["?to=2026-03-31", "?from=2026-04-01&to=2026-03-31", "?from=2026-01-01&to=2026-03-31&format=pdf"]) {
      expect((await call(report, `/x${query}`)).status).toBe(400);
    }
  });

  it("lists failed recordings by default with a cursor of payment and refund, and retries what failed", async () => {
    const task = (refundId: string | null) => ({ paymentId: PAYMENT, refundId, state: "failed" });
    mocks.tasks.mockResolvedValueOnce([task(REFUND), task(null)]);
    const first = await (await call(recordings, "/x?limit=1")).json();
    expect(first.recordings).toEqual([task(REFUND)]);
    expect(mocks.tasks).toHaveBeenLastCalledWith({}, 7, "tax", "failed", 2, null);
    mocks.tasks.mockResolvedValueOnce([]);
    await call(recordings, `/x?state=pending&cursor=${first.cursor}`);
    expect(mocks.tasks).toHaveBeenLastCalledWith({}, 7, "tax", "pending", 51, { paymentId: PAYMENT, refundId: REFUND });
    expect((await call(recordings, "/x?state=lost")).status).toBe(400);

    mocks.retry.mockResolvedValue(2);
    expect(await (await call(retry, "/x", { method: "POST", body: {}, params: { paymentId: PAYMENT } })).json()).toEqual({ retried: 2 });
    expect(mocks.retry).toHaveBeenLastCalledWith({}, 7, PAYMENT, "tax", undefined);
    await call(retry, "/x", { method: "POST", body: { refundId: null }, params: { paymentId: PAYMENT } });
    expect(mocks.retry).toHaveBeenLastCalledWith({}, 7, PAYMENT, "tax", null);
    await call(retry, "/x", { method: "POST", body: { refundId: REFUND }, params: { paymentId: PAYMENT } });
    expect(mocks.retry).toHaveBeenLastCalledWith({}, 7, PAYMENT, "tax", REFUND);
    expect((await call(retry, "/x", { method: "POST", body: { refundId: "r" }, params: { paymentId: PAYMENT } })).status).toBe(400);
    mocks.retry.mockResolvedValue(0);
    expect(await (await call(retry, "/x", { method: "POST", body: {}, params: { paymentId: PAYMENT } })).json()).toEqual({ error: "No failed tax recording of this payment.", code: "not_found" });
    expect((await call(retry, "/x", { method: "POST", body: {}, params: { paymentId: "not-a-payment" } })).status).toBe(404);
  });
});
