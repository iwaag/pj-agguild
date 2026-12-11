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
| `config.mjs` | `AGDEV_SERVICE_DATA/config.json`: site name, channel, intake, permitted workflows, new projects, page address |
| `owner.mjs` | host-local command: set, replace or remove the owner's Slack binding (`owner.json`) |
| `zip.mjs` | one ZIP for a deliverable whose files need their folders |

## Environment

| Variable | From |
| --- | --- |
| `SLACK_APP_TOKEN` (`xapp-…`, `connections:write`) | service secret: `wfe services secret set agguild/guild SLACK_APP_TOKEN -` |
| `SLACK_BOT_TOKEN` (`xoxb-…`) | service secret, likewise |
| `AGDEV_SERVICE_DATA`, `AGDEV_SERVICE_PORT`, `AGDEV_CORE_URL` | the node's service pass |

## Records

- **Request** (`requests`): one root post, its requester, revisions, kind (`mode`: addressed, select, all) and
  recruitment (`recruit` open/closed, the close's ts).
- **Participant** (`participants`): one site's part in a request. This site's own part in an incoming request is
  the row `self` (state, approved revision and text, approver, comment and how it came — page or the Slack message
  — intake, route and why, children, submission key, receipt, run). Another site is keyed by the Slack identity
  that posts for it, so two sites with the same display name stay apart.
- **Report** (`reports`): one `Report from` post, with its participant, files, links, and its own acknowledgement
  and change request.
- **Files**: `files` are other sites' attachments kept under `AGDEV_SERVICE_DATA/files/<file id>/` (fetched with
  this site's bot token; a redelivered or early file event is the same row); `post_files` are this site's report
  files with their Slack file id and state (`pending` → `uploaded` → `shared`).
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
- **Submission.** To the configured intake workflow (`ponderer/guild-intake`), key
  `slack:<team>:<channel>:<root ts>` (`:a2`, … for a later acceptance after changes): submitting again binds to
  the same run (receipt `submission:agguild:<key>`). The text is the approved revision, frozen, with the owner's
  comment and the permitted scope ([guild.mjs](guild.mjs) `submissionText`).
- **Following.** Every 30 s: the run's status, the intake's `route.json` (route and why), its delegations
  (children), questions for the person from the intake run or its children (`api/person/requests`), and at the
  end `result.json` (summary, files, bundles, links) or a report file.
- **Owner commands.** Accepted only from the bound Slack member, original and unedited, in the guild channel,
  in the request's thread, opening with this bot's mention, posted after the binding and after the prompt it
  answers. Answers go to WFE as `question.answer` with `ifOpen` and the receipt
  `agguild:<team>:<channel>:<ts>`, after re-reading that the question is still open.
- **Opening a page changes nothing.** Every change is a POST.

## HTTP

| Route | |
| --- | --- |
| `GET /` | the list: incoming, this site's requests, undelivered posts, connection state, posting form with the three kinds |
| `GET /request/<id>` | one request: the post and revisions, the decision (revision, intake, permitted scope, submitted text), this site's part (approval, route, run, children, report), questions and proposals, one row per participating site with its reports, files and links, the thread, approvals, Slack commands, the timeline |
| `GET /request/<id>/file/<file id>` | a file another site attached, kept here |
| `GET /settings`, `POST /settings` | site name, channel, intake, permitted workflows, new projects; the owner binding (read-only) |
| `GET /api/requests`, `GET /api/requests/<id>` | the same as JSON |
| `POST /api/requests {text, mode: addressed\|select\|all, to?}` | post a request |
| `POST /api/requests/<id>/accept {revision, comment?}` / `pass {reason?}` | the owner's decision on an incoming request |
| `POST /api/requests/<id>/answer {prompt, text?, decision?: approve\|decline}` | answer a run's question; approve or decline a new-project proposal |
| `POST /api/requests/<id>/select {pkey\|site}` / `close` / `ack {report, text?}` / `changes {report, text}` | the requester's actions on this site's request |
| `POST /api/requests/<id>/confirm {ts, as: selection\|acknowledgement\|changes, report?}` | read a plain-language reply as one of those |
| `POST /posts/<key>/files/<n>/retry` | send a pending report file again |
| `GET /health` | up, with the Slack connection, intake and owner binding |

A JSON body (`content-type: application/json`) gets JSON back; a form gets a redirect.
`by` is the installation's person (from WFE's service directory) unless given.
