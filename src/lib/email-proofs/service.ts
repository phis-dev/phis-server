import "server-only";

import { createHmac, hkdfSync, randomUUID, timingSafeEqual } from "node:crypto";

import type {
  PhisEmailProofConfirmResult,
  PhisEmailProofSendResult,
  PhisEmailProofState,
} from "@phis/contracts/email-proof";

import { readPhisSiteEmailProofLimitWithDb } from "@/db/email-proof-limits.mts";
import {
  confirmPhiEmailProof,
  countPhiEmailProofMails,
  countPhiEmailProofTry,
  failPhiEmailProof,
  listProvenPhiEmailProofs,
  lockPhiEmailProofSite,
  openPhiEmailProofCode,
  PHI_EMAIL_PROOF_ATTEMPTS,
  readCurrentPhiEmailProof,
  replacePhiEmailProof,
  sealPhiEmailProofCode,
  type PhiEmailProofCounts,
} from "@/db/email-proofs";
import { enqueuePhiNotificationWithDb } from "@/db/notifications";
import { getSiteRuntimeConfig } from "@/db/sites";
import { readAccessBurstAddressKey } from "@/lib/access-records/normalize";
import { getPhisConfigSync } from "@/lib/config";
import { getPool, withTransaction } from "@/lib/db";
import { createPhiEmailCode, isSamePhiEmailCode } from "@/lib/email-code-digits";
import { resolveSiteLocale } from "@/lib/locale";
import { logRuntimeEvent } from "@/lib/log";
import { attemptPhiNotificationNow } from "@/lib/notifications/deliver";
import { checkRateLimit } from "@/lib/rate-limit";

/*
 * E-mail proofs (`email-proof:v1`, SERVER_ADDONS.md): a code mailed to an address a visitor typed, and the
 * proof a right code gives. Nothing here knows an account. Who may call, and with which arguments, is the
 * capability's (`lib/addons/email-proof-capability.ts`); every value arrives here validated.
 */

export const PHI_EMAIL_PROOF_CODE_TTL_SECONDS = 15 * 60;
export const PHI_EMAIL_PROOF_RESEND_SECONDS = 60;
export const PHI_EMAIL_PROOF_TTL_SECONDS = 60 * 60;

/** Mails in the last 24 hours, or the last hour, after which no further one goes out. */
export const PHI_EMAIL_PROOF_MAILS_PER_ADDRESS_DAY = 12;
export const PHI_EMAIL_PROOF_MAILS_PER_ADDRESS_AND_CLIENT_DAY = 6;
export const PHI_EMAIL_PROOF_MAILS_PER_CLIENT_HOUR = 20;
export const PHI_EMAIL_PROOF_MAILS_PER_CLIENT_DAY = 100;
export const PHI_EMAIL_PROOF_SENDS_PER_MINUTE = 10;
export const PHI_EMAIL_PROOF_CONFIRMS_PER_MINUTE = 30;

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const QUARTER_MS = 15 * 60_000;

export const PHI_EMAIL_PROOF_OCCASION = "address_proof_code";

export type PhiEmailProofBinding = {
  siteId: number;
  siteKey: string | null;
  addonId: string;
  purpose: string;
  subject: string;
  /** Trimmed and lower-cased. */
  address: string;
};

function proofKey() {
  // Refused by the sealing itself where it is not 64 hex characters; never a key of zero bytes here.
  const raw = getPhisConfigSync().auth?.transactionEncryptionKey?.trim() ?? "";
  if (!/^[a-f0-9]{64}$/i.test(raw)) {
    throw new Error("auth.transactionEncryptionKey must be a 64-character hex string.");
  }
  return Buffer.from(hkdfSync("sha256", Buffer.from(raw, "hex"), "", "phis:email-proof:v1", 32));
}

/** HMAC over the kind and the parts as JSON, so that no two lists of parts give the same text. */
export function digestPhiEmailProof(kind: "slot" | "address" | "client" | "proof", ...parts: (string | number)[]) {
  return createHmac("sha256", proofKey()).update(JSON.stringify([kind, ...parts])).digest();
}

