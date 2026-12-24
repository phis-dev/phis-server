import { NextRequest, NextResponse } from "next/server";
import { PhiSiteGroupKind } from "@phis/contracts/site-groups";

import {
  countSiteGroupMembers,
  countSiteGroups,
  getSiteGroupById,
  listDirectSiteGroupIdsForUser,
  listSiteGroupMembers,
  listSiteGroups,
  projectSiteGroupMemberForMember,
  removeLocalSiteGroupMembership,
  renameLocalSiteGroup,
  setLocalSiteGroupMembership,
  setSiteGroupFlags,
  setSiteGroupRetirement,
  SiteGroupMembershipRefusedError,
} from "@/db/site-groups";
import { phiTeamCarriesGrants } from "@/db/ladder-grants.mts";
import { readPhiSiteGroupsAdministeredHere } from "@/lib/addons/group-administration";
import { listGroupMediaSpaces } from "@/db/media-spaces";
import { readMediaStorageProfileKeys } from "@/db/media-storage-settings";
import {
  PhiGroupMembershipFlags,
  PhiSiteGroupFlags,
  phiSiteGroupFixedFlags,
  readPhiGroupMembershipFlags,
} from "@/lib/constants/site-groups";
import {
  authorizeSiteGroupMembershipWrite,
  createSiteGroupForRequest,
  readSiteGroupSiteRoles,
  requireSiteGroupManagerApiContext,
  requireSiteGroupMemberApiContext,
  requireSiteGroupRemovalApiContext,
  siteGroupAbilities,
  type SiteGroupApiContext,
} from "@/lib/guards/site-group-api";
import { requireSiteAuthenticatedApiContext } from "@/lib/guards/site-admin-api";
import { PHI_CORE_GROUP_PROVIDER_ID } from "@/lib/constants/site-groups";
import { getPool } from "@/lib/db";
import {
  parsePhiPagination,
  parseStrictPositiveInt,
  readTextOrNumber as readValue,
} from "@/lib/helpers/request";
import { logRuntimeEvent } from "@/lib/log";
import { guardPhiTransportKey } from "@/lib/api-v1-guard";

export const dynamic = "force-dynamic";

/*
 * Site groups, as a browser session reaches them.
 *
 * One resource, one address: "the groups I am in" and "all of them" are the same question asked with
 * a different scope, not two things -- and splitting them once meant the same membership write lived
 * in two files. What each actor may see and do is settled here, per request, which is where it was
 * always settled anyway. `groups:v1` under /api/v1 stays separate: that is the provider-neutral
 * capability a Module speaks to, not a session surface.
 */
/** A Form control hands back a string even for a numeric choice. */
/*
 * A list is paged when it asks to be: a table names its page, a Form that offers groups to choose from
 * needs every one of them and names none.
 */
function readPage(searchParams: URLSearchParams) {
  return searchParams.has("page") || searchParams.has("pageSize") ? parsePhiPagination(searchParams) : undefined;
}

/** What the actor may do with this group (`siteGroupAbilities`), read with the facts it depends on. */
async function readAbilities(context: SiteGroupApiContext, group: { id: number; providerId: string; retiredAt: string | null }) {
  const retired = group.retiredAt != null;
  const carriesGrants = retired && context.authority.kind === PhiSiteGroupKind.Team
    ? await phiTeamCarriesGrants(getPool(), context.site.id, group.id)
    : false;
  return siteGroupAbilities(context.authority, {
    local: group.providerId === PHI_CORE_GROUP_PROVIDER_ID,
    retired,
    carriesGrants,
  });
}

/**
 * One group with its members, `?groupId=`: `{ group: { id, key, name, kind, flags, manages, retired, can }, members,
 * total }`, `can` as `siteGroupAbilities` (`members`, `invite`, `add`, `rename`, `retire`, `reactivate`, `flags`, `nest`);
 * one member row per membership row with `via` (the member group a nested row came through, else null) and
 * `editable` (written here, and the group's members are the Site's to write). Administration reads every row; a
 * colleague the direct rows, and only of a group they are in directly. Without `groupId`, the groups:
 * `?scope=mine` those the actor is in directly, `?scope=site` (Maintainer, Admin) all of them: `{ rows, total }`,
 * `memberCount` counting people, `manages` whether the actor administers the members and `adds` whether
 * they may add somebody new directly.
 */
