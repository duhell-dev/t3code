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
- The fork builds no phone app, so `apps/mobile` and `apps/mobile-nitro` stay as upstream has them.
  Only their catalogs carry the few fork texts of the shared packages.
- What is useful to everyone is offered upstream as a pull request. A pull request carries no
  machine, person or account names, hostnames, paths or IDs from the fork's own setup.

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
  nodes can be refused with `T3CODE_TAILSCALE_SIGN_IN_REFUSE_NODES`.
- **Device join.** The server setting `deviceJoinEnvironmentIds` lists linked environments a device
  signed in to this server joins by itself, each paired over this server's full-access link
  (`apps/web/src/state/deviceJoin.ts`). Only listed environments are joined, whatever else the
  server links to. An environment the user removes from a device is not joined again.
- **Browser sessions renew.** A browser cookie session moves 30 days out when the page checks its
  session, at most once a day, like a peer link in use. Revoking it still ends it.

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
