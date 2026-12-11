// The site's local pages and API. Opening a page changes nothing; every change is a POST.
import { createServer } from 'node:http'
import { submissionText } from './guild.mjs'

const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]))
const when = s => s ? new Date(s).toLocaleString('en-GB', { timeZone: process.env.TZ || undefined, dateStyle: 'medium', timeStyle: 'short' }) : ''
const slackTime = ts => ts ? when(new Date(Number(ts) * 1000).toISOString()) : ''

const STATE_TEXT = {
  candidate: 'Waiting for your decision', passed: 'Passed', accepted: 'Accepted', offered: 'Offered; waiting for the requester to select a site',
  selected: 'Selected; starting', started: 'Starting the run', running: 'Running', reporting: 'Posting the report', reported: 'Reported; waiting for the acknowledgement',
  received: 'Received', 'changes-requested': 'Changes requested', withdrawn: 'Withdrawn by the requester', 'not-selected': 'Another site was selected', 'other-site': 'Addressed to another site',
  posting: 'Posting', posted: 'Posted; waiting for offers', 'in-progress': 'In progress at the selected site',
}

const CSS = `
:root{--bg:#f6f7f9;--fg:#1d232b;--mut:#5b6672;--card:#fff;--line:#d9dee4;--acc:#2457c5;--ok:#1d7a46;--warn:#a35b00;--bad:#b3261e}
@media (prefers-color-scheme:dark){:root{--bg:#14171b;--fg:#e4e8ec;--mut:#9aa5b1;--card:#1d2227;--line:#323a43;--acc:#7aa7ff;--ok:#5ccf8b;--warn:#f0a948;--bad:#ff8a80}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--fg);font:15px/1.5 system-ui,sans-serif}
main{max-width:60rem;margin:0 auto;padding:1rem}a{color:var(--acc)}h1{font-size:1.35rem;margin:.2rem 0 1rem}h2{font-size:1.05rem;margin:1.4rem 0 .5rem}
.card{background:var(--card);border:1px solid var(--line);border-radius:8px;padding:.8rem 1rem;margin:.5rem 0}
.mut{color:var(--mut);font-size:.9em}.state{font-weight:600}.st-candidate,.st-reported{color:var(--warn)}.st-received{color:var(--ok)}.st-passed,.st-withdrawn,.st-not-selected,.st-other-site{color:var(--mut)}
pre{white-space:pre-wrap;word-break:break-word;background:var(--bg);border:1px solid var(--line);border-radius:6px;padding:.6rem;margin:.4rem 0;font:13px/1.45 ui-monospace,monospace}
button{font:inherit;padding:.35rem .9rem;border-radius:6px;border:1px solid var(--line);background:var(--card);color:var(--fg);cursor:pointer}button.primary{background:var(--acc);border-color:var(--acc);color:#fff}
textarea,input,select{font:inherit;width:100%;padding:.4rem;border:1px solid var(--line);border-radius:6px;background:var(--card);color:var(--fg)}
form.inline{display:inline}.row{display:flex;gap:.5rem;flex-wrap:wrap;align-items:center}.err{color:var(--bad)}
table{border-collapse:collapse;width:100%}td,th{text-align:left;padding:.3rem .4rem;border-bottom:1px solid var(--line);vertical-align:top}
nav{display:flex;gap:1rem;margin-bottom:.6rem}`

const page = (title, body) => `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title><style>${CSS}</style></head><body><main><nav><a href="/">Guild requests</a><a href="/settings">Settings</a></nav>${body}</main></body></html>`

