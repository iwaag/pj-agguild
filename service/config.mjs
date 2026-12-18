// The site's own settings, kept in AGDEV_SERVICE_DATA/config.json and changed on the Settings page.
import { readFileSync, writeFileSync, renameSync } from 'node:fs'
import { join } from 'node:path'

// intake: the workflow an accepted request is submitted to (ponderer/guild-intake), which may ask any workflow of this
// site that takes requests or propose a new project (created only after the owner's second approval).
// followupClaims (guild-reopen p1): false pauses taking follow-ups (accept refuses); decisions, the ledger and recovery stay.
const DEFAULTS = { site: null, channel: null, channelName: null, intake: null, publicUrl: null, baseUrl: null, followupClaims: true }

export class Config {
  constructor(dir) { this.file = join(dir, 'config.json'); this.data = { ...DEFAULTS }; try { Object.assign(this.data, JSON.parse(readFileSync(this.file, 'utf8'))) } catch { /* first start */ } }
  get() { return this.data }
  save(patch) {
    Object.assign(this.data, patch)
    writeFileSync(`${this.file}.tmp`, JSON.stringify(this.data, null, 1))
    renameSync(`${this.file}.tmp`, this.file)
  }
}
