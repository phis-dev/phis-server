import "server-only";

import type { PoolClient } from "pg";

import {
  PHIS_NOTICE_KEYS_PER_TOPIC_MAX,
  PHIS_NOTICE_KEY_PATTERN,
  PHIS_NOTICE_PARAM_MAX_LENGTH,
  PHIS_NOTICES_OPEN_MAX,
  PhisNoticeFlag,
  PhisNoticeSeverity,
  type PhisNoticeState,
} from "@phis/contracts/notices";

import { enqueuePhiNotificationWithDb } from "@/db/notifications";
import {
  countOpenPhisNotices,
  escalatePhisNotice,
  claimPhisNoticeReminder,
  insertPhisNotice,
  listOpenPhisNotices,
  listPhisNoticeAddressees,
  listPhisNoticesDueForReminder,
  lockPhisNoticeSender,
  PHIS_NOTICE_MAIL_INTERVAL_HOURS,
  projectPhisNoticeState,
  readPhisNoticeForUpdate,
  reopenPhisNotice,
  repeatPhisNotice,
  resolveStoredPhisNotice,
  type PhisNoticeMessageMeta,
  type PhisStoredNotice,
} from "@/db/thread-notices";
import { readAvailablePhisProviderIds } from "@/lib/addons/capability-snapshot";
import { listPhiCountingLadders } from "@/lib/addons/ladders";
import { PHIS_NOTICE_REMINDER_DEDUPE_PREFIX } from "@/lib/constants/notifications";
import { getPool, withTransaction } from "@/lib/db";
import { logRuntimeEvent, normalizeLogThrowable } from "@/lib/log";

import { PHIS_STAFF_NOTICE_OCCASION, phisStaffNoticeMailArea, readPhisThreadsAreas } from "./occasion";
import { escapePhisNoticeMarkdown, renderPhisNoticeForThread } from "./render";
import { renderPhisNoticeEscalationLine } from "./words";
import { findPhiCoreNoticeTopic, type PhisNoticeTopic } from "./topics";

/**
 * Raising and resolving notices: one thread per sender, topic and key on a Site (design/THREADS.md,
 * "Notices"). Whoever sends -- an Add-on through `notices:v1`, Core through `raisePhiCoreNotice` -- comes
 * here with a topic it declared; nothing here takes an audience from a caller.
 *
 * - **raise** opens the thread, or counts a repeat of an open one (one statement: no new message, no unread,
 *   no mail; the message of the current raise shows the new values), or escalates an open one whose topic
 *   now declares a higher severity (a new message, unread again), or reopens a resolved one with a new message.
 * - **resolve** writes the closing lines, flags it Resolved and archives the thread.
 * - **mail** (`staff_notice`): on opening, reopening and escalating to a Warning or an Error, a reopening at
 *   most once a day; again once a day while it stays open (`remindOpenPhisNotices`); on resolving where the
 *   opening was mailed. Info is a thread only. Written to the outbox
 *   in the same transaction as the notice, to everybody it addresses then, each with the Area its link opens
 *   for them; the drain sends.
 */

export class PhisNoticeError extends Error {}

function refuse(message: string): never {
  throw new PhisNoticeError(message);
}

/** A reopening mails the audience at most once in this long. */
const REOPEN_MAIL_INTERVAL_MS = PHIS_NOTICE_MAIL_INTERVAL_HOURS * 60 * 60 * 1000;
/** The longest path a `path` value may be, as an occasion's. */
const PATH_MAX_LENGTH = 1024;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readKey(topic: PhisNoticeTopic, key: unknown) {
  if (key === undefined || key === null) return null;
  if (typeof key !== "string" || !PHIS_NOTICE_KEY_PATTERN.test(key)) {
    refuse(`The key of notice "${topic.name}" must match ${PHIS_NOTICE_KEY_PATTERN.source}.`);
  }
  return key;
}

/**
 * The values of a raise or a resolve, checked against the topic: every name one it declares, every name
 * the part's lines take present, each a string of at most `PHIS_NOTICE_PARAM_MAX_LENGTH` characters without
 * control characters, a `path` a Site-relative path. A raise takes the values of the subject and the
 * lines, a resolve those of the resolved lines; a value declared for the other part may be given and is kept.
 */
