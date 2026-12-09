import crypto from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { tx } from '../db/connection.js';
import { badRequest, conflict, forbidden, notFound, tooManyRequests } from '../shared/errors.js';
import { groupCode, normalizeCode, randomCode, sha256 } from '../shared/codes.js';

const FINGERPRINT = /^[A-Za-z0-9:_-]{8,128}$/;
const USER_UNBINDS_PER_30_DAYS = 3;
const DAY_MS = 86400_000;

/** 读取或生成 Ed25519 签名私钥；私钥丢了已发的授权全部失效，务必随数据目录一起备份 */
export function loadSigningKey(config) {
  if (config.licenseSigningKey) return crypto.createPrivateKey(config.licenseSigningKey);
  if (existsSync(config.licenseKeyFile)) return crypto.createPrivateKey(readFileSync(config.licenseKeyFile));
  const { privateKey } = crypto.generateKeyPairSync('ed25519');
  writeFileSync(config.licenseKeyFile, privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
  return privateKey;
}

export function rawPublicKey(privateKey) {
  // SPKI DER 的最后 32 字节就是 Ed25519 原始公钥，Go 的 ed25519.PublicKey 直接能用
  const der = crypto.createPublicKey(privateKey).export({ type: 'spki', format: 'der' });
  return der.subarray(der.length - 32);
}

/** 授权凭证 = base64url(JSON) + "." + base64url(签名)；客户端用内置公钥验证 */
export function verifyToken(token, publicKeyRaw) {
  const [p, s] = String(token).split('.');
  const spki = Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), publicKeyRaw]);
  const key = crypto.createPublicKey({ key: spki, format: 'der', type: 'spki' });
  if (!crypto.verify(null, Buffer.from(p, 'utf8'), key, Buffer.from(s, 'base64url'))) return null;
  return JSON.parse(Buffer.from(p, 'base64url').toString('utf8'));
}

export function publicLicense(l, devices = []) {
  return l && {
    id: l.id,
    key: l.license_key,
    appId: l.app_id,
    appName: l.app_name,
    plan: l.plan,
    maxDevices: l.max_devices,
    expiresAt: l.expires_at,
    status: l.status,
    source: l.source,
    createdAt: l.created_at,
    devices: devices.map((d) => ({
      id: d.id, name: d.name, status: d.status, firstSeenAt: d.first_seen_at, lastSeenAt: d.last_seen_at
    }))
  };
}

