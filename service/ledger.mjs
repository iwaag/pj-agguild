// The guild ledger: one SQLite file in AGDEV_SERVICE_DATA. Everything this site knows about the guild
// channel and its requests is here; Slack is the transport, WFE owns the runs.
//
// A request (one root post) keeps its root, requester, revisions and recruitment; `guest` names the guest it
// came through (null for the regular guild channel), and its channel is where every post about it goes. Each site taking part in it is a
// participant: this site's own participation is the row with pkey 'self'; another site is keyed by the Slack identity
// that posts for it (its bot user), so two sites whose display names coincide stay apart. Reports belong to a
// participant, and an acknowledgement or a change request belongs to a report.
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

// Schema 2 (agguild p2): modes, participants, reports, files, owner commands, prompts, approvals.
const SCHEMA2 = `
CREATE TABLE IF NOT EXISTS participants (
  request_id TEXT NOT NULL, pkey TEXT NOT NULL, site TEXT, local INTEGER NOT NULL DEFAULT 0, state TEXT NOT NULL,
  offer_ts TEXT, accept_ts TEXT, select_ts TEXT, accept_key TEXT,
  approved_revision INTEGER, approved_text TEXT, approved_by TEXT, approved_at TEXT, approval_comment TEXT, approval_via TEXT,
  intake TEXT, route TEXT, route_why TEXT, children TEXT,
  submission_key TEXT, receipt TEXT, run_ref TEXT, run_uid TEXT, run_status TEXT, run_state TEXT, submit_error TEXT,
  created TEXT NOT NULL, updated TEXT NOT NULL,
  PRIMARY KEY (request_id, pkey));
CREATE TABLE IF NOT EXISTS reports (
  request_id TEXT NOT NULL, ts TEXT NOT NULL, pkey TEXT NOT NULL, site TEXT, text TEXT NOT NULL,
  files TEXT, links TEXT, ack_ref TEXT, ack_by TEXT, ack_at TEXT, ack_via TEXT, changes_ref TEXT, at TEXT NOT NULL,
  PRIMARY KEY (request_id, ts));
-- Files other sites shared in a request's thread, kept here (the bytes under AGDEV_SERVICE_DATA/files).
CREATE TABLE IF NOT EXISTS files (
  file_id TEXT PRIMARY KEY, request_id TEXT NOT NULL, pkey TEXT, msg_ts TEXT, name TEXT, title TEXT, mimetype TEXT,
  size INTEGER, state TEXT NOT NULL, path TEXT, error TEXT, at TEXT NOT NULL, updated TEXT NOT NULL);
-- Files this site attaches to a report post: one row per file, with its Slack file id once uploaded.
CREATE TABLE IF NOT EXISTS post_files (
  post_key TEXT NOT NULL, idx INTEGER NOT NULL, name TEXT NOT NULL, src TEXT NOT NULL, size INTEGER, file_id TEXT,
  state TEXT NOT NULL, error TEXT, updated TEXT NOT NULL,
  PRIMARY KEY (post_key, idx));
-- Owner commands read from Slack (accepted or not), once per message.
CREATE TABLE IF NOT EXISTS commands (
  team TEXT NOT NULL, channel TEXT NOT NULL, ts TEXT NOT NULL, user TEXT, request_id TEXT, verb TEXT, target TEXT,
  text TEXT, outcome TEXT NOT NULL, detail TEXT, at TEXT NOT NULL,
  PRIMARY KEY (team, channel, ts));
-- What this site asks its owner in a request's thread (an acceptance prompt, a run's question) or on its page only.
CREATE TABLE IF NOT EXISTS prompts (
  id INTEGER PRIMARY KEY AUTOINCREMENT, request_id TEXT NOT NULL, kind TEXT NOT NULL, label TEXT, source_key TEXT NOT NULL,
  revision INTEGER, source TEXT, text TEXT, choices TEXT, state TEXT NOT NULL, post_key TEXT, post_ts TEXT,
  opened TEXT NOT NULL, answered_ref TEXT, answer TEXT, updated TEXT NOT NULL,
  UNIQUE (request_id, kind, source_key));
-- Owner approvals: of a request's revision (the first) and of a new-project proposal (the second).
CREATE TABLE IF NOT EXISTS approvals (
  id INTEGER PRIMARY KEY AUTOINCREMENT, request_id TEXT NOT NULL, kind TEXT NOT NULL, subject TEXT NOT NULL,
  decision TEXT NOT NULL, by TEXT, via TEXT, comment TEXT, at TEXT NOT NULL,
  UNIQUE (request_id, kind, subject));
`

