import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { ORIGIN, startTestServer } from './helpers.js';
import { encodeQr, qrSvgDataUrl } from '../public/assets/qr.js';

function rsaPair() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  return {
    pubPem: publicKey.export({ type: 'spki', format: 'pem' }),
    privPem: privateKey.export({ type: 'pkcs8', format: 'pem' }),
    pubRaw: publicKey.export({ type: 'spki', format: 'der' }).toString('base64'),
    privRaw: privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64')
  };
}

function signWxpayHeaders(bodyStr, privPem, serial = 'PUB_KEY_ID_TEST') {
  const ts = String(Math.floor(Date.now() / 1000));
  const nonce = 'nonce123456';
  const msg = `${ts}\n${nonce}\n${bodyStr}\n`;
  const sig = crypto.sign('RSA-SHA256', Buffer.from(msg, 'utf8'), privPem).toString('base64');
  return {
    'content-type': 'application/json',
    'wechatpay-timestamp': ts,
    'wechatpay-nonce': nonce,
    'wechatpay-signature': sig,
    'wechatpay-serial': serial
  };
}

function encryptWxpayResource(obj, apiV3Key) {
  const nonce = '123456789012';
  const aad = 'transaction';
  const cipher = crypto.createCipheriv('aes-256-gcm', Buffer.from(apiV3Key, 'utf8'), Buffer.from(nonce, 'utf8'));
  cipher.setAAD(Buffer.from(aad, 'utf8'));
  const enc = Buffer.concat([cipher.update(JSON.stringify(obj), 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return {
    algorithm: 'AEAD_AES_256_GCM',
    nonce,
    associated_data: aad,
    ciphertext: Buffer.concat([enc, tag]).toString('base64')
  };
}

function verifyWxpayReqAuth(authHeader, method, pathWithQuery, bodyStr, merchPubPem) {
  const m = /^WECHATPAY2-SHA256-RSA2048\s+(.+)$/.exec(authHeader || '');
  assert.ok(m, 'Authorization header format');
  const fields = Object.fromEntries([...m[1].matchAll(/(\w+)="([^"]*)"/g)].map((x) => [x[1], x[2]]));
  const msg = `${method}\n${pathWithQuery}\n${fields.timestamp}\n${fields.nonce_str}\n${bodyStr}\n`;
  assert.equal(crypto.verify('RSA-SHA256', Buffer.from(msg, 'utf8'), merchPubPem, Buffer.from(fields.signature, 'base64')), true);
  return fields;
}

test('支付宝当面付扫码、自动手机端 WAP、查单与连接测试', async (t) => {
  const appKeys = rsaPair();
  const aliKeys = rsaPair();
  let queryPaid = false;

  const fetchImpl = async (url, opts) => {
    const form = Object.fromEntries(new URLSearchParams(opts.body));
    const biz = JSON.parse(form.biz_content);
    const respKey = `${form.method.replace(/\./g, '_')}_response`;
    let bodyObj;
    if (form.method === 'alipay.trade.precreate') {
      bodyObj = { code: '10000', msg: 'Success', out_trade_no: biz.out_trade_no, qr_code: `https://qr.alipay.com/bax${biz.out_trade_no}` };
    } else if (form.method === 'alipay.trade.query') {
      bodyObj = queryPaid
        ? { code: '10000', msg: 'Success', out_trade_no: biz.out_trade_no, trade_no: 'ALI999', trade_status: 'TRADE_SUCCESS', total_amount: '19.90' }
        : { code: '40004', msg: 'Business Failed', sub_code: 'ACQ.TRADE_NOT_EXIST', sub_msg: '交易不存在' };
    }
    const bodyJson = JSON.stringify(bodyObj);
    const sign = crypto.sign('RSA-SHA256', Buffer.from(bodyJson, 'utf8'), aliKeys.privPem).toString('base64');
    return new Response(`{"${respKey}":${bodyJson},"sign":"${sign}"}`, { status: 200 });
  };

  const s = await startTestServer({ fetchImpl });
  t.after(() => s.close());
  const admin = s.client();
  await admin.post('/api/auth/register', { email: 'boss@example.com', password: 'password123' });
  await admin.post('/api/admin/apps', { id: 'write', name: '智写无忧' });
  const prod = (await admin.post('/api/admin/products', { appId: 'write', kind: 'points', name: '中包', priceCents: 1990, points: 50 })).data.product;

  // 支持无 PEM 头的纯 Base64 密钥
  const saved = await admin.put('/api/admin/settings/alipay', {
    enabled: true, appId: '2021001122334455', product: 'precreate',
    privateKey: appKeys.privRaw, alipayPublicKey: aliKeys.pubRaw
  });
  assert.equal(saved.status, 200);
  const testRes = await admin.post('/api/admin/settings/alipay/test', {});
  assert.equal(testRes.status, 200);
  assert.equal(testRes.data.ok, true);

  const u = s.client();
  await u.post('/api/auth/register', { email: 'ali@b.com', password: 'password123' });
  const o = await u.post('/api/orders', { productId: prod.id, method: 'alipay' });
  assert.equal(o.status, 200);
  assert.equal(o.data.payUrl, null);
  assert.match(o.data.qrCode, /^https:\/\/qr\.alipay\.com\/baxHP/);

  // 主动查单：未付 -> 已付
  assert.equal((await u.post(`/api/orders/${o.data.order.id}/sync`, {})).data.order.status, 'pending');
  queryPaid = true;
  const synced = await u.post(`/api/orders/${o.data.order.id}/sync`, {});
  assert.equal(synced.data.order.status, 'paid');
  assert.equal((await u.get('/api/me')).data.wallets[0].balance, 50);

  // auto 模式下手机 UA 自动走 wap.pay
  await admin.put('/api/admin/settings/alipay', { product: 'auto' });
  const wap = await u.post('/api/orders', { productId: prod.id, method: 'alipay' }, { headers: { 'User-Agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0)' } });
  assert.equal(new URL(wap.data.payUrl).searchParams.get('method'), 'alipay.trade.wap.pay');
});

test('微信支付 APIv3：Native 扫码、H5、AES-256-GCM 回调解密与查单', async (t) => {
  const merchKeys = rsaPair();
  const platKeys = rsaPair();
  const apiV3Key = '0123456789abcdef0123456789abcdef';
  let wxQueryPaid = false;

  const fetchImpl = async (url, opts) => {
    const u = new URL(url);
    const bodyStr = opts.body || '';
    const auth = verifyWxpayReqAuth(opts.headers.Authorization, opts.method, `${u.pathname}${u.search}`, bodyStr, merchKeys.pubPem);
    assert.equal(auth.mchid, '1600000001');

    let status = 200;
    let payload;
    if (u.pathname === '/v3/pay/transactions/native') {
      const req = JSON.parse(bodyStr);
      assert.equal(req.amount.total, 2990);
      assert.equal(req.notify_url, `${ORIGIN}/api/payments/wxpay/notify`);
      payload = { code_url: `weixin://wxpay/bizpayurl?pr=${req.out_trade_no}` };
    } else if (u.pathname === '/v3/pay/transactions/h5') {
      const req = JSON.parse(bodyStr);
      assert.equal(req.scene_info.h5_info.type, 'Wap');
      payload = { h5_url: `https://wx.tenpay.com/cgi-bin/mmpayweb-bin/checkmweb?prepay_id=${req.out_trade_no}` };
    } else if (u.pathname.startsWith('/v3/pay/transactions/out-trade-no/')) {
      const orderNo = u.pathname.split('/').pop();
      if (orderNo === 'PROBE000' || !wxQueryPaid) {
        status = 404;
        payload = { code: 'ORDER_NOT_EXIST', message: '订单不存在' };
      } else {
        payload = {
          appid: 'wx1234567890abcdef', mchid: '1600000001', out_trade_no: orderNo,
          transaction_id: '42000020261210001', trade_state: 'SUCCESS', amount: { total: 2990, currency: 'CNY' }
        };
      }
    }
    const respStr = JSON.stringify(payload);
    return new Response(respStr, { status, headers: signWxpayHeaders(respStr, platKeys.privPem) });
  };

  const s = await startTestServer({ fetchImpl });
  t.after(() => s.close());
  const admin = s.client();
  await admin.post('/api/auth/register', { email: 'boss@example.com', password: 'password123' });
  await admin.post('/api/admin/apps', { id: 'write', name: '智写无忧' });
  const prod = (await admin.post('/api/admin/products', { appId: 'write', kind: 'points', name: '大包', priceCents: 2990, points: 100 })).data.product;

  assert.equal((await admin.put('/api/admin/settings/wxpay', { enabled: true, apiV3Key: 'short' })).status, 400);
  const saved = await admin.put('/api/admin/settings/wxpay', {
    enabled: true, product: 'auto', mchid: '1600000001', appid: 'wx1234567890abcdef',
    serialNo: 'ABCDEF1234567890', privateKey: merchKeys.privPem,
    apiV3Key, platformPublicKey: platKeys.pubPem, platformSerial: 'PUB_KEY_ID_TEST'
  });
  assert.equal(saved.status, 200);
  assert.equal(saved.data.wxpay.enabled, true);
  assert.equal((await admin.post('/api/admin/settings/wxpay/test', {})).data.ok, true);

  const u = s.client();
  await u.post('/api/auth/register', { email: 'wx@b.com', password: 'password123' });

  // PC UA -> Native 扫码
  const o1 = await u.post('/api/orders', { productId: prod.id, method: 'wechat' }, { headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0)' } });
  assert.equal(o1.status, 200);
  assert.match(o1.data.qrCode, /^weixin:\/\/wxpay\/bizpayurl\?pr=HP/);

  const makeNotify = (orderNo, total) => {
    const body = JSON.stringify({
      id: 'EV-1', event_type: 'TRANSACTION.SUCCESS', resource_type: 'encrypt-resource',
      resource: encryptWxpayResource({
        appid: 'wx1234567890abcdef', mchid: '1600000001', out_trade_no: orderNo,
        transaction_id: '42000020261210999', trade_state: 'SUCCESS', amount: { total }
      }, apiV3Key)
    });
    return { body, headers: signWxpayHeaders(body, platKeys.privPem) };
  };

  // 金额不符 & 伪造签名拒绝
  const badAmt = makeNotify(o1.data.order.orderNo, 1);
  assert.equal((await u.request('POST', '/api/payments/wxpay/notify', {
    body: JSON.parse(badAmt.body), headers: { ...badAmt.headers, Origin: '' }
  })).status, 400);

  const good = makeNotify(o1.data.order.orderNo, 2990);
  assert.equal((await u.request('POST', '/api/payments/wxpay/notify', {
    body: JSON.parse(good.body), headers: { ...good.headers, 'wechatpay-signature': 'bad', Origin: '' }
  })).status, 400);

  // 正常回调
  const res = await fetch(`${s.base}/api/payments/wxpay/notify`, { method: 'POST', headers: good.headers, body: good.body });
  assert.equal(res.status, 200);
  assert.equal((await res.json()).code, 'SUCCESS');
  assert.equal((await u.get('/api/me')).data.wallets[0].balance, 100);

  // 手机 UA -> H5 支付 + 主动查单
  const o2 = await u.post('/api/orders', { productId: prod.id, method: 'wechat' }, { headers: { 'User-Agent': 'Mozilla/5.0 (Linux; Android 14)' } });
  assert.match(o2.data.payUrl, /^https:\/\/wx\.tenpay\.com\/.*redirect_url=/);
  wxQueryPaid = true;
  const s2 = await u.post(`/api/orders/${o2.data.order.id}/sync`, {});
  assert.equal(s2.data.order.status, 'paid');
  assert.equal((await u.get('/api/me')).data.wallets[0].balance, 200);
});

test('QR 码生成器能编码支付链接为 SVG', () => {
  const m = encodeQr('weixin://wxpay/bizpayurl?pr=TEST123456');
  assert.ok(m.size >= 21 && m.grid.length === m.size);
  // 左上角定位标 7x7 黑框
  for (let i = 0; i < 7; i += 1) {
    assert.equal(m.grid[0][i], 1);
    assert.equal(m.grid[6][i], 1);
  }
  const url = qrSvgDataUrl('https://qr.alipay.com/bax1234567890');
  assert.match(url, /^data:image\/svg\+xml;utf8,/);
});
