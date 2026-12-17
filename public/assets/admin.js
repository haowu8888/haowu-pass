import { api, confirmAction, copy, dataTable, dt, duration, h, money, mount, openForm, run, showSecret, toast } from './ui.js';

// 每次切换分栏先渲染到新容器，加载完且仍是最新的一次才换上去：快速连点不会被慢的那次盖掉
const mainEl = document.getElementById('main');
let main = mainEl;
let routeSeq = 0;
const ORDER_STATUS = { pending: ['待付款', 'warn'], paid: ['已完成', 'ok'], expired: ['已过期', ''], cancelled: ['已取消', ''] };
const CHANNEL = { alipay: '支付宝官方', wxpay: '微信支付官方', epay: '易支付', manual: '手动处理' };
const METHOD = { alipay: '支付宝', wechat: '微信支付' };
const LEDGER_TYPE = { welcome: '新用户赠送', grant: '赠送', recharge: '充值', redeem: '兑换码', consume: '使用', refund: '退回', adjust: '调整' };
let appsCache = [];

const pill = ([label, tone]) => h('span', { class: `pill ${tone}` }, label);
const table = (head, rows, empty = '暂无数据') => dataTable(head, rows, { empty });
const btn = (label, onclick, cls = '') => h('button', { class: `btn small ${cls}`, type: 'button', onclick: (e) => run(e.currentTarget, onclick) }, label);
// 内置应用 member（通用会员订单挂在它下面）不出现在选择框里
const appOptions = (filter = () => true) => appsCache.filter((a) => !a.builtin && filter(a)).map((a) => ({ value: a.id, label: `${a.name}（${a.id}）` }));
const webApps = () => appsCache.filter((a) => !a.builtin && a.kind === 'web');
const title = (text, ...extra) => h('div', { class: 'section-head' }, h('h1', {}, text), ...extra);

async function loadApps() {
  appsCache = (await api('GET', '/api/admin/apps')).items;
}

// ---------- 概览 ----------
// 首屏是概览时，概览数据和登录信息、应用列表一起请求，不用等它们回来再发
let summaryPrefetch = null;

async function overview() {
  const early = summaryPrefetch;
  summaryPrefetch = null;
  const s = await (early || api('GET', '/api/admin/summary'));
  const stat = (label, value, sub, cls = '') => h('div', { class: `card stat ${cls}` }, h('span', { class: 'label' }, label), h('span', { class: 'value' }, value), sub && h('span', { class: 'sub' }, sub));
  const days = [];
  for (let i = 29; i >= 0; i -= 1) {
    const d = new Date(Date.now() + 8 * 3600_000 - i * 86400_000).toISOString().slice(0, 10);
    days.push({ day: d, cents: s.daily.find((x) => x.day === d)?.cents || 0, n: s.daily.find((x) => x.day === d)?.n || 0 });
  }
  const max = Math.max(...days.map((d) => d.cents), 1);
  mount(main,
    title('概览'),
    h('div', { class: 'stats' },
      stat('今日收入', money(s.revenueToday.cents), `${s.revenueToday.n} 单`, 'hero'),
      stat('近 7 天', money(s.revenue7d.cents), `${s.revenue7d.n} 单`),
      stat('近 30 天', money(s.revenue30d.cents), `${s.revenue30d.n} 单`),
      stat('累计', money(s.revenueAll.cents), `${s.revenueAll.n} 单（不含手动确认）`),
      stat('用户', s.users, `今日新增 ${s.usersToday}`),
      stat('有效授权', s.activeLicenses, `绑定电脑 ${s.activeDevices} 台`),
      stat('试用中', s.activeTrials, '台电脑'),
      stat('待付款订单', s.pendingOrders, '24 小时内')),
    h('div', { class: 'split' },
      h('div', { class: 'card section' },
        h('div', { class: 'chart-head' }, h('h2', {}, '近 30 天每日收入'), h('span', { class: 'muted small' }, `最高 ${money(max === 1 ? 0 : max)} / 天`)),
        h('div', { class: 'bars', role: 'img', 'aria-label': '近 30 天每日收入柱状图' },
          days.map((d) => h('div', { class: 'bar', style: `height:${Math.round((d.cents / max) * 100)}%`, title: `${d.day}：${money(d.cents)}，${d.n} 单` }))),
        h('div', { class: 'axis' }, h('span', {}, days[0].day.slice(5)), h('span', {}, days[15].day.slice(5)), h('span', {}, '今天'))),
      h('div', { class: 'section' }, h('h2', {}, '近 30 天各应用收入'),
        dataTable(['应用', '收入', '订单数'], s.byApp.map((a) => h('tr', {}, h('td', {}, a.appName), h('td', { class: 'num' }, money(a.cents)), h('td', { class: 'num' }, a.n))), { stack: false }))));
}

// ---------- 手动充值 & 代用兑换码 ----------
async function manualRecharge(user, onDone) {
  const { items: allProducts } = await api('GET', '/api/admin/products');
  const webApps = appOptions((a) => a.kind === 'web');
  const productOpts = allProducts.map((p) => ({
    value: p.id,
    label: `${p.appName} · ${p.name}（${money(p.priceCents)} · ${grantSummary(p)}${p.active ? '' : ' · 已下架'}）`
  }));
  if (!webApps.length && !productOpts.length) {
    toast('请先在「应用」或「商品」里配置网站应用或商品', 'error');
    return false;
  }
  const both = webApps.length > 0 && productOpts.length > 0;
  let result;
  const ok = await openForm({
    title: '手动充值',
    intro: user ? `给 ${user.email} 手动充值，不计入在线收款收入。` : '给已注册的用户手动充值，不计入在线收款收入。',
    fields: [
      !user && { name: 'email', label: '用户邮箱', type: 'email', required: true },
      both && {
        name: 'mode',
        label: '充值方式',
        type: 'select',
        value: 'points',
        options: [{ value: 'points', label: '直接充点数' }, { value: 'product', label: '按商品充值（生成手动订单）' }]
      },
      webApps.length > 0 && { name: 'appId', label: '应用', type: 'select', options: webApps, when: (v) => !both || v.mode === 'points' },
      webApps.length > 0 && { name: 'points', label: '充值点数', type: 'number', min: 1, step: 1, required: true, when: (v) => !both || v.mode === 'points' },
      productOpts.length > 0 && { name: 'productId', label: '商品', type: 'select', options: productOpts, when: (v) => !both || v.mode === 'product' },
      { name: 'note', label: '备注（可不填）', placeholder: '例如：微信转账 100 元' }
    ].filter(Boolean),
    submitText: '确认充值',
    onSubmit: async (v) => {
      const body = v.productId !== undefined
        ? { email: v.email, productId: Number(v.productId), note: v.note }
        : { email: v.email, appId: v.appId, points: Number(v.points), note: v.note };
      result = user
        ? await api('POST', `/api/admin/users/${user.id}/recharge`, body)
        : await api('POST', '/api/admin/recharge', body);
    }
  });
  if (!ok) return false;
  toast(result.kind === 'points'
    ? `已充值：${result.user.email} ${result.appName} +${result.points}（当前余额 ${result.balance}）`
    : `已发放：${result.user.email}「${result.order.name}」`);
  await onDone?.();
  return true;
}

async function adminRedeem(user, onDone) {
  let result;
  const ok = await openForm({
    title: '使用兑换码',
    intro: user ? `替 ${user.email} 使用兑换码，点数或授权会直接发放到该账号。` : '替指定用户使用兑换码，点数或授权会直接发放到该账号。',
    fields: [
      !user && { name: 'email', label: '用户邮箱', type: 'email', required: true },
      { name: 'code', label: '兑换码', placeholder: 'XXXX-XXXX-XXXX-XXXX', required: true }
    ].filter(Boolean),
    submitText: '确认兑换',
    onSubmit: async (v) => {
      result = user
        ? await api('POST', `/api/admin/users/${user.id}/redeem`, v)
        : await api('POST', '/api/admin/redeem/use', v);
    }
  });
  if (!ok) return false;
  toast(result.kind === 'points'
    ? `兑换成功：${result.user.email} ${result.appName} +${result.points} ${result.pointsName}（余额 ${result.balance}）`
    : result.kind === 'membership'
      ? `兑换成功：${result.user.email} 通用会员「${result.plan}」+${result.days} 天（到期 ${dt(result.expiresAt, false)}）`
      : `兑换成功：${result.user.email} ${result.appName} ${result.plan}${result.expiresAt ? `（到期 ${dt(result.expiresAt, false)}）` : '（永久）'}`);
  await onDone?.();
  return true;
}

