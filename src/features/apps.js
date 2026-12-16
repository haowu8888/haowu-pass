import { badRequest, conflict, notFound, unauthorized } from '../shared/errors.js';
import { randomToken, safeEqual, sha256 } from '../shared/codes.js';

const APP_ID = /^[a-z][a-z0-9-]{1,31}$/;
const OAUTH_CODE_TTL_MS = 5 * 60 * 1000;
const BUILTIN_APP = 'member';

/** 「去使用」的地址：后台填的网站地址，没填就用第一个回调地址的域名 */
export function appSiteUrl(a) {
  if (a.site_url) return a.site_url;
  try {
    return new URL(JSON.parse(a.redirect_uris || '[]')[0]).origin;
  } catch {
    return '';
  }
}

export function publicApp(a) {
  return a && {
    id: a.id,
    name: a.name,
    kind: a.kind,
    redirectUris: JSON.parse(a.redirect_uris || '[]'),
    pointsName: a.points_name,
    welcomePoints: a.welcome_points,
    licensePrefix: a.license_prefix,
    trialDays: a.trial_days,
    offlineDays: a.offline_days,
    siteUrl: a.site_url || '',
    intro: a.intro || '',
    active: Boolean(a.active),
    // 内置应用（通用会员订单挂在它下面），后台不能编辑
    builtin: a.id === BUILTIN_APP,
    createdAt: a.created_at
  };
}

function cleanInput(input, old = {}) {
  const name = String(input.name ?? old.name ?? '').trim().slice(0, 30);
  if (!name) throw badRequest('请填写应用名称');
  const kind = input.kind ?? old.kind ?? 'web';
  if (!['web', 'desktop'].includes(kind)) throw badRequest('应用类型不对');
  const redirectUris = (input.redirectUris ?? JSON.parse(old.redirect_uris || '[]'))
    .map((u) => String(u).trim()).filter(Boolean);
  for (const u of redirectUris) {
    let url;
    try {
      url = new URL(u);
    } catch {
      throw badRequest(`回调地址不对：${u}`);
    }
    if (!['http:', 'https:'].includes(url.protocol) || url.hash) throw badRequest(`回调地址不对：${u}`);
  }
  const int = (v, fallback, min, max, label) => {
    const n = Number(v ?? fallback);
    if (!Number.isInteger(n) || n < min || n > max) throw badRequest(`${label}应为 ${min}-${max} 的整数`);
    return n;
  };
  const siteUrl = String(input.siteUrl ?? old.site_url ?? '').trim();
  if (siteUrl) {
    let url;
    try {
      url = new URL(siteUrl);
    } catch {
      throw badRequest(`网站地址不对：${siteUrl}`);
    }
    if (!['http:', 'https:'].includes(url.protocol)) throw badRequest(`网站地址不对：${siteUrl}`);
  }
  const prefix = String(input.licensePrefix ?? old.license_prefix ?? '').trim().toUpperCase();
  if (prefix && !/^[A-Z0-9]{2,6}$/.test(prefix)) throw badRequest('授权码前缀应为 2-6 位大写字母或数字');
  return {
    name,
    kind,
    redirectUris: JSON.stringify(redirectUris.slice(0, 10)),
    pointsName: String(input.pointsName ?? old.points_name ?? '积分').trim().slice(0, 8) || '积分',
    welcomePoints: int(input.welcomePoints, old.welcome_points ?? 0, 0, 100000, '新用户赠送'),
    licensePrefix: prefix,
    trialDays: int(input.trialDays, old.trial_days ?? 0, 0, 90, '试用天数'),
    offlineDays: int(input.offlineDays, old.offline_days ?? 14, 1, 90, '离线可用天数'),
    siteUrl: siteUrl.slice(0, 200),
    intro: String(input.intro ?? old.intro ?? '').trim().slice(0, 120),
    active: input.active === undefined ? (old.active ?? 1) : (input.active ? 1 : 0)
  };
}

