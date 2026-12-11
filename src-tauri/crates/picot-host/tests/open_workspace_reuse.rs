// ABOUTME: Multi-window T1 slice 1: open_workspace resolves the persisted session identity
// ABOUTME: and reuses/focuses an existing runtime instead of always spawning (spec §6.2, MW-1).

//! Red tests for the `open_workspace` identity-resolution slice. The op today
//! mints a random `session-<uuid>` and spawns unconditionally; these tests pin
//! the reuse contract: a named session that is already running is never given a
//! second runtime — a live holder is taken over (design §5/§6: the requesting
//! window becomes the controller and the deposed one keeps a read-only mirror),
//! a detached holder's runtime is reattached, a foreign session file fails
//! closed, and a request without `sessionPath` keeps the fresh-spawn behavior.
//!
//! Runtimes are real stub child processes (`sleep`), so "no second runtime" is
//! a manager-bookkeeping fact mirroring the process table (the same fixture
//! shape as `window_detach_reattach.rs`).

use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use picot_host::daemon::app_surface::{AppSurface, PaneOp, SurfaceProgress};
use picot_host::daemon::{DaemonConfig, DaemonState};
use picot_host::host_control::{ClientClass, ProgressSink, VerifiedClientContext};
use picot_host::host_control_dispatch::host_control_dispatch;
use picot_host::native_pi_manager::{
    NativeCleanupResources, NativeLaunchSpec, NativeRuntimeType, ReadinessPolicy,
};
use picot_host::pi_launch;
use picot_host::runtime_coordinator::RuntimeTarget;
use picot_host::window_owner::{OwnerId, TemporaryKind};
use serde_json::{json, Value};

/// Records every workspace-window open (target, owner and the
/// daemon-allocated label — §6.1 threads the label through A2) and every
/// window focus (label, in call order). A take-over never focuses, so the
/// focus log is only ever asserted to stay empty. Anything else is unused by
/// these tests and must not look plausible.
#[derive(Default)]
struct RecordingSurface {
    opened: Mutex<Vec<(RuntimeTarget, String, String)>>,
    focused: Mutex<Vec<String>>,
}

impl RecordingSurface {
    fn opened(&self) -> Vec<(RuntimeTarget, String, String)> {
        self.opened.lock().expect("surface lock").clone()
    }

    fn focused(&self) -> Vec<String> {
        self.focused.lock().expect("surface lock").clone()
    }
}

#[async_trait::async_trait]
impl AppSurface for RecordingSurface {
    async fn open_workspace_window(
        &self,
        _host_origin: &str,
        target: &RuntimeTarget,
        label: &str,
        owner: &str,
        _capability: &str,
    ) -> Result<(), String> {
        self.opened.lock().expect("surface lock").push((
            target.clone(),
            owner.to_string(),
            label.to_string(),
        ));
        Ok(())
    }

    async fn open_devtools(&self, _label: &str) -> Result<(), String> {
        Err("unused in open-workspace-reuse tests".into())
    }

    async fn focus_window(&self, label: &str) -> Result<(), String> {
        self.focused
            .lock()
            .expect("surface lock")
            .push(label.to_string());
        Ok(())
    }

    async fn close_window(&self, _label: &str, _request_id: &str) -> Result<(), String> {
        Err("unused in open-workspace-reuse tests".into())
    }

    async fn cancel_window_close(&self, _label: &str, _request_id: &str) -> Result<(), String> {
        Err("unused in open-workspace-reuse tests".into())
    }

    async fn menu_state_changed(&self) -> Result<(), String> {
        Err("unused in open-workspace-reuse tests".into())
    }

    async fn relaunch_app(&self) -> Result<(), String> {
        Err("unused in open-workspace-reuse tests".into())
    }

    async fn pane(&self, _op: PaneOp) -> Result<Value, String> {
        Err("unused in open-workspace-reuse tests".into())
    }

    async fn pick_folder(&self) -> Result<Option<String>, String> {
        Err("unused in open-workspace-reuse tests".into())
    }

