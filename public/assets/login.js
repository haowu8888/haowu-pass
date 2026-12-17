import { api, toast } from './ui.js';

const params = new URLSearchParams(location.search);
// 只允许跳回本站路径，防止被拿去做跳转钓鱼
const rawNext = params.get('next') || '/';
const next = rawNext.startsWith('/') && !rawNext.startsWith('//') && !rawNext.startsWith('/\\') ? rawNext : '/';

const form = document.getElementById('auth-form');
const submit = document.getElementById('submit');
const errorBox = document.getElementById('form-error');
const sendBtn = document.getElementById('send-code');
const tabs = [...document.querySelectorAll('[role=tab]')];
let mode = params.get('mode') === 'register' ? 'register' : 'login';
let mailEnabled = false;

const LABELS = { login: '登录', register: '注册', reset: '重设密码' };
const HEADS = {
  login: ['欢迎回来', '登录你的 Haowu 通行证'],
  register: ['注册通行证', '一个账号，旗下网站和软件都能用'],
  reset: ['找回密码', '用邮箱验证码重设密码']
};

function render() {
  tabs.forEach((t) => t.setAttribute('aria-selected', String(t.dataset.tab === mode)));
  document.querySelectorAll('[data-show]').forEach((el) => {
    const modes = el.dataset.show.split(' ');
    const needsMail = el.querySelector('#code');
    el.hidden = !modes.includes(mode) || (needsMail && !mailEnabled);
  });
  document.getElementById('password-label').textContent = mode === 'reset' ? '新密码' : '密码';
  document.getElementById('password').autocomplete = mode === 'login' ? 'current-password' : 'new-password';
  submit.textContent = LABELS[mode];
  document.getElementById('auth-title').textContent = HEADS[mode][0];
  document.getElementById('auth-sub').textContent = HEADS[mode][1];
  errorBox.hidden = true;
}

tabs.forEach((t) => t.addEventListener('click', () => { mode = t.dataset.tab; render(); }));

let countdown = 0;
sendBtn.addEventListener('click', async () => {
  if (countdown > 0) return;
  const email = form.email.value.trim();
  if (!email) {
    form.email.focus();
    return;
  }
  sendBtn.disabled = true;
  try {
    await api('POST', '/api/auth/send-code', { email, purpose: mode === 'reset' ? 'reset' : 'register' });
    toast('验证码已发送，请查收邮件（也看看垃圾箱）');
    countdown = 60;
    const timer = setInterval(() => {
      countdown -= 1;
      sendBtn.textContent = countdown > 0 ? `${countdown} 秒后重发` : '发送验证码';
      if (countdown <= 0) {
        clearInterval(timer);
        sendBtn.disabled = false;
      }
    }, 1000);
    sendBtn.textContent = '60 秒后重发';
    form.code.focus();
  } catch (err) {
    sendBtn.disabled = false;
    toast(err.message, 'error');
  }
});

form.addEventListener('submit', async (e) => {
  e.preventDefault();
  const body = {
    email: form.email.value.trim(),
    password: form.password.value,
    code: form.code.value.trim(),
    displayName: form.displayName.value.trim()
  };
  submit.disabled = true;
  errorBox.hidden = true;
  try {
    if (mode === 'reset') {
      await api('POST', '/api/auth/reset', body);
      toast('密码已重设，请用新密码登录');
      mode = 'login';
      form.password.value = '';
      render();
      return;
    }
    await api('POST', mode === 'login' ? '/api/auth/login' : '/api/auth/register', body);
    location.href = next;
  } catch (err) {
    errorBox.textContent = err.message;
    errorBox.hidden = false;
  } finally {
    submit.disabled = false;
  }
});

(async () => {
  const appName = params.get('app');
  if (appName) {
    const from = document.getElementById('from-app');
    from.textContent = `登录后返回「${appName.slice(0, 30)}」`;
    from.hidden = false;
  }
  try {
    const cfg = await api('GET', '/api/config');
    mailEnabled = cfg.mailEnabled;
    document.getElementById('site-name').textContent = cfg.siteName;
    document.querySelectorAll('.site-name').forEach((el) => { el.textContent = cfg.siteName; });
    document.title = `登录 · ${cfg.siteName}`;
    tabs.find((t) => t.dataset.tab === 'reset').hidden = !mailEnabled;
  } catch {
    // 配置拿不到也能登录
  }
  // 已登录直接走
  try {
    await api('GET', '/api/me');
    location.replace(next);
    return;
  } catch {
    // 未登录
  }
  render();
})();
