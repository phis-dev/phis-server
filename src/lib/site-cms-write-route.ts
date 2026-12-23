import "server-only";

import { NextRequest, NextResponse } from "next/server";

import { ensureSiteMessageId, upsertSiteTranslationForSite } from "@/db/translations";
import {
  deleteSiteAreaDraftRevision,
  deleteSiteAreaOverride,
  deleteSiteAreaModulesDraftRevision,
  deleteSitePageOverride,
  deleteSitePageDraftRevision,
  getSiteCurrentAreaDraft,
  getSiteCurrentAreaModulesDraft,
  getSiteCurrentPageDraft,
  getResolvedSitePageTree,
  readSitePageMetaMessageIds,
  readSiteStoredAreas,
  publishSiteAreaModulesRevision,
  publishSiteAreaRevision,
  publishSitePageRevision,
  getSiteCurrentPageDraftHead,
  getSiteCurrentAreaDraftHead,
  saveSiteAreaDraftRevision,
  saveSiteAreaModulesDraftRevision,
  saveSitePageDraftRevision,
  SitePageExistsError,
  SitePagePathChangeError,
  type SitePageScopeAddress,
} from "@/db/site-pages";
import { isPhisCmsAreaKey, resolvePhisCmsAreaMask } from "@/lib/constants/cms-areas";
import { PhiCmsAuditEvent } from "@/lib/constants/phi-cms";
import {
  type CmsAreaModulesWriteInput,
  type CmsAreaPresetWriteInput,
  type CmsPageWriteInput,
  validateCmsAreaModulesWriteInput,
  validateCmsAreaPresetWriteInput,
  validateCmsPageWriteInput,
} from "@/lib/cms/write-validation";
import {
  requireSiteAuthorApiContext,
  requireSiteBuilderApiContext,
  requireSitePublisherApiContext,
  requireSiteReviewApiContext,
} from "@/lib/guards/site-admin-api";
import {
  readSiteCmsPublishRevision,
  readSiteCmsRequestJson,
  readSiteCmsRequestSearchParam,
} from "@/lib/helpers/site-cms-route";
import { normalizeSiteCmsPath } from "@/lib/helpers/cms-path";
import { normalizeString } from "@/lib/helpers/request";
import { createPhiPageReference } from "@/lib/internal-references";
import { resolveSiteReadLocale } from "@/lib/locale";
import { logRuntimeEvent, normalizeLogThrowable } from "@/lib/log";
import { logSiteCmsAuditEvent } from "@/lib/site-cms-audit";
import { runSiteCmsRouteAction } from "@/lib/site-cms-revision-route";
import { takeModuleProductProposalsOnActivation } from "@/lib/module-products-apply";

/** The mask of a named Area, or null for an unknown key, which the mask lookup would answer as Public. */
function resolveAreaMask(area: unknown) {
  const key = typeof area === "string" ? area.trim().toLowerCase() : "";
  return isPhisCmsAreaKey(key) ? resolvePhisCmsAreaMask(key) : null;
}

function normalizeCmsPath(value: unknown) {
  if (typeof value !== "string") {
    return "";
  }

  return value.trim() ? normalizeSiteCmsPath(value) : "";
}

function hasOwnProperty(value: object, key: string) {
  return Object.prototype.hasOwnProperty.call(value, key);
}

function resolveCmsPageScopeAddress(input: {
  path?: string | null;
  ownerModuleId?: string | null;
  presetKey?: string | null;
}): SitePageScopeAddress | null {
  const ownerModuleId = input.ownerModuleId?.trim() ?? "";
  const presetKey = input.presetKey?.trim() ?? "";
  if (ownerModuleId || presetKey) {
    return ownerModuleId && presetKey ? { kind: "preset", ownerModuleId, presetKey } : null;
  }
  const path = normalizeCmsPath(input.path);
  return path ? { kind: "path", path } : null;
}

function resolveCmsPageWriteScopeAddress(input: CmsPageWriteInput): SitePageScopeAddress {
  return input.sourcePreset
    ? {
        kind: "preset",
        ownerModuleId: input.sourcePreset.ownerModuleId,
        presetKey: input.sourcePreset.presetKey,
      }
    : { kind: "path", path: input.path };
}

function resolveCmsPresetIdentity(input: {
  ownerModuleId?: string | null;
  presetKey?: string | null;
}) {
  const ownerModuleId = input.ownerModuleId?.trim() ?? "";
  const presetKey = input.presetKey?.trim() ?? "";
  return ownerModuleId && presetKey ? { ownerModuleId, presetKey } : null;
}

/** The Area and the Page or preset address a request names, each in the query or else the body. */
function readSiteCmsTargetParams(request: NextRequest, payload: Record<string, unknown> | null) {
  const read = (name: "area" | "path" | "ownerModuleId" | "presetKey") => {
    const value = payload?.[name];
    return readSiteCmsRequestSearchParam(request, name) ?? (typeof value === "string" ? value : null);
  };
  return { area: read("area"), path: read("path"), ownerModuleId: read("ownerModuleId"), presetKey: read("presetKey") };
}

type CmsPageMetaPatch = NonNullable<CmsPageWriteInput["pageMeta"]>;
type SiteResolvedPageTree = NonNullable<Awaited<ReturnType<typeof getResolvedSitePageTree>>>;

async function resolveSourceMessageId(input: {
  siteId: number;
  locale: string;
  value: string;
  context: string;
}) {
  const msgId = await ensureSiteMessageId(input.siteId, input.value, input.context);
  const updated = await upsertSiteTranslationForSite({
    siteId: input.siteId,
    msgId,
    locale: input.locale,
    translation: input.value,
  });
  if (!updated) {
    throw new Error("Translation source not found.");
  }

  return msgId;
}

