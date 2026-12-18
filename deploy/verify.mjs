import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import WebSocket from "ws";

const url = new URL(process.argv[2] || "http://127.0.0.1:8780");
assert.equal(url.href, url.origin + "/", "Supply a plain origin");
assert.ok(url.protocol === "https:" || (url.protocol === "http:" && url.hostname === "127.0.0.1"));
async function request(path, body, token) {
  const result = await fetch(url.origin + path, {
    method: body ? "POST" : "GET", redirect: "error", signal: AbortSignal.timeout(12000),
    headers: { "Content-Type": "application/json", ...(token ? { "X-Player": token } : {}) },
    body: JSON.stringify(body)
  });
  assert.equal(result.status, 200, path + " returned " + result.status);
  return result.json();
}

async function ping(member) {
  const endpoint = url.origin.replace(/^http/, "ws") + "/ws/rooms/" + member.room.code;
  const ws = new WebSocket(endpoint, { headers: { "X-Player": member.token }, handshakeTimeout: 8000 });
  let timer;
  try {
    await new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(new Error("WebSocket ping timed out")), 10000);
      ws.on("error", reject);
      ws.once("open", () => ws.send(JSON.stringify({ id: 1, action: "ping", body: {} })));
      ws.on("message", data => {
        try {
          const message = JSON.parse(data);
          if (message.id !== 1) return;
          assert.equal(message.room?.code, member.room.code);
          assert.equal(message.room.players.length, 2);
          resolve();
        } catch (e) { reject(e); }
      });
    });
  } finally {
    clearTimeout(timer);
    ws.close();
  }
}

assert.equal((await request("/api/health")).ok, true);
assert.equal((await request("/api/rooms")).transport, "websocket");
const password = randomBytes(12).toString("hex");
const members = [];
try {
  const host = await request("/api/create", { name: "check-host", password });
  members.push(host);
  members.push(await request("/api/join", { name: "check-guest", code: host.room.code, password }));
  await Promise.all(members.map(ping));
} finally {
  const cleanup = await Promise.allSettled(members.reverse().map(m =>
    request("/api/room/" + m.room.code + "/leave", {}, m.token)));
  for (const result of cleanup) if (result.status === "rejected") throw result.reason;
}
console.log("OK: health, room discovery, two players, WebSocket ping and leave", url.origin);
