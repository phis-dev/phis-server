import "server-only";

import type { NextRequest } from "next/server";
import { NextResponse } from "next/server";

import { SiteCmsDeadReferenceError } from "@/db/site-cms-references";
import { SiteNavigationKeyError } from "@/db/site-navigation";
import { SitePagePathChangeError } from "@/db/site-pages";
import { SiteCmsDraftConflictError } from "@/db/site-revision-scopes";
import type { SiteSubmission } from "@/db/site-submissions";
import { SiteSubmissionChangedError, SiteTextsByOthersError, SiteTextWithheldError } from "@/db/site-tree-texts";
import {
  SiteContentConflictError,
  SiteContentPrivateAssetError,
  SiteWidgetContentMissingError,
} from "@/db/site-widget-content";
import { PhiCmsAuditEvent } from "@/lib/constants/phi-cms";
import type { SiteAdminApiContext } from "@/lib/guards/site-admin-api";
import { readSiteCmsErrorDetail, readSiteCmsErrorMessage } from "@/lib/helpers/site-cms-route";
import { logRuntimeEvent, normalizeLogThrowable } from "@/lib/log";
import { logSiteCmsAuditEvent } from "@/lib/site-cms-audit";

/*
 * The part of the Navigation and Theme routes that is the same for both: how a failed call is logged
 * and answered, and how a saved, discarded or published Draft is audited. Both kinds name their events,
 * messages and target types after one noun, so the noun and the meta field their key is logged under
 * are all that tells them apart here. What each route reads from the request and answers stays with
 * the route, because that is where the two kinds really differ.
 */

export type SiteCmsKeyedRoute = {
  noun: "navigation" | "theme";
  keyMeta: "navKey" | "themeKey";
  events: {
    draftSaved: PhiCmsAuditEvent;
    draftDeleted: PhiCmsAuditEvent;
    published: PhiCmsAuditEvent;
  };
};

export const SITE_CMS_KEYED_ROUTES = {
  navigation: {
    noun: "navigation",
    keyMeta: "navKey",
    events: {
      draftSaved: PhiCmsAuditEvent.NavigationDraftSaved,
      draftDeleted: PhiCmsAuditEvent.NavigationDraftDeleted,
      published: PhiCmsAuditEvent.NavigationPublished,
    },
  },
  theme: {
    noun: "theme",
    keyMeta: "themeKey",
    events: {
      draftSaved: PhiCmsAuditEvent.ThemeDraftSaved,
      draftDeleted: PhiCmsAuditEvent.ThemeDraftDeleted,
      published: PhiCmsAuditEvent.ThemePublished,
    },
  },
} as const satisfies Record<SiteCmsKeyedRoute["noun"], SiteCmsKeyedRoute>;

/**
 * The status of a failed CMS route call. A write that did not build on what is stored now (another Working
 * Draft, or a Widget's content somebody saved since it was read, CONTENT.md, Concurrent writers) is a
 * conflict the writer resolves by reloading. So is a pending path another Page took or settled beneath, on
 * the routes that say `pathChangeConflicts`, and a reference to something gone, which the writer replaces.
 * A file of a private Space in a Widget and a Widget without its content are the request's fault; anything
 * else is the server's.
 */
function siteCmsErrorStatus(error: unknown, pathChangeConflicts: boolean) {
  if (
    error instanceof SiteCmsDraftConflictError ||
    error instanceof SiteContentConflictError ||
    error instanceof SiteCmsDeadReferenceError ||
    error instanceof SiteTextsByOthersError ||
    error instanceof SiteSubmissionChangedError ||
    (pathChangeConflicts && error instanceof SitePagePathChangeError)
  ) {
    return 409;
  }
  return error instanceof SiteContentPrivateAssetError ||
      error instanceof SiteWidgetContentMissingError ||
      error instanceof SiteTextWithheldError ||
      error instanceof SiteNavigationKeyError
    ? 400
    : 500;
}

/** What tells a client the refusals it words or asks about itself apart, beside the sentence. */
function siteCmsErrorCode(error: unknown) {
  if (error instanceof SiteWidgetContentMissingError) {
    return { code: error.code, field: error.field };
  }
  if (error instanceof SiteTextsByOthersError) {
    return { code: error.code, texts: error.texts };
  }
  if (error instanceof SiteTextWithheldError) {
    return { code: error.code, contentId: error.contentId };
  }
  return error instanceof SiteCmsDeadReferenceError || error instanceof SiteSubmissionChangedError
    ? { code: error.code }
    : null;
}

/**
 * What a draft read answers where no draft is open. That is the normal state of most targets, so it is
 * not a 404: a 404 here would be a route or a proxy that is not there. A submission can stand without one: a
 * Page submitted with a new address alone.
 */
