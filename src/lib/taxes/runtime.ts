import "server-only";
import type { PhisAddonManifestV1 } from "@phis/contracts/addon";
import { PHIS_SERVICE_KINDS, PHIS_SITE_ACCESS } from "@phis/contracts/addon";
import type { PhisTaxesCapabilityV1 } from "@phis/contracts/taxes";
import { getPool } from "../db";
import { listDuePhisTaxRateSyncSites, readPhisTaxRateSource } from "../../db/taxes.mts";
import { listUnresolvedPhisTaxOperations, prunePhisTaxLedger } from "../../db/tax-ledger.mts";
import { resolvePhisServiceProvider } from "../addons/services.ts";
import { holdsPhisSiteAccess } from "../addons/site-access.ts";
import { buildPhisAddonRolesCapability } from "../addons/roles-capability.ts";
import { resolvePhiSecret } from "../secrets/resolver";
import { logRuntimeEvent, normalizeLogThrowable } from "../log";
import { PHIS_TAX_CALL_TIMEOUT_MS, PHIS_TAX_ID_CHECK_KEEP_DAYS, PHIS_TAX_RECOVERY_LIMIT } from "../constants/taxes.ts";
import { PhisTaxEngine, type PhisTaxProviderFailure } from "./engine.ts";
import { createPhisTaxProvider, createPhisTaxRateSource } from "./provider.ts";
import { noticePhisTaxRatesProposed } from "./notice.ts";
import { syncPhisTaxRates, type PhisTaxRateSyncResult } from "./rate-sync.ts";
import { PhisTaxError, validatePhisTaxRatePreset, validatePhisTaxRateSourceProbe } from "./validation.ts";
import type { PhisTaxAuthority, PhisTaxProfile, PhisTaxRateSourceRecord, PhisTaxScope } from "./types.ts";

/** A profile's tax service, reached through the installed Add-on the way a payment Provider is; also for what payments under `stated` ask. */
export async function resolvePhisTaxProvider(profile: PhisTaxProfile, siteKey: string) {
  if (profile.providerAddonId === null) throw new PhisTaxError("invalid_state");
  const resolved = await resolvePhisServiceProvider(PHIS_SERVICE_KINDS.taxes, profile.providerKey, { siteId: profile.siteId });
  if (resolved.addonId !== profile.providerAddonId) throw new PhisTaxError("profile_unavailable");
  const addonId = profile.providerAddonId;
  return createPhisTaxProvider(resolved.factory, profile, siteKey, reference => resolvePhiSecret({ kind: "addon", addonId }, reference));
}

/** A configured rate source, reached the same way under its own service kind. */
async function rateSource(source: PhisTaxRateSourceRecord, siteKey: string) {
  const resolved = await resolvePhisServiceProvider(PHIS_SERVICE_KINDS.taxRates, source.providerKey, { siteId: source.siteId });
  if (resolved.addonId !== source.providerAddonId) throw new PhisTaxError("provider_unavailable");
  return createPhisTaxRateSource(resolved.factory, source, siteKey, reference => resolvePhiSecret({ kind: "addon", addonId: source.providerAddonId }, reference));
}

export function logPhisTaxProviderFailure(failure: PhisTaxProviderFailure) {
  logRuntimeEvent("error", "tax.provider.failed", {
    message: `The tax service failed on ${failure.call}.`,
    pluginKey: failure.meta.consumerAddonId,
    error: normalizeLogThrowable(failure.error),
    meta: { ...failure.meta, call: failure.call },
  });
}

/**
 * `taxes:v1` bound to one Site, consumer and actor. The object exposes exactly the contract's methods; no
 * engine, pool or recovery handle. An unverified hook reaches none of it.
 */
export function buildPhisTaxesCapability(input: { scope: PhisTaxScope; manifest: PhisAddonManifestV1; authority: PhisTaxAuthority; signal: AbortSignal }): PhisTaxesCapabilityV1 {
  const { scope, manifest, authority } = input;
  const roles = buildPhisAddonRolesCapability({ addonId: scope.consumerAddonId, siteId: scope.siteId,
    actorUserId: authority.kind === "request" ? authority.actorUserId : null, declared: manifest.roles ?? [] });
  const engine = new PhisTaxEngine({
    pool: getPool(), scope, signal: input.signal, providerFailed: logPhisTaxProviderFailure,
    resolveProvider: profile => resolvePhisTaxProvider(profile, scope.siteKey),
    unauthenticated: authority.kind === "hook",
    merchantAuthorized: async (_action, policy) => {
      if (authority.kind === "hook") return false;
      if (authority.kind === "job") return manifest.jobs.some(job => job.id === authority.id) && policy.jobs.includes(authority.id);
      if (authority.kind === "event") return !!manifest.eventHandlers?.some(handler => handler.event === authority.id) && policy.events.includes(authority.id);
      if (authority.operator) return true;
      if (authority.actorUserId === null) return false;
      if (await holdsPhisSiteAccess(scope.siteId, authority.actorUserId, PHIS_SITE_ACCESS.siteAdmin)) return true;
      for (const role of policy.roles) if (await roles.has(role)) return true;
      return false;
    },
  });
  return Object.freeze({
    listTaxProfiles: engine.listTaxProfiles.bind(engine),
    taxProfileFeatures: engine.taxProfileFeatures.bind(engine),
    refreshTaxProfileFeatures: engine.refreshTaxProfileFeatures.bind(engine),
    coverage: engine.coverage.bind(engine),
    calculate: engine.calculate.bind(engine),
    record: engine.record.bind(engine),
    reverse: engine.reverse.bind(engine),
    validateTaxId: engine.validateTaxId.bind(engine),
    getCalculation: engine.getCalculation.bind(engine),
    getTransaction: engine.getTransaction.bind(engine),
    listTransactions: engine.listTransactions.bind(engine),
  });
}

