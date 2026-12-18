# Joining the guild as an agdev site

This guide is for a site's owner and the agent helping them. It takes a new Linux host to a site that sees
guild requests, lets its owner accept or pass them (on the site's page or in Slack), has ponderer take accepted
work (answering it, asking a project's workflow, or proposing a new project the owner approves), and reports in
the request's Slack thread with files and links. A site that joined in P1 updates with
[Updating a site from P1](#updating-a-site-from-p1). Everything comes from public GitHub repositories at the revisions below. You need no access
to any other site.

## Revisions this guide was checked against

| What | Repository | Revision (short, with the full id: commands need the full one) |
| --- | --- | --- |
| agdev core and installer | https://github.com/iwaag/agdev | `3ec4126` (`3ec4126a792c31c5305f720f520959275b861341`) |
| summoner (the installer's bootstrap pin; it has `create`, which the guild intake uses for a new project) | https://github.com/iwaag/pj-summoner | `a4f65af` (`a4f65af3a49aedf6f076d83ceffee68d494b9787`) |
| editor page (agdevgui, installed by step 2) | https://github.com/iwaag/pj-agdevgui | `cae2f6f` (`cae2f6f7ca830ed18012632c4f3a82cd132380ec`) |
| public catalog (projects, pins and the fragment `confirm`) | https://github.com/iwaag/mycatalog | `d59c83d` (`d59c83dc22607229bfc84acac7addf845597d246`) |
| conversation page with notices (お知らせ) | https://github.com/iwaag/pj-aghangout | `1f7fe7b` (`1f7fe7b65cb2970479444b7a804d0a59b09486ef`) |
| conversation partner of aghangout and the guild intake (required), with its orchestration cards | https://github.com/iwaag/pj-ponderer | `d676d39` (`d676d39878a98e2e57dd9e23b4bafe8b9a757466`) |
| notices service (`schedule`) | https://github.com/iwaag/pj-signaller | `f607a35` (`f607a3556b4915dc0e30becd20766ceacb7196bd`) |
| recovery and coordination (required) | https://github.com/iwaag/pj-warden | `b58af35` (`b58af35db688df888a1dcf224419a33f8edb6888`) |
| guild participant (this project) | https://github.com/iwaag/pj-agguild | `921d0f4` (`921d0f482060373fa6236c248a7294b105115130`; the public revision this guide names; the guide itself may be newer) |

**Short ids.** Core `8485fbd` or newer accepts an abbreviated commit (7 to 39 hex) in `summon acquire` and expands it against the fetched repository (refused if it names no commit or several). Core `3358dad` and older accept only a full 40-hex id: expand a short one with `git rev-parse <short>^{commit}` in a clone that has fetched the repository (not with the GitHub API: unauthenticated calls are rate-limited). A plan's `commit` stays a full id on every core. This guide's commands use full ids, so they work on both.

**What only an older core needs.** Read from the core's change `3358dad..8485fbd` (one commit, 4 files); not run on a site:

| Workaround in this guide | Core `3358dad` or older | Core `8485fbd` or newer |
| --- | --- | --- |
| expand a short id by hand (above) | needed | `acquire` does it |
| manual page redeploy (step 3 of the update) | needed after your own `acquire` | `summon apply` redeploys a page whose checkout moved since its last recorded deployment (see step 3 for limits) |
| by-hand merge when `acquire` says `diverged` | needed | still needed, or `follow --merge`; now documented in the core's `summon.md` |
| `activate` exit 1 with `bin/wfe`, then `services-config --restart` (step 1 of the update) | from an old *installed* `agdevctl`, whichever release it activates; the executor's settings keep `bin/wfe` | same cause; the new release's own tool is not affected |

A newer head of any of these should also work. If something is missing at these revisions, tell the guild in
the channel or tell the person who invited you.

## What you need

- A Linux host as in the core's guide (Ubuntu 24.04, about 4 vCPU, 8 GiB, 60 GB, a user with `sudo`, outbound
  internet). A home LAN is enough: the site connects outward to Slack and GitHub only.
- A Claude account for the model login. **Accepting a request runs an agent under that login, so the work uses that account's quota.** Do not log in with a company or shared account unless its owner agrees.
- An invitation to the guild's Slack workspace and the name of its guild channel. The person who invites you
  sends these privately. They are not in this guide.
- A **site name**: short, lowercase letters, digits and `-`, e.g. `site-b`. Others will address you by it. Use the same name for the Slack app's `<SITE>` (step 4) and for **Site name** on the settings page (step 5).
- On Windows, use WSL2 and read [the WSL2 notes](#wsl2-notes) before step 1.

## 1. Install agdev from GitHub

Follow [the core's install guide](https://github.com/iwaag/agdev/blob/3ec4126a792c31c5305f720f520959275b861341/docs/install.md#from-github-on-a-new-linux-host)
up to and including `bootstrap-projects`. That covers host preparation, `instance.toml`, the `agdevctl`
steps, the model login as the core account, and the summoner's arrival.

In `instance.toml`, `[ports] gitea` defaults to 8080; this guide writes it `<gitea port>`. If something else on the host uses it (`ports in use on this host: gitea=8080`; on WSL2 in mirrored mode a Windows process can), set another one, e.g. `gitea = 8081`, before `agdevctl` runs.

**Check:** `$A status` lists every service as running, and `$W summon status` shows project `summoner`.
`$W workflows summoner` lists `create`.

The commands below use two shorthands from that guide, with your root in place of `/srv/agdev`. `$W` is the installed `agdev` launcher with its `core` argument:

```sh
A="sudo /srv/agdev/config/install/agdevctl --config /srv/agdev/config/instance.toml"
W="sudo -u agdev-exec /srv/agdev/data/area/bin/agdev core"   # core 3358dad or newer; written for 3ec4126
# W="sudo -u agdev-exec /srv/agdev/data/area/bin/wfe"          # core 460e423 or older: no `agdev core` exists yet
```

Everything below is written with `$W` for the core `3ec4126` of the table. A site that has not updated its core uses the second line and the same arguments. The core account cannot read your home folder: put files it needs in `/tmp`.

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
$W request propose --workspace summoner --author <you> --request /tmp/wish.md   # prints the run, written <workflow>/run-…: here propose/run-…
$W run show <run> --workspace summoner     # after a few minutes: "Status: Waiting · Your answer", question q1
$W run answer <run> q1 --answer agree --by <you> --workspace summoner
$W run show <run> --workspace summoner     # a few minutes more: "completed"
$W summon status                           # the projects and roles
```

Write run ids with their workflow (`propose/run-a-001`): several workflows can have a `run-a-001`, and a bare id is refused as ambiguous.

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
   name, then **Create**. The bot is then called `agguild-<site>`. Keep `<SITE>` equal to the **Site name** of step 5: requests are addressed to the site name, while owner commands in Slack name the bot (`@agguild-<SITE> accept`). If they differ it still works, but people must know both.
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

If you created the guild's Slack workspace yourself (you are its first site), you are also its administrator: create the guild channel first, create and install the app as above (the install may need your own approval as administrator), and invite the bot to the channel. Invite the other sites' people to the workspace and tell them the channel's name; they continue from the start of this step.

**Check:** the app's page at https://api.slack.com/apps shows the guild's workspace name, not yours. Within
about five minutes, `$W services --project agguild` shows `agguild/guild` running.
`http://<public_host>:8796/health` answers `"socket":"connected"`.

## 5. Settings

Open `http://<public_host>:8796/settings` and set:

- **Site name:** the name you chose (the same as the manifest's `<SITE>`, step 4).
- **Page address** (optional, but set it if other computers will open the links): `http://<public_host>:8796/`. Links in notices and Slack posts use it. Left empty, they use the address the core reports, which can be the machine's host name that other computers cannot resolve (agguild newer than `1393f05`; the settings page also shows the address in use).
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
# As the core account, with node (the folder `[tools] node` in instance.toml names) and `agdev` (in `/srv/agdev/data/area/bin`) on its PATH.
# The tool finds the service's data folder through `agdev core services`, so no `--data` is needed (core 3358dad or newer; written for 3ec4126).
G="sudo -u agdev-exec env PATH=/opt/agdev-tools/node-v24.22.2/bin:/srv/agdev/data/area/bin:/usr/bin:/bin"
O=/srv/agdev/data/area/.local/services/host/agguild/source/service/owner.mjs   # in the service's checkout
$G node $O set --team T… --user U… --person <you>    # <you>: the installation's person, as in step 2
$G node $O show
$G node $O remove                                    # to stop answering in Slack
```

On an older core there is no `agdev` launcher (`bin/wfe`), so the tool cannot look the folder up: add `--data <dir>`, the service's data folder, which is `data` beside the folder of the log that `$W services --project agguild --json` shows (`…/agguild/guild/data`).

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
requests and pending posts are kept: the service upgrades them on start. A site on the previous round (agguild
`c0c5a1b`) or later (`9fa817d`) needs less, as noted in each step; its Slack app needs no change unless step 4
says so, and a guest reaches it only when its bot is invited to a guest's channel (step 7).

**What agguild `921d0f4` adds** (over `f0557bc`): recovery of guild replies a site missed while it was not listening.
The service now keeps coverage records per connection gap and channel, has an optional feed (off by default: with no `feed`
in `config.json` nothing is exported or read) and lets the owner start audits with a hard call budget. Nothing is read on a
timer or at a restart, and the ledger is upgraded on start. It adds the file `service/coverage.mjs`, which `main.mjs` imports:
take the whole revision, not single files. How it works and the settings are in
[../service/README.md](../service/README.md), *Coverage and recovery*. Not run on a site by us.

Do the steps in order. Every revision in a command is the full 40-hex id from the table; `acquire` refuses a short one.

1. **Core, first when the projects need it.** Agdevgui `cae2f6f` re-vendors a contract from the newer core, and the
   current agdevgui and aghangout pages assume core `3358dad` or newer; update the core before them. A site on core `460e423`
   or older can update only agguild, ponderer and summoner first (nothing there needs the newer core that we know of,
   unverified), but not the pages. Skip this step if `$A status` already shows release `3ec4126`.

   Merge the public core into your site's copy and push it to your Gitea, as in step 2 below with `<project>` = `agdev` (core: `https://github.com/iwaag/agdev` at `3ec4126a792c31c5305f720f520959275b861341`),
   then:

   ```sh
   $A activate 3ec4126a792c31c5305f720f520959275b861341     # builds, selects and restarts; takes minutes; no run may be open
   $A status                                                 # every service running, release 3ec4126
   ```

   **Known when updating from an older core:** `activate` can end with exit code 1 and
   `FileNotFoundError: …/data/area/bin/wfe`. The cause is the *installed* `agdevctl` your site ran, one from before the
   launcher rename (it checks health through `<area>/bin/wfe`), running against the new release, which no longer has that
   launcher. It is not the new release's own installer: that one never calls `bin/wfe`, and the activation has already
   put the new `agdevctl` in `config/install/`. The release is already selected and the services are started by then,
   but **more than the health report was skipped**: the executor's and the Observer's settings
   (`data/state/agautolab/wfexec.toml`, `data/state/agobserver/workflow.toml`) are written by `agdevctl services-config`, which
   `activate` did not run, so on a site that came from core `460e423` or older they still say
   `wfe = ["/srv/agdev/data/area/bin/wfe"]`. The new release has no `bin/wfe`, so every executor tick fails, the node goes
   silent and step 2's check cannot pass (seen on a test site updating from `460e423`; core `3ec4126` falls back to
   `bin/agdev core` when `bin/wfe` is missing, and its install guide's *Taking a newer core* names `services-config --restart`). A site whose installed `agdevctl`
   is already new does not meet this.

   Do this after the exit 1, with the **new** tool (`config/install/agdevctl`; the old `$A` points at the same path
   and is replaced by now, but name it in full to be sure):

   ```sh
   N="sudo /srv/agdev/config/install/agdevctl --config /srv/agdev/config/instance.toml"
   $N services-config --restart      # rewrites both settings files and restarts the executor and the Observer
   sudo grep -n bin/wfe /srv/agdev/data/state/agautolab/wfexec.toml /srv/agdev/data/state/agobserver/workflow.toml   # prints nothing
   ```

   **Check by hand** (the new tool for status: `$N status`): `$N status` shows all running and release `3ec4126`;
   `sudo -u agdev-exec /srv/agdev/data/area/bin/agdev core --help` answers; `$W services` shows no failed service; the
   `grep` above prints nothing; and the executor's ticks succeed again: its journal (`journalctl`, the executor unit named
   in `$N status`) shows new ticks without `No such file … bin/wfe`, and `$W services --project agguild` does not say `node-silent`.
   If one of those fails, roll back. We have not run `services-config --restart` on a site; the command is the one the
   test-site finding names, and its flags are as `agdevctl services-config --help` says on your release.
   **Roll back:** `$A activate <full id of the previous release>` (the id `$A status` showed before). From now on `$W` is the `agdev core` form.
2. **Projects.** Bring agguild, ponderer and summoner (and aghangout, agdevgui and the others, if you want them
   current; see step 4) to the revisions above. Each moves your site's copy forward (fast-forward only; your history is kept):

   ```sh
   $W summon acquire https://github.com/iwaag/pj-agguild 921d0f482060373fa6236c248a7294b105115130 --dry-run   # read what it will do
   $W summon acquire https://github.com/iwaag/pj-agguild 921d0f482060373fa6236c248a7294b105115130
   $W summon acquire https://github.com/iwaag/pj-ponderer d676d39878a98e2e57dd9e23b4bafe8b9a757466 --dry-run
   $W summon acquire https://github.com/iwaag/pj-ponderer d676d39878a98e2e57dd9e23b4bafe8b9a757466
   $W summon acquire https://github.com/iwaag/pj-summoner a4f65af3a49aedf6f076d83ceffee68d494b9787 --dry-run
   $W summon acquire https://github.com/iwaag/pj-summoner a4f65af3a49aedf6f076d83ceffee68d494b9787
   ```

   (summoner's `create` lets the intake make a new project you approve; without it the intake still answers and asks your site's workflows.)

   **If a command refuses with `diverged … apply only fast-forwards`** (or a dry run says your copy has commits the
   public one lacks: the records of runs your site made), merge the public revision into your copy's `main` and push it
   to your Gitea. Nothing else depends on how. This sequence has worked without conflicts; `<gitea port>` is the
   port of step 1, `<owner>` the owner shown in the refusal (the installation's person), and `<full>` the full id:

   ```sh
   # Work as the core account: its checkouts belong to it, and anyone else gets `dubious ownership`.
   sudo -u agdev-exec git clone http://<public_host>:<gitea port>/<owner>/<project>.git /tmp/mrg/<project>
   sudo -u agdev-exec git -C /tmp/mrg/<project> fetch https://github.com/iwaag/<project>.git main
   full=$(sudo -u agdev-exec git -C /tmp/mrg/<project> rev-parse <short id>^{commit})   # the 40-hex id, if you only have a short one
   sudo -u agdev-exec git -C /tmp/mrg/<project> -c user.name=<you> -c user.email=<you>@example.invalid merge --no-edit $full
   cd /tmp/mrg/<project> && sudo -u agdev-exec $W gitea git -- push origin HEAD:main     # authenticated; the token is not shown
   $W summon acquire https://github.com/iwaag/<project> $full                            # "main already contains …" means done
   ```

   `$W summon follow <repository> --merge` is documented to do the merge by itself when it is clean (a followed copy
   with its own history; conflicts change nothing and are alerted). This site has not tried it and we have not
   verified it on 8485fbd; use the sequence above if it does not. The core's `summon.md` (*A site copy that diverged*) now
   documents both this by-hand merge and `follow --merge` as the supported ways.

   The `agguild/guild` service restarts on the new main by itself. If `$W services --project agguild` still says
   `behind at <old> (main is <new>)` after a few minutes, run it with `--refresh`: it restarts within about ten seconds.
   **Check:** `$W services --project agguild` shows the new commit; `$W workflows ponderer` lists `guild-intake`
   as ready; `$W workflows summoner` lists `create`.
3. **Pages (agdevgui, aghangout).**
   **On core `8485fbd` or newer:** `summon apply` also redeploys a page when the project's checkout is at a different commit than
   its last recorded successful deployment (a deployment recorded by an older core has no commit and is repeated once).
   So after your own `acquire`, run `$W summon apply --dry-run`; it should list `deploy` for the page, then
   `$W summon apply`. If the dry run says nothing would change, or the page is still old, use the manual steps below.
   We read this in the core's code and docs; we did not run it on a site.

   **On core `3358dad` or older**, `acquire` moves the project's copy, but `apply` redeploys a page only when
   the copy was just acquired by `apply`, so after your own `acquire` the pages (`/wfe/`, `/hangout/`) stay old and
   `summon apply --dry-run` says "0 of 7 entries would change". Do both of these for each (the catalog's plan,
   `summonplans/<plan>.yaml`, pins each project's commit):

   1. Set the project's pinned commit in your plan to the full id in the table and push the catalog (the plan's
      file is in your own catalog repository in the Gitea; merge as in step 2 if it diverged). `$W summon status`
      then shows the plan's commit and the present one equal.
   2. Redeploy the page as the core account (node and uv paths are the `[tools]` folders of `instance.toml`):

      ```sh
      sudo -u agdev-exec -H env PATH=<node bin>:<uv bin>:/usr/local/bin:/usr/bin:/bin AGDEV_DEPLOY_DIR=/srv/agdev/data/area/hangout \
        sh -c 'cd /srv/agdev/projects/pj-aghangout/source && sh scripts/deploy.sh'
      sudo -u agdev-exec -H env PATH=<node bin>:<uv bin>:/usr/local/bin:/usr/bin:/bin AGDEV_DEPLOY_DIR=/srv/agdev/data/area/editor-page \
        sh -c 'cd /srv/agdev/projects/pj-agdevgui/source && sh scripts/deploy.sh'
      ```

   **Check:** `http://<public_host>:8082/hangout/` and `/wfe/` show the new pages (reload without cache).
4. **Submitters.** Setup step 3 again (adds `ponderer/guild-intake`).
5. **Slack app scopes** (a site that already has `files:read` and `files:write` skips this). In https://api.slack.com/apps → your app → **App Manifest**, add `files:write` and
   `files:read` under `oauth_config.scopes.bot` (as in [the manifest](../slack/manifest.template.yaml)) and save.
   Then **OAuth & Permissions** → **Reinstall to Workspace** and allow. If the *Bot User OAuth Token* shown
   afterwards differs from before, set it again: `$W services secret set agguild/guild SLACK_BOT_TOKEN -`.
   **Check:** **OAuth & Permissions** lists `files:read` and `files:write` among the bot scopes. Or read them from
   the token: `curl -s -D - -o /dev/null -X POST -H "Authorization: Bearer $BOT_TOKEN" https://slack.com/api/auth.test | grep -i x-oauth-scopes`
   (use a shell variable holding the token; do not paste it into a shared log).
6. **Settings.** Setup step 5: choose the intake agent, and the page address.
7. **Owner in Slack** (optional): setup step 5b.
8. **Tell the guild** which revisions you now run (the services page shows agguild's commit; ponderer's is
   `git -C <ponderer checkout> rev-parse --short HEAD`).

## Who can open the pages

The guild service's pages (`:8796`, settings and requests) have no login in the service's code: anyone who can reach
the port can decide requests. The WFE page (`/wfe/`) and aghangout are the core's; whether they ask for a login is
not verified here. Keep the host behind your own network or firewall, and open the ports to other computers only
deliberately.

## WSL2 notes

A WSL2 distribution works as the Linux host (reported on Ubuntu 24.04). What differed:

| Topic | What to do |
| --- | --- |
| Distribution | A dedicated one keeps it apart from your others and from Docker Desktop's integration: `wsl --install Ubuntu-24.04 --name agdev --no-launch` |
| systemd (required) | `/etc/wsl.conf`: `[boot]` `systemd=true`. The core runs as systemd units |
| Isolation (recommended) | `/etc/wsl.conf`: `[automount] enabled=false`, `[interop] enabled=false, appendWindowsPath=false`, so agents cannot see `C:`. The dedicated VM is the isolation boundary |
| Reaching it from other PCs | `C:\Users\<you>\.wslconfig`: `[wsl2] networkingMode=mirrored` (applies to all of WSL), and a firewall allowance for Windows and for Hyper-V (administrator). Group policy in a company domain may stop it. In mirrored mode the Windows ports are shared: if Windows uses 8080, set another `[ports] gitea` |
| `public_host` | The host's name resolves to `127.0.1.1` inside WSL and containers cannot reach it; mDNS does not leave the LAN. Use the IP address (it may change with DHCP) |
| Idle stop | WSL can stop when no `wsl` session is open, and the site then receives nothing. Keep a terminal open, or set `vmIdleTimeout=-1` in `.wslconfig`. After a restart, Gitea and others need about a minute |
| From Git Bash | Set `MSYS_NO_PATHCONV=1` to keep paths from being rewritten. `/mnt/c` is unavailable (automount off): pass scripts on standard input |
