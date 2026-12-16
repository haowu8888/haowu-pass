import { tx } from '../db/connection.js';
import { badRequest, notFound } from '../shared/errors.js';

export const MEMBER_APP_ID = 'member';
const DAY_MS = 86400_000;
const PERIOD_MS = 30 * DAY_MS;
const MAX_DAYS = 36500;

export function publicPlan(p, appsById = new Map()) {
  if (!p) return p;
  const grants = parseGrants(p.grants);
  return {
    id: p.id,
    name: p.name,
    description: p.description,
    priceCents: p.price_cents,
    durationDays: p.duration_days,
    grants: Object.entries(grants).map(([appId, points]) => ({
      appId, points, appName: appsById.get(appId)?.name || appId, pointsName: appsById.get(appId)?.points_name || '积分'
    })),
    active: Boolean(p.active),
    sort: p.sort
  };
}

function parseGrants(raw) {
  try {
    const v = JSON.parse(raw || '{}');
    return v && typeof v === 'object' && !Array.isArray(v) ? v : {};
  } catch {
    return {};
  }
}

/**
 * 通用会员：套餐、开通/续期、按期发点数。
 * 每期 30 天，从 next_grant_at 起算；最后一期不足 30 天按天折算，所以送 7 天会员只发 7/30 的点数。
 * 发放用 wallet 的 idemKey `mem:<membershipId>:<期号>`，和 periods 计数在同一个事务里，重启、重复跑都只发一次。
 */
