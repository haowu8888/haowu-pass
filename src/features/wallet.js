import { tx } from '../db/connection.js';
import { badRequest, conflict, notFound, paymentRequired } from '../shared/errors.js';
import { appSiteUrl } from './apps.js';

const TYPES = new Set(['welcome', 'grant', 'recharge', 'redeem', 'consume', 'refund', 'adjust']);

export function createWallet({ db, now }) {
  const iso = () => now().toISOString();

  function balance(userId, appId) {
    const row = db.prepare('SELECT balance FROM wallets WHERE user_id = ? AND app_id = ?').get(userId, appId);
    return row ? row.balance : 0;
  }

  /**
   * 改余额并记流水。带 idemKey 时同一个键只生效一次，重复调用返回第一次的结果（duplicate: true）。
   */
  function change({ userId, appId, delta, type, idemKey = null, ref = '', note = '' }) {
    if (!TYPES.has(type)) throw badRequest('流水类型不对');
    if (!Number.isSafeInteger(delta) || delta === 0) throw badRequest('变动数量不对');
    if (idemKey !== null && (typeof idemKey !== 'string' || !idemKey || idemKey.length > 120)) {
      throw badRequest('idemKey 应为 1-120 个字符');
    }
    return tx(db, () => {
      if (idemKey) {
        const prev = db.prepare('SELECT * FROM ledger WHERE app_id = ? AND idem_key = ?').get(appId, idemKey);
        if (prev) {
          if (prev.user_id !== userId || prev.delta !== delta) {
            throw conflict('idemKey 已用于另一笔不同的变动', 'IDEM_KEY_REUSED');
          }
          return { balance: balance(userId, appId), ledgerId: prev.id, duplicate: true };
        }
      }
      if (!db.prepare('SELECT 1 FROM users WHERE id = ?').get(userId)) throw notFound('用户不存在', 'USER_NOT_FOUND');
      const current = balance(userId, appId);
      const next = current + delta;
      if (next < 0) {
        throw paymentRequired(`余额不足：当前 ${current}，需要 ${-delta}`, 'INSUFFICIENT_POINTS', { balance: current, need: -delta });
      }
      db.prepare(`
        INSERT INTO wallets (user_id, app_id, balance, updated_at) VALUES (?, ?, ?, ?)
        ON CONFLICT(user_id, app_id) DO UPDATE SET balance = excluded.balance, updated_at = excluded.updated_at
      `).run(userId, appId, next, iso());
      const r = db.prepare(`
        INSERT INTO ledger (user_id, app_id, type, delta, balance_after, idem_key, ref, note, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(userId, appId, type, delta, next, idemKey, String(ref).slice(0, 120), String(note).slice(0, 200), iso());
      return { balance: next, ledgerId: Number(r.lastInsertRowid), duplicate: false };
    });
  }

  return {
    balance,
    change,

    /** 用户第一次通过单点登录进入某个应用时，发一次新用户赠送；在这个应用已有流水（比如迁移过来的老用户）就不送 */
    ensureWelcome(userId, app) {
      const touched = db.prepare('SELECT 1 FROM ledger WHERE user_id = ? AND app_id = ? LIMIT 1').get(userId, app.id);
      if (app.welcome_points > 0 && !touched) {
        change({ userId, appId: app.id, delta: app.welcome_points, type: 'welcome', idemKey: `welcome:${userId}`, note: '新用户赠送' });
      }
    },

    /** 退回某笔扣费：按原 idemKey 找到扣费流水，原数退回，重复调用只退一次 */
    refund({ userId, appId, consumeIdemKey, note = '' }) {
      const row = db.prepare('SELECT * FROM ledger WHERE app_id = ? AND idem_key = ?').get(appId, consumeIdemKey);
      if (!row || row.user_id !== userId || row.type !== 'consume') throw notFound('找不到这笔扣费', 'CONSUME_NOT_FOUND');
      return change({
        userId, appId, delta: -row.delta, type: 'refund', idemKey: `refund:${consumeIdemKey}`,
        ref: String(row.id), note: note || '退回扣费'
      });
    },

    listWallets(userId) {
      return db.prepare(`
        SELECT a.id AS appId, a.name AS appName, a.points_name AS pointsName, COALESCE(w.balance, 0) AS balance,
          a.site_url, a.redirect_uris, a.intro
        FROM apps a LEFT JOIN wallets w ON w.app_id = a.id AND w.user_id = ?
        WHERE a.kind = 'web' AND a.active = 1 AND (w.user_id IS NOT NULL OR EXISTS (
          SELECT 1 FROM products p WHERE p.app_id = a.id AND p.kind = 'points' AND p.active = 1))
        ORDER BY a.created_at
      `).all(userId).map(({ site_url, redirect_uris, intro, ...w }) => ({ ...w, siteUrl: appSiteUrl({ site_url, redirect_uris }), intro }));
    },

    listLedger({ userId, appId = null, limit = 50, before = null }) {
      const where = ['l.user_id = ?'];
      const args = [userId];
      if (appId) { where.push('l.app_id = ?'); args.push(appId); }
      if (before) { where.push('l.id < ?'); args.push(before); }
      return db.prepare(`
        SELECT l.id, l.app_id AS appId, a.name AS appName, l.type, l.delta, l.balance_after AS balanceAfter,
          l.note, l.ref, l.created_at AS createdAt
        FROM ledger l JOIN apps a ON a.id = l.app_id
        WHERE ${where.join(' AND ')} ORDER BY l.id DESC LIMIT ?
      `).all(...args, Math.min(limit, 200));
    }
  };
}
