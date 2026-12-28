# Changelog

## Unreleased

### Added

- **Memory recall layer (enabled by default)**: `agent/pre-step` runs trigger-word and one-hop bidirectional-link recall for each direct user message; matched excerpts are appended as one plugin-sourced message within `recallMaxEntries` / `recallExcerptChars` / `recallBudgetChars`. The full snapshot and canonical memory files stay unchanged. Sidecars live in `<memoryDir>/recall/{triggers.json,links.json}`; every retrieval (including zero-hit turns) appends a trace without raw query text to `<memoryDir>/recall/trace.jsonl`. Adds `recallEnabled` (`true`), budget settings, and `scripts/recall-report.mjs`; see `docs/recall.md`.

### Fixed

- **The memory-review due reminder now travels as its own small plugin message**: `memory:snapshot` no longer changes text on `dueWarning`. Once `reviewInterval` is reached, `installReviewDueReminder` (on `agent/pre-step`) appends one `plugin:dsh-memory-evolve` message per user turn and stops after `memory_review_status complete` resets the counter. This keeps a review cycle from re-materializing the whole runtime-context snapshot. `tests/plugin.test.js` now asserts byte-identical due / not-due snapshots and covers the reminder message.

- **`trustedHosts` now works for LAN / reverse-proxy requests**: browser GET requests normally omit `Origin`; non-loopback peers were previously rejected unconditionally on that path, even when the Host was listed in `trustedHosts`, so every plugin API call returned 403 over LAN and the settings and memory tabs were not registered. A remote peer is now accepted only when its Host explicitly matches `trustedHosts`; loopback hostnames do not automatically admit remote peers, and unlisted Hosts, cross-site requests and non-JSON writes remain rejected.

### Tests

- `tests/api-csrf.test.js` adds regression cases for a remote request without `Origin` allowed when its Host matches `trustedHosts`, and for a loopback Host not admitting a remote peer; remote requests without the allow-list remain rejected.
- `tests/recall.test.js` covers trigger/link priority, budget truncation, zero-hit traces and queryHash, visible sidecar errors, current-project KEY visibility, pre-step firing only on direct user text, report aggregation, and config validation.

## 2026-12-16 · v0.9.1

### Fixed

- **Theme and skin changes apply immediately**: the plugin no longer caches its surface detection for the lifetime of the page. When the host switches between light / dark / follow-system or swaps skins at runtime, it re-detects and rebuilds the palette, so settings cards, borders and buttons update right away.
- **Card elevation and borders preserved**: missing or fully transparent theme tokens are no longer treated as valid colors. Raised/sunken layers, outlines and hover/active states keep fallbacks that never collapse into the base surface, so cards and borders no longer disappear. If palette building fails, the surface falls back to the host theme instead of leaving empty `--me-*` variables.
- **Unified button style**: primary / danger / secondary buttons on the version page and other plugin pages (advisor, broadcast, canvas, COI, prompts, skills, etc.) plus confirmation dialogs now share a layer-1 background, border and 8px radius; danger buttons use error-colored text and border instead of solid fills. On the version page, "Copy upgrade command" is no longer bold or solid and now matches "Check for updates" in font weight.

### Tests

- Added surface tests for re-detection after a runtime theme change, empty-palette fallback, and preserving elevation/borders when layers or outline tokens are missing or transparent; hardened the `update-install-kind` tests against Windows cleanup races with a local bare origin.

## 2026-12-15 · v0.9.0

### Added

