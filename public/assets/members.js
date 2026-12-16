import { api, copy, dt, h, money, mount, toast } from './ui.js';
import { startPay } from './pay.js';

const grid = document.getElementById('plan-grid');
const params = new URLSearchParams(location.search);
let state = { config: null, plans: [], me: null, invite: null };

async function load() {
  const [config, plans] = await Promise.all([api('GET', '/api/config'), api('GET', '/api/members/plans')]);
  let me = null;
  let invite = null;
  try {
    [me, invite] = await Promise.all([api('GET', '/api/me'), api('GET', '/api/me/invite')]);
  } catch (err) {
    if (err.status !== 401) throw err;
  }
  state = { config, plans: plans.items, me, invite };
}

const perDay = (p) => p.priceCents / p.durationDays;
const durationText = (days) => (days % 365 === 0 ? `${days / 365} 年` : days % 30 === 0 ? `${days / 30} 个月` : `${days} 天`);

function renderHeader() {
  document.querySelectorAll('.site-name').forEach((el) => { el.textContent = state.config.siteName; });
  const acct = document.getElementById('acct');
  if (state.me) {
    acct.textContent = '账号中心';
    acct.href = '/';
  }
  // 会员卡上的应用名取自在售套餐
  const names = [...new Set(state.plans.flatMap((p) => p.grants.map((g) => g.appName)))];
  mount(document.getElementById('pass-apps'), names.map((n) => h('span', {}, n)));
  if (state.me) document.getElementById('pass-no').textContent = `No. ${String(state.me.user.id).padStart(4, '0')}`;
}

function planCard(p, best) {
  const mine = state.me?.memberships.find((m) => m.planId === p.id && m.active);
  const focus = params.get('plan') === String(p.id);
  const pay = state.config.payment;
  let action;
  if (!state.me) {
    const next = `/members?plan=${p.id}`;
    action = h('a', { class: `btn ${best ? 'primary' : ''}`, href: `/login?mode=register&next=${encodeURIComponent(next)}` }, '登录后开通');
  } else if (pay.enabled) {
    action = h('button', { class: `btn ${best ? 'primary' : ''}`, type: 'button', onclick: (e) => buy(e.currentTarget, p) }, mine ? '续费' : '开通');
  } else if (state.config.shop.buyUrl) {
    action = h('a', { class: 'btn', href: state.config.shop.buyUrl, target: '_blank', rel: 'noopener' }, '买兑换码');
  } else {
    action = h('button', { class: 'btn', type: 'button', disabled: true }, '暂未开通在线支付');
  }
  return h('article', { class: `plan${best ? ' best' : ''}${focus ? ' focus' : ''}`, id: `plan-${p.id}` },
    best && h('span', { class: 'ribbon' }, '最划算'),
    h('h3', {}, p.name),
    h('p', { class: 'desc' }, p.description || `${durationText(p.durationDays)}会员`),
    h('div', { class: 'price' }, h('strong', {}, money(p.priceCents)), h('span', {}, `/ ${durationText(p.durationDays)}`)),
    h('span', { class: 'perday' }, `约 ${money(perDay(p))} / 天`),
    h('ul', {},
      p.grants.map((g) => h('li', {}, `每 30 天 ${g.appName} ${g.points} ${g.pointsName}`)),
      h('li', {}, `有效 ${p.durationDays} 天，到期不自动扣费`)),
    action,
    mine && h('span', { class: 'mine' }, `你的会员到 ${dt(mine.expiresAt, false)}`));
}

function renderPlans() {
  const { plans, config } = state;
  if (!plans.length) {
    mount(grid, h('p', { class: 'muted' }, '会员套餐还在准备，敬请期待。'));
    return;
  }
  // 两个以上套餐时，日均最便宜的标「最划算」
  const cheapest = plans.length > 1 ? plans.reduce((a, b) => (perDay(b) < perDay(a) ? b : a)) : null;
  mount(grid, plans.map((p) => planCard(p, p === cheapest)));
  const note = document.getElementById('pay-note');
  note.textContent = config.payment.enabled
    ? `支持${config.payment.methods.map((m) => ({ alipay: '支付宝', wechat: '微信支付' }[m])).join('、')}`
    : '在线支付暂未开通，可以买兑换码';
}

function inviteRule(r) {
  const parts = [];
  if (r.rewardPoints > 0) parts.push(`好友第一次在线付款后，你得 ${r.rewardPoints} ${r.pointsName}（${r.appName}）`);
  if (r.inviteePoints > 0) parts.push(`好友注册就送 ${r.inviteePoints} ${r.pointsName}（${r.appName}）`);
  return parts.length ? `好友用你的链接注册：${parts.join('；')}。每位好友奖励一次。` : '好友用你的链接注册后会记在你名下。';
}

const rewardedText = (inv) => inv.rewardedPoints.length
  ? inv.rewardedPoints.map((x) => `${x.points} ${x.pointsName}（${x.appName}）`).join('、')
  : '';

function renderInvite() {
  const box = document.getElementById('invite-box');
  const inv = state.invite;
  if (!inv) return;
  document.getElementById('invite-rule').textContent = inviteRule(inv.reward);
  mount(box,
    h('div', { class: 'link' },
      h('input', { value: inv.url, readonly: true, 'aria-label': '我的邀请链接', onfocus: (e) => e.currentTarget.select() }),
      h('button', { class: 'btn primary', type: 'button', onclick: () => copy(inv.url) }, '复制')),
    h('div', { class: 'stats' },
      h('span', {}, h('strong', {}, inv.invited), '已邀请'),
      h('span', {}, h('strong', {}, inv.rewardedPoints.reduce((n, x) => n + x.points, 0)), '获得奖励点数')));
}

async function buy(button, p) {
  await startPay({
    button,
    methods: state.config.payment.methods,
    title: `开通 ${p.name}（${money(p.priceCents)}）`,
    create: (method) => api('POST', '/api/orders', { planId: p.id, method }),
    onPaid: async () => {
      await load();
      render();
    }
  });
}

function render() {
  renderHeader();
  renderPlans();
  renderInvite();
}

(async () => {
  try {
    await load();
  } catch (err) {
    mount(grid, h('p', { class: 'form-error' }, err.message));
    return;
  }
  render();
  // 登录回来自动接着买刚才选的套餐
  const planId = params.get('plan');
  const target = planId && state.plans.find((p) => String(p.id) === planId);
  if (target) {
    document.getElementById(`plan-${target.id}`)?.scrollIntoView({ block: 'center' });
    history.replaceState(null, '', location.pathname + location.hash);
    if (state.me && state.config.payment.enabled) buy(null, target).catch((err) => toast(err.message, 'error'));
  } else if (location.hash) {
    document.getElementById(location.hash.slice(1))?.scrollIntoView();
  }
})();
