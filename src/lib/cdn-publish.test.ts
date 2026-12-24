import http from "node:http";
import type { AddressInfo } from "node:net";

import { describe, expect, it } from "vitest";

import {
  findPhisCdnMissingPart,
  isPhisCdnImportCauseTemporary,
  isPhisCdnImportErrorTemporary,
  PhisCdnStorageRefusal,
  putPhisCdnBody,
  readPhisCdnContentRange,
  type PhisCdnImportCause,
} from "@/lib/cdn-publish.mts";

describe("resuming an import", () => {
  it("reads Content-Range only where it states start, end and total", () => {
    expect(readPhisCdnContentRange("bytes 16-99/100")).toEqual({ start: 16, end: 99, total: 100 });
    for (const value of [undefined, "", "bytes */100", "bytes 16-99/*", "items 0-1/2", "bytes 1-2/3, bytes 4-5/6"]) {
      expect(readPhisCdnContentRange(value)).toBeNull();
    }
  });

  it("finds the first part that is not held", () => {
    expect(findPhisCdnMissingPart(3, new Set())).toBe(1);
    expect(findPhisCdnMissingPart(3, new Set([1, 3]))).toBe(2);
    expect(findPhisCdnMissingPart(3, new Set([2]))).toBe(1);
    expect(findPhisCdnMissingPart(3, new Set([1, 2, 3]))).toBeNull();
  });

  it.each<[PhisCdnImportCause, boolean]>([
    [{ kind: "aborted" }, true],
    [{ kind: "source-reset" }, true],
    [{ kind: "storage" }, true],
    [{ kind: "unexpected" }, false],
    [{ kind: "refused" }, false],
    [{ kind: "outbound", code: "network" }, true],
    [{ kind: "outbound", code: "dns-failed" }, true],
    [{ kind: "outbound", code: "timeout" }, true],
    [{ kind: "outbound", code: "aborted" }, true],
    [{ kind: "outbound", code: "host-not-allowed" }, false],
    [{ kind: "outbound", code: "address-refused" }, false],
    [{ kind: "outbound", code: "redirect-limit" }, false],
    [{ kind: "source-status", status: 408 }, true],
    [{ kind: "source-status", status: 429 }, true],
    [{ kind: "source-status", status: 503 }, true],
    [{ kind: "source-status", status: 404 }, false],
    [{ kind: "source-status", status: 401 }, false],
  ])("parks or ends by cause: %o", (cause, temporary) => {
    expect(isPhisCdnImportCauseTemporary(cause)).toBe(temporary);
  });

  const failure = (message: string, rest: object = {}) => Object.assign(new Error(message), rest);

  it.each<[unknown, boolean]>([
    [failure("socket hang up", { code: "ECONNRESET" }), true],
    [failure("connect ECONNREFUSED", { code: "ECONNREFUSED" }), true],
    [failure("The storage did not answer within 30000 ms.", { name: "TimeoutError" }), true],
    [failure("SlowDown", { $metadata: { httpStatusCode: 503 } }), true],
    [failure("terminating connection", { code: "57P01" }), true],
    [failure("Connection terminated unexpectedly"), true],
    [failure("Access Denied", { $metadata: { httpStatusCode: 403 } }), false],
    [failure("certificate has expired", { code: "CERT_HAS_EXPIRED" }), false],
    [failure("This endpoint opened a multipart upload without naming it."), false],
    [new TypeError("x is not a function"), false],
  ])("parks a thrown error only where it may not happen again: %s", (error, temporary) => {
    expect(isPhisCdnImportErrorTemporary(error)).toBe(temporary);
  });

  it("parks a storage refusal only where the storage may take it later", () => {
    expect(new PhisCdnStorageRefusal(500, "InternalError").temporary).toBe(true);
    expect(new PhisCdnStorageRefusal(404, "NoSuchUpload").temporary).toBe(true);
    expect(new PhisCdnStorageRefusal(403, "AccessDenied", "Request has expired").temporary).toBe(true);
    expect(new PhisCdnStorageRefusal(403, "AccessDenied", "Access Denied").temporary).toBe(false);
    expect(new PhisCdnStorageRefusal(400, "EntityTooLarge").temporary).toBe(false);
  });

  it("gives up a PUT the storage never answers", async () => {
    const server = http.createServer((request) => { request.resume(); });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/part`;
      await expect(putPhisCdnBody({ url, body: Buffer.from("x"), length: 1, idleTimeoutMs: 100 }))
        .rejects.toMatchObject({ name: "TimeoutError" });
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });

  it("knows a lapsed part address as AWS and as Garage answer it", () => {
    expect(new PhisCdnStorageRefusal(403, "AccessDenied", "Request has expired").addressRefused).toBe(true);
    expect(new PhisCdnStorageRefusal(400, "InvalidRequest", "Bad request: Date is too old").addressRefused).toBe(true);
    expect(new PhisCdnStorageRefusal(400, "BadDigest").addressRefused).toBe(false);
    expect(new PhisCdnStorageRefusal(500, "InternalError").addressRefused).toBe(false);
  });
});