// Schema 3 (agguild p4): the input files of a request's revision (the files attached to its root post), apart from
// report files. The bytes and their state are the `files` row of the same Slack file id.
const SCHEMA3 = `
CREATE TABLE IF NOT EXISTS inputs (
  request_id TEXT NOT NULL, revision INTEGER NOT NULL, file_id TEXT NOT NULL, at TEXT NOT NULL,
  PRIMARY KEY (request_id, revision, file_id));
`

// Schema 4 (guild-reopen p1): a follow-up is a request row of its own (requests.parent = the original's id,
// reply_ts = the requester's reply), so every request operation works on it by its id. Thread fetches, coverage gaps.
const SCHEMA4 = `
CREATE TABLE IF NOT EXISTS thread_fetch (
  channel TEXT NOT NULL, root_ts TEXT NOT NULL, reason TEXT NOT NULL, state TEXT NOT NULL, cursor TEXT, pages INTEGER NOT NULL DEFAULT 0,
  attempts INTEGER NOT NULL DEFAULT 0, next_at TEXT NOT NULL, result TEXT, error TEXT, requested TEXT NOT NULL, updated TEXT NOT NULL,
  PRIMARY KEY (channel, root_ts));
CREATE TABLE IF NOT EXISTS gaps (
  id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL, started TEXT NOT NULL, ended TEXT, detail TEXT);
`

// Schema 5 (guild-reopen p2): recovery records per gap and channel (connection facts stay in `gaps`), recovery items
// (one per thing to verify: an observation from a feed, an audit finding, an owner's link) tied to the thread read that
// verifies them, persisted Slack call counters, the producer's journal of observed thread changes, consumer
// checkpoints per source and channel, and owner-initiated audits (their bookkeeping apart from the request ledger).
const SCHEMA5 = `
CREATE INDEX IF NOT EXISTS gaps_started ON gaps(started);
CREATE TABLE IF NOT EXISTS recovery (
  gap_id INTEGER NOT NULL, channel TEXT NOT NULL, state TEXT NOT NULL, source TEXT, checkpoint TEXT, pending INTEGER NOT NULL DEFAULT 0,
  checked TEXT, error TEXT, membership TEXT, created TEXT NOT NULL, updated TEXT NOT NULL,
  PRIMARY KEY (gap_id, channel));
CREATE TABLE IF NOT EXISTS recovery_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT, ref TEXT UNIQUE NOT NULL, team TEXT, channel TEXT NOT NULL, root_ts TEXT, ts TEXT,
  kind TEXT NOT NULL, version TEXT, source TEXT NOT NULL, sources INTEGER NOT NULL DEFAULT 1, observed TEXT, state TEXT NOT NULL,
  gen INTEGER, detail TEXT, created TEXT NOT NULL, updated TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS recovery_items_thread ON recovery_items(channel, root_ts, state);
CREATE INDEX IF NOT EXISTS recovery_items_state ON recovery_items(state);
CREATE TABLE IF NOT EXISTS calls (
  purpose TEXT NOT NULL, method TEXT NOT NULL, variant TEXT NOT NULL, n INTEGER NOT NULL, first TEXT NOT NULL, last TEXT NOT NULL,
  PRIMARY KEY (purpose, method, variant));
CREATE TABLE IF NOT EXISTS journal (
  channel TEXT NOT NULL, seq INTEGER NOT NULL, gen TEXT NOT NULL, team TEXT, root_ts TEXT, ts TEXT NOT NULL, kind TEXT NOT NULL,
  version TEXT, at TEXT NOT NULL, PRIMARY KEY (channel, seq));
CREATE INDEX IF NOT EXISTS journal_at ON journal(at);
CREATE TABLE IF NOT EXISTS feed_checkpoints (
  source TEXT NOT NULL, channel TEXT NOT NULL, team TEXT, gen TEXT, checkpoint INTEGER NOT NULL, enrolled_at TEXT NOT NULL,
  covered_until TEXT, published TEXT, first INTEGER, last INTEGER, seen TEXT, read_at TEXT, issues TEXT, error TEXT, updated TEXT NOT NULL,
  PRIMARY KEY (source, channel));
CREATE TABLE IF NOT EXISTS audits (
  id INTEGER PRIMARY KEY AUTOINCREMENT, channel TEXT NOT NULL, scope TEXT NOT NULL, state TEXT NOT NULL, budget INTEGER NOT NULL,
  used INTEGER NOT NULL DEFAULT 0, progress TEXT, findings TEXT, apply TEXT, by TEXT, error TEXT, created TEXT NOT NULL, updated TEXT NOT NULL);
`