export async function GET(request: NextRequest) {
  const groupId = parseStrictPositiveInt(request.nextUrl.searchParams.get("groupId"));
  if (groupId != null) {
    const guarded = await requireSiteGroupMemberApiContext(request, groupId);
    if (guarded.error) return guarded.error;
    const siteId = guarded.context.site.id;
    const group = await getSiteGroupById(siteId, groupId);
    if (!group) return NextResponse.json({ error: "group_not_found" }, { status: 404 });
    const page = readPage(request.nextUrl.searchParams);
    const can = await readAbilities(guarded.context, group);
    // Maintainer and Admin read every group as its administration does, a Team's too.
    const seesAll = guarded.context.authority.siteWide || can.members;
    /*
     * A colleague reads the direct members only, and only as one: an edge grants reach, never
     * acquaintance, so somebody in this group through a member group sees nobody here, and nobody sees
     * them (owner, 2026-12-13). Administration reads every row, a derived one with `via`.
     */
    const colleague = !seesAll;
    const listed = !colleague
      || (await listDirectSiteGroupIdsForUser(siteId, guarded.context.session.userId)).has(groupId);
    const [members, total] = listed
      ? await Promise.all([
        listSiteGroupMembers(siteId, groupId, { page, direct: colleague }),
        page ? countSiteGroupMembers(siteId, groupId, { direct: colleague }) : null,
      ])
      : [[], 0];
    /*
     * Which rows the Site's administration may change: one written here (`local`), carrying the group's own
     * provider, in a group whose members the Site writes (`administeredHere`) -- Core's own groups, an
     * Add-on's declared ones, and its runtime ones where the manifest says `groupWriter.members: "site"`.
     * The interface reads this rather than comparing a provider id of its own (owner, 2026-12-13).
     */
    const editable = (member: { sourceProviderId: string; sourceConnectionKey: string }) =>
      guarded.context.authority.administeredHere
      && member.sourceConnectionKey === "local"
      && member.sourceProviderId === group.providerId;
    return NextResponse.json({
      /*
       * `can` says what this actor may do here, by the group's kind, so the interface does not have to
       * work it out from levels it would have to fetch separately -- and cannot get it wrong in the
       * direction of offering a control the route would then refuse. `manages` is `can.members`.
       */
      group: {
        id: group.id, key: group.key, name: group.name, kind: group.kind, flags: group.flags, manages: can.members,
        retired: group.retiredAt != null, can,
      },
      // A Manager administers their group here, so they see the row as administration does.
      members: (seesAll
        ? members
        : members.map((member) => projectSiteGroupMemberForMember(member, group.flags)))
        .map((member) => ({ ...member, editable: editable(member) })),
      total: total ?? members.length,
    });
  }

  const guarded = await requireSiteAuthenticatedApiContext(request);
  if (guarded.error) return guarded.error;
  const siteId = guarded.context.site.id;
  /*
   * Maintainer and Admin administer every group, so the rows say so too -- otherwise a page would offer
   * them nothing while the routes accept everything, and the two would disagree about the same actor.
   */
  const { siteWide, admin } = readSiteGroupSiteRoles(guarded.context.siteRole);

  /*
   * Which groups, not whose authority: "the ones I am in" and "all of them" are different questions
   * about the same resource, so they are one route with a scope rather than two paths. The Site-wide
   * scope is what needs Maintainer or Admin; asking for one's own needs nothing but being signed in.
   */
  const scope = request.nextUrl.searchParams.get("scope") === "site" ? "site" : "mine";
  if (scope === "site" && !siteWide) {
    return NextResponse.json({ error: "site_scope_forbidden" }, { status: 403 });
  }

  /*
   * The actor's claims answer both "which level do I hold" for every row and, in the member scope,
   * "which groups": the same projection every authorization decision reads, asked once.
   */
  // The guard read these for the authorization above; the same projection, not a second read of it.
  const claims = guarded.context.siteRole.groupClaims ?? [];
  const memberships = new Map(claims.map((claim) => [`${claim.providerId}\u0000${claim.key}`, claim.flags]));
  /*
   * Retired groups are asked for, never included by default. Every caller that offers a group to choose
   * from reads this route, and a retired group must disappear from selection -- so the default answer
   * is the groups in service, and administration says when it wants the others. The member scope cannot
   * contain one either way, because a retired group grants no membership.
   */
  const includeRetired = scope === "site" && request.nextUrl.searchParams.get("includeRetired") === "1";
  /*
   * "Mine" is the groups the actor is in directly. A claim an edge gives is reach -- it still counts in
   * every decision, and `membershipFlags` below still says it for a group listed in the Site scope -- but a
   * group one only reaches through a member group is not one of one's groups (owner, 2026-12-13).
   */
  const direct = scope === "mine"
    ? await listDirectSiteGroupIdsForUser(siteId, guarded.context.session.userId)
    : null;
  const filter = scope === "site"
    ? { includeRetired }
    : { identities: claims, groupIds: [...direct!] };
  const page = readPage(request.nextUrl.searchParams);
  const [source, total] = await Promise.all([
    listSiteGroups(siteId, { ...filter, page }),
    page ? countSiteGroups(siteId, filter) : null,
  ]);
  /*
   * The Space is reported alongside each group because that is what the level means in practice: an
   * Author may write into it, a Member sees it. A group whose Space nothing has written to yet has
   * none -- reading must not be what creates it.
   */
  const spaces = await listGroupMediaSpaces(siteId, source.map((group) => group.id));
  // Whose members the Site writes, so `manages` never offers what the membership routes refuse.
  const administeredHere = await readPhiSiteGroupsAdministeredHere(siteId, source);
  /*
   * Where each Space writes new files, by the Profile's key -- for administration only: which buckets the
   * operator set up is not something a member of a group needs to know. A group without a Space has
   * none yet; the Site's default for new Group Spaces decides when one is made.
   */
  const profileKeys = scope === "site"
    ? await readMediaStorageProfileKeys(siteId, [...spaces.values()].map((space) => space.defaultStorageProfileId))
    : null;

  const rows = source.map((group) => {
    const space = spaces.get(group.id);
    const membershipFlags = memberships.get(`${group.providerId}\u0000${group.key}`) ?? 0;
    return {
      id: group.id,
      key: group.key,
      name: group.name,
      kind: group.kind,
      providerId: group.providerId,
      local: group.capabilities.includes("update"),
      // Null rather than zero where the actor is not in the group at all: "no level" and "the lowest
      // level" are different answers, and a Site-wide listing is full of the first.
      membershipFlags: membershipFlags === 0 ? null : membershipFlags,
      canContribute:
        (membershipFlags & PhiGroupMembershipFlags.Author) === PhiGroupMembershipFlags.Author,
      // Whether the actor administers the members, by kind: a Team's are the Admin's and its Manager's; and
      // only where the Site writes them at all (`administeredHere`).
      manages: administeredHere.has(group.id) && ((group.kind === PhiSiteGroupKind.Team ? admin : siteWide) ||
        (membershipFlags & PhiGroupMembershipFlags.Manager) === PhiGroupMembershipFlags.Manager),
      // Whether the actor may add somebody new directly (`can.add`); a Company's or Project's Manager invites.
      adds: administeredHere.has(group.id) && group.retiredAt == null && (group.kind === PhiSiteGroupKind.Team
        ? admin || (membershipFlags & PhiGroupMembershipFlags.Manager) === PhiGroupMembershipFlags.Manager
        : siteWide),
      memberCount: group.memberCount,
      showMemberCompany: (group.flags & PhiSiteGroupFlags.ShowMemberCompany) !== 0,
      // What this group may do with conversations. Availability of the kind is the Site's, declared by
      // the Modules it runs; these two say which groups actually use it.
      threads: (group.flags & PhiSiteGroupFlags.Threads) !== 0,
      crossGroupThreads: (group.flags & PhiSiteGroupFlags.CrossGroupThreads) !== 0,
      retired: group.retiredAt != null,
      retiredAt: group.retiredAt,
      spaceId: space?.id ?? null,
      spaceUsedBytes: space?.usedBytes ?? null,
      spaceQuotaBytes: space?.quotaBytes ?? null,
      ...(profileKeys
        ? { spaceStorageProfile: space ? profileKeys.get(space.defaultStorageProfileId) ?? null : null }
        : {}),
    };
  });
  return NextResponse.json({ rows, total: total ?? rows.length });
}

