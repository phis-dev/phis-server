import { readPhisLevelRequirement } from "@phis/contracts/levels";
import { readFileSync } from "node:fs";
import path from "node:path";
import type { Pool } from "pg";
import type { PhisAddonManifestV1 } from "@phis/contracts/addon";
import { PHIS_SERVICE_INTERFACE_DIGESTS, PHIS_SERVICE_KINDS, PhisAddonInstallationFlag } from "@phis/contracts/addon";
import type { PhisPaymentMerchantActionPolicy } from "@phis/contracts/payments";
import {
  PHIS_TAX_RATES_PROVIDER_KEY, PhisTaxRateFlag, PhisTaxRateSourceFeatureFlag, type PhisTaxGrantedOperation, type PhisTaxProviderV1, type PhisTaxRateSourceV1,
} from "@phis/contracts/taxes";
import { listPhisServerInstances } from "../db/server-instances.mts";
import {
  deletePhisTaxGrant, deletePhisTaxRateSource, insertPhisTaxRateSource, listPhisTaxGrants, listPhisTaxProfiles, listPhisTaxRateChanges, listPhisTaxRateSources,
  listPhisTaxRates, listPhisTaxRegistrations, listPhisTaxSourcedRates, orderPhisTaxRateSources, readPhisTaxProfile, readPhisTaxRateSource, readPhisTaxRateSync,
  recordPhisTaxProfileFeatures, recordPhisTaxRateSourceProbe, setPhisTaxProfileState, setPhisTaxRateSyncEvery, writePhisTaxGrant, writePhisTaxProfile,
} from "../db/taxes.mts";
import { listPhisTaxJournal, sumPhisTaxReport } from "../db/tax-ledger.mts";
import { listPhisPaymentRecordTasks, retryPhisPaymentRecordTasks } from "../db/payment-records.mts";
import { PHIS_CORE_CAPABILITIES } from "../lib/addons/core-capabilities.ts";
import { digestPhisAddonManifest } from "../lib/addons/manifest.ts";
import { PHIS_PAYMENT_INSTANCE_STALE_SECONDS } from "../lib/constants/payments.ts";
import { PHIS_ADDON_FLAG_GLOBALLY_ENABLED, PHI_SITE_SERVER_ADDON_FLAG_REQUESTED_ENABLED } from "../lib/constants/server-addons.ts";
import { PHIS_TAX_CALL_TIMEOUT_MS, PHIS_TAX_GRANT_OPERATION_BITS } from "../lib/constants/taxes.ts";
import { createPhisTaxProvider, createPhisTaxRateSource } from "../lib/taxes/provider.ts";
import {
  addPhisTaxRegistrations, confirmPhisTaxRateChange, endPhisTaxRegistrationOf, importPhisTaxPreset, proposePhisTaxRateChange, recordPhisTaxRatesFeatures,
  rejectPhisTaxRateChange, type PhisTaxRateChangeRequest,
} from "../lib/taxes/rate-table.ts";
import { phisTaxSourceCovers, syncPhisTaxRates } from "../lib/taxes/rate-sync.ts";
import { buildPhisTaxReport, formatPhisTaxMinor, phisTaxReportCsv } from "../lib/taxes/report.ts";
import {
  PhisTaxError, phisTaxDateIn, requirePhisTaxDate, validatePhisTaxProfileDraft, validatePhisTaxProviderFeatures, validatePhisTaxRatePreset,
  validatePhisTaxRateSourceProbe, validatePhisTaxSourceCredentials,
} from "../lib/taxes/validation.ts";
import type { PhisTaxActor, PhisTaxProfile, PhisTaxRateSourceRecord } from "../lib/taxes/types.ts";
import { readAddonDesiredState, loadInstalledAddonRuntime } from "./addons.mts";

type Flags = Map<string, string | boolean>;
type SecretReader = (reference: string) => Promise<string | null>;
const OPERATOR: PhisTaxActor = { kind: "operator" };

