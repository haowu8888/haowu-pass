// 三个页面共用：请求、建 DOM、弹窗、提示、格式化。全部用 textContent 写入，不拼 HTML
export async function api(method, path, body) {
  const opts = { method, headers: {} };
  if (body !== undefined) {
    opts.headers['Content-Type'] = 'application/json';
    opts.body = JSON.stringify(body);
  }
  let res;
  try {
    res = await fetch(path, opts);
  } catch {
    throw Object.assign(new Error('网络连接失败，请检查网络后重试'), { code: 'NETWORK' });
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data.error?.message || `请求失败（${res.status}）`);
    err.code = data.error?.code;
    err.status = res.status;
    err.data = data.error;
    throw err;
  }
  return data;
}

export function h(tag, props = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props || {})) {
    if (v === undefined || v === null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k === 'dataset') Object.assign(el.dataset, v);
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'value') el.value = v;
    else if (v === true) el.setAttribute(k, '');
    else el.setAttribute(k, v);
  }
  for (const c of children.flat(Infinity)) {
    if (c === null || c === undefined || c === false) continue;
    el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return el;
}

export function mount(target, ...children) {
  target.replaceChildren(...children.flat(Infinity).filter((c) => c !== null && c !== undefined && c !== false));
}

let toastHost;
export function toast(message, kind = 'ok') {
  toastHost ||= document.body.appendChild(h('div', { class: 'toasts', role: 'status', 'aria-live': 'polite' }));
  const el = h('div', { class: `toast ${kind}` }, message);
  toastHost.append(el);
  setTimeout(() => el.remove(), kind === 'error' ? 6000 : 3500);
}

/**
 * 数据表格。head 是列名数组，rows 是 <tr> 数组；每个单元格带 data-label，
 * 窄屏下（.stack）每行变成一张卡片，列名显示在左边，页面不会横向滚动。
 */
export function dataTable(head, rows, { empty = '暂无数据', stack = true, cls = '' } = {}) {
  const list = rows.flat(Infinity).filter(Boolean);
  for (const tr of list) {
    [...tr.children].forEach((td, i) => {
      if (td.dataset.label === undefined && head[i]) td.dataset.label = head[i];
      // 内容包一层，窄屏两栏（列名 | 内容）时多段内容不会被拆到列名那一栏
      if (stack && !td.classList.contains('actions') && td.childNodes.length) td.replaceChildren(h('div', { class: 'cell' }, ...td.childNodes));
    });
  }
  return h('div', { class: `table-wrap${stack ? ' stack' : ''}${cls ? ` ${cls}` : ''}` }, h('table', {},
    h('thead', {}, h('tr', {}, head.map((c) => h('th', {}, c)))),
    h('tbody', {}, list.length ? list : h('tr', {}, h('td', { colspan: head.length, class: 'empty' }, empty)))));
}

/** [{ appName, points, pointsName }] → 「智写无忧 50 积分、显影 30 点」 */
export function pointsText(list) {
  return (list || []).map((x) => `${x.appName} ${x.points} ${x.pointsName}`).join('、');
}

/** 邀请规则文案：reward 给邀请人，invitee 给被邀请人，都按网站应用列 */
export function inviteRuleText(cfg) {
  const parts = [];
  if (cfg?.reward?.length) parts.push(`好友第一次在线付款后，你得 ${pointsText(cfg.reward)}`);
  if (cfg?.invitee?.length) parts.push(`好友注册就送 ${pointsText(cfg.invitee)}`);
  return parts.length ? `好友用你的链接注册：${parts.join('；')}。每位好友奖励一次。` : '好友用你的链接注册后会记在你名下。';
}

export function money(cents) {
  return `¥${(Number(cents) / 100).toFixed(2)}`;
}

