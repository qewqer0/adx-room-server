import { randomBytes } from "node:crypto";
import { AccountError } from "./accounts.mjs";

const requestId = /^[a-f0-9]{48}$/;
const sha256 = /^[a-f0-9]{64}$/;
const chartLimit = 24 * 1024 * 1024;
const pendingLimit = 10;

function label(value, limit) {
  if (typeof value !== "string" || Array.from(value).length > limit) {
    throw new AccountError(400, "谱面信息长度或格式无效。");
  }
  return value.trim();
}

function describe(row) {
  const metadata = JSON.parse(row.metadata);
  return { id: row.id, status: row.status, title: metadata.title || "未命名谱面", artist: metadata.artist,
    levels: metadata.levels, bytes: row.bytes, filename: row.filename, createdAt: row.created_at,
    account: row.account, note: row.note, archiveSha256: row.archive_sha, source: row.source, chartId: row.chart_id };
}

export class UploadRequests {
  constructor(db) {
    this.db = db;
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS upload_requests (
        id TEXT PRIMARY KEY, status TEXT NOT NULL CHECK(status IN ('pending','approved','publishing','published','rejected')),
        account TEXT NOT NULL, metadata TEXT NOT NULL, bytes INTEGER NOT NULL, filename TEXT NOT NULL,
        archive_sha TEXT NOT NULL, chart_sha TEXT NOT NULL, music_sha TEXT NOT NULL,
        created_at INTEGER NOT NULL, note TEXT NOT NULL, source TEXT, chart_id TEXT
      );
      CREATE INDEX IF NOT EXISTS upload_request_account ON upload_requests(account,status);
      CREATE INDEX IF NOT EXISTS upload_request_status ON upload_requests(status,created_at);
      UPDATE upload_requests SET status='approved' WHERE status='publishing';
    `);
  }

  add(account, input) {
    const { bytes, archiveSha256, chartSha256, musicSha256 } = input;
    if (!Number.isSafeInteger(bytes) || bytes < 1 || bytes > chartLimit ||
        ![archiveSha256, chartSha256, musicSha256].every(value => typeof value === "string" && sha256.test(value))) {
      throw new AccountError(400, "需要 24 MiB 以内的单曲 ZIP 信息和三个 SHA-256 指纹。");
    }
    const levels = input.levels;
    if (!levels || typeof levels !== "object" || Array.isArray(levels) || !Object.keys(levels).length ||
        Object.entries(levels).some(([slot, name]) => !/^[1-7]$/.test(slot) || !label(name, 24))) {
      throw new AccountError(400, "谱面等级信息无效。");
    }
    const metadata = { title: label(input.title, 200), artist: label(input.artist, 180),
      levels: Object.fromEntries(Object.entries(levels).map(([slot, name]) => [slot, name.trim()])) };
    const row = this.db.prepare(`INSERT INTO upload_requests
        (id,status,account,metadata,bytes,filename,archive_sha,chart_sha,music_sha,created_at,note)
      SELECT ?,'pending',?,?,?,?,?,?,?,?,? WHERE (
        SELECT COUNT(*) FROM upload_requests WHERE account=? AND status='pending'
      ) < ? RETURNING *`).get(randomBytes(24).toString("hex"), account, JSON.stringify(metadata), bytes,
      label(input.filename, 240), archiveSha256, chartSha256, musicSha256, Date.now(), label(input.note ?? "", 180), account, pendingLimit);
    if (!row) throw new AccountError(429, "每个账号最多同时有 10 条待审核申请。");
    return describe(row);
  }

  list(account) {
    if (account) {
      return this.db.prepare(`SELECT * FROM upload_requests WHERE account=? ORDER BY created_at DESC LIMIT 200`)
        .all(account).map(describe);
    }
    return this.db.prepare(`SELECT * FROM upload_requests ORDER BY CASE status WHEN 'pending' THEN 0 ELSE 1 END,
      created_at DESC LIMIT 200`).all().map(describe);
  }

  review(id, status) {
    if (!requestId.test(id) || !["approved", "rejected"].includes(status)) throw new AccountError(400, "审核请求无效。");
    const row = this.db.prepare("UPDATE upload_requests SET status=? WHERE id=? AND status='pending' RETURNING *").get(status, id);
    if (!row) throw new AccountError(409, "这条申请已审核或不存在。");
    return describe(row);
  }

  beginPublish(account, id, bytes) {
    if (!requestId.test(id)) throw new AccountError(404, "找不到上传申请。");
    const row = this.db.prepare("SELECT * FROM upload_requests WHERE id=? AND account=?").get(id, account);
    if (!row) throw new AccountError(404, "找不到上传申请。");
    if (row.status !== "approved") throw new AccountError(409, "这条申请尚未获准上传或已经发布。");
    if (row.bytes !== bytes) throw new AccountError(400, "请上传提交申请时选择的同一个 ZIP。");
    this.db.prepare("UPDATE upload_requests SET status='publishing' WHERE id=?").run(id);
    return row;
  }

  reopen(id) {
    this.db.prepare("UPDATE upload_requests SET status='approved' WHERE id=? AND status='publishing'").run(id);
  }

  published(id, source, chartId) {
    const row = this.db.prepare("UPDATE upload_requests SET status='published',source=?,chart_id=? WHERE id=? RETURNING *")
      .get(source, chartId, id);
    return describe(row);
  }
}
