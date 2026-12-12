import { NextRequest, NextResponse } from "next/server";

import { readPhisCurrentSiteAddresses, readPhisSiteAddressShares } from "@/db/site-users";
import { getPhisAddonInstalledManifest } from "@/lib/addons/installed";
import { requireSiteAuthenticatedApiContext } from "@/lib/guards/site-admin-api";
import { writeSiteAccountAddress } from "@/lib/site-account-addresses";

export const dynamic = "force-dynamic";

/**
 * The signed-in person's current addresses on this Site (neither `Superseded` nor `Removed`), oldest first:
 * `{ items: (PhisSiteAddress & { sharedWith })[] }` (`@phis/contracts/users`). The address book is the Site's,
 * so another Site shows its own. `sharedWith` names the Add-ons the address is shared with
 * (`users:v1` `shareAddress`) as `{ id, name }`, `name` the manifest `name` as `GET /api/site/addons` answers
 * it (the id where the Add-on is no longer installed); empty where it is shared with none.
 */
export async function GET(request: NextRequest) {
  const { context, error } = await requireSiteAuthenticatedApiContext(request);
  if (error) return error;
  const { site, session } = context;
  const addresses = (await readPhisCurrentSiteAddresses(site.id, [session.userId], { handedOut: false })).get(session.userId) ?? [];
  const shares = await readPhisSiteAddressShares(site.id, addresses.map((address) => address.id));
  const installed = getPhisAddonInstalledManifest();
  const items = addresses.map((address) => ({
    ...address,
    sharedWith: (shares.get(address.id) ?? []).map((id) => ({ id, name: installed[id]?.manifest.name ?? id })),
  }));
  return NextResponse.json({ items });
}

/**
 * Writes an address for the signed-in person: `{ address: PhisSiteAddressInput, flags }`, `flags` of
 * `Billing`, `Shipping`, `DefaultBilling`, `DefaultShipping` (at least one purpose, a default only with its
 * purpose). Answers `201` with the `PhisSiteAddress`; one equal in every part to a current one is that one,
 * given the purposes and defaults besides, and a default moves from the address that held it. `400` for an
 * address or flags that are refused.
 */
export async function POST(request: NextRequest) {
  const { context, error } = await requireSiteAuthenticatedApiContext(request);
  if (error) return error;
  return writeSiteAccountAddress(request, { siteId: context.site.id, userId: context.session.userId, replaces: null });
}
