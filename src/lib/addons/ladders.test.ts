import { describe, expect, it, vi } from "vitest";

import { PHI_CORE_ROLE_PROVIDER_ID, PhiBaseRole, type PhiLadderKey } from "@phis/contracts/access";

vi.mock("server-only", () => ({}));
vi.mock("./installed.ts", () => ({
  getPhisAddonInstalledManifest: () => ({
    "@acme/shop": { flags: 1, manifest: { addonId: "@acme/shop", sourceLocale: "en", duties: [{ bit: 0, label: "Invoices", description: "x" }] } },
    "@acme/off": { flags: 0, manifest: { addonId: "@acme/off" } },
    "@acme/away": { flags: 1, manifest: { addonId: "@acme/away" } },
  }),
}));
vi.mock("@/db/user-site-memberships", () => ({ getEffectiveUserSiteAuthorization: async () => ({}) }));

import {
  decidePhiLadderGrant,
  decidePhiTeamGrants,
  listPhiCountingLadders,
  projectPhiUserStanding,
  projectPhiViewerLevelClaims,
} from "./ladders.ts";
import { buildPhisAddonLevelsCapability, type PhisActingSubject } from "./levels-capability.ts";

const SHOP = "@acme/shop" as PhiLadderKey;
const ladders = listPhiCountingLadders(new Set(["@acme/shop", "@acme/off"]));

function subject(flags: number, levelClaims: { ladder: PhiLadderKey; level: number; duties: number }[] = []): PhisActingSubject {
  return {
    authenticated: true, enabled: true, coreRoleFlags: flags,
    roleClaims: flags ? [{ providerId: PHI_CORE_ROLE_PROVIDER_ID, flags }] : [],
    levelClaims,
  };
}

const row = (level: number, duties: number, team: null | { id: number; level: number } = null) => ({
  ladder_key: SHOP, level, duties,
  group_id: team?.id ?? null, group_name: team ? `Team ${team.id}` : null, team_level: team?.level ?? null,
});

describe("the ladders that count on a Site", () => {
  it("are the enabled Add-ons available on the Site, with their declared duty bits", () => {
    expect([...ladders.keys()]).toEqual([SHOP]);
    expect(ladders.get(SHOP)!.dutyMask).toBe(1);
  });
});

describe("level evaluation", () => {
  it("folds the own grant and every Team: the highest level, every duty, undeclared bits dropped", () => {
    // Team rows already carry min(maxLevel, teamLevel) and the duties the Team level reaches (SQL).
    const claims = projectPhiViewerLevelClaims([row(1, 0), row(7, 1 | 4, { id: 5, level: 7 }), row(3, 0, { id: 6, level: 15 })], ladders);
    expect(claims).toEqual([{ ladder: SHOP, level: 7, duties: 1 }]);
  });

  it("drops a ladder that does not count here", () => {
    expect(projectPhiViewerLevelClaims([{ ladder_key: "@acme/away", level: 15, duties: 0 }], ladders)).toEqual([]);
  });

  it("answers levels:v1 with the Admin holding every level and duty, a Manager every duty, nobody nothing", async () => {
    const ask = (actor: PhisActingSubject | null) => buildPhisAddonLevelsCapability({
      addonId: SHOP, actorUserId: actor ? 9 : null, readSubject: async () => actor ?? subject(0),
    });
    expect(await ask(subject(PhiBaseRole.Admin)).level()).toBe("manager");
    expect(await ask(subject(PhiBaseRole.Admin)).hasDuty(0)).toBe(true);
    expect(await ask(subject(PhiBaseRole.Maintainer)).level()).toBe(null);
    expect(await ask(subject(PhiBaseRole.Staff, [{ ladder: SHOP, level: 15, duties: 0 }])).duties()).toBe(0b11111);
    expect(await ask(subject(PhiBaseRole.Staff, [{ ladder: SHOP, level: 3, duties: 1 }])).level()).toBe("author");
    expect(await ask(subject(PhiBaseRole.Staff, [{ ladder: SHOP, level: 3, duties: 1 }])).hasDuty(1)).toBe(false);
    expect(await ask(null).hasDuty(0)).toBe(false);
    await expect(ask(subject(PhiBaseRole.Admin)).level("@other/addon" as PhiLadderKey)).rejects.toThrow(/not its own ladder/u);
  });
});

