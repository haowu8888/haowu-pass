import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { basic, startTestServer } from './helpers.js';
import { safeLocalPath } from '../src/features/growth.js';

const DAY = 86400_000;

function rsaPair() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  return {
    pubPem: publicKey.export({ type: 'spki', format: 'pem' }),
    privPem: privateKey.export({ type: 'pkcs8', format: 'pem' })
  };
}

/** 管理员 + 两个网站应用 + 开好支付宝；pay(client, body) 下单并模拟支付宝回调到账 */
async function setup(t) {
  const s = await startTestServer();
  t.after(() => s.close());
  const admin = s.client();
  await admin.post('/api/auth/register', { email: 'boss@example.com', password: 'password123' });
  const write = await admin.post('/api/admin/apps', { id: 'write', name: '智写无忧', redirectUris: ['https://write.test/cb'], pointsName: '点' });
  await admin.post('/api/admin/apps', { id: 'image', name: '显影', redirectUris: ['https://img.test/cb'] });
  const appKeys = rsaPair();
  const aliKeys = rsaPair();
  await admin.put('/api/admin/settings/alipay', { enabled: true, appId: '2021001122334455', product: 'page', privateKey: appKeys.privPem, alipayPublicKey: aliKeys.pubPem });
  let tradeNo = 1000;
  const notify = (order) => {
    const params = {
      app_id: '2021001122334455', trade_no: `2026${tradeNo += 1}`, out_trade_no: order.orderNo,
      total_amount: (order.amountCents / 100).toFixed(2), trade_status: 'TRADE_SUCCESS', sign_type: 'RSA2'
    };
    const payload = Object.keys(params).filter((k) => k !== 'sign' && k !== 'sign_type').sort().map((k) => `${k}=${params[k]}`).join('&');
    return { ...params, sign: crypto.sign('RSA-SHA256', Buffer.from(payload, 'utf8'), aliKeys.privPem).toString('base64') };
  };
  const pay = async (client, body) => {
    const o = await client.post('/api/orders', { ...body, method: 'alipay' });
    assert.equal(o.status, 200, JSON.stringify(o.data));
    const r = await client.request('POST', '/api/payments/alipay/notify', { form: notify(o.data.order) });
    assert.equal(r.data, 'success');
    return o.data.order;
  };
  const plan = async (body) => {
    const r = await admin.post('/api/admin/member-plans', { name: '月卡', priceCents: 2900, durationDays: 30, grants: { write: 300, image: 60 }, ...body });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    return r.data.plan;
  };
  const user = async (email) => {
    const c = s.client();
    const r = await c.post('/api/auth/register', { email, password: 'password123' });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    c.id = r.data.user.id;
    c.email = email;
    return c;
  };
  // 测试里时间一往前走就超过 30 天登录有效期，重新登录
  const relogin = async (...clients) => {
    for (const c of clients) assert.equal((await c.post('/api/auth/login', { email: c.email, password: 'password123' })).status, 200);
  };
  admin.email = 'boss@example.com';
  const balances = async (c) => {
    const me = await c.get('/api/me');
    assert.equal(me.status, 200, JSON.stringify(me.data));
    return Object.fromEntries(me.data.wallets.map((w) => [w.appId, w.balance]));
  };
  return { s, admin, pay, plan, user, balances, relogin, writeSecret: write.data.secret };
}

