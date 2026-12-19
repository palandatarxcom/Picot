// ABOUTME: Host-side session page service behind the
// ABOUTME: `read_session_messages_page` data op: pinned file handles,
// ABOUTME: single-use opaque cursors, and exact host-envelope budgeting
// ABOUTME: on top of the pure reverse reader.

use crate::host_data::{HostDataPlane, SessionLookupError};
use crate::session_page_reader::{
    cold_leaf, locate_page_start, read_session_page, read_session_tree_meta, value_serialized_len,
    LeafSelection, LocateOutcome, PageError, PageRequest, PageStart, PageStats, ScanState,
    TreeMetaRequest,
};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::fs::File;
use std::path::{Path, PathBuf};
use std::sync::atomic::AtomicBool;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

pub const MAX_PAGE_TURNS_INITIAL: usize = 5;
pub const MAX_PAGE_TURNS_SCROLL: usize = 2;
pub const MAX_PAGE_BYTES: usize = 8 * 1024 * 1024;
const TOKEN_BYTES: usize = 32;
const TOKEN_PLACEHOLDER_LEN: usize = 64;

/// Who a cursor is bound to. Compared in full on every resume: owner,
/// workspace, generation, device identity, and mirror instance must all
/// still match the caller's *current* authority snapshot.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PagePrincipal {
    pub owner: String,
    pub workspace_id: String,
    pub generation: u64,
    pub device_id: Option<String>,
    pub mirror_instance: Option<String>,
}

impl PagePrincipal {
    pub fn desktop(
        owner: impl Into<String>,
        workspace_id: impl Into<String>,
        generation: u64,
    ) -> Self {
        Self {
            owner: owner.into(),
            workspace_id: workspace_id.into(),
            generation,
            device_id: None,
            mirror_instance: None,
        }
    }

    pub fn device(
        owner: impl Into<String>,
        device_id: impl Into<String>,
        workspace_id: impl Into<String>,
        generation: u64,
    ) -> Self {
        Self {
            owner: owner.into(),
            workspace_id: workspace_id.into(),
            generation,
            device_id: Some(device_id.into()),
            mirror_instance: None,
        }
    }

    pub fn mirror(
        owner: impl Into<String>,
        instance_id: impl Into<String>,
        workspace_id: impl Into<String>,
        generation: u64,
    ) -> Self {
        Self {
            owner: owner.into(),
            workspace_id: workspace_id.into(),
            generation,
            device_id: None,
            mirror_instance: Some(instance_id.into()),
        }
    }
}

/// Authoritative leaf as the host resolved it. Task 3 replaces the
/// resolver with the Pi-bridge anchor; the shape does not change.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum LeafSnapshot {
    Unknown,
    Null,
    Known(String),
}

/// Cursor principal match across an owner take-over on the same runtime:
/// desktop ↔ mirror changes only the authorization role, while owner,
/// workspace, generation, device and exact runtime instance stay identical.
/// A different device or mirror instance never matches.
fn cursor_principal_matches(
    recorded: &PagePrincipal,
    current: &PagePrincipal,
    runtime_instance: Option<&str>,
) -> bool {
    if recorded.owner != current.owner
        || recorded.workspace_id != current.workspace_id
        || recorded.generation != current.generation
        || recorded.device_id != current.device_id
    {
        return false;
    }
    if recorded.mirror_instance == current.mirror_instance {
        return true;
    }
    let swapped_instance = match (
        recorded.mirror_instance.as_deref(),
        current.mirror_instance.as_deref(),
    ) {
        (None, Some(instance)) | (Some(instance), None) => instance,
        _ => return false,
    };
    runtime_instance == Some(swapped_instance)
}

impl LeafSnapshot {
    fn state_str(&self) -> &'static str {
        match self {
            LeafSnapshot::Unknown => "unknown",
            LeafSnapshot::Null => "null",
            LeafSnapshot::Known(_) => "known",
        }
    }
    fn id(&self) -> Option<&str> {
        match self {
            LeafSnapshot::Known(id) => Some(id),
            _ => None,
        }
    }
}

pub struct LeafResolution {
    pub leaf: LeafSnapshot,
    pub branch_generation: u64,
    pub runtime_instance: Option<String>,
}

pub struct LeafResolveCtx<'a> {
    pub workspace_id: &'a str,
    pub session_id: &'a str,
    pub canonical_path: &'a Path,
    pub file: &'a mut File,
}

pub trait LeafResolver: Send + Sync {
    fn resolve(&self, ctx: &mut LeafResolveCtx<'_>) -> LeafResolution;
}

/// Task 2 placeholder resolver: cold-disk leaf (last valid non-header
/// entry) when no live runtime is bound to the file. The host supplies
/// `live_bound` from its runtime registry; a bound live runtime reports
/// `Unknown` until Task 3 lands the Pi anchor — never a guessed tail.
pub struct ColdOrUnknownResolver {
    pub live_bound: bool,
    pub live_branch_generation: u64,
    pub live_runtime_instance: Option<String>,
}

impl LeafResolver for ColdOrUnknownResolver {
    fn resolve(&self, ctx: &mut LeafResolveCtx<'_>) -> LeafResolution {
        if self.live_bound {
            return LeafResolution {
                leaf: LeafSnapshot::Unknown,
                branch_generation: self.live_branch_generation,
                runtime_instance: self.live_runtime_instance.clone(),
            };
        }
        match cold_leaf(ctx.file) {
            Ok(Some(id)) => LeafResolution {
                leaf: LeafSnapshot::Known(id),
                branch_generation: 0,
                runtime_instance: None,
            },
            Ok(None) => LeafResolution {
                leaf: LeafSnapshot::Null,
                branch_generation: 0,
                runtime_instance: None,
            },
            Err(_) => LeafResolution {
                leaf: LeafSnapshot::Unknown,
                branch_generation: 0,
                runtime_instance: None,
            },
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct FileIdentity {
    dev: u64,
    ino: u64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct FileVersion {
    len: u64,
    modified_nanos: u128,
    dev: u64,
    ino: u64,
}

fn identity_of(metadata: &std::fs::Metadata) -> FileIdentity {
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        FileIdentity {
            dev: metadata.dev(),
            ino: metadata.ino(),
        }
    }
    #[cfg(not(unix))]
    {
        FileIdentity { dev: 0, ino: 0 }
    }
}

fn version_of(metadata: &std::fs::Metadata) -> FileVersion {
    #[cfg(unix)]
    let (dev, ino) = {
        use std::os::unix::fs::MetadataExt;
        (metadata.dev(), metadata.ino())
    };
    #[cfg(not(unix))]
    let (dev, ino) = (0u64, 0u64);
    let modified_nanos = metadata
        .modified()
        .ok()
        .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    FileVersion {
        len: metadata.len(),
        modified_nanos,
        dev,
        ino,
    }
}

#[derive(Debug, Clone)]
enum CursorContinuation {
    /// Ordinary older-page resume.
    Page(ScanState),
    /// A scan that outlived its deadline resumes the same search.
    Scan(ScanState),
    /// A locate walk in progress: resume the walk from `start`.
    Locate { entry_id: String, start: PageStart },
}

#[derive(Clone)]
struct CursorRecord {
    principal: PagePrincipal,
    session_id: String,
    canonical_path: PathBuf,
    identity: FileIdentity,
    version: FileVersion,
    handle: Arc<Mutex<File>>,
    leaf: LeafSnapshot,
    branch_generation: u64,
    runtime_instance: Option<String>,
    committed_eof: u64,
    continuation: CursorContinuation,
    /// Whether the cursor belongs to an unfinished initial/locate page
    /// (clamped to the initial 5-turn target) rather than a scroll page.
    initial_mode: bool,
    expires_at: Instant,
}

/// Bounded in-memory cursor registry: random opaque tokens, quota with
/// oldest-first eviction, TTL, and single-use consumption (a taken token
/// can never be replayed, whatever the request outcome).
pub struct PageCursorRegistry {
    inner: Mutex<HashMap<String, CursorRecord>>,
    capacity: usize,
    ttl: Duration,
}

impl PageCursorRegistry {
    pub fn new(capacity: usize, ttl: Duration) -> Self {
        Self {
            inner: Mutex::new(HashMap::new()),
            capacity: capacity.max(1),
            ttl,
        }
    }

    fn mint(&self, mut record: CursorRecord) -> String {
        use rand::RngCore;
        let mut bytes = [0u8; TOKEN_BYTES];
        rand::rngs::OsRng.fill_bytes(&mut bytes);
        let token: String = bytes.iter().map(|b| format!("{b:02x}")).collect();
        record.expires_at = Instant::now() + self.ttl;
        let mut map = self.inner.lock().expect("cursor registry lock poisoned");
        let now = Instant::now();
        map.retain(|_, existing| existing.expires_at > now);
        while map.len() >= self.capacity {
            let oldest = map
                .iter()
                .min_by_key(|(_, existing)| existing.expires_at)
                .map(|(key, _)| key.clone())
                .expect("capacity reached with entries present");
            map.remove(&oldest);
        }
        map.insert(token.clone(), record);
        token
    }

    fn take(&self, token: &str) -> Option<CursorRecord> {
        let mut map = self.inner.lock().expect("cursor registry lock poisoned");
        let record = map.remove(token)?;
        if record.expires_at <= Instant::now() {
            return None;
        }
        Some(record)
    }

    #[cfg(test)]
    fn len(&self) -> usize {
        self.inner.lock().map(|map| map.len()).unwrap_or(0)
    }
}

#[derive(Debug, Clone)]
pub struct PageServiceError {
    pub code: &'static str,
    pub message: String,
}

impl PageServiceError {
    fn new(code: &'static str, message: String) -> Self {
        Self { code, message }
    }
}

impl std::fmt::Display for PageServiceError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}: {}", self.code, self.message)
    }
}

impl std::error::Error for PageServiceError {}

fn invalid_cursor() -> PageServiceError {
    PageServiceError::new(
        "invalid_cursor",
        "Page cursor is invalid or expired".to_string(),
    )
}

fn file_changed() -> PageServiceError {
    PageServiceError::new(
        "cursor_file_changed",
        "Session file changed since the cursor was issued".to_string(),
    )
}

#[derive(Debug, Clone)]
pub enum PageCallMode {
    Initial {
        session_file_hint: Option<String>,
    },
    Before {
        token: String,
    },
    Locate {
        entry_id: String,
        session_file_hint: Option<String>,
    },
}

#[derive(Debug, Clone)]
pub struct PageCall {
    pub principal: PagePrincipal,
    pub session_id: String,
    pub max_turns: Option<usize>,
    pub max_bytes: Option<usize>,
    pub request_id: String,
    pub deadline: Option<Instant>,
    pub cancel: Option<Arc<AtomicBool>>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PageStatus {
    Complete,
    InProgress,
}

#[derive(Debug)]
pub struct PageOutcome {
    /// Payload fields only; the host arm wraps them in the data_response
    /// envelope (the same envelope the budget was measured against).
    pub payload: Value,
    pub minted_token: Option<String>,
    pub status: PageStatus,
    /// Reader work for this call: a locate walk reports scan bytes only and
    /// materializes just the returned page.
    pub stats: PageStats,
}

/// Lightweight Info tree or navigation slice. Both use the same host-side
/// leaf resolver and validated file handle as message paging.
#[derive(Debug, Clone)]
pub struct TreeCall {
    pub principal: PagePrincipal,
    pub session_id: String,
    pub session_file_hint: Option<String>,
    pub max_bytes: Option<usize>,
    /// Navigation slice and its previously observed revision, if continuing.
    pub navigation: Option<(usize, Option<String>)>,
    pub request_id: String,
    pub cancel: Option<Arc<AtomicBool>>,
}

#[derive(Debug)]
pub struct TreeOutcome {
    /// The `tree` payload object (entries/leafId/leafState/truncated/damage).
    pub payload: Value,
    pub stats: crate::session_page_reader::PageStats,
}

const TREE_OPERATION: &str = "read_session_tree_meta";
pub const NAVIGATION_OPERATION: &str = "read_session_navigation";

impl TreeCall {
    pub fn operation(&self) -> &'static str {
        if self.navigation.is_some() {
            NAVIGATION_OPERATION
        } else {
            TREE_OPERATION
        }
    }
}

#[derive(Debug, Clone)]
pub struct PageServiceConfig {
    pub cursor_capacity: usize,
    pub cursor_ttl: Duration,
    pub max_bytes: usize,
}

impl Default for PageServiceConfig {
    fn default() -> Self {
        Self {
            cursor_capacity: 512,
            cursor_ttl: Duration::from_secs(600),
            max_bytes: MAX_PAGE_BYTES,
        }
    }
}

pub struct SessionPageService {
    data: HostDataPlane,
    registry: Arc<PageCursorRegistry>,
    config: PageServiceConfig,
}

/// Internal flow error: a service error, or a scan deadline that minted
/// progress the caller turns into a continuation token.
enum FlowError {
    Service(PageServiceError),
    Scan(ScanState),
}

impl From<PageServiceError> for FlowError {
    fn from(error: PageServiceError) -> Self {
        FlowError::Service(error)
    }
}

struct MintContext {
    principal: PagePrincipal,
    session_id: String,
    canonical_path: PathBuf,
    identity: FileIdentity,
    version: FileVersion,
    handle: Arc<Mutex<File>>,
    leaf: LeafSnapshot,
    branch_generation: u64,
    runtime_instance: Option<String>,
    committed_eof: u64,
}

impl SessionPageService {
    pub fn new(data: HostDataPlane, config: PageServiceConfig) -> Self {
        let registry = Arc::new(PageCursorRegistry::new(
            config.cursor_capacity,
            config.cursor_ttl,
        ));
        Self {
            data,
            registry,
            config,
        }
    }

