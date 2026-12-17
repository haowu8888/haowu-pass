import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { basic, seedUser, startTestServer } from './helpers.js';
import { rawPublicKey, verifyToken } from '../src/features/licenses.js';

const DAY = 86400_000;

async function adminSetup(t) {
  const s = await startTestServer();
  t.after(() => s.close());
  const admin = s.client();
  const reg = await admin.post('/api/auth/register', { email: 'Boss@Example.com', password: 'password123' });
  assert.equal(reg.status, 200);
  assert.equal(reg.data.user.role, 'admin');
  return { s, admin };
}

test('注册、登录、来源检查', async (t) => {
  const { s } = await adminSetup(t);
  const u = s.client();
  const r = await u.post('/api/auth/register', { email: 'a@b.com', password: 'password123', displayName: '小明' });
  assert.equal(r.data.user.role, 'user');
  assert.equal((await u.get('/api/me')).data.user.email, 'a@b.com');
  assert.equal((await u.post('/api/auth/register', { email: 'A@B.com', password: 'password123' })).data.error.code, 'EMAIL_TAKEN');

  const v = s.client();
  assert.equal((await v.post('/api/auth/login', { email: 'a@b.com', password: 'wrongpass1' })).status, 401);
  assert.equal((await v.post('/api/auth/login', { email: 'a@b.com', password: 'password123' })).status, 200);
  const evil = await v.post('/api/redeem', { code: 'x' }, { headers: { Origin: 'http://evil.test' } });
  assert.equal(evil.status, 403);
  assert.equal((await v.get('/api/admin/summary')).status, 403);
  await v.post('/api/auth/logout', {});
  assert.equal((await v.get('/api/me')).status, 401);
});

function rsaPair() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  return {
    pubPem: publicKey.export({ type: 'spki', format: 'pem' }),
    privPem: privateKey.export({ type: 'pkcs8', format: 'pem' })
  };
}

test('支付宝下单、RSA2 回调到账只算一次、金额不符拒绝', async (t) => {
  const { s, admin } = await adminSetup(t);
  const appKeys = rsaPair();
  const aliKeys = rsaPair();
  await admin.post('/api/admin/apps', { id: 'write', name: '智写无忧', kind: 'web' });
  const p = await admin.post('/api/admin/products', { appId: 'write', kind: 'points', name: '小包', priceCents: 990, points: 10 });
  assert.equal(p.status, 200, JSON.stringify(p.data));
  const saved = await admin.put('/api/admin/settings/alipay', {
    enabled: true, appId: '2021001122334455', product: 'page',
    privateKey: appKeys.privPem, alipayPublicKey: aliKeys.pubPem
  });
  assert.equal(saved.status, 200);
  assert.equal(saved.data.alipay.enabled, true);

  const u = s.client();
  await u.post('/api/auth/register', { email: 'buyer@b.com', password: 'password123' });
  const bad = await u.post('/api/orders', { productId: p.data.product.id, method: 'wechat' });
  assert.equal(bad.data.error.code, 'PAY_METHOD_INVALID');
  const o = await u.post('/api/orders', { productId: p.data.product.id, method: 'alipay' });
  const pay = new URL(o.data.payUrl);
  assert.equal(pay.origin + pay.pathname, 'https://openapi.alipay.com/gateway.do');
  assert.equal(pay.searchParams.get('method'), 'alipay.trade.page.pay');
  const reqParams = Object.fromEntries(pay.searchParams);
  const reqPayload = Object.keys(reqParams).filter((k) => k !== 'sign').sort().map((k) => `${k}=${reqParams[k]}`).join('&');
  assert.equal(crypto.verify('RSA-SHA256', Buffer.from(reqPayload, 'utf8'), appKeys.pubPem, Buffer.from(reqParams.sign, 'base64')), true);
  assert.equal(JSON.parse(reqParams.biz_content).total_amount, '9.90');

  const notify = (amount) => {
    const params = {
      app_id: '2021001122334455', trade_no: '20261210220014001', out_trade_no: o.data.order.orderNo,
      total_amount: amount, trade_status: 'TRADE_SUCCESS', sign_type: 'RSA2'
    };
    const payload = Object.keys(params).filter((k) => k !== 'sign' && k !== 'sign_type').sort().map((k) => `${k}=${params[k]}`).join('&');
    const sign = crypto.sign('RSA-SHA256', Buffer.from(payload, 'utf8'), aliKeys.privPem).toString('base64');
    return { ...params, sign };
  };
  assert.equal((await u.request('POST', '/api/payments/alipay/notify', { form: notify('0.01'), headers: { Origin: '' } })).data, 'fail');
  assert.equal((await u.request('POST', '/api/payments/alipay/notify', { form: { ...notify('9.90'), sign: 'bad' } })).data, 'fail');
  assert.equal((await u.request('POST', '/api/payments/alipay/notify', { form: notify('9.90') })).data, 'success');
  assert.equal((await u.request('POST', '/api/payments/alipay/notify', { form: notify('9.90') })).data, 'success');

  const me = await u.get('/api/me');
  assert.deepEqual(me.data.wallets.map((w) => [w.appId, w.balance]), [['write', 10]]);
  const orders = await u.get('/api/me/orders');
  assert.equal(orders.data.items[0].status, 'paid');
  const ledger = await u.get('/api/me/ledger');
  assert.equal(ledger.data.items.length, 1);

  const ret = await u.get(`/api/payments/alipay/return?${new URLSearchParams({ out_trade_no: o.data.order.orderNo })}`);
  assert.equal(ret.status, 302);
  assert.match(ret.headers.get('location'), /^\/\?payment=check&order=HP/);
});

