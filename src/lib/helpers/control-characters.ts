/*
 * Text people type that the operator's `phis` prints into a terminal: an Add-on request's note, a token's
 * label, a person's name, what a Site host reports. An escape sequence or a line break in it could hide a line
 * of a listing or forge one. Refused where it is typed, and neutralised again where it is printed, for rows
 * written before and names that came from elsewhere. Pure: the CLI and the server share it.
 */

/** C0 and C1 controls, DEL, the line and paragraph separators, and the marks that reorder a line. */
const UNPRINTABLE = /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069]/gu;

/** Whether a one-line value holds a character that is refused; with `lines`, line breaks and tabs are allowed. */
export function hasPhiControlCharacters(value: string, options: { lines?: boolean } = {}) {
  const checked = options.lines ? value.replace(/[\t\n\r]/gu, "") : value;
  return checked.search(UNPRINTABLE) !== -1;
}

/** The value as one printable line: breaks and tabs become a space, every other refused character `?`. */
export function toPhiPrintable(value: string) {
  return value.replace(/\r\n|[\t\n\r\u2028\u2029]/gu, " ").replace(UNPRINTABLE, "?");
}

/**
 * JSON text for a terminal: `JSON.stringify` escapes C0 and leaves DEL, C1 and the reordering marks as they
 * are; escaped here, the parsed value is the same.
 */
export function escapePhiJsonForTerminal(json: string) {
  return json.replace(
    /[\u007f-\u009f\u061c\u200e\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069]/gu,
    (character) => `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
}
