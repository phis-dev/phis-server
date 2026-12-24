import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ send: vi.fn(), translate: vi.fn() }));

vi.mock("@/lib/email", () => ({ sendEmail: mocks.send }));
vi.mock("@/lib/translations", () => ({ translateWithCache: mocks.translate }));

import { sendTemplatedEmail } from "./email-templates";

/**
 * A circular owes a way out, and the footer and the header only count together: a header without a link is
 * a mail only a machine can escape, a link without the header is one the reader has to hunt for. These pin
 * that both arrive together, that an asked-for message gets neither, and that `List-Unsubscribe-Post` is
 * not claimed -- one-click needs the header's own URL to accept a bare POST, and a phis Site has no such
 * address.
 */
describe("the unsubscribe footer", () => {
  const site = { id: 1, key: "site", name: "Example Site", sourceLocale: "en" };
  const siteConfig = {
    supportEmail: "support@example.test",
    mailFrom: "no-reply@example.test",
    mailFromName: "Example",
  };

  beforeEach(() => {
    mocks.send.mockReset().mockResolvedValue("<id>");
    mocks.translate.mockReset();
  });

  async function send(unsubscribeUrl?: string) {
    await sendTemplatedEmail({
      to: "reader@example.invalid",
      site,
      siteConfig,
      locale: "en",
      template: "registration_welcome",
      recipientName: "Reader",
      replyTo: unsubscribeUrl ? siteConfig.supportEmail : undefined,
      unsubscribeUrl,
    });
    return mocks.send.mock.calls[0][0];
  }

  it("carries the link, both headers and a reply address when one is given", async () => {
    const message = await send("https://site.test/en/unsubscribe?token=42.sig");

    expect(message.html).toContain('href="https://site.test/en/unsubscribe?token=42.sig"');
    expect(message.html).toContain("Unsubscribe");
    expect(message.headers).toEqual({
      "List-Unsubscribe": "<https://site.test/en/unsubscribe?token=42.sig>",
    });
    // The plain-text alternative must carry it too, or a text-only reader has no way out.
    expect(message.text).toContain("https://site.test/en/unsubscribe?token=42.sig");
    expect(message.replyTo).toBe(siteConfig.supportEmail);
  });

  it("carries none of it for a message the person asked for", async () => {
    const message = await send();

    expect(message.headers).toBeUndefined();
    expect(message.html).not.toContain("unsubscribe");
    expect(message.replyTo).toBeUndefined();
  });

  it("says why the mail arrived before offering the way out", async () => {
    const message = await send("https://site.test/en/unsubscribe?token=42.sig");
    const reasonAt = message.html.indexOf("asked");
    const linkAt = message.html.indexOf("<a href=");

    expect(reasonAt).toBeGreaterThan(-1);
    expect(reasonAt).toBeLessThan(linkAt);
    expect(message.html).toContain("Example Site");
  });

  it("escapes what it puts into the link and the reason", async () => {
    const message = await sendTemplatedEmail({
      to: "reader@example.invalid",
      site: { ...site, name: 'Site "&" <script>' },
      siteConfig,
      locale: "en",
      template: "registration_welcome",
      recipientName: "Reader",
      unsubscribeUrl: 'https://site.test/en/unsubscribe?token=a"><script>',
    });
    const sent = mocks.send.mock.calls[0][0];

    expect(sent.html).not.toContain("<script>");
    expect(sent.html).toContain("&quot;");
    expect(message).toBe("<id>");
  });
});

describe("the confirmation code mail of email-proof:v1", () => {
  const site = { id: 1, key: "site", name: "A <b> Site", sourceLocale: "en" };
  const siteConfig = { supportEmail: "support@example.test", mailFrom: "no-reply@example.test", mailFromName: "Example" };

  beforeEach(() => {
    mocks.send.mockReset().mockResolvedValue("<id>");
    mocks.translate.mockReset().mockImplementation(async ({ msg }: { msg: string }) => msg);
  });

  async function send(locale: string, afterCodeLine?: { text: string; ctx: string }) {
    await sendTemplatedEmail({
      to: "visitor@example.invalid", site, siteConfig, locale, template: "address_proof_code",
      recipientName: "", code: "012345", afterCodeLine,
    });
    return mocks.send.mock.calls[0]![0] as { subject: string; html: string; text: string };
  }

  it("says the code after the second line, with no link, no name and no code in the subject", async () => {
    const message = await send("en");

    expect(message.subject).toBe("Confirm your email address for A <b> Site");
    expect(message.html).toMatch(/yours:<\/p><p style="[^"]*">012345<\/p><p>It is valid for 15 minutes/u);
    expect(message.html).not.toContain("<a ");
    expect(message.html).not.toContain("<b>");
    expect(message.text).toContain("Hello, Enter this code at");
  });

  it("puts the Add-on's sentence after the code, translated and escaped", async () => {
    const message = await send("de", { text: "You need <it> to finish.", ctx: "@a/b email proof checkout line" });

    expect(message.html).toMatch(/012345<\/p><p>You need &lt;it&gt; to finish\.<\/p><p>It is valid/u);
    expect(mocks.translate).toHaveBeenCalledWith({ locale: "de", msg: "You need <it> to finish.", ctx: "@a/b email proof checkout line" });
  });

  it("says in plain text what the HTML says, with no entities", async () => {
    const message = await send("en", { text: "You'll need \"it\" & <more>.", ctx: "c" });

    expect(message.text).toContain("You'll need \"it\" & <more>.");
    expect(message.text).toContain("A <b> Site");
    expect(message.text).not.toMatch(/&(?:amp|lt|gt|quot|#39);/u);
  });

  it("takes the source where a translation reads as a link", async () => {
    mocks.translate.mockImplementation(async ({ msg }: { msg: string }) => msg === "Finish." ? "Fertig: evil.example" : msg);

    const message = await send("de", { text: "Finish.", ctx: "c" });

    expect(message.html).toContain("<p>Finish.</p>");
    expect(message.html).not.toContain("evil.example");
  });
});
