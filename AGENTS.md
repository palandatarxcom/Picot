# Picot agent guide

This file contains repository-wide development rules. Product architecture,
feature invariants, transport paths, security boundaries, and module ownership
live in [`ARCHITECTURE.md`](ARCHITECTURE.md).

## Read first

- Read the applicable `ARCHITECTURE.md` section and its linked design documents
  before changing UI behavior, persistence, workspace I/O, or cross-process
  communication.
- Before changing a browser/server adapter, popup/overlay, or shared-state
  rerender behavior, read and apply [`docs/engineering-lessons.md`](docs/engineering-lessons.md).
- Update `ARCHITECTURE.md` when an implementation materially changes its
  architecture, invariants, lifecycle, security boundary, or validation
  contract. Changes to LAN access, cross-platform paths, or static serving also
  require the corresponding architecture update.

## Documentation

- Design spec（`docs/superpowers/specs/`）用中文写；implementation plan（`docs/superpowers/plans/`）用英文写。
- 文档交付前用 `writing-clearly-and-concisely` skill 润色；中文文档再用 `humanizer-zh` skill 去 AI 味。

## Agent memory

This repo maintains an agent memory bank at `.memory/MEMORY.md` (gitignored,
local-only). **Read it before starting work** in this repo: it holds decision
logs, lessons from past mistakes, and a topic index under `.memory/topics/`.
Batch notes live in `.memory/notes/`. To record new decisions/lessons after a
work session, use the `update-memory` skill.

Dr. Lin's hand edits there always win over agent merges.

## Pi references

- [RPC protocol](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/rpc.md)
- [SDK](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/sdk.md)
- [Session format](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/session-format.md)
- [JSON mode](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/json.md)

## Toolchain

Use **Bun** exclusively. Never run `npm install` or `npm ci`; they create a
stray `package-lock.json` that conflicts with `bun.lock`.

### Bun lockfile discipline

Tauri CLI 2.11.2+ hard-blocks `tauri build` when any `@tauri-apps/<plugin>`
npm version drifts in major/minor from its Rust crate counterpart (PR
`tauri-apps/tauri#13993`). Bare `bun install` silently resolves carets like
`^2` to the latest npm release, which can drift past the Rust minor that
`Cargo.lock` has frozen. The build then fails for the next person with a
mysterious "Found version mismatched Tauri packages" error and a half-built
`src-tauri/target/`.

Rules:

- **Never** run `bun install` bare. Always `bun install --frozen-lockfile`
  (or `--lockfile-only` if you only want to refresh the lockfile from the
  current `package.json`).
- After `bun add <pkg>`, run `bun install --lockfile-only` and commit
  `bun.lock` together with `package.json` — never one without the other.
- `scripts/build.sh` `install_deps` refuses to proceed if `bun.lock` has
  uncommitted changes, with a hint to revert. Trust it; the check exists
  to surface drift at the gate, not after a 5-minute build.

```bash
bun install --frozen-lockfile
bun run dev
bun run test
bun run check
bun run check:rust
bun run build:extensions
```

Useful focused test form:

```bash
bun run test:focused public/settings-save-status.test.js
```

## Test filesystem safety

- Run Vitest through the sandboxed `test`, `test:focused`, `test:coverage`, or
  `test:watch` scripts. Direct Vitest is rejected before test modules load.
- The current write sandbox supports macOS only. If it cannot start, stop;
  do not fall back to bare tests. Other platforms need a verified sandbox.
- Before changing a shared root resolver, enumerate its read/write consumers
  and isolate every directory override before loading production modules.
- If tests touch real user files, stop and report affected paths immediately.
  Preserve evidence; restoration requires Dr. Lin's approval and a verified
  baseline, including symlink targets. See `ARCHITECTURE.md#测试文件系统边界`.

## Frontend and extension checks

Biome is the JS/TS formatter and linter.

```bash
bun run check       # lint, format, and design check
bun run check:fix   # safe automatic fixes
bun run lint
bun run format
bun run format:fix
```

After editing `.js` or `.ts` under `public/` or `extensions/`, run `bun run check`.
After editing extension sources under `extensions/`, run `bun run build:extensions`.

## Module discipline

The WebView is vanilla JavaScript with no framework.

- Keep one concern per file; do not add unrelated logic for convenience.
- Keep `app.js` as an orchestrator. Put new feature logic in a dedicated module
  and import it explicitly.
- Extract a feature adding roughly 50 lines or more into its own module.
- Do not mutate shared state as an import side effect.
- Use kebab-case filenames that describe one responsibility.
- For loopback access, filesystem paths, static assets, or locale coverage,
  run the full `bun run test` suite before completion.

## Verification