/**
 * Turns a Page write's `pageMeta` texts into the message ids its tree stores, writing each text as the
 * Site's source-language message. Exported for the site import (`src/lib/site-transfer/apply.ts`), which
 * writes a Page's title and description the way the Builder does.
 */
export async function applySitePageMetaPatch(input: {
  siteId: number;
  sourceLocale: string;
  pageInput: CmsPageWriteInput;
  pageMeta?: CmsPageMetaPatch | null;
  basePageTree?: SiteResolvedPageTree | null;
}) {
  const sourceLocale = input.sourceLocale;
  const basePageTree = input.basePageTree ?? null;
  const metaPatch = input.pageMeta ?? input.pageInput.pageMeta ?? null;
  // A save without a resolved tree needs the stored message ids only.
  const currentPage = basePageTree?.page ?? await readSitePageMetaMessageIds(
    input.siteId,
    input.pageInput.areaMask,
    resolveCmsPageWriteScopeAddress(input.pageInput),
  );
  // Never from the request: message ids are one sequence across all Sites.
  let titleMsgId = currentPage.titleMsgId ?? null;
  let descriptionMsgId = currentPage.descriptionMsgId ?? null;
  let changed = false;

  if (metaPatch && hasOwnProperty(metaPatch, "title")) {
    const title = normalizeString(metaPatch.title);
    const currentTitle = basePageTree?.pageMeta?.title?.value?.trim() ?? "";
    const nextTitleMsgId = title
      ? await resolveSourceMessageId({
          siteId: input.siteId,
          locale: sourceLocale,
          value: title,
          context: "page.title",
        })
      : null;
    changed = changed || title !== currentTitle || titleMsgId !== nextTitleMsgId;
    titleMsgId = nextTitleMsgId;
  }

  if (metaPatch && hasOwnProperty(metaPatch, "description")) {
    const description = normalizeString(metaPatch.description);
    const currentDescription = basePageTree?.pageMeta?.description?.value?.trim() ?? "";
    const nextDescriptionMsgId = description
      ? await resolveSourceMessageId({
          siteId: input.siteId,
          locale: sourceLocale,
          value: description,
          context: "page.description",
        })
      : null;
    changed = changed || description !== currentDescription || descriptionMsgId !== nextDescriptionMsgId;
    descriptionMsgId = nextDescriptionMsgId;
  }

  const { pageMeta: _pageMeta, ...stableInput } = input.pageInput;
  void _pageMeta;

  return {
    changed,
    value: {
      ...stableInput,
      page: {
        ...(input.pageInput.page ?? {}),
        titleMsgId,
        descriptionMsgId,
      },
    } satisfies CmsPageWriteInput,
  };
}


export async function handleSiteCmsPageWrite(request: NextRequest) {
  return writeSiteCmsPage(request, "save");
}

/**
 * Creates a Site Page, and only creates: when a Scope already holds the path it writes nothing and answers
 * `page_exists` with that Page, so the Builder can open it instead of laying a blank draft over it. A plain
 * save cannot make that distinction -- it addresses Pages by path too, and finding one is its normal case.
 */
export async function handleSiteCmsPageCreate(request: NextRequest) {
  return writeSiteCmsPage(request, "create");
}

/** The answer for an address a write could not take, in the shape the path-change command uses. */
function toSitePageAddressErrorResponse(error: unknown) {
  if (error instanceof SitePageExistsError) {
    return NextResponse.json(
      {
        error: error.code,
        message: error.message,
        page: {
          id: error.pageScopeId,
          reference: createPhiPageReference({ kind: "site", pageScopeId: error.pageScopeId }),
          path: error.path,
          tombstoned: error.tombstoned,
        },
      },
      { status: 409 },
    );
  }
  if (error instanceof SitePagePathChangeError) {
    const status = error.code === "path_collision" || error.code === "path_nested" ? 409 : 400;
    return NextResponse.json({ error: error.code, message: error.message }, { status });
  }
  return null;
}

async function writeSiteCmsPage(request: NextRequest, mode: "save" | "create") {
  const { context, error } = await requireSiteBuilderApiContext(request);
  if (error) {
    return error;
  }

  const payload = await readSiteCmsRequestJson(request);
  if (payload == null) {
    return NextResponse.json({ error: "Invalid JSON body." }, { status: 400 });
  }

  const validated = validateCmsPageWriteInput(payload);
  if (!validated.ok) {
    return NextResponse.json(
      {
        error: validated.error,
        details: validated.details ?? [],
      },
      { status: 400 },
    );
  }

  return runSiteCmsRouteAction(request, context!, {
    event: "cms.page_write.failed",
    message: "CMS page write failed.",
    targetType: "cms-page-draft",
    answer: "CMS page save failed.",
    withDetails: true,
    meta: {
      areaMask: validated.value.areaMask,
      cmsPath: validated.value.path,
    },
  }, async () => {
    const pageWriteInput = await applySitePageMetaPatch({
      siteId: context!.site!.id,
      sourceLocale: context!.site!.sourceLocale,
      pageInput: validated.value satisfies CmsPageWriteInput,
    });
    let draft: Awaited<ReturnType<typeof saveSitePageDraftRevision>>;
    try {
      draft = await saveSitePageDraftRevision(context!.site!.id, pageWriteInput.value, {
        createdByUserId: context!.session?.userId ?? null,
        createOnly: mode === "create",
      });
    } catch (saveError) {
      const addressResponse = toSitePageAddressErrorResponse(saveError);
      if (addressResponse) {
        return addressResponse;
      }
      throw saveError;
    }

    logSiteCmsAuditEvent(PhiCmsAuditEvent.PageDraftSaved, {
      request,
      siteKey: context!.site!.key,
      area: pageWriteInput.value.area,
      userId: context!.session?.userId ?? null,
      targetType: "cms-page-draft",
      targetId: pageWriteInput.value.path,
      meta: {
        areaMask: pageWriteInput.value.areaMask,
        cmsPath: pageWriteInput.value.path,
        revisionId: draft.revisionId,
        version: draft.draft.version,
      },
    });

    return NextResponse.json({
      area: pageWriteInput.value.area,
      path: pageWriteInput.value.path,
      revisionId: draft.revisionId,
      version: draft.draft.version,
      nextNodeSequence: draft.draft.nextNodeSequence,
      sourcePreset: draft.sourcePreset,
      contentVersions: draft.contentVersions,
    });
  });
}

