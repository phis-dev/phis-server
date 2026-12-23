#!/usr/bin/env node

import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { Pool } from "pg";
import packageJson from "../../package.json" with { type: "json" };

import {
  describePhiSiteUserOverrideIssues,
  getDefaultPhiRoot,
  listPhiAddonEventsStallSiteKeys,
  loadConfigFileSync,
  mergePhiConfigLayers,
  readMergedPhiConfigSync,
  readPhiNoticeResolvedRetentionDays,
  readPhiRuntimeConfigSync,
  readPhiSiteHostConfigSync,
  readPhiStaticConfigSync,
  resolvePhiSiteSourceLocale,
  resolvePhiConfigPaths,
  type PlatformSuperUser,
  validatePhiConfig,
  writePhiRuntimeConfigSync,
} from "../lib/config-files-cli.ts";
import {
  checkPhiInstanceVersion,
  writePhiInstanceStamp,
} from "../lib/instance-version-cli.ts";
import { hashPassword } from "../lib/password-core.ts";
import {
  buildRuntimeSummary,
  hasSiteSourceOverride,
  renderSiteConfig,
  resolveSiteInstances,
  resolveSiteLocalInstances,
  resolveSiteServiceAccount,
  resolveSiteSource,
  resolveSiteSourcePath,
  resolveSiteUnitInaccessiblePaths,
  type SiteConfigTarget,
  type SiteDeploymentRecord,
  type SiteDeploymentSettings,
} from "../lib/site-deployment-config.ts";
import {
  addPhiCliSiteLocale,
  createPhiCliSite,
  deletePhiCliSiteByKey,
  formatPhisSiteDeletionBlockers,
  getPhiCliSiteByKey,
  getPhiCliSiteMailSender,
  listPhiCliSites,
  readPhisSiteDeletionBlockers,
  setPhiCliSiteEnabled,
  updatePhiCliSite,
  writePhiSiteLocalesWithDb,
} from "../db/cli-sites.mts";
import { PHI_CANONICAL_SOURCE_LOCALE, resolvePhiLocaleBase } from "../lib/locale.ts";
import {
  grantPhiCliSiteAdmin,
  listPhiCliSiteAdmins,
  revokePhiCliSiteAdmin,
  setPhiCliUserPassword,
} from "../db/cli-site-admins.mts";
import {
  checkAddons,
  installAddon,
  upgradeAddon,
  listAddons,
  migrateAddons,
  purgeAddon,
  transferAddonOwnership,
  reconcileAddons,
  forgetAddon,
  readInstalledAddonGroups,
  readInstalledAddonModules,
  readInstalledAddonPackageName,
  readAddonDesiredState,
  readAddonDesiredStateForChange,
  describeAddonConfigurationState,
  previewAddonConfiguration,
  readInstalledAddonSettings,
  removeAddon,
  setAddonEnabled,
  readPhisDesiredAddonBuildDigest,
  waitForPhisAddonConvergence,
} from "./addons.mts";
import {
  listPhisServerInstances,
  markPhisServerInstanceStopped,
  prunePhisServerInstances,
} from "../db/server-instances.mts";
import { resolvePhisInstanceId } from "../lib/instance-identity.mts";
import { getPhiAppRoot } from "../lib/app-paths.ts";
import {
  applyPhiCoreSchema,
  dropPhiCoreSchema,
  checkPhiCoreSchema,
  readPhiMigrationRoleName,
} from "./schema.mts";
import { bootstrapPhiDatabase, dropPhiDatabase, readPhiDatabaseNamesFromUris } from "./db-bootstrap.mts";
import { runPhiInstall } from "./install.mts";
import { printPhiEmailTestResult, runPhiEmailTest } from "./email-test.mts";
import {
  applyAndRecordPhiServerProxyConfig,
  assertPhiProxyDomain,
  detectPhiProxyKind,
  isPhiProxyInstalled,
  obtainPhiCertificate,
  planPhiServerProxyRemoval,
  readPhiProxyKind,
  readPhiServerProxyRecord,
  readPhiStagePorts,
  removePhiServerProxyConfig,
  renderPhiServerProxyConfig,
  requiredApacheModules,
  resolvePhiStageUnit,
} from "./proxy.mts";
import {
  archivePhiStageConfig,
  findPhiStageProxyLeftovers,
  listPhiOtherStages,
  listPhiStageSharedDirectories,
  PHI_STAGES_ROOT,
  removePhiStageDirectory,
  resolvePhiStageName,
  stopPhiStageUnit,
} from "./stage.mts";
import {
  closePhiSetupWindow,
  ensurePhiStageDirectories,
  formatPhiDuration,
  initPhiRuntimeKeys,
  openPhiSetupWindow,
  readPhiSetupStatus,
} from "./setup.mts";
import {
  describePhiConfiguredDirectoryProblems,
  listPhiConfiguredDirectories,
} from "../lib/configured-directories.ts";
import { PHIS_DEFAULT_MEDIA_ROOT } from "../lib/host-layout.ts";
import {
  inspectSiteModulePackage,
  type PhiSiteModulePackageReport,
} from "./module-package.mts";
import {
  addSiteModuleDependency,
  readSiteModuleDesiredState,
  removeSiteModuleDependency,
  writeSiteModuleDesiredState,
  writeSiteModuleProjection,
  type PhiSiteModuleEntry,
} from "./modules.mts";
import {
  buildPhisAddonSettingViews,
  parsePhisAddonSettingValue,
  readPhisAddonSettings,
  writePhisAddonSetting,
} from "../db/server-addon-settings.mts";
import type { PhisAddonManifestV1, PhisAddonSettingView } from "@phis/contracts/addon";
import {
  ensurePhisAddonSiteGroups,
  retirePhisAddonSiteGroups,
} from "../db/server-addon-groups.mts";
import {
  readPhisAddonEnabledSiteIds,
  readPhisAddonSiteStates,
  resolvePhisAddonConfigurationStatus,
  setPhisAddonSiteEnabled,
} from "../db/server-addon-sites.mts";
import {
  readPhisAddonStorageUsage,
  setPhisAddonStorageQuota,
} from "../db/server-addon-storage-usage.mts";
import {
  readPhisAddonStorageSites,
  recountPhisAddonStorage,
  removePhisAddonStorage,
} from "./storage-purge.mts";
import {
  forgetPhisSweptObjects,
  readPhisSweptStorageProfile,
  sweepPhisAddonAssets,
} from "../db/server-addon-asset-sweep.mts";
import { PHI_MAINTENANCE_TASKS, runPhiMaintenance } from "./maintain.mts";
import {
  readPhisPaymentProviderRegistrations, recoverPhisPayments, reprobeUpgradedPhisPaymentProviders, runPhisPaymentProfileCommand,
  type PhisPaymentReprobe,
} from "./payments.mts";
import { runPhisEntitlementCommand } from "./entitlements.mts";
import { PHIS_AUTH_PROVIDER_USAGE, runPhisAuthProviderCommand } from "./auth-providers.mts";
import { PHIS_BILLING_USAGE, runPhisBillingCommand } from "./billing.mts";
import { PHIS_TAX_USAGE, runPhisTaxCommand } from "./taxes.mts";
import { PHIS_GRANT_USAGE, runPhisGrantCommand } from "./grants.mts";
import { setPhisBillingRetentionYears, setPhisBillingStorageQuota } from "../db/billing.mts";
import { runPhisAddonAccessLogCommand } from "./access-log.mts";
import { runPhisAddonUsersCommand } from "./users.mts";
import { listBillingListenersOf, listEntitlementListenersOf, listUserListenersOf, listUserRemovedListenersOf } from "../lib/addons/commerce-listeners.ts";
import { announcePhisGroupRuleEntitlements } from "../db/entitlement-group-rules.mts";
import { cliInstalledProviders } from "./group-rule-providers.mts";
import { PhisAccountDeletionRefused, deletePhisAccount } from "../db/account-deletion.mts";
import { hasPhiAccount, resetPhiSecondFactor } from "../db/second-factor-reset.mts";
import { PHIS_USERS_ACCESS_LOG_MAX_DAYS } from "../lib/constants/users.ts";
import { runPhisProductCommand } from "./products.mts";
import { reconcileProductSupplyAfterChange, syncAddonProductsAtSite } from "./product-sync.mts";
import {
  bindModuleMedia,
  checkModuleMedia,
  describeModuleMediaOutcome,
  listModuleMedia,
  syncModuleMedia,
  syncModuleMediaWithWarnings,
} from "./module-media.mts";
import { runSiteUpdateAfterInstall } from "./site-update.mts";
import {
  describeModuleProductOutcome,
  describeModuleProductStates,
  listModuleProducts,
  readModuleProductPackages,
  syncModuleProducts,
  type ModuleProductListRow,
} from "./module-products.mts";
import { listSiteModuleProductProposals, listSiteModuleProducts } from "../db/site-module-products.mts";
import { PHIS_SITE_PACKAGE_PRODUCT_SUPPLIER } from "@phis/contracts/products";
import { PHI_LOCAL_MEDIA_STORAGE_PROVIDER_ID, PhisCdnCheckObjectFlags, PhisAddonInstallationFlag, PhisAddonSecretFlag, PhisMediaStorageProbeFlag, PhisMediaStorageProvisionFlag } from "@phis/contracts/addon";
import { checkPhiDependencyLicenses } from "./licenses.mts";
import { checkPhiMediaOwnership, findPhiMediaOrphanedLocalStaging } from "./media-check.mts";
import { formatMediaImportReport, importMediaFiles, readMediaImportFiles, readMediaImportText } from "./media-import.mts";
import { parsePhisMediaImportFolder } from "../lib/media-import.ts";
import { listPhiStoredPages, resetPhiPageToPreset } from "./page.mts";
import { parsePhiUsageDays, readPhiTranslationUsage } from "./translations-usage.mts";
import {
  exportPhiTranslations,
  importPhiTranslations,
  readPhiTranslationExchangeFile,
  readPhiTranslationStatus,
} from "./translations-exchange.mts";
import {
  addStorageProfile,
  listStorageProfiles,
  reconcileStoragePolicies,
  removeStorageProfile,
  probeStorageProfiles,
  resolvePhiStorageObjectAdapter,
  resolvePhiStorageAdapter,
  setStorageProfile,
  useStorageProfile,
  setStorageProfileEnabled,
} from "./storage.mts";
import { runPhisApiCommand } from "./api-host.mts";
import { openPhisCdnTargetForCli, prunePhisCdnUploadsForCli, runPhisCdnCommand } from "./cdn.mts";
import { removePhisSiteStoredObjects } from "./site-objects.mts";
import {
  countPhisSiteStoredObjects,
  formatPhisSiteKeptObjects,
  formatPhisSiteStoredObjectCounts,
  hasPhisSiteStoredObjects,
  readPhisSiteStoredObjects,
} from "../db/cli-site-objects.mts";
import { ensurePhisSiteIdentityWithDb, rotatePhisSiteIdentityWithDb } from "../db/site-identity.mts";
import { assignPhisCustomerNumbersToMembers } from "../lib/customer-number.ts";
import {
  addPhisSiteCredentialHashWithDb,
  generatePhisSiteCredentialSecret,
  hashPhisSiteCredentialSecret,
  issuePhisSiteCredentialWithDb,
  listPhisSiteCredentialsWithDb,
  PHIS_SITE_CREDENTIAL_FILE,
  revokePhisSiteCredentialsWithDb,
  writePhisSiteCredentialFile,
  type PhisSiteCredentialView,
} from "../db/site-credentials.mts";
import { readPhisSiteCredentialFile } from "./module-media.mts";
import {
  checkPhisSiteStaticPoolBeforeBuild,
  ensurePhisSiteServerActionsKey,
  findPhisSiteInstancePortClash,
  findPhisSiteStaticPoolGaps,
  listPhisOtherSitesPorts,
  rotatePhisSiteServerActionsKey,
  runPhisSiteDrainCommand,
  runPhisSiteStaticCommand,
  syncPhisSiteStaticPool,
  type PhisTakenPort,
} from "./site-instances.mts";
import { PHI_MEDIA_STORAGE_LIFECYCLE_DAYS } from "../lib/media-storage-policies-core.ts";
import { restoreFirstPartyAuthPreset } from "../db/auth-preset.mts";
import { importPhiAuthSecrets } from "../db/auth-secret-import.mts";
import { buildPhiAuthSecretReference } from "../lib/secrets/reference.ts";
import {
  deletePhisSecretWithDb,
  listPhisSecretsWithDb,
  readPhisSecretWithDb,
  writePhisSecretWithDb,
} from "../db/server-secrets-store.mts";
import {
  createPhiSecretEncryptionKey,
  PHI_SECRET_INITIAL_KEY_VERSION,
  type PhiSecretKeyring,
} from "../lib/secrets/crypto.ts";
import { isPhisSecretInstanceFieldName } from "@phis/contracts/addon";
import {
  PHIS_SECRET_EXPORT_IO,
  PHIS_SECRET_KEY_USAGE,
  checkPhisSecretKeys,
  dropPhisPreviousSecretKeys,
  exportPhisSecret,
  reencryptPhisSecrets,
  requirePhisCliSecretKeyring,
  rotatePhisSecretKey,
  runPhisSecretInstanceCommand,
} from "./secrets.mts";
import { listPhisSecretInstanceListenersOf } from "../lib/secrets/instances.ts";
import { buildPhiSecretReference, PHI_SECRET_SEGMENT_PATTERN } from "../lib/secrets/reference.ts";
import { PHIS_TOKEN_HEADER } from "../lib/constants/http-headers.ts";
import { renderPhisCommandHelp } from "./help.mts";
import {
  editPhisAreaModules,
  exportPhisSite,
  formatPhisSiteImportFailure,
  formatPhisSiteImportPlan,
  importPhisSite,
  narrowPhisSiteTransferFile,
  patchPhisAreaNode,
  PhisCoreAnswerError,
  PHIS_SITE_TRANSFER_DEFAULT_PARTS,
  postToCore,
  siteRoute,
  readPhisPartsFlag,
  readPhisSiteTransferFileFrom,
  revertPhisArea,
  showPhisArea,
  selectPhisTheme,
  writePhisSiteTransferFile,
  type PhisCoreAccess,
} from "./site-transfer.mts";
import { PHI_CORE_JOB_OWNER, PhiJobRunFlag, PhiJobStateFlag } from "../lib/constants/jobs.ts";
import { listPhiJobRuns, listPhiJobStates, setPhiJobPaused } from "../db/job-runs.mts";
import { PHIS_CMS_AREA_KEYS, resolvePhisCmsAreaMask } from "../lib/constants/cms-areas.ts";
import {
  listSiteModuleBlockUsageWithDb,
  type SiteModuleBlockUsageRecord,
} from "../db/site-module-usage.ts";
import {
  PHI_SITE_SCAFFOLD_PACKAGE_MANAGERS,
  reconcilePhiSiteScaffold,
  resolvePhiSiteInstallArgs,
  runPhiSitePackageCommand,
  type PhiSiteScaffoldPackageManager,
  type PhiSiteScaffoldRuntime,
} from "../lib/site-scaffold.mts";
import { flattenPhiSiteVersions, resolvePhiSiteScaffoldVersions } from "../lib/site-versions.mts";
import { readTrimmedFlag as getOptionalFlag, requireFlag as getRequiredFlag, parsePhisArgv, type FlagMap } from "./argv.mts";
import { ensurePhisAddonGeneratedSecrets, findPhisAddonMissingSecrets } from "../lib/addons/secrets-declared.ts";
import { normalizePhiEmail, normalizePhiSiteKey } from "../lib/helpers/normalize.ts";
import { normalizePhiTimeZone } from "../lib/helpers/time-zone.ts";
import { buildMailHost, normalizeHostname } from "../lib/mail-host.mts";

let configRoot = getDefaultPhiRoot();

function isJsonOutput(flags: FlagMap) {
  return flags.get("json") === true;
}

function getConfigPaths() {
  return resolvePhiConfigPaths(configRoot);
}

function readCliMergedConfig() {
  return readMergedPhiConfigSync(configRoot);
}

function readCliRuntimeConfig() {
  return readPhiRuntimeConfigSync(configRoot);
}

/**
 * The configuration of a command on a Site's host, which a Site's own account runs: without the runtime
 * file where that account may not read it, and said so once -- on stderr with `--json`, so the JSON on
 * stdout stays one document (`readPhiSiteHostConfigSync`).
 */
function readCliSiteHostConfig(json: boolean) {
  const { config, runtimeRead } = readPhiSiteHostConfigSync(configRoot);
  if (!runtimeRead) {
    const message = `Note: ${resolvePhiConfigPaths(configRoot).runtime} is not this account's to read; `
      + "the Site's settings come from phis-config.json alone.";
    if (json) console.error(message);
    else console.log(message);
  }
  return config;
}

/**
 * A change to `sites.overrides.<key>` in `phis-runtime.json`, refused when the Site, running as its own
 * account, would then depend on that file for its paths (`describePhiSiteUserOverrideIssues`). Only the
 * Site changed is judged, so another Site's state never blocks the change that would fix this one.
 */
function writeCliSiteOverrides(runtimeConfig: ReturnType<typeof readCliRuntimeConfig>, siteKey: string) {
  const issues = describePhiSiteUserOverrideIssues(
    mergePhiConfigLayers(readPhiStaticConfigSync(configRoot), runtimeConfig),
    runtimeConfig,
  ).filter((issue) => issue.startsWith(`sites.overrides.${siteKey} `));
  if (issues.length > 0) throw new Error(issues.join(" "));
  writeCliRuntimeConfig(runtimeConfig);
}

function writeCliRuntimeConfig(config: Parameters<typeof writePhiRuntimeConfigSync>[0]) {
  writePhiRuntimeConfigSync(config, configRoot);
}

function printJson(value: unknown) {
  console.log(JSON.stringify(value, null, 2));
}

function logCliError(event: string, message: string, meta?: Record<string, unknown>) {
  console.error(
    JSON.stringify({
      ts: new Date().toISOString(),
      level: "error",
      service: "cli",
      event,
      message,
      meta,
    }),
  );
}

/**
 * What a refused lifecycle rule means, said where the operator is looking.
 *
 * The reconciliation rightly does not fail on it -- a storage without object lifecycle still has a CORS rule
 * worth writing -- but a bare "FAILED" line read as a detail. Without the rule, nothing removes an upload
 * nobody finished or a staged body nobody claimed except the expiry sweep, which only runs while there is
 * upload traffic for that Space.
 */
function formatBytes(bytes: number) {
  const units = ["B", "KiB", "MiB", "GiB", "TiB"];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  return `${unit === 0 ? value : value.toFixed(1)} ${units[unit]}`;
}

/** `linux, macos / x64` -- or "any platform" where nobody stated one. */
function formatCdnPlatform(platform: { os: string[]; arch: string[] }) {
  if (platform.os.length === 0 && platform.arch.length === 0) return "any platform";
  return `${platform.os.join(",") || "any os"} / ${platform.arch.join(",") || "any arch"}`;
}

function printCdnResult(result: Awaited<ReturnType<typeof runPhisCdnCommand>>) {
  switch (result.action) {
    case "cdn.attach":
      console.log(`The CDN of ${result.site} is Storage Profile "${result.profile}", served from ${result.publicBaseUrl}.`);
      if (result.privateProfile) {
        console.log(`  Private files go to Storage Profile "${result.privateProfile}"${result.secretCreated ? "; a new signing secret is stored" : ""}.`);
        console.log("  Write the CDN host's file again: phis cdn nginx (it now checks minted addresses under /.p/).");
      }
      console.log(result.delivery.delivers
        ? "  Delivery checked: a probe object came back through the public address."
        : `  WARNING: delivery not confirmed. ${result.delivery.finding}`);
      return;
    case "cdn.detach":
      console.log(`Detached the CDN of ${result.site}.`);
      return;
    case "cdn.publish":
      console.log(`Published ${result.file.key} on ${result.site} (${formatBytes(result.file.sizeBytes)}, ${result.file.contentType}).`);
      console.log(`  sha256 ${result.file.sha256}${result.verified ? " (verified by the storage)" : ""}`);
      console.log(`  for ${formatCdnPlatform(result.platform)}`);
      console.log(result.file.url ? `  ${result.file.url}` : `  Private: requires one of ${result.file.requires.join(", ")}; reached only through a minted address.`);
      return;
    case "cdn.list":
      console.log(`CDN of ${result.site}: ${result.publicBaseUrl} (Profile "${result.profile ?? "?"}")`);
      for (const file of result.files) {
        const origin = file.origin.kind === "addon" ? `addon ${file.origin.addonId}` : file.origin.kind;
        console.log(`${file.key}  ${formatBytes(file.sizeBytes)}  ${file.publishedAt}  ${file.storage}  ${origin}  ` +
          `${formatCdnPlatform(file.platform)}${file.private ? `  PRIVATE (${(file.requires ?? []).join(", ")})` : ""}` +
          `${file.state === "offered" ? "" : `  ${file.state.toUpperCase()}`}`);
        if (file.storage === "link") console.log(`    -> ${file.url}`);
      }
      if (result.files.length === 0) console.log("(no files)");
      return;
    case "cdn.withdraw":
      console.log(result.alreadyWithdrawn ? `${result.key} was already withdrawn.` : `Withdrew ${result.key} on ${result.site}.`);
      if (result.deleted) console.log("  The object was removed from the bucket.");
      console.log(`  ${result.note}`);
      return;
    case "cdn.check":
      console.log(`${result.site}: ${result.objects} object(s) in the bucket, ${result.recorded} recorded.`);
      for (const key of result.adopted) console.log(`  adopted ${key}`);
      for (const entry of result.unrecorded) {
        const adoptable = (entry.flags & PhisCdnCheckObjectFlags.Adoptable) !== 0;
        console.log(`  unrecorded ${entry.key} (${formatBytes(entry.sizeBytes)})${adoptable ? " -- adopt with --adopt" : `: ${entry.reason}`}`);
      }
      for (const key of result.missing) console.log(`  MISSING ${key}: recorded and offered, but not in the bucket`);
      for (const entry of result.sizeMismatch) console.log(`  SIZE ${entry.key}: recorded ${entry.recorded}, stored ${entry.stored}`);
      if (result.ok) console.log("  Bucket and catalogue agree.");
      return;
    case "cdn.nginx":
      if (!result.written) {
        process.stdout.write(result.content);
        for (const companion of result.companions) {
          process.stdout.write(`\n# ---- ${companion.path} ----\n${companion.content}`);
        }
        if (result.secretFile) console.error(`Wrote the signing secret to ${result.secretFile.path} (0640${result.secretFile.group ? `, group ${result.secretFile.group}` : ""}).`);
        else if (result.private) console.error(`The private side reads its secret from ${result.private.secretFile}: write it with --secret-file ${result.private.secretFile}.`);
        return;
      }
      console.log(`Wrote ${result.written.path} for ${result.host} and reloaded nginx.`);
      if (result.secretFile) console.log(`  The signing secret is in ${result.secretFile.path}.`);
      return;
    case "cdn.tls":
      console.log(`Obtained a certificate for ${result.host} and wrote ${result.written.path}.`);
      return;
    case "cdn.rotate-secret":
      console.log(`Rotated the signing secret of ${result.site} (${result.reference}).`);
      if (result.secretFile) console.log(`  Wrote it to ${result.secretFile.path}.`);
      console.log(`  ${result.note}`);
      return;
    case "cdn.access":
      console.log(`${result.key} on ${result.site} now requires one of: ${result.requires.join(", ")} (was ${result.before.join(", ")}).`);
      return;
    case "cdn.import-hosts.list":
      for (const host of result.hosts) console.log(host);
      if (result.hosts.length === 0) console.log("(no import hosts)");
      return;
    case "cdn.import-hosts.add":
    case "cdn.import-hosts.remove":
      console.log(`${result.host} ${result.action === "cdn.import-hosts.add" ? (result.changed ? "added to" : "already on") : (result.changed ? "removed from" : "was not on")} the import hosts of ${result.site}.`);
      return;
    case "cdn.grants":
      for (const grant of result.grants) {
        console.log(`${grant.mintedAt}  ${grant.key}  ${grant.subject}  ${grant.addonId ?? "-"}  n=${grant.nonce}` +
          `${(grant.flags & 1) !== 0 ? "  resume" : ""}  until ${grant.expiresAt}`);
      }
      if (result.grants.length === 0) console.log("(no grants)");
      return;
  }
}

function printLifecycleRefusedWarning(identity: string) {
  console.log(
    `  WARNING: ${identity} refused the lifecycle rule. Unfinished uploads and unclaimed staging objects there `
      + "are removed only by the upload expiry sweep, which runs with upload traffic; anything it misses "
      + "stays and is paid for. Add an equivalent rule at the storage by hand.",
  );
}

function printUsage() {
  console.log(buildUsageText());
}

