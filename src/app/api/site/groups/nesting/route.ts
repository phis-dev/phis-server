import { NextRequest, NextResponse } from "next/server";

import {
  listPhiGroupEdgeViews,
  PhiGroupNestingError,
  readPhiGroupEdgeFlags,
  removePhiGroupEdge,
  writePhiGroupEdge,
  type PhiGroupEdgeView,
} from "@/db/site-group-nesting.mts";
import { getSiteGroupById } from "@/db/site-groups";
import { PHI_CORE_GROUP_PROVIDER_ID } from "@/lib/constants/site-groups";
import { schedulePhisGroupRuleAnnouncement } from "@/lib/addons/event-trigger";
import { readPhisInstalledProviders } from "@/lib/addons/group-rule-providers";
import { getPool } from "@/lib/db";
import {
  requireSiteGroupManagerApiContext,
  siteGroupAbilities,
  type SiteGroupApiContext,
} from "@/lib/guards/site-group-api";
import {
  parseStrictPositiveInt,
  readTextOrNumber as readValue,
} from "@/lib/helpers/request";
import { logRuntimeEvent } from "@/lib/log";
import { guardPhiTransportKey } from "@/lib/api-v1-guard";

export const dynamic = "force-dynamic";

/*
 * Nested groups, as the Site's group administration reaches them (GROUPS_AND_STORAGE.md, "Nested groups";
 * owner, 2026-12-13).
 *
 * An edge reads "B is a member of A": every member of B (`memberGroupId`) holds the edge's level in A
 * (`groupId`), at most Editor. Maintainer and Admin write edges into Core's own groups that are no Team, from
 * any group in service -- an Add-on's included, since the Site's administration already puts anybody into a
 * Core group and an edge is a list that keeps itself. An edge an Add-on wrote between its own groups is
 * listed here and kept by the Add-on (`editable: false`).
 */

/** A Form control hands back a string even for a numeric choice. */
/** What `siteGroupAbilities` says about nesting into this group, for this actor. */
function readNest(context: SiteGroupApiContext, group: { providerId: string; retiredAt: string | null }) {
  return siteGroupAbilities(context.authority, {
    local: group.providerId === PHI_CORE_GROUP_PROVIDER_ID,
    retired: group.retiredAt != null,
    // Only reactivation asks it, and nesting never reactivates.
    carriesGrants: false,
  }).nest;
}

/**
 * One edge as the administration reads it: the group on its other end, the level, and whether this actor
 * may change it here -- Core's edges, into a group they may nest into.
 */
function projectEdge(view: PhiGroupEdgeView, editable: boolean) {
  return {
    groupId: view.groupId,
    memberGroupId: view.memberGroupId,
    name: view.other.name,
    key: view.other.key,
    providerId: view.other.providerId,
    kind: view.other.kind,
    retired: view.other.retired,
    level: view.membershipFlags,
    editable: editable && view.providerId === PHI_CORE_GROUP_PROVIDER_ID,
  };
}

/**
 * A group's edges, `?groupId=`: `{ memberGroups: Edge[], memberOf: Edge[] }`, with `Edge = { groupId,
 * memberGroupId, name, key, providerId, kind, retired, level: 1|3|7, editable }` -- name, key, provider, kind
 * and retirement of the group on the other end. For the group's administration: Maintainer, Admin, its
 * Manager, and whoever an Add-on's group is delegated to.
 */
export async function GET(request: NextRequest) {
  const unkeyed = await guardPhiTransportKey(request);
  if (unkeyed) return unkeyed;
  const groupId = parseStrictPositiveInt(request.nextUrl.searchParams.get("groupId"));
  if (!groupId) return NextResponse.json({ error: "invalid_group" }, { status: 400 });
  const guarded = await requireSiteGroupManagerApiContext(request, groupId);
  if (guarded.error) return guarded.error;
  const context = guarded.context;
  const siteId = context.site.id;
  const group = await getSiteGroupById(siteId, groupId);
  if (!group) return NextResponse.json({ error: "group_not_found" }, { status: 404 });
  const nest = readNest(context, group);
  const { memberGroups, memberOf } = await listPhiGroupEdgeViews(getPool(), siteId, groupId);
  return NextResponse.json({
    memberGroups: memberGroups.map((view) => projectEdge(view, nest)),
    // The edge into another group is that group's to change, from that group.
    memberOf: memberOf.map((view) => projectEdge(view, false)),
  });
}

/** The answer to a refused edge: 409 under the refusal's code. */
function nestingRefusal(error: PhiGroupNestingError) {
  return NextResponse.json({ error: error.code, message: error.message }, { status: 409 });
}