export async function handleSiteEditorPageMetaWrite(request: NextRequest) {
  const { context, error } = await requireSiteAuthorApiContext(request);
  if (error) {
    return error;
  }

  const payload = await readSiteCmsRequestJson(request);
  if (payload == null) {
    return NextResponse.json({ error: "Invalid JSON body." }, { status: 400 });
  }

  const area = normalizeString(payload.area);
  const path = normalizeCmsPath(payload.path);
  const hasTitle = Object.hasOwn(payload, "title");
  const hasDescription = Object.hasOwn(payload, "description");
  const title = normalizeString(payload.title);
  const description = normalizeString(payload.description);
  if (!area || !path) {
    return NextResponse.json({ error: "area and path must be provided." }, { status: 400 });
  }
  if (!hasTitle && !hasDescription) {
    return NextResponse.json({ error: "title or description must be provided." }, { status: 400 });
  }

  const areaMask = resolveAreaMask(area);
  if (!areaMask) {
    return NextResponse.json({ error: "Invalid area." }, { status: 400 });
  }

  return runSiteCmsRouteAction(request, context!, {
    event: "cms.page_meta_write.failed",
    pathChangeConflicts: true,
    message: "CMS page meta write failed.",
    targetType: "cms-page-meta",
    answer: "CMS page meta save failed.",
    withDetails: true,
    meta: {
      areaMask,
      cmsPath: path,
    },
  }, async () => {
    const locale = context!.site!.sourceLocale;
    const currentDraft = await getSiteCurrentPageDraft(context!.site!.id, {
      areaMask,
      address: { kind: "path", path },
      locale,
    });
    const resolvedPage = currentDraft?.tree ?? (await getResolvedSitePageTree(
      context!.site!.id,
      areaMask,
      { kind: "path", path },
      locale,
    ));
    if (!resolvedPage) {
      return NextResponse.json({ error: "CMS page not found." }, { status: 404 });
    }

    const pageWriteInput = await applySitePageMetaPatch({
      siteId: context!.site!.id,
      sourceLocale: context!.site!.sourceLocale,
      basePageTree: resolvedPage,
      pageInput: {
        area,
        areaMask,
        path,
        sourcePreset: resolvedPage.sourcePreset,
        page: resolvedPage.page,
        overlays: resolvedPage.overlays,
        layoutNodes: resolvedPage.layoutNodes,
        contentWidgets: resolvedPage.contentWidgets.map(({ resolvedContent, ...stableWidget }) => {
          void resolvedContent;
          return stableWidget;
        }),
        controllerSettings: resolvedPage.controllerSettings,
      },
      pageMeta: {
        ...(hasTitle ? { title } : {}),
        ...(hasDescription ? { description } : {}),
      },
    });

    if (!pageWriteInput.changed) {
      return NextResponse.json({
        changed: false,
        revisionId: currentDraft?.revisionId ?? null,
        version: currentDraft?.draft.version ?? null,
        nextNodeSequence: currentDraft?.draft.nextNodeSequence ?? null,
        titleMsgId: pageWriteInput.value.page?.titleMsgId ?? null,
        descriptionMsgId: pageWriteInput.value.page?.descriptionMsgId ?? null,
      });
    }

    const saved = await saveSitePageDraftRevision(
      context!.site!.id,
      {
        ...pageWriteInput.value,
        ...(currentDraft ? { draft: currentDraft.draft } : {}),
      },
      {
        createdByUserId: context!.session?.userId ?? null,
      },
    );

    logSiteCmsAuditEvent(PhiCmsAuditEvent.PageMetaUpserted, {
      request,
      siteKey: context!.site!.key,
      area,
      userId: context!.session?.userId ?? null,
      targetType: "cms-page-meta",
      targetId: path,
      meta: {
        areaMask,
        cmsPath: path,
      },
    });

    return NextResponse.json({
      changed: true,
      area,
      path,
      revisionId: saved.revisionId,
      version: saved.draft.version,
      nextNodeSequence: saved.draft.nextNodeSequence,
      titleMsgId: pageWriteInput.value.page?.titleMsgId ?? null,
      descriptionMsgId: pageWriteInput.value.page?.descriptionMsgId ?? null,
    });
  });
}

export async function handleSiteCmsAreaWrite(request: NextRequest) {
  const { context, error } = await requireSiteBuilderApiContext(request);
  if (error) {
    return error;
  }

  const payload = await readSiteCmsRequestJson(request);
  if (payload == null) {
    return NextResponse.json({ error: "Invalid JSON body." }, { status: 400 });
  }

  const validated = validateCmsAreaPresetWriteInput(payload);
  if (!validated.ok) {
    return NextResponse.json(
      {
        error: validated.error,
        details: validated.details ?? [],
      },
      { status: 400 },
    );
  }

  return runSiteCmsRouteAction(request, context!, {
    event: "cms.area_write.failed",
    message: "CMS area write failed.",
    targetType: "cms-area-draft",
    answer: "CMS area save failed.",
    withDetails: true,
    meta: {
      areaMask: validated.value.areaMask,
    },
  }, async () => {
    const draft = await saveSiteAreaDraftRevision(context!.site!.id, validated.value satisfies CmsAreaPresetWriteInput, {
      createdByUserId: context!.session?.userId ?? null,
    });

    logSiteCmsAuditEvent(PhiCmsAuditEvent.AreaDraftSaved, {
      request,
      siteKey: context!.site!.key,
      area: validated.value.area,
      userId: context!.session?.userId ?? null,
      targetType: "cms-area-draft",
      targetId: validated.value.area,
      meta: {
        areaMask: validated.value.areaMask,
        revisionId: draft.revisionId,
        version: draft.draft.version,
      },
    });

    return NextResponse.json({
      area: validated.value.area,
      revisionId: draft.revisionId,
      version: draft.draft.version,
      nextNodeSequence: draft.draft.nextNodeSequence,
      sourcePreset: draft.sourcePreset,
      contentVersions: draft.contentVersions,
    });
  });
}

