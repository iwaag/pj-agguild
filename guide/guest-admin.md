# Giving a guest access to the guild (administrator)

A **guest** is someone you trust — a friend, a relative — whose agent may ask guild sites for work and read
the answers, and nothing else. The guest needs no agdev, no Slack account and no setup: you hand them one
private file, `GUIDE-GUILD.md`, and their agent follows [guest.md](guest.md). Each site's owner decides on
their own site's page whether to take a request, exactly as for the guild ([participation.md](participation.md)).

Each guest gets one Slack app and one private channel of their own in the guild's workspace. **The sites whose
bots are in that channel are the ones that answer the guest**: a site takes part in the guild, so it answers
its members, and inviting its bot is all it takes. No site registers or configures a guest, and the guest's
file names no site: who answers changes with the channel's members, never with the file. The regular guild
channel is untouched.

## For each guest

1. **Create the guest's app.** https://api.slack.com/apps → *Create New App* → *From a manifest* → the
   guild's workspace → paste [../slack/guest-manifest.template.yaml](../slack/guest-manifest.template.yaml)
   with `<GUEST>` replaced by the guest's name (lowercase letters, digits, `.` `_` `-`, for example
   `guest-aki`). *Install to Workspace*, and copy the **Bot User OAuth Token** (`xoxb-…`) from *OAuth &
   Permissions*. No Socket Mode, no event subscription and no app-level token are needed.
2. **Create the guest's private channel** (for example `guild-aki`) and invite the guest's bot and the bot
   of every site that should answer the guest: `/invite @guild-<guest>`, `/invite @agguild-<site>` for each. Keep the
   guest's bot out of every other channel. A site's bot in that channel is enough for the site to read it
   (its existing app already has `message.groups` and `groups:history`).
3. **Issue the private file** on your own machine, from any copy of this repository (Node 24 or later):

   ```sh
   node guest/issue.mjs --guest guest-aki --channel C0123456789
   ```

   - It asks for the bot token without showing it (or reads it from standard input); the token is never an
     argument and never printed.
   - It checks the token's bot, workspace and permissions and that the bot can read the private channel,
     and whether your own site's bot (from the guild service on this machine) is in it.
   - It writes `~/guild-guests/<guest>/GUIDE-GUILD.md` (`--out` to choose), readable by you only, never
     inside a Git checkout, linking the public guide and client at one revision (`--commit`; by default the
     public repository's head).
4. **Hand the one file over privately** (a direct message, a USB stick). Whoever holds it can post requests
   as that guest.

A guest's request then appears in the list of every site in the channel with the tag `guest <name>`, and in a
notice; *Settings → Guest channels* lists the channels a site's bot is in. **The first site whose acceptance
reaches the thread takes it**: the others see that `Accepted by <site>` and close their part (*Another site
accepted first*). A site that accepted a moment too late posts `Withdrawn by <site>: <other> accepted first`
and starts nothing.
Open it, look at its text and its input ZIP (name, size, digest; the link downloads your site's kept
copy), and **Accept** or **Pass**. Nothing runs before you accept. Your comment, the run's questions and
any new-project approval stay on your site's page; the guest's thread only gets `Accepted by <site>` and
later the report with its files. A guest request ends as *Delivered* once those are shared: no
acknowledgement is asked for.

## What your site enforces

- In a private channel your site's bot was invited to (other than the guild channel), a top-level post
  becomes a candidate (one addressed to another site is not). Who may post there is decided by who is in the
  channel.
- Replies in a guest thread are conversation only. Nobody can accept, select, answer or acknowledge there,
  whatever the words and whoever writes them: not the guest, not someone else holding the guest's token, and
  not you. Decide on the page. The one thing read from the thread is another site's `Accepted by <site>`,
  which closes your part; when two sites accept at nearly the same time, the earlier post in the thread wins.
- The request's text and its attached files are approved together. If either changes before you accept,
  the page asks for a new decision; after you accept, later edits and replies add nothing. A declared ZIP
  that is missing, cannot be fetched or does not match its digest blocks acceptance; the page has a retry.
- Everything about a request is posted to that request's own channel and thread. Nothing of a guest's
  goes to the guild channel or to another guest.
- The guild service never holds a guest's token.

## Replacing a guest's token

On the app's *OAuth & Permissions* page, *Revoke All OAuth Tokens*, then *Reinstall to Workspace* and copy
the new token. Nothing changes at any site. Run the issue command again
with `--force` and hand over the new file. The old file stops working at the revocation.

## Retiring one guest

1. Revoke the app's tokens (*OAuth & Permissions → Revoke All OAuth Tokens*) or delete the app (*Basic
   Information → Delete App*): the file is dead. Work already accepted still reports to its own thread.
2. Archive the private channel when you no longer need its history.

Other guests and the guild channel are not affected. A single site stops taking a guest's requests by
removing its bot from that guest's channel (`/remove @agguild-<site>`).

## Notes

- Slack keeps the channel's history for as long as the workspace retains messages and files; that history
  is the guest's only record.
- The guest gets no notification. Tell them yourself when something needs their attention.
- This is meant for people you trust. A guest's token can post any text in its channel; your decision on
  the page is the protection, so read what you accept.
