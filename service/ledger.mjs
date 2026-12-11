// The guild ledger: one SQLite file in AGDEV_SERVICE_DATA. Everything this site knows about the guild
// channel and its requests is here; Slack is the transport, WFE owns the runs.
import { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'
import { mkdirSync } from 'node:fs'

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT);
-- Every delivery from Slack (socket envelope or reconcile read), stored before it is acknowledged.
CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY AUTOINCREMENT, event_key TEXT UNIQUE NOT NULL, source TEXT NOT NULL,
  received TEXT NOT NULL, payload TEXT NOT NULL, processed INTEGER NOT NULL DEFAULT 0, error TEXT);
-- Every message of the guild channel this site has seen.
CREATE TABLE IF NOT EXISTS messages (
  channel TEXT NOT NULL, ts TEXT NOT NULL, thread_ts TEXT, user TEXT, bot_id TEXT, text TEXT NOT NULL,
  edited TEXT, deleted INTEGER NOT NULL DEFAULT 0, kind TEXT, site TEXT, seen TEXT NOT NULL,
  PRIMARY KEY (channel, ts));
-- Guild requests: incoming (another party asks) and outgoing (this site asks).
CREATE TABLE IF NOT EXISTS requests (
  id TEXT PRIMARY KEY, direction TEXT NOT NULL, team TEXT NOT NULL, channel TEXT NOT NULL, root_ts TEXT NOT NULL,
  author TEXT, author_name TEXT, author_site TEXT, to_site TEXT, text TEXT NOT NULL, body TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1, state TEXT NOT NULL, created TEXT NOT NULL, updated TEXT NOT NULL,
  permalink TEXT, workflow TEXT, why TEXT,
  approved_revision INTEGER, approved_text TEXT, approved_workflow TEXT, approved_by TEXT, approved_at TEXT,
  selected_site TEXT, selection_ref TEXT, offer_key TEXT, start_key TEXT,
  submission_key TEXT, receipt TEXT, run_ref TEXT, run_uid TEXT, run_status TEXT, run_state TEXT, submit_error TEXT,
  report_key TEXT, report_ts TEXT, report_site TEXT, report_text TEXT, ack_ref TEXT, ack_by TEXT, ack_at TEXT,
  changes_ref TEXT, notice_id TEXT, notice_state TEXT);
CREATE TABLE IF NOT EXISTS revisions (
  request_id TEXT NOT NULL, revision INTEGER NOT NULL, text TEXT NOT NULL, at TEXT NOT NULL,
  PRIMARY KEY (request_id, revision));
CREATE TABLE IF NOT EXISTS offers (
  request_id TEXT NOT NULL, site TEXT NOT NULL, ts TEXT NOT NULL, user TEXT, text TEXT, at TEXT NOT NULL,
  PRIMARY KEY (request_id, site));
-- Posts this site sends. A row exists before the Slack call; 'uncertain' is checked against the thread.
CREATE TABLE IF NOT EXISTS posts (
  key TEXT PRIMARY KEY, request_id TEXT, kind TEXT NOT NULL, channel TEXT NOT NULL, thread_ts TEXT,
  text TEXT NOT NULL, state TEXT NOT NULL, ts TEXT, attempts INTEGER NOT NULL DEFAULT 0,
  created TEXT NOT NULL, updated TEXT NOT NULL, error TEXT);
CREATE TABLE IF NOT EXISTS timeline (
  id INTEGER PRIMARY KEY AUTOINCREMENT, request_id TEXT NOT NULL, at TEXT NOT NULL, what TEXT NOT NULL);
`

export const now = () => new Date().toISOString()

export class Ledger {
  constructor(dir) {
    mkdirSync(dir, { recursive: true })
    this.db = new DatabaseSync(join(dir, 'guild.sqlite'))
    this.db.exec('PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;')
    this.db.exec(SCHEMA)
  }
  q(sql) { return this.db.prepare(sql) }
  tx(fn) {
    this.db.exec('BEGIN IMMEDIATE')
    try { const r = fn(); this.db.exec('COMMIT'); return r } catch (e) { this.db.exec('ROLLBACK'); throw e }
  }

  get(k) { return this.q('SELECT v FROM meta WHERE k=?').get(k)?.v ?? null }
  set(k, v) { this.q('INSERT INTO meta(k,v) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v').run(k, String(v)) }

  // Store a delivery; false when it was already stored (a redelivery).
  storeEvent(key, source, payload) {
    const r = this.q('INSERT OR IGNORE INTO events(event_key, source, received, payload) VALUES(?,?,?,?)').run(key, source, now(), JSON.stringify(payload))
    return r.changes > 0
  }
  pendingEvents() { return this.q('SELECT * FROM events WHERE processed=0 ORDER BY id LIMIT 200').all() }
  markEvent(id, error = null) { this.q('UPDATE events SET processed=1, error=? WHERE id=?').run(error, id) }

  message(channel, ts) { return this.q('SELECT * FROM messages WHERE channel=? AND ts=?').get(channel, ts) }
  thread(channel, rootTs) { return this.q('SELECT * FROM messages WHERE channel=? AND thread_ts=? AND ts<>? ORDER BY ts').all(channel, rootTs, rootTs) }

  request(id) { return this.q('SELECT * FROM requests WHERE id=?').get(id) }
  requestByRoot(channel, ts) { return this.q('SELECT * FROM requests WHERE channel=? AND root_ts=?').get(channel, ts) }
  requests() { return this.q('SELECT * FROM requests ORDER BY root_ts DESC').all() }
  openRequests() { return this.q("SELECT * FROM requests WHERE state NOT IN ('passed','withdrawn','received','not-selected','other-site') ORDER BY root_ts").all() }
  update(id, fields) {
    const keys = Object.keys(fields)
    if (!keys.length) return
    this.q(`UPDATE requests SET ${keys.map(k => `${k}=?`).join(', ')}, updated=? WHERE id=?`).run(...keys.map(k => fields[k] ?? null), now(), id)
  }
  log(id, what) { this.q('INSERT INTO timeline(request_id, at, what) VALUES(?,?,?)').run(id, now(), what) }
  timeline(id) { return this.q('SELECT at, what FROM timeline WHERE request_id=? ORDER BY id').all(id) }
  revisions(id) { return this.q('SELECT * FROM revisions WHERE request_id=? ORDER BY revision').all(id) }
  offers(id) { return this.q('SELECT * FROM offers WHERE request_id=? ORDER BY ts').all(id) }

  post(key) { return this.q('SELECT * FROM posts WHERE key=?').get(key) }
  undelivered() { return this.q("SELECT * FROM posts WHERE state IN ('pending','uncertain') ORDER BY created").all() }
  postsOf(id) { return this.q('SELECT * FROM posts WHERE request_id=? ORDER BY created').all(id) }
}