/**
 * Creates a group, `{ key, name, kind }`. A Team or a Company is Site administration (Maintainer and
 * Admin); a Project is also created by the Manager of a Team or Project, who becomes its Manager
 * (`decideSiteGroupCreation`).
 */
export async function POST(request: NextRequest) {
  return createSiteGroupForRequest(request);
}

/**
 * Writes one property of a group: how it displays its members, or whether it is still in service.
 *
 * `showMemberCompany` is fixed on for a Team and a Company: turning it off there answers 409 `group_flag_fixed`.
 * A new group of any kind starts with it on; only a Project may switch it off.
 *
 * Retiring is a Manager operation, because a Manager runs the team and may end it. Putting one back is
 * not: a retired group grants nothing, so the Manager level in it is gone the moment it is retired and
 * cannot be the authority that returns it. Requiring Maintainer or Admin there keeps the way back open
 * instead of making it depend on a right the operation itself removed.
 */
/**
 * The group flags a manager may set, by the name the body uses for each.
 *
 * A map rather than a branch per flag: every one of them is the same write, and the next flag should be
 * a line here instead of another copy of the read-modify-write below.
 */
const PATCHABLE_GROUP_FLAGS = {
  showMemberCompany: PhiSiteGroupFlags.ShowMemberCompany,
  threads: PhiSiteGroupFlags.Threads,
  crossGroupThreads: PhiSiteGroupFlags.CrossGroupThreads,
} as const;

