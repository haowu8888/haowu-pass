import { api, confirmAction, copy, dataTable, dt, duration, h, inviteRuleText, money, mount, openForm, pointsText, run, toast } from './ui.js';
import { startPay } from './pay.js';

const root = document.getElementById('app');
const STATUS = {
  pending: ['待付款', 'warn'], paid: ['已完成', 'ok'], expired: ['已过期', ''], cancelled: ['已取消', '']
};
const LEDGER_TYPE = {
  welcome: '新用户赠送', grant: '赠送', recharge: '充值', redeem: '兑换码', consume: '使用', refund: '退回', adjust: '调整'
};

let state = { config: null, me: null, products: [], orders: [], plans: [], invite: null };

async function load() {
  const [config, me, products, orders, plans, invite] = await Promise.all([
    api('GET', '/api/config'),
    api('GET', '/api/me'),
    api('GET', '/api/products'),
    api('GET', '/api/me/orders'),
    api('GET', '/api/members/plans'),
    api('GET', '/api/me/invite')
  ]);
  state = { config, me, products: products.items, orders: orders.items, plans: plans.items, invite };
}

function render() {
  const { me, config } = state;
  document.querySelectorAll('.site-name').forEach((el) => { el.textContent = config.siteName; });
  const who = document.getElementById('who');
  const name = me.user.displayName || me.user.email.split('@')[0];
  who.title = me.user.email;
  mount(who, h('span', { class: 'avatar', 'aria-hidden': 'true' }, [...name][0].toUpperCase()), h('span', { class: 'name' }, name));
  document.getElementById('admin-link').hidden = me.user.role !== 'admin';

  const primary = [overviewSection(), quickRow(), shopSection()];
  const secondary = [inviteSection(), licensesSection(), ordersSection(), accountSection()];
  mount(root, h('div', { class: 'acct' }, sideNav(), h('div', { class: 'acct-main' }, primary, secondary)));
  watchSections();
}

// ---------- 侧边导航（窄屏变成顶部横向滑动的标签） ----------
function sideNav() {
  const { me, orders } = state;
  const pending = orders.filter((o) => o.status === 'pending').length;
  const link = (id, label, count, tone = '') => h('a', { href: `#${id}`, dataset: { target: id } }, label,
    count ? h('span', { class: `count ${tone}` }, count) : null);
  const hasMembership = me.memberships.some((m) => m.active) || state.plans.length > 0;
  return h('nav', { class: 'acct-nav', 'aria-label': '账号中心' },
    h('span', { class: 'nav-title' }, '账号中心'),
    link('overview', '概览'),
    link('redeem', '兑换码 / 口令'),
    state.products.length > 0 && link('shop', '购买'),
    hasMembership && link('membership', '通用会员'),
    h('span', { class: 'nav-sep', 'aria-hidden': 'true' }),
    state.invite && link('invite', '邀请好友'),
    me.licenses.length > 0 && link('licenses', '我的授权', me.licenses.length),
    orders.length > 0 && link('orders', '订单', pending || null, 'warn'),
    link('account', '账号设置'));
}

let spy = null;
function watchSections() {
  spy?.disconnect();
  const nav = root.querySelector('.acct-nav');
  const links = [...nav.querySelectorAll('a[data-target]')];
  const setCurrent = (id) => {
    links.forEach((a) => {
      if (a.dataset.target === id) {
        a.setAttribute('aria-current', 'true');
        // 窄屏横向标签：把当前项滑进可见区，不动页面纵向滚动
        if (nav.scrollWidth > nav.clientWidth) nav.scrollTo({ left: a.offsetLeft - 16, behavior: 'smooth' });
      } else a.removeAttribute('aria-current');
    });
  };
  const visible = new Map();
  let lockUntil = 0;
  spy = new IntersectionObserver((entries) => {
    for (const e of entries) visible.set(e.target.id, e.isIntersecting ? e.boundingClientRect.top : null);
    if (Date.now() < lockUntil) return;
    const shown = links.map((a) => a.dataset.target).filter((id) => visible.get(id) != null);
    if (shown.length) setCurrent(shown[0]);
  }, { rootMargin: '-120px 0px -55% 0px' });
  // 点了导航就以点的为准（页面底部的短分区滚不到判定线）
  links.forEach((a) => a.addEventListener('click', () => {
    lockUntil = Date.now() + 1000;
    setCurrent(a.dataset.target);
  }));
  links.forEach((a) => {
    const el = document.getElementById(a.dataset.target);
    if (el) spy.observe(el);
  });
  setCurrent('overview');
}

