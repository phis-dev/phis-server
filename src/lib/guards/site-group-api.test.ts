import { describe, expect, it } from "vitest";

import { PhiSiteGroupKind } from "@phis/contracts/site-groups";

import {
  canWriteSiteGroupMembership,
  decideSiteGroupCreation,
  decideSiteGroupMembershipWrite,
  siteGroupAbilities,
  siteGroupCandidateScope,
  type SiteGroupApiAuthority,
} from "@/lib/guards/site-group-api";
import { projectSiteGroupMemberForMember } from "@/db/site-groups";
import {
  PhiGroupMembershipFlags,
  PhiSiteGroupFlags,
  normalizePhiSiteGroupFlags,
  phiSiteGroupFixedFlags,
  phiSiteGroupInitialFlags,
} from "@/lib/constants/site-groups";

const MANAGER = { siteWide: false, membershipFlags: PhiGroupMembershipFlags.Manager };
const SITE_WIDE = { siteWide: true, membershipFlags: PhiGroupMembershipFlags.Manager };

/*
 * The levels are cumulative, so a Manager who could set or clear the Manager bit would be granting or
 * revoking their own authority. Both sides are checked: the level being written and the level already
 * on the row, because demoting or removing a Manager is a demotion just as much as never appointing
 * one. It also means a group cannot lose its last Manager from the inside.
 */
describe("canWriteSiteGroupMembership", () => {
  it("lets a Manager set Author and Member", () => {
    for (const next of [PhiGroupMembershipFlags.Member, PhiGroupMembershipFlags.Author]) {
      expect(canWriteSiteGroupMembership(MANAGER, { next, current: PhiGroupMembershipFlags.Member })).toBe(true);
    }
  });

  it("stops a Manager from appointing another Manager", () => {
    expect(canWriteSiteGroupMembership(MANAGER, {
      next: PhiGroupMembershipFlags.Manager,
      current: PhiGroupMembershipFlags.Author,
    })).toBe(false);
  });

  it("stops a Manager from demoting an existing Manager", () => {
    expect(canWriteSiteGroupMembership(MANAGER, {
      next: PhiGroupMembershipFlags.Author,
      current: PhiGroupMembershipFlags.Manager,
    })).toBe(false);
  });

  it("stops a Manager from removing an existing Manager", () => {
    expect(canWriteSiteGroupMembership(MANAGER, { current: PhiGroupMembershipFlags.Manager })).toBe(false);
  });

  it("lets a Manager remove an Author", () => {
    expect(canWriteSiteGroupMembership(MANAGER, { current: PhiGroupMembershipFlags.Author })).toBe(true);
  });

  it("lets Maintainer and Admin write any level", () => {
    expect(canWriteSiteGroupMembership(SITE_WIDE, {
      next: PhiGroupMembershipFlags.Manager,
      current: PhiGroupMembershipFlags.Manager,
    })).toBe(true);
    expect(canWriteSiteGroupMembership(SITE_WIDE, { current: PhiGroupMembershipFlags.Manager })).toBe(true);
  });
});

describe("what one member sees of another", () => {
  const member = {
    userId: 7,
    displayName: "Codex AI",
    email: "ai@example.com",
    companyName: "Acme",
    membershipFlags: PhiGroupMembershipFlags.Author,
    sourceProviderId: "@phis/server/core",
    sourceConnectionKey: "local",
    validUntil: null,
    createdAt: "2026-08-24T00:00:00.000Z",
    via: null,
  };

  it("never hands a colleague an address", () => {
    expect(projectSiteGroupMemberForMember(member, PhiSiteGroupFlags.ShowMemberCompany).email).toBeNull();
    expect(projectSiteGroupMemberForMember(member, 0).email).toBeNull();
  });

  it("shows the company only when the group says so", () => {
    expect(projectSiteGroupMemberForMember(member, 0).companyName).toBeNull();
    expect(projectSiteGroupMemberForMember(member, PhiSiteGroupFlags.ShowMemberCompany).companyName)
      .toBe("Acme");
  });

  it("keeps the name and the level, which is what the list is for", () => {
    const projected = projectSiteGroupMemberForMember(member, 0);
    expect(projected.displayName).toBe("Codex AI");
    expect(projected.membershipFlags).toBe(PhiGroupMembershipFlags.Author);
  });
});

