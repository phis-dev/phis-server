import "server-only";

import { NextRequest, NextResponse } from "next/server";

import { PhiSiteGroupKind, readPhiSiteGroupKind } from "@phis/contracts/site-groups";

import { isPhiSiteStaff } from "@/db/ladder-grants.mts";
import { meetsPhiSiteGroupDelegation, readPhiSiteGroupAdministration } from "@/lib/addons/group-administration";
import {
  createLocalSiteGroup,
  getSiteGroupById,
  listDirectSiteGroupIdsForUser,
  managesSiteGroupOfKinds,
  readEffectiveGroupMembershipFlags,
  setLocalSiteGroupMembership,
} from "@/db/site-groups";
import { getPool, withTransaction } from "@/lib/db";
import { logRuntimeEvent } from "@/lib/log";
import { PhiGroupMembershipFlags } from "@/lib/constants/site-groups";
import {
  canPhiViewerAccess,
  PHI_ACCESS_SITE_ADMIN,
  PHI_ACCESS_SITE_MAINTENANCE,
} from "@/lib/authorization";
import {
  requireSiteAuthenticatedApiContext,
  type SiteAdminApiContext,
  type SiteAdminApiGuardedContext,
} from "@/lib/guards/site-admin-api";

/**
 * What one actor is to one group (GROUPS_AND_STORAGE.md, "Who administers a group").
 *
 * The group's kind decides what each authority means. A Team carries rights, so its members are the Admin's
 * and the Team Manager's to administer, and a Maintainer only creates, renames and retires it. A Company or a
 * Project carries none, and a Maintainer administers it as before. The decisions below read this once per
 * request; the guards only establish it.
 */
export type SiteGroupApiAuthority = {
  /** Maintainer or Admin. */
  siteWide: boolean;
  /** The Site Admin. */
  admin: boolean;
  /**
   * The actor's level in this group for reading: Manager for Maintainer and Admin, who read every group as
   * its administration does, else their own.
   */
  membershipFlags: number;
  /** The actor's own effective level in this group, never raised by a Site role. */
  ownFlags: number;
  /** The group's kind (`PhiSiteGroupKind`); null where no such group exists on the Site. */
  kind: number | null;
  /** The group's provider, whose id a membership written here carries; null where there is no group. */
  providerId: string | null;
  /**
   * Whether the Site's group administration writes this group's members (`readPhiSiteGroupAdministration`):
   * Core's own groups, an Add-on's declared groups, and its runtime groups where the manifest says
   * `groupWriter.members: "site"` -- while the Add-on is available (owner, 2026-12-13).
   */
  administeredHere: boolean;
  /** Where it is not: what the 409 says about where the members are written. */
  membersWrittenElsewhere: string | null;
  /**
   * Whether the actor administers this group's members by delegation: an Add-on's group administered
   * here, and the actor meets the manifest's `groupWriter.requires` (a Shop Manager for the Shop's groups).
   * Members only -- the name, the flags and retirement stay with the group's Manager and the Site.
   */
  delegated: boolean;
};

export type SiteGroupApiContext = SiteAdminApiGuardedContext & { authority: SiteGroupApiAuthority };

/** A group guard answers a context or an error, as `SiteAdminApiGuard` does. */
export type SiteGroupApiGuard =
  | { context: SiteGroupApiContext; error: null }
  | { context: null; error: NextResponse };

type Subject = Pick<NonNullable<SiteAdminApiContext["siteRole"]>, "roleClaims" | "groupClaims">;

function subjectOf(siteRole: Subject | null | undefined) {
  return { authenticated: true, roleClaims: siteRole?.roleClaims ?? [], groupClaims: siteRole?.groupClaims ?? [] };
}

/** Whether the actor is Maintainer or Admin, and whether Admin. */
export function readSiteGroupSiteRoles(siteRole: Subject | null | undefined) {
  const subject = subjectOf(siteRole);
  return {
    siteWide: canPhiViewerAccess(subject, PHI_ACCESS_SITE_MAINTENANCE),
    admin: canPhiViewerAccess(subject, PHI_ACCESS_SITE_ADMIN),
  };
}

const isManager = (flags: number) =>
  (flags & PhiGroupMembershipFlags.Manager) === PhiGroupMembershipFlags.Manager;

/**
 * Authorizes finding people to put in a group, before the group is known: someone who manages no group has
 * no one to look for. Which people a search then answers is the group's kind's question
 * (`siteGroupCandidateScope`).
 */