export const PHIS_TAX_USAGE = `Use:
  phis tax profile list     --site <site key>
  phis tax profile add      --site <site key> --file <profile.json>
  phis tax profile set      --site <site key> --file <profile.json>
  phis tax profile probe    --site <site key> --key <profile>
  phis tax profile enable   --site <site key> --key <profile>
  phis tax profile disable  --site <site key> --key <profile>
  phis tax profile retire   --site <site key> --key <profile>
  phis tax profile grant    --site <site key> --key <profile> --addon <@scope/name> --operations <calculate,record,reverse,read>
                            [--refresh-requires <level|duty:<bit>,...>] [--refresh-jobs <j,...>] [--refresh-events <e,...>]
  phis tax profile revoke   --site <site key> --key <profile> --addon <@scope/name>
  phis tax registrations list --site <site key> --profile <profile>
  phis tax registrations add  --site <site key> --profile <profile> --jurisdictions <DE,FR,...> --kind <domestic|oss-union|oss-non-union|ioss|state|other>
                              --from <YYYY-MM-DD> [--to <YYYY-MM-DD>] [--tax-id <as printed>]
  phis tax registrations end  --site <site key> --profile <profile> --id <registration id> --to <YYYY-MM-DD>
  phis tax rates list     --site <site key> --profile <profile> [--on <YYYY-MM-DD> | --all]
  phis tax rates propose  --site <site key> --profile <profile> --kind open --country <CC|*> [--region <CC-R>] --category <category|*>
                          --taxability <taxable|zero-rated|exempt|outside-scope> --rate <8.1> --jurisdiction <CC> --label <text> --from <date> [--to <date>]
                          [--flags reverse-charge,sourced]
  phis tax rates propose  --site <site key> --profile <profile> --kind replace --row <row id> --from <date>
                          [--rate <r>] [--taxability <t>] [--label <text>] [--jurisdiction <CC>] [--flags <...|none>]
  phis tax rates propose  --site <site key> --profile <profile> --kind close --row <row id> --to <date>
  phis tax rates changes  --site <site key> [--profile <profile>] [--state <proposed|confirmed|rejected|superseded>] [--limit <n>]
  phis tax rates confirm  --site <site key> --change <change id> [--from <date>]
  phis tax rates reject   --site <site key> --change <change id> --reason <text>
  phis tax rates import   --site <site key> --profile <profile> --source <source key> --preset <preset key> [--from <date>] [--sourced] [--yes]
  phis tax sources list     --site <site key>
  phis tax sources add      --site <site key> --key <source key> --provider <provider key> [--credentials <slot=reference,...>] [--position <n>] [--accept-billed]
  phis tax sources remove   --site <site key> --key <source key>
  phis tax sources order    --site <site key> --keys <first,second,...>
  phis tax sources probe    --site <site key> --key <source key>
  phis tax sources sync     --site <site key>
  phis tax sources schedule --site <site key> --every-days <1-366>
  phis tax journal --site <site key> [--profile <profile>] [--addon <@scope/name>] [--from <date>] [--to <date>] [--limit <n>] [--test]
  phis tax report  --site <site key> --from <date> --to <date> [--profile <profile>] [--csv]
  phis tax recordings       --site <site key> [--state <pending|done|failed>] [--limit <n>]
  phis tax recordings retry --site <site key> --payment <payment id> [--refund <refund id> | --capture]`;

function flag(flags: Flags, key: string) {
  const value = flags.get(key);
  if (typeof value !== "string" || !value.trim()) throw new Error(`Missing --${key}.\n${PHIS_TAX_USAGE}`);
  return value.trim();
}
function optional(flags: Flags, key: string) {
  const value = flags.get(key);
  return typeof value === "string" ? value.trim() : undefined;
}
const list = (value: string | undefined) => (value === undefined ? [] : [...new Set(value.split(",").map(entry => entry.trim()).filter(Boolean))]);

async function site(pool: Pool, key: string) {
  const row = (await pool.query<{ id: number; key: string; time_zone: string }>("SELECT id, key, time_zone FROM phis.sites WHERE key = $1", [key])).rows[0];
  if (!row) throw new Error(`Site ${key} does not exist.`);
  return row;
}

/**
 * An installed Add-on's factory for one service kind and provider key, checked the way the payment profile
 * commands check theirs: installed and enabled, built against this release's interface, registered, enabled
 * for the Site, migrated, and the artifact's manifest the one recorded.
 */
async function resolveFactory(root: string, pool: Pool, serviceKind: string, addonId: string, providerKey: string, siteId: number) {
  const installed = readAddonDesiredState(root).addons.find(addon => addon.addonId === addonId);
  const descriptor = installed?.manifest.serviceProviders.find(entry => entry.serviceKind === serviceKind && entry.providerKey === providerKey);
  if (!installed || (installed.flags & PhisAddonInstallationFlag.Enabled) === 0 || !descriptor
    || descriptor.interfaceDigest !== PHIS_SERVICE_INTERFACE_DIGESTS[serviceKind as keyof typeof PHIS_SERVICE_INTERFACE_DIGESTS]) {
    throw new PhisTaxError("provider_unavailable", `${providerKey} is not an installed, enabled ${serviceKind} of ${addonId} built for this release.`);
  }
  const state = (await pool.query<{ flags: number; site_flags: number; configuration_status: string; manifest_digest: string; migration_version: number }>(
    `SELECT a.flags, a.manifest_digest, a.migration_version, s.flags AS site_flags, s.configuration_status
     FROM phis.server_addons a JOIN phis.site_server_addons s ON s.addon_id = a.addon_id
     WHERE a.addon_id = $1 AND s.site_id = $2`, [installed.addonId, siteId])).rows[0];
  if (!state || !(state.flags & PHIS_ADDON_FLAG_GLOBALLY_ENABLED) || !(state.site_flags & PHI_SITE_SERVER_ADDON_FLAG_REQUESTED_ENABLED)
    || state.configuration_status !== "ready" || state.manifest_digest !== installed.manifestDigest
    || state.migration_version < installed.manifest.migrationVersion) throw new PhisTaxError("provider_unavailable", `${addonId} is not ready for this Site.`);
  const { runtime } = await loadInstalledAddonRuntime(root, installed.addonId);
  if (digestPhisAddonManifest(runtime.manifest as PhisAddonManifestV1) !== installed.manifestDigest) throw new PhisTaxError("provider_unavailable");
  const factory = runtime.serviceFactories?.[descriptor.factoryExport];
  if (!factory) throw new PhisTaxError("provider_unavailable", `${addonId} exports no factory ${descriptor.factoryExport}.`);
  return factory;
}

