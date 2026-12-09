import crypto from 'node:crypto';
import { badGateway, badRequest, unavailable } from '../shared/errors.js';

// 彩虹易支付协议（MD5 签名），从 write 搬来
export const METHOD_TO_TYPE = Object.freeze({ alipay: 'alipay', wechat: 'wxpay' });
const TYPE_TO_METHOD = Object.freeze({ alipay: 'alipay', wxpay: 'wechat', wechat: 'wechat' });
const TIMEOUT_MS = 15_000;

export function formatYuan(cents) {
  return (Number(cents) / 100).toFixed(2);
}

export function parseYuanToCents(money) {
  const raw = String(money ?? '').trim();
  if (!/^\d+(?:\.\d{1,2})?$/.test(raw)) return null;
  const [yuan, fraction = ''] = raw.split('.');
  const cents = Number(yuan) * 100 + Number(fraction.padEnd(2, '0'));
  return Number.isSafeInteger(cents) ? cents : null;
}

export function signParams(params, key) {
  const payload = Object.keys(params)
    .filter((k) => k !== 'sign' && k !== 'sign_type' && params[k] !== undefined && params[k] !== null && String(params[k]) !== '')
    .sort()
    .map((k) => `${k}=${params[k]}`)
    .join('&');
  return crypto.createHash('md5').update(`${payload}${key}`, 'utf8').digest('hex');
}

export function verifySignature(params, key) {
  const actual = String(params?.sign || '').trim().toLowerCase();
  if (!key || !/^[a-f0-9]{32}$/.test(actual)) return false;
  return crypto.timingSafeEqual(Buffer.from(actual), Buffer.from(signParams(params, key)));
}

export function createEpay({ settings, appOrigin, fetchImpl = fetch }) {
  const read = () => settings.get('epay') || {};

  async function api(s, query) {
    const url = `${s.gatewayUrl}/api.php?${new URLSearchParams({ pid: s.pid, key: s.key, ...query })}`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
    try {
      const res = await fetchImpl(url, { signal: controller.signal });
      const text = await res.text();
      if (!res.ok) throw badGateway(`支付网关 HTTP ${res.status}`);
      return JSON.parse(text);
    } catch (err) {
      if (err.name === 'AppError') throw err;
      if (err.name === 'AbortError') throw badGateway('连接支付网关超时');
      if (err instanceof SyntaxError) throw badGateway('支付网关返回的不是 JSON');
      throw badGateway(`无法连接支付网关：${err.message}`);
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    /** 前台只需要知道开没开、能用哪些付款方式 */
    clientConfig() {
      const s = read();
      return { enabled: Boolean(s.enabled && s.pid && s.key && s.gatewayUrl), methods: s.enabled ? s.methods || [] : [] };
    },

    adminSettings() {
      const s = read();
      return {
        enabled: Boolean(s.enabled), gatewayUrl: s.gatewayUrl || '', pid: s.pid || '', methods: s.methods || ['alipay', 'wechat'],
        keyHint: s.key ? `已设置（尾号 ${s.key.slice(-4)}）` : '', notifyUrl: `${appOrigin}/api/payments/epay/notify`
      };
    },

    saveSettings(input) {
      const old = read();
      let gatewayUrl = String(input.gatewayUrl ?? old.gatewayUrl ?? '').trim().replace(/\/+$/, '');
      if (gatewayUrl) {
        try {
          const u = new URL(gatewayUrl);
          if (!['http:', 'https:'].includes(u.protocol)) throw new Error();
        } catch {
          throw badRequest('网关地址不对，应类似 https://pay.example.com');
        }
      }
      const pid = String(input.pid ?? old.pid ?? '').trim();
      if (pid && !/^\d{1,20}$/.test(pid)) throw badRequest('商户 ID 应为数字');
      const methods = (input.methods ?? old.methods ?? []).filter((m) => METHOD_TO_TYPE[m]);
      const key = input.key ? String(input.key).trim() : old.key || '';
      const enabled = Boolean(input.enabled);
      if (enabled && (!gatewayUrl || !pid || !key || methods.length === 0)) {
        throw badRequest('开启前请填好网关地址、商户 ID、密钥，并至少选一种付款方式');
      }
      settings.set('epay', { enabled, gatewayUrl, pid, key, methods });
    },

    async test() {
      const s = read();
      if (!s.gatewayUrl || !s.pid || !s.key) throw badRequest('请先保存网关地址、商户 ID 和密钥');
      const started = Date.now();
      const data = await api(s, { act: 'query' });
      if (Number(data.code) !== 1) throw badGateway(`支付网关返回：${data.msg || '商户验证失败'}`);
      return { ok: true, active: data.active === undefined ? null : Number(data.active) === 1, latencyMs: Date.now() - started };
    },

    payUrl(order, method) {
      const s = read();
      if (!s.enabled) throw unavailable('在线支付暂未开通，可以用兑换码', 'PAYMENT_DISABLED');
      if (!(s.methods || []).includes(method)) throw badRequest('不支持这种付款方式', 'PAY_METHOD_INVALID');
      const params = {
        pid: s.pid,
        type: METHOD_TO_TYPE[method],
        out_trade_no: order.order_no,
        notify_url: `${appOrigin}/api/payments/epay/notify`,
        return_url: `${appOrigin}/api/payments/epay/return`,
        name: order.name.slice(0, 60),
        money: formatYuan(order.amount_cents)
      };
      return `${s.gatewayUrl}/submit.php?${new URLSearchParams({ ...params, sign: signParams(params, s.key), sign_type: 'MD5' })}`;
    },

    /** 校验回调，通过时返回付款信息，不通过返回 null */
    parseNotify(params) {
      const s = read();
      if (!s.key || !verifySignature(params, s.key)) return null;
      if (String(params.pid || '') !== String(s.pid)) return null;
      if (String(params.trade_status || '') !== 'TRADE_SUCCESS') return null;
      return {
        orderNo: String(params.out_trade_no || '').trim(),
        tradeNo: String(params.trade_no || '').trim(),
        amountCents: parseYuanToCents(params.money),
        method: TYPE_TO_METHOD[String(params.type || '').toLowerCase()] || ''
      };
    },

    async query(orderNo) {
      const s = read();
      if (!s.gatewayUrl || !s.pid || !s.key) return { paid: false };
      const data = await api(s, { act: 'order', out_trade_no: orderNo });
      if (Number(data.code) !== 1 || Number(data.status) !== 1) return { paid: false };
      return {
        paid: true,
        orderNo,
        tradeNo: String(data.trade_no || ''),
        amountCents: parseYuanToCents(data.money),
        method: TYPE_TO_METHOD[String(data.type || '').toLowerCase()] || ''
      };
    }
  };
}
