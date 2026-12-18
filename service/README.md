# The guild service (`guild`)

One process per site: a Slack app of its own in the guild's workspace (Socket Mode, outbound only),
a SQLite ledger, the local pages for the owner and the requester, notices through signaller, and runs
through the local WFE. Plain Node ≥ 24, no packages: `node service/main.mjs`.

| File | |
| --- | --- |
| `main.mjs` | start: Slack identity, the page address, the socket, the periodic passes |
| `slack.mjs` | Web API calls (form-encoded, 429 retried), file upload and download, the Socket Mode connection |
| `ledger.mjs` | `AGDEV_SERVICE_DATA/guild.sqlite`: events, messages, requests, revisions, participants, reports, files, posts, prompts, commands, approvals, timeline; upgrades a P1 ledger in place |
| `guild.mjs` | the guild's words ([../guide/participation.md](../guide/participation.md)): request kinds, thread words, owner commands; the submitted text |
| `engine.mjs` | what the service does with messages, decisions, commands, runs and files |
| `core.mjs` | WFE (`api/projects`, `api/submissions`, runs and their files, delegations, `api/person/requests`, question answers) and signaller notices |
| `web.mjs` | pages and the HTTP API |
| `config.mjs` | `AGDEV_SERVICE_DATA/config.json`: site name, channel, intake, page address |
| `owner.mjs` | host-local command: set, replace or remove the owner's Slack binding (`owner.json`) |
| `zip.mjs` | one ZIP for a deliverable whose files need their folders |
| `coverage.mjs` | coverage and recovery after missed events (guild-reopen p2): recovery records per gap and channel, the optional feed (producer journal and export, trusted consumer), owner-started audits with a hard call budget |
| `followup.mjs` | which replies reopen a completed request: the thread's completed deliveries and each requester reply's verdict (one pure function for events, thread reads, recovery and the rollout preview) |
| `obligations.mjs` | what the owner must do, from the ledger alone: the requests listed to agdev, and whether each request's notice should be active |

## Environment

| Variable | From |
| --- | --- |
| `SLACK_APP_TOKEN` (`xapp-…`, `connections:write`) | service secret: `agdev core services secret set agguild/guild SLACK_APP_TOKEN -` |
| `SLACK_BOT_TOKEN` (`xoxb-…`) | service secret, likewise |
| `AGDEV_SERVICE_DATA`, `AGDEV_SERVICE_PORT`, `AGDEV_CORE_URL` | the node's service pass |

## Records

