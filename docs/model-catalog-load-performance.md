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
| Global packages | 33 entries in `settings.json` (11 `npm:`, 22 `git:`) |
| `~/.pi/agent/npm` | 200 MB |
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

1. **Global package load per runtime boot.** Every runtime — session, config,
   ephemeral — loads all 33 packages. `native_pi_manager.rs:119-145` builds the
   launch arguments and passes no flag that reduces that work.
2. **pi-lens init.** `--no-lens` alone removed ~2 s of boot on this machine.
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

## Note on package count

Most of the 22 `git:` packages are company-owned, enterprise skill packs. They
carry little or no npm dependency tree, so they add case-loading rather than
module resolution. The 11 `npm:` packages are community open-source extensions
and are where the module-load time actually goes. Trimming npm packages reduces
every runtime's boot linearly; trimming git skill packs helps much less.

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
