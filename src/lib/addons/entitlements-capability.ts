import "server-only";

import {
  PHIS_ENTITLEMENT_CORE_SOURCE,
  PHIS_ENTITLEMENT_DELIVERY_LABEL_MAX,
  PHIS_ENTITLEMENT_NAMED_MAX,
  PhisEntitlementFlag,
  PhisEntitlementListFlag,
  PhisProductFlag,
  type PhisEntitlementDeliveryLink,
  type PhisEntitlementGroupRule,
  type PhisEntitlementSubject,
  type PhisEntitlementsCapabilityV1,
} from "@phis/contracts/addon";
import { readPhiPageReference } from "@phis/contracts/references";
import type { PhisProduct, PhisProductId } from "@phis/contracts/addon";

import { PhisEntitlementError } from "./entitlement-error.ts";
import { schedulePhisAddonEventDelivery, schedulePhisGroupRuleAnnouncement } from "./event-trigger.ts";
import { readPhisInstalledProviders } from "./group-rule-providers.ts";
import { listEntitlementListenersOf, listProductListenersOf } from "./commerce-listeners.ts";
import { getPhisAddonInstalledManifest } from "./installed.ts";
import { isPhisProductId, splitPhisProductId } from "./product-draft.ts";
import { PHIS_SITE_ACCESS } from "./contract.ts";
import type { PhisSiteAccessHolder } from "./site-access.ts";
import { getPool } from "@/lib/db";
import { PHIS_ENTITLEMENT_LIST_MAX } from "@/lib/constants/products";
import {
  EntitlementReplacesMissingError,
  ensureEntitlementSubject,
  ensureMemberEntitlementSubject,
  findEntitlementSubject,
  grantEntitlement,
  isEntitlementSourceAllowed,
  isSubscriptionOfAddon,
  listEntitlements,
  listNamedEntitlements,
  readEntitlementState,
  readEntitlementStates,
  isSitePageOf,
  redeliverEntitlementChanged,
  reportEntitlementDelivery,
  updateEntitlement,
} from "@/db/entitlements.mts";
import { readProduct } from "@/db/products.mts";
import {
  listPhisGroupRules,
  removePhisGroupRule,
  setPhisGroupRule,
  type PhisGroupRuleRefusal,
  type PhisStoredGroupRule,
} from "@/db/entitlement-group-rules.mts";

/**
 * `entitlements:v1` for one request (SERVER_ADDONS.md, entitlements:v1).
 *
 * Reading is open to whoever requires the capability. Writing is a source's, and a source is believed in
 * two cases: the Site's operator allowed it -- for every product or for the products of the supplier --
 * or it supplies the product itself and the product is `free`. Every write is the calling Add-on's own --
 * the source is closed over, not passed in -- so another source's entry is simply not found. An
 * unverified hook reaches none of it, reads included: whether somebody holds a product is not for
 * whoever found an unsigned address.
 *
 * `subjectForUser` hands out another person's subject, which is staff acting on their behalf: it asks the
 * acting user's Site access, `accounting` or `support`, from the request's one read of their authorization
 * snapshot, shared with `authorization:v1` and `roles:v1`. `redeliver` asks the same snapshot for
 * `accounting` alone: queuing an event for every holder of a product is a commercial act, not a person's.
 */


const REFERENCE_MAX_LENGTH = 190;
/** The most products one `checkMany` answers for (the contract's bound). */
const CHECK_MANY_MAX = 100;
/** The most subjects one `list` answers for (the contract's bound). */
const LIST_SUBJECTS_MAX = 100;
const QUANTITY_MAX = 2_000_000_000;

/** The enabled Add-ons that declare a handler for `entitlement.changed`. */
export const listPhisEntitlementListeners = (): string[] => listEntitlementListenersOf(getPhisAddonInstalledManifest());
/** The same for `product.changed`, owed when a deliverer claims a product (products-capability reads them alike). */
const listPhisProductListeners = (): string[] => listProductListenersOf(getPhisAddonInstalledManifest());