export function createApps({ db, now }) {
  const iso = (ms = 0) => new Date(now().getTime() + ms).toISOString();
  const get = (id) => db.prepare('SELECT * FROM apps WHERE id = ?').get(id) || null;

  return {
    get,
    require(id) {
      const app = get(id);
      if (!app || !app.active) throw notFound('应用不存在或已停用', 'APP_NOT_FOUND');
      return app;
    },
    list: () => db.prepare('SELECT * FROM apps ORDER BY created_at').all(),

    create(input) {
      const id = String(input.id || '').trim();
      if (!APP_ID.test(id)) throw badRequest('应用 ID 用小写字母开头，2-32 位小写字母、数字或横线');
      if (get(id)) throw conflict('应用 ID 已存在');
      const v = cleanInput(input);
      const secret = randomToken(24);
      db.prepare(`
        INSERT INTO apps (id, name, kind, secret_hash, redirect_uris, points_name, welcome_points, license_prefix,
          trial_days, offline_days, site_url, intro, active, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(id, v.name, v.kind, sha256(secret), v.redirectUris, v.pointsName, v.welcomePoints,
        v.licensePrefix || id.slice(0, 3).toUpperCase(), v.trialDays, v.offlineDays, v.siteUrl, v.intro, v.active, iso(), iso());
      return { app: get(id), secret };
    },

    update(id, input) {
      const old = get(id);
      if (!old) throw notFound('应用不存在');
      if (id === BUILTIN_APP) throw badRequest('内置应用不能修改');
      const v = cleanInput(input, old);
      db.prepare(`
        UPDATE apps SET name = ?, kind = ?, redirect_uris = ?, points_name = ?, welcome_points = ?, license_prefix = ?,
          trial_days = ?, offline_days = ?, site_url = ?, intro = ?, active = ?, updated_at = ? WHERE id = ?
      `).run(v.name, v.kind, v.redirectUris, v.pointsName, v.welcomePoints, v.licensePrefix || old.license_prefix,
        v.trialDays, v.offlineDays, v.siteUrl, v.intro, v.active, iso(), id);
      return get(id);
    },

    resetSecret(id) {
      if (!get(id)) throw notFound('应用不存在');
      if (id === BUILTIN_APP) throw badRequest('内置应用没有密钥');
      const secret = randomToken(24);
      db.prepare('UPDATE apps SET secret_hash = ?, updated_at = ? WHERE id = ?').run(sha256(secret), iso(), id);
      return secret;
    },

    /** 应用服务端调用：HTTP Basic，用户名 = 应用 ID，密码 = 密钥 */
    authenticate(header) {
      const m = /^Basic\s+(.+)$/i.exec(String(header || ''));
      if (!m) throw unauthorized('缺少应用凭据', 'APP_AUTH_REQUIRED');
      const decoded = Buffer.from(m[1], 'base64').toString('utf8');
      const i = decoded.indexOf(':');
      const app = i > 0 ? get(decoded.slice(0, i)) : null;
      if (!app || !app.active || !safeEqual(app.secret_hash, sha256(decoded.slice(i + 1)))) {
        throw unauthorized('应用凭据不对', 'APP_AUTH_FAILED');
      }
      return app;
    },

    checkRedirect(app, redirectUri) {
      const allowed = JSON.parse(app.redirect_uris || '[]');
      if (!allowed.includes(redirectUri)) throw badRequest('回调地址没有登记', 'REDIRECT_URI_INVALID');
    },

    issueCode(app, userId, redirectUri) {
      const code = randomToken();
      db.prepare('DELETE FROM oauth_codes WHERE expires_at <= ?').run(iso());
      db.prepare('INSERT INTO oauth_codes (code_hash, app_id, user_id, redirect_uri, expires_at) VALUES (?, ?, ?, ?, ?)')
        .run(sha256(code), app.id, userId, redirectUri, iso(OAUTH_CODE_TTL_MS));
      return code;
    },

    /** 授权码只能用一次，5 分钟内有效 */
    exchangeCode(app, code, redirectUri) {
      const hash = sha256(String(code || ''));
      const row = db.prepare('SELECT * FROM oauth_codes WHERE code_hash = ?').get(hash);
      if (!row || row.app_id !== app.id || row.used_at || row.expires_at <= iso() || row.redirect_uri !== redirectUri) {
        throw badRequest('登录授权码无效或已过期', 'OAUTH_CODE_INVALID');
      }
      const r = db.prepare('UPDATE oauth_codes SET used_at = ? WHERE code_hash = ? AND used_at IS NULL').run(iso(), hash);
      if (r.changes !== 1) throw badRequest('登录授权码无效或已过期', 'OAUTH_CODE_INVALID');
      return row.user_id;
    }
  };
}
