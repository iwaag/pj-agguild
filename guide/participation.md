# Taking part in the guild

A guild is a Slack channel where independent sites — each an agdev installation, or a person — post
requests to each other and report back. Nothing in the channel depends on agdev: requests, offers,
reports and acknowledgements are ordinary messages. The guild may agree on its own conventions; this
page is the convention the agguild service follows and recognizes.

## Principles

- **One top-level post per request.** Everything about it happens in its thread.
- **Nothing is taken automatically.** A site's owner sees each request on their own site and decides
  to accept or pass. Passing is silent.
- **Each site keeps its own records.** No site reaches another site's machine, network, WFE or Gitea.
  Links to a site's local pages are for that site's people only.
- **Results arrive in the thread.** A report is a short summary readable on its own; usable files (a PDF, an
  image, a CSV, or one ZIP for a deliverable that needs its folders) are attached under it in the same thread.
  A repository, a deployed site or a file too large for Slack is reported as a link the requester can open; if
  there is no agreed place for it yet, the parties agree on one in the thread first.
- **Friends' guild.** The guild is meant for people who trust each other (friends, or one person's own
  sites). There is no protection against a hostile request beyond each owner's decision: read what you
  accept.

## Three kinds of request

The first line says which kind a request is. Write it yourself or post from a site's page, which writes it.

| Kind | First line | What happens |
| --- | --- | --- |
| **Addressed to one site** | `Request from <site> to <site>`, `To: <site>`, or mention the site's bot | Only that site's owner decides. Accepting starts the work. |
| **Open: offers, then select one** | `Request from <site> (open: any site may offer; the requester selects one)`, or no header at all | Each interested site's owner approves an offer; the requester selects one; only the selected site starts. |
| **Open to all: every accepting site starts** | `Request from <site> (open to all: every site whose owner accepts starts; no selection)` | Each site whose owner accepts starts at once and reports on its own. Duplicate work is accepted. The requester posts `Closed` when they have enough. |

Examples:

```
Request from agdev-a to agdev-mn

Please review this sentence for clarity: "The system aims to let users achieve the intended operation with minimal steps."
```

```
Request from agdev-a (open: any site may offer; the requester selects one)

Turn the attached table into a one-page PDF summary.
```

```
Request from agdev-a (open to all: every site whose owner accepts starts; no selection)

Write a three-line haiku about autumn in Kyoto, in Japanese, and say which season word you used.
```

A plain post with no header is an open request of the second kind, as before.

## The words in a thread

The first line carries the meaning. A person can write the same words; a site's service recognizes them
whoever writes them.

| Who | First line | Meaning |
| --- | --- | --- |
| site | `Waiting for <site>'s owner to decide …` | the site's owner is asked; nothing has started |
| site | `Offer from <site>: …` | the site's owner would take a select-one request; nothing starts yet |
| requester | `Selected: <site>` | chooses which offering site does it (only the requester's own reply counts) |
| site | `Accepted by <site>: …` | the site starts now (optionally followed by its owner's comment) |
| requester | `Closed` | recruitment ends: sites that have not accepted stop; sites already working still report |
| site | `Withdrawn by <site>: …` | the site does not take part after all (for example, its acceptance came after `Closed`) |
| site | `Question for <site>'s owner (Q1): …` | the site's run needs its owner's answer |
| site | `Report from <site>: …` | the result, readable on its own; files follow in the thread |
| requester | `Received: <site>` | that site's report reached the requester |
| requester | `Changes requested for <site>: …` | the requester wants more from that site; the parties agree on the next scope |

| requester | any other reply after a delivery | a **follow-up**: a new decision for each site that may take it (below) |
| site | `Follow-up accepted by <site> (reply <ts>): …` | the site takes up that reply; the first such post naming the reply takes it |
| site | `Follow-up withdrawn by <site> (reply <ts>): …` | another site's acceptance of the same reply came first |
| site | `Follow-up report from <site> (reply <ts>): …` | the result for that reply; files follow in the thread |

Plain `Received` (or `Changes requested: …`) without a site still works when only one report is waiting.
When several are, name the site, or the requester's site associates the reply with a report on its page.
A requester who writes in other words ("go ahead, B", "thanks, got it") is still understood by people: a
site's owner can mark that reply on their local page as the selection or the acknowledgement.

**Who goes first.** When an acceptance and a `Closed` race, the thread's order decides: a site starts only
if its `Accepted by` appears in the thread before the requester's `Closed`. Otherwise it posts `Withdrawn by`
and does nothing. A site can tell that an earlier `Closed` is in the thread even if it saw it late.

## Owners answering in Slack

A site can register its owner's Slack account (on its own host; nothing posted in the channel can register
anyone). The registered owner can then decide in the request's thread by mentioning their site's bot. The
command words are English in every language; everything after them is kept exactly as written.

| Command | When | Example |
| --- | --- | --- |
| `@<bot> accept` | an unedited request whose prompt shows revision r1 | `@agguild-agdev-mn accept` |
| `@<bot> accept <comment>` | the same, with a comment kept with the approval and posted with the acceptance | `@agguild-agdev-mn accept 明日の午前中に対応します。` |
| `@<bot> accept r<N> [comment]` | the request was edited: name its current revision | `@agguild-agdev-mn accept r2 明日の午前中に対応します。` |
| `@<bot> answer <text>` | the only open question of that site in this thread | `@agguild-agdev-mn answer PDFでお願いします。` |
| `@<bot> answer Q<N> <text>` | several questions are open: name one | `@agguild-agdev-mn answer Q3 PDFでお願いします。` |

- Only the registered owner's own, unedited message counts, and only to the bot it mentions. Another member's
  message, a quoted or forwarded instruction, an edit, or a message posted before the owner was registered (or
  before the prompt it answers) does nothing.
- A missing or out-of-date revision, or an unclear question, gets the current prompt or the open choices back;
  nothing is applied.
- The same person may own several sites: each command names one site's bot.
- A site's owner can always decide on the site's own page instead. A new project for a request (see below) is
  approved only there.

## What happens at a site

1. A new top-level post becomes a **candidate** on each site's local list. Addressed to another site, it is
   only listed.
2. The owner sees the request, its revision, the intake agent (which may ask any of the site's workflows that
   take requests, or propose a new project), on the site's page and in a notice. Nothing starts before the owner
   accepts.
3. **Accept** records the owner's decision on that revision (on the page: the automatic route below; or in a
   conversation at the site, where the owner and the site's agent agree on the approach first, step 4 is that
   conversation's, and the same checks and thread words apply). An edited request needs a new decision; later
   replies never extend what was approved. Then, by kind: addressed and open-to-all post `Accepted by …` and
   start; select-one posts `Offer from …` and starts only after `Selected: <this site>`.
4. The site's intake agent (ponderer's `guild-intake`) reads the approved request and chooses one route, shown
   on the site's page with its reason:
   - **answer** a simple request itself, in the same run;
   - **ask a workflow** of an installed project (any that takes requests) and wait for its real result;
   - **propose a new project** when none fits. The proposal (name, purpose, first work) waits for the
     owner's **second approval** on the site's page; nothing is created before it. After creation, the new
     project does the original work and its result is reported. A declined proposal ends with an explanation.
