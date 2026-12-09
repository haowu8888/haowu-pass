import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { startTestServer } from './helpers.js';

/** 假 SMTP 服务器（明文 + 不支持 STARTTLS 时会失败，所以这里走 465 以外端口时只测协议到 STARTTLS 前） */
function fakeSmtp() {
  const mails = [];
  const server = net.createServer((sock) => {
    let data = false;
    let buf = '';
    let body = '';
    sock.write('220 fake ESMTP\r\n');
    sock.on('data', (chunk) => {
      buf += chunk.toString();
      let i;
      while ((i = buf.indexOf('\r\n')) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 2);
        if (data) {
          if (line === '.') { data = false; mails.push(body); sock.write('250 queued\r\n'); } else body += `${line}\n`;
          continue;
        }
        if (line.startsWith('EHLO')) sock.write('250-fake\r\n250 AUTH LOGIN\r\n');
        else if (line === 'STARTTLS') sock.write('454 TLS not available\r\n');
        else if (line === 'AUTH LOGIN') sock.write('334 VXNlcm5hbWU6\r\n');
        else if (line === 'QUIT') sock.end('221 bye\r\n');
        else if (line === 'DATA') { data = true; body = ''; sock.write('354 go\r\n'); }
        else if (/^(MAIL|RCPT)/.test(line)) sock.write('250 ok\r\n');
        else sock.write(Buffer.from(line, 'base64').toString() === 'pw' ? '235 ok\r\n' : '334 UGFzc3dvcmQ6\r\n');
      }
    });
  });
  return new Promise((r) => server.listen(0, '127.0.0.1', () => r({ server, mails, port: server.address().port })));
}

test('SMTP 不支持 STARTTLS 时报错，不会明文发密码', async (t) => {
  const s = await startTestServer();
  const smtp = await fakeSmtp();
  t.after(() => { smtp.server.close(); return s.close(); });
  s.app.services.mailer.saveSettings({ host: '127.0.0.1', port: smtp.port, user: 'bot@example.com', pass: 'pw' });
  await assert.rejects(s.app.services.mailer.send({ to: 'a@b.com', subject: 's', text: 't' }), /454/);
  assert.equal(smtp.mails.length, 0);
});

test('开了邮件后注册要验证码，错 5 次锁定，找回密码', async (t) => {
  const s = await startTestServer();
  t.after(() => s.close());
  const sent = [];
  // 只换掉发信，验证码逻辑照常走
  s.app.services.mailer.enabled = () => true;
  s.app.services.mailer.send = async (m) => { sent.push(m); };

  const u = s.client();
  assert.equal((await u.post('/api/auth/register', { email: 'm@b.com', password: 'password123', code: '000000' })).data.error.code, 'CODE_EXPIRED');
  assert.equal((await u.post('/api/auth/send-code', { email: 'm@b.com', purpose: 'register' })).status, 200);
  assert.equal((await u.post('/api/auth/send-code', { email: 'm@b.com', purpose: 'register' })).status, 429);
  const code = /验证码 (\d{6})/.exec(sent[0].subject)[1];
  for (let i = 0; i < 5; i += 1) {
    const wrong = String((Number(code) + 1) % 1_000_000).padStart(6, '0');
    assert.equal((await u.post('/api/auth/register', { email: 'm@b.com', password: 'password123', code: wrong })).data.error.code, 'CODE_WRONG');
  }
  assert.equal((await u.post('/api/auth/register', { email: 'm@b.com', password: 'password123', code })).data.error.code, 'CODE_LOCKED');

  s.clock.advance(61_000);
  await u.post('/api/auth/send-code', { email: 'm@b.com', purpose: 'register' });
  const code2 = /验证码 (\d{6})/.exec(sent[1].subject)[1];
  const reg = await u.post('/api/auth/register', { email: 'm@b.com', password: 'password123', code: code2 });
  assert.equal(reg.data.user.emailVerified, true);

  // 找回密码：不存在的邮箱也返回成功
  assert.equal((await u.post('/api/auth/send-code', { email: 'nobody@b.com', purpose: 'reset' })).status, 200);
  assert.equal(sent.length, 2);
  s.clock.advance(61_000);
  await u.post('/api/auth/send-code', { email: 'm@b.com', purpose: 'reset' });
  const code3 = /验证码 (\d{6})/.exec(sent[2].subject)[1];
  assert.equal((await u.post('/api/auth/reset', { email: 'm@b.com', code: code3, password: 'newpassword1' })).status, 200);
  assert.equal((await u.get('/api/me')).status, 401, '重置后旧登录失效');
  assert.equal((await u.post('/api/auth/login', { email: 'm@b.com', password: 'newpassword1' })).status, 200);
});