    async fn pick_image_files(&self, _initial_dir: Option<String>) -> Result<Value, String> {
        Err("unused in open-workspace-reuse tests".into())
    }

    async fn save_session_export(
        &self,
        _host_origin: &str,
        _export_url: &str,
        _file_name: &str,
        _initial_dir: Option<String>,
    ) -> Result<Value, String> {
        Err("unused in open-workspace-reuse tests".into())
    }

    async fn check_for_update(&self) -> Result<Value, String> {
        Err("unused in open-workspace-reuse tests".into())
    }

    async fn download_and_install_update(
        &self,
        _progress: SurfaceProgress,
    ) -> Result<Value, String> {
        Err("unused in open-workspace-reuse tests".into())
    }
}

struct Fixture {
    _temp: tempfile::TempDir,
    surface: Arc<RecordingSurface>,
    state: Arc<DaemonState>,
    static_dir: PathBuf,
    workspace_dir: PathBuf,
    workspace_id: String,
    session_file: PathBuf,
}

impl Fixture {
    async fn boot() -> Self {
        let temp = tempfile::tempdir().expect("tempdir");
        let static_dir = temp.path().join("static");
        std::fs::create_dir_all(&static_dir).expect("static dir");
        std::fs::write(static_dir.join("index.html"), "<h1>reuse</h1>").expect("index");
        // The stub Pi every launch in these tests resolves: stays alive until
        // killed, so runtime liveness is a process fact, not a call log.
        let pi_dir = temp.path().join("pi");
        std::fs::create_dir_all(&pi_dir).expect("pi dir");
        let stub = pi_dir.join("pi");
        std::fs::write(&stub, "#!/bin/sh\nexec sleep 300\n").expect("stub");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&stub, std::fs::Permissions::from_mode(0o755))
                .expect("stub is executable");
        }

        let workspace_dir = temp.path().join("workspace");
        std::fs::create_dir_all(&workspace_dir).expect("workspace dir");
        let workspace_dir = std::fs::canonicalize(&workspace_dir).expect("canonical workspace");

        let session_dir = temp.path().join("sessions");
        std::fs::create_dir_all(&session_dir).expect("session dir");
        let session_file = session_dir.join("2026-10-17T00-00-00-000Z_saved.jsonl");
        std::fs::write(
            &session_file,
            format!(
                "{}\n{}\n",
                json!({
                    "type": "session",
                    "id": "saved",
                    "cwd": workspace_dir.to_string_lossy(),
                }),
                json!({ "type": "message", "message": { "role": "user", "content": "hello" } }),
            ),
        )
        .expect("session fixture");

        let surface = Arc::new(RecordingSurface::default());
        let state = Arc::new(
            DaemonState::start(
                DaemonConfig {
                    data_dir: temp.path().join("data"),
                    config_dir: temp.path().join("config"),
                    static_dir: static_dir.clone(),
                    bundle_identifier: "com.palandata.picot.test".to_string(),
                },
                surface.clone(),
            )
            .await
            .expect("the daemon host stack boots"),
        );
        let (row, added) = state
            .metadata
            .lock()
            .expect("metadata lock")
            .add_workspace(&workspace_dir)
            .expect("the workspace registers");
        assert!(added);
        Self {
            _temp: temp,
            surface,
            state,
            static_dir,
            workspace_dir,
            workspace_id: row.workspace_id,
            session_file,
        }
    }

    fn ctx(&self) -> VerifiedClientContext {
        VerifiedClientContext {
            client_id: 1,
            class: ClientClass::Native,
            owner_id: None,
            device_id: None,
        }
    }

    fn native_ctx(&self, owner: &OwnerId) -> VerifiedClientContext {
        VerifiedClientContext {
            client_id: 1,
            class: ClientClass::Native,
            owner_id: Some(owner.clone()),
            device_id: None,
        }
    }

    /// Drive one control op through the production dispatcher.
    async fn dispatch(&self, command: &str, args: Value) -> Result<Value, String> {
        self.dispatch_as(self.ctx(), command, args).await
    }

    async fn dispatch_as(
        &self,
        ctx: VerifiedClientContext,
        command: &str,
        args: Value,
    ) -> Result<Value, String> {
        let handler = host_control_dispatch(Arc::clone(&self.state));
        let canonical = json!({
            "type": "runtime_request",
            "command": { "type": command },
            "args": args,
        });
        let progress: ProgressSink = Arc::new(|_| {});
        handler(ctx, canonical, progress).await
    }

    fn open_args(&self) -> Value {
        json!({
            "cwd": self.workspace_dir.to_string_lossy(),
        })
    }

    fn stub_spec(&self, cwd: &Path) -> NativeLaunchSpec {
        NativeLaunchSpec {
            binary: pi_launch::resolve_bundled_pi(&self.static_dir).expect("the stub pi resolves"),
            cwd: cwd.to_path_buf(),
            session_path: None,
            extensions: Vec::new(),
            pi_version: "test".to_string(),
            path_env: std::env::var("PATH").unwrap_or_default(),
            agent_root: None,
            static_dir: None,
            install_secret: None,
            runtime_type: NativeRuntimeType::Primary,
            no_tools: false,
            readiness: ReadinessPolicy {
                probe_required: false,
                timeout: std::time::Duration::from_secs(5),
            },
            cleanup: NativeCleanupResources::default(),
            mcp_project_root: None,
        }
    }

    /// A live window owner (a landing-entered owner, e.g.).
    fn live_owner(&self, label: &str) -> OwnerId {
        let (owner, _capability) = self
            .state
            .owner_registry
            .create_owner_with_workspace(
                label.to_string(),
                self.workspace_dir.clone(),
                0,
                "http://127.0.0.1:3001".to_string(),
                Some(self.workspace_id.clone()),
                TemporaryKind::DefaultStartup,
            )
            .expect("the holder owner mints");
        owner
    }

    /// Spawn a real resident runtime for the fixture session, exactly as the
    /// session-prepare path would have.
    fn spawn_stub_runtime(&self, session_id: &str, owner: &OwnerId) -> RuntimeTarget {
        let target = RuntimeTarget::with_owner(
            self.workspace_id.clone(),
            session_id.to_string(),
            format!("instance-{session_id}"),
            owner.as_str(),
            0,
        );
        let spec = self.stub_spec(&self.workspace_dir);
        self.state
            .runtimes
            .spawn(target.clone(), spec)
            .expect("the stub runtime spawns");
        target
    }

    /// A legacy/anonymous runtime: live, but with no owner to take over from
    /// (the one reuse decision that still has to refuse).
    fn spawn_ownerless_stub_runtime(&self, session_id: &str) -> RuntimeTarget {
        let target = RuntimeTarget::new(
            self.workspace_id.clone(),
            session_id.to_string(),
            format!("instance-{session_id}"),
        );
        let spec = self.stub_spec(&self.workspace_dir);
        self.state
            .runtimes
            .spawn(target.clone(), spec)
            .expect("the stub runtime spawns");
        target
    }
}

