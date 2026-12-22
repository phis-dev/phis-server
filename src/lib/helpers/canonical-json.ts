/** JSON with every object's keys sorted, so that equal values read as equal text. `undefined` reads as null. */
export function phiCanonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(phiCanonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${phiCanonicalJson((value as Record<string, unknown>)[key])}`).join(",")}}`;
  }
  return JSON.stringify(value ?? null);
}