/** Which installed Add-on declares a provider key of a service kind. */
function declaringAddon(root: string, serviceKind: string, providerKey: string) {
  const found = readAddonDesiredState(root).addons.find(addon => addon.manifest.serviceProviders.some(entry => entry.serviceKind === serviceKind && entry.providerKey === providerKey));
  if (!found) throw new PhisTaxError("provider_unavailable", `No installed Add-on declares ${providerKey} as a ${serviceKind}.`);
  return found;
}

async function taxProvider(root: string, pool: Pool, profile: PhisTaxProfile, siteKey: string, readSecret: SecretReader): Promise<PhisTaxProviderV1> {
  const factory = await resolveFactory(root, pool, PHIS_SERVICE_KINDS.taxes, profile.providerAddonId!, profile.providerKey, profile.siteId);
  return createPhisTaxProvider(factory, profile, siteKey, readSecret);
}

async function rateSource(root: string, pool: Pool, source: PhisTaxRateSourceRecord, siteKey: string, readSecret: SecretReader): Promise<PhisTaxRateSourceV1> {
  const factory = await resolveFactory(root, pool, PHIS_SERVICE_KINDS.taxRates, source.providerAddonId, source.providerKey, source.siteId);
  return createPhisTaxRateSource(factory, source, siteKey, readSecret);
}

const signal = () => AbortSignal.timeout(PHIS_TAX_CALL_TIMEOUT_MS);

/** What a profile's engine declares now, recorded: a tax service asked by its probe, a rates profile read from its table. */
async function probeProfile(root: string, pool: Pool, profile: PhisTaxProfile, siteKey: string, readSecret: SecretReader) {
  if (profile.providerAddonId === null) return recordPhisTaxRatesFeatures(pool, profile);
  const probe = await (await taxProvider(root, pool, profile, siteKey, readSecret)).probe({ signal: signal() });
  if (!probe || probe.mode !== profile.mode || typeof probe.accountIdentity !== "string" || !probe.accountIdentity) {
    throw new PhisTaxError("profile_unavailable", "The tax service answered for another mode or no account.");
  }
  return recordPhisTaxProfileFeatures(pool, profile, probe.accountIdentity, validatePhisTaxProviderFeatures(probe.features));
}

const PROFILE_REFRESH_FLAGS = [["requires", "refresh-requires"], ["jobs", "refresh-jobs"], ["events", "refresh-events"]] as const;