test('会员：在线支付到账开通、立刻发第一期、每 30 天一期、重复跑不多发、过期停发、续费从到期日起算', async (t) => {
  const { s, admin, pay, plan, user, balances, relogin, writeSecret } = await setup(t);
  const monthly = await plan({});
  assert.deepEqual(monthly.grants.map((g) => [g.appId, g.points]), [['write', 300], ['image', 60]]);
  assert.equal((await admin.post('/api/admin/member-plans', { name: '坏', priceCents: 100, durationDays: 30, grants: { nope: 1 } })).status, 400);
  assert.equal((await admin.post('/api/admin/member-plans', { name: '坏', priceCents: 100, durationDays: 30, grants: { member: 1 } })).status, 400);
  const quarterly = await plan({ name: '季卡', priceCents: 7900, durationDays: 90, grants: { write: 300 } });

  const pub = await s.client().get('/api/members/plans');
  assert.deepEqual(pub.data.items.map((p) => p.name), ['月卡', '季卡']);

  const u = await user('m@b.com');
  const order = await pay(u, { planId: quarterly.id });
  assert.equal(order.kind, 'membership');
  assert.equal(order.name, '通用会员 · 季卡');
  assert.deepEqual(await balances(u), { write: 300 });

  const memberships = s.app.services.memberships;
  // 重复跑：没到下一期不发
  memberships.runDue();
  memberships.runDue();
  assert.deepEqual(await balances(u), { write: 300 });

  s.clock.advance(30 * DAY);
  assert.deepEqual(memberships.runDue(), { memberships: 1, periods: 1 });
  assert.deepEqual(memberships.runDue(), { memberships: 0, periods: 0 });
  await relogin(u, admin);
  assert.deepEqual(await balances(u), { write: 600 });
  // 停机 60 天后补发欠的期，但 90 天到期后不再发
  s.clock.advance(200 * DAY);
  memberships.runDue();
  memberships.runDue();
  await relogin(u, admin);
  assert.deepEqual(await balances(u), { write: 900 }, '三期，过期停发');
  const ledger = (await u.get('/api/me/ledger?app=write')).data.items;
  assert.equal(ledger.length, 3);
  assert.equal(ledger[0].note, '季卡 第 3 期');
  const keys = s.db.prepare("SELECT idem_key FROM ledger WHERE app_id = 'write' ORDER BY id").all().map((r) => r.idem_key);
  assert.match(keys[0], /^mem:\d+:1$/);
  assert.deepEqual(keys.map((k) => k.split(':')[2]), ['1', '2', '3']);

  // 已过期再买：从现在起算，立刻发新一期
  const me = await u.get('/api/me');
  assert.equal(me.data.memberships[0].active, false);
  await pay(u, { planId: monthly.id });
  await pay(u, { planId: monthly.id });
  const mm = (await u.get('/api/me')).data.memberships.find((m) => m.planId === monthly.id);
  assert.equal(Date.parse(mm.expiresAt) - s.clock.t, 60 * DAY, '同一套餐连买两次：第二次从原到期日起算');
  assert.deepEqual(await balances(u), { write: 1200, image: 60 });

  // 应用接口：老字段不变，加 membership
  const app = s.client();
  const info = await app.get(`/api/apps/v1/users/${u.id}`, { headers: basic('write', writeSecret) });
  assert.equal(info.data.balance, 1200);
  assert.equal(info.data.user.email, 'm@b.com');
  assert.equal(info.data.membership.active, true);
  assert.equal(info.data.membership.expiresAt, mm.expiresAt);
  assert.deepEqual(info.data.membership.plans, [{ name: '月卡', expiresAt: mm.expiresAt }]);
  const a = await u.get('/oauth/authorize?client_id=write&redirect_uri=https://write.test/cb');
  const code = new URL(a.headers.get('location')).searchParams.get('code');
  const tok = await app.post('/oauth/token', { code, redirect_uri: 'https://write.test/cb' }, { headers: basic('write', writeSecret) });
  assert.deepEqual(Object.keys(tok.data), ['user', 'balance', 'membership']);
  assert.equal(tok.data.membership.plans[0].name, '月卡');

  // 收入口径：会员订单记在内置应用「通用会员」下
  const sum = (await admin.get('/api/admin/summary')).data;
  assert.equal(sum.byApp.find((x) => x.appId === 'member').cents, 2900 * 2, '近 30 天');
  // 内置应用不能编辑、不能建商品
  assert.equal((await admin.put('/api/admin/apps/member', { name: 'x' })).status, 400);
  assert.equal((await admin.post('/api/admin/products', { appId: 'member', kind: 'points', name: 'x', priceCents: 1, points: 1 })).status, 400);
});

