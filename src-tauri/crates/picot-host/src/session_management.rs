// ABOUTME: Discovers every Pi project session for the Settings session manager.
// ABOUTME: Read-only scan plus non-overwriting archive moves; no session history is rewritten.
use serde::de::{self, DeserializeSeed, Deserializer, MapAccess, SeqAccess, Visitor};
use serde::Serialize;
use serde_json::Value;
use std::borrow::Cow;
use std::fmt;
use std::fs;
use std::io::{BufRead, BufReader};
use std::path::{Component, Path, PathBuf};

/// Archive root, relative to the Pi session store root. Every session scan that
/// feeds a list, a search, or a cost count must skip it.
pub const ARCHIVE_DIR: &str = "archive";
/// Picot's legacy trash staging directory; sessions there are already removed.
const TRASH_DIR: &str = ".picot-session-trash";
/// pi-subagents writes run artifacts next to the sessions they belong to.
const ARTIFACTS_DIR: &str = "subagent-artifacts";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum SessionKind {
    /// A session created by the user in a project.
    Main,
    /// A pi-subagents child session whose parent link is verified.
    Child,
    /// A record whose parent link cannot be trusted.
    Orphan,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum ProjectDirStatus {
    Available,
    Missing,
    Denied,
    Error,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ManagedSession {
    pub path: String,
    /// JSONL file size in bytes from metadata of the authorized path. `None`
    /// when the file vanished or cannot be inspected, so the UI never fakes 0.
    pub size_bytes: Option<u64>,
    /// Resolved display name, or `None` when the session has no name yet.
    pub name: Option<String>,
    pub kind: SessionKind,
    /// Verified parent session file, absolute. Only set for `Child` records.
    pub parent_path: Option<String>,
    pub created_at: Option<String>,
    /// Latest user/assistant message time in epoch milliseconds. `None` means
    /// "time unknown": such a record is excluded from time filters.
    pub last_activity_ms: Option<i64>,
    /// First user message, capped at 200 characters **for the list row only**.
    /// The detail view and the handoff read the full text.
    pub first_message_preview: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ManagedProject {
    /// Project path recorded in the session header, not a bucket name.
    pub path: Option<String>,
    pub dir_status: ProjectDirStatus,
    pub sessions: Vec<ManagedSession>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ArchiveOutcome {
    pub path: String,
    pub ok: bool,
    pub error: Option<String>,
}

#[derive(Debug, PartialEq, Eq)]
struct ScannedSession {
    kind: Option<SessionKind>,
    parent_path: Option<String>,
    created_at: Option<String>,
    name: Option<String>,
    first_message: Option<String>,
    cwd: Option<String>,
    parent_session: Option<String>,
    last_activity_ms: Option<i64>,
}

/// The roots a session-management operation may touch: the Pi session store plus
/// every configured pi-subagents child root. Every read and every write is
/// checked against these roots with canonical paths, so a symlink cannot walk a
/// scan or an archive move out of the declared scope.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SessionScope {
    root: PathBuf,
    child_roots: Vec<PathBuf>,
}

impl SessionScope {
    pub fn new(root: &Path, child_roots: &[PathBuf]) -> Self {
        Self {
            root: root.to_path_buf(),
            child_roots: child_roots.to_vec(),
        }
    }

    pub fn root(&self) -> &Path {
        &self.root
    }

    pub fn child_roots(&self) -> &[PathBuf] {
        &self.child_roots
    }

    /// The root that owns `file`, canonical, or `None` when it is out of scope
    /// (including anything inside `archive/` or the trash staging directory).
    pub fn owner_root(&self, file: &Path) -> Option<PathBuf> {
        let canonical = fs::canonicalize(file).ok()?;
        for root in self.roots() {
            let Ok(root) = fs::canonicalize(&root) else {
                continue;
            };
            let Ok(relative) = canonical.strip_prefix(&root) else {
                continue;
            };
            let excluded = relative
                .components()
                .next()
                .and_then(|first| match first {
                    Component::Normal(name) => Some(name.to_string_lossy().into_owned()),
                    _ => None,
                })
                .is_some_and(|first| first == ARCHIVE_DIR || first == TRASH_DIR);
            if excluded {
                return None;
            }
            return Some(root);
        }
        None
    }

    pub fn contains(&self, file: &Path) -> bool {
        self.owner_root(file).is_some()
    }

    fn roots(&self) -> Vec<PathBuf> {
        std::iter::once(self.root.clone())
            .chain(self.child_roots.iter().cloned())
            .collect()
    }
}

/// Traversal guard: `true` only for a directory that still canonicalizes inside
/// one of the scope roots.
fn dir_in_scope(scope: &SessionScope, dir: &Path) -> bool {
    let Ok(canonical) = fs::canonicalize(dir) else {
        return false;
    };
    scope.roots().iter().any(|root| {
        fs::canonicalize(root).is_ok_and(|root| {
            canonical.starts_with(&root)
                && !canonical
                    .strip_prefix(&root)
                    .ok()
                    .and_then(|relative| relative.components().next())
                    .is_some_and(|first| {
                        matches!(first, Component::Normal(name)
                            if name == ARCHIVE_DIR || name == TRASH_DIR)
                    })
        })
    })
}

/// Scan the Pi session store and group every discoverable session by the
/// project path recorded in its header. Bucket names are never authoritative.
pub fn scan(root: &Path) -> Result<Vec<ManagedProject>, String> {
    scan_with_child_roots(root, &[])
}

/// Scope-aware scan: every directory and file is validated against the scope, so
/// a symlinked run directory or file that escapes the declared roots is skipped.
pub fn scan_scope(scope: &SessionScope) -> Result<Vec<ManagedProject>, String> {
    scan_inner(scope.root(), scope.child_roots(), Some(scope))
}

/// Same scan plus the configured pi-subagents child roots. Records there are
/// only trusted as children when their declared parent is a session found in
/// the main store; nothing outside the declared roots is ever followed.
pub fn scan_with_child_roots(
    root: &Path,
    child_roots: &[PathBuf],
) -> Result<Vec<ManagedProject>, String> {
    scan_inner(root, child_roots, None)
}

/// Upper bound on session-scan workers. Measured against 2/4/8 on the synthetic
/// large store; also capped by available parallelism and the bucket count in
/// [`map_buckets`].
const SCAN_WORKER_LIMIT: usize = 8;

fn scan_worker_limit() -> usize {
    std::thread::available_parallelism()
        .map(|count| count.get())
        .unwrap_or(1)
        .min(SCAN_WORKER_LIMIT)
}

/// Scan one bucket's top-level files and nested `<parent>/<run>/run-0` children.
/// Kept as a pure per-bucket unit so workers write only to their own result vec.
fn scan_bucket(
    bucket: &Path,
    scope: Option<&SessionScope>,
) -> Result<Vec<(PathBuf, ScannedSession)>, String> {
    let mut found: Vec<(PathBuf, ScannedSession)> = Vec::new();
    for path in read_jsonl(bucket, scope)? {
        if let Some(session) = read_session(&path) {
            found.push((path, session));
        }
    }
    for parent_dir in read_dirs(bucket, scope)? {
        let Some(parent_name) = parent_dir.file_name() else {
            continue;
        };
        let parent_file = bucket.join(format!("{}.jsonl", parent_name.to_string_lossy()));
        for run_dir in read_dirs(&parent_dir, scope)? {
            let run_session_dir = run_dir.join("run-0");
            for path in read_jsonl(&run_session_dir, scope)? {
                let Some(mut session) = read_session(&path) else {
                    continue;
                };
                let linked = session
                    .parent_session
                    .as_deref()
                    .map(PathBuf::from)
                    .is_some_and(|declared| same_file(&declared, &parent_file));
                if linked {
                    session.kind = Some(SessionKind::Child);
                    session.parent_path = Some(parent_file.to_string_lossy().into_owned());
                } else {
                    // Keep the record but never let an unverifiable relation
                    // drive a cascade.
                    session.kind = Some(SessionKind::Orphan);
                }
                found.push((path, session));
            }
        }
    }
    Ok(found)
}

/// Run `work` over `buckets` with at most `workers` scoped threads. Each worker
/// claims buckets from an atomic cursor and keeps its results local, so no lock
/// spans I/O or parsing. Completion order never matters: results are restored
/// to bucket order and the first error in bucket order wins. A panicking or
/// unstarted worker fails the whole map instead of contributing an empty result.
fn map_buckets<T, F>(buckets: &[PathBuf], workers: usize, work: F) -> Result<Vec<T>, String>
where
    T: Send,
    F: Fn(&Path) -> Result<T, String> + Sync,
{
    if buckets.is_empty() {
        return Ok(Vec::new());
    }
    let workers = workers.clamp(1, buckets.len());
    if workers == 1 {
        return buckets.iter().map(|bucket| work(bucket)).collect();
    }
    let next = std::sync::atomic::AtomicUsize::new(0);
    let mut per_worker: Vec<Vec<(usize, Result<T, String>)>> = Vec::with_capacity(workers);
    let mut spawn_failed = false;
    let mut panicked = false;
    std::thread::scope(|scope| {
        let mut handles = Vec::with_capacity(workers);
        for _ in 0..workers {
            let handle = std::thread::Builder::new()
                .name("session-scan".to_owned())
                .spawn_scoped(scope, || {
                    let mut results = Vec::new();
                    loop {
                        let index = next.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                        let Some(bucket) = buckets.get(index) else {
                            break;
                        };
                        results.push((index, work(bucket)));
                    }
                    results
                });
            match handle {
                Ok(handle) => handles.push(handle),
                Err(_) => {
                    spawn_failed = true;
                    break;
                }
            }
        }
        for handle in handles {
            match handle.join() {
                Ok(results) => per_worker.push(results),
                Err(_) => panicked = true,
            }
        }
    });
    if spawn_failed {
        return Err("session scan worker failed to start".to_owned());
    }
    if panicked {
        return Err("session scan worker panicked".to_owned());
    }
    let mut results: Vec<(usize, Result<T, String>)> = per_worker.into_iter().flatten().collect();
    results.sort_unstable_by_key(|(index, _)| *index);
    results.into_iter().map(|(_, result)| result).collect()
}

fn scan_inner(
    root: &Path,
    child_roots: &[PathBuf],
    scope: Option<&SessionScope>,
) -> Result<Vec<ManagedProject>, String> {
    scan_inner_with_workers(root, child_roots, scope, scan_worker_limit())
}

fn scan_inner_with_workers(
    root: &Path,
    child_roots: &[PathBuf],
    scope: Option<&SessionScope>,
    workers: usize,
) -> Result<Vec<ManagedProject>, String> {
    let buckets = read_dirs(root, scope)?;
    let mut found: Vec<(PathBuf, ScannedSession)> =
        map_buckets(&buckets, workers, |bucket| scan_bucket(bucket, scope))?
            .into_iter()
            .flatten()
            .collect();
    for child_root in child_roots {
        let Ok(runs) = read_dirs(child_root, scope) else {
            continue;
        };
        for run in runs {
            let Ok(files) = read_jsonl(&run.join("run-0"), scope) else {
                continue;
            };
            for path in files {
                let Some(session) = read_session(&path) else {
                    continue;
                };
                let parent = session.parent_session.as_deref().map(PathBuf::from);
                let known_parent = parent.as_deref().and_then(|declared| {
                    found
                        .iter()
                        .map(|(known, _)| known)
                        .find(|known| same_file(known, declared))
                        .cloned()
                });
                let mut session = session;
                match known_parent {
                    Some(known) => {
                        session.kind = Some(SessionKind::Child);
                        session.parent_path = Some(known.to_string_lossy().into_owned());
                    }
                    None => session.kind = Some(SessionKind::Orphan),
                }
                found.push((path, session));
            }
        }
    }
    Ok(group_by_project(found))
}

fn group_by_project(found: Vec<(PathBuf, ScannedSession)>) -> Vec<ManagedProject> {
    let mut projects: Vec<ManagedProject> = Vec::new();
    for (path, session) in found {
        let project_path = session.cwd.clone();
        let kind = session.kind.unwrap_or(SessionKind::Main);
        let entry = ManagedSession {
            path: fs::canonicalize(&path)
                .unwrap_or_else(|_| path.clone())
                .to_string_lossy()
                .into_owned(),
            size_bytes: session_file_size(&path),
            name: session.name.clone(),
            kind,
            parent_path: session.parent_path.clone(),
            created_at: session.created_at.clone(),
            last_activity_ms: session.last_activity_ms,
            first_message_preview: session.first_message.clone(),
        };
        match projects
            .iter_mut()
            .find(|project| project.path == project_path)
        {
            Some(project) => project.sessions.push(entry),
            None => projects.push(ManagedProject {
                dir_status: project_dir_status(project_path.as_deref()),
                path: project_path,
                sessions: vec![entry],
            }),
        }
    }
    for project in &mut projects {
        project.sessions.sort_by(|left, right| {
            right
                .last_activity_ms
                .unwrap_or(i64::MIN)
                .cmp(&left.last_activity_ms.unwrap_or(i64::MIN))
                .then_with(|| left.path.cmp(&right.path))
        });
    }
    projects.sort_by(|left, right| {
        let left_ms = left.sessions.first().and_then(|item| item.last_activity_ms);
        let right_ms = right
            .sessions
            .first()
            .and_then(|item| item.last_activity_ms);
        right_ms
            .unwrap_or(i64::MIN)
            .cmp(&left_ms.unwrap_or(i64::MIN))
            .then_with(|| left.path.cmp(&right.path))
    });
    projects
}

/// Size of an already-authorized session path; `None` when metadata is
/// unavailable so a vanished file is never reported as zero bytes.
fn session_file_size(path: &Path) -> Option<u64> {
    fs::metadata(path)
        .ok()
        .filter(|metadata| metadata.is_file())
        .map(|metadata| metadata.len())
}

/// Project directory state, probed independently of the workspace registry: a
/// missing directory is not the same fact as an unreadable one.
pub fn project_dir_status(path: Option<&str>) -> ProjectDirStatus {
    let Some(path) = path else {
        return ProjectDirStatus::Error;
    };
    match fs::metadata(path) {
        Ok(metadata) if metadata.is_dir() => ProjectDirStatus::Available,
        Ok(_) => ProjectDirStatus::Error,
        Err(error) => match error.kind() {
            std::io::ErrorKind::NotFound => ProjectDirStatus::Missing,
            std::io::ErrorKind::PermissionDenied => ProjectDirStatus::Denied,
            _ => ProjectDirStatus::Error,
        },
    }
}

fn read_dirs(root: &Path, scope: Option<&SessionScope>) -> Result<Vec<PathBuf>, String> {
    // Validate BEFORE `read_dir`: a symlinked directory that points outside the
    // scope must not even be enumerated.
    if scope.is_some_and(|scope| !dir_in_scope(scope, root)) {
        return Ok(Vec::new());
    }
    let entries = fs::read_dir(root).map_err(|error| error.to_string())?;
    let mut dirs = entries
        .filter_map(Result::ok)
        // `file_type` does not follow symlinks: a symlinked directory is only
        // descended into when its canonical target is still inside the scope.
        .filter(|entry| match entry.file_type() {
            Ok(kind) if kind.is_symlink() => {
                scope.is_some_and(|scope| dir_in_scope(scope, &entry.path()))
            }
            Ok(kind) => kind.is_dir(),
            Err(_) => false,
        })
        .filter(|entry| {
            let name = entry.file_name();
            let name = name.to_string_lossy();
            name != ARCHIVE_DIR
                && name != TRASH_DIR
                && name != ARTIFACTS_DIR
                && !name.starts_with('.')
        })
        .map(|entry| entry.path())
        .collect::<Vec<_>>();
    dirs.sort();
    Ok(dirs)
}

fn read_jsonl(dir: &Path, scope: Option<&SessionScope>) -> Result<Vec<PathBuf>, String> {
    // Same rule for files: the directory is checked before it is listed.
    if scope.is_some_and(|scope| !dir_in_scope(scope, dir)) {
        return Ok(Vec::new());
    }
    let Ok(entries) = fs::read_dir(dir) else {
        return Ok(Vec::new());
    };
    let mut files = entries
        .filter_map(Result::ok)
        .map(|entry| (entry.path(), entry.file_type()))
        .filter(|(path, kind)| {
            let is_file = kind.as_ref().is_ok_and(|kind| kind.is_file());
            // A symlinked session file is followed only when it resolves inside
            // the scope; the scan never reads a file outside its roots.
            let in_scope = scope.is_none_or(|scope| scope.contains(path));
            (is_file || kind.as_ref().is_ok_and(|kind| kind.is_symlink()))
                && in_scope
                && path.extension().is_some_and(|ext| ext == "jsonl")
        })
        .map(|(path, _)| path)
        .collect::<Vec<_>>();
    files.sort();
    Ok(files)
}

fn same_file(left: &Path, right: &Path) -> bool {
    match (fs::canonicalize(left), fs::canonicalize(right)) {
        (Ok(left), Ok(right)) => left == right,
        _ => false,
    }
}

fn iso_to_ms(value: &str) -> Option<i64> {
    chrono::DateTime::parse_from_rfc3339(value)
        .ok()
        .map(|time| time.timestamp_millis())
}

/// The full text of a message: every text block in order. Nothing is dropped,
/// so a decision or question inside a long message survives into the handoff.
fn message_text(entry: &Value) -> Option<String> {
    let content = entry.pointer("/message/content")?;
    let text = match content {
        Value::String(text) => text.clone(),
        Value::Array(blocks) => blocks
            .iter()
            .filter(|block| block.get("type").and_then(Value::as_str) == Some("text"))
            .filter_map(|block| block.get("text").and_then(Value::as_str))
            .collect::<Vec<_>>()
            .join("\n"),
        _ => return None,
    };
    (!text.is_empty()).then_some(text)
}

const FIRST_MESSAGE_PREVIEW_CAP: usize = 200;
const SIDEBAR_FIRST_MESSAGE_PREVIEW_CAP: usize = 120;

#[derive(Clone, Copy, PartialEq, Eq)]
enum PreviewFlavor {
    /// Settings catalog: every text block joined with newlines, capped at 200.
    Catalog,
    /// Sidebar visibility scan: first text block only, capped at 120, and an
    /// empty string stays `Some("")` (matching the historical `Value` path).
    Sidebar,
}

impl PreviewFlavor {
    fn cap(self) -> usize {
        match self {
            PreviewFlavor::Catalog => FIRST_MESSAGE_PREVIEW_CAP,
            PreviewFlavor::Sidebar => SIDEBAR_FIRST_MESSAGE_PREVIEW_CAP,
        }
    }
}

// Narrow projection parser: each line is still validated strictly like the
// `Value` path (recursion limit, escapes/surrogates, number ranges), but only
// the fields the catalog needs are copied into something owned. Unselected
// subtrees are walked via `deserialize_any` without building containers.

struct StrictSkip;

impl<'de> Visitor<'de> for StrictSkip {
    type Value = ();

    fn expecting(&self, formatter: &mut fmt::Formatter) -> fmt::Result {
        formatter.write_str("any valid JSON value")
    }

    fn visit_bool<E: de::Error>(self, _: bool) -> Result<(), E> {
        Ok(())
    }

    fn visit_i64<E: de::Error>(self, _: i64) -> Result<(), E> {
        Ok(())
    }

    fn visit_u64<E: de::Error>(self, _: u64) -> Result<(), E> {
        Ok(())
    }

    fn visit_f64<E: de::Error>(self, _: f64) -> Result<(), E> {
        Ok(())
    }

    fn visit_unit<E: de::Error>(self) -> Result<(), E> {
        Ok(())
    }

    fn visit_str<E: de::Error>(self, _: &str) -> Result<(), E> {
        Ok(())
    }

    fn visit_borrowed_str<E: de::Error>(self, _: &'de str) -> Result<(), E> {
        Ok(())
    }

    fn visit_string<E: de::Error>(self, _: String) -> Result<(), E> {
        Ok(())
    }

    fn visit_seq<A: SeqAccess<'de>>(self, seq: A) -> Result<(), A::Error> {
        skip_seq(seq)
    }

    fn visit_map<A: MapAccess<'de>>(self, map: A) -> Result<(), A::Error> {
        skip_map(map)
    }
}

fn skip_seq<'de, A: SeqAccess<'de>>(mut seq: A) -> Result<(), A::Error> {
    while seq.next_element_seed(StrictSkipSeed)?.is_some() {}
    Ok(())
}

fn skip_map<'de, A: MapAccess<'de>>(mut map: A) -> Result<(), A::Error> {
    while map.next_key_seed(StrictKeySeed)?.is_some() {
        map.next_value_seed(StrictSkipSeed)?;
    }
    Ok(())
}

struct StrictSkipSeed;

impl<'de> DeserializeSeed<'de> for StrictSkipSeed {
    type Value = ();

    fn deserialize<D: Deserializer<'de>>(self, deserializer: D) -> Result<(), D::Error> {
        deserializer.deserialize_any(StrictSkip)
    }
}

