import { NextRequest, NextResponse } from "next/server";
import { readPhiSiteGroupKind } from "@phis/contracts/site-groups";

import {
  countSiteGroupMembers,
  countSiteGroups,
  createLocalSiteGroup,
  getSiteGroupById,
  listSiteGroupMembers,
  listSiteGroups,
  projectSiteGroupMemberForMember,
  readEffectiveGroupMembershipFlags,
  removeLocalSiteGroupMembership,
  setLocalSiteGroupMembership,
  setSiteGroupFlags,
  setSiteGroupRetirement,
  SiteGroupMembershipRefusedError,
} from "@/db/site-groups";
import { listGroupMediaSpaces } from "@/db/media-spaces";
import {
  PhiGroupMembershipFlags,
  PhiSiteGroupFlags,
  readPhiGroupMembershipFlags,
} from "@/lib/constants/site-groups";
import {
  canWriteSiteGroupMembership,
  requireSiteGroupManagerApiContext,
  requireSiteGroupMemberApiContext,
} from "@/lib/guards/site-group-api";
import {
  requireSiteAuthenticatedApiContext,
  requireSiteMaintainerApiContext,
} from "@/lib/guards/site-admin-api";
import { parsePhiPagination, parseStrictPositiveInt } from "@/lib/helpers/request";
import { logRuntimeEvent } from "@/lib/log";
import { canPhiViewerAccess, PHI_ACCESS_SITE_MAINTENANCE } from "@/lib/authorization";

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
function readValue(value: unknown) {
  if (typeof value === "number") return String(value);
  return typeof value === "string" ? value : null;
}

/*
 * A list is paged when it asks to be: a table names its page, a Form that offers groups to choose from
 * needs every one of them and names none.
 */
function readPage(searchParams: URLSearchParams) {
  return searchParams.has("page") || searchParams.has("pageSize") ? parsePhiPagination(searchParams) : undefined;
}

function administers(authority: { siteWide: boolean; membershipFlags: number }) {
  return authority.siteWide ||
    (authority.membershipFlags & PhiGroupMembershipFlags.Manager) === PhiGroupMembershipFlags.Manager;
}

export async function GET(request: NextRequest) {
  const groupId = parseStrictPositiveInt(request.nextUrl.searchParams.get("groupId"));
  if (groupId != null) {
    const guarded = await requireSiteGroupMemberApiContext(request, groupId);
    if (guarded.error) return guarded.error;
    const siteId = guarded.context!.site!.id;
    const group = await getSiteGroupById(siteId, groupId);
    if (!group) return NextResponse.json({ error: "group_not_found" }, { status: 404 });
    const page = readPage(request.nextUrl.searchParams);
    const [members, total] = await Promise.all([
      listSiteGroupMembers(siteId, groupId, { page }),
      page ? countSiteGroupMembers(siteId, groupId) : null,
    ]);
    const manages = administers(guarded.context!.authority);
    return NextResponse.json({
      /*
       * `manages` says what this actor may do here, so the interface does not have to work it out from
       * a level it would have to fetch separately -- and cannot get it wrong in the direction of
       * offering a control the route would then refuse.
       */
      group: {
        id: group.id, key: group.key, name: group.name, flags: group.flags, manages,
        retired: group.retiredAt != null,
      },
      // A Manager administers their group here, so they see the row as administration does.
      members: manages
        ? members
        : members.map((member) => projectSiteGroupMemberForMember(member, group.flags)),
      total: total ?? members.length,
    });
  }

  const guarded = await requireSiteAuthenticatedApiContext(request);
  if (guarded.error) return guarded.error;
  const siteId = guarded.context!.site!.id;
  /*
   * Maintainer and Admin administer every group, so the rows say so too -- otherwise a page would offer
   * them nothing while the routes accept everything, and the two would disagree about the same actor.
   */
  const siteWide = canPhiViewerAccess({
    authenticated: true,
    roleClaims: guarded.context!.siteRole?.roleClaims ?? [],
    groupClaims: guarded.context!.siteRole?.groupClaims ?? [],
  }, PHI_ACCESS_SITE_MAINTENANCE);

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
  const claims = guarded.context!.siteRole?.groupClaims ?? [];
  const memberships = new Map(claims.map((claim) => [`${claim.providerId}\u0000${claim.key}`, claim.flags]));
  /*
   * Retired groups are asked for, never included by default. Every caller that offers a group to choose
   * from reads this route, and a retired group must disappear from selection -- so the default answer
   * is the groups in service, and administration says when it wants the others. The member scope cannot
   * contain one either way, because a retired group grants no membership.
   */
  const includeRetired = scope === "site" && request.nextUrl.searchParams.get("includeRetired") === "1";
  const filter = scope === "site" ? { includeRetired } : { identities: claims };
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
      manages: siteWide ||
        (membershipFlags & PhiGroupMembershipFlags.Manager) === PhiGroupMembershipFlags.Manager,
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
    };
  });
  return NextResponse.json({ rows, total: total ?? rows.length });
}

/**
 * Creating a group is Site administration: a group is an authorization unit Pages, Navigation, and
 * Assets refer to, so group membership must never confer the authority to create more of them.
 */
