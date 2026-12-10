# openclaw-gitea: Gitea for OpenClaw

An [OpenClaw](https://openclaw.ai) plugin that lets your agent work with your
self-hosted [Gitea](https://about.gitea.com) server the way a careful coding
assistant would:
- it reads repos, pull requests and issues;
- it saves work on a branch, commits, pushes and opens a pull request for
  **you** to merge;
- it writes up the changes it makes to your servers, VMs and services in their
  changelogs.

It never merges, never deletes anything on the server and never force-pushes.
Those rules are enforced in code, not left to the prompt.

You enter your server, account, token and SSH details **once** with
`openclaw gitea setup`. They're kept in OpenClaw's config, with the token in its
own file, so restarts and OpenClaw updates keep them.

**Works with Gitea 28.** Version 0.5 is tested with Gitea up to 28.4.0, the
current release, and with 1.21.11. It uses several of Gitea's newer API
features where the server has them, and falls back on older servers. See
[Requirements](#requirements).

## What's new in 0.5

- **Tested on Gitea 28.4.0.** Setup, doctor and `gitea_status` show the
  server's version and whether it was tested. On a newer Gitea, the agent gets
  a one-line note once per session, and nothing is blocked
  (`giteaVersionCheck: off` silences the note).
- **Token check.** Doctor and setup list the token's scopes. They warn when one
  the plugin needs is missing, or when the token has admin-level scopes it never
  uses. Setup also says when the token belongs to a Gitea bot account, since
  PRs and comments then show as the bot.
- **No lost PR edits.** When the agent edits a PR's title or description, Gitea
  refuses the edit if someone changed the PR after the agent read it. The
  agent reads it again instead of overwriting the other person's change.
- **New tool, `gitea_compare`.** It shows the commits and files a branch has
  that another branch doesn't, for example before opening a PR.
- **Smaller additions.**
  - `gitea_log` filters by date (`since`, `until`).
  - `gitea_list_branches` filters by name.
  - `gitea_view_pr` shows draft status, size (+/- lines, files changed) and
    requested reviewers.
  - Finding a branch's open PR no longer misses PRs past the first 50.
- **One daily limit across all tools.** In automated runs, every PR, issue
  and comment counts against the day's limit, whichever tool creates it. The
  slot is taken before the request is sent.
- **Safer prompt notes.** File and repo names in the notes the plugin adds to
  the agent's prompt go in an escaped data block, so they can't pass as
  instructions.
- **Security fix.** API request paths can no longer be steered to other Gitea
  endpoints with `..` segments (for example in a file path given to a read
  tool). Every earlier version has this hole, so update if you run 0.4.x or
  older.

**0.5.1** fixes the two warnings from ClawHub's audit of 0.5.0:
- **Secret checks can't be bypassed by binary files or repo settings.**
  Commits are checked on the raw bytes git stores, so a binary file, a
  `.gitattributes` setting such as `-diff`, or a custom diff driver can no
  longer hide the token (UTF-8 or UTF-16) or a credential.
  - Compressed files (zip and the Office formats built on it, gzip, bzip2, xz,
    7z, zstd, rar) are refused, since their content can't be checked.
  - Content too big to check (over 10 MB per file or 40 MB per commit) is
    refused, not passed.
  - A push also checks every file the server doesn't have yet, so a commit
    made outside the plugin can't carry the token, a secrets file or a
    compressed file.
- **Daily limits survive log rotation.** Automated runs' daily counts are kept
  in their own file per day (`<workdir>/quota/`), apart from the action log,
  so rotating `actions.jsonl` no longer resets them. If that record can't be
  read or written, nothing is created.

## What you get

- **27 `gitea_*` tools** for reading and changing repos, PRs and issues, and for
  writing up system changes (listed below).
- **Branch → commit → push → PR.** Every repo is pr-only unless you say
  otherwise. In pr-only repos the default branch can't be written to.
- **Approval cards in your chat** (Telegram, for example) before anything
  sensitive:
  - creating a repo;
  - pushing straight to a default branch where you allowed that (the card lists
    the commits);
  - closing a PR.
- **PR offers.** When the agent changes files that belong in a repo and they
  aren't in a PR, it asks you once whether to open one.
- **Write-ups of system changes.** The plugin notices when the agent *changes*
  a system rather than just *looks* at it:
  - installing packages;
  - restarting services;
  - creating or resizing VMs;
  - editing `/etc`;
  - calling an API with POST, PUT or DELETE.

  It reminds the agent to record each one: one entry per change, and
  **one PR per changed thing per day**, in the repo that covers that thing.
- **Automated runs** (cron, heartbeats) put their work in PRs without asking,
  within daily limits, and never touch default branches.
- **Attribution.**
  - Commits carry `Agent-Id`, `Agent-Trigger` and `Agent-Session` trailers.
  - PRs and comments get a footer naming the agent.
  - Every write action is logged, without file contents or the token.
- **A shell guard** that stops the agent from going around the plugin with plain
  `git push`, `curl` with the token, or `tea`.

## Quick start

```bash
# 1. Install from ClawHub
openclaw plugins install openclaw-gitea@latest --accept-capabilities
#    On older OpenClaw builds, use the clawhub: prefix:
#    openclaw plugins install clawhub:openclaw-gitea --accept-capabilities
#    Or install a GitHub release tag directly (each tag includes the built code):
#    openclaw plugins install git:github.com/dristau77/openclaw-gitea@v0.5.1 --accept-capabilities

# 2. Set it up once, in a terminal on the gateway host
openclaw gitea setup

# 3. Check everything
openclaw gitea doctor
```

Then ask your agent things like:

> List the open PRs in ops-notes.
>
> Save these meeting notes to the handbook repo and open a PR.
>
> Install fail2ban on web-01, then make this a PR.

### About `--accept-capabilities`

The install asks you to accept one capability, **conversation access (read)**.
OpenClaw requires it for any plugin that adds text to the agent's prompt. This
plugin uses it only to add short notes:
- the write-up rule;
- the PR-offer and change reminders;
- the reminder at the start of automated runs.

It doesn't read or store your messages. If you decline, every tool still works,
but the agent won't get those notes. You can grant it later with
`plugins.entries.gitea.hooks.allowConversationAccess: true`.

## Requirements

- OpenClaw 2026.12.3 or later (Node 24).
- Gitea. Tested with Gitea up to 28.4.0 (run against 1.21.11 and 28.4.0).
  - Older versions work too, but lack a few extras: `gitea_compare` needs a
    Gitea newer than 1.21, and so do the token-scope check in doctor and the
    edit-conflict check on PR descriptions.
  - On a newer Gitea the tools keep working. Setup and doctor say the version
    is untested, and the agent gets a one-line note once per session
    (`giteaVersionCheck: off` silences it).
- `git` and `ssh` on the gateway host.
- A Gitea account and an API token with these scopes:
  - `read:repository` and `write:repository`;
  - `read:issue` and `write:issue` for issues and PR comments;
  - `write:user` (or `write:organization`), only if the agent may create repos.
  - Doctor lists the token's scopes (Gitea newer than 1.21) and warns when one
    is missing or when the token has admin-level scopes this plugin never needs.
  - Gitea 28 has bot accounts: a token from a bot account makes the agent's
    PRs and comments show as the bot instead of you.
- An SSH key that Gitea accepts for that account, for clone and push.
- Optional: a chat channel where OpenClaw can show approvals. Setup offers to
  set this up for Telegram.

## Setup

`openclaw gitea setup` asks for the following, with your saved values as
defaults:

| Step | What it asks |
|---|---|
| Server | Gitea URL, e.g. `https://git.example.com`. It checks that the server answers. |
| Token | Keep the current one, point at a file that holds it, or paste a new one (saved with mode 600). The token is never stored in OpenClaw's config. |
| Account | The user or organization whose repos are used by default. |
| Repo rules | Which repos may take direct pushes to their default branch (with an approval card). All others are pr-only. |
| SSH | Host, port, user and key for git, e.g. `git@git.example.com:22`. |
| Author | Commit name and email (it needn't be a real mailbox). |
| Branches and folder | Branch prefix (default `openclaw/`) and where clones live. |
| Shell guard | `block`, `ask` or `off`; extra names that mean "the Gitea server"; wrapper scripts to guard. |
| PR offers | `ask` or `off`, and repos never to offer for (for example an agent workspace that a backup job already pushes). |
| Automated runs | `pr` or `off`, and daily limits per agent (PRs, issues, comments). |
| Approvals | How long an approval card waits (default 10 minutes). |
| Write-ups | `ask` or `off`, the default docs repo, the changelog path (default `{thing}/changelog.md`), and newest-first or oldest-first. It can open a PR that adds an "Agent docs" section to that repo's `AGENTS.md`. |

It also checks the rest of your OpenClaw config:

- **Tool allow-lists.** If an agent only allows listed tools, the `gitea_*`
  tools are hidden from it, and it falls back to plain git. Setup offers to add
  them. Deny lists are reported, not changed.
- **Approvals.** If no chat can answer approval cards, gated actions are
  refused, which is the safe default. If Telegram is on, setup offers to make
  you its approver.

Every change is shown in a summary and written only after you say yes. Rerun
setup any time.

## Write-ups of system changes

Many people use OpenClaw to run servers and home labs. This plugin makes sure
that work gets written down where it belongs.

### Change or look?

After every tool call the plugin sorts the call by its **effect**, not by the
tool that made it:

- **Look:** reads, lists and status checks, such as:
  - `cat`, `ls`, `df`, `systemctl status`, `journalctl`;
  - `kubectl get`, `qm config`, `zfs list`, `docker ps`, `apt list`;
  - HTTP GET, and POSTs to known query endpoints (search, Prometheus or Loki
    queries, GraphQL queries).
- **Also a look:** dry runs and previews, even when the command sounds like a
  change: `--dry-run`, `--check`, `apt-get -s`, `terraform plan`,
  `kubectl diff`, `helm template`, `ansible-playbook --check`, `rsync -n`.
- **Change:**
  - **Packages:** `apt`, `dnf`, `apk`, `snap`; global `npm` and `pip`.
  - **Services and power:** `systemctl start|stop|restart|enable…`, `reboot`.
  - **Guests and storage:** `qm` and `pct` `create|set|start|snapshot|destroy…`;
    `zfs`, `zpool`, `mount`, `mkfs`, LVM.
  - **Containers and clusters:** `docker run`, `docker compose up`,
    `kubectl apply|delete|scale`, `helm upgrade`, `terraform apply`,
    `ansible-playbook`.
  - **Files** written outside the agent's own folders (`>`, `tee`, `sed -i`,
    `cp`, `mv`, `rm`, editors), especially under `/etc`.
  - **Accounts and permissions:** `useradd`, `passwd`, `chmod`, `chown`,
    `crontab -e`.
  - **Firewall and network:** `ufw`, `iptables`, `nft`, `ip … add`,
    `netplan apply`, `nmcli`, `tailscale up`.
  - **APIs:** HTTP POST, PUT, PATCH or DELETE.
- **Unsure:** scripts whose names suggest action, such as `./deploy.sh`,
  `bash install-agent.sh` or `make deploy`. The agent is told "if this changed
  something, record it".

Some general rules apply on top:
- A chain (`a && b`, `a | b`) counts as a change if any part of it is one.
- `sudo` and `ssh host` decide nothing on their own; the command they run does.
- Failed calls don't count.
- The agent's own workspace and temp folders don't count, because PR offers
  already cover edits there.

**The thing** that changed is taken from the call itself:
- the `ssh` target (`web-01`);
- the guest in a Proxmox command or API path (`vm-105`, `ct-210`);
- the host itself, when a guest is created, destroyed, moved or resized;
- the `kubectl` context;
- the URL's host;
- otherwise, the gateway machine.

Add your own rules in `changeSignals`. Each rule is a regular expression matched
against the command:

```json
"changeSignals": {
  "change": ["^labctl (up|down)"],
  "look": ["systemctl restart my-watcher"]
}
```

### Where it goes: `AGENTS.md`

Each docs repo says what it covers in an `## Agent docs` section of its own
`AGENTS.md`. Other agents read that file too, so they all route the same way.

```markdown
## Agent docs

- Purpose: Change logs for the lab servers
- Covers: web-*, db-01, vm-*, *.lab.example
- Changelog: {thing}/changelog.md
```

The plugin looks for a home in this order:
1. routes in the plugin config (`docsRoutes`), in the order you list them,
   exact names before wildcards. Your config always wins;
2. an exact name in a `Covers:` line;
3. the most specific wildcard in a `Covers:` line;
4. the default docs repo.

**Only repos you trust can claim things.** `AGENTS.md` is read only from:
- repos in your own account (the `owner` from setup);
- the default docs repo;
- repos named in `docsRoutes`;
- repos you list in `docsTrust` (`owner/repo` or `owner/*`).

A repo that your token can merely see, such as one shared with you by someone
else, can't redirect your write-ups. If two trusted repos claim the same thing
equally, the plugin doesn't guess: the agent asks you.

If none matches, the agent asks you which repo to use, and offers to add the
section so it knows next time. Every write-up names the repo and file it went
to.

### One PR per thing per day

`gitea_record_change` does the whole write-up in one call:
1. finds the repo;
2. checks out `openclaw/changelog/<thing>/<date>`;
3. adds a dated entry: what, why, who approved it and how to undo it;
4. commits, pushes, and opens that day's PR for the thing.

Later changes to the same thing that day go into the same PR, and the PR's
description gains a line. For example, updates, a config change and a new disk
on `web-01` make one PR; the same changes on `web-02` make a second. If you
already merged today's PR, the next change starts a fresh one. An entry looks
like this:

```markdown
## 2026-03-14: Installed fail2ban

- **Why:** repeated SSH login attempts in auth.log
- **Approved by:** the owner in chat, 2026-03-14
- **Undo:** apt remove --purge fail2ban
- **Recorded by:** OpenClaw agent `main`, 09:42, through the gitea plugin
```

Say **"make this a PR"** or **"write this up"** at any time to record everything
changed in the conversation, even when no reminder came.

## Tools

| Read | Write |
|---|---|
| `gitea_status`, `gitea_list_repos`, `gitea_list_dir`, `gitea_read_file`, `gitea_log`, `gitea_list_branches`, `gitea_list_prs`, `gitea_view_pr` (with reviews and line comments), `gitea_pr_diff`, `gitea_compare`, `gitea_list_issues`, `gitea_view_issue`, `gitea_docs_route` | `gitea_checkout`, `gitea_write_file`, `gitea_copy_in`, `gitea_remove_file`, `gitea_move_file`, `gitea_commit`, `gitea_sync_branch`, `gitea_push`, `gitea_open_pr`, `gitea_update_pr`, `gitea_comment`, `gitea_open_issue`, `gitea_create_repo`, `gitea_record_change` |

A bundled skill teaches the agent when to use each one. A few details:

- `gitea_copy_in` copies files the agent changed elsewhere (its workspace, or a
  local clone, or a folder in `copyShared`) into the plugin's checkout, so they
  can go in a PR. It refuses keys, tokens, credential files and databases, and
  enforces `copyLimits` (files, bytes per file, total bytes) per call.
- `gitea_update_pr` notes every title or body edit on the PR itself (what
  changed, previous title/body), so an edit can always be undone or audited.
  On a Gitea newer than 1.21 it also sends the version of the description it
  read. If someone edited the PR in between, Gitea refuses the edit, so their
  change is never overwritten.
- `gitea_compare` shows the commits and files a branch has that another (by
  default the default branch) doesn't, e.g. before opening a PR.
- `gitea_log` takes `since` and `until` dates; `gitea_list_branches` takes a
  name filter; `gitea_view_pr` shows draft state, size and requested reviewers.
- `gitea_sync_branch` merges the latest default branch into a PR branch. On a
  conflict it stops, changes nothing and lists the files.
- `gitea_open_pr` returns the existing PR when the branch already has one, so a
  nightly job updates one PR instead of opening many.

## PR offers

With `offerPrs: ask` (the default), the plugin notices when the agent changes
files that aren't in a PR yet, either in a local clone of a repo on your server
or in its own checkouts. On its next turn, the agent asks you once whether to
open one. If an agent's workspace is itself a clone that a backup job pushes,
list it in `offerSkipRepos`.

## Automated runs

Cron jobs and heartbeats have nobody to answer an approval card.

- `automation: pr` (the default): they put changes in PRs without asking, and
  record the system changes they made. They never push to a default branch,
  create repos or close PRs. Daily limits per agent
  (`dailyCaps`, default 5 PRs, 10 issues and 30 comments) stop a runaway job.
  They count what gets created, whichever tool creates it: a PR that
  `gitea_record_change` opens uses the same PR budget as `gitea_open_pr`. A
  unit is taken before the request is sent and kept even if the request fails.
  Adding an entry to an open PR, and the notes `gitea_update_pr` leaves, don't
  count.
- `automation: off`: they can read Gitea but not change it.

## Guards

- **No merge, no delete.** The HTTP client can't send `DELETE` or `PUT`, or
  call any `/merge` endpoint.
- **pr-only by default.** In pr-only repos the default branch can't be checked
  out or pushed to.
- **Approval cards** for creating repos, direct pushes and closing PRs. Every
  PR edit (title or body) is noted on the PR itself.
  Automated runs are refused these instead.
- **Approvals fail closed.** If the check whether an action needs the
  owner's approval can't be made (Gitea unreachable, bad response, plugin
  unconfigured), write tools are blocked and nothing is changed. The block
  reason is shortened and never carries the token.
- **Untrusted repo content is fenced.** Everything read back from a repo
  (files, PRs, issues, diffs, log and list output) is wrapped in
  `<<<BEGIN/END UNTRUSTED GITEA CONTENT id=...>>>` markers with a random id
  per call, so content written by anyone with repo access can't fake the end
  of the block or pass itself off as instructions.
- **Downloads are capped.** A file or diff read stops at 200 KB, an API reply
  at 5 MB, and a docs-route refresh reads at most 2 MB of AGENTS.md in total
  (skipped repos are reported by `openclaw gitea doctor`). Repo descriptions,
  folder listings and AGENTS.md purposes are marked untrusted like all other
  repo content.
- **Files stay inside the checkout.** Paths can't leave the repo or touch
  `.git`. Writes refuse symlinks anywhere on the way, in a folder or the file
  itself, and open files without following links. So a link committed to a repo
  can't point a write at a file elsewhere on the gateway. The plugin's own git
  commands run with hooks turned off.
- **Secrets.** A commit is refused when a file looks like a secret: `.env`,
  private keys, common token formats, or your Gitea token itself.
  - The check reads the raw bytes git stores, whatever the repo's
    `.gitattributes` or diff settings say. Compressed files, and content over
    10 MB per file or 40 MB per commit, are refused because they can't be
    checked.
  - A push checks again: every file the server doesn't have yet, including
    ones from commits made outside the plugin, for the token, secrets file
    names and compressed content.
- **The token** is read from its file at call time, sent only in the
  `Authorization` header, and never shown to the model or logged.
- **The shell guard** (`block` by default) checks the agent's `exec`, `process`,
  `read`, `write` and `edit` calls before they run. It stops the ones that:
  - push with git;
  - name the Gitea server (its URL host, its SSH host, or extra names you add);
  - run `tea`;
  - touch the token file or SSH key.

  With `ask`, they're sent to you instead. The guard is a guardrail, not a
  security boundary: branch protection on the server, and a token the agent
  can't read, are the real boundaries.

## Configuration reference

Everything lives under `plugins.entries.gitea.config`. Setup writes it, and you
can also edit it by hand.

| Key | Default | Meaning |
|---|---|---|
| `baseUrl` | | Gitea URL, e.g. `https://git.example.com` |
| `owner` | | Default user or organization |
| `tokenFile` | `~/.config/openclaw-gitea/token` | File with the bare token, or `GITEA_TOKEN=...` |
| `sshHost`, `sshPort`, `sshUser`, `sshKeyFile` | port `22`, user `git` | Git over SSH |
| `remoteTemplate` | `ssh://{sshUser}@{sshHost}:{sshPort}/{owner}/{repo}.git` | Clone URL pattern |
| `authorName`, `authorEmail` | `OpenClaw` | Commit identity |
| `branchPrefix` | `openclaw/` | Prefix for every branch the agent makes |
| `workdir` | `~/.openclaw/gitea-work` | Clones and the action log |
| `repoRules` | `{}` | e.g. `{"team/handbook": "direct-push"}`; all others are pr-only |
| `shellGuard` | `block` | `block`, `ask` or `off` |
| `guardPatterns`, `guardExtraHosts` | `[]` | More text and host names the guard treats as Gitea access |
| `offerPrs`, `offerSkipRepos` | `ask`, `[]` | PR offers |
| `automation`, `dailyCaps` | `pr`, `{prs:5, issues:10, comments:30}` | Automated runs |
| `approvalTimeoutMs` | `600000` | How long approval cards wait |
| `copyShared` | `[]` | Folders any agent may copy files from with `gitea_copy_in`, e.g. `["~/agent-handoff"]` |
| `copyLimits` | `{files:100, fileBytes:1000000, totalBytes:20000000}` | Per-call limits for `gitea_copy_in`: files, bytes per file, total bytes |
| `docsOffer` | `ask` | Write-up rule and reminders: `ask` or `off` |
| `defaultDocsRepo` | `""` | Docs repo used when no route matches; empty means ask |
| `docsRoutes` | `[]` | e.g. `[{"repo": "team/ops-notes", "covers": ["web-*"], "path": "{thing}/changelog.md"}]`; these win over `AGENTS.md` |
| `docsTrust` | `[]` | Repos outside your own account whose `AGENTS.md` routes count, e.g. `["partner/lab-notes", "friends/*"]` |
| `docsPath` | `{thing}/changelog.md` | Changelog path in the default docs repo |
| `docsOrder` | `newest-first` | Where new entries go |
| `changeSignals` | `{change: [], look: []}` | Your own change and look rules (regular expressions) |
| `giteaVersionCheck` | `warn` | `warn`: one note per session when the server is newer than tested; `off`: none |

## Updating and removing

```bash
# Update a ClawHub install
openclaw plugins update --all

# Update a GitHub install: install the newer tag over the old one
openclaw plugins install git:github.com/dristau77/openclaw-gitea@v0.5.1 --force --accept-capabilities

# Remove
openclaw plugins uninstall gitea
```

The token file and the clone folder stay until you delete them.

After an update that adds tools (0.5 adds `gitea_compare`), run
`openclaw gitea doctor`. If an agent has a tool allow-list, doctor warns that
it leaves out the new tool; rerun `openclaw gitea setup` to add it.

OpenClaw installs plugin dependencies with lifecycle scripts turned off, so it
never builds a plugin itself. That's why installs use release tags, which
include the built `dist/` folder, rather than a branch.

## Troubleshooting

- **The agent uses plain git or curl instead of the tools.** An agent's tool
  allow-list probably hides them. Run `openclaw gitea doctor`, then rerun setup
  to add them.
- **"Plugin approval unavailable".** No chat can answer approval cards. Set an
  approver for your channel (setup offers this for Telegram), or see OpenClaw's
  docs on `approvals.plugin`.
- **No PR offers or write-up reminders.** Conversation access wasn't granted at
  install; see "About `--accept-capabilities`" above.
- **"Local main and origin/main have diverged".** The plugin never force-pushes
  or discards commits. It stops and leaves the checkout where it was. Decide
  what to keep, then clean up the clone under `workdir`.

## Development

```bash
git clone https://github.com/dristau77/openclaw-gitea
cd openclaw-gitea
npm install
npm run build
npx vitest run                 # offline tests against a local bare repo and a fake Gitea API
openclaw plugins install .     # try it from source
```

`scripts/release.sh` builds, tests and tags `v<version>` on a commit that
includes `dist/`. Push the tag to publish a release.

## Contributing

Issues and pull requests are welcome. Some areas that would help:
- change and look rules for more tools;
- other chat channels for approvals;
- ports to other agent frameworks.

Please add a test for any behavior you change (`npx vitest run`).

## License

MIT. See [LICENSE](LICENSE).