// ---------- 用户 ----------
async function users() {
  const q = h('input', { type: 'search', placeholder: '搜邮箱、昵称或渠道', 'aria-label': '搜索用户' });
  const list = h('div');
  const load = async () => {
    const { items } = await api('GET', `/api/admin/users?q=${encodeURIComponent(q.value.trim())}`);
    mount(list, table(['邮箱', '昵称', '注册渠道', '角色', '状态', '注册', '最近登录', ''], items.map((u) => h('tr', {},
      h('td', {}, u.email), h('td', {}, u.displayName || '—'),
      h('td', {}, u.signupSource ? h('span', { class: 'mono' }, u.signupSource) : h('span', { class: 'muted' }, u.referred ? '好友邀请' : '直接访问')),
      h('td', {}, u.role === 'admin' ? pill(['管理员', 'stamp']) : '用户'),
      h('td', {}, u.status === 'active' ? pill(['正常', 'ok']) : pill(['已停用', 'bad'])),
      h('td', { class: 'num' }, dt(u.createdAt)), h('td', { class: 'num' }, dt(u.lastLoginAt)),
      h('td', { class: 'actions' },
        btn('充值', () => manualRecharge(u, load)),
        btn('发会员', () => grantMembership(u, load)),
        btn('详情', () => userDetail(u.id, load)))))));
  };
  q.addEventListener('keydown', (e) => { if (e.key === 'Enter') run(null, load); });
  mount(main,
    title('用户', btn('使用兑换码', () => adminRedeem(null, load)), btn('手动充值', () => manualRecharge(null, load), 'primary')),
    h('div', { class: 'toolbar' }, q, btn('搜索', load)),
    list);
  await load();
}

/** 手动发会员（月卡等）：天数默认取套餐天数，负数缩短 */
async function grantMembership(user, reload) {
  const { items: plans } = await api('GET', '/api/admin/member-plans');
  if (!plans.length) { toast('请先在「会员套餐」里建套餐', 'error'); return false; }
  const ok = await openForm({
    title: `发会员：${user.email}`,
    intro: '开通或延长（从现在和原到期较晚的一天起算，新开通立刻发第一期点数）；天数填负数是缩短。会记操作日志。',
    fields: [
      { name: 'planId', label: '套餐', type: 'select', value: plans.find((p) => p.active)?.id, options: plans.map((p) => ({ value: p.id, label: `${p.name}（${p.durationDays} 天）${p.active ? '' : '（已下架）'}` })) },
      { name: 'days', label: '天数', type: 'number', step: 1, placeholder: '留空 = 套餐天数', hint: '例如月卡留空即可；减 7 天填 -7' },
      { name: 'note', label: '原因', placeholder: '例如：闲鱼卖卡 / 补偿' }
    ],
    onSubmit: (v) => {
      const plan = plans.find((p) => String(p.id) === String(v.planId));
      const days = v.days === '' ? plan.durationDays : Number(v.days);
      return api('POST', `/api/admin/users/${user.id}/membership`, { planId: Number(v.planId), days, note: v.note });
    }
  });
  if (ok) { toast('已发放'); reload?.(); }
  return ok;
}

async function userDetail(id, reload) {
  const d = await api('GET', `/api/admin/users/${id}`);
  const block = (label, ...content) => h('div', { class: 'dialog-block' }, h('h3', {}, label), ...content);
  const dialog = h('dialog', { class: 'dialog wide' },
    h('div', { class: 'section-head' }, h('h2', {}, d.user.email),
      d.user.status === 'active' ? pill(['正常', 'ok']) : pill(['已停用', 'bad'])),
    userOps(d, id, reload, { close: () => dialog.close() }),
    h('div', { class: 'detail-grid' },
      block('基本信息', h('dl', { class: 'kv' },
        h('dt', {}, '昵称'), h('dd', {}, d.user.displayName || '—'),
        h('dt', {}, '邮箱验证'), h('dd', {}, d.user.emailVerified ? '已验证' : '未验证'),
        h('dt', {}, '来源渠道'), h('dd', {}, d.signupSource || '—'),
        h('dt', {}, '邀请人'), h('dd', {}, d.referrer || '—'),
        h('dt', {}, '邀请了'), h('dd', {}, `${d.invite.invited} 人，奖励 ${d.invite.rewardedPoints.map((x) => `${x.points} ${x.pointsName}（${x.appName}）`).join('、') || '—'}`))),
      block('余额', d.wallets.length
        ? h('dl', { class: 'kv' }, d.wallets.map((w) => [h('dt', {}, w.appName), h('dd', { class: 'num' }, w.balance)]))
        : h('p', { class: 'muted small' }, '没有余额')),
      block('授权', d.licenses.length
        ? h('ul', {}, d.licenses.map((l) => h('li', {}, `${l.appName} ${l.plan} · `, h('span', { class: 'mono' }, l.key), ` · ${l.expiresAt ? `到期 ${dt(l.expiresAt, false)}` : '永久'}${l.status !== 'active' ? '（已停用）' : ''}`)))
        : h('p', { class: 'muted small' }, '没有授权')),
      block('通用会员', d.memberships.length
        ? h('ul', {}, d.memberships.map((m) => h('li', {}, `${m.name} · 到期 ${dt(m.expiresAt)}${m.active ? '' : '（已过期）'} · 已发 ${m.periods} 期`)))
        : h('p', { class: 'muted small' }, '没有会员'))),
    d.membershipLogs.length > 0 && h('details', {}, h('summary', { class: 'small' }, '会员变动记录'),
      table(['时间', '套餐', '天数', '来源', '到期'], d.membershipLogs.map((l) => h('tr', {},
        h('td', { class: 'num' }, dt(l.createdAt)), h('td', {}, l.planName), h('td', { class: 'num' }, l.days > 0 ? `+${l.days}` : l.days),
        h('td', { class: 'small' }, l.note || l.source), h('td', { class: 'num' }, dt(l.expiresAt, false)))))),
    h('h3', {}, '最近流水'),
    table(['时间', '应用', '类型', '变动', '余额'], d.ledger.map((l) => h('tr', {},
      h('td', { class: 'num' }, dt(l.createdAt)), h('td', {}, l.appName), h('td', {}, LEDGER_TYPE[l.type] || l.type, l.note && h('div', { class: 'muted small' }, l.note)),
      h('td', { class: 'num' }, l.delta > 0 ? `+${l.delta}` : l.delta), h('td', { class: 'num' }, l.balanceAfter)))),
    h('div', { class: 'actions' }, h('button', { class: 'btn primary', type: 'button', onclick: () => dialog.close() }, '关闭')));
  dialog.addEventListener('close', () => dialog.remove());
  document.body.append(dialog);
  dialog.showModal();
}

function userOps(d, id, reload, dialog) {
  return h('div', { class: 'toolbar' },
      btn('手动充值', async () => {
        if (await manualRecharge(d.user, reload)) { dialog.close(); userDetail(id, reload); }
      }),
      btn('使用兑换码', async () => {
        if (await adminRedeem(d.user, reload)) { dialog.close(); userDetail(id, reload); }
      }),
      btn('发会员 / 调天数', async () => {
        if (await grantMembership(d.user, reload)) { dialog.close(); userDetail(id, reload); }
      }),
      btn('调整余额', async () => {
        const ok = await openForm({
          title: '调整余额',
          fields: [
            { name: 'appId', label: '应用', type: 'select', options: appOptions((a) => a.kind === 'web') },
            { name: 'delta', label: '变动', type: 'number', hint: '正数加，负数减', step: 1 },
            { name: 'note', label: '原因', placeholder: '例如：补偿服务故障' }
          ],
          onSubmit: (v) => api('POST', `/api/admin/users/${id}/wallet`, { ...v, delta: Number(v.delta) })
        });
        if (ok) { dialog.close(); toast('已调整'); userDetail(id, reload); }
      }),
      btn('设置新密码', async () => {
        const ok = await openForm({
          title: '设置新密码', intro: '设置后该用户所有登录都会退出。',
          fields: [{ name: 'password', label: '新密码', type: 'password', hint: '至少 8 位', autocomplete: 'new-password' }],
          onSubmit: (v) => api('POST', `/api/admin/users/${id}/password`, v)
        });
        if (ok) toast('已设置');
      }),
      d.user.status === 'active'
        ? btn('停用账号', async () => {
          if (!await confirmAction({ title: '停用账号？', message: '停用后不能登录，已有登录立即失效。余额和授权保留。', confirmText: '停用', danger: true })) return;
          await api('POST', `/api/admin/users/${id}/status`, { status: 'disabled' });
          dialog.close(); reload();
        }, 'danger')
        : btn('恢复账号', async () => {
          await api('POST', `/api/admin/users/${id}/status`, { status: 'active' });
          dialog.close(); reload();
        }));
}

