import { describe, expect, it } from "vitest";

import { PhisMediaStorageProbeFlag } from "@phis/contracts/addon";

import { PhisMediaStorageProbeRefusedError, assertPhisMediaStorageProbeHonest, phisMediaStorageFailedProbe } from "./media-storage-probe-check.ts";

/**
 * A recorded probe is trusted on every later request, so what a Provider claims there must be true. The one
 * claim Core can check without the endpoint: `PresignedGet` needs the method that serves it.
 */
describe("a Provider's probe", () => {
  const probe = (flags: number) => ({ flags, verifiedAlgorithms: [], findings: [] });
  const createDownloadUrl = async () => null;

  it("is taken as it is where every claimed capability is implemented", () => {
    const both = probe(PhisMediaStorageProbeFlag.Writable | PhisMediaStorageProbeFlag.PresignedGet);
    expect(assertPhisMediaStorageProbeHonest(both, { createDownloadUrl })).toBe(both);
    // A Provider that cannot presign declares neither the bit nor the method -- the Local one, an S3 Add-on built before 0.11.
    expect(assertPhisMediaStorageProbeHonest(probe(PhisMediaStorageProbeFlag.Writable), {}).flags).toBe(PhisMediaStorageProbeFlag.Writable);
  });

  it("is refused where the Provider declares PresignedGet without createDownloadUrl, and recorded as claiming nothing", () => {
    let refusal: unknown = null;
    try { assertPhisMediaStorageProbeHonest(probe(PhisMediaStorageProbeFlag.Writable | PhisMediaStorageProbeFlag.PresignedGet), {}); } catch (error) { refusal = error; }
    expect(refusal).toBeInstanceOf(PhisMediaStorageProbeRefusedError);
    expect(phisMediaStorageFailedProbe(refusal)).toEqual({ flags: 0, verifiedAlgorithms: [], findings: [expect.stringMatching(/PresignedGet.*refused/u)] });
    expect(phisMediaStorageFailedProbe(new Error("ECONNREFUSED")).findings).toEqual(["The Provider could not be reached: ECONNREFUSED"]);
  });
});