export const now = () => new Date().toISOString()
export const SELF = 'self'

export class Ledger {
  constructor(dir) {
    mkdirSync(dir, { recursive: true })
    this.db = new DatabaseSync(join(dir, 'guild.sqlite'))
    this.db.exec('PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;')
    this.db.exec(SCHEMA)
    this.db.exec(SCHEMA2)
    this.db.exec(SCHEMA3)
    this.db.exec(SCHEMA4)
    this.db.exec(SCHEMA5)
    this.upgrade()
  }
  q(sql) { return this.db.prepare(sql) }
  tx(fn) {
    this.db.exec('BEGIN IMMEDIATE')
    try { const r = fn(); this.db.exec('COMMIT'); return r } catch (e) { this.db.exec('ROLLBACK'); throw e }
  }
  cols(table) { return new Set(this.q(`PRAGMA table_info(${table})`).all().map(c => c.name)) }

  // In place: P1 ledgers keep their requests, threads, runs, receipts and pending posts.
  upgrade() {
    const have = this.cols('requests')
    for (const [c, t] of [['mode', 'TEXT'], ['recruit', "TEXT NOT NULL DEFAULT 'open'"], ['close_ts', 'TEXT'], ['close_by', 'TEXT'], ['posted_by', 'TEXT'], ['guest', 'TEXT']])
      if (!have.has(c)) this.db.exec(`ALTER TABLE requests ADD COLUMN ${c} ${t}`)
    // agguild p4: the client's own reference, what a revision declares, a kept file's digest, the frozen input list.
    // agguild p5: an acceptance taken in a conversation (participants.conversation: room, decision message, conductor,
    // acceptance id, the conductor's continuation) instead of the automatic intake.
    for (const [table, c] of [['requests', 'ref'], ['requests', 'taken_by'], ['revisions', 'decl'], ['files', 'sha256'], ['participants', 'approved_inputs'], ['participants', 'conversation'], ['requests', 'notice_rev']])
      if (!this.cols(table).has(c)) this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${c} TEXT`)
    // guild-reopen p1: follow-ups (parent, reply_ts, prior delivery, a change after acceptance), the files and metadata
    // a message carried (NULL: not known, e.g. stored before), an event's retries; indexed lookups by thread and reply.
    for (const [table, c, t] of [['requests', 'parent', 'TEXT'], ['requests', 'reply_ts', 'TEXT'], ['requests', 'prior', 'TEXT'], ['requests', 'changed', 'TEXT'],
      ['messages', 'files', 'TEXT'], ['messages', 'meta', 'TEXT'], ['reports', 'followup', 'TEXT'],
      ['events', 'attempts', 'INTEGER NOT NULL DEFAULT 0'], ['events', 'retry_at', 'TEXT'],
      // guild-reopen p2: a thread read's generation (gen: wanted; read_gen: the read under way or last completed;
      // verified_gen: classified), its per-read progress ({gen, seen}) and a hold (an audit's apply budget).
      ['thread_fetch', 'gen', 'INTEGER NOT NULL DEFAULT 1'], ['thread_fetch', 'read_gen', 'INTEGER'], ['thread_fetch', 'verified_gen', 'INTEGER'],
      ['thread_fetch', 'progress', 'TEXT'], ['thread_fetch', 'hold', 'TEXT']])
      if (!this.cols(table).has(c)) this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${c} ${t}`)
    this.db.exec(`CREATE INDEX IF NOT EXISTS requests_root ON requests(channel, root_ts);
      CREATE INDEX IF NOT EXISTS requests_parent ON requests(parent);
      CREATE UNIQUE INDEX IF NOT EXISTS requests_reply ON requests(team, channel, root_ts, reply_ts) WHERE reply_ts IS NOT NULL;
      CREATE INDEX IF NOT EXISTS requests_state ON requests(state);
      CREATE INDEX IF NOT EXISTS requests_notice ON requests(notice_id);
      CREATE INDEX IF NOT EXISTS messages_thread ON messages(channel, thread_ts);
      CREATE INDEX IF NOT EXISTS events_pending ON events(processed);
      CREATE INDEX IF NOT EXISTS prompts_open ON prompts(state);`)
    if (Number(this.get('schema') ?? 1) >= 2) return
    this.tx(() => {
      for (const r of this.q('SELECT * FROM requests').all()) {
        const mode = r.to_site ? 'addressed' : 'select'
        if (r.direction === 'out') {
          // P1 stored the poster in approved_by: it is the poster, not an approval.
          this.q('UPDATE requests SET mode=?, posted_by=coalesce(posted_by, approved_by), approved_by=NULL WHERE id=?').run(mode, r.id)
          for (const o of this.q('SELECT * FROM offers WHERE request_id=?').all(r.id)) {
            const pkey = o.user ?? `site:${o.site}`
            this.q(`INSERT OR IGNORE INTO participants(request_id, pkey, site, local, state, offer_ts, created, updated) VALUES(?,?,?,0,?,?,?,?)`)
              .run(r.id, pkey, o.site, r.selected_site === o.site ? 'selected' : 'offered', o.ts, o.at, now())
          }
          if (r.report_ts) {
            const poster = this.q('SELECT user FROM messages WHERE channel=? AND ts=?').get(r.channel, r.report_ts)?.user ?? `site:${r.report_site}`
            this.q(`INSERT OR IGNORE INTO participants(request_id, pkey, site, local, state, created, updated) VALUES(?,?,?,0,'reported',?,?)`).run(r.id, poster, r.report_site, now(), now())
            this.q(`INSERT OR IGNORE INTO reports(request_id, ts, pkey, site, text, ack_ref, ack_by, ack_at, at) VALUES(?,?,?,?,?,?,?,?,?)`)
              .run(r.id, r.report_ts, poster, r.report_site, r.report_text ?? '', r.ack_ref, r.ack_by, r.ack_at, now())
          }
          continue
        }
        this.q('UPDATE requests SET mode=? WHERE id=?').run(mode, r.id)
        this.q(`INSERT OR IGNORE INTO participants(request_id, pkey, site, local, state, select_ts, accept_key,
            approved_revision, approved_text, approved_by, approved_at, approval_via, intake, route, route_why,
            submission_key, receipt, run_ref, run_uid, run_status, run_state, submit_error, created, updated)
          VALUES(?,?,?,1,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(r.id, SELF, null, r.state, r.selection_ref, r.start_key,
          r.approved_revision, r.approved_text, r.approved_by, r.approved_at, r.approved_by ? 'page' : null,
          r.approved_workflow, r.approved_workflow ? 'workflow' : null, r.approved_workflow ? `P1: approved directly for ${r.approved_workflow}` : null,
          r.submission_key, r.receipt, r.run_ref, r.run_uid, r.run_status, r.run_state, r.submit_error, r.created, now())
        if (r.approved_by) this.q('INSERT OR IGNORE INTO approvals(request_id, kind, subject, decision, by, via, at) VALUES(?,?,?,?,?,?,?)')
          .run(r.id, 'request', `r${r.approved_revision}`, 'accepted', r.approved_by, 'page', r.approved_at ?? now())
        if (r.report_ts) this.q(`INSERT OR IGNORE INTO reports(request_id, ts, pkey, site, text, ack_ref, ack_by, ack_at, changes_ref, at) VALUES(?,?,?,?,?,?,?,?,?,?)`)
          .run(r.id, r.report_ts, SELF, r.report_site, r.report_text ?? '', r.ack_ref, r.ack_by, r.ack_at, r.changes_ref, now())
      }
      this.set('schema', 2)
    })
  }

  get(k) { return this.q('SELECT v FROM meta WHERE k=?').get(k)?.v ?? null }
  set(k, v) { this.q('INSERT INTO meta(k,v) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v').run(k, String(v)) }

  // Store a delivery; false when it was already stored (a redelivery).
  storeEvent(key, source, payload) {
    const r = this.q('INSERT OR IGNORE INTO events(event_key, source, received, payload) VALUES(?,?,?,?)').run(key, source, now(), JSON.stringify(payload))
    return r.changes > 0
  }
  // Due events in arrival order. A failed event stays pending with a later retry (five tries, then it is kept with its
  // error, shown on the page): a stored reply is never dropped before it was classified or durably handed on.
  pendingEvents() { return this.q('SELECT * FROM events WHERE processed=0 AND (retry_at IS NULL OR retry_at<=?) ORDER BY id LIMIT 200').all(now()) }
  markEvent(id, error = null) { this.q('UPDATE events SET processed=1, error=? WHERE id=?').run(error, id) }
  retryEvent(row, error) {
    const n = (row.attempts ?? 0) + 1
    if (n >= 5) return this.q('UPDATE events SET processed=1, attempts=?, error=? WHERE id=?').run(n, `gave up after ${n} tries: ${error}`, row.id)
    this.q('UPDATE events SET attempts=?, error=?, retry_at=? WHERE id=?').run(n, error, new Date(Date.now() + 30_000 * 2 ** n).toISOString(), row.id)
  }
  failedEvents() { return this.q("SELECT id, event_key, source, received, attempts, error FROM events WHERE error IS NOT NULL AND (processed=0 OR error LIKE 'gave up%') ORDER BY id DESC LIMIT 50").all() }

  message(channel, ts) { return this.q('SELECT * FROM messages WHERE channel=? AND ts=?').get(channel, ts) }
  thread(channel, rootTs) { return this.q('SELECT * FROM messages WHERE channel=? AND thread_ts=? AND ts<>? ORDER BY ts').all(channel, rootTs, rootTs) }

  request(id) { return this.q('SELECT * FROM requests WHERE id=?').get(id) }
  // The original request of a thread (indexed); a follow-up shares the root and is found by its reply.
  requestByRoot(channel, ts) { return this.q('SELECT * FROM requests WHERE channel=? AND root_ts=? AND parent IS NULL').get(channel, ts) }
  followupByReply(channel, replyTs) { return this.q('SELECT * FROM requests WHERE channel=? AND reply_ts=?').get(channel, replyTs) }
  followups(parentId) { return this.q('SELECT * FROM requests WHERE parent=? ORDER BY reply_ts').all(parentId) }
  // What the owner may be needed for, or a notice may still be up: never the whole completed history.
  attention() {
    return this.q(`SELECT * FROM requests WHERE notice_state='active'
      OR (direction='in' AND state IN ('candidate','changes-requested','offered','selected','accepting','started','ready','running','reporting','reported'))
      OR (direction='out' AND state NOT IN ('withdrawn','received'))
      OR id IN (SELECT request_id FROM prompts WHERE state='open')
      OR id IN (SELECT request_id FROM reports WHERE ack_ref IS NULL AND changes_ref IS NULL AND pkey<>'self')
      ORDER BY root_ts DESC, reply_ts DESC`).all()
  }
  requestByNotice(nid) { return this.q('SELECT * FROM requests WHERE notice_id=?').get(nid) }
  requests() { return this.q('SELECT * FROM requests ORDER BY root_ts DESC').all() }
  // Requests whose thread is still read: incoming ones not ended here (a guest's ends at 'delivered': its report and
  // every promised file shared, with no acknowledgement to wait for), outgoing ones until every report is acknowledged
  // and recruitment closed (or, without a close, for two weeks).
  openRequests() {
    return this.q(`SELECT * FROM requests WHERE (direction='in' AND state NOT IN ('passed','withdrawn','received','delivered','not-selected','other-site','closed','too-late','taken'))
      OR (direction='out' AND NOT (state='received' AND recruit='closed') AND created > ?) ORDER BY root_ts`).all(new Date(Date.now() - 14 * 86400_000).toISOString())
  }
  update(id, fields) {
    const keys = Object.keys(fields)
    if (!keys.length) return
    this.q(`UPDATE requests SET ${keys.map(k => `${k}=?`).join(', ')}, updated=? WHERE id=?`).run(...keys.map(k => fields[k] ?? null), now(), id)
  }
  log(id, what) { this.q('INSERT INTO timeline(request_id, at, what) VALUES(?,?,?)').run(id, now(), what) }
  timeline(id) { return this.q('SELECT at, what FROM timeline WHERE request_id=? ORDER BY id').all(id) }
  revisions(id) { return this.q('SELECT * FROM revisions WHERE request_id=? ORDER BY revision').all(id) }
  revision(id, rev) { return this.q('SELECT * FROM revisions WHERE request_id=? AND revision=?').get(id, rev) }
  // The input files of one revision, each with its kept copy's state.
  inputs(id, rev) { return this.q('SELECT f.* FROM inputs i JOIN files f ON f.file_id=i.file_id WHERE i.request_id=? AND i.revision=? ORDER BY f.name, f.file_id').all(id, rev) }
  isInput(fid) { return !!this.q('SELECT 1 FROM inputs WHERE file_id=?').get(fid) }

  participant(id, pkey) { return this.q('SELECT * FROM participants WHERE request_id=? AND pkey=?').get(id, pkey) }
  participants(id) { return this.q('SELECT * FROM participants WHERE request_id=? ORDER BY local DESC, created').all(id) }
  self(id) { return this.participant(id, SELF) }
  // Insert or update a participant; a new row needs at least its state.
  part(id, pkey, fields) {
    if (!this.participant(id, pkey)) this.q('INSERT INTO participants(request_id, pkey, site, local, state, created, updated) VALUES(?,?,?,?,?,?,?)').run(id, pkey, fields.site ?? null, pkey === SELF ? 1 : 0, fields.state ?? 'seen', now(), now())
    const keys = Object.keys(fields)
    if (keys.length) this.q(`UPDATE participants SET ${keys.map(k => `${k}=?`).join(', ')}, updated=? WHERE request_id=? AND pkey=?`).run(...keys.map(k => fields[k] ?? null), now(), id, pkey)
    return this.participant(id, pkey)
  }
  running() { return this.q("SELECT p.*, r.direction FROM participants p JOIN requests r ON r.id=p.request_id WHERE p.pkey='self' AND p.state IN ('started','running','reporting')").all() }

  reports(id) { return this.q('SELECT * FROM reports WHERE request_id=? ORDER BY ts').all(id) }
  report(id, ts) { return this.q('SELECT * FROM reports WHERE request_id=? AND ts=?').get(id, ts) }
  updateReport(id, ts, fields) {
    const keys = Object.keys(fields)
    this.q(`UPDATE reports SET ${keys.map(k => `${k}=?`).join(', ')} WHERE request_id=? AND ts=?`).run(...keys.map(k => fields[k] ?? null), id, ts)
  }

  files(id) { return this.q('SELECT * FROM files WHERE request_id=? ORDER BY msg_ts, name').all(id) }
  file(fid) { return this.q('SELECT * FROM files WHERE file_id=?').get(fid) }
  pendingFiles() { return this.q("SELECT * FROM files WHERE state IN ('pending','failed') AND updated < ?").all(new Date(Date.now() - 60_000).toISOString()) }

  postFiles(key) { return this.q('SELECT * FROM post_files WHERE post_key=? ORDER BY idx').all(key) }

  prompts(id) { return this.q('SELECT * FROM prompts WHERE request_id=? ORDER BY id').all(id) }
  openPrompts(id, kind) { return this.q("SELECT * FROM prompts WHERE request_id=? AND kind=? AND state='open' ORDER BY id").all(id, kind) }
  allOpenPrompts(kind) { return this.q("SELECT * FROM prompts WHERE kind=? AND state='open' ORDER BY id").all(kind) }
  prompt(pid) { return this.q('SELECT * FROM prompts WHERE id=?').get(pid) }
  updatePrompt(pid, fields) {
    const keys = Object.keys(fields)
    this.q(`UPDATE prompts SET ${keys.map(k => `${k}=?`).join(', ')}, updated=? WHERE id=?`).run(...keys.map(k => fields[k] ?? null), now(), pid)
  }

  commands(id) { return this.q('SELECT * FROM commands WHERE request_id=? ORDER BY ts').all(id) }
  approvals(id) { return this.q('SELECT * FROM approvals WHERE request_id=? ORDER BY id').all(id) }

  post(key) { return this.q('SELECT * FROM posts WHERE key=?').get(key) }
  undelivered() { return this.q("SELECT * FROM posts WHERE state IN ('pending','uncertain','files') ORDER BY created").all() }
  postsOf(id) { return this.q('SELECT * FROM posts WHERE request_id=? ORDER BY created').all(id) }

  // ---- thread fetches (guild-reopen p1, p2): one row per thread, coalesced; page progress and retries persisted ----
  // A request while a read is under way raises the wanted generation: the read in progress finishes, and the thread is
  // read once more afresh (an edit or deletion may have landed after its page was read). Returns the row.
  queueThread(channel, rootTs, reason, { hold = null } = {}) {
    const t = this.thread_(channel, rootTs)
    if (t && t.state === 'queued') { if (hold !== t.hold) this.updateThread(channel, rootTs, { hold }); return this.thread_(channel, rootTs) }
    if (t && ['fetching', 'read'].includes(t.state)) {
      if (t.gen <= (t.read_gen ?? 0)) this.updateThread(channel, rootTs, { gen: (t.read_gen ?? 0) + 1 })
      return this.thread_(channel, rootTs)
    }
    this.q(`INSERT INTO thread_fetch(channel, root_ts, reason, state, cursor, pages, attempts, next_at, requested, updated, gen, hold) VALUES(?,?,?,'queued',NULL,0,0,?,?,?,1,?)
      ON CONFLICT(channel, root_ts) DO UPDATE SET reason=excluded.reason, state='queued', cursor=NULL, pages=0, attempts=0, next_at=excluded.next_at, error=NULL, result=NULL, progress=NULL,
        requested=excluded.requested, updated=excluded.updated, gen=coalesce(thread_fetch.read_gen, 0) + 1, hold=excluded.hold`)
      .run(channel, rootTs, reason, now(), now(), now(), hold)
    return this.thread_(channel, rootTs)
  }
  // A live edit or deletion in a thread whose read is under way: verify again after that read completes.
  bumpThread(channel, rootTs) {
    const t = this.thread_(channel, rootTs)
    if (t && ['fetching', 'read'].includes(t.state) && t.gen <= (t.read_gen ?? 0)) this.updateThread(channel, rootTs, { gen: (t.read_gen ?? 0) + 1 })
  }
  thread_(channel, rootTs) { return this.q('SELECT * FROM thread_fetch WHERE channel=? AND root_ts=?').get(channel, rootTs) }
  dueThreads(limit = 20) { return this.q("SELECT * FROM thread_fetch WHERE state IN ('queued','fetching') AND hold IS NULL AND next_at<=? ORDER BY next_at LIMIT ?").all(now(), limit) }
  threadFetches() { return this.q("SELECT * FROM thread_fetch WHERE state NOT IN ('done') OR updated>? ORDER BY updated DESC LIMIT 50").all(new Date(Date.now() - 86400_000).toISOString()) }
  updateThread(channel, rootTs, fields) {
    const keys = Object.keys(fields)
    this.q(`UPDATE thread_fetch SET ${keys.map(k => `${k}=?`).join(', ')}, updated=? WHERE channel=? AND root_ts=?`).run(...keys.map(k => fields[k] ?? null), now(), channel, rootTs)
  }

  // ---- recovery items (guild-reopen p2): what must be verified, and the read that verifies it ----
  // ref identifies the change itself (team, channel, message, kind, version), so the same change reported by several
  // observers, a socket event and an audit is one item. Returns {item, fresh}.
  addItem({ team, channel, root_ts, ts, kind, version, source, observed, state = 'pending', detail = null }) {
    const ref = `${team ?? ''}:${channel}:${ts ?? root_ts}:${kind}:${version ?? ''}`
    const r = this.q(`INSERT OR IGNORE INTO recovery_items(ref, team, channel, root_ts, ts, kind, version, source, observed, state, detail, created, updated) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run(ref, team ?? null, channel, root_ts ?? null, ts ?? null, kind, version ?? null, source, observed ?? null, state, detail, now(), now())
    if (!r.changes) this.q('UPDATE recovery_items SET sources=sources+1, updated=? WHERE ref=? AND source<>?').run(now(), ref, source)
    return { item: this.q('SELECT * FROM recovery_items WHERE ref=?').get(ref), fresh: r.changes > 0 }
  }
  updateItem(id, fields) {
    const keys = Object.keys(fields)
    this.q(`UPDATE recovery_items SET ${keys.map(k => `${k}=?`).join(', ')}, updated=? WHERE id=?`).run(...keys.map(k => fields[k] ?? null), now(), id)
  }
  items(where = "state NOT IN ('verified','accounted')", ...args) { return this.q(`SELECT * FROM recovery_items WHERE ${where} ORDER BY id LIMIT 200`).all(...args) }
  itemCounts() { return Object.fromEntries(this.q('SELECT state, count(*) n FROM recovery_items GROUP BY state').all().map(x => [x.state, x.n])) }
  // A complete, classified read of generation gen verifies every item of that thread queued at or before it.
  verifyItems(channel, rootTs, gen) {
    return this.q("UPDATE recovery_items SET state='verified', updated=? WHERE channel=? AND root_ts=? AND state='queued' AND coalesce(gen, 0)<=?").run(now(), channel, rootTs, gen).changes
  }
  // A read that could not complete leaves its items visibly incomplete (never verified, never a withdrawal).
  failItems(channel, rootTs, why) { this.q("UPDATE recovery_items SET state='incomplete', detail=?, updated=? WHERE channel=? AND root_ts=? AND state='queued'").run(why, now(), channel, rootTs) }

  // ---- Slack call counters (guild-reopen p2): persisted, by purpose, method and variant (first try, page, retry) ----
  countCall(purpose, method, variant) {
    this.q(`INSERT INTO calls(purpose, method, variant, n, first, last) VALUES(?,?,?,1,?,?) ON CONFLICT(purpose, method, variant) DO UPDATE SET n=n+1, last=excluded.last`).run(purpose, method, variant, now(), now())
  }
  callCounts() { return this.q('SELECT * FROM calls ORDER BY purpose, method, variant').all() }

  // ---- coverage gaps (guild-reopen p1, p2): intervals in which a socket event may have been missed ----
  // A gap is a connection fact (started, ended). What was recovered for it is kept per channel in `recovery`.
  openGap(kind, started, detail) {
    if (this.q('SELECT 1 FROM gaps WHERE ended IS NULL').get()) return
    this.q('INSERT INTO gaps(kind, started, detail) VALUES(?,?,?)').run(kind, started ?? now(), detail ?? null)
  }
  // Ends the open gap (a reconnect ends only the connection gap) and returns the ids ended.
  closeGap(at) {
    const ids = this.q('SELECT id FROM gaps WHERE ended IS NULL').all().map(g => g.id)
    this.q('UPDATE gaps SET ended=? WHERE ended IS NULL').run(at ?? now())
    return ids
  }
  gaps(days = 14) { return this.q('SELECT * FROM gaps WHERE ended IS NULL OR ended>? ORDER BY id DESC LIMIT 100').all(new Date(Date.now() - days * 86400_000).toISOString()) }
  // Every interval, newest first, by indexed id pages (older than the display window included).
  gapPage({ before = null, limit = 50 } = {}) {
    const rows = this.q('SELECT * FROM gaps WHERE id < ? ORDER BY id DESC LIMIT ?').all(before ?? Number.MAX_SAFE_INTEGER, limit + 1)
    return { gaps: rows.slice(0, limit), next: rows.length > limit ? rows[limit - 1].id : null }
  }
  gap(id) { return this.q('SELECT * FROM gaps WHERE id=?').get(id) }
  // Recovery records: one per gap and channel this site listened to when the gap ended (earlier membership: unknown).
  ensureRecovery(gapId, channels, membership = 'at the end of the gap') {
    for (const c of channels) this.q("INSERT OR IGNORE INTO recovery(gap_id, channel, state, membership, created, updated) VALUES(?,?,'unknown',?,?,?)").run(gapId, c, membership, now(), now())
  }
  recovery(gapId) { return this.q('SELECT * FROM recovery WHERE gap_id=? ORDER BY channel').all(gapId) }
  recoveryOf(channel, states = null) { return this.q(`SELECT r.*, g.started, g.ended, g.kind FROM recovery r JOIN gaps g ON g.id=r.gap_id WHERE r.channel=?${states ? ` AND r.state IN (${states.map(() => '?').join(',')})` : ''} ORDER BY g.id`).all(channel, ...(states ?? [])) }
  updateRecovery(gapId, channel, fields) {
    const keys = Object.keys(fields)
    this.q(`UPDATE recovery SET ${keys.map(k => `${k}=?`).join(', ')}, updated=? WHERE gap_id=? AND channel=?`).run(...keys.map(k => fields[k] ?? null), now(), gapId, channel)
  }
  recoveryCounts() { return Object.fromEntries(this.q('SELECT state, count(*) n FROM recovery GROUP BY state').all().map(x => [x.state, x.n])) }
  pendingEventCount() { return this.q('SELECT count(*) n FROM events WHERE processed=0').get().n }
}