- **Snapshot consolidation window (`consolidationGuard`, on by default)**: while a session is batch-editing memory (memory/user/key writes reach the threshold within the window), the snapshot injects only a static short notice instead of the full bodies, so each write no longer re-appends the whole memory block. Tunable via `consolidationWindowMs` / `consolidationActiveMs` / `consolidationWriteThreshold` / `consolidationMaxHoldMs`; a switch is available in the MemoryQueue config panel.
- **Injection skip list (`memory-inject-skip.json`)**: put `{"dirs":["absolute-path"]}` in `~/.dsh/memory-inject-skip.json` and sessions whose working directory is that directory or a subdirectory no longer receive the memory snapshot (re-read on every render; missing file, malformed JSON or non-existent directories keep the old behaviour).
- **Legacy project bucket compatibility (#3/#7)**: when the working-directory spelling changes (slashes/case), `projectDirFor` finds the old bucket via `.cwd` ownership markers and legacy spelling candidates; `MemoryStore.entriesOf` and `makeProjectDirResolver` use the same logic and newer writes record the `.cwd` marker, preventing an empty bucket after upgrade.
- **Cross-device skill sync (skills-global track)**: the skills library is a file tree of arbitrary depth and cannot use the entry-based three-way merge, so it is split into a mirror layer and a transport layer — `lib/sync/skills-mirror.js` (manifest-driven two-way mirror) and `lib/sync/skills-repo.js` (dedicated linked worktree + standard git fetch/merge/push; never touches the main checkout HEAD and is independent of the four memory tracks). Skills to sync are named explicitly in `skills-sync.manifest.json` at the memory repo root (empty manifest = nothing happens); new runtime switch `skillsSyncEnabled`; the Memory Sync tab's "Global memory sync" section gains "Sync skills / Push skills" buttons, API `POST /memory-evolve/memory-sync/global-skills`, and CLI `node scripts/skills-sync.mjs [--push]`. Outbound only touches manifest items present on this machine (never wipes `skills/`), inbound keeps local copies (no overwrite); the shared-index isolation now uses `read-tree` only when HEAD actually has this track's branch checked out, and the skills merge allows unrelated histories.

### Fixed

- **Settings page matches the host theme**: `me-settings-section` is excluded from the skin-safe opaque self-paint and token remapping and inherits the host dialog background; plugin `.me-btn` / `.mt-btn` and bookmark/broadcast/COI/prompt/UI-settings buttons share layer-1 background + border-l2 + 8px radius; memory card action buttons now use an 8px gap.
- **Skills-track safety fixes**: the first `skills-global` track now starts from an orphan worktree (`worktree add --orphan`) instead of inheriting the memory repo HEAD, so MEMORY.md and other memory files can never be pushed to the skills remote; skills-track git calls go through the shared `runGit` (environment allow-list, timeout, hidden window) and mirroring skips symbolic links.

### Tests

- New `tests/skills-mirror.test.js` (7), `tests/skills-repo.test.js` (8, incl. two-device push/pull/local-wins, orphan-branch leak guard, shared runGit constraint), `tests/sync-index-isolation.test.js` (2, shared-index isolation).

## 2026-12-13 · v0.8.1

### Fixed

- **Plugin UI matches the harness theme again**: with skins / translucent themes the plugin used to switch to its own blue-grey palette (#151a21 / #1c222b …), visibly clashing with the host background (#2C2C2E …). There is no bundled palette any more: when an opaque surface is needed, `src/client/surface.ts` reads the active theme tokens, composites them source-over onto the nearest opaque backdrop and publishes the result as `--me-*` variables, so panels keep the harness (and skin) colours.
- **Static colours replaced by semantic tokens**: blue → `state-business-primary`, green → `state-success-primary`, amber → `state-warn-primary`, red → `state-error-primary`, purple → `static-violet-600`; raw hex / rgba removed. Also fixes token names that do not exist in 0.3.x (`border-l` → `border-l2`, `label-on-primary` → `label-on-color`, `accent-primary` → `state-business-primary`, `warning-primary` → `warn-primary`).
- **Dialogs and bookmark highlight follow the theme**: confirm / alert / prompt dialogs and the bookmark anchor highlight now use `--dsw-alias-*` semantic tokens instead of hard-coded dark surfaces.
### Tests

- `tests/client-surface.test.js` gains `parseColor` / `blendOver` / `buildOpaquePalette` unit tests plus a static guard: `styles.css` may not contain raw hex colours or define `--me-*` literals (prevents reintroducing a bundled palette).

## 2026-12-13 · v0.8.0

### Compatibility (DSH 0.3.0)

- **Waking an offline session works again**: DSH 0.3.0 removed `sessionPersistence.inspect`, so the old code silently failed to read the session's own model config and `{{model}}` was empty, making the awakened session fail on that turn. The lookup is now capability-based: `inspect` on 0.2.x, `sessionQuery.readSession` on 0.3.0, and the old behaviour (resume without a model) when neither exists.
- **Routes declare `auth: 'required'` explicitly**: since 0.3.0, browser-facing routes require the host session cookie by default; all 11 registration points now state it rather than relying on the default.
- **Dropped the dependency on `connection.requestRejection`**: that private method was removed with the Connection service refactor. The plugin's own same-origin guard (JSON-only writes, cross-site `Origin` / `Sec-Fetch-Site` rejection, loopback Host requirement, DNS-rebinding protection) is unchanged; authentication is the host webserver's job.
- **`trustedHosts` clarified**: the allow-list only affects the plugin's own same-origin check; non-local access is still denied by default.

### Tests

- New `tests/host-compat-0-3.test.js`: covers the three-tier model-config lookup across both host generations, plus static guards that every `webServer.register` carries `auth` and that `lib/` no longer calls `requestRejection`.

## 2026-12-10 · v0.7.11

### Improved

- **Graded health-check notices (based on real-use feedback)**: only buckets with an "unknown source" (no `.cwd` marker) get the top warning banner; older buckets that can still be read are folded into "N older memory buckets can still be read (merge optional)"; buckets confirmed to belong to another project (`.cwd` points elsewhere) no longer appear in the notice at all and are only listed in the "all memory buckets" overview. The page stays quiet when there is nothing to act on.

## 2026-12-10 · v0.7.10

### Fixed

- **Merge safety (follow-up to issue #1)**: the health-check page now only offers merging for buckets confirmed to belong to the current project — buckets whose `.cwd` marker points at another project are labelled "other project" and cannot be merged; buckets with no marker are labelled "unknown source" and require an extra confirmation. The confirmation dialog now states **how many entries** will be merged and where the backup goes.
- **Undo merge**: every merge is recorded in `projects/<bucket>/.merges.json`, and each merged bucket gains an "Undo merge" action — it moves the source bucket back from `projects/.merged/` and removes the merged entries by fingerprint, leaving no duplicates.

### Changed

- Entries in the Memory tab are now shown **newest first** (files are still append-only; sorting happens in the view, pagination and search are unaffected).
- Removed the "Show in folder" button: Explorer windows spawned from a console-less host process never come to the foreground, so it always looked broken. The backend `select` mode stays for other callers; the panel keeps "Preview" and "Open file".

## 2026-12-10 · v0.7.9

### Added

- **`keyDutyText` (issue #117)**: the per-turn "project key facts" reminder line is now customizable (empty = built-in wording). The built-in wording also gained the exclusions the upstream report asked for: commands, flags, script entry points and exit codes are behaviour that belongs in the code and README, not in `key`.
- **`backupKeep`**: how many drift backups to keep is configurable (default 5, `0` = keep none).
- **Health-check V2**: under the history-bucket notice, the Memory tab now has a collapsible "all project memory buckets" overview — entry count, working-directory marker and freshness for every bucket, so buckets left behind by a directory change or an older version are visible at a glance (read-only; no cross-project merge).
- **`scripts/bench.mjs`**: a reproducible benchmark of snapshot rendering / search / append (2000 entries: 11.7ms render, 6–7ms search, 12.9ms append) to catch regressions before a release.
- **`scripts/release.mjs`**: after pushing a tag it waits for the release workflow, dispatches it manually if no tag event arrived within 45 seconds, and verifies both assets. This fixes the 2026-12-09 case where GitHub never fired the tag event for `v0.7.8` and the release had to be triggered by hand.

### Improved

- CI now covers macOS too, but **not as a push gate**: it lives in a separate `test-macos.yml` workflow (weekly + manual). Reason: GitHub's free macOS runners queue very slowly (measured: ubuntu / windows finished while macos-latest was still queued for 20+ minutes), so putting it in the gate would stall every push.

## 2026-12-09 · v0.7.8

### Fixed

- **Project memory looked lost after upgrading (issue #1)**: the upstream build named project buckets after the raw working-directory spelling (backslashes on Windows), while 0.7.x normalizes it — so one project ended up as two buckets. Now:
  - all historical spellings are resolved automatically and every bucket of the same project is **read as a union** (read-only, your files are untouched);
  - writes land in the bucket that already has content and drop a `.cwd` marker, so a future spelling change cannot lose them again;
  - the Memory tab gains a **health check**: it lists the project buckets it found and lets you merge one into the current bucket with one click (entries deduped by id/full text; the source folder is moved to `projects/.merged/` as a backup — nothing is deleted).
- **Bookmarks did nothing (issue #2)**: creating/renaming used `window.prompt`, which Electron refuses with `prompt() is not supported.`, so the surrounding save logic never ran. Replaced with an in-page input dialog (Enter confirms, Esc cancels) plus a static guard against native dialogs coming back.

### Tests

- 1169 tests (9 new: 6 bucket-recovery + 3 native-dialog guards).

## 2026-12-04 · v0.7.7

### Fixed

- The Preview button showed a bare `not found` when the host had not been restarted: a 404 now maps to "the plugin backend is still an older version — fully quit DSH (including the tray icon) and open it again".
  - Happens when you refresh the page after an update: the client bundle is new, but the host process still runs the old code, so the new route is missing.
- The Preview button no longer uses the primary style: it previously shared the highlight blue with the selected tab, which looked like two buttons were active at once.

### Docs

- README preview FAQ now mentions the restart hint for an outdated backend.

### Tests

- `tests/reveal-mode.test.js` gains contract checks: the preview button must not use `mt-btn-primary`, and the view must handle `404` with the restart hint.
- Full suite: 1160 tests / 1159 pass / 0 fail / 1 skipped.

## 2026-12-03 · v0.7.6 (memory panel: in-panel preview)

### Fixed

- "Open file" still produced no window after 0.7.5: GUI programs started from a console-less host such as DSH get their window created in a hidden layer (measured: Explorer windows report `IsWindowVisible=false`, the Notepad child reports `MainWindowHandle=0`), regardless of whether `.md` has an association on the machine.
- The primary button is now "Preview": the host reads the text file from the plugin data directory and renders it in a panel dialog (read-only, copy-all). Works on every platform and every association state.
- New `GET /memory-evolve/api/file-content`: only reads real files inside the plugin data directory (memory dir / skill dir / DSH_HOME); rejects out-of-scope paths, directories, binary content and files above 1 MB.

### Other

- "Show in folder" and "Open file" stay as secondary entries; their notices now describe what actually happened.
- Skin compatibility: the preview dialog is included in the opaque-surface override.

### Tests

- Added `tests/file-content.test.js` (5 cases: normal read, out-of-scope rejection, directory/missing, binary and oversize, source+bundle contract).
- Relaxed the first-index time budget in `tests/memory-search-rank.test.js` from 50ms to 200ms (scale sentinel, not a micro-benchmark) and added a relative "cache hit is faster" assertion.

## 2026-12-03 · v0.7.5 (panel "Open file" no longer fails silently on machines without a default program)

### Fixed

- The panel's "Open file" button did nothing while claiming "Opened with the system tool": when `.md` has no default program, `explorer <file>` exits silently and `cmd /c start` does not show the "How do you want to open this file?" dialog from a console-less host. The action is now split into three explicit modes: `open` (system default, **falls back to Notepad when no association exists**), `select` (show in folder, works for any extension), `notepad` (text fallback).
- Starting a process is no longer reported as success: `/api/reveal` returns the action actually taken (`mode`) and the reason (`reason`), so the panel can say exactly what happened ("opened in Notepad" instead of pretending the system program ran).
- Two new entry points on the file card: "Show in folder" and "Open in Notepad".

### Tests

- New `tests/reveal-mode.test.js` (10 cases): no-association fallback, association path, `explorer /select`, directories, macOS `open -R`, association cache, mode whitelist, source contract.
- Full suite 1155 tests / 1154 passing / 0 failing / 1 skipped.

All version changes for this repository, in reverse chronological order.

> [中文](CHANGELOG.md)

## 2026-12-02 · v0.7.3 (license detection fix + context access hardening)

### Fixed

- **GitHub no longer reports “license: not identifiable by github”**: since v0.2.0 the fork note was inlined into `LICENSE`, which broke licensee's MIT detection. `LICENSE` is back to the MIT text (keeping the original `Copyright (c) 2026 dsh-external` plus the fork copyright line); the fork provenance moved to a new `NOTICE` file. `package.json` still declares `license: MIT`.
- Logger resolution in `lib/advisor/index.js` and `lib/index.js` now goes through `ctx.get('logger')` with a `try/catch` fallback instead of reading `ctx.logger` directly. The Cordis 4 Context is a Proxy: reading a property that is not declared in `inject` throws, and a throw inside `apply()` prevents the whole plugin from loading (same class of bug as issue #112).

### Tests

- New `tests/ctx-service-access.test.js` (4 cases): static scan over `lib/` forbidding direct `ctx.root` reads, forbidding `?? ctx.xxx` fallbacks, keeping `root` out of `inject`, and requiring `catch` on advisor's llm/root/logger resolution paths. Local test rigs are plain objects (not Proxies), so only a static guard can catch this class of bug.

## 2026-12-03 · v0.7.4 (fix: the panel's "open file" button did nothing)

### Fixed

- Each row's "open file" button now opens **the file of that row** instead of a directory guessed from the target (the project log row used to open the `projects` root, which only lists hash directories and looks like nothing happened). Missing files fall back to their containing directory.
- On Windows, files are opened through ShellExecute (`cmd /c start "" <path>`) instead of `explorer <file>`: with no file association the OS shows the "choose an app" dialog, which is at least visible feedback. Directories still use `explorer`.
- `/api/reveal` with `target: 'path'` only accepts paths inside the plugin's data directories (memory dir / skills dir / `DSH_HOME`) and rejects everything else with 400.

### Tests

- New `tests/reveal-path.test.js` (7 cases): path allowlist (including a sibling directory with a shared prefix, plus Windows case-insensitivity), missing file falls back to its directory, missing directory is rejected, and the three `/api/reveal` branches end to end.

## 2026-11-27 · v0.7.2 (skin-safe surfaces: opaque panels when a skin is active)

### Added

- **Skin-safe surfaces** (`skinSafeSurfaces`, `auto` by default): at startup the client probes the theme surface alpha (an off-screen probe reading the computed `--dsw-alias-bg-base`), and only when the theme is genuinely translucent does it put built-in opaque surfaces (background, hairline border, radius, shadow) on the plugin root containers (memory / skills / todos / settings / COI / broadcast / prompts / bookmarks / advisor panel). Inside those roots the `--dsw-alias-bg-*`, `--dsw-alias-border-*` and interaction tokens are remapped to solid values, so every existing rule becomes solid automatically. With an opaque theme (the vast majority) **not a single pixel changes**. The tone (dark/light) is derived from the theme label color, so an opaque light panel never pairs with the wrong palette.
- Three settings: `auto` (probe, default) / `on` (always opaque, for skins that fool the probe) / `off` (always follow the theme; may stay unreadable under a skin).

### Fixed

- With a DSH skin (translucent/transparent background) the memory tab strip, warning banner and file cards — and the panels of every other tab — had their text sitting straight on the skin artwork (user report). They now switch to solid surfaces automatically.

### Docs

- The install sections of `README.md`, `README.en.md` and `README-详细说明.md` now warn against pinning installs to a 40-character commit (`github:...#<sha>`). For git-installed bundles DSH renders the update target as the full commit hash (the plugin card shows strings like `更新到 v1649819a17006d…`), which is hard to read and does not follow version numbers; pin an npm version (`@escapekarma49/dsh-memory-evolve@x.y.z`) or a tag instead.
- Reported the display problem upstream: deepseek-ai/deepseek-harness discussion #14385 (suggest short hash or version in Git update targets).

### Tests

- New `tests/client-surface.test.js` (13 cases): alpha/luminance parsing, translucent vs opaque decisions, tone detection, preference override, the `<html>` attributes, SSR safety, plus static contracts for the token remapping, client call sites, host config validation, the config dropdown and the built bundle (so a new tab cannot forget its root container, and a stale `lib/client.js` fails the suite).

## 2026-11-27 · v0.7.1 (DSH admission integration + docs and author metadata cleanup)

### Security

- **HTTP routes now go through DSH's own admission**: before the plugin's same-origin check, every endpoint asks the host via `ctx.connection.requestRejection(req)`. A **403** (Host/Origin fence: cross-site pages, DNS rebinding) is rejected outright; a **401** (no browser session cookie — local `curl` / CLI calls) does not mean cross-origin, so the plugin falls back to its own loopback check and scripted usage keeps working; if the host has no such service (older versions / non-web hosts) the layer is skipped. This matches the DSH admission convention without locking out local scripts.
- `trustedHosts` stacks with host admission: a whitelisted Host is accepted by both layers.

### Docs

- `SECURITY.md` rewritten against the current implementation: host admission, outbound attachment allowlist (`channelSendRoots`), CLI adapter allowlist, subprocess environment allowlist, atomic writes and injection sanitisation; "supported versions" corrected from v0.3.0 to v0.7.1.
- `README.md` / `README.en.md` milestone tables now cover v0.4–v0.7 (they still stopped at v0.3.0).
- `tsconfig.json` no longer hard-codes the original author's local directory; the type paths point at `.dsh-source/` inside the repository (symlink your DSH checkout there for editor types; builds are unaffected). `.gitignore` ignores that directory, `docs/DEVELOPING-WINDOWS.md` was updated, and the fixture in `tests/store.test.js` uses a neutral example path.

### Other

- `package.json` now declares `author` as `{ "name": "EscapeKarma", "url": … }` and marks the original author csyangwen under `contributors` (the upstream copyright line stays in `LICENSE`, as MIT requires).

## 2026-11-27 · v0.7.0 (npm release: scoped package name, automated publishing)

### Added

- Release automation: pushing a `v*` tag now runs `.github/workflows/release.yml`, which verifies `lib/client.js` matches `src/client/`, runs the release tarball self-check (pack / install / load / run the worker), then creates or reuses that tag's Release and uploads both tarballs (versioned + stable name) and finally verifies the stable-name URL is downloadable. Backfilling an old tag is still possible via `pnpm pack:release` or `gh workflow run release.yml -f tag=<tag>`.
- `.github/workflows/publish-npm.yml`: when a Release is published (and it is not a pre-release), the same version is published to npm with Sigstore provenance and the job re-reads the registry to confirm it landed. Pre-release tags are not auto-published to npm.

### Changed

- **The package is now named `@escapekarma49/dsh-memory-evolve`** (v0.7.0) so it can be published as a scoped npm package — the plain `dsh-memory-evolve` name still belongs to the upstream author. **The Loader entry id stays `dsh-memory-evolve`**: profile config, memory data and the settings-page key are unchanged; only the dependency name moves. `cordis.patch.yml`'s `name:` and the `name` exported from `lib/index.js` follow the scoped package name.
- The style-ownership key follows the package name (`@escapekarma49/dsh-memory-evolve`); the old key `dsh-memory-evolve` stays in `LEGACY_OWNERS` and is migrated on the next injection, so no orphan tags are left behind.
- Install commands in the docs now prefer npm (`dsh plugin --profile web add @escapekarma49/dsh-memory-evolve`), keep `github:` as an equivalent source install, and document the v0.6.x → v0.7.0 migration.

### Docs

- `README.md` and `CONTRIBUTING.md` now describe "push a tag and let CI do the rest", keeping the manual commands as a fallback for backfills and re-runs.
- `CONTRIBUTING.md` gained a "pre-releases" section (a tag containing `-` is published as a Pre-release and never takes over `releases/latest`); `README.md` mentions the same in one line.

## 2026-11-26 · v0.6.1 (audit follow-up: attachment path checks + boundary hardening)

### Security (audit B1③: attachment paths)

- `de_channel_send` / `de_notify` now validate the path of every local file before sending: anything matching the sensitive-directory list (`.ssh`, `.aws`, `.env`, …) is rejected, checked **both on the literal string and again on `realpath`**, so symlinks, junctions and case tricks no longer slip through.
- New `channelSendRoots` option (default `[]` = no directory limit, sensitive paths still blocked): when set to absolute paths, only files under those roots may be sent. On Windows the comparison normalises to `/` and ignores case.
- Behaviour change: a single command can no longer exfiltrate any local file to an IM channel — sensitive and out-of-root paths are refused with a readable per-channel reason.

### Fixed (audit A1–A7, B2, B3)

- **A1 branch names can no longer corrupt entries**: the `memory` tool's `branches` argument rejects names containing `]`, `\n` or `\r` (they end up inside the `[branch:…]` head tag).
- **A2 directory names are no longer parsed as rg options**: list mode of `memory_evolve_search_local_files` inserts `--` before the roots, so a directory starting with `-` stays a path.
- **A3 `/api/todo?date=` only accepts `YYYY-MM-DD`**: anything else returns 400 (the value used to be concatenated into a per-day filename).
- **A4 review interval is clamped to 1–50 before saving**: clearing the input or pasting junk can no longer turn "review every N turns" into 0 or a huge number; the config panel's save-key shape is unchanged.
- **A5 newlines in aliases are collapsed to spaces**: an alias is injected as one snapshot line, so a newline could forge a new section.
- **A6 model-table save failures are reported**: the panel now shows "Save failed: …" instead of silently pretending success.
- **A7 frontend write de-duplication and stale-response guards**: prompt and broadcast destructive actions cannot be double-fired while a request is in flight; the memory and todo views drop late responses after a session switch.
- **B2 git subprocesses run with an environment whitelist** (new `lib/sync/env.js`): only `PATH`/`HOME`/`GIT_*`/`LC_*`/proxy/certificate keys pass through; `GH_TOKEN`, `GITHUB_TOKEN`, `*_API_KEY`, `*_TOKEN` and `*_SECRET` are stripped, so git no longer inherits the host's model API keys.
- **B3 archive / list / expand use the effective working directory**: `archive`, `list(archived)`, `expand` and `branches` no longer read the session header cwd, so subagents and cross-workspace runs stay in the same project bucket they write to (the other half of #106).

### Tests

- New `tests/hardening-c.test.js` (12 cases: attachment deny-list and roots, symlink realpath, git env whitelist, alias collapsing, `date` traversal, frontend de-dup and tokens, branch-name validation, rg `--`).
- Full suite: 1117 tests / 1116 pass / 0 fail / 1 skipped.

## 2026-11-26 · v0.6.0 (P3 group C: frontend stability)

### Fixed (P3 group C: frontend stability)

- **COI "retry" is guarded against double clicks**: the button is disabled until the request returns, so rapid clicks no longer spawn several retry tasks.
- **Bookmark jumps no longer break on special anchor content**: when `data-chat-anchor-key` contained quotes or brackets, the old code interpolated the key into a CSS selector and threw `SyntaxError`, killing every bookmark jump in the page; it now walks candidate nodes and compares `dataset` instead.
- **Stale responses are dropped after switching session / page / search**: COI task list and task detail requests carry an incrementing token, so late replies no longer overwrite what the new session just rendered.
- **Feature-switch save failures are no longer silent**: when browser storage is unavailable or full, a switch only lasts for the current session — the panel now says so instead of pretending the change was saved.

### Tests

- New `tests/client-p3c.test.js` (7 cases, static contracts on both source and built bundle).

## 2026-11-26 · v0.5.2 (P3 group B: stability)

### Fixed (P3 group B: stability)

- **Every whole-table write is now atomic**: `aliases.json`, `PROVENANCE`, `plugin-state.json`, bookmarks, model catalog, notifications, canvas `boards.json` and the search cache go through "unique temp file → fsync → rename" (new `lib/atomic-write.js`). Temp names used to carry only the pid, so two concurrent writes in one process could clobber each other.
- **Half-installed skill directories are backed up before merging**: the destination is copied to `<dir>.bak.<timestamp>` (newest 3 kept) before files are overwritten.
- **Migration / id backfill no longer follows symlinks**: `lstat` decides, so a link pointing outside the memory dir cannot redirect writes.
- **External commands are killed as a process tree on timeout**: `rg` / `es` grandchildren no longer survive on Windows (`taskkill /T`), so scheduled searches stop accumulating orphans.
- **Session-state maps are bounded**: the review turn counter and the write-gap counter evict oldest entries past 500, so a long-running process no longer grows without limit.
- **Test adaptation**: the persistence-failure injection in `tests/review-tool-lifecycle.test.js` now turns the target path into a directory instead of pre-occupying a temp name (temp names are pid + random suffix now), which keeps the test implementation-agnostic.

### Tests

- New `tests/hardening-b.test.js` (5 cases). Full suite: 1098 tests / 1097 pass / 0 fail / 1 skipped.

## 2026-11-26 · v0.5.1 (P3 group A: data correctness)

### Fixed (P3 group A: data correctness)

- **No more cross-midnight date skew**: one write now takes "which day file" and "what timestamp" from a single instant (previously two independent clock reads; a 23:59:59 write could land in yesterday's file stamped 00:00).
- **CRLF files are no longer permanently read-only**: `\r\n` is normalised on read, so a memory file rewritten with CRLF by a Windows editor or sync tool no longer makes every `replace` fail the drift guard.
- **Drift backups keep the newest 5 only**: `<file>.bak.<timestamp>` used to be written on every drift with no cleanup; older backups are now pruned.
- **Per-file soft cap** (`maxEntriesPerFile`, default 2000): writes still succeed past it, but the result carries a hint suggesting `archive` — **no old entry is ever deleted automatically**.
- **Ranking index cache key covers the whole corpus**: it used to be "entry count + total chars + first/last snippet", so two corpora differing only in the middle collided and scored against the wrong index; it is now a 32-bit hash over the full text.
- **Stable head-tag order**: `replace` restores `[branch:…]` / `[dsh-only]` / `[summary:…]` in a fixed order instead of whatever the write path produced.
- **`engines.dsh` pinned to `>=0.2.2-rc.5`** (marketplace requirement): only 0.2.2-rc.5 is verified, so older hosts refuse to install instead of running against unknown API differences.

### Tests

- New `tests/store-hardening-a.test.js` (7 cases: injected-clock midnight consistency, CRLF round-trip, backup retention, soft-cap hint, index cache key, head-tag order); `tests/package-manifest.test.js` now asserts `engines.dsh`. Full suite: 1093 tests / 1092 pass / 0 fail / 1 skipped.

## 2026-11-26 · v0.5.0 (security audit and hardening rounds 1-4)

### Added

- **Progressive disclosure v2 (#66 block A)**: `memory`'s `summary` parameter now covers the memory / user / key tracks (log tracks ignore it); summary sanitising and the 120-character cap live in one place; new `summaryMinChars` keeps short entries fully injected in summary mode and folds only long ones (default 0 = off, 400 recommended, ~61% measured saving); new `memory` action `retag` rewrites summary metadata only, never the body or the entry id.

### Fixed

- The `es` search provider reported "rg does not support directory search" for directory/all queries — now names the right provider and the fallback.

### Security (audit round 1)

- **Same-origin guard on every plugin HTTP route** (audit P0-1): one shared guard rejects cross-site `Origin`, cross-site `Sec-Fetch-Site`, `Origin: null` and DNS rebinding; write requests must be `application/json` (cross-site form posts stop working); requests without `Origin` require a loopback peer or a trusted `Host`. New `trustedHosts` config (empty by default) for LAN / reverse-proxy setups. Measured before: a cross-site `POST /memory-evolve/api/config` returned 200 on an older host; now 403 / 415.
- **COI runtime adapters restricted to built-in ids** (audit P0-2): custom `binary` / `args` / `testCmd` are no longer accepted (they let any caller able to edit config run arbitrary commands); custom entries in old config files are dropped on load. Only cosmetic overrides remain (enabled, name, use case, guide, model, timeout).
- advisor same-origin guard now also requires a trusted `Host` (it previously only compared Origin with Host, which DNS rebinding defeats).
- `memory-sync/global-*` endpoints now require POST (a GET could trigger a sync and a remote write).

### Fixed (audit rounds 2-4)

- **`add` / `replace` reject the entry delimiter §**: content containing it silently split one memory into two, after which the entry could never be replaced or removed as a whole (the GUI path had this check; the tool path did not).
- **`replace` keeps program metadata**: `[branch:…]` / `[dsh-only]` / `[summary:…]` are preserved when the caller does not rewrite them.
- **Suggestion queue dedups exact content only**: mutual containment used to swallow a longer, newer fact because a shorter entry contained it.
- **Project buckets normalize the cwd**: `D:\repo` vs `D:/repo/` no longer yield two memory buckets, and buckets created by older versions (raw-cwd hash) are still reused.
- **Canvas path hardening**: the deny list covers `.docker/` / `.kube/` / `.netrc` / `.npmrc` / PowerShell history; the resolved real path is checked again (symlink / junction bypass closed); Windows opens no longer go through `cmd /c start` (so `&` / `|` in a path are not shell operators) but use `explorer.exe` with an argument array.
- **fsync before rename** for memory writes: a power cut no longer leaves a 0-byte file that reads as an empty library.
- **A failing track read no longer breaks the session**: that track is skipped for the turn with one hint line instead of throwing on every step.
- **Injection sanitizing**: memory entries are flattened (newlines, leading heading markers, `System:`-style role prefixes, fake XML tags) before they enter the system prompt -- memory text can arrive from cross-site writes or community PRs and must not be able to forge structure.
- **Lock files get a hard age limit**: a stale lock whose pid was reused no longer waits forever.
- **Hot path without subprocesses**: `gitBranch()` reads `.git/HEAD` directly (invalidated by mtime) instead of `spawnSync('git')` per step; memory file reads are cached by mtime.
- **Output caps**: the sync worker gets a 120s hard timeout (kills the whole tree, reports honestly); git subprocesses cap stdout / stderr at 4MB each.

### Docs

- New `docs/不采纳的社区提案.md` (rejected-proposal log): why #72 (Jev auto-approval) is not adopted, why #66's block C keeps only the es.exe fallback chain instead of the Everything IPC + PowerShell path, and that #65 / #82 are already covered.

### Tests

- New `tests/summary-v2.test.js` (9), `tests/api-csrf.test.js` (15), `tests/coi-adapters-whitelist.test.js` (5), `tests/data-integrity.test.js` (8), `tests/snapshot-hardening.test.js` (4), `tests/perf-hardening.test.js` (4). Full suite: 1047 tests / 1046 pass / 0 fail / 1 skipped.

## 2026-11-25 · v0.4.3 (P3: COI retries keep content, session-scoped isolation)

### Fixed

- **#48 COI tasks keep their content across retries and failures**: an internal run record is created before start, so argument building, file preparation and synchronous spawn failures all take the normal failure path (callers no longer get "started" for a task that never ran); occupancy conflicts are recorded on disk as a finished failure instead of only dropping the in-memory entry and leaving a task queued forever; retries preserve images, background and completion-wake settings, already-started tasks reuse the full prompt (no wrapper stacking), and preparation failures keep the inputs needed to retry; cancel reuses the normal finish path, persisting buffered logs and sending exactly one terminal notification. On Windows, long tasks are handed to the CLI as a task file to dodge the command-line length limit, with plain-cli argument semantics unchanged.
- **#47 Prompt injections and COI access are scoped per session**: injections record their target session, and snapshot projection, duplicate checks and turn counting only affect that session (subagents advance only their own injections); COI tools, commands and HTTP entry points apply the same hierarchy filter to reads, control, references and session management, returning no private or project records when the viewer identity is missing (global stays shared); `--continue` resolves a registered session the current viewer can access, resumes with an explicit session ID and checks the occupancy lock, reusing the registered working directory; private tasks no longer auto-write shared summaries and project summaries stay in the originating workspace. **Behaviour change**: callers without `session.id` (scripts, clients hitting COI HTTP directly) must supply a session identity, and legacy injection records without a sessionId are no longer projected globally — re-inject in the target session.

### Tests

- Full suite: 1038 tests / 1037 passed / 0 failed / 1 skipped.
- New `tests/coi-start-failure.test.js` (a failed start leaves no half-started task) and `tests/coi-process-tree.test.js` (cancel kills the CLI wrapper and its children, long task passed as a file); `tests/coi.test.js` and `tests/prompts.test.js` gained session-scoping and retry cases.

## 2026-11-25 · v0.4.2 (P2: turn-tail stars, in-page dialogs, working-directory bucketing)

### Added

- **#103 opt-in per-track injection**: new `projectInjectMode` / `dailyInjectMode` settings (also two dropdowns in the memory settings panel). Values: `off` (default) / `tail:N` / `always`. The project and daily logs are still **not injected** by default — they change on every write, and each change makes the host append another runtime-context tail message, defeating prefix caching. When you need to resume interrupted long work, or a subagent needs the parent project context, that cache cost is worth paying: `tail:N` injects only the newest N entries, `always` injects everything. With `off` the rendered snapshot is byte-for-byte identical to before (pinned by a regression test). Upstream issue #103, item 1 (per-entry `[inject:off]` markers and hit-driven injection remain future work).

### Fixed

- **#86 Turn-tail bookmark stars inject again**: DSH 0.2.x moved the message action bar (Branch button included) into a separate `turn-tail` node. The plugin only looked for Branch inside the message node, so `findTailBranch()` was always null — conversation-bookmark ☆ stars and mid-turn fork hand-over silently disappeared. Stars are now placed by locating each reply's action bar via `data-turn-tail`, anchored to that turn's last assistant message; mid-turn nodes (`aria-disabled="true"`) only take over the fork and get no star; the old DOM shape keeps a compatibility path.
- **#88 Native confirm/alert replaced with in-page dialogs**: Electron / Win32 native `confirm` / `alert` (TaskDialog) do not return keyboard focus to the page after closing — `document.hasFocus()` stays false until you switch windows (upstream electron#41602 is not planned). All 27 call sites now use `confirmDialog()` / `alertDialog()` (new `src/client/dialog.tsx`: promise-based, serialized queue, Esc cancels, Enter confirms, focus restored to the previously focused element), with a static guard test that forbids `window.confirm(` / `window.alert(` from coming back.
- **#106 project / key memories bucket by working directory**: subagents, team members and pinned workspaces can run in a different directory while `session.header.cwd` still points at the owning project — every write was bucketed by the header, so project B had no memory at all. New `lib/cwd.js` (`createCwdResolver()`: explicit override > host `workingDirectory` service > header.cwd fallback) plus `MemoryStore.cwdOf()`; the project/key buckets, `[git branch]` tags and daily project labels all go through that single entry point. Pseudo agents used by the web API / review / kanban keep working unchanged (explicit cwd only). When the working directory differs from the owning project, the snapshot carries one explanatory section whose text depends only on the directory strings, so it stays stable across turns and does not break prefix caching.

### Tests

- New `tests/snapshot-inject-mode.test.js` (5 cases): byte-identical output with and without entries when off, `tail:N` keeps only the newest N in oldest→newest order, `always` injects everything, a malformed mode falls back to off, no cwd means no project injection, and the `validateRuntimePatch` accept/reject boundaries for `off` / `tail:N` / `always`.
- `tests/effective-cwd.test.js` (8 cases): resolution priority (explicit > service > header), a subagent's project write landing in the working-directory bucket, fallback to the old behaviour when no workingDirectory service exists, pseudo agents unaffected, the shadow agent never mutating the real header, `sameCwd` Windows normalization, a stable snapshot notice section, and branch tagging not crashing.
- `tests/client-dialog.test.js` (4 cases): no `window.confirm(` / `window.alert(` left in sources, every `confirmDialog(` awaited, the implementation keeps focus restore / Esc / Enter / a serialized queue / a no-DOM fallback, and the bundle contains the dialog class names without native calls.
- `tests/client-turn-tail-star.test.js` (4 cases): sources and bundle both locate via `[data-turn-tail]`, `turnOfTail` / `lastAssistantAnchor` / `enableFork(branch, anchor)` exist, mid-turn nodes are skipped, stars are idempotent and re-injected, and the old structure stays supported.


## 2026-11-25 · v0.4.1 (P1: injection stability, approval robustness)

### Fixed

- **#109** `memory:snapshot` no longer injects the session title. DSH commits titles asynchronously (1–5ms after the first user message), which is always later than the first preStep snapshot assembly — so step 2 always differed and the host appended a whole extra 6–8KB runtime-context message, once per session. Alias and session ID stay; deployments that want automatic names can opt in with `snapshotSessionName: true` and accept that one-time cost.
- **#85 / #108** Approving a skill whose name already exists in the library as a half-installed directory (no `SKILL.md`) now **merges** instead of renaming: pending-side files win on collisions, library-side data files are preserved, and the `EPERM` (Windows) / `ENOTEMPTY` (macOS) failure that left users stuck between "cannot install" and "cannot dismiss the queue item" is gone.

### Docs

- **#73** Restored the "track capability difference" note in the memory-consolidate skill (`archive` only supports memory/user/key; project/daily have no archive track) and bumped `x-version` 2 → 3 so already-installed copies actually receive it.

## 2026-11-25 · v0.4.0 (version page branches by install kind + read-only release check)

### Changed

- **The Version page now branches by install kind** instead of showing everyone a dead button: `git clone` installs keep the one-click update (developer path); marketplace / `dsh plugin add` installs explicitly show "managed by the marketplace", a copyable upgrade command, and an explanatory install-kind note instead of "auto-detection unsupported / please reinstall with `git clone`" (`lib/update.js` gains `detectInstallKind()`; the status API gains `installKind` / `pluginVersion`)
- **Read-only release check** (new `lib/release-check.js`): at most once per 24h, an anonymous `GET` for the latest GitHub release, reading only `tag_name` / `published_at` / `html_url` and comparing against the local `package.json` version; on 404 (tagged but no release) it falls back to the tags list and prefers semantic tags so date-style tags (e.g. `v26092801`) are not mistaken for newest; results are cached in `release-state.json`, and offline / rate-limited / timed-out checks silently keep the previous result — **no download, no install, no restart, no token, nothing uploaded**
- In the package install kind, the navigation red dot is now driven by that read-only check (previously only the git check drove it, so package installs were always 0)

### Fixed

- The read-only check reuses `compareVersions()` from `lib/update.js`, which expects the object returned by `parseVersion()` rather than strings — passing strings would silently compare equal; the new module wraps it in `cmpTags()` and normalises `0.3.0` / `v0.3.0`

### Docs

- Rewrote the main guide `README.md` and `README.en.md`: restructured into "what this repository is → quick start → 30-second tour (tool table) → 11 scenarios → configuration cheat sheet → FAQ → development and maintenance → release process", and covered the behaviour changes introduced by v0.2.0/v0.3.0 (ranked memory retrieval, progressive disclosure, in-place queue updates, settings moved into global Settings, style ownership, attachment name inference, Windows fixes and security notes); added CI/version/licence badges
- Added `CONTRIBUTING.md` (issue/PR process, hard requirements, commit style, code conventions), `SECURITY.md` (privilege boundary, implemented mitigations, vulnerability reporting) and `docs/README.md` (documentation index)
- Added `.github` issue templates (bug report / feature request) and a pull request template; blank issues are disabled and security reports are routed to private advisories
- `README-详细说明.md`: added a document-status note and version-sync note at the top; the "settings entry" section now describes v0.3.0's global *Settings → Memory Evolve* (Guide / Configuration / Version), and the install command points at this fork's GitHub source
- README: added "how do I know a new version exists?" (what each install kind does) and rewrote the FAQ "the check-for-updates button does nothing?" to branch by install kind

## 2026-11-24 · v0.3.0 (community fixes merged after the original author went quiet)

### Changed

This release folds in the eight community fixes that piled up after the original author stopped updating (all original authorship preserved):

- **#102** (by [@NameLess](https://github.com/NameLess)) IM file sends no longer land as `file.bin`: explicit filename > path basename > URL basename, in that order.
- **#78** In-place pending-queue updates: approve / archive / reject now drop only the affected rows — no full refetch, and no wiping of unsaved edits on other entries.
- **#79** The § separator rule moved from "a hint you read on load" to "shown at the moment you write".
- **#101** Three-level memory retrieval plus `rank` ordering (new `lib/memory-rank.js`: Chinese bigram TF-IDF + keyword coverage, so a whole-sentence question no longer always comes back empty).
- **#70** Progressive disclosure for the memory / user tracks (`auto | off | on`, default off; measured -78.9% injected characters when on).
- **#111** Plugin settings moved into DSH's global Settings page instead of occupying their own tab.
- **#60** (by [@师忠港](https://github.com/shizhonggang)) Cross-device adoption now copies file by file and leaves no half-written directory behind on failure (the `EPERM` / `EXDEV` breeding ground).
- **#56** (by [@dsh-external](https://github.com/dsh-external)) + **#89** Runtime `<style>` injections declare `data-plugin` ownership and are no longer removed on dispose — fixes "the whole page loses its CSS after a hot reload".
- Two Windows fixes ride along: timing out a git child process now uses `taskkill /T` (grandchildren used to survive as orphans that accumulated on every scheduled sync), and detached children in tests no longer flash a console window.

### Fixed

- **The whole page lost its styles after a hot reload / plugin recycle (runtime `<style>` tags carried no `data-plugin` ownership, #89, #83, #56)**: the DSH client keeps a style-ownership ledger keyed by `data-plugin` — when a plugin bundle is materialized it **claims every `<style>` on the page that has no owner**, and on reload it deletes the tags that belong to that plugin. All 11 of this plugin's runtime injections set only a private marker (`data-memory-evolve-css`, …) and no owner, so it got hurt in both directions: its own styles were claimed by whichever plugin was materialized later (that plugin's reload then wiped the page's CSS until a refresh), and this plugin's own reload deleted other plugins' orphan tags. The fix has two halves. **A. Declare ownership** — a new `src/client/style-tag.ts` (`STYLE_OWNER = 'dsh-memory-evolve'`; the owner key must equal the package name = Loader entry id), and all 11 injection points (the 10 `ctx.effect`s in `src/client/index.ts` plus `injectCanvasStyles()` in `src/client/canvas-grok/index.ts`) now call `claimStyleOwnership(tag)`, with the guard branch **re-claiming an existing tag** (repairing any tag that was claimed by mistake before this release). **B. Stop removing on dispose** — the "already injected, skip creation" guard plus a `tag.remove()` on dispose is a deadlock: the next apply skips creating, then teardown deletes the previous tag, leaving the UI styled by nothing until a refresh. Upstream PR #56 (by [@dsh-external](https://github.com/dsh-external)) is merged: inject once, register no removal (styles are document-level constants that die with the document). Self-check in the page console: `document.querySelectorAll('style:not([data-plugin])').length` should be 0.
- **Confirming or deleting one pending memory re-loaded the whole memory tab (the list flashed "loading" and unsaved edits were wiped)**: the symptom is that every approve / archive / reject click on the "pending" sub-tab reloaded the entire panel, so handling several in a row felt laggy and disjointed. Three chains stack up: (1) the pending count on the conversation-view tab label can only be refreshed by **disposing and re-registering the slot** (DSH `ui-slots`' `register()` returns nothing but a dispose function — there is no in-place label update), and re-registering unmounts and remounts `MemoryTabView`; (2) the queue state and edit drafts lived inside the component, so a remount put them back to `null` → "loading" flash → another full fetch; (3) after every successful action the client called `load()`, which re-fetched **all three endpoints** (`/api/suggestions` + `/api/pending-skills` + `/api/config`), and then `setEdits({})` / `setTargetPicks({})` wiped the text edits and track overrides the user had **not yet submitted on the other entries** (drafts were keyed by the server's 1-based index, so deleting one entry shifted every index and a stale draft always landed on the wrong row — hence the blanket clear). One click ≈ 6 HTTP requests + one full tab remount + one lost edit. The fix has two halves. **A. In-place updates** — the reports from `approveSuggestions` / `rejectSuggestions` / `archiveSuggestions` in `lib/review.js` now carry `removedIndices` (the 1-based indices that **actually left** the queue; entries that failed to write, failed to archive, or are todo entries while the todo module is off stay in the queue and are **not** listed), and the client drops exactly those rows instead of re-fetching, followed by one **silent reconcile** (re-fetching only `/api/suggestions`, without clearing the panel, flashing an empty window, or dropping drafts) — `removedIndices` reports positions as of the moment the server processed the request, so another session may have enqueued in between, and a single reconcile removes that drift; pending skills are removed by name the same way. **B. State moved to module scope** — a new `src/client/memory-queue-store.ts` holds the queue data, edit drafts, track overrides and config draft at module level (all four tabs that embed this view benefit), so a remount is now just a re-render; drafts are keyed by a stable entry key (time + track + content), which no longer shifts when entries are deleted and therefore lets us prune only the removed entries' drafts while keeping every other unsaved edit. The memory file list (`MemoryTabView`) got a per-session cache too: a remount renders from cache and only refreshes in the background once the cache is older than 10 s, so neither the file-tab row nor the entry list flashes an empty window; a failed refresh keeps the previous data instead of clearing it. **Deliberate side effect**: after a successful action the local queue counts as synced with the server (30 s freshness window), so a tab remount inside that window no longer re-fetches the list; past the window one silent refresh still happens, with the old data on screen throughout.

### Tests

- New `tests/suggestion-report.test.js` (6 cases) pins down `removedIndices`: an entry whose write failed must stay in the queue and stay out of the field (under-reporting makes the UI look unresponsive, over-reporting swallows an entry that was never written), duplicates count as consumed, reject neither invents entries for skipped or non-existent indices, archive failures are kept, and with the todo module off todo suggestions are kept while memory suggestions still process. The approve/reject case in `tests/api.test.js` gained route pass-through assertions.
- New `tests/client-queue-inplace.test.js` (8 cases) is the same **source + built bundle** static contract as `client-config-save.test.js`: the action paths must go through `applyRemovedIndices(report.removedIndices)` / `removePendingSkill(name)` and never fall back to the full reload, `setEdits({})` must not reappear, queue state must come from the module store, drafts must be read and written through `suggestionKey(entry)` (while the request body still aligns with the server's original indices), and the bundle must be rebuilt from the source.

- New `tests/style-ownership.test.js` (4 cases): a static guard — every `document.createElement('style')` must be followed by `claimStyleOwnership(tag)`, every "skip if already present" guard must re-claim ownership, the owner key must equal the `name` in `package.json`, and the built `lib/client.js` must carry one owner marker per injection point (catching a forgotten `node scripts/build.mjs`).

## 2026-11-24 · v0.2.0 (first community-maintained release)

### Changed

- **This repository is now community-maintained**: the original author `csyangwen` stopped updating on 2026-10-30, and issues have gone unanswered since November (42 open items accumulated). This repository is the fork taken over by `EscapeKarma`, and the install target is now `github:EscapeKarma/dsh-memory-evolve`; the original copyright line is retained as MIT requires, `package.json` gained author / contributors / repository / homepage / bugs / keywords, and the README plus in-client strings were updated. Behaviour is unchanged.
- **CI for the first time**: `.github/workflows/test.yml` runs the full suite on ubuntu-latest and windows-latest (Node 24, and rejects `describe/it/test.only` leaking into the suite), plus an ubuntu job that verifies `pnpm install --frozen-lockfile && node scripts/build.mjs` leaves `lib/client.js` identical to the sources — the bundle is committed, so it is easy to change `src/` and forget to rebuild.
- **Reproducible Windows development**: new `scripts/test-win.mjs` (`pnpm test:win`) injects a git identity and `init.defaultBranch=main` for the test run; without those, a machine with no `~/.gitconfig` shows 55 failures that have nothing to do with this plugin (`Author identity unknown`, `src refspec main does not match any`). New `docs/DEVELOPING-WINDOWS.md` alongside it.
- **The build no longer depends on the original author's machine**: `scripts/build.mjs` now looks for a repository-local `node_modules/esbuild` first and only falls back to `DSH_SOURCE`; `esbuild@0.28.1` is a devDependency and pnpm 11's `allowBuilds` (`pnpm-workspace.yaml`) lets its build script run — pnpm 11 exits 1 on ignored build scripts, which makes the CI build job fail for no real reason.

### Fixed

- **On a Chinese-locale system the first sync is mistaken for "the remote branch was deleted" (#75, blocking)**: `runGit()` did not pin the child process locale, so `git fetch` reports errors in the system language (`找不到远程引用`), while `lib/sync/worker.js` only matched the English `couldn't find remote ref`. A first push — where the remote branch legitimately does not exist yet — was therefore treated as "the branch was deleted" and the sync failed outright. Fix: `lib/sync/repo.js` exports `GIT_LOCALE_ENV = { LC_ALL: 'C', LANG: 'C' }` and injects it into every git child (network commands still add `GIT_TERMINAL_PROMPT=0`), and the detection regex gained a Chinese fallback that still does not match network-class errors.
- **Memories installed from npm/marketplace always report "worker produced no output" (#110, blocking)**: the worker entry `scripts/sync-worker.mjs` had no `files` declaration in `package.json`, so packaging dropped the whole directory while `lib/sync/index.js` still spawned it by relative path — `spawn` failed, stdout was empty, and the user saw only the vague "worker produced no output". Fix: `package.json` declares `files` (lib / scripts / skills / vendor / docs / cordis.patch.yml / the three READMEs), and a new `tests/package-manifest.test.js` pins "runtime resources must ship in the package"; `spawnWorker()` gained a missing-entry guard that returns a structured error telling the user to reinstall the plugin, instead of letting the caller parse empty output.
- **The whole plugin fails to load under Cordis 4 (#112, blocking)**: `lib/advisor/index.js` reached for the llm service through `ctx.root`, and since Cordis 4 accessing an undeclared `ctx` property throws, `apply()` failed entirely and the memory tab plus every tool disappeared with it. Fix: llm resolution is now a plain service-container query (`ctx.get('llm')` / `holder.get('llm')`, each access wrapped in try/catch) with a fallback chain when `root` is unavailable; new `tests/advisor-cordis4.test.js` reproduces Cordis 4 with a strict Proxy that throws on any undeclared property.
- **Running the tests wrote 4–5 built-in skills into the real skill library (#105)**: four test files applied the plugin without passing `skillDir`, so it fell through to the default `~/.agents/skills` and wrote kimi/codex/grok/hermes-cli-calling and memory-consolidate into the user's real library (overwriting edited skills of the same name). Fix: new `makeIsolatedApply()` in `tests/helpers/isolate-skills.js` injects a temporary directory whenever `skillDir` is omitted and cleans up on exit; all four files go through it, and `tests/plugin.test.js` gained a guard test asserting the real skill library is unchanged before and after assembly.
- **The canvas sensitive-path guard was entirely ineffective on Windows (security)**: the deny list in `lib/canvas.js` holds POSIX fragments such as `'/.ssh/' '/.gnupg/' '/.aws/' '/.config/' '/.git/' '/node_modules/'` tested with `path.includes(denied)`; a Windows path is `C:\Users\…\.ssh\id_rsa` and never matches — private keys, `.git/config` and `node_modules` could all be read or written through the canvas file proxy and opened via "open containing folder". Fix: new `findDeniedFragment()` normalizes separators to `/`, lowercases, appends a trailing slash and only then compares, plus a filename fallback for `.env` / `.pem` / `.key` / `.p12`; the over-broad `'/AppData/'` entry (which also blocked `%LOCALAPPDATA%\Temp`) was narrowed to five system credential directories.
- **Background commands flashed console windows on Windows (#95, PR #104 by [@idealistichacker](https://github.com/idealistichacker))**: the memory/branch query, sync git and document-search children were spawned without `windowsHide`, so a window flashed on every call. Upstream PR #104 merged with the original author's attribution preserved, plus regression test `tests/background-processes.test.js`.
- **Deleting a custom skill directory failed with 404 when spelled differently**: `lib/skills-manager.js` compared with a strict `indexOf`, so the same directory written with forward slashes, in upper case, or as a Windows short path (`RUNNER~1`) could not be removed. Fix: new `samePath()` (unified separators, case-insensitive on Windows) compares the literal value first and the `realpath` second, and a successful removal returns the path that was actually removed.

### Tests

- Full suite: **913 tests / 911 passed / 0 failed / 2 skipped** (Windows, Node 24; one skip predates this release, the other is the POSIX-shebang fake `git` script that cannot be simulated on Windows). Compared with the pre-fix baseline of 832 passing, 15 of those reds were cross-platform defects fixed here (4 canvas sensitive paths, 4 tests hardcoding POSIX separators, 3 tests assuming macOS, 2 random reds from fixed `setTimeout` waits on the advisor drain, 2 Windows-only), and the remainder were false failures from a missing git identity/default branch, now pinned by `scripts/test-win.mjs`.
- New test files: `tests/sync-git-locale.test.js`, `tests/package-manifest.test.js`, `tests/advisor-cordis4.test.js`, `tests/helpers/isolate-skills.js`, `tests/background-processes.test.js`.
- Two test-side robustness fixes: `tests/advisor-api.test.js` / `tests/advisor-optin.test.js` replace the fixed `setTimeout(20)` "wait for the advisor to settle" with polling `settle()` / `waitForRecords()` (random reds on slow machines; the product's fire-and-forget behaviour is untouched), and the provider assertions in `tests/search-docs.test.js` became "a subsequence of the configured list" so a CI runner without `rg` installed no longer fails them.

## 2026-11-04

### Fixed

- Hide console windows for background memory/branch queries, sync Git commands and document search on Windows (#95). Explicit file and external-interface opening behavior is unchanged.

> (merged from upstream PR #98, by @534056668)

### Fixed

- **Four modules (five read sites) still read the removed `Session.events`: skill patching is permanently refused, image forwarding and "last activity" fail silently (issues #90 / #61 / #62, same root as #38 / #49)**: since DSH 0.1.2-alpha.4 the `Session` no longer exposes a `.events` array (use `ownEvents()` / `snapshotEvents()` / `eventAt()`); #38 adapted `lib/review.js` only and #49 `lib/advisor/*` only, leaving five read sites behind — all of them in the shape "when unreadable, degrade or refuse silently", so nothing throws and only the feature is missing:

  | Site | User-visible effect |
  |---|---|
  | `lib/skills.js` `hasReadSkill()` | `skill_manage action=patch` **always** answers "you must read skill X first", while `create`/`read`/`list` work — it looks like a permission problem (issue #90; #61 reports another path through the same site) |
  | `lib/notify.js` `resolveSessionImage()` | `de_channel_send` / `de_notify` with `sessionImage: true` / `attachmentId` report "cannot read this session's events" |
  | `lib/notify.js` `querySessionImages()` | `de_session_images` finds no images at all (one of the symptoms in issue #62) |
  | `lib/coi/attachments.js` `findImageRef()` | returns `null`; the caller skips silently |
  | `lib/session-orch.js` `#lastActiveAt()` | the session list's "last activity" is always empty (issue #62) |

  Fix: `session.ownEvents?.() ?? session.events` — new hosts go through `ownEvents()`, old hosts fall back to `.events`, both behave identically and nothing throws. **Do not add `?? []` along the way**: the guard at all five sites is `if (!Array.isArray(events))`, which distinguishes "unreadable (the session is not in this process)" from "readable but empty"; `?? []` short-circuits the former into the latter — measured: `tests/notify.test.js` immediately goes red in 2 cases (the honest-degradation assertions turn into "this session has no images").

### Tests

- New `tests/session-own-events.test.js` (3 cases): (1) `hasReadSkill()` must be `true` for a session carrying only `ownEvents()` (otherwise issue #90 returns), falls back to `.events` when `ownEvents` is absent, and conservatively returns `false` when neither exists; (2) `resolveSessionImage()` reads this session's images through the `ownEvents()` shape; (3) "cannot read the session's events" and "readable but no images" must give different answers (this pins the `?? []` trap above).
- Related suites all green: `skills` 13, `skills-manager` 18, `notify` 42, `notify-web` 4, `coi-attachments` 12, `session-orch` 18, `broadcast-image` 19, `plugin` 35.
## 2026-11-01

### Fixes

- **`de_notify` / `de_channel_send` attachment file names lost: everything showed up as `file.bin` in IM**: the tool schema promised path/url attachments get their `fileName` auto-inferred, but the send kernels (`lib/notify.js`) passed raw attachment objects straight to the channel's `entry.sendMedia` — channels read `path`/`url` themselves, yet nobody ever extracted the display name from the path; without a `fileName` the channel falls back to the placeholder `file.bin` (observed: sending `Cloudreve-Music-Player-0.2.80-x64-setup.exe`, the user's Feishu showed `file.bin` — content intact, name destroyed). Fix lives in the kernel as a single source: `withInferredFileName()` — explicit `fileName` > path basename (both `\` and `/` separators, so Windows paths work too) > url pathname basename (query string stripped); base64 stays untouched (the kernel never invents names, channel fallback semantics unchanged). Both send kernels wired in; the web channel is unaffected (its image attachments have their own `resolveAttachments` naming).

### Tests

- `tests/notify.test.js`: +8 cases — ① path without fileName → basename inferred (incl. CJK file names); ② url → pathname basename with query stripped; ③ explicit fileName wins over path; ④ base64 without fileName passes through untouched; ⑤ Windows backslash paths resolve on both separators; ⑥ `de_notify` attachments share the same inference (single source across kernels); ⑦ content-as-caption merge coexists with fileName inference; ⑧ malformed url does not crash and leaves fileName absent. Mutation check: removing either wiring point turns 5 tests red; restoring them keeps `notify.test.js` at 50/50.

## 2026-10-30

### Fixed

- **"Wide conversation area" and "Wide message bubble" did nothing at all on DSH 0.2.x — a CSS variable shadowed by a descendant declaration, plus a bubble anchor the host removed (issue #99)**: the switches flip, `html[data-dsh-ui-wide-chat]` is set, localStorage is written — and **the width never changes**, toggling off and on again included. The JS side only toggles an attribute; all width comes from CSS, and neither rule matched.
  - **Root cause 1 (wide conversation)**: in 0.2.x the declaration of `--dsh-chat-content-width` **moved down one level**. 0.1.x declared it on the ConversationRoot element (`.root`, carrying `[data-phase]`), which is what the old rule targeted. 0.2.x declares it on `.body` — `--dsh-chat-content-width: var(--dsh-chat-user-width, clamp(680px, calc(var(--dsh-conversation-column-width,0px) * .64), 920px))` — and `.body` is exactly the element carrying `[data-conversation-content]`. Custom properties resolve by the **nearest declaration**, so a value set on the outer `[data-phase]` is fully shadowed by the descendant's own declaration. This is **not a specificity problem** (`!important` on the outer element is equally useless; the inner declaration is always nearer). Fix: declare on both anchors (`[data-phase]` for 0.1.x compatibility plus `[data-conversation-content]` for the 0.2.x declaration site) and use `100%` — 0.2.x falls back to a 920px clamp ceiling, so 95% on a wide viewport adds only ~25px and still reads as "no change"; 100% fills the available column and lifts that ceiling.
  - **Root cause 2 (wide bubble)**: the old anchor `[data-time-hover-root]` was a 0.1.x MessageItem attribute, removed in 0.2.x (`querySelectorAll` count 0; no MessageItem match in the host source either). The user row now carries only `[data-pending-steering]` and `[data-submission-echo]` — the latter exists only while a submission is in flight and cannot serve as a stable anchor. The real cap lives on a CSS Modules class: `.userStack { max-width: min(calc(var(--dsh-chat-content-width, 748px) * .702), 82%) }`. Fix: target `[class*="_userStack"]` (the hash prefix changes per build, the `_userStack` suffix does not; that suffix appears only at its definition and in the class map across the whole `@deepseek-ai/*` package, so nothing else is hit), scoped under `[data-conversation-content]`; value 80% → 92%.
  - **Mobile shares the same breakage**: the two rules in section 10 of `mobile.css` (full-width conversation, full-width bubble) used the same anchors and broke together; both now use the dual anchor and `_userStack`.
  - **Tests**: new `tests/wide-chat-anchors.test.js` (5 cases) asserts against the CSS source text — the anchor must be the variable's **declaration site**, `[data-time-hover-root]` must not reappear, the value must be 100%, and `_userStack` must be scoped under `[data-conversation-content]`. This class of failure **turns no runtime test red** (the attribute is set, the switch is stored, nothing throws), so only static assertions can pin it. Verified against the HEAD CSS: all 5 go red (not a false green).
  - **Measured** (DSH 0.2.1-rc.3, 1256×808 and 1920 viewports): conversation column 680 → **905px** at 1256, 920 → **1569px** at 1920; user bubble `max-width` 82% → **92%**; switching off returns to 680px / `min(477.36px,82%)` with no horizontal overflow (`scrollWidth == clientWidth`). Source: `ConversationRoot.module.css` and `MessageItem.module.css` in `@deepseek-ai/dsh-client-ui-chat`.
## 2026-10-25


### Added

- **Progressive disclosure for the global tracks (`memory` / `user`), plus two config-panel switches (both default `off`, so behaviour is unchanged)**: `keyProgressiveDisclosure` covered the key track only, while **the biggest injection by far is the global `MEMORY.md`** — measured on this machine: 486 entries / 518 KB, and of a 260,744-character snapshot 257,110 characters (98.6%) come from the memory section and 2,726 from the user section. New `memoryProgressiveDisclosure` / `userProgressiveDisclosure` (`auto` / `off` / `on`, shaped like the key-track switch and independent of each other): when `on` (or `auto` misses the thresholds) both global tracks inject `- [date] [shortId] summary` instead, and the model loads the body with `memory action=expand+id` — measured on the same data, 260,744 → **55,130 characters (78.9% saved)**. The `auto` thresholds are **≤ 20 entries and ≤ 8000 characters total** (the key track's 3 / 1500 were chosen for the small "key facts" set; reusing them would classify every realistic global track as summary, hence separate thresholds); `off` keeps the historical behaviour byte-for-byte (it still strips `[id:…]` / `[summary:…]` and injects everything), so the default configuration injects exactly what it did before. The short id is the entry's identity, falling back to a `legacyIdFor()` derivation when absent (deterministic, independent of `syncEnabled`); the date comes from the entry's `[YYYY-MM-DD]` prefix and the field is omitted when there is none. New injection heads `snap.memorySummaryHead` / `snap.userSummaryHead` (zh + en) state "use `memory action=expand+id` to load full text" — without that sentence in summary mode the model takes the summaries for the whole memory.
- **`expand` extended from the key track to `memory` / `user`**: summary injection without a way to fetch the body would be a pure loss, so the memory tool's `expand` now accepts those targets too (it used to answer "expand supports target=key only"). Id resolution follows the same rule as the key track — `[id:xxxx]` first, `legacyIdFor()` when absent — and a hit returns **the body with `[id:…]` and `[summary:…]` stripped** (program metadata never reaches the context, exactly as on the key track); a miss reports "No entry with id={id} found". The strings `msg.expandKeyOnly` / `msg.expandNotFound` are reworded for the three tracks.
- **Two new dropdowns in the config panel (`memory` / `user` track progressive disclosure)**: `src/client/MemoryQueueView.tsx` adds both fields to the runtime-config panel, `src/client/index.ts` carries the zh/en labels and hints (naming the thresholds and the measured saving; the user track notes "entries are short, the saving is small, usually keep it off"), and saving posts them to `/api/config` alongside `keyProgressiveDisclosure`. On the host side `RUNTIME_KEYS` and `validateRuntimePatch` accept the two keys (an invalid value reports "must be \"auto\" / \"off\" / \"on\"").

### Tests

- `tests/progressive-disclosure.test.js` gains 4 cases (driven through the same `renderSnapshot`): (1) global tracks `off` (default) inject everything, emit no summary line, and render identically twice; (2) `on` emits `- [date] [shortId] summary`, never leaks the body, and `expand` fetches the full text by id with the metadata stripped; (3) `auto` honours both thresholds (small data stays full; over either threshold it falls back to summary, with the thresholds shrinkable so a small fixture can exercise both branches); (4) the two switches are independent and invalid values are rejected by `validateRuntimePatch`.
- `tests/client-config-save.test.js` adds `memoryProgressiveDisclosure` / `userProgressiveDisclosure` to its panel-key table (the case asserts that the keys the panel saves equal the writable subset of the host `RUNTIME_KEYS`; missing one goes red — a new switch that is not wired through silently drops the setting on save).


### Improved

- **`memory list`'s `filter` becomes a three-tier retrieval semantics, plus a new `rank` parameter (fixes "whole-question queries always return nothing")**: the old implementation was "**whole-string** case-insensitive substring → time ascending → limit", with two structural flaws: (1) it accepted only **one** substring, so a Chinese question in plain prose (no spaces) almost never matched — on this machine 12 labelled queries measured **hit@3 = 0/12 for whole questions**, and under summary-mode injection that entry point is exactly how the model reaches an entry (`expand` needs an id); (2) no relevance ordering at all, so a common term drowns the result (`filter=ST` matched 171/489 entries, the first hit being an unrelated entry that merely contains the English letters "ST"). The new semantics, in priority order: **whole-string substring (old semantics, hit set unchanged entry-by-entry) → multi-word OR (whitespace-separated) → lexical relevance recall (whole-question fallback, at most 20 candidates)**; with `rank: true` the hit set is additionally sorted by relevance (Chinese **character-bigram** TF-IDF cosine + keyword-coverage bonus + newest-first tie-break), and the result reports `matched` (hits before truncation) and `filterMode`, with an explicit note in `message` when `limit` truncates. Implemented in the new module `lib/memory-rank.js` (zero dependencies, no imports, sparse index: shared vocabulary + per-entry ascending `Int32Array`/`Float32Array`); `lib/store.js`'s `query()` and the archive track's list branch now **share one entry point** (previously each carried its own substring filter — this repo has already had two incidents from exactly that fork). Two details were forced by measurement: (1) **the entry's leading bracketed tokens must be stripped before scoring** (date/`[id]`/`[branch]`/`[dsh-only]`/`[summary]`/`[git]`) — if the digits inside the date take part in scoring, two otherwise identical entries differing only by date get different scores, so the newest-first tie-break can never fire (found by measurement); (2) **with `rank: true` the `recent` reversal must yield**, otherwise the ranking is flipped. Compatibility: without `rank`, the old **whole-string hit set** is unchanged entry-by-entry (existing callers passing a spaced phrase that really is present are unaffected); only queries that used to return nothing take the new fallback. An empty or whitespace-only `filter` now means "no filtering" (the old code matched the whitespace string itself and returned nothing). **No vector search**: on this machine the local `nomic-embed-text` scores only 2/12 hit@3 on Chinese, below this module's 4/12, and would add a resident Ollama dependency. Measured on the real 489-entry memory: whole-question P@3 0/12 → **4/12** (P@1 2/12, MRR 0.257); with a keyword and `rank:true` P@1 5/12 → **7/12**, P@3 6/12 → **8/12**, MRR 0.465 → **0.642**; the first query over 489 entries (including index build) is < 50 ms and a cached one < 20 ms; the index is sparse typed arrays: about **3.1 MB of steady-state heap (after GC)** for the global track, with a transient peak of ~9.1 MB while the index is being built (an equivalent `Map<token, weight>` would be 34.6 MB — do not switch back).

### Tests

- Added `tests/memory-search-rank.test.js` (12 cases). Key design: the corpus is **inlined** in the test (it does not depend on `~/.dsh/memories`, nor on a hidden drifting corpus), and "without `rank` the new implementation matches the old `includes` entry-by-entry" acts as the **rollback safety net** — if anyone reverts the semantics, that case goes red first. Coverage: tokenization (Chinese bigrams / ASCII words), single keyword identical to the old semantics, no degradation when the whole string does match, multi-word OR only when the whole string misses and whitespace is present, Chinese whole questions going through lexical recall (with the 20-candidate cap), relevance ordering with tie-break (newest first) and determinism, `recent` not reversing under `rank:true`, program metadata (`[id:…]`) excluded from scoring, performance/caching at 489 entries, and the tool layer (multi-word fallback; `rank` + `limit` surfacing `filterMode`/`matched` and the truncation note; the existing "no match" message preserved). Verified: reverting `lib/store.js` to the old substring-only path makes **4 of the 12 cases fail** (exactly the store-level and tool-level ones).

## 2026-09-29

### Fixed

- **The delimiter constraint on memory writes was rejection-only, with no advance notice — the model had to hit the error once to learn it**: `§` is the memory file's entry delimiter (`ENTRY_DELIMITER = '\n§\n'` in `lib/store.js`), and carrying it in a body **silently splits one entry into two** on the next parse, so `add` / `replace` / archive rewrites all reject it outright. The rejection is correct; the problem is that **the constraint only lived inside the error message**: the model could not see it at the moment it decided what to write, so the only way to learn was to write, get rejected, and rewrite (observed locally: two rejections in one session, the second caused by explaining the rule with the character itself in the body). Fix: move the constraint to the **three places visible at write time** — (1) the `param.content` description (zh/en) now states that the character is forbidden, that carrying it fails the whole call, and that sections should be cited as "section N.N", plus an explicit note not to put the character into the body even when explaining the rule; (2) `param.entries` carries the same constraint (the end-of-turn batch write is the main path); (3) the snapshot's end-of-turn write guidance `snap.batchWriteDuty` and `snap.keyDuty` each gain a "self-check before writing" clause (that is the moment the model plans what to write). The rejection message (`msg.sectionContainsDelimiter`) also changed from "you cannot" to "you cannot + here is how" (remove the character and retry; cite sections as "section N.N"). Pure wording increment, zero behavioural change; the new `tests/separator-disclosure.test.js` locks "visible before writing" in as a contract (with an injection-must-go-red negative self-test).

## 2026-09-28

### Fixed

- **Under session format v4 a plugin-injected message fails the recipient's whole turn (issue #68, blocking)**: since DSH 0.1.7-rc.2 session persistence uses format v4, where every message's `source.kind` must be self-reported by its producer (canonical form `plugin:<package>`, validated in the message-sources module of `@deepseek-ai/dsh-session-format-v3-to-v4` and by the same rule on the persistence side); the v3-era spelling — a bare `kind: 'plugin'` plus a sibling `plugin` field — is **explicitly rejected**: `format v4 message requires a producer-owned source kind`. Four injection sites still used the old spelling: session broadcast / COI notification (`deliver()` in `lib/coi/index.js`), COI task status notification (`#deliver()` in `lib/coi/scheduler.js`), the write-conflict warning (`userMessage()` in `lib/coi/ws-coord.js`) and the workspace-activity notice board (same file). The error surfaces when the **recipient session adopts the event**, so the symptom is "the turn in which the injection lands fails outright" rather than the injection call itself failing; and because the notice board needs two or more active sessions while write conflicts and COI notifications are event-driven, it presents as "restart fixes it, then it comes back" — restarting only clears the notice-board baseline and throttling state, it is not a fix. Fix: a new `lib/coi/source.js` exports the single constant `PLUGIN_SOURCE_KIND = 'plugin:dsh-memory-evolve'` (matching the host's `producerKind()` mapping for unknown producers), and all four sites use it with the `plugin` field dropped. No reader-side change is needed: `advisor` uses its own `kind: 'advisor'`, and `lastTurnWasMessage()` in `review.js` tests `undefined || 'user'`, so the new kind keeps its meaning.
- **Entries carrying `[summary:…]` could not be deleted, edited, or archived from the memory tab, and the archive page could neither promote them back nor delete them (issue #59)**: the root cause is that **the display layer stripped program metadata while the matching layer did not follow** — `buildMemoryFiles()` strips `[summary:…]` (progressive disclosure, introduced 2026-08-17) and `[id:…]` (introduced 2026-08-11) before handing rows to the browser, and `MemoryTabView` sends that display text back as `raw`; meanwhile `findExactIndex()` was immune only to `[id:…]`, `peekExact()` compared with a strict `includes()`, the archive-side `ArchiveStore.removeExact()` compared with a strict `entries.indexOf()` (**not even immune to `[id:…]`** — every archived entry that received an identity once Git sync was enabled was undeletable), and the `includes` substring in `promoteArchived()` was cut in half by the `[summary:…]` sitting in the middle. This is the second occurrence of the same class of bug (the first was `[id:…]`), and the conclusion is recorded in the code: **every time the display layer strips a new kind of metadata, the matching layer must be extended with it**. Fix: `lib/store.js` gains and exports `normalizeForMatch(entry) = stripEntrySummary(stripEntryId(entry))`; `findExactIndex()` uses it and gains a `{ first }` option (the main track still refuses ambiguity and rejects conservatively; archives may hold duplicate entries, so the first hit wins); `peekExact()` now goes through `findExactIndex` and **returns the on-disk original** (so the archive's write-then-remove flow keeps `[id:…]` / `[summary:…]`, and promoting back into the main track loses no metadata); both `ArchiveStore.remove()` and `removeExact()` normalize on both sides; and in `promoteArchived()` the `hits` filter and the subsequent `archive.remove()` **must share one basis** — fixing `hits` alone leaves the promoted entry stuck in the archive, so the same content lives in both the main track and the archive with no error reported anywhere.
- **`runGit()`'s 30 s network timeout never actually took effect — the timeout killed only the direct child process, so the Promise could stay unsettled forever (issue #69, blocking)**: `git ls-remote` / `git fetch` spawn `git-remote-https` in turn, which **inherits and holds** the stdout/stderr pipe write ends; Node fires `'close'` only once every stdio handle is closed, and `resolve()` was attached to `'close'` alone — so although the timeout callback killed `git`, `'close'` never fired and the Promise hung. Measured (with a local TCP black hole, which is more deterministic than an unroutable address): before the fix the Promise had still not settled after 120 seconds; after the fix it returns at **30022 ms with `{ok:false, code:null}`** and a timeout note appended to stderr. The impact is more than one stuck call: sync runs on a systemd user timer, so a single hang leaves the caller permanently without a failure reason, and `node --test` over `tests/sync-*.test.js` hangs as a whole. The fix does three things together: (1) `settle()` settles once — timeout / error / close, whichever arrives first wins and later ones are dropped, otherwise a timeout failure would be overturned into a success by a late `close`; (2) the timeout **resolves a failure result itself** instead of waiting for `close`; (3) once settled, `killGitTree()` cleans up as far as it can — a `detached` process group plus `kill(-pid)` to take the grandchild with it (Windows has no process-group signal, so it falls back to `child.kill()`), and both pipes are destroyed so `'close'` can fire. The order matters: **settle first, clean up second** — reversed, the `'close'` triggered by destroying the pipes resolves ahead of the timeout result and reports a false success. `NETWORK_TIMEOUT_MS` / `LOCAL_TIMEOUT_MS` are now exported so the regression test can advance fake timers by the real thresholds instead of keeping a second copy that drifts from the implementation.
- **Built-in skill sync: the `skillDir` sentinel lands explicitly, and neither success nor failure is silent any more (issue #67)**: the "second layer" the issue reports — `config.skillDir` defaulting to `null` and reaching `syncBuiltinSkills()` unresolved, which then throws a TypeError — **does not reproduce**: `resolveConfig()` has carried `config.skillDir = resolve(config.skillDir ?? join(homedir(), '.agents', 'skills'))` since the very first commit, and `apply()` runs `resolveConfig()` before `installCoi()`, so the call site only ever receives a string (`resolveConfig({}).skillDir` measures as `C:\Users\…\.agents\skills`, and this machine's `~/.agents/skills` holds all five built-in skills, with `memory-consolidate` landing exactly when the plugin started). What does hold is layer one from #58: the call site sits inside `installCoi()`, which `coiEnabled` (default `false`) gates — **under the default configuration the built-in skills never sync** — and that layer is fixed by `e73a28e` in this same batch (see the next item). What this change fixes are the three parts of #67 still worth fixing: (1) the call site falls back explicitly with `config.skillDir ?? DEFAULT_SKILL_DIR` (a new exported constant whose value a test pins to `resolveConfig()`'s own resolution), while `syncBuiltinSkills()` throws a **readable** error for a non-string argument (naming the parameter and pointing at `resolveConfig()` or `DEFAULT_SKILL_DIR`) instead of passing Node's `The "path" argument must be of type string` upwards; (2) every sync now logs one visible line (target directory, total, number updated), `action: 'missing'` (a built-in skill absent from the package — a packaging defect) gets its own warning, and the catch prints a full stack — previously the success path logged only when something changed and the failure path emitted a single warning, so "the skills never installed" could only be discovered by inspecting the skill directory's mtimes; (3) **a Windows-only defect on the same path is fixed along the way**: `skillVersion()` matched `^---\n`, i.e. LF only, while on Windows `core.autocrlf=true` checks SKILL.md out as CRLF — both source and target parsed as 0, the version gate degenerated into "always equal", and **x-version upgrades silently stopped working on Windows** (the first install still copied because the target did not exist, so only the "upgrades do nothing" half was visible; the five skills in this machine's `~/.agents/skills` arrived exactly that way). Matching `^---\r?\n…` makes CRLF and LF parse identically. The related `normalizeSkillText()` likewise mistook existing CRLF frontmatter for none and stacked a second header on top; it now compares boundary lines with `trim()` and does not rewrite the user's line endings.
- **Built-in skill sync was switched off along with COI dispatch: under the default configuration the built-in skills never install (issue #58)**: `syncBuiltinSkills()` used to be called inside `installCoi()`, which `coiEnabled` gates (default `false` — this plugin's job is memory/todos/skills, dispatch is an on-demand add-on), so `memory-consolidate` and the four kimi/codex/grok/hermes CLI guides **never reached the skill library under the default configuration**; and because the call site wrapped everything in a try/catch that emitted a single warning, not even "it never ran" left a trace (the same accident as §7.5 broadcast, where an independent submodule could not be detached from COI). Fix: the sync moves to the plugin's main assembly (`apply()` in `lib/index.js`, step 6.5) and its implementation becomes `syncBuiltinSkillsIfEnabled(config, pluginSkillsDir?)` in `lib/coi/skills-sync.js` — **the decision reads only `coiSyncSkills`; `coiEnabled` no longer appears in the code**; `PLUGIN_SKILLS_DIR` moves with it and is exported (so a test can assert the source really lives inside the package), the call inside `installCoi()` and the module-level constant are removed, and that module now needs `normalizeSkillText` only for writing adapter guides. `coiSyncSkills` consequently means exactly "sync the built-in skills into the skill library at startup", independent of the dispatch switch.
- **The end-of-turn key suggestion never named a tool (issue #58, second item)**: `snap.keyDuty` / `snap.subagentKeyTail` said only "additionally submit one suggestion to target=key", while `memory_suggest`'s target whitelist is `['memory','user','todo-life','todo-work','todo-project','todo-daily']` (`lib/review.js`) and **excludes key** — taking the wording literally makes the model pick a tool that answers "target=key is not supported", and every turn ending trips over it. The channel that feeds the pending-confirmation queue is the memory tool's `add` (it shares `enqueueSuggestion` with `memory_suggest`). Both strings now read "additionally use the memory tool action=add to submit one suggestion to target=key (it enters the pending-confirmation queue and is written and injected after user confirmation)", with the Chinese and English kept in sync.

- **DSH 0.2.0-rc.1 adaptation: the settings read API and its commit event were renamed (silent degradation, no error)**. Before upgrading, the new `packages/extensions/tool-cordis/src/api-catalog.ts` was compared mechanically with the old one (0.1.5-rc.2 → 0.2.0-rc.1), which surfaced two breaking changes: ① `ctx.settings.get(ns)` was **removed** (the new service exposes `describe(options?)`, returning `SettingsDescriptor[]` with one `{ ns, value, schema, revision, … }` per namespace to be looked up by `ns`; `register`/`installSection` were removed as well); ② the commit event `settings/updated(ns, next, prev, source)` was **renamed** to `settings/document-updated(ns, revision)`. Four plugin sites depend on them: host-side locale resolution (`lib/i18n.js`), the `de_models` provider catalogue (`lib/models.js`), provider resolution by model name in session orchestration (`lib/session-orch.js`), and the language-switch listener in `apply()` (`lib/index.js`). The old code does not throw on the new host — a missing `settings.get` is filtered by a `typeof` guard and an unknown event name simply never fires — so the symptoms are "the language setting only applies after a restart", "the provider catalogue cannot read configuration (empty table)", and "an explicitly passed model cannot be resolved to a provider": the hardest kind of silent degradation to diagnose. New `lib/settings-compat.js` centralizes the read: the legacy host goes through `get()`, the new host builds a table from one `describe()` call and looks up `ns` (`makeSettingsReader` keeps the quadratic "one describe per provider" cost away), every miss returns `undefined` and is treated as unconfigured, and nothing ever throws. The listener subscribes to both event names (`SETTINGS_CHANGE_EVENTS`), so either host follows live switches. A throwing `ctx.get` is swallowed too — reading a service must not take `apply()` down with it.
- **Same-class audit (checked in this pass, no change needed)**: all 91 services, 81 events, and 9 inherited `ctx` API groups were compared item by item — the method sets of the services this plugin uses (`tools`/`agents`/`sessions`/`sessionPersistence`/`sessionTitle`/`skills`/`llm`/`webServer`/`workspaceRegistry`/`commands`/`systemPrompt`/`fs`/`approval`/`attachments`) lost **nothing**; the removed `agent/session-start` and `settings/updated` events and the removed `codeRuntime`/`e2b`/`ctx.hmr` plugins are unused here; session format `SESSION_FORMAT_VERSION` moving 3 → 4 is migrated by the host as a new generation file (`session.v4.jsonl.zstd` published alongside, the v3 original retained), so id-anchored bookmarks are unaffected; and the client module-loading contract (`window.__ModuleLoader__.load({id, factory})`), the static module table (react / react-dom / `@deepseek-ai/dsh-client-ui-primitives`), `ctx.slots.inject/register`, and the client `locale.bind/register` API are all unchanged. `agent/created` only widened its return type to `undefined | Promise<undefined>`, which the plugin's synchronous listener satisfies.
- **Provider catalogue read fallback**: `de_models` and session orchestration called `ctx.settings.get(...)` directly (`lib/models.js` / `lib/session-orch.js`), which throws `TypeError` on the new host; both now go through the compatibility layer while keeping the previous "unreadable means unconfigured" semantics — only the read channel changes, not the table or provider resolution behaviour.
- **Client-side crash fix #1: ui-primitives icon exports were renamed (the old names are deleted, not aliases)**. DSH 0.2.0-rc.1 moved icon exports from a **size suffix** to a **weight suffix**: old `IconWarningOutline16` / `IconChevronDownOutline14` / `IconFolderClose16` / `IconLoadingOutline16`, new `IconWarningOutlineRegular` / `IconChevronDownOutlineRegular` / `IconFolderCloseRegular` / `IconLoadingOutlineRegular` (plus `…Medium` for a 1.3px stroke and `…Artwork` for a single shape). The old names have **zero hits** in the new host — they are gone, not aliased — so `import { IconWarningOutline16 }` yields `undefined`, React immediately throws "Element type is invalid" when rendering an `undefined` component, and **the whole Skills tab and Canvas tab UI collapse**. Nothing catches this locally: it only appears after the upgrade, with no host-side log line. New `src/client/ui-icons.ts` resolves each icon through `resolveIcon(modernName, legacyName)` across four tiers — `…Regular` → legacy `…16`/`…14` → `…Medium` → a null-rendering fallback — so one bundle serves both hosts; `SkillsBrowser.tsx` (12 icons) and `CanvasView.tsx` (2 icons) import from it, and no file under `src/client` touches `@deepseek-ai/dsh-client-ui-primitives` directly any more. The new `…Regular` and the old `…16` share a 16×16 viewBox and a default `size=16`, so the rendering is unchanged.
- **Client-side crash fix #2: the session-switch entry `sessions.open` was removed**. The legacy host's `ctx.sessions.open(id)` (`ClientSessions.open`, `packages/api/session-controller/src/client/sessions/service.ts:270` in 0.1.5-rc.2) no longer exists in 0.2.0 (that file keeps only the internal `waitForOpen`/`attachOpening`); the official path is now `ctx.uiWorkspace.openSession(id)` (the same migration DSH's own `ui-chat/src/client/apply.ts` made). The old call compiles, loads, and fails **only when a user clicks "jump to session"**, with `TypeError: ctx.sessions.open is not a function` (the in-app notification bell and the Canvas footer jump button). New `openSessionCompat(ctx, id)` in `src/client/client-compat.ts` prefers the legacy `sessions.open` (identical behaviour on the old host), falls back to `uiWorkspace.openSession` on 0.2.0, and returns `false` when neither exists; both call sites in `src/client/index.ts` go through it, and a throwing `ctx.get` is swallowed.

### Changed

- **The built-in skill `memory-consolidate` goes to `x-version: 2` (the third item of external PR #58, taken verbatim)**: it adds four field-tested boundaries — (1) **write operations on one track run serially** (the same `.md` is read-modify-write, so interleaving overwrites each other and trips the drift guard; finish one cluster before touching the next); (2) **`replace` rewrites the entire entry**: `content` must carry the full new text, because passing only an increment or a new sentence **silently swallows** the remaining paragraphs (measured 2026-09-16: correcting one multi-paragraph memory by writing only the new sentence lost every other paragraph, recovered only from the memories repository's git backup; read the original in full with `list`, or `expand` on the key track, first); (3) **submit key suggestions with the memory tool's `add` (`target=key`), never with `memory_suggest`** (whose target whitelist excludes key and answers "target=key is not supported"); (4) a new "4. Failure handling (exception fallback)" section — the escape route when the drift guard refuses a write with "cannot be parsed round-trip" (back up first, normalise with the plugin's own `lib/store.js` via `serializeEntries(parseEntries(text))` while checking the round-trip entry count is unchanged, then return to the tool flow), plus "judge entry adhesion only by `parseEntries(text).length`" (counting `\n§\n` with a regex gives false positives when an entry body quotes the delimiter literally). The skill text comes from `d78043d` in PR #58 and is byte-identical to that commit. **Note that this item only installs from this version onward** — before it, `skillVersion()` parsed 0 under a CRLF checkout and the version gate degenerated into "always equal", so x-version upgrades failed silently on Windows (see above).

### Tests

- New `tests/injection-source-kind.test.js` (4 cases): (1) a replica of the host's v4 admission rule with a **premise self-check** — the rule must reject the retired spelling and accept the canonical one, otherwise the assertions below are false-green; (2) the shape of `PLUGIN_SOURCE_KIND` and its admission; (3) a scan asserting no retired spelling remains under `lib/`; (4) a scan asserting all four injection sites reference that one constant (so a future injection site cannot hand-write its own kind). Behavioural evidence lives in existing cases: `tests/coi.test.js` (session broadcast / room dynamics / COI completion notice) and `tests/ws-coord.test.js` (write-conflict `additionalContexts` / notice board) assert on the real constructed message objects that `source.kind === PLUGIN_SOURCE_KIND` and `source.plugin === undefined`; the stubs built with the old spelling in `tests/plugin.test.js` and the two advisor cases were updated to match.
- New `tests/store-display-match.test.js` (12 cases). Key design point: the display text comes from the **real `buildMemoryFiles()`** — the test does not re-implement the stripping, so if the display layer ever strips a new kind of metadata these cases go red with it instead of passing green while the field stays broken. Coverage: `normalizeForMatch` strips only the head (a `[summary:…]` literal inside the body is left alone, and two entries differing only by that literal still tell apart); the four exact operations on the main track (delete, edit — timestamp and summary preserved verbatim —, branch scope, `[dsh-only]`); `peekExact` returning the on-disk original; archive-page deletion for both a summary-bearing entry and an entry carrying **only `[id:…]`** (pinned by its own case); duplicate archive entries taking the first hit; `promoteArchived` **asserting the archive file is emptied** after a successful promotion (guarding against the half-fix that repairs `hits` but not `remove`); and "multiple hits after normalization → refuse conservatively and touch nothing". Verified: reverting `normalizeForMatch` to the old `stripEntryId`-only behaviour makes 5 of the 12 cases fail.
- New `tests/sync-git-timeout.test.js` (7 cases, one of them POSIX-only): it injects a fake child process that **never emits `'close'`** (the equivalent of "a grandchild is holding the pipe") and advances `mock.timers` by the real thresholds, asserting that "nothing settles before the deadline", "at the deadline it settles with a timeout note and the command line", "a late `'close'` cannot overturn the result into a success", "both pipes are destroyed", and "the normal path and a spawn error are unaffected". So that a regression does not degenerate into a **hang** — under the old implementation the Promise never settles, and a plain `await` would leave the test process hanging instead of failing — the wait uses a real-time budget polled via `setImmediate` + `Date.now()` and raises an explicit assertion when the budget runs out. One further POSIX-only case uses a real detached child process plus a real grandchild (exactly the `git → git-remote-https` shape) to verify that `kill(-pid)` clears the whole tree; Windows has no process-group signal (and no SIGKILL semantics), so it is skipped — the guarantee on Windows is that the caller is no longer held hostage, while the grandchild may live until its own timeout. Verified: reverting the timeout callback to the old "kill only, never settle" behaviour makes 4 of the 7 cases fail, as **explicit assertion failures rather than hangs**.
- New `tests/skills-sync-default-dir.test.js` (6 cases): (1) `DEFAULT_SKILL_DIR` must match `resolveConfig({}).skillDir` and `resolveConfig({ skillDir: null }).skillDir` (one authority for the sentinel, so two definitions cannot drift), and an explicit configuration is not overridden; (2) `syncBuiltinSkills(ps, null | undefined | '')` must throw an error naming `userSkillsDir` and pointing at the right remedy, and must **not** contain Node's `The "path" argument must be of type string`; (3) a packaging guard — every entry of `BUILTIN_SKILLS` must actually exist under the package's `skills/` with frontmatter carrying name and description (turning a runtime-silent `action: 'missing'` into a red test); (4) a sync driven by the package's real content: all five land, zero `missing`, and a second run is entirely `unchanged`; (5) **an x-version upgrade must take effect under CRLF** (reverting the new regex to LF-only makes this case fail — verified); (6) `normalizeSkillText` does not stack a second frontmatter under CRLF, while missing fields and an unclosed header still raise errors.
- New `tests/skills-sync-decoupled.test.js` (8 cases): the source lives inside the package (`PLUGIN_SKILLS_DIR` points at the repository's `skills/` and all five are present); **`coiEnabled:false` does not affect the sync** (the crux of issue #58); `coiSyncSkills:false` is the only off switch (`coiEnabled:true` still does not sync, and not even the skill-library directory is created); the `skillDir` sentinel lands on `DEFAULT_SKILL_DIR` (using an **empty built-in source** so nothing is written into the real skill library; the target directory is asserted from the log line instead); a throwing sync is folded into one warning with its reason and returns null; every startup reports its result (including the most common "5 total, 0 updated"); missing sources are recorded as `missing` one by one with a warning; and a target path occupied by a file is likewise folded into a warning instead of thrown.
- `tests/plugin.test.js` gains two **assembly-level** cases (running the real `apply()`): with `coiEnabled:false` all five built-in skills must land, and with `coiSyncSkills:false` not even the skill-library directory is created. Verified: removing the main-assembly call makes the first one fail. The same file's snapshot case gains assertions for the second item: the key suggestion must name `memory 工具 action=add`, and `memory_suggest target=key` must not appear (so the wording cannot regress to leaving the tool unnamed).
- New `tests/settings-compat.test.js` (13 cases): the legacy `get()` path, the new `describe()` path, missing service / throwing `get` / throwing `describe` / non-array `describe` result / empty `ns` all yielding `undefined`, the batching semantics of `makeSettingsReader` (one `describe()` on the new host, a live `get()` per call on the legacy one), the event-name constant, and `resolveLocale` resolving `en` under both service shapes.
- One new integration case in `tests/plugin.test.js`: under both get-shaped and describe-shaped settings services, `apply()` follows a live language switch through `settings/updated` and `settings/document-updated` alike (a `document-updated('models')` must not touch the locale).
- New `tests/client-icons-compat.test.js` (5 static guards): no client source other than `ui-icons.ts` may import ui-primitives; no TSX may keep a `…16`/`…14` legacy name; legacy names inside the shim may appear only as `resolveIcon` fallback arguments; every `resolveIcon(modern, legacy)` pair must end in `Regular` and `16`/`14` respectively; and the built `lib/client.js` must carry both name sets, proving the resolution branch was not statically folded away.
- New `tests/client-compat.test.js` (6 cases): which entry `openSessionCompat` picks when `sessions.open` exists, when only `uiWorkspace.openSession` exists, when neither does, and how it degrades on an empty id or a throwing `ctx.get`; a guard that `src/client` never calls `ctx.sessions.open(...)` directly again (comments excepted); and a check that the bundle contains both `uiWorkspace` and `openSession`. The suite imports `src/client/client-compat.ts` directly (Node 22.18+ strips types natively, so no build step is needed).
- All 842 tests pass (840 existing plus the 2 new files).

---

## 2026-09-15

### Fixed

- **Memory content was being progressively corrupted into U+FFFD by the sync path (root cause, blocking)**: `MEMORY.md` and daily logs grew `�` characters (45 accumulated silently over four days in the field; 11 across four daily files on this machine) while the format pre-checks (`isCanonical`, parse→serialize round-trip) happily let them through. The root cause was the **sync read path**: `runGit()` (`lib/sync/repo.js`) collected child output with a bare `String(chunk)` — `String(buffer)` is `buffer.toString('utf8')`, i.e. **every pipe chunk is decoded independently**. Git streams large blobs in 32 KiB blocks, so any multi-byte character straddling a block boundary (a 3-byte CJK character, a 4-byte emoji) was split into two invalid sequences and decoded into one U+FFFD each. Propagation: `readTreeFiles()` (reading remote `theirs` / merge-base `base`) → damaged text enters → `mergeEntries` → written back → committed → the next sync reads the damage back and splits more characters, **accumulating round after round**. Forensics: the commit holding the damage had two parents with zero U+FFFD yet the merge result had two, and the next round went 2 → 3; in the clean revisions of the four damaged files the damaged character starts at byte offsets 32766 / 32767 / 32766 / 81913 — the first three **straddle byte 32768 exactly**. Fix: decode via `setEncoding('utf8')`, where Node's StringDecoder holds the incomplete sequence at a chunk boundary and completes it with the next chunk. The same bug was fixed at three more sites: `lib/sync/index.js` (worker child stdout/stderr — stdout's last line is JSON, so damage breaks parsing), `lib/search-docs.js` (document search `out += chunk`, damage lands in search results), and `lib/coi/scheduler.js` (COI task logs, both the start and the resume paths, where damage lands in the log the user reads). `runGit()` also gained an `opts.spawnFn` injection point (tests only) so a chunk boundary can be reproduced deterministically.
- **Document-search output cap now counts UTF-8 bytes**: `lib/search-docs.js` guarded `maxBytes` with `out.length + chunk.length`, mixing UTF-16 units with Buffer bytes. Now that `setEncoding` makes `chunk` a string, `.length` would count a CJK character as one third of its byte size, so the cap accumulates `Buffer.byteLength(chunk, 'utf8')` separately.

### Tests

- New `tests/sync-utf8-stream.test.js` (14 cases): injects a fake spawn plus manually `push`ed Readable streams and delivers 2/3/4-byte characters as two pieces at **every internal split point** (six cases each for stdout and stderr), plus a byte-by-byte worst case and a real-child-process smoke test. Every case self-checks the premise ("the same pieces handed to the old chunked decode must be damaged"), so a split point that stops being harmful fails loudly instead of passing green. Verified: reverting the decode fix makes all 14 fail. (The first version of this regression used a real child process with a 60 ms timed split, which external review falsified as **false-green** — a slightly slow parent coalesces both pieces into a single data event; it has been rewritten with injection.)

---

## 2026-09-14

### Fixed

- **A literal `{{...}}` inside memory content could poison a session (issue #53, blocking)**: the host's system-prompt section renderer treats `{{name}}` in section text as a template variable and **throws on any unregistered name** (only `provider`/`model`/`cwd` are registered). The `memory:snapshot` section spliced session title/alias, `memory`/`user` tracks and the project KEY track in verbatim — sanitization existed only for the prompt-injection track. So one literal `{{xxx}}` written into memory (real case: recording the fact `x-opencode-session: {{session}}`) became a landmine for every session injecting that track: **the session failed at every step of every turn and could not rescue itself** (tool calls need a turn, and turns could not start) — the only way out was editing the memory file by hand. The whole snapshot is now sanitized before leaving the plugin: `sanitizeSnapshotBody` gained an `expand` option — the injection track keeps `expand=true` (users write real templates), while memory content and the whole-snapshot path use `expand=false`, which **downgrades without expanding** (a `{{date}}` in memory is a recorded literal fact; expanding it would falsify content; `{{date}}` → `{date}` keeps the meaning and stops the host from parsing it). `buildMemoryContext` (external COI only, never rendered by the host) is left alone. Because sanitization happens at render time, **already-poisoned sessions recover as soon as the plugin is upgraded** — no user data files are touched.
- **Enabling advisor raised `TypeError: events is not iterable` every turn (issue #49)**: same root cause as issue #42 / PR #38 — DSH 0.1.2-alpha.4+ removed `Session.events`, and while `lib/review.js` was fixed back then, advisor's `session/event` wiring was missed, passing `undefined` to the observer whose `findLastMessageTurnEnd` then ran `for...of` over it. Now uses the same three-tier fallback `session.ownEvents?.() ?? session.events ?? []`.

### Added

- **Built-in skill memory-consolidate (external PR #50)**: consolidates accumulated memories through seven approved criteria (supersede-keep-newest, similar-entry merging, literal dedup, conflict resolution, project-local archiving, stale-state cleanup, cross-track relocation). Hard boundaries: memory tool only (`replace`/`archive`/`add`; never edit `.md` files directly, never `remove`, so every step is reversible); daily logs and todos never participate; new key entries still go through the user-confirmation queue. Ships a zero-dependency read-only pre-scan script `scripts/scan_memory.mjs` (entry parsing, CJK bigram TF-IDF similarity, supersede hints, conflict-polarity clustering) that only proposes candidates and never decides or writes.

### Changed

- **Turn-end is now two-step: write memory first, then output the complete reply (external PR #52)**: the old rule put the complete reply and the memory tool calls in one message, but in DSH **a message carrying tool calls cannot end the turn**, which forced an extra closing message; `transcriptView` defaults to `compact` (collapsing finished turns, highlighting the final output) and highlights the **last** message — so it highlighted the meaningless closing line instead of the reply. Now: ① one message with only the write tool calls (no prose) → ② the next message outputs the complete reply (no tool calls, ends the turn), making the reply the last message. Note the `snap.turnEndHead` text deliberately avoids the word "dtodo": that line is not gated by `todoEnabled`, whose turn-end guidance lives in the gated `snap.todoHint`.
- **Built-in skill sync now copies whole directories (external PR #50)**: previously only `SKILL.md` was copied; now the entire skill directory travels (so `scripts/` ships with the skill), with version gating and user-edit protection unchanged (not overwritten while the target's `x-version` is not lower). **Behavior change**: on a version bump the target directory is cleared before copying, so files a user added inside a built-in skill directory are removed.

---

## 2026-09-09

### Fixed

- **"Memory write watchdog" toggle in Memory Evolve Settings reverted after saving and refreshing**: `MemoryQueueView.saveConfig()` hand-builds a fixed patch object for the host, and that key list is hard-coded — `perTurnWriteGuard` (the watchdog toggle) and `writeGuardThreshold` (its threshold) have controls and are bound to `draft` (the checkbox flips immediately), but were never added to the patch. The POST body therefore carried neither key, the host's `updateRuntime()` never saw them, nothing was persisted to `plugin-state.json`, and the next `GET /api/config` returned the default `false`. Because the panel renders the local draft, the save even reported success — the loss only surfaced after a refresh. Fix: both keys are now sent (TypeScript source plus a rebuilt `lib/client.js` artifact), with a regression test `tests/client-config-save.test.js` pinning the contract "every draft-bound panel key is sent by saveConfig" (and asserting the source and artifact key sets match, guarding against "source edited but artifact not rebuilt"). Verified to fail when the fix is reverted.

---

## 2026-09-08

### Fixed

- **Memory-tab sub-navigation hidden and unclickable after widening the conversation (issue #40)**: since DSH 0.1.2-rc the conversation column renders width-drag handles (absolute full-height `col-resize` strips carrying `data-width-handle`, z-index 8, width `min(40px, (100% - --dsh-chat-content-width)/2 - 48px)`). Plugin tabs are full-column-width panels that do not follow `--dsh-chat-content-width`, so after widening the chat the strips land exactly on the tab's top sub-navigation row (Guide / global rules AGENTS.md …), blocking both visibility and clicks. The fix mirrors DSH's own treatment of full-bleed overlay views (`.root:has([data-conversation-composer-overlay]) .widthHandle{display:none}` in `ConversationRoot.module.css`): `[data-phase]:has(...) [data-width-handle] { display: none }` now covers the root containers of **all eleven tabs** (`.mt-panel` memory/skills/todos/settings/models/sync, `.me-panel` UI settings/version/guide, `.coi-root`, `.bb-pane`, `.pm-root`, `.bm-panel`). The handles hide while any plugin tab is mounted and come back on the conversation view; the stored width preference is untouched.
- **Subagent snapshots no longer carry the dtodo turn-end hint (issue #43)**: `snap.todoHint` ("at turn end call dtodo list to check what is due … remind the user at the end of your reply") is a user-facing duty. Subagents do not deliver to the user directly and must not remind on the parent session's behalf; the hint only nudged them into one extra pointless dtodo call. Every other turn-end duty (review counter, write watchdog, turn-end heading, write wording) was already downgraded via `isSubagent` — this one was the missing exemption. A regression test was added and verified to fail when the fix is reverted.
- **Per-turn "turn-stopping 处理失败: Cannot read properties of undefined (reading 'length')" (issue #42)**: DSH 0.1.2-alpha.4+ no longer exposes `Session.events`; reading it yields `undefined` and `.length` throws, which the turn-stopping serial dispatch surfaced as a non-fatal warning. Now `agent.session.ownEvents?.() ?? agent.session.events ?? []` (older hosts fall back to `.events`). The fix had only lived on the development track — **this release is the first to ship it**; users on the previous release tag still see the warning.
- **headless profile failed to load (issue #35)**: `workspaceRegistry` (a web-only service) is no longer a hard `inject` dependency; it is read lazily through `ctx.get`.
- **Session bookmarks broken on DSH 0.1.1-rc.2+ (issue #39)**: adapted to the upstream `data-chat-anchor-key` rework (`node:{seq}` → `{kind.length}:{kind}{id}`) across star injection, list, jump and branch; legacy records fall back to seq. Also fixed the fork-seed seq-hole overrun that turned mid-turn branches into full copies.
- **Full-disk `dir` search hang (external PR #32)**: Windows system directories added to `WALK_IGNORE`, pending queue cleared after `maxFiles` truncation, drive-letter dedup in `defaultRoots`.
- **Windows cross-drive skill adoption**: `renameSync` EXDEV between `memoryDir` and `skillDir` now degrades to `cpSync + rmSync`.
- **Mobile "Memory Evolve settings" overflow (issue #31)**: long unbroken text wrapped, controls capped at `max-width: 100%`, and the missing `.me-todo-select` full-width rule added.

### Added

- **Manual entries in the MEMORY.md / USER.md tabs (issue #30)**: previously only the project KEY.md tab had an add box, while the global long-term memory and user profile were read-only. New `POST /memory-evolve/api/memory/memory` and `/user` endpoints (same timestamped append as KEY) plus an add box at the top of both tabs, with per-file drafts that survive tab switches.

> This release also contains the "memory write watchdog" and "broadcast delivery wake" additions dated **2026-09-04** (see below).

---

## 2026-08-17

### Fixed

- **Enabling Prompt Manager no longer breaks Code Mode turns (issue #13)**: the `de_prompts` parameter description no longer exposes double-brace syntax the host can interpret. Once the tool schema is serialized into the `tools:sdk` system-prompt section, its date/time template example was mistaken for an unregistered prompt variable, raising `unknown prompt variable "{{date}}"` and blocking every subsequent step. The description now uses single-brace wording (behavior unchanged: `{{date}}`/`{{time}}` expansion in user prompt bodies is unaffected). The same leftover was also cleaned from the `de_session` tool description (`{{model}}` example changed to plain text). A regression test now keeps model-facing tool schema text free of that syntax.

---

## 2026-08-14

### Fixed

- **"Current version" showed an old version after updating**: after a successful update and restart, the version page displayed the old version while the status said "already latest". Root cause: the update transaction fetches with `--no-tags` (the new tag lives only in private refs, never in local `refs/tags`), while the local version label relied on `git describe`, which could only find the nearest reachable ancestor tag. Now the label is derived from commit SHAs: when HEAD exactly matches any published commit, the published tag of that commit is used (the latest tag when the dev branch already contains the release); `git describe` results are no longer trusted; the transaction checkpoint persists the new version and "latest" status together.
- **Update red dot could persist after a failed post-checkout recheck**: a failed remote recheck after a successful checkout no longer reverts the status to `outdated` (the local version relationship is already verified by SHA; a recheck failure only records the error).
- **Stale state after manual checkout / dev-branch restore within cache TTL**: the 24h cache-hit path now validates the local HEAD; a changed HEAD immediately invalidates the cache and triggers a recheck, eliminating up-to-24h stale status or a bogus "restart required" banner.
- **Self-healing of stale cached version labels**: devices already carrying an incorrect cached version show the correct version as soon as the version page is opened after upgrade, without waiting for the next automatic recheck.

---

## 2026-08-13

### Added

- **Infinite Canvas**: a material workbench that gathers scattered files / text / images / audio-video onto an infinite canvas. Local path reference (files stay in place), single board + view filtering (session / project / global + ownership badges), infinite pan/zoom (LOD / virtualization / GPU compositing performance base), three board-entry points (path / note / real local search), direct in-canvas preview / copy / reference, free card drag + bottom-right resize, AI both ways (`de_canvas` tool: query/read by id, place notes in the board's center area, not injected into context), whole-board rev optimistic lock to prevent multi-session overwrites. Standalone `canvasEnabled` sub-module switch, storage `<memoryDir>/canvas/boards.json`.
- **Web in-site notification**: `de_notify` / `de_channel_send` add a `web` channel — notifications land directly on the web page's top-right bell, supporting unread badge, popup list, full-text view, attachment thumbnails, one-click jump to the source session.
- **COI task list pagination**: GUI task sub-tab paginated browsing, no longer rendering everything at once when there are many task records.

### Changed

- **Scratch module removed**: in-canvas notes (markdown / plain-text nodes, content stored in the canvas) already cover its capability; removed the "Scratch" tab, `scratchEnabled` switch, and `/api/scratch` route; existing scratch.md content is kept in the memory directory, not auto-migrated.

### Improved

- **Notification mechanism rework — snapshot no longer repeatedly re-injected by other modules**: COI tasks (dispatched / completed), workspace bulletin board (parallel start/end / member changes), and session broadcast (new message / room activity) all moved out of the context snapshot to **independent message delivery** (not interrupting the in-progress turn); the snapshot keeps only stable content like identity, memory, and discipline. Module changes no longer re-inject the whole snapshot, keeping context cleaner.
- **COI completion notification only gives status and log path**: task completion/start messages no longer carry a truncated log excerpt (with long logs the excerpt lands mid-body and shows no conclusion), directly giving the full log file path for the AI to read via `read`; `de_coi_status` only checks status / fetches path.
- **Workspace bulletin board debounce**: only notifies on real state changes (parallel start/end, member changes, note changes), no longer refreshing repeatedly during normal session operation.
- **Memory sync becomes pure GUI operation**: removed the `/memory_sync` command and snapshot sync-status line — sync is fully triggered by you manually in the "Memory Sync" tab, the AI no longer participates in sync execution.
- **Version detection triggers on startup**: after plugin startup a background check runs once for a new version; the settings-tab red dot no longer depends on manually opening the version page.
- **Notification bell full polish**: SVG icon, position avoidance, mobile adaptation; popup optimization (title color / session name display / long-text large popup); list multi-line layout + read button + title jump; email-style dedup, blank-line collapse, drag-snap, unified color scheme.
- **DSH 0812 internal-beta compatibility**: adapted to core service renames (workspace→workspaceRegistry, httpServer→webServer), external behavior unchanged.

### Fixed

- **Memory archive safety**: archiving changed to "write to the archive file first, delete the main track only on success" — if archive write fails, the main memory stays intact, no more data loss.
- **Pending suggestion index alignment**: after sorting the suggestion queue by heat, adopt/reject still operates by original index, no longer mis-operating other entries (wrong adopt / wrong reject).
- **Memory sync reliability**: conflict resolution safely retryable (git failure no longer leaves half-complete state, no duplicate entry writes); stricter remote identity check (reject merge when the remote branch exists but the identity file is missing/corrupt).
- **Session switching no longer cross-contaminates**: the Memory tab's file list and tab selection are isolated per session; switching sessions no longer shows the previous session's content.
- **Todo overdue judgment**: uses local date (East-8 evening "today" deadlines no longer mis-marked overdue).
- **Shared memory repo address echo**: no longer mis-displays the main code repo address (avoiding changing the shared repo config to the code repo).
- **Model settings entry**: after turning off "thinking support", the editor can still be reopened (no longer a dead end).
- **Mobile toolbar**: the plus / model buttons no longer permanently disappear because enhancement isn't ready.
- **COI task recovery**: no leftover "session busy" fake lock after restart; long-task output scan buffer capped, no more unbounded memory growth.
- **Session review**: after the master switch is off, the background per-second polling stops (auto-resumes on re-enable); resetting the reviewer no longer writes old review results into the newly cleared session.
- **Tool description aligned with actual behavior**: workspace lock retention description fixed (30s TTL), prompt and broadcast parameter descriptions fixed (duplicate keys no longer overwrite semantics).
- **Notification detail truncation**: opening a notification always fetches full text, fixing 200~8KB mid-long notifications showing incomplete.
- **Session review switch system**: `advisorEnabled` becomes the module master switch (turning it off in the settings tab disables the whole thing); fixed the session-level switch being lost after page refresh; each session defaults off (opt-in), must be manually enabled in the floating panel after the master switch is on.

---

## 2026-08-12

### Added

- **Session review (Advisor) module**: attach an independent reviewer to each session, observing user input and replies in real time, giving feedback at info / nit / concern / blocker four levels; supports five-level constraints (system prompt / global / project / session / review session); management panel with Constraints / Live / Records / Settings four tabs, can Q&A by instruction, view reviewer context size, one-click restore default prompt.
- **Version detection & update**: auto-detect remote new versions (git tag), settings tab adds a version page (current version / latest version / update button + red dot reminder).
- **Task completion auto-wake**: `de_coi_dispatch` adds a `wakeOnComplete` parameter — after task completion, auto-wake the dispatching session to deliver the completion summary, no manual trigger needed.

### Improved

- **Completion wake no count limit**: user-requested wakes take effect every time, same semantics as `de_session wake`.
- **COI output traceable**: `de_coi_status` / `de_coi_wait` output gives the full log file path at the start, no self-search needed.

### Fixed

- **Prompt injection snapshot no longer intercepted by the host renderer**: when the injected body contains variables like `{{date}}`/`{{time}}`, the snapshot segment expands them uniformly on the render side; any leftover `{{...}}` in the body (unknown variables, malformed references) is also de-templated — the host system-prompt renderer treated segment text `{{...}}` as template variables and threw "unknown prompt variable" on unregistered ones, failing the whole turn's injection (issue #6), now fully covered; leftover or manually edited injection data from old versions is equally safe.
- **Session review four details**: real-time stream clearing, floating window hidden by default, tool-call in-order display, Chinese guide copy completed.

---

## 2026-08-11

### Added

- **Memory sync (cross-device project memory sharing)**: one-click sync project memory to remote, multiple computers share the same memory; three-level enable switch (module / project / track), per-project opt-in off by default; entry identity mechanism ensures dual-device merge alignment; GUI "Memory Sync" tab (status card / init / sync / conflict resolved one by one).
- **Shared memory repo**: one private repo holds all projects' memory, each project auto-uses a dedicated branch, no interference; old repos auto-recognized, zero migration.
- **Unified single mode**: memory remote model merge — default reuse the main code repo, or specify a shared memory repo, one dedicated branch per project; project todos (TODOS.md) merged into project memory-track sync.
- **Global memory track**: global memory / user profile / daily log / todos four tracks sync across devices (shared memory repo only), one independent branch per track.
- **Five image-link capabilities**: input-box image direct-send to IM channels (`sessionImage` / `attachmentId` sources); COI dispatch with images (codex / kimi / grok / hermes); `de_session` supports Agent presets; `de_models` shows model image-input capability; session broadcast image attachments (inbox thumbnails + delayed-retention forwarding window).

### Improved

- **Memory sync tab full re-layout**: three sub-tabs (Project / Global / Memory remote), unified push/pull buttons, device-level enable switch, status copy "uncommitted" → "unpushed" + ahead count.
- **DSH 260810 snapshot compatibility**: `dsh.client` config migration, Agent preset mounting, new session tool surface complete.

### Fixed

- **Windows line-ending incident**: Windows Git autocrlf converted memory files to CRLF causing parse failure — added `.gitattributes` forcing LF + lossless self-heal of existing files, dual-device sync restored.
- **Global track data security hardening**: fixed credential leakage, cross-track conflict data risks, illegal path upload, fake-dirty repeated commits; global push blocked by conflict can now be resolved one-by-one directly in the UI.
- **spawn / wake tool surface missing**: fixed new sessions and resumed sessions missing bash / read / write / edit under DSH 260810.

---

## 2026-08-10

### Added

- **memory tool multi-track batch write**: one call writes daily log + project log simultaneously, consolidated into one tool round-trip at wrap-up.
- **Emotion feedback recording**: log entries can carry user emotion feedback (positive / negative + exact quote), accumulated to analyze satisfaction by task category.

### Improved

- **Large file protection**: project / daily no-parameter queries default to returning the most recent 50 entries with metadata, Memory tab paginated display, eliminating long-file truncation.

### Fixed

- **Legacy plugin migration guidance**: dsh-skills-manager residue makes the whole web page unusable — added prominent migration docs and disabled-list auto-migration.

---

## 2026-08-09

### Added

- **Workspace conflict coordination**: declare file / service occupancy during parallel multi-session work (`de_ws_declare` / `de_ws_status` / `de_ws_release`), pre-write conflict detection, targeted notification to the occupant, activity-aware snapshot segment.
- **Session bookmarks**: star and name each turn, independent list one-click jump back; create official branch from any completed turn.
- **Local file search content retrieval**: `memory_evolve_search_local_files` supports file-content keyword retrieval (optional parameter, default behavior unchanged); added four modes (filename+content / filename-only / content-only / off).
- **DSH UI settings module**: left session list shows only active sessions by default; conversation area widened (about 95%); message bubbles widened (about 80%).
- **Immediate injection**: prompts can be injected "effective immediately this turn" (snapshot change + interjection), injected only once, unaffected by count / interval.
- **Session orchestration module (de_session)**: spawn programmatically creates standard sessions, wake wakes, status / list query; `me` queries self info; `rename` renames session / alias; new sessions auto-attach to workspace groups.
- **Session broadcast inbox**: unread / all / read filtering + search + pagination; room member online status persisted (not lost on restart).

### Fixed

- **Content retrieval missed files**: fixed target files unscannable when the whole disk has tens of thousands of docs.
- **Workspace coordination field iteration**: activity segment repeated injection spam, lock residue after session deletion, displaying full session ID, etc.

---

## 2026-08-08

### Added

- **de_prompts create / modify**: the model can create / modify prompts itself, same validation as the GUI.
- **de_prompts multi-dimension filtering**: filter by name / category / tag / description, clear prompt on which condition didn't match.
- **Prompt description & enable status**: each prompt can have a description and be disabled; de_prompts tool (list / detail / inject) live, AI can pick a suitable prompt to inject into the current session or as a subtask prompt.
- **memory tool archive**: AI can directly archive memory entries (memory / user / key three tracks) and query archive content, reversible.
- **Prompt manager interaction upgrade**: one-click preset injection (inject once / continuously inject / custom); temporary injection (inject without creating a prompt); free input for count / interval.
- **Session broadcast rooms / project groups**: multi-session chat rooms (members across working directories) + project announcement groups (visible by directory); 30-day no-activity auto-cleanup; room / project messages retained 30 days for review.
- **Session broadcast management panel**: message inbox, room management, member online status; kick / dissolve auto-send system notification; dissolve soft-delete traceable.
- **Session alias**: give sessions a friendly name (≤10 chars), snapshot / panel / message prefer alias display.
- **Session search (de_session_search)**: search local Codex historical sessions (by project / keyword, read-only scan, zero resident state).
- **Session page tab system rework**: Memory / Skills / Todos / Memory Evolve Settings four independent tabs, each with bilingual guide.
- **Session broadcast standalone module**: split out from COI scheduling with an independent switch and storage directory, no mutual influence.

### Fixed

- **Injection copy disambiguation**: injection result displayed by actual behavior (inject once / N times total / continuous), no more misreading.
- **Ghost categories manageable**: leftover old categories in the category tree can be renamed / deleted normally (prompts auto-migrated).

---

## 2026-08-07

### Added

- **Prompt manager**: prompt library CRUD + category tree + tags + search + usage stats; injection executor (count × interval, supports infinite / once / finite); 13 built-in complete paradigms from real GitHub prompt libraries.
- **COI scheduling module**: unified scheduling of kimi / codex / grok / hermes external CLIs — non-blocking background tasks, progress visualization, session layered management & recovery, cross-COI relay, task templates, usage stats, crash recovery; supports custom CLI adapters.
- **Scratch note**: standalone session-page tab, persistent Markdown note (survives restart).
- **Local file search**: `memory_evolve_search_local_files` searches local docs by filename (docs only by default, all types require explicit enable).
- **Daily todo past query**: `dtodo list` supports past / expired historical query; todo sub-tab adds a "Past" page (including expired leftovers).
- **Memory entry editing**: five-track memory pretty-view direct edit & save (program markers and separators protected).
- **Suggestion queue categorization**: memory / todo / skill three independent pending tabs; can change target track on adopt (among the three memory tracks).

### Improved

- **DSH 08-06 profiles architecture adaptation**: client registration uses `ctx.slots.inject`, snapshot prompt sections clearer.

---

## 2026-08-06

### Added

- **Skill management merged in**: standalone plugin dsh-skill-browser fully merged — skill browse / search / filter / one-click disable-enable / custom directories; old plugin's disabled list auto-migrated.
- **Four-track todos**: Life / Work / Project / Daily; four-quadrant + due + status tags; `dtodo` tool (add / list / done / update / remove) and default smart view.
- **key track confirmation**: model writing project key memory enters the pending-confirmation queue first, written and injected only after user adoption.
- **Project key memory archive**: key entries archive to KEY-archive.md, reversible (movable back to main memory).
- **git branch awareness**: memory injected and queried by branch, logs auto-tagged with source branch.

---

## 2026-08-05

### Added

- **Initial release**: layered memory and self-evolution plugin — global facts / user profile / project memory / daily log four-track memory.
- **Memory review mechanism**: background review + suggestion queue (adopt / archive / reject, batch supported).
- **Web UI**: settings panel "Memory Management", session-page Memory tab (inline file view).
- **Skill self-evolution**: `skill_manage` tool (strict creation threshold + pending-confirmation queue).
