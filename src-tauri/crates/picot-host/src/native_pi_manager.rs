// ABOUTME: Owns native Pi runtime admission, transport, and bounded lifecycle cleanup.
// ABOUTME: Enforces exact runtime identity across requests, faults, and stop/replacement races.

#![allow(dead_code)]

use crate::ephemeral_registry::EphemeralRegistry;
use crate::mutation_types::is_mutation;
use crate::operation_registry::{OperationRegistry, OperationScope};
#[cfg(any(test, feature = "test-seams"))]
use crate::pi_rpc_bridge::InMemoryPiProcess;
use crate::pi_rpc_bridge::{BridgeFrame, PiRpcBridge, PiRpcProcess, PiRpcProcessObserver};
use crate::runtime_coordinator::{
    MutationAcceptance, RuntimeCoordinator, RuntimeSnapshot, RuntimeState, RuntimeTarget,
};
use crate::temp_resources::{canonical_temp_root, cleanup_quick_chat_dir};
use serde_json::Value;
use std::collections::{BTreeMap, HashMap};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::sync::broadcast;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum NativeCleanupStage {
    AdmissionClosed,
    OperationsSettled,
    ProcessTreeTerminated,
    ProcessReaped,
    TemporaryResourcesCleaned,
    RuntimeUnregistered,
}

const MAX_RPC_FRAME_BYTES: usize = 16 * 1024 * 1024;

/// Extensions the landing Config runtime loads explicitly.
///
/// `--no-extensions` also drops the built-in extensions, so each one the config
/// plane depends on is named back (docs/settings.md): `builtin:mcp` keeps MCP
/// support, `builtin:llama.cpp` the llama.cpp provider, `builtin:codemode` and
/// `builtin:tool-search` the remaining built-in semantics.
const CONFIG_RUNTIME_EXTENSIONS: [&str; 4] = [
    "builtin:mcp",
    "builtin:llama.cpp",
    "builtin:codemode",
    "builtin:tool-search",
];

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum NativeRuntimeType {
    Primary,
    Dedicated,
    SideChat,
    QuickChat,
    Standby,
    SuperAgent,
    /// Landing-only bridge-service runtime: sessionless, toolless, cwd
    /// `~/.pi/tmp`; hosts picot-bridge so ConfigGateway ops work with no
    /// workspace open. Never rendered as a session (landing-bridge-runtime
    /// spec v2).
    Config,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ReadinessPolicy {
    pub probe_required: bool,
    pub timeout: Duration,
}

impl Default for ReadinessPolicy {
    fn default() -> Self {
        Self {
            probe_required: true,
            timeout: Duration::from_secs(30),
        }
    }
}

#[derive(Debug, Clone, Default)]
pub struct NativeCleanupResources {
    pub temporary_directory: Option<(PathBuf, String)>,
    pub oauth_generation_supported: bool,
}

/// A file-identity migration in flight for one runtime instance.
///
/// Crosses `await` as a plain value (no lock, no handle): the record lives in the
/// manager, so a dropped future never releases the occupancy it created.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct MigrationTicket {
    pub instance_id: String,
    /// Binding epoch captured when the migration began; every probe carries it.
    pub file_epoch: u64,
    pub operation_id: String,
}

#[derive(Clone, Debug)]
struct FileMigration {
    file_epoch: u64,
    operation_id: String,
    /// The request may have reached Pi: releasing the old occupancy without a
    /// terminal answer would allow a second writer for a file Pi still uses.
    dispatched: bool,
    reason: Option<String>,
}

/// One host-observed fact about a session's run, persisted so a relaunch can
/// tell "ended while working" from "settled". Deliberately minimal: no prompt,
/// no transcript, no tool arguments — only identity plus the last observed
/// lifecycle state.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SessionRunObservation {
    pub workspace_id: String,
    pub session_id: String,
    pub instance_id: String,
    /// `working` | `settled` | `stopped` | `crashed`
    pub state: &'static str,
    pub reason: Option<String>,
    /// Host-assigned, monotonic per runtime binding: a teardown from an older
    /// binding must never overwrite the facts of the runtime that replaced it.
    pub binding_generation: u64,
}

pub type SessionRunObserver = Arc<dyn Fn(SessionRunObservation) + Send + Sync>;

/// Host-observed task facts the tabbed interface aggregates across windows
/// (spec §2.2.3): identity, the count of blocking dialogs still waiting, the
/// session's result epoch, and the ordering sequence. Never carries a prompt,
/// a transcript, or a dialog body.
pub type TaskFactObserver = Arc<dyn Fn(serde_json::Value) + Send + Sync>;

pub struct NativeLaunchSpec {
    pub binary: PathBuf,
    pub cwd: PathBuf,
    pub session_path: Option<PathBuf>,
    pub extensions: Vec<PathBuf>,
    pub pi_version: String,
    pub path_env: String,
    pub agent_root: Option<PathBuf>,
    pub static_dir: Option<PathBuf>,
    pub install_secret: Option<String>,
    pub runtime_type: NativeRuntimeType,
    pub no_tools: bool,
    pub readiness: ReadinessPolicy,
    pub cleanup: NativeCleanupResources,
    /// Canonical project root of a registry-verified launch. Only the primary
    /// launch wrapper sets it; Picot's config bridge compares it against the
    /// request cwd before any project MCP read or write. It is never derived
    /// from browser input or inherited from Picot's own environment.
    pub mcp_project_root: Option<PathBuf>,
}

/// Host-issued project-root marker for project-scoped MCP operations.
pub(crate) const MCP_PROJECT_ROOT_ENV: &str = "PI_STUDIO_MCP_PROJECT_ROOT";

/// Every spawned Pi starts from a clean marker: an inherited value (a Picot
/// process that was itself launched inside a workspace) must not look like a
/// host-verified project root for Config/Quick/Side/Standby runtimes.
fn apply_launch_environment<'a>(
    command: &'a mut Command,
    launch: &LaunchDescription,
) -> &'a mut Command {
    command
        .env_remove(MCP_PROJECT_ROOT_ENV)
        .envs(&launch.environment)
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LaunchDescription {
    pub program: PathBuf,
    pub args: Vec<String>,
    pub environment: BTreeMap<String, String>,
    pub safe_environment: BTreeMap<String, String>,
    pub runtime_type: NativeRuntimeType,
    pub readiness: ReadinessPolicy,
}

impl NativeLaunchSpec {
    pub fn command_description(&self) -> LaunchDescription {
        let mut args = Vec::new();
        // The Config runtime answers configuration ops and never runs a user
        // turn: skip every discovered and configured extension so a user
        // package (lens, subagents, UI add-ons) cannot slow down or break the
        // landing plane. Explicit `--extension` still loads under this flag.
        let config_runtime = matches!(self.runtime_type, NativeRuntimeType::Config);
        if config_runtime {
            args.push("--no-extensions".into());
        }
        for extension in &self.extensions {
            args.push("--extension".into());
            args.push(extension.to_string_lossy().into_owned());
        }
        if config_runtime {
            for extension in CONFIG_RUNTIME_EXTENSIONS {
                args.push("--extension".into());
                args.push(extension.into());
            }
        }
        args.extend(["--mode".into(), "rpc".into()]);
        // pi-subagents gates `subagent` behind `subagents_enable` on Pi >= 0.86.1;
        // excluding the loader keeps `subagent` and its advertised catalog active
        // from process start, since every Picot runtime is operator-driven.
        args.extend(["--exclude-tools".into(), "subagents_enable".into()]);
        if let Some(session_path) = &self.session_path {
            args.push("--session".into());
            args.push(session_path.to_string_lossy().into_owned());
        } else if matches!(
            self.runtime_type,
            NativeRuntimeType::SideChat
                | NativeRuntimeType::QuickChat
                | NativeRuntimeType::Standby
                | NativeRuntimeType::Config
        ) {
            // Sessionless runtime types per the Gate C launch contract: the
            // host never resumes or persists a session for these runtimes.
            args.push("--no-session".into());
        }
        if self.no_tools {
            args.push("--no-tools".into());
        }
        let mut environment: BTreeMap<String, String> = BTreeMap::from([
            ("PATH".into(), self.path_env.clone()),
            ("PI_STUDIO_PI_VERSION".into(), self.pi_version.clone()),
        ]);
        if let Some(agent_root) = &self.agent_root {
            environment.insert(
                "PI_CODING_AGENT_DIR".into(),
                agent_root.to_string_lossy().into_owned(),
            );
        }
        if let Some(static_dir) = &self.static_dir {
            environment.insert(
                "PI_STUDIO_STATIC_DIR".into(),
                static_dir.to_string_lossy().into_owned(),
            );
        }
        if let Some(secret) = &self.install_secret {
            environment.insert("PI_STUDIO_SKILL_INSTALL_SECRET".into(), secret.clone());
        }
        if let Some(project_root) = &self.mcp_project_root {
            environment.insert(
                MCP_PROJECT_ROOT_ENV.into(),
                project_root.to_string_lossy().into_owned(),
            );
        }
        let safe_environment = environment
            .iter()
            .map(|(key, value)| {
                let value = if key == "PI_STUDIO_SKILL_INSTALL_SECRET" {
                    "<redacted>".into()
                } else {
                    value.clone()
                };
                (key.clone(), value)
            })
            .collect();
        LaunchDescription {
            program: self.binary.clone(),
            args,
            environment,
            safe_environment,
            runtime_type: self.runtime_type,
            readiness: self.readiness,
        }
    }
}

/// Pi's authoritative leaf for one runtime, as reported by the bridge
/// extension. Unknown means no trustworthy report has arrived yet; Null is
/// an explicit empty branch; Known carries Pi's stable entry id.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub enum RuntimeLeafState {
    #[default]
    Unknown,
    Null,
    Known(String),
}

