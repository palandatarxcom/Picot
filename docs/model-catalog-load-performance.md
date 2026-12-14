# Model catalog load performance on Windows

Date: 2026-12-10 ｜ Status: investigation; proposals implemented, see "Update" ｜ Scope: Windows 10/11 desktop

## Update (same day)

All three proposals landed, plus the review fixes:

- Proposal 3 (single prefs read per catalog build) and Proposal 1 (WebView
  catalog cache with historical paint) are implemented; review found and
  fixed two cache ordering/first-paint defects before acceptance.
- Proposal 2(b) landed: Config runtime launches with `--no-extensions` plus
  the explicit bridge and the four builtins (`mcp`, `llama.cpp`, `codemode`,
  `tool-search`). Isolated-copy verification: catalog / settings / OAuth /
  skills / MCP-CRUD op payloads identical to a fully loaded Config runtime;
  mac spawn → first RPC median 1072 ms → 561 ms (n=8, −48%). Windows numbers
  above are not re-measured.
- Proposal 2(a) (`--no-lens` gate) was superseded and removed: with
  `--no-extensions`, pi-lens never loads in the Config runtime, so the flag
  is an `Unknown option` boot failure (confirmed empirically). Sections 2(a)
  and 2(b) below are kept as the investigation record; 2(a)'s gate design no
  longer applies.

## Problem
## Problem

On Windows, the model list is very slow to appear both in the session window
(composer model picker) and in Settings → Models. The report is about the wait
before any model shows up, not about scrolling or switching models.

## Verdict

The UI is not the bottleneck. The model list is answered by an embedded Pi
runtime, and that runtime's cold start is the wait. Model reads themselves
become cheap once the runtime is up.

Cold start of the bundled `pi.exe` is dominated by loading the user's globally
installed Pi packages and extensions. Windows amplifies module loading (large
self-contained binary, real-time antivirus scanning, small-file reads on NTFS).

## Environment measured

| Item | Value |
|---|---|
| Bundled Pi | 1.7.0 (`src-tauri/resources/pi/pi.exe`, 129 MB) |
| Agent dir | `~/.pi/agent`, real state |
| Global packages | 30 entries in `settings.json` (11 `npm:`, 19 `git:`) |
| Skills from packages | 140 `SKILL.md` across 16 of the 19 git packs |
| `~/.pi/agent/npm` | 200 MB |
| `~/.pi/agent/git` | 72 MB |
| Models / providers | 31 available models, 42 providers |
| Model prefs file | `~/.pi/agent/picot-models.json`, 5.4 KB, 30 visibility + 30 health entries |

## Measurements

Temporary probe scripts drove `pi.exe` over RPC (`--mode rpc --no-session`) and
through the `/picot-config list_model_catalog` command. All timings are
wall-clock on the machine above. Scripts were deleted after the run; nothing in
the tree changed.

| Scenario | Time |
|---|---|
| `pi.exe --version` (process start only) | 1.3 s |
| `pi.exe --help` | 4.4 s |
| RPC first response, clean agent dir | **1.7 s** |
| RPC first response, real agent dir | **12.8 – 23.9 s** (varies per run) |
| ↑ with `--no-lens` | 10.9 s |
| ↑ with `--no-extensions` + explicit `--extension picot-bridge.mjs` | **5.4 s** |
| `get_available_models` #1 (real agent dir) | 2 062 ms |
| `get_available_models` #2 | 321 ms |
| `get_available_models` #1 (`--no-extensions`) | **27 ms** |
| `list_model_catalog` #1, cold runtime (real agent dir) | 7 529 ms |
| `list_model_catalog` after warming the registry | 295 ms |
| `list_model_catalog` #1 (`--no-extensions`) | 45 ms |
| `list_model_catalog` warm, repeated | 1 – 3 ms |
| 600 sync `existsSync` + `readFileSync` on the 5.4 KB prefs file | 646 ms (≈1.1 ms/read) |

Ablation on a copy of the agent dir (same machine, 3 boots per row, median):

| Package set loaded at boot | Time |
|---|---|
| none (`packages: []`) | **1.4 – 1.9 s** |
| 19 git skill packs only | 10.6 s |
| all 30 packages (11 npm + 19 git) | 12.2 s |
| 5 largest git skill packs only (84 skills) | 2.2 – 5.9 s |

Per-run variance is ±3 s, so only the gaps above median-sized sets are
meaningful. The gap that survives: the 19 git skill packs carry roughly 9 s of
the boot, the 11 npm extensions roughly 1.6 s.

### After the package cleanup

The package set was trimmed from 30 to 14 (8 npm + 19→6 git packs; 140→46
skills; `npm/` 200→53 MB, `git/` 72→21 MB). Re-measured on a fresh copy:

| Package set loaded at boot | Before cleanup | After cleanup |
|---|---|---|
| none (`packages: []`) | 1.4 – 1.9 s | 1.1 s |
| skill packs only | 10.6 s (19 packs) | 1.6 – 1.7 s (6 packs) |
| extension set only | — | 3.4 – 3.8 s (8 npm) |
| everything installed | 12.2 s | 3.9 – 4.1 s |

The first boot against a freshly copied tree read 11.2 s — a cold-file effect
(antivirus first scan of the new copy), not a package cost.

Package load is now ~2.9 s instead of ~10.8 s. The remaining cost sits in the
npm extensions (`pi-subagents` 10.9 MB and `context-mode` 6.7 MB dominate);
the surviving skill packs cost ~0.6 s together.

Two signals matter:

1. Clean agent dir boots in 1.7 s; the real agent dir boots in 12.8–23.9 s. The
   difference is almost entirely package and extension loading.
2. With packages skipped, the *first* model read collapses from ~2 s (native
   command) and ~7.5 s (catalog op) to 27 ms and 45 ms. The model registry
   itself is fast; it only looks slow while package extensions are initializing.

## Why both surfaces feel the same

Both surfaces read the model catalog through one Pi runtime and one readiness
gate:

- Session window: `fetchModelInfo()` (`public/app.js:5421`) issues
  `get_available_models` + `get_state`, then `filterConfiguredModels()`
  (`public/app.js:5404`) issues `/picot-config list_model_catalog`.
- Settings → Models: `loadApiKeysPanel()` (`public/settings/models-page.js:92`)
  issues the same `list_model_catalog`.
- Both resolve their runtime target from `wsClient.getRuntimeTarget()` and pass
  through `configReadiness.waitUntilReady` (`public/app.js:610-630`). Until the
  runtime proves itself live, the list renders empty or "loading".

So "the model list is slow" is "the Pi runtime has not finished booting yet".
On the landing page the same cost is paid again per `spawn_config_runtime`
(`src-tauri/crates/picot-host/src/host_control_dispatch.rs:629`), bounded by a
60 s client timeout (`public/app/transport.js:20`).

## Contributing factors, in descending order

1. **Package and skill load per runtime boot.** Every runtime — session, config,
   ephemeral — loads every installed package and skill (30 packages / 140 skills
   at the time of measurement, 14 / 46 after the cleanup).
   `native_pi_manager.rs:119-145` builds the launch arguments and passes no flag
   that reduces that work. The 19 git skill packs carry roughly 9 s of it; the
   11 npm extensions roughly 1.6 s.
2. **pi-lens init.** `--no-lens` alone removed ~2 s of boot on this machine,
   which is consistent with it being the largest npm extension (26.8 MB) and the
   only one that starts helper processes.
3. **Windows process and file overhead.** A 129 MB self-contained binary adds
   ~1.3 s before any Pi code runs; antivirus scanning and NTFS small-file reads
   make the 200 MB `node_modules` walk several times slower than on macOS.
   The same boot varied 12.8 s → 23.9 s across identical runs.
4. **Per-model synchronous prefs reads.** `ModelPreferencesStore.isVisible()`
   and `.getHealth()` each do `existsSync` + `readFileSync` + `JSON.parse`
   (`extensions/picot-config.ts:472, 505, 537`), and `buildModelCatalog`
   (`extensions/picot-config.ts:590`) calls both for every model. At ~1.1 ms per
   read on Windows this is ~70 ms for 30 models and grows linearly; a
   several-hundred-model catalog pays seconds.
5. **Cold availability refresh.** The first catalog read in a runtime performs a
   full auth/availability refresh across all providers. The 3 s TTL cache
   (`extensions/picot-config.ts:548`) covers rapid repeats but expires exactly
   when a user switches session or opens Settings.
6. **Bridge file mirroring.** On Windows, any extension path containing a space
   is copied to a temp directory on every spawn
   (`pi_launch.rs:177`). Small (single 732 KB file) but per-spawn.

## Proposed improvements

Ordered by effect per unit of change. None is implemented.

### 1. Paint the last known catalog before the runtime answers

The model list should not depend on a live runtime. Cache the last successful
`list_model_catalog` payload in the WebView (localStorage) and render it
immediately, then replace it with the live payload. Payload contains provider
names, model ids, context windows, visibility and health — no credentials.

Seams: one small module plus two call sites (`public/app.js:5404`,
`public/settings/models-page.js:92`). Keep the live request as the source of
truth: if it answers within a short budget (a few hundred ms), the cached paint
never wins. Write the cache on every successful read so it self-heals.

Expected effect: model list visible at app start instead of after 10–20 s.

### 2. Cut runtime-side work for runtimes that only answer config ops

Two candidate flags, different risk levels:

- `--no-lens`: ~2 s of boot saved here. Blocked on one detail — `--no-lens` is
  provided by the pi-lens extension, so passing it to a runtime where pi-lens is
  not installed fails with `Unknown option: --no-lens`. Gate it on pi-lens
  being installed, or set the equivalent through pi-lens config.