/** The mailbox an address counts against: `me+1@` and `me+2@` share one budget. */
export function phiEmailProofCountingAddress(address: string) {
  const at = address.lastIndexOf("@");
  const local = address.slice(0, at);
  const plus = local.indexOf("+");
  return `${plus < 0 ? local : local.slice(0, plus)}${address.slice(at)}`;
}

function slotOf(binding: PhiEmailProofBinding) {
  return digestPhiEmailProof("slot", binding.siteId, binding.addonId, binding.purpose, binding.subject, binding.address);
}

function proofOf(rowId: string) {
  return digestPhiEmailProof("proof", rowId).toString("hex");
}

function logContext(binding: PhiEmailProofBinding, meta: Record<string, unknown>) {
  return {
    siteKey: binding.siteKey,
    meta: { siteId: binding.siteId, addonId: binding.addonId, purpose: binding.purpose, ...meta },
  };
}

const clientKnown = (clientAddress: string | null) => (clientAddress === null ? "unknown" : "known");

/** Whom a call counts against. Never nobody: every visitor who cannot be told is the same one. */
const clientKeyOf = (clientAddress: string | null) =>
  clientAddress === null ? "unknown" : readAccessBurstAddressKey(clientAddress);

const unknownVisitorLoggedAt = new Map<number, number>();

/** Says once an hour and Site, per process, that a visitor cannot be told and what that does. */
function noteUnknownVisitor(binding: PhiEmailProofBinding) {
  const now = Date.now();
  if (now - (unknownVisitorLoggedAt.get(binding.siteId) ?? -HOUR_MS) < HOUR_MS) return;
  unknownVisitorLoggedAt.set(binding.siteId, now);
  logRuntimeEvent("warn", "email_proof.visitor_unknown", {
    message: "The visitor of a route cannot be told: the Site sent no address it vouches for, so all such visitors share one limit. Check the web server's X-Forwarded-For and TRUST_PROXY of the Site and of Core.",
    ...logContext(binding, {}),
  });
}

function logLimited(binding: PhiEmailProofBinding, limit: string, clientAddress: string | null) {
  logRuntimeEvent("warn", "email_proof.limited", {
    message: "A confirmation code was not sent or judged: a limit is reached.",
    ...logContext(binding, { limit, client: clientKnown(clientAddress) }),
  });
}

/**
 * The limit that was hit and frees last, with the seconds until then. The instant is rounded up to a full
 * quarter of an hour, so that it does not tell when somebody else asked for a code.
 */
export function judgePhiEmailProofLimits(
  counts: PhiEmailProofCounts,
  siteLimit: number,
  now = new Date(),
): { limit: "address" | "client-address" | "client" | "site" | "site-failed"; retryAfterSeconds: number } | null {
  // A limit of nothing has no row whose leaving would free it.
  if (siteLimit === 0) return { limit: "site", retryAfterSeconds: 3600 };
  const hit = ([
    { limit: "address", count: counts.addressDay, max: PHI_EMAIL_PROOF_MAILS_PER_ADDRESS_DAY, oldest: counts.addressOldest, windowMs: DAY_MS },
    { limit: "client-address", count: counts.pairDay, max: PHI_EMAIL_PROOF_MAILS_PER_ADDRESS_AND_CLIENT_DAY, oldest: counts.pairOldest, windowMs: DAY_MS },
    { limit: "client", count: counts.clientHour, max: PHI_EMAIL_PROOF_MAILS_PER_CLIENT_HOUR, oldest: counts.clientHourOldest, windowMs: HOUR_MS },
    { limit: "client", count: counts.clientDay, max: PHI_EMAIL_PROOF_MAILS_PER_CLIENT_DAY, oldest: counts.clientOldest, windowMs: DAY_MS },
    { limit: "site", count: counts.siteDay, max: siteLimit, oldest: counts.siteOldest, windowMs: DAY_MS },
    // As many again may fail: a mail server that refuses is no way to try without end.
    { limit: "site-failed", count: counts.siteFailedDay, max: siteLimit, oldest: counts.siteFailedOldest, windowMs: DAY_MS },
  ] as const)
    .filter((entry) => entry.count >= entry.max)
    .map((entry) => ({ limit: entry.limit, freeAt: (entry.oldest ?? now).getTime() + entry.windowMs }))
    .sort((a, b) => b.freeAt - a.freeAt)[0];
  if (!hit) return null;
  const rounded = Math.ceil(hit.freeAt / QUARTER_MS) * QUARTER_MS;
  return { limit: hit.limit, retryAfterSeconds: Math.max(1, Math.ceil((rounded - now.getTime()) / 1000)) };
}

