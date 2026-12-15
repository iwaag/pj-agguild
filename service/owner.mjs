#!/usr/bin/env node
// The site's owner binding (host-local configuration; a guild post can never register an owner).
//   node service/owner.mjs show
//   node service/owner.mjs set --team T… --user U… [--person <name>]
//   node service/owner.mjs remove
// The binding is AGDEV_SERVICE_DATA/owner.json; the running service reads it on its next check (no restart).
// The data folder: --data <dir>, else AGDEV_SERVICE_DATA, else the one `agdev core services` reports for agguild/guild.
import { readFileSync, writeFileSync, renameSync, unlinkSync, appendFileSync, existsSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { execFileSync } from 'node:child_process'

const args = process.argv.slice(2)
const verb = args[0]
const opt = k => { const i = args.indexOf(`--${k}`); return i > 0 ? args[i + 1] : null }
// The installed `agdev` (agdev_core_redesign p6): --agdev <path>, else AGDEV_BIN, else PATH; built-ins take `core` first.
const agdev = () => opt('agdev') ?? process.env.AGDEV_BIN ?? 'agdev'

function dataDir() {
  if (opt('data')) return opt('data')
  if (process.env.AGDEV_SERVICE_DATA) return process.env.AGDEV_SERVICE_DATA
  try {
    const j = JSON.parse(execFileSync(agdev(), ['core', 'services', '--project', 'agguild', '--json'], { encoding: 'utf8' }))
    const s = j.services?.find(x => x.service === 'guild')
    if (s?.paths?.log) return join(dirname(s.paths.log), 'data')
  } catch (e) { console.error(`agdev core services: ${e.message.split('\n')[0]}`) }
  console.error('Cannot find the guild service data folder: give --data <dir> (…/agguild/guild/data).')
  process.exit(2)
}

const dir = dataDir()
const file = join(dir, 'owner.json')
const read = () => { try { return JSON.parse(readFileSync(file, 'utf8')) } catch { return null } }
const journal = what => appendFileSync(join(dir, 'owner-journal.jsonl'), `${JSON.stringify({ at: new Date().toISOString(), ...what })}\n`)

if (verb === 'show' || !verb) {
  const b = read()
  console.log(b ? `owner: Slack member ${b.user} in workspace ${b.team} → WFE person ${b.person} (since ${b.since})` : 'no owner binding: the owner decides on the site\'s own page only')
} else if (verb === 'set') {
  const team = opt('team'), user = opt('user')
  if (!/^T[A-Z0-9]+$/.test(team ?? '') || !/^[UW][A-Z0-9]+$/.test(user ?? '')) { console.error('usage: set --team T… --user U… [--person <name>] (Slack IDs: the workspace and the owner\'s member ID)'); process.exit(2) }
  let person = opt('person')
  if (!person) {
    try { person = JSON.parse(execFileSync(agdev(), ['core', 'services', '--project', 'agguild', '--json'], { encoding: 'utf8' })).person ?? null } catch { /* below */ }
  }
  if (!person) { console.error('give --person <the WFE person this installation serves>'); process.exit(2) }
  const before = read()
  const b = { team, user, person, since: new Date().toISOString() }
  writeFileSync(`${file}.tmp`, JSON.stringify(b, null, 1))
  renameSync(`${file}.tmp`, file)
  journal({ op: before ? 'replace' : 'set', binding: b, before })
  console.log(`${before ? 'replaced' : 'set'}: Slack member ${user} in ${team} → ${person}. Commands posted from now on count; earlier ones never do.`)
} else if (verb === 'remove') {
  const before = read()
  if (existsSync(file)) unlinkSync(file)
  journal({ op: 'remove', before })
  console.log(before ? `removed (was ${before.user} → ${before.person}); the site's own page still decides` : 'there was no binding')
} else { console.error('usage: owner.mjs show | set --team T… --user U… [--person <name>] | remove   [--data <dir>]'); process.exit(2) }
