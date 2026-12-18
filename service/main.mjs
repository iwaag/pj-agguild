// agguild's guild service: one Slack app per site in the shared guild channel (Socket Mode, outbound only),
// a local ledger, a local decision page, notices through signaller and runs through local WFE.
// Environment: SLACK_APP_TOKEN, SLACK_BOT_TOKEN (service secrets), AGDEV_SERVICE_DATA, AGDEV_SERVICE_PORT, AGDEV_CORE_URL.
import { hostname } from 'node:os'
import { Ledger } from './ledger.mjs'
import { Config } from './config.mjs'
import { Slack } from './slack.mjs'
import { Core } from './core.mjs'
import { Engine } from './engine.mjs'
import { serve } from './web.mjs'
import { Coverage } from './coverage.mjs'
import { statSync } from 'node:fs'
import { join } from 'node:path'

const log = (...a) => console.log(new Date().toISOString(), ...a)
const env = k => { const v = process.env[k]; if (!v) { log(`${k} is not set`); process.exit(2) } return v }

const data = env('AGDEV_SERVICE_DATA')
const port = Number(process.env.AGDEV_SERVICE_PORT || 8796)
const coreUrl = process.env.AGDEV_CORE_URL || 'http://localhost:8098/'
const ledger = new Ledger(data)
const config = new Config(data)
const slack = new Slack({ botToken: env('SLACK_BOT_TOKEN'), appToken: env('SLACK_APP_TOKEN'), log })
const core = new Core({ coreUrl, log })
const engine = new Engine({ ledger, slack, core, config, log, dataDir: data })
const coverage = new Coverage({ ledger, engine, config, log })
slack.onCount = (purpose, method, variant) => ledger.countCall(purpose, method, variant) // guild-reopen p2: kept across restarts

const status = () => ({ socket: engine.state.socket, detail: engine.state.detail, site: config.get().site, channel: config.get().channel, team: engine.me.team, bot: engine.me.user, botName: engine.me.name, intake: config.get().intake, guestChannels: [...engine.guestChannels].map(([id, name]) => ({ id, name })), owner: engine.owner() ? { user: engine.owner().user, since: engine.owner().since } : null, undelivered: ledger.undelivered().length })
serve({ port, engine, ledger, config, core, log, status, dataDir: data, coverage })

// The page's own address, as people open it (the service directory knows the node's name).
const findUrl = async () => {
  // B3: links in notices and posts use, in this order, the address set on the settings page, AGGUILD_PUBLIC_URL
  // (e.g. http://<public_host>:8796/), the address the core's service directory reports, and the machine's host name
  // (which other computers often cannot resolve).
  const set = (config.get().baseUrl || process.env.AGGUILD_PUBLIC_URL || '').trim()
  const u = set ? (set.endsWith('/') ? set : set + '/') : await core.serviceUrl('agguild', process.env.AGDEV_SERVICE_NAME || 'guild').catch(() => null)
  const url = u ?? `http://${hostname()}:${port}/`
  if (url !== config.get().publicUrl) { config.save({ publicUrl: url }); log(`page address: ${url}`) }
}

const every = (ms, what, fn) => { const tick = async () => { try { await slack.as(what, fn) } catch (e) { log(`${what}: ${e.message}`) } setTimeout(tick, ms) }; setTimeout(tick, ms) }

// Coverage (guild-reopen p1, for p2): every interval in which a socket event may have been missed is kept — a stop
// (clean or not, from the last heartbeat) and every disconnection. The page shows them with the targeted recovery.
let startGaps = []
{
  const alive = ledger.get('alive'), clean = ledger.get('clean_stop')
  startGaps = ledger.closeGap(alive ?? undefined)
  if (alive) { ledger.openGap(clean && clean >= alive ? 'stopped' : 'unclean stop', clean && clean >= alive ? clean : alive, clean && clean >= alive ? 'the service was stopped' : 'the service ended without a clean stop (from its last heartbeat)'); ledger.set('clean_stop', '') }
  else ledger.openGap('tracking started', new Date().toISOString(), 'coverage is recorded from this start on; earlier intervals are not known')
  ledger.set('alive', new Date().toISOString())
  setInterval(() => ledger.set('alive', new Date().toISOString()), 60_000).unref()
  for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => { try { ledger.set('clean_stop', new Date().toISOString()) } finally { process.exit(0) } })
}

