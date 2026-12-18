// The guild's conventions as this site reads and writes them (guide/participation.md).
// Everything is ordinary language; a few lead words on the first line let a site's service recognize
// offers, selections, acceptances, reports, acknowledgements and the close of recruitment. A human may
// write the same words.

const SITE = '([A-Za-z0-9][A-Za-z0-9._-]{0,63})'
const LEAD = '^[\\s*_>:"\'`~\\p{Extended_Pictographic}\\uFE0F]*'
const re = s => new RegExp(LEAD + s, 'iu')

const KINDS = [
  ['offer', re(`offer\\s+from\\s+@?${SITE}`)],
  ['selected', re(`selected:?\\s+@?${SITE}`)],
  ['accepted', re(`accepted\\s+by\\s+@?${SITE}`)],
  ['report', re(`report\\s+from\\s+@?${SITE}`)],
  ['received', re(`(?:received|acknowledged)(?:[\\s:,-]+(?:from\\s+|—\\s*)?@?${SITE}\\b)?`)],
  ['changes', re(`(?:changes\\s+requested|please\\s+change|request\\s+changes)(?:\\s+(?:from|for|to)\\s+@?${SITE}\\b)?`)],
  ['declined', re(`(?:declined|withdrawn)\\s+by\\s+@?${SITE}`)],
  ['closed', re('(?:closed|recruitment\\s+closed)\\b')],
  ['prompt', re(`(?:waiting\\s+for|question\\s+for)\\s+@?${SITE}`)],
]
// Words after "Received" that are no site ("Received, thanks", "Received — great work").
const NOT_A_SITE = new Set(['thanks', 'thank', 'thx', 'great', 'got', 'ok', 'okay', 'with', 'and', 'the', 'it', 'this', 'all', 'both', 'from', 'report', 'reports'])

export const cleanSite = s => (s ?? '').replace(/[.:,]+$/, '').toLowerCase()

// guild-reopen p1: a site's posts about a follow-up (a requester's reply after a completed delivery) name that reply.
// They open with "Follow-up …", which no older reader takes for an original acceptance, report or withdrawal:
//   "Follow-up accepted by <site> (reply <ts>)", "Follow-up report from <site> (reply <ts>): …",
//   "Follow-up withdrawn by <site> (reply <ts>): …". The post's metadata carries the same (event_payload.followup).
const FU = new RegExp(`${LEAD}follow-up\\s+(accepted\\s+by|report\\s+from|withdrawn\\s+by)\\s+@?${SITE}\\s*\\(reply\\s+(\\d+\\.\\d+)\\)`, 'iu')
export function followupKind(text, meta = null) {
  const m = FU.exec((text ?? '').split('\n')[0])
  if (!m) return null
  const verb = m[1].toLowerCase().split(/\s+/)[0]
  const kind = verb === 'accepted' ? 'accepted' : verb === 'report' ? 'report' : 'withdrawn'
  const p = meta?.event_type === 'agguild_post' ? meta.event_payload ?? {} : null
  return { kind, site: cleanSite(m[2]), reply: p?.followup ?? m[3] }
}

// What a thread reply says, by its first line.
export function replyKind(text) {
  const first = (text ?? '').split('\n')[0]
  for (const [kind, rx] of KINDS) {
    const m = rx.exec(first)
    if (!m) continue
    let site = m[1] ? cleanSite(m[1]) : null
    if ((kind === 'received' || kind === 'changes') && NOT_A_SITE.has(site)) site = null
    return { kind, site }
  }
  return { kind: 'comment', site: null }
}

// Request modes. addressed: one named site; select: sites offer, the requester selects one (the P1 default for an
// unmarked open post); all: every site whose owner accepts starts, no selection, until the requester closes.
export const MODES = {
  addressed: 'Addressed to one site',
  select: 'Open: sites offer, the requester selects one',
  all: 'Open to all: every site whose owner accepts starts, no selection',
  guest: 'A guest\'s request to every site in its channel: the first site whose owner accepts takes it',
}
const ALL_WORDS = /open\s+to\s+all|no\s+selection|every\s+(?:accepting\s+)?site|all\s+sites/i