/**
 * Saves an Area's Module selection.
 *
 * A separate route from the Area write, and deliberately not a mode of it: what arrives here can only
 * be the `{ modules }` config, so this cannot be used to move structure past the checks a structure
 * write runs. It lands in a Modules revision of the Area, where a reviewer sees it beside everything
 * else about the Area, and it never creates or changes a structure revision.
 *
 * Body: `{ area, draft?, config: { modules } }`. Answer: `{ area, revisionId, version, nextNodeSequence }`.
 */
export async function handleSiteCmsAreaModulesWrite(request: NextRequest) {
  const { context, error } = await requireSiteBuilderApiContext(request);
  if (error) {
    return error;
  }

  const payload = await readSiteCmsRequestJson(request);
  if (payload == null) {
    return NextResponse.json({ error: "Invalid JSON body." }, { status: 400 });
  }

  const validated = validateCmsAreaModulesWriteInput(payload);
  if (!validated.ok) {
    return NextResponse.json(
      {
        error: validated.error,
        details: validated.details ?? [],
      },
      { status: 400 },
    );
  }

  return runSiteCmsRouteAction(request, context!, {
    event: "cms.area_modules_write.failed",
    message: "CMS area Module write failed.",
    targetType: "cms-area-modules-draft",
    answer: "CMS area Module save failed.",
    withDetails: true,
    meta: {
      areaMask: validated.value.areaMask,
    },
  }, async () => {
    const draft = await saveSiteAreaModulesDraftRevision(
      context!.site!.id,
      validated.value satisfies CmsAreaModulesWriteInput,
      { createdByUserId: context!.session?.userId ?? null },
    );

    logSiteCmsAuditEvent(PhiCmsAuditEvent.AreaModulesDraftSaved, {
      request,
      siteKey: context!.site!.key,
      area: validated.value.area,
      userId: context!.session?.userId ?? null,
      targetType: "cms-area-modules-draft",
      targetId: validated.value.area,
      meta: {
        areaMask: validated.value.areaMask,
        revisionId: draft.revisionId,
        version: draft.draft.version,
      },
    });

    return NextResponse.json({
      area: validated.value.area,
      revisionId: draft.revisionId,
      version: draft.draft.version,
      nextNodeSequence: draft.draft.nextNodeSequence,
    });
  });
}

/** The Area a Module route names, by its key in the query or the body. */
function readSiteCmsAreaModulesTarget(request: NextRequest, payload: { area?: unknown } | null) {
  const area = (
    readSiteCmsRequestSearchParam(request, "area") ?? (typeof payload?.area === "string" ? payload.area : "")
  ).trim().toLowerCase();
  const areaMask = resolveAreaMask(area);
  return areaMask ? { area, areaMask } : null;
}

/**
 * Discards the Area's Module draft, leaving its structure draft where it is.
 *
 * `area` in the query or the body. Answer: `{ areaMask, deleted }`.
 */
export async function handleSiteCmsAreaModulesDelete(request: NextRequest) {
  const { context, error } = await requireSiteBuilderApiContext(request);
  if (error) {
    return error;
  }

  const payload = (await readSiteCmsRequestJson(request)) as { area?: unknown } | null;
  const target = readSiteCmsAreaModulesTarget(request, payload);
  if (!target) {
    return NextResponse.json({ error: "A known area must be provided." }, { status: 400 });
  }
  const { area, areaMask } = target;

  return runSiteCmsRouteAction(request, context!, {
    event: "cms.area_modules_delete.failed",
    pathChangeConflicts: true,
    message: "CMS area Module draft delete failed.",
    targetType: "cms-area-modules-draft",
    answer: "CMS area Module draft delete failed.",
    meta: {
      areaMask,
    },
  }, async () => {
    const result = await deleteSiteAreaModulesDraftRevision(context!.site!.id, { areaMask });

    if (result.deleted) {
      logSiteCmsAuditEvent(PhiCmsAuditEvent.AreaModulesDraftDeleted, {
        request,
        siteKey: context!.site!.key,
        area,
        userId: context!.session?.userId ?? null,
        targetType: "cms-area-modules-draft",
        targetId: area,
        meta: { areaMask },
      });
    }

    return NextResponse.json({
      areaMask,
      deleted: result.deleted,
    });
  });
}

/**
 * Reads the Area's open Module draft. Absence is a 404: it is a question with an answer either way.
 *
 * `?area=`. Answer: `{ areaMask, revisionId, version, nextNodeSequence, config: { modules } }`.
 */
export async function handleSiteCmsAreaModulesDraftRead(request: NextRequest) {
  const { context, error } = await requireSiteReviewApiContext(request);
  if (error) {
    return error;
  }

  const target = readSiteCmsAreaModulesTarget(request, null);
  if (!target) {
    return NextResponse.json({ error: "A known area must be provided." }, { status: 400 });
  }
  const { areaMask } = target;

  return runSiteCmsRouteAction(request, context!, {
    event: "cms.area_modules_draft_read.failed",
    message: "CMS area Module draft read failed.",
    targetType: "cms-area-modules-draft-read",
    answer: "CMS area Module draft read failed.",
    withDetails: true,
    meta: {
      areaMask,
    },
  }, async () => {
    const draft = await getSiteCurrentAreaModulesDraft(context!.site!.id, { areaMask });

    if (!draft) {
      return NextResponse.json({ error: "CMS area Module draft not found." }, { status: 404 });
    }

    return NextResponse.json({
      areaMask,
      revisionId: draft.revisionId,
      version: draft.draft.version,
      nextNodeSequence: draft.draft.nextNodeSequence,
      config: draft.config,
    });
  });
}

