import { NextRequest, NextResponse } from "next/server";

import { getSiteRuntimeConfig } from "@/db/sites";
import {
  deleteSiteExternalTranslationUnit,
  deleteSiteTranslation,
  deleteSiteTranslations,
  listSiteTranslationContexts,
  listSiteTranslationEditorRows,
  type SiteTranslationEditorStatus,
  upsertSiteTranslationForSite,
  PHI_SITE_TRANSLATION_BULK_LIMIT,
  upsertSiteTranslationsForSite,
} from "@/db/translations";
import {
  requireSiteAuthorApiContext,
  requireSitePublisherApiContext,
  requireSiteReviewApiContext,
} from "@/lib/guards/site-admin-api";
import {
  filterSiteTranslationTargetLocales,
  resolvePhiLocaleCapability,
  resolveSiteLocale,
} from "@/lib/locale";
import { logRuntimeEvent } from "@/lib/log";
import {
  normalizeString,
  parsePhiPagination,
  readRequestBody,
  parseStrictPositiveInt,
} from "@/lib/helpers/request";

export const dynamic = "force-dynamic";

const TRANSLATION_EDITOR_STATUSES = new Set<SiteTranslationEditorStatus>([
  "all",
  "missing",
  "translated",
]);

function normalizePositiveInt(value: unknown) {
  return parseStrictPositiveInt(value) ?? 0;
}

function normalizeStatus(value: string | null): SiteTranslationEditorStatus {
  const normalized = value?.trim().toLowerCase() ?? "";
  return TRANSLATION_EDITOR_STATUSES.has(normalized as SiteTranslationEditorStatus)
    ? (normalized as SiteTranslationEditorStatus)
    : "all";
}

function resolveWritableLocale(input: unknown, availableCodes: Set<string>) {
  const requestedLocale = normalizeString(input);
  const locale = resolvePhiLocaleCapability(requestedLocale)?.locale ?? "";
  return locale && availableCodes.has(locale) ? locale : "";
}

export async function GET(request: NextRequest) {
  const { context, error } = await requireSiteAuthorApiContext(request);
  if (error) {
    return error;
  }

  const site = context.site;

  const config = await getSiteRuntimeConfig(site.id);
  if (!config) {
    return NextResponse.json({ error: "Site not found." }, { status: 404 });
  }

  const { searchParams } = new URL(request.url);
  const requestedLocale = searchParams.get("locale");
  const targetLocales = filterSiteTranslationTargetLocales(site.sourceLocale, config.availableLocales);
  const resolvedLocale = targetLocales.length > 0
    ? resolveSiteLocale({
        requestedLocale,
        defaultLocale: config.defaultLocale,
        availableLocales: targetLocales.map((option) => option.code),
      })
    : null;
  const { page, pageSize } = parsePhiPagination(searchParams);
  const contextFilter = searchParams.get("ctx")?.trim() ?? searchParams.get("context")?.trim() ?? "";
  const search = searchParams.get("search")?.trim() ?? "";
  const status = normalizeStatus(searchParams.get("status"));
  // Counting the contexts reads every message of the Site, so it is done for the caller that shows them.
  const withContexts = searchParams.get("contexts") === "1";

  const [contexts, translations] = await Promise.all([
    withContexts ? listSiteTranslationContexts(site.id) : undefined,
    resolvedLocale
      ? listSiteTranslationEditorRows({
          siteId: site.id,
          locale: resolvedLocale.locale,
          page,
          pageSize,
          context: contextFilter,
          search,
          status,
          sort: { key: searchParams.get("sortKey")?.trim() ?? null, order: searchParams.get("sortOrder")?.trim().toLowerCase() ?? null },
        })
      : Promise.resolve({ rows: [], total: 0, page, pageSize }),
  ]);

  return NextResponse.json({
    site: {
      availableLocales: targetLocales,
    },
    selectedLocale: resolvedLocale?.locale ?? null,
    ...(contexts ? { contexts } : {}),
    translations,
  });
}

/*
 * A Site translation is live the moment it is written: no draft stands between the row and the reader. So
 * writing one is a publish, and the Publisher's (CONTENT.md, Rights); reading them stays with everyone
 * who edits content.
 */
