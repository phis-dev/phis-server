import { PhisMediaStorageProbeFlag, type PhisMediaStorageAdapter, type PhisMediaStorageProbe } from "@phis/contracts/addon";

/** A probe Core refuses because the Provider claims what it does not implement. */
export class PhisMediaStorageProbeRefusedError extends Error {}

/**
 * A probe answer, refused where the Provider declares a capability it does not implement: `PresignedGet`
 * without `createDownloadUrl`. Core trusts a recorded probe on every later request, so a false claim is
 * stopped here -- by the request that probes on first use and by `phis storage probe` alike -- where the
 * operator sees it, rather than at the first signed download. Not `server-only`: the CLI probes too.
 */
export function assertPhisMediaStorageProbeHonest(
  probe: PhisMediaStorageProbe,
  adapter: Partial<Pick<PhisMediaStorageAdapter, "createDownloadUrl">>,
): PhisMediaStorageProbe {
  if ((probe.flags & PhisMediaStorageProbeFlag.PresignedGet) !== 0 && typeof adapter.createDownloadUrl !== "function") {
    throw new PhisMediaStorageProbeRefusedError(
      "The Provider declares PresignedGet (signed downloads) but implements no createDownloadUrl; its probe is refused.",
    );
  }
  return probe;
}

/** What a probe that could not be taken records: nothing claimed, and the reason. */
export function phisMediaStorageFailedProbe(error: unknown): PhisMediaStorageProbe {
  const reason = error instanceof Error ? error.message.trim() : "no reason given";
  return {
    flags: 0,
    verifiedAlgorithms: [],
    findings: [error instanceof PhisMediaStorageProbeRefusedError ? reason : `The Provider could not be reached: ${reason}`],
  };
}
