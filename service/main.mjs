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

const status = () => ({ socket: engine.state.socket, detail: engine.state.detail, site: config.get().site, channel: config.get().channel, team: engine.me.team, bot: engine.me.user, botName: engine.me.name, intake: config.get().intake, guestChannels: [...engine.guestChannels].map(([id, name]) => ({ id, name })), owner: engine.owner() ? { user: engine.owner().user, since: engine.owner().since } : null, undelivered: ledger.undelivered().length })
serve({ port, engine, ledger, config, core, log, status, dataDir: data })

// The page's own address, as people open it (the service directory knows the node's name).
const findUrl = async () => {
  const u = await core.serviceUrl('agguild', process.env.AGDEV_SERVICE_NAME || 'guild').catch(() => null)
  const url = u ?? `http://${hostname()}:${port}/`
  if (url !== config.get().publicUrl) { config.save({ publicUrl: url }); log(`page address: ${url}`) }
}

const every = (ms, what, fn) => { const tick = async () => { try { await fn() } catch (e) { log(`${what}: ${e.message}`) } setTimeout(tick, ms) }; setTimeout(tick, ms) }

for (;;) {
  try { await engine.start(); break }
  catch (e) { engine.state = { socket: 'error', detail: e.message }; log(`start: ${e.message}`); await new Promise(r => setTimeout(r, 30_000)) }
}
await engine.refreshGuestChannels().catch(e => log(`guest channels: ${e.message}`))
log(`Slack: ${engine.me.teamName} as <@${engine.me.user}>; site ${config.get().site ?? '(not set)'}; channel ${config.get().channel ?? '(not set)'}`)
await findUrl()
await engine.drain() // deliveries stored before a restart

slack.connect({
  onEnvelope: env => engine.envelope(env),
  onState: (s, detail) => {
    engine.state.socket = s; engine.state.detail = detail
    log(`socket: ${s} ${detail}`)
    if (s === 'connected') engine.reconcile().catch(e => log(`reconcile: ${e.message}`))
  },
})

every(30_000, 'follow runs', () => engine.follow())
every(30_000, 'posts', () => engine.retryPosts())
every(30_000, 'questions', () => engine.questions())
every(60_000, 'prompts', () => engine.prompts())
every(90_000, 'files', () => engine.fetchFiles())
every(10 * 60_000, 'reconcile', () => engine.reconcile())
every(15 * 60_000, 'address', findUrl)
// ensure_notification p3: notices follow the ledger's facts, also after a restart (withdrawals only; see reconcileNotices)
const repairNotices = async () => { const r = await engine.reconcileNotices({ apply: true }); for (const d of r.applied) if (d.result && d.result !== 'recorded') log(`notice ${d.notice}: ${d.change} → ${d.result}`) }
setTimeout(() => repairNotices().catch(e => log(`notice repair: ${e.message}`)), 20_000)
every(15 * 60_000, 'notice repair', repairNotices)
