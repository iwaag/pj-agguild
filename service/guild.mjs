// The guild's conventions as this site reads and writes them (guide/participation.md).
// Everything is ordinary language; a few lead words on the first line let a site's service recognize
// offers, selections, acceptances, reports and acknowledgements. A human may write the same words.

const SITE = '([A-Za-z0-9][A-Za-z0-9._-]{0,63})'
const LEAD = '^[\\s*_>:"\'`~\\p{Extended_Pictographic}\\uFE0F]*'
const re = s => new RegExp(LEAD + s, 'iu')

const KINDS = [
  ['offer', re(`offer\\s+from\\s+@?${SITE}`)],
  ['selected', re(`selected:?\\s+@?${SITE}`)],
  ['accepted', re(`accepted\\s+by\\s+@?${SITE}`)],
  ['report', re(`report\\s+from\\s+@?${SITE}`)],
  ['received', re('(received|acknowledged)\\b')],
  ['changes', re('(changes\\s+requested|please\\s+change|request\\s+changes)\\b')],
  ['declined', re(`(declined|withdrawn)\\s+by\\s+@?${SITE}`)],
]

export const cleanSite = s => (s ?? '').replace(/[.:,]+$/, '').toLowerCase()

// What a thread reply says, by its first line.
export function replyKind(text) {
  const first = (text ?? '').split('\n')[0]
  for (const [kind, rx] of KINDS) {
    const m = rx.exec(first)
    if (m) {
      const site = kind === 'received' || kind === 'changes' ? null : cleanSite(m[m.length - 1])
      return { kind, site }
    }
  }
  return { kind: 'comment', site: null }
}

// A root post: who it is addressed to and its body.
//   "Request from site-a to site-b"  /  "Request from site-a (open: any site may offer)"  /  "To: site-b"  /  "<@BOT> …"
export function rootOf(text, { myBotUser, mySite }) {
  const lines = (text ?? '').split('\n')
  const first = lines[0].trim()
  let to = null, from = null, header = false
  const m1 = new RegExp(`${LEAD}request(?:\\s+from\\s+@?${SITE})?(?:\\s+to:?\\s+@?${SITE})?\\b(.*)$`, 'iu').exec(first)
  const m2 = new RegExp(`${LEAD}to:?\\s+@?${SITE}[\\s:.]*$`, 'iu').exec(first)
  if (m1 && (m1[1] || m1[2] || /^\s*(\([^)]*\))?\s*:?\s*$/.test(m1[3]))) { from = m1[1] ? cleanSite(m1[1]) : null; to = m1[2] ? cleanSite(m1[2]) : null; header = true }
  else if (m2) { to = cleanSite(m2[1]); header = true }
  else if (/^[\s*_]*to:?\s*<@[A-Z0-9]+>[\s:.]*$/iu.test(first)) { header = true; const u = /<@([A-Z0-9]+)>/.exec(first)[1]; to = u === myBotUser ? mySite : `<@${u}>` }
  if (!to && myBotUser && text.includes(`<@${myBotUser}>`)) to = mySite
  const body = (header ? lines.slice(1) : lines).join('\n').replaceAll(myBotUser ? `<@${myBotUser}>` : '\u0000', '').replace(/^```\n?([\s\S]*?)\n?```$/, '$1').trim() || text.trim()
  return { to, from, body }
}

export const fmt = {
  request: (mySite, to, body) => `Request from ${mySite} ${to ? `to ${to}` : '(open: any site may offer)'}\n\n${body}`,
  offer: (mySite, wf, why) => `Offer from ${mySite}: our owner approved taking this with our local workflow \`${wf}\`${why ? ` (${why})` : ''}. Reply \`Selected: ${mySite}\` to choose us; nothing starts before that.`,
  selected: site => `Selected: ${site}. Please go ahead.`,
  accepted: (mySite, wf) => `Accepted by ${mySite}: starting now with our local workflow \`${wf}\`. The report will follow in this thread.`,
  report: (mySite, outcome, body) => `Report from ${mySite}: ${outcome}\n\n${body}\n\nReply \`Received\` to acknowledge, or \`Changes requested: …\` to ask for more.`,
  received: (site) => `Received${site ? ` — thanks, ${site}` : ''}. The report reached the requester.`,
}

// Words of a request against a workflow's intent: a plain overlap, shown to the owner as the reason.
const STOP = new Set('a an and are as at be by for from has have i in is it its of on or that the this to was we with you your our me my can could please would should will not no do does any some what which who how when where there their them they these those than then into about over under more most such also only just very'.split(' '))
const words = s => (s ?? '').toLowerCase().normalize('NFKC').match(/[\p{L}\p{N}][\p{L}\p{N}-]{2,}/gu)?.filter(w => !STOP.has(w)) ?? []
export function match(text, candidates) {
  const ws = new Set(words(text))
  const scored = candidates.map(c => {
    const hits = [...new Set(words(`${c.name} ${c.intent} ${c.when}`))].filter(w => ws.has(w) || ws.has(w.replace(/s$/, '')) || ws.has(`${w}s`))
    return { ...c, score: hits.length, hits }
  }).sort((a, b) => b.score - a.score)
  const best = scored[0]
  if (!best) return { best: null, why: 'no workflow is enabled for guild requests on this site', scored }
  const why = best.score
    ? `the request shares ${best.hits.slice(0, 8).map(w => `“${w}”`).join(', ')} with what \`${best.id}\` serves`
    : scored.length === 1 ? `the only workflow this site enabled for guild requests` : `no workflow's words match; the first enabled one is suggested`
  return { best, why, scored }
}

// The text WFE receives for an approved request: frozen at approval, never extended by later replies.
export function submissionText(r, { mySite, owner }) {
  return [
    `A guild request posted in Slack by ${r.author_name || r.author}${r.author_site ? ` (site ${r.author_site})` : ''}, approved for site ${mySite} by ${owner}.`,
    r.permalink ? `Thread: ${r.permalink}` : '',
    '',
    '--- request (approved revision) ---',
    r.approved_text ?? r.body,
    '--- end of request ---',
    '',
    'Do what the request asks within its words. Finish with a short, self-contained report of the findings in plain text: it is posted as is to the requester\'s Slack thread, where nobody can open this installation\'s links or files.',
  ].filter((l, i, a) => l !== '' || a[i - 1] !== '').join('\n')
}
