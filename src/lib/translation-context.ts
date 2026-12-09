export type TranslationContextFlag = "html" | "extern";

const TRANSLATION_CONTEXT_FLAG_ORDER = ["html", "extern"] as const satisfies readonly TranslationContextFlag[];
const TRANSLATION_CONTEXT_FLAG_SET = new Set<string>(TRANSLATION_CONTEXT_FLAG_ORDER);

export type ParsedTranslationContext = {
  flags: TranslationContextFlag[];
  providerContext: string;
};

export function parseTranslationContext(input?: string | null): ParsedTranslationContext {
  const context = input?.trim() ?? "";
  if (!context.startsWith("[")) {
    return { flags: [], providerContext: context };
  }

  const closingIndex = context.indexOf("]");
  if (closingIndex < 1) {
    throw new Error("Invalid translation context flag envelope.");
  }

  const rawFlags = context.slice(1, closingIndex).split(":").filter(Boolean);
  if (rawFlags.length === 0 || rawFlags.some((flag) => !TRANSLATION_CONTEXT_FLAG_SET.has(flag))) {
    throw new Error("Unknown translation context flag.");
  }

  const flags = TRANSLATION_CONTEXT_FLAG_ORDER.filter((flag) => rawFlags.includes(flag));
  if (rawFlags.length !== new Set(rawFlags).size) {
    throw new Error("Duplicate translation context flag.");
  }

  return {
    flags: [...flags],
    providerContext: context.slice(closingIndex + 1).trim(),
  };
}

export function buildTranslationContext(input: {
  context?: string | null;
  flags?: readonly TranslationContextFlag[];
}) {
  const parsed = parseTranslationContext(input.context);
  const requestedFlags = input.flags ?? [];
  if (requestedFlags.some((flag) => !TRANSLATION_CONTEXT_FLAG_SET.has(flag))) {
    throw new Error("Unknown translation context flag.");
  }

  const flags = TRANSLATION_CONTEXT_FLAG_ORDER.filter(
    (flag) => parsed.flags.includes(flag) || requestedFlags.includes(flag),
  );
  const envelope = flags.length > 0 ? `[${flags.join(":")}]` : "";
  const context = `${envelope}${parsed.providerContext}`;
  if (context.length > 128) {
    throw new Error("Translation context exceeds 128 characters.");
  }

  return context;
}

export function getProviderTranslationContext(input?: string | null) {
  return parseTranslationContext(input).providerContext || undefined;
}

export function hasTranslationContextFlag(
  input: string | null | undefined,
  flag: TranslationContextFlag,
) {
  return parseTranslationContext(input).flags.includes(flag);
}

/** The longest stored translation context, in characters. */
export const TRANSLATION_CONTEXT_MAX_LENGTH = 128;

/**
 * The stored context of an Add-on's words: `<addonId>: <context>`, or just `<addonId>` when the Add-on names
 * no context (undefined, null, empty or whitespace only). The one place Core builds it (`translations:v1`,
 * a billing renderer's words). A context opening with `[` is refused (it would read as a flag envelope), and
 * the length limit is checked against the final string.
 */
export function buildAddonTranslationContext(addonId: string, context?: string | null) {
  const word = context?.trim() ?? "";
  if (word.startsWith("[")) {
    throw new Error("An Add-on's translation context must not start with [.");
  }
  const stored = word === "" ? addonId : `${addonId}: ${word}`;
  if (stored.length > TRANSLATION_CONTEXT_MAX_LENGTH) {
    throw new Error(`Translation context exceeds ${TRANSLATION_CONTEXT_MAX_LENGTH} characters.`);
  }
  return stored;
}
