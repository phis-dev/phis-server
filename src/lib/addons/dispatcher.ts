import "server-only";
import { PhisAddonInstallationFlag } from "@phis/contracts/addon";

import { randomUUID } from "node:crypto";

import type { NextRequest } from "next/server";
import { NextResponse } from "next/server";

import {
  getSessionFromRequest,
  touchSession } from "@/db/user-sessions";
import { getPhisAddonInstalledManifest, isPhisAddonRuntimeManifestCurrent, readPhisAddonServability } from "@/lib/addons/installed";
import { verifyPhisAddonRegistryState } from "@/lib/addons/registry-state";
import {
  type PhisAddonApiRouteDescriptor,
  type PhisAddonHandler,
  type PhisAddonHookDescriptor,
  type PhisAddonHttpMethod,
  type PhisAddonManifestV1,
  type PhisAddonRequestContext } from "@/lib/addons/contract";
import { buildPhisAddonCapabilities } from "@/lib/addons/capabilities";
import { PhisAddonAssetError } from "@/lib/addons/assets-capability";
import {
  PHIS_ADDON_HOOK_ATTEMPT_LEASE_GRACE_MS,
  type PhisAddonHookClaim,
  verifyPhisAddonHookDelivery,
} from "@/lib/addons/hook-verification";
import {
  releasePhisAddonHookDelivery,
  renewPhisAddonHookDeliveryAttempt,
  settlePhisAddonHookDeliveryAttempt,
} from "@/db/addon-hook-deliveries";
import {
  } from "@/lib/addons/manifest";
import {
  guardApiV1,
  guardPhiTransportHook,
  guardPhiTransportKey,
  guardPhiTransportRequest,
  isPhiSiteOwnServerCall,
  isPhiTransportRequest,
} from "@/lib/api-v1-guard";
import { decidePhisAreaAdmission, phisActingSubjectWithLadder, phisOwnLadderOf } from "@/lib/addons/levels-capability";
import { getEffectiveUserSiteAuthorization } from "@/db/user-site-memberships";
import { isPhiCmsStaffAreaKey } from "@phis/contracts/cms";
import { createLogger } from "@/lib/log";
import { readPhiBoundedBody, refusePhiBodyTooLarge } from "@/lib/helpers/request";
import { getPhisConfigSync } from "@/lib/config";
import { resolvePhiSiteSourceLocale } from "@/lib/config-core";
import { resolveRequestLocale, resolveSiteLocale } from "@/lib/locale";
import { readPhiEmailProofVisitorAddress } from "@/lib/email-proofs/visitor";
import { getOperatorSessionFromRequest } from "@/lib/operator-auth";
import { checkRateLimit, getClientIp } from "@/lib/rate-limit";
import { readPhisAddonClient, withoutPhisClientHeaders } from "@/lib/addons/client-context";
import { resolveSiteFromHeaders } from "@/lib/site-context";

const DEFAULT_API_BODY_LIMIT_BYTES = 1024 * 1024;
const DEFAULT_API_TIMEOUT_MS = 15_000;

type AddonRouteKind = "api" | "hook";

type AddonRouteParams = {
  scope: string;
  name: string;
  path?: string[];
};

type MatchedDescriptor<T> = {
  descriptor: T;
  pathParams: Readonly<Record<string, string>>;
};

function notFound() {
  return NextResponse.json({ error: "Not found." }, { status: 404 });
}

function unavailable(requestId: string) {
  return NextResponse.json(
    { error: "Add-on temporarily unavailable.", requestId },
    { status: 503 },
  );
}

function normalizeRoutePath(path?: string[]) {
  return (path ?? []).map((segment) => segment.trim()).filter(Boolean).join("/");
}

function matchPath(pattern: string, actual: string) {
  const patternSegments = pattern ? pattern.split("/") : [];
  const actualSegments = actual ? actual.split("/") : [];
  if (patternSegments.length !== actualSegments.length) {
    return null;
  }

  const params: Record<string, string> = {};
  for (let index = 0; index < patternSegments.length; index += 1) {
    const expected = patternSegments[index] ?? "";
    const observed = actualSegments[index] ?? "";
    if (expected.startsWith(":")) {
      params[expected.slice(1)] = observed;
      continue;
    }
    if (expected !== observed) {
      return null;
    }
  }
  return params;
}