/// The Open dialog entry takes a held project over (design §5/§6 — the same
/// contract as the session-prepare entry, so one situation has one behavior):
/// window B opens a session a live window A holds → the runtime rebinds to B, B's
/// window opens on the existing process (Rebind, never a second writer), nothing
/// is focused, no second runtime spawns, and `project_control_changed` tells A to
/// flip to a read-only mirror.
#[tokio::test(flavor = "multi_thread")]
async fn open_workspace_takes_a_live_holders_session_over() {
    let fixture = Fixture::boot().await;
    let base = format!("native-workspace-{}", fixture.workspace_id);
    let holder = fixture.live_owner(&base);
    let existing = fixture.spawn_stub_runtime("saved", &holder);
    let mut events = fixture.state.host_events.subscribe_for_tests();

    let mut args = fixture.open_args();
    args["sessionPath"] = json!(fixture.session_file.to_string_lossy());
    let result = fixture
        .dispatch("open_workspace", args)
        .await
        .expect("the requesting window takes the held session over");

    assert!(
        result.get("focusedExisting").is_none(),
        "a take-over answers with the target, never a focus bounce: {result}"
    );
    assert_eq!(result["sessionId"], json!("saved"));
    assert!(
        fixture.surface.focused().is_empty(),
        "control moves instead of focusing the holder's window"
    );
    let opened = fixture.surface.opened();
    assert_eq!(
        opened.len(),
        1,
        "the requesting window opens on the taken-over runtime"
    );
    assert_eq!(opened[0].0.session_id, "saved");
    assert_eq!(
        opened[0].0.instance_id, existing.instance_id,
        "the same instance is reused, never duplicated"
    );
    let running = fixture.state.runtimes.running_targets();
    assert_eq!(running.len(), 1, "no second runtime for a live holder");
    assert_eq!(running[0].instance_id, existing.instance_id);
    assert_eq!(
        running[0].owner_id.as_deref(),
        Some(opened[0].1.as_str()),
        "the runtime is rebound to the requesting window's owner"
    );
    assert_ne!(
        running[0].owner_id.as_deref(),
        Some(holder.as_str()),
        "the deposed window no longer holds the runtime"
    );
    assert!(
        fixture
            .state
            .runtimes
            .is_mirror(&running[0], holder.as_str()),
        "the deposed window keeps read-only visibility as a mirror"
    );

    let mut control_event = None;
    for _ in 0..64 {
        match tokio::time::timeout(std::time::Duration::from_secs(5), events.recv()).await {
            Ok(Ok(event)) => {
                if event.value["type"] == "project_control_changed" {
                    control_event = Some(event.value);
                    break;
                }
            }
            _ => break,
        }
    }
    let control_event = control_event.expect("the take-over is broadcast to the windows");
    assert_eq!(control_event["workspaceId"], json!(fixture.workspace_id));
    assert_eq!(control_event["sessionId"], json!("saved"));
    assert_eq!(control_event["fromOwner"], json!(holder.as_str()));
    assert_eq!(control_event["toOwner"], json!(opened[0].1));
}

