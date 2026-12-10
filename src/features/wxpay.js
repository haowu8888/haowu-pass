import crypto from 'node:crypto';
import { badGateway, badRequest, unavailable } from '../shared/errors.js';
import { isMobileUa, keyHint, parsePrivateKey, parsePublicKey } from './pay-helpers.js';

const DEFAULT_GATEWAY = 'https://api.mch.weixin.qq.com';
const PRODUCTS = new Set(['auto', 'native', 'h5']);
const TIMEOUT_MS = 15_000;

function getHeader(headers, name) {
  if (!headers) return '';
  if (typeof headers.get === 'function') return String(headers.get(name) || '');
  const lower = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === lower) return Array.isArray(v) ? String(v[0] || '') : String(v || '');
  }
  return '';
}

function cleanIp(ip) {
  const s = String(ip || '').replace(/^::ffff:/, '').trim();
  if (!s || s === '::1') return '127.0.0.1';
  return s.slice(0, 45);
}

export function buildWxpayAuth({ method, pathWithQuery, body = '', mchid, serialNo, privateKey, timestamp, nonceStr }) {
  const key = typeof privateKey === 'string' ? parsePrivateKey(privateKey) : privateKey;
  if (!key) throw badRequest('微信支付商户私钥格式不对');
  const message = `${method}\n${pathWithQuery}\n${timestamp}\n${nonceStr}\n${body}\n`;
  const signature = crypto.sign('RSA-SHA256', Buffer.from(message, 'utf8'), key).toString('base64');
  return `WECHATPAY2-SHA256-RSA2048 mchid="${mchid}",nonce_str="${nonceStr}",timestamp="${timestamp}",serial_no="${serialNo}",signature="${signature}"`;
}

export function verifyWxpaySignature({ headers, rawBody, publicKey, platformSerial = '' }) {
  const key = typeof publicKey === 'string' ? parsePublicKey(publicKey) : publicKey;
  if (!key) return false;
  const ts = getHeader(headers, 'wechatpay-timestamp');
  const nonce = getHeader(headers, 'wechatpay-nonce');
  const sig = getHeader(headers, 'wechatpay-signature');
  const serial = getHeader(headers, 'wechatpay-serial');
  if (!ts || !nonce || !sig) return false;
  if (platformSerial && serial && serial !== platformSerial) return false;
  if (platformSerial && !serial) return false;
  const message = `${ts}\n${nonce}\n${rawBody}\n`;
  try {
    return crypto.verify('RSA-SHA256', Buffer.from(message, 'utf8'), key, Buffer.from(sig, 'base64'));
  } catch {
    return false;
  }
}

export function decryptWxpayResource(resource, apiV3Key) {
  if (!resource || resource.algorithm !== 'AEAD_AES_256_GCM' || !resource.ciphertext || !resource.nonce) {
    throw new Error('INVALID_RESOURCE');
  }
  const keyBuf = Buffer.from(String(apiV3Key || ''), 'utf8');
  if (keyBuf.length !== 32) throw new Error('INVALID_KEY');
  const buf = Buffer.from(resource.ciphertext, 'base64');
  if (buf.length < 16) throw new Error('CIPHERTEXT_TOO_SHORT');
  const data = buf.subarray(0, buf.length - 16);
  const authTag = buf.subarray(buf.length - 16);
  const decipher = crypto.createDecipheriv('aes-256-gcm', keyBuf, Buffer.from(resource.nonce, 'utf8'));
  if (resource.associated_data) decipher.setAAD(Buffer.from(resource.associated_data, 'utf8'));
  decipher.setAuthTag(authTag);
  const plain = Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8');
  return JSON.parse(plain);
}

