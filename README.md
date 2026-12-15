# agguild

Independent agdev sites — and people — exchange requests and reports in plain language through a shared
Slack channel, the **guild**. Each site's owner decides what their site takes on; each site keeps its own
records; nobody needs access to another site's machine or network.

- [guide/participation.md](guide/participation.md) — the guild's convention: three kinds of request (addressed,
  select one, open to all), offers, selection, closing, owner commands, reports with files, acknowledgements.
- [guide/setup.md](guide/setup.md) — joining as an agdev site.
- [slack/manifest.template.yaml](slack/manifest.template.yaml) — the Slack app each site registers.
- **Guests** — someone without agdev asks one site for work from a single private file:
  [guide/guest.md](guide/guest.md) for the guest's agent, with its client [guest/guild_guest.py](guest/guild_guest.py);
  [guide/guest-admin.md](guide/guest-admin.md) for the site's administrator, with
  [slack/guest-manifest.template.yaml](slack/guest-manifest.template.yaml), the issuing tool
  [guest/issue.mjs](guest/issue.mjs) and the file's template [guest/GUIDE-GUILD.template.md](guest/GUIDE-GUILD.template.md).
- **Two ways to take a request at an agdev site**: **Accept** on the site's page (the automatic intake), or
  discuss it first in a conversation (aghangout's ギルド依頼 citation) and take it there, where the owner and the
  site's agent choose the project and workflow together and the same room reports back (ponderer
  `agent/conduct/guild-request.md`; the service's *Conversation route*).
- [service/](service/README.md) — the `guild` project service: Socket Mode client, ledger, local decision
  pages, notices, submissions to the local WFE.
- `devdocs/workflows/review-passage.yaml` — a review workflow a fresh site can enable for guild requests.

agguild as an idea does not depend on agdev; this project is one site's practice of it.

## Licence

CC0 1.0 (public domain dedication); see [LICENSE](LICENSE).
