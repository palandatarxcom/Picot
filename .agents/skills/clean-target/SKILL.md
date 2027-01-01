---
name: clean-target
description: Free disk space by deleting regenerable Rust build artifacts (src-tauri/target) in Picot repos and their .worktrees. Use when the user asks to 清理 target / 磁盘空间不足 / target 太大 / clean build artifacts, or before a large build. Covers locating targets, safety gates, stopping dev sessions (user approval required), deletion, and verification.
---

# Clean Rust build targets

`src-tauri/target` is gitignored and fully regenerable. Deleting it never touches
source; the cost is a full Rust recompile on the next build. `src-tauri/resources/`
(pi binary, fonts) is a separate gitignored directory — never delete it, or the
next build must re-fetch prebuilt artifacts.

## 1. Locate

List every target dir under the repo, including worktrees, with sizes:

```bash
# Find target dirs without descending into them, then show sizes
find <repo> -maxdepth 4 -type d -name target -prune | xargs -I{} du -sh {} | sort -rh
```

Done when: each target has a size, and the user sees what will be freed.

## 2. Safety gate

Three checks, all must pass before deleting:

1. **No build running**: `pgrep -fl "cargo|rustc|tauri dev"`. Deleting mid-build
   corrupts the build.
2. **Nothing runs from the target**: Picot dev sessions execute binaries that
   live inside `target/debug` (`tauri dev`, `picot-daemon`, embedded `pi --mode
   rpc`). Attribute each process to a repo by its path or bundle identifier in
   `ps` output.
3. **No file holders**: `lsof +D <target>`. Read-only directory handles from
   file managers or indexers are tolerable — they only end up with stale
   listings that refresh. Any running binary holding its own executable means
   step 3 first.

Done when: all three checks are clean for every target to be deleted.

## 3. Stop dev sessions (approval required)

A dev session must be stopped before its target is deleted — otherwise the
process keeps running from a deleted inode and the next incremental rebuild
breaks. Ask the user before killing a live session; "clean the target" is
approval to delete artifacts, not automatically to kill processes.

Kill only processes that belong to the target being cleaned (match by path).
Leave unrelated repos' sessions alone.

Done when: `pgrep` and `lsof` come back empty for that target.

## 4. Delete and verify

```bash
# Delete the regenerable build artifacts
rm -rf <target>
```

Then confirm: `du -sh <target>` reports gone, `df -h /System/Volumes/Data`
shows the freed space, and report the before/after numbers to the user.

## Report

State, in this order: what was freed (per target), which processes were
stopped, what was preserved (source, `resources/`, `node_modules`), and the
one warning that matters: the next Rust operation in that repo is a full
recompile taking several minutes. JS test suites (Vitest/Biome) do not depend
on `target` and are unaffected.

## Notes

- Targets regenerate on every build — cleaning releases space, it does not
  prevent regrowth. If disk pressure recurs quickly, the root cause is
  frequent full builds; propose sccache or a shared target dir rather than
  repeated manual cleaning.
- With the pi-bolt bash tool, wrap destructive commands in a leading `#`
  comment line stating what they do, or they are blocked.