/**
 * Applies one flag, and the one dependency between them.
 *
 * A group that may address other groups but may not hold a conversation is a state with no meaning, so
 * `crossGroupThreads` brings `Threads` with it and clearing `threads` takes `CrossGroupThreads` away.
 * Stated here rather than left to whoever builds the administration surface: a second surface would
 * have to know it too, and the one that forgot would write the meaningless state.
 */
function applyGroupFlag(flags: number, name: keyof typeof PATCHABLE_GROUP_FLAGS, enabled: boolean) {
  const bit = PATCHABLE_GROUP_FLAGS[name];
  let next = enabled ? flags | bit : flags & ~bit;
  if (name === "crossGroupThreads" && enabled) {
    next |= PhiSiteGroupFlags.Threads;
  }
  if (name === "threads" && !enabled) {
    next &= ~PhiSiteGroupFlags.CrossGroupThreads;
  }
  return next;
}

/** The longest name a group takes (`site_groups.name`). */
const GROUP_NAME_MAX = 255;

export async function PATCH(request: NextRequest) {
  const unkeyed = await guardPhiTransportKey(request);
  if (unkeyed) return unkeyed;
  const groupId = parseStrictPositiveInt(request.nextUrl.searchParams.get("groupId"));
  const body = await request.json().catch(() => null) as Record<string, unknown> | null;
  const flagNames = (Object.keys(PATCHABLE_GROUP_FLAGS) as (keyof typeof PATCHABLE_GROUP_FLAGS)[])
    .filter((name) => typeof body?.[name] === "boolean");
  const setsRetired = typeof body?.retired === "boolean";
  const setsName = body != null && "name" in body;
  const name = typeof body?.name === "string" ? body.name.trim() : "";
  // Exactly one change per call. Two would need an order between them, and the log line below says what
  // was done -- which it could not if it were two things.
  if (!groupId || flagNames.length + (setsRetired ? 1 : 0) + (setsName ? 1 : 0) !== 1
    || (setsName && (!name || name.length > GROUP_NAME_MAX))) {
    return NextResponse.json({ error: "invalid_group_patch" }, { status: 400 });
  }
  const guarded = await requireSiteGroupManagerApiContext(request, groupId);
  if (guarded.error) return guarded.error;
  const context = guarded.context;
  const siteId = context.site.id;
  const group = await getSiteGroupById(siteId, groupId);
  if (!group) return NextResponse.json({ error: "group_not_found" }, { status: 404 });
  const can = await readAbilities(context, group);
  const local = group.providerId === PHI_CORE_GROUP_PROVIDER_ID;
  const notPermitted = (message: string) => NextResponse.json({ error: "not_permitted", message }, { status: 403 });

  if (setsName) {
    if (!local) {
      return NextResponse.json({
        error: "group_not_local",
        message: "This group is owned by a provider or an Add-on and is renamed there.",
      }, { status: 409 });
    }
    if (!can.rename) return notPermitted("A Team is renamed by a maintainer or admin.");
    const renamed = await renameLocalSiteGroup(siteId, groupId, name);
    logRuntimeEvent("info", "site.groups.renamed", {
      siteKey: context.site.key,
      userId: context.session.userId ?? null,
      method: request.method,
      path: request.nextUrl.pathname,
      meta: { groupId, key: group.key },
    });
    return NextResponse.json({ group: renamed });
  }

  if (setsRetired) {
    const retired = body!.retired as boolean;
    if (retired && !can.retire && local && group.retiredAt == null) {
      return notPermitted("A Team is retired by a maintainer or admin.");
    }
    if (!retired && !can.reactivate && local && group.retiredAt != null) {
      // A Team that carries rights gets them back with it, which is the Admin's to decide.
      return context.authority.siteWide
        ? NextResponse.json({
          error: "reactivate_admin_only",
          message: "This Team carries Core roles or grants; only the admin may put it back in service.",
        }, { status: 403 })
        : NextResponse.json({
          error: "reactivate_forbidden",
          message: "Only a maintainer or admin may put a retired group back in service.",
        }, { status: 403 });
    }
    const updated = await setSiteGroupRetirement({ siteId, groupId, retired });
    if (!updated) {
      // Either the state already matched, or the group belongs to a provider and has no state to write.
      return NextResponse.json({
        error: "group_retirement_unchanged",
        message: "The group is already in that state, or it is owned by a directory provider.",
      }, { status: 409 });
    }
    logRuntimeEvent("info", retired ? "site.groups.retired" : "site.groups.reactivated", {
      siteKey: context.site.key,
      userId: context.session.userId ?? null,
      method: request.method,
      path: request.nextUrl.pathname,
      meta: { groupId: updated.id, key: updated.key },
    });
    return NextResponse.json({ group: updated });
  }

  if (!can.flags) return notPermitted("A Team's settings are the admin's and the Team Manager's.");
  const flagName = flagNames[0]!;
  // A Team and a Company always show their members' companies to each other; only a Project may switch it off.
  if (flagName === "showMemberCompany" && body![flagName] === false
    && (phiSiteGroupFixedFlags(group.kind) & PhiSiteGroupFlags.ShowMemberCompany) !== 0) {
    return NextResponse.json({
      error: "group_flag_fixed",
      message: "A Team or Company always shows its members' companies; only a Project may switch it off.",
    }, { status: 409 });
  }
  return NextResponse.json({
    group: await setSiteGroupFlags(
      siteId,
      groupId,
      applyGroupFlag(group.flags, flagName, body![flagName] as boolean),
    ),
  });
}

