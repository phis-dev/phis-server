import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { connect, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { getPhiTransportDoorMark, isPhiTransportDoorMark } from "./transport-door.ts";
import {
  createPhiTransportServer,
  PHI_TRANSPORT_BIND,
  startPhiTransportListener,
} from "./transport-listener.ts";
import { findPhiSiblingStageOnPort } from "./transport-siblings.ts";

/* What the guard's trust in the transport port rests on. */

const seen: IncomingHttpHeaders[] = [];
let core: Server;
let door: Server;

const listen = (server: Server, port = 0) => new Promise<number>((resolve) => {
  server.listen(port, "127.0.0.1", () => resolve((server.address() as AddressInfo).port));
});

/** The status line of one request written byte for byte. */
function raw(port: number, lines: readonly string[]) {
  return new Promise<number>((resolve, reject) => {
    const socket = connect(port, "127.0.0.1", () => {
      socket.write(`GET /api/v1/ready HTTP/1.1\r\nHost: x\r\n${lines.join("")}Connection: close\r\n\r\n`);
    });
    let text = "";
    socket.on("data", (chunk) => { text += chunk; });
    socket.on("end", () => resolve(Number(/^HTTP\/1\.1 (\d{3})/u.exec(text)?.[1])));
    socket.on("error", reject);
  });
}

beforeAll(async () => {
  core = createServer((incoming, outgoing) => {
    seen.push(incoming.headers);
    incoming.resume();
    outgoing.end("ok");
  });
  const corePort = await listen(core);
  door = createPhiTransportServer(() => ({ host: "127.0.0.1", port: corePort }));
  await listen(door);
});

afterAll(() => {
  door.close();
  core.close();
});

beforeEach(() => { seen.length = 0; });

const filler = (count: number) => Array.from({ length: count }, (_, index) => `a${index}: 1\r\n`);
const sender = "x-phis-transport-address: 203.0.113.10\r\n";

describe("the transport port and many headers", () => {
  const ports = () => ({ door: (door.address() as AddressInfo).port, core: (core.address() as AddressInfo).port });

  it("answers more than the limit with 431, on the transport port and on a plain Node server", async () => {
    expect(await raw(ports().door, [sender, ...filler(1_100)])).toBe(431);
    expect(await raw(ports().core, filler(1_100))).toBe(431);
    expect(seen).toEqual([]);
  });

  it("never forwards a request without its mark, at any number of headers around the limit", async () => {
    const statuses = new Set<number>();
    for (let count = 985; count <= 1_010; count += 1) {
      seen.length = 0;
      // A mark the caller wrote early must not be the one that arrives.
      statuses.add(await raw(ports().door, ["x-phis-transport-door: forged\r\n", sender, ...filler(count)]));
      for (const headers of seen) expect(headers["x-phis-transport-door"], String(count)).toBe(getPhiTransportDoorMark());
    }
    expect([...statuses]).toContain(200);
    expect([...statuses]).toContain(431);
  });

  it("keeps the mark in every copy of the module, as a route bundle is one apart from instrumentation", async () => {
    const mark = getPhiTransportDoorMark();
    vi.resetModules();
    const again = await import("./transport-door.ts");
    expect(again.getPhiTransportDoorMark()).toBe(mark);
    expect(isPhiTransportDoorMark(mark)).toBe(true);
  });
});

describe("the transport port and its host", () => {
  it("binds the loopback alone, and a late error does not open it again", async () => {
    vi.stubEnv("HOSTNAME", "0.0.0.0");
    vi.stubEnv("PORT", "1");
    vi.stubEnv("PHIS_ROOT", "");
    const probe = createServer();
    const port = await listen(probe);
    await new Promise((resolve) => probe.close(resolve));

    const events: string[] = [];
    startPhiTransportListener(port, (_level, event) => events.push(event));
    const state = (globalThis as Record<symbol, unknown>)[Symbol.for("phis.transport-listener")] as Server;
    try {
      await vi.waitFor(() => expect(events).toContain("transport.listener.started"));
      expect((state.address() as AddressInfo).address).toBe(PHI_TRANSPORT_BIND);

      const relisten = vi.spyOn(state, "listen");
      vi.useFakeTimers();
      state.emit("error", new Error("accept failed"));
      await vi.advanceTimersByTimeAsync(20_000);
      expect(relisten).not.toHaveBeenCalled();
      vi.useRealTimers();
    } finally {
      vi.useRealTimers();
      vi.unstubAllEnvs();
      state.close();
    }
  });

  it("knows another stage's port from that stage's .env", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "phis-stages-"));
    try {
      for (const [stage, env] of [["prod", "PORT=5301\n"], ["test", "PORT=5400\nHOSTNAME=127.0.0.1\n"], ["plain", ""]]) {
        await mkdir(path.join(root, stage!));
        await writeFile(path.join(root, stage!, ".env"), env!);
      }
      expect(findPhiSiblingStageOnPort(5400, path.join(root, "prod"), root)).toBe("test");
      expect(findPhiSiblingStageOnPort(5301, path.join(root, "test"), root)).toMatch(/^(prod|plain)$/u);
      expect(findPhiSiblingStageOnPort(5400, path.join(root, "test"), root)).toBeNull();
      expect(findPhiSiblingStageOnPort(5311, path.join(root, "prod"), root)).toBeNull();
      expect(findPhiSiblingStageOnPort(5400, null, path.join(root, "missing"))).toBeNull();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
