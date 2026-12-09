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

let closing = false;
function shutdown() {
  if (closing) return;
  closing = true;
  server.close(() => {
    db.close();
    process.exit(0);
  });
  setTimeout(() => process.exit(0), 5000).unref();
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
