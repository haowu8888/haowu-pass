import { api, h, money, mount } from './ui.js';

const box = document.getElementById('prices');
const durationText = (days) => (days == null ? '永久' : days % 365 === 0 ? `${days / 365} 年` : days % 30 === 0 ? `${days / 30} 个月` : `${days} 天`);

function card(p, best) {
  return h('div', { class: `p-price${best ? ' best' : ''}` },
    best && h('span', { class: 'ribbon' }, '推荐'),
    h('h3', {}, p.name),
    h('div', { class: 'amount' }, money(p.priceCents), h('small', {}, p.durationDays == null ? '一次买断' : `/ ${durationText(p.durationDays)}`)),
    h('ul', {},
      h('li', {}, `${p.plan} · 全部功能`),
      h('li', {}, `最多 ${p.maxDevices} 台电脑`),
      h('li', {}, p.durationDays == null ? '永久有效' : `${durationText(p.durationDays)}有效，续费接着算`),
      p.description && h('li', {}, p.description)),
    h('a', { class: `btn${best ? ' primary' : ''}`, href: '/#shop' }, '购买授权'));
}

(async () => {
  try {
    const me = await api('GET', '/api/me');
    const acct = document.getElementById('acct');
    acct.textContent = '账号中心';
    acct.href = '/';
    if (me.licenses.some((l) => l.appId === 'publisher')) acct.textContent = '我的授权';
  } catch {
    // 未登录
  }
  try {
    const { items } = await api('GET', '/api/products?app=publisher');
    const list = items.filter((p) => p.kind === 'license');
    if (!list.length) {
      mount(box, h('p', { class: 'muted' }, '正式价格马上公布，先下载免费试用吧。'));
      return;
    }
    // 多个套餐时推荐永久版，没有永久版就推荐时长最长的
    const best = list.length > 1 ? (list.find((p) => p.durationDays == null) || [...list].sort((a, b) => b.durationDays - a.durationDays)[0]) : null;
    mount(box, list.map((p) => card(p, p === best)));
  } catch (err) {
    mount(box, h('p', { class: 'muted' }, `价格暂时没读到：${err.message}`));
  }
})();
