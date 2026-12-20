// Optional, outbound-only connector for the operator's own HTTPS chart library.
// Run from the server checkout with its installed ws dependency. No listening sockets.
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { linkRoute, packetSize, validRequest, roomMatch, maxInput,
  requestNames, responseNames, zipLimit } from "./paths.mjs";

function httpsOrigin(value) {
  const url = new URL(value);
  if (url.protocol !== "https:" || url.username || url.password || url.pathname !== "/" ||
      url.search || url.hash || !url.hostname) throw new Error("Expected one HTTPS origin.");
  return url.origin;
}

const validSecret = key => typeof key === "string" && /^[a-f0-9]{64}$/.test(key);

export function librarySession(send, library, roomKey, parentSignal, run = fetch) {
  const origin = httpsOrigin(library);
  const uploads = new Map();
  let active = 0;
  let memory = 0;
  let queue = Promise.resolve();

  function respond(id, status, headers, content) {
    // Queue complete replies without interleaving frames. Bound memory and wait for the OS socket.
    const length = content.length;
    memory += length;
    const task = queue.then(async () => {
      if (parentSignal.aborted) return;
      await send(JSON.stringify({ id, status, headers, length }));
      for (let offset = 0; offset < length; offset += packetSize) {
        const piece = content.subarray(offset, offset + packetSize);
        const packet = Buffer.allocUnsafe(4 + piece.length);
        packet.writeUInt32BE(id);
        packet.set(piece, 4);
        await send(packet);
      }
    }).finally(() => { memory -= length; });
    queue = task.catch(() => {});
    return task;
  }
  const error = (id, status) => respond(id, status, { "content-type": "application/json" },
    Buffer.from('{"error":"Library request unavailable."}'));
  async function handle(job) {
    const { id, method, path, headers: source, data } = job;
    if (active >= 16 || memory > 2 * zipLimit) return error(id, 503);
    active++;
    try {
      const target = new URL(path, origin);
      if (target.origin !== origin || target.pathname + target.search !== path) return await error(id, 400);
      const headers = new Headers({ "Accept-Encoding": "identity" });
      if (roomMatch(path)) {
        if (!validSecret(roomKey)) return await error(id, 404);
        headers.set("X-ADX-Room-Read", roomKey);
        const selected = source?.["x-adx-library-pick"];
        if (selected === "pc" || selected === "server") headers.set("X-ADX-Library-Pick", selected);
      } else {
        for (const name of requestNames) {
          const value = source?.[name];
          if (typeof value !== "string" || value.length > 4096) continue;
          if (name === "cookie" && !/^adx_session=[a-f0-9]{64}$/.test(value)) continue;
          if (name === "authorization" && !/^Bearer [a-f0-9]{64}$/i.test(value)) continue;
          headers.set(name, value);
        }
      }
      // A buffered body has a known length. Let fetch set Content-Length once on the wire.
      // Some runtimes reject an explicit header when they also derive it from this Buffer.
      const brief = roomMatch(path) && !headers.has("X-ADX-Library-Pick");
      const signal = AbortSignal.any([parentSignal, AbortSignal.timeout(brief ? 8400 : 100000)]);
      const upstream = await run(target, { method, headers, signal, redirect: "manual",
        body: method === "POST" ? data : undefined });
      if ((upstream.status >= 300 && upstream.status < 400) || Number(upstream.headers.get("content-length")) > zipLimit) {
        await upstream.body?.cancel();
        return await error(id, 502);
      }
      const out = {};
      for (const name of responseNames) {
        if (name === "set-cookie" && !["/api/accounts/login", "/api/accounts/logout", "/api/accounts/change-password"].includes(path)) continue;
        const value = upstream.headers.get(name);
        if (value && value.length < 4096) out[name] = value;
      }
      const chunks = [];
      let length = 0;
      if (upstream.body) for await (const chunk of upstream.body) {
        length += chunk.byteLength;
        if (length > zipLimit || memory + length > 3 * zipLimit) throw new Error("Large response");
        chunks.push(chunk);
      }
      await respond(id, upstream.status, out, Buffer.concat(chunks, length));
    } catch {
      if (!parentSignal.aborted) await error(id, 503);
    } finally { active--; }
  }

  function receive(message) {
    if (typeof message === "string") {
      if (message.length > 20000) throw new Error("Large metadata");
      const { id, method, path, headers, length } = JSON.parse(message);
      if (!Number.isSafeInteger(id) || id < 1 || id > 0x7fffffff || uploads.has(id)) throw new Error("Invalid id");
      if (!validRequest(method, path) || !Number.isSafeInteger(length) ||
          length < 0 || length > maxInput(method, path)) return error(id, 404);
      if (uploads.size >= 2 || memory + length > 2 * zipLimit) return error(id, 429);
      const job = { id, method, path, headers, data: Buffer.alloc(length), offset: 0 };
      if (length === 0) return handle(job);
      memory += length;
      uploads.set(id, job);
      return;
    }
    const packet = Buffer.from(message);
    if (packet.length <= 4 || packet.length > packetSize + 4) throw new Error("Invalid data");
    const id = packet.readUInt32BE(0);
    const job = uploads.get(id);
    if (!job) return;
    if (job.offset + packet.length - 4 > job.data.length) throw new Error("Data exceeded length");
    job.data.set(packet.subarray(4), job.offset);
    job.offset += packet.length - 4;
    if (job.offset === job.data.length) {
      uploads.delete(id);
      memory -= job.data.length;
      return handle(job);
    }
  }
  return receive;
}

export function runAgent(config) {
  const WebSocket = createRequire(resolve("package.json"))("ws");
  const peer = httpsOrigin(config.ADX_LINK_EDGE);
  const library = httpsOrigin(config.ADX_LINK_LIBRARY);
  const secret = config.ADX_LINK_KEY;
  if (peer === library || !validSecret(secret) || secret === config.ADX_ROOM_READ_KEY) {
    throw new Error("Use two distinct HTTPS origins and an independent link credential.");
  }
  const endpoint = peer.replace(/^https:/, "wss:") + linkRoute;
  let failures = 0;
  let stopped = false;
  let current;
  let timer;
  function connect() {
    if (stopped) return;
    const socket = new WebSocket(endpoint, { headers: { "X-ADX-Library-Link": secret },
      perMessageDeflate: false, followRedirects: false, maxPayload: packetSize + 16,
      rejectUnauthorized: true, handshakeTimeout: 15000 });
    current = socket;
    const control = new AbortController();
    const receive = librarySession(payload => new Promise((ok, fail) => {
      socket.send(payload, error => error ? fail(error) : ok());
    }), library, config.ADX_ROOM_READ_KEY, control.signal);
    let alive = true;
    let beat;
    socket.on("open", () => {
      console.log("Library connector active.");
      failures = 0;
      beat = setInterval(() => {
        if (!alive) return socket.terminate();
        alive = false;
        socket.ping();
      }, 35000);
    });
    socket.on("pong", () => { alive = true; });
    socket.on("message", (data, binary) => {
      Promise.resolve().then(() => receive(binary ? data : data.toString())).catch(() => socket.terminate());
    });
    socket.on("error", () => socket.terminate());
    socket.on("close", () => {
      control.abort();
      clearInterval(beat);
      if (stopped) return;
      console.warn("Library connector offline. Retrying.");
      timer = setTimeout(connect, Math.min(45000, 1300 * 2 ** Math.min(6, failures++)) + Math.random() * 500);
    });
  }
  connect();
  return () => { stopped = true; clearTimeout(timer); current?.terminate(); };
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const stop = runAgent(process.env);
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
}
