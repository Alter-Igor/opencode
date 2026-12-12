# Changelog

## Unreleased

- The local box image builds again (#294 follow-up). The box Dockerfile pinned Bun 1.3.14 while the root moved to `bun@1.4.4`, so `bun install --frozen-lockfile` failed with "lockfile had changes, but lockfile is frozen". The build stage now uses `oven/bun:1.4.4` (pinned by digest). The box allowlist also gains `script/native-arch.ts`, which `packages/cli/script/build.ts` imports. Checked by building the full box image and running `opencode --version` in it.
- The local box starts again (#294). The bridge read the OpenCode version from `packages/opencode/package.json`, which upstream removed in `44b6938b2a`, so every `code_doctor` and `delegate_task` failed with `sandbox_unavailable: The OpenCode package version could not be read`. It now reads `packages/cli/package.json`, the package the box Dockerfile builds. A test pins that a stale `packages/opencode/package.json` is not read.
- A silent old box stops after 15 minutes (#177). Two running boxes block the next update. A box that will not answer, and that no bridge holds, is stopped once that has lasted 15 minutes. The first check only remembers the time. A box we can still read stays up, so a running task is not cut. The stop does not delete the box disk. The session records stay. Checked with `bun run typecheck` and the generation tests (fake docker). Not run against a live Docker host.
- `delegate_task` no longer fails every `engine: "opencode"` task, and no longer waits out its whole timeout for a session that died at once (#252). The engine was sent as an agent name (`opencode`, `deepseek`), but the box only has `build`, `explore`, `general` and `plan`, so the prompt failed in 21 ms with `Agent not found`. `auto` and `opencode` now run the box's default agent; `deepseek` is refused before a session or branch is made (there is no DeepSeek harness: pass a DeepSeek model as `model`). Separately, an error that arrived while the session was still `starting` cleared the not-started watchdog and left the session `starting` forever, so `delegate_task` reported `timed_out` / `stillRunning: true` after 704 s. The watchdog now stays armed and turns that session into `error` with the error label; a busy that follows still means the run carried on. `delegate_task` also reports `not_started` and `not_found` as `failed`.
- Remote `delegate_task` / `oc_collect` now works when the host directory is a git worktree (#246). `applyRemotePatch` built `<repo>/.git` and wrote its temp patch and index there, but in a linked worktree `.git` is a file, so the write failed with `EEXIST` and the tool returned a generic `upstream_error` after the remote task had finished. It now asks git for the real directory (`rev-parse --absolute-git-dir`) and keeps the temp files in the OS temp folder. `tool call failed` log lines now carry the scrubbed cause (`detail`, at most 500 characters); the caller still sees only the safe message. New real-git tests in `test/remote-git-worktree.test.ts` cover a worktree and a normal checkout; the worktree test fails with `EEXIST` on the old code.
- The inbox store retries the rename behind its atomic `state.json` save when Windows briefly refuses it (#190). With antivirus or the indexer holding the file open for a moment, `renameSync` failed with `EPERM`; it showed up as a random W2C-11 test failure on Windows hosts. `renameWithRetry` retries `EPERM`, `EBUSY` and `EACCES` after 10, 20, 40 and 80 ms (150 ms in all) and throws any other error at once, or the last error when a lock outlasts every retry. The box runs the inbox on Linux, where the first rename succeeds. New tests in `test/inbox-store-rename.test.ts`.
- The cache-address check no longer reads clean when the host git config forces colour (#188). With `color.grep=always` or `color.ui=always`, git wrapped every `git grep` hit in colour codes, so no hit matched a changed file and `mirrorAddressFiles` came back empty. The host `git grep` and `git diff` calls behind `oc_collect` now pass `--no-color` (on `git diff --raw` this is only defensive: git does not colour raw output). A real-git test runs collect with all three colour settings forced.
- Cache-address check follow-ups (#186). `oc_verify` and `oc_land` now report the same collect warnings as `oc_collect` (`hostExecutableChanges`, `mirrorAddressFiles`); before, they dropped both, so `oc_land` could push and open a PR with no warning. `oc_land` also adds the warning sentences to a later step's error (the file lists come from `oc_collect`). A failed check now says why: `Workspaces.collect` returns `mirrorCheckError` (for example `git grep timed out`), the collect trace logs it, and the tool adds it as untrusted `reason` beside `checked: false`. `git grep` reads only the changed files (literal pathspecs) when every part of every name is plain (`[A-Za-z0-9._@+-]`, not `.` or `..`) and the list fits a 16,000-character budget, else the whole branch tree, so a large repo times out less often. New real-git tests make `git diff` and `git grep` fail and time out, and commit names with a `\`, non-UTF-8 bytes or the host repo's own path (QA on #186: each was reported clean on Windows before the allowlist). Names with a `.` or `..` part are refused at fetch by git's object check, and a test pins that.
- Supported lockfiles staged in the box get public registry URLs (#162). npm and Yarn 1 wrote `http://npm-cache:4873/...` into `package-lock.json` and `yarn.lock`, so `npm ci` and image builds outside the box failed. The box image now sets git clean filters (`/etc/gitattributes`) that swap the cache address for `https://registry.npmjs.org/` (`yarn.lock`: `https://registry.yarnpkg.com/`) at `git add`. The working copy keeps the cache address; repository attributes can override the filters. `oc_collect` also returns `mirrorAddressFiles` and warns on remaining `npm-cache:4873` or `pypi-cache:5000` references in changed files (for example `uv.lock`, which is not rewritten). This is advisory: every changed file (`git diff --name-only`) whose branch version names an address is listed, found with `git grep --text` on the branch, so a repo that marks lockfiles `-diff` or `binary` cannot hide them. A failed or timed-out check becomes `mirrorAddressFiles: { checked: false, warning }`, never a failed collect. See `docker/caches/README.md` for coverage and Yarn 1 checkout limitations.
- Yarn 2+ installs through the cache (#169): the box sets `YARN_NPM_REGISTRY_SERVER`, `YARN_UNSAFE_HTTP_WHITELIST` and `YARN_ENABLE_TELEMETRY=0`, and `YARN_` is now a reserved box env prefix.
- Checked live on 2026-10-17: npm, Yarn 1 and Yarn 4.9.2 in the running box; the git filter on the box's base image (`node:22-slim`, same digest) as uid 10001. The full new box image was not built; it builds on the next bridge start.

- `oc_cleanup` resolves the box before it reads its candidate records. Before, the first call after a bridge start picked records for the old box project, then moved to the newer generation and refused every one as "other box", so nothing was swept (#174).
- `oc_cleanup` now logs the error `reason` and `detail`, not only the code, when it skips a session (#174).
- A refused close or sweep ownership check now names which check failed (other bridge, other box, session id differs, record unreadable) in the error detail (#174).

## 0.5.4 — 2026-10-14

**Both boxes get the renewed tokens (#178).** With two box generations running (#171), a session on one of them failed with `errorCode: auth` ("Missing or invalid API key") while `oc_doctor` said Synapse was fine.

- The token state is one per bridge home, but each box has its own front folder. The bridge that renewed wrote only its own box's include, so the other box kept an expired Synapse bearer and empty Keystone bearers.
- A renewal, an expiry and a failed-closed sign-in now write the include into every box's front folder (the base project and each remembered generation whose folder exists) and reload each front. This bridge's own box is written and reloaded first; another box's failure is logged, never thrown.
- Keystone includes now go to the box this bridge is bound to (they always went to the base box's folder, while the reload went to the bound box) and to every other box that already has that connection's include. A box that did not choose a connection keeps no bearer for it on disk.
- Past expiry, the token is removed from every box, even when this bridge's own include is already empty. A retried reload also reloads every box.
- Still open (follow-up): `oc_doctor` checks only the bound box; another box's failed reload is not retried on its own; a new box starts with empty Keystone includes until the next Keystone renewal; reloads also run against stopped generations.

Checked with `bun run typecheck` and the full delegate-mcp suite (new `test/synapse-front-targets.test.ts`). Live: before the fix the generation box's include had expired at 11:15Z and a `pong` task failed with `auth`; after copying the base include across and reloading that front by hand, the same task answered `pong`. The fixed bridge itself is not yet run live.

## 0.5.3 — 2026-10-14

**A new image starts beside the running box (#171).** A new agent can use a new image while an old turn keeps running.

- A committed image tag starts a second compose project, `opencode-delegate-<12 hex>`. The old project stays up. Ports stay on `127.0.0.1`. A bridge whose own box is already stopped joins that generation when it is running, instead of starting the old name again. A generation that does not match is refused before this bridge rebinds.
- A new session from the new bridge uses the new project. An old session stays on the project stored in its host record.
- An idle session moves only when that project's lease folder has no live lease. The copy is the git work. The caller session id stays. The chat in the old box stays there.
- The old project stops when it has no sessions and no live leases. A third generation waits.
- A dirty checkout does not start a second stack. `oc_server_restart` still stops the box you mean to stop. Do not call it while a task is running.
- Each generation has its own front folder, so two projects do not write the same `servers.conf`.
- A copied clone is removed only after the new session is deleted. A failed delete or a failed remove is logged, and the caller record stays on the old project.

Checked with `bun run typecheck` and the generation tests (fake docker). Not run against a live Docker host.

## 0.5.2 — 2026-10-12

**Package installs work in the box again (#167).** Agents said "the sandbox has no network, so I cannot install packages". The box does install through the read-only caches; three gaps made it fail.

- `npm-cache` no longer runs out of memory. At 512 MB Verdaccio hit its heap limit on big packuments (`vite`, `typescript`, `@types/node`) and restarted in the middle of installs (10 restarts in one day). It now has 2 GB and a 1536 MB Node heap.
- The box image has `pnpm` (pinned, 11.28.2). It reads through `npm-cache` via `pnpm_config_registry`: pnpm 11 ignores `npm_config_registry`, so `npx pnpm` went straight to `registry.npmjs.org` and failed with `EAI_AGAIN` (the "no network" error). Tested live on a sealed network with the new settings: `pnpm install` of vite, vitest, typescript, @types/node and jsdom finished in 9.6 s. Not tested: a repo whose `packageManager` pins another pnpm version (pnpm should fetch it through the same cache).
- corepack now fetches through `npm-cache` (`COREPACK_NPM_REGISTRY`); before, it tried `registry.npmjs.org`, which the box cannot reach. Tested live: `corepack pnpm@9.15.9` and `corepack yarn@1.22.22`. Shims are not enabled, so call `corepack <tool>` directly. Yarn 2+ was not covered by #167; #169 above adds its own registry settings. `COREPACK_*` and `PNPM_CONFIG_*` names are reserved, so a host box-env list cannot override them.
- No new egress host. The box still never reaches a public registry (review N3). The box and npm-cache images rebuild once.

## 0.5.1 — 2026-10-05

**Which session delegated (#132).** The dashboard and `oc_report` can now tell sessions apart even when every session starts its bridge with the same `OPENCODE_DELEGATE_NAME`.

- Each task record gets a `caller`: the folder name of the bridge's working directory (the Claude Code session's project), or `OPENCODE_DELEGATE_CALLER` when set. It is worked out once when the bridge starts. It is a label only, not an ownership key. The bridge name, ownership, pruning, adoption and close logic are unchanged.
- The dashboard's "Who is delegating" table is now per session (project folder); a record without a caller (from before this version) is listed under its bridge name. The running and recent tables gain a "Session" column.
- `oc_report {groupBy: "caller"}` groups by it (records without one are `(unknown)`), and `recent` rows carry `caller` under `untrusted`.
- Old records have no caller and still read as before (record version stays 1). No new dependency.

## 0.5.0 — 2026-10-05

**A local dashboard for delegated work (#129).** New tool `oc_dashboard`.

- `oc_dashboard` returns a link to a read-only web page on your PC. It shows how busy the box is, which bridges delegated, which repos, the model sent, the model Synapse served, and each task's state and duration, across every bridge sharing the bridge home.
- The page is served by the bridge on `127.0.0.1` only, on a random port, behind a random path token. Only GET is answered, and a request whose `Host` header is not `127.0.0.1:<port>` is refused. It starts once per bridge, never keeps the bridge alive, and stops with it.
- It reads the same host-side task records as `oc_report`. It never starts the box and never calls Docker. No new dependency.

**Fix: collect works for a session opened from a shallow repository (#130).** Before, `oc_collect` always failed with "The delegate box failed to bundle the session branch" when the host repo was a `--depth` clone (or a worktree of one). A bundle does not carry git's shallow list, so the box copy's oldest commit named a parent it never got, and every history walk in the box failed. `oc_start_session` now writes the host's shallow list into the box copy's `.git/shallow` (commit ids only, checked, at most 1000). A full repository is unchanged. Sessions opened before this fix stay broken: close them and start a new one.

## 0.4.0 — 2026-10-05

**Which model Synapse actually served (#76).** `oc_report` can now say what `synapse/auto` routed each task to.

- front's access log adds the box session id (`x-opencode-session`) and Synapse's `x-synapse-served-model` to each line. No other header, no URI, no body. front's image rebuilds once.
- After `oc_result` and at close (and in the sweep), the bridge reads front's log for that session in the background and stores `servedModels` (model → calls) in the task record. Unreadable logs change nothing; a smaller read after a box restart never replaces a larger count.
- `oc_report {groupBy: "servedModel"}` groups tasks by the model that served most of their calls; `recent` rows carry `servedModels`; the notes say how to read it.

## 0.3.2 — 2026-10-05

- Read-only sessions no longer ask before every `ks-dynamic` tool call (#104, owner decision A). The delegation gate already holds every risky call for an approval, so a session got two prompts for one call. With an owner profile that has `approvals: "listed"` (or one that cannot be read), they still ask. Other Keystone tools in read-only sessions still ask. Read-only sessions started before this version refuse further sends (their rules differ from the new baseline); start a new session.

## 0.3.1 — 2026-10-05

- `oc_doctor` no longer reports `frontConfigMatches: false` (and `verified: false`) when the `dynamic` connection is chosen (#115). Its egress check now builds the expected servers.conf with the delegation-profile digest line, the same way the bridge writes it.

## 0.3.0 — 2026-10-05

**Full delegation over Keystone `/mcp/dynamic` (#104).** A delegated task can use the Keystone tools its caller can, with a delegation gate between the box and Keystone.

- New reserved connection id `dynamic` (entry `ks-dynamic` → `/mcp/dynamic`). Needs host-held tokens and the owner's ceiling (`OPENCODE_DELEGATE_KEYSTONE_ALLOWED`).
- New container `mcp-gate`: applies the owner's delegation profile (`OPENCODE_DELEGATE_DYNAMIC_PROFILE`, CAS field names) and makes risky tools wait for an approval. The box cannot reach it except through front's `/mcp/dynamic`.
- `oc_pending` lists held calls as `approval` items; `oc_answer` approves (`once`) or refuses (`reject`) them. An approval runs the same call once.
- `oc_doctor` reports the gate and flags `dynamic` as high risk.

## 0.2.2 — 2026-10-04

**A rotated Synapse refresh token is never lost (#68).**

- When Keystone answers a refresh with a new refresh token but an access token the bridge cannot use (already expired, for example because the PC clock runs fast; nearly expired; an unknown shape; or missing), the bridge now keeps the new refresh token. Before, it threw it away, the next retry spent the old one, and the owner had to sign in to Synapse again.
- Nothing is published in that case: the include keeps the last good token, and the refresh is retried with backoff using the kept token. If the token store cannot be written, the token is held in memory and blocks other bridges, as for any rotation.
- The kept token never appears in an error, a log line or `oc_doctor`.
- The fork's Synapse plugin (owner's machine, not the box) now refreshes under a machine-wide lock, so two OpenCode processes no longer spend the same refresh token (#75). See the fork `AGENTS.md`.

## 0.2.1 — 2026-10-03

**Failed models are explained, and models without tool support are hidden (#80).**

- `oc_result` returns `errorCode` for a failed model (plus `errorUntrusted` when the provider sent a message), instead of only `UnknownError`. `oc_wait` / `oc_events` error events carry the same `code`. Codes: `budget_exhausted`, `rate_limited`, `no_tool_support`, `model_not_found`, `auth`, `context_overflow`, `content_filter`, `output_length`, `aborted`, `other`. The provider's message is untrusted text, scrubbed of secrets before it is cut to 500 characters.
- Models that Synapse marks `capabilities.tools: false` are left out of the box's list.
- The fork's Synapse plugin, which runs on the owner's machine and not in the box, now falls back once to `auto` when a pinned model cannot serve a request. See the fork `AGENTS.md`.

## 0.2.0 — 2026-10-03

**Synapse only (#71).** The box uses only Synapse, with `synapse/auto` as the default. This is an owner rule, not a setting.

- The box profile sets `enabled_providers: ["synapse"]`. Every other provider in the owner's config is dropped, with a warning.
- The model list is read from Synapse `GET /v1/models` on the host at box start, with a 4-second limit and a 1 MB body cap. The box offers those models plus `synapse/auto`. Models that cannot chat are left out. If the read fails, the box offers `synapse/auto` only.
- The owner's `model` / `small_model` are kept only when they are registered Synapse models. Otherwise the box uses `synapse/auto`.
- `oc_send` refuses a non-Synapse model with `invalid_input`. Every send now names a Synapse model: the saved one when the box still offers it, else the box default (read within 5 seconds, else `synapse/auto`). `modelFallback` names the model sent.

**Closing and clean-up (#72).** New tools `oc_close_session` and `oc_cleanup`.

- `oc_close_session {sessionID, deleteBranch?, abort?, discardWork?}` deletes a finished session, its copy in the box and its host record.
- A close is refused while the session runs or needs input, while its state cannot be read, or while its copy has commits no host branch has, uncommitted files, or git-ignored files outside dependency and cache folders. `discardWork: true` deletes them on purpose, but never overrides a check that failed. Every stash entry counts, not only the newest. Commits only the reflog holds are reported as `discardedCommits` and never block.
- `deleteBranch: true` deletes `delegate/<key>` only when another host branch contains it. A checked-out branch or a symbolic ref is never deleted.
- A per-session close lock stops other tools using a session while it closes. `oc_send` checks it again just before the prompt is posted. Work that appears during a close keeps the copy and the record, and `oc_collect` can fetch it from this bridge's own record after a restart.
- `oc_cleanup {dryRun? = true, deleteBranch?}` sweeps sessions idle longer than `OPENCODE_DELEGATE_SESSION_TTL_DAYS` (default 14; 0 turns it off). It never aborts or discards, and a dry run leaves the sweep position unchanged.
- New error codes: `session_active`, `uncollected_work`.

**Reporting (#73).** New tool `oc_report` and per-task records.

- One metadata record per task, host-side in `<home>/workspaces/reports/`, never mounted in the box. No prompt or answer text, file contents or error bodies.
- Records are updated at start, send, wait, result, collect, close and sweep. Updates run in the background and never slow or fail a tool. They are flushed before `oc_report` and at shutdown.
- A per-record lock file keeps two processes from losing counts. A rare takeover race can still lose one count; it is logged as `lock_relink_failed`.
- Kept 90 days. Beyond the newest 2,000, records whose work is no longer open are dropped; open tasks are kept.
- `oc_report {sinceDays, groupBy, recent}` gives task counts, success rate, median and p90 duration, and collected / discarded / open work, overall and by model, agent or repo. Its `notes` say that `synapse/auto` hides the routed model (#76) and that token counts are a lower bound.
- The server instructions now name the Synapse-only rule, close, clean-up and `oc_report`.

**Fork plugin (#74).** OpenCode's own `synapse` provider (outside the box) now loads its model list from Synapse `GET /v1/models` at startup and always adds `auto`. Startup never renews a sign-in. If the saved token has expired, it uses the last good list (`synapse-models.json` in OpenCode's state folder, models only), or the configured list. The cache updates after the next chat renews the token. The plugin now remembers every refresh token it has replaced, and never cuts a renewal off halfway, so Keystone never sees a reused refresh token from one process. Two processes can still race: #75.

## 0.1.4 — 2026-10-02

Host-held Keystone tokens, behind `OCD_KEYSTONE_HOST_AUTH=1`. **Off by default:** with the flag unset nothing changes.

With the flag on:

- The box holds no Keystone token. The bridge signs you in on your PC (`oc_login`, same loopback port), keeps the refresh token in DPAPI and renews the access token in the background.
- The access token goes only into `front`'s read-only include for that connection. `front` sends it on `/mcp/c/<id>` only.
- Each box entry is `oauth: false`. The bridge's profile check requires it; the fork accepts it.
- After a new token is written, the bridge connects the box entry (OpenCode does not reconnect by itself). Every bridge also reconnects signed-in entries on its own box: when it gets a new box, once a minute, and in `oc_doctor`. Overlapping connects of one entry through the same box client are merged into one call.
- `oc_login` uses a running sandbox (even one another bridge started) to connect entries, and never starts a stopped one for that. A connection with a valid host token is only reconnected, with no new consent; `force: true` signs in again.
- A bridge whose flag differs from the one that started the sandbox is refused with an error that names `OCD_KEYSTONE_HOST_AUTH`.
- An access token `front` cannot carry (not a compact JWT, or longer than 3800 characters) is treated as unusable: the rotated refresh token is still saved, nothing is published, and renewal backs off. It is no longer a publish failure retried forever.
- A Keystone reload of `front` no longer writes the Synapse state or logs as `synapse`.
- Keystone metadata is discovered outside the shared lock and cached. A locked refresh that has run 45 s leaves the publish to the next tick, so the lock is never held near its 2-minute wait.
- When a connection leaves the chosen set, its `front` include is emptied at the next sandbox start, so no bearer for it stays on disk.
- The box's sign-in store is emptied on every start, reuse and set change. The client ids removed are recorded for you to revoke in Keystone; tokens are never shown or logged.
- `oc_doctor` adds `keystoneAuth`: each connection's state and expiry, whether `front` loaded its token, front's ids against the chosen ids, and whether the box store is empty. `verified` is false if the box store holds anything.

How to turn it on: README "Host-held Keystone tokens". Tracks [#67](https://github.com/Alter-Igor/opencode/issues/67).

## 0.1.3 — 2026-10-02

- Prune a deleted session's host record only after its clone is also proved absent. Keep records while a clone or link may hold work.
- Use a saved cleanup cursor so old records are checked across list calls and bridge restarts.
- Record which box a session lives in (its compose project) when the session is bound. Prune a record only from that same box. Records from older bridges carry no box name and are kept.
- Never prune a session the bridge still tracks in memory.
- Log each removed record and return its key in `prunedRecords`. `oc_list_sessions` is now marked `destructiveHint: true`.
- Move a record to a private name and check it again before deleting it, so a record rewritten at the last moment is put back.

Only records bound by this version or later, by a bridge with the same fixed name (`OPENCODE_DELEGATE_NAME`) and the same project, are ever pruned. Records from older bridges and from default random `claude-<hex>` names stay on the host.

Tracks [#53](https://github.com/Alter-Igor/opencode/issues/53).

## 0.1.2 — 2026-10-02

- Stop the box from writing session retrospective JSON into task folders or sending the unauthenticated retrospective POST to Keystone. Normal OpenCode runs keep their existing behavior.
- The flag accepts `1` or `true` (any case), like other OpenCode flags. The sandbox-worker image sets it too.

Tracks [#55](https://github.com/Alter-Igor/opencode/issues/55). Diagnostic logs and standalone learning-store operations are unchanged (retrospective-derived learnings are skipped); [#50](https://github.com/Alter-Igor/opencode/issues/50) remains open for the wider workspace-output issue.

## 0.1.1 — 2026-10-02

- Keep Synapse sign-ins retryable after a temporary secret-store read error.
- Retain rotated refresh tokens before publishing proxy config, including when storage and state writes fail together.
- Retry failed proxy loads on the next bridge tick, then back off (doubling, at most 5 minutes). Only failures that can clear by themselves are retried: a stopped proxy or a changed proxy config waits for a new token, a sandbox start or a restart.
- Report a reload with no worker reply as `unverified` and an overlapping reload as `busy`, not `config_invalid`.
- Keep the proxy's last config target when `nginx -t` refuses a new one. Drop that attempt's marker only once the old target is back.
- Bound leftovers from failed or killed reloads: each run removes markers, generations and stage folders older than ten minutes, except the current config and the one workers last loaded (recorded at start and on each acknowledgement).
- Verify a reload through a new nginx worker reply. The proxy loads checked private copies, and doctor reports unknown state when it cannot verify the running config.
- Release the proxy reload lock when its helper dies, so later reloads can retry.

Tracks [#59](https://github.com/Alter-Igor/opencode/issues/59) and [#60](https://github.com/Alter-Igor/opencode/issues/60).

## 0.1.0 — 2026-10-01

Local stdio bridge with sealed Docker sessions, Keystone service limits, host-held Synapse sign-in, checked bundle collection, and optional Claude channel events. Delivered in PRs #52 and #58.
