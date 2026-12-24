/** `phis addon requests list|answer|decline`: what Site Admins asked the operator for. */

import type { Pool } from "pg";
import { PHIS_SITE_ADDON_REQUEST_NOTE_MAX, PhisSiteAddonRequestFlag } from "@phis/contracts/addon";

import {
  answerPhisSiteAddonRequestWithDb,
  listPhisOperatorAddonRequestsWithDb,
  PHIS_OPERATOR_ADDON_REQUESTS_LISTED_MAX,
} from "../db/site-addon-requests.mts";
import { hasPhiControlCharacters, toPhiPrintable } from "../lib/helpers/control-characters.ts";

function describeState(flags: number) {
  if ((flags & PhisSiteAddonRequestFlag.Fulfilled) !== 0) return "fulfilled";
  if ((flags & PhisSiteAddonRequestFlag.Declined) !== 0) return "declined";
  if ((flags & PhisSiteAddonRequestFlag.Withdrawn) !== 0) return "withdrawn";
  return "open";
}

export async function runPhisAddonRequestsCommand(input: {
  action: string | undefined;
  pool: Pool;
  siteId: number | null;
  all: boolean;
  id?: string;
  text?: string;
  json: boolean;
  printJson: (value: unknown) => void;
}) {
  const { pool, json, printJson } = input;
  if (input.action === "list") {
    const requests = await listPhisOperatorAddonRequestsWithDb(pool, { siteId: input.siteId, all: input.all });
    if (json) return printJson({ ok: true, requests });
    if (requests.length === 0) console.log(input.all ? "No Add-on requests." : "No open Add-on requests.");
    if (requests.length === PHIS_OPERATOR_ADDON_REQUESTS_LISTED_MAX) {
      console.log(`Showing the newest ${PHIS_OPERATOR_ADDON_REQUESTS_LISTED_MAX}; --site narrows the list.`);
    }
    for (const request of requests) {
      console.log(
        `${request.id}  site=${toPhiPrintable(request.site)}  ${toPhiPrintable(request.addonId)}  ${describeState(request.flags)}  ${request.createdAt}  ` +
        `${toPhiPrintable(request.requestedBy?.name ?? "-")}${request.note ? `  note: ${toPhiPrintable(request.note)}` : ""}` +
        `${request.answer ? `  answer: ${toPhiPrintable(request.answer)}` : ""}`,
      );
    }
    return;
  }

  if (input.action !== "answer" && input.action !== "decline") {
    throw new Error("Use phis addon requests list, answer or decline.");
  }
  if (!input.id) throw new Error("Missing --id.");
  const decline = input.action === "decline";
  const text = input.text?.trim() || null;
  if (!decline && !text) throw new Error("Missing --text.");
  if (text && text.length > PHIS_SITE_ADDON_REQUEST_NOTE_MAX) {
    throw new Error(`--text is at most ${PHIS_SITE_ADDON_REQUEST_NOTE_MAX} characters.`);
  }
  if (text && hasPhiControlCharacters(text, { lines: true })) {
    throw new Error("--text holds no control characters but line breaks and tabs.");
  }
  if (!(await answerPhisSiteAddonRequestWithDb(pool, { id: input.id, text, decline }))) {
    throw new Error(`No open request ${input.id}.`);
  }
  if (json) return printJson({ ok: true, id: input.id, declined: decline });
  console.log(decline ? `Declined ${input.id}.` : `Answered ${input.id}; it stays open.`);
}
