import { api, confirmAction, copy, dt, duration, h, money, mount, openForm, run, toast } from './ui.js';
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
  document.getElementById('who').textContent = me.user.displayName ? `${me.user.displayName}（${me.user.email}）` : me.user.email;
  document.getElementById('admin-link').hidden = me.user.role !== 'admin';
  mount(root,
    membershipSection(),
    walletsSection(),
    licensesSection(),
    shopSection(),
    redeemSection(),
    inviteSection(),
    ordersSection(),
    accountSection());
}

// ---------- 通用会员 ----------
const grantText = (grants) => grants.map((g) => `${g.appName} ${g.points} ${g.pointsName}`).join('、');

function membershipSection() {
  const active = state.me.memberships.filter((m) => m.active);
  if (!active.length && !state.plans.length) return null;
  const head = h('div', { class: 'section-head' }, h('h2', {}, '通用会员'),
    h('a', { href: '/members' }, active.length ? '续费或换套餐 →' : '看看会员套餐 →'));
  if (!active.length) {
    const cheapest = [...state.plans].sort((a, b) => a.priceCents - b.priceCents)[0];
    return h('section', { class: 'section', id: 'membership' }, head,
      h('div', { class: 'card member-cta' },
        h('div', {},
          h('strong', {}, '一张会员，旗下网站都能用'),
          h('p', { class: 'muted small' }, '每 30 天自动发各应用的点数，可以同时开几个套餐。',
            cheapest ? ` ${money(cheapest.priceCents)} 起。` : '')),
        h('a', { class: 'btn primary', href: '/members' }, '开通会员')));
  }
  return h('section', { class: 'section', id: 'membership' }, head,
    h('div', { class: 'grid wide' }, active.map((m) => {
      const soon = new Date(m.expiresAt) - Date.now() < 7 * 86400_000;
      return h('div', { class: 'card member-card' },
        h('div', { class: 'section-head' }, h('h3', {}, m.name), h('span', { class: `pill ${soon ? 'warn' : 'ok'}` }, soon ? '快到期' : '会员中')),
        h('dl', { class: 'kv' },
          h('dt', {}, '到期'), h('dd', {}, dt(m.expiresAt, false)),
          m.grants.length > 0 && [h('dt', {}, '每 30 天'), h('dd', {}, grantText(m.grants))],
          m.nextGrantAt && [h('dt', {}, '下一期'), h('dd', {}, dt(m.nextGrantAt))]));
    })));
}

function walletsSection() {
  const { wallets } = state.me;
  if (!wallets.length) return null;
  return h('section', { class: 'section', id: 'wallets' },
    h('div', { class: 'section-head' }, h('h2', {}, '我的余额')),
    h('div', { class: 'grid' }, wallets.map((w) => h('div', { class: 'card stub' },
      h('span', { class: 'app-label' }, w.appName),
      h('span', { class: 'amount' }, w.balance, h('span', { class: 'unit' }, w.pointsName)),
      w.intro && h('p', { class: 'app-intro' }, w.intro),
      h('div', { class: 'row' },
        useLink(w, 'btn small primary'),
        h('button', { class: 'btn small', type: 'button', onclick: () => showLedger(w) }, '明细'),
        hasProducts(w.appId, 'points') && h('a', { class: 'btn small', href: '#shop' }, '充值'))))));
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
  const dialog = h('dialog', { class: 'dialog' },
    h('h2', {}, `${w.appName} · ${w.pointsName}明细`),
    items.length
      ? h('div', { class: 'table-wrap' }, h('table', {},
        h('thead', {}, h('tr', {}, h('th', {}, '时间'), h('th', {}, '类型'), h('th', {}, '变动'), h('th', {}, '余额'))),
        h('tbody', {}, items.map((l) => h('tr', {},
          h('td', { class: 'num' }, dt(l.createdAt)),
          h('td', {}, LEDGER_TYPE[l.type] || l.type, l.note && h('div', { class: 'muted small' }, l.note)),
          h('td', { class: 'num' }, l.delta > 0 ? `+${l.delta}` : l.delta),
          h('td', { class: 'num' }, l.balanceAfter))))))
      : h('p', { class: 'muted' }, '还没有记录'),
    h('div', { class: 'actions' }, h('button', { class: 'btn primary', type: 'button', onclick: () => dialog.close() }, '关闭')));
  dialog.addEventListener('close', () => dialog.remove());
  document.body.append(dialog);
  dialog.showModal();
}

