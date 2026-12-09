import "server-only";

import type { PhisBillingCapabilityV1, PhisBillingDocumentKind } from "@phis/contracts/billing";
import type { PhisAddonManifestV1 } from "@phis/contracts/addon";

import { getPhisAddonInstalledManifest } from "@/lib/addons/installed";
import { listBillingListenersOf } from "@/lib/addons/commerce-listeners";
import {
  attachPhisBillingFile, getPhisBillingDocumentFor, issuePhisBillingDocument, listPhisBillingDocumentsFor, listPhisBillingSeriesRecords,
  openPhisBillingDocument, readPhisBillingDocumentFile, recordPhisBillingSettlement, voidPhisBillingDocument, writeOffPhisBillingDocument,
  type PhisBillingActor, type PhisBillingIssueRules,
} from "./documents.ts";
import { readPhisBillingDueDays } from "./dunning.ts";
import { PhisBillingError } from "./validation.ts";

/** The enabled Add-ons that declare a handler for `billing-document.changed`. */
export const listPhisBillingListeners = (): string[] => listBillingListenersOf(getPhisAddonInstalledManifest());

/**
 * The routes a document of this issuer may name as where it is paid online (`content.payment.payRoute`): its
 * own `GET` routes for a signed-in person (`auth: "site-user"`).
 */
export function phisBillingPayRoutesOf(manifest: Pick<PhisAddonManifestV1, "apiRoutes">): string[] {
  return (manifest.apiRoutes ?? []).filter(route => route.method === "GET" && route.auth === "site-user").map(route => route.id);
}

/** The installed Add-ons whose manifest declares that they issue documents: the only ones a series may name. */
export function listPhisBillingIssuers(): string[] {
  return Object.entries(getPhisAddonInstalledManifest())
    .filter(([, entry]) => (entry.manifest.billing?.issues?.length ?? 0) > 0)
    .map(([addonId]) => addonId)
    .sort();
}

/**
 * The first attempt at rendering a document issued with `file: "render"`, right after `issue` committed, so
 * its PDF does not wait for the next run of `billing.documents.render`. Nothing waits for it and nothing sees
 * it fail: the task is already written, and the job asks again. Imported when it runs, as the render module
 * reaches back into this one for the listeners.
 */
function schedulePhisBillingRender(documentId: string) {
  void (async () => {
    const { runDuePhisBillingRenders } = await import("./render.ts");
    await runDuePhisBillingRenders(AbortSignal.timeout(120_000), documentId);
  })().catch(() => {
    // `runDuePhisBillingRenders` logs a failed attempt itself; the task stays due for the job.
  });
}

/**
 * `billing:v1` for one request, job or event (SERVER_ADDONS.md, billing:v1): reading by the access rules,
 * issuing as an allowed source. An unverified hook reaches none of it.
 */
export function buildPhisAddonBillingCapability(input: {
  manifest: PhisAddonManifestV1;
  siteId: number;
  actorUserId: number | null;
  billingStaff: () => Promise<boolean>;
  unauthenticated?: boolean;
}): PhisBillingCapabilityV1 {
  const addonId = input.manifest.addonId;
  const actor: PhisBillingActor = { siteId: input.siteId, addonId, actorUserId: input.actorUserId, billingStaff: input.billingStaff, listeners: listPhisBillingListeners };
  const guard = <A extends unknown[], R>(call: string, run: (...args: A) => Promise<R>) => async (...args: A): Promise<R> => {
    if (input.unauthenticated) throw new PhisBillingError("forbidden", `${addonId} called billing.${call} from an unverified hook.`);
    return run(...args);
  };
  const declaredKinds = (input.manifest.billing?.issues ?? []) as readonly PhisBillingDocumentKind[];
  const rules: PhisBillingIssueRules = {
    declaredKinds,
    mayIssueFor: (consumerAddonId) => getPhisAddonInstalledManifest()[consumerAddonId]?.manifest.billing?.issuedBy?.includes(addonId) === true,
    payRoutes: phisBillingPayRoutesOf(input.manifest),
  };
  return Object.freeze({
    list: guard("list", (query) => listPhisBillingDocumentsFor(actor, query)),
    get: guard("get", (documentId) => getPhisBillingDocumentFor(actor, documentId)),
    open: guard("open", (query) => openPhisBillingDocument(actor, query)),
    issue: guard("issue", async (document) => {
      const issued = await issuePhisBillingDocument(actor, document, rules);
      if (issued.rendering?.state === "pending") schedulePhisBillingRender(issued.id);
      return issued;
    }),
    // Imported when it runs, as the render module reaches back into this one for the listeners.
    preview: guard("preview", async (document) => (await import("./render.ts")).previewPhisBillingDocument(actor, document, rules)),
    readFile: guard("readFile", (documentId) => readPhisBillingDocumentFile(actor, documentId)),
    attachFile: guard("attachFile", (file) => attachPhisBillingFile(actor, file)),
    void: guard("void", (query) => voidPhisBillingDocument(actor, query)),
    recordSettlement: guard("recordSettlement", (query) => recordPhisBillingSettlement(actor, query)),
    writeOff: guard("writeOff", (query) => writeOffPhisBillingDocument(actor, query)),
    terms: guard("terms", async () => ({ dueDays: await readPhisBillingDueDays(input.siteId) })),
    listSeries: guard("listSeries", () => listPhisBillingSeriesRecords(input.siteId, { open: true, source: addonId })),
  } satisfies PhisBillingCapabilityV1);
}