describe("group display flags", () => {
  it("drops a bit this build does not know", () => {
    expect(normalizePhiSiteGroupFlags(PhiSiteGroupFlags.ShowMemberCompany | (1 << 5)))
      .toBe(PhiSiteGroupFlags.ShowMemberCompany);
  });

  it("starts every kind with the company shown and fixes it on for a Team and a Company only", () => {
    for (const kind of [1, 2, 3]) expect(phiSiteGroupInitialFlags(kind)).toBe(PhiSiteGroupFlags.ShowMemberCompany);
    expect(phiSiteGroupFixedFlags(1)).toBe(PhiSiteGroupFlags.ShowMemberCompany);
    expect(phiSiteGroupFixedFlags(2)).toBe(PhiSiteGroupFlags.ShowMemberCompany);
    expect(phiSiteGroupFixedFlags(3)).toBe(0);
  });

  it("treats anything that is not a flag value as none", () => {
    expect(normalizePhiSiteGroupFlags(-1)).toBe(0);
    expect(normalizePhiSiteGroupFlags("1")).toBe(0);
    expect(normalizePhiSiteGroupFlags(undefined)).toBe(0);
  });
});


const { Member, Author, Editor, Manager } = PhiGroupMembershipFlags;

function authority(
  kind: number,
  roles: { admin?: boolean; maintainer?: boolean; own?: number; delegated?: boolean; elsewhere?: boolean },
): SiteGroupApiAuthority {
  const siteWide = roles.admin === true || roles.maintainer === true;
  return {
    siteWide,
    admin: roles.admin === true,
    membershipFlags: siteWide || roles.delegated === true ? Manager : roles.own ?? 0,
    ownFlags: roles.own ?? 0,
    kind,
    providerId: roles.elsewhere === true || roles.delegated === true ? "@pgtest/shop" : "@phis/server/core",
    administeredHere: roles.elsewhere !== true,
    membersWrittenElsewhere: roles.elsewhere === true ? "written by @pgtest/shop" : null,
    delegated: roles.delegated === true,
  };
}

const ACTOR = 10;
const OTHER = 20;
const write = (
  who: SiteGroupApiAuthority,
  input: { target?: number; current?: number; next?: number; staff?: boolean; direct?: boolean },
) =>
  decideSiteGroupMembershipWrite(who, {
    actorUserId: ACTOR,
    targetUserId: input.target ?? OTHER,
    current: input.current ?? 0,
    next: input.next,
    targetIsStaff: input.staff,
    // Somebody with a level is taken to hold it directly unless the test says otherwise.
    direct: input.direct ?? (input.current ?? 0) !== 0,
  });
const refusal = (decision: ReturnType<typeof write>) => (decision.allowed ? null : decision.error);

describe("a Team's members (decideSiteGroupMembershipWrite)", () => {
  const team = PhiSiteGroupKind.Team;

  it("leaves a Team's members to the Admin and its Manager, never to a Maintainer by that role", () => {
    expect(refusal(write(authority(team, { maintainer: true }), { next: Member, staff: true }))).toBe("team_members_admin_only");
    expect(refusal(write(authority(team, { maintainer: true }), { current: Member }))).toBe("team_members_admin_only");
    expect(refusal(write(authority(team, { admin: true }), { next: Manager }))).toBeNull();
  });

  it("lets a Team Manager admit Staff accounts up to Editor, Maintainers included, but no customer", () => {
    const manager = authority(team, { own: Manager });
    for (const next of [Member, Author, Editor]) {
      expect(refusal(write(manager, { next, staff: true }))).toBeNull();
    }
    expect(refusal(write(manager, { next: Member, staff: false }))).toBe("not_staff");
    // A level change of somebody already in the Team asks nothing about Staff.
    expect(refusal(write(manager, { current: Member, next: Editor }))).toBeNull();
  });

  it("keeps the Manager level the Admin's", () => {
    const manager = authority(team, { own: Manager });
    expect(refusal(write(manager, { next: Manager, staff: true }))).toBe("manager_level_forbidden");
    expect(refusal(write(manager, { current: Manager, next: Editor }))).toBe("manager_level_forbidden");
    expect(refusal(write(manager, { current: Manager }))).toBe("manager_level_forbidden");
    expect(refusal(write(manager, { current: Editor }))).toBeNull();
  });

  it("lets nobody add or change themselves, the Admin included, but everybody leave", () => {
    for (const who of [authority(team, { admin: true }), authority(team, { own: Manager }), authority(team, { own: Member })]) {
      expect(refusal(write(who, { target: ACTOR, next: Editor, current: who.ownFlags, staff: true }))).toBe("self");
    }
    expect(refusal(write(authority(team, { admin: true }), { target: ACTOR, next: Member }))).toBe("self");
    expect(refusal(write(authority(team, { own: Manager }), { target: ACTOR, current: Manager }))).toBeNull();
    expect(refusal(write(authority(team, { own: Member }), { target: ACTOR, current: Member }))).toBeNull();
  });

  it("refuses a member below Manager anything about others", () => {
    expect(refusal(write(authority(team, { own: Editor }), { next: Member, staff: true }))).toBe("team_members_admin_only");
  });
});

