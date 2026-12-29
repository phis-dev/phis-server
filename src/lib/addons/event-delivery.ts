import "server-only";
import { PhisAddonInstallationFlag } from "@phis/contracts/addon";

import type {
  PhisAddonEventContext,
  PhisAddonEventId,
  PhisAddonManifestV1,
  PhisAddonThreadEventId,
  PhisSecretInstanceChangeAction } from "./contract.ts";
import { buildPhisAddonCapabilities } from "./capabilities.ts";
import { getPhisAddonInstalledManifest, readPhisAddonServability } from "./installed.ts";
import { verifyPhisAddonRegistryState } from "./registry-state.ts";
import {
  listPendingPhisAddonEvents,
  listPhisAddonEventAddonIds,
  markPhisAddonEventDelivered,
  markPhisAddonEventFailed,
  withPhisAddonEventDeliveryLock,
  type PhisAddonEventRow } from "@/db/addon-events";
import { getSiteIdentityById } from "@/db/sites";
import { logRuntimeEvent } from "@/lib/log";
import { isPhisUserField } from "@/lib/constants/users";


const SECRET_INSTANCE_CHANGE_ACTIONS: readonly PhisSecretInstanceChangeAction[] = ["created", "rotated", "withdrawn", "deleted", "granted", "revoked"];

function isPhisSecretInstanceChangeAction(value: unknown): value is PhisSecretInstanceChangeAction {
  return typeof value === "string" && (SECRET_INSTANCE_CHANGE_ACTIONS as readonly string[]).includes(value);
}

/** The moments of a requested period a subscription fact may name (`payment.changed`). */
const SUBSCRIPTION_MOMENTS = ["requested", "reminder", "due", "grace-ending"] as const;
/**
 * Handing an Add-on what Core owes it.
 *
 * The outbox is written with the change and drained here, after it. Three things drain it: the request
 * that caused the row, which tries once and does not report failure to the person who was only writing
 * a message; Core's own `addon-events.deliver` job, which the scheduler runs every five minutes and is
 * what eventually gets a row there; and an Add-on's job run, which settles what its Add-on is owed
 * before the job acts on that state.
 *
 * A handler runs with no actor and system authority over its own tables, exactly as a job does. It is
 * Core telling the Add-on about a thread the Add-on is already allowed to reach, so there is nobody
 * whose ladder would apply.
 */

const EVENT_TIMEOUT_MS = 15_000;
const EVENT_BATCH_SIZE = 200;
/** How many batches one holder of the delivery lock takes before it leaves the rest to the next trigger. */
const EVENT_MAX_BATCHES = 10;
/**
 * How many events may fail before a drain leaves the rest to the next one. A failed event holds only its own
 * line, so an Add-on whose outside system is down would otherwise be asked once per line; the lines take turns
 * (`listPendingPhisAddonEvents`). Fewer after a request's commit, which is about the event it just wrote.
 */
const EVENT_MAX_FAILURES = 20;
const EVENT_MAX_FAILURES_AFTER_COMMIT = 3;

async function readSite(siteId: number) {
  return getSiteIdentityById(siteId);
}