async function runProfile(root: string, pool: Pool, command: string | undefined, flags: Flags, readSecret: SecretReader) {
  const selected = await site(pool, flag(flags, "site").toLowerCase());
  if (command === "list") {
    const profiles = await listPhisTaxProfiles(pool, selected.id);
    const withGrants = [];
    for (const profile of profiles) withGrants.push({ ...profile, grants: await listPhisTaxGrants(pool, selected.id, profile.key) });
    return { data: { site: selected.key, profiles: withGrants },
      lines: profiles.length ? profiles.map(p => `${p.key}  ${p.providerKey}  ${p.mode}  ${p.retired ? "retired" : p.enabled ? "enabled" : "disabled"}  home ${p.homeCountry}`)
        : [`No tax profile at ${selected.key}.`] };
  }
  if (command === "add" || command === "set") {
    const raw: unknown = JSON.parse(readFileSync(path.resolve(root, flag(flags, "file")), "utf8"));
    const providerKey = raw && typeof raw === "object" && "providerKey" in raw ? (raw as { providerKey: unknown }).providerKey : null;
    const providerAddonId = providerKey === PHIS_TAX_RATES_PROVIDER_KEY ? null : declaringAddon(root, PHIS_SERVICE_KINDS.taxes, String(providerKey)).addonId;
    const draft = validatePhisTaxProfileDraft(raw, selected.key, providerAddonId);
    let profile = await writePhisTaxProfile(pool, selected.id, providerAddonId, draft, command === "set");
    // A rates profile's features are its table's: recorded at once, so it can be enabled without a service to ask.
    if (providerAddonId === null) { await recordPhisTaxRatesFeatures(pool, profile); profile = (await readPhisTaxProfile(pool, selected.id, draft.key))!; }
    return { data: { site: selected.key, profile }, lines: [`Tax profile ${profile.key} ${command === "add" ? "added" : "changed"} at ${selected.key}; it is disabled until enabled.`] };
  }
  const key = flag(flags, "key");
  const profile = await readPhisTaxProfile(pool, selected.id, key);
  if (!profile) throw new PhisTaxError("not_found", `No tax profile ${key} at ${selected.key}.`);
  if (command === "probe") {
    const recording = await probeProfile(root, pool, profile, selected.key, readSecret);
    return { data: { site: selected.key, profileKey: key, recording }, lines: [`Recorded what ${profile.providerKey} declares for ${key}.`, JSON.stringify(recording.features, null, 2)] };
  }
  if (command === "enable") {
    await probeProfile(root, pool, profile, selected.key, readSecret);
    const instances = (await listPhisServerInstances(pool, PHIS_PAYMENT_INSTANCE_STALE_SECONDS)).filter(instance => instance.ready);
    const required = PHIS_CORE_CAPABILITIES.filter(capability => capability.id === "@phis/server/taxes:v1");
    const version = profile.providerAddonId ? readAddonDesiredState(root).addons.find(addon => addon.addonId === profile.providerAddonId)?.packageVersion : null;
    if (instances.length === 0 || instances.some(instance => required.some(capability => instance.capabilityDigests[capability.id] !== capability.interfaceDigest)
      || (profile.providerAddonId !== null && instance.addonPackages[profile.providerAddonId] !== version))) {
      throw new PhisTaxError("profile_unavailable", "Core or the tax service is not ready on every serving instance.");
    }
    await setPhisTaxProfileState(pool, (await readPhisTaxProfile(pool, selected.id, key))!, "enabled");
    return { data: { site: selected.key, profile: await readPhisTaxProfile(pool, selected.id, key) }, lines: [`Tax profile ${key} enabled at ${selected.key}.`] };
  }
  if (command === "disable" || command === "retire") {
    await setPhisTaxProfileState(pool, profile, command === "disable" ? "disabled" : "retired");
    return { data: { site: selected.key, profile: await readPhisTaxProfile(pool, selected.id, key) },
      lines: [command === "disable" ? `Tax profile ${key} disabled: it calculates and records nothing new.` : `Tax profile ${key} retired for good; it still reverses its transactions.`] };
  }
  const addonId = flag(flags, "addon");
  if (command === "revoke") {
    const removed = await deletePhisTaxGrant(pool, selected.id, key, addonId);
    return { data: { site: selected.key, profileKey: key, addonId, removed }, lines: [removed ? `${addonId} holds no grant on ${key} any more.` : `No change: ${addonId} held no grant on ${key}.`] };
  }
  if (command !== "grant") throw new Error(PHIS_TAX_USAGE);
  const consumer = readAddonDesiredState(root).addons.find(addon => addon.addonId === addonId);
  if (!consumer || !consumer.manifest.requiredCoreCapabilities.includes("@phis/server/taxes:v1")) {
    throw new PhisTaxError("invalid_input", `${addonId} is not an installed Add-on that requires @phis/server/taxes:v1.`);
  }
  const operations = list(flag(flags, "operations"));
  if (operations.length === 0 || operations.some(operation => !Object.hasOwn(PHIS_TAX_GRANT_OPERATION_BITS, operation))) {
    throw new PhisTaxError("invalid_input", "--operations names calculate, record, reverse and read.");
  }
  const named = PROFILE_REFRESH_FLAGS.some(([, name]) => optional(flags, name) !== undefined);
  let profileRefresh: PhisPaymentMerchantActionPolicy | undefined;
  if (named) {
    const choices = { jobs: consumer.manifest.jobs.map(job => job.id),
      events: (consumer.manifest.eventHandlers?.map(handler => handler.event) ?? []) as string[] };
    const policy = { jobs: [] as string[], events: [] as string[] };
    for (const [kind, name] of PROFILE_REFRESH_FLAGS) {
      if (kind === "requires") continue;
      policy[kind] = list(optional(flags, name));
      const unknown = policy[kind].filter(entry => !choices[kind].includes(entry));
      if (unknown.length) throw new PhisTaxError("invalid_input", `--${name} names what ${addonId} does not declare: ${unknown.join(", ")}.`);
    }
    // `--refresh-requires manager,editor,duty:0`: conditions on the consumer's own ladder, any one admits.
    const conditions = list(optional(flags, "refresh-requires")).map(entry => entry.startsWith("duty:")
      ? { ladder: addonId, duty: Number(entry.slice(5)) }
      : { ladder: addonId, minLevel: entry });
    const ladders = new Map([[addonId, new Set((consumer.manifest.duties ?? []).map(duty => duty.bit as number))]]);
    const read = conditions.length === 0 ? { requirement: [], issues: [] } : readPhisLevelRequirement(conditions, ladders, "--refresh-requires");
    if (!read.requirement) throw new PhisTaxError("invalid_input", read.issues.join("; "));
    profileRefresh = { requires: read.requirement, ...policy };
  }
  await writePhisTaxGrant(pool, selected.id, key, { consumerAddonId: addonId, operations: operations as PhisTaxGrantedOperation[], merchantActions: profileRefresh ? { profileRefresh } : {} });
  return { data: { site: selected.key, profileKey: key, grants: await listPhisTaxGrants(pool, selected.id, key) },
    lines: [`${addonId} may ${operations.join(", ")} on ${key}${profileRefresh ? ", and refresh its features as granted" : ""}.`] };
}