describe("a Company's or Project's members (decideSiteGroupMembershipWrite)", () => {
  for (const kind of [PhiSiteGroupKind.Company, PhiSiteGroupKind.Project]) {
    it(`kind ${kind}: Maintainer adds and writes any level, the Manager changes and removes below Manager`, () => {
      expect(refusal(write(authority(kind, { maintainer: true }), { next: Manager }))).toBeNull();
      expect(refusal(write(authority(kind, { admin: true }), { next: Member }))).toBeNull();
      expect(refusal(write(authority(kind, { own: Manager }), { current: Member, next: Editor }))).toBeNull();
      expect(refusal(write(authority(kind, { own: Manager }), { current: Editor }))).toBeNull();
      expect(refusal(write(authority(kind, { own: Manager }), { next: Manager }))).toBe("manager_level_forbidden");
    });

    it(`kind ${kind}: nobody below Maintainer adds somebody who is not directly in it`, () => {
      const manager = authority(kind, { own: Manager });
      expect(refusal(write(manager, { next: Member }))).toBe("invite_only");
      // Reached through a member group only: a level, but no row of their own.
      expect(refusal(write(manager, { current: Editor, next: Editor, direct: false }))).toBe("invite_only");
      expect(refusal(write(authority(kind, { delegated: true }), { next: Member }))).toBe("invite_only");
    });
  }
});

describe("an Add-on's group delegated to the Site (decideSiteGroupMembershipWrite)", () => {
  it("lets somebody meeting groupWriter.requires write a direct member's any level and remove anybody", () => {
    for (const kind of [PhiSiteGroupKind.Company, PhiSiteGroupKind.Project]) {
      expect(refusal(write(authority(kind, { delegated: true }), { current: Member, next: Manager }))).toBeNull();
      expect(refusal(write(authority(kind, { delegated: true }), { current: Manager }))).toBeNull();
    }
  });
});

describe("what an actor may do with a group (siteGroupAbilities)", () => {
  const live = { local: true, retired: false, carriesGrants: false };

  it("lets a Maintainer create, rename and retire a Team, and nothing else", () => {
    expect(siteGroupAbilities(authority(PhiSiteGroupKind.Team, { maintainer: true }), live)).toEqual({
      members: false, invite: false, add: false, rename: true, retire: true, reactivate: false, flags: false, nest: false,
    });
  });

  it("lets the Team Manager run members, invitations and settings, not the name or retirement", () => {
    expect(siteGroupAbilities(authority(PhiSiteGroupKind.Team, { own: Manager }), live)).toEqual({
      members: true, invite: true, add: true, rename: false, retire: false, reactivate: false, flags: true, nest: false,
    });
  });

  it("puts a Team that carries grants back in service only through the Admin", () => {
    const retired = { local: true, retired: true, carriesGrants: true };
    expect(siteGroupAbilities(authority(PhiSiteGroupKind.Team, { maintainer: true }), retired).reactivate).toBe(false);
    expect(siteGroupAbilities(authority(PhiSiteGroupKind.Team, { admin: true }), retired).reactivate).toBe(true);
    expect(siteGroupAbilities(authority(PhiSiteGroupKind.Team, { maintainer: true }), { ...retired, carriesGrants: false }).reactivate)
      .toBe(true);
  });

  it("lets a Company's or Project's Manager invite, rename and retire it, but add nobody directly", () => {
    const manager = siteGroupAbilities(authority(PhiSiteGroupKind.Project, { own: Manager }), live);
    expect(manager).toMatchObject({ members: true, invite: true, add: false, rename: true, retire: true, reactivate: false });
    expect(siteGroupAbilities(authority(PhiSiteGroupKind.Company, { maintainer: true }), live))
      .toMatchObject({ invite: true, add: true });
    expect(siteGroupAbilities(authority(PhiSiteGroupKind.Company, { own: Manager }), { ...live, retired: true }))
      .toMatchObject({ invite: false, add: false });
    expect(siteGroupAbilities(authority(PhiSiteGroupKind.Company, { own: Manager }), { ...live, local: false }).rename).toBe(false);
  });
});

