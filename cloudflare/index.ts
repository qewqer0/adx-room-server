import type { Env } from "../src/common.ts";
import rooms, { GameRoom, RoomDirectory } from "../src/index.ts";
import { errorResponse, HttpError, isHash, json, limit, readBytes, readJson, sha } from "../src/common.ts";
import { attach, linked, matchRoute, pcLinked, requestLibrary, requestMatch } from "./link.ts";
import { linkRoute, routed } from "./paths.mjs";
export { GameRoom, RoomDirectory };
export { LibraryLink } from "./link.ts";
export { routed } from "./paths.mjs";

// Only the fixed, operator-selected HTTPS service can receive user account requests.
// Do not accept an origin, port, privileged headers or a redirect from the player.
export function libraryOrigin(env: Env): string | null {
  if (!env.LIBRARY_ORIGIN) return null;
  const url = new URL(String(env.LIBRARY_ORIGIN));
  if (url.protocol !== "https:" || url.username || url.password || url.pathname !== "/" || url.search || url.hash) {
    throw new HttpError(503, "Invalid library configuration.");
  }
  return url.origin;
}

function accountHeaders(request: Request) {
  const headers = new Headers({ Accept: request.headers.get("Accept") ?? "*/*", "Accept-Encoding": "identity" });
  for (const name of ["Content-Type", "Content-Length", "Authorization"]) {
    const value = request.headers.get(name);
    if (value !== null) headers.set(name, value);
  }
  const cookie = /(?:^|;\s*)(adx_session=[0-9a-f]{64})(?:;|$)/.exec(request.headers.get("Cookie") ?? "");
  if (cookie) headers.set("Cookie", cookie[1]);
  return headers;
}

async function forward(request: Request, url: URL, env: Env) {
  const origin = libraryOrigin(env);
  if (!origin) throw new HttpError(404, "This server provides rooms only.");
  if (origin === url.origin) throw new HttpError(503, "Library loop.");
  const method = request.method;
  const hasBody = method === "POST";
  const file = url.pathname === "/api/library/charts" || url.pathname.endsWith("/package");
  const max = file ? limit(env, "MAX_PACKAGE_BYTES", 25_165_824, 50_000_000) : 8192;
  const length = Number(request.headers.get("Content-Length") ?? 0);
  if (hasBody && (!Number.isSafeInteger(length) || length > max || length < 0)) {
    throw new HttpError(413, "Invalid request size.");
  }
  const headers = accountHeaders(request);
  // Preserve a fixed body length for the authenticated ZIP endpoint even after a Pages binding.
  let body: BodyInit | null = hasBody ? request.body : null;
  if (hasBody && body && (!file || !length)) body = await readBytes(request.body, max);
  const upstream = await requestLibrary(env, origin, url.pathname + url.search, {
    method, headers, body, redirect: "manual", cache: "no-store"
  });
  if (upstream.status >= 300 && upstream.status < 400) {
    await upstream.body?.cancel();
    throw new HttpError(502, "Unexpected library redirect.");
  }
  const response = new Response(upstream.body, upstream);
  response.headers.set("Cache-Control", "private, no-store");
  response.headers.delete("Server");
  if (!["/api/accounts/login", "/api/accounts/logout", "/api/accounts/change-password"].includes(url.pathname)) {
    response.headers.delete("Set-Cookie");
  }
  return response;
}