export async function requireSiteGroupManagerAnywhereApiContext(
  request: NextRequest,
): Promise<SiteGroupApiGuard> {
  const guarded = await requireSiteAuthenticatedApiContext(request);
  if (guarded.error) return { context: null, error: guarded.error };

  const context = guarded.context;
  const { siteWide, admin } = readSiteGroupSiteRoles(context.siteRole);
  const managesSomething = siteWide || (context.siteRole.groupClaims ?? []).some((claim) => isManager(claim.flags));
  if (!managesSomething) {
    return {
      context: null,
      error: NextResponse.json(
        { error: "Group manager, maintainer, or admin authority required." },
        { status: 403 },
      ),
    };
  }

  return {
    context: {
      ...context,
      authority: {
        siteWide, admin, membershipFlags: PhiGroupMembershipFlags.Manager, ownFlags: 0, kind: null,
        providerId: null, administeredHere: false, membersWrittenElsewhere: null, delegated: false,
      },
    },
    error: null,
  };
}

/**
 * Authorizes reading one group.
 *
 * Membership is what grants it: someone in a group sees who else is in it. Work is assigned to a
 * person as readily as to a team, and a list only Managers could read would put that behind an
 * authority nobody needs for it. What a member sees of the others is narrower than what
 * administration sees -- that is a projection question, settled where the rows are built.
 */
export async function requireSiteGroupMemberApiContext(
  request: NextRequest,
  groupId: number,
): Promise<SiteGroupApiGuard> {
  return authorizeSiteGroupRequest(request, groupId, PhiGroupMembershipFlags.Member);
}

/**
 * Authorizes a group administration request: Maintainer and Admin, or the group's own Manager. What each of
 * them may then write is decided per operation (`decideSiteGroupMembershipWrite`, `siteGroupAbilities`),
 * because it depends on the group's kind and on the level a request is trying to set.
 */
export async function requireSiteGroupManagerApiContext(
  request: NextRequest,
  groupId: number,
): Promise<SiteGroupApiGuard> {
  return authorizeSiteGroupRequest(request, groupId, PhiGroupMembershipFlags.Manager);
}

async function authorizeSiteGroupRequest(
  request: NextRequest,
  groupId: number,
  requiredLevel: number,
): Promise<SiteGroupApiGuard> {
  const guarded = await requireSiteAuthenticatedApiContext(request);
  if (guarded.error) return { context: null, error: guarded.error };

  const context = guarded.context;
  const { siteWide, admin } = readSiteGroupSiteRoles(context.siteRole);
  const group = await getSiteGroupById(context.site.id, groupId);
  const ownFlags = group
    ? await readEffectiveGroupMembershipFlags(
      context.site.id,
      groupId,
      context.session.userId,
      // The actor's own claims, which the guard above has just read.
      context.siteRole.groupClaims,
    )
    : 0;
  const administration = group
    ? await readPhiSiteGroupAdministration(context.site.id, group)
    : { administeredHere: false, delegatedTo: null, refusal: null };
  /*
   * Asked only where it can matter -- an Add-on's group the Site administers, for somebody the Site's role
   * does not already admit -- because it reads the actor's standing on the Add-on's ladder.
   */
  const delegated = !siteWide && administration.delegatedTo !== null
    && await meetsPhiSiteGroupDelegation(context.site.id, context.session.userId, administration);
  // A delegated administrator reads the group as its administration does, as Maintainer and Admin do.
  const membershipFlags = siteWide || delegated ? PhiGroupMembershipFlags.Manager : ownFlags;

  if (!siteWide && (membershipFlags & requiredLevel) !== requiredLevel) {
    return {
      context: null,
      error: NextResponse.json(
        {
          error: requiredLevel === PhiGroupMembershipFlags.Member
            ? "Group membership, maintainer, or admin authority required."
            : "Group manager, maintainer, or admin authority required.",
        },
        { status: 403 },
      ),
    };
  }

  return {
    context: {
      ...context,
      authority: {
        siteWide, admin, membershipFlags, ownFlags, kind: group?.kind ?? null,
        providerId: group?.providerId ?? null,
        administeredHere: administration.administeredHere,
        membersWrittenElsewhere: administration.refusal,
        delegated,
      },
    },
    error: null,
  };
}

