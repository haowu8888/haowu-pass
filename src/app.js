import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import {
  clientIp, createRouter, parseBody, readCookie, readRawBody, redirect, securityHeaders, sendJson, sendText, serveStatic, setCookie
} from './http/server-kit.js';
import { AppError, badRequest, forbidden, notFound, unauthorized } from './shared/errors.js';
import { createRateLimiter } from './shared/ratelimit.js';
import { createAudit, createSettings } from './features/settings.js';
import { createMailer } from './features/mailer.js';
import { createAuth, normalizeEmail, publicUser, SESSION_COOKIE, SESSION_MAX_AGE_SEC } from './features/auth.js';
import { createApps, publicApp } from './features/apps.js';
import { createWallet } from './features/wallet.js';
import { createLicenses, loadSigningKey, publicLicense } from './features/licenses.js';
import { createAlipay } from './features/alipay.js';
import { createWxpay } from './features/wxpay.js';
import { createProducts, publicProduct } from './features/products.js';
import { createOrders, publicOrder } from './features/orders.js';
import { createRedeem } from './features/redeem.js';
import { createAdminQueries } from './features/admin.js';
import { createMemberships, publicPlan } from './features/memberships.js';
import {
  ATTRIBUTION_MAX_AGE_SEC, createGrowth, normalizeChannel, normalizeInviteCode, publicPromo, REF_COOKIE, safeLocalPath, SOURCE_COOKIE
} from './features/growth.js';
import { createOps } from './features/ops.js';

const PUBLIC_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'public');
const MINUTE = 60_000;

