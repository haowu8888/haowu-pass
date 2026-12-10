import crypto from 'node:crypto';

export function formatYuan(cents) {
  return (Number(cents) / 100).toFixed(2);
}

export function parseYuanToCents(money) {
  const raw = String(money ?? '').trim();
  if (!/^\d+(?:\.\d{1,2})?$/.test(raw)) return null;
  const [yuan, fraction = ''] = raw.split('.');
  const cents = Number(yuan) * 100 + Number(fraction.padEnd(2, '0'));
  return Number.isSafeInteger(cents) ? cents : null;
}

export function isMobileUa(ua) {
  return /Mobile|Android|iPhone|iPad|iPod/i.test(String(ua || ''));
}

export function wrapPem(raw, label) {
  const text = String(raw ?? '').replace(/\r\n/g, '\n').trim();
  if (!text) return '';
  if (text.includes('-----BEGIN ')) return text;
  const compact = text.replace(/\s+/g, '');
  const lines = compact.match(/.{1,64}/g) || [];
  return `-----BEGIN ${label}-----\n${lines.join('\n')}\n-----END ${label}-----`;
}

export function parsePrivateKey(raw) {
  const text = String(raw ?? '').trim();
  if (!text) return null;
  for (const label of ['PRIVATE KEY', 'RSA PRIVATE KEY']) {
    try {
      return crypto.createPrivateKey(wrapPem(text, label));
    } catch {
      // try next PEM wrapper
    }
  }
  return null;
}

export function parsePublicKey(raw) {
  const text = String(raw ?? '').trim();
  if (!text) return null;
  for (const label of ['PUBLIC KEY', 'CERTIFICATE']) {
    try {
      return crypto.createPublicKey(wrapPem(text, label));
    } catch {
      // try next PEM wrapper
    }
  }
  return null;
}

export function keyHint(raw) {
  const text = String(raw ?? '').trim();
  if (!text) return '';
  const body = text.replace(/-----[^-]+-----/g, '').replace(/\s+/g, '');
  return `已设置（尾号 ${(body || text).slice(-6)}）`;
}
