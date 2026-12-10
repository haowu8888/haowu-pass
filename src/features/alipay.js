import crypto from 'node:crypto';
import { badGateway, badRequest, unavailable } from '../shared/errors.js';
import { formatYuan, isMobileUa, keyHint, parsePrivateKey, parsePublicKey, parseYuanToCents } from './pay-helpers.js';

const DEFAULT_GATEWAY = 'https://openapi.alipay.com/gateway.do';
const PRODUCTS = new Set(['auto', 'page', 'wap', 'precreate']);
const TIMEOUT_MS = 15_000;

function bjTimestamp(date) {
  const d = new Date(date.getTime() + 8 * 3600_000);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())}`;
}

function buildSignPayload(params, excludeKeys) {
  return Object.keys(params)
    .filter((k) => !excludeKeys.has(k) && params[k] !== undefined && params[k] !== null && String(params[k]) !== '')
    .sort()
    .map((k) => `${k}=${params[k]}`)
    .join('&');
}

export function signAlipayParams(params, privateKey) {
  const key = typeof privateKey === 'string' ? parsePrivateKey(privateKey) : privateKey;
  if (!key) throw badRequest('支付宝应用私钥格式不对');
  const payload = buildSignPayload(params, new Set(['sign']));
  return crypto.sign('RSA-SHA256', Buffer.from(payload, 'utf8'), key).toString('base64');
}

export function verifyAlipayNotify(params, publicKey) {
  const key = typeof publicKey === 'string' ? parsePublicKey(publicKey) : publicKey;
  const sign = String(params?.sign || '').trim();
  if (!key || !sign || String(params?.sign_type || 'RSA2') !== 'RSA2') return false;
  const payload = buildSignPayload(params, new Set(['sign', 'sign_type']));
  try {
    return crypto.verify('RSA-SHA256', Buffer.from(payload, 'utf8'), key, Buffer.from(sign, 'base64'));
  } catch {
    return false;
  }
}

/** 按支付宝规范提取响应根节点 JSON 原文用于 RSA2 验签 */
function extractJsonObjectSlice(rawText, key) {
  const token = `"${key}"`;
  const keyIdx = rawText.indexOf(token);
  if (keyIdx < 0) return null;
  const start = rawText.indexOf('{', keyIdx + token.length);
  if (start < 0) return null;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < rawText.length; i += 1) {
    const ch = rawText[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return rawText.slice(start, i + 1);
    }
  }
  return null;
}

export function createAlipay({ settings, appOrigin, now = () => new Date(), fetchImpl = fetch }) {
  const read = () => settings.get('alipay') || {};

  function buildRequestParams(s, method, bizContent, extra = {}) {
    const params = {
      app_id: s.appId,
      method,
      format: 'JSON',
      charset: 'utf-8',
      sign_type: 'RSA2',
      timestamp: bjTimestamp(now()),
      version: '1.0',
      ...extra,
      biz_content: JSON.stringify(bizContent)
    };
    return { ...params, sign: signAlipayParams(params, s.privateKey) };
  }

  async function callGateway(s, method, bizContent, extra = {}) {
    const signed = buildRequestParams(s, method, bizContent, extra);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
    let text;
    try {
      const res = await fetchImpl(s.gatewayUrl || DEFAULT_GATEWAY, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded;charset=utf-8' },
        body: new URLSearchParams(signed).toString(),
        signal: controller.signal
      });
      text = await res.text();
      if (!res.ok) throw badGateway(`支付宝网关 HTTP ${res.status}`);
    } catch (err) {
      if (err.name === 'AppError') throw err;
      if (err.name === 'AbortError') throw badGateway('连接支付宝网关超时');
      throw badGateway(`无法连接支付宝网关：${err.message}`);
    } finally {
      clearTimeout(timer);
    }

    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw badGateway('支付宝网关返回的不是 JSON');
    }

    const responseKey = `${method.replace(/\./g, '_')}_response`;
    const body = parsed[responseKey] || parsed.error_response;
    if (!body) throw badGateway('支付宝网关返回格式异常');

    if (parsed.sign) {
      const sliceKey = parsed[responseKey] ? responseKey : 'error_response';
      const rawSlice = extractJsonObjectSlice(text, sliceKey);
      const pub = parsePublicKey(s.alipayPublicKey);
      const ok = rawSlice && pub && crypto.verify('RSA-SHA256', Buffer.from(rawSlice, 'utf8'), pub, Buffer.from(String(parsed.sign), 'base64'));
      if (!ok) throw badGateway('支付宝返回签名校验失败');
    } else if (String(body.code) === '10000') {
      throw badGateway('支付宝成功响应缺少签名');
    }
    return body;
  }

  return {
    clientConfig() {
      const s = read();
      return {
        enabled: Boolean(s.enabled && s.appId && s.privateKey && s.alipayPublicKey),
        product: s.product || 'auto'
      };
    },

    adminSettings() {
      const s = read();
      return {
        enabled: Boolean(s.enabled),
        appId: s.appId || '',
        product: s.product || 'auto',
        gatewayUrl: s.gatewayUrl || DEFAULT_GATEWAY,
        privateKeyHint: keyHint(s.privateKey),
        alipayPublicKeyHint: keyHint(s.alipayPublicKey),
        notifyUrl: `${appOrigin}/api/payments/alipay/notify`,
        returnUrl: `${appOrigin}/api/payments/alipay/return`
      };
    },

    saveSettings(input) {
      const old = read();
      const enabled = input.enabled === undefined ? Boolean(old.enabled) : Boolean(input.enabled);
      const appId = String(input.appId ?? old.appId ?? '').trim();
      if (appId && !/^\d{6,32}$/.test(appId)) throw badRequest('支付宝 AppID 格式不对');
      const product = String(input.product ?? old.product ?? 'auto');
      if (!PRODUCTS.has(product)) throw badRequest('支付宝接入方式不对');
      const gatewayUrl = String(input.gatewayUrl ?? old.gatewayUrl ?? DEFAULT_GATEWAY).trim().replace(/\/+$/, '') || DEFAULT_GATEWAY;
      try {
        const u = new URL(gatewayUrl);
        if (!['http:', 'https:'].includes(u.protocol)) throw new Error();
      } catch {
        throw badRequest('支付宝网关地址不对');
      }
      const privateKey = input.privateKey ? String(input.privateKey).trim() : old.privateKey || '';
      if (privateKey && !parsePrivateKey(privateKey)) throw badRequest('应用私钥格式不对，请填写 RSA2（PKCS8/PKCS1）私钥');
      const alipayPublicKey = input.alipayPublicKey ? String(input.alipayPublicKey).trim() : old.alipayPublicKey || '';
      if (alipayPublicKey && !parsePublicKey(alipayPublicKey)) throw badRequest('支付宝公钥格式不对');

      if (enabled && (!appId || !privateKey || !alipayPublicKey)) {
        throw badRequest('开启支付宝前请填好 AppID、应用私钥和支付宝公钥');
      }
      settings.set('alipay', { enabled, appId, product, gatewayUrl, privateKey, alipayPublicKey });
    },

    async test() {
      const s = read();
      if (!s.appId || !s.privateKey || !s.alipayPublicKey) {
        throw badRequest('请先保存支付宝 AppID、应用私钥和支付宝公钥');
      }
      const started = Date.now();
      const resp = await callGateway(s, 'alipay.trade.query', { out_trade_no: `PROBE_${Date.now()}` });
      if (String(resp.code) === '10000' || (String(resp.code) === '40004' && resp.sub_code === 'ACQ.TRADE_NOT_EXIST')) {
        return { ok: true, latencyMs: Date.now() - started };
      }
      throw badGateway(`支付宝返回：${resp.sub_msg || resp.msg || resp.code}`);
    },

    async createPayment(order, { userAgent = '' } = {}) {
      const s = read();
      if (!s.enabled || !s.appId || !s.privateKey || !s.alipayPublicKey) {
        throw unavailable('支付宝支付暂未开通', 'PAYMENT_DISABLED');
      }
      let mode = s.product || 'auto';
      if (mode === 'auto') mode = isMobileUa(userAgent) ? 'wap' : 'page';

      const biz = {
        out_trade_no: order.order_no,
        total_amount: formatYuan(order.amount_cents),
        subject: order.name.slice(0, 128)
      };

      if (mode === 'precreate') {
        const resp = await callGateway(s, 'alipay.trade.precreate', biz, {
          notify_url: `${appOrigin}/api/payments/alipay/notify`
        });
        if (String(resp.code) !== '10000' || !resp.qr_code) {
          throw badGateway(`支付宝下单失败：${resp.sub_msg || resp.msg || '未返回二维码'}`);
        }
        return { qrCode: resp.qr_code };
      }

      const method = mode === 'wap' ? 'alipay.trade.wap.pay' : 'alipay.trade.page.pay';
      biz.product_code = mode === 'wap' ? 'QUICK_WAP_WAY' : 'FAST_INSTANT_TRADE_PAY';
      const signed = buildRequestParams(s, method, biz, {
        notify_url: `${appOrigin}/api/payments/alipay/notify`,
        return_url: `${appOrigin}/api/payments/alipay/return`
      });
      return { payUrl: `${s.gatewayUrl || DEFAULT_GATEWAY}?${new URLSearchParams(signed)}` };
    },

    parseNotify(params) {
      const s = read();
      if (!s.appId || !s.alipayPublicKey) return null;
      if (!verifyAlipayNotify(params, s.alipayPublicKey)) return null;
      if (String(params.app_id || '') !== String(s.appId)) return null;
      if (!['TRADE_SUCCESS', 'TRADE_FINISHED'].includes(String(params.trade_status || ''))) return null;
      return {
        channel: 'alipay',
        orderNo: String(params.out_trade_no || '').trim(),
        tradeNo: String(params.trade_no || '').trim(),
        amountCents: parseYuanToCents(params.total_amount)
      };
    },

    async query(orderNo) {
      const s = read();
      if (!s.appId || !s.privateKey || !s.alipayPublicKey) return { paid: false };
      const resp = await callGateway(s, 'alipay.trade.query', { out_trade_no: orderNo });
      if (String(resp.code) !== '10000' || !['TRADE_SUCCESS', 'TRADE_FINISHED'].includes(String(resp.trade_status || ''))) {
        return { paid: false };
      }
      return {
        paid: true,
        channel: 'alipay',
        orderNo,
        tradeNo: String(resp.trade_no || ''),
        amountCents: parseYuanToCents(resp.total_amount)
      };
    }
  };
}
