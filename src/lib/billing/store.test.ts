import { describe, expect, it } from "vitest";

import { phisBillingStorageKey } from "./store.ts";

const ID = "3f2a9c1e-5b7d-4e0a-9c1f-2b3d4e5f6a7b";
const key = (values: Partial<Parameters<typeof phisBillingStorageKey>[0]> = {}) => phisBillingStorageKey({
  siteKey: "phisys", year: 2026, documentId: ID, number: "RE-2026-0001", numberShared: false, rendered: false, contentType: "application/pdf", ...values,
});

describe("where a billing document's file is kept", () => {
  it("is Core's own folder, a folder per year, the file named by the document's number in lower case, as a Storage Provider keeps it", () => {
    expect(key()).toBe("sites/phisys/billing/2026/re-2026-0001.pdf");
    expect(key({ year: 2027, number: "PHI-2700001" })).toBe("sites/phisys/billing/2027/phi-2700001.pdf");
  });

  it("marks a file Core rendered, and gives a Provider's HTML archive its own extension", () => {
    expect(key({ rendered: true })).toBe("sites/phisys/billing/2026/re-2026-0001.rendered.pdf");
    expect(key({ contentType: "text/html", number: "in_1PQ.X-7" })).toBe("sites/phisys/billing/2026/in_1pq.x-7.html");
  });

  it("adds the id where the number is shared or is no file name as it stands, and names a document without one by its id", () => {
    expect(key({ numberShared: true })).toBe(`sites/phisys/billing/2026/re-2026-0001_${ID}.pdf`);
    expect(key({ number: "RE/2026/0001" })).toBe(`sites/phisys/billing/2026/re-2026-0001_${ID}.pdf`);
    expect(key({ number: "Rechnung Nr. 7" })).toBe(`sites/phisys/billing/2026/rechnung-nr.-7_${ID}.pdf`);
    // No `..` ever reaches a key: a Storage Provider refuses one.
    expect(key({ number: "RE..1" })).toBe(`sites/phisys/billing/2026/re.1_${ID}.pdf`);
    expect(key({ number: "../../etc" })).toBe(`sites/phisys/billing/2026/etc_${ID}.pdf`);
    expect(key({ number: ".hidden" })).toBe(`sites/phisys/billing/2026/hidden_${ID}.pdf`);
    expect(key({ number: "№ ½" })).toBe(`sites/phisys/billing/2026/${ID}.pdf`);
    expect(key({ number: null })).toBe(`sites/phisys/billing/2026/${ID}.pdf`);
    expect(key({ number: null, rendered: true })).toBe(`sites/phisys/billing/2026/${ID}.rendered.pdf`);
  });

  it("sits in the Site's folder under Core's key prefix, never where a Media asset id (32 hex digits) or a staged body lives", () => {
    expect(key({ storageKeyPrefix: "media/v2" })).toBe("media/v2/phisys/billing/2026/re-2026-0001.pdf");
    expect(key()).not.toMatch(/uploads-temp/u);
    expect(key().split("/")[2]).toBe("billing");
    expect("billing").not.toMatch(/^[0-9a-f]{32}$/u);
  });
});
