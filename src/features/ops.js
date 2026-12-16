import { unauthorized } from '../shared/errors.js';
import { randomToken, safeEqual, sha256 } from '../shared/codes.js';

const DAY_MS = 86400_000;

/**
 * 运维令牌和 /api/ops/* 用的统计。令牌给本机工具（工具箱、Publisher），明文只在生成时返回一次，库里存 SHA-256。
 * 收入口径和后台概览一致：只算在线支付到账的订单（channel != manual），「今天」按北京时间切日，7/30 天按滚动时间。
 */
export function createOps({ db, settings, growth, now }) {
  const iso = (ms = 0) => new Date(now().getTime() + ms).toISOString();

  return {
    tokenInfo() {
      const t = settings.get('opsToken', null);
      return t ? { set: true, hint: t.hint, createdAt: t.createdAt } : { set: false, hint: '', createdAt: null };
    },

    resetToken() {
      const token = `ops_${randomToken(32)}`;
      settings.set('opsToken', { hash: sha256(token), hint: `${token.slice(0, 8)}…${token.slice(-4)}`, createdAt: iso() });
      return token;
    },

    revokeToken() {
      db.prepare("DELETE FROM settings WHERE key = 'opsToken'").run();
    },

    authenticate(header) {
      const m = /^Bearer\s+(\S+)$/i.exec(String(header || ''));
      if (!m) throw unauthorized('缺少运维令牌', 'OPS_AUTH_REQUIRED');
      const t = settings.get('opsToken', null);
      if (!t || !safeEqual(t.hash, sha256(m[1]))) throw unauthorized('运维令牌不对', 'OPS_AUTH_FAILED');
    },

    summary() {
      const bj = new Date(now().getTime() + 8 * 3600_000);
      const today = new Date(Date.UTC(bj.getUTCFullYear(), bj.getUTCMonth(), bj.getUTCDate()) - 8 * 3600_000).toISOString();
      const d7 = iso(-7 * DAY_MS);
      const d30 = iso(-30 * DAY_MS);
      const paid = (since) => db.prepare(`SELECT COALESCE(SUM(amount_cents), 0) AS cents, COUNT(*) AS n FROM orders
        WHERE status = 'paid' AND channel != 'manual' AND paid_at >= ?`).get(since);
      const [rToday, r7, r30, rAll] = [paid(today), paid(d7), paid(d30), paid('0000')];
      const count = (sql, ...args) => db.prepare(sql).get(...args).n;
      // 每个用户取各套餐里最晚的到期日
      const memberEnds = db.prepare('SELECT user_id, MAX(expires_at) AS e FROM memberships WHERE expires_at > ? GROUP BY user_id').all(iso());
      const apps = db.prepare(`SELECT a.id, a.name, a.kind, COALESCE(SUM(o.amount_cents), 0) AS cents, COUNT(o.id) AS n
        FROM apps a LEFT JOIN orders o ON o.app_id = a.id AND o.status = 'paid' AND o.channel != 'manual' AND o.paid_at >= ?
        GROUP BY a.id ORDER BY a.created_at`).all(d30);
      const webUsers = db.prepare('SELECT COUNT(DISTINCT user_id) AS n FROM ledger WHERE app_id = ? AND created_at >= ?');
      const deskUsers = db.prepare(`SELECT COUNT(DISTINCT l.user_id) AS n FROM devices d JOIN licenses l ON l.id = d.license_id
        WHERE l.app_id = ? AND d.last_seen_at >= ?`);
      const buyers = db.prepare("SELECT COUNT(DISTINCT user_id) AS n FROM orders WHERE app_id = ? AND status = 'paid' AND paid_at >= ?");
      return {
        now: iso(),
        revenue: { todayCents: rToday.cents, d7Cents: r7.cents, d30Cents: r30.cents, totalCents: rAll.cents },
        orders: {
          todayPaid: rToday.n,
          d7Paid: r7.n,
          pending: count("SELECT COUNT(*) AS n FROM orders WHERE status = 'pending' AND expires_at > ?", iso())
        },
        users: {
          total: count('SELECT COUNT(*) AS n FROM users'),
          today: count('SELECT COUNT(*) AS n FROM users WHERE created_at >= ?', today),
          d7: count('SELECT COUNT(*) AS n FROM users WHERE created_at >= ?', d7)
        },
        members: { active: memberEnds.length, expiring7d: memberEnds.filter((m) => m.e <= iso(7 * DAY_MS)).length },
        licenses: {
          active: count("SELECT COUNT(*) AS n FROM licenses WHERE status = 'active' AND (expires_at IS NULL OR expires_at > ?)", iso()),
          trialsD7: count('SELECT COUNT(*) AS n FROM trials WHERE started_at >= ?', d7)
        },
        // usersD30：网站 = 近 30 天有余额流水的人；桌面软件 = 近 30 天有电脑联网的授权用户；通用会员 = 近 30 天付款的人
        apps: apps.map((a) => ({
          id: a.id,
          name: a.name,
          kind: a.id === 'member' ? 'member' : a.kind,
          revenueD30Cents: a.cents,
          paidOrdersD30: a.n,
          usersD30: (a.id === 'member' ? buyers : a.kind === 'desktop' ? deskUsers : webUsers).get(a.id, d30).n
        })),
        channels: growth.channelStats().map((c) => ({
          channel: c.channel, signupsD30: c.signups30, promoUsesD30: c.promoUses30, payersD30: c.payers30, revenueD30Cents: c.revenue30Cents
        }))
      };
    }
  };
}
