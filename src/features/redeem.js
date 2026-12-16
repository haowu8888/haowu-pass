import crypto from 'node:crypto';
import { tx } from '../db/connection.js';
import { badRequest, notFound } from '../shared/errors.js';
import { CODE_ALPHABET, groupCode, normalizeCode, randomCode, sha256 } from '../shared/codes.js';
import { cleanGrant } from './products.js';
import { MEMBER_APP_ID } from './memberships.js';

const CODE_PATTERN = new RegExp(`^[${CODE_ALPHABET}]{16}$`);
const MAX_BATCH = 500;

export function createRedeem({ db, apps, wallet, licenses, memberships, now }) {
  const iso = () => now().toISOString();

  return {
    /** 生成一批兑换码；明文只在这里返回一次，库里只存哈希和尾号 */
    createBatch({ appId, kind, count, note = '', ...grantInput }, actorId) {
      let grant;
      let planId = null;
      if (kind === 'membership') {
        // 会员码：挂在内置应用 member 下，沿用 license 类型（表上的旧约束），member_plan_id 标明是会员
        const plan = memberships.getPlan(Number(grantInput.planId));
        if (!plan) throw badRequest('请选择会员套餐');
        const days = Number(grantInput.durationDays ?? plan.duration_days);
        if (!Number.isInteger(days) || days < 1 || days > 3650) throw badRequest('会员天数应为 1-3650');
        grant = { points: 0, plan: plan.name, durationDays: days, maxDevices: 1 };
        planId = plan.id;
        appId = MEMBER_APP_ID;
        kind = 'license';
      } else {
        if (!apps.get(appId) || appId === MEMBER_APP_ID) throw badRequest('请选择应用');
        grant = cleanGrant(grantInput, kind);
      }
      const n = Number(count);
      if (!Number.isInteger(n) || n < 1 || n > MAX_BATCH) throw badRequest(`数量应为 1-${MAX_BATCH}`);
      return tx(db, () => {
        const batchNo = `RB${iso().replace(/\D/g, '').slice(2, 14)}${crypto.randomInt(100, 999)}`;
        const r = db.prepare(`
          INSERT INTO redeem_batches (batch_no, app_id, kind, points, plan, duration_days, max_devices, member_plan_id, count, note, created_by, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(batchNo, appId, kind, grant.points, grant.plan, grant.durationDays, grant.maxDevices, planId, n,
          String(note).slice(0, 100), actorId, iso());
        const insert = db.prepare('INSERT INTO redeem_codes (batch_id, code_hash, hint) VALUES (?, ?, ?)');
        const codes = [];
        while (codes.length < n) {
          const code = randomCode(16);
          try {
            insert.run(r.lastInsertRowid, sha256(code), code.slice(-4));
            codes.push(groupCode(code));
          } catch (err) {
            if (!String(err.message).includes('UNIQUE')) throw err;
          }
        }
        return { batchNo, codes };
      });
    },

    /** 是不是 16 位兑换码的样子（不是的话账号中心再按口令查） */
    looksLikeCode: (raw) => CODE_PATTERN.test(normalizeCode(raw)),

    /** 按 16 位兑换码查，存在返回 true（不兑换） */
    exists: (raw) => Boolean(db.prepare('SELECT 1 FROM redeem_codes WHERE code_hash = ?').get(sha256(normalizeCode(raw)))),

    redeem({ userId, code: raw, note = '兑换码' }) {
      const code = normalizeCode(raw);
      if (!CODE_PATTERN.test(code)) throw badRequest('兑换码格式不对，应为 16 位字母和数字，例如 ABCD-EFGH-JKMN-PQRS', 'REDEEM_FORMAT');
      return tx(db, () => {
        const row = db.prepare(`SELECT c.*, b.app_id, b.kind, b.points, b.plan, b.duration_days, b.max_devices, b.member_plan_id, a.name AS app_name, a.points_name
          FROM redeem_codes c JOIN redeem_batches b ON b.id = c.batch_id JOIN apps a ON a.id = b.app_id WHERE c.code_hash = ?`).get(sha256(code));
        if (!row) throw notFound('兑换码不存在，请检查有没有输错', 'REDEEM_NOT_FOUND');
        if (row.status === 'used') throw badRequest('这个兑换码已经用过了', 'REDEEM_USED');
        if (row.status === 'void') throw badRequest('这个兑换码已作废', 'REDEEM_VOID');
        const r = db.prepare("UPDATE redeem_codes SET status = 'used', used_by = ?, used_at = ? WHERE id = ? AND status = 'unused'")
          .run(userId, iso(), row.id);
        if (r.changes !== 1) throw badRequest('这个兑换码已经用过了', 'REDEEM_USED');
        if (row.member_plan_id) {
          const m = memberships.extend({ userId, planId: row.member_plan_id, days: row.duration_days, source: `redeem:${row.id}`, note });
          return { kind: 'membership', appId: row.app_id, appName: row.app_name, plan: row.plan, days: row.duration_days, expiresAt: m.expires_at };
        }
        if (row.kind === 'points') {
          const w = wallet.change({ userId, appId: row.app_id, delta: row.points, type: 'redeem', idemKey: `redeem:${row.id}`, ref: `****${row.hint}`, note });
          return { kind: 'points', appId: row.app_id, appName: row.app_name, points: row.points, pointsName: row.points_name, balance: w.balance };
        }
        const lic = licenses.grant({ userId, appId: row.app_id, plan: row.plan, durationDays: row.duration_days, maxDevices: row.max_devices, source: `redeem:${row.id}` });
        return { kind: 'license', appId: row.app_id, appName: row.app_name, plan: lic.plan, licenseKey: lic.license_key, expiresAt: lic.expires_at };
      });
    },

    listBatches() {
      return db.prepare(`
        SELECT b.*, a.name AS app_name,
          SUM(c.status = 'used') AS used, SUM(c.status = 'void') AS voided
        FROM redeem_batches b JOIN apps a ON a.id = b.app_id LEFT JOIN redeem_codes c ON c.batch_id = b.id
        GROUP BY b.id ORDER BY b.id DESC LIMIT 200
      `).all().map((b) => ({
        id: b.id, batchNo: b.batch_no, appId: b.app_id, appName: b.app_name, kind: b.member_plan_id ? 'membership' : b.kind, points: b.points, plan: b.plan, planId: b.member_plan_id,
        durationDays: b.duration_days, maxDevices: b.max_devices, count: b.count, used: b.used || 0, voided: b.voided || 0,
        note: b.note, createdAt: b.created_at
      }));
    },

    listCodes(batchId) {
      return db.prepare(`SELECT c.id, c.hint, c.status, c.used_at AS usedAt, u.email AS usedBy
        FROM redeem_codes c LEFT JOIN users u ON u.id = c.used_by WHERE c.batch_id = ? ORDER BY c.id`).all(batchId);
    },

    voidBatch(batchId) {
      return db.prepare("UPDATE redeem_codes SET status = 'void' WHERE batch_id = ? AND status = 'unused'").run(batchId).changes;
    },

    voidCode(codeId) {
      const r = db.prepare("UPDATE redeem_codes SET status = 'void' WHERE id = ? AND status = 'unused'").run(codeId);
      if (r.changes !== 1) throw badRequest('只有未使用的兑换码能作废');
    }
  };
}