// ---------- 订单 ----------
async function orders() {
  const status = h('select', { 'aria-label': '状态' }, [['', '全部状态'], ['pending', '待付款'], ['paid', '已完成'], ['expired', '已过期'], ['cancelled', '已取消']].map(([v, l]) => h('option', { value: v }, l)));
  const app = h('select', { 'aria-label': '应用' }, h('option', { value: '' }, '全部应用'), appsCache.map((a) => h('option', { value: a.id }, a.name)));
  const q = h('input', { type: 'search', placeholder: '订单号 / 邮箱 / 网关单号', 'aria-label': '搜索订单' });
  const list = h('div');
  const load = async () => {
    const p = new URLSearchParams({ status: status.value, app: app.value, q: q.value.trim() });
    const { items } = await api('GET', `/api/admin/orders?${p}`);
    mount(list, table(['下单时间', '订单号', '用户', '商品', '金额', '渠道', '状态', ''], items.map((o) => h('tr', {},
      h('td', { class: 'num' }, dt(o.createdAt)),
      h('td', { class: 'mono small' }, o.orderNo, o.externalTradeNo && h('div', { class: 'muted' }, o.externalTradeNo)),
      h('td', {}, o.userEmail),
      h('td', {}, o.name),
      h('td', { class: 'num' }, money(o.amountCents)),
      h('td', {}, CHANNEL[o.channel] || o.channel, o.payMethod && h('div', { class: 'muted small' }, METHOD[o.payMethod] || o.payMethod), o.note && h('div', { class: 'muted small' }, o.note)),
      h('td', {}, pill(ORDER_STATUS[o.status] || [o.status, '']), o.paidAt && h('div', { class: 'muted small num' }, dt(o.paidAt))),
      h('td', { class: 'actions' }, (o.status === 'pending' || o.status === 'expired') && [
        btn('查单', async () => {
          const r = await api('POST', `/api/admin/orders/${o.id}/sync`, {});
          toast(r.order.status === 'paid' ? '已到账' : '网关上还没付款');
          load();
        }),
        btn('确认收款', async () => {
          const ok = await openForm({
            title: '手动确认收款', intro: `确认后立即给 ${o.userEmail} 发放「${o.name}」。只在确实收到钱时操作。`,
            fields: [{ name: 'note', label: '备注', placeholder: '例如：微信转账 12-10 14:30' }],
            submitText: '确认收款',
            onSubmit: (v) => api('POST', `/api/admin/orders/${o.id}/mark-paid`, v)
          });
          if (ok) { toast('已确认'); load(); }
        }),
        btn('取消', async () => {
          if (!await confirmAction({ title: '取消订单？', message: '取消后这笔单即使付款也不会自动到账。', confirmText: '取消订单', danger: true })) return;
          await api('POST', `/api/admin/orders/${o.id}/cancel`, {});
          load();
        }, 'danger')
      ])))));
  };
  [status, app].forEach((el) => el.addEventListener('change', () => run(null, load)));
  q.addEventListener('keydown', (e) => { if (e.key === 'Enter') run(null, load); });
  mount(main, title('订单', btn('手动充值', () => manualRecharge(null, load), 'primary')), h('div', { class: 'toolbar' }, status, app, q, btn('搜索', load)), list);
  await load();
}

// ---------- 商品 ----------
function grantFields(kind, v = {}) {
  return kind === 'points'
    ? [{ name: 'points', label: '点数', type: 'number', value: v.points, min: 1, step: 1 }]
    : [
      { name: 'plan', label: '套餐名', value: v.plan, placeholder: '专业版' },
      { name: 'durationDays', label: '天数', type: 'number', value: v.durationDays ?? '', hint: '留空表示永久；年付填 365', min: 1, step: 1 },
      { name: 'maxDevices', label: '最多绑定电脑数', type: 'number', value: v.maxDevices ?? 2, min: 1, step: 1 }
    ];
}

const grantSummary = (x) => (x.kind === 'points' ? `${x.points} 点`
  : x.kind === 'membership' ? `会员「${x.plan}」${x.durationDays} 天`
    : `${x.plan} · ${duration(x.durationDays)} · ${x.maxDevices} 台`);

async function products() {
  const { items } = await api('GET', '/api/admin/products');
  const edit = async (p) => {
    const kind = p?.kind || await pickKind();
    if (!kind) return;
    const ok = await openForm({
      title: p ? `编辑商品：${p.name}` : `新建${kind === 'points' ? '点数包' : '授权'}商品`,
      intro: p ? '改价只影响之后的新订单。' : null,
      fields: [
        !p && { name: 'appId', label: '应用', type: 'select', options: appOptions((a) => (kind === 'points' ? a.kind === 'web' : a.kind === 'desktop')) },
        { name: 'name', label: '商品名', value: p?.name, placeholder: kind === 'points' ? '标准包' : '年付' },
        { name: 'price', label: '价格（元）', type: 'number', value: p ? (p.priceCents / 100).toFixed(2) : '', step: '0.01', min: '0.01' },
        ...grantFields(kind, p || {}),
        { name: 'description', label: '说明（可不填）', value: p?.description },
        { name: 'sort', label: '排序', type: 'number', value: p?.sort ?? 0, hint: '数字小的排前面', step: 1 },
        { name: 'active', label: '上架', type: 'checkbox', value: p ? p.active : true }
      ].filter(Boolean),
      onSubmit: (v) => {
        const body = { ...v, kind, priceCents: Math.round(Number(v.price) * 100), points: Number(v.points || 0), maxDevices: Number(v.maxDevices || 1), durationDays: v.durationDays === '' ? null : Number(v.durationDays), sort: Number(v.sort || 0) };
        return p ? api('PUT', `/api/admin/products/${p.id}`, body) : api('POST', '/api/admin/products', body);
      }
    });
    if (ok) products();
  };
  mount(main,
    title('商品', btn('新建商品', () => edit(null), 'primary')),
    h('p', { class: 'muted small' }, '点数包给网站类应用（买了加余额），授权给桌面软件（买了发授权码，已有授权就续期）。'),
    table(['应用', '商品', '价格', '内容', '状态', '排序', ''], items.map((p) => h('tr', {},
      h('td', {}, p.appName), h('td', {}, p.name, p.description && h('div', { class: 'muted small' }, p.description)),
      h('td', { class: 'num' }, money(p.priceCents)), h('td', {}, grantSummary(p)),
      h('td', {}, p.active ? pill(['上架', 'ok']) : pill(['下架', ''])), h('td', { class: 'num' }, p.sort),
      h('td', { class: 'actions' }, btn('编辑', () => edit(p)), btn('删除', async () => {
        if (!await confirmAction({ title: `删除「${p.appName} · ${p.name}」？`, message: '删除后不能恢复。已下的订单保留商品快照，不受影响；只想暂时不卖可以编辑改成下架。', confirmText: '删除', danger: true })) return;
        await api('DELETE', `/api/admin/products/${p.id}`);
        toast('已删除');
        products();
      }, 'danger'))))));
}

async function pickKind(withMembership = false) {
  let kind = null;
  const options = [{ value: 'points', label: '点数包（网站）' }, { value: 'license', label: '软件授权（桌面软件）' }];
  if (withMembership) options.push({ value: 'membership', label: '通用会员天数' });
  const ok = await openForm({
    title: '选择类型',
    fields: [{ name: 'kind', label: '类型', type: 'select', options }],
    submitText: '下一步',
    onSubmit: async (v) => { kind = v.kind; }
  });
  return ok ? kind : null;
}