export function createApp({ db, config, now = () => new Date(), fetchImpl = fetch, signingKey, logger = console }) {
  const settings = createSettings({ db, now });
  const audit = createAudit({ db, now });
  const mailer = createMailer({ settings, siteName: config.siteName });
  const auth = createAuth({ db, config, mailer, now });
  const apps = createApps({ db, now });
  const wallet = createWallet({ db, now });
  const licenses = createLicenses({ db, apps, signingKey: signingKey || loadSigningKey(config), now });
  const alipay = createAlipay({ settings, appOrigin: config.appOrigin, now, fetchImpl });
  const wxpay = createWxpay({ settings, appOrigin: config.appOrigin, now, fetchImpl });
  const products = createProducts({ db, apps, now });
  const memberships = createMemberships({ db, apps, wallet, now, logger });
  const growth = createGrowth({ db, apps, wallet, memberships, settings, now });
  const orders = createOrders({ db, products, wallet, licenses, memberships, alipay, wxpay, now, logger, onPaid: (o) => growth.onOrderPaid(o) });
  const redeem = createRedeem({ db, apps, wallet, licenses, memberships, now });
  const admin = createAdminQueries({ db, now, wallet, licenses });
  const ops = createOps({ db, settings, growth, now });

  const limits = {
    login: createRateLimiter({ limit: 10, windowMs: 15 * MINUTE, message: '登录尝试太多，请 15 分钟后再试' }),
    register: createRateLimiter({ limit: 10, windowMs: 60 * MINUTE, message: '注册太频繁，请稍后再试' }),
    code: createRateLimiter({ limit: 10, windowMs: 10 * MINUTE, message: '验证码请求太频繁，请稍后再试' }),
    redeem: createRateLimiter({ limit: 10, windowMs: 15 * MINUTE, message: '兑换尝试太多，请 15 分钟后再试' }),
    license: createRateLimiter({ limit: 60, windowMs: 10 * MINUTE, message: '授权请求太频繁，请稍后再试' })
  };

  const router = createRouter();
  // auth: 'user' | 'admin' | 'app' | 无；external: 不检查来源（桌面软件、支付网关、应用服务端调用）
  const get = (path, handler, opts) => router.add('GET', path, handler, opts);
  const post = (path, handler, opts) => router.add('POST', path, handler, opts);
  const put = (path, handler, opts) => router.add('PUT', path, handler, opts);
  const USER = { auth: 'user' };
  const ADMIN = { auth: 'admin' };
  const APP = { auth: 'app', external: true };
  const EXTERNAL = { external: true };
  // 本机工具（工具箱、Publisher）用运维令牌调
  const OPS = { auth: 'ops', external: true };
  const del = (path, handler, opts) => router.add('DELETE', path, handler, opts);

  const startSession = (ctx, token) => setCookie(ctx.res, SESSION_COOKIE, token, { maxAgeSec: SESSION_MAX_AGE_SEC, secure: config.secureCookies });
  const meta = (ctx) => ({ ip: ctx.ip, userAgent: ctx.req.headers['user-agent'] || '' });
  const id = (v) => {
    const n = Number(v);
    if (!Number.isSafeInteger(n) || n < 1) throw badRequest('编号不对');
    return n;
  };
  const shopSettings = () => settings.get('shop', { buyUrl: '', notice: '' });
  const nowIso = () => now().toISOString();
  const orderOut = (o) => publicOrder(o, nowIso());
  const clearCookie = (ctx, name) => setCookie(ctx.res, name, '', { maxAgeSec: 0, secure: config.secureCookies });
  const appsById = () => new Map(apps.list().map((a) => [a.id, a]));
  const inviteUrl = (code) => `${config.appOrigin}/login?mode=register&ref=${code}`;

  /** 账号中心的兑换框：先按 16 位兑换码查，查不到再按引流口令查 */
  const redeemOrPromo = (userId, raw, note) => {
    if (redeem.looksLikeCode(raw) && redeem.exists(raw)) return redeem.redeem({ userId, code: raw, note });
    const promo = growth.findPromo(raw);
    if (promo) return growth.claimPromo({ userId, promo });
    if (redeem.looksLikeCode(raw)) return redeem.redeem({ userId, code: raw, note });
    throw badRequest('没有这个兑换码或口令。兑换码是 16 位字母和数字，例如 ABCD-EFGH-JKMN-PQRS', 'REDEEM_FORMAT');
  };

  // ---------- 公共 ----------
  get('/health', () => ({ ok: true }));

  get('/api/config', () => ({
    siteName: config.siteName,
    mailEnabled: mailer.enabled(),
    payment: orders.paymentConfig(),
    shop: shopSettings()
  }));

  post('/api/auth/send-code', async (ctx) => {
    limits.code.hit(ctx.ip);
    return auth.sendCode(ctx.body);
  });

  post('/api/auth/register', async (ctx) => {
    limits.register.hit(ctx.ip);
    const { user, token } = await auth.register(ctx.body, meta(ctx));
    startSession(ctx, token);
    const signup = growth.onRegister(user.id, { ref: readCookie(ctx.req, REF_COOKIE), source: readCookie(ctx.req, SOURCE_COOKIE) });
    clearCookie(ctx, REF_COOKIE);
    clearCookie(ctx, SOURCE_COOKIE);
    audit.log({ actorId: user.id, action: 'user.register', target: user.email, detail: signup.referredBy || signup.channel ? signup : {}, ip: ctx.ip });
    return { user: publicUser(user) };
  });

  post('/api/auth/login', async (ctx) => {
    const key = `${ctx.ip}|${String(ctx.body.email || '').toLowerCase()}`;
    limits.login.hit(key);
    const { user, token } = await auth.login(ctx.body, meta(ctx));
    limits.login.reset(key);
    startSession(ctx, token);
    return { user: publicUser(user) };
  });

  post('/api/auth/logout', (ctx) => {
    auth.logout(readCookie(ctx.req, SESSION_COOKIE));
    setCookie(ctx.res, SESSION_COOKIE, '', { maxAgeSec: 0, secure: config.secureCookies });
    return { ok: true };
  });

  post('/api/auth/reset', async (ctx) => {
    limits.code.hit(`reset:${ctx.ip}`);
    await auth.resetPassword(ctx.body);
    return { ok: true };
  });

  // ---------- 账号中心 ----------
  get('/api/me', (ctx) => {
    memberships.syncUser(ctx.user.id);
    return {
      user: publicUser(ctx.user),
      wallets: wallet.listWallets(ctx.user.id),
      licenses: licenses.listForUser(ctx.user.id),
      memberships: memberships.detailFor(ctx.user.id)
    };
  }, USER);

  get('/api/me/invite', (ctx) => {
    const code = growth.inviteCodeOf(ctx.user.id);
    const cfg = growth.referralSettings();
    return {
      code,
      url: inviteUrl(code),
      ...growth.inviteStats(ctx.user.id),
      reward: cfg
    };
  }, USER);

  put('/api/me', (ctx) => {
    const name = String(ctx.body.displayName ?? '').trim().slice(0, 30);
    db.prepare('UPDATE users SET display_name = ? WHERE id = ?').run(name, ctx.user.id);
    return { ok: true };
  }, USER);

  post('/api/me/password', async (ctx) => {
    await auth.changePassword(ctx.user.id, ctx.body, ctx.token);
    audit.log({ actorId: ctx.user.id, action: 'user.password', target: ctx.user.email, ip: ctx.ip });
    return { ok: true };
  }, USER);

  get('/api/me/ledger', (ctx) => ({
    items: wallet.listLedger({ userId: ctx.user.id, appId: ctx.query.app || null, before: ctx.query.before ? id(ctx.query.before) : null })
  }), USER);

  get('/api/me/orders', (ctx) => ({ items: orders.listForUser(ctx.user.id).map(orderOut) }), USER);

  post('/api/me/licenses/:id/devices/:deviceId/unbind', (ctx) => {
    licenses.unbindByUser({ userId: ctx.user.id, licenseId: id(ctx.params.id), deviceId: id(ctx.params.deviceId) });
    audit.log({ actorId: ctx.user.id, action: 'device.unbind', target: ctx.params.deviceId, ip: ctx.ip });
    return { ok: true };
  }, USER);

  get('/api/products', (ctx) => ({ items: products.listActive(ctx.query.app || null).map(publicProduct) }));

  post('/api/orders', async (ctx) => {
    const { order, payUrl, qrCode } = await orders.create({
      userId: ctx.user.id,
      productId: ctx.body.productId,
      planId: ctx.body.planId,
      method: ctx.body.method,
      ...meta(ctx)
    });
    return { order: orderOut(order), payUrl, qrCode };
  }, USER);

  post('/api/orders/:id/pay', async (ctx) => {
    const { order, payUrl, qrCode } = await orders.payAgain({
      userId: ctx.user.id,
      orderId: id(ctx.params.id),
      method: ctx.body.method,
      ...meta(ctx)
    });
    return { order: orderOut(order), payUrl, qrCode };
  }, USER);

  post('/api/orders/:id/sync', async (ctx) => ({ order: orderOut(await orders.sync({ userId: ctx.user.id, orderId: id(ctx.params.id) })) }), USER);

  post('/api/redeem', (ctx) => {
    limits.redeem.hit(`u${ctx.user.id}`);
    const result = redeemOrPromo(ctx.user.id, ctx.body.code);
    audit.log({ actorId: ctx.user.id, action: result.promo ? 'promo.claim' : 'redeem.use', target: result.appId, detail: result, ip: ctx.ip });
    return result;
  }, USER);

  // ---------- 单点登录 ----------
  get('/oauth/authorize', (ctx) => {
    const app = apps.require(String(ctx.query.client_id || ''));
    const redirectUri = String(ctx.query.redirect_uri || '');
    apps.checkRedirect(app, redirectUri);
    const user = auth.userFromToken(readCookie(ctx.req, SESSION_COOKIE));
    if (!user) {
      redirect(ctx.res, `/login?app=${encodeURIComponent(app.name)}&next=${encodeURIComponent(ctx.url.pathname + ctx.url.search)}`);
      return;
    }
    const target = new URL(redirectUri);
    target.searchParams.set('code', apps.issueCode(app, user.id, redirectUri));
    if (ctx.query.state) target.searchParams.set('state', String(ctx.query.state));
    redirect(ctx.res, target.toString());
  });

  post('/oauth/token', (ctx) => {
    const userId = apps.exchangeCode(ctx.app, ctx.body.code, String(ctx.body.redirect_uri || ''));
    const user = db.prepare('SELECT * FROM users WHERE id = ?').get(userId);
    if (!user || user.status !== 'active') throw forbidden('账号已被停用', 'USER_DISABLED');
    wallet.ensureWelcome(user.id, ctx.app);
    memberships.syncUser(user.id);
    return { user: publicUser(user), balance: wallet.balance(user.id, ctx.app.id), membership: memberships.summaryFor(user.id) };
  }, APP);

  // ---------- 应用服务端接口（HTTP Basic：应用 ID + 密钥）----------
  const appUser = (raw) => {
    const user = db.prepare('SELECT * FROM users WHERE id = ?').get(id(raw));
    if (!user) throw notFound('用户不存在', 'USER_NOT_FOUND');
    return user;
  };

  get('/api/apps/v1/users/:id', (ctx) => {
    const user = appUser(ctx.params.id);
    memberships.syncUser(user.id);
    return { user: publicUser(user), balance: wallet.balance(user.id, ctx.app.id), membership: memberships.summaryFor(user.id) };
  }, APP);

  post('/api/apps/v1/wallet/consume', (ctx) => {
    const amount = Number(ctx.body.amount);
    if (!Number.isSafeInteger(amount) || amount < 1) throw badRequest('amount 应为正整数');
    const user = appUser(ctx.body.userId);
    if (user.status !== 'active') throw forbidden('账号已被停用', 'USER_DISABLED');
    memberships.syncUser(user.id);
    return wallet.change({ userId: user.id, appId: ctx.app.id, delta: -amount, type: 'consume', idemKey: ctx.body.idemKey ?? null, note: ctx.body.note || '' });
  }, APP);

  post('/api/apps/v1/wallet/refund', (ctx) => {
    const user = appUser(ctx.body.userId);
    return wallet.refund({ userId: user.id, appId: ctx.app.id, consumeIdemKey: String(ctx.body.idemKey || ''), note: ctx.body.note || '' });
  }, APP);

  post('/api/apps/v1/wallet/grant', (ctx) => {
    const amount = Number(ctx.body.amount);
    if (!Number.isSafeInteger(amount) || amount < 1) throw badRequest('amount 应为正整数');
    const user = appUser(ctx.body.userId);
    return wallet.change({ userId: user.id, appId: ctx.app.id, delta: amount, type: 'grant', idemKey: ctx.body.idemKey ?? null, note: ctx.body.note || '' });
  }, APP);

  get('/api/apps/v1/products', (ctx) => ({ items: products.listActive(ctx.app.id).map(publicProduct) }), APP);

  get('/api/apps/v1/users/:id/ledger', (ctx) => {
    const user = appUser(ctx.params.id);
    return { items: wallet.listLedger({ userId: user.id, appId: ctx.app.id, limit: Number(ctx.query.limit) || 50 }), balance: wallet.balance(user.id, ctx.app.id) };
  }, APP);

  /**
   * 迁移老用户：邮箱不存在就用原密码哈希建号（用户拿原密码直接登录通行证），已存在就沿用；
   * balance 按 idemKey 一次性转入本应用余额。重复调用安全。
   */
  post('/api/apps/v1/users/import', async (ctx) => {
    const email = normalizeEmail(ctx.body.email);
    const hash = String(ctx.body.passwordHash || '');
    if (!/^scrypt\$[A-Za-z0-9+/=]+\$[A-Za-z0-9+/=]+$/.test(hash)) throw badRequest('passwordHash 应为 scrypt$盐$密钥 格式');
    const balance = Number(ctx.body.balance || 0);
    if (!Number.isSafeInteger(balance) || balance < 0) throw badRequest('balance 应为非负整数');
    const idemKey = String(ctx.body.idemKey || '');
    if (balance > 0 && !idemKey) throw badRequest('转入余额时需要 idemKey');
    const createdAt = ctx.body.createdAt && !Number.isNaN(Date.parse(ctx.body.createdAt)) ? new Date(ctx.body.createdAt).toISOString() : nowIso();
    let user = db.prepare('SELECT * FROM users WHERE email = ?').get(email);
    const created = !user;
    if (!user) {
      const r = db.prepare('INSERT INTO users (email, password_hash, display_name, role, created_at) VALUES (?, ?, ?, ?, ?)')
        .run(email, hash, String(ctx.body.displayName || '').trim().slice(0, 30), config.adminEmails.has(email) ? 'admin' : 'user', createdAt);
      user = db.prepare('SELECT * FROM users WHERE id = ?').get(r.lastInsertRowid);
    }
    const w = balance > 0
      ? wallet.change({ userId: user.id, appId: ctx.app.id, delta: balance, type: 'grant', idemKey, note: `从${ctx.app.name}迁移余额` })
      : { balance: wallet.balance(user.id, ctx.app.id) };
    audit.log({ action: 'app.user.import', target: email, detail: { app: ctx.app.id, created, balance }, ip: ctx.ip });
    return { user: publicUser(user), created, balance: w.balance };
  }, APP);

  // ---------- 桌面软件授权 ----------
  get('/api/license/public-key', () => ({ alg: 'Ed25519', kid: licenses.kid, publicKey: licenses.publicKey.toString('base64') }), EXTERNAL);

  const licenseOut = ({ token, license }) => ({
    token,
    license: { key: license.license_key, plan: license.plan, expiresAt: license.expires_at, maxDevices: license.max_devices }
  });

  post('/api/license/activate', (ctx) => {
    limits.license.hit(ctx.ip);
    const out = licenses.activate({ key: ctx.body.key, fingerprint: ctx.body.fingerprint, deviceName: ctx.body.deviceName || '', appId: ctx.body.app || null });
    audit.log({ action: 'license.activate', target: out.license.license_key, detail: { device: String(ctx.body.deviceName || '').slice(0, 60) }, ip: ctx.ip });
    return licenseOut(out);
  }, EXTERNAL);

  post('/api/license/refresh', (ctx) => {
    limits.license.hit(ctx.ip);
    return licenseOut(licenses.refresh({ key: ctx.body.key, fingerprint: ctx.body.fingerprint }));
  }, EXTERNAL);

  post('/api/license/deactivate', (ctx) => {
    limits.license.hit(ctx.ip);
    licenses.deactivate({ key: ctx.body.key, fingerprint: ctx.body.fingerprint });
    return { ok: true };
  }, EXTERNAL);

  post('/api/license/trial', (ctx) => {
    limits.license.hit(ctx.ip);
    return licenses.trial({ appId: String(ctx.body.app || ''), fingerprint: ctx.body.fingerprint });
  }, EXTERNAL);

  // ---------- 会员、渠道（公开） ----------
  get('/api/members/plans', () => {
    const map = appsById();
    return { items: memberships.listActivePlans().map((p) => publicPlan(p, map)) };
  });

  /** 内容导流链接：记来源渠道 30 天，再跳到站内路径（只认站内相对路径） */
  get('/go/:channel', (ctx) => {
    const channel = normalizeChannel(ctx.params.channel);
    if (channel) setCookie(ctx.res, SOURCE_COOKIE, channel, { maxAgeSec: ATTRIBUTION_MAX_AGE_SEC, secure: config.secureCookies });
    redirect(ctx.res, safeLocalPath(ctx.query.to, '/members'));
  });


  // ---------- 运维接口（Bearer 运维令牌） ----------
  get('/api/ops/summary', () => ops.summary(), OPS);

  const opsPromo = (p) => ({ code: p.code, channel: p.channel, uses: p.uses, active: Boolean(p.active) });
  get('/api/ops/promos', () => ({ items: growth.listPromos().map((p) => ({ code: p.code, channel: p.channel, uses: p.uses, active: p.active })) }), OPS);
  post('/api/ops/promos', (ctx) => {
    const { promo, created } = growth.ensurePromo({ code: ctx.body.code, channel: ctx.body.channel, note: ctx.body.note || '' });
    if (created) audit.log({ action: 'ops.promo.create', target: promo.code, detail: { channel: promo.channel }, ip: ctx.ip });
    return { promo: opsPromo(promo) };
  }, OPS);


  // ---------- 支付回调 ----------
  post('/api/payments/alipay/notify', (ctx) => {
    const r = orders.handleAlipayNotify(ctx.body);
    sendText(ctx.res, r.ok ? 200 : 400, r.ok ? 'success' : 'fail');
  }, EXTERNAL);

  get('/api/payments/alipay/return', (ctx) => {
    const no = String(ctx.query.out_trade_no || '');
    const q = new URLSearchParams({ payment: 'check' });
    if (/^[A-Za-z0-9]{1,40}$/.test(no)) q.set('order', no);
    redirect(ctx.res, `/?${q}#orders`);
  }, EXTERNAL);

  post('/api/payments/wxpay/notify', (ctx) => {
    const r = orders.handleWxpayNotify(ctx.req.headers, ctx.rawBody || '');
    sendJson(ctx.res, r.ok ? 200 : 400, r.ok ? { code: 'SUCCESS', message: '成功' } : { code: 'FAIL', message: '验签或处理失败' });
  }, EXTERNAL);

  // ---------- 后台 ----------
  const act = (ctx, action, target, detail = {}) => audit.log({ actorId: ctx.user.id, action, target, detail, ip: ctx.ip });
  const resolveAdminUser = (ctx) => {
    if (ctx.params.id) return appUser(ctx.params.id);
    if (ctx.body.userId !== undefined && ctx.body.userId !== null && ctx.body.userId !== '') return appUser(ctx.body.userId);
    const user = auth.findByEmail(ctx.body.email);
    if (!user) throw notFound('没有这个邮箱的用户，请让对方先注册', 'USER_NOT_FOUND');
    return user;
  };
  const adminRecharge = (ctx, user) => {
    if (ctx.body.productId !== undefined && ctx.body.productId !== null && ctx.body.productId !== '') {
      const o = orders.createManual({ userId: user.id, productId: ctx.body.productId, note: ctx.body.note });
      act(ctx, 'admin.order.manual', o.order_no, { userId: user.id, email: user.email, productId: o.product_id, name: o.name, note: o.note });
      return {
        kind: o.kind,
        order: orderOut(o),
        appId: o.app_id,
        appName: o.app_name,
        points: o.points,
        balance: o.kind === 'points' ? wallet.balance(user.id, o.app_id) : undefined,
        user: publicUser(user)
      };
    }
    const app = apps.get(String(ctx.body.appId || ''));
    if (!app) throw badRequest('请选择应用');
    if (app.kind !== 'web') throw badRequest('只有网站类应用可以充值点数');
    const points = Number(ctx.body.points);
    if (!Number.isSafeInteger(points) || points < 1 || points > 10_000_000) throw badRequest('充值点数应为正整数');
    const note = String(ctx.body.note || '').trim().slice(0, 150);
    const r = wallet.change({ userId: user.id, appId: app.id, delta: points, type: 'recharge', note: note ? `管理员充值：${note}` : '管理员手动充值' });
    act(ctx, 'admin.wallet.recharge', user.id, { email: user.email, appId: app.id, points, note });
    return { kind: 'points', appId: app.id, appName: app.name, pointsName: app.points_name, points, ...r, user: publicUser(user) };
  };
  const adminUseRedeem = (ctx, user) => {
    const result = redeem.redeem({ userId: user.id, code: ctx.body.code, note: '管理员代兑换' });
    act(ctx, 'admin.redeem.use', result.appId, { userId: user.id, email: user.email, ...result });
    return { ...result, user: publicUser(user) };
  };

  get('/api/admin/summary', () => admin.summary(), ADMIN);

  get('/api/admin/users', (ctx) => ({ items: admin.listUsers({ q: ctx.query.q || '', before: ctx.query.before ? id(ctx.query.before) : null }) }), ADMIN);
  get('/api/admin/users/:id', (ctx) => {
    const userId = id(ctx.params.id);
    const d = admin.userDetail(userId);
    const u = db.prepare('SELECT u.signup_source, u.referred_by, r.email AS referrer FROM users u LEFT JOIN users r ON r.id = u.referred_by WHERE u.id = ?').get(userId);
    return {
      ...d,
      memberships: memberships.detailFor(userId),
      membershipLogs: memberships.logsFor(userId, 30),
      signupSource: u.signup_source,
      referrer: u.referrer || null,
      invite: growth.inviteStats(userId)
    };
  }, ADMIN);
  post('/api/admin/users/:id/membership', (ctx) => {
    const user = appUser(ctx.params.id);
    const days = Number(ctx.body.days);
    const note = String(ctx.body.note || '').trim().slice(0, 150);
    const m = memberships.extend({ userId: user.id, planId: Number(ctx.body.planId), days, source: `admin:${ctx.user.id}`, note: note ? `管理员：${note}` : '管理员调整' });
    act(ctx, 'admin.membership.adjust', user.id, { email: user.email, planId: m.plan_id, days, note, expiresAt: m.expires_at });
    return { memberships: memberships.detailFor(user.id) };
  }, ADMIN);
  post('/api/admin/users/:id/status', (ctx) => {
    const userId = id(ctx.params.id);
    if (userId === ctx.user.id) throw badRequest('不能停用自己');
    admin.setUserStatus(userId, ctx.body.status);
    act(ctx, 'admin.user.status', userId, { status: ctx.body.status });
    return { ok: true };
  }, ADMIN);
  post('/api/admin/users/:id/password', async (ctx) => {
    const userId = id(ctx.params.id);
    appUser(userId);
    await auth.setPassword(userId, ctx.body.password);
    act(ctx, 'admin.user.password', userId);
    return { ok: true };
  }, ADMIN);
  post('/api/admin/users/:id/wallet', (ctx) => {
    const userId = id(ctx.params.id);
    const delta = Number(ctx.body.delta);
    if (!apps.get(String(ctx.body.appId || ''))) throw badRequest('请选择应用');
    const note = String(ctx.body.note || '').trim();
    if (!note) throw badRequest('请填写调整原因');
    const r = wallet.change({ userId, appId: ctx.body.appId, delta, type: 'adjust', note: `管理员：${note}` });
    act(ctx, 'admin.wallet.adjust', userId, { appId: ctx.body.appId, delta, note });
    return r;
  }, ADMIN);
  post('/api/admin/users/:id/recharge', (ctx) => adminRecharge(ctx, resolveAdminUser(ctx)), ADMIN);
  post('/api/admin/recharge', (ctx) => adminRecharge(ctx, resolveAdminUser(ctx)), ADMIN);
  post('/api/admin/users/:id/redeem', (ctx) => adminUseRedeem(ctx, resolveAdminUser(ctx)), ADMIN);
  post('/api/admin/redeem/use', (ctx) => adminUseRedeem(ctx, resolveAdminUser(ctx)), ADMIN);

  get('/api/admin/orders', (ctx) => ({
    items: orders.listAll({ status: ctx.query.status || '', appId: ctx.query.app || '', q: ctx.query.q || '', before: ctx.query.before ? id(ctx.query.before) : null }).map(orderOut)
  }), ADMIN);
  post('/api/admin/orders/:id/mark-paid', (ctx) => {
    const o = orders.markPaid(id(ctx.params.id), ctx.body.note);
    act(ctx, 'admin.order.markPaid', o.order_no, { note: ctx.body.note || '' });
    return { order: orderOut(o) };
  }, ADMIN);
  post('/api/admin/orders/:id/cancel', (ctx) => {
    const o = orders.cancel(id(ctx.params.id));
    act(ctx, 'admin.order.cancel', o.order_no);
    return { order: orderOut(o) };
  }, ADMIN);
  post('/api/admin/orders/:id/sync', async (ctx) => ({ order: orderOut(await orders.sync({ userId: null, orderId: id(ctx.params.id) })) }), ADMIN);

  get('/api/admin/products', () => ({ items: products.listAll().map(publicProduct) }), ADMIN);
  post('/api/admin/products', (ctx) => {
    const p = products.create(ctx.body);
    act(ctx, 'admin.product.create', p.id, publicProduct(p));
    return { product: publicProduct(p) };
  }, ADMIN);
  put('/api/admin/products/:id', (ctx) => {
    const p = products.update(id(ctx.params.id), ctx.body);
    act(ctx, 'admin.product.update', p.id, publicProduct(p));
    return { product: publicProduct(p) };
  }, ADMIN);
  del('/api/admin/products/:id', (ctx) => {
    const p = products.remove(id(ctx.params.id));
    act(ctx, 'admin.product.delete', p.id, publicProduct(p));
  }, ADMIN);

  get('/api/admin/redeem/batches', () => ({ items: redeem.listBatches() }), ADMIN);
  post('/api/admin/redeem/batches', (ctx) => {
    const r = redeem.createBatch(ctx.body, ctx.user.id);
    act(ctx, 'admin.redeem.create', r.batchNo, { appId: ctx.body.appId, kind: ctx.body.kind, count: r.codes.length });
    return r;
  }, ADMIN);
  get('/api/admin/redeem/batches/:id/codes', (ctx) => ({ items: redeem.listCodes(id(ctx.params.id)) }), ADMIN);
  post('/api/admin/redeem/batches/:id/void', (ctx) => {
    const n = redeem.voidBatch(id(ctx.params.id));
    act(ctx, 'admin.redeem.voidBatch', ctx.params.id, { count: n });
    return { voided: n };
  }, ADMIN);
  post('/api/admin/redeem/codes/:id/void', (ctx) => {
    redeem.voidCode(id(ctx.params.id));
    act(ctx, 'admin.redeem.voidCode', ctx.params.id);
    return { ok: true };
  }, ADMIN);

  get('/api/admin/licenses', (ctx) => ({
    items: admin.listLicenses({ q: ctx.query.q || '', appId: ctx.query.app || '', before: ctx.query.before ? id(ctx.query.before) : null })
  }), ADMIN);
  post('/api/admin/licenses', (ctx) => {
    const user = auth.findByEmail(ctx.body.email);
    if (!user) throw notFound('没有这个邮箱的用户，请让对方先注册');
    if (!apps.get(String(ctx.body.appId || ''))) throw badRequest('请选择应用');
    const days = ctx.body.durationDays === '' || ctx.body.durationDays == null ? null : Number(ctx.body.durationDays);
    if (days !== null && (!Number.isInteger(days) || days < 1)) throw badRequest('天数应为正整数，留空表示永久');
    const devices = Number(ctx.body.maxDevices || 1);
    if (!Number.isInteger(devices) || devices < 1 || devices > 20) throw badRequest('设备数应为 1-20');
    const plan = String(ctx.body.plan || '').trim().slice(0, 30);
    if (!plan) throw badRequest('请填写套餐名');
    const lic = licenses.grant({ userId: user.id, appId: ctx.body.appId, plan, durationDays: days, maxDevices: devices, source: `admin:${ctx.user.id}` });
    act(ctx, 'admin.license.grant', lic.license_key, { email: user.email, plan, days, devices });
    return { license: publicLicense(lic) };
  }, ADMIN);
  put('/api/admin/licenses/:id', (ctx) => {
    const lic = licenses.update(id(ctx.params.id), ctx.body);
    act(ctx, 'admin.license.update', lic.license_key, ctx.body);
    return { license: publicLicense(lic) };
  }, ADMIN);
  post('/api/admin/licenses/:id/status', (ctx) => {
    licenses.setStatus(id(ctx.params.id), ctx.body.status);
    act(ctx, 'admin.license.status', ctx.params.id, { status: ctx.body.status });
    return { ok: true };
  }, ADMIN);
  post('/api/admin/devices/:id/unbind', (ctx) => {
    licenses.unbindByAdmin(id(ctx.params.id));
    act(ctx, 'admin.device.unbind', ctx.params.id);
    return { ok: true };
  }, ADMIN);

  get('/api/admin/apps', () => ({ items: apps.list().map(publicApp) }), ADMIN);
  post('/api/admin/apps', (ctx) => {
    const { app, secret } = apps.create(ctx.body);
    act(ctx, 'admin.app.create', app.id);
    return { app: publicApp(app), secret };
  }, ADMIN);
  put('/api/admin/apps/:id', (ctx) => {
    const app = apps.update(ctx.params.id, ctx.body);
    act(ctx, 'admin.app.update', app.id, ctx.body);
    return { app: publicApp(app) };
  }, ADMIN);
  post('/api/admin/apps/:id/reset-secret', (ctx) => {
    const secret = apps.resetSecret(ctx.params.id);
    act(ctx, 'admin.app.resetSecret', ctx.params.id);
    return { secret };
  }, ADMIN);

  get('/api/admin/settings', () => ({ alipay: alipay.adminSettings(), wxpay: wxpay.adminSettings(), smtp: mailer.publicSettings(), shop: shopSettings(), ops: ops.tokenInfo() }), ADMIN);
  put('/api/admin/settings/alipay', (ctx) => {
    alipay.saveSettings(ctx.body);
    act(ctx, 'admin.settings.alipay', '', { enabled: Boolean(ctx.body.enabled), product: ctx.body.product, keyChanged: Boolean(ctx.body.privateKey) });
    return { alipay: alipay.adminSettings() };
  }, ADMIN);
  post('/api/admin/settings/alipay/test', () => alipay.test(), ADMIN);
  put('/api/admin/settings/wxpay', (ctx) => {
    wxpay.saveSettings(ctx.body);
    act(ctx, 'admin.settings.wxpay', '', { enabled: Boolean(ctx.body.enabled), product: ctx.body.product, keyChanged: Boolean(ctx.body.privateKey || ctx.body.apiV3Key) });
    return { wxpay: wxpay.adminSettings() };
  }, ADMIN);
  post('/api/admin/settings/wxpay/test', () => wxpay.test(), ADMIN);
  put('/api/admin/settings/smtp', (ctx) => {
    mailer.saveSettings(ctx.body);
    act(ctx, 'admin.settings.smtp', '', { host: ctx.body.host, passChanged: Boolean(ctx.body.pass) });
    return { smtp: mailer.publicSettings() };
  }, ADMIN);
  post('/api/admin/settings/smtp/test', async (ctx) => {
    await mailer.send({ to: ctx.user.email, subject: `${config.siteName} 测试邮件`, text: '收到这封邮件，说明发信设置没问题。' });
    return { ok: true, to: ctx.user.email };
  }, ADMIN);
  put('/api/admin/settings/shop', (ctx) => {
    const buyUrl = String(ctx.body.buyUrl || '').trim();
    if (buyUrl && !/^https?:\/\//.test(buyUrl)) throw badRequest('购买链接应以 http(s):// 开头');
    settings.set('shop', { buyUrl, notice: String(ctx.body.notice || '').trim().slice(0, 300) });
    act(ctx, 'admin.settings.shop', '');
    return { shop: shopSettings() };
  }, ADMIN);

  // ---------- 后台：会员、邀请、口令、渠道、运维令牌 ----------
  get('/api/admin/member-plans', () => {
    const map = appsById();
    const count = db.prepare('SELECT COUNT(*) AS n FROM memberships WHERE plan_id = ? AND expires_at > ?');
    return { items: memberships.listPlans().map((p) => ({ ...publicPlan(p, map), activeMembers: count.get(p.id, nowIso()).n })) };
  }, ADMIN);
  post('/api/admin/member-plans', (ctx) => {
    const p = memberships.createPlan(ctx.body);
    act(ctx, 'admin.memberPlan.create', p.id, publicPlan(p));
    return { plan: publicPlan(p, appsById()) };
  }, ADMIN);
  put('/api/admin/member-plans/:id', (ctx) => {
    const p = memberships.updatePlan(id(ctx.params.id), ctx.body);
    act(ctx, 'admin.memberPlan.update', p.id, publicPlan(p));
    return { plan: publicPlan(p, appsById()) };
  }, ADMIN);

  get('/api/admin/growth-settings', () => ({ referral: growth.referralSettings(), promoDefaults: growth.promoDefaults() }), ADMIN);
  put('/api/admin/settings/referral', (ctx) => {
    const v = growth.saveReferralSettings(ctx.body);
    act(ctx, 'admin.settings.referral', '', v);
    return { referral: v };
  }, ADMIN);
  put('/api/admin/settings/promo-defaults', (ctx) => {
    const v = growth.savePromoDefaults(ctx.body);
    act(ctx, 'admin.settings.promoDefaults', '', v);
    return { promoDefaults: v };
  }, ADMIN);

  get('/api/admin/promos', () => ({ items: growth.listPromos() }), ADMIN);
  post('/api/admin/promos', (ctx) => {
    const p = publicPromo(growth.createPromo(ctx.body));
    act(ctx, 'admin.promo.create', p.code, p);
    return { promo: p };
  }, ADMIN);
  put('/api/admin/promos/:id', (ctx) => {
    const p = publicPromo(growth.updatePromo(id(ctx.params.id), ctx.body));
    act(ctx, 'admin.promo.update', p.code, p);
    return { promo: p };
  }, ADMIN);
  del('/api/admin/promos', (ctx) => {
    const n = growth.deleteAllPromos();
    act(ctx, 'admin.promo.delete_all', '', { count: n });
    return { ok: true, deleted: n };
  }, ADMIN);
  del('/api/admin/promos/:id', (ctx) => {
    const p = growth.deletePromo(id(ctx.params.id));
    act(ctx, 'admin.promo.delete', p.code);
    return { ok: true };
  }, ADMIN);

  get('/api/admin/channels', () => ({ items: growth.channelStats() }), ADMIN);


  post('/api/admin/settings/ops-token', (ctx) => {
    const token = ops.resetToken();
    act(ctx, 'admin.settings.opsToken', '', { action: 'reset' });
    return { token, ops: ops.tokenInfo() };
  }, ADMIN);
  del('/api/admin/settings/ops-token', (ctx) => {
    ops.revokeToken();
    act(ctx, 'admin.settings.opsToken', '', { action: 'revoke' });
    return { ops: ops.tokenInfo() };
  }, ADMIN);

  get('/api/admin/audit', (ctx) => ({ items: audit.list({ before: ctx.query.before ? id(ctx.query.before) : null }) }), ADMIN);

  // ---------- 分发 ----------
  function checkOrigin(req) {
    const origin = req.headers.origin;
    if (origin) {
      if (origin !== config.appOrigin) throw forbidden('请求来源不允许', 'ORIGIN_FORBIDDEN');
      return;
    }
    if (req.headers['sec-fetch-site'] === 'cross-site') throw forbidden('请求来源不允许', 'ORIGIN_FORBIDDEN');
  }

  async function handle(req, res) {
    securityHeaders(res);
    const url = new URL(req.url, 'http://localhost');
    const ctx = { req, res, url, params: {}, query: Object.fromEntries(url.searchParams), body: {}, rawBody: '', ip: clientIp(req, config.trustProxy) };
    try {
      // 邀请链接 /login?ref=…、/members?ref=…：记 30 天，注册时归到邀请人
      if ((req.method === 'GET' || req.method === 'HEAD') && !url.pathname.startsWith('/api/')) {
        const ref = normalizeInviteCode(url.searchParams.get('ref'));
        if (ref) setCookie(res, REF_COOKIE, ref, { maxAgeSec: ATTRIBUTION_MAX_AGE_SEC, secure: config.secureCookies });
      }
      const found = router.match(req.method, url.pathname);
      if (!found) {
        if (req.method === 'GET' || req.method === 'HEAD') {
          if (!url.pathname.startsWith('/api/') && serveStatic(req, res, PUBLIC_DIR, url.pathname, url.search)) return;
        }
        throw notFound(url.pathname.startsWith('/api/') ? '接口不存在' : '页面不存在');
      }
      if (found.methodNotAllowed) throw new AppError(405, 'METHOD_NOT_ALLOWED', '请求方法不对');
      const { route, params } = found;
      ctx.params = params;
      if (!['GET', 'HEAD'].includes(req.method)) {
        if (!route.opts.external) checkOrigin(req);
        ctx.rawBody = await readRawBody(req);
        ctx.body = parseBody(ctx.rawBody, req.headers['content-type']);
      }
      if (route.opts.auth === 'user' || route.opts.auth === 'admin') {
        ctx.token = readCookie(req, SESSION_COOKIE);
        ctx.user = auth.userFromToken(ctx.token);
        if (!ctx.user) throw unauthorized();
        if (route.opts.auth === 'admin' && ctx.user.role !== 'admin') throw forbidden('需要管理员权限');
      } else if (route.opts.auth === 'app') {
        ctx.app = apps.authenticate(req.headers.authorization);
      } else if (route.opts.auth === 'ops') {
        ops.authenticate(req.headers.authorization);
      }
      const result = await route.handler(ctx);
      if (!res.headersSent && !res.writableEnded) sendJson(res, 200, result ?? { ok: true });
    } catch (err) {
      if (res.headersSent) {
        res.destroy();
        return;
      }
      if (err instanceof AppError) {
        sendJson(res, err.status, { error: { code: err.code, message: err.message, ...(err.extra || {}) } });
        return;
      }
      logger.error(JSON.stringify({ event: 'request_failed', method: req.method, path: url.pathname, message: err.message, stack: err.stack }));
      sendJson(res, 500, { error: { code: 'INTERNAL', message: '服务器出错了，请稍后再试' } });
    }
  }

  return { handle, services: { auth, apps, wallet, licenses, products, orders, redeem, settings, alipay, wxpay, mailer, audit, memberships, growth, ops } };
}
