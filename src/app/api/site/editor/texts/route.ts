import { NextResponse, type NextRequest } from "next/server";

import {
  listSiteTexts,
  SITE_TEXT_SORT_KEYS,
  SITE_TEXT_STATES,
  type SiteTextSortKey,
  type SiteTextState,
} from "@/db/site-texts";
import { isPhisCmsAreaKey } from "@/lib/constants/cms-areas";
import { requireSiteReviewApiContext } from "@/lib/guards/site-admin-api";
import { parsePhiPagination } from "@/lib/helpers/request";

export const dynamic = "force-dynamic";

/**
 * Every Widget text of the Site, for the Editor's Texts list (CONTENT.md):
 * `?state=&area=&search=&page=&pageSize=&sortKey=&sortOrder=`, answering `{ rows, total, page, pageSize }`.
 */
export async function GET(request: NextRequest) {
  const { context, error } = await requireSiteReviewApiContext(request);
  if (error) {
    return error;
  }

  const { searchParams } = new URL(request.url);
  const read = (name: string) => searchParams.get(name)?.trim() || null;
  const state = read("state");
  const area = read("area");
  const sortKey = read("sortKey");
  const sortOrder = read("sortOrder");
  if (state && !(SITE_TEXT_STATES as readonly string[]).includes(state)) {
    return NextResponse.json({ error: "state must be published, draft, submitted or withdrawn." }, { status: 400 });
  }
  if (area && !isPhisCmsAreaKey(area)) {
    return NextResponse.json({ error: "area must be a CMS area key." }, { status: 400 });
  }
  if (sortKey && !(SITE_TEXT_SORT_KEYS as readonly string[]).includes(sortKey)) {
    return NextResponse.json({ error: `sortKey must be one of ${SITE_TEXT_SORT_KEYS.join(", ")}.` }, { status: 400 });
  }
  if (sortOrder && sortOrder !== "ascend" && sortOrder !== "descend") {
    return NextResponse.json({ error: "sortOrder must be ascend or descend." }, { status: 400 });
  }

  return NextResponse.json(await listSiteTexts({
    siteId: context.site.id,
    state: state as SiteTextState | null,
    area,
    search: read("search") ?? "",
    ...parsePhiPagination(searchParams),
    sortKey: sortKey as SiteTextSortKey | null,
    sortOrder: sortOrder as "ascend" | "descend" | null,
  }));
}