// ---------- 顶部概览：问候、状态、各站余额 ----------
function greeting() {
  const hour = new Date().getHours();
  if (hour < 5) return '夜深了';
  if (hour < 11) return '早上好';
  if (hour < 13) return '中午好';
  if (hour < 18) return '下午好';
  return '晚上好';
}

function overviewSection() {
  const { me, orders } = state;
  const name = me.user.displayName || me.user.email.split('@')[0];
  const active = me.memberships.filter((m) => m.active);
  const pending = orders.filter((o) => o.status === 'pending').length;
  const chip = (href, tone, ...text) => h('a', { class: 'chip', href }, h('span', { class: `dot ${tone}` }), ...text);
  return h('section', { class: 'section', id: 'overview' },
    h('div', { class: 'hello' },
      h('div', {}, h('h1', {}, `${greeting()}，${name}`), h('p', {}, me.user.email)),
      h('div', { class: 'chips' },
        active.length
          ? chip('#membership', 'ok', `会员中 · ${active.map((m) => m.name).join('、')}`)
          : state.plans.length > 0 && chip('/members', '', '未开通会员'),
        me.licenses.length > 0 && chip('#licenses', 'brand', `授权 ${me.licenses.length} 个`),
        pending > 0 && chip('#orders', 'warn', `待付款 ${pending} 单`))),
    walletsBlock());
}

function walletsBlock() {
  const { wallets } = state.me;
  if (!wallets.length) {
    return h('div', { class: 'empty-box', id: 'wallets' },
      h('strong', {}, '还没有余额'),
      h('span', {}, '兑换口令、兑换码或购买点数后，各网站的余额会显示在这里。'));
  }
  return h('div', { class: 'wallets', id: 'wallets' }, wallets.map((w) => h('article', { class: 'wallet' },
    h('div', { class: 'body' },
      h('div', { class: 'app' }, h('span', { class: 'mono-mark', 'aria-hidden': 'true' }, [...w.appName][0]), h('strong', {}, w.appName)),
      h('div', { class: 'amount' }, w.balance, h('span', { class: 'unit' }, w.pointsName)),
      w.intro && h('p', { class: 'app-intro' }, w.intro)),
    h('div', { class: 'foot' },
      useLink(w, 'btn small primary go'),
      h('button', { class: 'btn small ghost', type: 'button', onclick: () => showLedger(w) }, '明细'),
      hasProducts(w.appId, 'points') && h('a', { class: 'btn small ghost', href: '#shop' }, '充值')))));
}

// 兑换框和会员卡并排：最常用的两件事放在第一屏
function quickRow() {
  const cells = [redeemSection(), membershipSection()].filter(Boolean);
  return h('div', { class: `duo${cells.length === 1 ? ' single' : ''}` }, cells);
}

// ---------- 通用会员 ----------
const grantText = (g) => `${g.appName} ${g.points} ${g.pointsName}`;

