import { notFound } from '../shared/errors.js';
import { publicUser } from './auth.js';
import { publicLicense } from './licenses.js';

const DAY_MS = 86400_000;

export function createAdminQueries({ db, now, wallet, licenses }) {
  const iso = (ms = 0) => new Date(now().getTime() + ms).toISOString();

  return {
    summary() {
      // 「今天」按北京时间算
      const bj = new Date(now().getTime() + 8 * 3600_000);
      const todayStart = new Date(Date.UTC(bj.getUTCFullYear(), bj.getUTCMonth(), bj.getUTCDate()) - 8 * 3600_000).toISOString();
      const revenue = (since) => db.prepare(`SELECT COALESCE(SUM(amount_cents), 0) AS cents, COUNT(*) AS n FROM orders
        WHERE status = 'paid' AND channel != 'manual' AND paid_at >= ?`).get(since);
      return {
        users: db.prepare('SELECT COUNT(*) AS n FROM users').get().n,
        usersToday: db.prepare('SELECT COUNT(*) AS n FROM users WHERE created_at >= ?').get(todayStart).n,
        revenueToday: revenue(todayStart),
        revenue7d: revenue(iso(-7 * DAY_MS)),
        revenue30d: revenue(iso(-30 * DAY_MS)),
        revenueAll: revenue('0000'),
        byApp: db.prepare(`SELECT a.id AS appId, a.name AS appName, COALESCE(SUM(o.amount_cents), 0) AS cents, COUNT(o.id) AS n
          FROM apps a LEFT JOIN orders o ON o.app_id = a.id AND o.status = 'paid' AND o.channel != 'manual' AND o.paid_at >= ?
          GROUP BY a.id ORDER BY cents DESC`).all(iso(-30 * DAY_MS)),
        daily: db.prepare(`SELECT substr(datetime(paid_at, '+8 hours'), 1, 10) AS day, SUM(amount_cents) AS cents, COUNT(*) AS n
          FROM orders WHERE status = 'paid' AND channel != 'manual' AND paid_at >= ? GROUP BY day ORDER BY day`).all(iso(-30 * DAY_MS)),
        pendingOrders: db.prepare("SELECT COUNT(*) AS n FROM orders WHERE status = 'pending' AND expires_at > ?").get(iso()).n,
        activeLicenses: db.prepare("SELECT COUNT(*) AS n FROM licenses WHERE status = 'active' AND (expires_at IS NULL OR expires_at > ?)").get(iso()).n,
        activeDevices: db.prepare("SELECT COUNT(*) AS n FROM devices d JOIN licenses l ON l.id = d.license_id WHERE d.status = 'active' AND l.status = 'active'").get().n,
        activeTrials: db.prepare('SELECT COUNT(*) AS n FROM trials WHERE expires_at > ?').get(iso()).n
      };
    },

    listUsers({ q = '', limit = 50, before = null }) {
      const where = [];
      const args = [];
      if (q) { where.push('(email LIKE ? OR display_name LIKE ? OR signup_source = ?)'); args.push(`%${q}%`, `%${q}%`, q.toLowerCase()); }
      if (before) { where.push('id < ?'); args.push(before); }
      return db.prepare(`SELECT * FROM users ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY id DESC LIMIT ?`)
        .all(...args, Math.min(limit, 200))
        .map((u) => ({ ...publicUser(u), signupSource: u.signup_source || '', referred: Boolean(u.referred_by) }));
    },

    userDetail(userId) {
      const u = db.prepare('SELECT * FROM users WHERE id = ?').get(userId);
      if (!u) throw notFound('用户不存在');
      return {
        user: publicUser(u),
        wallets: db.prepare(`SELECT w.app_id AS appId, a.name AS appName, w.balance FROM wallets w JOIN apps a ON a.id = w.app_id WHERE w.user_id = ?`).all(userId),
        ledger: wallet.listLedger({ userId, limit: 50 }),
        licenses: licenses.listForUser(userId)
      };
    },

    setUserStatus(userId, status) {
      const r = db.prepare('UPDATE users SET status = ? WHERE id = ?').run(status === 'disabled' ? 'disabled' : 'active', userId);
      if (r.changes !== 1) throw notFound('用户不存在');
      if (status === 'disabled') db.prepare('DELETE FROM sessions WHERE user_id = ?').run(userId);
    },

    listLicenses({ q = '', appId = '', limit = 50, before = null }) {
      const where = [];
      const args = [];
      if (q) { where.push('(l.license_key LIKE ? OR u.email LIKE ?)'); args.push(`%${q.toUpperCase()}%`, `%${q}%`); }
      if (appId) { where.push('l.app_id = ?'); args.push(appId); }
      if (before) { where.push('l.id < ?'); args.push(before); }
      return db.prepare(`SELECT l.*, a.name AS app_name, u.email AS user_email FROM licenses l
        JOIN apps a ON a.id = l.app_id JOIN users u ON u.id = l.user_id
        ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY l.id DESC LIMIT ?`)
        .all(...args, Math.min(limit, 200))
        .map((l) => ({ ...publicLicense(l, licenses.devicesOf(l.id)), userEmail: l.user_email }));
    }
  };
}