export function createWxpay({ settings, appOrigin, now = () => new Date(), fetchImpl = fetch }) {
  const read = () => settings.get('wxpay') || {};

  async function callApi(s, method, pathWithQuery, payload = null) {
    const bodyStr = payload ? JSON.stringify(payload) : '';
    const timestamp = String(Math.floor(now().getTime() / 1000));
    const nonceStr = crypto.randomBytes(16).toString('hex');
    const auth = buildWxpayAuth({
      method,
      pathWithQuery,
      body: bodyStr,
      mchid: s.mchid,
      serialNo: s.serialNo,
      privateKey: s.privateKey,
      timestamp,
      nonceStr
    });
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
    let res;
    let rawText;
    try {
      res = await fetchImpl(`${s.gatewayUrl || DEFAULT_GATEWAY}${pathWithQuery}`, {
        method,
        headers: {
          Accept: 'application/json',
          ...(payload ? { 'Content-Type': 'application/json' } : {}),
          Authorization: auth,
          'User-Agent': 'haowu-pass/1.0'
        },
        body: payload ? bodyStr : undefined,
        signal: controller.signal
      });
      rawText = await res.text();
    } catch (err) {
      if (err.name === 'AbortError') throw badGateway('连接微信支付超时');
      throw badGateway(`无法连接微信支付：${err.message}`);
    } finally {
      clearTimeout(timer);
    }

    let data = {};
    if (rawText) {
      try {
        data = JSON.parse(rawText);
      } catch {
        throw badGateway(`微信支付返回异常（HTTP ${res.status}）`);
      }
    }
    const sig = getHeader(res.headers, 'wechatpay-signature');
    if (sig || res.ok) {
      if (!verifyWxpaySignature({ headers: res.headers, rawBody: rawText, publicKey: s.platformPublicKey, platformSerial: s.platformSerial })) {
        throw badGateway('微信支付响应签名校验失败');
      }
    }
    return { status: res.status, ok: res.ok, data };
  }

  return {
    clientConfig() {
      const s = read();
      return {
        enabled: Boolean(s.enabled && s.mchid && s.appid && s.serialNo && s.privateKey && s.apiV3Key && s.platformPublicKey),
        product: s.product || 'auto'
      };
    },

    adminSettings() {
      const s = read();
      return {
        enabled: Boolean(s.enabled),
        mchid: s.mchid || '',
        appid: s.appid || '',
        serialNo: s.serialNo || '',
        platformSerial: s.platformSerial || '',
        product: s.product || 'auto',
        gatewayUrl: s.gatewayUrl || DEFAULT_GATEWAY,
        privateKeyHint: keyHint(s.privateKey),
        apiV3KeyHint: s.apiV3Key ? `已设置（尾号 ${s.apiV3Key.slice(-4)}）` : '',
        platformPublicKeyHint: keyHint(s.platformPublicKey),
        notifyUrl: `${appOrigin}/api/payments/wxpay/notify`
      };
    },

    saveSettings(input) {
      const old = read();
      const enabled = input.enabled === undefined ? Boolean(old.enabled) : Boolean(input.enabled);
      const mchid = String(input.mchid ?? old.mchid ?? '').trim();
      if (mchid && !/^\d{6,32}$/.test(mchid)) throw badRequest('微信支付商户号应为数字');
      const appid = String(input.appid ?? old.appid ?? '').trim();
      if (appid && !/^[A-Za-z0-9]{6,32}$/.test(appid)) throw badRequest('微信 AppID 格式不对');
      const serialNo = String(input.serialNo ?? old.serialNo ?? '').trim().toUpperCase();
      if (serialNo && !/^[A-F0-9]{8,64}$/.test(serialNo)) throw badRequest('商户 API 证书序列号应为十六进制字符串');
      const platformSerial = String(input.platformSerial ?? old.platformSerial ?? '').trim();
      const product = String(input.product ?? old.product ?? 'auto');
      if (!PRODUCTS.has(product)) throw badRequest('微信支付接入方式不对');
      const gatewayUrl = String(input.gatewayUrl ?? old.gatewayUrl ?? DEFAULT_GATEWAY).trim().replace(/\/+$/, '') || DEFAULT_GATEWAY;
      try {
        const u = new URL(gatewayUrl);
        if (!['http:', 'https:'].includes(u.protocol)) throw new Error();
      } catch {
        throw badRequest('微信支付网关地址不对');
      }
      const privateKey = input.privateKey ? String(input.privateKey).trim() : old.privateKey || '';
      if (privateKey && !parsePrivateKey(privateKey)) throw badRequest('商户私钥（apiclient_key.pem）格式不对');
      const apiV3Key = input.apiV3Key ? String(input.apiV3Key).trim() : old.apiV3Key || '';
      if (apiV3Key && Buffer.byteLength(apiV3Key, 'utf8') !== 32) throw badRequest('APIv3 密钥必须为 32 字节');
      const platformPublicKey = input.platformPublicKey ? String(input.platformPublicKey).trim() : old.platformPublicKey || '';
      if (platformPublicKey && !parsePublicKey(platformPublicKey)) throw badRequest('微信支付公钥或平台证书格式不对');

      if (enabled && (!mchid || !appid || !serialNo || !privateKey || !apiV3Key || !platformPublicKey)) {
        throw badRequest('开启微信支付前请填好商户号、AppID、证书序列号、商户私钥、APIv3 密钥和平台公钥/证书');
      }
      settings.set('wxpay', { enabled, mchid, appid, serialNo, platformSerial, product, gatewayUrl, privateKey, apiV3Key, platformPublicKey });
    },

    async test() {
      const s = read();
      if (!s.mchid || !s.appid || !s.serialNo || !s.privateKey || !s.apiV3Key || !s.platformPublicKey) {
        throw badRequest('请先保存微信支付完整配置');
      }
      const started = Date.now();
      const res = await callApi(s, 'GET', `/v3/pay/transactions/out-trade-no/PROBE000?mchid=${encodeURIComponent(s.mchid)}`);
      if (res.ok || (res.status === 404 && res.data.code === 'ORDER_NOT_EXIST')) {
        return { ok: true, latencyMs: Date.now() - started };
      }
      throw badGateway(`微信支付返回：${res.data.message || res.data.code || `HTTP ${res.status}`}`);
    },

    async createPayment(order, { ip = '127.0.0.1', userAgent = '' } = {}) {
      const s = read();
      if (!s.enabled || !s.mchid || !s.appid || !s.serialNo || !s.privateKey || !s.apiV3Key || !s.platformPublicKey) {
        throw unavailable('微信支付暂未开通', 'PAYMENT_DISABLED');
      }
      let mode = s.product || 'auto';
      if (mode === 'auto') mode = isMobileUa(userAgent) ? 'h5' : 'native';

      const base = {
        appid: s.appid,
        mchid: s.mchid,
        description: order.name.slice(0, 127),
        out_trade_no: order.order_no,
        notify_url: `${appOrigin}/api/payments/wxpay/notify`,
        amount: { total: order.amount_cents, currency: 'CNY' }
      };

      if (mode === 'h5') {
        const res = await callApi(s, 'POST', '/v3/pay/transactions/h5', {
          ...base,
          scene_info: { payer_client_ip: cleanIp(ip), h5_info: { type: 'Wap' } }
        });
        if (!res.ok || !res.data.h5_url) {
          throw badGateway(`微信下单失败：${res.data.message || res.data.code || `HTTP ${res.status}`}`);
        }
        const back = `${appOrigin}/?payment=check&order=${encodeURIComponent(order.order_no)}#orders`;
        const sep = res.data.h5_url.includes('?') ? '&' : '?';
        return { payUrl: `${res.data.h5_url}${sep}redirect_url=${encodeURIComponent(back)}` };
      }

      const res = await callApi(s, 'POST', '/v3/pay/transactions/native', base);
      if (!res.ok || !res.data.code_url) {
        throw badGateway(`微信下单失败：${res.data.message || res.data.code || `HTTP ${res.status}`}`);
      }
      return { qrCode: res.data.code_url };
    },

    parseNotify(headers, rawBody) {
      const s = read();
      if (!s.mchid || !s.appid || !s.apiV3Key || !s.platformPublicKey) return null;
      if (!verifyWxpaySignature({ headers, rawBody, publicKey: s.platformPublicKey, platformSerial: s.platformSerial })) return null;
      let body;
      try {
        body = JSON.parse(rawBody);
      } catch {
        return null;
      }
      if (body.event_type !== 'TRANSACTION.SUCCESS') return null;
      let d;
      try {
        d = decryptWxpayResource(body.resource, s.apiV3Key);
      } catch {
        return null;
      }
      if (String(d.mchid || '') !== String(s.mchid) || String(d.appid || '') !== String(s.appid)) return null;
      if (String(d.trade_state || '') !== 'SUCCESS') return null;
      const total = Number(d.amount?.total);
      if (!Number.isInteger(total) || total < 0) return null;
      return {
        channel: 'wxpay',
        orderNo: String(d.out_trade_no || '').trim(),
        tradeNo: String(d.transaction_id || '').trim(),
        amountCents: total
      };
    },

    async query(orderNo) {
      const s = read();
      if (!s.mchid || !s.appid || !s.serialNo || !s.privateKey || !s.platformPublicKey) return { paid: false };
      const res = await callApi(s, 'GET', `/v3/pay/transactions/out-trade-no/${encodeURIComponent(orderNo)}?mchid=${encodeURIComponent(s.mchid)}`);
      if (res.status === 404 && res.data.code === 'ORDER_NOT_EXIST') return { paid: false };
      if (!res.ok) throw badGateway(`微信查单失败：${res.data.message || res.data.code || `HTTP ${res.status}`}`);
      const d = res.data;
      if (d.trade_state !== 'SUCCESS' || String(d.mchid || '') !== String(s.mchid) || String(d.appid || '') !== String(s.appid)) {
        return { paid: false };
      }
      const total = Number(d.amount?.total);
      return {
        paid: true,
        channel: 'wxpay',
        orderNo,
        tradeNo: String(d.transaction_id || ''),
        amountCents: Number.isInteger(total) ? total : null
      };
    }
  };
}
