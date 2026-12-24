import "server-only";

import { NextResponse } from "next/server";

import { isPhisSecretInstanceError } from "@phis/contracts/addon";

import type { PhisSecretInstanceScope, PhisSecretInstanceWriteResult } from "@/db/server-secret-instances.mts";
import { getPhisAddonInstalledManifest } from "@/lib/addons/installed";
import { readPhiBoundedBody } from "@/lib/helpers/request";
import { schedulePhisAddonEventDelivery } from "@/lib/addons/event-trigger";
import type { SiteAdminApiGuardedContext } from "@/lib/guards/site-admin-api";
import { logRuntimeEvent } from "@/lib/log";
import { PhiSecretKeyRotationRequiredError } from "@/lib/secrets/crypto";
import {
  listPhisSecretInstanceListenersOf,
  phisSecretInstanceError,
  phisSecretInstanceErrorStatus,
  phisSecretInstanceManifestsOf,
} from "@/lib/secrets/instances";

/**
 * The admin routes of secret instances (`/api/site/admin/secrets/...`), around the Core functions in
 * `src/db/server-secret-instances.mts` that decide everything.
 *
 * These routes carry credentials in their request bodies, so they hold to three rules the other admin
 * routes do not need. Every answer is `Cache-Control: no-store`. A body is read here and nowhere else, and
 * a body that is not JSON is refused with fixed text -- a JSON parser's own message quotes the input. And
 * no failure is logged or answered with its own message: a refusal (`PhisSecretInstanceError`) carries
 * fixed text by construction, and anything else is logged by its name alone and answered as a fixed 500,
 * so neither a log line nor an error report can hold what an operator typed.
 */

const NO_STORE = { "Cache-Control": "no-store" } as const;

/** The largest body a create or replace is read from: eight fields of 16 KiB, with room for JSON. */
const BODY_MAX_BYTES = 256 * 1024;

/** The Site, the actor and the installation, as the Core functions take them. */
export function phisSecretInstanceScopeOf(context: SiteAdminApiGuardedContext): PhisSecretInstanceScope {
  const entries = getPhisAddonInstalledManifest();
  return {
    site: { id: context.site.id, key: context.site.key },
    actor: {
      kind: "user",
      userId: context.session.userId,
      subject: { roleClaims: context.siteRole.roleClaims, levelClaims: context.siteRole.levelClaims },
    },
    manifests: phisSecretInstanceManifestsOf(entries),
    listeners: listPhisSecretInstanceListenersOf(entries),
  };
}

/** The JSON body of a write, or a refusal that says nothing of what was sent. */
export async function readPhisSecretInstanceBody(request: Request): Promise<unknown> {
  let bytes: Uint8Array | null;
  try {
    bytes = await readPhiBoundedBody(request, BODY_MAX_BYTES);
  } catch {
    throw phisSecretInstanceError("invalid", "The request body could not be read.");
  }
  if (!bytes) {
    throw phisSecretInstanceError("invalid", `The request body is larger than ${BODY_MAX_BYTES} bytes.`);
  }
  const text = new TextDecoder().decode(bytes);
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw phisSecretInstanceError("invalid", "The request body is not JSON.");
  }
}

/** A JSON answer that no cache keeps. */
export function phisSecretInstanceJson(value: unknown, status = 200) {
  return NextResponse.json(value, { status, headers: NO_STORE });
}

/**
 * Runs one route's work and answers it: the value, or the refusal as its status with its fixed text.
 * A write that owes an event schedules its delivery after the commit.
 */
export async function answerPhisSecretInstanceRoute(
  siteId: number,
  work: () => Promise<PhisSecretInstanceWriteResult<unknown> | { value: unknown; announced?: undefined }>,
  status = 200,
) {
  try {
    const result = await work();
    if (result.announced) schedulePhisAddonEventDelivery(siteId);
    return phisSecretInstanceJson(result.value, status);
  } catch (error) {
    if (isPhisSecretInstanceError(error)) {
      return phisSecretInstanceJson({ error: error.message, code: error.code }, phisSecretInstanceErrorStatus(error.code));
    }
    if (error instanceof PhiSecretKeyRotationRequiredError) {
      return phisSecretInstanceJson({ error: error.message, code: "unreadable" }, 503);
    }
    logRuntimeEvent("error", "secret-instance.route_failed", {
      message: "A secret instance route failed; the cause is not logged, since it may concern the values sent.",
      meta: {
        errorName: error instanceof Error ? error.name : typeof error,
        // A database error's SQLSTATE says which rule refused, and nothing of the values.
        sqlState: typeof (error as { code?: unknown })?.code === "string" && /^[0-9A-Z]{5}$/u.test((error as { code: string }).code)
          ? (error as { code: string }).code : null,
      },
    });
    return phisSecretInstanceJson({ error: "The secret instance could not be processed.", code: "unreadable" }, 500);
  }
}
