// What this site's owner must do in the guild, read from the local ledger only (ensure_notification p3).
//
// Two views of the same facts:
// - personRequests(): the requests the owner is needed for, served at GET /api/person-requests in agdev's provider
//   contract (agdev core docs/person-requests.md *Service providers*). WFE's collector reads it; this never reads WFE's
//   aggregate (the engine already consumes WFE's questions, so that would loop).
// - noticeWanted(): whether the request's notice in signaller should be active now. Notices are information (お知らせ):
//   they cover optional offers too; the repair compares them with this and withdraws only what the facts say is over.
//
// Who needs the owner, and why:
// - An incoming request this site may take (not the owner's own post, still open, this site's part candidate or
//   changes-requested): accept or pass. The owner's instruction (agguild p1): requests are never taken automatically;
//   they are shown to the owner and start only on their explicit approval. Bound to the revision shown.
// - A report another site delivered on the owner's own request, neither acknowledged nor answered with changes: only
//   the requester judges the result, and the reporting site waits for "received" or changes.
// - A question or new-project proposal from the run working on an accepted request: the run's own question (its WFE
//   ID, `alias`): WFE lists it once; this page is its specialized action (the proposal's second approval).
// - A follow-up (guild-reopen p1): the requester replied after a completed delivery. It is a request of its own (its id
//   <original>:<reply ts>, its own opening r<revision> — an edit of the reply is a new opening), decided like a new one.
// Optional, never listed: offers on the owner's select-one request (choosing is the requester's option, not a duty),
// the owner's own post seen as incoming, requests taken by another site, closed, withdrawn or addressed elsewhere, and
// anything of a guest beyond accepting their request (a guest acknowledges nothing).
import { SELF } from './ledger.mjs'

const OWNER_CLAUSE = 'agguild p1 braindump: requests are not taken automatically; each one this site could take is shown to the owner and starts only on their explicit approval'
const short = (t, n) => { const s = String(t ?? '').replace(/\s+/g, ' ').trim(); return s.length > n ? `${s.slice(0, n - 1)}…` : s }

// Whether an incoming request is still open to this site (the same checks accept() makes).
function openToThisSite(r) {
  if (r.direction !== 'in' || ['withdrawn', 'other-site'].includes(r.state)) return false
  if (r.mode === 'guest' && r.taken_by) return false
  if (r.recruit === 'closed' && !['addressed', 'guest'].includes(r.mode)) return false
  return true
}
const deciding = s => ['candidate', 'changes-requested'].includes(s?.state)

