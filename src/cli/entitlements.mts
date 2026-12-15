import type { Pool } from "pg";
import { PHIS_ENTITLEMENT_CORE_SOURCE, type PhisEntitlement } from "@phis/contracts/entitlements";
import { PhisProductFlag } from "@phis/contracts/products";
import {
  allowEntitlementSource, disallowEntitlementSource, ensureEntitlementSubject, findEntitlementSubject, grantEntitlement, isSitePageOf, listEntitlementSources,
  listEntitlements, reportEntitlementDelivery, updateEntitlement,
} from "../db/entitlements.mts";
import { PHIS_ENTITLEMENT_DELIVERY_LABEL_MAX, type PhisEntitlementDeliveryLink } from "@phis/contracts/entitlements";
import { readPhiPageReference } from "@phis/contracts/references";
import { readProduct } from "../db/products.mts";
import { PHIS_ENTITLEMENT_LIST_MAX } from "../lib/constants/products.ts";
import { isPhiSiteMember } from "../db/server-addon-owner.mts";
import { listEntitlementListenersOf, listProductListenersOf, type PhisInstalledManifestEntries } from "../lib/addons/commerce-listeners.ts";
import { isPhisProductId } from "../lib/addons/product-draft.ts";
import { PHIS_ADDON_ID_PATTERN } from "../lib/addons/schema-name.ts";
import { readAddonDesiredState } from "./addons.mts";
import { cliInstalledProviders } from "./group-rule-providers.mts";
import {
  announcePhisGroupRuleEntitlements, listPhisGroupRules, removePhisGroupRule, setPhisGroupRule, type PhisStoredGroupRule,
} from "../db/entitlement-group-rules.mts";

type Flags = Map<string, string | boolean>;

const REFERENCE_MAX_LENGTH = 190;
const QUANTITY_MAX = 2_000_000_000;
const USAGE = "Use entitlement source list|allow|deny, list, grant, revoke, delivery or group-rule list|set|remove. What can be held is listed by phis product list.";

function flag(flags: Flags, key: string) {
  const value = flags.get(key);
  if (typeof value !== "string" || !value.trim()) throw new Error(`Missing --${key}.`);
  return value.trim();
}
function optionalFlag(flags: Flags, key: string) {
  const value = flags.get(key);
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

async function site(pool: Pool, key: string) {
  const row = (await pool.query<{ id: number; key: string }>("SELECT id, key FROM phis.sites WHERE key = $1", [key])).rows[0];
  if (!row) throw new Error(`Site ${key} does not exist.`);
  return row;
}

function userId(flags: Flags) {
  const raw = flag(flags, "user");
  const id = Number.parseInt(raw, 10);
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(id) || id <= 0) throw new Error("--user must be a user id.");
  return id;
}

/**
 * Refuses a user id nobody holds, in words, before a foreign key does it in the database's. An account
 * is global; the message names the Site because that is where the operator was asking.
 */
async function requireUserAccount(pool: Pool, siteKey: string, id: number) {
  const { rows } = await pool.query(`SELECT 1 FROM phis.user_accounts WHERE id = $1`, [id]);
  if (rows.length === 0) throw new Error(`No such user at ${siteKey}.`);
}

function productId(flags: Flags) {
  const value = flag(flags, "product");
  if (!isPhisProductId(value)) throw new Error("--product must be a product id such as @scope/name:key.");
  return value;
}

function reference(flags: Flags) {
  const value = flag(flags, "reference");
  if (value.length > REFERENCE_MAX_LENGTH || /[\u0000-\u001f\u007f]/u.test(value)) {
    throw new Error(`--reference is 1 to ${REFERENCE_MAX_LENGTH} characters without control characters.`);
  }
  return value;
}

function groupId(flags: Flags) {
  const raw = flag(flags, "group");
  const id = Number.parseInt(raw, 10);
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(id) || id <= 0) throw new Error("--group must be a group id.");
  return id;
}

function describeRule(rule: PhisStoredGroupRule) {
  return `rule ${rule.id}  group ${rule.groupId}  ${rule.product}  set by ${rule.setBy}`
    + (rule.setByUserId === null ? "" : ` (user ${rule.setByUserId})`) + `  ${rule.createdAt}`;
}