async function runRegistrations(pool: Pool, command: string | undefined, flags: Flags) {
  const selected = await site(pool, flag(flags, "site").toLowerCase());
  const profileKey = flag(flags, "profile");
  if (command === "list") {
    const registrations = await listPhisTaxRegistrations(pool, selected.id, profileKey);
    return { data: { site: selected.key, profileKey, registrations },
      lines: registrations.length ? registrations.map(r => `${r.id}  ${r.jurisdiction}  ${r.kind}  ${r.taxId ?? "-"}  ${r.activeFrom} .. ${r.expiresAt ?? "open"}`) : [`${profileKey} has no registration.`] };
  }
  if (command === "add") {
    const ids = await addPhisTaxRegistrations(pool, selected.id, profileKey, { jurisdictions: list(flag(flags, "jurisdictions")), kind: flag(flags, "kind"),
      taxId: optional(flags, "tax-id") ?? null, activeFrom: flag(flags, "from"), expiresAt: optional(flags, "to") ?? null });
    return { data: { site: selected.key, profileKey, ids }, lines: [`${ids.length} registration(s) added to ${profileKey}.`] };
  }
  if (command === "end") {
    const id = flag(flags, "id");
    await endPhisTaxRegistrationOf(pool, selected.id, profileKey, id, flag(flags, "to"));
    return { data: { site: selected.key, profileKey, id }, lines: [`Registration ${id} ends on ${flag(flags, "to")}.`] };
  }
  throw new Error(PHIS_TAX_USAGE);
}

function readRowFlags(value: string): number {
  if (value === "none") return 0;
  let flags = 0;
  for (const name of list(value)) {
    if (name === "reverse-charge") flags |= PhisTaxRateFlag.ReverseChargeEligible;
    else if (name === "sourced") flags |= PhisTaxRateFlag.Sourced;
    else throw new PhisTaxError("invalid_input", "--flags names reverse-charge and sourced, or none.");
  }
  return flags;
}

const rowFlags = (flags: number) => [flags & PhisTaxRateFlag.ReverseChargeEligible ? "reverse-charge" : "", flags & PhisTaxRateFlag.Sourced ? "sourced" : ""].filter(Boolean).join(",") || "-";