/**
 * Publishes the Area's Module selection. Its structure, and a structure draft if one is open, stay as
 * they are.
 *
 * Body (or query): `{ area, revisionId? }`. Answer: `{ areaMask, revisionId, config: { modules } }`.
 */
export async function handleSiteCmsAreaModulesPublish(request: NextRequest) {
  const { context, error } = await requireSitePublisherApiContext(request);
  if (error) {
    return error;
  }

  const payload = (await readSiteCmsRequestJson(request)) as {
    area?: unknown;
    revisionId?: unknown;
  } | null;
  const target = readSiteCmsAreaModulesTarget(request, payload);
  if (!target) {
    return NextResponse.json({ error: "A known area must be provided." }, { status: 400 });
  }
  const { area, areaMask } = target;

  const { revisionId, invalid } = readSiteCmsPublishRevision(request, payload);
  if (invalid) {
    return invalid;
  }

  return runSiteCmsRouteAction(request, context!, {
    event: "cms.area_modules_publish.failed",
    message: "CMS area Module publish failed.",
    targetType: "cms-area-modules-publish",
    answer: "CMS area Module publish failed.",
    withDetails: true,
    meta: {
      areaMask,
      revisionId,
    },
  }, async () => {
    const result = await publishSiteAreaModulesRevision(context!.site!.id, { areaMask, revisionId });

    logSiteCmsAuditEvent(PhiCmsAuditEvent.AreaModulesPublished, {
      request,
      siteKey: context!.site!.key,
      area,
      userId: context!.session?.userId ?? null,
      targetType: "cms-area-modules",
      targetId: area,
      meta: {
        areaMask,
        revisionId: result.revisionId,
      },
    });

    /*
     * Activating a package's Module is when the Site takes the products the package proposes, as the
     * person who activated it (SERVER_ADDONS.md, "Products a Site package proposes"). The selection is
     * published whatever comes of them: a proposal that cannot be taken keeps waiting and says why to
     * `phis module check`, and an error here is logged, never answered.
     */
    const actorUserId = context!.session?.userId ?? null;
    if (actorUserId !== null) {
      try {
        await takeModuleProductProposalsOnActivation(context!.site!, { actorUserId });
      } catch (proposalError) {
        logRuntimeEvent("error", "cms.area_modules_publish.products_failed", {
          message: "Taking the proposed products after an Area Module publish failed.",
          siteKey: context!.site!.key,
          userId: actorUserId,
          error: normalizeLogThrowable(proposalError),
        });
      }
    }

    return NextResponse.json({
      areaMask,
      revisionId: result.revisionId,
      config: result.config,
    });
  });
}

export async function handleSiteCmsPageDelete(request: NextRequest) {
  const { context, error } = await requireSiteBuilderApiContext(request);
  if (error) {
    return error;
  }

  const payload = (await readSiteCmsRequestJson(request)) as Record<string, unknown> | null;
  const { area, path, ownerModuleId, presetKey } = readSiteCmsTargetParams(request, payload);
  const address = resolveCmsPageScopeAddress({ path, ownerModuleId, presetKey });
  if (!area || !address) {
    return NextResponse.json({ error: "area and either path or ownerModuleId plus presetKey must be provided." }, { status: 400 });
  }

  const areaMask = resolveAreaMask(area);
  if (!areaMask) {
    return NextResponse.json({ error: "Invalid area." }, { status: 400 });
  }

  return runSiteCmsRouteAction(request, context!, {
    event: "cms.page_delete.failed",
    pathChangeConflicts: true,
    message: "CMS page delete failed.",
    targetType: "cms-page",
    answer: "CMS page delete failed.",
    meta: {
      areaMask,
      cmsPath: path,
    },
  }, async () => {
    const result = await deleteSitePageDraftRevision(context!.site!.id, {
      areaMask,
      address,
    });

    if (result.deleted) {
      logSiteCmsAuditEvent(PhiCmsAuditEvent.PageDraftDeleted, {
        request,
        siteKey: context!.site!.key,
        area,
        userId: context!.session?.userId ?? null,
        targetType: "cms-page-draft",
        targetId: address.kind === "path" ? address.path : `${address.ownerModuleId}/${address.presetKey}`,
        meta: {
          areaMask,
          cmsPath: address.kind === "path" ? address.path : null,
        },
      });
    }

    return NextResponse.json({
      areaMask,
      path,
      deleted: result.deleted,
    });
  });
}

/**
 * `fields=head` asks a draft read for what the Draft stands on only: `{ revisionId, version,
 * nextNodeSequence, sourcePreset }`, without the tree. Any other value is refused.
 */
function readSiteCmsDraftFields(request: NextRequest) {
  const fields = readSiteCmsRequestSearchParam(request, "fields");
  return fields === null || fields === "head"
    ? { head: fields === "head", invalid: null }
    : { head: false, invalid: NextResponse.json({ error: "fields must be head." }, { status: 400 }) };
}

