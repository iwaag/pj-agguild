// The site's local pages and API. Opening a page changes nothing; every change is a POST.
import { createServer } from 'node:http'
import { createReadStream, statSync } from 'node:fs'
import { join, resolve, sep } from 'node:path'
import { submissionText, followupSubmissionText, MODES } from './guild.mjs'
import { SELF } from './ledger.mjs'

const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]))
const when = s => s ? new Date(s).toLocaleString('en-GB', { timeZone: process.env.TZ || undefined, dateStyle: 'medium', timeStyle: 'short' }) : ''
const slackTime = ts => ts ? when(new Date(Number(ts) * 1000).toISOString()) : ''
const enc = encodeURIComponent
const size = n => n == null ? '' : n < 1024 ? `${n} B` : n < 1048576 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1048576).toFixed(1)} MB`

const STATE_TEXT = {
  candidate: 'Waiting for your decision', passed: 'Passed', offered: 'Offered; waiting for the requester to select a site',
  selected: 'Selected', accepting: 'Accepted; confirming in the thread before starting', ready: 'Accepted in a conversation; the conversation commissions the work', started: 'Starting the run', running: 'Running', reporting: 'Posting the report', reported: 'Reported; waiting for the acknowledgement',
  received: 'Received', delivered: 'Delivered to the guest (report and files shared; no acknowledgement expected)', 'changes-requested': 'Changes requested', withdrawn: 'Withdrawn', 'not-selected': 'Another site was selected', 'other-site': 'Addressed to another site',
  closed: 'Recruitment closed before a decision here', 'too-late': 'Accepted after recruitment closed; not started', taken: 'Another site accepted first',
  posting: 'Posting', posted: 'Posted; waiting for sites', 'in-progress': 'In progress', working: 'Working', seen: 'Seen',
}

const CSS = `
:root{--bg:#f6f7f9;--fg:#1d232b;--mut:#5b6672;--card:#fff;--line:#d9dee4;--acc:#2457c5;--ok:#1d7a46;--warn:#a35b00;--bad:#b3261e}
@media (prefers-color-scheme:dark){:root{--bg:#14171b;--fg:#e4e8ec;--mut:#9aa5b1;--card:#1d2227;--line:#323a43;--acc:#7aa7ff;--ok:#5ccf8b;--warn:#f0a948;--bad:#ff8a80}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--fg);font:15px/1.5 system-ui,sans-serif}
main{max-width:62rem;margin:0 auto;padding:1rem}a{color:var(--acc)}h1{font-size:1.35rem;margin:.2rem 0 1rem}h2{font-size:1.05rem;margin:1.4rem 0 .5rem}h3{font-size:.98rem;margin:.2rem 0}
.card{background:var(--card);border:1px solid var(--line);border-radius:8px;padding:.8rem 1rem;margin:.5rem 0}
.mut{color:var(--mut);font-size:.9em}.state{font-weight:600}.st-candidate,.st-reported,.st-offered{color:var(--warn)}.st-received,.st-delivered{color:var(--ok)}.st-passed,.st-withdrawn,.st-not-selected,.st-other-site,.st-closed,.st-too-late,.st-taken{color:var(--mut)}
pre{white-space:pre-wrap;word-break:break-word;background:var(--bg);border:1px solid var(--line);border-radius:6px;padding:.6rem;margin:.4rem 0;font:13px/1.45 ui-monospace,monospace}
button{font:inherit;padding:.35rem .9rem;border-radius:6px;border:1px solid var(--line);background:var(--card);color:var(--fg);cursor:pointer}button.primary{background:var(--acc);border-color:var(--acc);color:#fff}
textarea,input,select{font:inherit;width:100%;padding:.4rem;border:1px solid var(--line);border-radius:6px;background:var(--card);color:var(--fg)}
form.inline{display:inline}.row{display:flex;gap:.5rem;flex-wrap:wrap;align-items:center}.err{color:var(--bad)}.ok{color:var(--ok)}
table{border-collapse:collapse;width:100%}td,th{text-align:left;padding:.3rem .4rem;border-bottom:1px solid var(--line);vertical-align:top}
nav{display:flex;gap:1rem;margin-bottom:.6rem}.tag{display:inline-block;border:1px solid var(--line);border-radius:4px;padding:0 .35rem;font-size:.82em;color:var(--mut)}
label.radio{display:block;margin:.15rem 0}label.radio input{width:auto}.tag.guest{border-color:var(--warn);color:var(--warn)}.tag.fu{border-color:var(--acc);color:var(--acc)}`

const page = (title, body) => `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title><style>${CSS}</style></head><body><main><nav><a href="/">Guild requests</a><a href="/settings">Settings</a></nav>${body}</main></body></html>`

export function serve({ port, engine, ledger, config, core, log, status, dataDir, coverage }) {
  let person = null
  const owner = async () => person ??= await core.person().catch(() => null) ?? 'the owner'

  // Where a request came from: a guest's private channel or the regular guild channel.
  const sourceOf = r => {
    const c = config.get()
    if (r.guest) { const n = engine.guestChannels.get(r.channel); return `guest ${r.guest} · guest channel ${n && n !== r.channel ? `#${n}` : r.channel}${engine.guestChannels.has(r.channel) ? '' : ' (this site\'s bot is no longer in it)'}` }
    return `guild channel ${r.channel === c.channel && c.channelName ? `#${c.channelName}` : r.channel}`
  }

  // aghangout beside WFE (the conversation page; config hangoutUrl overrides): a new draft citing one revision.
  const hangout = () => config.get().hangoutUrl || new URL('../hangout/', core.base).toString()
  const discussUrl = r => `${hangout()}?guild=${enc(r.id)}&rev=${r.revision}`
  const roomUrl = room => `${hangout()}?conv=${enc(room)}`

  const list = () => {
    const rs = ledger.requests()
    const row = r => `<div class="card"><div class="row">${r.parent ? '<span class="tag fu">follow-up</span> ' : ''}<a href="/request/${enc(r.id)}"><b>${esc(short(r.body, 90))}</b></a> ${r.guest ? `<span class="tag guest">guest ${esc(r.guest)}</span>` : ''}<span class="tag">${esc(r.mode ?? '')}</span>${r.recruit === 'closed' && r.mode !== 'addressed' ? ' <span class="tag">closed</span>' : ''}</div>
      <div class="mut">${r.direction === 'in' ? `from ${esc(r.author_name ?? r.author)}${r.author_site ? ` (${esc(r.author_site)})` : ''}` : `this site's request${r.to_site ? ` to ${esc(r.to_site)}` : ''}`} · ${esc(sourceOf(r))} · ${slackTime(r.root_ts)} · <span class="state st-${r.state}">${esc(STATE_TEXT[r.state] ?? r.state)}</span></div></div>`
    const incoming = rs.filter(r => r.direction === 'in'), outgoing = rs.filter(r => r.direction === 'out')
    const undelivered = ledger.undelivered()
    const c = config.get(), s = status()
    return page('Guild requests', `<h1>Guild requests · ${esc(c.site ?? '(site name not set)')}</h1>
      <div class="mut">Slack: ${esc(s.socket)}${s.detail ? ` (${esc(s.detail)})` : ''} · channel ${c.channelName ? `#${esc(c.channelName)}` : esc(c.channel ?? 'not set')} · ${engine.guestChannels.size ? `guest channels ${[...engine.guestChannels.values()].map(n => `#${esc(n)}`).join(', ')} · ` : ''}workspace ${esc(engine.me.teamName ?? '?')} · owner in Slack: ${engine.owner() ? esc(engine.owner().user) : 'not registered'}${!c.site || !c.channel || !c.intake ? ' · <a href="/settings">finish the settings</a>' : ''}</div>
      ${undelivered.length ? `<h2>Posts not yet confirmed in Slack</h2>${undelivered.map(p => `<div class="card"><b>${esc(p.kind)}</b> · ${esc(p.state)} · tried ${p.attempts}× · <span class="mut">${esc(p.error ?? '')}</span><pre>${esc(short(p.text, 300))}</pre>${filesOfPost(p)}</div>`).join('')}<div class="mut">Each is checked against the channel before it is sent again.</div>` : ''}
      <h2>Post a request</h2>
      <form class="card" method="post" action="/api/requests"><textarea name="text" rows="4" placeholder="What you ask the guild, in plain words"></textarea>
        <div style="margin-top:.4rem">
          <label class="radio"><input type="radio" name="mode" value="addressed"> <b>Address one site</b> — only that site's owner decides; name it: <input name="to" placeholder="site" style="max-width:12rem;display:inline-block"></label>
          <label class="radio"><input type="radio" name="mode" value="select" checked> <b>Invite offers and select one</b> — sites offer; you select one; nothing starts before that</label>
          <label class="radio"><input type="radio" name="mode" value="all"> <b>Let every accepting site start</b> — no selection; each site whose owner accepts does the work and reports; close recruitment when you have enough</label>
        </div>
        <div class="row" style="margin-top:.4rem"><button class="primary">Post to the guild channel</button></div></form>
      <h2>Incoming</h2>${incoming.map(row).join('') || '<div class="mut">None yet.</div>'}
      <h2>This site's requests</h2>${outgoing.map(row).join('') || '<div class="mut">None yet.</div>'}
      ${coverageHtml()}`)
  }

  // guild-reopen p1, p2: where this site may have missed a reply, what evidence covers it, and the owner's recovery
  // controls (a named thread, an audit with a hard budget). Short interruptions are grouped; each stays a record.
  const dur = g => { const ms = Date.parse(g.ended ?? new Date().toISOString()) - Date.parse(g.started); return ms < 120_000 ? `${Math.round(ms / 1000)} s` : ms < 7200_000 ? `${Math.round(ms / 60_000)} min` : `${(ms / 3600_000).toFixed(1)} h` }
  const recState = rs => rs.map(r => `<span class="tag" title="${esc(r.error ?? '')}">${esc(r.channel)}: ${esc(r.state)}${r.source ? ` via ${esc(r.source)}` : ''}${r.pending ? ` · ${r.pending} to verify` : ''}${r.checked?.length ? ` · audited ${r.checked.map(c => `#${c.audit} ${c.inspected}/${c.of}`).join(', ')}` : ''}</span>`).join(' ')
  const gapTable = gaps => {
    // group consecutive short disconnections (under two minutes) of a day; longer ones and stops stand alone
    const out = []
    for (const g of gaps) {
      const short = g.kind === 'disconnected' && g.ended && Date.parse(g.ended) - Date.parse(g.started) < 120_000
      const day = (g.started ?? '').slice(0, 10)
      const last = out.at(-1)
      if (short && last?.short && last.day === day) last.gaps.push(g)
      else out.push({ short, day, gaps: [g] })
    }
    return `<table>${out.map(x => x.short && x.gaps.length > 1
      ? `<tr><td class="mut" style="white-space:nowrap">${esc(x.day)}</td><td><details><summary>${x.gaps.length} short reconnections (${x.gaps.map(dur).join(', ')}) · ${recState(x.gaps.flatMap(g => g.recovery ?? []).filter((r, i, a) => a.findIndex(y => y.channel === r.channel && y.state === r.state) === i))}</summary><table>${x.gaps.map(g => `<tr><td class="mut">#${g.id} ${when(g.started)}</td><td>${dur(g)} ${recState(g.recovery ?? [])} <a href="/audit/new?gap=${g.id}">audit…</a></td></tr>`).join('')}</table></details></td></tr>`
      : x.gaps.map(g => `<tr><td class="mut" style="white-space:nowrap">#${g.id} ${when(g.started)} – ${g.ended ? when(g.ended) : 'now'}</td><td>${esc(g.kind)} · ${dur(g)}${g.detail ? ` <span class="mut">${esc(g.detail)}</span>` : ''}<div>${recState(g.recovery ?? [])} ${g.ended ? `<a href="/audit/new?gap=${g.id}">audit…</a>` : ''}</div></td></tr>`).join('')).join('')}</table>`
  }
  const coverageHtml = ({ full = false, before = null } = {}) => {
    const fetches = ledger.threadFetches(), failed = ledger.failedEvents()
    const sum = coverage.summary({ before, limit: full ? 100 : 30 })
    let mig = null
    try { mig = JSON.parse(ledger.get('fu_migration') ?? 'null') } catch { /* none */ }
    const open = (mig?.candidates ?? []).filter(x => !ledger.followupByReply(x.channel, x.reply))
    const sep_ = sum.separated
    const items = ledger.items("state NOT IN ('verified','accounted')")
    return `<h2 id="coverage">Coverage and recovery</h2><div class="card">
      <div class="mut">Replies reach this site through Slack's events, delivered on a best-effort basis. Nothing here reads completed threads on a schedule, at a restart or a reconnect. ${sum.mode === 'standalone' ? '<b>Standalone:</b> no independent source is configured, so a reply posted to a completed request while this site was not listening is found only when you name its thread or start an audit below.' : 'An independent source reports thread changes it observed; this site verifies each with its own Slack access. Intervals the source did not cover stay unknown.'}</div>
      <div style="margin-top:.4rem">Local events queued <b>${sep_.queuedLocalEvents}</b> · failed processing <b>${sep_.failedProcessing}</b> · observations awaiting verification <b>${sep_.awaitingVerification}</b>${sep_.oldestAwaiting ? ` (oldest ${when(sep_.oldestAwaiting)})` : ''} · unverifiable <b>${sep_.unverifiable}</b> · intervals with unknown coverage <b>${sep_.unknownIntervals}</b></div>
      <form method="get" action="/recover" class="row" style="margin-top:.5rem"><input name="link" placeholder="Slack link of the reply or the request (Copy link)" style="max-width:36rem"><button>Preview recovery</button></form>
      ${open.length ? `<div style="margin-top:.6rem"><b>Kept here before follow-ups existed</b> <span class="mut">(rollout preview ${when(mig.at)}; read from this ledger only)</span><ul>${open.map(x => `<li>${esc(x.text)} <span class="mut">· ${esc(x.verdict)} · reply ${esc(x.reply)}</span> <a href="/recover?channel=${enc(x.channel)}&ts=${enc(x.root)}">preview recovery</a></li>`).join('')}</ul></div>` : ''}
      ${sum.sources.length ? `<div style="margin-top:.6rem"><b>Independent sources</b><table>${sum.sources.map(c => `<tr><td>${esc(c.source)} · ${esc(c.channel)}</td><td>checkpoint ${c.checkpoint}${c.last != null ? ` of ${c.last}` : ''} · enrolled ${when(c.enrolled_at)} · covered until ${c.covered_until ? when(c.covered_until) : '—'}${c.lag_s != null ? ` · published ${c.lag_s} s ago` : ''}${c.error ? ` <span class="err">${esc(c.error)}</span>` : ''}${(c.issues?.events ?? []).filter(e => e.kind !== 'enrolled').slice(-3).map(e => `<div class="mut">${when(e.at)} ${esc(e.kind)}: ${esc(e.detail)}</div>`).join('')}</td></tr>`).join('')}</table></div>` : ''}
      ${items.length ? `<div style="margin-top:.6rem"><b>Observations not yet verified</b><table>${items.slice(0, 30).map(i => `<tr><td class="mut">${when(i.observed ?? i.created)}</td><td>${esc(i.kind)} ${esc(i.ts ?? '')} in ${esc(i.channel)} ${esc(i.root_ts ?? '(root unknown)')} · ${esc(i.source)}${i.sources > 1 ? ` (+${i.sources - 1})` : ''} · <b>${esc(i.state)}</b>${i.detail ? ` <span class="mut">${esc(i.detail)}</span>` : ''}</td></tr>`).join('')}</table></div>` : ''}
      ${fetches.length ? `<div style="margin-top:.6rem"><b>Threads read again</b><table>${fetches.map(t => `<tr><td class="mut">${when(t.updated)}</td><td>${esc(t.channel)} ${esc(t.root_ts)} · ${esc(t.reason)} · <b>${esc(t.state)}</b>${t.pages ? ` · ${t.pages} page(s)` : ''}${t.attempts ? ` · ${t.attempts} tr${t.attempts > 1 ? 'ies' : 'y'}` : ''}${t.gen > (t.read_gen ?? 0) && t.state !== 'queued' ? ` · newer change pending (g${t.gen})` : ''}${t.hold ? ` · held by ${esc(t.hold)}` : ''}${t.error ? ` <span class="err">${esc(t.error)}</span>` : ''}</td></tr>`).join('')}</table></div>` : ''}
      ${failed.length ? `<div style="margin-top:.6rem" class="err"><b>Deliveries not applied</b><table>${failed.map(e => `<tr><td class="mut">${when(e.received)}</td><td>${esc(e.event_key)} · ${e.attempts} tr${e.attempts === 1 ? 'y' : 'ies'}: ${esc(e.error)}</td></tr>`).join('')}</table></div>` : ''}
      ${sum.audits.length ? `<div style="margin-top:.6rem"><b>Audits</b><table>${sum.audits.map(a => `<tr><td><a href="/audit/${a.id}">#${a.id}</a> ${esc(a.channel)}</td><td>${esc(a.state)} · ${a.used}/${a.budget} calls · ${a.inspected}/${a.candidates} roots · ${a.findings} finding(s)${a.error ? ` <span class="mut">${esc(a.error)}</span>` : ''}</td></tr>`).join('')}</table></div>` : ''}
      <div style="margin-top:.6rem"><b>Intervals with uncertain coverage</b> <span class="mut">(connection facts; per channel: what covers them. A reconnect ends only the connection gap.${full ? '' : ' <a href="/coverage">All intervals</a>'} · <a href="/audit/new?channel=${enc(config.get().channel ?? '')}">Audit a channel…</a>)</span>
        ${sum.gaps.length ? gapTable(sum.gaps) : '<div class="mut">None recorded.</div>'}
        ${sum.next ? `<div><a href="/coverage?before=${sum.next}">Older intervals</a></div>` : ''}
        <div class="mut">Channel membership before a gap was recorded is not known; a channel this site has left is not listed.</div></div></div>`
  }

  // The audit form: scope, evidence, estimate and limits before anything is read; a hard budget is required.
  const auditNewPage = q => {
    const gap = q.get('gap'), g = gap ? ledger.gap(Number(gap)) : null
    const channel = q.get('channel') || config.get().channel
    const history = q.get('history') === '1'
    const roots = (q.get('roots') ?? '').split(/[\s,]+/).filter(Boolean)
    let est, err = null
    try { est = coverage.estimate({ channel, gap, history, roots: roots.length ? roots : null }) } catch (e) { err = e.message }
    const chans = [config.get().channel, ...engine.guestChannels.keys()].filter(Boolean)
    const form = `<form method="get" action="/audit/new" class="card"><div class="row"><label>Channel <select name="channel">${chans.map(c => `<option value="${esc(c)}"${c === channel ? ' selected' : ''}>${esc(c === config.get().channel ? `#${config.get().channelName ?? c}` : `#${engine.guestChannels.get(c) ?? c}`)}</option>`).join('')}</select></label>${gap ? `<input type="hidden" name="gap" value="${esc(gap)}">` : ''}
      <label class="radio"><input type="checkbox" name="history" value="1"${history ? ' checked' : ''}> also page the channel's history for roots not kept here</label></div>
      <input name="roots" placeholder="optional: only these root timestamps (space separated)" value="${esc(roots.join(' '))}"><div class="row" style="margin-top:.4rem"><button>Estimate</button></div></form>`
    if (err) return page('Audit', `<h1>Audit</h1>${form}<p class="err">${esc(err)}</p>`)
    return page('Audit', `<h1>Audit${g ? ` of interval #${g.id}` : ''}</h1>${form}<div class="card">
      <div>Interval: ${est.from ? when(est.from) : 'any'} – ${est.to ? when(est.to) : 'now'} · channel ${esc(est.channel)}</div>
      <div>Gaps in it: ${est.gaps.map(x => `#${x.id} ${esc(x.kind)} (${esc(x.rstate ?? 'no record')}${x.source ? ` via ${esc(x.source)}` : ''})`).join(', ') || 'none'}</div>
      <div>Evidence: ${est.evidence.localEvents} local events queued; sources ${est.evidence.sources.map(x => `${esc(x.source)} (covered until ${x.covered_until ? when(x.covered_until) : '—'})`).join(', ') || 'none'}; observations ${est.evidence.items.map(x => `${x.n} ${esc(x.state)}`).join(', ') || 'none'}</div>
      <div><b>${est.candidates}</b> root(s) to inspect${est.history ? ' plus those found in the history' : ''} (${est.rootsKept} kept here) · estimated <b>${est.estimate.calls}</b> call(s): ${est.estimate.historyPages} history page(s), ${est.estimate.threadPages} thread page(s); ${esc(est.estimate.note)}</div>
      <ul class="mut">${est.limits.map(l => `<li>${esc(l)}</li>`).join('')}</ul>
      <form method="post" action="/api/audits"><input type="hidden" name="channel" value="${esc(est.channel)}">${gap ? `<input type="hidden" name="gap" value="${esc(gap)}">` : ''}<input type="hidden" name="history" value="${est.history ? '1' : ''}"><input type="hidden" name="roots" value="${esc(roots.join(' '))}">
        <div class="row"><label>Hard call budget (every attempt counts: discovery, pages, retries) <input name="budget" type="number" min="1" step="1" required style="max-width:8rem" value="${Math.min(est.estimate.calls + 2, coverage.auditCfg.maxBudget)}"></label><button class="primary">Start the audit (preview only)</button></div>
        <div class="mut">The audit stops at the budget and can be continued or cancelled. It opens nothing: findings are listed, and you apply the ones you select.</div></form></div>`)
  }
  const auditPage = id => {
    const a = coverage.audit(id)
    const insp = a.progress.inspected ?? []
    const unchecked = (a.progress.candidates ?? []).filter(c => !insp.some(i => i.root === c.ts))
    const byRoot = new Map()
    for (const f of a.findings) { if (!byRoot.has(f.root)) byRoot.set(f.root, []); byRoot.get(f.root).push(f) }
    return page(`Audit #${a.id}`, `<h1>Audit #${a.id} · ${esc(a.channel)}</h1><div class="card">
      <div><b>${esc(a.state)}</b> · ${a.used}/${a.budget} calls · phase ${esc(a.progress.phase)} · ${insp.length}/${(a.progress.candidates ?? []).length} roots inspected${a.error ? ` · <span class="mut">${esc(a.error)}</span>` : ''}</div>
      <div class="mut">Scope: ${a.scope.from ? when(a.scope.from) : 'any'} – ${a.scope.to ? when(a.scope.to) : 'now'}${a.scope.history ? ' · channel history paged' : ''}${a.scope.roots ? ` · roots ${esc(a.scope.roots.join(' '))}` : ''} · started by ${esc(a.by ?? '?')} ${when(a.created)}</div>
      ${a.state === 'paused' ? `<form method="post" action="/audit/${a.id}/continue" class="row"><label>More calls <input name="budget" type="number" min="1" step="1" required style="max-width:8rem"></label><button>Continue</button></form>` : ''}
      ${['running', 'paused'].includes(a.state) ? `<form method="post" action="/audit/${a.id}/cancel"><button>Cancel</button></form>` : ''}
      <h3 style="margin-top:.6rem">Findings (nothing opened yet)</h3>
      ${byRoot.size ? `<form method="post" action="/audit/${a.id}/apply"><table>${[...byRoot].map(([root, fs]) => `<tr><td><label><input type="checkbox" name="roots" value="${esc(root)}" style="width:auto"> ${esc(root)}</label>${fs[0].request ? ` <a href="/request/${enc(fs[0].request)}">request</a>` : ' <span class="mut">not kept here</span>'}</td><td>${fs.map(f => `<div>${slackTime(f.reply)} ${esc(f.text)} <span class="mut">${f.opens ? `would open a decision (after ${esc(f.prior?.site ?? '?')}'s delivery)` : esc(f.why)}</span></div>`).join('')}</td></tr>`).join('')}</table>
        <div class="row"><label>Apply budget <input name="budget" type="number" min="1" step="1" required style="max-width:8rem" value="${byRoot.size * 2 + 1}"></label><button class="primary">Apply selected</button></div>
        <div class="mut">Each selected thread is read again with this site's own access; current membership, the reply, the delivery it follows and any handling by another site are checked again. Nothing accepted, executed or delivered repeats.</div></form>` : '<div class="mut">None so far.</div>'}
      ${a.apply ? `<h3>Applied (${a.apply.used}/${a.apply.budget} calls)</h3><table>${a.apply.results.map(r => `<tr><td>${esc(r.root)}</td><td>${esc(r.result)}${(r.replies ?? []).map(x => `<div class="mut">${esc(x.reply)}: ${esc(x.result)}</div>`).join('')}</td></tr>`).join('')}</table>` : ''}
      <h3>Inspected</h3><table>${insp.map(i => `<tr><td>${esc(i.root)}</td><td>${i.pages} page(s), ${i.messages} message(s)${i.error ? ` <span class="err">${esc(i.error)}</span>` : ''} · ${i.findings} finding(s)</td></tr>`).join('') || '<tr><td class="mut">none yet</td></tr>'}</table>
      ${unchecked.length ? `<h3>Not inspected (${unchecked.length})</h3><div class="mut">${unchecked.slice(0, 200).map(c => esc(c.ts)).join(' ')}${unchecked.length > 200 ? ' …' : ''}</div>` : ''}
      </div><p><a href="/#coverage">Back to coverage</a></p>`)
  }

  // The recovery preview of one thread: what the same classifier finds, before anything is written.
  const recoverPage = async q => {
    let v, err = null
    try { v = await engine.recover({ link: q.get('link'), channel: q.get('channel'), ts: q.get('ts'), apply: false }) } catch (e) { err = e.message }
    if (err) return page('Recover a thread', `<h1>Recover a thread</h1><p class="err">${esc(err)}</p><p><a href="/#coverage">Back</a></p>`)
    const rows = v.replies.map(x => `<tr><td class="mut">${slackTime(x.reply)}</td><td>${esc(x.text)}<div class="mut">${x.followup ? `follow-up after ${esc(x.prior?.site ?? '?')}'s delivery (${slackTime(x.prior?.completed)}${x.prior?.files?.length ? `, ${x.prior.files.length} file(s)` : ''})` : esc(x.why)}${x.handled ? ` · taken up by ${esc(x.handled.site)}` : ''}${x.existing ? ` · already here: <a href="/request/${enc(x.existing.id)}">${esc(x.existing.state)}</a>` : ''}</div></td><td>${x.opens ? '<b>opens a decision</b>' : ''}</td></tr>`).join('')
    return page('Recover a thread', `<h1>Recover a thread</h1><div class="card">
      <div>Channel ${esc(v.channel)} · root ${esc(v.root)} · ${v.known ? `request <a href="/request/${enc(v.request)}">${esc(v.request)}</a>` : 'not known here: applying records it (without a decision when another site already took it)'} · ${v.messages} repl${v.messages === 1 ? 'y' : 'ies'} read now</div>
      ${v.eligible.ok ? '' : `<div class="err">Not for this site: ${esc(v.eligible.why)}</div>`}
      <div class="mut">Deliveries: ${v.deliveries.map(d => `${esc(d.site)} ${slackTime(d.completed)}${d.followup ? ` (follow-up ${esc(d.followup)})` : ''}`).join('; ') || 'none complete'}</div>
      <table>${rows || '<tr><td class="mut">No reply of the requester.</td></tr>'}</table>
      <p class="mut">This preview changed nothing. Applying reads the thread once more through the same route as a live event and opens only what is still pending; repeating it opens nothing twice.</p>
      <form method="post" action="/recover"><input type="hidden" name="channel" value="${esc(v.channel)}"><input type="hidden" name="ts" value="${esc(v.root)}"><button class="primary"${v.replies.some(x => x.opens) || !v.known ? '' : ' disabled'}>Apply</button></form></div>`)
  }

  const filesOfPost = p => {
    const fs = ledger.postFiles(p.key)
    return fs.length ? `<table>${fs.map(f => `<tr><td>${esc(f.name)}</td><td>${esc(f.state)}${f.file_id ? ` <span class="mut">${esc(f.file_id)}</span>` : ''}${f.error ? ` <span class="err">${esc(f.error)}</span>` : ''}</td><td>${f.state !== 'shared' ? `<form method="post" action="/posts/${enc(p.key)}/files/${f.idx}/retry"><button>Retry</button></form>` : ''}</td></tr>`).join('')}</table>` : ''
  }

  // Files received from a participant, each beside the report it came with (the latest report of the same poster at or
  // before the file; a file that arrived first goes with that poster's first report).
  const filesFor = (id, pkey, reps) => {
    const mine = ledger.files(id).filter(f => f.pkey === pkey)
    const of = new Map(reps.map(x => [x.ts, []]))
    const loose = []
    for (const f of mine) {
      const rep = reps.filter(x => Number(x.ts) <= Number(f.msg_ts)).at(-1) ?? reps[0]
      if (rep) of.get(rep.ts).push(f); else loose.push(f)
    }
    return { of, loose }
  }
  const fileLink = (id, f) => `<li>${f.state === 'stored' ? `<a href="/request/${enc(id)}/file/${enc(f.file_id)}">${esc(f.name)}</a>` : esc(f.name)} <span class="mut">${esc(size(f.size))} · ${f.state === 'stored' ? 'kept here' : `${esc(f.state)}${f.error ? `: ${esc(f.error)}` : ''}`}</span></li>`

  // The input files of a revision (what the root post attaches), with what the request declares and a retry.
  const inputsHtml = (r, input, { retry = false } = {}) => {
    if (!input.files.length && !input.decl) return ''
    return `<div style="margin:.5rem 0"><b>Input files of revision r${r.revision}</b>${input.decl ? ` <span class="mut">(the request declares ${esc(input.decl.name)}, ${esc(size(input.decl.size))}, sha256 ${esc(input.decl.sha256.slice(0, 12))}…)</span>` : ''}
      ${input.files.length ? `<table>${input.files.map(f => `<tr><td>${f.origin ? `<span class="tag">${esc({ new: 'new', original: 'original input', prior: 'earlier result' }[f.origin])}</span> ` : ''}${f.state === 'stored' ? `<a href="/request/${enc(f.request_id ?? r.id)}/file/${enc(f.file_id)}">${esc(f.name)}</a>` : esc(f.name)}</td><td>${esc(size(f.size))}</td><td>${f.state === 'stored' ? `<span class="ok">kept here</span> <span class="mut">sha256 ${esc((f.sha256 ?? '').slice(0, 12))}…${input.decl ? (f.sha256 === input.decl.sha256 ? ' = declared' : ' ≠ declared') : ''}</span>` : `<span class="err">${esc(f.state === 'pending' ? 'not fetched yet' : f.state)}${f.error ? `: ${esc(f.error)}` : ''}</span>`}</td></tr>`).join('')}</table>` : ''}
      ${input.complete ? '' : `<div class="err">Not complete: ${esc(input.problem)}. The request cannot be accepted until it is.</div>${retry ? `<form method="post" action="/request/${enc(r.id)}/inputs/retry" style="margin-top:.3rem"><button>Read the post again and retry the input</button></form>` : ''}`}</div>`
  }

  const participantsHtml = (r, by) => {
    const ps = ledger.participants(r.id).filter(p => r.direction === 'out' || p.pkey !== SELF)
    if (!ps.length) return r.direction === 'out' ? '<div class="mut">No site has answered yet.</div>' : ''
    const reps = ledger.reports(r.id)
    const selectable = r.direction === 'out' && r.mode === 'select' && !ps.some(p => ['selected', 'working', 'reported', 'received'].includes(p.state))
    return ps.map(p => {
      const mine = reps.filter(x => x.pkey === p.pkey)
      const { of, loose } = filesFor(r.id, p.pkey, mine)
      return `<div class="card"><h3>${esc(p.site ?? p.pkey)} <span class="mut">(${esc(p.pkey)})</span> · <span class="state st-${p.state}">${esc(STATE_TEXT[p.state] ?? p.state)}</span></h3>
        <div class="mut">${p.offer_ts ? `offered ${slackTime(p.offer_ts)} · ` : ''}${p.accept_ts ? `accepted ${slackTime(p.accept_ts)} · ` : ''}${p.select_ts ? `selected ${slackTime(p.select_ts)}` : ''}</div>
        ${selectable && p.state === 'offered' ? `<form method="post" action="/request/${enc(r.id)}/select"><input type="hidden" name="pkey" value="${esc(p.pkey)}"><button class="primary">Select ${esc(p.site)}</button></form>` : ''}
        ${mine.map(x => reportHtml(r, x, of.get(x.ts))).join('')}
        ${loose.length ? `<div class="mut">Files that arrived before a report:</div><ul>${loose.map(f => fileLink(r.id, f)).join('')}</ul>` : ''}</div>`
    }).join('')
  }

  const reportHtml = (r, x, files = []) => {
    const links = JSON.parse(x.links ?? '[]')
    const ack = x.ack_ref ? `<div class="ok">Acknowledged by ${esc(x.ack_by)} ${when(x.ack_at)}${x.ack_via ? ` <span class="mut">(${esc(x.ack_via)})</span>` : ''}</div>` : ''
    const actions = r.direction === 'out' && !x.ack_ref ? `<form method="post" action="/request/${enc(r.id)}/ack" class="row"><input type="hidden" name="report" value="${esc(x.ts)}"><input name="text" placeholder="Optional words (default: “thanks”)" style="max-width:24rem"><button class="primary">Acknowledge ${esc(x.site)}'s report</button></form>
      <form method="post" action="/request/${enc(r.id)}/changes" class="row" style="margin-top:.3rem"><input type="hidden" name="report" value="${esc(x.ts)}"><input name="text" placeholder="What should change" style="max-width:24rem"><button>Request changes</button></form>` : ''
    return `<div style="margin-top:.5rem"><div class="mut">Report ${slackTime(x.ts)}${x.changes_ref ? ' · changes requested' : ''}</div><pre>${esc(x.text)}</pre>
      ${files.length ? `<div>Files:</div><ul>${files.map(f => fileLink(r.id, f)).join('')}</ul>` : ''}
      ${links.length ? `<div>Links:</div><ul>${links.map(l => `<li><a href="${esc(l.url)}">${esc(l.title ?? l.url)}</a></li>`).join('')}</ul>` : ''}${ack}${actions}</div>`
  }

  const promptsHtml = (r) => {
    const ps = ledger.prompts(r.id).filter(p => p.kind !== 'accept')
    if (!ps.length) return ''
    return `<h2>Questions and proposals</h2>${ps.map(p => {
      const src = JSON.parse(p.source ?? '{}')
      const choices = JSON.parse(p.choices ?? '[]')
      const open = p.state === 'open'
      const form = !open ? '' : p.kind === 'proposal'
        ? `<form method="post" action="/request/${enc(r.id)}/answer"><input type="hidden" name="prompt" value="${p.id}"><input name="text" placeholder="Optional words to the intake"><div class="row" style="margin-top:.3rem"><button class="primary" name="decision" value="approve">Approve proposal ${esc(p.label)} (creates the project)</button><button name="decision" value="decline">Decline</button></div></form>`
        : `<form method="post" action="/request/${enc(r.id)}/answer"><input type="hidden" name="prompt" value="${p.id}"><textarea name="text" rows="2" placeholder="Your answer"></textarea><button class="primary" style="margin-top:.3rem">Answer ${esc(p.label)}</button></form>`
      return `<div class="card"><b>${p.kind === 'proposal' ? `New-project proposal ${esc(p.label)} (second approval, this page only)` : `${esc(p.label)} · question`}</b> · <span class="mut">${esc(p.state)}${src.run ? ` · run ${esc(src.run)}` : ''}${p.post_ts ? ` · shown in Slack ${slackTime(p.post_ts)}` : ''}</span>
        <pre>${esc(p.text)}</pre>${choices.length ? `<div class="mut">Choices: ${choices.map(esc).join(' / ')}</div>` : ''}${p.answer ? `<div class="mut">Answer: ${esc(p.answer)}</div>` : ''}${form}</div>`
    }).join('')}`
  }

  const detail = async (id) => {
    const r = ledger.request(id)
    if (!r) return null
    const c = config.get()
    const thread = ledger.thread(r.channel, r.root_ts)
    const revs = ledger.revisions(id)
    const by = await owner()
    const s = ledger.self(id)
    let decide = ''
    const input = r.direction === 'in' ? engine.inputs(r) : null
    const frozen = JSON.parse(s?.approved_inputs ?? '[]')
    if (r.direction === 'in' && ['candidate', 'changes-requested'].includes(s?.state)) {
      const draft = { ...s, approved_text: r.body, approved_by: by, approved_revision: r.revision, approved_inputs: JSON.stringify(input.files.map(f => ({ name: f.name, size: f.size, sha256: f.sha256 ?? '(not kept yet)', url: engine.fileUrl(id, f.file_id), origin: f.origin }))) }
      const preview = r.parent ? followupSubmissionText(r, draft, { mySite: c.site, parent: ledger.request(r.parent), prior: JSON.parse(r.prior ?? '{}') }) : submissionText(r, draft, { mySite: c.site })
      decide = `<h2>Decide</h2><div class="card">
        <p>Request revision <b>r${r.revision}</b> · ${esc(MODES[r.mode] ?? r.mode)}</p>
        <p>Intake agent: <b>${esc(c.intake ?? '(none set: Settings)')}</b><br><span class="mut">It decides after your acceptance whether to answer directly, ask one of this site's workflows or propose a new project (which needs your second approval here).</span><br>
        It may ask any workflow of this site that takes requests, or propose a new project.</p>
        <form method="post" action="/request/${enc(id)}/accept"><input type="hidden" name="revision" value="${r.revision}">
          <p class="mut">${r.parent ? `A follow-up: ${r.mode === 'all' ? 'every site whose owner accepts it does the work' : 'the first site whose acceptance naming this reply reaches the thread takes it'}. Accept posts “Follow-up accepted by ${esc(c.site)} (reply ${esc(r.reply_ts)})” in the thread and starts; the earlier delivery stays as it is. Pass affects only this follow-up, on this site, and posts nothing.` : r.guest ? `A guest request: every site in the guest's channel sees it, and the first acceptance in the thread takes it. Accept posts a short “Accepted by ${esc(c.site)}” in the guest's thread and starts, unless another site accepted first. Your comment, questions and approvals stay on this site; the guest can only ask and read.` : r.mode === 'addressed' ? 'Addressed to this site: Accept says so in the thread and starts.' : r.mode === 'all' ? 'Open to all: Accept says so in the thread and starts at once, unless the requester closed recruitment first.' : 'Open, select one: Accept posts an offer; the run starts only after the requester selects this site.'} Nothing has started yet.</p>
          ${inputsHtml(r, input)}
          <input name="comment" placeholder="${r.guest ? 'Optional comment for the intake, kept with the approval (not posted to the guest)' : 'Optional comment, posted with the acceptance and kept with the approval'}">
          <div class="mut" style="margin-top:.4rem">Text that would be submitted to the intake (revision r${r.revision}):</div><pre>${esc(preview)}</pre>
          <div class="row"><button class="primary"${c.intake && input.complete ? '' : ' disabled'}>Accept r${r.revision}${input.files.length ? ` with ${input.files.length} input file${input.files.length > 1 ? 's' : ''}` : ''}</button></div></form>
        ${input.complete ? '' : `<form method="post" action="/request/${enc(id)}/inputs/retry" style="margin-top:.5rem" class="row"><button>Read the post again and retry the input</button><span class="mut">Fetches the attached file again with this site's bot.</span></form>`}
        <form method="post" action="/request/${enc(id)}/pass" style="margin-top:.5rem" class="row"><input name="reason" placeholder="Reason (optional, stays here)" style="max-width:24rem"><button>Pass</button></form></div>`
    }
    let own = ''
    if (r.direction === 'in' && s && !['candidate', 'other-site'].includes(s.state)) {
      const children = JSON.parse(s.children ?? '[]')
      const [ws, wf, run] = (s.run_ref ?? '').split('/')
      const myReps = ledger.reports(id).filter(x => x.pkey === SELF)
      const conv = s.conversation ? JSON.parse(s.conversation) : null
      own = `<h2>This site's part</h2><div class="card"><div class="state st-${s.state}">${esc(STATE_TEXT[s.state] ?? s.state)}</div>
        ${s.approved_by ? `<div class="mut">Approved by ${esc(s.approved_by)} at ${when(s.approved_at)}: revision r${s.approved_revision}${s.approval_via && s.approval_via !== 'page' ? ` (in Slack, ${esc(s.approval_via)})` : ' (on this page)'}${s.approval_comment ? `; comment: “${esc(s.approval_comment)}”` : ''}</div>` : ''}
        ${frozen.length ? `<div>Input approved with r${s.approved_revision}: ${frozen.map(f => `<a href="/request/${enc(id)}/file/${enc(f.file_id)}">${esc(f.name)}</a> <span class="mut">${esc(size(f.size))}, sha256 ${esc(f.sha256.slice(0, 12))}…</span>`).join('; ')}</div>` : ''}
        ${s.intake ? `<div>Intake: <code>${esc(s.intake)}</code>${s.route ? ` · route: <b>${esc(s.route)}</b>` : ''}</div>${s.route_why ? `<div class="mut">Why: ${esc(s.route_why)}</div>` : ''}` : ''}
        ${conv ? `<div>Taken in a conversation: <a href="${esc(roomUrl(conv.room))}" target="_blank" rel="noopener">${esc(conv.room)}</a> #${conv.message} · carried out by <code>${esc(conv.conductor)}</code> · no intake run</div>${conv.decision ? `<div class="mut">The owner's words: “${esc(conv.decision)}”</div>` : ''}${conv.notified && !conv.notified.ok ? `<div class="err">The conductor was not told that it is ready: ${esc(conv.notified.error)}${conv.notified.final ? ' (the room\'s next conductor finds it with tools/guild status)' : ' (retried)'}</div>` : ''}` : ''}
        ${s.run_ref ? `<div>Run: <a href="${esc(core.runPage(ws, wf, run))}">${esc(s.run_ref)}</a> · ${esc(s.run_status ?? '')} <span class="mut">(receipt ${esc(s.receipt)})</span></div>` : ''}
        ${children.length ? `<div>${conv ? 'Work commissioned in the conversation' : 'Delegated'}: ${children.map(ch => `${esc(ch.target ?? '')} → ${ch.page ? `<a href="${esc(ch.page)}">${esc(ch.ref)}</a>` : 'not yet bound'}${ch.state ? ` (${esc(ch.state)})` : ''}${ch.note ? ` <span class="mut">${esc(ch.note)}</span>` : ''}`).join('; ')}</div>` : ''}
        ${s.submit_error ? `<div class="err">Submission: ${esc(s.submit_error)}</div>` : ''}
        ${myReps.map(x => reportHtml(r, x)).join('')}
        ${ledger.postsOf(id).filter(p => ledger.postFiles(p.key).length).map(p => `<div class="mut">Files of ${esc(p.kind)}:</div>${filesOfPost(p)}`).join('')}</div>`
    }
    const canConfirm = r.direction === 'in' ? ['offered', 'reported', 'changes-requested'].includes(s?.state) : ledger.reports(id).some(x => !x.ack_ref)
    const ob = engine.owner()
    const isRequesterMsg = m => r.direction === 'in' ? m.user === r.author : ob && m.user === ob.user
    const openReps = ledger.reports(id).filter(x => !x.ack_ref)
    const threadHtml = thread.map(m => `<tr${r.reply_ts === m.ts ? ' style="outline:2px solid var(--warn)"' : ''}><td class="mut">${slackTime(m.ts)}</td><td>${(() => { const f = ledger.followupByReply(r.channel, m.ts); return f && f.id !== id ? `<a class="tag fu" href="/request/${enc(f.id)}">follow-up</a> ` : '' })()}<b>${esc(m.user === engine.me.user ? `${c.site} (this site)` : m.user === r.author ? 'requester' : m.site ?? m.user)}</b>${m.kind && m.kind !== 'comment' ? ` <span class="mut">· ${esc(m.kind)}${m.site ? ` ${esc(m.site)}` : ''}</span>` : ''}${m.deleted ? ' <span class="mut">(deleted)</span>' : ''}<pre>${esc(m.text)}</pre>
      ${canConfirm && isRequesterMsg(m) && m.kind !== 'command' ? `<form method="post" action="/request/${enc(id)}/confirm" class="row"><input type="hidden" name="ts" value="${esc(m.ts)}">${r.direction === 'in' && s?.state === 'offered' ? '<button name="as" value="selection">Read as selecting this site</button>' : `${openReps.length > 1 || r.direction === 'out' ? `<select name="report" style="max-width:16rem">${openReps.map(x => `<option value="${esc(x.ts)}">report from ${esc(x.site)} ${slackTime(x.ts)}</option>`).join('')}</select>` : ''}<button name="as" value="acknowledgement">Read as acknowledgement</button><button name="as" value="changes">Read as changes requested</button>`}</form>` : ''}</td></tr>`).join('')
    const cmds = ledger.commands(id)
    const apps = ledger.approvals(id)
    const close = r.direction === 'out' && r.mode !== 'addressed' && r.recruit !== 'closed'
      ? `<form method="post" action="/request/${enc(id)}/close" class="row" style="margin-top:.4rem"><button>Close recruitment</button><span class="mut">Posts “Closed” in the thread: sites that have not accepted stop; accepted work still reports.</span></form>` : ''
    const fu = r.parent ? engine.followupContext(r) : null
    const kids = !r.parent ? ledger.followups(id) : []
    const fuHtml = fu ? `<div class="card"><b>The earlier round</b>
        <div class="mut">Original request ${fu.original ? `<a href="/request/${enc(fu.original.id)}">${esc(fu.original.id)}</a> (r${fu.original.revision}, this site: ${esc(STATE_TEXT[fu.original.state] ?? fu.original.state)})${fu.original.link ? ` · <a href="${esc(fu.original.link)}">open in Slack</a>` : ''}` : esc(fu.parent)}</div>
        ${fu.original ? `<pre>${esc(fu.original.text)}</pre>${fu.original.inputs.length ? `<div class="mut">Its input: ${fu.original.inputs.map(f => `${esc(f.name)} (${esc(size(f.size))})`).join(', ')}</div>` : ''}` : ''}
        <div style="margin-top:.4rem">Delivered by <b>${esc(fu.prior.site ?? '?')}</b>${fu.prior.bySelf ? ' (this site)' : ''} · completed ${when(fu.prior.completed)}${fu.prior.followup ? ` · for the follow-up ${esc(fu.prior.followup)}` : ''}${fu.prior.acknowledged ? ' · acknowledged' : ''}${fu.prior.files.length ? ` · files: ${fu.prior.files.map(f => esc(f.name)).join(', ')}` : ''}</div>
        ${fu.prior.text ? `<details><summary class="mut">The earlier result</summary><pre>${esc(fu.prior.text)}</pre></details>` : ''}
        ${fu.siblings.length ? `<div class="mut" style="margin-top:.4rem">Other replies of the requester after a delivery: ${fu.siblings.map(x => `<a href="/request/${enc(x.id)}">${esc(slackTime(x.reply))}</a> ${esc(STATE_TEXT[x.state] ?? x.state)} “${esc(x.text)}”`).join(' · ')}</div>` : ''}</div>` : ''
    const kidsHtml = kids.length ? `<h2>Follow-ups</h2>${kids.map(k => `<div class="card"><a href="/request/${enc(k.id)}"><b>${esc(short(k.body, 100))}</b></a><div class="mut">reply ${slackTime(k.reply_ts)} · <span class="state st-${esc(ledger.self(k.id)?.state ?? k.state)}">${esc(STATE_TEXT[ledger.self(k.id)?.state ?? k.state] ?? k.state)}</span>${k.taken_by ? ` · taken by ${esc(k.taken_by)}` : ''}</div></div>`).join('')}` : ''
    const changed = r.changed ? JSON.parse(r.changed) : null
    return page('Guild request', `<h1>${r.parent ? 'Guild follow-up' : r.direction === 'in' ? 'Guild request' : "This site's request"}</h1>
      ${changed ? `<div class="card err">The requester ${esc(changed.what)} this reply after this site accepted it (${when(changed.at)}${changed.revision ? `, now r${changed.revision}` : ''}). The accepted text and files stay as approved; review what changed.</div>` : ''}
      <div class="card"><div class="state st-${r.state}">${esc(STATE_TEXT[r.state] ?? r.state)}</div>
        <div class="mut">${esc(MODES[r.mode] ?? r.mode ?? '')}${r.mode !== 'addressed' ? ` · recruitment ${esc(r.recruit)}${r.close_ts ? ` ${slackTime(r.close_ts)}` : ''}` : ''}</div>
        <div class="mut">Source: <b>${esc(sourceOf(r))}</b>${r.guest ? ` · bot ${esc(r.author)} · use-only: decided and answered on this page` : ''}</div>
        ${r.parent ? '<div class="mut">The requester replied after the delivery: their new words first, the earlier round below.</div>' : ''}
        <div class="mut">${r.direction === 'in' ? `Requester: ${esc(r.author_name ?? r.author)}${r.author_site && !r.guest ? ` (site ${esc(r.author_site)})` : ''}${r.to_site ? ` · addressed to ${esc(r.to_site)}` : ''}` : `Posted by ${esc(r.posted_by ?? r.author_name ?? c.site)}${r.to_site ? ` to ${esc(r.to_site)}` : ''}`} · ${slackTime(r.root_ts)}${r.permalink ? ` · <a href="${esc(r.permalink)}">open in Slack</a>` : ''}</div>
        <pre>${esc(r.body)}</pre>${revs.length > 1 ? `<div class="mut">Edited: revision r${r.revision} of ${revs.length}.</div>` : ''}
        ${r.direction === 'in' ? `<div class="row" style="margin-top:.4rem"><a href="${esc(discussUrl(r))}" target="_blank" rel="noopener">Discuss r${r.revision} with Ponderer in a new conversation ↗</a><span class="mut">Prepares a draft citing this revision; nothing is posted, accepted or read by an agent until you send it.</span></div>` : ''}
        ${r.notice_state && r.notice_state !== 'active' && r.notice_state !== 'withdrawn' ? `<div class="mut">Notice ${esc(r.notice_state)}</div>` : ''}${close}
        ${r.direction === 'out' && r.state !== 'withdrawn' ? `<form method="post" action="/request/${enc(id)}/followup" class="row" style="margin-top:.4rem"><input name="text" placeholder="A follow-up to the sites (posted in the thread as this site's request)" style="max-width:32rem"><button>Post follow-up</button></form>` : ''}</div>
      ${fuHtml}${decide}${own}${promptsHtml(r)}${kidsHtml}
      ${r.direction === 'out' ? '<h2>Sites</h2>' : ledger.participants(id).some(p => p.pkey !== SELF) ? '<h2>Other sites in this thread</h2>' : ''}${participantsHtml(r, by)}
      <h2>Thread</h2>${thread.length ? `<table>${threadHtml}</table>` : '<div class="mut">No replies.</div>'}
      ${apps.length ? `<h2>Approvals</h2><table>${apps.map(a => `<tr><td class="mut">${when(a.at)}</td><td>${esc(a.kind === 'proposal' ? `new-project proposal ${a.subject}` : `request ${a.subject}`)}: <b>${esc(a.decision)}</b> by ${esc(a.by)} <span class="mut">(${esc(a.via)})</span>${a.comment ? `<pre>${esc(a.comment)}</pre>` : ''}</td></tr>`).join('')}</table>` : ''}
      ${cmds.length ? `<h2>Commands in Slack</h2><table>${cmds.map(x => `<tr><td class="mut">${slackTime(x.ts)}</td><td>${esc(x.user)} · ${esc(x.verb)}${x.target ? ` ${esc(x.target)}` : ''}: <b>${esc(x.outcome)}</b>${x.detail ? ` <span class="mut">${esc(x.detail)}</span>` : ''}</td></tr>`).join('')}</table>` : ''}
      <h2>Timeline</h2><table>${ledger.timeline(id).map(t => `<tr><td class="mut" style="white-space:nowrap">${when(t.at)}</td><td>${esc(t.what)}</td></tr>`).join('')}</table>`)
  }

  const settings = async (msg = '') => {
    const c = config.get()
    let all = []
    try { all = await core.intakeWorkflows() } catch (e) { msg += ` Workflows could not be read: ${e.message}` }
    let chans = []
    try { chans = await engine.slack.all('users.conversations', { types: 'public_channel,private_channel', exclude_archived: true }, 'channels') } catch (e) { msg += ` Channels: ${e.message}` }
    const ob = engine.owner()
    return page('Guild settings', `<h1>Settings</h1>${msg ? `<p class="err">${esc(msg)}</p>` : ''}
      <form method="post" action="/settings" class="card">
        <label>Site name <span class="mut">(how this site is named in the guild channel: letters, digits, . _ -)</span><input name="site" value="${esc(c.site ?? '')}" required pattern="[A-Za-z0-9][A-Za-z0-9._-]{0,63}"></label>
        <label style="display:block;margin-top:.6rem">Guild channel <span class="mut">(channels the bot was invited to)</span>
          <select name="channel">${chans.map(ch => `<option value="${esc(ch.id)}|${esc(ch.name)}"${ch.id === c.channel ? ' selected' : ''}>#${esc(ch.name)}</option>`).join('') || '<option value="">(invite the bot to the guild channel first)</option>'}</select></label>
        <label style="display:block;margin-top:.6rem">Intake agent <span class="mut">(the workflow an accepted request is submitted to; it also needs the <code>agguild</code> submitter in submitters.json)</span>
          <select name="intake">${all.map(w => `<option value="${esc(w.id)}"${w.id === c.intake ? ' selected' : ''}>${esc(w.id)} — ${esc(short(w.when || w.intent, 80))}</option>`).join('')}</select></label>
        <label style="display:block;margin-top:.6rem">Page address <span class="mut">(optional: the address other computers use to open this page, e.g. <code>http://&lt;public_host&gt;:8796/</code>. Links in notices and Slack posts use it; empty means the address the core reports, now ${esc(c.publicUrl ?? 'unknown')})</span><input name="baseUrl" value="${esc(c.baseUrl ?? '')}" placeholder="http://192.0.2.10:8796/" pattern="https?://.+"></label>
        <div class="row" style="margin-top:.6rem"><button class="primary">Save</button></div></form>
      <h2>Guest channels</h2><div class="card"><div class="mut">Every private channel this site's bot was invited to, other than the guild channel, is a guest channel: whoever the workspace's administrator put there may ask ${esc(c.site ?? 'this site')} for work with a request addressed to it, and can only ask and read (guide/guest-admin.md). You decide each request here. To stop taking requests from a channel, remove this site's bot from it in Slack.</div>
        ${engine.guestChannels.size ? `<ul>${[...engine.guestChannels].map(([id, name]) => `<li>#${esc(name)} <span class="mut">${esc(id)}</span></li>`).join('')}</ul>` : '<div class="mut" style="margin-top:.4rem">This site\'s bot is in no private channel besides the guild channel.</div>'}</div>
      <h2>Owner in Slack</h2><div class="card">${ob ? `Slack member <b>${esc(ob.user)}</b> in workspace <b>${esc(ob.team)}</b> acts for <b>${esc(ob.person)}</b> (since ${when(ob.since)}). Commands they post to <code>@${esc(engine.me.name ?? 'this bot')}</code> in a request's thread count; earlier messages never do.` : 'No owner is registered: requests are decided on this page only.'}
        <div class="mut" style="margin-top:.4rem">Set, replace or remove it on this host only: <code>node service/owner.mjs set --team ${esc(engine.me.team ?? 'T…')} --user U… [--person …]</code> · <code>node service/owner.mjs remove</code> (run in the service's checkout; guide/setup.md).</div></div>`)
  }

  const json = (res, code, body) => { res.writeHead(code, { 'content-type': 'application/json', 'access-control-allow-origin': '*' }); res.end(JSON.stringify(body)) }
  const html = (res, code, body) => { res.writeHead(code, { 'content-type': 'text/html; charset=utf-8' }); res.end(body) }
  const readBody = req => new Promise((ok, no) => { let b = ''; req.on('data', d => { b += d; if (b.length > 512 * 1024) no(new Error('too large')) }); req.on('end', () => ok(b)) })

  // guild-reopen p2: Slack calls made for a page action are counted under owner:<action> (not 'other').
  const server = createServer((req, res) => engine.slack.as(req.method === 'POST' ? `owner:${(req.url ?? '').split('?')[0].split('/').filter(Boolean).slice(-1)[0] ?? '-'}` : 'page', () => handle(req, res)))
  const handle = async (req, res) => {
    const url = new URL(req.url, 'http://x')
    const p = url.pathname.replace(/\/+$/, '') || '/'
    const wantsJson = (req.headers.accept ?? '').includes('application/json') || (req.headers['content-type'] ?? '').includes('application/json')
    try {
      if (req.method === 'GET') {
        if (p === '/health') return json(res, 200, { ok: true, ...status() })
        if (p === '/') return html(res, 200, list())
        if (p === '/settings') return html(res, 200, await settings())
        if (p === '/api/requests') return json(res, 200, { site: config.get().site, requests: ledger.requests(), undelivered: ledger.undelivered() })
        // ensure_notification p3: the owner's requests in agdev's provider contract (project.yaml services.guild.requests)
        if (p === '/api/person-requests') {
          try { return json(res, 200, { schema: 'agdev.person-requests.v1', complete: true, at: new Date().toISOString(), requests: engine.ownerRequests() }) }
          catch (e) { return json(res, 500, { schema: 'agdev.person-requests.v1', complete: false, error: e.message }) }
        }
        if (p === '/api/notices/reconcile') return json(res, 200, await engine.reconcileNotices())
        if (p === '/recover') return html(res, 200, await recoverPage(url.searchParams))
        if (p === '/api/recover') return json(res, 200, await engine.recover({ link: url.searchParams.get('link'), channel: url.searchParams.get('channel'), ts: url.searchParams.get('ts'), apply: false }))
        if (p === '/api/coverage') {
          const sum = coverage.summary({ before: url.searchParams.get('before'), limit: Math.min(Number(url.searchParams.get('limit') ?? 50) || 50, 500) })
          return json(res, 200, { ...sum, threads: ledger.threadFetches(), failedEvents: ledger.failedEvents(), migration: JSON.parse(ledger.get('fu_migration') ?? 'null'), slack: engine.slack.calls(), calls: ledger.callCounts(),
            note: sum.mode === 'standalone' ? 'Standalone: completed threads are never read on a schedule, at a restart or a reconnect; a reply missed in a gap is found only by naming its thread (POST /api/recover) or by an owner-started audit with a hard budget (POST /api/audits).' : 'Observations from the configured independent source are verified with this site\'s own Slack access; intervals it did not cover stay unknown.' })
        }
        if (p === '/coverage') return html(res, 200, page('Coverage', `<h1>Coverage and recovery</h1>${coverageHtml({ full: true, before: url.searchParams.get('before') })}`))
        if (p === '/audit/new') return html(res, 200, auditNewPage(url.searchParams))
        if (p === '/api/audits') return json(res, 200, { audits: coverage.audits(50) })
        if (p === '/api/audits/estimate') return json(res, 200, coverage.estimate({ channel: url.searchParams.get('channel'), gap: url.searchParams.get('gap'), from: url.searchParams.get('from'), to: url.searchParams.get('to'), history: url.searchParams.get('history') === '1', roots: url.searchParams.get('roots')?.split(/[\s,]+/).filter(Boolean) || null }))
        { const m = /^\/(api\/)?audits?\/(\d+)$/.exec(p); if (m) return m[1] ? json(res, 200, coverage.audit(m[2])) : html(res, 200, auditPage(m[2])) }
        if (p === '/api/guests') return json(res, 200, { channels: [...engine.guestChannels].map(([id, name]) => ({ id, name })) })
        let m
        if ((m = /^\/api\/requests\/([^/]+)\/citation$/.exec(p))) return json(res, 200, engine.citation(decodeURIComponent(m[1]), url.searchParams.get('revision')))
        if ((m = /^\/api\/requests\/([^/]+)\/inputs$/.exec(p))) return json(res, 200, engine.inputFiles(decodeURIComponent(m[1]), url.searchParams.get('revision')))
        if ((m = /^\/api\/requests\/([^/]+)$/.exec(p))) {
          const id = decodeURIComponent(m[1]); const r = ledger.request(id)
          return r ? json(res, 200, { request: r, participants: ledger.participants(id), reports: ledger.reports(id), input: r.direction === 'in' ? engine.inputs(r) : null, files: ledger.files(id), prompts: ledger.prompts(id), approvals: ledger.approvals(id), commands: ledger.commands(id), thread: ledger.thread(r.channel, r.root_ts), timeline: ledger.timeline(id), posts: ledger.postsOf(id).map(x => ({ ...x, files: ledger.postFiles(x.key) })) }) : json(res, 404, { error: 'no such request' })
        }
        if ((m = /^\/request\/([^/]+)\/file\/([^/]+)$/.exec(p))) {
          const f = ledger.file(decodeURIComponent(m[2]))
          if (!f || f.request_id !== decodeURIComponent(m[1]) || f.state !== 'stored') return html(res, 404, page('Not found', '<p>No such file here (yet).</p>'))
          const root = resolve(dataDir, 'files'), abs = resolve(root, f.path)
          if (!abs.startsWith(root + sep)) return html(res, 404, page('Not found', '<p>No such file.</p>'))
          res.writeHead(200, { 'content-type': f.mimetype ?? 'application/octet-stream', 'content-length': statSync(abs).size, 'content-disposition': `attachment; filename*=UTF-8''${enc(f.name)}` })
          return createReadStream(abs).pipe(res)
        }
        if ((m = /^\/request\/([^/]+)$/.exec(p))) { const h = await detail(decodeURIComponent(m[1])); return h ? html(res, 200, h) : html(res, 404, page('Not found', '<p>No such request here.</p>')) }
        return html(res, 404, page('Not found', '<p>Nothing here.</p>'))
      }
      if (req.method !== 'POST') return json(res, 405, { error: 'GET or POST' })
      const raw = await readBody(req)
      const f = (req.headers['content-type'] ?? '').includes('application/json') ? JSON.parse(raw || '{}') : Object.fromEntries(new URLSearchParams(raw))
      const form = new URLSearchParams((req.headers['content-type'] ?? '').includes('application/json') ? '' : raw)
      const by = f.by ?? await owner()
      const back = (to, body) => wantsJson ? json(res, 200, body ?? { ok: true }) : (res.writeHead(303, { location: to }), res.end())
      let m0
      if (p === '/settings') {
        const [channel, channelName] = (f.channel ?? '').split('|')
        config.save({ site: (f.site ?? '').trim().toLowerCase() || null, ...(channel ? { channel, channelName } : {}), intake: f.intake || null, baseUrl: (f.baseUrl ?? '').trim() || null })
        { const b = config.get().baseUrl; if (b) config.save({ publicUrl: b.endsWith('/') ? b : b + '/' }) }  // cleared: the next address check restores the core's
        log(`settings saved by ${by}: site ${config.get().site}, channel ${config.get().channel}, intake ${config.get().intake}`)
        engine.reconcile().catch(e => log(`reconcile: ${e.message}`))
        return back('/settings')
      }
      if (p === '/api/notices/reconcile') return json(res, 200, await engine.reconcileNotices({ apply: true }))
      // guild-reopen p2: owner-initiated audits (hard budget), explicit feed reads
      if (p === '/api/audits') {
        const roots = Array.isArray(f.roots) ? f.roots : (f.roots ?? '').split(/[\s,]+/).filter(Boolean)
        const a = coverage.startAudit({ channel: f.channel, gap: f.gap || null, from: f.from || null, to: f.to || null, history: f.history === true || f.history === '1', roots: roots.length ? roots : null, budget: f.budget, by })
        log(`audit #${a.id} started by ${by}: ${a.channel}, budget ${a.budget}`)
        return back(`/audit/${a.id}`, { audit: a })
      }
      if ((m0 = /^\/(?:api\/)?audits?\/(\d+)\/(continue|cancel|apply)$/.exec(p))) {
        const id = m0[1]
        if (m0[2] === 'continue') return back(`/audit/${id}`, { audit: coverage.continueAudit(id, { budget: f.budget, by }) })
        if (m0[2] === 'cancel') return back(`/audit/${id}`, { audit: coverage.cancelAudit(id) })
        const roots = Array.isArray(f.roots) ? f.roots : form.getAll('roots').length ? form.getAll('roots') : (f.roots ?? '').split(/[\s,]+/).filter(Boolean)
        return back(`/audit/${id}`, { audit: await coverage.applyAudit(id, { roots, budget: f.budget, by }) })
      }
      if (p === '/api/feed/consume') return json(res, 200, coverage.consume())
      if (p === '/recover' || p === '/api/recover') {
        const out = await engine.recover({ link: f.link, channel: f.channel, ts: f.ts, apply: true, by })
        return back(out.followups?.length ? `/request/${enc(out.followups.at(-1).id)}` : out.request ? `/request/${enc(out.request)}` : '/#coverage', out)
      }
      if (p === '/api/requests') { const r = await engine.postRequest({ text: f.text, to: f.mode === 'addressed' || (!f.mode && f.to) ? f.to : null, mode: f.mode, by }); return back('/', { post: r }) }
      let m
      if ((m = /^\/posts\/([^/]+)\/files\/(\d+)\/retry$/.exec(p))) { const k = decodeURIComponent(m[1]); await engine.retryFile(k, m[2]); const post = ledger.post(k); return back(post?.request_id ? `/request/${enc(post.request_id)}` : '/') }
      // A conversation's acceptance (agguild p5): the work it commissioned and its report.
      if ((m = /^\/api\/requests\/([^/]+)\/work$/.exec(p))) return json(res, 200, engine.work(decodeURIComponent(m[1]), { ref: f.ref, target: f.target, delegation: f.delegation, note: f.note, by: f.by }))
      if ((m = /^\/api\/requests\/([^/]+)\/report$/.exec(p))) return json(res, 200, await engine.deliverResult(decodeURIComponent(m[1]), { summary: f.summary, files: f.files ?? [], bundles: f.bundles ?? [], links: f.links ?? [], by: f.by }))
      if ((m = /^\/(?:api\/)?requests?\/([^/]+)\/followup$/.exec(p))) { const id = decodeURIComponent(m[1]); const post = await engine.postFollowup(id, { text: f.text, by }); return back(`/request/${enc(id)}`, { post }) }
      if ((m = /^\/(?:api\/)?requests?\/([^/]+)\/inputs\/retry$/.exec(p))) { const id = decodeURIComponent(m[1]); const input = await engine.retryInputs(id); return back(`/request/${enc(id)}`, { input }) }
      if ((m = /^\/(?:api\/)?requests?\/([^/]+)\/(accept|pass|select|ack|changes|confirm|close|answer)$/.exec(p))) {
        const id = decodeURIComponent(m[1])
        const act = m[2]
        let out = null
        if (act === 'accept') out = await engine.accept(id, { revision: f.revision, by, comment: f.comment?.trim() || null, via: 'page', conversation: f.conversation ?? null })
        if (act === 'pass') await engine.pass(id, { by, reason: f.reason })
        if (act === 'select') await engine.select(id, { site: f.site, pkey: f.pkey, by })
        if (act === 'ack') out = await engine.acknowledge(id, { report: f.report, by, text: f.text })
        if (act === 'changes') await engine.requestChanges(id, { report: f.report, by, text: f.text })
        if (act === 'confirm') await engine.confirm(id, { ts: f.ts, as: f.as, by, report: f.report })
        if (act === 'close') await engine.close(id, { by })
        if (act === 'answer') out = await engine.answerOnPage(id, f.prompt, { text: f.text, decision: f.decision, by })
        return back(`/request/${enc(id)}`, { request: ledger.request(id), result: out })
      }
      return json(res, 404, { error: 'no such action' })
    } catch (e) {
      const code = e.status ?? 500
      if (code >= 500) log(`${req.method} ${p}: ${e.stack ?? e.message}`)
      return wantsJson ? json(res, code, { error: e.message }) : html(res, code, page('Not done', `<p class="err">${esc(e.message)}</p><p><a href="javascript:history.back()">Back</a></p>`))
    }
  }
  server.listen(port, '0.0.0.0', () => log(`pages on port ${port}`))
  return server
}

function short(s, n) { const t = (s ?? '').replace(/\s+/g, ' ').trim(); return t.length > n ? `${t.slice(0, n - 1)}…` : t }
