import "server-only";

import type { SiteWidgetContentPlace } from "@/db/site-widget-content";
import { getPool } from "@/lib/db";
import { isPhiRecord } from "@/lib/helpers/record";

/* Where the Editor's lists say a Widget's content is shown (`site_content.meta.place`). */

/** A stored place with the address of its Page as it is now. */
export type SiteWidgetContentPlaceView =
  | (Extract<SiteWidgetContentPlace, { scope: "page" }> & { path: string | null })
  | Extract<SiteWidgetContentPlace, { scope: "area" }>;

/** The place a content row's `meta` states; `null` where it states none. */
export function readStoredSiteWidgetContentPlace(meta: unknown): SiteWidgetContentPlace | null {
  const record = isPhiRecord(meta) && isPhiRecord(meta.place) ? meta.place : null;
  if (!record || typeof record.area !== "string") return null;
  if (record.scope === "area") return { scope: "area", area: record.area };
  if (record.scope !== "page") return null;
  const text = (value: unknown) => (typeof value === "string" && value ? value : null);
  return {
    scope: "page",
    area: record.area,
    pageScopeId: typeof record.pageScopeId === "number" ? record.pageScopeId : null,
    ownerModuleId: text(record.ownerModuleId),
    presetKey: text(record.presetKey),
  };
}

/** The places of several rows' `meta`, in order, with one read of the Page scopes they name. */
export async function readSiteWidgetContentPlaces(
  siteId: number,
  metas: readonly unknown[],
): Promise<(SiteWidgetContentPlaceView | null)[]> {
  const places = metas.map(readStoredSiteWidgetContentPlace);
  const scopeIds = [...new Set(places.flatMap((place) =>
    place?.scope === "page" && place.pageScopeId != null ? [place.pageScopeId] : []))];
  const paths = new Map(scopeIds.length === 0 ? [] : (await getPool().query<{ id: number; path: string | null }>(
    `SELECT id, path FROM phis.site_page_scopes WHERE site_id = $1 AND id = ANY($2::int[])`,
    [siteId, scopeIds],
  )).rows.map((row) => [row.id, row.path]));
  return places.map((place) => place?.scope === "page"
    ? { ...place, path: place.pageScopeId == null ? null : paths.get(place.pageScopeId) ?? null }
    : place);
}
