import { describe, expect, it, vi } from "vitest";

import { getPhisAddonInstalledManifest } from "@/lib/addons/installed";

vi.mock("server-only", () => ({}));
vi.mock("@/lib/config-files", () => ({
  getDefaultServerPhiRoot: () => "/srv/phis/stages/prod",
}));
vi.mock("@/lib/addons/installed", () => ({
  getPhisAddonInstalledManifest: vi.fn(() => ({})),
  getPhisAddonBuildDigest: vi.fn(() => "a".repeat(64)),
}));
vi.mock("@/lib/secrets/resolver", () => ({
  isPhiSecretStoreReadable: vi.fn(() => true),
}));
vi.mock("@/lib/db", () => ({ getPool: vi.fn() }));
vi.mock("@/db/server-instances.mts", () => ({
  recordPhisServerInstance: vi.fn(),
  readPhisServerInstanceDrained: vi.fn(async () => false),
}));

import { GET } from "./route";

/*
 * `GET /api/v1/ready` is a load balancer's question. A state the instance cannot read is an answer to it --
 * not ready, 503 -- and never a 500, which a balancer may count apart or a probe log as a crash.
 */
describe("GET /api/v1/ready", () => {
  it("answers 503 not ready when the Add-on desired state is invalid", async () => {
    vi.mocked(getPhisAddonInstalledManifest).mockImplementation(() => {
      throw new Error("Add-on desired state at /srv/phis/stages/prod/config/phis-addons.json is invalid: addons must be an array");
    });

    const response = await GET(new Request("http://core.test/api/v1/ready"));

    expect(response.status).toBe(503);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toMatchObject({ ready: false, instanceId: expect.any(String), release: expect.any(String) });
  });

  it("answers 503 for an instance whose heartbeat has not got through yet", async () => {
    vi.mocked(getPhisAddonInstalledManifest).mockImplementation(() => ({}));

    const response = await GET(new Request("http://core.test/api/v1/ready"));

    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ ready: false });
  });
});
