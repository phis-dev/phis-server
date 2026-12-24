import type { NextRequest } from "next/server";
import { NextResponse } from "next/server";

import {
  ensureGroupMediaSpace,
  ensureSiteMediaConfig,
  ensureUserMediaSpace,
  getGroupMediaSpace,
  getMediaSpaceById,
  getUserMediaSpace,
  isPhiMediaSpaceKindEnabled,
  PhisMediaSpaceKind,
  resolveMediaQuotaCeilingBytes,
  setMediaSpaceQuotaBytes,
  type MediaSpaceRecord,
  type SiteMediaConfigRecord,
} from "@/db/media-spaces";
import {
  checkMediaSpaceStorageProfileChoice,
  readSiteMediaStorageSettings,
  setSiteMediaSpaceStorageProfile,
} from "@/db/media-storage-settings";
import { readEffectiveGroupMembershipFlags } from "@/db/site-groups";
import { getUserSiteMembership } from "@/db/user-site-memberships";
import { canPhiViewerAccess, PHI_ACCESS_SITE_MAINTENANCE } from "@/lib/authorization";
import { PhiGroupMembershipFlags } from "@/lib/constants/site-groups";
import { requireSiteAuthenticatedApiContext } from "@/lib/guards/site-admin-api";
import { parseRequestedMediaSpace } from "@/lib/guards/site-media-api";
import { getPool } from "@/lib/db";
import { logRuntimeEvent } from "@/lib/log";
import { serializeMediaSpace } from "@/lib/media-response";
import { checkPhisStorageProviderReadiness } from "@/lib/media-storage-readiness";
import { guardPhiTransportKey } from "@/lib/api-v1-guard";

/**
 * The capacity override of one Media Space, and the Storage Profile a Group or User Space writes to.
 *
 * Two authorities reach this route. Maintainer and Admin set any Space's override and own the Group
 * ceiling; a group's Manager sets their own group's, up to that ceiling. Delegated
 * capacity without a ceiling would not be delegated capacity at all -- an actor who can raise their own
 * allowance has none -- so the ceiling is checked here, on the server, and never in an interface.
 *
 * The Profile (`storageProfile`, a Profile key) is Maintainer and Admin only, as everywhere storage is
 * decided: where a group's files are kept is Site capacity, not the group's. It is one of the Site's media
 * Profiles, offered by the Site, not paused, and every serving Instance holds its Provider -- the rules of
 * the Admin storage settings (`checkMediaSpaceStorageProfileChoice`). Pointing a Space elsewhere moves no
 * files: what it holds stays on the Profile it was written to.
 *
 * A Space that has no row yet can still be given an override or a Profile: assigning capacity is a
 * decision made ahead of use, and a revocation that had to wait for the first upload would always arrive
 * too late. Materializing for that reason is an administrative act, not the Author write that ordinarily
 * brings a Group Space into existence -- and it happens only once the request has passed every check, so
 * a refused one leaves no Space behind.
 */
function readQuotaBytes(value: unknown, issues: string[]) {
  if (value === null) return null;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    issues.push("quotaBytes must be null or a non-negative integer.");
    return undefined;
  }
  return value;
}

/** A Profile key as `phis storage add` takes it (`media_storage_profiles.key`). */
function readStorageProfileKey(value: unknown, issues: string[]) {
  const key = typeof value === "string" ? value.trim() : "";
  if (key.length === 0 || key.length > 160) {
    issues.push("storageProfile must be the key of a Storage Profile.");
    return undefined;
  }
  return key;
}

function exceedsCeiling(
  kind: number,
  config: SiteMediaConfigRecord,
  quotaBytes: number | null,
) {
  const ceiling = resolveMediaQuotaCeilingBytes(kind, config);
  return ceiling != null && (quotaBytes == null || quotaBytes > ceiling);
}

