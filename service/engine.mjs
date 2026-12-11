// What the service does with what it hears and with what the owner decides.
// States, incoming: candidate → (passed | accepted → [offered → selected | not-selected] → started → running
//   → reporting → reported → received | changes-requested); other-site; withdrawn.
// Outgoing: posting → posted → offered → selected → in-progress → reported → received | changes-requested.
import { now } from './ledger.mjs'
import { replyKind, rootOf, fmt, match, submissionText, cleanSite } from './guild.mjs'

const TERMINAL_RUN = new Set(['completed', 'failed', 'cancelled', 'stopped'])
const short = (s, n = 140) => { const t = (s ?? '').replace(/\s+/g, ' ').trim(); return t.length > n ? `${t.slice(0, n - 1)}…` : t }

export class Engine {
  constructor({ ledger, slack, core, config, log }) {
    Object.assign(this, { ledger, slack, core, config, log })
    this.me = { user: null, bot: null, team: null }
    this.state = { socket: 'starting', detail: '', lastError: null }
    this.names = new Map()
    this.busy = false
  }
  get site() { return this.config.get().site }
  get channel() { return this.config.get().channel }
  rid(channel, ts) { return `${this.me.team}:${channel}:${ts}` }

  async start() {
    const a = await this.slack.call('auth.test')
    this.me = { user: a.user_id, bot: a.bot_id, team: a.team_id, teamName: a.team, url: a.url }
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
    this.ledger.storeEvent(key, 'socket', { team: env.payload?.team_id, event: ev ?? null })
    queueMicrotask(() => this.drain())
  }

  async drain() {
    if (this.busy) return
    this.busy = true
    try {
      for (let rows = this.ledger.pendingEvents(); rows.length; rows = this.ledger.pendingEvents()) {
        for (const row of rows) {
          try { await this.apply(JSON.parse(row.payload).event); this.ledger.markEvent(row.id) }
          catch (e) { this.log(`event ${row.event_key}: ${e.stack ?? e.message}`); this.ledger.markEvent(row.id, e.message) }
        }
      }
    } finally { this.busy = false }
  }

  async apply(ev) {
    if (!ev || ev.type !== 'message' || ev.channel !== this.channel) return
    if (ev.subtype === 'message_changed') return this.edited(ev.channel, ev.message)
    if (ev.subtype === 'message_deleted') return this.deleted(ev.channel, ev.deleted_ts)
    if (ev.subtype && !['bot_message', 'thread_broadcast', 'file_share', 'me_message'].includes(ev.subtype)) return
    return this.message(ev.channel, ev)
  }

  async name(user) {
    if (!user) return null
    if (this.names.has(user)) return this.names.get(user)
    let n = user
    try { const u = (await this.slack.call('users.info', { user })).user; n = u?.profile?.display_name || u?.real_name || u?.name || user } catch { /* users:read missing */ }
    this.names.set(user, n)
    return n
  }

  async message(channel, m) {
    if (this.ledger.message(channel, m.ts)) return
    const isRoot = !m.thread_ts || m.thread_ts === m.ts
    const mine = m.user === this.me.user || (m.bot_id && m.bot_id === this.me.bot)
    const author = m.user ?? m.bot_id
    const k = isRoot ? { kind: 'root', site: null } : replyKind(m.text)
    this.ledger.q('INSERT OR IGNORE INTO messages(channel, ts, thread_ts, user, bot_id, text, edited, kind, site, seen) VALUES(?,?,?,?,?,?,?,?,?,?)')
      .run(channel, m.ts, m.thread_ts ?? null, author ?? null, m.bot_id ?? null, m.text ?? '', m.edited?.ts ?? null, k.kind, k.site, now())
    if (isRoot) return this.root(channel, m, mine)
    const r = this.ledger.requestByRoot(channel, m.thread_ts)
    if (!r) return
    if (mine) return this.ownPostSeen(m)
    return r.direction === 'in' ? this.incomingReply(r, m, k) : this.outgoingReply(r, m, k)
  }