function readParams(topic: PhisNoticeTopic, params: unknown, part: "raise" | "resolve") {
  if (params === undefined && part === "resolve") params = {};
  if (!isRecord(params)) refuse(`The params of notice "${topic.name}" must be an object.`);
  const types = new Map(topic.parameters.map((parameter) => [parameter.name, parameter.type]));
  const values: Record<string, string> = {};
  for (const [name, value] of Object.entries(params)) {
    const type = types.get(name);
    if (!type) refuse(`Notice "${topic.name}" declares no parameter "${name}".`);
    if (typeof value !== "string") refuse(`Parameter "${name}" of notice "${topic.name}" is not a string.`);
    if (value.length > PHIS_NOTICE_PARAM_MAX_LENGTH || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(value)) {
      refuse(`Parameter "${name}" of notice "${topic.name}" is longer than ${PHIS_NOTICE_PARAM_MAX_LENGTH} characters or carries control characters.`);
    }
    // A browser reads `\` as `/`, so `/\host` and `//host` both leave the Site: no backslash anywhere.
    if (type === "path" && (
      !value.startsWith("/") || value[1] === "/" || value.length > PATH_MAX_LENGTH || /[\\\s<>\u0000-\u001f\u007f]/u.test(value)
    )) {
      refuse(`Parameter "${name}" of notice "${topic.name}" is not a Site-relative path.`);
    }
    values[name] = value;
  }
  const taken = part === "raise" ? [topic.subject, ...topic.lines] : topic.resolved;
  for (const name of new Set(taken.flatMap((line) => line.parameters ?? []))) {
    if (!(name in values)) refuse(`Parameter "${name}" of notice "${topic.name}" is missing.`);
  }
  return values;
}

/** The ladders that count on the Site now, read before the transaction: who the mail goes to depends on them. */
async function readCountingLadders(siteId: number) {
  return [...listPhiCountingLadders(await readAvailablePhisProviderIds(siteId)).keys()];
}

/**
 * Writes the mail of one notice message to everybody the notice addresses, on the notice's transaction. Each
 * row names the Area its link opens for that person (`phisStaffNoticeMailArea`): their Core roles come with
 * the addressees, the Areas running the threads Module are asked once for all of them.
 */
async function enqueueNoticeMail(
  db: Pick<PoolClient, "query">,
  input: { siteId: number; threadId: number; messageId: number; counting: readonly string[]; reminder?: boolean },
) {
  const recipients = await listPhisNoticeAddressees(db, input);
  if (recipients.length === 0) return 0;
  const threadsAreas = await readPhisThreadsAreas(db, input.siteId);
  for (const { userId, coreRoleFlags } of recipients) {
    await enqueuePhiNotificationWithDb(db, {
      siteId: input.siteId,
      occasion: PHIS_STAFF_NOTICE_OCCASION,
      recipient: { userId },
      params: { threadId: input.threadId, messageId: input.messageId, area: phisStaffNoticeMailArea({ coreRoleFlags, threadsAreas }),
        ...(input.reminder ? { reminder: true } : {}) },
      // One row per person and message: the key is unique per Site, not per recipient.
      // A reminder repeats the message on another day.
      dedupeKey: input.reminder
        ? `${PHIS_NOTICE_REMINDER_DEDUPE_PREFIX}${input.threadId}:${input.messageId}:${userId}:${new Date().toISOString().slice(0, 10)}`
        : `notice:${input.threadId}:${input.messageId}:${userId}`,
    });
  }
  return recipients.length;
}

function mailsOnOpening(topic: PhisNoticeTopic) {
  return topic.severity !== PhisNoticeSeverity.Info;
}