/** The whole usage text: what `phis --help` prints, and where `phis <command> --help` takes its lines from. */
function buildUsageText() {
  return (`phis-cli ${packageJson.version}

Usage:
  phis help | --help | -h                 Show this text.
  phis --version | -v [--json]            Show the CLI version.

  Global flags, accepted by every command:
    --help               Print the command's usage, the host it runs on and its flags (phis site set --help).
    --json|-j            Print the result as JSON.
    --root|-r <path>     The phis root (the directory holding config/). Defaults to $PHIS_ROOT, else the
                         current working directory. The ./phis wrapper sets $PHIS_ROOT to its own directory
                         in a checkout; /usr/bin/phis from the Debian package sets it to /srv/phis/stages/prod.
                         On Windows the installed phis.cmd sets it to %ProgramData%\\phis\\stages\\prod.
  Flags: --flag value or --flag=value. A flag that takes a value always takes the next word, so
  --password -x works; a switch takes none. A flag the command does not read is refused.
  Environment: PHIS_ROOT, PHIS_APP_ROOT, PHIS_INSTANCE_ID, PHIS_SKIP_VERSION_CHECK=1.
  Reference: docs/CLI.md; installed from the Debian package, /usr/share/doc/phis/CLI.md.gz.

  phis install [--mode browser|full] [--local-db | --admin-uri <postgres uri>] [--db-name <installation>]
               [--for <duration>] [--operator-email <email>] [--operator-password <pw>] [--operator-name <name>]
               [--site-key <key> --site-hostname <host> --site-support-email <email> [--site-name <name>]
                [--site-public-base-url <url>] [--site-source-locale <l>] [--site-default-locale <l>]
                [--site-admin-email <email>] [--site-admin-password <pw>]]
               [--email-from <address>] [--domain <host> [--proxy apache|nginx]]
                         Asks for what a flag does not give, when run in a terminal. Every step skips what exists.
                         Creates media.local.rootDir, sites.sourcePathRoot and sites.instancePathRoot when missing.

  phis setup enable [--for <duration, e.g. 30m, 1h; at most 4h>]
  phis setup disable
  phis setup status

  phis config
  phis config paths
  phis config validate
  phis config init-keys

  phis proxy config apache|nginx|caddy --domain <host> [--tls] [--write]
  phis proxy tls --domain <host> [--email <email>] [--proxy apache|nginx|caddy]

  phis db bootstrap --local | --admin-uri <postgres uri> [--name <installation>] [--database <name>]
                    [--role <name>] [--migration-role <name>]
                    [--password <pw>] [--migration-password <pw>] [--force]

  phis db drop --local | --admin-uri <postgres uri> [--database <name>] [--role <name>]
               [--migration-role <name>] [--force]
                         Without --force only says what it would drop: the stage's database and both roles.

  phis stage remove --local-db | --admin-uri <postgres uri> | --keep-database
                    [--backup <file.tar.gz>] [--keep-proxy] [--keep-certificate] [--force]
                         Without --force only lists what it would remove and what it finds but did not make.
                         The shared media and Site roots are listed, never removed.

  phis schema check
  phis schema apply
  phis schema drop [--force]

  phis site list [--key|-k <site key>]
  phis site add --key|-k <site key> --name|-n <site name> --hostname|-h <hostname> --public-base-url|-u <url>
                --source-locale <locale> --default-locale <locale> [--available-locales <csv>]
                --support-email|-e <email> [--time-zone <iana zone>]
  phis site set --key|-k <site key> [--name|-n <site name>] [--hostname|-h <hostname>] [--public-base-url|-u <url>] [--support-email|-e <email>] [--time-zone <iana zone>]
                 [--default-locale <locale>]
                 [--users-access-log-days <1-3650>] [--billing-quota-bytes <n|none>] [--billing-quota-objects <n|none>]
                 [--billing-retention-years <1-30>]
  phis site enable --key|-k <site key>
  phis site disable --key|-k <site key>
  phis site del --key|-k <site key> [--force]
                         Without --force deletes a Site only where no stored media, CDN or Add-on store
                         object would stay behind, and otherwise only lists them. Billing document
                         files are listed and always stay. Where rows the database keeps (payments, tax records)
                         refer to the Site, both forms list them and delete nothing. --force disables the Site first.
  phis site locale add --key|-k <site key> --locale|-l <locale>
  phis site locale del --key|-k <site key> --locale|-l <locale>   deletes no translation; not the default locale
  phis site member add --site <site key> --email <email> [--first-name <n> --last-name <n>] --api-base-url <url>
                         A member without a usable password; Core mails the password setup link.
  phis site role set --site <site key> --user <email|user id> --roles <role,...|none> --api-base-url <url>
                         Replaces the member's own Core roles (admin, maintainer, builder, publisher, author,
                         supporter, accountant, staff); Admin with another role is refused.
  phis site export --site <site key> --out <file.json> [--parts <part,...>] --api-base-url <url>
  phis site import --site <site key> --file <file.json> [--parts <part,...>] [--dry-run] [--publish] [--force]
                   [--ignore-module-fingerprint] --api-base-url <url>
                         Parts: settings, theme, modules, structure, pages, navigation, translations; the
                         export's default is all but settings. The import lands as Drafts unless --publish,
                         which publishes once every Draft is written. --force writes over open Working
                         Drafts; --ignore-module-fingerprint writes trees from another Module package set.
  phis area show    --site <site key> --area <area> --api-base-url <url>
  phis area modules --site <site key> --area <area> [--add <module id>]... [--remove <module id>]... [--publish] [--force]
                    --api-base-url <url>
  phis area set     --site <site key> --area <area> --node <id>|region:<root id> --config <json merge patch>
                    [--dry-run] [--publish] [--force] --api-base-url <url>
  phis area revert  --site <site key> --area <area> --revision <id> [--publish] --api-base-url <url>
  phis theme use    --site <site key> --key <theme key> --api-base-url <url>
  phis site customer-numbers assign --key|-k <site key> [--dry-run]
                    gives every member without a customer number one from the Site's open customer number
                    series, in the order they joined; --dry-run lists the numbers and keeps none
  phis site identity show --site <site key>      the Site's UUID and public key (site-identity:v1); made on first use
  phis site identity rotate --site <site key>    a new key; the old public key stays readable as previous for 30 days
  phis site admin --site <site key> --email <email> [--password <pw>] [--first-name <n>] [--last-name <n>]
  phis site admin --site <site key> --list
  phis site admin --site <site key> --email <email> --revoke
  phis site user --site <site key> --email <email> --password <pw> [--overwrite]
  phis user delete --user <user id> [--site <site key>]   deletes the account on every Site, or removes the person from one
  phis user reset-second-factor --user <user id> [--site <site key>]   removes authenticators, passkeys and recovery codes, ends sessions
  phis site check --key|-k <site key> [--url <base url>] [--path <site source path>]
                         Asks the running Site with its own key, read from <path>/config/phis-site-credential.
  phis site credential issue --site <site key> --out <file> [--label <text>]
                         A new transport key for the Site, written to <file> (must not exist, 0600), never to
                         standard output; the Site's unit loads it: LoadCredential=phis-site-credential:<file>.
  phis site credential rotate --site <site key> --out <file> [--label <text>] [--revoke-previous]
                         Issues the next key; the previous ones stay active until revoked (or --revoke-previous).
  phis site credential revoke --site <site key> --id <key id>
  phis site credential list --site <site key>
  phis site credential generate --out <file>
                         On the Site's host: a new key in <file> (must not exist, 0600); prints only its SHA-256.
  phis site credential add --site <site key> --sha256 <hex> [--label <text>]
                         Registers a key made elsewhere by its SHA-256; Core never sees the key.
  phis site config set source --key|-k <site key> [--source-host <host> --source-port <port> --source-path <path>]
  phis site config set user --key|-k <site key> [--user <account>] [--group <group>]
                         The Linux account (and group) the Site's unit runs as; none removes both: phis again.
  phis site config add --key|-k <site key> --instance-host <host> [--instance-port <port>] --instance-path <path>
  phis site config del --key|-k <site key> --instance-host <host>
  phis site config nginx --key|-k <site key> [--source] [--tls] [--instances <n>]
  phis site config apache --key|-k <site key> [--tls] [--instances <n>]
  phis site config caddy --key|-k <site key> [--tls] [--instances <n>]
  phis site config systemd --key|-k <site key> [--instance <n> | --instances <n>]
                         --instances <n>: n instances on this host, instance i on the Site's port + 100 * (i - 1)
                         from <instance path>@<i>; systemd prints one template unit phis-site-<key>@.service.
  phis site config docker-compose --key|-k <site key>
  phis site config runtime --key|-k <site key>
  phis site static sync --key|-k <site key> [--release <release id>]... [--path <site source path>]
                         Adds the releases' build files to the Site's static pool (default: the releases its
                         instance links here lead to) and keeps the newest sites.staticPoolReleases and the
                         running ones. Needs no database; as the Site's account, never root.
  phis site static list --key|-k <site key>
  phis site actions-key rotate --key|-k <site key> [--path <site source path>]
                         A new Server Actions key in <path>/config/next-server-actions-key, never printed. Takes
                         effect with the next full rollout: once every instance runs a release built after it.
  phis site drain --key|-k <site key> [--instance <n>]
                         Takes an instance here out of rotation: /api/site/ready answers 503 until it restarts.
  phis site undrain --key|-k <site key> [--instance <n>]

  phis init <site key> --api-base-url <url> [--path <site source path>] [--package-manager pnpm|npm|yarn|bun] [--install]
  phis reconcile <site key> [--path <site source path>] [--package-manager pnpm|npm|yarn|bun] [--install]
  phis update <site key> [--path <site source path>] [--package-manager pnpm|npm|yarn|bun] [--as <email|user id>]
                         Hands the products the Site's packages propose to Core, which takes them when a
                         Site Admin activates the package in the Builder; --as takes them now as that member
                         (phis module products sync).
                         --path defaults to <sites.sourcePathRoot>/<site key>. Without --package-manager the
                         Site's own is used (packageManager field, else its lockfile; npm for a new Site).
                         reconcile and update need no database: the Site's own account runs them.

  phis module list [--site <site key>]
  phis module add   --site <site key> --package <@scope/name> [--spec <version or workspace:*>] [--path <site source path>]
  phis module del   --site <site key> --package <@scope/name> [--force] [--path <site source path>]
  phis module sync  --site <site key> [--path <site source path>]
  phis module check --site <site key> [--package <@scope/name>] [--path <site source path>]
  phis module media sync --site <site key> [--path <site source path>]
  phis module media list --site <site key> [--path <site source path>]
  phis module media bind --site <site key> --package <name> --key <key> (--asset <id> | --folder <id> | --reset)
  phis module products sync --site <site key> [--as <email|user id>] [--path <site source path>]
  phis module products list --site <site key> [--path <site source path>]

  phis addon list
  phis addon check
  phis addon install --artifact <path to addon.mjs>
  phis addon upgrade --addon <@scope/name> --artifact <path to addon.mjs> [--repackage] [--timeout <seconds> | --no-wait]
      (also previews each Site's configuration against the new manifest; a mandatory setting the
       release adds is named, and \`addon reconcile\` then writes the status)
  phis addon migrate [--addon <@scope/name>]
  phis addon enable  --addon <@scope/name> [--timeout <seconds> | --no-wait]
                     enable and upgrade wait (120s by default) until every ready instance serves the change.
  phis addon disable --addon <@scope/name>
  phis addon reconcile
  phis addon remove  --addon <@scope/name>
  phis addon purge   --addon <@scope/name>
  phis addon forget  --addon <@scope/name>
  phis addon site    --addon <@scope/name>
  phis addon site    --addon <@scope/name> --site <site key> --enable [--without-module]
  phis addon site    --addon <@scope/name> --site <site key> --disable
  phis addon config  --addon <@scope/name> --site <site key> [--name <setting> [--value <value> | --clear]]
                     Without --name lists the settings; --name alone shows one; --clear removes it.
  phis addon owner   --addon <@scope/name> --site <site key> [--from <user id>|none] --to <user id>
  phis addon storage --addon <@scope/name> --site <site key> [--quota-bytes <n>] [--max-objects <n>] [--unlimited]
                     [--sweep] [--recount]
  phis addon job     --addon <@scope/name> --job <job id> --site <site key> --api-base-url <url>
  phis addon job     --addon <@scope/name> --job <job id> [--site <site key>] --pause | --resume
  phis addon jobs    [--addon <@scope/name>] [--site <site key>] [--limit <runs>]
  phis addon commands [--addon <@scope/name>]
  phis addon command --addon <@scope/name> --command <command id> --site <site key> --as <email|user id>
                     [--input <json|@file|->] --api-base-url <url>
  phis addon users   --site <site key> [--addon <@scope/name>]
  phis addon users   --site <site key> --addon <@scope/name> --grant [--fields <name,email,phone,address,customerNumber>] | --revoke
  phis addon access-log --site <site key> [--addon <@scope/name>]
  phis addon access-log --site <site key> --addon <@scope/name> --grant [--fields <ipPrefix,visitorKey,userAgent>] | --revoke

  phis storage list  --site <site key>
  phis storage add   --site <site key> --key <profile key> --provider <provider id>
                     [--config <json|@file>] [--secret-name <name>|--secret-reference <ref>]
                     [--cdn] [--create-bucket [--website]]
  phis storage set   --site <site key> --key <profile key>
                     [--config <json|@file>] [--replace] [--secret-name <name>|--secret-reference <ref>]
  phis storage use   --site <site key> --key <profile key>
  phis storage disable --site <site key> --key <profile key>
  phis storage enable  --site <site key> --key <profile key>
  phis storage del   --site <site key> --key <profile key>
  phis storage cors
  phis storage probe --site <site key> [--key <profile key>]

  phis cdn attach   --site <site key> --profile <profile key> --public-base-url <https://host>
                    [--private-profile <profile key>]
  phis cdn detach   --site <site key>
  phis cdn publish  --site <site key> --name <name> --version <version> --file <path>
                    [--as <file name>] [--content-type <type>]
                    [--os linux,windows,macos,android,ios,chromeos,other]
                    [--arch x64,arm64,x86,arm32,riscv64]
                    [--private --requires <product id>[,<product id>]]
  phis cdn list     --site <site key> [--name <name>] [--withdrawn] [--access public|private|all]
  phis cdn withdraw --site <site key> --key <name/version/file> [--delete]
  phis cdn check    --site <site key> [--adopt]
  phis cdn access   --site <site key> --key <name/version/file> --requires <product id>[,<product id>]
  phis cdn grants   --site <site key> [--key <name/version/file>] [--since <iso>] [--limit <n>]
  phis cdn import-hosts list   --site <site key>
  phis cdn import-hosts add    --site <site key> <host>
  phis cdn import-hosts remove --site <site key> <host>
  phis cdn nginx    --site <site key> --upstream <origin> [--format nginx|apache|caddy] [--tls]
                    [--secret-file <path>] [--private-host <bucket>] [--write]
  phis cdn tls      --site <site key> --upstream <origin> [--email <email>] [--secret-file <path>] [--private-host <bucket>]
  phis cdn rotate-secret --site <site key> [--format nginx|apache] [--secret-file <path> [--write]]
  phis api nginx    --site <site key> --host <api host> --upstream <site origin> [--core <origin>]
                    [--format nginx|apache] [--tls] [--write]
  phis api tls      --site <site key> --host <api host> --upstream <site origin> [--core <origin>] [--email <email>]

  phis payment profile list   --site <site key>
  phis payment profile add    --site <site key> --file <profile.json>
  phis payment profile set    --site <site key> --file <profile.json>
  phis payment profile probe  --site <site key> --key <profile key> --currency <CUR>[,<CUR>...]
  phis payment profile enable --site <site key> --key <profile key> --currency <CUR>[,<CUR>...]
  phis payment profile retire --site <site key> --key <profile key>

  phis product list   --site <site key> [--supplier <@scope/name>] [--publisher <reference>]
                      [--state <draft|active|withdrawn|locked>[,...]] [--unreleased]
  phis product show   --site <site key> --product <product id>
  phis product release --site <site key> --product <product id>
  phis product lock   --site <site key> --product <product id>
  phis product unlock --site <site key> --product <product id>
  phis product withdraw --site <site key> (--product <product id> | --supplier <@scope/name> | --publisher <reference>)
  phis product deliverer release --site <site key> --product <product id>

  phis entitlement source list --site <site key>
  phis entitlement source allow --site <site key> --source <@scope/name> (--all-products | --suppliers <@scope/name,...>)
  phis entitlement source deny  --site <site key> --source <@scope/name>
  phis entitlement list   --site <site key> --user <user id> [--product <product id>]   (what can be held: phis product list)
  phis entitlement grant  --site <site key> --user <user id> --product <product id> --reference <text>
                          [--ends <ISO instant>] [--quantity <n>]
  phis entitlement revoke --site <site key> --product <product id> --reference <text>
  phis entitlement delivery --site <site key> --entry <entry id> --product <product id> --state <pending|delivered|failed>
                          [--page <Page reference> --label <text>]
  phis entitlement group-rule list   --site <site key> [--group <group id>] [--product <product id>]
  phis entitlement group-rule set    --site <site key> --group <group id> --product <product id>   (its members hold the product)
  phis entitlement group-rule remove --site <site key> --group <group id> --product <product id>

${PHIS_BILLING_USAGE.replace(/^Use:\n/u, "")}

${PHIS_TAX_USAGE.replace(/^Use:\n/u, "")}
${PHIS_GRANT_USAGE.replace(/^Use:\n/u, "")}

  phis secret init-key
  phis secret set   --name <name> [--site <site key>] [--addon <@scope/name>] [--value <value>]   (value from stdin without --value)
  phis secret check --name <name> [--site <site key>] [--addon <@scope/name>]
  phis secret list  [--site <site key>] [--addon <@scope/name>]
  phis secret del   --name <name> [--site <site key>] [--addon <@scope/name>]
  phis secret export --name <name> [--site <site key>] [--addon <@scope/name>] --out <file> --reason "<text>"
                         Root only. The value goes into a new file (0600, never standard output) and the
                         export, with the reason and who asked, into the system journal.
${PHIS_SECRET_KEY_USAGE}

  phis auth restore-preset --site <site key>
  phis auth import-secrets
${PHIS_AUTH_PROVIDER_USAGE}

  phis operator list [--email|-e <email>]
  phis operator add --email|-e <email> --password|-p <password> [--name|-n <display name>] [--disabled|-d]
  phis operator passwd --email|-e <email> --password|-p <password>
  phis operator enable --email|-e <email>
  phis operator disable --email|-e <email>
  phis operator del --email|-e <email>
  phis operator secret

  phis media check [--fix] [--prune-staging]
  phis media import --site <site key> --file <path> [--file <path> ...] [--folder <path>|<id>]
                    [--alt <text>] [--title <text>] --api-base-url <Core URL>
                         Streams local files into the Site Space of the Media library and answers their
                         Asset ids. --folder: digits are a Folder id, anything else a path from the root
                         ("Products/PhiVoice"; "/2026" for a name of digits); missing Folders are made.
                         --alt and --title apply to every file of the call. Bytes already in the library
                         are answered as their Asset. Exits 1 when Core refused any file.
  phis page list --site <site key> [--area <area>]
  phis page reset --site <site key> --area <area> (--preset <preset key> [--module <module id>] | --path <path>) [--force] [--dry-run]
  phis translations usage [--unused-for <days, e.g. 90d>] [--site <site key>] [--examples <n>]
  phis translations status [--site <site key>] [--locale <code>[,<code>...]]
  phis translations export --locale <code> [--site <site key>] [--missing] [--out <file.json>]
  phis translations import --file <file.json> [--site <site key>] [--add] [--overwrite] [--replace-source] [--dry-run]
                         --replace-source: an entry whose key the store holds with other words (changed
                         after the first 50 characters) replaces that message's text, takes the file's
                         answer and drops the message's answers in every other locale.
  phis maintain [--list] [--task <id>] [--dry-run]
  phis mail drain [--limit <rows>] --api-base-url <url>
  phis email test --to <address> [--site <site key>]
                         Sends a short test message through email.smtp.targets in order and prints each
                         target's outcome; exit 1 when none accepted it.
  phis licenses check [--package <directory>]

  phis instance list [--stale-after <seconds>]
  phis instance drain [--id <instance id>]
  phis instance prune [--forget-after <seconds>]
`);
}

function printVersion(json: boolean) {
  if (json) {
    printJson({
      version: packageJson.version,
    });
    return;
  }

  console.log(packageJson.version);
}

function printConfigPaths(json: boolean) {
  const configPaths = getConfigPaths();
  if (json) {
    printJson({
      root: configPaths.root,
      static: configPaths.static,
      runtime: configPaths.runtime,
    });
    return;
  }

  console.log(`root:    ${configPaths.root}`);
  console.log(`static:  ${configPaths.static}`);
  console.log(`runtime: ${configPaths.runtime}`);
}

function printMergedConfig() {
  printJson(readCliMergedConfig());
}

/** A flag counted in seconds, refused rather than silently defaulted when it is not one. */
function readSecondsFlag(flags: FlagMap, key: string, fallback: number) {
  const raw = flags.get(key);
  if (raw === undefined) {
    return fallback;
  }
  const seconds = Number(raw);
  if (!Number.isFinite(seconds) || seconds <= 0) {
    throw new Error(`--${key} takes a positive number of seconds, not "${String(raw)}".`);
  }
  return seconds;
}

/** A ceiling is a count, and a count that is not one is a typo worth stopping on. */
function requirePositive(raw: string, flag: string) {
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error(`--${flag} must be a non-negative whole number.`);
  }
  return value;
}

function getSiteSupportEmailFlag(flags: FlagMap, required = false) {
  const value = getOptionalFlag(flags, "support-email") ?? getOptionalFlag(flags, "email");
  if (required && !value) {
    throw new Error("Missing --support-email.");
  }

  return value;
}

function getSupportedLocales() {
  const translation = readCliMergedConfig().translation;

  return Array.from(
    new Set(
      (translation?.supportedLocales ?? translation?.allowedLocales ?? [])
        .map((entry: string) => entry.trim().toLowerCase())
        .filter(Boolean),
    ),
  );
}

let pool: Pool | null = null;
let migrationPool: Pool | null = null;

/**
 * The connection `phis-cli` migrates with, which is not the one a running instance serves with.
 *
 * There is no fallback to `database.uri` on purpose. Section 15 says the serving role holds no DDL
 * grant; a fallback would let that sentence stay true in the document and false in the deployment.
 */
function getMigrationPool() {
  if (migrationPool) {
    return migrationPool;
  }

  const connectionString = readCliMergedConfig().database?.migrationUri?.trim();
  if (!connectionString) {
    throw new Error(
      `Missing database.migrationUri in ${getConfigPaths().runtime}. Migration authority is a separate ` +
      "role from the one that serves requests, so there is no fallback to database.uri.",
    );
  }

  migrationPool = new Pool({ connectionString });
  return migrationPool;
}

/** The role that has to be able to read what a migration creates, taken from the serving connection. */
function getServingRole() {
  const connectionString = readCliMergedConfig().database?.uri?.trim();
  if (!connectionString) {
    throw new Error(`Missing database.uri in ${getConfigPaths().runtime}`);
  }
  const username = decodeURIComponent(new URL(connectionString).username);
  if (!username) {
    throw new Error("database.uri names no role, so a migration cannot grant one access.");
  }
  return username;
}

function getPool() {
  if (pool) {
    return pool;
  }

  const connectionString = readCliMergedConfig().database?.uri?.trim();
  if (!connectionString) {
    throw new Error(`Missing database.uri in ${getConfigPaths().runtime}`);
  }

  pool = new Pool({ connectionString });
  return pool;
}

/**
 * The Site keys `notices.addonEventsStallAfterMinutes` names that no Site has: such a setting never applies.
 * Asked of the database only where the setting names any; a database that cannot be asked is an issue too,
 * since the setting then went unchecked.
 */
async function describeUnknownStallSiteKeys(config: ReturnType<typeof readCliMergedConfig>): Promise<string[]> {
  const keys = listPhiAddonEventsStallSiteKeys(config);
  if (keys.length === 0) return [];
  let known: Set<string>;
  try {
    const { rows } = await getPool().query<{ key: string }>("SELECT key FROM phis.sites WHERE key = ANY($1::text[])", [keys]);
    known = new Set(rows.map((row) => row.key));
  } catch (error) {
    return [`notices.addonEventsStallAfterMinutes names Site keys, which could not be looked up: ${(error as Error).message}`];
  }
  return keys.filter((key) => !known.has(key)).map((key) => `notices.addonEventsStallAfterMinutes.${key}: no Site has the key "${key}".`);
}

async function validateConfig(json: boolean) {
  const configPaths = getConfigPaths();
  const staticResult = loadConfigFileSync(configPaths.static);
  const runtimeResult = loadConfigFileSync(configPaths.runtime);
  // What could be read, so a file that cannot be is reported beside the other issues rather than in their place.
  const config = mergePhiConfigLayers(staticResult.config, runtimeResult.config);
  const issues = [
    ...validatePhiConfig(config),
    ...describePhiSiteUserOverrideIssues(config, runtimeResult.config),
    ...await describeUnknownStallSiteKeys(config),
  ];
  const ok = !staticResult.error && !runtimeResult.error && issues.length === 0;

  if (json) {
    printJson({
      ok,
      staticError: staticResult.error ?? null,
      runtimeError: runtimeResult.error ?? null,
      issues,
    });
    if (!ok) {
      process.exitCode = 1;
    }
    return;
  }

  if (staticResult.error) {
    logCliError("cli.config.static_error", `static config: ${staticResult.error}`, {
      error: staticResult.error,
    });
    console.error(`static config: ${staticResult.error}`);
  }
  if (runtimeResult.error) {
    logCliError("cli.config.runtime_error", `runtime config: ${runtimeResult.error}`, {
      error: runtimeResult.error,
    });
    console.error(`runtime config: ${runtimeResult.error}`);
  }
  for (const issue of issues) {
    logCliError("cli.config.issue", `config issue: ${issue}`, { issue });
    console.error(`config issue: ${issue}`);
  }

  if (!ok) {
    process.exitCode = 1;
    return;
  }

  console.log("PhiS config is valid.");
}

function getRuntimeSuperUsers() {
  return [...(readCliRuntimeConfig().platformSuperUsers ?? [])];
}

function printSuperUsers(flags: FlagMap, json: boolean) {
  const emailFilter = getOptionalFlag(flags, "email")?.toLowerCase();
  const users = getRuntimeSuperUsers().filter((user) =>
    emailFilter ? user.email.toLowerCase() === emailFilter : true,
  );
  if (json) {
    printJson(users);
    return;
  }

  if (users.length === 0) {
    console.log("No platform operators configured.");
    return;
  }

  for (const user of users) {
    console.log(
      `${user.email}  enabled=${user.enabled !== false ? "true" : "false"}  name=${user.displayName ?? "-"}`,
    );
  }
}

/**
 * Makes sure the operator surface has a signing key of its own, and says whether one was written.
 *
 * Sessions are signed with `operator.sessionSecret` and nothing else -- not the internal API token,
 * which every Site runtime holds. An installation from before the key existed has no operator sessions
 * until this writes one, which every operator write and `phis operator secret` do.
 */
function ensureOperatorSessionSecret(runtimeConfig: ReturnType<typeof readCliRuntimeConfig>) {
  if (runtimeConfig.operator?.sessionSecret?.trim()) {
    return false;
  }
  runtimeConfig.operator = {
    ...runtimeConfig.operator,
    sessionSecret: randomBytes(32).toString("hex"),
  };
  return true;
}

function upsertRuntimeSuperUsers(nextUsers: PlatformSuperUser[]) {
  const runtimeConfig = readCliRuntimeConfig();
  runtimeConfig.platformSuperUsers = nextUsers;
  ensureOperatorSessionSecret(runtimeConfig);
  writeCliRuntimeConfig(runtimeConfig);
}

function ensureOperatorSecretCommand(json: boolean) {
  const runtimeConfig = readCliRuntimeConfig();
  const written = ensureOperatorSessionSecret(runtimeConfig);
  if (written) {
    writeCliRuntimeConfig(runtimeConfig);
  }
  if (json) {
    printJson({ ok: true, action: "operator.secret", written });
    return;
  }
  console.log(
    written
      ? "Wrote operator.sessionSecret; restart the server so it signs with it."
      : "operator.sessionSecret is already set.",
  );
}

/** An override that sets nothing any more, which goes rather than stay as `{}`. */
function isEmptySiteOverride(override: NonNullable<NonNullable<ReturnType<typeof readCliRuntimeConfig>["sites"]>["overrides"]>[string]) {
  return !override.sourceLocale && !override.source && !(override.instances && override.instances.length > 0)
    && override.user === undefined && override.group === undefined;
}

/**
 * `phis site config set user --key <site key> [--user <name>] [--group <name>]`: whom the Site's unit runs
 * as, `sites.overrides.<key>.user` and `.group` in `phis-runtime.json`. What is given is set, what is not
 * removed; neither flag removes both, and the unit runs as `phis` again. Read strictly
 * (`resolveSiteServiceAccount`), and refused while the Site's `source` or `instances` lie in that file.
 */
async function setSiteServiceAccountOverride(flags: FlagMap, json: boolean) {
  const siteKey = getRequiredFlag(flags, "key").toLowerCase();
  await getSiteByKey(siteKey);
  const user = getOptionalFlag(flags, "user");
  const group = getOptionalFlag(flags, "group");

  const runtimeConfig = readCliRuntimeConfig();
  const nextSites = { ...(runtimeConfig.sites ?? {}) };
  const nextOverrides = { ...(nextSites.overrides ?? {}) };
  const nextOverride = { ...(nextOverrides[siteKey] ?? {}) };
  if (user === undefined) delete nextOverride.user;
  else nextOverride.user = user;
  if (group === undefined) delete nextOverride.group;
  else nextOverride.group = group;
  // The same reading the unit makes: an invalid name never reaches the file.
  const account = resolveSiteServiceAccount({ key: siteKey }, { overrides: { [siteKey]: nextOverride } });

  if (isEmptySiteOverride(nextOverride)) delete nextOverrides[siteKey];
  else nextOverrides[siteKey] = nextOverride;
  nextSites.overrides = nextOverrides;
  runtimeConfig.sites = nextSites;
  writeCliSiteOverrides(runtimeConfig, siteKey);

  if (json) {
    printJson({
      ok: true,
      action: "site.config.set.user",
      key: siteKey,
      user: nextOverride.user ?? null,
      group: nextOverride.group ?? null,
      account,
    });
    return;
  }
  console.log(
    user === undefined && group === undefined
      ? `Removed the account override of ${siteKey}; its unit runs as ${account.user}.`
      : `${siteKey}'s unit runs as ${account.user}${account.group ? `, group ${account.group}` : ""}. `
        + `Render it again: phis site config systemd --key ${siteKey}.`,
  );
}

async function setSiteSourceOverride(flags: FlagMap, json: boolean) {
  const siteKey = getRequiredFlag(flags, "key").toLowerCase();
  await getSiteByKey(siteKey);

  const runtimeConfig = readCliRuntimeConfig();
  const nextSites = { ...(runtimeConfig.sites ?? {}) };
  const nextOverrides = { ...(nextSites.overrides ?? {}) };
  const nextOverride = { ...(nextOverrides[siteKey] ?? {}) };
  const sourceHost = getOptionalFlag(flags, "source-host");
  const sourcePortRaw = getOptionalFlag(flags, "source-port");
  const sourcePath = getOptionalFlag(flags, "source-path");

  const sourceFlagCount = [sourceHost, sourcePortRaw, sourcePath].filter(
    (value) => value !== undefined,
  ).length;

  if (sourceFlagCount !== 0 && sourceFlagCount !== 3) {
    throw new Error(
      "Provide either all of --source-host, --source-port, and --source-path, or none of them to remove the source override.",
    );
  }

  if (sourceFlagCount === 0) {
    delete nextOverride.source;

    if (isEmptySiteOverride(nextOverride)) {
      delete nextOverrides[siteKey];
    } else {
      nextOverrides[siteKey] = nextOverride;
    }

    nextSites.overrides = nextOverrides;
    runtimeConfig.sites = nextSites;
    writeCliSiteOverrides(runtimeConfig, siteKey);

    if (json) {
      printJson({
        ok: true,
        action: "site.config.set.source",
        key: siteKey,
        source: null,
        override: nextOverrides[siteKey] ?? null,
      });
      return;
    }

    console.log(`Removed source override for ${siteKey}.`);
    return;
  }

  const sourcePort = Number(sourcePortRaw);
  if (!Number.isInteger(sourcePort) || sourcePort <= 0) {
    throw new Error("Expected --source-port to be a positive integer.");
  }

  nextOverride.source = {
    host: sourceHost,
    port: sourcePort,
    path: sourcePath,
  };

  nextOverrides[siteKey] = nextOverride;
  nextSites.overrides = nextOverrides;
  runtimeConfig.sites = nextSites;
  writeCliSiteOverrides(runtimeConfig, siteKey);

  if (json) {
    printJson({
      ok: true,
      action: "site.config.set.source",
      key: siteKey,
      source: nextOverride.source,
      override: nextOverride,
    });
    return;
  }

  console.log(`Updated source override for ${siteKey}.`);
}

async function addSiteInstance(flags: FlagMap, json: boolean) {
  const siteKey = getRequiredFlag(flags, "key").toLowerCase();
  await getSiteByKey(siteKey);

  const instanceHost = getRequiredFlag(flags, "instance-host");
  const instancePath = getRequiredFlag(flags, "instance-path");
  const instancePortRaw = getOptionalFlag(flags, "instance-port");
  const instancePort =
    instancePortRaw !== undefined
      ? Number(instancePortRaw)
      : undefined;

  if (
    instancePortRaw !== undefined &&
    (instancePort === undefined || !Number.isInteger(instancePort) || instancePort <= 0)
  ) {
    throw new Error("Expected --instance-port to be a positive integer.");
  }

  const runtimeConfig = readCliRuntimeConfig();
  const nextSites = { ...(runtimeConfig.sites ?? {}) };
  const nextOverrides = { ...(nextSites.overrides ?? {}) };
  const nextOverride = { ...(nextOverrides[siteKey] ?? {}) };
  const nextInstances = Array.isArray(nextOverride.instances) ? [...nextOverride.instances] : [];

  nextInstances.push({
    host: instanceHost,
    ...(instancePort !== undefined ? { port: instancePort } : {}),
    path: instancePath,
  });

  nextOverride.instances = nextInstances;
  nextOverrides[siteKey] = nextOverride;
  nextSites.overrides = nextOverrides;
  runtimeConfig.sites = nextSites;
  writeCliSiteOverrides(runtimeConfig, siteKey);

  if (json) {
    printJson({
      ok: true,
      action: "site.config.add",
      key: siteKey,
      instance: nextInstances[nextInstances.length - 1],
      instances: nextInstances,
    });
    return;
  }

  console.log(`Added site instance for ${siteKey}.`);
}

async function deleteSiteInstancesByHost(flags: FlagMap, json: boolean) {
  const siteKey = getRequiredFlag(flags, "key").toLowerCase();
  await getSiteByKey(siteKey);

  const instanceHost = getRequiredFlag(flags, "instance-host").trim().toLowerCase();
  const runtimeConfig = readCliRuntimeConfig();
  const nextSites = { ...(runtimeConfig.sites ?? {}) };
  const nextOverrides = { ...(nextSites.overrides ?? {}) };
  const nextOverride = { ...(nextOverrides[siteKey] ?? {}) };
  const currentInstances = Array.isArray(nextOverride.instances) ? nextOverride.instances : [];
  const nextInstances = currentInstances.filter(
    (instance: { host?: string }) => instance.host?.trim().toLowerCase() !== instanceHost,
  );

  if (nextInstances.length === currentInstances.length) {
    throw new Error(`No site instances found for host ${instanceHost}.`);
  }

  const removed = currentInstances.length - nextInstances.length;

  if (nextInstances.length > 0) {
    nextOverride.instances = nextInstances;
  } else {
    delete nextOverride.instances;
  }

  if (isEmptySiteOverride(nextOverride)) {
    delete nextOverrides[siteKey];
  } else {
    nextOverrides[siteKey] = nextOverride;
  }

  nextSites.overrides = nextOverrides;
  runtimeConfig.sites = nextSites;
  writeCliSiteOverrides(runtimeConfig, siteKey);

  if (json) {
    printJson({
      ok: true,
      action: "site.config.del",
      key: siteKey,
      instanceHost,
      removed,
      instances: nextInstances,
    });
    return;
  }

  console.log(`Removed ${removed} site instance(s) for ${siteKey} on host ${instanceHost}.`);
}

async function createSite(flags: FlagMap, json: boolean) {
  const key = normalizePhiSiteKey(getRequiredFlag(flags, "key"));
  const name = getRequiredFlag(flags, "name");
  const hostname = normalizeHostname(getRequiredFlag(flags, "hostname"));
  const publicBaseUrl = getRequiredFlag(flags, "public-base-url");
  const sourceLocale = getRequiredFlag(flags, "source-locale").toLowerCase();
  const defaultLocale = getRequiredFlag(flags, "default-locale").toLowerCase();
  const supportEmail = normalizePhiEmail(getSiteSupportEmailFlag(flags, true) ?? "");
  const timeZone = readTimeZoneFlag(flags) ?? "UTC";
  const availableLocales = Array.from(
    new Set(
      [
        defaultLocale,
        ...(
          getOptionalFlag(flags, "available-locales")
            ?.split(",")
            .map((entry) => entry.trim().toLowerCase())
            .filter(Boolean) ?? []
        ),
      ].filter(Boolean),
    ),
  );

  if (!key || !name || !hostname || !publicBaseUrl || !sourceLocale || !defaultLocale || !supportEmail) {
    throw new Error("Please complete all site fields.");
  }

  if (!PHI_SECRET_SEGMENT_PATTERN.test(key)) {
    throw new Error(
      `Site key "${key}" must start with a lowercase letter or digit and hold only a-z, 0-9, ".", "_" ` +
      "and \"-\", at most 64 characters: the key is part of every secret reference written for the Site.",
    );
  }

  // `uploads-temp` is the staging folder beside every Site's folder under the storage prefix
  // (`sites/uploads-temp/<site>/`); a Site of that name would share it.
  if (key === "uploads-temp") {
    throw new Error(`Site key "${key}" is reserved: it names the upload staging folder beside the Sites' folders.`);
  }

  try {
    new URL(publicBaseUrl);
  } catch {
    throw new Error("Please provide a valid public base URL.");
  }

  if (!supportEmail.includes("@")) {
    throw new Error("Expected --support-email to be a valid email address.");
  }

  const supportedLocales = getSupportedLocales();
  const unsupportedLocales = Array.from(new Set([sourceLocale, ...availableLocales]))
    .filter((locale) => !supportedLocales.includes(locale));
  if (unsupportedLocales.length > 0) {
    throw new Error(
      `Locales not available in translation.supportedLocales: ${unsupportedLocales.join(", ")}`,
    );
  }

  const mailHost = buildMailHost(hostname, publicBaseUrl);
  if (!mailHost) {
    throw new Error("A valid hostname or public base URL is required.");
  }

  const previousRuntimeConfig = readCliRuntimeConfig();
  const nextRuntimeConfig = structuredClone(previousRuntimeConfig);
  const nextSites = { ...(nextRuntimeConfig.sites ?? {}) };
  const nextOverrides = { ...(nextSites.overrides ?? {}) };
  const nextOverride = { ...(nextOverrides[key] ?? {}) };
  if (nextOverride.sourceLocale) {
    throw new Error(`Site ${key} already has an immutable source locale configured.`);
  }
  nextOverride.sourceLocale = sourceLocale;
  nextOverrides[key] = nextOverride;
  nextSites.overrides = nextOverrides;
  nextRuntimeConfig.sites = nextSites;
  writeCliRuntimeConfig(nextRuntimeConfig);

  let created;
  try {
    created = await createPhiCliSite(getPool(), {
      key,
      name,
      hostname,
      publicBaseUrl,
      defaultLocale,
      availableLocales,
      supportEmail,
      mailHost,
      timeZone,
    });
  } catch (error) {
    writeCliRuntimeConfig(previousRuntimeConfig);
    throw error;
  }

  // The Site's sources, releases and media land under these; a Site is never the reason to mkdir by hand.
  // A directory that cannot be made is a warning, not a failure: the Site exists either way, and
  // `phis setup status` keeps listing what is wrong.
  const directoryProblems = describePhiConfiguredDirectoryProblems(ensurePhiStageDirectories(configRoot));

  if (json) {
    printJson({
      ok: true,
      action: "site.add",
      directoryProblems,
      key: created.key,
      name: created.name,
      hostname: created.hostname,
      publicBaseUrl: created.publicBaseUrl,
      supportEmail: created.supportEmail,
      sourceLocale,
      defaultLocale: created.defaultLocale,
      availableLocales: created.availableLocales,
    });
    return;
  }

  console.log(`Created site ${created.key}.`);
  printDirectoryProblems(directoryProblems);
}

/** Lines for the configured directories that are missing or wrong, after `ensurePhiStageDirectories`. */
function printDirectoryProblems(problems: readonly string[]) {
  for (const problem of problems) console.log(`  warning: ${problem}`);
}

