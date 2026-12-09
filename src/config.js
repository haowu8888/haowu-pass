import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';

const LISTEN_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '0.0.0.0', '::']);

export function loadConfig(source = process.env) {
  if (source === process.env && existsSync('.env')) process.loadEnvFile('.env');

  const port = intInRange('PORT', source.PORT || '3100', 1, 65535);
  const host = source.HOST || '127.0.0.1';
  if (!LISTEN_HOSTS.has(host)) throw new Error('HOST 必须是回环地址，或容器里的 0.0.0.0 / ::');
  const appOrigin = parseOrigin(source.APP_ORIGIN || `http://127.0.0.1:${port}`);
  const dataDir = resolve(source.DATA_DIR || './data');

  return {
    host,
    port,
    appOrigin,
    secureCookies: appOrigin.startsWith('https:'),
    dataDir,
    databasePath: source.DATABASE_PATH ? resolve(source.DATABASE_PATH) : join(dataDir, 'pass.sqlite'),
    backupDir: resolve(source.BACKUP_DIR || './backups'),
    backupRetentionDays: intInRange('BACKUP_RETENTION_DAYS', source.BACKUP_RETENTION_DAYS || '30', 1, 3650),
    adminEmails: new Set(String(source.ADMIN_EMAILS || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean)),
    trustProxy: intInRange('TRUST_PROXY', source.TRUST_PROXY || '0', 0, 10),
    licenseSigningKey: source.LICENSE_SIGNING_KEY || '',
    licenseKeyFile: join(dataDir, 'license-signing.pem'),
    siteName: source.SITE_NAME || 'Haowu 通行证'
  };
}

function intInRange(name, raw, min, max) {
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min || n > max) throw new Error(`${name} 必须是 ${min}-${max} 的整数`);
  return n;
}

function parseOrigin(raw) {
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw new Error('APP_ORIGIN 不是有效地址');
  }
  if (!['http:', 'https:'].includes(url.protocol) || url.pathname !== '/' || url.search || url.username) {
    throw new Error('APP_ORIGIN 只能是 http(s)://域名[:端口]，不带路径');
  }
  return url.origin;
}
