import http from 'node:http';
import { mkdirSync } from 'node:fs';
import { loadConfig } from './config.js';
import { openDatabase } from './db/connection.js';
import { migrate } from './db/migrate.js';
import { createApp } from './app.js';

const config = loadConfig();
mkdirSync(config.dataDir, { recursive: true });
const db = openDatabase(config.databasePath);
migrate(db);

const app = createApp({ db, config });
const server = http.createServer((req, res) => app.handle(req, res));
server.headersTimeout = 30_000;
server.requestTimeout = 60_000;
server.listen(config.port, config.host, () => {
  console.log(`${config.siteName} listening on ${config.host}:${config.port} (${config.appOrigin})`);
});

// 会员按期发点数：启动时补发一次，之后每 10 分钟看一次（同一期只会发一次，重启、多跑都安全）
const MEMBER_TICK_MS = 10 * 60_000;
const memberTick = () => {
  try {
    const r = app.services.memberships.runDue();
    if (r.periods) console.log(JSON.stringify({ event: 'membership_grants', ...r }));
  } catch (err) {
    console.error(JSON.stringify({ event: 'membership_tick_failed', message: err.message }));
  }
};
memberTick();
const memberTimer = setInterval(memberTick, MEMBER_TICK_MS);
memberTimer.unref();

let closing = false;
function shutdown() {
  if (closing) return;
  closing = true;
  clearInterval(memberTimer);
  server.close(() => {
    db.close();
    process.exit(0);
  });
  setTimeout(() => process.exit(0), 5000).unref();
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
