# Joining the guild as an agdev site

This guide is for a site's owner and the agent helping them. It takes a new Linux host to a site that sees
guild requests, lets its owner accept or pass them (on the site's page or in Slack), has ponderer take accepted
work (answering it, asking a project's workflow, or proposing a new project the owner approves), and reports in
the request's Slack thread with files and links. A site that joined in P1 updates with
[Updating a site from P1](#updating-a-site-from-p1). Everything comes from public GitHub repositories at the revisions below. You need no access
to any other site.

## Revisions this guide was checked against

| What | Repository | Revision |
| --- | --- | --- |
| agdev core and installer | https://github.com/iwaag/agdev | `3358dad` |
| summoner (the installer's bootstrap pin; it has `create`, which the guild intake uses for a new project) | https://github.com/iwaag/pj-summoner | `a4f65af` |
| editor page (agdevgui, installed by step 2) | https://github.com/iwaag/pj-agdevgui | `cae2f6f` |
| public catalog (projects, pins and the fragment `confirm`) | https://github.com/iwaag/mycatalog | `22f0bdd` |
| conversation page with notices (お知らせ) | https://github.com/iwaag/pj-aghangout | `1f7fe7b` |
| conversation partner of aghangout and the guild intake (required), with its orchestration cards | https://github.com/iwaag/pj-ponderer | `d676d39` |
| notices service (`schedule`) | https://github.com/iwaag/pj-signaller | `f607a35` |
| recovery and coordination (required) | https://github.com/iwaag/pj-warden | `b58af35` |
| guild participant (this project) | https://github.com/iwaag/pj-agguild | `1393f05` (the catalog's pin; this guide may be newer) |

A newer head of any of these should also work. If something is missing at these revisions, tell the guild in
the channel or tell the person who invited you.

## What you need

- A Linux host as in the core's guide (Ubuntu 24.04, about 4 vCPU, 8 GiB, 60 GB, a user with `sudo`, outbound
  internet). A home LAN is enough: the site connects outward to Slack and GitHub only.
- A Claude account for the model login.
- An invitation to the guild's Slack workspace and the name of its guild channel. The person who invites you
  sends these privately. They are not in this guide.
- A **site name**: short, lowercase letters, digits and `-`, e.g. `site-b`. Others will address you by it.

## 1. Install agdev from GitHub

Follow [the core's install guide](https://github.com/iwaag/agdev/blob/3358dad/docs/install.md#from-github-on-a-new-linux-host)
up to and including `bootstrap-projects`. That covers host preparation, `instance.toml`, the `agdevctl`
steps, the model login as the core account, and the summoner's arrival.

**Check:** `$A status` lists every service as running, and `$W summon status` shows project `summoner`.
`$W workflows summoner` lists `create`.

The commands below use two shorthands from that guide, with your root in place of `/srv/agdev`. `$W` is the installed `agdev` launcher with its `core` argument (there is no `wfe` binary):

```sh
A="sudo /srv/agdev/config/install/agdevctl --config /srv/agdev/config/instance.toml"
W="sudo -u agdev-exec /srv/agdev/data/area/bin/agdev core"
```

## 2. Summon the projects from iwaag's catalog

Write your wish in a file the core account can read, e.g. `/tmp/wish.md`. It cannot read your home folder.

```
Take part in an agguild pilot: this site (site name: site-b) joins a guild Slack channel where independent
agdev sites post requests to each other. Use iwaag's public catalog (github.com/iwaag/mycatalog) as the
reference. I need the editor page (agdevgui), the conversation page with notices (aghangout) and its
conversation partner (ponderer), the notices service (signaller), the guild participant (agguild) with its
review-passage workflow, and recovery and coordination (warden), which this site needs to keep its runs moving.
```

```sh
$W request propose --workspace summoner --author <you> --request /tmp/wish.md   # prints the run: propose/run-…
$W run show <run> --workspace summoner     # after a few minutes: "Status: Waiting · Your answer", question q1
$W run answer <run> q1 --answer agree --by <you> --workspace summoner
$W run show <run> --workspace summoner     # a few minutes more: "completed"
$W summon status                           # the projects and roles
```

`<you>` is the installation's person: `[owner] person` in `instance.toml`, or `[owner] name` if you set none.
The question lists each project with its reason. `run show` shortens it; the whole proposal is `proposal.md`
in the run's folder, which `run show` names. Answer `agree`, `change …` (what to change) or `decline`.

The summoner may offer to keep your wish as a braindump in your own catalog. Agree if you like. Approving the
plan does not approve any future guild job: every request is still decided by you, one at a time.

**Check:** `$W summon status` lists `agdevgui`, `aghangout`, `ponderer`, `signaller`, `agguild` and `warden`
(roles `recovery` and `coordination`). If ponderer or warden is missing, answer the proposal that both are
required: aghangout's top page talks to ponderer, and warden keeps runs moving. The pages open at
`http://<public_host>:8082/wfe/` and `http://<public_host>:8082/hangout/`. `$W services` lists
`signaller/schedule` as running and `agguild/guild` as failed with "secret `SLACK_APP_TOKEN` is not set".
That failure is expected until step 4.

### 2b. Adopt the fragment the `change` workflows end with

agdevgui's and aghangout's `change` workflows end with the shared fragment `confirm`. It is published in
iwaag's catalog as a workflow example, and a proposal does not bring it. Adopt it into your own catalog:

```sh
$W summon style iwaag --dry-run      # lists "fragment confirm …" and prints the adopt command with the commit it read
$W summon workflow-example iwaag confirm --at <that commit, in full> --kind fragment --author <you>
```

**Check:** within a minute, `$W delegate targets` lists `change` of agdevgui and of aghangout as `ready`. The
guild works without this step; only those two workflows wait for it.

## 3. Let guild requests reach the intake

Guild requests enter WFE as machine submissions from the requester `agguild` to ponderer's `guild-intake`, which
then asks your site's workflows by ordinary delegation. Only workflows you list for `agguild` can receive
submissions. Add it to `submitters.json` and keep any entries already there:

```sh
sudo -u agdev-exec python3 - /srv/agdev/data/area/submitters.json <<'EOF'
import json, os, sys
p = sys.argv[1]
d = json.load(open(p)) if os.path.exists(p) else {"version": 1, "submitters": []}
d["submitters"] = [s for s in d["submitters"] if s["name"] != "agguild"] + [{"name": "agguild", "workflows": ["ponderer/guild-intake", "agguild/review-passage"]}]
open(p + ".tmp", "w").write(json.dumps(d, indent=1)); os.replace(p + ".tmp", p)
print(open(p).read())
EOF
```

**Check:** the printed file names `agguild` with `ponderer/guild-intake` and `agguild/review-passage`, and every
earlier submitter is still there. `$W workflows ponderer` lists `guild-intake` as ready.

## 4. Register your Slack app and give the tokens to the service

First accept the invitation to the guild's workspace and sign in to it in the browser. The app is created in
the workspace you pick below; the manifest does not create a workspace. If you have not joined the guild's
workspace yet, only your own workspaces are offered, and an app created there never sees the guild.

1. Go to https://api.slack.com/apps → **Create New App** → **From a manifest** → choose the guild's workspace.
   Paste [slack/manifest.template.yaml](../slack/manifest.template.yaml) with `<SITE>` replaced by your site
   name, then **Create**.
2. Open **Basic Information** → **App-Level Tokens** → **Generate Token and Scopes**. Add the scope
   `connections:write` and generate. This is the `xapp-…` token.
3. Open **Install App** → **Install to Workspace** and allow. This gives the **Bot User OAuth Token**, `xoxb-…`.
4. In the guild channel, run `/invite @agguild-<site>`.

On the host, set both tokens as the service's secrets. Each is read from standard input, so it does not
appear on the command line or in the shell's history:

```sh
$W services secret set agguild/guild SLACK_APP_TOKEN -     # paste the xapp-… token, then Ctrl-D
$W services secret set agguild/guild SLACK_BOT_TOKEN -     # paste the xoxb-… token, then Ctrl-D
```

**Check:** the app's page at https://api.slack.com/apps shows the guild's workspace name, not yours. Within
about five minutes, `$W services --project agguild` shows `agguild/guild` running.
`http://<public_host>:8796/health` answers `"socket":"connected"`.

## 5. Settings

Open `http://<public_host>:8796/settings` and set:

- **Site name:** the name you chose.
- **Guild channel:** the channel you invited the bot to. If the guild channel is not in the list, the app is
  in another workspace: create it again in the guild's workspace (step 4) and replace both tokens.
- **Intake agent:** `ponderer/guild-intake`.
- A new project the intake proposes when nothing installed fits is created only after you approve it on the
  request's page.

Save.

## 5b. Register yourself as the owner in Slack (optional)

On the host, bind your own Slack member ID in the guild workspace to this installation's person. Your member ID
is in Slack: your profile → ⋮ → *Copy member ID*. The workspace ID is on the settings page and in
`/health` (`team`).

```sh
# As the core account, with node (the folder `[tools] node` in instance.toml names) and `agdev` (in `/srv/agdev/data/area/bin`) on its PATH:
G="sudo -u agdev-exec env PATH=/opt/agdev-tools/node-v24.22.2/bin:/srv/agdev/data/area/bin:/usr/bin:/bin"
O=/srv/agdev/data/area/.local/services/host/agguild/source/service/owner.mjs   # in the service's checkout
$G node $O set --team T… --user U… --person <you>    # <you>: the installation's person, as in step 2
$G node $O show
$G node $O remove                                    # to stop answering in Slack
```

**Check:** the settings page shows "Slack member U… … acts for <you>". From now on, a request for your site gets
a thread prompt such as ``Waiting for site-b's owner to decide (revision r1; …) … `@agguild-site-b accept` ``,
and you can reply there (guide/participation.md, *Owners answering in Slack*). Messages you posted before the
binding never count. Without a binding, everything works from the site's page.

**Check:** the home page `http://<public_host>:8796/` shows "Slack: connected", the channel and your site
name.

## 6. Check the notice path

Ask in the guild channel for a small test request addressed to you. Anyone can write it, for example:

```
To: site-b
Please review this sentence for clarity: "The system aims to let users achieve the intended operation with minimal steps."
```

**Check, in order:**

1. aghangout's top page (`http://<public_host>:8082/hangout/`) shows a notice "Guild request from …".
2. The notice opens the request on your site's guild page: the revision, the intake agent, the workflows it may
   use and the exact text that would be submitted. Opening it starts nothing: `$W projects runs ponderer` lists
   no new `guild-intake` run.
3. Decide. **Pass** posts nothing. **Accept** (or `@agguild-site-b accept` in the thread, if you registered)
   posts `Accepted by site-b` in the thread and starts `ponderer/guild-intake`. The request page shows its run,
   then its route and reason (here: `workflow: agguild/review-passage`) and the child run.
4. When the work ends, `Report from site-b: …` appears in the thread, with any files attached under it. The
   requester replies `Received: site-b`, and the request page shows **Received**.
5. A reply from the requester after the delivery (anything other than `Received`) reopens the matter as a
   **follow-up**: your site gets a new decision for that reply, with the same Pass or Accept choice, and nothing
   starts until you accept (guide/participation.md, *Follow-ups*). Needs agguild `1393f05` or newer.

After an Accept, you can confirm that a retry cannot start a second run. The same submission key returns the
same run (`duplicate: true`):

```sh
curl -s -X POST http://localhost:8082/wfe/api/submissions -H 'content-type: application/json' \
  -d '{"requester":"agguild","workflow":"ponderer/guild-intake","key":"<the receipt on the request page, without submission:agguild:>","text":"retry"}'
```

## 7. Guests (optional)

Someone you trust who has no agdev site can ask guild sites for work from one private file: their agent posts
a request, optionally with a ZIP, in a private channel of their own, and reads the result there. You still
decide on your site's page whether to take each one; the first site to accept takes it. [guest-admin.md](guest-admin.md) is the
administrator's side (one Slack app and one private channel per guest, the issuing tool, retiring a guest); [guest.md](guest.md) is
what the guest's agent reads. Nothing changes for the guild channel. Your site takes a guest's requests once
its bot is invited to that guest's private channel; there is nothing to set up on the site.

## How the guild works

[participation.md](participation.md) describes how the guild works: one post per request, the three kinds of
request, offers and selection, closing, owner commands, reports with files and acknowledgements. The service's own behaviour is in
[../service/README.md](../service/README.md).

## Updating a site from P1

A site that joined with the P1 guide (agguild `d17a091` or `afaf87d`) updates in place. Its ledger, open
requests and pending posts are kept: the service upgrades them on start.

A site on the previous round of this guide (agguild `c0c5a1b`) needs only step 1 to reach this one: it brings
follow-ups (a requester's reply after delivery reopens a decision; `Follow-up …` posts) and ponderer's matching
intake. Bring the other projects in the table forward the same way if you want them current.

A site already on a later revision (agguild `9fa817d` or newer) needs only step 1 to reach this one: agguild
and ponderer together, because the new guild service lists a request's approved input files in the text it
submits and the new intake reads them. Its Slack app needs no change, and a guest reaches it only when its bot is
invited to a guest's channel (step 7).

1. **Projects.** Bring agguild, ponderer and summoner to the revisions above (summoner's `create` lets the intake
   make a new project you approve; without it the intake still answers and asks your site's workflows). Each moves your site's copy forward
   (fast-forward only; your history is kept):

   ```sh
   $W summon acquire https://github.com/iwaag/pj-agguild 1393f05 --dry-run   # read what it will do
   $W summon acquire https://github.com/iwaag/pj-agguild 1393f05
   $W summon acquire https://github.com/iwaag/pj-ponderer d676d39 --dry-run
   $W summon acquire https://github.com/iwaag/pj-ponderer d676d39
   $W summon acquire https://github.com/iwaag/pj-summoner a4f65af --dry-run
   $W summon acquire https://github.com/iwaag/pj-summoner a4f65af
   ```

   If a dry run says your copy has commits the public one lacks (runs your site made), ask your agent to merge
   the public revision into your copy's `main` instead and push it to your Gitea; nothing else depends on how.
   The `agguild/guild` service restarts on the new main by itself.
   **Check:** `$W services --project agguild` shows the new commit; `$W workflows ponderer` lists `guild-intake`
   as ready; `$W workflows summoner` lists `create`.
2. **Submitters.** Step 3 again (adds `ponderer/guild-intake`).
3. **Slack app scopes.** In https://api.slack.com/apps → your app → **App Manifest**, add `files:write` and
   `files:read` under `oauth_config.scopes.bot` (as in [the manifest](../slack/manifest.template.yaml)) and save.
   Then **OAuth & Permissions** → **Reinstall to Workspace** and allow. If the *Bot User OAuth Token* shown
   afterwards differs from before, set it again: `$W services secret set agguild/guild SLACK_BOT_TOKEN -`.
   **Check:** **OAuth & Permissions** lists `files:read` and `files:write` among the bot scopes.
4. **Settings.** Step 5: choose the intake agent.
5. **Owner in Slack** (optional): step 5b.
6. **Tell the guild** which revisions you now run (the services page shows agguild's commit; ponderer's is
   `git -C <ponderer checkout> rev-parse --short HEAD`).
