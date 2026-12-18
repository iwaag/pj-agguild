// Follow-ups (guild-reopen p1): which replies in a request's thread reopen it as a new decision.
//
// One pure function over a thread view, used alike for a socket event, a thread read again from Slack, the rollout
// preview and recovery by permalink. A thread view is the thread in Slack order (root excluded):
//   [{ ts, user (user ?? bot_id), bot_id, text, files: [{id, name, size}] | null (not known), meta: {event_type,
//      event_payload} | null, deleted }]
//
// A delivery is complete only on evidence every site can see in the thread, never on a local run ending or on a
// peer marking the original taken:
// - a guest's request: a site's report and every file it promises (its metadata's `files`, or "Files (N, attached
//   below…)"), or a text-only report ("No files: this report is the whole result."); the delivery ends at the last
//   promised file;
// - an ordinary request: the requester's acknowledgement (`Received`) after a report.
// The boundary used is recorded with each follow-up (requests.prior).
//
// A reply qualifies when it is the original requester's own ordinary message after a completed delivery: text or
// files, a guest app's post included. Not: site output (agguild posts other than a requester's `followup`), the
// protocol words (an offer, acceptance, report, withdrawal, selection, close, Received / Changes requested on an
// ordinary request), an owner's command to a bot, other authors, replies before completion, deleted ones. Intent is
// never guessed from prose: a "thanks" is a decision the owner may dismiss.
import { replyKind, followupKind } from './guild.mjs'

const tsNum = ts => Number(ts ?? 0)
const SITE_KINDS = new Set(['offer', 'accepted', 'report', 'declined', 'prompt'])
const COMMAND = /^\s*<@[UW][A-Z0-9]+(?:\|[^>]*)?>[ \t ]*(accept|answer)\b/iu
const isAgguild = m => m.meta?.event_type === 'agguild_post'

// Promised files of a report: its metadata, else its "Files (…)" line; null when the text cannot say (an older
// ordinary report: none promised in the guest sense).
function promised(m) {
  const names = m.meta?.event_payload?.files
  if (Array.isArray(names)) return names.length
  const t = m.text ?? ''
  if (/^No files: this report is the whole result\.?$/m.test(t)) return 0
  const line = /^Files \((?:(\d+), )?attached below in this thread\): (.*)$/m.exec(t)
  if (line) return line[1] ? Number(line[1]) : line[2].split(', ').length
  return 0
}

// The reports in a thread (originals and follow-ups), by the identity that posted them.
function reportOf(m, requester) {
  if ((m.user) === requester) return null
  const fu = followupKind(m.text, m.meta)
  if (fu?.kind === 'report') return { site: fu.site, followup: fu.reply }
  const k = replyKind(m.text)
  if (k.kind === 'report' && k.site) return { site: k.site, followup: null }
  return null
}

// Every completed delivery in the thread, in Slack order: {ts (completion), report_ts, site, poster, followup, files,
// text}. `unknown` lists what the view cannot tell (a message whose files are not known), so the caller reads the
// thread again instead of guessing.
export function deliveries(r, view) {
  const out = [], unknown = []
  const guest = r.mode === 'guest' || !!r.guest
  const open = []
  for (const m of view) {
    if (m.deleted) continue
    const rep = reportOf(m, r.author)
    if (rep) {
      const n = guest ? promised(m) : 0
      const d = { report_ts: m.ts, site: rep.site, poster: m.user, followup: rep.followup, want: n, files: [], text: m.text ?? '', acked: false }
      if (guest && n === 0) out.push({ ...d, ts: m.ts })
      else if (guest) open.push(d)
      else open.push(d)
      continue
    }
    // files following a guest report from the same poster
    if (guest) for (const d of open.filter(x => x.poster === m.user && x.files.length < x.want)) {
      if (m.files == null) { unknown.push({ ts: m.ts, why: `the files of ${m.ts} are not known here` }); break }
      for (const f of m.files) if (d.files.length < d.want && !d.files.some(g => g.id === f.id)) d.files.push(f)
      if (d.files.length >= d.want) { out.push({ ...d, ts: m.ts }); open.splice(open.indexOf(d), 1) }
      break
    }
    // an ordinary request: the requester's Received acknowledges the reports before it
    if (!guest && m.user === r.author && replyKind(m.text).kind === 'received' && open.length) {
      const k = replyKind(m.text)
      for (const d of open.splice(0)) if (!k.site || k.site === d.site) out.push({ ...d, ts: m.ts, acked: true, ack_ts: m.ts })
    }
  }
  if (guest) for (const d of open) if (d.files.length < d.want && !unknown.length && view.some(m => tsNum(m.ts) > tsNum(d.report_ts) && m.user === d.poster && m.files == null))
    unknown.push({ ts: d.report_ts, why: `the files promised by the report ${d.report_ts} are not known here` })
  return { done: out.sort((a, b) => tsNum(a.ts) - tsNum(b.ts)), pending: open, unknown }
}

