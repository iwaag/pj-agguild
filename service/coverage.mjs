// Coverage and recovery after missed events (guild-reopen p2).
//
// A gap (ledger `gaps`) is a connection fact: this site's socket was not listening from `started` to `ended`. What is
// known about each gap per channel is its recovery record (`recovery`): unknown until some evidence covers it. Work is
// driven only by evidence: local events first, then observations from an explicitly trusted independent source (a
// feed), then an audit the owner starts with a hard call budget. Nothing here reads a completed thread on a timer, at
// startup or on a reconnect; an empty feed or a reconnect costs no Slack call.
//
// Feed (opt-in, config `feed`):
// - producer (`feed.export`: {dir, channels, id?, retainDays, retainMax}): every live reply, edit or deletion this site
//   receives on its socket is appended to the journal in the same transaction as its receipt (replayed, reconciled and
//   thread-read events are never journaled). Per channel: a sequence, the stream generation, team, channel, root,
//   message, change kind and version, and when it was received. No text, files, tokens, owner choices or run details.
//   The exported feed (one file per team and channel, written atomically) carries the retained sequence bounds and the
//   producer's own interruptions. The journal is this site's storage; the files are what it hands over.
// - consumer (`feed.sources`: [{id, dir, team, channels}]): reads only the files of a trusted source for its allowlisted
//   channels, and only for channels this site can read itself. Enrollment sets the starting checkpoint (older ranges are
//   shown as unknown). Each new sequence becomes a recovery item; the contiguous checkpoint advances in the same
//   transaction. Resets, expired ranges and holes are recorded, never skipped silently. An item names a thread to
//   check: local evidence first (no call), else the thread is read with this site's own token through the queue.
//
// Audit (config `audit`): the owner picks a channel and interval (and optionally roots, and whether to page the
// channel's history for roots not kept here), sees the estimate and sets a hard budget; every Slack attempt (discovery,
// page, retry) is counted against it before it is sent. The preview opens nothing and writes nothing to the request
// ledger. Applying selected findings reads those threads again with a budget of their own.
import { readFileSync, writeFileSync, renameSync, mkdirSync, statSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { randomBytes } from 'node:crypto'
import { now } from './ledger.mjs'

const tsNum = ts => Number(ts ?? 0)
const iso = ts => new Date(tsNum(ts) * 1000).toISOString()
const fail = (status, msg) => Object.assign(new Error(msg), { status })
const SCHEMA = 'agguild.feed.v1'
class Pause extends Error {}

export class Coverage {
  constructor({ ledger, engine, config, log }) {
    Object.assign(this, { ledger, engine, config, log })
    engine.coverage = this
    engine.onVerified = (channel, root) => { try { this.refresh(channel) } catch (e) { this.log(`coverage: ${e.message}`) } }
  }
  get feed() { const f = this.config.get().feed ?? {}; return { enabled: f.enabled !== false, export: f.export ?? null, sources: f.sources ?? [] } }
  get auditCfg() { const a = this.config.get().audit ?? {}; return { enabled: a.enabled !== false, maxBudget: a.maxBudget ?? 1000 } }
  channels() { return [this.engine.channel, ...this.engine.guestChannels.keys()].filter(Boolean) }

  // ---- gaps → recovery records ------------------------------------------------------------------------------------
  // At start: gaps recorded before this code get records for the channels known now (their membership then is unknown);
  // audits under way were interrupted and wait for an explicit continuation.
  start() {
    for (const g of this.ledger.q('SELECT g.id FROM gaps g WHERE g.ended IS NOT NULL AND NOT EXISTS (SELECT 1 FROM recovery r WHERE r.gap_id=g.id)').all())
      this.ledger.ensureRecovery(g.id, this.channels(), 'unknown: recorded before p2 (channels as of now)')
    this.ledger.q("UPDATE audits SET state='paused', error='interrupted by a restart: continue it explicitly', updated=? WHERE state='running'").run(now())
    this.ledger.q("UPDATE thread_fetch SET hold=NULL WHERE hold IS NOT NULL AND state NOT IN ('queued','fetching')").run()
    for (const c of this.channels()) this.refresh(c)
  }
  gapEnded(ids) {
    for (const id of ids) this.ledger.ensureRecovery(id, this.channels())
    for (const c of this.channels()) this.refresh(c)
    this.scheduleExport()
  }

  // ---- producer -----------------------------------------------------------------------------------------------------
  journalGen() {
    let g = this.ledger.get('journal_gen')
    if (!g) { g = `${Date.now().toString(36)}-${randomBytes(4).toString('hex')}`; this.ledger.set('journal_gen', g); this.ledger.set('journal_started', now()) }
    return g
  }
  sourceId() { return this.feed.export?.id ?? `${this.config.get().site ?? 'site'}` }
  // Called inside the receipt's transaction (Engine.envelope), for socket events only.
  observe(ev, team) {
    const x = this.feed.export
    if (!this.feed.enabled || !x || !ev || ev.type !== 'message' || !(x.channels ?? []).includes(ev.channel)) return
    let kind, ts, root, version
    if (ev.subtype === 'message_changed') { const m = ev.message ?? {}; kind = 'edit'; ts = m.ts; root = m.thread_ts; version = m.edited?.ts ?? ev.event_ts ?? ev.ts }
    else if (ev.subtype === 'message_deleted') { kind = 'delete'; ts = ev.deleted_ts; root = ev.previous_message?.thread_ts ?? this.ledger.message(ev.channel, ev.deleted_ts)?.thread_ts ?? null; version = ev.event_ts ?? ev.ts }
    else if (!ev.subtype || ['bot_message', 'thread_broadcast', 'file_share', 'me_message'].includes(ev.subtype)) { kind = 'reply'; ts = ev.ts; root = ev.thread_ts; version = ev.ts }
    else return
    if (!ts || (kind !== 'delete' && (!root || root === ts)) || (root && root === ts)) return // replies only, not roots
    const gen = this.journalGen()
    const k = `journal_seq:${ev.channel}`
    const seq = Number(this.ledger.get(k) ?? 0) + 1
    this.ledger.q('INSERT INTO journal(channel, seq, gen, team, root_ts, ts, kind, version, at) VALUES(?,?,?,?,?,?,?,?,?)').run(ev.channel, seq, gen, team ?? this.engine.me.team, root ?? null, ts, kind, version ?? null, now())
    this.ledger.set(k, seq)
    this.scheduleExport()
  }
  scheduleExport() {
    if (!this.feed.export || this._exportTimer) return
    this._exportTimer = setTimeout(() => { this._exportTimer = null; try { this.exportFeed() } catch (e) { this.log(`feed export: ${e.message}`) } }, 500)
    this._exportTimer.unref?.()
  }
  // One file per team and channel, replaced atomically: retained bounds, interruptions, references (no content).
  exportFeed() {
    const x = this.feed.export
    if (!x || !this.feed.enabled) return []
    mkdirSync(x.dir, { recursive: true })
    const gen = this.journalGen(), team = this.engine.me.team, out = []
    const keepAfter = new Date(Date.now() - (x.retainDays ?? 14) * 86400_000).toISOString()
    const started = this.ledger.get('journal_started')
    for (const channel of x.channels ?? []) {
      this.ledger.q('DELETE FROM journal WHERE channel=? AND (at<? OR seq<=?)').run(channel, keepAfter, Number(this.ledger.get(`journal_seq:${channel}`) ?? 0) - (x.retainMax ?? 5000))
      const refs = this.ledger.q('SELECT seq, root_ts AS root, ts, kind, version, at FROM journal WHERE channel=? AND gen=? ORDER BY seq').all(channel, gen)
      const last = Number(this.ledger.get(`journal_seq:${channel}`) ?? 0)
      const interruptions = this.ledger.q('SELECT kind, started, ended FROM gaps WHERE (ended IS NULL OR ended>?) AND (ended IS NULL OR ended>?) ORDER BY id').all(keepAfter, started ?? '')
        .map(g => ({ started: g.started, ended: g.ended, kind: g.kind }))
      const body = { schema: SCHEMA, source: this.sourceId(), gen, team, channel, journal_started: started, published: now(), first: refs[0]?.seq ?? last + 1, last, retain: { days: x.retainDays ?? 14, max: x.retainMax ?? 5000 }, interruptions, refs }
      const f = join(x.dir, `${team}-${channel}.json`)
      writeFileSync(`${f}.tmp`, JSON.stringify(body))
      renameSync(`${f}.tmp`, f)
      out.push({ channel, file: f, first: body.first, last })
    }
    return out
  }
  journalSummary() {
    const x = this.feed.export
    if (!x) return null
    return { id: this.sourceId(), gen: this.ledger.get('journal_gen'), started: this.ledger.get('journal_started'), dir: x.dir, channels: (x.channels ?? []).map(c => ({ channel: c, last: Number(this.ledger.get(`journal_seq:${c}`) ?? 0), retained: this.ledger.q('SELECT count(*) n, min(seq) first FROM journal WHERE channel=?').get(c) })) }
  }

  // ---- consumer -----------------------------------------------------------------------------------------------------
  cp(source, channel) { const r = this.ledger.q('SELECT * FROM feed_checkpoints WHERE source=? AND channel=?').get(source, channel); return r ? { ...r, seen: JSON.parse(r.seen ?? '[]'), issues: JSON.parse(r.issues ?? '{"events":[],"interruptions":[]}') } : null }
  saveCp(c) {
    this.ledger.q(`INSERT INTO feed_checkpoints(source, channel, team, gen, checkpoint, enrolled_at, covered_until, published, first, last, seen, read_at, issues, error, updated) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(source, channel) DO UPDATE SET team=excluded.team, gen=excluded.gen, checkpoint=excluded.checkpoint, covered_until=excluded.covered_until, published=excluded.published, first=excluded.first, last=excluded.last,
        seen=excluded.seen, read_at=excluded.read_at, issues=excluded.issues, error=excluded.error, updated=excluded.updated`)
      .run(c.source, c.channel, c.team ?? null, c.gen ?? null, c.checkpoint, c.enrolled_at, c.covered_until ?? null, c.published ?? null, c.first ?? null, c.last ?? null, JSON.stringify(c.seen ?? []), c.read_at ?? null, JSON.stringify(c.issues), c.error ?? null, now())
  }
  cpError(src, channel, error) {
    const c = this.cp(src.id, channel)
    if (c) { c.error = error; c.read_at = now(); this.saveCp(c) }
    else this.ledger.q(`INSERT OR IGNORE INTO feed_checkpoints(source, channel, team, checkpoint, enrolled_at, issues, error, updated) VALUES(?,?,?,-1,'',?,?,?)`).run(src.id, channel, src.team ?? null, JSON.stringify({ events: [], interruptions: [] }), error, now())
  }
  // Read every trusted source's feed for its allowlisted channels (local files only; no Slack call), then check the
  // new items against local evidence and queue the threads still to verify.
  consume() {
    if (!this.feed.enabled) return { disabled: true }
    const out = []
    for (const src of this.feed.sources) {
      for (const channel of src.channels ?? []) {
        const file = join(src.dir, `${src.team}-${channel}.json`)
        let f
        try { f = JSON.parse(readFileSync(file, 'utf8')) } catch (e) { this.cpError(src, channel, `feed not readable: ${e.code ?? e.message}`); out.push({ source: src.id, channel, error: e.code ?? e.message }); continue }
        const bad = f.schema !== SCHEMA ? `unknown schema ${f.schema}` : f.source !== src.id ? `the feed names ${f.source}, not the trusted ${src.id}` : f.team !== src.team || f.channel !== channel ? 'team or channel differs from the file name' : !this.engine.listens(channel) ? 'this site cannot read that channel itself' : null
        if (bad) { this.cpError(src, channel, `rejected: ${bad}`); out.push({ source: src.id, channel, error: bad }); continue }
        out.push({ source: src.id, channel, ...this.ledger.tx(() => this.ingest(src, channel, f)) })
      }
    }
    const items = this.processItems()
    for (const c of this.channels()) this.refresh(c)
    return { feeds: out, items }
  }
  ingest(src, channel, f) {
    let c = this.cp(src.id, channel)
    const ev = what => c.issues.events.push({ at: now(), ...what })
    if (!c || c.checkpoint < 0 || !c.enrolled_at) {
      // enrollment: from here on; what came before is unknown
      c = { source: src.id, channel, team: f.team, gen: f.gen, checkpoint: f.last, enrolled_at: now(), seen: [], issues: { events: [{ at: now(), kind: 'enrolled', detail: `from sequence ${f.last + 1}; earlier changes are not known from this source` }], interruptions: [] } }
    }
    let added = 0, dup = 0
    if (c.gen !== f.gen) {
      ev({ kind: 'reset', detail: `stream ${c.gen} → ${f.gen}: sequences after ${c.checkpoint} of the old stream are unverifiable`, from: c.covered_until })
      c.gen = f.gen; c.checkpoint = (f.first ?? 1) - 1; c.seen = []
    }
    if (f.first > c.checkpoint + 1) {
      ev({ kind: 'expired', detail: `sequences ${c.checkpoint + 1}–${f.first - 1} are no longer retained by the source: unverifiable`, from: c.covered_until })
      c.checkpoint = f.first - 1; c.seen = c.seen.filter(s => s > c.checkpoint)
    }
    const seen = new Set(c.seen)
    for (const r of f.refs ?? []) {
      if (r.seq <= c.checkpoint || seen.has(r.seq)) continue
      const { fresh } = this.ledger.addItem({ team: f.team, channel, root_ts: r.root ?? null, ts: r.ts, kind: r.kind, version: r.version, source: src.id, observed: r.at, state: r.root ? 'pending' : 'unresolved', detail: r.root ? null : 'the source did not know the root' })
      fresh ? added++ : dup++
      seen.add(r.seq)
    }
    while (seen.has(c.checkpoint + 1)) { seen.delete(c.checkpoint + 1); c.checkpoint++ }
    c.seen = [...seen].sort((a, b) => a - b)
    if (c.seen.length) c.error = `missing sequences after ${c.checkpoint} (later ones are queued; the checkpoint waits)`
    else c.error = null
    c.published = f.published; c.first = f.first; c.last = f.last; c.read_at = now(); c.team = f.team
    if (!c.seen.length && c.checkpoint >= f.last) c.covered_until = f.published
    c.issues.interruptions = f.interruptions ?? []
    c.issues.events = c.issues.events.slice(-50)
    this.saveCp(c)
    return { checkpoint: c.checkpoint, added, duplicates: dup, holes: c.seen.length }
  }

  // Items not yet verified: resolve the root locally, accept only channels this site reads, skip what local evidence
  // already holds (no Slack call), queue the rest per thread (coalesced; the read's generation is recorded).
  processItems() {
    const counts = { accounted: 0, queued: 0, unresolved: 0, rejected: 0 }
    for (const it of this.ledger.items("state IN ('pending','unresolved')")) {
      let root = it.root_ts
      if (!root && it.ts) root = this.ledger.message(it.channel, it.ts)?.thread_ts ?? null
      if (!this.engine.listens(it.channel)) { this.ledger.updateItem(it.id, { state: 'rejected', detail: 'outside the channels this site reads' }); counts.rejected++; continue }
      const local = it.ts ? this.ledger.message(it.channel, it.ts) : null
      const accounted = it.kind === 'reply' ? !!local : it.kind === 'edit' ? !!local && (local.deleted || tsNum(local.edited) >= tsNum(it.version)) : it.kind === 'delete' ? !!local?.deleted : false
      if (accounted) { this.ledger.updateItem(it.id, { state: 'accounted', root_ts: root }); counts.accounted++; continue }
      if (!root) { if (it.state !== 'unresolved') this.ledger.updateItem(it.id, { state: 'unresolved', detail: 'no root known for this message: name its thread (recovery by link) or audit the channel' }); counts.unresolved++; continue }
      const t = this.ledger.queueThread(it.channel, root, 'source')
      this.ledger.updateItem(it.id, { state: 'queued', root_ts: root, gen: t.gen, detail: null })
      counts.queued++
    }
    if (counts.queued) queueMicrotask(() => this.engine.fetchThreads().catch(e => this.log(`threads: ${e.message}`)))
    return counts
  }

  // Recovery records of a channel from the evidence: a trusted source whose contiguous checkpoint reached past the gap,
  // enrolled before it and not interrupted itself during it, covers it; its items in the interval must be verified.
  refresh(channel) {
    const sources = this.ledger.q('SELECT * FROM feed_checkpoints WHERE channel=? AND enrolled_at<>\'\'').all(channel).map(c => ({ ...c, issues: JSON.parse(c.issues ?? '{}') }))
    for (const rec of this.ledger.recoveryOf(channel)) {
      if (!rec.ended) continue
      const g = { started: rec.started, ended: rec.ended }
      let best = null, why = null
      for (const s of sources) {
        if (s.enrolled_at > g.started) { why = why ?? `${s.source} enrolled after this interval began`; continue }
        if (!s.covered_until || s.covered_until < g.ended) { why = `${s.source} has not yet published past this interval`; continue }
        const hit = (s.issues.interruptions ?? []).find(i => i.started < g.ended && (!i.ended || i.ended > g.started))
        if (hit) { why = `${s.source} was itself interrupted (${hit.kind})`; continue }
        const lost = (s.issues.events ?? []).find(e => ['reset', 'expired'].includes(e.kind) && (!e.from || e.from < g.ended) && e.at > g.started)
        if (lost) { why = `${s.source}: ${lost.detail}`; continue }
        best = s; break
      }
      if (!best) { this.ledger.updateRecovery(rec.gap_id, channel, { state: rec.checked ? 'unknown, audited' : 'unknown', source: null, pending: 0, error: why ?? 'no independent source: only local events and explicit recovery' }); continue }
      const lo = new Date(Date.parse(g.started) - 60_000).toISOString(), hi = new Date(Date.parse(g.ended) + 60_000).toISOString()
      const st = Object.fromEntries(this.ledger.q('SELECT state, count(*) n FROM recovery_items WHERE channel=? AND observed BETWEEN ? AND ? GROUP BY state').all(channel, lo, hi).map(x => [x.state, x.n]))
      const pending = (st.pending ?? 0) + (st.queued ?? 0)
      const bad = (st.incomplete ?? 0) + (st.unresolved ?? 0) + (st.rejected ?? 0)
      this.ledger.updateRecovery(rec.gap_id, channel, { state: pending ? 'pending' : bad ? 'incomplete' : 'covered', source: best.source, checkpoint: `${best.gen}:${best.checkpoint}`, pending, error: bad ? `${bad} observation(s) could not be verified` : null })
    }
  }

  // ---- audit --------------------------------------------------------------------------------------------------------
  localRoots(channel) {
    return this.ledger.q(`SELECT r.root_ts AS ts, r.state, (SELECT max(ts) FROM messages m WHERE m.channel=r.channel AND m.thread_ts=r.root_ts AND m.ts<>r.root_ts) AS last_local,
      (SELECT count(*) FROM messages m WHERE m.channel=r.channel AND m.thread_ts=r.root_ts AND m.ts<>r.root_ts) AS n_local
      FROM requests r WHERE r.channel=? AND r.parent IS NULL AND r.direction='in' ORDER BY r.root_ts DESC`).all(channel)
  }
  // What an audit would cover and cost, from this ledger only (no Slack call).
  estimate({ channel, from, to, roots = null, history = false, gap = null }) {
    if (!this.auditCfg.enabled) throw fail(409, 'audits are paused (config audit.enabled = false)')
    if (gap) { const g = this.ledger.gap(Number(gap)); if (!g) throw fail(404, 'no such interval'); from = from ?? g.started; to = to ?? g.ended ?? now() }
    if (!channel || !this.engine.listens(channel)) throw fail(403, `${channel ?? '(none)'} is not a channel this site reads`)
    const local = this.localRoots(channel)
    const sel = roots?.length ? roots : null
    const cands = sel ? sel.map(ts => local.find(r => r.ts === ts) ?? { ts, n_local: 0 }) : local
    const rootsKnown = this.ledger.q('SELECT count(*) n FROM messages WHERE channel=? AND (thread_ts IS NULL OR thread_ts=ts)').get(channel).n
    const historyPages = history && !sel ? Math.max(1, Math.ceil(rootsKnown / 200)) : 0
    const threadPages = cands.reduce((a, r) => a + Math.max(1, Math.ceil(((r.n_local ?? 0) + 1) / 200)), 0)
    const gaps = this.ledger.q('SELECT g.*, r.state AS rstate, r.source, r.pending FROM gaps g LEFT JOIN recovery r ON r.gap_id=g.id AND r.channel=? WHERE g.started<? AND (g.ended IS NULL OR g.ended>?) ORDER BY g.id').all(channel, to ?? now(), from ?? '')
    const evidence = { localEvents: this.ledger.pendingEventCount(), sources: this.ledger.q("SELECT source, covered_until, checkpoint, error FROM feed_checkpoints WHERE channel=?").all(channel), items: this.ledger.q("SELECT state, count(*) n FROM recovery_items WHERE channel=? GROUP BY state").all(channel) }
    return {
      channel, from: from ?? null, to: to ?? null, history: !!history && !sel, roots: sel, gaps, evidence,
      candidates: cands.length, rootsKept: local.length, estimate: { historyPages, threadPages, calls: historyPages + threadPages, note: 'plus retries, extra pages of long threads, and roots found only in the history' },
      limits: [
        'A root created long before the interval can still have received the missing reply: every kept root is a candidate, newest first, those whose reply metadata changed first.',
        'Reply counts and the latest reply time can hide edits and deletions: an unchanged count does not prove nothing changed.',
        history ? 'The channel history is paged from the newest root to the oldest; each page counts against the budget.' : 'Roots this site never stored are not candidates unless the channel history is paged (option) or the root is named.',
        'The audit reads with this site\'s own Slack access. A preview opens nothing; only findings you select are applied.',
      ],
    }
  }
  audit(id) { const a = this.ledger.q('SELECT * FROM audits WHERE id=?').get(Number(id)); if (!a) throw fail(404, 'no such audit'); return { ...a, scope: JSON.parse(a.scope), progress: JSON.parse(a.progress ?? '{}'), findings: JSON.parse(a.findings ?? '[]'), apply: JSON.parse(a.apply ?? 'null') } }
  audits(limit = 20) { return this.ledger.q('SELECT id FROM audits ORDER BY id DESC LIMIT ?').all(limit).map(x => this.audit(x.id)) }
  saveAudit(a, fields) { const keys = Object.keys(fields); this.ledger.q(`UPDATE audits SET ${keys.map(k => `${k}=?`).join(', ')}, updated=? WHERE id=?`).run(...keys.map(k => (typeof fields[k] === 'object' && fields[k] !== null ? JSON.stringify(fields[k]) : fields[k] ?? null)), now(), a.id) }
  budgetOf(v) {
    const b = Number(v)
    if (!Number.isFinite(b) || !Number.isInteger(b) || b <= 0) throw fail(400, 'a hard call budget: a positive whole number')
    if (b > this.auditCfg.maxBudget) throw fail(400, `at most ${this.auditCfg.maxBudget} calls per step (config audit.maxBudget)`)
    return b
  }
  startAudit({ channel, from, to, roots = null, history = false, gap = null, budget, by }) {
    const b = this.budgetOf(budget)
    const est = this.estimate({ channel, from, to, roots, history, gap })
    const local = this.localRoots(channel)
    const cands = (est.roots ?? local.map(r => r.ts)).map(ts => ({ ts, n_local: local.find(r => r.ts === ts)?.n_local ?? 0, last_local: local.find(r => r.ts === ts)?.last_local ?? null }))
    const scope = { channel, from: est.from, to: est.to, roots: est.roots, history: est.history, estimate: est.estimate }
    const progress = { phase: est.history ? 'discover' : 'threads', cursor: null, meta: {}, candidates: cands, inspected: [], current: null }
    const id = this.ledger.q("INSERT INTO audits(channel, scope, state, budget, used, progress, findings, by, created, updated) VALUES(?,?, 'running', ?, 0, ?, '[]', ?, ?, ?)").run(channel, JSON.stringify(scope), b, JSON.stringify(progress), by ?? null, now(), now()).lastInsertRowid
    this.runAudit(Number(id))
    return this.audit(id)
  }
  continueAudit(id, { budget, by }) {
    const a = this.audit(id)
    if (!['paused'].includes(a.state)) throw fail(409, `the audit is ${a.state}`)
    this.saveAudit(a, { budget: a.budget + this.budgetOf(budget), state: 'running', error: null })
    this.runAudit(a.id)
    return this.audit(id)
  }
  cancelAudit(id) { const a = this.audit(id); if (['running', 'paused'].includes(a.state)) this.saveAudit(a, { state: 'cancelled' }); return this.audit(id) }

  // One Slack attempt within the audit's budget: counted before it is sent, a 429 waits its Retry-After and counts again.
  async auditCall(a, method, args) {
    for (;;) {
      const cur = this.audit(a.id)
      if (cur.state !== 'running') throw new Pause(cur.state)
      if (cur.used >= cur.budget) throw new Pause('budget')
      this.ledger.q('UPDATE audits SET used=used+1, updated=? WHERE id=?').run(now(), a.id)
      try { return await this.engine.slack.as('audit', () => this.engine.slack.call(method, args, { retry: false })) }
      catch (e) { if (e.slack === 'ratelimited' || e.retryAfter) { await new Promise(r => setTimeout(r, (e.retryAfter ?? 5) * 1000)); continue } throw e }
    }
  }
  runAudit(id) {
    if (this._auditing?.has(id)) return
    ;(this._auditing ??= new Set()).add(id)
    this._runAudit(id).catch(e => { try { this.saveAudit({ id }, { state: 'paused', error: e.message }) } catch { /* gone */ } this.log(`audit ${id}: ${e.message}`) }).finally(() => this._auditing.delete(id))
  }
  async _runAudit(id) {
    let a = this.audit(id)
    const p = a.progress, channel = a.channel
    const save = () => this.saveAudit(a, { progress: p, findings: a.findings })
    try {
      // Discovery: the channel's history, newest first, every page counted.
      while (p.phase === 'discover') {
        const j = await this.auditCall(a, 'conversations.history', { channel, limit: 200, cursor: p.cursor ?? undefined, include_all_metadata: true })
        for (const m of j.messages ?? []) if (!m.thread_ts || m.thread_ts === m.ts) p.meta[m.ts] = { replies: m.reply_count ?? 0, latest: m.latest_reply ?? null }
        p.cursor = j.response_metadata?.next_cursor || null
        if (!p.cursor) {
          p.phase = 'threads'
          const known = new Set(p.candidates.map(c => c.ts))
          for (const [ts, m] of Object.entries(p.meta)) if (!known.has(ts) && m.replies > 0) p.candidates.push({ ts, n_local: 0, last_local: null, history_only: true })
          for (const c of p.candidates) { const m = p.meta[c.ts]; if (m) Object.assign(c, { replies: m.replies, latest: m.latest }) }
          const from = a.scope.from ? Date.parse(a.scope.from) / 1000 : 0
          // changed reply metadata in the interval first, then kept roots newest first, then roots seen only in the history
          const prio = c => (c.latest && tsNum(c.latest) >= from && tsNum(c.latest) > tsNum(c.last_local) ? 0 : c.history_only ? 2 : 1)
          p.candidates.sort((x, y) => prio(x) - prio(y) || tsNum(y.ts) - tsNum(x.ts))
          p.candidates = p.candidates.filter(c => !(c.replies === 0 && !c.n_local))
        }
        save()
      }
      // Threads: each candidate read through, pages counted; classified without writing to the request ledger.
      const done = new Set(p.inspected.map(i => i.root))
      for (const c of p.candidates) {
        if (done.has(c.ts)) continue
        const cur = p.current?.root === c.ts ? p.current : (p.current = { root: c.ts, cursor: null, msgs: [], pages: 0 })
        let error = null
        try {
          do {
            const j = await this.auditCall(a, 'conversations.replies', { channel, ts: c.ts, limit: 200, cursor: cur.cursor ?? undefined, include_all_metadata: true })
            cur.msgs.push(...(j.messages ?? []).filter(m => !cur.msgs.some(x => x.ts === m.ts)))
            cur.cursor = j.response_metadata?.next_cursor || null
            cur.pages++
            save()
          } while (cur.cursor)
        } catch (e) { if (e instanceof Pause) throw e; error = e.slack ?? e.message }
        let found = []
        if (!error) {
          try {
            const v = this.engine.previewOf(channel, c.ts, cur.msgs)
            found = v.replies.filter(x => x.opens || x.why === 'unknown').map(x => ({ root: c.ts, request: v.request, reply: x.reply, opens: x.opens, why: x.why, text: x.text, prior: x.prior }))
          } catch (e) { error = e.message }
        }
        p.inspected.push({ root: c.ts, pages: cur.pages, messages: cur.msgs.length, error, findings: found.length, at: now() })
        a.findings.push(...found)
        p.current = null
        save()
      }
      p.phase = 'done'
      a = { ...this.audit(id), progress: p, findings: a.findings }
      this.saveAudit(a, { state: 'done', progress: p, findings: a.findings })
    } catch (e) {
      if (!(e instanceof Pause)) throw e
      save()
      if (e.message === 'budget') this.saveAudit(a, { state: 'paused', error: 'the call budget is used up: continue with more, or apply what was found' })
    }
    this.noteAudit(this.audit(id))
  }
  // The audit's coverage, kept with the recovery records of its interval (it never clears an interval by itself).
  noteAudit(a) {
    const total = a.progress.candidates.length, inspected = a.progress.inspected.length
    for (const rec of this.ledger.recoveryOf(a.channel)) {
      if (a.scope.from && rec.ended && rec.ended < a.scope.from) continue
      if (a.scope.to && rec.started > a.scope.to) continue
      const checked = JSON.parse(rec.checked ?? '[]').filter(x => x.audit !== a.id)
      checked.push({ audit: a.id, state: a.state, inspected, of: total, findings: a.findings.length, history: a.scope.history, at: now() })
      this.ledger.updateRecovery(rec.gap_id, a.channel, { checked: JSON.stringify(checked.slice(-10)) })
    }
    this.refresh(a.channel)
  }
  // Apply selected findings: each thread read again with this site's own access (current membership, the classifier's
  // fresh checks, existing handling), within a budget of its own. Nothing already opened, accepted or delivered repeats.
  async applyAudit(id, { roots, budget, by }) {
    const a = this.audit(id)
    const b = this.budgetOf(budget)
    const sel = [...new Set((roots ?? []).filter(Boolean))]
    if (!sel.length) throw fail(400, 'select the findings (roots) to apply')
    const prev = a.apply ?? { used: 0, budget: 0, results: [] }
    const ap = { budget: prev.budget + b, used: prev.used, results: prev.results, by: by ?? null, at: now() }
    const left = { left: b }
    await this.engine.slack.as('audit:apply', () => this.engine.refreshGuestChannels()).catch(e => this.log(`guest channels: ${e.message}`))
    left.left--; ap.used++
    for (const root of sel) {
      const f = a.findings.filter(x => x.root === root)
      if (!this.engine.listens(a.channel)) { ap.results.push({ root, result: 'inaccessible: this site no longer reads the channel' }); continue }
      if (left.left <= 0) { ap.results.push({ root, result: 'not applied: the apply budget is used up' }); continue }
      for (const x of f) this.ledger.addItem({ team: this.engine.me.team, channel: a.channel, root_ts: root, ts: x.reply, kind: 'audit', version: String(a.id), source: `audit:${a.id}`, observed: now(), state: 'queued' })
      const t = this.ledger.queueThread(a.channel, root, 'audit', { hold: `audit:${a.id}` })
      this.ledger.q("UPDATE recovery_items SET gen=? WHERE source=? AND root_ts=? AND state='queued'").run(t.gen, `audit:${a.id}`, root)
      const before = left.left
      const after = await this.engine.fetchThread(a.channel, root, { budget: left })
      ap.used += before - left.left
      while (this.engine.busy) await new Promise(r => setTimeout(r, 50))
      await this.engine.drain()
      const t2 = this.ledger.thread_(a.channel, root)
      if (['queued', 'fetching'].includes(t2?.state)) { ap.results.push({ root, result: 'paused: the apply budget ran out mid-thread (held; apply again with more)' }); continue }
      this.ledger.updateThread(a.channel, root, { hold: null })
      if (['incomplete', 'failed'].includes(t2?.state)) { ap.results.push({ root, result: `incomplete: ${t2.error}` }); continue }
      const r = this.ledger.requestByRoot(a.channel, root)
      const res = f.map(x => {
        const fu = this.ledger.followupByReply(a.channel, x.reply)
        return { reply: x.reply, result: fu ? `${fu.id} (${this.ledger.self(fu.id)?.state})` : 'not opened (changed since the preview, or handled elsewhere)' }
      })
      ap.results.push({ root, request: r?.id ?? null, result: after?.state ?? '?', replies: res })
    }
    this.saveAudit(a, { apply: ap })
    this.refresh(a.channel)
    return this.audit(id)
  }

  // ---- summary ------------------------------------------------------------------------------------------------------
  summary({ before = null, limit = 50 } = {}) {
    const page = this.ledger.gapPage({ before: before ? Number(before) : null, limit })
    const gaps = page.gaps.map(g => ({ ...g, recovery: this.ledger.recovery(g.id).map(r => ({ ...r, checked: JSON.parse(r.checked ?? 'null') })) }))
    const oldest = this.ledger.q("SELECT min(observed) o FROM recovery_items WHERE state IN ('pending','queued')").get().o
    return {
      mode: this.feed.sources.length && this.feed.enabled ? 'source' : 'standalone',
      gaps, next: page.next,
      recovery: this.ledger.recoveryCounts(),
      separated: {
        queuedLocalEvents: this.ledger.pendingEventCount(),
        failedProcessing: this.ledger.failedEvents().length,
        awaitingVerification: this.ledger.q("SELECT count(*) n FROM recovery_items WHERE state IN ('pending','queued')").get().n,
        oldestAwaiting: oldest,
        unverifiable: this.ledger.q("SELECT count(*) n FROM recovery_items WHERE state IN ('incomplete','unresolved','rejected')").get().n,
        unknownIntervals: this.ledger.q("SELECT count(*) n FROM recovery WHERE state LIKE 'unknown%'").get().n,
      },
      items: this.ledger.itemCounts(),
      sources: this.ledger.q('SELECT * FROM feed_checkpoints ORDER BY source, channel').all().map(c => ({ ...c, seen: JSON.parse(c.seen ?? '[]'), issues: JSON.parse(c.issues ?? '{}'), lag_s: c.published ? Math.round((Date.now() - Date.parse(c.published)) / 1000) : null })),
      journal: this.journalSummary(),
      audits: this.audits(10).map(a => ({ id: a.id, channel: a.channel, state: a.state, budget: a.budget, used: a.used, scope: a.scope, inspected: a.progress.inspected?.length ?? 0, candidates: a.progress.candidates?.length ?? 0, findings: a.findings.length, apply: a.apply, error: a.error, created: a.created })),
      config: { feedEnabled: this.feed.enabled, exporting: !!this.feed.export, sources: this.feed.sources.map(s => ({ id: s.id, team: s.team, channels: s.channels })), auditEnabled: this.auditCfg.enabled, maxBudget: this.auditCfg.maxBudget, pagesPerPass: this.config.get().recovery?.pagesPerPass ?? 10 },
    }
  }
}
export { iso }
