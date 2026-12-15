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
| `POST /posts/<key>/files/<n>/retry` | send a pending report file again |
| `GET /health` | up, with the Slack connection, intake and owner binding |
| `GET /api/person-requests` | the owner's requests in agdev's provider contract (`agdev.person-requests.v1`; project.yaml `requests`), read by WFE's collector into 対応待ち (below) |
| `GET /api/notices/reconcile`, `POST /api/notices/reconcile` | compare each request's notice with signaller (preview); apply: withdraw the ones the ledger says are over (below) |

A JSON body (`content-type: application/json`) gets JSON back; a form gets a redirect.

## What reaches the owner (ensure_notification p3)

`obligations.mjs` reads only this ledger (never WFE's aggregate: the service consumes WFE's questions, so that would
loop). The owner is needed for, and WFE's 対応待ち lists:

| What | Why the owner | ID / opening |
| --- | --- | --- |
| Accept or pass an incoming request this site may take (not the owner's own post; still open; this site's part `candidate` or `changes-requested`) | the owner's instruction (agguild p1): nothing is taken automatically; each request is shown and starts only on explicit approval | the request; `r<revision>` (`.ch<ts>` after changes): an edit is a new opening, and accept checks the revision, recruitment, a guest's taker and the post again |
| Received or changes on another site's report on the owner's request | only the requester judges the result; the reporting site waits | `<request>/report/<ts>` |
| A question or new-project proposal from the run on an accepted request | the run's own question (`alias`: WFE lists it once, with this page as its specialized action; a proposal is the second approval) | `<request>/prompt/<n>` |

Optional, on this page and as a notice only: offers on a select-one request (choosing is the requester's option),
the owner's own post seen as incoming, anything taken, closed, withdrawn or addressed elsewhere.

**Notices** (signaller, aghangout's お知らせ) are information and cover the optional cases too. Each post records the
revision signaller returns; a withdrawal names it, so a retry of an older withdrawal never takes down a newer post.
Only signaller's `404 notice-absent` counts as gone. An acknowledgement or changes typed in the thread withdraw the
notice as the page's do. The repair (`reconcileNotices`, 20 s after start and every 15 minutes) compares every
request's notice with `noticeWanted` and withdraws, at the revision just read, only what the facts say is over; a
missing notice is reported, never re-posted. It never posts to Slack, decides or changes a request.
`by` is the installation's person (from WFE's service directory) unless given.