/**
 * Whether this actor may write this membership level, by the cumulative-level rule alone.
 *
 * A Manager who could set or clear the Manager bit would be granting or revoking their own authority, so
 * both the level being written and the level already on the row are checked: demoting or removing a
 * Manager is a demotion just as much as never appointing one. The kind's rules come on top of it
 * (`decideSiteGroupMembershipWrite`).
 */
export function canWriteSiteGroupMembership(
  authority: Pick<SiteGroupApiAuthority, "siteWide" | "membershipFlags">,
  levels: { next?: number; current: number },
) {
  if (authority.siteWide) return true;
  return !isManager(levels.current) && !isManager(levels.next ?? 0);
}

export type SiteGroupDecision =
  | { allowed: true }
  | { allowed: false; error: string; message: string };

const refuse = (error: string, message: string): SiteGroupDecision => ({ allowed: false, error, message });

/**
 * Whether this actor may write (`next`) or remove (`next` absent) one person's membership in one group.
 *
 * A Team: nobody adds or changes themselves, though everybody may leave (a Team Manager too). The Admin
 * writes anything else. The Team's Manager writes levels up to Editor, never a Manager's row, and admits only
 * Staff accounts (`targetIsStaff`, asked where a person is not yet in the Team) -- a customer's account
 * enters a Team through the Admin or an approved invitation. A Maintainer administers no Team's members.
 *
 * A Company or a Project: Maintainer and Admin write any level and add anybody. The group's Manager writes
 * anything below Manager to somebody already directly in the group (`direct`), and removes; nobody else is
 * added but by invitation (`invite_only`) -- somebody who only reaches the group through a member group counts
 * as new. Where an Add-on's group is delegated to the people who meet its `groupWriter.requires`, they write
 * any level too -- an Add-on makes no Team, so the Team rules above never meet a delegated group -- and add
 * by invitation as a Manager does.
 */
export function decideSiteGroupMembershipWrite(
  authority: SiteGroupApiAuthority,
  input: {
    actorUserId: number; targetUserId: number; current: number; next?: number; targetIsStaff?: boolean; direct?: boolean;
  },
): SiteGroupDecision {
  const removal = input.next === undefined;
  if (authority.kind === PhiSiteGroupKind.Team) {
    if (input.actorUserId === input.targetUserId) {
      return removal && input.current !== 0
        ? { allowed: true }
        : refuse("self", "Nobody adds themselves to a Team or changes their own level in it.");
    }
    if (authority.admin) return { allowed: true };
    if (!isManager(authority.ownFlags)) {
      return refuse("team_members_admin_only", "A Team's members are administered by the Admin and the Team's Manager.");
    }
    if (isManager(input.current) || isManager(input.next ?? 0)) {
      return refuse("manager_level_forbidden", "Only the Admin appoints or removes a Team's Manager.");
    }
    if (!removal && input.current === 0 && input.targetIsStaff !== true) {
      return refuse("not_staff", "A Team's Manager admits Staff accounts only; invite the person instead.");
    }
    return { allowed: true };
  }
  if (!canWriteSiteGroupMembership({ ...authority, siteWide: authority.siteWide || authority.delegated }, input)) {
    return refuse("manager_level_forbidden", "Only a maintainer or admin may grant or revoke the Manager level.");
  }
  // The same answer for any id that is not directly in the group, so ids tell nothing.
  if (!removal && !authority.siteWide && input.direct !== true) {
    return refuse("invite_only", "Only a maintainer or admin adds people directly; invite the person instead.");
  }
  return { allowed: true };
}

export type SiteGroupAbilities = {
  /**
   * Add, change and remove members (`PUT`/`DELETE`): only where the Site's administration writes them
   * (`administeredHere`), so the interface never offers a control the route then refuses.
   */
  members: boolean;
  /** Invite by e-mail address (`/api/site/groups/invitations`). */
  invite: boolean;
  /** Add somebody who is not directly in the group yet (`PUT`), without an invitation. */
  add: boolean;
  rename: boolean;
  retire: boolean;
  reactivate: boolean;
  /** The display and conversation flags. */
  flags: boolean;
  /**
   * Nest other groups into this one (`/api/site/groups/nesting`): Maintainer and Admin, into one of Core's
   * own groups in service that is no Team -- a Team's rights reach its direct members only. The member group
   * may be any group in service, an Add-on's included (owner, 2026-12-13).
   */
  nest: boolean;
};

