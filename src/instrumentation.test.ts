import { afterEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ start: vi.fn(), config: { current: {} as { api?: { transportPort?: number } } } }));
vi.mock("@/lib/instance-heartbeat", () => ({ startPhisInstanceHeartbeat: () => {} }));
vi.mock("@/lib/jobs/scheduler", () => ({ startPhiJobScheduler: () => {} }));
vi.mock("@/lib/config", () => ({ getPhisConfigSync: () => mocks.config.current }));
vi.mock("@/lib/transport-listener", () => ({ startPhiTransportListener: mocks.start }));
vi.mock("@/lib/log", () => ({ logRuntimeEvent: () => {} }));

import { register } from "./instrumentation";

/* The serving process opens the transport port where one is configured, and only then. */

describe("instrumentation and the transport port", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    mocks.start.mockReset();
  });

  it("opens it in the Node runtime with the configured port", async () => {
    vi.stubEnv("NEXT_RUNTIME", "nodejs");
    mocks.config.current = { api: { transportPort: 5311 } };
    await register();
    expect(mocks.start).toHaveBeenCalledWith(5311, expect.any(Function));
  });

  it("opens none without a port, and none in another runtime", async () => {
    vi.stubEnv("NEXT_RUNTIME", "nodejs");
    mocks.config.current = {};
    await register();
    vi.stubEnv("NEXT_RUNTIME", "edge");
    mocks.config.current = { api: { transportPort: 5311 } };
    await register();
    expect(mocks.start).not.toHaveBeenCalled();
  });
});