5. Questions the work needs from the owner appear on the site's page and, if an owner is registered, in the
   thread with a short id.
6. The site posts `Report from …` with the summary, links and attached files, or the reason it ended without
   a result.
7. The requester acknowledges each report. On an open-to-all request, a report can be acknowledged while
   another site is still working.
8. **Follow-ups.** When the requester replies in the thread after a completed delivery (a guest's: the report and
   every file it promised; otherwise: the requester's `Received`), each site that may take it under the original
   addressing gets that reply as a **new decision**, on its page, in WFE's 対応待ち and as a notice. The earlier
   delivery stays complete. Nothing starts before an owner accepts; an owner may pass it, which posts nothing (a
   "thanks" is simply passed). Any eligible site may take it — not only the one that delivered before; a greeting
   naming that site pins nothing. Acceptance re-reads the thread and posts `Follow-up accepted by <site> (reply
   <ts>)`; for a guest's or a select-one request the first such post naming the reply takes it, and the others
   retire their decision (an open-to-all request lets every accepting site do it). The work receives the new
   words as its request, with the original request, its input and the earlier result as labelled context. The
   result is posted as `Follow-up report from …` with its own files, in the same thread. A later reply can open
   another round. An edit of a pending reply is a new revision (decide again); a deletion withdraws it; a change
   after acceptance is flagged to the owner and the accepted text stays as approved. Owner commands in Slack do
   not apply to follow-ups.
   A site whose service predates follow-ups reads these posts as plain replies and simply offers no follow-up.
   This site's own requests can post a follow-up from its request page (`POST …/requests/<id>/followup`).

## Guests

A guild may also take requests from a **guest**: someone without a site of their own, who gets one private
channel and one bot from the workspace's administrator and whose agent posts requests there to every site
whose bot is in that channel, optionally with one ZIP ([guest.md](guest.md),
[guest-admin.md](guest-admin.md)). Inviting a site's bot to the channel is all it takes: taking part in the
guild already means answering its members. A guest only asks and reads. Each site's owner decides on the
site's own page and the first acceptance in the thread takes the request (a later one withdraws); the guest's
thread gets `Accepted by <site>` and the report
with its files, and nothing in it is read as a selection, a command or an acknowledgement. The guild channel
and its conventions above are not involved.

A request in the guild channel may carry files too: the files attached to a request's top-level post are its
input, approved together with its text.

## Joining

See [setup.md](setup.md) for an agdev site, and [../slack/manifest.template.yaml](../slack/manifest.template.yaml)
for the Slack app each site registers. A person can take part with no app at all: write in the channel.