async function runRates(root: string, pool: Pool, command: string | undefined, flags: Flags, readSecret: SecretReader) {
  const selected = await site(pool, flag(flags, "site").toLowerCase());
  if (command === "list") {
    const profileKey = flag(flags, "profile");
    const on = flags.get("all") === true ? null : optional(flags, "on") ?? phisTaxDateIn(new Date(), selected.time_zone);
    if (on !== null) requirePhisTaxDate(on, "--on");
    const rows = await listPhisTaxRates(pool, selected.id, profileKey, on);
    return { data: { site: selected.key, profileKey, on, rows },
      lines: rows.length ? rows.map(r => `${r.id}  ${r.country}${r.region ? `/${r.region}` : ""}  ${r.category}  ${r.taxability} ${r.rate}%  ${r.jurisdiction}  "${r.label}"  `
        + `${r.validFrom} .. ${r.validTo ?? "open"}  ${rowFlags(r.flags)}${r.silentSince ? `  source silent since ${r.silentSince}` : r.checkedAt ? `  checked ${r.checkedAt}` : ""}`)
        : [`${profileKey} has no row${on ? ` on ${on}` : ""}.`] };
  }
  if (command === "propose") {
    const profileKey = flag(flags, "profile");
    const kind = flag(flags, "kind");
    let request: PhisTaxRateChangeRequest;
    if (kind === "open") {
      request = { kind, validFrom: flag(flags, "from"), validTo: optional(flags, "to") ?? null, row: {
        country: flag(flags, "country"), region: optional(flags, "region") ?? null, category: flag(flags, "category"), taxability: flag(flags, "taxability"),
        rate: flag(flags, "rate"), jurisdiction: flag(flags, "jurisdiction"), label: flag(flags, "label"), flags: readRowFlags(optional(flags, "flags") ?? "none") } };
    } else if (kind === "replace") {
      const changes: Record<string, unknown> = {};
      for (const name of ["rate", "taxability", "label", "jurisdiction"] as const) { const value = optional(flags, name); if (value !== undefined) changes[name] = value; }
      const named = optional(flags, "flags");
      if (named !== undefined) changes.flags = readRowFlags(named);
      if (Object.keys(changes).length === 0) throw new PhisTaxError("invalid_input", "Name what changes: --rate, --taxability, --label, --jurisdiction or --flags.");
      request = { kind, rateId: flag(flags, "row"), validFrom: flag(flags, "from"), changes };
    } else if (kind === "close") {
      request = { kind, rateId: flag(flags, "row"), validTo: flag(flags, "to") };
    } else throw new PhisTaxError("invalid_input", "--kind is open, replace or close.");
    const change = await proposePhisTaxRateChange(pool, selected.id, profileKey, request, OPERATOR);
    return { data: { site: selected.key, change }, lines: [`Proposed change ${change.id} (${change.kind}, from ${change.effectiveOn}); confirm it with phis tax rates confirm.`] };
  }
  if (command === "changes") {
    const state = optional(flags, "state") ?? null;
    if (state !== null && !["proposed", "confirmed", "rejected", "superseded"].includes(state)) throw new PhisTaxError("invalid_input", "--state is proposed, confirmed, rejected or superseded.");
    const limit = Number(optional(flags, "limit") ?? "100");
    if (!Number.isInteger(limit) || limit < 1 || limit > 1000) throw new PhisTaxError("invalid_input", "--limit is 1 to 1000.");
    const changes = await listPhisTaxRateChanges(pool, selected.id, { profileKey: optional(flags, "profile") ?? null, state: state as never, limit });
    return { data: { site: selected.key, changes },
      lines: changes.length ? changes.map(c => `${c.id}  ${c.profileKey}  ${c.kind} ${c.rateId ?? ""}  ${c.state}  from ${c.effectiveOn}  `
        + `${c.proposal ? `${c.proposal.taxability} ${c.proposal.rate}% ${c.proposal.jurisdiction}` : "close"}  by ${c.sourceKey ? `source ${c.sourceKey}` : c.proposedBy}`
        + `${c.decidedAt ? `  decided ${c.decidedAt}${c.decidedBy ? ` by ${c.decidedBy}` : ""}${c.reason ? ` (${c.reason})` : ""}` : ""}`) : ["No change."] };
  }
  if (command === "confirm") {
    const result = await confirmPhisTaxRateChange(pool, selected.id, flag(flags, "change"), OPERATOR, optional(flags, "from") ?? null);
    return { data: { site: selected.key, ...result }, lines: [`Change ${result.change.id} confirmed from ${result.change.effectiveOn}.`,
      ...(result.recordedSince > 0 ? [`${result.recordedSince} sale(s) were recorded at the old row since then; correcting them is the accountant's decision.`] : [])] };
  }
  if (command === "reject") {
    const change = await rejectPhisTaxRateChange(pool, selected.id, flag(flags, "change"), OPERATOR, flag(flags, "reason"));
    return { data: { site: selected.key, change }, lines: [`Change ${change.id} rejected.`] };
  }
  if (command === "import") {
    const profileKey = flag(flags, "profile");
    const record = await readPhisTaxRateSource(pool, selected.id, flag(flags, "source"));
    if (!record) throw new PhisTaxError("not_found", "No such rate source at this Site.");
    const source = await rateSource(root, pool, record, selected.key, readSecret);
    const probe = validatePhisTaxRateSourceProbe(await source.probe({ signal: signal() }));
    const presetKey = flag(flags, "preset");
    if (!probe.presets.some(preset => preset.key === presetKey) || !source.preset) throw new PhisTaxError("not_found", `${record.key} offers no preset ${presetKey}.`);
    const preset = validatePhisTaxRatePreset(await source.preset({ key: presetKey, signal: signal() }), presetKey);
    const from = optional(flags, "from") ?? null;
    if (from !== null) requirePhisTaxDate(from, "--from");
    const shown = preset.rows.map(r => `${r.country}${r.region ? `/${r.region}` : ""}  ${r.category}  ${r.taxability} ${r.rate}%  ${r.jurisdiction}  "${r.label}"  from ${from ?? r.validFrom}  ${rowFlags(r.flags)}`);
    if (flags.get("yes") !== true) {
      return { data: { site: selected.key, preset, written: false },
        lines: [`Preset ${preset.key} of ${record.key} ("${preset.label}", as of ${preset.asOf}), ${preset.rows.length} row(s):`, ...shown, "Nothing written. Add --yes to import these rows."] };
    }
    const imported = await importPhisTaxPreset(pool, selected.id, profileKey, preset, { sourceKey: record.key, from, sourced: flags.get("sourced") === true, actor: OPERATOR });
    return { data: { site: selected.key, ...imported, written: true }, lines: [...shown, `Imported ${imported.rows.length} row(s) of preset ${preset.key} (as of ${preset.asOf}) into ${profileKey}.`] };
  }
  throw new Error(PHIS_TAX_USAGE);
}

function readCredentials(value: string | undefined): Record<string, string> {
  const result: Record<string, string> = {};
  for (const entry of list(value)) {
    const at = entry.indexOf("=");
    if (at < 1) throw new PhisTaxError("invalid_input", "--credentials is slot=reference, comma-separated.");
    result[entry.slice(0, at)] = entry.slice(at + 1);
  }
  return result;
}

