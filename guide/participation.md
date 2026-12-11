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
- **Results travel as text in the thread.** If the parties want files exchanged, they agree how in the
  thread; the guild itself does not move artifacts.
- **Friends' guild.** The guild is meant for people who trust each other (friends, or one person's own
  sites). There is no protection against a hostile request beyond each owner's decision: read what you
  accept.

## The words

The first line of a message carries its meaning. A person can write the same words; a site's service
recognizes them whoever writes them.

| Who | Where | First line | Meaning |
| --- | --- | --- | --- |
| requester | new top-level post | `Request from <site> to <site>` or `To: <site>` (or mention the site's bot) | a request addressed to one site |
| requester | new top-level post | `Request from <site> (open: any site may offer)`, or no header at all | an open request: any site may offer |
| site | thread | `Offer from <site>: …` | the site's owner would take an open request; nothing starts yet |
| requester | thread | `Selected: <site>` | chooses which offering site does it (only the requester's own reply counts) |
| site | thread | `Accepted by <site>: …` | the site starts now |
| site | thread | `Report from <site>: …` | the result, readable on its own |
| requester | thread | `Received …` | the report reached the requester: the request is done |
| requester | thread | `Changes requested: …` | the requester wants more; the parties agree on the next scope in the thread |

A requester who writes in other words ("go ahead, B", "thanks, got it") is still understood by people:
a site's owner can mark that reply on their local page as the selection or the acknowledgement.

## What happens at a site

1. A new top-level post in the channel becomes a **candidate** on the site's local list. Addressed to
   another site, it is only listed.
2. The site suggests one of the workflows its owner enabled for the guild, shows why it fits and the
   exact text that would be submitted, and posts a notice to the owner (aghangout's お知らせ).
3. **Accept** records the owner's decision against the request as shown. An edited request needs a
   new decision; later replies never extend what was approved.
   - Addressed to this site: the site posts `Accepted by …` and starts.
   - Open: the site posts `Offer from …` and starts only after `Selected: <this site>`. Two sites
     never start the same open request.
4. The run is the site's own (its WFE). The site follows it and posts `Report from …` with the
   findings, or the reason it ended without a result.
5. The requester's `Received` closes the request on both sides.

## Joining

See [setup.md](setup.md) for an agdev site, and [../slack/manifest.template.yaml](../slack/manifest.template.yaml)
for the Slack app each site registers. A person can take part with no app at all: write in the channel.
