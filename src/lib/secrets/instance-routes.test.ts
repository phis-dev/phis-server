import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ schedule: vi.fn(), log: vi.fn() }));

vi.mock("@/lib/addons/installed", () => ({ getPhisAddonInstalledManifest: () => ({}) }));
vi.mock("@/lib/addons/event-trigger", () => ({ schedulePhisAddonEventDelivery: mocks.schedule }));
vi.mock("@/lib/log", () => ({ logRuntimeEvent: mocks.log }));

import { PhiSecretKeyRotationRequiredError } from "./crypto";
import { phisSecretInstanceError } from "./instances";
import { answerPhisSecretInstanceRoute, readPhisSecretInstanceBody } from "./instance-routes";

/**
 * The admin routes carry credentials in their bodies: nothing typed may come back in an answer or reach a
 * log line, whatever fails, and no answer may be cached.
 */
const CANARY = "canary-plaintext-0b5e";

describe("the secret instance routes", () => {
  beforeEach(() => {
    mocks.schedule.mockReset();
    mocks.log.mockReset();
  });

  it("answers no-store, and schedules the event's delivery after a write that owes one", async () => {
    const response = await answerPhisSecretInstanceRoute(4, async () => ({ value: { ok: 1 }, announced: true }), 201);
    expect(response.status).toBe(201);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toEqual({ ok: 1 });
    expect(mocks.schedule).toHaveBeenCalledWith(4);
  });

  it("answers a refusal by its code with its fixed text", async () => {
    const response = await answerPhisSecretInstanceRoute(4, async () => { throw phisSecretInstanceError("forbidden", "Not yours."); });
    expect(response.status).toBe(403);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toEqual({ error: "Not yours.", code: "forbidden" });
    expect(mocks.log).not.toHaveBeenCalled();
  });

  it("refuses a body that is not JSON without quoting it", async () => {
    const request = new Request("https://core.invalid/x", { method: "POST", body: `{"fields":{"password":"${CANARY}"` });
    const response = await answerPhisSecretInstanceRoute(4, async () => ({ value: await readPhisSecretInstanceBody(request) }));
    expect(response.status).toBe(400);
    expect(JSON.stringify(await response.json())).not.toContain(CANARY);
  });

  it("neither answers nor logs the message of an unexpected failure, which may quote what was sent", async () => {
    const response = await answerPhisSecretInstanceRoute(4, async () => {
      throw Object.assign(new Error(`Failing row contains (${CANARY})`), { code: "23514" });
    });
    expect(response.status).toBe(500);
    expect(JSON.stringify(await response.json())).not.toContain(CANARY);
    expect(mocks.log).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(mocks.log.mock.calls)).not.toContain(CANARY);
    expect(mocks.log.mock.calls[0]![2]).toMatchObject({ meta: { errorName: "Error", sqlState: "23514" } });
  });

  it("answers 503 while the key still needs its rotation", async () => {
    const response = await answerPhisSecretInstanceRoute(4, async () => { throw new PhiSecretKeyRotationRequiredError(); });
    expect(response.status).toBe(503);
    expect((await response.json()).error).toMatch(/rotate-key/u);
  });
});
