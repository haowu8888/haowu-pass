import { api, confirmAction, copy, dt, duration, h, money, mount, openForm, run, toast } from './ui.js';
import { qrSvgDataUrl } from './qr.js';

const root = document.getElementById('app');
const METHOD_LABEL = { alipay: '支付宝', wechat: '微信支付' };
const STATUS = {
  pending: ['待付款', 'warn'], paid: ['已完成', 'ok'], expired: ['已过期', ''], cancelled: ['已取消', '']
};
const LEDGER_TYPE = {
  welcome: '新用户赠送', grant: '赠送', recharge: '充值', redeem: '兑换码', consume: '使用', refund: '退回', adjust: '调整'
};

let state = { config: null, me: null, products: [], orders: [] };

async function load() {
  const [config, me, products, orders] = await Promise.all([
    api('GET', '/api/config'),
    api('GET', '/api/me'),
    api('GET', '/api/products'),
    api('GET', '/api/me/orders')
  ]);
  state = { config, me, products: products.items, orders: orders.items };
}

function render() {
  const { me, config } = state;
  document.querySelectorAll('.site-name').forEach((el) => { el.textContent = config.siteName; });
  document.getElementById('who').textContent = me.user.displayName ? `${me.user.displayName}（${me.user.email}）` : me.user.email;
  document.getElementById('admin-link').hidden = me.user.role !== 'admin';
  mount(root,
    walletsSection(),
    licensesSection(),
    shopSection(),
    redeemSection(),
    ordersSection(),
    accountSection());
}

function walletsSection() {
  const { wallets } = state.me;
  if (!wallets.length) return null;
  return h('section', { class: 'section', id: 'wallets' },
    h('div', { class: 'section-head' }, h('h2', {}, '我的余额')),
    h('div', { class: 'grid' }, wallets.map((w) => h('div', { class: 'card stub' },
      h('span', { class: 'app-label' }, w.appName),
      h('span', { class: 'amount' }, w.balance, h('span', { class: 'unit' }, w.pointsName)),
      h('div', { class: 'row' },
        h('button', { class: 'btn small', type: 'button', onclick: () => showLedger(w) }, '明细'),
        hasProducts(w.appId, 'points') && h('a', { class: 'btn small', href: '#shop' }, '充值'))))));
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

async function chooseMethod(title) {
  const methods = state.config.payment.methods;
  if (methods.length === 1) return methods[0];
  let picked = null;
  const ok = await openForm({
    title,
    fields: [{ name: 'method', label: '付款方式', type: 'select', value: methods[0], options: methods.map((m) => ({ value: m, label: METHOD_LABEL[m] || m })) }],
    submitText: '去付款',
    onSubmit: async (v) => { picked = v.method; }
  });
  return ok ? picked : null;
}

function showQrPay({ order, method, qrCode }) {
  const label = METHOD_LABEL[method] || method;
  let timer = null;
  let checking = false;
  const statusText = h('p', { class: 'muted small' }, `请打开${label}扫一扫完成付款，付款后自动到账`);
  const checkNow = async () => {
    if (checking) return false;
    checking = true;
    try {
      const r = await api('POST', `/api/orders/${order.id}/sync`, {});
      if (r.order.status === 'paid') {
        clearInterval(timer);
        dialog.close();
        toast('付款成功，已到账');
        await refresh();
        return true;
      }
      return false;
    } finally {
      checking = false;
    }
  };
  const dialog = h('dialog', { class: 'dialog qr-dialog' },
    h('h2', {}, `${label}扫码付款`),
    h('p', { class: 'muted small' }, `${order.name} · `, h('strong', {}, money(order.amountCents))),
    h('div', { class: 'qr-wrap' }, h('img', { class: 'qr', src: qrSvgDataUrl(qrCode), alt: `${label}收款二维码` })),
    statusText,
    h('div', { class: 'actions' },
      h('button', { class: 'btn', type: 'button', onclick: () => dialog.close() }, '关闭'),
      h('button', {
        class: 'btn primary', type: 'button',
        onclick: (e) => run(e.currentTarget, async () => {
          if (!await checkNow()) toast('还没查到付款，如果已付款请稍等几秒再点', 'error');
        })
      }, '我已付款')));
  timer = setInterval(() => { checkNow().catch(() => {}); }, 2500);
  dialog.addEventListener('close', () => { clearInterval(timer); dialog.remove(); });
  document.body.append(dialog);
  dialog.showModal();
}

async function buy(button, p) {
  const method = await chooseMethod(`购买 ${p.appName} · ${p.name}（${money(p.priceCents)}）`);
  if (!method) return;
  await run(button, async () => {
    const { order, payUrl, qrCode } = await api('POST', '/api/orders', { productId: p.id, method });
    if (payUrl) location.href = payUrl;
    else if (qrCode) {
      await refresh();
      showQrPay({ order, method, qrCode });
    }
  });
}

function redeemSection() {
  const input = h('input', { id: 'redeem-code', placeholder: 'XXXX-XXXX-XXXX-XXXX', autocomplete: 'off', class: 'mono', 'aria-label': '兑换码' });
  const submit = h('button', { class: 'btn primary', type: 'submit' }, '兑换');
  return h('section', { class: 'section', id: 'redeem' },
    h('div', { class: 'section-head' }, h('h2', {}, '兑换码'),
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
          toast(r.kind === 'points'
            ? `兑换成功：${r.appName} +${r.points} ${r.pointsName}`
            : `兑换成功：${r.appName} ${r.plan}${r.expiresAt ? `，到期 ${dt(r.expiresAt, false)}` : '（永久）'}`);
          await refresh();
        });
      }
    }, input, submit));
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
  const method = await chooseMethod(`继续付款：${o.name}（${money(o.amountCents)}）`);
  if (!method) return;
  await run(button, async () => {
    const { order, payUrl, qrCode } = await api('POST', `/api/orders/${o.id}/pay`, { method });
    if (payUrl) location.href = payUrl;
    else if (qrCode) {
      await refresh();
      showQrPay({ order, method, qrCode });
    }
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