// ---------- 兑换码 ----------
async function redeem() {
  const { items } = await api('GET', '/api/admin/redeem/batches');
  const create = async () => {
    const kind = await pickKind(true);
    if (!kind) return;
    const plans = kind === 'membership' ? (await api('GET', '/api/admin/member-plans')).items : [];
    if (kind === 'membership' && !plans.length) { toast('请先在「会员套餐」里建套餐', 'error'); return; }
    let result;
    const ok = await openForm({
      title: `生成${{ points: '点数', license: '授权', membership: '会员' }[kind]}兑换码`,
      fields: [
        ...(kind === 'membership'
          ? [
            { name: 'planId', label: '会员套餐', type: 'select', options: plans.map((p) => ({ value: p.id, label: `${p.name}（${p.durationDays} 天）` })) },
            { name: 'durationDays', label: '天数', type: 'number', value: plans[0].durationDays, min: 1, step: 1, hint: '兑换后加多少天会员' }
          ]
          : [
            { name: 'appId', label: '应用', type: 'select', options: appOptions((a) => (kind === 'points' ? a.kind === 'web' : a.kind === 'desktop')) },
            ...grantFields(kind)
          ]),
        { name: 'count', label: '数量', type: 'number', value: 10, min: 1, step: 1, hint: '一次最多 500 个' },
        { name: 'note', label: '备注', placeholder: '例如：闲鱼 12 月' }
      ],
      submitText: '生成',
      onSubmit: async (v) => {
        result = await api('POST', '/api/admin/redeem/batches', { ...v, kind, planId: v.planId ? Number(v.planId) : undefined, points: Number(v.points || 0), maxDevices: Number(v.maxDevices || 1), durationDays: v.durationDays === '' || v.durationDays === undefined ? null : Number(v.durationDays), count: Number(v.count) });
      }
    });
    if (!ok) return;
    showSecret({ title: `已生成 ${result.codes.length} 个兑换码`, message: `批次 ${result.batchNo}。兑换码明文只显示这一次，关掉就看不到了，请先复制保存。`, text: result.codes.join('\n') });
    redeem();
  };
  mount(main,
    title('兑换码', btn('使用兑换码', () => adminRedeem(null, redeem)), btn('生成兑换码', create, 'primary')),
    table(['生成时间', '批次', '应用', '内容', '已用 / 总数', '备注', ''], items.map((b) => h('tr', {},
      h('td', { class: 'num' }, dt(b.createdAt)), h('td', { class: 'mono small' }, b.batchNo), h('td', {}, b.appName),
      h('td', {}, grantSummary(b)), h('td', { class: 'num' }, `${b.used} / ${b.count}`, b.voided ? h('div', { class: 'muted small' }, `作废 ${b.voided}`) : null),
      h('td', {}, b.note || '—'),
      h('td', { class: 'actions' },
        btn('明细', () => batchCodes(b)),
        b.used + b.voided < b.count && btn('作废剩余', async () => {
          if (!await confirmAction({ title: '作废这批剩余的兑换码？', message: '已经兑换过的不受影响。', confirmText: '作废', danger: true })) return;
          const r = await api('POST', `/api/admin/redeem/batches/${b.id}/void`, {});
          toast(`已作废 ${r.voided} 个`);
          redeem();
        }, 'danger'))))));
}

async function batchCodes(b) {
  const { items } = await api('GET', `/api/admin/redeem/batches/${b.id}/codes`);
  const STATUS = { unused: ['未使用', 'ok'], used: ['已使用', 'brand'], void: ['已作废', ''] };
  const dialog = h('dialog', { class: 'dialog mid' },
    h('h2', {}, `批次 ${b.batchNo}`),
    h('p', { class: 'muted small' }, '只显示尾号。'),
    table(['尾号', '状态', '使用人', '使用时间', ''], items.map((c) => h('tr', {},
      h('td', { class: 'mono' }, `****${c.hint}`), h('td', {}, pill(STATUS[c.status])), h('td', {}, c.usedBy || '—'), h('td', { class: 'num' }, dt(c.usedAt)),
      h('td', { class: 'actions' }, c.status === 'unused' && btn('作废', async () => {
        await api('POST', `/api/admin/redeem/codes/${c.id}/void`, {});
        dialog.close(); batchCodes(b); redeem();
      }, 'danger'))))),
    h('div', { class: 'actions' }, h('button', { class: 'btn primary', type: 'button', onclick: () => dialog.close() }, '关闭')));
  dialog.addEventListener('close', () => dialog.remove());
  document.body.append(dialog);
  dialog.showModal();
}

// ---------- 授权 ----------
async function licenses() {
  const q = h('input', { type: 'search', placeholder: '授权码或邮箱', 'aria-label': '搜索授权' });
  const list = h('div');
  const load = async () => {
    const { items } = await api('GET', `/api/admin/licenses?q=${encodeURIComponent(q.value.trim())}`);
    mount(list, table(['授权码', '用户', '套餐', '到期', '电脑', '状态', ''], items.map((l) => {
      const active = l.devices.filter((d) => d.status === 'active');
      const expired = l.expiresAt && new Date(l.expiresAt) <= new Date();
      return h('tr', {},
        h('td', { class: 'mono small' }, l.key, h('div', { class: 'muted' }, l.source)),
        h('td', {}, l.userEmail),
        h('td', {}, `${l.appName} ${l.plan}`),
        h('td', { class: 'num' }, l.expiresAt ? dt(l.expiresAt, false) : '永久'),
        h('td', {}, `${active.length} / ${l.maxDevices}`, active.map((d) => h('div', { class: 'muted small' }, d.name || '未命名',
          ' ', h('button', { class: 'btn link small', type: 'button', onclick: (e) => run(e.currentTarget, async () => {
            if (!await confirmAction({ title: '解绑这台电脑？', message: '管理员解绑不计入用户的解绑次数。', confirmText: '解绑', danger: true })) return;
            await api('POST', `/api/admin/devices/${d.id}/unbind`, {});
            load();
          }) }, '解绑')))),
        h('td', {}, l.status !== 'active' ? pill(['已停用', 'bad']) : expired ? pill(['已到期', 'warn']) : pill(['有效', 'ok'])),
        h('td', { class: 'actions' },
          btn('修改', async () => {
            const ok = await openForm({
              title: `修改授权 ${l.key}`,
              fields: [
                { name: 'plan', label: '套餐名', value: l.plan },
                { name: 'expiresAt', label: '到期日', type: 'date', value: l.expiresAt ? dt(l.expiresAt, false) : '', hint: '清空表示永久' },
                { name: 'maxDevices', label: '最多绑定电脑数', type: 'number', value: l.maxDevices, min: 1, step: 1 }
              ],
              onSubmit: (v) => api('PUT', `/api/admin/licenses/${l.id}`, {
                plan: v.plan, maxDevices: Number(v.maxDevices),
                expiresAt: v.expiresAt ? new Date(`${v.expiresAt}T23:59:59+08:00`).toISOString() : null
              })
            });
            if (ok) load();
          }),
          l.status === 'active'
            ? btn('停用', async () => {
              if (!await confirmAction({ title: '停用这个授权？', message: '所有电脑会在下次联网续签时失效（最长离线可用天数之后）。', confirmText: '停用', danger: true })) return;
              await api('POST', `/api/admin/licenses/${l.id}/status`, { status: 'revoked' });
              load();
            }, 'danger')
            : btn('恢复', async () => {
              await api('POST', `/api/admin/licenses/${l.id}/status`, { status: 'active' });
              load();
            })));
    })));
  };
  const grant = async () => {
    const ok = await openForm({
      title: '手动发放授权',
      intro: '给已注册的用户发授权；对方已有这个软件的授权时会续期。',
      fields: [
        { name: 'email', label: '用户邮箱', type: 'email' },
        { name: 'appId', label: '软件', type: 'select', options: appOptions((a) => a.kind === 'desktop') },
        ...grantFields('license')
      ],
      submitText: '发放',
      onSubmit: (v) => api('POST', '/api/admin/licenses', { ...v, durationDays: v.durationDays === '' ? null : Number(v.durationDays), maxDevices: Number(v.maxDevices) })
    });
    if (ok) { toast('已发放'); load(); }
  };
  q.addEventListener('keydown', (e) => { if (e.key === 'Enter') run(null, load); });
  mount(main, title('授权', btn('手动发放', grant, 'primary')), h('div', { class: 'toolbar' }, q, btn('搜索', load)), list);
  await load();
}