export function dt(iso, withTime = true) {
  if (!iso) return '—';
  const d = new Date(iso);
  const p = (n) => String(n).padStart(2, '0');
  const date = `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
  return withTime ? `${date} ${p(d.getHours())}:${p(d.getMinutes())}` : date;
}

export function duration(days) {
  if (days === null || days === undefined || days === '') return '永久';
  if (days % 365 === 0) return `${days / 365} 年`;
  if (days % 30 === 0) return `${days / 30} 个月`;
  return `${days} 天`;
}

export async function copy(text) {
  try {
    await navigator.clipboard.writeText(text);
    toast('已复制');
  } catch {
    toast('复制失败，请手动选中复制', 'error');
  }
}

/**
 * 表单弹窗。fields: [{ name, label, type: text|number|password|email|select|checkbox|textarea|checks, value, options, hint, placeholder, required, half }]
 * half: true 的字段宽屏时两个并排一行。
 * onSubmit(values) 抛错时弹窗不关、显示错误；返回 true 关闭。
 */
export function openForm({ title, intro, fields, submitText = '保存', danger = false, onSubmit }) {
  return new Promise((resolve) => {
    const error = h('p', { class: 'form-error', hidden: true });
    const entries = fields.map((f) => {
      const id = `f-${f.name}`;
      let input;
      let row;
      if (f.type === 'select') {
        input = h('select', { id, name: f.name }, f.options.map((o) => h('option', { value: o.value, selected: String(o.value) === String(f.value ?? '') }, o.label)));
      } else if (f.type === 'textarea') {
        input = h('textarea', { id, name: f.name, rows: f.rows || 4, placeholder: f.placeholder }, f.value ?? '');
      } else if (f.type === 'checkbox') {
        input = h('input', { id, name: f.name, type: 'checkbox', checked: Boolean(f.value) });
        row = h('label', { class: 'check' }, input, f.label, f.hint && h('small', {}, f.hint));
      } else if (f.type === 'checks') {
        const boxes = f.options.map((o) => h('label', { class: 'check inline' },
          h('input', { type: 'checkbox', value: o.value, checked: (f.value || []).includes(o.value) }), o.label));
        input = { checks: boxes.map((b) => b.querySelector('input')) };
        row = h('fieldset', { class: 'field' }, h('legend', {}, f.label), h('div', { class: 'checks' }, boxes), f.hint && h('small', {}, f.hint));
      } else {
        input = h('input', { id, name: f.name, type: f.type || 'text', value: f.value ?? '', placeholder: f.placeholder, required: f.required, autocomplete: f.autocomplete || 'off', step: f.step, min: f.min });
      }
      row ||= h('div', { class: `field${f.half ? ' half' : ''}` }, h('label', { for: id }, f.label), input, f.hint && h('small', {}, f.hint));
      return { field: f, input, row };
    });
    const readValues = (includeHidden = false) => {
      const values = {};
      for (const { field, input, row } of entries) {
        if (!includeHidden && row.hidden) continue;
        if (input.checks) values[field.name] = input.checks.filter((c) => c.checked).map((c) => c.value);
        else values[field.name] = input.type === 'checkbox' ? input.checked : input.value.trim();
      }
      return values;
    };
    const syncVisibility = () => {
      const vals = readValues(true);
      for (const { field, input, row } of entries) {
        if (!field.when) continue;
        const show = Boolean(field.when(vals));
        row.hidden = !show;
        if (input.checks) input.checks.forEach((c) => { c.disabled = !show; });
        else input.disabled = !show;
      }
    };
    syncVisibility();
    const submit = h('button', { class: `btn ${danger ? 'danger' : 'primary'}`, type: 'submit' }, submitText);
    const form = h('form', { method: 'dialog' },
      h('h2', {}, title),
      intro && h('p', { class: 'muted' }, intro),
      entries.map((e) => e.row),
      error,
      h('div', { class: 'actions' },
        h('button', { class: 'btn', type: 'button', onclick: () => dialog.close('cancel') }, '取消'),
        submit));
    const dialog = h('dialog', { class: 'dialog' }, form);
    form.addEventListener('change', syncVisibility);
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const values = readValues(false);
      submit.disabled = true;
      error.hidden = true;
      try {
        const out = await onSubmit(values);
        dialog.close('ok');
        resolve(out ?? true);
      } catch (err) {
        error.textContent = err.message;
        error.hidden = false;
      } finally {
        submit.disabled = false;
      }
    });
    dialog.addEventListener('close', () => {
      if (dialog.returnValue !== 'ok') resolve(null);
      dialog.remove();
    });
    document.body.append(dialog);
    dialog.showModal();
    dialog.querySelector('input:not([type=checkbox]), select, textarea')?.focus();
  });
}

export function confirmAction({ title, message, confirmText = '确定', danger = false }) {
  return openForm({ title, intro: message, fields: [], submitText: confirmText, danger, onSubmit: async () => true });
}

/** 展示一段只显示一次的文字（密钥、兑换码），带复制按钮 */
export function showSecret({ title, message, text }) {
  const dialog = h('dialog', { class: 'dialog' },
    h('h2', {}, title),
    h('p', { class: 'muted' }, message),
    h('textarea', { class: 'secret', readonly: true, rows: Math.min(12, text.split('\n').length + 1) }, text),
    h('div', { class: 'actions' },
      h('button', { class: 'btn', type: 'button', onclick: () => copy(text) }, '复制'),
      h('button', { class: 'btn primary', type: 'button', onclick: () => dialog.close() }, '我已保存')));
  dialog.addEventListener('close', () => dialog.remove());
  document.body.append(dialog);
  dialog.showModal();
}

/** 按钮点击执行异步操作：执行期间禁用按钮，出错弹提示 */
export async function run(button, fn) {
  if (button?.disabled) return;
  if (button) button.disabled = true;
  try {
    await fn();
  } catch (err) {
    toast(err.message, 'error');
  } finally {
    if (button) button.disabled = false;
  }
}