export async function handleSiteCmsPageDraftRead(request: NextRequest) {
  const { context, error } = await requireSiteReviewApiContext(request);
  if (error) {
    return error;
  }

  const { area, path, ownerModuleId, presetKey } = readSiteCmsTargetParams(request, null);
  const address = resolveCmsPageScopeAddress({ path, ownerModuleId, presetKey });
  if (!area || !address) {
    return NextResponse.json({ error: "area and either path or ownerModuleId plus presetKey must be provided." }, { status: 400 });
  }

  const areaMask = resolveAreaMask(area);
  if (!areaMask) {
    return NextResponse.json({ error: "Invalid area." }, { status: 400 });
  }

  const { head, invalid } = readSiteCmsDraftFields(request);
  if (invalid) {
    return invalid;
  }

  return runSiteCmsRouteAction(request, context!, {
    event: "cms.page_draft_read.failed",
    message: "CMS page draft read failed.",
    targetType: "cms-page-draft-read",
    answer: "CMS page draft read failed.",
    withDetails: true,
    meta: {
      areaMask,
      cmsPath: path,
    },
  }, async () => {
    if (head) {
      const draftHead = await getSiteCurrentPageDraftHead(context!.site!.id, { areaMask, address });
      return draftHead
        ? NextResponse.json(draftHead)
        : NextResponse.json({ error: "CMS page draft not found." }, { status: 404 });
    }

    const draft = await getSiteCurrentPageDraft(context!.site!.id, {
      areaMask,
      address,
    });

    if (!draft) {
      return NextResponse.json({ error: "CMS page draft not found." }, { status: 404 });
    }

    return NextResponse.json({
      areaMask,
      path: draft.tree.page.path,
      revisionId: draft.revisionId,
      version: draft.draft.version,
      nextNodeSequence: draft.draft.nextNodeSequence,
      sourcePreset: draft.tree.sourcePreset,
      page: draft.tree,
    });
  });
}

export async function handleSiteCmsAreaDelete(request: NextRequest) {
  const { context, error } = await requireSiteBuilderApiContext(request);
  if (error) {
    return error;
  }

  const payload = (await readSiteCmsRequestJson(request)) as Record<string, unknown> | null;
  const { area, ownerModuleId, presetKey } = readSiteCmsTargetParams(request, payload);
  const sourcePreset = resolveCmsPresetIdentity({ ownerModuleId, presetKey });
  if (!area || !sourcePreset) {
    return NextResponse.json({ error: "area, ownerModuleId, and presetKey must be provided." }, { status: 400 });
  }

  const areaMask = resolveAreaMask(area);
  if (!areaMask) {
    return NextResponse.json({ error: "Invalid area." }, { status: 400 });
  }

  return runSiteCmsRouteAction(request, context!, {
    event: "cms.area_delete.failed",
    pathChangeConflicts: true,
    message: "CMS area delete failed.",
    targetType: "cms-area",
    answer: "CMS area delete failed.",
    meta: {
      areaMask,
    },
  }, async () => {
    const result = await deleteSiteAreaDraftRevision(context!.site!.id, {
      areaMask,
      sourcePreset,
    });

    if (result.deleted) {
      logSiteCmsAuditEvent(PhiCmsAuditEvent.AreaDraftDeleted, {
        request,
        siteKey: context!.site!.key,
        area,
        userId: context!.session?.userId ?? null,
        targetType: "cms-area-draft",
        targetId: area,
        meta: { areaMask },
      });
    }

    return NextResponse.json({
      areaMask,
      deleted: result.deleted,
    });
  });
}

/**
 * Removes the Site's own Area structure, leaving the shell preset to answer for the Area again. The
 * Area's Module selection stays as it is, published and drafted alike.
 *
 * Separate from the draft delete beside it because the two are different intentions: discarding a draft
 * keeps what is published, and this discards the published shell as well. A caller that wanted only the
 * former and reached this one would take the Site's live chrome with it, so it is a route of its own
 * rather than a flag on that one.
 */
export async function handleSiteCmsAreaOverrideDelete(request: NextRequest) {
  // What is live changes the moment the override goes, so this is a publish (CONTENT.md, Reset).
  const { context, error } = await requireSitePublisherApiContext(request);
  if (error) {
    return error;
  }

  const payload = (await readSiteCmsRequestJson(request)) as Record<string, unknown> | null;
  const { area, ownerModuleId, presetKey } = readSiteCmsTargetParams(request, payload);
  const sourcePreset = resolveCmsPresetIdentity({ ownerModuleId, presetKey });
  if (!area || !sourcePreset) {
    return NextResponse.json({ error: "area, ownerModuleId, and presetKey must be provided." }, { status: 400 });
  }

  const areaMask = resolveAreaMask(area);
  if (!areaMask) {
    return NextResponse.json({ error: "Invalid area." }, { status: 400 });
  }

  return runSiteCmsRouteAction(request, context!, {
    event: "cms.area_override_delete.failed",
    pathChangeConflicts: true,
    message: "CMS area override delete failed.",
    targetType: "cms-area-override",
    answer: "CMS area override delete failed.",
    meta: {
      areaMask,
    },
  }, async () => {
    const result = await deleteSiteAreaOverride(context!.site!.id, {
      areaMask,
      sourcePreset,
    });

    if (result.deleted) {
      logSiteCmsAuditEvent(PhiCmsAuditEvent.AreaOverrideDeleted, {
        request,
        siteKey: context!.site!.key,
        area,
        userId: context!.session?.userId ?? null,
        targetType: "cms-area-override",
        targetId: area,
        meta: { areaMask },
      });
    }

    return NextResponse.json({
      areaMask,
      deleted: result.deleted,
    });
  });
}

/**
 * Takes a Module's Page back to its preset by removing the Site's override (CONTENT.md, Reset).
 *
 * Offered in Revisions only, beside the history it discards. Structure only: content written for the
 * preset's own nodes stays and is shown by the preset. What is live changes at once, so it is the
 * Publisher's act. A Page the Site made has no preset and is answered `400`.
 */
