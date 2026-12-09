export function createSettings({ db, now }) {
  return {
    get(key, fallback = null) {
      const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key);
      if (!row) return fallback;
      try {
        return JSON.parse(row.value);
      } catch {
        return fallback;
      }
    },
    set(key, value) {
      db.prepare(`
        INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
        ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
      `).run(key, JSON.stringify(value), now().toISOString());
    }
  };
}

export function createAudit({ db, now }) {
  return {
    log({ actorId = null, action, target = '', detail = {}, ip = '' }) {
      db.prepare('INSERT INTO audit_logs (actor_id, action, target, detail, ip, created_at) VALUES (?, ?, ?, ?, ?, ?)')
        .run(actorId, action, String(target), JSON.stringify(detail), ip, now().toISOString());
    },
    list({ limit = 100, before = null } = {}) {
      const rows = before
        ? db.prepare(`SELECT a.*, u.email AS actor_email FROM audit_logs a LEFT JOIN users u ON u.id = a.actor_id
            WHERE a.id < ? ORDER BY a.id DESC LIMIT ?`).all(before, limit)
        : db.prepare(`SELECT a.*, u.email AS actor_email FROM audit_logs a LEFT JOIN users u ON u.id = a.actor_id
            ORDER BY a.id DESC LIMIT ?`).all(limit);
      return rows.map((r) => ({
        id: r.id, actorEmail: r.actor_email || '', action: r.action, target: r.target,
        detail: JSON.parse(r.detail || '{}'), ip: r.ip, createdAt: r.created_at
      }));
    }
  };
}