test('单点登录 + 应用扣费、幂等、余额不足、退回', async (t) => {
  const { s, admin } = await adminSetup(t);
  const created = await admin.post('/api/admin/apps', { id: 'tail', name: '寻境', redirectUris: ['https://trip.test/auth/callback'], welcomePoints: 10 });
  const secret = created.data.secret;
  const u = s.client();
  await u.post('/api/auth/register', { email: 'u@b.com', password: 'password123' });

  const bad = await u.get('/oauth/authorize?client_id=tail&redirect_uri=https://evil.test/cb');
  assert.equal(bad.data.error.code, 'REDIRECT_URI_INVALID');
  const anon = await s.client().get('/oauth/authorize?client_id=tail&redirect_uri=https://trip.test/auth/callback&state=xyz');
  assert.match(anon.headers.get('location'), /^\/login\?app=.+&next=%2Foauth%2Fauthorize/);

  const a = await u.get('/oauth/authorize?client_id=tail&redirect_uri=https://trip.test/auth/callback&state=xyz');
  const loc = new URL(a.headers.get('location'));
  assert.equal(loc.searchParams.get('state'), 'xyz');
  const code = loc.searchParams.get('code');

  const app = s.client();
  assert.equal((await app.post('/oauth/token', { code, redirect_uri: 'https://trip.test/auth/callback' }, { headers: basic('tail', 'wrong') })).status, 401);
  const tok = await app.post('/oauth/token', { code, redirect_uri: 'https://trip.test/auth/callback' }, { headers: basic('tail', secret) });
  assert.equal(tok.data.user.email, 'u@b.com');
  assert.equal(tok.data.balance, 10);
  assert.equal((await app.post('/oauth/token', { code, redirect_uri: 'https://trip.test/auth/callback' }, { headers: basic('tail', secret) })).data.error.code, 'OAUTH_CODE_INVALID');

  const userId = tok.data.user.id;
  const consume = (amount, idemKey) => app.post('/api/apps/v1/wallet/consume', { userId, amount, idemKey, note: '生成行程' }, { headers: basic('tail', secret) });
  assert.equal((await consume(3, 'job-1')).data.balance, 7);
  const dup = await consume(3, 'job-1');
  assert.equal(dup.data.balance, 7);
  assert.equal(dup.data.duplicate, true);
  assert.equal((await consume(4, 'job-1')).data.error.code, 'IDEM_KEY_REUSED');
  const short = await consume(100, 'job-2');
  assert.equal(short.status, 402);
  assert.equal(short.data.error.balance, 7);
  const refund = (k) => app.post('/api/apps/v1/wallet/refund', { userId, idemKey: k }, { headers: basic('tail', secret) });
  assert.equal((await refund('job-1')).data.balance, 10);
  assert.equal((await refund('job-1')).data.balance, 10);
  assert.equal((await refund('nope')).status, 404);
  // 再次单点登录不会重复送
  const a2 = await u.get('/oauth/authorize?client_id=tail&redirect_uri=https://trip.test/auth/callback');
  const code2 = new URL(a2.headers.get('location')).searchParams.get('code');
  assert.equal((await app.post('/oauth/token', { code: code2, redirect_uri: 'https://trip.test/auth/callback' }, { headers: basic('tail', secret) })).data.balance, 10);
});