- **Request** (`requests`): one root post, its requester, revisions, kind (`mode`: addressed, select, all, guest) and
  recruitment (`recruit` open/closed, the close's ts).
- **Participant** (`participants`): one site's part in a request. This site's own part in an incoming request is
  the row `self` (state, approved revision and text, approver, comment and how it came — page or the Slack message
  — intake, route and why, children, submission key, receipt, run). Another site is keyed by the Slack identity
  that posts for it, so two sites with the same display name stay apart.
- **Report** (`reports`): one `Report from` post, with its participant, files, links, and its own acknowledgement
  and change request.
- **Guest channels**: every private channel this site's bot is in, other than the guild channel (read from
  Slack at start and on each reconcile; a message from a new private channel adds it at once). Being invited
  is the administrator's decision that this site answers the channel's guest; nothing is configured here. A
  request keeps the guest name it came with (`requests.guest`: the header's `Request from <guest>`, else the
  sender's name) and its channel; every post about it goes there.
- **Input files** (`inputs`): the files attached to a request's root post, by revision, apart from report
  files. Their bytes are `files` rows fetched with this site's bot token (with the SHA-256 of the kept copy).
  A revision may declare its input (`Input: <name>, <size> bytes, sha256 <hex>` after the header; `Ref: <id>`
  is the client's own reference): a declared input that is not attached, or differs, is incomplete. At
  approval the list is frozen on the participant (`approved_inputs`: id, name, size, digest, this site's URL).
- **Files**: `files` are other sites' attachments kept under `AGDEV_SERVICE_DATA/files/<file id>/` (fetched with
  this site's bot token; a redelivered or early file event is the same row); `post_files` are this site's report
  files with their Slack file id and state (`pending` → `uploaded` → `shared`).
- **A conversation's acceptance** (agguild p5, `participants.conversation`): when the owner takes a request in a
  conversation instead of the page's automatic route, the acceptance records the room, the owner's decision message
  (checked: their own words, at or after a citation of this request in that room, citing the current revision),
  their words, the conductor that carries it out and an acceptance id (`<room>#<message>:r<N>`), beside the frozen
  input. It is never submitted to the intake; `children` holds the work the conversation commissioned, and the
  report is the conductor's.
- **Follow-up** (guild-reopen p1): the original requester's ordinary reply after a completed delivery is a request
  row of its own, id `<original id>:<reply ts>` (unique by team, channel, root and reply), with `parent`, `reply_ts`
  and `prior` — the delivery it follows (site, report, completion ts, files, acknowledgement) as the thread shows it
  to every site. It has its own revisions (edits of the reply), inputs (the reply's files), `self` participant,
  approval, submission key (`…:<root>:<reply>`), posts, report, notice and `changed` (an edit or deletion after
  acceptance). The original keeps its revisions, approvals, run, report, files and terminal state.
- **Messages** keep the files (`files`, NULL when not known: stored before p1) and metadata (`meta`) they carried, so a
  delivery's evidence is read from the ledger; when it is not there, only that thread is read again.
- **Thread reads** (`thread_fetch`): one row per thread queued for reading again (reason, page cursor, tries, next
  try, result); **gaps** (`gaps`): intervals in which an event may have been missed (disconnected, stopped, an
  unclean stop from the last heartbeat).
- **Approvals** (`approvals`): the owner's first approval of a request revision, and the second approval (or
  decline) of a new-project proposal. **Commands** (`commands`): every owner command read from Slack, once per
  message (team, channel, ts), with its outcome. **Prompts** (`prompts`): acceptance prompts and run questions
  shown in the thread (`Q1`, …), and proposals shown on the page only.
- **Upgrade.** A P1 ledger is upgraded on start: requests get their kind; this site's decisions, runs, receipts
  and reports become its `self` participant and report; offers become participants keyed by their poster;
  pending posts are kept.

## Delivery

- **Incoming.** Every Socket Mode envelope is written to `events` before its acknowledgement; a redelivery has
  the same `event_id`. Messages are kept by `(channel, ts)`, so the same message from the socket and from a
  reconcile read is applied once. After each (re)connect and every ten minutes the service reads the channel's
  history and the replies of every open request (outgoing ones too, until each report is acknowledged and
  recruitment closed).
- **Own posts.** Each post is a row of `posts` before the Slack call, with a key in the message's metadata. A post
  whose call may have reached Slack stays `uncertain` and is looked for in the thread before it is sent again. A
  report with files stays `files` until each file is shared; a retry reuses an uploaded file's id.
- **Acceptance and start.** Accept (page or command) checks the revision, records the approval, then posts
  `Accepted by` (or, for select-one, `Offer from`). The run is submitted only once that post is confirmed in the
  thread and, for an open request, the thread holds no requester's `Closed` before it (read again from Slack at
  that moment). Otherwise the site posts `Withdrawn by` and submits nothing.
- **Conversation route.** `accept` with `conversation: {room, message, conductor}` does the same checks as any
  acceptance (the root read again, the whole input, stale revision, the requester's `Closed` before it, a guest's
  first acceptance, the offer and selection of a select-one request) and needs no intake. Once `Accepted by` is
  confirmed in the thread the part is `ready`: nothing is submitted, on any retry or restart. The conductor hears
  it from its own call; when it became ready later (a selection), the service sends the conductor's run an
  instruction with the receipt `agguild:<acceptance id>:ready` (retried while WFE is unreachable; a run that is
  gone leaves the acceptance ready, shown on the page, for the room's next conductor). A repeated decision for the
  same room returns the existing acceptance; another room, or the page after it, gets the existing decision or a
  conflict naming it. The conductor records its work (`POST …/work`) and reports once (`POST …/report`): the
  summary, links and files, each file read from the run and path it names (checked before posting), through the
  same report format, outbox and file retry; a guest's request ends `delivered` as before.
- **Submission.** To the configured intake workflow (`ponderer/guild-intake`), key
  `slack:<team>:<channel>:<root ts>` (`:a2`, … for a later acceptance after changes): submitting again binds to
  the same run (receipt `submission:agguild:<key>`). The text is the approved revision, frozen, with the owner's
  comment and, apart from the requester's words, the approved input files with their digests and this site's
  URLs ([guild.mjs](guild.mjs) `submissionText`).
- **Following.** Every 30 s: the run's status, the intake's `route.json` (route and why), its delegations
  (children), questions for the person from the intake run or its children (`api/person/requests`), and at the
  end `result.json` (summary, files, bundles, links) or a report file.
- **Follow-ups** (guild-reopen p1). Every reply of a request's original requester — from the socket, a reconcile
  read or a thread read — is classified by the same function ([followup.mjs](followup.mjs)): after a completed
  delivery (a guest's: the report and each promised file, or a text-only report; an ordinary request: the
  requester's `Received` after a report), not site output, protocol words, a command or another author's. Intent is
  not guessed; a "thanks" is a decision the owner may pass. The reply's thread is found by an indexed lookup, also
  for a terminal request; when the stored thread cannot tell (files not kept, or no delivery seen on a request that
  ended), that one thread is queued and read again (paginated, page progress kept, Retry-After honoured, five tries,
  failures on the page), applied in Slack order, and the thread classified again. One event never enumerates
  completed requests. A follow-up is eligible under the original rules (a guest's: this site's bot is in the
  channel and the root is not addressed elsewhere; addressed: to this site); it then waits for the owner like a new
  request: page, notice (its own ID), WFE (`<id>`, opening `r<revision>`). No thread prompt and no Slack command.
  Accept reads the whole thread again (root, delivery, reply, eligibility, files), fetches the original's input and
  the earlier result's files, freezes them with the reply's own files (`approved_inputs[].origin`: new, original,
  prior), and posts `Follow-up accepted by <site> (reply <ts>)`; before submitting, the earliest such post naming
  this reply in the thread wins (open-to-all: each site), a later one posts `Follow-up withdrawn by …`, a site that
  sees another's acceptance first retires its decision (`taken`). Earlier rounds' acceptances never count. The
  automatic route submits `followupSubmissionText` (the new words as the request; the original, its input and the
  earlier result as context); the conversation route works as for any request. The report is `Follow-up report
  from <site> (reply <ts>): …` with its own files (metadata `followup`); a guest's ends `delivered`, an ordinary
  one waits for `Received`, which the thread associates with the latest unacknowledged report of that site,
  follow-ups included. A pending reply's edit is a new revision (the old opening is refused), a deletion
  withdraws it, a change after acceptance is flagged (`changed`) and notified; the accepted snapshot stays.
- **What is read on a schedule.** History cursors for new roots and the threads of active work, grouped by root, as
  before. A completed thread, and a follow-up waiting only for the owner, is never read on a schedule (zero calls
  however long the history); start and reconnect drain stored events and threads already queued, nothing more.
- **Coverage and recovery.** Disconnections and stops are kept as gaps and shown under *Coverage and recovery* on
  the list page. A reply posted to a completed thread while no event reached this site is not found until the thread
  is named: `GET /recover?link=<Slack link>` previews (reads that thread only, writes nothing), `POST /recover`
  applies through the queue and the same classifier (an unknown root is recorded, without a decision when another
  site already took it); repeating it opens nothing twice. At the first start with p1 the ledger's own kept
  replies are previewed once (`meta` `fu_migration`, resumable): nothing is opened from that list. P2 covers
  recovering missed events from other observers.
- **Pausing.** `followupClaims: false` in `config.json` (read at start) refuses accepting follow-ups; their decisions,
  the ledger and recovery stay as they are.
- **Slack calls** are counted by purpose (live, startup, reconnect, reconcile:history, reconcile:active,
  thread:<reason>, recover, the periodic passes), retries and pages apart: `GET /api/coverage`.
- **Owner commands.** Accepted only from the bound Slack member, original and unedited, in the guild channel,
  in the request's thread, opening with this bot's mention, posted after the binding and after the prompt it
  answers. Answers go to WFE as `question.answer` with `ifOpen` and the receipt
  `agguild:<team>:<channel>:<ts>`, after re-reading that the question is still open.
- **Guests.** In a guest channel every root (`mode` guest) is a candidate, whoever in the channel posted it, unless it is addressed to another site; socket events and history reads go through the same rule, each channel with its own cursor.
  Replies there are stored as conversation: no command, selection, close or acknowledgement is read, and the
  site posts no prompt or question there (they are notices and the page). Accepting posts a plain `Accepted
  by`; the report has the intake's summary, links and selected files only (a short status when there is no
  summary), says how many files follow (also in the post's metadata, `event_payload.files`) and asks for no
  reply. When the report and every file are shared the request is `delivered` and its thread is no longer read.
  The first site whose `Accepted by` reaches the thread takes the request: another site's acceptance closes this
  site's part (`taken`), and before submitting, an accepting site reads the thread again and withdraws with
  `Withdrawn by <site>: <other> accepted first` when another acceptance came earlier (`requests.taken_by`).
  Removing this site's bot from the channel ends it; posts already owed are retried to their thread.
- **Inputs and acceptance.** Accept reads the root again from Slack (sender, addressee, text, attached files).
  A difference is a new revision and needs a new decision; an input that is missing, not kept yet or not the
  declared one refuses the acceptance, and the page offers a retry (`POST /request/<id>/inputs/retry`).
- **Opening a page changes nothing.** Every change is a POST.

## Coverage and recovery (guild-reopen p2)

Slack delivers events on a best-effort basis; a reply posted while this site was not listening may never reach it.
**No completed thread is read on a timer, at a start, on a reconnect or because a feed is empty.** Work follows
evidence only, in this order: stored local events, threads already queued, observations from a trusted independent
source, then an audit the owner starts.

**Records.** `gaps` stay connection facts (`started`, `ended`; a reconnect ends only the connection gap). Each gap
gets a `recovery` record per channel this site reads when it ends (earlier membership is not known; gaps from before
p2 are backfilled with the channels of now, marked so): `unknown` (no evidence), `covered` / `pending` / `incomplete`
via a source, with the source's checkpoint, what is left to verify, errors and the audits that checked it. Older
intervals stay reachable by id pages (`GET /api/coverage?before=<id>&limit=<n>`, the *All intervals* page
`/coverage`); short reconnections are grouped on the page, each kept as a record. `recovery_items` hold each thing to
verify (an observation, an audit finding), keyed by the change itself (team, channel, message, kind, version), so the
same change from several observers, the socket and an audit is one item; an item is verified only after the thread
read it belongs to was complete and classified.

**Thread reads.** One row per thread (`thread_fetch`), coalesced; one page per turn, `recovery.pagesPerPass` pages per
pass (default 10), local events drained between pages, Retry-After kept as the next try (a 429 is not a failed try),
five failures → `failed`. A generation per read: a request or a live edit/deletion arriving while the thread is
being read raises the wanted generation and the thread is read again afresh after it; a partial read resumes only
with its own cursor and seen set. `incomplete` (inaccessible, vanished), `failed` and partial reads verify nothing and
withdraw nothing; only a complete read may treat a vanished reply as deleted.

**Counters.** Slack calls are counted by purpose, method and variant (first, page, retry) and kept in the ledger
(`calls`, `GET /api/coverage` → `calls`): `live`, `reconcile:history`, `reconcile:active` (active work),
`thread:source`, `thread:evidence`, `thread:unknown root`, `recover` / `thread:recover` (the owner's link),
`audit`, `audit:apply` / `thread:audit`, `owner:<action>` (page actions such as accept or inputs retry), `page`.

**Feed (opt-in; `config.json` → `feed`).** Standalone is the default: no feed, nothing exported, nothing read.

```json
"feed": {
  "enabled": true,
  "export":  { "dir": "/path/shared/read-only/to/consumers", "channels": ["C…"], "id": "agdev-x", "retainDays": 14, "retainMax": 5000 },
  "sources": [ { "id": "agdev-y", "dir": "/path/where/agdev-y/exports", "team": "T…", "channels": ["C…"] } ]
}
```

- *Producer* (`export`): each live reply, edit or deletion received on the socket in a listed channel is appended to
  the journal in the receipt's transaction (replayed, reconciled and thread-read events never). An entry: per-channel
  sequence, stream generation, team, channel, root (from the event or the local ledger; else none: an unresolved
  reference), message, kind, version, receipt time. No text, files, tokens, owner choices or run details. The feed
  file `<dir>/<team>-<channel>.json` is replaced atomically on each change and every minute while connected, with
  the retained bounds (`first`, `last`), the producer's own interruptions and `published`. Retention: `retainDays`
  and `retainMax` per channel; the earliest available sequence is `first`. The directory must be a private,
  read-only handoff to the consumers the operator chose (an existing authenticated file share); the service exposes
  no endpoint for it.
- *Consumer* (`sources`): only the listed source id, team and channels, and only channels this site reads with its
  own bot. The first read enrolls (checkpoint = the source's `last`; earlier changes unknown). Each later read
  enqueues unseen sequences and advances the contiguous checkpoint in one transaction; holes wait, late arrivals are
  taken, duplicates collapse; a new stream generation (reset) or a range no longer retained (expired) is recorded as
  unverifiable. Files are checked when they change (local stat every minute) and at start and reconnect. An
  observation already held locally costs no call; otherwise its thread is queued (`thread:source`). A gap is
  `covered` only when the source enrolled before it, published past its end with no hole, and was not interrupted
  itself during it. An observation only names a thread to check: decisions come from this site's own read and the
  P1 classifier.
- Costs: an empty feed or a reconnect costs no Slack call; each distinct affected thread costs one read (plus pages).

**Audit (owner-started; `config.json` → `audit`: `{enabled, maxBudget}`, default enabled, 1000).** From an interval's
*audit…* link or `/audit/new`: choose the channel, optionally only given roots, optionally page the channel's history
for roots this site never stored. The page shows the interval, the evidence, the candidate roots, the estimated calls
and the limits, from the ledger alone. Starting requires a positive whole budget; every attempt (history page, thread
page, retry after a 429) is counted before it is sent. At the budget the audit pauses with its progress; *Continue*
adds budget, *Cancel* stops it; a restart pauses a running audit (continue explicitly). No timer or reconnect starts
or extends an audit. Candidates: roots whose reply metadata changed in the interval first, then kept roots newest
first (old roots included), then roots seen only in the history; reply counts can hide edits and deletions. The
audit opens nothing: findings (replies that would open a decision, or cannot be told) are listed with the roots
inspected and those not inspected. *Apply selected* reads each chosen thread again with this site's own access and
an apply budget of its own (current membership, the reply, the delivery it follows and handling elsewhere checked
afresh); nothing accepted, executed or delivered repeats. An audit is noted on the interval's record; it never
clears it. API: `GET /api/audits/estimate?channel=&gap=&history=1&roots=`, `POST /api/audits {channel, gap|from,to,
history, roots, budget}`, `GET /api/audits/<id>`, `POST /api/audits/<id>/continue {budget}`, `…/cancel`,
`…/apply {roots, budget}`.

**Pause.** `feed.enabled: false` stops journaling, exporting and reading feeds (checkpoints and items are kept);
`audit.enabled: false` refuses new audits. Live handling and recovery by link stay available.

**Standalone limit.** Without a trusted source, a reply that reached no listening site is found only by naming its
thread (recovery by link) or by an owner-started audit.

## HTTP

| Route | |
| --- | --- |
| `GET /` | the list: incoming, this site's requests, undelivered posts, connection state, posting form with the three kinds |
| `GET /request/<id>` | one request: the post and revisions, the decision (revision, intake, submitted text), this site's part (approval, route, run, children, report), questions and proposals, one row per participating site with its reports, files and links, the thread, approvals, Slack commands, the timeline |
| `GET /request/<id>/file/<file id>` | a file kept here: a request's input, or one another site attached (the submitted text gives the intake these URLs for the approved input) |
| `POST /request/<id>/inputs/retry` | read the root post again and fetch the input files that are not kept yet |
| `GET /api/guests` | the guest channels this site's bot is in (guide/guest-admin.md) |
| `GET /settings`, `POST /settings` | site name, channel, intake; the owner binding (read-only) |
| `GET /api/requests`, `GET /api/requests/<id>` | the same as JSON |
| `GET /api/requests/<id>/citation[?revision=N]` | one revision as the owner may cite it in a conversation (agguild p5): its own text and declaration, its input files by name, size and SHA-256 (no URL), whether the post changed since, this site's state and acceptance now |
| `POST /api/requests {text, mode: addressed\|select\|all, to?}` | post a request |
| `POST /api/requests/<id>/accept {revision, comment?, conversation?: {room, message, conductor}}` / `pass {reason?}` | the owner's decision on an incoming request; with `conversation`, taken in that room (above) |
| `GET /api/requests/<id>/inputs[?revision=N]` | the input files of a revision with this site's URLs, for ponderer's `tools/guild inputs --request` only: the acceptance's frozen list when that revision was approved, else the revision's kept files |
| `POST /api/requests/<id>/work {ref, target?, delegation?, note?}` | a conversation's acceptance: record a run commissioned for it (once per ref) |
| `POST /api/requests/<id>/report {summary, files?: [{run, path, name?}], bundles?: [{name, run, root?, paths, entry?}], links?}` | a conversation's acceptance: report once to the thread |
| `POST /api/requests/<id>/answer {prompt, text?, decision?: approve\|decline}` | answer a run's question; approve or decline a new-project proposal |
| `POST /api/requests/<id>/select {pkey\|site}` / `close` / `ack {report, text?}` / `changes {report, text}` | the requester's actions on this site's request |
| `POST /api/requests/<id>/confirm {ts, as: selection\|acknowledgement\|changes, report?}` | read a plain-language reply as one of those |
| `GET /recover?link=…` (or `channel`, `ts`), `GET /api/recover` | recovery preview of one named thread (read-only) |
| `POST /recover`, `POST /api/recover {link \| channel, ts}` | recover it: read again through the queue, classify, open what is still pending |
| `GET /api/coverage?before=&limit=` | mode (standalone / source), gaps by id page with their recovery records, the separated counts (queued local events, failed processing, observations awaiting verification, unverifiable, unknown intervals), items, sources, journal, audits, thread reads, deliveries not applied, the rollout preview, Slack calls (since start, and persisted `calls`) |
| `GET /coverage` | all intervals (paged), sources, observations, audits |
| `GET /audit/new`, `GET /audit/<id>`, `GET /api/audits`, `GET /api/audits/estimate`, `GET /api/audits/<id>` | audit form with the estimate, an audit's progress and findings |
| `POST /api/audits`, `POST /api/audits/<id>/continue\|cancel\|apply` | start (hard budget), continue, cancel, apply selected findings (budget) |
| `POST /api/feed/consume` | read the trusted sources' feeds now (local files) |
| `POST /api/requests/<id>/followup {text}` | this site, as the requester, writes a follow-up in its own request's thread |
| `POST /posts/<key>/files/<n>/retry` | send a pending report file again |
| `GET /health` | up, with the Slack connection, intake and owner binding |
| `GET /api/person-requests` | the owner's requests in agdev's provider contract (`agdev.person-requests.v1`; project.yaml `requests`), read by WFE's collector into 対応待ち (below) |
| `GET /api/notices/reconcile`, `POST /api/notices/reconcile` | compare each request's notice with signaller (preview); apply: withdraw the ones the ledger says are over (below) |

A JSON body (`content-type: application/json`) gets JSON back; a form gets a redirect.

**Page address.** Links in notices and Slack posts use the address set under *Page address* on the settings page, else `AGGUILD_PUBLIC_URL`, else the address the core's service directory reports, else `http://<machine host name>:<port>/`. On a host whose name other computers cannot resolve (WSL2, a LAN without DNS) set it to `http://<public_host>:8796/`; it is re-checked every 15 minutes and on saving the settings.

## What reaches the owner (ensure_notification p3)

`obligations.mjs` reads only this ledger, and only the requests that may need the owner (`ledger.attention()`:
open decisions, active work, open prompts, unacknowledged reports, active notices), never the whole history (never WFE's aggregate: the service consumes WFE's questions, so that would
loop). The owner is needed for, and WFE's 対応待ち lists:

| What | Why the owner | ID / opening |
| --- | --- | --- |
| Accept or pass an incoming request this site may take (not the owner's own post; still open; this site's part `candidate` or `changes-requested`) | the owner's instruction (agguild p1): nothing is taken automatically; each request is shown and starts only on explicit approval | the request; `r<revision>` (`.ch<ts>` after changes): an edit is a new opening, and accept checks the revision, recruitment, a guest's taker and the post again |
| Accept or pass a follow-up this site may take (the requester replied after a completed delivery) | a reply after delivery is new work: nothing starts without the owner's decision | `<request>:<reply ts>`; `r<revision>` of the reply |
| Received or changes on another site's report on the owner's request | only the requester judges the result; the reporting site waits | `<request>/report/<ts>` |
| A question or new-project proposal from the run on an accepted request | the run's own question (`alias`: WFE lists it once, with this page as its specialized action; a proposal is the second approval) | `<request>/prompt/<n>` |

Optional, on this page and as a notice only: offers on a select-one request (choosing is the requester's option),
the owner's own post seen as incoming, anything taken, closed, withdrawn or addressed elsewhere.

**Notices** (signaller, aghangout's お知らせ) are information and cover the optional cases too. Each post records the
revision signaller returns; a withdrawal names it, so a retry of an older withdrawal never takes down a newer post.
Only signaller's `404 notice-absent` counts as gone. An acknowledgement or changes typed in the thread withdraw the
notice as the page's do. The repair (`reconcileNotices`, 20 s after start and every 15 minutes) compares the notice of
each request that may need the owner, and of each request whose notice signaller still holds (not the whole
history), with `noticeWanted` and withdraws, at the revision just read, only what the facts say is over; a
missing notice is reported, never re-posted. It never posts to Slack, decides or changes a request.
`by` is the installation's person (from WFE's service directory) unless given.