test('会员：赠送天数按天折算点数，后台加减天数记审计，会员兑换码', async (t) => {
  const { s, admin, plan, user, balances, relogin } = await setup(t);
  const monthly = await plan({});
  const u = await user('g@b.com');
  const adj = await admin.post(`/api/admin/users/${u.id}/membership`, { planId: monthly.id, days: 6, note: '补偿' });
  assert.equal(adj.status, 200, JSON.stringify(adj.data));
  assert.deepEqual(await balances(u), { write: 60, image: 12 }, '6 天 = 6/30 期');
  // 再加 30 天：6 天后发一整期
  await admin.post(`/api/admin/users/${u.id}/membership`, { planId: monthly.id, days: 30 });
  s.clock.advance(6 * DAY);
  s.app.services.memberships.runDue();
  assert.deepEqual(await balances(u), { write: 360, image: 72 });
  // 减天数：只改到期日，已发的不收回，到期后不再发
  await admin.post(`/api/admin/users/${u.id}/membership`, { planId: monthly.id, days: -30, note: '退款' });
  s.clock.advance(30 * DAY);
  s.app.services.memberships.runDue();
  await relogin(u, admin);
  assert.deepEqual(await balances(u), { write: 360, image: 72 });
  const audit = (await admin.get('/api/admin/audit')).data.items.filter((x) => x.action === 'admin.membership.adjust');
  assert.equal(audit.length, 3);
  assert.equal(audit[0].detail.days, -30);
  const detail = (await admin.get(`/api/admin/users/${u.id}`)).data;
  assert.equal(detail.membershipLogs.length, 3);
  assert.equal(detail.memberships[0].active, false);

  // 会员兑换码（闲鱼卖卡）
  const batch = await admin.post('/api/admin/redeem/batches', { kind: 'membership', planId: monthly.id, durationDays: 30, count: 2, note: '闲鱼' });
  assert.equal(batch.status, 200, JSON.stringify(batch.data));
  const r = await u.post('/api/redeem', { code: batch.data.codes[0] });
  assert.equal(r.data.kind, 'membership');
  assert.equal(Date.parse(r.data.expiresAt) - s.clock.t, 30 * DAY);
  assert.equal((await u.post('/api/redeem', { code: batch.data.codes[0] })).data.error.code, 'REDEEM_USED');
  const listed = (await admin.get('/api/admin/redeem/batches')).data.items[0];
  assert.equal(listed.kind, 'membership');
  assert.equal(listed.used, 1);
});

test('邀请返利：注册记邀请人、发点数、第一笔在线支付只奖励一次、手动确认收款不算、无效邀请码不记', async (t) => {
  const { s, admin, pay, user } = await setup(t);
  const prod = (await admin.post('/api/admin/products', { appId: 'write', kind: 'points', name: '小包', priceCents: 990, points: 10 })).data.product;
  const bal = (id, app = 'write') => s.db.prepare("SELECT COALESCE(SUM(delta), 0) AS n FROM ledger WHERE user_id = ? AND app_id = ? AND type = 'grant'").get(id, app).n;
  assert.equal((await admin.put('/api/admin/settings/referral', { reward: { member: 50 } })).status, 400, '只能是网站应用');
  assert.equal((await admin.put('/api/admin/settings/referral', { reward: { write: -1 } })).status, 400);
  const saved = await admin.put('/api/admin/settings/referral', { reward: { write: 50, image: 30 }, invitee: { write: 20, image: 0 } });
  assert.equal(saved.status, 200);
  assert.deepEqual(saved.data.referral.invitee.map((g) => g.appId), ['write'], '0 点的不列');

  const inviter = await user('inviter@b.com');
  const inv = (await inviter.get('/api/me/invite')).data;
  assert.match(inv.code, /^[2-9A-HJ-NP-Z]{8}$/);
  assert.equal(inv.url, `http://pass.test/login?mode=register&ref=${inv.code}`);
  assert.equal((await inviter.get('/api/me/invite')).data.code, inv.code, '邀请码不变');
  assert.deepEqual(inv.reward.reward.map((g) => [g.appId, g.points]), [['write', 50], ['image', 30]]);
  assert.deepEqual(inv.reward.invitee.map((g) => [g.appName, g.pointsName, g.points]), [['智写无忧', '点', 20]]);

  // 访问邀请链接记 cookie，注册时归到邀请人，并给被邀请人发点数
  const friend = s.client();
  await friend.get(`/login?ref=${inv.code.toLowerCase()}`);
  assert.equal(friend.cookies.get('pass_ref'), inv.code);
  const reg = await friend.post('/api/auth/register', { email: 'friend@b.com', password: 'password123' });
  assert.equal(friend.cookies.has('pass_ref'), false, '注册后清掉');
  friend.id = reg.data.user.id;
  assert.equal(s.db.prepare('SELECT referred_by FROM users WHERE id = ?').get(friend.id).referred_by, inviter.id);
  assert.deepEqual([bal(friend.id), bal(friend.id, 'image')], [20, 0], '被邀请人注册奖励 20 点');
  assert.equal((await friend.get('/api/me')).data.memberships.length, 0, '不再发会员');

  // 手动确认收款不算在线支付
  const manual = await friend.post('/api/orders', { productId: prod.id, method: 'alipay' });
  await admin.post(`/api/admin/orders/${manual.data.order.id}/mark-paid`, {});
  assert.equal(bal(inviter.id), 0);

  await pay(friend, { productId: prod.id });
  await pay(friend, { productId: prod.id });
  assert.deepEqual([bal(inviter.id), bal(inviter.id, 'image')], [50, 30], '每个应用各发一次，只奖励一次');
  assert.equal((await inviter.get('/api/me')).data.memberships.length, 0);
  const stats = (await inviter.get('/api/me/invite')).data;
  assert.deepEqual([stats.invited, stats.rewardedCount], [1, 1]);
  assert.deepEqual(stats.rewardedPoints.map((x) => [x.appId, x.points]), [['write', 50], ['image', 30]]);

  // 无效邀请码不记；已登录用户访问自己的邀请链接不影响什么
  const other = s.client();
  await other.get('/members?ref=ZZZZZZZZ');
  const o = await other.post('/api/auth/register', { email: 'other@b.com', password: 'password123' });
  assert.equal(s.db.prepare('SELECT referred_by FROM users WHERE id = ?').get(o.data.user.id).referred_by, null);
  assert.equal(bal(o.data.user.id), 0);
  await inviter.get(`/login?ref=${inv.code}`);
  assert.equal((await inviter.get('/api/me/invite')).data.invited, 1);
  // 被邀请人第一笔在线支付发生在没配奖励时，以后也不补
  await admin.put('/api/admin/settings/referral', {});
  const late = s.client();
  await late.get(`/login?ref=${inv.code}`);
  await late.post('/api/auth/register', { email: 'late@b.com', password: 'password123' });
  await pay(late, { productId: prod.id });
  await admin.put('/api/admin/settings/referral', { reward: { write: 50 } });
  await pay(late, { productId: prod.id });
  assert.equal(bal(inviter.id), 50);

  // 旧的单应用设置当成只有这一个应用
  s.db.prepare("UPDATE settings SET value = ? WHERE key = 'referral'").run(JSON.stringify({ appId: 'image', rewardPoints: 9, inviteePoints: 0 }));
  assert.deepEqual((await admin.get('/api/admin/growth-settings')).data.referral, { reward: [{ appId: 'image', appName: '显影', pointsName: '积分', points: 9 }], invitee: [] });
});

