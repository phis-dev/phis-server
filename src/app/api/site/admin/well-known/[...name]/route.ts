import { NextRequest, NextResponse } from "next/server";

import {
  PHIS_SITE_WELL_KNOWN_MAX_BYTES,
  PhisSiteWellKnownError,
  removePhisSiteWellKnownFileWithDb,
  setPhisSiteWellKnownFileWithDb,
  type PhisSiteWellKnownErrorCode,
} from "@/db/site-well-known.mts";
import { getPool } from "@/lib/db";
import { requireSiteMaintainerApiContext } from "@/lib/guards/site-admin-api";
import { isPhiRecord } from "@/lib/helpers/record";
import { readPhiBoundedJson } from "@/lib/helpers/request";
import { logRuntimeEvent } from "@/lib/log";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ name: string[] }> };

/** The largest file as base64, and room for the field names around it. */
const BODY_MAX_BYTES = Math.ceil(PHIS_SITE_WELL_KNOWN_MAX_BYTES / 3) * 4 + 1024;

const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/u;

const ERROR_STATUS: Partial<Record<PhisSiteWellKnownErrorCode, number>> = {
  file_too_large: 413,
  too_many_files: 409,
};

function refuse(code: string, message: string, status = 400) {
  return NextResponse.json({ error: message, code }, { status });
}

/** `{ contentBase64, contentType? }` and nothing else. */
function readBody(value: unknown) {
  if (!isPhiRecord(value)) return null;
  const { contentBase64, contentType, ...rest } = value;
  if (
    Object.keys(rest).length > 0
    || typeof contentBase64 !== "string"
    || (contentType !== undefined && typeof contentType !== "string")
    || contentBase64.length % 4 !== 0
    || !BASE64.test(contentBase64)
  ) {
    return null;
  }
  return { content: Buffer.from(contentBase64, "base64"), contentType };
}

/** Creates or replaces one `.well-known` file of the Site. A Maintainer or Admin of the Site. */
export async function PUT(request: NextRequest, { params }: Params) {
  const { context, error } = await requireSiteMaintainerApiContext(request);
  if (error) return error;

  const read = await readPhiBoundedJson(request, BODY_MAX_BYTES);
  if (read.tooLarge) return refuse("file_too_large", `A file is at most ${PHIS_SITE_WELL_KNOWN_MAX_BYTES} bytes.`, 413);
  const body = readBody(read.value);
  if (!body) return refuse("invalid_body", "The body is { contentBase64, contentType? }.");

  try {
    const { file, created, sha256 } = await setPhisSiteWellKnownFileWithDb(getPool(), {
      siteId: context.site.id,
      name: (await params).name.join("/"),
      content: body.content,
      contentType: body.contentType,
    });
    // At `warn`: these files prove control of the domain, and the operator should see each change.
    logRuntimeEvent("warn", "site.well_known.set", {
      area: "admin",
      message: `/.well-known/${file.name} ${created ? "created" : "replaced"}.`,
      siteKey: context.site.key,
      userId: context.session.userId,
      meta: { name: file.name, contentType: file.contentType, bytes: file.bytes, sha256, created },
    });
    return NextResponse.json({ file }, { status: created ? 201 : 200 });
  } catch (failure) {
    if (!(failure instanceof PhisSiteWellKnownError)) throw failure;
    return refuse(failure.code, failure.message, ERROR_STATUS[failure.code]);
  }
}

/** Removes one `.well-known` file of the Site. A Maintainer or Admin of the Site. */
export async function DELETE(request: NextRequest, { params }: Params) {
  const { context, error } = await requireSiteMaintainerApiContext(request);
  if (error) return error;

  const file = await removePhisSiteWellKnownFileWithDb(getPool(), context.site.id, (await params).name.join("/"));
  if (!file) return refuse("not_found", "There is no such file.", 404);
  logRuntimeEvent("warn", "site.well_known.removed", {
    area: "admin",
    message: `/.well-known/${file.name} removed.`,
    siteKey: context.site.key,
    userId: context.session.userId,
    meta: { name: file.name, contentType: file.contentType, bytes: file.bytes },
  });
  return NextResponse.json({ file });
}
