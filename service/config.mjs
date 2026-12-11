// The site's own settings, kept in AGDEV_SERVICE_DATA/config.json and changed on the Settings page.
import { readFileSync, writeFileSync, renameSync } from 'node:fs'
import { join } from 'node:path'

// intake: the workflow an accepted request is submitted to (ponderer/guild-intake); workflows: what it may ask for
// guild work (the permitted scope); createProjects: whether it may propose a new project (second approval).
const DEFAULTS = { site: null, channel: null, channelName: null, intake: null, workflows: [], workflowsInfo: [], createProjects: false, publicUrl: null }

export class Config {
  constructor(dir) { this.file = join(dir, 'config.json'); this.data = { ...DEFAULTS }; try { Object.assign(this.data, JSON.parse(readFileSync(this.file, 'utf8'))) } catch { /* first start */ } }
  get() { return this.data }
  save(patch) {
    Object.assign(this.data, patch)
    writeFileSync(`${this.file}.tmp`, JSON.stringify(this.data, null, 1))
    renameSync(`${this.file}.tmp`, this.file)
  }
}