function findDescriptor<T extends { method: string; path: string }>(
  descriptors: readonly T[],
  method: string,
  path: string,
): MatchedDescriptor<T> | null {
  for (const descriptor of descriptors) {
    if (descriptor.method !== method) {
      continue;
    }
    const pathParams = matchPath(descriptor.path, path);
    if (pathParams) {
      return { descriptor, pathParams };
    }
  }
  return null;
}

/**
 * The body, read no further than the limit: a chunked request declares no length, and buffering it whole
 * before comparing would let a public hook be handed as much memory as a caller cares to send.
 */
async function readRequestBody(request: Request, limit: number) {
  const body = await readPhiBoundedBody(request, limit);
  return body
    ? { body, error: null }
    : { body: null, error: refusePhiBodyTooLarge() };
}

async function resolveApiIdentity(
  request: NextRequest,
  descriptor: PhisAddonApiRouteDescriptor,
  /** The manifest of the Add-on the route is its, whose own ladder `requires` is read against. */
  ownManifest: Pick<PhisAddonManifestV1, "addonId" | "packageName" | "duties" | "sourceLocale">,
) {
  if (descriptor.auth === "operator") {
    const transport = await guardPhiTransportRequest(request);
    // An operator's session is never enough over the transport host, and a Site's key opens no operator route.
    if (transport || isPhiTransportRequest(request)) {
      return { error: transport ?? NextResponse.json({ error: "Forbidden." }, { status: 403 }), site: null, actor: null };
    }
    const operator = getOperatorSessionFromRequest(request);
    if (!operator) {
      return {
        error: NextResponse.json({ error: "Authentication required." }, { status: 401 }),
        site: null,
        actor: null,
      };
    }
    const site = descriptor.siteScoped ? await resolveSiteFromHeaders(request.headers) : null;
    if (descriptor.siteScoped && !site) {
      return { error: notFound(), site: null, actor: null };
    }
    return {
      error: null,
      site,
      actor: { kind: "operator", id: operator.email } as const,
    };
  }

  const guardError = await guardApiV1(request, { token: "site" });
  if (guardError) {
    return { error: guardError, site: null, actor: null };
  }
  const site = descriptor.siteScoped ? await resolveSiteFromHeaders(request.headers) : null;
  if (descriptor.siteScoped && !site) {
    return { error: notFound(), site: null, actor: null };
  }

  if (descriptor.auth === "site-user") {
    if (!site) {
      return { error: notFound(), site: null, actor: null };
    }
    const session = await getSessionFromRequest(request, site.id);
    if (!session) {
      return {
        error: NextResponse.json({ error: "Authentication required." }, { status: 401 }),
        site: null,
        actor: null,
      };
    }
    await touchSession(session);
    /*
     * The route's Area and `requires`, decided here before the handler exists (SERVER_ADDONS.md, "Areas and
     * levels"): the effective Core roles must enter the Area, and one condition of `requires` must hold. A
     * route in Public or the App asks for a signed-in person only, which the session already answered, so
     * nothing more is read for it. Refused with 403 and nothing more: what would have been needed is the
     * Site's staffing, not the caller's business.
     */
    let authorization: Awaited<ReturnType<typeof getEffectiveUserSiteAuthorization>> | undefined;
    if (isPhiCmsStaffAreaKey(descriptor.area)) {
      authorization = await getEffectiveUserSiteAuthorization(session.userId, site.id);
      const subject = phisActingSubjectWithLadder(authorization, phisOwnLadderOf(ownManifest));
      const admission = decidePhisAreaAdmission(subject, descriptor.area, descriptor.requires);
      if (!admission.admitted) {
        return {
          error: NextResponse.json({ error: "Not permitted." }, { status: 403 }),
          site: null,
          actor: null,
        };
      }
    }
    return {
      error: null,
      site,
      actor: { kind: "user", id: session.userId } as const,
      // Read once per request: the capabilities answer the handler's questions from the same snapshot.
      authorization,
    };
  }

  return {
    error: null,
    site,
    actor: { kind: "internal", id: null } as const,
  };
}

