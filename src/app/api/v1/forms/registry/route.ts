import { NextResponse } from "next/server";

import { createJsonResponse } from "@/lib/api-response";
import {
  getPublishedFormDefinitionBySiteIdAndFormId,
  listPublishedFormDefinitionsBySiteId,
} from "@/db/form-definitions";
import { requirePhisSiteRequest } from "@/lib/api-v1-site-request";

export async function GET(request: Request) {
  const { site, error } = await requirePhisSiteRequest(request);
  if (error) return error;

  const { searchParams } = new URL(request.url);
  const form = searchParams.get("form")?.trim().toLowerCase() ?? "";

  if (form) {
    const definition = await getPublishedFormDefinitionBySiteIdAndFormId(site.id, form);
    if (!definition) {
      return NextResponse.json({ error: "Form not found." }, { status: 404 });
    }

    return createJsonResponse(request, {
      form: definition,
    });
  }

  const forms = await listPublishedFormDefinitionsBySiteId(site.id);
  return createJsonResponse(request, {
    forms,
  });
}