struct StrictKeySeed;

impl<'de> DeserializeSeed<'de> for StrictKeySeed {
    type Value = ();

    fn deserialize<D: Deserializer<'de>>(self, deserializer: D) -> Result<(), D::Error> {
        deserializer.deserialize_str(StrictKey)
    }
}

struct StrictKey;

impl<'de> Visitor<'de> for StrictKey {
    type Value = ();

    fn expecting(&self, formatter: &mut fmt::Formatter) -> fmt::Result {
        formatter.write_str("a string key")
    }

    fn visit_str<E: de::Error>(self, _: &str) -> Result<(), E> {
        Ok(())
    }

    fn visit_borrowed_str<E: de::Error>(self, _: &'de str) -> Result<(), E> {
        Ok(())
    }

    fn visit_string<E: de::Error>(self, _: String) -> Result<(), E> {
        Ok(())
    }
}

struct CowStrOptSeed;

impl<'de> DeserializeSeed<'de> for CowStrOptSeed {
    type Value = Option<Cow<'de, str>>;

    fn deserialize<D: Deserializer<'de>>(self, deserializer: D) -> Result<Self::Value, D::Error> {
        deserializer.deserialize_any(CowStrOpt)
    }
}

struct CowStrOpt;

impl<'de> Visitor<'de> for CowStrOpt {
    type Value = Option<Cow<'de, str>>;

    fn expecting(&self, formatter: &mut fmt::Formatter) -> fmt::Result {
        formatter.write_str("any valid JSON value")
    }

    fn visit_borrowed_str<E: de::Error>(self, value: &'de str) -> Result<Self::Value, E> {
        Ok(Some(Cow::Borrowed(value)))
    }

    fn visit_str<E: de::Error>(self, value: &str) -> Result<Self::Value, E> {
        Ok(Some(Cow::Owned(value.to_owned())))
    }

    fn visit_string<E: de::Error>(self, value: String) -> Result<Self::Value, E> {
        Ok(Some(Cow::Owned(value)))
    }

    fn visit_bool<E: de::Error>(self, _: bool) -> Result<Self::Value, E> {
        Ok(None)
    }

    fn visit_i64<E: de::Error>(self, _: i64) -> Result<Self::Value, E> {
        Ok(None)
    }

    fn visit_u64<E: de::Error>(self, _: u64) -> Result<Self::Value, E> {
        Ok(None)
    }

    fn visit_f64<E: de::Error>(self, _: f64) -> Result<Self::Value, E> {
        Ok(None)
    }

    fn visit_unit<E: de::Error>(self) -> Result<Self::Value, E> {
        Ok(None)
    }

    fn visit_seq<A: SeqAccess<'de>>(self, seq: A) -> Result<Self::Value, A::Error> {
        skip_seq(seq)?;
        Ok(None)
    }

    fn visit_map<A: MapAccess<'de>>(self, map: A) -> Result<Self::Value, A::Error> {
        skip_map(map)?;
        Ok(None)
    }
}

struct I64OptSeed;

impl<'de> DeserializeSeed<'de> for I64OptSeed {
    type Value = Option<i64>;

    fn deserialize<D: Deserializer<'de>>(self, deserializer: D) -> Result<Option<i64>, D::Error> {
        deserializer.deserialize_any(I64Opt)
    }
}

struct I64Opt;

impl<'de> Visitor<'de> for I64Opt {
    type Value = Option<i64>;

    fn expecting(&self, formatter: &mut fmt::Formatter) -> fmt::Result {
        formatter.write_str("any valid JSON value")
    }

    fn visit_i64<E: de::Error>(self, value: i64) -> Result<Option<i64>, E> {
        Ok(Some(value))
    }

    fn visit_u64<E: de::Error>(self, value: u64) -> Result<Option<i64>, E> {
        Ok(i64::try_from(value).ok())
    }

    fn visit_f64<E: de::Error>(self, _: f64) -> Result<Option<i64>, E> {
        Ok(None)
    }

    fn visit_bool<E: de::Error>(self, _: bool) -> Result<Option<i64>, E> {
        Ok(None)
    }

    fn visit_unit<E: de::Error>(self) -> Result<Option<i64>, E> {
        Ok(None)
    }

    fn visit_str<E: de::Error>(self, _: &str) -> Result<Option<i64>, E> {
        Ok(None)
    }

    fn visit_borrowed_str<E: de::Error>(self, _: &'de str) -> Result<Option<i64>, E> {
        Ok(None)
    }

    fn visit_string<E: de::Error>(self, _: String) -> Result<Option<i64>, E> {
        Ok(None)
    }

    fn visit_seq<A: SeqAccess<'de>>(self, seq: A) -> Result<Option<i64>, A::Error> {
        skip_seq(seq)?;
        Ok(None)
    }

    fn visit_map<A: MapAccess<'de>>(self, map: A) -> Result<Option<i64>, A::Error> {
        skip_map(map)?;
        Ok(None)
    }
}

fn capped_prefix(value: &str, cap: usize) -> String {
    value.chars().take(cap).collect()
}

struct CappedStrOptSeed {
    cap: usize,
}

impl<'de> DeserializeSeed<'de> for CappedStrOptSeed {
    type Value = Option<String>;

    fn deserialize<D: Deserializer<'de>>(
        self,
        deserializer: D,
    ) -> Result<Option<String>, D::Error> {
        deserializer.deserialize_any(CappedStrOpt { cap: self.cap })
    }
}

struct CappedStrOpt {
    cap: usize,
}

impl<'de> Visitor<'de> for CappedStrOpt {
    type Value = Option<String>;

    fn expecting(&self, formatter: &mut fmt::Formatter) -> fmt::Result {
        formatter.write_str("any valid JSON value")
    }

    fn visit_borrowed_str<E: de::Error>(self, value: &'de str) -> Result<Option<String>, E> {
        Ok(Some(capped_prefix(value, self.cap)))
    }

    fn visit_str<E: de::Error>(self, value: &str) -> Result<Option<String>, E> {
        Ok(Some(capped_prefix(value, self.cap)))
    }

    fn visit_string<E: de::Error>(self, value: String) -> Result<Option<String>, E> {
        Ok(Some(capped_prefix(&value, self.cap)))
    }

    fn visit_bool<E: de::Error>(self, _: bool) -> Result<Option<String>, E> {
        Ok(None)
    }

    fn visit_i64<E: de::Error>(self, _: i64) -> Result<Option<String>, E> {
        Ok(None)
    }

    fn visit_u64<E: de::Error>(self, _: u64) -> Result<Option<String>, E> {
        Ok(None)
    }

    fn visit_f64<E: de::Error>(self, _: f64) -> Result<Option<String>, E> {
        Ok(None)
    }

    fn visit_unit<E: de::Error>(self) -> Result<Option<String>, E> {
        Ok(None)
    }

    fn visit_seq<A: SeqAccess<'de>>(self, seq: A) -> Result<Option<String>, A::Error> {
        skip_seq(seq)?;
        Ok(None)
    }

    fn visit_map<A: MapAccess<'de>>(self, map: A) -> Result<Option<String>, A::Error> {
        skip_map(map)?;
        Ok(None)
    }
}

struct PreviewAcc {
    parts: usize,
    chars: usize,
    out: String,
}

impl PreviewAcc {
    fn new() -> Self {
        Self {
            parts: 0,
            chars: 0,
            out: String::new(),
        }
    }

    fn add(&mut self, part: &str) {
        if self.chars >= FIRST_MESSAGE_PREVIEW_CAP {
            return;
        }
        if self.parts > 0 {
            self.out.push('\n');
            self.chars += 1;
            if self.chars >= FIRST_MESSAGE_PREVIEW_CAP {
                return;
            }
        }
        self.parts += 1;
        for ch in part.chars() {
            if self.chars >= FIRST_MESSAGE_PREVIEW_CAP {
                break;
            }
            self.out.push(ch);
            self.chars += 1;
        }
    }

    fn finish(self) -> Option<String> {
        (!self.out.is_empty()).then_some(self.out)
    }
}

fn preview_from_string(text: &str) -> Option<String> {
    (!text.is_empty()).then(|| capped_prefix(text, FIRST_MESSAGE_PREVIEW_CAP))
}

struct ContentSeed {
    flavor: PreviewFlavor,
}

impl<'de> DeserializeSeed<'de> for ContentSeed {
    type Value = Option<String>;

    fn deserialize<D: Deserializer<'de>>(
        self,
        deserializer: D,
    ) -> Result<Option<String>, D::Error> {
        deserializer.deserialize_any(ContentProj {
            flavor: self.flavor,
        })
    }
}

struct ContentProj {
    flavor: PreviewFlavor,
}

impl<'de> Visitor<'de> for ContentProj {
    type Value = Option<String>;

    fn expecting(&self, formatter: &mut fmt::Formatter) -> fmt::Result {
        formatter.write_str("any valid JSON value")
    }

    fn visit_borrowed_str<E: de::Error>(self, value: &'de str) -> Result<Option<String>, E> {
        Ok(match self.flavor {
            PreviewFlavor::Catalog => preview_from_string(value),
            PreviewFlavor::Sidebar => Some(capped_prefix(value, self.flavor.cap())),
        })
    }

    fn visit_str<E: de::Error>(self, value: &str) -> Result<Option<String>, E> {
        Ok(match self.flavor {
            PreviewFlavor::Catalog => preview_from_string(value),
            PreviewFlavor::Sidebar => Some(capped_prefix(value, self.flavor.cap())),
        })
    }

    fn visit_string<E: de::Error>(self, value: String) -> Result<Option<String>, E> {
        Ok(match self.flavor {
            PreviewFlavor::Catalog => preview_from_string(&value),
            PreviewFlavor::Sidebar => Some(capped_prefix(&value, self.flavor.cap())),
        })
    }

    fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Option<String>, A::Error> {
        match self.flavor {
            PreviewFlavor::Catalog => {
                let mut acc = PreviewAcc::new();
                while let Some(block) = seq.next_element_seed(BlockSeed {
                    flavor: self.flavor,
                })? {
                    if block.is_text {
                        if let Some(part) = block.text {
                            acc.add(&part);
                        }
                    }
                }
                Ok(acc.finish())
            }
            PreviewFlavor::Sidebar => {
                // The historical sidebar scan took only the FIRST text block's
                // text, even when that text was absent/non-string (it did not
                // fall through to later text blocks).
                let mut first_text: Option<Option<String>> = None;
                while let Some(block) = seq.next_element_seed(BlockSeed {
                    flavor: self.flavor,
                })? {
                    if first_text.is_none() && block.is_text {
                        first_text = Some(block.text);
                    }
                }
                Ok(first_text.flatten())
            }
        }
    }

    fn visit_bool<E: de::Error>(self, _: bool) -> Result<Option<String>, E> {
        Ok(None)
    }

    fn visit_i64<E: de::Error>(self, _: i64) -> Result<Option<String>, E> {
        Ok(None)
    }

    fn visit_u64<E: de::Error>(self, _: u64) -> Result<Option<String>, E> {
        Ok(None)
    }

    fn visit_f64<E: de::Error>(self, _: f64) -> Result<Option<String>, E> {
        Ok(None)
    }

    fn visit_unit<E: de::Error>(self) -> Result<Option<String>, E> {
        Ok(None)
    }

    fn visit_map<A: MapAccess<'de>>(self, map: A) -> Result<Option<String>, A::Error> {
        skip_map(map)?;
        Ok(None)
    }
}

enum BlockKey {
    Type,
    Text,
    Other,
}

struct BlockKeySeed;

impl<'de> DeserializeSeed<'de> for BlockKeySeed {
    type Value = BlockKey;

    fn deserialize<D: Deserializer<'de>>(self, deserializer: D) -> Result<BlockKey, D::Error> {
        deserializer.deserialize_str(BlockKeyVisit)
    }
}

struct BlockKeyVisit;

impl<'de> Visitor<'de> for BlockKeyVisit {
    type Value = BlockKey;

    fn expecting(&self, formatter: &mut fmt::Formatter) -> fmt::Result {
        formatter.write_str("a string key")
    }

    fn visit_str<E: de::Error>(self, value: &str) -> Result<BlockKey, E> {
        Ok(block_key(value))
    }

    fn visit_borrowed_str<E: de::Error>(self, value: &'de str) -> Result<BlockKey, E> {
        Ok(block_key(value))
    }

    fn visit_string<E: de::Error>(self, value: String) -> Result<BlockKey, E> {
        Ok(block_key(&value))
    }
}

fn block_key(value: &str) -> BlockKey {
    match value {
        "type" => BlockKey::Type,
        "text" => BlockKey::Text,
        _ => BlockKey::Other,
    }
}

struct ProjectedBlock {
    is_text: bool,
    text: Option<String>,
}

struct BlockSeed {
    flavor: PreviewFlavor,
}

impl<'de> DeserializeSeed<'de> for BlockSeed {
    type Value = ProjectedBlock;

    fn deserialize<D: Deserializer<'de>>(
        self,
        deserializer: D,
    ) -> Result<ProjectedBlock, D::Error> {
        deserializer.deserialize_any(BlockProj {
            flavor: self.flavor,
        })
    }
}

struct BlockProj {
    flavor: PreviewFlavor,
}

impl<'de> Visitor<'de> for BlockProj {
    type Value = ProjectedBlock;

    fn expecting(&self, formatter: &mut fmt::Formatter) -> fmt::Result {
        formatter.write_str("any valid JSON value")
    }

    fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<ProjectedBlock, A::Error> {
        let mut kind: Option<Cow<'de, str>> = None;
        let mut text: Option<String> = None;
        while let Some(key) = map.next_key_seed(BlockKeySeed)? {
            match key {
                BlockKey::Type => kind = map.next_value_seed(CowStrOptSeed)?,
                BlockKey::Text => {
                    text = map.next_value_seed(CappedStrOptSeed {
                        cap: self.flavor.cap(),
                    })?;
                }
                BlockKey::Other => map.next_value_seed(StrictSkipSeed)?,
            }
        }
        let is_text = kind.as_deref() == Some("text");
        Ok(ProjectedBlock {
            is_text,
            text: if is_text { text } else { None },
        })
    }

    fn visit_seq<A: SeqAccess<'de>>(self, seq: A) -> Result<ProjectedBlock, A::Error> {
        skip_seq(seq)?;
        Ok(ProjectedBlock {
            is_text: false,
            text: None,
        })
    }

    fn visit_bool<E: de::Error>(self, _: bool) -> Result<ProjectedBlock, E> {
        Ok(ProjectedBlock {
            is_text: false,
            text: None,
        })
    }

    fn visit_i64<E: de::Error>(self, _: i64) -> Result<ProjectedBlock, E> {
        Ok(ProjectedBlock {
            is_text: false,
            text: None,
        })
    }

    fn visit_u64<E: de::Error>(self, _: u64) -> Result<ProjectedBlock, E> {
        Ok(ProjectedBlock {
            is_text: false,
            text: None,
        })
    }

    fn visit_f64<E: de::Error>(self, _: f64) -> Result<ProjectedBlock, E> {
        Ok(ProjectedBlock {
            is_text: false,
            text: None,
        })
    }

    fn visit_unit<E: de::Error>(self) -> Result<ProjectedBlock, E> {
        Ok(ProjectedBlock {
            is_text: false,
            text: None,
        })
    }

    fn visit_str<E: de::Error>(self, _: &str) -> Result<ProjectedBlock, E> {
        Ok(ProjectedBlock {
            is_text: false,
            text: None,
        })
    }

    fn visit_borrowed_str<E: de::Error>(self, _: &'de str) -> Result<ProjectedBlock, E> {
        Ok(ProjectedBlock {
            is_text: false,
            text: None,
        })
    }

    fn visit_string<E: de::Error>(self, _: String) -> Result<ProjectedBlock, E> {
        Ok(ProjectedBlock {
            is_text: false,
            text: None,
        })
    }
}

pub(crate) struct MessageProj<'de> {
    pub(crate) role: Option<Cow<'de, str>>,
    timestamp: Option<i64>,
    pub(crate) preview: Option<String>,
}

enum MessageKey {
    Role,
    Timestamp,
    Content,
    Other,
}

struct MessageKeySeed;

impl<'de> DeserializeSeed<'de> for MessageKeySeed {
    type Value = MessageKey;

    fn deserialize<D: Deserializer<'de>>(self, deserializer: D) -> Result<MessageKey, D::Error> {
        deserializer.deserialize_str(MessageKeyVisit)
    }
}

struct MessageKeyVisit;

impl<'de> Visitor<'de> for MessageKeyVisit {
    type Value = MessageKey;

    fn expecting(&self, formatter: &mut fmt::Formatter) -> fmt::Result {
        formatter.write_str("a string key")
    }

    fn visit_str<E: de::Error>(self, value: &str) -> Result<MessageKey, E> {
        Ok(message_key(value))
    }

    fn visit_borrowed_str<E: de::Error>(self, value: &'de str) -> Result<MessageKey, E> {
        Ok(message_key(value))
    }

    fn visit_string<E: de::Error>(self, value: String) -> Result<MessageKey, E> {
        Ok(message_key(&value))
    }
}

fn message_key(value: &str) -> MessageKey {
    match value {
        "role" => MessageKey::Role,
        "timestamp" => MessageKey::Timestamp,
        "content" => MessageKey::Content,
        _ => MessageKey::Other,
    }
}

struct MessageSeed {
    want_preview: bool,
    flavor: PreviewFlavor,
}

impl<'de> DeserializeSeed<'de> for MessageSeed {
    type Value = Option<MessageProj<'de>>;

    fn deserialize<D: Deserializer<'de>>(self, deserializer: D) -> Result<Self::Value, D::Error> {
        deserializer.deserialize_any(MessageProjVisit {
            want_preview: self.want_preview,
            flavor: self.flavor,
        })
    }
}

struct MessageProjVisit {
    want_preview: bool,
    flavor: PreviewFlavor,
}

impl<'de> Visitor<'de> for MessageProjVisit {
    type Value = Option<MessageProj<'de>>;

    fn expecting(&self, formatter: &mut fmt::Formatter) -> fmt::Result {
        formatter.write_str("any valid JSON value")
    }

    fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
        let mut role: Option<Cow<'de, str>> = None;
        let mut timestamp: Option<i64> = None;
        let mut preview: Option<String> = None;
        while let Some(key) = map.next_key_seed(MessageKeySeed)? {
            match key {
                MessageKey::Role => role = map.next_value_seed(CowStrOptSeed)?,
                MessageKey::Timestamp => timestamp = map.next_value_seed(I64OptSeed)?,
                MessageKey::Content => {
                    preview = if self.want_preview {
                        map.next_value_seed(ContentSeed {
                            flavor: self.flavor,
                        })?
                    } else {
                        map.next_value_seed(StrictSkipSeed)?;
                        None
                    };
                }
                MessageKey::Other => map.next_value_seed(StrictSkipSeed)?,
            }
        }
        Ok(Some(MessageProj {
            role,
            timestamp,
            preview,
        }))
    }

    fn visit_seq<A: SeqAccess<'de>>(self, seq: A) -> Result<Self::Value, A::Error> {
        skip_seq(seq)?;
        Ok(None)
    }

    fn visit_bool<E: de::Error>(self, _: bool) -> Result<Self::Value, E> {
        Ok(None)
    }

    fn visit_i64<E: de::Error>(self, _: i64) -> Result<Self::Value, E> {
        Ok(None)
    }

    fn visit_u64<E: de::Error>(self, _: u64) -> Result<Self::Value, E> {
        Ok(None)
    }

    fn visit_f64<E: de::Error>(self, _: f64) -> Result<Self::Value, E> {
        Ok(None)
    }

    fn visit_unit<E: de::Error>(self) -> Result<Self::Value, E> {
        Ok(None)
    }

    fn visit_str<E: de::Error>(self, _: &str) -> Result<Self::Value, E> {
        Ok(None)
    }

    fn visit_borrowed_str<E: de::Error>(self, _: &'de str) -> Result<Self::Value, E> {
        Ok(None)
    }

    fn visit_string<E: de::Error>(self, _: String) -> Result<Self::Value, E> {
        Ok(None)
    }
}

#[derive(Default)]
pub(crate) struct LineProj<'de> {
    pub(crate) kind: Option<Cow<'de, str>>,
    pub(crate) id: Option<Cow<'de, str>>,
    pub(crate) timestamp: Option<Cow<'de, str>>,
    pub(crate) cwd: Option<Cow<'de, str>>,
    pub(crate) parent_session: Option<Cow<'de, str>>,
    pub(crate) name: Option<Cow<'de, str>>,
    pub(crate) message: Option<MessageProj<'de>>,
}

enum LineKey {
    Type,
    Id,
    Timestamp,
    Cwd,
    ParentSession,
    Name,
    Message,
    Other,
}

struct LineKeySeed;

impl<'de> DeserializeSeed<'de> for LineKeySeed {
    type Value = LineKey;

    fn deserialize<D: Deserializer<'de>>(self, deserializer: D) -> Result<LineKey, D::Error> {
        deserializer.deserialize_str(LineKeyVisit)
    }
}

struct LineKeyVisit;

impl<'de> Visitor<'de> for LineKeyVisit {
    type Value = LineKey;

    fn expecting(&self, formatter: &mut fmt::Formatter) -> fmt::Result {
        formatter.write_str("a string key")
    }

    fn visit_str<E: de::Error>(self, value: &str) -> Result<LineKey, E> {
        Ok(line_key(value))
    }

    fn visit_borrowed_str<E: de::Error>(self, value: &'de str) -> Result<LineKey, E> {
        Ok(line_key(value))
    }

    fn visit_string<E: de::Error>(self, value: String) -> Result<LineKey, E> {
        Ok(line_key(&value))
    }
}

fn line_key(value: &str) -> LineKey {
    match value {
        "type" => LineKey::Type,
        "id" => LineKey::Id,
        "timestamp" => LineKey::Timestamp,
        "cwd" => LineKey::Cwd,
        "parentSession" => LineKey::ParentSession,
        "name" => LineKey::Name,
        "message" => LineKey::Message,
        _ => LineKey::Other,
    }
}

struct LineVisit {
    want_preview: bool,
    flavor: PreviewFlavor,
}

impl<'de> Visitor<'de> for LineVisit {
    type Value = LineProj<'de>;

    fn expecting(&self, formatter: &mut fmt::Formatter) -> fmt::Result {
        formatter.write_str("any valid JSON value")
    }

    fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<LineProj<'de>, A::Error> {
        let mut line = LineProj::default();
        while let Some(key) = map.next_key_seed(LineKeySeed)? {
            match key {
                LineKey::Type => line.kind = map.next_value_seed(CowStrOptSeed)?,
                LineKey::Id => line.id = map.next_value_seed(CowStrOptSeed)?,
                LineKey::Timestamp => line.timestamp = map.next_value_seed(CowStrOptSeed)?,
                LineKey::Cwd => line.cwd = map.next_value_seed(CowStrOptSeed)?,
                LineKey::ParentSession => {
                    line.parent_session = map.next_value_seed(CowStrOptSeed)?;
                }
                LineKey::Name => line.name = map.next_value_seed(CowStrOptSeed)?,
                LineKey::Message => {
                    line.message = map.next_value_seed(MessageSeed {
                        want_preview: self.want_preview,
                        flavor: self.flavor,
                    })?;
                }
                LineKey::Other => map.next_value_seed(StrictSkipSeed)?,
            }
        }
        Ok(line)
    }

    fn visit_seq<A: SeqAccess<'de>>(self, seq: A) -> Result<LineProj<'de>, A::Error> {
        skip_seq(seq)?;
        Ok(LineProj::default())
    }

    fn visit_bool<E: de::Error>(self, _: bool) -> Result<LineProj<'de>, E> {
        Ok(LineProj::default())
    }

    fn visit_i64<E: de::Error>(self, _: i64) -> Result<LineProj<'de>, E> {
        Ok(LineProj::default())
    }

    fn visit_u64<E: de::Error>(self, _: u64) -> Result<LineProj<'de>, E> {
        Ok(LineProj::default())
    }

    fn visit_f64<E: de::Error>(self, _: f64) -> Result<LineProj<'de>, E> {
        Ok(LineProj::default())
    }

    fn visit_unit<E: de::Error>(self) -> Result<LineProj<'de>, E> {
        Ok(LineProj::default())
    }

    fn visit_str<E: de::Error>(self, _: &str) -> Result<LineProj<'de>, E> {
        Ok(LineProj::default())
    }

    fn visit_borrowed_str<E: de::Error>(self, _: &'de str) -> Result<LineProj<'de>, E> {
        Ok(LineProj::default())
    }

    fn visit_string<E: de::Error>(self, _: String) -> Result<LineProj<'de>, E> {
        Ok(LineProj::default())
    }
}

fn project_line<'de>(line: &'de str, want_preview: bool) -> Option<LineProj<'de>> {
    project_line_with(line, want_preview, PreviewFlavor::Catalog)
}

/// Sidebar visibility scan entry point: same strict validation as the catalog
/// projection, with the sidebar's narrower preview semantics.
pub(crate) fn project_sidebar_line<'de>(
    line: &'de str,
    want_preview: bool,
) -> Option<LineProj<'de>> {
    project_line_with(line, want_preview, PreviewFlavor::Sidebar)
}

fn project_line_with<'de>(
    line: &'de str,
    want_preview: bool,
    flavor: PreviewFlavor,
) -> Option<LineProj<'de>> {
    let mut deserializer = serde_json::Deserializer::from_str(line);
    let projection = Deserializer::deserialize_any(
        &mut deserializer,
        LineVisit {
            want_preview,
            flavor,
        },
    )
    .ok()?;
    deserializer.end().ok()?;
    Some(projection)
}

