/** `%`, `_` and `\` are a LIKE's own; a search names them literally. */
export function escapePhiLike(term: string) {
  return term.replace(/[\\%_]/g, "\\$&");
}

/** The LIKE / ILIKE pattern that finds `term` anywhere, taken literally. */
export function phiLikePattern(term: string) {
  return `%${escapePhiLike(term)}%`;
}
