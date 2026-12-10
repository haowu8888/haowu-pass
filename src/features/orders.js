import crypto from 'node:crypto';
import { tx } from '../db/connection.js';
import { badRequest, conflict, notFound } from '../shared/errors.js';

const ORDER_TTL_MS = 24 * 3600 * 1000;

export function publicOrder(o, nowIso) {
  return o && {
    id: o.id,
    orderNo: o.order_no,
    appId: o.app_id,
    appName: o.app_name,
    kind: o.kind,
    name: o.name,
    amountCents: o.amount_cents,
    points: o.points,
    plan: o.plan,
    durationDays: o.duration_days,
    channel: o.channel,
    payMethod: o.pay_method,
    externalTradeNo: o.external_trade_no,
    status: o.status === 'pending' && o.expires_at <= nowIso ? 'expired' : o.status,
    note: o.note,
    userEmail: o.user_email,
    expiresAt: o.expires_at,
    paidAt: o.paid_at,
    createdAt: o.created_at
  };
}

export function createOrders({ db, products, wallet, licenses, epay, now, logger = console }) {
  const iso = (ms = 0) => new Date(now().getTime() + ms).toISOString();
  const select = `SELECT o.*, a.name AS app_name, u.email AS user_email FROM orders o
    JOIN apps a ON a.id = o.app_id JOIN users u ON u.id = o.user_id`;
  const get = (id) => db.prepare(`${select} WHERE o.id = ?`).get(id) || null;

  const orderNo = () => {
    const d = now();
    const stamp = d.toISOString().replace(/\D/g, '').slice(2, 14);
    return `HP${stamp}${crypto.randomInt(100000, 999999)}`;
  };

  /** 到账：点数进钱包、授权发放或续期。只会执行一次（status 从 pending 改成 paid 的那一次） */
  function fulfil(orderId, { channel, method = '', tradeNo = '', note = '' }) {
    return tx(db, () => {
      const r = db.prepare(`
        UPDATE orders SET status = 'paid', channel = ?, pay_method = COALESCE(NULLIF(?, ''), pay_method),
          external_trade_no = ?, note = CASE WHEN ? = '' THEN note ELSE ? END, paid_at = ?
        WHERE id = ? AND status = 'pending'
      `).run(channel, method, tradeNo, note, note, iso(), orderId);
      if (r.changes !== 1) return { credited: false };
      const o = db.prepare('SELECT * FROM orders WHERE id = ?').get(orderId);
      if (o.kind === 'points') {
        wallet.change({ userId: o.user_id, appId: o.app_id, delta: o.points, type: 'recharge', idemKey: `order:${o.order_no}`, ref: o.order_no, note: o.name });
      } else {
        licenses.grant({ userId: o.user_id, appId: o.app_id, plan: o.plan, durationDays: o.duration_days, maxDevices: o.max_devices, source: `order:${o.order_no}` });
      }
      return { credited: true };
    });
  }

  function completeFromGateway(pay) {
    const o = db.prepare('SELECT * FROM orders WHERE order_no = ?').get(pay.orderNo);
    if (!o) throw notFound('订单不存在', 'ORDER_NOT_FOUND');
    if (pay.amountCents !== o.amount_cents) throw badRequest('付款金额和订单金额不一致', 'AMOUNT_MISMATCH');
    if (o.status === 'paid') return { credited: false, order: o };
    // 过期后才付款的单照样到账，用户的钱已经付了
    if (o.status !== 'pending') throw conflict('订单已取消，请联系客服处理', 'ORDER_CANCELLED');
    return { ...fulfil(o.id, { channel: 'epay', method: pay.method, tradeNo: pay.tradeNo }), order: o };
  }

  return {
    get,
    fulfil,

    create({ userId, productId, method }) {
      const p = products.get(Number(productId));
      if (!p || !p.active) throw badRequest('商品已下架或价格有变，请刷新后重新选择', 'PRODUCT_NOT_FOUND');
      const no = orderNo();
      const r = db.prepare(`
        INSERT INTO orders (order_no, user_id, product_id, app_id, kind, name, amount_cents, points, plan, duration_days,
          max_devices, channel, pay_method, expires_at, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'epay', ?, ?, ?)
      `).run(no, userId, p.id, p.app_id, p.kind, `${p.app_name} · ${p.name}`, p.price_cents, p.points, p.plan,
        p.duration_days, p.max_devices, String(method || ''), iso(ORDER_TTL_MS), iso());
      const order = get(r.lastInsertRowid);
      return { order, payUrl: epay.payUrl(order, method) };
    },

    /** 未付款的单可以换付款方式重新去付 */
    payAgain({ userId, orderId, method }) {
      const o = get(orderId);
      if (!o || o.user_id !== userId) throw notFound('订单不存在');
      if (o.status !== 'pending' || o.expires_at <= iso()) throw badRequest('订单已过期或已完成，请重新下单', 'ORDER_NOT_PAYABLE');
      db.prepare('UPDATE orders SET pay_method = ? WHERE id = ?').run(String(method || ''), o.id);
      return { order: get(o.id), payUrl: epay.payUrl(o, method) };
    },

    handleNotify(params) {
      const pay = epay.parseNotify(params);
      if (!pay) return { ok: false };
      try {
        const r = completeFromGateway(pay);
        return { ok: true, orderNo: pay.orderNo, credited: r.credited };
      } catch (err) {
        logger.error?.(JSON.stringify({ event: 'epay_notify_rejected', orderNo: pay.orderNo, code: err.code, message: err.message }));
        return { ok: false, orderNo: pay.orderNo };
      }
    },

    /** 用户从支付页回来或点「我已付款」时，主动去网关查一次，防止回调丢了 */
    async sync({ userId, orderId }) {
      const o = get(orderId);
      if (!o || (userId !== null && o.user_id !== userId)) throw notFound('订单不存在');
      if (o.status === 'pending') {
        const pay = await epay.query(o.order_no);
        if (pay.paid) completeFromGateway(pay);
      }
      return get(o.id);
    },

    listForUser(userId) {
      return db.prepare(`${select} WHERE o.user_id = ? ORDER BY o.id DESC LIMIT 100`).all(userId);
    },

    listAll({ status = '', appId = '', q = '', limit = 50, before = null }) {
      const where = [];
      const args = [];
      if (status === 'expired') { where.push("o.status = 'pending' AND o.expires_at <= ?"); args.push(iso()); }
      else if (status === 'pending') { where.push("o.status = 'pending' AND o.expires_at > ?"); args.push(iso()); }
      else if (status) { where.push('o.status = ?'); args.push(status); }
      if (appId) { where.push('o.app_id = ?'); args.push(appId); }
      if (q) { where.push('(o.order_no LIKE ? OR u.email LIKE ? OR o.external_trade_no LIKE ?)'); args.push(`%${q}%`, `%${q}%`, `%${q}%`); }
      if (before) { where.push('o.id < ?'); args.push(before); }
      return db.prepare(`${select} ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY o.id DESC LIMIT ?`)
        .all(...args, Math.min(limit, 200));
    },

    /** 管理员手动确认收款（比如用户转账后找客服） */
    markPaid(orderId, note) {
      const o = get(orderId);
      if (!o) throw notFound('订单不存在');
      if (o.status !== 'pending') throw conflict('只有待付款的订单能手动确认');
      fulfil(o.id, { channel: 'manual', note: String(note || '管理员确认收款').slice(0, 200) });
      return get(o.id);
    },

    /** 管理员手动给用户充值商品：直接生成已付款的手动订单并到账 */
    createManual({ userId, productId, note = '' }) {
      const p = products.get(Number(productId));
      if (!p) throw notFound('商品不存在', 'PRODUCT_NOT_FOUND');
      const no = orderNo();
      const cleanNote = String(note || '').trim().slice(0, 200) || '管理员手动充值';
      return tx(db, () => {
        const r = db.prepare(`
          INSERT INTO orders (order_no, user_id, product_id, app_id, kind, name, amount_cents, points, plan, duration_days,
            max_devices, channel, pay_method, status, note, expires_at, paid_at, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'manual', '', 'pending', ?, ?, NULL, ?)
        `).run(no, userId, p.id, p.app_id, p.kind, `${p.app_name} · ${p.name}`, p.price_cents, p.points, p.plan,
          p.duration_days, p.max_devices, cleanNote, iso(ORDER_TTL_MS), iso());
        const orderId = Number(r.lastInsertRowid);
        fulfil(orderId, { channel: 'manual', note: cleanNote });
        return get(orderId);
      });
    },

    cancel(orderId) {
      const r = db.prepare("UPDATE orders SET status = 'cancelled' WHERE id = ? AND status = 'pending'").run(orderId);
      if (r.changes !== 1) throw conflict('只有待付款的订单能取消');
      return get(orderId);
    }
  };
}