/// A detached holder's runtime is reattached to a fresh owner and the window
/// opens on the existing process: instance count and identity unchanged
/// (spec §6.2 Rebind branch).
#[tokio::test(flavor = "multi_thread")]
async fn open_workspace_reattaches_a_detached_holders_runtime() {
    let fixture = Fixture::boot().await;
    let holder = fixture.live_owner("native-landing");
    let existing = fixture.spawn_stub_runtime("saved", &holder);
    fixture.state.owner_registry.detach_owner(&holder);

    let mut args = fixture.open_args();
    args["sessionPath"] = json!(fixture.session_file.to_string_lossy());
    let result = fixture
        .dispatch("open_workspace", args)
        .await
        .expect("the op succeeds by reattaching");

    assert_eq!(result["sessionId"], json!("saved"));
    let running = fixture.state.runtimes.running_targets();
    assert_eq!(running.len(), 1, "the runtime is reused, not duplicated");
    assert_eq!(running[0].session_id, "saved", "identity did not drift");
    assert_eq!(
        running[0].instance_id, existing.instance_id,
        "the same instance is reused"
    );
    let opened = fixture.surface.opened();
    assert_eq!(opened.len(), 1, "the window opens on the reused runtime");
    assert_eq!(opened[0].0.session_id, "saved");
    assert_eq!(opened[0].0.instance_id, existing.instance_id);
    assert_eq!(
        opened[0].2,
        format!("native-workspace-{}", fixture.workspace_id),
        "A2 receives the daemon-allocated label (§6.1)"
    );
    assert_ne!(
        opened[0].1,
        existing.owner_id.clone().unwrap_or_default(),
        "the window belongs to the freshly minted owner"
    );
}

