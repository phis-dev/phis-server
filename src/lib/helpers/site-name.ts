import { hasPhiControlCharacters } from "./control-characters.ts";

/*
 * A Site's name, as every writer of `phis.sites.name` takes it. It is printed into terminals, mail headers
 * (it is the sender's name too) and unit files, so it is one line without control characters. Pure: the CLI
 * and the server share it.
 */

export const PHI_SITE_NAME_CONTROL_CHARACTERS = "A Site's name holds no line breaks or other control characters.";

export function readPhiSiteName(value: string) {
  const name = value.trim();
  if (!name) throw new Error("A Site needs a name.");
  if (hasPhiControlCharacters(name)) throw new Error(PHI_SITE_NAME_CONTROL_CHARACTERS);
  return name;
}
