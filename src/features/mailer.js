import net from 'node:net';
import tls from 'node:tls';
import { badRequest, unavailable } from '../shared/errors.js';

// 极简 SMTP 客户端：465 直接 TLS，其他端口明文连上后 STARTTLS；只发纯文本 UTF-8 邮件
const TIMEOUT_MS = 20_000;

export function createMailer({ settings, siteName }) {
  const read = () => {
    const s = settings.get('smtp');
    return s && s.host && s.user && s.pass ? s : null;
  };

  return {
    enabled: () => read() !== null,

    publicSettings() {
      const s = settings.get('smtp') || {};
      return {
        host: s.host || '', port: s.port || 465, user: s.user || '', fromName: s.fromName || '',
        passHint: s.pass ? `已设置（尾号 ${s.pass.slice(-2)}）` : ''
      };
    },

    saveSettings(input) {
      const old = settings.get('smtp') || {};
      const host = String(input.host || '').trim();
      const user = String(input.user || '').trim();
      const port = Number(input.port || 465);
      if (host && !/^[a-z0-9.-]+$/i.test(host)) throw badRequest('SMTP 服务器地址不对');
      if (!Number.isInteger(port) || port < 1 || port > 65535) throw badRequest('端口不对');
      if (user && !/^[^\s@]+@[^\s@]+$/.test(user)) throw badRequest('发件账号应是邮箱地址');
      const pass = input.pass ? String(input.pass) : old.pass || '';
      settings.set('smtp', { host, port, user, pass, fromName: String(input.fromName || '').trim().slice(0, 40) });
    },

    async send({ to, subject, text }) {
      const s = read();
      if (!s) throw unavailable('还没配置发信邮箱，请管理员在后台「邮件」里设置', 'MAIL_DISABLED');
      const fromName = s.fromName || siteName;
      const message = buildMessage({ from: s.user, fromName, to, subject, text });
      await smtpSend({ ...s, to, message });
    }
  };
}

function encodeWord(text) {
  return `=?UTF-8?B?${Buffer.from(text, 'utf8').toString('base64')}?=`;
}

function buildMessage({ from, fromName, to, subject, text }) {
  const body = Buffer.from(text, 'utf8').toString('base64').replace(/.{1,76}/g, '$&\r\n');
  const domain = from.split('@')[1] || 'localhost';
  return [
    `From: ${encodeWord(fromName)} <${from}>`,
    `To: <${to}>`,
    `Subject: ${encodeWord(subject)}`,
    `Date: ${new Date().toUTCString()}`,
    `Message-ID: <${Date.now()}.${Math.random().toString(36).slice(2)}@${domain}>`,
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=UTF-8',
    'Content-Transfer-Encoding: base64',
    '',
    body
  ].join('\r\n');
}

async function smtpSend({ host, port, user, pass, to, message }) {
  let socket = port === 465
    ? tls.connect({ host, port, servername: host })
    : net.connect({ host, port });
  socket.setTimeout(TIMEOUT_MS, () => socket.destroy(new Error('SMTP 连接超时')));
  let reader = lineReader(socket);
  try {
    await expect(reader, 220);
    await command(socket, reader, `EHLO haowu-pass`, 250);
    if (port !== 465) {
      await command(socket, reader, 'STARTTLS', 220);
      reader.detach();
      socket = tls.connect({ socket, servername: host });
      socket.setTimeout(TIMEOUT_MS, () => socket.destroy(new Error('SMTP 连接超时')));
      reader = lineReader(socket);
      await command(socket, reader, `EHLO haowu-pass`, 250);
    }
    await command(socket, reader, 'AUTH LOGIN', 334);
    await command(socket, reader, Buffer.from(user).toString('base64'), 334);
    await command(socket, reader, Buffer.from(pass).toString('base64'), 235);
    await command(socket, reader, `MAIL FROM:<${user}>`, 250);
    await command(socket, reader, `RCPT TO:<${to}>`, [250, 251]);
    await command(socket, reader, 'DATA', 354);
    await command(socket, reader, `${message}\r\n.`, 250);
    socket.write('QUIT\r\n');
  } finally {
    socket.end();
  }
}

function lineReader(socket) {
  let buffer = '';
  const waiters = [];
  const lines = [];
  let failure = null;
  const flush = () => {
    while (waiters.length && (lines.length || failure)) {
      const w = waiters.shift();
      if (lines.length) w.resolve(lines.shift());
      else w.reject(failure);
    }
  };
  const onData = (chunk) => {
    buffer += chunk.toString('utf8');
    let i;
    while ((i = buffer.indexOf('\n')) >= 0) {
      lines.push(buffer.slice(0, i).replace(/\r$/, ''));
      buffer = buffer.slice(i + 1);
    }
    flush();
  };
  const onError = (err) => { failure = err; flush(); };
  const onClose = () => { failure ||= new Error('SMTP 连接被关闭'); flush(); };
  socket.on('data', onData);
  socket.on('error', onError);
  socket.on('close', onClose);
  return {
    next: () => new Promise((resolve, reject) => { waiters.push({ resolve, reject }); flush(); }),
    detach() {
      socket.off('data', onData);
      socket.off('error', onError);
      socket.off('close', onClose);
    }
  };
}

/** 读一条完整回复（多行回复以 "250-" 续行，"250 " 结束） */
async function expect(reader, codes) {
  const ok = Array.isArray(codes) ? codes : [codes];
  let line;
  do {
    line = await reader.next();
  } while (/^\d{3}-/.test(line));
  const code = Number(line.slice(0, 3));
  if (!ok.includes(code)) throw new Error(`SMTP 服务器拒绝：${line.slice(0, 200)}`);
  return line;
}

async function command(socket, reader, text, codes) {
  socket.write(`${text}\r\n`);
  return expect(reader, codes);
}
