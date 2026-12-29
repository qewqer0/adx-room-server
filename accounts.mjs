import { createHash, createHmac, randomBytes, scrypt, timingSafeEqual } from "node:crypto";
import { mkdirSync, readFileSync } from "node:fs";
import { isIP, SocketAddress } from "node:net";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

const derive = promisify(scrypt);
const tokenPattern = /^[a-f0-9]{64}$/;
const statuses = new Set(["pending", "active", "disabled"]);
const sessionMs = 7 * 24 * 60 * 60 * 1000;
const registrationWindow = 24 * 60 * 60 * 1000;
const registrationLimit = 5;
const dummySalt = Buffer.alloc(16);
const dummyHash = Buffer.alloc(64);
const passwordOptions = { N: 32768, r: 8, p: 1, maxmem: 48 * 1024 * 1024 };
const hashToken = value => createHash("sha256").update(value).digest("hex");

export class AccountError extends Error {
  constructor(status, message, retryAfter) {
    super(message);
    this.status = status;
    this.retryAfter = retryAfter;
  }
}

function normalizedIP(address) {
  if (typeof address !== "string" || address.includes("%") || !isIP(address)) {
    throw new AccountError(400, "无法确认注册来源，请稍后重试。");
  }
  if (isIP(address) === 4) return address;
  const ip = new SocketAddress({ address, family: "ipv6" }).address;
  return ip.startsWith("::ffff:") && isIP(ip.slice(7)) === 4 ? ip.slice(7) : ip;
}

// Only an operator-configured edge can attest a client address. Authenticate the exact
// registration body, address and time. Public forwarding headers are never authoritative.
export function registrationAddress(peer, proof, body, key) {
  if (proof === undefined) return normalizedIP(peer);
  const match = /^v1;(\d{13});([0-9a-fA-F:.]{2,45});([a-f0-9]{64})$/.exec(proof);
  const invalid = () => new AccountError(400, "注册来源验证失败，请刷新后重试。");
  if (!match || !tokenPattern.test(key ?? "") || Math.abs(Date.now() - Number(match[1])) > 120_000) throw invalid();
  const mac = createHmac("sha256", key).update(`adx-register-v1\n${match[1]}\n${match[2]}\n`).update(body).digest();
  if (!timingSafeEqual(mac, Buffer.from(match[3], "hex"))) throw invalid();
  return normalizedIP(match[2]);
}

function username(value) {
  const name = typeof value === "string" ? value.trim().normalize("NFKC") : "";
  if (!/^[\p{L}\p{N}][\p{L}\p{N}_.-]{1,31}$/u.test(name)) {
    throw new AccountError(400, "账号须为 2 到 32 个字，可用汉字、字母、数字、点、下划线和连字符。");
  }
  return { name, key: name.toLowerCase() };
}