export function createLicenses({ db, apps, signingKey, now }) {
  const iso = (ms = 0) => new Date(now().getTime() + ms).toISOString();
  const publicKey = rawPublicKey(signingKey);
  const kid = sha256(publicKey.toString('hex')).slice(0, 8);

  const sign = (payload) => {
    const p = Buffer.from(JSON.stringify({ v: 1, kid, ...payload }), 'utf8').toString('base64url');
    const s = crypto.sign(null, Buffer.from(p, 'utf8'), signingKey).toString('base64url');
    return `${p}.${s}`;
  };

  // 输入可以不带横线、大小写不限
  const byKey = (raw) => {
    const compact = normalizeCode(raw);
    const row = compact.length >= 18 && compact.length <= 30
      ? db.prepare("SELECT * FROM licenses WHERE REPLACE(license_key, '-', '') = ?").get(compact)
      : null;
    if (!row) throw notFound('授权码不存在，请检查有没有输错', 'LICENSE_NOT_FOUND');
    return row;
  };

  const devicesOf = (licenseId) => db.prepare('SELECT * FROM devices WHERE license_id = ? ORDER BY id').all(licenseId);

  const checkFingerprint = (fp) => {
    if (!FINGERPRINT.test(String(fp ?? ''))) throw badRequest('设备标识不对', 'FINGERPRINT_INVALID');
    return fp;
  };

  const checkUsable = (lic) => {
    if (lic.status !== 'active') throw forbidden('授权已被停用，请联系客服', 'LICENSE_REVOKED');
    if (lic.expires_at && lic.expires_at <= iso()) throw forbidden('授权已到期，续费后自动恢复', 'LICENSE_EXPIRED');
  };

  const issue = (lic, app, fp) => {
    const renewBefore = iso(app.offline_days * DAY_MS);
    return sign({
      lic: lic.license_key, app: lic.app_id, plan: lic.plan, sub: lic.user_id, fp,
      iat: iso(), exp: lic.expires_at, renewBefore: lic.expires_at && lic.expires_at < renewBefore ? lic.expires_at : renewBefore
    });
  };

  return {
    kid,
    publicKey,
    devicesOf,

    /**
     * 发放或续期：同一用户同一应用只保留一份有效授权。
     * 续期从「现在」和「原到期日」中较晚的那天起算；永久授权保持永久；设备数取较大值。
     */
    grant({ userId, appId, plan, durationDays, maxDevices, source }) {
      return tx(db, () => {
        const app = apps.get(appId);
        if (!app) throw notFound('应用不存在');
        const days = durationDays ?? null;
        const existing = db.prepare(`SELECT * FROM licenses WHERE user_id = ? AND app_id = ? AND status = 'active'
          ORDER BY id DESC LIMIT 1`).get(userId, appId);
        if (existing) {
          let expires = null;
          if (existing.expires_at && days !== null) {
            const base = Math.max(now().getTime(), new Date(existing.expires_at).getTime());
            expires = new Date(base + days * DAY_MS).toISOString();
          }
          const permanent = !existing.expires_at || days === null;
          db.prepare('UPDATE licenses SET plan = ?, max_devices = ?, expires_at = ?, source = ?, updated_at = ? WHERE id = ?')
            .run(permanent && existing.expires_at === null ? existing.plan : plan,
              Math.max(existing.max_devices, maxDevices), permanent ? null : expires, source, iso(), existing.id);
          return db.prepare('SELECT * FROM licenses WHERE id = ?').get(existing.id);
        }
        let key;
        do {
          key = `${app.license_prefix}-${groupCode(randomCode(16))}`;
        } while (db.prepare('SELECT 1 FROM licenses WHERE license_key = ?').get(key));
        const r = db.prepare(`
          INSERT INTO licenses (license_key, user_id, app_id, plan, max_devices, expires_at, source, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(key, userId, appId, plan, maxDevices, days === null ? null : iso(days * DAY_MS), source, iso(), iso());
        return db.prepare('SELECT * FROM licenses WHERE id = ?').get(r.lastInsertRowid);
      });
    },

    /** 桌面软件激活：新设备占一个名额，已绑定的设备直接续签 */
    activate({ key, fingerprint, deviceName = '', appId }) {
      const fp = checkFingerprint(fingerprint);
      return tx(db, () => {
        const lic = byKey(key);
        if (appId && lic.app_id !== appId) throw badRequest('这个授权码不是这个软件的', 'LICENSE_APP_MISMATCH');
        checkUsable(lic);
        const app = apps.get(lic.app_id);
        const device = db.prepare('SELECT * FROM devices WHERE license_id = ? AND fingerprint = ?').get(lic.id, fp);
        const name = String(deviceName).slice(0, 60);
        if (device && device.status === 'active') {
          db.prepare('UPDATE devices SET last_seen_at = ?, name = COALESCE(NULLIF(?, \'\'), name) WHERE id = ?').run(iso(), name, device.id);
        } else {
          const used = db.prepare("SELECT COUNT(*) AS n FROM devices WHERE license_id = ? AND status = 'active'").get(lic.id).n;
          if (used >= lic.max_devices) {
            throw conflict(`这个授权最多绑定 ${lic.max_devices} 台电脑，已满。请先在账号中心解绑不用的电脑`, 'DEVICE_LIMIT');
          }
          if (device) {
            db.prepare("UPDATE devices SET status = 'active', removed_by = NULL, removed_at = NULL, last_seen_at = ?, name = ? WHERE id = ?")
              .run(iso(), name || device.name, device.id);
          } else {
            db.prepare('INSERT INTO devices (license_id, fingerprint, name, first_seen_at, last_seen_at) VALUES (?, ?, ?, ?, ?)')
              .run(lic.id, fp, name, iso(), iso());
          }
        }
        return { token: issue(lic, app, fp), license: lic };
      });
    },

    /** 定期续签：只认已绑定的设备，不会占新名额 */
    refresh({ key, fingerprint }) {
      const fp = checkFingerprint(fingerprint);
      const lic = byKey(key);
      checkUsable(lic);
      const device = db.prepare('SELECT * FROM devices WHERE license_id = ? AND fingerprint = ?').get(lic.id, fp);
      if (!device || device.status !== 'active') throw forbidden('这台电脑已被解绑，请重新激活', 'DEVICE_REMOVED');
      db.prepare('UPDATE devices SET last_seen_at = ? WHERE id = ?').run(iso(), device.id);
      return { token: issue(lic, apps.get(lic.app_id), fp), license: lic };
    },

    /** 软件里点「退出授权」：释放这台电脑的名额，不计入解绑次数 */
    deactivate({ key, fingerprint }) {
      const fp = checkFingerprint(fingerprint);
      const lic = byKey(key);
      db.prepare("UPDATE devices SET status = 'removed', removed_by = 'device', removed_at = ? WHERE license_id = ? AND fingerprint = ? AND status = 'active'")
        .run(iso(), lic.id, fp);
    },

    /** 同一台电脑每个应用只能试用一次，重装软件拿到的还是原来的到期时间 */
    trial({ appId, fingerprint }) {
      const fp = checkFingerprint(fingerprint);
      const app = apps.require(appId);
      if (!app.trial_days) throw badRequest('这个软件没有试用', 'TRIAL_DISABLED');
      db.prepare('INSERT OR IGNORE INTO trials (app_id, fingerprint, started_at, expires_at) VALUES (?, ?, ?, ?)')
        .run(app.id, fp, iso(), iso(app.trial_days * DAY_MS));
      const t = db.prepare('SELECT * FROM trials WHERE app_id = ? AND fingerprint = ?').get(app.id, fp);
      const expired = t.expires_at <= iso();
      return {
        token: sign({ lic: null, app: app.id, plan: 'trial', sub: null, fp, iat: iso(), exp: t.expires_at, renewBefore: t.expires_at }),
        expiresAt: t.expires_at,
        expired
      };
    },

    /** 用户在账号中心解绑：30 天内最多 3 次，防止一个授权多人轮流用 */
    unbindByUser({ userId, licenseId, deviceId }) {
      return tx(db, () => {
        const lic = db.prepare('SELECT * FROM licenses WHERE id = ? AND user_id = ?').get(licenseId, userId);
        if (!lic) throw notFound('授权不存在');
        const recent = db.prepare(`SELECT COUNT(*) AS n FROM devices WHERE license_id = ? AND removed_by = 'user' AND removed_at > ?`)
          .get(lic.id, iso(-30 * DAY_MS)).n;
        if (recent >= USER_UNBINDS_PER_30_DAYS) {
          throw tooManyRequests(`30 天内最多解绑 ${USER_UNBINDS_PER_30_DAYS} 次，如需更换电脑请联系客服`, 'UNBIND_LIMIT');
        }
        const r = db.prepare("UPDATE devices SET status = 'removed', removed_by = 'user', removed_at = ? WHERE id = ? AND license_id = ? AND status = 'active'")
          .run(iso(), deviceId, lic.id);
        if (r.changes !== 1) throw notFound('设备不存在或已解绑');
      });
    },

    unbindByAdmin(deviceId) {
      const r = db.prepare("UPDATE devices SET status = 'removed', removed_by = 'admin', removed_at = ? WHERE id = ? AND status = 'active'")
        .run(iso(), deviceId);
      if (r.changes !== 1) throw notFound('设备不存在或已解绑');
    },

    setStatus(licenseId, status) {
      if (!['active', 'revoked'].includes(status)) throw badRequest('状态不对');
      const r = db.prepare('UPDATE licenses SET status = ?, updated_at = ? WHERE id = ?').run(status, iso(), licenseId);
      if (r.changes !== 1) throw notFound('授权不存在');
    },

    update(licenseId, { expiresAt, maxDevices, plan }) {
      const lic = db.prepare('SELECT * FROM licenses WHERE id = ?').get(licenseId);
      if (!lic) throw notFound('授权不存在');
      let exp = lic.expires_at;
      if (expiresAt !== undefined) {
        if (expiresAt === null || expiresAt === '') exp = null;
        else {
          const d = new Date(expiresAt);
          if (Number.isNaN(d.getTime())) throw badRequest('到期时间不对');
          exp = d.toISOString();
        }
      }
      const devices = maxDevices === undefined ? lic.max_devices : Number(maxDevices);
      if (!Number.isInteger(devices) || devices < 1 || devices > 20) throw badRequest('设备数应为 1-20');
      const p = plan === undefined ? lic.plan : String(plan).trim().slice(0, 30);
      if (!p) throw badRequest('请填写套餐名');
      db.prepare('UPDATE licenses SET expires_at = ?, max_devices = ?, plan = ?, updated_at = ? WHERE id = ?')
        .run(exp, devices, p, iso(), licenseId);
      return db.prepare('SELECT * FROM licenses WHERE id = ?').get(licenseId);
    },

    listForUser(userId) {
      return db.prepare(`SELECT l.*, a.name AS app_name FROM licenses l JOIN apps a ON a.id = l.app_id
        WHERE l.user_id = ? ORDER BY l.id DESC`).all(userId)
        .map((l) => publicLicense(l, devicesOf(l.id)));
    }
  };
}