- `--no-extensions` + explicit `--extension picot-bridge.mjs`: ~7 s of boot and
  ~2 s off the first model read here. Higher risk: it also removes user package
  extensions, so every config op must be verified to work without them
  (`list_package_skill_inventory`, MCP ops, package-extension settings).

Expected effect: Settings → Models and landing-page config ops open in seconds
rather than tens of seconds.

### 3. Read the prefs file once per catalog build

`buildModelCatalog` should read `picot-models.json` once and index it, instead
of calling two file-reading accessors per model. Localized change in
`extensions/picot-config.ts`; keeps one snapshot per build, so no new
cross-process staleness.

Expected effect: removes a linear cost that is invisible at 30 models and
material at several hundred.

## Which installed packages are dispensable

The 19 `git:` packages are company-owned enterprise packs: 16 of them ship 140
skills between them, two ship code extensions (`datarx-anydoc-pi`,
`datarx-safety-guard-pi`), one ships agent definitions. They have almost no npm
dependency tree, but they are **not** cheap: loading 140 skill files on Windows
is what costs ~9 s per boot. The 11 `npm:` community extensions cost ~1.6 s
together.

So trimming for boot speed means cutting pack and skill count, not npm trees.

### npm extensions (11 installed, ~1.6 s together)

| Package | Size | Role | Verdict |
|---|---|---|---|
| `pi-lens` | 26.8 MB | LSP, linters, formatters, structural analysis; spawns helper processes | Largest single item, ~2 s of boot. Keep only if you code inside Picot |
| `pi-subagents` | 10.9 MB | Sub-agent delegation, scripted workflows | Keep: Picot has a subagent activity poller, so it is a wired feature |
| `context-mode` | 6.7 MB | Sandboxed execution, FTS index, `ctx_*` tools, hooks | Overlaps `pi-vcc`; keep one, not both |
| `pi-vcc` | 0.3 MB | Conversation compactor / recall | Overlaps `context-mode` and Picot's own compaction. Cheap, but redundant if `context-mode` stays |
| `pi-open-tui` | 0.4 MB | Terminal TUI skin | Dispensable in a GUI app; removes work for zero loss |
| `pi-caveman` | 0.03 MB | Prompt rules only | Installed twice (same repo as `npm:` and `git:`) — one entry is pure duplication |
| `@ff-labs/pi-fff` | 0.1 MB | Fast file/content search | Keep: near-zero cost, replaces slow search |
| `@juicesharp/rpiv-ask-user-question` | 0.3 MB | Structured questionnaire tool | Keep |
| `@juicesharp/rpiv-advisor` | 0.1 MB | Second-opinion escalation | Keep |
| `@juicesharp/rpiv-todo` | 0.1 MB | Task list tool | Keep |
| `@dietrichgebert/ponytail` | 0.3 MB | Prompt rules only, no runtime work | Keep |

### git skill packs (19 installed, ~9 s together)

Ranked by how little the work in this repo needs them:

| Pack | Skills | Note |
|---|---|---|
| `datarx-health-analyzer` | 14 | Personal health suite (sleep, nutrition, TCM, travel, fitness). Nothing to do with RWE or Picot development |
| `datarx-sales-marketing` | 2 | Competitive analysis and research; keep only if that work happens here |
| `datarx-project-management` | 2 | 立项书 / 会议纪要; keep only if PM work happens here |
| `datarx-anydoc-pi` | 1 | Code extension, 8.1 MB; keep only if Office documents must be read |
| `datarx-academic-research` | 6 | Overlaps `datarx-medsci` (29) and `datarx-writings` (19) |
| `datarx-clinic-epidemiology-practice` | 6 | Overlaps `datarx-stats` (18) and `datarx-medsci` |

Cost scales with pack and skill count, roughly 0.5 s per pack on this machine
(9 s over 18 packs), but single-run variance is ±3 s, so treat per-pack numbers
as approximate. Disabling is reversible per scope from Settings → Extensions
(`set_pi_package_disabled`), so packs can be switched off for a trial period
without uninstalling.

## Verification plan for any fix

1. Time to first rendered model row at app start, cold, on Windows with a
   populated `~/.pi/agent` (seconds, not tens of seconds).
2. Time to first rendered model row in Settings → Models, first open after
   launch.
3. Confirm that a model enabled in Settings appears in the composer without a
   reload (proves the cache does not shadow the live read).
4. Re-run the boot probe with a clean agent dir and with the real one; the gap
   should be attributable, not unexplained.

## Not measured

- macOS baseline. The comparison is implied by the Windows numbers alone; no
  Mac timings were taken in this investigation.
- Effect of `--no-lens` / `--no-extensions` on individual config ops other than
  `list_model_catalog`.
- Whether a warm, long-lived config runtime would be cheaper than the current
  lazy spawn for the landing page.
