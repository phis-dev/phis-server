import { isPhiRecord } from "../helpers/record.ts";

/**
 * The field of an `area set` patch that is a Widget's content and not its config, or null. The content of a
 * Widget that has some is written from the file's `content`, so a patch of that field would change nothing.
 * A preset node nothing was written for keeps the field in its tree, where a patch does change it.
 */
export function findPhisAreaContentPatch(
  area: { tree: Record<string, unknown>; content: Record<string, unknown> },
  node: string,
  patch: Record<string, unknown>,
): string | null {
  const widgets = Array.isArray(area.tree.contentWidgets) ? area.tree.contentWidgets : [];
  const widget = widgets.find((entry: unknown) => isPhiRecord(entry) && entry.id === node);
  const binding = isPhiRecord(widget) ? widget.contentBinding : null;
  if (!isPhiRecord(binding) || typeof binding.sourceField !== "string" || !area.content[node]) return null;
  return Object.hasOwn(patch, binding.sourceField) ? binding.sourceField : null;
}