test('渠道来源和引流口令：/go 防开放重定向、口令每人一次、次数上限、补渠道、渠道统计', async (t) => {
  const { s, admin, pay, plan, user, balances } = await setup(t);
  const monthly = await plan({ grants: { write: 300 } });

  // /go：记来源 cookie 再跳站内路径；站外地址一律跳 /members
  const visitor = s.client();
  const go = await visitor.get('/go/XHS?to=%2Fpublisher%3Fa%3D1');
  assert.equal(go.status, 302);
  assert.equal(go.headers.get('location'), '/publisher?a=1');
  assert.equal(visitor.cookies.get('pass_src'), 'xhs');
  for (const to of ['https://evil.com', '//evil.com', '/\\evil.com', '/%5Cevil.com', 'evil.com', 'javascript:alert(1)', '']) {
    const r = await s.client().get(`/go/xhs?to=${encodeURIComponent(to)}`);
    assert.equal(r.headers.get('location'), to === '/%5Cevil.com' ? '/%5Cevil.com' : '/members', to);
  }
  assert.equal(safeLocalPath('/\\evil.com'), '/');
  assert.equal(safeLocalPath('/a\nb'), '/');
  const bad = await s.client().get('/go/%3Cx%3E?to=/members');
  assert.equal(bad.status, 302);
  assert.equal(bad.headers.getSetCookie().length, 0, '渠道名不合法不记');

  await visitor.post('/api/auth/register', { email: 'xhs1@b.com', password: 'password123' });
  assert.equal(s.db.prepare("SELECT signup_source FROM users WHERE email = 'xhs1@b.com'").get().signup_source, 'xhs');

  // 口令
  const created = await admin.post('/api/admin/promos', { code: 'AI周报', channel: 'dy', rewardKind: 'points', appId: 'write', points: 20, maxUses: 2 });
  assert.equal(created.status, 200, JSON.stringify(created.data));
  assert.equal((await admin.post('/api/admin/promos', { code: 'ai周报', rewardKind: 'points', appId: 'write', points: 1 })).data.error.code, 'PROMO_EXISTS');
  assert.equal((await admin.post('/api/admin/promos', { code: 'a b', rewardKind: 'points', appId: 'write', points: 1 })).data.error.code, 'PROMO_CODE_INVALID');
  await admin.post('/api/admin/promos', { code: 'VIP7', channel: 'bili', rewardKind: 'member', planId: monthly.id, days: 7, expiresAt: new Date(s.clock.t + DAY).toISOString() });

  const u1 = await user('p1@b.com');
  const r1 = await u1.post('/api/redeem', { code: 'ai周报' });
  assert.equal(r1.status, 200, JSON.stringify(r1.data));
  assert.equal(r1.data.kind, 'points');
  assert.equal(r1.data.balance, 20);
  assert.equal((await u1.post('/api/redeem', { code: 'AI周报' })).data.error.code, 'PROMO_CLAIMED');
  assert.equal(s.db.prepare('SELECT signup_source FROM users WHERE id = ?').get(u1.id).signup_source, 'dy', '没有来源的补成口令渠道');
  const r2 = await (await user('p2@b.com')).post('/api/redeem', { code: 'AI周报' });
  assert.equal(r2.status, 200);
  const u3 = await user('p3@b.com');
  assert.equal((await u3.post('/api/redeem', { code: 'AI周报' })).data.error.code, 'PROMO_EXHAUSTED');
  assert.equal((await u3.post('/api/redeem', { code: 'nothing' })).data.error.code, 'REDEEM_FORMAT');
  assert.equal((await u3.post('/api/redeem', { code: 'ABCD-EFGH-JKMN-PQRS' })).data.error.code, 'REDEEM_NOT_FOUND');

  // 会员天数口令；来源已有的用户不改
  const xhs1 = s.client();
  await xhs1.post('/api/auth/login', { email: 'xhs1@b.com', password: 'password123' });
  const r4 = await xhs1.post('/api/redeem', { code: 'vip7' });
  assert.equal(r4.data.kind, 'membership');
  assert.equal(Date.parse(r4.data.expiresAt) - s.clock.t, 7 * DAY);
  assert.deepEqual(await balances(xhs1), { write: 70 }, '7 天 = 7/30 期');
  assert.equal(s.db.prepare("SELECT signup_source FROM users WHERE email = 'xhs1@b.com'").get().signup_source, 'xhs');
  s.clock.advance(2 * DAY);
  assert.equal((await u3.post('/api/redeem', { code: 'VIP7' })).data.error.code, 'PROMO_EXPIRED');

  // 渠道统计：注册数、口令领取数、付费人数、收入（按 signup_source 归属，手动确认不算）
  await pay(xhs1, { planId: monthly.id });
  const ch = Object.fromEntries((await admin.get('/api/admin/channels')).data.items.map((c) => [c.channel, c]));
  assert.deepEqual([ch.xhs.signups30, ch.xhs.payers30, ch.xhs.revenue30Cents], [1, 1, 2900]);
  assert.deepEqual([ch.dy.signups30, ch.dy.promoUses30, ch.dy.payers30], [2, 2, 0], '领口令补了渠道的用户也算这个渠道的注册');
  assert.equal(ch.bili.promoUses30, 1);
  s.clock.advance(10 * DAY);
  const later = Object.fromEntries((await admin.get('/api/admin/channels')).data.items.map((c) => [c.channel, c]));
  assert.deepEqual([later.xhs.signups7, later.xhs.signups30, later.xhs.revenue7Cents, later.xhs.revenue30Cents], [0, 1, 0, 2900]);

  // 停用的口令领不了
  const promos = (await admin.get('/api/admin/promos')).data.items;
  const used = promos.find((p) => p.code === 'AI周报');
  const off = await admin.put(`/api/admin/promos/${used.id}`, { active: false, maxUses: 10 });
  assert.equal(off.data.promo.active, false);
  assert.equal((await u3.post('/api/redeem', { code: 'AI周报' })).data.error.code, 'PROMO_INACTIVE');

  // 领过的也能删：领取记录一起删，已发的不收回，用户来源渠道不变
  const balanceBefore = (await u3.get('/api/me')).data.wallets.find((w) => w.appId === 'write')?.balance;
  assert.equal((await admin.del(`/api/admin/promos/${used.id}`)).status, 200);
  assert.equal((await u3.get('/api/me')).data.wallets.find((w) => w.appId === 'write')?.balance, balanceBefore);
  const fresh = await admin.post('/api/admin/promos', { code: 'TEMP', rewardKind: 'points', appId: 'write', points: 1 });
  assert.equal((await admin.del(`/api/admin/promos/${fresh.data.promo.id}`)).status, 200);

  // 一键删除全部
  const left = (await admin.get('/api/admin/promos')).data.items.length;
  assert.ok(left > 0);
  const all = await admin.del('/api/admin/promos');
  assert.equal(all.data.deleted, left);
  assert.equal((await admin.get('/api/admin/promos')).data.items.length, 0);
  assert.equal((await admin.get('/api/admin/channels')).data.items.find((c) => c.channel === 'dy').signups30, 2, '删口令不改用户的来源渠道');

  // 后台用户列表带注册渠道，能按渠道搜
  const byCh = (await admin.get('/api/admin/users?q=dy')).data.items;
  assert.ok(byCh.length >= 1 && byCh.every((u) => u.signupSource === 'dy'));
});