/**
 * The slot lifecycle, served by Core under every Add-on's own root.
 *
 * `assets:v1` is Core's: Core declares the slots from the schema descriptor, judges the row, reserves
 * the space, holds the object to its size, sniffs it and links it. An Add-on wrapping that in five
 * routes of its own adds a path and nothing else, and every Add-on with slots was going to write the
 * same five. So Core answers them itself, under `<addon root>/_assets`, and a surface that fills a slot
 * needs to know the Add-on, the table and the slot rather than somebody's route names.
 *
 * The segment is reserved by the route grammar rather than by a list: a declared segment must begin
 * with a letter or a digit, so an Add-on cannot name one starting with an underscore. A route that
 * shadowed this one would be a way of being asked to handle somebody else's upload, and the shape of
 * the name is what keeps that from being expressible.
 *
 * An Add-on that needs a rule of its own -- no new pictures on a published entry -- still writes its own
 * routes and keeps them. What this removes is the boilerplate, not the option.
 */
const PHIS_ADDON_ASSET_SEGMENT = "_assets";
const PHIS_ADDON_ASSET_BODY_LIMIT_BYTES = 4_096;

export function isPhisAddonAssetPath(path: string) {
  return path === PHIS_ADDON_ASSET_SEGMENT || path.startsWith(`${PHIS_ADDON_ASSET_SEGMENT}/`);
}

/** The shape a slot request takes, and the only one it may take. */
type PhisAddonAssetRoute =
  | { kind: "describe"; table: string }
  | { kind: "list"; table: string; ownerId: string }
  | { kind: "remove"; table: string; ownerId: string; id: string }
  | { kind: "begin" | "finalize" | "abandon"; table: string; ownerId: string; slot: string };

function readAssetRoute(method: string, path: string): PhisAddonAssetRoute | null {
  const [, table, ownerId, third, fourth] = path.split("/");
  if (!table) {
    return null;
  }
  /*
   * What the table's slots take, before anybody picks a file.
   *
   * The manifest states it -- the types, the ceiling, whether the slot holds one file or many -- and a
   * surface that was configured with the same facts would be a second copy of them, wrong from the
   * first time somebody widened a slot and forgot the other place.
   */
  if (method === "GET" && ownerId === undefined) {
    return { kind: "describe" as const, table };
  }
  if (!ownerId) {
    return null;
  }
  if (method === "GET" && third === undefined) {
    return { kind: "list" as const, table, ownerId };
  }
  if (method === "DELETE" && typeof third === "string" && fourth === undefined) {
    return { kind: "remove" as const, table, ownerId, id: third };
  }
  if (method !== "POST" || typeof third !== "string") {
    return null;
  }
  if (fourth === undefined) {
    return { kind: "begin" as const, table, ownerId, slot: third };
  }
  if (fourth === "finalize" || fourth === "abandon") {
    return { kind: fourth, table, ownerId, slot: third };
  }
  return null;
}

