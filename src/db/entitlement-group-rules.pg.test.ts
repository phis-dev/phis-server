import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import type { Pool } from "pg";

import { PhisEntitlementFlag, PhisEntitlementStateFlag, isPhisEntitlementError } from "@phis/contracts/entitlements";
import type { PhisProductId } from "@phis/contracts/products";

vi.mock("@/lib/addons/event-trigger", () => ({
  schedulePhisAddonEventDelivery: () => {},
  schedulePhisGroupRuleAnnouncement: () => {},
}));

import {
  closePhiTestPool,
  createPhiTestGroup,
  createPhiTestSite,
  createPhiTestUser,
  addPhiTestGroupMember,
  dropPhiTestSites,
  enablePhiTestAddonForSite,
  requirePhiTestDatabase,
  type PhiTestSite,
} from "../../test/pg/harness";
import {
  allowEntitlementSource,
  ensureEntitlementSubject,
  findEntitlementSubject,
  grantEntitlement,
  listEntitlements,
  readEntitlementState,
  updateEntitlement,
} from "./entitlements.mts";
import {
  PhisEntitlementOriginFlag,
  announcePhisGroupRuleEntitlements,
  removePhisGroupRule,
  revokeLapsedPhisGroupRuleEntitlements,
  setPhisGroupRule,
  syncPhisGroupRuleEntitlements,
} from "./entitlement-group-rules.mts";
import { registerProduct, setProductState } from "./products.mts";
import { removePhiGroupEdge, writePhiGroupEdge } from "./site-group-nesting.mts";
import { removeLocalSiteGroupMembership, setLocalSiteGroupMembership, setSiteGroupRetirement } from "./site-groups";
import { normalizePhisProductDraft } from "../lib/addons/product-draft.ts";
import { buildPhisAddonEntitlementsCapability } from "../lib/addons/entitlements-capability.ts";
import { PHI_CORE_GROUP_PROVIDER_ID } from "../lib/constants/site-groups.ts";

const configured = process.env.PHIS_PG_TEST === "1";

const SUPPLIER = "@pgtest/group-rule-supplier";
const SHOP = "@pgtest/group-rule-shop";
const LISTENER = "@pgtest/group-rule-listener";
const CORE = "@phis/server";

/**
 * "Members of this group hold this product" (`entitlements:v1` group rules): what joining, leaving, nesting,
 * retiring and the rule's own set and removal do to the entries Core writes, and that they never touch what the
 * same person holds otherwise.
 */
