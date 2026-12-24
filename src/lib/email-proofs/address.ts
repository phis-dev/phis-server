import { domainToASCII, domainToUnicode } from "node:url";

/*
 * The one address `email-proof:v1` keys by and mails to (SERVER_ADDONS.md, "The address"). Every spelling a
 * mail library or a mail server would take to the same place becomes the same text here, or is refused: what
 * the limits count is what is delivered to.
 */

const ADDRESS_MAX_LENGTH = 320;
/** Cut off before anything normalises it. */
const INPUT_MAX_LENGTH = 1_000;
const LOCAL_MAX_LENGTH = 64;
/** Controls, format characters, spaces of every kind, unassigned and private ones, and whatever is drawn as nothing. */
const INVISIBLE = /[\p{Cc}\p{Cf}\p{Cn}\p{Co}\p{Cs}\p{Z}\p{Default_Ignorable_Code_Point}\s]/u;
/** Dot-separated atoms: the unquoted local part, with the letters, marks and digits of any script. No quoted form. */
const ATOM = "[\\p{L}\\p{M}\\p{N}!#$%&'*+/=?^_`{|}~-]+";
const LOCAL_PART = new RegExp(`^${ATOM}(?:\\.${ATOM})*$`, "u");
/** What may be handed to `domainToASCII`, which would else decode `%` and cut at `/`, `?` and `#`. */
const DOMAIN_INPUT = /^[\p{L}\p{M}\p{N}.。-]+$/u;
/** What has to come out of it: two or more host name labels, the last of them a name and not a number. */
const ASCII_DOMAIN = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+(?:[a-z]{2,63}|xn--[a-z0-9-]{2,59})$/u;

/** An `xn--` label has to be the one spelling of a name it decodes to, not a text that merely looks like one. */
function isHonestLabel(label: string) {
  if (!label.startsWith("xn--")) return true;
  const name = domainToUnicode(label);
  return name !== label && !INVISIBLE.test(name) && domainToASCII(name) === label;
}

/** The canonical address, or null where what was typed is no e-mail address this takes. */
export function normalizePhiEmailProofAddress(value: string): string | null {
  if (value.length > INPUT_MAX_LENGTH) return null;
  const trimmed = value.trim();
  const folded = trimmed.normalize("NFKC").toLowerCase().normalize("NFC");
  if (INVISIBLE.test(folded)) return null;
  const at = folded.lastIndexOf("@");
  if (at < 1) return null;
  const local = folded.slice(0, at);
  // A compatibility form in the local part is refused rather than replaced: the Add-on keeps what was typed,
  // and would later write to another mailbox than the one that was confirmed.
  if (local !== trimmed.slice(0, trimmed.lastIndexOf("@")).toLowerCase().normalize("NFC")) return null;
  // `=?` opens an encoded word, which a mail reader may decode into another address.
  if (local.length > LOCAL_MAX_LENGTH || !LOCAL_PART.test(local) || local.includes("=?")) return null;
  const domain = folded.slice(at + 1);
  if (!DOMAIN_INPUT.test(domain)) return null;
  const ascii = domainToASCII(domain);
  if (!ASCII_DOMAIN.test(ascii) || !ascii.split(".").every(isHonestLabel)) return null;
  const address = `${local}@${ascii}`;
  return address.length <= ADDRESS_MAX_LENGTH ? address : null;
}
