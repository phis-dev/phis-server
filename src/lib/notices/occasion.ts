import "server-only";

import type { PoolClient } from "pg";

import { canPhiCoreRolesEnterArea, readPhiCmsAreaKeyByBit, type PhiCmsAreaKey } from "@phis/contracts/cms";
import { PhisNoticeFlag } from "@phis/contracts/notices";

import { listPhiAreasRunningModuleWithDb } from "@/db/site-active-modules";
import { readPhisNoticeByThread, readPhisNoticeMessage } from "@/db/thread-notices";
import { escapeHtml } from "@/lib/email-templates";
import { getPool } from "@/lib/db";
import { PHI_CANONICAL_SOURCE_LOCALE, normalizeLocale } from "@/lib/locale";
import { translateWithCache } from "@/lib/translations";

import { substitutePhisNoticeLine, translatePhisNoticeLines } from "./render";
import { findPhisNoticeTopic } from "./topics";
import { renderPhisNoticeEscalationLine } from "./words";

/**
 * Core's occasion `staff_notice`: the mail that tells a notice's audience it was opened, reopened, is still open or
 * resolved (design/NOTIFICATIONS.md; design/THREADS.md, "Notices"). The outbox row names the thread, the
 * message and the Area the link opens for its recipient; the words are read when the mail is sent -- Core's
 * frame in Core's words, the topic's subject and the lines of that message in the reader's language, and a
 * link to the conversation in that Area.
 */
export const PHIS_STAFF_NOTICE_OCCASION = "staff_notice";

/** The Module whose `/conversations` Page a notice mail links to. */
export const PHIS_THREADS_MODULE_ID = "@phis/ui/modules/threads";

/** The staff Areas a notice mail links into, in the order they are tried; the App when none fits. */
const MAIL_AREAS = ["accounting", "admin"] as const satisfies readonly PhiCmsAreaKey[];

/** Where a notice mail's link may lead: a staff Area of `MAIL_AREAS`, or the App. */
export type PhisStaffNoticeMailArea = (typeof MAIL_AREAS)[number] | "app";

/** The Areas of a Site whose published Modules run the threads Module, by name. Asked once per mail written. */
export async function readPhisThreadsAreas(db: Pick<PoolClient, "query">, siteId: number): Promise<ReadonlySet<PhiCmsAreaKey>> {
  const bits = await listPhiAreasRunningModuleWithDb(db, siteId, PHIS_THREADS_MODULE_ID);
  return new Set(bits.map((bit) => readPhiCmsAreaKeyByBit(bit)).filter((key): key is PhiCmsAreaKey => key !== null));
}

/**
 * The Area one person's notice mail links into: the first of Accounting and Admin that they may enter (their
 * effective Core roles, the Admin entering every Area) and where the threads Module runs, so the link opens
 * a conversations Page they are let into. Otherwise the App, which every signed-in person enters and where
 * a person's conversations are listed as well.
 */
export function phisStaffNoticeMailArea(input: { coreRoleFlags: number; threadsAreas: ReadonlySet<PhiCmsAreaKey> }): PhisStaffNoticeMailArea {
  for (const area of MAIL_AREAS) {
    if (input.threadsAreas.has(area) && canPhiCoreRolesEnterArea(area, { authenticated: true, coreRoleFlags: input.coreRoleFlags })) {
      return area;
    }
  }
  return "app";
}

function readMailArea(value: unknown): PhisStaffNoticeMailArea | null {
  return value === "app" || (MAIL_AREAS as readonly unknown[]).includes(value) ? value as PhisStaffNoticeMailArea : null;
}

const WORDS = {
  subjectResolved: "Resolved: %1",
  subjectEscalated: "Escalated: %1",
  subjectReminder: "Still open: %1",
  salutation: "Hello %1,",
  opened: "Something at %1 needs a person:",
  reopened: "This needs a person at %1 again:",
  escalated: "This became more urgent at %1:",
  resolved: "This was resolved at %1:",
  reminder: "This still needs a person at %1:",
  link: "The conversation: %1",
};

export type PhisStaffNoticeMail = { subject: string; text: string; html: string };
export type PhisStaffNoticeMailDrop = { drop: string };

function readId(value: unknown) {
  const id = typeof value === "number" ? value : typeof value === "string" ? Number(value) : NaN;
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}

/**
 * The mail of one notice message as the drain sends it, or why it is not sent: the notice or the message
 * is gone, the sender no longer declares the topic, or a notice resolved before the mail of its opening
 * went out (the resolve mails on its own where that is owed).
 */