describe.skipIf(!configured)("group rules", () => {
  let pool: Pool;
  let site: PhiTestSite;
  let seq = 0;

  async function product(state: "active" | "draft" = "active") {
    seq += 1;
    const key = `p${seq}`;
    await registerProduct(pool, { siteId: site.id, supplier: SUPPLIER, listeners: [],
      draft: normalizePhisProductDraft({ key, type: "licence", title: `P${seq}`, summary: "", parts: [] }) });
    if (state === "active") await setProductState(pool, { siteId: site.id, supplier: SUPPLIER, key, state: "active", listeners: [] });
    return `${SUPPLIER}:${key}` as PhisProductId;
  }

  async function group() {
    seq += 1;
    return createPhiTestGroup(site, `pgtest-rule-${seq}`);
  }

  const join = (groupId: number, userId: number) => setLocalSiteGroupMembership({ siteId: site.id, groupId, userId, membershipFlags: 1 });
  const leave = (groupId: number, userId: number) => removeLocalSiteGroupMembership({ siteId: site.id, groupId, userId });
  const setRule = (groupId: number, id: PhisProductId) =>
    setPhisGroupRule(pool, { siteId: site.id, groupId, product: id, setBy: CORE, setByUserId: null });

  async function subjectOf(userId: number) {
    return (await findEntitlementSubject(pool, site.id, await ensureEntitlementSubject(pool, site.id, userId)))!;
  }

  async function holds(userId: number, id: PhisProductId) {
    const state = await readEntitlementState(pool, { siteId: site.id, subjectId: (await subjectOf(userId)).id, product: id });
    return (state.flags & PhisEntitlementStateFlag.Entitled) !== 0;
  }

  async function entries(userId: number, id: PhisProductId) {
    return listEntitlements(pool, { siteId: site.id, subjectId: (await subjectOf(userId)).id, product: id });
  }

  beforeAll(async () => {
    pool = await requirePhiTestDatabase();
    site = await createPhiTestSite("group-rules");
    await enablePhiTestAddonForSite(site, LISTENER);
  });

  afterAll(async () => {
    await pool.query(`DELETE FROM phis.addon_event_outbox WHERE site_id = $1`, [site.id]);
    await dropPhiTestSites();
    await pool.query(`DELETE FROM phis.server_addons WHERE addon_id = $1`, [LISTENER]);
    await closePhiTestPool();
  });

  it("gives a joining member one entry of the group's origin, and owes its event", async () => {
    const id = await product();
    const groupId = await group();
    const rule = await setRule(groupId, id);
    expect(typeof rule === "object" && rule.created).toBe(true);
    const user = await createPhiTestUser(site);
    expect(await holds(user, id)).toBe(false);

    await join(groupId, user);
    expect(await holds(user, id)).toBe(true);
    const [entry] = await entries(user, id);
    expect(entry).toMatchObject({ source: CORE, origin: { kind: "group", groupId }, endsAt: null, quantity: null, standing: "valid" });
    expect(entry!.reference).toMatch(/^group-rule:\d+:sub_/u);

    // Owed, then written to the outbox once, for the listener.
    const owed = await pool.query<{ flags: number }>(`SELECT flags FROM phis.entitlement_group_origins WHERE entitlement_id = $1`, [entry!.id]);
    expect(owed.rows[0]!.flags & PhisEntitlementOriginFlag.EventOwed).not.toBe(0);
    expect(await announcePhisGroupRuleEntitlements(pool, { listeners: [LISTENER], siteId: site.id })).toEqual([site.id]);
    const events = await pool.query<{ payload: { subject: string; product: string } }>(
      `SELECT payload FROM phis.addon_event_outbox WHERE site_id = $1 AND addon_id = $2 AND event = 'entitlement.changed' AND payload->>'product' = $3`,
      [site.id, LISTENER, id],
    );
    expect(events.rows.map((row) => row.payload.subject)).toEqual([entry!.subject]);
    expect(await announcePhisGroupRuleEntitlements(pool, { listeners: [LISTENER], siteId: site.id })).toEqual([]);

    // Joining again, or by a second way, writes no second entry.
    await join(groupId, user);
    expect(await entries(user, id)).toHaveLength(1);
  });

  it("revokes only the group's entry when the member leaves: a purchase of the same product stays", async () => {
    const id = await product();
    const groupId = await group();
    await setRule(groupId, id);
    const user = await createPhiTestUser(site);
    await join(groupId, user);
    await grantEntitlement(pool, { siteId: site.id, subjectId: (await subjectOf(user)).id, product: id, source: SHOP, reference: `order-${seq}`,
      startsAt: null, endsAt: null, quantity: null, counted: false, listeners: [] });

    await leave(groupId, user);
    const after = await entries(user, id);
    expect(after.find((entry) => entry.origin.kind === "group")!.standing).toBe("revoked");
    expect(after.find((entry) => entry.source === SHOP)!.standing).toBe("valid");
    expect(await holds(user, id)).toBe(true);

    // Rejoining takes the same entry back into force: one entry per rule and subject.
    await join(groupId, user);
    const again = await entries(user, id);
    expect(again.filter((entry) => entry.origin.kind === "group")).toHaveLength(1);
    expect(again.find((entry) => entry.origin.kind === "group")!.standing).toBe("valid");
  });

  it("follows nesting: a member of a member group holds the product, and loses it when the edge goes", async () => {
    const id = await product();
    const outer = await group();
    const inner = await group();
    await setRule(outer, id);
    const user = await createPhiTestUser(site);
    await join(inner, user);
    expect(await holds(user, id)).toBe(false);

    await writePhiGroupEdge(pool, { siteId: site.id, groupId: outer, memberGroupId: inner, membershipFlags: 1, providerId: PHI_CORE_GROUP_PROVIDER_ID });
    expect(await holds(user, id)).toBe(true);
    const [entry] = await entries(user, id);
    expect(entry!.origin).toEqual({ kind: "group", groupId: outer });

    // In the group both directly and through the edge: one entry, kept while either way holds.
    await join(outer, user);
    expect(await entries(user, id)).toHaveLength(1);
    await removePhiGroupEdge(pool, { siteId: site.id, groupId: outer, memberGroupId: inner, providerId: PHI_CORE_GROUP_PROVIDER_ID });
    expect(await holds(user, id)).toBe(true);
    await leave(outer, user);
    expect(await holds(user, id)).toBe(false);

    // Through the edge alone, removing the edge revokes it.
    await writePhiGroupEdge(pool, { siteId: site.id, groupId: outer, memberGroupId: inner, membershipFlags: 1, providerId: PHI_CORE_GROUP_PROVIDER_ID });
    expect(await holds(user, id)).toBe(true);
    await removePhiGroupEdge(pool, { siteId: site.id, groupId: outer, memberGroupId: inner, providerId: PHI_CORE_GROUP_PROVIDER_ID });
    expect(await holds(user, id)).toBe(false);
  });

  it("revokes on retirement and gives again when the group is back in service", async () => {
    const id = await product();
    const groupId = await group();
    await setRule(groupId, id);
    const user = await createPhiTestUser(site);
    await join(groupId, user);
    await setSiteGroupRetirement({ siteId: site.id, groupId, retired: true });
    expect(await holds(user, id)).toBe(false);
    // Retired: a rule is not set on it, the one there is answered.
    expect(await setRule(groupId, id)).toMatchObject({ created: false });
    expect(await setRule(groupId, await product())).toBe("group-retired");
    await setSiteGroupRetirement({ siteId: site.id, groupId, retired: false });
    expect(await holds(user, id)).toBe(true);
  });

  it("gives the members a group already has when the rule is set, and takes it back when it is removed", async () => {
    const id = await product();
    const groupId = await group();
    const members = [await createPhiTestUser(site), await createPhiTestUser(site), await createPhiTestUser(site)];
    for (const user of members) await join(groupId, user);
    const other = await createPhiTestUser(site);
    await grantEntitlement(pool, { siteId: site.id, subjectId: (await subjectOf(members[0]!)).id, product: id, source: SHOP,
      reference: `order-backfill-${seq}`, startsAt: null, endsAt: null, quantity: null, counted: false, listeners: [] });

    await setRule(groupId, id);
    for (const user of members) expect(await holds(user, id)).toBe(true);
    expect(await holds(other, id)).toBe(false);

    const removed = await removePhisGroupRule(pool, { siteId: site.id, groupId, product: id });
    expect(removed).toMatchObject({ groupId, product: id, setBy: CORE });
    expect(await holds(members[1]!, id)).toBe(false);
    expect(await holds(members[2]!, id)).toBe(false);
    // The purchase is the member's own.
    expect(await holds(members[0]!, id)).toBe(true);
    // The revoked entries keep their group as origin, and are owed their event.
    const revoked = (await entries(members[1]!, id))[0]!;
    expect(revoked.origin).toEqual({ kind: "group", groupId });
    expect(revoked.flags & PhisEntitlementFlag.Revoked).not.toBe(0);
    expect(await removePhisGroupRule(pool, { siteId: site.id, groupId, product: id })).toBeNull();
  });

  it("gives nothing for a product that is not active, and refuses a rule on it", async () => {
    const draft = await product("draft");
    const groupId = await group();
    expect(await setRule(groupId, draft)).toBe("product-inactive");
    expect(await setRule(groupId, `${SUPPLIER}:missing` as PhisProductId)).toBe("no-product");
    expect(await setRule(999_999_999, draft)).toBe("no-group");
  });

  it("revokes what a membership that ran out gave, by the job", async () => {
    const id = await product();
    const groupId = await group();
    await setRule(groupId, id);
    const user = await createPhiTestUser(site);
    await addPhiTestGroupMember({ site, groupId, userId: user, validUntilSeconds: 3600 });
    await syncPhisGroupRuleEntitlements(pool, site.id, { userIds: [user] });
    expect(await holds(user, id)).toBe(true);

    await pool.query(`UPDATE phis.site_group_members SET valid_until = NOW() - interval '1 second' WHERE group_id = $1 AND user_id = $2`, [groupId, user]);
    expect(await revokeLapsedPhisGroupRuleEntitlements(pool)).toBeGreaterThanOrEqual(1);
    expect(await holds(user, id)).toBe(false);
  });

  it("keeps a source's update and revoke and a grant by hand away from the group's entry", async () => {
    const id = await product();
    const groupId = await group();
    await setRule(groupId, id);
    const user = await createPhiTestUser(site);
    await join(groupId, user);
    const [entry] = await entries(user, id);
    expect(await updateEntitlement(pool, { siteId: site.id, source: CORE, product: id, reference: entry!.reference, revoke: true, listeners: [] })).toBeNull();
    expect(await holds(user, id)).toBe(true);
    await expect(grantEntitlement(pool, { siteId: site.id, subjectId: (await subjectOf(user)).id, product: id, source: CORE,
      reference: entry!.reference, startsAt: null, endsAt: null, quantity: null, counted: false, listeners: [] })).rejects.toThrow(/Core's own/u);
  });

  describe("an Add-on's rules", () => {
    const ADDON = "@pgtest/group-rule-addon";
    const capability = () => buildPhisAddonEntitlementsCapability({
      addonId: ADDON, siteId: site.id, actorUserId: null, readSiteAccess: async () => { throw new Error("not asked"); },
    });

    async function addonGroup() {
      seq += 1;
      const { rows } = await pool.query<{ id: number }>(
        `INSERT INTO phis.site_groups (site_id, provider_id, key, name, kind) VALUES ($1, $2, $3, $3, 2) RETURNING id`,
        [site.id, ADDON, `addon-${seq}`],
      );
      return rows[0]!.id;
    }

    const refusal = async (call: Promise<unknown>) => {
      const error = await call.then(() => null, (cause: unknown) => cause);
      return isPhisEntitlementError(error) ? error.code : error;
    };

    it("sets rules on its own groups for products it may grant, and is refused elsewhere", async () => {
      const id = await product();
      const own = await addonGroup();
      // Not allowed to grant the supplier's products yet.
      expect(await refusal(capability().setGroupRule({ groupId: own, product: id }))).toBe("forbidden");
      await allowEntitlementSource(pool, { siteId: site.id, source: ADDON, suppliers: [SUPPLIER], grantedByUserId: null });

      // Somebody else's group, a group or product the Site does not have, a product that is not active.
      expect(await refusal(capability().setGroupRule({ groupId: await group(), product: id }))).toBe("forbidden");
      expect(await refusal(capability().setGroupRule({ groupId: 999_999_999, product: id }))).toBe("not_found");
      expect(await refusal(capability().setGroupRule({ groupId: own, product: `${SUPPLIER}:missing` as PhisProductId }))).toBe("not_found");
      expect(await refusal(capability().setGroupRule({ groupId: own, product: await product("draft") }))).toBe("invalid_state");
      expect(await refusal(capability().setGroupRule({ groupId: 0, product: id }))).toBe("invalid_input");

      const user = await createPhiTestUser(site);
      await setLocalSiteGroupMembership({ siteId: site.id, groupId: own, userId: user, membershipFlags: 1, providerId: ADDON });
      const rule = await capability().setGroupRule({ groupId: own, product: id });
      expect(rule).toMatchObject({ groupId: own, product: id, setBy: ADDON });
      expect(Object.keys(rule).sort()).toEqual(["createdAt", "groupId", "id", "product", "setBy"]);
      expect(await holds(user, id)).toBe(true);
      // An upsert: the same rule again.
      expect((await capability().setGroupRule({ groupId: own, product: id })).id).toBe(rule.id);

      expect((await capability().groupRules({})).map((entry) => entry.id)).toContain(rule.id);
      expect(await capability().groupRules({ product: id })).toEqual([rule]);

      expect(await refusal(capability().removeGroupRule({ groupId: await group(), product: id }))).toBe("forbidden");
      expect(await capability().removeGroupRule({ groupId: own, product: id })).toEqual(rule);
      expect(await holds(user, id)).toBe(false);
      expect(await capability().removeGroupRule({ groupId: own, product: id })).toBeNull();
    });

    it("reaches none of it from an unverified hook", async () => {
      const unsigned = buildPhisAddonEntitlementsCapability({
        addonId: ADDON, siteId: site.id, actorUserId: null, unauthenticated: true, readSiteAccess: async () => { throw new Error("not asked"); },
      });
      expect(await refusal(unsigned.groupRules({}))).toBe("forbidden");
      expect(await refusal(unsigned.setGroupRule({ groupId: 1, product: `${SUPPLIER}:p1` as PhisProductId }))).toBe("forbidden");
      expect(await refusal(unsigned.removeGroupRule({ groupId: 1, product: `${SUPPLIER}:p1` as PhisProductId }))).toBe("forbidden");
    });
  });
});
