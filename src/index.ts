import type { Env } from "./common.ts";
import { errorResponse, HttpError, json, readJson, registry, sha } from "./common.ts";
export { GameRoom } from "./room.ts";
export { RoomDirectory } from "./directory.ts";

export default {
  async fetch(request: Request, env: Env) {
    try {
      const { pathname } = new URL(request.url);
      if (request.method === "GET" && pathname === "/api/health") return json({ ok: true, version: 1, transport: "websocket" });
      if (request.method === "GET" && pathname === "/api/rooms") {
        const result = await registry<Record<string, unknown>>(env, "list", {});
        return json({ ...result, version: 1, transport: "websocket", roomTypes: true });
      }
      const headers = new Headers(request.headers);
      const address = request.headers.get("CF-Connecting-IP") ?? "local";
      const source = (await sha(address)).slice(0, 24);
      headers.set("x-room-source", source);
      if (request.method === "POST" && (pathname === "/api/create" || pathname === "/api/join")) {
        const payload = await readJson(request);
        const creating = pathname === "/api/create";
        const code = creating ? (await registry<{code:string}>(env, "create", { source })).code : String(payload.code ?? "");
        if (!/^\d{4}$/.test(code)) throw new HttpError(400, "Enter a four-digit room code.");
        if (!creating) {
          await registry(env, "join", { source });
          const available = await registry<{exists:boolean}>(env, "exists", { code });
          if (!available.exists) throw new HttpError(404, "Room no longer exists.");
        }
        const stub = env.ROOMS.get(env.ROOMS.idFromName(code));
        const response = await stub.fetch("https://internal/" + (creating ? "create/" : "join/") + code,
          { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload) });
        if (creating && !response.ok) await registry(env, "remove", { code });
        return response;
      }
      const socket = /^\/ws\/rooms\/(\d{4})$/.exec(pathname);
      const room = /^\/api\/room\/(\d{4})(?:\/(upload|check|cover|package|leave))?$/.exec(pathname);
      const code = socket?.[1] ?? room?.[1];
      const action = socket ? "socket" : room?.[2] ?? "state";
      const method = ["upload", "check", "leave"].includes(action) ? "POST" : "GET";
      if (!code || method !== request.method) throw new HttpError(404, "Unknown endpoint.");
      const stub = env.ROOMS.get(env.ROOMS.idFromName(code));
      return stub.fetch(new Request("https://internal/" + action, { method, headers, body: request.body }));
    } catch (error) { return errorResponse(error); }
  }
};