function refuseOverLimit(topic: PhisNoticeTopic, siteId: number, counts: { open: number; topicOpen: number }) {
  const reason = counts.open >= PHIS_NOTICES_OPEN_MAX
    ? `${topic.providerId} keeps ${PHIS_NOTICES_OPEN_MAX} notices open on this Site; resolve some before raising another.`
    : counts.topicOpen >= PHIS_NOTICE_KEYS_PER_TOPIC_MAX
      ? `Notice "${topic.name}" keeps ${PHIS_NOTICE_KEYS_PER_TOPIC_MAX} keys open on this Site; resolve some before raising another.`
      : null;
  if (reason) {
    logRuntimeEvent("warn", "notice.refused", {
      message: reason,
      pluginKey: topic.providerId,
      meta: { siteId, topic: topic.name, open: counts.open, topicOpen: counts.topicOpen },
    });
    refuse(reason);
  }
}

type NoticeDb = Pick<PoolClient, "query">;

/**
 * A raise on the transaction that holds the sender's lock: opens the thread, counts a repeat, or reopens it.
 * The words carry no reader's language (null), so rendering them asks nothing of the database.
 */
async function raiseLocked(
  client: NoticeDb,
  topic: PhisNoticeTopic,
  input: { siteId: number; key: string | null; params: Record<string, string>; counting: readonly string[] },
): Promise<PhisStoredNotice> {
  const { siteId, key, params, counting } = input;
  const existing = await readPhisNoticeForUpdate(client, { siteId, providerId: topic.providerId, topic: topic.name, key });
  if (existing && (existing.flags & PhisNoticeFlag.Resolved) === 0) {
    const lines = await renderPhisNoticeForThread(topic, "lines", params, null);
    if (topic.severity > existing.severity) {
      return escalateLocked(client, topic, existing, { siteId, key, params, counting, lines });
    }
    // The same or a lower severity: counted, the field follows the declaration, nobody is told.
    return repeatPhisNotice(client, { threadId: existing.threadId, audience: topic.audience, severity: topic.severity, params, lines });
  }
  refuseOverLimit(topic, siteId, await countOpenPhisNotices(client, { siteId, providerId: topic.providerId, topic: topic.name }));
  const [subject, body] = await Promise.all([
    renderPhisNoticeForThread(topic, "subject", params, null),
    renderPhisNoticeForThread(topic, "lines", params, null),
  ]);
  const message = (event: PhisNoticeMessageMeta["event"]) => ({
    bodyText: body.text,
    bodyMarkdown: body.markdown,
    sourceLang: topic.sourceLocale,
    meta: { topic: topic.name, key, event, params } satisfies PhisNoticeMessageMeta,
  });
  if (!existing) {
    const mailed = mailsOnOpening(topic);
    const opened = await insertPhisNotice(client, {
      siteId, providerId: topic.providerId, topic: topic.name, key, audience: topic.audience,
      severity: topic.severity, params, subject: subject.text, message: message("opened"), mailed,
    });
    if (mailed) {
      await enqueueNoticeMail(client, { siteId, threadId: opened.notice.threadId, messageId: opened.messageId, counting });
    }
    return opened.notice;
  }
  const mailed = mailsOnOpening(topic) && (
    existing.lastMailedAt === null || Date.now() - Date.parse(existing.lastMailedAt) >= REOPEN_MAIL_INTERVAL_MS
  );
  const reopened = await reopenPhisNotice(client, {
    threadId: existing.threadId, audience: topic.audience, severity: topic.severity, params,
    message: message("reopened"), mailed,
  });
  if (mailed) {
    await enqueueNoticeMail(client, { siteId, threadId: existing.threadId, messageId: reopened.messageId, counting });
  }
  return reopened.notice;
}

/**
 * An open notice whose topic now declares a higher severity (its sender raised it to a Warning or an Error
 * since): Core's line "Escalated to <severity>." and the topic's lines as a new message, unread again for
 * everybody addressed, and mailed where the new severity is mailed on opening -- whenever it rises, as a
 * severity rises once and the daily limit is the reopening's.
 */