function licensesSection() {
  const { licenses } = state.me;
  if (!licenses.length) return null;
  return h('section', { class: 'section', id: 'licenses' },
    h('div', { class: 'section-head' }, h('h2', {}, '我的授权'), h('span', { class: 'muted small' }, '在软件里粘贴授权码即可激活')),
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
    h('div', { class: 'section-head' }, h('h2', {}, '购买')),
    !pay.enabled && h('p', { class: 'notice' },
      '在线支付暂未开通，请购买兑换码后在下方兑换。',
      config.shop.buyUrl && h('a', { href: config.shop.buyUrl, target: '_blank', rel: 'noopener' }, ' 去购买兑换码 →')),
    [...byApp.values()].map((group) => h('div', { class: 'section' },
      h('span', { class: 'app-label' }, group.name),
      h('div', { class: 'grid' }, group.items.map((p) => h('div', { class: 'card product' },
        h('h3', {}, p.name),
        h('span', { class: 'price' }, money(p.priceCents)),
        h('span', { class: 'desc' }, productDesc(p), p.description && h('span', {}, h('br'), p.description)),
        pay.enabled && h('button', { class: 'btn primary', type: 'button', onclick: (e) => buy(e.currentTarget, p) }, '购买')))))));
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
  const input = h('input', { id: 'redeem-code', placeholder: '兑换码或口令', autocomplete: 'off', class: 'mono', 'aria-label': '兑换码或口令' });
  const submit = h('button', { class: 'btn primary', type: 'submit' }, '兑换');
  return h('section', { class: 'section', id: 'redeem' },
    h('div', { class: 'section-head' }, h('h2', {}, '兑换码 / 口令'),
      state.config.shop.buyUrl && h('a', { href: state.config.shop.buyUrl, target: '_blank', rel: 'noopener' }, '去购买兑换码 →')),
    state.config.shop.notice && h('p', { class: 'notice' }, state.config.shop.notice),
    h('form', {
      class: 'card inline-form',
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
    }, input, submit));
}

// ---------- 邀请好友 ----------
function inviteRule(r) {
  const parts = [];
  if (r.rewardPoints > 0) parts.push(`好友第一次在线付款后，你得 ${r.rewardPoints} ${r.pointsName}（${r.appName}）`);
  if (r.inviteePoints > 0) parts.push(`好友注册就送 ${r.inviteePoints} ${r.pointsName}（${r.appName}）`);
  return parts.length ? `好友用你的链接注册：${parts.join('；')}。每位好友奖励一次。` : '好友用你的链接注册后会记在你名下。';
}

const rewardedText = (inv) => inv.rewardedPoints.length
  ? inv.rewardedPoints.map((x) => `${x.points} ${x.pointsName}（${x.appName}）`).join('、')
  : '';

function inviteSection() {
  const inv = state.invite;
  if (!inv) return null;
  const rule = inviteRule(inv.reward);
  return h('section', { class: 'section', id: 'invite' },
    h('div', { class: 'section-head' }, h('h2', {}, '邀请好友')),
    h('div', { class: 'card invite-card' },
      h('p', { class: 'small' }, rule),
      h('div', { class: 'key-row' },
        h('span', { class: 'key invite-url' }, inv.url),
        h('button', { class: 'btn small primary', type: 'button', onclick: () => copy(inv.url) }, '复制链接')),
      h('dl', { class: 'kv' },
        h('dt', {}, '已邀请'), h('dd', {}, `${inv.invited} 人`),
        h('dt', {}, '已获奖励'), h('dd', {}, inv.rewardedCount > 0 ? `${inv.rewardedCount} 次，共 ${rewardedText(inv)}` : '还没有'))));
}

function ordersSection() {
  const { orders } = state;
  if (!orders.length) return null;
  return h('section', { class: 'section', id: 'orders' },
    h('div', { class: 'section-head' }, h('h2', {}, '订单')),
    h('div', { class: 'table-wrap' }, h('table', {},
      h('thead', {}, h('tr', {}, h('th', {}, '下单时间'), h('th', {}, '商品'), h('th', {}, '金额'), h('th', {}, '状态'), h('th', {}, ''))),
      h('tbody', {}, orders.map((o) => {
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
      })))));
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
  return h('section', { class: 'section', id: 'account' },
    h('div', { class: 'section-head' }, h('h2', {}, '账号')),
    h('div', { class: 'card' }, h('dl', { class: 'kv' },
      h('dt', {}, '邮箱'), h('dd', {}, user.email, ' ', user.emailVerified ? h('span', { class: 'pill ok' }, '已验证') : null),
      h('dt', {}, '昵称'), h('dd', {}, user.displayName || '—', ' ', h('button', { class: 'btn link small', type: 'button', onclick: editName }, '修改')),
      h('dt', {}, '注册时间'), h('dd', {}, dt(user.createdAt)),
      h('dt', {}, '密码'), h('dd', {}, h('button', { class: 'btn link small', type: 'button', onclick: changePassword }, '修改密码')))));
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
