// 账号中心和会员页共用的付款流程：选付款方式 → 跳支付页或弹扫码框 → 轮询到账
import { api, h, money, openForm, run, toast } from './ui.js';

export const METHOD_LABEL = { alipay: '支付宝', wechat: '微信支付' };

export async function chooseMethod(methods, title) {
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

export function showQrPay({ order, method, qrCode, onPaid }) {
  const label = METHOD_LABEL[method] || method;
  let timer = null;
  let checking = false;
  const checkNow = async () => {
    if (checking) return false;
    checking = true;
    try {
      const r = await api('POST', `/api/orders/${order.id}/sync`, {});
      if (r.order.status === 'paid') {
        clearInterval(timer);
        dialog.close();
        toast('付款成功，已到账');
        await onPaid?.();
        return true;
      }
      return false;
    } finally {
      checking = false;
    }
  };
  // 二维码生成脚本只在扫码付款时才加载，首屏少一个请求
  const qrImg = h('img', { class: 'qr', alt: `${label}收款二维码` });
  import('./qr.js').then((m) => { qrImg.src = m.qrSvgDataUrl(qrCode); }).catch(() => toast('二维码加载失败，请刷新重试', 'error'));
  const dialog = h('dialog', { class: 'dialog qr-dialog' },
    h('h2', {}, `${label}扫码付款`),
    h('p', { class: 'muted small' }, `${order.name} · `, h('strong', {}, money(order.amountCents))),
    h('div', { class: 'qr-wrap' }, qrImg),
    h('p', { class: 'muted small' }, `请打开${label}扫一扫完成付款，付款后自动到账`),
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

/**
 * 下单并去付款。create(method) 返回 { order, payUrl, qrCode }；
 * 电脑网站/H5 直接跳走，扫码类先 onCreated（刷新列表）再弹扫码框。
 */
export async function startPay({ button, methods, title, create, onCreated, onPaid }) {
  const method = await chooseMethod(methods, title);
  if (!method) return;
  await run(button, async () => {
    const { order, payUrl, qrCode } = await create(method);
    if (payUrl) location.href = payUrl;
    else if (qrCode) {
      await onCreated?.();
      showQrPay({ order, method, qrCode, onPaid });
    }
  });
}
