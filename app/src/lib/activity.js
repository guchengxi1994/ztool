import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';

export class ActivityStore {
  constructor(directory) {
    this.file = path.join(directory, 'activity.sqlite');
    this.error = '';
    try {
      this.db = new DatabaseSync(this.file);
      this.db.exec(`
        PRAGMA journal_mode = WAL;
        PRAGMA busy_timeout = 2000;
        CREATE TABLE IF NOT EXISTS activity (
          id INTEGER PRIMARY KEY,
          created_at INTEGER NOT NULL,
          kind TEXT NOT NULL,
          title TEXT NOT NULL,
          detail TEXT NOT NULL,
          status TEXT NOT NULL,
          source TEXT NOT NULL,
          duration_ms INTEGER,
          run_id INTEGER REFERENCES activity(id)
        );
        CREATE INDEX IF NOT EXISTS activity_kind_id ON activity(kind, id DESC);
        UPDATE activity SET status = 'interrupted', detail = '应用退出前执行未完成。'
          WHERE status = 'running';
      `);
      this.insert = this.db.prepare(`
        INSERT INTO activity (created_at, kind, title, detail, status, source, duration_ms, run_id)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `);
      this.finishRun = this.db.prepare(`
        UPDATE activity SET status = ?, detail = ?, source = ?, duration_ms = ? WHERE id = ?
      `);
    } catch (err) {
      this.db?.close();
      this.db = null;
      this.reportError(err);
    }
  }

  reportError(err) {
    this.error = '无法访问本地活动数据库。';
    console.error('[activity]', err.message);
  }

  record({ kind, title, detail = '', status = 'info', source = '', durationMs = null, runId = null }) {
    if (!this.db) return null;
    try {
      return Number(this.insert.run(
        Date.now(), kind, title.slice(0, 8000), detail.slice(0, 32000), status, source, durationMs, runId
      ).lastInsertRowid);
    } catch (err) {
      this.reportError(err);
      return null;
    }
  }

  complete(id, result, durationMs) {
    if (id === null || !this.db) return;
    try {
      this.finishRun.run(result.ok ? 'success' : 'error', result.text.slice(0, 32000), result.via, durationMs, id);
    } catch (err) {
      this.reportError(err);
    }
  }

  list({ kind, before, limit } = {}) {
    const count = Number.isInteger(limit) ? Math.max(1, Math.min(100, limit)) : 40;
    let entries = [];
    if (this.db) {
      try {
        const conditions = [];
        const values = [];
        if (['command', 'plugin', 'system'].includes(kind)) {
          conditions.push('kind = ?');
          values.push(kind);
        }
        if (Number.isSafeInteger(before) && before > 0) {
          conditions.push('id < ?');
          values.push(before);
        }
        const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
        entries = this.db.prepare(`
          SELECT id, created_at AS createdAt, kind, title, detail, status, source,
                 duration_ms AS durationMs, run_id AS runId
          FROM activity ${where} ORDER BY id DESC LIMIT ?
        `).all(...values, count + 1);
      } catch (err) {
        this.reportError(err);
      }
    }
    const hasMore = entries.length > count;
    if (hasMore) entries.pop();
    return { entries, hasMore, file: this.file, error: this.error };
  }

  close() {
    this.db?.close();
    this.db = null;
  }
}
