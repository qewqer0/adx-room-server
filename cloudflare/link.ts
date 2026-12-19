import type { Env } from "../src/common.ts";
import { HttpError, isHash, json, readBytes } from "../src/common.ts";
import { linkRoute, maxInput, packetSize, requestNames, responseNames,
  roomMatch, validRequest, zipLimit } from "./paths.mjs";

interface Job {
  socket: WebSocket;
  done: (r: Response) => void;
  timer: ReturnType<typeof setTimeout>;
  length: number;
  offset: number;
  status: number;
  headers?: Headers;
  bytes?: Uint8Array<ArrayBuffer>;
}

const unavailable = () => json({ error: "Library temporarily unavailable." }, 503);
const encoder = new TextEncoder();
// Expose the Workers extension even when the shared project includes browser DOM types.
const subtle = crypto.subtle as typeof crypto.subtle & { timingSafeEqual(a: Uint8Array, b: Uint8Array): boolean };
export function linked(env: Env): boolean {
  return !!env.LIBRARY_LINK && isHash(env.LIBRARY_LINK_KEY);
}

export const matchRoute = "/api/chart-match";
export function pcLinked(env: Env): boolean {
  return !!env.LIBRARY_LINK && isHash(env.PC_LINK_KEY) && env.PC_LINK_KEY !== env.LIBRARY_LINK_KEY &&
    env.PC_LINK_KEY !== env.ROOM_READ_KEY;
}

function stub(env: Env, pc = false) {
  const namespace = env.LIBRARY_LINK as DurableObjectNamespace;
  return namespace.get(namespace.idFromName(pc ? "computer-matches-v1" : "library-v1"));
}

export async function attach(request: Request, env: Env) {
  const pc = new URL(request.url).pathname === matchRoute;
  const key = pc ? env.PC_LINK_KEY : env.LIBRARY_LINK_KEY;
  const credential = request.headers.get("X-ADX-Library-Link");
  if (!(pc ? pcLinked(env) : linked(env)) || request.method !== "GET" || request.headers.get("Upgrade")?.toLowerCase() !== "websocket" ||
      !isHash(credential) || !subtle.timingSafeEqual(encoder.encode(credential),
        encoder.encode(String(key)))) return json({ error: "Unavailable" }, 404);
  // Never store the credential in a socket attachment or Durable Object storage.
  return stub(env, pc).fetch("https://link.invalid" + (pc ? matchRoute : linkRoute), { headers: { Upgrade: "websocket" } });
}

// No account, chart list, user token or user-supplied path is sent to the computer.
export function requestMatch(env: Env, origin: string, hash: string, fullTransfer = false) {
  if (!pcLinked(env) || !isHash(hash)) throw new HttpError(404, "Unavailable");
  // The durable object consumes only this path. It never forwards the Worker origin or request headers.
  const path = new URL("/api/bridge/room-package/" + hash, origin);
  return stub(env, true).fetch(path.href,
    fullTransfer ? { headers: { "X-ADX-Library-Pick": "1" } } : undefined);
}

export function requestLibrary(env: Env, origin: string, path: string, init: RequestInit) {
  if (!linked(env)) return fetch(origin + path, init);
  if (!validRequest(init.method ?? "GET", path)) throw new HttpError(400, "Unsupported library operation.");
  const headers = new Headers(init.headers);
  headers.delete("X-ADX-Room-Read");
  headers.delete("Content-Length");
  return stub(env).fetch("https://link.invalid" + path, { method: init.method ?? "GET",
    headers, body: init.body, redirect: "manual", signal: init.signal });
}

// A single authenticated connector may answer a bounded set of library requests.
// No general network routing, filesystem paths, admin calls, room IDs, chat or user
// game tokens are accepted. The hibernating socket holds no client session state.
export class LibraryLink {
  private readonly jobs = new Map<number, Job>();
  private serial = 0;
  private allocated = 0;
  private reading = 0;
  constructor(readonly ctx: DurableObjectState) {}

  private finish(id: number, response: Response) {
    const job = this.jobs.get(id);
    if (!job) return;
    clearTimeout(job.timer);
    if (job.bytes) this.allocated -= job.bytes.byteLength;
    this.jobs.delete(id);
    job.done(response);
  }
  private failFor(socket: WebSocket) {
    for (const [id, job] of this.jobs) if (job.socket === socket) this.finish(id, unavailable());
  }