async function invokeEventHandler(input: {
  addonId: string;
  event: PhisAddonEventId;
  row: PhisAddonEventRow;
  site: PhisAddonEventContext["site"];
  handler: (context: PhisAddonEventContext) => Promise<void> | void;
  manifest: PhisAddonManifestV1;
  manifestDigest: string;
  /** Told of a handler Core stopped waiting for that is still running. */
  overran: (running: Promise<unknown>) => void;
}) {
  const controller = new AbortController();
  /*
   * The signal asks the handler to stop; the race makes sure the delivery does, whether or not the
   * handler listens. Without the race a handler that ignored its signal held this drain -- and the
   * tick's whole slate of jobs with it -- for as long as it pleased.
   */
  let expire: NodeJS.Timeout | null = null;
  let running: Promise<unknown> | null = null;
  const expired = new Promise<never>((_, reject) => {
    expire = setTimeout(() => {
      if (running) input.overran(running);
      controller.abort();
      reject(new Error(`The event handler did not finish within ${EVENT_TIMEOUT_MS} ms.`));
    }, EVENT_TIMEOUT_MS);
  });
  const timed = <T>(work: Promise<T> | T) => {
    const started = Promise.resolve(work);
    running = started;
    return Promise.race([started, expired]);
  };
  try {
    const common = { addonId: input.addonId, deliveryId: input.row.id, site: input.site,
      capabilities: buildPhisAddonCapabilities({ manifest: input.manifest, manifestDigest: input.manifestDigest,
        siteId: input.site.id, siteKey: input.site.key, actorUserId: null, systemAuthority: true,
        paymentAuthority: { kind: "event", id: input.event }, signal: controller.signal, eventHop: input.row.hop,
      }), signal: controller.signal };
    if (input.event === "payment.changed" && input.row.subjectKind === "subscription") {
      // The same event with its second subject: a handler narrows on `kind` (PAYMENTS.md, subscriptions).
      if (!input.row.subscriptionId || typeof input.row.payload.reference !== "string" || !Number.isInteger(input.row.payload.version)) throw new Error("Invalid subscription outbox subject.");
      await timed(input.handler({ ...common, event: input.event, subject: {
        kind: "subscription", subscriptionId: input.row.subscriptionId, reference: input.row.payload.reference,
        version: input.row.payload.version as number,
        periodIndex: Number.isInteger(input.row.payload.periodIndex) ? input.row.payload.periodIndex as number : null,
        changeId: typeof input.row.payload.changeId === "string" ? input.row.payload.changeId : null,
        moment: SUBSCRIPTION_MOMENTS.find(moment => moment === input.row.payload.moment) ?? null,
      } }));
    } else if (input.event === "payment.changed") {
      if (input.row.subjectKind !== "payment" || !input.row.paymentId
        || typeof input.row.payload.reference !== "string" || !Number.isInteger(input.row.payload.version)) throw new Error("Invalid Payment outbox subject.");
      await timed(input.handler({ ...common, event: input.event, subject: {
        kind: "payment", paymentId: input.row.paymentId, reference: input.row.payload.reference,
        version: input.row.payload.version as number,
        operationId: typeof input.row.payload.operationId === "string" ? input.row.payload.operationId : null,
        refundId: typeof input.row.payload.refundId === "string" ? input.row.payload.refundId : null,
      } }));
    } else if (input.event === "entitlement.changed") {
      // No state travels: the handler reads the current answer through `entitlements:v1`.
      const { subject, product } = input.row.payload;
      if (input.row.subjectKind !== "entitlement" || typeof subject !== "string" || typeof product !== "string" || !product.startsWith("@")) throw new Error("Invalid entitlement outbox subject.");
      await timed(input.handler({ ...common, event: input.event, subject: { kind: "entitlement", subject, product: product as `@${string}/${string}:${string}` } }));
    } else if (input.event === "asset.changed") {
      // No state travels: the handler reads the slot through `assets:v1`.
      const { table, ownerId, slot } = input.row.payload;
      if (input.row.subjectKind !== "asset" || typeof table !== "string" || typeof ownerId !== "string" || typeof slot !== "string") throw new Error("Invalid asset outbox subject.");
      await timed(input.handler({ ...common, event: input.event, subject: { kind: "asset", table, ownerId, slot } }));
    } else if (input.event === "product.changed") {
      // No state travels: the handler reads the product through `products:v1`.
      const { productId } = input.row.payload;
      if (input.row.subjectKind !== "product" || typeof productId !== "string" || !productId.startsWith("@")) throw new Error("Invalid product outbox subject.");
      await timed(input.handler({ ...common, event: input.event, subject: { kind: "product", productId: productId as `@${string}/${string}:${string}` } }));
    } else if (input.event === "billing-document.changed") {
      // No state travels: the handler reads the document through `billing:v1`.
      const { documentId, reference, version } = input.row.payload;
      if (input.row.subjectKind !== "billing-document" || typeof documentId !== "string" || typeof reference !== "string" || !Number.isInteger(version)) {
        throw new Error("Invalid billing document outbox subject.");
      }
      await timed(input.handler({ ...common, event: input.event, subject: { kind: "billing-document", documentId, reference, version: version as number } }));
    } else if (input.event === "user.registered" || input.event === "user.changed") {
      // Facts only, never a value: the handler reads what it may through `users:v1`.
      const { subject, fields } = input.row.payload;
      if (input.row.subjectKind !== "user" || typeof subject !== "string") throw new Error("Invalid user outbox subject.");
      if (input.event === "user.registered") {
        await timed(input.handler({ ...common, event: input.event, subject: { kind: "user", subject } }));
      } else {
        if (!Array.isArray(fields) || !fields.every(isPhisUserField)) throw new Error("Invalid user outbox subject.");
        await timed(input.handler({ ...common, event: input.event, subject: { kind: "user", subject, fields } }));
      }
    } else if (input.event === "user.removed") {
      // Facts only: the subject and whether the account or only this Site's membership went.
      const { subject, scope } = input.row.payload;
      if (input.row.subjectKind !== "user" || typeof subject !== "string" || (scope !== "account" && scope !== "site")) {
        throw new Error("Invalid user outbox subject.");
      }
      await timed(input.handler({ ...common, event: input.event, subject: { kind: "user", subject, scope } }));
    } else if (input.event === "secret-instance.changed") {
      // Facts only, never a value: the handler reads the instance through `secrets:v1.readInstance`.
      const { id, secretKind, action, version } = input.row.payload;
      if (input.row.subjectKind !== "secret-instance" || typeof id !== "string" || typeof secretKind !== "string"
        || !isPhisSecretInstanceChangeAction(action) || !Number.isInteger(version)) {
        throw new Error("Invalid secret instance outbox subject.");
      }
      await timed(input.handler({ ...common, event: input.event, subject: {
        kind: "secret-instance", id, secretKind, action, version: version as number,
      } }));
    } else if (input.row.subjectKind === "emitted") {
      /*
       * What another Add-on said (SERVER_ADDONS.md, Events). The envelope is the row: who emitted it,
       * when the row was written, how many handlers the chain has passed, the emitter's own key, and the
       * facts as it gave them. The handler's own emits carry `hop + 1`, bound above through `eventHop`.
       */
      if (!input.row.emitter || !input.event.startsWith("@")) throw new Error("Invalid emitted outbox subject.");
      const facts = input.row.payload.facts;
      await timed(input.handler({ ...common, event: input.event as `@${string}/${string}:${string}`, subject: {
        kind: "emitted",
        emitter: input.row.emitter,
        occurredAt: input.row.createdAt,
        hop: input.row.hop,
        dedupeKey: input.row.dedupeKey,
        facts: typeof facts === "object" && facts !== null && !Array.isArray(facts) ? facts as Record<string, unknown> : {},
      } }));
    } else {
      if (input.row.subjectKind !== "thread" || input.row.threadId === null) throw new Error("Invalid thread outbox subject.");
      await timed(input.handler({ ...common, event: input.event as PhisAddonThreadEventId, subject: {
        kind: "thread", threadId: input.row.threadId,
        messageId: typeof input.row.payload.messageId === "number" ? input.row.payload.messageId : null,
      } }));
    }
  } finally {
    if (expire) clearTimeout(expire);
    // A race nobody waits for any more must not surface as an unhandled rejection when it fires.
    expired.catch(() => undefined);
  }
}