async function dispatchAddonAssetRequest(
  request: NextRequest,
  context: {
    entry: ReturnType<typeof getPhisAddonInstalledManifest>[string];
    path: string;
    requestId: string;
    logger: ReturnType<typeof createLogger>;
  },
) {
  const { entry, path, requestId, logger } = context;
  const route = readAssetRoute(request.method, path);
  if (!route) {
    return notFound();
  }

  // The same identity a `site-user` route of this Add-on would be given, because that is what this is:
  // a person changing a row they may change, through the Add-on that owns it.
  const identity = await resolveApiIdentity(request, {
    id: "core.assets",
    method: request.method as PhisAddonHttpMethod,
    path,
    handler: "core.assets",
    auth: "site-user",
    // The slot's `requires` and the row's authority decide inside; the route itself asks for a signed-in
    // person, as an App route does.
    area: "app",
    siteScoped: true,
  }, entry.manifest);
  if (identity.error) {
    return identity.error;
  }
  if (!identity.site) {
    return notFound();
  }

  const registryState = await verifyPhisAddonRegistryState(entry, identity.site.id);
  if (registryState === "hidden") {
    return notFound();
  }
  if (registryState !== "ready") {
    logger.error("addon.registry.unavailable");
    return unavailable(requestId);
  }

  const bodyResult = await readRequestBody(request, PHIS_ADDON_ASSET_BODY_LIMIT_BYTES);
  if (bodyResult.error || !bodyResult.body) {
    return bodyResult.error;
  }
  let body: Record<string, unknown> = {};
  if (bodyResult.body.length > 0) {
    try {
      const parsed: unknown = JSON.parse(new TextDecoder().decode(bodyResult.body));
      body = typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
        ? parsed as Record<string, unknown>
        : {};
    } catch {
      return NextResponse.json({ error: "The body is not JSON." }, { status: 400 });
    }
  }

  const capabilities = buildPhisAddonCapabilities({
    manifest: entry.manifest,
    manifestDigest: entry.manifestDigest,
    siteId: identity.site.id,
    siteKey: identity.site.key,
    actorUserId: identity.actor?.kind === "user" ? identity.actor.id : null,
  });
  const assets = capabilities.assets;
  if (!assets) {
    // The Add-on declares no slots, or does not ask for the capability. Either way there is nothing
    // here to address, and saying so as "not found" is the same answer an undeclared route gets.
    return notFound();
  }

  try {
    switch (route.kind) {
      case "describe": {
        const declared = entry.manifest.schema?.tables.find((table) => table.name === route.table);
        if (!declared || (declared.assets ?? []).length === 0) {
          return notFound();
        }
        return NextResponse.json({ slots: declared.assets });
      }
      case "list":
        return NextResponse.json({
          files: await assets.list({ table: route.table, ownerId: route.ownerId }),
        });
      case "begin": {
        const sizeBytes = Number(body.sizeBytes);
        if (!Number.isSafeInteger(sizeBytes) || sizeBytes <= 0) {
          return NextResponse.json(
            { error: "sizeBytes must be a whole number of bytes." },
            { status: 400 },
          );
        }
        const reservation = await assets.begin({
          table: route.table,
          ownerId: route.ownerId,
          slot: route.slot,
          contentType: String(body.contentType ?? ""),
          sizeBytes,
          ...(typeof body.sha256 === "string" ? { sha256: body.sha256 } : {}),
          ...(typeof body.filename === "string" ? { filename: body.filename } : {}),
        });
        return NextResponse.json({ reservation }, { status: 201 });
      }
      case "finalize":
        return NextResponse.json({
          file: await assets.finalize({
            table: route.table,
            token: String(body.token ?? ""),
            ...(body.completion === undefined ? {} : { completion: body.completion }),
          }),
        });
      case "abandon":
        return NextResponse.json({
          abandoned: await assets.abandon({ table: route.table, token: String(body.token ?? "") }),
        });
      case "remove": {
        const removed = await assets.remove({ table: route.table, id: route.id });
        return removed
          ? NextResponse.json({ removed: true })
          : NextResponse.json({ error: "No such file." }, { status: 404 });
      }
    }
  } catch (error) {
    /*
     * A refusal reaches the caller as one. Every message the assets capability throws is about what the
     * caller asked -- an undeclared slot, a type the slot does not take, a row that is not theirs, a
     * Space with no room -- and answering "unavailable" to all of them, as a thrown error otherwise
     * would, tells a person their file was too large by saying the server is broken.
     */
    if (error instanceof PhisAddonAssetError) {
      return NextResponse.json({ error: error.message }, { status: 400 });
    }
    logger.error("addon.assets.failed", { error });
    return unavailable(requestId);
  }
}

/**
 * Who is calling a hook: nobody, and on which Site.
 *
 * A hook is unauthenticated by construction -- that is what makes it reachable by a payment provider or
 * by somebody else's Core, and nothing here changes it. The Site is read from `x-phis-site-key`, the same
 * header every Site-scoped route already uses, and a hook that asks for one and does not get it is a 404
 * rather than an error: an address that answers nothing without the header stays out of indexes and off
 * casual scanners, which is worth having even though the header is no secret.
 *
 * The actor stays null, and null here means something the other contexts do not: an internal caller is
 * `{kind:"internal"}` and an operator is `{kind:"operator"}`, so a bare null is the one shape that says
 * nobody authenticated at all. The capabilities are built from that.
 */