test('兑换码：点数和授权，用过不能再用，作废', async (t) => {
  const { s, admin } = await adminSetup(t);
  await admin.post('/api/admin/apps', { id: 'write', name: '智写无忧' });
  await admin.post('/api/admin/apps', { id: 'publisher', name: 'Publisher', kind: 'desktop', licensePrefix: 'PUB' });
  const pts = await admin.post('/api/admin/redeem/batches', { appId: 'write', kind: 'points', points: 35, count: 2 });
  assert.equal(pts.data.codes.length, 2);
  assert.match(pts.data.codes[0], /^[A-Z2-9]{4}(-[A-Z2-9]{4}){3}$/);
  const lic = await admin.post('/api/admin/redeem/batches', { appId: 'publisher', kind: 'license', plan: '专业版', durationDays: 365, maxDevices: 2, count: 1 });

  const u = s.client();
  await u.post('/api/auth/register', { email: 'r@b.com', password: 'password123' });
  const r1 = await u.post('/api/redeem', { code: pts.data.codes[0].toLowerCase().replaceAll('-', ' ') });
  assert.equal(r1.data.balance, 35);
  assert.equal((await u.post('/api/redeem', { code: pts.data.codes[0] })).data.error.code, 'REDEEM_USED');
  const r2 = await u.post('/api/redeem', { code: lic.data.codes[0] });
  assert.equal(r2.data.kind, 'license');
  assert.match(r2.data.licenseKey, /^PUB-/);

  const batches = (await admin.get('/api/admin/redeem/batches')).data.items;
  const ptsBatch = batches.find((b) => b.kind === 'points');
  assert.equal(ptsBatch.used, 1);
  assert.equal((await admin.post(`/api/admin/redeem/batches/${ptsBatch.id}/void`, {})).data.voided, 1);
  assert.equal((await u.post('/api/redeem', { code: pts.data.codes[1] })).data.error.code, 'REDEEM_VOID');
  assert.equal((await u.post('/api/redeem', { code: 'short' })).data.error.code, 'REDEEM_FORMAT');
});

