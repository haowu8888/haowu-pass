import { createHash } from 'node:crypto';
import { createReadStream, readdirSync, readFileSync, statSync } from 'node:fs';
import { extname, join, normalize, sep } from 'node:path';
import { AppError, badRequest } from '../shared/errors.js';

const MAX_BODY_BYTES = 64 * 1024;
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.jpg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.json': 'application/json; charset=utf-8'
};

export function createRouter() {
  const routes = [];
  return {
    add(method, path, handler, opts = {}) {
      const keys = [];
      const pattern = new RegExp(`^${path.replace(/:(\w+)/g, (_, k) => { keys.push(k); return '([^/]+)'; })}$`);
      routes.push({ method, pattern, keys, handler, opts });
    },
    match(method, pathname) {
      let pathMatched = false;
      for (const r of routes) {
        const m = r.pattern.exec(pathname);
        if (!m) continue;
        pathMatched = true;
        if (r.method !== method && !(r.method === 'GET' && method === 'HEAD')) continue;
        const params = {};
        r.keys.forEach((k, i) => {
          try {
            params[k] = decodeURIComponent(m[i + 1]);
          } catch {
            throw badRequest('地址不对');
          }
        });
        return { route: r, params };
      }
      return pathMatched ? { methodNotAllowed: true } : null;
    }
  };
}

export async function readRawBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) throw new AppError(413, 'BODY_TOO_LARGE', '请求内容太大');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

export function parseBody(text, contentType) {
  if (!text) return {};
  const type = String(contentType || '').split(';')[0].trim();
  if (type === 'application/x-www-form-urlencoded') return Object.fromEntries(new URLSearchParams(text));
  try {
    const parsed = JSON.parse(text);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not object');
    return parsed;
  } catch {
    throw badRequest('请求内容不是有效的 JSON');
  }
}

export async function readBody(req) {
  return parseBody(await readRawBody(req), req.headers['content-type']);
}

export function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(body)
  });
  res.end(body);
}

export function sendText(res, status, text) {
  res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(text);
}

export function redirect(res, location) {
  res.writeHead(302, { Location: location, 'Cache-Control': 'no-store' });
  res.end();
}

export function readCookie(req, name) {
  for (const part of String(req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) {
      try {
        return decodeURIComponent(part.slice(i + 1).trim());
      } catch {
        return '';
      }
    }
  }
  return '';
}

export function setCookie(res, name, value, { maxAgeSec, secure }) {
  const parts = [`${name}=${encodeURIComponent(value)}`, 'Path=/', 'HttpOnly', 'SameSite=Lax', `Max-Age=${maxAgeSec}`];
  if (secure) parts.push('Secure');
  // 同一个响应可能设多个 Cookie（登录会话 + 清掉邀请来源），追加而不是覆盖
  const prev = res.getHeader('Set-Cookie');
  res.setHeader('Set-Cookie', [...(prev ? [].concat(prev) : []), parts.join('; ')]);
}

/** 取客户端 IP：只信任 trustProxy 层反向代理追加的 X-Forwarded-For */
export function clientIp(req, trustProxy) {
  const remote = req.socket.remoteAddress || '';
  if (!trustProxy) return remote;
  const chain = String(req.headers['x-forwarded-for'] || '').split(',').map((s) => s.trim()).filter(Boolean);
  chain.push(remote);
  return chain[Math.max(0, chain.length - 1 - trustProxy)] || remote;
}

export function securityHeaders(res) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'same-origin');
  res.setHeader('Content-Security-Policy', [
    "default-src 'self'",
    "base-uri 'self'",
    "frame-ancestors 'none'",
    "img-src 'self' data:",
    "script-src 'self'",
    "style-src 'self' 'unsafe-inline'",
    "form-action 'self'"
  ].join('; '));
}

/**
 * 资源版本号：public/assets 下所有文件内容的哈希，进程内算一次（文件只在部署时变）。
 * HTML 和 JS 里的 /assets/x、./x.js 引用都加上 ?v=版本号，带对版本号的请求可以长缓存，
 * 回访不用再问服务器；每次部署版本号变，自然拿到新文件。
 */
const assetVersions = new Map();
function assetVersion(publicDir) {
  if (!assetVersions.has(publicDir)) {
    const hash = createHash('sha256');
    const walk = (dir) => {
      for (const e of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
        const f = join(dir, e.name);
        if (e.isDirectory()) walk(f);
        else hash.update(e.name).update(readFileSync(f));
      }
    };
    try {
      walk(join(publicDir, 'assets'));
    } catch {
      hash.update(String(Date.now()));
    }
    assetVersions.set(publicDir, hash.digest('hex').slice(0, 10));
  }
  return assetVersions.get(publicDir);
}

const rewritten = new Map();
function versionedText(file, ext, mtimeMs, v) {
  const key = `${file}|${mtimeMs}|${v}`;
  if (!rewritten.has(key)) {
    let text = readFileSync(file, 'utf8');
    text = ext === '.html'
      ? text.replace(/(["'])\/assets\/([^"'?#]+\.(?:js|css|svg))\1/g, `$1/assets/$2?v=${v}$1`)
      : text.replace(/(\bfrom\s*|\bimport\s*\(\s*)(["'])(\.\/[^"'?#]+\.js)\2/g, `$1$2$3?v=${v}$2`);
    rewritten.set(key, Buffer.from(text));
  }
  return rewritten.get(key);
}

/** 静态文件；/、/admin、/login 这类无扩展名路径映射到同名 .html */
export function serveStatic(req, res, publicDir, pathname, query = '') {
  let rel = pathname === '/' ? '/index.html' : pathname;
  if (!extname(rel)) rel += '.html';
  const file = normalize(join(publicDir, rel));
  if (!file.startsWith(publicDir + sep)) return false;
  let stat;
  try {
    stat = statSync(file);
  } catch {
    return false;
  }
  if (!stat.isFile()) return false;
  const ext = extname(file);
  const v = assetVersion(publicDir);
  const body = ext === '.html' || ext === '.js' ? versionedText(file, ext, stat.mtimeMs, v) : null;
  const etag = `"${v}-${stat.size.toString(36)}-${Math.floor(stat.mtimeMs).toString(36)}"`;
  const pinned = new URLSearchParams(query).get('v') === v;
  res.setHeader('Content-Type', MIME[ext] || 'application/octet-stream');
  res.setHeader('ETag', etag);
  res.setHeader('Cache-Control', ext === '.html' ? 'no-cache' : pinned ? 'public, max-age=31536000, immutable' : 'public, max-age=300');
  if (req.headers['if-none-match'] === etag) {
    res.writeHead(304);
    res.end();
    return true;
  }
  res.setHeader('Content-Length', body ? body.length : stat.size);
  res.writeHead(200);
  if (req.method === 'HEAD') res.end();
  else if (body) res.end(body);
  else createReadStream(file).pipe(res);
  return true;
}
