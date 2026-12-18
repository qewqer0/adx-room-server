import { randomBytes } from "node:crypto";
import OSS from "ali-oss";
import { AccountError } from "./accounts.mjs";

const metadataOrigin = "http://100.100.100.200/latest";
const uploadSeconds = 600;
const downloadSeconds = 300;
const zipHeaders = { "content-type": "application/zip", "x-oss-forbid-overwrite": "true" };

export class OssTransfer {
  constructor(bucket, role, { request = fetch, Client = OSS } = {}) {
    this.origin = /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(bucket ?? "") && /^[a-zA-Z0-9-]{1,64}$/.test(role ?? "")
      ? `https://${bucket}.oss-cn-shanghai.aliyuncs.com` : null;
    this.bucket = bucket;
    this.role = role;
    this.request = request;
    this.Client = Client;
    this.tickets = new Map();
    this.finishing = 0;
  }

  async refreshClient() {
    const get = (path, options) => this.request(metadataOrigin + path, {
      ...options, redirect: "error", signal: AbortSignal.timeout(1800),
    });
    const token = await get("/api/token", { method: "PUT",
      headers: { "X-aliyun-ecs-metadata-token-ttl-seconds": "60" } });
    if (!token.ok) throw new Error("ECS metadata token unavailable");
    const response = await get(`/meta-data/ram/security-credentials/${this.role}`, {
      headers: { "X-aliyun-ecs-metadata-token": await token.text() },
    });
    if (!response.ok) throw new Error("OSS role credentials unavailable");
    const { Code, Expiration, AccessKeyId, AccessKeySecret, SecurityToken } = await response.json();
    const expires = Date.parse(Expiration);
    if (Code !== "Success" || !AccessKeyId || !AccessKeySecret || !SecurityToken ||
        !(expires > Date.now() + (uploadSeconds + 60) * 1000)) throw new Error("Invalid OSS role credentials");
    this.client = new this.Client({ bucket: this.bucket, region: "oss-cn-shanghai", secure: true,
      timeout: 4500, authorizationV4: true, accessKeyId: AccessKeyId, accessKeySecret: AccessKeySecret,
      stsToken: SecurityToken, refreshSTSTokenInterval: 300_000 });
    this.refreshAt = expires - (uploadSeconds + 60) * 1000;
    return this.client;
  }

  async getClient() {
    if (Date.now() < this.refreshAt) return this.client;
    if (Date.now() < this.retryAt) throw new Error("OSS role credentials unavailable");
    this.refresh ??= this.refreshClient().catch(error => {
      this.retryAt = Date.now() + 10_000;
      throw error;
    }).finally(() => { this.refresh = null; });
    return this.refresh;
  }

  cacheKey(source, id, revision) {
    return `adx-selfhost/cache/${source}/${id}/${revision}.zip`;
  }

  async exists(key, bytes) {
    try {
      const result = await (await this.getClient()).getObjectMeta(key);
      return Number(result.res.headers["content-length"]) === bytes;
    } catch (error) {
      if (error.status === 404) return false;
      throw error;
    }
  }

  async putUrl(key, bytes) {
    const client = await this.getClient();
    return client.signatureUrlV4("PUT", uploadSeconds, { headers: {
      ...zipHeaders, "content-length": String(bytes),
    } }, key, ["content-length"]);
  }

  async getUrl(key) {
    const client = await this.getClient();
    return client.signatureUrlV4("GET", downloadSeconds, { queries: {
      "response-cache-control": "private, no-store",
    } }, key);
  }

  async createUpload(username, source, bytes, sha256) {
    const now = Date.now();
    for (const [id, ticket] of this.tickets) {
      if (!ticket.busy && ticket.expires <= now) this.tickets.delete(id);
    }
    const pending = [...this.tickets.values()].filter(ticket => ticket.username === username && !ticket.result);
    if (pending.length >= 3 || this.tickets.size >= 128) throw new AccountError(429, "请先完成已有上传或稍后重试。");
    const id = randomBytes(24).toString("hex");
    const key = `adx-selfhost/incoming/${id}.zip`;
    const ticket = { username, requestedSource: source, bytes, sha256, key, expires: now + uploadSeconds * 1000 };
    this.tickets.set(id, ticket);
    try {
      const url = await this.putUrl(key, bytes);
      return { mode: "oss", id, url, headers: zipHeaders, expiresAt: new Date(ticket.expires).toISOString() };
    } catch (error) {
      this.tickets.delete(id);
      throw error;
    }
  }

  async finishUpload(username, id, save) {
    const ticket = this.tickets.get(id);
    if (!ticket || ticket.username !== username || ticket.expires <= Date.now()) {
      throw new AccountError(404, "上传凭证不存在或已过期。");
    }
    if (ticket.result) return ticket.result;
    if (ticket.busy || this.finishing >= 2) throw new AccountError(429, "谱包正在入库，请稍后重试。");
    this.finishing++;
    ticket.busy = true;
    try {
      if (!await this.exists(ticket.key, ticket.bytes)) throw new AccountError(409, "OSS 尚未收到完整谱包。");
      ticket.result = await save(ticket, await this.getUrl(ticket.key));
      this.getClient().then(client => client.delete(ticket.key)).catch(() => {});
      return ticket.result;
    } finally {
      ticket.busy = false;
      this.finishing--;
    }
  }
}
