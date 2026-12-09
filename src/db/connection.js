import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export function openDatabase(path) {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec('PRAGMA foreign_keys = ON');
  db.exec('PRAGMA busy_timeout = 5000');
  if (path !== ':memory:') db.exec('PRAGMA journal_mode = WAL');
  return db;
}

const depth = new WeakMap();

/** 同步事务；嵌套调用并入外层事务 */
export function tx(db, action) {
  if (depth.get(db)) return action();
  db.exec('BEGIN IMMEDIATE');
  depth.set(db, 1);
  try {
    const result = action();
    db.exec('COMMIT');
    return result;
  } catch (err) {
    if (db.isTransaction) db.exec('ROLLBACK');
    throw err;
  } finally {
    depth.delete(db);
  }
}
