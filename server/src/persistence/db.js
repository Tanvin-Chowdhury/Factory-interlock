// Persistence layer (SQLite via Node's built-in node:sqlite; swap for PostgreSQL by re-implementing this class).
//
// Guarantees:
//  * junction state, the idempotency key and the audit entries of one input are committed in ONE transaction
//    -> after a crash you see either all of it or none of it.
//  * optimistic locking: junction_state.version must match, otherwise VersionConflict (caller reloads + retries).
//  * audit_log is append-only: SQLite triggers abort any UPDATE/DELETE.
//  * WAL journal so a kill -9 mid-write cannot corrupt the file.

import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';

export class VersionConflict extends Error {
  constructor(id) {
    super(`Version conflict on junction ${id}`);
    this.name = 'VersionConflict';
  }
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS junctions (
  id          TEXT PRIMARY KEY,
  name        TEXT NOT NULL,
  config_json TEXT NOT NULL,
  created_at  INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS junction_state (
  junction_id TEXT PRIMARY KEY REFERENCES junctions(id),
  state_json  TEXT NOT NULL,
  version     INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS processed_keys (
  key         TEXT PRIMARY KEY,           -- telemetry event_id, or "cmd:<junction>:<request_id>"
  junction_id TEXT NOT NULL,
  kind        TEXT NOT NULL,
  received_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS audit_log (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  ts          INTEGER NOT NULL,
  junction_id TEXT NOT NULL,
  type        TEXT NOT NULL,
  direction   TEXT,
  mode        TEXT,
  vehicle_id  TEXT,
  data_json   TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_audit_junction ON audit_log(junction_id, id);
CREATE INDEX IF NOT EXISTS idx_audit_type ON audit_log(junction_id, type);
CREATE TRIGGER IF NOT EXISTS audit_log_no_update BEFORE UPDATE ON audit_log
  BEGIN SELECT RAISE(ABORT, 'audit_log is append-only'); END;
CREATE TRIGGER IF NOT EXISTS audit_log_no_delete BEFORE DELETE ON audit_log
  BEGIN SELECT RAISE(ABORT, 'audit_log is append-only'); END;
`;

export class Db {
  constructor(file = ':memory:') {
    if (file !== ':memory:') fs.mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
    this.file = file;
    this.db = new DatabaseSync(file);
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON;');
    this.db.exec(SCHEMA);
    this.q = {
      insertJunction: this.db.prepare('INSERT INTO junctions (id, name, config_json, created_at) VALUES (?, ?, ?, ?)'),
      insertState: this.db.prepare('INSERT INTO junction_state (junction_id, state_json, version, updated_at) VALUES (?, ?, 1, ?)'),
      updateState: this.db.prepare('UPDATE junction_state SET state_json = ?, version = version + 1, updated_at = ? WHERE junction_id = ? AND version = ?'),
      insertKey: this.db.prepare('INSERT INTO processed_keys (key, junction_id, kind, received_at) VALUES (?, ?, ?, ?)'),
      hasKey: this.db.prepare('SELECT 1 AS x FROM processed_keys WHERE key = ?'),
      insertAudit: this.db.prepare('INSERT INTO audit_log (ts, junction_id, type, direction, mode, vehicle_id, data_json) VALUES (?, ?, ?, ?, ?, ?, ?)'),
      listJunctions: this.db.prepare('SELECT j.id, j.name, j.config_json, j.created_at, s.state_json, s.version FROM junctions j JOIN junction_state s ON s.junction_id = j.id ORDER BY j.created_at, j.id'),
      getJunction: this.db.prepare('SELECT j.id, j.name, j.config_json, j.created_at, s.state_json, s.version FROM junctions j JOIN junction_state s ON s.junction_id = j.id WHERE j.id = ?'),
    };
  }

  close() {
    this.db.close();
  }

  _tx(fn) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const r = fn();
      this.db.exec('COMMIT');
      return r;
    } catch (e) {
      try { this.db.exec('ROLLBACK'); } catch { /* already rolled back */ }
      throw e;
    }
  }

  _audit(entries) {
    for (const a of entries) {
      this.q.insertAudit.run(a.ts, a.junction_id, a.type, a.direction ?? null, a.mode ?? null, a.vehicle_id ?? null, JSON.stringify(a.data ?? {}));
    }
  }

  _row(r) {
    return r && { id: r.id, name: r.name, config: JSON.parse(r.config_json), createdAt: r.created_at, state: JSON.parse(r.state_json), version: r.version };
  }

  createJunction({ id, name, config }, state, audit, now) {
    return this._tx(() => {
      this.q.insertJunction.run(id, name, JSON.stringify(config), now);
      this.q.insertState.run(id, JSON.stringify(state), now);
      this._audit(audit);
    });
  }

  listJunctions() {
    return this.q.listJunctions.all().map((r) => this._row(r));
  }

  loadJunction(id) {
    return this._row(this.q.getJunction.get(id));
  }

  isProcessed(key) {
    return !!this.q.hasKey.get(key);
  }

  /** Atomically: optimistic-locked state update + idempotency key + audit entries. Returns the new version. */
  commit(id, state, expectedVersion, audit, processedKey = null, kind = 'event', now = Date.now()) {
    return this._tx(() => {
      const r = this.q.updateState.run(JSON.stringify(state), now, id, expectedVersion);
      if (r.changes !== 1) throw new VersionConflict(id);
      if (processedKey) this.q.insertKey.run(processedKey, id, kind, now); // PRIMARY KEY violation => duplicate, tx rolls back
      this._audit(audit);
      return expectedVersion + 1;
    });
  }

  appendAudit(entries) {
    this._tx(() => this._audit(entries));
  }

  /** Filterable, immutable history. Newest first. */
  queryAudit(junctionId, f = {}) {
    const where = ['junction_id = ?'];
    const args = [junctionId];
    const list = (v) => String(v).split(',').map((x) => x.trim()).filter(Boolean);
    if (f.types?.length) { where.push(`type IN (${f.types.map(() => '?').join(',')})`); args.push(...f.types); }
    if (f.directions?.length) { where.push(`direction IN (${f.directions.map(() => '?').join(',')})`); args.push(...f.directions); }
    if (f.modes?.length) { where.push(`mode IN (${f.modes.map(() => '?').join(',')})`); args.push(...f.modes); }
    if (f.vehicle_id) { where.push('vehicle_id = ?'); args.push(f.vehicle_id); }
    if (f.from != null) { where.push('ts >= ?'); args.push(f.from); }
    if (f.to != null) { where.push('ts <= ?'); args.push(f.to); }
    if (f.before_id != null) { where.push('id < ?'); args.push(f.before_id); }
    const limit = Math.min(Math.max(Number(f.limit) || 100, 1), 500);
    const rows = this.db
      .prepare(`SELECT id, ts, junction_id, type, direction, mode, vehicle_id, data_json FROM audit_log WHERE ${where.join(' AND ')} ORDER BY id DESC LIMIT ?`)
      .all(...args, limit);
    return rows.map((r) => ({
      id: r.id,
      ts: r.ts,
      time: new Date(r.ts).toISOString(),
      junction_id: r.junction_id,
      type: r.type,
      direction: r.direction,
      mode: r.mode,
      vehicle_id: r.vehicle_id,
      data: JSON.parse(r.data_json),
    }));
  }
}