export function createMemberships({ db, apps, wallet, now, logger = console }) {
  const iso = (ms = 0) => new Date(now().getTime() + ms).toISOString();
  const appsMap = () => new Map(apps.list().map((a) => [a.id, a]));
  const getPlan = (id) => db.prepare('SELECT * FROM member_plans WHERE id = ?').get(id) || null;

  function cleanPlan(input, old) {
    const name = String(input.name ?? old?.name ?? '').trim().slice(0, 30);
    if (!name) throw badRequest('请填写套餐名称');
    const price = Number(input.priceCents ?? old?.price_cents);
    if (!Number.isInteger(price) || price < 1 || price > 10_000_000) throw badRequest('价格不对（单位：分）');
    const days = Number(input.durationDays ?? old?.duration_days);
    if (!Number.isInteger(days) || days < 1 || days > MAX_DAYS) throw badRequest('天数应为正整数，例如 30、90、365');
    let grants = input.grants ?? (old ? parseGrants(old.grants) : {});
    if (typeof grants === 'string') {
      try {
        grants = JSON.parse(grants || '{}');
      } catch {
        throw badRequest('权益应为 JSON，例如 {"write":200,"image":60}');
      }
    }
    if (!grants || typeof grants !== 'object' || Array.isArray(grants)) throw badRequest('权益应为 JSON 对象，例如 {"write":200}');
    const clean = {};
    for (const [appId, raw] of Object.entries(grants)) {
      const app = apps.get(appId);
      if (!app || app.kind !== 'web' || appId === MEMBER_APP_ID) throw badRequest(`权益里的应用不对：${appId}（只能是网站类应用）`);
      const n = Number(raw);
      if (!Number.isInteger(n) || n < 0 || n > 10_000_000) throw badRequest(`${app.name} 的点数应为非负整数`);
      if (n > 0) clean[appId] = n;
    }
    return {
      name,
      description: String(input.description ?? old?.description ?? '').trim().slice(0, 300),
      priceCents: price,
      durationDays: days,
      grants: JSON.stringify(clean),
      active: input.active === undefined ? (old?.active ?? 1) : (input.active ? 1 : 0),
      sort: Number.isInteger(Number(input.sort)) && input.sort !== '' && input.sort !== null ? Number(input.sort) : (old?.sort ?? 0)
    };
  }

  /** 发一期：覆盖 [next_grant_at, min(+30 天, 到期))，不足 30 天按比例折算。返回是否发了 */
  function grantOne(id) {
    return tx(db, () => {
      const m = db.prepare('SELECT * FROM memberships WHERE id = ?').get(id);
      if (!m || m.next_grant_at > iso() || m.next_grant_at >= m.expires_at) return false;
      const plan = getPlan(m.plan_id);
      const start = Date.parse(m.next_grant_at);
      const end = Math.min(start + PERIOD_MS, Date.parse(m.expires_at));
      const ratio = (end - start) / PERIOD_MS;
      const no = m.periods + 1;
      for (const [appId, points] of Object.entries(parseGrants(plan.grants))) {
        const amount = Math.round(points * ratio);
        if (amount < 1 || !apps.get(appId)) continue;
        wallet.change({
          userId: m.user_id, appId, delta: amount, type: 'grant', idemKey: `mem:${m.id}:${no}`,
          ref: `member:${m.id}`, note: `${plan.name} 第 ${no} 期`
        });
      }
      const r = db.prepare('UPDATE memberships SET periods = ?, next_grant_at = ?, updated_at = ? WHERE id = ? AND periods = ?')
        .run(no, new Date(end).toISOString(), iso(), m.id, m.periods);
      if (r.changes !== 1) throw new Error('membership period changed concurrently');
      return true;
    });
  }

  /** 把这份会员到现在为止该发的期数都补上（停机期间欠的也补） */
  function grantDue(id) {
    for (let i = 0; i < 2000 && grantOne(id); i += 1);
  }

  function activeRows(userId) {
    return db.prepare(`SELECT m.*, p.name AS plan_name, p.grants FROM memberships m JOIN member_plans p ON p.id = m.plan_id
      WHERE m.user_id = ? AND m.expires_at > ? ORDER BY m.expires_at DESC`).all(userId, iso());
  }

  return {
    getPlan,
    listPlans: () => db.prepare('SELECT * FROM member_plans ORDER BY sort, price_cents, id').all(),
    listActivePlans: () => db.prepare('SELECT * FROM member_plans WHERE active = 1 ORDER BY sort, price_cents, id').all(),
    publicPlans(rows) {
      const map = appsMap();
      return rows.map((p) => publicPlan(p, map));
    },

    createPlan(input) {
      const v = cleanPlan(input);
      const r = db.prepare(`INSERT INTO member_plans (name, description, price_cents, duration_days, grants, active, sort, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(v.name, v.description, v.priceCents, v.durationDays, v.grants, v.active, v.sort, iso(), iso());
      return getPlan(r.lastInsertRowid);
    },

    updatePlan(id, input) {
      const old = getPlan(id);
      if (!old) throw notFound('套餐不存在');
      const v = cleanPlan(input, old);
      db.prepare(`UPDATE member_plans SET name = ?, description = ?, price_cents = ?, duration_days = ?, grants = ?, active = ?, sort = ?, updated_at = ?
        WHERE id = ?`).run(v.name, v.description, v.priceCents, v.durationDays, v.grants, v.active, v.sort, iso(), id);
      return getPlan(id);
    },

    /**
     * 开通、续期或扣减天数。续期从「现在」和「原到期」较晚的一天起算；
     * 已过期的重新开通时从现在起重新算发放周期，并立刻发第一期。扣减只改到期日，已发的点数不收回。
     */
    extend({ userId, planId, days, source = '', note = '' }) {
      const n = Number(days);
      if (!Number.isInteger(n) || n === 0 || Math.abs(n) > MAX_DAYS) throw badRequest('天数应为非零整数');
      if (!getPlan(planId)) throw notFound('会员套餐不存在', 'PLAN_NOT_FOUND');
      if (!db.prepare('SELECT 1 FROM users WHERE id = ?').get(userId)) throw notFound('用户不存在', 'USER_NOT_FOUND');
      return tx(db, () => {
        let m = db.prepare('SELECT * FROM memberships WHERE user_id = ? AND plan_id = ?').get(userId, planId);
        if (m) grantDue(m.id);
        m = m && db.prepare('SELECT * FROM memberships WHERE id = ?').get(m.id);
        const t = now().getTime();
        if (!m) {
          if (n < 0) throw badRequest('这个用户没有这个套餐的会员，不能扣减');
          const r = db.prepare(`INSERT INTO memberships (user_id, plan_id, started_at, expires_at, next_grant_at, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?)`).run(userId, planId, iso(), new Date(t + n * DAY_MS).toISOString(), iso(), iso(), iso());
          m = db.prepare('SELECT * FROM memberships WHERE id = ?').get(r.lastInsertRowid);
        } else if (n > 0 && Date.parse(m.expires_at) <= t) {
          db.prepare('UPDATE memberships SET started_at = ?, expires_at = ?, next_grant_at = ?, updated_at = ? WHERE id = ?')
            .run(iso(), new Date(t + n * DAY_MS).toISOString(), iso(), iso(), m.id);
        } else {
          db.prepare('UPDATE memberships SET expires_at = ?, updated_at = ? WHERE id = ?')
            .run(new Date(Date.parse(m.expires_at) + n * DAY_MS).toISOString(), iso(), m.id);
        }
        grantDue(m.id);
        m = db.prepare('SELECT * FROM memberships WHERE id = ?').get(m.id);
        db.prepare('INSERT INTO membership_logs (user_id, plan_id, days, source, note, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
          .run(userId, planId, n, String(source).slice(0, 80), String(note).slice(0, 200), m.expires_at, iso());
        return m;
      });
    },

    /** 定时器调用：所有到期该发的期 */
    runDue() {
      const ids = db.prepare('SELECT id FROM memberships WHERE next_grant_at <= ? AND next_grant_at < expires_at').all(iso()).map((r) => r.id);
      let granted = 0;
      for (const id of ids) {
        try {
          const before = db.prepare('SELECT periods FROM memberships WHERE id = ?').get(id).periods;
          grantDue(id);
          granted += db.prepare('SELECT periods FROM memberships WHERE id = ?').get(id).periods - before;
        } catch (err) {
          logger.error?.(JSON.stringify({ event: 'membership_grant_failed', membershipId: id, message: err.message }));
        }
      }
      return { memberships: ids.length, periods: granted };
    },

    /** 用户相关的接口顺手补发一下，不用等定时器 */
    syncUser(userId) {
      const ids = db.prepare('SELECT id FROM memberships WHERE user_id = ? AND next_grant_at <= ? AND next_grant_at < expires_at').all(userId, iso());
      for (const { id } of ids) grantDue(id);
    },

    /** 给接入应用的会员摘要：老字段之外新增的 membership */
    summaryFor(userId) {
      const rows = activeRows(userId);
      return {
        active: rows.length > 0,
        expiresAt: rows.length ? rows[0].expires_at : null,
        plans: rows.map((m) => ({ name: m.plan_name, expiresAt: m.expires_at }))
      };
    },

    /** 账号中心：带权益和下一期时间 */
    detailFor(userId) {
      const map = appsMap();
      const rows = db.prepare(`SELECT m.*, p.name AS plan_name, p.grants FROM memberships m JOIN member_plans p ON p.id = m.plan_id
        WHERE m.user_id = ? ORDER BY m.expires_at DESC`).all(userId);
      const t = iso();
      return rows.map((m) => ({
        id: m.id,
        planId: m.plan_id,
        name: m.plan_name,
        active: m.expires_at > t,
        expiresAt: m.expires_at,
        nextGrantAt: m.next_grant_at < m.expires_at ? m.next_grant_at : null,
        periods: m.periods,
        grants: publicPlan({ grants: m.grants }, map).grants
      }));
    },


    logsFor(userId, limit = 50) {
      return db.prepare(`SELECT l.*, p.name AS plan_name FROM membership_logs l JOIN member_plans p ON p.id = l.plan_id
        WHERE l.user_id = ? ORDER BY l.id DESC LIMIT ?`).all(userId, limit).map((l) => ({
        id: l.id, planId: l.plan_id, planName: l.plan_name, days: l.days, source: l.source, note: l.note, expiresAt: l.expires_at, createdAt: l.created_at
      }));
    }
  };
}
