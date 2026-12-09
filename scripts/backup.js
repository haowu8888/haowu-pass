// 备份数据库和授权签名私钥到 BACKUP_DIR，删掉超过保留天数的旧备份。发布前由流水线调用
import { copyFileSync, existsSync, mkdirSync, readdirSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { loadConfig } from '../src/config.js';
import { openDatabase } from '../src/db/connection.js';

const config = loadConfig();
const stamp = new Date(Date.now() + 8 * 3600_000).toISOString().replace(/\D/g, '').slice(0, 14);
const dir = join(config.backupDir, `pass-${stamp}`);
mkdirSync(dir, { recursive: true });

const db = openDatabase(config.databasePath);
db.exec(`VACUUM INTO '${join(dir, 'pass.sqlite').replaceAll("'", "''")}'`);
db.close();
if (existsSync(config.licenseKeyFile)) copyFileSync(config.licenseKeyFile, join(dir, 'license-signing.pem'));
console.log(`已备份到 ${dir}`);

const cutoff = Date.now() - config.backupRetentionDays * 86400_000;
for (const name of readdirSync(config.backupDir)) {
  const path = join(config.backupDir, name);
  if (name.startsWith('pass-') && statSync(path).mtimeMs < cutoff) {
    rmSync(path, { recursive: true, force: true });
    console.log(`删除旧备份 ${name}`);
  }
}