// ---------- 应用 ----------
async function apps() {
  await loadApps();
  const origin = location.origin;
  const edit = async (a) => {
    let result;
    const ok = await openForm({
      title: a ? `编辑应用：${a.name}` : '接入新应用',
      fields: [
        !a && { name: 'id', label: '应用 ID', placeholder: 'write', hint: '小写字母开头，建好后不能改；也是接口用户名' },
        { name: 'name', label: '名称', value: a?.name, placeholder: '智写无忧' },
        { name: 'kind', label: '类型', type: 'select', value: a?.kind || 'web', options: [{ value: 'web', label: '网站（单点登录 + 余额）' }, { value: 'desktop', label: '桌面软件（授权码）' }] },
        { name: 'redirectUris', label: '登录回调地址', type: 'textarea', rows: 2, value: (a?.redirectUris || []).join('\n'), hint: '网站用；每行一个，完全一致才放行', placeholder: 'https://write.haowu.fun/auth/callback' },
        { name: 'siteUrl', label: '网站地址', value: a?.siteUrl, placeholder: 'https://write.haowu.fun', hint: '账号中心「去使用」跳这里；留空用第一个回调地址的域名' },
        { name: 'intro', label: '一句话介绍', type: 'textarea', rows: 2, value: a?.intro, placeholder: 'AI 改写与润色，粘贴原文选好模式就能改，按次扣点。', hint: '显示在账号中心余额卡片上，告诉用户点数拿去干什么；120 字以内' },
        { name: 'pointsName', label: '余额单位', value: a?.pointsName || '积分' },
        { name: 'welcomePoints', label: '新用户赠送', type: 'number', value: a?.welcomePoints ?? 0, min: 0, step: 1, hint: '第一次从这个应用登录时发' },
        { name: 'licensePrefix', label: '授权码前缀', value: a?.licensePrefix, placeholder: 'PUB', hint: '桌面软件用，2-6 位大写字母' },
        { name: 'trialDays', label: '试用天数', type: 'number', value: a?.trialDays ?? 0, min: 0, step: 1, hint: '0 表示不提供试用' },
        { name: 'offlineDays', label: '离线可用天数', type: 'number', value: a?.offlineDays ?? 14, min: 1, step: 1, hint: '超过这么久没联网续签，软件要求联网' },
        a && { name: 'active', label: '启用', type: 'checkbox', value: a.active }
      ].filter(Boolean),
      onSubmit: async (v) => {
        const body = { ...v, redirectUris: v.redirectUris.split('\n').map((s) => s.trim()).filter(Boolean), welcomePoints: Number(v.welcomePoints), trialDays: Number(v.trialDays), offlineDays: Number(v.offlineDays) };
        result = a ? await api('PUT', `/api/admin/apps/${a.id}`, body) : await api('POST', '/api/admin/apps', body);
      }
    });
    if (!ok) return;
    if (result.secret) showSecret({ title: '应用密钥', message: '只显示这一次。放到应用服务端的环境变量里，不要写进前端代码或仓库。', text: result.secret });
    apps();
  };
  mount(main,
    title('应用', btn('接入新应用', () => edit(null), 'primary')),
    table(['应用', '类型', '配置', ''], appsCache.map((a) => h('tr', {},
      h('td', {}, a.name, h('div', { class: 'mono small muted' }, a.id), !a.active && !a.builtin && pill(['已停用', 'bad'])),
      h('td', {}, a.kind === 'web' ? '网站' : '桌面软件'),
      h('td', { class: 'small' }, a.kind === 'web'
        ? [h('div', {}, `新用户赠送 ${a.welcomePoints} ${a.pointsName}`), a.intro && h('div', { class: 'muted' }, a.intro),
          a.siteUrl && h('div', { class: 'mono muted' }, `网站 ${a.siteUrl}`), a.redirectUris.map((u) => h('div', { class: 'mono muted' }, u))]
        : [h('div', {}, `授权码前缀 ${a.licensePrefix}`), h('div', { class: 'muted' }, `试用 ${a.trialDays} 天 · 离线可用 ${a.offlineDays} 天`)]),
      h('td', { class: 'actions' }, a.builtin ? h('span', { class: 'muted small' }, '内置，会员订单用') : [
        btn('编辑', () => edit(a)),
        btn('重置密钥', async () => {
          if (!await confirmAction({ title: '重置密钥？', message: '旧密钥立即失效，应用服务端要换成新密钥才能继续调用。', confirmText: '重置', danger: true })) return;
          const { secret } = await api('POST', `/api/admin/apps/${a.id}/reset-secret`, {});
          showSecret({ title: '新密钥', message: '只显示这一次。', text: secret });
        }, 'danger')])))),
    h('div', { class: 'card section' },
      h('h2', {}, '接入说明'),
      h('dl', { class: 'kv small' },
        h('dt', {}, '单点登录'), h('dd', { class: 'mono' }, `${origin}/oauth/authorize?client_id=<应用ID>&redirect_uri=<回调地址>&state=<随机串>`),
        h('dt', {}, '换用户信息'), h('dd', { class: 'mono' }, `POST ${origin}/oauth/token  { code, redirect_uri }`),
        h('dt', {}, '扣费'), h('dd', { class: 'mono' }, `POST ${origin}/api/apps/v1/wallet/consume  { userId, amount, idemKey, note }`),
        h('dt', {}, '退回'), h('dd', { class: 'mono' }, `POST ${origin}/api/apps/v1/wallet/refund  { userId, idemKey }`),
        h('dt', {}, '认证'), h('dd', {}, '服务端调用都用 HTTP Basic：用户名 = 应用 ID，密码 = 应用密钥'),
        h('dt', {}, '授权公钥'), h('dd', { class: 'mono' }, `GET ${origin}/api/license/public-key`)),
      h('p', { class: 'muted small' }, '完整说明见仓库 README。')));
}

// ---------- 收款与邮件 ----------
const ALIPAY_PRODUCTS = { auto: '自动（PC电脑/手机端）', page: '电脑网站支付', wap: '手机网站支付', precreate: '当面付扫码' };
const WXPAY_PRODUCTS = { auto: '自动（PC扫码/手机H5）', native: 'Native 扫码支付', h5: 'H5 手机支付' };

