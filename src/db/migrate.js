// 只追加新版本，已上线的版本不要改
const MIGRATIONS = [
  `
  CREATE TABLE users (
    id INTEGER PRIMARY KEY,
    email TEXT NOT NULL UNIQUE,
    password_hash TEXT NOT NULL,
    display_name TEXT NOT NULL DEFAULT '',
    role TEXT NOT NULL DEFAULT 'user' CHECK (role IN ('user', 'admin')),
    status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'disabled')),
    email_verified_at TEXT,
    created_at TEXT NOT NULL,
    last_login_at TEXT
  );

  CREATE TABLE sessions (
    token_hash TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    expires_at TEXT NOT NULL,
    created_at TEXT NOT NULL,
    ip TEXT NOT NULL DEFAULT '',
    user_agent TEXT NOT NULL DEFAULT ''
  );
  CREATE INDEX sessions_user ON sessions(user_id);

  CREATE TABLE email_codes (
    id INTEGER PRIMARY KEY,
    email TEXT NOT NULL,
    purpose TEXT NOT NULL CHECK (purpose IN ('register', 'reset')),
    code_hash TEXT NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0,
    expires_at TEXT NOT NULL,
    used_at TEXT,
    created_at TEXT NOT NULL
  );
  CREATE INDEX email_codes_lookup ON email_codes(email, purpose, created_at);

  -- 接入的应用：网站（单点登录 + 钱包）或桌面软件（授权）
  CREATE TABLE apps (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    kind TEXT NOT NULL DEFAULT 'web' CHECK (kind IN ('web', 'desktop')),
    secret_hash TEXT NOT NULL,
    redirect_uris TEXT NOT NULL DEFAULT '[]',
    points_name TEXT NOT NULL DEFAULT '积分',
    welcome_points INTEGER NOT NULL DEFAULT 0 CHECK (welcome_points >= 0),
    license_prefix TEXT NOT NULL DEFAULT '',
    trial_days INTEGER NOT NULL DEFAULT 0 CHECK (trial_days >= 0),
    offline_days INTEGER NOT NULL DEFAULT 14 CHECK (offline_days BETWEEN 1 AND 90),
    active INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE oauth_codes (
    code_hash TEXT PRIMARY KEY,
    app_id TEXT NOT NULL REFERENCES apps(id) ON DELETE CASCADE,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    redirect_uri TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    used_at TEXT
  );

  -- 余额按 用户 × 应用 分开
  CREATE TABLE wallets (
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    app_id TEXT NOT NULL REFERENCES apps(id),
    balance INTEGER NOT NULL DEFAULT 0 CHECK (balance >= 0),
    updated_at TEXT NOT NULL,
    PRIMARY KEY (user_id, app_id)
  );

  CREATE TABLE ledger (
    id INTEGER PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    app_id TEXT NOT NULL REFERENCES apps(id),
    type TEXT NOT NULL CHECK (type IN ('welcome', 'grant', 'recharge', 'redeem', 'consume', 'refund', 'adjust')),
    delta INTEGER NOT NULL,
    balance_after INTEGER NOT NULL,
    idem_key TEXT,
    ref TEXT NOT NULL DEFAULT '',
    note TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL
  );
  CREATE INDEX ledger_user ON ledger(user_id, app_id, id);
  CREATE UNIQUE INDEX ledger_idem ON ledger(app_id, idem_key) WHERE idem_key IS NOT NULL;

  CREATE TABLE products (
    id INTEGER PRIMARY KEY,
    app_id TEXT NOT NULL REFERENCES apps(id),
    kind TEXT NOT NULL CHECK (kind IN ('points', 'license')),
    name TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    price_cents INTEGER NOT NULL CHECK (price_cents > 0),
    points INTEGER NOT NULL DEFAULT 0 CHECK (points >= 0),
    plan TEXT NOT NULL DEFAULT '',
    duration_days INTEGER CHECK (duration_days IS NULL OR duration_days > 0),
    max_devices INTEGER NOT NULL DEFAULT 1 CHECK (max_devices BETWEEN 1 AND 20),
    active INTEGER NOT NULL DEFAULT 1,
    sort INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  -- 订单里存商品快照，商品改价不影响已下的单
  CREATE TABLE orders (
    id INTEGER PRIMARY KEY,
    order_no TEXT NOT NULL UNIQUE,
    user_id INTEGER NOT NULL REFERENCES users(id),
    product_id INTEGER REFERENCES products(id),
    app_id TEXT NOT NULL REFERENCES apps(id),
    kind TEXT NOT NULL,
    name TEXT NOT NULL,
    amount_cents INTEGER NOT NULL,
    points INTEGER NOT NULL DEFAULT 0,
    plan TEXT NOT NULL DEFAULT '',
    duration_days INTEGER,
    max_devices INTEGER NOT NULL DEFAULT 1,
    channel TEXT NOT NULL DEFAULT 'epay',
    pay_method TEXT NOT NULL DEFAULT '',
    external_trade_no TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'paid', 'cancelled')),
    note TEXT NOT NULL DEFAULT '',
    expires_at TEXT NOT NULL,
    paid_at TEXT,
    created_at TEXT NOT NULL
  );
  CREATE INDEX orders_user ON orders(user_id, id);
  CREATE INDEX orders_status ON orders(status, id);

  CREATE TABLE redeem_batches (
    id INTEGER PRIMARY KEY,
    batch_no TEXT NOT NULL UNIQUE,
    app_id TEXT NOT NULL REFERENCES apps(id),
    kind TEXT NOT NULL CHECK (kind IN ('points', 'license')),
    points INTEGER NOT NULL DEFAULT 0,
    plan TEXT NOT NULL DEFAULT '',
    duration_days INTEGER,
    max_devices INTEGER NOT NULL DEFAULT 1,
    count INTEGER NOT NULL,
    note TEXT NOT NULL DEFAULT '',
    created_by INTEGER REFERENCES users(id),
    created_at TEXT NOT NULL
  );

  CREATE TABLE redeem_codes (
    id INTEGER PRIMARY KEY,
    batch_id INTEGER NOT NULL REFERENCES redeem_batches(id),
    code_hash TEXT NOT NULL UNIQUE,
    hint TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'unused' CHECK (status IN ('unused', 'used', 'void')),
    used_by INTEGER REFERENCES users(id),
    used_at TEXT
  );
  CREATE INDEX redeem_codes_batch ON redeem_codes(batch_id);

  CREATE TABLE licenses (
    id INTEGER PRIMARY KEY,
    license_key TEXT NOT NULL UNIQUE,
    user_id INTEGER NOT NULL REFERENCES users(id),
    app_id TEXT NOT NULL REFERENCES apps(id),
    plan TEXT NOT NULL,
    max_devices INTEGER NOT NULL,
    expires_at TEXT,
    status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'revoked')),
    source TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX licenses_user ON licenses(user_id, app_id);

  CREATE TABLE devices (
    id INTEGER PRIMARY KEY,
    license_id INTEGER NOT NULL REFERENCES licenses(id) ON DELETE CASCADE,
    fingerprint TEXT NOT NULL,
    name TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'removed')),
    removed_by TEXT,
    first_seen_at TEXT NOT NULL,
    last_seen_at TEXT NOT NULL,
    removed_at TEXT,
    UNIQUE (license_id, fingerprint)
  );

  -- 同一台电脑每个应用只能试用一次
  CREATE TABLE trials (
    app_id TEXT NOT NULL REFERENCES apps(id),
    fingerprint TEXT NOT NULL,
    started_at TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    PRIMARY KEY (app_id, fingerprint)
  );

  CREATE TABLE settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE audit_logs (
    id INTEGER PRIMARY KEY,
    actor_id INTEGER,
    action TEXT NOT NULL,
    target TEXT NOT NULL DEFAULT '',
    detail TEXT NOT NULL DEFAULT '{}',
    ip TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL
  );
  `
];

export function migrate(db) {
  db.exec('CREATE TABLE IF NOT EXISTS schema_version (version INTEGER NOT NULL)');
  const row = db.prepare('SELECT version FROM schema_version').get();
  let version = row ? row.version : 0;
  if (!row) db.prepare('INSERT INTO schema_version (version) VALUES (0)').run();
  for (; version < MIGRATIONS.length; version += 1) {
    db.exec('BEGIN');
    try {
      db.exec(MIGRATIONS[version]);
      db.prepare('UPDATE schema_version SET version = ?').run(version + 1);
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }
}
