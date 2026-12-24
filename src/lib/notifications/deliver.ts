import "server-only";
import { PhisAddonInstallationFlag } from "@phis/contracts/addon";

import { markAuthEmailCodeSent, openAuthEmailCode, PHI_AUTH_EMAIL_CODE_ATTEMPTS, readAuthEmailCodeById } from "@/db/auth-email-codes";
import {
  claimDuePhiNotifications,
  claimPhiNotificationById,
  ensurePhiNotificationLinkSalt,
  hasPhiNotificationOptOut,
  markPhiNotificationDropped,
  markPhiNotificationFailed,
  markPhiNotificationSent,
  PHI_NOTIFICATION_CORE_PROVIDER_ID,
  PHI_NOTIFICATION_FLAG_SENT,
  type PhiNotificationRow,
} from "@/db/notifications";
import { getSiteConfigBySiteId } from "@/db/site-config";
import { getSiteByKey, getSiteIdentityById } from "@/db/sites";
import { getUserAccountById } from "@/db/user-accounts";
import { getUserProfileByUserId } from "@/db/user-profiles";
import { getUserSiteMembership } from "@/db/user-site-memberships";
import { getPhisAddonInstalledManifest } from "@/lib/addons/installed";
import { openPhiEmailProofCode, readPhiEmailProofForMail } from "@/db/email-proofs";
import { sendEmail } from "@/lib/email";
import { sendTemplatedEmail, type SupportedEmailTemplate } from "@/lib/email-templates";
import { logRuntimeEvent } from "@/lib/log";
import { isUserAccountEnabled } from "@/lib/user-flags";
import {
  buildPhiUnsubscribeToken,
  buildPhiUnsubscribeUrl,
  createPhiNotificationLinkSalt,
} from "./links";
import { renderPhiAddonOccasion } from "./occasion";
import { composePhisBillingDocumentMail, markPhisBillingDocumentMailed, PHIS_BILLING_DOCUMENT_OCCASION } from "@/lib/billing/delivery";
import { composePhisStaffNoticeMail, PHIS_STAFF_NOTICE_OCCASION } from "@/lib/notices/occasion";

/**
 * Which words render each occasion Core declares itself.
 *
 * The ids are the template names rather than new ones, because inventing a second vocabulary for the same
 * four messages would only create something to keep in step. An Add-on's occasion will not be in here:
 * its words come from its manifest, and `provider_id` on the row says whose they are.
 */
const CORE_OCCASION_TEMPLATES: Record<string, SupportedEmailTemplate> = {
  registration_verify: "registration_verify",
  registration_welcome: "registration_welcome",
  registration_account_exists: "registration_account_exists",
  password_reset: "password_reset",
  second_factor_limit: "second_factor_limit",
  email_code_limit: "email_code_limit",
  team_invitation: "team_invitation",
  group_invitation: "group_invitation",
  team_join_requested: "team_join_requested",
  identity_unlinked: "identity_unlinked",
  sign_in_code: "sign_in_code",
  confirmation_code: "confirmation_code",
  address_proof_code: "address_proof_code",
};

/**
 * The occasion for a message Core composed itself, word for word.
 *
 * A contact form forwards what a visitor typed to the Site's own mailbox. There is no template to render
 * it through -- Core must not rewrite or translate somebody else's sentence -- no consent to weigh, and no
 * address to resolve, because the recipient is a configured mailbox rather than a person Core knows. What
 * it does need is the retry and the record, which is the whole reason it comes through here rather than
 * calling the transport directly.
 *
 * Only Core may name it. An Add-on's occasion is looked up under its own `provider_id`, so this is not a
 * way around Core owning the words of anything sent on a Site's behalf -- and a sent-class message is
 * refused, because a circular without a frame would have no way out in it.
 */
export const PHI_NOTIFICATION_OCCASION_VERBATIM = "verbatim";

export type PhiNotificationOccasion =
  | keyof typeof CORE_OCCASION_TEMPLATES
  | typeof PHI_NOTIFICATION_OCCASION_VERBATIM;

/** What the drain did with one row, as the three outcomes the table can hold. */
type DeliveryOutcome = "sent" | "dropped" | "failed";

class DropError extends Error {}

function buildRecipientName(firstName: string, lastName: string) {
  return [firstName, lastName].map((part) => part.trim()).filter(Boolean).join(" ");
}

function readStringParam(params: Record<string, unknown>, key: string) {
  const value = params[key];
  return typeof value === "string" ? value : "";
}

