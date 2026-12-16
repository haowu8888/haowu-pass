import crypto from 'node:crypto';
import http from 'node:http';
import { openDatabase } from '../src/db/connection.js';
import { migrate } from '../src/db/migrate.js';
import { createApp } from '../src/app.js';
import { hashPassword } from '../src/features/auth.js';

export const ORIGIN = 'http://pass.test';

/** 起一个内存库的测试服务；clock.advance(ms) 让时间往前走 */
export async function startTestServer({ fetchImpl } = {}) {
  const db = openDatabase(':memory:');
  migrate(db);
  const clock = { t: Date.parse('2026-12-10T02:00:00Z'), advance(ms) { this.t += ms; } };
  const config = {
    appOrigin: ORIGIN, secureCookies: false, adminEmails: new Set(['boss@example.com']), trustProxy: 0, siteName: '测试通行证'
  };
  const signingKey = crypto.generateKeyPairSync('ed25519').privateKey;
  const app = createApp({ db, config, now: () => new Date(clock.t), fetchImpl, signingKey, logger: { error() {} } });
  const server = http.createServer((req, res) => app.handle(req, res));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  return {
    db, app, clock, base, signingKey,
    close: () => new Promise((r) => { server.close(r); db.close(); }),
    client: () => createClient(base)
  };
}

export function createClient(base) {
  const jar = new Map();
  async function request(method, path, { body, headers = {}, form, redirect = 'manual' } = {}) {
    const h = { Origin: ORIGIN, ...headers };
    if (jar.size) h.Cookie = [...jar].map(([k, v]) => `${k}=${v}`).join('; ');
    let payload;
    if (form) {
      h['Content-Type'] = 'application/x-www-form-urlencoded';
      payload = new URLSearchParams(form).toString();
    } else if (body !== undefined) {
      h['Content-Type'] = 'application/json';
      payload = JSON.stringify(body);
    }
    const res = await fetch(base + path, { method, headers: h, body: payload, redirect });
    for (const set of res.headers.getSetCookie()) {
      const pair = set.split(';')[0];
      const i = pair.indexOf('=');
      const [name, value] = [pair.slice(0, i), pair.slice(i + 1)];
      if (value) jar.set(name, value);
      else jar.delete(name);
    }
    const type = res.headers.get('content-type') || '';
    const data = type.includes('json') ? await res.json() : await res.text();
    return { status: res.status, data, headers: res.headers };
  }
  return {
    request,
    cookies: jar,
    get: (p, o) => request('GET', p, o),
    post: (p, body, o = {}) => request('POST', p, { ...o, body }),
    put: (p, body, o = {}) => request('PUT', p, { ...o, body }),
    del: (p, o = {}) => request('DELETE', p, o)
  };
}

export async function seedUser(db, email, { role = 'user', password = 'password123' } = {}) {
  const r = db.prepare('INSERT INTO users (email, password_hash, role, created_at) VALUES (?, ?, ?, ?)')
    .run(email, await hashPassword(password), role, new Date().toISOString());
  return Number(r.lastInsertRowid);
}

export function basic(appId, secret) {
  return { Authorization: `Basic ${Buffer.from(`${appId}:${secret}`).toString('base64')}` };
}