async function runSources(root: string, pool: Pool, command: string | undefined, flags: Flags, readSecret: SecretReader) {
  const selected = await site(pool, flag(flags, "site").toLowerCase());
  if (command === "list") {
    const sources = await listPhisTaxRateSources(pool, selected.id);
    const schedule = await readPhisTaxRateSync(pool, selected.id);
    return { data: { site: selected.key, sources, schedule },
      lines: [...(sources.length ? sources.map(s => `${s.position}. ${s.key}  ${s.providerKey}  covers ${s.probe ? s.probe.coverage.map(c => c.country).join(",") || "nothing" : "(not probed)"}`
        + `${s.probe && (s.probe.flags & PhisTaxRateSourceFeatureFlag.LooksAhead) ? "  looks ahead" : ""}${s.probe && (s.probe.flags & PhisTaxRateSourceFeatureFlag.Billed) ? "  billed" : ""}`)
        : [`No rate source at ${selected.key}.`]), `Asked every ${schedule.everyDays} day(s); last run ${schedule.lastRunAt ?? "never"}.`] };
  }
  if (command === "schedule") {
    const days = Number(flag(flags, "every-days"));
    if (!Number.isInteger(days) || days < 1 || days > 366) throw new PhisTaxError("invalid_input", "--every-days is 1 to 366.");
    await setPhisTaxRateSyncEvery(pool, selected.id, days);
    return { data: { site: selected.key, everyDays: days }, lines: [`The rate sources of ${selected.key} are asked every ${days} day(s).`] };
  }
  if (command === "order") {
    const sources = await orderPhisTaxRateSources(pool, selected.id, list(flag(flags, "keys")));
    return { data: { site: selected.key, sources }, lines: sources.map(s => `${s.position}. ${s.key}`) };
  }
  if (command === "sync") {
    const result = await syncPhisTaxRates({ pool, siteId: selected.id, timeZone: selected.time_zone, signal: AbortSignal.timeout(10 * 60_000),
      resolveSource: record => rateSource(root, pool, record, selected.key, readSecret) });
    return { data: { site: selected.key, result }, lines: [
      ...result.sources.map(s => `${s.key}: ${s.outcome}${s.message ? ` (${s.message})` : ""}`),
      `${result.checked} row(s) confirmed as they stand, ${result.proposed} change(s) proposed, ${result.pending} already pending, ${result.silent} silent, ${result.blocked} not answered, ${result.unasked} of category * not asked.`,
    ] };
  }
  const key = flag(flags, "key");
  if (command === "remove") {
    const removed = await deletePhisTaxRateSource(pool, selected.id, key);
    return { data: { site: selected.key, key, removed }, lines: [removed ? `Rate source ${key} removed; the later ones moved up.` : `No rate source ${key}.`] };
  }
  if (command === "probe") {
    const record = await readPhisTaxRateSource(pool, selected.id, key);
    if (!record) throw new PhisTaxError("not_found", `No rate source ${key}.`);
    const probe = validatePhisTaxRateSourceProbe(await (await rateSource(root, pool, record, selected.key, readSecret)).probe({ signal: signal() }));
    await recordPhisTaxRateSourceProbe(pool, selected.id, key, probe);
    return { data: { site: selected.key, key, probe }, lines: [JSON.stringify(probe, null, 2)] };
  }
  if (command !== "add") throw new Error(PHIS_TAX_USAGE);
  const providerKey = flag(flags, "provider");
  const addon = declaringAddon(root, PHIS_SERVICE_KINDS.taxRates, providerKey);
  if (!/^[a-z0-9][a-z0-9._-]{0,63}$/.test(key)) throw new PhisTaxError("invalid_input", "A source key is lowercase letters, digits, '.', '_' and '-', at most 64.");
  const positionText = optional(flags, "position");
  const position = positionText === undefined ? null : Number(positionText);
  if (position !== null && (!Number.isInteger(position) || position < 1)) throw new PhisTaxError("invalid_input", "--position is 1 or more.");
  const draft = { siteId: selected.id, key, providerAddonId: addon.addonId, providerKey,
    credentialReferences: validatePhisTaxSourceCredentials(readCredentials(optional(flags, "credentials")), selected.key, addon.addonId), probe: null };
  const probe = validatePhisTaxRateSourceProbe(await (await rateSource(root, pool, { ...draft, position: 0, probedAt: null }, selected.key, readSecret)).probe({ signal: signal() }));
  // What one run would ask this source, by the Sourced rows it covers today: shown before a billed source is added.
  const today = phisTaxDateIn(new Date(), selected.time_zone);
  const pairs = new Set((await listPhisTaxSourcedRates(pool, selected.id, today, PhisTaxRateFlag.Sourced))
    .filter(row => row.category !== "*" && phisTaxSourceCovers(probe, { jurisdiction: row.jurisdiction, category: row.category as never }))
    .map(row => `${row.jurisdiction}|${row.category}`));
  if ((probe.flags & PhisTaxRateSourceFeatureFlag.Billed) !== 0 && flags.get("accept-billed") !== true) {
    return { data: { site: selected.key, key, probe, asks: pairs.size, written: false }, lines: [
      `${providerKey} bills each question. A run now asks it about ${pairs.size} jurisdiction-and-category pair(s)${(probe.flags & PhisTaxRateSourceFeatureFlag.LooksAhead) ? ", twice where it looks ahead" : ""}.`,
      "Nothing written. Add --accept-billed to add it."] };
  }
  const source = await insertPhisTaxRateSource(pool, { ...draft, probe, position });
  return { data: { site: selected.key, source, asks: pairs.size, written: true }, lines: [`Rate source ${key} added at position ${source.position}; a run now asks it about ${pairs.size} pair(s).`] };
}

async function runJournal(pool: Pool, flags: Flags) {
  const selected = await site(pool, flag(flags, "site").toLowerCase());
  const limit = Number(optional(flags, "limit") ?? "100");
  if (!Number.isInteger(limit) || limit < 1 || limit > 5000) throw new PhisTaxError("invalid_input", "--limit is 1 to 5000.");
  const from = optional(flags, "from") ?? null;
  const to = optional(flags, "to") ?? null;
  if (from !== null) requirePhisTaxDate(from, "--from");
  if (to !== null) requirePhisTaxDate(to, "--to");
  const transactions = await listPhisTaxJournal(pool, selected.id, selected.time_zone, { profileKey: optional(flags, "profile") ?? null,
    consumerAddonId: optional(flags, "addon") ?? null, from, to, limit, mode: flags.get("test") === true ? "test" : "live" });
  return { data: { site: selected.key, transactions },
    lines: transactions.length ? transactions.map(t => `${t.postedAt}  ${t.kind}  ${t.profileKey}  ${t.reference}  ${t.id}  base ${formatPhisTaxMinor(t.base.minor, t.currency)} `
      + `tax ${formatPhisTaxMinor(t.tax.minor, t.currency)} ${t.currency}${t.reversesId ? `  reverses ${t.reversesId}` : ""}`) : ["No transaction."] };
}