export function noSiteCmsDraft(submission: SiteSubmission | null) {
  return NextResponse.json({ revisionId: null, submission });
}

/** Runs one CMS route action and turns what it throws into the logged error answer. */
export async function runSiteCmsRouteAction(
  request: NextRequest,
  context: SiteAdminApiContext,
  failure: {
    event: string;
    message: string;
    targetType: string;
    /** Answered where the error has no message of its own. */
    answer: string;
    /** Whether the answer carries the error's `details`, which the delete and keyed routes do not. */
    withDetails?: boolean;
    /** Whether a refused Page path change is answered as a conflict. */
    pathChangeConflicts?: boolean;
    meta: Record<string, unknown>;
  },
  run: () => Promise<NextResponse>,
): Promise<NextResponse> {
  try {
    return await run();
  } catch (error) {
    const detail = readSiteCmsErrorDetail(error);
    logRuntimeEvent("error", failure.event, {
      message: failure.message,
      siteKey: context.site!.key,
      userId: context.session?.userId ?? null,
      method: request.method,
      path: request.nextUrl.pathname,
      targetType: failure.targetType,
      error: normalizeLogThrowable(error),
      meta: failure.meta,
    });
    return NextResponse.json(
      {
        error: readSiteCmsErrorMessage(error, failure.answer),
        ...siteCmsErrorCode(error),
        ...(failure.withDetails ? { details: detail ? [detail] : [] } : {}),
      },
      { status: siteCmsErrorStatus(error, failure.pathChangeConflicts === true) },
    );
  }
}

export type SiteCmsKeyedRouteAction = "read" | "draft_read" | "write" | "delete" | "publish";

/** The log event, log message, target type and answer of a failed call, per action. */
function describeSiteCmsKeyedRouteFailure(route: SiteCmsKeyedRoute, action: SiteCmsKeyedRouteAction) {
  const noun = route.noun;
  switch (action) {
    case "read":
    case "draft_read": {
      const message = `CMS ${noun} ${action === "read" ? "read" : "draft read"} failed.`;
      return {
        event: `cms.${noun}_${action}.failed`,
        message,
        targetType: `cms-${noun}-${action.replace("_", "-")}`,
        answer: message,
      };
    }
    case "write":
      return {
        event: `cms.${noun}_write.failed`,
        message: `CMS ${noun} write failed.`,
        targetType: `cms-${noun}-draft`,
        answer: `CMS ${noun} save failed.`,
      };
    case "delete":
      return {
        event: `cms.${noun}_delete.failed`,
        message: `CMS ${noun} delete failed.`,
        targetType: `cms-${noun}`,
        answer: `CMS ${noun} delete failed.`,
      };
    case "publish":
      return {
        event: `cms.${noun}_publish.failed`,
        message: `CMS ${noun} publish failed.`,
        targetType: `cms-${noun}-publish`,
        answer: `CMS ${noun} publish failed.`,
      };
  }
}

/** Runs one action of a keyed CMS route. `key` is logged as the request gave it, under the route's key field. */
export async function runSiteCmsKeyedRouteAction(
  request: NextRequest,
  context: SiteAdminApiContext,
  route: SiteCmsKeyedRoute,
  action: SiteCmsKeyedRouteAction,
  log: { key: string | null; meta?: Record<string, unknown> },
  run: () => Promise<NextResponse>,
): Promise<NextResponse> {
  return runSiteCmsRouteAction(
    request,
    context,
    {
      ...describeSiteCmsKeyedRouteFailure(route, action),
      pathChangeConflicts: true,
      meta: { [route.keyMeta]: log.key, ...log.meta },
    },
    run,
  );
}

/**
 * Audits a Draft saved, a Draft discarded or a publish. A discard names no revision: the one it removed
 * is gone, and the audit says which scope lost its Draft.
 */
export function logSiteCmsKeyedAuditEvent(
  request: NextRequest,
  context: SiteAdminApiContext,
  route: SiteCmsKeyedRoute,
  event: keyof SiteCmsKeyedRoute["events"],
  target: { key: string; revisionId?: number },
) {
  logSiteCmsAuditEvent(route.events[event], {
    request,
    siteKey: context.site!.key,
    userId: context.session?.userId ?? null,
    targetType: event === "published" ? `cms-${route.noun}` : `cms-${route.noun}-draft`,
    targetId: target.key,
    meta: event === "draftDeleted"
      ? { [route.keyMeta]: target.key }
      : { [route.keyMeta]: target.key, revisionId: target.revisionId },
  });
}