async function siteLocale(siteId: number, requestedLocale: string) {
  const runtimeConfig = await getSiteRuntimeConfig(siteId);
  if (!runtimeConfig) throw new Error(`Site ${siteId} has no configuration.`);
  return resolveSiteLocale({
    requestedLocale,
    defaultLocale: runtimeConfig.defaultLocale,
    availableLocales: runtimeConfig.availableLocales.map((option) => option.code),
  }).locale;
}

/** Mails a new code, which replaces the last one of the slot. */
export async function sendPhiEmailProofCode(
  binding: PhiEmailProofBinding,
  input: { locale: string; clientAddress: string | null },
): Promise<PhisEmailProofSendResult> {
  if (input.clientAddress === null) noteUnknownVisitor(binding);
  const clientKey = clientKeyOf(input.clientAddress);
  // Cheap, before anything is read or locked.
  const wait = await checkRateLimit(`email-proof:send:${binding.siteId}:${clientKey}`, PHI_EMAIL_PROOF_SENDS_PER_MINUTE);
  if (wait !== null) {
    logLimited(binding, "minute", input.clientAddress);
    return { status: "limited", retryAfterSeconds: Math.max(1, wait) };
  }
  const locale = await siteLocale(binding.siteId, input.locale);
  const slot = slotOf(binding);
  const addressDigest = digestPhiEmailProof("address", binding.siteId, phiEmailProofCountingAddress(binding.address));
  const clientDigest = digestPhiEmailProof("client", binding.siteId, clientKey);

  type Made =
    | { result: PhisEmailProofSendResult; limit?: string }
    | { result: null; id: string; notificationId: string; expiresAt: Date };
  const made = await withTransaction<Made>(async (client) => {
    await lockPhiEmailProofSite(client, binding.siteId);
    const current = await readCurrentPhiEmailProof(client, slot);
    if (current && current.ageSeconds < PHI_EMAIL_PROOF_RESEND_SECONDS) {
      const left = Math.ceil(PHI_EMAIL_PROOF_RESEND_SECONDS - Math.max(0, current.ageSeconds));
      return {
        result: { status: "wait", expiresAt: current.codeExpiresAt.toISOString(), retryAfterSeconds: Math.max(1, left) },
      };
    }
    const siteLimit = await readPhisSiteEmailProofLimitWithDb(client, binding.siteId);
    const counts = await countPhiEmailProofMails(client, { siteId: binding.siteId, address: addressDigest, client: clientDigest });
    const limited = judgePhiEmailProofLimits(counts, siteLimit);
    if (limited) {
      return { result: { status: "limited", retryAfterSeconds: limited.retryAfterSeconds }, limit: limited.limit };
    }
    const id = randomUUID();
    const expiresAt = await replacePhiEmailProof(client, {
      id,
      siteId: binding.siteId,
      addonId: binding.addonId,
      purpose: binding.purpose,
      slot,
      address: addressDigest,
      client: clientDigest,
      code: sealPhiEmailProofCode(createPhiEmailCode()),
      ttlSeconds: PHI_EMAIL_PROOF_CODE_TTL_SECONDS,
    });
    const notificationId = await enqueuePhiNotificationWithDb(client, {
      siteId: binding.siteId,
      occasion: PHI_EMAIL_PROOF_OCCASION,
      recipient: { address: binding.address, locale },
      // The id, never the code: the outbox holds its parameters in plain text.
      params: { emailProofId: id },
    });
    if (!notificationId) throw new Error("The confirmation code's mail was not written down.");
    return { result: null, id, notificationId, expiresAt };
  });
  if (made.result) {
    if (made.limit) logLimited(binding, made.limit, input.clientAddress);
    return made.result;
  }

  const outcome = await attemptPhiNotificationNow(made.notificationId);
  if (outcome !== "sent") {
    // The outbox row finds the code replaced at the next drain and is dropped.
    await failPhiEmailProof(made.id);
    logRuntimeEvent("warn", "email_proof.send_failed", {
      message: "A confirmation code could not be sent.",
      ...logContext(binding, { notificationId: made.notificationId, client: clientKnown(input.clientAddress) }),
    });
    return { status: "failed" };
  }
  logRuntimeEvent("info", "email_proof.sent", {
    message: "A confirmation code was sent.",
    ...logContext(binding, { notificationId: made.notificationId, client: clientKnown(input.clientAddress) }),
  });
  return { status: "sent", expiresAt: made.expiresAt.toISOString(), resendAfterSeconds: PHI_EMAIL_PROOF_RESEND_SECONDS };
}

