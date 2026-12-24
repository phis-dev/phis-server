import { hasPhiBaseRole, PhiBaseRole } from "@phis/contracts/access";
import type { PhisAddonManifestV1 } from "@phis/contracts/addon";
import { meetsPhisLevelRequirement } from "@phis/contracts/levels";
import type { PhisPaymentMerchantActionPolicy } from "@phis/contracts/payments";
import { phisOwnLadderOf, readPhisActingSubject } from "../addons/levels-capability.ts";
import type { PhisPaymentAuthority } from "./types.ts";

/**
 * Who may take a merchant action under one stated policy of a grant, `payments:v1` and `taxes:v1` alike.
 * An action the grant leaves out has no policy and is nobody's; its callers refuse it before asking here.
 */
export async function authorizesPhisMerchantAction(input: {
  siteId: number; manifest: PhisAddonManifestV1; authority: PhisPaymentAuthority;
}, policy: PhisPaymentMerchantActionPolicy): Promise<boolean> {
  const { siteId, manifest, authority } = input;
  if (authority.kind === "hook") return false;
  if (authority.kind === "job") return manifest.jobs.some(job => job.id === authority.id) && policy.jobs.includes(authority.id);
  if (authority.kind === "event") return !!manifest.eventHandlers?.some(handler => handler.event === authority.id) && policy.events.includes(authority.id);
  if (authority.operator) return true;
  if (authority.actorUserId === null) return false;
  const subject = await readPhisActingSubject(siteId, authority.actorUserId, phisOwnLadderOf(manifest));
  // The Admin needs no condition, so an empty `requires` is theirs too (`meetsPhisLevelRequirement` alone
  // answers nobody for it); anybody else meets one condition of `requires` on the consumer's ladder.
  return hasPhiBaseRole(subject, PhiBaseRole.Admin) || meetsPhisLevelRequirement(subject, policy.requires);
}
