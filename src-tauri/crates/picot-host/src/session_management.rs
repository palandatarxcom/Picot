// ABOUTME: Discovers every Pi project session for the Settings session manager.
// ABOUTME: Read-only scan plus non-overwriting archive moves; no session history is rewritten.
use serde::Serialize;
use serde_json::Value;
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

fn scan_inner(
    root: &Path,
    child_roots: &[PathBuf],
    scope: Option<&SessionScope>,
) -> Result<Vec<ManagedProject>, String> {
    let mut found: Vec<(PathBuf, ScannedSession)> = Vec::new();
    let buckets = read_dirs(root, scope)?;
    for bucket in &buckets {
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
                    let Some(session) = read_session(&path) else {
                        continue;
                    };
                    let linked = session
                        .parent_session
                        .as_deref()
                        .map(PathBuf::from)
                        .is_some_and(|declared| same_file(&declared, &parent_file));
                    found.push((path, session));
                    if let Some((_, recorded)) = found.last_mut() {
                        if !linked {
                            // Keep the record but never let an unverifiable
                            // relation drive a cascade.
                            recorded.kind = Some(SessionKind::Orphan);
                        } else {
                            recorded.kind = Some(SessionKind::Child);
                            recorded.parent_path = Some(parent_file.to_string_lossy().into_owned());
                        }
                    }
                }
            }
        }
    }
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

/// Display snippet for the list row. Only the list uses this; the transcript and
/// the handoff use [`message_text`].
fn message_snippet(entry: &Value, cap: usize) -> Option<String> {
    message_text(entry).map(|text| text.chars().take(cap).collect())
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
                    last_activity_ms = Some(last_activity_ms.map_or(stamp, |best| best.max(stamp)));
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
}
