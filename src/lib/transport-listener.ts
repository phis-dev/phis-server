/*
 * The transport port (`api.transportPort`): a second listener of the serving process, which the transport
 * host's web server forwards to (`phis transport`). It passes each request on to the process's own address
 * with a mark only it can write (`transport-door.ts`), so Core knows the door by the port the request came in
 * on, whatever the web server or the client did to any header.
 */

import { createServer, request as httpRequest, type IncomingHttpHeaders, type Server } from "node:http";
import { isIP } from "node:net";

import { PHIS_TRANSPORT_ADDRESS_HEADER } from "@phis/contracts/http";

import { PHIS_PUBLIC_PROXY_HEADER, PHIS_TRANSPORT_DOOR_HEADER } from "./proxy-cleared-headers.ts";
import { getPhiTransportDoorMark } from "./transport-door.ts";
import { findPhiSiblingStageOnPort } from "./transport-siblings.ts";

/** How long an instance waits before it tries a transport port again that another process holds. */
export const PHI_TRANSPORT_LISTEN_RETRY_MS = 5_000;

export type PhiListenAddress = { host: string; port: number };

/**
 * The transport port is opened on the loopback alone, wherever the process serves: the transport web server
 * runs on this machine, and the sender's address it writes must be nobody else's to write.
 */
export const PHI_TRANSPORT_BIND = "127.0.0.1";

/** Where the serving process listens, as its `server.js` reads it: `HOSTNAME` and `PORT` of its environment. */
export function readPhiOwnListen(env: NodeJS.ProcessEnv = process.env) {
  const host = env.HOSTNAME?.trim() || "127.0.0.1";
  return {
    // A wildcard is reached over the loopback of its family.
    host: host === "0.0.0.0" ? "127.0.0.1" : host === "::" ? "::1" : host,
    port: Number.parseInt(env.PORT ?? "", 10) || 3000,
  };
}

const HOP_HEADERS = ["connection", "keep-alive", "proxy-connection", "te", "trailer", "upgrade", "expect"];

function withoutHopHeaders(headers: IncomingHttpHeaders) {
  const kept: IncomingHttpHeaders = { ...headers };
  for (const name of HOP_HEADERS) delete kept[name];
  return kept;
}

/**
 * The listener itself. It forwards `/api/v1/*` and `/api/site/*` and no operator route (404), and only a
 * request whose transport host named the sender's address (403). What may be asked there is the guard's.
 */
export function createPhiTransportServer(target: () => PhiListenAddress): Server {
  return createServer((incoming, outgoing) => {
    const refuse = (status: number, error: string) => {
      incoming.resume();
      outgoing.writeHead(status, { "content-type": "application/json", connection: "close" });
      outgoing.end(JSON.stringify({ error }));
    };
    const url = incoming.url ?? "";
    const pathname = url.startsWith("/") ? new URL(`http://phis${url}`).pathname : "";
    if (!/^\/api\/(v1|site)\//u.test(pathname) || /^\/api\/v1\/operator(\/|$)/u.test(pathname)) {
      return refuse(404, "Not found.");
    }
    const address = incoming.headers[PHIS_TRANSPORT_ADDRESS_HEADER];
    if (typeof address !== "string" || !isIP(address.trim())) return refuse(403, "Forbidden.");

    const passed = withoutHopHeaders(incoming.headers);
    delete passed[PHIS_PUBLIC_PROXY_HEADER];
    delete passed[PHIS_TRANSPORT_DOOR_HEADER];
    // Written first, so no count of the caller's headers can push it past a limit and off the request.
    const headers: IncomingHttpHeaders = { [PHIS_TRANSPORT_DOOR_HEADER]: getPhiTransportDoorMark(), ...passed };

    const upstream = httpRequest({ ...target(), method: incoming.method, path: url, headers, agent: false });
    upstream.on("response", (answer) => {
      const answered = withoutHopHeaders(answer.headers);
      delete answered["transfer-encoding"];
      outgoing.writeHead(answer.statusCode ?? 502, answered);
      answer.on("error", () => outgoing.destroy());
      answer.pipe(outgoing);
    });
    upstream.on("error", () => {
      if (outgoing.headersSent) outgoing.destroy();
      else refuse(502, "Bad gateway.");
    });
    // A caller that goes away takes its forwarded request with it.
    outgoing.on("close", () => {
      if (!outgoing.writableFinished) upstream.destroy();
    });
    incoming.on("error", () => upstream.destroy());
    incoming.pipe(upstream);
  });
}

const PHI_TRANSPORT_LISTENER_STATE = Symbol.for("phis.transport-listener");
const processState = globalThis as typeof globalThis & { [PHI_TRANSPORT_LISTENER_STATE]?: Server };

export type PhiTransportListenerLog = (level: "info" | "error", event: string, message: string) => void;

/**
 * Opens `port` once per process. Where another process holds it -- a further instance of the stage on this
 * host -- this one says so once and takes it over when it is free again.
 */
export function startPhiTransportListener(port: number, log: PhiTransportListenerLog) {
  if (processState[PHI_TRANSPORT_LISTENER_STATE]) return;
  if (port === readPhiOwnListen().port) {
    log("error", "transport.listener.failed", `api.transportPort ${port} is the port this instance serves on; name another.`);
    return;
  }
  const sibling = findPhiSiblingStageOnPort(port, process.env.PHIS_ROOT?.trim() || null);
  if (sibling) {
    log("error", "transport.listener.failed", `api.transportPort ${port} is the port stage "${sibling}" serves on; name another.`);
    return;
  }
  const server = createPhiTransportServer(() => readPhiOwnListen());
  processState[PHI_TRANSPORT_LISTENER_STATE] = server;
  let said = false;
  // An error of a listening server (an accept that failed) leaves it listening: nothing to open again.
  const listen = () => {
    if (!server.listening) server.listen(port, PHI_TRANSPORT_BIND);
  };
  let retry: NodeJS.Timeout | null = null;
  server.on("error", (error) => {
    if (server.listening) {
      log("error", "transport.listener.failed", `The transport port reported: ${error.message}`);
      return;
    }
    if (!said) {
      said = true;
      log("error", "transport.listener.failed", `The transport port ${PHI_TRANSPORT_BIND}:${port} could not be opened: ${error.message}`);
    }
    if (retry) return;
    retry = setTimeout(() => {
      retry = null;
      listen();
    }, PHI_TRANSPORT_LISTEN_RETRY_MS);
    retry.unref();
  });
  server.on("listening", () => {
    said = false;
    log("info", "transport.listener.started", `The transport port listens on ${PHI_TRANSPORT_BIND}:${port}.`);
  });
  server.unref();
  listen();
}
