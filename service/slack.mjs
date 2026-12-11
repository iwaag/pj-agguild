// Slack: the Web API (form-encoded calls with the bot token) and a Socket Mode connection (the app token).
// No SDK: Node's fetch and WebSocket are enough, so the service starts from a plain checkout.

const API = 'https://slack.com/api/'
const sleep = ms => new Promise(r => setTimeout(r, ms))

export class SlackError extends Error {
  constructor(method, error, detail) { super(`${method}: ${error}${detail ? ` (${detail})` : ''}`); this.slack = error }
}

export class Slack {
  constructor({ botToken, appToken, log }) { this.botToken = botToken; this.appToken = appToken; this.log = log }

  async call(method, args = {}, { token = this.botToken, timeoutMs = 20_000 } = {}) {
    const body = new URLSearchParams()
    for (const [k, v] of Object.entries(args)) if (v !== undefined && v !== null) body.set(k, typeof v === 'object' ? JSON.stringify(v) : String(v))
    for (let attempt = 0; ; attempt++) {
      const r = await fetch(API + method, {
        method: 'POST', body, signal: AbortSignal.timeout(timeoutMs),
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/x-www-form-urlencoded' },
      })
      if (r.status === 429 && attempt < 5) { await sleep((Number(r.headers.get('retry-after')) || 5) * 1000); continue }
      const j = await r.json().catch(() => ({ ok: false, error: `http ${r.status}` }))
      if (!j.ok) throw new SlackError(method, j.error ?? `http ${r.status}`, j.needed ? `needs ${j.needed}` : '')
      return j
    }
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
