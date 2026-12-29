import { createHash, createHmac, createPrivateKey, randomUUID, sign, timingSafeEqual } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { once } from "node:events";
import { createReadStream, readFileSync, realpathSync } from "node:fs";
import { open as openRoomUi } from "node:fs/promises";
import { stat } from "node:fs/promises";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import { dirname, join } from "node:path";
import { performance } from "node:perf_hooks";
import { pipeline } from "node:stream/promises";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { convertV4MiniflareOptions, Miniflare, Response as RuntimeResponse } from "miniflare";
import sharp from "sharp";
import { AccountError, Accounts, bearer, registrationAddress, sessionCookie, sessionToken } from "./accounts.mjs";
import { UploadRequests } from "./library-requests.mjs";
import { OssTransfer } from "./oss-transfer.mjs";
import { ActivityLog, PlayStatistics } from "./activity-log.mjs";
import { DownloadControl } from "./delivery.mjs";

const loopback = "127.0.0.1";
const uploadLimit = 25_165_824;
const host = process.env.ADX_HOST ?? loopback;
const publicPort = Number(process.env.ADX_PORT ?? 8780);
const publicOrigin = process.env.ADX_PUBLIC_ORIGIN ?? `http://${host}:${publicPort}`;
const rate = Number(process.env.ADX_DOWNLOAD_BPS ?? 0);
const coverLimit = 8 * 1024 * 1024;
const apkDir = process.env.ADX_APK_DIR ?? join(process.env.ADX_STATE ?? ".local", "downloads");
const supportedCoverTypes = new Set(["image/png", "image/jpeg", "image/webp"]);
const isDigest = (value) => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const storageSecret = process.env.ADX_STORAGE_SECRET ?? "";
const unified = process.env.ADX_UNIFIED_LIBRARY === "1";
function archiveOrigin(input) {
  if (!input) return "";
  const url = new URL(input);
  if (url.protocol !== "https:" || url.port || url.username || url.password || url.pathname !== "/" || url.search || url.hash) {
    throw new Error("Invalid archive origin");
  }
  return url.origin;
}
const deliveryKey = process.env.ADX_LIBRARY_DELIVERY_KEY;
const deliveryOrigin = archiveOrigin(process.env.ADX_LIBRARY_DELIVERY_ORIGIN);
const mirrorOrigin = archiveOrigin(process.env.ADX_LIBRARY_MIRROR_ORIGIN);
const mirrorSigning = mirrorOrigin && createPrivateKey({ format: "der", type: "pkcs8",
  key: Buffer.from(process.env.ADX_LIBRARY_MIRROR_SIGNING ?? "", "base64") });
if (mirrorSigning && (mirrorSigning.asymmetricKeyType !== "ed25519" || deliveryOrigin === mirrorOrigin)) {
  throw new Error("Invalid archive mirror configuration");
}
const adminToken = process.env.ADX_ACCOUNT_ADMIN_TOKEN ?? "";
const providers = { pc: Number(process.env.ADX_PC_LIBRARY_PORT ?? 0),
  server: Number(process.env.ADX_SERVER_LIBRARY_PORT ?? 18767) };
function providerSecret(source) {
  const secret = source === "pc" ? process.env.ADX_PC_STORAGE_SECRET : storageSecret;
  if (!secret || secret.length < 32) throw new AccountError(503, "Storage source not configured");
  return secret;
}
function providerPort(source) {
  if (!providers[source]) throw new AccountError(503, "Storage source offline");
  return providers[source];
}
function tlsPaths() {
  const { ADX_TLS_CERT: cert, ADX_TLS_KEY: key } = process.env;
  if (!cert || !key) return null;
  const linked = process.env.ADX_TLS_PUBLIC_DIR ?? join(dirname(cert), "public-tls", "current");
  let activeDirectory;
  try {
    activeDirectory = realpathSync(linked);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  return {
    cert: activeDirectory ? join(activeDirectory, "tls.crt") : cert,
    key: activeDirectory ? join(activeDirectory, "tls.key") : key,
  };
}

function readTls({ cert, key }) {
  return { cert: readFileSync(cert), key: readFileSync(key), minVersion: "TLSv1.2" };
}

if (deliveryOrigin && (!isDigest(deliveryKey) || [adminToken, storageSecret, process.env.ADX_ROOM_STATS_KEY,
  process.env.ADX_REGISTRATION_FORWARD_KEY, process.env.ADX_ROOM_READ_KEY].includes(deliveryKey))) {
  throw new Error("A dedicated delivery key is required");
}
let activeTlsPaths = tlsPaths();
const tls = activeTlsPaths ? readTls(activeTlsPaths) : null;
const secureCookies = Boolean(tls) || new URL(publicOrigin).protocol === "https:";
if (!tls && host !== loopback) throw new Error("A TLS certificate is required on a public listener");
if (!Number.isSafeInteger(rate) || (rate !== 0 && rate < 4096)) throw new Error("Invalid ADX_DOWNLOAD_BPS");
const accountsPath = process.env.ADX_ACCOUNTS_DB ?? join(process.env.ADX_STATE ?? ".local", "accounts.sqlite3");
const roomUiPath = process.env.ADX_ROOM_UI_BUNDLE ?? join(process.env.ADX_STATE ?? ".local", "room-ui.json");
const accounts = new Accounts(accountsPath);
const uploads = new UploadRequests(accounts.db);
const oss = new OssTransfer(process.env.ADX_OSS_BUCKET, process.env.ADX_OSS_ROLE);
const activity = new ActivityLog(join(dirname(accountsPath), "activity-pending.sqlite3"),
  events => storageJson(providers.pc ? "pc" : "server", "/activity-events", jsonPost(events)));
const downloadReceipts = new Map();
const statistics = new PlayStatistics(join(dirname(accountsPath), "statistics.sqlite3"));
const delivery = new DownloadControl(accounts.db, { mirror: Boolean(mirrorOrigin), cloudflare: Boolean(deliveryOrigin),
  oss: Boolean(oss.origin) });

function recordStat(event, server) {
  try {
    const ok = statistics.record(event, server);
    if (ok && server !== "library" && event.chart?.coverUntil > Date.now()) queueArtwork(event.chart.identity);
    return ok;
  }
  catch (error) { activity.warn(error); return false; }
}

function downloaded(details, stats) {
  recordStat({ kind: "download", chart: stats ?? {}, at: Date.now(), source: details.source,
    chartId: details.chartId, receipt: details.receipt, transport: details.transport,
    bytes: details.bytes, ms: details.ms, recovered: details.recovered }, "library");
  if (!details.r2Only) delivery.outcome(details.transport, details.account, "ok");
}

const bindings = {
  MAX_PLAYERS: "4", MAX_PACKAGE_BYTES: String(uploadLimit), MAX_ROOM_CHARTS: "30",
  MAX_STORAGE_BYTES: "2147483648", MAX_UPLOADS_PER_DAY: "150", MAX_UPLOAD_BYTES_PER_DAY: "536870912",
  MAX_DOWNLOADS_PER_DAY: "3000", MAX_ROOMS_PER_DAY: "500", MAX_ACTIVE_ROOMS: "50",
  CHART_TTL_SECONDS: "86400", ALLOW_UPLOADS: "true", ALLOW_CREATE: "true",
};
for (const name of Object.keys(bindings)) bindings[name] = process.env[name] ?? bindings[name];

const runtime = new Miniflare(convertV4MiniflareOptions({
  host: loopback, port: 0, cf: false,
  serviceBindings: {
    ROOM_STATISTICS: async request => new RuntimeResponse(null,
      { status: recordStat(await request.json(), "main") ? 204 : 503 })
  },
  handleStructuredLogs(entry) {
    const output = entry.level === "error" || entry.level === "warn" ? console.error : console.log;
    output(entry.message);
    activity.room(entry);
  },
  modules: true, scriptPath: fileURLToPath(new URL("./worker.mjs", import.meta.url)),
  compatibilityDate: "2026-12-07", bindings: { ...bindings, ROOM_STATS_ORIGIN: publicOrigin },
  durableObjects: { ROOMS: { className: "GameRoom", useSQLite: true },
    DIRECTORY: { className: "RoomDirectory", useSQLite: true } },
  durableObjectsPersist: process.env.ADX_STATE || true,
  r2Buckets: { CHARTS: "adx-ecs-room-cache" }, r2Persist: process.env.ADX_STATE || true,
}));
const upstream = await runtime.ready;
const staticPage = readFileSync(new URL("./library.html", import.meta.url), "utf8")
  .replace("/*config*/ null /*end-config*/", JSON.stringify({ unified, deliveryOrigin, mirrorOrigin, ossOrigin: oss.origin || "" }));
const adminPage = readFileSync(new URL("./accounts-admin.html", import.meta.url));
const fingerprintModule = readFileSync(new URL("./browser-fingerprint.mjs", import.meta.url));

const sensitive = new Set(["connection", "keep-alive", "proxy-authenticate", "proxy-authorization", "te", "x-adx-registration", "x-adx-room-stats",
  "x-adx-room-cover", "x-adx-r2-read",
  "trailer", "transfer-encoding", "upgrade", "host", "forwarded", "x-forwarded-for", "cf-connecting-ip",
  "authorization", "cookie", "x-storage-secret", "x-adx-room-read", "x-adx-client-ip", "proxy-connection", "expect"]);
const usage = new Map();
const authUsage = new Map();
const coverCache = new Map();
const pendingCovers = new Map();
const visibilityVersions = new Map();
let nextDownload = 0;
let activeDownloads = 0;
let activeRoomUploads = 0;
let activeReviewedUploads = 0;
let warmingOssCache = false;

function clientAddress(req) {
  const peer = req.socket.remoteAddress;
  const ip = req.headers["x-adx-client-ip"];
  if (process.env.ADX_TRUST_LOCAL_PROXY === "1" && peer === loopback && typeof ip === "string" && net.isIP(ip)) return ip;
  return peer || loopback;
}

function headersFor(req) {
  const headers = { ...req.headers };
  for (const name of sensitive) delete headers[name];
  for (const name of String(req.headers.connection ?? "").toLowerCase().split(",")) delete headers[name.trim()];
  headers["cf-connecting-ip"] = clientAddress(req);
  return headers;
}

function json(res, status, value, headers = {}) {
  const data = Buffer.from(JSON.stringify(value));
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "content-length": data.length,
    "cache-control": "no-store", "x-content-type-options": "nosniff", ...headers });
  res.end(data);
}