/** Judges a typed code. A right one gives the slot's proof, the same one each time it is typed. */
export async function confirmPhiEmailProofCode(
  binding: PhiEmailProofBinding,
  input: { code: string; clientAddress: string | null },
): Promise<PhisEmailProofConfirmResult> {
  if (input.clientAddress === null) noteUnknownVisitor(binding);
  const wait = await checkRateLimit(
    `email-proof:confirm:${binding.siteId}:${clientKeyOf(input.clientAddress)}`,
    PHI_EMAIL_PROOF_CONFIRMS_PER_MINUTE,
  );
  if (wait !== null) {
    logLimited(binding, "minute", input.clientAddress);
    return { status: "limited", retryAfterSeconds: Math.max(1, wait) };
  }
  const slot = slotOf(binding);
  // Counted before the comparison, so parallel guesses cannot pass the five.
  const counted = await countPhiEmailProofTry(slot);
  if (!counted) {
    const current = await readCurrentPhiEmailProof(getPool(), slot);
    if (current && !current.expired && current.attempts >= PHI_EMAIL_PROOF_ATTEMPTS) {
      logRuntimeEvent("warn", "email_proof.too_many_tries", {
        message: "A confirmation code was tried too many times.",
        ...logContext(binding, { client: clientKnown(input.clientAddress) }),
      });
      return { status: "too_many_tries" };
    }
    return { status: "expired" };
  }
  if (!isSamePhiEmailCode(input.code, openPhiEmailProofCode(counted.code))) return { status: "wrong" };
  const expiresAt = await confirmPhiEmailProof(counted.id, PHI_EMAIL_PROOF_TTL_SECONDS);
  if (!expiresAt) return { status: "expired" };
  return { status: "confirmed", proof: proofOf(counted.id), expiresAt: expiresAt.toISOString() };
}

/** Whether `proof` was given for exactly this binding and still stands. Reads only. */
export async function checkPhiEmailProof(binding: PhiEmailProofBinding, proof: string): Promise<PhisEmailProofState | null> {
  if (!/^[0-9a-f]{64}$/u.test(proof)) return null;
  const given = Buffer.from(proof, "hex");
  for (const row of await listProvenPhiEmailProofs(slotOf(binding))) {
    if (timingSafeEqual(given, digestPhiEmailProof("proof", row.id))) {
      return { confirmedAt: row.confirmedAt.toISOString(), expiresAt: row.expiresAt.toISOString() };
    }
  }
  return null;
}
