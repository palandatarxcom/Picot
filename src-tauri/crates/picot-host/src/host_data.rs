// ABOUTME: Host data-plane reads for registry-authorized workspaces.
// ABOUTME: Resolves workspace roots through shared MetadataStore authority.
use crate::session_search;
use serde::Serialize;
use std::collections::{BTreeMap, HashMap};
use std::io::{BufRead, BufReader};
use std::path::{Component, Path, PathBuf};

/// Sessions at or below this size (16 MiB) keep the full-history legacy path;
/// only files larger than it are read through unidirectional paging. The local
/// session scan put 715/722 files at or below 16 MiB, leaving 7 paged.
pub const SESSION_PAGING_THRESHOLD_BYTES: u64 = 16 * 1024 * 1024;

pub fn session_history_mode_for_bytes(bytes: Option<u64>) -> &'static str {
    match bytes {
        Some(len) if len > SESSION_PAGING_THRESHOLD_BYTES => "paged",
        _ => "legacy",
    }
}

/// Canonical size of an existing `.jsonl` regular file; `None` for missing,
/// non-JSONL, or unreadable paths (callers route those through legacy).
pub fn jsonl_file_size(path: &Path) -> Option<u64> {
    let canonical = path.canonicalize().ok()?;
    if canonical
        .extension()
        .and_then(|extension| extension.to_str())
        != Some("jsonl")
    {
        return None;
    }
    let metadata = std::fs::metadata(&canonical).ok()?;
    metadata.is_file().then_some(metadata.len())
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileMentionCandidate {
    pub value: String,
    pub label: String,
    pub description: String,
    pub is_directory: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileMentionSearchResult {
    pub items: Vec<FileMentionCandidate>,
    pub truncated: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileEntry {
    pub name: String,
    pub relative_path: String,
    pub kind: FileKind,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionSummary {
    pub id: String,
    pub timestamp: String,
    pub name: Option<String>,
    pub first_message: Option<String>,
    pub workspace_id: String,
    pub file_name: String,
    pub modified_at_ms: u128,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionTreeSnapshot {
    pub entries: Vec<serde_json::Value>,
    pub leaf_id: Option<String>,
}
/// Bounded Info-panel variant of [`SessionTreeSnapshot`]: same entries and
/// leaf, plus whether the byte budget cut or shrank anything. Only the
/// `view: "info"` request shape carries `truncated`; the plain snapshot's
/// wire shape is unchanged for other callers.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InfoSessionTreeSnapshot {
    pub entries: Vec<serde_json::Value>,
    pub leaf_id: Option<String>,
    pub truncated: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum FileKind {
    File,
    Directory,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionSearchMatch {
    pub role: String,
    pub snippet: String,
    pub entry_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionSearchResult {
    pub session_id: String,
    pub session_name: Option<String>,
    pub session_timestamp: String,
    pub first_message: Option<String>,
    pub file_name: String,
    pub entry_id: Option<String>,
    pub matches: Vec<SessionSearchMatch>,
}

/// Per-model usage attribution (session-breakdown口径): every model a
/// session touched carries its own cost/token/message share.
#[derive(Debug, Default, Clone)]
pub(crate) struct ModelTally {
    pub(crate) cost: f64,
    pub(crate) tokens: u64,
    pub(crate) messages: u64,
}

#[derive(Debug, Default, Clone)]
pub struct SessionMetrics {
    pub(crate) id: String,
    pub(crate) title: String,
    pub(crate) cwd: Option<PathBuf>,
    pub(crate) cwd_canonical: Option<PathBuf>,
    pub(crate) model: String,
    pub(crate) timestamp: String,
    pub(crate) total_cost: f64,
    pub(crate) input_tokens: u64,
    pub(crate) output_tokens: u64,
    pub(crate) cache_read: u64,
    pub(crate) cache_write: u64,
    pub(crate) assistant_messages: u64,
    pub(crate) tool_calls: u64,
    pub(crate) user_messages: u64,
    pub(crate) tool_cost_by_name: HashMap<String, f64>,
    pub(crate) messages_total: u64,
    pub(crate) models_used: BTreeMap<String, ModelTally>,
}

/// Why a by-id session lookup produced nothing. `Duplicate` is a real state,
/// not a miss: two files in the project's directories claim one session id, and
/// guessing one of them would silently show the wrong transcript.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SessionLookupError {
    UnknownWorkspace,
    NotFound,
    Duplicate,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum HostDataError {
    UnknownWorkspace,
    InvalidRelativePath,
    OutsideWorkspace,
    NotDirectory,
    /// Upstream mention-query guard: bad token shape (no `@` prefix, NUL,
    /// mid-word traversal, Windows bare `@/`, root declaration mismatch).
    InvalidMentionQuery,
    /// Wide-root search root does not exist or is unreachable (missing drive,
    /// UNC timeout) — contract E distinguishes this from "no matches".
    MentionRootUnavailable(String),
    /// The workspace root, or the requested directory under it, was reachable
    /// before and is not now: unmounted volume, offline share, stale network
    /// handle. Never a deletion signal — the WebView keeps its cache.
    TemporarilyUnavailable,
    Io(String),
}

#[derive(Clone)]
pub struct HostDataPlane {
    metadata: crate::metadata_store::SharedMetadataStore,
    session_root: Option<PathBuf>,
    /// Parsed-metrics cache for the cost dashboard scan; shared with the
    /// startup prewarm thread, so the first Usage open is already warm.
    cost_cache: std::sync::Arc<std::sync::Mutex<crate::cost_compat::SessionMetricsCache>>,
}

impl HostDataPlane {
    /// Codex reset-credit ledger passthrough (spec 2026-09-22): the ledger
    /// lives in the shared metadata store; callers get the raw String error.
    pub fn reset_credit_open(&self) -> Result<String, String> {
        self.metadata
            .lock()
            .map_err(|_| "Picot metadata lock poisoned".to_owned())?
            .reset_credit_open()
    }

    pub fn reset_credit_settle(&self, operation_id: &str, status: &str) -> Result<(), String> {
        self.metadata
            .lock()
            .map_err(|_| "Picot metadata lock poisoned".to_owned())?
            .reset_credit_settle(operation_id, status)
    }

    pub fn new(metadata: crate::metadata_store::SharedMetadataStore) -> Self {
        Self::with_metadata(metadata)
    }

    /// A boolean user preference, or `None` when unset. One accessor so every
    /// caller reads the same DB-backed value the Settings toggles write.
    pub fn preference_bool(&self, key: &str) -> Option<bool> {
        self.metadata
            .lock()
            .ok()
            .and_then(|store| store.pref_get(key).ok())
            .flatten()
            .and_then(|value| value.as_bool())
    }

    fn with_metadata(metadata: crate::metadata_store::SharedMetadataStore) -> Self {
        Self {
            metadata,
            session_root: None,
            cost_cache: std::sync::Arc::new(std::sync::Mutex::new(
                crate::cost_compat::SessionMetricsCache::default(),
            )),
        }
    }

    pub fn workspace_root(&self, workspace_id: &str) -> Result<PathBuf, HostDataError> {
        self.metadata
            .lock()
            .map_err(|_| HostDataError::UnknownWorkspace)?
            .canonical_root_for_workspace_id(workspace_id)
            .map_err(|_| HostDataError::UnknownWorkspace)
    }

    pub fn with_session_root(mut self, session_root: PathBuf) -> Self {
        self.session_root = Some(session_root);
        self
    }

    /// Shared handle for the startup prewarm thread.
    pub fn cost_metrics_cache(
        &self,
    ) -> std::sync::Arc<std::sync::Mutex<crate::cost_compat::SessionMetricsCache>> {
        std::sync::Arc::clone(&self.cost_cache)
    }

    /// Persist the bucket directory reported by Pi's `sessionFile` RPC field.
    /// The host never derives a bucket from workspace paths or scans sessions to
    /// discover one.
    pub fn record_pi_session_bucket(
        &self,
        workspace_id: &str,
        session_file: &str,
    ) -> Result<bool, String> {
        let bucket = Path::new(session_file)
            .parent()
            .and_then(Path::file_name)
            .and_then(|name| name.to_str())
            .ok_or_else(|| "Pi returned an invalid sessionFile path".to_string())?;
        let mut metadata = self
            .metadata
            .lock()
            .map_err(|_| "Picot metadata lock poisoned".to_string())?;
        metadata.set_workspace_session_bucket_from_pi(workspace_id, bucket)
    }

    /// Resolve the single persisted bucket for a workspace. The registry owns
    /// this identity; a missing or invalid value has no fallback scan.
    pub fn session_bucket_for_workspace(&self, workspace_id: &str) -> Option<PathBuf> {
        let session_root = self.session_root.as_ref()?;
        let row = self
            .metadata
            .lock()
            .ok()?
            .get_workspace(workspace_id)
            .ok()??;
        let bucket = row.session_bucket?;
        crate::metadata_store::MetadataStore::is_valid_session_bucket_name(&bucket)
            .then(|| session_root.join(bucket))
    }

    /// Record every Pi session directory this workspace ALREADY has on disk, so
    /// a project added with existing history can list and open it without
    /// spawning a probe runtime (Dr. Lin 2026-12-02).
    ///
    /// This is a COMPLETE per-file attribution scan, not a sample: every
    /// directory in the session root and every `.jsonl` header in it is read
    /// (bounded by [`DISCOVERY_DIR_CAP`]/[`DISCOVERY_FILE_CAP`], which exist to
    /// protect the host, not to make the answer cheap). Consequences:
    /// - a directory is claimed only when one of its headers names this
    ///   workspace's cwd — the encoding alone is ambiguous (`/a/b-c` and
    ///   `/a/b/c` fold to one name) and another project's history must never be
    ///   claimed;
    /// - alias spellings Pi cannot be told about (`/tmp/x` vs `/private/tmp/x`,
    ///   a symlinked ancestor) are found because the HEADER decides, not the
    ///   name;
    /// - when the scan completes and no directory holds this project's sessions,
    ///   the canonical Pi name is recorded instead, which the read path turns
    ///   into "0 sessions" — a proven empty history, not "not registered yet";
    /// - an unreadable root/directory/file, or a cap hit, reports
    ///   `complete: false` and writes NOTHING: the caller must present that as
    ///   "可能不完整", never as "no history".
    pub fn discover_workspace_session_dirs(
        &self,
        workspace_id: &str,
    ) -> Result<SessionDirDiscovery, String> {
        let Some(session_root) = self.session_root.as_ref() else {
            return Ok(SessionDirDiscovery::incomplete());
        };
        let workspace = self
            .workspace_root(workspace_id)
            .map_err(|_| "workspace_not_found".to_string())?;
        // A brand-new install has no session root yet: that is an EMPTY history
        // (proven 0), not a failed scan. Only a permission/I-O failure is
        // "incomplete" (Dr. Lin 2026-12-02 acceptance finding).
        let canonical_root = match session_root.canonicalize() {
            Ok(root) => root,
            Err(error) if entry_error_is_race(&error) => {
                let outcome = SessionDirDiscovery {
                    dir_names: Vec::new(),
                    scanned_dirs: 0,
                    scanned_files: 0,
                    complete: true,
                };
                self.record_discovered_session_dirs(workspace_id, &outcome.dir_names)?;
                return Ok(outcome);
            }
            Err(_) => return Ok(SessionDirDiscovery::incomplete()),
        };
        let entries = match std::fs::read_dir(&canonical_root) {
            Ok(entries) => entries,
            Err(error) if entry_error_is_race(&error) => {
                let outcome = SessionDirDiscovery {
                    dir_names: Vec::new(),
                    scanned_dirs: 0,
                    scanned_files: 0,
                    complete: true,
                };
                self.record_discovered_session_dirs(workspace_id, &outcome.dir_names)?;
                return Ok(outcome);
            }
            Err(_) => return Ok(SessionDirDiscovery::incomplete()),
        };
        let mut outcome = SessionDirDiscovery {
            dir_names: Vec::new(),
            scanned_dirs: 0,
            scanned_files: 0,
            complete: true,
        };
        for entry in entries {
            let entry = match entry {
                Ok(entry) => entry,
                Err(error) if entry_error_is_race(&error) => continue,
                Err(_) => {
                    outcome.complete = false;
                    break;
                }
            };
            if outcome.scanned_dirs >= DISCOVERY_DIR_CAP {
                outcome.complete = false;
                break;
            }
            // A directory that vanished mid-scan (or a symlink out of the root)
            // is skipped; anything else that cannot be resolved is incomplete.
            let directory = match entry.path().canonicalize() {
                Ok(directory) => directory,
                Err(error) if entry_error_is_race(&error) => continue,
                Err(_) => {
                    outcome.complete = false;
                    continue;
                }
            };
            if directory.strip_prefix(&canonical_root).is_err() || !directory.is_dir() {
                // A symlink out of the root is not Pi history we may read.
                continue;
            }
            let Some(name) = directory
                .file_name()
                .map(|name| name.to_string_lossy().into_owned())
            else {
                continue;
            };
            if !crate::metadata_store::MetadataStore::is_valid_session_bucket_name(&name) {
                continue;
            }
            outcome.scanned_dirs += 1;
            match directory_holds_workspace_sessions(&directory, &workspace, &mut outcome) {
                Some(true) => outcome.dir_names.push(name),
                Some(false) => {}
                None => outcome.complete = false,
            }
        }
        // Verified directories are recorded even when the scan did not finish:
        // ownership was proven per file and the read path re-verifies every
        // header. An empty result still writes NOTHING unless the scan
        // completed, so an unfinished scan can never latch "no history".
        if !outcome.dir_names.is_empty() || outcome.complete {
            self.record_discovered_session_dirs(workspace_id, &outcome.dir_names)?;
        }
        Ok(outcome)
    }

    /// Persist the verified set. A completed scan that found nothing records the
    /// canonical Pi name so the project reads as "0 sessions" (proven empty)
    /// instead of "not registered yet"; anything found is appended, never
    /// replacing a directory already known.
    fn record_discovered_session_dirs(
        &self,
        workspace_id: &str,
        dir_names: &[String],
    ) -> Result<(), String> {
        let mut store = self
            .metadata
            .lock()
            .map_err(|_| "Picot metadata lock poisoned".to_string())?;
        let already_recorded = store
            .get_workspace(workspace_id)?
            .ok_or_else(|| "workspace_not_found".to_string())?
            .session_bucket
            .is_some()
            || !store.workspace_session_dirs(workspace_id)?.is_empty();
        if dir_names.is_empty() {
            if already_recorded {
                return Ok(());
            }
            let workspace = store
                .canonical_root_for_workspace_id(workspace_id)
                .map_err(|_| "workspace_not_found".to_string())?;
            let canonical_name = encode_session_dir_name(&workspace);
            if crate::metadata_store::MetadataStore::is_valid_session_bucket_name(&canonical_name) {
                store.set_workspace_session_bucket_detected(workspace_id, &canonical_name)?;
            }
            return Ok(());
        }
        for name in dir_names {
            store.add_workspace_session_dir(workspace_id, name)?;
        }
        Ok(())
    }

    /// Read the workspace's history from EVERY directory the project owns
    /// (Pi's primary bucket plus each discovered one). Nothing here is a
    /// sample: counts and listings verify each file's header cwd, so a
    /// colliding directory (`/a/b-c` and `/a/b/c` fold to one name) can never
    /// leak another project's sessions or inflate a count.
    ///
    /// Three outcomes are deliberately distinct:
    /// - `Err(..Duplicate..)`: two files claim one session id. The whole list
    ///   fails explicitly instead of picking a file the other entry points
    ///   would disagree with.
    /// - incomplete read: some directory or file could not be read. Partial
    ///   results are still returned with an unknown (`None`) visible count —
    ///   an unreadable history is never "no history".
    /// - `visible_count: None`: unknown (no owned directory at all, or an
    ///   unreadable one). Zero is only reported when zero was proven.
    pub fn read_workspace_session_bucket(
        &self,
        workspace_id: &str,
        count_only: bool,
    ) -> Result<WorkspaceSessionBucketResult, HostDataError> {
        let names = self.session_dir_names_for_workspace(workspace_id);
        if names.is_empty() {
            // No recorded bucket is UNKNOWN, not zero: Pi has not reported a
            // session file yet, so nothing has counted this workspace. A zero
            // here latches in the sidebar (it treats any number as
            // authoritative and never re-counts), turning a not-yet-recorded
            // bucket into a permanently empty workspace.
            return Ok((None, Vec::new(), None));
        }
        let workspace = self
            .workspace_root(workspace_id)
            .map_err(|_| HostDataError::UnknownWorkspace)?;
        let dir_names = names;
        // A recorded directory that is gone contributes 0 sessions (it does NOT
        // make the history unknown). Only an unreadable one is incomplete.
        let (directories, unreadable_directory) = self.session_dir_inventory(workspace_id);
        if unreadable_directory {
            // Never let a permission failure collapse into a confident count.
            return Ok((dir_names.first().cloned(), Vec::new(), None));
        }
        if directories.is_empty() {
            // Legacy contract: a recorded bucket whose directory vanished reads
            // as "0 sessions" in both modes, never as unknown.
            return Ok((dir_names.first().cloned(), Vec::new(), Some(0)));
        }
        let mut incomplete = false;
        let mut jsonl_files = Vec::new();
        for directory in &directories {
            let entries = match std::fs::read_dir(directory) {
                Ok(entries) => entries,
                // A recorded directory that vanished contributes 0 sessions;
                // any other read failure makes the answer unknown.
                Err(error) if entry_error_is_race(&error) => continue,
                Err(_) => {
                    incomplete = true;
                    continue;
                }
            };
            for entry in entries {
                let entry = match entry {
                    Ok(entry) => entry,
                    Err(error) if entry_error_is_race(&error) => continue,
                    Err(_) => {
                        incomplete = true;
                        continue;
                    }
                };
                let path = entry.path();
                if path.extension().and_then(|value| value.to_str()) != Some("jsonl") {
                    continue;
                }
                // A `.jsonl` symlink pointing out of the owned directory is not
                // this project's history; a vanished one is a race.
                match path.canonicalize() {
                    Ok(resolved) => {
                        if resolved.strip_prefix(directory).is_err() {
                            continue;
                        }
                        jsonl_files.push(resolved);
                    }
                    Err(error) if entry_error_is_race(&error) => continue,
                    Err(_) => incomplete = true,
                }
            }
        }
        if count_only {
            // Count mode NO LONGER trusts the directory entry list: a shared
            // directory holds other projects' files, so the only honest count
            // is "files whose header names this workspace". First-line reads
            // only, no full parse — deliberately independent of the
            // classification cache, so cold-start badges stay exact.
            let mut ids: std::collections::HashSet<String> = std::collections::HashSet::new();
            for path in &jsonl_files {
                match probe_session_header(path) {
                    HeaderProbe::Found { id, cwd } => {
                        // A recorded cwd that no longer resolves belongs to a
                        // path that is gone, not to this workspace.
                        if cwd.canonicalize().ok().as_deref() != Some(workspace.as_path()) {
                            continue;
                        }
                        if !ids.insert(id.clone()) {
                            return Err(HostDataError::Io(duplicate_session_id_message(&id)));
                        }
                    }
                    // Gone between readdir and read: a race, not hidden history.
                    HeaderProbe::Vanished | HeaderProbe::Invalid => {}
                    HeaderProbe::Unreadable => incomplete = true,
                }
            }
            return Ok((
                dir_names.first().cloned(),
                Vec::new(),
                (!incomplete).then_some(ids.len()),
            ));
        }
        if jsonl_files.is_empty() {
            return Ok((
                dir_names.first().cloned(),
                Vec::new(),
                (!incomplete).then_some(0),
            ));
        }

        let workers = std::thread::available_parallelism()
            .map(|count| count.get())
            .unwrap_or(1)
            .clamp(1, 10)
            .min(jsonl_files.len());
        let chunk_size = jsonl_files.len().div_ceil(workers).max(1);
        let classification_chunks = std::thread::scope(|scope| {
            let handles = jsonl_files
                .chunks(chunk_size)
                .map(|chunk| {
                    scope.spawn(|| {
                        chunk
                            .iter()
                            .map(|path| {
                                (
                                    path.clone(),
                                    self.scan_workspace_bucket_file(path, &workspace),
                                )
                            })
                            .collect::<Vec<_>>()
                    })
                })
                .collect::<Vec<_>>();
            handles
                .into_iter()
                .map(|handle| handle.join())
                .collect::<Result<Vec<_>, _>>()
        });

        let Ok(classification_chunks) = classification_chunks else {
            return Err(HostDataError::Io("session history scan failed".to_string()));
        };
        let mut sessions = Vec::new();
        let mut seen_ids: std::collections::HashSet<String> = std::collections::HashSet::new();
        for chunk in classification_chunks {
            for (path, outcome) in chunk {
                let classification = match outcome {
                    BucketFileScan::Skipped => continue,
                    BucketFileScan::Incomplete => {
                        incomplete = true;
                        continue;
                    }
                    BucketFileScan::Classified(classification) => classification,
                };
                let Some(classification) = classification else {
                    // Gone between listing and classification: a race that must
                    // not be presented as a partial read.
                    if !path.exists() {
                        continue;
                    }
                    incomplete = true;
                    continue;
                };
                if !classification.resolved {
                    incomplete = true;
                    continue;
                }
                if !classification.is_sidebar_visible {
                    // Another project's session parses and is simply not ours —
                    // a complete answer. A file whose header did not parse
                    // proves nothing: it may be this project's history, so the
                    // answer is incomplete rather than a confident count.
                    if classification.header.is_none() {
                        incomplete = true;
                    }
                    continue;
                }
                let Some(header) = classification.header else {
                    incomplete = true;
                    continue;
                };
                if !seen_ids.insert(header.id.clone()) {
                    return Err(HostDataError::Io(duplicate_session_id_message(&header.id)));
                }
                sessions.push(session_summary_value(&path, &header));
            }
        }
        sessions.sort_by(|left, right| {
            session_activity_time(right).total_cmp(&session_activity_time(left))
        });
        let session_count = (!incomplete).then_some(sessions.len());
        Ok((dir_names.first().cloned(), sessions, session_count))
    }

    fn classify_sidebar_file(
        &self,
        path: &Path,
        workspace: &Path,
    ) -> Option<SidebarFileClassification> {
        let before = sidebar_file_metadata(path)?;
        let path = cache_path(path);

        let scan = scan_session_sidebar_visibility(&path).ok()?;
        let after = sidebar_file_metadata(&path)?;
        let header = scan.header;
        let is_sidebar_visible = header
            .as_ref()
            .is_some_and(|header| session_header_matches_workspace(header, workspace));
        if !sidebar_file_metadata_matches(before, after) {
            return Some(SidebarFileClassification {
                is_sidebar_visible,
                resolved: false,
                // Kept raw: the read path must tell "another project's
                // session" (parsed, not ours) from "unparseable" (unproven).
                header,
            });
        }
        Some(SidebarFileClassification {
            is_sidebar_visible,
            resolved: true,
            header,
        })
    }
    /// One worker's whole per-file step: probe the bounded first line (the
    /// race/invalid/unreadable classification the serial pre-pass used to do)
    /// and, only for a valid session header, run the full classification with
    /// its before/after file-state check.
    fn scan_workspace_bucket_file(&self, path: &Path, workspace: &Path) -> BucketFileScan {
        match probe_session_header(path) {
            HeaderProbe::Found { .. } => {
                BucketFileScan::Classified(self.classify_sidebar_file(path, workspace))
            }
            HeaderProbe::Vanished | HeaderProbe::Invalid => BucketFileScan::Skipped,
            HeaderProbe::Unreadable => BucketFileScan::Incomplete,
        }
    }

    /// A lookup that produced no path: say whether the project owns the id
    /// twice (explicit conflict) or not at all.
    fn duplicate_or_missing(
        &self,
        workspace_id: &str,
        session_id: &str,
    ) -> Result<PathBuf, HostDataError> {
        match self.session_file_lookup(workspace_id, session_id) {
            Err(SessionLookupError::Duplicate) => Err(HostDataError::Io(format!(
                "session {session_id} exists in more than one history directory"
            ))),
            _ => Err(HostDataError::Io(format!("session {session_id} not found"))),
        }
    }

    /// Session file path for a workspace session, across every directory this
    /// project owns. `None` covers "not found" AND "the same id exists twice":
    /// a caller that must tell the user refuses instead of picking a file.
    pub fn session_file_path(&self, workspace_id: &str, session_id: &str) -> Option<PathBuf> {
        self.session_file_lookup(workspace_id, session_id).ok()
    }

    /// By-id lookup with the reason kept: a duplicate id is an explicit
    /// conflict (two files claiming one session), never a silent first pick.
    pub fn session_file_lookup(
        &self,
        workspace_id: &str,
        session_id: &str,
    ) -> Result<PathBuf, SessionLookupError> {
        let workspace = self
            .workspace_root(workspace_id)
            .map_err(|_| SessionLookupError::UnknownWorkspace)?;
        let mut matches = Vec::new();
        for directory in self.session_dirs_for_workspace(workspace_id) {
            matches.extend(session_files_in_dir(&directory, &workspace, session_id));
        }
        match matches.len() {
            0 => Err(SessionLookupError::NotFound),
            1 => Ok(matches.remove(0)),
            _ => Err(SessionLookupError::Duplicate),
        }
    }

    /// Recorded directory NAMES for one workspace (primary first), without
    /// touching the filesystem. A recorded directory that no longer exists is
    /// still a fact ("0 sessions"), which is why the read path needs the names
    /// and not only the existing directories.
    pub fn session_dir_names_for_workspace(&self, workspace_id: &str) -> Vec<String> {
        let Ok(mut store) = self.metadata.lock() else {
            return Vec::new();
        };
        let mut names: Vec<String> = store
            .get_workspace(workspace_id)
            .ok()
            .flatten()
            .and_then(|row| row.session_bucket)
            .into_iter()
            .collect();
        if let Ok(discovered) = store.workspace_session_dirs(workspace_id) {
            for name in discovered {
                if !names.contains(&name) {
                    names.push(name);
                }
            }
        }
        names
    }

    /// Every Pi session directory this project owns: the Pi-authoritative
    /// primary (`workspaces.session_bucket`) plus each directory discovered
    /// for it. Names are validated and must resolve inside the session root —
    /// a directory that is a symlink out of the root is ignored.
    pub fn session_dirs_for_workspace(&self, workspace_id: &str) -> Vec<PathBuf> {
        self.session_dir_inventory(workspace_id).0
    }

    /// Existing, contained owned directories PLUS whether any recorded
    /// directory could not be resolved for a reason other than "it is gone".
    /// An unreadable directory must make the history read incomplete — dropping
    /// it silently would report a confident, wrong count.
    fn session_dir_inventory(&self, workspace_id: &str) -> (Vec<PathBuf>, bool) {
        let Some(session_root) = self.session_root.as_ref() else {
            return (Vec::new(), true);
        };
        let canonical_root = match session_root.canonicalize() {
            Ok(root) => root,
            Err(error) => return (Vec::new(), !entry_error_is_race(&error)),
        };
        let mut directories = Vec::new();
        let mut unreadable = false;
        for name in self.session_dir_names_for_workspace(workspace_id) {
            if !crate::metadata_store::MetadataStore::is_valid_session_bucket_name(&name) {
                continue;
            }
            let directory = match session_root.join(&name).canonicalize() {
                Ok(directory) => directory,
                // Recorded but gone: 0 sessions, still a complete answer.
                Err(error) if entry_error_is_race(&error) => continue,
                // Permission or I/O: this directory's history is unknown.
                Err(_) => {
                    unreadable = true;
                    continue;
                }
            };
            if directory.strip_prefix(&canonical_root).is_err() || !directory.is_dir() {
                continue;
            }
            if !directories.contains(&directory) {
                directories.push(directory);
            }
        }
        (directories, unreadable)
    }

    /// Active-branch transcript messages for the main chat (upstream
    /// data-plane contract). Reads the session JSONL line-by-line, walks from
    /// the last message entry (the same tip rule as `read_session_tree`) back
    /// through parentId links, and returns the chain's user/assistant
    /// messages with `entryId` attached — the stable anchor the frontend
    /// stamps on transcript rows.
    ///
    /// `session_path` is an optional caller-supplied hint (the sidebar's
    /// scanned `filePath`). It stays untrusted: it is used only after
    /// `session_file_path_by_path` canonicalizes it inside this workspace's
    /// bucket and matches its header id to `session_id`; any stale or invalid
    /// hint falls back to the ordinary id lookup. Authorization is unchanged.
    pub fn read_session_messages(
        &self,
        workspace_id: &str,
        session_id: &str,
        session_path: Option<&str>,
    ) -> Result<Vec<serde_json::Value>, HostDataError> {
        Ok(self
            .read_session_messages_bounded(workspace_id, session_id, session_path)?
            .0)
    }

    /// Disk transcript read with a byte budget. A long session's active chain
    /// can serialize past the transport's outbound frame ceiling (real
    /// sessions reach tens of MB), which used to fail the WHOLE reply with
    /// "Outbound payload exceeds protocol limit" and left the transcript
    /// empty. The budget keeps the newest turns — the ones the user is
    /// looking at — and reports the cut so the caller can prefer the
    /// runtime snapshot instead of painting a partial history as if it were
    /// the whole session.
    pub fn read_saved_session_title(
        &self,
        workspace_id: &str,
        session_id: &str,
        session_path: &str,
    ) -> Result<Option<String>, HostDataError> {
        let path = self
            .session_file_path_by_path(workspace_id, session_id, session_path)
            .ok_or_else(|| HostDataError::Io("Session is unavailable".to_string()))?;
        let workspace = self.workspace_root(workspace_id)?;
        let classification = self
            .classify_sidebar_file(&path, &workspace)
            .ok_or_else(|| HostDataError::Io("Session could not be read".to_string()))?;
        if !classification.resolved || !classification.is_sidebar_visible {
            return Err(HostDataError::Io("Session could not be read".to_string()));
        }
        let header = classification
            .header
            .ok_or_else(|| HostDataError::Io("Session could not be read".to_string()))?;
        let name = header
            .name
            .as_deref()
            .map(str::trim)
            .filter(|name| !name.is_empty());
        let first = header
            .first_message
            .as_deref()
            .and_then(|message| message.lines().next())
            .map(str::trim)
            .filter(|line| !line.is_empty());
        Ok(name.or(first).map(str::to_string))
    }

    pub fn read_session_messages_bounded(
        &self,
        workspace_id: &str,
        session_id: &str,
        session_path: Option<&str>,
    ) -> Result<(Vec<serde_json::Value>, bool), HostDataError> {
        let path = match self.resolve_session_file(workspace_id, session_id, session_path) {
            Some(path) => path,
            None => self.duplicate_or_missing(workspace_id, session_id)?,
        };
        let file = std::fs::File::open(&path).map_err(|e| HostDataError::Io(e.to_string()))?;
        let lines = parse_session_lines(file);
        let Some((chain, _)) = active_chain(&lines) else {
            return Ok((vec![], false));
        };
        // Chain message indices in file order. Sizes are counted without
        // cloning or allocating a serialized copy of each message: a
        // discarded oversized turn must cost a traversal, not a copy.
        let message_indices: Vec<usize> = chain
            .iter()
            .copied()
            .filter(|&i| lines[i].is_message && lines[i].entry.get("message").is_some())
            .collect();
        let mut size = 0usize;
        let mut kept_from = message_indices.len();
        // Walk from the newest message backwards until the budget is spent.
        // The newest message is always kept — a single oversized turn must
        // not empty the transcript — and the cut is reported so the caller
        // can prefer the runtime snapshot.
        for (index, &line_index) in message_indices.iter().enumerate().rev() {
            let length = message_serialized_len(&lines[line_index]);
            let already_kept = kept_from < message_indices.len();
            if already_kept && size + length > SESSION_MESSAGES_BYTES_BUDGET {
                break;
            }
            size += length;
            kept_from = index;
        }
        let truncated = kept_from > 0;
        // Materialize only the kept tail. A kept message that alone busts
        // the budget (only the newest can, by the walk above) shrinks to an
        // explicit preview instead of crossing the transport frame ceiling.
        let mut shrunk = false;
        let mut messages = Vec::with_capacity(message_indices.len() - kept_from);
        for &line_index in &message_indices[kept_from..] {
            let Some(raw) = lines[line_index].entry.get("message").cloned() else {
                continue;
            };
            let message = message_with_entry_id(raw, &lines[line_index].id);
            if serialized_len(&message) > SESSION_MESSAGES_BYTES_BUDGET {
                shrunk = true;
                messages.push(shrink_message_to_budget(message));
            } else {
                messages.push(message);
            }
        }
        Ok((messages, truncated || shrunk))
    }

    /// Flat session-tree snapshot for the Info panel (upstream data-plane
    /// contract). Reads the session JSONL line-by-line — each line is a
    /// shallow entry — so a deeply-branched session never crosses the
    /// runtime bridge's nested-JSON parser. The leaf follows the same tip
    /// rule as the transcript: the last message entry in the file heads the
    /// active branch.
    pub fn read_session_tree(
        &self,
        workspace_id: &str,
        session_id: &str,
    ) -> Result<SessionTreeSnapshot, HostDataError> {
        let path = match self.session_file_path(workspace_id, session_id) {
            Some(path) => path,
            None => self.duplicate_or_missing(workspace_id, session_id)?,
        };
        let file = std::fs::File::open(&path).map_err(|e| HostDataError::Io(e.to_string()))?;
        let lines = parse_session_lines(file);
        let entries: Vec<serde_json::Value> = lines.iter().map(|l| l.entry.clone()).collect();
        // The leaf follows the same tip rule as the transcript; a cyclic
        // parent chain leaves the leaf unset (entries still return).
        let leaf_id = derived_leaf_id(&lines);
        Ok(SessionTreeSnapshot { entries, leaf_id })
    }

    /// Bounded session-tree snapshot for the Info panel's disk fallback
    /// (`view: "info"` only). The plain snapshot above is unbounded and
    /// serves callers that need raw entries (Task Debugger); past the
    /// 16 MiB outbound frame ceiling the host would replace the whole
    /// reply with an error and the panel would keep a blank tree. The
    /// Info variant budgets the serialized entries, locks the leaf's
    /// ancestor chain, and reports the cut via `truncated`.
    /// `session_id` is pi's PERSISTED session id (the JSONL header id),
    /// never a route runtime id. When `session_path` is present the read
    /// is locked to that confirmed file: it must canonicalize inside the
    /// workspace bucket and its header must match `session_id`; a
    /// mismatch is an explicit error — the read never silently rescans
    /// for a different file. Absent a path (cold start, file not yet
    /// confirmed) the ordinary bucket lookup by header id applies.
    pub fn read_session_tree_info(
        &self,
        workspace_id: &str,
        session_id: &str,
        session_path: Option<&str>,
    ) -> Result<InfoSessionTreeSnapshot, HostDataError> {
        let path = match session_path {
            Some(path) if !path.is_empty() => self
                .session_file_path_by_path(workspace_id, session_id, path)
                .ok_or_else(|| {
                    HostDataError::Io(format!(
                        "confirmed session file does not match session {session_id}"
                    ))
                })?,
            _ => self
                .session_file_path(workspace_id, session_id)
                .ok_or_else(|| HostDataError::Io(format!("session {session_id} not found")))?,
        };
        let file = std::fs::File::open(&path).map_err(|e| HostDataError::Io(e.to_string()))?;
        let lines = parse_session_lines(file);
        build_info_session_tree_snapshot(&lines, SESSION_TREE_INFO_BYTES_BUDGET)
    }

    /// Resolve a sidebar-scanned JSONL path. The path stays untrusted: it must
    /// canonicalize inside one of this workspace's owned session directories,
    /// and its header must match the separately supplied stable ID AND name
    /// this workspace's cwd.
    pub fn session_file_path_by_path(
        &self,
        workspace_id: &str,
        session_id: &str,
        session_path: &str,
    ) -> Option<PathBuf> {
        if session_id.is_empty() || session_path.is_empty() {
            return None;
        }
        let workspace = self.workspace_root(workspace_id).ok()?;
        let directories = self.session_dirs_for_workspace(workspace_id);
        if directories.is_empty() {
            return None;
        }
        let resolved = Path::new(session_path).canonicalize().ok()?;
        if !resolved.is_file()
            || resolved
                .extension()
                .and_then(|extension| extension.to_str())
                != Some("jsonl")
            || !directories
                .iter()
                .any(|directory| resolved.strip_prefix(directory).is_ok())
        {
            return None;
        }
        // Identity from the first line only: a full scan (the old
        // `parse_session_header`) taxed every open with a whole-file parse
        // and let later lines override the header id.
        let HeaderProbe::Found { id, cwd } = probe_session_header(&resolved) else {
            return None;
        };
        let cwd_matches = cwd
            .canonicalize()
            .is_ok_and(|canonical_cwd| canonical_cwd == workspace);
        (id == session_id && cwd_matches).then_some(resolved)
    }

    /// Resolve a session file, preferring a validated caller-supplied hint
    /// (the sidebar's scanned `filePath`) over a bucket rescan. `session_path`
    /// is never trusted on its own: it must pass `session_file_path_by_path`
    /// (canonical containment under the workspace's bucket + matching header
    /// id). A missing, stale, or invalid hint falls through to the ordinary
    /// id lookup, so correctness and authorization are unchanged.
    pub fn resolve_session_file(
        &self,
        workspace_id: &str,
        session_id: &str,
        session_path: Option<&str>,
    ) -> Option<PathBuf> {
        session_path
            .and_then(|hint| self.session_file_path_by_path(workspace_id, session_id, hint))
            .or_else(|| self.session_file_path(workspace_id, session_id))
    }

    /// Open an already-resolved session path for paged reading: re-verify
    /// regular-file shape, bucket containment, and the bounded first-line
    /// header (persisted id + workspace cwd) on the opened handle itself.
    /// Resolution (hint vs bucket lookup) stays with the caller; this is
    /// the confirmation step that pins one handle for later cursor reads.
    pub fn open_session_file_validated(
        &self,
        workspace_id: &str,
        session_id: &str,
        canonical_path: &Path,
    ) -> Result<std::fs::File, HostDataError> {
        let workspace = self.workspace_root(workspace_id)?;
        let resolved = canonical_path
            .canonicalize()
            .map_err(|e| HostDataError::Io(format!("session file unavailable: {e}")))?;
        let metadata = std::fs::metadata(&resolved)
            .map_err(|e| HostDataError::Io(format!("session file unavailable: {e}")))?;
        if !metadata.is_file()
            || resolved
                .extension()
                .and_then(|extension| extension.to_str())
                != Some("jsonl")
        {
            return Err(HostDataError::Io(
                "session file is not a regular jsonl file".into(),
            ));
        }
        let directories = self.session_dirs_for_workspace(workspace_id);
        if !directories
            .iter()
            .any(|directory| resolved.strip_prefix(directory).is_ok())
        {
            return Err(HostDataError::Io(
                "session file is outside the workspace bucket".into(),
            ));
        }
        let mut file = std::fs::File::open(&resolved)
            .map_err(|e| HostDataError::Io(format!("session file open failed: {e}")))?;
        let opened = file
            .metadata()
            .map_err(|e| HostDataError::Io(format!("session file metadata failed: {e}")))?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt as _;
            if !opened.is_file() || opened.dev() != metadata.dev() || opened.ino() != metadata.ino()
            {
                return Err(HostDataError::Io(
                    "session file is not a regular jsonl file".into(),
                ));
            }
        }
        #[cfg(not(unix))]
        if !opened.is_file() {
            return Err(HostDataError::Io(
                "session file is not a regular jsonl file".into(),
            ));
        }
        let entry = read_bounded_session_header(&mut file).map_err(|error| {
            HostDataError::Io(
                match error {
                    HeaderReadError::Io => "session file header read failed",
                    HeaderReadError::TooLarge => "session header exceeds size limit",
                    HeaderReadError::InvalidJson => "session header is not valid json",
                }
                .into(),
            )
        })?;
        if entry.get("type").and_then(serde_json::Value::as_str) != Some("session") {
            return Err(HostDataError::Io(
                "session file header is not a session header".into(),
            ));
        }
        let header_id = entry.get("id").and_then(serde_json::Value::as_str);
        if header_id != Some(session_id) {
            return Err(HostDataError::Io(
                "session file header id does not match".into(),
            ));
        }
        let cwd_matches = entry
            .get("cwd")
            .and_then(serde_json::Value::as_str)
            .and_then(|cwd| Path::new(cwd).canonicalize().ok())
            .is_some_and(|canonical_cwd| canonical_cwd == workspace);
        if !cwd_matches {
            return Err(HostDataError::Io(
                "session file header cwd does not match workspace".into(),
            ));
        }
        Ok(file)
    }

    /// Canonicalize a Pi-reported `sessionFile` path for retention on a running
    /// runtime. The input is untrusted: it must resolve inside the configured
    /// session root and be a regular `.jsonl`. The header id is not required —
    /// a temporary runtime's host id never matches its persisted header, and
    /// the retained file only feeds display summaries, never authorization.
    pub fn canonical_session_file(&self, session_path: &str) -> Option<PathBuf> {
        let session_root = self.session_root.as_ref()?;
        let canonical_root = session_root.canonicalize().ok()?;
        let resolved = Path::new(session_path).canonicalize().ok()?;
        (resolved.strip_prefix(&canonical_root).is_ok()
            && resolved.is_file()
            && resolved
                .extension()
                .and_then(|extension| extension.to_str())
                == Some("jsonl"))
        .then_some(resolved)
    }

    /// Append a `session_info` name record to a session file (rename).
    ///
    /// The record is a full tree entry — id, parentId linking to the file's
    /// current tip, timestamp. Pi resolves the leaf from the newest entry, so a
    /// bare `{type,name}` record (this function's shape before 2026-09-24)
    /// leaves the tip id-less: Pi's next resume then appends a fresh root
    /// instead of continuing the branch, and every earlier entry falls off the
    /// active chain — the transcript silently drops the whole history
    /// (incident: 2026-09-24, `准备一开集团的PPT`).
    pub fn append_session_info_name(
        &self,
        session_file: &Path,
        name: &str,
    ) -> Result<(), HostDataError> {
        use std::io::Write;
        let parent_id = session_tip_id(session_file);
        let record = serde_json::json!({
            "type": "session_info",
            "id": new_session_entry_id(),
            "parentId": parent_id,
            "timestamp": chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
            "name": name,
        });
        let mut file = std::fs::OpenOptions::new()
            .append(true)
            .open(session_file)
            .map_err(|error| HostDataError::Io(error.to_string()))?;
        writeln!(file, "{record}").map_err(|error| HostDataError::Io(error.to_string()))?;
        Ok(())
    }

    /// P4 delete-batch: trash-first removal (move into a sibling staging
    /// trash, falling back to permanent unlink), running sessions are
    /// protected, and per-path results follow the legacy contract
    /// `{deleted, errors, running}`.
    #[allow(dead_code)]
    pub fn delete_session_batch(
        &self,
        file_paths: &[String],
        running_session_files: &[String],
    ) -> Result<serde_json::Value, HostDataError> {
        let Some(session_root) = &self.session_root else {
            return Ok(serde_json::json!({ "deleted": 0, "errors": [], "running": [] }));
        };
        let resolved_root = session_root
            .canonicalize()
            .unwrap_or_else(|_| session_root.clone());
        let trash_dir = session_root
            .parent()
            .map(|parent| parent.join(".picot-session-trash"))
            .unwrap_or_else(|| session_root.join(".picot-session-trash"));
        let mut result = serde_json::json!({ "deleted": 0, "errors": [], "running": [] });
        for path in file_paths {
            let path: &str = path;
            let canonical = std::path::PathBuf::from(path)
                .canonicalize()
                .unwrap_or_else(|_| std::path::PathBuf::from(path));
            if !path.ends_with(".jsonl") || canonical.strip_prefix(&resolved_root).is_err() {
                if let Some(errors) = result["errors"].as_array_mut() {
                    errors.push(serde_json::Value::String(path.to_owned()));
                }
                continue;
            }
            let running_hit = running_session_files.iter().any(|running| {
                let running_canonical = std::path::PathBuf::from(running)
                    .canonicalize()
                    .unwrap_or_else(|_| std::path::PathBuf::from(running));
                running_canonical == canonical
            });
            if running_hit {
                if let Some(running) = result["running"].as_array_mut() {
                    running.push(serde_json::Value::String(path.to_owned()));
                }
                continue;
            }
            std::fs::create_dir_all(&trash_dir)
                .map_err(|error| HostDataError::Io(error.to_string()))?;
            let target = trash_dir.join(format!(
                "{}.{}",
                canonical
                    .file_name()
                    .map(|name| name.to_string_lossy().into_owned())
                    .unwrap_or_default(),
                uuid::Uuid::new_v4().simple()
            ));
            let removed = std::fs::rename(&canonical, &target)
                .or_else(|_| std::fs::remove_file(&canonical))
                .is_ok();
            if removed {
                result["deleted"] =
                    serde_json::Value::from(result["deleted"].as_u64().unwrap_or(0) + 1);
            } else if let Some(errors) = result["errors"].as_array_mut() {
                errors.push(serde_json::Value::String(path.to_owned()));
            }
        }
        Ok(result)
    }

    /// Permanent removal for the tabbed interface's Open dialog: the file is
    /// unlinked, never moved to `.picot-session-trash`. Every path is
    /// re-validated (containment, `.jsonl`, regular file, identity) and any
    /// path a live runtime still owns is protected instead of deleted.
    #[allow(dead_code)]
    pub fn delete_session_permanent(
        &self,
        file_paths: &[String],
        running_session_files: &[String],
        liveness_indeterminate: bool,
        expected_identities: &[(String, u64, u64)],
    ) -> Result<serde_json::Value, HostDataError> {
        let Some(session_root) = &self.session_root else {
            return Ok(serde_json::json!({ "deleted": 0, "errors": [], "running": [] }));
        };
        let resolved_root = session_root
            .canonicalize()
            .unwrap_or_else(|_| session_root.clone());
        let mut result = serde_json::json!({
            "deleted": 0,
            "errors": [],
            "running": [],
            "indeterminate": liveness_indeterminate,
        });
        // A live runtime whose session file the host cannot prove blocks every
        // path in this request: an irreversible unlink must never guess which
        // file a running session is using.
        if liveness_indeterminate {
            if let Some(errors) = result["errors"].as_array_mut() {
                errors.extend(
                    file_paths
                        .iter()
                        .map(|path| serde_json::Value::String(path.clone())),
                );
            }
            return Ok(result);
        }
        for path in file_paths {
            let path: &str = path;
            let original = std::path::PathBuf::from(path);
            let Ok(canonical) = original.canonicalize() else {
                if let Some(errors) = result["errors"].as_array_mut() {
                    errors.push(serde_json::Value::String(path.to_owned()));
                }
                continue;
            };
            let identity_ok = canonical
                .strip_prefix(&resolved_root)
                .map(|rest| !rest.as_os_str().is_empty())
                .unwrap_or(false)
                && canonical
                    .extension()
                    .map(|extension| extension == "jsonl")
                    .unwrap_or(false)
                && std::fs::symlink_metadata(&original)
                    .map(|metadata| !metadata.file_type().is_symlink())
                    .unwrap_or(false)
                && std::fs::metadata(&canonical)
                    .map(|metadata| metadata.is_file())
                    .unwrap_or(false);
            if !identity_ok {
                if let Some(errors) = result["errors"].as_array_mut() {
                    errors.push(serde_json::Value::String(path.to_owned()));
                }
                continue;
            }
            let running_hit = running_session_files.iter().any(|running| {
                std::path::PathBuf::from(running)
                    .canonicalize()
                    .map(|running_canonical| running_canonical == canonical)
                    .unwrap_or(false)
            });
            if running_hit {
                if let Some(running) = result["running"].as_array_mut() {
                    running.push(serde_json::Value::String(path.to_owned()));
                }
                continue;
            }
            // The file must still be the exact file the caller authorized: a
            // replaced or re-created path is refused instead of deleted.
            let expected = expected_identities
                .iter()
                .find(|(expected_path, _, _)| expected_path == path)
                .map(|(_, dev, ino)| (*dev, *ino));
            match expected {
                Some((dev, ino)) => {
                    if Self::session_file_identity(&canonical) != Some((dev, ino)) {
                        if let Some(errors) = result["errors"].as_array_mut() {
                            errors.push(serde_json::Value::String(path.to_owned()));
                        }
                        continue;
                    }
                }
                None => {
                    if let Some(errors) = result["errors"].as_array_mut() {
                        errors.push(serde_json::Value::String(path.to_owned()));
                    }
                    continue;
                }
            }
            match std::fs::remove_file(&canonical) {
                Ok(()) => {
                    result["deleted"] =
                        serde_json::Value::from(result["deleted"].as_u64().unwrap_or(0) + 1);
                }
                Err(_) => {
                    if let Some(errors) = result["errors"].as_array_mut() {
                        errors.push(serde_json::Value::String(path.to_owned()));
                    }
                }
            }
        }
        Ok(result)
    }

    /// Filesystem identity of a session file, used to prove that the file the
    /// caller authorized is still the same file at unlink time. `None` means the
    /// identity cannot be established (missing, unreadable), which callers must
    /// treat as "not provable" rather than "unchanged".
    pub fn session_file_identity(path: &Path) -> Option<(u64, u64)> {
        let metadata = std::fs::symlink_metadata(path).ok()?;
        if metadata.file_type().is_symlink() {
            return None;
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt;
            Some((metadata.dev(), metadata.ino()))
        }
        #[cfg(not(unix))]
        {
            Some((
                metadata.len(),
                metadata.modified().ok()?.elapsed().ok()?.as_secs(),
            ))
        }
    }

    /// Existence answer for recorded session files (tab reconciliation).
    ///
    /// The sidebar's visible list is NOT proof of absence: it drops files that
    /// fail to parse or classify. Only `NotFound` from the filesystem proves a
    /// file is gone, so that is the single input a caller may treat as
    /// "delete the stale tab". Anything else — permission error, not-a-directory,
    /// a symlink, a path outside the session root — is `Unknown`.
    pub fn session_file_states(&self, paths: &[String]) -> Vec<serde_json::Value> {
        let resolved_root = self
            .session_root
            .as_ref()
            .and_then(|root| root.canonicalize().ok());
        paths
            .iter()
            .map(|path| {
                let state = Self::session_file_state(resolved_root.as_deref(), path);
                serde_json::json!({ "path": path, "state": state })
            })
            .collect()
    }

    fn session_file_state(root: Option<&std::path::Path>, path: &str) -> &'static str {
        let Some(root) = root else {
            return "unknown";
        };
        let candidate = std::path::PathBuf::from(path);
        if candidate.extension().map(|ext| ext == "jsonl") != Some(true) {
            return "unknown";
        }
        // A symlink is never proof: the delete path refuses it, so the answer
        // about the link target must not become a tab deletion either.
        match std::fs::symlink_metadata(&candidate) {
            Ok(metadata) if metadata.file_type().is_symlink() => return "unknown",
            Ok(_) => {}
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                // Missing file: containment must be decided on the parent, or a
                // stray path outside the root would be reported "absent".
                let parent_ok = candidate
                    .parent()
                    .and_then(|parent| parent.canonicalize().ok())
                    .map(|parent| parent.strip_prefix(root).is_ok())
                    .unwrap_or(false);
                return if parent_ok { "absent" } else { "unknown" };
            }
            Err(_) => return "unknown",
        }
        let Ok(canonical) = candidate.canonicalize() else {
            return "unknown";
        };
        if canonical.strip_prefix(root).is_err() {
            return "unknown";
        }
        if canonical.is_file() {
            "present"
        } else {
            "unknown"
        }
    }

    /// Legacy `/api/cost-dashboard` payload (P4 parity): full aggregation
    /// with range/granularity/scope/models parameters over the shared
    /// session tree.
    pub fn cost_dashboard_compat(
        &self,
        workspace_id: &str,
        params: &crate::cost_compat::CostRangeParams,
        now: chrono::DateTime<chrono::Utc>,
    ) -> Result<serde_json::Value, HostDataError> {
        // The landing page requests the dashboard without a workspace target;
        // `current_root` only feeds the scope=current filter, so an empty root
        // degrades that filter to no matches instead of failing scope=all.
        let workspace = self.workspace_root(workspace_id).unwrap_or_default();
        match &self.session_root {
            Some(session_root) => crate::cost_compat::scan_compat_cost_dashboard(
                session_root,
                &workspace,
                params,
                now,
                Some(&self.cost_cache),
            )
            .map_err(HostDataError::Io),
            None => Ok(crate::cost_compat::empty_payload(params)),
        }
    }

    /// Mention search (2026-09-19 spec): step 1 upstream parity plus step 2
    /// wide roots (`@../`, `@~/`, `@/`, `@C:/`, `@//server/share/`). The host
    /// is the sole root authority: the frame's declared root must equal what
    /// the query itself resolves to, else `InvalidMentionQuery`.
    pub fn search_file_mentions(
        &self,
        workspace_id: &str,
        query: &str,
        declared_root: Option<(&str, &str)>,
    ) -> Result<FileMentionSearchResult, HostDataError> {
        let root = self.workspace_root(workspace_id)?;
        if !query.starts_with('@') || query.contains('\0') {
            return Err(HostDataError::InvalidMentionQuery);
        }
        let raw = query.strip_prefix('@').unwrap_or_default();
        let (is_quoted, body) = if let Some(rest) = raw.strip_prefix('"') {
            (true, rest.strip_suffix('"').unwrap_or(rest))
        } else {
            (false, raw)
        };
        let normalized = body.replace('\\', "/");
        let plan = classify_mention_body(&normalized, &root)?;
        if let Some((declared_kind, declared_value)) = declared_root {
            let (kind, value) = plan.declaration();
            if kind != declared_kind || value != declared_value {
                return Err(HostDataError::InvalidMentionQuery);
            }
        }
        let root = match plan.resolve_search_root()? {
            Some(resolved) => resolved,
            None => root, // workspace kind: the registered root IS the root
        };
        // v3 special case (spec contract B): bare `@` lists the workspace
        // root's first level immediately — dot entries skipped, name-sorted.
        // (An empty body always classifies as the workspace root.)
        if normalized.is_empty() {
            let mut root_entries: Vec<std::fs::DirEntry> = std::fs::read_dir(&root)
                .map(|dir| {
                    dir.flatten()
                        .filter(|entry| !entry.file_name().to_string_lossy().starts_with('.'))
                        .collect()
                })
                .unwrap_or_default();
            root_entries.sort_by_key(|entry| entry.file_name().to_string_lossy().to_lowercase());
            // `truncated` is the only signal the contract keeps for a cut list,
            // so report it here instead of claiming a complete listing.
            let truncated = root_entries.len() > MAX_MENTION_RESULTS;
            let items = root_entries
                .into_iter()
                .take(MAX_MENTION_RESULTS)
                .map(|entry| {
                    let is_directory = entry.file_type().map(|t| t.is_dir()).unwrap_or(false);
                    let display = entry.file_name().to_string_lossy().into_owned();
                    build_file_mention_candidate(
                        &display,
                        is_directory,
                        is_quoted_display(is_quoted, &display),
                    )
                })
                .collect();
            return Ok(FileMentionSearchResult { items, truncated });
        }
        // The filesystem join uses the BARE scope base (relative to the
        // resolved search root); the display form keeps the user's prefix.
        let (join_base, display_base, fuzzy) = match plan.scope.rsplit_once('/') {
            Some((base, fuzzy)) => (
                base.to_string(),
                format!("{}{base}/", plan.display_prefix),
                fuzzy.to_owned(),
            ),
            None => (
                String::new(),
                plan.display_prefix.clone(),
                plan.scope.clone(),
            ),
        };
        if plan
            .scope
            .split('/')
            .filter(|part| !part.is_empty() && *part != ".")
            .any(is_ignored_mention_dir)
        {
            return Ok(FileMentionSearchResult {
                items: Vec::new(),
                truncated: false,
            });
        }
        let base_dir = match safe_join(&root, &join_base) {
            Ok(path) => path,
            Err(HostDataError::Io(_)) | Err(HostDataError::NotDirectory) => {
                return Ok(FileMentionSearchResult {
                    items: Vec::new(),
                    truncated: false,
                });
            }
            Err(error) => return Err(error),
        };
        // Containment is per-search-root now (wide roots walk outside the
        // workspace by design; the walk still never leaves its own root).
        let mut walk = FileMentionWalk::new(root.as_path(), fuzzy.to_lowercase(), is_quoted);
        walk.collect(&base_dir, &display_base, 1)?;
        walk.collected.sort_by(|left, right| {
            right
                .0
                .cmp(&left.0)
                .then_with(|| left.1.description.cmp(&right.1.description))
        });
        Ok(FileMentionSearchResult {
            items: walk
                .collected
                .into_iter()
                .take(MAX_MENTION_RESULTS)
                .map(|(_, item)| item)
                .collect(),
            truncated: walk.truncated,
        })
    }

    /// Session root directory for compat handlers that validate absolute
    /// session file paths.
    pub fn session_root_path(&self) -> Option<PathBuf> {
        self.session_root.clone()
    }

    /// Reverse lookup: registered workspace id whose root canonicalizes to
    /// the given path (owner-only system-open validation).
    pub fn workspace_root_for_path(&self, path: &Path) -> Result<String, HostDataError> {
        let canonical = path.canonicalize().unwrap_or_else(|_| path.to_path_buf());
        self.metadata
            .lock()
            .map_err(|_| HostDataError::UnknownWorkspace)?
            .workspace_id_for_canonical_root(&canonical)
            .map_err(|_| HostDataError::UnknownWorkspace)
    }

    pub fn list_files(
        &self,
        workspace_id: &str,
        relative_path: &str,
    ) -> Result<Vec<FileEntry>, HostDataError> {
        let root = self.workspace_root(workspace_id)?;
        let requested = resolve_for_listing(&root, relative_path)?;
        if !requested.is_dir() {
            return Err(HostDataError::NotDirectory);
        }
        let mut entries = std::fs::read_dir(&requested)
            .map_err(classify_listing_io)?
            .filter_map(Result::ok)
            .filter_map(|entry| {
                let file_type = entry.file_type().ok()?;
                let kind = if file_type.is_dir() {
                    FileKind::Directory
                } else if file_type.is_file() {
                    FileKind::File
                } else {
                    return None;
                };
                let path = entry.path();
                let relative = path.strip_prefix(&root).ok()?;
                Some(FileEntry {
                    name: entry.file_name().to_string_lossy().into_owned(),
                    relative_path: relative.to_string_lossy().replace('\\', "/"),
                    kind,
                })
            })
            .collect::<Vec<_>>();
        entries.sort_by(|left, right| {
            let left_directory = left.kind == FileKind::Directory;
            let right_directory = right.kind == FileKind::Directory;
            right_directory
                .cmp(&left_directory)
                .then_with(|| left.name.to_lowercase().cmp(&right.name.to_lowercase()))
        });
        Ok(entries)
    }

    pub fn list_sessions(&self, workspace_id: &str) -> Result<Vec<SessionSummary>, HostDataError> {
        let workspace = self.workspace_root(workspace_id)?;
        // Every directory the project owns: Pi's primary bucket plus any alias
        // spelling registered for it (a project's history can be split).
        let mut files = Vec::new();
        for directory in self.session_dirs_for_workspace(workspace_id) {
            files.extend(
                match std::fs::read_dir(&directory) {
                    Ok(entries) => entries,
                    // A recorded directory that vanished holds no sessions.
                    Err(error) if entry_error_is_race(&error) => continue,
                    Err(error) => return Err(HostDataError::Io(error.to_string())),
                }
                .filter_map(Result::ok)
                .map(|entry| entry.path())
                .filter(|path| path.extension().and_then(|value| value.to_str()) == Some("jsonl")),
            );
        }
        let mut sessions = Vec::new();
        for path in files {
            let Some(classification) = self.classify_sidebar_file(&path, &workspace) else {
                continue;
            };
            if !should_project_sidebar_file(&classification) {
                continue;
            }
            if let Some(summary) = parse_session_summary(&path, workspace_id, &workspace)? {
                sessions.push(summary);
            }
        }
        sessions.sort_by_key(|session| std::cmp::Reverse(session.modified_at_ms));
        Ok(sessions)
    }

    pub fn search_sessions(
        &self,
        workspace_id: &str,
        query: &str,
    ) -> Result<Vec<SessionSearchResult>, HostDataError> {
        const MAX_RESULTS: usize = 30;
        let workspace = self.workspace_root(workspace_id)?;
        let query = query.trim().to_lowercase();
        if query.len() < 2 {
            return Ok(Vec::new());
        }
        let mut files = Vec::new();
        for directory in self.session_dirs_for_workspace(workspace_id) {
            files.extend(
                match std::fs::read_dir(&directory) {
                    Ok(entries) => entries,
                    // A recorded directory that vanished holds no sessions.
                    Err(error) if entry_error_is_race(&error) => continue,
                    Err(error) => return Err(HostDataError::Io(error.to_string())),
                }
                .filter_map(Result::ok)
                .map(|entry| entry.path())
                .filter(|path| path.extension().and_then(|value| value.to_str()) == Some("jsonl")),
            );
        }
        let mut results = Vec::new();
        for path in files {
            if results.len() >= MAX_RESULTS {
                return Ok(results);
            }
            let Some(before) = sidebar_file_metadata(&path) else {
                continue;
            };
            let Some(result) = search_session_file(&path, &workspace, &query)? else {
                continue;
            };
            let Some(after) = sidebar_file_metadata(&path) else {
                continue;
            };
            if !sidebar_file_metadata_matches(before, after) {
                continue;
            }
            results.push(result);
        }
        Ok(results)
    }
}

fn search_session_file(
    path: &Path,
    workspace: &Path,
    query: &str,
) -> Result<Option<SessionSearchResult>, HostDataError> {
    const MAX_MATCHES_PER_SESSION: usize = 3;
    let mut file =
        std::fs::File::open(path).map_err(|error| HostDataError::Io(error.to_string()))?;
    let scan = session_search::scan_session_for_search(&mut file, query, MAX_MATCHES_PER_SESSION);
    let Some(session_id) = scan.session_id else {
        return Ok(None);
    };
    if session_id.is_empty() {
        return Ok(None);
    }
    if scan.user_messages == 0 && scan.line_count <= 4 {
        return Ok(None);
    }
    let Some(cwd) = scan.cwd else {
        return Ok(None);
    };
    let Ok(cwd) = PathBuf::from(cwd).canonicalize() else {
        return Ok(None);
    };
    if cwd != workspace || scan.matches.is_empty() {
        return Ok(None);
    }
    let entry_id = scan.matches.first().and_then(|item| item.entry_id.clone());
    Ok(Some(SessionSearchResult {
        session_id,
        session_name: scan.session_name,
        session_timestamp: scan.session_timestamp,
        first_message: scan.first_message,
        file_name: path
            .file_name()
            .unwrap_or_default()
            .to_string_lossy()
            .into_owned(),
        entry_id,
        matches: scan
            .matches
            .into_iter()
            .map(|item| SessionSearchMatch {
                role: item.role,
                snippet: item.snippet,
                entry_id: item.entry_id,
            })
            .collect(),
    }))
}

/// One-shot, TTL'd, owner-scoped export tokens backing the P4
/// `session_export` control and the streaming
/// `GET /v2/session-export/{token}` route.
///
/// Host control issues grants after validating session identity and
/// containment; this registry owns token lifecycle and redemption.
#[allow(dead_code)]
pub struct SessionExportRegistry {
    tokens: std::sync::Mutex<HashMap<String, ExportGrant>>,
    max_per_owner: usize,
    ttl: std::time::Duration,
}

/// One outstanding export grant: bound to the issuing owner, the workspace
/// generation at issue time, the validated session file, and the expiry.
pub struct ExportGrant {
    pub file_path: std::path::PathBuf,
    pub owner: String,
    pub generation: u64,
    pub expires: std::time::Instant,
}

#[allow(dead_code)]
impl SessionExportRegistry {
    pub fn new(max_per_owner: usize, ttl: std::time::Duration) -> Self {
        Self {
            tokens: std::sync::Mutex::new(HashMap::new()),
            max_per_owner,
            ttl,
        }
    }

    pub fn ttl_secs(&self) -> u64 {
        self.ttl.as_secs()
    }

    /// Mint a one-shot token bound to an owner and a validated session file.
    pub fn issue(
        &self,
        owner: &str,
        generation: u64,
        file_path: std::path::PathBuf,
    ) -> Result<(String, std::time::Instant), String> {
        let mut tokens = self
            .tokens
            .lock()
            .map_err(|_| "export registry lock poisoned".to_string())?;
        // Expire stale entries for the owner first so the quota reflects
        // only live grants.
        tokens.retain(|_, grant| grant.expires > std::time::Instant::now());
        let outstanding = tokens.values().filter(|grant| grant.owner == owner).count();
        if outstanding >= self.max_per_owner {
            return Err("export token quota reached".to_string());
        }
        let token = uuid::Uuid::new_v4().simple().to_string();
        let expires = std::time::Instant::now() + self.ttl;
        tokens.insert(
            token.clone(),
            ExportGrant {
                file_path,
                owner: owner.to_string(),
                generation,
                expires,
            },
        );
        Ok((token, expires))
    }

    /// Redeem a token: one-shot. Expired or unknown tokens are rejected and
    /// removed.
    pub fn redeem(
        &self,
        token: &str,
        owner: &str,
        current_generation: u64,
    ) -> Result<std::path::PathBuf, String> {
        self.redeem_checked(token, |grant_owner, grant_generation| {
            grant_owner == owner && grant_generation == current_generation
        })
    }

    /// Atomically redeem a one-shot token; the grant's owner and generation
    /// must still be current per the caller-supplied authority check.
    pub fn redeem_checked(
        &self,
        token: &str,
        is_current: impl Fn(&str, u64) -> bool,
    ) -> Result<std::path::PathBuf, String> {
        let (_, grant) = self
            .tokens
            .lock()
            .map_err(|_| "export registry lock poisoned".to_string())?
            .remove_entry(token)
            .ok_or_else(|| "export token is invalid or expired".to_string())?;
        if grant.expires <= std::time::Instant::now() || !is_current(&grant.owner, grant.generation)
        {
            return Err("export token is invalid or expired".to_string());
        }
        Ok(grant.file_path)
    }

    /// Owner destruction hygiene: drop every outstanding grant.
    pub fn revoke_owner(&self, owner: &str) {
        if let Ok(mut tokens) = self.tokens.lock() {
            tokens.retain(|_, grant| grant.owner != owner);
        }
    }

    #[cfg(test)]
    pub fn outstanding_for(&self, owner: &str) -> usize {
        self.tokens
            .lock()
            .map(|tokens| tokens.values().filter(|grant| grant.owner == owner).count())
            .unwrap_or(0)
    }
}

/// Bounded session header (legacy `parseSessionFile`): at most 50 lines,
/// early exit once name and first message are both known.
pub struct SessionHeader {
    pub id: String,
    pub timestamp: String,
    pub name: Option<String>,
    pub first_message: Option<String>,
    pub cwd: Option<String>,
    pub parent_session: Option<String>,
}

#[derive(Debug, Clone, Copy)]
struct SidebarFileMetadata {
    modified_at_ms: i64,
    size_bytes: i64,
}

struct SidebarFileClassification {
    is_sidebar_visible: bool,
    resolved: bool,
    header: Option<SessionHeader>,
}
enum BucketFileScan {
    /// The first-line probe rejected the file as invalid or vanished: it is
    /// not history and does not make the scan incomplete.
    Skipped,
    /// The first-line probe failed for a non-race reason (permission/I-O).
    Incomplete,
    /// The first line probed as a session header; the full read result.
    Classified(Option<SidebarFileClassification>),
}

struct SidebarScan {
    header: Option<SessionHeader>,
}

/// `(bucket_name, sessions, visible_count)` returned by workspace session
/// discovery across every directory the workspace owns. `visible_count` is
/// `None` when the history could not be fully proven (unrecorded bucket,
/// unreadable directory/file, unresolved classification) — zero is only
/// reported when zero was proven. The deprecated hidden-subagent count is
/// gone: no live consumer remains (sidebar dropped it in 1e28098).
///
/// `historyIncomplete` on the wire is derived by host_server from this
/// shape: a recorded bucket (`bucket_name` present) with an unknown count
/// means the read was incomplete.
pub(crate) type WorkspaceSessionBucketResult =
    (Option<String>, Vec<serde_json::Value>, Option<usize>);

fn duplicate_session_id_message(session_id: &str) -> String {
    format!("session {session_id} exists in more than one history directory")
}

fn cache_path(path: &Path) -> PathBuf {
    path.canonicalize().unwrap_or_else(|_| path.to_path_buf())
}

fn sidebar_file_metadata_matches(left: SidebarFileMetadata, right: SidebarFileMetadata) -> bool {
    left.modified_at_ms == right.modified_at_ms && left.size_bytes == right.size_bytes
}

fn sidebar_file_metadata(path: &Path) -> Option<SidebarFileMetadata> {
    let metadata = std::fs::metadata(path).ok()?;
    let modified_at_ms = metadata
        .modified()
        .ok()?
        .duration_since(std::time::UNIX_EPOCH)
        .ok()?
        .as_millis()
        .try_into()
        .ok()?;
    let size_bytes = metadata.len().try_into().ok()?;
    Some(SidebarFileMetadata {
        modified_at_ms,
        size_bytes,
    })
}

/// Pi's own session-directory encoding (`coding-agent` session-manager):
/// `--${path.resolve(cwd).replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`.
/// Windows verbatim prefixes are stripped first because that is the cwd the Pi
/// process itself sees (`process.cwd()` has no `\\?\`).
pub fn encode_session_dir_name(cwd: &Path) -> String {
    let text = crate::pi_launch::strip_verbatim_prefix(&cwd.to_string_lossy());
    let stripped = text
        .strip_prefix('/')
        .or_else(|| text.strip_prefix('\\'))
        .unwrap_or(&text);
    let folded: String = stripped
        .chars()
        .map(|character| match character {
            '/' | '\\' | ':' => '-',
            other => other,
        })
        .collect();
    format!("--{folded}--")
}

/// One session file inside `directory` carrying `session_id` AND this
/// workspace's cwd. The cwd check is what keeps a colliding directory
/// (`/a/b-c` and `/a/b/c` fold to one name) from handing out another project's
/// transcript.
fn session_files_in_dir(directory: &Path, workspace: &Path, session_id: &str) -> Vec<PathBuf> {
    if session_id.is_empty()
        || session_id.contains('/')
        || session_id.contains('\\')
        || session_id.contains("..")
        || session_id.contains('\0')
    {
        return Vec::new();
    }
    // Pi may prefix the JSONL filename with a timestamp, so the header is the
    // stable identity, not the filename stem.
    let Ok(entries) = std::fs::read_dir(directory) else {
        return Vec::new();
    };
    entries
        .filter_map(Result::ok)
        .map(|entry| entry.path())
        .filter(|path| path.extension().and_then(|extension| extension.to_str()) == Some("jsonl"))
        .filter_map(|path| path.canonicalize().ok())
        .filter(|resolved| resolved.strip_prefix(directory).is_ok() && resolved.is_file())
        .filter(|resolved| match probe_session_header(resolved) {
            HeaderProbe::Found { id, cwd } => {
                id == session_id
                    && cwd
                        .canonicalize()
                        .is_ok_and(|canonical_cwd| canonical_cwd == workspace)
            }
            _ => false,
        })
        .collect()
}

/// Safety caps for the discovery scan. They exist so a pathological session
/// root cannot stall the host; reaching one reports "incomplete", it does not
/// silently produce a short answer.
const DISCOVERY_DIR_CAP: usize = 4096;
const DISCOVERY_FILE_CAP: usize = 20000;

/// Outcome of one complete discovery pass.
#[derive(Debug, Clone, Default)]
pub struct SessionDirDiscovery {
    /// Verified directories, in root order.
    pub dir_names: Vec<String>,
    pub scanned_dirs: usize,
    pub scanned_files: usize,
    /// False when the root, a directory or a file could not be read, or a cap
    /// was hit: the answer may be incomplete and must be presented as such.
    pub complete: bool,
}

impl SessionDirDiscovery {
    fn incomplete() -> Self {
        Self {
            dir_names: Vec::new(),
            scanned_dirs: 0,
            scanned_files: 0,
            complete: false,
        }
    }
}

/// Every file in `directory` decides the attribution: `Some(true)` when one
/// header names this workspace, `Some(false)` only when EVERY `.jsonl` was read
/// and none did, `None` when the answer could not be completed (unreadable
/// directory/entry, cap hit). A first-N sample is never used: it would silently
/// miss a project's own file that sorts behind another project's files in a
/// colliding directory (Dr. Lin 2026-12-02).
/// Proof beats an unfinished read: once a header names this workspace the
/// directory IS this project's, so a later unreadable file keeps the claim
/// (the read path re-verifies every header) and only makes the scan
/// incomplete. Without that, one bad file in a project directory hid history
/// Picot had already proven it owned (Dr. Lin field re-test 2026-12-04).
fn directory_holds_workspace_sessions(
    directory: &Path,
    workspace: &Path,
    outcome: &mut SessionDirDiscovery,
) -> Option<bool> {
    let mut ours = false;
    // One unreadable file anywhere in here means "not ours" cannot be claimed,
    // no matter where it sorts relative to a header that names this workspace.
    let mut unproven = false;
    let entries = match std::fs::read_dir(directory) {
        Ok(entries) => entries,
        // The directory itself vanished between readdir and use: it holds
        // nothing, which is a proven "not ours".
        Err(error) if entry_error_is_race(&error) => return Some(false),
        Err(_) => return None,
    };
    for entry in entries {
        let entry = match entry {
            Ok(entry) => entry,
            Err(error) if entry_error_is_race(&error) => continue,
            // Never swallow a readdir error: it means this directory's answer
            // is unproven, so the scan is incomplete.
            Err(_) => {
                outcome.complete = false;
                unproven = true;
                continue;
            }
        };
        let path = entry.path();
        if path.extension().and_then(|value| value.to_str()) != Some("jsonl") {
            continue;
        }
        if outcome.scanned_files >= DISCOVERY_FILE_CAP {
            outcome.complete = false;
            unproven = true;
            break;
        }
        // A `.jsonl` that is a symlink out of the directory is not Pi history
        // we may read: skip it (the header check would reject it anyway).
        match path.canonicalize() {
            Ok(resolved) => {
                if resolved.strip_prefix(directory).is_err() {
                    continue;
                }
            }
            Err(error) if entry_error_is_race(&error) => continue,
            Err(_) => {
                outcome.complete = false;
                unproven = true;
                continue;
            }
        }
        outcome.scanned_files += 1;
        match probe_session_header(&path) {
            HeaderProbe::Found { cwd, .. } => {
                // A recorded cwd that no longer resolves belongs to a path that
                // is gone, not to this workspace.
                if cwd.canonicalize().ok().as_deref() == Some(workspace) {
                    ours = true;
                }
            }
            HeaderProbe::Vanished | HeaderProbe::Invalid => {}
            HeaderProbe::Unreadable => {
                outcome.complete = false;
                unproven = true;
            }
        }
    }
    // Proven ownership wins over an unfinished read; "not ours" needs EVERY
    // file read; anything else proves nothing.
    if ours {
        Some(true)
    } else if unproven {
        None
    } else {
        Some(false)
    }
}

/// First JSONL line only — deliberately not `parse_session_header`, which
/// streams a whole session to build its summary.
/// What a scan learned about one file. The difference between `Vanished` and
/// `Unreadable` is the difference between a race and a failed scan.
#[derive(Debug)]
enum HeaderProbe {
    Invalid,
    Found {
        id: String,
        cwd: PathBuf,
    },
    /// The file is gone (ENOENT): a concurrent delete, not hidden history.
    Vanished,
    /// Permission, I/O or a malformed first line: the answer is unproven.
    Unreadable,
}

/// A readdir/open failure that only means "this entry no longer exists" is a
/// race and may be skipped; every other error means the scan could not finish
/// and MUST be reported (Dr. Lin 2026-12-02).
fn entry_error_is_race(error: &std::io::Error) -> bool {
    error.kind() == std::io::ErrorKind::NotFound
}

fn probe_session_header(path: &Path) -> HeaderProbe {
    let mut file = match std::fs::File::open(path) {
        Ok(file) => file,
        Err(error) if entry_error_is_race(&error) => return HeaderProbe::Vanished,
        Err(_) => return HeaderProbe::Unreadable,
    };
    let entry = match read_bounded_session_header(&mut file) {
        Ok(entry) => entry,
        Err(HeaderReadError::Io) => return HeaderProbe::Unreadable,
        Err(HeaderReadError::TooLarge | HeaderReadError::InvalidJson) => {
            return HeaderProbe::Invalid
        }
    };
    if entry.get("type").and_then(serde_json::Value::as_str) != Some("session") {
        return HeaderProbe::Invalid;
    }
    let Some(id) = entry.get("id").and_then(serde_json::Value::as_str) else {
        return HeaderProbe::Invalid;
    };
    let Some(cwd) = entry.get("cwd").and_then(serde_json::Value::as_str) else {
        return HeaderProbe::Invalid;
    };
    if id.is_empty() {
        return HeaderProbe::Invalid;
    }
    HeaderProbe::Found {
        id: id.to_string(),
        cwd: PathBuf::from(cwd),
    }
}

enum HeaderReadError {
    Io,
    TooLarge,
    InvalidJson,
}

/// The bounded first JSONL line of a session file (Pi's header). The caller
/// decides whether an oversized/malformed header is an error or simply an
/// invalid identity.
fn read_bounded_session_header(
    file: &mut std::fs::File,
) -> Result<serde_json::Value, HeaderReadError> {
    use std::io::Read as _;
    const HEADER_BYTES_LIMIT: u64 = 256 * 1024;
    let mut header = Vec::new();
    file.by_ref()
        .take(HEADER_BYTES_LIMIT + 1)
        .read_to_end(&mut header)
        .map_err(|_| HeaderReadError::Io)?;
    let line_end = header
        .iter()
        .position(|byte| *byte == b'\n')
        .unwrap_or(header.len());
    if line_end as u64 > HEADER_BYTES_LIMIT {
        return Err(HeaderReadError::TooLarge);
    }
    serde_json::from_slice(&header[..line_end]).map_err(|_| HeaderReadError::InvalidJson)
}

fn session_header_matches_workspace(header: &SessionHeader, workspace: &Path) -> bool {
    header
        .cwd
        .as_deref()
        .and_then(|cwd| Path::new(cwd).canonicalize().ok())
        .is_some_and(|cwd| cwd == workspace)
}

fn should_project_sidebar_file(classification: &SidebarFileClassification) -> bool {
    classification.resolved && classification.is_sidebar_visible
}

fn session_summary_value(path: &Path, header: &SessionHeader) -> serde_json::Value {
    let metadata = std::fs::metadata(path).ok();
    let size_bytes = metadata.as_ref().map(|value| value.len());
    let modified = metadata.as_ref().and_then(|value| {
        value
            .modified()
            .ok()
            .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
            .map(|duration| duration.as_millis())
    });
    let created = metadata.as_ref().and_then(|value| {
        value
            .created()
            .ok()
            .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
            .map(|duration| duration.as_millis())
    });
    serde_json::json!({
        "id": header.id,
        "timestamp": header.timestamp,
        "name": header.name,
        "firstMessage": header.first_message,
        "cwd": header.cwd,
        "parentSession": header.parent_session,
        "file": path.file_name().map(|name| name.to_string_lossy().into_owned()),
        "filePath": path.to_string_lossy(),
        "mtime": modified,
        "ctime": created,
        "sizeBytes": size_bytes,
    })
}

fn scan_session_sidebar_visibility(path: &Path) -> Result<SidebarScan, HostDataError> {
    // ponytail: full linear scan per file; if sidebar refresh latency hurts
    // on huge buckets, re-land a head+tail window (see reverted 4c73f52) —
    // the head window must not truncate before the first user message.
    let file = std::fs::File::open(path).map_err(|error| HostDataError::Io(error.to_string()))?;
    let mut header: Option<(String, String, Option<String>, Option<String>)> = None;
    let mut name: Option<String> = None;
    let mut first_message: Option<String> = None;
    let mut user_messages = 0usize;
    let mut line_count = 0usize;
    for line in BufReader::new(file).lines() {
        // A corrupt tail (invalid UTF-8, IO error) ends the scan with the
        // fields collected so far instead of failing the whole file.
        let Ok(line) = line else { break };
        if line.trim().is_empty() {
            continue;
        }
        line_count += 1;
        // Same strict JSON validation as the old `Value` reader but only the
        // sidebar's narrow fields are projected (assistant/tool payloads are
        // walked without building containers).
        let Some(entry) =
            crate::session_management::project_sidebar_line(&line, first_message.is_none())
        else {
            continue;
        };
        match entry.kind.as_deref() {
            Some("session") => {
                header = Some((
                    entry.id.map(|value| value.into_owned()).unwrap_or_default(),
                    entry
                        .timestamp
                        .map(|value| value.into_owned())
                        .unwrap_or_default(),
                    entry.cwd.map(|value| value.into_owned()),
                    entry.parent_session.map(|value| value.into_owned()),
                ));
                if let Some(session_name) = entry.name.as_deref().filter(|value| !value.is_empty())
                {
                    name = Some(session_name.to_owned());
                }
            }
            Some("session_info") => {
                // Pi naming semantics (buildSessionInfo): every session_info
                // entry restates the name — the latest wins, empty clears.
                // Renames append at the file tip, so a scan can never stop
                // early on a settled name.
                name = entry
                    .name
                    .as_deref()
                    .map(str::trim)
                    .filter(|value| !value.is_empty())
                    .map(str::to_owned);
            }
            Some("message") => {
                let Some(message) = entry.message else {
                    continue;
                };
                if message.role.as_deref() != Some("user") {
                    continue;
                }
                user_messages += 1;
                if first_message.is_none() {
                    first_message = message.preview;
                }
            }
            _ => {}
        }
    }
    let header = header.and_then(|(id, timestamp, cwd, parent_session)| {
        if id.is_empty() || (user_messages == 0 && line_count <= 4) {
            return None;
        }
        Some(SessionHeader {
            id,
            timestamp,
            name,
            first_message,
            cwd,
            parent_session,
        })
    });
    Ok(SidebarScan { header })
}

#[cfg(test)]
fn scan_session_sidebar_visibility_value_oracle(path: &Path) -> Result<SidebarScan, HostDataError> {
    // ponytail: full linear scan per file; if sidebar refresh latency hurts
    // on huge buckets, re-land a head+tail window (see reverted 4c73f52) —
    // the head window must not truncate before the first user message.
    let file = std::fs::File::open(path).map_err(|error| HostDataError::Io(error.to_string()))?;
    let mut header: Option<(String, String, Option<String>, Option<String>)> = None;
    let mut name: Option<String> = None;
    let mut first_message: Option<String> = None;
    let mut user_messages = 0usize;
    let mut line_count = 0usize;
    for line in BufReader::new(file).lines() {
        // A corrupt tail (invalid UTF-8, IO error) ends the scan with the
        // fields collected so far instead of failing the whole file.
        let Ok(line) = line else { break };
        if line.trim().is_empty() {
            continue;
        }
        line_count += 1;
        let Ok(entry) = serde_json::from_str::<serde_json::Value>(&line) else {
            continue;
        };
        match entry.get("type").and_then(serde_json::Value::as_str) {
            Some("session") => {
                header = Some((
                    entry
                        .get("id")
                        .and_then(serde_json::Value::as_str)
                        .unwrap_or_default()
                        .to_owned(),
                    entry
                        .get("timestamp")
                        .and_then(serde_json::Value::as_str)
                        .unwrap_or_default()
                        .to_owned(),
                    entry
                        .get("cwd")
                        .and_then(serde_json::Value::as_str)
                        .map(str::to_owned),
                    entry
                        .get("parentSession")
                        .and_then(serde_json::Value::as_str)
                        .map(str::to_owned),
                ));
                if let Some(session_name) = entry
                    .get("name")
                    .and_then(serde_json::Value::as_str)
                    .filter(|value| !value.is_empty())
                {
                    name = Some(session_name.to_owned());
                }
            }
            Some("session_info") => {
                // Pi naming semantics (buildSessionInfo): every session_info
                // entry restates the name — the latest wins, empty clears.
                // Renames append at the file tip, so a scan can never stop
                // early on a settled name.
                name = entry
                    .get("name")
                    .and_then(serde_json::Value::as_str)
                    .map(str::trim)
                    .filter(|value| !value.is_empty())
                    .map(str::to_owned);
            }
            Some("message")
                if entry
                    .pointer("/message/role")
                    .and_then(serde_json::Value::as_str)
                    == Some("user") =>
            {
                user_messages += 1;
                if first_message.is_none() {
                    first_message =
                        entry
                            .pointer("/message/content")
                            .and_then(|content| match content {
                                serde_json::Value::String(text) => {
                                    Some(text.chars().take(120).collect::<String>())
                                }
                                serde_json::Value::Array(blocks) => blocks
                                    .iter()
                                    .find(|block| {
                                        block.get("type").and_then(serde_json::Value::as_str)
                                            == Some("text")
                                    })
                                    .and_then(|block| block.get("text"))
                                    .and_then(serde_json::Value::as_str)
                                    .map(|text| text.chars().take(120).collect::<String>()),
                                _ => None,
                            });
                }
            }
            _ => {}
        }
    }
    let header = header.and_then(|(id, timestamp, cwd, parent_session)| {
        if id.is_empty() || (user_messages == 0 && line_count <= 4) {
            return None;
        }
        Some(SessionHeader {
            id,
            timestamp,
            name,
            first_message,
            cwd,
            parent_session,
        })
    });
    Ok(SidebarScan { header })
}

/// The header identity of a session file, without the sidebar's visibility
/// rules. Resuming history and protecting a delete must accept any file Pi can
/// open — including a session that holds only its header — so this reads the
/// first `{"type":"session"}` line and nothing else.
pub fn parse_session_root_header(path: &Path) -> Option<(String, Option<String>)> {
    use std::io::BufRead;
    let file = std::fs::File::open(path).ok()?;
    for line in std::io::BufReader::new(file).lines() {
        let Ok(line) = line else { return None };
        if line.trim().is_empty() {
            continue;
        }
        let Ok(entry) = serde_json::from_str::<serde_json::Value>(&line) else {
            return None;
        };
        if entry.get("type").and_then(serde_json::Value::as_str) != Some("session") {
            return None;
        }
        let id = entry
            .get("id")
            .and_then(serde_json::Value::as_str)
            .filter(|value| !value.is_empty())?
            .to_string();
        let cwd = entry
            .get("cwd")
            .and_then(serde_json::Value::as_str)
            .map(str::to_owned);
        return Some((id, cwd));
    }
    None
}

pub fn parse_session_header(path: &Path) -> Option<SessionHeader> {
    use std::io::BufRead;
    let file = std::fs::File::open(path).ok()?;
    let mut header: Option<(String, String, Option<String>, Option<String>)> = None;
    let mut name: Option<String> = None;
    let mut first_message: Option<String> = None;
    let mut user_messages = 0usize;
    let mut line_count = 0usize;
    for line in std::io::BufReader::new(file).lines() {
        let Ok(line) = line else { break };
        if line.trim().is_empty() {
            continue;
        }
        line_count += 1;
        let Ok(entry) = serde_json::from_str::<serde_json::Value>(&line) else {
            continue;
        };
        match entry.get("type").and_then(serde_json::Value::as_str) {
            Some("session") => {
                header = Some((
                    entry
                        .get("id")
                        .and_then(serde_json::Value::as_str)
                        .unwrap_or_default()
                        .to_owned(),
                    entry
                        .get("timestamp")
                        .and_then(serde_json::Value::as_str)
                        .unwrap_or_default()
                        .to_owned(),
                    entry
                        .get("cwd")
                        .and_then(serde_json::Value::as_str)
                        .map(str::to_owned),
                    entry
                        .get("parentSession")
                        .and_then(serde_json::Value::as_str)
                        .map(str::to_owned),
                ));
                if let Some(session_name) = entry
                    .get("name")
                    .and_then(serde_json::Value::as_str)
                    .filter(|value| !value.is_empty())
                {
                    name = Some(session_name.to_owned());
                }
            }
            Some("session_info") => {
                // Same latest-wins semantics as scan_session_sidebar_visibility.
                name = entry
                    .get("name")
                    .and_then(serde_json::Value::as_str)
                    .map(str::trim)
                    .filter(|value| !value.is_empty())
                    .map(str::to_owned);
            }
            Some("message") => {
                let role = entry
                    .pointer("/message/role")
                    .and_then(serde_json::Value::as_str);
                if role == Some("user") {
                    user_messages += 1;
                    if first_message.is_none() {
                        first_message =
                            entry
                                .pointer("/message/content")
                                .and_then(|content| match content {
                                    serde_json::Value::String(text) => {
                                        Some(text.chars().take(120).collect::<String>())
                                    }
                                    serde_json::Value::Array(blocks) => blocks
                                        .iter()
                                        .find(|block| {
                                            block.get("type").and_then(serde_json::Value::as_str)
                                                == Some("text")
                                        })
                                        .and_then(|block| block.get("text"))
                                        .and_then(serde_json::Value::as_str)
                                        .map(|text| text.chars().take(120).collect::<String>()),
                                    _ => None,
                                });
                    }
                }
            }
            _ => {}
        }
    }
    let (id, timestamp, cwd, parent_session) = header?;
    if id.is_empty() {
        return None;
    }
    // Suppress trivially-short one-shot sessions (no user input at all).
    if user_messages == 0 && line_count <= 4 {
        return None;
    }
    Some(SessionHeader {
        id,
        timestamp,
        name,
        first_message,
        cwd,
        parent_session,
    })
}

/// Attach the stable entry id to a user/assistant message so the frontend
/// can anchor transcript rows (`data-entry-id`) without carrying the whole
/// session-file entry shape over the wire.
fn message_with_entry_id(mut message: serde_json::Value, entry_id: &str) -> serde_json::Value {
    let role = message.get("role").and_then(serde_json::Value::as_str);
    if role != Some("user") && role != Some("assistant") {
        return message;
    }
    if let Some(object) = message.as_object_mut() {
        object.insert(
            "entryId".to_owned(),
            serde_json::Value::String(entry_id.to_owned()),
        );
    }
    message
}

/// Byte budget for one disk-transcript reply. The transport's outbound frame
/// ceiling is 16 MiB; a session's whole active chain regularly exceeds it
/// (real files reach tens of MB). Budgeting the read keeps the reply
/// sendable and bounds the work, while the newest turns — the ones on
/// screen — always survive.
pub const SESSION_MESSAGES_BYTES_BUDGET: usize = 8 * 1024 * 1024;
/// Byte budget for one `view: "info"` session-tree reply. Same value as
/// the main-chat transcript budget, but an independent constant: the tree
/// snapshot has no "keep one oversized newest turn" exception — the
/// ancestor chain is shrunk to previews instead — and 8 MiB leaves the
/// 16 MiB outbound frame headroom for wrapping and other fields.
pub const SESSION_TREE_INFO_BYTES_BUDGET: usize = 8 * 1024 * 1024;

/// Legacy `sessionActivityTime`: mtime, else parsed timestamp, else ctime.
/// Legacy `sessionActivityTime`: mtime, else parsed timestamp, else ctime.
fn session_activity_time(entry: &serde_json::Value) -> f64 {
    if let Some(modified) = entry.get("mtime").and_then(serde_json::Value::as_f64) {
        return modified;
    }
    if let Some(timestamp) = entry
        .get("timestamp")
        .and_then(serde_json::Value::as_str)
        .and_then(crate::cost_compat::parse_js_date)
    {
        return timestamp.timestamp_millis() as f64;
    }
    entry
        .get("ctime")
        .and_then(serde_json::Value::as_f64)
        .unwrap_or(0.0)
}

// session-breakdown口径 helpers, mirroring datarx-essential
// extensions/session-breakdown.ts (provider/model keys, faux test-provider
// filtering, tolerant usage.cost shapes).
fn normalized_lower(value: Option<&str>) -> String {
    value.map(str::trim).unwrap_or("").to_ascii_lowercase()
}

fn is_faux_model_reference(
    api: Option<&str>,
    provider: Option<&str>,
    model: Option<&str>,
    model_id: Option<&str>,
) -> bool {
    let api = normalized_lower(api);
    if api == "faux" || api.starts_with("faux:") {
        return true;
    }
    if normalized_lower(provider) == "faux" {
        return true;
    }
    let model = normalized_lower(model.or(model_id));
    model == "faux" || model.starts_with("faux-")
}

fn model_key_from_parts(provider: Option<&str>, model: Option<&str>) -> Option<String> {
    let provider = provider.map(str::trim).unwrap_or("");
    let model = model.map(str::trim).unwrap_or("");
    match (provider.is_empty(), model.is_empty()) {
        (true, true) => None,
        (true, false) => Some(model.to_owned()),
        (false, true) => Some(provider.to_owned()),
        (false, false) => Some(format!("{provider}/{model}")),
    }
}

fn extract_cost_total(usage: Option<&serde_json::Value>) -> f64 {
    let Some(usage) = usage else {
        return 0.0;
    };
    match usage.get("cost") {
        Some(serde_json::Value::Number(value)) => value
            .as_f64()
            .filter(|value| value.is_finite())
            .unwrap_or(0.0),
        Some(serde_json::Value::String(value)) => value
            .parse::<f64>()
            .ok()
            .filter(|value| value.is_finite())
            .unwrap_or(0.0),
        Some(cost) => match cost.get("total") {
            Some(serde_json::Value::Number(value)) => value.as_f64().unwrap_or(0.0),
            Some(serde_json::Value::String(value)) => value.parse::<f64>().ok().unwrap_or(0.0),
            _ => 0.0,
        },
        None => 0.0,
    }
}

fn extract_tokens_total(usage: Option<&serde_json::Value>) -> u64 {
    let Some(usage) = usage else {
        return 0;
    };
    if let Some(value) = usage.get("totalTokens").and_then(serde_json::Value::as_f64) {
        if value.is_finite() {
            return value.max(0.0) as u64;
        }
    }
    let field = |name: &str| {
        usage
            .get(name)
            .and_then(serde_json::Value::as_u64)
            .unwrap_or(0)
    };
    field("input") + field("output") + field("cacheRead")
}

pub(crate) fn parse_session_metrics(path: &Path) -> Result<Option<SessionMetrics>, HostDataError> {
    let file = std::fs::File::open(path).map_err(|error| HostDataError::Io(error.to_string()))?;
    let mut metrics = SessionMetrics {
        model: "unknown".to_owned(),
        ..SessionMetrics::default()
    };
    // Trailing model/faux state across lines (session-breakdown口径): a faux
    // switch demotes every later model-less message to skipped.
    let mut current_model: Option<String> = None;
    let mut current_model_is_faux = false;
    for line in BufReader::new(file).lines() {
        let Ok(line) = line else { continue };
        if line.trim().is_empty() {
            continue;
        }
        let Ok(entry) = serde_json::from_str::<serde_json::Value>(&line) else {
            continue;
        };
        // session-breakdown buckets by session START day; last-active is no
        // longer tracked (the legacy payload never echoed it).
        match entry.get("type").and_then(serde_json::Value::as_str) {
            Some("session") => {
                metrics.id = entry
                    .get("id")
                    .and_then(serde_json::Value::as_str)
                    .unwrap_or_default()
                    .to_owned();
                metrics.timestamp = entry
                    .get("timestamp")
                    .and_then(serde_json::Value::as_str)
                    .unwrap_or_default()
                    .to_owned();
                metrics.cwd = entry
                    .get("cwd")
                    .and_then(serde_json::Value::as_str)
                    .map(PathBuf::from);
            }
            Some("session_info") => {
                if let Some(name) = entry.get("name").and_then(serde_json::Value::as_str) {
                    metrics.title = name.to_owned();
                }
            }
            Some("model_change") => {
                let api = entry.get("api").and_then(serde_json::Value::as_str);
                let provider = entry.get("provider").and_then(serde_json::Value::as_str);
                let model_id = entry.get("modelId").and_then(serde_json::Value::as_str);
                if is_faux_model_reference(api, provider, None, model_id) {
                    current_model = None;
                    current_model_is_faux = true;
                    continue;
                }
                let model_key = model_key_from_parts(provider, model_id);
                current_model = model_key.clone();
                current_model_is_faux = false;
                if let Some(model_key) = model_key {
                    metrics.models_used.entry(model_key).or_default();
                }
            }
            Some("message") => {
                let msg = entry.get("message");
                let field = |name: &str| -> Option<&str> {
                    entry
                        .get(name)
                        .and_then(serde_json::Value::as_str)
                        .or_else(|| {
                            msg.and_then(|m| m.get(name))
                                .and_then(serde_json::Value::as_str)
                        })
                };
                let (api, provider) = (field("api"), field("provider"));
                let (model, model_id) = (field("model"), field("modelId"));
                let explicit_model = model_key_from_parts(provider, model)
                    .or_else(|| model_key_from_parts(provider, model_id));
                if is_faux_model_reference(api, provider, model, model_id) {
                    current_model = None;
                    current_model_is_faux = true;
                    continue;
                }
                if explicit_model.is_none() && current_model_is_faux {
                    continue;
                }
                let model_key = explicit_model
                    .clone()
                    .or_else(|| current_model.clone())
                    .unwrap_or_else(|| "unknown".to_owned());
                if explicit_model.is_some() {
                    current_model = explicit_model;
                }
                metrics.model = model_key.clone();
                let tally = metrics.models_used.entry(model_key.clone()).or_default();
                tally.messages += 1;
                metrics.messages_total += 1;
                match msg
                    .and_then(|m| m.get("role"))
                    .and_then(serde_json::Value::as_str)
                {
                    Some("user") => metrics.user_messages += 1,
                    Some("assistant") => metrics.assistant_messages += 1,
                    _ => {}
                }
                let usage = entry
                    .get("usage")
                    .or_else(|| msg.and_then(|m| m.get("usage")));
                let cost = extract_cost_total(usage);
                if cost > 0.0 {
                    metrics.total_cost += cost;
                    tally.cost += cost;
                }
                metrics.input_tokens += usage
                    .and_then(|usage| usage.get("input"))
                    .and_then(serde_json::Value::as_u64)
                    .unwrap_or(0);
                metrics.output_tokens += usage
                    .and_then(|usage| usage.get("output"))
                    .and_then(serde_json::Value::as_u64)
                    .unwrap_or(0);
                metrics.cache_read += usage
                    .and_then(|usage| usage.get("cacheRead"))
                    .and_then(serde_json::Value::as_u64)
                    .unwrap_or(0);
                let tokens = extract_tokens_total(usage);
                if tokens > 0 {
                    metrics.models_used.get_mut(&model_key).unwrap().tokens += tokens;
                }
                if msg
                    .and_then(|m| m.get("role"))
                    .and_then(serde_json::Value::as_str)
                    != Some("assistant")
                {
                    metrics.cache_write += usage
                        .and_then(|usage| usage.get("cacheWrite"))
                        .and_then(serde_json::Value::as_u64)
                        .unwrap_or(0);
                    continue;
                }
                let tool_calls: Vec<&str> = entry
                    .pointer("/message/content")
                    .and_then(serde_json::Value::as_array)
                    .map(|blocks| {
                        blocks
                            .iter()
                            .filter(|block| {
                                block.get("type").and_then(serde_json::Value::as_str)
                                    == Some("toolCall")
                            })
                            .filter_map(|block| {
                                block.get("name").and_then(serde_json::Value::as_str)
                            })
                            .collect()
                    })
                    .unwrap_or_default();
                if !tool_calls.is_empty() && cost > 0.0 {
                    let per_tool_cost = cost / tool_calls.len() as f64;
                    for tool_name in &tool_calls {
                        *metrics
                            .tool_cost_by_name
                            .entry((*tool_name).to_owned())
                            .or_insert(0.0) += per_tool_cost;
                    }
                }
                metrics.cache_write += usage
                    .and_then(|usage| usage.get("cacheWrite"))
                    .and_then(serde_json::Value::as_u64)
                    .unwrap_or(0);
                metrics.tool_calls += tool_calls.len() as u64;
            }
            _ => {}
        }
    }
    if metrics.id.is_empty() || metrics.timestamp.is_empty() {
        return Ok(None);
    }
    // session-breakdown admission: a start time plus at least one real
    // signal (faux-only sessions carry none of these).
    let has_signal = metrics.messages_total > 0
        || !metrics.models_used.is_empty()
        || metrics.total_cost > 0.0
        || metrics.input_tokens + metrics.output_tokens + metrics.cache_read > 0;
    if !has_signal {
        return Ok(None);
    }
    // Keep the recorded cwd verbatim (the legacy payload echoes it) and add
    // a canonicalized copy so scope filters compare realpath-to-realpath.
    metrics.cwd_canonical = metrics
        .cwd
        .as_ref()
        .and_then(|cwd| cwd.canonicalize().ok())
        .or_else(|| metrics.cwd.clone());
    if metrics.title.is_empty() {
        metrics.title = "Untitled".to_owned();
    }
    Ok(Some(metrics))
}

fn parse_session_summary(
    path: &Path,
    workspace_id: &str,
    workspace: &Path,
) -> Result<Option<SessionSummary>, HostDataError> {
    let file = std::fs::File::open(path).map_err(|error| HostDataError::Io(error.to_string()))?;
    let mut id = None;
    let mut timestamp = String::new();
    let mut cwd = None;
    let mut name = None;
    let mut first_message = None;
    let mut user_message_count = 0;
    let mut line_count = 0;
    for line in BufReader::new(file).lines() {
        let Ok(line) = line else { continue };
        if line.trim().is_empty() {
            continue;
        }
        line_count += 1;
        let Ok(entry) = serde_json::from_str::<serde_json::Value>(&line) else {
            continue;
        };
        match entry.get("type").and_then(serde_json::Value::as_str) {
            Some("session") => {
                id = entry
                    .get("id")
                    .and_then(serde_json::Value::as_str)
                    .map(str::to_owned);
                timestamp = entry
                    .get("timestamp")
                    .and_then(serde_json::Value::as_str)
                    .unwrap_or_default()
                    .to_owned();
                cwd = entry
                    .get("cwd")
                    .and_then(serde_json::Value::as_str)
                    .map(PathBuf::from);
            }
            Some("session_info") => {
                // Latest session_info wins (Pi buildSessionInfo semantics);
                // renames append at the file tip, so the whole file streams.
                name = entry
                    .get("name")
                    .and_then(serde_json::Value::as_str)
                    .map(str::trim)
                    .filter(|value| !value.is_empty())
                    .map(str::to_owned);
            }
            Some("message")
                if entry
                    .pointer("/message/role")
                    .and_then(serde_json::Value::as_str)
                    == Some("user") =>
            {
                user_message_count += 1;
                if first_message.is_none() {
                    first_message = message_text(entry.pointer("/message/content"))
                        .map(|text| text.chars().take(120).collect());
                }
            }
            _ => {}
        }
    }
    let Some(id) = id else { return Ok(None) };
    if user_message_count == 0 && line_count <= 4 {
        return Ok(None);
    }
    let Some(cwd) = cwd.and_then(|cwd| cwd.canonicalize().ok()) else {
        return Ok(None);
    };
    if cwd != workspace {
        return Ok(None);
    }
    let metadata = std::fs::metadata(path).map_err(|error| HostDataError::Io(error.to_string()))?;
    let modified_at_ms = metadata
        .modified()
        .ok()
        .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
        .map_or(0, |duration| duration.as_millis());
    Ok(Some(SessionSummary {
        id,
        timestamp,
        name,
        first_message,
        workspace_id: workspace_id.to_owned(),
        file_name: path
            .file_name()
            .unwrap_or_default()
            .to_string_lossy()
            .into_owned(),
        modified_at_ms,
    }))
}

/// One JSONL session line reduced to its structural identity. Malformed or
/// id-less lines are skipped: the file is append-only user data, not a
/// trusted contract.
struct SessionLine {
    entry: serde_json::Value,
    id: String,
    parent_id: Option<String>,
    is_message: bool,
}

fn parse_session_lines(file: std::fs::File) -> Vec<SessionLine> {
    BufReader::new(file)
        .lines()
        .map_while(Result::ok)
        .filter(|line| !line.trim().is_empty())
        .filter_map(|line| serde_json::from_str::<serde_json::Value>(&line).ok())
        .filter_map(|entry| {
            let id = entry.get("id")?.as_str()?.to_owned();
            let parent_id = entry
                .get("parentId")
                .and_then(serde_json::Value::as_str)
                .map(str::to_owned);
            let is_message =
                entry.get("type").and_then(serde_json::Value::as_str) == Some("message");
            Some(SessionLine {
                entry,
                id,
                parent_id,
                is_message,
            })
        })
        .collect()
}

/// Pi session entry ids are 8 lowercase hex characters (for example
/// `42233c7f`). Host-written records must use the same shape or Pi's loader
/// cannot address them.
fn new_session_entry_id() -> String {
    use rand::RngCore;
    let mut bytes = [0u8; 4];
    rand::rngs::OsRng.fill_bytes(&mut bytes);
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

/// The id of the file's newest entry — the parent a freshly appended record
/// must link to. `None` when the file holds no entry yet: the header line
/// carries an id but sits outside the tree, so it is never a parent.
fn session_tip_id(session_file: &Path) -> Option<String> {
    let file = std::fs::File::open(session_file).ok()?;
    parse_session_lines(file)
        .into_iter()
        .rfind(|line| line.entry.get("type").and_then(serde_json::Value::as_str) != Some("session"))
        .map(|line| line.id)
}

/// The active branch: indices from root to the LAST message entry (the tip)
/// via parentId links, in file order. `None` when the file has no message;
/// the bool is false when the parent chain cycles (callers keep the partial
/// chain but treat the leaf as unknown).
fn active_chain(lines: &[SessionLine]) -> Option<(Vec<usize>, bool)> {
    let id_to_idx: HashMap<&str, usize> = lines
        .iter()
        .enumerate()
        .map(|(i, line)| (line.id.as_str(), i))
        .collect();
    let tip = lines.iter().rposition(|line| line.is_message)?;
    let mut walked = Vec::new();
    let mut visited = std::collections::HashSet::new();
    let mut current = tip;
    let mut intact = true;
    loop {
        if !visited.insert(current) {
            intact = false; // cycle guard
            break;
        }
        walked.push(current);
        match lines[current].parent_id.as_deref() {
            None => break,
            Some(pid) => match id_to_idx.get(pid) {
                Some(&idx) => current = idx,
                None => break,
            },
        }
    }
    walked.reverse();
    Some((walked, intact))
}

/// The tip rule shared by the transcript, the plain tree snapshot, and the
/// bounded Info snapshot: the last message entry heads the active branch;
/// a cyclic parent chain leaves the leaf unset.
fn derived_leaf_id(lines: &[SessionLine]) -> Option<String> {
    active_chain(lines).and_then(|(chain, intact)| {
        intact
            .then(|| chain.last().map(|&tip| lines[tip].id.clone()))
            .flatten()
    })
}

fn entry_serialized_len(entry: &serde_json::Value) -> usize {
    serialized_len(entry)
}

/// Serialized length computed structurally — no serialized copy is ever
/// built, so budgeting a 176 MiB image costs counting, not a second
/// 176 MiB string. Small strings are counted exactly (char by char);
/// large strings (base64 payloads, long text) count their escape
/// characters with memchr-backed matching, which stays fast on
/// payload-scale inputs where a full serde traversal would not. Exotic
/// control characters (outside serde_json's short escapes) anywhere in
/// the sampled head/tail of a large string fall back to an exact
/// counting-writer pass for that string; an exotic control buried
/// mid-string could undercount by at most 5 bytes per char, which the
/// budgets absorb (8 MiB budget under a 16 MiB frame) and the transport's
/// exact outbound check still catches before anything oversized is sent.
fn serialized_len(value: &serde_json::Value) -> usize {
    match value {
        serde_json::Value::Null => 4,
        serde_json::Value::Bool(true) => 4,
        serde_json::Value::Bool(false) => 5,
        serde_json::Value::Number(number) => number.to_string().len(),
        serde_json::Value::String(text) => 2 + escaped_len(text),
        serde_json::Value::Array(items) => {
            2 + items.iter().map(serialized_len).sum::<usize>() + items.len().saturating_sub(1)
        }
        serde_json::Value::Object(map) => {
            2 + map
                .iter()
                .map(|(key, item)| 2 + escaped_len(key) + 1 + serialized_len(item))
                .sum::<usize>()
                + map.len().saturating_sub(1)
        }
    }
}

fn escaped_len(text: &str) -> usize {
    if text.len() <= 4096 {
        return text
            .chars()
            .map(|ch| match ch {
                '"' | '\\' | '\n' | '\r' | '\t' | '\u{08}' | '\u{0c}' => 2,
                ch if ch < ' ' => 6,
                ch => ch.len_utf8(),
            })
            .sum();
    }
    let sampled_exotic = text
        .chars()
        .take(4096)
        .chain(text.chars().rev().take(4096))
        .any(|ch| ch < ' ' && !matches!(ch, '\n' | '\r' | '\t' | '\u{08}' | '\u{0c}'));
    if sampled_exotic {
        // Exact pass without allocating the serialized string.
        struct CountingWriter(usize);
        impl std::io::Write for CountingWriter {
            fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
                self.0 += buf.len();
                Ok(buf.len())
            }
            fn flush(&mut self) -> std::io::Result<()> {
                Ok(())
            }
        }
        let mut writer = CountingWriter(0);
        if serde_json::to_writer(&mut writer, text).is_ok() {
            return writer.0 - 2;
        }
    }
    // Each short escape adds exactly one byte over the raw byte: quotes
    // and backslashes become two bytes, short control escapes likewise.
    text.len()
        + text.matches('"').count()
        + text.matches('\\').count()
        + text.matches('\n').count()
        + text.matches('\r').count()
        + text.matches('\t').count()
        + text.matches('\u{08}').count()
        + text.matches('\u{0c}').count()
}

/// Serialized size of one chain message as it will be sent, including the
/// `entryId` anchor `message_with_entry_id` adds for user/assistant turns
/// (`,`, quoted key, colon, quoted id ≈ 13 + id length).
fn message_serialized_len(line: &SessionLine) -> usize {
    let Some(message) = line.entry.get("message") else {
        return 0;
    };
    let mut length = serialized_len(message);
    let role = message.get("role").and_then(serde_json::Value::as_str);
    if role == Some("user") || role == Some("assistant") {
        length += 13 + line.id.len();
    }
    length
}

/// Shrink one oversized message to an explicit preview that fits the
/// budget: image data is dropped to a text placeholder, long strings are
/// truncated with a visible marker. Roles, entryId, and small fields
/// survive so the row still anchors and renders honestly.
fn shrink_message_to_budget(message: serde_json::Value) -> serde_json::Value {
    if serialized_len(&message) <= SESSION_MESSAGES_BYTES_BUDGET {
        return message;
    }
    for cap in [64 * 1024usize, 8192, 1024, 256] {
        let candidate = preview_value(&message, cap);
        if serialized_len(&candidate) <= SESSION_MESSAGES_BYTES_BUDGET {
            return candidate;
        }
    }
    minimal_preview_message(&message)
}

fn preview_value(value: &serde_json::Value, cap: usize) -> serde_json::Value {
    match value {
        serde_json::Value::String(text) if text.len() > cap => serde_json::Value::String(format!(
            "{}...[preview truncated]",
            text.chars().take(cap).collect::<String>()
        )),
        serde_json::Value::String(text) => serde_json::Value::String(text.clone()),
        serde_json::Value::Array(items) => {
            serde_json::Value::Array(items.iter().map(|item| preview_value(item, cap)).collect())
        }
        serde_json::Value::Object(map) => {
            let is_image = map.get("type").and_then(serde_json::Value::as_str) == Some("image");
            let data_too_large = map
                .get("data")
                .and_then(serde_json::Value::as_str)
                .is_some_and(|data| data.len() > cap);
            if is_image && data_too_large {
                return serde_json::json!({
                    "type": "text",
                    "text": "[image omitted in preview: original data too large to send]"
                });
            }
            let mut out = serde_json::Map::new();
            for (key, item) in map {
                if key == "data" && item.as_str().is_some_and(|data| data.len() > cap) {
                    out.insert(key.clone(), serde_json::Value::String(String::new()));
                    out.insert(
                        "previewTruncated".to_string(),
                        serde_json::Value::Bool(true),
                    );
                    continue;
                }
                out.insert(key.clone(), preview_value(item, cap));
            }
            serde_json::Value::Object(out)
        }
        other => other.clone(),
    }
}

fn minimal_preview_message(message: &serde_json::Value) -> serde_json::Value {
    let Some(object) = message.as_object() else {
        return serde_json::Value::String(
            "[preview: message too large to send in full]".to_string(),
        );
    };
    let mut out = serde_json::Map::new();
    for (key, value) in object {
        if key != "content" && serialized_len(value) <= 1024 {
            out.insert(key.clone(), value.clone());
        }
    }
    if let Some(content) = object.get("content") {
        let placeholder = if content.is_array() {
            serde_json::json!([{"type": "text", "text": "[preview: message too large to send in full]"}])
        } else {
            serde_json::Value::String("[preview: message too large to send in full]".to_string())
        };
        out.insert("content".to_string(), placeholder);
    }
    serde_json::Value::Object(out)
}

/// Length of the serialized JSON array holding entries of the given sizes:
/// brackets plus one separator per additional entry.
fn serialized_entries_len(sizes: &[usize]) -> usize {
    2 + sizes.iter().sum::<usize>() + sizes.len().saturating_sub(1)
}

/// Bounded Info snapshot over already-parsed lines. Within budget the
/// entries pass through verbatim. Over budget the leaf's reachable
/// ancestors (hidden entries included) are locked, remaining budget keeps
/// non-active entries newest-first until the first whose whole connecting
/// ancestor group does not fit (kept atomically, so no entry ever poses
/// as a root without its real parent chain), and
/// the result restores file order. If the raw chain alone busts the
/// budget, chain entries shrink to render previews; if even those do not
/// fit, this fails explicitly instead of returning a broken chain.
fn build_info_session_tree_snapshot(
    lines: &[SessionLine],
    budget: usize,
) -> Result<InfoSessionTreeSnapshot, HostDataError> {
    let sizes: Vec<usize> = lines
        .iter()
        .map(|l| entry_serialized_len(&l.entry))
        .collect();
    let leaf_id = derived_leaf_id(lines);
    if serialized_entries_len(&sizes) <= budget {
        return Ok(InfoSessionTreeSnapshot {
            entries: lines.iter().map(|l| l.entry.clone()).collect(),
            leaf_id,
            truncated: false,
        });
    }
    let mut locked = vec![false; lines.len()];
    if let Some((chain, true)) = active_chain(lines) {
        for index in chain {
            locked[index] = true;
        }
    }
    let locked_sizes: Vec<usize> = sizes
        .iter()
        .zip(&locked)
        .filter(|(_, is_locked)| **is_locked)
        .map(|(size, _)| *size)
        .collect();
    let (locked_entries, shrunk, locked_total_sizes) = if serialized_entries_len(&locked_sizes)
        <= budget
    {
        (
            lines
                .iter()
                .zip(&locked)
                .filter(|(_, is_locked)| **is_locked)
                .map(|(line, _)| line.entry.clone())
                .collect::<Vec<_>>(),
            false,
            locked_sizes,
        )
    } else {
        let minimized: Vec<serde_json::Value> = lines
            .iter()
            .zip(&locked)
            .filter(|(_, is_locked)| **is_locked)
            .map(|(line, _)| preview_entry(&line.entry))
            .collect();
        let minimized_sizes: Vec<usize> = minimized.iter().map(entry_serialized_len).collect();
        if serialized_entries_len(&minimized_sizes) > budget {
            return Err(HostDataError::Io(
                "session history ancestor chain exceeds the info snapshot budget even after preview reduction"
                    .to_string(),
            ));
        }
        (minimized, true, minimized_sizes)
    };
    let mut kept = vec![false; lines.len()];
    let mut current_len = serialized_entries_len(&locked_total_sizes);
    let mut current_count = locked_entries.len();
    // F5: a non-active candidate is billed together with every ancestor
    // not yet kept that connects it back to the locked chain (hidden
    // entries included, separators counted). The group is kept atomically
    // or not at all — a candidate whose connecting path does not fit must
    // never pose as a root-level fake branch in the projection.
    let id_to_idx: std::collections::HashMap<&str, usize> = lines
        .iter()
        .enumerate()
        .map(|(i, line)| (line.id.as_str(), i))
        .collect();
    for index in (0..lines.len()).rev() {
        if locked[index] || kept[index] {
            continue;
        }
        let mut group = vec![index];
        let mut seen = std::collections::HashSet::from([index]);
        let mut cursor = index;
        while let Some(parent_id) = lines[cursor].parent_id.as_deref() {
            let Some(&parent_idx) = id_to_idx.get(parent_id) else {
                break; // parent absent from the file: a true orphan stands alone
            };
            if locked[parent_idx] || kept[parent_idx] || !seen.insert(parent_idx) {
                break;
            }
            group.push(parent_idx);
            cursor = parent_idx;
        }
        let group_sum: usize = group.iter().map(|&i| sizes[i]).sum();
        let extra = group_sum
            + if current_count > 0 {
                group.len()
            } else {
                group.len() - 1
            };
        if current_len + extra > budget {
            break;
        }
        current_len += extra;
        current_count += group.len();
        for i in group {
            kept[i] = true;
        }
    }
    let mut locked_iter = locked_entries.into_iter();
    let entries: Vec<serde_json::Value> = lines
        .iter()
        .enumerate()
        .filter_map(|(index, line)| {
            if locked[index] {
                locked_iter.next()
            } else if kept[index] {
                Some(line.entry.clone())
            } else {
                None
            }
        })
        .collect();
    let truncated = shrunk || entries.len() < lines.len();
    Ok(InfoSessionTreeSnapshot {
        entries,
        leaf_id,
        truncated,
    })
}

/// One ancestor entry reduced to what the Info row renderer reads: tree
/// links, type, role, error state, first-line text preview, image marker.
fn preview_entry(entry: &serde_json::Value) -> serde_json::Value {
    let mut out = serde_json::Map::new();
    for key in ["id", "parentId", "type"] {
        if let Some(value) = entry.get(key) {
            out.insert(key.to_string(), value.clone());
        }
    }
    if entry.get("type").and_then(serde_json::Value::as_str) == Some("message") {
        if let Some(message) = entry.get("message") {
            let mut preview = serde_json::Map::new();
            for key in ["role", "stopReason"] {
                if let Some(value) = message.get(key) {
                    preview.insert(key.to_string(), value.clone());
                }
            }
            let text = preview_first_line(message.get("content"));
            let has_image = message
                .get("content")
                .and_then(serde_json::Value::as_array)
                .map(|blocks| {
                    blocks.iter().any(|block| {
                        block.get("type").and_then(serde_json::Value::as_str) == Some("image")
                    })
                })
                .unwrap_or(false);
            let content = if !text.is_empty() {
                serde_json::Value::String(text)
            } else if has_image {
                serde_json::json!([{"type": "image"}])
            } else {
                serde_json::json!([])
            };
            preview.insert("content".to_string(), content);
            out.insert("message".to_string(), serde_json::Value::Object(preview));
        }
    }
    serde_json::Value::Object(out)
}

/// First non-empty line of a message's text, capped at the row renderer's
/// preview width.
fn preview_first_line(content: Option<&serde_json::Value>) -> String {
    let text = match content {
        Some(serde_json::Value::String(text)) => text.clone(),
        Some(serde_json::Value::Array(blocks)) => blocks
            .iter()
            .filter(|block| block.get("type").and_then(serde_json::Value::as_str) == Some("text"))
            .filter_map(|block| block.get("text").and_then(serde_json::Value::as_str))
            .collect(),
        _ => String::new(),
    };
    for line in text.lines() {
        let trimmed = line.trim();
        if !trimmed.is_empty() {
            return trimmed.chars().take(200).collect();
        }
    }
    String::new()
}

fn message_text(content: Option<&serde_json::Value>) -> Option<String> {
    match content? {
        serde_json::Value::String(text) => Some(text.clone()),
        serde_json::Value::Array(blocks) => blocks
            .iter()
            .find(|block| block.get("type").and_then(serde_json::Value::as_str) == Some("text"))
            .and_then(|block| block.get("text"))
            .and_then(serde_json::Value::as_str)
            .map(str::to_owned),
        _ => None,
    }
}

// ─── @ mention search machinery (upstream parity + spec additions) ────────────

const MAX_MENTION_RESULTS: usize = 20;
const MAX_MENTION_VISITED: usize = 10_000;
const MAX_MENTION_COLLECTED: usize = 200;
const MAX_MENTION_DEPTH: usize = 4;
const MAX_MENTION_MILLIS: u128 = 500;

const IGNORED_MENTION_DIRS: &[&str] = &[
    ".git",
    "node_modules",
    "dist",
    "build",
    "target",
    ".next",
    ".nuxt",
    ".cache",
    "coverage",
    ".venv",
    "venv",
    "__pycache__",
];

fn is_ignored_mention_dir(name: &str) -> bool {
    IGNORED_MENTION_DIRS.contains(&name)
}

/// Parsed mention query: which root kind the user's prefix selects, the
/// remaining scope under it, and the display prefix that inserted values keep.
pub struct MentionQueryPlan {
    kind: &'static str,
    /// Declaration value mirrored by the frontend classifier (audit field).
    declared_value: String,
    /// Scope base + fuzzy remainder under the resolved root ("" allowed).
    scope: String,
    /// Inserted tokens keep this prefix ("../", "~/", "/", "C:/", "//s/share/",
    /// or "./" for the explicit-dot workspace form).
    display_prefix: String,
    /// None = the registered workspace root (no separate path to resolve).
    resolved_root: Option<PathBuf>,
}

impl MentionQueryPlan {
    /// The wire declaration both sides must agree on (contract D).
    pub fn declaration(&self) -> (&'static str, &str) {
        (self.kind, self.declared_value.as_str())
    }

    /// Resolve the search root to a canonical directory, probing wide roots
    /// with a bounded timeout so dead drives/UNC shares fail fast. Returns
    /// Ok(None) for the workspace kind — its root is the registered one.
    fn resolve_search_root(&self) -> Result<Option<PathBuf>, HostDataError> {
        let Some(path) = self.resolved_root.as_ref() else {
            return Ok(None);
        };
        if self.kind == "drive" || self.kind == "unc" {
            let reachable = std::sync::mpsc::channel();
            let (tx, rx) = reachable;
            let target = path.clone();
            std::thread::spawn(move || {
                let ok = std::fs::metadata(&target)
                    .map(|meta| meta.is_dir())
                    .unwrap_or(false);
                let _ = tx.send(ok);
            });
            return match rx.recv_timeout(std::time::Duration::from_secs(2)) {
                Ok(true) => path
                    .canonicalize()
                    .map(Some)
                    .map_err(|error| HostDataError::MentionRootUnavailable(error.to_string())),
                Ok(false) => Err(HostDataError::MentionRootUnavailable(
                    "search root is not a reachable directory".into(),
                )),
                Err(_) => Err(HostDataError::MentionRootUnavailable(
                    "search root probe timed out".into(),
                )),
            };
        }
        path.canonicalize()
            .map(Some)
            .map_err(|error| HostDataError::MentionRootUnavailable(error.to_string()))
    }
}

/// Pure classification of the normalized mention body (no filesystem access):
/// selects the search root kind, strips its prefix, and guards mid-word
/// traversal. Mirrored by the frontend `classifyMentionRoot` — the wire
/// declaration must match this exactly.
fn classify_mention_body(
    normalized: &str,
    workspace_root: &Path,
) -> Result<MentionQueryPlan, HostDataError> {
    classify_mention_body_for_platform(normalized, workspace_root, cfg!(target_os = "windows"))
}

/// Windows drive prefix (`C:/…` / `c:/…`), mirroring the frontend
/// `classifyMentionRoot` drive branch: the letter is upper-cased for the wire
/// declaration, so both letter cases name the same root. Returns the letter and
/// the scope after `X:/` (empty for a bare `C:`).
///
/// Platform-independent on purpose: the branch it serves is Windows-only, but a
/// `#[cfg(windows)]` call site is invisible to a macOS `cargo check`, which is
/// how this function shipped undefined and broke the Windows build.
fn drive_prefix(normalized: &str) -> Option<(String, &str)> {
    let mut chars = normalized.chars();
    let letter = chars.next()?;
    if !letter.is_ascii_alphabetic() || chars.next() != Some(':') {
        return None;
    }
    let rest = normalized.get(2..)?;
    let scope = match rest.strip_prefix('/') {
        Some(scope) => scope,
        None if rest.is_empty() => "",
        None => return None,
    };
    Some((letter.to_ascii_uppercase().to_string(), scope))
}

/// `classify_mention_body` with the platform as a runtime value, so both the
/// Windows and the POSIX branches compile and run under test on any host.
fn classify_mention_body_for_platform(
    normalized: &str,
    workspace_root: &Path,
    windows: bool,
) -> Result<MentionQueryPlan, HostDataError> {
    // Home: `~` or `~/…` — expanded by the host only, never the browser.
    if normalized == "~" || normalized.starts_with("~/") {
        let scope = normalized.strip_prefix("~/").unwrap_or("").to_string();
        if scope.split('/').any(|part| part == "..") {
            return Err(HostDataError::InvalidMentionQuery);
        }
        let home = std::env::var_os("HOME")
            .or_else(|| std::env::var_os("USERPROFILE"))
            .map(PathBuf::from)
            .ok_or_else(|| {
                HostDataError::MentionRootUnavailable("home directory unavailable".into())
            })?;
        return Ok(MentionQueryPlan {
            kind: "home",
            declared_value: "~".into(),
            scope,
            display_prefix: "~/".into(),
            resolved_root: Some(home),
        });
    }
    // Windows named drive: `C:/…` (bare `@/` stays illegal on Windows — no
    // single filesystem root). POSIX falls through to the absolute branch.
    if windows {
        if let Some((letter, scope)) = drive_prefix(normalized) {
            if scope.split('/').any(|part| part == "..") {
                return Err(HostDataError::InvalidMentionQuery);
            }
            let root = format!("{letter}:/");
            return Ok(MentionQueryPlan {
                kind: "drive",
                declared_value: root.clone(),
                scope: scope.to_string(),
                display_prefix: root.clone(),
                resolved_root: Some(PathBuf::from(root)),
            });
        }
    }
    if windows && normalized.starts_with('/') {
        // UNC `//server/share/…` is the only legal `@/` form on Windows.
        if let Some(rest) = normalized.strip_prefix("//") {
            let mut parts = rest.splitn(3, '/');
            let server = parts.next().unwrap_or_default();
            let share = parts.next().unwrap_or_default();
            let scope = parts.next().unwrap_or_default();
            if scope.split('/').any(|part| part == "..") {
                return Err(HostDataError::InvalidMentionQuery);
            }
            if server.is_empty() || share.is_empty() {
                return Err(HostDataError::InvalidMentionQuery);
            }
            let root = format!("//{server}/{share}");
            return Ok(MentionQueryPlan {
                kind: "unc",
                declared_value: root.clone(),
                scope: scope.to_string(),
                display_prefix: format!("{root}/"),
                resolved_root: Some(PathBuf::from(root)),
            });
        }
        return Err(HostDataError::InvalidMentionQuery);
    }
    // POSIX absolute: `@/…` searches from the filesystem root.
    if !windows {
        if let Some(scope) = normalized.strip_prefix('/') {
            if scope.split('/').any(|part| part == "..") {
                return Err(HostDataError::InvalidMentionQuery);
            }
            return Ok(MentionQueryPlan {
                kind: "absolute",
                declared_value: "/".into(),
                scope: scope.to_string(),
                display_prefix: "/".into(),
                resolved_root: Some(PathBuf::from("/")),
            });
        }
    }
    // Parent chain: one leading `../` per level (multi-level allowed; the
    // climb floors at the filesystem/drive root). Mid-word `..` stays illegal.
    let mut levels = 0usize;
    let mut rest = normalized;
    while let Some(tail) = rest.strip_prefix("../") {
        levels += 1;
        rest = tail;
    }
    if rest == ".." {
        levels += 1;
        rest = "";
    }
    if levels > 0 {
        if rest.split('/').any(|part| part == "..") {
            return Err(HostDataError::InvalidMentionQuery);
        }
        // The registered root may still carry the verbatim \\?\ prefix; the
        // climb must emit a plain path the fs APIs accept (verbatim paths
        // reject `..` and forward slashes).
        let workspace_str =
            crate::pi_launch::strip_verbatim_prefix(&workspace_root.to_string_lossy())
                .replace('\\', "/");
        let mut components: Vec<&str> =
            workspace_str.split('/').filter(|c| !c.is_empty()).collect();
        let floor = if windows { 1 } else { 0 };
        while components.len() > floor && levels > 0 {
            components.pop();
            levels -= 1;
        }
        let mut climbed = String::new();
        if windows && components.first().is_some_and(|drive| drive.ends_with(':')) {
            // A drive-letter first component (C:) must not gain a leading
            // slash: "/C:/Users/..." is not valid Windows path syntax. The
            // drive is the floor here (windows floor = 1 component), so this
            // covers the drive-root case too.
            climbed.push_str(components[0]);
            if components.len() == 1 {
                climbed.push('/');
            }
            for component in &components[1..] {
                climbed.push('/');
                climbed.push_str(component);
            }
        } else {
            for component in &components {
                climbed.push('/');
                climbed.push_str(component);
            }
        }
        if climbed.is_empty() {
            climbed = if windows {
                // Single remaining component = the drive root itself.
                format!("/{}", components.first().copied().unwrap_or_default())
            } else {
                "/".to_string()
            };
        }
        let mut display_prefix = String::new();
        for _ in 0..count_parent_levels(normalized) {
            display_prefix.push_str("../");
        }
        return Ok(MentionQueryPlan {
            kind: "absolute",
            declared_value: climbed.clone(),
            scope: rest.to_string(),
            display_prefix,
            resolved_root: Some(PathBuf::from(climbed)),
        });
    }
    // Workspace form, optionally with an explicit `./` prefix.
    let (scope, display_prefix) = if let Some(rest) = normalized.strip_prefix("./") {
        (rest.to_string(), "./".to_string())
    } else {
        (normalized.to_string(), String::new())
    };
    if scope.split('/').any(|part| part == "..") {
        return Err(HostDataError::InvalidMentionQuery);
    }
    Ok(MentionQueryPlan {
        kind: "workspace",
        declared_value: String::new(),
        scope,
        display_prefix,
        resolved_root: None,
    })
}

/// Number of leading `../` segments in the normalized body (display prefix).
fn count_parent_levels(normalized: &str) -> usize {
    let mut count = 0usize;
    let mut rest = normalized;
    while let Some(tail) = rest.strip_prefix("../") {
        count += 1;
        rest = tail;
    }
    if rest == ".." {
        count += 1;
    }
    count
}

struct FileMentionWalk<'a> {
    root: &'a Path,
    fuzzy: String,
    is_quoted: bool,
    started: std::time::Instant,
    visited: usize,
    collected: Vec<(u16, FileMentionCandidate)>,
    truncated: bool,
}

impl<'a> FileMentionWalk<'a> {
    fn new(root: &'a Path, fuzzy: String, is_quoted: bool) -> Self {
        Self {
            root,
            fuzzy,
            is_quoted,
            started: std::time::Instant::now(),
            visited: 0,
            collected: Vec::new(),
            truncated: false,
        }
    }

    fn budget_hit(&self) -> bool {
        self.visited >= MAX_MENTION_VISITED
            || self.collected.len() >= MAX_MENTION_COLLECTED
            || self.started.elapsed().as_millis() >= MAX_MENTION_MILLIS
    }

    fn collect(
        &mut self,
        dir: &Path,
        display_base: &str,
        depth: usize,
    ) -> Result<(), HostDataError> {
        if self.budget_hit() {
            self.truncated = true;
            return Ok(());
        }
        // Wide roots routinely contain unreadable directories (`@/` from the
        // filesystem root, protected system dirs); skip them instead of
        // aborting the whole search. Workspace-relative walks are unaffected.
        let Ok(entries) = std::fs::read_dir(dir) else {
            return Ok(());
        };
        for entry in entries.filter_map(Result::ok) {
            if self.budget_hit() {
                self.truncated = true;
                return Ok(());
            }
            self.visited += 1;
            let name = entry.file_name().to_string_lossy().into_owned();
            let Ok(file_type) = entry.file_type() else {
                continue;
            };
            let is_directory = file_type.is_dir();
            if !is_directory && !file_type.is_file() {
                continue;
            }
            // Spec contract C: hidden entries (dot-prefixed) are skipped in
            // addition to the upstream IGNORED directory table.
            if name.starts_with('.') {
                continue;
            }
            if is_directory && is_ignored_mention_dir(&name) {
                continue;
            }
            let display_path = format!("{display_base}{name}");
            let score = score_mention(&display_path, &name, &self.fuzzy, is_directory);
            if score > 0 {
                self.collected.push((
                    score,
                    build_file_mention_candidate(
                        &display_path,
                        is_directory,
                        is_quoted_display(self.is_quoted, &display_path),
                    ),
                ));
            }
            if is_directory && depth < MAX_MENTION_DEPTH {
                let path = entry.path();
                if path.starts_with(self.root) {
                    self.collect(&path, &format!("{display_path}/"), depth + 1)?;
                }
            }
        }
        Ok(())
    }
}

fn score_mention(display_path: &str, name: &str, fuzzy: &str, is_directory: bool) -> u16 {
    let base = if fuzzy.is_empty() {
        if is_directory {
            11
        } else {
            1
        }
    } else {
        let name = name.to_lowercase();
        if name == fuzzy {
            100
        } else if name.starts_with(fuzzy) {
            80
        } else if name.contains(fuzzy) {
            50
        } else if display_path.to_lowercase().contains(fuzzy) {
            30
        } else {
            0
        }
    };
    if base > 0 && is_directory {
        base + 10
    } else {
        base
    }
}

fn is_quoted_display(was_quoted: bool, display_path: &str) -> bool {
    was_quoted || display_path.contains(' ')
}

fn build_file_mention_candidate(
    display_path: &str,
    is_directory: bool,
    needs_quotes: bool,
) -> FileMentionCandidate {
    let value_path = if is_directory {
        format!("{display_path}/")
    } else {
        display_path.to_owned()
    };
    let value = if needs_quotes {
        format!("@\"{value_path}\"")
    } else {
        format!("@{value_path}")
    };
    let label = Path::new(display_path)
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or(display_path);
    FileMentionCandidate {
        value,
        label: format!("{label}{}", if is_directory { "/" } else { "" }),
        description: display_path.to_owned(),
        is_directory,
    }
}

/// Resolve a listing target under `root`, keeping "unreachable right now"
/// distinguishable from "this path is wrong".
///
/// `safe_join` collapses every canonicalize failure into `Io`, which is fine
/// for a one-shot read but wrong for a tree: an ejected volume or a dropped
/// network share must not read to the WebView as "the user deleted this
/// directory", because the frontend invalidates its cache on a real deletion
/// and keeps it on a transient one.
fn resolve_for_listing(root: &Path, relative_path: &str) -> Result<PathBuf, HostDataError> {
    let relative = Path::new(relative_path);
    if relative.is_absolute()
        || relative
            .components()
            .any(|component| !matches!(component, Component::Normal(_) | Component::CurDir))
    {
        return Err(HostDataError::InvalidRelativePath);
    }
    let root = root.canonicalize().map_err(classify_listing_io)?;
    let joined = root
        .join(relative)
        .canonicalize()
        .map_err(classify_listing_io)?;
    if !joined.starts_with(&root) {
        return Err(HostDataError::OutsideWorkspace);
    }
    Ok(joined)
}

/// Transient-vs-permanent split for listing I/O. The errno set covers the
/// network-filesystem answers (`ESTALE`, `ENOTCONN`, `EIO`, host-down); the
/// `ErrorKind` arms cover everything the portable layer already names.
fn classify_listing_io(error: std::io::Error) -> HostDataError {
    let transient = match error.kind() {
        std::io::ErrorKind::NotFound
        | std::io::ErrorKind::NotConnected
        | std::io::ErrorKind::TimedOut
        | std::io::ErrorKind::ConnectionAborted
        | std::io::ErrorKind::ConnectionReset => true,
        _ => is_transient_listing_errno(&error),
    };
    if transient {
        HostDataError::TemporarilyUnavailable
    } else {
        HostDataError::Io(error.to_string())
    }
}

/// Unix-only: Windows reports these conditions through `ErrorKind`.
#[cfg(unix)]
fn is_transient_listing_errno(error: &std::io::Error) -> bool {
    matches!(
        error.raw_os_error(),
        Some(libc::ESTALE)
            | Some(libc::EIO)
            | Some(libc::ENXIO)
            | Some(libc::ENOTCONN)
            | Some(libc::EHOSTDOWN)
            | Some(libc::EHOSTUNREACH)
            | Some(libc::ETIMEDOUT)
    )
}

#[cfg(not(unix))]
fn is_transient_listing_errno(_error: &std::io::Error) -> bool {
    false
}

fn safe_join(root: &Path, relative_path: &str) -> Result<PathBuf, HostDataError> {
    let relative = Path::new(relative_path);
    if relative.is_absolute()
        || relative
            .components()
            .any(|component| !matches!(component, Component::Normal(_) | Component::CurDir))
    {
        return Err(HostDataError::InvalidRelativePath);
    }
    let joined = root.join(relative);
    let canonical = joined
        .canonicalize()
        .map_err(|error| HostDataError::Io(error.to_string()))?;
    if !canonical.starts_with(root) {
        return Err(HostDataError::OutsideWorkspace);
    }
    Ok(canonical)
}

#[cfg(test)]
mod tests {
    /// Tuple view of the owned-directory read, for the pre-existing
    /// assertions.
    fn bucket_parts(
        data: &HostDataPlane,
        workspace_id: &str,
        count_only: bool,
    ) -> (Option<String>, Vec<serde_json::Value>, Option<usize>) {
        data.read_workspace_session_bucket(workspace_id, count_only)
            .expect("owned-directory read")
    }

    use super::{
        build_info_session_tree_snapshot, classify_mention_body_for_platform,
        should_project_sidebar_file, FileKind, HostDataError, HostDataPlane, SessionLine,
        SidebarFileClassification, SESSION_MESSAGES_BYTES_BUDGET, SESSION_TREE_INFO_BYTES_BUDGET,
    };
    use crate::metadata_store::MetadataStore;
    use std::fs;
    use std::io::Write;
    use std::path::Path;
    use std::sync::{Arc, Mutex};
    use std::time::{SystemTime, UNIX_EPOCH};

    fn subagent_marker() -> String {
        r#"{"type":"custom","customType":"pi-subagents_launch_metadata","data":{"version":1,"name":"worker","sessionMode":"lineage-only"}}"#.to_owned()
    }

    fn session_fixture(id: &str, cwd: &str, parent_session: Option<&str>, message: &str) -> String {
        let mut header = serde_json::json!({
            "type": "session",
            "id": id,
            "timestamp": "2026-09-12T00:00:00.000Z",
            "cwd": cwd,
        });
        if let Some(parent_session) = parent_session {
            header["parentSession"] = serde_json::Value::String(parent_session.to_owned());
        }
        [
            header,
            serde_json::json!({ "type": "session_info", "name": id }),
            serde_json::json!({
                "type": "message",
                "message": { "role": "user", "content": message },
            }),
        ]
        .into_iter()
        .map(|entry| entry.to_string())
        .collect::<Vec<_>>()
        .join("\n")
            + "\n"
    }

    fn write_session_fixture(bucket: &std::path::Path, filename: &str, content: impl AsRef<[u8]>) {
        fs::write(bucket.join(filename), content).unwrap();
    }

    fn test_data(workspace: &std::path::Path) -> (HostDataPlane, String) {
        let db = std::env::temp_dir().join(format!("picot-host-data-db-{}", uuid::Uuid::new_v4()));
        let store = Arc::new(Mutex::new(MetadataStore::open(&db).unwrap()));
        let (row, _) = store.lock().unwrap().add_workspace(workspace).unwrap();
        store
            .lock()
            .unwrap()
            .set_workspace_session_bucket_from_pi(&row.workspace_id, "--test-bucket--")
            .unwrap();
        (HostDataPlane::new(store), row.workspace_id)
    }

    #[test]
    fn file_mentions_bare_query_lists_workspace_root_first_level() {
        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let temp = std::env::temp_dir().join(format!("picot-host-mention-bare-{nonce}"));
        let workspace = temp.join("workspace");
        fs::create_dir_all(workspace.join("src")).unwrap();
        fs::write(workspace.join("package.json"), "{}").unwrap();
        fs::write(workspace.join("README.md"), "x").unwrap();
        fs::write(workspace.join(".hidden"), "x").unwrap();
        let (data, workspace_id) = test_data(&workspace);

        // Bare `@` must list files immediately (pi TUI affordance): the root's
        // first level, dot entries skipped, deterministic name order. Values
        // are RELATIVE candidates now (value/label/description, not FileEntry).
        let result = data.search_file_mentions(&workspace_id, "@", None).unwrap();
        let labels: Vec<String> = result.items.iter().map(|item| item.label.clone()).collect();
        assert!(
            labels.contains(&"package.json".to_string()),
            "got {labels:?}"
        );
        assert!(labels.contains(&"README.md".to_string()), "got {labels:?}");
        assert!(labels.contains(&"src/".to_string()), "got {labels:?}");
        assert!(!labels.iter().any(|label| label.starts_with('.')));
        let src = result
            .items
            .iter()
            .find(|item| item.label == "src/")
            .unwrap();
        assert!(src.is_directory);
        assert_eq!(src.value, "@src/");
        assert!(!result.truncated);

        fs::remove_dir_all(temp).unwrap();
    }

    #[test]
    fn file_mentions_upstream_alignment_relative_scope_and_guards() {
        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let temp = std::env::temp_dir().join(format!("picot-host-mention-align-{nonce}"));
        let workspace = temp.join("workspace");
        fs::create_dir_all(workspace.join("src/deep")).unwrap();
        fs::write(workspace.join("package.json"), "{}").unwrap();
        fs::write(workspace.join("src/note.md"), "x").unwrap();
        fs::write(workspace.join("src/my file.txt"), "x").unwrap();
        fs::write(workspace.join(".env"), "x").unwrap();
        fs::create_dir_all(workspace.join("node_modules/pkg")).unwrap();
        fs::write(workspace.join("node_modules/pkg/index.js"), "x").unwrap();
        let (data, workspace_id) = test_data(&workspace);

        // Guards (upstream parity): no @ prefix, absolute prefix, traversal,
        // and NUL are invalid mention queries.
        assert!(matches!(
            data.search_file_mentions(&workspace_id, "pack", None),
            Err(HostDataError::InvalidMentionQuery)
        ));
        assert!(matches!(
            data.search_file_mentions(&workspace_id, "@/etc/passwd/../../x", None),
            Err(HostDataError::InvalidMentionQuery)
        ));
        assert!(matches!(
            data.search_file_mentions(&workspace_id, "@a/../b", None),
            Err(HostDataError::InvalidMentionQuery)
        ));
        assert!(matches!(
            data.search_file_mentions(&workspace_id, "@a\u{0}b", None),
            Err(HostDataError::InvalidMentionQuery)
        ));

        // Fuzzy name match yields a RELATIVE value; the description is the
        // visible (workspace-relative) form.
        let result = data
            .search_file_mentions(&workspace_id, "@pack", None)
            .unwrap();
        assert_eq!(result.items.len(), 1);
        assert_eq!(result.items[0].value, "@package.json");
        assert_eq!(result.items[0].description, "package.json");
        assert!(!result.items[0].is_directory);

        // Scope split: "@src/no" only walks src/, yielding src-prefixed paths.
        let result = data
            .search_file_mentions(&workspace_id, "@src/no", None)
            .unwrap();
        assert_eq!(result.items.len(), 1);
        assert_eq!(result.items[0].value, "@src/note.md");
        assert_eq!(result.items[0].description, "src/note.md");

        // Space in path (found via scoped search) quotes the inserted token.
        let result = data
            .search_file_mentions(&workspace_id, "@src/my fi", None)
            .unwrap();
        assert_eq!(result.items.len(), 1);
        assert_eq!(result.items[0].value, "@\"src/my file.txt\"");
        assert_eq!(result.items[0].description, "src/my file.txt");

        // Unterminated opening quote is tolerated mid-typing (upstream).
        let result = data
            .search_file_mentions(&workspace_id, "@\"src/my fi", None)
            .unwrap();
        assert_eq!(result.items.len(), 1);

        // Hidden entries and IGNORED directories never surface.
        let result = data
            .search_file_mentions(&workspace_id, "@env", None)
            .unwrap();
        assert!(result.items.is_empty());
        let result = data
            .search_file_mentions(&workspace_id, "@index", None)
            .unwrap();
        assert!(result.items.is_empty(), "node_modules must be skipped");

        fs::remove_dir_all(temp).unwrap();
    }

    /// The Windows branches used to be `#[cfg(target_os = "windows")]`-only, so
    /// a macOS `cargo check` never compiled them — which is how a call to the
    /// undefined `drive_prefix` shipped and broke the Windows build. These run
    /// the Windows logic on any host.
    #[test]
    fn mention_parent_traversal_reaches_windows_drive_root() {
        let workspace = Path::new("C:/work/project");
        let plan = classify_mention_body_for_platform("../../foo", workspace, true).unwrap();
        assert_eq!(plan.declaration(), ("absolute", "C:/"));
        assert_eq!(plan.scope, "foo");
        assert_eq!(plan.resolved_root.as_deref(), Some(Path::new("C:/")));
    }

    #[test]
    fn mention_drive_form_mirrors_the_frontend_declaration() {
        let workspace = Path::new("/workspace");
        // Lowercase input must declare an upper-cased letter, exactly like
        // `body[0].toUpperCase()` on the browser side; otherwise every `@c:/x`
        // declaration mismatches and the query is rejected.
        let plan = classify_mention_body_for_platform("c:/Users/dev/src", workspace, true).unwrap();
        assert_eq!(plan.declaration(), ("drive", "C:/"));
        assert_eq!(plan.scope, "Users/dev/src");
        assert_eq!(plan.display_prefix, "C:/");

        // `C:` alone is the drive root with an empty scope.
        let plan = classify_mention_body_for_platform("C:", workspace, true).unwrap();
        assert_eq!(plan.declaration(), ("drive", "C:/"));
        assert_eq!(plan.scope, "");

        assert!(matches!(
            classify_mention_body_for_platform("c:/a/../b", workspace, true),
            Err(HostDataError::InvalidMentionQuery)
        ));

        // POSIX must keep `c:/x` workspace-relative — the drive form is
        // Windows-only, mirroring the frontend's `windows` test.
        let plan = classify_mention_body_for_platform("c:/x", workspace, false).unwrap();
        assert_eq!(plan.declaration(), ("workspace", ""));
        assert_eq!(plan.scope, "c:/x");
    }

    #[test]
    fn mention_windows_root_forms_differ_from_posix() {
        let workspace = Path::new("/workspace");
        // Windows has no single filesystem root: bare `@/etc` is illegal, UNC
        // is the only legal `@/` form.
        assert!(matches!(
            classify_mention_body_for_platform("/etc", workspace, true),
            Err(HostDataError::InvalidMentionQuery)
        ));
        let plan =
            classify_mention_body_for_platform("//server/share/dir", workspace, true).unwrap();
        assert_eq!(plan.declaration(), ("unc", "//server/share"));
        assert_eq!(plan.scope, "dir");

        // POSIX `@/etc` searches the filesystem root.
        let plan = classify_mention_body_for_platform("/etc", workspace, false).unwrap();
        assert_eq!(plan.declaration(), ("absolute", "/"));
        assert_eq!(plan.scope, "etc");
    }

    #[test]
    fn file_mentions_wide_roots_parent_absolute_and_declaration() {
        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let temp = std::env::temp_dir().join(format!("picot-host-mention-wide-{nonce}"));
        let workspace = temp.join("workspace");
        fs::create_dir_all(workspace.join("src")).unwrap();
        fs::write(workspace.join("inside.ts"), "x").unwrap();
        fs::write(temp.join("outside.ts"), "x").unwrap();
        let (data, workspace_id) = test_data(&workspace);

        // `@../out` searches the workspace PARENT; the inserted token keeps
        // the ../ display prefix.
        let result = data
            .search_file_mentions(&workspace_id, "@../out", None)
            .unwrap();
        assert_eq!(result.items.len(), 1, "got {:?}", result.items);
        assert_eq!(result.items[0].value, "@../outside.ts");
        assert_eq!(result.items[0].description, "../outside.ts");

        // Declaration must mirror the host's own parse (contract D): a
        // mismatched value is rejected, the matching one passes.
        assert!(matches!(
            data.search_file_mentions(&workspace_id, "@../out", Some(("absolute", "/nope"))),
            Err(HostDataError::InvalidMentionQuery)
        ));
        // Declaration mirrors the host parse: climb from the CANONICAL
        // registered root (macOS: /var → /private/var), forward slashes;
        // the host strips the Windows verbatim prefix when resolving roots.
        let canonical_workspace = crate::pi_launch::strip_verbatim_prefix(
            &workspace.canonicalize().unwrap().to_string_lossy(),
        )
        .replace('\\', "/");
        let parent_declared = canonical_workspace
            .rsplit_once('/')
            .map(|(parent, _)| parent.to_string())
            .unwrap_or_else(|| "/".to_string());
        assert!(data
            .search_file_mentions(
                &workspace_id,
                "@../out",
                Some(("absolute", parent_declared.as_str()))
            )
            .is_ok());

        // A missing declaration is fine for direct calls (host_server
        // enforces presence), but POSIX `@/` now resolves the fs root and
        // mid-word traversal inside the scope stays illegal.
        #[cfg(not(target_os = "windows"))]
        {
            let result = data
                .search_file_mentions(&workspace_id, "@/etc/host", None)
                .unwrap();
            assert!(
                result.items.iter().any(|item| item.value.contains("hosts")),
                "got {:?}",
                result.items
            );
        }

        // `@../..` multi-level is legal; mid-word `..` after the prefix is not.
        assert!(data
            .search_file_mentions(&workspace_id, "@../../x", None)
            .is_ok());
        assert!(matches!(
            data.search_file_mentions(&workspace_id, "@../ok/../bad", None),
            Err(HostDataError::InvalidMentionQuery)
        ));

        fs::remove_dir_all(temp).unwrap();
    }

    /// A session whose active chain exceeds the reply budget must still
    /// answer: the newest turns survive and the cut is reported, so the
    /// caller can prefer the runtime snapshot instead of painting a
    /// mid-conversation transcript as the whole session (the 16 MiB outbound
    /// frame failure this replaced).
    #[test]
    fn read_session_messages_bounded_truncates_to_the_newest_turns() {
        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let temp = std::env::temp_dir().join(format!("picot-host-msgs-big-{nonce}"));
        let workspace = temp.join("workspace");
        fs::create_dir_all(&workspace).unwrap();
        let (data, workspace_id) = test_data(&workspace);
        let data = data.with_session_root(temp.join("sessions"));
        let bucket_dir = data
            .session_bucket_for_workspace(&workspace_id)
            .expect("persisted session bucket");
        fs::create_dir_all(&bucket_dir).unwrap();
        let cwd = serde_json::to_string(&workspace.to_string_lossy()).unwrap();
        // Each message carries a payload bigger than the budget on its own.
        let filler = "x".repeat(SESSION_MESSAGES_BYTES_BUDGET);
        let mut lines: Vec<String> = vec![
            format!("{{\"type\":\"session\",\"id\":\"session-big\",\"timestamp\":\"2026-01-01\",\"cwd\":{cwd}}}"),
        ];
        // A real chain: each turn parents the previous one, so
        // active_chain walks all four.
        for index in 0..4 {
            let parent = if index == 0 {
                "null".to_string()
            } else {
                format!("\"m{}\"", index - 1)
            };
            lines.push(format!(
                "{{\"type\":\"message\",\"id\":\"m{index}\",\"parentId\":{parent},\"message\":{{\"role\":\"user\",\"content\":\"{filler}\"}}}}"
            ));
        }
        fs::write(
            bucket_dir.join("2026-01-01T00-00-00-000Z_session-big.jsonl"),
            lines.join("\n") + "\n",
        )
        .unwrap();

        let (messages, truncated) = data
            .read_session_messages_bounded(&workspace_id, "session-big", None)
            .expect("the bounded read answers");
        assert!(truncated, "the budget cut the chain");
        assert!(!messages.is_empty(), "the newest turns survive the cut");
        assert!(
            messages.len() < 4,
            "older turns were dropped, kept {}",
            messages.len()
        );
        // The kept slice is the TAIL of the chain (the newest messages).
        // The newest turn alone busts the budget, so it returns as an
        // explicit preview instead of the full filler payload.
        let last = messages.last().expect("at least one message");
        let content = last["content"].as_str().expect("preview text content");
        assert!(
            content.starts_with("xxx"),
            "preview keeps the head: {content:.80}"
        );
        assert!(
            content.contains("preview") && content.len() < filler.len(),
            "oversized turn must be a marked preview, not the full payload"
        );
        let total: usize = messages
            .iter()
            .map(|m| serde_json::to_string(m).unwrap().len())
            .sum();
        assert!(total <= SESSION_MESSAGES_BYTES_BUDGET, "payload {total}");
    }

    #[test]
    fn hint_identity_uses_first_line_not_a_full_scan() {
        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let temp = std::env::temp_dir().join(format!("picot-host-hint-first-{nonce}"));
        let workspace = temp.join("workspace");
        fs::create_dir_all(&workspace).unwrap();
        let (data, workspace_id) = test_data(&workspace);
        let data = data.with_session_root(temp.join("sessions"));
        let bucket_dir = data
            .session_bucket_for_workspace(&workspace_id)
            .expect("persisted session bucket");
        fs::create_dir_all(&bucket_dir).unwrap();
        let cwd = serde_json::to_string(&workspace.to_string_lossy()).unwrap();
        // A fat second line plus a bogus later "session" header: identity
        // must come from the first line only, in first-line time.
        let filler = "x".repeat(32 * 1024 * 1024);
        let file = bucket_dir.join("2026-01-01T00-00-00-000Z_session-hint.jsonl");
        fs::write(
            &file,
            [
                format!("{{\"type\":\"session\",\"id\":\"session-hint\",\"timestamp\":\"2026-01-01\",\"cwd\":{cwd}}}"),
                format!("{{\"type\":\"message\",\"id\":\"u1\",\"parentId\":null,\"message\":{{\"role\":\"user\",\"content\":\"{filler}\"}}}}"),
                "{\"type\":\"session\",\"id\":\"impostor\",\"cwd\":\"/nowhere\"}".to_string(),
            ]
            .join("\n")
                + "\n",
        )
        .unwrap();
        let started = std::time::Instant::now();
        let resolved =
            data.session_file_path_by_path(&workspace_id, "session-hint", file.to_str().unwrap());
        assert_eq!(
            resolved.as_deref(),
            Some(file.canonicalize().unwrap().as_path())
        );
        assert!(
            started.elapsed() < std::time::Duration::from_millis(400),
            "hint identity must not scan the file: {:?}",
            started.elapsed()
        );
        fs::remove_dir_all(temp).unwrap();
    }

    #[test]
    fn oversized_newest_message_returns_preview_within_budget() {
        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let temp = std::env::temp_dir().join(format!("picot-host-msgs-preview-{nonce}"));
        let workspace = temp.join("workspace");
        fs::create_dir_all(&workspace).unwrap();
        let (data, workspace_id) = test_data(&workspace);
        let data = data.with_session_root(temp.join("sessions"));
        let bucket_dir = data
            .session_bucket_for_workspace(&workspace_id)
            .expect("persisted session bucket");
        fs::create_dir_all(&bucket_dir).unwrap();
        let cwd = serde_json::to_string(&workspace.to_string_lossy()).unwrap();
        let image = "A".repeat(20 * 1024 * 1024);
        let lines = [
            format!("{{\"type\":\"session\",\"id\":\"session-preview\",\"timestamp\":\"2026-01-01\",\"cwd\":{cwd}}}"),
            "{\"type\":\"message\",\"id\":\"u1\",\"parentId\":null,\"message\":{\"role\":\"user\",\"content\":\"look\"}}".to_string(),
            format!("{{\"type\":\"message\",\"id\":\"a1\",\"parentId\":\"u1\",\"message\":{{\"role\":\"assistant\",\"content\":[{{\"type\":\"image\",\"data\":\"{image}\",\"mimeType\":\"image/png\"}},{{\"type\":\"text\",\"text\":\"seen\"}}]}}}}"),
        ];
        fs::write(
            bucket_dir.join("2026-01-01T00-00-00-000Z_session-preview.jsonl"),
            lines.join("\n") + "\n",
        )
        .unwrap();
        let (messages, truncated) = data
            .read_session_messages_bounded(&workspace_id, "session-preview", None)
            .expect("bounded read answers");
        assert!(truncated, "shrinking the newest turn must be reported");
        let total: usize = messages
            .iter()
            .map(|m| serde_json::to_string(m).unwrap().len())
            .sum();
        assert!(
            total <= SESSION_MESSAGES_BYTES_BUDGET,
            "reply payload {total} exceeds budget"
        );
        let newest = messages.last().expect("newest turn survives");
        assert_eq!(newest["entryId"], "a1");
        let serialized = serde_json::to_string(newest).unwrap();
        assert!(
            serialized.contains("preview"),
            "oversized image must be an explicit preview: {}",
            &serialized[..serialized.len().min(300)]
        );
        // The oversized newest turn alone spends the budget, so it is the
        // only turn returned (as a preview).
        assert_eq!(messages.len(), 1);
        fs::remove_dir_all(temp).unwrap();
    }

    #[test]
    fn serialized_len_matches_actual_serialization() {
        for value in [
            serde_json::json!(null),
            serde_json::json!(true),
            serde_json::json!(-12.5e3),
            serde_json::json!("plain \"quoted\" \\ tab\t newline\n bell\u{7} snowman ☃"),
            serde_json::json!({"a": [1, "x\ny", {"b": null}], "": ""}),
            serde_json::json!([[[[["deep"]]]]]),
        ] {
            assert_eq!(
                super::serialized_len(&value),
                serde_json::to_string(&value).unwrap().len(),
                "value: {value}"
            );
        }
    }

    #[test]
    fn side_branch_oversized_image_never_enters_transcript() {
        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let temp = std::env::temp_dir().join(format!("picot-host-msgs-branch-{nonce}"));
        let workspace = temp.join("workspace");
        fs::create_dir_all(&workspace).unwrap();
        let (data, workspace_id) = test_data(&workspace);
        let data = data.with_session_root(temp.join("sessions"));
        let bucket_dir = data
            .session_bucket_for_workspace(&workspace_id)
            .expect("persisted session bucket");
        fs::create_dir_all(&bucket_dir).unwrap();
        let cwd = serde_json::to_string(&workspace.to_string_lossy()).unwrap();
        let image = "B".repeat(20 * 1024 * 1024);
        let lines = [
            format!("{{\"type\":\"session\",\"id\":\"session-branch\",\"timestamp\":\"2026-01-01\",\"cwd\":{cwd}}}"),
            "{\"type\":\"message\",\"id\":\"u1\",\"parentId\":null,\"message\":{\"role\":\"user\",\"content\":\"q\"}}".to_string(),
            "{\"type\":\"message\",\"id\":\"a1\",\"parentId\":\"u1\",\"message\":{\"role\":\"assistant\",\"content\":[{\"type\":\"text\",\"text\":\"ans\"}]}}".to_string(),
            format!("{{\"type\":\"message\",\"id\":\"side1\",\"parentId\":\"a1\",\"message\":{{\"role\":\"assistant\",\"content\":[{{\"type\":\"image\",\"data\":\"{image}\"}}]}}}}"),
            "{\"type\":\"message\",\"id\":\"u2\",\"parentId\":\"a1\",\"message\":{\"role\":\"user\",\"content\":\"next\"}}".to_string(),
        ];
        fs::write(
            bucket_dir.join("2026-01-01T00-00-00-000Z_session-branch.jsonl"),
            lines.join("\n") + "\n",
        )
        .unwrap();
        let (messages, truncated) = data
            .read_session_messages_bounded(&workspace_id, "session-branch", None)
            .expect("bounded read answers");
        assert!(!truncated);
        let serialized = serde_json::to_string(&messages).unwrap();
        assert!(
            serialized.len() < 1024 * 1024,
            "branch image leaked: {}",
            serialized.len()
        );
        assert!(!serialized.contains("side1"));
        fs::remove_dir_all(temp).unwrap();
    }

    #[test]
    fn info_tree_oversized_active_image_shrinks_to_preview() {
        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let temp = std::env::temp_dir().join(format!("picot-host-tree-preview-{nonce}"));
        let workspace = temp.join("workspace");
        fs::create_dir_all(&workspace).unwrap();
        let (data, workspace_id) = test_data(&workspace);
        let data = data.with_session_root(temp.join("sessions"));
        let bucket_dir = data
            .session_bucket_for_workspace(&workspace_id)
            .expect("persisted session bucket");
        fs::create_dir_all(&bucket_dir).unwrap();
        let cwd = serde_json::to_string(&workspace.to_string_lossy()).unwrap();
        let image = "C".repeat(20 * 1024 * 1024);
        let lines = [
            format!("{{\"type\":\"session\",\"id\":\"session-info-big\",\"timestamp\":\"2026-01-01\",\"cwd\":{cwd}}}"),
            "{\"type\":\"message\",\"id\":\"u1\",\"parentId\":null,\"message\":{\"role\":\"user\",\"content\":\"look\"}}".to_string(),
            format!("{{\"type\":\"message\",\"id\":\"tr1\",\"parentId\":\"u1\",\"message\":{{\"role\":\"toolResult\",\"content\":[{{\"type\":\"image\",\"data\":\"{image}\",\"mimeType\":\"image/png\"}}]}}}}"),
            "{\"type\":\"message\",\"id\":\"a1\",\"parentId\":\"tr1\",\"message\":{\"role\":\"assistant\",\"content\":[{\"type\":\"text\",\"text\":\"seen\"}]}}".to_string(),
        ];
        fs::write(
            bucket_dir.join("2026-01-01T00-00-00-000Z_session-info-big.jsonl"),
            lines.join("\n") + "\n",
        )
        .unwrap();
        let tree = data
            .read_session_tree_info(&workspace_id, "session-info-big", None)
            .expect("info read answers");
        assert!(tree.truncated);
        assert_eq!(tree.leaf_id.as_deref(), Some("a1"));
        let total = entries_array_len(&tree.entries);
        assert!(
            total <= SESSION_TREE_INFO_BYTES_BUDGET,
            "info payload {total} exceeds budget"
        );
        // Ancestor chain intact: every kept entry's parent is kept or absent-as-root of the locked chain start.
        let ids: Vec<&str> = entry_ids(&tree.entries);
        assert!(
            ids.contains(&"tr1") && ids.contains(&"a1"),
            "locked chain kept: {ids:?}"
        );
        fs::remove_dir_all(temp).unwrap();
    }

    /// Diagnostic probe (ignored): synthetic ~176 MiB session, times the
    /// hint check and both bounded reads. Run with `--ignored --nocapture`.
    #[test]
    #[ignore = "176 MiB synthetic perf probe; run explicitly with --ignored"]
    fn oversized_session_perf_probe() {
        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let temp = std::env::temp_dir().join(format!("picot-host-perf-{nonce}"));
        let workspace = temp.join("workspace");
        fs::create_dir_all(&workspace).unwrap();
        let (data, workspace_id) = test_data(&workspace);
        let data = data.with_session_root(temp.join("sessions"));
        let bucket_dir = data
            .session_bucket_for_workspace(&workspace_id)
            .expect("persisted session bucket");
        fs::create_dir_all(&bucket_dir).unwrap();
        let cwd = serde_json::to_string(&workspace.to_string_lossy()).unwrap();
        let image = "D".repeat(176 * 1024 * 1024);
        let lines = [
            format!("{{\"type\":\"session\",\"id\":\"session-perf\",\"timestamp\":\"2026-01-01\",\"cwd\":{cwd}}}"),
            "{\"type\":\"message\",\"id\":\"u1\",\"parentId\":null,\"message\":{\"role\":\"user\",\"content\":\"look\"}}".to_string(),
            format!("{{\"type\":\"message\",\"id\":\"tr1\",\"parentId\":\"u1\",\"message\":{{\"role\":\"toolResult\",\"content\":[{{\"type\":\"image\",\"data\":\"{image}\"}}]}}}}"),
            "{\"type\":\"message\",\"id\":\"a1\",\"parentId\":\"tr1\",\"message\":{\"role\":\"assistant\",\"content\":[{\"type\":\"text\",\"text\":\"seen\"}]}}".to_string(),
        ];
        let file = bucket_dir.join("2026-01-01T00-00-00-000Z_session-perf.jsonl");
        fs::write(&file, lines.join("\n") + "\n").unwrap();
        let t = std::time::Instant::now();
        let hint =
            data.session_file_path_by_path(&workspace_id, "session-perf", file.to_str().unwrap());
        println!(
            "[perf] hint_first_line: {:?} resolved={}",
            t.elapsed(),
            hint.is_some()
        );
        let t = std::time::Instant::now();
        let probe_lines = super::parse_session_lines(std::fs::File::open(&file).unwrap());
        println!(
            "[perf] parse_session_lines: {:?} lines={}",
            t.elapsed(),
            probe_lines.len()
        );
        let t = std::time::Instant::now();
        let big = probe_lines
            .iter()
            .map(|l| super::entry_serialized_len(&l.entry))
            .sum::<usize>();
        println!(
            "[perf] entry_serialized_len(all): {:?} total={big}",
            t.elapsed()
        );
        let t = std::time::Instant::now();
        let (messages, truncated) = data
            .read_session_messages_bounded(
                &workspace_id,
                "session-perf",
                Some(file.to_str().unwrap()),
            )
            .unwrap();
        println!(
            "[perf] bounded_messages: {:?} msgs={} truncated={} bytes={}",
            t.elapsed(),
            messages.len(),
            truncated,
            serde_json::to_string(&messages)
                .map(|s| s.len())
                .unwrap_or(0)
        );
        let t = std::time::Instant::now();
        let tree = data
            .read_session_tree_info(&workspace_id, "session-perf", Some(file.to_str().unwrap()))
            .unwrap();
        println!(
            "[perf] info_tree: {:?} entries={} truncated={} bytes={}",
            t.elapsed(),
            tree.entries.len(),
            tree.truncated,
            entries_array_len(&tree.entries)
        );
        fs::remove_dir_all(temp).unwrap();
    }

    #[test]
    fn read_session_messages_returns_active_chain_with_entry_ids() {
        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let temp = std::env::temp_dir().join(format!("picot-host-msgs-{nonce}"));
        let workspace = temp.join("workspace");
        fs::create_dir_all(&workspace).unwrap();
        let (data, workspace_id) = test_data(&workspace);
        let data = data.with_session_root(temp.join("sessions"));
        let bucket_dir = data
            .session_bucket_for_workspace(&workspace_id)
            .expect("persisted session bucket");
        fs::create_dir_all(&bucket_dir).unwrap();
        // Same branching fixture as the tree test: the file's last message
        // (a3) is the tip, so the transcript chain is u1→a1→u3→a3 — the u2
        // sibling branch is inactive and must not render in the transcript.
        let cwd = serde_json::to_string(&workspace.to_string_lossy()).unwrap();
        let lines: Vec<String> = vec![
            format!("{{\"type\":\"session\",\"id\":\"session-a\",\"timestamp\":\"2026-01-01\",\"cwd\":{cwd}}}"),
            "{\"type\":\"message\",\"id\":\"u1\",\"parentId\":null,\"message\":{\"role\":\"user\",\"content\":\"q1\"}}".into(),
            "{\"type\":\"message\",\"id\":\"tr1\",\"parentId\":\"u1\",\"message\":{\"role\":\"toolResult\",\"content\":[]}}".into(),
            "{\"type\":\"compaction\",\"id\":\"c1\",\"parentId\":\"tr1\"}".into(),
            "{\"type\":\"message\",\"id\":\"a1\",\"parentId\":\"c1\",\"message\":{\"role\":\"assistant\",\"content\":[{\"type\":\"text\",\"text\":\"ans\"}]}}".into(),
            "{\"type\":\"message\",\"id\":\"u2\",\"parentId\":\"a1\",\"message\":{\"role\":\"user\",\"content\":\"other branch\"}}".into(),
            "{\"type\":\"message\",\"id\":\"u3\",\"parentId\":\"a1\",\"message\":{\"role\":\"user\",\"content\":\"side\"}}".into(),
            "{\"type\":\"message\",\"id\":\"a3\",\"parentId\":\"u3\",\"message\":{\"role\":\"assistant\",\"content\":[{\"type\":\"text\",\"text\":\"side-ans\"}]}}".into(),
        ];
        fs::write(
            bucket_dir.join("2026-01-01T00-00-00-000Z_session-a.jsonl"),
            lines.join("\n") + "\n",
        )
        .unwrap();

        let messages = data
            .read_session_messages(&workspace_id, "session-a", None)
            .unwrap();

        // Full tip chain including the toolResult (rendered as a tool card);
        // u2 (inactive sibling) and non-message entries (c1) never reach the
        // transcript.
        let roles: Vec<&str> = messages
            .iter()
            .map(|message| message["role"].as_str().unwrap())
            .collect();
        assert_eq!(
            roles,
            vec!["user", "toolResult", "assistant", "user", "assistant"]
        );
        // Only user/assistant messages carry the stable entry id anchor.
        let ids: Vec<&str> = messages
            .iter()
            .filter(|message| message["entryId"].is_string())
            .map(|message| message["entryId"].as_str().unwrap())
            .collect();
        assert_eq!(ids, vec!["u1", "a1", "u3", "a3"]);

        fs::remove_dir_all(temp).unwrap();
    }

    /// Real-data probe: run the HOST read_session_tree against a real session
    /// file and report the derived leaf. Env-gated diagnostic.
    #[test]
    #[ignore = "real registry+session probe; set PICOT_SMOKE_DB/PICOT_SMOKE_WS/PICOT_SMOKE_SESSION"]
    fn read_session_tree_real_leaf_probe() {
        let (db, ws, session) = match (
            std::env::var("PICOT_SMOKE_DB"),
            std::env::var("PICOT_SMOKE_WS"),
            std::env::var("PICOT_SMOKE_SESSION"),
        ) {
            (Ok(db), Ok(ws), Ok(session)) => (db, ws, session),
            _ => return,
        };
        let store = Arc::new(Mutex::new(
            MetadataStore::open(std::path::Path::new(&db)).unwrap(),
        ));
        let data = HostDataPlane::new(store).with_session_root(std::path::PathBuf::from(
            std::env::var("HOME").unwrap() + "/.pi/agent/sessions",
        ));
        let tree = data.read_session_tree(&ws, &session).expect("tree");
        println!(
            "[tree-probe] entries={} messages={} leaf={:?} tree_bytes={}",
            tree.entries.len(),
            tree.entries
                .iter()
                .filter(|e| e.get("type").and_then(|t| t.as_str()) == Some("message"))
                .count(),
            tree.leaf_id,
            serde_json::to_string(&tree).unwrap_or_default().len()
        );
        let messages = data
            .read_session_messages(&ws, &session, None)
            .expect("messages");
        println!(
            "[tree-probe] transcript messages={} bytes={}",
            messages.len(),
            serde_json::to_string(&messages).unwrap_or_default().len()
        );
    }

    #[test]
    fn read_session_tree_returns_full_entries_and_derived_leaf() {
        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let temp = std::env::temp_dir().join(format!("picot-host-tree-{nonce}"));
        let workspace = temp.join("workspace");
        fs::create_dir_all(&workspace).unwrap();
        let (data, workspace_id) = test_data(&workspace);
        let data = data.with_session_root(temp.join("sessions"));
        // The bucket is registry-persisted state: read it back from the DB
        // exactly as production does — never re-derive it from the path.
        let bucket_dir = data
            .session_bucket_for_workspace(&workspace_id)
            .expect("persisted session bucket");
        fs::create_dir_all(&bucket_dir).unwrap();
        // Branching session: active path u1→a1→u2; inactive sibling u3→a3;
        // hidden toolResult + compaction entries stay in the snapshot.
        let cwd = serde_json::to_string(&workspace.to_string_lossy()).unwrap();
        let lines: Vec<String> = vec![
            format!("{{\"type\":\"session\",\"id\":\"session-a\",\"timestamp\":\"2026-01-01\",\"cwd\":{cwd}}}"),
            "{\"type\":\"message\",\"id\":\"u1\",\"parentId\":null,\"message\":{\"role\":\"user\",\"content\":\"q1\"}}".into(),
            "{\"type\":\"message\",\"id\":\"tr1\",\"parentId\":\"u1\",\"message\":{\"role\":\"toolResult\",\"content\":[]}}".into(),
            "{\"type\":\"compaction\",\"id\":\"c1\",\"parentId\":\"tr1\"}".into(),
            "{\"type\":\"message\",\"id\":\"a1\",\"parentId\":\"c1\",\"message\":{\"role\":\"assistant\",\"content\":[{\"type\":\"text\",\"text\":\"ans\"}]}}".into(),
            "{\"type\":\"message\",\"id\":\"u2\",\"parentId\":\"a1\",\"message\":{\"role\":\"user\",\"content\":\"q2\"}}".into(),
            "{\"type\":\"message\",\"id\":\"u3\",\"parentId\":\"a1\",\"message\":{\"role\":\"user\",\"content\":\"side\"}}".into(),
            "{\"type\":\"message\",\"id\":\"a3\",\"parentId\":\"u3\",\"message\":{\"role\":\"assistant\",\"content\":[{\"type\":\"text\",\"text\":\"side-ans\"}]}}".into(),
        ];
        fs::write(
            bucket_dir.join("2026-01-01T00-00-00-000Z_session-a.jsonl"),
            lines.join("\n") + "\n",
        )
        .unwrap();

        let tree = data.read_session_tree(&workspace_id, "session-a").unwrap();

        // Every id-carrying entry survives verbatim (hidden ones included).
        let ids: Vec<&str> = tree
            .entries
            .iter()
            .map(|entry| entry["id"].as_str().unwrap())
            .collect();
        assert_eq!(
            ids,
            vec!["session-a", "u1", "tr1", "c1", "a1", "u2", "u3", "a3"]
        );
        // Active leaf follows the last-message tip rule (same as the transcript):
        // the final message entry in the file heads the active branch.
        assert_eq!(tree.leaf_id.as_deref(), Some("a3"));

        fs::remove_dir_all(temp).unwrap();
    }

    fn session_line(entry: serde_json::Value) -> SessionLine {
        let id = entry["id"].as_str().expect("entry id").to_owned();
        let parent_id = entry
            .get("parentId")
            .and_then(serde_json::Value::as_str)
            .map(str::to_owned);
        let is_message = entry.get("type").and_then(serde_json::Value::as_str) == Some("message");
        SessionLine {
            entry,
            id,
            parent_id,
            is_message,
        }
    }

    fn entry_ids(entries: &[serde_json::Value]) -> Vec<&str> {
        entries
            .iter()
            .map(|entry| entry["id"].as_str().unwrap())
            .collect()
    }

    /// Budget accounting mirrors production: the serialized entries array
    /// (brackets + separators included) must fit the budget.
    fn entries_array_len(entries: &[serde_json::Value]) -> usize {
        let body: usize = entries
            .iter()
            .map(|entry| serde_json::to_string(entry).unwrap().len())
            .sum();
        body + entries.len().saturating_sub(1) + 2
    }

    #[test]
    fn info_tree_small_file_is_unchanged_and_not_truncated() {
        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let temp = std::env::temp_dir().join(format!("picot-host-tree-info-{nonce}"));
        let workspace = temp.join("workspace");
        fs::create_dir_all(&workspace).unwrap();
        let (data, workspace_id) = test_data(&workspace);
        let data = data.with_session_root(temp.join("sessions"));
        let bucket_dir = data
            .session_bucket_for_workspace(&workspace_id)
            .expect("persisted session bucket");
        fs::create_dir_all(&bucket_dir).unwrap();
        let cwd = serde_json::to_string(&workspace.to_string_lossy()).unwrap();
        let lines: Vec<String> = vec![
            format!("{{\"type\":\"session\",\"id\":\"session-a\",\"timestamp\":\"2026-01-01\",\"cwd\":{cwd}}}"),
            "{\"type\":\"message\",\"id\":\"u1\",\"parentId\":null,\"message\":{\"role\":\"user\",\"content\":\"q1\"}}".into(),
            "{\"type\":\"message\",\"id\":\"tr1\",\"parentId\":\"u1\",\"message\":{\"role\":\"toolResult\",\"content\":[]}}".into(),
            "{\"type\":\"compaction\",\"id\":\"c1\",\"parentId\":\"tr1\"}".into(),
            "{\"type\":\"message\",\"id\":\"a1\",\"parentId\":\"c1\",\"message\":{\"role\":\"assistant\",\"content\":[{\"type\":\"text\",\"text\":\"ans\"}]}}".into(),
            "{\"type\":\"message\",\"id\":\"u2\",\"parentId\":\"a1\",\"message\":{\"role\":\"user\",\"content\":\"q2\"}}".into(),
            "{\"type\":\"message\",\"id\":\"u3\",\"parentId\":\"a1\",\"message\":{\"role\":\"user\",\"content\":\"side\"}}".into(),
            "{\"type\":\"message\",\"id\":\"a3\",\"parentId\":\"u3\",\"message\":{\"role\":\"assistant\",\"content\":[{\"type\":\"text\",\"text\":\"side-ans\"}]}}".into(),
        ];
        fs::write(
            bucket_dir.join("2026-01-01T00-00-00-000Z_session-a.jsonl"),
            lines.join("\n") + "\n",
        )
        .unwrap();

        let tree = data
            .read_session_tree_info(&workspace_id, "session-a", None)
            .unwrap();
        assert_eq!(
            entry_ids(&tree.entries),
            vec!["session-a", "u1", "tr1", "c1", "a1", "u2", "u3", "a3"]
        );
        assert_eq!(tree.leaf_id.as_deref(), Some("a3"));
        assert!(!tree.truncated);
        // The budget constant is independent but numerically the main-chat one.
        assert_eq!(
            SESSION_TREE_INFO_BYTES_BUDGET,
            SESSION_MESSAGES_BYTES_BUDGET
        );
        assert_eq!(SESSION_TREE_INFO_BYTES_BUDGET, 8 * 1024 * 1024);

        fs::remove_dir_all(temp).unwrap();
    }

    #[test]
    fn info_tree_locked_file_reads_confirmed_file_and_rejects_mismatch() {
        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let temp = std::env::temp_dir().join(format!("picot-host-tree-info-locked-{nonce}"));
        let workspace = temp.join("workspace");
        fs::create_dir_all(&workspace).unwrap();
        let (data, workspace_id) = test_data(&workspace);
        let data = data.with_session_root(temp.join("sessions"));
        let bucket_dir = data
            .session_bucket_for_workspace(&workspace_id)
            .expect("persisted session bucket");
        fs::create_dir_all(&bucket_dir).unwrap();
        let cwd = serde_json::to_string(&workspace.to_string_lossy()).unwrap();
        let mk = |header_id: &str, marker: &str| {
            [
                format!("{{\"type\":\"session\",\"id\":\"{header_id}\",\"timestamp\":\"2026-01-01\",\"cwd\":{cwd}}}"),
                format!("{{\"type\":\"message\",\"id\":\"u-{marker}\",\"parentId\":null,\"message\":{{\"role\":\"user\",\"content\":\"{marker} q\"}}}}"),
            ]
            .join("\n")
                + "\n"
        };
        let file_a = bucket_dir.join("2026-01-01T00-00-00-000Z_pi-a.jsonl");
        let file_b = bucket_dir.join("2026-01-01T00-00-00-000Z_pi-b.jsonl");
        fs::write(&file_a, mk("pi-a", "AAA")).unwrap();
        fs::write(&file_b, mk("pi-b", "BBB")).unwrap();

        // Locked read of the confirmed file with its persistent header id
        // returns exactly that file's entries.
        let tree = data
            .read_session_tree_info(&workspace_id, "pi-a", Some(file_a.to_str().unwrap()))
            .unwrap();
        assert!(entry_ids(&tree.entries).contains(&"u-AAA"));
        assert!(!entry_ids(&tree.entries).contains(&"u-BBB"));

        // Header mismatch (persistent id of A against B's file) is an
        // explicit error — never a silent rescan to another file.
        let err = data
            .read_session_tree_info(&workspace_id, "pi-a", Some(file_b.to_str().unwrap()))
            .unwrap_err();
        assert!(format!("{err:?}").contains("does not match"), "{err:?}");

        // A route-style id (never a header id) against the confirmed file
        // also fails explicitly instead of substituting another file.
        let err = data
            .read_session_tree_info(
                &workspace_id,
                "session-route-1",
                Some(file_a.to_str().unwrap()),
            )
            .unwrap_err();
        assert!(format!("{err:?}").contains("does not match"), "{err:?}");

        fs::remove_dir_all(temp).unwrap();
    }

    #[test]
    fn info_snapshot_cut_locks_ancestors_and_keeps_newest_non_active_first() {
        let u1 = serde_json::json!({"type":"message","id":"u1","parentId":null,"message":{"role":"user","content":"q1"}});
        let tr1 = serde_json::json!({"type":"message","id":"tr1","parentId":"u1","message":{"role":"toolResult","content":[{"type":"text","text": "t".repeat(300)}]}});
        let c1 = serde_json::json!({"type":"compaction","id":"c1","parentId":"tr1","summary":"s".repeat(200)});
        let a1 = serde_json::json!({"type":"message","id":"a1","parentId":"c1","message":{"role":"assistant","content":[{"type":"text","text":"ans"}]}});
        let u2 = serde_json::json!({"type":"message","id":"u2","parentId":"a1","message":{"role":"user","content":"q2"}});
        let tiny_old = serde_json::json!({"type":"message","id":"tinyOld","parentId":"a1","message":{"role":"user","content":"old"}});
        let big_old = serde_json::json!({"type":"message","id":"bigOld","parentId":"a1","message":{"role":"user","content":"B".repeat(5000)}});
        let small_new = serde_json::json!({"type":"message","id":"smallNew","parentId":"a1","message":{"role":"assistant","content":[{"type":"text","text":"new"}]}});
        let hdr = serde_json::json!({"type":"session","id":"hdr"});
        let lines: Vec<SessionLine> = [
            hdr,
            u1.clone(),
            tr1.clone(),
            c1.clone(),
            a1.clone(),
            tiny_old,
            big_old,
            small_new.clone(),
            u2.clone(),
        ]
        .into_iter()
        .map(session_line)
        .collect();
        // Budget fits exactly the locked chain plus the newest non-active
        // entry; the oversized older entry stops the walk, so the tiny
        // entry behind it and the header stay out despite fitting.
        let locked = [&u1, &tr1, &c1, &a1, &u2];
        let locked_len: usize = locked
            .iter()
            .map(|e| serde_json::to_string(*e).unwrap().len())
            .sum::<usize>()
            + (locked.len() - 1)
            + 2;
        let budget = locked_len + 1 + serde_json::to_string(&small_new).unwrap().len();
        let snapshot = build_info_session_tree_snapshot(&lines, budget).unwrap();
        assert!(snapshot.truncated);
        assert_eq!(snapshot.leaf_id.as_deref(), Some("u2"));
        // Hidden ancestors (tool result, compaction) survive verbatim.
        assert_eq!(
            entry_ids(&snapshot.entries),
            vec!["u1", "tr1", "c1", "a1", "smallNew", "u2"]
        );
        assert!(entries_array_len(&snapshot.entries) <= budget);
        assert!(entries_array_len(&snapshot.entries) < 16 * 1024 * 1024);
    }

    #[test]
    fn info_snapshot_group_billing_skips_candidate_whose_parent_chain_does_not_fit() {
        // Active chain: hdr(private, not locked—header is not an ancestor),
        // u1 -> a1 -> u2(leaf). Non-active side branch hangs off a1:
        // bigParent (hidden tool result) -> cNew (newest). Budget fits the
        // locked chain plus cNew alone, but not bigParent+cNew: the group
        // must be refused atomically (no fake root for cNew), and the walk
        // stops, so the tiny older entry behind it stays out too.
        let u1 = serde_json::json!({"type":"message","id":"u1","parentId":null,"message":{"role":"user","content":"q1"}});
        let a1 = serde_json::json!({"type":"message","id":"a1","parentId":"u1","message":{"role":"assistant","content":[{"type":"text","text":"ans"}]}});
        let u2 = serde_json::json!({"type":"message","id":"u2","parentId":"a1","message":{"role":"user","content":"q2"}});
        let tiny_old = serde_json::json!({"type":"message","id":"tinyOld","parentId":"a1","message":{"role":"user","content":"old"}});
        let big_parent = serde_json::json!({"type":"message","id":"bigParent","parentId":"a1","message":{"role":"toolResult","content":[{"type":"text","text":"P".repeat(2000)}]}});
        let c_new = serde_json::json!({"type":"message","id":"cNew","parentId":"bigParent","message":{"role":"assistant","content":[{"type":"text","text":"new"}]}});
        let hdr = serde_json::json!({"type":"session","id":"hdr"});
        let lines: Vec<SessionLine> = [
            hdr,
            u1.clone(),
            a1.clone(),
            tiny_old,
            big_parent,
            c_new.clone(),
            u2.clone(),
        ]
        .into_iter()
        .map(session_line)
        .collect();
        let locked = [&u1, &a1, &u2];
        let locked_len: usize = locked
            .iter()
            .map(|e| serde_json::to_string(*e).unwrap().len())
            .sum::<usize>()
            + (locked.len() - 1)
            + 2;
        // Fits locked + cNew (+ its separator) only.
        let budget = locked_len + 1 + serde_json::to_string(&c_new).unwrap().len();
        let snapshot = build_info_session_tree_snapshot(&lines, budget).unwrap();
        assert!(snapshot.truncated);
        assert_eq!(entry_ids(&snapshot.entries), vec!["u1", "a1", "u2"]);
        assert!(entries_array_len(&snapshot.entries) <= budget);
    }

    #[test]
    fn info_snapshot_group_billing_keeps_exact_fitting_parent_chain() {
        let u1 = serde_json::json!({"type":"message","id":"u1","parentId":null,"message":{"role":"user","content":"q1"}});
        let a1 = serde_json::json!({"type":"message","id":"a1","parentId":"u1","message":{"role":"assistant","content":[{"type":"text","text":"ans"}]}});
        let u2 = serde_json::json!({"type":"message","id":"u2","parentId":"a1","message":{"role":"user","content":"q2"}});
        let big_parent = serde_json::json!({"type":"message","id":"bigParent","parentId":"a1","message":{"role":"toolResult","content":[{"type":"text","text":"P".repeat(2000)}]}});
        let c_new = serde_json::json!({"type":"message","id":"cNew","parentId":"bigParent","message":{"role":"assistant","content":[{"type":"text","text":"new"}]}});
        let hdr = serde_json::json!({"type":"session","id":"hdr"});
        let lines: Vec<SessionLine> = [
            hdr,
            u1.clone(),
            a1.clone(),
            big_parent.clone(),
            c_new.clone(),
            u2.clone(),
        ]
        .into_iter()
        .map(session_line)
        .collect();
        let locked = [&u1, &a1, &u2];
        let locked_len: usize = locked
            .iter()
            .map(|e| serde_json::to_string(*e).unwrap().len())
            .sum::<usize>()
            + (locked.len() - 1)
            + 2;
        // Exactly locked + bigParent + cNew (and their two separators).
        let budget = locked_len
            + serde_json::to_string(&big_parent).unwrap().len()
            + 1
            + serde_json::to_string(&c_new).unwrap().len()
            + 1;
        let snapshot = build_info_session_tree_snapshot(&lines, budget).unwrap();
        assert!(snapshot.truncated); // header stayed out
        assert_eq!(
            entry_ids(&snapshot.entries),
            vec!["u1", "a1", "bigParent", "cNew", "u2"]
        );
        assert_eq!(entries_array_len(&snapshot.entries), budget);
    }

    #[test]
    fn info_snapshot_oversized_chain_shrinks_to_render_previews() {
        let filler = "x".repeat(5000);
        let lines: Vec<SessionLine> = vec![
            serde_json::json!({"type":"session","id":"hdr"}),
            serde_json::json!({"type":"message","id":"u1","parentId":null,"blob":filler,"message":{"role":"user","content":[{"type":"text","text":format!("\n  Hello preview\n{filler}")}]}}),
            serde_json::json!({"type":"message","id":"img1","parentId":"u1","message":{"role":"user","content":[{"type":"image","data":filler,"mimeType":"image/png"}]}}),
            serde_json::json!({"type":"message","id":"aErr","parentId":"img1","message":{"role":"assistant","stopReason":"error","content":[{"type":"text","text":format!("boom {filler}")}]}}),
            serde_json::json!({"type":"compaction","id":"c1","parentId":"aErr","summary":filler}),
            serde_json::json!({"type":"message","id":"aLeaf","parentId":"c1","message":{"role":"assistant","stopReason":"stop","content":[{"type":"text","text":format!("final {filler}")}]}}),
        ]
        .into_iter()
        .map(session_line)
        .collect();
        let budget = 1024;
        let snapshot = build_info_session_tree_snapshot(&lines, budget).unwrap();
        assert!(snapshot.truncated);
        assert_eq!(snapshot.leaf_id.as_deref(), Some("aLeaf"));
        let ids = entry_ids(&snapshot.entries);
        for id in ["u1", "img1", "aErr", "c1", "aLeaf"] {
            assert!(ids.contains(&id), "ancestor {id} missing from {ids:?}");
        }
        let by_id = |id: &str| {
            snapshot
                .entries
                .iter()
                .find(|e| e["id"] == id)
                .unwrap()
                .clone()
        };
        // Links, roles, error state and the image marker survive; payloads don't.
        assert_eq!(by_id("u1")["message"]["content"], "Hello preview");
        assert_eq!(by_id("u1").get("blob"), None);
        assert_eq!(by_id("img1")["message"]["content"][0]["type"], "image");
        assert_eq!(by_id("img1")["message"]["content"][0].get("data"), None);
        assert_eq!(by_id("aErr")["message"]["stopReason"], "error");
        assert_eq!(by_id("aErr")["message"]["role"], "assistant");
        assert_eq!(by_id("c1")["parentId"], "aErr");
        assert_eq!(by_id("c1").get("summary"), None);
        assert_eq!(by_id("aLeaf")["parentId"], "c1");
        assert!(entries_array_len(&snapshot.entries) <= budget);
    }

    #[test]
    fn info_snapshot_chain_beyond_preview_budget_fails_explicitly() {
        let mut entries = vec![serde_json::json!({"type":"session","id":"hdr"})];
        for index in 0..30 {
            let parent = if index == 0 {
                serde_json::Value::Null
            } else {
                serde_json::json!(format!("m{}", index - 1))
            };
            entries.push(serde_json::json!({
                "type": "message",
                "id": format!("m{index}"),
                "parentId": parent,
                "message": {"role": "user", "content": "x"},
            }));
        }
        let lines: Vec<SessionLine> = entries.into_iter().map(session_line).collect();
        let result = build_info_session_tree_snapshot(&lines, 200);
        match result {
            Err(HostDataError::Io(message)) => {
                assert!(message.contains("ancestor"), "unexpected error: {message}");
            }
            other => panic!("expected an explicit ancestor-budget error, got {other:?}"),
        }
    }

    #[test]
    fn delete_session_batch_trashes_protects_running_and_rejects_outside_paths() {
        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let temp = std::env::temp_dir().join(format!("picot-p4-delete-{nonce}"));
        let workspace = temp.join("workspace");
        let sessions = temp.join("sessions");
        let project = sessions.join("--workspace-project--");
        fs::create_dir_all(&workspace).unwrap();
        fs::create_dir_all(&project).unwrap();
        let free = project.join("free.jsonl");
        let running = project.join("running.jsonl");
        fs::write(&free, "{\"type\":\"session\",\"id\":\"free\"}\n").unwrap();
        fs::write(&running, "{\"type\":\"session\",\"id\":\"running\"}\n").unwrap();
        let outside = temp.join("outside.jsonl");
        fs::write(&outside, "{}").unwrap();

        let (data, _workspace_id) = test_data(&workspace);
        let data = data.with_session_root(sessions.clone());

        let result = data
            .delete_session_batch(
                &[
                    free.to_string_lossy().into_owned(),
                    running.to_string_lossy().into_owned(),
                    outside.to_string_lossy().into_owned(),
                ],
                &[running.to_string_lossy().into_owned()],
            )
            .unwrap();

        assert_eq!(result["deleted"], 1);
        assert_eq!(result["running"].as_array().unwrap().len(), 1);
        assert_eq!(result["errors"].as_array().unwrap().len(), 1);
        assert!(!free.exists(), "free session must be removed from the tree");
        assert!(running.exists(), "running session must be protected");
        // Trash-first: the free file survives in the staging trash directory.
        let trash = sessions.parent().unwrap().join(".picot-session-trash");
        assert_eq!(fs::read_dir(&trash).unwrap().count(), 1);
    }

    #[test]
    fn delete_session_permanent_unlinks_without_trash_and_protects_identity() {
        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let temp = std::env::temp_dir().join(format!("picot-tabs-delete-{nonce}"));
        let workspace = temp.join("workspace");
        let sessions = temp.join("sessions");
        let project = sessions.join("--workspace-project--");
        fs::create_dir_all(&workspace).unwrap();
        fs::create_dir_all(&project).unwrap();
        let free = project.join("free.jsonl");
        let running = project.join("running.jsonl");
        let not_a_session = project.join("notes.txt");
        fs::write(&free, "{\"type\":\"session\",\"id\":\"free\"}\n").unwrap();
        fs::write(&running, "{\"type\":\"session\",\"id\":\"running\"}\n").unwrap();
        fs::write(&not_a_session, "keep me\n").unwrap();
        let outside = temp.join("outside.jsonl");
        fs::write(&outside, "{}").unwrap();
        let sibling_prefix = temp.join("sessions-evil.jsonl");
        fs::write(&sibling_prefix, "{}").unwrap();

        let (data, _workspace_id) = test_data(&workspace);
        let data = data.with_session_root(sessions.clone());

        let result = data
            .delete_session_permanent(
                &[
                    free.to_string_lossy().into_owned(),
                    running.to_string_lossy().into_owned(),
                    not_a_session.to_string_lossy().into_owned(),
                    outside.to_string_lossy().into_owned(),
                    sibling_prefix.to_string_lossy().into_owned(),
                    project.join("missing.jsonl").to_string_lossy().into_owned(),
                ],
                &[running.to_string_lossy().into_owned()],
                false,
                &[(
                    free.to_string_lossy().into_owned(),
                    HostDataPlane::session_file_identity(&free).unwrap().0,
                    HostDataPlane::session_file_identity(&free).unwrap().1,
                )],
            )
            .unwrap();

        assert_eq!(result["deleted"], 1);
        assert_eq!(result["running"].as_array().unwrap().len(), 1);
        assert_eq!(result["errors"].as_array().unwrap().len(), 4);
        assert!(!free.exists(), "permanent delete removes the session file");
        assert!(running.exists(), "a live runtime protects its session file");
        assert!(
            not_a_session.exists(),
            "non-session files are never deleted"
        );
        assert!(
            outside.exists(),
            "paths outside the session root are refused"
        );
        assert!(
            sibling_prefix.exists(),
            "a sibling prefix outside the root is refused"
        );
        // Unlike the classic path, nothing is staged: no trash directory appears.
        assert!(!sessions
            .parent()
            .unwrap()
            .join(".picot-session-trash")
            .exists());
    }

    // The permanent-delete control op no longer passes `true` here: its guard
    // now names exactly the files it can prove occupied. The data plane keeps
    // the capability for any future caller that truly cannot answer.
    #[test]
    fn delete_session_permanent_refuses_every_path_when_liveness_is_indeterminate() {
        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let temp = std::env::temp_dir().join(format!("picot-tabs-indeterminate-{nonce}"));
        let workspace = temp.join("workspace");
        let sessions = temp.join("sessions");
        let project = sessions.join("--workspace-project--");
        fs::create_dir_all(&workspace).unwrap();
        fs::create_dir_all(&project).unwrap();
        let target = project.join("live.jsonl");
        fs::write(&target, "{\"type\":\"session\",\"id\":\"live\"}\n").unwrap();

        let (data, _workspace_id) = test_data(&workspace);
        let data = data.with_session_root(sessions.clone());

        // A live runtime whose session file the host cannot prove must make the
        // whole request refuse: an irreversible unlink never guesses.
        let result = data
            .delete_session_permanent(&[target.to_string_lossy().into_owned()], &[], true, &[])
            .unwrap();

        assert_eq!(result["deleted"], 0);
        assert_eq!(result["indeterminate"], true);
        assert_eq!(result["errors"].as_array().unwrap().len(), 1);
        assert!(target.exists(), "an indeterminate request deletes nothing");

        // The same request with a resolved liveness snapshot still deletes.
        let result = data
            .delete_session_permanent(
                &[target.to_string_lossy().into_owned()],
                &[],
                false,
                &[(
                    target.to_string_lossy().into_owned(),
                    HostDataPlane::session_file_identity(&target).unwrap().0,
                    HostDataPlane::session_file_identity(&target).unwrap().1,
                )],
            )
            .unwrap();
        assert_eq!(result["deleted"], 1);
        assert_eq!(result["indeterminate"], false);
        assert!(!target.exists());
    }

    #[test]
    fn session_file_states_only_notfound_proves_absence() {
        let temp = tempfile::tempdir().unwrap();
        let workspace = temp.path().join("workspace");
        let sessions = temp.path().join("sessions");
        let project = sessions.join("--project--");
        fs::create_dir_all(&workspace).unwrap();
        fs::create_dir_all(&project).unwrap();
        let present = project.join("present.jsonl");
        fs::write(&present, "{\"type\":\"session\",\"id\":\"p\"}\n").unwrap();
        let missing = project.join("missing.jsonl");
        // A path whose parent is a regular file: the stat fails with something
        // that is NOT NotFound, so the answer must stay unknown.
        let not_a_dir = present.join("child.jsonl");
        let outside = temp.path().join("outside.jsonl");
        // A symlink is the Unix way to make the stat fail with something that
        // is NOT NotFound; creating one on Windows needs privileges, so that
        // case only runs on Unix.
        #[cfg(unix)]
        let symlink = project.join("link.jsonl");
        #[cfg(unix)]
        std::os::unix::fs::symlink(&present, &symlink).unwrap();

        let mut candidates = vec![
            present.to_string_lossy().into_owned(),
            missing.to_string_lossy().into_owned(),
            not_a_dir.to_string_lossy().into_owned(),
            outside.to_string_lossy().into_owned(),
        ];
        #[cfg(unix)]
        candidates.push(symlink.to_string_lossy().into_owned());
        candidates.push(project.join("notes.txt").to_string_lossy().into_owned());

        let (data, _workspace_id) = test_data(&workspace);
        let data = data.with_session_root(sessions);

        let states = data.session_file_states(&candidates);

        assert_eq!(states[0]["state"], "present");
        assert_eq!(states[1]["state"], "absent");
        assert_eq!(states[2]["state"], "unknown");
        assert_eq!(states[3]["state"], "unknown");
        #[cfg(unix)]
        assert_eq!(states[4]["state"], "unknown");
        assert_eq!(states[states.len() - 1]["state"], "unknown");
    }

    #[test]
    fn delete_session_permanent_refuses_a_replaced_file_identity() {
        let temp = tempfile::tempdir().unwrap();
        let workspace = temp.path().join("workspace");
        let sessions = temp.path().join("sessions");
        let project = sessions.join("--project--");
        fs::create_dir_all(&workspace).unwrap();
        fs::create_dir_all(&project).unwrap();
        let target = project.join("session.jsonl");
        fs::write(&target, "{\"type\":\"session\",\"id\":\"a\"}\n").unwrap();
        let proof = HostDataPlane::session_file_identity(&target).expect("identity");

        // The path is re-created with different content: same path, different
        // file. The delete must refuse instead of removing the new file.
        fs::remove_file(&target).unwrap();
        fs::write(&target, "{\"type\":\"session\",\"id\":\"b\"}\nsecond\n").unwrap();

        let (data, _workspace_id) = test_data(&workspace);
        let data = data.with_session_root(sessions.clone());
        let result = data
            .delete_session_permanent(
                &[target.to_string_lossy().into_owned()],
                &[],
                false,
                &[(target.to_string_lossy().into_owned(), proof.0, proof.1)],
            )
            .unwrap();

        assert_eq!(result["deleted"], 0);
        assert_eq!(result["errors"].as_array().unwrap().len(), 1);
        assert!(target.exists(), "a replaced file is never deleted");

        // A path with no captured identity is likewise refused, never deleted.
        let result = data
            .delete_session_permanent(&[target.to_string_lossy().into_owned()], &[], false, &[])
            .unwrap();
        assert_eq!(result["deleted"], 0);
        assert!(target.exists());
    }

    #[test]
    fn session_export_registry_is_one_shot_quota_bound_and_revocable() {
        use super::SessionExportRegistry;
        use std::time::{Duration, Instant};

        let registry = SessionExportRegistry::new(1, Duration::from_secs(60));
        assert_eq!(registry.ttl_secs(), 60);
        let file = std::path::PathBuf::from("/tmp/session.jsonl");
        let (token, expires) = registry
            .issue("owner", 1, file.clone())
            .expect("first grant is issued");
        assert!(expires > Instant::now());
        assert_eq!(registry.outstanding_for("owner"), 1);
        // Quota is per-owner and counts only live grants.
        assert!(registry.issue("owner", 1, file.clone()).is_err());
        assert!(registry.issue("other", 1, file.clone()).is_ok());
        // One-shot: a redeemed token cannot be redeemed twice.
        assert_eq!(registry.redeem(&token, "owner", 1), Ok(file));
        assert!(registry.redeem(&token, "owner", 1).is_err());
        registry.revoke_owner("other");
        assert_eq!(registry.outstanding_for("other"), 0);

        let expired = SessionExportRegistry::new(4, Duration::ZERO);
        let (stale, _) = expired
            .issue("owner", 1, std::path::PathBuf::from("/tmp/session.jsonl"))
            .expect("grant is issued");
        assert!(
            expired.redeem(&stale, "owner", 1).is_err(),
            "zero-ttl grant is expired"
        );
    }

    #[test]
    fn persisted_bucket_reads_parent_and_subagent_sessions_as_tree_inputs() {
        let temp = tempfile::tempdir().unwrap();
        let workspace = temp.path().join("workspace");
        let other_workspace = temp.path().join("other-workspace");
        let sessions = temp.path().join("sessions");
        fs::create_dir_all(&workspace).unwrap();
        fs::create_dir_all(&other_workspace).unwrap();
        let (data, workspace_id) = test_data(&workspace);
        let data = data.with_session_root(sessions.clone());
        let bucket = data
            .session_bucket_for_workspace(&workspace_id)
            .expect("persisted session bucket");
        fs::create_dir_all(&bucket).unwrap();
        let cwd = workspace.to_string_lossy();

        write_session_fixture(
            &bucket,
            "main.jsonl",
            session_fixture("main", &cwd, None, "main session"),
        );
        write_session_fixture(
            &bucket,
            "other-workspace.jsonl",
            session_fixture(
                "other-workspace",
                &other_workspace.to_string_lossy(),
                None,
                "must not leak",
            ),
        );
        write_session_fixture(
            &bucket,
            "human-fork.jsonl",
            session_fixture(
                "human-fork",
                &cwd,
                Some("/sessions/parent.jsonl"),
                "need refactor",
            ),
        );
        write_session_fixture(
            &bucket,
            "lineage-child.jsonl",
            session_fixture(
                "lineage-child",
                &cwd,
                Some("/sessions/parent.jsonl"),
                "need refactor",
            ) + &subagent_marker(),
        );
        let mut long_child = session_fixture(
            "fork-child",
            &cwd,
            Some("/sessions/parent.jsonl"),
            "need refactor",
        );
        for index in 0..200 {
            long_child.push_str(
                &serde_json::json!({
                    "type": "message",
                    "id": format!("copied-{index}"),
                    "message": { "role": "assistant", "content": "copied transcript" },
                })
                .to_string(),
            );
            long_child.push('\n');
        }
        long_child.push_str(&subagent_marker());
        long_child.push('\n');
        write_session_fixture(&bucket, "fork-child.jsonl", long_child);
        write_session_fixture(
            &bucket,
            "standalone-child.jsonl",
            session_fixture("standalone-child", &cwd, None, "need refactor") + &subagent_marker(),
        );

        let (_, cold_sessions, cold_count) = bucket_parts(&data, &workspace_id, true);
        assert!(cold_sessions.is_empty());
        // 5, not 6: the sixth JSONL in this directory belongs to
        // `other-workspace` and the count verifies each header cwd instead
        // of trusting the directory entry list (Dr. Lin 2026-12-02).
        assert_eq!(cold_count, Some(5));

        let (_, sessions, visible_count) = bucket_parts(&data, &workspace_id, false);
        let mut ids = sessions
            .iter()
            .map(|row| row["id"].as_str().unwrap())
            .collect::<Vec<_>>();
        ids.sort_unstable();
        assert_eq!(
            ids,
            vec![
                "fork-child",
                "human-fork",
                "lineage-child",
                "main",
                "standalone-child",
            ]
        );
        assert_eq!(visible_count, Some(5));
        let lineage_child = sessions
            .iter()
            .find(|row| row["id"] == "lineage-child")
            .expect("subagent session is projected");
        assert_eq!(lineage_child["parentSession"], "/sessions/parent.jsonl");

        let (_, cached_sessions, cached_count) = bucket_parts(&data, &workspace_id, true);
        assert!(cached_sessions.is_empty());
        // Count mode verifies each header cwd (Dr. Lin 2026-12-02): the sixth
        // JSONL here belongs to `other-workspace`, so 5 is the honest count.
        // There is still no session-count cache.
        assert_eq!(cached_count, Some(5));

        let search_results = data.search_sessions(&workspace_id, "refactor").unwrap();
        assert_eq!(search_results.len(), 4);
        assert!(search_results
            .iter()
            .any(|result| result.session_id == "lineage-child"));

        let mut listed_ids = data
            .list_sessions(&workspace_id)
            .unwrap()
            .into_iter()
            .map(|session| session.id)
            .collect::<Vec<_>>();
        listed_ids.sort();
        assert_eq!(
            listed_ids,
            vec![
                "fork-child",
                "human-fork",
                "lineage-child",
                "main",
                "standalone-child",
            ]
        );
    }

    #[test]
    fn appended_subagent_marker_does_not_hide_a_session() {
        let temp = tempfile::tempdir().unwrap();
        let workspace = temp.path().join("workspace");
        fs::create_dir_all(&workspace).unwrap();
        let (data, workspace_id) = test_data(&workspace);
        let data = data.with_session_root(temp.path().join("sessions"));
        let bucket = data
            .session_bucket_for_workspace(&workspace_id)
            .expect("persisted session bucket");
        fs::create_dir_all(&bucket).unwrap();
        let file = bucket.join("grown.jsonl");
        write_session_fixture(
            &bucket,
            "grown.jsonl",
            session_fixture("grown", &workspace.to_string_lossy(), None, "main"),
        );

        let (_, _, first_count) = bucket_parts(&data, &workspace_id, false);
        assert_eq!(first_count, Some(1));
        fs::OpenOptions::new()
            .append(true)
            .open(&file)
            .unwrap()
            .write_all(format!("{}\n", subagent_marker()).as_bytes())
            .unwrap();

        let (_, sessions, second_count) = bucket_parts(&data, &workspace_id, false);
        assert_eq!(sessions.len(), 1);
        assert_eq!(sessions[0]["id"], "grown");
        assert_eq!(second_count, Some(1));
    }

    #[test]
    fn unresolved_sidebar_classifications_are_not_projected() {
        let classification = SidebarFileClassification {
            is_sidebar_visible: true,
            resolved: false,
            header: None,
        };
        assert!(!should_project_sidebar_file(&classification));
    }

    #[test]
    fn session_header_name_is_used_and_session_info_can_override_it() {
        let temp = tempfile::tempdir().unwrap();
        let header_path = temp.path().join("header-name.jsonl");
        let header = serde_json::json!({
            "type": "session",
            "id": "header-name",
            "timestamp": "2026-09-12T00:00:00.000Z",
            "cwd": "/workspace",
            "name": "[worker] Implement questionnaire renderer",
        });
        let message = serde_json::json!({
            "type": "message",
            "message": { "role": "user", "content": "hello" },
        });
        fs::write(&header_path, format!("{header}\n{message}\n")).unwrap();

        let scan = super::scan_session_sidebar_visibility(&header_path).unwrap();
        assert_eq!(
            scan.header.as_ref().and_then(|value| value.name.as_deref()),
            Some("[worker] Implement questionnaire renderer")
        );
        assert_eq!(
            super::parse_session_header(&header_path).and_then(|value| value.name),
            Some("[worker] Implement questionnaire renderer".to_string())
        );

        let renamed_path = temp.path().join("renamed.jsonl");
        fs::write(
            &renamed_path,
            format!("{header}\n{message}\n{{\"type\":\"session_info\",\"name\":\"Renamed\"}}\n"),
        )
        .unwrap();
        assert_eq!(
            super::parse_session_header(&renamed_path).and_then(|value| value.name),
            Some("Renamed".to_string())
        );
    }

    #[test]
    fn sidebar_scan_survives_trailing_invalid_utf8() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("early-stop.jsonl");
        let mut content = session_fixture("early-stop", "/workspace", None, "hello").into_bytes();
        content.extend_from_slice(
            b"{\"type\":\"message\",\"message\":{\"role\":\"assistant\"}}\n\xff\n",
        );
        fs::write(&path, content).unwrap();

        let scan = super::scan_session_sidebar_visibility(&path).unwrap();
        assert_eq!(
            scan.header.as_ref().map(|header| header.id.as_str()),
            Some("early-stop")
        );
    }

    #[test]
    fn persisted_bucket_reads_once_and_missing_directory_is_empty() {
        let temp = tempfile::tempdir().unwrap();
        let workspace = temp.path().join("workspace");
        let sessions = temp.path().join("sessions");
        fs::create_dir_all(&workspace).unwrap();
        let (data, workspace_id) = test_data(&workspace);
        let data = data.with_session_root(sessions.clone());
        let bucket_name = data
            .session_bucket_for_workspace(&workspace_id)
            .and_then(|bucket| {
                bucket
                    .file_name()
                    .map(|name| name.to_string_lossy().into_owned())
            })
            .unwrap();
        assert_eq!(
            bucket_parts(&data, &workspace_id, true),
            (Some(bucket_name.clone()), Vec::new(), Some(0)),
        );

        let bucket = sessions.join(&bucket_name);
        fs::create_dir_all(&bucket).unwrap();
        fs::write(
            bucket.join("saved.jsonl"),
            format!(
                "{{\"type\":\"session\",\"id\":\"saved\",\"cwd\":{}}}\n{{\"type\":\"message\",\"message\":{{\"role\":\"user\",\"content\":\"hello\"}}}}\n",
                serde_json::to_string(&workspace.canonicalize().unwrap().to_string_lossy()).unwrap()
            ),
        )
        .unwrap();
        let (dir_name, sessions, count) = bucket_parts(&data, &workspace_id, false);
        assert_eq!(dir_name, Some(bucket_name));
        assert_eq!(count, Some(1));
        assert_eq!(sessions.len(), 1);
        assert_eq!(sessions[0]["id"], "saved");
    }

    #[test]
    fn session_file_path_accepts_verified_pi_filename() {
        let temp = tempfile::tempdir().unwrap();
        let workspace = temp.path().join("workspace");
        let sessions = temp.path().join("sessions");
        fs::create_dir_all(&workspace).unwrap();
        let (data, workspace_id) = test_data(&workspace);
        let root = workspace.canonicalize().unwrap();
        let bucket_name = "--test-bucket--";
        let bucket = sessions.join(bucket_name);
        fs::create_dir_all(&bucket).unwrap();
        let file = bucket.join("2026-09-03T12-00-00-000Z_saved.jsonl");
        fs::write(
            &file,
            format!(
                "{{\"type\":\"session\",\"id\":\"saved\",\"cwd\":{}}}\n{{\"type\":\"message\",\"message\":{{\"role\":\"user\",\"content\":\"hello\"}}}}\n",
                serde_json::to_string(&root.to_string_lossy()).unwrap()
            ),
        )
        .unwrap();
        let data = data.with_session_root(sessions);

        assert_eq!(
            data.session_file_path_by_path(&workspace_id, "saved", &file.to_string_lossy()),
            file.canonicalize().ok(),
        );
    }

    #[test]
    fn session_file_path_finds_pi_filename_by_header_id() {
        let temp = tempfile::tempdir().unwrap();
        let workspace = temp.path().join("workspace");
        let sessions = temp.path().join("sessions");
        fs::create_dir_all(&workspace).unwrap();
        let (data, workspace_id) = test_data(&workspace);
        let root = workspace.canonicalize().unwrap();
        let bucket_name = "--test-bucket--";
        let bucket = sessions.join(bucket_name);
        fs::create_dir_all(&bucket).unwrap();
        let file = bucket.join("2026-09-03T12-00-00-000Z_saved.jsonl");
        fs::write(
            &file,
            format!(
                "{{\"type\":\"session\",\"id\":\"saved\",\"cwd\":{}}}\n{{\"type\":\"message\",\"message\":{{\"role\":\"user\",\"content\":\"hello\"}}}}\n",
                serde_json::to_string(&root.to_string_lossy()).unwrap()
            ),
        )
        .unwrap();
        let data = data.with_session_root(sessions);

        assert_eq!(
            data.session_file_path(&workspace_id, "saved"),
            file.canonicalize().ok(),
        );
    }

    /// By-id lookup reads every candidate's header only: unrelated giant
    /// session bodies and a bogus later "session" header never cost a full
    /// file read nor override the first-line identity.
    #[test]
    fn session_file_lookup_reads_only_bounded_headers() {
        let temp = tempfile::tempdir().unwrap();
        let workspace = temp.path().join("workspace");
        let sessions = temp.path().join("sessions");
        fs::create_dir_all(&workspace).unwrap();
        let (data, workspace_id) = test_data(&workspace);
        let root = workspace.canonicalize().unwrap();
        let bucket = sessions.join("--test-bucket--");
        fs::create_dir_all(&bucket).unwrap();
        let cwd = serde_json::to_string(&root.to_string_lossy()).unwrap();
        let target = bucket.join("2026-09-03T12-00-00-000Z_wanted.jsonl");
        fs::write(
            &target,
            format!(
                "{{\"type\":\"session\",\"id\":\"wanted\",\"cwd\":{cwd}}}\n{{\"type\":\"message\",\"id\":\"m1\",\"parentId\":null,\"message\":{{\"role\":\"user\",\"content\":\"hello\"}}}}\n"
            ),
        )
        .unwrap();
        // Unrelated candidates with huge bodies: a full parse would read all
        // of them to EOF before finding the target.
        let filler = "x".repeat(8 * 1024 * 1024);
        for index in 0..3 {
            let unrelated = bucket.join(format!("2026-09-02T12-00-00-000Z_other{index}.jsonl"));
            fs::write(
                &unrelated,
                format!(
                    "{{\"type\":\"session\",\"id\":\"other{index}\",\"cwd\":{cwd}}}\n{{\"type\":\"message\",\"id\":\"m{index}\",\"parentId\":null,\"message\":{{\"role\":\"user\",\"content\":\"{filler}\"}}}}\n"
                ),
            )
            .unwrap();
        }
        // A later line claiming the target id must not override the header.
        let decoy = bucket.join("2026-09-01T12-00-00-000Z_decoy.jsonl");
        fs::write(
            &decoy,
            format!(
                "{{\"type\":\"session\",\"id\":\"decoy\",\"cwd\":{cwd}}}\n{{\"type\":\"session\",\"id\":\"wanted\",\"cwd\":{cwd}}}\n"
            ),
        )
        .unwrap();
        let data = data.with_session_root(sessions);
        let started = std::time::Instant::now();
        let found = data.session_file_lookup(&workspace_id, "wanted").unwrap();
        let elapsed = started.elapsed();
        assert_eq!(found, target.canonicalize().unwrap());
        assert!(
            elapsed < std::time::Duration::from_millis(500),
            "lookup scanned candidate bodies: {elapsed:?}"
        );
        assert_eq!(
            data.session_file_lookup(&workspace_id, "decoy").unwrap(),
            decoy.canonicalize().unwrap()
        );
        // Duplicate ids stay an explicit conflict even when bodies are huge.
        let duplicate = bucket.join("2026-09-03T12-00-00-000Z_wanted-copy.jsonl");
        fs::copy(&target, &duplicate).unwrap();
        assert_eq!(
            data.session_file_lookup(&workspace_id, "wanted"),
            Err(super::SessionLookupError::Duplicate)
        );
        assert_eq!(data.session_file_path(&workspace_id, "wanted"), None);
    }

    /// Lookup validates the bounded first header line: wrong cwd, oversized
    /// headers and header rewrites are rejected rather than guessed.
    #[test]
    fn session_file_lookup_validates_bounded_header_fields() {
        let temp = tempfile::tempdir().unwrap();
        let workspace = temp.path().join("workspace");
        let sessions = temp.path().join("sessions");
        fs::create_dir_all(&workspace).unwrap();
        fs::create_dir_all(temp.path().join("elsewhere")).unwrap();
        let (data, workspace_id) = test_data(&workspace);
        let root = workspace.canonicalize().unwrap();
        let elsewhere = temp.path().join("elsewhere").canonicalize().unwrap();
        let bucket = sessions.join("--test-bucket--");
        fs::create_dir_all(&bucket).unwrap();
        let root_json = serde_json::to_string(&root.to_string_lossy()).unwrap();
        let elsewhere_json = serde_json::to_string(&elsewhere.to_string_lossy()).unwrap();

        let wrong_cwd = bucket.join("2026-09-03T12-00-00-000Z_wrong.jsonl");
        fs::write(
            &wrong_cwd,
            format!("{{\"type\":\"session\",\"id\":\"wrong\",\"cwd\":{elsewhere_json}}}\n"),
        )
        .unwrap();
        let oversized = bucket.join("2026-09-03T12-00-00-000Z_oversized.jsonl");
        let pad = "x".repeat(300 * 1024);
        fs::write(
            &oversized,
            format!("{{\"type\":\"session\",\"id\":\"oversized\",\"cwd\":{root_json},\"pad\":\"{pad}\"}}\n"),
        )
        .unwrap();
        let rewritable = bucket.join("2026-09-03T12-00-00-000Z_rewrite.jsonl");
        fs::write(
            &rewritable,
            format!("{{\"type\":\"session\",\"id\":\"before\",\"cwd\":{root_json}}}\n"),
        )
        .unwrap();
        let data = data.with_session_root(sessions);

        assert_eq!(
            data.session_file_lookup(&workspace_id, "wrong"),
            Err(super::SessionLookupError::NotFound)
        );
        assert_eq!(
            data.session_file_lookup(&workspace_id, "oversized"),
            Err(super::SessionLookupError::NotFound)
        );
        assert_eq!(
            data.session_file_path_by_path(
                &workspace_id,
                "oversized",
                &oversized.to_string_lossy(),
            ),
            None
        );
        assert_eq!(
            data.session_file_lookup(&workspace_id, "before").unwrap(),
            rewritable.canonicalize().unwrap()
        );
        // Header rewrite: the old id stops resolving, the new one resolves
        // and a stale path hint is rejected, never silently rescanned.
        fs::write(
            &rewritable,
            format!("{{\"type\":\"session\",\"id\":\"after\",\"cwd\":{root_json}}}\n"),
        )
        .unwrap();
        assert_eq!(
            data.session_file_lookup(&workspace_id, "before"),
            Err(super::SessionLookupError::NotFound)
        );
        assert_eq!(
            data.session_file_lookup(&workspace_id, "after").unwrap(),
            rewritable.canonicalize().unwrap()
        );
        assert_eq!(
            data.session_file_path_by_path(&workspace_id, "before", &rewritable.to_string_lossy(),),
            None
        );
    }

    #[test]
    fn session_file_path_rejects_traversal_and_outside_bucket() {
        let temp = tempfile::tempdir().unwrap();
        let workspace = temp.path().join("workspace");
        let sessions = temp.path().join("sessions");
        fs::create_dir_all(&workspace).unwrap();
        let (data, workspace_id) = test_data(&workspace);
        let root = workspace.canonicalize().unwrap();
        let bucket_name = "--test-bucket--";
        let bucket = sessions.join(bucket_name);
        fs::create_dir_all(&bucket).unwrap();
        fs::write(
            bucket.join("safe.jsonl"),
            format!(
                "{{\"type\":\"session\",\"id\":\"safe\",\"cwd\":{}}}\n{{\"type\":\"message\",\"message\":{{\"role\":\"user\",\"content\":\"hello\"}}}}\n",
                serde_json::to_string(&root.to_string_lossy()).unwrap()
            ),
        )
        .unwrap();
        let data = data.with_session_root(sessions);
        let resolved = data.session_file_path(&workspace_id, "safe");
        assert!(
            resolved.is_some(),
            "root={root:?} bucket={bucket:?} resolved={resolved:?}"
        );
        for invalid in ["../outside", "nested/name", r"nested\\name", "..secret"] {
            assert!(
                data.session_file_path(&workspace_id, invalid).is_none(),
                "{invalid}"
            );
        }
    }

    /// History reads must consume a caller-supplied path hint (the sidebar's
    /// scanned `filePath`) instead of rescanning the bucket by session id.
    /// The hint is placed one level below the bucket, which the id scan never
    /// reads (it is non-recursive): a successful read therefore proves the
    /// validated hint — not the scan — resolved the file.
    #[test]
    fn saved_session_title_reads_only_the_verified_file() {
        let temp = tempfile::tempdir().unwrap();
        let workspace = temp.path().join("workspace");
        let sessions = temp.path().join("sessions");
        fs::create_dir_all(&workspace).unwrap();
        let (data, workspace_id) = test_data(&workspace);
        let root = workspace.canonicalize().unwrap();
        let bucket = sessions.join("--test-bucket--");
        fs::create_dir_all(&bucket).unwrap();
        let file = bucket.join("saved.jsonl");
        fs::write(&file, format!(
            "{{\"type\":\"session\",\"id\":\"saved\",\"cwd\":{}}}\n{{\"type\":\"message\",\"message\":{{\"role\":\"user\",\"content\":\"hello\"}}}}\n{{\"type\":\"session_info\",\"name\":\"Saved title\"}}\n",
            serde_json::to_string(&root.to_string_lossy()).unwrap()
        )).unwrap();
        let data = data.with_session_root(sessions);
        assert_eq!(data.session_dirs_for_workspace(&workspace_id).len(), 1);
        assert!(super::parse_session_header(&file).is_some());
        assert_eq!(
            data.read_saved_session_title(&workspace_id, "saved", &file.to_string_lossy())
                .unwrap(),
            Some("Saved title".to_string())
        );
        assert!(data
            .read_saved_session_title(&workspace_id, "other", &file.to_string_lossy())
            .is_err());
    }

    #[test]
    fn read_session_messages_prefers_verified_path_hint_over_bucket_rescan() {
        let temp = tempfile::tempdir().unwrap();
        let workspace = temp.path().join("workspace");
        let sessions = temp.path().join("sessions");
        fs::create_dir_all(&workspace).unwrap();
        let (data, workspace_id) = test_data(&workspace);
        let root = workspace.canonicalize().unwrap();
        let bucket = sessions.join("--test-bucket--");
        let nested = bucket.join("nested").join("saved.jsonl");
        fs::create_dir_all(nested.parent().unwrap()).unwrap();
        fs::write(
            &nested,
            format!(
                "{{\"type\":\"session\",\"id\":\"saved\",\"cwd\":{}}}\n{{\"type\":\"message\",\"id\":\"u1\",\"parentId\":null,\"message\":{{\"role\":\"user\",\"content\":\"hello\"}}}}\n",
                serde_json::to_string(&root.to_string_lossy()).unwrap()
            ),
        )
        .unwrap();
        let data = data.with_session_root(sessions);

        assert!(
            data.session_file_path(&workspace_id, "saved").is_none(),
            "the id rescan must not discover the nested hint file"
        );
        let messages = data
            .read_session_messages(&workspace_id, "saved", Some(&nested.to_string_lossy()))
            .unwrap();
        assert_eq!(messages.len(), 1);
        assert_eq!(messages[0]["content"], "hello");
    }

    /// An untrusted hint (wrong header id, or a path outside the workspace's
    /// bucket) must never fail the read: the host ignores it and falls back to
    /// its own id lookup, so authorization and correctness are unchanged.
    #[test]
    fn read_session_messages_ignores_untrusted_path_hint() {
        let temp = tempfile::tempdir().unwrap();
        let workspace = temp.path().join("workspace");
        let sessions = temp.path().join("sessions");
        fs::create_dir_all(&workspace).unwrap();
        let (data, workspace_id) = test_data(&workspace);
        let root = workspace.canonicalize().unwrap();
        let bucket = sessions.join("--test-bucket--");
        fs::create_dir_all(&bucket).unwrap();
        let cwd = serde_json::to_string(&root.to_string_lossy()).unwrap();
        fs::write(
            bucket.join("saved.jsonl"),
            format!(
                "{{\"type\":\"session\",\"id\":\"saved\",\"cwd\":{cwd}}}\n{{\"type\":\"message\",\"id\":\"u1\",\"parentId\":null,\"message\":{{\"role\":\"user\",\"content\":\"real\"}}}}\n"
            ),
        )
        .unwrap();
        // A file with the wrong header id, inside the bucket.
        fs::write(
            bucket.join("other.jsonl"),
            format!(
                "{{\"type\":\"session\",\"id\":\"other\",\"cwd\":{cwd}}}\n{{\"type\":\"message\",\"id\":\"u1\",\"parentId\":null,\"message\":{{\"role\":\"user\",\"content\":\"decoy\"}}}}\n"
            ),
        )
        .unwrap();
        // A file outside the bucket that does carry the requested id.
        let outside = temp.path().join("outside.jsonl");
        fs::write(
            &outside,
            format!(
                "{{\"type\":\"session\",\"id\":\"saved\",\"cwd\":{cwd}}}\n{{\"type\":\"message\",\"id\":\"u1\",\"parentId\":null,\"message\":{{\"role\":\"user\",\"content\":\"outside\"}}}}\n"
            ),
        )
        .unwrap();
        let data = data.with_session_root(sessions);

        for hint in [
            bucket.join("other.jsonl").to_string_lossy().into_owned(),
            outside.to_string_lossy().into_owned(),
            "/etc/passwd".to_string(),
        ] {
            let messages = data
                .read_session_messages(&workspace_id, "saved", Some(&hint))
                .unwrap_or_else(|error| panic!("hint {hint} must fall back: {error:?}"));
            assert_eq!(messages.len(), 1, "hint {hint}");
            assert_eq!(messages[0]["content"], "real", "hint {hint}");
        }
    }

    /// A retained runtime session file only needs root containment and a
    /// `.jsonl` shape: temporary runtimes never match a header id, and the
    /// value feeds display summaries, never authorization.
    #[test]
    fn canonical_session_file_requires_root_containment_and_jsonl() {
        let temp = tempfile::tempdir().unwrap();
        let workspace = temp.path().join("workspace");
        let sessions = temp.path().join("sessions");
        fs::create_dir_all(&workspace).unwrap();
        let (data, _) = test_data(&workspace);
        let data = data.with_session_root(sessions.clone());
        fs::create_dir_all(&sessions).unwrap();
        let good = sessions.join("ok.jsonl");
        fs::write(&good, "{\"type\":\"session\",\"id\":\"a\"}\n").unwrap();
        let not_jsonl = sessions.join("notes.txt");
        fs::write(&not_jsonl, "x").unwrap();
        let outside = temp.path().join("outside.jsonl");
        fs::write(&outside, "{\"type\":\"session\",\"id\":\"a\"}\n").unwrap();

        assert_eq!(
            data.canonical_session_file(&good.to_string_lossy()),
            good.canonicalize().ok()
        );
        assert!(data
            .canonical_session_file(&not_jsonl.to_string_lossy())
            .is_none());
        assert!(data
            .canonical_session_file(&outside.to_string_lossy())
            .is_none());
        assert!(data.canonical_session_file("/etc/passwd").is_none());
        assert!(data.canonical_session_file("").is_none());
    }

    #[test]
    fn record_pi_session_bucket_uses_pi_authority() {
        let temp = tempfile::tempdir().unwrap();
        let workspace = temp.path().join("workspace");
        fs::create_dir_all(&workspace).unwrap();
        let db = temp.path().join("metadata.sqlite3");
        let sessions = temp.path().join("sessions");
        fs::create_dir_all(&sessions).unwrap();
        let metadata = Arc::new(Mutex::new(MetadataStore::open(&db).unwrap()));
        let (row, _) = metadata.lock().unwrap().add_workspace(&workspace).unwrap();
        let data = HostDataPlane::new(metadata).with_session_root(sessions);

        assert!(data
            .record_pi_session_bucket(
                &row.workspace_id,
                "/home/user/.pi/agent/sessions/--pi-returned-bucket--/chat.jsonl",
            )
            .unwrap());
        assert!(data
            .record_pi_session_bucket(
                &row.workspace_id,
                "/home/user/.pi/agent/sessions/--another-bucket--/chat.jsonl",
            )
            .unwrap());
        assert_eq!(
            data.session_bucket_for_workspace(&row.workspace_id)
                .and_then(|path| path
                    .file_name()
                    .map(|name| name.to_string_lossy().into_owned())),
            Some("--another-bucket--".to_string())
        );
    }
    /// A workspace whose Pi session bucket has not been recorded yet has an
    /// UNKNOWN session count, not an empty one. Reporting `Some(0)` here makes
    /// the sidebar latch a false zero forever (`typeof sessionCount ===
    /// "number"` short-circuits every later refresh), which is exactly the
    /// cold-start bug the awaited post-spawn bucket write used to prevent.
    /// Recording the bucket asynchronously is only safe while this reports
    /// unknown.
    #[test]
    fn unrecorded_session_bucket_reports_unknown_count_not_zero() {
        let temp = tempfile::tempdir().unwrap();
        let workspace = temp.path().join("workspace");
        fs::create_dir_all(&workspace).unwrap();
        let db = temp.path().join("metadata.sqlite3");
        let sessions = temp.path().join("sessions");
        fs::create_dir_all(&sessions).unwrap();
        let metadata = Arc::new(Mutex::new(MetadataStore::open(&db).unwrap()));
        let (row, _) = metadata.lock().unwrap().add_workspace(&workspace).unwrap();
        let data = HostDataPlane::new(metadata).with_session_root(sessions);
        assert!(
            data.session_bucket_for_workspace(&row.workspace_id)
                .is_none(),
            "fixture must leave the bucket unrecorded"
        );

        for count_only in [true, false] {
            let (dir_name, sessions, session_count) =
                bucket_parts(&data, &row.workspace_id, count_only);
            assert_eq!(dir_name, None);
            assert!(sessions.is_empty());
            assert_eq!(
                session_count, None,
                "an unrecorded bucket must read as unknown, not zero (count_only={count_only})"
            );
        }
    }

    /// A registry row plus a hermetic session root, with NO recorded bucket —
    /// the state a project is in the moment the user adds it.
    struct DetectionFixture {
        _db: Arc<Mutex<MetadataStore>>,
        workspace_id: String,
        workspace: std::path::PathBuf,
        sessions: std::path::PathBuf,
        data: HostDataPlane,
    }

    fn detection_fixture(temp: &Path) -> DetectionFixture {
        let workspace = temp.join("workspace");
        fs::create_dir_all(&workspace).unwrap();
        let workspace = workspace.canonicalize().unwrap();
        let sessions = temp.join("sessions");
        fs::create_dir_all(&sessions).unwrap();
        let db = temp.join("metadata.sqlite3");
        let metadata = Arc::new(Mutex::new(MetadataStore::open(&db).unwrap()));
        let (row, _) = metadata.lock().unwrap().add_workspace(&workspace).unwrap();
        let data = HostDataPlane::new(metadata.clone()).with_session_root(sessions.clone());
        DetectionFixture {
            _db: metadata,
            workspace_id: row.workspace_id,
            workspace,
            sessions,
            data,
        }
    }

    /// One Pi-written session file: header (the identity Pi encodes) plus a
    /// user message so the sidebar classification keeps it.
    fn write_history_session(bucket: &Path, id: &str, cwd: &Path) {
        let cwd = serde_json::to_string(&cwd.to_string_lossy()).unwrap();
        fs::write(
            bucket.join(format!("2026-01-01T00-00-00-000Z_{id}.jsonl")),
            format!(
                "{{\"type\":\"session\",\"id\":\"{id}\",\"timestamp\":\"2026-01-01T00:00:00.000Z\",\"cwd\":{cwd}}}\n\
                 {{\"type\":\"message\",\"id\":\"m-{id}\",\"parentId\":null,\"message\":{{\"role\":\"user\",\"content\":\"hello\"}}}}\n"
            ),
        )
        .unwrap();
    }

    /// A project whose history is split across two directories (Pi encodes a
    /// lexical cwd, so `/tmp/x` and `/private/tmp/x` are two): every owned
    /// directory is searched, and the by-path form accepts the alias one.
    #[test]
    fn a_second_owned_directory_is_searchable_and_openable() {
        let temp = tempfile::tempdir().unwrap();
        let fixture = detection_fixture(temp.path());
        let primary = fixture.sessions.join("--primary--");
        let alias = fixture.sessions.join("--alias--");
        fs::create_dir_all(&primary).unwrap();
        fs::create_dir_all(&alias).unwrap();
        write_history_session(&primary, "sess-primary", &fixture.workspace);
        write_history_session(&alias, "sess-alias", &fixture.workspace);
        let metadata = fixture._db.clone();
        metadata
            .lock()
            .unwrap()
            .set_workspace_session_bucket_from_pi(&fixture.workspace_id, "--primary--")
            .unwrap();
        metadata
            .lock()
            .unwrap()
            .add_workspace_session_dir(&fixture.workspace_id, "--alias--")
            .unwrap();

        assert_eq!(
            fixture
                .data
                .session_dirs_for_workspace(&fixture.workspace_id),
            vec![
                primary.canonicalize().unwrap(),
                alias.canonicalize().unwrap()
            ]
        );
        let alias_file = alias.join("2026-01-01T00-00-00-000Z_sess-alias.jsonl");
        assert_eq!(
            fixture
                .data
                .session_file_path(&fixture.workspace_id, "sess-alias"),
            Some(alias_file.canonicalize().unwrap())
        );
        assert_eq!(
            fixture.data.session_file_path_by_path(
                &fixture.workspace_id,
                "sess-alias",
                &alias_file.to_string_lossy(),
            ),
            Some(alias_file.canonicalize().unwrap())
        );
    }

    /// Two files claiming one session id are a conflict: no silent pick, and
    /// the transcript read says so instead of serving an arbitrary one.
    #[test]
    fn a_duplicate_session_id_in_one_bucket_is_a_conflict_not_a_guess() {
        let temp = tempfile::tempdir().unwrap();
        let fixture = detection_fixture(temp.path());
        let bucket = fixture.sessions.join("--first--");
        fs::create_dir_all(&bucket).unwrap();
        let first = bucket.join("2026-01-01T00-00-00-000Z_sess-dup.jsonl");
        write_history_session(&bucket, "sess-dup", &fixture.workspace);
        fs::copy(
            &first,
            bucket.join("2026-01-02T00-00-00-000Z_sess-dup.jsonl"),
        )
        .unwrap();
        fixture
            ._db
            .lock()
            .unwrap()
            .set_workspace_session_bucket_from_pi(&fixture.workspace_id, "--first--")
            .unwrap();
        assert_eq!(
            fixture
                .data
                .session_file_lookup(&fixture.workspace_id, "sess-dup"),
            Err(super::SessionLookupError::Duplicate)
        );
        assert_eq!(
            fixture
                .data
                .session_file_path(&fixture.workspace_id, "sess-dup"),
            None
        );
    }

    #[test]
    fn a_duplicate_session_id_is_a_conflict_not_a_guess() {
        let temp = tempfile::tempdir().unwrap();
        let fixture = detection_fixture(temp.path());
        let first = fixture.sessions.join("--first--");
        let second = fixture.sessions.join("--second--");
        fs::create_dir_all(&first).unwrap();
        fs::create_dir_all(&second).unwrap();
        write_history_session(&first, "sess-dup", &fixture.workspace);
        write_history_session(&second, "sess-dup", &fixture.workspace);
        let metadata = fixture._db.clone();
        metadata
            .lock()
            .unwrap()
            .set_workspace_session_bucket_from_pi(&fixture.workspace_id, "--first--")
            .unwrap();
        metadata
            .lock()
            .unwrap()
            .add_workspace_session_dir(&fixture.workspace_id, "--second--")
            .unwrap();

        assert_eq!(
            fixture
                .data
                .session_file_lookup(&fixture.workspace_id, "sess-dup"),
            Err(super::SessionLookupError::Duplicate)
        );
        assert_eq!(
            fixture
                .data
                .session_file_path(&fixture.workspace_id, "sess-dup"),
            None
        );
        let error = fixture
            .data
            .read_session_messages(&fixture.workspace_id, "sess-dup", None)
            .expect_err("a duplicate id must not serve a transcript");
        assert!(
            format!("{error:?}").contains("more than one history directory"),
            "explicit conflict expected, got {error:?}"
        );
    }

    /// A colliding directory can hold another project's session; the by-id
    /// path must verify the header cwd before handing out a transcript.
    #[test]
    fn a_foreign_session_in_a_shared_directory_is_not_readable() {
        let temp = tempfile::tempdir().unwrap();
        let fixture = detection_fixture(temp.path());
        let other = temp.path().join("other");
        fs::create_dir_all(&other).unwrap();
        let other = other.canonicalize().unwrap();
        let shared = fixture.sessions.join("--shared--");
        fs::create_dir_all(&shared).unwrap();
        write_history_session(&shared, "sess-foreign", &other);
        fixture
            .data
            .record_pi_session_bucket(
                &fixture.workspace_id,
                "/home/user/.pi/agent/sessions/--shared--/x.jsonl",
            )
            .unwrap();

        assert_eq!(
            fixture
                .data
                .session_file_lookup(&fixture.workspace_id, "sess-foreign"),
            Err(super::SessionLookupError::NotFound)
        );
        assert_eq!(
            fixture.data.session_file_path_by_path(
                &fixture.workspace_id,
                "sess-foreign",
                &shared
                    .join("2026-01-01T00-00-00-000Z_sess-foreign.jsonl")
                    .to_string_lossy(),
            ),
            None
        );
    }

    #[test]
    fn encode_session_dir_name_matches_pis_own_formula() {
        assert_eq!(
            super::encode_session_dir_name(Path::new("/Users/lin/work/pi-code")),
            "--Users-lin-work-pi-code--"
        );
        assert_eq!(
            super::encode_session_dir_name(Path::new("/tmp/scratch:1")),
            "--tmp-scratch-1--"
        );
        // Windows spelling as Pi's Node process sees it (`process.cwd()` has
        // no `\\?\` verbatim prefix).
        assert_eq!(
            super::encode_session_dir_name(Path::new(r"C:\Users\lin\app")),
            "--C--Users-lin-app--"
        );
    }

    /// The field bug: a project added with existing Pi history must LIST and
    /// OPEN that history without a probe runtime, so the directory Pi already
    /// wrote is registered at add time.
    #[test]
    fn discovery_records_the_existing_pi_directory_so_its_history_opens() {
        let temp = tempfile::tempdir().unwrap();
        let fixture = detection_fixture(temp.path());
        let bucket_name = super::encode_session_dir_name(&fixture.workspace);
        let bucket = fixture.sessions.join(&bucket_name);
        fs::create_dir_all(&bucket).unwrap();
        write_history_session(&bucket, "sess-1", &fixture.workspace);

        let discovery = fixture
            .data
            .discover_workspace_session_dirs(&fixture.workspace_id)
            .unwrap();
        assert!(discovery.complete);
        assert_eq!(discovery.dir_names, vec![bucket_name.clone()]);

        // The read path now lists the history (sidebar counts + Open dialog).
        let (dir_name, listed, count) = bucket_parts(&fixture.data, &fixture.workspace_id, false);
        assert_eq!(dir_name.as_deref(), Some(bucket_name.as_str()));
        assert_eq!(count, Some(1));
        assert_eq!(listed[0]["id"], "sess-1");

        // ...and the transcript/open path resolves inside the recorded directory.
        let session_file = bucket.join("2026-01-01T00-00-00-000Z_sess-1.jsonl");
        let canonical_session = session_file.canonicalize().unwrap();
        assert_eq!(
            fixture
                .data
                .session_file_path(&fixture.workspace_id, "sess-1"),
            Some(canonical_session.clone())
        );
        assert_eq!(
            fixture.data.session_file_path_by_path(
                &fixture.workspace_id,
                "sess-1",
                &session_file.to_string_lossy(),
            ),
            Some(canonical_session)
        );

        // A second pass is idempotent.
        let again = fixture
            .data
            .discover_workspace_session_dirs(&fixture.workspace_id)
            .unwrap();
        assert_eq!(again.dir_names, vec![bucket_name]);
    }

    /// A COMPLETED scan that finds nothing is proof of "no history": the
    /// canonical name is recorded and the project reads as 0 sessions. Unknown
    /// is reserved for a scan that could not finish (see the unreadable test).
    #[test]
    fn a_completed_scan_without_history_reports_zero_not_unknown() {
        let temp = tempfile::tempdir().unwrap();
        let fixture = detection_fixture(temp.path());
        let discovery = fixture
            .data
            .discover_workspace_session_dirs(&fixture.workspace_id)
            .unwrap();
        assert!(discovery.complete);
        assert!(discovery.dir_names.is_empty());
        let (dir_name, listed, count) = bucket_parts(&fixture.data, &fixture.workspace_id, false);
        assert_eq!(
            dir_name,
            Some(super::encode_session_dir_name(&fixture.workspace))
        );
        assert!(listed.is_empty());
        assert_eq!(count, Some(0), "proven empty history, not unknown");
    }

    /// Invalid session files are skipped and do not prevent an empty result.
    #[test]
    fn an_invalid_file_is_skipped_and_empty_history_is_reported() {
        let temp = tempfile::tempdir().unwrap();
        let fixture = detection_fixture(temp.path());
        let bucket = fixture
            .sessions
            .join(super::encode_session_dir_name(&fixture.workspace));
        fs::create_dir_all(&bucket).unwrap();
        let broken = bucket.join("broken.jsonl");
        fs::write(&broken, "not json\n").unwrap();
        let discovery = fixture
            .data
            .discover_workspace_session_dirs(&fixture.workspace_id)
            .unwrap();
        assert!(discovery.complete, "invalid session files are skipped");
        assert_eq!(
            fixture
                .data
                .session_dir_names_for_workspace(&fixture.workspace_id),
            vec![super::encode_session_dir_name(&fixture.workspace)],
            "an empty result records the workspace's default bucket"
        );
        let (dir_name, _, count) = bucket_parts(&fixture.data, &fixture.workspace_id, false);
        assert_eq!(
            dir_name,
            Some(super::encode_session_dir_name(&fixture.workspace))
        );
        assert_eq!(count, Some(0));
    }

    /// Invalid headers do not hide verified history or mark the scan incomplete.
    #[test]
    fn a_broken_header_beside_a_verified_session_keeps_that_history() {
        let temp = tempfile::tempdir().unwrap();
        let fixture = detection_fixture(temp.path());
        let bucket_name = super::encode_session_dir_name(&fixture.workspace);
        let bucket = fixture.sessions.join(&bucket_name);
        fs::create_dir_all(&bucket).unwrap();
        write_history_session(&bucket, "sess-1", &fixture.workspace);
        fs::write(bucket.join("broken.jsonl"), "not json\n").unwrap();

        let discovery = fixture
            .data
            .discover_workspace_session_dirs(&fixture.workspace_id)
            .unwrap();
        assert!(
            discovery.complete,
            "invalid session files do not make the scan incomplete"
        );
        assert_eq!(
            discovery.dir_names,
            vec![bucket_name.clone()],
            "file-by-file proof of ownership survives a bad neighbour"
        );
        assert_eq!(
            fixture
                .data
                .session_dir_names_for_workspace(&fixture.workspace_id),
            vec![bucket_name.clone()],
            "the verified directory must be registered, not dropped"
        );

        // Open shows the known history and skips the invalid session file.
        let (_, bucket_sessions, bucket_count) = fixture
            .data
            .read_workspace_session_bucket(&fixture.workspace_id, false)
            .unwrap();
        assert_eq!(bucket_sessions.len(), 1);
        assert_eq!(bucket_sessions[0]["id"], "sess-1");
        assert_eq!(
            bucket_count,
            Some(1),
            "the invalid neighbour must not mark the result incomplete (unknown count)"
        );

        // Opening the proven session works without a probe runtime.
        assert!(fixture
            .data
            .session_file_path(&fixture.workspace_id, "sess-1")
            .is_some());
    }

    /// A foreign directory is not claimed even when it contains invalid files.
    #[test]
    fn a_broken_header_never_turns_a_foreign_directory_into_ours() {
        let temp = tempfile::tempdir().unwrap();
        let fixture = detection_fixture(temp.path());
        let other = temp.path().join("other");
        fs::create_dir_all(&other).unwrap();
        let other = other.canonicalize().unwrap();
        let bucket = fixture
            .sessions
            .join(super::encode_session_dir_name(&fixture.workspace));
        fs::create_dir_all(&bucket).unwrap();
        write_history_session(&bucket, "foreign", &other);
        fs::write(bucket.join("broken.jsonl"), "not json\n").unwrap();

        let discovery = fixture
            .data
            .discover_workspace_session_dirs(&fixture.workspace_id)
            .unwrap();
        assert!(discovery.complete, "invalid files are skipped");
        assert!(discovery.dir_names.is_empty(), "foreign dir is not ours");
        assert_eq!(
            fixture
                .data
                .session_dir_names_for_workspace(&fixture.workspace_id),
            vec![super::encode_session_dir_name(&fixture.workspace)],
            "empty history records only the default bucket"
        );
        let (dir_name, _, count) = bucket_parts(&fixture.data, &fixture.workspace_id, false);
        assert_eq!(
            dir_name,
            Some(super::encode_session_dir_name(&fixture.workspace))
        );
        assert_eq!(count, Some(0));
        assert_eq!(
            fixture
                .data
                .session_file_path(&fixture.workspace_id, "foreign"),
            None
        );
    }

    /// Invalid headers in other directories do not affect verified history.
    #[test]
    fn an_unproven_sibling_directory_keeps_the_scan_incomplete() {
        let temp = tempfile::tempdir().unwrap();
        let fixture = detection_fixture(temp.path());
        let bucket_name = super::encode_session_dir_name(&fixture.workspace);
        let bucket = fixture.sessions.join(&bucket_name);
        fs::create_dir_all(&bucket).unwrap();
        write_history_session(&bucket, "sess-1", &fixture.workspace);
        let unproven = fixture.sessions.join("--unproven--");
        fs::create_dir_all(&unproven).unwrap();
        fs::write(unproven.join("broken.jsonl"), "not json\n").unwrap();

        let discovery = fixture
            .data
            .discover_workspace_session_dirs(&fixture.workspace_id)
            .unwrap();
        assert!(discovery.complete, "invalid sibling files are skipped");
        assert_eq!(discovery.dir_names, vec![bucket_name]);
        assert_eq!(
            bucket_parts(&fixture.data, &fixture.workspace_id, false).2,
            Some(1),
            "the registered set is counted exactly"
        );
    }

    /// A brand-new install has NO session root at all. That is "no history",
    /// not "the scan failed": a missing engine directory must never turn into
    /// an incomplete-result warning (Dr. Lin 2026-12-02 acceptance finding).
    #[test]
    fn a_missing_session_root_is_completed_empty_history_not_incomplete() {
        let temp = tempfile::tempdir().unwrap();
        let fixture = detection_fixture(temp.path());
        // A root that was never created: the fresh-install state.
        let missing_root = temp.path().join("never-created-sessions");
        assert!(!missing_root.exists());
        let data = fixture.data.clone().with_session_root(missing_root);
        let discovery = data
            .discover_workspace_session_dirs(&fixture.workspace_id)
            .unwrap();
        assert!(
            discovery.complete,
            "a missing engine root is empty, not unreadable"
        );
        assert!(discovery.dir_names.is_empty());
        // ...and the project reads as a proven 0, not as "not registered yet".
        assert_eq!(bucket_parts(&data, &fixture.workspace_id, false).2, Some(0));
    }

    /// Permission/I-O failure on the root is NOT absence: nothing is recorded
    /// and the caller must report an incomplete result.
    #[cfg(unix)]
    #[test]
    fn an_unreadable_session_root_is_incomplete_and_records_nothing() {
        use std::os::unix::fs::PermissionsExt;
        let temp = tempfile::tempdir().unwrap();
        let fixture = detection_fixture(temp.path());
        let bucket = fixture
            .sessions
            .join(super::encode_session_dir_name(&fixture.workspace));
        fs::create_dir_all(&bucket).unwrap();
        write_history_session(&bucket, "sess-1", &fixture.workspace);
        fs::set_permissions(&fixture.sessions, fs::Permissions::from_mode(0o000)).unwrap();
        let discovery = fixture
            .data
            .discover_workspace_session_dirs(&fixture.workspace_id)
            .unwrap();
        fs::set_permissions(&fixture.sessions, fs::Permissions::from_mode(0o755)).unwrap();
        assert!(!discovery.complete, "unreadable root must be incomplete");
        assert!(discovery.dir_names.is_empty());
        assert_eq!(
            fixture
                .data
                .session_dir_names_for_workspace(&fixture.workspace_id),
            Vec::<String>::new()
        );
    }

    /// A directory that vanishes between readdir and use is a race, not hidden
    /// history: it must not downgrade the whole scan to incomplete.
    #[cfg(unix)]
    #[test]
    fn a_vanished_entry_during_the_scan_is_skipped_not_incomplete() {
        let temp = tempfile::tempdir().unwrap();
        let fixture = detection_fixture(temp.path());
        let bucket_name = super::encode_session_dir_name(&fixture.workspace);
        let bucket = fixture.sessions.join(&bucket_name);
        fs::create_dir_all(&bucket).unwrap();
        write_history_session(&bucket, "sess-1", &fixture.workspace);
        // A dangling symlink is exactly what a concurrent delete leaves behind.
        std::os::unix::fs::symlink(
            bucket.join("deleted-target.jsonl"),
            bucket.join("gone.jsonl"),
        )
        .unwrap();
        let discovery = fixture
            .data
            .discover_workspace_session_dirs(&fixture.workspace_id)
            .unwrap();
        assert!(
            discovery.complete,
            "a vanished entry is a race, not a failure"
        );
        assert_eq!(discovery.dir_names, vec![bucket_name]);
    }

    /// A per-entry readdir error is NOT silently dropped: it makes the result
    /// incomplete.
    #[cfg(unix)]
    #[test]
    fn an_unreadable_subdirectory_is_incomplete() {
        use std::os::unix::fs::PermissionsExt;
        let temp = tempfile::tempdir().unwrap();
        let fixture = detection_fixture(temp.path());
        let locked = fixture.sessions.join("--locked--");
        fs::create_dir_all(&locked).unwrap();
        fs::set_permissions(&locked, fs::Permissions::from_mode(0o000)).unwrap();
        let discovery = fixture
            .data
            .discover_workspace_session_dirs(&fixture.workspace_id)
            .unwrap();
        fs::set_permissions(&locked, fs::Permissions::from_mode(0o755)).unwrap();
        assert!(
            !discovery.complete,
            "an unreadable directory proves nothing"
        );
        assert!(discovery.dir_names.is_empty());
    }

    /// Count mode must skip a vanished file (race) but never present an
    /// unreadable one as a proven count.
    #[cfg(unix)]
    #[test]
    fn count_mode_separates_vanished_files_from_unreadable_ones() {
        use std::os::unix::fs::PermissionsExt;
        let temp = tempfile::tempdir().unwrap();
        let fixture = detection_fixture(temp.path());
        let bucket_name = super::encode_session_dir_name(&fixture.workspace);
        let bucket = fixture.sessions.join(&bucket_name);
        fs::create_dir_all(&bucket).unwrap();
        write_history_session(&bucket, "sess-1", &fixture.workspace);
        fixture
            .data
            .record_pi_session_bucket(
                &fixture.workspace_id,
                &format!("/x/.pi/agent/sessions/{bucket_name}/s.jsonl"),
            )
            .unwrap();
        std::os::unix::fs::symlink(bucket.join("gone-target.jsonl"), bucket.join("gone.jsonl"))
            .unwrap();
        let vanished = bucket_parts(&fixture.data, &fixture.workspace_id, true);
        assert_eq!(vanished.2, Some(1), "the vanished entry is not counted");

        let locked = bucket.join("locked.jsonl");
        write_history_session(&bucket, "sess-2", &fixture.workspace);
        fs::rename(
            bucket.join("2026-01-01T00-00-00-000Z_sess-2.jsonl"),
            &locked,
        )
        .unwrap();
        fs::set_permissions(&locked, fs::Permissions::from_mode(0o000)).unwrap();
        let unreadable = bucket_parts(&fixture.data, &fixture.workspace_id, true);
        fs::set_permissions(&locked, fs::Permissions::from_mode(0o644)).unwrap();
        assert_eq!(
            unreadable.2, None,
            "an unreadable file means the count is unknown, never a number"
        );
    }

    /// A `.jsonl` symlink pointing outside the owned directory is not our
    /// history: it must not be listed or counted.
    #[cfg(unix)]
    #[test]
    fn a_symlinked_session_file_escaping_the_directory_is_never_listed() {
        let temp = tempfile::tempdir().unwrap();
        let fixture = detection_fixture(temp.path());
        let bucket_name = super::encode_session_dir_name(&fixture.workspace);
        let bucket = fixture.sessions.join(&bucket_name);
        fs::create_dir_all(&bucket).unwrap();
        write_history_session(&bucket, "sess-1", &fixture.workspace);
        let outside = temp.path().join("outside.jsonl");
        write_history_session(temp.path(), "escaping", &fixture.workspace);
        fs::rename(
            temp.path().join("2026-01-01T00-00-00-000Z_escaping.jsonl"),
            &outside,
        )
        .unwrap();
        std::os::unix::fs::symlink(&outside, bucket.join("escape.jsonl")).unwrap();
        fixture
            .data
            .record_pi_session_bucket(
                &fixture.workspace_id,
                &format!("/x/.pi/agent/sessions/{bucket_name}/s.jsonl"),
            )
            .unwrap();
        let (_, listed, count) = bucket_parts(&fixture.data, &fixture.workspace_id, false);
        assert_eq!(listed.len(), 1, "only the real file is listed: {listed:?}");
        assert_eq!(count, Some(1));
        assert_eq!(
            bucket_parts(&fixture.data, &fixture.workspace_id, true).2,
            Some(1),
            "the escaping symlink is not counted"
        );
        assert_eq!(
            fixture
                .data
                .session_file_path(&fixture.workspace_id, "escaping"),
            None
        );
    }

    /// An empty Pi directory holds no sessions of ours: a completed scan says 0.
    #[test]
    fn an_empty_pi_directory_reads_as_zero_sessions() {
        let temp = tempfile::tempdir().unwrap();
        let fixture = detection_fixture(temp.path());
        let bucket_name = super::encode_session_dir_name(&fixture.workspace);
        fs::create_dir_all(fixture.sessions.join(&bucket_name)).unwrap();
        let discovery = fixture
            .data
            .discover_workspace_session_dirs(&fixture.workspace_id)
            .unwrap();
        assert!(discovery.complete);
        assert!(discovery.dir_names.is_empty());
        assert_eq!(
            bucket_parts(&fixture.data, &fixture.workspace_id, false).2,
            Some(0)
        );
    }

    /// Encoding is lossy (`/a/b-c` and `/a/b/c` fold to one name): a directory
    /// holding only ANOTHER project's sessions is not claimed for this one, and
    /// this project's listing stays empty.
    #[test]
    fn a_directory_holding_another_projects_sessions_is_not_claimed() {
        let temp = tempfile::tempdir().unwrap();
        let fixture = detection_fixture(temp.path());
        let other = temp.path().join("other");
        fs::create_dir_all(&other).unwrap();
        let other = other.canonicalize().unwrap();
        let bucket = fixture
            .sessions
            .join(super::encode_session_dir_name(&fixture.workspace));
        fs::create_dir_all(&bucket).unwrap();
        write_history_session(&bucket, "foreign", &other);

        let discovery = fixture
            .data
            .discover_workspace_session_dirs(&fixture.workspace_id)
            .unwrap();
        assert!(discovery.complete);
        assert!(discovery.dir_names.is_empty(), "foreign dir is not ours");
        let (_, listed, count) = bucket_parts(&fixture.data, &fixture.workspace_id, false);
        assert!(listed.is_empty());
        assert_eq!(count, Some(0));
    }

    /// Pi's own report wins for the primary column; discovery only appends.
    #[test]
    fn discovery_never_overrides_the_bucket_pi_reported() {
        let temp = tempfile::tempdir().unwrap();
        let fixture = detection_fixture(temp.path());
        let bucket_name = super::encode_session_dir_name(&fixture.workspace);
        let bucket = fixture.sessions.join(&bucket_name);
        fs::create_dir_all(&bucket).unwrap();
        write_history_session(&bucket, "sess-1", &fixture.workspace);
        fixture
            .data
            .record_pi_session_bucket(
                &fixture.workspace_id,
                "/home/user/.pi/agent/sessions/--pi-returned-bucket--/chat.jsonl",
            )
            .unwrap();
        fixture
            .data
            .discover_workspace_session_dirs(&fixture.workspace_id)
            .unwrap();
        assert_eq!(
            fixture
                .data
                .session_bucket_for_workspace(&fixture.workspace_id)
                .and_then(|path| path
                    .file_name()
                    .map(|name| name.to_string_lossy().into_owned())),
            Some("--pi-returned-bucket--".to_string()),
            "the primary column keeps Pi's report"
        );
        // ...and the discovered alias directory is still appended for reading.
        assert_eq!(
            fixture
                .data
                .session_dir_names_for_workspace(&fixture.workspace_id),
            vec!["--pi-returned-bucket--".to_string(), bucket_name]
        );
    }

    /// A bucket name inside the root can still be a symlink out of it.
    #[test]
    fn a_symlinked_directory_never_enters_the_owned_set() {
        let temp = tempfile::tempdir().unwrap();
        let fixture = detection_fixture(temp.path());
        let outside = temp.path().join("outside");
        fs::create_dir_all(&outside).unwrap();
        write_history_session(&outside, "sess-1", &fixture.workspace);
        #[cfg(unix)]
        std::os::unix::fs::symlink(
            &outside,
            fixture
                .sessions
                .join(super::encode_session_dir_name(&fixture.workspace)),
        )
        .unwrap();
        let discovery = fixture
            .data
            .discover_workspace_session_dirs(&fixture.workspace_id)
            .unwrap();
        assert!(
            discovery.dir_names.is_empty(),
            "no directory outside the root"
        );
        assert_eq!(
            fixture
                .data
                .session_dirs_for_workspace(&fixture.workspace_id),
            Vec::<std::path::PathBuf>::new()
        );
        assert_eq!(
            fixture
                .data
                .session_file_path(&fixture.workspace_id, "sess-1"),
            None,
            "a symlinked directory must not serve a transcript"
        );
    }

    /// macOS aliases: a terminal Pi started in `/tmp/x` writes `--tmp-x--`
    /// while the registry holds `/private/tmp/x`. The HEADER decides, so the
    /// alias directory is found even though its name cannot be derived.
    #[cfg(target_os = "macos")]
    #[test]
    fn an_alias_spelling_directory_is_discovered() {
        let temp = tempfile::tempdir().unwrap();
        let fixture = detection_fixture(temp.path());
        let Ok(alias) = fixture
            .workspace
            .strip_prefix("/private")
            .map(|rest| std::path::Path::new("/").join(rest))
        else {
            panic!("tempdirs are canonical /private paths on macOS");
        };
        assert_eq!(alias.canonicalize().unwrap(), fixture.workspace);
        let bucket_name = super::encode_session_dir_name(&alias);
        assert_ne!(
            bucket_name,
            super::encode_session_dir_name(&fixture.workspace),
            "the alias must be a DIFFERENT directory name"
        );
        let bucket = fixture.sessions.join(&bucket_name);
        fs::create_dir_all(&bucket).unwrap();
        write_history_session(&bucket, "sess-alias", &alias);
        let discovery = fixture
            .data
            .discover_workspace_session_dirs(&fixture.workspace_id)
            .unwrap();
        assert!(discovery.complete);
        assert_eq!(discovery.dir_names, vec![bucket_name]);
    }

    /// Two verified directories are BOTH recorded and merged: no guessing, no
    /// half-visible history.
    #[cfg(target_os = "macos")]
    #[test]
    fn two_historical_directories_are_both_recorded_and_merged() {
        let temp = tempfile::tempdir().unwrap();
        let fixture = detection_fixture(temp.path());
        let alias = fixture
            .workspace
            .strip_prefix("/private")
            .map(|rest| std::path::Path::new("/").join(rest))
            .unwrap();
        for (spelling, id) in [
            (&fixture.workspace, "sess-canonical"),
            (&alias, "sess-alias"),
        ] {
            let bucket = fixture
                .sessions
                .join(super::encode_session_dir_name(spelling));
            fs::create_dir_all(&bucket).unwrap();
            write_history_session(&bucket, id, spelling);
        }
        let discovery = fixture
            .data
            .discover_workspace_session_dirs(&fixture.workspace_id)
            .unwrap();
        assert!(discovery.complete);
        assert_eq!(discovery.dir_names.len(), 2);
        let (_, listed, count) = bucket_parts(&fixture.data, &fixture.workspace_id, false);
        assert_eq!(count, Some(2));
        assert_eq!(listed.len(), 2);
        for id in ["sess-canonical", "sess-alias"] {
            assert!(
                fixture
                    .data
                    .session_file_path(&fixture.workspace_id, id)
                    .is_some(),
                "{id} must open from its own directory"
            );
        }
    }

    #[test]
    fn append_session_info_name_appends_a_valid_record() {
        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let session_file = std::env::temp_dir().join(format!("picot-p4-rename-{nonce}.jsonl"));
        fs::write(&session_file, "{\"type\":\"session\",\"id\":\"a\"}\n").unwrap();

        let (data, workspace_id) = test_data(std::path::Path::new("/"));
        let _ = workspace_id;
        data.append_session_info_name(&session_file, "Renamed")
            .unwrap();

        let content = fs::read_to_string(&session_file).unwrap();
        let last = content.lines().last().unwrap();
        let record: serde_json::Value = serde_json::from_str(last).unwrap();
        assert_eq!(record["type"], "session_info");
        assert_eq!(record["name"], "Renamed");
        let _ = fs::remove_file(&session_file);
    }

    /// A rename record must be a real tree entry: Pi resolves the leaf from the
    /// file's newest entry, so a bare `{type,name}` record (the pre-2026-09-24
    /// shape) leaves the tip id-less and Pi's next resume appends a fresh root
    /// instead — orphaning the whole prior lineage from the transcript.
    #[test]
    fn append_session_info_name_links_the_new_record_to_the_current_tip() {
        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let session_file = std::env::temp_dir().join(format!("picot-rename-tip-{nonce}.jsonl"));
        fs::write(
            &session_file,
            concat!(
                "{\"type\":\"session\",\"id\":\"hdr\"}\n",
                "{\"type\":\"model_change\",\"id\":\"aaaa1111\",\"parentId\":null,\"timestamp\":\"2026-09-11T09:11:33.397Z\"}\n",
                "{\"type\":\"message\",\"id\":\"bbbb2222\",\"parentId\":\"aaaa1111\",\"timestamp\":\"2026-09-11T09:14:48.686Z\",\"message\":{\"role\":\"user\",\"content\":\"hi\"}}\n",
            ),
        )
        .unwrap();

        let (data, _) = test_data(std::path::Path::new("/"));
        data.append_session_info_name(&session_file, "Renamed")
            .unwrap();

        let content = fs::read_to_string(&session_file).unwrap();
        let record: serde_json::Value =
            serde_json::from_str(content.lines().last().unwrap()).unwrap();
        assert_eq!(record["type"], "session_info");
        assert_eq!(record["name"], "Renamed");
        let id = record["id"].as_str().expect("entry id");
        assert_eq!(id.len(), 8);
        assert!(id.chars().all(|c| c.is_ascii_hexdigit()));
        assert_eq!(record["parentId"], "bbbb2222");
        assert!(record["timestamp"]
            .as_str()
            .is_some_and(|timestamp| timestamp.ends_with('Z')));
        let _ = fs::remove_file(&session_file);
    }

    /// A session file whose entries carry no ids (header only) has no tip to
    /// link to: the record is still well-formed, rooted like Pi's first entry.
    #[test]
    fn append_session_info_name_roots_a_record_when_no_tip_exists() {
        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let session_file = std::env::temp_dir().join(format!("picot-rename-root-{nonce}.jsonl"));
        fs::write(&session_file, "{\"type\":\"session\",\"id\":\"hdr\"}\n").unwrap();

        let (data, _) = test_data(std::path::Path::new("/"));
        data.append_session_info_name(&session_file, "Renamed")
            .unwrap();

        let content = fs::read_to_string(&session_file).unwrap();
        let record: serde_json::Value =
            serde_json::from_str(content.lines().last().unwrap()).unwrap();
        assert!(record["parentId"].is_null());
        assert!(record["id"].as_str().is_some());
        let _ = fs::remove_file(&session_file);
    }

    #[test]
    fn lists_registered_workspace_files_and_rejects_escape_paths() {
        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let temp = std::env::temp_dir().join(format!("picot-host-data-{nonce}"));
        let workspace = temp.join("workspace");
        fs::create_dir_all(workspace.join("src")).unwrap();
        fs::write(workspace.join("README.md"), "read me").unwrap();
        fs::write(temp.join("secret.txt"), "secret").unwrap();
        let (data, workspace_id) = test_data(&workspace);

        let entries = data.list_files(&workspace_id, "").unwrap();
        assert_eq!(entries[0].name, "src");
        assert_eq!(entries[0].kind, FileKind::Directory);
        assert_eq!(entries[1].relative_path, "README.md");
        assert_eq!(
            data.list_files(&workspace_id, "../"),
            Err(HostDataError::InvalidRelativePath)
        );
        assert_eq!(
            data.list_files("missing", ""),
            Err(HostDataError::UnknownWorkspace)
        );
        fs::remove_dir_all(temp).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn rejects_symlinks_that_resolve_outside_the_workspace() {
        use std::os::unix::fs::symlink;
        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let temp = std::env::temp_dir().join(format!("picot-host-data-link-{nonce}"));
        let workspace = temp.join("workspace");
        let outside = temp.join("outside");
        fs::create_dir_all(&workspace).unwrap();
        fs::create_dir_all(&outside).unwrap();
        symlink(&outside, workspace.join("escape")).unwrap();
        let (data, workspace_id) = test_data(&workspace);
        assert_eq!(
            data.list_files(&workspace_id, "escape"),
            Err(HostDataError::OutsideWorkspace)
        );
        fs::remove_dir_all(temp).unwrap();
    }

    #[test]
    fn rename_appended_beyond_the_summary_window_is_visible_in_both_scans() {
        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let temp = std::env::temp_dir().join(format!("picot-host-rename-{nonce}"));
        let workspace = temp.join("workspace");
        let sessions = temp.join("sessions/--test-bucket--");
        fs::create_dir_all(&workspace).unwrap();
        fs::create_dir_all(&sessions).unwrap();
        let mut content = format!(
            "{{\"type\":\"session\",\"id\":\"renamed\",\"timestamp\":\"2026-01-01\",\"cwd\":{}}}\n",
            serde_json::to_string(&workspace.to_string_lossy()).unwrap()
        );
        content.push_str(
            "{\"type\":\"message\",\"message\":{\"role\":\"user\",\"content\":\"first user message\"}}\n",
        );
        for index in 0..300 {
            content.push_str(&format!(
                "{{\"type\":\"message\",\"id\":\"m{index}\",\"message\":{{\"role\":\"assistant\",\"content\":[{{\"type\":\"text\",\"text\":\"padding {index}\"}}]}}}}\n"
            ));
        }
        content.push_str(
            "{\"type\":\"session_info\",\"id\":\"rr1\",\"parentId\":\"m299\",\"name\":\"Renamed late\"}\n",
        );
        fs::write(sessions.join("renamed.jsonl"), content).unwrap();
        let (data, workspace_id) = test_data(&workspace);
        let data = data.with_session_root(temp.join("sessions"));

        let (bucket_name, bucket_sessions, _) = bucket_parts(&data, &workspace_id, false);
        assert_eq!(
            bucket_sessions
                .first()
                .and_then(|value| value.get("name"))
                .and_then(serde_json::Value::as_str),
            Some("Renamed late"),
            "sidebar bucket scan must see the end-of-file rename (bucket={bucket_name:?})"
        );

        let listed = data.list_sessions(&workspace_id).unwrap();
        assert_eq!(
            listed.first().and_then(|summary| summary.name.as_deref()),
            Some("Renamed late"),
            "list_sessions summary must see the end-of-file rename"
        );
    }

    #[test]
    fn repeated_renames_resolve_to_the_latest_session_info() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("multi-rename.jsonl");
        let mut content = String::from(
            "{\"type\":\"session\",\"id\":\"multi\",\"timestamp\":\"2026-01-01\",\"cwd\":\"/workspace\"}\n\
             {\"type\":\"session_info\",\"name\":\"first name\"}\n\
             {\"type\":\"message\",\"message\":{\"role\":\"user\",\"content\":\"hello\"}}\n",
        );
        content.push_str(&"{}\n".repeat(200));
        content.push_str("{\"type\":\"session_info\",\"name\":\"latest name\"}\n");
        fs::write(&path, content).unwrap();

        assert_eq!(
            super::scan_session_sidebar_visibility(&path)
                .unwrap()
                .header
                .and_then(|header| header.name),
            Some("latest name".to_owned())
        );
        assert_eq!(
            super::parse_session_header(&path).and_then(|header| header.name),
            Some("latest name".to_owned())
        );

        // Pi semantics: the latest session_info with an empty name clears it.
        fs::write(
            &path,
            fs::read_to_string(&path).unwrap() + "{\"type\":\"session_info\",\"name\":\"   \"}\n",
        )
        .unwrap();
        assert_eq!(
            super::scan_session_sidebar_visibility(&path)
                .unwrap()
                .header
                .and_then(|header| header.name),
            None
        );
    }

    #[derive(Debug, PartialEq, Eq)]
    struct SidebarScanFields {
        id: String,
        timestamp: String,
        name: Option<String>,
        first_message: Option<String>,
        cwd: Option<String>,
        parent_session: Option<String>,
    }

    fn sidebar_scan_fields(scan: &super::SidebarScan) -> Option<SidebarScanFields> {
        scan.header.as_ref().map(|header| SidebarScanFields {
            id: header.id.clone(),
            timestamp: header.timestamp.clone(),
            name: header.name.clone(),
            first_message: header.first_message.clone(),
            cwd: header.cwd.clone(),
            parent_session: header.parent_session.clone(),
        })
    }

    /// Differential: the narrow-projection sidebar scan must match the old
    /// full-`Value` reader field-for-field on trailing renames, cleared names,
    /// corrupt lines and a colliding-bucket fixture (both projects fold to one
    /// bucket name). The old reader stays in this file as the test oracle.
    #[test]
    fn sidebar_scan_matches_value_oracle_on_edge_fixtures() {
        let temp = tempfile::tempdir().unwrap();
        let outer = temp.path().canonicalize().unwrap();
        let workspace = outer.join("collide").join("b-c");
        let other_workspace = outer.join("collide").join("b").join("c");
        fs::create_dir_all(&workspace).unwrap();
        fs::create_dir_all(&other_workspace).unwrap();
        let workspace = workspace.canonicalize().unwrap();
        let other_workspace = other_workspace.canonicalize().unwrap();
        let bucket_name = super::encode_session_dir_name(&workspace);
        assert_eq!(
            bucket_name,
            super::encode_session_dir_name(&other_workspace),
            "the collision fixture must fold both projects to one bucket name"
        );
        let sessions_root = outer.join("sessions");
        let shared_bucket = sessions_root.join(&bucket_name);
        let extra_bucket = sessions_root.join("--extra-owned--");
        let scanner_only = outer.join("scanner-only");
        fs::create_dir_all(&shared_bucket).unwrap();
        fs::create_dir_all(&extra_bucket).unwrap();
        fs::create_dir_all(&scanner_only).unwrap();

        let cwd = workspace.to_string_lossy().into_owned();
        let other_cwd = other_workspace.to_string_lossy().into_owned();
        let header = |id: &str, cwd: &str, name: Option<&str>| {
            let mut value = serde_json::json!({
                "type": "session",
                "id": id,
                "timestamp": "2026-01-01T00:00:00.000Z",
                "cwd": cwd,
            });
            if let Some(name) = name {
                value["name"] = serde_json::Value::String(name.to_owned());
            }
            value.to_string()
        };
        let user_message = |text: &str| {
            serde_json::json!({
                "type": "message",
                "message": { "role": "user", "content": text }
            })
            .to_string()
        };
        let write_lines = |dir: &Path, name: &str, lines: &[String]| {
            fs::write(dir.join(name), format!("{}\n", lines.join("\n"))).unwrap();
        };

        let mut end_rename = vec![
            header("end-rename", &cwd, None),
            user_message("first end rename"),
        ];
        for index in 0..300 {
            end_rename.push(
                serde_json::json!({
                    "type": "message",
                    "message": {
                        "role": "assistant",
                        "content": [ { "type": "text", "text": format!("padding {index}") } ]
                    }
                })
                .to_string(),
            );
        }
        end_rename
            .push(serde_json::json!({"type":"session_info","name":"  End Rename  "}).to_string());
        write_lines(&shared_bucket, "end_rename.jsonl", &end_rename);

        write_lines(
            &shared_bucket,
            "cleared_name.jsonl",
            &[
                header("cleared", &cwd, Some("  Initial Header  ")),
                user_message("hello"),
                serde_json::json!({"type":"session_info","name":"Mid"}).to_string(),
                serde_json::json!({"type":"session_info","name":"   "}).to_string(),
            ],
        );
        write_lines(
            &shared_bucket,
            "header_name_untrimmed.jsonl",
            &[
                header("header-name", &cwd, Some("  Spaced Header  ")),
                user_message("hello"),
            ],
        );

        let long_unicode: String = "é中🙂".repeat(50);
        write_lines(
            &shared_bucket,
            "bad_lines.jsonl",
            &[
                header("bad-lines", &cwd, None),
                "{not json".to_owned(),
                "123".to_owned(),
                r#""string""#.to_owned(),
                "[1,2,3]".to_owned(),
                "null".to_owned(),
                r#"{"type":"session_info","name":"Trailing"} garbage"#.to_owned(),
                serde_json::json!({
                    "type": "message",
                    "message": {
                        "role": "user",
                        "content": [
                            { "type": "image", "data": "A".repeat(5000) },
                            { "type": "text", "text": long_unicode },
                            { "type": "text", "text": "second text block ignored" }
                        ]
                    }
                })
                .to_string(),
            ],
        );

        let dup_header = format!(
            r#"{{"type":"message","type":"session","id":"wrong","id":"dup","timestamp":"2026-01-01T00:00:00.000Z","timestamp":"2026-01-02T00:00:00.000Z","cwd":"/wrong","cwd":{},"parentSession":123,"parentSession":"/tmp/parent","name":"Header","name":"  Header Dup  "}}"#,
            serde_json::to_string(&cwd).unwrap()
        );
        write_lines(
            &shared_bucket,
            "duplicate_keys.jsonl",
            &[
                dup_header,
                r#"{"type":"message","message":{"role":"user","role":"assistant","content":"not user"}}"#.to_owned(),
                r#"{"type":"message","message":{"role":"assistant","role":"user","content":"hello"}}"#.to_owned(),
                r#"{"type":"session_info","name":"Mid","name":"  Trimmed Name  "}"#.to_owned(),
            ],
        );

        let escaped_header = format!(
            r#"{{"\u0074ype":"session","i\u0064":"escaped","timestamp":"2026-01-01T00:00:00.000Z","c\u0077d":{},"name":"  Escaped  "}}"#,
            serde_json::to_string(&cwd).unwrap()
        );
        write_lines(
            &shared_bucket,
            "escaped_keys.jsonl",
            &[
                escaped_header,
                r#"{"type":"message","\u006dessage":{"r\u006fle":"us\u0065r","content":[{"t\u0079pe":"te\u0078t","t\u0065xt":"h\u0065llo"}]}}"#.to_owned(),
                r#"{"type":"session_info","n\u0061me":"  \u4e2d\u6587  "}"#.to_owned(),
            ],
        );

        write_lines(
            &shared_bucket,
            "preview_empty_text_block.jsonl",
            &[
                header("empty-text", &cwd, None),
                r#"{"type":"message","message":{"role":"user","content":[{"type":"text","text":""}]}}"#.to_owned(),
                user_message("later"),
            ],
        );
        write_lines(
            &shared_bucket,
            "preview_empty_string.jsonl",
            &[
                header("empty-string", &cwd, None),
                user_message(""),
                user_message("later"),
            ],
        );
        write_lines(
            &shared_bucket,
            "preview_fallback.jsonl",
            &[
                header("fallback", &cwd, None),
                r#"{"type":"message","message":{"role":"user","content":123}}"#.to_owned(),
                r#"{"type":"message","message":{"role":"user","content":[{"type":"text","text":123},{"type":"text","text":"ignored"}]}}"#.to_owned(),
                user_message("after"),
            ],
        );

        let mut bad_utf8 = format!(
            "{}\n{}\n",
            header("bad-utf8", &cwd, None),
            user_message("before utf8")
        )
        .into_bytes();
        bad_utf8.extend_from_slice(b"{\"type\":\"session_info\",\"name\":\"Bad\xff\"}\n");
        bad_utf8.extend_from_slice(
            format!(
                "{}\n",
                serde_json::json!({"type":"session_info","name":"After bad utf8"})
            )
            .as_bytes(),
        );
        fs::write(shared_bucket.join("bad_utf8.jsonl"), bad_utf8).unwrap();

        let short_hidden = vec![
            header("short-hidden", &cwd, None),
            serde_json::json!({"type":"message","message":{"role":"assistant","content":"only reply"}}).to_string(),
        ];
        write_lines(&shared_bucket, "short_hidden.jsonl", &short_hidden);
        let short_boundary = vec![
            header("short-boundary", &cwd, None),
            "{}".to_owned(),
            "{}".to_owned(),
            "{}".to_owned(),
            "{}".to_owned(),
        ];
        write_lines(&shared_bucket, "short_boundary.jsonl", &short_boundary);

        write_lines(
            &shared_bucket,
            "foreign.jsonl",
            &[
                header("foreign", &other_cwd, None),
                user_message("other project"),
            ],
        );
        fs::write(shared_bucket.join("bad_first_line.jsonl"), "not json\n").unwrap();
        write_lines(
            &shared_bucket,
            "wrong_types.jsonl",
            &[
                r#"{"type":"session","id":"wt","timestamp":123,"cwd":42,"parentSession":true,"name":"Initial"}"#.to_owned(),
                user_message("wt"),
                r#"{"type":"session_info","name":123}"#.to_owned(),
            ],
        );

        let long_ascii: String = format!("{}tail", "a".repeat(130));
        write_lines(
            &extra_bucket,
            "extra_long.jsonl",
            &[header("extra-long", &cwd, None), user_message(&long_ascii)],
        );
        write_lines(
            &extra_bucket,
            "extra_rename.jsonl",
            &[
                header("extra-rename", &cwd, None),
                user_message("extra"),
                "{}".to_owned(),
                serde_json::json!({"type":"session_info","name":"Extra Rename"}).to_string(),
            ],
        );

        fs::write(scanner_only.join("empty.jsonl"), "").unwrap();
        write_lines(
            &shared_bucket,
            "assistant_first.jsonl",
            &[
                header("assistant-first", &cwd, None),
                serde_json::json!({
                    "type": "message",
                    "message": {
                        "role": "assistant",
                        "content": [
                            { "type": "image", "data": "A".repeat(1000) },
                            { "type": "text", "text": "assistant offered" },
                            { "type": "toolCall", "id": "c1", "name": "bash", "arguments": { "command": "echo" } }
                        ]
                    }
                })
                .to_string(),
                user_message("after assistant"),
            ],
        );
        let deep_arrays = |depth: usize| format!("{}{}", "[".repeat(depth), "]".repeat(depth));
        write_lines(
            &scanner_only,
            "deep_nesting.jsonl",
            &[
                header("deep", &cwd, None),
                user_message("hello deep"),
                format!(
                    r#"{{"type":"session_info","name":"Deep OK","extra":{}}}"#,
                    deep_arrays(126)
                ),
                format!(
                    r#"{{"type":"session_info","name":"Deep Skip","extra":{}}}"#,
                    deep_arrays(127)
                ),
                format!(
                    r#"{{"type":"message","message":{{"role":"assistant","content":[{{"type":"toolCall","input":{}}}]}}}}"#,
                    deep_arrays(200)
                ),
            ],
        );
        write_lines(
            &scanner_only,
            "headerless.jsonl",
            &[user_message("no header")],
        );
        write_lines(
            &scanner_only,
            "empty_id.jsonl",
            &[
                r#"{"type":"session","id":"","timestamp":"2026-01-01T00:00:00.000Z","cwd":"/tmp"}"#
                    .to_owned(),
                user_message("empty id"),
            ],
        );
        write_lines(
            &scanner_only,
            "missing_id.jsonl",
            &[
                r#"{"type":"session","timestamp":"2026-01-01T00:00:00.000Z","cwd":"/tmp"}"#
                    .to_owned(),
                user_message("missing id"),
            ],
        );

        let mut fixture_files = Vec::new();
        for dir in [&shared_bucket, &extra_bucket, &scanner_only] {
            for entry in fs::read_dir(dir).unwrap() {
                fixture_files.push(entry.unwrap().path());
            }
        }
        fixture_files.sort();
        assert!(
            fixture_files.len() >= 20,
            "fixture files: {fixture_files:?}"
        );
        for file in &fixture_files {
            let narrow = super::scan_session_sidebar_visibility(file).unwrap();
            let oracle = super::scan_session_sidebar_visibility_value_oracle(file).unwrap();
            assert_eq!(
                sidebar_scan_fields(&narrow),
                sidebar_scan_fields(&oracle),
                "narrow scan diverged from Value oracle for {}",
                file.display()
            );
        }

        let db = outer.join("metadata.sqlite3");
        let metadata = Arc::new(Mutex::new(MetadataStore::open(&db).unwrap()));
        let (row, _) = metadata.lock().unwrap().add_workspace(&workspace).unwrap();
        let workspace_id = row.workspace_id;
        metadata
            .lock()
            .unwrap()
            .set_workspace_session_bucket_from_pi(&workspace_id, &bucket_name)
            .unwrap();
        metadata
            .lock()
            .unwrap()
            .add_workspace_session_dir(&workspace_id, "--extra-owned--")
            .unwrap();
        let data = HostDataPlane::new(metadata).with_session_root(sessions_root);

        let mut expected: std::collections::BTreeMap<
            String,
            (std::path::PathBuf, super::SessionHeader),
        > = std::collections::BTreeMap::new();
        let mut expected_incomplete = false;
        for dir in [&shared_bucket, &extra_bucket] {
            let mut paths: Vec<_> = fs::read_dir(dir)
                .unwrap()
                .map(|entry| entry.unwrap().path())
                .filter(|path| path.extension().and_then(|value| value.to_str()) == Some("jsonl"))
                .collect();
            paths.sort();
            for path in paths {
                match super::probe_session_header(&path) {
                    super::HeaderProbe::Found { .. } => {
                        let oracle =
                            super::scan_session_sidebar_visibility_value_oracle(&path).unwrap();
                        match oracle.header {
                            Some(header) => {
                                if super::session_header_matches_workspace(&header, &workspace) {
                                    assert!(
                                        expected
                                            .insert(header.id.clone(), (path.clone(), header))
                                            .is_none(),
                                        "duplicate fixture id"
                                    );
                                }
                            }
                            None => expected_incomplete = true,
                        }
                    }
                    super::HeaderProbe::Invalid | super::HeaderProbe::Vanished => {}
                    super::HeaderProbe::Unreadable => expected_incomplete = true,
                }
            }
        }
        assert!(
            expected_incomplete,
            "the short-session fixture must exercise the incomplete path"
        );

        let (dir_name, sessions, count) = data
            .read_workspace_session_bucket(&workspace_id, false)
            .unwrap();
        assert_eq!(dir_name.as_deref(), Some(bucket_name.as_str()));
        assert_eq!(
            count,
            if expected_incomplete {
                None
            } else {
                Some(expected.len())
            }
        );
        assert_eq!(sessions.len(), expected.len());
        for session in &sessions {
            let id = session["id"].as_str().unwrap();
            let (path, header) = expected
                .get(id)
                .unwrap_or_else(|| panic!("unexpected {id}"));
            assert_eq!(
                session,
                &super::session_summary_value(path, header),
                "bucket summary fields diverged for {id}"
            );
        }

        let value = |id: &str| -> &serde_json::Value {
            sessions
                .iter()
                .find(|session| session["id"] == id)
                .unwrap_or_else(|| panic!("missing session {id}"))
        };
        assert_eq!(value("end-rename")["name"], serde_json::json!("End Rename"));
        assert_eq!(value("cleared")["name"], serde_json::Value::Null);
        assert_eq!(
            value("header-name")["name"],
            serde_json::json!("  Spaced Header  ")
        );
        assert_eq!(
            value("bad-lines")["firstMessage"],
            serde_json::json!(long_unicode.chars().take(120).collect::<String>())
        );
        assert_eq!(value("bad-lines")["name"], serde_json::Value::Null);
        assert_eq!(value("dup")["name"], serde_json::json!("Trimmed Name"));
        assert_eq!(value("dup")["firstMessage"], serde_json::json!("hello"));
        assert_eq!(value("escaped")["name"], serde_json::json!("中文"));
        assert_eq!(value("escaped")["firstMessage"], serde_json::json!("hello"));
        assert_eq!(value("empty-text")["firstMessage"], serde_json::json!(""));
        assert_eq!(value("empty-string")["firstMessage"], serde_json::json!(""));
        assert_eq!(
            value("fallback")["firstMessage"],
            serde_json::json!("after")
        );
        assert_eq!(
            value("bad-utf8")["firstMessage"],
            serde_json::json!("before utf8")
        );
        assert_eq!(value("bad-utf8")["name"], serde_json::Value::Null);
        assert_eq!(
            value("short-boundary")["firstMessage"],
            serde_json::Value::Null
        );
        assert_eq!(
            value("extra-long")["firstMessage"],
            serde_json::json!(long_ascii.chars().take(120).collect::<String>())
        );
        assert_eq!(
            value("extra-rename")["name"],
            serde_json::json!("Extra Rename")
        );
        assert_eq!(
            value("assistant-first")["firstMessage"],
            serde_json::json!("after assistant")
        );
        assert_eq!(value("assistant-first")["name"], serde_json::Value::Null);
        assert!(sessions
            .iter()
            .all(|session| session["id"] != "foreign" && session["id"] != "short-hidden"));
    }

    /// The worker-side first-line probe keeps the old classifications: invalid
    /// headers and vanished files skip without making the answer incomplete,
    /// permission/I-O failures do mark it incomplete, and valid headers still
    /// go through the before/after-metadata classification.
    #[test]
    fn bucket_file_scan_preserves_probe_error_classification() {
        let temp = tempfile::tempdir().unwrap();
        let fixture = detection_fixture(temp.path());
        let dir = temp.path().join("bucket-files");
        fs::create_dir_all(&dir).unwrap();
        let root_json = serde_json::to_string(&fixture.workspace.to_string_lossy()).unwrap();

        let valid = dir.join("valid.jsonl");
        fs::write(
            &valid,
            format!(
                "{{\"type\":\"session\",\"id\":\"probe-valid\",\"timestamp\":\"2026-01-01T00:00:00.000Z\",\"cwd\":{root_json}}}\n\
                 {{\"type\":\"message\",\"message\":{{\"role\":\"user\",\"content\":\"hello\"}}}}\n"
            ),
        )
        .unwrap();
        match fixture
            .data
            .scan_workspace_bucket_file(&valid, &fixture.workspace)
        {
            super::BucketFileScan::Classified(Some(classification)) => {
                assert!(classification.resolved);
                assert!(classification.is_sidebar_visible);
                assert_eq!(
                    classification
                        .header
                        .as_ref()
                        .map(|header| header.id.as_str()),
                    Some("probe-valid")
                );
            }
            _ => panic!("a valid first-line header must reach the full classification"),
        }

        let invalid = dir.join("invalid.jsonl");
        fs::write(&invalid, "not json\n").unwrap();
        assert!(matches!(
            fixture
                .data
                .scan_workspace_bucket_file(&invalid, &fixture.workspace),
            super::BucketFileScan::Skipped
        ));
        let missing_cwd = dir.join("missing-cwd.jsonl");
        fs::write(&missing_cwd, "{\"type\":\"session\",\"id\":\"x\"}\n").unwrap();
        assert!(matches!(
            fixture
                .data
                .scan_workspace_bucket_file(&missing_cwd, &fixture.workspace),
            super::BucketFileScan::Skipped
        ));
        let vanished = dir.join("vanished.jsonl");
        assert!(matches!(
            fixture
                .data
                .scan_workspace_bucket_file(&vanished, &fixture.workspace),
            super::BucketFileScan::Skipped
        ));

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let locked = dir.join("locked.jsonl");
            fs::write(
                &locked,
                format!("{{\"type\":\"session\",\"id\":\"probe-locked\",\"cwd\":{root_json}}}\n"),
            )
            .unwrap();
            fs::set_permissions(&locked, fs::Permissions::from_mode(0o000)).unwrap();
            let outcome = fixture
                .data
                .scan_workspace_bucket_file(&locked, &fixture.workspace);
            fs::set_permissions(&locked, fs::Permissions::from_mode(0o644)).unwrap();
            assert!(
                matches!(outcome, super::BucketFileScan::Incomplete),
                "a permission failure must mark the scan incomplete"
            );
        }

        // End-to-end bucket read: invalid first lines are skipped silently,
        // while an unreadable file turns the count unknown without dropping
        // the history already proven.
        let bucket_name = super::encode_session_dir_name(&fixture.workspace);
        let bucket = fixture.sessions.join(&bucket_name);
        fs::create_dir_all(&bucket).unwrap();
        fs::copy(&valid, bucket.join("valid.jsonl")).unwrap();
        fs::write(bucket.join("bad-first.jsonl"), "not json\n").unwrap();
        fixture
            .data
            .record_pi_session_bucket(
                &fixture.workspace_id,
                &format!("/sessions/{bucket_name}/valid.jsonl"),
            )
            .unwrap();
        let (_, sessions, count) = fixture
            .data
            .read_workspace_session_bucket(&fixture.workspace_id, false)
            .unwrap();
        assert_eq!(sessions.len(), 1);
        assert_eq!(sessions[0]["id"], "probe-valid");
        assert_eq!(
            count,
            Some(1),
            "an invalid first line must not mark the bucket incomplete"
        );

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let locked = bucket.join("locked.jsonl");
            fs::write(
                &locked,
                format!(
                    "{{\"type\":\"session\",\"id\":\"probe-locked\",\"cwd\":{root_json}}}\n\
                     {{\"type\":\"message\",\"message\":{{\"role\":\"user\",\"content\":\"locked\"}}}}\n"
                ),
            )
            .unwrap();
            fs::set_permissions(&locked, fs::Permissions::from_mode(0o000)).unwrap();
            let (_, sessions, count) = fixture
                .data
                .read_workspace_session_bucket(&fixture.workspace_id, false)
                .unwrap();
            fs::set_permissions(&locked, fs::Permissions::from_mode(0o644)).unwrap();
            assert_eq!(
                sessions.len(),
                1,
                "proven history survives an unreadable file"
            );
            assert_eq!(
                count, None,
                "an unreadable file makes the count unknown, never a number"
            );
        }
    }

    #[test]
    fn lists_only_sessions_owned_by_the_registered_workspace_and_skips_unknown_entries() {
        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let temp = std::env::temp_dir().join(format!("picot-host-sessions-{nonce}"));
        let workspace = temp.join("workspace");
        let other = temp.join("other");
        let sessions = temp.join("sessions/--test-bucket--");
        fs::create_dir_all(&workspace).unwrap();
        fs::create_dir_all(&other).unwrap();
        fs::create_dir_all(&sessions).unwrap();
        fs::write(
            sessions.join("included.jsonl"),
            format!(
                "{{\"type\":\"session\",\"id\":\"session-a\",\"timestamp\":\"2026-01-01\",\"cwd\":{}}}\n{{\"type\":\"future_entry\",\"payload\":true}}\n{{\"type\":\"message\",\"message\":{{\"role\":\"user\",\"content\":\"hello from session\"}}}}\n",
                serde_json::to_string(&workspace.to_string_lossy()).unwrap()
            ),
        )
        .unwrap();
        fs::write(
            sessions.join("excluded.jsonl"),
            format!(
                "{{\"type\":\"session\",\"id\":\"session-b\",\"cwd\":{}}}\n{{\"type\":\"message\",\"message\":{{\"role\":\"user\",\"content\":\"private\"}}}}\n",
                serde_json::to_string(&other.to_string_lossy()).unwrap()
            ),
        )
        .unwrap();
        let (data, workspace_id) = test_data(&workspace);
        let data = data.with_session_root(temp.join("sessions"));

        let listed = data.list_sessions(&workspace_id).unwrap();
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].id, "session-a");
        assert_eq!(
            listed[0].first_message.as_deref(),
            Some("hello from session")
        );
        fs::remove_dir_all(temp).unwrap();
    }

    #[test]
    fn searches_only_the_registered_workspace_and_returns_snippets() {
        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let temp = std::env::temp_dir().join(format!("picot-host-search-{nonce}"));
        let workspace = temp.join("workspace");
        let other = temp.join("other");
        let sessions = temp.join("sessions/--test-bucket--");
        fs::create_dir_all(&workspace).unwrap();
        fs::create_dir_all(&other).unwrap();
        fs::create_dir_all(&sessions).unwrap();
        fs::write(
            sessions.join("included.jsonl"),
            format!(
                "{{\"type\":\"session\",\"id\":\"session-a\",\"timestamp\":\"2026-01-01\",\"cwd\":{}}}\n{{\"type\":\"message\",\"message\":{{\"role\":\"user\",\"content\":\"please refactor the widget factory\"}}}}\n",
                serde_json::to_string(&workspace.to_string_lossy()).unwrap()
            ),
        )
        .unwrap();
        fs::write(
            sessions.join("excluded.jsonl"),
            format!(
                "{{\"type\":\"session\",\"id\":\"session-b\",\"cwd\":{}}}\n{{\"type\":\"message\",\"message\":{{\"role\":\"user\",\"content\":\"refactor this too\"}}}}\n",
                serde_json::to_string(&other.to_string_lossy()).unwrap()
            ),
        )
        .unwrap();
        let (data, workspace_id) = test_data(&workspace);
        let data = data.with_session_root(temp.join("sessions"));

        let results = data.search_sessions(&workspace_id, "widget").unwrap();
        assert_eq!(results.len(), 1);
        assert_eq!(results[0].session_id, "session-a");
        assert!(results[0].matches[0].snippet.contains("widget"));

        assert!(
            data.search_sessions(&workspace_id, "refactor")
                .unwrap()
                .len()
                == 1
        );
        assert!(data.search_sessions("missing", "widget").is_err());
        fs::remove_dir_all(temp).unwrap();
    }

    #[test]
    fn search_sessions_returns_real_entry_ids_and_skips_giant_image_payloads() {
        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let temp = std::env::temp_dir().join(format!("picot-host-search-ids-{nonce}"));
        let workspace = temp.join("workspace");
        let sessions = temp.join("sessions/--test-bucket--");
        fs::create_dir_all(&workspace).unwrap();
        fs::create_dir_all(&sessions).unwrap();
        // Matching text appears after a huge image base64 payload whose bytes
        // also contain the query: only the real text block may match.
        let giant = "needle".repeat(80_000);
        let cwd =
            serde_json::to_string(&workspace.canonicalize().unwrap().to_string_lossy()).unwrap();
        fs::write(
            sessions.join("with-id.jsonl"),
            format!(
                "{{\"type\":\"session\",\"id\":\"session-id\",\"timestamp\":\"2026-01-01\",\"cwd\":{cwd}}}\n\
                 {{\"type\":\"message\",\"id\":\"u1\",\"parentId\":null,\"message\":{{\"role\":\"user\",\"content\":[{{\"data\":\"{giant}\",\"type\":\"image\"}},{{\"type\":\"text\",\"text\":\"real needle answer\"}}]}}}}\n\
                 {{\"type\":\"message\",\"id\":\"a1\",\"parentId\":\"u1\",\"message\":{{\"role\":\"assistant\",\"content\":[{{\"type\":\"text\",\"text\":\"assistant needle answer\"}}]}}}}\n"
            ),
        )
        .unwrap();
        fs::write(
            sessions.join("no-id.jsonl"),
            format!(
                "{{\"type\":\"session\",\"id\":\"legacy-id\",\"cwd\":{cwd}}}\n\
                 {{\"type\":\"message\",\"message\":{{\"role\":\"user\",\"content\":\"legacy needle\"}}}}\n"
            ),
        )
        .unwrap();
        let (data, workspace_id) = test_data(&workspace);
        let data = data.with_session_root(temp.join("sessions"));

        let results = data.search_sessions(&workspace_id, "needle").unwrap();
        assert_eq!(results.len(), 2);
        let with_id = results
            .iter()
            .find(|result| result.session_id == "session-id")
            .unwrap();
        assert_eq!(with_id.entry_id.as_deref(), Some("u1"));
        assert_eq!(with_id.matches.len(), 2);
        assert_eq!(with_id.matches[0].entry_id.as_deref(), Some("u1"));
        assert_eq!(with_id.matches[0].snippet, "real needle answer");
        assert_eq!(with_id.matches[1].entry_id.as_deref(), Some("a1"));
        let wire = serde_json::to_value(with_id).unwrap();
        assert_eq!(wire["entryId"], "u1");
        assert_eq!(wire["matches"][0]["entryId"], "u1");
        assert_eq!(wire["sessionId"], "session-id");

        let legacy = results
            .iter()
            .find(|result| result.session_id == "legacy-id")
            .unwrap();
        assert_eq!(legacy.entry_id, None);
        assert_eq!(legacy.matches[0].entry_id, None);
        fs::remove_dir_all(temp).unwrap();
    }

    #[test]
    #[ignore = "176 MiB synthetic perf probe; run explicitly with --ignored --nocapture"]
    fn search_sessions_perf_probe_176mib_base64() {
        use std::io::Write;
        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let temp = std::env::temp_dir().join(format!("picot-host-search-perf-{nonce}"));
        let workspace = temp.join("workspace");
        let sessions = temp.join("sessions/--test-bucket--");
        fs::create_dir_all(&workspace).unwrap();
        fs::create_dir_all(&sessions).unwrap();
        let cwd =
            serde_json::to_string(&workspace.canonicalize().unwrap().to_string_lossy()).unwrap();
        {
            let mut file = fs::File::create(sessions.join("huge.jsonl")).unwrap();
            writeln!(
                file,
                "{{\"type\":\"session\",\"id\":\"huge-session\",\"cwd\":{cwd}}}"
            )
            .unwrap();
            writeln!(
                file,
                "{{\"type\":\"message\",\"id\":\"u1\",\"message\":{{\"role\":\"user\",\"content\":\"needle prompt\"}}}}"
            )
            .unwrap();
            write!(
                file,
                "{{\"type\":\"message\",\"id\":\"tr1\",\"message\":{{\"role\":\"toolResult\",\"content\":[{{\"type\":\"image\",\"data\":\""
            )
            .unwrap();
            let chunk = "A".repeat(1024 * 1024);
            for _ in 0..176 {
                file.write_all(chunk.as_bytes()).unwrap();
            }
            writeln!(file, "\",\"mimeType\":\"image/png\"}}]}}}}").unwrap();
            writeln!(
                file,
                "{{\"type\":\"message\",\"id\":\"a1\",\"message\":{{\"role\":\"assistant\",\"content\":\"needle answer\"}}}}"
            )
            .unwrap();
        }
        let file_len = fs::metadata(sessions.join("huge.jsonl")).unwrap().len();
        let (data, workspace_id) = test_data(&workspace);
        let data = data.with_session_root(temp.join("sessions"));
        let started = std::time::Instant::now();
        let results = data.search_sessions(&workspace_id, "needle").unwrap();
        let elapsed = started.elapsed();
        println!(
            "[perf] host search file_bytes={file_len} results={} elapsed={elapsed:?}",
            results.len()
        );
        assert_eq!(results.len(), 1);
        assert_eq!(results[0].entry_id.as_deref(), Some("u1"));
        assert_eq!(results[0].matches.len(), 2);
        assert!(results[0].matches[0].snippet.contains("needle prompt"));
        assert_eq!(results[0].matches[0].entry_id.as_deref(), Some("u1"));
        assert_eq!(results[0].matches[1].entry_id.as_deref(), Some("a1"));
        let _ = fs::remove_dir_all(&temp);
    }
}

#[cfg(test)]
mod history_mode_tests {
    use super::*;

    #[test]
    fn history_mode_threshold_keeps_sessions_at_or_below_16_mib_legacy() {
        assert_eq!(SESSION_PAGING_THRESHOLD_BYTES, 16 * 1024 * 1024);
        assert_eq!(session_history_mode_for_bytes(None), "legacy");
        assert_eq!(session_history_mode_for_bytes(Some(0)), "legacy");
        assert_eq!(
            session_history_mode_for_bytes(Some(4 * 1024 * 1024)),
            "legacy"
        );
        assert_eq!(
            session_history_mode_for_bytes(Some(SESSION_PAGING_THRESHOLD_BYTES)),
            "legacy"
        );
        assert_eq!(
            session_history_mode_for_bytes(Some(SESSION_PAGING_THRESHOLD_BYTES + 1)),
            "paged"
        );
        assert_eq!(
            session_history_mode_for_bytes(Some(20 * 1024 * 1024)),
            "paged"
        );
        assert_eq!(
            session_history_mode_for_bytes(Some(170 * 1024 * 1024)),
            "paged"
        );
    }
}
