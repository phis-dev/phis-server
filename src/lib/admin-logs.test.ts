import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { parsePhiLogTimeBound, resolvePhiAdminLogFiles } from "./admin-log-files";
import { parsePhiAdminLogQuery, readPhiSiteAdminLog, readPhiSiteAdminLogs } from "./admin-logs";

describe("parsePhiAdminLogQuery", () => {
  it("keeps an omitted level filter unrestricted", () => {
    expect(parsePhiAdminLogQuery(new URLSearchParams()).levels).toEqual([]);
  });

  it("accepts several declared log levels", () => {
    expect(parsePhiAdminLogQuery(new URLSearchParams({ level: "warn,error" })).levels)
      .toEqual(["warn", "error"]);
  });

  it("drops undeclared log levels", () => {
    expect(parsePhiAdminLogQuery(new URLSearchParams({ level: "warning,error,trace" })).levels)
      .toEqual(["error"]);
  });
});

describe("parsePhiLogTimeBound", () => {
  const now = Date.parse("2026-12-06T12:00:00.000Z");

  it("reads the periods the admin log offers", () => {
    expect(parsePhiLogTimeBound("1 hour ago", now)).toBe(now - 3_600_000);
    expect(parsePhiLogTimeBound("6 hours ago", now)).toBe(now - 6 * 3_600_000);
    expect(parsePhiLogTimeBound("7 days ago", now)).toBe(now - 7 * 86_400_000);
    expect(parsePhiLogTimeBound("30 days ago", now)).toBe(now - 30 * 86_400_000);
    expect(parsePhiLogTimeBound("15 min ago", now)).toBe(now - 15 * 60_000);
  });

  it("reads ISO times and now", () => {
    expect(parsePhiLogTimeBound("2026-12-05T08:30:00.000Z", now)).toBe(Date.parse("2026-12-05T08:30:00.000Z"));
    expect(parsePhiLogTimeBound("2026-12-05T08:30:00+01:00", now)).toBe(Date.parse("2026-12-05T07:30:00.000Z"));
    expect(parsePhiLogTimeBound("now", now)).toBe(now);
  });

  it("refuses what it cannot read rather than reading the whole log", () => {
    expect(() => parsePhiLogTimeBound("last tuesday", now)).toThrow(/no time the log can be read from/u);
    expect(() => parsePhiLogTimeBound("3 fortnights ago", now)).toThrow();
  });
});

function record(ts: string, siteKey: string | null, event: string, extra: Record<string, unknown> = {}) {
  return JSON.stringify({
    ts,
    level: "info",
    service: "phis",
    event,
    message: event,
    siteKey,
    requestId: null,
    userId: null,
    ...extra,
  });
}

function minutesAgo(minutes: number) {
  return new Date(Date.now() - minutes * 60_000).toISOString();
}