for (;;) {
  try { await engine.start(); break }
  catch (e) { engine.state = { socket: 'error', detail: e.message }; log(`start: ${e.message}`); await new Promise(r => setTimeout(r, 30_000)) }
}
await engine.refreshGuestChannels().catch(e => log(`guest channels: ${e.message}`))
log(`Slack: ${engine.me.teamName} as <@${engine.me.user}>; site ${config.get().site ?? '(not set)'}; channel ${config.get().channel ?? '(not set)'}`)
await findUrl()
// guild-reopen p2: recovery records for the gaps (connection facts) and evidence-driven work only: local events first,
// then threads already queued, then a trusted source's new observations. No completed thread is read because of a start.
coverage.start()
coverage.gapEnded(startGaps)
await slack.as('startup', () => engine.drain()) // deliveries stored before a restart
await slack.as('startup', () => engine.fetchThreads()) // follow-up recovery already queued (never all terminal threads)
try { coverage.consume() } catch (e) { log(`feed: ${e.message}`) }
try { const m = engine.migrationPreview(); if (m.candidates?.length) log(`follow-up rollout preview: ${m.candidates.length} locally kept repl(ies) to check (page: Coverage)`) } catch (e) { log(`follow-up preview: ${e.message}`) }

slack.connect({
  onEnvelope: env => slack.as('live', () => engine.envelope(env)),
  onState: (s, detail) => {
    engine.state.socket = s; engine.state.detail = detail
    log(`socket: ${s} ${detail}`)
    if (s === 'connected') {
      // a reconnect ends only the connection gap; its recovery record stays until evidence covers it
      try { coverage.gapEnded(ledger.closeGap()); coverage.consume() } catch (e) { log(`coverage: ${e.message}`) }
      slack.as('reconnect', () => engine.reconcile()).catch(e => log(`reconcile: ${e.message}`))
    }
    else ledger.openGap('disconnected', new Date().toISOString(), `${s}${detail ? `: ${detail}` : ''}`)
  },
})

every(30_000, 'follow runs', () => engine.follow())
every(30_000, 'posts', () => engine.retryPosts())
every(30_000, 'questions', () => engine.questions())
every(60_000, 'prompts', () => engine.prompts())
every(90_000, 'files', () => engine.fetchFiles())
every(10 * 60_000, 'reconcile', () => engine.reconcile())
every(60_000, 'retries', async () => { await engine.drain(); await engine.fetchThreads() }) // local unless a thread is queued
every(15 * 60_000, 'address', findUrl)
// guild-reopen p2 feed (opt-in): republish this site's feed each minute (its `published` time is what a consumer's
// coverage reaches), and read a trusted source's files when they change (local files; no Slack call unless an
// observation names a thread this site's own evidence lacks).
const feedMtimes = new Map()
setInterval(() => {
  try {
    const f = config.get().feed
    if (!f || f.enabled === false) return
    if (f.export && engine.state.socket === 'connected') coverage.exportFeed()
    let changed = false
    for (const src of f.sources ?? []) for (const ch of src.channels ?? []) {
      const file = join(src.dir, `${src.team}-${ch}.json`)
      let m = null
      try { m = statSync(file).mtimeMs } catch { m = -1 }
      if (feedMtimes.get(file) !== m) { feedMtimes.set(file, m); changed = true }
    }
    if (changed) slack.as('thread:source', () => coverage.consume())
  } catch (e) { log(`feed: ${e.message}`) }
}, 60_000).unref()
// ensure_notification p3: notices follow the ledger's facts, also after a restart (withdrawals only; see reconcileNotices)
const repairNotices = async () => { const r = await engine.reconcileNotices({ apply: true }); for (const d of r.applied) if (d.result && d.result !== 'recorded') log(`notice ${d.notice}: ${d.change} → ${d.result}`) }
setTimeout(() => repairNotices().catch(e => log(`notice repair: ${e.message}`)), 20_000)
every(15 * 60_000, 'notice repair', repairNotices)