// The room must grant publication rights and miss its own R2 cache before this path runs.
// Users never receive the bridge key or a general-purpose URL. The normal upload still
// checks room ownership, round, ZIP integrity, per-file hashes, difficulty and quotas.
async function lookup(request: Request, url: URL, env: Env) {
  const data = await readJson(request);
  const checked = await rooms.fetch(new Request(request.url, {
    headers: request.headers, method: "POST", body: JSON.stringify(data)
  }), env);
  if (checked.status !== 200 || !isHash(data.chartHash) || !/^[1-7]$/.test(String(data.difficulty))) return checked;
  if ((await checked.clone().json<{ exists?: boolean }>()).exists !== false) return checked;
  const origin = libraryOrigin(env);
  const fromLibrary = data.librarySource === "pc" || data.librarySource === "server";
  const viaBridge = !!origin && origin !== url.origin && (linked(env) || isHash(env.ROOM_READ_KEY));
  let pc = pcLinked(env) && data.librarySource !== "server";
  if (!pc && !viaBridge) return checked;
  try {
    let response: Response | undefined;
    if (pc) {
      try {
        response = await requestMatch(env, url.origin, data.chartHash, fromLibrary);
      } catch {
        // An explicitly selected chart can still be reached via the account gateway.
      }
      if (!response?.ok && fromLibrary && viaBridge) {
        await response?.body?.cancel();
        pc = false;
      }
    }
    if (!pc) {
      const headers = new Headers({ "Accept-Encoding": "identity" });
      if (!linked(env)) headers.set("X-ADX-Room-Read", String(env.ROOM_READ_KEY));
      if (fromLibrary) headers.set("X-ADX-Library-Pick", String(data.librarySource));
      response = await requestLibrary(env, origin!, "/api/bridge/room-package/" + data.chartHash, {
        headers, redirect: "manual", signal: AbortSignal.timeout(fromLibrary ? 100000 : 4250), cache: "no-store"
      });
    }
    if (!response) return checked;
    const n = Number(response.headers.get("Content-Length"));
    const max = limit(env, "MAX_PACKAGE_BYTES", 25_165_824, 50_000_000);
    if (response.status !== 200 || !Number.isSafeInteger(n) || n < 1 || n > max) {
      await response.body?.cancel();
      return checked;
    }
    const bytes = await readBytes(response.body, n);
    if (bytes.byteLength !== n) return checked;
    const headers = new Headers({
      "Content-Type": "application/zip", "Content-Length": String(n),
      "X-Chart-Package": await sha(bytes), "X-Chart-Content": data.chartHash,
      "X-Chart-Difficulty": String(data.difficulty), "X-Player": request.headers.get("X-Player") ?? ""
    });
    if (Number.isSafeInteger(data.round)) headers.set("X-Draw-Round", String(data.round));
    const source = request.headers.get("CF-Connecting-IP");
    if (source) headers.set("CF-Connecting-IP", source);
    const uploaded = await rooms.fetch(new Request(url.origin + url.pathname.replace(/\/check$/, "/upload"), {
      method: "POST", headers, body: bytes
    }), env);
    if (!uploaded.ok) {
      await uploaded.body?.cancel();
      return checked;
    }
    const result = new Response(uploaded.body, uploaded);
    result.headers.set("X-ADX-Reuse", pc ? "pc" : "library");
    return result;
  } catch {
    return checked;
  }
}

export default {
  async fetch(request: Request, env: Env) {
    try {
      const url = new URL(request.url);
      if (request.method === "GET" && url.pathname === "/api/health") {
        return json({ ok: true, version: 1, transport: "websocket", roomTypes: true,
          provider: "cloudflare", library: !!env.LIBRARY_ORIGIN, link: linked(env), lookup: pcLinked(env) || (!!env.LIBRARY_ORIGIN && isHash(env.ROOM_READ_KEY)) });
      }
      if ((url.pathname === linkRoute || url.pathname === matchRoute) && !url.search) return await attach(request, env);
      if (routed(request.method, url.pathname)) return await forward(request, url, env);
      if (request.method === "POST" && /^\/api\/room\/\d{4}\/check$/.test(url.pathname) && (pcLinked(env) || linked(env) || isHash(env.ROOM_READ_KEY))) {
        return await lookup(request, url, env);
      }
      return await rooms.fetch(request, env);
    } catch (error) { return errorResponse(error); }
  }
};