// Why a message is or is not a follow-up of request r.
export function verdict(r, m, { guest }) {
  if (m.deleted) return 'deleted'
  if (m.user !== r.author) return 'not the requester'
  if (isAgguild(m) && m.meta?.event_payload?.kind !== 'followup') return 'site output'
  if (followupKind(m.text, m.meta)) return 'protocol'
  const k = replyKind(m.text)
  if (guest ? SITE_KINDS.has(k.kind) : k.kind !== 'comment') return `protocol (${k.kind})`
  if (COMMAND.test(m.text ?? '')) return 'a command to a bot'
  if (!(m.text ?? '').trim() && !(m.files ?? []).length) return 'empty'
  return null
}

// Classify a thread: each of the requester's replies with its verdict, and for a follow-up the delivery it follows
// and whether a site has already taken it up (accepted, reported or withdrawn naming it).
export function classify(r, view) {
  const guest = r.mode === 'guest' || !!r.guest
  const { done, unknown } = deliveries(r, view)
  const handled = new Map()
  for (const m of view) {
    if (m.deleted || m.user === r.author) continue
    const fu = followupKind(m.text, m.meta)
    if (fu && !handled.has(fu.reply) && fu.kind !== 'withdrawn') handled.set(fu.reply, { site: fu.site, kind: fu.kind, ts: m.ts })
  }
  const replies = []
  for (const m of view) {
    if (m.user !== r.author) continue
    const why = verdict(r, m, { guest })
    const prior = done.filter(d => tsNum(d.ts) < tsNum(m.ts)).at(-1) ?? null
    if (why) { replies.push({ ts: m.ts, followup: false, why }); continue }
    if (!prior) {
      // Before any delivery the view proves complete: unknown when the view cannot tell, else before completion.
      const blind = unknown.find(u => tsNum(u.ts) < tsNum(m.ts))
      replies.push({ ts: m.ts, followup: false, why: blind ? 'unknown' : 'before completion', ...(blind ? { need: blind.why } : {}) })
      continue
    }
    replies.push({ ts: m.ts, followup: true, prior: { ts: prior.ts, report_ts: prior.report_ts, site: prior.site, followup: prior.followup, acked: prior.acked, files: prior.files.map(f => ({ id: f.id, name: f.name, size: f.size ?? null })), text: prior.text }, handled: handled.get(m.ts) ?? null, text: m.text ?? '', files: m.files ?? [] })
  }
  return { deliveries: done, unknown, replies }
}

// A thread message from Slack as a view row.
export const viewOf = m => ({
  ts: m.ts, user: m.user ?? m.bot_id ?? null, bot_id: m.bot_id ?? null, text: m.text ?? '',
  files: (m.files ?? []).filter(f => f.id && f.mode !== 'tombstone').map(f => ({ id: f.id, name: f.name ?? f.title ?? f.id, size: f.size ?? null })),
  meta: m.metadata ?? null, deleted: m.subtype === 'tombstone',
})
// A stored message row as a view row (files and metadata NULL when they were not kept).
export const viewOfRow = x => ({ ts: x.ts, user: x.user, bot_id: x.bot_id, text: x.text ?? '', files: x.files == null ? null : JSON.parse(x.files), meta: x.meta == null ? null : JSON.parse(x.meta), deleted: !!x.deleted })
