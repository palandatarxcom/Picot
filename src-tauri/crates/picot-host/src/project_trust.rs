// ABOUTME: Pi-compatible project trust store: writes and nearest-entry
// ABOUTME: lookups over `<agent root>/trust.json` using Pi's lock protocol.

use crate::pi_launch;
use serde_json::{Map, Value};
use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::thread;
use std::time::{Duration, SystemTime};

const LOCK_STALE_MS: u64 = 10_000;
/// A trust write holds the lock for milliseconds; a lock directory older
/// than this after Picot killed a Pi process is a corpse, not a live writer.
const LOCK_LOCK_SWEEP_MIN_AGE_MS: u64 = 500;
const LOCK_RETRY_DELAY_MS: u64 = 20;
const LOCK_MAX_ATTEMPTS: usize = 750; // ~15s ceiling

/// Attempts to remove the lock directory before giving up on it.
///
/// Windows refuses `RemoveDirectory` while any handle is open on it
/// (`ERROR_SHARING_VIOLATION`): an antivirus scanner or the search indexer
/// touching the just-created lock directory is enough. Those holds are
/// short-lived, so a few retries clear almost all of them.
const LOCK_RELEASE_ATTEMPTS: usize = 10;

/// Trust file inside the Pi agent root (Pi: `ProjectTrustStore.trustPath`).
fn trust_file(agent_root: &Path) -> PathBuf {
    agent_root.join("trust.json")
}
/// Owner marker beside (never inside — an extra file would break the
/// proper-lockfile `rmdir` release) the lock directory. Picot writes its pid
/// here while holding the lock; a marker naming a dead process means the lock
/// is a corpse this host may reap immediately instead of waiting out the 10s
/// mtime staleness. Pi never reads or writes this file.
fn lock_owner_file(agent_root: &Path) -> PathBuf {
    agent_root.join("trust.json.lock.owner")
}

/// Pi's `normalizeCwd`: `realpathSync` with a graceful fallback to the input
/// path, plus the verbatim-prefix strip Picot applies before handing paths to
/// Pi so keys match byte-for-byte on Windows too.
pub(crate) fn canonical_trust_key(cwd: &Path) -> String {
    let resolved = cwd
        .canonicalize()
        .map(|canonical| canonical.to_string_lossy().into_owned())
        .unwrap_or_else(|_| cwd.to_string_lossy().into_owned());
    pi_launch::strip_verbatim_prefix(&resolved)
}

/// Read and validate the trust store. Values must be booleans or null, like
/// Pi's `readTrustFile`. An empty file is treated as an empty store (heals a
/// zero-byte file left by a crashed non-atomic Pi write) instead of erroring.
fn read_trust_map(agent_root: &Path) -> Result<Map<String, Value>, String> {
    let path = trust_file(agent_root);
    let text = match fs::read_to_string(&path) {
        Ok(text) => text,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            return Ok(Map::new());
        }
        Err(error) => {
            return Err(format!("failed to read {}: {error}", path.display()));
        }
    };
    if text.trim().is_empty() {
        return Ok(Map::new());
    }
    let parsed: Value = serde_json::from_str(text.trim_start_matches('\u{feff}'))
        .map_err(|error| format!("invalid trust store {}: {error}", path.display()))?;
    let map = parsed
        .as_object()
        .cloned()
        .ok_or_else(|| format!("invalid trust store {}: expected an object", path.display()))?;
    for (key, value) in &map {
        if !value.is_boolean() && !value.is_null() {
            return Err(format!(
                "invalid trust store {}: value for {key:?} must be true, false, or null",
                path.display()
            ));
        }
    }
    Ok(map)
}