  async fetch(request: Request): Promise<Response> {
    const u = new URL(request.url);
    const path = u.pathname + u.search;
    if ((path === linkRoute || path === matchRoute) && request.headers.get("Upgrade")?.toLowerCase() === "websocket") {
      const [client, server] = Object.values(new WebSocketPair());
      for (const old of this.ctx.getWebSockets("owner")) {
        this.failFor(old);
        try { old.close(1000, "reconnected"); } catch {}
      }
      this.ctx.acceptWebSocket(server, ["owner", path === matchRoute ? "matches" : "library"]);
      return new Response(null, { status: 101, webSocket: client });
    }
    const method = request.method;
    if (!validRequest(method, path)) return json({ error: "Not found." }, 404);
    const socket = this.ctx.getWebSockets("owner").find(ws => ws.readyState === 1);
    if (!socket || this.jobs.size + this.reading >= 16) return unavailable();
    const pc = this.ctx.getTags(socket).includes("matches");
    if (pc && (method !== "GET" || !roomMatch(path))) return json({ error: "Not found." }, 404);
    const max = maxInput(method, path);
    if (max === zipLimit && this.reading > 0) return json({ error: "Upload busy." }, 429);
    const headers: Record<string, string> = {};
    if (!roomMatch(path)) for (const name of requestNames) {
      const value = request.headers.get(name);
      if (value && value.length > 4096) return json({ error: "Invalid header." }, 400);
      if (value) headers[name] = value;
    }
    let bytes: Uint8Array<ArrayBuffer>;
    this.reading++;
    try { bytes = max && request.body ? await readBytes(request.body, max) : new Uint8Array(0); }
    finally { this.reading--; }
    const id = this.serial = this.serial % 0x7fffffff + 1;
    // A user-selected chart may take tens of seconds over an uplink. Keep ordinary probes short.
    const selection = request.headers.get("X-ADX-Library-Pick");
    const viaLibrary = !pc && (selection === "pc" || selection === "server");
    if (roomMatch(path) && viaLibrary) headers["x-adx-library-pick"] = selection;
    const timeout = roomMatch(path) ? (viaLibrary || (pc && selection === "1") ? 100000 : 4100)
      : max > 8192 || u.pathname.endsWith("/download") ? 110000 : 25000;
    return new Promise<Response>(done => {
      const timer = setTimeout(() => this.finish(id, unavailable()), timeout);
      this.jobs.set(id, { done, socket, timer, length: -1, offset: 0, status: 0 });
      try {
        socket.send(JSON.stringify({ id, method, path, headers, length: bytes.length }));
        for (let i = 0; i < bytes.length; i += packetSize) {
          const part = bytes.subarray(i, i + packetSize);
          const packet = new Uint8Array(4 + part.length);
          new DataView(packet.buffer).setUint32(0, id);
          packet.set(part, 4);
          socket.send(packet);
        }
      } catch { this.finish(id, unavailable()); }
    });
  }

  webSocketMessage(socket: WebSocket, message: string | ArrayBuffer) {
    let id = 0;
    try {
      if (typeof message === "string") {
        if (message.length > 16384) return;
        const meta = JSON.parse(message);
        id = meta.id;
        const job = this.jobs.get(id);
        if (!job || job.socket !== socket) return;
        if (job.headers || !Number.isSafeInteger(meta.status) || meta.status < 200 || meta.status >= 600 ||
            (meta.status >= 300 && meta.status < 400) || !Number.isSafeInteger(meta.length) ||
            meta.length < 0 || meta.length > zipLimit || meta.length + this.allocated > zipLimit * 1.5) {
          return this.finish(id, unavailable());
        }
        const headers = new Headers({ "Cache-Control": "private, no-store" });
        for (const name of responseNames) if (typeof meta.headers?.[name] === "string") headers.set(name, meta.headers[name]);
        job.headers = headers;
        job.status = meta.status;
        job.length = meta.length;
        headers.set("Content-Length", String(job.length));
        if (!job.length) return this.finish(id, new Response(null, { status: job.status, headers }));
        job.bytes = new Uint8Array(job.length);
        this.allocated += job.length;
        return;
      }
      if (message.byteLength <= 4 || message.byteLength > packetSize + 4) return;
      id = new DataView(message).getUint32(0);
      const job = this.jobs.get(id);
      if (!job || job.socket !== socket) return;
      const part = new Uint8Array(message, 4);
      if (!job.bytes || job.offset + part.length > job.length) return this.finish(id, unavailable());
      job.bytes.set(part, job.offset);
      job.offset += part.length;
      if (job.offset === job.length) this.finish(id, new Response(job.bytes, { status: job.status, headers: job.headers }));
    } catch { if (id) this.finish(id, unavailable()); }
  }

  webSocketClose(ws: WebSocket) { this.failFor(ws); }
  webSocketError(ws: WebSocket) { this.failFor(ws); }
}