function admit(req) {
  const address = clientAddress(req);
  const now = Date.now();
  // A folder publish needs a preflight and an upload per song. Keep authenticated
  // admin batches and preview grids separate from the public per-address limit.
  const admin = req.url?.startsWith("/api/admin/") && validAdmin(req);
  const key = req.r2Visitor ? "r2:" + req.r2Visitor : admin ? "admin:" + address : address;
  const bucket = usage.get(key);
  if (bucket && now < bucket.until) return ++bucket.count <= (admin ? 1200 : 240);
  if (usage.size >= 8192 && !bucket) return false;
  usage.set(key, { count: 1, until: now + 60_000 });
  return true;
}

setInterval(() => {
  for (const [key, bucket] of usage) if (bucket.until < Date.now()) usage.delete(key);
  for (const [key, bucket] of authUsage) if (bucket.until < Date.now()) authUsage.delete(key);
  for (const [id, receipt] of downloadReceipts) if (receipt.expires <= Date.now()) downloadReceipts.delete(id);
}, 60_000).unref();

function validAdmin(req) {
  const token = bearer(req.headers);
  return isDigest(token) && isDigest(adminToken) && timingSafeEqual(Buffer.from(token, "hex"), Buffer.from(adminToken, "hex"));
}

function requireAdmin(req) {
  if (!validAdmin(req)) {
    throw new AccountError(401, "需要管理员令牌。");
  }
}

function countAccountAttempt(req, path, limit, windowMs = 60_000) {
  const key = `${path}:${clientAddress(req)}`;
  const now = Date.now();
  countSubjectAttempt(key, limit, windowMs, now);
}

function countSubjectAttempt(key, limit, windowMs = 60_000, now = Date.now()) {
  const previous = authUsage.get(key);
  if (!previous || now >= previous.until) {
    if (authUsage.size >= 8192 && !previous) throw new AccountError(429, "请稍后重试。");
    authUsage.set(key, { until: now + windowMs, count: 1 });
  } else if (++previous.count > limit) {
    throw new AccountError(429, "操作过于频繁，请稍后重试。");
  }
}

async function accountBody(req) {
  if (!/^application\/json(?:\s*;|$)/i.test(req.headers["content-type"] ?? "")) {
    throw new AccountError(415, "请发送 JSON 请求。");
  }
  try { return await readBounded(req, 8192); }
  catch { throw new AccountError(400, "请求格式无效。"); }
}

function decodeAccountInput(bytes) {
  try {
    const body = JSON.parse(bytes.toString("utf8"));
    if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error("Invalid JSON object");
    return body;
  } catch {
    throw new AccountError(400, "请求格式无效。");
  }
}

async function accountInput(req) {
  return decodeAccountInput(await accountBody(req));
}

async function accountRoutes(req, res, path) {
  const token = sessionToken(req.headers);
  if (req.method === "GET" && path === "/api/accounts/me") {
    return json(res, 200, { account: accounts.session(token), registrationOpen: accounts.registrationOpen() });
  }
  if (req.method === "POST" && path === "/api/accounts/register") {
    const bytes = await accountBody(req);
    // Use the same gateway-derived address as rooms, never a caller-supplied proxy header.
    const ip = registrationAddress(headersFor(req)["cf-connecting-ip"], req.headers["x-adx-registration"], bytes,
      process.env.ADX_REGISTRATION_FORWARD_KEY);
    accounts.checkRegistration(ip);
    countSubjectAttempt(`${path}:${ip}`, 5);
    return json(res, 201, { account: await accounts.create(decodeAccountInput(bytes), false, ip) });
  }
  if (req.method === "POST" && path === "/api/accounts/login") {
    countAccountAttempt(req, path, 15);
    const result = await accounts.login(await accountInput(req));
    return json(res, 200, result, { "set-cookie": sessionCookie(result.token, secureCookies) });
  }
  if (req.method === "POST" && path === "/api/accounts/display-name") {
    const account = accounts.session(token);
    if (!account) throw new AccountError(401, "请先登录谱库账号。");
    countSubjectAttempt("display-name:" + account.username, 20);
    return json(res, 200, { account: accounts.changeDisplayName(token, await accountInput(req)) });
  }
  if (req.method === "POST" && path === "/api/accounts/change-password") {
    countAccountAttempt(req, path, 30);
    const account = accounts.session(token);
    if (!account) throw new AccountError(401, "请先登录谱库账号。");
    countSubjectAttempt("password-per-account:" + account.username, 6);
    await accounts.changePassword(token, await accountInput(req));
    return json(res, 200, { ok: true }, { "set-cookie": sessionCookie(null, Boolean(tls)) });
  }
  if (req.method === "POST" && path === "/api/accounts/logout") {
    accounts.logout(token);
    return json(res, 200, { ok: true }, { "set-cookie": sessionCookie(null, secureCookies) });
  }
  const pendingPackage = /^\/api\/accounts\/upload-requests\/([a-f0-9]{48})\/package$/.exec(path);
  if (path === "/api/accounts/upload-requests" || pendingPackage) {
    const account = accounts.session(token);
    if (!account) throw new AccountError(401, "请先登录再提交谱面审核。");
    if (req.method === "GET" && path === "/api/accounts/upload-requests") {
      return json(res, 200, { requests: uploads.list(account.username) });
    }
    if (req.method === "POST" && path === "/api/accounts/upload-requests") {
      return json(res, 201, { request: uploads.add(account.username, await accountInput(req)) });
    }
    if (req.method === "POST" && pendingPackage) {
      return json(res, 200, { request: await publishReviewedUpload(req, account.username, pendingPackage[1]) });
    }
  }
  return json(res, 404, { error: "账号接口不存在。" });
}