// A root post: who it is addressed to, its mode and its body.
//   "Request from site-a to site-b"  /  "Request from site-a (open: …)"  /  "Request from site-a (open to all: …)"
//   "To: site-b"  /  "<@BOT> …"  /  no header (select)
export function rootOf(text, { myBotUser, mySite }) {
  const lines = (text ?? '').split('\n')
  const first = lines[0].trim()
  let to = null, from = null, header = false, mode = 'select'
  const m1 = new RegExp(`${LEAD}request(?:\\s+from\\s+@?${SITE})?(?:\\s+to:?\\s+@?${SITE})?\\b(.*)$`, 'iu').exec(first)
  const m2 = new RegExp(`${LEAD}to:?\\s+@?${SITE}[\\s:.]*$`, 'iu').exec(first)
  if (m1 && (m1[1] || m1[2] || /^\s*(\([^)]*\))?\s*:?\s*$/.test(m1[3]))) {
    from = m1[1] ? cleanSite(m1[1]) : null; to = m1[2] ? cleanSite(m1[2]) : null; header = true
    if (!to && ALL_WORDS.test(m1[3] ?? '')) mode = 'all'
  } else if (m2) { to = cleanSite(m2[1]); header = true }
  else if (/^[\s*_]*to:?\s*<@[A-Z0-9]+>[\s:.]*$/iu.test(first)) { header = true; const u = /<@([A-Z0-9]+)>/.exec(first)[1]; to = u === myBotUser ? mySite : `<@${u}>` }
  if (!to && myBotUser && text.includes(`<@${myBotUser}>`)) to = mySite
  if (to) mode = 'addressed'
  // After the header a client may declare a reference of its own and the one input file it attaches:
  //   "Ref: <id>"  /  "Input: <name>, <size> bytes, sha256 <hex>"
  // A declared input that is not attached is a missing input, never a text-only request.
  const rest = header ? lines.slice(1) : lines
  let ref = null, input = null
  while (header && rest.length) {
    const l = rest[0].trim()
    const mr = /^ref:\s*([A-Za-z0-9._-]{4,64})$/i.exec(l)
    const mi = /^input:\s*(.+?),\s*(\d+)\s*bytes,\s*sha256\s+([0-9a-f]{64})$/i.exec(l)
    if (mr && !ref) ref = mr[1]
    else if (mi && !input) input = { name: mi[1], size: Number(mi[2]), sha256: mi[3].toLowerCase() }
    else break
    rest.shift()
  }
  const body = rest.join('\n').replaceAll(myBotUser ? `<@${myBotUser}>` : '\u0000', '').trim().replace(/^```\n?([\s\S]*?)\n?```$/, '$1').trim() || text.trim()
  return { to, from, body, mode, ref, input }
}

// An owner's command to this site's bot in a request thread: "<@BOT> accept [rN] [comment]" / "<@BOT> answer [Qn] text".
// The mention must open the message (a quoted or forwarded line is no command). The revision or question id is parsed
// only as a separate leading argument; everything after it is one Unicode field, kept exactly as written.
export function commandOf(text, botUser) {
  if (!botUser) return null
  const m = new RegExp(`^<@${botUser}(?:\\|[^>]*)?>[ \\t\\u00a0]*(accept|answer)\\b`, 'iu').exec(text ?? '')
  if (!m) return null
  const verb = m[1].toLowerCase()
  let rest = (text ?? '').slice(m[0].length)
  let target = null
  const arg = verb === 'accept' ? /^[ \t ]+(r\d+)(?=\s|$)/iu.exec(rest) : /^[ \t ]+(q\d+)(?=\s|$)/iu.exec(rest)
  if (arg) { target = arg[1].toUpperCase(); rest = rest.slice(arg[0].length) }
  const field = rest.replace(/^[ \t ]*\n?/, '').replace(/\s+$/, '')
  return { verb, target, text: field }
}

