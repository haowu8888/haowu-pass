import crypto from 'node:crypto';
import { promisify } from 'node:util';
import { badRequest, conflict, forbidden, tooManyRequests, unauthorized, unavailable } from '../shared/errors.js';
import { randomToken, sha256 } from '../shared/codes.js';

const scryptAsync = promisify(crypto.scrypt);
// 与 write / tail 相同的 scrypt 参数和格式，迁移老用户时可以直接带上密码哈希
const SCRYPT = Object.freeze({ N: 16384, r: 8, p: 1 });
const SESSION_TTL_MS = 30 * 24 * 3600 * 1000;
const CODE_TTL_MS = 10 * 60 * 1000;
const CODE_RESEND_MS = 60 * 1000;
const CODES_PER_DAY = 10;
const CODE_MAX_ATTEMPTS = 5;
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export const SESSION_COOKIE = 'pass_session';
export const SESSION_MAX_AGE_SEC = SESSION_TTL_MS / 1000;

export async function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const key = await scryptAsync(password, salt, 64, SCRYPT);
  return `scrypt$${salt.toString('base64')}$${key.toString('base64')}`;
}

export async function verifyPassword(password, stored) {
  const [scheme, salt, key] = String(stored || '').split('$');
  if (scheme !== 'scrypt' || !salt || !key) return false;
  const expected = Buffer.from(key, 'base64');
  const actual = await scryptAsync(password, Buffer.from(salt, 'base64'), expected.length, SCRYPT);
  return crypto.timingSafeEqual(actual, expected);
}

export function normalizeEmail(raw) {
  const email = String(raw ?? '').trim().toLowerCase();
  if (email.length > 254 || !EMAIL_PATTERN.test(email)) throw badRequest('邮箱格式不对', 'EMAIL_INVALID');
  return email;
}

function checkPassword(raw) {
  const password = String(raw ?? '');
  if (password.length < 8 || password.length > 128) throw badRequest('密码需要 8 到 128 位', 'PASSWORD_INVALID');
  return password;
}

export function publicUser(u) {
  return u && {
    id: u.id,
    email: u.email,
    displayName: u.display_name,
    role: u.role,
    status: u.status,
    emailVerified: Boolean(u.email_verified_at),
    createdAt: u.created_at,
    lastLoginAt: u.last_login_at
  };
}

