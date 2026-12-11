# The guild service (`guild`)

One process per site: a Slack app of its own in the guild's workspace (Socket Mode, outbound only), a
SQLite ledger, the local pages for the owner and the requester, notices through signaller, and runs
through the local WFE. Plain Node ≥ 24, no packages: `node service/main.mjs`.

| File | |
| --- | --- |
| `main.mjs` | start: Slack identity, the page address, the socket, the periodic passes |
| `slack.mjs` | Web API calls (form-encoded, 429 retried) and the Socket Mode connection |
| `ledger.mjs` | `AGDEV_SERVICE_DATA/guild.sqlite`: events, messages, requests, revisions, offers, posts, timeline |
| `guild.mjs` | the guild's words ([../guide/participation.md](../guide/participation.md)), the workflow suggestion, the submitted text |
| `engine.mjs` | what the service does with messages and decisions |
| `core.mjs` | WFE (`api/projects`, `api/submissions`, run records) and signaller notices |
| `web.mjs` | pages and the HTTP API |
| `config.mjs` | `AGDEV_SERVICE_DATA/config.json`: site name, channel, enabled workflows, page address |

## Environment

| Variable | From |
| --- | --- |
| `SLACK_APP_TOKEN` (`xapp-…`, `connections:write`) | service secret: `wfe services secret set agguild/guild SLACK_APP_TOKEN --file …` |
| `SLACK_BOT_TOKEN` (`xoxb-…`) | service secret, likewise |
| `AGDEV_SERVICE_DATA`, `AGDEV_SERVICE_PORT`, `AGDEV_CORE_URL` | the node's service pass |

## Delivery and records

- **Incoming.** Every Socket Mode envelope is written to `events` before its acknowledgement is sent;
  a redelivery has the same `event_id` and is ignored. Messages are kept by `(channel, ts)`, so the
  same message from the socket and from a reconcile read is applied once. After each (re)connect and
  every ten minutes the service reads the channel's history since the last seen message and the
  replies of every open request (`conversations.history` / `conversations.replies`).
- **Own posts.** Each post is a row of `posts` before the Slack call, with a key carried in the
  message's metadata (`agguild_post`). A post whose call may have reached Slack stays `uncertain` and
  is looked for in the thread (by that key) before it is sent again. Undelivered posts are listed on
  the home page.
- **Request identity.** `<team>:<channel>:<root ts>`. The WFE submission key is
  `slack:<team>:<channel>:<root ts>`: submitting again, after a timeout, a double click or a restart,
  binds to the same run (receipt `submission:agguild:<key>`).
- **Decisions.** Accept carries the revision the page showed; a different current revision refuses it.
  An edit of the post before the start withdraws an approval. The submitted text is the approved
  revision, frozen ([guild.mjs](guild.mjs) `submissionText`).
- **Opening a page changes nothing.** Every change is a POST.

## HTTP

| Route | |
| --- | --- |
| `GET /` | the list: incoming, this site's requests, undelivered posts, connection state |
| `GET /request/<id>` | one request: the post and its revisions, the decision (Accept/Pass with the suggested workflow and the text to be submitted), offers, the report, the thread, the run link, the timeline |
| `GET /settings`, `POST /settings` | site name, guild channel, workflows enabled for the guild |
| `GET /api/requests`, `GET /api/requests/<id>` | the same as JSON |
| `POST /api/requests {text, to?}` | post a request (open without `to`) |
| `POST /api/requests/<id>/accept {revision, workflow}` / `pass {reason?}` | the owner's decision on an incoming request |
| `POST /api/requests/<id>/select {site}` / `ack {text?}` / `changes {text}` | the requester's actions on this site's request |
| `POST /api/requests/<id>/confirm {ts, as: selection\|acknowledgement\|changes}` | read a requester's plain-language reply as one of those |
| `GET /health` | up, with the Slack connection state |

A JSON body (`content-type: application/json`) gets JSON back; a form gets a redirect.
`by` is the installation's person (from WFE's service directory) unless given.