/**
 * Delivers what one Add-on is owed on one Site.
 *
 * In order per line, what an event is about (`PhisAddonEventRow.line`): events about one thread are a
 * sequence -- a message, then a status, then the link going away -- and delivering the later ones while an
 * earlier one is still owed would leave the Add-on holding a state that never happened. An event that fails
 * holds the later ones of its line; the other lines go on. `failed` is how many events failed now, or how
 * many wait where the Add-on takes none at the moment.
 */
export async function deliverPhisAddonEvents(input: {
  addonId: string;
  siteId: number;
  maxFailures?: number;
}): Promise<{ delivered: number; failed: number }> {
  /*
   * One drain at a time per Add-on and Site, across every instance (withPhisAddonEventDeliveryLock).
   * A drain that finds the lock taken leaves: whoever holds it is delivering these same rows, in
   * order, and reads on until nothing is owed.
   */
  const drain = () => withPhisAddonEventDeliveryLock(input.addonId, input.siteId, (holdUntil) =>
    deliverPhisAddonEventsLocked(input, holdUntil),
  );
  const first = await drain();
  if (!first) return { delivered: 0, failed: 0 };
  // A row committed between the holder's last read and its unlock: its own trigger found the lock taken.
  const again = first.ended && (await listPendingPhisAddonEvents({ ...input, heldLines: first.held, limit: 1 })).length > 0
    ? await drain()
    : null;
  return { delivered: first.delivered + (again?.delivered ?? 0), failed: first.failed + (again?.failed ?? 0) };
}

