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

  // A conversation and a run's operation (agguild p5): the room an owner decided in, and the continuation of its
  // conductor (an instruction with a stable receipt continues a resting run: WFE runs.md).
  conversation(id) { return this.json(`api/conversations/${enc(id)}`) }
  instruct(ref, { text, from, receipt }) {
    const [ws, wf, run] = ref.split('/')
    return this.json(`api/workspaces/${enc(ws)}/runs/${enc(wf)}/${enc(run)}/ops`, { method: 'POST', body: JSON.stringify({ op: 'instruction.receive', text, from, by: from, receipt }) })
  }

  submit({ workflow, key, text, about }) {
    return this.json('api/submissions', { method: 'POST', body: JSON.stringify({ requester: 'agguild', workflow, key, text, about }) })
  }
  submission(receipt) { return this.json(`api/submissions/${enc(receipt)}`) }
  run(ws, wf, run) { return this.json(`api/workspaces/${enc(ws)}/runs/${enc(wf)}/${enc(run)}`) }
  runList(ws) { return this.json(`api/workspaces/${enc(ws)}/runs`) }
  runPage(ws, wf, run) { return `${this.base}#/ws/${enc(ws)}/run/${enc(wf)}/${enc(run)}` }
  runFile(ws, wf, run, path) { return fetch(new URL(`api/projects/${enc(ws)}/runs/${enc(wf)}/${enc(run)}/raw?path=${enc(path)}`, this.base), { signal: AbortSignal.timeout(60_000) }) }
  async runBytes(ws, wf, run, path) {
    const r = await this.runFile(ws, wf, run, path)
    if (!r.ok) throw new Error(`${path}: ${r.status}`)
    return Buffer.from(await r.arrayBuffer())
  }
  async runJson(ws, wf, run, path) { const r = await this.runFile(ws, wf, run, path).catch(() => null); return r?.ok ? JSON.parse(await r.text()) : null }
  delegations(ws, wf, run) { return this.json(`api/workspaces/${enc(ws)}/runs/${enc(wf)}/${enc(run)}/delegations`) }

  // Everything waiting for the installation's person (docs/person-requests.md); maxAge 0 reads it fresh.
  personRequests(maxAge = 10) { return this.json(`api/person/requests?maxAge=${maxAge}`) }
  // The owner's answer to a run's question through WFE's normal route: ifOpen refuses when it was answered meanwhile,
  // and the same receipt is a retransmission.
  answer(api, { question, text, person, receipt }) {
    return this.json(api, { method: 'POST', body: JSON.stringify({ op: 'question.answer', question, text, from: person, by: person, ifOpen: true, receipt }) })
  }

  // Signaller's notices; a site without signaller still works from the service's own page.
  async notice(body) {
    const u = await this.serviceUrl('signaller', 'schedule')
    if (!u) throw new Error('no running signaller schedule service')
    const r = await fetch(new URL('api/notices', u), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(15_000) })
    if (!r.ok) throw new Error(`notice ${body.id}: ${r.status}`)
    return await r.json().catch(() => ({}))
  }
  // ensure_notification p3: bound to the revision this site posted (ifRevision), so a retried withdrawal never takes
  // down a newer post under the same ID. Only a confirmed absence (404 notice-absent) counts as gone; any other 404
  // (an older signaller, a wrong route) is a failure and the notice stays recorded as active.
  async withdraw(id, reason, ifRevision = null) {
    const u = await this.serviceUrl('signaller', 'schedule')
    if (!u) throw new Error('no running signaller schedule service')
    const r = await fetch(new URL(`api/notices/${enc(id)}/withdraw`, u), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ by: 'agguild', reason, ...(ifRevision != null ? { ifRevision } : {}) }), signal: AbortSignal.timeout(15_000) })
    const b = await r.json().catch(() => ({}))
    if (r.ok) return { state: 'withdrawn', revision: b.revision ?? null }
    if (r.status === 404 && b.code === 'notice-absent') return { state: 'absent' }
    if (r.status === 409 && b.code === 'notice-changed') throw Object.assign(new Error(`withdraw ${id}: posted again since (revision ${b.current?.revision})`), { code: 'notice-changed', current: b.current })
    throw new Error(`withdraw ${id}: ${r.status}${b.error ? ` ${b.error}` : ''}`)
  }
  // Every notice signaller holds (withdrawn ones too), to compare with this site's facts.
  async notices() {
    const u = await this.serviceUrl('signaller', 'schedule')
    if (!u) throw new Error('no running signaller schedule service')
    const r = await fetch(new URL('api/notices?all=1', u), { signal: AbortSignal.timeout(15_000) })
    if (!r.ok) throw new Error(`notices: ${r.status}`)
    return (await r.json()).notices ?? []
  }
}