/**
 * Who this row goes to, in the language they read, under the name they are greeted by.
 *
 * The address is resolved here rather than carried on the row, which is the point of storing an id: a
 * corrected address is used, and a membership that has gone takes the message with it. A circular whose
 * recipient left its occasion between the enqueue and the drain lands here too, and it is a drop rather
 * than a failure -- nobody wanted this message by the time it was due.
 */
async function resolveRecipient(
  row: PhiNotificationRow,
  site: { defaultLocale: string },
) {
  if (row.recipientUserId === null) {
    if (!row.recipientAddress) {
      throw new DropError("The row carries neither an account nor an address.");
    }
    if ((row.flags & PHI_NOTIFICATION_FLAG_SENT) !== 0) {
      // A circular owes a way out, and a way out is signed for a membership.
      throw new DropError("A sent message cannot go to an address without an account.");
    }
    return {
      address: row.recipientAddress,
      locale: row.locale || site.defaultLocale,
      // There is no profile to greet from, so the caller may name the person -- a registration knows what
      // was typed into its own form. Without one the address stands in, which is what it did before.
      name: readStringParam(row.params, "recipientName") || row.recipientAddress,
      userId: null,
    };
  }

  const [account, membership] = await Promise.all([
    getUserAccountById(row.recipientUserId),
    getUserSiteMembership(row.recipientUserId, row.siteId),
  ]);

  if (!account || !membership) {
    throw new DropError("The account this message was for is gone.");
  }
  if (!isUserAccountEnabled(account.flags) || !membership.enabled) {
    throw new DropError("The account this message was for is disabled.");
  }
  if (
    (row.flags & PHI_NOTIFICATION_FLAG_SENT) !== 0 &&
    await hasPhiNotificationOptOut({
      userId: row.recipientUserId,
      siteId: row.siteId,
      providerId: row.providerId,
      occasion: row.occasion,
    })
  ) {
    throw new DropError("The recipient left this occasion's circulars before this one was due.");
  }

  const profile = await getUserProfileByUserId(account.id);
  const profileName = profile ? buildRecipientName(profile.firstName, profile.lastName) : "";

  return {
    address: account.emailNormalized,
    // What the caller knew first, then what this person chose, then what the Site speaks.
    locale: row.locale || account.preferredLocale || site.defaultLocale,
    // A caller may know a better name than the profile carries -- a confirmation that has just read one
    // out of a customer record, for instance. Core still writes the greeting; this only names who it is to.
    name: readStringParam(row.params, "recipientName") || profileName || account.emailNormalized,
    userId: account.id,
  };
}

/**
 * Renders and sends one claimed row, and records which of the three things happened to it.
 *
 * Never throws: the caller is a drain working through a list, and one unreachable transport must not stop
 * the rest. What it cannot do it writes down.
 */