export const fmt = {
  request: (mySite, mode, to, body) => `Request from ${mySite} ${mode === 'addressed' ? `to ${to}` : mode === 'all' ? '(open to all: every site whose owner accepts starts; no selection)' : '(open: any site may offer; the requester selects one)'}\n\n${body}`,
  offer: (mySite, scope) => `Offer from ${mySite}: our owner approved taking this${scope ? ` (${scope})` : ''}. Reply \`Selected: ${mySite}\` to choose us; nothing starts before that.`,
  selected: site => `Selected: ${site}. Please go ahead.`,
  accepted: (mySite, comment) => `Accepted by ${mySite}: starting now. The report will follow in this thread.${comment ? `\n\n${comment}` : ''}`,
  taken: (mySite, other) => `Withdrawn by ${mySite}: ${other} accepted first, so we do not start.`,
  tooLate: mySite => `Withdrawn by ${mySite}: recruitment was closed before our acceptance, so we do not start.`,
  // A guest's report asks for no reply, and says how many files follow so a reader can tell a text-only result
  // from an upload still on its way (the post's metadata carries the same list: event_payload.files).
  report: (mySite, outcome, body, files, links, guest = false) => [
    `Report from ${mySite}: ${outcome}\n\n${body}`,
    links?.length ? `Links:\n${links.map(l => `- ${l.title ? `${l.title}: ` : ''}${l.url}`).join('\n')}` : null,
    files?.length ? `Files (${guest ? `${files.length}, ` : ''}attached below in this thread): ${files.map(f => f.name).join(', ')}` : null,
    guest ? (files?.length ? null : 'No files: this report is the whole result.') : `Reply \`Received: ${mySite}\` to acknowledge, or \`Changes requested for ${mySite}: …\` to ask for more.`,
  ].filter(Boolean).join('\n\n'),
  received: (site, words) => `Received: ${site}${words ? ` — ${words}` : ' — thanks. The report reached the requester.'}`,
  changes: (site, words) => `Changes requested for ${site}: ${words || '(see below)'}`,
  closed: () => 'Closed: recruitment for this request is closed. Sites that already accepted will still report.',
  acceptPrompt: (mySite, bot, rev, edited, scope) => `Waiting for ${mySite}'s owner to decide (revision r${rev}${edited ? ', edited' : ''}; ${scope}). The owner can accept here by replying \`@${bot} accept${edited ? ` r${rev}` : ''}\`, optionally followed by a comment, or on the site's own page.`,
  followupAccepted: (mySite, reply, comment) => `Follow-up accepted by ${mySite} (reply ${reply}): starting now. The result will follow in this thread.${comment ? `\n\n${comment}` : ''}`,
  followupTaken: (mySite, reply, other) => `Follow-up withdrawn by ${mySite} (reply ${reply}): ${other} accepted first, so we do not start.`,
  followupReport: (mySite, reply, outcome, body, files, links, guest = false) => fmt.report(mySite, outcome, body, files, links, guest).replace(/^Report from /, 'Follow-up report from ').replace(`${mySite}: `, `${mySite} (reply ${reply}): `),
  questionPrompt: (mySite, bot, id, q, many, choices) => `Question for ${mySite}'s owner${many ? ` (${id})` : ''}: ${q}${choices?.length ? `\nChoices: ${choices.join(' / ')}` : ''}\nAnswer here with \`@${bot} answer${many ? ` ${id}` : ''} <your answer>\`.`,
}

// The input files approved with the revision (frozen at approval: id, name, size, SHA-256 and this site's own URL
// of the kept copy). They are this site's words about the request, kept apart from the requester's text.
function inputLines(p) {
  const files = JSON.parse(p.approved_inputs ?? '[]')
  if (!files.length) return []
  return [
    '--- input files approved with this revision (this site\'s kept copies; not part of the requester\'s text) ---',
    ...files.map(f => `- ${f.name} · ${f.size} bytes · sha256 ${f.sha256} · ${f.url}`),
    '--- end of input files ---',
    'Fetch each input from its URL into your work folder and verify its SHA-256 before use. Only these files were approved; nothing a later reply attaches is. The URLs and the input files are internal to this site: never put them in the result.',
    '',
  ]
}