export async function handleSiteCmsPageOverrideDelete(request: NextRequest) {
  const { context, error } = await requireSitePublisherApiContext(request);
  if (error) {
    return error;
  }

  const payload = (await readSiteCmsRequestJson(request)) as Record<string, unknown> | null;
  const { area, ownerModuleId, presetKey } = readSiteCmsTargetParams(request, payload);
  const sourcePreset = resolveCmsPresetIdentity({ ownerModuleId, presetKey });
  if (!area || !sourcePreset) {
    return NextResponse.json(
      { error: "area, ownerModuleId, and presetKey must be provided: only a Module's Page has a preset." },
      { status: 400 },
    );
  }

  const areaMask = resolveAreaMask(area);
  if (!areaMask) {
    return NextResponse.json({ error: "Invalid area." }, { status: 400 });
  }

  return runSiteCmsRouteAction(request, context!, {
    event: "cms.page_override_delete.failed",
    pathChangeConflicts: true,
    message: "CMS page override delete failed.",
    targetType: "cms-page-override",
    answer: "CMS page override delete failed.",
    meta: { areaMask },
  }, async () => {
    const result = await deleteSitePageOverride(context!.site!.id, { areaMask, sourcePreset });
    if (result.deleted) {
      logSiteCmsAuditEvent(PhiCmsAuditEvent.PageOverrideDeleted, {
        request,
        siteKey: context!.site!.key,
        area,
        userId: context!.session?.userId ?? null,
        targetType: "cms-page-override",
        targetId: `${sourcePreset.ownerModuleId}/${sourcePreset.presetKey}`,
        meta: { areaMask, ownerModuleId: sourcePreset.ownerModuleId, presetKey: sourcePreset.presetKey },
      });
    }
    return NextResponse.json({ areaMask, deleted: result.deleted });
  });
}

export async function handleSiteCmsAreaDraftRead(request: NextRequest) {
  const { context, error } = await requireSiteReviewApiContext(request);
  if (error) {
    return error;
  }

  const { area, ownerModuleId, presetKey } = readSiteCmsTargetParams(request, null);
  const sourcePreset = resolveCmsPresetIdentity({ ownerModuleId, presetKey });
  if (!area || !sourcePreset) {
    return NextResponse.json({ error: "area, ownerModuleId, and presetKey must be provided." }, { status: 400 });
  }

  const areaMask = resolveAreaMask(area);
  if (!areaMask) {
    return NextResponse.json({ error: "Invalid area." }, { status: 400 });
  }

  const { head, invalid } = readSiteCmsDraftFields(request);
  if (invalid) {
    return invalid;
  }

  return runSiteCmsRouteAction(request, context!, {
    event: "cms.area_draft_read.failed",
    message: "CMS area draft read failed.",
    targetType: "cms-area-draft-read",
    answer: "CMS area draft read failed.",
    withDetails: true,
    meta: {
      areaMask,
    },
  }, async () => {
    if (head) {
      const draftHead = await getSiteCurrentAreaDraftHead(context!.site!.id, { areaMask, sourcePreset });
      return draftHead
        ? NextResponse.json(draftHead)
        : NextResponse.json({ error: "CMS area draft not found." }, { status: 404 });
    }

    const draft = await getSiteCurrentAreaDraft(context!.site!.id, {
      areaMask,
      sourcePreset,
    });

    if (!draft) {
      return NextResponse.json({ error: "CMS area draft not found." }, { status: 404 });
    }

    return NextResponse.json({
      areaMask,
      revisionId: draft.revisionId,
      version: draft.draft.version,
      nextNodeSequence: draft.draft.nextNodeSequence,
      sourcePreset: draft.preset.sourcePreset,
      preset: draft.preset,
    });
  });
}

/** More Areas than a Site has would be a request nobody needs answered in one go. */
const AREA_STRUCTURES_READ_LIMIT = 16;

/**
 * What several Areas store, in one request: per Area its open structure draft, else its published
 * structure, else nothing -- and beside it the Area's Module selection the same way.
 *
 * The Builder needs this for every Area on every view -- the Modules page edits all of them at once,
 * and the Area switch carries the next Area's Module selection -- and asked for it with a draft read
 * and, where no draft was open, a published read per Area: eleven requests on each Builder view. The
 * answers are the ones those two reads give (`GET /api/site/cms/area/draft`, `GET /api/v1/site/area`),
 * under the draft read's access, which is the stricter of the two. A read: POST only because a list of
 * preset identities does not fit a query string.
 *
 * Body: `{ areas: [{ area, ownerModuleId, presetKey }] }`. Answer:
 * `{ areas: [{ area, draft, published, modules: { draft, published } }] }` in request order. `draft` is
 * shaped like the draft read's answer and `published` like the published read's, `published` null
 * whenever `draft` is not, both null for an Area that stores no structure under that identity.
 * `modules.draft` is shaped like the Module draft read's answer and `modules.published` like the live
 * read's `modules`, by the same rule; the selection is answered whatever identity is named.
 */