export async function deliverPhiNotification(row: PhiNotificationRow): Promise<DeliveryOutcome> {
  try {
    const identity = await getSiteIdentityById(row.siteId);
    const site = identity ? await getSiteByKey(identity.key) : null;
    if (!site) {
      throw new Error(`Site ${row.siteId} is not active.`);
    }

    const siteConfig = await getSiteConfigBySiteId(row.siteId);
    if (!siteConfig) {
      throw new Error(`Site ${site.key} has no mail configuration.`);
    }

    if (row.occasion === PHI_NOTIFICATION_OCCASION_VERBATIM) {
      if ((row.flags & PHI_NOTIFICATION_FLAG_SENT) !== 0) {
        throw new DropError("A verbatim message cannot be a sent-class one: it carries no footer.");
      }
      if (!row.recipientAddress) {
        throw new DropError("A verbatim message names an address, not an account.");
      }

      const subject = readStringParam(row.params, "subject");
      const text = readStringParam(row.params, "text");
      if (!subject || !text) {
        throw new DropError("A verbatim message needs a subject and a body.");
      }

      const verbatimMessageId = await sendEmail({
        to: row.recipientAddress,
        from: readStringParam(row.params, "from")
          || `${siteConfig.mailFromName} <${siteConfig.mailFrom}>`,
        replyTo: readStringParam(row.params, "replyTo") || undefined,
        subject,
        text,
        html: readStringParam(row.params, "html") || undefined,
      });

      await markPhiNotificationSent(row.id, verbatimMessageId);
      logRuntimeEvent("info", "mail.sent", {
        message: "Verbatim message sent.",
        siteKey: site.key,
        meta: { occasion: row.occasion, notificationId: row.id, messageId: verbatimMessageId },
      });
      return "sent";
    }

    if (row.providerId !== PHI_NOTIFICATION_CORE_PROVIDER_ID) {
      /*
       * An Add-on's occasion: its words are in the manifest the server has installed, read at the moment
       * of sending rather than copied onto the row, so a reconciled manifest speaks with its current
       * words and an occasion that was withdrawn is not sent at all. An Add-on that is merely disabled
       * keeps its message owed -- it may come back, and a mail that was asked for should follow.
       */
      const entry = getPhisAddonInstalledManifest()[row.providerId];
      const occasion = entry?.manifest.occasions?.find((candidate) => candidate.name === row.occasion);
      if (!entry || !occasion) {
        throw new DropError(`${row.providerId} no longer declares the occasion ${row.occasion}.`);
      }
      if ((entry.flags & PhisAddonInstallationFlag.Enabled) === 0) {
        throw new Error(`${row.providerId} is not enabled; its message stays owed.`);
      }

      const recipient = await resolveRecipient(row, site);
      const rendered = await renderPhiAddonOccasion({
        addonId: row.providerId,
        occasion,
        params: row.params,
        locale: recipient.locale,
        recipientName: recipient.name,
        publicBaseUrl: siteConfig.publicBaseUrl,
      });
      const addonMessageId = await sendEmail({
        to: recipient.address,
        from: `${siteConfig.mailFromName} <${siteConfig.mailFrom}>`,
        subject: rendered.subject,
        text: rendered.bodyText,
        html: rendered.bodyHtml,
      });

      await markPhiNotificationSent(row.id, addonMessageId);
      logRuntimeEvent("info", "mail.sent", {
        message: "Add-on notification sent.",
        siteKey: site.key,
        userId: recipient.userId ?? undefined,
        meta: {
          occasion: row.occasion,
          providerId: row.providerId,
          notificationId: row.id,
          messageId: addonMessageId,
          attempts: row.attempts,
        },
      });
      return "sent";
    }

    if (row.occasion === PHIS_BILLING_DOCUMENT_OCCASION) {
      /*
       * A billing document Core delivers (PAYMENTS.md, billing documents, delivery): its words are Core's,
       * the PDF travels along, and once the mail was accepted the document records that it went out. A
       * document that no longer goes by e-mail, went out already or was withdrawn settles the row unsent.
       */
      const recipient = await resolveRecipient(row, site);
      const mail = await composePhisBillingDocumentMail({
        siteId: row.siteId, siteKey: site.key, timeZone: identity?.timeZone ?? "UTC", params: row.params, locale: recipient.locale,
        recipientName: recipient.name,
      });
      if ("drop" in mail) {
        throw new DropError(mail.drop);
      }
      const billingMessageId = await sendEmail({
        to: recipient.address,
        from: `${siteConfig.mailFromName} <${siteConfig.mailFrom}>`,
        replyTo: siteConfig.supportEmail || undefined,
        subject: mail.subject,
        text: mail.text,
        html: mail.html,
        attachments: mail.attachments,
      });
      try {
        await markPhisBillingDocumentMailed(row.siteId, mail.documentId);
      } catch (error) {
        // The mail is out: it is not sent twice for a record that failed. Staff mark it sent in Accounting.
        logRuntimeEvent("error", "billing.delivery.record_failed", {
          message: "A billing document was mailed, and recording that it went out failed.",
          siteKey: site.key,
          meta: { notificationId: row.id, documentId: mail.documentId },
          error: error instanceof Error ? error : new Error(String(error)),
        });
      }
      await markPhiNotificationSent(row.id, billingMessageId);
      logRuntimeEvent("info", "mail.sent", {
        message: "Billing document sent.",
        siteKey: site.key,
        userId: recipient.userId ?? undefined,
        meta: { occasion: row.occasion, notificationId: row.id, messageId: billingMessageId, documentId: mail.documentId },
      });
      return "sent";
    }

    if (row.occasion === PHIS_STAFF_NOTICE_OCCASION) {
      /*
       * A notice told to the Site's staff (design/THREADS.md, "Notices"): the row names the thread and the
       * message, the words are read now -- Core's frame, the topic's subject and that message's lines in the
       * recipient's language, and the link to the conversation. A notice resolved before its opening went
       * out, or a topic its sender withdrew, settles the row unsent.
       */
      const recipient = await resolveRecipient(row, site);
      const mail = await composePhisStaffNoticeMail({
        siteId: row.siteId, siteName: site.name, params: row.params, locale: recipient.locale,
        recipientName: recipient.name, publicBaseUrl: siteConfig.publicBaseUrl,
      });
      if ("drop" in mail) {
        throw new DropError(mail.drop);
      }
      const noticeMessageId = await sendEmail({
        to: recipient.address,
        from: `${siteConfig.mailFromName} <${siteConfig.mailFrom}>`,
        subject: mail.subject,
        text: mail.text,
        html: mail.html,
      });
      await markPhiNotificationSent(row.id, noticeMessageId);
      logRuntimeEvent("info", "mail.sent", {
        message: "Staff notice sent.",
        siteKey: site.key,
        userId: recipient.userId ?? undefined,
        meta: { occasion: row.occasion, notificationId: row.id, messageId: noticeMessageId, attempts: row.attempts },
      });
      return "sent";
    }

    if (row.occasion === "sign_in_code" || row.occasion === "confirmation_code") {
      /*
       * An e-mail code (AUTHENTICATION.md, "Email codes"): the row names the code's row, never the code.
       * One that has expired, been used or been replaced is not sent any more, nor one whose address the
       * account has left.
       */
      const codeId = readStringParam(row.params, "emailCodeId");
      const stored = codeId ? await readAuthEmailCodeById(codeId) : null;
      if (!stored || stored.expired || stored.attempts >= PHI_AUTH_EMAIL_CODE_ATTEMPTS) {
        throw new DropError("The code this message was for is no longer valid.");
      }
      const recipient = await resolveRecipient(row, site);
      const secret = openAuthEmailCode(stored.payload);
      if (secret.address !== recipient.address) {
        throw new DropError("The account's address changed since the code was asked for.");
      }
      const codeMessageId = await sendTemplatedEmail({
        to: recipient.address,
        site,
        siteConfig,
        locale: recipient.locale,
        template: row.occasion,
        recipientName: recipient.name,
        code: secret.code,
      });
      await markAuthEmailCodeSent(stored.id);
      await markPhiNotificationSent(row.id, codeMessageId);
      logRuntimeEvent("info", "mail.sent", {
        message: "Email code sent.",
        siteKey: site.key,
        userId: recipient.userId ?? undefined,
        meta: { occasion: row.occasion, notificationId: row.id, messageId: codeMessageId, attempts: row.attempts },
      });
      return "sent";
    }

    if (row.occasion === "address_proof_code") {
      /*
       * A confirmation code of `email-proof:v1`: the row names the code's row, never the code. One that is gone,
       * expired, used up or replaced is not sent, nor one whose Add-on no longer declares the purpose. The
       * Add-on's sentence is read from the installed manifest now, as an occasion's words are.
       */
      const proofId = readStringParam(row.params, "emailProofId");
      const stored = proofId ? await readPhiEmailProofForMail(proofId) : null;
      if (!stored || stored.over) {
        throw new DropError("The code this message was for is no longer valid.");
      }
      const declared = getPhisAddonInstalledManifest()[stored.addonId]?.manifest.emailProofs
        ?.find((entry) => entry.purpose === stored.purpose);
      if (!declared) {
        throw new DropError(`${stored.addonId} no longer declares the e-mail proof purpose ${stored.purpose}.`);
      }
      const recipient = await resolveRecipient(row, site);
      const proofMessageId = await sendTemplatedEmail({
        to: recipient.address,
        site,
        siteConfig,
        locale: recipient.locale,
        template: row.occasion,
        // The mail greets nobody by name.
        recipientName: "",
        code: openPhiEmailProofCode(stored.code),
        afterCodeLine: declared.mailLine
          ? { text: declared.mailLine, ctx: `${stored.addonId} email proof ${stored.purpose} line` }
          : undefined,
      });
      await markPhiNotificationSent(row.id, proofMessageId);
      logRuntimeEvent("info", "mail.sent", {
        message: "Confirmation code sent.",
        siteKey: site.key,
        meta: { occasion: row.occasion, notificationId: row.id, messageId: proofMessageId, attempts: row.attempts },
      });
      return "sent";
    }

    const template = CORE_OCCASION_TEMPLATES[row.occasion];
    if (!template) {
      throw new Error(`Occasion ${row.occasion} of ${row.providerId} has no words here.`);
    }

    const recipient = await resolveRecipient(row, site);
    const isSentClass = (row.flags & PHI_NOTIFICATION_FLAG_SENT) !== 0;

    let unsubscribeUrl: string | undefined;
    if (isSentClass && recipient.userId !== null) {
      const salt = await ensurePhiNotificationLinkSalt(
        recipient.userId,
        row.siteId,
        createPhiNotificationLinkSalt(),
      );
      if (!salt) {
        throw new Error("No link salt could be established for the recipient.");
      }
      unsubscribeUrl = buildPhiUnsubscribeUrl({
        publicBaseUrl: siteConfig.publicBaseUrl,
        locale: recipient.locale,
        token: buildPhiUnsubscribeToken({
          siteId: row.siteId,
          userId: recipient.userId,
          salt,
          occasion: { providerId: row.providerId, occasion: row.occasion },
        }),
      });
    }

    const messageId = await sendTemplatedEmail({
      to: recipient.address,
      site,
      siteConfig,
      locale: recipient.locale,
      template,
      recipientName: recipient.name,
      verificationUrl: readStringParam(row.params, "verificationUrl"),
      teamName: readStringParam(row.params, "teamName"),
      providerName: readStringParam(row.params, "providerName"),
      byAdministrator: row.params.byAdministrator === true,
      // A circular answers to Support. A system mail answers nowhere, which is what a no-reply is for.
      replyTo: isSentClass ? siteConfig.supportEmail : undefined,
      unsubscribeUrl,
    });

    await markPhiNotificationSent(row.id, messageId);
    logRuntimeEvent("info", "mail.sent", {
      message: "Notification sent.",
      siteKey: site.key,
      userId: recipient.userId ?? undefined,
      meta: { occasion: row.occasion, notificationId: row.id, messageId, attempts: row.attempts },
    });
    return "sent";
  } catch (error) {
    const reason = error instanceof Error ? error.message : "Unknown delivery error.";

    if (error instanceof DropError) {
      await markPhiNotificationDropped(row.id, reason);
      logRuntimeEvent("info", "mail.dropped", {
        message: "Notification settled without being sent.",
        meta: { occasion: row.occasion, notificationId: row.id, reason },
      });
      return "dropped";
    }

    await markPhiNotificationFailed(row.id, reason);
    // A mail server's answer names the recipient, and the log of a confirmation code never holds the address:
    // there only its code is said, and the whole answer stays on the outbox row.
    const unnamed = row.occasion === "address_proof_code";
    const answered = error as { code?: unknown; responseCode?: unknown };
    logRuntimeEvent("error", "mail.failed", {
      message: "Notification could not be sent.",
      meta: {
        occasion: row.occasion, notificationId: row.id, attempts: row.attempts,
        ...(unnamed ? { smtpCode: answered.responseCode, errorCode: answered.code } : {}),
      },
      error: unnamed ? undefined : error instanceof Error ? error : new Error(reason),
    });
    return "failed";
  }
}