async function deleteSiteByKey(flags: FlagMap, json: boolean) {
  const siteKey = normalizePhiSiteKey(getRequiredFlag(flags, "key"));
  const existing = await getPhiCliSiteByKey(getPool(), siteKey);
  if (!existing) {
    throw new Error(`Site ${siteKey} does not exist.`);
  }

  // The Site's cascade takes the only rows that name its stored objects, so they go first or not at all.
  const stored = await readPhisSiteStoredObjects(getPool(), existing.id);
  const counts = countPhisSiteStoredObjects(stored);
  const kept = { billingDocuments: stored.billingDocuments };
  const force = flags.get("force") === true;
  // Asked before anything is touched: rows the database keeps would leave a live Site without its files.
  const blockedBy = await readPhisSiteDeletionBlockers(getPool(), existing.id);
  if (blockedBy.length > 0) {
    process.exitCode = 1;
    if (json) {
      printJson({ ok: false, action: "site.del", key: existing.key, objects: counts, kept, blockedBy });
      return;
    }
    console.log(`Site ${existing.key} cannot be deleted; these rows are kept and refer to it:`);
    for (const line of formatPhisSiteDeletionBlockers(blockedBy)) console.log(`  ${line}`);
    if (hasPhisSiteStoredObjects(counts)) {
      console.log("It also has stored objects:");
      for (const line of [...formatPhisSiteStoredObjectCounts(counts), ...formatPhisSiteKeptObjects(kept)]) {
        console.log(`  ${line}`);
      }
    }
    console.log("Nothing was deleted.");
    return;
  }
  if (!force && hasPhisSiteStoredObjects(counts)) {
    process.exitCode = 1;
    if (json) {
      printJson({ ok: false, action: "site.del", key: existing.key, objects: counts, kept });
      return;
    }
    console.log(`Site ${existing.key} has stored objects that would stay behind:`);
    for (const line of [...formatPhisSiteStoredObjectCounts(counts), ...formatPhisSiteKeptObjects(kept)]) {
      console.log(`  ${line}`);
    }
    console.log("Nothing was deleted. Pass --force to delete them with the Site.");
    return;
  }
  // Also where nothing is counted: an Add-on's booked figure can have drifted from what its store holds.
  if (force) {
    // A disabled Site takes no request, so nothing is uploaded while its objects are being removed.
    await setPhiCliSiteEnabled(getPool(), siteKey, false);
    const readSecret = (reference: string) => readPhisSecretWithDb(getPool(), reference, requireSecretKeyring());
    // Read again: what arrived before the Site was disabled is removed too.
    const current = await readPhisSiteStoredObjects(getPool(), existing.id);
    const failures = await removePhisSiteStoredObjects({
      pool: getPool(),
      siteId: existing.id,
      siteKey: existing.key,
      localRootDir: readCliMergedConfig().media?.local?.rootDir?.trim() || PHIS_DEFAULT_MEDIA_ROOT,
      openAdapter: (providerId, config, secretReference) =>
        resolvePhiStorageAdapter(configRoot, providerId, config, secretReference, readSecret),
      openCdnTarget: () => openPhisCdnTargetForCli({ root: configRoot, pool: getPool(), readSecret }, existing.id),
    }, current);
    if (failures.length > 0) {
      throw new Error(
        `Site ${existing.key} was not deleted and stays disabled; ${failures.length} stored object(s) could not be removed:\n`
        + failures.slice(0, 20).map((line) => `  ${line}`).join("\n")
        + `\nRun the command again, or enable the Site with: phis site enable --key ${existing.key}`,
      );
    }
  }

  const site = await deletePhiCliSiteByKey(getPool(), siteKey);
  if (!site) {
    throw new Error(`Site ${siteKey} does not exist.`);
  }

  const runtimeConfig = readCliRuntimeConfig();
  const nextOverrides = { ...(runtimeConfig.sites?.overrides ?? {}) };
  if (siteKey in nextOverrides) {
    delete nextOverrides[siteKey];
    runtimeConfig.sites = {
      ...(runtimeConfig.sites ?? {}),
      overrides: Object.keys(nextOverrides).length > 0 ? nextOverrides : undefined,
    };
    writeCliRuntimeConfig(runtimeConfig);
  }

  if (json) {
    printJson({
      ok: true,
      action: "site.del",
      key: site.key,
      hostname: site.hostname,
      objects: counts,
      kept,
    });
    return;
  }

  console.log(`Deleted site ${site.key}.`);
  if (kept.billingDocuments > 0) {
    console.log("Left in storage:");
    for (const line of formatPhisSiteKeptObjects(kept)) console.log(`  ${line}`);
  }
}

async function listSites() {
  return listPhiCliSites(getPool());
}

async function getSiteByKey(siteKeyInput: string): Promise<SiteDeploymentRecord> {
  const siteKey = siteKeyInput.trim().toLowerCase();
  if (!siteKey) {
    throw new Error("Missing --key.");
  }

  const site = await getPhiCliSiteByKey(getPool(), siteKey);
  if (!site) {
    throw new Error(`Site ${siteKey} does not exist.`);
  }
  return {
    ...site,
    sourceLocale: resolvePhiSiteSourceLocale(readCliMergedConfig(), site.key),
  } satisfies SiteDeploymentRecord;
}

/**
 * The root key, read the way a running instance reads it.
 *
 * Every stored secret is unreadable without it, so a CLI that silently generated one on demand would
 * quietly orphan everything written under the previous key.
 */
/** A payment Provider's credential, read the way the profile commands and the reprobe after an upgrade read it. */
function readPaymentSecret(reference: string) {
  return readPhisSecretWithDb(getPool(), reference, requireSecretKeyring());
}

/**
 * What a migrate or reconcile that registered a new payment Provider release asked again. A profile that
 * could not be asked keeps what was recorded before; the warning says so and the command still succeeds.
 */
function reportPaymentReprobe(reprobe: PhisPaymentReprobe) {
  for (const entry of reprobe.reprobed) {
    console.log(`Asked the payment Provider again for profile ${entry.profileKey} of ${entry.site} in ${entry.currency}.`);
  }
  for (const entry of reprobe.warnings) {
    console.warn(
      `Warning: profile ${entry.profileKey} of ${entry.site} could not be asked again${entry.currency ? ` in ${entry.currency}` : ""}` +
      ` (${entry.message}); what was recorded before stays.`,
    );
  }
}

/**
 * The queries an Add-on runs with its own authority, as install, upgrade and check say them: each one as
 * the bypass it is, and a delete among them once more as a warning.
 */
function reportAddonAuthority(result: {
  addonAuthorityQueries: readonly { addonId: string; query: string; kind: string; table: string }[];
  ownerHandoverQueries: readonly { addonId: string; query: string; table: string; ownerParameter: string; ownerDuty: { ladder: string; duty: number } }[];
  warnings: readonly { message: string; addonId: string }[];
}) {
  for (const entry of result.addonAuthorityQueries) {
    console.log(
      `  ${entry.addonId}: query "${entry.query}" (${entry.kind} on ${entry.table}) bypasses the ` +
      "caller's authority and runs with the Add-on's own, whoever calls it.",
    );
  }
  for (const entry of result.ownerHandoverQueries) {
    console.log(
      `  ${entry.addonId}: query "${entry.query}" (insert on ${entry.table}) writes rows that belong to the member ` +
      `"${entry.ownerParameter}" names, for whoever holds duty ${entry.ownerDuty.duty} of ${entry.ownerDuty.ladder}.`,
    );
  }
  for (const warning of result.warnings) {
    console.warn(`  Warning: ${warning.addonId}: ${warning.message}`);
  }
}

/**
 * Creates the secrets Add-ons declare as Generated (`PhisAddonSecretFlag.Generated`) where none is stored:
 * per Site each Add-on is requested for, an `addon` one once. The keyring is asked for only when something
 * is to be generated. Names only, never a value.
 */
async function ensureGeneratedAddonSecrets(
  entries: readonly { addonId: string; manifest: PhisAddonManifestV1 }[],
  onlySite?: { id: number; key: string },
) {
  const created: ({ addonId: string } & Awaited<ReturnType<typeof ensurePhisAddonGeneratedSecrets>>[number])[] = [];
  const allSites = onlySite ? null : await listPhiCliSites(getPool());
  for (const { addonId, manifest } of entries) {
    if (!(manifest.secrets ?? []).some((secret) => (secret.flags & PhisAddonSecretFlag.Generated) !== 0)) continue;
    const sites = onlySite
      ? [onlySite]
      : (await readPhisAddonEnabledSiteIds(getPool(), addonId))
        .map((id) => allSites!.find((entry) => entry.id === id))
        .filter((entry): entry is NonNullable<typeof entry> => !!entry)
        .map((entry) => ({ id: entry.id, key: entry.key }));
    for (const secret of await ensurePhisAddonGeneratedSecrets(getPool(), manifest, sites, () => requireSecretKeyring().current)) {
      created.push({ addonId, ...secret });
    }
  }
  return created;
}

function reportGeneratedSecrets(created: readonly { addonId: string; name: string; scope: string; siteKey: string | null }[]) {
  for (const entry of created) {
    console.log(`  ${entry.addonId}: generated ${entry.name}${entry.siteKey ? ` for site ${entry.siteKey}` : ` (${entry.scope})`}`);
  }
}

function requireSecretKeyring(): PhiSecretKeyring {
  return requirePhisCliSecretKeyring(readPhiRuntimeConfigSync(configRoot));
}

/**
 * Where a secret value comes from.
 *
 * Standard input is the way that leaves nothing behind. `--value` exists because a script sometimes
 * has no other option, and it says so out loud, because an argument list is visible to every process
 * on the host and ends up in shell history.
 */
async function readSecretValue(flags: FlagMap) {
  const inline = getOptionalFlag(flags, "value");
  if (inline === "") {
    throw new Error("--value is empty, and a secret cannot be. Use phis secret del to remove one.");
  }
  if (inline) {
    console.warn("Reading a secret from --value exposes it to the process list and shell history.");
    return inline;
  }
  if (process.stdin.isTTY) {
    throw new Error("Provide the secret on standard input, or pass --value.");
  }
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.from(chunk));
  }
  const value = Buffer.concat(chunks).toString("utf8").replace(/\r?\n$/u, "");
  if (!value) {
    throw new Error("Standard input carried no secret.");
  }
  return value;
}

/**
 * The installed Add-ons as the server reads them for secret instances: an entry whose manifest this release
 * cannot read is left out, as the server keeps such an Add-on offline, rather than failing the command.
 */
function readSecretInstanceAddons() {
  const { state, invalid } = readAddonDesiredStateForChange(configRoot);
  return state.addons.filter((entry) => !invalid.some((broken) => broken.addonId === entry.addonId));
}

/** The runtime configuration as the key rotation reads and writes it. */
function secretRuntimeIo() {
  return {
    read: () => readPhiRuntimeConfigSync(configRoot),
    write: (config: Parameters<typeof writePhiRuntimeConfigSync>[0]) => writePhiRuntimeConfigSync(config, configRoot),
    path: getConfigPaths().runtime,
  };
}

/** `--secret-file -`; a terminal is refused rather than waited on. */
async function readAuthProviderSecretStdin() {
  if (process.stdin.isTTY) {
    throw new Error("Provide the secret on standard input, or with --secret-file <path>.");
  }
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** The fields of a secret instance from standard input; a terminal is refused rather than waited on. */
async function readSecretInstanceStdin() {
  if (process.stdin.isTTY) {
    throw new Error("Provide the fields as a JSON object on standard input, or with --fields-file <path>.");
  }
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString("utf8");
}

/**
 * `--input '{"...":"..."}'`, `--input @path/to.json` or `--input -` for standard input; absent is null.
 * A file is resolved against the working directory, where the operator wrote it.
 */
async function readCommandInputFlag(flags: FlagMap): Promise<unknown> {
  const raw = getOptionalFlag(flags, "input");
  if (raw === undefined) {
    return null;
  }
  let text = raw;
  if (raw === "-") {
    const chunks: Buffer[] = [];
    for await (const chunk of process.stdin) {
      chunks.push(Buffer.from(chunk));
    }
    text = Buffer.concat(chunks).toString("utf8");
  } else if (raw.startsWith("@")) {
    text = readFileSync(path.resolve(raw.slice(1)), "utf8");
  }
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new Error(`--input is not valid JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
}

async function resolveSecretIdentity(flags: FlagMap) {
  const addonId = getOptionalFlag(flags, "addon");
  const siteKey = getOptionalFlag(flags, "site");
  const name = getRequiredFlag(flags, "name");
  // The field rows of a secret instance are written with the instance, audited, never one by one.
  if (isPhisSecretInstanceFieldName(name)) {
    throw new Error(`A name starting with "i." is a field of a secret instance; use phis secret instance.`);
  }
  const site = siteKey ? await getSiteByKey(siteKey) : null;
  return {
    reference: buildPhiSecretReference({
      owner: addonId ? { kind: "addon", addonId } : { kind: "core" },
      siteKey: site ? site.key : null,
      name,
    }),
    siteId: site ? site.id : null,
  };
}

/** The manager an operator named, or undefined for the Site's own; see `resolvePhiSitePackageManager`. */
function readSiteScaffoldPackageManager(flags: FlagMap): PhiSiteScaffoldPackageManager | undefined {
  const value = getOptionalFlag(flags, "package-manager");
  if (value === undefined) return undefined;
  if ((PHI_SITE_SCAFFOLD_PACKAGE_MANAGERS as readonly string[]).includes(value)) {
    return value as PhiSiteScaffoldPackageManager;
  }
  throw new Error(`Unsupported package manager: ${value}. Use ${PHI_SITE_SCAFFOLD_PACKAGE_MANAGERS.join(", ")}.`);
}

/**
 * Core's address as the Site's server-side code reaches it.
 *
 * Given, never assumed. The phis root does not record where Core listens -- that is `PORT` and
 * `HOSTNAME` in the environment of whatever starts it -- and the address a Site uses depends on the host
 * the Site runs on and on anything placed in between, which the root cannot know either. A default here
 * was a port nothing serves on, written into the Site's config where nobody looked until it failed.
 */
/** Core's address and the internal token, for a command Core carries out in its own process. */
function readCoreAccess(flags: FlagMap, command: string): PhisCoreAccess {
  const apiBaseUrl = readApiBaseUrlFlag(flags, command);
  const internalToken = readCliMergedConfig().api?.internalToken?.trim() ?? "";
  if (!internalToken) {
    throw new Error(`Missing api.internalToken; phis ${command} is carried out by the serving instance.`);
  }
  return { apiBaseUrl, internalToken };
}

/**
 * An operator's write the serving instance carries out, posted with `api.internalToken`; `missing` ends the
 * refusal where the configuration has no token.
 */
async function postToServingInstance(flags: FlagMap, command: string, missing: string, path: string, body: unknown) {
  const mergedConfig = readCliMergedConfig();
  const apiBaseUrl = readApiBaseUrlFlag(flags, command);
  const internalToken = mergedConfig.api?.internalToken?.trim() ?? "";
  if (!internalToken) {
    throw new Error(`Missing api.internalToken; ${missing}`);
  }
  const response = await fetch(`${apiBaseUrl}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", [PHIS_TOKEN_HEADER]: internalToken },
    body: JSON.stringify(body),
  });
  const outcome = await response.json().catch(() => ({ error: "The server answered unreadably." }));
  return { response, outcome };
}

/** `--add` and `--remove` of `area modules`: one Module id per flag, a comma list inside one is split. */
function readModuleIdList(lists: Map<string, string[]>, key: string) {
  return (lists.get(key) ?? []).flatMap((value) => value.split(",")).map((value) => value.trim()).filter(Boolean);
}

/**
 * `phis site export|import`, `phis area show|modules|set|revert`, `phis theme use` (src/cli/site-transfer.mts).
 * Every one of them is carried out by Core over `--api-base-url`; `--json` prints Core's answer.
 */
async function runSiteTransferCommand(
  group: string,
  command: string | undefined,
  flags: FlagMap,
  lists: Map<string, string[]>,
  json: boolean,
) {
  const label = `${group} ${command ?? ""}`.trim();
  const siteKey = getRequiredFlag(flags, "site").toLowerCase();
  const core = readCoreAccess(flags, label);
  const printPlan = (plan: Record<string, unknown>) => {
    if (json) printJson(plan);
    else for (const line of formatPhisSiteImportPlan(plan)) console.log(line);
  };
  const runImport = async (call: Parameters<typeof importPhisSite>[1]) => {
    try {
      printPlan(await importPhisSite(core, call));
    } catch (error) {
      if (error instanceof PhisCoreAnswerError && isPhisRecordValue(error.body) && isPhisRecordValue(error.body.plan)) {
        printPlan(error.body.plan);
        process.exitCode = 1;
        return;
      }
      // Stopped part way: what stayed written is the operator's to know before anything else.
      if (error instanceof PhisCoreAnswerError && isPhisRecordValue(error.body) && Array.isArray(error.body.applied)) {
        if (json) printJson(error.body);
        else for (const line of formatPhisSiteImportFailure(error.body)) console.error(line);
        process.exitCode = 1;
        return;
      }
      throw error;
    }
  };

  if (group === "site" && command === "export") {
    const out = getRequiredFlag(flags, "out");
    const parts = readPhisPartsFlag(getOptionalFlag(flags, "parts"), PHIS_SITE_TRANSFER_DEFAULT_PARTS)!;
    const file = await exportPhisSite(core, { configRoot, siteKey, parts });
    const written = writePhisSiteTransferFile(out, file);
    const result = {
      ok: true,
      action: "site.export",
      site: siteKey,
      file: written.path,
      bytes: written.bytes,
      parts: Object.keys(file.parts),
      modulePackages: file.modulePackages.fingerprint,
      references: {
        assets: Object.keys(file.references.assets).length,
        pages: Object.keys(file.references.pages).length,
      },
    };
    if (json) printJson(result);
    else console.log(`Exported ${result.parts.join(", ")} of ${siteKey} to ${written.path} (${formatBytes(written.bytes)}).`);
    return;
  }

  if (group === "site" && command === "import") {
    const file = readPhisSiteTransferFileFrom(getRequiredFlag(flags, "file"));
    await runImport({
      configRoot,
      siteKey,
      file,
      parts: readPhisPartsFlag(getOptionalFlag(flags, "parts"), null),
      dryRun: flags.get("dry-run") === true,
      publish: flags.get("publish") === true,
      force: flags.get("force") === true,
      ignoreModuleFingerprint: flags.get("ignore-module-fingerprint") === true,
    });
    return;
  }

  if (group === "theme" && command === "use") {
    const result = await selectPhisTheme(core, { siteKey, key: getRequiredFlag(flags, "key").toLowerCase() });
    if (json) printJson(result);
    else console.log(`${siteKey} now shows Theme "${String(result.key)}" (revision ${String(result.revisionId)}).`);
    return;
  }

  const area = getRequiredFlag(flags, "area").toLowerCase();
  if (command === "show") {
    printJson(await showPhisArea(core, { configRoot, siteKey, area }));
    return;
  }

  if (command === "modules") {
    const add = readModuleIdList(lists, "add");
    const remove = readModuleIdList(lists, "remove");
    const shown = await showPhisArea(core, { configRoot, siteKey, area });
    if (add.length === 0 && remove.length === 0) {
      const runtimeModules = (shown.modules?.config.modules as { runtimeModules?: unknown } | undefined)?.runtimeModules;
      const modules = Array.isArray(runtimeModules) ? runtimeModules : [];
      if (json) printJson({ site: siteKey, area, modules });
      else if (modules.length === 0) console.log(`The ${area} Area of ${siteKey} runs no Module selection.`);
      else for (const id of modules) console.log(String(id));
      return;
    }
    const file = await exportPhisSite(core, { configRoot, siteKey, parts: ["modules"] });
    const config = editPhisAreaModules(file.parts.modules?.areas[area]?.config ?? { modules: { runtimeModules: [] } }, add, remove);
    await runImport({
      configRoot,
      siteKey,
      file: narrowPhisSiteTransferFile(file, "modules", area, config),
      parts: ["modules"],
      dryRun: false,
      publish: flags.get("publish") === true,
      force: flags.get("force") === true,
      // The file is this Site's own export: its packages are the target's.
      ignoreModuleFingerprint: false,
    });
    return;
  }

  if (command === "set") {
    const node = getRequiredFlag(flags, "node");
    let patch: unknown;
    try {
      patch = JSON.parse(getRequiredFlag(flags, "config")) as unknown;
    } catch (error) {
      throw new Error(`--config is not JSON: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (!isPhisRecordValue(patch)) throw new Error("--config is a JSON object, merged into the node's config (RFC 7396).");
    const file = await exportPhisSite(core, { configRoot, siteKey, parts: ["structure"] });
    const current = file.parts.structure?.areas[area];
    if (!current) throw new Error(`The ${area} Area of ${siteKey} has no published structure.`);
    await runImport({
      configRoot,
      siteKey,
      file: narrowPhisSiteTransferFile(file, "structure", area, patchPhisAreaNode(current.tree, node, patch)),
      parts: ["structure"],
      dryRun: flags.get("dry-run") === true,
      publish: flags.get("publish") === true,
      force: flags.get("force") === true,
      ignoreModuleFingerprint: false,
    });
    return;
  }

  if (command === "revert") {
    const revision = Number(getRequiredFlag(flags, "revision"));
    if (!Number.isSafeInteger(revision) || revision <= 0) throw new Error("--revision is a revision id.");
    const result = await revertPhisArea(core, { siteKey, area, revisionId: revision, publish: flags.get("publish") === true });
    if (json) printJson(result);
    else {
      console.log(`Restored revision ${revision} of the ${area} Area (${String(result.part)}) as revision ${String(result.revisionId)}` +
        `${result.published ? ", published" : "; publish it in the Builder or run again with --publish"}.`);
    }
    return;
  }

  throw new Error(`Unsupported area command: ${command ?? ""}. See phis --help.`);
}

/**
 * `phis site member add` and `phis site role set`: the Users page's add and role save, carried out by Core
 * with the operator as the one who acts (`src/lib/site-members.ts`). Core sends the password setup mail.
 */
async function runSiteMemberCommand(command: string, action: string | undefined, flags: FlagMap, json: boolean) {
  const siteKey = getRequiredFlag(flags, "site").toLowerCase();
  if (command === "member" && action === "add") {
    const core = readCoreAccess(flags, "site member add");
    const firstName = getOptionalFlag(flags, "first-name");
    const lastName = getOptionalFlag(flags, "last-name");
    const result = await postToCore(core, siteRoute(siteKey, "/members"), {
      email: getRequiredFlag(flags, "email"),
      ...(firstName !== undefined ? { firstName } : {}),
      ...(lastName !== undefined ? { lastName } : {}),
    }) as Record<string, unknown>;
    if (json) printJson(result);
    else if (result.linkedExistingAccount) {
      console.log(`${String(result.email)} (user ${String(result.userId)}) has an account already and is now a member of ${siteKey}.`);
    } else {
      console.log(`Added ${String(result.email)} (user ${String(result.userId)}) to ${siteKey}; ` +
        (result.setupMailSent ? "the password setup mail is on its way." : "the password setup mail could not be sent (see the server log)."));
    }
    return;
  }
  if (command === "role" && action === "set") {
    const core = readCoreAccess(flags, "site role set");
    const raw = getRequiredFlag(flags, "roles");
    const roles = raw === "none" ? [] : raw.split(",").map((role) => role.trim()).filter(Boolean);
    const result = await postToCore(core, siteRoute(siteKey, "/members/roles"), {
      user: getRequiredFlag(flags, "user"),
      roles,
    }) as Record<string, unknown>;
    if (json) printJson(result);
    else {
      const tags = (value: unknown) => (Array.isArray(value) && value.length > 0 ? value.join(", ") : "none");
      console.log(`${String(result.email)} on ${siteKey}: ${tags(result.roleTags)} (was ${tags(result.previousRoleTags)}).`);
    }
    return;
  }
  throw new Error(`Unsupported site ${command} command. See phis --help.`);
}

/** One setting as `phis addon config` prints it: name, type, value and where the value comes from. */
function formatAddonSettingView(setting: PhisAddonSettingView) {
  const source = setting.value === null
    ? setting.required ? "(required, not set) " : "(not set) "
    : setting.value === setting.default ? "(default) " : "";
  const value = `${source}${setting.value === null ? "" : String(setting.value)}`.trim();
  return [setting.name, setting.type, value, setting.description ? `-- ${setting.description}` : ""]
    .filter(Boolean).join("  ");
}

/** `--timeout <seconds>` of a command that waits for the instances, or null for `--no-wait`. */
function readConvergenceTimeout(flags: FlagMap) {
  if (flags.get("no-wait") === true) {
    if (flags.has("timeout")) throw new Error("--timeout is how long to wait; --no-wait does not wait.");
    return null;
  }
  return readSecondsFlag(flags, "timeout", 120);
}

/**
 * After `addon enable|upgrade` wrote the desired state: waits until every ready instance serves it
 * (SERVER_ADDONS.md section 17), so the reconcile that activates it globally comes after. Null where
 * `--no-wait` was given. Progress goes to standard error, never into `--json`.
 */
async function awaitAddonConvergence(timeoutSeconds: number | null, json: boolean) {
  if (timeoutSeconds === null) return null;
  const digest = readPhisDesiredAddonBuildDigest(configRoot);
  if (!json) console.error(`Waiting up to ${timeoutSeconds}s until every ready instance serves the new Add-on set ...`);
  const convergence = await waitForPhisAddonConvergence(getPool(), { digest, timeoutSeconds });
  if (!json) {
    if (convergence.converged) {
      console.error(convergence.serving.length === 0
        ? "No instance is ready; nothing serves the old Add-on set."
        : `${convergence.serving.length} ready instance(s) serve it.`);
    } else {
      console.error(`Not every instance serves it after ${timeoutSeconds}s: ` +
        `${convergence.lagging.map((entry) => entry.instanceId).join(", ")}. See phis instance list.`);
    }
  }
  return convergence;
}

function isPhisRecordValue(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function readApiBaseUrlFlag(flags: FlagMap, command: string) {
  const value = getOptionalFlag(flags, "api-base-url");
  if (!value) {
    throw new Error(
      `phis ${command} needs --api-base-url, Core's address as seen from where the request is made ` +
      "(for the Debian package http://127.0.0.1:5301 on the same host).",
    );
  }
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`--api-base-url is not a URL: ${value}`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error(`--api-base-url must be an http or https URL: ${value}`);
  }
  return value.replace(/\/+$/, "");
}

/**
 * The Site Module commands.
 *
 * `add` and `del` record what an operator installed and rewrite the projection in the same step, because
 * for a Module the generated file *is* the application -- there is no separate reconcile the way an
 * Add-on artifact needs one. `sync` exists for the case where the projection and the desired state have
 * drifted, after a scaffold or a hand edit.
 */
/**
 * What a Site needs from its server, and what it is not getting.
 *
 * A Module whose Core capability is missing deactivates itself, which is correct and silent: the feature
 * is gone and the reason is in a log nobody reads until something is reported. This turns that into a
 * command to run after an update.
 *
 * The Site is asked rather than computed, because `phi-server` does not depend on `@phis/ui` and cannot
 * know what a Site requires. It reports the running Site, not a prediction about the next one.
 */
async function runSiteCheckCommand(flags: FlagMap, json: boolean) {
  const site = await getSiteByKey(getRequiredFlag(flags, "key"));
  const mergedConfig = readCliMergedConfig();
  /*
   * The Site answers its own key only, the one its unit loads (B7): read here from the Site's source root,
   * which is where `phis init` and the rollout put it. The operator's token is not the Site's any more.
   */
  const siteRoot = getOptionalFlag(flags, "path") ?? resolveSiteSource(site, mergedConfig.sites).path;
  const token = readPhisSiteCredentialFile(siteRoot);
  const override = getOptionalFlag(flags, "url");
  const instance = resolveSiteInstances(site, mergedConfig.sites)[0];
  if (!override && !instance) {
    throw new Error(`Site ${site.key} has no instance to ask.`);
  }
  const baseUrl = override ?? `http://${instance.host}:${instance.port}`;

  const response = await fetch(`${baseUrl.replace(/\/$/, "")}/api/site/module-diagnostics`, {
    headers: { [PHIS_TOKEN_HEADER]: token, accept: "application/json" },
    cache: "no-store",
  }).catch((error: unknown) => {
    throw new Error(
      `Could not reach ${baseUrl}: ${error instanceof Error ? error.message : String(error)}`,
    );
  });

  const body = await response.json().catch(() => null) as {
    ok?: boolean;
    offeredCapabilities?: string[];
    unavailable?: Array<{
      area: string;
      moduleId: string;
      diagnosticCode: string;
      missingCapabilities: string[];
    }>;
    error?: string;
  } | null;

  if (!body || (response.status !== 200 && response.status !== 409)) {
    throw new Error(`Site ${site.key} answered ${response.status}${body?.error ? `: ${body.error}` : ""}.`);
  }

  try {
    await checkModuleMedia({
      siteKey: site.key,
      siteRoot: resolveSiteSource(site, mergedConfig.sites).path,
      packageNames: (readSiteModuleDesiredState(configRoot).sites[site.key]?.modules ?? []).map((entry) => entry.packageName),
    });
  } catch (error) {
    console.warn(`Warning: Could not locate Module media declarations for ${site.key}: ${error instanceof Error ? error.message : String(error)}. Check the Site source path, then run phis module media sync --site ${site.key}.`);
  }

  if (json) {
    printJson(body);
  } else if (body.ok) {
    console.log(
      `${site.key}: every Module has its server capabilities (${body.offeredCapabilities?.length ?? 0} offered).`,
    );
  } else {
    console.log(`${site.key}: ${body.unavailable?.length ?? 0} Module(s) deactivated.`);
    for (const entry of body.unavailable ?? []) {
      const missing = entry.missingCapabilities.join(", ") || "-";
      console.log(`  ${entry.area}/${entry.moduleId}  ${entry.diagnosticCode}  missing: ${missing}`);
    }
    console.log(`Offered: ${(body.offeredCapabilities ?? []).join(", ") || "none"}`);
  }

  if (!body.ok) {
    process.exitCode = 1;
  }
}

/**
 * What the inspection found, said once per package.
 *
 * A package that is not installed yet is reported as such rather than as sound: `phis module add` runs
 * before the package manager does, and silence there would read as a pass.
 */
/**
 * Installed packages the projection could place in no Area, because their package.json#phis declares no
 * Module. The Site refuses to build on them; this says why before the build does.
 */
function reportUnplacedSiteModulePackages(siteKey: string, packageNames: readonly string[]) {
  for (const packageName of packageNames) {
    console.log(
      `  ${packageName} declares no Module in package.json#phis, so no Area holds it. Install it, or ` +
      `fix its declaration, then run phis module sync --site ${siteKey}.`,
    );
  }
}

function reportSiteModulePackages(
  siteKey: string,
  reports: readonly PhiSiteModulePackageReport[],
) {
  if (reports.length === 0) {
    console.log(`${siteKey}: no Site Modules installed.`);
    return;
  }
  for (const report of reports) {
    if (report.root === null) {
      console.log(`  ${report.packageName}  not installed yet -- run this again after installing.`);
      continue;
    }
    if (report.issues.length === 0) {
      console.log(`  ${report.packageName}  ok`);
      continue;
    }
    console.log(`  ${report.packageName}  ${report.issues.length} issue(s)`);
    for (const issue of report.issues) {
      console.log(`    ${issue.code}  ${issue.message}`);
    }
  }
}

type PhiSiteModuleAreaUsage = {
  area: string;
  entries: SiteModuleBlockUsageRecord[];
  blocks: number;
};

/**
 * What a package still draws on this Site, Area by Area.
 *
 * Asked with the package name rather than a Module id: one package carries one product, so every
 * block any of its Modules owns begins with that name, and the declaration -- which a package that
 * has already been uninstalled no longer has -- is not needed to ask.
 */
async function readSiteModulePackageUsage(siteId: number, packageName: string) {
  const areas: PhiSiteModuleAreaUsage[] = [];
  for (const area of PHIS_CMS_AREA_KEYS) {
    const entries = await listSiteModuleBlockUsageWithDb(
      getPool(),
      siteId,
      resolvePhisCmsAreaMask(area),
      packageName,
    );
    if (entries.length > 0) {
      areas.push({
        area,
        entries,
        blocks: entries.reduce((total, entry) => total + entry.blocks, 0),
      });
    }
  }
  return { areas, blocks: areas.reduce((total, entry) => total + entry.blocks, 0) };
}

function describeSiteModuleUsageEntry(entry: SiteModuleBlockUsageRecord) {
  if (entry.kind === "area") {
    return "Area shell";
  }
  return entry.path ?? `${entry.ownerModuleId ?? "?"}:${entry.presetKey ?? "?"}`;
}

function reportSiteModulePackageUsage(areas: readonly PhiSiteModuleAreaUsage[]) {
  for (const area of areas) {
    for (const entry of area.entries) {
      console.log(`  ${area.area}  ${describeSiteModuleUsageEntry(entry)}  ${entry.blocks}`);
    }
  }
}

/**
 * `phis module media sync|list|bind`: HTTP to the running Core and files of the Site, never the database.
 *
 * The Site's directory is `--path` when given, and then nothing here touches the database at all. Without
 * it the directory is resolved as the other `module` commands resolve it, which reads the Site's row and
 * the stage's `sites` settings -- the only part of these commands that needs the database.
 */
