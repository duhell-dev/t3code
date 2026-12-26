# duhell build of T3 Code

This branch (`duhell`) is a fork build of [pingdotgg/t3code](https://github.com/pingdotgg/t3code).
`main` mirrors upstream. Every push to `duhell` builds a release for Linux x64 and Windows x64
(`.github/workflows/duhell-release.yml`). Windows files are built on Linux and not test-started on
Windows.

## Runner

Both workflows run on a self-hosted runner with the labels `self-hosted, linux, x64, t3code-runner`
(a fresh container per job, registered for this repository only). Until it is online, jobs wait in
the queue. Every build runs upstream code and its npm dependencies, so:

- Build jobs have read-only permissions and get no secrets.
- `SYNC_SSH_KEY` is only used by the `sync` job and the release `tag` job. Both run git and the
  GitHub API only, no install, no build, no upstream code. The one exception is the fork's own
  conflict resolver in the `sync` job, read from `duhell` before the merge. Keep it that way.
- In the release workflow only `publish` may write (`contents: write`). It uploads the built files and runs
  no repository code.
- Workflows from fork pull requests always need approval.

## Upstream sync

`.github/workflows/sync-upstream.yml` runs every 2 hours, started from outside by
`workflow_dispatch` (GitHub stopped creating scheduled runs for this fork). It mirrors upstream
into `main`, merges `main` into `duhell` and pushes, which starts a release build. It needs the
`SYNC_SSH_KEY` secret: the private half of a deploy key with write access to this repository
only. It does not expire, may push changes under `.github/workflows/`, and its pushes start
workflows. Without it, upstream changes under `.github/workflows/` cannot be pushed and the run
opens an issue instead. Conflicts in the translation catalogs and in `agentContextBudget.json`, which almost
every sync runs into, are resolved by `.github/duhell/resolve-sync-conflicts.py` (taken from
`duhell` before the merge, standard library only). Any other conflict opens an issue and changes
nothing. To resolve it by hand, merge `origin/main` into `duhell` locally and run
`python3 -I .github/duhell/resolve-sync-conflicts.py`: it resolves the data files even then, so only
the code conflicts are left. Keep the fork's behaviour and add upstream's (in Update everything the
newest release comes from the fork's release list, not from npm).

## Where fork code lives

Upstream changes hundreds of commits a day, and the files it changes most (orchestrator, projection
store, chat view, message timeline, sidebar, ws) are where every sync conflict comes from. So:

- New fork behaviour goes into files of its own. An upstream file gets at most a short hook (an
  import and a call, a few lines) that hands over to the fork file. No fork logic inside upstream
  functions, components or tests.
- Fork changes that sit inside upstream files today move out one at a time, starting with the ones
  that conflicted most often. Each move keeps behaviour and tests the same.
- Before building something, check whether upstream already has it or is building it. A fork feature
  that upstream covers is removed, not kept next to it.
- What is useful to everyone is offered upstream as a pull request. A pull request carries no
  machine, person or account names, hostnames, paths or IDs from the fork's own setup.

## Where upstream overlaps

Read against upstream's source, not its commit titles. Each of these stays because upstream covers
only part of it; check the entry again when upstream changes that part.

- **Resuming on the same account.** Upstream's `autoResumeLimitedThreads` resumes a thread only
  after a usage limit with a known reset time, and only when that setting is on. A thread with a
  backup account also goes on after a new sign-in, paid credit, or a plan that reopened early.
- **Refused limit reads.** Upstream keeps the last good reading after a refused probe and reads at
  start. It has no read throttle shared by all instances of an account, no limits for setup tokens
  and no age next to an old reading; dropping `usageReadThrottle` and `claudeUsageAccounts` would
  bring the refused reads back.
- **One entry per account.** Upstream merges accounts across environments by e-mail, workspace and
  credential. It does not join a login without an e-mail (a setup token) to the signed-in account of
  the same organization, so that account would show twice.
- **Stop.** Upstream's Stop also ends the tasks a thread delegated. Here they keep running and
  still wake the thread, and "Stop all" ends them; switching changes what the button does.
- **Collecting completions.** Upstream batches notifications only while a thread is busy.
  `agentInputQuietSeconds` also holds them for an idle thread; without it each completion starts a
  run of its own.
- **Kept repositories.** Upstream keeps added repositories for the session of one client. Here the
  thread stores them on the server; switching would drop the ones already saved.
- **Release highlights.** Upstream shows its release notes in the update popover, from its own
  releases. The fork's releases carry other versions and highlights, so the reader stays.
- **Provider tools for agents.** `orchestrator_capabilities` with an `environmentId` and
  `t3_thread_list` answer part of `t3_inventory` and `t3_provider_activity`. Limits per account and
  what runs on each provider would take several calls and more context.
- **Agent credits.** Upstream strips credit lines only when it merges a pull request. Here the
  setting also keeps them out of new commits.

## Backup accounts

Every thread names one backup, another provider instance of the same agent. When a run fails because
its account is full, signed out or out of credit, the thread moves to the backup at once and
continues there. Background work of the old session ends and is listed in the message the agent gets.
The same step names the next backup.
A restart sends that message again until the provider took it, also with continuing after updates off.

The server names a backup on its own only from `providerFailoverChain` in its `settings.json`, the
provider instance ids in the order they are taken. The list is empty by default, and then it names
none. A backup somebody set with `t3_thread_configure` (`backup`) counts whether it is listed or not
and stays until the thread moves there; one the server gave goes away once its account is not on the
list. The start of a server checks this before any waiting thread moves.

Only a person spends money: an account that bills per request is named only when it is on the list,
`providerFailoverAllowPaid` is on and no listed plan is usable. Off the list,
`t3_thread_configure` refuses to set one that is not the backup already. Without a free listed
account the old one stays the backup if it may, or there is none and the thread waits for the reset.

There is no way back on its own, on purpose: the thread itself or whoever manages the accounts sets
the backup, on a sleeping or stuck thread too, and `t3_thread_list` shows every thread's account and
backup. With account and backup both unusable the server picks no third one; the thread waits for a
reset, a sign-in or another backup.

Browsers show these steps in their own language. The phone app from a store shows the server's text,
in English unless `noticeLanguage` in the server's `settings.json` names another one, such as `"de"`.

Whoever delegated a task hears its real result, however often the task moved. While all its accounts
are full, a caller that has a free one itself is told once per wait until when, as a message or as the
answer of a blocking call. It hears "failed" only
when neither account comes back without a person, and then the task is not taken up again.
`apps/server/src/orchestration-v2/threadBackup` models these rules.

## Updating servers

Agents and scripts do not roll out releases on their own: no update plan, no `t3 update`, no
server restart unless the user asks for that update. The user updates servers with the update
button. The fork's job ends when a working release is published.

## Release notes

The read-only `notes` job writes each release's description with `scripts/duhell-release-notes.ts`.
It collects the highlights (`- **Title.** Sentence`) of every upstream nightly whose commit the
build contains and that the previous fork release did not list yet, plus the fork's own
highlights; fix counts and changelogs are left out. The newest upstream nightly covered is kept in
an HTML comment at the end of the description, so the next release starts after it.

A fork commit adds its own highlight with a trailer, one sentence after a short title:

    Highlight: Provider switch lines. A failover shows one line with the account names.

Only commits made directly on `duhell` count, not merges from `main`. Clients show these
highlights before a server update and once after the app moves to a new version.

## Update check in the browser

A browser has no desktop updater, and upstream offers a server update only when the open client
is newer than the server. So the web client reads this fork's release list itself
(`apps/web/src/state/forkReleases.ts`, without a token, once per load, then hourly while visible
and on focus after 15 minutes). The newest release on the client's channel becomes the update
target when it is newer than the client: the update button, Settings → Connections and the server
that served the page all offer it. A failed read leaves the target at the client's build. Once
the server that served the page runs a newer build, the page reloads into it after any update run
there has finished, once per build. The desktop app keeps using its own updater.

## Joining a group of environments

Three pieces let a device reach every environment of a group without pairing codes:

- **Sign in with Tailscale.** A server started with `T3CODE_TAILSCALE_SIGN_IN_LOGINS` (comma-separated
  Tailscale logins) offers this on its pairing page. Behind Tailscale Serve it checks the device with
  `tailscale whois`: an untagged node of an allowed login gets a one-minute pairing for that browser.
  The server's own node is always refused, since every local process reaches Serve from it; more
  nodes can be refused with `T3CODE_TAILSCALE_SIGN_IN_REFUSE_NODES`. On Linux it also refuses
  connections another OS user opened to the port directly, since those could invent the headers.
- **Device join.** The server setting `deviceJoinEnvironmentIds` lists linked environments a device
  signed in to this server joins by itself, each paired over this server's full-access link
  (`apps/web/src/state/deviceJoin.ts`). Only listed environments are joined, whatever else the
  server links to. An environment the user removes from a device is not joined again.
- **Browser sessions stay.** A browser cookie session lasts ten years and moves out again when the
  page checks its session, at most once a day, like a peer link in use. Revoking it still ends it.

## File links to another environment

A link or image destination `<environment>:/absolute/path` (or `<environment>:~/path`) names a file
on that environment, matched by its label (case, spaces and hyphens do not matter) or its id
(`packages/shared/src/environmentFileLinks.ts`). The chat chip shows the environment, and the panel,
embedded images and media previews read the file there; an environment this client has not
connected says so instead of trying another. A delegated child's reply and a linked sender's message
arrive with their bare absolute link destinations prefixed this way, and the agent instructions ask
for the same. The markdown sanitizer would drop these links as unknown URL schemes, so they travel as
`dataEnvironmentHref` / `dataEnvironmentSrc`.

## Transcription endpoint

Settings → Voice → Transcription endpoint gives an environment an OpenAI-compatible
`audio/transcriptions` address (server setting `speechEndpoint`, optional model name, optional key
in `cloudSpeechCredentials.endpoint`). With an address set, every dictation that a device sends to
that environment goes there instead of to its local model, whichever device it comes from, and the
usual cleanup runs on the result. It has no fallback: a failing endpoint fails the dictation, the
local model is not asked and live streaming is refused (`/api/voice/status` reports the endpoint,
`supportsStreaming: false`). Several environments can point at one shared endpoint, so a group of
machines transcribes in one place.

Operating notes are kept outside this repository.