/// Write the store in Pi's exact format: keys sorted, two-space JSON, one
/// trailing newline. Serialized through a BTreeMap so key order is sorted
/// regardless of serde_json Map features. Atomic tmp+rename so concurrent
/// readers never observe a torn file.
fn write_trust_map(agent_root: &Path, map: &Map<String, Value>) -> Result<(), String> {
    let path = trust_file(agent_root);
    let sorted: BTreeMap<&str, &Value> = map.iter().map(|(k, v)| (k.as_str(), v)).collect();
    let mut text = serde_json::to_string_pretty(&sorted)
        .map_err(|error| format!("failed to serialize trust store: {error}"))?;
    text.push('\n');
    let tmp = agent_root.join(format!(
        "trust.json.picot-tmp-{}-{}",
        std::process::id(),
        SystemTime::now()
            .duration_since(SystemTime::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or_default()
    ));
    if let Err(error) = fs::write(&tmp, &text) {
        return Err(format!("failed to write {}: {error}", tmp.display()));
    }
    match fs::rename(&tmp, &path) {
        Ok(()) => Ok(()),
        Err(error) => {
            let _ = fs::remove_file(&tmp);
            Err(format!("failed to replace {}: {error}", path.display()))
        }
    }
}

/// Remove the lock directory, retrying the transient failures Windows throws
/// when a scanner or the indexer holds a handle on it. Returns whether the lock
/// is gone; callers must report a `false` rather than swallow it.
fn release_trust_lock(lock_dir: &Path) -> bool {
    for attempt in 0..LOCK_RELEASE_ATTEMPTS {
        match fs::remove_dir(lock_dir) {
            Ok(()) => return true,
            // Already gone: another holder cleared it, or a stale sweep did.
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return true,
            Err(_) if attempt + 1 < LOCK_RELEASE_ATTEMPTS => {
                thread::sleep(Duration::from_millis(LOCK_RETRY_DELAY_MS));
            }
            Err(_) => return false,
        }
    }
    false
}
/// True when `pid` is not a live process. Unix-only fast probe (`kill -0`);
/// on other platforms the mtime staleness path stays the authority, and a
/// recycled pid simply reads as alive — the conservative direction (wait,
/// never tear a live holder's lock).
fn pid_is_dead(pid: u32) -> bool {
    #[cfg(unix)]
    {
        let result = unsafe { libc::kill(pid as libc::pid_t, 0) };
        result != 0 && std::io::Error::last_os_error().raw_os_error() != Some(libc::EPERM)
    }
    #[cfg(not(unix))]
    {
        // Windows has no `kill(pid, 0)`; the process-liveness probe is the
        // equivalent question.
        !crate::child_supervision::pid_is_alive(pid)
    }
}

/// Whether the lock directory is a corpse reapable right now: its Picot owner
/// marker names a dead process, or (Pi-held locks carry no marker) the
/// directory's mtime has passed the staleness window. A marker naming a LIVE
/// process is authoritative that the lock is held — the mtime path must not
/// override it either.
fn lock_is_reapable(agent_root: &Path, lock_dir: &Path) -> bool {
    if let Ok(text) = fs::read_to_string(lock_owner_file(agent_root)) {
        if let Ok(pid) = text.trim().parse::<u32>() {
            return pid_is_dead(pid);
        }
    }
    fs::metadata(lock_dir)
        .and_then(|metadata| metadata.modified())
        .map(|mtime| {
            SystemTime::now()
                .duration_since(mtime)
                .unwrap_or(Duration::ZERO)
                >= Duration::from_millis(LOCK_STALE_MS)
        })
        .unwrap_or(true)
}

/// Remove a leftover lock plus its owner marker. Callers only invoke this on
/// a reaped (dead) lock.
fn reap_lock(agent_root: &Path, lock_dir: &Path) -> bool {
    let gone = release_trust_lock(lock_dir);
    let _ = fs::remove_file(lock_owner_file(agent_root));
    gone
}

/// After Picot kills a Pi process, sweep a trust lock the victim may have
/// died holding. The mtime guard is the safety margin: a live writer holds
/// the lock for milliseconds, so anything older than half a second is a
/// corpse, and removing it spares the next trust write (often Pi's own
/// startup read) the full 10s staleness wait.
pub fn sweep_lock_after_pi_kill() {
    let agent_root = match pi_launch::resolve_pi_agent_root() {
        Ok(root) => root,
        Err(_) => return,
    };
    let lock_dir = agent_root.join("trust.json.lock");
    let Ok(metadata) = fs::metadata(&lock_dir) else {
        return;
    };
    let age = metadata
        .modified()
        .ok()
        .and_then(|mtime| SystemTime::now().duration_since(mtime).ok())
        .unwrap_or(Duration::ZERO);
    if age >= Duration::from_millis(LOCK_LOCK_SWEEP_MIN_AGE_MS) {
        reap_lock(&agent_root, &lock_dir);
    }
}

/// Pi's proper-lockfile protocol, replicated: acquire by `create_dir` on an
/// empty `trust.json.lock` directory (atomic EEXIST = held), staleness by
/// directory mtime against a 10s threshold, release by `remove_dir`. No
/// mtime refresh: the critical section is a sub-second read→mutate→write.
fn with_trust_lock<T>(
    agent_root: &Path,
    critical: impl FnOnce() -> Result<T, String>,
) -> Result<T, String> {
    fs::create_dir_all(agent_root)
        .map_err(|error| format!("failed to create {}: {error}", agent_root.display()))?;
    let lock_dir = agent_root.join("trust.json.lock");
    // Diagnostics for the one question this code cannot answer from the test
    // suite: how long did acquiring actually take on a real machine? A
    // sub-second trust write that reports seconds here is the lock stall.
    let waited_from = std::time::Instant::now();
    for _ in 0..LOCK_MAX_ATTEMPTS {
        // create_dir (NOT create_dir_all): the single mkdir must fail with
        // AlreadyExists when another process holds the lock.
        match fs::create_dir(&lock_dir) {
            Ok(()) => {
                let waited = waited_from.elapsed();
                if waited >= Duration::from_secs(1) {
                    log::warn!(
                        "[picot-native] waited {:.1}s for the trust lock {}",
                        waited.as_secs_f64(),
                        lock_dir.display()
                    );
                }
                // Marker beside (never inside) the lock: a future waiter can
                // reap THIS lock instantly if Picot dies holding it, instead
                // of waiting out the mtime staleness window.
                let _ = fs::write(lock_owner_file(agent_root), std::process::id().to_string());
                let result = critical();
                let released = release_trust_lock(&lock_dir);
                let _ = fs::remove_file(lock_owner_file(agent_root));
                if !released {
                    // Never silent: a lock left behind makes the NEXT trust
                    // write wait out LOCK_STALE_MS (10s) before it may take
                    // over, which surfaces as a ten-second stall on an
                    // otherwise sub-second operation.
                    log::warn!(
                        "[picot-native] trust lock {} could not be released; the next trust write may wait up to {}s for it to go stale",
                        lock_dir.display(),
                        LOCK_STALE_MS / 1000
                    );
                }
                return result;
            }
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {
                match fs::metadata(&lock_dir) {
                    Ok(_) => {
                        // Corpse detection: a Picot owner marker naming a dead
                        // process (or a Pi lock past its staleness window) is
                        // reapable now instead of after LOCK_STALE_MS.
                        if lock_is_reapable(agent_root, &lock_dir) {
                            // A clear that keeps failing must be reported, not
                            // spun on: the loop below would retry the same
                            // stuck directory until the attempt ceiling.
                            if !reap_lock(agent_root, &lock_dir) {
                                return Err(format!(
                                    "failed to clear stale trust lock {}",
                                    lock_dir.display()
                                ));
                            }
                            continue;
                        }
                    }
                    Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                        continue; // released meanwhile; retry the mkdir
                    }
                    Err(error) => {
                        return Err(format!(
                            "failed to inspect trust lock {}: {error}",
                            lock_dir.display()
                        ));
                    }
                }
                thread::sleep(Duration::from_millis(LOCK_RETRY_DELAY_MS));
            }
            Err(error) => {
                return Err(format!(
                    "failed to acquire trust lock {}: {error}",
                    lock_dir.display()
                ));
            }
        }
    }
    Err(format!(
        "timed out waiting for trust lock: {}",
        lock_dir.display()
    ))
}