describe("admin log from files", () => {
  let directory: string;

  beforeEach(() => {
    directory = mkdtempSync(path.join(tmpdir(), "phis-admin-log-"));
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(directory, { recursive: true, force: true });
  });

  function query(params: Record<string, string> = {}) {
    return parsePhiAdminLogQuery(new URLSearchParams({ since: "24 hours ago", ...params }));
  }

  it("merges a directory's files newest first and keeps the Site's records only", async () => {
    writeFileSync(path.join(directory, "phis-prod.out.log"), [
      record(minutesAgo(50), "acme", "core.old"),
      "not a record: Next.js printed this",
      record(minutesAgo(30), "other", "other.site"),
      record(minutesAgo(10), "acme", "core.new"),
      "",
    ].join("\n"));
    writeFileSync(path.join(directory, "phis-site-acme.err.log"), [
      record(minutesAgo(40), "acme", "site.middle", { level: "error", service: "site" }),
      record(minutesAgo(5), "acme", "site.newest", { service: "site" }),
    ].join("\r\n"));
    writeFileSync(path.join(directory, "notes.txt"), record(minutesAgo(1), "acme", "not.a.log"));
    vi.stubEnv("PHIS_ADMIN_LOG_FILES", directory);

    const result = await readPhiSiteAdminLogs("acme", query());

    expect(result.rows.map((row) => row.event)).toEqual(["site.newest", "core.new", "site.middle", "core.old"]);
    expect(result.total).toBe(4);
    expect(result.summary).toEqual({ truncated: false, recordLimit: 10_000 });
    expect(result.rows[0]).toMatchObject({ siteKey: "acme", service: "site", level: "info" });
    expect(result.rows[2]).toMatchObject({ level: "error" });
  });

  it("reads a named file together with its rotated predecessors", async () => {
    const file = path.join(directory, "core.log");
    writeFileSync(file, `${record(minutesAgo(5), "acme", "current")}\n`);
    writeFileSync(`${file}.1`, `${record(minutesAgo(60), "acme", "rotated")}\n`);
    writeFileSync(path.join(directory, "core.log.old"), `${record(minutesAgo(120), "acme", "wrapper.old")}\n`);
    writeFileSync(path.join(directory, "elsewhere.log"), `${record(minutesAgo(1), "acme", "not.named")}\n`);
    vi.stubEnv("PHIS_ADMIN_LOG_FILES", file);

    const result = await readPhiSiteAdminLogs("acme", query());

    expect(result.rows.map((row) => row.event)).toEqual(["current", "rotated", "wrapper.old"]);
  });

  it("names the rotated siblings of a wrapper's file", async () => {
    for (const name of ["phis.out.log", "phis.1.out.log", "phis.out.2.log", "phis.err.log", "phis.1.err.log", "phis.out.log.gz"]) {
      writeFileSync(path.join(directory, name), "");
    }
    const files = await resolvePhiAdminLogFiles(path.join(directory, "phis.out.log"));
    expect(files.map((file) => path.basename(file))).toEqual(["phis.1.out.log", "phis.out.2.log", "phis.out.log"]);
  });

  it("keeps to the period it is asked for", async () => {
    writeFileSync(path.join(directory, "core.log"), [
      record(minutesAgo(60 * 30), "acme", "two.days"),
      record(minutesAgo(90), "acme", "ninety.minutes"),
      record(minutesAgo(20), "acme", "twenty.minutes"),
    ].join("\n"));
    vi.stubEnv("PHIS_ADMIN_LOG_FILES", directory);

    expect((await readPhiSiteAdminLogs("acme", query({ since: "1 hour ago" }))).rows.map((row) => row.event))
      .toEqual(["twenty.minutes"]);
    expect((await readPhiSiteAdminLogs("acme", query({ since: "7 days ago", until: minutesAgo(60) }))).rows
      .map((row) => row.event)).toEqual(["ninety.minutes", "two.days"]);
    await expect(readPhiSiteAdminLogs("acme", query({ since: "yesterday-ish" }))).rejects.toThrow(/no time/u);
  });

  it("reads a record longer than one chunk", async () => {
    const stack = "x".repeat(200_000);
    writeFileSync(path.join(directory, "core.log"), [
      record(minutesAgo(3), "acme", "before"),
      record(minutesAgo(2), "acme", "long", { level: "error", error: { message: "boom", stack } }),
      record(minutesAgo(1), "acme", "after"),
    ].join("\n"));
    vi.stubEnv("PHIS_ADMIN_LOG_FILES", directory);

    const result = await readPhiSiteAdminLogs("acme", query());

    expect(result.rows.map((row) => row.event)).toEqual(["after", "long", "before"]);
    expect(result.rows[1]!.error).toEqual({ message: "boom", stack });
  });

  it("stops at the record limit and says so", async () => {
    const start = Date.now() - 60 * 60_000;
    const lines = Array.from({ length: 10_001 }, (_, index) =>
      record(new Date(start + index * 100).toISOString(), "acme", `event.${index}`));
    writeFileSync(path.join(directory, "core.log"), `${lines.join("\n")}\n`);
    vi.stubEnv("PHIS_ADMIN_LOG_FILES", directory);

    const result = await readPhiSiteAdminLogs("acme", query({ pageSize: "1" }));

    expect(result.summary).toEqual({ truncated: true, recordLimit: 10_000 });
    expect(result.total).toBe(10_000);
    expect(result.rows[0]!.event).toBe("event.10000");
  });

  it("finds a record again by its id, and only in a file it names", async () => {
    const file = path.join(directory, "core.log");
    writeFileSync(file, [
      record(minutesAgo(2), "acme", "first"),
      record(minutesAgo(1), "acme", "second", { meta: { step: 2 } }),
    ].join("\n"));
    vi.stubEnv("PHIS_ADMIN_LOG_FILES", directory);
    const [second] = (await readPhiSiteAdminLogs("acme", query())).rows;

    expect(second!.id).toMatch(/^f:[0-9a-f]{12}:\d+:/u);
    expect(await readPhiSiteAdminLog("acme", second!.id)).toEqual(second);
    expect(await readPhiSiteAdminLog("other", second!.id)).toBeNull();

    const outside = path.join(tmpdir(), "not-a-phis-log.log");
    const forged = second!.id.replace(/:[^:]+$/u, `:${Buffer.from(outside).toString("base64url")}`);
    expect(await readPhiSiteAdminLog("acme", forged)).toBeNull();
    expect(await readPhiSiteAdminLog("acme", "s=journal-cursor")).toBeNull();

    // Rotated away: the position now holds another line, and the record is gone rather than replaced.
    writeFileSync(file, [
      record(minutesAgo(1), "acme", "replacement"),
      record(minutesAgo(0), "acme", "replacement.two"),
    ].join("\n"));
    expect(await readPhiSiteAdminLog("acme", second!.id)).toBeNull();
  });

  it("refuses a list that names no file", async () => {
    vi.stubEnv("PHIS_ADMIN_LOG_FILES", path.join(directory, "missing.log"));
    await expect(readPhiSiteAdminLogs("acme", query())).rejects.toThrow(/names no log file/u);
  });
});