/**
 * What this actor may do with one group, by its kind; what `GET /api/site/groups?groupId=` reports as `can`
 * and what the routes enforce. `local` is whether Core owns the group (only those are renamed and retired
 * here), `carriesGrants` whether a Team carries Core roles or ladder grants: putting such a Team back in
 * service is the Admin's alone, because it gives those rights back.
 */
export function siteGroupAbilities(
  authority: SiteGroupApiAuthority,
  group: { local: boolean; retired: boolean; carriesGrants: boolean },
): SiteGroupAbilities {
  const manager = isManager(authority.ownFlags);
  if (authority.kind === PhiSiteGroupKind.Team) {
    const runs = authority.admin || manager;
    return {
      members: runs && authority.administeredHere,
      invite: runs && !group.retired,
      add: runs && authority.administeredHere && !group.retired,
      rename: authority.siteWide && group.local,
      retire: authority.siteWide && group.local && !group.retired,
      reactivate: group.local && group.retired && (authority.admin || (authority.siteWide && !group.carriesGrants)),
      flags: runs,
      nest: false,
    };
  }
  const runs = authority.siteWide || manager;
  return {
    // Delegation reaches the members and nothing else: the name, flags and retirement are not the Add-on's.
    members: (runs || authority.delegated) && authority.administeredHere,
    invite: (runs || authority.delegated) && authority.administeredHere && !group.retired,
    add: authority.siteWide && authority.administeredHere && !group.retired,
    rename: runs && group.local,
    retire: runs && group.local && !group.retired,
    reactivate: authority.siteWide && group.local && group.retired,
    flags: runs,
    nest: authority.siteWide && group.local && !group.retired,
  };
}

/**
 * Whom a search for people to put into a group answers (`GET /api/site/groups/candidates`):
 *
 * - `all`: every member of the Site -- Maintainer and Admin for a Company or Project, the Admin for a Team.
 * - `staff`: Staff accounts only -- a Team's Manager, who admits nobody else.
 * - null: nobody -- a Maintainer has no members to add to a Team, and a Company's or Project's Manager or
 *   delegate adds nobody directly, so has nobody to look for (they invite).
 */
export function siteGroupCandidateScope(authority: SiteGroupApiAuthority): "all" | "staff" | null {
  if (authority.kind === PhiSiteGroupKind.Team) {
    if (authority.admin) return "all";
    return isManager(authority.ownFlags) ? "staff" : null;
  }
  return authority.siteWide ? "all" : null;
}

/**
 * Who creates a group of which kind: a Team or a Company is Site administration (Maintainer and Admin; an
 * Add-on makes Companies through `groups:v1`), a Project is also made by whoever manages a Team or a Project
 * -- `managesTeamOrProject`, which the caller reads -- and that creator becomes the new Project's Manager.
 */
export function decideSiteGroupCreation(
  actor: { siteWide: boolean; managesTeamOrProject: boolean },
  kind: number,
): { allowed: boolean; creatorBecomesManager: boolean } {
  if (actor.siteWide) return { allowed: true, creatorBecomesManager: false };
  if (kind === PhiSiteGroupKind.Project && actor.managesTeamOrProject) {
    return { allowed: true, creatorBecomesManager: true };
  }
  return { allowed: false, creatorBecomesManager: false };
}

export function siteGroupRefusal(decision: Extract<SiteGroupDecision, { allowed: false }>) {
  return NextResponse.json({ error: decision.error, message: decision.message }, { status: 403 });
}

/**
 * The membership write a guarded request asks for, decided: null where it may go ahead, else the refusal to
 * answer with. A group whose members the Site does not write (`administeredHere`) answers 409
 * `membership_refused`, naming where they are written. Otherwise reads the target's current level, for a
 * Team Manager admitting somebody new whether that person is Staff, and for a Company's or Project's Manager or
 * delegate whether that person is directly in the group already. Shared by `/api/site/groups` and
 * `/api/v1/groups/{id}/members/{userId}`.
 */