async function runSiteModuleMediaCommand(subcommand: string | undefined, flags: FlagMap, json: boolean) {
  if (subcommand !== "sync" && subcommand !== "list" && subcommand !== "bind") {
    throw new Error("Use phis module media sync, list or bind.");
  }
  const siteKey = getRequiredFlag(flags, "site").toLowerCase();
  const explicitPath = getOptionalFlag(flags, "path");
  const siteRoot = explicitPath
    ?? resolveSiteSource(await getSiteByKey(siteKey), readCliMergedConfig().sites).path;
  if (!existsSync(path.join(siteRoot, "package.json"))) {
    throw new Error(`No Site at ${siteRoot} (no package.json). Pass --path if the Site lives elsewhere.`);
  }
  const packageNames = (readSiteModuleDesiredState(configRoot).sites[siteKey]?.modules ?? []).map((entry) => entry.packageName);

  if (subcommand === "sync") {
    const report = await syncModuleMedia({ siteKey, siteRoot, packageNames });
    if (json) {
      printJson({ ok: report.refused.length === 0, action: "module.media.sync", ...report });
    } else if (report.declared === 0) {
      console.log(`No installed package of ${siteKey} declares media.`);
    } else {
      for (const item of report.items) console.log(`  ${describeModuleMediaOutcome(item)}`);
    }
    if (report.refused.length > 0) {
      throw new Error(`${report.refused.length} Module media item(s) were refused by Core.`);
    }
    return;
  }

  if (subcommand === "list") {
    const { rows, issues } = await listModuleMedia({ siteKey, siteRoot, packageNames });
    if (json) {
      printJson({ ok: issues.length === 0, action: "module.media.list", site: siteKey, rows, issues });
    } else {
      if (rows.length === 0) console.log(`No Module media declared or stored for ${siteKey}.`);
      for (const row of rows) {
        console.log(`  ${row.kind.padEnd(6)} ${row.packageName} ${row.key}  ${row.id ?? "-"}  ${row.state}`);
      }
      for (const issue of issues) console.error(`  invalid: ${issue}`);
    }
    if (issues.length > 0) process.exitCode = 1;
    return;
  }

  const packageName = getRequiredFlag(flags, "package");
  const key = getRequiredFlag(flags, "key");
  const asset = getOptionalFlag(flags, "asset");
  const folder = getOptionalFlag(flags, "folder");
  const reset = flags.get("reset") === true;
  if ([asset, folder, reset ? "reset" : undefined].filter((value) => value !== undefined).length !== 1) {
    throw new Error("Give exactly one of --asset <id>, --folder <id> or --reset.");
  }
  const toId = (value: string, name: string) => {
    if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value)) || Number(value) <= 0) {
      throw new Error(`--${name} must be an id.`);
    }
    return Number(value);
  };
  const result = await bindModuleMedia({
    siteKey,
    siteRoot,
    packageNames,
    request: asset !== undefined
      ? { packageName, key, asset: toId(asset, "asset") }
      : folder !== undefined
        ? { packageName, key, folder: toId(folder, "folder") }
        : { packageName, key, reset: true },
  });
  if (json) {
    printJson({ ...result, action: "module.media.bind", site: siteKey, packageName, key });
  } else if (result.ok) {
    console.log(`${result.action === "bound" ? "Bound" : "Reset"} ${result.kind} ${key} of ${packageName} for ${siteKey}.`);
  }
  if (!result.ok) {
    throw new Error(result.detail);
  }
}

/**
 * `phis module products sync|list`: the products the Site's packages propose, handed to Core -- which has
 * `@phis/products` take them once per Site when a Site Admin activates the package in the Builder -- and
 * taken now as the member `--as` names. HTTP to the running Core and files of the Site, as `phis module
 * media`; the database is read only to find the Site's directory without `--path`.
 */
async function runSiteModuleProductsCommand(subcommand: string | undefined, flags: FlagMap, json: boolean) {
  if (subcommand !== "sync" && subcommand !== "list") {
    throw new Error("Use phis module products sync or list.");
  }
  const siteKey = getRequiredFlag(flags, "site").toLowerCase();
  const explicitPath = getOptionalFlag(flags, "path");
  const siteRoot = explicitPath
    ?? resolveSiteSource(await getSiteByKey(siteKey), readCliMergedConfig().sites).path;
  if (!existsSync(path.join(siteRoot, "package.json"))) {
    throw new Error(`No Site at ${siteRoot} (no package.json). Pass --path if the Site lives elsewhere.`);
  }
  const packageNames = (readSiteModuleDesiredState(configRoot).sites[siteKey]?.modules ?? []).map((entry) => entry.packageName);

  if (subcommand === "list") {
    const { rows, issues } = await listModuleProducts({ siteKey, siteRoot, packageNames });
    if (json) {
      printJson({ ok: issues.length === 0, action: "module.products.list", site: siteKey, rows, issues });
    } else {
      if (rows.length === 0) console.log(`No product proposed or taken for ${siteKey}.`);
      for (const row of rows) console.log(`  ${describeModuleProductListRow(row)}`);
      for (const issue of issues) console.error(`  invalid: ${issue}`);
    }
    if (issues.length > 0) process.exitCode = 1;
    return;
  }

  const report = await syncModuleProducts({
    siteKey, siteRoot, packageNames, as: getOptionalFlag(flags, "as"),
    operatorToken: readCliMergedConfig().api?.internalToken?.trim() || undefined,
  });
  if (json) {
    printJson({ ok: report.refused.length === 0, action: "module.products.sync", ...report });
  } else if (report.proposed === 0) {
    console.log(`No installed package of ${siteKey} proposes products.`);
  } else {
    for (const item of report.items) console.log(`  ${describeModuleProductOutcome(item)}`);
  }
  if (report.refused.length > 0) {
    throw new Error(`${PHIS_SITE_PACKAGE_PRODUCT_SUPPLIER.addonId} refused ${report.refused.length} proposed product(s).`);
  }
}

function describeModuleProductListRow(row: ModuleProductListRow) {
  return `${row.state.padEnd(18)} ${row.packageName} ${row.key}  ${PHIS_SITE_PACKAGE_PRODUCT_SUPPLIER.addonId}:${row.productKey}${row.why ? ` -- ${row.why}` : ""}`;
}

/**
 * What `phis module check` says of the proposals: each one taken (and as what) or waiting, and why it
 * waits -- not handed to Core, waiting for the Builder's activation, or what the last attempt there
 * answered (the admin who activated it may not keep products, say). Waiting fails nothing -- a Site
 * without `@phis/products`, or one nobody activated yet, is a state.
 */
async function readSiteModuleProductCheck(siteId: number, siteKey: string, siteRoot: string, packageNames: readonly string[]) {
  const packages = readModuleProductPackages(siteRoot, packageNames).filter((entry) => entry.proposals.length > 0);
  if (packages.length === 0) return { rows: [] as ModuleProductListRow[], waitingReason: null as string | null };
  const pool = getPool();
  const supplier = PHIS_SITE_PACKAGE_PRODUCT_SUPPLIER.addonId;
  const enabled = (await readPhisAddonSiteStates(pool, supplier)).some((state) => state.siteId === siteId && state.requestedEnabled);
  const stored = (await listSiteModuleProductProposals(pool, siteId))
    .map(({ packageName, key, waitingReason, waitingDetail }) => ({ packageName, key, waitingReason, waitingDetail }));
  const rows = describeModuleProductStates(packages, await listSiteModuleProducts(pool, siteId), stored);
  return {
    rows,
    waitingReason: enabled
      ? `activate the package in the Builder as a Site Admin who keeps products, or run phis module products sync --site ${siteKey} --as <member who keeps products>`
      : `${supplier} is not enabled for ${siteKey} (phis addon site --addon ${supplier} --site ${siteKey} --enable), then activate or sync`,
  };
}

async function runSiteModuleCommand(command: string, remaining: readonly string[], flags: FlagMap, json: boolean) {
  if (command === "media") {
    await runSiteModuleMediaCommand(remaining[0], flags, json);
    return;
  }
  if (command === "products") {
    await runSiteModuleProductsCommand(remaining[0], flags, json);
    return;
  }
  const requireFlag = (key: string) => {
    const value = getOptionalFlag(flags, key);
    if (!value) {
      throw new Error(`Missing --${key}.`);
    }
    return value;
  };

  if (command === "list") {
    const siteKey = getOptionalFlag(flags, "site");
    const state = readSiteModuleDesiredState(configRoot);
    const rows = siteKey
      ? [[siteKey, state.sites[siteKey]?.modules ?? []] as const]
      : Object.entries(state.sites).map(([key, site]) => [key, site.modules] as const);
    if (json) {
      printJson(Object.fromEntries(rows));
      return;
    }
    if (rows.length === 0) {
      console.log("No Site Modules installed.");
      return;
    }
    for (const [key, modules] of rows) {
      console.log(`${key}: ${modules.length === 0 ? "none" : ""}`);
      for (const entry of modules) {
        console.log(`  ${entry.packageName}  origin=${entry.origin}${entry.spec ? `  spec=${entry.spec}` : ""}`);
      }
    }
    return;
  }

  const site = await getSiteByKey(requireFlag("site"));
  const mergedConfig = readCliMergedConfig();
  const siteRoot = getOptionalFlag(flags, "path") ?? resolveSiteSource(site, mergedConfig.sites).path;
  const state = readSiteModuleDesiredState(configRoot);
  const current = state.sites[site.key]?.modules ?? [];

  /*
   * Every command below reads or writes the Site's files. A Site root that is not there reads as "no
   * package installed" to `check`, and `add`, `del` and `sync` would write the projection into a
   * directory that is nobody's Site -- recorded as installed, and in no build.
   */
  if (!existsSync(path.join(siteRoot, "package.json"))) {
    throw new Error(`No Site at ${siteRoot} (no package.json). Pass --path if the Site lives elsewhere.`);
  }

  if (command === "check") {
    const only = getOptionalFlag(flags, "package");
    const targets = only ? current.filter((entry) => entry.packageName === only) : current;
    if (only && targets.length === 0) {
      throw new Error(`${only} is not installed for site ${site.key}.`);
    }
    const reports = targets.map((entry) => inspectSiteModulePackage(siteRoot, entry.packageName));
    const products = await readSiteModuleProductCheck(site.id, site.key, siteRoot, targets.map((entry) => entry.packageName));
    if (json) {
      printJson({ site: site.key, root: siteRoot, reports, products });
    } else {
      reportSiteModulePackages(site.key, reports);
      if (products.rows.length > 0) {
        console.log("  proposed products:");
        for (const row of products.rows) console.log(`    ${describeModuleProductListRow(row)}`);
        if (products.rows.some((row) => row.state === "waiting")) console.log(`    waiting: ${products.waitingReason}`);
      }
    }
    if (reports.some((report) => report.issues.length > 0)) {
      process.exitCode = 1;
    }
    return;
  }

  if (command === "sync") {
    const result = writeSiteModuleProjection(siteRoot, current);
    if (json) {
      printJson({ site: site.key, root: siteRoot, ...result });
    } else {
      console.log(
        `Wrote the projection for ${site.key} (${result.moduleCount} Module(s), ` +
        `${result.fontPackages.length} with typefaces); rebuild the Site.`,
      );
      reportUnplacedSiteModulePackages(site.key, result.unplacedPackages);
    }
    return;
  }

  if (command === "add") {
    const packageName = requireFlag("package");
    const spec = getOptionalFlag(flags, "spec");
    if (current.some((entry) => entry.packageName === packageName)) {
      throw new Error(`${packageName} is already installed for site ${site.key}.`);
    }
    // A spec means the package is written into the Site's dependencies; without one it has to be
    // resolvable already. Nothing is fetched here either way.
    const entry: PhiSiteModuleEntry = {
      packageName,
      origin: spec ? "resolved" : "local",
      ...(spec ? { spec } : {}),
    };
    state.sites[site.key] = { modules: [...current, entry] };
    if (spec) {
      addSiteModuleDependency(siteRoot, packageName, spec);
    }
    writeSiteModuleDesiredState(configRoot, state);
    const result = writeSiteModuleProjection(siteRoot, state.sites[site.key].modules);
    const report = inspectSiteModulePackage(siteRoot, packageName);
    if (report.root !== null) {
      await syncModuleMediaWithWarnings({ siteKey: site.key, siteRoot, packageNames: [packageName] });
    }
    if (json) {
      printJson({ site: site.key, root: siteRoot, added: entry, report, ...result });
    } else {
      console.log(
        `Installed ${packageName} for ${site.key}. Install dependencies and rebuild the Site; then activate the Module for an Area in the Builder.`,
      );
      if (report.root === null) {
        /*
         * Which Areas the package serves, and whether it ships typefaces, is read from the package
         * itself, which is not there yet. Projected without either, the Site would refuse to build --
         * the Server half names a Module no Area is placed for -- and that is the intended answer, but
         * the remedy belongs here.
         */
        console.log(
          `  Then run phis module sync --site ${site.key}, so the package's Areas and a ./fonts ` +
          "boundary reach the projection.",
        );
      } else {
        reportUnplacedSiteModulePackages(site.key, result.unplacedPackages);
      }
      reportSiteModulePackages(site.key, [report]);
    }
    if (report.issues.length > 0) {
      process.exitCode = 1;
    }
    return;
  }

  if (command === "del") {
    const packageName = requireFlag("package");
    if (!current.some((entry) => entry.packageName === packageName)) {
      throw new Error(`${packageName} is not installed for site ${site.key}.`);
    }
    /*
     * The same question the Builder asks before switching a Module off, asked here because this is
     * the harsher half of it: a Module switched off can be switched back on, a package taken out of
     * the build cannot until it is put back. The blocks are not deleted either way -- they stay in
     * their pages and stop being drawn -- and that is exactly what nobody would notice happening.
     */
    const usage = await readSiteModulePackageUsage(site.id, packageName);
    const forced = flags.get("force") === true;
    if (usage.blocks > 0 && !forced) {
      if (json) {
        printJson({
          site: site.key,
          package: packageName,
          removed: null,
          blocks: usage.blocks,
          usage: usage.areas,
          error: "Module blocks are in use on published pages.",
        });
        process.exitCode = 1;
        return;
      }
      console.log(
        `${packageName} draws ${usage.blocks} block(s) on published pages of ${site.key}:`,
      );
      reportSiteModulePackageUsage(usage.areas);
      throw new Error(
        "Removing the package stops all of them being drawn. Switch the Module off in the Builder " +
        "first, or pass --force to carry it out.",
      );
    }
    state.sites[site.key] = {
      modules: current.filter((entry) => entry.packageName !== packageName),
    };
    const removedDependency = removeSiteModuleDependency(siteRoot, packageName);
    writeSiteModuleDesiredState(configRoot, state);
    const result = writeSiteModuleProjection(siteRoot, state.sites[site.key].modules);
    if (json) {
      printJson({
        site: site.key,
        root: siteRoot,
        removed: packageName,
        removedDependency,
        blocks: usage.blocks,
        usage: usage.areas,
        ...result,
      });
    } else {
      console.log(`Removed ${packageName} from ${site.key}; rebuild the Site.`);
      if (usage.blocks > 0) {
        console.log(`  ${usage.blocks} block(s) stop being drawn:`);
        reportSiteModulePackageUsage(usage.areas);
      }
    }
    return;
  }

  throw new Error(`Unknown module command: ${command}`);
}

/**
 * Bringing the Core schema up to the release this checkout is.
 *
 * Runs as the serving role, which is what bootstrap does and what makes the tables the serving role's.
 * Repeating it is free: the script has always been `CREATE TABLE IF NOT EXISTS` throughout.
 */
async function runCoreSchemaCommand(
  command: string,
  json: boolean,
  schemaDropConfirmed = false,
) {
  const database = readCliMergedConfig().database;
  const uri = database?.uri?.trim();
  if (!uri) {
    throw new Error(
      `Missing database.uri in ${getConfigPaths().runtime}. The Core schema belongs to the serving ` +
      `role, so it is applied with the serving connection and not the migration one.`,
    );
  }
  const appRoot = getPhiAppRoot();

  if (command === "check") {
    const result = await checkPhiCoreSchema({ appRoot, uri });
    if (json) {
      printJson(result);
    } else if (result.missing.length === 0) {
      /*
       * What was compared, rather than a verdict the comparison cannot support.
       *
       * This reads `CREATE TABLE` lines and asks `pg_tables`, so it is blind to every column,
       * constraint and index the script also nurses along. "Current" was therefore a clean bill of
       * health for an installation missing a column a release had added -- exactly the case this
       * command exists to catch.
       */
      console.log(`All ${result.declared} declared table(s) are present.`);
      console.log("Table names only -- columns, constraints and indexes are not compared.");
      for (const extension of result.missingExtensions) {
        console.log(`  extension ${extension} is not installed.`);
      }
    } else {
      console.log(`${result.missing.length} of ${result.declared} table(s) missing:`);
      for (const table of result.missing) {
        console.log(`  ${table}`);
      }
      console.log("Run phis schema apply.");
    }
    if (result.missing.length > 0) {
      process.exitCode = 1;
    }
    return;
  }

  if (command === "apply") {
    const result = await applyPhiCoreSchema({
      appRoot,
      uri,
      migrationRole: readPhiMigrationRoleName(database?.migrationUri),
    });
    if (json) {
      printJson(result);
      return;
    }
    /*
     * The script ran; saying so is the part that is always true.
     *
     * "Already current" was said on a run that had just added a column, because the sentence was built
     * from the table list and the script reaches much further than that. What it created in tables is
     * worth naming; what it found in place is the server's own count and says the rest.
     */
    console.log(
      result.created.length === 0
        ? `Applied the schema script; no table was missing (${result.declared} declared).`
        : `Applied the schema script; created ${result.created.length} table(s): ${result.created.join(", ")}.`,
    );
    if (result.alreadyPresent) {
      console.log(`${result.alreadyPresent} object(s) were already in place and were left as they are.`);
    }
    if (result.grantedTo) {
      console.log(`Re-granted REFERENCES on the Core reference tables to ${result.grantedTo}.`);
    }
    return;
  }

  if (command === "drop") {
    const migrationUri = database?.migrationUri?.trim() || null;
    // The dry run only reads, with the serving connection, so it is available before the migration role is.
    if (schemaDropConfirmed && !migrationUri) {
      throw new Error(
        `Missing database.migrationUri in ${getConfigPaths().runtime}. Add-on schemas belong to the ` +
        "migration role, so dropping them needs that connection and not the serving one.",
      );
    }
    const result = await dropPhiCoreSchema({
      uri,
      migrationUri,
      confirmed: schemaDropConfirmed,
    });
    if (json) {
      printJson({ ok: true, action: "schema.drop", ...result });
      return;
    }
    if (!result.dropped) {
      console.log("Would drop, in this order:");
      for (const entry of result.addonSchemas) {
        console.log(`  ${entry.schemaName}  (${entry.addonId})`);
      }
      console.log(`  ${result.coreSchema}`);
      console.log("Nothing was dropped. Pass --force to carry it out.");
      return;
    }
    for (const entry of result.addonSchemas) {
      console.log(`Dropped ${entry.schemaName} (${entry.addonId}).`);
    }
    console.log(`Dropped ${result.coreSchema}. Run phis schema apply to rebuild.`);
    return;
  }

  throw new Error(`Unknown schema command: ${command}. Use check, apply or drop.`);
}

/**
 * Creating the database everything else here assumes, and recording how to reach it.
 *
 * The step before `schema apply`, and until now the only one an operator ran by hand: four statements out of
 * `docs/INSTALL.md`, with the two roles and the grant that are easy to get subtly wrong. What arrives from
 * the flags is an administrative connection; what is written back are two connection strings, and nothing
 * about either is guessed.
 *
 * `--force` guards the configuration rather than the database. Creating is idempotent and says what it
 * found, but a role that already exists has its password set -- there is no reading one back -- so a second
 * run would hand a running server a connection string it is not using. Refusing unless asked is the
 * difference between repeating a bootstrap and breaking an installation.
 */
async function runDatabaseBootstrapCommand(flags: FlagMap, json: boolean) {
  const paths = getConfigPaths();
  const runtime = readPhiRuntimeConfigSync(configRoot);
  const force = flags.get("force") === true;
  if (runtime.database?.uri?.trim() && !force) {
    throw new Error(
      `${paths.runtime} already names a database. Bootstrapping again would set the roles' passwords `
        + "and write connection strings the running server is not using. Pass --force to replace them.",
    );
  }

  // Both are handed on as given: the bootstrap refuses neither and both, before it connects anywhere.
  const result = await bootstrapPhiDatabase({
    adminUri: getOptionalFlag(flags, "admin-uri") ?? "",
    local: flags.get("local") === true,
    name: getOptionalFlag(flags, "name"),
    database: getOptionalFlag(flags, "database"),
    servingRole: getOptionalFlag(flags, "role"),
    migrationRole: getOptionalFlag(flags, "migration-role"),
    password: getOptionalFlag(flags, "password"),
    migrationPassword: getOptionalFlag(flags, "migration-password"),
  });

  writePhiRuntimeConfigSync({
    ...runtime,
    database: { ...runtime.database, uri: result.uri, migrationUri: result.migrationUri },
  }, configRoot);

  if (json) {
    /*
     * The two URIs carry the passwords this run set, so they are not in the result. What a caller
     * automating this needs is where they went and what was found rather than made; the file is the one
     * place they exist.
     */
    printJson({
      ok: true,
      action: "db.bootstrap",
      database: result.databaseName,
      servingRole: result.servingRole,
      migrationRole: result.migrationRole,
      existing: result.existing,
      runtimeConfig: paths.runtime,
    });
    return;
  }

  const verb = (existed: boolean) => (existed ? "took over" : "created");
  console.log(`${verb(result.existing.database)} database ${result.databaseName}`);
  console.log(`${verb(result.existing.servingRole)} serving role ${result.servingRole}, which owns phis`);
  console.log(
    `${verb(result.existing.migrationRole)} migration role ${result.migrationRole}, `
      + "which owns the Add-on schemas",
  );
  console.log(`Wrote database.uri and database.migrationUri to ${paths.runtime}.`);
  /*
   * Said rather than done, because doing it is the one thing this command must not get wrong. Run as root
   * against a remote database -- the ordinary case, since the administrative connection is root's -- the
   * file it just wrote belongs to root, and the server runs as somebody else and would stop reading its own
   * configuration. `docs/INSTALL.md` states the mode and the owner it wants; the operator is the one who
   * knows which account that is here.
   */
  console.log(
    "It holds two passwords: check that it is mode 0600 and owned by the account the server runs as.",
  );
  console.log("Next: phis schema apply");
}

/**
 * The database and both roles this stage's configuration names, as `db bootstrap` made them.
 *
 * Names come from `database.uri` and `database.migrationUri` and may be given outright for a stage whose
 * configuration is gone. The connection strings stay in the file: a dropped database is a fact about the
 * cluster, and the file is the stage's, which `stage remove` takes away as a whole.
 */
function resolveStageDatabaseNames(flags: FlagMap) {
  const runtime = readPhiRuntimeConfigSync(configRoot);
  const recorded = readPhiDatabaseNamesFromUris(runtime.database?.uri, runtime.database?.migrationUri);
  const databaseName = getOptionalFlag(flags, "database") ?? recorded.databaseName;
  const roles = [
    getOptionalFlag(flags, "role") ?? recorded.servingRole,
    getOptionalFlag(flags, "migration-role") ?? recorded.migrationRole,
  ].filter((role): role is string => Boolean(role));
  if (!databaseName) {
    throw new Error(`${getConfigPaths().runtime} names no database; give it with --database.`);
  }
  return { databaseName, roles };
}

async function runDatabaseDropCommand(flags: FlagMap, json: boolean) {
  const names = resolveStageDatabaseNames(flags);
  const result = await dropPhiDatabase({
    adminUri: getOptionalFlag(flags, "admin-uri") ?? "",
    local: flags.get("local") === true,
    ...names,
    confirmed: flags.get("force") === true,
  });
  if (json) {
    printJson({ ok: true, action: "db.drop", ...result });
    return;
  }
  printDatabaseDrop(result);
  if (!result.dropped) {
    console.log("Nothing was dropped. Pass --force to carry it out.");
  }
}

function printDatabaseDrop(result: Awaited<ReturnType<typeof dropPhiDatabase>>) {
  const verb = result.dropped ? "Dropped" : "Would drop";
  console.log(result.found.database
    ? `${verb} database ${result.databaseName}, every schema in it included.`
    : `Database ${result.databaseName} does not exist.`);
  for (const role of result.roles) {
    console.log(result.found.roles.includes(role) ? `${verb} role ${role}.` : `Role ${role} does not exist.`);
  }
}

/**
 * One stage off this host: its service, database and roles, recorded proxy and certificate, and directory.
 *
 * In that order, because each step leaves the next something to work with: the service stops before its
 * database goes, the database is dropped while its names can still be read from the configuration, and the
 * directory, which holds that configuration and every secret, goes last -- after `--backup` has written them
 * away, if asked. What phis did not make is listed and left. Without `--force` nothing is changed.
 */
async function runStageRemoveCommand(flags: FlagMap, json: boolean) {
  const stage = resolvePhiStageName(configRoot);
  const unit = resolvePhiStageUnit(configRoot);
  if (!stage || !unit) {
    throw new Error(`${configRoot} is not a stage under ${PHI_STAGES_ROOT}; pass --root ${path.join(PHI_STAGES_ROOT, "<stage>")}.`);
  }
  const confirmed = flags.get("force") === true;
  const keepDatabase = flags.get("keep-database") === true;
  const local = flags.get("local-db") === true;
  const adminUri = getOptionalFlag(flags, "admin-uri") ?? "";
  if (!keepDatabase && !local && !adminUri) {
    throw new Error("Say how to reach the database to drop: --local-db, --admin-uri <uri>, or --keep-database.");
  }
  const keepProxy = flags.get("keep-proxy") === true;
  const backup = getOptionalFlag(flags, "backup") ?? null;

  const record = readPhiServerProxyRecord(configRoot);
  const proxyPlan = record && !keepProxy ? planPhiServerProxyRemoval(record) : null;
  const leftovers = findPhiStageProxyLeftovers({
    root: configRoot,
    recordedPaths: record ? [record.path] : [],
    domain: record?.domain ?? null,
    recordedCertificate: record?.certificate ?? null,
  });
  const database = keepDatabase ? null : await dropPhiDatabase({
    adminUri,
    local,
    ...resolveStageDatabaseNames(flags),
    confirmed: false,
  });
  const otherStages = listPhiOtherStages(stage);
  // Read now: the configuration that names them goes with the stage directory.
  const sharedDirectories = listPhiStageSharedDirectories(
    listPhiConfiguredDirectories(readCliMergedConfig()),
    configRoot,
  );

  const report = {
    stage,
    unit,
    root: configRoot,
    backup,
    database: database ? { name: database.databaseName, roles: database.roles, found: database.found } : null,
    proxy: proxyPlan
      ? {
          path: proxyPlan.record.path,
          file: proxyPlan.fileState,
          enabled: proxyPlan.enabled,
          modules: proxyPlan.modules,
          acmeWebroot: proxyPlan.acmeWebroot,
          certificate: proxyPlan.certificate,
        }
      : null,
    proxyRecorded: record !== null,
    leftovers,
    otherStages,
    sharedDirectories,
  };

  if (!confirmed) {
    if (json) {
      printJson({ ok: true, action: "stage.remove", removed: false, ...report });
      return;
    }
    console.log(`Would remove stage ${stage}:`);
    if (backup) console.log(`  back up config/ and .env of ${configRoot} to ${backup}`);
    console.log(`  stop and disable ${unit}`);
    if (database) {
      console.log(`  drop database ${database.databaseName}${database.found.database ? "" : " (not there)"}`);
      console.log(`  drop roles ${database.roles.join(", ") || "(none named)"}`);
    } else {
      console.log("  keep the database (--keep-database)");
    }
    if (proxyPlan) {
      if (proxyPlan.enabled) console.log(`  disable ${proxyPlan.record.enabledPath}`);
      console.log(proxyPlan.fileState === "changed"
        ? `  keep ${proxyPlan.record.path}, changed since PhiS wrote it`
        : proxyPlan.fileState === "unchanged" ? `  remove ${proxyPlan.record.path}` : `  ${proxyPlan.record.path} is gone already`);
      if (proxyPlan.modules.length) console.log(`  switch off ${proxyPlan.modules.join(" ")}, which PhiS switched on`);
      if (proxyPlan.acmeWebroot) console.log(`  remove ${proxyPlan.acmeWebroot}`);
      if (proxyPlan.certificate) {
        console.log(flags.get("keep-certificate") === true
          ? `  keep certificate ${proxyPlan.certificate} (--keep-certificate)`
          : `  delete certificate ${proxyPlan.certificate} and its renewal`);
      }
    } else if (keepProxy) {
      console.log("  keep the web server configuration (--keep-proxy)");
    } else {
      console.log("  no proxy record in this stage: phis proxy wrote nothing here that it knows of");
    }
    console.log(`  remove ${configRoot}`);
    printStageLeftovers(leftovers, otherStages, sharedDirectories);
    console.log("Nothing was changed. Pass --force to carry it out.");
    return;
  }

  const done: string[] = [];
  if (backup) {
    const archive = archivePhiStageConfig(configRoot, backup);
    done.push(`backed up ${archive.entries.join(" and ")} to ${archive.path}`);
  }
  const unitState = stopPhiStageUnit({ stage, root: configRoot, name: unit });
  done.push(unitState.active || unitState.enabled
    ? `${[unitState.active ? "stopped" : null, unitState.enabled ? "disabled" : null].filter(Boolean).join(" and ")} ${unit}`
    : `${unit} was neither running nor enabled`);
  if (database) {
    const dropped = await dropPhiDatabase({ adminUri, local, ...resolveStageDatabaseNames(flags), confirmed: true });
    if (dropped.found.database) done.push(`dropped database ${dropped.databaseName}`);
    if (dropped.found.roles.length) done.push(`dropped roles ${dropped.found.roles.join(", ")}`);
  }
  const proxySteps = proxyPlan
    ? removePhiServerProxyConfig(proxyPlan, { keepCertificate: flags.get("keep-certificate") === true })
    : [];
  removePhiStageDirectory(configRoot);
  done.push(`removed ${configRoot}`);

  if (json) {
    printJson({ ok: true, action: "stage.remove", removed: true, ...report, done, proxySteps });
    return;
  }
  for (const line of done.slice(0, -1)) console.log(line);
  for (const entry of proxySteps) console.log(entry.note ? `${entry.action} (${entry.note})` : entry.action);
  console.log(done.at(-1));
  printStageLeftovers(leftovers, otherStages, sharedDirectories);
}

function printStageLeftovers(
  leftovers: ReturnType<typeof findPhiStageProxyLeftovers>,
  otherStages: readonly string[],
  sharedDirectories: ReturnType<typeof listPhiStageSharedDirectories>,
) {
  if (sharedDirectories.length) {
    console.log("Made by phis install, shared by every stage that names them, and left in place:");
    for (const directory of sharedDirectories) {
      console.log(`  ${directory.path} (${directory.setting}, ${directory.empty ? "empty" : "not empty"})`);
    }
    if (!otherStages.length) {
      console.log(`  With no stage left, remove them by hand once their content is not needed: rm -r ${sharedDirectories.map((directory) => directory.path).join(" ")}`);
    }
  }
  if (leftovers.files.length || leftovers.certificates.length) {
    console.log("Found, not made by PhiS, and left in place -- remove them if they were this stage's:");
    for (const file of leftovers.files) console.log(`  ${file}`);
    for (const certificate of leftovers.certificates) console.log(`  certificate ${certificate} (certbot delete --cert-name ${certificate})`);
  }
  if (otherStages.length) {
    console.log(`Other stages on this host: ${otherStages.join(", ")}.`);
  } else {
    console.log(process.platform === "win32"
      ? "No stage is left on this host. To remove PhiS entirely, uninstall it in the Windows settings."
      : "No stage is left on this host. To remove PhiS entirely: apt purge phis, then deluser phis and delgroup phis.");
  }
}

/** A site key as the commands on a Site's host take it, with no Site row to look it up in. */
function readSiteHostKey(value: string) {
  const siteKey = value.trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9-]*$/u.test(siteKey)) throw new Error(`Not a site key: ${value}.`);
  return siteKey;
}

/**
 * `--as` takes a Module's product proposals as a member, which is the operator's: with `api.internalToken`
 * from `phis-runtime.json`. A Site's own account cannot read that file, and is told so rather than
 * handed on without the token.
 */
function readOperatorTokenForAs(command: string) {
  let token: string | undefined;
  try {
    token = readCliRuntimeConfig().api?.internalToken?.trim() || undefined;
  } catch (error) {
    throw new Error(
      `phis ${command} --as acts as a member, which is the operator's: it reads api.internalToken from `
        + `${resolvePhiConfigPaths(configRoot).runtime}. ${(error as Error).message} `
        + `Run it without --as as the Site's account, then phis module products sync --site <key> --as <member> as the operator.`,
      { cause: error },
    );
  }
  if (!token) throw new Error(`phis ${command} --as acts as a member, which is the operator's: it needs api.internalToken.`);
  return token;
}