async function adminRoutes(req, res, url) {
  requireAdmin(req);
  const path = url.pathname;
  if (path === "/api/admin/library/wmc" && req.method === "GET") {
    return json(res, 200, await storageJson("server", "/admin/wmc", {}, 20000));
  }
  if (path === "/api/admin/library/charts" && req.method === "GET") {
    const params = new URLSearchParams();
    for (const key of ["view", "q", "level", "offset", "limit"]) {
      if (url.searchParams.has(key)) params.set(key, url.searchParams.get(key));
    }
    return json(res, 200, await storageJson("server", "/admin/charts?" + params, {}, 12000));
  }
  const preview = /^\/api\/admin\/library\/charts\/([a-f0-9]{64})\/thumbnail$/.exec(path);
  if (preview && req.method === "GET") return libraryThumbnail(res, "server", preview[1], true);
  const change = /^\/api\/admin\/library\/charts\/([a-f0-9]{64})$/.exec(path);
  if (change && req.method === "PATCH") {
    const { action, revision } = await accountInput(req);
    if (!["trash", "restore"].includes(action) || !isDigest(revision)) {
      throw new AccountError(400, "请指定谱面、操作和列表版本。");
    }
    const result = await storageJson("server", "/admin/charts/" + change[1], jsonPost({ action, revision }), 30000);
    const affected = new Set(result.affected);
    // Invalidate every matching ZIP, including pre-issued plans and thumbnail loads still in flight.
    for (const id of affected) {
      visibilityVersions.set(id, (visibilityVersions.get(id) ?? 0) + 1);
      for (const prefix of ["server:", "admin:"]) {
        coverCache.delete(prefix + id);
        pendingCovers.delete(prefix + id);
      }
    }
    for (const [key, record] of downloadReceipts) {
      if (record.details.source === "server" && affected.has(record.details.chartId)) downloadReceipts.delete(key);
    }
    return json(res, 200, { id: result.id, removedAt: result.removedAt, copies: affected.size });
  }
  if (path === "/api/admin/library/duplicates" && req.method === "GET") {
    const chartSha256 = url.searchParams.get("chartSha256");
    const musicSha256 = url.searchParams.get("musicSha256");
    if (!isDigest(chartSha256) || !isDigest(musicSha256)) throw new AccountError(400, "需要谱面和音乐的 SHA-256。");
    const params = new URLSearchParams({ chartSha256, musicSha256 });
    return json(res, 200, await storageJson("server", "/admin/duplicates?" + params, {}, 15000));
  }
  // The administrator publishes straight to the canonical library. The storage service
  // repeats content and ZIP validation even when the browser preflight was skipped.
  if (path === "/api/admin/library/charts" && req.method === "POST") {
    if (!validLength(req, uploadLimit)) throw new AccountError(413, "请上传 24 MiB 以内的单曲 ZIP。");
    if (req.headers["content-type"]?.split(";")[0].trim().toLowerCase() !== "application/zip") {
      throw new AccountError(415, "请上传 ZIP 文件。");
    }
    const response = await providerRequest(req, res, "server", "/charts", true);
    return relay(res, response);
  }
  if (path === "/api/admin/download-routing") {
    if (req.method === "GET") return json(res, 200, delivery.report());
    if (req.method === "POST") return json(res, 200, delivery.save(await accountInput(req)));
  }
  if (path === "/api/admin/download-routing/reset" && req.method === "POST") {
    delivery.clear((await accountInput(req)).mode);
    return json(res, 200, delivery.report());
  }
  if (path === "/api/admin/dashboard" && req.method === "GET") {
    const days = Number(url.searchParams.get("days") || 7);
    if (![1, 7, 30].includes(days)) throw new AccountError(400, "请选择今天、近 7 天或近 30 天。");
    const data = statistics.dashboard(days);
    const { top } = data;
    await decorateCharts(top);
    const members = accounts.db.prepare(`SELECT count(*) AS total, count(*) FILTER (WHERE status='active') AS active,
      count(*) FILTER (WHERE status='pending' AND review_hidden=0) AS pending,
      count(*) FILTER (WHERE registered_at>=?) AS registrations FROM accounts`).get(data.from);
    members.reviews = accounts.db.prepare("SELECT count(*) AS n FROM upload_requests WHERE status='pending'").get().n;
    return json(res, 200, { ...data, members, routing: delivery.report() });
  }
  if (path === "/api/admin/statistics" && req.method === "GET") {
    const data = statistics.report(url.searchParams);
    if (!data) throw new AccountError(400, "统计查询条件无效。");
    if (data.view === "charts") await decorateCharts(data.items);
    return json(res, 200, data);
  }
  const roomArt = /^\/api\/admin\/statistics\/charts\/([1-9][0-9]{0,14})\/thumbnail$/.exec(path);
  if (roomArt && req.method === "GET") return libraryThumbnail(res, "stats", roomArt[1]);
  if (path === "/api/admin/library/oss-cache" && req.method === "POST") {
    const { source, id } = await accountInput(req);
    if (!["pc", "server"].includes(source) || !isDigest(id)) throw new AccountError(400, "请指定谱包来源和 ID。");
    return json(res, 200, await warmOssCache(source, id));
  }
  if (path === "/api/admin/accounts" && req.method === "GET") {
    return json(res, 200, { accounts: accounts.list(), registrationOpen: accounts.registrationOpen() });
  }
  if (path === "/api/admin/accounts" && req.method === "POST") {
    return json(res, 201, { account: await accounts.create(await accountInput(req), true) });
  }
  if (path === "/api/admin/accounts/batch" && req.method === "POST") {
    return json(res, 200, accounts.batch(await accountInput(req)));
  }
  if (path === "/api/admin/registration" && req.method === "PATCH") {
    return json(res, 200, accounts.setRegistration((await accountInput(req)).open));
  }
  const accountPath = /^\/api\/admin\/accounts\/([^/]+)$/.exec(path);
  if (req.method === "PATCH" && accountPath) {
    let name;
    try { name = decodeURIComponent(accountPath[1]); }
    catch { throw new AccountError(400, "账号名称无效。"); }
    return json(res, 200, { account: await accounts.update(name, await accountInput(req)) });
  }
  if (req.method === "GET" && path === "/api/admin/upload-requests") {
    return json(res, 200, { requests: uploads.list() });
  }
  const review = /^\/api\/admin\/upload-requests\/([a-f0-9]{48})$/.exec(path);
  if (review && req.method === "PATCH") {
    const { action } = await accountInput(req);
    if (action === "reject") return json(res, 200, { request: uploads.review(review[1], "rejected") });
    if (action === "approve") return json(res, 200, { request: uploads.review(review[1], "approved") });
    throw new AccountError(400, "请选择通过或驳回。");
  }
  return json(res, 404, { error: "管理接口不存在。" });
}

async function storageUpload(source, path, bytes) {
  return storageJson(source, path, { method: "POST", body: bytes,
    headers: { "content-type": "application/zip" } }, 120_000);
}

async function storageJson(source, path, options = {}, timeout = 3500) {
  try {
    const response = await fetch(`http://${loopback}:${providerPort(source)}${path}`, { ...options,
      headers: { ...options.headers, "x-storage-secret": providerSecret(source) }, signal: AbortSignal.timeout(timeout) });
    const result = await response.json();
    if (!response.ok) throw new AccountError(response.status, result.error ?? "谱包处理失败。");
    return result;
  } catch (error) {
    if (error instanceof AccountError) throw error;
    throw new AccountError(503, "谱库存储暂时无法访问，请稍后重试。");
  }
}

async function cacheEntry(source, id) {
  const { bytes, revision, stats } = await storageJson(source, `/charts/${id}/revision`);
  if (!isDigest(revision) || !Number.isSafeInteger(bytes) || bytes < 1 || bytes > uploadLimit) {
    throw new AccountError(413, "OSS 试用支持 24 MiB 以内的单曲 ZIP。");
  }
  return { bytes, revision, stats, key: oss.cacheKey(source, id, revision) };
}

function jsonPost(value) {
  return { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(value) };
}

async function warmOssCache(source, id) {
  if (!oss.origin) throw new AccountError(503, "OSS 尚未启用。");
  if (warmingOssCache) throw new AccountError(429, "已有谱包正在预热，请稍后重试。");
  warmingOssCache = true;
  try {
    const { bytes, revision, key } = await cacheEntry(source, id);
    if (!await oss.exists(key, bytes)) {
      const url = await oss.putUrl(key, bytes);
      await storageJson(source, `/charts/${id}/oss-cache`, jsonPost({ url, revision }), 120_000);
      if (!await oss.exists(key, bytes)) throw new AccountError(502, "OSS 缓存未写入。");
    }
    return { source, id, bytes, mode: "oss" };
  } finally {
    warmingOssCache = false;
  }
}

function archiveGrant(mode, bytes, digest, nonce, write = false) {
  const content = ["v1", Date.now() + 180_000, bytes, digest, nonce].join(".");
  if (mode === "mirror") return content + "." + sign(null,
    Buffer.from("adx-mirror-get-v1\n" + content), mirrorSigning).toString("hex");
  const domain = write ? "adx-archive-put-v1\n" : "adx-archive-get-v1\n";
  return content + "." + createHmac("sha256", deliveryKey).update(domain + content).digest("hex");
}

async function deliveryPlan(source, id, nonce, username, ordered, r2Only = false) {
  const { bytes, stats } = await storageJson(source, "/charts/" + id + "/revision");
  const digest = stats?.archiveSha256;
  if (!Number.isSafeInteger(bytes) || bytes < 1 || bytes > uploadLimit) throw new AccountError(413, "谱包过大。");
  if (r2Only && (stats?.r2Allowed === false || !delivery.enabled("cloudflare") || !isDigest(digest))) {
    throw new AccountError(503, "Cloudflare 下载暂不可用，请稍后重试。");
  }
  const order = r2Only ? ["cloudflare"] : delivery.order(source, username, isDigest(digest), stats?.r2Allowed !== false);
  const routes = order.flatMap(mode => {
    if (mode === "gateway" || mode === "oss") return ordered ? [{ mode }] : [];
    const origin = mode === "mirror" ? mirrorOrigin : deliveryOrigin;
    return [{ mode, url: new URL("/api/library/archive", origin).href, grant: archiveGrant(mode, bytes, digest, nonce) }];
  });
  if (!ordered && !routes.length) return null;
  const sha256 = isDigest(digest) ? digest : undefined;
  return { mode: ordered ? "ordered" : "routes", version: ordered ? 2 : undefined,
    bytes, sha256, routes, stats };
}

function ticketFor(id, username, source, chartId, mode) {
  const row = downloadReceipts.get(id);
  if (!row?.ordered || row.confirmed || row.expires <= Date.now() || row.details.account !== username ||
      row.details.source !== source || row.details.chartId !== chartId || !row.routes.includes(mode)) {
    throw new AccountError(404, "下载凭证无效或已过期。");
  }
  if (!delivery.enabled(mode)) throw new AccountError(503, "该下载通道已停用，请刷新下载计划。");
  return row;
}

function failedAttempt(receipt, mode, reason) {
  if (receipt.confirmed || receipt.failures.has(mode)) return;
  receipt.failures.add(mode);
  if (!receipt.details.r2Only) delivery.outcome(mode, receipt.details.account, reason);
  try { statistics.failure(mode, reason); } catch (error) { activity.warn(error); }
}