test('授权：激活、设备上限、签名、续签、解绑、试用、到期与续费', async (t) => {
  const { s, admin } = await adminSetup(t);
  await admin.post('/api/admin/apps', { id: 'publisher', name: 'Publisher', kind: 'desktop', licensePrefix: 'PUB', trialDays: 7, offlineDays: 14 });
  const prod = await admin.post('/api/admin/products', { appId: 'publisher', kind: 'license', name: '年付', priceCents: 19900, plan: '专业版', durationDays: 365, maxDevices: 2 });
  const appKeys = rsaPair();
  const aliKeys = rsaPair();
  await admin.put('/api/admin/settings/alipay', {
    enabled: true, appId: '2021001122334455', product: 'page',
    privateKey: appKeys.privPem, alipayPublicKey: aliKeys.pubPem
  });

  const u = s.client();
  await u.post('/api/auth/register', { email: 'l@b.com', password: 'password123' });
  const o = await u.post('/api/orders', { productId: prod.data.product.id, method: 'alipay' });
  await admin.post(`/api/admin/orders/${o.data.order.id}/mark-paid`, { note: '转账' });
  const key = (await u.get('/api/me')).data.licenses[0].key;

  const pc = s.client();
  const act = (fp, name = '') => pc.post('/api/license/activate', { key, fingerprint: fp, deviceName: name, app: 'publisher' }, { headers: { Origin: '' } });
  const first = await act('mg:aaaaaaaa', '办公室');
  assert.equal(first.status, 200, JSON.stringify(first.data));
  const pub = Buffer.from((await pc.get('/api/license/public-key')).data.publicKey, 'base64');
  assert.deepEqual(pub, rawPublicKey(s.signingKey));
  const payload = verifyToken(first.data.token, pub);
  assert.equal(payload.lic, key);
  assert.equal(payload.fp, 'mg:aaaaaaaa');
  assert.equal(payload.plan, '专业版');
  assert.equal(Date.parse(payload.renewBefore) - s.clock.t, 14 * DAY);
  const tampered = first.data.token.replace(/^./, (c) => (c === 'e' ? 'f' : 'e'));
  assert.equal(verifyToken(tampered, pub), null);

  assert.equal((await act('mg:aaaaaaaa')).status, 200);
  assert.equal((await act('mg:bbbbbbbb', '家里')).status, 200);
  assert.equal((await act('mg:cccccccc')).data.error.code, 'DEVICE_LIMIT');
  assert.equal((await pc.post('/api/license/activate', { key: key.replaceAll('-', '').toLowerCase(), fingerprint: 'mg:bbbbbbbb' })).status, 200);
  assert.equal((await pc.post('/api/license/activate', { key, fingerprint: 'mg:aaaaaaaa', app: 'other' })).data.error.code, 'LICENSE_APP_MISMATCH');
  assert.equal((await pc.post('/api/license/refresh', { key, fingerprint: 'mg:cccccccc' })).data.error.code, 'DEVICE_REMOVED');

  // 软件里退出授权释放名额
  await pc.post('/api/license/deactivate', { key, fingerprint: 'mg:bbbbbbbb' });
  assert.equal((await act('mg:cccccccc')).status, 200);

  // 账号中心解绑：30 天最多 3 次
  const devices = () => u.get('/api/me').then((r) => r.data.licenses[0]);
  for (let i = 0; i < 3; i += 1) {
    const l = await devices();
    const d = l.devices.find((x) => x.status === 'active');
    assert.equal((await u.post(`/api/me/licenses/${l.id}/devices/${d.id}/unbind`, {})).status, 200);
    await act(`mg:new0000${i}`);
  }
  const l = await devices();
  const d = l.devices.find((x) => x.status === 'active');
  assert.equal((await u.post(`/api/me/licenses/${l.id}/devices/${d.id}/unbind`, {})).data.error.code, 'UNBIND_LIMIT');

  // 试用：同一台电脑重复申请拿到同一个到期时间
  const t1 = await pc.post('/api/license/trial', { app: 'publisher', fingerprint: 'mg:trial001' });
  s.clock.advance(3 * DAY);
  const t2 = await pc.post('/api/license/trial', { app: 'publisher', fingerprint: 'mg:trial001' });
  assert.equal(t1.data.expiresAt, t2.data.expiresAt);
  assert.equal(verifyToken(t2.data.token, pub).plan, 'trial');
  s.clock.advance(5 * DAY);
  assert.equal((await pc.post('/api/license/trial', { app: 'publisher', fingerprint: 'mg:trial001' })).data.expired, true);

  // 到期后不能激活；再买一年从现在起算
  s.clock.advance(400 * DAY);
  assert.equal((await act('mg:new00000')).data.error.code, 'LICENSE_EXPIRED');
  assert.equal((await u.get('/api/me')).status, 401, '登录 30 天过期');
  await u.post('/api/auth/login', { email: 'l@b.com', password: 'password123' });
  await admin.post('/api/auth/login', { email: 'boss@example.com', password: 'password123' });
  const o2 = await u.post('/api/orders', { productId: prod.data.product.id, method: 'alipay' });
  await admin.post(`/api/admin/orders/${o2.data.order.id}/mark-paid`, {});
  const renewed = await devices();
  assert.equal(renewed.key, key);
  assert.equal(Date.parse(renewed.expiresAt) - s.clock.t, 365 * DAY);
  assert.equal((await act('mg:new00002')).status, 200);

  // 停用
  await admin.post(`/api/admin/licenses/${renewed.id}/status`, { status: 'revoked' });
  assert.equal((await act('mg:new00002')).data.error.code, 'LICENSE_REVOKED');
});

test('后台：调余额要写原因、停用用户、概览收入', async (t) => {
  const { s, admin } = await adminSetup(t);
  await admin.post('/api/admin/apps', { id: 'write', name: '智写无忧' });
  const uid = await seedUser(s.db, 'x@b.com');
  assert.equal((await admin.post(`/api/admin/users/${uid}/wallet`, { appId: 'write', delta: 5 })).status, 400);
  assert.equal((await admin.post(`/api/admin/users/${uid}/wallet`, { appId: 'write', delta: 5, note: '补偿' })).data.balance, 5);
  assert.equal((await admin.post(`/api/admin/users/${uid}/wallet`, { appId: 'write', delta: -9, note: '扣' })).status, 402);
  const x = s.client();
  await x.post('/api/auth/login', { email: 'x@b.com', password: 'password123' });
  await admin.post(`/api/admin/users/${uid}/status`, { status: 'disabled' });
  assert.equal((await x.get('/api/me')).status, 401);
  assert.equal((await x.post('/api/auth/login', { email: 'x@b.com', password: 'password123' })).data.error.code, 'USER_DISABLED');
  const sum = await admin.get('/api/admin/summary');
  assert.equal(sum.data.users, 2);
  assert.equal((await admin.get('/api/admin/audit')).data.items[0].action, 'admin.user.status');
});