/// Multi-window §6.1 (MW-2): the daemon is the workspace-label authority — a
/// second window for the same workspace gets the `-2` suffix, its own owner
/// and its own runtime, and the label threads through A2 to the window open.
#[tokio::test(flavor = "multi_thread")]
async fn open_workspace_allocates_suffixed_labels_for_a_second_same_workspace_window() {
    let fixture = Fixture::boot().await;
    let base = format!("native-workspace-{}", fixture.workspace_id);

    fixture
        .dispatch("open_workspace", fixture.open_args())
        .await
        .expect("the first open succeeds");
    fixture
        .dispatch("open_workspace", fixture.open_args())
        .await
        .expect("the second open succeeds despite the shared base label");

    let running = fixture.state.runtimes.running_targets();
    assert_eq!(running.len(), 2, "one runtime per window");
    assert_ne!(running[0].session_id, running[1].session_id);
    let opened = fixture.surface.opened();
    assert_eq!(opened.len(), 2, "both windows opened");
    let labels: Vec<&str> = opened.iter().map(|(_, _, label)| label.as_str()).collect();
    assert!(
        labels.contains(&base.as_str()),
        "the first window gets the base label: {labels:?}"
    );
    assert!(
        labels.contains(&format!("{base}-2").as_str()),
        "the second window gets the -2 suffix: {labels:?}"
    );
    assert_ne!(opened[0].1, opened[1].1, "each window has its own owner");
}

/// Mint-first rollback (§6.2 MW-2): a refused open revokes the just-minted owner
/// and releases its label. The refusal that survives the take-over policy is a
/// live runtime with no owner to hand control from — a live *holder* is taken
/// over now, so only the legacy/anonymous shape can still refuse.
#[tokio::test(flavor = "multi_thread")]
async fn open_workspace_blocked_revokes_the_minted_owner_and_releases_its_label() {
    let fixture = Fixture::boot().await;
    let base = format!("native-workspace-{}", fixture.workspace_id);
    fixture.spawn_ownerless_stub_runtime("saved");

    let mut args = fixture.open_args();
    args["sessionPath"] = json!(fixture.session_file.to_string_lossy());
    let error = fixture
        .dispatch("open_workspace", args)
        .await
        .expect_err("a runtime with no owner cannot be handed over");
    assert_eq!(
        error, "session saved has no owning window to take over from",
        "the refusal names the reason"
    );
    assert_eq!(
        fixture.state.runtimes.running_targets().len(),
        1,
        "the ownerless runtime is untouched, not duplicated"
    );
    assert!(
        fixture.surface.opened().is_empty(),
        "the refusal opens no window"
    );
    assert!(
        fixture.state.owner_registry.mirror_snapshot().is_empty(),
        "the minted owner is revoked, not leaked: {:?}",
        fixture.state.owner_registry.mirror_snapshot()
    );

    // Label authority survived the rollback: nothing occupies the base, so the
    // next allocation takes it again.
    fixture
        .dispatch("open_workspace", fixture.open_args())
        .await
        .expect("a later fresh open still allocates");
    let opened = fixture.surface.opened();
    assert_eq!(opened.len(), 1);
    assert_eq!(opened[0].2, base, "the revoked owner's label is free again");
}

/// MW-2: the fail-closed identity refusal (`PrepareReuse::Unproven`) is also a
/// refusal, so it revokes the just-minted owner and releases its label — no
/// window, no second writer for a history whose holder the host cannot prove.
#[tokio::test(flavor = "multi_thread")]
async fn open_workspace_unproven_identity_revokes_the_minted_owner() {
    let fixture = Fixture::boot().await;
    let base = format!("native-workspace-{}", fixture.workspace_id);
    // A live runtime of this workspace under a provisional session id: it has
    // written no JSONL yet, so the host cannot prove which file it writes and
    // the requested history may be exactly that one.
    let holder = fixture.live_owner(&format!("{base}-holder"));
    fixture.spawn_stub_runtime("session-provisional", &holder);

    let mut args = fixture.open_args();
    args["sessionPath"] = json!(fixture.session_file.to_string_lossy());
    let error = fixture
        .dispatch("open_workspace", args)
        .await
        .expect_err("an unprovable holder refuses the open (fail closed)");
    assert_eq!(
        error, "runtime identity for this session is unverified; retry",
        "the refusal names the retryable reason"
    );
    assert_eq!(
        fixture.state.runtimes.running_targets().len(),
        1,
        "nothing new spawned for a refused history"
    );
    assert!(
        fixture.surface.opened().is_empty(),
        "the refusal opens no window"
    );
    assert!(
        fixture
            .state
            .owner_registry
            .owner_for_label(&base)
            .is_none(),
        "the minted owner is revoked, not leaked: {:?}",
        fixture.state.owner_registry.mirror_snapshot()
    );

    // Label authority survived the rollback: nothing occupies the base, so the
    // next allocation takes it again.
    fixture
        .dispatch("open_workspace", fixture.open_args())
        .await
        .expect("a later fresh open still allocates");
    assert_eq!(
        fixture.surface.opened()[0].2,
        base,
        "the revoked owner's label is free again"
    );
}