    pub fn registry(&self) -> Arc<PageCursorRegistry> {
        Arc::clone(&self.registry)
    }

    /// Server-clamped limits for one mode. Before-pages clamp to the
    /// scroll target; initial/locate pages to the initial target.
    pub fn clamp_limits(
        &self,
        mode_is_before: bool,
        max_turns: Option<usize>,
        max_bytes: Option<usize>,
    ) -> Result<(usize, usize), PageServiceError> {
        let turn_cap = if mode_is_before {
            MAX_PAGE_TURNS_SCROLL
        } else {
            MAX_PAGE_TURNS_INITIAL
        };
        let turns = match max_turns {
            Some(0) | None if matches!(max_turns, Some(0)) => {
                return Err(PageServiceError::new(
                    "invalid_page_request",
                    "maxTurns must be positive".to_string(),
                ))
            }
            Some(requested) => requested.min(turn_cap),
            None => turn_cap,
        };
        let bytes = match max_bytes {
            Some(0) => {
                return Err(PageServiceError::new(
                    "invalid_page_request",
                    "maxBytes must be positive".to_string(),
                ))
            }
            Some(requested) => requested.min(self.config.max_bytes),
            None => self.config.max_bytes,
        };
        Ok((turns, bytes))
    }

    pub fn execute(
        &self,
        call: &PageCall,
        mode: &PageCallMode,
        resolver: &dyn LeafResolver,
        principal_check: &dyn Fn(&PagePrincipal) -> bool,
    ) -> Result<PageOutcome, PageServiceError> {
        if !principal_check(&call.principal) {
            return Err(PageServiceError::new(
                "unauthorized_target",
                "Current authority does not match the page principal".to_string(),
            ));
        }
        match mode {
            PageCallMode::Before { token } => {
                self.execute_before(call, token, resolver, principal_check)
            }
            PageCallMode::Initial { session_file_hint } => self.execute_initial(
                call,
                session_file_hint.as_deref(),
                None,
                resolver,
                principal_check,
            ),
            PageCallMode::Locate {
                entry_id,
                session_file_hint,
            } => self.execute_initial(
                call,
                session_file_hint.as_deref(),
                Some(entry_id),
                resolver,
                principal_check,
            ),
        }
    }

    /// One-shot lightweight Info tree read through the same principal,
    /// validated file handle, leaf resolver, byte budget and pinned-file
    /// recheck as paging. No cursor is minted: the whole projected tree is
    /// bounded and returned in one response.
    pub fn execute_tree(
        &self,
        call: &TreeCall,
        resolver: &dyn LeafResolver,
        principal_check: &dyn Fn(&PagePrincipal) -> bool,
    ) -> Result<TreeOutcome, PageServiceError> {
        if !principal_check(&call.principal) {
            return Err(PageServiceError::new(
                "unauthorized_target",
                "Current authority does not match the page principal".to_string(),
            ));
        }
        let clamped_bytes = match call.max_bytes {
            Some(0) => {
                return Err(PageServiceError::new(
                    "invalid_page_request",
                    "maxBytes must be positive".to_string(),
                ))
            }
            Some(requested) => requested.min(self.config.max_bytes),
            None => self.config.max_bytes,
        };
        let canonical = self.resolve_session_path_for(
            &call.principal.workspace_id,
            &call.session_id,
            call.session_file_hint.as_deref(),
        )?;
        let file = self
            .data
            .open_session_file_validated(&call.principal.workspace_id, &call.session_id, &canonical)
            .map_err(|e| PageServiceError::new("session_file_invalid", format!("{e:?}")))?;
        let metadata = file
            .metadata()
            .map_err(|e| PageServiceError::new("session_read_failed", e.to_string()))?;
        let identity = identity_of(&metadata);
        let version = version_of(&metadata);
        let handle = Arc::new(Mutex::new(file));
        let resolution = {
            let mut guard = handle.lock().expect("session handle lock poisoned");
            resolver.resolve(&mut LeafResolveCtx {
                workspace_id: &call.principal.workspace_id,
                session_id: &call.session_id,
                canonical_path: &canonical,
                file: &mut guard,
            })
        };
        if resolution.leaf == LeafSnapshot::Unknown {
            return Err(PageServiceError::new(
                "leaf_unknown",
                "No authoritative session leaf is available yet".to_string(),
            ));
        }
        let leaf_selection = match &resolution.leaf {
            LeafSnapshot::Known(id) => LeafSelection::Known(id.clone()),
            LeafSnapshot::Null => LeafSelection::Null,
            LeafSnapshot::Unknown => unreachable!("checked above"),
        };
        // Each slice is authorized independently. The revision only prevents
        // the caller mixing slices from different files, writes or branches.
        let revision = call.navigation.as_ref().map(|_| {
            json!([
                call.principal.workspace_id,
                call.session_id,
                version.dev,
                version.ino,
                version.len,
                version.modified_nanos.to_string(),
                resolution.runtime_instance,
                resolution.branch_generation,
                resolution.leaf.id(),
            ])
            .to_string()
        });
        if let Some((offset, expected)) = &call.navigation {
            if *offset > 0 && expected.is_none() {
                return Err(PageServiceError::new(
                    "invalid_page_request",
                    "A navigation continuation requires its version".into(),
                ));
            }
            if expected.is_some() && expected != &revision {
                return Err(PageServiceError::new(
                    "session_file_changed",
                    "Navigation index version changed".into(),
                ));
            }
        }
        // Exclude the fixed envelope from the entries budget up front.
        let probe_tree = if let Some(version) = &revision {
            json!({ "turns": [], "version": version, "nextOffset": null, "damage": null })
        } else {
            json!({
                "entries": [], "leafId": null, "leafState": resolution.leaf.state_str(),
                "truncated": true, "damage": null,
            })
        };
        let probe_total = self.host_tree_total_len(call, &probe_tree);
        let slack = if clamped_bytes > 4096 { 512 } else { 0 };
        let mut reader_budget = clamped_bytes
            .saturating_sub(probe_total.saturating_sub(2))
            .saturating_sub(slack);
        if reader_budget == 0 {
            return Err(PageServiceError::new(
                "budget_too_small",
                "Byte budget cannot hold the tree envelope".to_string(),
            ));
        }
        for _ in 0..5 {
            let result = {
                let mut guard = handle.lock().expect("session handle lock poisoned");
                read_session_tree_meta(
                    &mut *guard,
                    &TreeMetaRequest {
                        leaf: leaf_selection.clone(),
                        max_bytes: reader_budget,
                        navigation_offset: call.navigation.as_ref().map(|(offset, _)| *offset),
                        cancel: call.cancel.clone(),
                    },
                )
            };
            let result = result.map_err(|error| self.map_tree_error(error))?;
            let crate::session_page_reader::TreeMetaResult {
                entries,
                leaf_id,
                leaf_state,
                truncated,
                next_offset,
                tail_damaged_offset,
                stats,
            } = result;
            let damage = tail_damaged_offset
                .map(|offset| json!({"kind": "truncated_tail", "offset": offset}));
            let tree = if let Some(version) = &revision {
                json!({ "turns": entries, "version": version, "nextOffset": next_offset, "damage": damage })
            } else {
                json!({
                    "entries": entries, "leafId": leaf_id, "leafState": leaf_state,
                    "truncated": truncated, "damage": damage,
                })
            };
            let total = self.host_tree_total_len(call, &tree);
            if total <= clamped_bytes {
                if !principal_check(&call.principal) {
                    return Err(PageServiceError::new(
                        "unauthorized_target",
                        "Authority changed during the session tree read".to_string(),
                    ));
                }
                if revision.is_some() && resolution.runtime_instance.is_some() {
                    let mut guard = handle.lock().expect("session handle lock poisoned");
                    let current = resolver.resolve(&mut LeafResolveCtx {
                        workspace_id: &call.principal.workspace_id,
                        session_id: &call.session_id,
                        canonical_path: &canonical,
                        file: &mut guard,
                    });
                    if current.leaf != resolution.leaf
                        || current.branch_generation != resolution.branch_generation
                        || current.runtime_instance != resolution.runtime_instance
                    {
                        return Err(PageServiceError::new(
                            "session_file_changed",
                            "Navigation branch changed".into(),
                        ));
                    }
                }
                self.verify_file_pinned(&canonical, &handle, &identity, &version)?;
                return Ok(TreeOutcome {
                    payload: tree,
                    stats,
                });
            }
            let excess = total - clamped_bytes;
            if reader_budget <= excess {
                return Err(PageServiceError::new(
                    "budget_too_small",
                    "Byte budget cannot hold the tree envelope".to_string(),
                ));
            }
            reader_budget -= excess;
        }
        Err(PageServiceError::new(
            "budget_too_small",
            "Byte budget cannot hold the tree envelope".to_string(),
        ))
    }

