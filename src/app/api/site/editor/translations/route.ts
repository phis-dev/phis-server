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
  exportPhiTranslations,
  importPhiTranslations,
  PhiTranslationImportRefusal,
  readPhiTranslationExchangeValue,
  readPhiTranslationStatus,
} from "@/db/translations-exchange.mts";
import {
  requireSiteAuthorApiContext,
  requireSitePublisherApiContext,
  requireSiteReviewApiContext,
} from "@/lib/guards/site-admin-api";
import { getPool } from "@/lib/db";
import {
  filterSiteTranslationTargetLocales,
  resolvePhiLocaleCapability,
  resolveSiteLocale,
} from "@/lib/locale";
import { logRuntimeEvent } from "@/lib/log";
import {
  normalizeString,
  parsePhiPagination,
  readPhiBoundedJson,
  refusePhiBodyTooLarge,
  parseStrictPositiveInt,
} from "@/lib/helpers/request";
import { toPhiRecord } from "@/lib/helpers/record";

export const dynamic = "force-dynamic";

/** A translator's file of a whole Site in one locale (`PhiTranslationExchangeInput`). */
const TRANSLATIONS_BODY_MAX_BYTES = 32 * 1024 * 1024;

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

/** `view=status` (`PhiTranslationStatus`) and `view=exchange&locale=&missingOnly=1` (`PhiTranslationExchangeFile`). */
async function answerExchangeView(siteKey: string, view: string, searchParams: URLSearchParams) {
  if (view === "status") {
    return NextResponse.json(await readPhiTranslationStatus(getPool(), { siteKey }));
  }
  const missingOnly = searchParams.get("missingOnly");
  if (view !== "exchange" || (missingOnly !== null && missingOnly !== "0" && missingOnly !== "1")) {
    return NextResponse.json({ error: "view is status or exchange, and missingOnly 0 or 1." }, { status: 400 });
  }
  const locale = resolvePhiLocaleCapability(searchParams.get("locale") ?? "")?.locale;
  if (!locale) {
    return NextResponse.json({ error: "Unsupported locale." }, { status: 400 });
  }
  return NextResponse.json(await exportPhiTranslations(getPool(), { siteKey, locale, missing: missingOnly === "1" }));
}

/**
 * `PhiTranslationExchangeInput`: a translator's file written into the Site's store, which is live at once. A
 * file that is none is 400, as is one with more than `PHI_SITE_TRANSLATION_BULK_LIMIT` translated entries (an
 * entry with `translation: null` is skipped and not counted); one refused as a whole -- another store, a locale
 * the Site does not offer, an entry `add` cannot create -- is 409 with nothing written.
 */
async function importExchangeFile(siteKey: string, userId: number | null, body: Record<string, unknown>) {
  const options = { add: false, overwrite: false, replaceSource: false, dryRun: false };
  for (const name of Object.keys(options) as Array<keyof typeof options>) {
    const value = body[name];
    if (value === undefined) continue;
    if (typeof value !== "boolean") {
      return NextResponse.json({ error: `${name} must be true or false.` }, { status: 400 });
    }
    options[name] = value;
  }
  let file;
  try {
    file = readPhiTranslationExchangeValue(body.file, options);
    if (!resolvePhiLocaleCapability(file.locale)) throw new Error(`Unsupported locale ${file.locale}.`);
  } catch (error) {
    return NextResponse.json({ error: error instanceof Error ? error.message : String(error) }, { status: 400 });
  }
  // The limit of `action: "translations"` beside this; `phis translations import` takes a file of any length.
  if (file.entries.filter((entry) => entry.translation !== null).length > PHI_SITE_TRANSLATION_BULK_LIMIT) {
    return NextResponse.json(
      { error: `file holds at most ${PHI_SITE_TRANSLATION_BULK_LIMIT} translated entries per call.` },
      { status: 400 },
    );
  }
  try {
    const result = await importPhiTranslations(getPool(), file, { siteKey, ...options });
    logRuntimeEvent("info", "site.editor.translations.imported", {
      area: "editor",
      message: "A translation file was imported.",
      siteKey,
      userId,
      meta: { locale: result.locale, dryRun: result.dryRun, ...result.counts },
    });
    return NextResponse.json(result);
  } catch (error) {
    if (!(error instanceof PhiTranslationImportRefusal)) throw error;
    return NextResponse.json({ error: error.message }, { status: 409 });
  }
}

export async function GET(request: NextRequest) {
  const { context, error } = await requireSiteAuthorApiContext(request);
  if (error) {
    return error;
  }

  const site = context.site;

  const { searchParams } = new URL(request.url);
  const view = searchParams.get("view");
  if (view !== null) {
    return answerExchangeView(site.key, view, searchParams);
  }

  const config = await getSiteRuntimeConfig(site.id);
  if (!config) {
    return NextResponse.json({ error: "Site not found." }, { status: 404 });
  }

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

  const read = await readPhiBoundedJson(request, TRANSLATIONS_BODY_MAX_BYTES);
  if (read.tooLarge) {
    return refusePhiBodyTooLarge("The translation file is too large.");
  }
  const body = toPhiRecord(read.value);
  const action = normalizeString(body.action);
  const availableCodes = new Set(
    filterSiteTranslationTargetLocales(site.sourceLocale, config.availableLocales)
      .map((option) => option.code),
  );

  if (action === "exchange") {
    return importExchangeFile(site.key, context.session?.userId ?? null, body);
  }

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
