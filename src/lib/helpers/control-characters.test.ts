import { describe, expect, it, vi } from "vitest";

import { escapePhiJsonForTerminal, hasPhiControlCharacters, toPhiPrintable } from "./control-characters";
import { readPhiMemberTokenLabel } from "@/lib/member-token/input";
import { runPhisAddonRequestsCommand } from "@/cli/addon-requests.mts";

const listed = vi.hoisted(() => ({ rows: [] as unknown[] }));
vi.mock("@/db/site-addon-requests.mts", () => ({
  listPhisOperatorAddonRequestsWithDb: async () => listed.rows,
  answerPhisSiteAddonRequestWithDb: async () => true,
  PHIS_OPERATOR_ADDON_REQUESTS_LISTED_MAX: 500,
}));

const FORGED = "a\u001b[2K\r\n9999  site=other\u202E\u009b";

describe("text the operator's terminal prints", () => {
  it("is refused with a control character, a note's line breaks aside", () => {
    expect(hasPhiControlCharacters("Ångström 東京 👩‍💻")).toBe(false);
    for (const value of ["\u001b[31m", "a\nb", "a\u007f", "a\u009b", "a\u202E", "a\u2028b"]) {
      expect(hasPhiControlCharacters(value), JSON.stringify(value)).toBe(true);
    }
    expect(hasPhiControlCharacters("a\nb\tc\r\n", { lines: true })).toBe(false);
    expect(hasPhiControlCharacters("a\u001bb", { lines: true })).toBe(true);
    expect(readPhiMemberTokenLabel("agent\u001b[2K")).toBeNull();
    expect(readPhiMemberTokenLabel("agent")).toBe("agent");
  });

  it("is printed as one harmless line", () => {
    expect(toPhiPrintable(FORGED)).toBe("a?[2K 9999  site=other??");
    const json = escapePhiJsonForTerminal(JSON.stringify({ note: FORGED }));
    expect(json).not.toMatch(/[\u001b\u009b\u202e]/u);
    expect(JSON.parse(json)).toEqual({ note: FORGED });
  });

  it("is neutralised in the Add-on request list, and refused in an answer", async () => {
    listed.rows = [{
      id: "1", site: "alpha", addonId: "@acme/x", flags: 0, createdAt: "2026-01-01T00:00:00.000Z",
      requestedBy: { userId: 1, name: FORGED }, note: FORGED, answer: FORGED,
    }];
    const lines: string[] = [];
    const log = vi.spyOn(console, "log").mockImplementation((line: string) => { lines.push(line); });
    const base = { pool: {} as never, siteId: null, all: false, json: false, printJson: () => {} };
    await runPhisAddonRequestsCommand({ ...base, action: "list" });
    log.mockRestore();
    expect(lines).toHaveLength(1);
    expect(lines[0]).not.toMatch(/[\u0000-\u001f\u009b\u202e]/u);
    await expect(runPhisAddonRequestsCommand({ ...base, action: "answer", id: "1", text: "a\u001b[2Kb" }))
      .rejects.toThrow("control characters");
  });
});