function membershipSection() {
  const active = state.me.memberships.filter((m) => m.active);
  if (!active.length && !state.plans.length) return null;
  if (!active.length) {
    const cheapest = [...state.plans].sort((a, b) => a.priceCents - b.priceCents)[0];
    return h('section', { class: 'section', id: 'membership' },
      h('div', { class: 'pass-card empty-pass' },
        h('div', { class: 'top' }, h('span', {}, 'HAOWU 通用会员'), cheapest && h('span', {}, `${money(cheapest.priceCents)} 起`)),
        h('h3', {}, '一张会员，旗下网站都能用'),
        h('p', {}, '每 30 天自动发各应用的点数，可以同时开几个套餐，权益叠加。'),
        h('div', { class: 'row' }, h('a', { class: 'btn primary', href: '/members' }, '开通会员'), h('a', { class: 'btn ghost', href: '/members#plans' }, '看看套餐'))));
  }
  return h('section', { class: 'section', id: 'membership' },
    h('div', { class: 'pass-stack' }, active.map((m, i) => {
      const soon = new Date(m.expiresAt) - Date.now() < 7 * 86400_000;
      return h('div', { class: 'pass-card' },
        h('div', { class: 'top' }, h('span', {}, 'MEMBER PASS · 通用会员'), h('span', { class: `pill ${soon ? 'warn' : ''}` }, soon ? '快到期' : '会员中')),
        h('h3', {}, m.name),
        h('div', { class: 'meta' },
          h('span', {}, '到期 ', h('strong', {}, dt(m.expiresAt, false))),
          m.nextGrantAt && h('span', {}, '下一期 ', h('strong', {}, dt(m.nextGrantAt)))),
        m.grants.length > 0 && h('div', { class: 'grants' }, h('span', {}, '每 30 天'), m.grants.map((g) => h('span', {}, grantText(g)))),
        i === active.length - 1 && h('div', { class: 'row' }, h('a', { class: 'btn small primary', href: '/members' }, '续费 / 换套餐')));
    })));
}

// 点数在各自的网站里用，账号中心只管余额：给每个应用一个「去使用」
function useLink(w, cls) {
  return w.siteUrl && h('a', { class: cls, href: w.siteUrl, target: '_blank', rel: 'noopener' }, `去${w.appName}使用 →`);
}

/** 兑换、领口令之后告诉用户点数能拿去哪用 */
function showWhereToUse(title, message, wallets) {
  const dialog = h('dialog', { class: 'dialog' },
    h('h2', {}, title),
    h('p', {}, message),
    wallets.map((w) => h('div', { class: 'use-row' },
      h('div', {}, h('strong', {}, w.appName), h('span', { class: 'muted small' }, ` 余额 ${w.balance} ${w.pointsName}`),
        w.intro && h('div', { class: 'muted small' }, w.intro)),
      useLink(w, 'btn small primary'))),
    h('div', { class: 'actions' }, h('button', { class: 'btn', type: 'button', onclick: () => dialog.close() }, '知道了')));
  dialog.addEventListener('close', () => dialog.remove());
  document.body.append(dialog);
  dialog.showModal();
}

const hasProducts = (appId, kind) => state.products.some((p) => p.appId === appId && p.kind === kind);

async function showLedger(w) {
  const { items } = await api('GET', `/api/me/ledger?app=${encodeURIComponent(w.appId)}`);
  const dialog = h('dialog', { class: 'dialog mid' },
    h('h2', {}, `${w.appName} · ${w.pointsName}明细`),
    h('p', { class: 'muted' }, `当前余额 ${w.balance} ${w.pointsName}`),
    items.length
      ? dataTable(['时间', '类型', '变动', '余额'], items.map((l) => h('tr', {},
        h('td', { class: 'num' }, dt(l.createdAt)),
        h('td', {}, LEDGER_TYPE[l.type] || l.type, l.note && h('div', { class: 'muted small' }, l.note)),
        h('td', { class: 'num' }, l.delta > 0 ? `+${l.delta}` : l.delta),
        h('td', { class: 'num' }, l.balanceAfter))))
      : h('p', { class: 'empty' }, '还没有记录'),
    h('div', { class: 'actions' }, h('button', { class: 'btn primary', type: 'button', onclick: () => dialog.close() }, '关闭')));
  dialog.addEventListener('close', () => dialog.remove());
  document.body.append(dialog);
  dialog.showModal();
}

function licensesSection() {
  const { licenses } = state.me;
  if (!licenses.length) return null;
  return h('section', { class: 'section', id: 'licenses' },
    h('div', { class: 'section-head' }, h('h2', {}, '我的授权'), h('span', { class: 'sub' }, '在软件设置页粘贴授权码即可激活；换电脑时可以在这里解绑旧电脑。')),
    h('div', { class: 'grid wide' }, licenses.map(licenseCard)));
}