async function uploadedArchive(id, bytes) {
  const local = http.get({ hostname: loopback, port: providers.server, path: "/charts/" + id,
    headers: { "x-storage-secret": storageSecret }, signal: AbortSignal.timeout(30_000) });
  const [response] = await once(local, "response");
  if (response.statusCode !== 200 || Number(response.headers["content-length"]) !== bytes) {
    response.destroy();
    throw new Error("Upload unavailable");
  }
  return readBounded(response, bytes);
}

// Replicate only fully validated uploads, never temporary room files or user data. Work serially
// outside the upload request. A restart, missing network or interrupted copy leaves the job pending.
function startReplication() {
  if (!unified || !deliveryOrigin || process.env.ADX_LIBRARY_REPLICATE_UPLOADS === "0") return;
  const db = new DatabaseSync(join(dirname(accountsPath), "delivery.sqlite3"));
  db.exec("CREATE TABLE IF NOT EXISTS copies (id TEXT, target TEXT, PRIMARY KEY(id,target)) WITHOUT ROWID");
  const copied = db.prepare("SELECT 1 FROM copies WHERE id=? AND target=?");
  const mark = db.prepare("INSERT OR IGNORE INTO copies VALUES (?,?)");
  const replica = mirrorOrigin && createHash("sha256").update(mirrorOrigin + "\n" + deliveryOrigin).digest("hex");
  const archive = new URL("/api/library/archive", deliveryOrigin);
  let backoff = 0;
  async function copy({ id, bytes, r2Allowed = true }) {
    if (!isDigest(id) || !Number.isSafeInteger(bytes) || bytes < 1 || bytes > uploadLimit) return;
    if (!r2Allowed) {
      if (!replica || copied.get(id, replica)) return;
      // The mirror verifies the existing Ed25519 copy grant and the exact ZIP digest.
      const body = await uploadedArchive(id, bytes);
      if (body.length !== bytes || createHash("sha256").update(body).digest("hex") !== id) throw new Error("Invalid upload");
      const grant = ["v1", Date.now()+180000, bytes, id, randomUUID()].join(".");
      const proof = sign(null, Buffer.from("adx-mirror-direct-v1\n"+grant), mirrorSigning).toString("hex");
      const response = await fetch(new URL("/api/library/replicate", mirrorOrigin), {
        method:"PUT", redirect:"error", body, signal:AbortSignal.timeout(180000),
        headers:{"Content-Type":"application/zip","X-Archive-Grant":grant+"."+proof}
      });
      await response.body?.cancel();
      if (response.status !== 204) throw new Error("Direct mirror copy failed");
      mark.run(id, replica);
      return;
    }
    if (!copied.get(id, deliveryOrigin)) {
      const body = await uploadedArchive(id, bytes);
      if (body.length !== bytes || createHash("sha256").update(body).digest("hex") !== id) throw new Error("Invalid upload");
      const response = await fetch(archive, { method: "PUT", redirect: "error", body, signal: AbortSignal.timeout(180000),
        headers: { "Content-Type": "application/zip", "X-Archive-Grant": archiveGrant("cloudflare", bytes, id, randomUUID(), true) } });
      await response.body?.cancel();
      if (response.status !== 204) throw new Error("Archive copy failed");
      mark.run(id, deliveryOrigin);
    }
    if (replica && !copied.get(id, replica)) {
      // Only a short-lived read capability reaches the mirror. It has no access to our signing keys.
      const grant = archiveGrant("cloudflare", bytes, id, randomUUID());
      const proof = sign(null, Buffer.from("adx-mirror-copy-v1\n" + grant), mirrorSigning).toString("hex");
      const response = await fetch(new URL("/api/library/replicate", mirrorOrigin), { method: "POST",
        redirect: "error", body: grant + "." + proof, signal: AbortSignal.timeout(120000) });
      await response.body?.cancel();
      if (response.status !== 204) throw new Error("Mirror copy failed");
      mark.run(id, replica);
    }
  }
  async function pump() {
    let failed = false;
    try {
      const { items } = await storageJson("server", "/uploaded-archives");
      for (const item of items) {
        try { await copy(item); } catch { failed = true; }
      }
    } catch { failed = true; }
    if (failed && !backoff) console.warn("Library copy pending. Will retry.");
    backoff = failed ? Math.min(900_000, backoff * 2 || 60_000) : 0;
    setTimeout(pump, backoff || 30_000).unref();
  }
  setTimeout(pump, 5000).unref();
}

async function downloadTransfer(source, id, allowed = true) {
  const fallback = { mode: "proxy", url: `/api/library/charts/${id}/download?source=${source}` };
  if (!oss.origin || !allowed) {
    // Old clients can request an origin ticket without asking for the ordered plan.
    if (source === "server") await storageJson(source, "/charts/" + id + "/revision");
    return fallback;
  }
  try {
    const { key, bytes, stats } = await cacheEntry(source, id);
    const sha256 = stats?.archiveSha256;
    if (await oss.exists(key, bytes)) return { mode: "oss", url: await oss.getUrl(key), bytes, stats, sha256 };
  } catch (error) {
    if (error instanceof AccountError && error.status === 404) throw error;
    // An unavailable backend is different from a cache miss.
    return { ...fallback, outage: true };
  }
  return fallback;
}

async function saveOssUpload(ticket, url) {
  ticket.source ??= ticket.requestedSource !== "all" ? ticket.requestedSource : await providerHealth("pc") ? "pc" : "server";
  const chart = await storageJson(ticket.source, "/oss-import", jsonPost({ url, bytes: ticket.bytes, sha256: ticket.sha256 }), 120_000);
  if (chart.id === ticket.sha256) {
    try {
      const { key } = await cacheEntry(ticket.source, chart.id);
      await (await oss.getClient()).copy(key, ticket.key);
    } catch {
      // The chart is already saved in the chosen library even if the cache cannot be populated.
    }
  }
  return { source: ticket.source, chart };
}

async function publishReviewedUpload(req, username, id) {
  if (!validLength(req, uploadLimit)) throw new AccountError(413, "请上传 24 MiB 以内的单曲 ZIP。");
  if (activeReviewedUploads >= 2) throw new AccountError(429, "谱面正在发布，请稍后重试。");
  const review = uploads.beginPublish(username, id, Number(req.headers["content-length"]));
  activeReviewedUploads++;
  try {
    const bytes = await readBounded(req, uploadLimit);
    if (createHash("sha256").update(bytes).digest("hex") !== review.archive_sha) {
      throw new AccountError(400, "请上传提交申请时选择的同一个 ZIP。");
    }
    const supplied = await storageUpload("server", "/validate", bytes);
    const expected = JSON.parse(review.metadata);
    if (supplied.chartSha256 !== review.chart_sha || supplied.musicSha256 !== review.music_sha ||
        supplied.title !== expected.title || supplied.artist !== expected.artist ||
        JSON.stringify(supplied.levels) !== JSON.stringify(expected.levels)) {
      throw new AccountError(400, "ZIP 内的谱面、音乐或曲目信息与审核记录不一致，请重新提交审核。");
    }
    const source = !unified && await providerHealth("pc") ? "pc" : "server";
    const chart = await storageUpload(source, "/charts", bytes);
    return uploads.published(id, source, chart.id);
  } catch (error) {
    uploads.reopen(id);
    throw error;
  } finally {
    activeReviewedUploads--;
  }
}

function requestFrom({ req, res, hostname, port, path, headers, body = false }) {
  return new Promise((resolve, reject) => {
    const proxy = http.request({ hostname, port, path, method: req.method, headers, timeout: 180_000 }, resolve);
    proxy.once("error", reject);
    proxy.once("timeout", () => proxy.destroy(new Error("Upstream timeout")));
    res.once("close", () => { if (!res.writableFinished) proxy.destroy(); });
    if (Buffer.isBuffer(body)) proxy.end(body);
    else if (body) req.pipe(proxy);
    else proxy.end();
  });
}

function providerRequest(req, res, source, path, body = false) {
  const headers = { "x-storage-secret": providerSecret(source) };
  if (body) headers["content-length"] = req.headers["content-length"];
  return requestFrom({ req, res, hostname: loopback, port: providerPort(source), path, headers, body });
}

async function providerHealth(source) {
  try {
    const result = await fetch(`http://${loopback}:${providerPort(source)}/health`, {
      headers: { "x-storage-secret": providerSecret(source) }, signal: AbortSignal.timeout(1800),
    });
    await result.body?.cancel();
    return result.ok;
  } catch {
    return false;
  }
}

async function findDuplicate(source, params) {
  try {
    const response = await fetch(`http://${loopback}:${providerPort(source)}/duplicates?${params}`, {
      headers: { "x-storage-secret": providerSecret(source) }, signal: AbortSignal.timeout(6000),
    });
    if (!response.ok) {
      await response.body?.cancel();
      return null;
    }
    const { chart } = await response.json();
    return chart ? { ...chart, source } : null;
  } catch {
    return null;
  }
}

async function readBounded(stream, limit) {
  const chunks = [];
  let size = 0;
  for await (const chunk of stream) {
    size += chunk.length;
    if (size > limit) throw new Error("Payload exceeds the allowed size");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, size);
}

