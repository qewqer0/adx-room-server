import { createHash, randomBytes, scrypt, timingSafeEqual } from "node:crypto";
import { mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

const derive = promisify(scrypt);
const tokenPattern = /^[a-f0-9]{64}$/;
const statuses = new Set(["pending", "active", "disabled"]);
const sessionMs = 7 * 24 * 60 * 60 * 1000;
const dummySalt = Buffer.alloc(16);
const dummyHash = Buffer.alloc(64);
const passwordOptions = { N: 32768, r: 8, p: 1, maxmem: 48 * 1024 * 1024 };
const hashToken = value => createHash("sha256").update(value).digest("hex");

export class AccountError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function username(value) {
  const name = typeof value === "string" ? value.trim().normalize("NFKC") : "";
  if (!/^[\p{L}\p{N}][\p{L}\p{N}_.-]{1,31}$/u.test(name)) {
    throw new AccountError(400, "账号须为 2 到 32 个字，可用汉字、字母、数字、点、下划线和连字符。");
  }
  return { name, key: name.toLowerCase() };
}

function profile(row) {
  return { username: row.name, status: row.status, download: Boolean(row.download),
    upload: Boolean(row.upload), registeredAt: row.registered_at };
}

export function bearer(headers) {
  const match = /^Bearer ([a-f0-9]{64})$/.exec(headers.authorization ?? "");
  return match?.[1] ?? null;
}

export function sessionToken(headers) {
  if (headers.authorization !== undefined) return bearer(headers);
  for (const value of (headers.cookie ?? "").split(";")) {
    const token = /^adx_session=([a-f0-9]{64})$/.exec(value.trim());
    if (token) return token[1];
  }
  return null;
}

export function sessionCookie(token, secure) {
  return `adx_session=${token ?? ""}; Path=/api/; HttpOnly; SameSite=Strict; Max-Age=${token ? sessionMs / 1000 : 0}${secure ? "; Secure" : ""}`;
}

export class Accounts {
  constructor(path) {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true, mode: 0o750 });
    this.db = new DatabaseSync(path);
    this.hashJobs = 0;
    this.db.exec(`
      PRAGMA journal_mode=WAL;
      PRAGMA foreign_keys=ON;
      PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS accounts (
        id INTEGER PRIMARY KEY, name TEXT NOT NULL, lookup_key TEXT NOT NULL UNIQUE,
        password_salt TEXT NOT NULL, password_hash TEXT NOT NULL, registered_at INTEGER NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('pending', 'active', 'disabled')),
        download INTEGER NOT NULL CHECK(download IN (0, 1)), upload INTEGER NOT NULL CHECK(upload IN (0, 1))
      );
      CREATE TABLE IF NOT EXISTS account_sessions (
        digest TEXT PRIMARY KEY, account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
        expires_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS account_session_user ON account_sessions(account_id);
      CREATE INDEX IF NOT EXISTS account_session_expiry ON account_sessions(expires_at);
      CREATE TABLE IF NOT EXISTS account_settings (key TEXT PRIMARY KEY, value INTEGER NOT NULL);
      INSERT OR IGNORE INTO account_settings VALUES ('registration_open', 1);
    `);
  }

  registrationOpen() {
    return Boolean(this.db.prepare("SELECT value FROM account_settings WHERE key='registration_open'").get().value);
  }

  setRegistration(value) {
    if (typeof value !== "boolean") throw new AccountError(400, "请选择开放或关闭注册。");
    this.db.prepare("UPDATE account_settings SET value=? WHERE key='registration_open'").run(Number(value));
    return { registrationOpen: value };
  }

  async hash(password, salt) {
    if (this.hashJobs >= 4) throw new AccountError(429, "账号服务繁忙，请稍后再试。");
    this.hashJobs++;
    try {
      return await derive(password, salt, 64, passwordOptions);
    } finally {
      this.hashJobs--;
    }
  }

  async passwordRecord(password) {
    if (typeof password !== "string" || password.length < 10 || Buffer.byteLength(password) > 256) {
      throw new AccountError(400, "密码至少 10 个字符，最长 256 字节。");
    }
    const salt = randomBytes(16);
    return [salt.toString("hex"), (await this.hash(password, salt)).toString("hex")];
  }

  async create(input, administrator = false) {
    if (!administrator && !this.registrationOpen()) throw new AccountError(403, "当前已关闭自行注册。");
    const { name, key } = username(input.username);
    const status = administrator ? input.status ?? "active" : "pending";
    const download = administrator ? input.download ?? false : false;
    const upload = administrator ? input.upload ?? false : false;
    if (!statuses.has(status) || typeof download !== "boolean" || typeof upload !== "boolean") {
      throw new AccountError(400, "账号状态或权限无效。");
    }
    const [salt, hash] = await this.passwordRecord(input.password);
    if (!administrator && !this.registrationOpen()) throw new AccountError(403, "当前已关闭自行注册。");
    if (this.db.prepare("SELECT id FROM accounts WHERE lookup_key=?").get(key)) {
      throw new AccountError(409, "该账号已存在。");
    }
    const date = Date.now();
    const row = this.db.prepare(`INSERT INTO accounts
      (name,lookup_key,password_salt,password_hash,registered_at,status,download,upload)
      VALUES (?,?,?,?,?,?,?,?) RETURNING *`).get(name, key, salt, hash, date, status, Number(download), Number(upload));
    return profile(row);
  }

  async login(input) {
    const invalid = () => new AccountError(401, "账号或密码不正确，或账号已停用。");
    if (typeof input.password !== "string" || Buffer.byteLength(input.password) > 256) throw invalid();
    let key;
    try { key = username(input.username).key; } catch { throw invalid(); }
    const row = this.db.prepare("SELECT * FROM accounts WHERE lookup_key=?").get(key);
    const digest = await this.hash(input.password, row ? Buffer.from(row.password_salt, "hex") : dummySalt);
    const expected = row ? Buffer.from(row.password_hash, "hex") : dummyHash;
    if (!timingSafeEqual(digest, expected) || !row) throw invalid();
    const current = this.db.prepare("SELECT * FROM accounts WHERE id=?").get(row.id);
    if (!current || current.status === "disabled" || current.password_hash !== row.password_hash) throw invalid();
    const token = randomBytes(32).toString("hex");
    const now = Date.now();
    const expiresAt = now + sessionMs;
    this.db.prepare("DELETE FROM account_sessions WHERE expires_at<=?").run(now);
    this.db.prepare("INSERT INTO account_sessions VALUES (?,?,?)").run(hashToken(token), row.id, expiresAt);
    return { account: profile(current), token, expiresAt };
  }

  session(token) {
    if (!token || !tokenPattern.test(token)) return null;
    const row = this.db.prepare(`SELECT a.* FROM account_sessions s JOIN accounts a ON a.id=s.account_id
      WHERE s.digest=? AND s.expires_at>? AND a.status<>'disabled'`).get(hashToken(token), Date.now());
    return row ? profile(row) : null;
  }

  async changePassword(token, input) {
    const expired = () => new AccountError(401, "请先登录谱库账号。");
    if (!token || !tokenPattern.test(token)) throw expired();
    const sessionDigest = hashToken(token);
    const current = this.db.prepare(`SELECT a.* FROM account_sessions s JOIN accounts a ON a.id=s.account_id
      WHERE s.digest=? AND s.expires_at>? AND a.status<>'disabled'`);
    const row = current.get(sessionDigest, Date.now());
    if (!row) throw expired();
    const { currentPassword, newPassword } = input;
    const incorrect = () => new AccountError(403, "当前密码不正确。");
    if (typeof currentPassword !== "string" || Buffer.byteLength(currentPassword) > 256) throw incorrect();
    const proof = await this.hash(currentPassword, Buffer.from(row.password_salt, "hex"));
    if (!timingSafeEqual(proof, Buffer.from(row.password_hash, "hex"))) throw incorrect();
    if (currentPassword === newPassword) throw new AccountError(400, "新密码不能与当前密码相同。");
    const [salt, hash] = await this.passwordRecord(newPassword);
    // Password hashing yields. Recheck the exact session and password version under the write lock.
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const live = current.get(sessionDigest, Date.now());
      if (!live || live.id !== row.id || live.password_hash !== row.password_hash) throw expired();
      this.db.prepare("UPDATE accounts SET password_salt=?,password_hash=? WHERE id=?").run(salt, hash, row.id);
      this.db.prepare("DELETE FROM account_sessions WHERE account_id=?").run(row.id);
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  logout(token) {
    if (token && tokenPattern.test(token)) this.db.prepare("DELETE FROM account_sessions WHERE digest=?").run(hashToken(token));
  }

  list() {
    return this.db.prepare(`SELECT name,status,download,upload,registered_at FROM accounts
      ORDER BY CASE status WHEN 'pending' THEN 0 WHEN 'active' THEN 1 ELSE 2 END, lookup_key`).all().map(profile);
  }

  async update(name, input) {
    const key = username(name).key;
    const changedPassword = input.password !== undefined ? await this.passwordRecord(input.password) : null;
    const row = this.db.prepare("SELECT * FROM accounts WHERE lookup_key=?").get(key);
    if (!row) throw new AccountError(404, "找不到该账号。");
    const status = Object.hasOwn(input, "status") ? input.status : row.status;
    const download = Object.hasOwn(input, "download") ? input.download : Boolean(row.download);
    const upload = Object.hasOwn(input, "upload") ? input.upload : Boolean(row.upload);
    if (!statuses.has(status) || typeof download !== "boolean" || typeof upload !== "boolean") {
      throw new AccountError(400, "账号状态或权限无效。");
    }
    const [salt, hash] = changedPassword ?? [row.password_salt, row.password_hash];
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = this.db.prepare(`UPDATE accounts SET status=?,download=?,upload=?,password_salt=?,password_hash=?
        WHERE id=? RETURNING *`).get(status, Number(download), Number(upload), salt, hash, row.id);
      if (status === "disabled" || changedPassword) this.db.prepare("DELETE FROM account_sessions WHERE account_id=?").run(row.id);
      this.db.exec("COMMIT");
      return profile(result);
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  async bootstrap(name, password) {
    if (this.db.prepare("SELECT id FROM accounts LIMIT 1").get()) return;
    await this.create({ username: name, password, download: true, upload: true }, true);
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const config = new Map(readFileSync(0, "utf8").split(/\r?\n/).filter(Boolean).map(line => {
    const separator = line.indexOf("=");
    return [line.slice(0, separator), line.slice(separator + 1)];
  }));
  const accounts = new Accounts(process.argv[2]);
  try {
    await accounts.bootstrap(config.get("ADX_OWNER_USERNAME"), config.get("ADX_OWNER_PASSWORD"));
  } finally {
    accounts.db.close();
  }
}