export async function composePhisStaffNoticeMail(input: {
  siteId: number;
  siteName: string;
  params: Readonly<Record<string, unknown>>;
  locale: string;
  recipientName: string;
  publicBaseUrl: string;
}): Promise<PhisStaffNoticeMail | PhisStaffNoticeMailDrop> {
  const threadId = readId(input.params.threadId);
  const messageId = readId(input.params.messageId);
  const area = readMailArea(input.params.area);
  if (threadId === null || messageId === null) return { drop: "The notice mail names no thread and message." };
  if (area === null) return { drop: "The notice mail names no Area to link to." };
  const pool = getPool();
  const [notice, message] = await Promise.all([
    readPhisNoticeByThread(pool, input.siteId, threadId),
    readPhisNoticeMessage(pool, threadId, messageId),
  ]);
  if (!notice || !message) return { drop: "The notice is gone." };
  const event = message.meta.event;
  // The daily mail of a notice still open: the current message again, in a frame that says so.
  const reminder = input.params.reminder === true;
  if (event !== "resolved" && (notice.flags & PhisNoticeFlag.Resolved) !== 0) {
    return { drop: "The notice was resolved before its mail went out." };
  }
  const topic = findPhisNoticeTopic(notice.providerId, notice.topic);
  if (!topic) return { drop: `${notice.providerId} no longer declares the notice topic ${notice.topic}.` };

  const locale = normalizeLocale(input.locale);
  const translate = (msg: string, ctx: string) =>
    locale === PHI_CANONICAL_SOURCE_LOCALE ? Promise.resolve(msg) : translateWithCache({ locale, msg, ctx });
  const [[subject], topicLines, frameSubject, salutation, intro, link, escalation] = await Promise.all([
    translatePhisNoticeLines(topic, "subject", locale),
    translatePhisNoticeLines(topic, event === "resolved" ? "resolved" : "lines", locale),
    reminder ? translate(WORDS.subjectReminder, "staff notice email subject reminder")
      : event === "resolved" ? translate(WORDS.subjectResolved, "staff notice email subject resolved")
      : event === "escalated" ? translate(WORDS.subjectEscalated, "staff notice email subject escalated") : Promise.resolve("%1"),
    translate(WORDS.salutation, "email salutation"),
    translate(WORDS[reminder ? "reminder" : event], `staff notice email ${reminder ? "reminder" : event}`),
    translate(WORDS.link, "staff notice email conversation link"),
    event === "escalated" && message.meta.severity !== undefined ? renderPhisNoticeEscalationLine(message.meta.severity, locale) : Promise.resolve(null),
  ]);
  // An escalation says so first, in Core's words, then the topic's lines.
  const lines = escalation === null ? topicLines : [{ text: escalation, parameters: [] as string[] }, ...topicLines];

  const base = input.publicBaseUrl.trim().replace(/\/+$/u, "");
  const conversation = `${base}/${area}/conversations?thread=${threadId}`;
  const types = new Map(topic.parameters.map((parameter) => [parameter.name, parameter.type]));
  const raw = (values: Readonly<Record<string, string>>) => (name: string) => values[name] ?? "";
  // A path becomes an address on the Site's own public URL, so a notice cannot point a Site's mail elsewhere.
  const asText = (values: Readonly<Record<string, string>>) => (name: string) =>
    types.get(name) === "path" ? `${base}${values[name] ?? ""}` : values[name] ?? "";
  const asHtml = (values: Readonly<Record<string, string>>) => (name: string) => {
    if (types.get(name) !== "path") return escapeHtml(values[name] ?? "");
    const url = escapeHtml(`${base}${values[name] ?? ""}`);
    return `<a href="${url}">${url}</a>`;
  };

  const subjectText = substitutePhisNoticeLine(subject!, raw(notice.params));
  const frame = (text: string, value: string) => text.replaceAll("%1", value);
  const textParagraphs = [
    frame(salutation, input.recipientName),
    frame(intro, input.siteName),
    ...lines.map((line) => substitutePhisNoticeLine(line, asText(message.meta.params))),
    frame(link, conversation),
  ];
  const htmlParagraphs = [
    escapeHtml(frame(salutation, input.recipientName)),
    escapeHtml(frame(intro, input.siteName)),
    ...lines.map((line) => substitutePhisNoticeLine(line, asHtml(message.meta.params), escapeHtml)),
    escapeHtml(link).replaceAll("%1", `<a href="${escapeHtml(conversation)}">${escapeHtml(conversation)}</a>`),
  ];
  return {
    subject: frame(frameSubject, subjectText),
    text: textParagraphs.join("\n\n"),
    html: htmlParagraphs.map((paragraph) => `<p>${paragraph}</p>`).join(""),
  };
}