/**
 * Makes `memberGroupId` a member of `groupId` at `level` (1 Member, 3 Author, 7 Editor), or rewrites the
 * level: `{ edge }`. 400 for any other level, the Manager's included; 403 for anybody but Maintainer and
 * Admin; 409 `nesting_refused` (A no Core group, a Team, or either group retired), `nesting_cycle`,
 * `nesting_too_deep` (more than three edges on a chain), `nesting_fan_out` (B already in eight groups, or A
 * with 10 000 member groups).
 */
export async function PUT(request: NextRequest) {
  const unkeyed = await guardPhiTransportKey(request);
  if (unkeyed) return unkeyed;
  const body = await request.json().catch(() => null) as {
    groupId?: unknown; memberGroupId?: unknown; level?: unknown;
  } | null;
  const groupId = parseStrictPositiveInt(request.nextUrl.searchParams.get("groupId")) ?? parseStrictPositiveInt(readValue(body?.groupId));
  const memberGroupId = parseStrictPositiveInt(readValue(body?.memberGroupId));
  const level = readPhiGroupEdgeFlags(Number(readValue(body?.level)));
  if (!groupId || !memberGroupId || level === null) {
    return NextResponse.json({
      error: "invalid_nesting",
      message: "An edge names both groups and a level: Member (1), Author (3) or Editor (7), never Manager.",
    }, { status: 400 });
  }
  const guarded = await requireSiteGroupManagerApiContext(request, groupId);
  if (guarded.error) return guarded.error;
  const context = guarded.context;
  const siteId = context.site.id;
  if (!context.authority.siteWide) {
    return NextResponse.json({
      error: "not_permitted",
      message: "Groups are nested by a maintainer or admin.",
    }, { status: 403 });
  }
  const group = await getSiteGroupById(siteId, groupId);
  if (!group) return NextResponse.json({ error: "group_not_found" }, { status: 404 });
  if (!readNest(context, group)) {
    return nestingRefusal(new PhiGroupNestingError(
      "nesting_refused",
      group.providerId !== PHI_CORE_GROUP_PROVIDER_ID
        ? `This group belongs to ${group.providerId}; only that Add-on nests groups into it.`
        : group.retiredAt != null
          ? "A retired group takes no member groups."
          : "A Team takes no member groups: its rights reach the people in it, one by one.",
    ));
  }
  try {
    const edge = await writePhiGroupEdge(getPool(), {
      siteId, groupId, memberGroupId, membershipFlags: level,
      providerId: PHI_CORE_GROUP_PROVIDER_ID, createdByUserId: context.session.userId, providers: readPhisInstalledProviders,
    });
    schedulePhisGroupRuleAnnouncement(siteId);
    logRuntimeEvent("info", "site.groups.nested", {
      siteKey: context.site.key,
      userId: context.session.userId,
      method: request.method,
      path: request.nextUrl.pathname,
      meta: { groupId, memberGroupId, level },
    });
    return NextResponse.json({ edge });
  } catch (error) {
    if (error instanceof PhiGroupNestingError) return nestingRefusal(error);
    throw error;
  }
}

/**
 * Ends the edge `?groupId=&memberGroupId=`: `{ removed }`. Only an edge Core wrote; one an Add-on wrote
 * between its own groups is that Add-on's (`removed: false`). Maintainer and Admin.
 */
export async function DELETE(request: NextRequest) {
  const unkeyed = await guardPhiTransportKey(request);
  if (unkeyed) return unkeyed;
  const groupId = parseStrictPositiveInt(request.nextUrl.searchParams.get("groupId"));
  const memberGroupId = parseStrictPositiveInt(request.nextUrl.searchParams.get("memberGroupId"));
  if (!groupId || !memberGroupId) return NextResponse.json({ error: "invalid_nesting" }, { status: 400 });
  const guarded = await requireSiteGroupManagerApiContext(request, groupId);
  if (guarded.error) return guarded.error;
  const context = guarded.context;
  if (!context.authority.siteWide) {
    return NextResponse.json({
      error: "not_permitted",
      message: "Groups are nested by a maintainer or admin.",
    }, { status: 403 });
  }
  const removed = await removePhiGroupEdge(getPool(), {
    siteId: context.site.id, groupId, memberGroupId, providerId: PHI_CORE_GROUP_PROVIDER_ID, providers: readPhisInstalledProviders,
  });
  if (removed) {
    schedulePhisGroupRuleAnnouncement(context.site.id);
    logRuntimeEvent("info", "site.groups.unnested", {
      siteKey: context.site.key,
      userId: context.session.userId,
      method: request.method,
      path: request.nextUrl.pathname,
      meta: { groupId, memberGroupId },
    });
  }
  return NextResponse.json({ removed });
}
