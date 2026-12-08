import "server-only";

import { createUserPasswordResetToken } from "@/db/user-password-reset-tokens";
import { buildPasswordResetUrlForLocale } from "@/lib/email";
import { getSiteMailConfig } from "@/lib/form-config";
import { notifyPhiPerson } from "@/lib/notifications/enqueue";

/**
 * Sends an account somebody else made the existing way to set its password: a reset token and the
 * `password_reset` mail with its link. An account the Admin creates and one an accepted Team invitation
 * creates both start this way, so there is one flow for a first password and one page that takes it.
 *
 * Neither the address nor the name goes in: the outbox resolves both when it sends, which is also what keeps
 * anybody from mailing an address the account no longer has.
 */
export async function sendPhiPasswordSetupMail(input: { site: { id: number }; userId: number; locale: string }) {
  const siteConfig = await getSiteMailConfig(input.site.id);
  const resetToken = await createUserPasswordResetToken({ userId: input.userId, siteId: input.site.id });
  const resetUrl = buildPasswordResetUrlForLocale(siteConfig.publicBaseUrl, resetToken.token, input.locale);
  return notifyPhiPerson({
    siteId: input.site.id,
    occasion: "password_reset",
    recipient: { userId: input.userId, locale: input.locale },
    params: { verificationUrl: resetUrl },
  });
}
