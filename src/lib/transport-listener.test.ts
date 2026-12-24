import { createServer, request as httpRequest, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";

import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { getPhiTransportDoorMark } from "./transport-door.ts";
import { createPhiTransportServer, readPhiOwnListen } from "./transport-listener.ts";

/* The transport port against a stand-in for the serving process's own port. */

const seen: { method: string; url: string; headers: IncomingHttpHeaders; body: string }[] = [];
let core: Server;
let door: Server;

const listen = (server: Server) => new Promise<number>((resolve) => {
  server.listen(0, "127.0.0.1", () => resolve((server.address() as AddressInfo).port));
});

beforeAll(async () => {
  core = createServer((incoming, outgoing) => {
    let body = "";
    incoming.on("data", (chunk) => { body += chunk; });
    incoming.on("end", () => {
      seen.push({ method: incoming.method!, url: incoming.url!, headers: incoming.headers, body });
      outgoing.writeHead(201, { "set-cookie": ["a=1", "b=2"], "content-type": "text/plain" });
      outgoing.end("answered");
    });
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

function call(path: string, headers: Record<string, string> = {}, method = "GET", body?: string) {
  return new Promise<{ status: number; headers: IncomingHttpHeaders; body: string }>((resolve, reject) => {
    const outgoing = httpRequest(
      { host: "127.0.0.1", port: (door.address() as AddressInfo).port, path, method, headers, agent: false },
      (answer) => {
        let text = "";
        answer.on("data", (chunk) => { text += chunk; });
        answer.on("end", () => resolve({ status: answer.statusCode!, headers: answer.headers, body: text }));
      },
    );
    outgoing.on("error", reject);
    outgoing.end(body);
  });
}

const sender = { "x-phis-transport-address": "203.0.113.10" };

describe("the transport port", () => {
  it("passes a request on with its own mark, over whatever the caller wrote", async () => {
    const answer = await call(
      "/api/v1/forms/contact?x=1",
      { ...sender, "x-phis-transport-door": "forged", "x-phis-public-proxy": "1", "x-phis-token": "key" },
      "POST",
      "a=b",
    );
    expect(answer).toMatchObject({ status: 201, body: "answered" });
    expect(answer.headers["set-cookie"]).toEqual(["a=1", "b=2"]);
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ method: "POST", url: "/api/v1/forms/contact?x=1", body: "a=b" });
    expect(seen[0]!.headers["x-phis-transport-door"]).toBe(getPhiTransportDoorMark());
    expect(seen[0]!.headers["x-phis-public-proxy"]).toBeUndefined();
    expect(seen[0]!.headers["x-phis-token"]).toBe("key");
  });

  it("forwards nothing but the two API trees, and no operator route", async () => {
    for (const path of ["/", "/setup", "/api/operator/login", "/api/setup/finish", "/api/v1/operator",
      "/api/v1/operator/sites/a/theme", "/api/v1/../operator/login", "/api/v1"]) {
      expect((await call(path, sender)).status, path).toBe(404);
    }
    expect(seen).toEqual([]);
  });

  it("refuses a request whose sender the web server did not name", async () => {
    for (const headers of [{}, { "x-phis-transport-address": "" }, { "x-phis-transport-address": "somebody" }]) {
      expect((await call("/api/v1/ready", headers as Record<string, string>)).status).toBe(403);
    }
    expect(seen).toEqual([]);
  });

  it("reaches the process where it listens, a wildcard over the loopback", () => {
    expect(readPhiOwnListen({} as unknown as NodeJS.ProcessEnv)).toEqual({ host: "127.0.0.1", port: 3000 });
    expect(readPhiOwnListen({ HOSTNAME: "0.0.0.0", PORT: "5301" } as unknown as NodeJS.ProcessEnv))
      .toEqual({ host: "127.0.0.1", port: 5301 });
    expect(readPhiOwnListen({ HOSTNAME: "10.8.0.1", PORT: "5400" } as unknown as NodeJS.ProcessEnv))
      .toEqual({ host: "10.8.0.1", port: 5400 });
  });
});