function describeEntry(entry: PhisEntitlement) {
  return `${entry.product}  ${entry.source}  ${entry.reference}  ${entry.startsAt} .. ${entry.endsAt ?? "open"}`
    + (entry.subscriptionId ? `  subscription ${entry.subscriptionId}` : "")
    + `  quantity ${entry.quantity ?? "-"}  flags ${entry.flags}  ${entry.standing}`
    + (entry.replaces ? `  replaces ${entry.replaces.product} ${entry.replaces.reference}` : "")
    + entry.delivery.map((report) => `  ${report.product === entry.product ? "" : `${report.product} `}${report.state}`).join("")
    + (entry.origin.kind === "group" ? `  by group ${entry.origin.groupId}` : "")
    + `  entry ${entry.id}`;
}

/** What `phis entitlement ...` does, as data plus the lines to print: the caller chooses between them. */
export async function runPhisEntitlementCommand(root: string, pool: Pool, words: readonly string[], flags: Flags) {
  const selectedSite = await site(pool, flag(flags, "site").toLowerCase());
  const addons = readAddonDesiredState(root).addons;
  const entries: PhisInstalledManifestEntries = Object.fromEntries(addons.map((a) => [a.addonId, { flags: a.flags, manifest: a.manifest }]));
  const [command, subcommand] = words;

  if (command === "source") {
    if (subcommand === "list") {
      const sources = await listEntitlementSources(pool, selectedSite.id);
      return {
        data: { site: selectedSite.key, sources },
        lines: sources.length === 0 ? [`No source is allowed to write entitlements at ${selectedSite.key}.`]
          : sources.map((s) => `${s.source}  ${s.allProducts ? "all products" : `products of ${s.suppliers.join(", ")}`}`
            + `  by ${s.grantedByUserId === null ? "the operator" : `user ${s.grantedByUserId}`}  ${s.grantedAt}`),
      };
    }
    if (subcommand !== "allow" && subcommand !== "deny") throw new Error(USAGE);
    const source = flag(flags, "source");
    if (subcommand === "deny") {
      const changed = await disallowEntitlementSource(pool, { siteId: selectedSite.id, source });
      return {
        data: { site: selectedSite.key, source, changed },
        lines: [changed ? `Withdrew the leave of ${source} at ${selectedSite.key}.` : `No change: ${source} was not allowed.`],
      };
    }
    if (!PHIS_ADDON_ID_PATTERN.test(source) || !addons.some((a) => a.addonId === source)) throw new Error(`${source} is not an installed Add-on id.`);
    const everything = flags.get("all-products") === true;
    const named = optionalFlag(flags, "suppliers");
    if (everything === (named !== undefined)) throw new Error("Pass --all-products, or --suppliers <@scope/name,...> to allow the products of those suppliers only.");
    const suppliers = named === undefined ? null : [...new Set(named.split(",").map((value) => value.trim()))];
    if (suppliers && !suppliers.every((supplier) => PHIS_ADDON_ID_PATTERN.test(supplier))) throw new Error("--suppliers is a comma-separated list of Add-on ids.");
    const changed = await allowEntitlementSource(pool, { siteId: selectedSite.id, source, suppliers, grantedByUserId: null });
    const scope = suppliers === null ? "every product" : `the products of ${suppliers.join(", ")}`;
    return {
      data: { site: selectedSite.key, source, allProducts: suppliers === null, suppliers: suppliers ?? [], changed },
      lines: [changed ? `Allowed ${source} to write entitlements for ${scope} at ${selectedSite.key}.` : `No change: ${source} was already allowed for ${scope}.`],
    };
  }

  if (command === "list") {
    const id = userId(flags);
    const productFlag = optionalFlag(flags, "product");
    if (productFlag !== undefined && !isPhisProductId(productFlag)) throw new Error("--product must be a product id such as @scope/name:key.");
    await requireUserAccount(pool, selectedSite.key, id);
    const subject = await ensureEntitlementSubject(pool, selectedSite.id, id);
    const subjectId = (await findEntitlementSubject(pool, selectedSite.id, subject))!.id;
    const found = await listEntitlements(pool, { siteId: selectedSite.id, subjectId, product: productFlag ?? null });
    if (found.length > PHIS_ENTITLEMENT_LIST_MAX) {
      throw new Error(`User ${id} has more than ${PHIS_ENTITLEMENT_LIST_MAX} entitlements at ${selectedSite.key}; name one --product.`);
    }
    return {
      data: { site: selectedSite.key, userId: id, subject, entitlements: found },
      lines: found.length === 0 ? [`User ${id} has no entitlements at ${selectedSite.key}.`] : found.map(describeEntry),
    };
  }

  if (command === "grant" || command === "revoke") {
    const product = productId(flags);
    const ref = reference(flags);
    const listeners = listEntitlementListenersOf(entries);
    if (command === "revoke") {
      const entry = await updateEntitlement(pool, { siteId: selectedSite.id, source: PHIS_ENTITLEMENT_CORE_SOURCE, product, reference: ref, revoke: true, listeners });
      return {
        data: { site: selectedSite.key, entitlement: entry },
        lines: [entry ? `Revoked ${product} ${ref} at ${selectedSite.key}.` : `No entry of ${PHIS_ENTITLEMENT_CORE_SOURCE} for ${product} with reference ${ref}.`],
      };
    }
    const id = userId(flags);
    const held = await readProduct(pool, selectedSite.id, product);
    if (!held) throw new Error(`${selectedSite.key} has no product ${product}; phis product list shows what it has.`);
    await requireUserAccount(pool, selectedSite.key, id);
    if (!await isPhiSiteMember(pool, selectedSite.id, id)) throw new Error(`User ${id} is not an active member of ${selectedSite.key}.`);
    const quantityFlag = optionalFlag(flags, "quantity");
    let quantity: number | null = null;
    if ((held.flags & PhisProductFlag.Counted) === 0) {
      if (quantityFlag !== undefined) throw new Error(`${product} does not count; an entry of it carries no --quantity.`);
    } else {
      quantity = quantityFlag !== undefined && /^\d+$/.test(quantityFlag) ? Number(quantityFlag) : Number.NaN;
      if (!Number.isInteger(quantity) || quantity < 1 || quantity > QUANTITY_MAX) {
        throw new Error(`${product} counts; --quantity is a whole number of at least 1.`);
      }
    }
    const endsFlag = optionalFlag(flags, "ends");
    let endsAt: string | null = null;
    if (endsFlag !== undefined) {
      const ends = Date.parse(endsFlag);
      if (Number.isNaN(ends)) throw new Error("--ends must be an ISO instant.");
      if (ends <= Date.now()) throw new Error("--ends must be in the future.");
      endsAt = new Date(ends).toISOString();
    }
    const subject = await ensureEntitlementSubject(pool, selectedSite.id, id);
    const subjectId = (await findEntitlementSubject(pool, selectedSite.id, subject))!.id;
    const entry = await grantEntitlement(pool, { siteId: selectedSite.id, subjectId, product,
      source: PHIS_ENTITLEMENT_CORE_SOURCE, reference: ref, startsAt: null, endsAt, quantity, counted: (held.flags & PhisProductFlag.Counted) !== 0, listeners });
    if (!entry) throw new Error(`${product} is ${held.state}; a new entry needs an active product.`);
    return { data: { site: selectedSite.key, userId: id, entitlement: entry }, lines: [`Granted: ${describeEntry(entry)}`] };
  }

  /*
   * A delivery reported by staff (D13): a product no Add-on delivers -- a domain registered by hand -- or a
   * correction. The operator at the shell is the acting person (recorded as nobody's user), and it claims nothing.
   */
  if (command === "delivery") {
    const rawEntry = flag(flags, "entry");
    const entryId = Number.parseInt(rawEntry, 10);
    if (!/^\d+$/.test(rawEntry) || !Number.isSafeInteger(entryId) || entryId <= 0) throw new Error("--entry must be an entitlement entry id (phis entitlement list).");
    const product = productId(flags);
    const state = flag(flags, "state");
    if (state !== "pending" && state !== "delivered" && state !== "failed") throw new Error("--state is pending, delivered or failed.");
    const pageFlag = optionalFlag(flags, "page");
    const labelFlag = optionalFlag(flags, "label");
    if ((pageFlag === undefined) !== (labelFlag === undefined)) throw new Error("A link is --page and --label together; neither removes the link reported before.");
    let link: PhisEntitlementDeliveryLink | null = null;
    if (pageFlag !== undefined && labelFlag !== undefined) {
      const page = readPhiPageReference(pageFlag);
      if (!page) throw new Error("--page must be a Page reference, never a Site path.");
      if ([...labelFlag].length > PHIS_ENTITLEMENT_DELIVERY_LABEL_MAX || /[\u0000-\u001f\u007f]/u.test(labelFlag)) {
        throw new Error(`--label is 1 to ${PHIS_ENTITLEMENT_DELIVERY_LABEL_MAX} characters without control characters.`);
      }
      if (page.target.kind === "site" && !await isSitePageOf(pool, selectedSite.id, page.target.pageScopeId)) throw new Error(`${selectedSite.key} has no such Page.`);
      link = { page: page.reference, label: labelFlag };
    }
    const entry = await reportEntitlementDelivery(pool, { siteId: selectedSite.id, entryId, product, state, link, reporter: { kind: "staff", userId: null },
      listeners: listEntitlementListenersOf(entries), productListeners: listProductListenersOf(entries) });
    if (entry === null) throw new Error(`${selectedSite.key} has no entitlement entry ${entryId}.`);
    if (entry === "not-part") throw new Error(`${product} is neither the entry's product nor a part of its bundle.`);
    // never: the claim rule refuses Add-ons only
    if (entry === "forbidden" || entry === "claimed" || entry === "no-product") throw new Error("Staff report every product.");
    return {
      data: { site: selectedSite.key, entitlement: entry },
      lines: [`Reported ${product} ${state} for entry ${entryId} at ${selectedSite.key}: ${describeEntry(entry)}`],
    };
  }

  /*
   * Group rules set by staff (`entitlements:v1` group rules): the members of a group hold a product while they
   * are members. Staff set them on any group and product of the Site; the rule records `@phis/server` and no
   * user (the operator at the shell). Setting gives every member an entry at once, removing revokes them; the
   * events are written here, and delivered by the running server.
   */
  if (command === "group-rule") {
    const listeners = listEntitlementListenersOf(entries);
    if (subcommand === "list") {
      const productFlag = optionalFlag(flags, "product");
      if (productFlag !== undefined && !isPhisProductId(productFlag)) throw new Error("--product must be a product id such as @scope/name:key.");
      const groupFlag = flags.has("group") ? groupId(flags) : null;
      const rules = await listPhisGroupRules(pool, { siteId: selectedSite.id, product: productFlag ?? null, groupId: groupFlag });
      return {
        data: { site: selectedSite.key, rules },
        lines: rules.length === 0 ? [`No group rule at ${selectedSite.key}.`] : rules.map(describeRule),
      };
    }
    if (subcommand !== "set" && subcommand !== "remove") throw new Error(USAGE);
    const group = groupId(flags);
    const product = productId(flags);
    if (subcommand === "remove") {
      const removed = await removePhisGroupRule(pool, { siteId: selectedSite.id, groupId: group, product });
      if (removed === "foreign-group") throw new Error("never: staff remove any rule");
      if (removed) await announcePhisGroupRuleEntitlements(pool, { listeners, siteId: selectedSite.id });
      return {
        data: { site: selectedSite.key, rule: removed, changed: removed !== null },
        lines: [removed
          ? `Removed ${describeRule(removed)}; what it gave is revoked.`
          : `No change: group ${group} has no rule for ${product} at ${selectedSite.key}.`],
      };
    }
    const result = await setPhisGroupRule(pool, {
      siteId: selectedSite.id, groupId: group, product, setBy: PHIS_ENTITLEMENT_CORE_SOURCE, setByUserId: null,
      providers: cliInstalledProviders(addons),
    });
    if (result === "no-group") throw new Error(`${selectedSite.key} has no group ${group}.`);
    if (result === "no-product") throw new Error(`${selectedSite.key} has no product ${product}; phis product list shows what it has.`);
    if (result === "group-retired") throw new Error(`Group ${group} is retired; a rule is set on a group in service.`);
    if (result === "product-inactive") throw new Error(`${product} is not active; a rule needs an active product.`);
    if (result === "foreign-group") throw new Error("never: staff set rules on any group");
    if (result.created) await announcePhisGroupRuleEntitlements(pool, { listeners, siteId: selectedSite.id });
    return {
      data: { site: selectedSite.key, rule: result.rule, changed: result.created },
      lines: [result.created
        ? `Set ${describeRule(result.rule)}; its members hold ${product}.`
        : `No change: ${describeRule(result.rule)} exists.`],
    };
  }

  throw new Error(USAGE);
}