async function runSiteScaffoldCommand(
  mode: "init" | "reconcile" | "update",
  siteKeyInput: string | undefined,
  flags: FlagMap,
  json: boolean,
) {
  if (!siteKeyInput?.trim()) throw new Error(`Missing site key for phis ${mode}.`);
  /*
   * `init` registers the Site's key with the Core and writes its address, so it reads the Site's row and is
   * the operator's. `reconcile` and `update` need of the Site its key alone, from which the configuration
   * gives every path, the way `phis site static` takes it: no database, so a Site's own account runs them.
   */
  const siteRecord = mode === "init" ? await getSiteByKey(siteKeyInput) : null;
  const site = siteRecord ?? { key: readSiteHostKey(siteKeyInput) };
  const mergedConfig = mode === "init" ? readCliMergedConfig() : readCliSiteHostConfig(json);
  const root = getOptionalFlag(flags, "path") ?? resolveSiteSourcePath(site, mergedConfig.sites);
  // Before anything is built: `--as` needs the operator's token, which a Site's own account cannot read.
  const operatorToken = mode === "update" && getOptionalFlag(flags, "as") !== undefined
    ? readOperatorTokenForAs("update")
    : undefined;
  // Before anything is written or built, what would otherwise stop the update after the build: root, no
  // flock(1), an instance link of the Site on this host that leads to no release.
  if (mode === "update") await checkPhisSiteStaticPoolBeforeBuild(site, mergedConfig.sites);
  let runtime: PhiSiteScaffoldRuntime | undefined;
  // Before the scaffold, which writes under sites.sourcePathRoot unless --path names somewhere else.
  const directoryProblems = mode === "init"
    ? describePhiConfiguredDirectoryProblems(ensurePhiStageDirectories(configRoot))
    : [];
  if (siteRecord) {
    const apiBaseUrl = readApiBaseUrlFlag(flags, "init");
    runtime = { publicBaseUrl: siteRecord.publicBaseUrl ?? `https://${siteRecord.hostname}`, apiBaseUrl };
  }
  // The pins come from `@phis/ui`, never from this CLI: the newest of the Server's line and the versions it
  // states it was tested with, both from the registry at runtime (src/lib/site-versions.mts).
  const siteVersions = await resolvePhiSiteScaffoldVersions({
    serverVersion: packageJson.version,
    siteRoot: path.resolve(root),
    mode: mode === "init" ? "init" : "reconcile",
  });
  // Only `init` pins everything; a reconcile's versions reach a dependency the Site lacks, and none is usual.
  if (!json && mode === "init") {
    console.log(`Site versions: @phis/ui ${siteVersions.uiVersion} and the versions it was tested with, from the npm registry.`);
  }
  const result = await reconcilePhiSiteScaffold(root, {
    siteKey: site.key,
    packageManager: readSiteScaffoldPackageManager(flags),
    packageVersions: flattenPhiSiteVersions(siteVersions),
    runtime,
  }, mode === "init" ? "init" : "reconcile");
  /*
   * The Site's own transport key, never the operator's token: issued here into `config/phis-site-credential`
   * (0600, the Site's account, ignored by git), which the Site's unit loads as its credential
   * (`phis site config systemd`).
   */
  const credential = siteRecord
    ? await (async () => {
      const configDirectory = statSync(path.join(result.root, "config"));
      const issued = await issueSiteCredentialIntoFile(
        siteRecord,
        "phis init",
        path.join(result.root, PHIS_SITE_CREDENTIAL_FILE),
        { uid: configDirectory.uid, gid: configDirectory.gid },
      );
      return { id: issued.credential.id, file: issued.file };
    })()
    : null;
  const manager = result.packageManager;
  const shouldInstall = mode === "update" || flags.get("install") === true;
  if (shouldInstall) {
    await runPhiSitePackageCommand(result.root, manager, resolvePhiSiteInstallArgs(manager, false));
  }
  // One key for every build of the Site, so its releases share Server Action ids and encrypted arguments.
  const serverActionsKey = mode === "update" ? ensurePhisSiteServerActionsKey(result.root) : null;
  // The installed packages declare media and products; media failures warn without blocking the build.
  const updated = mode === "update" ? await runSiteUpdateAfterInstall({
    siteKey: site.key,
    siteRoot: result.root,
    packageNames: (readSiteModuleDesiredState(configRoot).sites[site.key]?.modules ?? []).map((entry) => entry.packageName),
    manager,
    as: getOptionalFlag(flags, "as"),
    operatorToken,
    serverActionsKey: serverActionsKey!.key,
    json,
  }) : null;
  const moduleMedia = updated?.moduleMedia ?? null;
  const moduleProducts = updated?.moduleProducts ?? null;
  const release = updated?.release ?? null;
  // The web server sends /_next/static/ from the pool, so the release's files are there before it runs.
  const staticPool = release ? await syncPhisSiteStaticPool(site, mergedConfig.sites, [release.path]) : null;
  // The release links to this file rather than carrying it, so a release built without it starts and fails.
  const runtimeConfigMissing = mode === "update" && !existsSync(path.join(result.root, "config", "site-runtime.json"));
  if (json) {
    printJson({
      ok: true,
      action: `site.${mode}`,
      installed: shouldInstall,
      built: mode === "update",
      siteVersions,
      moduleMedia,
      moduleProducts,
      release,
      staticPool,
      serverActionsKey: serverActionsKey ? { file: serverActionsKey.file, created: serverActionsKey.created } : null,
      runtimeConfigMissing,
      directoryProblems,
      credential,
      ...result,
    });
    return;
  }
  const changed = result.changes.filter((entry) => entry.action !== "unchanged");
  console.log(`${mode === "init" ? "Initialized" : mode === "update" ? `Updated and built release ${release?.releaseId}` : "Reconciled"} ${site.key} at ${result.root} with ${manager}; ${changed.length} file(s) changed.`);
  printDirectoryProblems(directoryProblems);
  if (credential) {
    console.log(`  The Site's key ${credential.id} is in ${credential.file}; its unit loads it (phis site config systemd).`);
  }
  if (serverActionsKey?.created) {
    console.log(`  Made the Site's Server Actions key in ${serverActionsKey.file}; every later build uses it.`);
  }
  if (staticPool) {
    console.log(
      `  Static pool ${staticPool.pool}: release ${release!.releaseId} added, ${staticPool.kept.length} release(s) kept, `
        + `${staticPool.removedFiles} file(s) of ${staticPool.removedReleases.length} older release(s) removed.`,
    );
  }
  if (runtimeConfigMissing) {
    console.log(
      `  note: ${path.join(result.root, "config", "site-runtime.json")} does not exist. The release reads it from ` +
      "there; create it from config/site-runtime.example.json before starting the release.",
    );
  }
}

async function printSites(flags: FlagMap, json: boolean) {
  const keyFilter = getOptionalFlag(flags, "key")?.toLowerCase();
  const sites = (await listSites())
    .filter((site) => (keyFilter ? site.key.toLowerCase() === keyFilter : true))
    .map((site) => ({
      ...site,
      sourceLocale: resolvePhiSiteSourceLocale(readCliMergedConfig(), site.key),
    }));

  if (json) {
    printJson(sites);
    return;
  }

  if (sites.length === 0) {
    console.log("No sites configured.");
    return;
  }

  for (const site of sites) {
    console.log(
      `${site.key}  enabled=${site.enabled ? "true" : "false"}  hostname=${site.hostname}  users-access-log-days=${site.usersAccessLogDays}  name=${site.name}`,
    );
  }
}

/**
 * The Core's directories a Site's unit hides from the Site: this stage's root, the configured media root and
 * every Local Storage Profile's (`resolveSiteUnitInaccessiblePaths`).
 */
async function readSiteUnitInaccessiblePaths(site: SiteDeploymentRecord, siteSettings: SiteDeploymentSettings | undefined) {
  const { rows } = await getPool().query<{ root: string }>(
    `SELECT DISTINCT btrim(config->>'rootDir') AS root FROM phis.media_storage_profiles
      WHERE provider_id = $1 AND coalesce(btrim(config->>'rootDir'), '') <> ''`,
    [PHI_LOCAL_MEDIA_STORAGE_PROVIDER_ID],
  );
  return resolveSiteUnitInaccessiblePaths({
    site,
    settings: siteSettings,
    stageRoot: configRoot,
    mediaRoots: [readCliMergedConfig().media?.local?.rootDir, ...rows.map((row) => row.root)],
  });
}

async function printSiteConfig(targetInput: string, flags: FlagMap, json: boolean) {
  const target = targetInput.trim().toLowerCase() as SiteConfigTarget;
  const allowedTargets = new Set<SiteConfigTarget>([
    "nginx",
    "apache",
    "caddy",
    "systemd",
    "docker-compose",
    "runtime",
  ]);

  if (!allowedTargets.has(target)) {
    throw new Error(`Unsupported site config target: ${targetInput}`);
  }

  const siteKey = getRequiredFlag(flags, "key");
  const site = await getSiteByKey(siteKey);
  const siteSettings = readCliMergedConfig().sites;
  const useSource = target === "nginx" && flags.get("source") === true;

  if (useSource && !hasSiteSourceOverride(site, siteSettings)) {
    throw new Error(`Site ${site.key} has no source override configured.`);
  }

  const instanceFlag = getOptionalFlag(flags, "instance");
  const instanceIndex = instanceFlag === undefined ? undefined : Number(instanceFlag);
  if (instanceIndex !== undefined && (!Number.isSafeInteger(instanceIndex) || instanceIndex < 0)) {
    throw new Error(`--instance takes an instance number as phis site config runtime lists them, not "${instanceFlag}".`);
  }
  const instancesFlag = getOptionalFlag(flags, "instances");
  const instances = instancesFlag === undefined ? undefined : Number(instancesFlag);
  if (instancesFlag !== undefined) {
    if (instancesFlag.trim() !== String(instances)) {
      throw new Error(`--instances takes a number of instances, not "${instancesFlag}".`);
    }
    await refuseSiteInstancePortClash(site, siteSettings, instances!);
  }

  // `--tls`: the 443 host and the redirect, for a host whose certificate `phis proxy tls` (or certbot) holds.
  const tls = (target === "nginx" || target === "apache" || target === "caddy") && flags.get("tls") === true;
  const config = renderSiteConfig(target, site, siteSettings, {
    useSource,
    instanceIndex,
    instances,
    tls,
    ...(target === "systemd" ? { inaccessiblePaths: await readSiteUnitInaccessiblePaths(site, siteSettings) } : {}),
  });
  if ((target === "nginx" || target === "apache" || target === "caddy") && !useSource) {
    await warnSiteStaticPoolGaps(site, siteSettings);
  }

  if (json) {
    if (target === "runtime") {
      printJson(buildRuntimeSummary(site, siteSettings));
      return;
    }

    printJson({
      target,
      site,
      config,
    });
    return;
  }

  console.log(config);
}

/**
 * `--instances`: the numbered instances' ports (`resolveSiteLocalInstances`) must not be taken on this
 * host -- by another Site's instance, its numbered ones included, or by Core: this stage's port and every
 * other stage's under the stages root (`PORT` of its `.env`). A Site whose ports lie closer than that sets
 * its instances' ports itself (`phis site config add`).
 */
async function refuseSiteInstancePortClash(site: SiteDeploymentRecord, settings: SiteDeploymentSettings | undefined, count: number) {
  const stage = resolvePhiStageName(configRoot);
  const stageRoots = [...new Set([
    path.resolve(configRoot),
    ...listPhiOtherStages(stage ?? "").map((name) => path.resolve(PHI_STAGES_ROOT, name)),
  ])];
  const taken: PhisTakenPort[] = [
    ...await listPhisOtherSitesPorts(site, await listSites(), settings),
    ...stageRoots.flatMap((root) => readPhiStagePorts(root).map((port) => ({ port, owner: `Core (${root})` }))),
  ];
  const clash = findPhisSiteInstancePortClash(site, resolveSiteLocalInstances(site, settings, count), taken);
  if (clash) throw new Error(clash);
}

/**
 * `site config nginx|apache|caddy` serve `/_next/static/` from the static pool, so a release an instance on
 * this host runs that the pool does not hold would lose its build files at the next reload. Warned on
 * stderr, not refused: the snippet is printed, not installed, and the pool may well be filled
 * (`phis site static sync`, the first step of setting it up) between writing it and reloading the web
 * server; refusing would also keep the snippet from a host that only renders it. stdout stays the snippet.
 */
async function warnSiteStaticPoolGaps(site: SiteDeploymentRecord, settings: SiteDeploymentSettings | undefined) {
  try {
    const gaps = await findPhisSiteStaticPoolGaps(site, settings);
    if (gaps.missing.length > 0) {
      console.warn(
        `Warning: the static pool ${gaps.pool} holds no files of ${gaps.missing.join(", ")}, which an instance of ${site.key} `
          + `here runs; its /_next/static/ answers 404 from this configuration. Run phis site static sync --key ${site.key} first.`,
      );
    }
  } catch (error) {
    console.warn(`Warning: could not compare the running releases of ${site.key} with its static pool: ${(error as Error).message}`);
  }
}

/** `--time-zone`, validated and in its canonical spelling, or undefined where the flag is absent. */
function readTimeZoneFlag(flags: FlagMap) {
  const value = getOptionalFlag(flags, "time-zone");
  if (value === undefined) {
    return undefined;
  }
  const timeZone = normalizePhiTimeZone(value);
  if (!timeZone) {
    throw new Error(`Expected --time-zone to be an IANA time zone such as Europe/Berlin or UTC, not "${value}".`);
  }
  return timeZone;
}

async function updateSiteFields(flags: FlagMap, json: boolean) {
  const siteKey = getRequiredFlag(flags, "key").toLowerCase();
  const current = await getPhiCliSiteByKey(getPool(), siteKey);
  if (!current) {
    throw new Error(`Site ${siteKey} does not exist.`);
  }

  const name = flags.has("name") ? getRequiredFlag(flags, "name") : undefined;

  let supportEmail: string | undefined;
  if (flags.has("support-email") || flags.has("email")) {
    supportEmail = normalizePhiEmail(getSiteSupportEmailFlag(flags, true) ?? "");
    if (!supportEmail.includes("@")) {
      throw new Error("Expected --support-email to be a valid email address.");
    }
  }

  const hostnameFlag = getOptionalFlag(flags, "hostname");
  const hostname = hostnameFlag ? normalizeHostname(hostnameFlag) : undefined;

  const publicBaseUrl = getOptionalFlag(flags, "public-base-url");
  if (publicBaseUrl) {
    try {
      new URL(publicBaseUrl);
    } catch {
      throw new Error("Expected --public-base-url to be a valid URL.");
    }
  }

  const timeZone = readTimeZoneFlag(flags);
  const defaultLocaleFlag = getOptionalFlag(flags, "default-locale");

  const accessLogFlag = getOptionalFlag(flags, "users-access-log-days");
  if (accessLogFlag !== undefined && (!/^\d{1,4}$/.test(accessLogFlag) || Number(accessLogFlag) < 1 || Number(accessLogFlag) > PHIS_USERS_ACCESS_LOG_MAX_DAYS)) {
    throw new Error(`--users-access-log-days is a whole number of days from 1 to ${PHIS_USERS_ACCESS_LOG_MAX_DAYS}.`);
  }
  const usersAccessLogDays = accessLogFlag === undefined ? undefined : Number(accessLogFlag);

  // Core's private billing store has a ceiling of its own; `none` lifts it.
  const readQuota = (key: "billing-quota-bytes" | "billing-quota-objects") => {
    const raw = getOptionalFlag(flags, key);
    if (raw === undefined) return undefined;
    if (raw === "none") return null;
    if (!/^\d{1,15}$/.test(raw)) throw new Error(`--${key} is a whole number, or none.`);
    return Number(raw);
  };
  const billingQuotaBytes = readQuota("billing-quota-bytes");
  const billingQuotaObjects = readQuota("billing-quota-objects");
  // How long billing documents are kept: ten years unless the Site's law says other (eight in Germany).
  // A document keeps the end it was issued with; only documents issued afterwards follow a change.
  const retentionFlag = getOptionalFlag(flags, "billing-retention-years");
  if (retentionFlag !== undefined && (!/^\d{1,2}$/.test(retentionFlag) || Number(retentionFlag) < 1 || Number(retentionFlag) > 30)) {
    throw new Error("--billing-retention-years is a whole number of years from 1 to 30.");
  }
  const billingRetentionYears = retentionFlag === undefined ? undefined : Number(retentionFlag);

  if (!name && !supportEmail && !hostname && !publicBaseUrl && !timeZone && usersAccessLogDays === undefined
    && billingQuotaBytes === undefined && billingQuotaObjects === undefined && billingRetentionYears === undefined
    && defaultLocaleFlag === undefined) {
    throw new Error(
      "Nothing to set. Provide at least --name, --hostname, --public-base-url, --support-email, --time-zone, --default-locale, --users-access-log-days, --billing-quota-bytes, --billing-quota-objects or --billing-retention-years.",
    );
  }

  const nextHostname = hostname ?? current.hostname;
  const nextPublicBaseUrl = publicBaseUrl ?? current.publicBaseUrl;
  const nextSupportEmail = supportEmail ?? current.supportEmail;
  const mailHost = buildMailHost(nextHostname, nextPublicBaseUrl);

  if (!mailHost) {
    throw new Error("A valid hostname or public base URL is required.");
  }

  const updated = await updatePhiCliSite(getPool(), {
    siteKey,
    name,
    hostname,
    publicBaseUrl,
    supportEmail,
    timeZone,
    usersAccessLogDays,
    mailFrom: `no-reply@${mailHost}`,
    mailFromName: name ?? current.name,
    contactRecipient: nextSupportEmail,
  });
  if (!updated) {
    throw new Error(`Site ${siteKey} does not exist.`);
  }
  if (billingQuotaBytes !== undefined || billingQuotaObjects !== undefined) {
    await setPhisBillingStorageQuota(getPool(), updated.id, { bytes: billingQuotaBytes, objects: billingQuotaObjects });
  }
  if (billingRetentionYears !== undefined) {
    await setPhisBillingRetentionYears(getPool(), updated.id, billingRetentionYears);
  }
  // The default locale joins the available ones; the source language stays the installation's.
  const locales = defaultLocaleFlag === undefined
    ? { defaultLocale: updated.defaultLocale, availableLocales: updated.availableLocales }
    : await writePhiSiteLocalesWithDb(getPool(), {
      siteId: updated.id,
      defaultLocale: defaultLocaleFlag,
      availableLocales: [defaultLocaleFlag, ...updated.availableLocales],
      supportedLocales: readCliSupportedSiteLocales(),
    });

  if (json) {
    printJson({
      ok: true,
      action: "site.set",
      key: updated.key,
      name: updated.name,
      hostname: updated.hostname,
      publicBaseUrl: updated.publicBaseUrl,
      supportEmail: updated.supportEmail,
      timeZone: updated.timeZone,
      usersAccessLogDays: updated.usersAccessLogDays,
      defaultLocale: locales.defaultLocale,
      availableLocales: locales.availableLocales,
    });
    return;
  }

  console.log(`Updated site ${updated.key}.`);
}

async function setSiteEnabled(flags: FlagMap, enabled: boolean, json: boolean) {
  const siteKey = getRequiredFlag(flags, "key").toLowerCase();
  const site = await setPhiCliSiteEnabled(getPool(), siteKey, enabled);
  if (!site) {
    throw new Error(`Site ${siteKey} does not exist.`);
  }

  if (json) {
    printJson({
      ok: true,
      action: enabled ? "site.enable" : "site.disable",
      key: site.key,
      enabled: site.enabled,
    });
    return;
  }

  console.log(`${enabled ? "Enabled" : "Disabled"} site ${site.key}.`);
}

/**
 * `phis site identity show|rotate`: the Site's own key pair (`site-identity:v1`, `src/db/site-identity.mts`).
 *
 * `show` reads what `siteIdentity.read()` answers an Add-on, and makes the identity as that first read
 * would, so an operator can hand the public key to a vendor before any Add-on asked. `rotate` replaces the
 * key: the old private key is destroyed, its public key stays `previous` for the grace. There is no HTTP
 * route for either.
 */
/**
 * `phis site customer-numbers assign`: the members who joined before the Site had a customer number series
 * get theirs, in the order they joined (`assignPhisCustomerNumbersToMembers`). Run by the operator once,
 * never by itself; a Site without an open series is told so and given nothing.
 */
async function runSiteCustomerNumbersCommand(action: string | undefined, flags: FlagMap, json: boolean) {
  if (action !== "assign") {
    throw new Error("Unsupported site customer-numbers command; use assign.");
  }
  const site = await getSiteByKey(getRequiredFlag(flags, "key"));
  const result = await assignPhisCustomerNumbersToMembers(getPool(), site.id, { dryRun: flags.get("dry-run") === true });
  if (!result.series) {
    throw new Error(`Site ${site.key} has no open customer number series; add one first (phis billing series add --site ${site.key} --key customer ...). ${result.pending} member(s) have no number.`);
  }
  if (json) {
    printJson({ ok: true, action: "site.customer-numbers.assign", site: site.key, ...result });
    return;
  }
  for (const entry of result.assigned) console.log(`${entry.number}  user ${entry.userId}  joined ${entry.joinedAt}`);
  console.log(result.dryRun
    ? `Dry run: ${result.assigned.length} member(s) of ${site.key} would be numbered from ${result.series.template}; nothing was kept.`
    : `Numbered ${result.assigned.length} member(s) of ${site.key} from ${result.series.template}.`);
}

async function runSiteIdentityCommand(action: string | undefined, flags: FlagMap, json: boolean) {
  if (action !== "show" && action !== "rotate") {
    throw new Error("Unsupported site identity command; use show or rotate.");
  }
  const site = await getSiteByKey(getRequiredFlag(flags, "site"));
  const identity = action === "show"
    ? await ensurePhisSiteIdentityWithDb(getPool(), site.id, requireSecretKeyring)
    : await rotatePhisSiteIdentityWithDb(getPool(), site.id, requireSecretKeyring());
  if (json) {
    printJson({ ok: true, action: `site.identity.${action}`, site: site.key, identity });
    return;
  }
  if (action === "rotate") {
    console.log(`Rotated the identity key of Site ${site.key}.`);
  }
  console.log(`Site:       ${site.key}`);
  console.log(`UUID:       ${identity.siteUuid}`);
  console.log(`Key id:     ${identity.kid} (${identity.algorithm}, since ${identity.createdAt})`);
  console.log(`Public key: ${identity.publicKey}`);
  if (identity.previous) {
    console.log(`Previous:   ${identity.previous.kid} ${identity.previous.publicKey} (retired ${identity.previous.retiredAt})`);
  }
}

/**
 * Issues a key into a new file and, should that fail, revokes it again: a key nobody holds is no key.
 * `owner` receives the file (the account the Site runs as).
 */
async function issueSiteCredentialIntoFile(
  site: { id: number; key: string },
  label: string | undefined,
  out: string,
  owner?: { uid: number; gid: number },
) {
  const { credential, secret } = await issuePhisSiteCredentialWithDb(getPool(), { siteId: site.id, label });
  try {
    const file = writePhisSiteCredentialFile(out, secret, owner);
    return { credential, file };
  } catch (error) {
    await revokePhisSiteCredentialsWithDb(getPool(), { siteId: site.id, id: credential.id });
    throw error;
  }
}

/**
 * `phis site credential generate --out <file>`: a key made on the Site's host, for `credential add` on the
 * Core host. Written like an issued key -- a file that must not exist yet, 0600, the key alone without a
 * newline -- and only its SHA-256 printed, which is what Core stores anyway. Needs neither the database nor
 * the Site row: the host that runs the Site never has to reach Core's database to get its key.
 */
function generateSiteCredentialFile(flags: FlagMap, json: boolean) {
  const secret = generatePhisSiteCredentialSecret();
  const file = writePhisSiteCredentialFile(getRequiredFlag(flags, "out"), secret);
  const sha256 = hashPhisSiteCredentialSecret(secret).toString("hex");
  if (json) {
    printJson({ ok: true, action: "site.credential.generate", file, sha256 });
    return;
  }
  console.log(`Wrote a new key to ${file} (0600). Its SHA-256, for the Core host:`);
  console.log(sha256);
  console.log(`  On the Core host: phis site credential add --site <site key> --sha256 ${sha256} [--label <text>]`);
  console.log(`  The Site's unit loads the file: LoadCredential=phis-site-credential:${file}.`);
}

function describeSiteCredential(credential: PhisSiteCredentialView) {
  return `${credential.id}  ${credential.state}  created ${credential.createdAt}  last used ${credential.lastUsedAt ?? "never"}${credential.label ? `  ${credential.label}` : ""}`;
}

/**
 * `phis site credential issue|rotate|revoke|list`: a Site's transport keys (T1, `src/db/site-credentials.mts`).
 *
 * A key is what the Site runtime calls Core with; it opens that Site's routes and no other's, and none of
 * the operator's. `issue` writes a new key into a file that must not exist yet, mode 0600 -- never to
 * standard output, and `--json` names the file, not the key. The Site's unit loads that file as the
 * credential `phis-site-credential`. `rotate` issues the next key the same way and leaves the previous
 * ones active until `revoke --id` (or `--revoke-previous`, once the Site runs on the new one).
 */
async function runSiteCredentialCommand(action: string | undefined, flags: FlagMap, json: boolean) {
  if (action === "generate") {
    generateSiteCredentialFile(flags, json);
    return;
  }
  if (action !== "issue" && action !== "rotate" && action !== "revoke" && action !== "list" && action !== "add") {
    throw new Error("Unsupported site credential command; use generate, add, issue, rotate, revoke or list.");
  }
  const site = await getSiteByKey(getRequiredFlag(flags, "site"));
  if (action === "add") {
    const credential = await addPhisSiteCredentialHashWithDb(getPool(), {
      siteId: site.id,
      sha256: getRequiredFlag(flags, "sha256"),
      label: getOptionalFlag(flags, "label"),
    });
    if (json) {
      printJson({ ok: true, action: "site.credential.add", site: site.key, credential });
      return;
    }
    console.log(`Registered ${credential.id} for Site ${site.key} by its SHA-256; the key itself stays on the Site's host.`);
    console.log("  Restart the Site on the file it was generated into; previous keys stay active until revoked.");
    return;
  }
  if (action === "list") {
    const credentials = await listPhisSiteCredentialsWithDb(getPool(), site.id);
    if (json) {
      printJson({ ok: true, action: "site.credential.list", site: site.key, credentials });
      return;
    }
    if (credentials.length === 0) console.log(`Site ${site.key} has no key; phis site credential issue makes one.`);
    for (const credential of credentials) console.log(describeSiteCredential(credential));
    return;
  }
  if (action === "revoke") {
    const id = getRequiredFlag(flags, "id");
    const revoked = await revokePhisSiteCredentialsWithDb(getPool(), { siteId: site.id, id });
    if (revoked.length === 0) {
      throw new Error(`Site ${site.key} has no active key ${id}.`);
    }
    if (json) {
      printJson({ ok: true, action: "site.credential.revoke", site: site.key, revoked });
      return;
    }
    console.log(`Revoked ${id} of Site ${site.key}; Core refuses it within 30 seconds.`);
    return;
  }
  const revokePrevious = action === "rotate" && flags.get("revoke-previous") === true;
  const out = getRequiredFlag(flags, "out");
  // As root, the key goes to the owner of the directory it lands in -- the Site's `config/`, its account's --
  // so `phis update` as that account reads it, as after `phis init`.
  const outDirectory = process.getuid?.() === 0 ? statSync(path.dirname(path.resolve(out))) : null;
  const { credential, file } = await issueSiteCredentialIntoFile(
    site,
    getOptionalFlag(flags, "label"),
    out,
    outDirectory ? { uid: outDirectory.uid, gid: outDirectory.gid } : undefined,
  );
  const revoked = revokePrevious
    ? await revokePhisSiteCredentialsWithDb(getPool(), { siteId: site.id, allBut: credential.id })
    : [];
  if (json) {
    printJson({ ok: true, action: `site.credential.${action}`, site: site.key, credential, file, revoked });
    return;
  }
  console.log(`Issued ${credential.id} for Site ${site.key} into ${file} (0600).`);
  console.log(`  The Site's unit loads it: LoadCredential=phis-site-credential:${file}; restart the Site on it.`);
  if (revoked.length > 0) {
    console.log(`  Revoked ${revoked.length} previous key(s): ${revoked.map((entry) => entry.id).join(", ")}.`);
  } else if (action === "rotate") {
    console.log("  The previous keys stay active until phis site credential revoke --id <id>.");
  }
}

/** The locales a Site may offer: `translation.supportedLocales` by base language, and the source language. */
function readCliSupportedSiteLocales() {
  const translation = readCliMergedConfig().translation;
  const configured = translation?.supportedLocales ?? translation?.allowedLocales ?? [PHI_CANONICAL_SOURCE_LOCALE];
  return [...new Set([PHI_CANONICAL_SOURCE_LOCALE, ...configured.map((value: string) => resolvePhiLocaleBase(value)).filter(Boolean)])];
}

/**
 * `phis site locale del`: the locale leaves the ones the Site offers. Nothing is deleted -- its
 * translations and the content written in it stay, and `site locale add` brings them back. The default
 * locale cannot leave; make another one the default first.
 */
async function deleteSiteLocale(flags: FlagMap, json: boolean) {
  const siteKey = getRequiredFlag(flags, "key").toLowerCase();
  const locale = getRequiredFlag(flags, "locale").toLowerCase();
  const site = await getPhiCliSiteByKey(getPool(), siteKey);
  if (!site) {
    throw new Error(`Site ${siteKey} does not exist.`);
  }
  if (site.defaultLocale === locale) {
    throw new Error(`${locale} is the default locale of ${siteKey}; make another one the default first (phis site set --default-locale).`);
  }
  if (!site.availableLocales.includes(locale)) {
    throw new Error(`${siteKey} does not offer ${locale}.`);
  }
  const updated = await writePhiSiteLocalesWithDb(getPool(), {
    siteId: site.id,
    defaultLocale: site.defaultLocale,
    availableLocales: site.availableLocales.filter((code) => code !== locale),
    supportedLocales: readCliSupportedSiteLocales(),
  });
  if (json) {
    printJson({ ok: true, action: "site.locale.del", key: updated.key, locale, availableLocales: updated.availableLocales });
    return;
  }
  console.log(`${updated.key} no longer offers ${locale}; its translations stay stored.`);
}

async function addSiteLocale(flags: FlagMap, json: boolean) {
  const siteKey = getRequiredFlag(flags, "key").toLowerCase();
  const locale = getRequiredFlag(flags, "locale").toLowerCase();
  if (!locale) {
    throw new Error("Missing --locale.");
  }

  const supportedLocales = Array.from(
    new Set(
      (
        readCliMergedConfig().translation?.supportedLocales ??
        readCliMergedConfig().translation?.allowedLocales ??
        []
      )
        .map((entry: string) => entry.trim().toLowerCase())
        .filter(Boolean),
    ),
  );

  if (!supportedLocales.includes(locale)) {
    throw new Error(`Locale ${locale} is not available in translation.supportedLocales.`);
  }

  const updated = await addPhiCliSiteLocale(getPool(), siteKey, locale);
  if (!updated) {
    throw new Error(`Site ${siteKey} does not exist.`);
  }

  if (json) {
    printJson({
      ok: true,
      action: "site.locale.add",
      key: updated.key,
      locale,
      availableLocales: updated.availableLocales,
    });
    return;
  }

  console.log(`Added locale ${locale} to site ${updated.key}.`);
}

async function addSuperUser(flags: FlagMap, json: boolean) {
  const email = getRequiredFlag(flags, "email").toLowerCase();
  const password = getRequiredFlag(flags, "password");
  const displayNameValue = flags.get("name");
  const displayName =
    typeof displayNameValue === "string" && displayNameValue.trim()
      ? displayNameValue.trim()
      : undefined;
  const enabled = flags.get("disabled") === true ? false : true;

  const existingUsers = getRuntimeSuperUsers();
  if (existingUsers.some((user) => user.email.toLowerCase() === email)) {
    throw new Error(`Platform operator ${email} already exists.`);
  }

  const timestamp = new Date().toISOString();
  const passwordHash = await hashPassword(password);
  existingUsers.push({
    email,
    displayName,
    passwordHash,
    enabled,
    createdAt: timestamp,
    updatedAt: timestamp,
  });
  upsertRuntimeSuperUsers(existingUsers);
  if (json) {
    printJson({
      ok: true,
      action: "operator.add",
      email,
      enabled,
      displayName: displayName ?? null,
    });
    return;
  }

  console.log(`Added platform operator ${email}.`);
}


/**
 * Grants the Admin role on one Site, creating the account if the address is new.
 *
 * An operator outranks a Site administrator, so this neither asks whether one already exists nor stops
 * at the first. What it does refuse is touching an existing account's password, because that credential
 * is not the Site's -- see `siteUserPassword`.
 */
/**
 * `phis user delete`: the operator's road to the procedure the Site Admin's users page takes
 * (`deletePhisAccount`), for an account shared by several Sites, which no Site's admin governs whole.
 * Without `--site` the account goes on every Site; with it, the person leaves that Site, which is the
 * account's deletion where it is their only one. Refused, with nothing changed, while a subscription still
 * runs or an invoice is still open.
 *
 * What waits for the commit is left to the serving instance: the events it owes are delivered by
 * `addon-events.deliver`, and the private files it wrote down are removed from storage as the instance next
 * deletes something on the Site -- this process cannot build the Media storage service.
 */