/// Record `trusted: true` for the workspace under its canonical key,
/// preserving every other entry. Idempotent: an entry already `true` skips
/// the write entirely.
pub fn trust_project(agent_root: &Path, cwd: &Path) -> Result<(), String> {
    let key = canonical_trust_key(cwd);
    // Fast path, deliberately OUTSIDE the lock: an entry that is already `true`
    // needs no write, and this is the common case — every launch re-asserts
    // trust for its workspace, and "add project" writes twice (workspace.add,
    // then native_launch_spec). Taking the lock only to discover there is
    // nothing to do turns any leftover lock into a LOCK_STALE_MS (10s) stall on
    // a sub-second operation. A concurrent writer can only lose this race in
    // the safe direction: the locked pass below re-reads and decides again.
    if read_trust_map(agent_root)
        .map(|map| map.get(&key).and_then(Value::as_bool) == Some(true))
        .unwrap_or(false)
    {
        return Ok(());
    }
    with_trust_lock(agent_root, || {
        let mut map = read_trust_map(agent_root)?;
        if map.get(&key).and_then(Value::as_bool) == Some(true) {
            return Ok(());
        }
        map.insert(key, Value::Bool(true));
        write_trust_map(agent_root, &map)
    })
}

/// Pi's `findNearestTrustEntry` semantics: walk from the canonical project
/// root upward; the nearest `true`/`false` entry decides (a nearer explicit
/// `false` overrides a trusted parent); missing/null entries keep walking;
/// no entry anywhere means untrusted.
pub fn is_project_trusted(agent_root: &Path, cwd: &Path) -> bool {
    let Ok(map) = read_trust_map(agent_root) else {
        return false;
    };
    let mut current = PathBuf::from(canonical_trust_key(cwd));
    loop {
        let key = current.to_string_lossy().into_owned();
        if let Some(Value::Bool(trusted)) = map.get(&key) {
            return *trusted;
        }
        match current.parent() {
            Some(parent) if parent != current.as_path() => current = parent.to_path_buf(),
            _ => return false,
        }
    }
}