/**
 * Works through what is due, oldest first, and answers with what happened.
 *
 * Bounded by `limit` because a handler is raced against a timeout and a maintenance run should finish: what
 * it does not reach stays due and is reached next time.
 */
export async function drainPhiNotifications(limit = 100) {
  const outcomes = { sent: 0, dropped: 0, failed: 0 };
  let claimed = 0;

  // One row at a time: a claim is a lease of a few minutes, and rows claimed together would be due again,
  // and sent by a second drain, while a slow relay still works through the ones ahead of them.
  while (claimed < limit) {
    const [row] = await claimDuePhiNotifications(1);
    if (!row) break;
    claimed += 1;
    outcomes[await deliverPhiNotification(row)] += 1;
  }

  return { claimed, ...outcomes };
}

/**
 * The one attempt the request that wrote a row makes itself, so an expected mail is not waiting for the
 * next maintenance run.
 *
 * Best effort by construction: it throws nothing, because the row is already the record. A failure here is
 * a row that stays due, which is exactly what the drain is for. Answers what happened, or `null` where the
 * attempt did not run.
 */
export async function attemptPhiNotificationNow(id: string): Promise<DeliveryOutcome | null> {
  try {
    const row = await claimPhiNotificationById(id);
    return row ? await deliverPhiNotification(row) : null;
  } catch (error) {
    logRuntimeEvent("warn", "mail.immediate_attempt_failed", {
      message: "The immediate attempt at a notification did not run.",
      meta: { notificationId: id },
      error: error instanceof Error ? error : undefined,
    });
    return null;
  }
}