async function settings() {
  const s = await api('GET', '/api/admin/settings');
  const editAlipay = async () => {
    const ok = await openForm({
      title: '支付宝官方设置',
      intro: `使用支付宝开放平台 RSA2 接口。异步通知地址：${s.alipay.notifyUrl}`,
      fields: [
        { name: 'enabled', label: '开启支付宝收款', type: 'checkbox', value: s.alipay.enabled },
        {
          name: 'product', label: '接入方式', type: 'select', value: s.alipay.product,
          options: Object.entries(ALIPAY_PRODUCTS).map(([value, label]) => ({ value, label }))
        },
        { name: 'appId', label: 'AppID', value: s.alipay.appId, placeholder: '202100...' },
        { name: 'privateKey', label: '应用私钥（RSA2）', type: 'textarea', rows: 3, placeholder: s.alipay.privateKeyHint || '支持 PEM 或纯 Base64 字符串', hint: '不改就留空' },
        { name: 'alipayPublicKey', label: '支付宝公钥（RSA2）', type: 'textarea', rows: 3, placeholder: s.alipay.alipayPublicKeyHint || '支持 PEM 或纯 Base64 字符串', hint: '不改就留空；注意是「支付宝公钥」不是应用公钥' },
        { name: 'gatewayUrl', label: '网关地址', value: s.alipay.gatewayUrl, hint: '正式环境默认 https://openapi.alipay.com/gateway.do' }
      ],
      onSubmit: (v) => api('PUT', '/api/admin/settings/alipay', v)
    });
    if (ok) { toast('已保存'); settings(); }
  };
  const editWxpay = async () => {
    const ok = await openForm({
      title: '微信支付官方设置（APIv3）',
      intro: `回调通知地址：${s.wxpay.notifyUrl}`,
      fields: [
        { name: 'enabled', label: '开启微信支付收款', type: 'checkbox', value: s.wxpay.enabled },
        {
          name: 'product', label: '接入方式', type: 'select', value: s.wxpay.product,
          options: Object.entries(WXPAY_PRODUCTS).map(([value, label]) => ({ value, label }))
        },
        { name: 'mchid', label: '商户号（mchid）', value: s.wxpay.mchid, placeholder: '1600000000' },
        { name: 'appid', label: '绑定 AppID', value: s.wxpay.appid, placeholder: 'wx...' },
        { name: 'serialNo', label: '商户 API 证书序列号', value: s.wxpay.serialNo, placeholder: '十六进制序列号' },
        { name: 'privateKey', label: '商户私钥（apiclient_key.pem）', type: 'textarea', rows: 3, placeholder: s.wxpay.privateKeyHint || '', hint: '不改就留空' },
        { name: 'apiV3Key', label: 'APIv3 密钥（32 位）', type: 'password', placeholder: s.wxpay.apiV3KeyHint || '', hint: '不改就留空' },
        { name: 'platformPublicKey', label: '微信支付公钥 / 平台证书', type: 'textarea', rows: 3, placeholder: s.wxpay.platformPublicKeyHint || '', hint: '不改就留空；支持微信支付公钥或平台证书 PEM' },
        { name: 'platformSerial', label: '平台公钥 ID / 证书序列号（可选）', value: s.wxpay.platformSerial, placeholder: '如 PUB_KEY_ID_...，留空则不校验序列号' }
      ],
      onSubmit: (v) => api('PUT', '/api/admin/settings/wxpay', v)
    });
    if (ok) { toast('已保存'); settings(); }
  };
  const editSmtp = async () => {
    const ok = await openForm({
      title: '发信邮箱',
      intro: 'QQ 邮箱：设置 → 账号与安全 → 开启 SMTP 服务，密码填授权码（不是 QQ 密码）。配好后注册要邮箱验证码，登录页出现找回密码。',
      fields: [
        { name: 'host', label: 'SMTP 服务器', value: s.smtp.host, placeholder: 'smtp.qq.com' },
        { name: 'port', label: '端口', type: 'number', value: s.smtp.port, hint: '465（SSL）或 587（STARTTLS）' },
        { name: 'user', label: '发件邮箱', type: 'email', value: s.smtp.user },
        { name: 'pass', label: '授权码', type: 'password', placeholder: s.smtp.passHint || '', hint: '不改就留空' },
        { name: 'fromName', label: '发件人名称', value: s.smtp.fromName, placeholder: 'Haowu 通行证' }
      ],
      onSubmit: (v) => api('PUT', '/api/admin/settings/smtp', { ...v, port: Number(v.port) })
    });
    if (ok) { toast('已保存'); settings(); }
  };
  const editShop = async () => {
    const ok = await openForm({
      title: '兑换码购买',
      fields: [
        { name: 'buyUrl', label: '购买链接', value: s.shop.buyUrl, placeholder: 'https://m.tb.cn/...', hint: '账号中心「兑换码」栏显示「去购买兑换码」链接' },
        { name: 'notice', label: '兑换码提示', type: 'textarea', rows: 3, value: s.shop.notice, placeholder: '例如：闲鱼交易，下单前先私聊', hint: '显示在账号中心「兑换码」栏' }
      ],
      onSubmit: (v) => api('PUT', '/api/admin/settings/shop', v)
    });
    if (ok) { toast('已保存'); settings(); }
  };
  mount(main,
    title('收款与邮件'),
    h('div', { class: 'cards-2' },
    h('div', { class: 'card section' },
      h('div', { class: 'section-head' }, h('h2', {}, '支付宝官方'), s.alipay.enabled ? pill(['已开启', 'ok']) : pill(['未开启', ''])),
      h('dl', { class: 'kv' },
        h('dt', {}, '接入方式'), h('dd', {}, ALIPAY_PRODUCTS[s.alipay.product] || s.alipay.product),
        h('dt', {}, 'AppID'), h('dd', { class: 'mono' }, s.alipay.appId || '—'),
        h('dt', {}, '应用私钥'), h('dd', {}, s.alipay.privateKeyHint || '未设置'),
        h('dt', {}, '支付宝公钥'), h('dd', {}, s.alipay.alipayPublicKeyHint || '未设置'),
        h('dt', {}, '异步通知'), h('dd', { class: 'mono small' }, s.alipay.notifyUrl),
        h('dt', {}, '同步返回'), h('dd', { class: 'mono small' }, s.alipay.returnUrl)),
      h('div', { class: 'toolbar' }, btn('修改', editAlipay, 'primary'), btn('测试连接', async () => {
        const r = await api('POST', '/api/admin/settings/alipay/test', {});
        toast(`支付宝接口连接正常（${r.latencyMs} ms）`);
      }))),
    h('div', { class: 'card section' },
      h('div', { class: 'section-head' }, h('h2', {}, '微信支付官方（APIv3）'), s.wxpay.enabled ? pill(['已开启', 'ok']) : pill(['未开启', ''])),
      h('dl', { class: 'kv' },
        h('dt', {}, '接入方式'), h('dd', {}, WXPAY_PRODUCTS[s.wxpay.product] || s.wxpay.product),
        h('dt', {}, '商户号'), h('dd', { class: 'mono' }, s.wxpay.mchid || '—'),
        h('dt', {}, 'AppID'), h('dd', { class: 'mono' }, s.wxpay.appid || '—'),
        h('dt', {}, '证书序列号'), h('dd', { class: 'mono small' }, s.wxpay.serialNo || '—'),
        h('dt', {}, '商户私钥'), h('dd', {}, s.wxpay.privateKeyHint || '未设置'),
        h('dt', {}, 'APIv3 密钥'), h('dd', {}, s.wxpay.apiV3KeyHint || '未设置'),
        h('dt', {}, '平台公钥/证书'), h('dd', {}, s.wxpay.platformPublicKeyHint || '未设置'),
        h('dt', {}, '异步通知'), h('dd', { class: 'mono small' }, s.wxpay.notifyUrl)),
      h('div', { class: 'toolbar' }, btn('修改', editWxpay, 'primary'), btn('测试连接', async () => {
        const r = await api('POST', '/api/admin/settings/wxpay/test', {});
        toast(`微信支付接口连接正常（${r.latencyMs} ms）`);
      }))),
    h('div', { class: 'card section' },
      h('div', { class: 'section-head' }, h('h2', {}, '发信邮箱'), s.smtp.host ? pill(['已配置', 'ok']) : pill(['未配置', ''])),
      h('dl', { class: 'kv' },
        h('dt', {}, '服务器'), h('dd', {}, s.smtp.host ? `${s.smtp.host}:${s.smtp.port}` : '—'),
        h('dt', {}, '发件邮箱'), h('dd', {}, s.smtp.user || '—'),
        h('dt', {}, '授权码'), h('dd', {}, s.smtp.passHint || '未设置')),
      h('div', { class: 'toolbar' }, btn('修改', editSmtp, 'primary'), btn('发测试邮件给我', async () => {
        const r = await api('POST', '/api/admin/settings/smtp/test', {});
        toast(`已发到 ${r.to}`);
      }))),
    h('div', { class: 'card section' },
      h('div', { class: 'section-head' }, h('h2', {}, '运维令牌'), s.ops.set ? pill(['已生成', 'ok']) : pill(['未生成', ''])),
      h('p', { class: 'muted small' }, '给本机的工具箱、Publisher 调 /api/ops/* 用（Authorization: Bearer 令牌）。明文只在生成时显示一次，只放在本机设置里，不要写进任何仓库。'),
      h('dl', { class: 'kv' },
        h('dt', {}, '令牌'), h('dd', { class: 'mono' }, s.ops.hint || '—'),
        h('dt', {}, '生成时间'), h('dd', {}, dt(s.ops.createdAt))),
      h('div', { class: 'toolbar' },
        btn(s.ops.set ? '重置令牌' : '生成令牌', async () => {
          if (s.ops.set && !await confirmAction({ title: '重置运维令牌？', message: '旧令牌立即失效，工具箱和 Publisher 里要换成新令牌。', confirmText: '重置', danger: true })) return;
          const r = await api('POST', '/api/admin/settings/ops-token', {});
          showSecret({ title: '运维令牌', message: '只显示这一次。填到工具箱、Publisher 的通行证设置里。', text: r.token });
          settings();
        }, 'primary'),
        s.ops.set && btn('停用', async () => {
          if (!await confirmAction({ title: '停用运维令牌？', message: '停用后 /api/ops/* 全部拒绝，直到重新生成。', confirmText: '停用', danger: true })) return;
          await api('DELETE', '/api/admin/settings/ops-token');
          settings();
        }, 'danger'))),
    h('div', { class: 'card section' },
      h('h2', {}, '兑换码购买'),
      h('dl', { class: 'kv' },
        h('dt', {}, '购买链接'), h('dd', {}, s.shop.buyUrl || '—'),
        h('dt', {}, '提示'), h('dd', {}, s.shop.notice || '—')),
      h('div', { class: 'toolbar' }, btn('修改', editShop, 'primary')))));
}