- After Rust edits, run `bun run check:rust`; do not use `tauri build` or
  `cargo build` merely to verify a fix. On a fresh checkout also run
  `bun run fetch:pi` and `bun run build:daemon:sidecar` once (the Rust build
  scripts need those gitignored prebuild artifacts).
- After frontend or extension edits, run `bun run check`; run the focused test
  first, then the relevant broader suite.
- `bun run test` includes Vitest and Tauri capability validation.
- Do not claim completion with failing tests or undocumented intentional
  warnings.

## Embedded Pi version

The embedded binary is the only Pi runtime Picot launches; do not rely on a
user-installed `pi` from `$PATH`. To upgrade it, follow the verified procedure
in [`ARCHITECTURE.md`](ARCHITECTURE.md#内嵌-pi-版本与升级) and
`.agents/skills/upgrade-embedded-pi/SKILL.md`: assess impact first
(`.agents/skills/pi-upgrade-impact`), bump the pin, run `bun run fetch:pi`,
smoke-test, then commit only the version pin—not `src-tauri/resources/pi/`.

## Picot Corp backport (corp → community)

This repo is the community edition (`github.com/palandatarxcom/Picot`, branch
`main`). Picot Corp (`project.palandata.com/palan/picot-corp`, branch
`features-v3`) is the closed-source enterprise line built on top of this repo's
history. Corp-only fixes that belong to the community edition are **backported
corp → community by selective cherry-pick** — never by merging a corp branch.

### Baseline

The baseline is corp's last merge of this repo: `1a96bc2b` ("Merge upstream
'palandatarxcom/Picot' main (1 提交): Tauri 生态 2.11.2 → 2.13.1", 2026-12-25).
Only corp commits after that baseline are candidates:

```bash
git -C ~/tmp/PI/picot-corp log --no-merges --format='%h %s' 1a96bc2b..features-v3
```

Add the corp checkout as a remote to cherry-pick from it (local path is enough):

```bash
git remote add corp ~/tmp/PI/picot-corp && git fetch corp features-v3
git cherry-pick -x <corp-commit>
```

### Selection

- Sync only functional changes and their tests: bug fixes, non-enterprise
  features, build/test infrastructure.
- Do not sync corp's release chain (`chore(release)`, `docs(release)`,
  `.pi/skills/release-corp/`, `scripts/build-test-version.sh`) or its version
  numbers — this repo is not published from CI.
- Do not sync commits this repo already has as equivalents; check the base
  range first.

### Enterprise exclusion (non-negotiable)

Company features must never reach this repo. Excluded: SSO / DingTalk login,
GitLab PAT settings, the "recommended" and "datarx-enterprise" extension
catalogs, company account / install / trust surfaces, and their UI wiring.

```bash
grep -rniE 'company_account|company-account|companyChannel|company-install|datarx-enterprise|enterpriseCatalog|gitlab|oidc' \
  public/ src-tauri/src/ src-tauri/crates/ scripts/ extensions/
```

The scan has known pre-existing hits — Corp table names in
`metadata_store.rs` schema-compat tests, and `gitlab.com` git URLs in
`extensions/package-skill-inventory.test.ts`. Anything beyond those is a leak.
Corp's `public/app.js`, `public/index.html`, `public/landing.js` and
the locales contain company cards and catalog tabs, so resolve those conflicts
hunk by hunk — keep the functional change, drop every company row. This repo's
extension browser serves the `community` catalog only.

### Verification

After a backport: `bun run check`, `bun run test`, `bun run check:rust`, and the
zero-hit scan above. `cargo fmt --check` drift in files this repo did not touch
is pre-existing; do not reformat unrelated files to silence it.

## Git worktrees

Follow the `using-git-worktrees` skill, with these repository-specific rules:

- Ask before creating a worktree (global rule). A request for isolated work counts as consent.
- Run the skill's Step 0 first. If already inside a linked worktree, reuse it; never nest worktrees.
- Location: `.worktrees/<name>` in the repository root, with the branch named `<name>`. This declaration overrides the skill's `worktrees/` alternative.
- Verify `git check-ignore -q .worktrees` before creating. If it is not ignored, add it to `.gitignore` and commit first.
- Create: `git worktree add -b <branch> .worktrees/<name> <base>`.
- Setup: run `scripts/setup-worktree.sh` (links `.cache` to the main worktree's download
  cache, installs, fetches pi/fonts, builds extensions/frontend), or run
  `bun install --frozen-lockfile` alone. Never run bare `bun install` or `npm install`.
- Parallel dev: `bun run dev` appends a per-worktree bundle identifier
  (`com.palandata.picot.dev.<branch>`), so each worktree gets its own daemon data dir
  under `~/Library/Application Support` and two worktrees can run `tauri dev` at once.
- Baseline: run the relevant suite (`bun run test:focused <file>` or `bun run test`) and report failures before editing.