async function resolveHookIdentity(
  request: NextRequest,
  descriptor: PhisAddonHookDescriptor,
) {
  // Over the transport host a hook is relayed by a Site or refused (`x-phis-relay-token`).
  const transportError = await guardPhiTransportHook(request);
  if (transportError) {
    return { error: transportError, site: null, actor: null };
  }
  if (!descriptor.siteScoped) {
    return { error: null, site: null, actor: null };
  }
  const site = await resolveSiteFromHeaders(request.headers);
  if (!site) {
    return { error: notFound(), site: null, actor: null };
  }
  return { error: null, site, actor: null };
}

/**
 * How a `deliveryRetry` attempt ends by what its handler answered: 2xx and a permanent refusal (4xx but
 * 408 and 429) complete it, since asking again would be answered the same; anything else -- a throw (no
 * answer), a retryable status, an answer that is not a Response -- releases it for the next delivery.
 */
export function phisAddonHookAttemptSettlement(response: unknown): "complete" | "release" {
  if (!(response instanceof Response)) return "release";
  const status = response.status;
  if (status >= 200 && status < 300) return "complete";
  if (status >= 400 && status < 500 && status !== 408 && status !== 429) return "complete";
  return "release";
}

/**
 * Keeps a timed-out `deliveryRetry` attempt's lease while its handler runs on: renewed every half grace
 * period until the handler settles (the returned stop) or the token no longer holds. A process that dies
 * stops renewing, and its lease runs out within the grace period.
 */
function renewHookAttemptLease(
  addonId: string,
  claim: Extract<PhisAddonHookClaim, { kind: "attempt" }>,
  logger: ReturnType<typeof createLogger>,
) {
  const timer = setInterval(() => {
    renewPhisAddonHookDeliveryAttempt({
      addonId, deliveryId: claim.deliveryId, token: claim.token, leaseMs: PHIS_ADDON_HOOK_ATTEMPT_LEASE_GRACE_MS,
    }).then((held) => {
      if (!held) clearInterval(timer);
    }, (error: unknown) => {
      logger.error("addon.hook.attempt_renew.failed", { error });
    });
  }, PHIS_ADDON_HOOK_ATTEMPT_LEASE_GRACE_MS / 2);
  timer.unref();
  return () => clearInterval(timer);
}

