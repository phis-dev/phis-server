import { isIP } from "node:net";

import { readPhiClientIp } from "@/lib/helpers/request";

/**
 * The visitor of an Add-on's route, for the limits of `email-proof:v1`: an IP address, or null where it cannot
 * be told (`service.ts` then counts everybody who cannot be told as one).
 *
 * A Site relays at most one `X-Forwarded-For` entry, the address it vouches for under its own `TRUST_PROXY`,
 * and its key says the Site wrote it: that one is the visitor, whatever Core's `TRUST_PROXY` counts for the
 * proxies before Core. Anything else is read as everywhere, `TRUST_PROXY` hops from the right.
 */
export function readPhiEmailProofVisitorAddress(request: { headers: Headers }, siteRelayed: boolean): string | null {
  const entries = (request.headers.get("x-forwarded-for") ?? "").split(",").map((entry) => entry.trim()).filter(Boolean);
  const address = siteRelayed && entries.length === 1 ? entries[0]! : readPhiClientIp(request);
  return address && isIP(address) ? address : null;
}