export async function handleSiteCmsAreaStructuresRead(request: NextRequest) {
  const { context, error } = await requireSiteReviewApiContext(request);
  if (error) {
    return error;
  }

  const payload = (await readSiteCmsRequestJson(request)) as { areas?: unknown } | null;
  const entries = Array.isArray(payload?.areas) ? payload.areas : null;
  if (!entries || entries.length === 0 || entries.length > AREA_STRUCTURES_READ_LIMIT) {
    return NextResponse.json(
      { error: `areas must list between 1 and ${AREA_STRUCTURES_READ_LIMIT} Areas.` },
      { status: 400 },
    );
  }
  const requests: { area: string; areaMask: number; sourcePreset: { ownerModuleId: string; presetKey: string } }[] = [];
  for (const entry of entries) {
    const value = (entry ?? {}) as Record<string, unknown>;
    const area = typeof value.area === "string" ? value.area.trim().toLowerCase() : "";
    const areaMask = resolveAreaMask(area);
    const sourcePreset = resolveCmsPresetIdentity({
      ownerModuleId: typeof value.ownerModuleId === "string" ? value.ownerModuleId : null,
      presetKey: typeof value.presetKey === "string" ? value.presetKey : null,
    });
    if (!areaMask || !sourcePreset) {
      return NextResponse.json(
        { error: "Every Area needs a known area, an ownerModuleId and a presetKey." },
        { status: 400 },
      );
    }
    requests.push({ area, areaMask, sourcePreset });
  }

  const siteId = context!.site!.id;
  const locale = resolveSiteReadLocale(request);
  return runSiteCmsRouteAction(request, context!, {
    event: "cms.area_structures_read.failed",
    message: "CMS area structures read failed.",
    targetType: "cms-area-structures-read",
    answer: "CMS area structures read failed.",
    withDetails: true,
    meta: {
      areas: requests.map((entry) => entry.area),
    },
  }, async () => {
    const stored = await readSiteStoredAreas(siteId, requests, locale);
    const areas = requests.map(({ area, areaMask }, index) => {
      const { structure, modules } = stored[index]!;
      return {
        area,
        draft: structure.draft
          ? {
              areaMask,
              revisionId: structure.draft.revisionId,
              version: structure.draft.draft.version,
              nextNodeSequence: structure.draft.draft.nextNodeSequence,
              sourcePreset: structure.draft.preset.sourcePreset,
              preset: structure.draft.preset,
            }
          : null,
        published: structure.published
          ? { areaMask, sourcePreset: structure.published.sourcePreset, preset: structure.published }
          : null,
        modules: {
          draft: modules.draft
            ? {
                areaMask,
                revisionId: modules.draft.revisionId,
                version: modules.draft.draft.version,
                nextNodeSequence: modules.draft.draft.nextNodeSequence,
                config: modules.draft.config,
              }
            : null,
          published: modules.published,
        },
      };
    });
    return NextResponse.json({ areas });
  });
}

export async function handleSiteCmsPagePublish(request: NextRequest) {
  const { context, error } = await requireSitePublisherApiContext(request);
  if (error) {
    return error;
  }

  const payload = (await readSiteCmsRequestJson(request)) as Record<string, unknown> | null;
  const { area, path, ownerModuleId, presetKey } = readSiteCmsTargetParams(request, payload);
  const address = resolveCmsPageScopeAddress({ path, ownerModuleId, presetKey });
  if (!area || !address) {
    return NextResponse.json({ error: "area and either path or ownerModuleId plus presetKey must be provided." }, { status: 400 });
  }

  const { revisionId, invalid } = readSiteCmsPublishRevision(request, payload);
  if (invalid) {
    return invalid;
  }
  const areaMask = resolveAreaMask(area);
  if (!areaMask) {
    return NextResponse.json({ error: "Invalid area." }, { status: 400 });
  }

  const locale = resolveSiteReadLocale(request);

  return runSiteCmsRouteAction(request, context!, {
    event: "cms.page_publish.failed",
    pathChangeConflicts: true,
    message: "CMS page publish failed.",
    targetType: "cms-page-publish",
    answer: "CMS page publish failed.",
    withDetails: true,
    meta: {
      areaMask,
      cmsPath: path,
      locale,
      revisionId,
    },
  }, async () => {
    const result = await publishSitePageRevision(context!.site!.id, {
      areaMask,
      address,
      revisionId,
      checkReferences: true,
    });

    logSiteCmsAuditEvent(PhiCmsAuditEvent.PagePublished, {
      request,
      siteKey: context!.site!.key,
      area,
      userId: context!.session?.userId ?? null,
      targetType: "cms-page",
      targetId: path,
      meta: {
        areaMask,
        cmsPath: path,
        locale,
        revisionId: result.revisionId,
        /*
         * The rename is audited here rather than where it was requested, because this is where the
         * address actually changes: a pending path that is never published never moved anything.
         */
        ...(result.moved ? { movedFrom: result.moved.movedFrom, movedTo: result.moved.movedTo } : {}),
      },
    });

    return NextResponse.json({ revisionId: result.revisionId });
  });
}

export async function handleSiteCmsAreaPublish(request: NextRequest) {
  const { context, error } = await requireSitePublisherApiContext(request);
  if (error) {
    return error;
  }

  const payload = (await readSiteCmsRequestJson(request)) as Record<string, unknown> | null;
  const { area, ownerModuleId, presetKey } = readSiteCmsTargetParams(request, payload);
  const sourcePreset = resolveCmsPresetIdentity({ ownerModuleId, presetKey });
  if (!area || !sourcePreset) {
    return NextResponse.json({ error: "area, ownerModuleId, and presetKey must be provided." }, { status: 400 });
  }

  const { revisionId, invalid } = readSiteCmsPublishRevision(request, payload);
  if (invalid) {
    return invalid;
  }
  const areaMask = resolveAreaMask(area);
  if (!areaMask) {
    return NextResponse.json({ error: "Invalid area." }, { status: 400 });
  }

  const locale = resolveSiteReadLocale(request);

  return runSiteCmsRouteAction(request, context!, {
    event: "cms.area_publish.failed",
    message: "CMS area publish failed.",
    targetType: "cms-area-publish",
    answer: "CMS area publish failed.",
    withDetails: true,
    meta: {
      areaMask,
      locale,
      revisionId,
    },
  }, async () => {
    const result = await publishSiteAreaRevision(context!.site!.id, { areaMask, sourcePreset, revisionId });

    logSiteCmsAuditEvent(PhiCmsAuditEvent.AreaPublished, {
      request,
      siteKey: context!.site!.key,
      area,
      userId: context!.session?.userId ?? null,
      targetType: "cms-area",
      targetId: area,
      meta: {
        areaMask,
        locale,
        revisionId: result.revisionId,
      },
    });

    return NextResponse.json({ revisionId: result.revisionId });
  });
}