/// Best-effort trust write for a registered workspace. Registering or
/// opening a workspace through Picot is the explicit trust gesture; a write
/// failure only degrades to Pi's untrusted behavior, so it logs instead of
/// failing the workspace operation or launch.
pub fn trust_registered_workspace(cwd: &str) {
    let agent_root = match pi_launch::resolve_pi_agent_root() {
        Ok(root) => root,
        Err(error) => {
            log::warn!(
                "[picot-native] cannot resolve Pi agent root to record project trust: {error}"
            );
            return;
        }
    };
    if let Err(error) = trust_project(&agent_root, Path::new(cwd)) {
        log::warn!("[picot-native] failed to record project trust for {cwd}: {error}");
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::time::Duration;

    fn agent_root() -> tempfile::TempDir {
        tempfile::tempdir().expect("agent root temp dir")
    }

    fn workspace_under(parent: &Path, name: &str) -> PathBuf {
        let dir = parent.join(name);
        fs::create_dir_all(&dir).expect("workspace dir");
        dir
    }

    fn key_of(path: &Path) -> String {
        canonical_trust_key(path)
    }

    /// A seeded store is JSON, so the key needs the same escaping Pi's writer
    /// produces: a raw Windows path is not a valid JSON string.
    fn quoted_key(path: &Path) -> String {
        serde_json::to_string(&key_of(path)).expect("trust key encodes")
    }

    fn backdate_mtime(path: &Path, age: Duration) {
        // Windows: `set_times` needs FILE_WRITE_ATTRIBUTES, and opening a
        // directory at all needs FILE_FLAG_BACKUP_SEMANTICS.
        #[cfg(unix)]
        let file = fs::File::open(path).expect("open for set_times");
        #[cfg(windows)]
        let file = {
            use std::os::windows::fs::OpenOptionsExt;
            const FILE_FLAG_BACKUP_SEMANTICS: u32 = 0x0200_0000;
            fs::OpenOptions::new()
                .write(true)
                .custom_flags(FILE_FLAG_BACKUP_SEMANTICS)
                .open(path)
                .expect("open for set_times")
        };
        let past = SystemTime::now()
            .checked_sub(age)
            .expect("backdate age within range");
        file.set_times(fs::FileTimes::new().set_modified(past))
            .expect("backdate mtime");
    }

    /// Re-asserting trust for a workspace that is already `true` must not touch
    /// the lock. On Windows a release can fail while an AV scanner or the search
    /// indexer holds a handle on the lock directory, leaving a FRESH one behind;
    /// the next acquirer then waits out LOCK_STALE_MS (10s) before it may take
    /// over. That is the "adding a project takes ten seconds" stall, and the
    /// repeated-spawn path (every launch re-asserts trust) hits it most.
    #[test]
    fn trust_project_skips_the_lock_when_the_entry_is_already_trusted() {
        let root = agent_root();
        let ws = workspace_under(root.path(), "proj");
        fs::write(
            trust_file(root.path()),
            format!("{{\n  {}: true\n}}\n", quoted_key(&ws)),
        )
        .expect("seed trusted entry");
        // A fresh leftover lock: the shape a failed release leaves behind.
        let lock_dir = root.path().join("trust.json.lock");
        fs::create_dir(&lock_dir).expect("seed fresh lock");

        let started = std::time::Instant::now();
        trust_project(root.path(), &ws).expect("already-trusted write");
        let elapsed = started.elapsed();

        assert!(
            elapsed < Duration::from_secs(2),
            "an already-trusted entry must not wait for the lock (took {elapsed:?})"
        );
        assert!(
            lock_dir.exists(),
            "the fast path must not acquire, so it must not clear the lock either"
        );
    }

    /// A release that cannot complete must be retried and then reported, never
    /// silently swallowed: the silent path is what leaves a fresh lock behind
    /// and becomes the ten-second stall on the next trust write.
    #[test]
    fn lock_release_retries_and_reports_a_lock_it_cannot_remove() {
        let root = agent_root();
        let lock_dir = root.path().join("trust.json.lock");
        fs::create_dir(&lock_dir).expect("seed lock");
        // A non-empty directory cannot be removed. On Windows a held handle
        // (ERROR_SHARING_VIOLATION) fails remove_dir the same way.
        let blocker = lock_dir.join("busy");
        fs::write(&blocker, "x").expect("seed blocker");

        assert!(
            !release_trust_lock(&lock_dir),
            "a failed release must be reported"
        );

        fs::remove_file(&blocker).expect("clear blocker");
        assert!(
            release_trust_lock(&lock_dir),
            "the release must succeed once the blocker is gone"
        );
        assert!(!lock_dir.exists());
    }

    #[test]
    fn trust_project_writes_pi_format_entry() {
        let root = agent_root();
        let ws = workspace_under(root.path(), "proj");
        trust_project(root.path(), &ws).expect("trust write");
        let text = fs::read_to_string(trust_file(root.path())).expect("read trust.json");
        assert_eq!(text, format!("{{\n  {}: true\n}}\n", quoted_key(&ws)));
        // The lock directory must be released after the write.
        assert!(!root.path().join("trust.json.lock").exists());
    }

    #[test]
    fn trust_project_is_idempotent_and_preserves_entries_sorted() {
        let root = agent_root();
        let ws = workspace_under(root.path(), "proj");
        let other = workspace_under(root.path(), "other");
        // Pre-seed like Pi would have written it: sorted, 2-space, newline.
        fs::write(
            trust_file(root.path()),
            "{\n  \"zz\": false,\n  \"aa\": true\n}\n",
        )
        .expect("seed trust.json");
        trust_project(root.path(), &ws).expect("first write");
        trust_project(root.path(), &ws).expect("second (idempotent) write");
        // Trusting an unrelated second project keeps both plus the seeds.
        trust_project(root.path(), &other).expect("third write");
        let text = fs::read_to_string(trust_file(root.path())).expect("read trust.json");
        // Key order matches Pi's sorted write: `/` (0x2F) sorts before
        // letters, so path keys precede the seeded `aa`/`zz` keys — the same
        // order JS `Object.keys().sort()` produces.
        assert_eq!(
            text,
            format!(
                "{{\n  {}: true,\n  {}: true,\n  \"aa\": true,\n  \"zz\": false\n}}\n",
                quoted_key(&other),
                quoted_key(&ws),
            )
        );
        assert!(!root.path().join("trust.json.lock").exists());
    }

    #[test]
    fn trust_project_recovers_from_stale_lock_and_empty_file() {
        let root = agent_root();
        let ws = workspace_under(root.path(), "proj");
        // A crashed holder left an 11s-old lock dir and a zero-byte store.
        let lock_dir = root.path().join("trust.json.lock");
        fs::create_dir(&lock_dir).expect("seed stale lock");
        backdate_mtime(&lock_dir, Duration::from_millis(LOCK_STALE_MS + 1000));
        fs::write(trust_file(root.path()), "").expect("seed empty trust.json");
        trust_project(root.path(), &ws).expect("write past stale lock");
        let text = fs::read_to_string(trust_file(root.path())).expect("read trust.json");
        assert_eq!(text, format!("{{\n  {}: true\n}}\n", quoted_key(&ws)));
        assert!(!lock_dir.exists());
    }

    #[test]
    fn is_project_trusted_walks_parents_with_nearest_decision() {
        let root = agent_root();
        let parent = workspace_under(root.path(), "parent");
        let child = workspace_under(&parent, "child");
        // Trusted parent → child inherits trust.
        trust_project(root.path(), &parent).expect("trust parent");
        assert!(is_project_trusted(root.path(), &child));
        assert!(is_project_trusted(root.path(), &parent));
        // A nearer explicit false overrides the trusted parent...
        fs::write(
            trust_file(root.path()),
            format!(
                "{{\n  {}: true,\n  {}: false\n}}\n",
                quoted_key(&parent),
                quoted_key(&child)
            ),
        )
        .expect("seed override");
        assert!(!is_project_trusted(root.path(), &child));
        // ...and null entries are skipped, so the parent decision applies.
        fs::write(
            trust_file(root.path()),
            format!(
                "{{\n  {}: true,\n  {}: null\n}}\n",
                quoted_key(&parent),
                quoted_key(&child)
            ),
        )
        .expect("seed null");
        assert!(is_project_trusted(root.path(), &child));
        // No entries at all → untrusted.
        fs::remove_file(trust_file(root.path())).expect("remove trust.json");
        assert!(!is_project_trusted(root.path(), &child));
    }

    #[test]
    fn canonical_trust_key_strips_windows_verbatim_prefix_on_fallback() {
        // canonicalize fails (path does not exist here), so the fallback must
        // still strip the verbatim prefix exactly like the launch path does.
        assert_eq!(
            canonical_trust_key(Path::new(r"\\?\C:\workspace")),
            r"C:\workspace".to_string()
        );
    }
    #[test]
    fn a_dead_owner_marker_makes_the_lock_reapable_immediately() {
        let root = agent_root();
        let lock_dir = root.path().join("trust.json.lock");
        fs::create_dir(&lock_dir).expect("seed leftover lock");
        // A pid far beyond the host's pid_max: kill(pid, 0) answers ESRCH.
        fs::write(lock_owner_file(root.path()), "400000").expect("seed dead owner");

        assert!(lock_is_reapable(root.path(), &lock_dir));
        // The whole acquire path must not wait out the 10s staleness: a
        // reaping acquire finishes immediately.
        let started = std::time::Instant::now();
        let result = with_trust_lock(root.path(), || Ok("held"));
        assert_eq!(result.expect("acquire reaps the corpse"), "held");
        assert!(
            started.elapsed() < Duration::from_secs(2),
            "dead-owner reaping must be immediate, took {:?}",
            started.elapsed()
        );
        assert!(
            !lock_dir.exists(),
            "lock released after the critical section"
        );
        assert!(
            !lock_owner_file(root.path()).exists(),
            "owner marker removed with the lock"
        );
    }

    #[test]
    fn a_live_owner_marker_protects_a_held_lock_from_reaping() {
        let root = agent_root();
        let lock_dir = root.path().join("trust.json.lock");
        fs::create_dir(&lock_dir).expect("seed held lock");
        // This test process is alive by definition.
        fs::write(lock_owner_file(root.path()), std::process::id().to_string())
            .expect("seed live owner");

        // Live owner is authoritative even past the mtime staleness window:
        // a live holder must never be torn.
        backdate_mtime(&lock_dir, Duration::from_secs(30));
        assert!(!lock_is_reapable(root.path(), &lock_dir));
    }

    #[test]
    fn sweep_after_pi_kill_only_takes_an_aged_lock() {
        let root = agent_root();
        let lock_dir = root.path().join("trust.json.lock");
        fs::create_dir(&lock_dir).expect("seed leftover lock");

        // Fresh: a live writer may hold it — the mtime guard leaves it alone.
        let metadata = fs::metadata(&lock_dir).expect("lock metadata");
        let age = metadata
            .modified()
            .ok()
            .and_then(|mtime| SystemTime::now().duration_since(mtime).ok())
            .unwrap_or(Duration::ZERO);
        assert!(
            age < Duration::from_millis(LOCK_LOCK_SWEEP_MIN_AGE_MS),
            "precondition: seeded lock is fresh"
        );

        // Aged: a corpse from a killed Pi — the sweep's own guard takes it.
        backdate_mtime(&lock_dir, Duration::from_secs(2));
        // The pub sweep resolves the REAL agent root; test the same guard +
        // reap pair it applies.
        let aged = fs::metadata(&lock_dir)
            .expect("lock metadata")
            .modified()
            .ok()
            .and_then(|mtime| SystemTime::now().duration_since(mtime).ok())
            .unwrap_or(Duration::ZERO)
            >= Duration::from_millis(LOCK_LOCK_SWEEP_MIN_AGE_MS);
        assert!(aged, "precondition: backdated lock is aged");
        assert!(reap_lock(root.path(), &lock_dir));
        assert!(!lock_dir.exists());
    }
}