async function invokeHandler(
  handler: PhisAddonHandler,
  context: PhisAddonRequestContext,
  timeoutMs: number,
) {
  const timeoutController = new AbortController();
  const timer = setTimeout(() => timeoutController.abort(), timeoutMs);
  context.signal.addEventListener("abort", () => timeoutController.abort(), {
    once: true,
  });

  try {
    return await Promise.race([
      Promise.resolve(handler({ ...context, signal: timeoutController.signal })),
      new Promise<Response>((resolve) => {
        timeoutController.signal.addEventListener(
          "abort",
          () =>
            resolve(
              NextResponse.json(
                { error: "Add-on request timed out.", requestId: context.requestId },
                { status: 504 },
              ),
            ),
          { once: true },
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * An Add-on's route or hook, for every method Core takes. `HEAD` is answered by the `GET` descriptor of
 * the same path -- the handler sees `method: "HEAD"` and answers as for `GET`, without its side effects --
 * and whatever body the answer has is dropped here.
 */
export async function dispatchPhisAddonRequest(
  request: NextRequest,
  kind: AddonRouteKind,
  params: AddonRouteParams,
) {
  const response = await dispatchAddonRequest(request, kind, params);
  if (request.method !== "HEAD") return response;
  await response.body?.cancel().catch(() => {});
  return new NextResponse(null, { status: response.status, statusText: response.statusText, headers: response.headers });
}

async function dispatchAddonRequest(
  request: NextRequest,
  kind: AddonRouteKind,
  params: AddonRouteParams,
) {
  // Before anything is looked up: over the transport host an unknown Add-on is not told apart for a keyless caller.
  const unkeyed = await (kind === "hook" ? guardPhiTransportHook(request) : guardPhiTransportKey(request));
  if (unkeyed) return unkeyed;
  const requestId = request.headers.get("x-request-id")?.trim() || randomUUID();
  const addonId = `@${params.scope}/${params.name}`;
  const path = normalizeRoutePath(params.path);
  const logger = createLogger({
    service: "phis",
    requestId,
    pluginKey: addonId,
    method: request.method,
    path,
  });
  const entry = getPhisAddonInstalledManifest()[addonId];

  if (!entry || (entry.flags & PhisAddonInstallationFlag.Enabled) === 0) {
    return notFound();
  }

  const servable = readPhisAddonServability(entry);
  if (servable === "invalid_manifest") {
    logger.error("addon.build_manifest.invalid");
    return unavailable(requestId);
  }
  if (servable === "missing_capability") {
    logger.error("addon.core_capability.incompatible");
    return unavailable(requestId);
  }

  if (kind === "api" && isPhisAddonAssetPath(path)) {
    return await dispatchAddonAssetRequest(request, {
      entry, path, requestId, logger,
    });
  }

  // No descriptor declares HEAD: it is the GET of the same path, answered without a body.
  const descriptorMethod = request.method === "HEAD" ? "GET" : request.method;
  const match =
    kind === "api"
      ? findDescriptor(entry.manifest.apiRoutes, descriptorMethod, path)
      : findDescriptor(entry.manifest.hooks, descriptorMethod, path);
  if (!match) {
    return notFound();
  }

  const identity =
    kind === "api"
      ? await resolveApiIdentity(
          request,
          match.descriptor as PhisAddonApiRouteDescriptor,
          entry.manifest,
        )
      : await resolveHookIdentity(
          request,
          match.descriptor as PhisAddonHookDescriptor,
        );
  if (identity.error) {
    return identity.error;
  }

  /*
   * A class counts by the visitor's address. A Site rendering a page reads hooks with its own key and names no
   * visitor; counted, every such read of a Core would share one bucket that a few visitors paging or searching
   * use up. As the guard does for `/api/v1`, that call alone is not counted.
   */
  const rateLimitClass = match.descriptor.rateLimitClass;
  if (rateLimitClass && !(kind === "hook" && await isPhiSiteOwnServerCall(request))) {
    const retryAfter = await checkRateLimit(
      `${addonId}:${rateLimitClass}:${getClientIp(request)}`,
    );
    if (retryAfter !== null) {
      return NextResponse.json(
        { error: "Too many requests." },
        { status: 429, headers: { "Retry-After": String(retryAfter) } },
      );
    }
  }

  let hookClaim: PhisAddonHookClaim | undefined;
  let hookHandlerStarted = false;
  let hookHandlerSettled = false;
  let stopHookLeaseRenewal: (() => void) | undefined;
  /*
   * What becomes of the claim (SERVER_ADDONS.md, "A hook that needs to write says how it can be believed").
   * A hook without `deliveryRetry` holds a plain claim: a 2xx answer keeps it, anything else (a throw, a
   * timeout once the handler settles, any non-2xx status, an invalid answer, a handler that never ran)
   * gives it back so the same signed delivery can run again. One with `deliveryRetry` completes or
   * releases its attempt by the answer, bound to its token, once the handler has really ended: a timeout
   * leaves the attempt Running (a redelivery hears 409) and renews its lease until then.
   */
  const settleHookClaim = async (settlement: "complete" | "release") => {
    const claim = hookClaim;
    if (!claim) return;
    try {
      if (claim.kind === "attempt") {
        await settlePhisAddonHookDeliveryAttempt({ addonId, deliveryId: claim.deliveryId, token: claim.token, settlement });
      } else if (settlement === "release") {
        await releasePhisAddonHookDelivery(addonId, claim.deliveryId, claim.receivedAt);
      }
    } catch (error) {
      // Unknown database state must not erase a later claim or hide the original dispatch failure. An
      // attempt's lease runs out by itself; a plain claim stays taken.
      logger.error("addon.hook.claim_settle.failed", { error });
    }
  };

  try {
    const registryState = await verifyPhisAddonRegistryState(
      entry,
      identity.site?.id ?? null,
    );
    if (registryState === "hidden") {
      return notFound();
    }
    if (registryState !== "ready") {
      logger.error("addon.registry.unavailable");
      return unavailable(requestId);
    }

    const descriptor = match.descriptor as
      | PhisAddonApiRouteDescriptor
      | PhisAddonHookDescriptor;
    const bodyLimit =
      descriptor.bodyLimitBytes ?? DEFAULT_API_BODY_LIMIT_BYTES;
    const bodyResult = await readRequestBody(request, bodyLimit);
    if (bodyResult.error || !bodyResult.body) {
      return bodyResult.error;
    }

    /*
     * Whether this hook's caller is believed, decided before the handler exists.
     *
     * A verified delivery then writes as a job does -- system authority over the Add-on's own tables,
     * and the actorless thread reach a synced link confers. An unverified one keeps the rule it always
     * had: it may read, and it may write nothing, because nothing tells it apart from anybody who found
     * the address.
     */
    let verified = false;
    const verification = kind === "hook"
      ? (descriptor as PhisAddonHookDescriptor).verification
      : undefined;
    if (verification) {
      const result = await verifyPhisAddonHookDelivery({
        addonId,
        hookId: (descriptor as PhisAddonHookDescriptor).id,
        timeoutMs: descriptor.timeoutMs ?? DEFAULT_API_TIMEOUT_MS,
        siteId: identity.site?.id ?? null,
        siteKey: identity.site?.key ?? null,
        descriptor: verification,
        declaredSecrets: entry.manifest.secrets,
        headers: request.headers,
        body: bodyResult.body,
      });
      if (result.outcome === "rejected") {
        logger.warn("addon.hook.unverified", { meta: { reason: result.reason } });
        return NextResponse.json({ error: "Signature verification failed." }, { status: 401 });
      }
      if (result.outcome === "unavailable") {
        // The operator has not finished configuring this Add-on, or the secret store is down. Saying
        // so as 503 is what makes the sender retry once it is fixed; 401 would make it give up.
        logger.error("addon.hook.secret_unavailable", { meta: { reason: result.reason } });
        return unavailable(requestId);
      }
      if (result.outcome === "duplicate") {
        // A delivery that completed -- or, without `deliveryRetry`, one whose handler ran -- owns this ID.
        logger.info("addon.hook.duplicate");
        return NextResponse.json({ ok: true, duplicate: true });
      }
      if (result.outcome === "running") {
        // `deliveryRetry`: not done yet, so not acknowledged; a sender that retries comes back later.
        logger.info("addon.hook.attempt_running");
        return NextResponse.json(
          { error: "This delivery is still being handled.", requestId },
          { status: 409, headers: { "Retry-After": String(result.retryAfterSeconds) } },
        );
      }
      if (result.outcome === "mismatch") {
        // `deliveryRetry`: the id belongs to a delivery for another Site, hook or body. Asking again
        // would be refused again.
        logger.warn("addon.hook.attempt_mismatch");
        return NextResponse.json(
          { error: "This delivery id belongs to another delivery.", requestId },
          { status: 422 },
        );
      }
      hookClaim = result.claim;
      verified = true;
    }

    const runtimeModule = await entry.load();
    const runtime = runtimeModule.phisAddon;
    if (!isPhisAddonRuntimeManifestCurrent(entry, runtime)) {
      logger.error("addon.runtime_manifest.mismatch");
      return unavailable(requestId);
    }

    const handlers = kind === "api" ? runtime.apiHandlers : runtime.hookHandlers;
    const handler = handlers?.[descriptor.handler];
    if (!handler) {
      logger.error("addon.handler.missing", {
        meta: { handler: descriptor.handler, kind },
      });
      return unavailable(requestId);
    }

    const dispatchHandler: PhisAddonHandler = hookClaim ? async (context) => {
      hookHandlerStarted = true;
      let response: unknown;
      try {
        response = await handler(context);
        return response as Response;
      } finally {
        hookHandlerSettled = true;
        stopHookLeaseRenewal?.();
        // A timeout only ends Core's wait: either kind of claim stays until the handler really settles, so
        // a late handler cannot race another attempt. Its own answer settles it, late or not.
        await settleHookClaim(hookClaim?.kind === "attempt"
          ? phisAddonHookAttemptSettlement(response)
          : response instanceof Response && response.ok ? "complete" : "release");
      }
    } : handler;

    // The language is the Site's own: a locale the Site does not offer resolves to one it does, as `/api/v1/site/locale` does.
    const siteLocales = identity.site?.availableLocales;
    const requestLocale = identity.site
      ? resolveSiteLocale({
        requestedLocale: request.headers.get("x-locale"),
        browserLocale: request.headers.get("accept-language"),
        defaultLocale: identity.site.defaultLocale,
        availableLocales: siteLocales ?? [],
      }).locale
      : resolveRequestLocale(request.headers);
    const response = await invokeHandler(
      dispatchHandler,
      {
        addonId,
        requestId,
        method: request.method as PhisAddonRequestContext["method"],
        url: request.url,
        headers: withoutPhisClientHeaders(request.headers),
        body: bodyResult.body,
        path,
        pathParams: match.pathParams,
        site: identity.site
          ? {
            id: identity.site.id,
            key: identity.site.key,
            publicBaseUrl: identity.site.publicBaseUrl,
            timeZone: identity.site.timeZone,
            sourceLocale: resolvePhiSiteSourceLocale(getPhisConfigSync(), identity.site.key),
          }
          : null,
        actor: identity.actor,
        // The reader's language, as Core's own reads resolve it, for what the handler answers in it.
        locale: requestLocale,
        /*
         * The client, limited to what the manifest asked for (`requestContext`): the address as Core reads it
         * for rate limits and sessions (`readPhiClientIp`, counted from the right through the trusted proxy
         * hops, never the first entry, which a visitor writes), and what the headers say. A hook gets it as
         * well -- the Site's door puts a browser behind one, as a download does -- and where a provider's
         * server delivers it, the data is that server's. The headers above went without the ones that speak
         * of the client; this is the way to them.
         */
        client: readPhisAddonClient(request, entry.manifest.requestContext ?? []),
        // Built here, per request, so the Site and actor above are the ones closed over. A capability
        // hoisted out of the request would be a capability someone could reach with another's identity.
        capabilities: buildPhisAddonCapabilities({
          manifest: entry.manifest,
          manifestDigest: entry.manifestDigest,
          siteId: identity.site?.id ?? null,
          siteKey: identity.site?.key ?? null,
          actorUserId: identity.actor?.kind === "user" ? identity.actor.id : null,
          systemAuthority: verified,
          signal: AbortSignal.any([request.signal, AbortSignal.timeout(descriptor.timeoutMs ?? DEFAULT_API_TIMEOUT_MS)]),
          paymentAuthority: kind === "hook" ? { kind: "hook" } : {
            kind: "request", operator: identity.actor?.kind === "operator", actorUserId: identity.actor?.kind === "user" ? identity.actor.id : null,
          },
          paymentHook: kind === "hook" ? { method: request.method, headers: Object.fromEntries(withoutPhisClientHeaders(request.headers).entries()), body: bodyResult.body } : undefined,
          unauthenticated: identity.actor === null,
          // A route has a visitor, whose address limits count by; `email-proof:v1` needs both.
          visitor: kind === "api"
            ? { address: readPhiEmailProofVisitorAddress(request, identity.actor?.kind !== "operator") }
            : undefined,
          availableLocales: siteLocales,
          actorAuthorization: "authorization" in identity ? identity.authorization : undefined,
        }),
        signal: request.signal,
      },
      descriptor.timeoutMs ?? DEFAULT_API_TIMEOUT_MS,
    );
    if (hookClaim?.kind === "attempt" && !hookHandlerSettled) {
      // Ran past its `timeoutMs`: Core stops waiting, the attempt does not end. It stays Running until the
      // handler settles it with its own token; the lease is renewed meanwhile, crash protection only.
      stopHookLeaseRenewal = renewHookAttemptLease(addonId, hookClaim, logger);
    }

    if (!(response instanceof Response)) {
      logger.error("addon.handler.invalid_response");
      return unavailable(requestId);
    }
    response.headers.set("x-request-id", requestId);
    return response;
  } catch (error) {
    logger.error("addon.dispatch.failed", { error });
    return unavailable(requestId);
  } finally {
    // Runtime loading, manifest checks and capability construction can fail before invocation.
    if (hookClaim && !hookHandlerStarted) await settleHookClaim("release");
  }
}
