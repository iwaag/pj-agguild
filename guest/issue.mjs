#!/usr/bin/env node
// Issue one guest's private file (guide/guest-admin.md). Run by the site's administrator on their own machine.
//   node guest/issue.mjs --guest <name> --channel <C…> [--to <site>[,<site>…]] [--out <file>] [--commit <sha>]
//                        [--service <guild service URL>] [--force] [--preview]
// The guest bot's token is read from protected input (a hidden prompt, or standard input when piped); it is never
// an argument and never printed. The tool checks the token's bot identity, workspace, scopes and that it can read
// the private channel's history, and writes guild-guest.md outside any Git checkout, readable by you only. No site
// registers anything: inviting a site's bot to the guest's private channel is what lets the guest ask that site.
//   --to       the sites the guest may ask, the first being the default (default: the local guild service's site)
//   --out      default ~/guild-guests/<guest>/guild-guest.md
//   --commit   the public revision whose guide and client the file links (default: the public repository's head)
//   --preview  do not require that revision's guide and client to be public yet (a trial before publication)
import { readFileSync, writeFileSync, mkdirSync, existsSync, chmodSync } from 'node:fs'
import { join, dirname, resolve } from 'node:path'
import { homedir } from 'node:os'
import { execFileSync } from 'node:child_process'
import { createInterface } from 'node:readline'

const args = process.argv.slice(2)
const opt = k => { const i = args.indexOf(`--${k}`); return i >= 0 ? args[i + 1] : null }
const flag = k => args.includes(`--${k}`)
const die = msg => { console.error(msg); process.exit(1) }
const REPO = (opt('repo') ?? 'https://github.com/iwaag/pj-agguild').replace(/\.git$/, '').replace(/\/$/, '')
const NEEDED = ['chat:write', 'groups:history', 'files:read', 'files:write']

const guest = (opt('guest') ?? '').toLowerCase(), channel = opt('channel') ?? ''
if (!/^[a-z0-9][a-z0-9._-]{0,63}$/.test(guest) || !/^[CG][A-Z0-9]+$/.test(channel))
  die('usage: node guest/issue.mjs --guest <name: lowercase letters, digits, . _ -> --channel <private channel ID C…> [--to <site>[,<site>…]] [--out <file>] [--commit <sha>] [--service <url>] [--force] [--preview]')

async function secret(prompt) {
  if (!process.stdin.isTTY) { let s = ''; for await (const c of process.stdin) s += c; return s.trim() }
  return new Promise(ok => {
    const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: true })
    rl._writeToOutput = s => { if (s.includes(prompt)) process.stdout.write(prompt) } // nothing typed is echoed
    rl.question(prompt, v => { rl.close(); process.stdout.write('\n'); ok(v.trim()) })
  })
}

const token = await secret('Guest bot token (xoxb-…, not shown): ')
if (!/^xoxb-[A-Za-z0-9-]{20,}$/.test(token)) die('that is not a bot token (xoxb-…): use the Bot User OAuth Token of the guest\'s app')
const redact = s => String(s).replaceAll(token, '<bot_token>')
let scopes = null
async function slack(method, params = {}) {
  const r = await fetch(`https://slack.com/api/${method}`, { method: 'POST', body: new URLSearchParams(params), headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(30_000) })
  scopes = r.headers.get('x-oauth-scopes')?.split(',').map(s => s.trim()) ?? scopes
  return r.json()
}

// 1. Identity, workspace and scopes.
const me = await slack('auth.test')
if (!me.ok) die(`Slack does not accept the token: ${me.error}`)
if (!me.bot_id) die('the token is not a bot\'s: a guest gets the bot token of its own app')
const missing = NEEDED.filter(s => !(scopes ?? []).includes(s)), extra = (scopes ?? []).filter(s => !NEEDED.includes(s))
if (scopes && missing.length) die(`the guest app lacks ${missing.join(', ')}: create it from slack/guest-manifest.template.yaml and reinstall it`)
console.log(`bot: ${me.user} (${me.user_id}, ${me.bot_id}) in workspace ${me.team} (${me.team_id})`)
console.log(`scopes: ${(scopes ?? ['(not reported)']).join(', ')}${extra.length ? `\n  note: more than a guest needs (${extra.join(', ')}); the guest manifest has only ${NEEDED.join(', ')}` : ''}`)