async function deleteUser(flags: FlagMap, json: boolean) {
  const userId = Number(getRequiredFlag(flags, "user"));
  if (!Number.isSafeInteger(userId) || userId < 1) {
    throw new Error("--user is a user id.");
  }
  const siteKey = getOptionalFlag(flags, "site");
  // An empty value (an unset variable) must not widen "remove from one Site" to deleting the account.
  if (siteKey === "") {
    throw new Error("--site is empty. Name a Site, or leave --site out to delete the account on every Site.");
  }
  const site = siteKey === undefined ? null : await getSiteByKey(siteKey);
  const entries = Object.fromEntries(readAddonDesiredState(configRoot).addons
    .map((entry) => [entry.addonId, { flags: entry.flags, manifest: entry.manifest }]));
  let result: Awaited<ReturnType<typeof deletePhisAccount>>;
  try {
    result = await deletePhisAccount(getPool(), {
      userId,
      siteId: site?.id ?? null,
      userRemovedListeners: listUserRemovedListenersOf(entries),
      billingListeners: listBillingListenersOf(entries),
    });
  } catch (error) {
    if (error instanceof PhisAccountDeletionRefused) {
      throw new Error(`${error.code}: ${error.message}`);
    }
    throw error;
  }
  if (!result) {
    throw new Error(site ? `User #${userId} is no member of ${site.key}.` : `No user #${userId}.`);
  }
  if (json) {
    printJson({ ok: true, action: "user.delete", ...result, objects: result.objects.length });
    return;
  }
  console.log(result.accountDeleted
    ? `Deleted the account #${userId}${result.siteIds.length > 0 ? ` on site(s) ${result.siteIds.join(", ")}` : ""}.`
    : `Removed user #${userId} from ${site!.key}; the account stays on site(s) ${result.remainingSiteIds.join(", ")}.`);
  console.log(`  ${result.ticketsClosed} ticket(s) closed, ${result.documentsDetached} billing document(s) detached, ` +
    `${result.addressesDeleted} address(es) deleted, ${result.addressesKept} kept as Removed for retained documents or shares.`);
  if (result.objects.length > 0) {
    console.log(`  ${result.objects.length} Media object(s) noted for removal; the serving instance clears them as it deletes.`);
  }
}

/**
 * `phis user reset-second-factor`: what the Site Admin's users page does for one Site, for the operator too,
 * who is the only one left when the last Admin lost their device. Without `--site` on every Site.
 */
async function resetUserSecondFactor(flags: FlagMap, json: boolean) {
  const userId = Number(getRequiredFlag(flags, "user"));
  if (!Number.isSafeInteger(userId) || userId < 1) {
    throw new Error("--user is a user id.");
  }
  const siteKey = getOptionalFlag(flags, "site");
  // An empty value (an unset variable) must not widen the reset to every Site.
  if (siteKey === "") {
    throw new Error("--site is empty. Name a Site, or leave --site out to reset on every Site.");
  }
  const site = siteKey === undefined ? null : await getSiteByKey(siteKey);
  const target = { userId, siteId: site?.id ?? null };
  if (!(await hasPhiAccount(getPool(), target))) {
    throw new Error(site ? `User #${userId} is no member of ${site.key}.` : `No user #${userId}.`);
  }
  const result = await resetPhiSecondFactor(getPool(), target);
  if (json) {
    printJson({ ok: true, action: "user.reset-second-factor", userId, site: site?.key ?? null, ...result });
    return;
  }
  console.log(
    `Reset the second factor of user #${userId} ${site ? `on ${site.key}` : "on every site"}: ` +
    `${result.removedFactors} factor(s) and recovery code(s) removed, ${result.endedSessions} session(s) ended.`,
  );
}

async function grantSiteAdmin(flags: FlagMap, json: boolean) {
  const site = await getSiteByKey(getRequiredFlag(flags, "site"));

  if (flags.get("list") === true) {
    const admins = await listPhiCliSiteAdmins(getPool(), site.id);
    if (json) {
      printJson({ ok: true, action: "site.admin.list", site: site.key, admins });
      return;
    }
    if (!admins.length) {
      console.log(`${site.key} has no administrator.`);
      return;
    }
    for (const admin of admins) {
      const name = [admin.firstName, admin.lastName].filter(Boolean).join(" ");
      console.log(
        `${admin.email}  #${admin.userId}  roles=${admin.roleFlags}` +
        `${name ? `  ${name}` : ""}${admin.hasPassword ? "" : "  (no password)"}`,
      );
    }
    return;
  }

  const email = normalizePhiEmail(getRequiredFlag(flags, "email"));
  if (!email.includes("@")) {
    throw new Error("A valid --email is required.");
  }

  if (flags.get("revoke") === true) {
    const result = await revokePhiCliSiteAdmin(getPool(), { siteId: site.id, email });
    if (!result) {
      throw new Error(`No account exists for ${email}.`);
    }
    if (json) {
      printJson({ ok: true, action: "site.admin.revoke", site: site.key, email, ...result });
      return;
    }
    console.log(
      result.wasAdmin
        ? `Revoked the Admin role for ${email} on ${site.key}.`
        : `${email} did not hold the Admin role on ${site.key}.`,
    );
    return;
  }

  const password = getOptionalFlag(flags, "password");
  const passwordHash = await hashPassword(
    typeof password === "string" && password ? password : randomBytes(24).toString("base64url"),
  );
  const firstName = getOptionalFlag(flags, "first-name");
  const lastName = getOptionalFlag(flags, "last-name");

  const grant = await grantPhiCliSiteAdmin(getPool(), {
    siteId: site.id,
    email,
    passwordHash,
    preferredLocale: site.defaultLocale,
    firstName: typeof firstName === "string" ? firstName : null,
    lastName: typeof lastName === "string" ? lastName : null,
    userListeners: listUserListenersOf(
      Object.fromEntries(readAddonDesiredState(configRoot).addons.map((entry) => [entry.addonId, { flags: entry.flags, manifest: entry.manifest }])),
      "user.registered",
    ),
  });

  if (json) {
    printJson({ ok: true, action: "site.admin", site: site.key, ...grant });
    return;
  }

  if (grant.accountCreated) {
    console.log(`Created ${email} (#${grant.userId}) and made it an administrator of ${site.key}.`);
    if (typeof password !== "string" || !password) {
      console.log("  warning: no --password given; a random one was set and nobody knows it.");
      console.log(`  set one with: phis site user --site ${site.key} --email ${email} --password <pw> --overwrite`);
    }
    return;
  }

  console.log(
    grant.alreadyAdmin
      ? `${email} was already an administrator of ${site.key}.`
      : `${email} (#${grant.userId}) is now an administrator of ${site.key}.`,
  );
  console.log("  password unchanged; use phis site user --password <pw> --overwrite to replace it.");
}

/**
 * Sets one account's password.
 *
 * `--site` picks the person, not the reach: the credential is stored per account, so it opens every Site
 * that account belongs to. The command prints which ones rather than leaving the operator to assume.
 */
async function siteUserPassword(flags: FlagMap, json: boolean) {
  const site = await getSiteByKey(getRequiredFlag(flags, "site"));
  const email = normalizePhiEmail(getRequiredFlag(flags, "email"));
  const password = getRequiredFlag(flags, "password");
  const overwrite = flags.get("overwrite") === true;

  const result = await setPhiCliUserPassword(getPool(), {
    siteId: site.id,
    email,
    passwordHash: await hashPassword(password),
    overwrite,
  });

  if (!result.ok) {
    if (result.reason === "no-account") {
      throw new Error(`No account exists for ${email}.`);
    }
    if (result.reason === "not-a-member") {
      throw new Error(`${email} is not a member of ${site.key}.`);
    }
    throw new Error(
      `${email} already has a password. Pass --overwrite to replace it -- ` +
      "the credential belongs to the account and opens every Site it is a member of.",
    );
  }

  if (json) {
    printJson({
      ok: true,
      action: "site.user.password",
      site: site.key,
      email,
      userId: result.userId,
      replaced: result.replaced,
      siteIds: result.siteIds,
    });
    return;
  }

  console.log(`${result.replaced ? "Replaced" : "Set"} the password for ${email} (#${result.userId}).`);
  if (result.siteIds.length > 1) {
    console.log(`  this credential opens ${result.siteIds.length} Sites, not just ${site.key}.`);
  }
}

async function deleteSuperUser(flags: FlagMap, json: boolean) {
  const email = getRequiredFlag(flags, "email").toLowerCase();
  const existingUsers = getRuntimeSuperUsers();
  const nextUsers = existingUsers.filter((user) => user.email.toLowerCase() !== email);

  if (nextUsers.length === existingUsers.length) {
    throw new Error(`Platform operator ${email} does not exist.`);
  }

  upsertRuntimeSuperUsers(nextUsers);
  if (json) {
    printJson({
      ok: true,
      action: "operator.del",
      email,
    });
    return;
  }

  console.log(`Deleted platform operator ${email}.`);
}

async function updateSuperUserPassword(flags: FlagMap, json: boolean) {
  const email = getRequiredFlag(flags, "email").toLowerCase();
  const password = getRequiredFlag(flags, "password");
  const existingUsers = getRuntimeSuperUsers();
  const userIndex = existingUsers.findIndex(
    (user) => user.email.toLowerCase() === email,
  );

  if (userIndex < 0) {
    throw new Error(`Platform operator ${email} does not exist.`);
  }

  const passwordHash = await hashPassword(password);
  existingUsers[userIndex] = {
    ...existingUsers[userIndex],
    passwordHash,
    // A new password ends the sessions the old one opened, wherever they are.
    sessionGeneration: (existingUsers[userIndex]!.sessionGeneration ?? 0) + 1,
    updatedAt: new Date().toISOString(),
  };
  upsertRuntimeSuperUsers(existingUsers);
  if (json) {
    printJson({
      ok: true,
      action: "operator.passwd",
      email,
    });
    return;
  }

  console.log(`Updated password for ${email}.`);
}

async function setSuperUserEnabled(flags: FlagMap, enabled: boolean, json: boolean) {
  const email = getRequiredFlag(flags, "email").toLowerCase();
  const existingUsers = getRuntimeSuperUsers();
  const userIndex = existingUsers.findIndex(
    (user) => user.email.toLowerCase() === email,
  );

  if (userIndex < 0) {
    throw new Error(`Platform operator ${email} does not exist.`);
  }

  existingUsers[userIndex] = {
    ...existingUsers[userIndex],
    enabled,
    updatedAt: new Date().toISOString(),
  };
  upsertRuntimeSuperUsers(existingUsers);
  if (json) {
    printJson({
      ok: true,
      action: enabled ? "operator.enable" : "operator.disable",
      email,
      enabled,
    });
    return;
  }

  console.log(`${enabled ? "Enabled" : "Disabled"} platform operator ${email}.`);
}

const SKIP_VERSION_CHECK_ENV = "PHIS_SKIP_VERSION_CHECK";

/**
 * A phis older than the root it points at would write formats the instance has already
 * moved past, so it refuses. The other direction is an ordinary upgrade: it says so once
 * and takes the root over.
 */
function enforceInstanceVersion(root: string) {
  if (process.env[SKIP_VERSION_CHECK_ENV]?.trim()) return;

  const check = checkPhiInstanceVersion(root, packageJson.version);

  if (check.status === "behind") {
    throw new Error(
      `This PhiS is ${packageJson.version}, but ${root} was last operated by ${check.rootVersion}. ` +
        `Use the PhiS that belongs to this root, or set ${SKIP_VERSION_CHECK_ENV}=1 to override.`,
    );
  }

  if (check.status === "ahead") {
    console.error(
      `Note: ${root} was last operated by PhiS ${check.rootVersion}, this is ${packageJson.version}.`,
    );
  }

  if (check.status !== "match") {
    writePhiInstanceStamp(root, packageJson.version);
  }
}

/**
 * Says plainly which Sites an Add-on's configuration leaves not ready, and which settings are missing.
 * `applied` is reconcile, where the status has just been written; otherwise it is a preview.
 */
async function reportAddonConfiguration(
  states: Array<Parameters<typeof describeAddonConfigurationState>[0]>,
  applied = false,
) {
  if (states.length === 0) return;
  const siteKeys = new Map((await listPhiCliSites(getPool())).map((entry) => [entry.id, entry.key]));
  for (const state of states) {
    if (state.current === "ready" && !applied && state.stored === "ready") continue;
    console.log(
      `${state.current === "ready" ? "  note" : "  WARNING"}: ` +
      `${applied ? describeAddonConfigurationState(state, siteKeys).replace(" becomes ", " became ") : describeAddonConfigurationState(state, siteKeys)}`,
    );
  }
}