/**
 * One run of a Site's rate sources, the job's or a person's "Check now": the sources asked in their order,
 * and where the run proposed changes the Accounting notice to the Site's Admins and Accountants. A notice that
 * cannot be written is logged; the run and its proposals stand.
 */
export async function runPhisTaxRateSync(site: { siteId: number; siteKey: string; timeZone: string }, signal: AbortSignal): Promise<PhisTaxRateSyncResult> {
  const result = await syncPhisTaxRates({
    pool: getPool(), siteId: site.siteId, timeZone: site.timeZone, signal,
    resolveSource: source => rateSource(source, site.siteKey),
    failed: (source, error) => logRuntimeEvent("warn", "tax.rates.source_failed", {
      message: "A tax rate source did not answer; its rows stay as confirmed.", siteKey: site.siteKey, pluginKey: source.providerAddonId,
      error: normalizeLogThrowable(error), meta: { sourceKey: source.key },
    }),
  });
  if (result.proposed > 0) {
    logRuntimeEvent("info", "tax.rates.proposed", {
      message: "Tax rate sources proposed changes that wait for a person's confirmation.", siteKey: site.siteKey,
      meta: { proposed: result.proposed, checked: result.checked, silent: result.silent, blocked: result.blocked },
    });
    try { await noticePhisTaxRatesProposed(site.siteId, result); }
    catch (error) {
      logRuntimeEvent("error", "tax.rates.notice_failed", { message: "The notice of proposed tax rates could not be written.", siteKey: site.siteKey, error: normalizeLogThrowable(error) });
    }
  }
  return result;
}

/**
 * What a rate source offers as a preset, asked now and nothing written (Accounting's preview and its import):
 * the source probed for the presets it names, then the preset itself, checked as Core takes one.
 */
export async function readPhisTaxRatePreset(site: { siteId: number; siteKey: string }, sourceKey: string, presetKey: string) {
  const record = await readPhisTaxRateSource(getPool(), site.siteId, sourceKey);
  if (!record) throw new PhisTaxError("not_found", "No such rate source at this Site.");
  const source = await rateSource(record, site.siteKey);
  const probe = validatePhisTaxRateSourceProbe(await source.probe({ signal: AbortSignal.timeout(PHIS_TAX_CALL_TIMEOUT_MS) }));
  if (!probe.presets.some(preset => preset.key === presetKey) || !source.preset) throw new PhisTaxError("not_found", `${record.key} offers no preset ${presetKey}.`);
  return { sourceKey: record.key, preset: validatePhisTaxRatePreset(await source.preset({ key: presetKey, signal: AbortSignal.timeout(PHIS_TAX_CALL_TIMEOUT_MS) }), presetKey) };
}

/**
 * The Core job `taxes.rates.sync`: every Site whose rate sources are due by its schedule (weekly unless the
 * administrator set another), asked one after another. A Site that fails does not stop the others.
 */
export async function runDuePhisTaxRateSyncs(signal: AbortSignal) {
  for (const site of await listDuePhisTaxRateSyncSites(getPool())) {
    if (signal.aborted) return;
    try {
      await runPhisTaxRateSync(site, signal);
    } catch (error) {
      logRuntimeEvent("error", "tax.rates.sync_failed", { message: "The tax rate sources of a Site could not be asked.", siteKey: site.siteKey, error: normalizeLogThrowable(error) });
    }
  }
}

/**
 * The Core job `taxes.operations.recover`: every `record` or `reverse` a tax service left open, asked to
 * settle by its stable provider idempotency key or its reference. It never records twice; one that still
 * cannot be told stays open for the next run.
 */
export async function recoverUnresolvedPhisTaxOperations(signal: AbortSignal) {
  let settled = 0;
  for (const operation of await listUnresolvedPhisTaxOperations(getPool(), PHIS_TAX_RECOVERY_LIMIT)) {
    if (signal.aborted) break;
    const scope = { siteId: operation.siteId, siteKey: operation.siteKey, consumerAddonId: operation.consumerAddonId };
    const engine = new PhisTaxEngine({ pool: getPool(), scope, signal, providerFailed: logPhisTaxProviderFailure,
      resolveProvider: profile => resolvePhisTaxProvider(profile, scope.siteKey), merchantAuthorized: async () => false });
    try { await engine.recover(operation); settled += 1; }
    catch (error) {
      if (!(error instanceof PhisTaxError) || error.code === "provider_unavailable") continue;
      settled += 1;
    }
  }
  return settled;
}

/** The Core job `taxes.prune`: expired unrecorded calculations and tax id checks nothing refers to. */
export async function prunePhisTaxes(signal: AbortSignal) {
  for (let round = 0; round < 20 && !signal.aborted; round += 1) {
    const pruned = await prunePhisTaxLedger(getPool(), PHIS_TAX_ID_CHECK_KEEP_DAYS, 1000);
    if (pruned.calculations < 1000 && pruned.checks < 1000) return;
  }
}