function profile(row) {
  return { username: row.name, displayName: row.display_name || row.name, status: row.status, download: Boolean(row.download),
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
    // Older databases have no registration addresses. Do not infer them from login activity.
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const columns = new Set(this.db.prepare("PRAGMA table_info(accounts)").all().map(row => row.name));
      if (!columns.has("display_name")) this.db.exec("ALTER TABLE accounts ADD COLUMN display_name TEXT");
      if (!columns.has("registration_ip")) this.db.exec("ALTER TABLE accounts ADD COLUMN registration_ip TEXT");
      if (!columns.has("review_hidden")) {
        this.db.exec("ALTER TABLE accounts ADD COLUMN review_hidden INTEGER NOT NULL DEFAULT 0 CHECK(review_hidden IN (0,1))");
      }
      this.db.exec("CREATE INDEX IF NOT EXISTS account_registrations ON accounts(registration_ip, registered_at)");
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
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

  checkRegistration(ip, now = Date.now()) {
    if (!this.registrationOpen()) throw new AccountError(403, "当前已关闭自行注册。");
    const row = this.db.prepare(`SELECT registered_at FROM accounts WHERE registration_ip=? AND registered_at>?
      ORDER BY registered_at DESC LIMIT 1 OFFSET ?`).get(ip, now - registrationWindow, registrationLimit - 1);
    if (row) {
      const wait = Math.max(1, Math.ceil((row.registered_at + registrationWindow - now) / 1000));
      throw new AccountError(429, "同一 IP 在最近 24 小时内最多注册 5 个账号，请稍后再试。", wait);
    }
  }

  async create(input, administrator = false, address) {
    const ip = administrator ? null : normalizedIP(address);
    if (!administrator) this.checkRegistration(ip);
    const { name, key } = username(input.username);
    const status = administrator ? input.status ?? "active" : "pending";
    const download = administrator ? input.download ?? false : false;
    const upload = administrator ? input.upload ?? false : false;
    if (!statuses.has(status) || typeof download !== "boolean" || typeof upload !== "boolean") {
      throw new AccountError(400, "账号状态或权限无效。");
    }
    const [salt, hash] = await this.passwordRecord(input.password);
    // Password hashing yields. Recheck the rolling window and insert under the same lock.
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const date = Date.now();
      if (!administrator) this.checkRegistration(ip, date);
      if (this.db.prepare("SELECT id FROM accounts WHERE lookup_key=?").get(key)) {
        throw new AccountError(409, "该账号已存在。");
      }
      const row = this.db.prepare(`INSERT INTO accounts
        (name,lookup_key,password_salt,password_hash,registered_at,status,download,upload,registration_ip)
        VALUES (?,?,?,?,?,?,?,?,?) RETURNING *`).get(name, key, salt, hash, date, status, Number(download), Number(upload), ip);
      this.db.exec("COMMIT");
      return profile(row);
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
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

  changeDisplayName(token, input) {
    const unauthorized = () => new AccountError(401, "请先登录谱库账号。");
    if (!token || !tokenPattern.test(token)) throw unauthorized();
    const raw = input?.displayName;
    const name = typeof raw === "string" ? raw.trim().normalize("NFC") : "";
    // Same UTF-16 budget as the room protocol. Names are labels, never account identifiers.
    if (!name || name.length > 18 || /[<>\p{Cc}\p{Cs}\p{Zl}\p{Zp}\p{Bidi_Control}]/u.test(name) ||
        !/[^\p{Z}\p{C}\p{M}]/u.test(name)) throw new AccountError(400, "名称请填 1 到 18 个可见字符，不支持尖括号或控制符。");
    const row = this.db.prepare(`UPDATE accounts SET display_name=?
      WHERE id=(SELECT account_id FROM account_sessions WHERE digest=? AND expires_at>?)
      AND status<>'disabled' RETURNING *`).get(name, hashToken(token), Date.now());
    if (!row) throw unauthorized();
    return profile(row);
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
    return this.db.prepare(`SELECT id,name,display_name,status,download,upload,registered_at,registration_ip,review_hidden FROM accounts
      ORDER BY registered_at DESC, id DESC`).all().map(row => ({ ...profile(row), id: row.id,
        registrationIp: row.registration_ip, hidden: Boolean(row.review_hidden) }));
  }

  batch({ action, targets, download, upload }) {
    const authorize = action === "authorize";
    if (!["authorize", "hide", "restore"].includes(action) || !Array.isArray(targets) ||
        !targets.length || targets.length > 100 || new Set(targets.map(item => item?.id)).size !== targets.length ||
        targets.some(item => !Number.isSafeInteger(item?.id) || item.id < 1 ||
          !(authorize ? ["pending", "active"].includes(item.status) : item.status === "pending"))) {
      throw new AccountError(400, "请选择 1 到 100 个符合条件的账号。");
    }
    if (authorize && (typeof download !== "boolean" || typeof upload !== "boolean" || (!download && !upload))) {
      throw new AccountError(400, "请至少选择一项要授予的权限。");
    }
    // Bulk changes cannot clear an existing grant, reopen a disabled account, or act on
    // a stale selection. A conflict rolls back the entire selection.
    const statement = authorize
      ? this.db.prepare(`UPDATE accounts SET status='active', download=max(download,?), upload=max(upload,?)
          WHERE id=? AND status=? AND review_hidden=0`)
      : this.db.prepare("UPDATE accounts SET review_hidden=? WHERE id=? AND status='pending' AND review_hidden=?");
    this.db.exec("BEGIN IMMEDIATE");
    try {
      for (const { id, status } of targets) {
        const result = authorize ? statement.run(Number(download), Number(upload), id, status)
          : statement.run(Number(action === "hide"), id, Number(action === "restore"));
        if (result.changes !== 1) throw new AccountError(409, "账号状态已变更，本次操作未生效。请刷新后重新选择。");
      }
      this.db.exec("COMMIT");
      return { updated: targets.length };
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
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
      const result = this.db.prepare(`UPDATE accounts SET status=?,download=?,upload=?,password_salt=?,password_hash=?,
        review_hidden=CASE WHEN ?='pending' THEN review_hidden ELSE 0 END
        WHERE id=? RETURNING *`).get(status, Number(download), Number(upload), salt, hash, status, row.id);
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
