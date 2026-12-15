import "server-only";

import { readPhisNoticeByThread, readPhisNoticeMessage } from "@/db/thread-notices";
import { PhisNoticeFlag } from "@phis/contracts/notices";
import { PHI_CORE_ACCOUNTING_LADDER } from "@/lib/authorization";
import { escapeHtml } from "@/lib/email-templates";
import { getPool } from "@/lib/db";
import { PHI_CANONICAL_SOURCE_LOCALE, normalizeLocale } from "@/lib/locale";
import { translateWithCache } from "@/lib/translations";

import { substitutePhisNoticeLine, translatePhisNoticeLines } from "./render";
import { findPhisNoticeTopic } from "./topics";

/**
 * Core's occasion `staff_notice`: the mail that tells a notice's audience it was opened, reopened or
 * resolved (design/NOTIFICATIONS.md; design/THREADS.md, "Notices"). The outbox row names the thread and the
 * message; the words are read when the mail is sent -- Core's frame in Core's words, the topic's subject and
 * the lines of that message in the reader's language, and a link to the conversation in the Area of the
 * audience: Accounting for `core:accounting`, Admin otherwise.
 */
export const PHIS_STAFF_NOTICE_OCCASION = "staff_notice";

const WORDS = {
  subjectResolved: "Resolved: %1",
  salutation: "Hello %1,",
  opened: "Something at %1 needs a person:",
  reopened: "This needs a person at %1 again:",
  resolved: "This was resolved at %1:",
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
  if (threadId === null || messageId === null) return { drop: "The notice mail names no thread and message." };
  const pool = getPool();
  const [notice, message] = await Promise.all([
    readPhisNoticeByThread(pool, input.siteId, threadId),
    readPhisNoticeMessage(pool, threadId, messageId),
  ]);
  if (!notice || !message) return { drop: "The notice is gone." };
  const event = message.meta.event;
  if (event !== "resolved" && (notice.flags & PhisNoticeFlag.Resolved) !== 0) {
    return { drop: "The notice was resolved before its mail went out." };
  }
  const topic = findPhisNoticeTopic(notice.providerId, notice.topic);
  if (!topic) return { drop: `${notice.providerId} no longer declares the notice topic ${notice.topic}.` };

  const locale = normalizeLocale(input.locale);
  const translate = (msg: string, ctx: string) =>
    locale === PHI_CANONICAL_SOURCE_LOCALE ? Promise.resolve(msg) : translateWithCache({ locale, msg, ctx });
  const [[subject], lines, frameSubject, salutation, intro, link] = await Promise.all([
    translatePhisNoticeLines(topic, "subject", locale),
    translatePhisNoticeLines(topic, event === "resolved" ? "resolved" : "lines", locale),
    event === "resolved" ? translate(WORDS.subjectResolved, "staff notice email subject resolved") : Promise.resolve("%1"),
    translate(WORDS.salutation, "email salutation"),
    translate(WORDS[event], `staff notice email ${event}`),
    translate(WORDS.link, "staff notice email conversation link"),
  ]);

  const base = input.publicBaseUrl.trim().replace(/\/+$/u, "");
  const area = notice.audience.ladderKey === PHI_CORE_ACCOUNTING_LADDER ? "accounting" : "admin";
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