test('账号中心余额带网站地址和介绍', async (t) => {
  const s = await startTestServer();
  t.after(() => s.close());
  const admin = s.client();
  await admin.post('/api/auth/register', { email: 'boss@example.com', password: 'password123' });
  const app = await admin.post('/api/admin/apps', { id: 'demo', name: '演示站', kind: 'web', redirectUris: ['https://demo.example.com/auth/callback'], intro: '演示用' });
  assert.equal(app.status, 200);
  await admin.post('/api/admin/products', { appId: 'demo', kind: 'points', name: '10 点', priceCents: 100, points: 10 });
  const u = s.client();
  await u.post('/api/auth/register', { email: 'site@example.com', password: 'password123' });
  let w = (await u.get('/api/me')).data.wallets.find((x) => x.appId === 'demo');
  assert.deepEqual([w.siteUrl, w.intro], ['https://demo.example.com', '演示用'], '没填网站地址用回调地址的域名');
  await admin.put('/api/admin/apps/demo', { siteUrl: 'https://demo.example.com/start' });
  w = (await u.get('/api/me')).data.wallets.find((x) => x.appId === 'demo');
  assert.equal(w.siteUrl, 'https://demo.example.com/start');
  assert.equal((await admin.put('/api/admin/apps/demo', { siteUrl: 'javascript:alert(1)' })).status, 400);
});

