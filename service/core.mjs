// This installation's core (WFE) and signaller, found through AGDEV_CORE_URL and the service directory.
// Machine submissions: workflow_editor/docs/submissions.md. Notices: signaller src/schedule/README.md.

const enc = encodeURIComponent

export class Core {
  constructor({ coreUrl, log }) {
    this.base = coreUrl.replace(/\/?$/, '/')
    this.log = log
  }
  async json(path, init = {}) {
    const r = await fetch(new URL(path, this.base), { ...init, signal: AbortSignal.timeout(init.timeoutMs ?? 30_000), headers: { 'content-type': 'application/json', ...(init.headers ?? {}) } })
    const text = await r.text()
    let j = null
    try { j = JSON.parse(text) } catch { /* not JSON */ }
    if (!r.ok) { const e = new Error(`${init.method ?? 'GET'} ${path}: ${r.status} ${j?.error ?? text.slice(0, 200)}`); e.status = r.status; e.code = j?.code; throw e }
    return j
  }

  // The person this installation serves (api/services names them).
  async person() { return (await this.json('api/services?project=agguild')).person ?? null }
  async serviceUrl(project, service) {
    const s = await this.json(`api/services?project=${enc(project)}`)
    return s.services?.find(x => x.service === service && x.url)?.url ?? null
  }

  // Workflows of the registered projects that take requests: [{id: project/workflow, name, intent, when}].
  async intakeWorkflows() {
    const list = await this.json('api/projects')
    const projects = (Array.isArray(list) ? list : list.projects ?? []).map(p => typeof p === 'string' ? p : p.id ?? p.project).filter(Boolean)
    const out = []
    await Promise.all(projects.map(async p => {
      try {
        const d = await this.json(`api/projects/${enc(p)}`)
        for (const w of d.workflows ?? []) if (w.intake && w.ready !== false) out.push({ id: `${p}/${w.id}`, name: w.name ?? w.id, intent: w.intent ?? '', when: w.serves?.when ?? '' })
      } catch (e) { this.log(`workflows of ${p}: ${e.message}`) }
    }))
    return out.sort((a, b) => a.id.localeCompare(b.id))
  }

  submit({ workflow, key, text, about }) {
    return this.json('api/submissions', { method: 'POST', body: JSON.stringify({ requester: 'agguild', workflow, key, text, about }) })
  }
  submission(receipt) { return this.json(`api/submissions/${enc(receipt)}`) }
  run(ws, wf, run) { return this.json(`api/workspaces/${enc(ws)}/runs/${enc(wf)}/${enc(run)}`) }
  runList(ws) { return this.json(`api/workspaces/${enc(ws)}/runs`) }
  runPage(ws, wf, run) { return `${this.base}#/ws/${enc(ws)}/run/${enc(wf)}/${enc(run)}` }
  runFile(ws, wf, run, path) { return fetch(new URL(`api/projects/${enc(ws)}/runs/${enc(wf)}/${enc(run)}/raw?path=${enc(path)}`, this.base), { signal: AbortSignal.timeout(20_000) }) }

  // Signaller's notices; a site without signaller still works from the service's own page.
  async notice(body) {
    const u = await this.serviceUrl('signaller', 'schedule')
    if (!u) throw new Error('no running signaller schedule service')
    const r = await fetch(new URL('api/notices', u), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(15_000) })
    if (!r.ok) throw new Error(`notice ${body.id}: ${r.status}`)
  }
  async withdraw(id, reason) {
    const u = await this.serviceUrl('signaller', 'schedule')
    if (!u) throw new Error('no running signaller schedule service')
    const r = await fetch(new URL(`api/notices/${enc(id)}/withdraw`, u), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ by: 'agguild', reason }), signal: AbortSignal.timeout(15_000) })
    if (!r.ok && r.status !== 404) throw new Error(`withdraw ${id}: ${r.status}`)
  }
}