export async function authorizeSiteGroupMembershipWrite(
  context: SiteGroupApiContext,
  input: { groupId: number; targetUserId: number; next?: number },
): Promise<{ refusal: NextResponse | null; current: number }> {
  const siteId = context.site.id;
  if (!context.authority.administeredHere) {
    return {
      refusal: NextResponse.json({
        error: "membership_refused",
        message: context.authority.membersWrittenElsewhere ?? "This group's members are not written here.",
      }, { status: 409 }),
      current: 0,
    };
  }
  const current = await readEffectiveGroupMembershipFlags(siteId, input.groupId, input.targetUserId);
  const asksStaff = context.authority.kind === PhiSiteGroupKind.Team && input.next !== undefined && current === 0
    && !context.authority.admin && input.targetUserId !== context.session.userId;
  const asksDirect = context.authority.kind !== PhiSiteGroupKind.Team && input.next !== undefined
    && !context.authority.siteWide;
  const decision = decideSiteGroupMembershipWrite(context.authority, {
    actorUserId: context.session.userId,
    targetUserId: input.targetUserId,
    current,
    next: input.next,
    targetIsStaff: asksStaff ? await isPhiSiteStaff(getPool(), siteId, input.targetUserId) : undefined,
    direct: asksDirect ? (await listDirectSiteGroupIdsForUser(siteId, input.targetUserId)).has(input.groupId) : undefined,
  });
  return { refusal: decision.allowed ? null : siteGroupRefusal(decision), current };
}

/**
 * The guard a membership removal needs: the group's Manager authority, or -- for somebody leaving a group of
 * any kind -- only standing in it. A Company's or Project's Manager still cannot remove their own Manager row
 * (`decideSiteGroupMembershipWrite`), so such a group does not lose its Manager by leaving.
 */
export async function requireSiteGroupRemovalApiContext(request: NextRequest, groupId: number, targetUserId: number) {
  const member = await requireSiteGroupMemberApiContext(request, groupId);
  if (member.error || !member.context) return member;
  const leaving = member.context.session.userId === targetUserId
    && member.context.authority.ownFlags !== 0;
  if (leaving || member.context.authority.siteWide || member.context.authority.delegated
    || isManager(member.context.authority.ownFlags)) return member;
  return {
    context: null,
    error: NextResponse.json({ error: "Group manager, maintainer, or admin authority required." }, { status: 403 }),
  };
}

/**
 * Creates a group from a session request: `{ key, name, kind }`, kind fixed from now on. Who creates which
 * kind is `decideSiteGroupCreation`'s; a Project made by a Team's or Project's Manager names its creator its
 * Manager in the same transaction, since nobody else would run it. Shared by `POST /api/site/groups` and
 * `POST /api/v1/groups`; answers 201 `{ group }`.
 */
export async function createSiteGroupForRequest(request: NextRequest): Promise<NextResponse> {
  const guarded = await requireSiteAuthenticatedApiContext(request);
  if (guarded.error) return guarded.error;
  const { site, session, siteRole } = guarded.context;
  const body = await request.json().catch(() => null) as { key?: unknown; name?: unknown; kind?: unknown } | null;
  const kind = readPhiSiteGroupKind(body?.kind);
  if (typeof body?.key !== "string" || typeof body?.name !== "string" || kind === null) {
    return NextResponse.json({ error: "invalid_group" }, { status: 400 });
  }
  const { siteWide } = readSiteGroupSiteRoles(siteRole);
  const decision = decideSiteGroupCreation({
    siteWide,
    managesTeamOrProject: !siteWide && kind === PhiSiteGroupKind.Project
      && await managesSiteGroupOfKinds(site.id, session.userId, [PhiSiteGroupKind.Team, PhiSiteGroupKind.Project]),
  }, kind);
  if (!decision.allowed) {
    return NextResponse.json({
      error: "group_create_forbidden",
      message: kind === PhiSiteGroupKind.Project
        ? "A Project is created by a maintainer, an admin, or the Manager of a Team or Project."
        : "Teams and Companies are created by a maintainer or admin.",
    }, { status: 403 });
  }
  try {
    const group = await withTransaction(async (client) => {
      const created = await createLocalSiteGroup({ siteId: site.id, key: body.key as string, name: body.name as string, kind }, client);
      if (decision.creatorBecomesManager) {
        await setLocalSiteGroupMembership({
          siteId: site.id, groupId: created.id, userId: session.userId, membershipFlags: PhiGroupMembershipFlags.Manager,
        }, client);
      }
      return created;
    });
    logRuntimeEvent("info", "site.groups.created", {
      siteKey: site.key,
      userId: session.userId,
      method: request.method,
      path: request.nextUrl.pathname,
      meta: { groupId: group.id, key: group.key, kind, creatorIsManager: decision.creatorBecomesManager },
    });
    return NextResponse.json({ group }, { status: 201 });
  } catch (error) {
    return NextResponse.json({
      error: "group_create_failed",
      message: error instanceof Error ? error.message : "Group creation failed.",
    }, { status: 400 });
  }
}