export function serve({ port, engine, ledger, config, core, log, status }) {
  let person = null
  const owner = async () => person ??= await core.person().catch(() => null) ?? 'the owner'

  const list = () => {
    const rs = ledger.requests()
    const row = r => `<div class="card"><div class="row"><a href="/request/${encodeURIComponent(r.id)}"><b>${esc(short(r.body, 90))}</b></a></div>
      <div class="mut">${r.direction === 'in' ? `from ${esc(r.author_name ?? r.author)}${r.author_site ? ` (${esc(r.author_site)})` : ''}` : `this site's request${r.to_site ? ` to ${esc(r.to_site)}` : ' (open)'}`} · ${slackTime(r.root_ts)} · <span class="state st-${r.state}">${esc(STATE_TEXT[r.state] ?? r.state)}</span></div></div>`
    const incoming = rs.filter(r => r.direction === 'in'), outgoing = rs.filter(r => r.direction === 'out')
    const undelivered = ledger.undelivered()
    const c = config.get(), s = status()
    return page('Guild requests', `<h1>Guild requests · ${esc(c.site ?? '(site name not set)')}</h1>
      <div class="mut">Slack: ${esc(s.socket)}${s.detail ? ` (${esc(s.detail)})` : ''} · channel ${c.channelName ? `#${esc(c.channelName)}` : esc(c.channel ?? 'not set')} · workspace ${esc(engine.me.teamName ?? '?')}${!c.site || !c.channel || !c.workflows.length ? ' · <a href="/settings">finish the settings</a>' : ''}</div>
      ${undelivered.length ? `<h2>Posts not yet confirmed in Slack</h2>${undelivered.map(p => `<div class="card"><b>${esc(p.kind)}</b> · ${esc(p.state)} · tried ${p.attempts}× · <span class="mut">${esc(p.error ?? '')}</span><pre>${esc(short(p.text, 300))}</pre></div>`).join('')}<div class="mut">Each is checked against the channel before it is sent again.</div>` : ''}
      <h2>Post a request</h2>
      <form class="card" method="post" action="/api/requests"><textarea name="text" rows="4" placeholder="What you ask the guild, in plain words"></textarea>
        <div class="row" style="margin-top:.4rem"><input name="to" placeholder="Site (empty: open to any site)" style="max-width:18rem"><button class="primary">Post to the guild channel</button></div></form>
      <h2>Incoming</h2>${incoming.map(row).join('') || '<div class="mut">None yet.</div>'}
      <h2>This site's requests</h2>${outgoing.map(row).join('') || '<div class="mut">None yet.</div>'}`)
  }

  const detail = async (id) => {
    const r = ledger.request(id)
    if (!r) return null
    const c = config.get()
    const thread = ledger.thread(r.channel, r.root_ts)
    const revs = ledger.revisions(id)
    const by = await owner()
    const enabled = c.workflowsInfo.filter(w => c.workflows.includes(w.id))
    let decide = ''
    if (r.direction === 'in' && ['candidate', 'changes-requested'].includes(r.state)) {
      const wf = r.workflow ?? enabled[0]?.id
      const preview = submissionText({ ...r, approved_text: r.body }, { mySite: c.site, owner: by })
      decide = `<h2>Decide</h2><div class="card">
        ${enabled.length ? `<p>Suggested workflow: <b>${esc(wf)}</b><br><span class="mut">Why: ${esc(r.why ?? '')}</span></p>` : '<p class="err">No workflow is enabled for guild requests: <a href="/settings">Settings</a>.</p>'}
        <form method="post" action="/request/${encodeURIComponent(id)}/accept"><input type="hidden" name="revision" value="${r.revision}">
          <label class="mut">Workflow</label><select name="workflow">${enabled.map(w => `<option value="${esc(w.id)}"${w.id === wf ? ' selected' : ''}>${esc(w.id)} — ${esc(short(w.when || w.intent, 90))}</option>`).join('')}</select>
          <p class="mut">${r.to_site === c.site ? 'Addressed to this site: Accept starts the run and says so in the thread.' : 'Open request: Accept posts an offer; the run starts only after the requester selects this site.'} Nothing has been submitted yet.</p>
          <div class="mut">Text that would be submitted (revision ${r.revision}):</div><pre>${esc(preview)}</pre>
          <div class="row"><button class="primary"${enabled.length ? '' : ' disabled'}>Accept</button></div></form>
        <form method="post" action="/request/${encodeURIComponent(id)}/pass" style="margin-top:.5rem" class="row"><input name="reason" placeholder="Reason (optional, stays here)" style="max-width:24rem"><button>Pass</button></form></div>`
    }
    if (r.direction === 'out' && ['posted', 'offered'].includes(r.state) && !r.selected_site) {
      const offers = ledger.offers(id)
      decide = `<h2>Offers</h2>${offers.map(o => `<div class="card"><b>${esc(o.site)}</b> <span class="mut">${slackTime(o.ts)}</span><pre>${esc(o.text)}</pre>
        <form method="post" action="/request/${encodeURIComponent(id)}/select"><input type="hidden" name="site" value="${esc(o.site)}"><button class="primary">Select ${esc(o.site)}</button></form></div>`).join('') || '<div class="mut">No offer yet.</div>'}`
    }
    if (r.direction === 'out' && ['reported', 'changes-requested'].includes(r.state)) {
      decide = `<h2>Report from ${esc(r.report_site)}</h2><div class="card"><pre>${esc(r.report_text)}</pre>
        <form method="post" action="/request/${encodeURIComponent(id)}/ack" class="row"><input name="text" placeholder="Optional words (default: “Received — thanks”)" style="max-width:28rem"><button class="primary">Acknowledge</button></form>
        <form method="post" action="/request/${encodeURIComponent(id)}/changes" class="row" style="margin-top:.4rem"><input name="text" placeholder="What should change" style="max-width:28rem"><button>Request changes</button></form></div>`
    }
    const canConfirm = r.direction === 'in' && ['offered', 'reported', 'changes-requested'].includes(r.state)
    const threadHtml = thread.map(m => `<tr><td class="mut">${slackTime(m.ts)}</td><td><b>${esc(m.user === engine.me.user ? `${c.site} (this site)` : m.user === r.author ? 'requester' : m.site ?? m.user)}</b>${m.kind && m.kind !== 'comment' ? ` <span class="mut">· ${esc(m.kind)}${m.site ? ` ${esc(m.site)}` : ''}</span>` : ''}${m.deleted ? ' <span class="mut">(deleted)</span>' : ''}<pre>${esc(m.text)}</pre>
      ${canConfirm && m.user === r.author ? `<form method="post" action="/request/${encodeURIComponent(id)}/confirm" class="row"><input type="hidden" name="ts" value="${esc(m.ts)}">${r.state === 'offered' ? '<button name="as" value="selection">Read as selecting this site</button>' : '<button name="as" value="acknowledgement">Read as acknowledgement</button><button name="as" value="changes">Read as changes requested</button>'}</form>` : ''}</td></tr>`).join('')
    const [ws, wf, run] = (r.run_ref ?? '').split('/')
    return page(`Guild request`, `<h1>${r.direction === 'in' ? 'Guild request' : "This site's request"}</h1>
      <div class="card"><div class="state st-${r.state}">${esc(STATE_TEXT[r.state] ?? r.state)}</div>
        <div class="mut">${r.direction === 'in' ? `Requester: ${esc(r.author_name ?? r.author)}${r.author_site ? ` (site ${esc(r.author_site)})` : ''} · ${r.to_site ? `addressed to ${esc(r.to_site)}` : 'open to any site'}` : `Posted by ${esc(r.author_name ?? c.site)}${r.to_site ? ` to ${esc(r.to_site)}` : ' (open)'}${r.selected_site ? ` · selected: ${esc(r.selected_site)}` : ''}`} · ${slackTime(r.root_ts)}${r.permalink ? ` · <a href="${esc(r.permalink)}">open in Slack</a>` : ''}</div>
        <pre>${esc(r.body)}</pre>${revs.length > 1 ? `<div class="mut">Edited: revision ${r.revision} of ${revs.length}.</div>` : ''}
        ${r.approved_by ? `<div class="mut">Approved by ${esc(r.approved_by)} at ${when(r.approved_at)}: revision ${r.approved_revision}, workflow ${esc(r.approved_workflow)}</div>` : ''}
        ${r.run_ref ? `<div>Run: <a href="${esc(core.runPage(ws, wf, run))}">${esc(r.run_ref)}</a> · ${esc(r.run_status ?? '')} <span class="mut">(receipt ${esc(r.receipt)})</span></div>` : ''}
        ${r.submit_error ? `<div class="err">Submission: ${esc(r.submit_error)}</div>` : ''}
        ${r.notice_state && r.notice_state !== 'active' && r.notice_state !== 'withdrawn' ? `<div class="mut">Notice ${esc(r.notice_state)}</div>` : ''}</div>
      ${decide}
      <h2>Thread</h2>${thread.length ? `<table>${threadHtml}</table>` : '<div class="mut">No replies.</div>'}
      <h2>Timeline</h2><table>${ledger.timeline(id).map(t => `<tr><td class="mut" style="white-space:nowrap">${when(t.at)}</td><td>${esc(t.what)}</td></tr>`).join('')}</table>`)
  }

  const settings = async (msg = '') => {
    const c = config.get()
    let all = []
    try { all = await core.intakeWorkflows() } catch (e) { msg += ` Workflows could not be read: ${e.message}` }
    let chans = []
    try { chans = await engine.slack.all('users.conversations', { types: 'public_channel,private_channel', exclude_archived: true }, 'channels') } catch (e) { msg += ` Channels: ${e.message}` }
    return page('Guild settings', `<h1>Settings</h1>${msg ? `<p class="err">${esc(msg)}</p>` : ''}
      <form method="post" action="/settings" class="card">
        <label>Site name <span class="mut">(how this site is named in the guild channel: letters, digits, . _ -)</span><input name="site" value="${esc(c.site ?? '')}" required pattern="[A-Za-z0-9][A-Za-z0-9._-]{0,63}"></label>
        <label style="display:block;margin-top:.6rem">Guild channel <span class="mut">(channels the bot was invited to)</span>
          <select name="channel">${chans.map(ch => `<option value="${esc(ch.id)}|${esc(ch.name)}"${ch.id === c.channel ? ' selected' : ''}>#${esc(ch.name)}</option>`).join('') || '<option value="">(invite the bot to the guild channel first)</option>'}</select></label>
        <p>Workflows guild requests may be submitted to <span class="mut">(each also needs the <code>agguild</code> submitter in submitters.json)</span></p>
        ${all.map(w => `<label style="display:block"><input type="checkbox" name="wf" value="${esc(w.id)}" style="width:auto"${c.workflows.includes(w.id) ? ' checked' : ''}> <b>${esc(w.id)}</b> <span class="mut">${esc(short(w.when || w.intent, 140))}</span></label>`).join('')}
        <div class="row" style="margin-top:.6rem"><button class="primary">Save</button></div></form>`)
  }

  const json = (res, code, body) => { res.writeHead(code, { 'content-type': 'application/json', 'access-control-allow-origin': '*' }); res.end(JSON.stringify(body)) }
  const html = (res, code, body) => { res.writeHead(code, { 'content-type': 'text/html; charset=utf-8' }); res.end(body) }
  const readBody = req => new Promise((ok, no) => { let b = ''; req.on('data', d => { b += d; if (b.length > 512 * 1024) no(new Error('too large')) }); req.on('end', () => ok(b)) })

  const server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x')
    const p = url.pathname.replace(/\/+$/, '') || '/'
    const wantsJson = (req.headers.accept ?? '').includes('application/json') || (req.headers['content-type'] ?? '').includes('application/json')
    try {
      if (req.method === 'GET') {
        if (p === '/health') return json(res, 200, { ok: true, ...status() })
        if (p === '/') return html(res, 200, list())
        if (p === '/settings') return html(res, 200, await settings())
        if (p === '/api/requests') return json(res, 200, { site: config.get().site, requests: ledger.requests(), undelivered: ledger.undelivered() })
        let m
        if ((m = /^\/api\/requests\/([^/]+)$/.exec(p))) { const id = decodeURIComponent(m[1]); const r = ledger.request(id); return r ? json(res, 200, { request: r, thread: ledger.thread(r.channel, r.root_ts), timeline: ledger.timeline(id), posts: ledger.postsOf(id), offers: ledger.offers(id) }) : json(res, 404, { error: 'no such request' }) }
        if ((m = /^\/request\/([^/]+)$/.exec(p))) { const h = await detail(decodeURIComponent(m[1])); return h ? html(res, 200, h) : html(res, 404, page('Not found', '<p>No such request here.</p>')) }
        return html(res, 404, page('Not found', '<p>Nothing here.</p>'))
      }
      if (req.method !== 'POST') return json(res, 405, { error: 'GET or POST' })
      const raw = await readBody(req)
      const f = (req.headers['content-type'] ?? '').includes('application/json') ? JSON.parse(raw || '{}') : Object.fromEntries(new URLSearchParams(raw))
      const form = new URLSearchParams((req.headers['content-type'] ?? '').includes('application/json') ? '' : raw)
      const by = f.by ?? await owner()
      const back = (to, body) => wantsJson ? json(res, 200, body ?? { ok: true }) : (res.writeHead(303, { location: to }), res.end())
      if (p === '/settings') {
        const [channel, channelName] = (f.channel ?? '').split('|')
        const workflows = form.getAll('wf')
        const all = await core.intakeWorkflows().catch(() => config.get().workflowsInfo)
        config.save({ site: (f.site ?? '').trim().toLowerCase() || null, ...(channel ? { channel, channelName } : {}), workflows, workflowsInfo: all.filter(w => workflows.includes(w.id)) })
        log(`settings saved by ${by}: site ${config.get().site}, channel ${config.get().channel}, workflows ${workflows.join(', ')}`)
        engine.reconcile().catch(e => log(`reconcile: ${e.message}`))
        return back('/settings')
      }
      if (p === '/api/requests') { const r = await engine.postRequest({ text: f.text, to: f.to, by }); return back('/', { post: r }) }
      let m
      if ((m = /^\/(?:api\/)?requests?\/([^/]+)\/(accept|pass|select|ack|changes|confirm)$/.exec(p))) {
        const id = decodeURIComponent(m[1])
        const act = m[2]
        if (act === 'accept') await engine.accept(id, { revision: f.revision, workflow: f.workflow, by })
        if (act === 'pass') await engine.pass(id, { by, reason: f.reason })
        if (act === 'select') await engine.select(id, { site: f.site, by })
        if (act === 'ack') await engine.acknowledge(id, { by, text: f.text })
        if (act === 'changes') await engine.requestChanges(id, { by, text: f.text })
        if (act === 'confirm') await engine.confirm(id, { ts: f.ts, as: f.as, by })
        return back(`/request/${encodeURIComponent(id)}`, { request: ledger.request(id) })
      }
      return json(res, 404, { error: 'no such action' })
    } catch (e) {
      const code = e.status ?? 500
      if (code >= 500) log(`${req.method} ${p}: ${e.stack ?? e.message}`)
      return wantsJson ? json(res, code, { error: e.message }) : html(res, code, page('Not done', `<p class="err">${esc(e.message)}</p><p><a href="javascript:history.back()">Back</a></p>`))
    }
  })
  server.listen(port, '0.0.0.0', () => log(`pages on port ${port}`))
  return server
}

function short(s, n) { const t = (s ?? '').replace(/\s+/g, ' ').trim(); return t.length > n ? `${t.slice(0, n - 1)}…` : t }
