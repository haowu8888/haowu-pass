import { tx } from '../db/connection.js';
import { badRequest, conflict, notFound } from '../shared/errors.js';
import { CODE_ALPHABET, randomCode } from '../shared/codes.js';
import { MEMBER_APP_ID } from './memberships.js';

const DAY_MS = 86400_000;
export const REF_COOKIE = 'pass_ref';
export const SOURCE_COOKIE = 'pass_src';
export const ATTRIBUTION_MAX_AGE_SEC = 30 * 86400;
const INVITE_CODE = new RegExp(`^[${CODE_ALPHABET}]{8}$`);
const CHANNEL = /^[a-z0-9_-]{1,32}$/;
// 口令：2-24 位字母、数字、汉字，不含空格
const PROMO_CODE = /^[A-Za-z0-9\p{Script=Han}]{2,24}$/u;

export const normalizeInviteCode = (raw) => {
  const code = String(raw ?? '').trim().toUpperCase();
  return INVITE_CODE.test(code) ? code : '';
};

export const normalizeChannel = (raw) => {
  const ch = String(raw ?? '').trim().toLowerCase();
  return CHANNEL.test(ch) ? ch : '';
};

/** 只放行站内相对路径，防开放重定向（//evil.com、/\evil.com、带控制字符的都不行） */
export function safeLocalPath(raw, fallback = '/') {
  const s = String(raw ?? '');
  if (!s.startsWith('/') || s.startsWith('//') || /[\\\u0000-\u001f\u007f]/.test(s)) return fallback;
  try {
    const u = new URL(s, 'http://pass.invalid');
    if (u.origin !== 'http://pass.invalid') return fallback;
    return u.pathname + u.search + u.hash;
  } catch {
    return fallback;
  }
}

export function publicPromo(p) {
  return p && {
    id: p.id,
    code: p.code,
    channel: p.channel,
    rewardKind: p.reward_kind,
    appId: p.app_id,
    appName: p.app_name || null,
    points: p.points,
    planId: p.plan_id,
    planName: p.plan_name || null,
    days: p.days,
    maxUses: p.max_uses,
    uses: p.uses,
    expiresAt: p.expires_at,
    active: Boolean(p.active),
    note: p.note,
    createdAt: p.created_at
  };
}

