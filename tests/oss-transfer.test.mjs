import assert from "node:assert/strict";
import { test } from "node:test";
import { OssTransfer } from "../oss-transfer.mjs";

function roleMetadata() {
  return async (url, options) => {
    assert.equal(options.redirect, "error");
    if (url.endsWith("/api/token")) {
      assert.equal(options.method, "PUT");
      return new Response("example-metadata-token");
    }
    assert.match(url, /\/security-credentials\/adx-oss$/);
    assert.equal(options.headers["X-aliyun-ecs-metadata-token"], "example-metadata-token");
    return Response.json({ Code: "Success", Expiration: new Date(Date.now() + 3600000).toISOString(),
      AccessKeyId: "example-id", AccessKeySecret: "example-secret", SecurityToken: "example-session" });
  };
}

test("OSS SDK signs Shanghai upload lengths and private temporary URLs", async () => {
  const adapter = new OssTransfer("adx-test-bucket", "adx-oss", { request: roleMetadata() });
  const digest = "a".repeat(64);
  const ticket = await adapter.createUpload("owner", "all", 300, digest);
  assert.equal(ticket.mode, "oss");
  const url = new URL(ticket.url);
  assert.equal(url.origin, "https://adx-test-bucket.oss-cn-shanghai.aliyuncs.com");
  assert.equal(url.pathname, `/adx-selfhost/incoming/${ticket.id}.zip`);
  assert.equal(url.searchParams.get("x-oss-signature-version"), "OSS4-HMAC-SHA256");
  assert.equal(url.searchParams.get("x-oss-additional-headers"), "content-length");
  assert.equal(url.searchParams.get("x-oss-security-token"), "example-session");
  assert.match(url.searchParams.get("x-oss-credential"), /\/cn-shanghai\/oss\//);
  assert.equal(ticket.headers["x-oss-forbid-overwrite"], "true");
  assert.notEqual((new URL(await adapter.putUrl(url.pathname.slice(1), 301))).searchParams.get("x-oss-signature"),
    url.searchParams.get("x-oss-signature"));
  const download = new URL(await adapter.getUrl(adapter.cacheKey("pc", digest, digest)));
  assert.equal(download.searchParams.get("response-cache-control"), "private, no-store");
  assert.equal(download.searchParams.get("x-oss-expires"), "300");
});

test("upload completion checks ownership, size, and reuses the published result", async () => {
  let objectSize = 40;
  let deleted;
  class Client {
    signatureUrlV4(method, seconds, request, key) { return `https://example.test/${key}`; }
    async getObjectMeta() { return { res: { headers: { "content-length": String(objectSize) } } }; }
    async delete(key) { deleted = key; }
  }
  const adapter = new OssTransfer("adx-test-bucket", "adx-oss", { request: roleMetadata(), Client });
  const { id } = await adapter.createUpload("owner", "all", 42, "b".repeat(64));
  let writes = 0;
  const save = async (ticket, url) => {
    assert.ok(url.endsWith(`/${id}.zip`));
    assert.equal(ticket.bytes, 42);
    writes++;
    return { source: "pc", chart: { id: ticket.sha256 } };
  };
  await assert.rejects(adapter.finishUpload("other", id, save), { status: 404 });
  await assert.rejects(adapter.finishUpload("owner", id, save), { status: 409 });
  objectSize = 42;
  const result = await adapter.finishUpload("owner", id, save);
  assert.equal(await adapter.finishUpload("owner", id, save), result);
  assert.equal(writes, 1);
  assert.equal(deleted, `adx-selfhost/incoming/${id}.zip`);
});
