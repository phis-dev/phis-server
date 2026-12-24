import { describe, expect, it } from "vitest";

import { resolvePhisSiteWellKnownContent } from "./site-well-known.mts";

/* What a `.well-known` text file may hold: XML against an allow rule, every text type in UTF-8. */

const xml = (content: string | Uint8Array, name = "a.xml") =>
  () => resolvePhisSiteWellKnownContent({
    name,
    content: typeof content === "string" ? new TextEncoder().encode(content) : content,
    contentType: name.includes(".") ? undefined : "application/xml",
  });

const utf16le = (text: string) => new Uint8Array(Buffer.from(text, "utf16le"));

describe(".well-known XML", () => {
  it.each([
    ["host-meta", `<?xml version="1.0" encoding="UTF-8"?>
<XRD xmlns="http://docs.oasis-open.org/ns/xri/xrd-1.0">
  <!-- webfinger -->
  <Link rel="lrdd" template="https://example.test/.well-known/webfinger?resource={uri}&amp;x=1"/>
</XRD>`],
    ["a byte order mark", "\uFEFF<?xml version='1.0' encoding='utf-8' standalone='yes'?><a/>"],
    ["a mail client's configuration", '<clientConfig version="1.1"><emailProvider id="x">ä &lt; &#228;</emailProvider></clientConfig>'],
    ["XMLSchema-instance", '<a xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xsi:schemaLocation="urn:x x.xsd"/>'],
  ])("takes %s", (_label, content) => {
    expect(xml(content, "host-meta")()).toBe("application/xml");
  });

  it.each([
    ["a non-ASCII prefix with a reference in the namespace",
      '<é:script xmlns:é="http://www.w3.org/1999/xhtm&#x6c;">alert(1)</é:script>'],
    ["a reference in a namespace", '<p:a xmlns:p="http://www.w3.org/1999/xhtm&#108;"/>'],
    ["a reference in a default namespace", '<a xmlns="http://www.w&#51;.org/1999/xhtml"/>'],
    ["the XHTML namespace under any prefix", '<p:a xmlns:p="http://www.w3.org/1999/xhtml"/>'],
    ["the SVG namespace", '<a xmlns="http://www.w3.org/2000/svg" onload="alert(1)"/>'],
    ["the MathML namespace", '<a xmlns="http://www.w3.org/1998/Math/MathML"/>'],
    ["a script element", "<a><script>alert(1)</script></a>"],
    ["a non-ASCII element name", "<é/>"],
    ["a DOCTYPE with entities", '<!DOCTYPE a [<!ENTITY x "y">]><a>&x;</a>'],
    ["an undeclared entity", "<a>&x;</a>"],
    ["a stylesheet instruction", '<?xml-stylesheet type="text/xsl" href="a.xsl"?><a/>'],
    ["an instruction inside", "<a><?x y?></a>"],
    ["a CDATA section", "<a><![CDATA[x]]></a>"],
    ["another declared encoding", '<?xml version="1.0" encoding="UTF-7"?><a/>'],
    ["XML 1.1", '<?xml version="1.1"?><a/>'],
    ["an open comment", "<a><!-- </a>"],
    ["a stray <", "<a> < </a>"],
  ])("refuses %s", (_label, content) => {
    expect(xml(content)).toThrow(expect.objectContaining({ code: "markup_refused" }));
  });

  it.each([
    ["UTF-16LE without a byte order mark",
      utf16le('<?xml version="1.0"?><html xmlns="http://www.w3.org/1999/xhtml"><script>alert(1)</script></html>')],
    ["UTF-16 with one", new Uint8Array([0xff, 0xfe, ...utf16le("<a/>")])],
    ["a zero byte", new Uint8Array([...new TextEncoder().encode("<a/>"), 0])],
  ])("refuses %s", (_label, content) => {
    expect(xml(content)).toThrow(expect.objectContaining({ code: "invalid_text" }));
  });

  it("refuses a zero byte in every text type and leaves bytes alone", () => {
    const content = new Uint8Array([97, 0]);
    expect(() => resolvePhisSiteWellKnownContent({ name: "a.txt", content }))
      .toThrow(expect.objectContaining({ code: "invalid_text" }));
    expect(() => resolvePhisSiteWellKnownContent({ name: "a.json", content }))
      .toThrow(expect.objectContaining({ code: "invalid_json" }));
    expect(resolvePhisSiteWellKnownContent({ name: "a", content, contentType: "application/octet-stream" }))
      .toBe("application/octet-stream");
  });

  it("reads a long file in one pass", () => {
    const started = Date.now();
    expect(xml(`<a>${"<b x='1'/>".repeat(10_000)}</a>`)()).toBe("application/xml");
    expect(xml(`<a ${"x='1' ".repeat(20_000)}`)).toThrow();
    expect(Date.now() - started).toBeLessThan(2_000);
  });
});