/// Multi-window §6.1: two concurrent opens of one workspace both succeed —
/// the registry's label collision is retried onto the next suffix instead of
/// failing with "window label is already owned", and no runtime is lost.
#[tokio::test(flavor = "multi_thread")]
async fn concurrent_same_workspace_opens_settle_on_distinct_labels() {
    let fixture = Fixture::boot().await;

    let (first, second) = tokio::join!(
        fixture.dispatch("open_workspace", fixture.open_args()),
        fixture.dispatch("open_workspace", fixture.open_args()),
    );
    first.expect("the base-label winner succeeds");
    second.expect("the loser retries onto a suffix instead of erroring");

    assert_eq!(
        fixture.state.runtimes.running_targets().len(),
        2,
        "both opens kept their runtimes"
    );
    let opened = fixture.surface.opened();
    let labels: std::collections::HashSet<&str> =
        opened.iter().map(|(_, _, label)| label.as_str()).collect();
    assert_eq!(labels.len(), 2, "the labels are distinct: {opened:?}");
}

/// A session file whose header workspace is not the target workspace fails
/// closed — no spawn (spec §6.2 step 1).
#[tokio::test(flavor = "multi_thread")]
async fn open_workspace_fails_closed_on_a_foreign_session_path() {
    let fixture = Fixture::boot().await;
    let foreign_dir = fixture._temp.path().join("other-workspace");
    std::fs::create_dir_all(&foreign_dir).expect("foreign dir");
    let foreign_dir = foreign_dir.canonicalize().expect("canonical foreign dir");
    let foreign_session = fixture._temp.path().join("foreign.jsonl");
    std::fs::write(
        &foreign_session,
        format!(
            "{}\n{}\n",
            json!({
                "type": "session",
                "id": "foreign",
                "cwd": foreign_dir.to_string_lossy(),
            }),
            json!({ "type": "message", "message": { "role": "user", "content": "elsewhere" } }),
        ),
    )
    .expect("foreign session fixture");

    let mut args = fixture.open_args();
    args["sessionPath"] = json!(foreign_session.to_string_lossy());
    let error = fixture
        .dispatch("open_workspace", args)
        .await
        .expect_err("a misowned session path is refused");

    assert_eq!(error, "Selected session is outside the target workspace");
    assert!(
        fixture.state.runtimes.running_targets().is_empty(),
        "nothing spawned for a refused path"
    );
}

/// Without a sessionPath the op keeps its fresh-spawn behavior: one new
/// runtime, a minted owner, a window open (the "no identity to resolve" arm).
#[tokio::test(flavor = "multi_thread")]
async fn open_workspace_without_a_session_still_spawns_fresh() {
    let fixture = Fixture::boot().await;

    let result = fixture
        .dispatch("open_workspace", fixture.open_args())
        .await
        .expect("the fresh open succeeds");

    let running = fixture.state.runtimes.running_targets();
    assert_eq!(running.len(), 1, "a fresh runtime spawned");
    assert_eq!(
        result["sessionId"],
        json!(running[0].session_id),
        "the response reports the spawned session"
    );
    assert_eq!(fixture.surface.opened().len(), 1, "the window opened");
}

// ---------------------------------------------------------------------------
// Slice 4: the in-window prepare entry takes a live holder's session over
// (design §5/§6) instead of bouncing the requester to the holder's window.
// ---------------------------------------------------------------------------