async function escalateLocked(
  client: NoticeDb,
  topic: PhisNoticeTopic,
  existing: PhisStoredNotice,
  input: { siteId: number; key: string | null; params: Record<string, string>; counting: readonly string[]; lines: { text: string; markdown: string } },
): Promise<PhisStoredNotice> {
  const { siteId, key, params, counting, lines } = input;
  const line = await renderPhisNoticeEscalationLine(topic.severity, null);
  const mailed = mailsOnOpening(topic);
  const escalated = await escalatePhisNotice(client, {
    threadId: existing.threadId, audience: topic.audience, severity: topic.severity, params, mailed,
    message: {
      bodyText: `${line}\n\n${lines.text}`,
      bodyMarkdown: `${escapePhisNoticeMarkdown(line)}\n\n${lines.markdown}`,
      sourceLang: topic.sourceLocale,
      meta: { topic: topic.name, key, event: "escalated", params, severity: topic.severity },
    },
  });
  if (mailed) {
    await enqueueNoticeMail(client, { siteId, threadId: existing.threadId, messageId: escalated.messageId, counting });
  }
  return escalated.notice;
}

/** A resolve on the transaction that holds the sender's lock; null where none is open. */
async function resolveLocked(
  client: NoticeDb,
  topic: PhisNoticeTopic,
  input: { siteId: number; key: string | null; params: Record<string, string>; counting: readonly string[] },
): Promise<PhisStoredNotice | null> {
  const { siteId, key, params, counting } = input;
  const existing = await readPhisNoticeForUpdate(client, { siteId, providerId: topic.providerId, topic: topic.name, key });
  if (!existing || (existing.flags & PhisNoticeFlag.Resolved) !== 0) return null;
  const body = await renderPhisNoticeForThread(topic, "resolved", params, null);
  const mailed = existing.lastMailedAt !== null && Date.parse(existing.lastMailedAt) >= Date.parse(existing.firstRaisedAt);
  const resolved = await resolveStoredPhisNotice(client, {
    threadId: existing.threadId,
    message: {
      bodyText: body.text,
      bodyMarkdown: body.markdown,
      sourceLang: topic.sourceLocale,
      meta: { topic: topic.name, key, event: "resolved", params },
    },
    mailed,
  });
  if (mailed) {
    await enqueueNoticeMail(client, { siteId, threadId: existing.threadId, messageId: resolved.messageId, counting });
  }
  return resolved.notice;
}

/**
 * Raises a notice of `topic` on a Site: opens its thread, counts a repeat, or reopens it (see above).
 * Answers its state. Refused for a key off the pattern, values the topic does not take or misses, and a
 * new or reopened notice beyond `PHIS_NOTICES_OPEN_MAX` open ones of the sender or
 * `PHIS_NOTICE_KEYS_PER_TOPIC_MAX` keys of the topic (logged as `notice.refused`).
 */
export async function raisePhisNotice(
  topic: PhisNoticeTopic,
  input: { siteId: number; key?: unknown; params: unknown },
): Promise<PhisNoticeState> {
  const key = readKey(topic, input.key);
  const params = readParams(topic, input.params, "raise");
  const counting = await readCountingLadders(input.siteId);
  const notice = await withTransaction(async (client) => {
    await lockPhisNoticeSender(client, input.siteId, topic.providerId);
    return raiseLocked(client, topic, { siteId: input.siteId, key, params, counting });
  });
  return projectPhisNoticeState(notice);
}

/**
 * Resolves the open notice of `topic` and key on a Site with the topic's resolved lines; null where none is
 * open, so a sender may resolve what it is not sure it raised. Mails where the opening was mailed (a mail
 * since it was last (re)opened).
 */
export async function resolvePhisNotice(
  topic: PhisNoticeTopic,
  input: { siteId: number; key?: unknown; params?: unknown },
): Promise<PhisNoticeState | null> {
  const key = readKey(topic, input.key);
  const params = readParams(topic, input.params, "resolve");
  const counting = await readCountingLadders(input.siteId);
  const notice = await withTransaction(async (client) => {
    await lockPhisNoticeSender(client, input.siteId, topic.providerId);
    return resolveLocked(client, topic, { siteId: input.siteId, key, params, counting });
  });
  return notice ? projectPhisNoticeState(notice) : null;
}