async function deliverPhisAddonEventsLocked(
  input: { addonId: string; siteId: number; maxFailures?: number },
  holdUntil: (running: Promise<unknown>) => void,
): Promise<{ delivered: number; failed: number; held: string[]; ended: boolean }> {
  const { addonId, siteId, maxFailures = EVENT_MAX_FAILURES } = input;
  /** Nothing taken: the rows stay owed. */
  const left = (waiting: number) => ({ delivered: 0, failed: waiting, held: [], ended: false });
  let pending = await listPendingPhisAddonEvents({
    addonId,
    siteId,
    limit: EVENT_BATCH_SIZE,
  });
  if (pending.length === 0) {
    return left(0);
  }

  const entry = getPhisAddonInstalledManifest()[addonId];
  if (!entry || (entry.flags & PhisAddonInstallationFlag.Enabled) === 0) {
    // Not installed here, or switched off. The rows stay owed: a release that is rolled forward again
    // should find its events, and a release rolled back should not silently lose them.
    return left(pending.length);
  }
  if (readPhisAddonServability(entry) !== "ok") {
    return left(pending.length);
  }
  // A build whose schema is not migrated yet, or that the registry does not describe, handles no event:
  // the rows stay owed, as they do for an Add-on switched off.
  if (await verifyPhisAddonRegistryState(entry, siteId) !== "ready") {
    return left(pending.length);
  }

  const declared = new Map(
    (entry.manifest.eventHandlers ?? []).map((handler) => [handler.event, handler.handler]),
  );
  const site = await readSite(siteId);
  if (!site) {
    return left(pending.length);
  }

  let runtime: Awaited<ReturnType<typeof entry.load>> | null = null;


  let delivered = 0;
  /** The lines whose event failed in this drain. */
  const held = new Set<string>();
  for (let batch = 1; ; batch += 1) {
    for (const row of pending) {
      if (held.has(row.line)) continue;
      let overran = false;
      const handlerName = declared.get(row.event);
      if (!handlerName) {
        /*
         * Enqueued for an Add-on that does not want this event.
         *
         * The outbox writes one row per synced link because a link is a database fact and a declaration
         * is a manifest one; filtering by the manifest inside the transaction that wrote the message
         * would have put the loaded build in the way of somebody's reply. So the row is closed here, with
         * no attempt, which is also what happens when an Add-on stops declaring an event it once wanted.
         */
        await markPhisAddonEventDelivered(row.id);
        continue;
      }

      try {
        runtime ??= await entry.load();
        const handler = runtime.phisAddon.eventHandlers?.[handlerName];
        if (typeof handler !== "function") {
          throw new Error(`${addonId} exports no event handler named ${handlerName}.`);
        }
        await invokeEventHandler({
          addonId,
          event: row.event,
          row,
          site,
          handler,
          manifest: entry.manifest,
          manifestDigest: entry.manifestDigest,
          overran: (running) => {
            overran = true;
            holdUntil(running);
          },
        });
        await markPhisAddonEventDelivered(row.id);
        delivered += 1;
      } catch (error) {
        const message = error instanceof Error ? error.message : "The event handler failed.";
        await markPhisAddonEventFailed(row.id, message);
        logRuntimeEvent("error", "addon.event.failed", {
          message,
          siteKey: site.key,
          pluginKey: addonId,
          meta: { event: row.event, threadId: row.threadId, attempts: row.attempts + 1 },
        });
        // What follows on this line waits for the next run; the other lines go on.
        held.add(row.line);
        // A handler still running, or too many failures: the system behind the Add-on is slow or down.
        if (overran || held.size >= maxFailures) return { delivered, failed: held.size, held: [...held], ended: false };
      }
    }

    // What was written while this batch ran -- an emit to itself, a second message -- is owed now too.
    if (batch >= EVENT_MAX_BATCHES) break;
    pending = await listPendingPhisAddonEvents({ addonId, siteId, heldLines: [...held], limit: EVENT_BATCH_SIZE });
    if (pending.length === 0) break;
  }

  return { delivered, failed: held.size, held: [...held], ended: true };
}

/**
 * Drains everything owed on one Site, for every Add-on that is owed something.
 *
 * The scheduled run, and the after-commit attempt (`afterCommit`). It never throws and never reports: the person whose message caused
 * it was writing a message, not operating an integration, and a third party being unreachable is not
 * their failure to hear about. What it does not get through stays in the outbox.
 */
export async function drainPhisAddonEventsForSite(siteId: number, options: { afterCommit?: boolean } = {}) {
  try {
    const addonIds = await listPhisAddonEventAddonIds(siteId);
    for (const addonId of addonIds) {
      await deliverPhisAddonEvents({ addonId, siteId, ...(options.afterCommit ? { maxFailures: EVENT_MAX_FAILURES_AFTER_COMMIT } : {}) });
    }
  } catch (error) {
    logRuntimeEvent("error", "addon.event.drain_failed", {
      message: error instanceof Error ? error.message : "The event drain failed.",
      meta: { siteId },
    });
  }
}