export function personRequests(ledger, { owner, pageUrl }) {
  const out = []
  for (const r of ledger.attention()) { // indexed: never the whole completed history
    const page = pageUrl(r.id)
    if (r.direction === 'in') {
      const s = ledger.self(r.id)
      const own = !!owner && r.author === owner.user
      if (openToThisSite(r) && deciding(s) && !own && r.parent) {
        const parent = ledger.request(r.parent)
        const prior = JSON.parse(r.prior ?? '{}')
        const ch = s.state === 'changes-requested' ? ledger.reports(r.id).filter(x => x.pkey === SELF && x.changes_ref).at(-1)?.changes_ref : null
        out.push({
          id: r.id, opening: `r${r.revision}${ch ? `.ch${ch}` : ''}`, revision: `r${r.revision}`, kind: 'decision',
          text: `${ch ? 'Changes were requested on this site\'s follow-up report: take it up again or pass' : 'Accept or pass'} — follow-up from ${short(r.author_name ?? r.author, 40)}${r.guest && !/\(guest\)$/.test(r.author_name ?? '') ? ' (guest)' : ''}: “${short(r.body, 90)}” · after ${prior.site ? `${prior.site}'s` : 'the'} delivery of “${short(parent?.body, 50)}”`,
          since: r.created, waits: 'nothing starts on this site until the owner accepts; the earlier delivery stays complete', affects: [`guild request ${r.root_ts}`, `reply ${r.reply_ts}`],
          assignment: { basis: 'reserved', reason: 'the owner asked to see every guild request this site could take and to approve it explicitly before anything starts; a reply after delivery is new work', evidence: [OWNER_CLAUSE, `reply ${r.reply_ts} in guild request ${r.root_ts}, revision r${r.revision}`, ...(r.permalink ? [r.permalink] : [])] },
          action: { url: page, label: 'Accept or pass the follow-up on the guild page' },
        })
      } else if (openToThisSite(r) && deciding(s) && !own) {
        const ch = s.state === 'changes-requested' ? ledger.reports(r.id).filter(x => x.pkey === SELF && x.changes_ref).at(-1)?.changes_ref : null
        out.push({
          id: r.id, opening: `r${r.revision}${ch ? `.ch${ch}` : ''}`, revision: `r${r.revision}`, kind: 'decision',
          text: `${ch ? 'Changes were requested on this site\'s report: take it up again or pass' : 'Accept or pass'} — guild request from ${short(r.author_name ?? r.author, 40)}${r.guest ? ' (guest)' : ''}, ${r.mode ?? 'select'}, revision r${r.revision}: “${short(r.body, 90)}”`,
          since: r.updated, waits: 'nothing starts on this site until the owner accepts', affects: [`guild request ${r.root_ts}`],
          assignment: { basis: 'reserved', reason: 'the owner asked to see every guild request this site could take and to approve it explicitly before anything starts', evidence: [OWNER_CLAUSE, `guild request ${r.root_ts} revision r${r.revision}`] },
          action: { url: page, label: 'Accept or pass on the guild page' },
        })
      }
    }
    if (r.direction === 'out' && r.state !== 'withdrawn') {
      for (const rep of ledger.reports(r.id)) {
        if (rep.pkey === SELF || rep.ack_ref || rep.changes_ref) continue
        out.push({
          id: `${r.id}/report/${rep.ts}`, opening: rep.ts, revision: `r${r.revision}`, kind: 'review',
          text: `Acknowledge or ask for changes — ${short(rep.site ?? 'a site', 40)} reported on your guild request “${short(r.body, 80)}”`,
          since: rep.at, waits: `${rep.site ?? 'the reporting site'} waits for received or changes`, affects: [`guild request ${r.root_ts}`],
          assignment: { basis: 'person-only', reason: 'only the requester judges the result delivered for their request', evidence: [`report ${rep.ts} from ${rep.site ?? rep.pkey} on guild request ${r.root_ts}`] },
          action: { url: page, label: 'Received / changes on the guild page' },
        })
      }
    }
    for (const p of ledger.prompts(r.id)) {
      if (p.state !== 'open' || !['question', 'proposal'].includes(p.kind) || !/^question:/.test(p.source_key)) continue
      out.push({
        id: `${r.id}/prompt/${p.id}`, opening: String(p.id), revision: p.revision ? `r${p.revision}` : null, kind: p.kind === 'proposal' ? 'decision' : 'question',
        text: p.kind === 'proposal' ? `Approve or decline the new-project proposal ${short(p.label, 40)} (second approval) for guild request “${short(r.body, 60)}”` : `${short(p.label, 10)}: a question from the run on guild request “${short(r.body, 60)}”`,
        since: p.opened, waits: 'the run on the accepted guild request',
        assignment: p.kind === 'proposal'
          ? { basis: 'person-only', reason: 'a new project is created only after the owner\'s second approval on the guild page', evidence: [p.source_key, `guild request ${r.root_ts}`] }
          : { basis: 'delegation', reason: 'the run on a request the owner accepted asks the owner', evidence: [p.source_key] },
        action: { url: page, label: p.kind === 'proposal' ? 'Approve or decline on the guild page' : 'Answer on the guild page' },
        alias: p.source_key,
      })
    }
  }
  return out
}

// Whether the request's notice should be active, and why (the facts the engine posts and withdraws it on).
export function noticeWanted(ledger, r) {
  if (r.direction === 'in' && openToThisSite(r) && deciding(ledger.self(r.id))) return { active: true, why: `this site's part is ${ledger.self(r.id).state}` }
  if (ledger.prompts(r.id).some(p => p.state === 'open' && ['question', 'proposal'].includes(p.kind))) return { active: true, why: 'a question or proposal for the owner is open' }
  if (r.direction === 'out' && r.state !== 'withdrawn') {
    const parts = ledger.participants(r.id)
    if (r.mode === 'select' && r.recruit !== 'closed' && !parts.some(p => p.state === 'selected') && parts.some(p => p.state === 'offered')) return { active: true, why: 'offers wait for a selection (optional)' }
    if (ledger.reports(r.id).some(x => x.pkey !== SELF && !x.ack_ref && !x.changes_ref)) return { active: true, why: 'a report waits for received or changes' }
  }
  const s = r.direction === 'in' ? ledger.self(r.id)?.state : null
  return { active: false, why: `request ${r.state}${s ? `, this site's part ${s}` : ''}${r.recruit === 'closed' ? ', recruitment closed' : ''}: nothing waits for the owner` }
}

export const noticeIdOf = id => `agguild:${id.replaceAll(':', '-')}`