// 2. The private channel, read with the guest's own token.
const hist = await slack('conversations.history', { channel, limit: '1' })
if (!hist.ok) die(`the guest bot cannot read ${channel}: ${hist.error}${['channel_not_found', 'not_in_channel'].includes(hist.error) ? ' — invite it to its private channel (/invite @' + me.user + ')' : ''}`)
console.log(`channel ${channel}: the guest bot reads its history`)

// 3. The sites the guest may ask (their bots must be invited to the channel; the guest's bot cannot list members).
const service = (opt('service') ?? 'http://localhost:8796/').replace(/\/?$/, '/')
const health = await fetch(new URL('health', service), { signal: AbortSignal.timeout(5000) }).then(r => r.ok ? r.json() : null).catch(() => null)
const to = (opt('to') ?? health?.site ?? '').split(',').map(x => x.trim().toLowerCase()).filter(Boolean)
if (!to.length) die(`give --to <site>[,<site>…] (no guild service answered at ${service})`)
if (to.some(x => !/^[a-z0-9][a-z0-9._-]{0,63}$/.test(x))) die('--to: site names (letters, digits, . _ -), separated by commas')
if (health?.team && health.team !== me.team_id) die(`the guild service at ${service} is in workspace ${health.team}, the guest bot in ${me.team_id}`)
if (health && to.includes(health.site)) {
  const seen = (health.guestChannels ?? []).some(c => c.id === channel)
  console.log(`${health.site}: ${seen ? 'its bot is in the channel' : `its bot is NOT in ${channel} yet — invite @${health.botName ?? 'its bot'} there`}`)
}
console.log(`the guest may ask: ${to.join(', ')} (default ${to[0]}). Each site's bot must be in the channel.`)

// 4. The public revision the file links.
let commit = opt('commit')
if (!commit) {
  try { commit = execFileSync('git', ['ls-remote', `${REPO}.git`, 'HEAD'], { encoding: 'utf8' }).split(/\s/)[0] } catch (e) { die(`cannot read ${REPO}'s head (${e.message.split('\n')[0]}): give --commit <sha>`) }
}
if (!/^[0-9a-f]{7,40}$/.test(commit ?? '')) die('--commit: a commit hash of the public repository')
const raw = p => `${REPO.replace('https://github.com/', 'https://raw.githubusercontent.com/')}/${commit}/${p}`
for (const p of ['guide/guest.md', 'guest/guild_guest.py']) {
  const ok = await fetch(raw(p), { signal: AbortSignal.timeout(15_000) }).then(r => r.ok).catch(() => false)
  if (!ok && !flag('preview')) die(`${raw(p)} is not public: publish first, or give the --commit that has it (--preview skips this check for a trial)`)
  console.log(`${ok ? 'public' : 'NOT public yet (preview)'}: ${raw(p)}`)
}

// 5. The private file, outside any checkout.
const out = resolve(opt('out') ?? join(homedir(), 'guild-guests', guest, 'guild-guest.md'))
for (let d = dirname(out); ; d = dirname(d)) {
  if (existsSync(join(d, '.git'))) die(`${out} is inside the Git checkout ${d}: the private file must stay outside every repository`)
  if (d === dirname(d)) break
}
if (existsSync(out) && !flag('force')) die(`${out} exists: --force replaces it (after a token replacement)`)
const here = dirname(new URL(import.meta.url).pathname)
const text = readFileSync(join(here, 'guild-guest.template.md'), 'utf8')
  .replace('https://github.com/iwaag/pj-agguild', REPO).replace('<release-commit>', commit).replace('<guest>', guest).replace('<workspace-id>', me.team_id)
  .replace('<private-channel-id>', channel).replace('["<site>"]', JSON.stringify(to)).replace('<guest-bot-token>', token)
if (/<[a-z-]+>/.test(redact(text).replace('<bot_token>', ''))) die('the template has a placeholder this tool does not know')
mkdirSync(dirname(out), { recursive: true, mode: 0o700 })
writeFileSync(out, text, { mode: 0o600 })
chmodSync(out, 0o600)
console.log(`\nwrote ${out} (readable by you only). Hand this one file to the guest privately; it holds the token.`)
console.log(`guide: ${REPO}/blob/${commit}/guide/guest.md`)