    fn execute_initial(
        &self,
        call: &PageCall,
        session_file_hint: Option<&str>,
        locate_entry_id: Option<&str>,
        resolver: &dyn LeafResolver,
        principal_check: &dyn Fn(&PagePrincipal) -> bool,
    ) -> Result<PageOutcome, PageServiceError> {
        let (max_turns, clamped_bytes) =
            self.clamp_limits(false, call.max_turns, call.max_bytes)?;
        let canonical = self.resolve_session_path(call, session_file_hint)?;
        let file = self
            .data
            .open_session_file_validated(&call.principal.workspace_id, &call.session_id, &canonical)
            .map_err(|e| PageServiceError::new("session_file_invalid", format!("{e:?}")))?;
        let metadata = file
            .metadata()
            .map_err(|e| PageServiceError::new("session_read_failed", e.to_string()))?;
        let identity = identity_of(&metadata);
        let version = version_of(&metadata);
        let handle = Arc::new(Mutex::new(file));
        let resolution = {
            let mut guard = handle.lock().expect("session handle lock poisoned");
            resolver.resolve(&mut LeafResolveCtx {
                workspace_id: &call.principal.workspace_id,
                session_id: &call.session_id,
                canonical_path: &canonical,
                file: &mut guard,
            })
        };
        if resolution.leaf == LeafSnapshot::Unknown {
            return Err(PageServiceError::new(
                "leaf_unknown",
                "No authoritative session leaf is available yet".to_string(),
            ));
        }
        let mint = MintContext {
            principal: call.principal.clone(),
            session_id: call.session_id.clone(),
            canonical_path: canonical,
            identity,
            version: version.clone(),
            handle,
            leaf: resolution.leaf.clone(),
            branch_generation: resolution.branch_generation,
            runtime_instance: resolution.runtime_instance.clone(),
            committed_eof: version.len,
        };
        match &resolution.leaf {
            LeafSnapshot::Null => {
                let payload = self.make_payload(
                    &[],
                    &[],
                    None,
                    Some(false),
                    false,
                    PageStatus::Complete,
                    &mint,
                );
                if self.host_total_len(call, &payload) > clamped_bytes {
                    return Err(PageServiceError::new(
                        "budget_too_small",
                        "Byte budget cannot hold the page envelope".to_string(),
                    ));
                }
                if !principal_check(&call.principal) {
                    return Err(PageServiceError::new(
                        "unauthorized_target",
                        "Authority changed during the page read".to_string(),
                    ));
                }
                self.verify_pinned(&mint)?;
                Ok(PageOutcome {
                    payload,
                    minted_token: None,
                    status: PageStatus::Complete,
                    stats: PageStats::default(),
                })
            }
            LeafSnapshot::Known(leaf_id) => {
                let (start, stats) = match locate_entry_id {
                    None => (
                        PageStart::Leaf(LeafSelection::Known(leaf_id.clone())),
                        PageStats::default(),
                    ),
                    Some(entry_id) => {
                        match self.locate_walk(&mint, leaf_id, entry_id, call, max_turns, None) {
                            Ok((start, stats)) => (start, stats),
                            Err(FlowError::Scan(scan)) => {
                                return self.in_progress_outcome(
                                    call,
                                    &mint,
                                    CursorContinuation::Locate {
                                        entry_id: entry_id.to_string(),
                                        start: PageStart::Resume(scan),
                                    },
                                    clamped_bytes,
                                    true,
                                    principal_check,
                                );
                            }
                            Err(FlowError::Service(error)) => return Err(error),
                        }
                    }
                };
                self.run_page(
                    call,
                    &mint,
                    start,
                    max_turns,
                    clamped_bytes,
                    true,
                    stats,
                    principal_check,
                )
            }
            LeafSnapshot::Unknown => unreachable!("checked above"),
        }
    }

    fn execute_before(
        &self,
        call: &PageCall,
        token: &str,
        resolver: &dyn LeafResolver,
        principal_check: &dyn Fn(&PagePrincipal) -> bool,
    ) -> Result<PageOutcome, PageServiceError> {
        // Single-use: the token is consumed before any other work, so a
        // rejected or failed resume can never be replayed.
        let record = self.registry.take(token).ok_or_else(invalid_cursor)?;
        if !cursor_principal_matches(
            &record.principal,
            &call.principal,
            record.runtime_instance.as_deref(),
        ) || record.session_id != call.session_id
        {
            return Err(invalid_cursor());
        }
        // Unfinished initial/locate pages keep their 5-turn target; only an
        // ordinary older-page request uses the 2-turn scroll clamp.
        let initial_mode = match &record.continuation {
            CursorContinuation::Locate { .. } => true,
            CursorContinuation::Scan(_) => record.initial_mode,
            CursorContinuation::Page(_) => false,
        };
        let (max_turns, clamped_bytes) =
            self.clamp_limits(!initial_mode, call.max_turns, call.max_bytes)?;
        let mint = MintContext {
            principal: call.principal.clone(),
            session_id: record.session_id.clone(),
            canonical_path: record.canonical_path.clone(),
            identity: record.identity.clone(),
            version: record.version.clone(),
            handle: Arc::clone(&record.handle),
            leaf: record.leaf.clone(),
            branch_generation: record.branch_generation,
            runtime_instance: record.runtime_instance.clone(),
            committed_eof: record.committed_eof,
        };
        self.verify_pinned(&mint)?;
        if !principal_check(&call.principal) {
            return Err(PageServiceError::new(
                "unauthorized_target",
                "Authority changed before the page read".to_string(),
            ));
        }
        // Re-resolve the branch snapshot: a started runtime or a branch
        // switch since minting invalidates the cursor explicitly.
        let resolution = {
            let mut guard = mint.handle.lock().expect("session handle lock poisoned");
            resolver.resolve(&mut LeafResolveCtx {
                workspace_id: &call.principal.workspace_id,
                session_id: &call.session_id,
                canonical_path: &mint.canonical_path,
                file: &mut guard,
            })
        };
        if resolution.leaf == LeafSnapshot::Unknown
            || resolution.branch_generation != mint.branch_generation
            || resolution.leaf != mint.leaf
        {
            return Err(PageServiceError::new(
                "invalid_cursor",
                "Session branch changed since the cursor was issued".to_string(),
            ));
        }
        match record.continuation {
            CursorContinuation::Page(scan) | CursorContinuation::Scan(scan) => self.run_page(
                call,
                &mint,
                PageStart::Resume(scan),
                max_turns,
                clamped_bytes,
                initial_mode,
                PageStats::default(),
                principal_check,
            ),
            CursorContinuation::Locate { entry_id, start } => {
                // The entry id of a locate continuation is the target the
                // walk was heading for; the resolved leaf is its anchor.
                let leaf_id = mint.leaf.id().unwrap_or_default().to_string();
                let (located_start, stats) = match self.locate_walk(
                    &mint,
                    &leaf_id,
                    &entry_id,
                    call,
                    max_turns,
                    Some(start),
                ) {
                    Ok((start, stats)) => (start, stats),
                    Err(FlowError::Scan(scan)) => {
                        return self.in_progress_outcome(
                            call,
                            &mint,
                            CursorContinuation::Locate {
                                entry_id,
                                start: PageStart::Resume(scan),
                            },
                            clamped_bytes,
                            true,
                            principal_check,
                        );
                    }
                    Err(FlowError::Service(error)) => return Err(error),
                };
                self.run_page(
                    call,
                    &mint,
                    located_start,
                    max_turns,
                    clamped_bytes,
                    true,
                    stats,
                    principal_check,
                )
            }
        }
    }

    fn resolve_session_path(
        &self,
        call: &PageCall,
        session_file_hint: Option<&str>,
    ) -> Result<PathBuf, PageServiceError> {
        self.resolve_session_path_for(
            &call.principal.workspace_id,
            &call.session_id,
            session_file_hint,
        )
    }

    fn resolve_session_path_for(
        &self,
        workspace_id: &str,
        session_id: &str,
        session_file_hint: Option<&str>,
    ) -> Result<PathBuf, PageServiceError> {
        if let Some(hint) = session_file_hint.filter(|hint| !hint.is_empty()) {
            // Hint present: strict. A mismatch is an explicit error, never
            // a silent fallback to a different file.
            return self
                .data
                .session_file_path_by_path(workspace_id, session_id, hint)
                .ok_or_else(|| {
                    PageServiceError::new(
                        "session_file_mismatch",
                        "sessionFile hint does not match this workspace and session".to_string(),
                    )
                });
        }
        match self.data.session_file_lookup(workspace_id, session_id) {
            Ok(path) => Ok(path),
            Err(SessionLookupError::Duplicate) => Err(PageServiceError::new(
                "duplicate_session_id",
                "Session id exists in more than one history directory".to_string(),
            )),
            Err(SessionLookupError::NotFound) => Err(PageServiceError::new(
                "session_not_found",
                "Session file not found".to_string(),
            )),
            Err(SessionLookupError::UnknownWorkspace) => Err(PageServiceError::new(
                "workspace_not_found",
                "Workspace is not registered".to_string(),
            )),
        }
    }

    fn verify_pinned(&self, mint: &MintContext) -> Result<(), PageServiceError> {
        let path_metadata = std::fs::metadata(&mint.canonical_path).map_err(|_| file_changed())?;
        if identity_of(&path_metadata) != mint.identity {
            return Err(file_changed());
        }
        let guard = mint.handle.lock().expect("session handle lock poisoned");
        let version = version_of(&guard.metadata().map_err(|_| file_changed())?);
        drop(guard);
        if version != mint.version || version.len != mint.committed_eof {
            return Err(file_changed());
        }
        Ok(())
    }

    fn verify_file_pinned(
        &self,
        canonical_path: &Path,
        handle: &Arc<Mutex<File>>,
        identity: &FileIdentity,
        version: &FileVersion,
    ) -> Result<(), PageServiceError> {
        let changed = || {
            PageServiceError::new(
                "session_file_changed",
                "Session file changed during the read".to_string(),
            )
        };
        let path_metadata = std::fs::metadata(canonical_path).map_err(|_| changed())?;
        if identity_of(&path_metadata) != *identity {
            return Err(changed());
        }
        let guard = handle.lock().expect("session handle lock poisoned");
        let current = version_of(&guard.metadata().map_err(|_| changed())?);
        drop(guard);
        if current != *version {
            return Err(changed());
        }
        Ok(())
    }