test('运维令牌：鉴权、summary 口径、口令幂等建码', async (t) => {
  const { s, admin, pay, plan, user } = await setup(t);
  const ops = s.client();
  assert.equal((await ops.get('/api/ops/summary')).data.error.code, 'OPS_AUTH_REQUIRED');
  assert.equal((await ops.get('/api/ops/summary', { headers: { Authorization: 'Bearer nope' } })).data.error.code, 'OPS_AUTH_FAILED', '没生成令牌时也拒绝');
  const u = await user('normal@b.com');
  assert.equal((await u.post('/api/admin/settings/ops-token', {})).status, 403);
  const gen = await admin.post('/api/admin/settings/ops-token', {});
  const token = gen.data.token;
  assert.match(token, /^ops_/);
  assert.equal(gen.data.ops.set, true);
  assert.equal(JSON.stringify(s.db.prepare("SELECT value FROM settings WHERE key = 'opsToken'").get()).includes(token), false, '库里不存明文');
  const auth = { headers: { Authorization: `Bearer ${token}` } };
  assert.equal((await ops.get('/api/ops/summary', { headers: { Authorization: `Bearer ${token}x` } })).status, 401);
  // 管理员会话不能代替令牌
  assert.equal((await admin.get('/api/ops/summary')).status, 401);

  const monthly = await plan({});
  const prod = (await admin.post('/api/admin/products', { appId: 'write', kind: 'points', name: '小包', priceCents: 990, points: 10 })).data.product;
  await pay(u, { planId: monthly.id });
  const manual = await u.post('/api/orders', { productId: prod.id, method: 'alipay' });
  await admin.post(`/api/admin/orders/${manual.data.order.id}/mark-paid`, {});
  await u.post('/api/orders', { productId: prod.id, method: 'alipay' });

  const sum = (await ops.get('/api/ops/summary', auth)).data;
  assert.deepEqual(sum.revenue, { todayCents: 2900, d7Cents: 2900, d30Cents: 2900, totalCents: 2900 }, '手动确认收款不计');
  assert.deepEqual(sum.orders, { todayPaid: 1, d7Paid: 1, pending: 1 });
  assert.deepEqual(sum.users, { total: 2, today: 2, d7: 2 });
  assert.deepEqual(sum.members, { active: 1, expiring7d: 0 });
  assert.deepEqual(sum.licenses, { active: 0, trialsD7: 0 });
  const admSum = (await admin.get('/api/admin/summary')).data;
  assert.equal(sum.revenue.totalCents, admSum.revenueAll.cents, '和后台概览一致');
  const memberApp = sum.apps.find((a) => a.id === 'member');
  assert.deepEqual([memberApp.revenueD30Cents, memberApp.paidOrdersD30, memberApp.usersD30], [2900, 1, 1]);
  assert.equal(sum.apps.find((a) => a.id === 'write').usersD30, 1);
  assert.ok(Date.parse(sum.now));
  s.clock.advance(25 * DAY);
  assert.deepEqual((await ops.get('/api/ops/summary', auth)).data.members, { active: 1, expiring7d: 1 });

  // A2：没设默认奖励时报错；设了以后按 code 忽略大小写幂等
  assert.equal((await ops.post('/api/ops/promos', { code: 'XHS', channel: 'xhs' }, auth)).data.error.code, 'PROMO_DEFAULTS_UNSET');
  assert.equal((await admin.put('/api/admin/settings/promo-defaults', { rewardKind: 'points', appId: 'write', points: 30, validDays: 90 })).status, 200);
  const p1 = await ops.post('/api/ops/promos', { code: 'XHS', channel: 'xhs', note: '小红书引流' }, auth);
  assert.deepEqual(p1.data, { promo: { code: 'XHS', channel: 'xhs', uses: 0, active: true } });
  await admin.put('/api/admin/settings/promo-defaults', { rewardKind: 'points', appId: 'write', points: 99 });
  const p2 = await ops.post('/api/ops/promos', { code: 'xhs', channel: 'other' }, auth);
  assert.deepEqual(p2.data, p1.data, '已存在原样返回，不改');
  const row = s.db.prepare("SELECT * FROM promos WHERE code_key = 'xhs'").get();
  assert.equal(row.points, 30);
  assert.equal(Date.parse(row.expires_at) - s.clock.t, 90 * DAY);
  assert.deepEqual((await ops.get('/api/ops/promos', auth)).data, { items: [{ code: 'XHS', channel: 'xhs', uses: 0, active: true }] });
  assert.equal((await ops.post('/api/ops/promos', { code: 'x y' }, auth)).status, 400);

  assert.equal((await ops.post('/api/ops/promos', { code: 'YT' })).status, 401);

  // 重置后旧令牌失效
  await admin.post('/api/admin/settings/ops-token', {});
  assert.equal((await ops.get('/api/ops/summary', auth)).status, 401);
});


test('删除商品：已下的订单保留快照，订单上的商品关联置空', async (t) => {
  const { s, admin, pay, user } = await setup(t);
  const prod = (await admin.post('/api/admin/products', { appId: 'write', kind: 'points', name: '小包', priceCents: 990, points: 10 })).data.product;
  const u = await user('del@example.com');
  const paid = await pay(u, { productId: prod.id });
  const pending = (await u.post('/api/orders', { productId: prod.id, method: 'alipay' })).data.order;
  assert.equal((await admin.del(`/api/admin/products/${prod.id}`)).status, 200);
  assert.equal((await admin.get('/api/admin/products')).data.items.length, 0);
  assert.equal((await admin.del(`/api/admin/products/${prod.id}`)).status, 404);
  const orders = (await admin.get('/api/admin/orders')).data.items;
  assert.ok(orders.some((o) => o.orderNo === paid.orderNo && o.name.includes('小包')));
  assert.ok(orders.some((o) => o.orderNo === pending.orderNo));
  assert.equal(s.db.prepare('SELECT COUNT(*) AS n FROM orders WHERE product_id IS NOT NULL').get().n, 0);
  assert.equal((await u.get('/api/me')).data.wallets.find((w) => w.appId === 'write').balance, 10);
});