test('迁移老用户：原密码能登录、余额只转一次、迁移过的不再送新用户积分', async (t) => {
  const { s, admin } = await adminSetup(t);
  const { data } = await admin.post('/api/admin/apps', { id: 'tail', name: '寻境', redirectUris: ['https://trip.test/cb'], welcomePoints: 5 });
  const app = s.client();
  const { hashPassword } = await import('../src/features/auth.js');
  const hash = await hashPassword('oldpass123');
  const imp = (body) => app.post('/api/apps/v1/users/import', body, { headers: basic('tail', data.secret) });
  assert.equal((await imp({ email: 'old@b.com', passwordHash: 'plain', balance: 0 })).status, 400);
  const first = await imp({ email: 'Old@b.com', passwordHash: hash, balance: 10, idemKey: 'migrate:1', createdAt: '2026-12-03T08:45:00Z' });
  assert.equal(first.data.created, true);
  assert.equal(first.data.balance, 10);
  const again = await imp({ email: 'old@b.com', passwordHash: hash, balance: 10, idemKey: 'migrate:1' });
  assert.equal(again.data.created, false);
  assert.equal(again.data.balance, 10);
  assert.equal(again.data.user.id, first.data.user.id);

  const u = s.client();
  assert.equal((await u.post('/api/auth/login', { email: 'old@b.com', password: 'oldpass123' })).status, 200);
  const a = await u.get('/oauth/authorize?client_id=tail&redirect_uri=https://trip.test/cb');
  const code = new URL(a.headers.get('location')).searchParams.get('code');
  const tok = await app.post('/oauth/token', { code, redirect_uri: 'https://trip.test/cb' }, { headers: basic('tail', data.secret) });
  assert.equal(tok.data.balance, 10, '迁移用户不再送新用户积分');

  const ledger = await app.get(`/api/apps/v1/users/${first.data.user.id}/ledger`, { headers: basic('tail', data.secret) });
  assert.equal(ledger.data.balance, 10);
  assert.equal(ledger.data.items[0].note, '从寻境迁移余额');
});