export async function POST(request: NextRequest) {
  const guarded = await requireSiteMaintainerApiContext(request);
  if (guarded.error) return guarded.error;
  const body = await request.json().catch(() => null) as { key?: unknown; name?: unknown; kind?: unknown } | null;
  // Every group states its kind (Team 1, Company 2, Project 3), fixed from now on; a Maintainer or the Admin
  // creates any of them here.
  const kind = readPhiSiteGroupKind(body?.kind);
  if (typeof body?.key !== "string" || typeof body?.name !== "string" || kind === null) {
    return NextResponse.json({ error: "invalid_group" }, { status: 400 });
  }
  try {
    const group = await createLocalSiteGroup({
      siteId: guarded.context!.site!.id,
      key: body.key,
      name: body.name,
      kind,
    });
    logRuntimeEvent("info", "site.groups.created", {
      siteKey: guarded.context!.site!.key,
      userId: guarded.context!.session?.userId ?? null,
      method: request.method,
      path: request.nextUrl.pathname,
      meta: { groupId: group.id, key: group.key },
    });
    return NextResponse.json({ group }, { status: 201 });
  } catch (error) {
    return NextResponse.json({
      error: "group_create_failed",
      message: error instanceof Error ? error.message : "Group creation failed.",
    }, { status: 400 });
  }
}

/**
 * Writes one property of a group: how it displays its members, or whether it is still in service.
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

export async function PATCH(request: NextRequest) {
  const groupId = parseStrictPositiveInt(request.nextUrl.searchParams.get("groupId"));
  const body = await request.json().catch(() => null) as Record<string, unknown> | null;
  const flagNames = (Object.keys(PATCHABLE_GROUP_FLAGS) as (keyof typeof PATCHABLE_GROUP_FLAGS)[])
    .filter((name) => typeof body?.[name] === "boolean");
  const setsRetired = typeof body?.retired === "boolean";
  // Exactly one change per call. Two would need an order between retirement and a flag, and the log
  // line below says what was done -- which it could not if it were two things.
  if (!groupId || flagNames.length + (setsRetired ? 1 : 0) !== 1) {
    return NextResponse.json({ error: "invalid_group_patch" }, { status: 400 });
  }
  const guarded = await requireSiteGroupManagerApiContext(request, groupId);
  if (guarded.error) return guarded.error;
  const siteId = guarded.context!.site!.id;
  const group = await getSiteGroupById(siteId, groupId);
  if (!group) return NextResponse.json({ error: "group_not_found" }, { status: 404 });

  if (setsRetired) {
    const retired = body!.retired as boolean;
    if (!retired && !guarded.context!.authority.siteWide) {
      return NextResponse.json({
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
      siteKey: guarded.context!.site!.key,
      userId: guarded.context!.session?.userId ?? null,
      method: request.method,
      path: request.nextUrl.pathname,
      meta: { groupId: updated.id, key: updated.key },
    });
    return NextResponse.json({ group: updated });
  }

  const name = flagNames[0]!;
  return NextResponse.json({
    group: await setSiteGroupFlags(
      siteId,
      groupId,
      applyGroupFlag(group.flags, name, body![name] as boolean),
    ),
  });
}

export async function PUT(request: NextRequest) {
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
  const siteId = guarded.context!.site!.id;
  // A retired group takes nobody new. Refused here rather than left to the write to fail, so the answer
  // says what happened instead of reporting a broken request.
  const group = await getSiteGroupById(siteId, groupId);
  if (group?.retiredAt != null) {
    return NextResponse.json({
      error: "group_retired",
      message: "This group has been retired. Put it back in service before changing its members.",
    }, { status: 409 });
  }
  const current = await readEffectiveGroupMembershipFlags(siteId, groupId, userId);
  if (!canWriteSiteGroupMembership(guarded.context!.authority, { next, current })) {
    return NextResponse.json({
      error: "manager_level_forbidden",
      message: "Only a maintainer or admin may grant or revoke the Manager level.",
    }, { status: 403 });
  }
  try {
    return NextResponse.json({
      membership: await setLocalSiteGroupMembership({ siteId, groupId, userId, membershipFlags: next }),
    });
  } catch (error) {
    if (error instanceof SiteGroupMembershipRefusedError) {
      return NextResponse.json({ error: "membership_refused", message: error.message }, { status: 409 });
    }
    throw error;
  }
}

export async function DELETE(request: NextRequest) {
  const groupId = parseStrictPositiveInt(request.nextUrl.searchParams.get("groupId"));
  const userId = parseStrictPositiveInt(request.nextUrl.searchParams.get("userId"));
  if (!groupId || !userId) {
    return NextResponse.json({ error: "invalid_membership" }, { status: 400 });
  }
  const guarded = await requireSiteGroupManagerApiContext(request, groupId);
  if (guarded.error) return guarded.error;
  const siteId = guarded.context!.site!.id;
  const current = await readEffectiveGroupMembershipFlags(siteId, groupId, userId);
  if (!canWriteSiteGroupMembership(guarded.context!.authority, { current })) {
    return NextResponse.json({
      error: "manager_level_forbidden",
      message: "Only a maintainer or admin may grant or revoke the Manager level.",
    }, { status: 403 });
  }
  return NextResponse.json({
    membership: await removeLocalSiteGroupMembership({ siteId, groupId, userId }),
  });
}