async function roomLibraryPackage(digest, preferred) {
  const knownSource = preferred === "pc" || preferred === "server";
  const signal = AbortSignal.timeout(knownSource ? 90000 : 7500);
  for (const source of unified ? ["server"] : knownSource ? [preferred] : ["server", "pc"]) {
    try {
      const response = await fetch(`http://${loopback}:${providerPort(source)}/room-package/${digest}`, {
        headers: { "x-storage-secret": providerSecret(source) }, signal,
      });
      const size = Number(response.headers.get("content-length"));
      if (!response.ok || !Number.isSafeInteger(size) || size < 1 || size > uploadLimit) {
        await response.body?.cancel();
        continue;
      }
      const bytes = await readBounded(response.body, uploadLimit);
      if (bytes.length === size) return bytes;
    } catch {
      if (signal.aborted) break;
    }
  }
  return null;
}

// An optional sibling room service can reuse one exact chart by its content hash.
// This key grants neither browse nor account access. Never accept it as an end-user token.
async function bridgeRoomPackage(req, res, digest) {
  const expected = process.env.ADX_ROOM_READ_KEY;
  const supplied = req.headers["x-adx-room-read"];
  if (!isDigest(expected) || !isDigest(supplied) ||
      !timingSafeEqual(Buffer.from(expected, "hex"), Buffer.from(supplied, "hex"))) {
    return json(res, 404, { error: "Unavailable" });
  }
  if (activeRoomUploads >= 3) return json(res, 429, { error: "Busy" });
  activeRoomUploads++;
  try {
    const bytes = await roomLibraryPackage(digest, req.headers["x-adx-library-pick"]);
    if (!bytes) return json(res, 404, { error: "Unavailable" });
    res.writeHead(200, { "content-type": "application/zip", "content-length": bytes.length,
      "cache-control": "private, no-store", "x-content-type-options": "nosniff" });
    res.once("finish", () => activity.write("download", "completed",
      { transport: "room-bridge", file: "library-package", bytes: bytes.length }));
    res.end(bytes);
  } finally {
    activeRoomUploads--;
  }
}

async function checkRoomChart(req, res, path) {
  const body = await readBounded(req, 8192);
  const forward = (pathname, data, extra = {}) => requestFrom({ req, res,
    hostname: upstream.hostname, port: Number(upstream.port), path: pathname,
    headers: { ...headersFor(req), ...extra, "accept-encoding": "identity", "content-length": String(data.length) }, body: data });
  const response = await forward(path, body);
  if (response.statusCode !== 200) return relay(res, response);
  const check = JSON.parse((await readBounded(response, 65536)).toString("utf8"));
  if (check.exists !== false || storageSecret.length < 32 || activeRoomUploads >= 3) return json(res, 200, check);

  const { chartHash, difficulty, round, librarySource } = JSON.parse(body.toString("utf8"));
  const slot = String(difficulty);
  if (!isDigest(chartHash) || !/^[1-7]$/.test(slot)) return json(res, 200, check);
  activeRoomUploads++;
  try {
    const bytes = await roomLibraryPackage(chartHash, librarySource);
    if (!bytes) return json(res, 200, check);
    const selected = await forward(path.replace(/\/check$/, "/upload"), bytes, {
      "content-type": "application/zip", "x-chart-difficulty": slot, "x-chart-content": chartHash,
      "x-chart-package": createHash("sha256").update(bytes).digest("hex"),
      ...(Number.isSafeInteger(round) ? { "x-draw-round": String(round) } : {}),
    });
    if (selected.statusCode === 400) {
      selected.resume();
      return json(res, 200, check);
    }
    return await relay(res, selected);
  } finally {
    activeRoomUploads--;
  }
}

async function relay(res, response, { limited = false, download } = {}) {
  const controller = new AbortController();
  const meta = response.headers["x-adx-chart-stats"];
  delete response.headers["x-adx-chart-stats"];
  let bytes = 0;
  res.once("close", () => {
    controller.abort();
    response.destroy();
    if (download && !res.writableFinished) activity.write("download", "interrupted", { ...download, bytes });
  });
  if (download) res.once("finish", () => {
    activity.write("download", "completed", { ...download, bytes });
    if (download.chartId && bytes > 0 && bytes === Number(response.headers["content-length"])) {
      let stats;
      if (meta) {
        try { stats = JSON.parse(decodeURIComponent(meta)); } catch { /* keep the storage ID */ }
      }
      if (download.ordered) {
        const row = downloadReceipts.get(download.receipt);
        if (row && row.details.bytes === bytes) row.issued.add("gateway");
      } else downloaded({ ...download, bytes }, stats);
    }
  });
  const headers = { ...response.headers, "x-content-type-options": "nosniff" };
  for (const name of ["connection", "transfer-encoding", "keep-alive"]) delete headers[name];
  res.writeHead(response.statusCode, headers);
  try {
    for await (const chunk of response) {
      if (!limited) {
        bytes += chunk.length;
        if (!res.write(chunk)) await once(res, "drain", { signal: controller.signal });
        continue;
      }
      for (let offset = 0; offset < chunk.length; offset += 8192) {
        const data = chunk.subarray(offset, offset + 8192);
        nextDownload = Math.max(performance.now(), nextDownload) + data.length * 1000 / rate;
        await delay(Math.max(0, nextDownload - performance.now()), undefined, { signal: controller.signal });
        bytes += data.length;
        if (!res.write(data)) await once(res, "drain", { signal: controller.signal });
      }
    }
    res.end();
  } finally {
    response.destroy();
  }
}

async function limitedTransfer(req, res, load, download) {
  if (activeDownloads >= 8) return json(res, 429, { error: "All download slots are in use" });
  activeDownloads++;
  try {
    const response = await load();
    const ok = response.statusCode === 200;
    return await relay(res, response, { limited: rate > 0 && ok, download: ok ? { ...download, transport: "gateway" } : undefined });
  } finally {
    activeDownloads--;
  }
}

// Match both digests. Titles, filenames and the short hash shown on screen are not unique.
// One request per page, never one ZIP scan per table row. A storage outage must not hide totals.
async function roomPreviews(identities) {
  if (!identities.length) return {};
  const namespace = await runtime.getDurableObjectNamespace("DIRECTORY");
  const directory = namespace.get(namespace.idFromName("directory"));
  const response = await directory.fetch(new URL("/stat-previews", publicOrigin).href, jsonPost({ identities }));
  return response.ok ? response.json() : {};
}

async function decorateCharts(items) {
  if (!items.length) return;
  const details = items.map(item => statistics.detail(item.chartRow));
  const keys = details.map(d => d?.identity).filter(x => /^[a-f0-9]{64}:[a-f0-9]{64}$/.test(x));
  const library = keys.length ? await storageJson("server", "/admin/previews", jsonPost(keys), 2500).catch(() => ({})) : {};
  const rooms = await roomPreviews(keys.filter(k => !library[k]?.hasCover)).catch(() => ({}));
  for (const [i,item] of items.entries()) {
    const { chartRow } = item;
    delete item.chartRow;
    const detailsForChart = details[i];
    if (!detailsForChart) continue;
    const { identity, levels, edgeUntil } = detailsForChart;
    const chart = library[identity], cache = rooms[identity];
    item.levels = chart?.levels ?? cache?.levels ?? levels;
    if (!Object.keys(levels).length && cache?.levels) statistics.rememberLevels(chartRow, cache.levels);
    if (chart?.hasCover) item.thumbnail = "library/charts/" + chart.id + "/thumbnail";
    else if (detailsForChart.saved || cache?.cover || edgeUntil > Date.now()) item.thumbnail = "statistics/charts/" + chartRow + "/thumbnail";
  }
}

// Keep only a small WebP for room-only songs. Ordinary charts reuse their existing
// library artwork. Serial, bounded work cannot delay a round or block a statistics receipt.
const artQueue = new Set();
let extractingArt = false;
function queueArtwork(identity) {
  if (!/^[a-f0-9]{64}:[a-f0-9]{64}$/.test(identity) || artQueue.size >= 64 || artQueue.has(identity)) return;
  artQueue.add(identity);
  if (extractingArt) return;
  extractingArt = true;
  setImmediate(async () => {
    for (const key of artQueue) {
      try {
        const row = statistics.db.prepare(`SELECT id FROM stat_charts c WHERE identity=?
          AND NOT EXISTS(SELECT 1 FROM stat_artwork a WHERE a.chart=c.id)`).get(key);
        if (row && !(await storageJson("server", "/admin/previews", jsonPost([key])))[key]?.hasCover) {
          await roomThumbnail(row.id);
        }
      } catch (error) { activity.warn(error); }
      finally { artQueue.delete(key); }
    }
    extractingArt = false;
  });
}

async function retainThumbnail(id, bytes) {
  const image = await resizeThumbnail(bytes, 96);
  if (image.status === 200) statistics.saveThumbnail(Number(id), image.data);
  return image;
}