  async root(channel, m, mine) {
    const id = this.rid(channel, m.ts)
    if (this.ledger.request(id)) return
    if (mine) return this.ownPostSeen(m) // a request this site posted; its row was made at posting
    // A slash command Slack did not run ("/invite @bot" before the bot was in the channel) is not a request.
    if (/^\s*\/[a-z]+\b/i.test(m.text ?? '')) return
    const { to, from, body } = rootOf(m.text ?? '', { myBotUser: this.me.user, mySite: this.site })
    const permalink = await this.slack.call('chat.getPermalink', { channel, message_ts: m.ts }).then(j => j.permalink).catch(() => null)
    const state = to && to !== this.site ? 'other-site' : 'candidate'
    this.ledger.tx(() => {
      this.ledger.q(`INSERT INTO requests(id, direction, team, channel, root_ts, author, author_name, author_site, to_site, text, body, state, created, updated, permalink)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(id, 'in', this.me.team, channel, m.ts, m.user ?? m.bot_id, null, from, to, m.text ?? '', body, state, now(), now(), permalink)
      this.ledger.q('INSERT INTO revisions(request_id, revision, text, at) VALUES(?,?,?,?)').run(id, 1, body, now())
    })
    this.ledger.update(id, { author_name: await this.name(m.user) ?? (from ? `${from}'s bot` : m.bot_id) })
    this.ledger.log(id, state === 'other-site' ? `request seen, addressed to ${to}: kept in the list, nothing to decide here` : `request seen${to ? ` (addressed to ${this.site})` : ' (open to any site)'}`)
    if (state === 'candidate') { this.suggest(id); await this.noticeDecision(id) }
  }

  async edited(channel, m) {
    const known = this.ledger.message(channel, m.ts)
    if (known && known.text === m.text) return
    this.ledger.q('UPDATE messages SET text=?, edited=? WHERE channel=? AND ts=?').run(m.text ?? '', m.edited?.ts ?? now(), channel, m.ts)
    const r = this.ledger.requestByRoot(channel, m.ts)
    if (!r || r.direction !== 'in') return
    const { body } = rootOf(m.text ?? '', { myBotUser: this.me.user, mySite: this.site })
    if (body === r.body) return
    const revision = r.revision + 1
    this.ledger.q('INSERT OR IGNORE INTO revisions(request_id, revision, text, at) VALUES(?,?,?,?)').run(r.id, revision, body, now())
    const started = ['started', 'running', 'reporting', 'reported', 'received', 'changes-requested'].includes(r.state)
    this.ledger.update(r.id, { text: m.text ?? '', body, revision })
    if (started) { this.ledger.log(r.id, `the post was edited (revision ${revision}); the run keeps the approved revision ${r.approved_revision}`); return }
    if (['accepted', 'offered', 'selected'].includes(r.state)) {
      this.ledger.update(r.id, { state: 'candidate', approved_revision: null, approved_text: null, approved_by: null, approved_at: null })
      this.ledger.log(r.id, `the post was edited (revision ${revision}): the approval of revision ${r.approved_revision} no longer holds; decide again`)
    } else this.ledger.log(r.id, `the post was edited (revision ${revision})`)
    this.suggest(r.id)
    if (['candidate', 'accepted', 'offered', 'selected'].includes(r.state)) await this.noticeDecision(r.id)
  }

  async deleted(channel, ts) {
    this.ledger.q('UPDATE messages SET deleted=1 WHERE channel=? AND ts=?').run(channel, ts)
    const r = this.ledger.requestByRoot(channel, ts)
    if (!r || r.direction !== 'in') return
    if (['candidate', 'accepted', 'offered', 'selected', 'other-site'].includes(r.state)) {
      this.ledger.update(r.id, { state: 'withdrawn' })
      this.ledger.log(r.id, 'the requester deleted the post: withdrawn, nothing starts')
      await this.unnotice(r.id, 'the request was withdrawn')
    } else this.ledger.log(r.id, 'the requester deleted the post; the run already started and continues')
  }

  async incomingReply(r, m, k) {
    const byRequester = (m.user ?? m.bot_id) === r.author
    const who = await this.name(m.user) ?? m.bot_id
    if (k.kind === 'selected' && byRequester) {
      if (k.site === this.site) return this.selectedUs(r.id, m.ts, `${who} wrote “${short(m.text, 80)}”`)
      if (r.state === 'offered' || r.state === 'candidate' || r.state === 'accepted') {
        this.ledger.update(r.id, { state: 'not-selected', selected_site: k.site, selection_ref: m.ts })
        this.ledger.log(r.id, `the requester selected ${k.site}: this site does not start`)
        await this.unnotice(r.id, `the requester selected ${k.site}`)
      }
      return
    }
    if (k.kind === 'received' && byRequester && ['reported', 'changes-requested'].includes(r.state)) return this.receivedBy(r.id, m.ts, who)
    if (k.kind === 'changes' && byRequester && ['reported', 'received'].includes(r.state)) {
      this.ledger.update(r.id, { state: 'changes-requested', changes_ref: m.ts })
      this.ledger.log(r.id, `${who} asked for changes: “${short(m.text)}”. The next scope is for the parties to agree; nothing starts by itself`)
      return this.noticeDecision(r.id, `Guild: changes requested on ${short(r.body, 50)}`)
    }
    this.ledger.log(r.id, `reply by ${who}${k.kind !== 'comment' ? ` (${k.kind}${k.site ? ` ${k.site}` : ''})` : ''}: “${short(m.text)}”`)
  }

  async outgoingReply(r, m, k) {
    const who = await this.name(m.user) ?? m.bot_id
    if (k.kind === 'offer' && k.site) {
      this.ledger.q('INSERT OR REPLACE INTO offers(request_id, site, ts, user, text, at) VALUES(?,?,?,?,?,?)').run(r.id, k.site, m.ts, m.user ?? m.bot_id, m.text ?? '', now())
      if (['posted', 'offered'].includes(r.state)) this.ledger.update(r.id, { state: 'offered' })
      this.ledger.log(r.id, `offer from ${k.site}`)
      if (!r.selected_site) await this.noticeOwn(r.id, `Guild: ${k.site} offers to take your request`)
      return
    }
    if (k.kind === 'accepted' && k.site) {
      this.ledger.update(r.id, { state: 'in-progress', selected_site: r.selected_site ?? k.site })
      this.ledger.log(r.id, `${k.site} accepted and started`)
      return this.unnotice(r.id, `${k.site} started`)
    }
    if (k.kind === 'report' && k.site) {
      this.ledger.update(r.id, { state: 'reported', report_ts: m.ts, report_site: k.site, report_text: m.text ?? '' })
      this.ledger.log(r.id, `report from ${k.site} arrived`)
      return this.noticeOwn(r.id, `Guild: report from ${k.site} — acknowledge it`)
    }
    if (k.kind === 'declined' && k.site) { this.ledger.log(r.id, `${k.site}: “${short(m.text)}”`); return }
    this.ledger.log(r.id, `reply by ${who}: “${short(m.text)}”`)
  }

  // ---- the owner's and the requester's actions ------------------------------------------------------
  suggest(id) {
    const r = this.ledger.request(id)
    const cands = this.config.get().workflowsInfo ?? []
    const { best, why } = match(r.body, cands)
    this.ledger.update(id, { workflow: best?.id ?? null, why })
  }

  async accept(id, { revision, workflow, by }) {
    const r = this.ledger.request(id)
    if (!r || r.direction !== 'in') throw Object.assign(new Error('no such incoming request'), { status: 404 })
    if (!['candidate', 'changes-requested'].includes(r.state)) throw Object.assign(new Error(`the request is ${r.state}; nothing to accept`), { status: 409 })
    if (Number(revision) !== r.revision) throw Object.assign(new Error(`the request changed since the page was shown (revision ${r.revision}, the page showed ${revision}); reload and decide again`), { status: 409 })
    const enabled = this.config.get().workflows ?? []
    if (!enabled.includes(workflow)) throw Object.assign(new Error(`${workflow} is not enabled for guild requests on this site (Settings)`), { status: 400 })
    const addressed = r.to_site === this.site
    this.ledger.update(id, { state: addressed ? 'selected' : 'offered', approved_revision: r.revision, approved_text: r.body, approved_workflow: workflow, approved_by: by, approved_at: now(), ...(addressed ? { selected_site: this.site, selection_ref: r.root_ts } : {}) })
    this.ledger.log(id, `${by} accepted revision ${r.revision} for ${workflow}`)
    if (addressed) { await this.unnotice(id, 'accepted'); return this.begin(id) }
    const wf = (this.config.get().workflowsInfo ?? []).find(w => w.id === workflow)
    await this.send(`${id}:offer:${r.revision}`, id, 'offer', r.root_ts, fmt.offer(this.site, workflow, short(wf?.when || wf?.intent, 120)))
    this.ledger.update(id, { offer_key: `${id}:offer:${r.revision}` })
    // Offered: the decision is made; the requester's selection is awaited in the thread.
    await this.unnotice(id, 'accepted; offer posted')
    // A selection that arrived before the approval (a human replied early) counts now.
    const early = this.ledger.thread(r.channel, r.root_ts).find(x => x.kind === 'selected' && x.user === r.author && x.site === this.site)
    if (early) return this.selectedUs(id, early.ts, 'a selection already in the thread')
  }

  async pass(id, { by, reason }) {
    const r = this.ledger.request(id)
    if (!r || r.direction !== 'in') throw Object.assign(new Error('no such incoming request'), { status: 404 })
    if (!['candidate', 'offered', 'changes-requested', 'accepted'].includes(r.state)) throw Object.assign(new Error(`the request is ${r.state}`), { status: 409 })
    this.ledger.update(id, { state: 'passed' })
    this.ledger.log(id, `${by} passed${reason ? `: ${reason}` : ''} (nothing is posted)`)
    await this.unnotice(id, 'passed by the owner')
  }

  // The owner confirms that a reply in the thread means a selection of this site, an acknowledgement or a request for changes.
  async confirm(id, { ts, as, by }) {
    const r = this.ledger.request(id)
    const m = r && this.ledger.message(r.channel, ts)
    if (!m || m.thread_ts !== r.root_ts) throw Object.assign(new Error('no such reply in this request\'s thread'), { status: 404 })
    if (m.user !== r.author) throw Object.assign(new Error('only the requester\'s own reply can be read as their selection or acknowledgement'), { status: 409 })
    this.ledger.log(id, `${by} read the requester's reply “${short(m.text, 80)}” as ${as}`)
    if (as === 'selection') {
      if (r.state !== 'offered') throw Object.assign(new Error(`the request is ${r.state}, not waiting for a selection`), { status: 409 })
      return this.selectedUs(id, ts, `${by} confirmed the requester's reply`)
    }
    if (as === 'acknowledgement') {
      if (!['reported', 'changes-requested'].includes(r.state)) throw Object.assign(new Error(`the request is ${r.state}, no report to acknowledge`), { status: 409 })
      return this.receivedBy(id, ts, await this.name(m.user))
    }
    if (as === 'changes') { this.ledger.update(id, { state: 'changes-requested', changes_ref: ts }); return }
    throw Object.assign(new Error('as: selection | acknowledgement | changes'), { status: 400 })
  }

  async selectedUs(id, ts, how) {
    const r = this.ledger.request(id)
    if (r.state === 'candidate') { this.ledger.update(id, { selected_site: this.site, selection_ref: ts }); this.ledger.log(id, `selected this site (${how}); waiting for the owner's decision`); return }
    if (r.state !== 'offered') return
    if (r.approved_revision !== r.revision) { this.ledger.log(id, 'selected, but the request changed after the approval; decide again'); return }
    this.ledger.update(id, { state: 'selected', selected_site: this.site, selection_ref: ts })
    this.ledger.log(id, `the requester selected this site (${how})`)
    return this.begin(id)
  }

  // Approved and selected: say so in the thread, then submit the frozen text through local WFE.
  async begin(id) {
    const r = this.ledger.request(id)
    await this.send(`${id}:accepted`, id, 'accepted', r.root_ts, fmt.accepted(this.site, r.approved_workflow))
    this.ledger.update(id, { start_key: `${id}:accepted`, submission_key: `slack:${r.team}:${r.channel}:${r.root_ts}`, state: 'started' })
    return this.submit(id)
  }

  async submit(id) {
    const r = this.ledger.request(id)
    const text = submissionText(r, { mySite: this.site, owner: r.approved_by })
    try {
      const { submission: s } = await this.core.submit({ workflow: r.approved_workflow, key: r.submission_key, text, about: `guild request ${r.permalink ?? r.id}` })
      this.ledger.update(id, { receipt: s.receipt, run_ref: `${s.workspace}/${s.workflow}/${s.run}`, run_uid: s.uid, submit_error: null, state: 'running' })
      this.ledger.log(id, `${s.duplicate ? 'submission already known' : 'submitted'}: ${s.receipt} → ${s.workspace}/${s.workflow}/${s.run}`)
    } catch (e) {
      this.ledger.update(id, { submit_error: e.message })
      this.ledger.log(id, `submission not confirmed: ${e.message} (retried with the same key)`)
    }
  }

  async receivedBy(id, ts, who) {
    this.ledger.update(id, { state: 'received', ack_ref: ts, ack_by: who, ack_at: now() })
    this.ledger.log(id, `${who} acknowledged the report: received`)
    await this.unnotice(id, 'received')
  }

  // Outgoing: this site's requester posts a request.
  async postRequest({ text, to, by }) {
    if (!this.channel) throw Object.assign(new Error('no guild channel is set (Settings)'), { status: 409 })
    if (!text?.trim()) throw Object.assign(new Error('the request has no text'), { status: 400 })
    const dest = to ? cleanSite(to) : null
    const key = `out:${Date.now().toString(36)}:${Math.random().toString(36).slice(2, 8)}`
    const p = await this.send(key, null, 'request', null, fmt.request(this.site, dest, text.trim()), { by, body: text.trim(), to: dest })
    return p
  }

  async select(id, { site, by }) {
    const r = this.ledger.request(id)
    if (!r || r.direction !== 'out') throw Object.assign(new Error('no such outgoing request'), { status: 404 })
    if (r.selected_site) throw Object.assign(new Error(`${r.selected_site} is already selected`), { status: 409 })
    const s = cleanSite(site)
    await this.send(`${id}:selected`, id, 'selected', r.root_ts, fmt.selected(s))
    this.ledger.update(id, { selected_site: s, state: 'selected' })
    this.ledger.log(id, `${by} selected ${s}`)
    await this.unnotice(id, `selected ${s}`)
  }

  async acknowledge(id, { by, text }) {
    const r = this.ledger.request(id)
    if (!r || r.direction !== 'out') throw Object.assign(new Error('no such outgoing request'), { status: 404 })
    if (!['reported', 'changes-requested'].includes(r.state)) throw Object.assign(new Error(`the request is ${r.state}; no report to acknowledge`), { status: 409 })
    const p = await this.send(`${id}:received:${r.report_ts}`, id, 'received', r.root_ts, text?.trim() ? `Received — ${text.trim()}` : fmt.received(r.report_site))
    if (p.state !== 'sent') throw Object.assign(new Error('the acknowledgement is not confirmed as posted yet; it is retried'), { status: 202 })
    this.ledger.update(id, { state: 'received', ack_ref: p.ts, ack_by: by, ack_at: now() })
    this.ledger.log(id, `${by} acknowledged the report from ${r.report_site}`)
    await this.unnotice(id, 'acknowledged')
  }

  async requestChanges(id, { by, text }) {
    const r = this.ledger.request(id)
    if (!r || r.direction !== 'out' || !['reported', 'received'].includes(r.state)) throw Object.assign(new Error('no report to answer'), { status: 409 })
    const p = await this.send(`${id}:changes:${Date.now()}`, id, 'changes', r.root_ts, `Changes requested: ${text?.trim() || '(see below)'}`)
    this.ledger.update(id, { state: 'changes-requested', changes_ref: p.ts })
    this.ledger.log(id, `${by} asked for changes`)
  }

  // ---- posting, with a durable outbox ---------------------------------------------------------------
  async send(key, requestId, kind, threadTs, text, extra = {}) {
    let p = this.ledger.post(key)
    if (p?.state === 'sent') return p
    if (!p) {
      this.ledger.q('INSERT INTO posts(key, request_id, kind, channel, thread_ts, text, state, created, updated) VALUES(?,?,?,?,?,?,?,?,?)')
        .run(key, requestId, kind, this.channel, threadTs, text, 'pending', now(), now())
      if (kind === 'request') this.pendingRoots.set(key, extra)
    }
    return this.deliver(key)
  }
  pendingRoots = new Map()

  async deliver(key) {
    const p = this.ledger.post(key)
    this.ledger.q("UPDATE posts SET attempts=attempts+1, state='uncertain', updated=? WHERE key=?").run(now(), key)
    try {
      const j = await this.slack.call('chat.postMessage', { channel: p.channel, thread_ts: p.thread_ts ?? undefined, text: p.text, unfurl_links: false, unfurl_media: false, metadata: { event_type: 'agguild_post', event_payload: { key, kind: p.kind, site: this.site } } })
      return this.delivered(key, j.ts)
    } catch (e) {
      // A call that may have reached Slack stays 'uncertain' and is checked against the channel before a resend.
      const definite = e.slack && !['request_timeout', 'internal_error', 'fatal_error', 'service_unavailable'].includes(e.slack)
      this.ledger.q('UPDATE posts SET state=?, error=?, updated=? WHERE key=?').run(definite ? 'pending' : 'uncertain', e.message, now(), key)
      this.log(`post ${key}: ${e.message}`)
      return this.ledger.post(key)
    }
  }

  delivered(key, ts) {
    const p = this.ledger.post(key)
    this.ledger.q("UPDATE posts SET state='sent', ts=?, error=NULL, updated=? WHERE key=?").run(ts, now(), key)
    if (p.kind === 'request') {
      const extra = this.pendingRoots.get(key) ?? {}
      const body = extra.body ?? p.text.split('\n').slice(2).join('\n')
      const id = this.rid(p.channel, ts)
      if (!this.ledger.request(id)) {
        this.ledger.tx(() => {
          this.ledger.q(`INSERT INTO requests(id, direction, team, channel, root_ts, author, author_name, author_site, to_site, text, body, state, created, updated, approved_by)
            VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(id, 'out', this.me.team, p.channel, ts, this.me.user, extra.by ?? null, this.site, extra.to ?? (/^Request from \S+ to (\S+)/.exec(p.text)?.[1] ?? null), p.text, body, 'posted', now(), now(), extra.by ?? null)
          this.ledger.q('INSERT OR IGNORE INTO revisions(request_id, revision, text, at) VALUES(?,?,?,?)').run(id, 1, body, now())
          this.ledger.q('UPDATE posts SET request_id=? WHERE key=?').run(id, key)
        })
        this.ledger.log(id, `posted by ${extra.by ?? 'this site'}${extra.to ? ` to ${extra.to}` : ' (open)'}`)
        this.slack.call('chat.getPermalink', { channel: p.channel, message_ts: ts }).then(j => this.ledger.update(id, { permalink: j.permalink })).catch(() => {})
      }
      this.pendingRoots.delete(key)
    }
    if (p.kind === 'report' && p.request_id) {
      this.ledger.update(p.request_id, { state: 'reported', report_ts: ts })
      this.ledger.log(p.request_id, 'report delivered to the thread')
    }
    return this.ledger.post(key)
  }

  // A post of this site seen in the channel: binds an uncertain outbox row by its metadata key.
  ownPostSeen(m) {
    const key = m.metadata?.event_payload?.key
    if (!key) return
    const p = this.ledger.post(key)
    if (p && p.state !== 'sent') { this.delivered(key, m.ts); this.log(`post ${key} found in the channel`) }
  }

  // Before resending an uncertain post, look for it where it would be.
  async retryPosts() {
    for (const p of this.ledger.undelivered()) {
      if (Date.parse(p.updated) > Date.now() - 20_000) continue
      if (p.state === 'uncertain') {
        try {
          const msgs = p.thread_ts
            ? (await this.slack.call('conversations.replies', { channel: p.channel, ts: p.thread_ts, include_all_metadata: true, limit: 200 })).messages
            : (await this.slack.call('conversations.history', { channel: p.channel, oldest: String(Date.parse(p.created) / 1000 - 60), include_all_metadata: true, limit: 200 })).messages
          const found = msgs?.find(x => x.metadata?.event_payload?.key === p.key)
          if (found) { this.delivered(p.key, found.ts); this.log(`post ${p.key} was delivered (found in the channel)`); continue }
        } catch (e) { this.log(`checking post ${p.key}: ${e.message}`); continue }
      }
      await this.deliver(p.key)
    }
  }

  // ---- missed messages ------------------------------------------------------------------------------
  async reconcile() {
    if (!this.channel) return
    const last = this.ledger.get(`seen:${this.channel}`) ?? String(Date.now() / 1000 - 7 * 86400)
    const roots = await this.slack.all('conversations.history', { channel: this.channel, oldest: last, include_all_metadata: true }, 'messages')
    for (const m of roots.reverse()) this.ledger.storeEvent(`msg:${this.channel}:${m.ts}:${m.edited?.ts ?? ''}`, 'reconcile', { event: { ...m, type: 'message', channel: this.channel, ...(m.edited && this.ledger.message(this.channel, m.ts) ? { subtype: 'message_changed', message: m } : {}) } })
    for (const r of this.ledger.openRequests()) {
      const known = this.ledger.thread(r.channel, r.root_ts).at(-1)?.ts ?? r.root_ts
      const replies = await this.slack.all('conversations.replies', { channel: r.channel, ts: r.root_ts, oldest: known, include_all_metadata: true }, 'messages').catch(e => { this.log(`replies of ${r.id}: ${e.message}`); return [] })
      for (const m of replies) if (m.ts !== r.root_ts) this.ledger.storeEvent(`msg:${r.channel}:${m.ts}:`, 'reconcile', { event: { ...m, type: 'message', channel: r.channel } })
    }
    const newest = roots.reduce((a, m) => (Number(m.ts) > Number(a) ? m.ts : a), last)
    this.ledger.set(`seen:${this.channel}`, newest)
    await this.drain()
  }

  // ---- following runs -------------------------------------------------------------------------------
  async follow() {
    for (const r of this.ledger.openRequests()) {
      if (r.direction !== 'in') continue
      if (r.state === 'started' || (r.state === 'running' && !r.receipt)) { await this.submit(r.id); continue }
      if (r.state !== 'running') continue
      try {
        const s = (await this.core.submission(r.receipt)).submission
        const ref = `${s.workspace}/${s.workflow}/${s.run}`
        if (ref !== r.run_ref) this.ledger.update(r.id, { run_ref: ref })
        const d = await this.core.run(s.workspace, s.workflow, s.run)
        const state = d.record?.execution?.state
        const list = await this.core.runList(s.workspace).catch(() => [])
        const status = list.find?.(x => x.ref === `${s.workflow}/${s.run}`)?.status?.text ?? state
        if (status !== r.run_status) { this.ledger.update(r.id, { run_status: status, run_state: state }); this.ledger.log(r.id, `run: ${status}`) }
        if (TERMINAL_RUN.has(state)) await this.report(r.id, d, status)
      } catch (e) { this.log(`following ${r.id}: ${e.message}`) }
    }
  }

  async report(id, d, status) {
    const r = this.ledger.request(id)
    const rec = d.record
    const nodes = Array.isArray(rec.nodes) ? rec.nodes : Object.values(rec.nodes ?? {})
    const outcomes = nodes.filter(n => n.outcome?.text).map(n => n.outcome.text)
    const failures = nodes.filter(n => n.failure).map(n => typeof n.failure === 'string' ? n.failure : n.failure.text ?? n.failure.reason ?? JSON.stringify(n.failure))
    // A report file the run attached (guild-report.md or the first markdown artifact) is the findings when present.
    const [ws, wf, run] = r.run_ref.split('/')
    let findings = null
    const arts = [...(rec.artifacts ?? []), ...nodes.flatMap(n => n.outcome?.artifacts ?? [])].map(a => typeof a === 'string' ? a : a.path).filter(p => p && /\.(md|txt)$/i.test(p))
    const pick = arts.find(p => /guild-report|findings|report/i.test(p)) ?? arts[0]
    if (pick) {
      const res = await this.core.runFile(ws, wf, run, pick).catch(() => null)
      if (res?.ok) findings = (await res.text()).trim()
    }
    const ok = rec.execution?.state === 'completed'
    let body = findings ?? (ok ? outcomes.join('\n\n') : [...failures, ...outcomes].join('\n\n'))
    if (!body) body = ok ? '(the run completed without a written result)' : '(the run ended without a written reason)'
    if (body.length > 11_000) body = `${body.slice(0, 11_000)}\n…(cut here: the full text stays at ${this.site})`
    const outcome = ok ? 'done.' : `the run ended without a result (${status}).`
    this.ledger.update(id, { state: 'reporting', report_text: body, report_site: this.site, report_key: `${id}:report` })
    this.ledger.log(id, `run ${rec.execution?.state}: posting the report`)
    await this.send(`${id}:report`, id, 'report', r.root_ts, fmt.report(this.site, outcome, body))
  }

  // ---- notices (signaller → aghangout's お知らせ) -----------------------------------------------------
  pageUrl(id) { return new URL(`request/${encodeURIComponent(id)}`, this.config.get().publicUrl ?? 'http://localhost/').toString() }
  async noticeDecision(id, title) {
    const r = this.ledger.request(id)
    await this.notify(id, title ?? `Guild request from ${r.author_name ?? r.author}: ${short(r.body, 60)} — accept or pass?`)
  }
  noticeOwn(id, title) { return this.notify(id, title) }
  async notify(id, title) {
    const nid = `agguild:${id.replaceAll(':', '-')}`
    try {
      await this.core.notice({ id: nid, title, link: this.pageUrl(id), from: 'agguild', by: 'agguild' })
      this.ledger.update(id, { notice_id: nid, notice_state: 'active' })
    } catch (e) { this.ledger.update(id, { notice_id: nid, notice_state: `not posted: ${e.message}` }); this.log(`notice ${nid}: ${e.message}`) }
  }
  async unnotice(id, reason) {
    const r = this.ledger.request(id)
    if (!r?.notice_id || r.notice_state !== 'active') return
    try { await this.core.withdraw(r.notice_id, reason); this.ledger.update(id, { notice_state: 'withdrawn' }) }
    catch (e) { this.log(`withdraw ${r.notice_id}: ${e.message}`) }
  }
}