function readInstant(value: string | null | undefined, name: string): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string" || Number.isNaN(Date.parse(value))) {
    throw new PhisEntitlementError("invalid_input", `${name} must be an ISO instant.`);
  }
  return new Date(value).toISOString();
}

/** Every bit `list` knows; another is refused rather than read as nothing. */
const LIST_FLAGS = PhisEntitlementListFlag.ResolveBundles;

function readFlagBits(value: unknown, allowed: number, name: string): number {
  if (value === undefined) return 0;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || (value & ~allowed) !== 0) {
    throw new PhisEntitlementError("invalid_input", `${name} carries a bit that is not accepted here.`);
  }
  return value;
}

function readQuantity(value: number | null | undefined, product: Pick<PhisProduct, "flags"> & { id: string }): number | null {
  if ((product.flags & PhisProductFlag.Counted) === 0) {
    if (value !== undefined && value !== null) {
      throw new PhisEntitlementError("invalid_input", `Product "${product.id}" does not count; an entry of it carries no quantity.`);
    }
    return null;
  }
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > QUANTITY_MAX) {
    throw new PhisEntitlementError("invalid_input", `Product "${product.id}" counts; an entry of it carries a whole quantity of at least 1.`);
  }
  return value;
}

export function buildPhisAddonEntitlementsCapability(input: {
  /** The calling Add-on, which is the source of everything it writes. */
  addonId: string;
  siteId: number;
  actorUserId: number | null;
  /** The actor's Site accesses, read once for the request (`buildPhisAddonCapabilities`). */
  readSiteAccess: () => Promise<PhisSiteAccessHolder>;
  /**
   * Whether the actor holds at least Editor on this Add-on's own ladder: the staff of the Add-on who act on a
   * member's behalf inside its staff routes (licence support), besides the Site accesses `accounting` and
   * `support`. Absent, nobody meets it.
   */
  holdsOwnLadderEditor?: () => Promise<boolean>;
  /** True when nobody authenticated and no signature stood in for them -- an unverified hook. */
  unauthenticated?: boolean;
}): PhisEntitlementsCapabilityV1 {
  const { addonId, siteId, actorUserId } = input;

  const requireBelievableCaller = (call: string) => {
    if (input.unauthenticated) {
      throw new PhisEntitlementError("forbidden",
        `${addonId} called entitlements.${call} from an unverified hook; a hook that touches entitlements declares how its caller can be believed.`,
      );
    }
  };

  /** The subject asked about: the one named, or the acting user's. Null where neither is anybody here. */
  const resolveSubject = async (subject: PhisEntitlementSubject | undefined) => {
    if (subject !== undefined) {
      return typeof subject === "string" ? findEntitlementSubject(getPool(), siteId, subject) : null;
    }
    if (actorUserId == null) return null;
    return findEntitlementSubject(getPool(), siteId, await ensureEntitlementSubject(getPool(), siteId, actorUserId));
  };

  const readProductId = (call: string, product: PhisProductId) => {
    if (!isPhisProductId(product)) {
      throw new PhisEntitlementError("invalid_input", `${addonId} called entitlements.${call} for "${String(product)}", which is not a product id.`);
    }
    return product;
  };

  /**
   * Whether this source may write for the product: the operator allowed it for every product or for the
   * product's supplier, or it is the supplier and the product is `free`. The supplier is read from the
   * id, so an entry whose product is gone can still be changed by whoever was allowed.
   */
  const requireWritable = async (call: string, id: PhisProductId, product: Pick<PhisProduct, "flags"> | null) => {
    requireBelievableCaller(call);
    const { supplier } = splitPhisProductId(readProductId(call, id));
    const ownFree = supplier === addonId && product !== null && (product.flags & PhisProductFlag.Free) !== 0;
    if (!ownFree && !await isEntitlementSourceAllowed(getPool(), siteId, supplier, addonId)) {
      throw new PhisEntitlementError("forbidden", `${addonId} may not write entitlements for product "${id}" on this Site.`);
    }
  };

  const readReference = (reference: string) => {
    if (typeof reference !== "string" || !reference.trim() || reference.length > REFERENCE_MAX_LENGTH || /[\u0000-\u001f\u007f]/u.test(reference)) {
      throw new PhisEntitlementError("invalid_input", `A reference is 1 to ${REFERENCE_MAX_LENGTH} characters without control characters.`);
    }
    return reference;
  };

  /** A listing longer than the bound is refused, never cut: a part of it would read as all of it. */
  const whole = (entries: Awaited<ReturnType<typeof listEntitlements>>) => {
    if (entries.length > PHIS_ENTITLEMENT_LIST_MAX) {
      throw new PhisEntitlementError("invalid_input",
        `${addonId} called entitlements.list for more than ${PHIS_ENTITLEMENT_LIST_MAX} entries; ask for fewer subjects or one product.`,
      );
    }
    return entries;
  };

  /**
   * A delivery link as Core keeps it: a Page reference -- a Module Page of the supplier usually, never a
   * Site path -- and a label of 1 to `PHIS_ENTITLEMENT_DELIVERY_LABEL_MAX` characters. A Site Page must be
   * one of this Site; a Module Page is not checked, as for a product's link. Absent or null: no link.
   */
  const readDeliveryLink = async (link: PhisEntitlementDeliveryLink | null | undefined): Promise<PhisEntitlementDeliveryLink | null> => {
    if (link === undefined || link === null) return null;
    if (typeof link !== "object" || Object.keys(link).some((key) => key !== "page" && key !== "label")) {
      throw new PhisEntitlementError("invalid_input", `${addonId} called entitlements.reportDelivery with a link that is not { page, label }.`);
    }
    const page = readPhiPageReference(link.page);
    if (!page) {
      throw new PhisEntitlementError("invalid_input", `${addonId} called entitlements.reportDelivery with a link whose page is not a Page reference; a link never names a Site path.`);
    }
    const label = typeof link.label === "string" ? link.label.trim() : "";
    if (!label || [...label].length > PHIS_ENTITLEMENT_DELIVERY_LABEL_MAX || /[\u0000-\u001f\u007f]/u.test(label)) {
      throw new PhisEntitlementError("invalid_input", `A delivery link's label is 1 to ${PHIS_ENTITLEMENT_DELIVERY_LABEL_MAX} characters without control characters.`);
    }
    if (page.target.kind === "site" && !await isSitePageOf(getPool(), siteId, page.target.pageScopeId)) {
      throw new PhisEntitlementError("not_found", `${addonId} called entitlements.reportDelivery with a link to a Page this Site does not have.`);
    }
    return { page: page.reference, label };
  };

  const written = <T>(entry: T): T => {
    // After the commit; the outbox rows are already written, this only spares them the next tick.
    schedulePhisAddonEventDelivery(siteId);
    return entry;
  };

  return {
    async subject() {
      requireBelievableCaller("subject");
      return actorUserId == null ? null : ensureEntitlementSubject(getPool(), siteId, actorUserId);
    },

    async check({ product, subject }) {
      requireBelievableCaller("check");
      // A product nobody registered entitles nobody: its entries are kept and do not count.
      const row = isPhisProductId(product) ? await resolveSubject(subject) : null;
      return readEntitlementState(getPool(), { siteId, subjectId: row?.id ?? null, product });
    },

    async checkMany({ products, subject }) {
      requireBelievableCaller("checkMany");
      if (!Array.isArray(products) || products.length > CHECK_MANY_MAX) {
        throw new PhisEntitlementError("invalid_input", `${addonId} called entitlements.checkMany with products that is not a list of at most ${CHECK_MANY_MAX} product ids.`);
      }
      const ids = products.map((product) => readProductId("checkMany", product));
      if (ids.length === 0) return [];
      const row = await resolveSubject(subject);
      return readEntitlementStates(getPool(), { siteId, subjectId: row?.id ?? null, products: ids });
    },

    async subjectForUser({ userId }) {
      requireBelievableCaller("subjectForUser");
      if (!Number.isSafeInteger(userId) || userId <= 0) {
        throw new PhisEntitlementError("invalid_input", `${addonId} called entitlements.subjectForUser with a userId that is not a positive whole number.`);
      }
      const holds = actorUserId == null ? null : await input.readSiteAccess();
      if (!holds || !(holds(PHIS_SITE_ACCESS.accounting) || holds(PHIS_SITE_ACCESS.support) || await input.holdsOwnLadderEditor?.() === true)) {
        throw new PhisEntitlementError("forbidden",
          `${addonId} called entitlements.subjectForUser for a person acting without the Site access accounting or support or Editor on ${addonId}; another member's subject is for staff acting on their behalf.`,
        );
      }
      return ensureMemberEntitlementSubject(getPool(), siteId, userId);
    },

    async redeliver({ product }) {
      requireBelievableCaller("redeliver");
      const id = readProductId("redeliver", product);
      const holds = actorUserId == null ? null : await input.readSiteAccess();
      if (!holds || !holds(PHIS_SITE_ACCESS.accounting)) {
        throw new PhisEntitlementError("forbidden",
          `${addonId} called entitlements.redeliver for a person acting without the Site access accounting; delivering a product's holders again is accounting's to ask.`,
        );
      }
      // The listener rule every other entitlement.changed row is written by: enabled and declaring the handler.
      if (!listPhisEntitlementListeners().includes(addonId)) {
        throw new PhisEntitlementError("invalid_state",
          `${addonId} called entitlements.redeliver without a handler for entitlement.changed in its manifest; there is nothing to deliver to.`,
        );
      }
      // A product this Site lacks, or one that is locked, is held by nobody: nothing is queued.
      const queued = await redeliverEntitlementChanged(getPool(), { siteId, addonId, product: id });
      return { queued: queued > 0 ? written(queued) : queued };
    },

    async list({ subject, subjects, product, flags }) {
      requireBelievableCaller("list");
      const resolveBundles = (readFlagBits(flags, LIST_FLAGS, `${addonId} called entitlements.list with flags that`) & PhisEntitlementListFlag.ResolveBundles) !== 0;
      if (subjects !== undefined) {
        if (subject !== undefined) {
          throw new PhisEntitlementError("invalid_input", `${addonId} called entitlements.list with both subject and subjects; one names whom it lists.`);
        }
        if (!Array.isArray(subjects) || subjects.length > LIST_SUBJECTS_MAX || subjects.some((entry) => typeof entry !== "string")) {
          throw new PhisEntitlementError("invalid_input", `${addonId} called entitlements.list with subjects that is not a list of at most ${LIST_SUBJECTS_MAX} subjects.`);
        }
        if (subjects.length === 0) return [];
        // One statement for all of them; a reference that is nobody here simply has no entries.
        return whole(await listEntitlements(getPool(), { siteId, subjectReferences: [...new Set(subjects)], product: product ?? null, resolveBundles }));
      }
      // Without a subject and without anybody acting there is nobody to list for; a Site-wide read is not offered.
      const row = await resolveSubject(subject);
      return row ? whole(await listEntitlements(getPool(), { siteId, subjectId: row.id, product: product ?? null, resolveBundles })) : [];
    },

    async listNamed({ entries }) {
      requireBelievableCaller("listNamed");
      if (!Array.isArray(entries) || entries.length > PHIS_ENTITLEMENT_NAMED_MAX) {
        throw new PhisEntitlementError("invalid_input", `${addonId} called entitlements.listNamed with entries that is not a list of at most ${PHIS_ENTITLEMENT_NAMED_MAX} names.`);
      }
      if (entries.length === 0) return [];
      const names = entries.map((entry) => {
        if (!entry || typeof entry !== "object" || typeof entry.source !== "string" || typeof entry.reference !== "string"
          || (entry.subject !== undefined && typeof entry.subject !== "string")) {
          throw new PhisEntitlementError("invalid_input", `${addonId} called entitlements.listNamed with a name that is not { source, reference, product, subject? }.`);
        }
        return { source: entry.source, reference: entry.reference, product: readProductId("listNamed", entry.product), subject: entry.subject };
      });
      // A name without a subject is the acting person's; with nobody acting it names nobody's entry.
      const acting = names.some((name) => name.subject === undefined) && actorUserId != null
        ? await ensureEntitlementSubject(getPool(), siteId, actorUserId) : null;
      return listNamedEntitlements(getPool(), { siteId, entries: names, fallbackSubject: acting });
    },

    async grant({ subject, product, reference, startsAt, endsAt, subscriptionId, quantity, replaces }) {
      requireBelievableCaller("grant");
      const id = readProductId("grant", product);
      const ownReference = readReference(reference);
      let replaced: { product: PhisProductId; reference: string } | null = null;
      if (replaces !== undefined) {
        if (!replaces || typeof replaces !== "object" || Object.keys(replaces).some((key) => key !== "product" && key !== "reference")) {
          throw new PhisEntitlementError("invalid_input", `${addonId} called entitlements.grant with replaces that is not { product, reference }.`);
        }
        replaced = { product: readProductId("grant", replaces.product), reference: readReference(replaces.reference) };
        if (replaced.product === id && replaced.reference === ownReference) {
          throw new PhisEntitlementError("invalid_input", `${addonId} called entitlements.grant with replaces naming the entry being granted; an entry replaces another one.`);
        }
      }
      const found = await readProduct(getPool(), siteId, id);
      if (!found) throw new PhisEntitlementError("not_found", `${addonId} called entitlements.grant for product "${id}", which this Site does not have.`);
      await requireWritable("grant", id, found);
      if (subscriptionId !== undefined) {
        if (endsAt !== undefined && endsAt !== null) {
          throw new PhisEntitlementError("invalid_input", "An entry bound to a subscription has no written end; leave endsAt out.");
        }
        // A subscription belongs to the Add-on that created it: another's, or one this Site does not have, is refused alike.
        if (typeof subscriptionId !== "string" || !await isSubscriptionOfAddon(getPool(), siteId, subscriptionId, addonId)) {
          throw new PhisEntitlementError("not_found", `${addonId} called entitlements.grant with a subscription it did not create on this Site.`);
        }
      }
      const row = typeof subject === "string" ? await findEntitlementSubject(getPool(), siteId, subject) : null;
      if (!row) {
        throw new PhisEntitlementError("not_found", `${addonId} called entitlements.grant for a subject this Site does not have.`);
      }
      const starts = readInstant(startsAt, "startsAt");
      const ends = readInstant(endsAt, "endsAt");
      if (ends && Date.parse(ends) <= Date.parse(starts ?? new Date().toISOString())) {
        throw new PhisEntitlementError("invalid_input", "endsAt must be after the start.");
      }
      const entry = await grantEntitlement(getPool(), {
        siteId, subjectId: row.id, product: id, source: addonId, reference: ownReference,
        startsAt: starts, endsAt: ends, quantity: readQuantity(quantity, found), counted: (found.flags & PhisProductFlag.Counted) !== 0, subscriptionId: subscriptionId ?? null,
        replaces: replaced, listeners: listPhisEntitlementListeners(),
      }).catch((error: unknown) => {
        if (!(error instanceof EntitlementReplacesMissingError)) throw error;
        throw new PhisEntitlementError("not_found", `${addonId} called entitlements.grant with replaces naming an entry it does not have; an entry replaces one of the same source.`);
      });
      if (!entry) throw new PhisEntitlementError("invalid_state", `${addonId} called entitlements.grant for product "${id}", which is not active; a new entry needs an active product.`);
      return written(entry);
    },

    async update({ product, reference, endsAt, quantity, setFlags, clearFlags, subscriptionId }) {
      requireBelievableCaller("update");
      const id = readProductId("update", product);
      const set = readFlagBits(setFlags, PhisEntitlementFlag.Suspended, `${addonId} called entitlements.update with setFlags that`);
      const clear = readFlagBits(clearFlags, PhisEntitlementFlag.Suspended, `${addonId} called entitlements.update with clearFlags that`);
      if ((set & clear) !== 0) {
        throw new PhisEntitlementError("invalid_input", `${addonId} called entitlements.update setting and clearing the same bit.`);
      }
      // Only away from a subscription, never onto one.
      if (subscriptionId !== undefined && subscriptionId !== null) {
        throw new PhisEntitlementError("invalid_input", `${addonId} called entitlements.update with a subscriptionId; an entry is only taken off its subscription (null).`);
      }
      // Whether the entry is bound is the entry's to say; the write refuses an end on one that stays bound.
      // An entry is changed whatever became of its product; the product is read for its quantity rule only.
      const found = await readProduct(getPool(), siteId, id);
      await requireWritable("update", id, found);
      if (quantity !== undefined && !found) {
        throw new PhisEntitlementError("not_found", `${addonId} called entitlements.update with a quantity for product "${id}", which this Site no longer has.`);
      }
      return written(await updateEntitlement(getPool(), {
        siteId, source: addonId, product: id, reference: readReference(reference),
        ...(endsAt !== undefined ? { endsAt: readInstant(endsAt, "endsAt") } : {}),
        ...(quantity !== undefined ? { quantity: readQuantity(quantity, found!) } : {}),
        setFlags: set, clearFlags: clear,
        ...(subscriptionId === null ? { unbind: true } : {}),
        listeners: listPhisEntitlementListeners(),
      }));
    },

    async reportDelivery({ entryId, product, state, link }) {
      // No acting user needed -- event and job handlers report -- but never an unverified hook.
      requireBelievableCaller("reportDelivery");
      if (!Number.isSafeInteger(entryId) || entryId <= 0) {
        throw new PhisEntitlementError("invalid_input", `${addonId} called entitlements.reportDelivery with an entryId that is not a positive whole number.`);
      }
      const id = readProductId("reportDelivery", product);
      /*
       * The product's deliverer reports on it, else its supplier: an Add-on that neither supplies the product
       * nor declares that it delivers is refused before anything is read, the seller included. Whether a
       * declaring Add-on may -- the first to report claims, another's claim refuses it -- is decided under the
       * product's row lock, with the report.
       */
      const declaresDelivery = getPhisAddonInstalledManifest()[addonId]?.manifest.entitlements?.delivers !== undefined;
      const forbidden = () => new PhisEntitlementError(
        "forbidden",
        `${addonId} called entitlements.reportDelivery for product "${id}", which it neither supplies nor declares that it delivers.`,
      );
      if (splitPhisProductId(id).supplier !== addonId && !declaresDelivery) throw forbidden();
      if (state !== "pending" && state !== "delivered" && state !== "failed") {
        throw new PhisEntitlementError("invalid_input", `${addonId} called entitlements.reportDelivery with a state that is not pending, delivered or failed.`);
      }
      const read = await readDeliveryLink(link);
      const entry = await reportEntitlementDelivery(getPool(), {
        siteId, entryId, product: id, state, link: read, reporter: { kind: "addon", addonId, declaresDelivery },
        listeners: listPhisEntitlementListeners(), productListeners: listPhisProductListeners(),
      });
      if (entry === "not-part") {
        throw new PhisEntitlementError("invalid_input", `${addonId} called entitlements.reportDelivery for product "${id}", which is neither the entry's product nor a part of its bundle.`);
      }
      if (entry === "forbidden") throw forbidden();
      if (entry === "claimed") {
        throw new PhisEntitlementError(
          "delivery_claimed",
          `${addonId} called entitlements.reportDelivery for product "${id}", which another Add-on delivers; the claim is that Add-on's until staff release it.`,
        );
      }
      if (entry === "no-product") {
        throw new PhisEntitlementError("not_found", `${addonId} called entitlements.reportDelivery for product "${id}", which this Site does not have; there is nothing to claim.`);
      }
      return entry === null ? null : written(entry);
    },

    async revoke({ product, reference }) {
      /*
       * Taking back needs no leave. A source whose leave the operator withdrew must still be able to say
       * that what it stated no longer holds -- a refund after the shop was switched to another -- and it
       * reaches its own entries only. Nor does it need the product to be there.
       */
      requireBelievableCaller("revoke");
      if (!isPhisProductId(product)) return null;
      return written(await updateEntitlement(getPool(), {
        siteId, source: addonId, product, reference: readReference(reference), revoke: true, listeners: listPhisEntitlementListeners(),
      }));
    },

    async groupRules(input) {
      requireBelievableCaller("groupRules");
      const product = input?.product === undefined ? null : readProductId("groupRules", input.product);
      return (await listPhisGroupRules(getPool(), { siteId, product, visibleTo: addonId })).map(asGroupRule);
    },

    /*
     * A rule grants as `grant` does, so it is set on the same leave -- the operator allowed this source for the
     * product's supplier, or it supplies the product and the product is free -- and only on a group of this
     * Add-on's own: somebody else's members are not its to hand anything to, and a rule on their group would
     * tell it who joined.
     */
    async setGroupRule(input) {
      requireBelievableCaller("setGroupRule");
      const groupId = readGroupId("setGroupRule", input?.groupId);
      const id = readProductId("setGroupRule", input?.product);
      const found = await readProduct(getPool(), siteId, id);
      if (!found) {
        throw new PhisEntitlementError("not_found", `${addonId} called entitlements.setGroupRule for product "${id}", which this Site does not have.`);
      }
      await requireWritable("setGroupRule", id, found);
      const result = await setPhisGroupRule(getPool(), {
        siteId, groupId, product: id, setBy: addonId, setByUserId: null, provider: addonId, providers: readPhisInstalledProviders,
      });
      if (typeof result === "string") throw groupRuleRefusal("setGroupRule", result, groupId, id);
      if (result.created) schedulePhisGroupRuleAnnouncement(siteId);
      return asGroupRule(result.rule);
    },

    async removeGroupRule(input) {
      requireBelievableCaller("removeGroupRule");
      const groupId = readGroupId("removeGroupRule", input?.groupId);
      const id = readProductId("removeGroupRule", input?.product);
      const removed = await removePhisGroupRule(getPool(), { siteId, groupId, product: id, provider: addonId });
      if (removed === "foreign-group") throw groupRuleRefusal("removeGroupRule", removed, groupId, id);
      if (removed === null) return null;
      schedulePhisGroupRuleAnnouncement(siteId);
      return asGroupRule(removed);
    },
  } satisfies PhisEntitlementsCapabilityV1;
}