async function roomThumbnail(id) {
  const detail = statistics.detail(Number(id));
  if (!detail || !/^[a-f0-9]{64}:[a-f0-9]{64}$/.test(detail.identity)) return { status: 404 };
  if (detail.saved) {
    const row = statistics.db.prepare("SELECT thumb FROM stat_artwork WHERE chart=?").get(Number(id));
    if (row) return { status: 200, data: Buffer.from(row.thumb) };
  }
  const { identity, edgeUntil } = detail;
  const entry = (await roomPreviews([identity]))[identity];
  if (entry?.cover && isDigest(entry.cover) && entry.expiry > Date.now()) {
    const store = await runtime.getR2Bucket("CHARTS");
    const file = await store.get(entry.cover + "/cover");
    if (file && file.size > 0 && file.size <= coverLimit) {
      return retainThumbnail(id,Buffer.from(await file.arrayBuffer()));
    }
  }
  // Only fetch a temporary room cover when the edge reported an unexpired copy.
  const secret = process.env.ADX_ROOM_STATS_KEY;
  if (!deliveryOrigin || !isDigest(secret) || !(edgeUntil > Date.now())) return { status: 404 };
  const body = JSON.stringify({ at: Date.now(), identity });
  const proof = createHmac("sha256", secret).update("adx-room-cover-v1\n" + body).digest("hex");
  const response = await fetch(new URL("/api/bridge/room-cover", deliveryOrigin), {
    method:"POST", body, headers: { "X-ADX-Room-Cover": proof }, redirect:"error", signal:AbortSignal.timeout(9000)
  });
  const size = Number(response.headers.get("content-length"));
  if (!response.ok || !size || size > coverLimit || !supportedCoverTypes.has(response.headers.get("content-type"))) {
    await response.body?.cancel();
    return { status: 404 };
  }
  return retainThumbnail(id,Buffer.from(await response.arrayBuffer()));
}

async function adminThumbnail(res, id) {
  const upstream = await providerRequest({ method: "GET" }, res, "server", "/admin/charts/" + id + "/thumbnail");
  return decodeThumbnail(new Response(upstream, { status: upstream.statusCode, headers: upstream.headers }));
}

async function loadThumbnail(source, id) {
  const response = await fetch(`http://${loopback}:${providerPort(source)}/charts/${id}/thumbnail`, {
    headers: { "x-storage-secret": providerSecret(source) }, signal: AbortSignal.timeout(15_000),
  });
  return decodeThumbnail(response);
}

async function decodeThumbnail(response) {
  if (!response.ok) {
    await response.body?.cancel();
    return { status: [404, 422].includes(response.status) ? response.status : 503 };
  }
  const size = Number(response.headers.get("content-length"));
  const kind = response.headers.get("content-type");
  if (!size || size > coverLimit || !supportedCoverTypes.has(kind)) {
    await response.body?.cancel();
    return { status: 422 };
  }
  const sourceImage = Buffer.from(await response.arrayBuffer());
  if (sourceImage.length !== size) return { status: 422 };
  if (kind === "image/webp" && response.headers.get("x-adx-thumbnail") === "1" && size <= 512 * 1024) {
    return { status: 200, data: sourceImage };
  }
  return resizeThumbnail(sourceImage);
}

async function resizeThumbnail(sourceImage, edge = 320) {
  try {
    const image = sharp(sourceImage, { limitInputPixels: 16 * 1024 * 1024, failOn: "error" });
    if (!["jpeg", "png", "webp"].includes((await image.metadata()).format)) return { status: 422 };
    const data = await image.autoOrient().resize(edge, edge, { fit: "inside", withoutEnlargement: true })
      .webp({ quality: 78 }).toBuffer();
    return { status: 200, data };
  } catch {
    return { status: 422 };
  }
}

async function libraryThumbnail(res, source, id, admin = false) {
  const key = (admin ? "admin" : source) + ":" + id;
  let cover = coverCache.get(key);
  if (cover?.expires < Date.now()) {
    coverCache.delete(key);
    cover = undefined;
  }
  if (!cover) {
    let request = pendingCovers.get(key);
    if (!request) {
      if (pendingCovers.size >= 12) return json(res, 429, { error: "Thumbnail queue is busy" });
      const load = admin ? adminThumbnail(res, id) : source === "stats" ? roomThumbnail(id) : loadThumbnail(source, id);
      request = load.then(result => {
        if (pendingCovers.get(key) !== request) return { status: 404 };
        if (result.status === 200) {
          if (coverCache.size >= 96) coverCache.delete(coverCache.keys().next().value);
          coverCache.set(key, { ...result, expires: Math.min(result.expires ?? Infinity, Date.now() + 300_000) });
        }
        return result;
      }).finally(() => { if (pendingCovers.get(key) === request) pendingCovers.delete(key); });
      pendingCovers.set(key, request);
    }
    cover = await request;
  }
  if (cover.status !== 200) return json(res, cover.status, { error: cover.status === 404 ? "Chart has no cover" : "Cover unavailable" });
  res.writeHead(200, { "content-type": "image/webp", "content-length": cover.data.length,
    "cache-control": "private, no-store", "x-content-type-options": "nosniff" });
  res.end(cover.data);
}

function validLength(req, cap) {
  const length = req.headers["content-length"];
  return typeof length === "string" && /^[0-9]+$/.test(length) && +length > 0 && +length <= cap;
}

// Only the configured Worker can request this read-only view. A proof covers one method,
// path and query, expires quickly and is never an account, cookie or reusable archive grant.
function r2Read(req) {
  const raw = req.headers["x-adx-r2-read"];
  if (raw === undefined) return false;
  const url = new URL(req.url, publicOrigin);
  const match = /^v1;(\d{13});([0-9a-f]{24});([0-9a-f]{64})$/.exec(raw);
  const get = req.method === "GET" && /^\/api\/library\/charts(?:\/(?:revision|[a-f0-9]{64}\/(?:identity|thumbnail|transfer)))?$/.test(url.pathname);
  const receipt = req.method === "POST" && /^\/api\/library\/charts\/download-receipt\/[a-f0-9-]{36}$/.test(url.pathname);
  if (unified && deliveryOrigin && match && (get || receipt) && Math.abs(Date.now() - Number(match[1])) <= 60_000) {
    const signed = ["adx-r2-read-v1", match[1], match[2], req.method, url.pathname + url.search].join("\n");
    const expected = createHmac("sha256", deliveryKey).update(signed).digest();
    if (timingSafeEqual(expected, Buffer.from(match[3], "hex"))) return match[2];
  }
  return false;
}

