// What the service does with what it hears and with what the owner decides.
//
// Incoming request, this site's participation (participants row 'self'):
//   candidate → passed | closed (recruitment closed first)
//   candidate → Accept → addressed/all: accepting → (our "Accepted by" confirmed in Slack, before any close) started
//                       select: offered → selected (the requester's "Selected: us") → accepting → started
//   accepting → too-late (the requester closed before our acceptance)
//   an acceptance taken in a conversation (agguild p5; participants.conversation): accepting → ready (confirmed in the
//   thread; nothing is submitted) → the room's conductor commissions the work → reporting → reported/delivered
//   started → running → reporting → reported → received | changes-requested;   other-site; withdrawn; not-selected
//   a guest's request (requests.guest): candidate → accepting → started → running → reporting → reported →
//   delivered (the report and every promised file shared; a guest acknowledges nothing). A guest's request goes to
//   every site in the channel; the first acceptance in the thread takes it: candidate → taken, accepting → taken
// A follow-up (guild-reopen p1): the requester's ordinary reply after a completed delivery is a request row of its own
//   (id <original id>:<reply ts>, parent, reply_ts, prior = the delivery it follows), with this site's own part:
//   candidate → passed | taken (another site's "Follow-up accepted by … (reply <ts>)" first) | withdrawn (reply deleted)
//   candidate → Accept → accepting → started/ready → … → delivered | reported → received, as any request.
// Outgoing request (this site asks): one participant per answering site (keyed by its Slack identity):
//   offered → selected → working → reported (each report acknowledged on its own); the request: posted → offered →
//   in-progress → reported → received, and recruitment open → closed.
import { readFileSync, statSync, mkdirSync, writeFileSync, renameSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { now, SELF } from './ledger.mjs'
import { replyKind, rootOf, fmt, submissionText, cleanSite, commandOf, followupKind, followupSubmissionText } from './guild.mjs'
import { classify, viewOf, viewOfRow } from './followup.mjs'
import { zip } from './zip.mjs'
import { noticeIdOf, noticeWanted, personRequests } from './obligations.mjs'

const TERMINAL_RUN = new Set(['completed', 'failed', 'cancelled', 'stopped'])
const STARTED = ['started', 'ready', 'running', 'reporting', 'reported', 'received', 'delivered', 'changes-requested']
const short = (s, n = 140) => { const t = (s ?? '').replace(/\s+/g, ' ').trim(); return t.length > n ? `${t.slice(0, n - 1)}…` : t }
const fail = (status, msg) => Object.assign(new Error(msg), { status })
const tsNum = ts => Number(ts ?? 0)
const MAX_UPLOAD = 200 * 1024 * 1024
const enc = encodeURIComponent
// The files a message carries now (a removed file leaves a tombstone).
const filesOf = m => (m.files ?? []).filter(f => f.id && f.mode !== 'tombstone')
const declOf = ({ ref, input }) => (ref || input ? JSON.stringify({ ref: ref ?? null, input: input ?? null }) : null)

export class Engine {
  constructor({ ledger, slack, core, config, log, dataDir }) {
    Object.assign(this, { ledger, slack, core, config, log, dataDir })
    this.me = { user: null, bot: null, team: null, name: null }
    this.state = { socket: 'starting', detail: '', lastError: null }
    this.names = new Map()
    this.busy = false
    this._owner = { mtime: -1, value: null }
  }
  get site() { return this.config.get().site }
  get channel() { return this.config.get().channel }
  get intake() { return this.config.get().intake ?? null }
  rid(channel, ts) { return `${this.me.team}:${channel}:${ts}` }
  // binding takes no new request, but its threads stay where they are).
  // Guest channels: every private channel this site's bot was invited to, other than the regular guild channel. The
  // invitation is the administrator's decision that this channel's guest may ask this site; nothing is configured here.
  // Removing the bot from the channel ends it. The set is read from Slack at start and on each reconcile, and a
  // message event from a private channel adds its channel at once.
  guestChannels = new Map() // id → name
  isGuestChannel(channel) { return !!channel && channel !== this.channel && this.guestChannels.has(channel) }
  listens(channel) { return !!channel && (channel === this.channel || this.guestChannels.has(channel)) }
  async refreshGuestChannels() {
    const chans = await this.slack.all('users.conversations', { types: 'private_channel', exclude_archived: true }, 'channels')
    this.guestChannels = new Map(chans.filter(c => c.id !== this.channel).map(c => [c.id, c.name]))
  }

  // The owner binding (owner.mjs writes it; read again when the file changes).
  owner() {
    const f = join(this.dataDir, 'owner.json')
    let m = null
    try { m = statSync(f).mtimeMs } catch { this._owner = { mtime: -1, value: null }; return null }
    if (m !== this._owner.mtime) { let v = null; try { v = JSON.parse(readFileSync(f, 'utf8')) } catch { /* unreadable: no binding */ } this._owner = { mtime: m, value: v } }
    return this._owner.value
  }

  async start() {
    const a = await this.slack.call('auth.test')
    this.me = { user: a.user_id, bot: a.bot_id, team: a.team_id, teamName: a.team, url: a.url, name: a.user }
    try { const u = (await this.slack.call('users.info', { user: a.user_id })).user; this.me.name = u?.profile?.display_name || u?.real_name || u?.name || a.user } catch { /* users:read */ }
    this.ledger.set('team', a.team_id)
    if (!this.channel) {
      const chans = await this.slack.all('users.conversations', { types: 'public_channel,private_channel', exclude_archived: true }, 'channels').catch(() => [])
      if (chans.length === 1) { this.config.save({ channel: chans[0].id, channelName: chans[0].name }); this.log(`guild channel: #${chans[0].name} (the only channel the bot is in)`) }
    }
  }

  // ---- input ----------------------------------------------------------------------------------------
  async envelope(env) {
    const ev = env.payload?.event
    const key = env.payload?.event_id ?? `env:${env.envelope_id}`
    // guild-reopen p2: the receipt and its journal entry (when this site exports a feed) are one transaction; a live
    // edit or deletion in a thread being read asks for a fresh read after it.
    this.ledger.tx(() => {
      if (this.ledger.storeEvent(key, 'socket', { team: env.payload?.team_id, event: ev ?? null })) this.coverage?.observe(ev, env.payload?.team_id)
    })
    if (ev?.type === 'message' && ['message_changed', 'message_deleted'].includes(ev.subtype)) {
      const root = ev.message?.thread_ts ?? ev.previous_message?.thread_ts ?? this.ledger.message(ev.channel, ev.deleted_ts ?? ev.message?.ts)?.thread_ts
      if (root) this.ledger.bumpThread(ev.channel, root)
    }
    queueMicrotask(() => this.drain())
  }

  async drain() {
    if (this.busy) return
    this.busy = true
    try {
      for (let rows = this.ledger.pendingEvents(); rows.length; rows = this.ledger.pendingEvents()) {
        for (const row of rows) {
          try { const p = JSON.parse(row.payload); await this.apply(p.event, p.team); this.ledger.markEvent(row.id) }
          catch (e) { this.log(`event ${row.event_key}: ${e.stack ?? e.message}`); this.ledger.retryEvent(row, e.message) }
        }
      }
    } finally { this.busy = false }
  }

  async apply(ev, team) {
    if (ev?.type === 'agguild_thread') return this.threadComplete(ev)
    if (ev?.type === 'message' && ev.__thread) return this.threadMessage(ev.channel, ev)
    if (ev?.type === 'message' && ev.channel_type === 'group' && ev.channel !== this.channel && !this.guestChannels.has(ev.channel)) {
      this.guestChannels.set(ev.channel, ev.channel)
      this.refreshGuestChannels().catch(e => this.log(`guest channels: ${e.message}`))
    }
    if (!ev || ev.type !== 'message' || !this.listens(ev.channel)) return
    if (ev.subtype === 'message_changed') return this.edited(ev.channel, ev.message)
    if (ev.subtype === 'message_deleted') return this.deleted(ev.channel, ev.deleted_ts)
    if (ev.subtype && !['bot_message', 'thread_broadcast', 'file_share', 'me_message'].includes(ev.subtype)) return
    return this.message(ev.channel, { ...ev, team: ev.team ?? team ?? this.me.team })
  }

  async name(user) {
    if (!user) return null
    if (this.names.has(user)) return this.names.get(user)
    let n = user
    try { const u = (await this.slack.call('users.info', { user })).user; n = u?.profile?.display_name || u?.real_name || u?.name || user } catch { /* users:read missing */ }
    this.names.set(user, n)
    return n
  }

  async message(channel, m, { quiet = false } = {}) {
    if (this.ledger.message(channel, m.ts)) return
    const isRoot = !m.thread_ts || m.thread_ts === m.ts
    const mine = m.user === this.me.user || (m.bot_id && m.bot_id === this.me.bot)
    const author = m.user ?? m.bot_id
    // A guest channel carries conversation only: no command, selection, acknowledgement or other site's word counts.
    const g = this.isGuestChannel(channel)
    const cmd = !g && !isRoot && !mine ? commandOf(m.text, this.me.user) : null
    const k = isRoot ? { kind: 'root', site: null } : cmd ? { kind: 'command', site: null } : g && !mine ? { kind: 'comment', site: null } : replyKind(m.text)
    this.storeMessage(channel, m, k)
    if (isRoot) return g ? this.guestRoot(channel, m, mine) : this.root(channel, m, mine)
    const r = this.ledger.requestByRoot(channel, m.thread_ts)
    if (!r) return this.unknownThread(channel, m, { quiet })
    if (mine) return this.ownPostSeen(m)
    const fu = followupKind(m.text, m.metadata)
    if (fu) return this.followupSeen(r, m, fu)
    if (r.guest || g) await this.guestReply(r, m)
    else {
      if (m.files?.length) this.filesSeen(r, m)
      if (cmd) return this.command(r, m, cmd)
      await (r.direction === 'in' ? this.incomingReply(r, m, k) : this.outgoingReply(r, m, k))
    }
    return this.considerReply(r, m, { quiet })
  }

  // A message as stored: its files and metadata as they came (a reply's follow-up classification reads them).
  storeMessage(channel, m, k) {
    this.ledger.q('INSERT OR IGNORE INTO messages(channel, ts, thread_ts, user, bot_id, text, edited, kind, site, seen, files, meta) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)')
      .run(channel, m.ts, m.thread_ts ?? null, m.user ?? m.bot_id ?? null, m.bot_id ?? null, m.text ?? '', m.edited?.ts ?? null, k.kind, k.site, now(), JSON.stringify(viewOf(m).files), m.metadata ? JSON.stringify(m.metadata) : null)
  }

  // adopt (a root seen late in a thread read again, already taken or answered elsewhere): {state, taken_by}; no decision.
  async root(channel, m, mine, adopt = null) {
    const id = this.rid(channel, m.ts)
    if (this.ledger.request(id)) return
    if (mine) return this.ownPostSeen(m) // a request this site posted; its row was made at posting
    // A slash command Slack did not run ("/invite @bot" before the bot was in the channel) is not a request.
    if (/^\s*\/[a-z]+\b/i.test(m.text ?? '')) return
    const parsed = rootOf(m.text ?? '', { myBotUser: this.me.user, mySite: this.site })
    const { to, from, body, mode } = parsed
    const permalink = await this.slack.call('chat.getPermalink', { channel, message_ts: m.ts }).then(j => j.permalink).catch(() => null)
    const state = to && to !== this.site ? 'other-site' : adopt?.state ?? 'candidate'
    this.ledger.tx(() => {
      this.ledger.q(`INSERT INTO requests(id, direction, team, channel, root_ts, author, author_name, author_site, to_site, mode, text, body, state, created, updated, permalink, ref)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(id, 'in', this.me.team, channel, m.ts, m.user ?? m.bot_id, null, from, to, mode, m.text ?? '', body, state, now(), now(), permalink, parsed.ref)
      this.ledger.q('INSERT INTO revisions(request_id, revision, text, at, decl) VALUES(?,?,?,?,?)').run(id, 1, body, now(), declOf(parsed))
      this.ledger.part(id, SELF, { state, site: this.site })
      if (adopt?.taken_by) this.ledger.q('UPDATE requests SET taken_by=? WHERE id=?').run(adopt.taken_by, id)
    })
    if (state === 'candidate' || adopt) this.inputsSeen(id, 1, m, parsed)
    this.ledger.update(id, { author_name: await this.name(m.user) ?? (from ? `${from}'s bot` : m.bot_id) })
    this.ledger.log(id, state === 'other-site' ? `request seen, addressed to ${to}: kept in the list, nothing to decide here` : `request seen (${mode === 'addressed' ? `addressed to ${this.site}` : mode === 'all' ? 'open to all: every accepting site starts' : 'open: sites offer, the requester selects'})`)
    if (state === 'candidate') { await this.noticeDecision(id); await this.promptAccept(id) }
  }

  // A root in a guest channel is a request to every site whose bot is in the channel, whoever there posted it (who is
  // in the channel is the administrator's decision; whether to take it is each owner's). The first site whose
  // acceptance reaches the thread takes it; the others close their part. A post addressed to another site is no request here.
  async guestRoot(channel, m, mine, adopt = null) {
    const id = this.rid(channel, m.ts)
    if (this.ledger.request(id)) return
    if (mine) return this.ownPostSeen(m)
    const ignore = why => this.log(`guest channel ${channel}: root ${m.ts} from ${m.user ?? m.bot_id} is no request: ${why}`)
    if (/^\s*\/[a-z]+\b/i.test(m.text ?? '')) return
    const parsed = rootOf(m.text ?? '', { myBotUser: null, mySite: this.site })
    const { to, body } = parsed
    if (to && to !== this.site) return ignore(`addressed to ${to}`)
    // The guest's name: the request's own header, else the sender's Slack name.
    const gname = parsed.from ?? cleanSite(await this.name(m.user) ?? m.user ?? m.bot_id ?? 'guest')
    const chName = this.guestChannels.get(channel)
    const permalink = await this.slack.call('chat.getPermalink', { channel, message_ts: m.ts }).then(j => j.permalink).catch(() => null)
    this.ledger.tx(() => {
      this.ledger.q(`INSERT INTO requests(id, direction, team, channel, root_ts, author, author_name, author_site, to_site, mode, text, body, state, created, updated, permalink, guest)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(id, 'in', this.me.team, channel, m.ts, m.user ?? m.bot_id, `${gname} (guest)`, gname, null, 'guest', m.text ?? '', body, adopt?.state ?? 'candidate', now(), now(), permalink, gname)
      this.ledger.q('UPDATE requests SET ref=?, taken_by=? WHERE id=?').run(parsed.ref, adopt?.taken_by ?? null, id)
      this.ledger.q('INSERT INTO revisions(request_id, revision, text, at, decl) VALUES(?,?,?,?,?)').run(id, 1, body, now(), declOf(parsed))
      this.ledger.part(id, SELF, { state: adopt?.state ?? 'candidate', site: this.site })
    })
    if (adopt) { this.inputsSeen(id, 1, m, parsed); return }
    this.ledger.log(id, `guest request seen: from ${gname} in the guest channel${chName && chName !== channel ? ` #${chName}` : ` ${channel}`}, for every site in the channel; decided on this page only, and the first acceptance in the thread takes it`)
    this.inputsSeen(id, 1, m, parsed)
    await this.noticeDecision(id)
  }

  // ---- input files: what the root post attaches, by revision ---------------------------------------------
  // The files of a root are that revision's input, recorded apart from report files and fetched into the same local
  // store. A file object from an event may be a stub: the id is enough, files.info supplies the rest at download.
  inputsSeen(id, revision, m, parsed) {
    const r = this.ledger.request(id)
    const files = filesOf(m)
    for (const f of files) {
      this.ledger.q('INSERT OR IGNORE INTO files(file_id, request_id, pkey, msg_ts, name, title, mimetype, size, state, at, updated) VALUES(?,?,?,?,?,?,?,?,?,?,?)')
        .run(f.id, id, r.author, r.root_ts, f.name ?? f.id, f.title ?? null, f.mimetype ?? null, f.size ?? null, 'pending', now(), '1970-01-01T00:00:00Z')
      const ins = this.ledger.q('INSERT OR IGNORE INTO inputs(request_id, revision, file_id, at) VALUES(?,?,?,?)').run(id, revision, f.id, now())
      if (ins.changes) this.ledger.log(id, `input file ${f.name ?? f.id}${f.size != null ? ` (${f.size} bytes)` : ''} attached to revision ${revision}; fetching it`)
    }
    if (parsed?.input && !files.length) this.ledger.log(id, `the request names an input file (${parsed.input.name}, ${parsed.input.size} bytes) that is not attached: it cannot be accepted until the file is there`)
    if (files.length) queueMicrotask(() => this.fetchFiles().catch(e => this.log(`files: ${e.message}`)))
  }

  // Whether a revision's input is whole: every attached file kept here, and what the request declares among them.
  inputs(r, revision = r.revision) {
    if (r.parent) return this.followupInputs(r, revision)
    const decl = JSON.parse(this.ledger.revision(r.id, revision)?.decl ?? 'null')?.input ?? null
    const files = this.ledger.inputs(r.id, revision)
    const waiting = files.filter(f => f.state !== 'stored')
    let problem = null
    if (decl && !files.length) problem = `the request names an input file (${decl.name}, ${decl.size} bytes) that is not attached`
    else if (waiting.length) problem = `not kept here yet: ${waiting.map(f => `${f.name} (${f.state}${f.error ? `: ${f.error}` : ''})`).join(', ')}`
    else if (decl && !files.some(f => f.sha256 === decl.sha256 && f.size === decl.size)) problem = `the attached file is not the one the request declares (${decl.name}, ${decl.size} bytes, sha256 ${decl.sha256.slice(0, 12)}…)`
    return { decl, files, complete: !problem, problem }
  }
  fileUrl(id, fid) {
    const f = this.ledger.file(fid)
    if (f && f.request_id !== id) id = f.request_id // a follow-up's original input or earlier result is served under its own request
    return new URL(`request/${enc(id)}/file/${enc(fid)}`, this.config.get().publicUrl ?? 'http://localhost/').toString()
  }

  // The input files of a revision with this site's URLs, for a tool that fetches and verifies them (ponderer's
  // tools/guild inputs --request): the frozen list of the acceptance when that revision was approved, else the
  // revision's attached files as kept now (the owner's citation permits a look). Never for a message or a report.
  inputFiles(id, revision) {
    const r = this.ledger.request(id)
    if (!r || r.direction !== 'in') throw fail(404, 'no such incoming request')
    const s = this.ledger.self(id)
    const rev = revision == null || revision === '' ? (s?.approved_revision ?? r.revision) : Number(String(revision).replace(/^r/i, ''))
    if (s?.approved_revision === rev && s.approved_inputs) return { id, revision: rev, approved: true, files: JSON.parse(s.approved_inputs).map(f => ({ name: f.name, size: f.size, sha256: f.sha256, url: f.url })) }
    const input = this.inputs(r, rev)
    return { id, revision: rev, approved: false, complete: input.complete, problem: input.problem, files: input.files.filter(f => f.state === 'stored').map(f => ({ name: f.name, size: f.size, sha256: f.sha256, url: this.fileUrl(id, f.file_id), ...(f.origin ? { origin: f.origin } : {}) })) }
  }

  // This acceptance's report post (key, state, files) when there is one.
  reportOf(id, s) {
    const p = this.ledger.post(`${id}:report${s.submission_key?.match(/:a\d+$/)?.[0] ?? ''}`)
    return p ? { key: p.key, state: p.state, ts: p.ts, files: this.ledger.postFiles(p.key).map(f => ({ name: f.name, state: f.state, error: f.error })) } : null
  }

  // One revision of an incoming request as the owner may cite it in a conversation (agguild p5): the revision's own
  // text and declaration from the ledger, its attached inputs by name, size and digest (no URL, no bytes), and where
  // this site's part stands now. Reading it takes nothing; a later edit, withdrawal or acceptance elsewhere is said.
  citation(id, revision) {
    const r = this.ledger.request(id)
    if (!r || r.direction !== 'in') throw fail(404, 'no such incoming request')
    const rev = revision == null || revision === '' ? r.revision : Number(String(revision).replace(/^r/i, ''))
    const row = this.ledger.revision(id, rev)
    if (!row) throw fail(404, `request ${id} has no revision r${revision}`)
    const s = this.ledger.self(id)
    const input = this.inputs(r, rev)
    const c = this.config.get()
    const source = r.guest ? `guest ${r.guest} (private guest channel)` : `guild channel${r.channel === c.channel && c.channelName ? ` #${c.channelName}` : ''}`
    const acc = s?.conversation ? JSON.parse(s.conversation) : null
    return {
      id, site: this.site, revision: rev, current: r.revision, stale: rev !== r.revision,
      mode: r.mode, requester: r.author_name ?? r.author, requesterSite: r.guest ? null : r.author_site, guest: r.guest ?? null,
      source, posted: new Date(Number(r.reply_ts ?? r.root_ts) * 1000).toISOString(), page: this.pageUrl(id),
      text: row.text, declared: input.decl,
      inputs: input.files.map(f => ({ name: f.name, size: f.size, sha256: f.sha256 ?? null, kept: f.state === 'stored', ...(f.origin ? { origin: f.origin } : {}) })),
      inputComplete: input.complete, inputProblem: input.problem,
      state: s?.state ?? r.state, takenBy: r.taken_by ?? null, deleted: !!this.ledger.message(r.channel, r.reply_ts ?? r.root_ts)?.deleted,
      followup: r.parent ? this.followupContext(r) : null,
      acceptance: s?.approved_revision ? { revision: s.approved_revision, by: s.approved_by, at: s.approved_at, route: acc ? 'conversation' : 'intake', intake: acc ? null : s.intake, conversation: acc, run: s.run_ref ?? null,
        inputs: JSON.parse(s.approved_inputs ?? '[]').map(f => ({ name: f.name, size: f.size, sha256: f.sha256 })),
        work: JSON.parse(s.children ?? '[]'), report: this.reportOf(id, s) } : null,
    }
  }

  // What a follow-up continues (guild-reopen p1), shown apart from its new words: the original request and the
  // delivery the reply follows.
  followupContext(r) {
    const parent = this.ledger.request(r.parent)
    const prior = JSON.parse(r.prior ?? '{}')
    return {
      parent: r.parent, reply: r.reply_ts, link: r.permalink, changed: r.changed ? JSON.parse(r.changed) : null,
      original: parent ? { id: parent.id, revision: parent.revision, text: parent.body, page: this.pageUrl(parent.id), link: parent.permalink, state: this.ledger.self(parent.id)?.state ?? parent.state,
        inputs: this.ledger.inputs(parent.id, parent.revision).map(f => ({ name: f.name, size: f.size, sha256: f.sha256 ?? null })) } : null,
      prior: { site: prior.site ?? null, bySelf: prior.site === this.site, report: prior.report_ts ?? null, completed: prior.ts ? new Date(Number(prior.ts) * 1000).toISOString() : null,
        followup: prior.followup ?? null, acknowledged: !!prior.acked, files: (prior.files ?? []).map(f => ({ name: f.name, size: f.size })), text: prior.text ?? null },
      siblings: parent ? this.ledger.followups(parent.id).filter(f => f.id !== r.id).map(f => ({ id: f.id, reply: f.reply_ts, state: this.ledger.self(f.id)?.state ?? f.state, text: short(f.body, 120) })) : [],
    }
  }

  // Read the root again from Slack and apply what differs (an edit, a removed or late file, a deletion).
  async refreshRoot(r) {
    const j = await this.slack.call('conversations.history', { channel: r.channel, oldest: r.root_ts, latest: r.root_ts, inclusive: true, limit: 1, include_all_metadata: true })
    const m = (j.messages ?? []).find(x => x.ts === r.root_ts)
    if (!m) { await this.deleted(r.channel, r.root_ts); return null }
    await this.edited(r.channel, m)
    return m
  }

  // A follow-up before its acceptance: the root, the delivery, the reply and its files read again from Slack (the
  // whole thread, paginated), applied in order, then classified as a socket event would be. Returns the verdict.
  async refreshFollowup(r) {
    const parent = this.ledger.request(r.parent)
    const msgs = (await this.slack.all('conversations.replies', { channel: r.channel, ts: r.root_ts, include_all_metadata: true }, 'messages')).sort((a, b) => tsNum(a.ts) - tsNum(b.ts))
    if (!msgs.some(m => m.ts === r.root_ts)) { await this.deleted(r.channel, r.root_ts); return { ok: false, why: 'the original request is no longer in Slack' } }
    for (const m of msgs) await this.threadMessage(r.channel, { ...m, channel: r.channel })
    if (!msgs.some(m => m.ts === r.reply_ts)) { await this.deleted(r.channel, r.reply_ts); return { ok: false, why: 'the reply is no longer in Slack' } }
    const x = classify(this.ledger.request(parent.id), msgs.filter(m => m.ts !== r.root_ts).map(viewOf)).replies.find(y => y.ts === r.reply_ts)
    if (!x?.followup) return { ok: false, why: `the reply is no longer a follow-up of a completed delivery (${x?.why ?? 'not found'})` }
    if (x.handled && x.handled.site !== this.site) { await this.takenBy(r.id, x.handled.site, x.handled.ts); return { ok: false, why: `${x.handled.site} already took it up` } }
    const el = this.eligibleFor(this.ledger.request(parent.id))
    if (!el.ok) return { ok: false, why: el.why }
    const prior = JSON.parse(r.prior ?? '{}')
    if (x.prior.ts !== prior.ts) this.ledger.update(r.id, { prior: JSON.stringify({ ...x.prior, text: short(x.prior.text, 4000) }) })
    return { ok: true, message: msgs.find(m => m.ts === r.reply_ts) }
  }

  // The owner's retry on the page: read the post again, then fetch what is not kept yet.
  async retryInputs(id) {
    const r = this.ledger.request(id)
    if (!r || r.direction !== 'in') throw fail(404, 'no such incoming request')
    if (r.parent) { await this.refreshFollowup(r); this.followupFetch(this.ledger.request(id)) }
    else await this.refreshRoot(r)
    const cur = this.ledger.request(id)
    for (const f of this.ledger.inputs(id, cur.revision)) if (f.state !== 'stored') this.ledger.q("UPDATE files SET state='pending', updated='1970-01-01T00:00:00Z' WHERE file_id=?").run(f.file_id)
    await this.fetchFiles()
    return this.inputs(cur)
  }

  // A reply in a guest thread is conversation, whoever wrote it and whatever it says.
  // The one exception: another site's "Accepted by <site>" (not the guest's own post) means that site took it.
  async guestReply(r, m) {
    const byGuest = (m.user ?? m.bot_id) === r.author
    const who = byGuest ? r.author_site ?? 'the guest' : await this.name(m.user) ?? m.bot_id
    this.ledger.log(r.id, `reply by ${who}: “${short(m.text)}”${m.files?.length ? ` (with ${m.files.length} file(s), which are not part of the request)` : ''}`)
    const k = replyKind(m.text)
    if (!byGuest && k.kind === 'accepted' && k.site && k.site !== this.site) return this.takenBy(r.id, k.site, m.ts)
  }

  // Another site accepted a guest's request first: a part not yet started here closes; one accepted here waits for
  // confirmStart, which compares the two acceptances in the thread.
  async takenBy(id, site, ts) {
    const r = this.ledger.request(id)
    if (r.mode !== 'guest' && !r.parent) return
    if (!r.taken_by) this.ledger.update(id, { taken_by: site })
    const s = this.ledger.self(id)
    if (!['candidate', 'changes-requested'].includes(s?.state)) return
    this.setSelf(id, { state: 'taken' })
    this.ledger.log(id, `${site} accepted this ${r.parent ? 'follow-up' : 'guest request'} first: nothing to decide here`)
    this.closePrompts(id, 'taken')
    await this.unnotice(id, `taken by ${site}`)
  }

  // The request's own state for incoming requests mirrors this site's participation.
  setSelf(id, fields) {
    this.ledger.part(id, SELF, fields)
    if (fields.state) this.ledger.update(id, { state: fields.state })
  }

  async edited(channel, m) {
    const known = this.ledger.message(channel, m.ts)
    if (m.thread_ts && m.thread_ts !== m.ts) return this.replyEdited(channel, m, known)
    const r = this.ledger.requestByRoot(channel, m.ts)
    if (known && known.text === m.text && !(r && r.direction === 'in')) return
    if (!known || known.text !== m.text) this.ledger.q('UPDATE messages SET text=?, edited=? WHERE channel=? AND ts=?').run(m.text ?? '', m.edited?.ts ?? now(), channel, m.ts)
    if (!r || r.direction !== 'in') return // an edited reply (a command included) confers nothing
    const parsed = rootOf(m.text ?? '', { myBotUser: r.guest ? null : this.me.user, mySite: this.site })
    const { body, to } = parsed
    // The revision is the text, what it declares and the set of attached files together.
    const had = this.ledger.inputs(r.id, r.revision).map(f => f.file_id)
    const has = filesOf(m).map(f => f.id)
    const sameFiles = had.length === has.length && has.every(f => had.includes(f))
    const sameDecl = (declOf(parsed) ?? null) === (this.ledger.revision(r.id, r.revision)?.decl ?? null)
    if (body === r.body && sameFiles && sameDecl && !(r.guest && to && to !== this.site)) return
    // An unedited post whose files only now show (an event that came without them) completes the same revision.
    if (body === r.body && sameDecl && !m.edited && had.every(f => has.includes(f)) && ['candidate', 'other-site'].includes(this.ledger.self(r.id)?.state)) return this.inputsSeen(r.id, r.revision, m, parsed)
    const revision = r.revision + 1
    this.ledger.q('INSERT OR IGNORE INTO revisions(request_id, revision, text, at, decl) VALUES(?,?,?,?,?)').run(r.id, revision, body, now(), declOf(parsed))
    this.ledger.update(r.id, { text: m.text ?? '', body, revision, ref: parsed.ref ?? r.ref })
    this.inputsSeen(r.id, revision, m, parsed)
    for (const p of this.ledger.openPrompts(r.id, 'accept')) this.ledger.updatePrompt(p.id, { state: 'stale' })
    const s = this.ledger.self(r.id)
    if (STARTED.includes(s?.state) || s?.state === 'accepting') { this.ledger.log(r.id, `the post was edited (revision ${revision}); this site keeps the approved revision ${s.approved_revision} and its input files`); return }
    if (['offered', 'selected'].includes(s?.state)) {
      this.setSelf(r.id, { state: 'candidate', approved_revision: null, approved_text: null, approved_by: null, approved_at: null, approval_comment: null, approval_via: null })
      this.ledger.log(r.id, `the post was edited (revision ${revision}): the approval of revision ${s.approved_revision} no longer holds; decide again`)
    } else this.ledger.log(r.id, `the post was edited (revision ${revision})`)
    if (r.guest && to && to !== this.site && this.ledger.self(r.id)?.state === 'candidate') {
      this.setSelf(r.id, { state: 'withdrawn' })
      this.ledger.log(r.id, `the edited post is now addressed to ${to}: withdrawn, nothing starts`)
      return this.unnotice(r.id, 'the request was withdrawn')
    }
    if (this.ledger.self(r.id)?.state === 'candidate') { await this.noticeDecision(r.id); await this.promptAccept(r.id) }
  }

  async deleted(channel, ts) {
    this.ledger.q('UPDATE messages SET deleted=1 WHERE channel=? AND ts=?').run(channel, ts)
    const f = this.ledger.followupByReply(channel, ts)
    if (f) return this.followupDeleted(f)
    const r = this.ledger.requestByRoot(channel, ts)
    if (!r || r.direction !== 'in') return
    const s = this.ledger.self(r.id)
    if (['candidate', 'offered', 'selected', 'other-site'].includes(s?.state)) {
      this.setSelf(r.id, { state: 'withdrawn' })
      this.ledger.log(r.id, 'the requester deleted the post: withdrawn, nothing starts')
      this.closePrompts(r.id, 'withdrawn')
      await this.unnotice(r.id, 'the request was withdrawn')
    } else this.ledger.log(r.id, 'the requester deleted the post; work already accepted continues')
  }

  // ---- follow-ups (guild-reopen p1) ---------------------------------------------------------------------------
  // A requester's reply after a completed delivery becomes a decision of its own. Socket events, thread reads and
  // recovery all go through classifyThread (followup.mjs `classify`). One event never enumerates completed requests:
  // the reply's thread is found by an indexed lookup, and only that thread is read again when the evidence is not here.
  claimOf(r) { return r.mode === 'all' ? 'each' : 'first' } // a guest's, select-one or addressed: the first acceptance takes it

  // Whether this site may take a follow-up of request r: the original addressing and access rules, nothing more. A
  // greeting naming the previous site pins nothing.
  eligibleFor(r) {
    if (r.direction !== 'in') return { ok: false, why: "this site's own request" }
    const owner = this.owner()
    if (owner && r.author === owner.user) return { ok: false, why: "the owner's own post" }
    if (this.ledger.message(r.channel, r.root_ts)?.deleted) return { ok: false, why: 'the request was deleted' }
    if (r.mode === 'guest') {
      if (!this.listens(r.channel)) return { ok: false, why: "this site's bot is no longer in the guest channel" }
      if (r.to_site && r.to_site !== this.site) return { ok: false, why: `addressed to ${r.to_site}` }
      return { ok: true }
    }
    if (r.mode === 'addressed') return r.to_site === this.site ? { ok: true } : { ok: false, why: `addressed to ${r.to_site}` }
    if (this.ledger.self(r.id)?.state === 'other-site') return { ok: false, why: 'addressed to another site' }
    return { ok: true }
  }

  // A reply's own link, from the root's (no Slack call).
  replyLink(r, ts) {
    const base = /^(https:\/\/[^/]+)\//.exec(r.permalink ?? '')?.[1]
    return base ? `${base}/archives/${r.channel}/p${ts.replace('.', '')}?thread_ts=${r.root_ts}&cid=${r.channel}` : null
  }

  threadView(r) { return this.ledger.thread(r.channel, r.root_ts).map(viewOfRow) }

  // A reply by the requester: classify its thread (unless it is already a follow-up).
  async considerReply(r, m, { quiet = false } = {}) {
    if (quiet || r.direction !== 'in' || (m.user ?? m.bot_id) !== r.author) return
    if (this.ledger.followupByReply(r.channel, m.ts)) return
    return this.classifyThread(r, { only: m.ts })
  }

  // Apply the classifier to r's thread as stored (or as just read from Slack): open each new follow-up; when the
  // stored thread cannot tell (files not kept, or no delivery seen on a request that ended), read that one thread.
  async classifyThread(r, { only = null, fetched = false, view = null } = {}) {
    const c = classify(r, view ?? this.threadView(r))
    const opened = [], skipped = []
    const ended = !['candidate', 'accepting', 'offered', 'selected', 'started', 'ready', 'running', 'reporting'].includes(this.ledger.self(r.id)?.state ?? r.state)
    for (const x of c.replies) {
      if (only && x.ts !== only) continue
      const doubt = x.why === 'unknown' || (x.why === 'before completion' && ended && !c.deliveries.length)
      if (doubt && !fetched) {
        const t = this.ledger.queueThread(r.channel, r.root_ts, 'evidence')
        this.ledger.log(r.id, `the reply ${x.ts} came after this request ended here, but the delivery it follows cannot be told from what is stored (${x.need ?? 'no delivery seen'}): reading this thread again (${t.state})`)
        queueMicrotask(() => this.fetchThreads().catch(e => this.log(`threads: ${e.message}`)))
        skipped.push({ reply: x.ts, why: 'reading the thread again' })
        continue
      }
      if (!x.followup) { if (doubt) skipped.push({ reply: x.ts, why: x.need ?? x.why }); continue }
      const known = this.ledger.followupByReply(r.channel, x.ts)
      if (known) { skipped.push({ reply: x.ts, why: `already ${known.id}` }); continue }
      if (x.handled && x.handled.site !== this.site) {
        this.ledger.log(r.id, `the reply ${x.ts} after the delivery was already taken up by ${x.handled.site} (${x.handled.kind}): not opened here`)
        skipped.push({ reply: x.ts, why: `taken up by ${x.handled.site}` })
        continue
      }
      opened.push(await this.openFollowup(r, x))
    }
    return { opened, skipped, deliveries: c.deliveries.length }
  }

  async openFollowup(r, x) {
    const id = `${r.id}:${x.ts}`
    const el = this.eligibleFor(r)
    const state = el.ok ? 'candidate' : 'other-site'
    const body = x.text.trim() || '(no text: see the attached files)'
    const prior = { ...x.prior, text: short(x.prior.text, 4000) }
    const ins = this.ledger.tx(() => {
      const res = this.ledger.q(`INSERT OR IGNORE INTO requests(id, direction, team, channel, root_ts, author, author_name, author_site, to_site, mode, text, body, state, created, updated, permalink, guest, ref, parent, reply_ts, prior)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(id, 'in', r.team, r.channel, r.root_ts, r.author, r.author_name, r.author_site, r.to_site, r.mode, x.text, body, state, now(), now(), this.replyLink(r, x.ts), r.guest, r.ref, r.id, x.ts, JSON.stringify(prior))
      if (!res.changes) return false
      this.ledger.q('INSERT OR IGNORE INTO revisions(request_id, revision, text, at, decl) VALUES(?,?,?,?,?)').run(id, 1, body, now(), null)
      this.ledger.part(id, SELF, { state, site: this.site })
      return true
    })
    if (!ins) return id
    this.inputsSeen(id, 1, { files: x.files }, null)
    const when = new Date(Number(prior.ts) * 1000).toISOString()
    this.ledger.log(r.id, `the requester replied after the delivery${prior.site ? ` by ${prior.site}` : ''} (${x.ts}): ${el.ok ? `a new decision, ${id}` : `recorded as ${id}, not for this site (${el.why})`}. This request's own delivery stays complete`)
    this.ledger.log(id, `follow-up of ${r.id}: the requester's reply ${x.ts} after the ${prior.followup ? `follow-up ${prior.followup}` : 'original'} delivery${prior.site ? ` by ${prior.site}` : ''} (completed ${when}, ${prior.acked ? 'acknowledged' : prior.files.length ? `report ${prior.report_ts} and its ${prior.files.length} file(s)` : `report ${prior.report_ts}`}). ${el.ok ? 'Nothing starts before the owner accepts it' : `Not for this site: ${el.why}`}`)
    if (el.ok) {
      // the original's input and the earlier result's files are kept here before the owner looks (Accept needs them)
      this.followupFetch(this.ledger.request(id))
      queueMicrotask(() => this.fetchFiles().catch(e => this.log(`files: ${e.message}`)))
      await this.noticeDecision(id)
    }
    return id
  }

  // An edit of a requester's reply: a pending follow-up gets a new revision (actions on the old one are stale); an
  // accepted one keeps its approved snapshot and is flagged for review.
  async replyEdited(channel, m, known) {
    const files = viewOf(m).files
    if (known) this.ledger.q('UPDATE messages SET text=?, edited=?, files=? WHERE channel=? AND ts=?').run(m.text ?? '', m.edited?.ts ?? known.edited ?? null, JSON.stringify(files), channel, m.ts)
    const f = this.ledger.followupByReply(channel, m.ts)
    if (!f) {
      const r = this.ledger.requestByRoot(channel, m.thread_ts)
      if (r && known && known.text !== (m.text ?? '')) return this.considerReply(r, m)
      return
    }
    const body = (m.text ?? '').trim() || '(no text: see the attached files)'
    const had = this.ledger.inputs(f.id, f.revision).map(x => x.file_id)
    if (body === f.body && had.length === files.length && files.every(x => had.includes(x.id))) return
    const revision = f.revision + 1
    this.ledger.q('INSERT OR IGNORE INTO revisions(request_id, revision, text, at, decl) VALUES(?,?,?,?,?)').run(f.id, revision, body, now(), null)
    this.ledger.update(f.id, { text: m.text ?? '', body, revision })
    this.inputsSeen(f.id, revision, { files }, null)
    const s = this.ledger.self(f.id)
    if (['candidate', 'changes-requested'].includes(s?.state)) {
      this.ledger.log(f.id, `the requester edited the reply (revision r${revision}): decide on the new text; an action on r${revision - 1} is refused`)
      return this.noticeDecision(f.id)
    }
    if (['passed', 'taken', 'withdrawn', 'other-site'].includes(s?.state)) return this.ledger.log(f.id, `the requester edited the reply (revision r${revision}); this site's part is ${s.state}`)
    this.ledger.update(f.id, { changed: JSON.stringify({ what: 'edited', revision, at: now() }) })
    this.ledger.log(f.id, `the requester edited the reply after this site accepted r${s?.approved_revision}: the accepted text and files stay as approved; review the change (r${revision})`)
    await this.notify(f.id, `Guild: the follow-up you accepted was edited — review it`)
  }

  async followupDeleted(f) {
    const s = this.ledger.self(f.id)
    if (['candidate', 'changes-requested', 'other-site'].includes(s?.state)) {
      this.setSelf(f.id, { state: 'withdrawn' })
      this.ledger.log(f.id, 'the requester deleted the reply: withdrawn, nothing starts')
      this.closePrompts(f.id, 'withdrawn')
      return this.unnotice(f.id, 'the follow-up was withdrawn')
    }
    if (['passed', 'taken', 'withdrawn'].includes(s?.state)) return
    this.ledger.update(f.id, { changed: JSON.stringify({ what: 'deleted', at: now() }) })
    this.ledger.log(f.id, `the requester deleted the reply after this site accepted it (${s?.state}): the accepted work continues; review it`)
    await this.notify(f.id, `Guild: the follow-up you accepted was deleted by the requester — review it`)
  }

  // A site's post about a follow-up ("Follow-up accepted by / report from / withdrawn by <site> (reply <ts>)").
  async followupSeen(r, m, fu) {
    const pkey = m.user ?? m.bot_id
    if (r.direction === 'out') {
      this.ledger.log(r.id, `${fu.site}: follow-up ${fu.kind} (reply ${fu.reply})`)
      if (fu.kind !== 'report') return
      this.ledger.part(r.id, pkey, { site: fu.site, state: 'reported' })
      this.ledger.q('INSERT OR IGNORE INTO reports(request_id, ts, pkey, site, text, links, at, followup) VALUES(?,?,?,?,?,?,?,?)').run(r.id, m.ts, pkey, fu.site, m.text ?? '', JSON.stringify(linksOf(m.text)), now(), fu.reply)
      this.outState(r.id)
      return this.noticeOwn(r.id, `Guild: follow-up report from ${fu.site} — acknowledge it`)
    }
    if (m.files?.length && !r.guest) this.filesSeen(r, m)
    const f = this.ledger.followupByReply(r.channel, fu.reply)
    if (!f) return this.ledger.log(r.id, `${fu.site}: follow-up ${fu.kind} for the reply ${fu.reply} (not opened here)`)
    this.ledger.log(f.id, `${fu.site}: follow-up ${fu.kind}`)
    if (fu.site === this.site || !pkey) return
    this.otherSite(f, m, { kind: fu.kind === 'withdrawn' ? 'declined' : fu.kind, site: fu.site })
    if (fu.kind === 'accepted' && this.claimOf(f) === 'first') return this.takenBy(f.id, fu.site, m.ts)
  }

  // A reply in a thread whose root this site does not know: read that thread once (it may be an old request).
  async unknownThread(channel, m, { quiet = false } = {}) {
    if (quiet || !this.listens(channel) || (m.user && m.user === this.me.user)) return
    const t = this.ledger.thread_(channel, m.thread_ts)
    if (t && (['queued', 'fetching'].includes(t.state) || /"request":null/.test(t.result ?? ''))) return
    this.ledger.queueThread(channel, m.thread_ts, 'unknown root')
    queueMicrotask(() => this.fetchThreads().catch(e => this.log(`threads: ${e.message}`)))
  }

  // ---- reading one thread again: queued, coalesced, paginated, resumable ---------------------------------------
  // guild-reopen p2: one page per turn, a page budget per pass (recovery.pagesPerPass), local evidence drained between
  // pages (live decisions first), Retry-After kept as the row's next try (no in-call sleeping), a generation per read
  // (an edit or deletion after its page was read is verified by a fresh read after it), progress kept through restarts.
  // Purposes: thread:<reason> (source, audit, recover, evidence, unknown root), retries counted apart.
  async fetchThreads({ pages = this.config.get().recovery?.pagesPerPass ?? 10 } = {}) {
    if (this._pumping) return this._pumping
    this._pumping = (async () => {
      let left = pages
      while (left > 0) {
        const due = this.ledger.dueThreads(20)
        if (!due.length) break
        for (const t of due) {
          if (left-- <= 0) break
          await this.drain()
          await this.fetchPage(t.channel, t.root_ts)
        }
      }
      await this.drain()
    })().finally(() => { this._pumping = null })
    return this._pumping
  }
  // Read one thread to its end (pages within the given budget object, else unbounded: recovery by link, an apply).
  async fetchThread(channel, root, { budget = null } = {}) {
    for (let i = 0; i < 1000; i++) {
      const t = this.ledger.thread_(channel, root)
      if (!t || !['queued', 'fetching'].includes(t.state) || Date.parse(t.next_at) > Date.now()) break
      if (budget && budget.left <= 0) break
      if (budget) budget.left--
      await this.fetchPage(channel, root)
    }
    await this.drain()
    return this.ledger.thread_(channel, root)
  }
  fetchPage(channel, root) {
    const key = `${channel}:${root}`
    if (this.fetching.has(key)) return this.fetching.get(key)
    const t = this.ledger.thread_(channel, root)
    const p = this.slack.as(`thread:${t?.reason ?? '?'}`, () => this._fetchPage(channel, root)).finally(() => this.fetching.delete(key))
    this.fetching.set(key, p)
    return p
  }
  fetching = new Map()
  async _fetchPage(channel, root) {
    const t = this.ledger.thread_(channel, root)
    if (!t || !['queued', 'fetching'].includes(t.state)) return t
    // A partial read resumes only with its own cursor and seen set; anything else starts afresh for the wanted generation.
    const prog = JSON.parse(t.progress ?? 'null')
    const resume = t.state === 'fetching' && t.cursor && prog && prog.gen === t.read_gen
    const gen = resume ? t.read_gen : t.gen
    let cursor = resume ? t.cursor : null, pages = resume ? t.pages : 0, seen = resume ? prog.seen : []
    if (!resume) this.ledger.updateThread(channel, root, { state: 'fetching', read_gen: gen, cursor: null, pages: 0, progress: JSON.stringify({ gen, seen: [] }) })
    try {
      const j = await this.slack.call('conversations.replies', { channel, ts: root, limit: 200, cursor: cursor ?? undefined, include_all_metadata: true }, { retry: false })
      const msgs = (j.messages ?? []).sort((a, b) => tsNum(a.ts) - tsNum(b.ts))
      seen = [...new Set([...seen, ...msgs.map(m => m.ts)])]
      cursor = j.response_metadata?.next_cursor || null
      pages++
      this.ledger.tx(() => {
        for (const m of msgs) this.ledger.storeEvent(`thr:${channel}:${m.ts}:${m.edited?.ts ?? ''}:${m.files?.length ?? 0}`, 'thread', { event: { ...m, type: 'message', channel, __thread: true } })
        // complete: 'read' until the completion event is applied and classified (then 'done' and the items verified)
        if (!cursor) this.ledger.storeEvent(`thrdone:${channel}:${root}:${gen}:${Date.now()}`, 'thread', { event: { type: 'agguild_thread', channel, root, seen, reason: t.reason, gen } })
        this.ledger.updateThread(channel, root, { cursor, pages, attempts: 0, next_at: now(), progress: JSON.stringify({ gen, seen }), ...(cursor ? {} : { state: 'read', error: null }) })
      })
    } catch (e) {
      if (['thread_not_found', 'channel_not_found', 'not_in_channel', 'missing_scope', 'access_denied'].includes(e.slack)) {
        // inaccessible or vanished: visibly incomplete; nothing is withdrawn on it
        this.ledger.updateThread(channel, root, { state: 'incomplete', result: JSON.stringify({ gone: e.slack }), error: e.message, progress: null })
        this.ledger.failItems(channel, root, `the thread could not be read: ${e.slack}`)
      } else {
        const limited = e.slack === 'ratelimited' || e.retryAfter
        const attempts = t.attempts + (limited ? 0 : 1)
        const wait = (e.retryAfter ?? 30 * 2 ** attempts) * 1000
        if (attempts >= 5) { this.ledger.updateThread(channel, root, { state: 'failed', attempts, error: e.message }); this.ledger.failItems(channel, root, `gave up after ${attempts} tries: ${e.message}`) }
        else this.ledger.updateThread(channel, root, { attempts, error: e.message, next_at: new Date(Date.now() + wait).toISOString() })
        this.log(`thread ${channel} ${root}: ${e.message}${attempts >= 5 ? ' (given up: on the page)' : ` (next try in ${Math.round(wait / 1000)} s)`}`)
      }
    }
    return this.ledger.thread_(channel, root)
  }

  // A message of a thread read again: new ones are applied (without classifying yet), known ones get the files and
  // metadata they carry and any edit. Applied in Slack order; the classification follows when the read is complete.
  async threadMessage(channel, m) {
    const known = this.ledger.message(channel, m.ts)
    const isRoot = !m.thread_ts || m.thread_ts === m.ts
    if (!known) {
      if (isRoot && !this.ledger.requestByRoot(channel, m.ts)) return this.storeMessage(channel, m, { kind: 'root', site: null })
      return this.message(channel, m, { quiet: true })
    }
    const files = JSON.stringify(viewOf(m).files)
    if (known.files !== files || (m.metadata && !known.meta)) this.ledger.q('UPDATE messages SET files=?, meta=coalesce(?, meta) WHERE channel=? AND ts=?').run(files, m.metadata ? JSON.stringify(m.metadata) : null, channel, m.ts)
    if (known.deleted) return
    if ((m.text ?? '') !== known.text) return this.edited(channel, m)
    if (isRoot) { const r = this.ledger.requestByRoot(channel, m.ts); if (r?.direction === 'in') return this.edited(channel, m) } // a late file on the root
  }

  // A complete read of one thread: adopt an unknown root, withdraw follow-ups whose reply is gone (only a complete
  // read can tell), then classify the thread with what is now stored.
  async threadComplete(ev) {
    const { channel, root, seen } = ev
    let r = this.ledger.requestByRoot(channel, root)
    if (!r) r = await this.adoptRoot(channel, root)
    const summary = { request: r?.id ?? null, reason: ev.reason, messages: seen.length, gen: ev.gen ?? null }
    if (r) {
      for (const f of this.ledger.followups(r.id)) if (!seen.includes(f.reply_ts) && !this.ledger.message(channel, f.reply_ts)?.deleted) await this.deleted(channel, f.reply_ts)
      Object.assign(summary, await this.classifyThread(r, { fetched: true }))
    }
    // Classified: only now are the items this read was for verified. A generation wanted after it reads afresh.
    const t = this.ledger.thread_(channel, root)
    const gen = ev.gen ?? t?.read_gen ?? 0
    summary.verified = this.ledger.verifyItems(channel, root, gen)
    if (t && t.state === 'read' && (t.read_gen ?? 0) === gen) {
      this.ledger.updateThread(channel, root, { state: 'done', verified_gen: gen, result: JSON.stringify(summary), progress: null })
      if (t.gen > gen) {
        this.ledger.queueThread(channel, root, t.reason)
        if (r) this.ledger.log(r.id, `a change arrived while this thread was being read: read again (generation ${t.gen})`)
        queueMicrotask(() => this.fetchThreads().catch(e => this.log(`threads: ${e.message}`)))
      }
    } else if (t) this.ledger.updateThread(channel, root, { result: JSON.stringify(summary) })
    this.onVerified?.(channel, root)
    return summary
  }

  // The root of a thread read again that this site has no request for: a request of this channel seen late. Taken or
  // answered by another site already: recorded without a decision (no notice, no prompt); never taken: as any new one.
  async adoptRoot(channel, root) {
    const row = this.ledger.message(channel, root)
    if (!row || row.deleted || row.user === this.me.user) return null
    const m = { ts: root, user: row.user, bot_id: row.bot_id, text: row.text, files: JSON.parse(row.files ?? '[]') }
    const g = this.isGuestChannel(channel)
    const other = this.ledger.thread(channel, root).map(x => ({ x, k: replyKind(x.text) })).find(({ x, k }) => x.user !== row.user && ['accepted', 'report'].includes(k.kind) && k.site)
    const adopt = other ? { state: g ? 'taken' : 'closed', taken_by: other.k.site } : null
    if (g) await this.guestRoot(channel, m, false, adopt)
    else await this.root(channel, m, false, adopt)
    const r = this.ledger.requestByRoot(channel, root)
    if (r && adopt) this.ledger.log(r.id, `seen late (thread read again): ${other.k.site} already ${other.k.kind === 'report' ? 'reported' : 'accepted'} it, so there is nothing to decide on the request itself`)
    return r
  }

  // ---- recovery of one named thread: preview (read-only), apply (through the queue and the same classifier) -----
  parseThreadRef({ link, channel, ts }) {
    if (link) {
      const u = /\/archives\/([A-Z0-9]+)\/p(\d{10})(\d{6})/.exec(link)
      if (!u) throw fail(400, 'a Slack message link: https://…/archives/<channel>/p<digits>[?thread_ts=…]')
      const th = /[?&]thread_ts=(\d+\.\d+)/.exec(link)?.[1]
      return { channel: u[1], ts: `${u[2]}.${u[3]}`, root: th ?? null }
    }
    if (!channel || !/^\d+\.\d+$/.test(ts ?? '')) throw fail(400, 'link, or channel and ts')
    return { channel, ts, root: null }
  }

  async recover({ link, channel, ts, apply = false, by }) {
    const ref = this.parseThreadRef({ link, channel, ts })
    if (!this.listens(ref.channel)) throw fail(403, `${ref.channel} is neither this site's guild channel nor a guest channel its bot is in`)
    const read = root => this.slack.as('recover', () => this.slack.all('conversations.replies', { channel: ref.channel, ts: root, include_all_metadata: true }, 'messages'))
    let msgs
    try { msgs = await read(ref.root ?? ref.ts) } catch (e) { throw fail(e.slack === 'thread_not_found' ? 404 : 502, `the thread could not be read (${e.message})`) }
    let rootTs = msgs[0]?.thread_ts ?? msgs[0]?.ts ?? ref.ts
    if (!ref.root && msgs[0] && msgs[0].ts !== rootTs) msgs = await read(rootTs)
    const rootMsg = msgs.find(x => x.ts === rootTs)
    if (!rootMsg) throw fail(404, 'the root of that thread is not readable')
    const preview = this.previewOf(ref.channel, rootTs, msgs)
    const r = { id: preview.request }
    if (!apply) return { preview: true, ...preview }
    await this.refreshGuestChannels().catch(e => this.log(`guest channels: ${e.message}`)) // current membership, before applying
    if (!this.listens(ref.channel)) throw fail(403, `this site's bot is no longer in ${ref.channel}`)
    this.ledger.queueThread(ref.channel, rootTs, 'recover')
    if (r.id) this.ledger.log(r.id, `${by ?? 'the owner'} asked to recover this thread: read again from Slack`)
    await this.fetchThread(ref.channel, rootTs)
    while (this.busy) await new Promise(ok => setTimeout(ok, 100))
    await this.drain()
    const after = this.ledger.requestByRoot(ref.channel, rootTs)
    return { applied: true, ...preview, request: after?.id ?? null, fetch: this.ledger.thread_(ref.channel, rootTs),
      followups: after ? this.ledger.followups(after.id).map(f => ({ id: f.id, reply: f.reply_ts, state: this.ledger.self(f.id)?.state, page: this.pageUrl(f.id) })) : [] }
  }

  // What the classifier finds in a thread as read now (msgs: Slack messages, root included), writing nothing. Shared by
  // recovery by link and the audit's preview. Throws (409) for a root this site may not hold.
  previewOf(channel, rootTs, msgs) {
    const rootMsg = msgs.find(x => x.ts === rootTs)
    if (!rootMsg) throw fail(404, 'the root of that thread is not readable')
    let r = this.ledger.requestByRoot(channel, rootTs)
    const g = this.isGuestChannel(channel)
    if (!r) {
      if ((rootMsg.user ?? rootMsg.bot_id) === this.me.user) throw fail(409, "this site's own post: its replies are answered on its own request page")
      const parsed = rootOf(rootMsg.text ?? '', { myBotUser: g ? null : this.me.user, mySite: this.site })
      if (g && parsed.to && parsed.to !== this.site) throw fail(409, `that request is addressed to ${parsed.to}`)
      r = { id: null, direction: 'in', author: rootMsg.user ?? rootMsg.bot_id, mode: g ? 'guest' : parsed.mode, guest: g ? 'guest' : null, to_site: parsed.to, channel, root_ts: rootTs }
    }
    const view = msgs.filter(x => x.ts !== rootTs).map(viewOf).sort((a, b) => tsNum(a.ts) - tsNum(b.ts))
    const c = classify(r, view)
    const el = r.id ? this.eligibleFor(r) : { ok: true }
    const replies = c.replies.filter(x => x.followup || !['not the requester'].includes(x.why)).map(x => {
      const existing = this.ledger.followupByReply(channel, x.ts)
      return { reply: x.ts, followup: x.followup, why: x.why ?? null, text: short(view.find(v => v.ts === x.ts)?.text, 200), prior: x.prior ? { site: x.prior.site, completed: x.prior.ts, report: x.prior.report_ts, files: x.prior.files.map(f => f.name) } : null,
        handled: x.handled, existing: existing ? { id: existing.id, state: this.ledger.self(existing.id)?.state } : null,
        opens: !!(x.followup && !x.handled && !existing && el.ok) }
    })
    return { channel, root: rootTs, request: r.id, known: !!r.id, eligible: el, messages: view.length,
      deliveries: c.deliveries.map(d => ({ site: d.site, report: d.report_ts, completed: d.ts, files: d.files.length, followup: d.followup, acked: d.acked })), replies }
  }

  // The rollout preview: which locally kept replies may be follow-ups, from this ledger alone (no Slack call), once,
  // resumable. Nothing is opened from it; each listed thread is recovered explicitly.
  migrationPreview() {
    const done = this.ledger.get('fu_migration')
    if (done) return JSON.parse(done)
    const list = JSON.parse(this.ledger.get('fu_migration_partial') ?? '[]')
    const rows = this.ledger.q("SELECT * FROM requests WHERE parent IS NULL AND direction='in' AND id > ? ORDER BY id").all(this.ledger.get('fu_migration_cursor') ?? '')
    for (const r of rows) {
      const c = classify(r, this.threadView(r))
      for (const x of c.replies) {
        if (!(x.followup || x.why === 'unknown') || this.ledger.followupByReply(r.channel, x.ts)) continue
        list.push({ request: r.id, channel: r.channel, root: r.root_ts, reply: x.ts, verdict: x.followup ? 'follow-up' : 'needs the thread read again', text: short(this.ledger.message(r.channel, x.ts)?.text, 160), link: this.replyLink(r, x.ts) })
      }
      this.ledger.set('fu_migration_cursor', r.id)
      this.ledger.set('fu_migration_partial', JSON.stringify(list))
    }
    const out = { at: now(), requests: rows.length, candidates: list }
    this.ledger.set('fu_migration', JSON.stringify(out))
    return out
  }

  // The input of a follow-up: its reply's attachments (new), the original request's input (its current revision)
  // and the files of the delivery it follows (prior); each must be kept here before an acceptance.
  followupInputs(r, revision = r.revision) {
    const parent = this.ledger.request(r.parent)
    const prior = JSON.parse(r.prior ?? '{}')
    const pin = parent ? this.inputs(parent) : { files: [], complete: true, problem: null, decl: null }
    const files = [
      ...this.ledger.inputs(r.id, revision).map(f => ({ ...f, origin: 'new', of: r.id })),
      ...pin.files.map(f => ({ ...f, origin: 'original', of: parent.id })),
      ...(prior.files ?? []).map(p => ({ ...(this.ledger.file(p.id) ?? { file_id: p.id, name: p.name, size: p.size, state: 'pending' }), origin: 'prior', of: this.ledger.file(p.id)?.request_id ?? parent?.id })),
    ]
    const waiting = files.filter(f => f.state !== 'stored')
    const problem = !pin.complete ? `the original request's input: ${pin.problem}` : waiting.length ? `not kept here yet: ${waiting.map(f => `${f.name} (${f.origin}, ${f.state}${f.error ? `: ${f.error}` : ''})`).join(', ')}` : null
    return { decl: null, files, complete: !problem, problem }
  }

  // Register the earlier delivery's files (and the original's, when this site never kept them) to be fetched here.
  followupFetch(r) {
    const parent = this.ledger.request(r.parent)
    for (const p of JSON.parse(r.prior ?? '{}').files ?? []) {
      this.ledger.q('INSERT OR IGNORE INTO files(file_id, request_id, pkey, msg_ts, name, title, mimetype, size, state, at, updated) VALUES(?,?,?,?,?,?,?,?,?,?,?)')
        .run(p.id, parent.id, 'prior', null, p.name ?? p.id, null, null, p.size ?? null, 'pending', now(), '1970-01-01T00:00:00Z')
      this.ledger.q("UPDATE files SET state='pending', updated='1970-01-01T00:00:00Z' WHERE file_id=? AND state='failed'").run(p.id)
    }
    for (const f of this.ledger.inputs(parent.id, parent.revision)) if (f.state === 'failed') this.ledger.q("UPDATE files SET state='pending', updated='1970-01-01T00:00:00Z' WHERE file_id=?").run(f.file_id)
  }

  // Another site's post in a thread: its participant row (by the identity that posted it).
  otherSite(r, m, k) {
    const pkey = m.user ?? m.bot_id
    if (!pkey || !k.site) return
    const p = this.ledger.participant(r.id, pkey)
    if (k.kind === 'offer') this.ledger.part(r.id, pkey, { site: k.site, state: p?.state === 'selected' || p?.state === 'working' ? p.state : 'offered', offer_ts: m.ts })
    if (k.kind === 'accepted') this.ledger.part(r.id, pkey, { site: k.site, state: 'working', accept_ts: m.ts })
    if (k.kind === 'declined') this.ledger.part(r.id, pkey, { site: k.site, state: 'withdrawn' })
    if (k.kind === 'report') {
      this.ledger.part(r.id, pkey, { site: k.site, state: 'reported' })
      this.ledger.q('INSERT OR IGNORE INTO reports(request_id, ts, pkey, site, text, links, at) VALUES(?,?,?,?,?,?,?)').run(r.id, m.ts, pkey, k.site, m.text ?? '', JSON.stringify(linksOf(m.text)), now())
    }
  }

  // Which report an acknowledgement or a change request in plain words is about: the named site's latest, or the
  // only one not yet acknowledged; null when it could be several (the page associates it).
  // A follow-up's report belongs to the follow-up (guild-reopen p1): the thread's Received or changes may be about it.
  reportFor(r, site) {
    const reps = [r.id, ...(r.parent ? [] : this.ledger.followups(r.id).map(f => f.id))].flatMap(id => this.ledger.reports(id)).sort((a, b) => tsNum(a.ts) - tsNum(b.ts))
    if (site) return reps.filter(x => x.site === site || (x.pkey === SELF && site === this.site)).at(-1) ?? null
    const open = reps.filter(x => !x.ack_ref)
    return open.length === 1 ? open[0] : null
  }

  async incomingReply(r, m, k) {
    const byRequester = (m.user ?? m.bot_id) === r.author
    const who = await this.name(m.user) ?? m.bot_id
    if (!byRequester && ['offer', 'accepted', 'report', 'declined'].includes(k.kind)) {
      this.otherSite(r, m, k)
      this.ledger.log(r.id, `${k.site}: ${k.kind}`)
      return
    }
    const s = this.ledger.self(r.id)
    if (k.kind === 'selected' && byRequester && r.mode !== 'all') {
      if (k.site === this.site) return this.selectedUs(r.id, m.ts, `${who} wrote “${short(m.text, 80)}”`)
      const other = this.ledger.participants(r.id).find(p => p.site === k.site && p.pkey !== SELF)
      if (other) this.ledger.part(r.id, other.pkey, { state: 'selected', select_ts: m.ts })
      if (['offered', 'candidate'].includes(s?.state)) {
        this.setSelf(r.id, { state: 'not-selected' })
        this.ledger.log(r.id, `the requester selected ${k.site}: this site does not start`)
        this.closePrompts(r.id, 'another site was selected')
        await this.unnotice(r.id, `the requester selected ${k.site}`)
      }
      return
    }
    if (k.kind === 'closed' && byRequester) return this.closedSeen(r, m.ts, who)
    if ((k.kind === 'received' || k.kind === 'changes') && byRequester) {
      const rep = this.reportFor(r, k.site)
      if (!rep) { this.ledger.log(r.id, `${who}: “${short(m.text)}” — which report it is about is not clear; associate it on the page`); return }
      const rid = rep.request_id, rs = this.ledger.self(rid)
      if (k.kind === 'received') {
        if (!rep.ack_ref) this.ledger.updateReport(rid, rep.ts, { ack_ref: m.ts, ack_by: who, ack_at: now(), ack_via: 'thread' })
        if (rep.pkey === SELF && ['reported', 'changes-requested'].includes(rs?.state)) return this.receivedBy(rid, who)
        return this.ledger.log(rid, `${who} acknowledged the report from ${rep.site}`)
      }
      this.ledger.updateReport(rid, rep.ts, { changes_ref: m.ts })
      if (rep.pkey === SELF) {
        this.setSelf(rid, { state: 'changes-requested' })
        this.ledger.log(rid, `${who} asked for changes: “${short(m.text)}”. The next scope is for the parties to agree; nothing starts by itself`)
        return this.noticeDecision(rid, `Guild: changes requested on ${short(this.ledger.request(rid).body, 50)}`)
      }
      return this.ledger.log(rid, `${who} asked ${rep.site} for changes`)
    }
    this.ledger.log(r.id, `reply by ${who}${k.kind !== 'comment' ? ` (${k.kind}${k.site ? ` ${k.site}` : ''})` : ''}: “${short(m.text)}”`)
  }

  // The requester closed recruitment: candidates here are withdrawn; accepted work goes on and reports.
  async closedSeen(r, ts, who) {
    if (r.recruit !== 'closed' || tsNum(ts) < tsNum(r.close_ts)) this.ledger.update(r.id, { recruit: 'closed', close_ts: ts, close_by: who })
    this.ledger.log(r.id, `${who} closed recruitment`)
    if (r.direction !== 'in') return
    const s = this.ledger.self(r.id)
    if (s?.state === 'candidate') {
      this.setSelf(r.id, { state: 'closed' })
      this.ledger.log(r.id, 'recruitment closed before this site decided: nothing to decide any more')
      this.closePrompts(r.id, 'recruitment closed')
      await this.unnotice(r.id, 'recruitment closed')
    }
    if (s?.state === 'accepting') await this.confirmStart(r.id)
  }

  async outgoingReply(r, m, k) {
    const who = await this.name(m.user) ?? m.bot_id
    const pkey = m.user ?? m.bot_id
    const owner = this.owner()
    const byOwner = owner && m.user === owner.user
    if (k.kind === 'offer' && k.site) {
      this.otherSite(r, m, k)
      this.ledger.q('INSERT OR REPLACE INTO offers(request_id, site, ts, user, text, at) VALUES(?,?,?,?,?,?)').run(r.id, k.site, m.ts, pkey, m.text ?? '', now())
      this.outState(r.id)
      this.ledger.log(r.id, `offer from ${k.site}`)
      if (r.mode === 'select' && !this.ledger.participants(r.id).some(p => p.state === 'selected')) await this.noticeOwn(r.id, `Guild: ${k.site} offers to take your request`)
      return
    }
    if (k.kind === 'accepted' && k.site) {
      this.otherSite(r, m, k)
      this.outState(r.id)
      this.ledger.log(r.id, `${k.site} accepted and started`)
      return r.mode === 'all' ? undefined : this.unnotice(r.id, `${k.site} started`)
    }
    if (k.kind === 'report' && k.site) {
      this.otherSite(r, m, k)
      this.outState(r.id)
      this.ledger.log(r.id, `report from ${k.site} arrived`)
      return this.noticeOwn(r.id, `Guild: report from ${k.site} — acknowledge it`)
    }
    if (k.kind === 'declined' && k.site) { this.otherSite(r, m, k); this.outState(r.id); this.ledger.log(r.id, `${k.site}: “${short(m.text)}”`); return }
    // This site's owner may also write the requester's words by hand in its own request's thread.
    if (byOwner && k.kind === 'closed') return this.closedSeen(r, m.ts, who)
    if (byOwner && (k.kind === 'received' || k.kind === 'changes')) {
      const rep = this.reportFor(r, k.site)
      if (!rep) { this.ledger.log(r.id, `${who}: “${short(m.text)}” — which report it is about is not clear; associate it on the page`); return }
      this.ledger.updateReport(rep.request_id, rep.ts, k.kind === 'received' ? { ack_ref: m.ts, ack_by: who, ack_at: now(), ack_via: 'thread' } : { changes_ref: m.ts })
      this.outState(r.id)
      this.ledger.log(r.id, `${who} ${k.kind === 'received' ? 'acknowledged' : 'asked for changes on'} the report from ${rep.site} in the thread`)
      // ensure_notification p3: the thread's answer ends the notice as the page's does
      if (!noticeWanted(this.ledger, this.ledger.request(r.id)).active) await this.unnotice(r.id, k.kind === 'received' ? 'acknowledged in the thread' : 'changes asked in the thread')
      return
    }
    this.ledger.log(r.id, `reply by ${who}: “${short(m.text)}”`)
  }

  // An outgoing request's state from its participants and reports.
  outState(id) {
    const r = this.ledger.request(id)
    const ps = this.ledger.participants(id)
    const reps = this.ledger.reports(id)
    let state = 'posted'
    if (ps.some(p => p.state === 'offered')) state = 'offered'
    if (ps.some(p => ['selected', 'working'].includes(p.state))) state = 'in-progress'
    if (reps.length) {
      const open = reps.filter(x => !x.ack_ref)
      if (open.some(x => x.changes_ref)) state = 'changes-requested'
      else if (open.length) state = 'reported'
      else state = ps.some(p => ['selected', 'working'].includes(p.state) && !reps.some(x => x.pkey === p.pkey)) ? 'in-progress' : 'received'
    }
    for (const p of ps) {
      const mine = reps.filter(x => x.pkey === p.pkey)
      if (mine.length && p.state !== 'withdrawn') this.ledger.part(id, p.pkey, { state: mine.every(x => x.ack_ref) ? 'received' : 'reported' })
    }
    if (state !== r.state) this.ledger.update(id, { state })
    return state
  }

  // ---- the owner's and the requester's actions ------------------------------------------------------
  // The first approval: of the request's current revision, by the owner on the page or by their Slack command.
  async accept(id, { revision, by, comment, via, conversation }) {
    let r = this.ledger.request(id)
    if (!r || r.direction !== 'in') throw fail(404, 'no such incoming request')
    let s = this.ledger.self(r.id)
    const rev = Number(String(revision ?? '').replace(/^r/i, ''))
    // A replay, a double click or a second command for the same revision resolves to what already happened; a
    // conversation's acceptance that meets another decision (another room, or the page's automatic route) is told so.
    const prior = s?.conversation ? JSON.parse(s.conversation) : null
    if (s?.approved_revision && ['offered', 'selected', 'accepting', ...STARTED].includes(s.state) && s.state !== 'changes-requested') {
      const same = s.approved_revision === rev && (!conversation || prior?.room === conversation.room)
      if (same) return { already: true, state: s.state, acceptance: this.citation(id).acceptance }
      throw fail(409, `already accepted: revision r${s.approved_revision} ${prior ? `in conversation ${prior.room} (#${prior.message}, conductor ${prior.conductor})` : `on the ${s.approval_via === 'page' ? 'page' : 'Slack command'}, by the automatic intake ${s.intake ?? ''}${s.run_ref ? ` (${s.run_ref})` : ''}`}; this site's part is ${s.state}. Nothing more was done`)
    }
    if (!['candidate', 'changes-requested'].includes(s?.state)) throw fail(409, `this site's part is ${s?.state}; nothing to accept`)
    const conv = conversation ? await this.decisionIn(r, rev, conversation, by) : null
    if (rev !== r.revision) throw fail(409, `the request changed since it was shown (revision ${r.revision}, the decision named ${revision}); decide again on the current revision`)
    if (r.parent && this.config.get().followupClaims === false) throw fail(409, 'taking follow-ups is paused on this site (config followupClaims: false); the decision is kept')
    if ((r.mode === 'guest' || r.parent) && r.taken_by) throw fail(409, `${r.taken_by} already accepted this ${r.parent ? 'follow-up' : 'guest request'}; nothing to accept`)
    if (r.recruit === 'closed' && !['addressed', 'guest'].includes(r.mode) && !r.parent) throw fail(409, 'the requester closed recruitment; this request takes no more sites')
    if (!conv && !this.intake) throw fail(409, 'no intake workflow is set (Settings)')
    // What is approved is what Slack holds now: read the root again (sender, addressee, text, attached files) and
    // require the displayed revision's input to be whole. A change makes a new revision, which needs its own decision.
    let fresh
    if (r.parent) {
      // A follow-up: the root, the delivery, the reply, eligibility and files are read again; any change refuses.
      let v
      try { v = await this.refreshFollowup(r) } catch (e) { throw fail(502, `the thread could not be read again from Slack (${e.message}); nothing was accepted`) }
      if (!v.ok) throw fail(409, `${v.why}; nothing was accepted`)
      fresh = v.message
      this.followupFetch(this.ledger.request(id))
      await this.fetchFiles()
    } else try { fresh = await this.refreshRoot(r) } catch (e) { throw fail(502, `the post could not be read again from Slack (${e.message}); nothing was accepted`) }
    r = this.ledger.request(id); s = this.ledger.self(id)
    if (!fresh || (fresh.user ?? fresh.bot_id) !== r.author || !['candidate', 'changes-requested'].includes(s?.state)) throw fail(409, `the post is no longer there as it was shown (this site's part is ${s?.state}); nothing was accepted`)
    if (rev !== r.revision) throw fail(409, `the request changed since it was shown (now revision ${r.revision}: its text or its attached files); decide again on the current revision`)
    const input = this.inputs(r)
    if (!input.complete) throw fail(409, `the input of revision r${r.revision} is not complete — ${input.problem}. Nothing was accepted; retry the input on the page`)
    const approvedInputs = input.files.map(f => ({ file_id: f.file_id, name: f.name, size: f.size, sha256: f.sha256, url: this.fileUrl(id, f.file_id), ...(f.origin ? { origin: f.origin } : {}) }))
    const n = this.ledger.approvals(id).filter(a => a.kind === 'request').length + 1
    this.ledger.q('INSERT OR IGNORE INTO approvals(request_id, kind, subject, decision, by, via, comment, at) VALUES(?,?,?,?,?,?,?,?)').run(id, 'request', `r${rev}${n > 1 ? `#${n}` : ''}`, 'accepted', by, via ?? 'page', comment ?? null, now())
    if (approvedInputs.length) this.ledger.log(id, `input approved with revision ${r.revision}: ${approvedInputs.map(f => `${f.name} (${f.size} bytes, sha256 ${f.sha256.slice(0, 12)}…)`).join(', ')}`)
    // The route is persisted with the approval, before anything is posted: a conversation's acceptance is never
    // submitted to the intake, on any retry.
    if (conv) conv.id = `${conv.room}#${conv.message}:r${r.revision}${n > 1 ? `:a${n}` : ''}`
    const fields = { approved_revision: r.revision, approved_text: r.body, approved_inputs: approvedInputs.length ? JSON.stringify(approvedInputs) : null, approved_by: by, approved_at: now(), approval_comment: comment || null, approval_via: conv ? `conversation:${conv.room}#${conv.message}` : via ?? 'page', intake: conv ? null : this.intake, route: conv ? 'conversation' : null, route_why: conv ? `decided in conversation ${conv.room} (#${conv.message}); the work is commissioned there by ${conv.conductor}` : null, children: null, receipt: null, run_ref: null, run_status: null, run_state: null, submit_error: null,
      conversation: conv ? JSON.stringify(conv) : null,
      submission_key: `slack:${r.team}:${r.channel}:${r.root_ts}${r.reply_ts ? `:${r.reply_ts}` : ''}${n > 1 ? `:a${n}` : ''}` }
    this.ledger.log(id, `${by} accepted revision ${r.revision}${conv ? ` in conversation ${conv.room} (#${conv.message}; carried out by ${conv.conductor}): no intake run; the conversation commissions the work` : via && via !== 'page' ? ' in Slack' : ''}${comment ? ` with the comment “${short(comment, 80)}”` : ''}`)
    this.closePrompts(id, 'accepted', 'accept')
    if (r.mode === 'select' && s.state === 'candidate' && !r.parent) {
      this.setSelf(id, { ...fields, state: 'offered' })
      await this.send(`${id}:offer:${r.revision}`, id, 'offer', r.root_ts, fmt.offer(this.site, conv ? 'the work is agreed with our owner in a conversation at this site' : this.scopeText()))
      await this.unnotice(id, 'accepted; offer posted')
      const early = this.ledger.thread(r.channel, r.root_ts).find(x => x.kind === 'selected' && x.user === r.author && x.site === this.site)
      if (early) await this.selectedUs(id, early.ts, 'a selection already in the thread')
      return { state: this.ledger.self(id).state, acceptance: this.citation(id).acceptance }
    }
    this.setSelf(id, { ...fields, state: 'accepting' })
    await this.unnotice(id, 'accepted')
    if (conv) this.inConversation.add(id)
    try { await this.begin(id, r.guest ? null : comment) } // a guest thread gets the plain status; the comment stays here
    finally { this.inConversation.delete(id) }
    return { state: this.ledger.self(id).state, acceptance: this.citation(id).acceptance }
  }
  inConversation = new Set() // acceptances whose caller (the conductor) hears the outcome from the call itself

  // The owner's decision in a conversation (agguild p5): the message must be the installation's person's own words
  // in that room (not an agent's, not relayed), at or after a citation of this request in the room, and the room's
  // conductor (or the run named) carries it out. The cited revision must be the current one.
  async decisionIn(r, rev, c, by) {
    const room = String(c.room ?? '').trim(), message = Number(c.message), conductor = String(c.conductor ?? '').trim()
    if (!room || !Number.isInteger(message) || !/^[^/\s]+\/[^/\s]+\/[^/\s]+$/.test(conductor)) throw fail(400, 'conversation: {room, message, conductor: <workspace>/<workflow>/<run>}')
    let v
    try { v = await this.core.conversation(room) } catch (e) { throw fail(e.status === 404 ? 404 : 502, `conversation ${room} could not be read (${e.message}); nothing was accepted`) }
    const m = (v.messages ?? []).find(x => x.id === message)
    const person = await this.core.person().catch(() => null)
    if (!m) throw fail(404, `conversation ${room} has no message #${message}`)
    if (m.role !== 'person' || m.via || (person && m.author !== person)) throw fail(409, `#${message} in ${room} is not ${person ?? 'the person'}'s own message (${m.role} ${m.author}${m.via ? ` via ${m.via}` : ''}); only the owner's own words decide`)
    const cites = (v.messages ?? []).filter(x => x.role === 'person' && x.id <= message && (x.text ?? '').includes(`[guild-citation id=${r.id} `))
    if (!cites.length) throw fail(409, `conversation ${room} cites request ${r.id} in no person's message up to #${message}`)
    const citedRev = Math.max(...cites.map(x => Number(new RegExp(`\\[guild-citation id=${r.id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} revision=r(\\d+)\\]`).exec(x.text)?.[1] ?? 0)))
    if (citedRev !== rev) throw fail(409, `the room cited revision r${citedRev}, the decision names r${rev}; cite the current revision (r${r.revision}) and decide again`)
    const known = [v.conversation?.conductor, ...(v.requests ?? []).map(q => q.run)].filter(Boolean)
    if (!known.includes(conductor)) throw fail(409, `${conductor} is not a run of conversation ${room} (its conductor is ${v.conversation?.conductor ?? 'none'})`)
    const words = (m.text ?? '').startsWith('[guild-citation ') ? '' : (m.text ?? '').split('\n[guild-citation ')[0].trim()
    return { room, message, conductor, by: person ?? by, decision: words.length > 600 ? `${words.slice(0, 599)}…` : words, cited: cites.map(x => x.id), at: now(), notified: null }
  }

  scopeText() {
    const intake = this.intake ?? '(no intake set)'
    return `intake by ${intake}; may ask this site's workflows or propose a new project`
  }

  async pass(id, { by, reason }) {
    const r = this.ledger.request(id)
    if (!r || r.direction !== 'in') throw fail(404, 'no such incoming request')
    const s = this.ledger.self(id)
    if (s?.state === 'passed') return { already: true }
    if (!['candidate', 'offered', 'changes-requested'].includes(s?.state)) throw fail(409, `this site's part is ${s?.state}`)
    this.setSelf(id, { state: 'passed' })
    this.ledger.log(id, `${by} passed${reason ? `: ${reason}` : ''} (nothing is posted)`)
    this.closePrompts(id, 'passed')
    await this.unnotice(id, 'passed by the owner')
  }

  // The owner confirms what a plain-language reply means: a selection of this site, an acknowledgement or changes
  // (incoming), or the acknowledgement of one named report (outgoing).
  async confirm(id, { ts, as, by, report }) {
    const r = this.ledger.request(id)
    const m = r && this.ledger.message(r.channel, ts)
    if (!m || m.thread_ts !== r.root_ts) throw fail(404, 'no such reply in this request\'s thread')
    const owner = this.owner()
    const requesterWords = r.direction === 'in' ? m.user === r.author : (owner && m.user === owner.user)
    if (!requesterWords) throw fail(409, 'only the requester\'s own reply can be read as their selection or acknowledgement')
    this.ledger.log(id, `${by} read the reply “${short(m.text, 80)}” as ${as}${report ? ` of the report ${report}` : ''}`)
    if (as === 'selection') {
      if (this.ledger.self(id)?.state !== 'offered') throw fail(409, 'this site is not waiting for a selection')
      return this.selectedUs(id, ts, `${by} confirmed the requester's reply`)
    }
    const rep = report ? this.ledger.report(id, report) : this.reportFor(r, r.direction === 'in' ? this.site : null)
    if (!rep) throw fail(409, 'name the report this reply is about')
    if (as === 'acknowledgement') {
      this.ledger.updateReport(id, rep.ts, { ack_ref: ts, ack_by: await this.name(m.user), ack_at: now(), ack_via: `read by ${by}` })
      if (r.direction === 'out') { this.outState(id); return }
      if (rep.pkey === SELF) return this.receivedBy(id, await this.name(m.user))
      return
    }
    if (as === 'changes') {
      this.ledger.updateReport(id, rep.ts, { changes_ref: ts })
      if (r.direction === 'out') { this.outState(id); return }
      if (rep.pkey === SELF) this.setSelf(id, { state: 'changes-requested' })
      return
    }
    throw fail(400, 'as: selection | acknowledgement | changes')
  }

  async selectedUs(id, ts, how) {
    const s = this.ledger.self(id)
    const r = this.ledger.request(id)
    if (s.state === 'candidate') { this.ledger.part(id, SELF, { select_ts: ts }); this.ledger.log(id, `selected this site (${how}); waiting for the owner's decision`); return }
    if (s.state !== 'offered') return
    if (s.approved_revision !== r.revision) { this.ledger.log(id, 'selected, but the request changed after the approval; decide again'); return }
    this.setSelf(id, { state: 'accepting', select_ts: ts })
    this.ledger.log(id, `the requester selected this site (${how})`)
    return this.begin(id)
  }

  // Approved (and selected): say so in the thread; start only once that post is confirmed in Slack and precedes any close.
  async begin(id, comment) {
    const r = this.ledger.request(id)
    const key = `${id}:accepted${this.ledger.self(id).submission_key?.match(/:a\d+$/)?.[0] ?? ''}`
    this.ledger.part(id, SELF, { accept_key: key })
    const p = await this.send(key, id, 'accepted', r.root_ts, r.parent ? fmt.followupAccepted(this.site, r.reply_ts, comment) : fmt.accepted(this.site, comment))
    if (p.state === 'sent') return this.confirmStart(id)
    this.ledger.log(id, 'the acceptance is not yet confirmed in Slack: nothing is submitted until it is')
  }

  // One confirmation at a time per request; a second caller (the posting's own callback, the acceptance, the periodic
  // pass) waits for the one under way, so an acceptance returns only after its start was decided.
  confirmStart(id) {
    const running = this.starting.get(id)
    if (running) return running
    const p = this._confirmStart(id).finally(() => this.starting.delete(id))
    this.starting.set(id, p)
    return p
  }
  starting = new Map()
  async _confirmStart(id) {
    const r = this.ledger.request(id)
    const s = this.ledger.self(id)
    if (s?.state !== 'accepting') return
    const p = s.accept_key && this.ledger.post(s.accept_key)
    if (p?.state !== 'sent' || !p.ts) return
    // A follow-up: only the acceptances naming this reply count, in Slack order; earlier rounds' winners do not.
    if (r.parent) {
      let first = null
      if (this.claimOf(r) === 'first') {
        try {
          const msgs = await this.slack.all('conversations.replies', { channel: r.channel, ts: r.root_ts, include_all_metadata: true }, 'messages')
          for (const m of msgs) {
            if (m.ts === r.root_ts || (m.user ?? m.bot_id) === r.author) continue
            const fu = followupKind(m.text, m.metadata)
            if (fu?.kind === 'accepted' && fu.reply === r.reply_ts && (!first || tsNum(m.ts) < tsNum(first.ts))) first = { ts: m.ts, site: fu.site }
          }
        } catch (e) { this.log(`checking ${id} for an earlier acceptance: ${e.message}`); return } // wait: retried by follow()
      }
      if (first && first.site !== this.site && tsNum(first.ts) < tsNum(p.ts)) {
        this.ledger.update(id, { taken_by: first.site })
        this.setSelf(id, { state: 'taken', accept_ts: p.ts })
        this.ledger.log(id, `${first.site} accepted this follow-up before our acceptance reached the thread: nothing is submitted`)
        await this.send(`${id}:taken`, id, 'declined', r.root_ts, fmt.followupTaken(this.site, r.reply_ts, first.site))
        return
      }
      return this.started(id, p.ts)
    }
    // Thread order decides a race with the requester's close: read the thread now, not only what was seen.
    if (r.mode === 'guest') {
      let first = null
      try {
        const msgs = await this.slack.all('conversations.replies', { channel: r.channel, ts: r.root_ts }, 'messages')
        for (const m of msgs) {
          if (m.ts === r.root_ts || (m.user ?? m.bot_id) === r.author) continue
          const k = replyKind(m.text)
          if (k.kind === 'accepted' && k.site && (!first || tsNum(m.ts) < tsNum(first.ts))) first = { ts: m.ts, site: k.site }
        }
      } catch (e) { this.log(`checking ${id} for an earlier acceptance: ${e.message}`); return } // retried by follow()
      if (first && first.site !== this.site && tsNum(first.ts) < tsNum(p.ts)) {
        this.ledger.update(id, { taken_by: first.site })
        this.setSelf(id, { state: 'taken', accept_ts: p.ts })
        this.ledger.log(id, `${first.site} accepted this guest request before our acceptance reached the thread: nothing is submitted`)
        await this.send(`${id}:taken`, id, 'declined', r.root_ts, fmt.taken(this.site, first.site))
        return
      }
      return this.started(id, p.ts)
    }
    let closeTs = r.close_ts
    if (r.mode !== 'addressed') {
      try {
        const msgs = await this.slack.all('conversations.replies', { channel: r.channel, ts: r.root_ts }, 'messages')
        const owner = this.owner()
        for (const m of msgs) {
          if (m.ts === r.root_ts) continue
          const byRequester = r.direction === 'in' ? (m.user ?? m.bot_id) === r.author : owner && m.user === owner.user
          if (byRequester && replyKind(m.text).kind === 'closed' && (!closeTs || tsNum(m.ts) < tsNum(closeTs))) closeTs = m.ts
        }
      } catch (e) { this.log(`checking ${id} for a close: ${e.message}`); return } // retried by follow()
    }
    if (closeTs && tsNum(closeTs) < tsNum(p.ts)) {
      if (r.recruit !== 'closed') this.ledger.update(id, { recruit: 'closed', close_ts: closeTs })
      this.setSelf(id, { state: 'too-late', accept_ts: p.ts })
      this.ledger.log(id, 'the requester closed recruitment before our acceptance reached the thread: nothing is submitted')
      await this.send(`${id}:too-late`, id, 'declined', r.root_ts, fmt.tooLate(this.site))
      return
    }
    return this.started(id, p.ts)
  }

  // Confirmed in the thread: the automatic route submits to the intake; a conversation's acceptance is ready for its
  // conductor, who hears it from its own accept call or, when it became ready later (a selection, a retry), through
  // an instruction to its run with a stable receipt.
  async started(id, ts) {
    const s = this.ledger.self(id)
    if (!s.conversation) { this.setSelf(id, { state: 'started', accept_ts: ts }); return this.submit(id) }
    this.setSelf(id, { state: 'ready', accept_ts: ts })
    this.ledger.log(id, 'confirmed in the thread: ready for the conversation to commission the work (nothing is submitted to the intake)')
    if (!this.inConversation.has(id)) await this.tellConductor(id)
  }

  async tellConductor(id) {
    const s = this.ledger.self(id)
    const c = JSON.parse(s.conversation)
    if (c.notified?.ok || s.state !== 'ready') return
    const r = this.ledger.request(id)
    const text = `Guild request ${id} (revision r${s.approved_revision}) is now confirmed in its thread and ready: the owner's decision in conversation ${c.room} #${c.message} can be carried out. Commission the agreed work and report it with tools/guild (ponderer agent/conduct/guild-request.md). ${r.guest ? 'A guest request: the report is the whole result.' : ''}`.trim()
    try {
      await this.core.instruct(c.conductor, { text, from: 'agguild', receipt: `agguild:${c.id}:ready` })
      c.notified = { ok: true, at: now() }
      this.ledger.log(id, `told ${c.conductor} that the acceptance is ready`)
    } catch (e) {
      c.notified = { ok: false, at: now(), error: e.message, final: e.status >= 400 && e.status < 500 }
      this.ledger.log(id, `${c.conductor} could not be told that the acceptance is ready (${e.message})${c.notified.final ? '; it stays ready: the room\'s next conductor finds it with tools/guild' : '; retried'}`)
    }
    this.ledger.part(id, SELF, { conversation: JSON.stringify(c) })
  }

  // One submission call at a time per request: the periodic pass must not repeat one that is still on its way.
  submitting = new Set()
  async submit(id) {
    if (this.submitting.has(id)) return
    this.submitting.add(id)
    try { return await this._submit(id) } finally { this.submitting.delete(id) }
  }
  async _submit(id) {
    const r = this.ledger.request(id)
    const s = this.ledger.self(id)
    if (s.receipt && s.state === 'running') return
    if (s.conversation) return // a conversation's acceptance is never submitted to the intake, on any retry
    const text = r.parent
      ? followupSubmissionText(r, s, { mySite: this.site, parent: this.ledger.request(r.parent), prior: JSON.parse(r.prior ?? '{}') })
      : submissionText(r, s, { mySite: this.site })
    try {
      const { submission: x } = await this.core.submit({ workflow: s.intake, key: s.submission_key, text, about: `guild request ${r.permalink ?? r.id}` })
      this.setSelf(id, { receipt: x.receipt, run_ref: `${x.workspace}/${x.workflow}/${x.run}`, run_uid: x.uid, submit_error: null, state: 'running' })
      this.ledger.log(id, `${x.duplicate ? 'submission already known' : 'submitted'}: ${x.receipt} → ${x.workspace}/${x.workflow}/${x.run}`)
    } catch (e) {
      this.ledger.part(id, SELF, { submit_error: e.message })
      this.ledger.log(id, `submission not confirmed: ${e.message} (retried with the same key)`)
    }
  }

  // ---- a conversation's acceptance: its work and its report (agguild p5) ---------------------------------------
  conversationPart(id) {
    const r = this.ledger.request(id)
    if (!r || r.direction !== 'in') throw fail(404, 'no such incoming request')
    const s = this.ledger.self(id)
    if (!s?.conversation) throw fail(409, `this site's part (${s?.state}) was not accepted in a conversation; its work and report are the intake's`)
    return { r, s, c: JSON.parse(s.conversation) }
  }

  // The work the conversation commissioned for this acceptance (delegations or runs), recorded once each by ref, so
  // the conductor reconciles before dispatching again and the page links request, room and work.
  work(id, { ref, target, delegation, note, by }) {
    const { s, c } = this.conversationPart(id)
    if (!['ready', 'reporting', 'reported', 'received', 'delivered', 'changes-requested'].includes(s.state)) throw fail(409, `this site's part is ${s.state}: the acceptance is not ready yet; commission nothing before it is`)
    if (!/^[^/\s]+\/[^/\s]+\/[^/\s]+$/.test(ref ?? '')) throw fail(400, 'ref: <workspace>/<workflow>/<run>')
    const list = JSON.parse(s.children ?? '[]')
    const known = list.find(x => x.ref === ref)
    if (known) { Object.assign(known, { ...(target ? { target } : {}), ...(delegation ? { d: delegation } : {}), ...(note ? { note } : {}) }) }
    else list.push({ ref, target: target ?? null, d: delegation ?? null, note: note ?? null, by: by ?? c.conductor, at: now(), acceptance: c.id, page: this.core.runPage(...ref.split('/')) })
    this.ledger.part(id, SELF, { children: JSON.stringify(list) })
    if (!known) this.ledger.log(id, `work for this acceptance: ${target ? `${target} → ` : ''}${ref}${note ? ` (${short(note, 100)})` : ''}`)
    return { work: list, already: !!known }
  }

  // The agreed answer back to the requester's thread, once per acceptance: the summary, links and selected files,
  // each file with the run and path it comes from (fetched now, so a broken reference is refused before posting).
  async deliverResult(id, { summary, files = [], bundles = [], links = [], by }) {
    const { r, s, c } = this.conversationPart(id)
    const key = `${id}:report${s.submission_key?.match(/:a\d+$/)?.[0] ?? ''}`
    const prior = this.ledger.post(key)
    if (prior) return { already: true, post: { key, state: prior.state, ts: prior.ts }, state: this.ledger.self(id).state }
    if (s.state !== 'ready') throw fail(409, `this site's part is ${s.state}: ${['accepting', 'offered'].includes(s.state) ? 'the acceptance is not confirmed yet' : 'nothing to report'}`)
    const text = String(summary ?? '').trim()
    if (!text) throw fail(400, 'summary: the plain-text result the requester reads')
    const runRef = x => { if (!/^[^/\s]+\/[^/\s]+\/[^/\s]+$/.test(x ?? '')) throw fail(400, `run ${x}: <workspace>/<workflow>/<run>`); return x }
    const out = [
      ...files.map(f => ({ name: f.name ?? String(f.path).split('/').at(-1), src: { run: runRef(f.run), path: f.path } })),
      ...bundles.map(b => ({ name: b.name.endsWith('.zip') ? b.name : `${b.name}.zip`, src: { run: runRef(b.run), bundle: (b.paths ?? []).map(p => ({ path: `${b.root ? `${b.root.replace(/\/$/, '')}/` : ''}${p}`, name: `${b.name.replace(/\.zip$/, '')}/${p}` })) } })),
    ]
    for (const f of out) for (const p of f.src.bundle ?? [{ path: f.src.path }]) {
      const [ws, wf, run] = f.src.run.split('/')
      const res = await this.core.runFile(ws, wf, run, p.path).catch(e => ({ ok: false, status: e.message }))
      if (!res.ok) throw fail(400, `${f.src.run}: ${p.path} cannot be read (${res.status}); nothing was posted`)
      res.body?.cancel?.()
    }
    let body = text.length > 11_000 ? `${text.slice(0, 11_000)}\n…(cut here: the full text stays at ${this.site})` : text
    for (const b of bundles) if (b.entry) body += `\n\n${b.name}: open ${b.entry} after unpacking.`
    const ls = links.filter(l => /^https?:\/\//.test(l.url ?? ''))
    this.setSelf(id, { state: 'reporting' })
    this.ledger.log(id, `${by ?? c.conductor} reports the conversation's result${out.length ? ` with ${out.length} file(s) from ${[...new Set(out.map(f => f.src.run))].join(', ')}` : ''}`)
    const p = await this.send(key, id, 'report', r.root_ts, this.reportText(r, 'done.', body, out, ls), { files: out })
    return { post: { key, state: p.state, ts: p.ts ?? null }, state: this.ledger.self(id).state }
  }

  reportText(r, outcome, body, files, links) {
    return r.parent ? fmt.followupReport(this.site, r.reply_ts, outcome, body, files, links, !!r.guest) : fmt.report(this.site, outcome, body, files, links, !!r.guest)
  }

  async receivedBy(id, who) {
    this.setSelf(id, { state: 'received' })
    this.ledger.log(id, `${who} acknowledged this site's report: received`)
    await this.unnotice(id, 'received')
  }

  // Outgoing: this site's requester posts a request.
  async postRequest({ text, to, mode, by }) {
    if (!this.channel) throw fail(409, 'no guild channel is set (Settings)')
    if (!text?.trim()) throw fail(400, 'the request has no text')
    const dest = to?.trim() ? cleanSite(to) : null
    const m = dest ? 'addressed' : mode === 'all' ? 'all' : 'select'
    if (m === 'addressed' && !dest) throw fail(400, 'name the site to address')
    const key = `out:${Date.now().toString(36)}:${Math.random().toString(36).slice(2, 8)}`
    return this.send(key, null, 'request', null, fmt.request(this.site, m, dest, text.trim()), { by, body: text.trim(), to: dest, mode: m })
  }

  // This site, as the requester, writes to the sites after a delivery (guild-reopen p1): a plain post in the thread whose
  // metadata says `followup`, which each site reads as a possible follow-up under the original addressing.
  async postFollowup(id, { text, by }) {
    const r = this.ledger.request(id)
    if (!r || r.direction !== 'out') throw fail(404, 'no such outgoing request')
    if (!text?.trim()) throw fail(400, 'the follow-up has no text')
    const p = await this.send(`${id}:followup:${Date.now().toString(36)}`, id, 'followup', r.root_ts, text.trim())
    this.ledger.log(id, `${by} posted a follow-up: “${short(text, 100)}”`)
    return { key: p.key, state: p.state, ts: p.ts ?? null }
  }

  async select(id, { site, pkey, by }) {
    const r = this.ledger.request(id)
    if (!r || r.direction !== 'out') throw fail(404, 'no such outgoing request')
    if (r.mode === 'all') throw fail(409, 'every accepting site starts on this request; nothing to select')
    const ps = this.ledger.participants(id)
    const chosen = ps.find(p => (pkey && p.pkey === pkey) || (!pkey && p.site === cleanSite(site)))
    if (!chosen) throw fail(404, `no offer from ${site ?? pkey}`)
    const already = ps.find(p => ['selected', 'working', 'reported', 'received'].includes(p.state))
    if (already && already.pkey !== chosen.pkey) throw fail(409, `${already.site} is already selected`)
    await this.send(`${id}:selected`, id, 'selected', r.root_ts, fmt.selected(chosen.site))
    this.ledger.part(id, chosen.pkey, { state: chosen.state === 'offered' ? 'selected' : chosen.state })
    this.ledger.update(id, { selected_site: chosen.site })
    this.outState(id)
    this.ledger.log(id, `${by} selected ${chosen.site}`)
    await this.unnotice(id, `selected ${chosen.site}`)
  }

  async close(id, { by }) {
    const r = this.ledger.request(id)
    if (!r || r.direction !== 'out') throw fail(404, 'no such outgoing request')
    const p = await this.send(`${id}:closed`, id, 'closed', r.root_ts, fmt.closed())
    if (p.state === 'sent') { this.ledger.update(id, { recruit: 'closed', close_ts: p.ts, close_by: by }); this.ledger.log(id, `${by} closed recruitment`) }
    else this.ledger.log(id, `${by} closed recruitment; the post is retried`)
  }

  // Acknowledge one report (by its Slack ts); others may still be in progress.
  async acknowledge(id, { report, by, text }) {
    const r = this.ledger.request(id)
    if (!r || r.direction !== 'out') throw fail(404, 'no such outgoing request')
    const rep = report ? this.ledger.report(id, report) : this.reportFor(r, null)
    if (!rep) throw fail(409, 'name the report to acknowledge')
    if (rep.ack_ref) return { already: true }
    const p = await this.send(`${id}:received:${rep.ts}`, id, 'received', r.root_ts, fmt.received(rep.site, text?.trim()))
    if (p.state !== 'sent') throw fail(202, 'the acknowledgement is not confirmed as posted yet; it is retried')
    this.ledger.updateReport(id, rep.ts, { ack_ref: p.ts, ack_by: by, ack_at: now(), ack_via: 'page' })
    this.outState(id)
    this.ledger.log(id, `${by} acknowledged the report from ${rep.site}`)
    if (!this.ledger.reports(id).some(x => !x.ack_ref)) await this.unnotice(id, 'acknowledged')
  }

  async requestChanges(id, { report, by, text }) {
    const r = this.ledger.request(id)
    if (!r || r.direction !== 'out') throw fail(404, 'no such outgoing request')
    const rep = report ? this.ledger.report(id, report) : this.reportFor(r, null)
    if (!rep) throw fail(409, 'name the report to answer')
    const p = await this.send(`${id}:changes:${rep.ts}:${Date.now()}`, id, 'changes', r.root_ts, fmt.changes(rep.site, text?.trim()))
    this.ledger.updateReport(id, rep.ts, { changes_ref: p.ts ?? p.key })
    this.outState(id)
    this.ledger.log(id, `${by} asked ${rep.site} for changes`)
    if (!noticeWanted(this.ledger, this.ledger.request(id)).active) await this.unnotice(id, 'changes asked')
  }

  // ---- the owner's commands in Slack ------------------------------------------------------------------
  // Authority: an original human message, in the configured workspace and guild channel, in this request's thread,
  // opening with a mention of this site's bot, whose actual sender is the site's current owner binding, posted after
  // the binding (and the prompt it answers) became active. Each message is applied once.
  async command(r, m, cmd) {
    const team = m.team ?? this.me.team
    const ins = this.ledger.q('INSERT OR IGNORE INTO commands(team, channel, ts, user, request_id, verb, target, text, outcome, at) VALUES(?,?,?,?,?,?,?,?,?,?)')
      .run(team, m.channel ?? r.channel, m.ts, m.user ?? m.bot_id ?? null, r.id, cmd.verb, cmd.target, cmd.text, 'seen', now())
    if (!ins.changes) return
    const done = (outcome, detail) => {
      this.ledger.q('UPDATE commands SET outcome=?, detail=? WHERE team=? AND channel=? AND ts=?').run(outcome, detail ?? null, team, r.channel, m.ts)
      this.ledger.log(r.id, `Slack command ${cmd.verb}${cmd.target ? ` ${cmd.target}` : ''} from ${m.user ?? m.bot_id}: ${outcome}${detail ? ` — ${detail}` : ''}`)
    }
    const reply = text => this.send(`cmd:${r.channel}:${m.ts}`, r.id, 'command-reply', r.root_ts, text)
    const owner = this.owner()
    const refuse = (why, tell) => { done('refused', why); return tell ? reply(tell) : undefined }
    if (!owner) return refuse('no owner binding on this site', `<@${m.user}> ${this.site} takes no commands in Slack (no owner is registered); its owner decides on the site's own page.`)
    if (m.bot_id || m.subtype || !m.user) return refuse('not an original human message')
    if (m.edited) return refuse('an edited message confers no authority')
    if (team !== owner.team || team !== this.me.team) return refuse(`workspace ${team} is not the bound one`)
    if (m.user !== owner.user) return refuse(`sender ${m.user} is not ${this.site}'s registered owner`, `<@${m.user}> only ${this.site}'s registered owner can ${cmd.verb} for ${this.site}. Nothing was done.`)
    if (tsNum(m.ts) * 1000 < Date.parse(owner.since)) return refuse('posted before the owner binding was active')
    if (r.direction !== 'in') return refuse('this site\'s own request', `<@${m.user}> this is ${this.site}'s own request; use its page to select, acknowledge or close.`)
    try {
      if (cmd.verb === 'accept') return await this.acceptCommand(r, m, cmd, owner, done, reply)
      return await this.answerCommand(r, m, cmd, owner, done, reply)
    } catch (e) {
      done('failed', e.message)
      return reply(`<@${m.user}> not done: ${e.message}`)
    }
  }

  async acceptCommand(r, m, cmd, owner, done, reply) {
    const s = this.ledger.self(r.id)
    const current = this.ledger.request(r.id)
    const prompt = this.ledger.prompts(r.id).filter(p => p.kind === 'accept' && p.post_ts && tsNum(p.post_ts) < tsNum(m.ts)).at(-1)
    const restate = why => { done('stale', why); return this.promptAccept(r.id, { force: true, why: `<@${m.user}> ${why}. Nothing was done.` }) }
    if (s?.approved_revision && ['offered', 'accepting', ...STARTED].includes(s.state)) {
      done('already', `revision ${s.approved_revision} was accepted already (${s.state})`)
      return reply(`<@${m.user}> already accepted (revision r${s.approved_revision}); nothing more was done.`)
    }
    if (!['candidate', 'changes-requested'].includes(s?.state)) { done('refused', `this site's part is ${s?.state}`); return reply(`<@${m.user}> nothing to accept: ${this.site}'s part in this request is ${s?.state}.`) }
    if (!prompt) return restate('no acceptance prompt was showing when this was posted')
    let rev
    if (cmd.target) rev = Number(cmd.target.slice(1))
    else if (current.revision === 1 && prompt.revision === 1 && prompt.state === 'open') rev = 1
    else return restate(`the request was edited: name its current revision (r${current.revision})`)
    if (rev !== current.revision) return restate(`revision r${rev} is not the current one (r${current.revision})`)
    if (prompt.revision !== rev && !cmd.target) return restate('the prompt you answered is out of date')
    const res = await this.accept(r.id, { revision: rev, by: owner.person, comment: cmd.text || null, via: `slack:${m.team ?? this.me.team}:${r.channel}:${m.ts}` })
    done(res.already ? 'already' : 'accepted', `revision r${rev}${cmd.text ? `, comment kept as written` : ''}`)
    if (this.ledger.request(r.id).mode === 'select') return reply(`<@${m.user}> accepted r${rev}: ${this.site} offered; it starts if the requester selects it.`)
  }

  async answerCommand(r, m, cmd, owner, done, reply) {
    if (!cmd.text) { done('refused', 'no answer text'); return reply(`<@${m.user}> write the answer after \`answer\`. Nothing was done.`) }
    const qs = this.ledger.prompts(r.id).filter(p => p.kind === 'question' && p.post_ts && tsNum(p.post_ts) < tsNum(m.ts) && (p.state === 'open' || tsNum(p.answered_ref) > tsNum(m.ts)))
    const choices = () => qs.filter(p => p.state === 'open').map(p => `${p.label}: ${short(p.text, 100)}`).join('\n') || '(no question is open)'
    let target
    if (cmd.target) target = qs.find(p => p.label === cmd.target)
    else if (qs.length === 1) target = qs[0]
    else { done('ambiguous', `${qs.length} questions were open`); return reply(`<@${m.user}> ${qs.length ? 'several questions are open: name one, e.g. `answer ' + qs[0].label + ' …`' : 'no question was open when you wrote this'}. Nothing was done.\n${choices()}`) }
    if (!target) { done('stale', `no open question ${cmd.target}`); return reply(`<@${m.user}> ${cmd.target} is not an open question here. Nothing was done.\n${choices()}`) }
    return this.answerPrompt(target, { text: cmd.text, person: owner.person, receipt: `agguild:${m.team ?? this.me.team}:${r.channel}:${m.ts}`, via: `slack:${r.channel}:${m.ts}`, done, reply: t => reply(`<@${m.user}> ${t}`) })
  }

  // Deliver an answer to a run's question: re-read that it is still open, then WFE's normal answer route.
  async answerPrompt(p, { text, person, receipt, via, done = () => {}, reply = () => {} }) {
    const src = JSON.parse(p.source)
    const fresh = await this.core.personRequests(0)
    const item = fresh.items?.find(x => x.id === p.source_key)
    if (!item) {
      this.ledger.updatePrompt(p.id, { state: 'answered-elsewhere' })
      done('already-answered', `${p.label} was no longer open`)
      return reply(`${p.label} was already answered (or withdrawn) on ${this.site}; your words were not applied.`)
    }
    if (!src.api) { done('refused', 'this question has no answer route here'); return reply(`${p.label} can only be answered in its room on ${this.site}.`) }
    try {
      const res = await this.core.answer(src.api, { question: src.question, text, person, receipt })
      this.ledger.updatePrompt(p.id, { state: 'answered', answered_ref: via?.split(':').at(-1) ?? now(), answer: text })
      done(res.duplicate ? 'already' : 'answered', `${p.label} → ${src.run}`)
      return reply(`${p.label} answered; ${this.site}'s run continues.`)
    } catch (e) {
      if (e.code === 'question-answered' || /answered/i.test(e.message)) {
        this.ledger.updatePrompt(p.id, { state: 'answered-elsewhere' })
        done('already-answered', e.message)
        return reply(`${p.label} was answered meanwhile on ${this.site}; your words were not applied.`)
      }
      throw e
    }
  }

  // Page: the owner answers a prompt (a relayed question, or a new-project proposal: the second approval).
  async answerOnPage(id, pid, { text, decision, by }) {
    const p = this.ledger.prompt(Number(pid))
    if (!p || p.request_id !== id) throw fail(404, 'no such question')
    if (p.state !== 'open') return { already: true, state: p.state }
    if (p.kind === 'proposal') {
      const pr = JSON.parse(p.source).proposal
      if (!['approve', 'decline'].includes(decision)) throw fail(400, 'decision: approve | decline')
      this.ledger.q('INSERT OR IGNORE INTO approvals(request_id, kind, subject, decision, by, via, comment, at) VALUES(?,?,?,?,?,?,?,?)').run(id, 'proposal', pr, decision === 'approve' ? 'approved' : 'declined', by, 'page', text || null, now())
      this.ledger.log(id, `${by} ${decision === 'approve' ? 'approved' : 'declined'} the new-project proposal ${pr}`)
      text = `${decision} ${pr}${text ? `\n${text}` : ''}`
    }
    if (!text?.trim()) throw fail(400, 'the answer has no text')
    let out = null
    await this.answerPrompt(p, { text, person: by, receipt: `agguild:page:${p.id}:${Date.now()}`, via: `page:${now()}`, reply: t => { out = t } })
    return { result: out }
  }

  // ---- prompts in the thread --------------------------------------------------------------------------
  async promptAccept(id, { force = false, why = null } = {}) {
    const owner = this.owner()
    const r = this.ledger.request(id)
    const s = this.ledger.self(id)
    if (r.guest || r.parent) return // a guest request or a follow-up is decided on this site's page, notices and WFE only
    if (!owner || !this.me.name || !['candidate', 'changes-requested'].includes(s?.state)) { if (why) await this.send(`stale:${id}:${Date.now()}`, id, 'command-reply', r.root_ts, why); return }
    const key = `r${r.revision}`
    let p = this.ledger.prompts(id).find(x => x.kind === 'accept' && x.source_key === key)
    if (p && p.state === 'open' && !force) return
    const text = fmt.acceptPrompt(this.site, this.me.name, r.revision, r.revision > 1, this.scopeText())
    if (!p) {
      this.ledger.q('INSERT INTO prompts(request_id, kind, label, source_key, revision, text, state, opened, updated) VALUES(?,?,?,?,?,?,?,?,?)').run(id, 'accept', `r${r.revision}`, key, r.revision, text, 'open', now(), now())
      p = this.ledger.prompts(id).find(x => x.kind === 'accept' && x.source_key === key)
    }
    const postKey = `${id}:prompt:${key}${force ? `:${Date.now()}` : ''}`
    this.ledger.updatePrompt(p.id, { state: 'open', post_key: postKey })
    await this.send(postKey, id, 'prompt', r.root_ts, why ? `${why}\n${text}` : text)
  }

  closePrompts(id, why, kind) {
    for (const p of this.ledger.prompts(id)) if (p.state === 'open' && (!kind || p.kind === kind)) this.ledger.updatePrompt(p.id, { state: `closed: ${why}` })
  }

  // Questions to this site's person from a guild run (the intake run or a child it delegated to): a guild-facing
  // question is relayed to the thread with a short id; a new-project proposal stays on the local page.
  async questions() {
    const active = this.ledger.running().filter(p => p.run_ref)
    if (!active.length) return
    const all = await this.core.personRequests().catch(e => { this.log(`person requests: ${e.message}`); return null })
    if (!all) return
    const owner = this.owner()
    for (const p of active) {
      const [ws, wf, run] = p.run_ref.split('/')
      const runs = new Set([`${ws}/${wf}/${run}`, ...JSON.parse(p.children ?? '[]').map(c => c.ref)])
      const items = (all.items ?? []).filter(i => i.kind === 'question' && i.run && runs.has(`${i.run.workspace}/${i.run.workflow}/${i.run.run}`))
      const known = new Set(this.ledger.prompts(p.request_id).map(x => x.source_key))
      for (const i of items) {
        if (known.has(i.id)) continue
        const proposal = /^\s*PROPOSAL\s+([A-Za-z0-9._-]+)\s*:/.exec(i.text ?? '')
        const kind = proposal ? 'proposal' : 'question'
        const n = this.ledger.prompts(p.request_id).filter(x => x.kind === 'question').length + 1
        const label = proposal ? proposal[1] : `Q${n}`
        const source = { run: `${i.run.workspace}/${i.run.workflow}/${i.run.run}`, question: i.action?.question, api: i.action?.api, room: i.action?.room ?? null, url: i.action?.url ?? i.run?.url, proposal: proposal?.[1] ?? null }
        const choices = (i.action?.choices ?? []).map(c => c.label ?? c.value)
        this.ledger.q('INSERT OR IGNORE INTO prompts(request_id, kind, label, source_key, source, text, choices, state, opened, updated) VALUES(?,?,?,?,?,?,?,?,?,?)')
          .run(p.request_id, kind, label, i.id, JSON.stringify(source), i.text ?? '', JSON.stringify(choices), 'open', now(), now())
        const row = this.ledger.prompts(p.request_id).find(x => x.source_key === i.id)
        this.ledger.log(p.request_id, `${kind === 'proposal' ? `new-project proposal ${label} waits for the owner's approval on this page` : `question ${label} for the owner`}: “${short(i.text, 100)}”`)
        if (kind === 'proposal') { await this.notify(p.request_id, `Guild: approve or decline the new-project proposal ${label}?`); continue }
        const r = this.ledger.request(p.request_id)
        if (r.guest || !owner || !this.me.name) { await this.notify(p.request_id, `Guild: a question for you on ${short(r.body, 40)}`); continue }
        const many = this.ledger.openPrompts(p.request_id, 'question').length > 1
        const key = `${p.request_id}:question:${row.id}`
        this.ledger.updatePrompt(row.id, { post_key: key })
        await this.send(key, p.request_id, 'prompt', r.root_ts, fmt.questionPrompt(this.site, this.me.name, label, i.text, many, choices))
      }
      // A question no longer listed was answered or withdrawn elsewhere (locally, or by the run itself).
      if (all.complete) for (const x of this.ledger.prompts(p.request_id)) {
        if (x.kind !== 'accept' && x.state === 'open' && !items.some(i => i.id === x.source_key)) {
          this.ledger.updatePrompt(x.id, { state: 'answered-elsewhere' })
          this.ledger.log(p.request_id, `${x.label} is no longer open (answered or withdrawn on this site)`)
        }
      }
    }
  }

  // Candidates waiting for the owner get a prompt once a binding exists.
  async prompts() {
    if (!this.owner()) return
    for (const r of this.ledger.openRequests()) {
      if (r.direction !== 'in') continue
      const s = this.ledger.self(r.id)
      if (!r.guest && !r.parent && s?.state === 'candidate' && !this.ledger.openPrompts(r.id, 'accept').length) await this.promptAccept(r.id)
    }
  }

  // ---- posting, with a durable outbox ---------------------------------------------------------------
  async send(key, requestId, kind, threadTs, text, extra = {}) {
    let p = this.ledger.post(key)
    if (p?.state === 'sent') return p
    if (!p) {
      // Everything about a request goes to that request's own channel and thread, whatever the settings say now;
      // only a new request of this site goes to the regular guild channel.
      const channel = requestId ? this.ledger.request(requestId).channel : this.channel
      this.ledger.tx(() => {
        this.ledger.q('INSERT INTO posts(key, request_id, kind, channel, thread_ts, text, state, created, updated) VALUES(?,?,?,?,?,?,?,?,?)')
          .run(key, requestId, kind, channel, threadTs, text, 'pending', now(), now())
        for (const [i, f] of (extra.files ?? []).entries())
          this.ledger.q('INSERT INTO post_files(post_key, idx, name, src, size, state, updated) VALUES(?,?,?,?,?,?,?)').run(key, i, f.name, JSON.stringify(f.src), f.size ?? null, 'pending', now())
      })
      if (kind === 'request') this.pendingRoots.set(key, extra)
    }
    return this.deliver(key)
  }
  pendingRoots = new Map()

  async deliver(key) {
    const p = this.ledger.post(key)
    if (p.state === 'files') return this.deliverFiles(key)
    this.ledger.q("UPDATE posts SET attempts=attempts+1, state='uncertain', updated=? WHERE key=?").run(now(), key)
    try {
      const names = p.kind === 'report' ? { files: this.ledger.postFiles(key).map(f => f.name) } : {}
      const fr = p.request_id ? this.ledger.request(p.request_id) : null
      if (fr?.reply_ts) names.followup = fr.reply_ts
      const j = await this.slack.call('chat.postMessage', { channel: p.channel, thread_ts: p.thread_ts ?? undefined, text: p.text, unfurl_links: false, unfurl_media: false, metadata: { event_type: 'agguild_post', event_payload: { key, kind: p.kind, site: this.site, ...names } } })
      return await this.delivered(key, j.ts)
    } catch (e) {
      // A call that may have reached Slack stays 'uncertain' and is checked against the channel before a resend.
      const definite = e.slack && !['request_timeout', 'internal_error', 'fatal_error', 'service_unavailable'].includes(e.slack)
      this.ledger.q('UPDATE posts SET state=?, error=?, updated=? WHERE key=?').run(definite ? 'pending' : 'uncertain', e.message, now(), key)
      this.log(`post ${key}: ${e.message}`)
      return this.ledger.post(key)
    }
  }

  async delivered(key, ts) {
    const p = this.ledger.post(key)
    if (p.state === 'sent' || (p.state === 'files' && p.ts)) return p
    const files = this.ledger.postFiles(key)
    this.ledger.q('UPDATE posts SET state=?, ts=?, error=NULL, updated=? WHERE key=?').run(files.some(f => f.state !== 'shared') ? 'files' : 'sent', ts, now(), key)
    if (p.kind === 'request') {
      const extra = this.pendingRoots.get(key) ?? {}
      const body = extra.body ?? p.text.split('\n').slice(2).join('\n')
      const id = this.rid(p.channel, ts)
      if (!this.ledger.request(id)) {
        const parsed = rootOf(p.text, { myBotUser: null, mySite: this.site })
        this.ledger.tx(() => {
          this.ledger.q(`INSERT INTO requests(id, direction, team, channel, root_ts, author, author_name, author_site, to_site, mode, text, body, state, created, updated, posted_by)
            VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(id, 'out', this.me.team, p.channel, ts, this.me.user, extra.by ?? null, this.site, extra.to ?? parsed.to, extra.mode ?? parsed.mode, p.text, body, 'posted', now(), now(), extra.by ?? null)
          this.ledger.q('INSERT OR IGNORE INTO revisions(request_id, revision, text, at) VALUES(?,?,?,?)').run(id, 1, body, now())
          this.ledger.q('UPDATE posts SET request_id=? WHERE key=?').run(id, key)
        })
        this.ledger.log(id, `posted by ${extra.by ?? 'this site'}${extra.to ? ` to ${extra.to}` : extra.mode === 'all' ? ' (open to all)' : ' (open: select one)'}`)
        this.slack.call('chat.getPermalink', { channel: p.channel, message_ts: ts }).then(j => this.ledger.update(id, { permalink: j.permalink })).catch(() => {})
      }
      this.pendingRoots.delete(key)
    }
    if (p.kind === 'report' && p.request_id) {
      const s = this.ledger.self(p.request_id)
      const fl = files.map(f => ({ name: f.name }))
      this.ledger.q('INSERT OR IGNORE INTO reports(request_id, ts, pkey, site, text, files, at, followup) VALUES(?,?,?,?,?,?,?,?)').run(p.request_id, ts, SELF, this.site, p.text, JSON.stringify(fl), now(), this.ledger.request(p.request_id)?.reply_ts ?? null)
      if (s?.state === 'reporting') this.setSelf(p.request_id, { state: 'reported' })
      this.ledger.log(p.request_id, `report delivered to the thread${files.length ? `; ${files.length} file(s) to attach` : ''}`)
    }
    if (p.kind === 'prompt') this.ledger.q('UPDATE prompts SET post_ts=? WHERE post_key=?').run(ts, key)
    if (p.kind === 'closed' && p.request_id) { const r = this.ledger.request(p.request_id); if (r.recruit !== 'closed') this.ledger.update(p.request_id, { recruit: 'closed', close_ts: ts }) }
    if (p.kind === 'accepted' && p.request_id) queueMicrotask(() => this.confirmStart(p.request_id).catch(e => this.log(`start ${p.request_id}: ${e.message}`)))
    if (files.length) return this.deliverFiles(key)
    await this.reportShared(key)
    return this.ledger.post(key)
  }

  // A guest's report with every promised file shared is the end of the request here: the delivery is recorded as
  // what it is, and no acknowledgement is waited for or made up.
  async reportShared(key) {
    const p = this.ledger.post(key)
    if (p?.kind !== 'report' || p.state !== 'sent' || !p.request_id) return
    const r = this.ledger.request(p.request_id)
    if (!r?.guest || !['reporting', 'reported'].includes(this.ledger.self(r.id)?.state)) return
    const n = this.ledger.postFiles(key).length
    this.setSelf(r.id, { state: 'delivered' })
    this.ledger.log(r.id, `delivered: the report${n ? ` and its ${n} file(s) are` : ' is'} in the guest's thread. A guest acknowledges nothing; none is recorded and the thread is no longer read`)
    await this.unnotice(r.id, 'delivered')
  }

  // A report's files: each uploaded once (its Slack file id kept), then shared in the thread under the report.
  async deliverFiles(key) {
    const p = this.ledger.post(key)
    const s = p.request_id && this.ledger.self(p.request_id)
    // Each file names the run it comes from (a conversation's report: any run the conductor chose); else the intake run.
    const bytesOf = (ref, path) => { const [ws, wf, run] = (ref ?? s?.run_ref ?? '').split('/'); return this.core.runBytes(ws, wf, run, path) }
    for (const f of this.ledger.postFiles(key)) {
      if (f.state !== 'pending' && f.state !== 'failed') continue
      try {
        const src = JSON.parse(f.src)
        const bytes = src.bundle
          ? zip(await Promise.all(src.bundle.map(async b => ({ name: b.name, data: await bytesOf(b.run ?? src.run, b.path) }))))
          : await bytesOf(src.run, src.path)
        if (bytes.length > MAX_UPLOAD) throw Object.assign(new Error(`${bytes.length} bytes is more than this site uploads to Slack; agree on a link in the thread`), { keep: 'too-large' })
        const id = await this.slack.upload(bytes, f.name)
        this.ledger.q('UPDATE post_files SET file_id=?, size=?, state=?, error=NULL, updated=? WHERE post_key=? AND idx=?').run(id, bytes.length, 'uploaded', now(), key, f.idx)
      } catch (e) {
        this.ledger.q('UPDATE post_files SET state=?, error=?, updated=? WHERE post_key=? AND idx=?').run(e.keep ?? 'failed', e.message, now(), key, f.idx)
        this.log(`file ${f.name} of ${key}: ${e.message}`)
      }
    }
    const ready = this.ledger.postFiles(key).filter(f => f.state === 'uploaded')
    if (ready.length) {
      try {
        const fr = p.request_id ? this.ledger.request(p.request_id) : null
        await this.slack.complete(ready.map(f => ({ id: f.file_id, title: f.name })), p.channel, p.thread_ts ?? p.ts, fr?.reply_ts ? `Files from ${this.site} for the follow-up report above (reply ${fr.reply_ts}).` : `Files from ${this.site} for the report above.`)
        for (const f of ready) this.ledger.q("UPDATE post_files SET state='shared', updated=? WHERE post_key=? AND idx=?").run(now(), key, f.idx)
      } catch (e) {
        // A completed upload that was not confirmed: Slack says so on a repeat; anything else is retried.
        for (const f of ready) {
          const info = await this.slack.call('files.info', { file: f.file_id }).then(j => j.file).catch(() => null)
          const shared = info && Object.values(info.shares ?? {}).some(x => x?.[p.channel])
          this.ledger.q('UPDATE post_files SET state=?, error=?, updated=? WHERE post_key=? AND idx=?').run(shared ? 'shared' : 'uploaded', shared ? null : e.message, now(), key, f.idx)
        }
        this.log(`sharing files of ${key}: ${e.message}`)
      }
    }
    if (this.ledger.postFiles(key).every(f => f.state === 'shared')) {
      this.ledger.q("UPDATE posts SET state='sent', updated=? WHERE key=?").run(now(), key)
      if (p.request_id) this.ledger.log(p.request_id, 'the report\'s files are shared in the thread')
      await this.reportShared(key)
    } else this.ledger.q('UPDATE posts SET updated=? WHERE key=?').run(now(), key)
    return this.ledger.post(key)
  }

  async retryFile(key, idx) {
    const f = this.ledger.postFiles(key).find(x => x.idx === Number(idx))
    if (!f) throw fail(404, 'no such file')
    if (f.state === 'shared') return
    this.ledger.q("UPDATE post_files SET state='pending', updated=? WHERE post_key=? AND idx=?").run(now(), key, f.idx)
    return this.deliverFiles(key)
  }

  // A post of this site seen in the channel: binds an uncertain outbox row by its metadata key.
  async ownPostSeen(m) {
    const key = m.metadata?.event_payload?.key
    if (!key) return
    const p = this.ledger.post(key)
    if (p && !['sent', 'files'].includes(p.state)) { await this.delivered(key, m.ts); this.log(`post ${key} found in the channel`) }
  }

  // Before resending an uncertain post, look for it where it would be.
  async retryPosts() {
    for (const p of this.ledger.undelivered()) {
      if (Date.parse(p.updated) > Date.now() - 20_000) continue
      if (p.state === 'files') { if (this.ledger.postFiles(p.key).some(f => ['pending', 'failed', 'uploaded'].includes(f.state))) await this.deliverFiles(p.key); continue }
      if (p.state === 'uncertain') {
        try {
          const msgs = p.thread_ts
            ? (await this.slack.call('conversations.replies', { channel: p.channel, ts: p.thread_ts, include_all_metadata: true, limit: 200 })).messages
            : (await this.slack.call('conversations.history', { channel: p.channel, oldest: String(Date.parse(p.created) / 1000 - 60), include_all_metadata: true, limit: 200 })).messages
          const found = msgs?.find(x => x.metadata?.event_payload?.key === p.key)
          if (found) { await this.delivered(p.key, found.ts); this.log(`post ${p.key} was delivered (found in the channel)`); continue }
        } catch (e) { this.log(`checking post ${p.key}: ${e.message}`); continue }
      }
      await this.deliver(p.key)
    }
  }

  // ---- files other sites share -------------------------------------------------------------------------
  filesSeen(r, m) {
    for (const f of m.files ?? []) {
      if (!f.id || f.mode === 'tombstone') continue
      this.ledger.q('INSERT OR IGNORE INTO files(file_id, request_id, pkey, msg_ts, name, title, mimetype, size, state, at, updated) VALUES(?,?,?,?,?,?,?,?,?,?,?)')
        .run(f.id, r.id, m.user ?? m.bot_id, m.ts, f.name ?? f.id, f.title ?? null, f.mimetype ?? null, f.size ?? null, 'pending', now(), '1970-01-01T00:00:00Z')
    }
    queueMicrotask(() => this.fetchFiles().catch(e => this.log(`files: ${e.message}`)))
  }

  async fetchFiles() {
    for (const f of this.ledger.pendingFiles()) {
      try {
        const { file, bytes } = await this.slack.download(f.file_id)
        const dir = join(this.dataDir, 'files', f.file_id)
        mkdirSync(dir, { recursive: true })
        const name = (file.name ?? f.name ?? f.file_id).replace(/[/\\\0]/g, '_')
        writeFileSync(join(dir, `${name}.part`), bytes)
        renameSync(join(dir, `${name}.part`), join(dir, name))
        const sha256 = createHash('sha256').update(bytes).digest('hex')
        this.ledger.q("UPDATE files SET state='stored', path=?, name=?, size=?, sha256=?, mimetype=coalesce(?, mimetype), error=NULL, updated=? WHERE file_id=?").run(join(f.file_id, name), name, bytes.length, sha256, file.mimetype ?? null, now(), f.file_id)
        this.ledger.log(f.request_id, `${this.ledger.isInput(f.file_id) ? 'input file' : 'file'} ${name} kept (${bytes.length} bytes, sha256 ${sha256.slice(0, 12)}…)`)
      } catch (e) {
        if (f.state !== 'failed' && this.ledger.isInput(f.file_id)) this.ledger.log(f.request_id, `input file ${f.name} could not be fetched (${e.message}); retried, and on the page`)
        this.ledger.q("UPDATE files SET state='failed', error=?, updated=? WHERE file_id=?").run(e.message, now(), f.file_id)
        this.log(`file ${f.file_id}: ${e.message}`)
      }
    }
  }

  // ---- missed messages ------------------------------------------------------------------------------
  async reconcile() {
    // Each channel has its own cursor; the same routing as for socket events applies to what is read here.
    await this.refreshGuestChannels().catch(e => this.log(`guest channels: ${e.message}`))
    for (const channel of [this.channel, ...this.guestChannels.keys()].filter(Boolean)) {
      const last = this.ledger.get(`seen:${channel}`) ?? String(Date.now() / 1000 - 7 * 86400)
      let roots
      try { roots = await this.slack.as('reconcile:history', () => this.slack.all('conversations.history', { channel, oldest: last, include_all_metadata: true }, 'messages')) }
      catch (e) { this.log(`history of ${channel}: ${e.message}`); continue }
      for (const m of roots.reverse()) this.ledger.storeEvent(`msg:${channel}:${m.ts}:${m.edited?.ts ?? ''}`, 'reconcile', { event: { ...m, type: 'message', channel, ...(m.edited && this.ledger.message(channel, m.ts) ? { subtype: 'message_changed', message: m } : {}) } })
      this.ledger.set(`seen:${channel}`, roots.reduce((a, m) => (Number(m.ts) > Number(a) ? m.ts : a), last))
    }
    // Active work only, one read per thread: a follow-up waiting for the owner needs no Slack read (accept reads
    // again), and completed threads are never read here, whatever their number (guild-reopen p1).
    const roots = new Map()
    for (const r of this.ledger.openRequests()) {
      if (r.parent && ['candidate', 'changes-requested', 'other-site'].includes(this.ledger.self(r.id)?.state)) continue
      const key = `${r.channel} ${r.root_ts}`
      if (!roots.has(key)) roots.set(key, r)
    }
    await this.slack.as('reconcile:active', async () => {
      for (const r of roots.values()) {
        const known = this.ledger.thread(r.channel, r.root_ts).at(-1)?.ts ?? r.root_ts
        const replies = await this.slack.all('conversations.replies', { channel: r.channel, ts: r.root_ts, oldest: known, include_all_metadata: true }, 'messages').catch(e => { this.log(`replies of ${r.id}: ${e.message}`); return [] })
        for (const m of replies) if (m.ts !== r.root_ts) this.ledger.storeEvent(`msg:${r.channel}:${m.ts}:`, 'reconcile', { event: { ...m, type: 'message', channel: r.channel } })
      }
    })
    await this.drain()
    await this.fetchThreads() // only threads already queued for follow-up recovery
  }

  // ---- following runs -------------------------------------------------------------------------------
  async follow() {
    for (const r of this.ledger.openRequests()) {
      if (r.direction !== 'in') continue
      const s = this.ledger.self(r.id)
      if (s?.state === 'accepting') { await this.confirmStart(r.id); continue }
      if (s?.conversation) {
        if (s.state === 'started') this.setSelf(r.id, { state: 'ready' }) // a start recorded before a restart
        const c = JSON.parse(s.conversation)
        if (this.ledger.self(r.id).state === 'ready' && !c.notified?.ok && !c.notified?.final && c.notified !== null) await this.tellConductor(r.id)
        continue
      }
      if (s?.state === 'started' || (s?.state === 'running' && !s.receipt)) { await this.submit(r.id); continue }
      if (s?.state !== 'running') continue
      try {
        const x = (await this.core.submission(s.receipt)).submission
        const ref = `${x.workspace}/${x.workflow}/${x.run}`
        if (ref !== s.run_ref) this.ledger.part(r.id, SELF, { run_ref: ref })
        const d = await this.core.run(x.workspace, x.workflow, x.run)
        const state = d.record?.execution?.state
        const list = await this.core.runList(x.workspace).catch(() => [])
        const status = list.find?.(y => y.ref === `${x.workflow}/${x.run}`)?.status?.text ?? state
        if (status !== s.run_status) { this.ledger.part(r.id, SELF, { run_status: status, run_state: state }); this.ledger.log(r.id, `run: ${status}`) }
        await this.routeOf(r.id, x, d)
        if (TERMINAL_RUN.has(state)) await this.report(r.id, d, status)
      } catch (e) { this.log(`following ${r.id}: ${e.message}`) }
    }
  }

  // The intake's routing decision (route.json in its run folder) and the children it delegated to.
  async routeOf(id, x, d) {
    const s = this.ledger.self(id)
    const route = await this.core.runJson(x.workspace, x.workflow, x.run, 'route.json')
    if (route?.route && (route.route !== s.route || route.why !== s.route_why)) {
      this.ledger.part(id, SELF, { route: route.target ? `${route.route}: ${route.target}` : route.route, route_why: route.why ?? null })
      this.ledger.log(id, `${x.workflow} chose: ${route.route}${route.target ? ` (${route.target})` : ''} — ${short(route.why, 160)}`)
    }
    const dl = await this.core.delegations(x.workspace, x.workflow, x.run).catch(() => null)
    const children = (dl?.delegations ?? []).map(g => {
      const c = g.child ?? {}
      const ws = c.workspace ?? c.project, wf = c.workflow, run = c.run
      return { d: g.id ?? g.delegation, target: g.target ? `${g.target.project}/${g.target.workflow}` : null, ref: ws && wf && run ? `${ws}/${wf}/${run}` : null, state: g.state ?? g.status?.state ?? null, page: ws && wf && run ? this.core.runPage(ws, wf, run) : null }
    })
    const json = JSON.stringify(children)
    if (json !== (s.children ?? '[]') && children.length) { this.ledger.part(id, SELF, { children: json }); this.ledger.log(id, `delegated: ${children.map(c => `${c.target ?? '?'} → ${c.ref ?? 'not yet bound'}${c.state ? ` (${c.state})` : ''}`).join('; ')}`) }
  }

  async report(id, d, status) {
    const r = this.ledger.request(id)
    const s = this.ledger.self(id)
    const rec = d.record
    const nodes = Array.isArray(rec.nodes) ? rec.nodes : Object.values(rec.nodes ?? {})
    const outcomes = nodes.filter(n => n.outcome?.text).map(n => n.outcome.text)
    const failures = nodes.filter(n => n.failure).map(n => typeof n.failure === 'string' ? n.failure : n.failure.text ?? n.failure.reason ?? JSON.stringify(n.failure))
    const [ws, wf, run] = s.run_ref.split('/')
    // result.json (the intake's selection: summary, files, bundles, links) when present; else a report file.
    const result = await this.core.runJson(ws, wf, run, 'result.json')
    let findings = result?.summary ?? null
    if (!findings) {
      const arts = [...(rec.artifacts ?? []), ...nodes.flatMap(n => n.outcome?.artifacts ?? [])].map(a => typeof a === 'string' ? a : a.path).filter(p => p && /\.(md|txt)$/i.test(p))
      const pick = arts.find(p => /guild-report|findings|report/i.test(p)) ?? arts[0]
      if (pick) { const res = await this.core.runFile(ws, wf, run, pick).catch(() => null); if (res?.ok) findings = (await res.text()).trim() }
    }
    const ok = rec.execution?.state === 'completed'
    let body = findings ?? (ok ? outcomes.join('\n\n') : [...failures, ...outcomes].join('\n\n'))
    if (!body) body = ok ? '(the run completed without a written result)' : '(the run ended without a written reason)'
    const files = [
      ...(result?.files ?? []).map(f => ({ name: f.name ?? f.path.split('/').at(-1), src: { path: f.path } })),
      ...(result?.bundles ?? []).map(b => ({ name: b.name.endsWith('.zip') ? b.name : `${b.name}.zip`, src: { bundle: (b.paths ?? []).map(p => ({ path: `${b.root ? `${b.root.replace(/\/$/, '')}/` : ''}${p}`, name: `${b.name.replace(/\.zip$/, '')}/${p}` })) } })),
    ]
    // A guest reads only what was meant for them: the intake's summary, its links and its selected files. Node
    // outcomes, failures and run details stay on this site's page.
    if (r.guest) body = result?.summary?.trim() || (ok ? (files.length ? 'The work is done; the result is in the attached files.' : 'The work is done, but no written result was selected for delivery. The site\'s owner has the details.') : 'The work ended without a result. The site\'s owner has the details and decides what happens next.')
    if (body.length > 11_000) body = `${body.slice(0, 11_000)}\n…(cut here: the full text stays at ${this.site})`
    for (const b of result?.bundles ?? []) if (b.entry) body += `\n\n${b.name}: open ${b.entry} after unpacking.`
    const links = (result?.links ?? []).filter(l => /^https?:\/\//.test(l.url ?? ''))
    const outcome = ok ? 'done.' : r.guest ? 'ended without a result.' : `the run ended without a result (${status}).`
    if (r.guest && !ok) await this.notify(id, `Guild: guest ${r.guest}'s request ended without a result (${status})`)
    this.setSelf(id, { state: 'reporting' })
    this.ledger.log(id, `run ${rec.execution?.state}: posting the report${files.length ? ` with ${files.length} file(s)` : ''}`)
    const key = `${id}:report${s.submission_key?.match(/:a\d+$/)?.[0] ?? ''}`
    await this.send(key, id, 'report', r.root_ts, this.reportText(r, outcome, body, files, links), { files })
  }

  // ---- notices (signaller → aghangout's お知らせ) -----------------------------------------------------
  pageUrl(id) { return new URL(`request/${encodeURIComponent(id)}`, this.config.get().publicUrl ?? 'http://localhost/').toString() }
  async noticeDecision(id, title) {
    const r = this.ledger.request(id)
    const parent = r.parent ? this.ledger.request(r.parent) : null
    await this.notify(id, title ?? (parent
      ? `Guild follow-up from ${r.author_name ?? r.author}: “${short(r.body, 60)}” (on “${short(parent.body, 30)}”, delivered${JSON.parse(r.prior ?? '{}').site ? ` by ${JSON.parse(r.prior).site}` : ''}) — accept or pass?`
      : `Guild request from ${r.author_name ?? r.author}: ${short(r.body, 60)} — accept or pass?`))
  }
  noticeOwn(id, title) { return this.notify(id, title) }
  async notify(id, title) {
    const nid = noticeIdOf(id)
    try {
      const n = await this.core.notice({ id: nid, title, link: this.pageUrl(id), from: 'agguild', by: 'agguild' })
      this.ledger.update(id, { notice_id: nid, notice_state: 'active', notice_rev: n?.revision != null ? String(n.revision) : null })
    } catch (e) { this.ledger.update(id, { notice_id: nid, notice_state: `not posted: ${e.message}` }); this.log(`notice ${nid}: ${e.message}`) }
  }
  // ensure_notification p3: bound to the revision posted; on a newer post the obligation is read again, and the notice
  // is withdrawn only when the facts still say it is over. A failure keeps it recorded active (the repair retries).
  async unnotice(id, reason) {
    const r = this.ledger.request(id)
    if (!r?.notice_id || r.notice_state !== 'active') return
    try { await this.core.withdraw(r.notice_id, reason, r.notice_rev); this.ledger.update(id, { notice_state: 'withdrawn' }) }
    catch (e) {
      if (e.code === 'notice-changed' && e.current) {
        this.ledger.update(id, { notice_rev: String(e.current.revision) })
        if (!noticeWanted(this.ledger, this.ledger.request(id)).active) return this.unnotice(id, reason)
        return this.log(`withdraw ${r.notice_id}: kept, posted again and still wanted`)
      }
      this.log(`withdraw ${r.notice_id}: ${e.message}`)
    }
  }

  // ensure_notification p3: what the owner is needed for, from this ledger alone (obligations.mjs)
  ownerRequests() { return personRequests(this.ledger, { owner: this.owner(), pageUrl: id => this.pageUrl(id) }) }

  // ensure_notification p3: compare every request's notice with what signaller holds. Preview by default; apply
  // re-reads each difference and withdraws, at the revision read, only notices the ledger's facts say are over. It
  // never posts to Slack, decides, or changes a request; a missing notice is reported, not re-posted.
  async reconcileNotices({ apply = false } = {}) {
    const held = new Map((await this.core.notices()).filter(n => n.id.startsWith('agguild:')).map(n => [n.id, n]))
    const diffs = []
    // The requests that may need the owner or still have a notice up, and those whose notice signaller still holds:
    // never the whole completed history (guild-reopen p1).
    const set = new Map(this.ledger.attention().map(r => [r.id, r]))
    for (const n of held.values()) { const r = !n.withdrawn && (this.ledger.requestByNotice(n.id) ?? this.ledger.request(n.id.slice('agguild:'.length).replaceAll('-', ':'))); if (r && !set.has(r.id)) set.set(r.id, r) }
    for (const r of set.values()) {
      const nid = noticeIdOf(r.id), n = held.get(nid)
      held.delete(nid)
      const want = noticeWanted(this.ledger, r), active = !!n && !n.withdrawn
      if (active && !want.active) diffs.push({ request: r.id, notice: nid, revision: n.revision ?? null, change: 'withdraw', why: want.why, ledger: r.notice_state })
      else if (!active && want.active) diffs.push({ request: r.id, notice: nid, change: 'missing', why: want.why, ledger: r.notice_state })
      else if (r.notice_id && (active ? 'active' : 'withdrawn') !== r.notice_state) diffs.push({ request: r.id, notice: nid, change: 'record', to: active ? 'active' : 'withdrawn', ledger: r.notice_state })
    }
    for (const n of held.values()) if (!n.withdrawn) diffs.push({ notice: n.id, change: 'unknown', why: 'no request of this ledger: left as is' })
    if (!apply) return { at: new Date().toISOString(), diffs }
    for (const d of diffs) {
      if (d.change === 'record') { this.ledger.update(d.request, { notice_state: d.to }); d.result = 'recorded'; continue }
      if (d.change !== 'withdraw') continue
      const r = this.ledger.request(d.request), want = noticeWanted(this.ledger, r)
      if (want.active) { d.result = `kept: ${want.why}`; continue }
      try {
        const x = await this.core.withdraw(d.notice, `reconciled: ${want.why}`, d.revision)
        this.ledger.update(d.request, { notice_id: d.notice, notice_state: 'withdrawn', ...(d.revision != null ? { notice_rev: String(d.revision) } : {}) })
        this.ledger.log(d.request, `notice withdrawn by the repair (${want.why})`)
        d.result = x.state
      } catch (e) { d.result = e.code === 'notice-changed' ? 'kept: posted again since it was read' : `failed: ${e.message}` }
    }
    return { at: new Date().toISOString(), applied: diffs }
  }
}

export function linksOf(text) {
  return [...new Set((text ?? '').match(/<?(https?:\/\/[^\s>|]+)(?:\|[^>]*)?>?/g)?.map(u => /https?:\/\/[^\s>|]+/.exec(u)[0]) ?? [])].map(url => ({ url }))
}