test('后台：手动给用户充值（点数与商品）和代用兑换码', async (t) => {
  const { s, admin } = await adminSetup(t);
  await admin.post('/api/admin/apps', { id: 'write', name: '智写无忧' });
  await admin.post('/api/admin/apps', { id: 'publisher', name: 'Publisher', kind: 'desktop', licensePrefix: 'PUB' });
  const ptsProd = (await admin.post('/api/admin/products', { appId: 'write', kind: 'points', name: '标准包', priceCents: 2990, points: 100 })).data.product;
  const licProd = (await admin.post('/api/admin/products', { appId: 'publisher', kind: 'license', name: '年付', priceCents: 19900, plan: '专业版', durationDays: 365, maxDevices: 2 })).data.product;

  const u = s.client();
  const reg = await u.post('/api/auth/register', { email: 'vip@b.com', password: 'password123' });
  const uid = reg.data.user.id;

  // 普通用户不能调管理员充值/兑换接口
  assert.equal((await u.post('/api/admin/recharge', { email: 'vip@b.com', appId: 'write', points: 10 })).status, 403);
  assert.equal((await u.post('/api/admin/redeem/use', { email: 'vip@b.com', code: 'ABCD-EFGH-JKMN-PQRS' })).status, 403);

  // 校验失败场景
  assert.equal((await admin.post('/api/admin/recharge', { email: 'nobody@b.com', appId: 'write', points: 10 })).status, 404);
  assert.equal((await admin.post(`/api/admin/users/${uid}/recharge`, { appId: 'write', points: 0 })).status, 400);
  assert.equal((await admin.post(`/api/admin/users/${uid}/recharge`, { appId: 'write', points: -5 })).status, 400);
  assert.equal((await admin.post(`/api/admin/users/${uid}/recharge`, { appId: 'publisher', points: 10 })).status, 400);

  // 1. 直接充点数（按 ID 与按邮箱）
  const r1 = await admin.post(`/api/admin/users/${uid}/recharge`, { appId: 'write', points: 50, note: '微信转账' });
  assert.equal(r1.status, 200);
  assert.equal(r1.data.balance, 50);

  const r2 = await admin.post('/api/admin/recharge', { email: 'VIP@b.com', appId: 'write', points: 20 });
  assert.equal(r2.status, 200);
  assert.equal(r2.data.balance, 70);

  // 2. 按商品手动充值（点数包 + 授权，记为 manual 订单且不计入在线收入）
  const r3 = await admin.post(`/api/admin/users/${uid}/recharge`, { productId: ptsProd.id, note: '闲鱼转账' });
  assert.equal(r3.status, 200);
  assert.equal(r3.data.order.status, 'paid');
  assert.equal(r3.data.order.channel, 'manual');
  assert.equal(r3.data.balance, 170);

  const r4 = await admin.post('/api/admin/recharge', { email: 'vip@b.com', productId: licProd.id });
  assert.equal(r4.status, 200);
  assert.equal(r4.data.order.status, 'paid');
  assert.equal(r4.data.order.channel, 'manual');

  const sum = await admin.get('/api/admin/summary');
  assert.equal(sum.data.revenueAll.cents, 0, '手动充值不计入在线收款统计');

  // 3. 管理员代用户使用兑换码（点数码 + 授权码）
  const ptsBatch = (await admin.post('/api/admin/redeem/batches', { appId: 'write', kind: 'points', points: 30, count: 1 })).data;
  const licBatch = (await admin.post('/api/admin/redeem/batches', { appId: 'publisher', kind: 'license', plan: '专业版', durationDays: 30, maxDevices: 3, count: 1 })).data;

  assert.equal((await admin.post('/api/admin/redeem/use', { email: 'nobody@b.com', code: ptsBatch.codes[0] })).status, 404);
  const d1 = await admin.post('/api/admin/redeem/use', { email: 'vip@b.com', code: ptsBatch.codes[0] });
  assert.equal(d1.status, 200);
  assert.equal(d1.data.kind, 'points');
  assert.equal(d1.data.balance, 200);
  assert.equal((await u.post('/api/redeem', { code: ptsBatch.codes[0] })).data.error.code, 'REDEEM_USED');

  const d2 = await admin.post(`/api/admin/users/${uid}/redeem`, { code: licBatch.codes[0] });
  assert.equal(d2.status, 200);
  assert.equal(d2.data.kind, 'license');

  const me = await u.get('/api/me');
  assert.equal(me.data.wallets.find((w) => w.appId === 'write').balance, 200);
  assert.equal(me.data.licenses.length, 1);
  assert.equal(me.data.licenses[0].maxDevices, 3);

  const ledger = (await u.get('/api/me/ledger')).data.items;
  assert.equal(ledger[0].type, 'redeem');
  assert.equal(ledger[0].note, '管理员代兑换');
  assert.equal(ledger[1].type, 'recharge');
  assert.equal(ledger[2].type, 'recharge');
  assert.equal(ledger[2].note, '管理员手动充值');
  assert.equal(ledger[3].type, 'recharge');
  assert.equal(ledger[3].note, '管理员充值：微信转账');

  const auditActions = (await admin.get('/api/admin/audit')).data.items.slice(0, 8).map((a) => a.action);
  assert.deepEqual(auditActions, [
    'admin.redeem.use',
    'admin.redeem.use',
    'admin.redeem.create',
    'admin.redeem.create',
    'admin.order.manual',
    'admin.order.manual',
    'admin.wallet.recharge',
    'admin.wallet.recharge'
  ]);
});

test('静态资源：页面里的脚本带版本号可长缓存，ETag 命中回 304', async (t) => {
  const s = await startTestServer();
  t.after(() => s.close());
  const c = s.client();
  const page = await c.get('/');
  assert.equal(page.headers.get('cache-control'), 'no-cache');
  const v = page.data.match(/\/assets\/account\.js\?v=(\w+)/)?.[1];
  assert.ok(v, '页面里的脚本带版本号');
  const js = await c.get(`/assets/account.js?v=${v}`);
  assert.equal(js.headers.get('cache-control'), 'public, max-age=31536000, immutable');
  assert.match(js.data, new RegExp(`from '\\./ui\\.js\\?v=${v}'`), '脚本里的 import 也带版本号');
  assert.equal(Number(js.headers.get('content-length')), Buffer.byteLength(js.data));
  assert.equal((await c.get('/assets/account.js?v=old')).headers.get('cache-control'), 'public, max-age=300');
  const again = await c.get(`/assets/style.css?v=${v}`, { headers: { 'If-None-Match': (await c.get(`/assets/style.css?v=${v}`)).headers.get('etag') } });
  assert.equal(again.status, 304);
});