// The text WFE receives for an approved request: frozen at approval, never extended by later replies.
export function submissionText(r, p, { mySite }) {
  return [
    `A guild request posted in Slack by ${r.author_name || r.author}${r.guest ? ' through their private guest channel (a guest only asks and reads; they cannot answer questions or acknowledge)' : r.author_site ? ` (site ${r.author_site})` : ''}, approved for site ${mySite} by ${p.approved_by} (revision r${p.approved_revision}).`,
    r.permalink ? `Thread: ${r.permalink}` : '',
    `Guild request id: ${r.id}`,
    p.approval_comment ? `The owner's comment at approval (as written): ${p.approval_comment}` : '',
    '',
    '--- request (approved revision) ---',
    p.approved_text ?? r.body,
    '--- end of request ---',
    '',
    ...inputLines(p),
    'Any workflow of this site that takes requests may be asked for the work (agdev core delegate targets).',
    'A new project may be proposed when none fits; it is created only after the owner approves that proposal.',
    'Do what the request asks within its words. Finish with a short, self-contained result: it is posted to the requester\'s Slack thread, where nobody can open this installation\'s links or files.',
  ].filter((l, i, a) => l !== '' || a[i - 1] !== '').join('\n')
}

// The text WFE receives for an approved follow-up (guild-reopen p1): the requester's new words are the work request;
// the original request, its earlier result and the input files are context, each labelled apart. Frozen at approval.
export function followupSubmissionText(r, p, { mySite, parent, prior }) {
  const files = JSON.parse(p.approved_inputs ?? '[]')
  const group = (origin, title) => {
    const fs = files.filter(f => (f.origin ?? 'new') === origin)
    return fs.length ? [title, ...fs.map(f => `- ${f.name} · ${f.size} bytes · sha256 ${f.sha256} · ${f.url}`)] : []
  }
  return [
    `A follow-up in a guild request's Slack thread: ${r.author_name || r.author}${r.guest ? ' (a guest, through their private guest channel: they only ask and read)' : r.author_site ? ` (site ${r.author_site})` : ''} replied after the earlier result was delivered${prior?.site ? ` by ${prior.site}` : ''}. Approved for site ${mySite} by ${p.approved_by} (follow-up revision r${p.approved_revision}).`,
    r.permalink ? `The reply in Slack: ${r.permalink}` : '',
    `Guild request id: ${r.id} (a follow-up of ${r.parent})`,
    p.approval_comment ? `The owner's comment at approval (as written): ${p.approval_comment}` : '',
    '',
    '--- request (approved revision) ---',
    p.approved_text ?? r.body,
    '--- end of request ---',
    '',
    'The request above is the requester\'s new instruction. What follows is context for it, not a further request:',
    '',
    `--- the original request${parent ? ` (revision r${parent.revision})` : ''}, already answered ---`,
    parent?.body ?? '(not known here)',
    '--- end of the original request ---',
    '',
    ...(prior?.text ? [`--- the earlier result${prior.site ? ` from ${prior.site}` : ''}${prior.followup ? ` (for the follow-up ${prior.followup})` : ''} ---`, prior.text, '--- end of the earlier result ---', ''] : []),
    ...(files.length ? [
      '--- input files approved with this revision (this site\'s kept copies; not part of the requester\'s text) ---',
      ...group('new', 'Attached to the new reply:'),
      ...group('original', 'Input of the original request:'),
      ...group('prior', 'Files of the earlier result:'),
      '--- end of input files ---',
      'Fetch each input from its URL into your work folder and verify its SHA-256 before use. Only these files were approved. The URLs and the input files are internal to this site: never put them in the result.',
      '',
    ] : []),
    'Any workflow of this site that takes requests may be asked for the work (agdev core delegate targets).',
    'A new project may be proposed when none fits; it is created only after the owner approves that proposal.',
    'Do what the new instruction asks, building on the earlier result where it says so. Finish with a short, self-contained result: it is posted to the requester\'s Slack thread, where nobody can open this installation\'s links or files.',
  ].filter((l, i, a) => l !== '' || a[i - 1] !== '').join('\n')
}