/**
 * Mails every open Warning and Error to those it addresses now, once a day while it stays open, whoever sent it
 * (owner 2026-12-25): the first mail is read once and forgotten, the cause is still there. No message is written
 * and nobody's unread moves. Called by `notifications.deliver`; never throws, one notice failing is logged and
 * the others go on. Answers how many notices were mailed again.
 */
export async function remindOpenPhisNotices(): Promise<number> {
  let reminded = 0;
  try {
    const counting = new Map<number, readonly string[]>();
    for (const { siteId, threadId } of await listPhisNoticesDueForReminder(getPool())) {
      try {
        if (!counting.has(siteId)) counting.set(siteId, await readCountingLadders(siteId));
        reminded += await withTransaction(async (client) => {
          const claimed = await claimPhisNoticeReminder(client, threadId);
          if (!claimed) return 0;
          await enqueueNoticeMail(client, { siteId, threadId, messageId: claimed.messageId, counting: counting.get(siteId)!, reminder: true });
          return 1;
        });
      } catch (error) {
        logRuntimeEvent("error", "notice.reminder_failed", {
          message: "An open notice could not be mailed again.", error: normalizeLogThrowable(error), meta: { siteId, threadId },
        });
      }
    }
  } catch (error) {
    logRuntimeEvent("error", "notice.reminder_failed", { message: "The open notices could not be read.", error: normalizeLogThrowable(error) });
  }
  return reminded;
}

/** One sender's open notices on a Site, oldest first. */
export async function listOpenPhisNoticeStates(siteId: number, providerId: string): Promise<PhisNoticeState[]> {
  return (await listOpenPhisNotices(getPool(), siteId, providerId)).map(projectPhisNoticeState);
}

function requireCoreTopic(name: string) {
  const topic = findPhiCoreNoticeTopic(name);
  if (!topic) throw new Error(`Core declares no notice topic "${name}".`);
  return topic;
}

/**
 * Raises one of Core's own notices (`core-topics.ts`) under `@phis/server/core`. Core's code names a topic
 * it declared; an undeclared one is a programming error.
 */
export async function raisePhiCoreNotice(input: { siteId: number; topic: string; key?: string | null; params: Record<string, string> }) {
  return raisePhisNotice(requireCoreTopic(input.topic), input);
}

/** Resolves one of Core's own notices; null where none is open. */
export async function resolvePhiCoreNotice(input: { siteId: number; topic: string; key?: string | null; params?: Record<string, string> }) {
  return resolvePhisNotice(requireCoreTopic(input.topic), input);
}

/** What `settlePhiCoreNotice` writes: a raise with these values, a resolve with these, or nothing. */
export type PhiCoreNoticeDecision = { raise: Record<string, string> } | { resolve: Record<string, string> } | null;

/**
 * Raises or resolves one of Core's notices by a fact read under the sender's lock, on the transaction that
 * writes it: `decide` reads the fact on that transaction's connection. A caller that counted before the lock
 * -- a run of the tax sources that found changes waiting, a person who decided the last one -- could write
 * its answer after the other's and leave a notice resolved while something waits, or reopened while nothing
 * does. Under the lock the last writer reads what the others committed. Answers the notice's state, null
 * where nothing was written.
 */
export async function settlePhiCoreNotice(input: {
  siteId: number;
  topic: string;
  key?: string | null;
  decide: (db: NoticeDb) => Promise<PhiCoreNoticeDecision>;
}): Promise<PhisNoticeState | null> {
  const topic = requireCoreTopic(input.topic);
  const key = readKey(topic, input.key);
  const counting = await readCountingLadders(input.siteId);
  const notice = await withTransaction(async (client) => {
    await lockPhisNoticeSender(client, input.siteId, topic.providerId);
    const decision = await input.decide(client);
    if (decision === null) return null;
    const scope = { siteId: input.siteId, key, counting };
    return "raise" in decision
      ? raiseLocked(client, topic, { ...scope, params: readParams(topic, decision.raise, "raise") })
      : resolveLocked(client, topic, { ...scope, params: readParams(topic, decision.resolve, "resolve") });
  });
  return notice ? projectPhisNoticeState(notice) : null;
}