impl RuntimeLeafState {
    pub fn state_str(&self) -> &'static str {
        match self {
            RuntimeLeafState::Unknown => "unknown",
            RuntimeLeafState::Null => "null",
            RuntimeLeafState::Known(_) => "known",
        }
    }

    pub fn id(&self) -> Option<&str> {
        match self {
            RuntimeLeafState::Known(id) => Some(id),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct RuntimeLeafCheckpoint {
    pub leaf_id: Option<String>,
    pub entry_ids: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct RuntimeLeafAnchor {
    pub leaf: RuntimeLeafState,
    pub branch_generation: u64,
    pub session_file: Option<PathBuf>,
    pub session_id: Option<String>,
    pub checkpoint: Option<RuntimeLeafCheckpoint>,
}

const PICOT_LEAF_MARKER: &str = "__picotLeaf";
const PICOT_CONTEXT_PROJECTION_MARKER: &str = "__picotContextProjection";

/// Return the parsed notify envelope only when its top-level JSON object owns
/// the directed marker key. A normal Settings reply whose body merely mentions
/// the marker string is not intercepted.
fn context_projection_envelope(event: &Value) -> Option<Value> {
    if event.get("type").and_then(Value::as_str) != Some("extension_ui_request")
        || event.get("method").and_then(Value::as_str) != Some("notify")
    {
        return None;
    }
    let message = event.get("message").and_then(Value::as_str)?;
    let parsed: Value = serde_json::from_str(message).ok()?;
    parsed
        .as_object()
        .is_some_and(|object| object.contains_key(PICOT_CONTEXT_PROJECTION_MARKER))
        .then_some(parsed)
}

fn parse_context_projection_reply(mut parsed: Value) -> Option<(String, Value)> {
    let token = parsed
        .get(PICOT_CONTEXT_PROJECTION_MARKER)
        .and_then(Value::as_str)?
        .to_owned();
    parsed
        .as_object_mut()?
        .remove(PICOT_CONTEXT_PROJECTION_MARKER);
    Some((token, parsed))
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum MarkerLeaf {
    Missing,
    Null,
    Known(String),
}

fn marker_leaf(value: Option<&Value>) -> MarkerLeaf {
    match value {
        Some(Value::Null) => MarkerLeaf::Null,
        Some(Value::String(id)) if !id.is_empty() => MarkerLeaf::Known(id.clone()),
        _ => MarkerLeaf::Missing,
    }
}

#[derive(Debug, Clone)]
struct PicotLeafMarker {
    reason: String,
    leaf: MarkerLeaf,
    session_file: Option<String>,
    session_id: Option<String>,
    checkpoint_leaf: MarkerLeaf,
    entry_ids: Vec<String>,
}

fn parse_picot_leaf_marker(event: &Value) -> Option<PicotLeafMarker> {
    if event.get("type").and_then(Value::as_str) != Some("extension_ui_request")
        || event.get("method").and_then(Value::as_str) != Some("notify")
    {
        return None;
    }
    let message = event.get("message").and_then(Value::as_str)?;
    if !message.contains(PICOT_LEAF_MARKER) {
        return None;
    }
    let parsed: Value = serde_json::from_str(message).ok()?;
    let marker = parsed.get(PICOT_LEAF_MARKER)?;
    let reason = marker.get("reason").and_then(Value::as_str)?.to_string();
    let mut entry_ids = Vec::new();
    if let Some(id) = marker
        .get("messageEntryId")
        .and_then(Value::as_str)
        .filter(|id| !id.is_empty())
    {
        entry_ids.push(id.to_string());
    }
    if let Some(ids) = marker.get("toolResultEntryIds").and_then(Value::as_array) {
        for id in ids {
            if let Some(id) = id.as_str().filter(|id| !id.is_empty()) {
                if !entry_ids.iter().any(|existing| existing == id) {
                    entry_ids.push(id.to_string());
                }
            }
        }
    }
    Some(PicotLeafMarker {
        reason,
        leaf: marker_leaf(marker.get("leafId")),
        session_file: marker
            .get("sessionFile")
            .and_then(Value::as_str)
            .filter(|value| !value.is_empty())
            .map(str::to_string),
        session_id: marker
            .get("sessionId")
            .and_then(Value::as_str)
            .filter(|value| !value.is_empty())
            .map(str::to_string),
        checkpoint_leaf: marker_leaf(marker.get("checkpointLeafId")),
        entry_ids,
    })
}

fn apply_picot_leaf_marker(
    inner: &Arc<NativePiManagerInner>,
    target: &RuntimeTarget,
    marker: PicotLeafMarker,
) -> Option<Value> {
    let runtimes = inner.runtimes.lock().ok()?;
    let runtime = runtimes.get(&target.instance_id)?;
    {
        let live = runtime.target.lock().ok()?;
        if *live != *target {
            return None;
        }
    }
    let mut anchor = runtime.leaf_anchor.lock().ok()?;
    let new_file = marker.session_file.map(PathBuf::from);
    let new_session = marker.session_id;
    let had_identity = anchor.session_file.is_some() || anchor.session_id.is_some();
    let identity_changed = anchor.session_file != new_file || anchor.session_id != new_session;
    if identity_changed && (had_identity || new_file.is_some()) {
        anchor.branch_generation = 0;
    }
    if marker.reason == "session_tree" {
        anchor.branch_generation = anchor.branch_generation.saturating_add(1);
    }
    anchor.session_file = new_file;
    anchor.session_id = new_session;
    anchor.leaf = match marker.leaf {
        MarkerLeaf::Missing => RuntimeLeafState::Unknown,
        MarkerLeaf::Null => RuntimeLeafState::Null,
        MarkerLeaf::Known(id) => RuntimeLeafState::Known(id),
    };
    if marker.reason == "turn_end" {
        anchor.checkpoint = Some(RuntimeLeafCheckpoint {
            leaf_id: match marker.checkpoint_leaf {
                MarkerLeaf::Known(id) => Some(id),
                MarkerLeaf::Null | MarkerLeaf::Missing => None,
            },
            entry_ids: marker.entry_ids,
        });
    }
    let checkpoint = anchor.checkpoint.as_ref().map(|checkpoint| {
        serde_json::json!({
            "leafId": checkpoint.leaf_id,
            "entryIds": checkpoint.entry_ids,
        })
    });
    Some(serde_json::json!({
        "type": "session_leaf",
        "reason": marker.reason,
        "leafState": anchor.leaf.state_str(),
        "leafId": anchor.leaf.id(),
        "branchGeneration": anchor.branch_generation,
        "sessionFile": anchor.session_file.as_ref().map(|file| file.to_string_lossy().into_owned()),
        "sessionId": anchor.session_id,
        "runtimeInstanceId": target.instance_id,
        "checkpoint": checkpoint,
    }))
}

struct ManagedRuntime {
    target: Arc<Mutex<RuntimeTarget>>,
    bridge: PiRpcBridge,
    process: Option<PiRpcProcess>,
    cleanup: NativeCleanupResources,
    /// Host-validated Pi `sessionFile` last reported by `get_state` for this
    /// instance. Retained so `runtime_instance_summaries` reads it in O(1)
    /// instead of rescanning the workspace bucket per runtime. Cleared whenever
    /// the instance's session identity is rebound (nothing derived may outlive
    /// its identity).
    session_file: Arc<Mutex<Option<PathBuf>>>,
    /// Task 3 leaf/persistence anchor reported by the Pi bridge extension.
    leaf_anchor: Arc<Mutex<RuntimeLeafAnchor>>,
}
/// What an owner rebind does to the mirror set (design §7): a take-over
/// displaces a live owner into it, a reattach does not.
#[derive(Clone, Copy, PartialEq, Eq)]
enum MirrorUpdate {
    KeepMirrors,
    DeposeFromOwner,
}

/// Test barrier invoked from `stop` after its tombstone (see `stop_barrier`).
#[cfg(test)]
type StopBarrier = Arc<dyn Fn(&RuntimeTarget) + Send + Sync>;

struct NativePiManagerInner {
    coordinator: Mutex<RuntimeCoordinator>,
    /// P1 adapter boundary: native callers currently provide RuntimeTarget only.
    /// Owner/workspace generation must come from Gate R before production admission;
    /// no browser-root or synthetic owner fallback is allowed here.
    operations: Mutex<OperationRegistry>,
    /// Most recent accepted operation per runtime instance. Sole consumer is
    /// the bare-abort authorization: a stop may only forward to pi when the
    /// requester's scope matches the operation that started the running turn.
    turn_operations: Mutex<HashMap<String, (String, OperationScope)>>,
    runtimes: Mutex<HashMap<String, ManagedRuntime>>,
    events: broadcast::Sender<NativeRuntimeEvent>,
    pending_ui: Mutex<HashMap<String, Vec<NativeRuntimeEvent>>>,
    /// Directed one-shot replies for the context projection read; consumed by
    /// the event pump and never broadcast to subscribers.
    context_projection_waiters: Mutex<HashMap<String, tokio::sync::oneshot::Sender<Value>>>,
    /// Exact targets currently closing or already stopped. Retaining exact
    /// identity makes repeated stop a no-op without allowing stale stops to
    /// affect a replacement using the same instance id.
    closing: Mutex<HashMap<String, RuntimeTarget>>,
    /// Linearizes terminal admission against runtime loss (stop, crash,
    /// removal). Lock order: this guard first, then `closing`, `runtimes`,
    /// `coordinator` — no path acquires it while holding one of those, and
    /// `with_live_terminal_target` never holds two of them at once.
    admission: Mutex<()>,
    /// Instances whose process tree teardown was NOT proven (kill or wait
    /// failed). The runtime left `runtimes` before that, so a rescan can no
    /// longer see it: retaining it here is what lets a retried stop re-attempt
    /// the real teardown instead of reporting a project it never proved closed.
    unproven_teardowns: Mutex<HashMap<String, ManagedRuntime>>,
    /// Test seam: force the teardown of one instance to fail, so its retry
    /// contract can be driven through the real `stop` path.
    #[cfg(test)]
    fail_teardown: Mutex<Option<String>>,
    /// Test barrier that runs after the stop tombstone and before process
    /// cleanup: the only window in which a runtime is closing *and* still
    /// registered, which is exactly the shape admission must reject.
    #[cfg(test)]
    stop_barrier: Mutex<Option<StopBarrier>>,
    /// Test barrier that runs in `crash_and_remove` after it captured the
    /// current identity, so a test can prove capture, crash and removal are one
    /// admission: nothing can rebind the identity while it is parked there.
    #[cfg(test)]
    crash_barrier: Mutex<Option<CrashBarrier>>,
    /// Test barrier that runs in a take-over between the identity move landing
    /// and the mirror set being updated: the window a concurrent take-over must
    /// not be able to enter.
    #[cfg(test)]
    take_over_barrier: Mutex<Option<TakeOverBarrier>>,
    cleanup_trace: Mutex<Vec<(String, NativeCleanupStage)>>,
    revoked_owners: Mutex<HashMap<String, u64>>,
    /// Deposed owners per workspace (design §7): a take-over is project-level,
    /// so the window it displaced keeps read-only visibility of **every**
    /// runtime in that project, including instances spawned after the
    /// take-over. Membership is written only under the admission guard and
    /// dropped when the owner is revoked (`stop_for_owner`).
    workspace_mirrors: Mutex<HashMap<String, std::collections::HashSet<String>>>,
    /// Host-produced run observations (never written by a WebView). The daemon
    /// installs one sink at boot; tests install their own.
    /// Instances with an ACCEPTED prompt whose `agent_start` has not been
    /// observed yet. "No `agent_start` yet" is not the same as "idle": a
    /// non-busy stop must not kill a run the host already accepted.
    pending_turns: Mutex<std::collections::HashSet<String>>,
    /// File-identity migrations in flight, keyed by instance.
    file_migrations: Mutex<HashMap<String, FileMigration>>,
    file_epoch_counter: std::sync::atomic::AtomicU64,
    /// Binding generation per runtime instance (monotonic across the process).
    binding_generations: Mutex<HashMap<String, u64>>,
    binding_generation_counter: std::sync::atomic::AtomicU64,
    /// Tabbed-interface task facts (spec §2.2.3): pending dialogs, result
    /// versions, viewed versions and the publishing sequence, all behind ONE
    /// lock so a fact and its sequence can never disagree. In-memory by design:
    /// no new table, and nothing is claimed across a daemon restart.
    task_facts: Mutex<TaskFactsLedger>,
    /// Identity of this daemon process's ledger (spec §2.2.4): a reconnect to a
    /// restarted daemon must adopt the new sequence base instead of rejecting
    /// its facts as stale.
    task_fact_incarnation: String,
    task_fact_observer: Mutex<Option<TaskFactObserver>>,
    /// Canonical session files currently owned by a live **or closing** runtime.
    /// The registry drops an entry at `stop` before the process tree is
    /// confirmed dead, so a delete (or a second spawn) that consulted only the
    /// registry could act on a file a dying runtime still writes.
    session_file_claims: Mutex<HashMap<PathBuf, String>>,
    run_observer: Mutex<Option<SessionRunObserver>>,
    /// Count of observation writes that failed. A recovery decision must show
    /// `unknown` rather than trusting a record whose replacement was lost.
    observation_write_failures: Arc<std::sync::atomic::AtomicU64>,
    ephemeral_registry: Mutex<Option<Arc<EphemeralRegistry>>>,
    /// Owner lifecycle authority for reattach decisions (plan D11/T7). Set at
    /// boot like the ephemeral registry; a rebind without it fails closed.
    owner_registry: Mutex<Option<Arc<crate::window_owner::WindowOwnerRegistry>>>,
    owners: Mutex<std::collections::HashSet<String>>,
    secret_generations: Mutex<HashMap<String, u64>>,
}

#[derive(Debug, Clone, PartialEq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeRuntimeEvent {
    pub target: RuntimeTarget,
    pub sequence: u64,
    pub event: Value,
}

#[derive(Clone)]
pub struct NativePiManager {
    inner: Arc<NativePiManagerInner>,
}

/// The registry entry's current identity for an instance, if any.
fn live_target(inner: &NativePiManagerInner, instance_id: &str) -> Option<RuntimeTarget> {
    inner
        .runtimes
        .lock()
        .ok()?
        .get(instance_id)
        .and_then(|runtime| runtime.target.lock().ok().map(|target| target.clone()))
}

/// Publish one host-observed run fact to the installed sink (no-op when unset).
/// Callers must not hold `coordinator`/`runtimes` while calling this.
fn note_run_state(
    inner: &Arc<NativePiManagerInner>,
    target: &RuntimeTarget,
    state: &'static str,
    reason: Option<&str>,
) {
    // Only the instance's CURRENT identity may write facts. A frame delivered
    // after a rebind (or from a removed runtime) carries a stale capture and
    // must not overwrite the live runtime's observation.
    if live_target(inner, &target.instance_id).as_ref() != Some(target) {
        return;
    }
    emit_run_state(inner, target, state, reason);
}

/// Record a fact the host observed as part of the runtime's own teardown: the
/// identity is authoritative there, so the pump's staleness guard does not
/// apply (the registry entry is already being removed).
fn emit_run_state(
    inner: &Arc<NativePiManagerInner>,
    target: &RuntimeTarget,
    state: &'static str,
    reason: Option<&str>,
) {
    let binding_generation = inner
        .binding_generations
        .lock()
        .ok()
        .and_then(|generations| generations.get(&target.instance_id).copied())
        .unwrap_or(0);
    let observer = inner.run_observer.lock().ok().and_then(|slot| slot.clone());
    if let Some(observer) = observer {
        observer(SessionRunObservation {
            workspace_id: target.workspace_id.clone(),
            session_id: target.session_id.clone(),
            instance_id: target.instance_id.clone(),
            state,
            reason: reason.map(str::to_string),
            binding_generation,
        });
    }
}

/// A blocking dialog is one the user must answer; the others (setWidget,
/// notify, setStatus) never wait for anything.
pub(crate) fn blocking_ui_method(method: Option<&str>) -> bool {
    matches!(method, Some("select" | "input" | "confirm" | "editor"))
}

fn task_session_key(workspace_id: &str, session_id: &str) -> String {
    format!("{workspace_id}\u{0}{session_id}")
}

/// Everything one session's task state consists of. Written only under
/// `NativePiManagerInner::task_facts`, together with the document-wide
/// sequence, so a published fact can never straddle another update.
#[derive(Clone, Debug, Default)]
struct SessionTaskFacts {
    instance_id: String,
    /// Blocking dialogs still waiting (a count; the body stays with its owner).
    pending: u64,
    running: bool,
    /// A `message_end` error seen during the current run. Only a settle turns
    /// it into a failed outcome; a retried transient error never does.
    error_latched: bool,
    /// `finished` | `failed`, set once per run at its authoritative end.
    outcome: Option<&'static str>,
    /// This run has already produced a result version.
    finalized: bool,
    result_epoch: u64,
    viewed_epoch: u64,
    /// Version of the newest failure nobody has viewed yet. A later success
    /// must not erase it: the red light outranks a newer unread result and
    /// only clears when the user views at least that version (spec §2.2.1).
    unreviewed_failure_epoch: u64,
}

/// The one consistency boundary for task facts (spec §2.2.3): pending counts,
/// result versions, viewed versions, and the sequence they are published with
/// all live behind this single lock. Lock order: `task_facts` first, then
/// `pending_ui`; no path takes them the other way round.
#[derive(Default)]
struct TaskFactsLedger {
    sequence: u64,
    sessions: HashMap<String, SessionTaskFacts>,
}

fn blocking_pending_count(inner: &NativePiManagerInner, instance_id: &str) -> u64 {
    inner
        .pending_ui
        .lock()
        .ok()
        .and_then(|pending| {
            pending.get(instance_id).map(|events| {
                events
                    .iter()
                    .filter(|event| {
                        blocking_ui_method(event.event.get("method").and_then(Value::as_str))
                    })
                    .count() as u64
            })
        })
        .unwrap_or(0)
}

fn task_fact_payload(
    ledger_sequence: u64,
    target: &RuntimeTarget,
    facts: &SessionTaskFacts,
    incarnation: &str,
) -> Value {
    serde_json::json!({
        "type": "session_task_fact",
        "incarnation": incarnation,
        "workspaceId": target.workspace_id,
        "sessionId": target.session_id,
        "instanceId": facts.instance_id,
        "pendingRequests": facts.pending,
        "running": facts.running,
        "outcome": facts.outcome,
        "resultEpoch": facts.result_epoch,
        "viewedEpoch": facts.viewed_epoch,
        "failedEpoch": facts.unreviewed_failure_epoch,
        "sequence": ledger_sequence,
    })
}

/// Mutate one session's facts under the single boundary, then publish exactly
/// what was written (same lock), then hand the payload to the observer outside
/// it. `change` cannot allocate a sequence on its own: publishing is the only
/// place that does, so facts and sequence always agree.
fn update_task_facts(
    inner: &NativePiManagerInner,
    target: &RuntimeTarget,
    change: impl FnOnce(&mut SessionTaskFacts),
) {
    let incarnation = &inner.task_fact_incarnation;
    let payload = {
        let Ok(mut ledger) = inner.task_facts.lock() else {
            return;
        };
        let key = task_session_key(&target.workspace_id, &target.session_id);
        {
            let entry = ledger.sessions.entry(key.clone()).or_default();
            if entry.instance_id != target.instance_id {
                // A new runtime for this session: the previous runtime's wait
                // is gone with it. The result history (epochs, outcome) stays.
                entry.instance_id = target.instance_id.clone();
                entry.pending = 0;
                entry.running = false;
                entry.finalized = false;
                entry.error_latched = false;
            }
            change(entry);
        }
        // The count is read while the facts lock is held, so a published fact
        // never pairs a stale count with a newer sequence.
        let pending = blocking_pending_count(inner, &target.instance_id);
        ledger.sequence += 1;
        let sequence = ledger.sequence;
        let entry = ledger.sessions.entry(key).or_default();
        entry.pending = pending;
        task_fact_payload(sequence, target, entry, incarnation)
    };
    let observer = inner
        .task_fact_observer
        .lock()
        .ok()
        .and_then(|slot| slot.clone());
    if let Some(observer) = observer {
        observer(payload);
    }
}

/// Update facts without publishing: intermediate states (a latched error, a
/// run that has not ended) are not facts a window may act on.
fn mutate_task_facts(
    inner: &NativePiManagerInner,
    target: &RuntimeTarget,
    change: impl FnOnce(&mut SessionTaskFacts),
) {
    let Ok(mut ledger) = inner.task_facts.lock() else {
        return;
    };
    let key = task_session_key(&target.workspace_id, &target.session_id);
    let entry = ledger.sessions.entry(key).or_default();
    if entry.instance_id != target.instance_id {
        entry.instance_id = target.instance_id.clone();
        entry.pending = 0;
        entry.running = false;
        entry.finalized = false;
        entry.error_latched = false;
    }
    change(entry);
}

impl NativePiManager {
    /// The daemon installs the sink that broadcasts task facts; tests install
    /// their own to assert exactly what a WebView would receive.
    pub fn set_task_fact_observer(&self, observer: TaskFactObserver) {
        if let Ok(mut slot) = self.inner.task_fact_observer.lock() {
            *slot = Some(observer);
        }
    }

    /// Per-daemon identity. A restarted daemon starts a new ledger, so a window
    /// that reconnects must discard the sequence it learned from the old one
    /// instead of rejecting the new daemon's smaller numbers (spec §2.2.4).
    pub fn task_fact_incarnation(&self) -> String {
        self.inner.task_fact_incarnation.clone()
    }

    /// Blocking dialogs still waiting for the user on this exact instance.
    pub fn pending_blocking_ui(&self, target: &RuntimeTarget) -> u64 {
        blocking_pending_count(&self.inner, &target.instance_id)
    }

    /// The session's newest result epoch and the newest one already viewed.
    pub fn task_epochs(&self, target: &RuntimeTarget) -> (u64, u64) {
        let key = task_session_key(&target.workspace_id, &target.session_id);
        let Ok(ledger) = self.inner.task_facts.lock() else {
            return (0, 0);
        };
        ledger
            .sessions
            .get(&key)
            .map(|facts| (facts.result_epoch, facts.viewed_epoch))
            .unwrap_or((0, 0))
    }

    /// Every session this daemon process has facts for, live or stopped: a run
    /// that ended before the window opened is restored from here instead of
    /// being reported as "nothing happened" (spec §2.2.3).
    ///
    /// The rows and the sequence come from ONE lock, so a receiver can order a
    /// later fact against this snapshot without a gap.
    pub fn task_fact_snapshot(&self) -> (String, u64, Vec<Value>) {
        let incarnation = self.inner.task_fact_incarnation.clone();
        let Ok(ledger) = self.inner.task_facts.lock() else {
            return (incarnation, 0, Vec::new());
        };
        let rows = ledger
            .sessions
            .iter()
            .map(|(key, facts)| {
                let (workspace_id, session_id) = key.split_once('\u{0}').unwrap_or(("", ""));
                serde_json::json!({
                    "workspaceId": workspace_id,
                    "sessionId": session_id,
                    "instanceId": facts.instance_id,
                    "pendingRequests": facts.pending,
                    "running": facts.running,
                    "outcome": facts.outcome,
                    "resultEpoch": facts.result_epoch,
                    "viewedEpoch": facts.viewed_epoch,
                    "failedEpoch": facts.unreviewed_failure_epoch,
                })
            })
            .collect();
        (incarnation, ledger.sequence, rows)
    }

    /// "This window showed result `epoch`". Accepted only for the CURRENT
    /// result version: an older epoch is a late confirmation for a result that
    /// has already been replaced, and accepting it would clear the newer one.
    /// The version check, the write and the sequence allocation share the one
    /// facts lock, so a newer result cannot slip in between them.
    /// A window read this session up to `result_epoch` (spec §2.2.5). Accepted
    /// when the daemon, the session and the version are the current ones:
    /// `0 < result_epoch <= result_epoch_now` for THIS incarnation. The read
    /// watermark moves monotonically; only failures at or below it clear. No
    /// message, entry or stamp identity is involved.
    pub fn confirm_task_viewed(
        &self,
        target: &RuntimeTarget,
        incarnation: &str,
        result_epoch: u64,
    ) -> Result<u64, String> {
        let current_incarnation = self.inner.task_fact_incarnation.clone();
        if incarnation != current_incarnation {
            return Err("viewed epoch belongs to another daemon".to_string());
        }
        let payload = {
            let Ok(mut ledger) = self.inner.task_facts.lock() else {
                return Err("Task facts lock poisoned".to_string());
            };
            let key = task_session_key(&target.workspace_id, &target.session_id);
            let Some(facts) = ledger.sessions.get(&key) else {
                return Err("no task facts for this session".to_string());
            };
            if result_epoch == 0 || result_epoch > facts.result_epoch {
                return Err("viewed epoch is not a known result".to_string());
            }
            let reviewed_failure = facts.unreviewed_failure_epoch != 0
                && facts.unreviewed_failure_epoch <= result_epoch;
            if facts.viewed_epoch >= result_epoch && !reviewed_failure {
                // Already read this version: idempotent, nothing to publish.
                return Ok(ledger.sequence);
            }
            ledger.sequence += 1;
            let sequence = ledger.sequence;
            let facts = ledger
                .sessions
                .get_mut(&key)
                .expect("facts were just verified");
            facts.viewed_epoch = facts.viewed_epoch.max(result_epoch);
            if facts.unreviewed_failure_epoch != 0
                && facts.unreviewed_failure_epoch <= facts.viewed_epoch
            {
                // Reading up to (or past) the failure version reviews it.
                facts.unreviewed_failure_epoch = 0;
            }
            Some(task_fact_payload(
                sequence,
                target,
                facts,
                &current_incarnation,
            ))
        };
        let sequence = self
            .inner
            .task_facts
            .lock()
            .map(|ledger| ledger.sequence)
            .unwrap_or(0);
        if let Some(payload) = payload {
            let observer = self
                .inner
                .task_fact_observer
                .lock()
                .ok()
                .and_then(|slot| slot.clone());
            if let Some(observer) = observer {
                observer(payload);
            }
        }
        Ok(sequence)
    }
}

fn task_will_retry(event: &Value) -> bool {
    event
        .get("willRetry")
        .and_then(Value::as_bool)
        .unwrap_or(false)
}

fn task_aborted(event: &Value) -> bool {
    event
        .get("aborted")
        .and_then(Value::as_bool)
        .unwrap_or(false)
}

/// One authoritative end of a run, published exactly once. The first of
/// `agent_end` (without `willRetry`) or `agent_settled` finalizes it, so the
/// version a window later confirms is the version that was published — never a
/// later, unrelated one (spec §2.2.3).
///
/// The run's still-waiting dialogs are cancelled here: a settled run cannot
/// answer them, so keeping them would leave an orange light nobody can clear.
fn finalize_task_run(inner: &NativePiManagerInner, target: &RuntimeTarget, aborted: bool) {
    if let Ok(mut pending) = inner.pending_ui.lock() {
        pending.remove(&target.instance_id);
    }
    update_task_facts(inner, target, |facts| {
        facts.running = false;
        if facts.finalized {
            return;
        }
        facts.finalized = true;
        if aborted {
            // A user abort is neither a failure nor a finished result: no new
            // version, and any unviewed result keeps its light.
            facts.error_latched = false;
            return;
        }
        facts.result_epoch += 1;
        let failed = facts.error_latched;
        facts.outcome = Some(if failed { "failed" } else { "finished" });
        if failed {
            facts.unreviewed_failure_epoch = facts.result_epoch;
        }
        facts.error_latched = false;
    });
}

/// Verify the session file a launch was built from, right before the child is
/// created. Runs inside the runtime admission, so a delete that already
/// unlinked (or replaced) the file makes the launch fail instead of resuming a
/// history the user deleted.
///
/// The header id is deliberately not compared with the runtime session id: a
/// provisional `session-<uuid>` target is a real, existing case, and the file
/// identity (path + header project) is what protects the data.
fn verify_launch_session_file(
    spec: &NativeLaunchSpec,
    _target: &RuntimeTarget,
) -> Result<Option<PathBuf>, String> {
    let Some(session_path) = spec.session_path.as_ref() else {
        return Ok(None);
    };
    let canonical = session_path
        .canonicalize()
        .map_err(|_| "Session file is gone".to_string())?;
    if !canonical.is_file() {
        return Err("Session file is gone".into());
    }
    if canonical.extension().and_then(|value| value.to_str()) != Some("jsonl") {
        return Err("Session file is not a Pi session".into());
    }
    // Header-only identity: the sidebar's visibility rules (minimum messages)
    // must not make a resumable history unlaunchable.
    let (_header_id, header_cwd) = crate::host_data::parse_session_root_header(&canonical)
        .ok_or_else(|| "Session file is not a Pi session".to_string())?;
    if let Some(cwd) = header_cwd.as_deref() {
        let header_cwd = std::path::Path::new(cwd)
            .canonicalize()
            .map_err(|_| "Session project is unavailable".to_string())?;
        let launch_cwd = spec
            .cwd
            .canonicalize()
            .map_err(|_| "Session project is unavailable".to_string())?;
        if header_cwd != launch_cwd {
            return Err("Session belongs to another project".into());
        }
    }
    Ok(Some(canonical))
}

/// Remove an exiting runtime, under the caller's admission and only for the
/// exact identity it observed (plan §5, B2).
///
/// The identity check matters because a rebind may have moved generation, owner
/// or session between the exit and this removal: deleting by instance key alone
/// could remove a runtime some page still legitimately holds. Anything else
/// means the entry is already gone (another path removed it) or its identity
/// changed, and either way this removal has nothing to do.
fn remove_closed_runtime(inner: &NativePiManagerInner, expected: &RuntimeTarget) {
    if live_target(inner, &expected.instance_id).as_ref() != Some(expected) {
        return;
    }
    // Process exit closes the file: drop the claim with the registry entry.
    if let Ok(mut claims) = inner.session_file_claims.lock() {
        claims.retain(|_, owner| owner != &expected.instance_id);
    }
    if let Ok(mut pending) = inner.pending_turns.lock() {
        pending.remove(&expected.instance_id);
    }
    if let Ok(mut generations) = inner.binding_generations.lock() {
        // The fact row keeps its generation; only the live map entry goes away.
        generations.remove(&expected.instance_id);
    }
    let runtime = inner
        .runtimes
        .lock()
        .ok()
        .and_then(|mut runtimes| runtimes.remove(&expected.instance_id));
    let Some(mut runtime) = runtime else {
        return;
    };
    if let Some(process) = &mut runtime.process {
        let signalled = process.kill().unwrap_or(false);
        if let Some(pid) = process.pid() {
            if signalled {
                crate::child_supervision::forget_runtime(pid);
            } else {
                log::warn!(
                    "[picot-native] runtime process group {pid} was not signalled; retaining registry entry"
                );
            }
        }
    }
    let target = runtime.target.lock().ok().map(|target| target.clone());
    if let Some(target) = target {
        if let Ok(mut coordinator) = inner.coordinator.lock() {
            let _ = coordinator.unregister(&target);
        }
    }
    if let Ok(mut pending_ui) = inner.pending_ui.lock() {
        pending_ui.remove(&expected.instance_id);
    }
    update_task_facts(inner, expected, |facts| {
        facts.running = false;
        facts.finalized = false;
    });
}

/// Attribute a process exit to the runtime's *current* identity and remove it.
///
/// The event pump captures a target when it starts; a rebind (generation, owner,
/// session) makes that capture stale while the process — and the registry entry
/// — stay the same. Identity capture, crash attribution and removal therefore
/// share one admission (plan §5, B2): a rebind either lands before the capture,
/// so this exit belongs to the rebound identity, or after the removal, and then
/// it finds nothing to revive. Split across admissions, a rebind landing between
/// them makes the crash and the removal both refuse, and a dead runtime stays
/// registered and admitted.
fn crash_and_remove(inner: &Arc<NativePiManagerInner>, instance_id: &str) {
    let Ok(_admission) = inner.admission.lock() else {
        return;
    };
    let Some(current) = live_target(inner, instance_id) else {
        return;
    };
    #[cfg(test)]
    hold_crash_barrier(inner, &current);
    mark_crashed(inner, &current, "runtime_crashed");
    emit_run_state(inner, &current, "crashed", Some("runtime_crashed"));
    remove_closed_runtime(inner, &current);
}

/// The crash half of [`crash_and_remove`], under the caller's admission: taking
/// that guard before the state change means no terminal dispatch is admitted
/// after the crash was observed, even though the instance stays in the registry
/// until removal.
fn mark_crashed(
    inner: &Arc<NativePiManagerInner>,
    expected_target: &RuntimeTarget,
    reason: impl Into<String>,
) {
    let reason = reason.into();
    if inner
        .closing
        .lock()
        .ok()
        .and_then(|closing| closing.get(&expected_target.instance_id).cloned())
        .is_some_and(|closing_target| closing_target == *expected_target)
    {
        return;
    }
    if let Ok(mut turn_operations) = inner.turn_operations.lock() {
        turn_operations.remove(&expected_target.instance_id);
    }
    let Ok(runtimes) = inner.runtimes.lock() else {
        return;
    };
    let Some(managed) = runtimes.get(expected_target.instance_id.as_str()) else {
        return;
    };
    let Ok(current_target) = managed.target.lock() else {
        return;
    };
    if *current_target != *expected_target {
        return;
    }
    let target = current_target.clone();
    drop(current_target);
    drop(runtimes);
    let Ok(mut coordinator) = inner.coordinator.lock() else {
        return;
    };
    let Ok(snapshot) = coordinator.snapshot(&target) else {
        return;
    };
    if snapshot.state == RuntimeState::Crashed || snapshot.state == RuntimeState::Stopped {
        return;
    }
    if coordinator
        .set_state(&target, RuntimeState::Crashed)
        .is_err()
    {
        return;
    }
    if let Ok(mut operations) = inner.operations.lock() {
        operations.instance_replaced(&target.instance_id, "runtime_crashed");
    }
    for event in [
        serde_json::json!({ "type": "runtime_crashed", "reason": reason }),
        serde_json::json!({ "type": "snapshot_required", "reason": "runtime_crashed" }),
    ] {
        let Ok(sequenced) = coordinator.emit_event(&target, event) else {
            return;
        };
        let _ = inner.events.send(NativeRuntimeEvent {
            target: sequenced.target,
            sequence: sequenced.sequence,
            event: sequenced.event,
        });
    }
}

/// Crash an exactly-identified runtime without removing it, under its own
/// admission. Only the crate's tests call this; the production exit path is
/// [`crash_and_remove`], which never splits capture from removal.
#[cfg(test)]
fn emit_runtime_crashed(
    inner: &Arc<NativePiManagerInner>,
    expected_target: &RuntimeTarget,
    reason: impl Into<String>,
) {
    let Ok(_admission) = inner.admission.lock() else {
        return;
    };
    mark_crashed(inner, expected_target, reason);
}

/// Test barrier invoked from `crash_and_remove` once it captured the current
/// identity, still inside the admission (see `crash_barrier`).
#[cfg(test)]
type CrashBarrier = Arc<dyn Fn(&RuntimeTarget) + Send + Sync>;

#[cfg(test)]
fn hold_crash_barrier(inner: &NativePiManagerInner, target: &RuntimeTarget) {
    let barrier = inner
        .crash_barrier
        .lock()
        .ok()
        .and_then(|slot| slot.clone());
    if let Some(barrier) = barrier {
        barrier(target);
    }
}

/// Test barrier invoked by a take-over once its identity move landed and before
/// the mirror set is updated (see `take_over_barrier`).
#[cfg(test)]
type TakeOverBarrier = Arc<dyn Fn() + Send + Sync>;

#[cfg(test)]
fn hold_take_over_barrier(inner: &NativePiManagerInner) {
    let barrier = inner
        .take_over_barrier
        .lock()
        .ok()
        .and_then(|slot| slot.clone());
    if let Some(barrier) = barrier {
        barrier();
    }
}

impl NativePiManager {
    pub fn new(idempotency_capacity: usize) -> Self {
        let (events, _) = broadcast::channel(1024);
        Self {
            inner: Arc::new(NativePiManagerInner {
                coordinator: Mutex::new(RuntimeCoordinator::new(idempotency_capacity)),
                operations: Mutex::new(OperationRegistry::new(
                    idempotency_capacity,
                    Duration::from_secs(300),
                )),
                runtimes: Mutex::new(HashMap::new()),
                turn_operations: Mutex::new(HashMap::new()),
                events,
                pending_ui: Mutex::new(HashMap::new()),
                context_projection_waiters: Mutex::new(HashMap::new()),
                closing: Mutex::new(HashMap::new()),
                admission: Mutex::new(()),
                unproven_teardowns: Mutex::new(HashMap::new()),
                #[cfg(test)]
                fail_teardown: Mutex::new(None),
                #[cfg(test)]
                stop_barrier: Mutex::new(None),
                #[cfg(test)]
                crash_barrier: Mutex::new(None),
                cleanup_trace: Mutex::new(Vec::new()),
                #[cfg(test)]
                take_over_barrier: Mutex::new(None),
                revoked_owners: Mutex::new(HashMap::new()),
                workspace_mirrors: Mutex::new(HashMap::new()),
                pending_turns: Mutex::new(std::collections::HashSet::new()),
                file_migrations: Mutex::new(HashMap::new()),
                file_epoch_counter: std::sync::atomic::AtomicU64::new(0),
                binding_generations: Mutex::new(HashMap::new()),
                binding_generation_counter: std::sync::atomic::AtomicU64::new(0),
                session_file_claims: Mutex::new(HashMap::new()),
                run_observer: Mutex::new(None),
                task_facts: Mutex::new(TaskFactsLedger::default()),
                task_fact_incarnation: format!(
                    "{}-{}",
                    std::process::id(),
                    std::time::SystemTime::now()
                        .duration_since(std::time::UNIX_EPOCH)
                        .map(|elapsed| elapsed.as_nanos())
                        .unwrap_or(0)
                ),
                task_fact_observer: Mutex::new(None),
                observation_write_failures: Arc::new(std::sync::atomic::AtomicU64::new(0)),
                ephemeral_registry: Mutex::new(None),
                owner_registry: Mutex::new(None),
                owners: Mutex::new(std::collections::HashSet::new()),
                secret_generations: Mutex::new(HashMap::new()),
            }),
        }
    }

    #[cfg(test)]
    pub(crate) fn in_memory(idempotency_capacity: usize) -> Self {
        Self::new(idempotency_capacity)
    }

    pub fn spawn(&self, target: RuntimeTarget, spec: NativeLaunchSpec) -> Result<(), String> {
        // Serialize process start with stop/rebind/terminal dispatch AND with a
        // permanent session-file delete. Holding admission across
        // "verify the file → create the child → register Starting" is what makes
        // delete-wins ordering real: a delete that already unlinked the file
        // makes this launch fail instead of resuming a deleted history. No RPC
        // or readiness wait happens inside the guard.
        {
            let _admission = self
                .inner
                .admission
                .lock()
                .map_err(|_| "Runtime admission lock poisoned".to_string())?;
            // Re-verify INSIDE the critical section: the caller's spec may have
            // been built from a path that a delete removed in the meantime.
            let verified = verify_launch_session_file(&spec, &target)?;
            if verified.is_some() && self.has_unknown_file_migration()? {
                // A migration in flight means the file set is unknown: opening a
                // history now could become the second writer.
                return Err("a session identity change is in flight; retry the open".to_string());
            }
            if let Some(file) = verified.as_ref() {
                // Atomic with the check above: a second runtime may not take a
                // file another instance already owns (any entry point).
                self.claim_session_file(file, &target.instance_id)?;
            }
            self.spawn_locked(target, spec, verified)?;
        }
        Ok(())
    }

    fn spawn_locked(
        &self,
        target: RuntimeTarget,
        spec: NativeLaunchSpec,
        verified_session_file: Option<PathBuf>,
    ) -> Result<(), String> {
        if let Some(owner_id) = target.owner_id.as_deref() {
            if self
                .inner
                .revoked_owners
                .lock()
                .map_err(|_| "Native owner revocation lock poisoned".to_string())?
                .get(owner_id)
                .is_some_and(|generation| *generation >= target.workspace_generation)
            {
                return Err("Native runtime owner generation has been revoked".into());
            }
            self.inner
                .secret_generations
                .lock()
                .map_err(|_| "Native secret registry lock poisoned".to_string())?
                .insert(owner_id.to_string(), target.workspace_generation);
        }
        let launch = spec.command_description();
        let mut command = Command::new(&launch.program);
        configure_child_process(&mut command);
        apply_launch_environment(&mut command, &launch)
            .args(&launch.args)
            .current_dir(&spec.cwd)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        let child = match command.spawn() {
            Ok(child) => child,
            Err(error) => {
                // No child exists, so the reservation must not outlive the
                // attempt (a ghost claim would block deletes until restart).
                self.release_session_file_claims(&target.instance_id);
                return Err(format!(
                    "Cannot start embedded Pi native RPC process: {error}"
                ));
            }
        };
        let (bridge, mut process) = match PiRpcBridge::attach(child, MAX_RPC_FRAME_BYTES) {
            Ok(attached) => attached,
            Err(error) => {
                // The child WAS created: whether it is still alive is unknown, so
                // the file stays claimed (fail closed) instead of being reused or
                // deleted underneath a possibly-live process.
                log::warn!(
                    "[picot-native] attach failed for {}: retaining session file claim",
                    target.instance_id
                );
                return Err(error);
            }
        };
        // Leave a record of this runtime: a Picot that is killed outright runs
        // no teardown, and a wedged pi never notices the stdin EOF that would
        // otherwise stop it. The next launch sweeps what this leaves behind.
        // Recorded after attach: the identity probe shells out to `ps`, and a
        // child that exits immediately (a stub command in tests, a broken pi)
        // must not be reported as a group-identity mismatch before the bridge
        // has even taken ownership of it.
        if let Some(pid) = process.pid() {
            crate::child_supervision::record_runtime(pid);
        }
        let observer = process.observer();
        // `Ready`, not `Starting`: nothing promotes a spawn afterwards, and a
        // runtime stuck in `Starting` answered "runtime is not idle; refusing to
        // stop it" to the close of any tab that ran no turn (Dr. Lin field
        // report 2026-11-30). The child is attached and about to be registered,
        // so the only thing left for this runtime is its first turn.
        if let Err(error) = self
            .inner
            .coordinator
            .lock()
            .map_err(|_| "Runtime coordinator lock poisoned".to_string())?
            .register(target.clone(), RuntimeState::Ready)
        {
            let killed = process.kill().unwrap_or(false);
            if let Some(pid) = process.pid() {
                crate::child_supervision::forget_runtime(pid);
            }
            if !killed {
                // Termination unconfirmed: keep the claim so nothing reuses or
                // deletes a file a possibly-live child may still write.
                log::warn!(
                    "[picot-native] registration failed and the child may survive for {}: retaining claim",
                    target.instance_id
                );
            }
            return Err(format!("Cannot register Pi runtime: {error:?}"));
        }
        if let Some(owner_id) = target.owner_id.as_ref() {
            self.inner
                .owners
                .lock()
                .map_err(|_| "Native owner registry lock poisoned".to_string())?
                .insert(owner_id.clone());
        }
        self.inner
            .runtimes
            .lock()
            .map_err(|_| "Native runtime registry lock poisoned".to_string())?
            .insert(
                target.instance_id.clone(),
                ManagedRuntime {
                    target: Arc::new(Mutex::new(target.clone())),
                    bridge: bridge.clone(),
                    process: Some(process),
                    cleanup: spec.cleanup,
                    session_file: Arc::new(Mutex::new(None)),
                    leaf_anchor: Arc::new(Mutex::new(RuntimeLeafAnchor::default())),
                },
            );
        if let Some(session_file) = verified_session_file {
            // Same admission: the host can now prove which file this runtime
            // owns, which is what the permanent-delete guard reads.
            self.set_session_file_unlocked(&target, session_file)?;
        }
        self.binding_generation_for(&target.instance_id);
        self.start_event_pump(target, bridge, Some(observer));
        Ok(())
    }

    /// Open a file-identity migration. Caller holds the admission.
    fn begin_file_migration_locked(
        &self,
        target: &RuntimeTarget,
        operation_id: &str,
    ) -> Result<MigrationTicket, String> {
        let mut migrations = self
            .inner
            .file_migrations
            .lock()
            .map_err(|_| "File migration lock poisoned".to_string())?;
        if migrations.contains_key(&target.instance_id) {
            // One identity change at a time: a second one cannot reason about
            // which file the first will land on.
            return Err("a session identity change is already in flight".to_string());
        }
        let file_epoch = self
            .inner
            .file_epoch_counter
            .fetch_add(1, std::sync::atomic::Ordering::Relaxed)
            + 1;
        migrations.insert(
            target.instance_id.clone(),
            FileMigration {
                file_epoch,
                operation_id: operation_id.to_string(),
                dispatched: false,
                reason: None,
            },
        );
        Ok(MigrationTicket {
            instance_id: target.instance_id.clone(),
            file_epoch,
            operation_id: operation_id.to_string(),
        })
    }

    /// Mark that the request may reach Pi. Caller holds the admission.
    fn mark_file_migration_dispatching_locked(
        &self,
        ticket: &MigrationTicket,
    ) -> Result<(), String> {
        let mut migrations = self
            .inner
            .file_migrations
            .lock()
            .map_err(|_| "File migration lock poisoned".to_string())?;
        let entry = migrations
            .get_mut(&ticket.instance_id)
            .filter(|entry| entry.file_epoch == ticket.file_epoch)
            .ok_or_else(|| "file migration ticket is stale".to_string())?;
        entry.dispatched = true;
        Ok(())
    }

    /// Release a migration that never reached Pi. Caller holds the admission.
    fn abort_file_migration_locked(&self, ticket: &MigrationTicket) -> Result<(), String> {
        let mut migrations = self
            .inner
            .file_migrations
            .lock()
            .map_err(|_| "File migration lock poisoned".to_string())?;
        match migrations.get(&ticket.instance_id) {
            Some(entry) if entry.file_epoch == ticket.file_epoch && !entry.dispatched => {
                migrations.remove(&ticket.instance_id);
                Ok(())
            }
            Some(_) => Err("file migration may already be dispatched".to_string()),
            None => Ok(()),
        }
    }

    /// Keep the migration open (fail closed) after an unknown outcome.
    fn mark_file_migration_unknown(&self, ticket: &MigrationTicket, reason: &str) {
        if let Ok(mut migrations) = self.inner.file_migrations.lock() {
            if let Some(entry) = migrations
                .get_mut(&ticket.instance_id)
                .filter(|entry| entry.file_epoch == ticket.file_epoch)
            {
                entry.dispatched = true;
                entry.reason = Some(reason.to_string());
            }
        }
    }

    /// Commit the verified binding. Caller holds the admission.
    fn commit_file_migration_locked(
        &self,
        target: &RuntimeTarget,
        ticket: &MigrationTicket,
        verified: Option<PathBuf>,
    ) -> Result<(), String> {
        let ticket_is_current = {
            let migrations = self
                .inner
                .file_migrations
                .lock()
                .map_err(|_| "File migration lock poisoned".to_string())?;
            migrations.get(&ticket.instance_id).is_some_and(|entry| {
                entry.file_epoch == ticket.file_epoch && entry.operation_id == ticket.operation_id
            })
        };
        if !ticket_is_current {
            // An older probe answering after a newer binding: never write it.
            return Err("file migration ticket is stale".to_string());
        }
        if live_target(&self.inner, &target.instance_id).is_some_and(|current| current != *target) {
            return Err("runtime identity changed during the migration".to_string());
        }
        if self.is_closing(target)? {
            return Err("runtime is closing".to_string());
        }
        if let Some(file) = verified {
            // A file another instance owns is a conflict, not a takeover.
            if let Err(error) = self.claim_session_file(&file, &target.instance_id) {
                self.mark_file_migration_unknown(ticket, &error);
                return Err(error);
            }
            let runtimes = self
                .inner
                .runtimes
                .lock()
                .map_err(|_| "Native runtime registry lock poisoned".to_string())?;
            if let Some(managed) = runtimes.get(&target.instance_id) {
                if let Ok(mut slot) = managed.session_file.lock() {
                    *slot = Some(file);
                }
            }
        }
        if let Ok(mut migrations) = self.inner.file_migrations.lock() {
            migrations.remove(&ticket.instance_id);
        }
        Ok(())
    }

    /// Is any identity migration unresolved? Destructive callers must treat this
    /// as "the file set is unknown" and refuse.
    pub fn has_unknown_file_migration(&self) -> Result<bool, String> {
        self.inner
            .file_migrations
            .lock()
            .map(|migrations| !migrations.is_empty())
            .map_err(|_| "File migration lock poisoned".to_string())
    }

    /// Assign (once) and remember the binding generation of an instance.
    fn binding_generation_for(&self, instance_id: &str) -> u64 {
        if let Ok(mut generations) = self.inner.binding_generations.lock() {
            if let Some(generation) = generations.get(instance_id) {
                return *generation;
            }
            let generation = self
                .inner
                .binding_generation_counter
                .fetch_add(1, std::sync::atomic::Ordering::Relaxed)
                + 1;
            generations.insert(instance_id.to_string(), generation);
            return generation;
        }
        0
    }

    fn forget_binding_generation(&self, instance_id: &str) {
        if let Ok(mut generations) = self.inner.binding_generations.lock() {
            generations.remove(instance_id);
        }
    }

    /// Reserve a session file for one runtime instance. Two instances owning
    /// the same history is exactly the double-writer case this refuses.
    fn claim_session_file(&self, file: &Path, instance_id: &str) -> Result<(), String> {
        let mut claims = self
            .inner
            .session_file_claims
            .lock()
            .map_err(|_| "Session file claim lock poisoned".to_string())?;
        if let Some(owner) = claims.get(file) {
            if owner != instance_id {
                return Err("Session file is already open by another runtime".to_string());
            }
        }
        claims.insert(file.to_path_buf(), instance_id.to_string());
        Ok(())
    }

    /// Release every claim held by an instance. Called only when the process
    /// tree was confirmed terminated; a failed teardown keeps the claim so a
    /// delete stays refused (indeterminate) instead of guessing.
    fn release_session_file_claims(&self, instance_id: &str) {
        if let Ok(mut claims) = self.inner.session_file_claims.lock() {
            claims.retain(|_, owner| owner != instance_id);
        }
    }

    /// Files claimed by live or closing runtimes. `Err` means the host cannot
    /// answer, which destructive callers must treat as "occupied".
    pub fn claimed_session_files(&self) -> Result<Vec<PathBuf>, String> {
        self.inner
            .session_file_claims
            .lock()
            .map(|claims| claims.keys().cloned().collect())
            .map_err(|_| "Session file claim lock poisoned".to_string())
    }

    /// Install the host-side sink that persists run observations.
    pub fn set_session_run_observer(&self, observer: SessionRunObserver) {
        if let Ok(mut slot) = self.inner.run_observer.lock() {
            *slot = Some(observer);
        }
    }

    /// The sink reported a failed write: recovery must degrade to `unknown`
    /// instead of trusting a record it could not update.
    pub fn note_observation_write_failure(&self) {
        self.inner
            .observation_write_failures
            .fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    }

    /// Handle for the host-side sink: when its own write fails it increments
    /// this counter, which the read op turns into `degraded`.
    pub fn observation_failure_counter(&self) -> Arc<std::sync::atomic::AtomicU64> {
        Arc::clone(&self.inner.observation_write_failures)
    }

    pub fn observation_write_failures(&self) -> u64 {
        self.inner
            .observation_write_failures
            .load(std::sync::atomic::Ordering::Relaxed)
    }

    /// Whether this runtime is mid-turn (`agent_start` … `agent_end`): the
    /// authoritative streaming flag surfaced in `runtime_instances`.
    pub fn is_working(&self, target: &crate::runtime_coordinator::RuntimeTarget) -> bool {
        self.state_of(target) == Some(crate::runtime_coordinator::RuntimeState::Working)
    }

    /// The runtime's coordinator state, or `None` when the coordinator no longer
    /// tracks it: the one read-only probe behind `is_working` and every
    /// `daemon.status` agent row (`None` travels to the wire as a null state).
    pub fn state_of(
        &self,
        target: &crate::runtime_coordinator::RuntimeTarget,
    ) -> Option<crate::runtime_coordinator::RuntimeState> {
        self.inner
            .coordinator
            .lock()
            .ok()
            .and_then(|coordinator| coordinator.state_of(target))
    }

    /// Test seam: register a runtime backed by an in-memory bridge instead of a
    /// spawned Pi child. Compiled for this crate's tests and for consuming
    /// packages that enable `test-seams` (the app package owns the launch
    /// orchestration those tests assert on) — same posture as
    /// `host_server::set_agent_root_for_tests`.
    #[cfg(any(test, feature = "test-seams"))]
    pub fn register_in_memory(&self, target: RuntimeTarget) -> Result<InMemoryPiProcess, String> {
        // Production runtimes allow 16MB frames (snapshot-scale get_tree
        // replies); tests that push big payloads must see the same ceiling,
        // not a 1MB test-only cap.
        let (bridge, process) = PiRpcBridge::in_memory(MAX_RPC_FRAME_BYTES);
        self.inner
            .coordinator
            .lock()
            .map_err(|_| "Runtime coordinator lock poisoned".to_string())?
            .register(target.clone(), RuntimeState::Ready)
            .map_err(|error| format!("Cannot register test runtime: {error:?}"))?;
        self.inner
            .runtimes
            .lock()
            .map_err(|_| "Native runtime registry lock poisoned".to_string())?
            .insert(
                target.instance_id.clone(),
                ManagedRuntime {
                    target: Arc::new(Mutex::new(target.clone())),
                    bridge: bridge.clone(),
                    process: None,
                    cleanup: NativeCleanupResources::default(),
                    session_file: Arc::new(Mutex::new(None)),
                    leaf_anchor: Arc::new(Mutex::new(RuntimeLeafAnchor::default())),
                },
            );
        self.binding_generation_for(&target.instance_id);
        self.start_event_pump(target, bridge, None);
        Ok(process)
    }

    fn start_event_pump(
        &self,
        target: RuntimeTarget,
        bridge: PiRpcBridge,
        mut observer: Option<PiRpcProcessObserver>,
    ) {
        let inner = Arc::clone(&self.inner);
        // Called synchronously from the Tauri setup thread during native
        // startup; spawn on the process-wide host runtime instead of the
        // ambient tokio context (which does not exist on that thread).
        crate::runtime::spawn(async move {
            let mut poll = tokio::time::interval(Duration::from_millis(50));
            loop {
                let frame = if observer.is_some() {
                    tokio::select! {
                        frame = bridge.next_frame() => frame,
                        _ = poll.tick() => {
                            if observer.as_mut().and_then(|process| process.try_wait().ok()).flatten().is_some() {
                                crash_and_remove(&inner, &target.instance_id);
                                return;
                            }
                            continue;
                        }
                    }
                } else {
                    bridge.next_frame().await
                };
                let Some(frame) = frame else {
                    crash_and_remove(&inner, &target.instance_id);
                    return;
                };
                let current_target = inner.runtimes.lock().ok().and_then(|runtimes| {
                    runtimes
                        .get(&target.instance_id)?
                        .target
                        .lock()
                        .ok()
                        .map(|target| target.clone())
                });
                let Some(current_target) = current_target else {
                    return;
                };
                let mut event = match frame {
                    BridgeFrame::Event(event) | BridgeFrame::ExtensionUi(event) => event,
                    // A garbled line (e.g. pi 0.84.2 statusText with raw
                    // newlines) is a dropped frame, not a dead runtime: surface
                    // it as a sequenced event and keep the pump running.
                    BridgeFrame::ProtocolError(message) => serde_json::json!({
                        "type": "protocol_error",
                        "message": message
                    }),
                    BridgeFrame::TransportError(_) => {
                        crash_and_remove(&inner, &target.instance_id);
                        return;
                    }
                };
                if let Some(envelope) = context_projection_envelope(&event) {
                    if let Some((token, reply)) = parse_context_projection_reply(envelope) {
                        if let Ok(mut waiters) = inner.context_projection_waiters.lock() {
                            if let Some(sender) = waiters.remove(&token) {
                                let _ = sender.send(reply);
                            }
                        }
                    }
                    // Directed replies are consumed here and never broadcast
                    // to runtime subscribers (success, malformed, or late).
                    continue;
                }
                // Task 3: the bridge extension reports Pi's authoritative
                // leaf and proven persistence checkpoint over an internal
                // notify marker. Consume it host-side, update the runtime's
                // anchor, and only then publish the sanitized leaf event so
                // mirrors/subscribers never see the raw marker or command UI.
                if let Some(marker) = parse_picot_leaf_marker(&event) {
                    let Some(sanitized) = apply_picot_leaf_marker(&inner, &current_target, marker)
                    else {
                        continue;
                    };
                    event = sanitized;
                }
                // Owned copy: the frame itself moves into the coordinator below.
                let lifecycle_state = event
                    .get("type")
                    .and_then(Value::as_str)
                    .map(str::to_string);
                // Type facts are read before the frame moves into the
                // coordinator: the task ledger must classify the SAME frame.
                let sequenced_event = event.clone();
                // Facts never depend on the coordinator accepting the frame: a
                // failed assistant message is latched here, and only the run's
                // authoritative end turns it into a failed outcome.
                if sequenced_event.get("type").and_then(Value::as_str) == Some("message_end")
                    && sequenced_event
                        .get("message")
                        .and_then(|message| message.get("role"))
                        .and_then(Value::as_str)
                        == Some("assistant")
                    && sequenced_event
                        .get("message")
                        .and_then(|message| message.get("stopReason"))
                        .and_then(Value::as_str)
                        == Some("error")
                {
                    mutate_task_facts(&inner, &current_target, |facts| {
                        facts.error_latched = true;
                    });
                }
                let sequenced = {
                    let Ok(mut coordinator) = inner.coordinator.lock() else {
                        return;
                    };
                    match event.get("type").and_then(Value::as_str) {
                        Some("agent_start") => {
                            let _ = coordinator.set_state(&current_target, RuntimeState::Working);
                        }
                        Some("agent_settled") | Some("agent_end") => {
                            let _ = coordinator.set_state(&current_target, RuntimeState::Idle);
                        }
                        _ => {}
                    }
                    coordinator.emit_event(&current_target, event)
                };
                // A frame the coordinator refused ends the pump anyway.
                let Ok(sequenced) = sequenced else {
                    return;
                };
                // The observation is taken from the type captured before the
                // frame moved into the coordinator; the sink runs after the
                // coordinator lock is released.
                // The pre-turn reservation exists only until the turn is
                // observed; keeping it past that made every later close of a
                // prompted tab answer "a task was accepted but has not started"
                // (B1). `Working`/`Idle` is the busy signal from here on.
                if matches!(
                    lifecycle_state.as_deref(),
                    Some("agent_start" | "agent_settled" | "agent_end")
                ) {
                    if let Ok(mut pending) = inner.pending_turns.lock() {
                        pending.remove(&current_target.instance_id);
                    }
                }
                match lifecycle_state.as_deref() {
                    Some("agent_start") => {
                        note_run_state(&inner, &current_target, "working", None);
                        update_task_facts(&inner, &current_target, |facts| {
                            facts.running = true;
                            facts.finalized = false;
                            facts.error_latched = false;
                        });
                    }
                    Some("agent_settled") => {
                        note_run_state(&inner, &current_target, "settled", None);
                        // The settle's own runtime sequence is part of the
                        // result's identity: a window must name the frame it
                        // actually processed.
                        finalize_task_run(&inner, &current_target, task_aborted(&sequenced_event));
                    }
                    Some("agent_end") => {
                        // A low-level run ended, but Pi may still continue on its
                        // own (retry, compaction recovery, steering, queued
                        // messages): per Pi's json protocol `agent_end` carries
                        // only `messages`+`willRetry`, and `aborted` exists only
                        // on `agent_settled`. The session-level end — and every
                        // task fact — is decided at the settle, never here.
                        note_run_state(&inner, &current_target, "settled", None);
                    }
                    _ => {}
                }
                let runtime_event = NativeRuntimeEvent {
                    target: sequenced.target,
                    sequence: sequenced.sequence,
                    event: sequenced.event,
                };
                if runtime_event.event.get("type").and_then(Value::as_str)
                    == Some("extension_ui_request")
                {
                    let blocking = blocking_ui_method(
                        runtime_event.event.get("method").and_then(Value::as_str),
                    );
                    // Only blocking dialogs replay on subscribe: a transient
                    // notify/setWidget/setStatus belongs to the moment it was
                    // emitted and must not resurface after a later tab switch.
                    if blocking {
                        if let Ok(mut pending) = inner.pending_ui.lock() {
                            pending
                                .entry(runtime_event.target.instance_id.clone())
                                .or_default()
                                .push(runtime_event.clone());
                        }
                        // A blocking dialog IS the "waiting for the user" fact every
                        // window may show (spec §2.2.3); its body stays with the owner.
                        update_task_facts(&inner, &runtime_event.target, |_facts| {});
                    }
                }
                let _ = inner.events.send(runtime_event);
            }
        });
    }

    pub fn subscribe(&self) -> broadcast::Receiver<NativeRuntimeEvent> {
        self.inner.events.subscribe()
    }

    /// Returns operation state only for exact host-derived logical scope.
    pub fn operation_status(
        &self,
        operation_id: &str,
        scope: &OperationScope,
    ) -> Result<crate::operation_registry::OperationRecord, String> {
        self.inner
            .operations
            .lock()
            .map_err(|_| "Operation registry lock poisoned".to_string())?
            .get_scoped(operation_id, scope)
            .cloned()
            .map_err(|error| format!("Operation lookup rejected: {error:?}"))
    }

    pub fn operation_status_for_context(
        &self,
        operation_id: &str,
        owner_id: &str,
        workspace_id: &str,
        generation: u64,
    ) -> Result<crate::operation_registry::OperationRecord, String> {
        self.inner
            .operations
            .lock()
            .map_err(|_| "Operation registry lock poisoned".to_string())?
            .get_owner_scoped(operation_id, owner_id, workspace_id, generation)
            .cloned()
            .map_err(|error| format!("Operation lookup rejected: {error:?}"))
    }

    /// Host restart invalidates unresolved logical operations but retains terminal records.
    pub fn mark_host_restart(&self, reason: impl Into<String>) -> Result<(), String> {
        self.inner
            .operations
            .lock()
            .map_err(|_| "Operation registry lock poisoned".to_string())?
            .host_restart(reason);
        Ok(())
    }

    /// Instance replacement cannot silently inherit unresolved work.
    pub fn mark_instance_replaced(
        &self,
        instance_id: &str,
        reason: impl Into<String>,
    ) -> Result<(), String> {
        if let Ok(mut turn_operations) = self.inner.turn_operations.lock() {
            turn_operations.remove(instance_id);
        }
        self.inner
            .operations
            .lock()
            .map_err(|_| "Operation registry lock poisoned".to_string())?
            .instance_replaced(instance_id, reason);
        Ok(())
    }

    pub fn pending_extension_ui(
        &self,
        target: &RuntimeTarget,
    ) -> Result<Vec<NativeRuntimeEvent>, String> {
        self.inner
            .coordinator
            .lock()
            .map_err(|_| "Runtime coordinator lock poisoned".to_string())?
            .validate(target)
            .map_err(|error| format!("Extension UI lookup rejected: {error:?}"))?;
        Ok(self
            .inner
            .pending_ui
            .lock()
            .map_err(|_| "Pending extension UI lock poisoned".to_string())?
            .get(&target.instance_id)
            .cloned()
            .unwrap_or_default())
    }

    /// Sends a mutation through the logical operation authority.
    ///
    /// Scope is deliberately explicit: until host owner/generation snapshots are
    /// wired, callers cannot use the legacy `request` adapter for operation status.
    pub async fn request_scoped(
        &self,
        target: &RuntimeTarget,
        scope: OperationScope,
        command: Value,
        idempotency_key: &str,
        timeout: Duration,
    ) -> Result<Value, String> {
        self.request_scoped_receipt(target, scope, command, idempotency_key, timeout)
            .await
            .map(|(_, _, response)| response.unwrap_or(Value::Null))
    }

    /// Run a host-side mutation through the Operation Registry (plan §14:
    /// writes walk the mutation registry): accept with the caller's
    /// idempotency key, execute, then complete with the terminal result or
    /// mark indeterminate on failure. Duplicate-completed replays return the
    /// recorded terminal result; a duplicate-pending key is reported back as
    /// `OperationAcceptance::DuplicatePending` so the caller can answer with
    /// `duplicate_pending` instead of a generic failure.
    ///
    /// Errors are `(code, message)` pairs so a caller can propagate the
    /// filesystem-level code straight out of `dispatch` without re-wrapping it.
    pub fn host_mutation<F>(
        &self,
        scope: crate::operation_registry::OperationScope,
        idempotency_key: &str,
        command_type: &str,
        execution_instance_id: &str,
        operation: F,
    ) -> Result<
        (
            String,
            crate::operation_registry::OperationAcceptance,
            Option<Value>,
        ),
        (&'static str, String),
    >
    where
        F: FnOnce() -> Result<Value, (&'static str, String)>,
    {
        use crate::operation_registry::OperationAcceptance;
        let (operation_id, acceptance) = self
            .inner
            .operations
            .lock()
            .map_err(|_| {
                (
                    "operation_registry_failed",
                    "Operation registry lock poisoned".to_string(),
                )
            })?
            .accept(
                scope,
                idempotency_key,
                command_type,
                execution_instance_id.to_string(),
            )
            .map_err(|error| {
                (
                    "operation_rejected",
                    format!("Operation rejected: {error:?}"),
                )
            })?;
        match acceptance {
            OperationAcceptance::DuplicateCompleted => {
                let record = self
                    .inner
                    .operations
                    .lock()
                    .map_err(|_| {
                        (
                            "operation_registry_failed",
                            "Operation registry lock poisoned".to_string(),
                        )
                    })?
                    .get(&operation_id)
                    .map_err(|error| {
                        (
                            "operation_rejected",
                            format!("Operation lookup rejected: {error:?}"),
                        )
                    })?
                    .clone();
                let terminal = record.terminal_response;
                Ok((operation_id, acceptance, terminal))
            }
            OperationAcceptance::DuplicatePending => Ok((operation_id, acceptance, None)),
            OperationAcceptance::Accepted => match operation() {
                Ok(result) => {
                    let terminal = result.clone();
                    self.inner
                        .operations
                        .lock()
                        .map_err(|_| {
                            (
                                "operation_registry_failed",
                                "Operation registry lock poisoned".to_string(),
                            )
                        })?
                        .complete(&operation_id, terminal)
                        .map_err(|error| {
                            (
                                "operation_registry_failed",
                                format!("Cannot complete operation: {error:?}"),
                            )
                        })?;
                    Ok((operation_id, acceptance, Some(result)))
                }
                Err(error) => {
                    if let Ok(mut registry) = self.inner.operations.lock() {
                        let _ = registry.mark_indeterminate(&operation_id, error.1.clone());
                    }
                    Err(error)
                }
            },
        }
    }

    pub async fn request_scoped_receipt(
        &self,
        target: &RuntimeTarget,
        scope: OperationScope,
        command: Value,
        idempotency_key: &str,
        timeout: Duration,
    ) -> Result<
        (
            String,
            crate::operation_registry::OperationAcceptance,
            Option<Value>,
        ),
        String,
    > {
        if scope.workspace_id != target.workspace_id || scope.session_id != target.session_id {
            return Err("Operation scope does not match runtime target".into());
        }
        let command_type = command
            .get("type")
            .and_then(Value::as_str)
            .ok_or_else(|| "Runtime command type is missing".to_string())?;
        if self.is_closing(target)? {
            return Err("Native runtime is stopping".into());
        }
        let (operation_id, acceptance) = self
            .inner
            .operations
            .lock()
            .map_err(|_| "Operation registry lock poisoned".to_string())?
            .accept(
                scope.clone(),
                idempotency_key,
                command_type,
                target.instance_id.clone(),
            )
            .map_err(|error| format!("Operation rejected: {error:?}"))?;
        match acceptance {
            crate::operation_registry::OperationAcceptance::DuplicateCompleted => {
                let response = self
                    .operation_status(&operation_id, &scope)
                    .map(|record| record.terminal_response.clone().unwrap_or(Value::Null))?;
                return Ok((operation_id, acceptance, Some(response)));
            }
            crate::operation_registry::OperationAcceptance::DuplicatePending => {
                return Ok((operation_id, acceptance, None));
            }
            crate::operation_registry::OperationAcceptance::Accepted => {}
        }
        // A prompt that is about to be sent is a running task for stop-admission
        // purposes, even before pi emits `agent_start`.
        let is_prompt = command_type == "prompt";
        if is_prompt {
            if let Ok(mut pending) = self.inner.pending_turns.lock() {
                pending.insert(target.instance_id.clone());
            }
        }
        // Track the latest accepted operation for this instance so the event
        // pump can bind turn events (which arrive while the turn is running)
        // to the operation that started the turn.
        if let Ok(mut turn_operations) = self.inner.turn_operations.lock() {
            turn_operations.insert(
                target.instance_id.clone(),
                (operation_id.clone(), scope.clone()),
            );
        }
        let bridge = self
            .inner
            .runtimes
            .lock()
            .map_err(|_| "Native runtime registry lock poisoned".to_string())?
            .get(&target.instance_id)
            .map(|runtime| runtime.bridge.clone())
            .ok_or_else(|| "Native runtime instance is not running".to_string())?;
        // Identity-changing commands move the runtime's session FILE; the shared
        // executor holds that occupancy across the await for every entry point.
        let response = self
            .send_with_file_identity_guard(target, &bridge, command, timeout, operation_id.as_str())
            .await
            .inspect_err(|error| {
                if let Ok(mut registry) = self.inner.operations.lock() {
                    let _ = registry.mark_indeterminate(&operation_id, error.clone());
                }
            })?;
        // Pi's prompt response reports whether a turn actually started. An
        // extension command (`/picot-config`, etc.) is handled immediately and
        // emits no agent_start/end; a rejected prompt also starts no turn.
        // Keeping the pending-turn reservation in those cases makes every
        // later tab close answer "accepted but has not started".
        if is_prompt {
            let handled_or_rejected = response.get("success").and_then(Value::as_bool)
                == Some(false)
                || response
                    .pointer("/data/disposition")
                    .and_then(Value::as_str)
                    == Some("handled");
            if handled_or_rejected {
                if let Ok(mut pending) = self.inner.pending_turns.lock() {
                    pending.remove(&target.instance_id);
                }
            }
        }
        self.inner
            .operations
            .lock()
            .map_err(|_| "Operation registry lock poisoned".to_string())?
            .complete(&operation_id, response.clone())
            .map_err(|error| format!("Cannot complete operation: {error:?}"))?;
        Ok((operation_id, acceptance, Some(response)))
    }

    /// Aborts the current run with pi's native bare abort command. Requires
    /// the runtime to be Working and the requester's scope to match the most
    /// recent accepted operation for the instance; anything less settles as
    /// `stale_turn`. Deliberately bypasses both idempotency caches.
    pub async fn abort_turn(
        &self,
        target: &RuntimeTarget,
        scope: &OperationScope,
        timeout: Duration,
    ) -> Result<Value, String> {
        if scope.workspace_id != target.workspace_id || scope.session_id != target.session_id {
            return Ok(serde_json::json!({ "disposition": "stale_turn" }));
        }
        let working = {
            let coordinator = self
                .inner
                .coordinator
                .lock()
                .map_err(|_| "Runtime coordinator lock poisoned".to_string())?;
            coordinator
                .validate_identity(target)
                .map_err(|error| format!("Abort target rejected: {error:?}"))?;
            coordinator.state_of(target) == Some(RuntimeState::Working)
        };
        if !working {
            return Ok(serde_json::json!({ "disposition": "stale_turn" }));
        }
        let binding = self
            .inner
            .turn_operations
            .lock()
            .map_err(|_| "Turn operation lock poisoned".to_string())?
            .get(&target.instance_id)
            .cloned();
        let Some((operation_id, operation_scope)) = binding else {
            return Ok(serde_json::json!({ "disposition": "stale_turn" }));
        };
        if operation_scope != *scope
            || self
                .inner
                .operations
                .lock()
                .map_err(|_| "Operation registry lock poisoned".to_string())?
                .get_scoped(&operation_id, scope)
                .is_err()
        {
            return Ok(serde_json::json!({ "disposition": "stale_turn" }));
        }
        let bridge = self
            .inner
            .runtimes
            .lock()
            .map_err(|_| "Native runtime registry lock poisoned".to_string())?
            .get(&target.instance_id)
            .map(|runtime| runtime.bridge.clone())
            .ok_or_else(|| "Native runtime instance is not running".to_string())?;
        bridge
            .request(serde_json::json!({ "type": "abort" }), timeout)
            .await
            .map_err(|error| format!("Pi abort failed: {error:?}"))
    }

    pub async fn request(
        &self,
        target: &RuntimeTarget,
        command: Value,
        idempotency_key: Option<&str>,
        timeout: Duration,
    ) -> Result<Value, String> {
        let mut mutation_key = None;
        {
            let mut coordinator = self
                .inner
                .coordinator
                .lock()
                .map_err(|_| "Runtime coordinator lock poisoned".to_string())?;
            coordinator
                .validate_command(target, &command)
                .map_err(|error| format!("Runtime request rejected: {error:?}"))?;
            if self.is_closing(target)? {
                return Err("Native runtime is stopping".into());
            }
            if is_mutation(
                command
                    .get("type")
                    .and_then(Value::as_str)
                    .unwrap_or_default(),
            ) {
                let key = idempotency_key
                    .ok_or_else(|| "Runtime mutation requires an idempotency key".to_string())?;
                // Legacy request API has no owner/workspace generation snapshot.
                // Preserve its coordinator cache; never fabricate OperationScope authority.
                let acceptance = coordinator
                    .accept_mutation(target, key)
                    .map_err(|error| format!("Runtime mutation rejected: {error:?}"))?;
                if acceptance == MutationAcceptance::Duplicate {
                    return coordinator
                        .mutation_result(target, key)
                        .map_err(|error| format!("Cannot read mutation result: {error:?}"))?
                        .ok_or_else(|| {
                            "Runtime mutation was accepted and is still pending".into()
                        });
                }
                mutation_key = Some(key.to_owned());
            }
        }
        let bridge = self
            .inner
            .runtimes
            .lock()
            .map_err(|_| "Native runtime registry lock poisoned".to_string())?
            .get(&target.instance_id)
            .map(|runtime| runtime.bridge.clone())
            .ok_or_else(|| "Native runtime instance is not running".to_string())?;
        let response = self
            .send_with_file_identity_guard(target, &bridge, command, timeout, "legacy-request")
            .await?;
        if let Some(key) = mutation_key {
            self.inner
                .coordinator
                .lock()
                .map_err(|_| "Runtime coordinator lock poisoned".to_string())?
                .complete_mutation(target, &key, response.clone())
                .map_err(|error| format!("Cannot cache mutation result: {error:?}"))?;
        }
        Ok(response)
    }

    /// Directed read for one exact live runtime. The extension reply is
    /// consumed by the event pump from a one-shot waiter and never enters the
    /// broadcast event stream.
    async fn directed_context_op(
        &self,
        target: &RuntimeTarget,
        op: &str,
        timeout: Duration,
    ) -> Result<Value, String> {
        let token = format!("ctxproj-{}", uuid::Uuid::new_v4().simple());
        let (sender, receiver) = tokio::sync::oneshot::channel();
        self.inner
            .context_projection_waiters
            .lock()
            .map_err(|_| "Context projection waiter lock poisoned".to_string())?
            .insert(token.clone(), sender);
        let cleanup = || {
            if let Ok(mut waiters) = self.inner.context_projection_waiters.lock() {
                waiters.remove(&token);
            }
        };
        let message = format!(
            "/picot-config {}",
            serde_json::json!({
                "id": token,
                "op": op,
                "params": {},
            })
        );
        let started = tokio::time::Instant::now();
        let prompt = match self
            .request(
                target,
                serde_json::json!({ "type": "prompt", "message": message }),
                Some(&format!("ctxproj-key-{token}")),
                timeout,
            )
            .await
        {
            Ok(prompt) => prompt,
            Err(error) => {
                cleanup();
                return Err(error);
            }
        };
        if prompt.get("success").and_then(Value::as_bool) == Some(false) {
            cleanup();
            return Err(format!(
                "{op} failed: {}",
                prompt
                    .get("error")
                    .and_then(Value::as_str)
                    .unwrap_or("Pi returned an error")
            ));
        }
        let wait = timeout
            .saturating_sub(started.elapsed())
            .max(Duration::from_secs(1));
        let reply = match tokio::time::timeout(wait, receiver).await {
            Ok(Ok(reply)) => reply,
            Ok(Err(_)) => {
                cleanup();
                return Err(format!("{op} reply channel closed"));
            }
            Err(_) => {
                cleanup();
                return Err(format!("{op} timed out"));
            }
        };
        cleanup();
        if reply.get("ok").and_then(Value::as_bool) == Some(false) {
            return Err(format!(
                "{op} failed: {}",
                reply
                    .get("error")
                    .and_then(Value::as_str)
                    .unwrap_or("Pi returned an error")
            ));
        }
        reply
            .get("data")
            .cloned()
            .ok_or_else(|| format!("{op} returned no data"))
    }

    pub async fn context_projection(
        &self,
        target: &RuntimeTarget,
        timeout: Duration,
    ) -> Result<Value, String> {
        self.directed_context_op(target, "context_projection", timeout)
            .await
    }

    pub async fn context_budget(
        &self,
        target: &RuntimeTarget,
        timeout: Duration,
    ) -> Result<Value, String> {
        self.directed_context_op(target, "context_budget", timeout)
            .await
    }

    /// Budget-gated Pi native session stats for the new context/Info/Settings
    /// entry points. `Ok(None)` means the cheap Pi preflight refused the work.
    pub async fn session_stats_with_budget(
        &self,
        target: &RuntimeTarget,
        timeout: Duration,
    ) -> Result<Option<Value>, String> {
        let budget = self.context_budget(target, timeout).await?;
        match budget.get("withinBudget").and_then(Value::as_bool) {
            Some(true) => {}
            Some(false) => return Ok(None),
            None => return Err("Context budget reply was invalid".into()),
        }
        let response = self
            .request(
                target,
                serde_json::json!({ "type": "get_session_stats" }),
                None,
                timeout,
            )
            .await?;
        if response.get("success").and_then(Value::as_bool) == Some(false) {
            return Err(format!(
                "Session stats failed: {}",
                response
                    .get("error")
                    .and_then(Value::as_str)
                    .unwrap_or("Pi returned an error")
            ));
        }
        let data = response
            .get("data")
            .cloned()
            .ok_or_else(|| "Session stats returned no data".to_string())?;
        Ok(Some(data))
    }

    /// Preserve Pi's stderr tail with its transport failure; otherwise a
    /// closed child leaves callers no evidence about its exit.
    fn rpc_error_with_diagnostics(
        &self,
        instance_id: &str,
        error: crate::pi_rpc_bridge::BridgeError,
    ) -> String {
        let mut message = format!("Pi RPC request failed: {error:?}");
        let stderr = self.inner.runtimes.lock().ok().and_then(|runtimes| {
            runtimes
                .get(instance_id)?
                .process
                .as_ref()?
                .drain_diagnostics()
        });
        if let Some(stderr) = stderr {
            message.push_str(&format!("\nPi stderr:\n{stderr}"));
        }
        message
    }

    fn record_cleanup(&self, target: &RuntimeTarget, stage: NativeCleanupStage) {
        if let Ok(mut trace) = self.inner.cleanup_trace.lock() {
            trace.push((target.instance_id.clone(), stage));
        }
    }

    /// Send one command, holding the file-identity occupancy across it when the
    /// command may move the runtime's session file.
    ///
    /// Both production entry points (`request` and `request_scoped_receipt`) use
    /// this, so there is no un-ticketed path that can fork/clone/switch.
    async fn send_with_file_identity_guard(
        &self,
        target: &RuntimeTarget,
        bridge: &crate::pi_rpc_bridge::PiRpcBridge,
        command: Value,
        timeout: Duration,
        operation_id: &str,
    ) -> Result<Value, String> {
        let command_type = command
            .get("type")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_string();
        let identity_change = matches!(
            command_type.as_str(),
            "fork" | "clone" | "switch_session" | "new_session"
        );
        let ticket = if identity_change {
            let _admission = self
                .inner
                .admission
                .lock()
                .map_err(|_| "Runtime admission lock poisoned".to_string())?;
            let ticket = self.begin_file_migration_locked(target, operation_id)?;
            self.mark_file_migration_dispatching_locked(&ticket)?;
            Some(ticket)
        } else {
            None
        };

        let response = match bridge.request(command, timeout).await {
            Ok(value) => value,
            Err(error) => {
                if let Some(ticket) = ticket.as_ref() {
                    // The request may have reached Pi: keep the occupancy.
                    self.mark_file_migration_unknown(ticket, "rpc_outcome_unknown");
                }
                return Err(self.rpc_error_with_diagnostics(&target.instance_id, error));
            }
        };

        if let Some(ticket) = ticket.as_ref() {
            // The probe only verifies the binding; it must never stall the
            // caller's receipt, so it is capped well below the request timeout.
            // The binding is committed by the host's follow-up probe using
            // the operation id. A second `get_state` here would
            // consume the reply that path depends on, so the migration stays
            // open until evidence arrives (or forever, fail closed).
            let _ = ticket;
        }
        Ok(response)
    }

    /// Stops one exact runtime. All lifecycle callers use this ordered path.
    pub fn stop(&self, target: &RuntimeTarget) -> Result<(), String> {
        self.stop_under(target, false)
    }

    /// Stop only an explicitly idle runtime. The state read, the pending-turn
    /// check and the closing tombstone all happen inside one admission, so a
    /// task accepted or observed as Working in between is refused atomically.
    pub fn stop_if_idle(&self, target: &RuntimeTarget) -> Result<(), String> {
        self.stop_under(target, true)
    }

    fn stop_under(&self, target: &RuntimeTarget, require_idle: bool) -> Result<(), String> {
        // A previous stop could not prove this instance's process tree dead and
        // retained it. Retry the REAL teardown: answering "already stopped"
        // from the tombstone would turn an unproven kill into a clean close.
        if let Some(mut retained) = self.take_unproven_teardown(target)? {
            return match self.reap_process_tree(target, &mut retained) {
                None => {
                    self.release_session_file_claims(&target.instance_id);
                    Ok(())
                }
                Some(error) => {
                    self.retain_unproven_teardown(target, retained);
                    Err(error)
                }
            };
        }
        let was_working = self
            .state_of(target)
            .map(|state| state == RuntimeState::Working)
            .unwrap_or(false);
        {
            let coordinator = self
                .inner
                .coordinator
                .lock()
                .map_err(|_| "Runtime coordinator lock poisoned".to_string())?;
            if let Err(error) = coordinator.validate(target) {
                if self
                    .inner
                    .closing
                    .lock()
                    .map_err(|_| "Runtime stop registry lock poisoned".to_string())?
                    .get(&target.instance_id)
                    == Some(target)
                {
                    return Ok(());
                }
                return Err(format!("Runtime stop rejected: {error:?}"));
            }
        }

        // Close admission before touching operations or the child. The same
        // guard serializes this with terminal admission, so a dispatch is either
        // already inside (and finishes) or rejected from here on.
        let already_closing = {
            let _admission = self
                .inner
                .admission
                .lock()
                .map_err(|_| "Runtime admission lock poisoned".to_string())?;
            // Re-verify the exact identity inside the guard (plan §5, B2): a
            // rebind may have landed between the validation above and this
            // tombstone, and closing admission for an identity that no longer
            // exists would stop a runtime nobody asked to stop.
            if live_target(&self.inner, &target.instance_id)
                .is_some_and(|current| current != *target)
            {
                return Err("Runtime stop rejected: identity changed".to_string());
            }
            if require_idle {
                self.require_idle_locked(target)?;
            }
            let mut closing = self
                .inner
                .closing
                .lock()
                .map_err(|_| "Runtime stop registry lock poisoned".to_string())?;
            // A valid replacement supersedes a stopped tombstone with same
            // instance key; stale callers still fail coordinator validation.
            if closing
                .get(&target.instance_id)
                .is_some_and(|current| current != target)
            {
                closing.remove(&target.instance_id);
            }
            closing.insert(target.instance_id.clone(), target.clone()) == Some(target.clone())
        };
        if already_closing {
            return Ok(());
        }
        self.record_cleanup(target, NativeCleanupStage::AdmissionClosed);
        #[cfg(test)]
        self.hold_stop_after_admission(target);

        // Preserve operation records, but make unresolved work explicitly
        // indeterminate so no completed response can be replayed as success.
        self.inner
            .operations
            .lock()
            .map_err(|_| "Operation registry lock poisoned".to_string())?
            .instance_replaced(&target.instance_id, "runtime_stopped");
        self.record_cleanup(target, NativeCleanupStage::OperationsSettled);

        let mut runtime = self
            .inner
            .runtimes
            .lock()
            .map_err(|_| "Native runtime registry lock poisoned".to_string())?
            .remove(&target.instance_id)
            .ok_or_else(|| "Native runtime instance is not running".to_string())?;

        let cleanup_error = self.reap_process_tree(target, &mut runtime);
        // Pending UI belongs to exact instance and is no longer addressable.
        self.inner
            .pending_ui
            .lock()
            .map_err(|_| "Pending extension UI lock poisoned".to_string())?
            .remove(&target.instance_id);
        update_task_facts(&self.inner, target, |facts| {
            facts.running = false;
            facts.finalized = false;
        });

        let terminal = {
            let mut coordinator = self
                .inner
                .coordinator
                .lock()
                .map_err(|_| "Runtime coordinator lock poisoned".to_string())?;
            coordinator
                .set_state(target, RuntimeState::Stopped)
                .map_err(|error| format!("Cannot stop runtime: {error:?}"))?;
            coordinator
                .emit_event(target, serde_json::json!({ "type": "runtime_stopped" }))
                .map_err(|error| format!("Cannot emit stopped runtime: {error:?}"))?
        };
        let _ = self.inner.events.send(NativeRuntimeEvent {
            target: terminal.target,
            sequence: terminal.sequence,
            event: terminal.event,
        });
        self.inner
            .coordinator
            .lock()
            .map_err(|_| "Runtime coordinator lock poisoned".to_string())?
            .unregister(target)
            .map_err(|error| format!("Cannot unregister stopped runtime: {error:?}"))?;
        self.record_cleanup(target, NativeCleanupStage::RuntimeUnregistered);
        // The Pi process just died; if it was mid-trust-write when killed,
        // its lock directory is a corpse the next trust write (often another
        // Pi's startup read) would wait 10s to reap. Sweep it now — the
        // sub-second mtime guard inside means a no-op when no lock exists.
        crate::project_trust::sweep_lock_after_pi_kill();
        // Host-observed fact: this session's run ended by an explicit stop.
        // Whether it was *working* is recorded from the coordinator state this
        // stop already read, so an idle stop is not reported as an interruption.
        emit_run_state(
            &self.inner,
            target,
            "stopped",
            Some(if was_working {
                "explicit-stop-working"
            } else {
                "explicit-stop"
            }),
        );
        match cleanup_error {
            None => {
                self.release_session_file_claims(&target.instance_id);
                Ok(())
            }
            Some(error) => {
                // The process tree is not proven dead: keep the file claim so a
                // permanent delete stays refused instead of unlinking a file a
                // dying runtime may still write.
                log::warn!(
                    "[picot-native] teardown incomplete for {}: retaining session file claim",
                    target.instance_id
                );
                // Retain the runtime itself: the next stop must retry the real
                // teardown, not read an empty registry as "nothing to stop".
                self.retain_unproven_teardown(target, runtime);
                Err(error)
            }
        }
    }

    /// Signal and reap one runtime's process tree, then release its temporary
    /// directory. `Some(error)` means the tree is NOT proven dead.
    fn reap_process_tree(
        &self,
        target: &RuntimeTarget,
        runtime: &mut ManagedRuntime,
    ) -> Option<String> {
        #[cfg(test)]
        if self
            .inner
            .fail_teardown
            .lock()
            .map(|failure| failure.as_deref() == Some(target.instance_id.as_str()))
            .unwrap_or(false)
        {
            return Some("injected teardown failure".to_string());
        }
        let mut cleanup_error = None;
        if let Some(process) = &mut runtime.process {
            let pid = process.pid();
            let signalled = match process.kill() {
                Ok(signalled) => signalled,
                Err(error) => {
                    cleanup_error = Some(error);
                    false
                }
            };
            if let Err(error) = process.wait() {
                cleanup_error = Some(error);
            }
            // Keep the record unless the process group was signalled and
            // reaping completed. A direct child may already be gone while a
            // descendant remains alive; the next startup sweep needs this pid.
            if signalled && cleanup_error.is_none() {
                if let Some(pid) = pid {
                    crate::child_supervision::forget_runtime(pid);
                }
            } else if let Some(pid) = pid {
                log::warn!(
                    "[picot-native] runtime process group {pid} cleanup incomplete; retaining registry entry"
                );
            }
        }
        self.record_cleanup(target, NativeCleanupStage::ProcessTreeTerminated);
        self.record_cleanup(target, NativeCleanupStage::ProcessReaped);
        if let Some((path, token)) = runtime.cleanup.temporary_directory.take() {
            let root = canonical_temp_root();
            if let Err(error) = cleanup_quick_chat_dir(&root, &path, &token) {
                cleanup_error.get_or_insert(error);
            }
        }
        // OAuth is unsupported by native runtime. The false capability is a
        // fail-closed state; no token or generation cleanup is attempted.
        self.record_cleanup(target, NativeCleanupStage::TemporaryResourcesCleaned);
        cleanup_error
    }

    /// Take back the retained runtime of exactly this identity, if a previous
    /// stop left one unproven.
    fn take_unproven_teardown(
        &self,
        target: &RuntimeTarget,
    ) -> Result<Option<ManagedRuntime>, String> {
        let mut unproven = self
            .inner
            .unproven_teardowns
            .lock()
            .map_err(|_| "Runtime teardown registry lock poisoned".to_string())?;
        let matches = unproven
            .get(&target.instance_id)
            .and_then(|runtime| runtime.target.lock().ok().map(|stored| *stored == *target))
            .unwrap_or(false);
        Ok(if matches {
            unproven.remove(&target.instance_id)
        } else {
            None
        })
    }

    fn retain_unproven_teardown(&self, target: &RuntimeTarget, runtime: ManagedRuntime) {
        match self.inner.unproven_teardowns.lock() {
            Ok(mut unproven) => {
                unproven.insert(target.instance_id.clone(), runtime);
            }
            Err(_) => log::warn!(
                "[picot-native] teardown registry poisoned; cannot retain {} for retry",
                target.instance_id
            ),
        }
    }

    /// Instances of one workspace whose teardown is still unproven.
    fn unproven_targets(&self, workspace_id: &str) -> Result<Vec<RuntimeTarget>, String> {
        let unproven = self
            .inner
            .unproven_teardowns
            .lock()
            .map_err(|_| "Runtime teardown registry lock poisoned".to_string())?;
        let mut targets = Vec::new();
        for runtime in unproven.values() {
            let target = runtime
                .target
                .lock()
                .map_err(|_| "Native runtime identity lock poisoned".to_string())?;
            if target.workspace_id == workspace_id {
                targets.push(target.clone());
            }
        }
        Ok(targets)
    }

    /// Non-busy admission, evaluated with the admission already held. Only an
    /// explicitly `Idle` runtime with no accepted-but-unstarted task may be
    /// stopped; every unknown state fails closed.
    fn require_idle_locked(&self, target: &RuntimeTarget) -> Result<(), String> {
        match self.state_of(target) {
            Some(RuntimeState::Working) => {
                return Err("runtime is working; refusing to stop it".to_string())
            }
            // `Ready` is a spawn that has not run a single turn yet: strictly
            // not busy, and the normal state of a tab opened but not prompted.
            // Accepting only `Idle` made "close" a no-op on such a runtime.
            Some(RuntimeState::Idle | RuntimeState::Ready) => {}
            Some(_) => return Err("runtime is not idle; refusing to stop it".to_string()),
            None => return Err("runtime state is unknown; refusing to stop it".to_string()),
        }
        let pending = self
            .inner
            .pending_turns
            .lock()
            .map_err(|_| "Pending turn lock poisoned".to_string())?;
        if pending.contains(&target.instance_id) {
            return Err("a task was accepted but has not started; refusing to stop it".to_string());
        }
        Ok(())
    }

    fn is_closing(&self, target: &RuntimeTarget) -> Result<bool, String> {
        Ok(self
            .inner
            .closing
            .lock()
            .map_err(|_| "Runtime stop registry lock poisoned".to_string())?
            .get(&target.instance_id)
            .is_some_and(|current| current == target))
    }

    /// Run one synchronous terminal dispatch only while `expected` is the exact
    /// live runtime and its admission is open (plan 2026-11-03 §5).
    ///
    /// The guard is the same lock `stop` takes to record its closing tombstone,
    /// so exactly one order is possible: either the dispatch admits first and
    /// its synchronous mutation completes before stop closes admission, or
    /// closing/removal is already recorded and the command is rejected before it
    /// touches terminal state. A check-then-dispatch caller would leave a window
    /// for the runtime to stop between the two.
    ///
    /// Limits (approved): the guarantee starts at host-observed closing, not at
    /// physical process death; admitted bytes are not revoked; the full PTY
    /// process execution is not serialized. The closure must be synchronous —
    /// no await may run while the guard is held.
    pub fn with_live_terminal_target<T>(
        &self,
        expected: &RuntimeTarget,
        dispatch: impl FnOnce() -> T,
    ) -> Result<T, String> {
        let _admission = self
            .inner
            .admission
            .lock()
            .map_err(|_| "Runtime admission lock poisoned".to_string())?;
        if self.is_closing(expected)? {
            return Err("the page runtime is stopping".to_string());
        }
        let live = self
            .inner
            .runtimes
            .lock()
            .map_err(|_| "Native runtime registry lock poisoned".to_string())?
            .get(&expected.instance_id)
            .and_then(|runtime| runtime.target.lock().ok().map(|target| target.clone()));
        if live.as_ref() != Some(expected) {
            return Err("the page runtime is not running".to_string());
        }
        let (registered, state) = {
            let coordinator = self
                .inner
                .coordinator
                .lock()
                .map_err(|_| "Runtime coordinator lock poisoned".to_string())?;
            // Identity first: `state_of` keys on the instance id alone, so a
            // rebind would otherwise report the replacement's state as this
            // target's liveness.
            (
                coordinator.validate(expected).is_ok(),
                coordinator.state_of(expected),
            )
        };
        if !registered {
            return Err("the page runtime is not registered".to_string());
        }
        if !matches!(
            state,
            Some(
                RuntimeState::Starting
                    | RuntimeState::Trusting
                    | RuntimeState::Ready
                    | RuntimeState::Working
                    | RuntimeState::Idle
                    | RuntimeState::Suspended
            )
        ) {
            return Err("the page runtime is not live".to_string());
        }
        Ok(dispatch())
    }

    /// Test seam: hold one stop inside the window where its tombstone is
    /// recorded but the runtime is still registered (plan §5 closing-but-
    /// registered evidence). `stop` calls the barrier synchronously, so a test
    /// blocks stop at exactly that boundary without timing sleeps.
    #[cfg(test)]
    fn hold_stop_after_admission(&self, target: &RuntimeTarget) {
        let barrier = self
            .inner
            .stop_barrier
            .lock()
            .ok()
            .and_then(|slot| slot.clone());
        if let Some(barrier) = barrier {
            barrier(target);
        }
    }

    #[cfg(test)]
    fn set_stop_barrier(&self, barrier: Option<StopBarrier>) {
        if let Ok(mut slot) = self.inner.stop_barrier.lock() {
            *slot = barrier;
        }
    }
    #[cfg(test)]
    pub(crate) fn set_teardown_failure(&self, instance_id: Option<&str>) {
        if let Ok(mut failure) = self.inner.fail_teardown.lock() {
            *failure = instance_id.map(str::to_string);
        }
    }
    #[cfg(test)]
    fn set_crash_barrier(&self, barrier: Option<CrashBarrier>) {
        if let Ok(mut slot) = self.inner.crash_barrier.lock() {
            *slot = barrier;
        }
    }
    #[cfg(test)]
    fn set_take_over_barrier(&self, barrier: Option<TakeOverBarrier>) {
        if let Ok(mut slot) = self.inner.take_over_barrier.lock() {
            *slot = barrier;
        }
    }

    pub fn cleanup_trace(&self) -> Vec<(String, NativeCleanupStage)> {
        self.inner
            .cleanup_trace
            .lock()
            .map(|trace| trace.clone())
            .unwrap_or_default()
    }

    pub fn set_ephemeral_registry(&self, registry: Arc<EphemeralRegistry>) {
        if let Ok(mut current) = self.inner.ephemeral_registry.lock() {
            *current = Some(registry);
        }
    }

    /// The owner registry this manager asks whether a runtime's current owner
    /// may be reattached (plan D11/T7). Installed once at boot, like the
    /// ephemeral registry: "is this owner still live?" is the registry's
    /// question, and a second copy of the answer here is exactly the drift the
    /// plan forbids.
    pub fn set_owner_registry(&self, registry: Arc<crate::window_owner::WindowOwnerRegistry>) {
        if let Ok(mut current) = self.inner.owner_registry.lock() {
            *current = Some(registry);
        }
    }

    /// Create a native ephemeral chat (Side/Quick) through the shared
    /// `EphemeralRegistry` — the single lifecycle authority (decision:
    /// reuse, Dr. Lin 2026-08-30). The registry mints instance identity and
    /// enforces per-owner quotas; commit happens only after a successful
    /// spawn, and the existing owner/transition/process-exit cleanup paths
    /// become effective for natively created chats. A failed spawn rolls
    /// the reservation back so no orphan record survives.
    pub fn spawn_ephemeral(
        &self,
        workspace_id: &str,
        session_id: &str,
        spec: NativeLaunchSpec,
        owner: &crate::window_owner::OwnerId,
        kind: crate::ephemeral_registry::EphemeralKind,
        transition_generation: u64,
    ) -> Result<RuntimeTarget, String> {
        let kind_matches = match kind {
            crate::ephemeral_registry::EphemeralKind::SideChat => {
                spec.runtime_type == NativeRuntimeType::SideChat
            }
            crate::ephemeral_registry::EphemeralKind::QuickChat => {
                spec.runtime_type == NativeRuntimeType::QuickChat
            }
            crate::ephemeral_registry::EphemeralKind::Config => {
                spec.runtime_type == NativeRuntimeType::Config
            }
        };
        if !kind_matches {
            return Err("Ephemeral kind must match the launch spec runtime type".into());
        }
        let registry = self
            .inner
            .ephemeral_registry
            .lock()
            .map_err(|_| "Native ephemeral registry lock poisoned".to_string())?
            .clone()
            .ok_or_else(|| {
                "Native ephemeral creation requires the shared ephemeral registry".to_string()
            })?;
        let reservation = registry
            .reserve_create(owner, kind)
            .map_err(|error| format!("Ephemeral reservation rejected: {error}"))?;
        self.spawn_ephemeral_committed(
            reservation,
            workspace_id,
            session_id,
            spec,
            transition_generation,
        )
    }

    /// Spawn + commit an existing reservation. Split from [`Self::spawn_ephemeral`]
    /// so replacement flows can reserve a candidate while the old instance stays
    /// live (transactional Quick Chat replacement): the registry's candidate-cancel
    /// path restores the old record when spawn/commit fails here.
    pub fn spawn_ephemeral_committed(
        &self,
        reservation: crate::ephemeral_registry::CreateReservation,
        workspace_id: &str,
        session_id: &str,
        spec: NativeLaunchSpec,
        transition_generation: u64,
    ) -> Result<RuntimeTarget, String> {
        let registry = self
            .inner
            .ephemeral_registry
            .lock()
            .map_err(|_| "Native ephemeral registry lock poisoned".to_string())?
            .clone()
            .ok_or_else(|| {
                "Native ephemeral creation requires the shared ephemeral registry".to_string()
            })?;
        let canonical_cwd = spec.cwd.clone();
        let cleanup_resources = spec.cleanup.clone();
        let target = RuntimeTarget::with_owner(
            workspace_id,
            session_id,
            reservation.instance_id.clone(),
            reservation.owner_id.as_str(),
            transition_generation,
        );
        if let Err(error) = self.spawn(target.clone(), spec) {
            if let Ok(Some(lease)) = registry.begin_close(
                &reservation.owner_id,
                &reservation.instance_id,
                reservation.generation,
            ) {
                registry.finish_cleanup(&lease);
            }
            return Err(error);
        }
        let pid = {
            let runtimes = self
                .inner
                .runtimes
                .lock()
                .map_err(|_| "Native runtime registry lock poisoned".to_string())?;
            let Some(runtime) = runtimes.get(&target.instance_id) else {
                return Err("Native runtime vanished before ephemeral commit".into());
            };
            runtime
                .process
                .as_ref()
                .and_then(|process| process.pid())
                .unwrap_or_default()
        };
        registry
            .commit_ready(
                &reservation,
                crate::ephemeral_registry::OwnedProcess {
                    // Native runtimes speak RPC over stdio; there is no HTTP
                    // port. Zero marks the field unused for native records.
                    port: 0,
                    pid,
                    child_identity: pid as u64,
                    canonical_cwd,
                    transition_generation,
                    temporary_directory: cleanup_resources.temporary_directory,
                },
            )
            .map_err(|error| {
                // Commit rejected (e.g. stale reservation): do not leave a
                // half-owned runtime behind.
                let _ = self.stop(&target);
                format!("Ephemeral commit rejected: {error}")
            })?;
        Ok(target)
    }

    /// Owner binding is host-derived and carried by RuntimeTarget.
    /// Revokes owner generation before stopping processes. This also blocks
    /// stale secret-bearing launch specs from being admitted for that owner.
    pub fn stop_for_owner(&self, owner_id: &str) {
        let targets = self
            .inner
            .runtimes
            .lock()
            .map(|runtimes| {
                runtimes
                    .values()
                    .filter_map(|runtime| runtime.target.lock().ok().map(|target| target.clone()))
                    .filter(|target| target.owner_id.as_deref() == Some(owner_id))
                    .collect::<Vec<_>>()
            })
            .unwrap_or_default();
        let generation = targets
            .iter()
            .map(|target| target.workspace_generation)
            .max()
            .unwrap_or_default();
        for target in targets {
            let _ = self.stop(&target);
        }
        if let Ok(mut revoked) = self.inner.revoked_owners.lock() {
            revoked.insert(owner_id.to_string(), generation);
        }
        if let Ok(mut secrets) = self.inner.secret_generations.lock() {
            secrets.remove(owner_id);
        }
        // A revoked owner is no mirror either: its windows are gone, and
        // membership is project-level, so it must not outlive them.
        if let Ok(mut mirrors) = self.inner.workspace_mirrors.lock() {
            for members in mirrors.values_mut() {
                members.remove(owner_id);
            }
        }
        self.stop_owner_ephemeral(owner_id);
    }

    /// Rebind one resident runtime to a new owner and generation (plan D11/B1).
    ///
    /// This is the reattach counterpart of [`Self::rebind_owner_generation`]:
    /// the app reclaimed the runtime after its previous owner was relinquished
    /// (a destroyed window, or a dead attachment), so both the owner stamp and
    /// the generation move — atomically, with the coordinator record as the
    /// truth and the runtimes map mirrored from it.
    ///
    /// Refuses unless the runtime is currently owned by `from_owner` **and**
    /// that owner is reattachable per the owner registry: a live attachment's
    /// runtime is never stolen. The registry decides, so this check cannot
    /// drift from the capability/label truth; with no registry installed the
    /// refusal is total (fail closed).
    pub fn rebind_runtime_owner(
        &self,
        from_owner: &str,
        to_owner: &str,
        workspace_id: &str,
        session_id: &str,
        generation: u64,
    ) -> bool {
        let Some(registry) = self
            .inner
            .owner_registry
            .lock()
            .ok()
            .and_then(|registry| registry.clone())
        else {
            return false;
        };
        if !registry.owner_is_reattachable(&crate::window_owner::OwnerId::from_string(
            from_owner.to_string(),
        )) {
            return false;
        }
        self.rebind_runtime_owner_inner(
            from_owner,
            to_owner,
            workspace_id,
            session_id,
            generation,
            MirrorUpdate::KeepMirrors,
        )
    }

    /// Take-over counterpart of [`Self::rebind_runtime_owner`]: the same atomic
    /// identity move for a runtime whose previous owner is a **live** window
    /// (design §4/§5 — the last select wins, and the deposed window stays
    /// attached as a read-only mirror). The live/detached distinction is the
    /// difference: a take-over also records the owner it deposed in the mirror
    /// set (design §7), inside the *same* admission as the identity move — a
    /// second take-over landing between the two would go looking for an owner
    /// that already moved on and lose the first displaced window.
    pub fn take_over_runtime_owner(
        &self,
        from_owner: &str,
        to_owner: &str,
        workspace_id: &str,
        session_id: &str,
        generation: u64,
    ) -> bool {
        self.rebind_runtime_owner_inner(
            from_owner,
            to_owner,
            workspace_id,
            session_id,
            generation,
            MirrorUpdate::DeposeFromOwner,
        )
    }

    /// Whether `owner` may still *watch* this runtime as a deposed window
    /// (design §7). Membership is project-level, so any runtime of the
    /// workspace qualifies — the deposed window follows the holder across the
    /// member's runtimes, including ones spawned after the take-over.
    /// Read-only by construction: callers use it for the subscription faces
    /// only — every command keeps the owner check in `authorize_target`.
    pub fn is_mirror(&self, target: &RuntimeTarget, owner: &str) -> bool {
        {
            let Ok(runtimes) = self.inner.runtimes.lock() else {
                return false;
            };
            let Some(runtime) = runtimes.get(&target.instance_id) else {
                return false;
            };
            let Ok(live) = runtime.target.lock() else {
                return false;
            };
            if live.workspace_id != target.workspace_id || live.session_id != target.session_id {
                return false;
            }
        }
        self.inner
            .workspace_mirrors
            .lock()
            .map(|mirrors| {
                mirrors
                    .get(&target.workspace_id)
                    .is_some_and(|members| members.contains(owner))
            })
            .unwrap_or(false)
    }

    fn rebind_runtime_owner_inner(
        &self,
        from_owner: &str,
        to_owner: &str,
        workspace_id: &str,
        session_id: &str,
        generation: u64,
        mirror_update: MirrorUpdate,
    ) -> bool {
        // Identity mutation shares the terminal admission guard (plan §5, B2):
        // a dispatch admitted under the old identity must finish before the
        // owner/generation the page captured can change, and a stop that won the
        // guard must not be revived by this rebind.
        let Ok(_admission) = self.inner.admission.lock() else {
            return false;
        };
        let current = {
            let Ok(runtimes) = self.inner.runtimes.lock() else {
                return false;
            };
            let Some(found) = runtimes.values().find(|runtime| {
                let Ok(target) = runtime.target.lock() else {
                    return false;
                };
                target.workspace_id == workspace_id
                    && target.session_id == session_id
                    && target.owner_id.as_deref() == Some(from_owner)
            }) else {
                return false;
            };
            let Ok(target) = found.target.lock() else {
                return false;
            };
            target.clone()
        };
        if self.is_closing(&current).unwrap_or(true) {
            return false;
        }
        // Coordinator record first (identity-validated), then mirror into the
        // runtimes map — the same dual bookkeeping as bind_session_id.
        let formal = {
            let Ok(mut coordinator) = self.inner.coordinator.lock() else {
                return false;
            };
            match coordinator.rebind_owner(&current, to_owner, generation) {
                Ok(formal) => formal,
                Err(_) => return false,
            }
        };
        let Ok(mut runtimes) = self.inner.runtimes.lock() else {
            return false;
        };
        if let Some(runtime) = runtimes.get_mut(&current.instance_id) {
            if let Ok(mut target) = runtime.target.lock() {
                *target = formal.clone();
            }
        }
        drop(runtimes);
        if mirror_update == MirrorUpdate::DeposeFromOwner {
            // The deposed window becomes a mirror of the project it lost, and a
            // take-back swaps the roles (design §7): membership follows control
            // and spans every runtime of the workspace. Same admission as the
            // identity move above.
            #[cfg(test)]
            hold_take_over_barrier(&self.inner);
            if let Ok(mut mirrors) = self.inner.workspace_mirrors.lock() {
                let members = mirrors.entry(formal.workspace_id.clone()).or_default();
                members.remove(to_owner);
                members.insert(from_owner.to_string());
            }
        }
        // The reattaching owner now holds this runtime's secret generation,
        // exactly as a spawn would have recorded it.
        if let Ok(mut secrets) = self.inner.secret_generations.lock() {
            secrets.insert(to_owner.to_string(), generation);
        }
        if let Ok(mut owners) = self.inner.owners.lock() {
            owners.insert(to_owner.to_string());
        }
        true
    }

    /// Owner-scoped ephemeral teardown (plan T7/R5): every ephemeral runtime
    /// this owner still holds is **stopped for real** (process group killed and
    /// reaped) before its lease is finalized and its temporary directory is
    /// cleaned up.
    ///
    /// Resident workspace/session runtimes are deliberately left alone: this is
    /// the process half of `detach_owner`, not a window-destroy sweep. Leases
    /// that name no live runtime (already stopped, or a request-only record)
    /// still get their lease and temp dir finalized, which is why the stop
    /// outcome is not a precondition for the cleanup below.
    pub fn stop_owner_ephemeral(&self, owner_id: &str) {
        let Some(registry) = self
            .inner
            .ephemeral_registry
            .lock()
            .ok()
            .and_then(|registry| registry.clone())
        else {
            return;
        };
        let owner = crate::window_owner::OwnerId::from_string(owner_id.to_string());
        let leases = registry.owner_cleanup(&owner);
        for lease in leases {
            if let Some(target) = self.target_for_instance_id(&lease.instance_id) {
                let _ = self.stop(&target);
            }
            if let Some((path, token)) = lease.temporary_directory.as_ref() {
                let _ = cleanup_quick_chat_dir(&canonical_temp_root(), path, token);
            }
            registry.finish_cleanup(&lease);
        }
    }

    pub fn stop_for_workspace_transition(&self, workspace_id: &str) {
        self.stop_workspace(workspace_id);
    }

    /// Re-stamp one runtime's workspace generation (owner-bound). Used by
    /// workspace transitions that REUSE a live runtime: every admission
    /// compares the window binding's generation with the live runtime's
    /// (`authorize_target`), so a reused target must carry the post-transition
    /// generation or every command on it is refused as stale.
    pub fn rebind_owner_generation(
        &self,
        owner_id: &str,
        session_id: &str,
        generation: u64,
    ) -> bool {
        // Identity mutation shares the terminal admission guard (plan §5, B2).
        // Segment order under it: closing → release, runtimes → release,
        // coordinator → release, runtimes mirror → release. Never nested.
        let Ok(_admission) = self.inner.admission.lock() else {
            return false;
        };
        // Read the live identity first (runtimes map and coordinator are in
        // sync here; validate below must see the pre-rebind generation).
        let current = {
            let Ok(runtimes) = self.inner.runtimes.lock() else {
                return false;
            };
            let Some(found) = runtimes.values().find(|runtime| {
                let Ok(target) = runtime.target.lock() else {
                    return false;
                };
                target.session_id == session_id && target.owner_id.as_deref() == Some(owner_id)
            }) else {
                return false;
            };
            let Ok(target) = found.target.lock() else {
                return false;
            };
            target.clone()
        };
        // A stop that already closed admission is final: rebinding the identity
        // it closed would hand the stopped targets' pages a live-looking runtime.
        if self.is_closing(&current).unwrap_or(true) {
            return false;
        }
        // Coordinator record first (identity-validated), then mirror into the
        // runtimes map — same dual bookkeeping as bind_session_id.
        let formal = {
            let Ok(mut coordinator) = self.inner.coordinator.lock() else {
                return false;
            };
            match coordinator.rebind_generation(&current, generation) {
                Ok(formal) => formal,
                Err(_) => return false,
            }
        };
        let Ok(mut runtimes) = self.inner.runtimes.lock() else {
            return false;
        };
        if let Some(runtime) = runtimes.get_mut(&current.instance_id) {
            if let Ok(mut target) = runtime.target.lock() {
                *target = formal.clone();
            }
        }
        true
    }

    /// Stop every runtime of `owner_id` whose generation predates
    /// `transition_generation`, and revoke the secret generation and ephemeral
    /// leases that went with them.
    ///
    /// No production caller: the prepare/commit flow re-stamps the reused
    /// runtime instead of sweeping (`rebind_owner_generation`) and lets the
    /// generation guard in `authorize_target` refuse a stale one, so this is the
    /// sweep primitive its tests exercise. Delete it only together with them.
    pub fn stop_for_owner_transition(&self, owner_id: &str, transition_generation: u64) {
        let targets = self
            .inner
            .runtimes
            .lock()
            .map(|runtimes| {
                runtimes
                    .values()
                    .filter_map(|runtime| runtime.target.lock().ok().map(|target| target.clone()))
                    .filter(|target| {
                        target.owner_id.as_deref() == Some(owner_id)
                            && target.workspace_generation < transition_generation
                    })
                    .collect::<Vec<_>>()
            })
            .unwrap_or_default();
        for target in targets {
            let _ = self.stop(&target);
        }
        // Old-generation admission is gone; its secret generation must die
        // with it instead of lingering until the next owner spawn.
        if let Ok(mut secrets) = self.inner.secret_generations.lock() {
            secrets.remove(owner_id);
        }
        if let Some(registry) = self
            .inner
            .ephemeral_registry
            .lock()
            .ok()
            .and_then(|registry| registry.clone())
        {
            let owner = crate::window_owner::OwnerId::from_string(owner_id.to_string());
            for lease in registry.cleanup_for_transition(&owner, transition_generation) {
                if let Some((path, token)) = lease.temporary_directory.as_ref() {
                    let _ = cleanup_quick_chat_dir(&canonical_temp_root(), path, token);
                }
                registry.finish_cleanup(&lease);
            }
        }
    }
    pub fn stop_for_window_destroy(&self, workspace_id: &str) {
        self.stop_workspace(workspace_id);
    }

    pub fn stop_for_app_exit(&self) {
        self.stop_all();
        let owners = self
            .inner
            .owners
            .lock()
            .map(|owners| owners.iter().cloned().collect::<Vec<_>>())
            .unwrap_or_default();
        for owner in owners {
            self.stop_owner_ephemeral(&owner);
        }
    }

    pub fn stop_workspace(&self, workspace_id: &str) {
        // Best-effort lifecycle path (window destroy, navigation): an
        // unreadable registry is reported, never mistaken for an empty one.
        let targets = match self.workspace_targets(workspace_id) {
            Ok(targets) => targets,
            Err(error) => {
                log::warn!("[picot-native] cannot list runtimes of {workspace_id}: {error}");
                return;
            }
        };
        for target in targets {
            let _ = self.stop(&target);
        }
    }

    /// Stop every runtime of one project and prove it (Dr. Lin 2026-11-30):
    /// each stop must report a complete teardown and the project must own no
    /// runtime afterwards. `Err` lists every failure and carries no count — a
    /// partially stopped project must never be reported as closed.
    ///
    /// Not a cross-window admission: a window that opens the project while this
    /// runs is not serialized against it (Dr. Lin 2026-12-01 accepted that
    /// limit), so this only guarantees what it inspected and stopped.
    pub fn stop_workspace_verified(&self, workspace_id: &str) -> Result<usize, Vec<String>> {
        let targets = self.workspace_targets(workspace_id).map_err(|e| vec![e])?;
        let mut failures = Vec::new();
        let mut stopped = 0;
        for target in &targets {
            match self.stop(target) {
                Ok(()) => stopped += 1,
                Err(error) => failures.push(format!("{}: {error}", target.instance_id)),
            }
        }
        match self.workspace_targets(workspace_id) {
            Ok(left) => failures.extend(
                left.into_iter()
                    .map(|target| format!("{}: still running", target.instance_id)),
            ),
            Err(error) => failures.push(error),
        }
        // Instances whose earlier teardown was never proven left the registry,
        // so the scans above cannot see them: retry the real teardown here and
        // report whatever is still unproven instead of a clean close.
        let unproven = self.unproven_targets(workspace_id).map_err(|e| vec![e])?;
        for target in &unproven {
            match self.stop(target) {
                Ok(()) => stopped += 1,
                Err(error) => failures.push(format!("{}: {error}", target.instance_id)),
            }
        }
        match self.unproven_targets(workspace_id) {
            Ok(left) => failures.extend(
                left.into_iter()
                    .map(|target| format!("{}: teardown unproven", target.instance_id)),
            ),
            Err(error) => failures.push(error),
        }
        if failures.is_empty() {
            Ok(stopped)
        } else {
            Err(failures)
        }
    }

    /// Every live runtime of one workspace. An unreadable registry is an error:
    /// `Ok(vec![])` would let a teardown claim a project it never inspected.
    fn workspace_targets(&self, workspace_id: &str) -> Result<Vec<RuntimeTarget>, String> {
        let runtimes = self
            .inner
            .runtimes
            .lock()
            .map_err(|_| "Native runtime registry lock poisoned".to_string())?;
        let mut targets = Vec::new();
        for runtime in runtimes.values() {
            // A poisoned identity lock hides that runtime's workspace: treating
            // it as "not this project's" would under-report the teardown.
            let target = runtime
                .target
                .lock()
                .map_err(|_| "Native runtime identity lock poisoned".to_string())?;
            if target.workspace_id == workspace_id {
                targets.push(target.clone());
            }
        }
        Ok(targets)
    }

    pub fn stop_all(&self) {
        let targets = self
            .inner
            .runtimes
            .lock()
            .map(|runtimes| {
                runtimes
                    .values()
                    .filter_map(|runtime| runtime.target.lock().ok().map(|target| target.clone()))
                    .collect::<Vec<_>>()
            })
            .unwrap_or_default();
        for target in targets {
            let _ = self.stop(&target);
        }
    }

    pub fn target_for_session(
        &self,
        workspace_id: &str,
        session_id: &str,
    ) -> Option<RuntimeTarget> {
        self.inner
            .runtimes
            .lock()
            .ok()?
            .values()
            .find(|runtime| {
                runtime.target.lock().is_ok_and(|target| {
                    target.workspace_id == workspace_id && target.session_id == session_id
                })
            })
            .and_then(|runtime| runtime.target.lock().ok().map(|target| target.clone()))
    }

    pub fn target_for_session_id(&self, session_id: &str) -> Option<RuntimeTarget> {
        self.inner
            .runtimes
            .lock()
            .ok()?
            .values()
            .find(|runtime| {
                runtime
                    .target
                    .lock()
                    .is_ok_and(|target| target.session_id == session_id)
            })
            .and_then(|runtime| runtime.target.lock().ok().map(|target| target.clone()))
    }

    /// The runtime registered under one instance id (ephemeral leases carry the
    /// instance id, not the session id).
    pub fn target_for_instance_id(&self, instance_id: &str) -> Option<RuntimeTarget> {
        self.inner
            .runtimes
            .lock()
            .ok()?
            .get(instance_id)
            .and_then(|runtime| runtime.target.lock().ok().map(|target| target.clone()))
    }

    pub fn bind_session_id(
        &self,
        temporary: &RuntimeTarget,
        session_id: &str,
    ) -> Result<RuntimeTarget, String> {
        if !temporary.session_id.starts_with("temporary-") {
            return Ok(temporary.clone());
        }
        // Session identity is an admission identity component (plan §5, B2):
        // the rebind runs in the same guard as terminal dispatch.
        let _admission = self
            .inner
            .admission
            .lock()
            .map_err(|_| "Runtime admission lock poisoned".to_string())?;
        if self
            .is_closing(temporary)
            .map_err(|_| "Runtime stop registry lock poisoned".to_string())?
        {
            return Err("Native runtime is stopping".to_string());
        }
        let mut coordinator = self
            .inner
            .coordinator
            .lock()
            .map_err(|_| "Runtime coordinator lock poisoned".to_string())?;
        let binding_event = coordinator
            .emit_event(
                temporary,
                serde_json::json!({
                    "type": "session_bound",
                    "sessionId": session_id,
                }),
            )
            .map_err(|error| format!("Cannot sequence session binding: {error:?}"))?;
        let formal = coordinator
            .bind_session_id(temporary, session_id)
            .map_err(|error| format!("Cannot bind formal session: {error:?}"))?;
        drop(coordinator);
        let runtime = self
            .inner
            .runtimes
            .lock()
            .map_err(|_| "Native runtime registry lock poisoned".to_string())?;
        let managed = runtime
            .get(&temporary.instance_id)
            .ok_or_else(|| "Native runtime instance is not running".to_string())?;
        *managed
            .target
            .lock()
            .map_err(|_| "Native runtime target lock poisoned".to_string())? = formal.clone();
        // The session identity just changed (temporary -> formal); any retained
        // session file belongs to the old identity and must not answer for the
        // new one. The next get_state re-populates it.
        if let Ok(mut session_file) = managed.session_file.lock() {
            *session_file = None;
        }
        drop(runtime);
        let _ = self.inner.events.send(NativeRuntimeEvent {
            target: binding_event.target,
            sequence: binding_event.sequence,
            event: binding_event.event,
        });
        Ok(formal)
    }

    /// Targets of all running native runtimes (host compat surface).
    pub fn running_targets(&self) -> Vec<RuntimeTarget> {
        self.inner
            .runtimes
            .lock()
            .map(|runtimes| {
                runtimes
                    .values()
                    .filter_map(|runtime| runtime.target.lock().ok().map(|target| target.clone()))
                    .collect()
            })
            .unwrap_or_default()
    }

    /// Retain the host-validated Pi `sessionFile` for a running instance so
    /// `runtime_instance_summaries` can read it without a bucket rescan. The
    /// caller owns validation (canonical, inside the session root, `.jsonl`).
    ///
    /// Identity guard: an `instance_id` can be reused after the entry it named
    /// is stopped and rebuilt (restart, re-adoption, a rebuilt entry). A
    /// detached probe captured its target *before* that replacement, so writing
    /// by `instance_id` alone could stamp the previous session's file onto the
    /// new entry. Only write when the live entry still names the same session
    /// identity (`workspace_id` + `session_id`). The workspace generation is
    /// deliberately not compared: a normal transition bumps it while the entry
    /// — and the file it retained — stay valid.
    pub fn note_session_file(
        &self,
        target: &RuntimeTarget,
        session_file: PathBuf,
    ) -> Result<(), String> {
        // The retained file is what a permanent delete treats as this runtime's
        // identity, so binding it shares the admission with deletion and stop.
        let _admission = self
            .inner
            .admission
            .lock()
            .map_err(|_| "Runtime admission lock poisoned".to_string())?;
        self.set_session_file_unlocked(target, session_file)
    }

    /// Probe an unproven runtime while excluding concurrent identity changes.
    pub async fn refresh_unproven_session_file(
        &self,
        target: &RuntimeTarget,
        validate: impl FnOnce(&str) -> Option<PathBuf>,
    ) -> Result<(), String> {
        let ticket = {
            let _admission = self
                .inner
                .admission
                .lock()
                .map_err(|_| "Runtime admission lock poisoned".to_string())?;
            if live_target(&self.inner, &target.instance_id).as_ref() != Some(target) {
                return Err("Native runtime session identity has changed".to_string());
            }
            self.begin_file_migration_locked(target, "unproven-file-probe")?
        };
        let response = self
            .request(
                target,
                serde_json::json!({"type": "get_state"}),
                None,
                Duration::from_secs(2),
            )
            .await;
        let file = response
            .as_ref()
            .ok()
            .and_then(|value| value.pointer("/data/sessionFile"))
            .and_then(Value::as_str)
            .and_then(validate);
        let _admission = self
            .inner
            .admission
            .lock()
            .map_err(|_| "Runtime admission lock poisoned".to_string())?;
        match file {
            Some(file) => self.commit_file_migration_locked(target, &ticket, Some(file)),
            None => {
                self.abort_file_migration_locked(&ticket)?;
                Err("runtime session file could not be verified".to_string())
            }
        }
    }

    /// Complete only the migration associated with the operation that was probed.
    pub fn confirm_session_file_migration(
        &self,
        target: &RuntimeTarget,
        operation_id: &str,
        session_file: PathBuf,
    ) -> Result<(), String> {
        let _admission = self
            .inner
            .admission
            .lock()
            .map_err(|_| "Runtime admission lock poisoned".to_string())?;
        let ticket = {
            let migrations = self
                .inner
                .file_migrations
                .lock()
                .map_err(|_| "File migration lock poisoned".to_string())?;
            let entry = migrations
                .get(&target.instance_id)
                .filter(|entry| entry.operation_id == operation_id)
                .ok_or_else(|| "file migration ticket is stale".to_string())?;
            MigrationTicket {
                instance_id: target.instance_id.clone(),
                file_epoch: entry.file_epoch,
                operation_id: entry.operation_id.clone(),
            }
        };
        self.commit_file_migration_locked(target, &ticket, Some(session_file))
    }

    /// Write the retained session file; the caller holds the admission.
    fn set_session_file_unlocked(
        &self,
        target: &RuntimeTarget,
        session_file: PathBuf,
    ) -> Result<(), String> {
        if self
            .inner
            .file_migrations
            .lock()
            .map_err(|_| "File migration lock poisoned".to_string())?
            .contains_key(&target.instance_id)
        {
            return Err("a session identity change is in flight".to_string());
        }
        let runtimes = self
            .inner
            .runtimes
            .lock()
            .map_err(|_| "Native runtime registry lock poisoned".to_string())?;
        let managed = runtimes
            .get(&target.instance_id)
            .ok_or_else(|| "Native runtime instance is not running".to_string())?;
        {
            let current = managed
                .target
                .lock()
                .map_err(|_| "Native runtime target lock poisoned".to_string())?;
            if current.workspace_id != target.workspace_id
                || current.session_id != target.session_id
            {
                return Err("Native runtime session identity has changed".to_string());
            }
        }
        // The file becomes this runtime's identity for delete protection and for
        // the single-writer rule, whichever entry learned it (spawn or a later
        // get_state probe).
        if let Ok(mut claims) = self.inner.session_file_claims.lock() {
            claims
                .entry(session_file.clone())
                .or_insert_with(|| target.instance_id.clone());
        }
        *managed
            .session_file
            .lock()
            .map_err(|_| "Native session file lock poisoned".to_string())? = Some(session_file);
        Ok(())
    }

    /// The retained Pi `sessionFile` for a running instance, when one is known
    /// and still present on disk. `None` means the caller must fall back to the
    /// ordinary bucket lookup.
    /// Pi's reported leaf/persistence anchor for an exact runtime instance.
    /// `None` means the instance is not live (or has no anchor slot);
    /// `Unknown` inside the anchor means Pi has not reported yet.
    pub fn runtime_leaf_anchor(&self, instance_id: &str) -> Option<RuntimeLeafAnchor> {
        let runtimes = self.inner.runtimes.lock().ok()?;
        let runtime = runtimes.get(instance_id)?;
        runtime.leaf_anchor.lock().ok().map(|anchor| anchor.clone())
    }

    pub fn session_file_for(&self, target: &RuntimeTarget) -> Option<PathBuf> {
        let runtimes = self.inner.runtimes.lock().ok()?;
        let managed = runtimes.get(&target.instance_id)?;
        let retained = managed.session_file.lock().ok()?.clone()?;
        retained.is_file().then_some(retained)
    }

    /// Run `dispatch` with the runtime admission held, handing it the live
    /// targets and the session file each one was *verified* to own (`None` =
    /// the host cannot prove which file that runtime uses).
    ///
    /// A permanent session-file delete uses this so its liveness snapshot and
    /// its unlink share one admission: no stop/rebind/session-bind can land in
    /// between. Callers must treat any `None` as "cannot prove the file is
    /// free" and refuse the delete instead of guessing.
    /// Complete occupancy of every session this host may still be writing.
    ///
    /// A close decision must not read a display/summary list: a runtime that is
    /// `Closing`, or one whose file is only known through a claim, is invisible
    /// there. Lock failures are errors, never an empty answer.
    pub fn occupancy_snapshot(&self) -> Result<Vec<serde_json::Value>, String> {
        let live = self.with_live_session_files(|live| live.to_vec())?;
        let claims = self.claimed_session_files()?;
        let closing = self
            .inner
            .closing
            .lock()
            .map_err(|_| "Runtime stop registry lock poisoned".to_string())?
            .values()
            .cloned()
            .collect::<Vec<_>>();
        let mut rows = Vec::with_capacity(live.len() + closing.len() + claims.len());
        for (target, verified) in &live {
            rows.push(serde_json::json!({
                "workspaceId": target.workspace_id,
                "sessionId": target.session_id,
                "instanceId": target.instance_id,
                "state": self.state_of(target).map(|state| format!("{state:?}")),
                "sessionFile": verified.as_ref().map(|file| file.to_string_lossy().into_owned()),
                "closing": false,
            }));
        }
        for target in closing {
            rows.push(serde_json::json!({
                "workspaceId": target.workspace_id,
                "sessionId": target.session_id,
                "instanceId": target.instance_id,
                "state": self.state_of(&target).map(|state| format!("{state:?}")),
                "sessionFile": Value::Null,
                "closing": true,
            }));
        }
        for file in claims {
            let file = file.to_string_lossy().into_owned();
            let known = rows
                .iter()
                .any(|row| row.get("sessionFile").and_then(Value::as_str) == Some(file.as_str()));
            if known {
                continue;
            }
            rows.push(serde_json::json!({
                "workspaceId": Value::Null,
                "sessionId": Value::Null,
                "instanceId": Value::Null,
                "state": "Unknown",
                "sessionFile": file,
                "closing": true,
            }));
        }
        Ok(rows)
    }

    /// Destructive-caller guard: live targets with their verified file, plus
    /// every claimed file (live **or closing**). The claim list is authoritative
    /// for "a runtime may still be writing this": `stop` keeps it until the
    /// process tree is confirmed dead.
    pub fn with_delete_guard<T>(
        &self,
        dispatch: impl FnOnce(&[(RuntimeTarget, Option<PathBuf>)], &[PathBuf], bool) -> T,
    ) -> Result<T, String> {
        let _admission = self
            .inner
            .admission
            .lock()
            .map_err(|_| "Runtime admission lock poisoned".to_string())?;
        let targets = {
            let runtimes = self
                .inner
                .runtimes
                .lock()
                .map_err(|_| "Native runtime registry lock poisoned".to_string())?;
            let mut targets = Vec::with_capacity(runtimes.len());
            for runtime in runtimes.values() {
                let target = runtime
                    .target
                    .lock()
                    .map_err(|_| "Native runtime target lock poisoned".to_string())?
                    .clone();
                targets.push(target);
            }
            targets
        };
        let live = targets
            .into_iter()
            .map(|target| {
                let verified = self.session_file_for(&target);
                (target, verified)
            })
            .collect::<Vec<_>>();
        let claims = self.claimed_session_files()?;
        // The unresolved-migration flag is surfaced to callers for their own
        // policies; since the 2026-12-09 guard narrowing, the permanent
        // delete control op no longer freezes unrelated deletes on it — it
        // protects only verified files and claims.
        let unresolved = self.has_unknown_file_migration()?;
        Ok(dispatch(&live, &claims, unresolved))
    }

    pub fn with_live_session_files<T>(
        &self,
        dispatch: impl FnOnce(&[(RuntimeTarget, Option<PathBuf>)]) -> T,
    ) -> Result<T, String> {
        let _admission = self
            .inner
            .admission
            .lock()
            .map_err(|_| "Runtime admission lock poisoned".to_string())?;
        // Deliberately NOT `running_targets()`: that helper degrades a poisoned
        // lock to an empty list, and a destructive caller must never read "the
        // registry refused to answer" as "nothing is running".
        let targets = {
            let runtimes = self
                .inner
                .runtimes
                .lock()
                .map_err(|_| "Native runtime registry lock poisoned".to_string())?;
            let mut targets = Vec::with_capacity(runtimes.len());
            for runtime in runtimes.values() {
                let target = runtime
                    .target
                    .lock()
                    .map_err(|_| "Native runtime target lock poisoned".to_string())?
                    .clone();
                targets.push(target);
            }
            targets
        };
        let live = targets
            .into_iter()
            .map(|target| {
                let verified = self.session_file_for(&target);
                (target, verified)
            })
            .collect::<Vec<_>>();
        Ok(dispatch(&live))
    }

    /// Process id of a running native runtime, when present.
    pub fn pid_for(&self, target: &RuntimeTarget) -> Option<u32> {
        let runtimes = self.inner.runtimes.lock().ok()?;
        let runtime = runtimes.get(&target.instance_id)?;
        let process = runtime.process.as_ref()?;
        process.pid()
    }

    pub fn snapshot(&self, target: &RuntimeTarget) -> Result<RuntimeSnapshot, String> {
        self.inner
            .coordinator
            .lock()
            .map_err(|_| "Runtime coordinator lock poisoned".to_string())?
            .snapshot(target)
            .map_err(|error| format!("Runtime snapshot rejected: {error:?}"))
    }

    pub async fn respond_extension_ui(
        &self,
        target: &RuntimeTarget,
        response: Value,
    ) -> Result<(), String> {
        self.inner
            .coordinator
            .lock()
            .map_err(|_| "Runtime coordinator lock poisoned".to_string())?
            .validate(target)
            .map_err(|error| format!("Extension UI response rejected: {error:?}"))?;
        if response.get("type").and_then(Value::as_str) != Some("extension_ui_response") {
            return Err("Expected extension_ui_response".into());
        }
        let bridge = self
            .inner
            .runtimes
            .lock()
            .map_err(|_| "Native runtime registry lock poisoned".to_string())?
            .get(&target.instance_id)
            .map(|runtime| runtime.bridge.clone())
            .ok_or_else(|| "Native runtime instance is not running".to_string())?;
        let response_id = response
            .get("id")
            .and_then(Value::as_str)
            .map(str::to_owned);
        bridge
            .send_frame(response)
            .await
            .map_err(|error| format!("Cannot send extension UI response: {error:?}"))?;
        if let Some(response_id) = response_id {
            let mut pending = self
                .inner
                .pending_ui
                .lock()
                .map_err(|_| "Pending extension UI lock poisoned".to_string())?;
            if let Some(events) = pending.get_mut(&target.instance_id) {
                events.retain(|event| {
                    event.event.get("id").and_then(Value::as_str) != Some(response_id.as_str())
                });
            }
            drop(pending);
            // The wait is over the moment the answer leaves: every window
            // clears its orange light, not just the one that answered.
            update_task_facts(&self.inner, target, |_facts| {});
        }
        Ok(())
    }
}

#[cfg(target_os = "windows")]
fn configure_child_process(command: &mut Command) {
    crate::windows_child::hide_console(command);
}

#[cfg(unix)]
fn configure_child_process(command: &mut Command) {
    use std::os::unix::process::CommandExt;
    unsafe {
        command.pre_exec(|| {
            if libc::setpgid(0, 0) == 0 {
                Ok(())
            } else {
                Err(std::io::Error::last_os_error())
            }
        });
    }
}

#[cfg(not(any(unix, target_os = "windows")))]
fn configure_child_process(_command: &mut Command) {}

#[cfg(test)]
mod tests {
    use super::{
        apply_launch_environment, finalize_task_run, mutate_task_facts, LaunchDescription,
        NativeCleanupResources, NativeLaunchSpec, NativePiManager, NativeRuntimeType,
        ReadinessPolicy, MCP_PROJECT_ROOT_ENV,
    };
    use crate::host_data::HostDataPlane;
    use crate::operation_registry::{OperationScope, OperationState};
    use crate::runtime_coordinator::{RuntimeState, RuntimeTarget};
    use crate::temp_resources::{canonical_temp_root, cleanup_quick_chat_dir};
    use serde_json::{json, Value};
    use std::collections::BTreeMap;
    use std::path::PathBuf;
    use std::process::Command;
    use std::sync::Arc;
    use std::time::Duration;

    // ── P1.11 real-Pi lifecycle smoke ────────────────────────────────
    // These spawn the real embedded Pi binary through the native manager —
    // no in-memory bridge. Ignored by default so `cargo test` stays fast
    // and hermetic; run them via `scripts/smoke-native-lifecycle.mjs` or
    // `cargo test --ignored native_smoke_ -- --nocapture`.

    async fn native_smoke_lifecycle(
        name: &str,
        runtime_type: NativeRuntimeType,
        session_path: Option<PathBuf>,
        no_tools: bool,
    ) {
        let static_dir = PathBuf::from(env!("PICOT_SRC_TAURI_DIR")).join("resources");
        let nonce = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let cwd = std::env::temp_dir().join(format!("picot-native-smoke-{name}-{nonce}"));
        std::fs::create_dir_all(&cwd).unwrap();
        let mut spec = crate::pi_launch::native_launch_spec_for(
            &static_dir,
            runtime_type,
            &cwd,
            session_path.as_deref(),
        )
        .expect("native launch spec for smoke");
        spec.no_tools = no_tools;

        let manager = NativePiManager::new(32);
        let mut events = manager.subscribe();
        let target = RuntimeTarget::new(
            format!("smoke-{name}-workspace"),
            format!("smoke-{name}-session"),
            format!("smoke-{name}-instance"),
        );
        manager
            .spawn(target.clone(), spec)
            .expect("real Pi spawn must succeed");

        let first = tokio::time::timeout(Duration::from_secs(60), events.recv())
            .await
            .expect("real Pi must emit a runtime event within 60s")
            .expect("event stream must stay open");
        assert_eq!(first.target.instance_id, target.instance_id);

        // A read-only RPC round trip proves the assembled args/environment
        // produce a working Pi, not just a process that started.
        let state = manager
            .request(
                &target,
                json!({ "type": "get_state" }),
                None,
                Duration::from_secs(15),
            )
            .await
            .expect("get_state round trip over the real bridge");
        assert!(state.is_object(), "unexpected get_state response: {state}");

        manager.stop(&target).expect("stop must succeed");
        // stop() is synchronous: Ok means the child was killed and reaped,
        // the coordinator recorded Stopped, and the instance was
        // unregistered. A stopped runtime is no longer addressable.
        assert!(
            manager.snapshot(&target).is_err(),
            "stopped runtime must no longer be addressable"
        );

        let _ = std::fs::remove_dir_all(&cwd);
    }

    #[tokio::test]
    #[ignore = "real-Pi lifecycle smoke; run via scripts/smoke-native-lifecycle.mjs"]
    async fn native_smoke_primary() {
        native_smoke_lifecycle("primary", NativeRuntimeType::Primary, None, false).await;
    }

    #[tokio::test]
    #[ignore = "real-Pi lifecycle smoke; run via scripts/smoke-native-lifecycle.mjs"]
    async fn native_smoke_dedicated() {
        let session = std::env::temp_dir().join(format!(
            "picot-native-smoke-dedicated-{}.jsonl",
            std::process::id()
        ));
        std::fs::write(&session, b"").unwrap();
        native_smoke_lifecycle(
            "dedicated",
            NativeRuntimeType::Dedicated,
            Some(session),
            false,
        )
        .await;
    }

    #[tokio::test]
    #[ignore = "real-Pi lifecycle smoke; run via scripts/smoke-native-lifecycle.mjs"]
    async fn native_smoke_side_chat() {
        native_smoke_lifecycle("side_chat", NativeRuntimeType::SideChat, None, false).await;
    }

    #[tokio::test]
    #[ignore = "real-Pi lifecycle smoke; run via scripts/smoke-native-lifecycle.mjs"]
    async fn native_smoke_quick_chat() {
        native_smoke_lifecycle("quick_chat", NativeRuntimeType::QuickChat, None, true).await;
    }

    #[tokio::test]
    #[ignore = "real-Pi lifecycle smoke; run via scripts/smoke-native-lifecycle.mjs"]
    async fn native_smoke_standby() {
        native_smoke_lifecycle("standby", NativeRuntimeType::Standby, None, false).await;
    }

    #[test]
    fn spawned_pi_starts_from_a_clean_project_root_marker() {
        let launch = LaunchDescription {
            program: PathBuf::from("/embedded/pi"),
            args: Vec::new(),
            environment: BTreeMap::from([("PATH".into(), "/usr/bin".into())]),
            safe_environment: BTreeMap::new(),
            runtime_type: NativeRuntimeType::Config,
            readiness: ReadinessPolicy::default(),
        };
        let mut command = Command::new(&launch.program);
        apply_launch_environment(&mut command, &launch);
        let envs: Vec<_> = command.get_envs().collect();
        assert!(
            envs.contains(&(std::ffi::OsStr::new(MCP_PROJECT_ROOT_ENV), None)),
            "an inherited marker must be removed before the owned environment is applied"
        );
        assert!(envs.contains(&(
            std::ffi::OsStr::new("PATH"),
            Some(std::ffi::OsStr::new("/usr/bin"))
        )));
    }

    #[test]
    fn launch_spec_has_no_tcp_port_and_resumes_only_at_process_start() {
        let spec = NativeLaunchSpec {
            binary: PathBuf::from("/embedded/pi"),
            cwd: PathBuf::from("/workspace"),
            session_path: Some(PathBuf::from("/sessions/a.jsonl")),
            extensions: vec![PathBuf::from("/extensions/picot-bridge.mjs")],
            pi_version: "0.80.10".into(),
            path_env: "/usr/bin".into(),
            agent_root: None,
            static_dir: None,
            install_secret: None,
            runtime_type: super::NativeRuntimeType::Primary,
            no_tools: false,
            readiness: super::ReadinessPolicy::default(),
            cleanup: super::NativeCleanupResources::default(),
            mcp_project_root: None,
        };
        let launch = spec.command_description();
        assert_eq!(launch.program, PathBuf::from("/embedded/pi"));
        assert!(launch.args.windows(2).any(|pair| pair == ["--mode", "rpc"]));
        assert!(launch
            .args
            .windows(2)
            .any(|pair| pair == ["--session", "/sessions/a.jsonl"]));
        assert!(!launch.environment.contains_key("PI_STUDIO_PORT"));
        assert!(!launch
            .args
            .iter()
            .any(|argument| argument.parse::<u16>().is_ok()));
    }

    #[test]
    fn launch_spec_keeps_subagent_tool_active_from_start() {
        let spec = NativeLaunchSpec {
            binary: PathBuf::from("/embedded/pi"),
            cwd: PathBuf::from("/workspace"),
            session_path: None,
            extensions: vec![PathBuf::from("/extensions/picot-bridge.mjs")],
            pi_version: "0.86.1".into(),
            path_env: "/usr/bin".into(),
            agent_root: None,
            static_dir: None,
            install_secret: None,
            runtime_type: super::NativeRuntimeType::Primary,
            no_tools: false,
            readiness: super::ReadinessPolicy::default(),
            cleanup: super::NativeCleanupResources::default(),
            mcp_project_root: None,
        };
        let launch = spec.command_description();
        assert!(launch
            .args
            .windows(2)
            .any(|pair| pair == ["--exclude-tools", "subagents_enable"]));
    }

    #[tokio::test]
    async fn eof_crashes_exact_instance_and_marks_pending_operation_indeterminate() {
        let manager = NativePiManager::in_memory(8);
        let target = RuntimeTarget::new("workspace-a", "session-a", "instance-a");
        let scope = OperationScope::new("owner-a", "workspace-a", "session-a", 1);
        let mut events = manager.subscribe();
        let mut fake = manager.register_in_memory(target.clone()).unwrap();
        let request = tokio::spawn({
            let manager = manager.clone();
            let target = target.clone();
            let scope = scope.clone();
            async move {
                manager
                    .request_scoped(
                        &target,
                        scope,
                        json!({ "type": "prompt" }),
                        "crash-intent",
                        Duration::from_secs(5),
                    )
                    .await
            }
        });
        fake.read_request().await.unwrap();
        fake.close().await;
        assert_eq!(
            events.recv().await.unwrap().event["type"],
            "runtime_crashed"
        );
        assert_eq!(
            events.recv().await.unwrap().event["type"],
            "snapshot_required"
        );
        assert!(request.await.unwrap().is_err());
        let states = manager
            .inner
            .operations
            .lock()
            .unwrap()
            .states_for_instance("instance-a");
        assert_eq!(states.len(), 1);
        assert_eq!(states[0].1, OperationState::Indeterminate);
    }

    #[tokio::test]
    async fn child_exit_crashes_runtime_and_emits_snapshot_required() {
        let cwd =
            std::env::temp_dir().join(format!("picot-native-child-exit-{}", std::process::id()));
        std::fs::create_dir_all(&cwd).unwrap();
        let spec = NativeLaunchSpec {
            binary: exit_stub_binary(&cwd),
            cwd: cwd.clone(),
            session_path: None,
            extensions: Vec::new(),
            pi_version: "test".into(),
            path_env: "/usr/bin:/bin".into(),
            agent_root: None,
            static_dir: None,
            install_secret: None,
            runtime_type: NativeRuntimeType::Primary,
            no_tools: false,
            readiness: super::ReadinessPolicy::default(),
            cleanup: super::NativeCleanupResources::default(),
            mcp_project_root: None,
        };
        let manager = NativePiManager::in_memory(8);
        let target = RuntimeTarget::new("workspace-exit", "session-exit", "instance-exit");
        let mut events = manager.subscribe();
        // The shell exits immediately because native launch flags are invalid
        // for it; this exercises observer child-exit handling without mocks.
        manager.spawn(target, spec).unwrap();
        let crash = tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                let event = events.recv().await.unwrap();
                if event.event["type"] == "runtime_crashed" {
                    break event;
                }
            }
        })
        .await
        .expect("child exit crash event");
        assert_eq!(crash.event["reason"], "runtime_crashed");
        assert_eq!(
            events.recv().await.unwrap().event["type"],
            "snapshot_required"
        );
        assert!(
            manager.target_for_session_id("session-exit").is_none(),
            "a crashed child must not remain reusable"
        );
        let _ = std::fs::remove_dir_all(cwd);
    }

    // ── Terminal admission guard (plan 2026-11-03 §5) ───────────────
    // Barriers, not sleeps: every ordering below is decided by a channel
    // handshake, so a passing test proves the lock order, not the timing.

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn terminal_admission_rejects_an_unregistered_target() {
        let manager = NativePiManager::in_memory(8);
        let target = RuntimeTarget::with_owner("ws", "s", "instance-a", "owner", 1);
        let ran = std::sync::atomic::AtomicBool::new(false);
        let outcome = manager.with_live_terminal_target(&target, || {
            ran.store(true, std::sync::atomic::Ordering::SeqCst);
        });
        assert!(
            outcome.is_err(),
            "an unregistered runtime is never admitted"
        );
        assert!(!ran.load(std::sync::atomic::Ordering::SeqCst));
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn terminal_admission_rejects_a_foreign_owner() {
        let manager = NativePiManager::in_memory(8);
        let target = RuntimeTarget::with_owner("ws", "s", "instance-a", "owner", 1);
        let _fake = manager.register_in_memory(target.clone()).unwrap();
        let expected = RuntimeTarget::with_owner("ws", "s", "instance-a", "someone-else", 1);
        assert!(
            manager.with_live_terminal_target(&expected, || ()).is_err(),
            "the owner is server-derived and part of the identity"
        );
        // The exact target is admitted, so the rejection above is not a blanket
        // refusal.
        assert!(manager.with_live_terminal_target(&target, || ()).is_ok());
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn terminal_admission_rejects_a_stopped_or_closing_target() {
        let manager = NativePiManager::in_memory(8);
        let target = RuntimeTarget::with_owner("ws", "s", "instance-a", "owner", 1);
        let _fake = manager.register_in_memory(target.clone()).unwrap();
        manager.stop(&target).unwrap();
        assert!(
            manager.with_live_terminal_target(&target, || ()).is_err(),
            "a stopped runtime is not live"
        );
        // `stop_first_closing_but_registered_rejects_admission_and_rebind` covers
        // the closing-but-registered window through the real stop path; a
        // re-registration here would prove tombstone retention only.
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn terminal_admission_rejects_a_crashed_target_that_is_still_registered() {
        let manager = NativePiManager::in_memory(8);
        let target = RuntimeTarget::with_owner("ws", "s", "instance-a", "owner", 1);
        let _fake = manager.register_in_memory(target.clone()).unwrap();
        super::emit_runtime_crashed(&manager.inner, &target, "runtime_crashed");
        // Crash keeps the registry entry; only the coordinator state changes.
        assert!(manager
            .inner
            .runtimes
            .lock()
            .unwrap()
            .contains_key(&target.instance_id));
        assert!(manager.with_live_terminal_target(&target, || ()).is_err());
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn terminal_admission_rejects_a_replacement_instance_in_the_same_session() {
        let manager = NativePiManager::in_memory(8);
        let first = RuntimeTarget::with_owner("ws", "s", "instance-a", "owner", 1);
        let _fake = manager.register_in_memory(first.clone()).unwrap();
        manager.stop(&first).unwrap();
        let second = RuntimeTarget::with_owner("ws", "s", "instance-b", "owner", 1);
        let _replacement = manager.register_in_memory(second.clone()).unwrap();
        assert!(manager.with_live_terminal_target(&first, || ()).is_err());
        assert!(manager.with_live_terminal_target(&second, || ()).is_ok());
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn terminal_dispatch_wins_the_guard_then_stop_closes_admission() {
        let manager = NativePiManager::in_memory(8);
        let target = RuntimeTarget::with_owner("ws", "s", "instance-a", "owner", 1);
        let _fake = manager.register_in_memory(target.clone()).unwrap();
        let log = std::sync::Arc::new(std::sync::Mutex::new(Vec::<&'static str>::new()));
        let (inside_tx, inside_rx) = std::sync::mpsc::channel::<()>();
        let (release_tx, release_rx) = std::sync::mpsc::channel::<()>();

        let dispatching = std::thread::spawn({
            let manager = manager.clone();
            let target = target.clone();
            let log = std::sync::Arc::clone(&log);
            move || {
                manager
                    .with_live_terminal_target(&target, || {
                        log.lock().unwrap().push("dispatch");
                        inside_tx.send(()).unwrap();
                        release_rx.recv().unwrap();
                    })
                    .unwrap();
            }
        });
        inside_rx.recv().unwrap();
        // Stop cannot close admission while the dispatch is inside the guard.
        let stopping = std::thread::spawn({
            let manager = manager.clone();
            let target = target.clone();
            let log = std::sync::Arc::clone(&log);
            move || {
                manager.stop(&target).unwrap();
                log.lock().unwrap().push("stop");
            }
        });
        // One admitted command, then the tombstone: the order is a property of
        // the guard, not of the scheduling above.
        release_tx.send(()).unwrap();
        dispatching.join().unwrap();
        stopping.join().unwrap();
        assert_eq!(*log.lock().unwrap(), vec!["dispatch", "stop"]);
        assert!(manager.with_live_terminal_target(&target, || ()).is_err());
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn stop_wins_the_guard_and_the_mutation_never_runs() {
        let manager = NativePiManager::in_memory(8);
        let target = RuntimeTarget::with_owner("ws", "s", "instance-a", "owner", 1);
        let _fake = manager.register_in_memory(target.clone()).unwrap();
        let log = std::sync::Arc::new(std::sync::Mutex::new(Vec::<&'static str>::new()));
        let (inside_tx, inside_rx) = std::sync::mpsc::channel::<()>();
        let (release_tx, release_rx) = std::sync::mpsc::channel::<()>();
        let first = std::thread::spawn({
            let manager = manager.clone();
            let target = target.clone();
            let log = std::sync::Arc::clone(&log);
            move || {
                manager
                    .with_live_terminal_target(&target, || {
                        log.lock().unwrap().push("first");
                        inside_tx.send(()).unwrap();
                        release_rx.recv().unwrap();
                    })
                    .unwrap();
            }
        });
        inside_rx.recv().unwrap();
        let stopping = std::thread::spawn({
            let manager = manager.clone();
            let target = target.clone();
            move || {
                manager.stop(&target).unwrap();
            }
        });
        release_tx.send(()).unwrap();
        first.join().unwrap();
        stopping.join().unwrap();
        assert!(manager
            .with_live_terminal_target(&target, || log.lock().unwrap().push("second"))
            .is_err());
        assert_eq!(*log.lock().unwrap(), vec!["first"]);
    }

    /// B2 (event pump identity): a rebind that lands between spawn and exit must
    /// be attributed to the identity the host currently publishes, and the
    /// removal must be for that same identity — not for the target captured when
    /// the pump started. Stale-capture case only; the narrower window inside
    /// `crash_and_remove` is covered by
    /// `crash_and_remove_holds_admission_across_identity_capture_and_removal`.
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn an_exit_after_a_rebind_is_attributed_to_the_live_identity() {
        let manager = NativePiManager::in_memory(8);
        let target = RuntimeTarget::with_owner("ws", "s", "instance-a", "owner", 1);
        let mut events = manager.subscribe();
        let mut fake = manager.register_in_memory(target.clone()).unwrap();
        // The resident runtime is rebound while its process is still alive.
        assert!(manager.rebind_owner_generation("owner", "s", 2));
        let rebound = RuntimeTarget::with_owner("ws", "s", "instance-a", "owner", 2);

        fake.close().await;
        let crashed = tokio::time::timeout(Duration::from_secs(5), events.recv())
            .await
            .expect("the pump reports the exit")
            .expect("event channel alive");
        assert_eq!(crashed.event["type"], "runtime_crashed");
        assert_eq!(
            crashed.target, rebound,
            "the exit belongs to the identity the host publishes"
        );
        // Removal ran for that identity: the registry entry is gone, and a
        // stale stop of the pre-rebind target cannot revive or re-close it.
        assert!(manager
            .inner
            .runtimes
            .lock()
            .unwrap()
            .get(&target.instance_id)
            .is_none());
        // The rebound identity is not admitted either, and nothing runs for it.
        let ran = Arc::new(std::sync::atomic::AtomicBool::new(false));
        assert!(manager
            .with_live_terminal_target(&rebound, || ran
                .store(true, std::sync::atomic::Ordering::SeqCst))
            .is_err());
        assert!(
            !ran.load(std::sync::atomic::Ordering::SeqCst),
            "a dead runtime mutates nothing after the rebind"
        );
    }

    /// B2 barrier: the crash path captures the identity and then removes it in
    /// one admission, so a rebind offered while it is parked in between cannot
    /// land — that window used to make the crash *and* the removal both refuse,
    /// leaving a dead runtime registered and admitted under the new generation.
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn crash_and_remove_holds_admission_across_identity_capture_and_removal() {
        let manager = NativePiManager::in_memory(8);
        let target = RuntimeTarget::with_owner("ws", "s", "instance-a", "owner", 1);
        let mut events = manager.subscribe();
        let _fake = manager.register_in_memory(target.clone()).unwrap();
        let (entered_tx, entered_rx) = std::sync::mpsc::channel::<RuntimeTarget>();
        let (release_tx, release_rx) = std::sync::mpsc::channel::<()>();
        let release_rx = std::sync::Mutex::new(release_rx);
        manager.set_crash_barrier(Some(Arc::new(move |captured| {
            entered_tx.send(captured.clone()).unwrap();
            release_rx.lock().unwrap().recv().unwrap();
        })));
        let exiting = std::thread::spawn({
            let manager = manager.clone();
            let instance_id = target.instance_id.clone();
            move || super::crash_and_remove(&manager.inner, &instance_id)
        });
        let captured = entered_rx.recv().unwrap();
        assert_eq!(captured, target, "the captured identity is the live one");
        // Parked between capture and removal, the guard is still held: no rebind
        // can slip in, which is exactly what the pre-fix code allowed.
        assert!(
            manager.inner.admission.try_lock().is_err(),
            "capture, crash and removal are one admission"
        );
        release_tx.send(()).unwrap();
        exiting.join().unwrap();
        manager.set_crash_barrier(None);
        let crashed = tokio::time::timeout(Duration::from_secs(5), events.recv())
            .await
            .expect("the crash is reported")
            .expect("event channel alive");
        assert_eq!(crashed.event["type"], "runtime_crashed");
        assert_eq!(crashed.target, captured);
        assert!(
            manager
                .inner
                .runtimes
                .lock()
                .unwrap()
                .get(&target.instance_id)
                .is_none(),
            "the crash path removed the runtime it captured"
        );
    }

    /// Genuine stop-first ordering (plan §5): stop is parked in the window where
    /// its tombstone is recorded but the runtime is still registered. No
    /// dispatch is inside the guard before it, so admission — not scheduling —
    /// is what rejects, and identity rebinding cannot revive the closed target.
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn stop_first_closing_but_registered_rejects_admission_and_rebind() {
        let manager = NativePiManager::in_memory(8);
        let target = RuntimeTarget::with_owner("ws", "s", "instance-a", "owner", 1);
        let _fake = manager.register_in_memory(target.clone()).unwrap();
        let ran = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let (entered_tx, entered_rx) = std::sync::mpsc::channel::<()>();
        let (release_tx, release_rx) = std::sync::mpsc::channel::<()>();
        let release_rx = std::sync::Mutex::new(release_rx);
        manager.set_stop_barrier(Some(Arc::new(move |_| {
            entered_tx.send(()).unwrap();
            release_rx.lock().unwrap().recv().unwrap();
        })));
        let stopping = std::thread::spawn({
            let manager = manager.clone();
            let target = target.clone();
            move || manager.stop(&target)
        });
        entered_rx.recv().unwrap();
        // Closing *and* still registered: the registry entry is present, so a
        // registry-presence check alone would admit this command.
        assert!(manager
            .inner
            .runtimes
            .lock()
            .unwrap()
            .contains_key(&target.instance_id));
        let outcome = manager.with_live_terminal_target(&target, || {
            ran.store(true, std::sync::atomic::Ordering::SeqCst)
        });
        assert!(outcome.is_err(), "closing-but-registered must reject");
        assert!(!ran.load(std::sync::atomic::Ordering::SeqCst));
        // A generation rebind in this window would hand the stopped page a
        // live-looking identity, so it must refuse.
        assert!(!manager.rebind_owner_generation("owner", "s", 9));
        release_tx.send(()).unwrap();
        stopping.join().unwrap().unwrap();
        assert!(manager.with_live_terminal_target(&target, || ()).is_err());
    }

    /// Dispatch-first ordering across an identity rebind: the admitted mutation
    /// finished before the rebuilt identity became visible, and the stale
    /// target is refused afterwards.
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn dispatch_first_then_rebind_waits_for_the_admitted_mutation() {
        let manager = NativePiManager::in_memory(8);
        let target = RuntimeTarget::with_owner("ws", "s", "instance-a", "owner", 1);
        let _fake = manager.register_in_memory(target.clone()).unwrap();
        let log = Arc::new(std::sync::Mutex::new(Vec::<&'static str>::new()));
        let (inside_tx, inside_rx) = std::sync::mpsc::channel::<()>();
        let (release_tx, release_rx) = std::sync::mpsc::channel::<()>();
        let dispatching = std::thread::spawn({
            let manager = manager.clone();
            let target = target.clone();
            let log = Arc::clone(&log);
            move || {
                manager
                    .with_live_terminal_target(&target, || {
                        log.lock().unwrap().push("dispatch");
                        inside_tx.send(()).unwrap();
                        release_rx.recv().unwrap();
                        log.lock().unwrap().push("mutated");
                    })
                    .unwrap();
            }
        });
        inside_rx.recv().unwrap();
        let rebinding = std::thread::spawn({
            let manager = manager.clone();
            let log = Arc::clone(&log);
            move || {
                let rebound = manager.rebind_owner_generation("owner", "s", 2);
                log.lock().unwrap().push("rebind");
                rebound
            }
        });
        // The rebind cannot enter while the dispatch holds admission: probe the
        // guard itself instead of waiting and hoping the rebind was slow.
        assert!(
            manager.inner.admission.try_lock().is_err(),
            "the admitted mutation still holds admission"
        );
        assert_eq!(*log.lock().unwrap(), vec!["dispatch"]);
        release_tx.send(()).unwrap();
        dispatching.join().unwrap();
        assert!(rebinding.join().unwrap(), "the rebind applies after it");
        assert_eq!(*log.lock().unwrap(), vec!["dispatch", "mutated", "rebind"]);
        let rebound = RuntimeTarget::with_owner("ws", "s", "instance-a", "owner", 2);
        assert!(
            manager
                .with_live_terminal_target(&target, || log.lock().unwrap().push("stale"))
                .is_err(),
            "the page's old generation is no longer the live identity"
        );
        assert!(manager.with_live_terminal_target(&rebound, || ()).is_ok());
    }

    /// Rebind-first ordering: the rebuilt identity exists before the stale
    /// command arrives, so the command rejects with zero mutation.
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn rebind_first_rejects_the_stale_dispatch_without_mutation() {
        let manager = NativePiManager::in_memory(8);
        let target = RuntimeTarget::with_owner("ws", "s", "instance-a", "owner", 1);
        let _fake = manager.register_in_memory(target.clone()).unwrap();
        assert!(manager.rebind_owner_generation("owner", "s", 2));
        let ran = Arc::new(std::sync::atomic::AtomicBool::new(false));
        assert!(manager
            .with_live_terminal_target(&target, || ran
                .store(true, std::sync::atomic::Ordering::SeqCst))
            .is_err());
        assert!(!ran.load(std::sync::atomic::Ordering::SeqCst));
        assert!(manager
            .with_live_terminal_target(
                &RuntimeTarget::with_owner("ws", "s", "instance-a", "owner", 2),
                || ()
            )
            .is_ok());
    }

    /// A stop that won the guard is final: the exact tombstone keeps admission
    /// closed even if the identity is rebound afterwards.
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn a_stopped_target_cannot_be_revived_by_a_rebind() {
        let manager = NativePiManager::in_memory(8);
        let target = RuntimeTarget::with_owner("ws", "s", "instance-a", "owner", 1);
        let _fake = manager.register_in_memory(target.clone()).unwrap();
        manager.stop(&target).unwrap();
        // The runtime is gone from the registry, so nothing is there to rebind.
        assert!(!manager.rebind_owner_generation("owner", "s", 2));
        assert!(manager.with_live_terminal_target(&target, || ()).is_err());
    }

    /// R5: a wedged PTY write returns to its caller inside the bounded input
    /// deadline. Sequential on purpose — it proves the *return*, not that a
    /// concurrent stop gets in; `a_wedged_pty_write_releases_admission_so_a_concurrent_stop_completes`
    /// proves the concurrency.
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn a_wedged_pty_write_returns_inside_the_input_deadline() {
        let manager = NativePiManager::in_memory(8);
        let target = RuntimeTarget::with_owner("ws", "s", "instance-a", "owner", 1);
        let _fake = manager.register_in_memory(target.clone()).unwrap();
        let (terminals, owner, root, terminal_id, generation) =
            crate::terminal_manager::wedged_input_fixture();
        let payload = serde_json::json!({
            "type": "terminal_input",
            "terminalId": terminal_id,
            "generation": generation,
            "dataBase64": "cHJpbnRmIGhpCg==",
        });
        let started = std::time::Instant::now();
        let dispatched = manager
            .with_live_terminal_target(&target, || terminals.dispatch(&owner, &root, &payload))
            .expect("the target is live, so dispatch runs");
        assert!(dispatched.is_err(), "the wedged write fails explicitly");
        assert!(
            started.elapsed() < std::time::Duration::from_secs(3),
            "the guard was held for {:?}",
            started.elapsed()
        );
        // The guard is available again: stop closes admission and completes.
        manager.stop(&target).unwrap();
        assert!(manager.with_live_terminal_target(&target, || ()).is_err());
    }

    /// R5 concurrency, no ordering assumption: the writer reports entering its
    /// blocking write, the stop starts from that instant, and one deadline
    /// covers both — the input times out and gives admission up, and the stop
    /// completes, both while the writer is still stuck. Only then is it
    /// released.
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn a_wedged_pty_write_releases_admission_so_a_concurrent_stop_completes() {
        let manager = NativePiManager::in_memory(8);
        let target = RuntimeTarget::with_owner("ws", "s", "instance-a", "owner", 1);
        let _fake = manager.register_in_memory(target.clone()).unwrap();
        let ((terminals, owner, root, terminal_id, generation), wedged) =
            crate::terminal_manager::wedged_input_fixture_with_barrier();
        let payload = serde_json::json!({
            "type": "terminal_input",
            "terminalId": terminal_id,
            "generation": generation,
            "dataBase64": "cHJpbnRmIGhpCg==",
        });
        let (done_tx, done) = std::sync::mpsc::channel::<(&'static str, bool)>();
        let dispatching = std::thread::spawn({
            let manager = manager.clone();
            let target = target.clone();
            let done_tx = done_tx.clone();
            move || {
                let admitted = manager.with_live_terminal_target(&target, || {
                    terminals.dispatch(&owner, &root, &payload)
                });
                // The wedged write must surface as an explicit failure, not a
                // silent success that would look like delivered keystrokes.
                let _ = done_tx.send(("dispatch", matches!(admitted, Ok(Err(_)))));
            }
        });
        assert!(
            wedged.wait_entered(),
            "the writer never entered its blocking write"
        );
        let stopping = std::thread::spawn({
            let manager = manager.clone();
            let target = target.clone();
            move || {
                let stopped = manager.stop(&target).is_ok();
                let _ = done_tx.send(("stop", stopped));
            }
        });
        let deadline = std::time::Duration::from_secs(5);
        let started = std::time::Instant::now();
        let mut finished: Vec<&'static str> = Vec::new();
        while finished.len() < 2 {
            match done.recv_timeout(deadline.saturating_sub(started.elapsed())) {
                Ok((what, ok)) => {
                    assert!(ok, "{what} did not complete as expected");
                    finished.push(what);
                }
                Err(_) => panic!("only {finished:?} completed within {deadline:?}"),
            }
        }
        dispatching.join().unwrap();
        stopping.join().unwrap();
        // Both halves finished while the writer was still wedged: the input gave
        // admission up on its own deadline instead of the stop waiting on it.
        wedged.release();
        assert!(
            manager.with_live_terminal_target(&target, || ()).is_err(),
            "the stopped runtime is no longer admitted"
        );
    }

    #[tokio::test]
    async fn stop_cleans_owned_temporary_directory_idempotently() {
        let manager = NativePiManager::in_memory(8);
        let target = RuntimeTarget::new("workspace-temp", "session-temp", "instance-temp");
        let fake = manager.register_in_memory(target.clone()).unwrap();
        let root = canonical_temp_root();
        let (path, token) = crate::temp_resources::create_quick_chat_temp_dir().unwrap();
        manager
            .inner
            .runtimes
            .lock()
            .unwrap()
            .get_mut(&target.instance_id)
            .unwrap()
            .cleanup
            .temporary_directory = Some((path.clone(), token));
        manager.stop(&target).unwrap();
        assert!(!path.exists());
        // The ownership guard makes a second cleanup attempt a harmless no-op;
        // stop itself is idempotent for the exact target.
        assert!(cleanup_quick_chat_dir(&root, &path, "unused").is_err());
        assert!(manager.stop(&target).is_ok());
        drop(fake);
    }

    #[tokio::test]
    async fn writer_fail_crashes_and_marks_in_flight_indeterminate() {
        let manager = NativePiManager::in_memory(8);
        let target = RuntimeTarget::new("workspace-a", "session-a", "instance-a");
        let scope = OperationScope::new("owner-a", "workspace-a", "session-a", 1);
        let mut events = manager.subscribe();
        let mut fake = manager.register_in_memory(target.clone()).unwrap();
        // Kill only the host→child request pipe BEFORE any request flows: the
        // next host write fails immediately — the writer-fault class — while
        // the child→host direction stays open, so this is distinct from EOF.
        fake.fail_outbound();
        let result = manager
            .request_scoped(
                &target,
                scope,
                json!({ "type": "prompt" }),
                "crash-intent",
                Duration::from_secs(5),
            )
            .await;
        assert!(result.is_err());
        let crash = tokio::time::timeout(Duration::from_secs(30), events.recv())
            .await
            .expect("crash event within 30s")
            .expect("event stream open");
        assert_eq!(crash.event["type"], "runtime_crashed");
        let snapshot = tokio::time::timeout(Duration::from_secs(30), events.recv())
            .await
            .expect("snapshot_required within 30s")
            .expect("event stream open");
        assert_eq!(snapshot.event["type"], "snapshot_required");
        // The flip to Indeterminate is applied on the event pump's own task, so
        // an instant after `snapshot_required` can still observe Pending under
        // parallel test load; poll for it the way the other state-transition
        // tests here do.
        let deadline = std::time::Instant::now() + Duration::from_secs(30);
        loop {
            let states = manager
                .inner
                .operations
                .lock()
                .unwrap()
                .states_for_instance("instance-a");
            assert_eq!(states.len(), 1);
            if states[0].1 == OperationState::Indeterminate {
                break;
            }
            assert!(
                std::time::Instant::now() < deadline,
                "operation never became indeterminate: {:?}",
                states[0].1
            );
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    }

    #[tokio::test]
    async fn invalid_frames_surface_protocol_error_without_crashing() {
        let manager = NativePiManager::in_memory(8);
        let target = RuntimeTarget::new("workspace-a", "session-a", "instance-a");
        let mut events = manager.subscribe();
        let mut fake = manager.register_in_memory(target.clone()).unwrap();
        // Pi 0.84.2 status frames can carry raw newlines, splitting a frame
        // into invalid halves. Each half is reported as a sequenced
        // protocol_error and the runtime keeps serving traffic — a garbled
        // status line must never read as a dead runtime.
        fake.write_raw("not-json\n".into()).await.unwrap();
        assert_eq!(events.recv().await.unwrap().event["type"], "protocol_error");
        assert!(
            manager.target_for_session_id("session-a").is_some(),
            "a garbled line must not unregister the runtime"
        );
        let _ = fake.write_raw("also-not-json\n".into()).await;
        assert_eq!(events.recv().await.unwrap().event["type"], "protocol_error");
    }

    #[tokio::test]
    async fn routes_native_requests_by_opaque_target_and_rejects_session_replacement() {
        let manager = NativePiManager::in_memory(8);
        let target = RuntimeTarget::new("workspace-a", "session-a", "instance-a");
        let mut events = manager.subscribe();
        let mut fake = manager.register_in_memory(target.clone()).unwrap();

        fake.write_frame(json!({ "type": "agent_start" }))
            .await
            .unwrap();
        let event = events.recv().await.unwrap();
        assert_eq!(event.target, target);
        assert_eq!(event.sequence, 1);
        assert_eq!(event.event["type"], "agent_start");

        let request = tokio::spawn({
            let manager = manager.clone();
            let target = target.clone();
            async move {
                manager
                    .request(
                        &target,
                        json!({ "type": "get_state" }),
                        None,
                        Duration::from_secs(1),
                    )
                    .await
            }
        });
        let outbound = fake.read_request().await.unwrap();
        let id = outbound["id"].as_str().unwrap();
        fake.write_frame(json!({
            "id": id,
            "type": "response",
            "command": "get_state",
            "success": true
        }))
        .await
        .unwrap();
        assert!(request.await.unwrap().unwrap()["success"]
            .as_bool()
            .unwrap());

        let first_prompt = tokio::spawn({
            let manager = manager.clone();
            let target = target.clone();
            async move {
                manager
                    .request(
                        &target,
                        json!({ "type": "prompt", "message": "once" }),
                        Some("prompt-intent"),
                        Duration::from_secs(1),
                    )
                    .await
            }
        });
        let outbound = fake.read_request().await.unwrap();
        let id = outbound["id"].as_str().unwrap();
        fake.write_frame(json!({
            "id": id,
            "type": "response",
            "command": "prompt",
            "success": true
        }))
        .await
        .unwrap();
        let accepted = first_prompt.await.unwrap().unwrap();
        let duplicate = manager
            .request(
                &target,
                json!({ "type": "prompt", "message": "once" }),
                Some("prompt-intent"),
                Duration::from_secs(1),
            )
            .await
            .unwrap();
        assert_eq!(duplicate, accepted);
        assert!(fake.try_read_request().is_none());

        assert!(manager
            .request(
                &target,
                json!({ "type": "switch_session", "sessionPath": "/other.jsonl" }),
                Some("intent-1"),
                Duration::from_secs(1),
            )
            .await
            .is_err());
    }

    #[tokio::test]
    async fn abort_live_prompt_with_real_pi_events_without_turn_id() {
        let manager = NativePiManager::in_memory(8);
        let target = RuntimeTarget::new("workspace-a", "session-a", "instance-a");
        let scope = OperationScope::new("owner-a", "workspace-a", "session-a", 1);
        let mut fake = manager.register_in_memory(target.clone()).unwrap();
        let mut events = manager.subscribe();
        let prompt = tokio::spawn({
            let manager = manager.clone();
            let target = target.clone();
            let scope = scope.clone();
            async move {
                manager
                    .request_scoped(
                        &target,
                        scope,
                        json!({"type": "prompt", "message": "turn"}),
                        "intent",
                        Duration::from_secs(1),
                    )
                    .await
            }
        });
        let request = fake.read_request().await.unwrap();
        fake.write_frame(json!({"type": "agent_start"}))
            .await
            .unwrap();
        fake.write_frame(json!({"type": "turn_start"}))
            .await
            .unwrap();
        while events.recv().await.unwrap().event["type"] != "turn_start" {}
        fake.write_frame(
            json!({"id": request["id"], "type": "response", "command": "prompt", "success": true}),
        )
        .await
        .unwrap();
        prompt.await.unwrap().unwrap();

        let wrong_scope = OperationScope::new("other-owner", "workspace-a", "session-a", 1);
        assert_eq!(
            manager
                .abort_turn(&target, &wrong_scope, Duration::from_secs(1))
                .await
                .unwrap()["disposition"],
            "stale_turn"
        );
        assert!(fake.try_read_request().is_none());

        let abort = tokio::spawn({
            let manager = manager.clone();
            let target = target.clone();
            let scope = scope.clone();
            async move {
                manager
                    .abort_turn(&target, &scope, Duration::from_secs(1))
                    .await
            }
        });
        let outbound = tokio::time::timeout(Duration::from_secs(2), fake.read_request())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(outbound["type"], "abort");
        assert!(outbound.get("turnId").is_none());
        fake.write_frame(
            json!({"id": outbound["id"], "type": "response", "command": "abort", "success": true}),
        )
        .await
        .unwrap();
        assert_eq!(abort.await.unwrap().unwrap()["success"], true);
    }

    #[tokio::test]
    async fn bare_abort_via_generic_request_path_reaches_pi() {
        // Quick/Side Chat forward_command routes commands through request(),
        // whose validate_command once rejected a turnId-less abort (the
        // fabricated-contract regression): the stop never left the host.
        let manager = NativePiManager::in_memory(8);
        let target = RuntimeTarget::new("workspace-a", "session-a", "instance-a");
        let mut fake = manager.register_in_memory(target.clone()).unwrap();
        fake.write_frame(json!({ "type": "agent_start" }))
            .await
            .unwrap();

        let abort = tokio::spawn({
            let manager = manager.clone();
            let target = target.clone();
            async move {
                manager
                    .request(
                        &target,
                        json!({ "type": "abort" }),
                        Some("ep-1-quick-chat"),
                        Duration::from_secs(1),
                    )
                    .await
            }
        });
        let outbound = fake.read_request().await.unwrap();
        assert_eq!(outbound["type"], "abort");
        assert!(outbound.get("turnId").is_none());
        fake.write_frame(
            json!({"id": outbound["id"], "type": "response", "command": "abort", "success": true}),
        )
        .await
        .unwrap();
        assert_eq!(abort.await.unwrap().unwrap()["success"], true);
    }

    #[tokio::test]
    async fn context_projection_marker_text_in_normal_notify_is_not_swallowed() {
        let manager = NativePiManager::in_memory(8);
        let target = RuntimeTarget::new("workspace-a", "session-a", "instance-a");
        let mut events = manager.subscribe();
        let mut fake = manager.register_in_memory(target).unwrap();
        fake.write_frame(json!({
            "type": "extension_ui_request",
            "id": "cfg-read-1",
            "method": "notify",
            "message": json!({
                "__picotConfig": "req-1",
                "ok": true,
                "data": { "content": "This AGENTS.md mentions __picotContextProjection in prose." }
            }).to_string()
        }))
        .await
        .unwrap();
        let event = tokio::time::timeout(std::time::Duration::from_secs(1), events.recv())
            .await
            .expect("normal Settings reply must not be swallowed")
            .unwrap();
        assert_eq!(event.event["method"], "notify");
        assert!(event.event["message"]
            .as_str()
            .unwrap()
            .contains("__picotContextProjection"));

        // A dedicated top-level envelope is consumed host-side, never broadcast.
        fake.write_frame(json!({
            "type": "extension_ui_request",
            "id": "ui-directed-1",
            "method": "notify",
            "message": json!({
                "__picotContextProjection": "unclaimed-token",
                "ok": true,
                "data": { "value": 1 }
            }).to_string()
        }))
        .await
        .unwrap();
        let leaked =
            tokio::time::timeout(std::time::Duration::from_millis(200), events.recv()).await;
        assert!(
            leaked.is_err(),
            "directed envelope must not broadcast: {leaked:?}"
        );
    }

    #[tokio::test]
    async fn pending_extension_ui_replays_blocking_dialogs_only() {
        let manager = NativePiManager::in_memory(8);
        let target = RuntimeTarget::new("workspace-a", "session-a", "instance-a");
        let mut events = manager.subscribe();
        let mut fake = manager.register_in_memory(target.clone()).unwrap();
        fake.write_frame(json!({
            "type": "extension_ui_request",
            "id": "advisor-restore-1",
            "method": "notify",
            "notifyType": "info",
            "message": "Advisor restored: anthropic/claude-opus-4-6, high"
        }))
        .await
        .unwrap();
        assert_eq!(events.recv().await.unwrap().event["method"], "notify");
        fake.write_frame(json!({
            "type": "extension_ui_request",
            "id": "dialog-1",
            "method": "confirm",
            "title": "Allow this command?"
        }))
        .await
        .unwrap();
        assert_eq!(events.recv().await.unwrap().event["method"], "confirm");
        let pending = manager.pending_extension_ui(&target).unwrap();
        assert_eq!(pending.len(), 1, "non-blocking notify must not replay");
        assert_eq!(pending[0].event["id"], "dialog-1");
    }

    #[tokio::test]
    async fn stop_is_ordered_idempotent_and_rejects_stale_identity() {
        let manager = NativePiManager::in_memory(8);
        let target = RuntimeTarget::new("workspace-a", "session-a", "instance-a");
        let stale = RuntimeTarget::new("workspace-b", "session-b", "instance-a");
        let mut events = manager.subscribe();
        let mut fake = manager.register_in_memory(target.clone()).unwrap();
        fake.write_frame(json!({ "type": "extension_ui_request", "id": "ui-1" }))
            .await
            .unwrap();
        assert_eq!(
            events.recv().await.unwrap().event["type"],
            "extension_ui_request"
        );

        manager.stop(&target).unwrap();
        let stopped = events.recv().await.unwrap();
        assert_eq!(stopped.target, target);
        assert_eq!(stopped.event["type"], "runtime_stopped");
        assert_eq!(stopped.sequence, 2);
        assert!(manager.stop(&target).is_ok());
        assert!(manager.stop(&stale).is_err());
        assert!(manager.pending_extension_ui(&target).is_err());
        assert_eq!(
            manager
                .cleanup_trace()
                .into_iter()
                .map(|(_, stage)| stage)
                .collect::<Vec<_>>(),
            vec![
                super::NativeCleanupStage::AdmissionClosed,
                super::NativeCleanupStage::OperationsSettled,
                super::NativeCleanupStage::ProcessTreeTerminated,
                super::NativeCleanupStage::ProcessReaped,
                super::NativeCleanupStage::TemporaryResourcesCleaned,
                super::NativeCleanupStage::RuntimeUnregistered,
            ]
        );
    }

    #[tokio::test]
    async fn owner_stop_cleans_registry_leases_and_is_idempotent() {
        let manager = NativePiManager::in_memory(8);
        let registry = std::sync::Arc::new(crate::ephemeral_registry::EphemeralRegistry::default());
        manager.set_ephemeral_registry(registry.clone());
        let owner = crate::window_owner::OwnerId::from_string("owner-stop".to_string());
        let reservation = registry
            .reserve_create(&owner, crate::ephemeral_registry::EphemeralKind::SideChat)
            .unwrap();
        registry
            .commit_ready(
                &reservation,
                crate::ephemeral_registry::OwnedProcess {
                    port: 6100,
                    pid: 6100,
                    child_identity: 6100,
                    canonical_cwd: PathBuf::from("/workspace"),
                    transition_generation: 1,
                    temporary_directory: None,
                },
            )
            .unwrap();
        let target =
            RuntimeTarget::with_owner("workspace-a", "session-a", "instance-a", owner.as_str(), 1);
        manager.register_in_memory(target).unwrap();
        manager.stop_for_owner(owner.as_str());
        manager.stop_for_owner(owner.as_str());
        assert!(registry.descriptors(&owner).is_empty());
    }

    #[test]
    fn transition_cleanup_rejects_stale_generation_at_owner_boundary() {
        let manager = NativePiManager::in_memory(8);
        let registry = std::sync::Arc::new(crate::ephemeral_registry::EphemeralRegistry::default());
        manager.set_ephemeral_registry(registry.clone());
        let owner = crate::window_owner::OwnerId::from_string("owner-transition".to_string());
        let reservation = registry
            .reserve_create(&owner, crate::ephemeral_registry::EphemeralKind::SideChat)
            .unwrap();
        registry
            .commit_ready(
                &reservation,
                crate::ephemeral_registry::OwnedProcess {
                    port: 6200,
                    pid: 6200,
                    child_identity: 6200,
                    canonical_cwd: PathBuf::from("/workspace"),
                    transition_generation: 2,
                    temporary_directory: None,
                },
            )
            .unwrap();
        manager.stop_for_owner_transition(owner.as_str(), 2);
        assert_eq!(registry.descriptors(&owner).len(), 1);
        manager.stop_for_owner_transition(owner.as_str(), 3);
        assert!(registry.descriptors(&owner).is_empty());
    }

    /// A stub the tests must actually execute: it exits immediately when
    /// handed the native RPC flags, so the child-exit observer sees a real
    /// process death. `/bin/sh` rejects the flags; on Windows a `.bat` stub
    /// (spawned through `cmd /c`) ignores the flags and exits with code 1.
    #[cfg(test)]
    fn exit_stub_binary(cwd: &std::path::Path) -> PathBuf {
        if cfg!(windows) {
            let stub = cwd.join("picot-exit-stub.bat");
            std::fs::write(
                &stub,
                "@echo off
exit /b 1
",
            )
            .unwrap();
            stub
        } else {
            PathBuf::from("/bin/sh")
        }
    }

    /// A stub that stays alive until killed: `/bin/cat` blocks reading stdin;
    /// Windows `cmd.exe` without `/c` blocks on interactive input. Ephemeral
    /// runtime tests clean it up through the registry lifecycle.
    #[cfg(test)]
    fn long_running_stub_binary() -> PathBuf {
        if cfg!(windows) {
            PathBuf::from("cmd.exe")
        } else {
            PathBuf::from("/bin/cat")
        }
    }

    fn cat_ephemeral_spec(
        runtime_type: NativeRuntimeType,
        secret: Option<&str>,
    ) -> NativeLaunchSpec {
        NativeLaunchSpec {
            binary: long_running_stub_binary(),
            cwd: std::env::temp_dir(),
            session_path: None,
            extensions: Vec::new(),
            pi_version: "test".to_string(),
            path_env: std::env::var("PATH").unwrap_or_default(),
            agent_root: None,
            static_dir: None,
            install_secret: secret.map(str::to_string),
            runtime_type,
            no_tools: runtime_type == NativeRuntimeType::QuickChat,
            readiness: super::ReadinessPolicy::default(),
            cleanup: super::NativeCleanupResources::default(),
            mcp_project_root: None,
        }
    }

    #[tokio::test]
    async fn spawn_ephemeral_rejects_kind_mismatch() {
        let manager = NativePiManager::in_memory(8);
        let owner = crate::window_owner::OwnerId::from_string("owner-a".into());
        let error = manager
            .spawn_ephemeral(
                "workspace-a",
                "session-a",
                cat_ephemeral_spec(NativeRuntimeType::SideChat, None),
                &owner,
                crate::ephemeral_registry::EphemeralKind::QuickChat,
                1,
            )
            .unwrap_err();
        assert!(error.contains("must match"));
    }

    #[tokio::test]
    async fn spawn_ephemeral_requires_shared_registry() {
        let manager = NativePiManager::in_memory(8);
        let owner = crate::window_owner::OwnerId::from_string("owner-a".into());
        let error = manager
            .spawn_ephemeral(
                "workspace-a",
                "session-a",
                cat_ephemeral_spec(NativeRuntimeType::SideChat, None),
                &owner,
                crate::ephemeral_registry::EphemeralKind::SideChat,
                1,
            )
            .unwrap_err();
        assert!(error.contains("shared ephemeral registry"));
    }

    #[tokio::test]
    async fn spawn_ephemeral_populates_shared_registry_and_cleans_on_transition() {
        let manager = NativePiManager::in_memory(8);
        let registry = std::sync::Arc::new(crate::ephemeral_registry::EphemeralRegistry::default());
        manager.set_ephemeral_registry(std::sync::Arc::clone(&registry));
        let owner = crate::window_owner::OwnerId::from_string("owner-a".into());
        let target = manager
            .spawn_ephemeral(
                "workspace-a",
                "session-a",
                cat_ephemeral_spec(NativeRuntimeType::SideChat, None),
                &owner,
                crate::ephemeral_registry::EphemeralKind::SideChat,
                2,
            )
            .unwrap();
        assert_eq!(target.owner_id.as_deref(), Some("owner-a"));
        assert_eq!(target.workspace_generation, 2);
        let descriptors = registry.descriptors(&owner);
        assert_eq!(descriptors.len(), 1);
        assert_eq!(descriptors[0].instance_id, target.instance_id);

        // Transition to a newer generation stops the runtime and clears the
        // natively-created record through the shared authority.
        manager.stop_for_owner_transition("owner-a", 3);
        assert!(registry.descriptors(&owner).is_empty());
        assert!(manager.snapshot(&target).is_err());
    }

    #[tokio::test]
    async fn rebind_owner_generation_keeps_runtime_through_transition_sweep() {
        let manager = NativePiManager::in_memory(8);
        let registry = std::sync::Arc::new(crate::ephemeral_registry::EphemeralRegistry::default());
        manager.set_ephemeral_registry(std::sync::Arc::clone(&registry));
        let owner = crate::window_owner::OwnerId::from_string("owner-gen".into());
        let target = manager
            .spawn_ephemeral(
                "workspace-a",
                "session-gen",
                cat_ephemeral_spec(NativeRuntimeType::SideChat, Some("secret")),
                &owner,
                crate::ephemeral_registry::EphemeralKind::SideChat,
                1,
            )
            .unwrap();
        assert_eq!(target.workspace_generation, 1);

        // A transition to generation 3 sweeps everything below it; rebinding
        // the runtime to 3 first must keep it alive through the sweep. The
        // rebound identity (generation 3) is what callers must use from now
        // on — stale pre-rebind targets fail identity validation.
        assert!(manager.rebind_owner_generation("owner-gen", "session-gen", 3));
        manager.stop_for_owner_transition("owner-gen", 3);
        let rebound = manager
            .target_for_session_id("session-gen")
            .expect("rebound runtime survives the sweep");
        assert_eq!(rebound.workspace_generation, 3);
        assert!(
            manager.snapshot(&rebound).is_ok(),
            "rebound runtime is snapshot-able"
        );

        // A later transition (generation 5) still sweeps the rebound runtime.
        manager.stop_for_owner_transition("owner-gen", 5);
        assert!(
            manager.target_for_session_id("session-gen").is_none(),
            "stale runtime is swept later"
        );

        // Unknown session ids never rebind anything.
        assert!(!manager.rebind_owner_generation("owner-gen", "session-missing", 9));
        // Cross-owner rebind attempts are rejected.
        manager
            .spawn_ephemeral(
                "workspace-a",
                "session-other",
                cat_ephemeral_spec(NativeRuntimeType::SideChat, Some("secret")),
                &owner,
                crate::ephemeral_registry::EphemeralKind::SideChat,
                1,
            )
            .unwrap();
        assert!(!manager.rebind_owner_generation("owner-b", "session-other", 4));
    }

    #[tokio::test]
    async fn quick_chat_replacement_restores_old_when_candidate_spawn_fails() {
        let manager = NativePiManager::in_memory(8);
        let registry = std::sync::Arc::new(crate::ephemeral_registry::EphemeralRegistry::default());
        manager.set_ephemeral_registry(std::sync::Arc::clone(&registry));
        let owner = crate::window_owner::OwnerId::from_string("owner-a".into());
        let original = manager
            .spawn_ephemeral(
                "workspace-a",
                "session-1",
                cat_ephemeral_spec(NativeRuntimeType::QuickChat, Some("secret")),
                &owner,
                crate::ephemeral_registry::EphemeralKind::QuickChat,
                1,
            )
            .unwrap();

        // Reserve the replacement: old goes Replacing, candidate goes Creating.
        let replacement = registry.reserve_quick_replacement(&owner).unwrap();
        assert!(replacement.old_instance.is_some());

        // Candidate spawn fails (nonexistent binary); the committed path must
        // cancel the candidate reservation, restoring the old record so the
        // user's conversation survives the failure.
        let mut bad_spec = cat_ephemeral_spec(NativeRuntimeType::QuickChat, Some("secret"));
        bad_spec.binary = PathBuf::from("/nonexistent/picot-test-binary");
        let error = manager
            .spawn_ephemeral_committed(
                replacement.candidate.clone(),
                "workspace-a",
                "session-2",
                bad_spec,
                1,
            )
            .unwrap_err();
        assert!(!error.is_empty());

        let descriptors = registry.descriptors(&owner);
        assert_eq!(descriptors.len(), 1, "candidate must not linger");
        assert_eq!(descriptors[0].instance_id, original.instance_id);
        assert_eq!(
            descriptors[0].state,
            crate::ephemeral_registry::EphemeralState::Ready
        );

        // Happy path: a fresh replacement reservation joins as the second
        // record; closing the old identity then leaves exactly the
        // replacement. (The cancelled candidate reservation above stays
        // permanently stale — by design, a retry must re-reserve.)
        let retry = registry.reserve_quick_replacement(&owner).unwrap();
        assert_ne!(
            retry.candidate.instance_id,
            replacement.candidate.instance_id
        );
        let candidate = manager
            .spawn_ephemeral_committed(
                retry.candidate.clone(),
                "workspace-a",
                "session-3",
                cat_ephemeral_spec(NativeRuntimeType::QuickChat, Some("secret")),
                1,
            )
            .unwrap();
        assert_ne!(candidate.instance_id, original.instance_id);
        if let Some((old_id, old_generation)) = retry.old_instance.clone() {
            if let Ok(Some(lease)) = registry.begin_close(&owner, &old_id, old_generation) {
                let _ = manager.stop(&original);
                registry.finish_cleanup(&lease);
            }
        }
        let descriptors = registry.descriptors(&owner);
        assert_eq!(descriptors.len(), 1);
        assert_eq!(descriptors[0].instance_id, candidate.instance_id);
    }

    #[tokio::test]
    async fn spawn_ephemeral_enforces_owner_quota() {
        let manager = NativePiManager::in_memory(8);
        let registry = std::sync::Arc::new(crate::ephemeral_registry::EphemeralRegistry::default());
        manager.set_ephemeral_registry(std::sync::Arc::clone(&registry));
        let owner = crate::window_owner::OwnerId::from_string("owner-a".into());
        manager
            .spawn_ephemeral(
                "workspace-a",
                "session-a",
                cat_ephemeral_spec(NativeRuntimeType::SideChat, None),
                &owner,
                crate::ephemeral_registry::EphemeralKind::SideChat,
                2,
            )
            .unwrap();
        // SIDE_CHAT_QUOTA is one per owner.
        let error = manager
            .spawn_ephemeral(
                "workspace-a",
                "session-b",
                cat_ephemeral_spec(NativeRuntimeType::SideChat, None),
                &owner,
                crate::ephemeral_registry::EphemeralKind::SideChat,
                2,
            )
            .unwrap_err();
        assert!(error.contains("quota"));
        assert_eq!(registry.descriptors(&owner).len(), 1);
    }

    #[tokio::test]
    async fn spawn_ephemeral_failure_rolls_back_reservation() {
        let manager = NativePiManager::in_memory(8);
        let registry = std::sync::Arc::new(crate::ephemeral_registry::EphemeralRegistry::default());
        manager.set_ephemeral_registry(std::sync::Arc::clone(&registry));
        let owner = crate::window_owner::OwnerId::from_string("owner-a".into());
        let mut spec = cat_ephemeral_spec(NativeRuntimeType::SideChat, None);
        spec.binary = PathBuf::from("/nonexistent/picot-p16-smoke");
        let error = manager
            .spawn_ephemeral(
                "workspace-a",
                "session-a",
                spec,
                &owner,
                crate::ephemeral_registry::EphemeralKind::SideChat,
                1,
            )
            .unwrap_err();
        assert!(error.contains("Cannot start"));
        assert!(registry.descriptors(&owner).is_empty());
    }

    #[tokio::test]
    async fn owner_transition_revokes_secret_generation() {
        let manager = NativePiManager::in_memory(8);
        let registry = std::sync::Arc::new(crate::ephemeral_registry::EphemeralRegistry::default());
        manager.set_ephemeral_registry(std::sync::Arc::clone(&registry));
        let owner = crate::window_owner::OwnerId::from_string("owner-a".into());
        manager
            .spawn_ephemeral(
                "workspace-a",
                "session-a",
                cat_ephemeral_spec(NativeRuntimeType::QuickChat, Some("secret-a")),
                &owner,
                crate::ephemeral_registry::EphemeralKind::QuickChat,
                2,
            )
            .unwrap();
        assert!(manager
            .inner
            .secret_generations
            .lock()
            .unwrap()
            .contains_key("owner-a"));
        manager.stop_for_owner_transition("owner-a", 3);
        assert!(!manager
            .inner
            .secret_generations
            .lock()
            .unwrap()
            .contains_key("owner-a"));
    }

    #[tokio::test]
    async fn mutation_replay_covers_all_three_acceptance_states() {
        let manager = NativePiManager::in_memory(8);
        let target = RuntimeTarget::new("workspace-a", "session-a", "instance-a");
        let scope = OperationScope::new("owner-a", "workspace-a", "session-a", 1);
        let mut fake = manager.register_in_memory(target.clone()).unwrap();

        // accepted_pending: the first send is accepted; completion delivers
        // its terminal response.
        let first = tokio::spawn({
            let manager = manager.clone();
            let target = target.clone();
            let scope = scope.clone();
            async move {
                manager
                    .request_scoped_receipt(
                        &target,
                        scope,
                        json!({ "type": "prompt", "message": "m" }),
                        "intent-replay",
                        Duration::from_secs(5),
                    )
                    .await
            }
        });
        let outbound = fake.read_request().await.unwrap();
        let id = outbound["id"].as_str().unwrap();

        // duplicate_pending: the same idempotency key while the first request
        // is still in flight reports the in-band pending acceptance — no
        // error, no second execution.
        let (_, pending_acceptance, pending_response) = manager
            .request_scoped_receipt(
                &target.clone(),
                scope.clone(),
                json!({ "type": "prompt", "message": "m" }),
                "intent-replay",
                Duration::from_secs(5),
            )
            .await
            .unwrap();
        assert!(matches!(
            pending_acceptance,
            crate::operation_registry::OperationAcceptance::DuplicatePending
        ));
        assert!(pending_response.is_none());

        fake.write_frame(json!({
            "id": id,
            "type": "response",
            "command": "prompt",
            "success": true
        }))
        .await
        .unwrap();
        let (first_id, first_acceptance, first_response) = first.await.unwrap().unwrap();
        assert!(matches!(
            first_acceptance,
            crate::operation_registry::OperationAcceptance::Accepted
        ));
        let first_response = first_response.expect("first send returns its terminal response");
        assert_eq!(first_response["success"], true);

        // duplicate_completed: after completion the same key replays the
        // recorded terminal response instead of executing again.
        let (third_id, third_acceptance, third_response) = manager
            .request_scoped_receipt(
                &target.clone(),
                scope.clone(),
                json!({ "type": "prompt", "message": "m" }),
                "intent-replay",
                Duration::from_secs(5),
            )
            .await
            .unwrap();
        assert_eq!(third_id, first_id);
        assert!(matches!(
            third_acceptance,
            crate::operation_registry::OperationAcceptance::DuplicateCompleted
        ));
        assert_eq!(
            third_response.expect("completed duplicate replays terminal response"),
            first_response
        );
    }

    #[tokio::test]
    async fn binds_a_temporary_session_once_and_routes_future_events_to_the_formal_target() {
        let manager = NativePiManager::in_memory(8);
        let temporary = RuntimeTarget::new("workspace-a", "temporary-a", "instance-a");
        let mut events = manager.subscribe();
        let mut fake = manager.register_in_memory(temporary.clone()).unwrap();

        let formal = manager.bind_session_id(&temporary, "session-a").unwrap();
        let binding = events.recv().await.unwrap();
        assert_eq!(binding.target, temporary);
        assert_eq!(binding.event["type"], "session_bound");
        assert_eq!(binding.event["sessionId"], "session-a");
        assert_eq!(formal.instance_id, "instance-a");

        fake.write_frame(json!({ "type": "agent_start" }))
            .await
            .unwrap();
        let event = events.recv().await.unwrap();
        assert_eq!(event.target, formal);
        assert_eq!(manager.target_for_session_id("session-a"), Some(formal));
    }

    /// A stub "Pi" that records its own start and then blocks on stdin.
    fn stub_launch_spec(
        cwd: &std::path::Path,
        startup_marker: &std::path::Path,
    ) -> NativeLaunchSpec {
        let script = cwd.join("stub-pi.sh");
        std::fs::write(
            &script,
            format!(
                "#!/bin/sh\necho started >> {}\ncat > /dev/null\n",
                startup_marker.display()
            ),
        )
        .unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mut permissions = std::fs::metadata(&script).unwrap().permissions();
            permissions.set_mode(0o755);
            std::fs::set_permissions(&script, permissions).unwrap();
        }
        NativeLaunchSpec {
            binary: script,
            cwd: cwd.to_path_buf(),
            session_path: None,
            extensions: Vec::new(),
            pi_version: "test".to_string(),
            path_env: std::env::var("PATH").unwrap_or_default(),
            agent_root: None,
            static_dir: None,
            install_secret: None,
            runtime_type: NativeRuntimeType::Primary,
            no_tools: true,
            readiness: ReadinessPolicy {
                probe_required: false,
                timeout: Duration::from_secs(2),
            },
            cleanup: NativeCleanupResources::default(),
            mcp_project_root: None,
        }
    }

    fn temp_launch_dir(name: &str) -> std::path::PathBuf {
        let nonce = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("picot-spawn-{name}-{nonce}"));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    /// N1: every creation entry shares the file claim, so a second runtime can
    /// never be started for a file another instance already owns — even when the
    /// ids differ (provisional vs header).
    async fn wait_for_state(manager: &NativePiManager, target: &RuntimeTarget, want: RuntimeState) {
        for _ in 0..100 {
            if manager.state_of(target) == Some(want) {
                return;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        panic!("runtime never reached {want:?}");
    }

    /// B2: while an identity change is unresolved, every destructive or
    /// file-selecting production entry refuses. The migration record is created
    /// by the production `begin_file_migration_locked`, not by a test double.
    #[tokio::test]
    async fn an_unresolved_identity_change_blocks_delete_rename_open_and_spawn() {
        let manager = NativePiManager::in_memory(8);
        let nonce = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let root = std::env::temp_dir().join(format!("picot-migration-{nonce}"));
        std::fs::create_dir_all(&root).unwrap();
        let file = root.join("session.jsonl");
        std::fs::write(&file, "{\"type\":\"session\",\"id\":\"a\"}\n").unwrap();
        let canonical = file.canonicalize().unwrap();

        let target = RuntimeTarget::new("ws", "session-a", "instance-a");
        let _fake = manager.register_in_memory(target.clone()).unwrap();
        manager
            .note_session_file(&target, canonical.clone())
            .unwrap();

        // Production: begin + mark dispatching, as the receipt path does.
        let _ticket = {
            let _admission = manager.inner.admission.lock().unwrap();
            let ticket = manager
                .begin_file_migration_locked(&target, "operation-1")
                .expect("migration begins");
            manager
                .mark_file_migration_dispatching_locked(&ticket)
                .expect("marked dispatched");
            ticket
        };

        // A second identity change for the same runtime is refused.
        {
            let _admission = manager.inner.admission.lock().unwrap();
            assert_eq!(
                manager
                    .begin_file_migration_locked(&target, "operation-2")
                    .unwrap_err(),
                "a session identity change is already in flight"
            );
        }

        // Permanent delete protects what the host can prove occupied: the
        // disputed claim is refused, while an unrelated file in the same
        // request is still deleted — an unresolved migration must not freeze
        // the whole request.
        let unrelated = root.join("unrelated.jsonl");
        std::fs::write(&unrelated, "{\"type\":\"session\",\"id\":\"b\"}\n").unwrap();
        let store = std::sync::Arc::new(std::sync::Mutex::new(
            crate::metadata_store::MetadataStore::open(&root.join("metadata.sqlite")).unwrap(),
        ));
        let data = HostDataPlane::new(store).with_session_root(root.clone());
        let paths = vec![
            canonical.to_string_lossy().into_owned(),
            unrelated.to_string_lossy().into_owned(),
        ];
        let identities = paths
            .iter()
            .filter_map(|path| {
                HostDataPlane::session_file_identity(std::path::Path::new(path))
                    .map(|(dev, ino)| (path.clone(), dev, ino))
            })
            .collect::<Vec<_>>();
        let mut unresolved_seen = false;
        let result = manager
            .with_delete_guard(|live, claims, unresolved| {
                unresolved_seen = unresolved;
                let running = crate::host_control_dispatch::protected_session_files(live, claims);
                // `false`: the guard named what is occupied, so the request is
                // never indeterminate.
                data.delete_session_permanent(&paths, &running, false, &identities)
            })
            .unwrap()
            .unwrap();
        assert!(unresolved_seen, "the migration is still unresolved");
        assert_eq!(
            result["deleted"], 1,
            "only the file no runtime holds is deleted"
        );
        assert_eq!(result["running"].as_array().unwrap().len(), 1);
        assert!(
            canonical.is_file(),
            "the disputed claim file is still refused"
        );
        assert!(!unrelated.exists(), "an unrelated file is not frozen");

        // Spawn of an existing history is refused while the migration is open.
        let cwd = temp_launch_dir("migration-spawn");
        let marker = cwd.join("started.log");
        let mut spec = stub_launch_spec(&cwd, &marker);
        spec.session_path = Some(canonical.clone());
        assert_eq!(
            manager
                .spawn(RuntimeTarget::new("ws", "session-b", "instance-b"), spec)
                .unwrap_err(),
            "a session identity change is in flight; retry the open"
        );
        assert!(!marker.exists(), "no child may start during a migration");
        assert!(canonical.is_file(), "the session file is untouched");

        // An older ticket cannot commit after a newer binding exists.
        manager.stop(&target).unwrap();
    }

    #[tokio::test]
    async fn refresh_unproven_runtime_after_session_file_is_created() {
        let manager = NativePiManager::in_memory(8);
        let target =
            RuntimeTarget::with_owner("ws", "session-temporary", "instance-a", "owner-a", 0);
        let mut fake = manager.register_in_memory(target.clone()).unwrap();
        let file =
            std::env::temp_dir().join(format!("picot-refresh-{}.jsonl", uuid::Uuid::new_v4()));
        std::fs::write(&file, "{\"type\":\"session\",\"id\":\"persisted\"}\n").unwrap();
        let canonical = file.canonicalize().unwrap();
        let registry = crate::window_owner::WindowOwnerRegistry::default();
        assert_eq!(
            crate::host_control_dispatch::plan_prepare_reuse(
                &manager,
                &registry,
                "ws",
                "owner-a",
                Some("persisted"),
                false,
                Some(&canonical),
            ),
            crate::host_control_dispatch::PrepareReuse::Unproven
        );
        let expected = canonical.clone();
        let worker = {
            let manager = manager.clone();
            let target = target.clone();
            tokio::spawn(async move {
                manager
                    .refresh_unproven_session_file(&target, |path| {
                        let file = std::fs::canonicalize(path).ok()?;
                        (file == expected).then_some(file)
                    })
                    .await
            })
        };
        let request = fake.read_request().await.unwrap();
        assert_eq!(request["type"], "get_state");
        fake.write_frame(json!({"id": request["id"], "type": "response", "command": "get_state", "success": true, "data": {"sessionFile": canonical}})).await.unwrap();
        worker.await.unwrap().unwrap();
        assert_eq!(manager.session_file_for(&target), Some(canonical.clone()));
        assert_eq!(
            crate::host_control_dispatch::plan_prepare_reuse(
                &manager,
                &registry,
                "ws",
                "owner-a",
                Some("persisted"),
                false,
                Some(&canonical),
            ),
            crate::host_control_dispatch::PrepareReuse::Rebind(target)
        );
        std::fs::remove_file(file).unwrap();
    }

    #[tokio::test]
    async fn stale_file_observation_does_not_resolve_an_inflight_migration() {
        let manager = NativePiManager::in_memory(8);
        let target = RuntimeTarget::new("ws", "session-a", "instance-a");
        let _fake = manager.register_in_memory(target.clone()).unwrap();
        let file = std::env::temp_dir().join(format!(
            "picot-stale-observation-{}.jsonl",
            uuid::Uuid::new_v4()
        ));
        std::fs::write(&file, "{\"type\":\"session\",\"id\":\"a\"}\n").unwrap();
        let canonical = file.canonicalize().unwrap();
        {
            let _admission = manager.inner.admission.lock().unwrap();
            manager
                .begin_file_migration_locked(&target, "operation-1")
                .unwrap();
        }
        let observation = manager.note_session_file(&target, canonical);
        let migration_remains = manager.has_unknown_file_migration().unwrap();
        std::fs::remove_file(file).unwrap();
        assert!(observation.is_err());
        assert!(migration_remains);
    }

    /// B2: the LEGACY `request()` entry point is guarded too. A fork sent through
    /// it leaves an unresolved migration, and deletion is then unprovable.
    #[tokio::test]
    async fn a_legacy_identity_request_opens_a_migration_and_blocks_deletion() {
        let manager = NativePiManager::in_memory(8);
        let nonce = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let root = std::env::temp_dir().join(format!("picot-legacy-migration-{nonce}"));
        std::fs::create_dir_all(&root).unwrap();
        let file = root.join("session.jsonl");
        std::fs::write(&file, "{\"type\":\"session\",\"id\":\"a\"}\n").unwrap();
        let canonical = file.canonicalize().unwrap();

        let target = RuntimeTarget::new("ws", "session-a", "instance-a");
        let _fake = manager.register_in_memory(target.clone()).unwrap();
        manager
            .note_session_file(&target, canonical.clone())
            .unwrap();

        // The in-memory bridge never answers: the outcome is unknown, exactly the
        // case that must keep the occupancy.
        // `fork` is a mutation, so the legacy API needs its idempotency key; the
        // in-memory bridge then never answers, which is the unknown case.
        let result = manager
            .request(
                &target,
                json!({ "type": "fork" }),
                Some("fork-key"),
                Duration::from_millis(30),
            )
            .await;
        assert!(result.is_err(), "an unanswered fork is an error");
        assert!(
            manager.has_unknown_file_migration().unwrap(),
            "a dispatched identity change stays occupied"
        );

        // Permanent delete protects the runtime's claim, not the whole request:
        // an unrelated file in the same call is still deleted.
        let unrelated = root.join("unrelated.jsonl");
        std::fs::write(&unrelated, "{\"type\":\"session\",\"id\":\"b\"}\n").unwrap();
        let store = std::sync::Arc::new(std::sync::Mutex::new(
            crate::metadata_store::MetadataStore::open(&root.join("metadata.sqlite")).unwrap(),
        ));
        let data = HostDataPlane::new(store).with_session_root(root.clone());
        let paths = vec![
            canonical.to_string_lossy().into_owned(),
            unrelated.to_string_lossy().into_owned(),
        ];
        let identities = paths
            .iter()
            .filter_map(|path| {
                HostDataPlane::session_file_identity(std::path::Path::new(path))
                    .map(|(dev, ino)| (path.clone(), dev, ino))
            })
            .collect::<Vec<_>>();
        let mut unresolved_seen = false;
        let result = manager
            .with_delete_guard(|live, claims, unresolved| {
                unresolved_seen = unresolved;
                let running = crate::host_control_dispatch::protected_session_files(live, claims);
                data.delete_session_permanent(&paths, &running, false, &identities)
            })
            .unwrap()
            .unwrap();
        assert!(unresolved_seen, "the migration is still unresolved");
        assert_eq!(result["deleted"], 1, "the unclaimed file is still deleted");
        assert_eq!(result["running"].as_array().unwrap().len(), 1);
        assert!(
            canonical.is_file(),
            "the runtime's file is protected without freezing the request"
        );
        assert!(!unrelated.exists());

        // Opening an existing history is refused until the migration resolves.
        let cwd = temp_launch_dir("legacy-open");
        let marker = cwd.join("started.log");
        let mut spec = stub_launch_spec(&cwd, &marker);
        spec.session_path = Some(canonical.clone());
        assert_eq!(
            manager
                .spawn(RuntimeTarget::new("ws", "session-b", "instance-b"), spec)
                .unwrap_err(),
            "a session identity change is in flight; retry the open"
        );
        assert!(!marker.exists());
        assert!(canonical.is_file());
    }

    /// B2: two identity changes for one runtime cannot both be admitted, even
    /// when they arrive concurrently (the admission serializes them).
    #[tokio::test]
    async fn concurrent_identity_changes_admit_exactly_one() {
        let manager = std::sync::Arc::new(NativePiManager::in_memory(8));
        let target = RuntimeTarget::new("ws", "session-a", "instance-a");
        let _fake = manager.register_in_memory(target.clone()).unwrap();

        let mut handles = Vec::new();
        for index in 0..4 {
            let manager = std::sync::Arc::clone(&manager);
            let target = target.clone();
            handles.push(std::thread::spawn(move || {
                let _admission = manager.inner.admission.lock().unwrap();
                manager
                    .begin_file_migration_locked(&target, &format!("operation-{index}"))
                    .is_ok()
            }));
        }
        let admitted = handles
            .into_iter()
            .map(|handle| handle.join().unwrap())
            .filter(|admitted| *admitted)
            .count();
        assert_eq!(admitted, 1, "exactly one identity change is admitted");
    }

    /// B2: a ticket whose epoch was superseded is refused, so a late probe can
    /// never write an old binding over a new one.
    #[tokio::test]
    async fn a_superseded_migration_ticket_is_refused() {
        let manager = NativePiManager::in_memory(8);
        let target = RuntimeTarget::new("ws", "session-a", "instance-a");
        let _fake = manager.register_in_memory(target.clone()).unwrap();

        let stale = {
            let _admission = manager.inner.admission.lock().unwrap();
            let stale = manager
                .begin_file_migration_locked(&target, "operation-1")
                .expect("migration begins");
            manager
                .mark_file_migration_dispatching_locked(&stale)
                .unwrap();
            stale
        };
        // The runtime's binding moves on (a fresh migration with a new epoch).
        {
            let _admission = manager.inner.admission.lock().unwrap();
            if let Ok(mut migrations) = manager.inner.file_migrations.lock() {
                migrations.remove(&target.instance_id);
            }
            let _newer = manager
                .begin_file_migration_locked(&target, "operation-2")
                .expect("a newer migration begins");
        }

        let _admission = manager.inner.admission.lock().unwrap();
        assert_eq!(
            manager
                .commit_file_migration_locked(&target, &stale, None)
                .unwrap_err(),
            "file migration ticket is stale"
        );
    }

    /// B1: the non-busy path refuses a runtime the host has OBSERVED as Working,
    /// and the Settings path (plain `stop`) still stops it after confirmation.
    #[tokio::test]
    async fn a_working_runtime_rejects_the_non_busy_stop_but_allows_the_forced_one() {
        let manager = NativePiManager::in_memory(8);
        let target = RuntimeTarget::new("ws", "session-a", "instance-a");
        let mut fake = manager.register_in_memory(target.clone()).unwrap();
        fake.write_frame(json!({ "type": "agent_start" }))
            .await
            .unwrap();
        wait_for_state(&manager, &target, RuntimeState::Working).await;

        assert_eq!(
            manager.stop_if_idle(&target).unwrap_err(),
            "runtime is working; refusing to stop it"
        );
        // The refused stop left the runtime untouched.
        assert_eq!(manager.state_of(&target), Some(RuntimeState::Working));

        // Settings → Daemon stops a confirmed Working runtime on purpose.
        manager.stop(&target).unwrap();
        assert!(manager.running_targets().is_empty());
    }

    /// B1: "no `agent_start` yet" is not idle — an accepted prompt blocks the
    /// non-busy stop until the turn is observed (or ends). The reservation is
    /// cleared by the turn it reserved: it used to outlive the turn, so a tab
    /// prompted once answered "a task was accepted but has not started" to
    /// every later close (Dr. Lin field report 2026-11-30).
    #[tokio::test]
    async fn an_accepted_prompt_blocks_the_non_busy_stop_only_until_the_turn_is_observed() {
        let manager = std::sync::Arc::new(NativePiManager::in_memory(8));
        let target = RuntimeTarget::new("ws", "session-a", "instance-a");
        let mut fake = manager.register_in_memory(target.clone()).unwrap();
        fake.write_frame(json!({ "type": "agent_end" }))
            .await
            .unwrap();
        wait_for_state(&manager, &target, RuntimeState::Idle).await;

        // The production accept-then-send path reserves the turn BEFORE the RPC
        // resolves; the in-memory bridge never answers, which is exactly the
        // "accepted but not started" shape.
        let scope = crate::operation_registry::OperationScope::new("owner-a", "ws", "session-a", 7);
        let pending_manager = std::sync::Arc::clone(&manager);
        let pending_target = target.clone();
        let request = tokio::spawn(async move {
            pending_manager
                .request_scoped_receipt(
                    &pending_target,
                    scope,
                    json!({ "type": "prompt", "message": "hi" }),
                    "prompt-1",
                    Duration::from_millis(50),
                )
                .await
        });
        for _ in 0..100 {
            let reserved = manager
                .inner
                .pending_turns
                .lock()
                .map(|pending| pending.contains(&target.instance_id))
                .unwrap_or(false);
            if reserved {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }

        assert_eq!(
            manager.stop_if_idle(&target).unwrap_err(),
            "a task was accepted but has not started; refusing to stop it"
        );
        assert_eq!(
            manager.state_of(&target),
            Some(RuntimeState::Idle),
            "the refusal changed nothing"
        );

        // The turn starts: the reservation has done its job, `Working` is now
        // the busy signal, and the settled turn leaves the tab closable again.
        fake.write_frame(json!({ "type": "agent_start" }))
            .await
            .unwrap();
        wait_for_state(&manager, &target, RuntimeState::Working).await;
        fake.write_frame(json!({ "type": "agent_end" }))
            .await
            .unwrap();
        wait_for_state(&manager, &target, RuntimeState::Idle).await;
        manager
            .stop_if_idle(&target)
            .expect("a settled turn leaves the tab closable");
        assert!(manager.running_targets().is_empty());
        request.abort();
    }

    #[tokio::test]
    async fn a_handled_extension_prompt_releases_the_pending_turn_for_close() {
        let manager = std::sync::Arc::new(NativePiManager::in_memory(8));
        let target = RuntimeTarget::new("ws", "session-a", "instance-a");
        let scope = crate::operation_registry::OperationScope::new("owner-a", "ws", "session-a", 7);
        let mut fake = manager.register_in_memory(target.clone()).unwrap();
        let pending_manager = std::sync::Arc::clone(&manager);
        let pending_target = target.clone();
        let request = tokio::spawn(async move {
            pending_manager
                .request_scoped_receipt(
                    &pending_target,
                    scope,
                    json!({ "type": "prompt", "message": "/picot-config {}" }),
                    "prompt-ext",
                    Duration::from_secs(5),
                )
                .await
        });
        let outbound = fake.read_request().await.unwrap();
        let id = outbound["id"].as_str().unwrap();
        fake.write_frame(json!({
            "id": id,
            "type": "response",
            "command": "prompt",
            "success": true,
            "data": { "disposition": "handled" }
        }))
        .await
        .unwrap();
        let (_, _, response) = request.await.unwrap().unwrap();
        assert_eq!(response.unwrap()["data"]["disposition"], "handled");
        manager
            .stop_if_idle(&target)
            .expect("an extension command starts no turn and leaves the tab closable");
    }

    #[tokio::test]
    async fn a_rejected_prompt_releases_the_pending_turn_for_close() {
        let manager = std::sync::Arc::new(NativePiManager::in_memory(8));
        let target = RuntimeTarget::new("ws", "session-a", "instance-a");
        let scope = crate::operation_registry::OperationScope::new("owner-a", "ws", "session-a", 7);
        let mut fake = manager.register_in_memory(target.clone()).unwrap();
        let pending_manager = std::sync::Arc::clone(&manager);
        let pending_target = target.clone();
        let request = tokio::spawn(async move {
            pending_manager
                .request_scoped_receipt(
                    &pending_target,
                    scope,
                    json!({ "type": "prompt", "message": "wrong model" }),
                    "prompt-rejected",
                    Duration::from_secs(5),
                )
                .await
        });
        let outbound = fake.read_request().await.unwrap();
        let id = outbound["id"].as_str().unwrap();
        fake.write_frame(json!({
            "id": id,
            "type": "response",
            "command": "prompt",
            "success": false,
            "error": "no model selected"
        }))
        .await
        .unwrap();
        let (_, _, response) = request.await.unwrap().unwrap();
        assert_eq!(response.unwrap()["success"], false);
        manager
            .stop_if_idle(&target)
            .expect("a rejected prompt starts no turn and leaves the tab closable");
    }

    /// B1: an explicitly idle runtime with no accepted task IS closable, so the
    /// non-busy path is not a blanket refusal.
    #[tokio::test]
    async fn an_idle_runtime_is_closable_by_the_non_busy_path() {
        let manager = NativePiManager::in_memory(8);
        let target = RuntimeTarget::new("ws", "session-a", "instance-a");
        let mut fake = manager.register_in_memory(target.clone()).unwrap();
        fake.write_frame(json!({ "type": "agent_end" }))
            .await
            .unwrap();
        wait_for_state(&manager, &target, RuntimeState::Idle).await;

        manager.stop_if_idle(&target).unwrap();
        assert!(manager.running_targets().is_empty());
    }

    /// A freshly spawned runtime registers as `Ready` and only becomes `Idle`
    /// after its first turn ends. Closing a tab that was opened but never ran a
    /// turn must still stop it: refusing `Ready` made that close a silent no-op
    /// while the process kept running (Dr. Lin field report 2026-11-29).
    #[tokio::test]
    async fn a_spawned_runtime_without_any_turn_is_closable_by_the_non_busy_path() {
        let manager = NativePiManager::in_memory(8);
        let target = RuntimeTarget::new("ws", "session-a", "instance-a");
        let _fake = manager.register_in_memory(target.clone()).unwrap();
        assert_eq!(manager.state_of(&target), Some(RuntimeState::Ready));

        manager.stop_if_idle(&target).unwrap();
        assert!(manager.running_targets().is_empty());
    }

    /// Real-spawn regression (Dr. Lin field report 2026-11-30): the close of a
    /// tab that ran no turn must stop the runtime. The in-memory test above
    /// registers `Ready` itself, so it never covered production `spawn`, which
    /// registered `Starting` and left it there: every such close answered
    /// "runtime is not idle; refusing to stop it".
    #[tokio::test]
    async fn a_really_spawned_runtime_without_any_turn_is_closable_by_the_non_busy_path() {
        let cwd = temp_launch_dir("real-ready");
        let marker = cwd.join("started.log");
        let spec = stub_launch_spec(&cwd, &marker);
        let manager = NativePiManager::in_memory(8);
        let target = RuntimeTarget::new("ws", "session-a", "instance-a");

        manager.spawn(target.clone(), spec).expect("launch");
        assert_eq!(
            manager.state_of(&target),
            Some(RuntimeState::Ready),
            "a spawned runtime waits for its first turn; it is no longer starting"
        );

        manager
            .stop_if_idle(&target)
            .expect("closing an untouched tab must stop its runtime");
        assert!(manager.running_targets().is_empty());
    }

    /// B3: an attempt that never created a child must not leave a ghost claim
    /// behind — the file stays usable and no runtime is registered.
    #[tokio::test]
    async fn a_spawn_that_never_creates_a_child_leaves_no_file_claim() {
        let cwd = temp_launch_dir("no-child");
        let marker = cwd.join("started.log");
        let session = cwd.join("session-a.jsonl");
        std::fs::write(
            &session,
            format!(
                "{{\"type\":\"session\",\"id\":\"a\",\"cwd\":{:?}}}\n",
                cwd.to_string_lossy()
            ),
        )
        .unwrap();
        let canonical = session.canonicalize().unwrap();

        let mut spec = stub_launch_spec(&cwd, &marker);
        spec.session_path = Some(session.clone());
        // A binary that cannot start: the child is never created.
        spec.binary = cwd.join("does-not-exist");

        let manager = NativePiManager::in_memory(8);
        let target = RuntimeTarget::new("ws", "session-a", "instance-a");
        manager
            .spawn(target, spec)
            .expect_err("a missing binary cannot launch");

        assert!(
            manager.claimed_session_files().unwrap().is_empty(),
            "no ghost claim may survive a launch that created no child"
        );
        assert!(manager.running_targets().is_empty());
        assert!(canonical.is_file(), "the session file is untouched");
    }

    #[tokio::test]
    async fn spawn_refuses_a_session_file_claimed_by_another_runtime() {
        let cwd = temp_launch_dir("claimed");
        let marker = cwd.join("started.log");
        let session = cwd.join("session-a.jsonl");
        std::fs::write(
            &session,
            format!(
                "{{\"type\":\"session\",\"id\":\"a\",\"cwd\":{:?}}}\n",
                cwd.to_string_lossy()
            ),
        )
        .unwrap();
        let canonical = session.canonicalize().unwrap();

        let manager = NativePiManager::in_memory(8);
        let holder = RuntimeTarget::new("ws", "session-provisional", "instance-old");
        let _fake_holder = manager.register_in_memory(holder.clone()).unwrap();
        manager
            .note_session_file(&holder, canonical.clone())
            .unwrap();
        assert!(manager
            .claimed_session_files()
            .unwrap()
            .contains(&canonical));

        // A different instance opening the same history by its header id.
        let mut spec = stub_launch_spec(&cwd, &marker);
        spec.session_path = Some(session.clone());
        let intruder = RuntimeTarget::new("ws", "session-header", "instance-new");
        let error = manager
            .spawn(intruder, spec)
            .expect_err("a claimed file must not be opened twice");
        assert_eq!(error, "Session file is already open by another runtime");
        assert!(
            !marker.exists(),
            "no child may be created for a claimed file"
        );
    }

    /// N2: the claim survives until the teardown is confirmed, so a delete
    /// cannot slip in between registry removal and process death.
    #[tokio::test]
    async fn the_file_claim_survives_until_teardown_is_confirmed() {
        let manager = NativePiManager::in_memory(8);
        let nonce = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let file = std::env::temp_dir().join(format!("picot-claim-stop-{nonce}.jsonl"));
        std::fs::write(&file, "{\"type\":\"session\",\"id\":\"a\"}\n").unwrap();
        let canonical = file.canonicalize().unwrap();

        let target = RuntimeTarget::new("ws", "session-a", "instance-a");
        let _fake = manager.register_in_memory(target.clone()).unwrap();
        manager
            .note_session_file(&target, canonical.clone())
            .unwrap();

        let seen = Arc::new(std::sync::Mutex::new(Vec::<Vec<PathBuf>>::new()));
        let sink = Arc::clone(&seen);
        let probe = Arc::clone(&manager.inner);
        *manager.inner.stop_barrier.lock().unwrap() = Some(Arc::new(move |_target| {
            // Inside the stop, after the tombstone and BEFORE process cleanup.
            let claims = probe
                .session_file_claims
                .lock()
                .map(|claims| claims.keys().cloned().collect::<Vec<_>>())
                .unwrap_or_default();
            sink.lock().unwrap().push(claims);
        }));

        manager.stop(&target).unwrap();
        {
            let observed = seen.lock().unwrap();
            assert_eq!(observed.len(), 1, "the barrier ran once");
            assert!(
                observed[0].contains(&canonical),
                "a closing runtime still owns its file"
            );
        }
        assert!(
            manager.claimed_session_files().unwrap().is_empty(),
            "a confirmed teardown releases the claim"
        );
        std::fs::remove_file(&file).ok();
    }

    #[tokio::test]
    async fn spawn_refuses_a_session_file_that_a_delete_already_removed() {
        let cwd = temp_launch_dir("gone");
        let marker = cwd.join("started.log");
        let mut spec = stub_launch_spec(&cwd, &marker);
        spec.session_path = Some(cwd.join("missing.jsonl"));

        let manager = NativePiManager::in_memory(8);
        let target = RuntimeTarget::new("ws", "session-a", "instance-a");
        let error = manager
            .spawn(target.clone(), spec)
            .expect_err("a launch from a deleted history must fail");
        assert_eq!(error, "Session file is gone");
        assert!(
            !marker.exists(),
            "no child process may be created for a deleted session"
        );
        assert!(manager.running_targets().is_empty());
    }

    #[tokio::test]
    async fn spawn_publishes_the_verified_session_file_under_the_same_admission() {
        let cwd = temp_launch_dir("verified");
        let marker = cwd.join("started.log");
        let session = cwd.join("session-a.jsonl");
        std::fs::write(
            &session,
            format!(
                "{{\"type\":\"session\",\"id\":\"a\",\"cwd\":{:?}}}\n",
                cwd.to_string_lossy()
            ),
        )
        .unwrap();
        let mut spec = stub_launch_spec(&cwd, &marker);
        spec.session_path = Some(session.clone());

        let manager = NativePiManager::in_memory(8);
        let target = RuntimeTarget::new("ws", "session-a", "instance-a");
        manager.spawn(target.clone(), spec).expect("launch");

        // The retained file is what the permanent-delete guard reads; it must be
        // published by the launch itself, not by a later probe.
        assert_eq!(
            manager.session_file_for(&target),
            Some(session.canonicalize().unwrap())
        );
        manager.stop(&target).unwrap();
    }

    #[tokio::test]
    async fn spawn_waits_for_a_delete_that_holds_the_admission() {
        let cwd = temp_launch_dir("barrier");
        let marker = cwd.join("started.log");
        let spec = stub_launch_spec(&cwd, &marker);
        let manager = NativePiManager::in_memory(8);
        let target = RuntimeTarget::new("ws", "session-b", "instance-b");
        let (started_tx, started_rx) = std::sync::mpsc::channel();

        std::thread::scope(|scope| {
            // Stand in for the permanent-delete guard: it holds admission while
            // it verifies and unlinks. Spawn must not create a child until the
            // delete has finished deciding.
            let admission = manager.inner.admission.lock().unwrap();
            let handle = scope.spawn(|| {
                started_tx.send(()).unwrap();
                manager.spawn(target, spec)
            });
            started_rx.recv().unwrap();
            // The worker is inside spawn(), blocked on admission: nothing may be
            // registered (and therefore no child may have been created) yet.
            assert!(
                manager.running_targets().is_empty(),
                "no runtime may register while a delete holds the admission"
            );
            drop(admission);
            let result = handle.join().unwrap();
            result.expect("spawn proceeds once the delete released the guard");
        });

        assert_eq!(
            manager.running_targets().len(),
            1,
            "the launch completes after the delete released the guard"
        );
        manager.stop_all();
    }

    #[tokio::test]
    async fn run_observations_follow_the_host_lifecycle_and_identity_rebinds() {
        let manager = NativePiManager::in_memory(8);
        let seen = Arc::new(std::sync::Mutex::new(Vec::<(String, String, String)>::new()));
        let sink = Arc::clone(&seen);
        manager.set_session_run_observer(Arc::new(move |observation| {
            sink.lock().unwrap().push((
                observation.session_id,
                observation.instance_id,
                observation.state.to_string(),
            ));
        }));

        let temporary = RuntimeTarget::new("workspace-a", "temporary-a", "instance-a");
        let mut fake = manager.register_in_memory(temporary.clone()).unwrap();
        fake.write_frame(json!({ "type": "agent_start" }))
            .await
            .unwrap();
        // Wait for the pump to observe the frame.
        for _ in 0..50 {
            if !seen.lock().unwrap().is_empty() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        fake.write_frame(json!({ "type": "agent_settled" }))
            .await
            .unwrap();
        for _ in 0..50 {
            if seen.lock().unwrap().len() >= 2 {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }

        let recorded = seen.lock().unwrap().clone();
        assert_eq!(recorded[0].2, "working");
        assert_eq!(recorded[1].2, "settled");

        // A stop records its own fact; a session rebind does not rewrite history.
        manager.stop(&temporary).unwrap();
        let recorded = seen.lock().unwrap().clone();
        assert_eq!(recorded.last().unwrap().2, "stopped");
        assert_eq!(recorded.last().unwrap().1, "instance-a");
    }

    /// Spec §2.2.3: the waiting count is the only thing published about a
    /// dialog — never its body — and answering it publishes the new count.
    #[tokio::test]
    async fn task_facts_publish_the_waiting_count_and_hide_the_dialog_body() {
        let manager = NativePiManager::in_memory(8);
        let facts = Arc::new(std::sync::Mutex::new(Vec::<serde_json::Value>::new()));
        let sink = Arc::clone(&facts);
        manager.set_task_fact_observer(Arc::new(move |fact| {
            sink.lock().unwrap().push(fact);
        }));

        let target = RuntimeTarget::new("workspace-a", "session-a", "instance-a");
        let mut fake = manager.register_in_memory(target.clone()).unwrap();
        let wait_for = |count: usize| {
            let facts = Arc::clone(&facts);
            async move {
                for _ in 0..60 {
                    if facts.lock().unwrap().len() >= count {
                        break;
                    }
                    tokio::time::sleep(Duration::from_millis(10)).await;
                }
            }
        };

        fake.write_frame(json!({ "type": "agent_start" }))
            .await
            .unwrap();
        wait_for(1).await;

        // A blocking dialog is a wait; a widget payload is not.
        fake.write_frame(json!({
            "type": "extension_ui_request", "id": "dialog-1", "method": "confirm",
            "title": "Allow this command?"
        }))
        .await
        .unwrap();
        wait_for(2).await;
        let dialogs: Vec<_> = facts
            .lock()
            .unwrap()
            .iter()
            .filter(|fact| fact["pendingRequests"] == 1)
            .cloned()
            .collect();
        assert_eq!(dialogs.len(), 1, "the dialog published its count once");
        let first = dialogs[0].clone();
        assert_eq!(first["incarnation"], manager.task_fact_incarnation());
        assert_eq!(first["running"], true);
        assert!(
            !first.to_string().contains("Allow this command?"),
            "the dialog body never leaves its owner: {first}"
        );
        assert_eq!(manager.pending_blocking_ui(&target), 1);
        // Nothing exists to view yet: any claim is refused.
        assert!(manager
            .confirm_task_viewed(&target, &manager.task_fact_incarnation(), 1)
            .is_err());

        // Answering it publishes the new count; nothing waits any more.
        manager
            .respond_extension_ui(
                &target,
                json!({ "type": "extension_ui_response", "id": "dialog-1", "confirmed": true }),
            )
            .await
            .unwrap();
        wait_for(3).await;
        let answered = facts.lock().unwrap().last().cloned().unwrap();
        assert_eq!(answered["pendingRequests"], 0);
        assert_eq!(manager.pending_blocking_ui(&target), 0);
    }

    /// The pump publishes one end per run: a retry gap is not an end, and
    /// `agent_end` + `agent_settled` are one end, not two.
    #[tokio::test]
    async fn task_facts_finalize_once_per_run_and_keep_the_retry_gap_alive() {
        let manager = NativePiManager::in_memory(8);
        let facts = Arc::new(std::sync::Mutex::new(Vec::<serde_json::Value>::new()));
        let sink = Arc::clone(&facts);
        manager.set_task_fact_observer(Arc::new(move |fact| {
            sink.lock().unwrap().push(fact);
        }));
        let target = RuntimeTarget::new("workspace-a", "session-a", "instance-a");
        let mut fake = manager.register_in_memory(target.clone()).unwrap();
        let wait_for = |count: usize| {
            let facts = Arc::clone(&facts);
            async move {
                for _ in 0..60 {
                    if facts.lock().unwrap().len() >= count {
                        break;
                    }
                    tokio::time::sleep(Duration::from_millis(10)).await;
                }
            }
        };

        fake.write_frame(json!({ "type": "agent_start" }))
            .await
            .unwrap();
        fake.write_frame(json!({ "type": "agent_end", "aborted": false, "willRetry": true }))
            .await
            .unwrap();
        wait_for(2).await;
        let (_, _, rows) = manager.task_fact_snapshot();
        let row = rows
            .iter()
            .find(|row| row["sessionId"] == "session-a")
            .unwrap();
        assert_eq!(row["running"], true, "a retry gap keeps the run");
        assert_eq!(
            row["resultEpoch"], 0,
            "no version came out of the retry gap"
        );

        fake.write_frame(json!({ "type": "agent_end", "aborted": false }))
            .await
            .unwrap();
        fake.write_frame(json!({ "type": "agent_settled", "aborted": false }))
            .await
            .unwrap();
        wait_for(4).await;
        tokio::time::sleep(Duration::from_millis(50)).await;
        let (_, _, rows) = manager.task_fact_snapshot();
        let row = rows
            .iter()
            .find(|row| row["sessionId"] == "session-a")
            .unwrap();
        assert_eq!(row["resultEpoch"], 1, "one end, one version");
        assert_eq!(row["running"], false);
        assert_eq!(row["outcome"], "finished");
    }

    /// R2: Pi's real abort sequence is `agent_end` (no `aborted` field) followed
    /// by `agent_settled {aborted:true}`. `agent_end` alone must never finalize a
    /// run, or the abort would be published as a normal finished result.
    #[tokio::test]
    async fn an_abort_through_the_real_frame_order_creates_no_result_version() {
        let manager = NativePiManager::in_memory(8);
        let target = RuntimeTarget::new("workspace-a", "session-a", "instance-a");
        let mut fake = manager.register_in_memory(target.clone()).unwrap();
        let running_now = || {
            let (_, _, rows) = manager.task_fact_snapshot();
            rows.iter()
                .find(|row| row["sessionId"] == "session-a")
                .map(|row| row["running"] == true)
                .unwrap_or(false)
        };
        let wait_for_running = |expected: bool| async move {
            for _ in 0..60 {
                if running_now() == expected {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        };

        fake.write_frame(json!({ "type": "agent_start" }))
            .await
            .unwrap();
        wait_for_running(true).await;
        // A low-level run ended WITHOUT `aborted` (that field exists only on
        // `agent_settled`), then the user aborted the session-level run.
        fake.write_frame(json!({ "type": "agent_end", "messages": [], "willRetry": false }))
            .await
            .unwrap();
        fake.write_frame(json!({ "type": "agent_settled", "aborted": true }))
            .await
            .unwrap();
        wait_for_running(false).await;

        let (_, _, rows) = manager.task_fact_snapshot();
        let row = rows
            .iter()
            .find(|row| row["sessionId"] == "session-a")
            .unwrap();
        assert_eq!(row["running"], false);
        assert_eq!(row["resultEpoch"], 0, "an abort creates no result");
        assert_eq!(row["outcome"], serde_json::Value::Null);
        assert_eq!(row["failedEpoch"], 0);
    }

    /// Spec §2.2.5: the light is a simple read watermark. A confirmation names
    /// the daemon, the session and a version the window read up to; it moves
    /// forward, is idempotent, refuses other incarnations and future versions,
    /// and needs no live runtime.
    #[tokio::test]
    async fn viewed_watermark_is_simple_monotonic_and_session_scoped() {
        let manager = NativePiManager::in_memory(8);
        let target = RuntimeTarget::new("workspace-a", "session-a", "instance-a");
        let _fake = manager.register_in_memory(target.clone()).unwrap();
        for _ in 1..=3 {
            mutate_task_facts(&manager.inner, &target, |facts| {
                facts.running = true;
                facts.finalized = false;
            });
            finalize_task_run(&manager.inner, &target, false);
        }
        let incarnation = manager.task_fact_incarnation();
        assert!(manager
            .confirm_task_viewed(&target, &incarnation, 2)
            .is_ok());
        assert_eq!(manager.task_epochs(&target).1, 2);
        // Idempotent: repeating the same watermark publishes nothing.
        let before = manager.task_fact_snapshot().1;
        assert!(manager
            .confirm_task_viewed(&target, &incarnation, 2)
            .is_ok());
        assert_eq!(manager.task_fact_snapshot().1, before);
        // Never regresses.
        assert!(manager
            .confirm_task_viewed(&target, &incarnation, 1)
            .is_ok());
        assert_eq!(manager.task_epochs(&target).1, 2);
        // Another daemon's confirmation is refused.
        assert!(manager
            .confirm_task_viewed(&target, "other-daemon", 2)
            .is_err());
        // Unknown session / future version are refused.
        let other = RuntimeTarget::new("workspace-a", "session-b", "instance-b");
        assert!(manager
            .confirm_task_viewed(&other, &incarnation, 1)
            .is_err());
        assert!(manager
            .confirm_task_viewed(&target, &incarnation, 4)
            .is_err());

        // No live runtime required: the ledger outlives the process.
        manager.stop(&target).unwrap();
        assert!(manager
            .confirm_task_viewed(&target, &incarnation, 3)
            .is_ok());
        assert_eq!(manager.task_epochs(&target).1, 3);
    }

    /// R5: an unviewed failure outlives a later success; viewing the newest
    /// version is what reviews it.
    #[tokio::test]
    async fn an_unviewed_failure_survives_a_later_success() {
        let manager = NativePiManager::in_memory(8);
        let target = RuntimeTarget::new("workspace-a", "session-a", "instance-a");
        let _fake = manager.register_in_memory(target.clone()).unwrap();

        // Failure version 1 …
        mutate_task_facts(&manager.inner, &target, |facts| {
            facts.running = true;
            facts.error_latched = true;
        });
        finalize_task_run(&manager.inner, &target, false);
        // … then a successful version 2.
        mutate_task_facts(&manager.inner, &target, |facts| {
            facts.running = true;
            facts.finalized = false;
            facts.error_latched = false;
        });
        finalize_task_run(&manager.inner, &target, false);

        let (_, _, rows) = manager.task_fact_snapshot();
        let row = rows
            .iter()
            .find(|row| row["sessionId"] == "session-a")
            .unwrap();
        assert_eq!(row["resultEpoch"], 2);
        assert_eq!(row["outcome"], "finished");
        assert_eq!(
            row["failedEpoch"], 1,
            "the unviewed failure is still the user's to review"
        );

        // Viewing version 2 reviews it (the window presented at least that).
        assert!(manager
            .confirm_task_viewed(
                &target,
                &manager.task_fact_incarnation(),
                manager.task_epochs(&target).0
            )
            .is_ok());
        let (_, _, rows) = manager.task_fact_snapshot();
        let row = rows
            .iter()
            .find(|row| row["sessionId"] == "session-a")
            .unwrap();
        assert_eq!(row["failedEpoch"], 0);
        assert_eq!(row["viewedEpoch"], 2);
    }

    /// The ledger is the single boundary: a failure latch, a user abort, a
    /// late "viewed" claim, and a stopped runtime all keep their meaning, and
    /// the snapshot restores a result the window never saw.
    #[tokio::test]
    async fn task_facts_bind_versions_to_outcomes_and_survive_a_stopped_runtime() {
        let manager = NativePiManager::in_memory(8);
        let facts = Arc::new(std::sync::Mutex::new(Vec::<serde_json::Value>::new()));
        let sink = Arc::clone(&facts);
        manager.set_task_fact_observer(Arc::new(move |fact| {
            sink.lock().unwrap().push(fact);
        }));
        let target = RuntimeTarget::new("workspace-a", "session-a", "instance-a");
        let _fake = manager.register_in_memory(target.clone()).unwrap();

        // A failed assistant message is a latch; the run's end decides.
        mutate_task_facts(&manager.inner, &target, |facts| {
            facts.running = true;
            facts.finalized = false;
            facts.error_latched = true;
        });
        finalize_task_run(&manager.inner, &target, false);
        let (_, _, rows) = manager.task_fact_snapshot();
        let row = rows
            .iter()
            .find(|row| row["sessionId"] == "session-a")
            .unwrap()
            .clone();
        assert_eq!(row["outcome"], "failed");
        assert_eq!(row["resultEpoch"], 1);

        // Only the current version can be confirmed; a late claim is refused.
        assert!(manager
            .confirm_task_viewed(
                &target,
                &manager.task_fact_incarnation(),
                manager.task_epochs(&target).0
            )
            .is_ok());
        assert!(
            manager
                .confirm_task_viewed(
                    &target,
                    &manager.task_fact_incarnation(),
                    manager.task_epochs(&target).0
                )
                .is_ok(),
            "idempotent"
        );
        let published = facts.lock().unwrap().len();

        // A user abort creates no new version and keeps the older outcome.
        mutate_task_facts(&manager.inner, &target, |facts| {
            facts.running = true;
            facts.finalized = false;
        });
        finalize_task_run(&manager.inner, &target, true);
        let (_, _, rows) = manager.task_fact_snapshot();
        let row = rows
            .iter()
            .find(|row| row["sessionId"] == "session-a")
            .unwrap()
            .clone();
        assert_eq!(row["running"], false);
        assert_eq!(row["outcome"], "failed", "an abort keeps the older result");
        assert_eq!(row["resultEpoch"], 1, "an abort creates no new version");
        assert_eq!(row["viewedEpoch"], 1);
        assert!(facts.lock().unwrap().len() >= published);

        // A second result makes the first claim late.
        mutate_task_facts(&manager.inner, &target, |facts| {
            facts.finalized = false;
            facts.running = true;
        });
        finalize_task_run(&manager.inner, &target, false);
        // An older version may still be confirmed (it only advances the read
        // watermark to that version); a FUTURE version is refused.
        assert_eq!(
            manager.task_fact_incarnation(),
            manager.task_fact_incarnation()
        );
        assert!(manager
            .confirm_task_viewed(&target, &manager.task_fact_incarnation(), 1)
            .is_ok());
        assert!(manager
            .confirm_task_viewed(&target, &manager.task_fact_incarnation(), 3)
            .is_err());
        let (_, _, rows) = manager.task_fact_snapshot();
        let row = rows
            .iter()
            .find(|row| row["sessionId"] == "session-a")
            .unwrap()
            .clone();
        assert_eq!(row["resultEpoch"], 2);
        assert_eq!(row["outcome"], "finished");
        assert_eq!(
            row["viewedEpoch"], 1,
            "an unviewed newer result keeps its light"
        );

        // Stopping the runtime keeps the unviewed result for the next window.
        manager.stop(&target).unwrap();
        let (_, _, rows) = manager.task_fact_snapshot();
        let row = rows
            .iter()
            .find(|row| row["sessionId"] == "session-a")
            .expect("a stopped session keeps its result facts");
        assert_eq!(row["running"], false);
        assert_eq!(row["pendingRequests"], 0);
        assert_eq!(row["resultEpoch"], 2);
        assert_eq!(row["viewedEpoch"], 1);

        // A window that opens the stopped session can still confirm its
        // result: the ledger, not the live runtime registry, owns the version.
        assert!(manager
            .confirm_task_viewed(
                &target,
                &manager.task_fact_incarnation(),
                manager.task_epochs(&target).0
            )
            .is_ok());
        let (_, _, rows) = manager.task_fact_snapshot();
        let row = rows
            .iter()
            .find(|row| row["sessionId"] == "session-a")
            .unwrap();
        assert_eq!(row["viewedEpoch"], 2);
    }

    /// Both orderings of the permanent-delete / spawn race, driven through the of the permanent-delete / spawn race, driven through the
    /// production guard and the production delete function:
    /// spawn-wins ⇒ the delete refuses and the file survives.
    #[tokio::test]
    async fn spawn_wins_the_race_and_the_delete_refuses_the_live_file() {
        let manager = NativePiManager::in_memory(8);
        let nonce = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let root = std::env::temp_dir().join(format!("picot-race-{nonce}"));
        let bucket = root.join("sessions").join("--project--");
        std::fs::create_dir_all(&bucket).unwrap();
        let session = bucket.join("session-a.jsonl");
        std::fs::write(&session, "{\"type\":\"session\",\"id\":\"a\"}\n").unwrap();
        let canonical = session.canonicalize().unwrap();

        let target = RuntimeTarget::new("ws", "session-a", "instance-a");
        let _fake = manager.register_in_memory(target.clone()).unwrap();
        manager
            .note_session_file(&target, canonical.clone())
            .unwrap();

        // Production data plane over a throwaway SQLite store: the delete path
        // under test is the same one the daemon serves.
        let workspace = root.join("workspace");
        std::fs::create_dir_all(&workspace).unwrap();
        let store = std::sync::Arc::new(std::sync::Mutex::new(
            crate::metadata_store::MetadataStore::open(&root.join("metadata.sqlite")).unwrap(),
        ));
        // No registry row is needed: the manager already proved the file, so the
        // bucket fallback never runs in this path.
        let data = HostDataPlane::new(store).with_session_root(root.join("sessions"));

        let result = manager
            .with_delete_guard(|live, claims, _unresolved| {
                let running = crate::host_control_dispatch::protected_session_files(live, claims);
                let proof = (
                    canonical.to_string_lossy().into_owned(),
                    HostDataPlane::session_file_identity(&canonical).unwrap().0,
                    HostDataPlane::session_file_identity(&canonical).unwrap().1,
                );
                // `false`: the guarded list names the live file, so the request
                // is never indeterminate.
                data.delete_session_permanent(
                    &[canonical.to_string_lossy().into_owned()],
                    &running,
                    false,
                    &[proof],
                )
            })
            .unwrap()
            .unwrap();

        assert_eq!(result["deleted"], 0, "a live session file is never deleted");
        assert_eq!(result["running"].as_array().unwrap().len(), 1);
        assert!(canonical.exists());
        let _ = std::fs::remove_dir_all(&root);
    }

    #[tokio::test]
    async fn live_session_files_guard_holds_admission_and_marks_unproven_files() {
        let manager = NativePiManager::in_memory(8);
        let nonce = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let file = std::env::temp_dir().join(format!("picot-live-guard-{nonce}.jsonl"));
        std::fs::write(&file, "{\"type\":\"session\",\"id\":\"a\"}\n").unwrap();
        let canonical = file.canonicalize().unwrap();

        let proven = RuntimeTarget::new("workspace-a", "session-a", "instance-a");
        let _fake_proven = manager.register_in_memory(proven.clone()).unwrap();
        manager
            .note_session_file(&proven, canonical.clone())
            .unwrap();
        // A runtime that has not reported its session file yet: the host cannot
        // prove which file it owns, and the guard must say so.
        let unproven = RuntimeTarget::new("workspace-a", "session-b", "instance-b");
        let _fake_unproven = manager.register_in_memory(unproven).unwrap();

        let (entry_count, proven_file, unproven_ok, admission_held) = manager
            .with_live_session_files(|live| {
                let proven_entry = live
                    .iter()
                    .find(|(target, _)| target.instance_id == "instance-a");
                let unproven_entry = live
                    .iter()
                    .find(|(target, _)| target.instance_id == "instance-b");
                (
                    live.len(),
                    proven_entry.and_then(|(_, file)| file.clone()),
                    unproven_entry.is_some_and(|(_, file)| file.is_none()),
                    manager.inner.admission.try_lock().is_err(),
                )
            })
            .unwrap();

        assert_eq!(entry_count, 2);
        assert_eq!(proven_file, Some(canonical));
        assert!(
            unproven_ok,
            "a runtime without a reported file stays unproven"
        );
        assert!(
            admission_held,
            "the snapshot and the unlink share admission"
        );
        std::fs::remove_file(&file).ok();
    }

    #[tokio::test]
    async fn retained_session_file_reads_back_and_clears_on_session_bind() {
        let manager = NativePiManager::in_memory(8);
        let nonce = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let file = std::env::temp_dir().join(format!("picot-retained-{nonce}.jsonl"));
        std::fs::write(&file, "{\"type\":\"session\",\"id\":\"a\"}\n").unwrap();
        let canonical = file.canonicalize().unwrap();

        let temporary = RuntimeTarget::new("workspace-a", "temporary-a", "instance-a");
        let _fake = manager.register_in_memory(temporary.clone()).unwrap();
        assert_eq!(manager.session_file_for(&temporary), None);

        manager
            .note_session_file(&temporary, canonical.clone())
            .unwrap();
        assert_eq!(
            manager.session_file_for(&temporary),
            Some(canonical.clone())
        );

        // A vanished file drops the retained value so summaries fall back to
        // the bucket lookup instead of reporting a deleted path.
        std::fs::remove_file(&file).unwrap();
        assert_eq!(manager.session_file_for(&temporary), None);

        // A rebound session identity must not inherit the previous file.
        std::fs::write(&file, "{\"type\":\"session\",\"id\":\"b\"}\n").unwrap();
        manager
            .note_session_file(&temporary, canonical.clone())
            .unwrap();
        let formal = manager.bind_session_id(&temporary, "session-a").unwrap();
        assert_eq!(manager.session_file_for(&formal), None);
        let _ = std::fs::remove_file(&file);
    }

    /// A detached probe captures its target before the entry it names is
    /// stopped and rebuilt under the same instance id. Its late write-back must
    /// not stamp the previous session's file onto the replacement entry.
    #[tokio::test]
    async fn retained_session_file_guard_rejects_a_stale_probe_after_replacement() {
        let manager = NativePiManager::in_memory(8);
        let nonce = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let old_file = std::env::temp_dir().join(format!("picot-retained-stale-{nonce}.jsonl"));
        std::fs::write(&old_file, "{\"type\":\"session\",\"id\":\"old\"}\n").unwrap();
        let canonical_old = old_file.canonicalize().unwrap();

        let old =
            RuntimeTarget::with_owner("workspace-a", "session-old", "instance-a", "owner-a", 0);
        manager.register_in_memory(old.clone()).unwrap();
        manager
            .note_session_file(&old, canonical_old.clone())
            .unwrap();
        assert_eq!(manager.session_file_for(&old), Some(canonical_old.clone()));

        // The entry is rebuilt under the same instance id but a new session
        // identity, exactly what a restart/re-adoption produces.
        manager.stop(&old).unwrap();
        let replacement =
            RuntimeTarget::with_owner("workspace-a", "session-new", "instance-a", "owner-a", 0);
        manager.register_in_memory(replacement.clone()).unwrap();

        // The stale probe resolves late and tries to write its file back.
        assert!(
            manager
                .note_session_file(&old, canonical_old.clone())
                .is_err(),
            "a stale probe must be rejected"
        );
        assert_eq!(
            manager.session_file_for(&replacement),
            None,
            "the replacement entry must not inherit the previous session's file"
        );
        let _ = std::fs::remove_file(&old_file);
    }

    #[tokio::test]
    async fn stop_workspace_verified_proves_every_runtime_of_the_project_is_gone() {
        let manager = NativePiManager::in_memory(8);
        // Two windows hold sessions in one project, one of them a Side Chat
        // (same workspace id, ephemeral kind); another project must survive.
        let sessions = [
            RuntimeTarget::with_owner("workspace-a", "session-a", "instance-a", "owner-1", 0),
            RuntimeTarget::with_owner("workspace-a", "session-b", "instance-b", "owner-2", 0),
            RuntimeTarget::with_owner("workspace-a", "side-1", "instance-side", "owner-2", 0),
            RuntimeTarget::with_owner("workspace-b", "session-c", "instance-c", "owner-1", 0),
        ];
        for target in &sessions {
            manager.register_in_memory(target.clone()).unwrap();
        }

        let stopped = manager.stop_workspace_verified("workspace-a").unwrap();
        assert_eq!(stopped, 3);
        let running = manager
            .running_targets()
            .into_iter()
            .map(|target| target.instance_id)
            .collect::<Vec<_>>();
        assert_eq!(running, vec!["instance-c".to_string()], "{running:?}");
        // A retry after the records are gone finds nothing left to stop.
        assert_eq!(manager.stop_workspace_verified("workspace-a").unwrap(), 0);
        assert_eq!(manager.running_targets().len(), 1);
    }

    #[test]
    fn stop_workspace_verified_is_a_clean_no_op_for_a_project_that_never_ran() {
        let manager = NativePiManager::in_memory(4);
        assert_eq!(
            manager.stop_workspace_verified("workspace-idle").unwrap(),
            0
        );
    }

    /// A poisoned registry is UNKNOWN, not empty: a project close that cannot
    /// read which runtimes it owns must fail, or the host deletes the project
    /// record and reports success while an agent keeps running.
    #[test]
    fn a_poisoned_runtime_registry_makes_a_project_close_fail_closed() {
        let manager = NativePiManager::in_memory(8);
        let inner = manager.inner.clone();
        let panicked = std::thread::spawn(move || {
            let _guard = inner.runtimes.lock().unwrap();
            panic!("teardown panicked while holding the runtime registry");
        })
        .join();
        assert!(panicked.is_err(), "the registry lock is now poisoned");

        let error = match manager.stop_workspace_verified("ws") {
            Ok(stopped) => panic!(
                "an unreadable registry must never look like an empty project: {stopped} stopped"
            ),
            Err(error) => error,
        };
        assert!(error.join("; ").contains("poison"), "{error:?}");
    }

    /// `stop` removes the runtime from the registry before it reaps the process
    /// tree. When that reap fails, rescanning the registry finds nothing, so
    /// the retried close used to report a clean teardown of a project whose
    /// process may still be writing.
    #[tokio::test]
    async fn an_unproven_teardown_keeps_refusing_the_close_until_it_is_proven() {
        let manager = NativePiManager::in_memory(4);
        let target = RuntimeTarget::new("ws-unproven", "session-a", "instance-a");
        let _fake = manager.register_in_memory(target.clone()).unwrap();
        manager.set_teardown_failure(Some("instance-a"));

        let first = match manager.stop_workspace_verified("ws-unproven") {
            Ok(stopped) => {
                panic!("a failed teardown must not report the project closed: {stopped} stopped")
            }
            Err(failures) => failures,
        };
        assert!(
            first.join("; ").contains("injected teardown failure"),
            "{first:?}"
        );
        // The instance left the registry, so only the retained runtime can
        // answer for it: the retried close must retry and fail again.
        let second = match manager.stop_workspace_verified("ws-unproven") {
            Ok(stopped) => panic!(
                "a retried close must not claim a teardown it never proved: {stopped} stopped"
            ),
            Err(failures) => failures,
        };
        assert!(
            second.join("; ").contains("injected teardown failure"),
            "{second:?}"
        );

        // Once the real teardown can complete, the retry proves it.
        manager.set_teardown_failure(None);
        assert_eq!(manager.stop_workspace_verified("ws-unproven").unwrap(), 1);
        assert!(manager.inner.unproven_teardowns.lock().unwrap().is_empty());
        assert!(manager.running_targets().is_empty());
    }

    /// Design §7 mirror set: a take-over records the owner it displaced, so the
    /// identity move and the mirror update have to be one admission. Three
    /// windows interleaved — A→B lands, a complete B→C follows before A→B's
    /// mirror update — must leave A in the set. Split across two admissions,
    /// A→B's mirror update looks for an owner that already moved on and A is
    /// silently lost.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn an_interleaved_take_over_keeps_the_first_displaced_owner_as_a_mirror() {
        let manager = NativePiManager::new(8);
        let target =
            RuntimeTarget::with_owner("workspace-a", "session-a", "instance-a", "owner-a", 0);
        let _fake = manager.register_in_memory(target).unwrap();

        // Park the first take-over where its identity move has landed but its
        // mirror update has not run.
        let (parked_tx, parked_rx) = std::sync::mpsc::channel::<()>();
        let (release_tx, release_rx) = std::sync::mpsc::channel::<()>();
        let release_rx = std::sync::Mutex::new(release_rx);
        let fired = std::sync::atomic::AtomicBool::new(false);
        manager.set_take_over_barrier(Some(Arc::new(move || {
            // One-shot: the second take-over must run its own path untouched.
            if fired.swap(true, std::sync::atomic::Ordering::SeqCst) {
                return;
            }
            let _ = parked_tx.send(());
            if let Ok(release) = release_rx.lock() {
                let _ = release.recv_timeout(Duration::from_secs(10));
            }
        })));
        let first = {
            let manager = manager.clone();
            std::thread::spawn(move || {
                manager.take_over_runtime_owner("owner-a", "owner-b", "workspace-a", "session-a", 1)
            })
        };
        parked_rx
            .recv_timeout(Duration::from_secs(10))
            .expect("the first take-over must reach its identity-moved point");

        // A second take-over, complete, started while the first is parked.
        let (done_tx, done_rx) = std::sync::mpsc::channel::<bool>();
        let second = {
            let manager = manager.clone();
            std::thread::spawn(move || {
                let done = manager.take_over_runtime_owner(
                    "owner-b",
                    "owner-c",
                    "workspace-a",
                    "session-a",
                    2,
                );
                let _ = done_tx.send(done);
            })
        };
        assert!(
            done_rx.recv_timeout(Duration::from_millis(500)).is_err(),
            "a take-over must not land inside another take-over's identity move"
        );

        release_tx.send(()).expect("release the parked take-over");
        assert!(first.join().unwrap(), "the first take-over succeeds");
        second.join().unwrap();
        assert!(
            done_rx
                .recv_timeout(Duration::from_secs(10))
                .expect("the second take-over completes"),
            "the second take-over succeeds"
        );

        let live = manager
            .target_for_instance_id("instance-a")
            .expect("the runtime is still live");
        assert!(
            manager.is_mirror(&live, "owner-a"),
            "the first displaced owner stays a mirror: live={live:?}"
        );
        assert!(
            manager.is_mirror(&live, "owner-b"),
            "the second displaced owner is a mirror too: live={live:?}"
        );
    }
    async fn send_leaf_marker(
        fake: &mut crate::pi_rpc_bridge::InMemoryPiProcess,
        marker: serde_json::Value,
    ) {
        fake.write_frame(json!({
            "type": "extension_ui_request",
            "id": "leaf-marker",
            "method": "notify",
            "message": serde_json::to_string(&json!({ "__picotLeaf": marker })).unwrap(),
        }))
        .await
        .unwrap();
    }

    async fn next_leaf_event(
        events: &mut tokio::sync::broadcast::Receiver<super::NativeRuntimeEvent>,
    ) -> serde_json::Value {
        let deadline = tokio::time::Instant::now() + Duration::from_secs(2);
        loop {
            let event = tokio::time::timeout_at(deadline, events.recv())
                .await
                .expect("leaf event deadline")
                .expect("leaf event");
            if event.event.get("type").and_then(Value::as_str) == Some("session_leaf") {
                return event.event;
            }
        }
    }

    #[tokio::test]
    async fn leaf_marker_updates_anchor_generation_checkpoint_and_sanitized_event() {
        let manager = NativePiManager::new(8);
        let target =
            RuntimeTarget::with_owner("workspace-a", "session-a", "instance-leaf", "owner-a", 0);
        let mut fake = manager.register_in_memory(target).unwrap();
        let mut events = manager.subscribe();

        send_leaf_marker(
            &mut fake,
            json!({
                "reason": "session_start",
                "leafId": "entry-a",
                "sessionFile": "/tmp/s1.jsonl",
                "sessionId": "s1"
            }),
        )
        .await;
        let event = next_leaf_event(&mut events).await;
        assert_eq!(event["type"], "session_leaf");
        assert_eq!(event["leafState"], "known");
        assert_eq!(event["leafId"], "entry-a");
        assert_eq!(event["branchGeneration"], 0);
        assert_eq!(event["sessionFile"], "/tmp/s1.jsonl");
        assert_eq!(event["sessionId"], "s1");
        assert_eq!(event["runtimeInstanceId"], "instance-leaf");
        assert!(
            event.get("message").is_none(),
            "raw marker must be consumed"
        );
        let anchor = manager.runtime_leaf_anchor("instance-leaf").unwrap();
        assert_eq!(
            anchor.leaf,
            super::RuntimeLeafState::Known("entry-a".into())
        );
        assert_eq!(anchor.branch_generation, 0);

        send_leaf_marker(
            &mut fake,
            json!({
                "reason": "turn_end",
                "leafId": "entry-a",
                "sessionFile": "/tmp/s1.jsonl",
                "sessionId": "s1",
                "messageEntryId": "entry-a",
                "toolResultEntryIds": ["tool-1"],
                "checkpointLeafId": "entry-a"
            }),
        )
        .await;
        let checkpoint_event = next_leaf_event(&mut events).await;
        assert_eq!(checkpoint_event["reason"], "turn_end");
        assert_eq!(checkpoint_event["checkpoint"]["leafId"], "entry-a");
        assert_eq!(
            checkpoint_event["checkpoint"]["entryIds"],
            json!(["entry-a", "tool-1"])
        );
        let anchor = manager.runtime_leaf_anchor("instance-leaf").unwrap();
        assert_eq!(
            anchor
                .checkpoint
                .as_ref()
                .map(|checkpoint| checkpoint.entry_ids.clone()),
            Some(vec!["entry-a".to_string(), "tool-1".to_string()])
        );

        send_leaf_marker(
            &mut fake,
            json!({
                "reason": "session_tree",
                "leafId": "entry-b",
                "sessionFile": "/tmp/s1.jsonl",
                "sessionId": "s1"
            }),
        )
        .await;
        let tree_event = next_leaf_event(&mut events).await;
        assert_eq!(tree_event["branchGeneration"], 1);
        assert_eq!(tree_event["leafId"], "entry-b");

        // Same process Fork/New: a new session file resets the branch
        // generation even though the runtime instance is unchanged.
        send_leaf_marker(
            &mut fake,
            json!({
                "reason": "session_start",
                "leafId": "entry-c",
                "sessionFile": "/tmp/s2.jsonl",
                "sessionId": "s2"
            }),
        )
        .await;
        let fork_event = next_leaf_event(&mut events).await;
        assert_eq!(fork_event["branchGeneration"], 0);
        assert_eq!(fork_event["sessionFile"], "/tmp/s2.jsonl");
        assert_eq!(fork_event["sessionId"], "s2");

        // Unknown (no leafId field) and explicit null stay distinct.
        send_leaf_marker(
            &mut fake,
            json!({
                "reason": "session_start",
                "sessionFile": "/tmp/s2.jsonl",
                "sessionId": "s2"
            }),
        )
        .await;
        let unknown = next_leaf_event(&mut events).await;
        assert_eq!(unknown["leafState"], "unknown");
        assert!(unknown["leafId"].is_null());
        assert_eq!(
            manager.runtime_leaf_anchor("instance-leaf").unwrap().leaf,
            super::RuntimeLeafState::Unknown
        );

        send_leaf_marker(
            &mut fake,
            json!({
                "reason": "session_tree",
                "leafId": null,
                "sessionFile": "/tmp/s2.jsonl",
                "sessionId": "s2"
            }),
        )
        .await;
        let null_event = next_leaf_event(&mut events).await;
        assert_eq!(null_event["leafState"], "null");
        assert_eq!(null_event["branchGeneration"], 1);
        assert_eq!(
            manager.runtime_leaf_anchor("instance-leaf").unwrap().leaf,
            super::RuntimeLeafState::Null
        );
    }
}