describe("members only where the Site writes them (siteGroupAbilities, owner 2026-12-13)", () => {
  const addonGroup = { local: false, retired: false, carriesGrants: false };

  it("offers no member control for a group whose members its Add-on writes, not even to the Admin", () => {
    for (const roles of [{ admin: true }, { maintainer: true }, { own: Manager }]) {
      expect(siteGroupAbilities(authority(PhiSiteGroupKind.Company, { ...roles, elsewhere: true }), addonGroup).members).toBe(false);
    }
  });

  it("offers the members of a delegated group to Maintainer, Admin, its Manager and the delegate", () => {
    for (const roles of [{ admin: true }, { maintainer: true }, { own: Manager }, { delegated: true }]) {
      expect(siteGroupAbilities(authority(PhiSiteGroupKind.Company, roles), addonGroup).members).toBe(true);
    }
  });

  it("gives the delegate the members and nothing else of the group", () => {
    expect(siteGroupAbilities(authority(PhiSiteGroupKind.Company, { delegated: true }), addonGroup)).toEqual({
      members: true, invite: true, add: false, rename: false, retire: false, reactivate: false, flags: false, nest: false,
    });
  });

  it("lets Maintainer and Admin nest groups into Core's own Companies and Projects in service, nobody else", () => {
    const core = { local: true, retired: false, carriesGrants: false };
    for (const kind of [PhiSiteGroupKind.Company, PhiSiteGroupKind.Project]) {
      expect(siteGroupAbilities(authority(kind, { maintainer: true }), core).nest).toBe(true);
      expect(siteGroupAbilities(authority(kind, { admin: true }), { ...core, retired: true }).nest).toBe(false);
      expect(siteGroupAbilities(authority(kind, { own: Manager }), core).nest).toBe(false);
      expect(siteGroupAbilities(authority(kind, { admin: true }), addonGroup).nest).toBe(false);
    }
    expect(siteGroupAbilities(authority(PhiSiteGroupKind.Team, { admin: true }), core).nest).toBe(false);
  });

});

describe("whom a candidate search answers (siteGroupCandidateScope)", () => {
  it("answers a Team Manager Staff only, the Admin everybody, a Maintainer nobody", () => {
    expect(siteGroupCandidateScope(authority(PhiSiteGroupKind.Team, { own: Manager }))).toBe("staff");
    expect(siteGroupCandidateScope(authority(PhiSiteGroupKind.Team, { admin: true }))).toBe("all");
    expect(siteGroupCandidateScope(authority(PhiSiteGroupKind.Team, { maintainer: true }))).toBeNull();
  });

  it("answers a Company's or Project's Manager and delegate nobody, Maintainer and Admin everybody", () => {
    expect(siteGroupCandidateScope(authority(PhiSiteGroupKind.Company, { own: Manager }))).toBeNull();
    expect(siteGroupCandidateScope(authority(PhiSiteGroupKind.Project, { own: Manager }))).toBeNull();
    expect(siteGroupCandidateScope(authority(PhiSiteGroupKind.Company, { delegated: true }))).toBeNull();
    expect(siteGroupCandidateScope(authority(PhiSiteGroupKind.Company, { maintainer: true }))).toBe("all");
  });
});

describe("who creates which kind (decideSiteGroupCreation)", () => {
  it("lets Maintainer and Admin create every kind", () => {
    for (const kind of [PhiSiteGroupKind.Team, PhiSiteGroupKind.Company, PhiSiteGroupKind.Project]) {
      expect(decideSiteGroupCreation({ siteWide: true, managesTeamOrProject: false }, kind)).toEqual({
        allowed: true, creatorBecomesManager: false,
      });
    }
  });

  it("lets a Team's or Project's Manager create a Project, which they then manage, and nothing else", () => {
    const manager = { siteWide: false, managesTeamOrProject: true };
    expect(decideSiteGroupCreation(manager, PhiSiteGroupKind.Project)).toEqual({ allowed: true, creatorBecomesManager: true });
    expect(decideSiteGroupCreation(manager, PhiSiteGroupKind.Team).allowed).toBe(false);
    expect(decideSiteGroupCreation(manager, PhiSiteGroupKind.Company).allowed).toBe(false);
    expect(decideSiteGroupCreation({ siteWide: false, managesTeamOrProject: false }, PhiSiteGroupKind.Project).allowed).toBe(false);
  });
});
