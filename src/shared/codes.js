import crypto from 'node:crypto';

// 去掉 0/O/1/I/L 等易混字符；16 位约 79 位熵
export const CODE_ALPHABET = '23456789ABCDEFGHJKMNPQRSTUVWXYZ';

export function randomCode(length = 16) {
  return Array.from({ length }, () => CODE_ALPHABET[crypto.randomInt(CODE_ALPHABET.length)]).join('');
}

export function groupCode(code, size = 4) {
  return code.match(new RegExp(`.{1,${size}}`, 'g')).join('-');
}

/** 用户输入可带空格、横线，大小写不限 */
export function normalizeCode(raw) {
  return String(raw ?? '').replace(/[\s-]+/g, '').toUpperCase();
}

export function sha256(text) {
  return crypto.createHash('sha256').update(String(text), 'utf8').digest('hex');
}

export function randomToken(bytes = 32) {
  return crypto.randomBytes(bytes).toString('base64url');
}

export function safeEqual(a, b) {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}