function licenseState(l) {
  if (l.status !== 'active') return ['已停用', 'bad'];
  if (l.expiresAt && new Date(l.expiresAt) <= new Date()) return ['已到期', 'bad'];
  if (l.expiresAt && new Date(l.expiresAt) - Date.now() < 15 * 86400_000) return ['快到期', 'warn'];
  return ['有效', 'ok'];
}

function licenseCard(l) {
  const [label, tone] = licenseState(l);
  const active = l.devices.filter((d) => d.status === 'active');
  return h('div', { class: 'card license' },
    h('div', { class: 'section-head' },
      h('h3', {}, `${l.appName} · ${l.plan}`),
      h('span', { class: `pill ${tone}` }, label)),
    h('div', { class: 'key-row' },
      h('span', { class: 'key' }, l.key),
      h('button', { class: 'btn small', type: 'button', onclick: () => copy(l.key) }, '复制')),
    h('dl', { class: 'kv' },
      h('dt', {}, '到期'), h('dd', {}, l.expiresAt ? dt(l.expiresAt, false) : '永久'),
      h('dt', {}, '电脑'), h('dd', {}, `已绑定 ${active.length} / ${l.maxDevices} 台`)),
    active.length > 0 && h('div', { class: 'devices' }, active.map((d) => h('div', { class: 'device' },
      h('span', { class: 'name' }, d.name || '未命名电脑'),
      h('span', { class: 'muted small' }, `最近在线 ${dt(d.lastSeenAt)}`),
      h('button', {
        class: 'btn small danger', type: 'button',
        onclick: async (e) => {
          const btn = e.currentTarget;
          const ok = await confirmAction({
            title: '解绑这台电脑？',
            message: `解绑后「${d.name || '这台电脑'}」上的软件会在下次联网时退出授权，空出的名额可以给别的电脑用。30 天内最多解绑 3 次。`,
            confirmText: '解绑', danger: true
          });
          if (!ok) return;
          await run(btn, async () => {
            await api('POST', `/api/me/licenses/${l.id}/devices/${d.id}/unbind`, {});
            toast('已解绑');
            await refresh();
          });
        }
      }, '解绑')))));
}

function shopSection() {
  const { products, config } = state;
  if (!products.length) return null;
  const pay = config.payment;
  const byApp = new Map();
  for (const p of products) {
    if (!byApp.has(p.appId)) byApp.set(p.appId, { name: p.appName, items: [] });
    byApp.get(p.appId).items.push(p);
  }
  return h('section', { class: 'section', id: 'shop' },
    h('div', { class: 'section-head' }, h('h2', {}, '购买'),
      h('span', { class: 'sub' }, pay.enabled ? '付款后立刻到账：点数进对应网站的余额，授权码出现在「我的授权」。' : '在线支付暂未开通，可以买兑换码后在上面的兑换框兑换。')),
    !pay.enabled && h('p', { class: 'notice' },
      '在线支付暂未开通，请购买兑换码后兑换。',
      config.shop.buyUrl && h('a', { href: config.shop.buyUrl, target: '_blank', rel: 'noopener' }, ' 去购买兑换码 →')),
    h('div', { class: 'shop-groups' }, [...byApp.values()].map((group) => h('div', { class: 'card shop-card' },
      h('div', { class: 'group-head' }, h('span', { class: 'mono-mark', 'aria-hidden': 'true' }, [...group.name][0]), h('strong', {}, group.name)),
      h('ul', { class: 'price-list' }, group.items.map((p) => h('li', { class: 'product' },
        h('div', { class: 'info' },
          h('h3', {}, p.name),
          h('span', { class: 'what' }, productDesc(p)),
          p.description && h('span', { class: 'desc' }, p.description)),
        h('div', { class: 'buy' },
          h('span', { class: 'price' }, h('small', {}, '¥'), (p.priceCents / 100).toFixed(2)),
          pay.enabled && h('button', { class: 'btn small primary', type: 'button', onclick: (e) => buy(e.currentTarget, p) }, '购买')))))))));
}

function productDesc(p) {
  if (p.kind === 'points') return `${p.points} ${pointsNameOf(p.appId)}`;
  return `${p.plan} · ${duration(p.durationDays)} · 最多 ${p.maxDevices} 台电脑`;
}