export async function PATCH(
  request: NextRequest,
  context: { params: Promise<{ address: string }> },
) {
  const unkeyed = await guardPhiTransportKey(request);
  if (unkeyed) return unkeyed;
  const { address } = await context.params;
  const requested = parseRequestedMediaSpace(address);
  if (requested == null || requested === "user") {
    return NextResponse.json({ error: "invalid_space_address" }, { status: 400 });
  }

  const body = await request.json().catch(() => null) as { quotaBytes?: unknown; storageProfile?: unknown } | null;
  const setsQuota = body?.quotaBytes !== undefined;
  const setsProfile = body?.storageProfile !== undefined;
  if (!setsQuota && !setsProfile) {
    return NextResponse.json({
      error: "invalid_space_update",
      details: ["Name quotaBytes, storageProfile, or both."],
    }, { status: 400 });
  }
  const issues: string[] = [];
  const quotaBytes = setsQuota ? readQuotaBytes(body!.quotaBytes, issues) : undefined;
  if (issues.length > 0) {
    return NextResponse.json({ error: "invalid_quota", details: issues }, { status: 400 });
  }
  const profileKey = setsProfile ? readStorageProfileKey(body!.storageProfile, issues) : undefined;
  if (issues.length > 0) {
    return NextResponse.json({ error: "invalid_storage_profile", details: issues }, { status: 400 });
  }

  const guarded = await requireSiteAuthenticatedApiContext(request);
  if (guarded.error) return guarded.error;
  const siteId = guarded.context.site.id;
  const userId = guarded.context.session.userId;
  const siteWide = canPhiViewerAccess({
    authenticated: true,
    roleClaims: guarded.context.siteRole.roleClaims ?? [],
    groupClaims: guarded.context.siteRole.groupClaims ?? [],
  }, PHI_ACCESS_SITE_MAINTENANCE);
  // A group's Manager sizes their group's Space; where its files are kept is not theirs to decide.
  if (setsProfile && !siteWide) {
    return NextResponse.json({
      error: "space_forbidden",
      message: "Only a Maintainer or Admin points a Space at another Storage Profile.",
    }, { status: 403 });
  }

  const config = await ensureSiteMediaConfig(siteId);
  let space: MediaSpaceRecord | null = null;
  let kind: number;
  // A Space nothing has written to yet: made below, once the request has passed every check.
  let materialize: (() => Promise<MediaSpaceRecord | null>) | null = null;

  if (typeof requested === "number") {
    space = await getMediaSpaceById(siteId, requested);
    if (!space) return NextResponse.json({ error: "space_not_found" }, { status: 404 });
    if (!siteWide) {
      // A Manager reaches their own group's Space by any address; nothing else is theirs to size.
      const flags = space.kind === PhisMediaSpaceKind.Group && space.groupId != null
        ? await readEffectiveGroupMembershipFlags(siteId, space.groupId, userId, guarded.context.siteRole.groupClaims)
        : 0;
      if ((flags & PhiGroupMembershipFlags.Manager) !== PhiGroupMembershipFlags.Manager) {
        return NextResponse.json({ error: "space_forbidden" }, { status: 403 });
      }
    }
    kind = space.kind;
  } else if (requested.kind === "group") {
    if (!isPhiMediaSpaceKindEnabled(config, PhisMediaSpaceKind.Group)) {
      return NextResponse.json({ error: "space_kind_unavailable" }, { status: 409 });
    }
    if (!siteWide) {
      const flags = await readEffectiveGroupMembershipFlags(
        siteId,
        requested.groupId,
        userId,
        guarded.context.siteRole.groupClaims,
      );
      if ((flags & PhiGroupMembershipFlags.Manager) !== PhiGroupMembershipFlags.Manager) {
        return NextResponse.json({ error: "space_forbidden" }, { status: 403 });
      }
    }
    space = await getGroupMediaSpace(siteId, requested.groupId);
    if (!space) materialize = () => ensureGroupMediaSpace(siteId, requested.groupId);
    kind = PhisMediaSpaceKind.Group;
  } else {
    // Naming another user's Space is administration and has no group Manager equivalent.
    if (!siteWide) return NextResponse.json({ error: "space_forbidden" }, { status: 403 });
    if (!isPhiMediaSpaceKindEnabled(config, PhisMediaSpaceKind.User)) {
      return NextResponse.json({ error: "space_kind_unavailable" }, { status: 409 });
    }
    space = await getUserMediaSpace(siteId, requested.userId);
    if (!space) {
      if (!await getUserSiteMembership(requested.userId, siteId)) {
        return NextResponse.json({ error: "space_not_found" }, { status: 404 });
      }
      materialize = () => ensureUserMediaSpace(siteId, requested.userId);
    }
    kind = PhisMediaSpaceKind.User;
  }

  if (setsQuota && !siteWide && exceedsCeiling(kind, config, quotaBytes!)) {
    return NextResponse.json({
      error: "quota_ceiling_exceeded",
      message: "The requested quota exceeds the Site ceiling for this Space kind.",
      ceilingBytes: resolveMediaQuotaCeilingBytes(kind, config),
    }, { status: 403 });
  }

  let profileId: number | undefined;
  if (profileKey !== undefined) {
    // The Site Space is the CLI's (`phis storage use`) and the storage settings'; an Add-on's is its own.
    if (kind !== PhisMediaSpaceKind.Group && kind !== PhisMediaSpaceKind.User) {
      return NextResponse.json({
        error: "invalid_storage_profile",
        details: ["Only a Group or User Space is pointed at a Storage Profile here."],
      }, { status: 400 });
    }
    const choice = checkMediaSpaceStorageProfileChoice(
      await readSiteMediaStorageSettings(siteId),
      { key: profileKey },
      space?.defaultStorageProfileId ?? null,
    );
    if (choice.issue !== null) {
      return NextResponse.json({ error: "invalid_storage_profile", details: [choice.issue] }, { status: 400 });
    }
    if (choice.changes) {
      try {
        await checkPhisStorageProviderReadiness(getPool(), choice.profile.providerId);
      } catch (readinessError) {
        return NextResponse.json({
          error: "storage_provider_not_ready",
          message: readinessError instanceof Error ? readinessError.message : "The Storage Provider is not ready.",
        }, { status: 409 });
      }
    }
    profileId = choice.profile.id;
  }

  if (materialize) {
    space = await materialize();
    // No group of that id on this Site, or a retired one: neither is given a Space.
    if (!space) return NextResponse.json({ error: "space_not_found" }, { status: 404 });
  }

  let updated: MediaSpaceRecord | null = space;
  if (profileId !== undefined && profileId !== space!.defaultStorageProfileId) {
    await setSiteMediaSpaceStorageProfile(siteId, space!.id, profileId);
    updated = await getMediaSpaceById(siteId, space!.id);
  }
  if (quotaBytes !== undefined) updated = await setMediaSpaceQuotaBytes(siteId, space!.id, quotaBytes);
  if (!updated) return NextResponse.json({ error: "space_not_found" }, { status: 404 });
  logRuntimeEvent("info", "site.media.space.updated", {
    siteKey: guarded.context.site.key,
    userId,
    method: request.method,
    path: request.nextUrl.pathname,
    meta: {
      spaceId: updated.id,
      kind: updated.kind,
      ...(quotaBytes !== undefined ? { quotaBytes } : {}),
      ...(profileId !== undefined ? { storageProfileId: profileId } : {}),
      siteWide,
    },
  });
  return NextResponse.json({ space: serializeMediaSpace(updated, config) });
}
