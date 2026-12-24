/*
 * The one sentence an Add-on puts into a confirmation code mail (`emailProofs[].mailLine`) stands in a frame
 * people trust, so it holds nothing a mail program turns into a link. The contract's reader refuses `://` and
 * `www.`; Core also refuses a bare domain, an e-mail address, an IP address and a scheme, at install and again
 * of the translation at sending.
 */
const READS_AS_LINK = /@|:\/\/|www\.|[\p{L}\p{N}-]\.(?:\p{L}{2,}|xn--)|\d{1,3}(?:\.\d{1,3}){3}|\b(?:mailto|tel|sms|data|javascript):/iu;

export function phiMailLineReadsAsLink(text: string): boolean {
  return READS_AS_LINK.test(text.normalize("NFKC"));
}