async function runReport(pool: Pool, flags: Flags) {
  const selected = await site(pool, flag(flags, "site").toLowerCase());
  const from = requirePhisTaxDate(flag(flags, "from"), "--from");
  const to = requirePhisTaxDate(flag(flags, "to"), "--to");
  if (to < from) throw new PhisTaxError("invalid_input", "--to is on or after --from.");
  const rows = buildPhisTaxReport(await sumPhisTaxReport(pool, selected.id, selected.time_zone, { from, to, profileKey: optional(flags, "profile") ?? null }));
  if (flags.get("csv") === true) return { data: { site: selected.key, from, to, rows }, lines: [phisTaxReportCsv(rows)] };
  return { data: { site: selected.key, from, to, rows },
    lines: rows.length ? rows.map(r => `${r.profileKey}  ${r.jurisdiction ?? "-"}  ${r.taxability}${r.rate ? ` ${r.rate}%` : ""}  ${r.currency}  `
      + `net base ${formatPhisTaxMinor(r.net.baseMinor, r.currency)} tax ${formatPhisTaxMinor(r.net.taxMinor, r.currency)}  `
      + `(sales ${formatPhisTaxMinor(r.sales.baseMinor, r.currency)}/${formatPhisTaxMinor(r.sales.taxMinor, r.currency)}, `
      + `reversals ${formatPhisTaxMinor(r.reversals.baseMinor, r.currency)}/${formatPhisTaxMinor(r.reversals.taxMinor, r.currency)})`)
      : [`Nothing recorded at ${selected.key} from ${from} to ${to}.`] };
}

/**
 * The tax Core records for payments under `stated` (`tax` record tasks): what failed -- design/TAXES.md section 14,
 * "Failed recordings" -- or is pending, and Retry, which starts a given-up task again from its first attempt.
 */
async function runRecordings(pool: Pool, command: string | undefined, flags: Flags) {
  const selected = await site(pool, flag(flags, "site").toLowerCase());
  if (command === "retry") {
    const paymentId = flag(flags, "payment");
    if (flags.has("refund") && flags.get("capture") === true) throw new PhisTaxError("invalid_input", "Name --refund or --capture, not both.");
    const refundId = flags.get("capture") === true ? null : optional(flags, "refund");
    const retried = await retryPhisPaymentRecordTasks(pool, selected.id, paymentId, "tax", refundId);
    return { data: { site: selected.key, paymentId, retried },
      lines: [retried ? `${retried} tax recording(s) of ${paymentId} pending again; payments.records.collect records them at its next run.` : `No failed tax recording of ${paymentId}.`] };
  }
  if (command !== undefined) throw new Error(PHIS_TAX_USAGE);
  const state = optional(flags, "state") ?? "failed";
  if (state !== "pending" && state !== "done" && state !== "failed") throw new PhisTaxError("invalid_input", "--state is pending, done or failed.");
  const limit = Number(optional(flags, "limit") ?? "100");
  if (!Number.isInteger(limit) || limit < 1 || limit > 1000) throw new PhisTaxError("invalid_input", "--limit is 1 to 1000.");
  const tasks = await listPhisPaymentRecordTasks(pool, selected.id, "tax", state, limit);
  return { data: { site: selected.key, state, tasks },
    lines: tasks.length ? tasks.map(t => `${t.factAt}  ${t.state}  ${t.consumerAddonId}  ${t.reference}  payment ${t.paymentId}${t.refundId ? `  refund ${t.refundId}` : "  capture"}`
      + `${t.lastError ? `  ${t.lastError}` : ""}`) : [`No ${state} tax recording at ${selected.key}.`] };
}

/** What `phis tax ...` does, as data plus the lines to print. Refusals of `taxes:v1` read as errors with their code. */
export async function runPhisTaxCommand(root: string, pool: Pool, words: readonly string[], flags: Flags, readSecret: SecretReader) {
  const [group, command] = words;
  try {
    if (group === "profile") return await runProfile(root, pool, command, flags, readSecret);
    if (group === "registrations") return await runRegistrations(pool, command, flags);
    if (group === "rates") return await runRates(root, pool, command, flags, readSecret);
    if (group === "sources") return await runSources(root, pool, command, flags, readSecret);
    if (group === "journal") return await runJournal(pool, flags);
    if (group === "report") return await runReport(pool, flags);
    if (group === "recordings") return await runRecordings(pool, command, flags);
  } catch (error) {
    if (error instanceof PhisTaxError) throw new Error(`${error.code}: ${error.message}`);
    throw error;
  }
  throw new Error(PHIS_TAX_USAGE);
}