// ---------- 会员套餐 + 邀请返利 ----------
async function members() {
  const [{ items }, g] = await Promise.all([api('GET', '/api/admin/member-plans'), api('GET', '/api/admin/growth-settings')]);
  const apps = webApps();
  const edit = async (p) => {
    const old = Object.fromEntries((p?.grants || []).map((x) => [x.appId, x.points]));
    const ok = await openForm({
      title: p ? `编辑套餐：${p.name}` : '新建会员套餐',
      intro: p ? '改价只影响之后的新订单；改权益从下一期发放起生效。' : '会员按每 30 天一期给各应用发点数，最后不足 30 天的一期按天折算。',
      fields: [
        { name: 'name', label: '名称', value: p?.name, placeholder: '月卡' },
        { name: 'description', label: '说明（可不填）', value: p?.description, placeholder: '适合偶尔用一用' },
        { name: 'price', label: '价格（元）', type: 'number', value: p ? (p.priceCents / 100).toFixed(2) : '', step: '0.01', min: '0.01' },
        { name: 'durationDays', label: '天数', type: 'number', value: p?.durationDays ?? 30, min: 1, step: 1, hint: '30 / 90 / 365…' },
        ...apps.map((a) => ({ name: `g_${a.id}`, label: `每 30 天送「${a.name}」${a.pointsName}`, type: 'number', value: old[a.id] ?? 0, min: 0, step: 1 })),
        { name: 'sort', label: '排序', type: 'number', value: p?.sort ?? 0, hint: '数字小的排前面', step: 1 },
        { name: 'active', label: '上架', type: 'checkbox', value: p ? p.active : true }
      ],
      onSubmit: (v) => {
        const grants = Object.fromEntries(apps.map((a) => [a.id, Number(v[`g_${a.id}`] || 0)]).filter(([, n]) => n > 0));
        const body = { name: v.name, description: v.description, priceCents: Math.round(Number(v.price) * 100), durationDays: Number(v.durationDays), grants, sort: Number(v.sort || 0), active: v.active };
        return p ? api('PUT', `/api/admin/member-plans/${p.id}`, body) : api('POST', '/api/admin/member-plans', body);
      }
    });
    if (ok) members();
  };
  const r = g.referral;
  const editReferral = async () => {
    const reward = Object.fromEntries((r.reward || []).map((x) => [x.appId, x.points]));
    const invitee = Object.fromEntries((r.invitee || []).map((x) => [x.appId, x.points]));
    const active = apps.filter((a) => a.active);
    if (!active.length) { toast('请先在「应用」里接入网站应用', 'error'); return; }
    const ok = await openForm({
      title: '邀请返利',
      intro: '按网站分别发点数，可以几个网站同时发，0 表示不发。邀请人奖励在被邀请人第一笔在线支付到账时发（同一个被邀请人只奖励一次，手动确认收款不算）；被邀请人奖励在注册时发。',
      fields: active.flatMap((a) => [
        { name: `r_${a.id}`, label: `邀请人得「${a.name}」${a.pointsName}`, type: 'number', value: reward[a.id] ?? 0, min: 0, step: 1, half: true },
        { name: `i_${a.id}`, label: `被邀请人注册送「${a.name}」${a.pointsName}`, type: 'number', value: invitee[a.id] ?? 0, min: 0, step: 1, half: true }
      ]),
      onSubmit: (v) => api('PUT', '/api/admin/settings/referral', {
        reward: Object.fromEntries(active.map((a) => [a.id, Number(v[`r_${a.id}`] || 0)])),
        invitee: Object.fromEntries(active.map((a) => [a.id, Number(v[`i_${a.id}`] || 0)]))
      })
    });
    if (ok) { toast('已保存'); members(); }
  };
  const list = (items) => (items?.length ? items.map((x) => h('div', {}, `${x.appName} +${x.points} ${x.pointsName}`)) : '不发');
  mount(main,
    title('会员套餐', btn('新建套餐', () => edit(null), 'primary')),
    h('p', { class: 'muted small' }, '一张会员覆盖多个网站应用：开通后立刻发第一期点数，之后每 30 天一期，直到到期。用户可以同时有几个套餐，权益叠加。用户在 /members 和账号中心购买。'),
    table(['套餐', '价格', '天数', '每 30 天', '会员中', '状态', ''], items.map((p) => h('tr', {},
      h('td', {}, p.name, p.description && h('div', { class: 'muted small' }, p.description)),
      h('td', { class: 'num' }, money(p.priceCents)), h('td', { class: 'num' }, p.durationDays),
      h('td', { class: 'small' }, p.grants.length ? p.grants.map((x) => h('div', {}, `${x.appName} ${x.points}`)) : '—'),
      h('td', { class: 'num' }, p.activeMembers),
      h('td', {}, p.active ? pill(['上架', 'ok']) : pill(['下架', ''])),
      h('td', { class: 'actions' }, btn('编辑', () => edit(p))))), '还没有套餐'),
    h('div', { class: 'card section' },
      h('h2', {}, '邀请返利'),
      h('p', { class: 'muted small' }, '按网站分别发点数。邀请人在被邀请人第一笔在线支付到账后得，被邀请人注册即得。'),
      h('dl', { class: 'kv' },
        h('dt', {}, '邀请人'), h('dd', {}, list(r.reward)),
        h('dt', {}, '被邀请人'), h('dd', {}, list(r.invitee))),
      h('div', { class: 'toolbar' }, btn('修改', editReferral, 'primary'))));
}

// ---------- 引流口令 ----------
const rewardText = (x) => (x.rewardKind === 'points' ? `${x.appName || x.appId} ${x.points} 点` : `会员「${x.planName || x.planId}」${x.days} 天`);

async function rewardFields(v = {}) {
  const { items: plans } = await api('GET', '/api/admin/member-plans');
  return [
    { name: 'rewardKind', label: '奖励', type: 'select', value: v.rewardKind || 'points', options: [{ value: 'points', label: '某应用点数' }, { value: 'member', label: '会员天数' }] },
    { name: 'appId', label: '应用', type: 'select', value: v.appId, options: appOptions((a) => a.kind === 'web'), when: (x) => x.rewardKind === 'points' },
    { name: 'points', label: '点数', type: 'number', value: v.points || '', min: 1, step: 1, when: (x) => x.rewardKind === 'points' },
    { name: 'planId', label: '会员套餐', type: 'select', value: v.planId, options: plans.map((p) => ({ value: p.id, label: p.name })), when: (x) => x.rewardKind === 'member' },
    { name: 'days', label: '会员天数', type: 'number', value: v.days || '', min: 1, step: 1, when: (x) => x.rewardKind === 'member' }
  ];
}
const rewardBody = (v) => (v.rewardKind === 'points'
  ? { rewardKind: 'points', appId: v.appId, points: Number(v.points) }
  : { rewardKind: 'member', planId: Number(v.planId), days: Number(v.days) });