/**
 * Sets one person's level in a group. Who may write which level is the group's kind's question
 * (`decideSiteGroupMembershipWrite`): a Team's members are the Admin's and its Manager's, who admits Staff
 * accounts only, and nobody adds or changes themselves in a Team. In a Company or Project only Maintainer and
 * Admin add somebody who is not directly in it yet; its Manager or a delegate gets `403 invite_only` and
 * invites. An Add-on's declared group, and its runtime
 * group where the manifest says `groupWriter.members: "site"`, take members here too -- also from whoever
 * meets its `groupWriter.requires` --; any other group of an Add-on answers `409 membership_refused`.
 */
export async function PUT(request: NextRequest) {
  const unkeyed = await guardPhiTransportKey(request);
  if (unkeyed) return unkeyed;
  const body = await request.json().catch(() => null) as {
    groupId?: unknown; userId?: unknown; membershipFlags?: unknown;
  } | null;
  // Named in the query by a Table editing one cell, in the body by a Form relaying to a fixed path.
  const groupId = parseStrictPositiveInt(request.nextUrl.searchParams.get("groupId")) ?? parseStrictPositiveInt(readValue(body?.groupId));
  const userId = parseStrictPositiveInt(request.nextUrl.searchParams.get("userId")) ?? parseStrictPositiveInt(readValue(body?.userId));
  // One of the four levels, or the request is refused here: an out-of-range value used to reach the
  // normalizer and come back as a 500.
  const next = readPhiGroupMembershipFlags(Number(readValue(body?.membershipFlags)));
  if (!groupId || !userId || next === null) {
    return NextResponse.json({ error: "invalid_membership" }, { status: 400 });
  }
  const guarded = await requireSiteGroupManagerApiContext(request, groupId);
  if (guarded.error) return guarded.error;
  const siteId = guarded.context.site.id;
  // A retired group takes nobody new. Refused here rather than left to the write to fail, so the answer
  // says what happened instead of reporting a broken request.
  const group = await getSiteGroupById(siteId, groupId);
  if (group?.retiredAt != null) {
    return NextResponse.json({
      error: "group_retired",
      message: "This group has been retired. Put it back in service before changing its members.",
    }, { status: 409 });
  }
  const { refusal } = await authorizeSiteGroupMembershipWrite(guarded.context, { groupId, targetUserId: userId, next });
  if (refusal) return refusal;
  try {
    return NextResponse.json({
      // The group's own provider: a delegated write is the row the Add-on's writer would have written.
      membership: await setLocalSiteGroupMembership({
        siteId, groupId, userId, membershipFlags: next, providerId: guarded.context.authority.providerId!,
      }),
    });
  } catch (error) {
    if (error instanceof SiteGroupMembershipRefusedError) {
      return NextResponse.json({ error: "membership_refused", message: error.message }, { status: 409 });
    }
    throw error;
  }
}

/**
 * Removes one person from a group; a member of a group of any kind may also leave it themselves (a Team's
 * Manager too, a Company's or Project's Manager not: `403 manager_level_forbidden`).
 */
export async function DELETE(request: NextRequest) {
  const unkeyed = await guardPhiTransportKey(request);
  if (unkeyed) return unkeyed;
  const groupId = parseStrictPositiveInt(request.nextUrl.searchParams.get("groupId"));
  const userId = parseStrictPositiveInt(request.nextUrl.searchParams.get("userId"));
  if (!groupId || !userId) {
    return NextResponse.json({ error: "invalid_membership" }, { status: 400 });
  }
  const guarded = await requireSiteGroupRemovalApiContext(request, groupId, userId);
  if (guarded.error) return guarded.error;
  const siteId = guarded.context.site.id;
  const { refusal } = await authorizeSiteGroupMembershipWrite(guarded.context, { groupId, targetUserId: userId });
  if (refusal) return refusal;
  return NextResponse.json({
    membership: await removeLocalSiteGroupMembership({
      siteId, groupId, userId, providerId: guarded.context.authority.providerId!,
    }),
  });
}
