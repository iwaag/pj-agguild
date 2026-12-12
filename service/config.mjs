// The site's own settings, kept in AGDEV_SERVICE_DATA/config.json and changed on the Settings page.
import { readFileSync, writeFileSync, renameSync } from 'node:fs'
import { join } from 'node:path'

// intake: the workflow an accepted request is submitted to (ponderer/guild-intake), which may ask any workflow of this
// site that takes requests or propose a new project (created only after the owner's second approval).
// guests: bindings of use-only guests (guide/guest-admin.md), each {name, team, channel, channelName, bot, botId,
// enabled, added}: one private channel and one Slack bot identity per guest. The regular guild channel stays `channel`.
const DEFAULTS = { site: null, channel: null, channelName: null, intake: null, publicUrl: null, guests: [] }
const NAME = /^[a-z0-9][a-z0-9._-]{0,63}$/
const bad = (status, msg) => Object.assign(new Error(msg), { status })

export class Config {
  constructor(dir) { this.file = join(dir, 'config.json'); this.data = { ...DEFAULTS }; try { Object.assign(this.data, JSON.parse(readFileSync(this.file, 'utf8'))) } catch { /* first start */ } }
  get() { return this.data }
  save(patch) {
    if (patch.channel && this.guests().some(g => g.channel === patch.channel)) throw bad(409, `channel ${patch.channel} is the private channel of guest ${this.guests().find(g => g.channel === patch.channel).name}; it cannot be the guild channel`)
    Object.assign(this.data, patch)
    writeFileSync(`${this.file}.tmp`, JSON.stringify(this.data, null, 1))
    renameSync(`${this.file}.tmp`, this.file)
  }

  guests() { return this.data.guests ?? [] }
  // The binding of a channel: the enabled one, or with any: true also a disabled one (its threads are still its own).
  guest(channel, { any = false } = {}) { return this.guests().find(g => g.channel === channel && (any || g.enabled !== false)) ?? null }
  // One name, one channel and one bot identity per guest; never the regular guild channel, never another workspace.
  addGuest({ name, team, channel, channelName = null, bot, botId = null }, { myTeam = null } = {}) {
    if (!NAME.test(name ?? '')) throw bad(400, 'guest name: lowercase letters, digits, . _ -')
    if (!/^[CG][A-Z0-9]+$/.test(channel ?? '')) throw bad(400, 'channel: the private channel\'s ID (C… or G…)')
    if (!/^[UW][A-Z0-9]+$/.test(bot ?? '')) throw bad(400, 'bot: the guest bot\'s user ID (U…)')
    if (!/^T[A-Z0-9]+$/.test(team ?? '') || (myTeam && team !== myTeam)) throw bad(409, `workspace ${team} is not this site's workspace${myTeam ? ` (${myTeam})` : ''}`)
    if (name === this.data.site) throw bad(409, `${name} is this site's own name`)
    if (channel === this.data.channel) throw bad(409, 'that is the regular guild channel; a guest needs a private channel of its own')
    for (const g of this.guests()) {
      if (g.name === name) throw bad(409, `a guest named ${name} is already registered (remove it first to change it)`)
      if (g.channel === channel) throw bad(409, `channel ${channel} already belongs to guest ${g.name}`)
      if (g.bot === bot) throw bad(409, `bot ${bot} is already guest ${g.name}'s identity`)
    }
    const g = { name, team, channel, channelName, bot, botId, enabled: true, added: new Date().toISOString() }
    this.save({ guests: [...this.guests(), g] })
    return g
  }
  setGuest(name, patch) {
    if (!this.guests().some(g => g.name === name)) throw bad(404, `no guest named ${name}`)
    this.save({ guests: this.guests().map(g => g.name === name ? { ...g, ...patch } : g) })
  }
  removeGuest(name) {
    if (!this.guests().some(g => g.name === name)) throw bad(404, `no guest named ${name}`)
    this.save({ guests: this.guests().filter(g => g.name !== name) })
  }
}