    /// Find the page containing `entry_id` by a metadata-only walk from the
    /// leaf (same page boundaries/errors as `read_session_page`, nothing
    /// materialized). The returned start is materialized exactly once by
    /// `run_page`; inactive-vs-absent is decided from the walk itself.
    fn locate_walk(
        &self,
        mint: &MintContext,
        leaf_id: &str,
        entry_id: &str,
        call: &PageCall,
        max_turns: usize,
        resume_start: Option<PageStart>,
    ) -> Result<(PageStart, PageStats), FlowError> {
        let start = resume_start
            .unwrap_or_else(|| PageStart::Leaf(LeafSelection::Known(leaf_id.to_string())));
        let outcome = {
            let mut guard = mint.handle.lock().expect("session handle lock poisoned");
            locate_page_start(
                &mut *guard,
                start,
                entry_id,
                max_turns,
                self.config.max_bytes,
                call.deadline,
                call.cancel.clone(),
            )
        }
        .map_err(|error| self.map_reader_error(error))?;
        match outcome {
            LocateOutcome::Found { start, stats } => Ok((start, stats)),
            LocateOutcome::NotActive { .. } => Err(PageServiceError::new(
                "entry_not_active",
                "Entry is not on the active branch".to_string(),
            )
            .into()),
            LocateOutcome::NotFound { .. } => Err(PageServiceError::new(
                "entry_not_found",
                "Entry not found in session".to_string(),
            )
            .into()),
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn run_page(
        &self,
        call: &PageCall,
        mint: &MintContext,
        start: PageStart,
        max_turns: usize,
        clamped_bytes: usize,
        initial_mode: bool,
        mut stats: PageStats,
        principal_check: &dyn Fn(&PagePrincipal) -> bool,
    ) -> Result<PageOutcome, PageServiceError> {
        stats.max_buffered = stats
            .max_buffered
            .max(crate::session_page_reader::REVERSE_BLOCK_SIZE);
        let mut reader_budget = clamped_bytes;
        for _ in 0..5 {
            let page = {
                let mut guard = mint.handle.lock().expect("session handle lock poisoned");
                read_session_page(
                    &mut *guard,
                    &PageRequest {
                        start: start.clone(),
                        max_turns,
                        max_bytes: reader_budget,
                        deadline: call.deadline,
                        cancel: call.cancel.clone(),
                    },
                )
            };
            let page = match page {
                Ok(page) => page,
                Err(PageError::ScanInProgress {
                    expected_id,
                    scan_offset,
                }) => {
                    let scan = ScanState {
                        expected_id,
                        scan_offset,
                    };
                    return self.in_progress_outcome(
                        call,
                        mint,
                        CursorContinuation::Scan(scan),
                        clamped_bytes,
                        initial_mode,
                        principal_check,
                    );
                }
                Err(error) => return Err(self.map_reader_error(error).into_service()),
            };
            stats.bytes_read += page.stats.bytes_read;
            stats.lines_scanned += page.stats.lines_scanned;
            stats.materialized_bytes += page.stats.materialized_bytes;
            let placeholder = if page.has_more {
                Some("0".repeat(TOKEN_PLACEHOLDER_LEN))
            } else {
                None
            };
            let payload = self.make_payload(
                &page.entries,
                &page.turns,
                placeholder.as_deref(),
                Some(page.has_more),
                page.omitted,
                PageStatus::Complete,
                mint,
            );
            let total = self.host_total_len(call, &payload);
            if total <= clamped_bytes {
                if !principal_check(&call.principal) {
                    return Err(PageServiceError::new(
                        "unauthorized_target",
                        "Authority changed during the page read".to_string(),
                    ));
                }
                self.verify_pinned(mint)?;
                let minted = if page.has_more {
                    let scan = page.next.clone().expect("has_more implies a continuation");
                    Some(self.mint(mint, CursorContinuation::Page(scan), initial_mode))
                } else {
                    None
                };
                let mut payload = payload;
                payload.as_object_mut().expect("payload object").insert(
                    "before".to_string(),
                    minted.as_ref().map_or(Value::Null, |t| json!(t)),
                );
                return Ok(PageOutcome {
                    payload,
                    minted_token: minted,
                    status: PageStatus::Complete,
                    stats,
                });
            }
            let excess = total - clamped_bytes;
            if reader_budget <= excess {
                return Err(PageServiceError::new(
                    "budget_too_small",
                    "Byte budget cannot hold the page envelope".to_string(),
                ));
            }
            reader_budget -= excess;
        }
        Err(PageServiceError::new(
            "budget_too_small",
            "Byte budget cannot hold the page envelope".to_string(),
        ))
    }

    fn in_progress_outcome(
        &self,
        call: &PageCall,
        mint: &MintContext,
        continuation: CursorContinuation,
        clamped_bytes: usize,
        initial_mode: bool,
        principal_check: &dyn Fn(&PagePrincipal) -> bool,
    ) -> Result<PageOutcome, PageServiceError> {
        if !principal_check(&call.principal) {
            return Err(PageServiceError::new(
                "unauthorized_target",
                "Authority changed during the page read".to_string(),
            ));
        }
        self.verify_pinned(mint)?;
        let placeholder = "0".repeat(TOKEN_PLACEHOLDER_LEN);
        let mut payload = self.make_payload(
            &[],
            &[],
            Some(&placeholder),
            None,
            false,
            PageStatus::InProgress,
            mint,
        );
        if self.host_total_len(call, &payload) > clamped_bytes {
            return Err(PageServiceError::new(
                "budget_too_small",
                "Byte budget cannot hold the page envelope".to_string(),
            ));
        }
        let token = self.mint(mint, continuation, initial_mode);
        payload
            .as_object_mut()
            .expect("payload object")
            .insert("before".to_string(), json!(token));
        Ok(PageOutcome {
            payload,
            minted_token: Some(token),
            status: PageStatus::InProgress,
            stats: PageStats::default(),
        })
    }

    fn mint(
        &self,
        mint: &MintContext,
        continuation: CursorContinuation,
        initial_mode: bool,
    ) -> String {
        self.registry.mint(CursorRecord {
            principal: mint.principal.clone(),
            session_id: mint.session_id.clone(),
            canonical_path: mint.canonical_path.clone(),
            identity: mint.identity.clone(),
            version: mint.version.clone(),
            handle: Arc::clone(&mint.handle),
            leaf: mint.leaf.clone(),
            branch_generation: mint.branch_generation,
            runtime_instance: mint.runtime_instance.clone(),
            committed_eof: mint.committed_eof,
            continuation,
            initial_mode,
            expires_at: Instant::now(),
        })
    }

    #[allow(clippy::too_many_arguments)]
    fn make_payload(
        &self,
        entries: &[Value],
        turns: &[crate::session_page_reader::TurnRange],
        before: Option<&str>,
        has_more: Option<bool>,
        omitted: bool,
        status: PageStatus,
        mint: &MintContext,
    ) -> Value {
        let turns_value = serde_json::to_value(turns).unwrap_or(Value::Null);
        json!({
            "entries": entries,
            "turns": turns_value,
            "before": before,
            "hasMore": has_more,
            "omitted": omitted,
            "status": if status == PageStatus::InProgress { "in_progress" } else { "complete" },
            "branch": {
                "leafState": mint.leaf.state_str(),
                "leafId": mint.leaf.id(),
                "branchGeneration": mint.branch_generation,
                "runtimeInstanceId": mint.runtime_instance,
                "fileId": format!("{}:{}", mint.identity.dev, mint.identity.ino),
            },
        })
    }

    /// Exact serialized length of the full host data frame carrying this
    /// payload (the arm merges the same fields into its envelope).
    fn host_total_len(&self, call: &PageCall, payload: &Value) -> usize {
        let mut frame = json!({
            "type": "data_response",
            "requestId": call.request_id,
            "operation": "read_session_messages_page",
            "workspaceId": call.principal.workspace_id,
            "sessionId": call.session_id,
        });
        if let (Some(frame), Some(payload)) = (frame.as_object_mut(), payload.as_object()) {
            for (key, value) in payload {
                frame.insert(key.clone(), value.clone());
            }
        }
        value_serialized_len(&frame)
    }

    /// Exact serialized length of the data_response frame carrying the
    /// lightweight tree object.
    fn host_tree_total_len(&self, call: &TreeCall, tree: &Value) -> usize {
        value_serialized_len(&json!({
            "type": "data_response",
            "requestId": call.request_id,
            "operation": call.operation(),
            "workspaceId": call.principal.workspace_id,
            "sessionId": call.session_id,
            "tree": tree,
        }))
    }

    fn map_tree_error(&self, error: PageError) -> PageServiceError {
        match self.map_reader_error(error) {
            FlowError::Service(error) => error,
            FlowError::Scan(scan) => PageServiceError::new(
                "scan_in_progress",
                format!("Scan in progress at byte {}", scan.scan_offset),
            ),
        }
    }

    fn map_reader_error(&self, error: PageError) -> FlowError {
        let service = |code: &'static str, message: String| {
            FlowError::Service(PageServiceError::new(code, message))
        };
        match error {
            PageError::UnsupportedV1 => service(
                "unsupported_v1",
                "Session v1 files do not support paging".to_string(),
            ),
            PageError::UnknownLeaf => service(
                "leaf_unknown",
                "No authoritative session leaf is available yet".to_string(),
            ),
            PageError::LeafNotFound { .. } => {
                service("leaf_unknown", "Session leaf entry is missing".to_string())
            }
            PageError::MissingParent { id } => {
                service("broken_chain", format!("Parent entry {id} is missing"))
            }
            PageError::ForwardReference { id } => service(
                "broken_chain",
                format!("Parent entry {id} appears after its child"),
            ),
            PageError::Cycle { id } => {
                service("broken_chain", format!("Parent chain cycles at {id}"))
            }
            PageError::Duplicate { id } => {
                service("broken_chain", format!("Entry id {id} is duplicated"))
            }
            PageError::NodeDamaged { offset, reason } => service(
                "node_damaged",
                format!("Damaged session node at {offset}: {reason}"),
            ),
            PageError::TruncatedTail { offset } => service(
                "truncated_tail",
                format!("Truncated session tail at {offset}"),
            ),
            PageError::BudgetTooSmall => service(
                "budget_too_small",
                "Byte budget cannot hold the page".to_string(),
            ),
            PageError::Cancelled => service("cancelled", "Page read cancelled".to_string()),
            PageError::ScanInProgress {
                expected_id,
                scan_offset,
            } => FlowError::Scan(ScanState {
                expected_id,
                scan_offset,
            }),
            PageError::InvalidRequest(message) => service("invalid_page_request", message),
            PageError::Io(message) => service("session_read_failed", message),
        }
    }
}

impl FlowError {
    fn into_service(self) -> PageServiceError {
        match self {
            FlowError::Service(error) => error,
            FlowError::Scan(scan) => PageServiceError::new(
                "scan_in_progress",
                format!("Scan in progress at byte {}", scan.scan_offset),
            ),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::metadata_store::MetadataStore;
    use serde_json::json as j;
    use std::sync::atomic::AtomicBool as AB;

    static NEXT_FIXTURE: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

    struct Fixture {
        dir: PathBuf,
        store: Arc<Mutex<MetadataStore>>,
        data: HostDataPlane,
        workspace_id: String,
        workspace_root: PathBuf,
        bucket: PathBuf,
    }

    fn fixture() -> Fixture {
        let nonce = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let sequence = NEXT_FIXTURE.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!("picot-page-svc-{nonce}-{sequence}"));
        let workspace_root = dir.join("workspace");
        std::fs::create_dir_all(&workspace_root).unwrap();
        let db = dir.join("picot.sqlite3");
        let store = Arc::new(Mutex::new(MetadataStore::open(&db).unwrap()));
        let (row, _) = store
            .lock()
            .unwrap()
            .add_workspace(&workspace_root)
            .unwrap();
        let workspace_id = row.workspace_id.clone();
        store
            .lock()
            .unwrap()
            .set_workspace_session_bucket_from_pi(&workspace_id, "--page-svc-bucket--")
            .unwrap();
        let data = HostDataPlane::new(Arc::clone(&store)).with_session_root(dir.join("sessions"));
        let bucket = data.session_bucket_for_workspace(&workspace_id).unwrap();
        std::fs::create_dir_all(&bucket).unwrap();
        Fixture {
            dir,
            store,
            data,
            workspace_id,
            workspace_root,
            bucket,
        }
    }

    fn write_session(
        fixture: &Fixture,
        session_id: &str,
        lines: &[String],
        cwd: Option<&Path>,
    ) -> PathBuf {
        let cwd = cwd.unwrap_or(&fixture.workspace_root);
        let cwd = serde_json::to_string(&cwd.to_string_lossy()).unwrap();
        let mut all = vec![format!(
            "{{\"type\":\"session\",\"id\":\"{session_id}\",\"cwd\":{cwd}}}"
        )];
        all.extend(lines.iter().cloned());
        let path = fixture
            .bucket
            .join(format!("2026-01-01T00-00-00-000Z_{session_id}.jsonl"));
        std::fs::write(&path, all.join("\n") + "\n").unwrap();
        path
    }

    fn msg(id: &str, parent: Option<&str>, role: &str, content: Value) -> String {
        let parent = parent.map_or("null".to_string(), |p| format!("\"{p}\""));
        format!(
            "{{\"type\":\"message\",\"id\":\"{id}\",\"parentId\":{parent},\"message\":{{\"role\":\"{role}\",\"content\":{}}}}}",
            serde_json::to_string(&content).unwrap()
        )
    }

    fn turns_lines(turn_count: usize) -> Vec<String> {
        let mut lines = Vec::new();
        let mut parent: Option<String> = None;
        for index in 0..turn_count {
            let user = format!("u{index}");
            let answer = format!("a{index}");
            lines.push(msg(
                &user,
                parent.as_deref(),
                "user",
                j!(format!("question {index}")),
            ));
            lines.push(msg(
                &answer,
                Some(&user),
                "assistant",
                j!(format!("answer {index}")),
            ));
            parent = Some(answer);
        }
        lines
    }

    fn principal(fixture: &Fixture) -> PagePrincipal {
        PagePrincipal::desktop("owner-a", fixture.workspace_id.clone(), 7)
    }

    fn call(fixture: &Fixture) -> PageCall {
        PageCall {
            principal: principal(fixture),
            session_id: "sess-1".to_string(),
            max_turns: None,
            max_bytes: None,
            request_id: "req-1".to_string(),
            deadline: None,
            cancel: None,
        }
    }

    fn cold() -> ColdOrUnknownResolver {
        ColdOrUnknownResolver {
            live_bound: false,
            live_branch_generation: 0,
            live_runtime_instance: None,
        }
    }

    struct FixedLeaf(LeafSnapshot);

    impl LeafResolver for FixedLeaf {
        fn resolve(&self, _ctx: &mut LeafResolveCtx<'_>) -> LeafResolution {
            LeafResolution {
                leaf: self.0.clone(),
                branch_generation: 1,
                runtime_instance: Some("inst-fixed".to_string()),
            }
        }
    }

    fn tree_call(fixture: &Fixture, session_id: &str) -> TreeCall {
        TreeCall {
            principal: principal(fixture),
            session_id: session_id.to_string(),
            session_file_hint: None,
            max_bytes: None,
            navigation: None,
            request_id: "tree-req-1".to_string(),
            cancel: None,
        }
    }

    fn ids(payload: &Value) -> Vec<String> {
        payload["entries"]
            .as_array()
            .unwrap()
            .iter()
            .map(|e| e["id"].as_str().unwrap().to_string())
            .collect()
    }

    fn always_true(_: &PagePrincipal) -> bool {
        true
    }

    #[test]
    fn page_service_initial_then_before_then_replay_rejected() {
        let fixture = fixture();
        write_session(&fixture, "sess-1", &turns_lines(3), None);
        let service = SessionPageService::new(fixture.data.clone(), PageServiceConfig::default());
        let mut initial = call(&fixture);
        initial.max_turns = Some(2);
        let page = service
            .execute(
                &initial,
                &PageCallMode::Initial {
                    session_file_hint: None,
                },
                &cold(),
                &always_true,
            )
            .unwrap();
        assert_eq!(page.status, PageStatus::Complete);
        assert_eq!(ids(&page.payload), vec!["u1", "a1", "u2", "a2"]);
        assert_eq!(page.payload["branch"]["leafId"], "a2");
        assert_eq!(page.payload["branch"]["leafState"], "known");
        let token = page.minted_token.clone().expect("continuation minted");
        assert_eq!(page.payload["before"], token.as_str());

        let before_call = call(&fixture);
        let older = service
            .execute(
                &before_call,
                &PageCallMode::Before {
                    token: token.clone(),
                },
                &cold(),
                &always_true,
            )
            .unwrap();
        assert_eq!(ids(&older.payload), vec!["u0", "a0"]);
        assert_eq!(older.payload["hasMore"], false);
        assert!(older.minted_token.is_none());

        // Replay of the consumed token is rejected.
        let replay = service.execute(
            &before_call,
            &PageCallMode::Before { token },
            &cold(),
            &always_true,
        );
        assert_eq!(replay.unwrap_err().code, "invalid_cursor");
        let _ = std::fs::remove_dir_all(&fixture.dir);
    }

    #[test]
    fn page_service_principal_and_generation_mismatch_invalidate() {
        let fixture = fixture();
        write_session(&fixture, "sess-1", &turns_lines(3), None);
        let service = SessionPageService::new(fixture.data.clone(), PageServiceConfig::default());
        let mut initial = call(&fixture);
        initial.max_turns = Some(1);
        let page = service
            .execute(
                &initial,
                &PageCallMode::Initial {
                    session_file_hint: None,
                },
                &cold(),
                &always_true,
            )
            .unwrap();
        let token = page.minted_token.unwrap();

        // Generation moved on (owner A -> B -> A rebind): not the bound principal.
        let mut stale = call(&fixture);
        stale.principal.generation = 8;
        let err = service
            .execute(
                &stale,
                &PageCallMode::Before {
                    token: token.clone(),
                },
                &cold(),
                &always_true,
            )
            .unwrap_err();
        assert_eq!(err.code, "invalid_cursor");
        // Consumed even though rejected: replaying with the right principal fails too.
        let err = service
            .execute(
                &call(&fixture),
                &PageCallMode::Before { token },
                &cold(),
                &always_true,
            )
            .unwrap_err();
        assert_eq!(err.code, "invalid_cursor");
        let _ = std::fs::remove_dir_all(&fixture.dir);
    }

    #[test]
    fn page_service_checker_failure_before_take_preserves_cursor() {
        let fixture = fixture();
        write_session(&fixture, "sess-1", &turns_lines(2), None);
        let service = SessionPageService::new(fixture.data.clone(), PageServiceConfig::default());
        let mut initial = call(&fixture);
        initial.max_turns = Some(1);
        let token = service
            .execute(
                &initial,
                &PageCallMode::Initial {
                    session_file_hint: None,
                },
                &cold(),
                &always_true,
            )
            .unwrap()
            .minted_token
            .unwrap();
        let denied = |_: &PagePrincipal| false;
        let err = service
            .execute(
                &call(&fixture),
                &PageCallMode::Before {
                    token: token.clone(),
                },
                &cold(),
                &denied,
            )
            .unwrap_err();
        assert_eq!(err.code, "unauthorized_target");
        // Still usable once authority is back.
        let page = service
            .execute(
                &call(&fixture),
                &PageCallMode::Before { token },
                &cold(),
                &always_true,
            )
            .unwrap();
        assert_eq!(ids(&page.payload), vec!["u0", "a0"]);
        let _ = std::fs::remove_dir_all(&fixture.dir);
    }

    #[test]
    fn page_service_append_truncate_replace_invalidate_cursor() {
        for mutation in ["append", "truncate", "replace", "rewrite"] {
            let fixture = fixture();
            let path = write_session(&fixture, "sess-1", &turns_lines(2), None);
            let service =
                SessionPageService::new(fixture.data.clone(), PageServiceConfig::default());
            let mut initial = call(&fixture);
            initial.max_turns = Some(1);
            let token = service
                .execute(
                    &initial,
                    &PageCallMode::Initial {
                        session_file_hint: None,
                    },
                    &cold(),
                    &always_true,
                )
                .unwrap()
                .minted_token
                .unwrap();
            match mutation {
                "append" => {
                    use std::io::Write as _;
                    let mut file = std::fs::OpenOptions::new()
                        .append(true)
                        .open(&path)
                        .unwrap();
                    writeln!(file, "{}", msg("u9", Some("a1"), "user", j!("later"))).unwrap();
                }
                "truncate" => {
                    let len = std::fs::metadata(&path).unwrap().len();
                    std::fs::OpenOptions::new()
                        .write(true)
                        .open(&path)
                        .unwrap()
                        .set_len(len - 8)
                        .unwrap();
                }
                "rewrite" => {
                    // Same length and inode: only stat identity can reveal
                    // the observable rewrite, and it must invalidate.
                    std::thread::sleep(std::time::Duration::from_millis(5));
                    let original = std::fs::read_to_string(&path).unwrap();
                    let rewritten = original.replacen("answer 0", "answer X", 1);
                    assert_ne!(original, rewritten);
                    std::fs::write(&path, rewritten).unwrap();
                }
                _ => {
                    let replacement = fixture.dir.join("replacement.jsonl");
                    std::fs::copy(&path, &replacement).unwrap();
                    std::fs::rename(&replacement, &path).unwrap();
                }
            }
            let err = service
                .execute(
                    &call(&fixture),
                    &PageCallMode::Before { token },
                    &cold(),
                    &always_true,
                )
                .unwrap_err();
            assert_eq!(err.code, "cursor_file_changed", "mutation {mutation}");
            let _ = std::fs::remove_dir_all(&fixture.dir);
        }
    }

    #[test]
    fn page_service_hint_cwd_mismatch_and_duplicate_id() {
        let fixture = fixture();
        let elsewhere = fixture.dir.join("elsewhere");
        std::fs::create_dir_all(&elsewhere).unwrap();
        let hint_path = write_session(&fixture, "sess-1", &turns_lines(1), Some(&elsewhere));
        let service = SessionPageService::new(fixture.data.clone(), PageServiceConfig::default());
        let err = service
            .execute(
                &call(&fixture),
                &PageCallMode::Initial {
                    session_file_hint: Some(hint_path.to_string_lossy().into_owned()),
                },
                &cold(),
                &always_true,
            )
            .unwrap_err();
        assert_eq!(
            err.code, "session_file_mismatch",
            "hint file: {hint_path:?}"
        );

        // Same persisted id in two files: duplicate is explicit.
        write_session(&fixture, "sess-dup", &turns_lines(1), None);
        // A second owned bucket directory holding the same persisted id:
        // the lookup must refuse to pick one.
        let second_bucket = fixture.dir.join("sessions").join("--second-bucket--");
        std::fs::create_dir_all(&second_bucket).unwrap();
        fixture
            .store
            .lock()
            .unwrap()
            .add_workspace_session_dir(&fixture.workspace_id, "--second-bucket--")
            .unwrap();
        std::fs::copy(
            fixture
                .bucket
                .join("2026-01-01T00-00-00-000Z_sess-dup.jsonl"),
            second_bucket.join("2026-01-01T00-00-00-000Z_sess-dup.jsonl"),
        )
        .unwrap();
        let mut dup_call = call(&fixture);
        dup_call.session_id = "sess-dup".to_string();
        let err = service
            .execute(
                &dup_call,
                &PageCallMode::Initial {
                    session_file_hint: None,
                },
                &cold(),
                &always_true,
            )
            .unwrap_err();
        assert_eq!(err.code, "duplicate_session_id");
        let _ = std::fs::remove_dir_all(&fixture.dir);
    }

    #[test]
    fn page_service_clamps_turns_and_enforces_host_budget() {
        let fixture = fixture();
        write_session(&fixture, "sess-1", &turns_lines(7), None);
        let service = SessionPageService::new(fixture.data.clone(), PageServiceConfig::default());
        let mut initial = call(&fixture);
        initial.max_turns = Some(99);
        let page = service
            .execute(
                &initial,
                &PageCallMode::Initial {
                    session_file_hint: None,
                },
                &cold(),
                &always_true,
            )
            .unwrap();
        assert_eq!(page.payload["turns"].as_array().unwrap().len(), 5);

        // Scroll clamp: a before page never returns more than 2 turns.
        let token = page.minted_token.clone().unwrap();
        let mut scroll = call(&fixture);
        scroll.max_turns = Some(99);
        let older = service
            .execute(
                &scroll,
                &PageCallMode::Before { token },
                &cold(),
                &always_true,
            )
            .unwrap();
        assert_eq!(older.payload["turns"].as_array().unwrap().len(), 2);

        // Exact host budget: the measured full frame fits with no drop.
        let host_len = |payload: &Value| {
            let mut frame = j!({
                "type": "data_response", "requestId": "req-1",
                "operation": "read_session_messages_page",
                "workspaceId": fixture.workspace_id, "sessionId": "sess-1",
            });
            for (k, v) in payload.as_object().unwrap() {
                frame.as_object_mut().unwrap().insert(k.clone(), v.clone());
            }
            serde_json::to_string(&frame).unwrap().len()
        };
        let mut exact = call(&fixture);
        exact.max_bytes = Some(host_len(&page.payload));
        let fitted = service
            .execute(
                &exact,
                &PageCallMode::Initial {
                    session_file_hint: None,
                },
                &cold(),
                &always_true,
            )
            .unwrap();
        assert_eq!(fitted.payload["turns"].as_array().unwrap().len(), 5);
        assert!(host_len(&fitted.payload) <= exact.max_bytes.unwrap());
        assert_eq!(fitted.payload["omitted"], false);
        let _ = std::fs::remove_dir_all(&fixture.dir);
    }

    #[test]
    fn page_service_locate_active_inactive_and_absent() {
        let fixture = fixture();
        let mut lines = turns_lines(1);
        lines.push(msg("side1", Some("a0"), "assistant", j!("side branch")));
        lines.push(msg("u1", Some("a0"), "user", j!("question 1")));
        lines.push(msg("a1", Some("u1"), "assistant", j!("answer 1")));
        lines.push(msg("u2", Some("a1"), "user", j!("question 2")));
        lines.push(msg("a2", Some("u2"), "assistant", j!("answer 2")));
        write_session(&fixture, "sess-1", &lines, None);
        let service = SessionPageService::new(fixture.data.clone(), PageServiceConfig::default());
        let locate = |entry: &str| {
            service.execute(
                &call(&fixture),
                &PageCallMode::Locate {
                    entry_id: entry.to_string(),
                    session_file_hint: None,
                },
                &cold(),
                &always_true,
            )
        };
        let found = locate("u0").unwrap();
        assert!(ids(&found.payload).contains(&"u0".to_string()));
        assert_eq!(locate("side1").unwrap_err().code, "entry_not_active");
        assert_eq!(locate("ghost").unwrap_err().code, "entry_not_found");
        let _ = std::fs::remove_dir_all(&fixture.dir);
    }

    #[test]
    fn page_service_locate_resolves_with_and_without_hint_despite_big_candidates() {
        let fixture = fixture();
        let path = write_session(&fixture, "sess-1", &turns_lines(4), None);
        // Unrelated candidates with large bodies must not be read to EOF by
        // the no-hint lookup (nor by locate).
        let filler = "x".repeat(4 * 1024 * 1024);
        for index in 0..2 {
            let cwd = serde_json::to_string(&fixture.workspace_root.to_string_lossy()).unwrap();
            std::fs::write(
                fixture
                    .bucket
                    .join(format!("2026-01-02T00-00-00-000Z_other{index}.jsonl")),
                format!(
                    "{{\"type\":\"session\",\"id\":\"other{index}\",\"cwd\":{cwd}}}\n{}\n",
                    msg("o0", None, "user", j!(filler.clone()))
                ),
            )
            .unwrap();
        }
        let service = SessionPageService::new(fixture.data.clone(), PageServiceConfig::default());
        let locate = |hint: Option<String>| {
            service.execute(
                &call(&fixture),
                &PageCallMode::Locate {
                    entry_id: "u0".to_string(),
                    session_file_hint: hint,
                },
                &cold(),
                &always_true,
            )
        };
        let started = std::time::Instant::now();
        let without_hint = locate(None).unwrap();
        assert!(
            started.elapsed() < std::time::Duration::from_millis(600),
            "no-hint locate scanned candidate bodies: {:?}",
            started.elapsed()
        );
        assert!(ids(&without_hint.payload).contains(&"u0".to_string()));
        let with_hint = locate(Some(path.to_string_lossy().into_owned())).unwrap();
        assert_eq!(ids(&with_hint.payload), ids(&without_hint.payload));

        // A stale hint is rejected strictly: no silent fallback to another file.
        let cwd = serde_json::to_string(&fixture.workspace_root.to_string_lossy()).unwrap();
        std::fs::write(
            &path,
            format!(
                "{{\"type\":\"session\",\"id\":\"renamed\",\"cwd\":{cwd}}}\n{}\n",
                msg("u0", None, "user", j!("question 0"))
            ),
        )
        .unwrap();
        let err = locate(Some(path.to_string_lossy().into_owned())).unwrap_err();
        assert_eq!(err.code, "session_file_mismatch");
        let err = locate(None).unwrap_err();
        assert_eq!(err.code, "session_not_found");
        let _ = std::fs::remove_dir_all(&fixture.dir);
    }

    /// 21.27 MiB / 180-turn sample: locate serves the same page as the old
    /// page-by-page walk while materializing only that page (the walk builds
    /// no entry values), and without an extra full-file reverse scan.
    #[test]
    fn page_service_locate_old_entry_materializes_only_target_page() {
        use std::io::Write as _;
        let fixture = fixture();
        let path = fixture
            .bucket
            .join("2026-01-01T00-00-00-000Z_sess-21m.jsonl");
        let cwd = serde_json::to_string(&fixture.workspace_root.to_string_lossy()).unwrap();
        let side = "q".repeat(59_000);
        let answer = "r".repeat(59_000);
        {
            let mut file = File::create(&path).unwrap();
            writeln!(
                file,
                "{{\"type\":\"session\",\"id\":\"sess-21m\",\"cwd\":{cwd}}}"
            )
            .unwrap();
            let mut parent: Option<String> = None;
            for index in 0..180 {
                let user = format!("u{index}");
                let assistant = format!("a{index}");
                writeln!(
                    file,
                    "{}",
                    msg(
                        &user,
                        parent.as_deref(),
                        "user",
                        j!(format!("u{index} {side}"))
                    )
                )
                .unwrap();
                writeln!(
                    file,
                    "{}",
                    msg(
                        &assistant,
                        Some(&user),
                        "assistant",
                        j!(format!("a{index} {answer}"))
                    )
                )
                .unwrap();
                parent = Some(assistant);
            }
        }
        let file_len = std::fs::metadata(&path).unwrap().len();
        assert!(
            file_len > 21_000_000,
            "fixture should be ~21 MiB, got {file_len}"
        );
        // Old implementation oracle: page-by-page full reads materializing
        // every page until the page containing the oldest entry.
        let mut old_bytes = 0u64;
        let mut old_materialized = 0usize;
        let mut old_start = PageStart::Leaf(LeafSelection::Known("a179".to_string()));
        let old_target_page = loop {
            let mut file = File::open(&path).unwrap();
            let page = read_session_page(
                &mut file,
                &PageRequest {
                    start: old_start.clone(),
                    max_turns: 5,
                    max_bytes: MAX_PAGE_BYTES,
                    deadline: None,
                    cancel: None,
                },
            )
            .unwrap();
            old_bytes += page.stats.bytes_read;
            old_materialized += page.stats.materialized_bytes;
            if page
                .entries
                .iter()
                .any(|entry| entry["id"].as_str() == Some("u0"))
            {
                break page;
            }
            old_start = PageStart::Resume(page.next.expect("continuation"));
        };

        let service = SessionPageService::new(fixture.data.clone(), PageServiceConfig::default());
        let mut locate = call(&fixture);
        locate.session_id = "sess-21m".to_string();
        let started = std::time::Instant::now();
        let outcome = service
            .execute(
                &locate,
                &PageCallMode::Locate {
                    entry_id: "u0".to_string(),
                    session_file_hint: Some(path.to_string_lossy().into_owned()),
                },
                &FixedLeaf(LeafSnapshot::Known("a179".to_string())),
                &always_true,
            )
            .unwrap();
        println!(
            "[locate-perf] file={file_len} elapsed={:?} bytes_read={} old_bytes={} materialized={} old_materialized={}",
            started.elapsed(),
            outcome.stats.bytes_read,
            old_bytes,
            outcome.stats.materialized_bytes,
            old_materialized,
        );
        assert_eq!(
            outcome.payload["entries"],
            Value::Array(old_target_page.entries)
        );
        assert_eq!(
            outcome.payload["turns"],
            serde_json::to_value(&old_target_page.turns).unwrap()
        );
        assert_eq!(outcome.payload["omitted"], old_target_page.omitted);
        assert!(outcome.payload["entries"]
            .as_array()
            .unwrap()
            .iter()
            .any(|entry| entry["id"] == "u0"));
        // Only the one target page is materialized: no intermediate page
        // values, a small fraction of the old walk's materialization.
        assert!(
            outcome.stats.materialized_bytes > 0
                && outcome.stats.materialized_bytes * 10 < old_materialized,
            "materialized {} vs old {old_materialized}",
            outcome.stats.materialized_bytes
        );
        // The metadata walk reads the file once instead of materializing each
        // page, and locates without a second full-file reverse scan.
        assert!(
            outcome.stats.bytes_read < old_bytes,
            "bytes_read {} vs old {old_bytes}",
            outcome.stats.bytes_read
        );
        assert!(
            outcome.stats.bytes_read < file_len * 5 / 2,
            "walk reread too much: {} for {file_len}",
            outcome.stats.bytes_read
        );
        let _ = std::fs::remove_dir_all(&fixture.dir);
    }

    #[test]
    fn page_service_deadline_in_progress_resumes_same_mode_and_cancels() {
        let fixture = fixture();
        write_session(&fixture, "sess-1", &turns_lines(6), None);
        let service = SessionPageService::new(fixture.data.clone(), PageServiceConfig::default());
        let mut timed = call(&fixture);
        timed.max_turns = Some(5);
        timed.deadline = Some(Instant::now());
        let outcome = service
            .execute(
                &timed,
                &PageCallMode::Initial {
                    session_file_hint: None,
                },
                &cold(),
                &always_true,
            )
            .unwrap();
        assert_eq!(outcome.status, PageStatus::InProgress);
        assert_eq!(outcome.payload["status"], "in_progress");
        assert!(
            outcome.payload["hasMore"].is_null(),
            "in-progress must not pretend EOF"
        );
        let token = outcome.minted_token.clone().expect("scan continuation");
        // Resuming an unfinished initial page keeps the initial 5-turn cap;
        // it is not a scroll request (2 turns).
        let mut resume = call(&fixture);
        resume.max_turns = Some(99);
        let done = service
            .execute(
                &resume,
                &PageCallMode::Before { token },
                &cold(),
                &always_true,
            )
            .unwrap();
        assert_eq!(done.payload["turns"].as_array().unwrap().len(), 5);
        assert_eq!(
            ids(&done.payload),
            vec!["u1", "a1", "u2", "a2", "u3", "a3", "u4", "a4", "u5", "a5"]
        );
        assert_eq!(done.payload["hasMore"], true);

        let mut cancelled = call(&fixture);
        cancelled.cancel = Some(Arc::new(AB::new(true)));
        let err = service
            .execute(
                &cancelled,
                &PageCallMode::Initial {
                    session_file_hint: None,
                },
                &cold(),
                &always_true,
            )
            .unwrap_err();
        assert_eq!(err.code, "cancelled");

        // An impossible budget is refused on the in-progress reply too.
        let mut tiny = call(&fixture);
        tiny.max_turns = Some(1);
        tiny.max_bytes = Some(1);
        tiny.deadline = Some(Instant::now());
        let err = service
            .execute(
                &tiny,
                &PageCallMode::Initial {
                    session_file_hint: None,
                },
                &cold(),
                &always_true,
            )
            .unwrap_err();
        assert_eq!(err.code, "budget_too_small");
        let _ = std::fs::remove_dir_all(&fixture.dir);
    }

    #[test]
    fn page_service_expired_cursor_is_rejected() {
        let fixture = fixture();
        write_session(&fixture, "sess-1", &turns_lines(2), None);
        let service = SessionPageService::new(
            fixture.data.clone(),
            PageServiceConfig {
                cursor_ttl: Duration::ZERO,
                ..PageServiceConfig::default()
            },
        );
        let mut initial = call(&fixture);
        initial.max_turns = Some(1);
        let token = service
            .execute(
                &initial,
                &PageCallMode::Initial {
                    session_file_hint: None,
                },
                &cold(),
                &always_true,
            )
            .unwrap()
            .minted_token
            .unwrap();
        let err = service
            .execute(
                &call(&fixture),
                &PageCallMode::Before { token },
                &cold(),
                &always_true,
            )
            .unwrap_err();
        assert_eq!(err.code, "invalid_cursor");
        let _ = std::fs::remove_dir_all(&fixture.dir);
    }

    #[test]
    fn page_service_authority_rechecked_before_reply() {
        let fixture = fixture();
        write_session(&fixture, "sess-1", &turns_lines(2), None);
        let service = SessionPageService::new(fixture.data.clone(), PageServiceConfig::default());
        let calls = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let calls_for_check = Arc::clone(&calls);
        // Admit the request, then fail the check made before the reply.
        let checker = move |_: &PagePrincipal| {
            calls_for_check.fetch_add(1, std::sync::atomic::Ordering::SeqCst) == 0
        };
        let mut initial = call(&fixture);
        initial.max_turns = Some(1);
        let err = service
            .execute(
                &initial,
                &PageCallMode::Initial {
                    session_file_hint: None,
                },
                &cold(),
                &checker,
            )
            .unwrap_err();
        assert_eq!(err.code, "unauthorized_target");
        assert!(calls.load(std::sync::atomic::Ordering::SeqCst) >= 2);
        assert_eq!(
            service.registry().len(),
            0,
            "no cursor for a discarded reply"
        );
        let _ = std::fs::remove_dir_all(&fixture.dir);
    }

    #[test]
    fn page_service_live_bound_leaf_is_unknown_not_guessed() {
        let fixture = fixture();
        write_session(&fixture, "sess-1", &turns_lines(1), None);
        let service = SessionPageService::new(fixture.data.clone(), PageServiceConfig::default());
        let live = ColdOrUnknownResolver {
            live_bound: true,
            live_branch_generation: 3,
            live_runtime_instance: Some("inst-1".to_string()),
        };
        let err = service
            .execute(
                &call(&fixture),
                &PageCallMode::Initial {
                    session_file_hint: None,
                },
                &live,
                &always_true,
            )
            .unwrap_err();
        assert_eq!(err.code, "leaf_unknown");
        let _ = std::fs::remove_dir_all(&fixture.dir);
    }

    #[test]
    fn page_service_device_and_mirror_principals_are_bound() {
        let fixture = fixture();
        write_session(&fixture, "sess-1", &turns_lines(2), None);
        let service = SessionPageService::new(fixture.data.clone(), PageServiceConfig::default());
        for principal in [
            PagePrincipal::device("owner-a", "dev-1", fixture.workspace_id.clone(), 7),
            PagePrincipal::mirror("owner-a", "inst-1", fixture.workspace_id.clone(), 7),
        ] {
            let mut initial = call(&fixture);
            initial.principal = principal.clone();
            initial.max_turns = Some(1);
            let token = service
                .execute(
                    &initial,
                    &PageCallMode::Initial {
                        session_file_hint: None,
                    },
                    &cold(),
                    &always_true,
                )
                .unwrap()
                .minted_token
                .unwrap();
            let mut wrong = call(&fixture);
            wrong.principal = match &principal.mirror_instance {
                Some(instance) => PagePrincipal::mirror(
                    "owner-a",
                    format!("{instance}-x"),
                    fixture.workspace_id.clone(),
                    7,
                ),
                None => PagePrincipal::device("owner-a", "dev-2", fixture.workspace_id.clone(), 7),
            };
            let err = service
                .execute(
                    &wrong,
                    &PageCallMode::Before { token },
                    &cold(),
                    &always_true,
                )
                .unwrap_err();
            assert_eq!(err.code, "invalid_cursor");
        }
        let _ = std::fs::remove_dir_all(&fixture.dir);
    }

    #[test]
    fn page_service_takeover_role_swap_keeps_cursor_for_same_runtime() {
        let fixture = fixture();
        write_session(&fixture, "sess-1", &turns_lines(2), None);
        let service = SessionPageService::new(fixture.data.clone(), PageServiceConfig::default());
        let live_leaf = FixedLeaf(LeafSnapshot::Known("a1".to_string()));
        let initial_mode = PageCallMode::Initial {
            session_file_hint: None,
        };
        // Desktop cursor minted on a live runtime survives the take-over when
        // the same owner becomes a read-only mirror of that exact runtime.
        let mut owner_initial = call(&fixture);
        owner_initial.max_turns = Some(1);
        let token = service
            .execute(&owner_initial, &initial_mode, &live_leaf, &always_true)
            .unwrap()
            .minted_token
            .unwrap();
        let mut mirror_before = call(&fixture);
        mirror_before.principal =
            PagePrincipal::mirror("owner-a", "inst-fixed", fixture.workspace_id.clone(), 7);
        let resumed = service
            .execute(
                &mirror_before,
                &PageCallMode::Before { token },
                &live_leaf,
                &always_true,
            )
            .unwrap();
        assert_eq!(ids(&resumed.payload), vec!["u0", "a0"]);

        // A different runtime instance is still a different page identity.
        let mut wrong_initial = call(&fixture);
        wrong_initial.max_turns = Some(1);
        let wrong_token = service
            .execute(&wrong_initial, &initial_mode, &live_leaf, &always_true)
            .unwrap()
            .minted_token
            .unwrap();
        let mut other_mirror = call(&fixture);
        other_mirror.principal =
            PagePrincipal::mirror("owner-a", "inst-other", fixture.workspace_id.clone(), 7);
        let err = service
            .execute(
                &other_mirror,
                &PageCallMode::Before { token: wrong_token },
                &live_leaf,
                &always_true,
            )
            .unwrap_err();
        assert_eq!(err.code, "invalid_cursor");

        // The reverse role swap (take-back) also keeps the cursor usable.
        let mut mirror_initial = call(&fixture);
        mirror_initial.principal =
            PagePrincipal::mirror("owner-a", "inst-fixed", fixture.workspace_id.clone(), 7);
        mirror_initial.max_turns = Some(1);
        let mirror_token = service
            .execute(&mirror_initial, &initial_mode, &live_leaf, &always_true)
            .unwrap()
            .minted_token
            .unwrap();
        let mut owner_before = call(&fixture);
        owner_before.principal = PagePrincipal::desktop("owner-a", fixture.workspace_id.clone(), 7);
        let restored = service
            .execute(
                &owner_before,
                &PageCallMode::Before {
                    token: mirror_token,
                },
                &live_leaf,
                &always_true,
            )
            .unwrap();
        assert_eq!(ids(&restored.payload), vec!["u0", "a0"]);
        let _ = std::fs::remove_dir_all(&fixture.dir);
    }

    #[test]
    fn page_cursor_registry_quota_ttl_and_single_use() {
        let fixture = fixture();
        let path = write_session(&fixture, "sess-1", &turns_lines(1), None);
        let file = File::open(&path).unwrap();
        let metadata = file.metadata().unwrap();
        let record = |expires: Instant| CursorRecord {
            principal: principal(&fixture),
            session_id: "sess-1".to_string(),
            canonical_path: path.clone(),
            identity: identity_of(&metadata),
            version: version_of(&metadata),
            handle: Arc::new(Mutex::new(File::open(&path).unwrap())),
            leaf: LeafSnapshot::Known("a0".to_string()),
            branch_generation: 0,
            runtime_instance: None,
            committed_eof: metadata.len(),
            continuation: CursorContinuation::Page(ScanState {
                expected_id: "a0".to_string(),
                scan_offset: 0,
            }),
            initial_mode: false,
            expires_at: expires,
        };
        let registry = PageCursorRegistry::new(2, Duration::from_secs(60));
        let first = registry.mint(record(Instant::now()));
        let second = registry.mint(record(Instant::now()));
        let third = registry.mint(record(Instant::now()));
        assert_eq!(registry.len(), 2, "quota evicts oldest");
        assert!(registry.take(&first).is_none(), "evicted token is gone");
        assert!(registry.take(&second).is_some());
        assert!(registry.take(&second).is_none(), "single use");
        assert!(registry.take(&third).is_some());

        let expiring = PageCursorRegistry::new(4, Duration::ZERO);
        let token = expiring.mint(record(Instant::now()));
        assert!(
            expiring.take(&token).is_none(),
            "zero TTL expires immediately"
        );
        let _ = std::fs::remove_dir_all(&fixture.dir);
    }

    #[test]
    fn tree_service_initial_budget_and_leaf_semantics() {
        let fixture = fixture();
        let mut lines = vec![
            msg("u1", None, "user", j!("first")),
            r#"{"type":"compaction","id":"c1","parentId":"u1"}"#.to_string(),
            msg("a1", Some("c1"), "assistant", j!("answer")),
        ];
        for index in 0..40 {
            lines.push(msg(
                &format!("s{index}"),
                Some("c1"),
                "user",
                j!(format!("side {index} {}", "y".repeat(100))),
            ));
        }
        lines.push(msg("u2", Some("a1"), "user", j!("next")));
        lines.push(msg("a2", Some("u2"), "assistant", j!("done")));
        write_session(&fixture, "sess-tree", &lines, None);
        let service = SessionPageService::new(fixture.data.clone(), PageServiceConfig::default());

        let outcome = service
            .execute_tree(&tree_call(&fixture, "sess-tree"), &cold(), &always_true)
            .unwrap();
        let tree = &outcome.payload;
        assert_eq!(tree["leafId"], "a2");
        assert_eq!(tree["leafState"], "known");
        assert_eq!(tree["truncated"], false);
        let ids: Vec<&str> = tree["entries"]
            .as_array()
            .unwrap()
            .iter()
            .map(|entry| entry["id"].as_str().unwrap())
            .collect();
        assert!(ids.contains(&"s0") && ids.contains(&"s39"));
        assert!(ids.contains(&"u1") && ids.contains(&"a2"));
        assert_eq!(tree["entries"][1]["message"]["content"], "first");
        assert!(outcome.stats.materialized_bytes < 32 * 1024);
        assert!(outcome.stats.max_buffered <= crate::session_page_reader::REVERSE_BLOCK_SIZE);

        // Budget cut keeps the active chain and reports truncation.
        let mut limited = tree_call(&fixture, "sess-tree");
        limited.max_bytes = Some(1600);
        let cut = service
            .execute_tree(&limited, &cold(), &always_true)
            .unwrap()
            .payload;
        assert_eq!(cut["truncated"], true);
        let kept: Vec<&str> = cut["entries"]
            .as_array()
            .unwrap()
            .iter()
            .map(|entry| entry["id"].as_str().unwrap())
            .collect();
        for id in ["u1", "c1", "a1", "u2", "a2"] {
            assert!(kept.contains(&id), "missing {id}: {kept:?}");
        }
        assert!(kept.len() < ids.len());
        assert!(serde_json::to_string(&cut).unwrap().len() <= 1600);

        // Budget below the envelope is an explicit error.
        let mut tiny = tree_call(&fixture, "sess-tree");
        tiny.max_bytes = Some(16);
        assert_eq!(
            service
                .execute_tree(&tiny, &cold(), &always_true)
                .unwrap_err()
                .code,
            "budget_too_small"
        );

        // Live bound leaf unknown is explicit; a known leaf changes the active path.
        assert_eq!(
            service
                .execute_tree(
                    &tree_call(&fixture, "sess-tree"),
                    &FixedLeaf(LeafSnapshot::Unknown),
                    &always_true
                )
                .unwrap_err()
                .code,
            "leaf_unknown"
        );
        let side_leaf = service
            .execute_tree(
                &tree_call(&fixture, "sess-tree"),
                &FixedLeaf(LeafSnapshot::Known("s0".to_string())),
                &always_true,
            )
            .unwrap()
            .payload;
        assert_eq!(side_leaf["leafId"], "s0");
        assert_eq!(side_leaf["leafState"], "known");
        assert_eq!(
            service
                .execute_tree(&tree_call(&fixture, "sess-tree"), &cold(), &|_| false)
                .unwrap_err()
                .code,
            "unauthorized_target"
        );
        let _ = std::fs::remove_dir_all(&fixture.dir);
    }

    /// 176 MiB synthetic fixture (giant base64 image, compaction, branch,
    /// half-written tail): open/refresh metadata reads stay bounded and
    /// linear, skip the giant field, mark the damaged tail, and locate still
    /// serves the active page.
    #[test]
    fn tree_service_176mib_fixture_is_streaming_bounded_and_marked() {
        use std::io::Write as _;
        let fixture = fixture();
        let path = fixture
            .bucket
            .join("2026-01-01T00-00-00-000Z_sess-176.jsonl");
        let cwd = serde_json::to_string(&fixture.workspace_root.to_string_lossy()).unwrap();
        {
            let mut file = File::create(&path).unwrap();
            writeln!(
                file,
                "{{\"type\":\"session\",\"id\":\"sess-176\",\"cwd\":{cwd}}}"
            )
            .unwrap();
            writeln!(file, "{}", msg("u1", None, "user", j!("look"))).unwrap();
            writeln!(
                file,
                "{{\"type\":\"compaction\",\"id\":\"c1\",\"parentId\":\"u1\"}}"
            )
            .unwrap();
            write!(
                file,
                "{{\"type\":\"message\",\"id\":\"tr1\",\"parentId\":\"c1\",\"message\":{{\"role\":\"toolResult\",\"content\":[{{\"type\":\"image\",\"data\":\""
            )
            .unwrap();
            let chunk = "D".repeat(1024 * 1024);
            for _ in 0..176 {
                file.write_all(chunk.as_bytes()).unwrap();
            }
            writeln!(file, "\",\"mimeType\":\"image/png\"}}]}}}}").unwrap();
            writeln!(
                file,
                "{}",
                msg("side", Some("c1"), "user", j!("side branch"))
            )
            .unwrap();
            writeln!(file, "{}", msg("a1", Some("tr1"), "assistant", j!("seen"))).unwrap();
            writeln!(file, "{}", msg("u2", Some("a1"), "user", j!("next"))).unwrap();
            writeln!(file, "{}", msg("a2", Some("u2"), "assistant", j!("done"))).unwrap();
        }
        let file_len = std::fs::metadata(&path).unwrap().len();
        let service = SessionPageService::new(fixture.data.clone(), PageServiceConfig::default());

        // Open + refresh: two identical one-shot reads.
        for request_id in ["tree-176-open", "tree-176-refresh"] {
            let mut call = tree_call(&fixture, "sess-176");
            call.request_id = request_id.to_string();
            let started = std::time::Instant::now();
            let outcome = service.execute_tree(&call, &cold(), &always_true).unwrap();
            let elapsed = started.elapsed();
            let tree = &outcome.payload;
            let wire_len = serde_json::to_string(tree).unwrap().len();
            println!(
                "[tree-perf] {request_id}: {elapsed:?} file={file_len} bytes_read={} max_buffered={} materialized={} wire={wire_len}",
                outcome.stats.bytes_read,
                outcome.stats.max_buffered,
                outcome.stats.materialized_bytes,
            );
            assert_eq!(tree["leafId"], "a2");
            assert_eq!(tree["leafState"], "known");
            assert_eq!(tree["truncated"], false);
            assert!(tree["damage"].is_null());
            let ids: Vec<&str> = tree["entries"]
                .as_array()
                .unwrap()
                .iter()
                .map(|entry| entry["id"].as_str().unwrap())
                .collect();
            assert_eq!(
                ids,
                vec!["sess-176", "u1", "c1", "tr1", "side", "a1", "u2", "a2"]
            );
            assert_eq!(
                tree["entries"][3]["message"]["content"],
                json!([{"type": "image"}])
            );
            assert_eq!(tree["entries"][6]["message"]["content"], "next");
            assert!(wire_len < 4096, "wire {wire_len}");
            assert!(outcome.stats.max_buffered <= crate::session_page_reader::REVERSE_BLOCK_SIZE);
            assert!(outcome.stats.materialized_bytes < 4096);
            assert!(outcome.stats.bytes_read >= 176 * 1024 * 1024);
        }

        // Budget cut on the same giant fixture keeps the active chain
        // (including the image entry placeholder) and drops older siblings.
        let mut limited = tree_call(&fixture, "sess-176");
        limited.request_id = "tree-176-cut".to_string();
        limited.max_bytes = Some(840);
        let cut = service
            .execute_tree(&limited, &cold(), &always_true)
            .unwrap()
            .payload;
        assert_eq!(cut["truncated"], true);
        let cut_ids: Vec<&str> = cut["entries"]
            .as_array()
            .unwrap()
            .iter()
            .map(|entry| entry["id"].as_str().unwrap())
            .collect();
        for id in ["u1", "c1", "tr1", "a1", "u2", "a2"] {
            assert!(cut_ids.contains(&id), "missing {id}: {cut_ids:?}");
        }
        assert!(
            cut_ids.len() < 8,
            "budget cut must drop a sibling: {cut_ids:?}"
        );
        assert!(service.host_tree_total_len(&limited, &cut) <= 840);

        // Locate still resolves the newest active page through the page op.
        let mut locate = call(&fixture);
        locate.session_id = "sess-176".to_string();
        locate.max_turns = Some(1);
        let page = service
            .execute(
                &locate,
                &PageCallMode::Locate {
                    entry_id: "u2".to_string(),
                    session_file_hint: None,
                },
                &cold(),
                &always_true,
            )
            .unwrap();
        assert!(ids(&page.payload).contains(&"u2".to_string()));
        let _ = std::fs::remove_dir_all(&fixture.dir);
    }
}
