import "server-only";

import type { PhisAddonOccasionLine } from "@phis/contracts/addon";

import { isPhiSameWrittenLanguage } from "@/lib/locale";
import { translateWithCache } from "@/lib/translations";

import type { PhisNoticeTopic } from "./topics";

/**
 * A topic's words in one reader's language, with its values put in.
 *
 * As an occasion's (`renderPhiAddonOccasion`): each line is translated as the unparameterised sentence --
 * cached under the sender, the topic and the line, in the sender's source language -- and the values are
 * put in afterwards, in one pass, so `%1` never eats the start of `%10` and a value is never read for
 * placeholders. Whoever renders decides what a value becomes: the thread a Markdown link for a `path`,
 * the mail an absolute address.
 */

export type PhisNoticePart = "subject" | "lines" | "resolved";

function partLines(topic: PhisNoticeTopic, part: PhisNoticePart): readonly PhisAddonOccasionLine[] {
  return part === "subject" ? [topic.subject] : part === "lines" ? topic.lines : topic.resolved;
}

function context(topic: PhisNoticeTopic, part: PhisNoticePart, index: number) {
  const base = `${topic.providerId} ${topic.name} notice`;
  return part === "subject" ? `${base} subject` : `${base} ${part === "lines" ? "line" : "resolved line"} ${index + 1}`;
}

/** The lines of one part, translated into `locale` (null or the source language: as written). */
export async function translatePhisNoticeLines(topic: PhisNoticeTopic, part: PhisNoticePart, locale: string | null) {
  const lines = partLines(topic, part);
  const asWritten = locale === null || isPhiSameWrittenLanguage(locale, topic.sourceLocale);
  const texts = await Promise.all(lines.map((line, index) => asWritten
    ? line.text
    : translateWithCache({ locale, sourceLocale: topic.sourceLocale, msg: line.text, ctx: context(topic, part, index) })));
  return lines.map((line, index) => ({ text: texts[index] ?? line.text, parameters: line.parameters ?? [] }));
}

/** `%1`, `%2`, ... of one line replaced, in one pass, by what `value` makes of the parameter it names. */
export function substitutePhisNoticeLine(
  line: { text: string; parameters: readonly string[] },
  value: (name: string) => string,
  escape: (text: string) => string = (text) => text,
) {
  const escaped = escape(line.text);
  return escaped.replace(/%(\d+)/gu, (token, digits: string) => {
    const name = line.parameters[Number(digits) - 1];
    return name === undefined ? token : value(name);
  });
}

const MARKDOWN_PUNCTUATION = /[\\`*_{}[\]()#+\-.!|<>~]/gu;

/** Text that Markdown shows as written: every punctuation mark it could read as syntax escaped. */
export function escapePhisNoticeMarkdown(text: string) {
  return text.replace(MARKDOWN_PUNCTUATION, "\\$&");
}

/**
 * Translated lines of one part as a thread shows them: plain text with values as written, and Markdown with
 * a `path` value made a link to that Site path -- the one form a reader on any Area can follow. Lines are
 * paragraphs.
 */
export function formatPhisNoticeForThread(
  topic: PhisNoticeTopic,
  lines: readonly { text: string; parameters: readonly string[] }[],
  params: Readonly<Record<string, string>>,
) {
  const types = new Map(topic.parameters.map((parameter) => [parameter.name, parameter.type]));
  const raw = (name: string) => params[name] ?? "";
  const asMarkdown = (name: string) => {
    const value = raw(name);
    return types.get(name) === "path" ? `[${escapePhisNoticeMarkdown(value)}](<${value}>)` : escapePhisNoticeMarkdown(value);
  };
  return {
    text: lines.map((line) => substitutePhisNoticeLine(line, raw)).join("\n\n"),
    markdown: lines.map((line) => substitutePhisNoticeLine(line, asMarkdown, escapePhisNoticeMarkdown)).join("\n\n"),
  };
}

/** The words of one part as a thread shows them, in `locale` (null: as written). */
export async function renderPhisNoticeForThread(
  topic: PhisNoticeTopic,
  part: PhisNoticePart,
  params: Readonly<Record<string, string>>,
  locale: string | null,
) {
  return formatPhisNoticeForThread(topic, await translatePhisNoticeLines(topic, part, locale), params);
}