const pointsNameOf = (appId) => state.me.wallets.find((w) => w.appId === appId)?.pointsName || '积分';

const payMethods = () => state.config.payment.methods;

async function buy(button, p) {
  await startPay({
    button,
    methods: payMethods(),
    title: `购买 ${p.appName} · ${p.name}（${money(p.priceCents)}）`,
    create: (method) => api('POST', '/api/orders', { productId: p.id, method }),
    onCreated: refresh,
    onPaid: refresh
  });
}

function redeemSection() {
  const input = h('input', { id: 'redeem-code', placeholder: '输入兑换码或口令', autocomplete: 'off', class: 'mono', 'aria-label': '兑换码或口令' });
  const submit = h('button', { class: 'btn primary', type: 'submit' }, '兑换');
  return h('section', { class: 'section', id: 'redeem' },
    h('div', { class: 'card redeem-card' },
      h('div', { class: 'head' }, h('h2', {}, '兑换码 / 口令'),
        state.config.shop.buyUrl && h('a', { class: 'small', href: state.config.shop.buyUrl, target: '_blank', rel: 'noopener' }, '去购买兑换码 →'),
        h('p', { class: 'muted small' }, '16 位兑换码，或文章、视频里看到的口令都填这里，点数和会员马上到账。')),
      state.config.shop.notice && h('p', { class: 'notice' }, state.config.shop.notice),
      h('form', {
        class: 'redeem-form',
        onsubmit: (e) => {
          e.preventDefault();
          if (!input.value.trim()) return;
          run(submit, async () => {
            const r = await api('POST', '/api/redeem', { code: input.value });
            input.value = '';
            const what = r.promo ? '领取成功' : '兑换成功';
            await refresh();
            const usable = state.me.wallets.filter((w) => w.siteUrl);
            if (r.kind === 'points') {
              const w = usable.filter((x) => x.appId === r.appId);
              if (w.length) showWhereToUse(what, `${r.appName} +${r.points} ${r.pointsName}，已经到账。登录${r.appName}（用这个通行证账号）就能用。`, w);
              else toast(`${what}：${r.appName} +${r.points} ${r.pointsName}`);
            } else if (r.kind === 'membership') {
              const msg = `通用会员「${r.plan}」+${r.days} 天，到期 ${dt(r.expiresAt, false)}。会员点数已发到下面这些网站，用这个通行证账号登录就能用。`;
              if (usable.length) showWhereToUse(what, msg, usable);
              else toast(`${what}：通用会员「${r.plan}」+${r.days} 天，到期 ${dt(r.expiresAt, false)}`);
            } else toast(`${what}：${r.appName} ${r.plan}${r.expiresAt ? `，到期 ${dt(r.expiresAt, false)}` : '（永久）'}`);
          });
        }
      }, input, submit)));
}

// ---------- 邀请好友 ----------
function inviteSection() {
  const inv = state.invite;
  if (!inv) return null;
  return h('section', { class: 'section', id: 'invite' },
    h('div', { class: 'section-head' }, h('h2', {}, '邀请好友')),
    h('div', { class: 'card invite-card' },
      h('div', { class: 'copy' },
        h('p', { class: 'small' }, inviteRuleText(inv.reward)),
        h('div', { class: 'key-row' },
          h('span', { class: 'invite-url' }, inv.url),
          h('button', { class: 'btn small primary', type: 'button', onclick: () => copy(inv.url) }, '复制链接'))),
      h('div', { class: 'stats-row' },
        h('div', {}, h('strong', {}, inv.invited), h('span', {}, '已邀请（人）')),
        h('div', {}, h('strong', {}, inv.rewardedCount), h('span', {}, '已获奖励（次）'))),
      inv.rewardedPoints.length > 0 && h('p', { class: 'rewarded' }, `共获得 ${pointsText(inv.rewardedPoints)}`)));
}