/// A second window's prepare for a session a live holder owns takes control:
/// the runtime changes hands — owner and generation together — the deposed
/// window is told through `project_control_changed`, and nothing is focused,
/// opened or duplicated.
#[tokio::test(flavor = "multi_thread")]
async fn prepare_takes_over_a_live_holders_session() {
    let fixture = Fixture::boot().await;
    let base = format!("native-workspace-{}", fixture.workspace_id);
    let holder = fixture.live_owner(&base);
    let existing = fixture.spawn_stub_runtime("saved", &holder);
    let requester = fixture.live_owner(&format!("{base}-2"));
    let mut events = fixture.state.host_events.subscribe_for_tests();

    let result = fixture
        .dispatch_as(
            fixture.native_ctx(&requester),
            "workspace_target_prepare",
            json!({
                "targetCwd": fixture.workspace_dir.to_string_lossy(),
                "sessionPath": fixture.session_file.to_string_lossy(),
            }),
        )
        .await
        .expect("the second window takes the session over");

    assert!(
        result.get("focusedExisting").is_none(),
        "a take-over answers with the prepared target, never a focus bounce: {result}"
    );
    assert_eq!(result["targetSessionId"], json!("saved"));
    let generation = result["transitionGeneration"]
        .as_u64()
        .expect("a take-over prepares a real transition");
    assert_eq!(
        fixture.surface.focused(),
        Vec::<String>::new(),
        "no window is focused any more: control moves instead of bouncing"
    );
    assert!(
        fixture.surface.opened().is_empty(),
        "prepare never opens a window"
    );
    let running = fixture.state.runtimes.running_targets();
    assert_eq!(
        running.len(),
        1,
        "the runtime is handed over, not duplicated"
    );
    assert_eq!(
        running[0].instance_id, existing.instance_id,
        "the same instance survives the take-over"
    );
    assert_eq!(
        running[0].owner_id.as_deref(),
        Some(requester.as_str()),
        "the runtime is rebound to the requesting window's owner"
    );
    assert_eq!(running[0].workspace_generation, generation);

    let mut control_event = None;
    for _ in 0..64 {
        match tokio::time::timeout(std::time::Duration::from_secs(5), events.recv()).await {
            Ok(Ok(event)) => {
                if event.value["type"] == "project_control_changed" {
                    control_event = Some(event.value);
                    break;
                }
            }
            _ => break,
        }
    }
    let control_event = control_event.expect("the take-over is broadcast to the windows");
    assert_eq!(control_event["workspaceId"], json!(fixture.workspace_id));
    assert_eq!(control_event["sessionId"], json!("saved"));
    assert_eq!(control_event["fromOwner"], json!(holder.as_str()));
    assert_eq!(control_event["toOwner"], json!(requester.as_str()));
}

/// A holder that detached before the prepare is reattached through the plain
/// Rebind arm: same instance, re-owned at the prepared generation, no focus and
/// no take-over broadcast (nothing was displaced).
#[tokio::test(flavor = "multi_thread")]
async fn prepare_reattaches_a_detached_holders_session() {
    let fixture = Fixture::boot().await;
    let base = format!("native-workspace-{}", fixture.workspace_id);
    let holder = fixture.live_owner(&base);
    let existing = fixture.spawn_stub_runtime("saved", &holder);
    let requester = fixture.live_owner(&format!("{base}-2"));
    fixture.state.owner_registry.detach_owner(&holder);
    let mut events = fixture.state.host_events.subscribe_for_tests();

    let result = fixture
        .dispatch_as(
            fixture.native_ctx(&requester),
            "workspace_target_prepare",
            json!({
                "targetCwd": fixture.workspace_dir.to_string_lossy(),
                "sessionPath": fixture.session_file.to_string_lossy(),
            }),
        )
        .await
        .expect("the detached holder's runtime is reattached");

    let generation = result["transitionGeneration"]
        .as_u64()
        .expect("a reattach prepares a real transition");
    assert!(result.get("focusedExisting").is_none(), "{result}");
    assert_eq!(result["targetSessionId"], json!("saved"));
    let running = fixture.state.runtimes.running_targets();
    assert_eq!(running.len(), 1, "the runtime is reused, not duplicated");
    assert_eq!(
        running[0].instance_id, existing.instance_id,
        "the same instance survives the reattach"
    );
    assert_eq!(running[0].owner_id.as_deref(), Some(requester.as_str()));
    assert_eq!(running[0].workspace_generation, generation);
    assert!(
        fixture.surface.focused().is_empty(),
        "a detached holder has no window to focus"
    );
    while let Ok(Ok(event)) =
        tokio::time::timeout(std::time::Duration::from_millis(200), events.recv()).await
    {
        assert_ne!(
            event.value["type"], "project_control_changed",
            "a reattach displaces nobody, so nothing is broadcast: {}",
            event.value
        );
    }
}

