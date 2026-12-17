import { tx } from '../db/connection.js';
import { badRequest, notFound } from '../shared/errors.js';

export function publicProduct(p) {
  return p && {
    id: p.id,
    appId: p.app_id,
    appName: p.app_name,
    kind: p.kind,
    name: p.name,
    description: p.description,
    priceCents: p.price_cents,
    points: p.points,
    plan: p.plan,
    durationDays: p.duration_days,
    maxDevices: p.max_devices,
    active: Boolean(p.active),
    sort: p.sort
  };
}

/** 商品和兑换码共用的「发什么」校验：点数包要点数，授权要套餐名、天数（空 = 永久）、设备数 */
export function cleanGrant(input, kind) {
  if (!['points', 'license'].includes(kind)) throw badRequest('类型应为点数或授权');
  if (kind === 'points') {
    const points = Number(input.points);
    if (!Number.isInteger(points) || points < 1 || points > 10_000_000) throw badRequest('点数应为正整数');
    return { points, plan: '', durationDays: null, maxDevices: 1 };
  }
  const plan = String(input.plan ?? '').trim().slice(0, 30);
  if (!plan) throw badRequest('请填写套餐名，例如「专业版」');
  const rawDays = input.durationDays;
  const durationDays = rawDays === null || rawDays === undefined || rawDays === '' ? null : Number(rawDays);
  if (durationDays !== null && (!Number.isInteger(durationDays) || durationDays < 1 || durationDays > 36500)) {
    throw badRequest('天数应为正整数，留空表示永久');
  }
  const maxDevices = Number(input.maxDevices ?? 1);
  if (!Number.isInteger(maxDevices) || maxDevices < 1 || maxDevices > 20) throw badRequest('设备数应为 1-20');
  return { points: 0, plan, durationDays, maxDevices };
}

export function createProducts({ db, apps, now }) {
  const iso = () => now().toISOString();
  const select = `SELECT p.*, a.name AS app_name FROM products p JOIN apps a ON a.id = p.app_id`;

  function clean(input, old) {
    const appId = String(input.appId ?? old?.app_id ?? '');
    if (!apps.get(appId) || appId === 'member') throw badRequest('请选择应用');
    const kind = input.kind ?? old?.kind;
    const grant = cleanGrant({ ...(old && fromRow(old)), ...input }, kind);
    const name = String(input.name ?? old?.name ?? '').trim().slice(0, 40);
    if (!name) throw badRequest('请填写商品名');
    const price = Number(input.priceCents ?? old?.price_cents);
    if (!Number.isInteger(price) || price < 1 || price > 10_000_000) throw badRequest('价格不对（单位：分）');
    return {
      appId, kind, name, ...grant, priceCents: price,
      description: String(input.description ?? old?.description ?? '').trim().slice(0, 200),
      active: input.active === undefined ? (old ? old.active : 1) : (input.active ? 1 : 0),
      sort: Number.isInteger(Number(input.sort)) ? Number(input.sort) : (old?.sort ?? 0)
    };
  }

  const fromRow = (p) => ({ points: p.points, plan: p.plan, durationDays: p.duration_days, maxDevices: p.max_devices });

  return {
    get: (id) => db.prepare(`${select} WHERE p.id = ?`).get(id) || null,
    listActive: (appId) => (appId
      ? db.prepare(`${select} WHERE p.active = 1 AND a.active = 1 AND p.app_id = ? ORDER BY p.sort, p.price_cents`).all(appId)
      : db.prepare(`${select} WHERE p.active = 1 AND a.active = 1 ORDER BY a.created_at, p.sort, p.price_cents`).all()),
    listAll: () => db.prepare(`${select} ORDER BY a.created_at, p.sort, p.price_cents`).all(),

    create(input) {
      const v = clean(input);
      const r = db.prepare(`
        INSERT INTO products (app_id, kind, name, description, price_cents, points, plan, duration_days, max_devices, active, sort, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(v.appId, v.kind, v.name, v.description, v.priceCents, v.points, v.plan, v.durationDays, v.maxDevices, v.active, v.sort, iso(), iso());
      return this.get(r.lastInsertRowid);
    },

    update(id, input) {
      const old = db.prepare('SELECT * FROM products WHERE id = ?').get(id);
      if (!old) throw notFound('商品不存在');
      const v = clean({ ...input, appId: old.app_id, kind: old.kind }, old);
      db.prepare(`
        UPDATE products SET name = ?, description = ?, price_cents = ?, points = ?, plan = ?, duration_days = ?, max_devices = ?,
          active = ?, sort = ?, updated_at = ? WHERE id = ?
      `).run(v.name, v.description, v.priceCents, v.points, v.plan, v.durationDays, v.maxDevices, v.active, v.sort, iso(), id);
      return this.get(id);
    },

    /** 删除商品：订单里存了快照，只把订单上的 product_id 置空 */
    remove(id) {
      const p = this.get(id);
      if (!p) throw notFound('商品不存在');
      tx(db, () => {
        db.prepare('UPDATE orders SET product_id = NULL WHERE product_id = ?').run(id);
        db.prepare('DELETE FROM products WHERE id = ?').run(id);
      });
      return p;
    }
  };
}