function ordersSection() {
  const { orders } = state;
  if (!orders.length) return null;
  return h('section', { class: 'section', id: 'orders' },
    h('div', { class: 'section-head' }, h('h2', {}, '订单')),
    dataTable(['下单时间', '商品', '金额', '状态', ''], orders.map((o) => {
      const [label, tone] = STATUS[o.status] || [o.status, ''];
      return h('tr', {},
        h('td', { class: 'num' }, dt(o.createdAt), h('div', { class: 'muted small mono' }, o.orderNo)),
        h('td', {}, o.name),
        h('td', { class: 'num' }, money(o.amountCents)),
        h('td', {}, h('span', { class: `pill ${tone}` }, label)),
        h('td', { class: 'actions' }, o.status === 'pending' && [
          h('button', { class: 'btn small', type: 'button', onclick: (e) => syncOrder(e.currentTarget, o.id) }, '我已付款'),
          state.config.payment.enabled && h('button', { class: 'btn small primary', type: 'button', onclick: (e) => payAgain(e.currentTarget, o) }, '去付款')
        ]));
    })));
}

async function syncOrder(button, id) {
  await run(button, async () => {
    const { order } = await api('POST', `/api/orders/${id}/sync`, {});
    if (order.status === 'paid') toast('付款已到账');
    else toast('还没查到付款，如果已付款请稍等一两分钟再点', 'error');
    await refresh();
  });
}

async function payAgain(button, o) {
  await startPay({
    button,
    methods: payMethods(),
    title: `继续付款：${o.name}（${money(o.amountCents)}）`,
    create: (method) => api('POST', `/api/orders/${o.id}/pay`, { method }),
    onCreated: refresh,
    onPaid: refresh
  });
}

function accountSection() {
  const { user } = state.me;
  const row = (k, ...v) => h('div', { class: 'account-row' }, h('span', { class: 'k' }, k), h('div', { class: 'v' }, ...v));
  return h('section', { class: 'section', id: 'account' },
    h('div', { class: 'section-head' }, h('h2', {}, '账号设置')),
    h('div', { class: 'card account-card' },
      row('邮箱', user.email, user.emailVerified ? h('span', { class: 'pill ok' }, '已验证') : null),
      row('昵称', user.displayName || '—', h('button', { class: 'btn link small', type: 'button', onclick: editName }, '修改')),
      row('注册时间', h('span', { class: 'num' }, dt(user.createdAt))),
      row('密码', h('button', { class: 'btn link small', type: 'button', onclick: changePassword }, '修改密码'))));
}

async function editName() {
  const ok = await openForm({
    title: '修改昵称',
    fields: [{ name: 'displayName', label: '昵称', value: state.me.user.displayName }],
    onSubmit: (v) => api('PUT', '/api/me', v)
  });
  if (ok) await refresh();
}

async function changePassword() {
  const ok = await openForm({
    title: '修改密码',
    intro: '改完后其他设备上的登录会退出。',
    fields: [
      { name: 'oldPassword', label: '原密码', type: 'password', autocomplete: 'current-password' },
      { name: 'newPassword', label: '新密码', type: 'password', hint: '至少 8 位', autocomplete: 'new-password' }
    ],
    onSubmit: (v) => api('POST', '/api/me/password', v)
  });
  if (ok) toast('密码已修改');
}

async function refresh() {
  await load();
  render();
}

document.getElementById('logout').addEventListener('click', async () => {
  await api('POST', '/api/auth/logout', {}).catch(() => {});
  location.href = '/login';
});

(async () => {
  try {
    await load();
  } catch (err) {
    if (err.status === 401) {
      location.replace(`/login?next=${encodeURIComponent(location.pathname + location.search + location.hash)}`);
      return;
    }
    mount(root, h('p', { class: 'form-error' }, err.message));
    return;
  }
  render();
  // 从支付页回来：主动查一次单
  const params = new URLSearchParams(location.search);
  const orderNo = params.get('order');
  if (params.get('payment') && orderNo) {
    history.replaceState(null, '', location.pathname + location.hash);
    const order = state.orders.find((o) => o.orderNo === orderNo);
    if (order?.status === 'paid') toast('付款成功，已到账');
    else if (order) await syncOrder(null, order.id);
  }
  if (location.hash) document.getElementById(location.hash.slice(1))?.scrollIntoView();
})();