export async function PATCH(request: NextRequest) {
  const { context, error } = await requireSitePublisherApiContext(request);
  if (error) {
    return error;
  }

  const site = context.site;

  const config = await getSiteRuntimeConfig(site.id);
  if (!config) {
    return NextResponse.json({ error: "Site not found." }, { status: 404 });
  }

  const body = await readRequestBody(request);
  const action = normalizeString(body.action);
  const availableCodes = new Set(
    filterSiteTranslationTargetLocales(site.sourceLocale, config.availableLocales)
      .map((option) => option.code),
  );

  if (action === "translation") {
    const msgId = normalizePositiveInt(body.msgId);
    const locale = resolveWritableLocale(body.locale, availableCodes);
    const translation = normalizeString(body.translation);

    if (!locale) {
      return NextResponse.json({ error: "Unsupported locale." }, { status: 400 });
    }
    if (!Number.isInteger(msgId) || msgId <= 0 || !translation) {
      return NextResponse.json({ error: "A valid message id and translation are required." }, { status: 400 });
    }

    const updated = await upsertSiteTranslationForSite({
      siteId: site.id,
      msgId,
      locale,
      translation,
    });
    if (!updated) {
      return NextResponse.json({ error: "Translation source not found." }, { status: 404 });
    }

    logRuntimeEvent("info", "site.editor.translation.upserted", {
      area: "editor",
      message: "Site translation upserted.",
      siteKey: site.key,
      userId: context.session?.userId ?? null,
      meta: { msgId, locale },
    });

    return NextResponse.json({ updatedCount: 1 });
  }

  if (action === "translations") {
    const rows = Array.isArray(body.rows) ? body.rows : [];
    if (rows.length > PHI_SITE_TRANSLATION_BULK_LIMIT) {
      return NextResponse.json(
        { error: `rows holds at most ${PHI_SITE_TRANSLATION_BULK_LIMIT} translations per call.` },
        { status: 400 },
      );
    }
    const writes: { msgId: number; locale: string; translation: string }[] = [];
    for (const row of rows) {
      if (!row || typeof row !== "object" || Array.isArray(row)) {
        continue;
      }

      const record = row as Record<string, unknown>;
      const msgId = normalizePositiveInt(record.msgId);
      const locale = resolveWritableLocale(record.locale, availableCodes);
      const translation = normalizeString(record.translation);
      if (!Number.isInteger(msgId) || msgId <= 0 || !locale || !translation) {
        continue;
      }
      writes.push({ msgId, locale, translation });
    }
    // One statement for the page, where it used to be one round trip per row.
    const updatedCount = await upsertSiteTranslationsForSite(site.id, writes);

    logRuntimeEvent("info", "site.editor.translations.upserted", {
      area: "editor",
      message: "Site translations upserted.",
      siteKey: site.key,
      userId: context.session?.userId ?? null,
      meta: { updatedCount },
    });

    return NextResponse.json({ updatedCount });
  }

  return NextResponse.json({ error: "Unsupported translation editor action." }, { status: 400 });
}

export async function DELETE(request: NextRequest) {
  const { searchParams } = new URL(request.url);
  const scope = searchParams.get("scope")?.trim().toLowerCase() ?? "";
  const { context, error } = scope === "external-unit"
    ? await requireSiteReviewApiContext(request)
    : await requireSitePublisherApiContext(request);
  if (error) {
    return error;
  }

  const site = context.site;

  const config = await getSiteRuntimeConfig(site.id);
  if (!config) {
    return NextResponse.json({ error: "Site not found." }, { status: 404 });
  }

  const msgId = parseStrictPositiveInt(searchParams.get("msgId")) ?? 0;

  if (scope === "external-unit") {
    const result = await deleteSiteExternalTranslationUnit({ siteId: site.id, msgId });
    if (!result.deleted) {
      const status = result.reason === "content_reference" ? 409 : 404;
      return NextResponse.json({ error: result.reason }, { status });
    }

    logRuntimeEvent("warn", "site.editor.translation.external_unit.deleted", {
      area: "editor",
      message: "External Site translation unit deleted.",
      siteKey: site.key,
      userId: context.session?.userId ?? null,
      meta: { msgId },
    });
    return NextResponse.json({ deletedCount: 1 });
  }

  const availableCodes = new Set(
    filterSiteTranslationTargetLocales(site.sourceLocale, config.availableLocales)
      .map((option) => option.code),
  );
  // Several variants in one call, each named `msgId:locale`; one that cannot be deleted does not hold back the rest.
  const identities = searchParams.getAll("id");
  if (identities.length > 0) {
    if (identities.length > PHI_SITE_TRANSLATION_BULK_LIMIT) {
      return NextResponse.json(
        { error: `id names at most ${PHI_SITE_TRANSLATION_BULK_LIMIT} translations per call.` },
        { status: 400 },
      );
    }
    const selected = identities.map((identity) => {
      const [msgIdValue = "", requestedLocale = ""] = identity.split(":", 2);
      return {
        identity,
        msgId: normalizePositiveInt(msgIdValue),
        locale: resolveWritableLocale(requestedLocale, availableCodes),
      };
    });
    const rows = selected.filter((row) => row.msgId && row.locale);
    const deleted = rows.length > 0 ? await deleteSiteTranslations({ siteId: site.id, rows }) : [];
    const deletedKeys = new Set(deleted.map((row) => `${row.msgId}:${row.locale}`));
    const failedIds = selected
      .filter((row) => !deletedKeys.has(`${row.msgId}:${row.locale}`))
      .map((row) => row.identity);

    logRuntimeEvent("info", "site.editor.translations.selected.deleted", {
      area: "editor",
      message: "Selected site translations deleted.",
      siteKey: site.key,
      userId: context.session?.userId ?? null,
      meta: { deletedCount: deleted.length, selectedCount: identities.length },
    });

    return NextResponse.json({ deletedCount: deleted.length, failedIds });
  }

  const locale = resolveWritableLocale(searchParams.get("locale"), availableCodes);

  if (!locale) {
    return NextResponse.json({ error: "Unsupported locale." }, { status: 400 });
  }
  if (!Number.isInteger(msgId) || msgId <= 0) {
    return NextResponse.json({ error: "A valid message id is required." }, { status: 400 });
  }

  const deleted = await deleteSiteTranslation({
    siteId: site.id,
    msgId,
    locale,
  });
  if (!deleted) {
    return NextResponse.json({ error: "Translation not found." }, { status: 404 });
  }

  logRuntimeEvent("info", "site.editor.translation.deleted", {
    area: "editor",
    message: "Site translation deleted.",
    siteKey: site.key,
    userId: context.session?.userId ?? null,
    meta: { msgId, locale },
  });

  return NextResponse.json({ deletedCount: 1 });
}
