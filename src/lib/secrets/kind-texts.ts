import "server-only";

import type { PhisSecretKindViewV1 } from "@phis/contracts/addon";

import { logRuntimeEvent, normalizeLogThrowable } from "@/lib/log";
import { translateBatchWithCache } from "@/lib/translations";

/** The texts of one kind, in the order they are sent: label, description, then label and description of each field. */
function textsOf(view: PhisSecretKindViewV1): string[] {
  return [
    view.kind.label,
    view.kind.description,
    ...view.kind.fields.flatMap((field) => [field.label, field.description ?? ""]),
  ];
}

/**
 * The kinds' labels and descriptions, and their fields' labels and descriptions, in the reader's language.
 * One batch per Add-on, translated from the Add-on's `sourceLocale` through the platform catalogue as its
 * other manifest words are (context `<addon> secret kind`); the same way `GET /api/site/grants` translates a
 * ladder's duties. Field names, flags and keys are identifiers and stay. An empty description stays empty.
 * A translation that fails leaves the words as written: the list is still right, only less readable.
 */
export async function translatePhisSecretKindViews(
  views: readonly PhisSecretKindViewV1[],
  sourceLocales: ReadonlyMap<string, string | undefined>,
  locale: string | null,
): Promise<PhisSecretKindViewV1[]> {
  if (!locale || views.length === 0) return [...views];
  const addonIds = [...new Set(views.map((view) => view.addonId))];
  const done = new Map<PhisSecretKindViewV1, PhisSecretKindViewV1>();
  await Promise.all(addonIds.map(async (addonId) => {
    const own = views.filter((view) => view.addonId === addonId);
    const texts = own.flatMap(textsOf);
    // Empty descriptions are not sent; they are put back by position.
    const sent = texts.filter((text) => text !== "");
    try {
      const translated = sent.length === 0 ? [] : await translateBatchWithCache({
        locale, sourceLocale: sourceLocales.get(addonId) || undefined, msgs: sent, ctx: `${addonId} secret kind`,
      });
      let at = 0;
      const next = (written: string) => (written === "" ? "" : translated[at++] ?? written);
      for (const view of own) {
        const label = next(view.kind.label);
        const description = next(view.kind.description);
        done.set(view, {
          ...view,
          kind: {
            ...view.kind, label, description,
            fields: view.kind.fields.map((field) => {
              const fieldLabel = next(field.label);
              const fieldDescription = next(field.description ?? "");
              return { ...field, label: fieldLabel, ...(field.description === undefined ? {} : { description: fieldDescription }) };
            }),
          },
        });
      }
    } catch (error) {
      logRuntimeEvent("warn", "secrets.kinds.translate_failed", {
        message: "Credential kind texts could not be translated; answered in the Add-on's source language.",
        meta: { addonId, locale },
        error: normalizeLogThrowable(error),
      });
    }
  }));
  return views.map((view) => done.get(view) ?? view);
}