async function library(req, res, url, r2Only) {
  if (!r2Only && req.headers["x-adx-r2-read"] !== undefined) throw new AccountError(403, "Cloudflare 谱库请求校验失败。");
  const account = r2Only ? { status: "active", username: "[Cloudflare]", download: true, upload: false }
    : accounts.session(sessionToken(req.headers));
  if (!account) return json(res, 401, { error: "请先登录谱库账号。" });
  if (account.status !== "active") return json(res, 403, { error: "此账号尚未通过谱库审批。" });
  const confirm = /^\/api\/library\/charts\/download-receipt\/([a-f0-9-]{36})$/.exec(url.pathname);
  const downloadZip = confirm || /\/(?:download|transfer|identity)$/.test(url.pathname);
  const allowed = downloadZip ? account.download : req.method === "POST" ? account.upload : account.download || account.upload;
  if (!allowed) return json(res, 403, { error: "此账号没有执行该操作的权限。" });
  const requested = url.searchParams.get("source") ?? "all";
  const selected = unified && (requested === "all" || (requested === "pc" && req.method === "POST")) ? "server" : requested;
  if (!["all", "pc", "server"].includes(selected)) return json(res, 400, { error: "Invalid chart source" });
  if (r2Only && selected !== "server" && url.pathname !== "/api/library/charts") {
    throw new AccountError(404, "此谱面不在公开谱库中。");
  }
  if (confirm && req.method === "POST") {
    const receipt = downloadReceipts.get(confirm[1]);
    if (!receipt || receipt.expires <= Date.now() || receipt.details.account !== account.username ||
        !!receipt.details.r2Only !== r2Only) {
      return json(res, 404, { error: "Download receipt unavailable" });
    }
    if (!receipt.confirmed) {
      if (receipt.routes) {
        const route = url.searchParams.get("route");
        if (!receipt.routes.includes(route)) return json(res, 400, { error: "Invalid receipt route" });
        if (receipt.ordered) {
          const result = url.searchParams.get("result");
          const ms = Number(url.searchParams.get("ms") ?? 0);
          if (!["ok","network","integrity","timeout","missing"].includes(result) || !Number.isSafeInteger(ms) ||
              ms < 0 || ms > 600000) return json(res, 400, { error: "Invalid route report" });
          if (result !== "ok") {
            failedAttempt(receipt, route, result);
            return json(res, 200, { ok: true });
          }
          if (!receipt.issued.has(route) || receipt.failures.has(route)) {
            return json(res, 409, { error: "This route did not issue a valid ticket" });
          }
          receipt.details.ms = ms;
          receipt.details.recovered = receipt.failures.size > 0;
        }
        receipt.details.transport = route;
      }
      activity.write("download", "client_confirmed", receipt.details);
      downloaded(receipt.details, receipt.stats);
      receipt.confirmed = true;
    }
    return json(res, 200, { ok: true });
  }
  if (url.pathname === "/api/library/charts/upload-transfer" && req.method === "POST") {
    if (!oss.origin) return json(res, 200, { mode: "proxy" });
    countAccountAttempt(req, url.pathname, 12);
    const { bytes, sha256 } = await accountInput(req);
    if (!Number.isSafeInteger(bytes) || bytes < 1 || bytes > uploadLimit || !isDigest(sha256)) {
      throw new AccountError(400, "请提供 ZIP 字节数和 SHA-256，文件上限为 24 MiB。");
    }
    try {
      return json(res, 201, await oss.createUpload(account.username, selected, bytes, sha256));
    } catch (error) {
      if (error instanceof AccountError) throw error;
      return json(res, 200, { mode: "proxy" });
    }
  }
  const finish = /^\/api\/library\/charts\/upload-transfer\/([a-f0-9]{48})\/complete$/.exec(url.pathname);
  if (finish && req.method === "POST" && oss.origin) {
    const { source, chart } = await oss.finishUpload(account.username, finish[1], saveOssUpload);
    return json(res, chart.reused ? 200 : 201, chart, { "x-chart-storage": source });
  }
  const identity = /^\/api\/library\/charts\/([a-f0-9]{64})\/identity$/.exec(url.pathname);
  if (identity && req.method === "GET") {
    if (selected === "all") return json(res, 400, { error: "Select a chart source" });
    const meta = await storageJson(selected, "/charts/" + identity[1] + "/identity", {}, 20000);
    if (meta.id !== identity[1] || !isDigest(meta.chartSha256) || !isDigest(meta.musicSha256) ||
        !Number.isSafeInteger(meta.chartBytes) || meta.chartBytes <= 0 || !Number.isSafeInteger(meta.musicBytes) ||
        meta.musicBytes <= 0 || meta.roomHash !== null && !isDigest(meta.roomHash)) {
      throw new AccountError(502, "谱面指纹无效，请刷新谱库。");
    }
    const { id, chartSha256, musicSha256, chartBytes, musicBytes, roomHash } = meta;
    return json(res, 200, { id, source: selected, chartSha256, musicSha256, chartBytes, musicBytes, roomHash });
  }
  const transfer = /^\/api\/library\/charts\/([a-f0-9]{64})\/transfer$/.exec(url.pathname);
  if (transfer && req.method === "GET" && selected !== "all") {
    const chartId = transfer[1], route = url.searchParams.get("route");
    const version = visibilityVersions.get(chartId);
    if (r2Only && ((route !== null && route !== "auto") || url.searchParams.has("receipt"))) {
      throw new AccountError(403, "此入口只提供 Cloudflare 下载。");
    }
    if (route === "oss" && url.searchParams.has("receipt")) {
      const id = url.searchParams.get("receipt");
      const row = ticketFor(id, account.username, selected, chartId, "oss");
      if (row.oss) return json(res, 200, row.oss);
      // Sign only when the ordered client actually reaches the OSS step.
      if (!row.lookup) row.lookup = downloadTransfer(selected, chartId);
      const ticket = await row.lookup;
      if (downloadReceipts.get(id) !== row) throw new AccountError(404, "下载凭证已失效。");
      const valid = ticket.mode === "oss" && ticket.bytes === row.details.bytes &&
        (!row.digest || ticket.sha256 === row.digest);
      if (!valid) {
        failedAttempt(row, "oss", ticket.outage ? "network" : "missing");
        row.oss = { mode: "miss" };
      } else {
        row.issued.add("oss");
        const { url: signedUrl, bytes, sha256 } = ticket;
        row.oss = { mode: "oss", url: signedUrl, bytes, sha256, receipt: id };
      }
      return json(res, 200, row.oss);
    }
    const receipt = randomUUID();
    const ordered = route === "auto" && url.searchParams.get("plan") === "2";
    const plan = r2Only || ordered || (selected === "server" && route === "auto" && (deliveryOrigin || mirrorOrigin))
      ? await deliveryPlan(selected, chartId, receipt, account.username, ordered, r2Only) : null;
    if (r2Only && !plan) throw new AccountError(503, "Cloudflare 谱包暂时不可用。");
    const ticket = plan ?? await downloadTransfer(selected, chartId, delivery.order(selected, account.username).includes("oss"));
    if (selected === "server" && visibilityVersions.get(chartId) !== version) {
      throw new AccountError(404, "谱面已变更，请刷新列表。");
    }
    delete ticket.outage;
    if (ticket.mode === "oss" || plan) {
      const details = { transport: ticket.mode, source: selected, chartId: transfer[1], account: account.username,
        bytes: ticket.bytes, receipt };
      if (r2Only) details.r2Only = true;
      if (downloadReceipts.size >= 4096) downloadReceipts.delete(downloadReceipts.keys().next().value);
      downloadReceipts.set(receipt, { expires: Date.now() + 600_000, details, stats: ticket.stats,
        routes: plan?.routes.map(r => r.mode), ordered, digest: ticket.sha256, failures: new Set(),
        issued: new Set(plan?.routes.filter(r => r.grant).map(r => r.mode)) });
      delete ticket.stats;
      activity.write("download", "signed_url_issued", details);
      ticket.receipt = receipt;
    }
    return json(res, 200, ticket);
  }
  if (url.pathname === "/api/library/charts/duplicates" && req.method === "GET") {
    const digest = url.searchParams.get("sha256");
    const bytes = Number(url.searchParams.get("bytes"));
    const chartSha256 = url.searchParams.get("chartSha256");
    const musicSha256 = url.searchParams.get("musicSha256");
    let params;
    if (chartSha256 !== null || musicSha256 !== null) {
      if (!isDigest(chartSha256) || !isDigest(musicSha256)) return json(res, 400, { error: "Provide both file hashes" });
      params = new URLSearchParams({ chartSha256, musicSha256 });
    } else {
      if (!isDigest(digest) || !Number.isSafeInteger(bytes) || bytes < 1 || bytes > uploadLimit) {
        return json(res, 400, { error: "Provide a ZIP SHA-256 and its byte length" });
      }
      params = new URLSearchParams({ sha256: digest, bytes: String(bytes) });
    }
    const sources = selected === "all" ? ["pc", "server"] : [selected];
    const duplicates = await Promise.all(sources.map(source => findDuplicate(source, params)));
    return json(res, 200, { chart: duplicates.find(Boolean) ?? null });
  }
  if (url.pathname === "/api/library/charts/revision" && req.method === "GET") {
    const sources = selected === "all" ? ["pc", "server"] : [selected];
    const revisions = await Promise.all(sources.map(async (source) => {
      try {
        const { sha256 } = await storageJson(source, r2Only ? "/catalog-revision?r2=1" : "/catalog-revision");
        return isDigest(sha256) ? { source, sha256 } : { source, unsupported: true };
      } catch (error) {
        return error.status === 404 ? { source, unsupported: true } : { source, offline: true };
      }
    }));
    if (revisions.some(item => item.unsupported)) return json(res, 501, { error: "Catalog revision unavailable." });
    if (revisions.every(item => item.offline)) return json(res, 503, { error: "谱库暂时无法访问。" });
    const sha256 = createHash("sha256").update(JSON.stringify(revisions)).digest("hex");
    return json(res, 200, { sha256 });
  }
  if (url.pathname === "/api/library/charts" && req.method === "GET") {
    if (unified && selected === "pc") return json(res, 200, { sources: [
      { source: selected, items: [], total: 0, online: true, scanning: false }
    ] });
    if (unified) url.searchParams.set("unified", "1");
    if (r2Only) url.searchParams.set("r2", "1");
    else url.searchParams.delete("r2");
    const sources = selected === "all" ? ["pc", "server"] : [selected];
    const result = await Promise.all(sources.map(async (source) => {
      const path = "/charts" + url.search;
      try {
        const response = await fetch(`http://${loopback}:${providerPort(source)}${path}`, {
          headers: { "x-storage-secret": providerSecret(source) }, signal: AbortSignal.timeout(7000),
        });
        const data = await response.json();
        if (response.status === 400) return { source, inputError: data.error };
        if (!response.ok) return { source, online: false };
        return { ...data, source, online: true, items: data.items.map(item => ({ ...item, source })) };
      } catch {
        return { source, online: false };
      }
    }));
    const invalid = result.find(row => row.inputError);
    if (invalid) return json(res, 400, { error: invalid.inputError });
    return json(res, 200, { sources: result });
  }
  if (url.pathname === "/api/library/charts" && req.method === "POST") {
    if (!validLength(req, uploadLimit)) return json(res, 413, { error: "Send a raw ZIP of at most 24 MiB" });
    const source = selected !== "all" ? selected : await providerHealth("pc") ? "pc" : "server";
    if (!await providerHealth(source)) return json(res, 503, { error: `${source} storage is offline` });
    const response = await providerRequest(req, res, source, "/charts", true);
    response.headers["x-chart-storage"] = source;
    return relay(res, response);
  }
  const chart = /^\/api\/library\/charts\/([a-f0-9]{64})\/download$/.exec(url.pathname);
  if (chart && req.method === "GET" && selected !== "all") {
    if (!delivery.enabled("gateway")) throw new AccountError(503, "原站下载已停用，请使用支持多线路的新版客户端。");
    const nonce = url.searchParams.get("receipt");
    if (nonce !== null) ticketFor(nonce, account.username, selected, chart[1], "gateway");
    return limitedTransfer(req, res, () => providerRequest(req, res, selected, `/charts/${chart[1]}`),
      { source: selected, chartId: chart[1], account: account.username, ordered: nonce !== null, receipt: nonce });
  }
  const thumbnail = /^\/api\/library\/charts\/([a-f0-9]{64})\/thumbnail$/.exec(url.pathname);
  if (thumbnail && req.method === "GET" && selected !== "all") {
    return libraryThumbnail(res, selected, thumbnail[1]);
  }
  return json(res, 404, { error: "Unknown library endpoint" });
}