describe("the origin projection", () => {
  it("names the Team a Core role and a level come from", () => {
    const standing = projectPhiUserStanding({
      userId: 9,
      personalCoreRoleFlags: PhiBaseRole.Staff,
      teamCoreRoleRows: [{ group_id: 5, group_name: "Accounting", team_level: 1, role_flags: PhiBaseRole.Accountant | PhiBaseRole.Admin }],
      ladderRows: [row(7, 1, { id: 5, level: 7 })],
      ladders,
    });
    // A Team never gives Admin, whatever a row says.
    expect(standing.coreRoles.flags).toBe(PhiBaseRole.Staff | PhiBaseRole.Accountant);
    expect(standing.ladders[0]!.origins[0]!.origin).toEqual({ kind: "team", groupId: 5, groupName: "Team 5", teamLevel: 7 });
  });
});

describe("who may grant on a ladder", () => {
  const base = { actorUserId: 2, targetUserId: 9, ladders, ladder: SHOP, before: null };

  it("never lets anybody grant to themselves, the Admin included", () => {
    expect(decidePhiLadderGrant({ ...base, actor: subject(PhiBaseRole.Admin), targetUserId: 2, after: { level: 1, duties: 0 } }))
      .toEqual({ allowed: false, reason: "self" });
  });

  it("lets the Admin make a Manager, and a Manager grant up to Editor and duties only", () => {
    expect(decidePhiLadderGrant({ ...base, actor: subject(PhiBaseRole.Admin), after: { level: 15, duties: 1 } }).allowed).toBe(true);
    const manager = subject(PhiBaseRole.Staff, [{ ladder: SHOP, level: 15, duties: 0 }]);
    expect(decidePhiLadderGrant({ ...base, actor: manager, after: { level: 7, duties: 1 } }).allowed).toBe(true);
    expect(decidePhiLadderGrant({ ...base, actor: manager, after: { level: 15, duties: 0 } })).toEqual({ allowed: false, reason: "level_too_high" });
    expect(decidePhiLadderGrant({ ...base, actor: manager, before: { level: 15, duties: 0 }, after: null }))
      .toEqual({ allowed: false, reason: "manager_is_admins" });
  });

  it("refuses an Editor, a Maintainer, a ladder that does not count, and an undeclared duty", () => {
    expect(decidePhiLadderGrant({ ...base, actor: subject(PhiBaseRole.Staff, [{ ladder: SHOP, level: 7, duties: 31 }]), after: { level: 1, duties: 0 } }).allowed).toBe(false);
    expect(decidePhiLadderGrant({ ...base, actor: subject(PhiBaseRole.Maintainer), after: { level: 1, duties: 0 } }).allowed).toBe(false);
    expect(decidePhiLadderGrant({ ...base, actor: subject(PhiBaseRole.Admin), ladder: "@acme/away" as PhiLadderKey, after: { level: 1, duties: 0 } }))
      .toEqual({ allowed: false, reason: "ladder_unknown" });
    expect(decidePhiLadderGrant({ ...base, actor: subject(PhiBaseRole.Admin), after: { level: 1, duties: 2 } }))
      .toEqual({ allowed: false, reason: "ladder_unknown" });
  });

  it("lets the operator (no account) grant anything", () => {
    expect(decidePhiLadderGrant({ ...base, actor: subject(0), actorUserId: null, after: { level: 15, duties: 1 } }).allowed).toBe(true);
  });
});

describe("who may change what a Team carries", () => {
  const empty = { groupId: 5, coreRoleFlags: 0, ladders: [] };
  const withShop = { ...empty, ladders: [{ ladder: SHOP, maxLevel: 7 as const, duties: [{ duty: 0 as const, minTeamLevel: 7 as const }] }] };
  const manager = subject(PhiBaseRole.Staff, [{ ladder: SHOP, level: 15, duties: 0 }]);

  it("gives Core roles to the Admin alone", () => {
    const after = { ...empty, coreRoleFlags: PhiBaseRole.Accountant };
    expect(decidePhiTeamGrants({ actor: subject(PhiBaseRole.Admin), actorUserId: 2, actorIsMember: false, ladders, before: empty, after }).allowed).toBe(true);
    expect(decidePhiTeamGrants({ actor: manager, actorUserId: 2, actorIsMember: false, ladders, before: empty, after }))
      .toEqual({ allowed: false, reason: "not_permitted" });
    expect(decidePhiTeamGrants({ actor: subject(PhiBaseRole.Maintainer), actorUserId: 2, actorIsMember: false, ladders, before: empty, after }).allowed).toBe(false);
  });

  it("lets a ladder's Manager set that ladder's entry, never for a Team they stand in", () => {
    expect(decidePhiTeamGrants({ actor: manager, actorUserId: 2, actorIsMember: false, ladders, before: empty, after: withShop }).allowed).toBe(true);
    expect(decidePhiTeamGrants({ actor: manager, actorUserId: 2, actorIsMember: true, ladders, before: empty, after: withShop }))
      .toEqual({ allowed: false, reason: "self" });
  });
});
