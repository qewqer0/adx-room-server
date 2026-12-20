import type { Env } from "../src/common.ts";
import rooms, { GameRoom as BaseRoom, RoomDirectory } from "../src/index.ts";
import { errorResponse, HttpError, isHash, json, limit, readBytes, readJson, registry, sha } from "../src/common.ts";
import { attach, linked, matchRoute, pcLinked, requestLibrary, requestMatch } from "./link.ts";
import { linkRoute, routed } from "./paths.mjs";
export { RoomDirectory };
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

async function signMessage(secret: string, domain: string, body: Uint8Array) {
  const encoder = new TextEncoder();
  const prefix = encoder.encode(domain);
  const buffer = new Uint8Array(prefix.length + body.length);
  buffer.set(prefix);
  buffer.set(body, prefix.length);
  const key = await crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, buffer));
  return [...mac].map(x => x.toString(16).padStart(2, "0")).join("");
}

// A ticket names one immutable archive, never a URL or a player. Use different MAC domains
// for the unprivileged read capability and the catalog's background replication.
async function archive(request: Request, url: URL, env: Env) {
  const store = env.LIBRARY_ZIPS;
  const secret = env.LIBRARY_DELIVERY_KEY;
  const write = request.method === "PUT";
  if (!store || !isHash(secret) || url.search || (!write && request.method !== "POST") ||
      [env.ROOM_READ_KEY, env.LIBRARY_LINK_KEY, env.PC_LINK_KEY, env.ROOM_STATS_KEY, env.REGISTRATION_FORWARD_KEY].includes(secret)) {
    throw new HttpError(404, "Archive unavailable.");
  }
  const origin = request.headers.get("Origin");
  if ((origin && (write || (origin !== url.origin && origin !== libraryOrigin(env)))) ||
      request.headers.has("Authorization") || request.headers.has("Cookie")) {
    throw new HttpError(403, "Use a download ticket only.");
  }
  const grant = write ? request.headers.get("X-Archive-Grant") ?? "" :
    new TextDecoder().decode(await readBytes(request.body, 300));
  const match = /^(v1\.(\d{13})\.([1-9]\d{0,7})\.([0-9a-f]{64})\.[a-f0-9-]{36})\.([a-f0-9]{64})$/.exec(grant);
  const now = Date.now();
  if (!match || Number(match[2]) <= now || Number(match[2]) > now + 210_000 ||
      Number(match[3]) > 25_165_824) throw new HttpError(403, "Ticket expired or invalid.");
  const encode = new TextEncoder();
  const key = await crypto.subtle.importKey("raw", encode.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
  const mac = Uint8Array.from(match[5].match(/../g)!, pair => parseInt(pair, 16));
  const message = (write ? "adx-archive-put-v1\n" : "adx-archive-get-v1\n") + match[1];
  if (!await crypto.subtle.verify("HMAC", key, mac, encode.encode(message))) {
    throw new HttpError(403, "Invalid ticket.");
  }
  const digest = match[4];
  const path = "library/v1/" + digest + ".zip";
  const size = Number(match[3]);
  if (write) {
    if (!request.body || Number(request.headers.get("Content-Length")) !== size) throw new HttpError(400, "Length mismatch.");
    const options: R2PutOptions = { onlyIf: { etagDoesNotMatch: "*" }, httpMetadata: { contentType: "application/zip" } };
    options.sha256 = digest;
    const saved = await store.put(path, request.body, options);
    if ((saved ?? await store.head(path))?.size !== size) throw new HttpError(409, "Object mismatch.");
    return new Response(null, { status: 204 });
  }
  const file = await store.get(path);
  if (!file || file.size !== size) {
    await file?.body.cancel();
    throw new HttpError(404, "Archive unavailable.");
  }
  const headers = new Headers({ "Cache-Control": "private, no-store", "Content-Type": "application/zip",
    "Content-Length": String(size), "X-Content-Type-Options": "nosniff", Vary: "Origin" });
  if (origin) headers.set("Access-Control-Allow-Origin", origin);
  return new Response(file.body, { headers });
}

// The admin gateway can request the cover of a recently counted room chart. Never
// accept an object key, return a room package, or extend the room retention period.
async function roomCover(request: Request, env: Env) {
  const secret = env.ROOM_STATS_KEY, mac = request.headers.get("X-ADX-Room-Cover");
  const missing = () => new HttpError(404, "Cover unavailable.");
  if (request.method !== "POST" || !isHash(secret) || !isHash(mac) ||
      [env.ROOM_READ_KEY,env.PC_LINK_KEY,env.LIBRARY_LINK_KEY,env.REGISTRATION_FORWARD_KEY,env.LIBRARY_DELIVERY_KEY].includes(secret)) throw missing();
  const body = await readBytes(request.body, 512);
  const encode = new TextEncoder();
  const key = await crypto.subtle.importKey("raw",encode.encode(secret),{ name:"HMAC",hash:"SHA-256" },false,["verify"]);
  const value = new TextDecoder().decode(body);
  const sig = Uint8Array.from(mac.match(/../g)!, pair => parseInt(pair,16));
  if (!await crypto.subtle.verify("HMAC",key,sig,encode.encode("adx-room-cover-v1\n"+value))) throw missing();
  const {at, identity} = JSON.parse(value);
  if (!Number.isSafeInteger(at) || Math.abs(Date.now()-at) > 60000 || typeof identity !== "string" ||
      !/^[a-f0-9]{64}:[a-f0-9]{64}$/.test(identity)) throw missing();
  const entry = (await registry<Record<string,{cover?:string}>>(env,"stat-previews",{identities:[identity]}))[identity];
  if (!isHash(entry?.cover)) throw missing();
  const image = await env.CHARTS.get(entry.cover + "/cover");
  if (!image) throw missing();
  return new Response(image.body, { headers: { "Content-Length":String(image.size),
    "Content-Type":image.httpMetadata?.contentType ?? "application/octet-stream",
    "Cache-Control":"private, no-store", "X-Content-Type-Options":"nosniff", "Content-Disposition":"attachment" } });
}

// Optional statistics use the same outbound-only transport, with a dedicated key.
// This route is not part of the public forwarding allowlist.
export class GameRoom extends BaseRoom {
  constructor(ctx: DurableObjectState, env: Env) {
    const secret = env.ROOM_STATS_KEY;
    const enabled = env.LIBRARY_ORIGIN && isHash(secret) &&
      ![env.LIBRARY_LINK_KEY, env.ROOM_READ_KEY, env.PC_LINK_KEY, env.REGISTRATION_FORWARD_KEY].includes(secret);
    super(ctx, env, enabled ? async body => {
      const origin = libraryOrigin(env);
      if (!origin) return false;
      const bytes = new TextEncoder().encode(body);
      const proof = await signMessage(secret, "adx-room-stats-v1\n", bytes);
      const result = await requestLibrary(env, origin, "/api/bridge/room-stats", {
        method: "POST", headers: { "Content-Type": "application/json", "X-ADX-Room-Stats": proof },
        body: bytes, redirect: "manual"
      });
      await result.body?.cancel();
      return result.ok;
    } : undefined);
  }
}

// The edge builds this proof itself. Never copy a caller's forwarding headers to the gateway.
async function registrationProof(request: Request, body: Uint8Array, env: Env) {
  const secret = env.REGISTRATION_FORWARD_KEY;
  const ip = request.headers.get("CF-Connecting-IP") ?? "";
  if (!isHash(secret) || [env.ROOM_READ_KEY, env.LIBRARY_LINK_KEY, env.PC_LINK_KEY, env.ROOM_STATS_KEY].includes(secret) ||
      !/^[0-9a-fA-F:.]{2,45}$/.test(ip)) {
    throw new HttpError(503, "暂时无法确认注册来源，请改用主服注册。");
  }
  const now = Date.now();
  return `v1;${now};${ip};${await signMessage(secret, `adx-register-v1\n${now}\n${ip}\n`, body)}`;
}

// Guest access is opt-in. Do not forward cookies, user authorization, arbitrary headers,
// uploaded files or a ZIP response from the primary server on this path.
const guestRead = /^\/api\/library\/charts(?:\/(?:revision|[a-f0-9]{64}\/(?:identity|thumbnail|transfer|download)))?$/;
const guestReport = /^\/api\/library\/charts\/download-receipt\/[a-f0-9-]{36}$/;

async function r2Request(env: Env, origin: string, visitor: string, path: string, method = "GET") {
  const key = env.LIBRARY_DELIVERY_KEY;
  if (!env.LIBRARY_ZIPS || !isHash(key) || [env.LIBRARY_LINK_KEY, env.ROOM_READ_KEY, env.PC_LINK_KEY,
      env.REGISTRATION_FORWARD_KEY, env.ROOM_STATS_KEY].includes(key)) {
    throw new HttpError(503, "Cloudflare 谱库暂不可用。");
  }
  const stamp = Date.now();
  // The connector shares a single upstream address. Give each visitor a daily request
  // bucket without sending their IP to the catalogue or assigning them a player account.
  const bucket = (await signMessage(key, ["adx-r2-visitor-v1", Math.floor(stamp/86400000), visitor].join("\n"),
    new Uint8Array())).slice(0,24);
  const mac = await signMessage(key, ["adx-r2-read-v1", stamp, bucket, method, path].join("\n"), new Uint8Array());
  const upstream = await requestLibrary(env, origin, path, { method, cache: "no-store", redirect: "manual",
    headers: { "Accept-Encoding": "identity", "X-ADX-R2-Read": `v1;${stamp};${bucket};${mac}` } });
  const mime = upstream.headers.get("Content-Type")?.split(";")[0].trim();
  if ((upstream.status >= 300 && upstream.status < 400) ||
      (mime !== "application/json" && !(mime === "image/webp" && path.split("?")[0].endsWith("/thumbnail")))) {
    await upstream.body?.cancel();
    throw new HttpError(502, "Cloudflare 谱库响应异常。");
  }
  return new Response(upstream.body, { status: upstream.status, headers: {
    "Cache-Control": "private, no-store", "Content-Type": mime, "X-Content-Type-Options": "nosniff"
  } });
}

// Legacy GET downloads are translated into an R2 ticket here. A cache miss must never
// trigger a fallback to the gateway, paid object storage or another mirror.
async function guestLibrary(request: Request, url: URL, env: Env, origin: string, ctx: ExecutionContext) {
  const direct = /^\/api\/library\/charts\/([a-f0-9]{64})\/download$/.exec(url.pathname);
  const source = url.searchParams.get("source");
  if (source && source !== "server" && source !== "all" && url.pathname !== "/api/library/charts") {
    throw new HttpError(404, "此谱面不在公开谱库中。");
  }
  const path = direct ? "/api/library/charts/" + direct[1] + "/transfer?source=server&route=auto&plan=2"
    : url.pathname + url.search;
  const visitor = request.headers.get("CF-Connecting-IP") ?? "unknown";
  const upstream = await r2Request(env, origin, visitor, path, request.method);
  if (!upstream.ok || !path.split("?")[0].endsWith("/transfer")) return upstream;
  const plan = await upstream.json<{ routes?: { mode: string, grant: string }[], receipt: string,
    bytes: number, sha256?: string, mode: string, version?: number }>();
  const route = plan?.routes?.[0];
  if (!route || plan.routes?.length !== 1 || route.mode !== "cloudflare" || !isHash(plan.sha256) ||
      !Number.isSafeInteger(plan.bytes) || typeof route.grant !== "string" || !/^[a-f0-9-]{36}$/.test(plan.receipt) ||
      !route.grant.includes(`.${plan.bytes}.${plan.sha256}.${plan.receipt}.`)) {
    throw new HttpError(503, "此谱面暂时无法从 Cloudflare 下载。");
  }
  const endpoint = new URL("/api/library/archive", url.origin);
  const { mode, version, bytes, sha256 } = plan;
  if (!direct) return json({ mode, version, bytes, sha256,
    receipt: plan.receipt, routes: [{ mode: "cloudflare", url: endpoint.href, grant: route.grant }] });
  const report = async (result: string) => {
    const saved = await r2Request(env, origin, visitor, "/api/library/charts/download-receipt/" + plan.receipt +
      "?route=cloudflare&result=" + result, "POST");
    await saved.body?.cancel();
  };
  const file = await archive(new Request(endpoint, { method: "POST", body: route.grant }), endpoint, env)
    .catch(error => {
      ctx.waitUntil(report(error instanceof HttpError && error.status === 404 ? "missing" : "network").catch(() => {}));
      throw error;
    });
  const stream = new FixedLengthStream(plan.bytes);
  ctx.waitUntil(file.body!.pipeTo(stream.writable).then(() => report("ok")).catch(() => {}));
  const headers = new Headers(file.headers);
  headers.set("Content-Disposition", `attachment; filename="${direct[1]}.zip"`);
  headers.set("X-Chart-Id", direct[1]);
  headers.set("X-Archive-Sha256", plan.sha256);
  return new Response(stream.readable, { headers });
}

async function forward(request: Request, url: URL, env: Env, ctx: ExecutionContext) {
  const origin = libraryOrigin(env);
  if (!origin) throw new HttpError(404, "This server provides rooms only.");
  if (origin === url.origin) throw new HttpError(503, "Library loop.");
  const method = request.method;
  if (env.PUBLIC_R2_LIBRARY === "1" && ((method === "GET" && guestRead.test(url.pathname)) ||
      (method === "POST" && guestReport.test(url.pathname)))) {
    return guestLibrary(request, url, env, origin, ctx);
  }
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
  if (url.pathname === "/api/accounts/register") {
    const bytes = await readBytes(request.body, max);
    headers.set("X-ADX-Registration", await registrationProof(request, bytes, env));
    body = bytes;
  } else if (hasBody && body && (!file || !length)) body = await readBytes(request.body, max);
  const upstream = await requestLibrary(env, origin, url.pathname + url.search, {
    method, headers, body, redirect: "manual", cache: "no-store"
  });
  if (upstream.status >= 300 && upstream.status < 400) {
    await upstream.body?.cancel();
    throw new HttpError(502, "Unexpected library redirect.");
  }
  if (env.PUBLIC_R2_LIBRARY === "1" && url.pathname === "/api/accounts/me" && upstream.ok) {
    const state = await upstream.json<Record<string, unknown>>();
    return json({ ...state, guestLibrary: true, downloadRoute: "cloudflare" });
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
  let pc = pcLinked(env) && data.librarySource !== "server" && env.PREFER_SERVER_LIBRARY !== "1";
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
  async fetch(request: Request, env: Env, ctx: ExecutionContext) {
    try {
      const url = new URL(request.url);
      if (url.pathname === "/api/bridge/room-cover") return await roomCover(request, env);
      if (url.pathname === "/api/library/archive") return await archive(request, url, env);
      if (request.method === "GET" && url.pathname === "/api/health") {
        return json({ ok: true, version: 1, transport: "websocket", roomTypes: true,
          provider: "cloudflare", library: !!env.LIBRARY_ORIGIN, guestLibrary: env.PUBLIC_R2_LIBRARY === "1" && !!env.LIBRARY_ORIGIN,
          link: linked(env), lookup: pcLinked(env) || (!!env.LIBRARY_ORIGIN && isHash(env.ROOM_READ_KEY)) });
      }
      if ((url.pathname === linkRoute || url.pathname === matchRoute) && !url.search) return await attach(request, env);
      if (routed(request.method, url.pathname)) return await forward(request, url, env, ctx);
      if (request.method === "POST" && /^\/api\/room\/\d{4}\/check$/.test(url.pathname) && (pcLinked(env) || linked(env) || isHash(env.ROOM_READ_KEY))) {
        return await lookup(request, url, env);
      }
      return await rooms.fetch(request, env);
    } catch (error) { return errorResponse(error); }
  }
};