/// Design §6 (N-window semantics): the owner mint has no fixed cap. The first
/// four windows of a workspace keep the `-`/`-2`/`-3`/`-4` labels persisted
/// window labels already use; a 5th and 6th still get their own owner and
/// label instead of being refused, so every window can enter the take-over
/// system.
#[tokio::test(flavor = "multi_thread")]
async fn one_workspace_mints_window_owners_past_the_fourth() {
    let fixture = Fixture::boot().await;
    let base = format!("native-workspace-{}", fixture.workspace_id);

    for index in 1..=6 {
        fixture
            .dispatch("open_workspace", fixture.open_args())
            .await
            .unwrap_or_else(|error| panic!("window {index} mints its own owner: {error}"));
    }

    let opened = fixture.surface.opened();
    assert_eq!(opened.len(), 6, "every window opened: {opened:?}");
    let owners: std::collections::HashSet<&str> =
        opened.iter().map(|(_, owner, _)| owner.as_str()).collect();
    assert_eq!(owners.len(), 6, "six distinct owners: {opened:?}");
    let labels: Vec<&str> = opened.iter().map(|(_, _, label)| label.as_str()).collect();
    assert_eq!(
        labels[..4],
        [
            base.as_str(),
            &format!("{base}-2"),
            &format!("{base}-3"),
            &format!("{base}-4")
        ],
        "the first four suffixes are unchanged: {labels:?}"
    );
    assert!(
        !labels[..4].contains(&labels[4]) && !labels[..5].contains(&labels[5]),
        "past the fourth the labels keep advancing: {labels:?}"
    );
}

/// Design §6: the 5th window of a project is a full member of the take-over
/// system — it takes a session over from the 1st window like any other.
#[tokio::test(flavor = "multi_thread")]
async fn the_fifth_window_takes_a_session_over_from_the_first() {
    let fixture = Fixture::boot().await;
    for _ in 0..5 {
        fixture
            .dispatch("open_workspace", fixture.open_args())
            .await
            .expect("five windows of one workspace mint owners");
    }
    let opened = fixture.surface.opened();
    let first_owner = OwnerId::from_string(opened[0].1.clone());
    let fifth_owner = OwnerId::from_string(opened[4].1.clone());
    assert_ne!(first_owner, fifth_owner);
    let resident = fixture.spawn_stub_runtime("saved", &first_owner);

    let prepared = fixture
        .dispatch_as(
            fixture.native_ctx(&fifth_owner),
            "workspace_target_prepare",
            json!({
                "targetCwd": fixture.workspace_dir.to_string_lossy(),
                "sessionPath": fixture.session_file.to_string_lossy(),
            }),
        )
        .await
        .expect("the fifth window takes the first window's session over");
    assert_eq!(prepared["targetSessionId"], "saved", "{prepared}");
    assert!(
        prepared.get("focusedExisting").is_none(),
        "the take-over answers with the prepared target: {prepared}"
    );
    let taken = fixture
        .state
        .runtimes
        .target_for_session_id("saved")
        .expect("the taken session keeps its runtime");
    assert_eq!(taken.instance_id, resident.instance_id);
    assert_eq!(taken.owner_id.as_deref(), Some(fifth_owner.as_str()));
}