export function createAuth({ db, config, mailer, now }) {
  const iso = (ms = 0) => new Date(now().getTime() + ms).toISOString();
  const roleFor = (email) => (config.adminEmails.has(email) ? 'admin' : 'user');

  function consumeCode(email, purpose, code) {
    const row = db.prepare(`
      SELECT * FROM email_codes WHERE email = ? AND purpose = ? AND used_at IS NULL
      ORDER BY id DESC LIMIT 1
    `).get(email, purpose);
    if (!row || row.expires_at <= iso()) throw badRequest('验证码已过期，请重新获取', 'CODE_EXPIRED');
    if (row.attempts >= CODE_MAX_ATTEMPTS) throw badRequest('验证码错误次数太多，请重新获取', 'CODE_LOCKED');
    if (row.code_hash !== sha256(`${email}:${String(code ?? '').trim()}`)) {
      db.prepare('UPDATE email_codes SET attempts = attempts + 1 WHERE id = ?').run(row.id);
      throw badRequest('验证码不对', 'CODE_WRONG');
    }
    db.prepare('UPDATE email_codes SET used_at = ? WHERE id = ?').run(iso(), row.id);
  }

  function createSession(userId, { ip = '', userAgent = '' } = {}) {
    const token = randomToken();
    db.prepare('DELETE FROM sessions WHERE expires_at <= ?').run(iso());
    db.prepare('INSERT INTO sessions (token_hash, user_id, expires_at, created_at, ip, user_agent) VALUES (?, ?, ?, ?, ?, ?)')
      .run(sha256(token), userId, iso(SESSION_TTL_MS), iso(), ip, String(userAgent).slice(0, 200));
    return token;
  }

  return {
    mailEnabled: () => mailer.enabled(),

    async sendCode({ email: rawEmail, purpose }) {
      if (!['register', 'reset'].includes(purpose)) throw badRequest('用途不对');
      if (!mailer.enabled()) throw unavailable('暂未开通邮箱验证', 'MAIL_DISABLED');
      const email = normalizeEmail(rawEmail);
      const exists = db.prepare('SELECT 1 FROM users WHERE email = ?').get(email);
      if (purpose === 'register' && exists) throw conflict('这个邮箱已经注册，请直接登录', 'EMAIL_TAKEN');
      // 找回密码时邮箱不存在也返回成功，不暴露哪些邮箱注册过
      if (purpose === 'reset' && !exists) return { sent: true };
      const last = db.prepare('SELECT created_at FROM email_codes WHERE email = ? ORDER BY id DESC LIMIT 1').get(email);
      if (last && last.created_at > iso(-CODE_RESEND_MS)) throw tooManyRequests('验证码发送太频繁，请 1 分钟后再试');
      const today = db.prepare('SELECT COUNT(*) AS n FROM email_codes WHERE email = ? AND created_at > ?').get(email, iso(-86400_000));
      if (today.n >= CODES_PER_DAY) throw tooManyRequests('今天验证码发送次数已用完');
      const code = String(crypto.randomInt(0, 1_000_000)).padStart(6, '0');
      const r = db.prepare('INSERT INTO email_codes (email, purpose, code_hash, expires_at, created_at) VALUES (?, ?, ?, ?, ?)')
        .run(email, purpose, sha256(`${email}:${code}`), iso(CODE_TTL_MS), iso());
      const what = purpose === 'register' ? '注册' : '重置密码';
      try {
        await mailer.send({
          to: email,
          subject: `${config.siteName} ${what}验证码 ${code}`,
          text: `你的${what}验证码是 ${code}，10 分钟内有效。\n\n如果不是你本人操作，忽略这封邮件即可。\n\n${config.siteName}  ${config.appOrigin}`
        });
      } catch (err) {
        // 没发出去就不占用「1 分钟只能发一次」的名额
        db.prepare('DELETE FROM email_codes WHERE id = ?').run(r.lastInsertRowid);
        throw err.name === 'AppError' ? err : unavailable(`验证码邮件发送失败：${err.message}`, 'MAIL_FAILED');
      }
      return { sent: true };
    },

    async register({ email: rawEmail, password: rawPassword, code, displayName }, meta) {
      const email = normalizeEmail(rawEmail);
      const password = checkPassword(rawPassword);
      const name = String(displayName ?? '').trim().slice(0, 30);
      if (db.prepare('SELECT 1 FROM users WHERE email = ?').get(email)) throw conflict('这个邮箱已经注册，请直接登录', 'EMAIL_TAKEN');
      const verified = mailer.enabled();
      if (verified) consumeCode(email, 'register', code);
      const hash = await hashPassword(password);
      const result = db.prepare(`
        INSERT INTO users (email, password_hash, display_name, role, email_verified_at, created_at, last_login_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `).run(email, hash, name, roleFor(email), verified ? iso() : null, iso(), iso());
      const user = db.prepare('SELECT * FROM users WHERE id = ?').get(result.lastInsertRowid);
      return { user, token: createSession(user.id, meta) };
    },

    async login({ email: rawEmail, password }, meta) {
      const email = normalizeEmail(rawEmail);
      const user = db.prepare('SELECT * FROM users WHERE email = ?').get(email);
      const ok = user ? await verifyPassword(String(password ?? ''), user.password_hash) : false;
      if (!ok) throw unauthorized('邮箱或密码不对', 'LOGIN_FAILED');
      if (user.status !== 'active') throw forbidden('账号已被停用，请联系管理员', 'USER_DISABLED');
      const role = user.role === 'admin' || roleFor(email) === 'admin' ? 'admin' : 'user';
      db.prepare('UPDATE users SET last_login_at = ?, role = ? WHERE id = ?').run(iso(), role, user.id);
      return { user: { ...user, role }, token: createSession(user.id, meta) };
    },

    async resetPassword({ email: rawEmail, code, password: rawPassword }) {
      if (!mailer.enabled()) throw unavailable('暂未开通邮箱验证，请联系管理员重置密码', 'MAIL_DISABLED');
      const email = normalizeEmail(rawEmail);
      const password = checkPassword(rawPassword);
      const user = db.prepare('SELECT id FROM users WHERE email = ?').get(email);
      if (!user) throw badRequest('验证码已过期，请重新获取', 'CODE_EXPIRED');
      consumeCode(email, 'reset', code);
      db.prepare('UPDATE users SET password_hash = ?, email_verified_at = COALESCE(email_verified_at, ?) WHERE id = ?')
        .run(await hashPassword(password), iso(), user.id);
      db.prepare('DELETE FROM sessions WHERE user_id = ?').run(user.id);
    },

    async changePassword(userId, { oldPassword, newPassword }, currentToken) {
      const user = db.prepare('SELECT * FROM users WHERE id = ?').get(userId);
      if (!(await verifyPassword(String(oldPassword ?? ''), user.password_hash))) throw badRequest('原密码不对', 'PASSWORD_WRONG');
      const hash = await hashPassword(checkPassword(newPassword));
      db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(hash, userId);
      // 其他设备的登录全部退出，当前会话保留
      db.prepare('DELETE FROM sessions WHERE user_id = ? AND token_hash != ?').run(userId, sha256(currentToken));
    },

    async setPassword(userId, newPassword) {
      const hash = await hashPassword(checkPassword(newPassword));
      db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(hash, userId);
      db.prepare('DELETE FROM sessions WHERE user_id = ?').run(userId);
    },

    userFromToken(token) {
      if (!token) return null;
      const row = db.prepare(`
        SELECT u.* FROM sessions s JOIN users u ON u.id = s.user_id
        WHERE s.token_hash = ? AND s.expires_at > ?
      `).get(sha256(token), iso());
      return row && row.status === 'active' ? row : null;
    },

    logout(token) {
      if (token) db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(sha256(token));
    },

    findByEmail(email) {
      return db.prepare('SELECT * FROM users WHERE email = ?').get(normalizeEmail(email)) || null;
    }
  };
}
