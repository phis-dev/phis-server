import { describe, expect, it } from "vitest";

import { sanitizePhiPersistedHtml } from "../src/lib/html";

describe("persisted HTML sanitization", () => {
  it("keeps the supported editorial subset", () => {
    expect(sanitizePhiPersistedHtml(
      '<h2 style="text-align: center; color: #123456">Title</h2><p>Hello <strong>world</strong>.</p>',
    )).toBe(
      '<h2 style="text-align:center;color:#123456">Title</h2><p>Hello <strong>world</strong>.</p>',
    );
  });

  it("turns an h1 into an h2: the page frame holds the page's one h1", () => {
    expect(sanitizePhiPersistedHtml('<h1 style="text-align: center">Title</h1><p>Text</p>')).toBe(
      '<h2 style="text-align:center">Title</h2><p>Text</p>',
    );
    expect(sanitizePhiPersistedHtml("<h1>Title</h1>", { allowInternalReferences: true })).toBe("<h2>Title</h2>");
  });

  it("removes executable markup, event handlers, and unsafe URLs", () => {
    expect(sanitizePhiPersistedHtml(
      '<script>alert(1)</script><p onclick="alert(2)">Safe <a href="javascript:alert(3)">link</a></p>',
    )).toBe("<p>Safe <a>link</a></p>");
  });

  it("removes unsupported styles and trailing empty editor blocks", () => {
    expect(sanitizePhiPersistedHtml(
      '<p style="background-image:url(javascript:alert(1)); text-align:right">Text</p><p><br></p>',
    )).toBe('<p style="text-align:right">Text</p>');
  });
});