async function promos() {
  const [{ items }, g, { items: plans }] = await Promise.all([api('GET', '/api/admin/promos'), api('GET', '/api/admin/growth-settings'), api('GET', '/api/admin/member-plans')]);
  const edit = async (p) => {
    const ok = await openForm({
      title: p ? `编辑口令：${p.code}` : '新建引流口令',
      intro: '多人共用一个口令，每人只能领一次。用户在账号中心「兑换码 / 口令」框里输入。',
      fields: [
        { name: 'code', label: '口令', value: p?.code, placeholder: '领资料', hint: '2-24 位字母、数字或汉字，不分大小写' },
        { name: 'channel', label: '渠道', value: p?.channel, placeholder: 'xhs', hint: '小写字母数字；领口令的人没有来源渠道时记到这个渠道' },
        ...await rewardFields(p || {}),
        { name: 'maxUses', label: '总次数上限', type: 'number', value: p?.maxUses ?? '', min: 1, step: 1, hint: '留空不限' },
        { name: 'expiresAt', label: '到期日', type: 'date', value: p?.expiresAt ? dt(p.expiresAt, false) : '', hint: '留空长期有效' },
        { name: 'note', label: '备注', value: p?.note },
        { name: 'active', label: '启用', type: 'checkbox', value: p ? p.active : true }
      ],
      onSubmit: (v) => {
        const body = {
          code: v.code, channel: v.channel, ...rewardBody(v), note: v.note, active: v.active,
          maxUses: v.maxUses === '' ? null : Number(v.maxUses),
          expiresAt: v.expiresAt ? new Date(`${v.expiresAt}T23:59:59+08:00`).toISOString() : null
        };
        return p ? api('PUT', `/api/admin/promos/${p.id}`, body) : api('POST', '/api/admin/promos', body);
      }
    });
    if (ok) promos();
  };
  const d = g.promoDefaults;
  const editDefaults = async () => {
    const ok = await openForm({
      title: '引流口令默认奖励',
      intro: 'Publisher「引流口令」一键建码（运维接口）时按这个奖励建。',
      fields: [
        ...await rewardFields(d || {}),
        { name: 'maxUses', label: '总次数上限', type: 'number', value: d?.maxUses ?? '', min: 1, step: 1, hint: '留空不限' },
        { name: 'validDays', label: '有效天数', type: 'number', value: d?.validDays ?? '', min: 1, step: 1, hint: '从建码起算，留空长期有效' }
      ],
      onSubmit: (v) => api('PUT', '/api/admin/settings/promo-defaults', {
        ...rewardBody(v), maxUses: v.maxUses === '' ? null : Number(v.maxUses), validDays: v.validDays === '' ? null : Number(v.validDays)
      })
    });
    if (ok) { toast('已保存'); promos(); }
  };
  const status = (p) => {
    if (!p.active) return pill(['已停用', '']);
    if (p.expiresAt && new Date(p.expiresAt) <= new Date()) return pill(['已过期', 'warn']);
    if (p.maxUses && p.uses >= p.maxUses) return pill(['已领完', 'warn']);
    return pill(['启用', 'ok']);
  };
  mount(main,
    title('引流口令',
      items.length > 0 && btn('全部删除', async () => {
        const used = items.reduce((n, p) => n + p.uses, 0);
        if (!await confirmAction({
          title: `删除全部 ${items.length} 个口令？`,
          message: `领取记录（共 ${used} 次）会一起删掉：已发的奖励不收回，渠道统计里的「口令领取」会清零；以后再建同名口令，领过的人能再领一次。Publisher 里点「在通行证创建这些口令」可以重新建。`,
          confirmText: '全部删除', danger: true
        })) return;
        const r = await api('DELETE', '/api/admin/promos');
        toast(`已删除 ${r.deleted} 个口令`);
        promos();
      }, 'danger'),
      btn('新建口令', () => edit(null), 'primary')),
    h('p', { class: 'muted small' }, '在文章、视频、主页简介里放口令，用户在账号中心兑换框输入领取。配合 /go/<渠道>?to=/members 的链接可以按渠道看注册和收入（「渠道」页）。'),
    table(['口令', '渠道', '奖励', '已领 / 上限', '到期', '状态', ''], items.map((p) => h('tr', {},
      h('td', { class: 'mono' }, p.code, p.note && h('div', { class: 'muted small' }, p.note)),
      h('td', {}, p.channel || '—'), h('td', {}, rewardText(p)),
      h('td', { class: 'num' }, `${p.uses} / ${p.maxUses ?? '不限'}`),
      h('td', { class: 'num' }, p.expiresAt ? dt(p.expiresAt, false) : '长期'),
      h('td', {}, status(p)),
      h('td', { class: 'actions' },
        btn('编辑', () => edit(p)),
        btn('删除', async () => {
          const message = p.uses === 0 ? '还没人领过。'
            : `已有 ${p.uses} 人领过，领取记录会一起删掉：已发的奖励不收回，渠道统计里的「口令领取」会少掉；以后再建同名口令，领过的人能再领一次。`;
          if (!await confirmAction({ title: `删除口令「${p.code}」？`, message, confirmText: '删除', danger: true })) return;
          await api('DELETE', `/api/admin/promos/${p.id}`);
          promos();
        }, 'danger')))), '还没有口令'),
    h('div', { class: 'card section' },
      h('div', { class: 'section-head' }, h('h2', {}, '默认奖励'), d ? pill(['已设置', 'ok']) : pill(['未设置', 'warn'])),
      h('p', { class: 'muted small' }, 'Publisher 一键建口令时用。'),
      h('dl', { class: 'kv' },
        h('dt', {}, '奖励'), h('dd', {}, d ? rewardText({ ...d, appName: appsCache.find((a) => a.id === d.appId)?.name, planName: plans.find((x) => x.id === d.planId)?.name }) : '—'),
        h('dt', {}, '次数上限'), h('dd', {}, d ? (d.maxUses ?? '不限') : '—'),
        h('dt', {}, '有效期'), h('dd', {}, d ? (d.validDays ? `${d.validDays} 天` : '长期') : '—')),
      h('div', { class: 'toolbar' }, btn('修改', editDefaults, 'primary'))));
}

// ---------- 渠道 ----------
async function channels() {
  const { items } = await api('GET', '/api/admin/channels');
  const pair = (a, b, fmt = (x) => x) => h('td', { class: 'num' }, fmt(a), h('span', { class: 'muted' }, ` / ${fmt(b)}`));
  mount(main,
    title('渠道'),
    h('p', { class: 'muted small' }, '用户按注册时的来源渠道归属（/go/<渠道> 链接记的，或领口令时补的）。收入只算在线支付到账。每格是「近 7 天 / 近 30 天」。'),
    table(['渠道', '注册', '口令领取', '付费人数', '收入'], items.map((c) => h('tr', {},
      h('td', { class: 'mono' }, c.channel),
      pair(c.signups7, c.signups30), pair(c.promoUses7, c.promoUses30), pair(c.payers7, c.payers30), pair(c.revenue7Cents, c.revenue30Cents, money))), '还没有渠道数据'),
    h('div', { class: 'card section' },
      h('h2', {}, '导流链接'),
      h('p', { class: 'small' }, '在内容里放：', h('span', { class: 'mono' }, `${location.origin}/go/xhs?to=/members`)),
      h('p', { class: 'muted small' }, '渠道名用小写字母、数字、横线；to 只能是本站路径（默认 /members），比如 /publisher。来源记 30 天。')));
}

// ---------- 日志 ----------
async function audit() {
  const { items } = await api('GET', '/api/admin/audit');
  mount(main, title('操作日志'),
    table(['时间', '操作人', '操作', '对象', '详情', 'IP'], items.map((a) => h('tr', {},
      h('td', { class: 'num' }, dt(a.createdAt)), h('td', {}, a.actorEmail || '—'), h('td', { class: 'mono small' }, a.action),
      h('td', { class: 'mono small' }, a.target), h('td', { class: 'small' }, Object.keys(a.detail).length ? JSON.stringify(a.detail) : ''),
      h('td', { class: 'mono small' }, a.ip)))));
}

// ---------- 窄屏侧栏：抽屉 ----------
const shell = document.getElementById('shell');
const menuBtn = document.getElementById('menu-btn');
function setNav(open) {
  shell.classList.toggle('nav-open', open);
  menuBtn.setAttribute('aria-expanded', String(open));
}
menuBtn.addEventListener('click', () => setNav(!shell.classList.contains('nav-open')));
document.getElementById('side-backdrop').addEventListener('click', () => setNav(false));
document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && shell.classList.contains('nav-open')) setNav(false); });

const VIEWS = { overview, users, orders, products, redeem, licenses, members, promos, channels, apps, settings, audit };

async function route() {
  const name = location.hash.slice(1) in VIEWS ? location.hash.slice(1) : 'overview';
  document.querySelectorAll('#nav a').forEach((a) => {
    if (a.getAttribute('href') === `#${name}`) {
      a.setAttribute('aria-current', 'page');
      document.getElementById('crumb').textContent = a.textContent.trim();
    } else a.removeAttribute('aria-current');
  });
  setNav(false);
  const token = ++routeSeq;
  const view = h('div', { class: 'view' });
  main = view;
  try {
    await VIEWS[name]();
  } catch (err) {
    mount(view, h('p', { class: 'form-error' }, err.message));
  }
  if (token !== routeSeq) return;
  mount(mainEl, view);
  window.scrollTo(0, 0);
}

(async () => {
  if (!(location.hash.slice(1) in VIEWS) || location.hash === '#overview') {
    summaryPrefetch = api('GET', '/api/admin/summary');
    summaryPrefetch.catch(() => {});
  }
  try {
    const [me, cfg] = await Promise.all([api('GET', '/api/me'), api('GET', '/api/config'), loadApps()]);
    if (me.user.role !== 'admin') {
      mount(main, h('p', {}, '需要管理员权限。'));
      return;
    }
    const who = document.getElementById('who');
    who.title = me.user.email;
    mount(who, h('span', { class: 'avatar', 'aria-hidden': 'true' }, [...(me.user.displayName || me.user.email)][0].toUpperCase()), h('span', { class: 'name' }, me.user.email));
    document.querySelectorAll('.site-name').forEach((el) => { el.textContent = cfg.siteName; });
  } catch (err) {
    if (err.status === 401) location.replace(`/login?next=${encodeURIComponent('/admin' + location.hash)}`);
    else mount(main, h('p', { class: 'form-error' }, err.message));
    return;
  }
  window.addEventListener('hashchange', route);
  route();
})();