/** The contract's rule, without what Core keeps beside it. */
function asGroupRule(rule: PhisStoredGroupRule): PhisEntitlementGroupRule {
  return { id: rule.id, groupId: rule.groupId, product: rule.product, setBy: rule.setBy, createdAt: rule.createdAt };
}

function readGroupId(call: string, value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) {
    throw new PhisEntitlementError("invalid_input", `entitlements.${call} takes a groupId that is a positive whole number.`);
  }
  return value;
}

/** A refusal of `setPhisGroupRule`/`removePhisGroupRule`, as the contract names it. */
function groupRuleRefusal(call: string, refusal: PhisGroupRuleRefusal, groupId: number, product: PhisProductId) {
  switch (refusal) {
    case "no-group":
      return new PhisEntitlementError("not_found", `entitlements.${call}: this Site has no group ${groupId}.`);
    case "no-product":
      return new PhisEntitlementError("not_found", `entitlements.${call}: this Site has no product "${product}".`);
    case "foreign-group":
      return new PhisEntitlementError("forbidden", `entitlements.${call}: group ${groupId} is another provider's; a rule is set on the caller's own groups.`);
    case "group-retired":
      return new PhisEntitlementError("invalid_state", `entitlements.${call}: group ${groupId} is retired.`);
    case "product-inactive":
      return new PhisEntitlementError("invalid_state", `entitlements.${call}: product "${product}" is not active.`);
  }
}

/** The source name of an entry the operator wrote by hand. */
export { PHIS_ENTITLEMENT_CORE_SOURCE };