async function downloadApk(req, res, filename) {
  const path = join(apkDir, filename);
  let file;
  try {
    file = await stat(path);
  } catch (error) {
    if (error.code === "ENOENT") return json(res, 404, { error: "APK not found" });
    throw error;
  }
  if (!file.isFile() || !file.size) return json(res, 404, { error: "APK not found" });
  const headers = { "accept-ranges": "bytes", "content-type": "application/vnd.android.package-archive",
    "content-disposition": `attachment; filename="${filename}"`, "cache-control": "private, no-cache",
    "x-content-type-options": "nosniff", "content-length": file.size };
  if (req.method === "HEAD") {
    res.writeHead(200, headers);
    return res.end();
  }

  let start = 0;
  let end = file.size - 1;
  const range = req.headers.range;
  if (range) {
    const match = /^bytes=(\d*)-(\d*)$/.exec(range);
    if (!match || (!match[1] && !match[2])) {
      return json(res, 416, { error: "Invalid byte range" }, { "content-range": `bytes */${file.size}` });
    }
    start = match[1] ? Number(match[1]) : Math.max(0, file.size - Number(match[2]));
    end = match[1] && match[2] ? Math.min(end, Number(match[2])) : end;
    if (start > end) return json(res, 416, { error: "Invalid byte range" }, { "content-range": `bytes */${file.size}` });
    headers["content-range"] = `bytes ${start}-${end}/${file.size}`;
    headers["content-length"] = end - start + 1;
  }

  res.writeHead(range ? 206 : 200, headers);
  const stream = createReadStream(path, { start, end });
  let event = "interrupted";
  try {
    await pipeline(stream, res);
    event = range ? "partial" : "completed";
  } finally {
    activity.write("download", event, { transport: "gateway", file: "apk", filename, bytes: stream.bytesRead });
  }
}

async function serveRoomUi(res) {
  let file;
  try { file = await openRoomUi(roomUiPath, "r"); }
  catch (error) {
    if (error.code === "ENOENT") return json(res, 404, { error: "暂无房间界面更新" });
    throw error;
  }
  try {
    const data = Buffer.alloc(16 * 1024 + 1);
    const { bytesRead } = await file.read(data);
    if (!bytesRead || bytesRead === data.length) return json(res, 503, { error: "房间界面更新包暂不可用" });
    res.writeHead(200, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store",
      "content-length": bytesRead, "x-content-type-options": "nosniff" });
    return res.end(data.subarray(0, bytesRead));
  } finally {
    await file.close();
  }
}

async function acceptRoomStats(req, res) {
  const key = process.env.ADX_ROOM_STATS_KEY;
  const proof = req.headers["x-adx-room-stats"];
  if (!isDigest(key) || !isDigest(proof)) return json(res, 404, { error: "Unavailable" });
  const bytes = await accountBody(req);
  const expected = createHmac("sha256", key).update("adx-room-stats-v1\n").update(bytes).digest();
  if (!timingSafeEqual(Buffer.from(proof, "hex"), expected)) return json(res, 404, { error: "Unavailable" });
  const ok = recordStat(decodeAccountInput(bytes), "edge");
  return json(res, ok ? 200 : 503, { ok });
}

async function route(req, res) {
  try {
    if (!req.url?.startsWith("/") || req.url.startsWith("//")) return json(res, 400, { error: "Invalid URL" });
    req.r2Visitor = r2Read(req);
    if (!admit(req)) return json(res, 429, { error: "Too many requests" });
    const url = new URL(req.url, publicOrigin);
    const apk = /^\/downloads\/(astrodx-(?:\d+\.){3}\d+-lan\.\d+\.apk)$/.exec(url.pathname);
    if (apk && (req.method === "GET" || req.method === "HEAD")) return await downloadApk(req, res, apk[1]);
    if (url.pathname === "/api/ui/room-bundle" && req.method === "GET") return await serveRoomUi(res);
    const bridge = /^\/api\/bridge\/room-package\/([a-f0-9]{64})$/.exec(url.pathname);
    if (bridge && req.method === "GET") return await bridgeRoomPackage(req, res, bridge[1]);
    if (url.pathname === "/api/bridge/room-stats" && req.method === "POST") return await acceptRoomStats(req, res);
    if (url.pathname === "/library/fingerprint.mjs" && req.method === "GET") {
      res.writeHead(200, { "content-type": "text/javascript; charset=utf-8", "cache-control": "no-store",
        "x-content-type-options": "nosniff" });
      return res.end(fingerprintModule);
    }
    if (["/library", "/library/admin"].includes(url.pathname) && req.method === "GET") {
      const connect = url.pathname === "/library" ? [oss.origin, deliveryOrigin, mirrorOrigin]
        .filter(Boolean).map(origin => " " + origin).join("") : "";
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store",
        "content-security-policy": `default-src 'none'; script-src 'self' 'unsafe-inline'; style-src 'unsafe-inline'; img-src blob:; connect-src 'self'${connect}; base-uri 'none'; frame-ancestors 'none'`,
        "referrer-policy": "no-referrer", "x-content-type-options": "nosniff" });
      return res.end(url.pathname === "/library/admin" ? adminPage : staticPage);
    }
    if (url.pathname.startsWith("/api/accounts/")) return await accountRoutes(req, res, url.pathname);
    if (url.pathname.startsWith("/api/admin/")) return await adminRoutes(req, res, url);
    if (url.pathname.startsWith("/api/library/")) return await library(req, res, url, Boolean(req.r2Visitor));
    const roomUpload = /^\/api\/room\/\d{4}\/upload$/.test(url.pathname) && req.method === "POST";
    if (roomUpload && !validLength(req, uploadLimit)) return json(res, 413, { error: "Invalid chart package length." });
    if (roomUpload && activeRoomUploads >= 3) return json(res, 429, { error: "Upload slots are in use." });
    if (req.method === "POST" && !roomUpload && Number(req.headers["content-length"] ?? 0) > 8192) {
      return json(res, 413, { error: "Request body is too large." });
    }
    if (req.method === "POST" && /^\/api\/room\/\d{4}\/check$/.test(url.pathname)) {
      return await checkRoomChart(req, res, url.pathname);
    }
    if (roomUpload) activeRoomUploads++;
    try {
      const load = () => requestFrom({ req, res, hostname: upstream.hostname, port: Number(upstream.port),
        path: url.pathname + url.search, headers: headersFor(req), body: req.method === "POST" });
      const roomDownload = /^\/api\/room\/(\d{4})\/(package|cover)$/.exec(url.pathname);
      if (req.method === "GET" && roomDownload) {
        return await limitedTransfer(req, res, load, { room: roomDownload[1], file: roomDownload[2] });
      }
      await relay(res, await load());
    } finally {
      if (roomUpload) activeRoomUploads--;
    }
  } catch (error) {
    if (error instanceof AccountError && !res.headersSent && !res.destroyed) {
      return json(res, error.status, { error: error.message }, error.retryAfter ? { "retry-after": error.retryAfter } : {});
    }
    if (!res.headersSent && !res.destroyed) {
      console.error("ADX request failed", error.code ?? error.name);
      json(res, 503, { error: "Service or storage is temporarily unavailable." });
    }
    else if (!res.writableFinished) res.destroy();
  }
}

const serverOpts = { requestTimeout: 900_000, headersTimeout: 12_000, maxHeaderSize: 8192 };
const server = tls ? https.createServer({ ...tls, ...serverOpts }, route) : http.createServer(serverOpts, route);
if (tls) {
  setInterval(() => {
    try {
      const next = tlsPaths();
      if (next.cert === activeTlsPaths.cert && next.key === activeTlsPaths.key) return;
      server.setSecureContext(readTls(next));
      activeTlsPaths = next;
      console.log("ADX TLS certificate reloaded");
    } catch (error) {
      console.error("ADX TLS reload failed", error.code ?? error.name);
    }
  }, 2000).unref();
}
server.maxConnections = 160;
server.on("upgrade", (req, socket, head) => {
  if (!/^\/ws\/rooms\/\d{4}$/.test(req.url) || req.headers.upgrade?.toLowerCase() !== "websocket" || !admit(req)) {
    return socket.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
  }
  const target = net.createConnection(Number(upstream.port), upstream.hostname);
  const cleanup = () => { target.destroy(); socket.destroy(); };
  socket.on("error", cleanup).on("close", cleanup);
  target.on("error", cleanup).on("close", cleanup);
  target.on("connect", () => {
    const headers = { ...headersFor(req), host: upstream.host, connection: "Upgrade", upgrade: "websocket" };
    const raw = Object.entries(headers).map(([name, value]) => `${name}: ${value}\r\n`).join("");
    target.write(`GET ${req.url} HTTP/1.1\r\n${raw}\r\n`);
    if (head.length) target.write(head);
    socket.pipe(target).pipe(socket);
  });
});
server.listen(publicPort, host, () => console.log(`ADX gateway listening on ${host}:${server.address().port}`));
startReplication();
for (const signal of ["SIGINT", "SIGTERM"]) {
  process.once(signal, async () => {
    server.close();
    await runtime.dispose();
    process.exit(0);
  });
}
