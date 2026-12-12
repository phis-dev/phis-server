import { describe, expect, it, vi } from "vitest";

import { PHI_CORE_ROLE_PROVIDER_ID, PhiBaseRole, type PhiLadderKey } from "@phis/contracts/access";
import type { PhiTeamGrants } from "@phis/contracts/levels";

vi.mock("server-only", () => ({}));
vi.mock("./installed.ts", () => ({
  getPhisAddonInstalledManifest: () => ({
    "@acme/shop": { flags: 1, manifest: { addonId: "@acme/shop", name: "Shop", packageName: "@acme/shop", sourceLocale: "en", levels: 15, levelDescriptions: { member: "Read shop data.", manager: "Run the shop." }, duties: [{ bit: 0, label: "Invoices", description: "x" }] } },
    "@acme/off": { flags: 0, manifest: { addonId: "@acme/off", levels: 15 } },
    "@acme/away": { flags: 1, manifest: { addonId: "@acme/away", name: "Away", levels: 15 } },
    // Member and Editor only.
    "@acme/desk": { flags: 1, manifest: { addonId: "@acme/desk", levels: 1 | 4 } },
    // No levels: no ladder.
    "@acme/plain": { flags: 1, manifest: { addonId: "@acme/plain" } },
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
import { canPhiManageAccounting, PHI_CORE_ACCOUNTING_LADDER, PHI_CORE_LADDER_LEVEL_DESCRIPTIONS } from "@/lib/authorization";

const SHOP = "@acme/shop" as PhiLadderKey;
const ACCOUNTING = PHI_CORE_ACCOUNTING_LADDER;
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
  it("are Core's own, then the enabled Add-ons available on the Site, with their declared duty bits", () => {
    expect([...ladders.keys()]).toEqual([ACCOUNTING, SHOP]);
    expect(ladders.get(SHOP)!.dutyMask).toBe(1);
    expect(ladders.get(ACCOUNTING)).toEqual({ ladder: ACCOUNTING, label: "Accounting", duties: [], dutyMask: 0, levels: 1 | 8, sourceLocale: null, levelDescriptions: PHI_CORE_LADDER_LEVEL_DESCRIPTIONS[ACCOUNTING] });
    expect(Object.keys(PHI_CORE_LADDER_LEVEL_DESCRIPTIONS[ACCOUNTING])).toEqual(["member", "manager"]);
    expect(ladders.get(SHOP)!.levelDescriptions).toEqual({ member: "Read shop data.", manager: "Run the shop." });
    expect(ladders.get(SHOP)!.levels).toBe(15);
    // An Add-on's ladder is called by its manifest name, else by its id.
    expect(ladders.get(SHOP)!.label).toBe("Shop");
    expect(listPhiCountingLadders(new Set(["@acme/away"])).get("@acme/away" as PhiLadderKey)!.label).toBe("Away");
  });

  it("count Core's ladder on a Site without any Add-on", () => {
    expect([...listPhiCountingLadders(new Set()).keys()]).toEqual([ACCOUNTING]);
    expect(projectPhiViewerLevelClaims([{ ladder_key: ACCOUNTING, level: 15, duties: 0 }], listPhiCountingLadders(new Set()), PhiBaseRole.Accountant))
      .toEqual([{ ladder: ACCOUNTING, level: 15, duties: 0 }]);
  });

  it("leave out an Add-on that declares no levels: it has no ladder", () => {
    const here = listPhiCountingLadders(new Set(["@acme/plain", "@acme/desk"]));
    expect([...here.keys()]).toEqual([ACCOUNTING, "@acme/desk"]);
    expect(projectPhiViewerLevelClaims([{ ladder_key: "@acme/plain", level: 15, duties: 0 }], here, PhiBaseRole.Staff)).toEqual([]);
  });
});

describe("levels a ladder offers", () => {
  const DESK = "@acme/desk" as PhiLadderKey;
  const here = listPhiCountingLadders(new Set(["@acme/shop", "@acme/desk"]));
  const admin = subject(PhiBaseRole.Admin);

  it("are the only ones granted, to a person and to a Team", () => {
    const grant = (ladder: PhiLadderKey, level: number) => decidePhiLadderGrant({
      actor: admin, actorUserId: 1, targetUserId: 2, targetRoleFlags: PhiBaseRole.Staff, targetIsStaff: true, ladders: here, ladder,
      before: null, after: { level: level as 1, duties: 0 },
    });
    expect(grant(DESK, 7)).toEqual({ allowed: true });
    expect(grant(DESK, 3)).toEqual({ allowed: false, reason: "level_not_offered" });
    expect(grant(DESK, 15)).toEqual({ allowed: false, reason: "level_not_offered" });
    expect(grant(ACCOUNTING, 7)).toEqual({ allowed: false, reason: "level_not_offered" });
    const empty = { groupId: 5, coreRoleFlags: 0, ladders: [] };
    const team = (maxLevel: number) => decidePhiTeamGrants({
      actor: admin, actorUserId: 1, actorIsMember: false, ladders: here, before: empty,
      after: { ...empty, ladders: [{ ladder: DESK, maxLevel: maxLevel as 1, duties: [] }] },
    });
    expect(team(7)).toEqual({ allowed: true });
    expect(team(3)).toEqual({ allowed: false, reason: "level_not_offered", ladder: DESK });
    // An entry left as it was stays, whatever the ladder offers now.
    const stale = { ...empty, ladders: [{ ladder: DESK, maxLevel: 3 as const, duties: [] }] };
    expect(decidePhiTeamGrants({ actor: admin, actorUserId: 1, actorIsMember: false, ladders: here, before: stale, after: stale }))
      .toEqual({ allowed: true });
  });

  it("decide what a grant of a level no longer offered counts as: the highest offered one below it", () => {
    const desk = (level: number) => ({ ladder_key: DESK, level, duties: 0, group_id: null, group_name: null, team_level: null });
    expect(projectPhiViewerLevelClaims([desk(15)], here, PhiBaseRole.Staff)).toEqual([{ ladder: DESK, level: 7, duties: 0 }]);
    expect(projectPhiViewerLevelClaims([desk(3)], here, PhiBaseRole.Staff)).toEqual([{ ladder: DESK, level: 1, duties: 0 }]);
    expect(projectPhiViewerLevelClaims([{ ...desk(7), ladder_key: ACCOUNTING }], here, PhiBaseRole.Accountant))
      .toEqual([{ ladder: ACCOUNTING, level: 1, duties: 0 }]);
    const standing = projectPhiUserStanding({
      userId: 9, enabled: true, personalCoreRoleFlags: PhiBaseRole.Staff, teamCoreRoleRows: [], ladderRows: [desk(15)], ladders: here,
    });
    // The origin keeps what was granted; the ladder's level is what it counts as.
    expect(standing.ladders[0]).toMatchObject({ ladder: DESK, level: 7, inactiveReason: "level", origins: [{ level: 15 }] });
  });
});

describe("why a standing does not count as granted", () => {
  const stand = (personalCoreRoleFlags: number, enabled = true, ladderRows = [row(7, 1)]) =>
    projectPhiUserStanding({ userId: 9, enabled, personalCoreRoleFlags, teamCoreRoleRows: [], ladderRows, ladders }).ladders[0]!;

  it("is null for Staff whose grant counts, and says staff, role or level otherwise", () => {
    expect(stand(PhiBaseRole.Staff).inactiveReason).toBeNull();
    expect(stand(0).inactiveReason).toBe("staff");
    expect(stand(PhiBaseRole.Staff, false).inactiveReason).toBe("staff");
    expect(stand(PhiBaseRole.Staff, true, [{ ...row(1, 0), ladder_key: ACCOUNTING }]).inactiveReason).toBe("role");
    expect(stand(PhiBaseRole.Accountant, true, [{ ...row(1, 0), ladder_key: ACCOUNTING }]).inactiveReason).toBeNull();
  });
});

describe("customers hold no level", () => {
  it("is granted to Staff only; taking a grant back always works", () => {
    const decide = (targetIsStaff: boolean, after: { level: 1; duties: 0 } | null, actorUserId: number | null = 1) => decidePhiLadderGrant({
      actor: subject(PhiBaseRole.Admin), actorUserId, targetUserId: 2, targetRoleFlags: 0, targetIsStaff, ladders, ladder: SHOP,
      before: after ? null : { level: 1, duties: 0 }, after,
    });
    expect(decide(false, { level: 1, duties: 0 })).toEqual({ allowed: false, reason: "not_staff" });
    expect(decide(false, { level: 1, duties: 0 }, null)).toEqual({ allowed: false, reason: "not_staff" });
    expect(decide(true, { level: 1, duties: 0 })).toEqual({ allowed: true });
    expect(decide(false, null)).toEqual({ allowed: true });
  });

  it("counts nothing for somebody who is no longer Staff", () => {
    expect(projectPhiViewerLevelClaims([row(15, 1)], ladders, 0)).toEqual([]);
    const standing = projectPhiUserStanding({ userId: 9, enabled: true, personalCoreRoleFlags: 0, teamCoreRoleRows: [], ladderRows: [row(7, 1)], ladders });
    expect(standing.ladders[0]).toMatchObject({ ladder: SHOP, level: 0, duties: 0, origins: [{ level: 7, duties: 1 }] });
  });
});

describe("what defines the Site's accounting (Accounting > Settings)", () => {
  it("is a Manager on Core's accounting ladder who works in Accounting, and the Admin", () => {
    const manager = [{ ladder: ACCOUNTING, level: 15, duties: 0 }];
    expect(canPhiManageAccounting(subject(PhiBaseRole.Admin))).toBe(true);
    expect(canPhiManageAccounting(subject(PhiBaseRole.Accountant, manager))).toBe(true);
    // Below Manager, or a Manager whom no Core role lets into Accounting: a level never opens an Area.
    expect(canPhiManageAccounting(subject(PhiBaseRole.Accountant, [{ ladder: ACCOUNTING, level: 7, duties: 0 }]))).toBe(false);
    expect(canPhiManageAccounting(subject(PhiBaseRole.Accountant))).toBe(false);
    expect(canPhiManageAccounting(subject(PhiBaseRole.Maintainer, manager))).toBe(false);
    expect(canPhiManageAccounting(subject(PhiBaseRole.Staff, manager))).toBe(false);
  });

  it("is granted on Core's ladder as on any: its Manager grants up to Editor, the Admin Manager", () => {
    const manager = subject(PhiBaseRole.Accountant, [{ ladder: ACCOUNTING, level: 15, duties: 0 }]);
    const decide = (actor: PhisActingSubject, level: number) => decidePhiLadderGrant({
      actor, actorUserId: 1, targetUserId: 2, targetRoleFlags: PhiBaseRole.Accountant, targetIsStaff: true, ladders, ladder: ACCOUNTING,
      before: null, after: { level: level as 7, duties: 0 },
    });
    // Core's accounting ladder offers Member and Manager.
    expect(decide(manager, 1)).toEqual({ allowed: true });
    expect(decide(manager, 15)).toEqual({ allowed: false, reason: "level_too_high" });
    expect(decide(subject(PhiBaseRole.Admin), 15)).toEqual({ allowed: true });
    expect(decide(subject(PhiBaseRole.Accountant), 1)).toEqual({ allowed: false, reason: "not_permitted" });
    // Core's ladder declares no duties.
    expect(decidePhiLadderGrant({
      actor: subject(PhiBaseRole.Admin), actorUserId: 1, targetUserId: 2, targetRoleFlags: PhiBaseRole.Accountant, targetIsStaff: true, ladders,
      ladder: ACCOUNTING, before: null, after: { level: 1, duties: 1 },
    })).toEqual({ allowed: false, reason: "ladder_unknown" });
  });

  it("is granted only to somebody holding the Accountant role, their own or a Team's; taking it back always works", () => {
    const decide = (actorUserId: number | null, targetRoleFlags: number, after: { level: 1; duties: 0 } | null) => decidePhiLadderGrant({
      actor: subject(PhiBaseRole.Admin), actorUserId, targetUserId: 2, targetRoleFlags, targetIsStaff: targetRoleFlags !== 0, ladders, ladder: ACCOUNTING,
      before: after ? null : { level: 1, duties: 0 }, after,
    });
    const level = { level: 1 as const, duties: 0 as const };
    expect(decide(1, PhiBaseRole.Staff | PhiBaseRole.Supporter, level)).toEqual({ allowed: false, reason: "role_required" });
    expect(decide(1, PhiBaseRole.Maintainer, level)).toEqual({ allowed: false, reason: "role_required" });
    // The operator grants as the model allows, and the model asks the role of every grantee.
    expect(decide(null, PhiBaseRole.Staff, level)).toEqual({ allowed: false, reason: "role_required" });
    expect(decide(1, PhiBaseRole.Staff | PhiBaseRole.Accountant, level)).toEqual({ allowed: true });
    expect(decide(1, PhiBaseRole.Admin, level)).toEqual({ allowed: true });
    expect(decide(1, 0, null)).toEqual({ allowed: true });
    // Who may not grant at all hears that, not whether the person holds the role.
    expect(decidePhiLadderGrant({
      actor: subject(PhiBaseRole.Accountant), actorUserId: 1, targetUserId: 2, targetRoleFlags: 0, targetIsStaff: false, ladders, ladder: ACCOUNTING,
      before: null, after: level,
    })).toEqual({ allowed: false, reason: "not_permitted" });
    // An Add-on's ladder needs no role.
    expect(decidePhiLadderGrant({
      actor: subject(PhiBaseRole.Admin), actorUserId: 1, targetUserId: 2, targetRoleFlags: PhiBaseRole.Staff, targetIsStaff: true, ladders, ladder: SHOP,
      before: null, after: level,
    })).toEqual({ allowed: true });
  });

  it("is carried by a Team only where the Team carries the Accountant role", () => {
    const empty = { groupId: 5, coreRoleFlags: 0, ladders: [] };
    const entry = { ladder: ACCOUNTING, maxLevel: 1 as const, duties: [] };
    const decide = (before: PhiTeamGrants, after: PhiTeamGrants, actorUserId: number | null = 1) => decidePhiTeamGrants({
      actor: subject(PhiBaseRole.Admin), actorUserId, actorIsMember: false, ladders, before, after,
    });
    expect(decide(empty, { ...empty, ladders: [entry] })).toEqual({ allowed: false, reason: "role_required", ladder: ACCOUNTING });
    expect(decide(empty, { ...empty, ladders: [entry] }, null)).toEqual({ allowed: false, reason: "role_required", ladder: ACCOUNTING });
    // The role and the entry in one change, or the role already there.
    expect(decide(empty, { ...empty, coreRoleFlags: PhiBaseRole.Accountant, ladders: [entry] })).toEqual({ allowed: true });
    const carrying = { ...empty, coreRoleFlags: PhiBaseRole.Accountant | PhiBaseRole.Supporter, ladders: [entry] };
    // Taking the entry back, or the role (the entry stays and counts for nothing), is always allowed.
    expect(decide(carrying, { ...carrying, ladders: [] })).toEqual({ allowed: true });
    expect(decide(carrying, { ...carrying, coreRoleFlags: PhiBaseRole.Supporter })).toEqual({ allowed: true });
    // Setting the entry anew on a Team without the role is refused.
    const stale = { ...carrying, coreRoleFlags: PhiBaseRole.Supporter };
    expect(decide({ ...stale, ladders: [] }, stale)).toEqual({ allowed: false, reason: "role_required", ladder: ACCOUNTING });
    // A Team carries at most Editor, and Core's accounting ladder offers no Editor or Author.
    expect(decide(carrying, { ...carrying, ladders: [{ ...entry, maxLevel: 3 as const }] }))
      .toEqual({ allowed: false, reason: "level_not_offered", ladder: ACCOUNTING });
  });
});

describe("level evaluation", () => {
  it("folds the own grant and every Team: the highest level, every duty, undeclared bits dropped", () => {
    // Team rows already carry min(maxLevel, teamLevel) and the duties the Team level reaches (SQL).
    const claims = projectPhiViewerLevelClaims([row(1, 0), row(7, 1 | 4, { id: 5, level: 7 }), row(3, 0, { id: 6, level: 15 })], ladders, PhiBaseRole.Staff);
    expect(claims).toEqual([{ ladder: SHOP, level: 7, duties: 1 }]);
  });

  it("drops a ladder that does not count here", () => {
    expect(projectPhiViewerLevelClaims([{ ladder_key: "@acme/away", level: 15, duties: 0 }], ladders, PhiBaseRole.Staff)).toEqual([]);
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
      enabled: true,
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
  const base = { actorUserId: 2, targetUserId: 9, targetRoleFlags: PhiBaseRole.Staff, targetIsStaff: true, ladders, ladder: SHOP, before: null };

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
