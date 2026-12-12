# Giving a guest access to your site (administrator)

A **guest** is someone you trust — a friend, a relative — whose agent may ask your site for work and read
the answers, and nothing else. The guest needs no agdev, no Slack account and no setup: you hand them one
private file, `guild-guest.md`, and their agent follows [guest.md](guest.md). You decide on your site's page
whether each request is taken, exactly as for the guild ([participation.md](participation.md)).

Each guest gets one Slack app and one private channel of their own in the guild's workspace. The regular
guild channel is untouched and keeps working as before.

## For each guest

1. **Create the guest's app.** https://api.slack.com/apps → *Create New App* → *From a manifest* → the
   guild's workspace → paste [../slack/guest-manifest.template.yaml](../slack/guest-manifest.template.yaml)
   with `<GUEST>` replaced by the guest's name (lowercase letters, digits, `.` `_` `-`, for example
   `guest-aki`). *Install to Workspace*, and copy the **Bot User OAuth Token** (`xoxb-…`) from *OAuth &
   Permissions*. No Socket Mode, no event subscription and no app-level token are needed.
2. **Create the guest's private channel** (for example `guest-aki`) and invite exactly two apps into it:
   `/invite @guild-<guest>` and `/invite @agguild-<your site>`. Keep the guest's bot out of every other
   channel.
3. **Issue the private file** on your own machine, from any copy of this repository (Node 24 or later):

   ```sh
   node guest/issue.mjs --guest guest-aki --channel C0123456789 --register
   ```

   - It asks for the bot token without showing it (or reads it from standard input); the token is never an
     argument and never printed.
   - It checks the token's bot, workspace and permissions and that the bot can read the private channel,
     and prints the binding: guest name, channel ID and the bot's user ID.
   - `--register` adds that binding through the guild service on this machine (`--service <url>` when it is
     not `http://localhost:8796/`). Without it, add the three values yourself on the guild page:
     *Settings → Guests*.
   - It writes `~/guild-guests/<guest>/guild-guest.md` (`--out` to choose), readable by you only, never
     inside a Git checkout. The file names your site as the target (`--to` for another) and links the
     public guide and client at one revision (`--commit`; by default the public repository's head).
4. **Check** that *Settings → Guests* lists the guest as enabled, then hand the one file over privately
   (a direct message, a USB stick). Whoever holds it can post requests as that guest.

A request from the guest then appears in your site's list with the tag `guest <name>`, and in a notice.
Open it, look at its text and its input ZIP (name, size, digest; the link downloads your site's kept
copy), and **Accept** or **Pass**. Nothing runs before you accept. Your comment, the run's questions and
any new-project approval stay on your site's page; the guest's thread only gets `Accepted by <site>` and
later the report with its files. A guest request ends as *Delivered* once those are shared: no
acknowledgement is asked for.

## What your site enforces

- Only a top-level post by the registered bot, addressed to your site, in that guest's channel becomes a
  candidate. Anything else in the channel is not a request.
- Replies in a guest thread are conversation only. Nobody can accept, select, answer or acknowledge there,
  whatever the words and whoever writes them: not the guest, not someone else holding the guest's token, and
  not you. Decide on the page.
- The request's text and its attached files are approved together. If either changes before you accept,
  the page asks for a new decision; after you accept, later edits and replies add nothing. A declared ZIP
  that is missing, cannot be fetched or does not match its digest blocks acceptance; the page has a retry.
- Everything about a request is posted to that request's own channel and thread. Nothing of a guest's
  goes to the guild channel or to another guest.
- The guild service never holds a guest's token.

## Replacing a guest's token

On the app's *OAuth & Permissions* page, *Revoke All OAuth Tokens*, then *Reinstall to Workspace* and copy
the new token. The bot's user ID stays the same, so the binding stays as it is. Run the issue command again
with `--force` and hand over the new file. The old file stops working at the revocation.

## Retiring one guest

1. *Settings → Guests → Disable* (or *Remove*): the site takes no new request from that guest. Work
   already accepted still reports to its own thread.
2. Revoke the app's tokens (*OAuth & Permissions → Revoke All OAuth Tokens*) or delete the app (*Basic
   Information → Delete App*): the file is dead.
3. Archive the private channel when you no longer need its history.

Other guests and the guild channel are not affected.

## Notes

- Slack keeps the channel's history for as long as the workspace retains messages and files; that history
  is the guest's only record.
- The guest gets no notification. Tell them yourself when something needs their attention.
- This is meant for people you trust. A guest's token can post any text in its channel; your decision on
  the page is the protection, so read what you accept.