async function main() {
  const args = process.argv.slice(2);

  // Only on a line that names no command: inside one, `-v` may be the value of a flag such as a password.
  if (args.includes("-v") || args.includes("--version")) {
    const parsed = parsePhisArgv(args.filter((value) => value !== "-v" && value !== "--version"));
    if (parsed.positionals.length === 0) {
      printVersion(isJsonOutput(parsed.flags));
      return;
    }
  }

  if (args.length === 0 || args[0] === "help" || args[0] === "--help" || args[0] === "-h") {
    printUsage();
    return;
  }

  const parsed = parsePhisArgv(args);
  const flags = parsed.flags;
  const json = isJsonOutput(flags);

  // `phis <command> --help`: that command's usage, where it runs and its flags, from one table (help.mts).
  if (flags.get("help") === true) {
    console.log(parsed.command ? renderPhisCommandHelp(parsed.command, buildUsageText()) : buildUsageText());
    return;
  }
  const root = getOptionalFlag(flags, "root");

  configRoot = root ? resolvePhiConfigPaths(root).root : getDefaultPhiRoot();
  enforceInstanceVersion(configRoot);

  const [group, command, ...remaining] = parsed.positionals;

  if (group === "init") {
    await runSiteScaffoldCommand("init", command, flags, json);
    return;
  }

  if (group === "reconcile") {
    await runSiteScaffoldCommand("reconcile", command, flags, json);
    return;
  }

  if (group === "update") {
    await runSiteScaffoldCommand("update", command, flags, json);
    return;
  }

  if (group === "install" && !command) {
    await runPhiInstall(configRoot, flags, {
      bootstrapDatabase: async ({ local, adminUri, name }) => {
        const bootstrapFlags: FlagMap = new Map<string, string | boolean>();
        if (local) bootstrapFlags.set("local", true);
        if (adminUri) bootstrapFlags.set("admin-uri", adminUri);
        if (name) bootstrapFlags.set("name", name);
        await runDatabaseBootstrapCommand(bootstrapFlags, false);
      },
      applySchema: async () => {
        await runCoreSchemaCommand("apply", false);
        await runCoreSchemaCommand("check", false);
      },
      addOperator: async ({ email, password, name }) => {
        const operatorFlags: FlagMap = new Map<string, string | boolean>([["email", email], ["password", password]]);
        if (name) operatorFlags.set("name", name);
        await addSuperUser(operatorFlags, false);
      },
      countSites: async () => (await listSites()).length,
      createSite: (siteFlags) => createSite(siteFlags, false),
      grantSiteAdmin: (adminFlags) => grantSiteAdmin(adminFlags, false),
    });
    return;
  }

  if (group === "setup" && command === "enable") {
    const { until, path: runtimePath } = openPhiSetupWindow(configRoot, getOptionalFlag(flags, "for") ?? null);
    if (json) {
      printJson({ ok: true, action: "setup.enable", until: until.toISOString(), path: runtimePath });
    } else {
      console.log(`The setup is open until ${until.toISOString()} (${formatPhiDuration(until.getTime() - Date.now())}).`);
      console.log("It takes effect at once; while it is open, /operator/login is refused. phis setup disable closes it.");
    }
    return;
  }

  if (group === "setup" && command === "disable") {
    const { wasOpen } = closePhiSetupWindow(configRoot);
    if (json) {
      printJson({ ok: true, action: "setup.disable", wasOpen });
    } else {
      console.log(wasOpen ? "The setup is closed." : "The setup was not open.");
    }
    return;
  }

  if (group === "setup" && command === "status") {
    const status = await readPhiSetupStatus(configRoot);
    if (json) {
      printJson({
        ok: true,
        action: "setup.status",
        window: status.window.state === "open"
          ? { state: "open", until: status.window.until.toISOString(), remainingMs: status.window.remainingMs }
          : { state: "closed", reason: status.window.reason, until: status.window.until?.toISOString() ?? null },
        steps: status.steps,
        warnings: status.warnings,
        emailTest: status.emailTest.record,
      });
      return;
    }
    console.log(status.window.state === "open"
      ? `Setup: open until ${status.window.until.toISOString()} (${formatPhiDuration(status.window.remainingMs)} left)`
      : `Setup: closed (${status.window.reason})`);
    for (const entry of status.steps) {
      console.log(`  [${entry.done ? "x" : " "}] ${entry.key.padEnd(9)} ${entry.detail}`);
    }
    console.log(`  [${status.emailTest.record ? "x" : " "}] ${"email".padEnd(9)} ${status.emailTest.detail}`);
    for (const warning of status.warnings) console.log(`  warning: ${warning}`);
    return;
  }

  if (group === "config" && command === "init-keys") {
    const { created, path: runtimePath } = initPhiRuntimeKeys(configRoot);
    if (json) {
      printJson({ ok: true, action: "config.init-keys", created, path: runtimePath });
    } else if (created.length === 0) {
      console.log("Every key is already there; nothing was changed.");
    } else {
      console.log(`Wrote ${created.join(", ")} to ${runtimePath}.`);
      console.log("Restart the server so it reads them (it caches the configuration for up to four hours).");
    }
    return;
  }

  if (group === "proxy" && command === "config") {
    const kind = readPhiProxyKind(remaining[0] ?? getOptionalFlag(flags, "proxy"));
    const input = {
      kind,
      domain: assertPhiProxyDomain(getRequiredFlag(flags, "domain")),
      tls: flags.get("tls") === true,
      ports: readPhiStagePorts(configRoot),
    };
    if (flags.get("write") !== true) {
      console.log(renderPhiServerProxyConfig(input));
      return;
    }
    if (process.platform === "win32" && kind !== "caddy") {
      throw new Error(`On Windows PhiS writes Caddy alone (phis proxy config caddy). Without --write the file is printed instead.`);
    }
    if (!isPhiProxyInstalled(kind)) {
      throw new Error(`${kind} is not installed on this host; without --write the file is printed instead.`);
    }
    const result = applyAndRecordPhiServerProxyConfig(configRoot, input);
    if (json) {
      printJson({
        ok: true,
        action: "proxy.config",
        path: result.path,
        record: result.recordPath,
        steps: result.steps.map((entry) => entry.command),
      });
    } else {
      for (const entry of result.steps) console.log(entry.command);
      console.log(`Wrote ${result.path}${kind === "apache" ? ` (modules: ${requiredApacheModules(input.tls).join(" ")})` : ""}.`);
      if (kind === "caddy" && input.tls) console.log(`Caddy obtains the certificate for ${input.domain} itself once DNS points here.`);
    }
    return;
  }

  if (group === "proxy" && command === "tls") {
    const kind = detectPhiProxyKind(getOptionalFlag(flags, "proxy") ?? null);
    if (!kind || !isPhiProxyInstalled(kind)) {
      throw new Error(process.platform === "win32"
        ? "Caddy is not installed here (winget install CaddyServer.Caddy); phis proxy tls needs it in front of PhiS."
        : "None of Apache, nginx and Caddy is installed here; phis proxy tls needs the one in front of PhiS.");
    }
    const domain = assertPhiProxyDomain(getRequiredFlag(flags, "domain"));
    const ports = readPhiStagePorts(configRoot);
    if (kind === "caddy") {
      // No certbot: with the host name as its address, Caddy obtains the certificate and renews it itself.
      const result = applyAndRecordPhiServerProxyConfig(configRoot, {
        kind, domain, tls: true, ports, email: getOptionalFlag(flags, "email"),
      });
      if (json) {
        printJson({ ok: true, action: "proxy.tls", domain, path: result.path, steps: result.steps.map((entry) => entry.command) });
      } else {
        for (const entry of result.steps) console.log(entry.command);
        console.log(`https://${domain} is served by Caddy, which obtains the certificate and renews it itself.`);
      }
      return;
    }
    // The plain-HTTP file first: it answers the challenge certbot is about to ask for.
    const steps = [...applyAndRecordPhiServerProxyConfig(configRoot, { kind, domain, tls: false, ports }).steps];
    steps.push(obtainPhiCertificate({ kind, domain, email: getOptionalFlag(flags, "email") ?? null }));
    // certbot names the certificate after the domain, which is what `stage remove` deletes.
    const result = applyAndRecordPhiServerProxyConfig(configRoot, { kind, domain, tls: true, ports }, { certificate: domain });
    steps.push(...result.steps);
    if (json) {
      printJson({ ok: true, action: "proxy.tls", domain, path: result.path, steps: steps.map((entry) => entry.command) });
    } else {
      for (const entry of steps) console.log(entry.command);
      console.log(`https://${domain} is served with its certificate; ${result.path} sends X-Forwarded-Proto https.`);
      console.log("certbot renews it on its own timer and reloads the web server afterwards.");
    }
    return;
  }

  if (group === "config" && command === "paths") {
    printConfigPaths(json);
    return;
  }

  if (group === "config" && !command) {
    printMergedConfig();
    return;
  }

  if (group === "config" && command === "validate") {
    await validateConfig(json);
    return;
  }

  if (group === "site" && command === "check") {
    await runSiteCheckCommand(flags, json);
    return;
  }

  if (group === "site" && command === "list") {
    await printSites(flags, json);
    return;
  }

  if (group === "site" && command === "add") {
    await createSite(flags, json);
    return;
  }

  if (group === "site" && command === "del") {
    await deleteSiteByKey(flags, json);
    return;
  }

  if (group === "site" && command === "enable") {
    await setSiteEnabled(flags, true, json);
    return;
  }

  if (group === "site" && command === "disable") {
    await setSiteEnabled(flags, false, json);
    return;
  }

  if (group === "site" && command === "set") {
    await updateSiteFields(flags, json);
    return;
  }

  if (group === "site" && command === "admin") {
    await grantSiteAdmin(flags, json);
    return;
  }

  if (group === "user" && command === "delete") {
    await deleteUser(flags, json);
    return;
  }

  if (group === "user" && command === "reset-second-factor") {
    await resetUserSecondFactor(flags, json);
    return;
  }

  if (group === "site" && command === "user") {
    await siteUserPassword(flags, json);
    return;
  }

  if (group === "site" && (command === "member" || command === "role")) {
    await runSiteMemberCommand(command, remaining[0]?.trim().toLowerCase(), flags, json);
    return;
  }

  if ((group === "site" && (command === "export" || command === "import"))
    || group === "area" || (group === "theme" && command === "use")) {
    await runSiteTransferCommand(group, command, flags, parsed.lists, json);
    return;
  }

  if (group === "site" && command === "customer-numbers") {
    await runSiteCustomerNumbersCommand(remaining[0]?.trim().toLowerCase(), flags, json);
    return;
  }

  if (group === "site" && command === "identity") {
    await runSiteIdentityCommand(remaining[0]?.trim().toLowerCase(), flags, json);
    return;
  }

  if (group === "site" && command === "credential") {
    await runSiteCredentialCommand(remaining[0]?.trim().toLowerCase(), flags, json);
    return;
  }

  if (group === "site" && command === "static") {
    // From the configuration alone: the Site's host has no database.
    await runPhisSiteStaticCommand({
      action: remaining[0]?.trim().toLowerCase(),
      siteKey: getRequiredFlag(flags, "key"),
      settings: readCliSiteHostConfig(json).sites,
      releases: parsed.lists.get("release") ?? [],
      sourcePath: getOptionalFlag(flags, "path"),
      json,
      printJson,
    });
    return;
  }

  if (group === "site" && command === "actions-key") {
    if (remaining[0]?.trim().toLowerCase() !== "rotate") throw new Error("Unsupported site actions-key command; use rotate.");
    rotatePhisSiteServerActionsKey({
      siteKey: getRequiredFlag(flags, "key"),
      settings: readCliSiteHostConfig(json).sites,
      sourcePath: getOptionalFlag(flags, "path"),
      json,
      printJson,
    });
    return;
  }

  if (group === "site" && (command === "drain" || command === "undrain")) {
    runPhisSiteDrainCommand({
      drain: command === "drain",
      siteKey: getRequiredFlag(flags, "key"),
      instance: getOptionalFlag(flags, "instance"),
      json,
      printJson,
    });
    return;
  }

  if (group === "site" && command === "locale") {
    const localeAction = remaining[0]?.trim().toLowerCase();
    if (localeAction === "add") {
      await addSiteLocale(flags, json);
      return;
    }
    if (localeAction === "del") {
      await deleteSiteLocale(flags, json);
      return;
    }

    throw new Error("Unsupported site locale command.");
  }

  if (group === "site" && command === "config") {
    const target = remaining[0];
    if (!target) {
      throw new Error("Missing site config target.");
    }

    if (target === "set") {
      const subject = remaining[1]?.trim().toLowerCase();
      if (subject === "user") {
        await setSiteServiceAccountOverride(flags, json);
        return;
      }
      if (subject !== "source") {
        throw new Error("Unsupported site config set target.");
      }

      await setSiteSourceOverride(flags, json);
      return;
    }

    if (target === "add") {
      await addSiteInstance(flags, json);
      return;
    }

    if (target === "del") {
      await deleteSiteInstancesByHost(flags, json);
      return;
    }

    await printSiteConfig(target, flags, json);
    return;
  }

  if (group === "operator" && command === "list") {
    printSuperUsers(flags, json);
    return;
  }

  if (group === "operator" && command === "add") {
    await addSuperUser(flags, json);
    return;
  }

  if (group === "operator" && command === "del") {
    await deleteSuperUser(flags, json);
    return;
  }

  if (group === "operator" && command === "passwd") {
    await updateSuperUserPassword(flags, json);
    return;
  }

  if (group === "operator" && command === "secret") {
    ensureOperatorSecretCommand(json);
    return;
  }

  if (group === "operator" && command === "enable") {
    await setSuperUserEnabled(flags, true, json);
    return;
  }

  if (group === "operator" && command === "disable") {
    await setSuperUserEnabled(flags, false, json);
    return;
  }

  if (group === "auth" && command === "import-secrets") {
    const runtimePath = getConfigPaths().runtime;
    const raw = JSON.parse(readFileSync(runtimePath, "utf8")) as {
      auth?: { secrets?: Record<string, string> };
    };
    const secrets = raw.auth?.secrets ?? {};
    const result = await importPhiAuthSecrets(
      getPool(),
      secrets,
      requireSecretKeyring().current,
      buildPhiAuthSecretReference,
    );

    // The file loses the field once the rows exist, so nothing can read a stale plaintext afterwards.
    if (result.entries.some((entry) => entry.status === "imported")) {
      const remaining = { ...raw, auth: { ...raw.auth } };
      delete remaining.auth.secrets;
      if (Object.keys(remaining.auth).length === 0) {
        delete (remaining as { auth?: unknown }).auth;
      }
      writeFileSync(runtimePath, `${JSON.stringify(remaining, null, 2)}\n`, "utf8");
    }

    if (json) {
      printJson({ ok: true, action: "auth.import-secrets", ...result });
    } else if (result.entries.length === 0) {
      console.log(`No authentication secrets left in ${runtimePath}.`);
    } else {
      for (const entry of result.entries) {
        console.log(`${entry.status}: ${entry.legacyReference} -> ${entry.reference}`);
      }
      console.log(`Rewrote ${result.rewritten} stored reference(s).`);
    }
    return;
  }

  if (group === "auth" && command === "provider") {
    const subcommand = remaining[0];
    const siteKey = getRequiredFlag(flags, "site").toLowerCase();
    const site = await getPhiCliSiteByKey(getPool(), siteKey);
    if (!site) throw new Error(`Site ${siteKey} does not exist.`);
    const result = await runPhisAuthProviderCommand({
      pool: getPool(),
      site,
      subcommand,
      flags,
      keyring: requireSecretKeyring,
      stdin: readAuthProviderSecretStdin,
    });
    if (json) printJson({ ok: true, action: `auth.provider.${subcommand}`, ...result.data });
    else for (const line of result.lines) console.log(line);
    return;
  }

  if (group === "auth" && command === "restore-preset") {
    const result = await restoreFirstPartyAuthPreset(
      getPool(),
      getRequiredFlag(flags, "site"),
    );
    if (json) {
      printJson(result);
    } else {
      console.log(`Restored ${result.moduleId} for site ${result.site}.`);
      for (const area of result.areas) {
        const removed = area.removedProviderModuleIds.length > 0
          ? `; deactivated ${area.removedProviderModuleIds.join(", ")}`
          : "";
        const state = area.changed ? "changed" : "already effective";
        console.log(`  ${area.area}: ${area.source} (${state})${removed}`);
      }
      for (const page of result.pagePresets) {
        const restored = page.restoredFromDeleted ? "; undeleted" : "";
        console.log(`  ${page.area}/${page.presetKey}: ${page.changed ? "cleared" : "already effective"}${restored}`);
      }
      console.log(`  Public /login owner: ${result.publicLoginOwner}`);
      for (const warning of result.warnings) {
        console.log(`  warning: ${warning}`);
      }
    }
    return;
  }

  if (group === "secret" && command === "init-key") {
    const paths = getConfigPaths();
    const runtime = readPhiRuntimeConfigSync(configRoot);
    if (runtime.secrets?.encryptionKey?.trim()) {
      throw new Error(
        "A secret encryption key is already configured. Replacing it would orphan every stored " +
        "secret; rotate it with `phis secret rotate-key`.",
      );
    }
    writePhiRuntimeConfigSync({
      ...runtime,
      secrets: {
        ...runtime.secrets,
        encryptionKey: createPhiSecretEncryptionKey(),
        encryptionKeyVersion: PHI_SECRET_INITIAL_KEY_VERSION,
      },
    }, configRoot);
    const result = {
      ok: true,
      action: "secret.init-key",
      keyVersion: PHI_SECRET_INITIAL_KEY_VERSION,
      path: paths.runtime,
    };
    if (json) {
      printJson(result);
    } else {
      console.log(`Wrote a version ${PHI_SECRET_INITIAL_KEY_VERSION} secret encryption key to ${paths.runtime}.`);
      console.log("Every serving instance needs this file before it can read a stored secret.");
    }
    return;
  }

  if (group === "secret" && command === "set") {
    const { reference, siteId } = await resolveSecretIdentity(flags);
    const record = await writePhisSecretWithDb(getPool(), {
      reference,
      value: await readSecretValue(flags),
      key: requireSecretKeyring().current,
      siteId,
    });
    if (json) {
      printJson({ ok: true, action: "secret.set", ...record });
    } else {
      console.log(`Stored ${record.reference} (key version ${record.keyVersion}).`);
    }
    return;
  }

  if (group === "secret" && command === "list") {
    const addonId = getOptionalFlag(flags, "addon");
    const siteKey = getOptionalFlag(flags, "site");
    const site = siteKey ? await getSiteByKey(siteKey) : null;
    const records = await listPhisSecretsWithDb(getPool(), {
      ...(site ? { siteId: site.id } : {}),
      ...(addonId ? { addonId } : {}),
    });
    if (json) {
      printJson({ ok: true, action: "secret.list", secrets: records });
    } else if (records.length === 0) {
      console.log("No secrets stored.");
    } else {
      for (const record of records) {
        console.log(`${record.reference}  key v${record.keyVersion}  updated ${record.updatedAt}`);
      }
    }
    return;
  }

  if (group === "secret" && command === "export") {
    const { reference } = await resolveSecretIdentity(flags);
    const result = await exportPhisSecret({
      pool: getPool(),
      reference,
      keyring: requireSecretKeyring(),
      out: getRequiredFlag(flags, "out"),
      reason: getRequiredFlag(flags, "reason"),
      io: PHIS_SECRET_EXPORT_IO,
    });
    if (json) printJson(result);
    else console.log(`Wrote ${result.reference} to ${result.file} (0600, ${result.bytes} bytes); the export is in the journal.`);
    return;
  }

  if (group === "secret" && command === "check" && getOptionalFlag(flags, "name") === undefined) {
    // Without --name: where the key rotation stands (`phis secret rotate-key`, `reencrypt`).
    const result = await checkPhisSecretKeys(getPool(), secretRuntimeIo());
    if (json) printJson({ ok: result.ok, action: "secret.check", ...result.data });
    else for (const line of result.lines) console.log(line);
    if (!result.ok) process.exitCode = 1;
    return;
  }

  if (group === "secret" && command === "rotate-key") {
    const result = rotatePhisSecretKey(secretRuntimeIo());
    if (json) printJson({ ok: true, action: "secret.rotate-key", ...result.data });
    else for (const line of result.lines) console.log(line);
    return;
  }

  if (group === "secret" && command === "reencrypt") {
    const batch = getOptionalFlag(flags, "batch");
    const batchSize = batch === undefined ? undefined : Number(batch);
    if (batchSize !== undefined && (!Number.isSafeInteger(batchSize) || batchSize < 1)) {
      throw new Error("--batch must be a positive whole number of rows.");
    }
    const result = await reencryptPhisSecrets(getPool(), secretRuntimeIo(), batchSize);
    if (json) printJson({ ok: result.ok, action: "secret.reencrypt", ...result.data });
    else for (const line of result.lines) console.log(line);
    if (!result.ok) process.exitCode = 1;
    return;
  }

  if (group === "secret" && command === "drop-previous-keys") {
    const result = await dropPhisPreviousSecretKeys(getPool(), secretRuntimeIo());
    if (json) printJson({ ok: true, action: "secret.drop-previous-keys", ...result.data });
    else for (const line of result.lines) console.log(line);
    return;
  }

  if (group === "secret" && command === "instance") {
    // The command table admits no flag that carries a value: the fields come from --fields-file or standard input.
    const subcommand = remaining[0];
    const site = await getSiteByKey(getRequiredFlag(flags, "site"));
    const addons = readSecretInstanceAddons();
    const result = await runPhisSecretInstanceCommand({
      pool: getPool(),
      site,
      addons,
      subcommand,
      flags,
      keyring: requireSecretKeyring,
      stdin: readSecretInstanceStdin,
    });
    if (json) printJson({ ok: true, action: `secret.instance.${subcommand}`, ...result.data });
    else for (const line of result.lines) console.log(line);
    return;
  }

  if (group === "secret" && command === "check") {
    const { reference } = await resolveSecretIdentity(flags);
    let status: "configured" | "missing" | "unreadable" = "missing";
    try {
      status = (await readPhisSecretWithDb(getPool(), reference, requireSecretKeyring()))
        ? "configured"
        : "missing";
    } catch {
      // A secret that exists but cannot be decrypted is not the same as one nobody configured, and an
      // operator needs to be able to tell them apart without ever seeing the value.
      status = "unreadable";
    }
    if (json) {
      printJson({ ok: status !== "unreadable", action: "secret.check", reference, status });
    } else {
      console.log(`${reference}: ${status}`);
    }
    if (status === "unreadable") {
      process.exitCode = 1;
    }
    return;
  }

  if (group === "secret" && command === "del") {
    const { reference } = await resolveSecretIdentity(flags);
    const removed = await deletePhisSecretWithDb(getPool(), reference);
    if (json) {
      printJson({ ok: true, action: "secret.del", reference, removed });
    } else {
      console.log(removed ? `Removed ${reference}.` : `${reference} was not stored.`);
    }
    return;
  }

  if (group === "instance") {
    /*
     * What the fleet says about itself, read rather than polled.
     *
     * Section 17 has each instance report its own release, Add-on digest and readiness, so this is the
     * only way to see whether a rollout finished: two rows with different release ids are a deployment
     * mid-flight, and a row that is not ready is a host the load balancer should not be sending to.
     * Nothing here contacts a host -- if an instance has stopped writing, that silence is the answer.
     */
    if (command === "list") {
      const staleAfter = readSecondsFlag(flags, "stale-after", 90);
      const instances = await listPhisServerInstances(getPool(), staleAfter);
      // A rollout that has not converged is the one thing a caller runs this for, so it is the exit code
      // and the JSON answer too -- not only a line of text after the table.
      const releaseCount = new Set(instances.map((instance) => instance.releaseBuildId)).size;
      const addonSetCount = new Set(instances.map((instance) => instance.addonManifestDigest)).size;
      const converged = releaseCount <= 1 && addonSetCount <= 1;
      if (!converged) {
        process.exitCode = 1;
      }
      if (json) {
        printJson({
          ok: converged,
          action: "instance.list",
          staleAfterSeconds: staleAfter,
          converged,
          releaseCount,
          addonSetCount,
          instances,
        });
        return;
      }
      if (instances.length === 0) {
        console.log("No instance has reported. Nothing has run this release yet.");
        return;
      }
      for (const instance of instances) {
        const addons = Object.entries(instance.addonPackages)
          .map(([addonId, version]) => `${addonId}@${version}`)
          .join(" ");
        console.log(
          `${instance.instanceId}  release=${instance.releaseBuildId}  ` +
          `ready=${instance.ready ? "true" : "false"}  seen=${instance.lastSeenAt}`,
        );
        console.log(`    addons=${addons || "none"}  digest=${instance.addonManifestDigest}`);
      }
      if (releaseCount > 1) {
        console.log(`${releaseCount} releases are serving at once; a rollout has not finished.`);
      }
      if (addonSetCount > 1) {
        console.log(
          `${addonSetCount} Add-on sets are serving at once; an artifact has not reached every instance.`,
        );
      }
      return;
    }

    if (command === "drain") {
      /*
       * Withdraws readiness on the way down, run by whatever stops the process.
       *
       * It is not a signal handler inside the runtime because Next installs its own and exits; a
       * handler racing that usually loses and always looks as though it had not. Doing it from outside
       * is also the right order -- traffic should stop before the process does -- and it is what the
       * packaged `debian/phis@.service` calls in ExecStop. The row stays: an operator looking afterwards should still see
       * that this instance was here and when it left.
       */
      const instanceId = getOptionalFlag(flags, "id") ?? resolvePhisInstanceId(configRoot);
      await markPhisServerInstanceStopped(getPool(), instanceId);
      if (json) {
        printJson({ ok: true, action: "instance.drain", instanceId });
      } else {
        console.log(`${instanceId} no longer reports ready.`);
      }
      return;
    }

    if (command === "prune") {
      const forgetAfter = readSecondsFlag(flags, "forget-after", 60 * 60 * 24 * 30);
      const removed = await prunePhisServerInstances(getPool(), forgetAfter);
      if (json) {
        printJson({ ok: true, action: "instance.prune", forgetAfterSeconds: forgetAfter, removed });
      } else {
        console.log(`Forgot ${removed} instance(s) silent for more than ${forgetAfter}s.`);
      }
      return;
    }

    throw new Error(`Unknown instance command: ${command}. Use list, drain or prune.`);
  }

  if (group === "maintain") {
    /*
     * Cleanup that nobody is waiting for, run because an operator said so.
     *
     * The other kind -- state a request needs the result of -- belongs to that request and stays there;
     * `AGENTS.md` says so and this command is not a way around it. What lands here repairs a figure or
     * removes something nothing points at, is bounded, and gives the same answer run twice.
     */
    const dryRun = Boolean(flags.get("dry-run"));
    const only = typeof flags.get("task") === "string" ? String(flags.get("task")) : null;
    if (flags.get("list") === true) {
      const tasks = PHI_MAINTENANCE_TASKS.map((task) => ({ id: task.id, summary: task.summary }));
      if (json) {
        printJson({ ok: true, action: "maintain.list", tasks });
      } else {
        for (const task of tasks) {
          console.log(`${task.id.padEnd(20)} ${task.summary}`);
        }
      }
      return;
    }

    const readMaintenanceSecret = (reference: string) =>
      readPhisSecretWithDb(getPool(), reference, requireSecretKeyring());
    const reports = await runPhiMaintenance(getPool(), {
      only,
      dryRun,
      resolvedNoticeRetentionDays: readPhiNoticeResolvedRetentionDays(readCliMergedConfig()),
      secretInstanceListeners: listPhisSecretInstanceListenersOf(
        Object.fromEntries(readSecretInstanceAddons().map((entry) => [entry.addonId, { flags: entry.flags, manifest: entry.manifest }])),
      ),
      recoverPayments: (dryRun) => recoverPhisPayments(configRoot, getPool(), readMaintenanceSecret, dryRun),
      pruneCdnUploads: (dryRun) => prunePhisCdnUploadsForCli(
        { root: configRoot, pool: getPool(), readSecret: readMaintenanceSecret }, { dryRun },
      ),
      // The same way `addon storage --recount` reaches a store; a Provider this process cannot list is
      // reported by the task rather than failing the run.
      openStore: (site) => resolvePhiStorageObjectAdapter(
        configRoot, site.providerId, site.config, site.secretReference, readMaintenanceSecret,
      ),
    });
    const failed = reports.filter((report) => report.error);
    if (json) {
      printJson({ ok: failed.length === 0, action: "maintain", dryRun, tasks: reports });
    } else {
      for (const report of reports) {
        console.log(
          report.error
            ? `${report.id}: could not run -- ${report.error}`
            : `${report.id}: ${report.detail}`,
        );
      }
      if (dryRun) {
        console.log("Nothing was changed.");
      }
    }
    if (failed.length > 0) {
      process.exitCode = 1;
    }
    return;
  }

  if (group === "page" && command === "list") {
    // Reads only: the Pages the Site itself stores (CONTENT.md, Reset).
    const siteKey = getRequiredFlag(flags, "site");
    const pages = await listPhiStoredPages(getPool(), { siteKey, area: getOptionalFlag(flags, "area") ?? null });
    if (json) {
      printJson({ ok: true, action: "page.list", site: siteKey, pages });
      return;
    }
    if (pages.length === 0) console.log(`${siteKey} stores no Page.`);
    for (const page of pages) {
      const what = page.ownerModuleId ? `preset ${page.presetKey} of ${page.ownerModuleId}` : (page.path ?? "-");
      console.log(
        `${page.area}  ${what}  published ${page.publishedRevisionId ?? "-"}  draft ${page.workingDraftRevisionId ?? "-"}`
          + `${page.tombstoned ? "  tombstoned" : ""}  updated ${page.updatedAt}`,
      );
    }
    return;
  }

  if (group === "page" && command === "reset") {
    // An editor's write: what the Builder's "Reset to preset" does (CONTENT.md, Reset). Without --force it
    // reports what would go and changes nothing, as `schema drop` and `db drop` do.
    const result = await resetPhiPageToPreset(getPool(), {
      siteKey: getRequiredFlag(flags, "site"),
      area: getRequiredFlag(flags, "area"),
      presetKey: getOptionalFlag(flags, "preset") ?? null,
      moduleId: getOptionalFlag(flags, "module") ?? null,
      path: getOptionalFlag(flags, "path") ?? null,
      confirmed: flags.get("force") === true,
      dryRun: flags.get("dry-run") === true,
    });
    if (json) {
      printJson({ ok: true, action: "page.reset", ...result });
      return;
    }
    const { page } = result;
    const label = `${page.ownerModuleId} preset ${page.presetKey} in Area ${page.area} of ${result.site}`;
    const detail = `scope ${page.scopeId}, ${result.revisions} revision(s), published ${page.publishedRevisionId ?? "-"}, draft ${page.workingDraftRevisionId ?? "-"}`;
    if (result.dryRun) {
      console.log(`Would delete the Site's own version of ${label} (${detail}); the preset would answer again.`);
      if (flags.get("dry-run") !== true) console.log("Nothing was changed. Pass --force to delete it.");
    } else {
      console.log(`Deleted the Site's own version of ${label} (${detail}); the preset answers again.`);
    }
    return;
  }

  if (group === "translations" && command === "status") {
    // Reads only: how far each locale covers the store (TRANSLATIONS.md, "Translating through a file").
    const locales = (getOptionalFlag(flags, "locale") ?? "").split(",").map((entry) => entry.trim()).filter(Boolean);
    const status = await readPhiTranslationStatus(getPool(), { siteKey: getOptionalFlag(flags, "site") ?? null, locales });
    if (json) {
      printJson({ ok: true, action: "translations.status", ...status });
      return;
    }
    console.log(`${status.store}: ${status.messages} messages.`);
    for (const row of status.locales) {
      console.log(`  ${row.locale}: ${row.translated} translated, ${row.missing} missing.`);
    }
    return;
  }

  if (group === "translations" && command === "export") {
    const file = await exportPhiTranslations(getPool(), {
      locale: getRequiredFlag(flags, "locale"),
      siteKey: getOptionalFlag(flags, "site") ?? null,
      missing: flags.has("missing"),
    });
    const content = `${JSON.stringify(file, null, 2)}\n`;
    const out = getOptionalFlag(flags, "out");
    if (!out) {
      process.stdout.write(content);
      return;
    }
    // A new file only: an export never replaces a file somebody may be translating.
    writeFileSync(out, content, { encoding: "utf8", flag: "wx" });
    if (json) {
      printJson({ ok: true, action: "translations.export", path: out, store: file.store, locale: file.locale, entries: file.entries.length });
      return;
    }
    console.log(`Wrote ${file.entries.length} messages of ${file.store} for ${file.locale} to ${out}.`);
    return;
  }

  if (group === "translations" && command === "import") {
    const filePath = getRequiredFlag(flags, "file");
    const add = flags.has("add");
    const replaceSource = flags.has("replace-source");
    const file = readPhiTranslationExchangeFile(readFileSync(filePath, "utf8"), { add, replaceSource });
    const result = await importPhiTranslations(getPool(), file, {
      siteKey: getOptionalFlag(flags, "site") ?? null,
      add,
      replaceSource,
      overwrite: flags.has("overwrite"),
      dryRun: flags.has("dry-run"),
    });
    if (json) {
      printJson({ ok: result.counts.refused === 0, action: "translations.import", ...result });
    } else {
      const c = result.counts;
      console.log(
        `${result.dryRun ? "Would write" : "Wrote"} ${result.store} ${result.locale}: `
          + `${add ? `${c.created} created (new messages), ` : ""}${c.written} ${add ? "filled" : "new"}, ${c.replaced} replaced, `
          + `${replaceSource ? `${c.sourceReplaced} source replaced, ` : ""}`
          + `${c.unchanged} unchanged, ${c.kept} kept (already translated; --overwrite replaces them), ${c.refused} refused.`,
      );
      if (result.dryRun) for (const entry of result.created) console.log(`  would create [${entry.ctx}] ${entry.msg}`);
      for (const entry of result.sourceReplaced) {
        console.log(`  ${result.dryRun ? "would replace" : "replaced"} source [${entry.ctx}] ${entry.msg}`);
        console.log(`    from character ${entry.differsAt}, was: ${entry.oldExcerpt}`);
        console.log(`    from character ${entry.differsAt}, now: ${entry.newExcerpt}`);
        if (entry.dropped.length === 0) console.log(`    no answer in another locale to drop`);
        for (const answer of entry.dropped) {
          console.log(`    ${result.dryRun ? "would drop" : "dropped"} ${answer.locale}: ${answer.translation}`);
        }
      }
      for (const entry of result.refused) console.log(`  refused [${entry.ctx}] ${entry.msg}: ${entry.reason}`);
    }
    if (result.counts.refused > 0) process.exitCode = 1;
    return;
  }

  if (group === "translations" && command === "usage") {
    // Reads only: which texts nothing has read in a while (TRANSLATIONS.md, "When a message was last read").
    const days = parsePhiUsageDays(flags.get("unused-for"), 90);
    const examplesRaw = getOptionalFlag(flags, "examples");
    const examples = examplesRaw == null ? 5 : Number(examplesRaw);
    if (!Number.isInteger(examples) || examples < 0) {
      throw new Error(`--examples takes a whole number, not "${examplesRaw}".`);
    }
    const stores = await readPhiTranslationUsage(getPool(), {
      days,
      siteKey: getOptionalFlag(flags, "site") ?? null,
      examples,
    });
    if (json) {
      printJson({ ok: true, action: "translations.usage", unusedForDays: days, stores });
      return;
    }
    for (const store of stores) {
      const since = store.trackedSince ? `tracked since ${store.trackedSince}` : "nothing tracked yet";
      console.log(
        `${store.store}: ${store.messages} messages, ${store.readWithin} read in the last ${days} days, `
          + `${store.unread} unread for longer (${store.unreadCharacters} characters); ${since}.`,
      );
      for (const example of store.examples) {
        const last = example.lastUsedOn ? `last read ${example.lastUsedOn}` : "never read since tracking began";
        console.log(`  [${example.ctx || "-"}] ${JSON.stringify(example.msg)}  (${last}, created ${example.createdOn})`);
      }
    }
    if (stores.some((store) => !store.trackedSince)) {
      console.log("A store tracked for fewer days than asked about reads as unread; nothing is deleted by this.");
    }
    return;
  }

  if (group === "media" && command === "import") {
    /*
     * Posted to the serving instance, as `addon command` is: the Storage Service lives there. Every file
     * is checked here first; then the Folder is resolved once and each file streamed as its own import.
     */
    const siteKey = getRequiredFlag(flags, "site").toLowerCase();
    const files = readMediaImportFiles(parsed.lists.get("file") ?? []);
    const folderFlag = getOptionalFlag(flags, "folder");
    const folder = folderFlag ? parsePhisMediaImportFolder(folderFlag) : null;
    const alt = readMediaImportText(getOptionalFlag(flags, "alt"), "alt");
    const title = readMediaImportText(getOptionalFlag(flags, "title"), "title");
    const apiBaseUrl = readApiBaseUrlFlag(flags, "media import");
    const internalToken = readCliMergedConfig().api?.internalToken?.trim() ?? "";
    if (!internalToken) {
      throw new Error("Missing api.internalToken; an import is run through the serving instance.");
    }
    const report = await importMediaFiles({ apiBaseUrl, internalToken, siteKey }, { files, folder, alt, title });
    if (json) {
      printJson(report.items);
    } else {
      console.log(formatMediaImportReport(report));
    }
    if (report.refused > 0) {
      if (!json) console.error(`${report.refused} of ${report.items.length} file(s) were refused by Core; the others are imported.`);
      process.exitCode = 1;
    }
    return;
  }

  if (group === "media" && command === "check") {
    const fix = Boolean(flags.get("fix"));
    const pruneStaging = Boolean(flags.get("prune-staging"));
    const roots = await checkPhiMediaOwnership(getPool(), { fix });
    const findings = roots.reduce((total, root) => total + root.findings.length, 0);
    const staging = await findPhiMediaOrphanedLocalStaging(getPool(), {
      minAgeDays: PHI_MEDIA_STORAGE_LIFECYCLE_DAYS,
      prune: pruneStaging,
    });
    const orphans = staging.reduce((total, root) => total + root.orphans.length, 0);
    if (json) {
      printJson({
        ok: (findings === 0 || fix) && (orphans === 0 || pruneStaging),
        action: "media.check",
        fix,
        roots,
        staging,
      });
      if ((findings > 0 && !fix) || (orphans > 0 && !pruneStaging)) {
        process.exitCode = 1;
      }
      return;
    }
    for (const root of staging) {
      if (root.orphans.length === 0) continue;
      console.log(
        pruneStaging
          ? `${root.rootDir}: removed ${root.removed} staged file(s) no upload session names.`
          : `${root.rootDir}: ${root.orphans.length} staged file(s) older than ${PHI_MEDIA_STORAGE_LIFECYCLE_DAYS} `
            + "day(s) that no upload session names.",
      );
      for (const orphan of root.orphans.slice(0, 5)) {
        console.log(`  ${orphan.key}  (${orphan.ageDays} d)`);
      }
      if (root.orphans.length > 5) {
        console.log(`  ... and ${root.orphans.length - 5} more`);
      }
    }
    if (orphans > 0 && !pruneStaging) {
      console.log("Run `phis media check --prune-staging` to remove them.");
      process.exitCode = 1;
    }
    for (const root of roots) {
      if (root.missing) {
        console.log(`${root.rootDir}: missing (named by Storage Profile ${root.profiles.join(", ")})`);
        continue;
      }
      const owner = `${root.expectedUid}:${root.expectedGid}`;
      if (root.findings.length === 0) {
        console.log(`${root.rootDir}: ${root.scanned} entries, all owned by ${owner}.`);
        continue;
      }
      console.log(
        fix
          ? `${root.rootDir}: repaired ${root.fixed} of ${root.scanned} entries to ${owner}.`
          : `${root.rootDir}: ${root.findings.length} of ${root.scanned} entries are not owned by ${owner}.`,
      );
      for (const finding of root.findings.slice(0, 5)) {
        console.log(`  ${finding.path}  (${finding.uid}:${finding.gid})`);
      }
      if (root.findings.length > 5) {
        console.log(`  ... and ${root.findings.length - 5} more`);
      }
    }
    if (findings > 0 && !fix) {
      console.log("Run `phis media check --fix` to give them back to the Server's own account.");
      process.exitCode = 1;
    }
    return;
  }

  if (group === "licenses" && command === "check") {
    const report = checkPhiDependencyLicenses({ packageDir: getOptionalFlag(flags, "package") });
    if (json) {
      printJson({ ok: report.blocking.length === 0, action: "licenses.check", ...report });
      if (report.blocking.length > 0) {
        process.exitCode = 1;
      }
      return;
    }
    console.log(
      `${report.packageName}: ${report.scannedProduction} production and ${report.scannedDevelopment} development dependencies.`,
    );
    if (report.findings.length === 0) {
      console.log("Every one of them is permissively licensed.");
      return;
    }
    for (const finding of report.findings) {
      const marker = finding.scope === "development" ? "build only" : finding.acknowledged ? "accepted" : "BLOCKING";
      console.log(`  [${marker}] ${finding.name}@${finding.version} -- ${finding.license} (${finding.licenseClass})`);
      if (finding.acknowledged) {
        console.log(`      ${finding.acknowledged}`);
      }
    }
    if (report.blocking.length > 0) {
      console.log(
        "\nThese reach a distributed artifact and have not been accepted. Either drop them, or record" +
          " the obligation in THIRD-PARTY-NOTICES.md and add it to ACKNOWLEDGED in src/cli/licenses.mts.",
      );
      process.exitCode = 1;
    }
    return;
  }

  if (group === "payment" && command === "profile") {
    const result = await runPhisPaymentProfileCommand(configRoot, getPool(), remaining[0] ?? "", flags, readPaymentSecret);
    if (json) printJson({ ok: true, action: `payment.profile.${remaining[0]}`, ...result });
    else console.log(JSON.stringify(result, null, 2));
    return;
  }

  if (group === "product") {
    const result = await runPhisProductCommand(configRoot, getPool(), [command ?? "", ...remaining], flags);
    if (json) printJson({ ok: true, action: `product.${[command, ...remaining].filter(Boolean).join(".")}`, ...result.data });
    else for (const line of result.lines) console.log(line);
    return;
  }

  if (group === "billing") {
    const result = await runPhisBillingCommand(configRoot, getPool(), [command ?? "", ...remaining], flags);
    if (json) printJson({ ok: true, action: `billing.${[command, ...remaining].filter(Boolean).join(".")}`, ...result.data });
    else for (const line of result.lines) console.log(line);
    return;
  }

  if (group === "tax") {
    // A tax service's or rate source's credential is read the way a payment Provider's is.
    const result = await runPhisTaxCommand(configRoot, getPool(), [command ?? "", ...remaining], flags, readPaymentSecret);
    if (json) printJson({ ok: true, action: `tax.${[command, ...remaining].filter(Boolean).join(".")}`, ...result.data });
    else for (const line of result.lines) console.log(line);
    return;
  }

  if (group === "entitlement") {
    const result = await runPhisEntitlementCommand(configRoot, getPool(), [command ?? "", ...remaining], flags);
    if (json) printJson({ ok: true, action: `entitlement.${[command, ...remaining].filter(Boolean).join(".")}`, ...result.data });
    else for (const line of result.lines) console.log(line);
    return;
  }

  if (group === "api") {
    const result = await runPhisApiCommand({ root: configRoot, pool: getPool() }, command, flags);
    if (json) {
      printJson(result);
      return;
    }
    if (result.action === "api.nginx") {
      if (!result.written) process.stdout.write(result.content);
      else console.log(`Wrote ${result.written.path} for ${result.host} and reloaded nginx.`);
    } else {
      console.log(`Obtained a certificate for ${result.host} and wrote ${result.written.path}.`);
    }
    return;
  }

  if (group === "cdn") {
    const readStorageSecret = (reference: string) =>
      readPhisSecretWithDb(getPool(), reference, requireSecretKeyring());
    const result = await runPhisCdnCommand({
      root: configRoot,
      pool: getPool(),
      readSecret: readStorageSecret,
      writeSecret: async ({ reference, value, siteId }) => {
        await writePhisSecretWithDb(getPool(), { reference, value, key: requireSecretKeyring().current, siteId });
      },
      deleteSecret: (reference) => deletePhisSecretWithDb(getPool(), reference),
    }, command, flags, remaining);
    if (json) {
      printJson(result);
      return;
    }
    printCdnResult(result);
    return;
  }

  if (group === "storage") {
    // The CLI already holds the encryption key; `secret check` decrypts with the same call. A Provider
    // that has to write a bucket rule needs its credential, and there is no reason to reach for the
    // Server to get it.
    const readStorageSecret = (reference: string) =>
      readPhisSecretWithDb(getPool(), reference, requireSecretKeyring());
    const handlers = {
      list: () => listStorageProfiles(getPool(), flags),
      add: () => addStorageProfile(configRoot, getPool(), flags, readStorageSecret),
      set: () => setStorageProfile(configRoot, getPool(), flags, readStorageSecret),
      use: () => useStorageProfile(getPool(), flags),
      disable: () => setStorageProfileEnabled(getPool(), flags, false),
      enable: () => setStorageProfileEnabled(getPool(), flags, true),
      del: () => removeStorageProfile(getPool(), flags),
      cors: async () => ({
        ok: true,
        action: "storage.cors" as const,
        storages: await reconcileStoragePolicies(configRoot, getPool(), readStorageSecret),
      }),
      probe: () => probeStorageProfiles(configRoot, getPool(), flags, readStorageSecret),
    } as const;
    const handler = handlers[command as keyof typeof handlers];
    if (!handler) {
      throw new Error("Unknown storage command. Use: list, add, set, use, disable, enable, del, cors, probe");
    }
    const result = await handler();
    if (json) {
      printJson(result);
      return;
    }
    if (result.action === "storage.list") {
      for (const profile of result.profiles) {
        console.log(
          `${profile.key}  #${profile.id}  ${profile.providerId}` +
          `${profile.disabled ? "  DISABLED (delivers, takes no uploads)" : ""}` +
          `${profile.secretReference ? `  secret=${profile.secretReference}` : ""}`,
        );
        console.log(`  ${JSON.stringify(profile.config)}`);
      }
      for (const space of result.spaces) {
        console.log(`space #${space.spaceId} (${space.scope}) uses profile #${space.defaultStorageProfileId}`);
      }
    } else if (result.action === "storage.use") {
      console.log(`Site Space of ${result.site} now writes new uploads to "${result.key}".`);
      console.log(result.note);
      if (result.warning) console.log(`WARNING: ${result.warning}`);
    } else if (result.action === "storage.disable" || result.action === "storage.enable") {
      console.log(`Storage Profile "${result.key}" on ${result.site} is ${result.action === "storage.enable" ? "enabled" : "disabled"}.`);
      console.log(result.note);
    } else if (result.action === "storage.cors") {
      for (const storage of result.storages) {
        console.log(
          storage.applied
            ? `${storage.identity}: CORS ${storage.origins.join(" ") || "(no origin, rule removed)"}`
            : `${storage.identity}: CORS FAILED ${storage.error}`,
        );
        // Named apart, because a storage may take one rule and refuse the other -- and a missing lifecycle
        // rule is what leaves an unfinished upload being paid for with nothing able to find it.
        console.log(
          storage.lifecycleApplied
            ? `  lifecycle: abort unfinished uploads, expire staging under ` +
              `${storage.stagingKeyPrefixes.join(" ") || "(nothing)"}`
            : `  lifecycle: FAILED ${storage.lifecycleError}`,
        );
        if (!storage.lifecycleApplied) {
          printLifecycleRefusedWarning(storage.identity);
        }
      }
    } else if (result.action === "storage.del") {
      console.log(`Removed Storage Profile "${result.key}" from ${result.site}.`);
    } else if (result.action === "storage.probe") {
      for (const profile of result.profiles) {
        console.log(
          `${profile.key}  ${profile.providerId}  ` +
          (profile.probed
            ? `${((profile.flags ?? 0) & PhisMediaStorageProbeFlag.Writable) !== 0 ? "writable" : "NOT WRITABLE"}, ` +
              `verifies ${profile.verifiedAlgorithms?.length ? profile.verifiedAlgorithms.join("/") : "nothing"}, ` +
              `recording ${profile.chosenAlgorithm ?? "no digest of its own"}`
            : "not probed"),
        );
        for (const finding of profile.findings) {
          console.log(`  ${finding}`);
        }
        if (profile.probed && profile.chosenAlgorithm === "sha512") {
          // The one choice under which a direct upload carries nothing: the Client's digests are SHA-256.
          console.log(
            "  WARNING: this storage verifies SHA-512 only. Bodies uploaded straight to it get no digest, so "
              + "duplicate detection never sees them.",
          );
        }
      }
    } else {
      console.log(
        `${result.action === "storage.add" ? "Added" : "Updated"} Storage Profile ` +
        `"${result.profile.key}" (#${result.profile.id}) on ${result.site}.`,
      );
      if (result.action === "storage.add") {
        if (result.provision) {
          console.log(`  bucket ${(result.provision.flags & PhisMediaStorageProvisionFlag.Created) !== 0 ? "created" : "already there"}, website ${result.provision.website}`);
          for (const finding of result.provision.findings) console.log(`  ${finding}`);
        }
        if (result.cdn) console.log("  A CDN Profile: attach it with phis cdn attach. No Space can write to it.");
      }
      for (const storage of result.policies) {
        console.log(
          storage.applied
            ? `  CORS ${storage.identity}: ${storage.origins.join(" ") || "(no origin, rule removed)"}`
            : `  CORS ${storage.identity}: FAILED ${storage.error}`,
        );
        console.log(
          storage.lifecycleApplied
            ? `  lifecycle ${storage.identity}: unfinished uploads aborted after ` +
              `${PHI_MEDIA_STORAGE_LIFECYCLE_DAYS} day(s), staging expired under ` +
              `${storage.stagingKeyPrefixes.join(" ") || "(nothing)"}`
            : `  lifecycle ${storage.identity}: FAILED ${storage.lifecycleError}`,
        );
        if (!storage.lifecycleApplied) {
          printLifecycleRefusedWarning(storage.identity);
        }
      }
    }
    return;
  }

  if (group === "module") {
    await runSiteModuleCommand(command, remaining, flags, json);
    return;
  }

  if (group === "addon" && command === "list") {
    const listed = listAddons(configRoot);
    // Per Site that asked for an Add-on and is not ready, with the settings still missing.
    const configuration = await previewAddonConfiguration(configRoot, getPool());
    const result = { ...listed, configuration };
    if (json) {
      printJson(result);
      if (!result.ok) process.exitCode = 1;
      return;
    }
    for (const entry of result.invalid) {
      console.log(`${entry.addonId}  DOES NOT VALIDATE against this release`);
      for (const issue of entry.issues) {
        console.log(`    ${issue}`);
      }
    }
    if (result.invalid.length > 0) {
      process.exitCode = 1;
    }
    if (result.addons.length === 0) {
      console.log("No server Add-ons installed.");
    } else {
      for (const addon of result.addons) {
        console.log(
          `${addon.addonId}  enabled=${(addon.flags & PhisAddonInstallationFlag.Enabled) !== 0 ? "true" : "false"}  package=${addon.packageName}@${addon.packageVersion}`,
        );
      }
      await reportAddonConfiguration(configuration);
    }
    return;
  }

  if (group === "addon" && command === "check") {
    const checked = await checkAddons(configRoot);
    /*
     * The required secrets that are unset, per Site the Add-on is enabled for (`addon` ones once): a
     * question of the database, asked only once every entry validated, as the rest needs the files alone.
     */
    const missingSecrets: ({ addonId: string } & Awaited<ReturnType<typeof findPhisAddonMissingSecrets>>[number])[] = [];
    if (checked.ok) {
      const siteKeys = new Map((await listPhiCliSites(getPool())).map((entry) => [entry.id, entry.key]));
      for (const { manifest } of readAddonDesiredState(configRoot).addons) {
        if (!(manifest.secrets ?? []).some((secret) => (secret.flags & PhisAddonSecretFlag.Required) !== 0)) continue;
        const enabledOn = (await readPhisAddonSiteStates(getPool(), manifest.addonId))
          .filter((entry) => entry.requestedEnabled).map((entry) => siteKeys.get(entry.siteId)).filter((key): key is string => !!key);
        for (const secret of await findPhisAddonMissingSecrets(getPool(), manifest, enabledOn)) missingSecrets.push({ addonId: manifest.addonId, ...secret });
      }
    }
    const configuration = checked.ok ? await previewAddonConfiguration(configRoot, getPool()) : [];
    const result = checked.ok ? { ...checked, missingSecrets, configuration } : checked;
    if (json) {
      printJson(result);
    } else if (result.ok) {
      console.log(`Validated ${result.addons.length} server Add-on(s).`);
      await reportAddonConfiguration(configuration);
      for (const secret of missingSecrets) {
        console.log(`  ${secret.addonId}: required ${secret.scope} secret ${secret.name} is not set${secret.siteKey ? ` for ${secret.siteKey}` : ""} (${secret.description}).`);
      }
      for (const search of result.unindexedSearches ?? []) {
        console.log(
          `  ${search.addonId}: query "${search.query}" searches ${search.table}.${search.column} ` +
          "with no text index on it, and will read the whole table.",
        );
      }
      reportAddonAuthority(result);
    } else {
      console.log(`${result.invalid?.length ?? 0} Add-on(s) no longer validate against this release:`);
      for (const entry of result.invalid ?? []) {
        console.log(`  ${entry.addonId}`);
        for (const issue of entry.issues) {
          console.log(`    ${issue}`);
        }
      }
      if (result.hint) {
        console.log(result.hint);
      }
    }
    if (!result.ok) {
      process.exitCode = 1;
    }
    return;
  }

  if (group === "addon" && command === "install") {
    const result = await installAddon(configRoot, flags);
    if (json) {
      printJson(result);
    } else {
      console.log(
        `Installed ${result.addon.addonId} disabled; reconcile and enable it after migrations.`,
      );
      reportAddonAuthority(result);
    }
    return;
  }

  if (group === "addon" && command === "upgrade") {
    const timeoutSeconds = readConvergenceTimeout(flags);
    const upgraded = await upgradeAddon(configRoot, flags);
    /*
     * What the new manifest makes of each Site's stored configuration, read now and written at
     * `addon reconcile`. A mandatory setting the release adds turns a ready Site "missing", and Core then
     * switches the Add-on's module off there; this is where the operator hears of it, before that happens.
     */
    const configuration = await previewAddonConfiguration(configRoot, getPool(), upgraded.addonId);
    const convergence = await awaitAddonConvergence(timeoutSeconds, json);
    const result = { ...upgraded, configuration, convergence };
    if (convergence && !convergence.converged) process.exitCode = 1;
    if (json) {
      printJson(result);
    } else {
      const moved = result.from === result.to
        ? `replaced ${result.addonId} ${result.to} in place`
        : `upgraded ${result.addonId} ${result.from} to ${result.to}`;
      console.log(
        `${moved}; run addon ${result.schemaChanged ? "migrate, then " : ""}reconcile for the deployed release.`,
      );
      if (result.previousArtifactKept) {
        console.log(`Kept ${result.previousArtifactKept} for a rollback.`);
      }
      await reportAddonConfiguration(configuration);
      reportAddonAuthority(result);
    }
    return;
  }

  if (group === "addon" && command === "remove") {
    const result = await removeAddon(configRoot, flags);
    if (json) {
      printJson(result);
    } else {
      console.log(`Removed ${result.addonId} (${result.packageName}).`);
    }
    return;
  }

  if (group === "schema") {
    await runCoreSchemaCommand(command, json, flags.get("force") === true);
    return;
  }

  if (group === "db" && command === "bootstrap") {
    await runDatabaseBootstrapCommand(flags, json);
    return;
  }

  if (group === "db" && command === "drop") {
    await runDatabaseDropCommand(flags, json);
    return;
  }

  if (group === "stage" && command === "remove") {
    await runStageRemoveCommand(flags, json);
    return;
  }

  if (group === "grant") {
    const result = await runPhisGrantCommand(configRoot, getPool(), command, flags, parsed.lists);
    if (json) printJson({ ok: true, action: `grant.${command}`, ...result.data });
    else for (const line of result.lines) console.log(line);
    return;
  }

  if (group === "addon" && command === "users") {
    const site = await getSiteByKey(getRequiredFlag(flags, "site"));
    const result = await runPhisAddonUsersCommand(getPool(), {
      site,
      addons: readAddonDesiredState(configRoot).addons,
      flags,
    });
    if (json) {
      printJson(result.data);
    } else {
      for (const line of result.lines) console.log(line);
    }
    return;
  }

  if (group === "addon" && command === "access-log") {
    const site = await getSiteByKey(getRequiredFlag(flags, "site"));
    const result = await runPhisAddonAccessLogCommand(getPool(), {
      site,
      addons: readAddonDesiredState(configRoot).addons,
      flags,
    });
    if (json) {
      printJson(result.data);
    } else {
      for (const line of result.lines) console.log(line);
    }
    return;
  }

  if (group === "addon" && command === "enable") {
    const timeoutSeconds = readConvergenceTimeout(flags);
    const enabled = await setAddonEnabled(configRoot, flags, true);
    const convergence = await awaitAddonConvergence(timeoutSeconds, json);
    const result = { ...enabled, convergence };
    if (convergence && !convergence.converged) process.exitCode = 1;
    if (json) {
      printJson(result);
    } else {
      console.log(
        `Prepared ${result.addon?.addonId} as enabled; run addon reconcile for the deployed release.`,
      );
    }
    return;
  }

  if (group === "addon" && command === "disable") {
    const result = await setAddonEnabled(configRoot, flags, false);
    if (json) {
      printJson(result);
    } else {
      console.log(
        `Prepared ${result.addon?.addonId} as disabled; run addon reconcile for the deployed release.`,
      );
    }
    return;
  }

  if (group === "addon" && command === "migrate") {
    const providers = await readPhisPaymentProviderRegistrations(configRoot, getPool());
    const result = await migrateAddons(configRoot, flags, getMigrationPool(), getServingRole());
    const paymentFeatures = await reprobeUpgradedPhisPaymentProviders(configRoot, getPool(), providers, readPaymentSecret);
    if (json) {
      printJson({ ...result, paymentFeatures });
    } else {
      reportPaymentReprobe(paymentFeatures);
      for (const outcome of result.outcomes) {
        if (outcome.action === "no-schema") {
          console.log(`${outcome.addonId} owns no tables.`);
        } else if (outcome.action === "unchanged") {
          console.log(`${outcome.addonId} is already at schema version ${outcome.appliedVersion}.`);
        } else if (outcome.action === "extended") {
          console.log(
            outcome.statements.length === 0
              ? `Recorded the new schema descriptor of ${outcome.addonId}; nothing in ${outcome.schemaName} had to change.`
              : `Extended ${outcome.schemaName} of ${outcome.addonId} to schema version ${outcome.appliedVersion}:`,
          );
          for (const statement of outcome.statements) {
            console.log(`  - ${statement}`);
          }
        } else {
          console.log(
            `Applied schema version ${outcome.appliedVersion} of ${outcome.addonId} into ` +
            `${outcome.schemaName}:`,
          );
          for (const statement of outcome.statements) {
            console.log(`  - ${statement}`);
          }
        }
      }
    }
    return;
  }

  if (group === "addon" && command === "owner") {
    /*
     * Succession, not sharing. One person maintains a vendor's entries and one day it is somebody else;
     * the rows move, and who wrote them does not.
     */
    const site = await getSiteByKey(getRequiredFlag(flags, "site"));
    const result = await transferAddonOwnership(flags, getPool(), site.id);
    if (json) {
      printJson(result);
    } else {
      const from = result.fromUserId === null ? "nobody" : `user ${result.fromUserId}`;
      console.log(
        `Moved ${result.rows} row(s) of ${result.addonId} on ${site.key} from ${from} ` +
        `to user ${result.toUserId}.`,
      );
      for (const entry of result.moved.filter((row) => row.rows > 0)) {
        console.log(`  ${entry.table}: ${entry.rows}`);
      }
      for (const table of result.skipped) {
        console.log(`  ${table}: left alone, it carries no Site and is not one Site's to hand over.`);
      }
    }
    return;
  }

  if (group === "addon" && command === "purge") {
    /*
     * Read before the purge, emptied after it.
     *
     * `site_server_addons` is one of the tables the purge clears, so afterwards nothing says which
     * Sites this Add-on had a store on. And the rows go first on purpose: if the storage then refuses,
     * what is left is objects nobody references -- untidy and findable -- whereas removing the bytes
     * first loses them whenever the transaction rolls back.
     */
    const addonId = getRequiredFlag(flags, "addon");
    const stores = await readPhisAddonStorageSites(getPool(), addonId);
    const result = await purgeAddon(configRoot, flags, getMigrationPool());

    const readStorageSecret = (reference: string) =>
      readPhisSecretWithDb(getPool(), reference, requireSecretKeyring());
    const removals = [];
    for (const store of stores) {
      removals.push(await removePhisAddonStorage(store, addonId, (site) =>
        resolvePhiStorageObjectAdapter(
          configRoot, site.providerId, site.config, site.secretReference, readStorageSecret,
        )));
    }

    if (json) {
      printJson({ ...result, storage: removals });
    } else {
      console.log(
        result.schemaName
          ? `Dropped schema ${result.schemaName} and every record of ${result.addonId}.`
          : `Removed every record of ${result.addonId}, which owned no tables.`,
      );
      if (result.discardedObjects > 0) {
        // Noted rather than removed: these are Media objects, and this process cannot build the Media
        // storage service. What the note buys is that they can still be named at all -- the rows that
        // knew their keys are gone.
        console.log(
          `  ${result.discardedObjects} Media object(s) noted for removal; the serving instance ` +
          "clears them as it deletes.",
        );
      }
      for (const removal of removals) {
        console.log(
          removal.error
            ? `  ${removal.siteKey}: objects kept -- ${removal.error}`
            : `  ${removal.siteKey}: ${removal.removed < 0 ? "store removed" : `${removal.removed} object(s) removed`}`,
        );
      }
    }
    return;
  }

  if (group === "addon" && command === "commands") {
    // Read from the desired state, which holds every installed build's validated manifest: listing what
    // an Add-on offers needs no running server, and is the help an operator reads before `addon command`.
    const only = getOptionalFlag(flags, "addon");
    const addons = listAddons(configRoot).addons.filter((addon) => !only || addon.addonId === only);
    if (only && addons.length === 0) {
      throw new Error(`${only} is not installed.`);
    }
    const listed = addons.map((addon) => ({
      addonId: addon.addonId,
      commands: (addon.manifest.commands ?? []).map(({ id, description, input }) => ({ id, description, input: input ?? null })),
    }));
    if (json) {
      printJson({ ok: true, action: "addon.commands", addons: listed });
      return;
    }
    for (const addon of listed.filter((entry) => !only ? entry.commands.length > 0 : true)) {
      console.log(addon.addonId);
      if (addon.commands.length === 0) {
        console.log("  (no commands)");
      }
      for (const entry of addon.commands) {
        console.log(`  ${entry.id}  ${entry.description}`);
        if (entry.input) {
          console.log(`      input: ${entry.input}`);
        }
      }
    }
    if (!only && listed.every((entry) => entry.commands.length === 0)) {
      console.log("No installed Add-on offers commands.");
    }
    return;
  }

  if (group === "addon" && command === "command") {
    const addonId = getRequiredFlag(flags, "addon");
    const commandId = getRequiredFlag(flags, "command");
    const site = await getSiteByKey(getRequiredFlag(flags, "site"));
    const as = getRequiredFlag(flags, "as");
    const input = await readCommandInputFlag(flags);
    /*
     * Posted to the serving instance, for the reason `addon job` is: the Add-on is loaded there. The
     * person named with --as is who acts, with their roles, as in the browser (SERVER_ADDONS.md, Commands).
     */
    const { response, outcome } = await postToServingInstance(flags, "addon command", "a command is run through the serving instance.", "/api/v1/addons/commands", { addonId, commandId, siteKey: site.key, as, input });
    if (json) {
      printJson(outcome);
    } else if (response.ok) {
      console.log(JSON.stringify(outcome.result, null, 2));
    } else {
      console.error(`${commandId} did not run for ${site.key}: ${outcome.error ?? response.status}${outcome.code ? ` (${outcome.code})` : ""}`);
    }
    if (!response.ok) {
      process.exitCode = 1;
    }
    return;
  }

  if (group === "addon" && command === "jobs") {
    /*
     * The scheduler's ledger, read here from the database: what each job last did, whether an operator
     * paused it, and the most recent runs. Nothing is started.
     */
    const addonId = getOptionalFlag(flags, "addon");
    const siteKey = getOptionalFlag(flags, "site");
    const site = siteKey ? await getSiteByKey(siteKey) : null;
    const rawLimit = flags.get("limit");
    const limit = typeof rawLimit === "string" ? Number(rawLimit) : 20;
    if (!Number.isInteger(limit) || limit <= 0) {
      throw new Error("--limit must be a positive whole number of runs.");
    }
    const filter = { owner: addonId ?? null, siteId: site?.id ?? null };
    const [states, runs] = await Promise.all([
      listPhiJobStates(getPool(), filter),
      listPhiJobRuns(getPool(), { ...filter, limit }),
    ]);
    if (json) {
      printJson({ ok: true, action: "addon.jobs", states, runs });
      return;
    }
    if (states.length === 0 && runs.length === 0) {
      console.log("No job has run or been scheduled yet.");
      return;
    }
    for (const state of states) {
      const where = state.siteId === null ? "stage" : `site ${state.siteId}`;
      const paused = (state.flags & PhiJobStateFlag.Paused) !== 0 ? " PAUSED" : "";
      const last = state.lastSuccessAt ? `last success ${state.lastSuccessAt}` : "never succeeded";
      console.log(`${state.owner} ${state.jobId} (${where})${paused}: ${last}${state.lastError ? `, last error: ${state.lastError}` : ""}`);
    }
    for (const run of runs) {
      const where = run.siteId === null ? "stage" : `site ${run.siteId}`;
      const outcome = run.finishedAt === null
        ? "running"
        : (run.flags & PhiJobRunFlag.Skipped) !== 0
          ? "skipped"
          : (run.flags & PhiJobRunFlag.Succeeded) !== 0
            ? "ok"
            : `failed: ${run.error ?? "unknown"}`;
      console.log(`  ${run.slotAt} ${run.owner} ${run.jobId} (${where}) on ${run.instanceId}: ${outcome}`);
    }
    return;
  }

  if (group === "addon" && command === "job") {
    const addonId = getRequiredFlag(flags, "addon");
    const jobId = getRequiredFlag(flags, "job");
    const pause = flags.get("pause") === true;
    const resume = flags.get("resume") === true;
    if (pause && resume) {
      throw new Error("--pause and --resume exclude each other.");
    }
    if (pause || resume) {
      /*
       * The operator's switch on the scheduler (SERVER_ADDONS.md, Jobs), written to the ledger directly:
       * a paused job is passed by on every instance from the next tick on. Without --site the switch is
       * the stage's, which is where a Core job lives; an Add-on job is paused per Site.
       */
      const siteKey = getOptionalFlag(flags, "site");
      const site = siteKey ? await getSiteByKey(siteKey) : null;
      await setPhiJobPaused(getPool(), { owner: addonId, jobId, siteId: site?.id ?? null }, pause);
      if (json) {
        printJson({ ok: true, action: pause ? "addon.job.pause" : "addon.job.resume", addonId, jobId, siteKey: site?.key ?? null });
      } else {
        console.log(`${pause ? "Paused" : "Resumed"} ${addonId} job ${jobId}${site ? ` for ${site.key}` : ""}.`);
      }
      return;
    }
    const coreJob = addonId === PHI_CORE_JOB_OWNER;
    const site = coreJob ? null : await getSiteByKey(getRequiredFlag(flags, "site"));
    /*
     * Posted to the serving instance rather than run here. The Add-on is loaded there, against the
     * release that instance actually serves, and the CLI stays a caller instead of becoming a second
     * runtime that would have to reproduce the loader, the pool, and the capability bindings. The run
     * goes through the scheduler's ledger, so `phis addon jobs` shows it.
     */
    const { response, outcome } = await postToServingInstance(flags, "addon job", "a job is started through the serving instance.", "/api/v1/addons/jobs", { addonId, jobId, ...(site ? { siteKey: site.key } : {}) });
    const where = site ? ` for ${site.key}` : "";
    if (json) {
      printJson(outcome);
    } else if (response.ok) {
      console.log(`Ran ${addonId} job ${jobId}${where} (run ${outcome.runId}).`);
    } else {
      console.error(`Job ${jobId} did not run${where}: ${outcome.error ?? response.status}`);
    }
    if (!response.ok) {
      process.exitCode = 1;
    }
    return;
  }

  if (group === "email" && command === "test") {
    const siteKey = getOptionalFlag(flags, "site");
    const result = await runPhiEmailTest(
      configRoot,
      { to: getRequiredFlag(flags, "to"), siteKey: siteKey ? normalizePhiSiteKey(siteKey) : null },
      (key) => getPhiCliSiteMailSender(getPool(), key),
    );
    if (json) {
      printJson({
        ok: result.report.accepted !== null,
        action: "email.test",
        siteKey: result.siteKey,
        from: result.report.from,
        to: result.report.to,
        accepted: result.report.accepted,
        attempts: result.report.attempts,
        recordPath: result.recordPath,
      });
    } else {
      printPhiEmailTestResult(result);
    }
    if (!result.report.accepted) {
      process.exitCode = 1;
    }
    return;
  }

  if (group === "mail" && command === "drain") {
    /*
     * Posted at the serving instance, for the reason `addon job` is: the mail configuration, the
     * translation cache and the transport are there, and a drain here would need a second copy of the
     * renderer built against the CLI's own modules. Not a `phis maintain` task for the same reason.
     */
    const rawLimit = flags.get("limit");
    const limitFlag = typeof rawLimit === "string" ? Number(rawLimit) : undefined;
    if (limitFlag !== undefined && (!Number.isInteger(limitFlag) || limitFlag <= 0)) {
      throw new Error("--limit must be a positive whole number of rows.");
    }
    const { response, outcome } = await postToServingInstance(flags, "mail drain", "the outbox is drained through the serving instance.", "/api/v1/notifications/drain", limitFlag === undefined ? {} : { limit: limitFlag });
    if (json) {
      printJson(outcome);
    } else if (response.ok) {
      console.log(
        `Drained ${outcome.claimed} row(s): ${outcome.sent} sent, ${outcome.dropped} dropped, ${outcome.failed} failed.`,
      );
    } else {
      console.error(`The outbox was not drained: ${outcome.error ?? response.status}`);
    }
    if (!response.ok) {
      process.exitCode = 1;
    }
    return;
  }

  if (group === "addon" && command === "forget") {
    const result = forgetAddon(configRoot, flags);
    if (json) {
      printJson(result);
    } else {
      console.log(
        `Forgot ${result.addonId}; ${result.remaining} Add-on(s) left in the desired state. ` +
        "Its artifact is still on disk -- run addon check to see what is unreferenced.",
      );
    }
    return;
  }

  if (group === "addon" && command === "storage") {
    /*
     * The ceiling on an Add-on's object store, which only an operator sets.
     *
     * Two numbers rather than one: a store can be full of bytes or full of objects, and a byte limit
     * says nothing about two hundred thousand small files. `--unlimited` withdraws a ceiling, which is
     * not the same as setting it to zero -- zero is a store that may hold nothing.
     */
    const addonId = getRequiredFlag(flags, "addon");
    const site = await getSiteByKey(getRequiredFlag(flags, "site"));
    const unlimited = flags.get("unlimited") === true;
    const rawBytes = getOptionalFlag(flags, "quota-bytes");
    const rawObjects = getOptionalFlag(flags, "max-objects");

    if (unlimited || rawBytes !== undefined || rawObjects !== undefined) {
      const quotaBytes = unlimited ? null : rawBytes !== undefined ? requirePositive(rawBytes, "quota-bytes") : undefined;
      const quotaObjects = unlimited ? null : rawObjects !== undefined ? requirePositive(rawObjects, "max-objects") : undefined;
      const written = await setPhisAddonStorageQuota(getPool(), {
        addonId,
        siteId: site.id,
        ...(quotaBytes !== undefined ? { quotaBytes } : {}),
        ...(quotaObjects !== undefined ? { quotaObjects } : {}),
      });
      if (!written) {
        throw new Error(
          `${addonId} is not activated for ${site.key}, so it has no store to bound. ` +
          `Run phis addon site --addon ${addonId} --site ${site.key} --enable first.`,
        );
      }
    }

    /**
     * The Site's store, built for reading and removing objects.
     *
     * The built-in Provider is reached through the filesystem rather than its adapter, which carries a
     * `server-only` import a CLI process cannot load -- the same route `phis media check` takes.
     */
    const requireStore = async (id: string, target: { id: number; key: string }) => {
      const stores = await readPhisAddonStorageSites(getPool(), id);
      const store = stores.find((entry) => entry.siteId === target.id);
      if (!store) {
        throw new Error(`${id} has no store on ${target.key}.`);
      }
      const readStorageSecret = (reference: string) =>
        readPhisSecretWithDb(getPool(), reference, requireSecretKeyring());
      const adapter = await resolvePhiStorageObjectAdapter(
        configRoot, store.providerId, store.config, store.secretReference, readStorageSecret,
      );
      if (!adapter) {
        throw new Error(
          `${target.key} stores through ${store.providerId}, which this command cannot list. ` +
          "This is available for the built-in store and for Providers reached through an installed Add-on.",
        );
      }
      return { site: store, adapter };
    };

    let swept: Awaited<ReturnType<typeof sweepPhisAddonAssets>> | null = null;
    let pendingObjects = 0;
    if (flags.get("sweep") === true) {
      /*
       * Two kinds of leftover, both because the cascade only runs one way: Media Assets in the Add-on's
       * Space that no link row names, and reservations that ran out. It is a join now rather than a
       * bucket listing -- the free key space `storage:v1` hands out is not touched, because nothing
       * there is a Media Asset.
       */
      swept = await sweepPhisAddonAssets(getPool(), {
        addonId, siteId: site.id, siteKey: site.key,
      });
      // Each object lies under its Asset's own Profile. What this process cannot reach (the built-in
      // store, a refusing Provider) keeps its note, and the server removes it.
      const removed: string[] = [];
      for (const object of swept.objects) {
        try {
          const profile = await readPhisSweptStorageProfile(getPool(), site.id, object.storageProfileId);
          if (!profile) continue;
          const adapter = await resolvePhiStorageObjectAdapter(
            configRoot, profile.providerId, profile.config, profile.secretReference,
            (reference) => readPhisSecretWithDb(getPool(), reference, requireSecretKeyring()),
          );
          if (!adapter) continue;
          await adapter.deleteObject(object.storageKey);
          removed.push(object.id);
        } catch {
          // The note stands.
        }
      }
      await forgetPhisSweptObjects(getPool(), removed);
      pendingObjects = swept.objects.length - removed.length;
    }

    let recounted: { bytes: number; objects: number } | null = null;
    if (flags.get("recount") === true) {
      /*
       * The counters describe what Core booked, which is not always what the storage holds. An object
       * removed with a bucket client, a Provider migration, a write the storage accepted after Core had
       * given the booking back -- none of these pass through `put`. A ceiling reached by drift refuses
       * writes against space that is free, and the error says nothing about why.
       *
       * A command rather than a background pass: it costs a full listing of the prefix, which is the
       * unbounded operation the ceiling exists to prevent.
       */
      const store = await requireStore(addonId, site);
      recounted = await recountPhisAddonStorage(getPool(), {
        addonId, site: store.site, listPrefix: (prefix) => store.adapter.listPrefix(prefix),
      });
    }

    const usage = await readPhisAddonStorageUsage(getPool(), { addonId, siteId: site.id });
    const result = {
      ok: true, action: "addon.storage" as const, addon: addonId, site: site.key, usage,
      ...(recounted ? { recounted: true } : {}),
      ...(swept ? { swept: { expired: swept.expired, orphaned: swept.orphaned, bytesReleased: swept.bytesReleased } } : {}),
    };
    if (json) {
      printJson(result);
    } else {
      if (swept) {
        console.log(
          `Swept ${swept.orphaned} file(s) nobody named and ${swept.expired} expired ` +
          `reservation(s), giving back ${swept.bytesReleased} bytes.`,
        );
        if (pendingObjects > 0) {
          console.log(`${pendingObjects} object(s) stay noted for the server to remove.`);
        }
      }
      console.log(
        `${addonId} on ${site.key}: ` +
        `${usage.bytes} of ${usage.quotaBytes ?? "unlimited"} bytes, ` +
        `${usage.objects} of ${usage.quotaObjects ?? "unlimited"} objects.`,
      );
    }
    return;
  }

  if (group === "addon" && command === "site") {
    const addonId = getRequiredFlag(flags, "addon");
    const wantsEnable = flags.get("enable") === true;
    const wantsDisable = flags.get("disable") === true;
    if (wantsEnable && wantsDisable) {
      throw new Error("Pass --enable or --disable, not both.");
    }
    if (!wantsEnable && !wantsDisable) {
      const states = await readPhisAddonSiteStates(getPool(), addonId);
      if (json) {
        printJson({ ok: true, addon: addonId, sites: states });
      } else if (states.length === 0) {
        console.log(`${addonId} is not activated for any Site.`);
      } else {
        for (const state of states) {
          console.log(
            `site=${state.siteId}  requested=${state.requestedEnabled ? "true" : "false"}  ` +
            `configuration=${state.configurationStatus}  effective=${state.effectiveStatus}`,
          );
        }
      }
      return;
    }
    const site = await getSiteByKey(getRequiredFlag(flags, "site"));
    const declaredModules = readInstalledAddonModules(configRoot, addonId);
    const modulePackage = readInstalledAddonPackageName(configRoot, addonId);
    const siteModules = readSiteModuleDesiredState(configRoot).sites[site.key]?.modules ?? [];
    const moduleInstalled = siteModules.some((entry) => entry.packageName === modulePackage);
    if (wantsEnable && declaredModules.length > 0 && !moduleInstalled) {
      /*
       * The Module half is installed and built before the Add-on is switched on, not after.
       *
       * That order costs nothing and removes a state: a Module whose Add-on is not enabled for the Site
       * deactivates itself -- the capability snapshot is per Site, and an unavailable provider drops
       * the Module out of routes, controllers and widgets while its selection stays recorded. So the
       * build can happen first, harmlessly, and enabling is then the cheap step that takes effect at
       * once, with no second build behind it. Enabling first would instead leave a Site with routes and
       * no surface until somebody remembers to build.
       */
      if (flags.get("without-module") !== true) {
        throw new Error(
          `${addonId} has a Module half (${modulePackage}) that ${site.key} does not have. ` +
          `Run phis module add --site ${site.key} --package ${modulePackage}, rebuild the Site, ` +
          "then enable. Pass --without-module to enable the server half on its own.",
        );
      }
    }
    const state = await setPhisAddonSiteEnabled(getPool(), {
      addonId,
      siteId: site.id,
      enabled: wantsEnable,
      configurationStatus: wantsEnable
        ? resolvePhisAddonConfigurationStatus(
          readInstalledAddonSettings(configRoot, addonId),
          await readPhisAddonSettings(getPool(), addonId, site.id),
        )
        : undefined,
    });
    if (!state) {
      throw new Error(`${addonId} was not activated for ${site.key}; there was nothing to disable.`);
    }
    /*
     * The product directory follows the Add-on: its declared products are registered for the Site, and
     * its products are withdrawn when it goes and come back when it does (COMMERCE_COORDINATION.md
     * section 9). Read from the desired state, as the groups are; so are the providers group rules judge
     * availability by, as the server's snapshot does.
     */
    const desiredAddons = readAddonDesiredState(configRoot).addons;
    const providers = cliInstalledProviders(desiredAddons);
    const groups = wantsEnable
      ? await ensurePhisAddonSiteGroups(getPool(), {
        addonId,
        siteId: site.id,
        declared: readInstalledAddonGroups(configRoot, addonId),
        providers,
      })
      : await retirePhisAddonSiteGroups(getPool(), { addonId, siteId: site.id, providers });
    const productEntries = Object.fromEntries(
      desiredAddons.map((entry) => [entry.addonId, { flags: entry.flags, manifest: entry.manifest }]),
    );
    const products = wantsEnable
      ? await syncAddonProductsAtSite(getPool(), {
        addonId, siteId: site.id, declared: productEntries[addonId]?.manifest.products ?? [],
        sourceLocale: productEntries[addonId]?.manifest.sourceLocale, entries: productEntries, configRoot, providers,
      })
      : [];
    const productSupply = await reconcileProductSupplyAfterChange(getPool(), productEntries, providers, site.id);
    // Retired or restored groups, and products back to `active`, took back or gave what group rules give: the events now.
    await announcePhisGroupRuleEntitlements(getPool(), { listeners: listEntitlementListenersOf(productEntries), siteId: site.id });
    // Generated ones are made here, so they are never reported missing below.
    const generatedSecrets = wantsEnable && productEntries[addonId]
      ? (await ensureGeneratedAddonSecrets([{ addonId, manifest: productEntries[addonId].manifest }], { id: site.id, key: site.key }))
      : [];
    // Reported, not refused: the operator sets what is missing next (`phis secret set`), and the Add-on reads null until then.
    const missingSecrets = wantsEnable && productEntries[addonId]
      ? await findPhisAddonMissingSecrets(getPool(), productEntries[addonId].manifest, [site.key])
      : [];
    if (json) {
      printJson({ ok: true, addon: addonId, site: site.key, state, groups, products, productSupply, missingSecrets, generatedSecrets });
    } else {
      console.log(
        `${addonId} is now ${wantsEnable ? "requested" : "withdrawn"} for ${site.key}.`,
      );
      for (const entry of groups) {
        console.log(`  group ${entry.key} ${entry.action}`);
      }
      for (const entry of products) {
        console.log(`  product ${entry.key} ${entry.action}${entry.message ? `: ${entry.message}` : ""}`);
      }
      for (const entry of productSupply) {
        console.log(`  product ${entry.id} ${entry.to === "withdrawn" ? "withdrawn, its supplier is off" : "active again, its supplier is back"}`);
      }
      if (wantsEnable && declaredModules.length > 0 && !moduleInstalled) {
        console.log(`  warning: the Module half ${modulePackage} is not installed here.`);
      }
      if (!wantsEnable && moduleInstalled) {
        console.log(
          `  ${modulePackage} deactivates itself now; remove it with phis module del and rebuild ` +
          "when it should go for good.",
        );
      }
      if (wantsEnable && state.configurationStatus !== "ready") {
        console.log(`  configuration is ${state.configurationStatus}; run phis addon config --site ${site.key}.`);
      }
      reportGeneratedSecrets(generatedSecrets);
      for (const secret of missingSecrets) {
        console.log(`  required ${secret.scope} secret ${secret.name} is not set (${secret.description}); run phis secret set` +
          `${secret.siteKey ? ` --site ${secret.siteKey}` : ""} --addon ${addonId} --name ${secret.name}.`);
      }
    }
    return;
  }

  if (group === "addon" && command === "config") {
    /*
     * Read, set, clear -- and clearing only when asked by name. Until 0.15 `--name X` without `--value`
     * cleared the setting, which is how a go-live lost a configured value to a command meant to read it.
     * The answers are the settings route's (`PhisAddonSettingView`), so a later Site CLI reads alike.
     */
    const addonId = getRequiredFlag(flags, "addon");
    const site = await getSiteByKey(getRequiredFlag(flags, "site"));
    const declared = readInstalledAddonSettings(configRoot, addonId);
    const name = getOptionalFlag(flags, "name");
    const raw = flags.get("value");
    const clear = flags.get("clear") === true;
    if (name == null) {
      if (raw !== undefined || clear) {
        throw new Error("--value and --clear name a setting: add --name <setting>.");
      }
      const settings = buildPhisAddonSettingViews(declared, await readPhisAddonSettings(getPool(), addonId, site.id));
      if (json) {
        printJson({ ok: true, addon: addonId, site: site.key, settings });
      } else if (settings.length === 0) {
        console.log(`${addonId} declares nothing configurable.`);
      } else {
        for (const line of settings.map(formatAddonSettingView)) console.log(line);
      }
      return;
    }
    const descriptor = declared.find((entry) => entry.name === name);
    if (!descriptor) {
      throw new Error(
        `${addonId} declares no setting named "${name}". Run without --name to see what it does.`,
      );
    }
    if (raw !== undefined && clear) {
      throw new Error("--value sets the setting and --clear removes it; give one of them.");
    }
    const readView = async () => buildPhisAddonSettingViews(
      [descriptor],
      await readPhisAddonSettings(getPool(), addonId, site.id),
    )[0]!;
    if (raw === undefined && !clear) {
      const setting = await readView();
      if (json) printJson({ ok: true, addon: addonId, site: site.key, setting });
      else console.log(formatAddonSettingView(setting));
      return;
    }
    const value = clear
      ? null
      : (() => {
        const parsed = parsePhisAddonSettingValue(descriptor, String(raw));
        if ("error" in parsed) {
          throw new Error(`${name}: ${parsed.error}`);
        }
        return parsed.value;
      })();
    const written = await writePhisAddonSetting(getPool(), {
      addonId,
      siteId: site.id,
      name,
      value,
      declared,
    });
    if (!written) {
      throw new Error(
        `${addonId} is not activated for ${site.key}; there is no row to configure. Enable it first.`,
      );
    }
    const setting = await readView();
    if (json) {
      printJson({ ok: true, addon: addonId, site: site.key, setting });
    } else {
      console.log(
        clear
          ? `Cleared ${name} for ${addonId} on ${site.key}; ${setting.default === null ? "it has no default" : "the declared default applies"}.`
          : `Set ${name} for ${addonId} on ${site.key}.`,
      );
    }
    return;
  }

  if (group === "addon" && command === "reconcile") {
    const providers = await readPhisPaymentProviderRegistrations(configRoot, getPool());
    const result = await reconcileAddons(configRoot, flags, getPool());
    const paymentFeatures = await reprobeUpgradedPhisPaymentProviders(configRoot, getPool(), providers, readPaymentSecret);
    const generatedSecrets = await ensureGeneratedAddonSecrets(readAddonDesiredState(configRoot).addons);
    if (json) {
      printJson({ ...result, paymentFeatures, generatedSecrets });
    } else {
      console.log(
        `Reconciled release ${result.releaseBuildId} with ${result.addons.length} server Add-on(s).`,
      );
      await reportAddonConfiguration(result.configuration, true);
      reportPaymentReprobe(paymentFeatures);
      reportGeneratedSecrets(generatedSecrets);
    }
    return;
  }

  throw new Error(`Unknown command: ${args.join(" ")}`);
}

main()
  .catch((error) => {
    const message =
      error instanceof Error ? error.message : "Unknown phis-cli failure.";
    const json = process.argv.includes("--json") || process.argv.includes("-j");
    if (json) {
      logCliError("cli.command.failed", message, { json: true });
      console.error(
        JSON.stringify(
          {
            ok: false,
            error: message,
          },
          null,
          2,
          ),
      );
    } else {
      logCliError("cli.command.failed", message);
      console.error(message);
    }
    process.exitCode = 1;
  })
  .finally(async () => {
    // Both, or the process waits out the idle timeout of whichever pool was left open before it exits.
    if (pool) {
      await pool.end();
      pool = null;
    }
    if (migrationPool) {
      await migrationPool.end();
      migrationPool = null;
    }
  });
