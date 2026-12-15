import type { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { PhiSiteGroupKind } from "@phis/contracts/site-groups";

import {
  PHI_GROUP_NESTING_MAX_MEMBER_GROUPS,
  PHI_GROUP_NESTING_MAX_PARENTS,
  PhiGroupNestingError,
  removePhiGroupEdge,
  writePhiGroupEdge,
} from "@/db/site-group-nesting.mts";
import {
  projectPhiEffectiveGroupClaims,
  readEffectiveGroupFlagsWithDb,
  removeLocalSiteGroupMembership,
  setLocalSiteGroupMembership,
  setSiteGroupRetirement,
  type PhiEffectiveGroupMemberRow,
} from "@/db/site-groups";
import { ensurePhisAddonSiteGroups, retirePhisAddonSiteGroup } from "@/db/server-addon-groups.mts";
import { phiEffectiveGroupMemberRowsSql } from "@/db/site-groups";
import {
  closePhiTestPool,
  createPhiTestGroup,
  createPhiTestSite,
  createPhiTestUser,
  dropPhiTestSites,
  requirePhiTestDatabase,
  type PhiTestSite,
} from "../../test/pg/harness";

/*
 * Nested groups on the database (GROUPS_AND_STORAGE.md, "Nested groups"; owner, 2026-12-13): the graph's
 * rules, and the flat rows an edge implies -- written on the write path, so every reader reads rows as it
 * always did.
 */

const configured = process.env.PHIS_PG_TEST === "1";
const CORE = "@phis/server/core";
const ADDON = "@pgtest/nesting";
const { Member, Author, Editor, Manager } = { Member: 1, Author: 3, Editor: 7, Manager: 15 } as const;

describe.skipIf(!configured)("nested groups on the database", () => {
  let pool: Pool;
  let site: PhiTestSite;
  let sequence = 0;

  const group = (kind: number = PhiSiteGroupKind.Company) => createPhiTestGroup(site, `nest-${++sequence}`, kind);
  const nest = (groupId: number, memberGroupId: number, membershipFlags: 1 | 3 | 7 = Member, providerId = CORE) =>
    writePhiGroupEdge(pool, { siteId: site.id, groupId, memberGroupId, membershipFlags, providerId, providers: () => [] });
  const refusal = async (promise: Promise<unknown>) => {
    try {
      await promise;
      return null;
    } catch (error) {
      if (error instanceof PhiGroupNestingError) return error.code;
      throw error;
    }
  };
  async function rows(userId: number, groupId?: number) {
    const { rows: found } = await pool.query<{
      group_id: number; source_provider_id: string; source_connection_key: string;
      source_binding_or_assertion_key: string; membership_flags: number; valid_until: Date | null;
    }>(
      `SELECT group_id, source_provider_id, source_connection_key, source_binding_or_assertion_key, membership_flags, valid_until
       FROM phis.site_group_members WHERE site_id = $1 AND user_id = $2 AND ($3::int IS NULL OR group_id = $3)
       ORDER BY group_id, source_connection_key, source_binding_or_assertion_key`,
      [site.id, userId, groupId ?? null],
    );
    return found;
  }
  const nested = async (userId: number, groupId: number) =>
    (await rows(userId, groupId)).filter((row) => row.source_connection_key === "nested");
  async function claim(userId: number, groupId: number, available: ReadonlySet<string> = new Set()) {
    const { rows: effective } = await pool.query<PhiEffectiveGroupMemberRow>(phiEffectiveGroupMemberRowsSql("$1", "$2"), [site.id, userId]);
    const { rows: keyed } = await pool.query<{ provider_id: string; key: string }>(
      `SELECT provider_id, key FROM phis.site_groups WHERE id = $1`, [groupId],
    );
    return projectPhiEffectiveGroupClaims(effective, available)
      .find((entry) => entry.providerId === keyed[0]!.provider_id && entry.key === keyed[0]!.key)?.flags ?? 0;
  }
  async function revision(userId: number) {
    const { rows: found } = await pool.query<{ authorization_revision: number }>(
      `SELECT authorization_revision FROM phis.user_site_memberships WHERE site_id = $1 AND user_id = $2`,
      [site.id, userId],
    );
    return Number(found[0]!.authorization_revision);
  }
  const join = (groupId: number, userId: number, membershipFlags: number = Member) =>
    setLocalSiteGroupMembership({ siteId: site.id, groupId, userId, membershipFlags });

  beforeAll(async () => {
    pool = await requirePhiTestDatabase();
    site = await createPhiTestSite("nesting");
  });

  afterAll(async () => {
    await pool.query(`DELETE FROM phis.site_groups WHERE provider_id = $1`, [ADDON]);
    await dropPhiTestSites();
    await closePhiTestPool();
  });

  it("refuses a cycle, a self-edge and a Team as the group gaining members", async () => {
    const [a, b, c] = [await group(), await group(), await group()];
    await nest(a, b);
    await nest(b, c);
    expect(await refusal(nest(c, a))).toBe("nesting_cycle");
    expect(await refusal(nest(b, a))).toBe("nesting_cycle");
    expect(await refusal(nest(a, a))).toBe("nesting_cycle");
    const team = await group(PhiSiteGroupKind.Team);
    expect(await refusal(nest(team, a))).toBe("nesting_refused");
    // A Team as the member group is allowed.
    expect(await refusal(nest(a, team))).toBeNull();
  });

  it("refuses a chain longer than three edges, counted through the new edge", async () => {
    const [a, b, c, d, e] = [await group(), await group(), await group(), await group(), await group()];
    await nest(a, b);
    await nest(b, c);
    await nest(c, d);
    expect(await refusal(nest(d, e))).toBe("nesting_too_deep");
    // Above the top too.
    expect(await refusal(nest(e, a))).toBe("nesting_too_deep");
    // Rewriting the level of an edge on the longest chain is no longer chain.
    expect(await refusal(nest(b, c, Editor))).toBeNull();
  });

  it(`makes a group a member of at most ${PHI_GROUP_NESTING_MAX_PARENTS} groups`, async () => {
    const member = await group();
    for (let index = 0; index < PHI_GROUP_NESTING_MAX_PARENTS; index += 1) await nest(await group(), member);
    expect(await refusal(nest(await group(), member))).toBe("nesting_fan_out");
  });

  it(`gives a group at most ${PHI_GROUP_NESTING_MAX_MEMBER_GROUPS} member groups`, async () => {
    const parent = await group();
    // Written straight into the table: ten thousand edges through the writer would test patience, not the rule.
    await pool.query(
      `WITH made AS (
         INSERT INTO phis.site_groups (site_id, provider_id, key, name, kind)
         SELECT $1, $2, 'fan-' || n, 'fan-' || n, 2 FROM generate_series(1, $4::int) AS n
         RETURNING id
       )
       INSERT INTO phis.site_group_edges (site_id, group_id, member_group_id, provider_id, membership_flags)
       SELECT $1, $3, id, $2, 1 FROM made`,
      [site.id, CORE, parent, PHI_GROUP_NESTING_MAX_MEMBER_GROUPS],
    );
    expect(await refusal(nest(parent, await group()))).toBe("nesting_fan_out");
  });

  it("gives the edge's level at every hop, never the member's level below it, and never Manager", async () => {
    const [a, b, c] = [await group(), await group(), await group()];
    const person = await createPhiTestUser(site);
    await join(c, person, Manager);
    await nest(b, c, Editor);
    await nest(a, b, Member);
    expect(await nested(person, b)).toEqual([expect.objectContaining({
      membership_flags: Editor, source_binding_or_assertion_key: `group:${c}`, source_provider_id: CORE,
    })]);
    expect(await nested(person, a)).toEqual([expect.objectContaining({
      membership_flags: Member, source_binding_or_assertion_key: `group:${b}`,
    })]);
    expect(await claim(person, a)).toBe(Member);
    await expect(nest(a, b, Manager as never)).rejects.toThrow(/never Manager/);
  });

  it("carries valid_until: the latest of the rows it came from, none where one has none", async () => {
    const [a, b] = [await group(), await group()];
    const person = await createPhiTestUser(site);
    await pool.query(
      `INSERT INTO phis.site_group_members (group_id, user_id, site_id, source_provider_id, source_binding_or_assertion_key, membership_flags, valid_until)
       VALUES ($1, $2, $3, $4, 'pgtest-1', 1, NOW() + INTERVAL '1 day'), ($1, $2, $3, $4, 'pgtest-2', 1, NOW() + INTERVAL '2 days')`,
      [b, person, site.id, CORE],
    );
    await nest(a, b);
    const [first] = await nested(person, a);
    const { rows: latest } = await pool.query<{ latest: Date }>(
      `SELECT MAX(valid_until) AS latest FROM phis.site_group_members WHERE group_id = $1 AND user_id = $2`, [b, person],
    );
    expect(first!.valid_until!.toISOString()).toBe(latest[0]!.latest.toISOString());
    // A row without an end makes the derived row end never.
    await join(b, person, Author);
    expect((await nested(person, a))[0]!.valid_until).toBeNull();
    // An expired row relays nothing.
    const other = await createPhiTestUser(site);
    await pool.query(
      `INSERT INTO phis.site_group_members (group_id, user_id, site_id, source_provider_id, source_binding_or_assertion_key, membership_flags, valid_until)
       VALUES ($1, $2, $3, $4, 'pgtest', 1, NOW() - INTERVAL '1 minute')`,
      [b, other, site.id, CORE],
    );
    await join(await group(), other);
    expect(await nested(other, a)).toEqual([]);
  });

  it("keeps the derived row when a direct row in the same group goes, and drops it with the edge", async () => {
    const [a, b] = [await group(), await group()];
    const person = await createPhiTestUser(site);
    await join(b, person);
    await nest(a, b, Author);
    await join(a, person, Editor);
    await removeLocalSiteGroupMembership({ siteId: site.id, groupId: a, userId: person });
    expect((await rows(person, a)).map((row) => row.source_connection_key)).toEqual(["nested"]);
    expect(await claim(person, a)).toBe(Author);
    // Leaving the member group takes the derived row along.
    await removeLocalSiteGroupMembership({ siteId: site.id, groupId: b, userId: person });
    expect(await rows(person, a)).toEqual([]);
    await join(b, person);
    expect(await nested(person, a)).toHaveLength(1);
    expect(await removePhiGroupEdge(pool, { siteId: site.id, groupId: a, memberGroupId: b, providerId: CORE, providers: () => [] })).toBe(true);
    expect(await rows(person, a)).toEqual([]);
    expect(await removePhiGroupEdge(pool, { siteId: site.id, groupId: a, memberGroupId: b, providerId: CORE, providers: () => [] })).toBe(false);
  });

  it("relays nothing through a retired group, either end, and brings it back on restore", async () => {
    const [a, b, c] = [await group(), await group(), await group()];
    const person = await createPhiTestUser(site);
    await join(c, person);
    await nest(b, c);
    await nest(a, b);
    expect(await nested(person, a)).toHaveLength(1);

    // B retired: nothing relayed into it, nothing through it.
    await setSiteGroupRetirement({ siteId: site.id, groupId: b, retired: true });
    expect(await nested(person, b)).toEqual([]);
    expect(await nested(person, a)).toEqual([]);
    await setSiteGroupRetirement({ siteId: site.id, groupId: b, retired: false });
    expect(await nested(person, b)).toHaveLength(1);
    expect(await nested(person, a)).toHaveLength(1);

    // A retired: its derived rows go, and come back with it; the edges stay throughout.
    await setSiteGroupRetirement({ siteId: site.id, groupId: a, retired: true });
    expect(await nested(person, a)).toEqual([]);
    expect(await nested(person, b)).toHaveLength(1);
    // No new edge into or out of a retired group.
    expect(await refusal(nest(a, await group()))).toBe("nesting_refused");
    await setSiteGroupRetirement({ siteId: site.id, groupId: a, retired: false });
    expect(await nested(person, a)).toHaveLength(1);
  });

  it("drops what an unavailable Add-on's group relays, however far up a Core group sits", async () => {
    const [made] = await ensurePhisAddonSiteGroups(pool, {
      providers: () => [],
      addonId: ADDON, siteId: site.id, declared: [{ key: "firm", name: "Firm", kind: PhiSiteGroupKind.Company }],
    });
    const firm = made!.groupId;
    const [b, a] = [await group(), await group()];
    const person = await createPhiTestUser(site);
    await setLocalSiteGroupMembership({ siteId: site.id, groupId: firm, userId: person, membershipFlags: Member, providerId: ADDON });
    await nest(b, firm, Author);
    await nest(a, b, Member);
    expect((await nested(person, b))[0]!.source_provider_id).toBe(ADDON);
    expect((await nested(person, a))[0]!.source_provider_id).toBe(ADDON);
    // Available: both claims hold. Gone: neither, the Core group two edges up included.
    const available = new Set([ADDON]);
    expect(await claim(person, b, available)).toBe(Author);
    expect(await claim(person, a, available)).toBe(Member);
    expect(await claim(person, b, new Set())).toBe(0);
    expect(await claim(person, a, new Set())).toBe(0);
    // A direct Core row in B relays on its own, beside the Add-on's.
    await join(b, person);
    expect((await nested(person, a)).map((row) => row.source_provider_id).sort()).toEqual([CORE, ADDON].sort());
    expect(await claim(person, a, new Set())).toBe(Member);
  });

  it("retires and restores an Add-on's group with its relays and moves the revisions it never moved", async () => {
    const [made] = await ensurePhisAddonSiteGroups(pool, {
      providers: () => [],
      addonId: ADDON, siteId: site.id, declared: [{ key: "firm-retire", name: "Firm", kind: PhiSiteGroupKind.Company }],
    });
    const firm = made!.groupId;
    const a = await group();
    const person = await createPhiTestUser(site);
    await setLocalSiteGroupMembership({ siteId: site.id, groupId: firm, userId: person, membershipFlags: Member, providerId: ADDON });
    await nest(a, firm);
    const before = await revision(person);
    expect(await retirePhisAddonSiteGroup(pool, { addonId: ADDON, siteId: site.id, groupId: firm, providers: () => [] })).toBe(true);
    expect(await nested(person, a)).toEqual([]);
    expect(await revision(person)).toBeGreaterThan(before);
    const retired = await revision(person);
    const [restored] = await ensurePhisAddonSiteGroups(pool, {
      providers: () => [],
      addonId: ADDON, siteId: site.id, declared: [{ key: "firm-retire", name: "Firm", kind: PhiSiteGroupKind.Company }],
    });
    expect(restored!.action).toBe("restored");
    expect(await nested(person, a)).toHaveLength(1);
    expect(await revision(person)).toBeGreaterThan(retired);
  });

  it("moves the authorization revision of everybody an edge reaches, and of nobody else", async () => {
    const [a, b] = [await group(), await group()];
    const [inside, outside] = [await createPhiTestUser(site), await createPhiTestUser(site)];
    await join(b, inside);
    await join(await group(), outside);
    const [insideBefore, outsideBefore] = [await revision(inside), await revision(outside)];
    await nest(a, b);
    expect(await revision(inside)).toBeGreaterThan(insideBefore);
    expect(await revision(outside)).toBe(outsideBefore);
    // Rewriting an edge to the level it has changes no row and moves nothing.
    const unchanged = await revision(inside);
    await nest(a, b);
    expect(await revision(inside)).toBe(unchanged);
    // A claim read sees the derived level.
    expect((await readEffectiveGroupFlagsWithDb(pool, site.id, inside, new Set())).length).toBeGreaterThanOrEqual(2);
  });

  it("keeps an edge with the provider that wrote it", async () => {
    const [a, b] = [await group(), await group()];
    await nest(a, b, Member, CORE);
    expect(await refusal(nest(a, b, Author, ADDON))).toBe("nesting_refused");
    expect(await removePhiGroupEdge(pool, { siteId: site.id, groupId: a, memberGroupId: b, providerId: ADDON, providers: () => [] })).toBe(false);
  });
});