fn read_session(path: &Path) -> Option<ScannedSession> {
    let file = fs::File::open(path).ok()?;
    let mut id: Option<String> = None;
    let mut created_at: Option<String> = None;
    let mut name: Option<String> = None;
    let mut cwd: Option<String> = None;
    let mut parent_session: Option<String> = None;
    let mut first_message: Option<String> = None;
    let mut last_activity_ms: Option<i64> = None;
    for line in BufReader::new(file).lines() {
        // A corrupt tail must not discard the records already collected.
        let Ok(line) = line else { break };
        if line.trim().is_empty() {
            continue;
        }
        let Some(entry) = project_line(&line, first_message.is_none()) else {
            continue;
        };
        let LineProj {
            kind,
            id: line_id,
            timestamp: line_timestamp,
            cwd: line_cwd,
            parent_session: line_parent_session,
            name: line_name,
            message,
        } = entry;
        match kind.as_deref() {
            Some("session") => {
                id = line_id
                    .filter(|value| !value.is_empty())
                    .map(Cow::into_owned);
                created_at = line_timestamp.map(Cow::into_owned);
                cwd = line_cwd.map(Cow::into_owned);
                parent_session = line_parent_session.map(Cow::into_owned);
                if let Some(header_name) = line_name
                    .map(|value| value.trim().to_owned())
                    .filter(|value| !value.is_empty())
                {
                    name = Some(header_name);
                }
            }
            // Pi's naming rule: every `session_info` restates the name and the
            // latest one wins, so the whole file is scanned.
            Some("session_info") => {
                name = line_name
                    .map(|value| value.trim().to_owned())
                    .filter(|value| !value.is_empty());
            }
            Some("message") => {
                let role = message.as_ref().and_then(|message| message.role.as_deref());
                if !matches!(role, Some("user") | Some("assistant")) {
                    continue;
                }
                let stamp = line_timestamp
                    .as_deref()
                    .and_then(iso_to_ms)
                    .or_else(|| message.as_ref().and_then(|message| message.timestamp));
                if let Some(stamp) = stamp {
                    last_activity_ms = Some(last_activity_ms.map_or(stamp, |best| best.max(stamp)));
                }
                if role == Some("user") && first_message.is_none() {
                    first_message = message.as_ref().and_then(|message| message.preview.clone());
                }
            }
            _ => {}
        }
    }
    // A record without a header is not a session file.
    id?;
    // The spec's fallback: a session with no user/assistant message time uses
    // its creation time, so it stays time-filterable. Only a record with
    // neither time stays `None` ("time unknown").
    if last_activity_ms.is_none() {
        last_activity_ms = created_at.as_deref().and_then(iso_to_ms);
    }
    Some(ScannedSession {
        kind: None,
        parent_path: None,
        created_at,
        name,
        first_message,
        cwd,
        parent_session,
        last_activity_ms,
    })
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ArchivePlanItem {
    pub path: String,
    pub name: Option<String>,
    pub kind: SessionKind,
    /// Parent session that pulled this record into the selection.
    pub cascaded_from: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ArchiveSkipped {
    pub path: String,
    pub reason: &'static str,
}

/// Selection paths arrive canonical from the catalog; a direct caller may pass
/// another spelling of the same file, so lookups normalize both sides.
fn selection_key(path: &str) -> String {
    fs::canonicalize(path)
        .map(|path| path.to_string_lossy().into_owned())
        .unwrap_or_else(|_| path.to_owned())
}

/// Everything a selection will move: the requested paths plus the verified
/// children of every requested main session, so the whole group is reserved
/// before any protection snapshot is taken.
pub fn archive_candidates(projects: &[ManagedProject], requested: &[String]) -> Vec<String> {
    let mut candidates: std::collections::BTreeSet<String> = std::collections::BTreeSet::new();
    let mut queue: std::collections::VecDeque<String> =
        requested.iter().map(|path| selection_key(path)).collect();
    while let Some(path) = queue.pop_front() {
        if !candidates.insert(path.clone()) {
            continue;
        }
        for session in projects.iter().flat_map(|project| project.sessions.iter()) {
            let child_of = session
                .parent_path
                .as_deref()
                .is_some_and(|parent| selection_key(parent) == path);
            if child_of {
                queue.push_back(session.path.clone());
            }
        }
    }
    candidates.into_iter().collect()
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ArchiveExecution {
    pub outcomes: Vec<ArchiveOutcome>,
    pub skipped: Vec<ArchiveSkipped>,
}

/// Execute an archive selection with the two guarantees the spec names:
/// the whole candidate group is reserved **before** the protection snapshot is
/// taken (so an open that finishes in between cannot be missed), and a candidate
/// that is being opened right now skips its group instead of moving without it.
pub fn archive_with_admission<F>(
    scope: &SessionScope,
    requested: &[String],
    protection: F,
) -> Result<ArchiveExecution, String>
where
    F: FnOnce() -> Result<std::collections::HashSet<String>, String>,
{
    let projects = scan_scope(scope)?;
    let candidates = archive_candidates(&projects, requested);
    let mut reservations = Vec::new();
    let mut busy = Vec::new();
    for candidate in &candidates {
        match Reservation::acquire(candidate) {
            Ok(reservation) => reservations.push(reservation),
            Err(error) => {
                busy.push(ArchiveSkipped {
                    path: candidate.clone(),
                    reason: "busy",
                });
                let _ = error;
            }
        }
    }
    // The snapshot is taken while the reservations are held: from here on no
    // open can complete for a candidate without the snapshot seeing it.
    // The snapshot must be trustworthy: a failure aborts before anything moves
    // and the reservations drop with this stack frame.
    let mut protected = protection()?;
    for entry in &busy {
        protected.insert(entry.path.clone());
    }
    let plan = plan_archive(&projects, requested, &protected);
    let mut outcomes = Vec::new();
    for item in &plan.items {
        outcomes.push(archive_file_with_scope(scope, &item.path));
    }
    let mut skipped = plan.skipped;
    for entry in busy {
        if !skipped.iter().any(|existing| existing.path == entry.path) {
            skipped.push(entry);
        }
    }
    drop(reservations);
    Ok(ArchiveExecution { outcomes, skipped })
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ArchivePlan {
    pub items: Vec<ArchivePlanItem>,
    pub skipped: Vec<ArchiveSkipped>,
}

/// Expand a user selection into what will actually move. A main session pulls
/// in every discovered child whose parent link was verified, including children
/// that the current filter hides. Protected records are skipped with a reason;
/// an unknown path is skipped rather than trusted.
pub fn plan_archive(
    projects: &[ManagedProject],
    requested: &[String],
    protected: &std::collections::HashSet<String>,
) -> ArchivePlan {
    let mut by_path: std::collections::HashMap<&str, &ManagedSession> =
        std::collections::HashMap::new();
    for session in projects.iter().flat_map(|project| project.sessions.iter()) {
        by_path.insert(session.path.as_str(), session);
    }
    let mut plan = ArchivePlan::default();
    let mut planned: std::collections::HashSet<&str> = std::collections::HashSet::new();
    // Selections arrive canonical from the catalog; a direct caller may spell the
    // same file differently, so both sides are normalized before lookup.
    let requested: Vec<String> = requested.iter().map(|path| selection_key(path)).collect();
    let mut queue: std::collections::VecDeque<(&str, Option<String>)> =
        requested.iter().map(|path| (path.as_str(), None)).collect();
    while let Some((path, cascaded_from)) = queue.pop_front() {
        if !planned.insert(path) {
            continue;
        }
        let Some(session) = by_path.get(path) else {
            plan.skipped.push(ArchiveSkipped {
                path: path.to_owned(),
                reason: "unknown",
            });
            continue;
        };
        let mut children: Vec<&ManagedSession> = projects
            .iter()
            .flat_map(|project| project.sessions.iter())
            .filter(|child| {
                child
                    .parent_path
                    .as_deref()
                    .is_some_and(|parent| selection_key(parent) == path)
            })
            .collect();
        children.sort_by(|left, right| left.path.cmp(&right.path));
        // A main session group is atomic: one open or running member blocks the
        // whole group, because archiving the parent would orphan it.
        if session.kind == SessionKind::Main
            && children.iter().any(|child| protected.contains(&child.path))
        {
            plan.skipped.push(ArchiveSkipped {
                path: path.to_owned(),
                reason: "group_protected",
            });
            continue;
        }
        if protected.contains(&session.path) {
            plan.skipped.push(ArchiveSkipped {
                path: path.to_owned(),
                reason: "protected",
            });
            continue;
        }
        plan.items.push(ArchivePlanItem {
            path: session.path.clone(),
            name: session.name.clone(),
            kind: session.kind,
            cascaded_from: cascaded_from.clone(),
        });
        for child in children {
            queue.push_back((child.path.as_str(), Some(path.to_owned())));
        }
    }
    plan
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TranscriptMessage {
    pub role: String,
    pub text: String,
    pub timestamp: Option<String>,
    /// `true` when `text` is shorter than the message on disk.
    pub truncated: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Transcript {
    pub messages: Vec<TranscriptMessage>,
    /// Older messages were left out entirely.
    pub truncated: bool,
    /// How many of the returned messages had their text shortened.
    pub truncated_messages: usize,
}

/// Bounded user/assistant transcript of one session file, newest messages kept.
/// Text is never shortened unless a per-message cap is requested, and both kinds
/// of truncation are reported instead of being presented as the whole history.
pub fn transcript_file(
    file: &Path,
    limit: usize,
    per_message_cap: Option<usize>,
) -> Result<Transcript, String> {
    let handle = fs::File::open(file).map_err(|error| error.to_string())?;
    let mut messages = Vec::new();
    for line in BufReader::new(handle).lines() {
        let Ok(line) = line else { break };
        if line.trim().is_empty() {
            continue;
        }
        let Ok(entry) = serde_json::from_str::<Value>(&line) else {
            continue;
        };
        if entry.get("type").and_then(Value::as_str) != Some("message") {
            continue;
        }
        let Some(role) = entry.pointer("/message/role").and_then(Value::as_str) else {
            continue;
        };
        if !matches!(role, "user" | "assistant") {
            continue;
        }
        let Some(full) = message_text(&entry) else {
            continue;
        };
        let mut text = full;
        let mut truncated = false;
        if let Some(cap) = per_message_cap {
            if text.chars().count() > cap {
                text = text.chars().take(cap).collect();
                truncated = true;
            }
        }
        messages.push(TranscriptMessage {
            role: role.to_owned(),
            text,
            timestamp: entry
                .get("timestamp")
                .and_then(Value::as_str)
                .map(str::to_owned),
            truncated,
        });
    }
    let dropped = messages.len() > limit;
    if dropped {
        messages.drain(..messages.len() - limit);
    }
    let truncated_messages = messages.iter().filter(|message| message.truncated).count();
    Ok(Transcript {
        messages,
        truncated: dropped,
        truncated_messages,
    })
}

/// Detail view: the last `limit` messages, full text.
pub fn transcript(file: &Path, limit: usize) -> Result<(Vec<TranscriptMessage>, bool), String> {
    let transcript = transcript_file(file, limit, None)?;
    Ok((transcript.messages, transcript.truncated))
}

/// Detail view with a per-message cap (long tool-heavy turns would otherwise
/// exceed the transport frame).
pub fn transcript_capped(
    file: &Path,
    limit: usize,
    cap: usize,
) -> Result<(Vec<TranscriptMessage>, bool), String> {
    let transcript = transcript_file(file, limit, Some(cap))?;
    Ok((transcript.messages, transcript.truncated))
}

/// Child-session roots configured for pi-subagents. The extension resolves
/// `defaultSessionDir` (tilde-expanded) as an additional session root, so its
/// children live at `<root>/<runId>/run-0/*.jsonl`. A per-call `sessionDir` is
/// not recorded anywhere and stays undiscoverable.
pub fn configured_child_roots(agent_dir: &Path) -> Vec<PathBuf> {
    let config = agent_dir.join("extensions/subagent/config.json");
    let Ok(text) = fs::read_to_string(&config) else {
        return Vec::new();
    };
    let Ok(value) = serde_json::from_str::<Value>(&text) else {
        return Vec::new();
    };
    let Some(raw) = value.get("defaultSessionDir").and_then(Value::as_str) else {
        return Vec::new();
    };
    let expanded = match raw.strip_prefix("~/") {
        Some(rest) => match dirs::home_dir() {
            Some(home) => home.join(rest),
            None => return Vec::new(),
        },
        None if raw == "~" => match dirs::home_dir() {
            Some(home) => home,
            None => return Vec::new(),
        },
        None => PathBuf::from(raw),
    };
    // A relative path is resolved by the extension against its own cwd, which
    // this scan cannot know: skip it instead of guessing.
    if !expanded.is_absolute() || !expanded.is_dir() {
        return Vec::new();
    }
    vec![expanded]
}

/// One registry and one lock: the check and the registration of an open and of a
/// mutation must happen together, or a window opens between them (the original
/// two-lock version let an open and a mutation be admitted simultaneously).
#[derive(Default)]
struct AdmissionState {
    reservations: std::collections::HashSet<String>,
    openings: std::collections::HashMap<String, usize>,
    /// Sessions whose handoff generation is running: exclusive with mutations.
    handoffs: std::collections::HashSet<String>,
}

fn admission_state() -> &'static std::sync::Mutex<AdmissionState> {
    static STATE: std::sync::OnceLock<std::sync::Mutex<AdmissionState>> =
        std::sync::OnceLock::new();
    STATE.get_or_init(|| std::sync::Mutex::new(AdmissionState::default()))
}

fn canonical_key(path: &str) -> String {
    fs::canonicalize(path)
        .unwrap_or_else(|_| PathBuf::from(path))
        .to_string_lossy()
        .into_owned()
}

/// A session open in flight. Sessions may be opened by several windows at once
/// (shared); a mutation is refused while any open is registered, and a new open
/// is refused while a mutation holds the exclusive reservation.
#[derive(Debug)]
pub struct Admission(String);

impl Admission {
    pub fn begin_open(path: &str) -> Result<Self, String> {
        let key = canonical_key(path);
        let mut state = admission_state()
            .lock()
            .map_err(|_| "session admission registry poisoned".to_string())?;
        if state.reservations.contains(&key) {
            return Err("Session is being archived or renamed".to_string());
        }
        *state.openings.entry(key.clone()).or_insert(0) += 1;
        Ok(Self(key))
    }
}

impl Drop for Admission {
    fn drop(&mut self) {
        if let Ok(mut state) = admission_state().lock() {
            if let Some(count) = state.openings.get_mut(&self.0) {
                *count -= 1;
                if *count == 0 {
                    state.openings.remove(&self.0);
                }
            }
        }
    }
}

#[cfg(test)]
fn openings_for(key: &str) -> usize {
    admission_state()
        .lock()
        .map(|state| state.openings.get(key).copied().unwrap_or(0))
        .unwrap_or(0)
}

/// Admission coordination between a mutation and a session open: a rename or an
/// archive move reserves its paths, and the open path refuses a reserved session
/// instead of spawning a runtime on a file that is being moved.
#[derive(Debug)]
pub struct Reservation(String);

impl Reservation {
    pub fn acquire(path: &str) -> Result<Self, String> {
        let key = canonical_key(path);
        let mut state = admission_state()
            .lock()
            .map_err(|_| "session admission registry poisoned".to_string())?;
        if state.openings.contains_key(&key) {
            return Err("Session is being opened".to_string());
        }
        if state.handoffs.contains(&key) {
            return Err("A handoff is being generated for this session".to_string());
        }
        if !state.reservations.insert(key.clone()) {
            return Err("Session is busy with another operation".to_string());
        }
        Ok(Self(key))
    }
}

impl Drop for Reservation {
    fn drop(&mut self) {
        if let Ok(mut state) = admission_state().lock() {
            state.reservations.remove(&self.0);
        }
    }
}

/// Reservations taken for a batch of paths, plus the paths that refused one
/// (being opened, being renamed/archived, or generating a handoff). The
/// guards are held by the caller for the whole mutation; dropping this
/// struct releases every reservation at once.
#[derive(Debug)]
pub struct ReservedPaths {
    pub guards: Vec<Reservation>,
    pub busy: Vec<String>,
}

/// Reserve each path in turn. This is the legacy sidebar rename/delete
/// entry points' half of the shared admission contract: reserve first, take
/// the protection snapshot second, write last, all under the same lock the
/// opens and handoffs use — no second lock.
pub fn reserve_paths(paths: &[String]) -> ReservedPaths {
    let mut guards = Vec::new();
    let mut busy = Vec::new();
    for path in paths {
        match Reservation::acquire(path) {
            Ok(guard) => guards.push(guard),
            Err(_) => busy.push(path.clone()),
        }
    }
    ReservedPaths { guards, busy }
}

/// A handoff generation in flight. It is registered in the same admission lock as
/// opens and mutations, so a rename/archive cannot slip between the check and the
/// registration, and a generation cannot start on a file that is being moved.
#[derive(Debug)]
pub struct HandoffReservation(String);

impl HandoffReservation {
    pub fn begin(path: &str) -> Result<Self, String> {
        let key = canonical_key(path);
        let mut state = admission_state()
            .lock()
            .map_err(|_| "session admission registry poisoned".to_string())?;
        if state.reservations.contains(&key) {
            return Err("Session is being archived or renamed".to_string());
        }
        if !state.handoffs.insert(key.clone()) {
            return Err("A handoff is already being generated for this session".to_string());
        }
        Ok(Self(key))
    }
}

impl Drop for HandoffReservation {
    fn drop(&mut self) {
        if let Ok(mut state) = admission_state().lock() {
            state.handoffs.remove(&self.0);
        }
    }
}

pub fn handoff_in_flight(path: &str) -> bool {
    let key = canonical_key(path);
    admission_state()
        .lock()
        .map(|state| state.handoffs.contains(&key))
        .unwrap_or(false)
}

pub fn handoff_paths() -> Vec<String> {
    admission_state()
        .lock()
        .map(|state| state.handoffs.iter().cloned().collect())
        .unwrap_or_default()
}

pub fn is_reserved(path: &str) -> bool {
    let key = canonical_key(path);
    admission_state()
        .lock()
        .map(|state| state.reservations.contains(&key))
        .unwrap_or(false)
}

/// The protection facts a mutation needs: the session files Picot knows to be
/// open or running, plus every open/running session whose file could not be
/// identified. A non-empty `unresolved` must block the mutation — a missing
/// record is not proof of safety.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Protection {
    pub paths: std::collections::HashSet<String>,
    pub unresolved: Vec<String>,
}

/// Fold resolved and unresolved identities into one report. `resolved` items are
/// `(label, canonical file)`; anything that could not be resolved arrives as
/// `Err(label)` so it can never be silently dropped.
pub fn fold_protection(
    handoff: Vec<String>,
    identities: Vec<Result<(String, PathBuf), String>>,
) -> Protection {
    let mut protection = Protection::default();
    for path in handoff {
        protection.paths.insert(path);
    }
    for identity in identities {
        match identity {
            Ok((_label, file)) => {
                protection.paths.insert(file.to_string_lossy().into_owned());
            }
            Err(label) => protection.unresolved.push(label),
        }
    }
    protection
}

/// Identity and project cwd from a file's session header record, bounded to
/// the first lines. Deliberately not `parse_session_header`: that helper
/// suppresses trivial one-line files, and a just-created session whose
/// first message failed is exactly such a file — it must still be
/// attributable so the caller can report "created".
fn header_id_and_cwd(path: &Path) -> Option<(String, String)> {
    let file = fs::File::open(path).ok()?;
    for line in BufReader::new(file).lines().take(50) {
        let Ok(line) = line else { break };
        let Ok(entry) = serde_json::from_str::<Value>(&line) else {
            continue;
        };
        if entry.get("type").and_then(Value::as_str) != Some("session") {
            continue;
        }
        let id = entry
            .get("id")
            .and_then(Value::as_str)
            .filter(|value| !value.is_empty())?
            .to_owned();
        let cwd = entry
            .get("cwd")
            .and_then(Value::as_str)
            .filter(|value| !value.is_empty())?
            .to_owned();
        return Some((id, cwd));
    }
    None
}

/// Locate the session file a background run created, by the exact identity
/// Pi reported for that run (its JSON session header): a bucket-level file
/// in `scope` whose header id matches and whose header cwd is the project.
/// Store diffing cannot attribute a file to one call when runs overlap, so
/// anything but exactly one match reports unknown (`None`) instead of
/// guessing — a lone same-project file is not proof of authorship.
pub fn find_session_file_by_id(
    scope: &SessionScope,
    session_id: &str,
    project_dir: &Path,
) -> Option<PathBuf> {
    if session_id.is_empty() {
        return None;
    }
    let mut found: Option<PathBuf> = None;
    for bucket in read_dirs(scope.root(), Some(scope)).ok()? {
        for path in read_jsonl(&bucket, Some(scope)).ok()? {
            let Some((id, cwd)) = header_id_and_cwd(&path) else {
                continue;
            };
            if id != session_id || !same_file(Path::new(&cwd), project_dir) {
                continue;
            }
            match found {
                None => found = Some(fs::canonicalize(&path).ok()?),
                // Two files claim this identity: attribution is ambiguous.
                Some(_) => return None,
            }
        }
    }
    found
}

/// The archive destination for one session file inside `scope`, preserving
/// project and subagent structure. Files found under a configured child root are
/// archived under `<root>/archive/external/<root-key>/...`, so everything the
/// page manages ends up in the one archive root the spec names.
pub fn archive_destination_with_scope(scope: &SessionScope, file: &Path) -> Option<PathBuf> {
    let archive_root = fs::canonicalize(scope.root()).ok()?;
    let file = fs::canonicalize(file).ok()?;
    if file.extension().is_none_or(|ext| ext != "jsonl") {
        return None;
    }
    let owner = scope.owner_root(&file)?;
    let relative = file.strip_prefix(&owner).ok()?;
    if owner == archive_root {
        return Some(archive_root.join(ARCHIVE_DIR).join(relative));
    }
    Some(
        archive_root
            .join(ARCHIVE_DIR)
            .join("external")
            .join(root_key(&owner))
            .join(relative),
    )
}

/// Stable directory name for a configured child root: it must be recognizable,
/// and two different roots must not collapse into the same archive directory.
fn root_key(root: &Path) -> String {
    use std::collections::hash_map::DefaultHasher;
    use std::hash::{Hash, Hasher};
    let text = root.to_string_lossy();
    let mut hasher = DefaultHasher::new();
    text.hash(&mut hasher);
    let readable = text
        .trim_matches(std::path::MAIN_SEPARATOR)
        .chars()
        .map(|char| {
            if char.is_ascii_alphanumeric() {
                char
            } else {
                '-'
            }
        })
        .collect::<String>();
    let readable = readable.trim_matches('-');
    let readable = readable.chars().take(60).collect::<String>();
    format!("{readable}-{:x}", hasher.finish() as u32)
}

/// The archive destination for a path inside the default session store.
pub fn archive_destination(root: &Path, file: &Path) -> Option<PathBuf> {
    archive_destination_with_scope(&SessionScope::new(root, &[]), file)
}

/// Move one session file into the archive. Never overwrites, never copies:
/// `hard_link` fails when the target exists and on a cross-device move, and the
/// source is only unlinked after the link succeeded.
pub fn archive_file(root: &Path, file: &str) -> ArchiveOutcome {
    archive_file_with_scope(&SessionScope::new(root, &[]), file)
}

/// Scope-aware archive move: configured-root sessions move into the same
/// archive root, and every source is re-validated against the scope.
pub fn archive_file_with_scope(scope: &SessionScope, file: &str) -> ArchiveOutcome {
    let failure = |error: String| ArchiveOutcome {
        path: file.to_owned(),
        ok: false,
        error: Some(error),
    };
    let Ok(source) = fs::canonicalize(file) else {
        return failure("Session is unavailable".to_owned());
    };
    let Some(destination) = archive_destination_with_scope(scope, Path::new(file)) else {
        return failure("Session is outside the managed session scope".to_owned());
    };
    let Some(parent) = destination.parent() else {
        return failure("Archive destination is invalid".to_owned());
    };
    if let Err(error) = fs::create_dir_all(parent) {
        return failure(format!("Archive directory unavailable: {error}"));
    }
    if destination.exists() {
        return failure("Archive target already exists".to_owned());
    }
    if let Err(error) = fs::hard_link(file, &destination) {
        return failure(format!("Archive move failed: {error}"));
    }
    if let Err(error) = fs::remove_file(file) {
        // The original is still in place; drop the new link so the session is
        // never listed twice.
        let _ = fs::remove_file(&destination);
        return failure(format!("Session could not be removed: {error}"));
    }
    let prune_root = scope
        .owner_root(&source)
        .unwrap_or_else(|| scope.root().to_path_buf());
    prune_empty_dirs(&prune_root, &source);
    ArchiveOutcome {
        path: file.to_owned(),
        ok: true,
        error: None,
    }
}

/// Remove directories emptied by a move, stopping at the session store root.
fn prune_empty_dirs(root: &Path, file: &Path) {
    let Ok(root) = fs::canonicalize(root) else {
        return;
    };
    let mut current = file.parent().map(Path::to_path_buf);
    while let Some(dir) = current {
        if dir == root || !dir.starts_with(&root) {
            return;
        }
        if fs::remove_dir(&dir).is_err() {
            return;
        }
        current = dir.parent().map(Path::to_path_buf);
    }
}

/// `true` when a session path resolves to a file inside the session store and
/// not inside the archive or trash subtrees.
pub fn is_managed_session_path(root: &Path, file: &Path) -> bool {
    archive_destination(root, file).is_some()
}

/// Authorization for rename / transcript / handoff: the path must resolve inside
/// the scope (default store or a configured child root) and be a session file.
pub fn is_managed_session_in_scope(scope: &SessionScope, file: &Path) -> bool {
    archive_destination_with_scope(scope, file).is_some()
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Test oracle: the previous `Value`-based reader kept verbatim so the
    /// narrow-projection parser is checked against it field by field.
    fn message_snippet(entry: &Value, cap: usize) -> Option<String> {
        message_text(entry).map(|text| text.chars().take(cap).collect())
    }

    fn read_session_value_oracle(path: &Path) -> Option<ScannedSession> {
        let file = fs::File::open(path).ok()?;
        let mut id: Option<String> = None;
        let mut created_at: Option<String> = None;
        let mut name: Option<String> = None;
        let mut cwd: Option<String> = None;
        let mut parent_session: Option<String> = None;
        let mut first_message: Option<String> = None;
        let mut last_activity_ms: Option<i64> = None;
        for line in BufReader::new(file).lines() {
            // A corrupt tail must not discard the records already collected.
            let Ok(line) = line else { break };
            if line.trim().is_empty() {
                continue;
            }
            let Ok(entry) = serde_json::from_str::<Value>(&line) else {
                continue;
            };
            match entry.get("type").and_then(Value::as_str) {
                Some("session") => {
                    id = entry
                        .get("id")
                        .and_then(Value::as_str)
                        .map(str::to_owned)
                        .filter(|value| !value.is_empty());
                    created_at = entry
                        .get("timestamp")
                        .and_then(Value::as_str)
                        .map(str::to_owned);
                    cwd = entry.get("cwd").and_then(Value::as_str).map(str::to_owned);
                    parent_session = entry
                        .get("parentSession")
                        .and_then(Value::as_str)
                        .map(str::to_owned);
                    if let Some(header_name) = entry
                        .get("name")
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|value| !value.is_empty())
                    {
                        name = Some(header_name.to_owned());
                    }
                }
                // Pi's naming rule: every `session_info` restates the name and the
                // latest one wins, so the whole file is scanned.
                Some("session_info") => {
                    name = entry
                        .get("name")
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|value| !value.is_empty())
                        .map(str::to_owned);
                }
                Some("message") => {
                    let role = entry.pointer("/message/role").and_then(Value::as_str);
                    if !matches!(role, Some("user") | Some("assistant")) {
                        continue;
                    }
                    let stamp = entry
                        .get("timestamp")
                        .and_then(Value::as_str)
                        .and_then(iso_to_ms)
                        .or_else(|| entry.pointer("/message/timestamp").and_then(Value::as_i64));
                    if let Some(stamp) = stamp {
                        last_activity_ms =
                            Some(last_activity_ms.map_or(stamp, |best| best.max(stamp)));
                    }
                    if role == Some("user") && first_message.is_none() {
                        first_message = message_snippet(&entry, 200);
                    }
                }
                _ => {}
            }
        }
        // A record without a header is not a session file.
        id?;
        // The spec's fallback: a session with no user/assistant message time uses
        // its creation time, so it stays time-filterable. Only a record with
        // neither time stays `None` ("time unknown").
        if last_activity_ms.is_none() {
            last_activity_ms = created_at.as_deref().and_then(iso_to_ms);
        }
        Some(ScannedSession {
            kind: None,
            parent_path: None,
            created_at,
            name,
            first_message,
            cwd,
            parent_session,
            last_activity_ms,
        })
    }

    fn write_session(path: &Path, header: &str, lines: &[&str]) {
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        let mut content = String::from(header);
        content.push('\n');
        for line in lines {
            content.push_str(line);
            content.push('\n');
        }
        fs::write(path, content).unwrap();
    }

    /// Paths go through `serde_json` so a Windows path's backslashes stay valid
    /// JSON in the fixture (a raw `\` would break parsing on Windows only).
    fn header(id: &str, cwd: &str, parent: Option<&str>) -> String {
        let cwd = serde_json::to_string(cwd).unwrap();
        let parent = parent.map(|parent| serde_json::to_string(parent).unwrap());
        match parent {
            Some(parent) => format!(
                r#"{{"type":"session","id":"{id}","timestamp":"2026-01-01T00:00:00.000Z","cwd":{cwd},"parentSession":{parent}}}"#
            ),
            None => format!(
                r#"{{"type":"session","id":"{id}","timestamp":"2026-01-01T00:00:00.000Z","cwd":{cwd}}}"#
            ),
        }
    }

    fn message(role: &str, timestamp: &str, text: &str) -> String {
        format!(
            r#"{{"type":"message","timestamp":"{timestamp}","message":{{"role":"{role}","content":[{{"type":"text","text":"{text}"}}]}}}}"#
        )
    }

    #[test]
    fn scan_separates_children_from_forks_and_orphans() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();
        let bucket = root.join("--proj--");
        let project = root.join("project");
        fs::create_dir_all(&project).unwrap();
        let cwd = project.to_string_lossy().into_owned();
        let parent = bucket.join("2026-01-01_parent.jsonl");
        write_session(
            &parent,
            &header("p", &cwd, None),
            &[&message("user", "2026-01-02T00:00:00.000Z", "hello")],
        );
        // A verified child: nested directory AND a matching parentSession.
        write_session(
            &bucket.join("2026-01-01_parent/run-1/run-0/session.jsonl"),
            &header("c", &cwd, Some(&parent.to_string_lossy())),
            &[&message("user", "2026-01-03T00:00:00.000Z", "child")],
        );
        // A nested directory whose declared parent does not match.
        write_session(
            &bucket.join("2026-01-01_other/run-1/run-0/session.jsonl"),
            &header("o", &cwd, Some("/elsewhere/parent.jsonl")),
            &[&message("user", "2026-01-04T00:00:00.000Z", "orphan")],
        );
        // A plain fork at the bucket top level keeps a parentSession but is a
        // main session: it must never cascade.
        write_session(
            &bucket.join("2026-01-05_fork.jsonl"),
            &header("f", &cwd, Some(&parent.to_string_lossy())),
            &[&message("user", "2026-01-05T00:00:00.000Z", "fork")],
        );

        let projects = scan(root).unwrap();
        assert_eq!(projects.len(), 1);
        let sessions = &projects[0].sessions;
        assert_eq!(sessions.len(), 4);
        let by_id = |name: &str| {
            sessions
                .iter()
                .find(|session| session.path.contains(name))
                .unwrap()
        };
        assert_eq!(by_id("2026-01-01_parent.jsonl").kind, SessionKind::Main);
        assert_eq!(
            by_id("2026-01-01_parent/run-1/run-0/session.jsonl").kind,
            SessionKind::Child
        );
        assert_eq!(
            by_id("2026-01-01_parent/run-1/run-0/session.jsonl").parent_path,
            Some(parent.to_string_lossy().into_owned())
        );
        assert_eq!(
            by_id("2026-01-01_other/run-1/run-0/session.jsonl").kind,
            SessionKind::Orphan
        );
        assert_eq!(by_id("2026-01-05_fork.jsonl").kind, SessionKind::Main);
        assert_eq!(projects[0].dir_status, ProjectDirStatus::Available);
    }

    #[test]
    fn scan_skips_archive_trash_and_artifacts() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();
        for special in [ARCHIVE_DIR, TRASH_DIR, ARTIFACTS_DIR] {
            write_session(
                &root.join(special).join("--proj--").join("s.jsonl"),
                &header("x", "/tmp", None),
                &[],
            );
        }
        assert!(scan(root).unwrap().is_empty());
    }

    #[test]
    fn scan_reports_missing_and_available_project_directories() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().join("sessions");
        let project = temp.path().join("project");
        fs::create_dir_all(&project).unwrap();
        let bucket = root.join("--proj--");
        write_session(
            &bucket.join("a.jsonl"),
            &header("a", &project.to_string_lossy(), None),
            &[],
        );
        write_session(
            &bucket.join("b.jsonl"),
            &header("b", &temp.path().join("gone").to_string_lossy(), None),
            &[],
        );
        let projects = scan(&root).unwrap();
        assert_eq!(projects.len(), 2);
        let status = |path: &str| {
            projects
                .iter()
                .find(|project| project.path.as_deref() == Some(path))
                .map(|project| project.dir_status)
                .unwrap()
        };
        assert_eq!(
            status(&project.to_string_lossy()),
            ProjectDirStatus::Available
        );
        assert_eq!(
            status(&temp.path().join("gone").to_string_lossy()),
            ProjectDirStatus::Missing
        );
    }

    #[test]
    fn scan_reports_session_file_sizes_from_metadata() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().join("sessions");
        let project = temp.path().join("project");
        fs::create_dir_all(&project).unwrap();
        let cwd = project.to_string_lossy().into_owned();
        let bucket = root.join("--proj--");
        let main_path = bucket.join("main.jsonl");
        write_session(
            &main_path,
            &header("main", &cwd, None),
            &[&message("user", "2026-01-02T00:00:00.000Z", "hello")],
        );
        let child_path = bucket.join("main/run-1/run-0/session.jsonl");
        write_session(
            &child_path,
            &header("child", &cwd, Some(&main_path.to_string_lossy())),
            &[],
        );
        let large_path = bucket.join("large.jsonl");
        let large_text = "x".repeat(1_100_000);
        write_session(
            &large_path,
            &header("large", &cwd, None),
            &[&message("user", "2026-01-02T00:00:00.000Z", &large_text)],
        );
        assert!(fs::metadata(&large_path).unwrap().len() > 1024 * 1024);

        let projects = scan(&root).unwrap();
        let sessions = serde_json::to_value(&projects[0].sessions).unwrap();
        let size_of = |name: &str| {
            sessions
                .as_array()
                .unwrap()
                .iter()
                .find(|session| session["path"].as_str().unwrap().ends_with(name))
                .and_then(|session| session.get("sizeBytes"))
                .cloned()
        };
        assert_eq!(
            size_of("main.jsonl"),
            Some(serde_json::json!(fs::metadata(&main_path).unwrap().len()))
        );
        assert_eq!(
            size_of("session.jsonl"),
            Some(serde_json::json!(fs::metadata(&child_path).unwrap().len()))
        );
        assert_eq!(
            size_of("large.jsonl"),
            Some(serde_json::json!(fs::metadata(&large_path).unwrap().len()))
        );
    }

    #[test]
    fn group_by_project_reports_unknown_size_without_dropping_entries() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();
        let bucket = root.join("--proj--");
        let real_path = bucket.join("real.jsonl");
        let cwd = temp.path().to_string_lossy().into_owned();
        write_session(&real_path, &header("real", &cwd, None), &[]);
        let missing_path = bucket.join("gone.jsonl");
        let scanned = || ScannedSession {
            kind: Some(SessionKind::Main),
            parent_path: None,
            created_at: None,
            name: None,
            first_message: None,
            cwd: Some(cwd.clone()),
            parent_session: None,
            last_activity_ms: None,
        };
        let projects = group_by_project(vec![
            (real_path.clone(), scanned()),
            (missing_path, scanned()),
        ]);
        let json = serde_json::to_value(&projects).unwrap();
        let sessions = json[0]["sessions"].as_array().unwrap();
        assert_eq!(sessions.len(), 2);
        let entry = |name: &str| {
            sessions
                .iter()
                .find(|session| session["path"].as_str().unwrap().ends_with(name))
                .unwrap()
        };
        assert_eq!(
            entry("real.jsonl").get("sizeBytes"),
            Some(&serde_json::json!(fs::metadata(&real_path).unwrap().len()))
        );
        assert_eq!(
            entry("gone.jsonl").get("sizeBytes"),
            Some(&serde_json::Value::Null)
        );
    }

    #[test]
    fn last_activity_uses_messages_and_falls_back_to_creation() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();
        let bucket = root.join("--proj--");
        write_session(
            &bucket.join("a.jsonl"),
            &header("a", "/tmp", None),
            &[
                &message("user", "2026-01-02T00:00:00.000Z", "first"),
                // A rename record carries no activity time.
                r#"{"type":"session_info","name":"Renamed"}"#,
                &message("assistant", "2026-03-04T05:06:07.000Z", "last"),
            ],
        );
        write_session(&bucket.join("b.jsonl"), &header("b", "/tmp", None), &[]);
        let projects = scan(root).unwrap();
        let sessions = &projects[0].sessions;
        let renamed = sessions.iter().find(|item| item.name.is_some()).unwrap();
        assert_eq!(renamed.name.as_deref(), Some("Renamed"));
        assert_eq!(
            renamed.last_activity_ms,
            iso_to_ms("2026-03-04T05:06:07.000Z")
        );
        assert_eq!(renamed.first_message_preview.as_deref(), Some("first"));
        // No message time: the creation time is the activity time (the spec's
        // fallback), so the record still takes part in time filtering.
        let quiet = sessions.iter().find(|item| item.name.is_none()).unwrap();
        assert_eq!(
            quiet.last_activity_ms,
            iso_to_ms("2026-01-01T00:00:00.000Z")
        );
        assert_eq!(
            quiet.created_at.as_deref(),
            Some("2026-01-01T00:00:00.000Z")
        );
        // "Time unknown" is reserved for a record with no creation time either.
        write_session(
            &root.join("--proj--/c.jsonl"),
            r#"{"type":"session","id":"c","cwd":"/tmp"}"#,
            &[],
        );
        let projects = scan(root).unwrap();
        assert!(projects[0]
            .sessions
            .iter()
            .any(|item| item.path.ends_with("c.jsonl") && item.last_activity_ms.is_none()));
    }

    #[test]
    fn archive_moves_without_overwriting_and_keeps_children_structure() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().join("sessions");
        let bucket = root.join("--proj--");
        let parent = bucket.join("p.jsonl");
        let child = bucket.join("p/run-1/run-0/session.jsonl");
        write_session(&parent, &header("p", "/tmp", None), &[]);
        write_session(&child, &header("c", "/tmp", None), &[]);

        let outcome = archive_file(&root, &child.to_string_lossy());
        assert!(outcome.ok, "{outcome:?}");
        assert!(!child.exists());
        assert!(root
            .join(ARCHIVE_DIR)
            .join("--proj--/p/run-1/run-0/session.jsonl")
            .exists());
        // The emptied subagent directories are pruned, the bucket stays.
        assert!(!bucket.join("p").exists());
        assert!(bucket.exists());

        let moved_parent = archive_file(&root, &parent.to_string_lossy());
        assert!(moved_parent.ok);
        assert!(root.join(ARCHIVE_DIR).join("--proj--/p.jsonl").exists());
        // Archiving again would collide: report it, never overwrite.
        let second = archive_file(&root, &parent.to_string_lossy());
        assert!(!second.ok);
        assert_eq!(second.error.as_deref(), Some("Session is unavailable"));
    }

    #[test]
    fn archive_rejects_paths_outside_the_session_store() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().join("sessions");
        fs::create_dir_all(&root).unwrap();
        let outside = temp.path().join("other.jsonl");
        fs::write(&outside, "{}\n").unwrap();
        let outcome = archive_file(&root, &outside.to_string_lossy());
        assert!(!outcome.ok);
        assert!(outside.exists());
        assert!(
            !root.join(ARCHIVE_DIR).exists(),
            "a rejected path must not create the archive tree"
        );
    }

    #[test]
    fn archive_target_conflict_reports_and_preserves_both_files() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().join("sessions");
        let source = root.join("--proj--/s.jsonl");
        write_session(&source, &header("s", "/tmp", None), &[]);
        let occupied = root.join(ARCHIVE_DIR).join("--proj--/s.jsonl");
        fs::create_dir_all(occupied.parent().unwrap()).unwrap();
        fs::write(&occupied, "occupied\n").unwrap();
        let outcome = archive_file(&root, &source.to_string_lossy());
        assert!(!outcome.ok);
        assert_eq!(
            outcome.error.as_deref(),
            Some("Archive target already exists".to_owned()).as_deref()
        );
        assert!(source.exists());
        assert_eq!(fs::read_to_string(&occupied).unwrap(), "occupied\n");
    }

    fn plan(projects: &[ManagedProject], requested: &[&str], protected: &[&str]) -> ArchivePlan {
        let protected = protected
            .iter()
            .map(|path| (*path).to_owned())
            .collect::<std::collections::HashSet<_>>();
        let requested = requested
            .iter()
            .map(|path| (*path).to_owned())
            .collect::<Vec<_>>();
        plan_archive(projects, &requested, &protected)
    }

    #[test]
    fn plan_cascades_verified_children_only_and_reports_unknown_paths() {
        let child = ManagedSession {
            path: "/store/--p--/p/run-1/run-0/session.jsonl".to_owned(),
            size_bytes: None,
            name: Some("child".to_owned()),
            kind: SessionKind::Child,
            parent_path: Some("/store/--p--/p.jsonl".to_owned()),
            created_at: None,
            last_activity_ms: Some(2),
            first_message_preview: None,
        };
        let second_child = ManagedSession {
            path: "/store/--p--/p/run-2/run-0/session.jsonl".to_owned(),
            parent_path: Some("/store/--p--/p.jsonl".to_owned()),
            ..child.clone()
        };
        let main = ManagedSession {
            path: "/store/--p--/p.jsonl".to_owned(),
            size_bytes: None,
            name: Some("main".to_owned()),
            kind: SessionKind::Main,
            parent_path: None,
            created_at: None,
            last_activity_ms: Some(1),
            first_message_preview: None,
        };
        let projects = vec![ManagedProject {
            path: Some("/proj".to_owned()),
            dir_status: ProjectDirStatus::Missing,
            sessions: vec![main, child.clone(), second_child.clone()],
        }];
        let plan = plan(
            &projects,
            &["/store/--p--/p.jsonl", "/store/missing.jsonl"],
            &[],
        );
        let paths = plan
            .items
            .iter()
            .map(|item| item.path.as_str())
            .collect::<Vec<_>>();
        assert_eq!(
            paths,
            vec![
                "/store/--p--/p.jsonl",
                child.path.as_str(),
                second_child.path.as_str()
            ]
        );
        assert_eq!(
            plan.items[1].cascaded_from.as_deref(),
            Some("/store/--p--/p.jsonl")
        );
        assert_eq!(
            plan.skipped,
            vec![ArchiveSkipped {
                path: "/store/missing.jsonl".to_owned(),
                reason: "unknown",
            }]
        );
    }

    #[test]
    fn plan_skips_a_directly_selected_protected_child() {
        let child = ManagedSession {
            path: "/store/--p--/p/run-1/run-0/session.jsonl".to_owned(),
            size_bytes: None,
            name: None,
            kind: SessionKind::Child,
            parent_path: Some("/store/--p--/p.jsonl".to_owned()),
            created_at: None,
            last_activity_ms: None,
            first_message_preview: None,
        };
        let projects = vec![ManagedProject {
            path: None,
            dir_status: ProjectDirStatus::Error,
            sessions: vec![child.clone()],
        }];
        let plan = plan(&projects, &[child.path.as_str()], &[child.path.as_str()]);
        assert!(plan.items.is_empty());
        assert_eq!(plan.skipped[0].reason, "protected");
    }

    #[test]
    fn plan_archives_a_child_without_touching_its_parent() {
        let main = ManagedSession {
            path: "/store/--p--/p.jsonl".to_owned(),
            size_bytes: None,
            name: None,
            kind: SessionKind::Main,
            parent_path: None,
            created_at: None,
            last_activity_ms: None,
            first_message_preview: None,
        };
        let child = ManagedSession {
            path: "/store/--p--/p/run-1/run-0/session.jsonl".to_owned(),
            kind: SessionKind::Child,
            parent_path: Some(main.path.clone()),
            ..main.clone()
        };
        let projects = vec![ManagedProject {
            path: None,
            dir_status: ProjectDirStatus::Error,
            sessions: vec![main, child.clone()],
        }];
        let plan = plan(&projects, &[child.path.as_str()], &[]);
        assert_eq!(plan.items.len(), 1);
        assert_eq!(plan.items[0].path, child.path);
        assert!(plan.skipped.is_empty());
    }

    #[test]
    fn plan_blocks_a_main_group_when_one_child_is_protected() {
        let main = ManagedSession {
            path: "/store/--p--/p.jsonl".to_owned(),
            size_bytes: None,
            name: Some("main".to_owned()),
            kind: SessionKind::Main,
            parent_path: None,
            created_at: None,
            last_activity_ms: None,
            first_message_preview: None,
        };
        let open_child = ManagedSession {
            path: "/store/--p--/p/run-1/run-0/session.jsonl".to_owned(),
            kind: SessionKind::Child,
            parent_path: Some(main.path.clone()),
            ..main.clone()
        };
        let projects = vec![ManagedProject {
            path: Some("/proj".to_owned()),
            dir_status: ProjectDirStatus::Available,
            sessions: vec![main.clone(), open_child.clone()],
        }];
        let plan = plan(
            &projects,
            &[main.path.as_str()],
            &[open_child.path.as_str()],
        );
        assert!(plan.items.is_empty());
        assert_eq!(
            plan.skipped,
            vec![ArchiveSkipped {
                path: main.path,
                reason: "group_protected",
            }]
        );
    }

    #[test]
    fn transcript_keeps_user_and_assistant_turns_and_reports_truncation() {
        let temp = tempfile::tempdir().unwrap();
        let file = temp.path().join("s.jsonl");
        write_session(
            &file,
            &header("s", "/tmp", None),
            &[
                &message("user", "2026-01-01T00:00:00.000Z", "one"),
                &message("assistant", "2026-01-01T00:00:01.000Z", "two"),
                r#"{"type":"message","timestamp":"2026-01-01T00:00:02.000Z","message":{"role":"system","content":[{"type":"text","text":"skip"}]}}"#,
                &message("user", "2026-01-01T00:00:03.000Z", "three"),
            ],
        );
        let (messages, truncated) = transcript(&file, 10).unwrap();
        assert!(!truncated);
        assert_eq!(
            messages
                .iter()
                .map(|item| (item.role.as_str(), item.text.as_str()))
                .collect::<Vec<_>>(),
            vec![("user", "one"), ("assistant", "two"), ("user", "three")]
        );
        let (newest, truncated) = transcript(&file, 1).unwrap();
        assert!(truncated);
        assert_eq!(newest.len(), 1);
        assert_eq!(newest[0].text, "three");
    }

    #[test]
    fn reserve_paths_holds_free_paths_and_reports_busy_ones() {
        let temp = tempfile::tempdir().unwrap();
        let busy = temp.path().join("busy.jsonl");
        let free = temp.path().join("free.jsonl");
        write_session(&busy, &header("b", "/tmp", None), &[]);
        write_session(&free, &header("f", "/tmp", None), &[]);
        let busy_path = busy.to_string_lossy().into_owned();
        let free_path = free.to_string_lossy().into_owned();
        // A handoff generation in flight makes this path busy for a mutation
        // (the legacy rename/delete entry points take this same guard).
        let handoff = HandoffReservation::begin(&busy_path).unwrap();
        let reserved = reserve_paths(&[busy_path.clone(), free_path.clone()]);
        assert_eq!(reserved.busy, vec![busy_path.clone()]);
        // The free path stays reserved until the guards drop.
        assert!(Admission::begin_open(&free_path).is_err());
        drop(reserved);
        assert!(Admission::begin_open(&free_path).is_ok());
        drop(handoff);
        let reserved = reserve_paths(std::slice::from_ref(&busy_path));
        assert!(reserved.busy.is_empty());
    }

    #[test]
    fn find_session_file_by_id_binds_the_exact_created_session() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().join("sessions");
        let project = temp.path().join("project");
        let other = temp.path().join("other");
        fs::create_dir_all(&project).unwrap();
        fs::create_dir_all(&other).unwrap();
        let target = root.join("--p--/2026-01-01_target.jsonl");
        write_session(
            &target,
            &header("target", &project.to_string_lossy(), None),
            &[],
        );
        write_session(
            &root.join("--p--/2026-01-01_old.jsonl"),
            &header("old", &project.to_string_lossy(), None),
            &[],
        );
        let other_target = root.join("--o--/2026-01-01_target.jsonl");
        write_session(
            &other_target,
            &header("target", &other.to_string_lossy(), None),
            &[],
        );
        let scope = SessionScope::new(&root, &[]);
        assert_eq!(
            find_session_file_by_id(&scope, "target", &project),
            Some(fs::canonicalize(&target).unwrap())
        );
        // No file carries this id.
        assert_eq!(find_session_file_by_id(&scope, "missing", &project), None);
        // The same id under another project is that project's file, and only
        // that file: attribution follows the id plus the header cwd.
        assert_eq!(
            find_session_file_by_id(&scope, "target", &other),
            Some(fs::canonicalize(&other_target).unwrap())
        );
        // An empty id never matches.
        assert_eq!(find_session_file_by_id(&scope, "", &project), None);
        // A second file with the same id in the same project is ambiguous and
        // must report unknown instead of guessing.
        write_session(
            &root.join("--p--/2026-01-02_target.jsonl"),
            &header("target", &project.to_string_lossy(), None),
            &[],
        );
        assert_eq!(find_session_file_by_id(&scope, "target", &project), None);
    }

    #[test]
    fn configured_child_root_is_scanned_and_only_linked_parents_are_children() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().join("sessions");
        let child_root = temp.path().join("subagent-sessions");
        let project = temp.path().join("project");
        fs::create_dir_all(&project).unwrap();
        let cwd = project.to_string_lossy().into_owned();
        let parent = root.join("--proj--/2026-01-01_main.jsonl");
        write_session(
            &parent,
            &header("p", &cwd, None),
            &[&message("user", "2026-01-02T00:00:00.000Z", "hi")],
        );
        write_session(
            &child_root.join("run-1/run-0/session.jsonl"),
            &header("c1", &cwd, Some(&parent.to_string_lossy())),
            &[&message("user", "2026-01-03T00:00:00.000Z", "child")],
        );
        write_session(
            &child_root.join("run-2/run-0/session.jsonl"),
            &header("c2", &cwd, Some("/nowhere/parent.jsonl")),
            &[&message("user", "2026-01-04T00:00:00.000Z", "orphan")],
        );
        let projects = scan_with_child_roots(&root, std::slice::from_ref(&child_root)).unwrap();
        let sessions = &projects[0].sessions;
        let child = sessions
            .iter()
            .find(|item| item.path.contains("run-1"))
            .unwrap();
        assert_eq!(child.kind, SessionKind::Child);
        assert_eq!(
            child.parent_path.as_deref(),
            Some(parent.to_string_lossy().as_ref())
        );
        let orphan = sessions
            .iter()
            .find(|item| item.path.contains("run-2"))
            .unwrap();
        assert_eq!(orphan.kind, SessionKind::Orphan);
        // The same store without the configured root ignores those records.
        assert_eq!(scan(&root).unwrap()[0].sessions.len(), 1);
    }

    #[test]
    fn configured_child_roots_reads_the_extension_config() {
        let temp = tempfile::tempdir().unwrap();
        let agent = temp.path().join("agent");
        let sessions = temp.path().join("custom-sessions");
        fs::create_dir_all(&sessions).unwrap();
        assert!(configured_child_roots(&agent).is_empty());
        fs::create_dir_all(agent.join("extensions/subagent")).unwrap();
        fs::write(
            agent.join("extensions/subagent/config.json"),
            format!(
                "{{\"defaultSessionDir\": {}}}",
                serde_json::to_string(&sessions.to_string_lossy()).unwrap()
            ),
        )
        .unwrap();
        assert_eq!(configured_child_roots(&agent), vec![sessions]);
        // A relative path cannot be resolved here and is skipped.
        fs::write(
            agent.join("extensions/subagent/config.json"),
            "{\"defaultSessionDir\": \"relative/dir\"}",
        )
        .unwrap();
        assert!(configured_child_roots(&agent).is_empty());
        // Corrupt config never breaks the scan.
        fs::write(agent.join("extensions/subagent/config.json"), "{oops").unwrap();
        assert!(configured_child_roots(&agent).is_empty());
    }

    #[test]
    fn reservations_block_a_second_mutation_and_a_session_open() {
        let temp = tempfile::tempdir().unwrap();
        let file = temp.path().join("s.jsonl");
        write_session(&file, &header("s", "/tmp", None), &[]);
        let guard = Reservation::acquire(&file.to_string_lossy()).unwrap();
        assert!(Reservation::acquire(&file.to_string_lossy()).is_err());
        // The open path compares canonical paths, not the caller's spelling.
        assert!(Admission::begin_open(&temp.path().join("./s.jsonl").to_string_lossy()).is_err());
        drop(guard);
        assert!(Admission::begin_open(&file.to_string_lossy()).is_ok());
    }

    #[test]
    fn last_activity_falls_back_to_creation_time() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();
        write_session(&root.join("--p--/a.jsonl"), &header("a", "/tmp", None), &[]);
        let projects = scan(root).unwrap();
        let created = iso_to_ms("2026-01-01T00:00:00.000Z").unwrap();
        // The spec's fallback: no message time uses the header creation time, so
        // the record is still time-filterable. `None` is only for a record with
        // neither a message time nor a creation time.
        assert_eq!(projects[0].sessions[0].last_activity_ms, Some(created));
    }

    #[cfg(unix)]
    #[test]
    fn scan_refuses_a_symlinked_run_dir_that_escapes_the_store() {
        use std::os::unix::fs::symlink;
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().join("sessions");
        let outside = temp.path().join("outside");
        fs::create_dir_all(outside.join("run-0")).unwrap();
        write_session(
            &outside.join("run-0/session.jsonl"),
            &header("secret", "/tmp", None),
            &[&message("user", "2026-01-01T00:00:00.000Z", "outside")],
        );
        let bucket_parent = root.join("--p--/parent");
        fs::create_dir_all(&bucket_parent).unwrap();
        // `<bucket>/<parent>/<runId>/run-0` where `<runId>` points outside.
        symlink(&outside, bucket_parent.join("run-x")).unwrap();
        let projects = scan(&root).unwrap();
        assert!(
            projects.is_empty(),
            "a symlinked run dir outside the store must not be read: {projects:?}"
        );
    }

    #[test]
    fn transcript_keeps_full_text_and_reports_per_message_caps() {
        let temp = tempfile::tempdir().unwrap();
        let file = temp.path().join("s.jsonl");
        let long = "决策".repeat(400);
        write_session(
            &file,
            &header("s", "/tmp", None),
            &[&message("user", "2026-01-01T00:00:00.000Z", &long)],
        );
        let (messages, _) = transcript(&file, 10).unwrap();
        assert_eq!(
            messages[0].text.chars().count(),
            long.chars().count(),
            "the detail transcript must not silently cut a message"
        );
        let (capped, _) = transcript_capped(&file, 10, 50).unwrap();
        assert_eq!(capped[0].text.chars().count(), 50);
        assert!(messages[0].text.len() > capped[0].text.len());
        assert_eq!(
            transcript_file(&file, 10, Some(50))
                .unwrap()
                .truncated_messages,
            1,
            "a capped message must be reported, not silently shortened"
        );
    }

    #[test]
    fn configured_root_sessions_are_authorized_and_archived_into_the_archive_root() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().join("sessions");
        let child_root = temp.path().join("custom-sessions");
        let project = temp.path().join("project");
        fs::create_dir_all(&project).unwrap();
        let cwd = project.to_string_lossy().into_owned();
        let parent = root.join("--p--/main.jsonl");
        write_session(
            &parent,
            &header("p", &cwd, None),
            &[&message("user", "2026-01-01T00:00:00.000Z", "hi")],
        );
        let child = child_root.join("run-1/run-0/session.jsonl");
        write_session(
            &child,
            &header("c", &cwd, Some(&parent.to_string_lossy())),
            &[&message("user", "2026-01-02T00:00:00.000Z", "child")],
        );
        let scope = SessionScope::new(&root, std::slice::from_ref(&child_root));
        assert!(
            scope.contains(&child),
            "a configured-root session is manageable"
        );
        assert!(!scope.contains(&temp.path().join("elsewhere.jsonl")));
        let outcome = archive_file_with_scope(&scope, &child.to_string_lossy());
        assert!(outcome.ok, "{outcome:?}");
        assert!(!child.exists());
        assert!(
            root.join(ARCHIVE_DIR)
                .join("external")
                .read_dir()
                .is_ok_and(|mut entries| entries.any(|entry| entry.is_ok_and(|entry| {
                    entry.path().join("run-1/run-0/session.jsonl").exists()
                }))),
            "an external child must land under the archive root"
        );
    }

    #[test]
    fn openings_block_a_mutation_and_two_openings_can_coexist() {
        let temp = tempfile::tempdir().unwrap();
        let file = temp.path().join("s.jsonl");
        write_session(&file, &header("s", "/tmp", None), &[]);
        let path = file.to_string_lossy().into_owned();
        let first = Admission::begin_open(&path).unwrap();
        // A second open of the same session is a normal user action.
        let second = Admission::begin_open(&path).unwrap();
        // While an open is in flight the file must not move or be renamed.
        assert!(Reservation::acquire(&path).is_err());
        drop(first);
        assert!(Reservation::acquire(&path).is_err());
        drop(second);
        let reservation = Reservation::acquire(&path).unwrap();
        assert!(Admission::begin_open(&path).is_err());
        drop(reservation);
        assert!(Admission::begin_open(&path).is_ok());
    }

    #[test]
    fn open_and_mutation_never_overlap_under_concurrency() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        use std::sync::{Arc, Barrier};

        let temp = tempfile::tempdir().unwrap();
        let file = temp.path().join("race.jsonl");
        write_session(&file, &header("race", "/tmp", None), &[]);
        let path = fs::canonicalize(&file)
            .unwrap()
            .to_string_lossy()
            .into_owned();
        let rounds = 20_000usize;
        let overlap = Arc::new(AtomicUsize::new(0));
        let barrier = Arc::new(Barrier::new(2));

        let opener = {
            let path = path.clone();
            let overlap = Arc::clone(&overlap);
            let barrier = Arc::clone(&barrier);
            std::thread::spawn(move || {
                barrier.wait();
                for _ in 0..rounds {
                    if let Ok(admission) = Admission::begin_open(&path) {
                        // Hold long enough for the mutator to try.
                        std::thread::yield_now();
                        if is_reserved(&path) {
                            overlap.fetch_add(1, Ordering::Relaxed);
                        }
                        drop(admission);
                    }
                }
            })
        };
        let mutator = {
            let path = path.clone();
            let overlap = Arc::clone(&overlap);
            let barrier = Arc::clone(&barrier);
            std::thread::spawn(move || {
                barrier.wait();
                for _ in 0..rounds {
                    if let Ok(reservation) = Reservation::acquire(&path) {
                        std::thread::yield_now();
                        if openings_for(&path) > 0 {
                            overlap.fetch_add(1, Ordering::Relaxed);
                        }
                        drop(reservation);
                    }
                }
            })
        };
        opener.join().unwrap();
        mutator.join().unwrap();
        assert_eq!(
            overlap.load(Ordering::Relaxed),
            0,
            "an open and a mutation were admitted for the same session at the same time"
        );
    }

    #[test]
    fn archive_reserves_the_whole_group_before_taking_the_snapshot() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().join("sessions");
        let project = temp.path().join("project");
        fs::create_dir_all(&project).unwrap();
        let cwd = project.to_string_lossy().into_owned();
        let main = root.join("--p--/main.jsonl");
        write_session(&main, &header("m", &cwd, None), &[]);
        let child = root.join("--p--/main/run-1/run-0/session.jsonl");
        write_session(
            &child,
            &header("c", &cwd, Some(&main.to_string_lossy())),
            &[],
        );
        let scope = SessionScope::new(&root, &[]);
        let main_path = main.to_string_lossy().into_owned();
        let child_path = fs::canonicalize(&child)
            .unwrap()
            .to_string_lossy()
            .into_owned();
        let execution = archive_with_admission(&scope, std::slice::from_ref(&main_path), || {
            // The snapshot runs after the reservations: opening either member
            // must already be refused here.
            assert!(
                Admission::begin_open(&main_path).is_err(),
                "the main session must be reserved before the protection snapshot"
            );
            assert!(
                Admission::begin_open(&child_path).is_err(),
                "the whole main group must be reserved before the snapshot"
            );
            Ok(std::collections::HashSet::new())
        })
        .unwrap();
        assert_eq!(execution.outcomes.len(), 2);
        assert!(execution.outcomes.iter().all(|outcome| outcome.ok));
        // Reservations are released once the call returns.
        assert!(Admission::begin_open(&main_path).is_ok());
    }

    #[test]
    fn a_session_being_opened_skips_its_whole_group() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().join("sessions");
        let project = temp.path().join("project");
        fs::create_dir_all(&project).unwrap();
        let cwd = project.to_string_lossy().into_owned();
        let main = root.join("--p--/main.jsonl");
        write_session(&main, &header("m", &cwd, None), &[]);
        let child = root.join("--p--/main/run-1/run-0/session.jsonl");
        write_session(
            &child,
            &header("c", &cwd, Some(&main.to_string_lossy())),
            &[],
        );
        let scope = SessionScope::new(&root, &[]);
        let child_path = fs::canonicalize(&child)
            .unwrap()
            .to_string_lossy()
            .into_owned();
        // A window is opening the child right now.
        let open = Admission::begin_open(&child_path).unwrap();
        let execution =
            archive_with_admission(&scope, &[main.to_string_lossy().into_owned()], || {
                Ok(std::collections::HashSet::new())
            })
            .unwrap();
        assert!(execution.outcomes.is_empty(), "{execution:?}");
        assert!(main.exists() && child.exists(), "nothing may move");
        assert!(execution
            .skipped
            .iter()
            .any(|entry| entry.reason == "busy" || entry.reason == "group_protected"));
        drop(open);
    }

    #[test]
    fn unresolved_protection_identities_are_reported_not_dropped() {
        let temp = tempfile::tempdir().unwrap();
        let file = temp.path().join("open.jsonl");
        write_session(&file, &header("open", "/tmp", None), &[]);
        let canonical = fs::canonicalize(&file).unwrap();
        let protection = fold_protection(
            vec!["/store/handoff.jsonl".to_owned()],
            vec![
                Ok(("runtime r1".to_owned(), canonical.clone())),
                Err("window w2".to_owned()),
            ],
        );
        assert!(protection.paths.contains("/store/handoff.jsonl"));
        assert!(protection
            .paths
            .contains(canonical.to_string_lossy().as_ref()));
        // The unknown window blocks every mutation until it can be identified.
        assert_eq!(protection.unresolved, vec!["window w2".to_owned()]);
    }

    #[cfg(unix)]
    #[test]
    fn out_of_scope_directories_are_not_enumerated_at_all() {
        use std::os::unix::fs::symlink;
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().join("sessions");
        let outside = temp.path().join("outside");
        fs::create_dir_all(&root).unwrap();
        fs::create_dir_all(outside.join("run-0")).unwrap();
        write_session(
            &outside.join("run-0/session.jsonl"),
            &header("secret", "/tmp", None),
            &[],
        );
        let scope = SessionScope::new(&root, &[]);
        // Both helpers must refuse the directory before listing it.
        assert!(read_jsonl(&outside.join("run-0"), Some(&scope))
            .unwrap()
            .is_empty());
        assert!(read_dirs(&outside, Some(&scope)).unwrap().is_empty());
        // A symlink to it, reached the way the scan reaches `run-0`.
        let link = root.join("--p--/parent/run-9");
        fs::create_dir_all(link.parent().unwrap()).unwrap();
        symlink(&outside, &link).unwrap();
        assert!(read_jsonl(&link.join("run-0"), Some(&scope))
            .unwrap()
            .is_empty());
        assert!(read_dirs(&link, Some(&scope)).unwrap().is_empty());
    }

    #[test]
    fn handoff_and_mutation_are_mutually_exclusive_both_ways() {
        let temp = tempfile::tempdir().unwrap();
        let file = temp.path().join("s.jsonl");
        write_session(&file, &header("s", "/tmp", None), &[]);
        let path = fs::canonicalize(&file)
            .unwrap()
            .to_string_lossy()
            .into_owned();

        let handoff = HandoffReservation::begin(&path).unwrap();
        assert!(handoff_in_flight(&path));
        // (1) a mutation cannot start while the handoff runs.
        assert!(Reservation::acquire(&path).is_err());
        // A second handoff for the same session is refused.
        assert!(HandoffReservation::begin(&path).is_err());

        drop(handoff);

        // (2) a handoff cannot start while a mutation holds the file.
        let reservation = Reservation::acquire(&path).unwrap();
        let error = HandoffReservation::begin(&path).unwrap_err();
        assert!(error.contains("being archived or renamed"), "{error}");
        drop(reservation);
        let guard = HandoffReservation::begin(&path).unwrap();
        drop(guard);
        assert!(!handoff_in_flight("/elsewhere.jsonl"));
    }

    /// The two sides share one admission lock: a concurrent handoff start and
    /// mutation must never both be admitted for the same file.
    #[test]
    fn handoff_and_mutation_never_overlap_under_concurrency() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        use std::sync::{Arc, Barrier};

        let temp = tempfile::tempdir().unwrap();
        let file = temp.path().join("race.jsonl");
        write_session(&file, &header("race", "/tmp", None), &[]);
        let path = fs::canonicalize(&file)
            .unwrap()
            .to_string_lossy()
            .into_owned();
        let rounds = 20_000usize;
        let overlap = Arc::new(AtomicUsize::new(0));
        let barrier = Arc::new(Barrier::new(2));

        let handoff = {
            let path = path.clone();
            let overlap = Arc::clone(&overlap);
            let barrier = Arc::clone(&barrier);
            std::thread::spawn(move || {
                barrier.wait();
                for _ in 0..rounds {
                    if let Ok(guard) = HandoffReservation::begin(&path) {
                        std::thread::yield_now();
                        if is_reserved(&path) {
                            overlap.fetch_add(1, Ordering::Relaxed);
                        }
                        drop(guard);
                    }
                }
            })
        };
        let mutator = {
            let path = path.clone();
            let overlap = Arc::clone(&overlap);
            let barrier = Arc::clone(&barrier);
            std::thread::spawn(move || {
                barrier.wait();
                for _ in 0..rounds {
                    if let Ok(reservation) = Reservation::acquire(&path) {
                        std::thread::yield_now();
                        if handoff_in_flight(&path) {
                            overlap.fetch_add(1, Ordering::Relaxed);
                        }
                        drop(reservation);
                    }
                }
            })
        };
        handoff.join().unwrap();
        mutator.join().unwrap();
        assert_eq!(
            overlap.load(Ordering::Relaxed),
            0,
            "a handoff and a mutation were admitted for the same session at the same time"
        );
    }

    #[test]
    fn parallel_scan_matches_serial_for_corrupt_and_reordered_store() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().join("sessions");
        let child_root = temp.path().join("subagent-sessions");
        let project_a = temp.path().join("project-a");
        let project_b = temp.path().join("project-b");
        fs::create_dir_all(&project_a).unwrap();
        fs::create_dir_all(&project_b).unwrap();
        let cwd_a = project_a.to_string_lossy().into_owned();
        let cwd_b = project_b.to_string_lossy().into_owned();
        let bucket_a = root.join("--a--");
        let bucket_b = root.join("--b--");
        fs::create_dir_all(&bucket_a).unwrap();
        fs::create_dir_all(&bucket_b).unwrap();

        // Bucket A: out-of-order message times, a corrupt middle line, a
        // mid-file rename, and a corrupt tail that must not erase earlier data.
        let main_a = bucket_a.join("2026-01-01_main.jsonl");
        let main_a_content = format!(
            "{}\n{}\n{{not json}}\n{}\n{}\n{}\n{{bad tail",
            header("main-a", &cwd_a, None),
            message("user", "2026-01-05T00:00:00.000Z", "first user"),
            message("assistant", "2026-01-03T00:00:00.000Z", "older"),
            r#"{"type":"session_info","name":"Mid Rename"}"#,
            message("user", "2026-01-02T00:00:00.000Z", "second")
        );
        fs::write(&main_a, main_a_content).unwrap();
        let main_a_len = fs::metadata(&main_a).unwrap().len();

        // Bucket B: same project cwd; a final no-newline empty session_info
        // clears the name. The message time is later than main_a's.
        let main_b = bucket_b.join("2026-01-04_clear.jsonl");
        let main_b_content = format!(
            "{}\n{}\n{}",
            header("main-b", &cwd_a, None),
            message("user", "2026-01-06T00:00:00.000Z", "later user"),
            r#"{"type":"session_info","name":""}"#
        );
        fs::write(&main_b, main_b_content).unwrap();

        // Verified nested child and nested orphan under bucket A/B parents.
        let child_a = bucket_a.join("2026-01-01_main/run-1/run-0/session.jsonl");
        write_session(
            &child_a,
            &header("child-a", &cwd_a, Some(&main_a.to_string_lossy())),
            &[
                &message("user", "2026-01-07T00:00:00.000Z", "child"),
                r#"{"type":"session_info","name":"child-a"}"#,
            ],
        );
        let orphan_b = bucket_b.join("2026-01-04_clear/run-9/run-0/session.jsonl");
        write_session(
            &orphan_b,
            &header("orphan-b", &cwd_b, Some("/nowhere/parent.jsonl")),
            &[
                &message("user", "2026-01-04T00:00:00.000Z", "orphan"),
                r#"{"type":"session_info","name":"orphan-b"}"#,
            ],
        );

        // A file without a session header is not a session.
        write_session(
            &bucket_b.join("2026-01-01_headerless.jsonl"),
            r#"{"type":"message","message":{"role":"user","content":"no header"}}"#,
            &[],
        );
        // A session with no message time falls back to its header creation.
        let no_message = bucket_b.join("2026-01-01_nomsg.jsonl");
        write_session(&no_message, &header("nomsg", &cwd_b, None), &[]);

        // Configured child root: one verified child, one orphan. These are
        // matched after the main buckets and must keep the same kinds.
        write_session(
            &child_root.join("run-1/run-0/session.jsonl"),
            &header("ext-child", &cwd_a, Some(&main_a.to_string_lossy())),
            &[
                &message("user", "2026-01-08T00:00:00.000Z", "external child"),
                r#"{"type":"session_info","name":"ext-child"}"#,
            ],
        );
        write_session(
            &child_root.join("run-2/run-0/session.jsonl"),
            &header("ext-orphan", &cwd_b, Some("/missing/parent.jsonl")),
            &[
                &message("user", "2026-01-09T00:00:00.000Z", "external orphan"),
                r#"{"type":"session_info","name":"ext-orphan"}"#,
            ],
        );

        let child_roots = std::slice::from_ref(&child_root);
        let serial = scan_inner_with_workers(&root, child_roots, None, 1).unwrap();
        for workers in [2, 3, 4, 8] {
            let parallel = scan_inner_with_workers(&root, child_roots, None, workers).unwrap();
            assert_eq!(
                parallel, serial,
                "worker count {workers} diverged from serial"
            );
        }
        // Production entry points use the same implementation and must match.
        assert_eq!(
            scan_with_child_roots(&root, child_roots).unwrap(),
            serial,
            "public scan_with_child_roots diverged"
        );
        let scope = SessionScope::new(&root, std::slice::from_ref(&child_root));
        assert_eq!(
            scan_inner_with_workers(scope.root(), scope.child_roots(), Some(&scope), 4).unwrap(),
            serial,
            "scope-aware parallel scan diverged"
        );

        let project_a_sessions = &serial
            .iter()
            .find(|project| project.path.as_deref() == Some(cwd_a.as_str()))
            .unwrap()
            .sessions;
        let names: Vec<&str> = project_a_sessions
            .iter()
            .map(|session| session.name.as_deref().unwrap_or(""))
            .collect();
        assert_eq!(names, vec!["ext-child", "child-a", "", "Mid Rename"]);
        let main_a_entry = project_a_sessions
            .iter()
            .find(|session| session.path.ends_with("2026-01-01_main.jsonl"))
            .unwrap();
        assert_eq!(
            main_a_entry.last_activity_ms,
            iso_to_ms("2026-01-05T00:00:00.000Z")
        );
        assert_eq!(main_a_entry.name.as_deref(), Some("Mid Rename"));
        assert_eq!(
            main_a_entry.first_message_preview.as_deref(),
            Some("first user")
        );
        assert_eq!(main_a_entry.size_bytes, Some(main_a_len));
        assert_eq!(main_a_entry.kind, SessionKind::Main);
        let main_b_entry = project_a_sessions
            .iter()
            .find(|session| session.path.ends_with("2026-01-04_clear.jsonl"))
            .unwrap();
        assert_eq!(main_b_entry.name, None);
        assert_eq!(
            main_b_entry.last_activity_ms,
            iso_to_ms("2026-01-06T00:00:00.000Z")
        );
        let nested_child = project_a_sessions
            .iter()
            .find(|session| session.name.as_deref() == Some("child-a"))
            .unwrap();
        assert_eq!(nested_child.kind, SessionKind::Child);
        assert_eq!(
            nested_child.parent_path.as_deref(),
            Some(main_a.to_string_lossy().as_ref())
        );
        let external_child = project_a_sessions
            .iter()
            .find(|session| session.name.as_deref() == Some("ext-child"))
            .unwrap();
        assert_eq!(external_child.kind, SessionKind::Child);
        assert_eq!(
            external_child.parent_path.as_deref(),
            Some(main_a.to_string_lossy().as_ref())
        );

        let project_b_sessions = &serial
            .iter()
            .find(|project| project.path.as_deref() == Some(cwd_b.as_str()))
            .unwrap()
            .sessions;
        assert_eq!(project_b_sessions.len(), 3);
        let no_message_entry = project_b_sessions
            .iter()
            .find(|session| session.path.ends_with("2026-01-01_nomsg.jsonl"))
            .unwrap();
        assert_eq!(
            no_message_entry.last_activity_ms,
            iso_to_ms("2026-01-01T00:00:00.000Z")
        );
        let orphan_b_entry = project_b_sessions
            .iter()
            .find(|session| session.name.as_deref() == Some("orphan-b"))
            .unwrap();
        assert_eq!(orphan_b_entry.kind, SessionKind::Orphan);
        let external_orphan = project_b_sessions
            .iter()
            .find(|session| session.name.as_deref() == Some("ext-orphan"))
            .unwrap();
        assert_eq!(external_orphan.kind, SessionKind::Orphan);
    }

    #[test]
    fn bucket_workers_report_panics_and_deterministic_errors() {
        let buckets: Vec<PathBuf> = (0..4)
            .map(|index| PathBuf::from(format!("/tmp/bucket-{index}")))
            .collect();
        let ordered = map_buckets(&buckets, 3, |bucket| -> Result<PathBuf, String> {
            Ok(bucket.to_path_buf())
        })
        .unwrap();
        assert_eq!(ordered, buckets);

        // A panicking worker must fail the scan instead of dropping its
        // buckets and returning a short "successful" result.
        let panicked = map_buckets(&buckets, 4, |bucket| -> Result<PathBuf, String> {
            if bucket.ends_with("bucket-1") {
                panic!("simulated worker crash");
            }
            Ok(bucket.to_path_buf())
        });
        assert!(
            panicked.unwrap_err().contains("panicked"),
            "worker panic must surface as an error"
        );

        // Worker completion order must not change which error wins: the first
        // failing bucket in sorted order is reported.
        let failed = map_buckets(&buckets, 4, |bucket| -> Result<PathBuf, String> {
            if bucket.ends_with("bucket-3") || bucket.ends_with("bucket-1") {
                Err(format!("bad {}", bucket.display()))
            } else {
                Ok(bucket.to_path_buf())
            }
        });
        assert_eq!(failed, Err("bad /tmp/bucket-1".to_owned()));
    }

    fn deep_arrays(depth: usize) -> String {
        format!("{}{}", "[".repeat(depth), "]".repeat(depth))
    }

    fn collect_jsonl_files(dir: &Path, files: &mut Vec<PathBuf>) {
        if let Ok(entries) = fs::read_dir(dir) {
            for entry in entries.flatten() {
                let path = entry.path();
                if path.is_dir() {
                    collect_jsonl_files(&path, files);
                } else if path.extension().is_some_and(|ext| ext == "jsonl") {
                    files.push(path);
                }
            }
        }
        files.sort();
    }

    #[test]
    fn narrow_projection_matches_value_oracle_on_fixture_store() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().join("sessions");
        let bucket = root.join("--proj--");
        let project_a = temp.path().join("project-a");
        let project_b = temp.path().join("project-b");
        fs::create_dir_all(&bucket).unwrap();
        fs::create_dir_all(&project_a).unwrap();
        fs::create_dir_all(&project_b).unwrap();
        let cwd_a = project_a.to_string_lossy().into_owned();
        let cwd_b = project_b.to_string_lossy().into_owned();

        // Parallel-equivalence fixture shape: corrupt middle, corrupt tail,
        // mid-file rename clearing the name, and out-of-order message times.
        let corrupt = bucket.join("corrupt_reordered_rename.jsonl");
        fs::write(
            &corrupt,
            format!(
                "{}\n{}\n{{not json}}\n{}\n{}\n{}\n{{bad tail",
                header("main-a", &cwd_a, None),
                message("user", "2026-01-05T00:00:00.000Z", "first user"),
                message("assistant", "2026-01-03T00:00:00.000Z", "older"),
                r#"{"type":"session_info","name":"Mid Rename"}"#,
                message("user", "2026-01-02T00:00:00.000Z", "second")
            ),
        )
        .unwrap();

        let clear_name = bucket.join("no_newline_clear.jsonl");
        fs::write(
            &clear_name,
            format!(
                "{}\n{}\n{}",
                header("main-b", &cwd_a, None),
                message("user", "2026-01-06T00:00:00.000Z", "later user"),
                r#"{"type":"session_info","name":""}"#
            ),
        )
        .unwrap();

        let fork = bucket.join("fork_parent.jsonl");
        write_session(
            &fork,
            &header("fork", &cwd_b, Some("/tmp/parent-session.jsonl")),
            &[&message("assistant", "2026-01-07T00:00:00.000Z", "fork")],
        );

        // Invalid UTF-8 stops the scan, unlike valid UTF-8 bad JSON.
        let bad_utf8 = bucket.join("bad_utf8_stops.jsonl");
        let mut bytes = format!(
            "{}\n{}\n",
            header("utf8", &cwd_a, None),
            message("user", "2026-02-01T00:00:00.000Z", "before bad utf8")
        )
        .into_bytes();
        bytes.extend_from_slice(b"{\"type\":\"session_info\",\"name\":\"Bad\xff\"}\n");
        bytes.extend_from_slice(
            format!(
                "{}\n{}\n",
                r#"{"type":"session_info","name":"After bad utf8"}"#,
                message("assistant", "2026-02-09T00:00:00.000Z", "after bad utf8")
            )
            .as_bytes(),
        );
        fs::write(&bad_utf8, bytes).unwrap();

        let duplicate = bucket.join("duplicate_keys.jsonl");
        let duplicate_lines = [
            r#"{"type":"message","type":"session","id":"wrong","id":"dup","timestamp":"2026-03-01T00:00:00.000Z","timestamp":"2026-03-02T00:00:00.000Z","cwd":"/tmp/a","cwd":"/tmp/b","parentSession":123,"parentSession":"/tmp/parent","name":"Header","name":"  Trimmed Header  "}"#,
            r#"{"type":"message","timestamp":"2026-03-03T00:00:00.000Z","message":{"role":"assistant","role":"user","content":"ignored","content":"hello"}}"#,
            r#"{"type":"message","timestamp":"2026-03-04T00:00:00.000Z","message":{"role":"user","role":123,"content":"not used"}}"#,
            r#"{"type":"session_info","name":"Mid Rename","name":"  Second Rename  "}"#,
            r#"{"type":"session_info","name":"Second Rename","name":"   "}"#,
            r#"{"type":"session_info","name":"Restored"}"#,
            r#"{"type":"session_info"}"#,
            r#"{"type":"other","type":"message","timestamp":"2026-03-05T00:00:00.000Z","message":{"role":"assistant","content":[]}}"#,
            r#"{"type":"message","message":{"role":"user","content":"bad"},"message":{"role":"assistant","content":[]},"timestamp":"2026-03-06T00:00:00.000Z"}"#,
            r#"{"type":"message","timestamp":"2026-03-07T00:00:00.000Z","timestamp":123,"message":{"role":"assistant","content":[]}}"#,
        ];
        fs::write(&duplicate, format!("{}\n", duplicate_lines.join("\n"))).unwrap();

        let escaped = bucket.join("escaped_keys.jsonl");
        let escaped_lines = [
            r#"{"\u0074ype":"session","i\u0064":"esc","timestamp":"2026-04-01T00:00:00.000Z","c\u0077d":"/tmp/esc","name":"  Escaped  "}"#,
            r#"{"type":"message","timestamp":"2026-04-02T00:00:00.000Z","\u006dessage":{"r\u006fle":"us\u0065r","content":[{"t\u0079pe":"te\u0078t","t\u0065xt":"h\u0065llo\nw\u00f6rld"}]}}"#,
            r#"{"type":"session_info","n\u0061me":"  \u4e2d\u6587  "}"#,
            r#"{"type":"message","timestamp":"2026-04-03T00:00:00.000Z","message":{"role":"assistant","content":[{"type":"text","text":""},{"text":"no type"},{"type":"text","text":123},{"type":"text","text":"x"}]}}"#,
        ];
        fs::write(&escaped, format!("{}\n", escaped_lines.join("\n"))).unwrap();

        let deep = bucket.join("deep_nesting.jsonl");
        let deep_boundary_ok = format!(
            r#"{{"type":"session_info","name":"Deep Boundary OK","extra":{}}}"#,
            deep_arrays(126)
        );
        let deep_boundary_skip = format!(
            r#"{{"type":"session_info","name":"Deep Boundary Skip","extra":{}}}"#,
            deep_arrays(127)
        );
        let within = format!(
            r#"{{"type":"session_info","name":"Deep OK","extra":{}}}"#,
            deep_arrays(50)
        );
        let over = format!(
            r#"{{"type":"session_info","name":"Should Skip","extra":{}}}"#,
            deep_arrays(200)
        );
        let deep_message_over = String::from(
            r#"{"type":"message","timestamp":"2026-05-11T00:00:00.000Z","message":{"role":"assistant","content":[{"type":"toolCall","input":"#,
        ) + &deep_arrays(200)
            + r#"}]}}"#;
        let deep_message_ok = String::from(
            r#"{"type":"message","timestamp":"2026-05-10T00:00:00.000Z","message":{"role":"assistant","content":[{"type":"toolCall","input":"#,
        ) + &deep_arrays(50)
            + r#"}]}}"#;
        fs::write(
            &deep,
            format!(
                "{}\n{}\n{}\n{}\n{}\n{}\n{}\n",
                header("deep", &cwd_a, None),
                within,
                deep_boundary_ok,
                deep_boundary_skip,
                over,
                deep_message_ok,
                deep_message_over
            ),
        )
        .unwrap();

        let non_object = bucket.join("non_object_lines.jsonl");
        let non_object_lines = [
            header("non-object", &cwd_a, None),
            "123".to_owned(),
            r#""just a string""#.to_owned(),
            "true".to_owned(),
            "null".to_owned(),
            "[1,2,3]".to_owned(),
            r#"{"type":"session_info","name":"After non-object lines"}"#.to_owned(),
        ];
        fs::write(&non_object, non_object_lines.join("\n")).unwrap();
        // Invalid lines the `Value` baseline rejects must stay rejected even
        // when the bad value sits inside a skipped subtree.
        let strict_validation = bucket.join("strict_validation.jsonl");
        let strict_lines = [
            header("strict", &cwd_a, None),
            r#"{"type":"session_info","name":"Valid"}"#.to_owned(),
            r#"{"type":"session_info","name":"Lone","extra":"\ud800"}"#.to_owned(),
            r#"{"type":"session_info","name":"Huge","extra":1e400}"#.to_owned(),
            r#"{"type":"message","timestamp":"2026-10-01T00:00:00.000Z","message":{"role":"assistant","content":[{"type":"toolCall","input":1e400}]}}"#.to_owned(),
            r#"{"type":"session_info","name":"Trailing"} garbage"#.to_owned(),
        ];
        fs::write(&strict_validation, strict_lines.join("\n")).unwrap();

        let long_line = bucket.join("long_line.jsonl");
        let long_text = format!("{}{}", "é中🙂".repeat(100), "x".repeat(300_000));
        let expected_long_preview: String = long_text.chars().take(200).collect();
        assert_eq!(expected_long_preview.chars().count(), 200);
        let long_lines = [
            header("long", &cwd_a, None),
            serde_json::json!({
                "type": "message",
                "timestamp": "2026-06-01T00:00:00.000Z",
                "message": { "role": "user", "content": long_text }
            })
            .to_string(),
            serde_json::json!({
                "type": "message",
                "timestamp": "2026-06-02T00:00:00.000Z",
                "message": {
                    "role": "assistant",
                    "content": [
                        { "type": "text", "text": "line\n\"quoted\"\\slash\t中".repeat(20_000) },
                        { "type": "image", "data": "A".repeat(200_000) },
                        { "type": "toolCall", "input": { "nested": [1, 2, { "k": "v" }] } }
                    ]
                }
            })
            .to_string(),
        ];
        fs::write(&long_line, long_lines.join("\n")).unwrap();

        let preview_blocks = bucket.join("preview_blocks.jsonl");
        let block_lines = [
            header("blocks", &cwd_a, None),
            serde_json::json!({
                "type": "message",
                "timestamp": "2026-07-01T00:00:00.000Z",
                "message": {
                    "role": "user",
                    "content": [
                        { "type": "image", "data": "A".repeat(50_000) },
                        { "type": "text", "text": "alpha" },
                        { "type": "toolCall", "input": { "x": 1 } },
                        { "type": "text", "text": "beta" }
                    ]
                }
            })
            .to_string(),
            r#"{"type":"session_info","name":"Blocks"}"#.to_owned(),
        ];
        fs::write(&preview_blocks, block_lines.join("\n")).unwrap();

        let fallback = bucket.join("preview_fallback.jsonl");
        let fallback_lines = [
            header("fallback", &cwd_a, None),
            r#"{"type":"message","timestamp":"2026-08-01T00:00:00.000Z","message":{"role":"user","content":[{"type":"text","text":""}]}}"#.to_owned(),
            r#"{"type":"message","timestamp":"2026-08-02T00:00:00.000Z","message":{"role":"user","content":123}}"#.to_owned(),
            r#"{"type":"message","timestamp":"2026-08-03T00:00:00.000Z","message":{"role":"user","content":[{"type":"text","text":"second"},{"type":"text","text":""}]}}"#.to_owned(),
        ];
        fs::write(&fallback, fallback_lines.join("\n")).unwrap();

        let newline_only = bucket.join("preview_newline_only.jsonl");
        let newline_lines = [
            header("newline", &cwd_a, None),
            r#"{"type":"message","timestamp":"2026-08-05T00:00:00.000Z","message":{"role":"user","content":[{"type":"text","text":""},{"type":"text","text":""}]}}"#.to_owned(),
        ];
        fs::write(&newline_only, newline_lines.join("\n")).unwrap();

        let timestamps = bucket.join("timestamps_and_types.jsonl");
        let timestamp_lines = [
            header("ts", &cwd_a, None),
            serde_json::json!({
                "type": "message",
                "timestamp": 123,
                "message": {
                    "role": "user",
                    "content": "first",
                    "timestamp": 1_700_000_000_000i64
                }
            })
            .to_string(),
            serde_json::json!({
                "type": "message",
                "timestamp": "not-a-time",
                "message": { "role": "assistant", "content": [], "timestamp": 1_700_000_000_500i64 }
            })
            .to_string(),
            serde_json::json!({
                "type": "message",
                "timestamp": "2026-04-01T00:00:00.000Z",
                "message": { "role": "assistant", "content": [], "timestamp": 99_999_999_999_999i64 }
            })
            .to_string(),
            serde_json::json!({
                "type": "message",
                "message": { "role": "assistant", "content": [], "timestamp": "1700000000700" }
            })
            .to_string(),
            serde_json::json!({
                "type": "message",
                "message": { "role": "assistant", "content": [], "timestamp": 1_700_000_000_800.0 }
            })
            .to_string(),
            serde_json::json!({
                "type": "message",
                "timestamp": "2026-05-01T00:00:00.000Z",
                "message": { "role": 7, "content": "role wrong type" }
            })
            .to_string(),
            serde_json::json!({
                "type": "message",
                "timestamp": "2026-05-02T00:00:00.000Z",
                "message": "not an object"
            })
            .to_string(),
        ];
        fs::write(&timestamps, timestamp_lines.join("\n")).unwrap();

        let negative = bucket.join("negative_nested_timestamp.jsonl");
        let negative_lines = [
            header("neg", &cwd_a, None),
            serde_json::json!({
                "type": "message",
                "message": { "role": "user", "content": "neg", "timestamp": -5 }
            })
            .to_string(),
        ];
        fs::write(&negative, negative_lines.join("\n")).unwrap();

        let wrong_types = bucket.join("wrong_types.jsonl");
        let wrong_lines = [
            r#"{"type":"session","id":"wt","timestamp":123,"cwd":42,"parentSession":true,"name":"Initial"}"#,
            r#"{"type":"message","timestamp":"2026-09-02T00:00:00.000Z","message":{"role":"user","content":"hi"}}"#,
            r#"{"type":"session_info","name":123}"#,
            r#"{"type":"session","id":"wt2","timestamp":"2026-09-03T00:00:00.000Z","cwd":"/tmp/wt2","name":""}"#,
        ];
        fs::write(&wrong_types, format!("{}\n", wrong_lines.join("\n"))).unwrap();

        // Headerless, empty, empty-id and missing-id files are not sessions.
        write_session(
            &bucket.join("headerless.jsonl"),
            r#"{"type":"message","message":{"role":"user","content":"no header"}}"#,
            &[],
        );
        fs::write(bucket.join("empty.jsonl"), "").unwrap();
        write_session(
            &bucket.join("empty_id.jsonl"),
            r#"{"type":"session","id":"","timestamp":"2026-01-01T00:00:00.000Z","cwd":"/tmp"}"#,
            &[],
        );
        write_session(
            &bucket.join("missing_id.jsonl"),
            r#"{"type":"session","timestamp":"2026-01-01T00:00:00.000Z","cwd":"/tmp"}"#,
            &[],
        );

        let mut files = Vec::new();
        collect_jsonl_files(temp.path(), &mut files);
        assert!(files.len() >= 16, "fixture files: {files:?}");
        for file in &files {
            assert_eq!(
                read_session(file),
                read_session_value_oracle(file),
                "narrow projection diverged from Value oracle for {}",
                file.display()
            );
        }

        let by_name = |name: &str| -> Option<ScannedSession> {
            let file = files
                .iter()
                .find(|file| file.file_name().and_then(|v| v.to_str()) == Some(name))
                .unwrap_or_else(|| panic!("missing fixture file {name}"));
            read_session(file)
        };

        let corrupt_entry = by_name("corrupt_reordered_rename.jsonl").unwrap();
        assert_eq!(corrupt_entry.name.as_deref(), Some("Mid Rename"));
        assert_eq!(
            corrupt_entry.last_activity_ms,
            iso_to_ms("2026-01-05T00:00:00.000Z")
        );
        assert_eq!(corrupt_entry.first_message.as_deref(), Some("first user"));
        assert_eq!(
            corrupt_entry.created_at.as_deref(),
            Some("2026-01-01T00:00:00.000Z")
        );
        assert_eq!(corrupt_entry.cwd.as_deref(), Some(cwd_a.as_str()));

        let cleared = by_name("no_newline_clear.jsonl").unwrap();
        assert_eq!(cleared.name, None);
        assert_eq!(
            cleared.last_activity_ms,
            iso_to_ms("2026-01-06T00:00:00.000Z")
        );
        assert_eq!(cleared.first_message.as_deref(), Some("later user"));

        let fork_entry = by_name("fork_parent.jsonl").unwrap();
        assert_eq!(
            fork_entry.parent_session.as_deref(),
            Some("/tmp/parent-session.jsonl")
        );

        // Bad UTF-8 stopped the scan before the later rename and message.
        let utf8_entry = by_name("bad_utf8_stops.jsonl").unwrap();
        assert_eq!(utf8_entry.name, None);
        assert_eq!(
            utf8_entry.last_activity_ms,
            iso_to_ms("2026-02-01T00:00:00.000Z")
        );
        assert_eq!(utf8_entry.first_message.as_deref(), Some("before bad utf8"));

        let duplicate_entry = by_name("duplicate_keys.jsonl").unwrap();
        assert_eq!(duplicate_entry.name, None);
        assert_eq!(duplicate_entry.cwd.as_deref(), Some("/tmp/b"));
        assert_eq!(
            duplicate_entry.parent_session.as_deref(),
            Some("/tmp/parent")
        );
        assert_eq!(
            duplicate_entry.created_at.as_deref(),
            Some("2026-03-02T00:00:00.000Z")
        );
        assert_eq!(duplicate_entry.first_message.as_deref(), Some("hello"));
        assert_eq!(
            duplicate_entry.last_activity_ms,
            iso_to_ms("2026-03-06T00:00:00.000Z")
        );

        let escaped_entry = by_name("escaped_keys.jsonl").unwrap();
        assert_eq!(escaped_entry.name.as_deref(), Some("中文"));
        assert_eq!(escaped_entry.cwd.as_deref(), Some("/tmp/esc"));
        assert_eq!(escaped_entry.first_message.as_deref(), Some("hello\nwörld"));
        assert_eq!(
            escaped_entry.last_activity_ms,
            iso_to_ms("2026-04-03T00:00:00.000Z")
        );

        let deep_entry = by_name("deep_nesting.jsonl").unwrap();
        assert_eq!(deep_entry.name.as_deref(), Some("Deep Boundary OK"));
        assert_eq!(
            deep_entry.last_activity_ms,
            iso_to_ms("2026-05-10T00:00:00.000Z")
        );

        let non_object_entry = by_name("non_object_lines.jsonl").unwrap();
        assert_eq!(
            non_object_entry.name.as_deref(),
            Some("After non-object lines")
        );
        let strict_entry = by_name("strict_validation.jsonl").unwrap();
        assert_eq!(strict_entry.name.as_deref(), Some("Valid"));
        assert_eq!(
            strict_entry.last_activity_ms,
            iso_to_ms("2026-01-01T00:00:00.000Z")
        );

        let long_entry = by_name("long_line.jsonl").unwrap();
        assert_eq!(
            long_entry.first_message.as_deref(),
            Some(expected_long_preview.as_str())
        );
        assert_eq!(
            long_entry.last_activity_ms,
            iso_to_ms("2026-06-02T00:00:00.000Z")
        );

        let blocks_entry = by_name("preview_blocks.jsonl").unwrap();
        assert_eq!(blocks_entry.first_message.as_deref(), Some("alpha\nbeta"));
        assert_eq!(blocks_entry.name.as_deref(), Some("Blocks"));

        let fallback_entry = by_name("preview_fallback.jsonl").unwrap();
        assert_eq!(fallback_entry.first_message.as_deref(), Some("second\n"));
        assert_eq!(
            fallback_entry.last_activity_ms,
            iso_to_ms("2026-08-03T00:00:00.000Z")
        );

        let newline_entry = by_name("preview_newline_only.jsonl").unwrap();
        assert_eq!(newline_entry.first_message.as_deref(), Some("\n"));

        let timestamp_entry = by_name("timestamps_and_types.jsonl").unwrap();
        assert_eq!(timestamp_entry.first_message.as_deref(), Some("first"));
        assert_eq!(
            timestamp_entry.last_activity_ms,
            iso_to_ms("2026-04-01T00:00:00.000Z")
        );

        let negative_entry = by_name("negative_nested_timestamp.jsonl").unwrap();
        assert_eq!(negative_entry.last_activity_ms, Some(-5));

        let wrong_entry = by_name("wrong_types.jsonl").unwrap();
        assert_eq!(wrong_entry.name, None);
        assert_eq!(wrong_entry.cwd.as_deref(), Some("/tmp/wt2"));
        assert_eq!(wrong_entry.parent_session, None);
        assert_eq!(
            wrong_entry.created_at.as_deref(),
            Some("2026-09-03T00:00:00.000Z")
        );
        assert_eq!(
            wrong_entry.last_activity_ms,
            iso_to_ms("2026-09-02T00:00:00.000Z")
        );

        for name in [
            "headerless.jsonl",
            "empty.jsonl",
            "empty_id.jsonl",
            "missing_id.jsonl",
        ] {
            assert_eq!(by_name(name), None, "{name} must not be a session");
        }
    }

    fn scan_bucket_value_oracle(bucket: &Path) -> Result<Vec<(PathBuf, ScannedSession)>, String> {
        let mut found: Vec<(PathBuf, ScannedSession)> = Vec::new();
        for path in read_jsonl(bucket, None)? {
            if let Some(session) = read_session_value_oracle(&path) {
                found.push((path, session));
            }
        }
        for parent_dir in read_dirs(bucket, None)? {
            let Some(parent_name) = parent_dir.file_name() else {
                continue;
            };
            let parent_file = bucket.join(format!("{}.jsonl", parent_name.to_string_lossy()));
            for run_dir in read_dirs(&parent_dir, None)? {
                let run_session_dir = run_dir.join("run-0");
                for path in read_jsonl(&run_session_dir, None)? {
                    let Some(mut session) = read_session_value_oracle(&path) else {
                        continue;
                    };
                    let linked = session
                        .parent_session
                        .as_deref()
                        .map(PathBuf::from)
                        .is_some_and(|declared| same_file(&declared, &parent_file));
                    if linked {
                        session.kind = Some(SessionKind::Child);
                        session.parent_path = Some(parent_file.to_string_lossy().into_owned());
                    } else {
                        session.kind = Some(SessionKind::Orphan);
                    }
                    found.push((path, session));
                }
            }
        }
        Ok(found)
    }

    fn scan_value_baseline_with_workers(
        root: &Path,
        workers: usize,
    ) -> Result<Vec<ManagedProject>, String> {
        let buckets = read_dirs(root, None)?;
        let found: Vec<(PathBuf, ScannedSession)> =
            map_buckets(&buckets, workers, scan_bucket_value_oracle)?
                .into_iter()
                .flatten()
                .collect();
        Ok(group_by_project(found))
    }

    fn benchmark_templates() -> (String, String, String, Vec<String>) {
        let mut nested_items = String::new();
        for index in 0..1500 {
            if index > 0 {
                nested_items.push(',');
            }
            nested_items.push_str(&format!(
                r#"{{"id":{index},"ok":true,"label":"nested-tool-payload","values":[1,2,3,4],"meta":{{"k":"v"}}}}"#
            ));
        }
        let nested_line = String::from(
            r#"{"type":"message","timestamp":"2026-06-01T00:00:00.000Z","message":{"role":"assistant","content":[{"type":"text","text":"running tool"},{"type":"toolCall","id":"call-1","name":"bash","arguments":{"command":"echo","payload":["#,
        ) + &nested_items
            + r#"]}}]}}"#;
        assert!(
            serde_json::from_str::<Value>(&nested_line).is_ok(),
            "nested benchmark template must be valid JSON"
        );

        let mut escaped_body = String::new();
        for _ in 0..9000 {
            escaped_body.push_str(r#"line\n\"quoted\"\\slash\t\u4e2d"#);
        }
        let escaped_line = String::from(
            r#"{"type":"message","timestamp":"2026-06-02T00:00:00.000Z","message":{"role":"assistant","content":[{"type":"text","text":""#,
        ) + &escaped_body
            + r#""}]}}"#;
        assert!(
            serde_json::from_str::<Value>(&escaped_line).is_ok(),
            "escaped benchmark template must be valid JSON"
        );

        let base64_data = "A".repeat(100_000);
        let base64_line = String::from(
            r#"{"type":"message","timestamp":"2026-06-03T00:00:00.000Z","message":{"role":"assistant","content":[{"type":"image","data":""#,
        ) + &base64_data
            + r#""},{"type":"text","text":"described"}]}}"#;
        assert!(
            serde_json::from_str::<Value>(&base64_line).is_ok(),
            "base64 benchmark template must be valid JSON"
        );

        let typical_text = "session tool output text ".repeat(60);
        let typical_lines = vec![
            message("assistant", "2026-06-04T00:00:00.000Z", &typical_text),
            message("user", "2026-06-04T00:00:01.000Z", &typical_text),
            serde_json::json!({
                "type": "message",
                "timestamp": "2026-06-04T00:00:02.000Z",
                "message": { "role": "toolResult", "content": [{ "type": "text", "text": typical_text }] }
            })
            .to_string(),
            serde_json::json!({
                "type": "message",
                "timestamp": "2026-06-04T00:00:03.000Z",
                "message": {
                    "role": "assistant",
                    "content": [
                        { "type": "text", "text": "short reply" },
                        { "type": "toolCall", "id": "c2", "name": "read", "arguments": { "path": "/tmp/file.txt", "offset": 0 } }
                    ]
                }
            })
            .to_string(),
        ];
        (nested_line, escaped_line, base64_line, typical_lines)
    }

    fn write_benchmark_fixture(root: &Path, target_bytes: u64) -> Result<u64, String> {
        use std::io::{BufWriter, Write};

        let (nested_line, escaped_line, base64_line, typical_lines) = benchmark_templates();
        let bucket_count = 16usize;
        let files_per_bucket = 2usize;
        let file_count = bucket_count * files_per_bucket;
        let per_file_target = target_bytes / file_count as u64;
        let avg_typical_len =
            typical_lines.iter().map(String::len).sum::<usize>() / typical_lines.len();
        let mut file_index = 0usize;
        for bucket_index in 0..bucket_count {
            let bucket = root.join(format!("--bench-{bucket_index:02}--"));
            fs::create_dir_all(&bucket).map_err(|error| error.to_string())?;
            for _ in 0..files_per_bucket {
                let path = bucket.join(format!("bench-{file_index}.jsonl"));
                let file = fs::File::create(&path).map_err(|error| error.to_string())?;
                let mut writer = BufWriter::with_capacity(1 << 20, file);
                let mut written = 0u64;
                let mut write_line = |line: &str, written: &mut u64| -> Result<(), String> {
                    writer
                        .write_all(line.as_bytes())
                        .map_err(|error| error.to_string())?;
                    writer.write_all(b"\n").map_err(|error| error.to_string())?;
                    *written += line.len() as u64 + 1;
                    Ok(())
                };
                let header_line = header(
                    &format!("bench-{file_index}"),
                    &format!("/tmp/picot-bench-project-{}", file_index % 8),
                    None,
                );
                write_line(&header_line, &mut written)?;
                let first_user = message("user", "2026-01-01T00:00:00.000Z", "benchmark first");
                write_line(&first_user, &mut written)?;

                let remaining = per_file_target.saturating_sub(written);
                let mut nested_left = (remaining * 45 / 100) / nested_line.len() as u64;
                let mut escaped_left = (remaining * 25 / 100) / escaped_line.len() as u64;
                let mut base64_left = (remaining * 15 / 100) / base64_line.len() as u64;
                let mut typical_left = (remaining * 15 / 100) / avg_typical_len.max(1) as u64;
                let mut typical_index = 0usize;
                while nested_left > 0 || escaped_left > 0 || base64_left > 0 || typical_left > 0 {
                    if nested_left > 0 {
                        write_line(&nested_line, &mut written)?;
                        nested_left -= 1;
                    }
                    if escaped_left > 0 {
                        write_line(&escaped_line, &mut written)?;
                        escaped_left -= 1;
                    }
                    if base64_left > 0 {
                        write_line(&base64_line, &mut written)?;
                        base64_left -= 1;
                    }
                    if typical_left > 0 {
                        write_line(
                            &typical_lines[typical_index % typical_lines.len()],
                            &mut written,
                        )?;
                        typical_index += 1;
                        typical_left -= 1;
                    }
                }
                while written < per_file_target {
                    write_line(
                        &typical_lines[typical_index % typical_lines.len()],
                        &mut written,
                    )?;
                    typical_index += 1;
                }
                writer.flush().map_err(|error| error.to_string())?;
                file_index += 1;
            }
        }
        let mut total_bytes = 0u64;
        let mut files = Vec::new();
        collect_jsonl_files(root, &mut files);
        for file in files {
            total_bytes += fs::metadata(&file)
                .map_err(|error| error.to_string())?
                .len();
        }
        Ok(total_bytes)
    }

    #[derive(Clone, Copy)]
    enum BenchScanner {
        Value,
        Narrow,
    }

    fn run_bench_scan(scanner: BenchScanner, root: &Path, workers: usize) -> Vec<ManagedProject> {
        match scanner {
            BenchScanner::Value => scan_value_baseline_with_workers(root, workers).unwrap(),
            BenchScanner::Narrow => scan_inner_with_workers(root, &[], None, workers).unwrap(),
        }
    }

    #[test]
    #[ignore = "writes a ~1 GiB synthetic store into the temp directory"]
    fn benchmark_narrow_projection_against_value_scanner() {
        use std::time::{Duration, Instant};

        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().join("sessions");
        fs::create_dir_all(&root).unwrap();
        let target_bytes = 1024 * 1024 * 1024u64;
        let actual_bytes = write_benchmark_fixture(&root, target_bytes).unwrap();
        println!(
            "BENCH fixture bytes={} ({:.2} GiB)",
            actual_bytes,
            actual_bytes as f64 / (1024.0 * 1024.0 * 1024.0)
        );
        let workers = scan_worker_limit();
        println!("BENCH workers={workers}");

        let narrow_result = run_bench_scan(BenchScanner::Narrow, &root, workers);
        let value_result = run_bench_scan(BenchScanner::Value, &root, workers);
        assert_eq!(
            narrow_result, value_result,
            "narrow projection diverged from Value baseline on the synthetic store"
        );
        let session_count: usize = narrow_result.iter().map(|p| p.sessions.len()).sum();
        println!("BENCH results_checked sessions={session_count}");

        let variants = [
            ("value_serial", BenchScanner::Value, 1usize),
            ("narrow_serial", BenchScanner::Narrow, 1usize),
            ("value_parallel", BenchScanner::Value, workers),
            ("narrow_parallel", BenchScanner::Narrow, workers),
        ];
        let rounds = 3usize;
        let mut samples: Vec<Vec<Duration>> = vec![Vec::new(); variants.len()];
        for round in 0..rounds {
            let order: Vec<usize> = if round % 2 == 0 {
                (0..variants.len()).collect()
            } else {
                (0..variants.len()).rev().collect()
            };
            for index in order {
                let (name, scanner, worker_count) = variants[index];
                let start = Instant::now();
                let result = run_bench_scan(scanner, &root, worker_count);
                let elapsed = start.elapsed();
                std::hint::black_box(&result);
                println!(
                    "BENCH sample round={round} variant={name} ms={:.1}",
                    elapsed.as_secs_f64() * 1000.0
                );
                samples[index].push(elapsed);
            }
        }
        let medians: Vec<f64> = samples
            .iter_mut()
            .map(|times| {
                times.sort();
                times[times.len() / 2].as_secs_f64() * 1000.0
            })
            .collect();
        for (index, (name, _, _)) in variants.iter().enumerate() {
            println!("BENCH median variant={name} ms={:.1}", medians[index]);
        }
        let serial_speedup = (medians[0] - medians[1]) / medians[0] * 100.0;
        let parallel_speedup = (medians[2] - medians[3]) / medians[2] * 100.0;
        println!("BENCH speedup serial={serial_speedup:.1}% parallel={parallel_speedup:.1}%");
    }
}
