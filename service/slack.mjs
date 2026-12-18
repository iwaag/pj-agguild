// Slack: the Web API (form-encoded calls with the bot token) and a Socket Mode connection (the app token).
// No SDK: Node's fetch and WebSocket are enough, so the service starts from a plain checkout.

import { AsyncLocalStorage } from 'node:async_hooks'

const API = 'https://slack.com/api/'
const sleep = ms => new Promise(r => setTimeout(r, ms))

export class SlackError extends Error {
  constructor(method, error, detail, retryAfter = null) { super(`${method}: ${error}${detail ? ` (${detail})` : ''}`); this.slack = error; this.retryAfter = retryAfter }
}

export class Slack {
  constructor({ botToken, appToken, log }) { this.botToken = botToken; this.appToken = appToken; this.log = log }

  // Call counters by purpose (guild-reopen p1): what each kind of traffic costs — live events, active work, history
  // cursors, thread reads by reason, recovery — with retries and pages counted apart. In memory since the start.
  ctx = new AsyncLocalStorage()
  counts = new Map()
  since = new Date().toISOString()
  // guild-reopen p2: onCount(purpose, method, variant) persists them (main.mjs: the ledger's `calls`); a gate(purpose,
  // method) set by the caller may refuse an attempt before it is sent (an audit's hard budget counts every attempt).
  onCount = null
  as(purpose, fn) { return this.ctx.run(purpose, fn) }
  count(what, purpose, method, variant) {
    this.counts.set(what, (this.counts.get(what) ?? 0) + 1)
    try { this.onCount?.(purpose, method, variant) } catch { /* counting never fails a call */ }
  }
  calls() { return { since: this.since, counts: Object.fromEntries([...this.counts].sort()) } }

  // retry: false hands a 429 back at once (SlackError with retryAfter), so a queued read keeps its place and waits.
  // gate: called before every attempt (first, page or retry); it throws to stop the call before it is sent.
  async call(method, args = {}, { token = this.botToken, timeoutMs = 20_000, purpose, retry = true, gate = null } = {}) {
    const why = purpose ?? this.ctx.getStore() ?? 'other'
    const body = new URLSearchParams()
    for (const [k, v] of Object.entries(args)) if (v !== undefined && v !== null) body.set(k, typeof v === 'object' ? JSON.stringify(v) : String(v))
    for (let attempt = 0; ; attempt++) {
      const variant = attempt ? 'retry' : args.cursor ? 'page' : 'first'
      gate?.(why, method, variant)
      this.count(`${why} ${method}${attempt ? ' (retry)' : args.cursor ? ' (page)' : ''}`, why, method, variant)
      const r = await fetch(API + method, {
        method: 'POST', body, signal: AbortSignal.timeout(timeoutMs),
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/x-www-form-urlencoded' },
      })
      const after = Number(r.headers.get('retry-after')) || 5
      if (r.status === 429 && retry && attempt < 5) { await sleep(after * 1000); continue }
      const j = await r.json().catch(() => ({ ok: false, error: r.status === 429 ? 'ratelimited' : `http ${r.status}` }))
      if (!j.ok) throw new SlackError(method, j.error ?? `http ${r.status}`, j.needed ? `needs ${j.needed}` : '', r.status === 429 ? after : null)
      return j
    }
  }

  // Files (files:write): reserve an upload, send the bytes; the file is shared later by complete().
  async upload(bytes, filename) {
    const u = await this.call('files.getUploadURLExternal', { filename, length: bytes.length })
    const r = await fetch(u.upload_url, { method: 'POST', body: bytes, signal: AbortSignal.timeout(300_000), headers: { 'content-type': 'application/octet-stream' } })
    if (!r.ok) throw new SlackError('upload', `http ${r.status}`)
    return u.file_id
  }
  complete(files, channel, threadTs, comment) {
    return this.call('files.completeUploadExternal', { files, channel_id: channel, thread_ts: threadTs, initial_comment: comment })
  }
  // A file another site shared (files:read), with this site's own bot credentials.
  async download(fileId) {
    const f = (await this.call('files.info', { file: fileId })).file
    const url = f.url_private_download ?? f.url_private
    if (!url) throw new SlackError('files.info', 'no download URL', f.mode)
    const r = await fetch(url, { headers: { authorization: `Bearer ${this.botToken}` }, signal: AbortSignal.timeout(300_000) })
    if (!r.ok) throw new SlackError('download', `http ${r.status}`)
    if ((r.headers.get('content-type') ?? '').startsWith('text/html') && !/\.html?$/i.test(f.name ?? '')) throw new SlackError('download', 'got a sign-in page instead of the file (files:read missing?)')
    return { file: f, bytes: Buffer.from(await r.arrayBuffer()) }
  }

  // Every page of a cursor-paginated read.
  async all(method, args, key) {
    const out = []
    let cursor
    do {
      const j = await this.call(method, { ...args, limit: 200, cursor })
      out.push(...(j[key] ?? []))
      cursor = j.response_metadata?.next_cursor || undefined
    } while (cursor)
    return out
  }

  // Socket Mode. onEnvelope(envelope) must store the event durably and resolve before the ack is sent.
  connect({ onEnvelope, onState }) {
    let stopped = false
    let backoff = 1000
    const run = async () => {
      while (!stopped) {
        let url
        try { url = (await this.call('apps.connections.open', {}, { token: this.appToken })).url }
        catch (e) { onState('error', `apps.connections.open: ${e.message}`); await sleep(backoff); backoff = Math.min(backoff * 2, 60_000); continue }
        await new Promise(resolve => {
          const ws = new WebSocket(url)
          // Slack keeps the socket alive with WebSocket pings (answered by the runtime, never seen here), so silence
          // means nothing; a long one only prompts a fresh connection (missed messages are reconciled after it).
          let alive = Date.now()
          const watchdog = setInterval(() => { if (Date.now() - alive > 60 * 60_000) { this.log('socket: silent for an hour, reconnecting'); alive = Date.now(); ws.close() } }, 60_000)
          ws.addEventListener('message', async m => {
            alive = Date.now()
            let msg
            try { msg = JSON.parse(String(m.data)) } catch { return }
            if (msg.type === 'hello') { backoff = 1000; onState('connected', `connections: ${msg.num_connections ?? '?'}`); return }
            if (msg.type === 'disconnect') { this.log(`socket: disconnect (${msg.reason})`); ws.close(); return }
            if (!msg.envelope_id) return
            try { await onEnvelope(msg); ws.send(JSON.stringify({ envelope_id: msg.envelope_id })) }
            catch (e) { this.log(`socket: envelope not stored, not acknowledged: ${e.message}`) }
          })
          ws.addEventListener('close', () => { clearInterval(watchdog); onState('reconnecting', ''); resolve() })
          ws.addEventListener('error', e => this.log(`socket: error ${e.message ?? ''}`))
        })
        if (!stopped) await sleep(backoff)
      }
    }
    run()
    return () => { stopped = true }
  }
}