/** 邀请返利、渠道来源、引流口令、渠道统计 */
export function createGrowth({ db, apps, wallet, memberships, settings, now }) {
  const iso = (ms = 0) => new Date(now().getTime() + ms).toISOString();
  const promoSelect = `SELECT p.*, a.name AS app_name, a.points_name, mp.name AS plan_name FROM promos p
    LEFT JOIN apps a ON a.id = p.app_id LEFT JOIN member_plans mp ON mp.id = p.plan_id`;
  const getPromo = (id) => db.prepare(`${promoSelect} WHERE p.id = ?`).get(id) || null;
  // 邀请奖励发某个网站应用的点数；旧的会员天数设置（planId/rewardDays/inviteeDays）不再用
  const referralSettings = () => {
    const v = settings.get('referral', {});
    const app = v.appId ? apps.get(v.appId) : null;
    const ok = app && app.kind === 'web' && app.active;
    return {
      appId: ok ? app.id : null,
      appName: ok ? app.name : null,
      pointsName: ok ? app.points_name : null,
      rewardPoints: ok ? (v.rewardPoints ?? 0) : 0,
      inviteePoints: ok ? (v.inviteePoints ?? 0) : 0
    };
  };
  const promoDefaults = () => settings.get('promoDefaults', null);

  /** 奖励内容校验：某应用点数 或 某会员套餐天数。口令和「默认奖励」共用 */
  function cleanReward(input) {
    const kind = input.rewardKind;
    if (kind === 'points') {
      const app = apps.get(String(input.appId || ''));
      if (!app || app.kind !== 'web' || app.id === MEMBER_APP_ID) throw badRequest('请选择网站类应用');
      const points = Number(input.points);
      if (!Number.isInteger(points) || points < 1 || points > 1_000_000) throw badRequest('点数应为正整数');
      return { rewardKind: kind, appId: app.id, points, planId: null, days: 0 };
    }
    if (kind === 'member') {
      const planId = Number(input.planId);
      if (!memberships.getPlan(planId)) throw badRequest('请选择会员套餐');
      const days = Number(input.days);
      if (!Number.isInteger(days) || days < 1 || days > 3650) throw badRequest('会员天数应为 1-3650');
      return { rewardKind: kind, appId: null, points: 0, planId, days };
    }
    throw badRequest('奖励类型应为点数或会员天数');
  }

  function cleanPromo(input, old) {
    const code = String(input.code ?? old?.code ?? '').trim();
    if (!PROMO_CODE.test(code)) throw badRequest('口令应为 2-24 位字母、数字或汉字，不含空格', 'PROMO_CODE_INVALID');
    const rawChannel = input.channel ?? old?.channel ?? '';
    const channel = normalizeChannel(rawChannel);
    if (String(rawChannel).trim() && !channel) throw badRequest('渠道只能用小写字母、数字、横线、下划线，最多 32 位');
    const reward = cleanReward({
      rewardKind: input.rewardKind ?? old?.reward_kind,
      appId: input.appId ?? old?.app_id,
      points: input.points ?? old?.points,
      planId: input.planId ?? old?.plan_id,
      days: input.days ?? old?.days
    });
    const rawMax = input.maxUses === undefined ? old?.max_uses ?? null : input.maxUses;
    const maxUses = rawMax === null || rawMax === '' ? null : Number(rawMax);
    if (maxUses !== null && (!Number.isInteger(maxUses) || maxUses < 1)) throw badRequest('总次数上限应为正整数，留空不限');
    const rawExp = input.expiresAt === undefined ? old?.expires_at ?? null : input.expiresAt;
    let expiresAt = null;
    if (rawExp !== null && rawExp !== '') {
      const d = new Date(rawExp);
      if (Number.isNaN(d.getTime())) throw badRequest('到期时间不对');
      expiresAt = d.toISOString();
    }
    return {
      code, codeKey: code.toLowerCase(), channel, ...reward, maxUses, expiresAt,
      active: input.active === undefined ? (old?.active ?? 1) : (input.active ? 1 : 0),
      note: String(input.note ?? old?.note ?? '').trim().slice(0, 100)
    };
  }

  function insertPromo(v) {
    if (db.prepare('SELECT 1 FROM promos WHERE code_key = ?').get(v.codeKey)) throw conflict('这个口令已经有了', 'PROMO_EXISTS');
    const r = db.prepare(`INSERT INTO promos (code, code_key, channel, reward_kind, app_id, points, plan_id, days, max_uses, expires_at, active, note, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(v.code, v.codeKey, v.channel, v.rewardKind, v.appId, v.points, v.planId, v.days,
      v.maxUses, v.expiresAt, v.active, v.note, iso(), iso());
    return getPromo(r.lastInsertRowid);
  }

  return {
    referralSettings,
    promoDefaults,

    saveReferralSettings(input) {
      const appId = input.appId ? String(input.appId) : null;
      const app = appId ? apps.get(appId) : null;
      if (appId && (!app || app.kind !== 'web' || appId === MEMBER_APP_ID)) throw badRequest('请选择网站类应用');
      const int = (v, label) => {
        const n = Number(v ?? 0);
        if (!Number.isInteger(n) || n < 0 || n > 1_000_000) throw badRequest(`${label}应为非负整数`);
        return n;
      };
      const v = { appId, rewardPoints: int(input.rewardPoints, '邀请人奖励点数'), inviteePoints: int(input.inviteePoints, '被邀请人奖励点数') };
      if ((v.rewardPoints || v.inviteePoints) && !appId) throw badRequest('设置了奖励点数，请选择发到哪个应用');
      settings.set('referral', v);
      return referralSettings();
    },

    savePromoDefaults(input) {
      const reward = cleanReward(input);
      const maxUses = input.maxUses === '' || input.maxUses == null ? null : Number(input.maxUses);
      if (maxUses !== null && (!Number.isInteger(maxUses) || maxUses < 1)) throw badRequest('总次数上限应为正整数，留空不限');
      const validDays = input.validDays === '' || input.validDays == null ? null : Number(input.validDays);
      if (validDays !== null && (!Number.isInteger(validDays) || validDays < 1 || validDays > 3650)) throw badRequest('有效天数应为 1-3650，留空长期有效');
      const v = { ...reward, maxUses, validDays };
      settings.set('promoDefaults', v);
      return v;
    },

    /** 邀请码：老用户第一次打开时生成 */
    inviteCodeOf(userId) {
      const row = db.prepare('SELECT invite_code FROM users WHERE id = ?').get(userId);
      if (!row) throw notFound('用户不存在');
      if (row.invite_code) return row.invite_code;
      for (;;) {
        const code = randomCode(8);
        try {
          const r = db.prepare('UPDATE users SET invite_code = ? WHERE id = ? AND invite_code IS NULL').run(code, userId);
          if (r.changes === 1) return code;
          return db.prepare('SELECT invite_code FROM users WHERE id = ?').get(userId).invite_code;
        } catch (err) {
          if (!String(err.message).includes('UNIQUE')) throw err;
        }
      }
    },

    inviteStats(userId) {
      const invited = db.prepare('SELECT COUNT(*) AS n FROM users WHERE referred_by = ?').get(userId).n;
      const rewards = db.prepare(`SELECT r.app_id AS appId, a.name AS appName, a.points_name AS pointsName, COUNT(*) AS n, SUM(r.points) AS points
        FROM referral_rewards r JOIN apps a ON a.id = r.app_id WHERE r.referrer_id = ? AND r.points > 0 GROUP BY r.app_id`).all(userId);
      return { invited, rewardedCount: rewards.reduce((n, r) => n + r.n, 0), rewardedPoints: rewards.map(({ n, ...r }) => r) };
    },

    /** 注册后：记邀请人和来源渠道，按设置给被邀请人发注册奖励 */
    onRegister(userId, { ref = '', source = '' }) {
      const channel = normalizeChannel(source);
      const code = normalizeInviteCode(ref);
      const referrer = code ? db.prepare("SELECT id FROM users WHERE invite_code = ? AND status = 'active'").get(code) : null;
      const referredBy = referrer && referrer.id !== userId ? referrer.id : null;
      db.prepare('UPDATE users SET referred_by = ?, signup_source = ? WHERE id = ?').run(referredBy, channel, userId);
      const cfg = referralSettings();
      if (referredBy && cfg.inviteePoints > 0) {
        wallet.change({ userId, appId: cfg.appId, delta: cfg.inviteePoints, type: 'grant', idemKey: `invitee:${userId}`, ref: `invite:${referredBy}`, note: '受邀注册奖励' });
      }
      return { referredBy, channel };
    },

    /**
     * 订单到账时调用（在 fulfil 的事务里）：被邀请人第一笔在线支付给邀请人发点数。
     * referral_rewards 以被邀请人为主键，同一个人只奖励一次；第一笔在线支付时没配奖励，以后也不补。
     */
    onOrderPaid(order) {
      if (order.channel === 'manual') return null;
      const user = db.prepare('SELECT id, referred_by FROM users WHERE id = ?').get(order.user_id);
      if (!user?.referred_by || user.referred_by === user.id) return null;
      const online = db.prepare("SELECT COUNT(*) AS n FROM orders WHERE user_id = ? AND status = 'paid' AND channel != 'manual'").get(user.id).n;
      if (online !== 1) return null;
      const cfg = referralSettings();
      const points = cfg.rewardPoints;
      const r = db.prepare('INSERT OR IGNORE INTO referral_rewards (invitee_id, referrer_id, order_no, plan_id, days, app_id, points, created_at) VALUES (?, ?, ?, NULL, 0, ?, ?, ?)')
        .run(user.id, user.referred_by, order.order_no, points ? cfg.appId : null, points, iso());
      if (r.changes !== 1 || !points) return null;
      const referrer = db.prepare("SELECT id FROM users WHERE id = ? AND status = 'active'").get(user.referred_by);
      if (!referrer) return null;
      wallet.change({ userId: referrer.id, appId: cfg.appId, delta: points, type: 'grant', idemKey: `referral:${user.id}`, ref: `invite:${user.id}`, note: '邀请奖励' });
      return { referrerId: referrer.id, appId: cfg.appId, points };
    },

    // ---------- 引流口令 ----------
    listPromos: () => db.prepare(`${promoSelect} ORDER BY p.id DESC`).all().map(publicPromo),
    createPromo: (input) => insertPromo(cleanPromo(input)),

    updatePromo(id, input) {
      const old = getPromo(id);
      if (!old) throw notFound('口令不存在');
      const v = cleanPromo(input, old);
      if (v.codeKey !== old.code_key && db.prepare('SELECT 1 FROM promos WHERE code_key = ?').get(v.codeKey)) throw conflict('这个口令已经有了', 'PROMO_EXISTS');
      db.prepare(`UPDATE promos SET code = ?, code_key = ?, channel = ?, reward_kind = ?, app_id = ?, points = ?, plan_id = ?, days = ?, max_uses = ?,
        expires_at = ?, active = ?, note = ?, updated_at = ? WHERE id = ?`).run(v.code, v.codeKey, v.channel, v.rewardKind, v.appId, v.points, v.planId,
        v.days, v.maxUses, v.expiresAt, v.active, v.note, iso(), id);
      return getPromo(id);
    },

    /**
     * 删口令连同领取记录一起删：已发的点数、会员天数不收回，用户的来源渠道不变，
     * 但渠道统计里的「口令领取」会少掉；之后再建同名口令，领过的人能再领一次
     */
    deletePromo(id) {
      const p = getPromo(id);
      if (!p) throw notFound('口令不存在');
      tx(db, () => {
        db.prepare('DELETE FROM promo_claims WHERE promo_id = ?').run(id);
        db.prepare('DELETE FROM promos WHERE id = ?').run(id);
      });
      return p;
    },

    /** 一键删除全部口令（同上，领取记录一起删），返回删了几个 */
    deleteAllPromos() {
      return tx(db, () => {
        db.prepare('DELETE FROM promo_claims').run();
        return db.prepare('DELETE FROM promos').run().changes;
      });
    },

    /** 运维接口：按口令忽略大小写去重，已存在原样返回，不存在按默认奖励建 */
    ensurePromo({ code, channel, note }) {
      const key = String(code ?? '').trim().toLowerCase();
      const found = db.prepare(`${promoSelect} WHERE p.code_key = ?`).get(key);
      if (found) return { promo: found, created: false };
      const d = promoDefaults();
      if (!d) throw conflict('请先在通行证后台「口令」页设置引流口令默认奖励', 'PROMO_DEFAULTS_UNSET');
      const v = cleanPromo({
        code, channel, note, rewardKind: d.rewardKind, appId: d.appId, points: d.points, planId: d.planId, days: d.days,
        maxUses: d.maxUses, expiresAt: d.validDays ? iso(d.validDays * DAY_MS) : null, active: true
      });
      return { promo: insertPromo(v), created: true };
    },

    findPromo(raw) {
      const code = String(raw ?? '').trim();
      if (!PROMO_CODE.test(code)) return null;
      return db.prepare(`${promoSelect} WHERE p.code_key = ?`).get(code.toLowerCase()) || null;
    },

    /** 领口令：每人一次、总次数上限、到期、停用；没有来源渠道的用户补成口令的渠道 */
    claimPromo({ userId, promo }) {
      return tx(db, () => {
        const p = getPromo(promo.id);
        if (!p.active) throw badRequest('这个口令已停用', 'PROMO_INACTIVE');
        if (p.expires_at && p.expires_at <= iso()) throw badRequest('这个口令已过期', 'PROMO_EXPIRED');
        const claimed = db.prepare('INSERT OR IGNORE INTO promo_claims (promo_id, user_id, created_at) VALUES (?, ?, ?)').run(p.id, userId, iso());
        if (claimed.changes !== 1) throw conflict('你已经领过这个口令了', 'PROMO_CLAIMED');
        const r = db.prepare('UPDATE promos SET uses = uses + 1 WHERE id = ? AND (max_uses IS NULL OR uses < max_uses)').run(p.id);
        if (r.changes !== 1) throw badRequest('这个口令已经被领完了', 'PROMO_EXHAUSTED');
        if (p.channel) db.prepare("UPDATE users SET signup_source = ? WHERE id = ? AND signup_source = ''").run(p.channel, userId);
        if (p.reward_kind === 'points') {
          const w = wallet.change({ userId, appId: p.app_id, delta: p.points, type: 'grant', idemKey: `promo:${p.id}:${userId}`, ref: `promo:${p.id}`, note: `口令 ${p.code}` });
          return { kind: 'points', promo: p.code, appId: p.app_id, appName: p.app_name, points: p.points, pointsName: p.points_name, balance: w.balance };
        }
        const m = memberships.extend({ userId, planId: p.plan_id, days: p.days, source: `promo:${p.id}`, note: `口令 ${p.code}` });
        return { kind: 'membership', promo: p.code, appId: MEMBER_APP_ID, appName: '通用会员', plan: p.plan_name, days: p.days, expiresAt: m.expires_at };
      });
    },

    // ---------- 渠道统计（用户按 signup_source 归属渠道；收入只算在线支付到账） ----------
    channelStats() {
      const since7 = iso(-7 * DAY_MS);
      const since30 = iso(-30 * DAY_MS);
      const rows = new Map();
      const row = (ch) => {
        if (!rows.has(ch)) rows.set(ch, { channel: ch, signups7: 0, signups30: 0, promoUses7: 0, promoUses30: 0, payers7: 0, payers30: 0, revenue7Cents: 0, revenue30Cents: 0 });
        return rows.get(ch);
      };
      for (const r of db.prepare("SELECT DISTINCT channel FROM promos WHERE channel != ''").all()) row(r.channel);
      for (const r of db.prepare(`SELECT signup_source AS ch, SUM(created_at >= ?) AS d7, SUM(created_at >= ?) AS d30 FROM users
        WHERE signup_source != '' GROUP BY signup_source`).all(since7, since30)) Object.assign(row(r.ch), { signups7: r.d7, signups30: r.d30 });
      for (const r of db.prepare(`SELECT p.channel AS ch, SUM(c.created_at >= ?) AS d7, SUM(c.created_at >= ?) AS d30 FROM promo_claims c
        JOIN promos p ON p.id = c.promo_id WHERE p.channel != '' GROUP BY p.channel`).all(since7, since30)) Object.assign(row(r.ch), { promoUses7: r.d7, promoUses30: r.d30 });
      for (const r of db.prepare(`SELECT u.signup_source AS ch,
          COUNT(DISTINCT CASE WHEN o.paid_at >= ? THEN o.user_id END) AS p7, COUNT(DISTINCT CASE WHEN o.paid_at >= ? THEN o.user_id END) AS p30,
          COALESCE(SUM(CASE WHEN o.paid_at >= ? THEN o.amount_cents END), 0) AS r7, COALESCE(SUM(CASE WHEN o.paid_at >= ? THEN o.amount_cents END), 0) AS r30
        FROM orders o JOIN users u ON u.id = o.user_id
        WHERE o.status = 'paid' AND o.channel != 'manual' AND u.signup_source != '' GROUP BY u.signup_source`).all(since7, since30, since7, since30)) {
        Object.assign(row(r.ch), { payers7: r.p7, payers30: r.p30, revenue7Cents: r.r7, revenue30Cents: r.r30 });
      }
      return [...rows.values()].sort((a, b) => b.revenue30Cents - a.revenue30Cents || b.signups30 - a.signups30 || a.channel.localeCompare(b.channel));
    }
  };
}
