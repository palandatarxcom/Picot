#![cfg_attr(not(test), allow(dead_code))]

use crate::daemon::app_surface::PaneOp;
use crate::git_service::GitService;
use crate::host_capability::HostCapabilityStore;
use crate::host_control::{ControlHandler, HostEventSink, ProgressSink, VerifiedClientContext};
use crate::host_data::{
    jsonl_file_size, session_history_mode_for_bytes, HostDataError, HostDataPlane,
    SessionSearchResult, WorkspaceSessionBucketResult,
};
use crate::host_router::{HostClientContext, HostRouter, RoutedAction, PROTOCOL_VERSION};
use crate::metadata_store::SharedMetadataStore;
use crate::native_pi_manager::NativePiManager;
use crate::remote_auth::RemoteAuth;
use crate::runtime_coordinator::RuntimeTarget;
use crate::session_page_service::{
    ColdOrUnknownResolver, LeafResolution, LeafResolveCtx, LeafResolver, LeafSnapshot, PageCall,
    PageCallMode, PagePrincipal, PageServiceConfig, SessionPageService, TreeCall,
};
use crate::transport_limits::{PayloadKind, HTTP_DEFAULT_BODY_BYTES, WS_PHYSICAL_FRAME_BYTES};
use crate::window_owner::WindowOwnerRegistry;
use axum::body::{Body, Bytes};
use axum::extract::ws::{Message, WebSocketUpgrade};
use axum::extract::Query;
use axum::extract::{DefaultBodyLimit, Json, State};
use axum::http::header::{CACHE_CONTROL, CONTENT_DISPOSITION, CONTENT_TYPE, PRAGMA};
use axum::http::HeaderMap;
use axum::http::HeaderValue;
use axum::http::StatusCode;
use axum::response::IntoResponse;
use axum::response::Response;
use axum::routing::{any, get, post};
use axum::Router;
use futures_util::{SinkExt, StreamExt};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::convert::Infallible;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tokio::sync::{oneshot, watch, Semaphore};
use tower::ServiceBuilder;
use tower_http::services::ServeDir;
use tower_http::set_header::SetResponseHeaderLayer;

const MAX_HTTP_BODY_BYTES: usize = HTTP_DEFAULT_BODY_BYTES;

/// Child-webview pane rectangle, in logical pixels.
///
/// `Serialize`/`Deserialize` since Task 5: the rectangle travels inside a
/// forwarded `pane` op, and the two modes must move the same value across the
/// process boundary (plan D2).
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
pub struct PaneRect {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

/// Async forwarder behind the seven `browser_pane_*` data-plane ops.
///
/// The child webviews, their window labels and their events live in the app
/// process (the app package's `browser_pane::BrowserPaneRuntime`), so the host
/// crate stays free of Tauri (plan D1) and *never* holds the runtime itself:
/// every op travels to the app as one `app_surface_request { op: "pane" }`
/// frame and is executed there (review B1 — the seven `browser_pane_*` ops were
/// a dead end in external mode). A host without a forwarder answers
/// `unavailable`, exactly as a process with no WebView did before.
///
/// This is the only pane path: the in-process `PaneSurface` trait slot it once
/// deferred to was deleted (follow-up #6) — production never installed it, so
/// it could only mask this forwarding path in tests.
#[async_trait::async_trait]
pub trait PaneForwarder: Send + Sync {
    /// Run one child-webview op app-side; `Err` carries the app's message.
    async fn forward_pane(&self, op: PaneOp) -> Result<Value, String>;
}

/// Notification-click forwarding (multi-window §7).
///
/// Every client still receives the `notification_activated` broadcast (a
/// plain browser tab has no app process to decide for it), but inside the app
/// exactly one window may move: the decision needs the app's window facts
/// (ledger, live routes, focus stamps), so the click is forwarded over this
/// seam and routed there. A host without a forwarder keeps the broadcast-only
/// behavior — no window moves app-side, which is today's single-window norm.
#[async_trait::async_trait]
pub trait NotificationForwarder: Send + Sync {
    /// Carry one activation over, with the payload exactly as broadcast.
    async fn notification_activated(&self, payload: Value) -> Result<(), String>;
}
// JSON string escaping can inflate each payload byte up to sixfold
// (\uXXXX); the semantic paste bound in paste_offload stays authoritative,
// so the transport limit only needs headroom for the encoded form.
const MAX_PASTE_BODY_BYTES: usize = crate::paste_offload::MAX_PASTE_BYTES * 6 + 64 * 1024;
const MAX_WS_MESSAGE_BYTES: usize = WS_PHYSICAL_FRAME_BYTES;
const MAX_CONCURRENT_SESSION_SCANS: usize = 2;
const MAX_CONCURRENT_SESSION_PAGE_READS: usize = 2;
/// Wall-clock bound for one page request's reverse scan; a scan that runs
/// longer returns an explicit in-progress continuation instead of stalling.
const SESSION_PAGE_WAIT_BUDGET: Duration = Duration::from_secs(2);
const SESSION_PAGE_OPERATION: &str = "read_session_messages_page";
const SESSION_TREE_META_OPERATION: &str = "read_session_tree_meta";
/// Directed read budget for one runtime's context projection.
const CONTEXT_PROJECTION_TIMEOUT: Duration = Duration::from_secs(10);
/// Token typing re-requests on a 20ms debounce and a client abort does not stop
/// host work, so mention walks need their own small gate: sharing the session
/// scan permits would let keystrokes stall the sidebar.
const MAX_CONCURRENT_MENTION_SCANS: usize = 3;

/// The address every listener binds: loopback, unconditionally.
///
/// Phase 1 makes the bind policy a constant (plan B5, spec §3.1/§4.4): the
/// host must never listen on LAN or the public internet, so the retired
/// `mobile.lanAccessEnabled` opt-in is not read at all — a row left in SQLite by
/// an older install is ignored, never migrated (no backward compatibility).
/// Remote access in Phase 2 goes through the daemon's **outbound** relay +
/// E2EE (§4.4), never through a widened bind.
const BIND_ADDRESS: std::net::IpAddr = std::net::IpAddr::V4(std::net::Ipv4Addr::LOCALHOST);

/// Fingerprints the static bundle by (path, size, mtime) of every file under
/// `static_dir`, without reading file contents — cheap enough to run once on
/// every server startup even for a bundle with vendored JS/fonts/images, and
/// still changes on every real build (build tooling always rewrites file
/// mtimes). Used to version the URL prefix static assets are served under;
/// see the comment at its call site for why the version string alone isn't
/// enough.
fn fingerprint_static_dir(static_dir: &std::path::Path) -> String {
    use sha2::{Digest, Sha256};
    fn walk(dir: &std::path::Path, out: &mut Vec<PathBuf>) {
        let Ok(entries) = fs::read_dir(dir) else {
            return;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            if path.is_dir() {
                walk(&path, out);
            } else {
                out.push(path);
            }
        }
    }
    let mut files = Vec::new();
    walk(static_dir, &mut files);
    files.sort();

    let mut hasher = Sha256::new();
    for path in &files {
        let Ok(meta) = fs::metadata(path) else {
            continue;
        };
        if let Ok(relative) = path.strip_prefix(static_dir) {
            hasher.update(relative.to_string_lossy().as_bytes());
        }
        hasher.update(meta.len().to_le_bytes());
        if let Ok(modified) = meta.modified() {
            if let Ok(since_epoch) = modified.duration_since(std::time::UNIX_EPOCH) {
                hasher.update(since_epoch.as_millis().to_le_bytes());
            }
        }
    }
    hex::encode(&hasher.finalize()[..8])
}

/// Per-connection cancellation: flipping it stops queued page permits and
/// in-flight scans, and makes the spawned request task discard its reply.
#[derive(Clone)]
struct ConnectionCancel {
    flag: Arc<AtomicBool>,
    sender: Arc<watch::Sender<bool>>,
}

impl ConnectionCancel {
    fn new() -> Self {
        let (sender, _) = watch::channel(false);
        Self {
            flag: Arc::new(AtomicBool::new(false)),
            sender: Arc::new(sender),
        }
    }

    fn cancel(&self) {
        self.flag.store(true, Ordering::SeqCst);
        self.sender.send_replace(true);
    }

    fn is_cancelled(&self) -> bool {
        self.flag.load(Ordering::SeqCst)
    }

    fn flag(&self) -> Arc<AtomicBool> {
        Arc::clone(&self.flag)
    }

    fn subscribe(&self) -> watch::Receiver<bool> {
        self.sender.subscribe()
    }
}

async fn wait_connection_cancelled(mut receiver: watch::Receiver<bool>) {
    loop {
        if *receiver.borrow() {
            return;
        }
        if receiver.changed().await.is_err() {
            return;
        }
    }
}

pub(crate) struct HostState {
    router: Mutex<HostRouter>,
    static_dir: PathBuf,
    #[allow(dead_code)]
    desktop_capabilities: Mutex<HostCapabilityStore>,
    owner_registry: Mutex<Option<Arc<WindowOwnerRegistry>>>,
    /// The host's only pane path: forward each `browser_pane_*` op to the
    /// app's `AppSurface::pane` (review B1). Set with the control handler.
    pane_forwarder: Mutex<Option<Arc<dyn PaneForwarder>>>,
    /// Notification-click forwarding (multi-window §7): set with the control
    /// handler, beside the pane forwarder.
    notification_forwarder: Mutex<Option<Arc<dyn NotificationForwarder>>>,
    officecli_watches: Mutex<Option<Arc<crate::officecli_watch::OfficecliWatchRuntime>>>,
    runtimes: NativePiManager,
    auth: Arc<Mutex<RemoteAuth>>,
    data: HostDataPlane,
    page_service: Arc<SessionPageService>,
    session_scan_permits: Arc<Semaphore>,
    /// Bounded blocking work slots for reverse history page reads.
    session_page_permits: Arc<Semaphore>,
    /// Native Office preview permits: at most two candidate conversions may
    /// hold input bytes, read, detect, or parse at once (spec 2026-09-17).
    preview_permits: Arc<Semaphore>,
    /// Open chunked preview reads: each handle holds one fd until close or
    /// connection teardown releases it.
    file_streams: crate::file_stream::FileStreamRegistry,
    index_html: Mutex<String>,
    control_handler: Mutex<Option<ControlHandler>>,
    git_service: Mutex<Option<Arc<GitService>>>,
    host_events: HostEventSink,
    ephemeral_hub: Mutex<Option<crate::host_ephemeral::SharedEphemeralHub>>,
    terminal_manager: Mutex<Option<Arc<crate::terminal_manager::TerminalManager>>>,
    oauth: Arc<Mutex<crate::oauth_manager::OAuthManager>>,
    mcp_login: crate::mcp_login_runner::McpLoginRunner,
    /// P4-d: one-shot TTL'd export tokens backing `session_export`.
    session_exports: crate::host_data::SessionExportRegistry,
    /// D8: anonymous client-class hit counts for the retired `/api/rpc`
    /// surface (no per-user/per-token dimensions).
    legacy_rpc_gone_hits: Mutex<HashMap<String, u64>>,
    /// Test seam: pins the agent root so subagents scans stay inside the test
    /// fixture instead of the real Pi agent directory. Production never sets it.
    agent_root_override: Mutex<Option<PathBuf>>,
    /// Port the host listener bound; stored after `start` binds because the
    /// OS assigns it. Mobile entry URLs are built from this.
    host_port: std::sync::atomic::AtomicU16,
    /// Live kickable sessions per paired device (plan T10/D15): the registry
    /// `remote_device_revoke` flips to tear a revoked device's sessions down.
    remote_devices: Arc<RemoteDeviceSessions>,
}

/// The device→sessions kick registry behind `remote_device_revoke` (plan
/// T10, spec §2.9): every remote-authenticated session registers a lease
/// whose watch flips on revocation; the session loop then exits through the
/// same teardown path a socket close takes. Dropping the lease unregisters.
#[derive(Default)]
struct RemoteDeviceSessions {
    inner: std::sync::Mutex<HashMap<String, Vec<watch::Sender<bool>>>>,
}

impl RemoteDeviceSessions {
    fn register(self: &Arc<Self>, device_id: &str) -> RemoteDeviceLease {
        let (sender, receiver) = watch::channel(false);
        self.inner
            .lock()
            .expect("remote device registry lock poisoned")
            .entry(device_id.to_owned())
            .or_default()
            .push(sender.clone());
        RemoteDeviceLease {
            device_id: device_id.to_owned(),
            sender,
            receiver,
            registry: Arc::clone(self),
        }
    }

    /// Flip every registered lease of `device_id`; returns how many live
    /// sessions were kicked (0 for an unknown device — a no-op revoke).
    fn kick(&self, device_id: &str) -> usize {
        match self
            .inner
            .lock()
            .expect("remote device registry lock poisoned")
            .remove(device_id)
        {
            Some(senders) => {
                for sender in &senders {
                    let _ = sender.send(true);
                }
                senders.len()
            }
            None => 0,
        }
    }

    fn session_count(&self, device_id: &str) -> usize {
        self.inner
            .lock()
            .expect("remote device registry lock poisoned")
            .get(device_id)
            .map_or(0, Vec::len)
    }
}

/// One registered remote session's kick signal. Holding it keeps the session
/// registered; dropping it (when `run_session` returns) unregisters.
struct RemoteDeviceLease {
    device_id: String,
    sender: watch::Sender<bool>,
    receiver: watch::Receiver<bool>,
    registry: Arc<RemoteDeviceSessions>,
}

impl RemoteDeviceLease {
    /// Resolve once the device is revoked (the watch flips to true).
    async fn kicked(&mut self) {
        let _ = self.receiver.changed().await;
    }
}

impl Drop for RemoteDeviceLease {
    fn drop(&mut self) {
        if let Ok(mut registry) = self.registry.inner.lock() {
            if let Some(senders) = registry.get_mut(&self.device_id) {
                senders.retain(|sender| !sender.same_channel(&self.sender));
                if senders.is_empty() {
                    registry.remove(&self.device_id);
                }
            }
        }
    }
}

pub struct HostServer {
    origin: String,
    /// The listener's **real** bound address.
    ///
    /// Kept next to `origin` because the two differ under a widened bind: the
    /// retired LAN branch put `0.0.0.0` in this field but normalized `origin`
    /// to `127.0.0.1` (window URLs must never carry an unspecified host), so
    /// `origin` alone cannot tell the two bind policies apart. This field is
    /// where the policy is observable — the Task 6 regression test asserts it
    /// is loopback (`plan B5`).
    bound_addr: std::net::SocketAddr,
    /// The serve task's stop signal. Behind a mutex (not a plain `Option`) so a
    /// `&self` caller can request shutdown: the daemon owns `Arc<HostServer>`
    /// and cannot consume it (`daemon::DaemonState::shutdown_graceful`).
    shutdown: Mutex<Option<oneshot::Sender<()>>>,
    state: Arc<HostState>,
}

/// macOS attributes UN notifications to a bundle identifier. The host server
/// never sees the Tauri config, so main.rs publishes the running build's own
/// identifier here (`picot`, `picot.dev`, `picot.internal`); unset callers
/// (tests, hostless runs) fall back to the production identifier.
static NOTIFICATION_BUNDLE_ID: OnceLock<String> = OnceLock::new();

/// Publish the running build's bundle identifier for OS notifications.
pub fn set_notification_bundle_identifier(identifier: impl Into<String>) {
    let _ = NOTIFICATION_BUNDLE_ID.set(identifier.into());
}

fn notification_bundle_identifier() -> &'static str {
    NOTIFICATION_BUNDLE_ID
        .get()
        .map(String::as_str)
        .unwrap_or("com.palandata.picot")
}

impl HostServer {
    /// Advance OAuth generation when native runtime is created.
    pub fn runtime_started(&self) -> Result<u64, String> {
        self.state.mcp_login.abort_all();
        self.state
            .oauth
            .lock()
            .map_err(|_| "OAuth manager unavailable".to_owned())
            .map(|mut oauth| oauth.runtime_started())
    }

    /// Revoke OAuth operations when native runtime stops.
    pub fn runtime_stopped(&self) -> Result<(), String> {
        self.state.mcp_login.abort_all();
        self.state
            .oauth
            .lock()
            .map_err(|_| "OAuth manager unavailable".to_owned())
            .map(|mut oauth| oauth.runtime_stopped())
    }

    pub async fn start(
        static_dir: PathBuf,
        runtimes: NativePiManager,
        auth: Arc<Mutex<RemoteAuth>>,
        metadata: SharedMetadataStore,
    ) -> Result<Self, String> {
        // Pi's own write root (PI_CODING_AGENT_DIR aware): reading a different
        // root would hide every session a configured agent dir holds.
        let session_root = crate::pi_launch::resolve_pi_sessions_root();
        Self::start_with_session_root(static_dir, runtimes, auth, metadata, session_root).await
    }

    /// Same as [`Self::start`] with an explicit session root. Production
    /// resolves `~/.pi/agent/sessions`; tests inject a hermetic directory so
    /// the whole data plane (routing, auth, scan, parse) is provable without
    /// touching real session history.
    pub async fn start_with_session_root(
        static_dir: PathBuf,
        runtimes: NativePiManager,
        auth: Arc<Mutex<RemoteAuth>>,
        metadata: SharedMetadataStore,
        session_root: Option<PathBuf>,
    ) -> Result<Self, String> {
        // D4/LAN policy: removed in Task 6 — the bind is a loopback constant
        // (`BIND_ADDRESS`) and no preference is consulted. The shared metadata
        // store is still the data plane's, exactly as before.
        let mut data = HostDataPlane::new(metadata);
        if let Some(session_root) = session_root {
            data = data.with_session_root(session_root);
        }
        let (host_event_tx, _) = tokio::sync::broadcast::channel(256);
        let host_events = HostEventSink::new(host_event_tx);
        let oauth = Arc::new(Mutex::new(crate::oauth_manager::OAuthManager::default()));
        let mcp_login =
            crate::mcp_login_runner::McpLoginRunner::new(oauth.clone(), host_events.clone());
        let page_service = Arc::new(SessionPageService::new(
            data.clone(),
            PageServiceConfig::default(),
        ));
        let state = Arc::new(HostState {
            router: Mutex::new(HostRouter::new()),
            static_dir: static_dir.clone(),
            desktop_capabilities: Mutex::new(HostCapabilityStore::default()),
            owner_registry: Mutex::new(None),
            pane_forwarder: Mutex::new(None),
            notification_forwarder: Mutex::new(None),
            officecli_watches: Mutex::new(None),
            runtimes,
            auth,
            data,
            page_service,
            session_scan_permits: Arc::new(Semaphore::new(MAX_CONCURRENT_SESSION_SCANS)),
            session_page_permits: Arc::new(Semaphore::new(MAX_CONCURRENT_SESSION_PAGE_READS)),
            preview_permits: Arc::new(Semaphore::new(2)),
            file_streams: crate::file_stream::FileStreamRegistry::default(),
            index_html: Mutex::new(String::new()),
            control_handler: Mutex::new(None),
            git_service: Mutex::new(None),
            host_events: host_events.clone(),
            ephemeral_hub: Mutex::new(None),
            terminal_manager: Mutex::new(None),
            oauth,
            mcp_login,
            session_exports: crate::host_data::SessionExportRegistry::new(
                8,
                std::time::Duration::from_secs(300),
            ),
            legacy_rpc_gone_hits: Mutex::new(HashMap::new()),
            agent_root_override: Mutex::new(None),
            host_port: std::sync::atomic::AtomicU16::new(0),
            remote_devices: Arc::new(RemoteDeviceSessions::default()),
        });
        // Prewarm the cost-metrics cache in the background: one 90d scan at
        // startup parses every file the 7d/30d/90d chips can need, so the
        // first Settings → Usage open answers from cache instead of parsing
        // hundreds of MB of session jsonl on the request path. Guarded off
        // in test builds: the suite starts real servers against the user's
        // real session root, and a background full scan there starves the
        // timing-sensitive spawn/route tests of CPU.
        if !cfg!(test) {
            if let Some(session_root) = state.data.session_root_path() {
                let cache = state.data.cost_metrics_cache();
                std::thread::spawn(move || {
                    let Some(params) = crate::cost_compat::parse_cost_range_params(&[(
                        "range".to_string(),
                        "90d".to_string(),
                    )]) else {
                        return;
                    };
                    let _ = crate::cost_compat::scan_compat_cost_dashboard(
                        &session_root,
                        std::path::Path::new("/"),
                        &params,
                        chrono::Utc::now(),
                        Some(&cache),
                    );
                });
            }
        }
        let index = static_dir.join("index.html");
        // Serve this build's JS/CSS/HTML under a version-stamped path
        // (`/v/<version>/...`) and point index.html's `<base>` at it. The
        // `Cache-Control: no-store` headers below are meant to stop the
        // WebView from reusing stale assets across an auto-update +
        // relaunch (the host listens on a stable port across restarts), but
        // WebKit has been observed to keep serving a URL's very first
        // cached response indefinitely without ever revalidating it against
        // fresh headers. A version-scoped URL sidesteps that entirely: each
        // release is a guaranteed cache miss for every asset, no matter how
        // the WebView's cache behaves.
        // A version string alone isn't a reliable cache-busting key: a
        // hotfix or dev build can ship with the app version unchanged (no
        // version bump), which would leave the WebView's cache pinned to
        // stale assets exactly like the bug this route exists to avoid. A
        // content fingerprint changes on every real rebuild regardless of
        // whether anyone remembered to bump the version.
        let versioned_prefix = format!("/v/{}", fingerprint_static_dir(&static_dir));
        let index_html = fs::read_to_string(&index).unwrap_or_default().replacen(
            "<base href=\"/\" />",
            &format!("<base href=\"{versioned_prefix}/\" />"),
            1,
        );
        if let Ok(mut html) = state.index_html.lock() {
            *html = index_html.clone();
        }
        let index_fallback = tower::service_fn(move |_req: axum::extract::Request| {
            let html = index_html.clone();
            std::future::ready(Ok::<_, Infallible>(
                Response::builder()
                    .header(CONTENT_TYPE, "text/html; charset=utf-8")
                    .body(Body::from(html))
                    .expect("static index.html response is well-formed"),
            ))
        });
        let static_service = ServeDir::new(static_dir.clone()).fallback(index_fallback);
        // Always disable caching for the static bundle, not just in debug
        // builds: the host listens on a stable port across app restarts, so
        // after an auto-update + relaunch the WebView's HTTP cache would
        // otherwise keep serving the previous release's JS/CSS/HTML until a
        // manual hard reload.
        let static_service = ServiceBuilder::new()
            .layer(SetResponseHeaderLayer::overriding(
                CACHE_CONTROL,
                HeaderValue::from_static("no-store, no-cache, must-revalidate, max-age=0"),
            ))
            .layer(SetResponseHeaderLayer::overriding(
                PRAGMA,
                HeaderValue::from_static("no-cache"),
            ))
            .service(static_service);
        let versioned_service = ServiceBuilder::new()
            .layer(SetResponseHeaderLayer::overriding(
                CACHE_CONTROL,
                HeaderValue::from_static("no-store, no-cache, must-revalidate, max-age=0"),
            ))
            .layer(SetResponseHeaderLayer::overriding(
                PRAGMA,
                HeaderValue::from_static("no-cache"),
            ))
            .service(ServeDir::new(static_dir));
        let app = Router::new()
            .route("/health", get(health))
            .route("/api/health", get(health))
            .route("/api/pi-version", get(pi_version))
            // Retain only as authenticated compatibility facades for external
            // clients during migration; frontend production callers use v2.
            .route("/api/files", get(compat_files))
            .route("/api/sessions", get(compat_sessions))
            .route("/api/search", get(compat_search))
            .route("/api/cost-dashboard", get(compat_cost_dashboard))
            .route("/api/instances", get(compat_instances))
            .route("/api/home", get(compat_home))
            .route("/api/workspace-info", get(compat_workspace_info))
            .route("/api/workspace-sessions", get(compat_workspace_sessions))
            .route("/api/sessions/rename", post(compat_sessions_rename))
            .route(
                "/api/sessions/delete-batch",
                post(compat_sessions_delete_batch),
            )
            .route("/api/sessions/switch", post(compat_sessions_switch))
            .route("/api/sessions/{dir_name}/{file}", get(compat_session_file))
            .route("/api/workspace/open", post(compat_workspace_open))
            // Route-only compat: these surfaces have a v2 equivalent (data op or
            // control), so the HTTP entry stays an explicit 410 instead of a
            // silently diverging second implementation.
            .route("/api/files/content", any(api_gone))
            .route("/api/files/raw", any(api_gone))
            .route("/api/file-mentions", any(api_gone))
            .route("/api/git-branch", any(api_gone))
            .route("/api/open", any(api_gone))
            .route("/api/paste-offload", any(api_gone))
            .route("/api/models-config", any(api_gone))
            .route("/api/agent-config", any(api_gone))
            .route("/api/agents-md", any(api_gone))
            .route("/api/append-system-md", any(api_gone))
            .route("/api/chat-config", any(api_gone))
            .route("/api/chat-telegram/{operation}", any(api_gone))
            .route("/api/lan-qr", get(api_gone))
            .route("/api/skill-install-links", post(api_gone))
            .route("/api/skill-install-scan", post(api_gone))
            .route("/api/super-agent/projects", get(api_gone))
            .route("/api/super-agent/tasks", get(api_gone).put(api_gone))
            .route("/v2/session-export/{token}", get(session_export_stream))
            .route(
                "/v2/session-history/{session_id}",
                get(session_history_stream),
            )
            .route("/v2/files/raw", get(raw_file_stream))
            .route("/api/rpc", any(rpc_retired))
            .route("/v2/ws", get(websocket_upgrade))
            // Bare Pi-origin WebSocket paths are never valid on host origin.
            // Keep static fallback from turning `/ws` into a misleading shell.
            .route("/ws", any(reject_legacy_ws))
            .route("/v2/bootstrap", get(bootstrap_target))
            .route("/v2/auth/exchange", post(exchange_pairing))
            .route("/v2/mobile/status", get(mobile_status))
            .route(
                "/v2/paste-offload",
                post(paste_offload).layer(DefaultBodyLimit::max(MAX_PASTE_BODY_BYTES)),
            )
            // Legacy HTTP callers must never receive the static shell by
            // accident. Retained routes are added behind owner-aware adapters;
            // everything else has an explicit migration failure.
            .route("/api/{*path}", any(unimplemented_api_route))
            // Existing shell is production at the registered workspace/session
            // namespace. Static fallback still serves its index so bootstrap-
            // entry.js selects the legacy shell; /app remains experimental.
            .route(
                "/workspaces/{workspace_id}/sessions/{session_id}",
                get(workspace_shell),
            )
            .nest_service(&versioned_prefix, versioned_service)
            .fallback_service(static_service)
            .layer(DefaultBodyLimit::max(MAX_HTTP_BODY_BYTES))
            .with_state(Arc::clone(&state));
        // Loopback-only, unconditionally (plan B5): a persisted
        // `mobile.lanAccessEnabled=true` from the retired feature is ignored,
        // and the old `0.0.0.0` branch is gone. Remote access is Phase 2's
        // outbound relay (spec §4.4), never a widened bind.
        let listener = tokio::net::TcpListener::bind((BIND_ADDRESS, 0))
            .await
            .map_err(|error| format!("Cannot bind Picot Host: {error}"))?;
        let address = listener
            .local_addr()
            .map_err(|error| format!("Cannot read Picot Host address: {error}"))?;
        state
            .host_port
            .store(address.port(), std::sync::atomic::Ordering::Relaxed);
        let (shutdown_tx, shutdown_rx) = oneshot::channel();
        tokio::spawn(async move {
            if let Err(error) = axum::serve(listener, app)
                .with_graceful_shutdown(async {
                    let _ = shutdown_rx.await;
                })
                .await
            {
                log::error!("[picot-host] server stopped unexpectedly: {error}");
            }
        });
        // The bind is loopback, so the listener address is already the one
        // window URLs and capability origins must use (no unspecified alias to
        // normalize away).
        Ok(Self {
            origin: format!("http://{address}"),
            bound_addr: address,
            shutdown: Mutex::new(Some(shutdown_tx)),
            state,
        })
    }

    pub fn origin(&self) -> &str {
        &self.origin
    }

    /// The listener's real bound address — the bind policy is only observable
    /// here (see the `bound_addr` field).
    pub fn local_addr(&self) -> std::net::SocketAddr {
        self.bound_addr
    }

    /// Bind window-owner authority after host bind, before any desktop window connects.
    pub fn set_owner_registry(&self, registry: Arc<WindowOwnerRegistry>) {
        if let Ok(mut slot) = self.state.owner_registry.lock() {
            *slot = Some(registry);
        }
    }

    /// Test seam for the subagents controls: pins the agent root so scans
    /// stay inside a fixture. Production resolves the real root per request.
    pub fn set_agent_root_for_tests(&self, root: PathBuf) {
        if let Ok(mut slot) = self.state.agent_root_override.lock() {
            *slot = Some(root);
        }
    }

    /// Attach the browser-pane forwarder after host bind (review B1).
    ///
    /// The daemon owns no WebView, so this is how its `browser_pane_*` ops
    /// reach the app: [`PaneForwarder`] carries each op to `AppSurface::pane`
    /// over the admin channel. A host that never sees one answers `unavailable`
    /// for these ops, which is the pre-B1 behavior.
    pub fn set_pane_forwarder(&self, forwarder: Arc<dyn PaneForwarder>) {
        if let Ok(mut slot) = self.state.pane_forwarder.lock() {
            *slot = Some(forwarder);
        }
    }

    /// Attach the notification-click forwarder after host bind (multi-window
    /// §7). Same lifecycle as the pane forwarder: installed with the control
    /// handler, so any host that can show a notification can also route the
    /// click app-side.
    pub fn set_notification_forwarder(&self, forwarder: Arc<dyn NotificationForwarder>) {
        if let Ok(mut slot) = self.state.notification_forwarder.lock() {
            *slot = Some(forwarder);
        }
    }

    /// Attach the officecli watch runtime after host bind.
    pub fn set_officecli_watches(
        &self,
        runtime: Arc<crate::officecli_watch::OfficecliWatchRuntime>,
    ) {
        if let Ok(mut slot) = self.state.officecli_watches.lock() {
            *slot = Some(runtime);
        }
    }
    /// Test-only read-back beside the setter; production code re-reads the
    /// registry through HostState, never through the server handle.
    #[cfg(test)]
    pub fn owner_registry_for_tests(&self) -> Option<Arc<WindowOwnerRegistry>> {
        self.state
            .owner_registry
            .lock()
            .ok()
            .and_then(|slot| slot.clone())
    }

    /// Install the native ephemeral hub so the WebSocket loop can route
    /// `ephemeral_command` frames and greet desktop clients with bootstrap.
    pub fn set_ephemeral_hub(&self, hub: crate::host_ephemeral::SharedEphemeralHub) {
        if let Ok(mut slot) = self.state.ephemeral_hub.lock() {
            *slot = Some(hub);
        }
    }

    /// The native runtime manager this host routes runtime traffic through.
    pub fn native_manager(&self) -> &NativePiManager {
        &self.state.runtimes
    }

    /// The relay session bridge (relay plan T5): decrypted relay data
    /// channels attach here as `run_session` sessions under host-assigned
    /// internal ids. `DaemonState` (plan T6) holds one instance for the
    /// daemon's lifetime; integration tests build their own.
    pub fn relay_session_sink(&self) -> Arc<RelaySessionBridge> {
        Arc::new(RelaySessionBridge::new(Arc::clone(&self.state)))
    }

    /// `remote_device_revoke` (plan T10, spec §2.9): the device's token
    /// records die first, then every live session of that device — relay
    /// attached or loopback remote — exits through the same teardown a
    /// socket close takes. Delete-before-kick plus the session-side DB
    /// re-check close the revoke-vs-hello race. Returns how many live
    /// sessions were kicked.
    pub fn revoke_remote_device(&self, device_id: &str) -> Result<usize, String> {
        self.state
            .auth
            .lock()
            .map_err(|_| "remote auth lock poisoned".to_string())?
            .revoke(device_id)?;
        Ok(self.state.remote_devices.kick(device_id))
    }

    /// Test seam: live session count of one paired device.
    #[cfg(any(test, feature = "test-seams"))]
    pub fn remote_device_sessions_for_tests(&self, device_id: &str) -> usize {
        self.state.remote_devices.session_count(device_id)
    }

    /// Install the terminal manager so the WebSocket loop can route
    /// `terminal_command` frames (PTY lifecycle, input, and checkpoints).
    pub fn set_terminal_manager(&self, manager: Arc<crate::terminal_manager::TerminalManager>) {
        if let Ok(mut slot) = self.state.terminal_manager.lock() {
            *slot = Some(manager);
        }
    }

    /// Drop every outstanding session-export grant for an owner (workspace
    /// transition / owner teardown hygiene; M4).
    pub fn revoke_session_exports(&self, owner: &str) {
        self.state.session_exports.revoke_owner(owner);
    }

    /// Install owner-checked control handler shared by host-origin v2 dispatch.
    /// The host must not grow a second control implementation.
    pub fn set_control_handler(&self, handler: ControlHandler) {
        if let Ok(mut slot) = self.state.control_handler.lock() {
            *slot = Some(handler);
        }
    }

    pub fn set_git_service(&self, service: Arc<GitService>) {
        if let Ok(mut slot) = self.state.git_service.lock() {
            *slot = Some(service);
        }
    }

    pub fn event_sink(&self) -> HostEventSink {
        self.state.host_events.clone()
    }

    pub fn send_owner_event(&self, owner: &crate::window_owner::OwnerId, value: Value) -> bool {
        let has_owner = self
            .state
            .router
            .lock()
            .ok()
            .is_some_and(|router| router.has_desktop_owner(owner));
        has_owner && self.state.host_events.send_owner_event(owner, value)
    }

    /// Test seam (R5): register a desktop connection for one owner without a
    /// WebSocket handshake, so a test can exercise an owner-targeted push
    /// end-to-end (`send_owner_event`'s delivery bit) and read the frame the
    /// WebView would have received.
    ///
    /// Production never calls this: real desktop clients register through
    /// `/v2/ws`'s handshake, and a fake one would weaken the auth path — which
    /// is exactly why this takes an explicit `_for_tests` name (same posture as
    /// [`Self::set_agent_root_for_tests`]).
    pub fn register_desktop_owner_for_tests(
        &self,
        client_id: &str,
        owner: &crate::window_owner::OwnerId,
    ) -> bool {
        let context = HostClientContext::desktop(
            client_id.to_string(),
            owner.clone(),
            crate::window_owner::OwnerWorkspaceSnapshot::NoWorkspace,
        );
        let hello = json!({
            "type": "hello",
            "protocolVersion": PROTOCOL_VERSION,
            "clientType": "desktop",
            "desktopCapability": "test-capability",
        });
        let Ok(mut router) = self.state.router.lock() else {
            return false;
        };
        router.connect(client_id, &hello, context).is_ok()
    }

    #[allow(dead_code)]
    pub fn broadcast_native_event(&self, value: Value) -> usize {
        self.state.host_events.broadcast_native_event(value)
    }

    /// Signal the listener to stop. Idempotent, and deliberately not
    /// synchronous with the listener actually being gone: "accepted" and
    /// "completed" are separate concerns (plan D12), so a caller that needs the
    /// port released polls or confirms by process identity.
    pub fn request_stop(&self) {
        let sender = self.shutdown.lock().ok().and_then(|mut guard| guard.take());
        if let Some(shutdown) = sender {
            let _ = shutdown.send(());
        }
    }

    pub fn stop(&self) {
        let _ = self.runtime_stopped();
        self.request_stop();
    }
}

impl Drop for HostServer {
    fn drop(&mut self) {
        self.state.mcp_login.abort_all();
        let _ = self
            .state
            .oauth
            .lock()
            .map(|mut oauth| oauth.runtime_stopped());
        self.request_stop();
    }
}

/// Host liveness only. Runtime readiness is a separate concern; the version
/// constant comes from the shared `pi_launch` substrate.
async fn health() -> Json<Value> {
    Json(json!({
        "status": "ok",
        "protocolVersion": PROTOCOL_VERSION,
        "piVersion": crate::pi_launch::locked_pi_version(),
    }))
}

/// Retained compatibility endpoint. It exposes only host build metadata.
async fn pi_version() -> Json<Value> {
    Json(json!({
        "success": true,
        "version": crate::pi_launch::locked_pi_version(),
    }))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct WorkspaceQuery {
    workspace_id: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct FileQuery {
    workspace_id: Option<String>,
    #[serde(default)]
    path: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SearchQuery {
    workspace_id: Option<String>,
    #[serde(default)]
    q: String,
}

fn compat_owner_workspace(
    state: &HostState,
    headers: &HeaderMap,
    requested_workspace_id: Option<&str>,
) -> Result<String, (StatusCode, Json<Value>)> {
    let capability = headers
        .get("x-picot-desktop-capability")
        .and_then(|value| value.to_str().ok())
        .filter(|value| !value.is_empty())
        .ok_or_else(|| api_error(StatusCode::UNAUTHORIZED, "unauthenticated"))?;
    let registry = state
        .owner_registry
        .lock()
        .map_err(|_| api_error(StatusCode::SERVICE_UNAVAILABLE, "auth_unavailable"))?
        .clone()
        .ok_or_else(|| api_error(StatusCode::UNAUTHORIZED, "unauthenticated"))?;
    let owner = registry
        .authenticate(capability)
        .ok_or_else(|| api_error(StatusCode::UNAUTHORIZED, "unauthenticated"))?;
    let snapshot = registry.owner_current_workspace(&owner);
    match snapshot {
        crate::window_owner::OwnerWorkspaceSnapshot::Registered { wid, .. }
            if requested_workspace_id.is_none_or(|requested| requested == wid) =>
        {
            Ok(wid)
        }
        crate::window_owner::OwnerWorkspaceSnapshot::Registered { .. } => {
            Err(api_error(StatusCode::FORBIDDEN, "unauthorized_target"))
        }
        _ => Err(api_error(StatusCode::FORBIDDEN, "not_registered")),
    }
}

#[derive(Deserialize)]
struct PasteRequest {
    content: String,
}

async fn paste_offload(
    State(state): State<Arc<HostState>>,
    headers: HeaderMap,
    body: Bytes,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let workspace_id = compat_owner_workspace(&state, &headers, None)?;
    let request: PasteRequest = serde_json::from_slice(&body)
        .map_err(|_| api_error(StatusCode::BAD_REQUEST, "invalid_request"))?;
    let root = state
        .data
        .workspace_root(&workspace_id)
        .map_err(host_data_error_response)?;
    let path = crate::paste_offload::write(&root, &request.content, SystemTime::now()).map_err(
        |error| {
            let (status, code) = match error {
                crate::paste_offload::PasteError::TooLarge => {
                    (StatusCode::PAYLOAD_TOO_LARGE, "paste_too_large")
                }
                crate::paste_offload::PasteError::QuotaExceeded => {
                    (StatusCode::PAYLOAD_TOO_LARGE, "paste_quota_exceeded")
                }
                crate::paste_offload::PasteError::InvalidWorkspace
                | crate::paste_offload::PasteError::Symlink => {
                    (StatusCode::FORBIDDEN, "workspace_unavailable")
                }
                crate::paste_offload::PasteError::Io => {
                    (StatusCode::INTERNAL_SERVER_ERROR, "paste_write_failed")
                }
            };
            api_error(status, code)
        },
    )?;
    Ok(Json(json!({ "ok": true, "path": path })))
}

async fn compat_files(
    State(state): State<Arc<HostState>>,
    headers: HeaderMap,
    Query(query): Query<FileQuery>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let workspace_id = compat_owner_workspace(&state, &headers, query.workspace_id.as_deref())?;
    let entries = state
        .data
        .list_files(&workspace_id, &query.path)
        .map_err(host_data_error_response)?;
    Ok(Json(json!({ "success": true, "entries": entries })))
}

async fn compat_sessions(
    State(state): State<Arc<HostState>>,
    headers: HeaderMap,
    Query(query): Query<WorkspaceQuery>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let workspace_id = compat_owner_workspace(&state, &headers, query.workspace_id.as_deref())?;
    let sessions = list_sessions_blocking(
        state.data.clone(),
        Arc::clone(&state.session_scan_permits),
        workspace_id,
    )
    .await?;
    Ok(Json(json!({ "success": true, "sessions": sessions })))
}

async fn compat_search(
    State(state): State<Arc<HostState>>,
    headers: HeaderMap,
    Query(query): Query<SearchQuery>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let workspace_id = compat_owner_workspace(&state, &headers, query.workspace_id.as_deref())?;
    let results = search_sessions_blocking(
        state.data.clone(),
        Arc::clone(&state.session_scan_permits),
        workspace_id,
        query.q,
    )
    .await?;
    Ok(Json(json!({ "success": true, "results": results })))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CostQuery {
    workspace_id: Option<String>,
    range: Option<String>,
    granularity: Option<String>,
    scope: Option<String>,
    models: Option<String>,
    from: Option<String>,
    to: Option<String>,
}

async fn compat_cost_dashboard(
    State(state): State<Arc<HostState>>,
    headers: HeaderMap,
    Query(query): Query<CostQuery>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let workspace_id = compat_owner_workspace(&state, &headers, query.workspace_id.as_deref())?;
    let pairs = [
        ("range", query.range.as_deref()),
        ("granularity", query.granularity.as_deref()),
        ("scope", query.scope.as_deref()),
        ("models", query.models.as_deref()),
        ("from", query.from.as_deref()),
        ("to", query.to.as_deref()),
    ]
    .iter()
    .filter_map(|(key, value)| value.map(|value| ((*key).to_string(), value.to_string())))
    .collect::<Vec<(String, String)>>();
    let params = crate::cost_compat::parse_cost_range_params(&pairs)
        .ok_or_else(|| api_error(StatusCode::BAD_REQUEST, "invalid_cost_range"))?;
    let payload = state
        .data
        .cost_dashboard_compat(&workspace_id, &params, chrono::Utc::now())
        .map_err(|_| api_error(StatusCode::INTERNAL_SERVER_ERROR, "cost_scan_failed"))?;
    Ok(Json(payload))
}

async fn compat_instances(
    State(state): State<Arc<HostState>>,
    headers: HeaderMap,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    compat_owner_workspace(&state, &headers, None)?;
    let mut instances = Vec::new();
    for target in state.runtimes.running_targets() {
        let pid = state.runtimes.pid_for(&target);
        let cwd = state
            .data
            .workspace_root(&target.workspace_id)
            .map(|path| path.to_string_lossy().into_owned())
            .unwrap_or_default();
        let session_file = state
            .data
            .session_file_path(&target.workspace_id, &target.session_id)
            .map(|path| path.to_string_lossy().into_owned())
            .unwrap_or_default();
        instances.push(json!({
            "port": 0,
            "pid": pid.unwrap_or(0),
            "sessionFile": session_file,
            "cwd": cwd,
            "startedAt": Value::Null,
        }));
    }
    Ok(Json(json!({ "instances": instances })))
}

async fn compat_home(
    State(state): State<Arc<HostState>>,
    headers: HeaderMap,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    // A-HTTP-18: explicit capability boundary on host-origin (legacy was
    // loopback-open; native host applies the same owner boundary).
    compat_owner_workspace(&state, &headers, None)?;
    Ok(Json(json!({
        "home": dirs::home_dir()
            .map(|path| path.to_string_lossy().into_owned())
            .unwrap_or_default(),
    })))
}

async fn compat_workspace_info(
    State(state): State<Arc<HostState>>,
    headers: HeaderMap,
    Query(query): Query<WorkspaceQuery>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let workspace_id = compat_owner_workspace(&state, &headers, query.workspace_id.as_deref())?;
    let path = state
        .data
        .workspace_root(&workspace_id)
        .map_err(host_data_error_response)?;
    Ok(Json(json!({
        "workspaceId": workspace_id,
        "path": path.to_string_lossy(),
    })))
}

#[derive(Deserialize)]
struct WorkspaceSessionsQuery {
    path: String,
    mode: Option<String>,
}

#[derive(Deserialize)]
struct RawFileQuery {
    workspace_id: String,
    path: String,
}

async fn raw_file_stream(
    State(state): State<Arc<HostState>>,
    headers: HeaderMap,
    Query(query): Query<RawFileQuery>,
) -> Result<Response, (StatusCode, Json<Value>)> {
    let workspace_id = compat_owner_workspace(&state, &headers, Some(&query.workspace_id))?;
    let root = state
        .data
        .workspace_root(&workspace_id)
        .map_err(host_data_error_response)?;
    let content = crate::host_files::read(&root, &query.path)
        .map_err(|error| api_error(StatusCode::NOT_FOUND, error.code()))?;
    let mime = preview_mime_type(&query.path).unwrap_or("application/octet-stream");
    Ok(Response::builder()
        .header(CONTENT_TYPE, mime)
        .header(CACHE_CONTROL, "no-store")
        .body(Body::from(content.bytes))
        .expect("raw file response is well-formed"))
}

async fn session_history_stream(
    State(state): State<Arc<HostState>>,
    headers: HeaderMap,
    axum::extract::Path(session_id): axum::extract::Path<String>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let workspace_id = compat_owner_workspace(&state, &headers, None)?;
    let path = state
        .data
        .session_file_path(&workspace_id, &session_id)
        .ok_or_else(|| api_error(StatusCode::NOT_FOUND, "session_not_found"))?;
    let content = fs::read_to_string(path)
        .map_err(|_| api_error(StatusCode::INTERNAL_SERVER_ERROR, "session_io_failed"))?;
    let entries = content
        .lines()
        .filter(|line| !line.trim().is_empty())
        .filter_map(|line| serde_json::from_str::<Value>(line).ok())
        .collect::<Vec<_>>();
    Ok(Json(json!({ "entries": entries })))
}

async fn compat_workspace_sessions(
    State(state): State<Arc<HostState>>,
    headers: HeaderMap,
    Query(query): Query<WorkspaceSessionsQuery>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let workspace_id = compat_owner_workspace(&state, &headers, None)?;
    if !Path::new(&query.path).is_absolute() {
        return Err(api_error(StatusCode::BAD_REQUEST, "invalid_path"));
    }
    let root = state
        .data
        .workspace_root(&workspace_id)
        .map_err(host_data_error_response)?;
    let count_only = query.mode.as_deref() == Some("count");
    let (dir_name, sessions, session_count) = read_workspace_session_bucket_blocking(
        state.data.clone(),
        Arc::clone(&state.session_scan_permits),
        workspace_id,
        count_only,
    )
    .await?;
    Ok(Json(json!({
        "path": root,
        "dirName": dir_name,
        "sessions": sessions,
        "sessionCount": session_count,
        // A recorded bucket with an unknown count is an incomplete read —
        // never "no history".
        "historyIncomplete": session_count.is_none() && dir_name.is_some(),
    })))
}

#[derive(Deserialize)]
struct SessionRenameBody {
    #[serde(rename = "filePath")]
    file_path: String,
    name: String,
}

async fn compat_sessions_rename(
    State(state): State<Arc<HostState>>,
    headers: HeaderMap,
    body: axum::body::Bytes,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    compat_owner_workspace(&state, &headers, None)?;
    // Legacy rename body bound: 8 KiB (readBoundedJsonBody).
    if body.len() > 8 * 1024 {
        return Err(api_error(
            StatusCode::PAYLOAD_TOO_LARGE,
            "request_too_large",
        ));
    }
    let body: SessionRenameBody = serde_json::from_slice(&body)
        .map_err(|_| api_error(StatusCode::BAD_REQUEST, "invalid_rename_request"))?;
    let name = body.name.trim().to_owned();
    if name.is_empty() || name.chars().count() > 200 {
        return Err(api_error(
            StatusCode::BAD_REQUEST,
            "Name must be 1-200 characters",
        ));
    }
    let Some(session_root) = state.data.session_root_path() else {
        return Err(api_error(StatusCode::NOT_FOUND, "Session is unavailable"));
    };
    let canonical = std::path::PathBuf::from(&body.file_path)
        .canonicalize()
        .unwrap_or_else(|_| std::path::PathBuf::from(&body.file_path));
    let root_canonical = session_root
        .canonicalize()
        .unwrap_or_else(|_| session_root.clone());
    // Containment must be separator-safe (a sibling like `sessions-evil`
    // shares the string prefix but not the directory).
    if !body.file_path.ends_with(".jsonl") || canonical.strip_prefix(&root_canonical).is_err() {
        return Err(api_error(StatusCode::NOT_FOUND, "Session is unavailable"));
    }
    // Managed-session membership (legacy renameManagedSession): the target
    // must parse as a session file, not an arbitrary .jsonl in the tree.
    if crate::host_data::parse_session_header(&canonical).is_none() {
        return Err(api_error(StatusCode::NOT_FOUND, "Session is unavailable"));
    }
    state
        .data
        .append_session_info_name(&canonical, &name)
        .map_err(|_| api_error(StatusCode::INTERNAL_SERVER_ERROR, "session_rename_failed"))?;
    Ok(Json(
        json!({ "ok": true, "filePath": body.file_path, "name": name }),
    ))
}

#[derive(Deserialize)]
struct SessionDeleteBatchBody {
    #[serde(rename = "filePaths")]
    file_paths: Vec<String>,
}

async fn compat_sessions_delete_batch(
    State(state): State<Arc<HostState>>,
    headers: HeaderMap,
    body: axum::body::Bytes,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    compat_owner_workspace(&state, &headers, None)?;
    // Legacy delete body bound: 8 KiB.
    if body.len() > 8 * 1024 {
        return Err(api_error(
            StatusCode::PAYLOAD_TOO_LARGE,
            "request_too_large",
        ));
    }
    let body: SessionDeleteBatchBody = serde_json::from_slice(&body)
        .map_err(|_| api_error(StatusCode::BAD_REQUEST, "invalid_delete_batch"))?;
    let running_session_files = state
        .runtimes
        .running_targets()
        .iter()
        .filter_map(|target| {
            state
                .data
                .session_file_path(&target.workspace_id, &target.session_id)
                .map(|path| path.to_string_lossy().into_owned())
        })
        .collect::<Vec<String>>();
    let result = state
        .data
        .delete_session_batch(&body.file_paths, &running_session_files)
        .map_err(|_| api_error(StatusCode::INTERNAL_SERVER_ERROR, "session_delete_failed"))?;
    Ok(Json(result))
}

async fn compat_sessions_switch() -> Json<Value> {
    Json(json!({
        "success": true,
        "embedded": true,
        "note": "Session switching is controlled by Picot's Rust side",
    }))
}

/// A-HTTP-39: session-file history view. Segments arrive percent-decoded by
/// the extractor; decoding must never reintroduce separators or traversal
/// (legacy `decodeSessionRouteSegments`), the bucket must belong to the
/// requesting owner's workspace, and the resolved path stays inside the
/// shared session root. Responds with the legacy `{entries}` shape.
async fn compat_session_file(
    State(state): State<Arc<HostState>>,
    headers: HeaderMap,
    axum::extract::Path((dir_name, file)): axum::extract::Path<(String, String)>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let workspace_id = compat_owner_workspace(&state, &headers, None)?;
    let unsafe_segment =
        |segment: &str| segment.contains('/') || segment.contains('\\') || segment.contains("..");
    if unsafe_segment(&dir_name) || unsafe_segment(&file) {
        return Err(api_error(StatusCode::BAD_REQUEST, "Invalid session path"));
    }
    let owned = state
        .data
        .session_bucket_for_workspace(&workspace_id)
        .and_then(|bucket| {
            bucket
                .file_name()
                .map(|name| name.to_string_lossy().into_owned())
        })
        .is_some_and(|bucket| bucket == dir_name);
    if !owned {
        return Err(api_error(StatusCode::NOT_FOUND, "Session not found"));
    }
    let Some(session_root) = state.data.session_root_path() else {
        return Err(api_error(StatusCode::NOT_FOUND, "Session not found"));
    };
    let path = session_root.join(&dir_name).join(&file);
    let resolved = path.canonicalize().unwrap_or_else(|_| path.clone());
    let resolved_root = session_root
        .canonicalize()
        .unwrap_or_else(|_| session_root.clone());
    if resolved == resolved_root || resolved.strip_prefix(&resolved_root).is_err() {
        return Err(api_error(StatusCode::NOT_FOUND, "Session not found"));
    }
    if !resolved.is_file() {
        return Err(api_error(StatusCode::NOT_FOUND, "Session not found"));
    }
    let content = std::fs::read_to_string(&resolved)
        .map_err(|_| api_error(StatusCode::INTERNAL_SERVER_ERROR, "session_io_failed"))?;
    let entries: Vec<Value> = content
        .lines()
        .filter(|line| !line.trim().is_empty())
        .filter_map(|line| serde_json::from_str(line).ok())
        .collect();
    Ok(Json(json!({ "entries": entries })))
}

async fn compat_workspace_open(
    State(state): State<Arc<HostState>>,
    headers: HeaderMap,
    body: axum::body::Bytes,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    compat_owner_workspace(&state, &headers, None)?;
    let body: Value = serde_json::from_slice(&body)
        .map_err(|_| api_error(StatusCode::BAD_REQUEST, "invalid_open_request"))?;
    let path = body
        .get("path")
        .and_then(Value::as_str)
        .ok_or_else(|| api_error(StatusCode::BAD_REQUEST, "path is required"))?;
    let canonical = std::path::PathBuf::from(path)
        .canonicalize()
        .map_err(|_| api_error(StatusCode::NOT_FOUND, "workspace_not_found"))?;
    // Owner-only: the directory must be a registered workspace root.
    state
        .data
        .workspace_root_for_path(&canonical)
        .map_err(|_| api_error(StatusCode::NOT_FOUND, "workspace_not_found"))?;
    open_directory_in_file_manager(&canonical);
    Ok(Json(json!({ "success": true })))
}

/// D8 scope removal: retired routes return 410 Gone uniformly.
async fn api_gone() -> (StatusCode, Json<Value>) {
    (
        StatusCode::GONE,
        Json(json!({
            "error": { "code": "gone" },
            "removalNotice": "This endpoint has been retired per D8.",
        })),
    )
}

fn open_directory_in_file_manager(path: &std::path::Path) {
    #[cfg(target_os = "macos")]
    let mut command = std::process::Command::new("open");
    #[cfg(target_os = "windows")]
    let mut command = std::process::Command::new("explorer");
    #[cfg(all(unix, not(target_os = "macos")))]
    let mut command = std::process::Command::new("xdg-open");
    crate::windows_child::hide_console(&mut command);
    let _ = command.arg(path).spawn();
}

/// P4-d: stream a session file for a redeemed one-shot export token.
async fn session_export_stream(
    State(state): State<Arc<HostState>>,
    axum::extract::Path(token): axum::extract::Path<String>,
) -> Result<Response, (StatusCode, Json<Value>)> {
    let owner_registry = state
        .owner_registry
        .lock()
        .ok()
        .and_then(|slot| slot.clone());
    let path = state
        .session_exports
        .redeem_checked(&token, |owner, generation| {
            owner_registry.as_ref().is_some_and(|registry| {
                let owner_id = crate::window_owner::OwnerId::from_string(owner.to_string());
                matches!(
                    registry.owner_current_workspace(&owner_id),
                    crate::window_owner::OwnerWorkspaceSnapshot::Registered {
                        generation: current,
                        ..
                    } if current == generation
                )
            })
        })
        .map_err(|_| api_error(StatusCode::NOT_FOUND, "export_token_invalid"))?;
    let file = tokio::fs::File::open(&path)
        .await
        .map_err(|_| api_error(StatusCode::NOT_FOUND, "export_unavailable"))?;
    let file_name = path
        .file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .unwrap_or_else(|| "session-export.html".to_owned());

    let stream = futures_util::stream::unfold(file, |mut file| async move {
        let mut buf = vec![0u8; 64 * 1024];
        match tokio::io::AsyncReadExt::read(&mut file, &mut buf).await {
            Ok(0) => None,
            Ok(n) => {
                buf.truncate(n);
                Some((Ok::<_, std::io::Error>(axum::body::Bytes::from(buf)), file))
            }
            Err(error) => Some((Err(std::io::Error::other(error)), file)),
        }
    });
    Ok(Response::builder()
        .header(CONTENT_TYPE, "text/html; charset=utf-8")
        .header(
            CONTENT_DISPOSITION,
            format!("attachment; filename=\"{file_name}\""),
        )
        .body(Body::from_stream(stream))
        .expect("streaming response is well-formed"))
}

/// D8 (2026-08-29 adjudication): the legacy chat RPC surface is retired —
/// no permanent second RPC. Callers get 410 Gone with a removal notice and
/// an anonymous client-class hit count (no per-user/token dimensions).
async fn rpc_retired(State(state): State<Arc<HostState>>, headers: HeaderMap) -> Response {
    let client_class = if headers.contains_key("x-picot-desktop-capability") {
        "desktop"
    } else if headers.contains_key("authorization") {
        "paired_remote"
    } else {
        "unpaired_browser"
    };
    if let Ok(mut hits) = state.legacy_rpc_gone_hits.lock() {
        *hits.entry(client_class.to_string()).or_insert(0) += 1;
    }
    let mut response = (
        StatusCode::GONE,
        Json(json!({
            "error": { "code": "gone" },
            "removalNotice": "/api/rpc retired per D8 — use the v2 WebSocket surface; see the release notes.",
            "clientClass": client_class,
        })),
    )
        .into_response();
    response.headers_mut().insert(
        axum::http::header::HeaderName::from_static("deprecation"),
        HeaderValue::from_static("true"),
    );
    response
}

fn host_data_error_response(error: HostDataError) -> (StatusCode, Json<Value>) {
    let (code, _) = host_data_error(error);
    let status = if code == "workspace_not_found" {
        StatusCode::NOT_FOUND
    } else {
        StatusCode::BAD_REQUEST
    };
    api_error(status, code)
}

async fn read_workspace_session_bucket_blocking(
    data: HostDataPlane,
    session_scan_permits: Arc<Semaphore>,
    workspace_id: String,
    count_only: bool,
) -> Result<WorkspaceSessionBucketResult, (StatusCode, Json<Value>)> {
    let permit = session_scan_permits.acquire_owned().await.map_err(|_| {
        host_data_error_response(HostDataError::Io("session scan queue closed".to_owned()))
    })?;
    tokio::task::spawn_blocking(move || {
        let _permit = permit;
        data.read_workspace_session_bucket(&workspace_id, count_only)
    })
    .await
    .map_err(|_| host_data_error_response(HostDataError::Io("session scan failed".to_owned())))?
    .map_err(host_data_error_response)
}

async fn list_sessions_blocking(
    data: HostDataPlane,
    session_scan_permits: Arc<Semaphore>,
    workspace_id: String,
) -> Result<Vec<crate::host_data::SessionSummary>, (StatusCode, Json<Value>)> {
    let permit = session_scan_permits.acquire_owned().await.map_err(|_| {
        host_data_error_response(HostDataError::Io("session scan queue closed".to_owned()))
    })?;
    tokio::task::spawn_blocking(move || {
        let _permit = permit;
        data.list_sessions(&workspace_id)
    })
    .await
    .map_err(|_| {
        host_data_error_response(HostDataError::Io("session list scan failed".to_owned()))
    })?
    .map_err(host_data_error_response)
}

async fn search_sessions_blocking(
    data: HostDataPlane,
    session_scan_permits: Arc<Semaphore>,
    workspace_id: String,
    query: String,
) -> Result<Vec<SessionSearchResult>, (StatusCode, Json<Value>)> {
    let permit = session_scan_permits.acquire_owned().await.map_err(|_| {
        host_data_error_response(HostDataError::Io("session scan queue closed".to_owned()))
    })?;
    tokio::task::spawn_blocking(move || {
        let _permit = permit;
        data.search_sessions(&workspace_id, &query)
    })
    .await
    .map_err(|_| host_data_error_response(HostDataError::Io("search scan failed".to_owned())))?
    .map_err(host_data_error_response)
}

/// Host-origin entry for production existing-shell windows. Route parameters
/// are validated before serving bootstrap HTML; runtime authorization remains
/// on `/v2/bootstrap` and `/v2/ws`, never in browser-provided URL state.
///
/// A deep link is a **page** route, so a session without a live runtime still
/// gets the shell: the SPA renders the stopped session from disk and reports
/// the missing runtime itself (PM finding C10①: a browser tab must never be
/// answered with `runtime_not_found` JSON).
async fn workspace_shell(
    State(state): State<Arc<HostState>>,
    axum::extract::Path((workspace_id, session_id)): axum::extract::Path<(String, String)>,
) -> Result<Response, (StatusCode, Json<Value>)> {
    if workspace_id.is_empty() || session_id.is_empty() {
        return Err(api_error(StatusCode::NOT_FOUND, "runtime_not_found"));
    }
    if state
        .runtimes
        .target_for_session(&workspace_id, &session_id)
        .is_none()
    {
        // No live runtime: serve the shell anyway and let the page degrade
        // (the chat surface reports the stopped session). Logged because a
        // deep link is the one way a browser reaches this route.
        log::info!(
            "[picot-host] deep link {workspace_id}/{session_id} has no live runtime; serving the shell"
        );
    }
    let html = state
        .index_html
        .lock()
        .map_err(|_| api_error(StatusCode::SERVICE_UNAVAILABLE, "static_unavailable"))?
        .clone();
    Ok(Response::builder()
        .header(CONTENT_TYPE, "text/html; charset=utf-8")
        .body(Body::from(html))
        .expect("workspace shell response is well-formed"))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct BootstrapQuery {
    workspace_id: String,
    session_id: String,
}

async fn reject_legacy_ws() -> (StatusCode, Json<Value>) {
    api_error(StatusCode::NOT_FOUND, "unsupported_host_route")
}

async fn bootstrap_target(
    State(state): State<Arc<HostState>>,
    headers: HeaderMap,
    Query(query): Query<BootstrapQuery>,
) -> Result<Json<RuntimeTarget>, (StatusCode, Json<Value>)> {
    // Bootstrap is control-plane data: bind it to authenticated desktop owner,
    // not merely opaque workspace/session query values.
    let _workspace_id = compat_owner_workspace(&state, &headers, Some(&query.workspace_id))?;
    let target = state
        .runtimes
        .target_for_session(&query.workspace_id, &query.session_id)
        .ok_or_else(|| api_error(StatusCode::NOT_FOUND, "runtime_not_found"))?;
    let registry = state
        .owner_registry
        .lock()
        .map_err(|_| api_error(StatusCode::SERVICE_UNAVAILABLE, "auth_unavailable"))?
        .clone()
        .ok_or_else(|| api_error(StatusCode::UNAUTHORIZED, "unauthenticated"))?;
    let capability = headers
        .get("x-picot-desktop-capability")
        .and_then(|value| value.to_str().ok())
        .ok_or_else(|| api_error(StatusCode::UNAUTHORIZED, "unauthenticated"))?;
    let owner = registry
        .authenticate(capability)
        .ok_or_else(|| api_error(StatusCode::UNAUTHORIZED, "unauthenticated"))?;
    if target.owner_id.as_deref() != Some(owner.as_str()) {
        return Err(api_error(StatusCode::FORBIDDEN, "unauthorized_target"));
    }
    Ok(Json(target))
}

fn oversized_code(kind: PayloadKind) -> &'static str {
    match kind {
        PayloadKind::Response => "response_too_large",
        PayloadKind::Snapshot => "snapshot_too_large",
        PayloadKind::Event => "event_too_large",
        PayloadKind::Progress => "progress_too_large",
        _ => "response_too_large",
    }
}

/// Outbound payload classification. `get_tree` returns snapshot-scale
/// session content (an 868-entry session serializes to ~3.5MB); routing it
/// under the generic Response cap rejects trees whose chat snapshot already
/// renders, so tree replies share the Snapshot limit.
fn outbound_payload_kind(frame_type: Option<&str>, command_type: Option<&str>) -> PayloadKind {
    match frame_type {
        Some("runtime_snapshot") => PayloadKind::Snapshot,
        _ if command_type == Some("get_tree") => PayloadKind::Snapshot,
        _ => PayloadKind::Response,
    }
}

/// The explicit resync a lagging owner receives instead of silent frame loss.
///
/// It carries no terminal identity: the page re-lists its own authorized
/// workspace, so a dropped frame from one workspace can never leak into another.
pub(crate) fn owner_lag_resync_frame() -> Value {
    json!({
        "type": "terminal_event",
        "payload": { "type": "terminal_journal_resync" }
    })
}

fn outbound_message(value: Value, kind: PayloadKind) -> Message {
    // Serialize once: the encoded text is both the size proof and the
    // frame. (Validating the Value first paid a second full serialization
    // of payloads that can be MiB-scale.)
    let text = value.to_string();
    if text.len() > crate::transport_limits::payload_limit(kind) {
        // Keep the requestId from the replaced frame: without it the pending
        // frontend control cannot correlate the rejection and times out
        // instead of surfacing the failure.
        let request_id = value.get("requestId").and_then(Value::as_str);
        let error = structured_error(
            request_id,
            oversized_code(kind),
            "Outbound payload exceeds protocol limit",
        );
        return Message::Text(error.to_string().into());
    }
    Message::Text(text.into())
}

async fn send_checked<S, E>(socket: &mut S, value: Value, kind: PayloadKind) -> bool
where
    S: futures_util::Stream<Item = Result<Message, E>> + futures_util::Sink<Message> + Unpin,
{
    socket.send(outbound_message(value, kind)).await.is_ok()
}

async fn websocket_upgrade(
    State(state): State<Arc<HostState>>,
    websocket: WebSocketUpgrade,
) -> Response {
    websocket
        .max_message_size(MAX_WS_MESSAGE_BYTES)
        .on_upgrade(move |socket| run_session(socket, state, SessionTransport::Loopback))
}

/// Where a session socket came from (relay plan D2). The axum upgrade path is
/// always [`SessionTransport::Loopback`]; the `Relay` arm carries the
/// relay-assigned routing id (connectionId) of the data channel the session
/// rides. Relay sessions admit `remote` hellos only and register under a
/// host-assigned internal id (`relay:<uuid>`), never the declared clientId.
#[derive(Debug, Clone)]
pub(crate) enum SessionTransport {
    Loopback,
    Relay {
        routing_id: String,
        declared_client_id: Option<String>,
    },
}

/// The whole WS session pipeline (hello → hello_ack → event subscriptions →
/// request loop), generic over the socket halves so the stream source is
/// replaceable: axum's upgraded TCP socket today, a relay data socket after
/// E2EE termination (spec §2.2 — the Paseo `attachSocket(transport:"relay")`
/// counterpart). Errors from either half are terminal and discarded, exactly
/// as the axum path always did.
pub(crate) async fn run_session<S, E>(
    mut socket: S,
    state: Arc<HostState>,
    transport: SessionTransport,
) where
    S: futures_util::Stream<Item = Result<Message, E>>
        + futures_util::Sink<Message>
        + Unpin
        + Send
        + 'static,
{
    let Some(Ok(Message::Text(first))) = socket.next().await else {
        return;
    };
    let hello = match serde_json::from_str::<Value>(&first) {
        Ok(frame) => frame,
        Err(_) => {
            let _ = send_error(&mut socket, None, "invalid_json", "Invalid JSON frame").await;
            return;
        }
    };
    let client_id = match hello.get("clientId").and_then(Value::as_str) {
        Some(value) if !value.is_empty() => value.to_owned(),
        _ => {
            let _ = send_error(
                &mut socket,
                None,
                "invalid_client_id",
                "clientId is required",
            )
            .await;
            return;
        }
    };
    // Relay channels admit remote devices only (spec §2.2 / plan D2): the
    // local owner path is loopback, so a desktop-typed hello over relay is
    // forged regardless of capability fields; the public classes have no
    // business on the relay either.
    if matches!(transport, SessionTransport::Relay { .. })
        && hello.get("clientType").and_then(Value::as_str) != Some("remote")
    {
        let _ = send_error(
            &mut socket,
            None,
            "invalid_client_type",
            "Relay sessions accept remote clients only",
        )
        .await;
        return;
    }
    // Registration key (spec §2.2 / R5): loopback keeps the declared
    // clientId; relay sessions register under a host-assigned internal id
    // (`relay:<uuid>`), so a reconnect declaring the same name never
    // clobbers the live registration and a stale disconnect cannot
    // unregister its successor.
    let registration_key = match &transport {
        SessionTransport::Loopback => client_id.clone(),
        SessionTransport::Relay {
            routing_id,
            declared_client_id,
        } => {
            log::debug!(
                "relay session attached: routing_id={routing_id} declared_client_id={declared_client_id:?} hello_client_id={client_id}"
            );
            format!("relay:{}", uuid::Uuid::new_v4())
        }
    };
    if hello.get("clientType").and_then(Value::as_str) == Some("desktop") {
        let Some(capability) = hello.get("desktopCapability").and_then(Value::as_str) else {
            let _ = send_error(
                &mut socket,
                None,
                "unauthenticated",
                "Desktop capability required",
            )
            .await;
            return;
        };
        let configured = state
            .owner_registry
            .lock()
            .ok()
            .and_then(|registry| registry.clone());
        if let Some(registry) = configured {
            if registry.authenticate(capability).is_none() {
                let _ = send_error(
                    &mut socket,
                    None,
                    "unauthenticated",
                    "Desktop capability rejected",
                )
                .await;
                return;
            }
        }
    }
    // Gate B (spec §2.8): a device-token hello resolves the pairing-bound
    // principal — which device, and the owner whose pairing minted the token.
    let (device_principal, device_token, pairing_minted) =
        if hello.get("clientType").and_then(Value::as_str) == Some("remote") {
            // T7 one-scan pairing (spec §2.6): a pairingToken hello runs the
            // same RemoteAuth::exchange as POST /v2/auth/exchange right here
            // (relay channels have no HTTP), and hello_ack returns the minted
            // token. Failure — unknown/used/expired token, missing deviceId —
            // is the existing unauthorized_device path; a pairingToken hello
            // never falls back to a presented deviceToken.
            let pairing_hello = hello.get("pairingToken").and_then(Value::as_str);
            let token = if let Some(pairing_token) = pairing_hello {
                let minted = hello
                    .get("deviceId")
                    .and_then(Value::as_str)
                    .and_then(|device_id| {
                        state
                            .auth
                            .lock()
                            .ok()?
                            .exchange(pairing_token, device_id, now_seconds())
                            .ok()
                    });
                if minted.is_none() {
                    let _ = send_error(
                        &mut socket,
                        None,
                        "unauthorized_device",
                        "Pairing token rejected",
                    )
                    .await;
                    return;
                }
                minted
            } else {
                hello
                    .get("deviceToken")
                    .and_then(Value::as_str)
                    .map(str::to_owned)
            };
            let principal = token
                .as_deref()
                .and_then(|token| state.auth.lock().ok()?.authenticate(token).ok().flatten());
            if principal.is_none() {
                let _ = send_error(
                    &mut socket,
                    None,
                    "unauthorized_device",
                    "Device token rejected",
                )
                .await;
                return;
            }
            (principal, token, pairing_hello.is_some())
        } else {
            (None, None, false)
        };
    // Contract 1 (D1): a paired device's view is seeded from the pairing
    // owner's live binding the moment the device first authenticates, so the
    // device keeps operating after the window detaches or the daemon restarts.
    if let Some(principal) = device_principal.as_ref() {
        seed_device_view(&state, principal);
    }
    // T10 (spec §2.9): a remote-authenticated session is kickable. The DB
    // re-check right after registration closes the revoke-vs-hello race: a
    // revoke that deleted the device record between the hello-time
    // authenticate and this registration missed the kick and must still end
    // the session here.
    let mut device_kick = device_principal.as_ref().map(|principal| {
        let lease = state.remote_devices.register(&principal.device_id);
        let record_gone = device_token.as_deref().is_some_and(|token| {
            state
                .auth
                .lock()
                .ok()
                .and_then(|auth| auth.authenticate(token).ok().flatten())
                .is_none()
        });
        (lease, record_gone)
    });
    if device_kick
        .as_ref()
        .is_some_and(|(_, record_gone)| *record_gone)
    {
        return;
    }
    let context = match hello.get("clientType").and_then(Value::as_str) {
        Some("desktop") => {
            let capability = hello
                .get("desktopCapability")
                .and_then(Value::as_str)
                .unwrap_or("");
            let Some(registry) = state
                .owner_registry
                .lock()
                .ok()
                .and_then(|slot| slot.clone())
            else {
                let _ = send_error(
                    &mut socket,
                    None,
                    "unauthenticated",
                    "Desktop capability rejected",
                )
                .await;
                return;
            };
            let Some(owner) = registry.authenticate(capability) else {
                let _ = send_error(
                    &mut socket,
                    None,
                    "unauthenticated",
                    "Desktop capability rejected",
                )
                .await;
                return;
            };
            HostClientContext::desktop(
                registration_key.clone(),
                owner.clone(),
                registry.owner_current_workspace(&owner),
            )
        }
        Some("remote") => {
            // Only an owner-stamped pairing yields a device principal
            // (legacy LAN rows authenticate but carry no binding).
            let credential_hash = device_token
                .as_deref()
                .map(crate::remote_auth::credential_hash)
                .unwrap_or_default();
            let device = device_principal.and_then(|principal| {
                principal
                    .owner_id
                    .map(|owner_id| crate::host_router::DevicePrincipal {
                        device_id: principal.device_id,
                        owner_id,
                        credential_hash,
                    })
            });
            match device {
                Some(device) => HostClientContext::remote_device(registration_key.clone(), device),
                None => HostClientContext::remote(registration_key.clone()),
            }
        }
        Some("browser") | Some("unpaired") => HostClientContext::public(registration_key.clone()),
        _ => {
            let _ = send_error(
                &mut socket,
                None,
                "invalid_client_type",
                "Unsupported client type",
            )
            .await;
            return;
        }
    };
    // Wire whitelist (spec §12): `hello_ack.capabilities` is the additive
    // field that tells the client which faces it was admitted to. Old clients
    // read the ack by key and ignore it; the face set mirrors `admits()`.
    let capabilities = hello_capabilities(&context);
    let handshake = state
        .router
        .lock()
        .map_err(|_| "Host router unavailable".to_string())
        .and_then(|mut router| {
            router
                .connect(&registration_key, &hello, context)
                .map_err(|error| error.message)
        });
    if let Err(message) = handshake {
        let _ = send_error(&mut socket, None, "handshake_rejected", &message).await;
        return;
    }
    // A one-scan pairing hello gets the freshly minted device token back in
    // the ack (spec §2.6); returning devices already hold theirs.
    let mut hello_ack = json!({
        "type": "hello_ack",
        "protocolVersion": PROTOCOL_VERSION,
        "capabilities": capabilities,
    });
    if pairing_minted {
        if let Some(token) = device_token.as_deref() {
            hello_ack["deviceToken"] = json!(token);
        }
    }
    if socket
        .send(Message::Text(hello_ack.to_string().into()))
        .await
        .is_err()
    {
        return;
    }

    let mut runtime_events = state.runtimes.subscribe();
    let mut host_events = state.host_events.subscribe();
    // Instance ids: the runtime's stable identity, which a take-over
    // (owner/generation move) leaves intact.
    let mut subscriptions: HashSet<String> = HashSet::new();
    let client_context = state
        .router
        .lock()
        .ok()
        .and_then(|router| router.client_context(&registration_key).cloned());

    // Greet desktop clients with the owner-scoped bootstrap frame (workspace
    // generation + live ephemeral instances) before the request loop starts.
    // Terminal/Git/UI surfaces gate on this frame's workspaceGeneration.
    if let Some(context) = client_context
        .as_ref()
        .filter(|context| context.kind == crate::host_router::ClientKind::Desktop)
    {
        if let Some(owner) = context.owner_id.as_ref() {
            let hub = state
                .ephemeral_hub
                .lock()
                .ok()
                .and_then(|slot| slot.clone());
            if let Some(hub) = hub {
                let generation = state
                    .owner_registry
                    .lock()
                    .ok()
                    .and_then(|registry| registry.clone())
                    .and_then(|registry| registry.current_workspace_generation(owner))
                    .unwrap_or(0);
                let _ = send_checked(
                    &mut socket,
                    hub.bootstrap_value(owner, generation),
                    PayloadKind::Event,
                )
                .await;
            }
        }
    }

    // Detached Git commits can finish while browser socket is disconnected.
    // Replay outcomes only to same desktop owner and current workspace generation;
    // this preserves owner isolation without restoring broker-side routing.
    if let Some(context) = client_context
        .as_ref()
        .filter(|context| context.kind == crate::host_router::ClientKind::Desktop)
    {
        if let (Some(owner), Some(service), Some(registry)) = (
            context.owner_id.as_ref(),
            state.git_service.lock().ok().and_then(|slot| slot.clone()),
            state
                .owner_registry
                .lock()
                .ok()
                .and_then(|slot| slot.clone()),
        ) {
            if let Some((root, _)) = registry.current_workspace(owner) {
                if let Some(generation) = registry.current_workspace_generation(owner) {
                    for outcome in service.take_pending_outcomes(owner.as_str(), &root, generation)
                    {
                        if !send_checked(
                            &mut socket,
                            json!({
                                "type": "git_commit_result",
                                "requestId": outcome.request_id,
                                "workspaceGeneration": outcome.generation,
                                "status": outcome.status,
                                "commitOid": outcome.commit_oid,
                                "hookChangedTree": outcome.hook_changed_tree,
                                "error": outcome.error,
                            }),
                            PayloadKind::Event,
                        )
                        .await
                        {
                            return;
                        }
                    }
                }
            }
        }
    }
    // One writer owns the socket. Routed requests run independently so a slow
    // Pi RPC cannot block sidebar data-plane reads or runtime event delivery.
    let (mut socket_sink, mut socket_stream) = socket.split();
    let (outgoing_tx, mut outgoing_rx) = tokio::sync::mpsc::unbounded_channel::<Message>();
    let writer = tokio::spawn(async move {
        while let Some(message) = outgoing_rx.recv().await {
            if socket_sink.send(message).await.is_err() {
                break;
            }
        }
    });

    let connection_cancel = ConnectionCancel::new();
    loop {
        tokio::select! {
            // T10: device revocation flips the lease signal — exit through
            // the shared teardown below, exactly like a socket close.
            _ = async {
                match device_kick.as_mut() {
                    Some((lease, _)) => lease.kicked().await,
                    None => std::future::pending().await,
                }
            } => break,
            incoming = socket_stream.next() => {
                let Some(Ok(message)) = incoming else { break };
                let Message::Text(text) = message else {
                    if matches!(message, Message::Close(_)) { break; }
                    continue;
                };
                let frame = match serde_json::from_str::<Value>(&text) {
                    Ok(frame) => frame,
                    Err(_) => {
                        let _ = outgoing_tx.send(outbound_message(
                            structured_error(None, "invalid_json", "Invalid JSON frame"),
                            PayloadKind::Response,
                        ));
                        continue;
                    }
                };
                let request_id = frame
                    .get("requestId")
                    .and_then(Value::as_str)
                    .map(str::to_owned);
                // Owner-scoped ephemeral RPC frames bypass the router: the hub
                // derives the owner from the authenticated context and routes
                // to the instance runtime. Responses flow back as
                // `ephemeral_event` frames on the owner's event stream.
                if frame.get("type").and_then(Value::as_str) == Some("ephemeral_command") {
                    // Off the socket loop: a parked forward_command (slow Pi
                    // RPC up to its 30s bound) must not stall data-plane
                    // reads or event delivery for the rest of this socket.
                    let state = Arc::clone(&state);
                    let context = client_context.clone();
                    let outgoing_tx = outgoing_tx.clone();
                    let request_id = request_id.clone();
                    tokio::spawn(async move {
                        let hub = state
                            .ephemeral_hub
                            .lock()
                            .ok()
                            .and_then(|slot| slot.clone());
                        let outcome = match (hub, context.as_ref()) {
                            (Some(hub), Some(context))
                                if context.kind == crate::host_router::ClientKind::Desktop =>
                            {
                                let owner = context
                                    .owner_id
                                    .as_ref()
                                    .ok_or_else(|| {
                                        "ephemeral transport requires an authenticated owner"
                                            .to_string()
                                    });
                                match owner {
                                    Ok(owner) => {
                                        let instance_id = frame
                                            .get("ephemeralInstanceId")
                                            .and_then(Value::as_str)
                                            .unwrap_or("")
                                            .to_string();
                                        let generation = frame
                                            .get("generation")
                                            .and_then(Value::as_u64)
                                            .unwrap_or(0);
                                        let command_request_id = frame
                                            .get("requestId")
                                            .and_then(Value::as_str)
                                            .unwrap_or("");
                                        let payload =
                                            frame.get("payload").cloned().unwrap_or(Value::Null);
                                        hub.forward_command(
                                            &state.runtimes,
                                            owner,
                                            &instance_id,
                                            generation,
                                            payload,
                                            command_request_id,
                                        )
                                        .await
                                    }
                                    Err(error) => Err(error),
                                }
                            }
                            _ => Err("ephemeral transport requires a desktop owner".to_string()),
                        };
                        if let Err(error) = outcome {
                            let _ = outgoing_tx.send(outbound_message(
                                json!({
                                    "type": "ephemeral_command_failed",
                                    "requestId": request_id,
                                    "error": error,
                                }),
                                PayloadKind::Response,
                            ));
                        }
                    });
                    continue;
                }
                // Terminal PTY lifecycle: owner-scoped `terminal_command`
                // envelopes carry their payload inline; the manager answers
                // synchronously (terminal_listed/created/...) and streams
                // output later through the owner event channel.
                if frame.get("type").and_then(Value::as_str) == Some("terminal_command") {
                    let manager = state
                        .terminal_manager
                        .lock()
                        .ok()
                        .and_then(|slot| slot.clone());
                    // Errors carry the approved rejection code when the failure
                    // is an admission decision; dispatch failures stay legacy.
                    let outcome: Result<Value, (Option<&'static str>, String)> =
                        match (manager, client_context.as_ref()) {
                        // D2 device branch (contract 1): a paired device drives
                        // a terminal rooted at its own view's workspace — never
                        // the pairing window's registry binding, which may be a
                        // different workspace or gone entirely (D1).
                        (Some(manager), Some(context))
                            if context.kind != crate::host_router::ClientKind::Desktop =>
                        {
                            // Authentication first (unchanged), then the
                            // approved binding admission of plan §3.
                            match context.data_plane_owner() {
                                None => Err((
                                    None,
                                    "terminal commands require a paired device".to_string(),
                                )),
                                Some(_) => match admit_device_terminal(&state, context, &frame) {
                                    Ok(admission) => {
                                        let payload =
                                            frame.get("payload").cloned().unwrap_or(Value::Null);
                                        state
                                            .runtimes
                                            .with_live_terminal_target(&admission.target, || {
                                                manager.dispatch(
                                                    &admission.owner,
                                                    &admission.root,
                                                    &payload,
                                                )
                                            })
                                            .map_err(|error| {
                                                (Some("terminal_runtime_unavailable"), error)
                                            })
                                            .and_then(|inner| inner.map_err(|error| (None, error)))
                                    }
                                    Err((code, error)) => Err((Some(code), error)),
                                },
                            }
                        }
                        (Some(manager), Some(context))
                            if context.kind == crate::host_router::ClientKind::Desktop =>
                        {
                            let Some(owner) = context.owner_id.as_ref() else {
                                break;
                            };
                            let root = state
                                .owner_registry
                                .lock()
                                .ok()
                                .and_then(|registry| registry.clone())
                                .and_then(|registry| {
                                    // Terminals are workspace-scoped: Registered-only;
                                    // a landing placeholder root never hosts a PTY.
                                    match registry.owner_current_workspace(owner) {
                                        crate::window_owner::OwnerWorkspaceSnapshot::Registered {
                                            root,
                                            ..
                                        } => Some(root),
                                        _ => None,
                                    }
                                });
                            match root {
                                Some(root) => {
                                    let payload =
                                        frame.get("payload").cloned().unwrap_or(Value::Null);
                                    manager
                                        .dispatch(owner, &root, &payload)
                                        .map_err(|error| (None, error))
                                }
                                None => Err((
                                    None,
                                    "terminal commands require a registered workspace"
                                        .to_string(),
                                )),
                            }
                        }
                        _ => Err((
                            None,
                            "terminal transport requires a desktop owner".to_string(),
                        )),
                    };
                    let outgoing = match outcome {
                        Ok(mut value) => {
                            if let Some(object) = value.as_object_mut() {
                                object.insert(
                                    "requestId".into(),
                                    Value::String(request_id.clone().unwrap_or_default()),
                                );
                            }
                            value
                        }
                        Err((code, error)) => {
                            let mut failed = json!({
                                "type": "terminal_command_failed",
                                "requestId": request_id,
                                "error": error,
                            });
                            if let Some(code) = code {
                                failed["code"] = Value::String(code.to_string());
                            }
                            failed
                        }
                    };
                    if outgoing_tx.send(outbound_message(outgoing, PayloadKind::Response)).is_err() {
                        break;
                    }
                    continue;
                }
                let routed = state
                    .router
                    .lock()
                    .map_err(|_| ("router_unavailable", "Host router unavailable".to_string()))
                    .and_then(|router| {
                        router
                            .route(&registration_key, &frame)
                            .map_err(|error| (error.code, error.message))
                    });
                let mut after_response = Vec::new();
                let progress_frames = Arc::new(Mutex::new(Vec::<Value>::new()));
                let progress_sink = {
                    let progress_frames = Arc::clone(&progress_frames);
                    let request_id = request_id.clone();
                    Arc::new(move |data: Value| {
                        if let Ok(mut frames) = progress_frames.lock() {
                            frames.push(json!({
                                "type": "control_progress",
                                "requestId": request_id,
                                "data": data,
                            }));
                        }
                    }) as ProgressSink
                };
                let response = match routed {
                    Ok(RoutedAction::Subscribe { request_id, target, .. }) => {
                        match serde_json::from_value::<RuntimeTarget>(target) {
                            Ok(requested) => {
                                let target = state.runtimes.target_for_session(&requested.workspace_id, &requested.session_id);
                                // Any authenticated desktop owner may watch a live
                                // runtime's activity (sidebar green/blue dots across
                                // workspaces); command admission stays authorize_target's
                                // job in runtime_request dispatch.
                                let desktop_owner = client_context.as_ref().is_some_and(
                                    |context| {
                                        crate::host_router::admits(
                                            context,
                                            crate::host_router::RequestFace::RuntimeSubscribe,
                                        )
                                    },
                                );
                                if let Some(target) = target.filter(|target| desktop_owner && runtime_target_is_live(&state, target)) {
                                // Subscriptions key on the runtime's stable identity.
                                // A take-over moves owner and generation but never
                                // the instance, and the stream a window is already
                                // watching must survive that move (design §7).
                                subscriptions.insert(target.instance_id.clone());
                                // Pending blocking dialogs replay only to the
                                // subscriber whose workspace generation still matches
                                // (upstream extension_ui_requires_owner semantics).
                                if authorize_target(&state, client_context.as_ref(), &target) {
                                    if let Ok(pending) = state.runtimes.pending_extension_ui(&target) {
                                        after_response.extend(pending.into_iter().map(runtime_event_frame));
                                    }
                                }
                                Ok(json!({ "type": "runtime_subscribed", "requestId": request_id }))
                                } else {
                                    Err(("unauthorized_target", "Runtime target is not authorized".into()))
                                }
                            }
                            Err(_) => Err(("invalid_target", "Runtime target is invalid".into())),
                        }
                    }
                    Ok(action) => {
                        let state = Arc::clone(&state);
                        let context = client_context.clone();
                        let outgoing_tx = outgoing_tx.clone();
                        let task_cancel = connection_cancel.clone();
                        // Snapshot-scale replies (get_tree) must share the
                        // Snapshot payload limit, so capture the command type
                        // before dispatch consumes the action.
                        let command_type = match &action {
                            RoutedAction::Runtime { frame, .. } => frame
                                .pointer("/command/type")
                                .and_then(Value::as_str)
                                .map(str::to_owned),
                            _ => None,
                        };
                        let trace_get_tree = command_type.as_deref() == Some("get_tree");
                        let t0 = std::time::Instant::now();
                        tokio::spawn(async move {
                            let response = dispatch(
                                action,
                                &state,
                                context.as_ref(),
                                progress_sink,
                                Some(task_cancel.clone()),
                            )
                            .await;
                            if task_cancel.is_cancelled() {
                                return;
                            }
                            for progress in progress_frames.lock().map(|frames| frames.clone()).unwrap_or_default() {
                                if task_cancel.is_cancelled() {
                                    return;
                                }
                                let _ = outgoing_tx.send(outbound_message(progress, PayloadKind::Progress));
                            }
                            let outgoing = match response {
                                Ok(value) => value,
                                Err((code, message)) => {
                                    structured_error(request_id.as_deref(), code, &message)
                                }
                            };
                            let kind = outbound_payload_kind(
                                outgoing.get("type").and_then(Value::as_str),
                                command_type.as_deref(),
                            );
                            if trace_get_tree {
                                log::info!(
                                    "[get_tree] dispatched: requestId={:?} elapsed={}ms size={}B kind={:?}",
                                    request_id,
                                    t0.elapsed().as_millis(),
                                    outgoing.to_string().len(),
                                    kind
                                );
                            }
                            if task_cancel.is_cancelled() {
                                return;
                            }
                            let _ = outgoing_tx.send(outbound_message(outgoing, kind));
                        });
                        continue;
                    }
                    Err((code, message)) => Err((code, message)),
                };
                let outgoing = match response {
                    Ok(value) => value,
                    Err((code, message)) => structured_error(request_id.as_deref(), code, &message),
                };
                let outbound_kind = match outgoing.get("type").and_then(Value::as_str) {
                    Some("runtime_snapshot") => PayloadKind::Snapshot,
                    Some("control_progress") => PayloadKind::Progress,
                    Some("runtime_event") | Some("event_sequence_gap") => PayloadKind::Event,
                    _ => PayloadKind::Response,
                };
                if outgoing_tx.send(outbound_message(outgoing, outbound_kind)).is_err() {
                    break;
                }
                for replay in after_response {
                    if outgoing_tx.send(outbound_message(replay, PayloadKind::Event)).is_err() {
                        connection_cancel.cancel();
                        return;
                    }
                }
            }
            host_event = host_events.recv() => {
                match host_event {
                    Ok(event)
                        if client_context
                            .as_ref()
                            .is_some_and(|context| event_reaches_client(&event, context)) => {
                            if outgoing_tx.send(outbound_message(event.value, PayloadKind::Event)).is_err() {
                                break;
                            }
                        }
                    Ok(_) => {}
                    Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {
                        // The owner/global stream overflowed: some fact was
                        // dropped, so this client's task state is no longer
                        // provable. Say so explicitly instead of letting a stale
                        // light stand until the next unrelated read
                        // (spec §2.2.4).
                        if outgoing_tx
                            .send(outbound_message(task_facts_stale_frame(), PayloadKind::Event))
                            .is_err()
                        {
                            break;
                        }
                        // This owner's outbound backlog overflowed, so the last
                        // dropped frame may have been the one that mattered (a
                        // terminal output sequence, for instance) and silence would
                        // leave the page permanently out of step. Ask this owner to
                        // re-list instead: one owner-local notice through the
                        // current connection, never a rebroadcast, and it carries no
                        // terminal identity from another workspace.
                        if client_context.as_ref().is_some_and(|context| {
                            matches!(
                                context.kind,
                                crate::host_router::ClientKind::Desktop
                                    | crate::host_router::ClientKind::Remote
                            )
                        }) && outgoing_tx
                            .send(outbound_message(
                                owner_lag_resync_frame(),
                                PayloadKind::Event,
                            ))
                            .is_err()
                        {
                            break;
                        }
                    }
                    Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
                }
            }
            event = runtime_events.recv() => {
                match event {
                    Ok(event) if subscriptions.contains(&event.target.instance_id) => {
                        // Blocking dialogs stay scoped to the authorize_target-passing
                        // subscriber (upstream extension_ui_requires_owner): a page
                        // viewing another workspace never pops the old workspace's
                        // questionnaire. Every other event flows to any subscribed
                        // desktop owner so background agent activity keeps the
                        // sidebar's streaming/unread dots live across workspaces. The
                        // subscription itself outlives a workspace transition.
                        if extension_ui_requires_owner(&event.event)
                            && !authorize_target(&state, client_context.as_ref(), &event.target)
                        {
                            continue;
                        }
                        let outgoing = runtime_event_frame(event);
                        if outgoing_tx.send(outbound_message(outgoing, PayloadKind::Event)).is_err() {
                            break;
                        }
                    }
                    Ok(_) => {}
                    Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {
                        let outgoing = structured_error(
                            None,
                            "event_sequence_gap",
                            "Runtime events were missed; request a snapshot",
                        );
                        if outgoing_tx.send(outbound_message(outgoing, PayloadKind::Event)).is_err() {
                            break;
                        }
                    }
                    Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
                }
            }
        }
    }
    connection_cancel.cancel();
    drop(outgoing_tx);
    let _ = writer.await;
    if let Ok(mut router) = state.router.lock() {
        router.disconnect(&registration_key);
    }
    // Every preview stream opened on this connection drops its fd here when
    // the socket goes away without an explicit close.
    state.file_streams.close_client(&registration_key);
}

/// Sink-error marker for the relay session socket; the pipeline discards
/// socket errors, so it carries no information (same shape as the
/// adapter-contract test double).
struct RelaySocketClosed;

/// In-memory session socket bridging one relay data channel into
/// [`run_session`] (spec §2.2 — the Paseo `attachSocket(transport:"relay")`
/// counterpart): decrypted plaintext arrives on `inbound`, session frames
/// leave on `outbound` for the encrypted-channel pump.
struct RelaySessionSocket {
    inbound: tokio::sync::mpsc::UnboundedReceiver<Message>,
    outbound: tokio::sync::mpsc::UnboundedSender<Message>,
}

impl futures_util::Stream for RelaySessionSocket {
    type Item = Result<Message, RelaySocketClosed>;

    fn poll_next(
        self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
    ) -> std::task::Poll<Option<Self::Item>> {
        self.get_mut()
            .inbound
            .poll_recv(cx)
            .map(|frame| frame.map(Ok))
    }
}

impl futures_util::Sink<Message> for RelaySessionSocket {
    type Error = RelaySocketClosed;

    fn poll_ready(
        self: std::pin::Pin<&mut Self>,
        _: &mut std::task::Context<'_>,
    ) -> std::task::Poll<Result<(), Self::Error>> {
        std::task::Poll::Ready(Ok(()))
    }

    fn start_send(self: std::pin::Pin<&mut Self>, item: Message) -> Result<(), Self::Error> {
        self.outbound.send(item).map_err(|_| RelaySocketClosed)
    }

    fn poll_flush(
        self: std::pin::Pin<&mut Self>,
        _: &mut std::task::Context<'_>,
    ) -> std::task::Poll<Result<(), Self::Error>> {
        std::task::Poll::Ready(Ok(()))
    }

    fn poll_close(
        self: std::pin::Pin<&mut Self>,
        _: &mut std::task::Context<'_>,
    ) -> std::task::Poll<Result<(), Self::Error>> {
        std::task::Poll::Ready(Ok(()))
    }
}

/// One live relay-backed session: the inbound sender the transport's
/// decrypted frames flow through. Dropping it ends the session stream.
struct RelayBridgeSession {
    inbound: tokio::sync::mpsc::UnboundedSender<Message>,
}

/// The concrete [`crate::relay::transport::RelaySessionSink`] (relay plan
/// T5): every E2EE-ready relay data channel becomes one `run_session` task
/// under `SessionTransport::Relay`, so relay sessions get the identical
/// hello/auth/request pipeline as loopback sockets — remote-only admission
/// and internal-id registration included.
pub struct RelaySessionBridge {
    state: Arc<HostState>,
    sessions: std::sync::Mutex<HashMap<String, RelayBridgeSession>>,
}

impl RelaySessionBridge {
    fn new(state: Arc<HostState>) -> Self {
        Self {
            state,
            sessions: std::sync::Mutex::new(HashMap::new()),
        }
    }
}

#[async_trait::async_trait]
impl crate::relay::transport::RelaySessionSink for RelaySessionBridge {
    async fn on_connection_state(&self, _state: crate::relay::transport::ConnectionState) {
        // Transport state feeds the T6 status op; the session bridge has no
        // per-state behavior.
    }

    async fn open_session(
        &self,
        connection_id: String,
        channel: crate::relay::transport::EncryptedChannelHandle,
    ) {
        let (inbound_tx, inbound_rx) = tokio::sync::mpsc::unbounded_channel::<Message>();
        let (outbound_tx, mut outbound_rx) = tokio::sync::mpsc::unbounded_channel::<Message>();
        // Outbound pump: session frames → sealed wire frames on the channel.
        // When the session task exits the outbound stream ends and the pump
        // closes the channel, tearing the data connection down with it.
        tokio::spawn(async move {
            while let Some(message) = outbound_rx.recv().await {
                if let Message::Text(text) = message {
                    if !channel.send(text.to_string()) {
                        break;
                    }
                }
            }
            channel.close();
        });
        let socket = RelaySessionSocket {
            inbound: inbound_rx,
            outbound: outbound_tx,
        };
        let transport = SessionTransport::Relay {
            routing_id: connection_id.clone(),
            declared_client_id: None,
        };
        let state = Arc::clone(&self.state);
        tokio::spawn(run_session(socket, state, transport));
        self.sessions.lock().unwrap().insert(
            connection_id,
            RelayBridgeSession {
                inbound: inbound_tx,
            },
        );
    }

    async fn data_frame(&self, connection_id: &str, payload: String) {
        if let Some(session) = self.sessions.lock().unwrap().get(connection_id) {
            let _ = session.inbound.send(Message::Text(payload.into()));
        }
    }

    async fn close_session(&self, connection_id: &str) {
        // Dropping the inbound sender ends the session stream; run_session
        // unregisters its internal id on the way out.
        self.sessions.lock().unwrap().remove(connection_id);
    }
}

/// "Your task facts are no longer provable": the client must reconcile against
/// a fresh snapshot instead of trusting what it has (spec §2.2.4). Carries no
/// facts of its own, so it can never be mistaken for one.
pub(crate) fn task_facts_stale_frame() -> Value {
    json!({ "type": "task_facts_stale", "reason": "lagged" })
}

/// Which authenticated clients an owner/global event reaches.
///
/// Owner events (git_status, git_diff, git_command_failed) reach both
/// principals: a desktop owner by its window binding, a paired device by its
/// pairing owner (the Desktop-only gate starved the remote Git panel — the
/// daemon emits git results as owner events, and the device's relay session
/// silently dropped every one). A `desktop_only` push (task facts) never
/// reaches a paired device: those facts are the machine's own windows' state.
fn event_reaches_client(
    event: &crate::host_control::OwnerEvent,
    context: &HostClientContext,
) -> bool {
    if event.desktop_only && !matches!(context.kind, crate::host_router::ClientKind::Desktop) {
        return false;
    }
    matches!(
        context.kind,
        crate::host_router::ClientKind::Desktop | crate::host_router::ClientKind::Remote
    ) && event
        .owner
        .as_ref()
        .is_none_or(|owner| context.data_plane_owner() == Some(owner.as_str()))
}

fn runtime_event_frame(event: crate::native_pi_manager::NativeRuntimeEvent) -> Value {
    json!({
        "type": "runtime_event",
        "target": event.target,
        "sequence": event.sequence,
        "event": event.event,
    })
}

fn runtime_target_is_live(state: &HostState, target: &RuntimeTarget) -> bool {
    // Wire targets carry only the routing triple; the live entry is the
    // authority. Matching the triple against the resolved runtime is enough —
    // owner/generation equality is authorize_target's job, host-side.
    state
        .runtimes
        .target_for_session_id(&target.session_id)
        .is_some_and(|live| {
            live.workspace_id == target.workspace_id && live.instance_id == target.instance_id
        })
}

/// Blocking dialogs demand an answer only the owning window can give; they
/// must never surface in a page that is viewing another workspace (upstream
/// `extension_ui_requires_owner`). Non-blocking UI payloads (`setWidget`,
/// `notify`) are ordinary subscribed events.
fn extension_ui_requires_owner(event: &Value) -> bool {
    if event.get("type").and_then(Value::as_str) != Some("extension_ui_request") {
        return false;
    }
    matches!(
        event.get("method").and_then(Value::as_str),
        Some("select" | "confirm" | "input" | "editor")
    )
}

/// The faces this principal is admitted to, advertised in `hello_ack`
/// (contract 1 sender, plan T5). Field names are the face set — `native` (the
/// desktop control plane), `navigation`, `git`, `terminal`, `management` — and
/// each one is exactly a row of the D2 action matrix. A client that does not
/// know the field keeps its old behavior (T8 gates on it).
fn hello_capabilities(context: &HostClientContext) -> Value {
    let desktop = context.kind == crate::host_router::ClientKind::Desktop;
    let navigation = desktop || context.data_plane_owner().is_some();
    let mut capabilities = json!({
        // `native` describes the HOST (it has native runtimes), not who is
        // asking: a paired device drives the same workspaces. Reporting it as
        // desktop-only made the client hide the whole registry (no workspaces
        // in the sidebar). Management stays desktop-only.
        "native": navigation,
        "navigation": navigation,
        "git": navigation,
        "terminal": navigation,
        "management": desktop,
        "historyPaging": true,
    });
    if !desktop {
        // Approved revision (plan 2026-11-03 §1): Remote terminal commands are
        // admitted only against the page's workspace identity and one exact
        // live runtime, on every command family. Only this server — which
        // enforces the whole contract — may advertise it; a boolean `terminal`
        // face or a protocol version proves nothing.
        capabilities["terminalBindingVersion"] = json!(TERMINAL_BINDING_VERSION);
    }
    capabilities
}

/// The approved Remote terminal binding revision. Bumping it is a wire change.
const TERMINAL_BINDING_VERSION: u64 = 1;

/// Largest integer JavaScript represents exactly (`Number.MAX_SAFE_INTEGER`):
/// a generation above it cannot round-trip through the client unchanged.
const JS_MAX_SAFE_INTEGER: u64 = 9_007_199_254_740_991;

/// Approved Remote terminal binding (plan 2026-11-03 §3): the page's workspace
/// identity plus the canonical bootstrap target's session/instance. Owner,
/// filesystem root, and workspace registration stay server-derived.
struct TerminalBinding {
    workspace_id: String,
    workspace_generation: u64,
    session_id: String,
    instance_id: String,
}

/// A validated admission: everything `TerminalManager::dispatch` needs, taken
/// from one device-view snapshot and one exact runtime target.
struct DeviceTerminalAdmission {
    owner: crate::window_owner::OwnerId,
    root: std::path::PathBuf,
    target: RuntimeTarget,
}

/// Read the approved binding fields: absent means a legacy client, present but
/// The four binding fields the approved contract requires (plan §3).
const TERMINAL_BINDING_FIELDS: [&str; 4] = [
    "workspaceId",
    "sessionId",
    "instanceId",
    "workspaceGeneration",
];

/// Read the approved binding fields. Precedence is part of the contract
/// (authentication → schema → view/root → runtime), and schema is two steps: a
/// *missing* field is a legacy frame (`terminal_protocol_unsupported`) whatever
/// the supplied fields look like, so presence is settled before any type or
/// range check.
fn terminal_binding_from_frame(frame: &Value) -> Result<TerminalBinding, (&'static str, String)> {
    if let Some(missing) = TERMINAL_BINDING_FIELDS
        .into_iter()
        .find(|field| frame.get(*field).is_none())
    {
        return Err((
            "terminal_protocol_unsupported",
            format!("terminal binding field {missing} is required"),
        ));
    }
    let text = |field: &'static str| -> Result<String, (&'static str, String)> {
        match frame.get(field) {
            Some(Value::String(value)) if !value.is_empty() => Ok(value.clone()),
            _ => Err((
                "terminal_binding_invalid",
                format!("terminal binding field {field} must be a nonempty string"),
            )),
        }
    };
    let workspace_id = text("workspaceId")?;
    let session_id = text("sessionId")?;
    let instance_id = text("instanceId")?;
    let workspace_generation = match frame.get("workspaceGeneration").and_then(Value::as_u64) {
        Some(value) if value <= JS_MAX_SAFE_INTEGER => value,
        _ => {
            return Err((
                "terminal_binding_invalid",
                "terminal binding field workspaceGeneration must be a nonnegative safe integer"
                    .to_string(),
            ))
        }
    };
    Ok(TerminalBinding {
        workspace_id,
        workspace_generation,
        session_id,
        instance_id,
    })
}

/// Approved admission order (plan §3): schema → one device-view snapshot
/// (workspace + generation, then the registered root from that same snapshot)
/// → the exact live runtime. The caller runs `dispatch` under the runtime
/// admission guard, so a stop that wins the guard makes every later command
/// here fail instead of mutating terminal state.
fn admit_device_terminal(
    state: &HostState,
    context: &HostClientContext,
    frame: &Value,
) -> Result<DeviceTerminalAdmission, (&'static str, String)> {
    let binding = terminal_binding_from_frame(frame)?;
    let device = context.device.as_ref().ok_or((
        "terminal_binding_mismatch",
        "terminal commands require an authenticated device".to_string(),
    ))?;
    // One snapshot: the root is resolved from the same view that was compared,
    // never from a second read.
    let view = device_view_for(state, &device.device_id).ok_or((
        "terminal_binding_mismatch",
        "the device has no workspace view yet".to_string(),
    ))?;
    if view.workspace_id != binding.workspace_id || view.generation != binding.workspace_generation
    {
        return Err((
            "terminal_binding_mismatch",
            "the page workspace binding no longer matches the device view".to_string(),
        ));
    }
    let root = state.data.workspace_root(&view.workspace_id).map_err(|_| {
        (
            "terminal_binding_mismatch",
            "the page workspace is not registered".to_string(),
        )
    })?;
    Ok(DeviceTerminalAdmission {
        owner: crate::window_owner::OwnerId::from_string(device.owner_id.clone()),
        root,
        // The expected target is built from the *page's* verified values, never
        // from the live registry entry (B1): inheriting the runtime's generation
        // here would silently accept a same-instance generation rebind, because
        // the guard's exact comparison would then compare the live value with
        // itself. Owner stays server-derived; workspace, session, instance and
        // generation are the page's captured binding. The admission guard
        // resolves the exact runtime by this instance and rejects any drift.
        target: RuntimeTarget {
            workspace_id: binding.workspace_id,
            session_id: binding.session_id,
            instance_id: binding.instance_id,
            owner_id: Some(device.owner_id.clone()),
            workspace_generation: binding.workspace_generation,
        },
    })
}

fn current_registered_context(state: &HostState, context: &HostClientContext) -> bool {
    let Some(owner) = context.owner_id.as_ref() else {
        return false;
    };
    let current = state
        .owner_registry
        .lock()
        .ok()
        .and_then(|registry| registry.clone())
        .map(|registry| registry.owner_current_workspace(owner));
    matches!(
        current,
        Some(crate::window_owner::OwnerWorkspaceSnapshot::Registered {
            wid,
            generation,
            ..
        }) if context.kind == crate::host_router::ClientKind::Desktop
            && context.workspace_id.as_deref() == Some(wid.as_str())
            && context.workspace_generation == Some(generation)
    )
}

/// The desktop owner's CURRENT registry binding names `workspace_id`.
/// Dynamic on purpose: the hello-time ctx snapshot goes stale after an
/// in-place workspace adoption (same socket, new workspace), and comparing
/// against the snapshot there would reject every data op of the adopted
/// workspace until the page reconnected. A stale socket still cannot read a
/// workspace the owner left — the frame must name the owner's current wid.
fn owner_currently_registered_to(
    state: &HostState,
    context: &HostClientContext,
    workspace_id: Option<&str>,
) -> bool {
    let Some(owner) = context.owner_id.as_ref() else {
        return false;
    };
    let Some(workspace_id) = workspace_id else {
        return false;
    };
    state
        .owner_registry
        .lock()
        .ok()
        .and_then(|slot| slot.clone())
        .map(|registry| {
            matches!(
                registry.owner_current_workspace(owner),
                crate::window_owner::OwnerWorkspaceSnapshot::Registered { wid, .. }
                    if wid == workspace_id
            )
        })
        .unwrap_or(false)
}

/// Authority snapshot captured at admission for a long-running preview: the
/// workspace binding may be revoked (transition committed) while the request
/// waits for a permit or converts.
#[derive(Clone)]
pub(crate) struct PreviewScope {
    pub(crate) owner: crate::window_owner::OwnerId,
    pub(crate) workspace_id: String,
    pub(crate) generation: u64,
    /// `Some` iff the scope came from a device view (contract 1): a device
    /// scope is validated against its own persisted view, never the registry.
    pub(crate) device_id: Option<String>,
}

fn preview_scope_from(context: &HostClientContext) -> Option<PreviewScope> {
    Some(PreviewScope {
        owner: context.owner_id.clone()?,
        workspace_id: context.workspace_id.clone()?,
        generation: context.workspace_generation?,
        device_id: None,
    })
}

fn preview_scope_valid(state: &HostState, scope: &PreviewScope) -> bool {
    if let Some(device_id) = scope.device_id.as_deref() {
        // Contract 1: the device's own view is the authority for the whole
        // lifetime of its requests — a window transition is not its business.
        return device_view_for(state, device_id).is_some_and(|current| {
            current.workspace_id == scope.workspace_id && current.generation == scope.generation
        });
    }
    state
        .owner_registry
        .lock()
        .ok()
        .and_then(|registry| registry.clone())
        .map(|registry| registry.owner_current_workspace(&scope.owner))
        .is_some_and(|snapshot| {
            matches!(
                snapshot,
                crate::window_owner::OwnerWorkspaceSnapshot::Registered {
                    wid,
                    generation,
                    ..
                } if wid == scope.workspace_id && generation == scope.generation
            )
        })
}

/// Preview MIME type by extension (images and PDF only); everything else is
/// treated as UTF-8 text by the `file_read` / stream `read` branches.
fn preview_mime_type(path: &str) -> Option<&'static str> {
    match Path::new(path)
        .extension()
        .and_then(|ext| ext.to_str())
        .map(|ext| ext.to_ascii_lowercase())
        .as_deref()
    {
        Some("png") => Some("image/png"),
        Some("jpg") | Some("jpeg") => Some("image/jpeg"),
        Some("gif") => Some("image/gif"),
        Some("webp") => Some("image/webp"),
        Some("svg") => Some("image/svg+xml"),
        Some("ico") => Some("image/x-icon"),
        Some("bmp") => Some("image/bmp"),
        Some("pdf") => Some("application/pdf"),
        _ => None,
    }
}

/// Native Office preview: the candidate branch of `file_read` (spec
/// 2026-09-17). Two permits cap concurrent in-memory parsing; the captured
/// PreviewScope is revalidated before waiting, after the permit lands, and
/// after conversion — a workspace transition mid-flight returns
/// `unauthorized_target` and discards the result. In-process parsing has no
/// hard cancellation: a browser abort only ignores the response; the permit
/// leaves with the blocking closure.
#[allow(clippy::too_many_arguments)]
async fn convert_office_preview(
    state: &HostState,
    context: Option<&HostClientContext>,
    request_id: &str,
    root: &std::path::Path,
    path: &str,
) -> Result<Value, (&'static str, String)> {
    let context = context.ok_or(("unauthenticated", "Authentication required".into()))?;
    // Desktop keeps its handshake-binding scope; a device principal scopes to
    // its own persisted view (contract 1) — the data-plane admission already
    // matched the frame's workspaceId against that same view.
    let scope = match context.kind {
        crate::host_router::ClientKind::Desktop => preview_scope_from(context),
        _ => remote_device_binding(state, context),
    }
    .ok_or(("unauthorized_target", "Workspace is not authorized".into()))?;
    if !preview_scope_valid(state, &scope) {
        return Err(("unauthorized_target", "Workspace is not authorized".into()));
    }
    let permit = Arc::clone(&state.preview_permits)
        .acquire_owned()
        .await
        .map_err(|_| ("host_operation_failed", "Preview permits closed".into()))?;
    if !preview_scope_valid(state, &scope) {
        return Err(("unauthorized_target", "Workspace is not authorized".into()));
    }
    let root = root.to_path_buf();
    let relative = path.to_owned();
    let relative_for_response = relative.clone();
    let result = tokio::task::spawn_blocking(move || {
        // The permit moves into the closure: read, detect, and parse form
        // one resource unit, released only when the buffers leave scope.
        let _permit = permit;
        match crate::host_files::read_with_cap(
            &root,
            &relative,
            crate::anydoc_preview::PREVIEW_INPUT_CAP_BYTES,
        ) {
            Ok(content) => {
                match crate::anydoc_preview::convert_candidate(&content.bytes, &relative) {
                    crate::anydoc_preview::PreviewOutcome::Ready(markdown) => {
                        PreviewTaskResult::Ready {
                            markdown,
                            modified_at_ms: content.modified_at_ms,
                        }
                    }
                    crate::anydoc_preview::PreviewOutcome::Failed(code) => {
                        PreviewTaskResult::Failed(code)
                    }
                }
            }
            // An input-cap overrun is a preview failure, not a generic
            // file_too_large; every other file error keeps its code.
            Err(crate::host_files::FileError::TooLarge) => {
                PreviewTaskResult::Failed(crate::anydoc_preview::PreviewErrorCode::InputTooLarge)
            }
            Err(error) => PreviewTaskResult::FileError(error.code()),
        }
    })
    .await
    .map_err(|_| ("host_operation_failed", "Preview task failed".into()))?;
    if !preview_scope_valid(state, &scope) {
        // A transition landed mid-flight: discard the result unread.
        return Err(("unauthorized_target", "Workspace is not authorized".into()));
    }
    match result {
        PreviewTaskResult::Ready {
            markdown,
            modified_at_ms,
        } => Ok(json!({
            "type": "data_response",
            "requestId": request_id,
            "operation": "file_read",
            "path": relative_for_response,
            "content": markdown,
            "mtimeMs": modified_at_ms,
            "isBinary": false,
            "truncated": false,
            "editable": false,
            "previewStatus": "ready",
            "renderAs": "markdown",
        })),
        PreviewTaskResult::Failed(code) => {
            // The fixed closed code is the only permitted log detail.
            log::debug!("office preview failed: {code:?}");
            Ok(json!({
            "type": "data_response",
            "requestId": request_id,
            "operation": "file_read",
            "path": relative_for_response,
            "previewStatus": "conversionFailed",
            "editable": false,
            }))
        }
        PreviewTaskResult::FileError(code) => Err((code, "File read failed".to_owned())),
    }
}

enum PreviewTaskResult {
    Ready {
        markdown: String,
        modified_at_ms: u128,
    },
    Failed(crate::anydoc_preview::PreviewErrorCode),
    FileError(&'static str),
}

fn dialog_response_allowed(context: Option<&HostClientContext>, live_owner: Option<&str>) -> bool {
    let Some(context) = context else { return false };
    let Some(owner) = context.data_plane_owner() else {
        return false;
    };
    live_owner == Some(owner)
}

/// The persisted view of one paired device (contract 1, D1): current
/// workspace + session binding + generation, read from the relay-reserved
/// MetadataStore row. Re-read on every check so a device navigation (T5) lands
/// on the next frame; the window-owner registry is not consulted at all.
fn device_view_for(state: &HostState, device_id: &str) -> Option<crate::remote_auth::DeviceView> {
    state
        .auth
        .lock()
        .ok()?
        .device_view(device_id)
        .ok()
        .flatten()
}

/// The device-view authority snapshot a remote principal resolves to. The
/// owner stays the pairing-stamped owner (operation scopes and runtime
/// ownership still need it), but workspace/generation come from the device's
/// own view — so detaching the pairing window, switching its workspace, or
/// restarting the daemon no longer revokes the device (D1/R4).
fn device_view_scope(
    state: &HostState,
    device: &crate::host_router::DevicePrincipal,
) -> Option<PreviewScope> {
    let view = device_view_for(state, &device.device_id)?;
    Some(PreviewScope {
        owner: crate::window_owner::OwnerId::from_string(device.owner_id.clone()),
        workspace_id: view.workspace_id,
        generation: view.generation,
        device_id: Some(device.device_id.clone()),
    })
}

/// Window-registry binding: the desktop owner's live snapshot, re-read per
/// check (unchanged for the Desktop class).
fn window_registered_binding(
    state: &HostState,
    context: &HostClientContext,
) -> Option<PreviewScope> {
    let owner = context.data_plane_owner()?;
    let owner_id = crate::window_owner::OwnerId::from_string(owner.to_owned());
    let current = state
        .owner_registry
        .lock()
        .ok()
        .and_then(|registry| registry.clone())
        .map(|registry| registry.owner_current_workspace(&owner_id));
    match current {
        Some(crate::window_owner::OwnerWorkspaceSnapshot::Registered {
            wid, generation, ..
        }) => Some(PreviewScope {
            owner: owner_id,
            workspace_id: wid,
            generation,
            device_id: None,
        }),
        _ => None,
    }
}

/// The authority snapshot a request resolves to: the window registry for a
/// desktop principal, the device's own persisted view for a paired device
/// (contract 1). Desktop behavior is byte-identical to the pre-T4 path.
fn authority_scope(state: &HostState, context: &HostClientContext) -> Option<PreviewScope> {
    match context.kind {
        crate::host_router::ClientKind::Desktop => window_registered_binding(state, context),
        _ => remote_device_binding(state, context),
    }
}

/// Binding for a device principal's data-plane/runtime requests.
///
/// A view exists for every device paired through this daemon (seeded at hello,
/// see [`seed_device_view`]); the fallback only serves a token minted before
/// the view existed. It adopts the pairing owner's live snapshot once and
/// persists it, so the next detach or restart keeps the binding (D1).
fn remote_device_binding(state: &HostState, context: &HostClientContext) -> Option<PreviewScope> {
    let device = context.device.as_ref()?;
    if device_view_for(state, &device.device_id).is_some() {
        return device_view_scope(state, device);
    }
    let owner_id = crate::window_owner::OwnerId::from_string(device.owner_id.clone());
    let snapshot = state
        .owner_registry
        .lock()
        .ok()
        .and_then(|registry| registry.clone())
        .map(|registry| registry.owner_current_workspace(&owner_id))?;
    let crate::window_owner::OwnerWorkspaceSnapshot::Registered {
        wid, generation, ..
    } = snapshot
    else {
        return None;
    };
    if let Ok(auth) = state.auth.lock() {
        let _ = auth.store_device_view(
            &device.device_id,
            &crate::remote_auth::DeviceView {
                workspace_id: wid.clone(),
                session_id: None,
                generation,
            },
        );
    }
    Some(PreviewScope {
        owner: owner_id,
        workspace_id: wid,
        generation,
        device_id: Some(device.device_id.clone()),
    })
}

/// Seed the device's view from its pairing owner's live binding (contract 1):
/// pairing is the moment the daemon knows both the device id and the owner's
/// workspace, and it is the only moment the window registry is guaranteed to
/// still carry it. An existing view is never overwritten — from here on the
/// view belongs to the device's own navigation (T5).
fn seed_device_view(state: &HostState, principal: &crate::remote_auth::DevicePrincipal) {
    let Some(owner) = principal.owner_id.as_deref() else {
        return;
    };
    let Ok(auth) = state.auth.lock() else { return };
    if !matches!(auth.device_view(&principal.device_id), Ok(None)) {
        return;
    }
    let owner_id = crate::window_owner::OwnerId::from_string(owner.to_owned());
    let snapshot = state
        .owner_registry
        .lock()
        .ok()
        .and_then(|registry| registry.clone())
        .map(|registry| registry.owner_current_workspace(&owner_id));
    let Some(crate::window_owner::OwnerWorkspaceSnapshot::Registered {
        wid, generation, ..
    }) = snapshot
    else {
        return;
    };
    let _ = auth.store_device_view(
        &principal.device_id,
        &crate::remote_auth::DeviceView {
            workspace_id: wid,
            session_id: None,
            generation,
        },
    );
}

/// Wire frames carry only the routing triple (workspace/session/instance).
/// Owner binding and workspace generation never cross the wire: admission
/// derives them from the live runtime entry and the owner registry, so a
/// browser cannot claim ownership by echoing fields it was never told.
fn authorize_target(
    state: &HostState,
    context: Option<&HostClientContext>,
    target: &RuntimeTarget,
) -> bool {
    let Some(context) = context else {
        return false;
    };
    let Some(owner) = context.data_plane_owner() else {
        return false;
    };
    if !crate::host_router::admits(context, crate::host_router::RequestFace::RuntimeCommand) {
        return false;
    }
    let Some(live) = state.runtimes.target_for_session_id(&target.session_id) else {
        return false;
    };
    if live.workspace_id != target.workspace_id || live.instance_id != target.instance_id {
        return false;
    }
    if live.owner_id.as_deref() != Some(owner) {
        return false;
    }
    // Re-read authority for every admission. Handshake context is only an
    // identity proof; workspace/generation can change while the socket stays
    // open. A desktop scope re-reads the window registry; a device scope
    // re-reads its own persisted view (contract 1) — both compare against the
    // live runtime's workspace and spawn generation, so a device may touch only
    // the runtime its view names.
    // The workspace must match for every principal. The *generation* is the
    // desktop window-rebind guard (a window may be re-pointed at another
    // runtime); a paired device has no window to rebind, and its persisted
    // view legitimately lags the runtime it is looking at (the sidebar lists
    // sessions from workspaces the device never committed to). Pinning devices
    // to a generation rejected ordinary session opens.
    // A paired device rides its owner's whole data plane (Paseo parity): the
    // sidebar lists every registered workspace, so gating each open on the
    // device view's single workspace rejected ordinary session opens. Owner
    // equality above is the binding. The desktop keeps the registration +
    // generation guard, where a window really is re-pointed at another runtime.
    if matches!(context.kind, crate::host_router::ClientKind::Remote) {
        return true;
    }
    authority_scope(state, context).is_some_and(|binding| {
        binding.workspace_id == live.workspace_id && binding.generation == live.workspace_generation
    })
}

/// Re-check a paired device against this connection's original credential:
/// the persisted row must be unrevoked and still hold that token hash, so a
/// revoked or re-paired device id cannot extend an old connection's access.
fn remote_device_record_active(state: &HostState, context: Option<&HostClientContext>) -> bool {
    match context.map(|ctx| ctx.kind) {
        Some(crate::host_router::ClientKind::Desktop) => true,
        _ => context
            .and_then(|ctx| ctx.device.as_ref())
            .is_some_and(|device| {
                state.auth.lock().ok().is_some_and(|auth| {
                    auth.device_credential_active(&device.device_id, &device.credential_hash)
                })
            }),
    }
}

fn resolve_authorized_context_target(
    state: &HostState,
    context: Option<&HostClientContext>,
    workspace_id: &str,
    frame: &Value,
) -> Result<RuntimeTarget, (&'static str, String)> {
    let session_id = frame
        .get("sessionId")
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
        .ok_or(("invalid_target", "sessionId is required".into()))?;
    let instance_id = frame
        .get("instanceId")
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
        .ok_or(("invalid_target", "instanceId is required".into()))?;
    let wire_target = RuntimeTarget::new(
        workspace_id.to_string(),
        session_id.to_string(),
        instance_id.to_string(),
    );
    if !authorize_target(state, context, &wire_target)
        || !runtime_target_is_live(state, &wire_target)
        || !remote_device_record_active(state, context)
    {
        return Err((
            "unauthorized_target",
            "Runtime target is not authorized".into(),
        ));
    }
    let live_target = state
        .runtimes
        .target_for_session_id(session_id)
        .ok_or(("runtime_not_found", "Runtime session is not running".into()))?;
    if live_target.workspace_id != workspace_id || live_target.instance_id != instance_id {
        return Err((
            "unauthorized_target",
            "Runtime target is not authorized".into(),
        ));
    }
    Ok(live_target)
}

fn context_target_still_authorized(
    state: &HostState,
    context: Option<&HostClientContext>,
    live_target: &RuntimeTarget,
) -> bool {
    let after = state
        .runtimes
        .target_for_session_id(&live_target.session_id);
    after.as_ref() == Some(live_target)
        && remote_device_record_active(state, context)
        && authorize_target(state, context, live_target)
        && runtime_target_is_live(state, live_target)
}

/// Mirror subscription admission (design §7): the window a project was taken
/// over from keeps read-only visibility of the runtimes it lost — snapshots and
/// the event stream it is already subscribed to. Membership is host-side state
/// the take-over records, never a claim the frame can carry, and this predicate
/// only ever admits read faces; `authorize_target` still decides every command.
/// It reads only the manager so admission stays provable without a host server.
fn authorize_mirror_subscription(
    runtimes: &NativePiManager,
    context: Option<&HostClientContext>,
    target: &RuntimeTarget,
) -> bool {
    let Some(context) = context else {
        return false;
    };
    let Some(owner) = context.data_plane_owner() else {
        return false;
    };
    if !crate::host_router::admits(context, crate::host_router::RequestFace::RuntimeSubscribe) {
        return false;
    }
    runtimes.is_mirror(target, owner)
}

/// `workspace.bootstrap` (contract 2): resolve the routing triple for one
/// workspace/session, exactly like the desktop-only `/v2/bootstrap` HTTP
/// handler — and only for a runtime this principal owns.
fn workspace_bootstrap_target(
    state: &HostState,
    context: Option<&HostClientContext>,
    frame: &Value,
    request_id: &str,
) -> Result<Value, (&'static str, String)> {
    let context = context.ok_or(("unauthenticated", "Authentication required".into()))?;
    let owner = context
        .data_plane_owner()
        .ok_or(("unauthorized_target", "Registered owner required".into()))?;
    // Fixed schema: the caller may name the target and nothing else. Anything
    // else is refused rather than ignored, so no field can ever ride along.
    const FIELDS: [&str; 5] = ["type", "requestId", "operation", "workspaceId", "sessionId"];
    let fields = frame.as_object().ok_or((
        "invalid_bootstrap_request",
        "Bootstrap frame is required".into(),
    ))?;
    if fields.keys().any(|key| !FIELDS.contains(&key.as_str())) {
        return Err((
            "invalid_bootstrap_request",
            "workspace.bootstrap takes workspaceId and sessionId only".into(),
        ));
    }
    let workspace_id = fields
        .get("workspaceId")
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
        .ok_or((
            "invalid_bootstrap_request",
            "workspaceId is required".into(),
        ))?;
    let session_id = fields
        .get("sessionId")
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
        .ok_or(("invalid_bootstrap_request", "sessionId is required".into()))?;
    let target = state
        .runtimes
        .target_for_session(workspace_id, session_id)
        .ok_or((
            "runtime_not_found",
            "No live runtime for that session".into(),
        ))?;
    if target.owner_id.as_deref() != Some(owner) {
        return Err(("unauthorized_target", "Workspace is not authorized".into()));
    }
    let target = serde_json::to_value(&target)
        .map_err(|_| ("bootstrap_failed", "Cannot serialize the target".into()))?;
    Ok(json!({
        "type": "data_response",
        "requestId": request_id,
        "operation": "workspace.bootstrap",
        "target": target,
    }))
}

fn operation_scope(
    state: &HostState,
    context: Option<&HostClientContext>,
    session_id: &str,
    workspace_id: &str,
) -> Result<crate::operation_registry::OperationScope, (&'static str, String)> {
    let context = context.ok_or(("unauthenticated", "Authentication required".into()))?;
    if context.kind == crate::host_router::ClientKind::Remote {
        // A device principal has no handshake binding — its persisted view is
        // the authority (contract 1), and the caller's workspace (already
        // matched against that view) is the scope it rides.
        let binding = remote_device_binding(state, context).ok_or((
            "not_registered",
            "Paired owner has no registered workspace".into(),
        ))?;
        // The device is scoped to the workspace it is actually operating on
        // (its owner's data plane), not to the one its view happens to name.
        return Ok(crate::operation_registry::OperationScope::new(
            binding.owner.as_str(),
            workspace_id,
            session_id,
            binding.generation,
        ));
    }
    let owner = context.owner_id.as_ref().ok_or((
        "unauthorized_target",
        "Registered desktop owner required".into(),
    ))?;
    // The request's routing triple names the scope, and the registry supplies
    // the generation. The hello-time ctx snapshot must not: it goes stale the
    // moment an in-place workspace adoption re-points the same socket at
    // another workspace, and a snapshot-derived workspace_id here fails
    // request_scoped_receipt's scope==target check for every runtime command
    // of the adopted workspace. Callers already ran authorize_target (or the
    // dynamic data-plane admission), which re-reads this same binding, so the
    // requested workspace_id equals the registered one by the time we run.
    let binding = window_registered_binding(state, context).ok_or((
        "not_registered",
        "Registered workspace binding is unavailable".into(),
    ))?;
    Ok(crate::operation_registry::OperationScope::new(
        owner.as_str(),
        workspace_id,
        session_id,
        binding.generation,
    ))
}

/// Wire name for a workspace-file mutation's registry verdict. A pending
/// duplicate is an error the caller answers with `duplicate_pending`; the two
/// successful verdicts are reported as an `acceptance` field on the response.
fn file_mutation_acceptance(
    acceptance: crate::operation_registry::OperationAcceptance,
) -> Result<&'static str, (&'static str, String)> {
    match acceptance {
        crate::operation_registry::OperationAcceptance::Accepted => Ok("accepted_pending"),
        crate::operation_registry::OperationAcceptance::DuplicatePending => Err((
            "duplicate_pending",
            "File mutation is still pending for this idempotency key".into(),
        )),
        crate::operation_registry::OperationAcceptance::DuplicateCompleted => {
            Ok("duplicate_completed")
        }
    }
}

fn read_bounded_utf8(path: &Path) -> Result<String, &'static str> {
    let file = fs::File::open(path).map_err(|_| "config_not_found")?;
    let mut bytes = Vec::new();
    use std::io::Read;
    file.take(crate::host_config::MAX_CONFIG_BYTES as u64 + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| "config_not_found")?;
    if bytes.len() > crate::host_config::MAX_CONFIG_BYTES {
        return Err("config_too_large");
    }
    String::from_utf8(bytes).map_err(|_| "config_invalid_encoding")
}

/// Whether a freshly accepted runtime command needs a follow-up `get_state`
/// to refresh the retained session file consumed by `runtime_instance_summaries`.
///
/// `fork`, `clone`, `switch_session`, and `new_session` all replace the
/// runtime's active session in place and their responses carry no
/// `sessionFile`, so the retained file must be re-read. Only a newly
/// `Accepted` operation earns the extra Pi round-trip:
/// - `DuplicatePending` replays race the still-in-flight original and a
///   `get_state` there would read the *old* session file and stamp it back;
/// - `DuplicateCompleted` replays follow an `Accepted` send that already
///   refreshed, so re-probing only adds a redundant round-trip.
fn retained_session_refresh_required(
    command_type: Option<&str>,
    acceptance: crate::operation_registry::OperationAcceptance,
) -> bool {
    matches!(
        command_type,
        Some("fork" | "clone" | "switch_session" | "new_session")
    ) && acceptance == crate::operation_registry::OperationAcceptance::Accepted
}

/// A `browser_pane_*` op (review B1): forward it to the injected
/// [`PaneForwarder`].
///
/// A host with no forwarder answers `unavailable`, the same code and message a
/// process with no WebView produced before B1.
fn pane_forwarder(state: &HostState) -> Result<Arc<dyn PaneForwarder>, (&'static str, String)> {
    state
        .pane_forwarder
        .lock()
        .ok()
        .and_then(|slot| slot.clone())
        .ok_or((
            "unavailable",
            "browser panes are not initialized".to_owned(),
        ))
}

/// Fan out one notification activation (multi-window §7): the broadcast every
/// client already knows, plus the app-surface forward that lets the app's
/// single decision point move exactly one window. A host with no forwarder
/// keeps the broadcast-only behavior.
async fn dispatch_notification_activation(
    host_events: &crate::host_control::HostEventSink,
    forwarder: Option<Arc<dyn NotificationForwarder>>,
    payload: Value,
) {
    host_events.broadcast_native_event(payload.clone());
    let Some(forwarder) = forwarder else {
        return;
    };
    // The click already happened; a forwarding failure (no app attached, a
    // busy channel) is logged, never retried — the broadcast half still went
    // out, which is the pre-multi-window behavior.
    if let Err(error) = forwarder.notification_activated(payload).await {
        log::warn!("[picot] cannot forward the notification activation: {error}");
    }
}

/// Forward one pane op to the app's `AppSurface::pane`; the app's message
/// travels back as the `browser_pane_failed` error.
async fn forward_browser_pane(
    state: &HostState,
    op: PaneOp,
) -> Result<Value, (&'static str, String)> {
    pane_forwarder(state)?
        .forward_pane(op)
        .await
        .map_err(|error| ("browser_pane_failed", error))
}

/// Authority bound to one paged read. Every field is re-derived from the
/// live registries by `still_authorized`; the wire never supplies any of it.
#[derive(Clone)]
struct PageAuthority {
    principal: PagePrincipal,
    kind: PageAuthorityKind,
    owner: String,
    session_id: String,
    runtime_instance: Option<String>,
    registry: Option<Arc<WindowOwnerRegistry>>,
    auth: Arc<Mutex<RemoteAuth>>,
    runtimes: NativePiManager,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum PageAuthorityKind {
    Desktop,
    Device,
    Mirror,
}

fn live_page_runtime(
    runtimes: &NativePiManager,
    workspace_id: &str,
    session_id: &str,
) -> Option<RuntimeTarget> {
    runtimes
        .target_for_session_id(session_id)
        .filter(|target| target.workspace_id == workspace_id)
}

impl PageAuthority {
    /// Re-check against the CURRENT registries (never the hello-time
    /// snapshot): desktop owner binding + generation; device view workspace +
    /// generation; mirror read-only runtime membership; and runtime identity
    /// stability so a take-over or new runtime mid-read is stale.
    fn still_authorized(&self) -> bool {
        match self.kind {
            PageAuthorityKind::Desktop | PageAuthorityKind::Mirror => {
                let Some(registry) = self.registry.as_ref() else {
                    return false;
                };
                let owner = crate::window_owner::OwnerId::from_string(self.owner.clone());
                let binding_ok = matches!(
                    registry.owner_current_workspace(&owner),
                    crate::window_owner::OwnerWorkspaceSnapshot::Registered {
                        wid,
                        generation,
                        ..
                    } if wid == self.principal.workspace_id
                        && generation == self.principal.generation
                );
                if !binding_ok {
                    return false;
                }
                let live = live_page_runtime(
                    &self.runtimes,
                    &self.principal.workspace_id,
                    &self.session_id,
                );
                match live {
                    None => {
                        self.kind == PageAuthorityKind::Desktop && self.runtime_instance.is_none()
                    }
                    Some(live) => {
                        if self.runtime_instance.as_deref() != Some(live.instance_id.as_str()) {
                            return false;
                        }
                        match self.kind {
                            PageAuthorityKind::Desktop => {
                                live.owner_id.as_deref() == Some(self.owner.as_str())
                            }
                            PageAuthorityKind::Mirror => {
                                live.owner_id.as_deref() != Some(self.owner.as_str())
                                    && self.runtimes.is_mirror(&live, &self.owner)
                            }
                            PageAuthorityKind::Device => false,
                        }
                    }
                }
            }
            PageAuthorityKind::Device => {
                let Some(device_id) = self.principal.device_id.as_deref() else {
                    return false;
                };
                let view = self
                    .auth
                    .lock()
                    .ok()
                    .and_then(|auth| auth.device_view(device_id).ok().flatten());
                let Some(view) = view else {
                    return false;
                };
                if view.workspace_id != self.principal.workspace_id
                    || view.generation != self.principal.generation
                {
                    return false;
                }
                let live = live_page_runtime(
                    &self.runtimes,
                    &self.principal.workspace_id,
                    &self.session_id,
                );
                match live {
                    None => self.runtime_instance.is_none(),
                    Some(live) => {
                        self.runtime_instance.as_deref() == Some(live.instance_id.as_str())
                            && live.owner_id.as_deref() == Some(self.owner.as_str())
                    }
                }
            }
        }
    }
}

fn derive_page_authority(
    state: &HostState,
    context: &HostClientContext,
    workspace_id: &str,
    session_id: &str,
) -> Result<PageAuthority, (&'static str, String)> {
    if !crate::host_router::admits(context, crate::host_router::RequestFace::DataRequest) {
        return Err(("unauthorized_target", "Workspace is not authorized".into()));
    }
    let registry = state
        .owner_registry
        .lock()
        .ok()
        .and_then(|slot| slot.clone());
    let auth = Arc::clone(&state.auth);
    let runtimes = state.runtimes.clone();
    match context.kind {
        crate::host_router::ClientKind::Desktop => {
            let owner_id = context.owner_id.clone().ok_or((
                "unauthorized_target",
                "Workspace is not authorized".to_string(),
            ))?;
            let owner = owner_id.as_str().to_string();
            let registry = registry.ok_or((
                "unauthorized_target",
                "Owner registry unavailable".to_string(),
            ))?;
            let crate::window_owner::OwnerWorkspaceSnapshot::Registered {
                wid, generation, ..
            } = registry.owner_current_workspace(&owner_id)
            else {
                return Err(("unauthorized_target", "Workspace is not authorized".into()));
            };
            if wid != workspace_id {
                return Err(("unauthorized_target", "Workspace is not authorized".into()));
            }
            let live = live_page_runtime(&state.runtimes, workspace_id, session_id);
            let (principal, kind) = match live.as_ref() {
                Some(live) if live.owner_id.as_deref() == Some(owner.as_str()) => (
                    PagePrincipal::desktop(owner.clone(), workspace_id, generation),
                    PageAuthorityKind::Desktop,
                ),
                Some(live) if state.runtimes.is_mirror(live, &owner) => (
                    PagePrincipal::mirror(
                        owner.clone(),
                        live.instance_id.clone(),
                        workspace_id,
                        generation,
                    ),
                    PageAuthorityKind::Mirror,
                ),
                Some(_) => {
                    return Err((
                        "unauthorized_target",
                        "Live runtime belongs to another owner and this window is not a read-only mirror"
                            .into(),
                    ));
                }
                None => (
                    PagePrincipal::desktop(owner.clone(), workspace_id, generation),
                    PageAuthorityKind::Desktop,
                ),
            };
            let runtime_instance = live.map(|target| target.instance_id);
            Ok(PageAuthority {
                principal,
                kind,
                owner,
                session_id: session_id.to_string(),
                runtime_instance,
                registry: Some(registry),
                auth,
                runtimes,
            })
        }
        crate::host_router::ClientKind::Remote => {
            let device = context.device.as_ref().ok_or((
                "unauthorized_target",
                "Workspace is not authorized".to_string(),
            ))?;
            let scope = remote_device_binding(state, context).ok_or((
                "unauthorized_target",
                "Device workspace view is unavailable".to_string(),
            ))?;
            if scope.workspace_id != workspace_id
                || scope.device_id.as_deref() != Some(device.device_id.as_str())
            {
                return Err((
                    "unauthorized_target",
                    "Device workspace view does not include this workspace".into(),
                ));
            }
            let live = live_page_runtime(&state.runtimes, workspace_id, session_id);
            if let Some(live) = live.as_ref() {
                if live.owner_id.as_deref() != Some(device.owner_id.as_str()) {
                    return Err((
                        "unauthorized_target",
                        "Live runtime belongs to another owner".into(),
                    ));
                }
            }
            let principal = PagePrincipal::device(
                device.owner_id.clone(),
                device.device_id.clone(),
                workspace_id,
                scope.generation,
            );
            let runtime_instance = live.map(|target| target.instance_id);
            Ok(PageAuthority {
                principal,
                kind: PageAuthorityKind::Device,
                owner: device.owner_id.clone(),
                session_id: session_id.to_string(),
                runtime_instance,
                registry,
                auth,
                runtimes,
            })
        }
        crate::host_router::ClientKind::Unpaired => {
            Err(("unauthorized_target", "Workspace is not authorized".into()))
        }
    }
}

/// Page service resolver bound to one exact live runtime instance. A live
/// runtime without a matching Pi-reported leaf/file/session anchor resolves
/// as Unknown (never guesses the disk tail); cold reads keep the disk leaf.
struct RuntimeLeafResolver {
    runtimes: NativePiManager,
    instance_id: Option<String>,
}

impl LeafResolver for RuntimeLeafResolver {
    fn resolve(&self, ctx: &mut LeafResolveCtx<'_>) -> LeafResolution {
        let Some(instance_id) = self.instance_id.as_deref() else {
            return ColdOrUnknownResolver {
                live_bound: false,
                live_branch_generation: 0,
                live_runtime_instance: None,
            }
            .resolve(ctx);
        };
        let Some(anchor) = self.runtimes.runtime_leaf_anchor(instance_id) else {
            return LeafResolution {
                leaf: LeafSnapshot::Unknown,
                branch_generation: 0,
                runtime_instance: Some(instance_id.to_string()),
            };
        };
        let file_matches = anchor.session_file.as_ref().is_some_and(|file| {
            std::fs::canonicalize(file).ok().as_deref() == Some(ctx.canonical_path)
        });
        let session_matches = anchor.session_id.as_deref() == Some(ctx.session_id);
        if !file_matches || !session_matches {
            return LeafResolution {
                leaf: LeafSnapshot::Unknown,
                branch_generation: anchor.branch_generation,
                runtime_instance: Some(instance_id.to_string()),
            };
        }
        let leaf = match anchor.leaf {
            crate::native_pi_manager::RuntimeLeafState::Unknown => LeafSnapshot::Unknown,
            crate::native_pi_manager::RuntimeLeafState::Null => LeafSnapshot::Null,
            crate::native_pi_manager::RuntimeLeafState::Known(id) => LeafSnapshot::Known(id),
        };
        LeafResolution {
            leaf,
            branch_generation: anchor.branch_generation,
            runtime_instance: Some(instance_id.to_string()),
        }
    }
}

fn parse_page_limit(frame: &Value, field: &str) -> Result<Option<usize>, (&'static str, String)> {
    match frame.get(field) {
        None | Some(Value::Null) => Ok(None),
        Some(value) => value
            .as_u64()
            .and_then(|limit| usize::try_from(limit).ok())
            .map(Some)
            .ok_or_else(|| {
                (
                    "invalid_page_request",
                    format!("{field} must be a non-negative integer"),
                )
            }),
    }
}

fn optional_page_string(
    frame: &Value,
    field: &str,
) -> Result<Option<String>, (&'static str, String)> {
    match frame.get(field) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(value)) => Ok(Some(value.clone())),
        Some(_) => Err(("invalid_page_request", format!("{field} must be a string"))),
    }
}

async fn handle_session_page(
    state: &Arc<HostState>,
    context: Option<&HostClientContext>,
    request_id: &str,
    frame: &Value,
    connection_cancel: Option<ConnectionCancel>,
) -> Result<Value, (&'static str, String)> {
    let context = context.ok_or(("unauthenticated", "Authentication required".to_string()))?;
    let workspace_id = frame
        .get("workspaceId")
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
        .ok_or(("invalid_workspace", "workspaceId is required".to_string()))?
        .to_string();
    let session_id = frame
        .get("sessionId")
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
        .ok_or(("invalid_session", "sessionId is required".to_string()))?
        .to_string();
    let max_turns = parse_page_limit(frame, "maxTurns")?;
    let max_bytes = parse_page_limit(frame, "maxBytes")?;
    let before = optional_page_string(frame, "before")?;
    let after = optional_page_string(frame, "after")?;
    let entry_id = optional_page_string(frame, "entryId")?;
    let session_file = optional_page_string(frame, "sessionFile")?.filter(|hint| !hint.is_empty());
    if before.is_some() && session_file.is_some() {
        return Err((
            "invalid_page_request",
            "before and sessionFile are mutually exclusive".into(),
        ));
    }
    if before.is_some() && entry_id.is_some() {
        return Err((
            "invalid_page_request",
            "before and entryId are mutually exclusive".into(),
        ));
    }
    if after.is_some() && before.is_some() {
        return Err((
            "invalid_page_request",
            "before and after are mutually exclusive".into(),
        ));
    }
    if after.is_some() && session_file.is_some() {
        return Err((
            "invalid_page_request",
            "after and sessionFile are mutually exclusive".into(),
        ));
    }
    if after.is_some() && entry_id.is_some() {
        return Err((
            "invalid_page_request",
            "after and entryId are mutually exclusive".into(),
        ));
    }
    if after.as_deref() == Some("") {
        return Err(("invalid_page_request", "after must not be empty".into()));
    }
    let mode = match (before, after) {
        (Some(token), None) => PageCallMode::Before { token },
        (None, Some(token)) => PageCallMode::After { token },
        (None, None) => match entry_id {
            Some(entry_id) if entry_id.is_empty() => {
                return Err(("invalid_page_request", "entryId must not be empty".into()));
            }
            Some(entry_id) => PageCallMode::Locate {
                entry_id,
                session_file_hint: session_file,
            },
            None => PageCallMode::Initial {
                session_file_hint: session_file,
            },
        },
        (Some(_), Some(_)) => unreachable!("checked above"),
    };
    // Re-check current authority before queueing for a blocking permit.
    let authority = derive_page_authority(state, context, &workspace_id, &session_id)?;
    let cancel = connection_cancel.unwrap_or_else(ConnectionCancel::new);
    if cancel.is_cancelled() {
        return Err(("cancelled", "Page read cancelled".into()));
    }
    let permit = {
        tokio::select! {
            _ = wait_connection_cancelled(cancel.subscribe()) => {
                return Err(("cancelled", "Page read cancelled".into()));
            }
            permit = Arc::clone(&state.session_page_permits).acquire_owned() => {
                permit.map_err(|_| ("host_operation_failed", "Page read permits closed".to_string()))?
            }
        }
    };
    if cancel.is_cancelled() {
        return Err(("cancelled", "Page read cancelled".into()));
    }
    // Re-check after the permit lands: a workspace switch, device view
    // change, revocation or mirror loss while queued invalidates the read.
    if !authority.still_authorized() {
        return Err((
            "unauthorized_target",
            "Authority changed while waiting for a page permit".into(),
        ));
    }
    let service = Arc::clone(&state.page_service);
    let call = PageCall {
        principal: authority.principal.clone(),
        session_id: session_id.clone(),
        max_turns,
        max_bytes,
        request_id: request_id.to_string(),
        deadline: Some(Instant::now() + SESSION_PAGE_WAIT_BUDGET),
        cancel: Some(cancel.flag()),
    };
    let resolver = RuntimeLeafResolver {
        runtimes: state.runtimes.clone(),
        instance_id: authority.runtime_instance.clone(),
    };
    let task_authority = authority.clone();
    let request_principal = authority.principal.clone();
    let principal_check = move |principal: &PagePrincipal| {
        principal == &request_principal && task_authority.still_authorized()
    };
    let outcome = tokio::task::spawn_blocking(move || {
        let _permit = permit;
        service.execute(&call, &mode, &resolver, &principal_check)
    })
    .await
    .map_err(|_| ("host_operation_failed", "Page read task failed".to_string()))?
    .map_err(|error| (error.code, error.message))?;
    if cancel.is_cancelled() {
        return Err(("cancelled", "Page read cancelled".into()));
    }
    // Re-check before the reply leaves the host.
    if !authority.still_authorized() {
        return Err((
            "unauthorized_target",
            "Authority changed during the page read".into(),
        ));
    }
    let mut response = json!({
        "type": "data_response",
        "requestId": request_id,
        "operation": SESSION_PAGE_OPERATION,
        "workspaceId": workspace_id,
        "sessionId": session_id,
    });
    if let (Some(response), Some(payload)) = (response.as_object_mut(), outcome.payload.as_object())
    {
        for (key, value) in payload {
            response.insert(key.clone(), value.clone());
        }
    }
    Ok(response)
}

/// Lightweight Info tree op: same data-plane authorization, pinned-file
/// validation, leaf resolver, blocking permit and cancellation policy as
/// paging, but one bounded response with no cursor. Never calls the full
/// `read_session_tree`/`get_entries` paths.
async fn handle_session_tree_meta(
    state: &Arc<HostState>,
    context: Option<&HostClientContext>,
    request_id: &str,
    frame: &Value,
    connection_cancel: Option<ConnectionCancel>,
) -> Result<Value, (&'static str, String)> {
    let context = context.ok_or(("unauthenticated", "Authentication required".to_string()))?;
    let workspace_id = frame
        .get("workspaceId")
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
        .ok_or(("invalid_workspace", "workspaceId is required".to_string()))?
        .to_string();
    let session_id = frame
        .get("sessionId")
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
        .ok_or(("invalid_session", "sessionId is required".to_string()))?
        .to_string();
    let session_file = optional_page_string(frame, "sessionFile")?.filter(|hint| !hint.is_empty());
    let max_bytes = parse_page_limit(frame, "maxBytes")?;
    let navigation = if frame["operation"] == crate::session_page_service::NAVIGATION_OPERATION {
        Some((
            parse_page_limit(frame, "offset")?.unwrap_or(0),
            optional_page_string(frame, "version")?,
        ))
    } else {
        None
    };
    // Re-check current authority before queueing for a blocking permit.
    let authority = derive_page_authority(state, context, &workspace_id, &session_id)?;
    let cancel = connection_cancel.unwrap_or_else(ConnectionCancel::new);
    if cancel.is_cancelled() {
        return Err(("cancelled", "Session tree read cancelled".into()));
    }
    let permit = {
        tokio::select! {
            _ = wait_connection_cancelled(cancel.subscribe()) => {
                return Err(("cancelled", "Session tree read cancelled".into()));
            }
            permit = Arc::clone(&state.session_page_permits).acquire_owned() => {
                permit.map_err(|_| {
                    (
                        "host_operation_failed",
                        "Session tree read permits closed".to_string(),
                    )
                })?
            }
        }
    };
    if cancel.is_cancelled() {
        return Err(("cancelled", "Session tree read cancelled".into()));
    }
    if !authority.still_authorized() {
        return Err((
            "unauthorized_target",
            "Authority changed while waiting for a session tree permit".into(),
        ));
    }
    let service = Arc::clone(&state.page_service);
    let call = TreeCall {
        principal: authority.principal.clone(),
        session_id: session_id.clone(),
        session_file_hint: session_file,
        max_bytes,
        navigation,
        request_id: request_id.to_string(),
        cancel: Some(cancel.flag()),
    };
    let resolver = RuntimeLeafResolver {
        runtimes: state.runtimes.clone(),
        instance_id: authority.runtime_instance.clone(),
    };
    let task_authority = authority.clone();
    let request_principal = authority.principal.clone();
    let principal_check = move |principal: &PagePrincipal| {
        principal == &request_principal && task_authority.still_authorized()
    };
    let operation = call.operation();
    let outcome = tokio::task::spawn_blocking(move || {
        let _permit = permit;
        service.execute_tree(&call, &resolver, &principal_check)
    })
    .await
    .map_err(|_| {
        (
            "host_operation_failed",
            "Session tree read task failed".to_string(),
        )
    })?
    .map_err(|error| (error.code, error.message))?;
    if cancel.is_cancelled() {
        return Err(("cancelled", "Session tree read cancelled".into()));
    }
    if !authority.still_authorized() {
        return Err((
            "unauthorized_target",
            "Authority changed during the session tree read".into(),
        ));
    }
    Ok(json!({
        "type": "data_response",
        "requestId": request_id,
        "operation": operation,
        "workspaceId": workspace_id,
        "sessionId": session_id,
        "tree": outcome.payload,
    }))
}

async fn dispatch(
    action: RoutedAction,
    state: &Arc<HostState>,
    context: Option<&HostClientContext>,
    progress: ProgressSink,
    connection_cancel: Option<ConnectionCancel>,
) -> Result<Value, (&'static str, String)> {
    match action {
        RoutedAction::OperationStatus {
            request_id,
            operation_id,
            ..
        } => {
            let context = context.ok_or(("unauthenticated", "Authentication required".into()))?;
            if context.kind != crate::host_router::ClientKind::Desktop {
                return Err((
                    "forbidden_class",
                    "Only desktop owner may query operations".into(),
                ));
            }
            let owner = context.owner_id.as_ref().ok_or((
                "unauthorized_target",
                "Registered desktop owner required".into(),
            ))?;
            let workspace = context.workspace_id.as_ref().ok_or((
                "not_registered",
                "Temporary workspace has no registered target".into(),
            ))?;
            let generation = context.workspace_generation.ok_or((
                "stale_generation",
                "Workspace generation is unavailable".into(),
            ))?;
            if !current_registered_context(state, context) {
                return Err(("stale_generation", "Workspace generation is stale".into()));
            }
            let record = state
                .runtimes
                .operation_status_for_context(&operation_id, owner.as_str(), workspace, generation)
                .map_err(|_| {
                    (
                        "operation_not_found",
                        "Operation is not visible to this owner".into(),
                    )
                })?;
            Ok(json!({
                "type": "operation_status_response",
                "requestId": request_id,
                "operationId": operation_id,
                "state": record.state,
                "crashReason": record.crash_reason,
                "response": record.terminal_response,
            }))
        }
        RoutedAction::Runtime {
            request_id, frame, ..
        } => {
            let target_value = frame
                .get("target")
                .cloned()
                .ok_or(("invalid_target", "Runtime target is required".into()))?;
            let requested_target: RuntimeTarget = serde_json::from_value(target_value)
                .map_err(|_| ("invalid_target", "Runtime target is invalid".into()))?;
            // A snapshot read is the one face a deposed window keeps (design
            // §7): the mirror renders the content it lost without gaining any
            // command. Everything else stays owner-only below.
            let snapshot_request =
                frame.get("type").and_then(Value::as_str) == Some("runtime_snapshot_request");
            if !(authorize_target(state, context, &requested_target)
                || (snapshot_request
                    && authorize_mirror_subscription(&state.runtimes, context, &requested_target)))
                || !runtime_target_is_live(state, &requested_target)
            {
                // Admission diagnostics: the wire triple plus what the host
                // resolved it to, so a rejected frame is attributable without
                // guessing which check failed.
                let resolved = state
                    .runtimes
                    .target_for_session_id(&requested_target.session_id);
                log::warn!(
                    "[runtime-admission] rejected: session={} workspace={} instance={} authenticated_owner={} {} live={}",
                    requested_target.session_id,
                    requested_target.workspace_id,
                    requested_target.instance_id,
                    context
                        .and_then(|ctx| ctx.owner_id.as_ref())
                        .map(|owner| owner.as_str())
                        .unwrap_or("<none>"),
                    context
                        .and_then(|ctx| authority_scope(state, ctx))
                        .map(|scope| format!(
                            "view=workspace:{} generation:{}",
                            scope.workspace_id, scope.generation
                        ))
                        .unwrap_or_else(|| "view=<none>".to_string()),
                    resolved
                        .map(|target| format!(
                            "session={} workspace={} instance={} owner={}",
                            target.session_id,
                            target.workspace_id,
                            target.instance_id,
                            target.owner_id.as_deref().unwrap_or("<none>")
                        ))
                        .unwrap_or_else(|| "<none>".to_string())
                );
                return Err((
                    "unauthorized_target",
                    "Runtime target is not authorized".into(),
                ));
            }
            if snapshot_request {
                let session_id = requested_target.session_id.as_str();
                let mut target = state
                    .runtimes
                    .target_for_session_id(session_id)
                    .ok_or(("runtime_not_found", "Runtime session is not running".into()))?;
                let state_response = state
                    .runtimes
                    .request(
                        &target,
                        json!({ "type": "get_state" }),
                        None,
                        // A newly started Pi runtime may need longer than the
                        // ordinary command timeout before its first get_state.
                        // Align with the 30s runtime readiness policy.
                        Duration::from_secs(30),
                    )
                    .await
                    .map_err(|message| ("snapshot_failed", message))?;
                if target.session_id.starts_with("temporary-") {
                    if let Some(formal_session_id) = state_response
                        .pointer("/data/sessionId")
                        .and_then(Value::as_str)
                        .filter(|session_id| !session_id.is_empty())
                    {
                        target = state
                            .runtimes
                            .bind_session_id(&target, formal_session_id)
                            .map_err(|message| ("session_binding_failed", message))?;
                    }
                }
                let mut canonical_session_path: Option<std::path::PathBuf> = None;
                if let Some(session_file) = state_response
                    .pointer("/data/sessionFile")
                    .and_then(Value::as_str)
                    .filter(|session_file| !session_file.is_empty())
                {
                    // Retain the host-validated file so runtime_instance_summaries
                    // reads it without rescanning the workspace bucket.
                    if let Some(session_path) = state.data.canonical_session_file(session_file) {
                        let _ = state
                            .runtimes
                            .note_session_file(&target, session_path.clone());
                        canonical_session_path = Some(session_path);
                    }
                    match state
                        .data
                        .record_pi_session_bucket(&target.workspace_id, session_file)
                    {
                        Ok(true) => {
                            state.host_events.broadcast_native_event(json!({
                                "type": "registry_changed",
                                "reason": "session_bucket_recorded",
                            }));
                        }
                        Ok(false) => {}
                        Err(error) => {
                            log::warn!(
                                "[picot-host] Pi returned invalid session bucket for workspace {}: {error}",
                                target.workspace_id
                            );
                        }
                    }
                }
                let session_path = canonical_session_path
                    .or_else(|| state.runtimes.session_file_for(&target))
                    .or_else(|| {
                        state
                            .data
                            .session_file_path(&target.workspace_id, &target.session_id)
                    });
                let session_bytes = session_path.as_deref().and_then(jsonl_file_size);
                let history_mode = session_history_mode_for_bytes(session_bytes);
                // Normal sessions keep the original full-transcript snapshot;
                // only oversized sessions skip get_messages and read pages.
                let (messages, truncated) = if history_mode == "legacy" {
                    let (messages, truncated) = match state
                        .runtimes
                        .request(
                            &target,
                            json!({ "type": "get_messages" }),
                            None,
                            Duration::from_secs(10),
                        )
                        .await
                    {
                        Ok(response) => (
                            response
                                .pointer("/data/messages")
                                .cloned()
                                .unwrap_or_else(|| json!([])),
                            false,
                        ),
                        Err(message) if message.contains("frame exceeded") => {
                            // Pi's full reply crossed the bridge frame cap (and
                            // the bridge failed it immediately rather than at
                            // timeout). Degrade to the bounded disk transcript
                            // — newest turns within budget, oversized turns as
                            // previews — instead of failing the whole snapshot:
                            // the session file is the same history Pi serves.
                            // Any other failure stays an explicit error.
                            let persistent_id = state_response
                                .pointer("/data/sessionId")
                                .and_then(Value::as_str)
                                .filter(|session_id| !session_id.is_empty())
                                .map(str::to_owned);
                            let session_file = state_response
                                .pointer("/data/sessionFile")
                                .and_then(Value::as_str)
                                .filter(|session_file| !session_file.is_empty())
                                .map(str::to_owned);
                            let Some(persistent_id) = persistent_id else {
                                return Err(("snapshot_failed", message));
                            };
                            let data_plane = state.data.clone();
                            let workspace_id = target.workspace_id.clone();
                            let disk = tokio::task::spawn_blocking(move || {
                                data_plane.read_session_messages_bounded(
                                    &workspace_id,
                                    &persistent_id,
                                    session_file.as_deref(),
                                )
                            })
                            .await;
                            match disk {
                                Ok(Ok((messages, truncated))) => (json!(messages), truncated),
                                _ => {
                                    return Err((
                                        "snapshot_failed",
                                        format!("{message}; disk transcript fallback also failed"),
                                    ));
                                }
                            }
                        }
                        Err(message) => return Err(("snapshot_failed", message)),
                    };
                    (Some(messages), truncated)
                } else {
                    (None, false)
                };
                let host_snapshot = state
                    .runtimes
                    .snapshot(&target)
                    .map_err(|message| ("snapshot_failed", message))?;
                let mut snapshot_state = json!({
                    "lifecycle": host_snapshot.state,
                    "pi": state_response.get("data").cloned().unwrap_or(Value::Null)
                });
                if let Some(messages) = messages {
                    snapshot_state["messages"] = messages;
                }
                return Ok(json!({
                    "type": "runtime_snapshot",
                    "requestId": request_id,
                    "target": target,
                    "sequence": host_snapshot.sequence,
                    "historyMode": history_mode,
                    "truncated": truncated,
                    "sessionBytes": session_bytes,
                    "state": snapshot_state
                }));
            }
            if frame.get("type").and_then(Value::as_str) == Some("runtime_capabilities_request") {
                return Ok(json!({
                    "type": "runtime_capabilities",
                    "requestId": request_id,
                    "protocolVersion": PROTOCOL_VERSION,
                    "nativeRpc": true,
                    "extensionUi": true,
                    "sessionTree": true,
                    "oauth": false,
                    "hostDataPlane": true,
                    "sourcePreservingFork": false,
                }));
            }
            if frame.get("type").and_then(Value::as_str) != Some("runtime_request") {
                return Err((
                    "unsupported_runtime_request",
                    "Unsupported runtime request".into(),
                ));
            }
            let target = requested_target;
            let command = frame
                .get("command")
                .cloned()
                .ok_or(("invalid_command", "Runtime command is required".into()))?;
            let scope = operation_scope(state, context, &target.session_id, &target.workspace_id)?;
            if command.get("type").and_then(Value::as_str) == Some("extension_ui_response") {
                // Ownership and the full routing target are resolved host-side;
                // the wire target carries only the routing triple, so it can
                // never equal the coordinator's registered target (owner Some,
                // generation N) — the live target must bridge the response.
                let live_target = state.runtimes.target_for_session_id(&target.session_id);
                if !dialog_response_allowed(
                    context,
                    live_target
                        .as_ref()
                        .and_then(|live| live.owner_id.as_deref()),
                ) {
                    return Err((
                        "dialog_response_forbidden",
                        "Only the current workspace owner may answer this dialog".into(),
                    ));
                }
                let Some(live_target) = live_target else {
                    return Err((
                        "dialog_response_failed",
                        "No running runtime for this session".into(),
                    ));
                };
                state
                    .runtimes
                    .respond_extension_ui(&live_target, command)
                    .await
                    .map_err(|message| ("dialog_response_failed", message))?;
                return Ok(json!({
                    "type": "runtime_response",
                    "requestId": request_id,
                    "acceptance": "duplicate_completed",
                    "operationId": format!("dialog-{request_id}"),
                    "response": { "success": true },
                }));
            }
            if command.get("type").and_then(Value::as_str) == Some("abort") {
                let response = state
                    .runtimes
                    .abort_turn(&target, &scope, Duration::from_secs(30))
                    .await
                    .map_err(|message| ("runtime_request_failed", message))?;
                return Ok(
                    json!({ "type": "runtime_response", "requestId": request_id, "acceptance": "accepted_pending", "operationId": format!("abort-{request_id}"), "response": response }),
                );
            }
            let key = frame.get("idempotencyKey").and_then(Value::as_str).ok_or((
                "idempotency_key_required",
                "Runtime mutations require idempotencyKey".into(),
            ))?;
            let command_type = command
                .get("type")
                .and_then(Value::as_str)
                .map(str::to_owned);
            let (operation_id, acceptance, response) = state
                .runtimes
                .request_scoped_receipt(&target, scope, command, key, Duration::from_secs(30))
                .await
                .map_err(|message| ("runtime_request_failed", message))?;
            // `fork`/`clone`/`switch_session`/`new_session` replace the
            // runtime's active session in place and their responses carry no
            // sessionFile. Re-read the authoritative state so the retained file
            // used by runtime_instance_summaries follows the new session.
            // These commands are NOT rejected on this path: `validate_command`
            // is wired only into the generic `request` adapter, and
            // `request_scoped_receipt` (this path) never calls it — closing
            // that pre-existing admission gap is out of scope here. Only a
            // freshly Accepted send earns the probe (see
            // `retained_session_refresh_required`).
            if retained_session_refresh_required(command_type.as_deref(), acceptance) {
                // The wire target carries only the routing triple; the live
                // (owner-bearing) target is what the coordinator validates.
                let live_target = state
                    .runtimes
                    .target_for_session_id(&target.session_id)
                    .unwrap_or_else(|| target.clone());
                if let Ok(probe) = state
                    .runtimes
                    .request(
                        &live_target,
                        json!({ "type": "get_state" }),
                        None,
                        Duration::from_secs(30),
                    )
                    .await
                {
                    if let Some(session_file) = probe
                        .pointer("/data/sessionFile")
                        .and_then(Value::as_str)
                        .filter(|session_file| !session_file.is_empty())
                    {
                        let _ = state
                            .data
                            .record_pi_session_bucket(&live_target.workspace_id, session_file);
                        if let Some(session_path) = state.data.canonical_session_file(session_file)
                        {
                            let _ = state.runtimes.confirm_session_file_migration(
                                &live_target,
                                &operation_id,
                                session_path,
                            );
                        }
                    }
                }
            }
            let acceptance = match acceptance {
                crate::operation_registry::OperationAcceptance::Accepted => "accepted_pending",
                crate::operation_registry::OperationAcceptance::DuplicatePending => {
                    "duplicate_pending"
                }
                crate::operation_registry::OperationAcceptance::DuplicateCompleted => {
                    "duplicate_completed"
                }
            };
            Ok(json!({
                "type": "runtime_response", "requestId": request_id,
                "acceptance": acceptance, "operationId": operation_id,
                "response": response,
            }))
        }
        // Pairing tokens are minted by the desktop only (`mobile_pairing_create`
        // control): an unpaired-browser mint would let any LAN device self-pair
        // the moment LAN bind is enabled, so no auth_request operation remains.
        RoutedAction::Auth { .. } => Err((
            "unknown_auth_operation",
            "Unsupported auth operation".into(),
        )),
        RoutedAction::Host {
            client_id,
            request_id,
            operation,
            frame,
        } => {
            let context = context.ok_or(("unauthenticated", "Authentication required".into()))?;
            // Control operations are owner-scoped: the capability proves the
            // desktop identity, and every op re-derives its authority from the
            // live registry (native-owner registry ops, Registered-only
            // workspace ops, Quick Chat admission). The landing owner is
            // unbound by design, so requiring a Registered snapshot here would
            // lock the whole control surface behind the very state landing
            // exists to move past.
            // One classifier decides the face for both this gate and the
            // router's direct check: navigation ops (D2) ride the owner rule,
            // everything else stays management and desktop-only.
            let face = if crate::host_router::host_navigation_operation(&operation) {
                crate::host_router::RequestFace::HostNavigation
            } else {
                crate::host_router::RequestFace::HostManagement
            };
            if !crate::host_router::admits(context, face) {
                return Err((
                    "stale_generation",
                    "Verified desktop workspace context is stale".into(),
                ));
            }
            let owner = context
                .data_plane_owner()
                .map(|owner| crate::window_owner::OwnerId::from_string(owner.to_owned()))
                .ok_or((
                    "unauthorized_target",
                    "Registered desktop owner required".into(),
                ))?;
            if matches!(
                operation.as_str(),
                "mcp_login_start"
                    | "mcp_login_cancel"
                    | "mcp_login_status"
                    | "mcp_logout"
                    | "mcp_server_status"
            ) {
                let workspace_id = context
                    .workspace_id
                    .as_deref()
                    .ok_or(("not_registered", "Registered workspace required".to_owned()))?;
                let registry = state
                    .owner_registry
                    .lock()
                    .map_err(|_| ("auth_unavailable", "Owner registry unavailable".to_owned()))?
                    .clone()
                    .ok_or(("auth_unavailable", "Owner registry unavailable".to_owned()))?;
                if !matches!(registry.owner_current_workspace(&owner), crate::window_owner::OwnerWorkspaceSnapshot::Registered { wid, generation, .. } if wid == workspace_id && Some(generation) == context.workspace_generation)
                {
                    return Err(("stale_generation", "Desktop workspace changed".into()));
                }
                let cwd = state
                    .data
                    .workspace_root(workspace_id)
                    .map_err(host_data_error)?;
                let args = frame.get("args").unwrap_or(&Value::Null);
                let runner = state.mcp_login.clone();
                let response = match operation.as_str() {
                    "mcp_login_status" | "mcp_login_cancel" => {
                        let id = args
                            .get("operationId")
                            .and_then(Value::as_str)
                            .filter(|id| !id.is_empty())
                            .ok_or(("invalid_operation", "operationId is required".into()))?;
                        if operation == "mcp_login_cancel" {
                            runner
                                .cancel(&owner, id)
                                .map(|()| json!({ "ok": true, "cancelled": true }))
                        } else {
                            runner.status(&owner, id)
                        }
                    }
                    "mcp_login_start" => {
                        let result = args
                            .get("name")
                            .and_then(Value::as_str)
                            .filter(|name| {
                                !name.is_empty()
                                    && name.len() <= 256
                                    && !name.chars().any(char::is_control)
                            })
                            .ok_or_else(|| "Valid MCP server name is required".to_owned())
                            .and_then(|name| {
                                crate::pi_launch::resolve_bundled_pi(&state.static_dir)
                                    .and_then(|binary| runner.start(&binary, &cwd, name, &owner))
                            });
                        Ok(match result {
                            Ok(id) => json!({ "ok": true, "operationId": id }),
                            Err(error) => json!({ "ok": false, "error": error }),
                        })
                    }
                    "mcp_logout" => {
                        let name = args
                            .get("name")
                            .and_then(Value::as_str)
                            .filter(|name| {
                                !name.is_empty()
                                    && name.len() <= 256
                                    && !name.chars().any(char::is_control)
                            })
                            .ok_or((
                                "invalid_mcp_name",
                                "Valid MCP server name is required".into(),
                            ))?;
                        let binary = crate::pi_launch::resolve_bundled_pi(&state.static_dir)
                            .map_err(|error| ("mcp_unavailable", error))?;
                        let name = name.to_owned();
                        tokio::task::spawn_blocking(move || runner.logout(&binary, &cwd, &name))
                            .await
                            .map_err(|e| e.to_string())
                            .and_then(|result| result.map(|()| json!({ "ok": true })))
                    }
                    "mcp_server_status" => {
                        // `refresh: true` drops the 60s host cache after a
                        // configuration write; an invalid value is a caller
                        // error, not a silent no-op.
                        let refresh = match args.get("refresh") {
                            None => false,
                            Some(Value::Bool(flag)) => *flag,
                            Some(_) => {
                                return Err((
                                    "invalid_refresh",
                                    "refresh must be a boolean".into(),
                                ));
                            }
                        };
                        let binary = crate::pi_launch::resolve_bundled_pi(&state.static_dir)
                            .map_err(|error| ("mcp_unavailable", error))?;
                        tokio::task::spawn_blocking(move || {
                            if refresh {
                                runner.invalidate();
                            }
                            runner.list(&binary, &cwd)
                        })
                        .await
                        .map_err(|e| e.to_string())
                        .and_then(|result| {
                            // The runner already validated and projected the
                            // report: only safe fields and fixed diagnostic
                            // text leave this process.
                            result.map(|report| {
                                let mut response = json!({
                                    "ok": true,
                                    "servers": report.get("servers").cloned().unwrap_or(Value::Array(Vec::new())),
                                    "errors": report.get("errors").cloned().unwrap_or(Value::Array(Vec::new())),
                                });
                                if let Some(note) = report.get("note") {
                                    response["note"] = note.clone();
                                }
                                response
                            })
                        })
                    }
                    _ => unreachable!(),
                };
                return Ok(
                    json!({ "type": "host_response", "requestId": request_id, "operation": operation, "response": response.map_err(|error| ("mcp_operation_failed", error))? }),
                );
            }
            // Mobile entry: the host binds loopback only (Task 6 / plan B5), so
            // there is no LAN URL to hand out and `enabled` is the wire-level
            // truth — `false` — not a toggle. The op stays because the pairing
            // machinery it fronts (RemoteAuth, `/v2/auth/exchange`, `/pair.html`)
            // is Phase 2's relay input (spec §4.3/§4.4).
            if operation == "mobile_access_info" {
                let port = state.host_port.load(std::sync::atomic::Ordering::Relaxed);
                return Ok(json!({
                    "type": "host_response",
                    "requestId": request_id,
                    "operation": operation,
                    "response": {
                        "enabled": false,
                        "port": port,
                        "lanUrls": Vec::<String>::new(),
                    },
                }));
            }
            if operation == "mobile_pairing_create" {
                // No LAN gate any more: the retired `mobile.lanAccessEnabled`
                // preference is not read (Task 6). A pairing token is only
                // usable by a transport that can reach the daemon, and the
                // loopback bind guarantees none can until the Phase 2 relay
                // carries it (§4.4) — the token itself is minted by an
                // authenticated desktop owner either way.
                // Gate B (spec §2.8): the mint records the requesting owner;
                // exchange stamps it onto the device token record.
                let pairing = state
                    .auth
                    .lock()
                    .map_err(|_| ("auth_unavailable", "Remote auth unavailable".into()))?
                    .mint_fresh_pairing_token(
                        now_seconds(),
                        context.owner_id.as_ref().map(|owner| owner.as_str()),
                    );
                return Ok(json!({
                    "type": "host_response",
                    "requestId": request_id,
                    "operation": operation,
                    "response": {
                        "pairingToken": pairing.token,
                        "expiresAt": pairing.expires_at,
                    },
                }));
            }
            // P4-d: session export — one-shot TTL'd token bound to the owner
            // and the resolved session file.
            if operation == "session_export" {
                let session_id = frame
                    .pointer("/args/sessionId")
                    .and_then(Value::as_str)
                    .ok_or((
                        "invalid_export",
                        "sessionId is required for session_export".to_owned(),
                    ))?;
                let workspace_id = context
                    .workspace_id
                    .as_deref()
                    .ok_or(("not_registered", "Registered workspace required".to_owned()))?;
                let session_path = state
                    .data
                    .session_file_path(workspace_id, session_id)
                    .ok_or(("session_unavailable", "Session file unavailable".to_owned()))?;
                // session_file_path performs identifier validation, bucket
                // membership, canonical containment, and regular-file checks.
                let html_path = session_path.with_extension("html");
                if std::fs::symlink_metadata(&html_path)
                    .map(|metadata| !metadata.file_type().is_file())
                    .unwrap_or(false)
                {
                    return Err((
                        "export_unavailable",
                        "Export target is not a regular file".into(),
                    ));
                }
                let pi = crate::pi_launch::resolve_bundled_pi(&state.static_dir)
                    .map_err(|error| ("export_unavailable", error))?;
                let mut command = Command::new(pi);
                crate::windows_child::hide_console(&mut command);
                let output = command
                    .arg("--export")
                    .arg(&session_path)
                    .arg(&html_path)
                    .current_dir(
                        state
                            .data
                            .workspace_root(workspace_id)
                            .map_err(host_data_error)?,
                    )
                    .output()
                    .map_err(|error| ("export_unavailable", format!("Export failed: {error}")))?;
                if !output.status.success() {
                    return Err(("export_unavailable", "Embedded Pi export failed".into()));
                }
                let bucket = session_path
                    .parent()
                    .ok_or(("export_unavailable", "Session bucket unavailable".into()))?;
                let resolved_html = html_path
                    .canonicalize()
                    .map_err(|_| ("export_unavailable", "Export output unavailable".into()))?;
                if resolved_html.strip_prefix(bucket).is_err() || !resolved_html.is_file() {
                    return Err((
                        "export_unavailable",
                        "Export output escaped session bucket".into(),
                    ));
                }
                let generation = context.workspace_generation.unwrap_or_default();
                let (token, _) = state
                    .session_exports
                    .issue(owner.as_str(), generation, resolved_html)
                    .map_err(|error| ("export_quota", error))?;
                return Ok(json!({
                    "type": "host_response",
                    "requestId": request_id,
                    "operation": "session_export",
                    // Every host op delivers its payload under `response`; the
                    // client resolves the promise with that object. A top-level
                    // field here would silently resolve to undefined.
                    "response": {
                        "exportUrl": format!("/v2/session-export/{token}"),
                        "expiresInSecs": state.session_exports.ttl_secs(),
                    },
                }));
            }
            if matches!(
                operation.as_str(),
                "settings_get" | "settings_put" | "agent_text_file_get" | "agent_text_file_put"
            ) {
                let args = frame.get("args").cloned().unwrap_or_else(|| json!({}));
                let name = args
                    .get("name")
                    .and_then(Value::as_str)
                    .unwrap_or("AGENTS.md");
                let scope = args
                    .get("scope")
                    .and_then(Value::as_str)
                    .unwrap_or("workspace");
                let root = if scope == "global" {
                    dirs::home_dir()
                        .ok_or((
                            "config_unavailable",
                            "Global config root unavailable".to_owned(),
                        ))?
                        .join(".pi/agent")
                } else {
                    let workspace_id = context
                        .workspace_id
                        .as_deref()
                        .ok_or(("not_registered", "Registered workspace required".to_owned()))?;
                    state
                        .data
                        .workspace_root(workspace_id)
                        .map_err(host_data_error)?
                };
                if name.contains('/')
                    || name.contains('\\')
                    || name.is_empty()
                    || matches!(name, "." | "..")
                {
                    return Err((
                        "invalid_config_path",
                        "Config path is not allowed".to_owned(),
                    ));
                }
                let path = root.join(name);
                let response = match operation.as_str() {
                    "settings_get" => crate::host_config::read_json(&path)
                        .map(|value| json!({ "value": value, "path": path.display().to_string() }))
                        .map_err(|error| (error.code(), "Settings read failed".to_owned()))?,
                    "settings_put" => {
                        let value = args
                            .get("value")
                            .ok_or(("invalid_config", "value is required".to_owned()))?;
                        // Plan §14: model config keeps backup + restart notice.
                        let requires_restart =
                            matches!(name, "models.json" | "agent.json" | "APPEND_SYSTEM.md");
                        if requires_restart && path.exists() {
                            let backup = path.with_extension(format!(
                                "{}.bak",
                                path.extension()
                                    .and_then(|value| value.to_str())
                                    .unwrap_or_default()
                            ));
                            let _ = std::fs::copy(&path, &backup);
                        }
                        crate::host_config::write_json(&path, value)
                            .map_err(|error| (error.code(), "Settings write failed".to_owned()))?;
                        json!({
                            "saved": true,
                            "path": path.display().to_string(),
                            "restartRequired": requires_restart,
                        })
                    }
                    "agent_text_file_get" => {
                        let content = read_bounded_utf8(&path).map_err(|code| match code {
                            "config_too_large" => {
                                (code, "Config file exceeds the text bound".to_owned())
                            }
                            "config_invalid_encoding" => {
                                (code, "Config file is not UTF-8".to_owned())
                            }
                            _ => ("config_not_found", "Config file unavailable".to_owned()),
                        })?;
                        json!({ "content": content, "path": path.display().to_string() })
                    }
                    "agent_text_file_put" => {
                        let content = args
                            .get("content")
                            .and_then(Value::as_str)
                            .ok_or(("invalid_config", "content is required".to_owned()))?;
                        crate::host_config::write_text(&path, content)
                            .map_err(|error| (error.code(), "Config write failed".to_owned()))?;
                        json!({ "saved": true, "path": path.display().to_string() })
                    }
                    _ => unreachable!(),
                };
                return Ok(
                    json!({ "type": "host_response", "requestId": request_id, "operation": operation, "response": response }),
                );
            }
            // Subagents settings controls: four owner-scoped operations whose
            // identity comes only from the live owner registry — the frame
            // may carry scope labels, never roots or workspace identity.
            if matches!(
                operation.as_str(),
                "subagents_inventory"
                    | "subagents_get_detail"
                    | "subagents_create"
                    | "subagents_set_override"
            ) {
                let registry = state
                    .owner_registry
                    .lock()
                    .map_err(|_| ("auth_unavailable", "Owner registry unavailable".into()))?
                    .clone()
                    .ok_or(("auth_unavailable", "Owner registry unavailable".to_owned()))?;
                let before = registry.owner_current_workspace(&owner);
                let agent_root = state
                    .agent_root_override
                    .lock()
                    .ok()
                    .and_then(|slot| slot.clone())
                    .map(Ok)
                    .unwrap_or_else(crate::pi_launch::resolve_pi_agent_root)
                    .map_err(|error| ("config_unavailable", error))?;
                let args = frame.get("args").cloned().unwrap_or(Value::Null);
                let scan_operation = operation.clone();
                let authorized_snapshot = before.clone();
                // Bounded disk scans run off the WS worker; blocking reads
                // must never stall the socket loop.
                let result = tokio::task::spawn_blocking(move || {
                    crate::subagents_settings::handle(
                        &scan_operation,
                        &args,
                        &authorized_snapshot,
                        &agent_root,
                    )
                })
                .await
                .map_err(|_| {
                    (
                        "host_operation_failed",
                        "Subagents scan task failed".to_owned(),
                    )
                })?
                .map_err(|error| (error.code(), error.message()))?;
                // The scan raced a workspace transition: only deliver data
                // the binding that authorized it still matches.
                if registry.owner_current_workspace(&owner) != before {
                    return Err((
                        "stale_generation",
                        "Workspace binding changed during the scan".to_owned(),
                    ));
                }
                return Ok(json!({
                    "type": "host_response",
                    "requestId": request_id,
                    "operation": operation,
                    "response": result,
                }));
            }
            let handler = state
                .control_handler
                .lock()
                .map_err(|_| {
                    (
                        "control_unavailable",
                        "Host control handler unavailable".into(),
                    )
                })?
                .clone()
                .ok_or((
                    "control_unavailable",
                    "Host control handler unavailable".into(),
                ))?;
            let client_id = client_id.parse::<u64>().unwrap_or(0);
            // A paired device keeps its Remote class (so every desktop-only
            // op inside the dispatcher still refuses it through
            // `require_native_owner`) and carries its device id, which is the
            // navigation authority the dispatcher branches on (contract 1).
            let verified = VerifiedClientContext {
                client_id,
                class: if context.kind == crate::host_router::ClientKind::Desktop {
                    crate::host_control::ClientClass::Native
                } else {
                    crate::host_control::ClientClass::Remote
                },
                owner_id: Some(owner),
                device_id: context
                    .device
                    .as_ref()
                    .map(|device| device.device_id.clone()),
            };
            let args = frame.get("args").cloned().unwrap_or(Value::Null);
            let canonical = json!({
                "type": "host_request",
                "requestId": request_id,
                "operation": operation,
                "args": args,
            });
            let result = handler(verified, canonical, progress)
                .await
                .map_err(|message| ("host_operation_failed", message))?;
            Ok(json!({
                "type": "host_response",
                "requestId": request_id,
                "operation": operation,
                "response": result,
            }))
        }
        RoutedAction::Data {
            request_id, frame, ..
        } => {
            let operation = frame.get("operation").and_then(Value::as_str).unwrap_or("");
            let authorized = context.is_some_and(|ctx| {
                if !crate::host_router::admits(ctx, crate::host_router::RequestFace::DataRequest) {
                    return false;
                }
                // Sidebar registry rows and the cost dashboard are
                // owner-scoped surfaces over the GLOBAL session tree —
                // including from the landing page, whose owner has no
                // workspace binding and whose cost frames carry no workspace
                // target at all. Data reads still resolve roots through
                // MetadataStore; only the current desktop owner may request
                // these operations.
                if matches!(
                    operation,
                    "workspace_sessions"
                        | "cost_dashboard"
                        | "reset_credit_open"
                        | "reset_credit_settle"
                        | "browser_pane_create"
                        | "browser_pane_set_rect"
                        | "browser_pane_set_visible"
                        | "browser_pane_eval"
                        | "browser_pane_navigate"
                        | "browser_pane_url"
                        | "browser_pane_destroy"
                        | "officecli_watch_start"
                        | "officecli_watch_stop"
                        | "officecli_watch_status"
                        | "officecli_watch_mark"
                        // The Environment page may notify with no workspace
                        // open; a session is optional for this one frame.
                        | "show_task_notification"
                ) {
                    return true;
                }
                // Workspace-bound ops: the desktop owner matches its live
                // handshake binding; a device principal has none, so the
                // frame's workspaceId must equal its device view's workspace —
                // the view re-read makes a device navigation land on the next
                // frame.
                match ctx.kind {
                    crate::host_router::ClientKind::Desktop => owner_currently_registered_to(
                        state,
                        ctx,
                        frame.get("workspaceId").and_then(Value::as_str),
                    ),
                    // A device's data plane is its owner's: any workspace the
                    // client names is in scope once the owner matches. The
                    // binding still proves the device is attached to this host.
                    _ => remote_device_binding(state, ctx).is_some_and(|_| {
                        frame.get("workspaceId").and_then(Value::as_str).is_some()
                    }),
                }
            });
            if !authorized {
                return Err(("unauthorized_target", "Workspace is not authorized".into()));
            }
            // Owner-scoped global ops send no workspaceId; every wid-matched
            // op was gated against a real binding above, so the empty default
            // is unreachable for them.
            let workspace_id = frame
                .get("workspaceId")
                .and_then(Value::as_str)
                .unwrap_or("");
            // Contract 2 restricted op (T1 inventory): the one relative-HTTP
            // call the remote mode needs — `/v2/bootstrap` becomes a WS op.
            // Fixed schema (workspaceId + sessionId, nothing forwarded), the
            // same RuntimeTarget reply, and the same owner admission the HTTP
            // handler applies; the frame's workspace is already bound above.
            if operation == "workspace.bootstrap" {
                return workspace_bootstrap_target(state, context, &frame, &request_id);
            }
            match Some(operation) {
                Some("file_mentions") => {
                    let query = frame
                        .get("query")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_string();
                    // Contract D: the declared root is required and must equal
                    // what the host itself parses from the query.
                    let declared = frame.get("root").and_then(|root| {
                        let kind = root.get("kind").and_then(Value::as_str)?;
                        let value = root.get("value").and_then(Value::as_str)?;
                        Some((kind.to_string(), value.to_string()))
                    });
                    let Some(declared) = declared else {
                        return Err(host_data_error(HostDataError::InvalidMentionQuery));
                    };
                    // The walk is synchronous fs recursion bounded by the
                    // 500ms/10k budgets — wide roots (`@/`, `@~/`) can spend
                    // the whole budget, so it must not sit on an async worker.
                    let data_plane = state.data.clone();
                    let workspace = workspace_id.to_string();
                    let _permit = mention_scan_permit().await?;
                    let result = tokio::task::spawn_blocking(move || {
                        data_plane.search_file_mentions(
                            &workspace,
                            &query,
                            Some((declared.0.as_str(), declared.1.as_str())),
                        )
                    })
                    .await
                    .map_err(|error| ("mention_search_failed", error.to_string()))?
                    .map_err(host_data_error)?;
                    Ok(json!({
                        "type": "data_response",
                        "requestId": request_id,
                        "operation": "file_mentions",
                        "items": result.items,
                        "truncated": result.truncated,
                    }))
                }
                Some("workspace_info") => {
                    let root = state
                        .data
                        .workspace_root(workspace_id)
                        .map_err(host_data_error)?;
                    Ok(json!({
                        "type": "data_response",
                        "requestId": request_id,
                        "operation": "workspace_info",
                        "workspaceId": workspace_id,
                        "path": root.to_string_lossy(),
                        "isGit": root.join(".git").exists(),
                    }))
                }
                Some("workspace_sessions") => {
                    let root = state
                        .data
                        .workspace_root(workspace_id)
                        .map_err(host_data_error)?;
                    let count_only = frame
                        .get("countOnly")
                        .and_then(Value::as_bool)
                        .unwrap_or(false);
                    let (dir_name, sessions, session_count) =
                        read_workspace_session_bucket_blocking(
                            state.data.clone(),
                            Arc::clone(&state.session_scan_permits),
                            workspace_id.to_owned(),
                            count_only,
                        )
                        .await
                        .map_err(|_| ("session_scan_failed", "Session scan failed".to_owned()))?;
                    // A recorded bucket with an unknown count is an
                    // incomplete read — never "no history".
                    let history_incomplete = session_count.is_none() && dir_name.is_some();
                    Ok(json!({
                        "type": "data_response",
                        "requestId": request_id,
                        "operation": "workspace_sessions",
                        "workspaceId": workspace_id,
                        "path": root.to_string_lossy(),
                        "dirName": dir_name,
                        "sessions": sessions,
                        "sessionCount": session_count,
                        "historyIncomplete": history_incomplete,
                    }))
                }
                Some("read_saved_session_title") => {
                    let session_id = frame
                        .get("sessionId")
                        .and_then(Value::as_str)
                        .ok_or(("invalid_session", "sessionId is required".into()))?
                        .to_owned();
                    let session_file = frame
                        .get("sessionFile")
                        .and_then(Value::as_str)
                        .ok_or(("invalid_session", "sessionFile is required".into()))?
                        .to_owned();
                    let data = state.data.clone();
                    let workspace_id = workspace_id.to_owned();
                    let title = tokio::task::spawn_blocking(move || {
                        data.read_saved_session_title(&workspace_id, &session_id, &session_file)
                    })
                    .await
                    .map_err(|_| {
                        (
                            "session_read_failed",
                            "Session title read failed".to_string(),
                        )
                    })?
                    .map_err(host_data_error)?;
                    Ok(json!({
                        "type": "data_response",
                        "requestId": request_id,
                        "operation": "read_saved_session_title",
                        "title": title,
                    }))
                }
                Some("read_session_messages") => {
                    let session_id = frame
                        .get("sessionId")
                        .and_then(Value::as_str)
                        .ok_or(("invalid_session", "sessionId is required".into()))?;
                    // Optional sidebar path hint. Untrusted: the data plane
                    // canonicalizes it inside the workspace's session bucket
                    // and matches its header id before use, else falls back to
                    // the id lookup — authorization is unchanged.
                    let session_file = frame
                        .get("sessionFile")
                        .and_then(Value::as_str)
                        .map(str::to_string);
                    // File read + JSONL parse + budgeting is unbounded
                    // blocking work: keep it off the async workers so a
                    // huge session cannot starve health probes and other
                    // sockets sharing this runtime.
                    let data_plane = state.data.clone();
                    let workspace = workspace_id.to_string();
                    let session_id = session_id.to_string();
                    let (messages, truncated) = tokio::task::spawn_blocking(move || {
                        data_plane.read_session_messages_bounded(
                            &workspace,
                            &session_id,
                            session_file.as_deref(),
                        )
                    })
                    .await
                    .map_err(|_| ("session_read_failed", "Session read failed".to_string()))?
                    .map_err(host_data_error)?;
                    Ok(json!({
                        "type": "data_response",
                        "requestId": request_id,
                        "operation": "read_session_messages",
                        "messages": messages,
                        // The read hit its byte budget: the reply carries the
                        // newest turns only, so the client must not treat it
                        // as the whole transcript.
                        "truncated": truncated,
                    }))
                }
                Some("read_session_tree") => {
                    let session_id = frame
                        .get("sessionId")
                        .and_then(Value::as_str)
                        .ok_or(("invalid_session", "sessionId is required".into()))?;
                    // The Info panel opts into the bounded snapshot with
                    // view:"info"; every other caller keeps the plain,
                    // unbounded shape unchanged. With a confirmed session
                    // file the info read is locked to that file (header id
                    // must match the persistent sessionId); a mismatch is
                    // an explicit error, never a silent rescan or a null
                    // tree masquerading as an empty history.
                    // Same blocking isolation as the transcript read: the
                    // tree read parses the whole file and budgets every
                    // entry's serialized size.
                    let data_plane = state.data.clone();
                    let workspace = workspace_id.to_string();
                    let session_id = session_id.to_string();
                    let tree: serde_json::Value =
                        if frame.get("view").and_then(Value::as_str) == Some("info") {
                            let session_file = frame
                                .get("sessionFile")
                                .and_then(Value::as_str)
                                .map(str::to_string);
                            let snapshot = tokio::task::spawn_blocking(move || {
                                data_plane.read_session_tree_info(
                                    &workspace,
                                    &session_id,
                                    session_file.as_deref(),
                                )
                            })
                            .await
                            .map_err(|_| {
                                (
                                    "session_read_failed",
                                    "Session tree read failed".to_string(),
                                )
                            })?
                            .map_err(host_data_error)?;
                            serde_json::to_value(snapshot).unwrap_or(Value::Null)
                        } else {
                            let snapshot = tokio::task::spawn_blocking(move || {
                                data_plane.read_session_tree(&workspace, &session_id)
                            })
                            .await
                            .map_err(|_| {
                                (
                                    "session_read_failed",
                                    "Session tree read failed".to_string(),
                                )
                            })?
                            .map_err(host_data_error)?;
                            serde_json::to_value(snapshot).unwrap_or(Value::Null)
                        };
                    Ok(json!({
                        "type": "data_response",
                        "requestId": request_id,
                        "operation": "read_session_tree",
                        "tree": tree,
                    }))
                }
                Some(SESSION_PAGE_OPERATION) => {
                    return handle_session_page(
                        state,
                        context,
                        &request_id,
                        &frame,
                        connection_cancel,
                    )
                    .await;
                }
                Some(
                    SESSION_TREE_META_OPERATION | crate::session_page_service::NAVIGATION_OPERATION,
                ) => {
                    return handle_session_tree_meta(
                        state,
                        context,
                        &request_id,
                        &frame,
                        connection_cancel,
                    )
                    .await;
                }
                Some("show_task_notification") => {
                    let title = frame
                        .get("title")
                        .and_then(Value::as_str)
                        .unwrap_or("Task finished")
                        .to_string();
                    let body = frame
                        .get("body")
                        .and_then(Value::as_str)
                        .unwrap_or_default()
                        .to_string();
                    let response = json!({
                        "type": "data_response",
                        "requestId": request_id,
                        "operation": "show_task_notification",
                    });
                    // The user's own switch wins: a notification the Settings
                    // toggle turned off must not appear because another page
                    // asked for it.
                    // The Settings toggle writes this DB-backed preference; the
                    // host honours it so every caller is gated the same way.
                    // Absent means enabled, which is the toggle's default.
                    if state.data.preference_bool("notifications.taskCompletion") == Some(false) {
                        return Ok(response);
                    }
                    // The Environment page installs tools with no workspace
                    // open, so a session is optional. Without one there is no
                    // click-through target and that path is skipped below.
                    let session_id = frame
                        .get("sessionId")
                        .and_then(Value::as_str)
                        .map(str::to_string);
                    // macOS attributes UN notifications to a bundle identifier.
                    // The host server never sees the Tauri config, so this
                    // mirrors tauri.conf.json's identifier.
                    #[cfg(target_os = "macos")]
                    let _ = notify_rust::set_application(notification_bundle_identifier());
                    let notification = notify_rust::Notification::new()
                        .summary(&title)
                        .body(&body)
                        .show()
                        .map_err(|error| {
                            (
                                "notification_failed",
                                format!("Cannot show task notification: {error}"),
                            )
                        })?;
                    // Without a session there is nothing to click through to.
                    let Some(session_id) = session_id else {
                        return Ok(response);
                    };
                    let session_file = state
                        .data
                        .session_file_path(workspace_id, &session_id)
                        .map(|path| path.to_string_lossy().into_owned());
                    let cwd = state
                        .data
                        .workspace_root(workspace_id)
                        .ok()
                        .map(|path| path.to_string_lossy().into_owned());
                    let ws_id = workspace_id.to_string();
                    let forwarder = state
                        .notification_forwarder
                        .lock()
                        .ok()
                        .and_then(|slot| slot.clone());
                    let host_events = state.host_events.clone();
                    // wait_for_action's callback is sync and runs on the
                    // notify-rust thread; the forward half is async (the admin
                    // channel), so the runtime handle crosses over and the
                    // dispatch runs as its own task.
                    let runtime = tokio::runtime::Handle::current();
                    // wait_for_action blocks until the user clicks; one thread
                    // per notification is fine at task-completion volume.
                    std::thread::spawn(move || {
                        notification.wait_for_action(move |action| {
                            if action == "__closed" {
                                return;
                            }
                            let payload = json!({
                                "type": "notification_activated",
                                "workspaceId": ws_id,
                                "sessionId": session_id,
                                "sessionFile": session_file,
                                "cwd": cwd,
                            });
                            let host_events = host_events.clone();
                            runtime.spawn(async move {
                                dispatch_notification_activation(
                                    &host_events,
                                    forwarder.clone(),
                                    payload,
                                )
                                .await;
                            });
                        });
                    });
                    Ok(response)
                }
                Some("list_files") => {
                    let workspace_id = frame
                        .get("workspaceId")
                        .and_then(Value::as_str)
                        .ok_or(("invalid_workspace", "workspaceId is required".into()))?;
                    let relative_path = frame
                        .get("path")
                        .and_then(Value::as_str)
                        .unwrap_or_default();
                    let entries = state
                        .data
                        .list_files(workspace_id, relative_path)
                        .map_err(host_data_error)?;
                    Ok(json!({
                        "type": "data_response",
                        "requestId": request_id,
                        "operation": "list_files",
                        "entries": entries,
                    }))
                }
                Some("list_sessions") => {
                    let workspace_id = frame
                        .get("workspaceId")
                        .and_then(Value::as_str)
                        .ok_or(("invalid_workspace", "workspaceId is required".into()))?;
                    let sessions = list_sessions_blocking(
                        state.data.clone(),
                        Arc::clone(&state.session_scan_permits),
                        workspace_id.to_owned(),
                    )
                    .await
                    .map_err(|_| {
                        (
                            "session_list_scan_failed",
                            "Session list scan failed".to_owned(),
                        )
                    })?;
                    Ok(json!({
                        "type": "data_response",
                        "requestId": request_id,
                        "operation": "list_sessions",
                        "sessions": sessions,
                    }))
                }
                Some("search_sessions") => {
                    let workspace_id = frame
                        .get("workspaceId")
                        .and_then(Value::as_str)
                        .ok_or(("invalid_workspace", "workspaceId is required".into()))?;
                    let query = frame
                        .get("query")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_owned();
                    let results = search_sessions_blocking(
                        state.data.clone(),
                        Arc::clone(&state.session_scan_permits),
                        workspace_id.to_owned(),
                        query,
                    )
                    .await
                    .map_err(|_| ("search_scan_failed", "Session search failed".to_owned()))?;
                    Ok(json!({
                        "type": "data_response",
                        "requestId": request_id,
                        "operation": "search_sessions",
                        "results": results,
                    }))
                }
                Some("cost_dashboard") => {
                    // Same P4-parity payload as the /api/cost-dashboard facade:
                    // range/granularity/scope/models shape the aggregation and
                    // the compat keys land at the top level of the frame, which
                    // is what the embedded Cost Dashboard infobar renders.
                    let pairs = ["range", "granularity", "scope", "models"]
                        .iter()
                        .filter_map(|key| {
                            frame
                                .get(*key)
                                .and_then(Value::as_str)
                                .map(|value| ((*key).to_string(), value.to_string()))
                        })
                        .collect::<Vec<(String, String)>>();
                    let params = crate::cost_compat::parse_cost_range_params(&pairs)
                        .ok_or(("invalid_cost_range", "Invalid cost range".into()))?;
                    let payload = state
                        .data
                        .cost_dashboard_compat(workspace_id, &params, chrono::Utc::now())
                        .map_err(host_data_error)?;
                    let mut response = json!({
                        "type": "data_response",
                        "requestId": request_id,
                        "operation": "cost_dashboard",
                    });
                    if let (Some(target), Some(source)) =
                        (response.as_object_mut(), payload.as_object())
                    {
                        for (key, value) in source {
                            target.insert(key.clone(), value.clone());
                        }
                    }
                    Ok(response)
                }
                Some("reset_credit_open") => {
                    // Codex reset-credit ledger open (spec 2026-09-22):
                    // same owner-scoped, landing-visible surface as the cost
                    // dashboard; the operation id doubles as the upstream
                    // redeem_request_id idempotency key.
                    let operation_id = state
                        .data
                        .reset_credit_open()
                        .map_err(|error| ("host_operation_failed", error))?;
                    Ok(json!({
                        "type": "data_response",
                        "requestId": request_id,
                        "operation": "reset_credit_open",
                        "operationId": operation_id,
                    }))
                }
                Some("reset_credit_settle") => {
                    let operation_id = frame
                        .get("operationId")
                        .and_then(Value::as_str)
                        .ok_or(("invalid_operation", "operationId is required".into()))?;
                    let ambiguous = frame.get("ambiguous") == Some(&Value::Bool(true));
                    state
                        .data
                        .reset_credit_settle(
                            operation_id,
                            if ambiguous { "ambiguous" } else { "settled" },
                        )
                        .map_err(|error| ("host_operation_failed", error))?;
                    Ok(json!({
                        "type": "data_response",
                        "requestId": request_id,
                        "operation": "reset_credit_settle",
                    }))
                }
                Some("browser_pane_create") => {
                    let pane_id = frame
                        .get("paneId")
                        .and_then(Value::as_str)
                        .ok_or(("invalid_operation", "paneId is required".into()))?;
                    let window_label = frame
                        .get("windowLabel")
                        .and_then(Value::as_str)
                        .ok_or(("invalid_operation", "windowLabel is required".into()))?;
                    let url = frame
                        .get("url")
                        .and_then(Value::as_str)
                        .ok_or(("invalid_operation", "url is required".into()))?;
                    let num = |key: &str| -> Result<f64, (&'static str, String)> {
                        frame
                            .get(key)
                            .and_then(Value::as_f64)
                            .ok_or(("invalid_operation", format!("{key} is required")))
                    };
                    let rect = PaneRect {
                        x: num("x")?,
                        y: num("y")?,
                        width: num("width")?,
                        height: num("height")?,
                    };
                    // Review B1: the host owns no WebView of its own (the
                    // external daemon), so the op is forwarded to the app,
                    // which owns the child webviews; a host without a forwarder
                    // answers `unavailable`.
                    forward_browser_pane(
                        state,
                        PaneOp::Create {
                            pane_id: pane_id.to_owned(),
                            window_label: window_label.to_owned(),
                            url: url.to_owned(),
                            rect,
                        },
                    )
                    .await?;
                    Ok(json!({
                        "type": "data_response",
                        "requestId": request_id,
                        "operation": "browser_pane_create",
                    }))
                }
                Some("browser_pane_set_rect") => {
                    let pane_id = frame
                        .get("paneId")
                        .and_then(Value::as_str)
                        .ok_or(("invalid_operation", "paneId is required".into()))?;
                    let num = |key: &str| -> Result<f64, (&'static str, String)> {
                        frame
                            .get(key)
                            .and_then(Value::as_f64)
                            .ok_or(("invalid_operation", format!("{key} is required")))
                    };
                    let rect = PaneRect {
                        x: num("x")?,
                        y: num("y")?,
                        width: num("width")?,
                        height: num("height")?,
                    };
                    forward_browser_pane(
                        state,
                        PaneOp::SetRect {
                            pane_id: pane_id.to_owned(),
                            rect,
                        },
                    )
                    .await?;
                    Ok(json!({
                        "type": "data_response",
                        "requestId": request_id,
                        "operation": "browser_pane_set_rect",
                    }))
                }
                Some("browser_pane_set_visible") => {
                    let pane_id = frame
                        .get("paneId")
                        .and_then(Value::as_str)
                        .ok_or(("invalid_operation", "paneId is required".into()))?;
                    let visible = frame.get("visible") == Some(&Value::Bool(true));
                    forward_browser_pane(
                        state,
                        PaneOp::SetVisible {
                            pane_id: pane_id.to_owned(),
                            visible,
                        },
                    )
                    .await?;
                    Ok(json!({
                        "type": "data_response",
                        "requestId": request_id,
                        "operation": "browser_pane_set_visible",
                    }))
                }
                Some("browser_pane_eval") => {
                    let pane_id = frame
                        .get("paneId")
                        .and_then(Value::as_str)
                        .ok_or(("invalid_operation", "paneId is required".into()))?;
                    let expression = frame
                        .get("js")
                        .and_then(Value::as_str)
                        .ok_or(("invalid_operation", "js is required".into()))?;
                    let result: Value = forward_browser_pane(
                        state,
                        PaneOp::EvalJson {
                            pane_id: pane_id.to_owned(),
                            expression: expression.to_owned(),
                        },
                    )
                    .await?;
                    Ok(json!({
                        "type": "data_response",
                        "requestId": request_id,
                        "operation": "browser_pane_eval",
                        "result": result,
                    }))
                }
                Some("browser_pane_navigate") => {
                    let pane_id = frame
                        .get("paneId")
                        .and_then(Value::as_str)
                        .ok_or(("invalid_operation", "paneId is required".into()))?;
                    let url = frame
                        .get("url")
                        .and_then(Value::as_str)
                        .ok_or(("invalid_operation", "url is required".into()))?;
                    forward_browser_pane(
                        state,
                        PaneOp::Navigate {
                            pane_id: pane_id.to_owned(),
                            url: url.to_owned(),
                        },
                    )
                    .await?;
                    Ok(json!({
                        "type": "data_response",
                        "requestId": request_id,
                        "operation": "browser_pane_navigate",
                    }))
                }
                Some("browser_pane_url") => {
                    let pane_id = frame
                        .get("paneId")
                        .and_then(Value::as_str)
                        .ok_or(("invalid_operation", "paneId is required".into()))?;
                    let url: Value = forward_browser_pane(
                        state,
                        PaneOp::Url {
                            pane_id: pane_id.to_owned(),
                        },
                    )
                    .await?;
                    Ok(json!({
                        "type": "data_response",
                        "requestId": request_id,
                        "operation": "browser_pane_url",
                        "url": url,
                    }))
                }
                Some("browser_pane_destroy") => {
                    let pane_id = frame
                        .get("paneId")
                        .and_then(Value::as_str)
                        .ok_or(("invalid_operation", "paneId is required".into()))?;
                    // Destroy stays best-effort, as it was in-process.
                    let forwarder = pane_forwarder(state)?;
                    let _ = forwarder
                        .forward_pane(PaneOp::Destroy {
                            pane_id: pane_id.to_owned(),
                        })
                        .await;
                    Ok(json!({
                        "type": "data_response",
                        "requestId": request_id,
                        "operation": "browser_pane_destroy",
                    }))
                }
                Some("officecli_watch_start") => {
                    let watches = state
                        .officecli_watches
                        .lock()
                        .unwrap()
                        .clone()
                        .ok_or(("unavailable", "officecli watch is not initialized".into()))?;
                    let file = frame
                        .get("file")
                        .and_then(Value::as_str)
                        .ok_or(("invalid_operation", "file is required".into()))?
                        .to_string();
                    let url = tokio::task::spawn_blocking(move || {
                        watches.start(&file, std::time::Duration::from_secs(15))
                    })
                    .await
                    .map_err(|e| ("host_operation_failed", e.to_string()))?
                    .map_err(|e| ("officecli_watch_failed", e))?;
                    Ok(json!({
                        "type": "data_response",
                        "requestId": request_id,
                        "operation": "officecli_watch_start",
                        "url": url,
                    }))
                }
                Some("officecli_watch_stop") => {
                    let watches = state
                        .officecli_watches
                        .lock()
                        .unwrap()
                        .clone()
                        .ok_or(("unavailable", "officecli watch is not initialized".into()))?;
                    let file = frame
                        .get("file")
                        .and_then(Value::as_str)
                        .ok_or(("invalid_operation", "file is required".into()))?;
                    let _ = watches.stop(file);
                    Ok(json!({
                        "type": "data_response",
                        "requestId": request_id,
                        "operation": "officecli_watch_stop",
                    }))
                }
                Some("officecli_watch_status") => {
                    let watches = state
                        .officecli_watches
                        .lock()
                        .unwrap()
                        .clone()
                        .ok_or(("unavailable", "officecli watch is not initialized".into()))?;
                    let file = frame
                        .get("file")
                        .and_then(Value::as_str)
                        .ok_or(("invalid_operation", "file is required".into()))?;
                    Ok(json!({
                        "type": "data_response",
                        "requestId": request_id,
                        "operation": "officecli_watch_status",
                        "url": watches.status(file),
                    }))
                }
                Some("officecli_watch_mark") => {
                    let watches = state
                        .officecli_watches
                        .lock()
                        .unwrap()
                        .clone()
                        .ok_or(("unavailable", "officecli watch is not initialized".into()))?;
                    let file = frame
                        .get("file")
                        .and_then(Value::as_str)
                        .ok_or(("invalid_operation", "file is required".into()))?
                        .to_string();
                    let path = frame
                        .get("path")
                        .and_then(Value::as_str)
                        .ok_or(("invalid_operation", "path is required".into()))?
                        .to_string();
                    let output = tokio::task::spawn_blocking(move || watches.mark(&file, &path))
                        .await
                        .map_err(|e| ("host_operation_failed", e.to_string()))?
                        .map_err(|e| ("officecli_watch_failed", e))?;
                    Ok(json!({
                        "type": "data_response",
                        "requestId": request_id,
                        "operation": "officecli_watch_mark",
                        "output": output,
                    }))
                }
                Some("file_read") => {
                    let path = frame
                        .get("path")
                        .and_then(Value::as_str)
                        .ok_or(("invalid_path", "path is required".into()))?;
                    let root = state
                        .data
                        .workspace_root(workspace_id)
                        .map_err(host_data_error)?;
                    if crate::anydoc_preview::is_candidate(path) {
                        return convert_office_preview(
                            state,
                            context,
                            request_id.as_str(),
                            &root,
                            path,
                        )
                        .await;
                    }
                    let content = crate::host_files::read(&root, path)
                        .map_err(|error| (error.code(), "File read failed".to_owned()))?;
                    let mime_type = preview_mime_type(path);
                    if let Some(mime_type) = mime_type {
                        return Ok(json!({
                            "type": "data_response",
                            "requestId": request_id,
                            "operation": "file_read",
                            "path": content.relative_path,
                            "mtimeMs": content.modified_at_ms,
                            "mimeType": mime_type,
                            "isBinary": true,
                            "truncated": false,
                            "editable": false,
                        }));
                    }
                    let text = String::from_utf8(content.bytes)
                        .map_err(|_| ("binary_file", "Binary file requires raw download".into()))?;
                    Ok(json!({
                        "type": "data_response",
                        "requestId": request_id,
                        "operation": "file_read",
                        "path": content.relative_path,
                        "content": text,
                        "mtimeMs": content.modified_at_ms,
                        "isBinary": false,
                        "truncated": false,
                        "editable": true,
                    }))
                }
                Some("file_stream_open") => {
                    let context =
                        context.ok_or(("unauthenticated", "Authentication required".to_owned()))?;
                    let path = frame
                        .get("path")
                        .and_then(Value::as_str)
                        .ok_or(("invalid_path", "path is required".into()))?;
                    let mode = match frame.get("mode").and_then(Value::as_str) {
                        Some("raw") => crate::file_stream::StreamMode::Raw,
                        Some("read") | None => crate::file_stream::StreamMode::Read,
                        _ => {
                            return Err((
                                "invalid_operation",
                                "mode must be \"read\" or \"raw\"".into(),
                            ))
                        }
                    };
                    let root = state
                        .data
                        .workspace_root(workspace_id)
                        .map_err(host_data_error)?;
                    if mode == crate::file_stream::StreamMode::Read
                        && crate::anydoc_preview::is_candidate(path)
                    {
                        return convert_office_preview(
                            state,
                            Some(context),
                            request_id.as_str(),
                            &root,
                            path,
                        )
                        .await;
                    }
                    let scope = authority_scope(state, context)
                        .ok_or(("unauthorized_target", "Workspace is not authorized".into()))?;
                    if scope.workspace_id != workspace_id || !preview_scope_valid(state, &scope) {
                        return Err(("unauthorized_target", "Workspace is not authorized".into()));
                    }
                    let path_for_open = path.to_owned();
                    let root_for_open = root.clone();
                    let opened = tokio::task::spawn_blocking(move || {
                        crate::host_files::open_with_cap(
                            &root_for_open,
                            &path_for_open,
                            crate::host_files::PREVIEW_READ_BYTES,
                        )
                    })
                    .await
                    .map_err(|_| ("host_operation_failed", "File open task failed".to_owned()))?
                    .map_err(|error| (error.code(), "File read failed".to_owned()))?;
                    if mode == crate::file_stream::StreamMode::Read {
                        if let Some(mime_type) = preview_mime_type(path) {
                            // Image/PDF bytes come through the raw stream.
                            return Ok(json!({
                                "type": "data_response",
                                "requestId": request_id,
                                "operation": "file_stream_open",
                                "path": opened.relative_path,
                                "mtimeMs": opened.modified_at_ms,
                                "size": opened.size,
                                "mimeType": mime_type,
                                "isBinary": true,
                                "truncated": false,
                                "editable": false,
                            }));
                        }
                    }
                    let handle_id = format!("fs-{}", uuid::Uuid::new_v4());
                    let editable = mode == crate::file_stream::StreamMode::Read
                        && opened.size <= crate::host_files::MAX_FILE_BYTES;
                    let path_for_response = opened.relative_path.clone();
                    let response = json!({
                        "type": "data_response",
                        "requestId": request_id,
                        "operation": "file_stream_open",
                        "handleId": handle_id,
                        "path": path_for_response,
                        "mtimeMs": opened.modified_at_ms,
                        "size": opened.size,
                        "isBinary": false,
                        "truncated": false,
                        "editable": editable,
                    });
                    state
                        .file_streams
                        .open(
                            handle_id,
                            crate::file_stream::FileStream::new(
                                context.client_id.clone(),
                                scope,
                                workspace_id.to_owned(),
                                mode,
                                opened,
                            ),
                        )
                        .map_err(|(code, message)| (code, message.to_owned()))?;
                    Ok(response)
                }
                Some("file_stream_read") => {
                    let context =
                        context.ok_or(("unauthenticated", "Authentication required".to_owned()))?;
                    let handle_id = frame
                        .get("handleId")
                        .and_then(Value::as_str)
                        .ok_or(("invalid_handle", "handleId is required".into()))?
                        .to_owned();
                    let state_for_read = Arc::clone(state);
                    let handle_for_read = handle_id.clone();
                    let client_id = context.client_id.clone();
                    let workspace_for_read = workspace_id.to_owned();
                    let chunk = tokio::task::spawn_blocking(move || {
                        state_for_read.file_streams.read(
                            &handle_for_read,
                            &client_id,
                            &workspace_for_read,
                            |scope| preview_scope_valid(&state_for_read, scope),
                        )
                    })
                    .await
                    .map_err(|_| ("host_operation_failed", "File read task failed".to_owned()))?
                    .map_err(|(code, message)| (code, message.to_owned()))?;
                    let mut reply = json!({
                        "type": "data_response",
                        "requestId": request_id,
                        "operation": "file_stream_read",
                        "handleId": handle_id,
                    });
                    match chunk {
                        crate::file_stream::ReadChunk::Text { data, eof } => {
                            reply["data"] = json!(data);
                            reply["eof"] = json!(eof);
                        }
                        crate::file_stream::ReadChunk::Raw {
                            content_base64,
                            eof,
                        } => {
                            reply["contentBase64"] = json!(content_base64);
                            reply["eof"] = json!(eof);
                        }
                    }
                    Ok(reply)
                }
                Some("file_stream_close") => {
                    let context =
                        context.ok_or(("unauthenticated", "Authentication required".to_owned()))?;
                    let handle_id = frame
                        .get("handleId")
                        .and_then(Value::as_str)
                        .ok_or(("invalid_handle", "handleId is required".into()))?;
                    state.file_streams.close(handle_id, &context.client_id);
                    Ok(json!({
                        "type": "data_response",
                        "requestId": request_id,
                        "operation": "file_stream_close",
                        "handleId": handle_id,
                    }))
                }
                Some("file_write") => {
                    let path = frame
                        .get("path")
                        .and_then(Value::as_str)
                        .ok_or(("invalid_path", "path is required".into()))?;
                    let content = frame
                        .get("content")
                        .and_then(Value::as_str)
                        .ok_or(("invalid_content", "content is required".into()))?;
                    let expected = frame
                        .get("expectedModifiedAtMs")
                        .and_then(Value::as_u64)
                        .map(u128::from);
                    let key = frame.get("idempotencyKey").and_then(Value::as_str).ok_or((
                        "idempotency_key_required",
                        "File writes require idempotencyKey".into(),
                    ))?;
                    // Plan §14: writes walk the mutation/Operation Registry.
                    let scope = operation_scope(state, context, "workspace-files", workspace_id)?;
                    let root = state
                        .data
                        .workspace_root(workspace_id)
                        .map_err(host_data_error)?;
                    let path_for_write = path;
                    let content_for_write = content;
                    let (operation_id, acceptance, modified_at_ms) = state.runtimes.host_mutation(
                        scope,
                        key,
                        "file_write",
                        "workspace-files",
                        || {
                            crate::host_files::write(
                                &root,
                                path_for_write,
                                content_for_write.as_bytes(),
                                expected,
                            )
                            .map(|modified| json!(modified))
                            .map_err(|error| (error.code(), "File write failed".to_owned()))
                        },
                    )?;
                    let acceptance = file_mutation_acceptance(acceptance)?;
                    let modified_at_ms =
                        modified_at_ms.and_then(|value| value.as_u64()).ok_or((
                            "file_write_failed",
                            "Completed write lost its terminal result".into(),
                        ))?;
                    Ok(json!({
                        "type": "data_response",
                        "requestId": request_id,
                        "operation": "file_write",
                        "operationId": operation_id,
                        "acceptance": acceptance,
                        "path": path,
                        "modifiedAtMs": modified_at_ms,
                    }))
                }
                Some("file_create") => {
                    let parent_path = frame
                        .get("parentPath")
                        .and_then(Value::as_str)
                        .ok_or(("invalid_path", "parentPath is required".into()))?;
                    let name = frame
                        .get("name")
                        .and_then(Value::as_str)
                        .ok_or(("invalid_name", "name is required".into()))?;
                    let kind = match frame.get("kind").and_then(Value::as_str) {
                        Some("file") => crate::host_files::CreateKind::File,
                        Some("directory") => crate::host_files::CreateKind::Directory,
                        _ => {
                            return Err((
                                "invalid_kind",
                                "kind must be \"file\" or \"directory\"".into(),
                            ))
                        }
                    };
                    let key = frame.get("idempotencyKey").and_then(Value::as_str).ok_or((
                        "idempotency_key_required",
                        "File mutations require idempotencyKey".into(),
                    ))?;
                    let scope = operation_scope(state, context, "workspace-files", workspace_id)?;
                    let root = state
                        .data
                        .workspace_root(workspace_id)
                        .map_err(host_data_error)?;
                    let (operation_id, acceptance, result) = state.runtimes.host_mutation(
                        scope,
                        key,
                        "file_create",
                        "workspace-files",
                        || {
                            crate::host_files::create(&root, parent_path, name, kind)
                                .map(|relative| json!(relative))
                                .map_err(|error| (error.code(), "File create failed".to_owned()))
                        },
                    )?;
                    let acceptance = file_mutation_acceptance(acceptance)?;
                    let relative_path = result
                        .and_then(|value| value.as_str().map(str::to_owned))
                        .ok_or((
                            "file_create_failed",
                            "Completed create lost its terminal result".into(),
                        ))?;
                    Ok(json!({
                        "type": "data_response",
                        "requestId": request_id,
                        "operation": "file_create",
                        "operationId": operation_id,
                        "acceptance": acceptance,
                        "path": relative_path,
                        "kind": match kind {
                            crate::host_files::CreateKind::File => "file",
                            crate::host_files::CreateKind::Directory => "directory",
                        },
                    }))
                }
                Some("file_rename") => {
                    let path = frame
                        .get("path")
                        .and_then(Value::as_str)
                        .ok_or(("invalid_path", "path is required".into()))?;
                    let name = frame
                        .get("name")
                        .and_then(Value::as_str)
                        .ok_or(("invalid_name", "name is required".into()))?;
                    let key = frame.get("idempotencyKey").and_then(Value::as_str).ok_or((
                        "idempotency_key_required",
                        "File mutations require idempotencyKey".into(),
                    ))?;
                    let scope = operation_scope(state, context, "workspace-files", workspace_id)?;
                    let root = state
                        .data
                        .workspace_root(workspace_id)
                        .map_err(host_data_error)?;
                    let (operation_id, acceptance, result) = state.runtimes.host_mutation(
                        scope,
                        key,
                        "file_rename",
                        "workspace-files",
                        || {
                            crate::host_files::rename(&root, path, name)
                                .map(|relative| json!(relative))
                                .map_err(|error| (error.code(), "File rename failed".to_owned()))
                        },
                    )?;
                    let acceptance = file_mutation_acceptance(acceptance)?;
                    let relative_path = result
                        .and_then(|value| value.as_str().map(str::to_owned))
                        .ok_or((
                            "file_rename_failed",
                            "Completed rename lost its terminal result".into(),
                        ))?;
                    Ok(json!({
                        "type": "data_response",
                        "requestId": request_id,
                        "operation": "file_rename",
                        "operationId": operation_id,
                        "acceptance": acceptance,
                        "path": relative_path,
                    }))
                }
                Some("file_delete") => {
                    let path = frame
                        .get("path")
                        .and_then(Value::as_str)
                        .ok_or(("invalid_path", "path is required".into()))?;
                    let key = frame.get("idempotencyKey").and_then(Value::as_str).ok_or((
                        "idempotency_key_required",
                        "File mutations require idempotencyKey".into(),
                    ))?;
                    let scope = operation_scope(state, context, "workspace-files", workspace_id)?;
                    let root = state
                        .data
                        .workspace_root(workspace_id)
                        .map_err(host_data_error)?;
                    let (operation_id, acceptance, result) = state.runtimes.host_mutation(
                        scope,
                        key,
                        "file_delete",
                        "workspace-files",
                        || {
                            crate::host_files::remove(&root, path)
                                .map(|relative| json!(relative))
                                .map_err(|error| (error.code(), "File delete failed".to_owned()))
                        },
                    )?;
                    let acceptance = file_mutation_acceptance(acceptance)?;
                    let deleted_path = result
                        .and_then(|value| value.as_str().map(str::to_owned))
                        .ok_or((
                        "file_delete_failed",
                        "Completed delete lost its terminal result".into(),
                    ))?;
                    Ok(json!({
                        "type": "data_response",
                        "requestId": request_id,
                        "operation": "file_delete",
                        "operationId": operation_id,
                        "acceptance": acceptance,
                        "deletedPath": deleted_path,
                    }))
                }
                Some("file_raw") => {
                    let path = frame
                        .get("path")
                        .and_then(Value::as_str)
                        .ok_or(("invalid_path", "path is required".into()))?;
                    let root = state
                        .data
                        .workspace_root(workspace_id)
                        .map_err(host_data_error)?;
                    let content = crate::host_files::read(&root, path)
                        .map_err(|error| (error.code(), "File read failed".to_owned()))?;
                    use base64::Engine;
                    let encoded =
                        base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(content.bytes);
                    Ok(json!({
                        "type": "data_response",
                        "requestId": request_id,
                        "operation": "file_raw",
                        "path": content.relative_path,
                        "contentBase64": encoded,
                        "modifiedAtMs": content.modified_at_ms,
                    }))
                }
                Some("session_history") => {
                    let session_id = frame
                        .get("sessionId")
                        .and_then(Value::as_str)
                        .ok_or(("invalid_session", "sessionId is required".into()))?;
                    let session_file = frame
                        .get("sessionFile")
                        .and_then(Value::as_str)
                        .ok_or(("invalid_session", "sessionFile is required".into()))?;
                    let path = state
                        .data
                        .session_file_path_by_path(workspace_id, session_id, session_file)
                        .ok_or(("session_not_found", "Session is not available".into()))?;
                    let content = fs::read_to_string(path)
                        .map_err(|_| ("session_io_failed", "Session read failed".into()))?;
                    let entries = content
                        .lines()
                        .filter(|line| !line.trim().is_empty())
                        .filter_map(|line| serde_json::from_str::<Value>(line).ok())
                        .collect::<Vec<_>>();
                    Ok(json!({
                        "type": "data_response",
                        "requestId": request_id,
                        "operation": "session_history",
                        "entries": entries,
                    }))
                }
                Some("context_projection") => {
                    let live_target =
                        resolve_authorized_context_target(state, context, workspace_id, &frame)?;
                    let projection = state
                        .runtimes
                        .context_projection(&live_target, CONTEXT_PROJECTION_TIMEOUT)
                        .await;
                    if !context_target_still_authorized(state, context, &live_target) {
                        return Err((
                            "unauthorized_target",
                            "Runtime target is not authorized".into(),
                        ));
                    }
                    let projection =
                        projection.map_err(|message| ("context_projection_failed", message))?;
                    Ok(json!({
                        "type": "data_response",
                        "requestId": request_id,
                        "operation": "context_projection",
                        "projection": projection,
                    }))
                }
                Some("session_stats") => {
                    let live_target =
                        resolve_authorized_context_target(state, context, workspace_id, &frame)?;
                    let stats = state
                        .runtimes
                        .session_stats_with_budget(&live_target, CONTEXT_PROJECTION_TIMEOUT)
                        .await;
                    if !context_target_still_authorized(state, context, &live_target) {
                        return Err((
                            "unauthorized_target",
                            "Runtime target is not authorized".into(),
                        ));
                    }
                    let stats = stats.map_err(|message| ("session_stats_failed", message))?;
                    Ok(json!({
                        "type": "data_response",
                        "requestId": request_id,
                        "operation": "session_stats",
                        "stats": stats,
                    }))
                }
                _ => Err((
                    "unknown_data_operation",
                    "Unsupported data operation".into(),
                )),
            }
        }
        RoutedAction::Subscribe { request_id, .. } => Ok(json!({
            "type": "runtime_subscribed",
            "requestId": request_id,
        })),
    }
}

/// Bounded concurrency for mention walks (see MAX_CONCURRENT_MENTION_SCANS).
/// Process-wide because the walk is a per-keystroke operation rather than
/// per-connection state.
fn mention_scan_permits() -> Arc<Semaphore> {
    static PERMITS: std::sync::OnceLock<Arc<Semaphore>> = std::sync::OnceLock::new();
    Arc::clone(PERMITS.get_or_init(|| Arc::new(Semaphore::new(MAX_CONCURRENT_MENTION_SCANS))))
}

async fn mention_scan_permit() -> Result<tokio::sync::OwnedSemaphorePermit, (&'static str, String)>
{
    mention_scan_permits().acquire_owned().await.map_err(|_| {
        (
            "mention_search_failed",
            "mention scan gate closed".to_string(),
        )
    })
}

fn host_data_error(error: HostDataError) -> (&'static str, String) {
    match error {
        HostDataError::UnknownWorkspace => {
            ("workspace_not_found", "Workspace is not registered".into())
        }
        HostDataError::InvalidRelativePath | HostDataError::OutsideWorkspace => (
            "path_outside_workspace",
            "Requested path is outside the registered workspace".into(),
        ),
        HostDataError::NotDirectory => (
            "not_a_directory",
            "Requested path is not a directory".into(),
        ),
        HostDataError::InvalidMentionQuery => (
            "invalid_mention_query",
            "Mention query has invalid syntax".into(),
        ),
        HostDataError::MentionRootUnavailable(message) => ("mention_root_unavailable", message),
        // §6.2: the wire carries a host-authored sentence, never an OS error or
        // an absolute path. The frontend shows its own localized "stale" copy.
        HostDataError::TemporarilyUnavailable => (
            "temporarily_unavailable",
            "Workspace is temporarily unreachable".into(),
        ),
        HostDataError::Io(message) => ("file_access_failed", message),
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PairingExchangeRequest {
    pairing_token: String,
    device_id: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct PairingExchangeResponse {
    device_token: String,
}

async fn exchange_pairing(
    State(state): State<Arc<HostState>>,
    Json(request): Json<PairingExchangeRequest>,
) -> Result<Json<PairingExchangeResponse>, (StatusCode, Json<Value>)> {
    let token = state
        .auth
        .lock()
        .map_err(|_| api_error(StatusCode::SERVICE_UNAVAILABLE, "auth_unavailable"))?
        .exchange(&request.pairing_token, &request.device_id, now_seconds())
        .map_err(|_| api_error(StatusCode::UNAUTHORIZED, "pairing_rejected"))?;
    Ok(Json(PairingExchangeResponse {
        device_token: token,
    }))
}

/// D4 pairing matrix v1: a paired device gets a minimal, read-only liveness
/// payload identified by its device token. Anything beyond this (runtime
/// reads, workspace visibility, commands) is the Gate B remote-surface work
/// and stays unauthorized.
async fn mobile_status(
    State(state): State<Arc<HostState>>,
    headers: HeaderMap,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let token = headers
        .get(axum::http::header::AUTHORIZATION)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.strip_prefix("Bearer "))
        .filter(|value| !value.is_empty())
        .ok_or_else(|| api_error(StatusCode::UNAUTHORIZED, "unauthenticated"))?;
    let authorized = state
        .auth
        .lock()
        .map_err(|_| api_error(StatusCode::SERVICE_UNAVAILABLE, "auth_unavailable"))?
        .authorize(token)
        .map_err(|_| api_error(StatusCode::SERVICE_UNAVAILABLE, "auth_unavailable"))?;
    if !authorized {
        return Err(api_error(StatusCode::UNAUTHORIZED, "pairing_rejected"));
    }
    Ok(Json(json!({
        "protocolVersion": 2,
        "appVersion": env!("CARGO_PKG_VERSION"),
        "piVersion": crate::pi_launch::locked_pi_version(),
    })))
}

async fn unimplemented_api_route() -> (StatusCode, Json<Value>) {
    api_error(StatusCode::NOT_FOUND, "unimplemented_route")
}

fn api_error(status: StatusCode, code: &'static str) -> (StatusCode, Json<Value>) {
    (status, Json(json!({ "error": { "code": code } })))
}

async fn send_error<S>(
    socket: &mut S,
    request_id: Option<&str>,
    code: &'static str,
    message: &str,
) -> Result<(), S::Error>
where
    S: futures_util::Sink<Message> + Unpin,
{
    socket
        .send(Message::Text(
            structured_error(request_id, code, message)
                .to_string()
                .into(),
        ))
        .await
}

fn structured_error(request_id: Option<&str>, code: &'static str, message: &str) -> Value {
    json!({
        "type": "error",
        "requestId": request_id,
        "error": { "code": code, "message": message },
    })
}

fn now_seconds() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}

#[cfg(test)]
mod tests {

    /// The trust store key, JSON-encoded: the product canonicalizes and strips
    /// the Windows verbatim prefix, and the store is JSON, so a raw path is not
    /// a valid string.
    fn json_key(path: &std::path::Path) -> String {
        let canonical = path.canonicalize().unwrap();
        let key = crate::pi_launch::strip_verbatim_prefix(&canonical.to_string_lossy());
        serde_json::to_string(&key).unwrap()
    }

    /// Windows refuses to delete a file that is still open, and a stopped
    /// server's background tasks (SQLite store included) outlive `stop()`.
    /// Cleanup retries briefly — a sharing violation clears once the holder
    /// exits — and then reports instead of swallowing every error class
    /// forever (a persistent handle leak must stay visible). Unix retries
    /// never: a failure is a real cleanup regression.
    fn remove_temp_dir(dir: &std::path::Path) {
        let attempts = if cfg!(windows) { 20 } else { 1 };
        for attempt in 0..attempts {
            match std::fs::remove_dir_all(dir) {
                Ok(()) => return,
                Err(error) if attempt + 1 < attempts => {
                    std::thread::sleep(std::time::Duration::from_millis(250));
                    let _ = error; // retried below; only the last failure reports
                }
                Err(error) => panic!("remove temp dir {}: {error}", dir.display()),
            }
        }
    }
    use super::notification_bundle_identifier;

    #[test]
    fn owner_lag_resync_frame_is_owner_scoped_and_carries_no_terminal_identity() {
        let frame = super::owner_lag_resync_frame();
        assert_eq!(frame["type"], "terminal_event");
        assert_eq!(frame["payload"]["type"], "terminal_journal_resync");
        // A wildcard resync: the page re-lists its own workspace, so no terminal
        // id, generation or epoch from another workspace can ride along.
        assert!(frame["payload"].get("terminalId").is_none());
        assert!(frame["payload"].get("generation").is_none());
        assert!(frame["payload"].get("deliveryEpoch").is_none());
        assert!(crate::transport_limits::validate(
            &frame,
            crate::transport_limits::PayloadKind::Event
        )
        .is_ok());
    }

    #[test]
    fn notification_bundle_identifier_defaults_to_the_production_bundle() {
        // Reads only: the OnceLock is process-global and a set here would
        // leak into every other test in this binary.
        assert_eq!(notification_bundle_identifier(), "com.palandata.picot");
    }

    #[tokio::test]
    async fn a_notification_activation_broadcasts_and_reaches_the_forwarder() {
        use crate::host_server::NotificationForwarder;

        struct Recorder(Mutex<Vec<Value>>);
        #[async_trait::async_trait]
        impl NotificationForwarder for Recorder {
            async fn notification_activated(&self, payload: Value) -> Result<(), String> {
                self.0.lock().unwrap().push(payload);
                Ok(())
            }
        }

        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let temp = std::env::temp_dir().join(format!("picot-host-notify-{nonce}"));
        let public = temp.join("public");
        fs::create_dir_all(&public).unwrap();
        fs::write(public.join("index.html"), "Picot").unwrap();
        let metadata = Arc::new(Mutex::new(
            MetadataStore::open(&temp.join("picot.sqlite3")).unwrap(),
        ));
        let auth = Arc::new(Mutex::new(RemoteAuth::new(Arc::clone(&metadata))));
        let host = HostServer::start_with_session_root(
            public,
            NativePiManager::new(4),
            auth,
            metadata,
            Some(temp.join("sessions")),
        )
        .await
        .unwrap();
        let recorder = Arc::new(Recorder(Mutex::new(Vec::new())));
        host.set_notification_forwarder(Arc::clone(&recorder) as Arc<dyn NotificationForwarder>);

        let mut events = host.event_sink().subscribe_for_tests();
        let payload = json!({
            "type": "notification_activated",
            "workspaceId": "w1",
            "sessionId": "20261017_090000_aaa",
            "sessionFile": "/tmp/sessions/w1/20261017_090000_aaa.jsonl",
            "cwd": "/tmp/proj",
        });
        let sink = host.event_sink();
        let forwarded: Arc<dyn NotificationForwarder> = recorder.clone();
        super::dispatch_notification_activation(&sink, Some(forwarded), payload.clone()).await;

        // Broadcast half: every client (WebView and browser tab alike) sees
        // the same native event as before.
        let event = tokio::time::timeout(Duration::from_secs(5), events.recv())
            .await
            .expect("the broadcast is immediate")
            .expect("the sink is live");
        assert_eq!(event.owner, None, "a native broadcast has no owner");
        assert_eq!(event.value, payload);
        // Forward half: the app's single decision point gets the same payload.
        assert_eq!(
            recorder.0.lock().unwrap().as_slice(),
            &[payload],
            "the forwarder sees exactly one activation, unchanged"
        );
    }

    #[tokio::test]
    async fn a_notification_activation_without_a_forwarder_still_broadcasts() {
        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let temp = std::env::temp_dir().join(format!("picot-host-notify-bare-{nonce}"));
        let public = temp.join("public");
        fs::create_dir_all(&public).unwrap();
        fs::write(public.join("index.html"), "Picot").unwrap();
        let metadata = Arc::new(Mutex::new(
            MetadataStore::open(&temp.join("picot.sqlite3")).unwrap(),
        ));
        let auth = Arc::new(Mutex::new(RemoteAuth::new(Arc::clone(&metadata))));
        let host = HostServer::start_with_session_root(
            public,
            NativePiManager::new(4),
            auth,
            metadata,
            Some(temp.join("sessions")),
        )
        .await
        .unwrap();

        let mut events = host.event_sink().subscribe_for_tests();
        let sink = host.event_sink();
        super::dispatch_notification_activation(
            &sink,
            None,
            json!({"type": "notification_activated"}),
        )
        .await;
        let event = tokio::time::timeout(Duration::from_secs(5), events.recv())
            .await
            .expect("the broadcast still goes out")
            .expect("the sink is live");
        assert_eq!(event.value["type"], "notification_activated");
    }

    use super::{
        authorize_mirror_subscription, dialog_response_allowed, outbound_message,
        outbound_payload_kind, read_bounded_utf8, retained_session_refresh_required, HostServer,
    };
    use crate::host_router::HostClientContext;
    use crate::metadata_store::MetadataStore;
    use crate::native_pi_manager::NativePiManager;
    use crate::remote_auth::RemoteAuth;
    use crate::runtime_coordinator::RuntimeTarget;
    use crate::transport_limits::PayloadKind;
    use crate::window_owner::OwnerId;
    use futures_util::{SinkExt, StreamExt};
    use serde_json::{json, Value};
    use std::fs;
    use std::sync::{Arc, Mutex};
    use std::time::{Duration, SystemTime, UNIX_EPOCH};

    /// Design §7 mirror membership is project-level: the window a take-over
    /// displaced keeps read-only visibility of *every* runtime in that project,
    /// not only the instance it lost. The holder switches tabs by starting
    /// another runtime in the same workspace (new instance, owner unchanged), so
    /// a runtime-level set would refuse the mirror's snapshot of it and the
    /// mirror would stop following the holder.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_deposed_window_mirrors_every_runtime_in_the_project() {
        let manager = NativePiManager::new(8);
        let lost =
            RuntimeTarget::with_owner("workspace-a", "session-a", "instance-a", "owner-a", 1);
        let switched =
            RuntimeTarget::with_owner("workspace-a", "session-b", "instance-b", "owner-b", 1);
        let _lost = manager.register_in_memory(lost.clone()).unwrap();
        let _switched = manager.register_in_memory(switched.clone()).unwrap();
        let views = |owner: &str| {
            let context = HostClientContext {
                client_id: format!("client-{owner}"),
                kind: crate::host_router::ClientKind::Desktop,
                owner_id: Some(OwnerId::from_string(owner.to_string())),
                device: None,
                workspace_id: Some("workspace-a".to_string()),
                workspace_generation: Some(1),
            };
            authorize_mirror_subscription(&manager, Some(&context), &switched)
        };
        // owner-a loses instance-a to owner-b.
        assert!(manager.take_over_runtime_owner(
            "owner-a",
            "owner-b",
            "workspace-a",
            "session-a",
            2
        ));
        assert!(views("owner-a"), "the deposed window mirrors its project");
        assert!(!views("owner-c"), "a window that lost nothing is refused");
        // The take-back swaps the roles: owner-a controls again, owner-b mirrors.
        assert!(manager.take_over_runtime_owner(
            "owner-b",
            "owner-a",
            "workspace-a",
            "session-a",
            3
        ));
        assert!(!views("owner-a"), "the controller is no mirror of itself");
        assert!(
            views("owner-b"),
            "the newly deposed window mirrors the project"
        );
    }

    #[test]
    fn oversized_outbound_responses_keep_their_request_id() {
        // A get_tree reply for an 868-entry session serializes past the
        // Response cap. Replacing it with an error that has no requestId
        // makes the pending frontend control time out instead of failing —
        // the caller must be able to correlate the rejection.
        let value = json!({
            "type": "runtime_response",
            "requestId": "tree-1",
            "response": { "data": "x".repeat(crate::transport_limits::OUTBOUND_PAYLOAD_BYTES + 1) }
        });
        let message = outbound_message(value, PayloadKind::Response);
        let error: Value = serde_json::from_str(message.to_text().unwrap()).unwrap();
        assert_eq!(error["type"], "error");
        assert_eq!(error["requestId"], "tree-1");
        assert_eq!(error["error"]["code"], "response_too_large");
    }

    #[test]
    fn get_tree_responses_share_the_snapshot_payload_limit() {
        // The tree carries the same session content the snapshot already
        // delivers under the shared outbound cap; the generic Response
        // trees for sessions whose chat renders fine.
        assert_eq!(
            outbound_payload_kind(Some("runtime_response"), Some("get_tree")),
            PayloadKind::Snapshot
        );
        assert_eq!(
            outbound_payload_kind(Some("runtime_response"), Some("get_state")),
            PayloadKind::Response
        );
        assert_eq!(
            outbound_payload_kind(Some("runtime_snapshot"), None),
            PayloadKind::Snapshot
        );
        assert_eq!(
            outbound_payload_kind(Some("runtime_response"), None),
            PayloadKind::Response
        );
    }

    #[tokio::test]
    async fn large_get_tree_response_reaches_the_ws_client() {
        use tokio_tungstenite::tungstenite::Message;

        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let temp = std::env::temp_dir().join(format!("picot-host-tree-{nonce}"));
        let public = temp.join("public");
        fs::create_dir_all(&public).unwrap();
        fs::write(public.join("index.html"), "Picot").unwrap();
        let metadata = Arc::new(Mutex::new(
            MetadataStore::open(&temp.join("picot.sqlite3")).unwrap(),
        ));
        let auth = Arc::new(Mutex::new(RemoteAuth::new(Arc::clone(&metadata))));
        let runtimes = NativePiManager::new(32);
        let registry = Arc::new(crate::window_owner::WindowOwnerRegistry::default());
        let (owner, capability) = registry
            .create_owner_with_workspace(
                "owner".into(),
                temp.clone(),
                0,
                "http://127.0.0.1:1".into(),
                Some("workspace-tree".into()),
                crate::window_owner::TemporaryKind::DefaultStartup,
            )
            .unwrap();
        let target = RuntimeTarget::with_owner(
            "workspace-tree",
            "session-tree",
            "instance-tree",
            owner.as_str(),
            0,
        );
        let mut fake = runtimes.register_in_memory(target.clone()).unwrap();
        let host = HostServer::start(public, runtimes, auth, metadata)
            .await
            .unwrap();
        host.set_owner_registry(registry);
        // nosemgrep: javascript.lang.security.detect-insecure-websocket.detect-insecure-websocket -- test connects only to HostServer's loopback origin
        let ws_url = host.origin().replace("http://", "ws://") + "/v2/ws";
        let (mut socket, _) = tokio_tungstenite::connect_async(ws_url).await.unwrap();
        socket
            .send(Message::Text(
                json!({
                    "type": "hello", "protocolVersion": 2, "clientType": "desktop",
                    "clientId": "tree-client", "desktopCapability": capability
                })
                .to_string(),
            ))
            .await
            .unwrap();
        socket.next().await.unwrap().unwrap();
        socket
            .send(Message::Text(
                json!({
                    "type": "runtime_subscribe", "requestId": "sub", "target": target
                })
                .to_string(),
            ))
            .await
            .unwrap();
        socket.next().await.unwrap().unwrap();

        async fn request_tree(
            socket: &mut tokio_tungstenite::WebSocketStream<
                tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>,
            >,
            fake: &mut crate::pi_rpc_bridge::InMemoryPiProcess,
            request_id: &str,
            payload_bytes: usize,
        ) -> Value {
            socket
                .send(Message::Text(
                    json!({
                        "type": "runtime_request", "requestId": request_id,
                        "idempotencyKey": format!("key-{request_id}"),
                        "target": {
                            "workspaceId": "workspace-tree",
                            "sessionId": "session-tree",
                            "instanceId": "instance-tree"
                        },
                        "command": { "type": "get_tree" }
                    })
                    .to_string(),
                ))
                .await
                .unwrap();
            let outbound = fake.read_request().await.expect("get_tree dispatched");
            let id = outbound["id"].as_str().expect("request id").to_owned();
            fake.write_frame(json!({
                "id": id,
                "type": "response",
                "command": "get_tree",
                "success": true,
                "data": { "tree": "t".repeat(payload_bytes) }
            }))
            .await
            .unwrap();
            // Every socket read is deadline-guarded: a dropped frame must
            // fail the test here, not hang the suite.
            tokio::time::timeout(Duration::from_secs(5), async {
                loop {
                    let frame = socket.next().await.unwrap().unwrap();
                    let parsed: Value = serde_json::from_str(frame.to_text().unwrap()).unwrap();
                    if parsed["requestId"] == request_id {
                        return parsed;
                    }
                }
            })
            .await
            .unwrap_or_else(|_| panic!("reply for {request_id} within 5s"))
        }

        // A 3.5MB tree (868-entry session measured at 3,509,731 bytes) is
        // snapshot-scale: it must reach the client, not time out.
        let big = request_tree(&mut socket, &mut fake, "tree-1", 3_500_000).await;
        assert_eq!(big["type"], "runtime_response", "frame: {big:?}");
        assert_eq!(
            big["response"]["data"]["tree"].as_str().unwrap().len(),
            3_500_000
        );

        // A 4.3MB tree also delivers: outbound session payloads share the
        // physical frame ceiling (upstream reference + legacy embedded-server
        // behavior), not a smaller business cap.
        let also_big = request_tree(&mut socket, &mut fake, "tree-2", 4_300_000).await;
        assert_eq!(also_big["type"], "runtime_response", "frame: {also_big:?}");

        host.stop();
        remove_temp_dir(&temp);
    }

    #[tokio::test]
    async fn read_session_tree_data_op_serves_flat_entries_over_v2() {
        use tokio_tungstenite::tungstenite::Message;

        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let temp = std::env::temp_dir().join(format!("picot-host-tree-op-{nonce}"));
        let session_root = temp.join("sessions");
        let (host, mut harness, harness_temp) =
            desktop_harness("tree-op", Some(session_root.clone())).await;

        // Simulate Pi returning the bucket before staging a branching
        // session; Picot must not derive it from the workspace path.
        host.state
            .data
            .record_pi_session_bucket(
                &harness.workspace_id,
                "/pi/sessions/--tree-op-bucket--/session.jsonl",
            )
            .unwrap();
        let bucket_dir = host
            .state
            .data
            .session_bucket_for_workspace(&harness.workspace_id)
            .expect("persisted bucket");
        fs::create_dir_all(&bucket_dir).unwrap();
        let workspace = harness_temp.join("workspace");
        let cwd = serde_json::to_string(&workspace.to_string_lossy()).unwrap();
        fs::write(
            bucket_dir.join("2026-01-01T00-00-00-000Z_tree-op.jsonl"),
            format!(
                "{{\"type\":\"session\",\"id\":\"tree-op\",\"cwd\":{cwd}}}\n\
                 {{\"type\":\"message\",\"id\":\"u1\",\"parentId\":null,\"message\":{{\"role\":\"user\",\"content\":\"q\"}}}}\n\
                 {{\"type\":\"message\",\"id\":\"a1\",\"parentId\":\"u1\",\"message\":{{\"role\":\"assistant\",\"content\":[{{\"type\":\"text\",\"text\":\"ok\"}}]}}}}\n"
            ),
        )
        .unwrap();

        harness
            .socket
            .send(Message::Text(
                json!({
                    "type": "data_request", "protocolVersion": 2, "requestId": "tree-op-1",
                    "operation": "read_session_tree",
                    "workspaceId": harness.workspace_id,
                    "sessionId": "tree-op"
                })
                .to_string(),
            ))
            .await
            .unwrap();
        let response = tokio::time::timeout(Duration::from_secs(5), harness.socket.next())
            .await
            .expect("reply within 5s")
            .unwrap()
            .unwrap();
        let response: Value = serde_json::from_str(response.to_text().unwrap()).unwrap();
        assert_eq!(response["type"], "data_response", "{response}");
        assert_eq!(response["operation"], "read_session_tree");
        let ids: Vec<&str> = response["tree"]["entries"]
            .as_array()
            .unwrap()
            .iter()
            .map(|entry| entry["id"].as_str().unwrap())
            .collect();
        assert_eq!(ids, vec!["tree-op", "u1", "a1"]);
        assert_eq!(response["tree"]["leafId"], "a1");
        // No view requested: the plain shape is unchanged (no truncated key).
        assert!(response["tree"].get("truncated").is_none());

        harness
            .socket
            .send(Message::Text(
                json!({
                    "type": "data_request", "protocolVersion": 2, "requestId": "tree-op-2",
                    "operation": "read_session_tree", "view": "info",
                    "workspaceId": harness.workspace_id,
                    "sessionId": "tree-op"
                })
                .to_string(),
            ))
            .await
            .unwrap();
        let response = tokio::time::timeout(Duration::from_secs(5), harness.socket.next())
            .await
            .expect("reply within 5s")
            .unwrap()
            .unwrap();
        let response: Value = serde_json::from_str(response.to_text().unwrap()).unwrap();
        assert_eq!(response["type"], "data_response", "{response}");
        assert_eq!(response["tree"]["truncated"], false);
        assert_eq!(response["tree"]["leafId"], "a1");
        let ids: Vec<&str> = response["tree"]["entries"]
            .as_array()
            .unwrap()
            .iter()
            .map(|entry| entry["id"].as_str().unwrap())
            .collect();
        assert_eq!(ids, vec!["tree-op", "u1", "a1"]);

        let _ = harness.socket.close(None).await;
        host.stop();
        let _ = fs::remove_dir_all(temp);
    }

    /// view:"info" bounds an oversized session file to the snapshot budget
    /// (ancestor chain locked, oversized sibling dropped) under the 16 MiB
    /// frame ceiling, while the plain request on the same file still
    /// returns every entry unchanged.
    #[tokio::test]
    async fn read_session_tree_info_view_bounds_oversized_reply() {
        use tokio_tungstenite::tungstenite::Message;

        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let temp = std::env::temp_dir().join(format!("picot-host-tree-info-op-{nonce}"));
        let session_root = temp.join("sessions");
        let (host, mut harness, harness_temp) =
            desktop_harness("tree-info-op", Some(session_root.clone())).await;
        host.state
            .data
            .record_pi_session_bucket(
                &harness.workspace_id,
                "/pi/sessions/--tree-info-op-bucket--/session.jsonl",
            )
            .unwrap();
        let bucket_dir = host
            .state
            .data
            .session_bucket_for_workspace(&harness.workspace_id)
            .expect("persisted bucket");
        fs::create_dir_all(&bucket_dir).unwrap();
        let workspace = harness_temp.join("workspace");
        let cwd = serde_json::to_string(&workspace.to_string_lossy()).unwrap();
        // One oversized inactive sibling pushes the file past the 8 MiB
        // info budget but stays under the 16 MiB frame ceiling, so the
        // plain request still serves it whole.
        let filler = "x".repeat(9 * 1024 * 1024);
        fs::write(
            bucket_dir.join("2026-01-01T00-00-00-000Z_tree-info-op.jsonl"),
            format!(
                "{{\"type\":\"session\",\"id\":\"tree-info-op\",\"cwd\":{cwd}}}\n\
                 {{\"type\":\"message\",\"id\":\"u1\",\"parentId\":null,\"message\":{{\"role\":\"user\",\"content\":\"q\"}}}}\n\
                 {{\"type\":\"message\",\"id\":\"big\",\"parentId\":\"u1\",\"message\":{{\"role\":\"user\",\"content\":\"{filler}\"}}}}\n\
                 {{\"type\":\"message\",\"id\":\"a1\",\"parentId\":\"u1\",\"message\":{{\"role\":\"assistant\",\"content\":[{{\"type\":\"text\",\"text\":\"ok\"}}]}}}}\n"
            ),
        )
        .unwrap();

        async fn request_tree(
            socket: &mut tokio_tungstenite::WebSocketStream<
                tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>,
            >,
            workspace_id: &str,
            request_id: &str,
            view: Option<&str>,
        ) -> String {
            let mut frame = json!({
                "type": "data_request", "protocolVersion": 2, "requestId": request_id,
                "operation": "read_session_tree",
                "workspaceId": workspace_id,
                "sessionId": "tree-info-op"
            });
            if let Some(view) = view {
                frame["view"] = json!(view);
            }
            socket.send(Message::Text(frame.to_string())).await.unwrap();
            let response = tokio::time::timeout(Duration::from_secs(10), socket.next())
                .await
                .expect("reply within 10s")
                .unwrap()
                .unwrap();
            response.to_text().unwrap().to_owned()
        }

        // Plain request: unchanged, every entry, no truncated key.
        let plain_text =
            request_tree(&mut harness.socket, &harness.workspace_id, "plain-1", None).await;
        let plain: Value = serde_json::from_str(&plain_text).unwrap();
        assert_eq!(plain["type"], "data_response", "{plain}");
        assert!(plain["tree"].get("truncated").is_none());
        let plain_ids: Vec<&str> = plain["tree"]["entries"]
            .as_array()
            .unwrap()
            .iter()
            .map(|entry| entry["id"].as_str().unwrap())
            .collect();
        assert_eq!(plain_ids, vec!["tree-info-op", "u1", "big", "a1"]);

        // Info view: bounded, truncated, ancestor chain and leaf intact,
        // whole frame far under the 16 MiB ceiling.
        let info_text = request_tree(
            &mut harness.socket,
            &harness.workspace_id,
            "info-1",
            Some("info"),
        )
        .await;
        assert!(
            info_text.len() < 16 * 1024 * 1024,
            "info frame {} bytes over the ceiling",
            info_text.len()
        );
        let info: Value = serde_json::from_str(&info_text).unwrap();
        assert_eq!(info["type"], "data_response", "{info}");
        assert_eq!(info["tree"]["truncated"], true);
        assert_eq!(info["tree"]["leafId"], "a1");
        let info_ids: Vec<&str> = info["tree"]["entries"]
            .as_array()
            .unwrap()
            .iter()
            .map(|entry| entry["id"].as_str().unwrap())
            .collect();
        assert_eq!(info_ids, vec!["u1", "a1"]);

        let _ = harness.socket.close(None).await;
        host.stop();
        let _ = fs::remove_dir_all(temp);
    }

    /// The history read consumes the sidebar-supplied `sessionFile` hint
    /// The history read consumes the sidebar-supplied `sessionFile` hint
    /// instead of rescanning the bucket by id. The hint file sits one level
    /// below the bucket (the id rescan is non-recursive), so a successful
    /// read proves the host validated and used the forwarded hint.
    #[tokio::test]
    async fn read_session_messages_data_op_prefers_verified_session_file_hint() {
        use tokio_tungstenite::tungstenite::Message;

        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let temp = std::env::temp_dir().join(format!("picot-host-msgs-op-{nonce}"));
        let session_root = temp.join("sessions");
        let (host, mut harness, harness_temp) =
            desktop_harness("msgs-op", Some(session_root.clone())).await;

        host.state
            .data
            .record_pi_session_bucket(
                &harness.workspace_id,
                "/pi/sessions/--msgs-op-bucket--/session.jsonl",
            )
            .unwrap();
        let bucket_dir = host
            .state
            .data
            .session_bucket_for_workspace(&harness.workspace_id)
            .expect("persisted bucket");
        let hint_file = bucket_dir.join("nested").join("msgs-op.jsonl");
        fs::create_dir_all(hint_file.parent().unwrap()).unwrap();
        let workspace = harness_temp.join("workspace");
        let cwd = serde_json::to_string(&workspace.to_string_lossy()).unwrap();
        fs::write(
            &hint_file,
            format!(
                "{{\"type\":\"session\",\"id\":\"msgs-op\",\"cwd\":{cwd}}}\n\
                 {{\"type\":\"message\",\"id\":\"u1\",\"parentId\":null,\"message\":{{\"role\":\"user\",\"content\":\"hello\"}}}}\n"
            ),
        )
        .unwrap();

        harness
            .socket
            .send(Message::Text(
                json!({
                    "type": "data_request", "protocolVersion": 2, "requestId": "msgs-op-1",
                    "operation": "read_session_messages",
                    "workspaceId": harness.workspace_id,
                    "sessionId": "msgs-op",
                    "sessionFile": hint_file.to_string_lossy(),
                })
                .to_string(),
            ))
            .await
            .unwrap();
        let response = tokio::time::timeout(Duration::from_secs(5), harness.socket.next())
            .await
            .expect("reply within 5s")
            .unwrap()
            .unwrap();
        let response: Value = serde_json::from_str(response.to_text().unwrap()).unwrap();
        assert_eq!(response["type"], "data_response", "{response}");
        assert_eq!(response["operation"], "read_session_messages");
        let messages = response["messages"].as_array().expect("messages array");
        assert_eq!(messages.len(), 1, "{response}");
        assert_eq!(messages[0]["content"], "hello");
        assert_eq!(response["truncated"], false, "{response}");

        harness
            .socket
            .send(Message::Text(
                json!({
                    "type": "data_request", "protocolVersion": 2, "requestId": "title-op-1",
                    "operation": "read_saved_session_title",
                    "workspaceId": harness.workspace_id,
                    "sessionId": "msgs-op",
                    "sessionFile": hint_file.to_string_lossy(),
                })
                .to_string(),
            ))
            .await
            .unwrap();
        let response = tokio::time::timeout(Duration::from_secs(5), harness.socket.next())
            .await
            .expect("reply within 5s")
            .unwrap()
            .unwrap();
        let response: Value = serde_json::from_str(response.to_text().unwrap()).unwrap();
        assert_eq!(response["operation"], "read_saved_session_title");
        assert_eq!(response["title"], "hello");

        let _ = harness.socket.close(None).await;
        host.stop();
        let _ = fs::remove_dir_all(temp);
    }

    /// `read_session_messages` reports a byte-budget cut via `truncated: true`
    /// so the client can upgrade a legacy session to paged instead of painting
    /// the newest turns as the whole transcript. Uses a session over the 8 MiB
    /// transcript budget but below the 16 MiB legacy/paged routing threshold.
    #[tokio::test]
    async fn read_session_messages_data_op_reports_truncated_for_budget_cut() {
        use tokio_tungstenite::tungstenite::Message;

        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let temp = std::env::temp_dir().join(format!("picot-host-msgs-truncated-op-{nonce}"));
        let session_root = temp.join("sessions");
        let (host, mut harness, harness_temp) =
            desktop_harness("msgs-truncated-op", Some(session_root.clone())).await;
        host.state
            .data
            .record_pi_session_bucket(
                &harness.workspace_id,
                "/pi/sessions/--msgs-truncated-op-bucket--/session.jsonl",
            )
            .unwrap();
        let bucket_dir = host
            .state
            .data
            .session_bucket_for_workspace(&harness.workspace_id)
            .expect("persisted bucket");
        fs::create_dir_all(&bucket_dir).unwrap();
        let workspace = harness_temp.join("workspace");
        let cwd = serde_json::to_string(&workspace.to_string_lossy()).unwrap();
        let path = bucket_dir.join("2026-01-01T00-00-00-000Z_msgs-truncated-op.jsonl");
        let older = "a".repeat(5 * 1024 * 1024);
        let newer = "b".repeat(5 * 1024 * 1024);
        fs::write(
            &path,
            format!(
                "{{\"type\":\"session\",\"id\":\"msgs-truncated-op\",\"cwd\":{cwd}}}\n\
                 {{\"type\":\"message\",\"id\":\"u1\",\"parentId\":null,\"message\":{{\"role\":\"user\",\"content\":\"{older}\"}}}}\n\
                 {{\"type\":\"message\",\"id\":\"u2\",\"parentId\":\"u1\",\"message\":{{\"role\":\"user\",\"content\":\"{newer}\"}}}}\n"
            ),
        )
        .unwrap();
        assert!(fs::metadata(&path).unwrap().len() < 16 * 1024 * 1024);

        harness
            .socket
            .send(Message::Text(
                json!({
                    "type": "data_request", "protocolVersion": 2, "requestId": "msgs-trunc-1",
                    "operation": "read_session_messages",
                    "workspaceId": harness.workspace_id,
                    "sessionId": "msgs-truncated-op",
                    "sessionFile": path.to_string_lossy(),
                })
                .to_string(),
            ))
            .await
            .unwrap();
        let response = tokio::time::timeout(Duration::from_secs(10), harness.socket.next())
            .await
            .expect("reply within 10s")
            .unwrap()
            .unwrap();
        let response: Value = serde_json::from_str(response.to_text().unwrap()).unwrap();
        assert_eq!(response["type"], "data_response", "{response}");
        assert_eq!(response["operation"], "read_session_messages");
        assert_eq!(response["truncated"], true, "{response}");
        let messages = response["messages"].as_array().unwrap();
        assert_eq!(messages.len(), 1, "only the newest message fits");
        assert_eq!(messages[0]["entryId"], "u2");

        let _ = harness.socket.close(None).await;
        host.stop();
        let _ = fs::remove_dir_all(temp);
    }

    /// The Info panel's lightweight tree op serves projected metadata only
    /// (preview/role/error/image, no giant content), keeps the old plain
    /// `read_session_tree` contract intact, and rejects a mismatched hint.
    #[tokio::test]
    async fn read_session_tree_meta_op_serves_lightweight_metadata() {
        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let temp = std::env::temp_dir().join(format!("picot-host-tree-meta-op-{nonce}"));
        let session_root = temp.join("sessions");
        let (host, mut harness, harness_temp) =
            desktop_harness("tree-meta-op", Some(session_root)).await;
        host.state
            .data
            .record_pi_session_bucket(
                &harness.workspace_id,
                "/pi/sessions/--tree-meta-op-bucket--/session.jsonl",
            )
            .unwrap();
        let bucket_dir = host
            .state
            .data
            .session_bucket_for_workspace(&harness.workspace_id)
            .expect("persisted bucket");
        fs::create_dir_all(&bucket_dir).unwrap();
        let workspace = harness_temp.join("workspace");
        let cwd = serde_json::to_string(&workspace.to_string_lossy()).unwrap();
        let path = bucket_dir.join("2026-01-01T00-00-00-000Z_tree-meta-op.jsonl");
        fs::write(
            &path,
            format!(
                "{{\"type\":\"session\",\"id\":\"tree-meta-op\",\"cwd\":{cwd}}}\n\
                 {{\"id\":\"u1\",\"parentId\":null,\"type\":\"message\",\"message\":{{\"content\":[{{\"type\":\"text\",\"text\":\"first line\\nsecond\"}},{{\"type\":\"image\",\"data\":\"AAAA\"}}],\"role\":\"user\"}}}}\n\
                 {{\"type\":\"message\",\"id\":\"a1\",\"parentId\":\"u1\",\"message\":{{\"role\":\"assistant\",\"stopReason\":\"error\",\"content\":\"\"}}}}\n"
            ),
        )
        .unwrap();
        let body = json!({
            "operation": "read_session_tree_meta",
            "workspaceId": harness.workspace_id,
            "sessionId": "tree-meta-op",
            "sessionFile": path.to_string_lossy(),
        });
        let response =
            send_data_request_body(&mut harness, "meta-1", body.as_object().unwrap().clone()).await;
        assert_eq!(response["type"], "data_response", "{response}");
        assert_eq!(response["operation"], "read_session_tree_meta");
        let tree = &response["tree"];
        assert_eq!(tree["leafId"], "a1");
        assert_eq!(tree["leafState"], "known");
        assert_eq!(tree["truncated"], false);
        let ids: Vec<&str> = tree["entries"]
            .as_array()
            .unwrap()
            .iter()
            .map(|entry| entry["id"].as_str().unwrap())
            .collect();
        assert_eq!(ids, vec!["tree-meta-op", "u1", "a1"]);
        assert_eq!(tree["entries"][1]["message"]["content"], "first line");
        assert_eq!(tree["entries"][2]["message"]["stopReason"], "error");

        // Old plain contract unchanged for Task Debugger.
        let legacy = json!({
            "operation": "read_session_tree",
            "workspaceId": harness.workspace_id,
            "sessionId": "tree-meta-op",
        });
        let response = send_data_request_body(
            &mut harness,
            "meta-legacy",
            legacy.as_object().unwrap().clone(),
        )
        .await;
        assert_eq!(response["operation"], "read_session_tree", "{response}");
        assert!(response["tree"].get("truncated").is_none());
        assert!(response["tree"]["entries"][1]["message"]["content"].is_array());

        // A confirmed file hint naming another session is an explicit error.
        let foreign = bucket_dir.join("2026-01-01T00-00-00-000Z_other.jsonl");
        fs::write(
            &foreign,
            format!("{{\"type\":\"session\",\"id\":\"other\",\"cwd\":{cwd}}}\n"),
        )
        .unwrap();
        let mismatch = json!({
            "operation": "read_session_tree_meta",
            "workspaceId": harness.workspace_id,
            "sessionId": "tree-meta-op",
            "sessionFile": foreign.to_string_lossy(),
        });
        let response = send_data_request_body(
            &mut harness,
            "meta-mismatch",
            mismatch.as_object().unwrap().clone(),
        )
        .await;
        assert_eq!(
            response["error"]["code"], "session_file_mismatch",
            "{response}"
        );

        // The navigation projection uses the same identity lock, but can
        // continue past the response budget without dropping active turns.
        let turns = (2..=9)
            .map(|i| {
                json!({
                    "type": "message", "id": format!("u{i}"),
                    "parentId": if i == 2 { "a1".to_string() } else { format!("u{}", i - 1) },
                    "message": { "role": "user", "content": "p".repeat(150) },
                })
                .to_string()
            })
            .collect::<Vec<_>>()
            .join("\n");
        let previous = fs::read_to_string(&path).unwrap();
        fs::write(&path, format!("{previous}{turns}\n")).unwrap();
        let mut args = json!({
            "operation": "read_session_navigation",
            "workspaceId": harness.workspace_id,
            "sessionId": "tree-meta-op",
            "sessionFile": path.to_string_lossy(),
            "maxBytes": 768,
        });
        let mut ids = Vec::new();
        for i in 0..10 {
            let response = send_data_request_body(
                &mut harness,
                &format!("nav-{i}"),
                args.as_object().unwrap().clone(),
            )
            .await;
            assert_eq!(response["type"], "data_response", "{response}");
            assert!(response.to_string().len() <= 768);
            let projection = &response["tree"];
            assert!(projection["damage"].is_null());
            ids.extend(
                projection["turns"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .map(|turn| turn["entryId"].as_str().unwrap().to_string()),
            );
            if projection["nextOffset"].is_null() {
                break;
            }
            args["offset"] = projection["nextOffset"].clone();
            args["version"] = projection["version"].clone();
        }
        assert!(args["offset"].as_u64().unwrap() > 0);
        assert_eq!(ids, (1..=9).map(|i| format!("u{i}")).collect::<Vec<_>>());
        fs::write(&path, format!("{previous}{turns}\n\n")).unwrap();
        let stale =
            send_data_request_body(&mut harness, "nav-stale", args.as_object().unwrap().clone())
                .await;
        assert_eq!(stale["error"]["code"], "session_file_changed", "{stale}");
        args["sessionFile"] = json!(foreign.to_string_lossy());
        let mismatch = send_data_request_body(
            &mut harness,
            "nav-mismatch",
            args.as_object().unwrap().clone(),
        )
        .await;
        assert_eq!(
            mismatch["error"]["code"], "session_file_mismatch",
            "{mismatch}"
        );

        let _ = harness.socket.close(None).await;
        host.stop();
        let _ = fs::remove_dir_all(temp);
    }

    #[tokio::test]
    async fn read_session_tree_meta_op_uses_live_leaf_anchor_and_rejects_mismatch() {
        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let meta_root = std::env::temp_dir().join(format!("picot-tree-meta-anchor-{nonce}"));
        let (host, mut harness, temp) =
            desktop_harness("tree-meta-anchor", Some(meta_root.join("sessions"))).await;
        let workspace = temp.join("workspace");
        let path = staged_page_session(
            &host,
            &harness.workspace_id,
            &workspace,
            "sess-tree-anchor",
            2,
            "--tree-meta-anchor-bucket--",
        );
        let target = RuntimeTarget::with_owner(
            harness.workspace_id.clone(),
            "sess-tree-anchor",
            "instance-tree-anchor",
            harness.owner_id.clone(),
            0,
        );
        let mut fake = host.state.runtimes.register_in_memory(target).unwrap();
        let send_marker = |marker: Value| {
            json!({
                "type": "extension_ui_request",
                "id": "leaf-marker",
                "method": "notify",
                "message": serde_json::to_string(&json!({ "__picotLeaf": marker })).unwrap(),
            })
        };
        fake.write_frame(send_marker(json!({
            "reason": "session_start",
            "leafId": "u1",
            "sessionFile": path.to_string_lossy(),
            "sessionId": "sess-tree-anchor"
        })))
        .await
        .unwrap();
        let mut ready = false;
        for _ in 0..40 {
            tokio::time::sleep(Duration::from_millis(25)).await;
            if host
                .state
                .runtimes
                .runtime_leaf_anchor("instance-tree-anchor")
                .is_some_and(|anchor| {
                    anchor.leaf == crate::native_pi_manager::RuntimeLeafState::Known("u1".into())
                })
            {
                ready = true;
                break;
            }
        }
        assert!(ready, "leaf anchor reported");
        let body = json!({
            "operation": "read_session_tree_meta",
            "workspaceId": harness.workspace_id,
            "sessionId": "sess-tree-anchor",
            "sessionFile": path.to_string_lossy(),
        });
        let response = send_data_request_body(
            &mut harness,
            "meta-anchor-1",
            body.as_object().unwrap().clone(),
        )
        .await;
        assert_eq!(response["type"], "data_response", "{response}");
        // Pi's live leaf (u1) wins over the file tail (a1).
        assert_eq!(response["tree"]["leafId"], "u1");
        assert_eq!(response["tree"]["leafState"], "known");

        // An anchor naming another file is not trusted: explicit leaf_unknown,
        // never a silent fallback to the disk tail.
        fake.write_frame(send_marker(json!({
            "reason": "session_start",
            "leafId": "a1",
            "sessionFile": "/tmp/picot-another-tree.jsonl",
            "sessionId": "sess-tree-anchor"
        })))
        .await
        .unwrap();
        let mut reset = false;
        for _ in 0..40 {
            tokio::time::sleep(Duration::from_millis(25)).await;
            if host
                .state
                .runtimes
                .runtime_leaf_anchor("instance-tree-anchor")
                .is_some_and(|anchor| {
                    anchor.session_file.as_deref()
                        == Some(std::path::Path::new("/tmp/picot-another-tree.jsonl"))
                })
            {
                reset = true;
                break;
            }
        }
        assert!(reset, "anchor file updated");
        let response = send_data_request_body(
            &mut harness,
            "meta-anchor-2",
            body.as_object().unwrap().clone(),
        )
        .await;
        assert_eq!(response["error"]["code"], "leaf_unknown", "{response}");

        let _ = harness.socket.close(None).await;
        host.stop();
        let _ = fs::remove_dir_all(meta_root);
        let _ = fs::remove_dir_all(temp);
    }

    fn paged_session_lines(
        workspace: &std::path::Path,
        session_id: &str,
        turns: usize,
    ) -> Vec<String> {
        let cwd = serde_json::to_string(&workspace.to_string_lossy()).unwrap();
        let mut lines = vec![format!(
            "{{\"type\":\"session\",\"id\":\"{session_id}\",\"cwd\":{cwd}}}"
        )];
        let mut parent: Option<String> = None;
        for index in 0..turns {
            let user = format!("u{index}");
            let answer = format!("a{index}");
            let parent_json = parent
                .as_ref()
                .map_or("null".to_string(), |p| format!("\"{p}\""));
            lines.push(format!(
                "{{\"type\":\"message\",\"id\":\"{user}\",\"parentId\":{parent_json},\"message\":{{\"role\":\"user\",\"content\":\"question {index}\"}}}}"
            ));
            lines.push(format!(
                "{{\"type\":\"message\",\"id\":\"{answer}\",\"parentId\":\"{user}\",\"message\":{{\"role\":\"assistant\",\"content\":\"answer {index}\"}}}}"
            ));
            parent = Some(answer);
        }
        lines
    }

    fn staged_page_session(
        host: &HostServer,
        workspace_id: &str,
        workspace: &std::path::Path,
        session_id: &str,
        turns: usize,
        bucket_name: &str,
    ) -> std::path::PathBuf {
        if host
            .state
            .data
            .session_bucket_for_workspace(workspace_id)
            .is_none()
        {
            host.state
                .data
                .record_pi_session_bucket(
                    workspace_id,
                    &format!("/pi/sessions/{bucket_name}/session.jsonl"),
                )
                .unwrap();
        }
        let bucket = host
            .state
            .data
            .session_bucket_for_workspace(workspace_id)
            .expect("bucket recorded");
        fs::create_dir_all(&bucket).unwrap();
        let path = bucket.join(format!("2026-01-01T00-00-00-000Z_{session_id}.jsonl"));
        fs::write(
            &path,
            paged_session_lines(workspace, session_id, turns).join("\n") + "\n",
        )
        .unwrap();
        path
    }

    async fn send_page_request(
        harness: &mut DesktopHarness,
        request_id: &str,
        mut body: Value,
    ) -> Value {
        let object = body.as_object_mut().expect("page body object");
        object.insert("operation".into(), json!("read_session_messages_page"));
        if !object.contains_key("workspaceId") {
            object.insert("workspaceId".into(), json!(harness.workspace_id));
        }
        send_data_request_body(harness, request_id, body.as_object().cloned().unwrap()).await
    }

    fn session_page_ids(response: &Value) -> Vec<String> {
        response["entries"]
            .as_array()
            .unwrap()
            .iter()
            .map(|entry| entry["id"].as_str().unwrap().to_string())
            .collect()
    }

    #[tokio::test]
    async fn read_session_messages_page_op_pages_mutates_and_budgets() {
        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let page_root = std::env::temp_dir().join(format!("picot-page-op-{nonce}"));
        let session_root = page_root.join("sessions");
        let (host, mut harness, temp) = desktop_harness("page-op", Some(session_root)).await;
        let workspace = temp.join("workspace");
        let path = staged_page_session(
            &host,
            &harness.workspace_id,
            &workspace,
            "sess-page",
            9,
            "--page-op-bucket--",
        );

        // Initial page clamps 99 -> 5 turns.
        let response = send_page_request(
            &mut harness,
            "page-1a",
            json!({ "sessionId": "sess-page", "maxTurns": 99 }),
        )
        .await;
        assert_eq!(response["type"], "data_response", "{response}");
        assert_eq!(response["operation"], "read_session_messages_page");
        assert_eq!(response["status"], "complete");
        assert_eq!(response["turns"].as_array().unwrap().len(), 5);
        assert_eq!(
            session_page_ids(&response),
            vec!["u4", "a4", "u5", "a5", "u6", "a6", "u7", "a7", "u8", "a8"]
        );
        assert_eq!(response["hasMore"], true);
        assert_eq!(response["omitted"], false);
        assert_eq!(response["branch"]["leafState"], "known");
        assert_eq!(response["branch"]["leafId"], "a8");
        let token = response["before"].as_str().expect("cursor").to_string();
        assert_eq!(token.len(), 64);

        // Exact host-envelope budget: the same page fits when maxBytes equals
        // the serialized frame length (request id lengths kept equal).
        let frame_len = serde_json::to_string(&response).unwrap().len();
        let fitted = send_page_request(
            &mut harness,
            "page-1b",
            json!({ "sessionId": "sess-page", "maxTurns": 99, "maxBytes": frame_len }),
        )
        .await;
        assert_eq!(fitted["type"], "data_response", "{fitted}");
        assert_eq!(fitted["turns"].as_array().unwrap().len(), 5);
        assert!(serde_json::to_string(&fitted).unwrap().len() <= frame_len);
        let tiny = send_page_request(
            &mut harness,
            "page-1c",
            json!({ "sessionId": "sess-page", "maxTurns": 1, "maxBytes": 1 }),
        )
        .await;
        assert_eq!(tiny["error"]["code"], "budget_too_small", "{tiny}");
        let zero = send_page_request(
            &mut harness,
            "page-1d",
            json!({ "sessionId": "sess-page", "maxTurns": 0 }),
        )
        .await;
        assert_eq!(zero["error"]["code"], "invalid_page_request", "{zero}");

        // Older page clamps to 2 turns.
        let older = send_page_request(
            &mut harness,
            "page-2a",
            json!({ "sessionId": "sess-page", "maxTurns": 99, "before": token }),
        )
        .await;
        assert_eq!(older["type"], "data_response", "{older}");
        assert_eq!(older["turns"].as_array().unwrap().len(), 2);
        assert_eq!(session_page_ids(&older), vec!["u2", "a2", "u3", "a3"]);
        assert_eq!(older["hasMore"], true);
        let token2 = older["before"].as_str().expect("next cursor").to_string();

        // Replay is rejected and never re-serves the page.
        let replay = send_page_request(
            &mut harness,
            "page-2b",
            json!({ "sessionId": "sess-page", "before": token }),
        )
        .await;
        assert_eq!(replay["error"]["code"], "invalid_cursor", "{replay}");

        // Append invalidates the outstanding cursor explicitly.
        {
            use std::io::Write as _;
            let mut file = fs::OpenOptions::new().append(true).open(&path).unwrap();
            writeln!(
                file,
                "{{\"type\":\"message\",\"id\":\"late\",\"parentId\":\"a3\",\"message\":{{\"role\":\"assistant\",\"content\":\"late\"}}}}"
            )
            .unwrap();
        }
        let stale = send_page_request(
            &mut harness,
            "page-3a",
            json!({ "sessionId": "sess-page", "before": token2 }),
        )
        .await;
        assert_eq!(stale["error"]["code"], "cursor_file_changed", "{stale}");

        // Wrong workspace is rejected at admission.
        let wrong_ws = send_page_request(
            &mut harness,
            "page-3b",
            json!({ "workspaceId": "not-this-workspace", "sessionId": "sess-page" }),
        )
        .await;
        assert_eq!(
            wrong_ws["error"]["code"], "unauthorized_target",
            "{wrong_ws}"
        );

        let _ = harness.socket.close(None).await;
        host.stop();
        let _ = fs::remove_dir_all(page_root);
        let _ = fs::remove_dir_all(temp);
    }

    #[tokio::test]
    async fn read_session_messages_page_op_validates_modes_hint_and_locate() {
        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let page_root = std::env::temp_dir().join(format!("picot-page-mode-{nonce}"));
        let session_root = page_root.join("sessions");
        let (host, mut harness, temp) = desktop_harness("page-mode", Some(session_root)).await;
        let workspace = temp.join("workspace");
        let path = staged_page_session(
            &host,
            &harness.workspace_id,
            &workspace,
            "sess-mode",
            3,
            "--page-mode-bucket--",
        );

        // before and sessionFile are mutually exclusive; so are before and entryId.
        let both = send_page_request(
            &mut harness,
            "mode-1a",
            json!({
                "sessionId": "sess-mode",
                "before": "0".repeat(64),
                "sessionFile": path.to_string_lossy()
            }),
        )
        .await;
        assert_eq!(both["error"]["code"], "invalid_page_request", "{both}");
        let before_locate = send_page_request(
            &mut harness,
            "mode-1b",
            json!({
                "sessionId": "sess-mode",
                "before": "0".repeat(64),
                "entryId": "u0"
            }),
        )
        .await;
        assert_eq!(
            before_locate["error"]["code"], "invalid_page_request",
            "{before_locate}"
        );
        let both_directions = send_page_request(
            &mut harness,
            "mode-1c",
            json!({
                "sessionId": "sess-mode",
                "before": "0".repeat(64),
                "after": "0".repeat(64)
            }),
        )
        .await;
        assert_eq!(
            both_directions["error"]["code"], "invalid_page_request",
            "{both_directions}"
        );
        let after_file = send_page_request(
            &mut harness,
            "mode-1d",
            json!({
                "sessionId": "sess-mode",
                "after": "0".repeat(64),
                "sessionFile": path.to_string_lossy()
            }),
        )
        .await;
        assert_eq!(
            after_file["error"]["code"], "invalid_page_request",
            "{after_file}"
        );
        let after_entry = send_page_request(
            &mut harness,
            "mode-1e",
            json!({
                "sessionId": "sess-mode",
                "after": "0".repeat(64),
                "entryId": "u0"
            }),
        )
        .await;
        assert_eq!(
            after_entry["error"]["code"], "invalid_page_request",
            "{after_entry}"
        );
        let empty_after = send_page_request(
            &mut harness,
            "mode-1f",
            json!({ "sessionId": "sess-mode", "after": "" }),
        )
        .await;
        assert_eq!(
            empty_after["error"]["code"], "invalid_page_request",
            "{empty_after}"
        );

        // A verified hint pins that file and serves the page.
        let hinted = send_page_request(
            &mut harness,
            "mode-2a",
            json!({
                "sessionId": "sess-mode",
                "sessionFile": path.to_string_lossy(),
                "maxTurns": 1
            }),
        )
        .await;
        assert_eq!(hinted["type"], "data_response", "{hinted}");
        assert_eq!(session_page_ids(&hinted), vec!["u2", "a2"]);

        // A same-id header naming another cwd is rejected, never silently
        // replaced by the bucket lookup.
        let elsewhere = temp.join("elsewhere");
        fs::create_dir_all(&elsewhere).unwrap();
        let foreign = fs::canonicalize(&path)
            .unwrap()
            .parent()
            .unwrap()
            .join("foreign-cwd.jsonl");
        let foreign_cwd = serde_json::to_string(&elsewhere.to_string_lossy()).unwrap();
        fs::write(
            &foreign,
            format!("{{\"type\":\"session\",\"id\":\"sess-mode\",\"cwd\":{foreign_cwd}}}\n"),
        )
        .unwrap();
        let mismatch = send_page_request(
            &mut harness,
            "mode-2b",
            json!({ "sessionId": "sess-mode", "sessionFile": foreign.to_string_lossy() }),
        )
        .await;
        assert_eq!(
            mismatch["error"]["code"], "session_file_mismatch",
            "{mismatch}"
        );

        // Locate serves the page containing an active entry; absent entries are explicit.
        let located = send_page_request(
            &mut harness,
            "mode-3a",
            json!({ "sessionId": "sess-mode", "entryId": "u0" }),
        )
        .await;
        assert_eq!(located["type"], "data_response", "{located}");
        assert!(session_page_ids(&located).contains(&"u0".to_string()));
        let ghost = send_page_request(
            &mut harness,
            "mode-3b",
            json!({ "sessionId": "sess-mode", "entryId": "ghost" }),
        )
        .await;
        assert_eq!(ghost["error"]["code"], "entry_not_found", "{ghost}");

        let _ = harness.socket.close(None).await;
        host.stop();
        let _ = fs::remove_dir_all(page_root);
        let _ = fs::remove_dir_all(temp);
    }

    #[tokio::test]
    async fn read_session_messages_page_op_after_cursor_bi_pages() {
        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let page_root = std::env::temp_dir().join(format!("picot-page-bi-{nonce}"));
        let session_root = page_root.join("sessions");
        let (host, mut harness, temp) = desktop_harness("page-bi", Some(session_root)).await;
        let workspace = temp.join("workspace");
        staged_page_session(
            &host,
            &harness.workspace_id,
            &workspace,
            "sess-bi",
            12,
            "--page-bi-bucket--",
        );

        let located = send_page_request(
            &mut harness,
            "bi-1",
            json!({ "sessionId": "sess-bi", "entryId": "u2" }),
        )
        .await;
        assert_eq!(located["type"], "data_response", "{located}");
        assert_eq!(
            session_page_ids(&located),
            vec!["u2", "a2", "u3", "a3", "u4", "a4", "u5", "a5", "u6", "a6"]
        );
        assert_eq!(located["hasMore"], true);
        assert_eq!(located["hasNewer"], true);
        let mut after = located["after"].as_str().expect("after cursor").to_string();
        assert_eq!(after.len(), 64);

        let mut expected_chunks = vec![
            vec!["u7", "a7", "u8", "a8"],
            vec!["u9", "a9", "u10", "a10"],
            vec!["u11", "a11"],
        ];
        let mut final_before = None;
        for (index, expected) in expected_chunks.drain(..).enumerate() {
            let newer = send_page_request(
                &mut harness,
                &format!("bi-{}", index + 2),
                json!({ "sessionId": "sess-bi", "after": after, "maxTurns": 99 }),
            )
            .await;
            assert_eq!(newer["type"], "data_response", "{newer}");
            assert_eq!(session_page_ids(&newer), expected);
            assert_eq!(newer["hasMore"], true);
            let is_last = index == 2;
            assert_eq!(newer["hasNewer"], !is_last);
            if is_last {
                assert!(newer["after"].is_null());
                final_before = newer["before"].as_str().map(str::to_string);
            } else {
                after = newer["after"]
                    .as_str()
                    .expect("next after cursor")
                    .to_string();
            }
        }
        // The sibling older cursor from the combined window still reaches root.
        let before = final_before.expect("older cursor");
        let older = send_page_request(
            &mut harness,
            "bi-older",
            json!({ "sessionId": "sess-bi", "before": before, "maxTurns": 99 }),
        )
        .await;
        assert_eq!(older["type"], "data_response", "{older}");
        assert_eq!(session_page_ids(&older), vec!["u0", "a0", "u1", "a1"]);
        assert_eq!(older["hasMore"], false);
        assert_eq!(older["hasNewer"], false);
        assert!(older["before"].is_null());
        assert!(older["after"].is_null());

        let _ = harness.socket.close(None).await;
        host.stop();
        let _ = fs::remove_dir_all(page_root);
        let _ = fs::remove_dir_all(temp);
    }

    #[tokio::test]
    async fn read_session_messages_page_op_owner_switch_invalidates_cursor() {
        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let page_root = std::env::temp_dir().join(format!("picot-page-aba-{nonce}"));
        let session_root = page_root.join("sessions");
        let (host, mut harness, temp) = desktop_harness("page-aba", Some(session_root)).await;
        let workspace = temp.join("workspace");
        staged_page_session(
            &host,
            &harness.workspace_id,
            &workspace,
            "sess-aba",
            3,
            "--page-aba-bucket--",
        );
        let response = send_page_request(
            &mut harness,
            "aba-1",
            json!({ "sessionId": "sess-aba", "maxTurns": 1 }),
        )
        .await;
        assert_eq!(response["type"], "data_response", "{response}");
        let token = response["before"].as_str().unwrap().to_string();

        // Owner switches A -> B -> A; the workspace matches again but the
        // generation is new, so the old cursor is dead.
        let registry = host.owner_registry_for_tests().expect("registry");
        let owner = OwnerId::from_string(harness.owner_id.clone());
        let origin_b = format!("{}/workspaces/elsewhere/sessions/s1", host.origin());
        let (generation_b, _permit_b) = registry
            .prepare_navigation_with_permit(
                &owner,
                1,
                temp.join("elsewhere"),
                origin_b.clone(),
                Duration::from_secs(30),
            )
            .expect("prepare B");
        registry
            .commit_workspace_transition_with_workspace(
                &owner,
                generation_b,
                origin_b,
                Some("elsewhere".to_string()),
                crate::window_owner::TemporaryKind::DefaultStartup,
            )
            .expect("commit B");
        let origin_a = format!(
            "{}/workspaces/{}/sessions/sess-aba",
            host.origin(),
            harness.workspace_id
        );
        let (generation_a2, _permit_a) = registry
            .prepare_navigation_with_permit(
                &owner,
                1,
                workspace.clone(),
                origin_a.clone(),
                Duration::from_secs(30),
            )
            .expect("prepare A");
        registry
            .commit_workspace_transition_with_workspace(
                &owner,
                generation_a2,
                origin_a,
                Some(harness.workspace_id.clone()),
                crate::window_owner::TemporaryKind::DefaultStartup,
            )
            .expect("commit A");

        let stale = send_page_request(
            &mut harness,
            "aba-2",
            json!({ "sessionId": "sess-aba", "before": token }),
        )
        .await;
        assert_eq!(stale["error"]["code"], "invalid_cursor", "{stale}");

        let _ = harness.socket.close(None).await;
        host.stop();
        let _ = fs::remove_dir_all(page_root);
        let _ = fs::remove_dir_all(temp);
    }

    async fn data_request_frame(
        socket: &mut tokio_tungstenite::WebSocketStream<
            tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>,
        >,
        request_id: &str,
        body: Value,
    ) -> Value {
        use tokio_tungstenite::tungstenite::Message;
        let mut frame = body.as_object().cloned().unwrap_or_default();
        frame.insert("type".into(), json!("data_request"));
        frame.insert("protocolVersion".into(), json!(2));
        frame.insert("requestId".into(), json!(request_id));
        socket
            .send(Message::Text(Value::Object(frame).to_string()))
            .await
            .unwrap();
        await_response_for(socket, request_id).await
    }

    async fn await_response_for(
        socket: &mut tokio_tungstenite::WebSocketStream<
            tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>,
        >,
        request_id: &str,
    ) -> Value {
        loop {
            let frame = ws_next(socket).await;
            if frame["requestId"] == request_id {
                return frame;
            }
        }
    }

    #[tokio::test]
    async fn read_session_messages_page_op_binds_device_view_and_revocation() {
        use tokio_tungstenite::tungstenite::Message;
        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let temp = std::env::temp_dir().join(format!("picot-page-device-{nonce}"));
        let public = temp.join("public");
        fs::create_dir_all(&public).unwrap();
        fs::create_dir_all(temp.join("ws")).unwrap();
        fs::write(public.join("index.html"), "Picot").unwrap();
        let workspace_root = temp.join("ws").canonicalize().unwrap();
        let metadata = Arc::new(Mutex::new(
            MetadataStore::open(&temp.join("picot.sqlite3")).unwrap(),
        ));
        let (row, _) = metadata
            .lock()
            .unwrap()
            .add_workspace(&workspace_root)
            .unwrap();
        let workspace_id = row.workspace_id;
        let auth = Arc::new(Mutex::new(RemoteAuth::new(Arc::clone(&metadata))));
        let registry = Arc::new(crate::window_owner::WindowOwnerRegistry::default());
        let host = HostServer::start_with_session_root(
            public,
            NativePiManager::new(8),
            Arc::clone(&auth),
            Arc::clone(&metadata),
            Some(temp.join("sessions")),
        )
        .await
        .unwrap();
        let (owner, _capability) = registry
            .create_owner_with_workspace(
                "device-pairing-window".into(),
                workspace_root.clone(),
                0,
                "http://127.0.0.1:1".into(),
                Some(workspace_id.clone()),
                crate::window_owner::TemporaryKind::DefaultStartup,
            )
            .unwrap();
        host.set_owner_registry(registry);
        staged_page_session(
            &host,
            &workspace_id,
            &workspace_root,
            "sess-dev",
            2,
            "--page-dev-bucket--",
        );
        let pairing = auth.lock().unwrap().create_pairing(1, Some(owner.as_str()));
        let device_token = auth
            .lock()
            .unwrap()
            .exchange(&pairing.token, "device-1", 2)
            .unwrap();
        let (mut socket, _) = tokio_tungstenite::connect_async(
            // nosemgrep: javascript.lang.security.detect-insecure-websocket.detect-insecure-websocket -- test connects only to HostServer's loopback origin
            host.origin().replacen("http://", "ws://", 1) + "/v2/ws",
        )
        .await
        .unwrap();
        socket
            .send(Message::Text(
                json!({
                    "type": "hello", "protocolVersion": 2, "clientType": "remote",
                    "clientId": "device-client", "deviceToken": device_token
                })
                .to_string(),
            ))
            .await
            .unwrap();
        let ack: Value =
            serde_json::from_str(socket.next().await.unwrap().unwrap().to_text().unwrap()).unwrap();
        assert_eq!(ack["type"], "hello_ack", "{ack}");
        let initial = data_request_frame(
            &mut socket,
            "dev-1",
            json!({
                "operation": "read_session_messages_page",
                "workspaceId": workspace_id,
                "sessionId": "sess-dev",
                "maxTurns": 1
            }),
        )
        .await;
        assert_eq!(initial["type"], "data_response", "{initial}");
        let token = initial["before"].as_str().expect("cursor").to_string();
        let original_view = auth
            .lock()
            .unwrap()
            .device_view("device-1")
            .unwrap()
            .expect("seeded view");

        // A device view generation change invalidates the outstanding cursor.
        auth.lock()
            .unwrap()
            .store_device_view(
                "device-1",
                &crate::remote_auth::DeviceView {
                    workspace_id: workspace_id.clone(),
                    session_id: None,
                    generation: original_view.generation + 1,
                },
            )
            .unwrap();
        let stale = data_request_frame(
            &mut socket,
            "dev-2",
            json!({
                "operation": "read_session_messages_page",
                "workspaceId": workspace_id,
                "sessionId": "sess-dev",
                "before": token
            }),
        )
        .await;
        assert_eq!(stale["error"]["code"], "invalid_cursor", "{stale}");

        // A device view for another workspace rejects pagination (plan A).
        auth.lock()
            .unwrap()
            .store_device_view(
                "device-1",
                &crate::remote_auth::DeviceView {
                    workspace_id: "other-workspace".into(),
                    session_id: None,
                    generation: original_view.generation,
                },
            )
            .unwrap();
        let wrong_workspace = data_request_frame(
            &mut socket,
            "dev-3",
            json!({
                "operation": "read_session_messages_page",
                "workspaceId": workspace_id,
                "sessionId": "sess-dev"
            }),
        )
        .await;
        assert_eq!(
            wrong_workspace["error"]["code"], "unauthorized_target",
            "{wrong_workspace}"
        );
        auth.lock()
            .unwrap()
            .store_device_view("device-1", &original_view)
            .unwrap();

        // Revocation while parked behind the page permit is re-checked
        // before the blocking read starts.
        let hold_a = host
            .state
            .session_page_permits
            .clone()
            .acquire_owned()
            .await
            .unwrap();
        let hold_b = host
            .state
            .session_page_permits
            .clone()
            .acquire_owned()
            .await
            .unwrap();
        socket
            .send(Message::Text(
                json!({
                    "type": "data_request", "protocolVersion": 2, "requestId": "dev-4",
                    "operation": "read_session_messages_page",
                    "workspaceId": workspace_id, "sessionId": "sess-dev"
                })
                .to_string(),
            ))
            .await
            .unwrap();
        tokio::time::sleep(Duration::from_millis(100)).await;
        auth.lock().unwrap().revoke("device-1").unwrap();
        drop(hold_a);
        drop(hold_b);
        let revoked = await_response_for(&mut socket, "dev-4").await;
        assert_eq!(revoked["error"]["code"], "unauthorized_target", "{revoked}");
        assert_eq!(host.state.session_page_permits.available_permits(), 2);

        let _ = socket.close(None).await;
        host.stop();
        remove_temp_dir(&temp);
    }

    #[tokio::test]
    async fn read_session_messages_page_op_permit_limit_switch_and_close() {
        use tokio_tungstenite::tungstenite::Message;
        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let page_root = std::env::temp_dir().join(format!("picot-page-permit-{nonce}"));
        let session_root = page_root.join("sessions");
        let (host, mut harness, temp) = desktop_harness("page-permit", Some(session_root)).await;
        let workspace = temp.join("workspace");
        staged_page_session(
            &host,
            &harness.workspace_id,
            &workspace,
            "sess-permit",
            2,
            "--page-permit-bucket--",
        );

        // Both permits held: the request waits, then runs once one frees.
        let hold_a = host
            .state
            .session_page_permits
            .clone()
            .acquire_owned()
            .await
            .unwrap();
        let hold_b = host
            .state
            .session_page_permits
            .clone()
            .acquire_owned()
            .await
            .unwrap();
        harness
            .socket
            .send(Message::Text(
                json!({
                    "type": "data_request", "protocolVersion": 2, "requestId": "permit-1",
                    "operation": "read_session_messages_page",
                    "workspaceId": harness.workspace_id,
                    "sessionId": "sess-permit"
                })
                .to_string(),
            ))
            .await
            .unwrap();
        tokio::time::sleep(Duration::from_millis(100)).await;
        assert!(
            tokio::time::timeout(Duration::from_millis(100), harness.socket.next())
                .await
                .is_err(),
            "page read must wait while permits are exhausted"
        );
        drop(hold_a);
        let reply = await_response_for(&mut harness.socket, "permit-1").await;
        assert_eq!(reply["type"], "data_response", "{reply}");
        assert_eq!(host.state.session_page_permits.available_permits(), 1);
        drop(hold_b);
        assert_eq!(host.state.session_page_permits.available_permits(), 2);

        // A workspace switch while queued is detected after the permit lands.
        let hold_a = host
            .state
            .session_page_permits
            .clone()
            .acquire_owned()
            .await
            .unwrap();
        let hold_b = host
            .state
            .session_page_permits
            .clone()
            .acquire_owned()
            .await
            .unwrap();
        harness
            .socket
            .send(Message::Text(
                json!({
                    "type": "data_request", "protocolVersion": 2, "requestId": "permit-2",
                    "operation": "read_session_messages_page",
                    "workspaceId": harness.workspace_id,
                    "sessionId": "sess-permit"
                })
                .to_string(),
            ))
            .await
            .unwrap();
        tokio::time::sleep(Duration::from_millis(100)).await;
        let registry = host.owner_registry_for_tests().expect("registry");
        let owner = OwnerId::from_string(harness.owner_id.clone());
        let origin_b = format!("{}/workspaces/elsewhere/sessions/s1", host.origin());
        let (generation_b, _permit) = registry
            .prepare_navigation_with_permit(
                &owner,
                1,
                temp.join("elsewhere"),
                origin_b.clone(),
                Duration::from_secs(30),
            )
            .expect("prepare switch");
        registry
            .commit_workspace_transition_with_workspace(
                &owner,
                generation_b,
                origin_b,
                Some("elsewhere".to_string()),
                crate::window_owner::TemporaryKind::DefaultStartup,
            )
            .expect("commit switch");
        drop(hold_a);
        drop(hold_b);
        let switched = await_response_for(&mut harness.socket, "permit-2").await;
        assert_eq!(
            switched["error"]["code"], "unauthorized_target",
            "{switched}"
        );
        assert_eq!(host.state.session_page_permits.available_permits(), 2);

        let _ = harness.socket.close(None).await;
        host.stop();
        let _ = fs::remove_dir_all(page_root);
        remove_temp_dir(&temp);

        // Socket close while queued releases the wait without consuming a
        // permit, and the cancelled request never gets a reply.
        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let close_root = std::env::temp_dir().join(format!("picot-page-close-{nonce}"));
        let (close_host, mut close_harness, close_temp) =
            desktop_harness("page-close", Some(close_root.join("sessions"))).await;
        staged_page_session(
            &close_host,
            &close_harness.workspace_id,
            &close_temp.join("workspace"),
            "sess-close",
            2,
            "--page-close-bucket--",
        );
        let hold_a = close_host
            .state
            .session_page_permits
            .clone()
            .acquire_owned()
            .await
            .unwrap();
        let hold_b = close_host
            .state
            .session_page_permits
            .clone()
            .acquire_owned()
            .await
            .unwrap();
        close_harness
            .socket
            .send(Message::Text(
                json!({
                    "type": "data_request", "protocolVersion": 2, "requestId": "close-1",
                    "operation": "read_session_messages_page",
                    "workspaceId": close_harness.workspace_id,
                    "sessionId": "sess-close"
                })
                .to_string(),
            ))
            .await
            .unwrap();
        tokio::time::sleep(Duration::from_millis(100)).await;
        let _ = close_harness.socket.close(None).await;
        // The queued task must exit on connection cancel before the permits
        // are released: otherwise the writer/session teardown would still be
        // waiting on its outgoing sender and the client would stay registered.
        let mut disconnected = false;
        for _ in 0..20 {
            tokio::time::sleep(Duration::from_millis(50)).await;
            if close_host
                .state
                .router
                .lock()
                .map(|router| router.client_context("page-close-client").is_none())
                .unwrap_or(false)
            {
                disconnected = true;
                break;
            }
        }
        assert!(
            disconnected,
            "queued page request must cancel on socket close"
        );
        drop(hold_a);
        drop(hold_b);
        tokio::time::sleep(Duration::from_millis(100)).await;
        assert_eq!(close_host.state.session_page_permits.available_permits(), 2);
        close_host.stop();
        let _ = fs::remove_dir_all(close_root);
        remove_temp_dir(&close_temp);
    }

    #[tokio::test]
    async fn read_session_messages_page_op_mirror_is_read_only_and_rechecked() {
        use tokio_tungstenite::tungstenite::Message;
        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let temp = std::env::temp_dir().join(format!("picot-page-mirror-{nonce}"));
        let public = temp.join("public");
        fs::create_dir_all(&public).unwrap();
        fs::create_dir_all(temp.join("ws")).unwrap();
        fs::write(public.join("index.html"), "Picot").unwrap();
        let workspace_root = temp.join("ws").canonicalize().unwrap();
        let metadata = Arc::new(Mutex::new(
            MetadataStore::open(&temp.join("picot.sqlite3")).unwrap(),
        ));
        let (row, _) = metadata
            .lock()
            .unwrap()
            .add_workspace(&workspace_root)
            .unwrap();
        let workspace_id = row.workspace_id;
        let auth = Arc::new(Mutex::new(RemoteAuth::new(Arc::clone(&metadata))));
        let runtimes = NativePiManager::new(8);
        let registry = Arc::new(crate::window_owner::WindowOwnerRegistry::default());
        let (owner_a, capability_a) = registry
            .create_owner_with_workspace(
                "mirror-window-a".into(),
                workspace_root.clone(),
                0,
                "http://127.0.0.1:1".into(),
                Some(workspace_id.clone()),
                crate::window_owner::TemporaryKind::DefaultStartup,
            )
            .unwrap();
        let (owner_b, capability_b) = registry
            .create_owner_with_workspace(
                "mirror-window-b".into(),
                workspace_root.clone(),
                0,
                "http://127.0.0.1:1".into(),
                Some(workspace_id.clone()),
                crate::window_owner::TemporaryKind::DefaultStartup,
            )
            .unwrap();
        let (_owner_c, capability_c) = registry
            .create_owner_with_workspace(
                "mirror-window-c".into(),
                workspace_root.clone(),
                0,
                "http://127.0.0.1:1".into(),
                Some(workspace_id.clone()),
                crate::window_owner::TemporaryKind::DefaultStartup,
            )
            .unwrap();
        let target = RuntimeTarget::with_owner(
            workspace_id.clone(),
            "session-mirror",
            "instance-mirror",
            owner_a.as_str(),
            0,
        );
        let _fake = runtimes.register_in_memory(target).unwrap();
        let host = HostServer::start_with_session_root(
            public,
            runtimes,
            auth,
            metadata,
            Some(temp.join("sessions")),
        )
        .await
        .unwrap();
        host.set_owner_registry(registry);
        staged_page_session(
            &host,
            &workspace_id,
            &workspace_root,
            "session-mirror",
            2,
            "--page-mirror-bucket--",
        );
        assert!(host.native_manager().take_over_runtime_owner(
            owner_a.as_str(),
            owner_b.as_str(),
            &workspace_id,
            "session-mirror",
            0,
        ));

        let ws_url = host.origin().replacen("http://", "ws://", 1) + "/v2/ws";
        let mut sockets = Vec::new();
        for (client_id, capability) in [
            ("mirror-a", capability_a.as_str()),
            ("mirror-b", capability_b.as_str()),
            ("mirror-c", capability_c.as_str()),
        ] {
            let (mut socket, _) = tokio_tungstenite::connect_async(&ws_url).await.unwrap();
            socket
                .send(Message::Text(
                    json!({
                        "type": "hello", "protocolVersion": 2, "clientType": "desktop",
                        "clientId": client_id, "desktopCapability": capability
                    })
                    .to_string(),
                ))
                .await
                .unwrap();
            let ack: Value =
                serde_json::from_str(socket.next().await.unwrap().unwrap().to_text().unwrap())
                    .unwrap();
            assert_eq!(ack["type"], "hello_ack", "{ack}");
            sockets.push(socket);
        }
        let (socket_a, rest) = sockets.split_first_mut().unwrap();
        let (socket_b, rest) = rest.split_first_mut().unwrap();
        let socket_c = &mut rest[0];
        let body = json!({
            "operation": "read_session_messages_page",
            "workspaceId": workspace_id,
            "sessionId": "session-mirror"
        });
        // Deposed A is admitted as a read-only mirror; live leaf is not
        // implemented yet, so the admitted read fails as leaf_unknown.
        let mirrored = data_request_frame(socket_a, "mirror-1", body.clone()).await;
        assert_eq!(mirrored["error"]["code"], "leaf_unknown", "{mirrored}");
        let owner_reply = data_request_frame(socket_b, "mirror-2", body.clone()).await;
        assert_eq!(
            owner_reply["error"]["code"], "leaf_unknown",
            "{owner_reply}"
        );
        // A fresh window with no runtime/mirror relationship is refused.
        let refused = data_request_frame(socket_c, "mirror-3", body).await;
        assert_eq!(refused["error"]["code"], "unauthorized_target", "{refused}");

        // Mirror identity is re-checked after the permit lands: reclaiming
        // the runtime changes A's identity and discards the parked read.
        let hold_a = host
            .state
            .session_page_permits
            .clone()
            .acquire_owned()
            .await
            .unwrap();
        let hold_b = host
            .state
            .session_page_permits
            .clone()
            .acquire_owned()
            .await
            .unwrap();
        socket_a
            .send(Message::Text(
                json!({
                    "type": "data_request", "protocolVersion": 2, "requestId": "mirror-4",
                    "operation": "read_session_messages_page",
                    "workspaceId": workspace_id, "sessionId": "session-mirror"
                })
                .to_string(),
            ))
            .await
            .unwrap();
        tokio::time::sleep(Duration::from_millis(100)).await;
        assert!(host.native_manager().take_over_runtime_owner(
            owner_b.as_str(),
            owner_a.as_str(),
            &workspace_id,
            "session-mirror",
            0,
        ));
        drop(hold_a);
        drop(hold_b);
        let rechecked = await_response_for(socket_a, "mirror-4").await;
        assert_eq!(
            rechecked["error"]["code"], "unauthorized_target",
            "{rechecked}"
        );
        assert_eq!(host.state.session_page_permits.available_permits(), 2);

        for socket in sockets.iter_mut() {
            let _ = socket.close(None).await;
        }
        host.stop();
        remove_temp_dir(&temp);
    }

    #[tokio::test]
    async fn read_session_messages_page_op_uses_reported_live_leaf_anchor() {
        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let page_root = std::env::temp_dir().join(format!("picot-page-anchor-{nonce}"));
        let (host, mut harness, temp) =
            desktop_harness("page-anchor", Some(page_root.join("sessions"))).await;
        let workspace = temp.join("workspace");
        let path = staged_page_session(
            &host,
            &harness.workspace_id,
            &workspace,
            "sess-anchor",
            4,
            "--page-anchor-bucket--",
        );
        let target = RuntimeTarget::with_owner(
            harness.workspace_id.clone(),
            "sess-anchor",
            "instance-anchor",
            harness.owner_id.clone(),
            0,
        );
        let mut fake = host.state.runtimes.register_in_memory(target).unwrap();
        let send_marker = |marker: Value| {
            json!({
                "type": "extension_ui_request",
                "id": "leaf-marker",
                "method": "notify",
                "message": serde_json::to_string(&json!({ "__picotLeaf": marker })).unwrap(),
            })
        };
        fake.write_frame(send_marker(json!({
            "reason": "session_start",
            "leafId": "a2",
            "sessionFile": path.to_string_lossy(),
            "sessionId": "sess-anchor"
        })))
        .await
        .unwrap();
        let mut ready = false;
        for _ in 0..40 {
            tokio::time::sleep(Duration::from_millis(25)).await;
            if host
                .state
                .runtimes
                .runtime_leaf_anchor("instance-anchor")
                .is_some_and(|anchor| {
                    anchor.leaf == crate::native_pi_manager::RuntimeLeafState::Known("a2".into())
                })
            {
                ready = true;
                break;
            }
        }
        assert!(ready, "leaf anchor reported");
        // Pi's authoritative leaf is a2 (not the disk tail a3).
        let initial = send_page_request(
            &mut harness,
            "anchor-1",
            json!({ "sessionId": "sess-anchor", "maxTurns": 1 }),
        )
        .await;
        assert_eq!(initial["type"], "data_response", "{initial}");
        assert_eq!(initial["branch"]["leafId"], "a2");
        assert_eq!(initial["branch"]["branchGeneration"], 0);
        assert_eq!(session_page_ids(&initial), vec!["u2", "a2"]);
        let token = initial["before"].as_str().unwrap().to_string();

        // session_tree advances the branch generation when the leaf switches.
        fake.write_frame(send_marker(json!({
            "reason": "session_tree",
            "leafId": "a3",
            "sessionFile": path.to_string_lossy(),
            "sessionId": "sess-anchor"
        })))
        .await
        .unwrap();
        let mut updated = false;
        for _ in 0..40 {
            tokio::time::sleep(Duration::from_millis(25)).await;
            if host
                .state
                .runtimes
                .runtime_leaf_anchor("instance-anchor")
                .is_some_and(|anchor| {
                    anchor.branch_generation == 1
                        && anchor.leaf
                            == crate::native_pi_manager::RuntimeLeafState::Known("a3".into())
                })
            {
                updated = true;
                break;
            }
        }
        assert!(updated, "session_tree anchor update");
        let stale = send_page_request(
            &mut harness,
            "anchor-2",
            json!({ "sessionId": "sess-anchor", "before": token }),
        )
        .await;
        assert_eq!(stale["error"]["code"], "invalid_cursor", "{stale}");
        let after = send_page_request(
            &mut harness,
            "anchor-3",
            json!({ "sessionId": "sess-anchor", "maxTurns": 1 }),
        )
        .await;
        assert_eq!(after["type"], "data_response", "{after}");
        assert_eq!(after["branch"]["leafId"], "a3");
        assert_eq!(after["branch"]["branchGeneration"], 1);
        assert_eq!(session_page_ids(&after), vec!["u3", "a3"]);

        // An anchor naming another file is not trusted for this opened file;
        // the host returns leaf_unknown instead of falling back to the disk tail.
        fake.write_frame(send_marker(json!({
            "reason": "session_start",
            "leafId": "a3",
            "sessionFile": "/tmp/picot-another-session.jsonl",
            "sessionId": "sess-anchor"
        })))
        .await
        .unwrap();
        let mut reset = false;
        for _ in 0..40 {
            tokio::time::sleep(Duration::from_millis(25)).await;
            if host
                .state
                .runtimes
                .runtime_leaf_anchor("instance-anchor")
                .is_some_and(|anchor| {
                    anchor.session_file.as_deref()
                        == Some(std::path::Path::new("/tmp/picot-another-session.jsonl"))
                })
            {
                reset = true;
                break;
            }
        }
        assert!(reset, "anchor file updated");
        let mismatched = send_page_request(
            &mut harness,
            "anchor-4",
            json!({ "sessionId": "sess-anchor" }),
        )
        .await;
        assert_eq!(mismatched["error"]["code"], "leaf_unknown", "{mismatched}");

        let _ = harness.socket.close(None).await;
        host.stop();
        let _ = fs::remove_dir_all(page_root);
        remove_temp_dir(&temp);
    }

    #[tokio::test]
    async fn runtime_snapshot_legacy_session_returns_messages_without_paging() {
        let (host, mut harness, temp) = desktop_harness("snap-meta", None).await;
        let target = RuntimeTarget::with_owner(
            harness.workspace_id.clone(),
            "session-snap",
            "instance-snap",
            harness.owner_id.clone(),
            0,
        );
        let mut fake = host
            .state
            .runtimes
            .register_in_memory(target.clone())
            .unwrap();
        let commands = Arc::new(Mutex::new(Vec::<String>::new()));
        let commands_for_task = Arc::clone(&commands);
        let runtime_task = tokio::spawn(async move {
            while let Some(request) = fake.read_request().await {
                let command = request
                    .get("type")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();
                commands_for_task.lock().unwrap().push(command.clone());
                let data = if command == "get_messages" {
                    json!({
                        "messages": [
                            { "role": "user", "content": "hello" },
                            { "role": "assistant", "content": [{ "type": "text", "text": "hi" }] }
                        ]
                    })
                } else {
                    json!({ "sessionId": "session-snap" })
                };
                fake.write_frame(json!({
                    "id": request["id"],
                    "type": "response",
                    "command": command,
                    "success": true,
                    "data": data,
                }))
                .await
                .unwrap();
            }
        });
        harness
            .socket
            .send(tokio_tungstenite::tungstenite::Message::Text(
                json!({
                    "type": "runtime_snapshot_request",
                    "requestId": "snap-meta-1",
                    "target": {
                        "workspaceId": harness.workspace_id,
                        "sessionId": "session-snap",
                        "instanceId": "instance-snap"
                    }
                })
                .to_string(),
            ))
            .await
            .unwrap();
        let response = await_response_for(&mut harness.socket, "snap-meta-1").await;
        assert_eq!(response["type"], "runtime_snapshot", "{response}");
        assert_eq!(response["historyMode"], "legacy", "{response}");
        assert!(response["sessionBytes"].is_null(), "{response}");
        let messages = response["state"]["messages"]
            .as_array()
            .expect("legacy snapshot carries messages");
        assert_eq!(messages.len(), 2, "{response}");
        assert_eq!(response["state"]["pi"]["sessionId"], "session-snap");
        assert_eq!(
            commands.lock().unwrap().as_slice(),
            ["get_state", "get_messages"],
            "legacy snapshot keeps the original full-message path"
        );
        runtime_task.abort();
        let _ = harness.socket.close(None).await;
        host.stop();
        remove_temp_dir(&temp);
    }

    #[tokio::test]
    async fn runtime_snapshot_paged_session_never_fetches_full_messages() {
        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let session_root =
            std::env::temp_dir().join(format!("picot-host-snap-paged-sessions-{nonce}"));
        let bucket = session_root.join("--snap--");
        fs::create_dir_all(&bucket).unwrap();
        let session_file = bucket.join("paged.jsonl");
        let file = fs::OpenOptions::new()
            .create(true)
            .write(true)
            .truncate(true)
            .open(&session_file)
            .unwrap();
        file.set_len(crate::host_data::SESSION_PAGING_THRESHOLD_BYTES + 1)
            .unwrap();
        drop(file);

        let (host, mut harness, temp) =
            desktop_harness("snap-paged", Some(session_root.clone())).await;
        let target = RuntimeTarget::with_owner(
            harness.workspace_id.clone(),
            "session-snap",
            "instance-snap",
            harness.owner_id.clone(),
            0,
        );
        let mut fake = host
            .state
            .runtimes
            .register_in_memory(target.clone())
            .unwrap();
        let commands = Arc::new(Mutex::new(Vec::<String>::new()));
        let commands_for_task = Arc::clone(&commands);
        let session_file_text = session_file.to_string_lossy().into_owned();
        let runtime_task = tokio::spawn(async move {
            while let Some(request) = fake.read_request().await {
                let command = request
                    .get("type")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();
                commands_for_task.lock().unwrap().push(command.clone());
                fake.write_frame(json!({
                    "id": request["id"],
                    "type": "response",
                    "command": command,
                    "success": true,
                    "data": { "sessionId": "session-snap", "sessionFile": session_file_text },
                }))
                .await
                .unwrap();
            }
        });
        harness
            .socket
            .send(tokio_tungstenite::tungstenite::Message::Text(
                json!({
                    "type": "runtime_snapshot_request",
                    "requestId": "snap-paged-1",
                    "target": {
                        "workspaceId": harness.workspace_id,
                        "sessionId": "session-snap",
                        "instanceId": "instance-snap"
                    }
                })
                .to_string(),
            ))
            .await
            .unwrap();
        let response = await_response_for(&mut harness.socket, "snap-paged-1").await;
        assert_eq!(response["type"], "runtime_snapshot", "{response}");
        assert_eq!(response["historyMode"], "paged", "{response}");
        assert_eq!(
            response["sessionBytes"],
            crate::host_data::SESSION_PAGING_THRESHOLD_BYTES + 1,
            "{response}"
        );
        assert!(
            response["state"].get("messages").is_none(),
            "paged snapshot must not carry a full transcript: {response}"
        );
        assert_eq!(response["state"]["pi"]["sessionId"], "session-snap");
        assert_eq!(
            commands.lock().unwrap().as_slice(),
            ["get_state"],
            "paged snapshot never requests get_messages"
        );
        runtime_task.abort();
        let _ = harness.socket.close(None).await;
        host.stop();
        remove_temp_dir(&temp);
        let _ = fs::remove_dir_all(&session_root);
    }

    /// `fork` replaces the runtime's active session in place, and Pi's fork
    /// response carries no sessionFile. The host must re-read get_state so the
    /// retained file (runtime_instance_summaries) follows the new session.
    #[tokio::test]
    async fn fork_refreshes_retained_session_file_from_get_state() {
        use tokio_tungstenite::tungstenite::Message;

        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let temp = std::env::temp_dir().join(format!("picot-host-fork-retained-{nonce}"));
        let public = temp.join("public");
        fs::create_dir_all(&public).unwrap();
        fs::write(public.join("index.html"), "Picot").unwrap();
        let sessions_root = temp.join("sessions");
        fs::create_dir_all(&sessions_root).unwrap();
        let forked_file = sessions_root.join("forked.jsonl");
        fs::write(
            &forked_file,
            "{\"type\":\"session\",\"version\":3,\"id\":\"session-forked\"}\n\
             {\"type\":\"message\",\"message\":{\"role\":\"user\",\"content\":\"hi\"}}\n",
        )
        .unwrap();
        let forked_file = forked_file.canonicalize().unwrap();

        let metadata = Arc::new(Mutex::new(
            MetadataStore::open(&temp.join("picot.sqlite3")).unwrap(),
        ));
        let auth = Arc::new(Mutex::new(RemoteAuth::new(Arc::clone(&metadata))));
        let runtimes = NativePiManager::new(8);
        let registry = Arc::new(crate::window_owner::WindowOwnerRegistry::default());
        let (owner, capability) = registry
            .create_owner_with_workspace(
                "owner".into(),
                temp.clone(),
                0,
                "http://127.0.0.1:1".into(),
                Some("workspace-fork".into()),
                crate::window_owner::TemporaryKind::DefaultStartup,
            )
            .unwrap();
        let target = RuntimeTarget::with_owner(
            "workspace-fork",
            "session-fork",
            "instance-fork",
            owner.as_str(),
            0,
        );
        let mut fake = runtimes.register_in_memory(target.clone()).unwrap();
        let host = HostServer::start_with_session_root(
            public,
            runtimes,
            auth,
            metadata,
            Some(sessions_root.clone()),
        )
        .await
        .unwrap();
        host.set_owner_registry(registry);
        // nosemgrep: javascript.lang.security.detect-insecure-websocket.detect-insecure-websocket -- test connects only to HostServer's loopback origin
        let ws_url = host.origin().replace("http://", "ws://") + "/v2/ws";
        let (mut socket, _) = tokio_tungstenite::connect_async(ws_url).await.unwrap();
        socket
            .send(Message::Text(
                json!({
                    "type": "hello", "protocolVersion": 2, "clientType": "desktop",
                    "clientId": "fork-client", "desktopCapability": capability
                })
                .to_string(),
            ))
            .await
            .unwrap();
        socket.next().await.unwrap().unwrap();
        socket
            .send(Message::Text(
                json!({
                    "type": "runtime_subscribe", "requestId": "sub", "target": target
                })
                .to_string(),
            ))
            .await
            .unwrap();
        socket.next().await.unwrap().unwrap();

        socket
            .send(Message::Text(
                json!({
                    "type": "runtime_request", "requestId": "fork-1",
                    "idempotencyKey": "fork-key",
                    "target": {
                        "workspaceId": "workspace-fork",
                        "sessionId": "session-fork",
                        "instanceId": "instance-fork"
                    },
                    "command": { "type": "fork", "entryId": "entry-1" }
                })
                .to_string(),
            ))
            .await
            .unwrap();

        // Pi's fork reply: success, and (per the RPC contract) no sessionFile.
        let fork_request = fake.read_request().await.expect("fork dispatched");
        assert_eq!(fork_request["type"], "fork");
        let fork_id = fork_request["id"].as_str().unwrap().to_owned();
        fake.write_frame(json!({
            "id": fork_id,
            "type": "response",
            "command": "fork",
            "success": true,
            "data": { "text": "entry text", "cancelled": false }
        }))
        .await
        .unwrap();

        // The host must now probe get_state for the new active session file.
        let probe = tokio::time::timeout(Duration::from_secs(5), fake.read_request())
            .await
            .expect("get_state probe within 5s")
            .expect("get_state probe");
        assert_eq!(probe["type"], "get_state", "{probe}");
        let probe_id = probe["id"].as_str().unwrap().to_owned();
        fake.write_frame(json!({
            "id": probe_id,
            "type": "response",
            "command": "get_state",
            "success": true,
            "data": {
                "sessionFile": forked_file.to_string_lossy(),
                "sessionId": "session-forked",
                "isStreaming": false
            }
        }))
        .await
        .unwrap();

        // Drain the fork response on the socket.
        tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                let frame = socket.next().await.unwrap().unwrap();
                let parsed: Value = serde_json::from_str(frame.to_text().unwrap()).unwrap();
                if parsed["requestId"] == "fork-1" {
                    return parsed;
                }
            }
        })
        .await
        .unwrap();

        assert_eq!(
            host.native_manager().session_file_for(&target),
            Some(forked_file.clone())
        );

        let _ = socket.close(None).await;
        host.stop();
        let _ = fs::remove_dir_all(temp);
    }

    /// `fork`/`switch_session`/`new_session` all replace the active session in
    /// place. Only a freshly Accepted send earns the follow-up `get_state`
    /// probe; a `DuplicatePending`/`DuplicateCompleted` replay must not.
    #[test]
    fn retained_session_refresh_requires_a_freshly_accepted_session_replacer() {
        use crate::operation_registry::OperationAcceptance::{
            Accepted, DuplicateCompleted, DuplicatePending,
        };
        for command in ["fork", "clone", "switch_session", "new_session"] {
            assert!(
                retained_session_refresh_required(Some(command), Accepted),
                "{command} accepted refreshes"
            );
            assert!(
                !retained_session_refresh_required(Some(command), DuplicatePending),
                "{command} pending must not probe"
            );
            assert!(
                !retained_session_refresh_required(Some(command), DuplicateCompleted),
                "{command} completed must not re-probe"
            );
        }
        for command in ["prompt", "abort", "get_state", "clear_queue"] {
            assert!(
                !retained_session_refresh_required(Some(command), Accepted),
                "{command} is not a session replacer"
            );
        }
        assert!(!retained_session_refresh_required(None, Accepted));
    }

    /// Shared harness for the retained-session refresh tests: a host with a
    /// hermetic session root, one authenticated desktop socket, and an
    /// in-memory Pi runtime the test drives frame by frame.
    #[allow(clippy::type_complexity)]
    async fn retained_probe_harness(
        label: &str,
        session_id: &str,
    ) -> (
        HostServer,
        tokio_tungstenite::WebSocketStream<
            tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>,
        >,
        RuntimeTarget,
        crate::pi_rpc_bridge::InMemoryPiProcess,
        PathBuf,
        PathBuf,
    ) {
        use tokio_tungstenite::tungstenite::Message;

        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let temp = std::env::temp_dir().join(format!("picot-host-{label}-{nonce}"));
        let public = temp.join("public");
        fs::create_dir_all(&public).unwrap();
        fs::write(public.join("index.html"), "Picot").unwrap();
        let sessions_root = temp.join("sessions");
        fs::create_dir_all(&sessions_root).unwrap();

        let metadata = Arc::new(Mutex::new(
            MetadataStore::open(&temp.join("picot.sqlite3")).unwrap(),
        ));
        let auth = Arc::new(Mutex::new(RemoteAuth::new(Arc::clone(&metadata))));
        let runtimes = NativePiManager::new(8);
        let registry = Arc::new(crate::window_owner::WindowOwnerRegistry::default());
        let workspace_id = format!("workspace-{label}");
        let (owner, capability) = registry
            .create_owner_with_workspace(
                format!("{label}-window"),
                temp.clone(),
                0,
                "http://127.0.0.1:1".into(),
                Some(workspace_id.clone()),
                crate::window_owner::TemporaryKind::DefaultStartup,
            )
            .unwrap();
        let target = RuntimeTarget::with_owner(
            &workspace_id,
            session_id,
            format!("instance-{label}"),
            owner.as_str(),
            0,
        );
        let fake = runtimes.register_in_memory(target.clone()).unwrap();
        let host = HostServer::start_with_session_root(
            public,
            runtimes,
            auth,
            metadata,
            Some(sessions_root.clone()),
        )
        .await
        .unwrap();
        host.set_owner_registry(registry);
        // nosemgrep: javascript.lang.security.detect-insecure-websocket.detect-insecure-websocket -- test connects only to HostServer's loopback origin
        let ws_url = host.origin().replace("http://", "ws://") + "/v2/ws";
        let (mut socket, _) = tokio_tungstenite::connect_async(ws_url).await.unwrap();
        socket
            .send(Message::Text(
                json!({
                    "type": "hello", "protocolVersion": 2, "clientType": "desktop",
                    "clientId": format!("{label}-client"), "desktopCapability": capability
                })
                .to_string(),
            ))
            .await
            .unwrap();
        socket.next().await.unwrap().unwrap();
        socket
            .send(Message::Text(
                json!({
                    "type": "runtime_subscribe", "requestId": "sub", "target": target
                })
                .to_string(),
            ))
            .await
            .unwrap();
        socket.next().await.unwrap().unwrap();
        (host, socket, target, fake, temp, sessions_root)
    }

    /// Read socket frames until the reply for `request_id` arrives (deadline
    /// guarded so a dropped frame fails here instead of hanging the suite).
    async fn read_runtime_reply(
        socket: &mut tokio_tungstenite::WebSocketStream<
            tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>,
        >,
        request_id: &str,
    ) -> Value {
        tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                let frame = socket.next().await.unwrap().unwrap();
                let parsed: Value = serde_json::from_str(frame.to_text().unwrap()).unwrap();
                if parsed["requestId"] == request_id {
                    return parsed;
                }
            }
        })
        .await
        .unwrap_or_else(|_| panic!("reply for {request_id} within 5s"))
    }

    /// A `switch_session` changes the active session in place and its response
    /// carries no sessionFile. The retained file must follow the new session so
    /// `runtime_instance_summaries` does not report the old one.
    #[tokio::test]
    async fn switch_session_refreshes_retained_session_file_from_get_state() {
        use tokio_tungstenite::tungstenite::Message;
        let (host, mut socket, target, mut fake, temp, sessions_root) =
            retained_probe_harness("switch", "session-switch").await;
        let switched = sessions_root.join("switched.jsonl");
        fs::write(
            &switched,
            "{\"type\":\"session\",\"version\":3,\"id\":\"switched\"}\n\
             {\"type\":\"message\",\"message\":{\"role\":\"user\",\"content\":\"hi\"}}\n",
        )
        .unwrap();
        let switched = switched.canonicalize().unwrap();

        socket
            .send(Message::Text(
                json!({
                    "type": "runtime_request", "requestId": "switch-1",
                    "idempotencyKey": "switch-key",
                    "target": {
                        "workspaceId": target.workspace_id,
                        "sessionId": target.session_id,
                        "instanceId": target.instance_id
                    },
                    "command": { "type": "switch_session", "sessionPath": "/pi/sessions/--x--/old.jsonl" }
                })
                .to_string(),
            ))
            .await
            .unwrap();

        // Pi's switch_session reply carries no sessionFile.
        let switch_request = fake
            .read_request()
            .await
            .expect("switch_session dispatched");
        assert_eq!(switch_request["type"], "switch_session", "{switch_request}");
        let switch_id = switch_request["id"].as_str().unwrap().to_owned();
        fake.write_frame(json!({
            "id": switch_id,
            "type": "response",
            "command": "switch_session",
            "success": true,
            "data": { "cancelled": false }
        }))
        .await
        .unwrap();

        // The host must probe get_state for the new active session file.
        let probe = tokio::time::timeout(Duration::from_secs(5), fake.read_request())
            .await
            .expect("get_state probe within 5s")
            .expect("get_state probe");
        assert_eq!(probe["type"], "get_state", "{probe}");
        let probe_id = probe["id"].as_str().unwrap().to_owned();
        fake.write_frame(json!({
            "id": probe_id,
            "type": "response",
            "command": "get_state",
            "success": true,
            "data": {
                "sessionFile": switched.to_string_lossy(),
                "sessionId": "switched",
                "isStreaming": false
            }
        }))
        .await
        .unwrap();

        let reply = read_runtime_reply(&mut socket, "switch-1").await;
        assert_eq!(reply["acceptance"], "accepted_pending", "{reply}");
        assert_eq!(
            host.native_manager().session_file_for(&target),
            Some(switched.clone())
        );

        let _ = socket.close(None).await;
        host.stop();
        let _ = fs::remove_dir_all(temp);
    }

    /// `new_session` behaves like `switch_session`: it replaces the active
    /// session, so the retained file must be refreshed too.
    #[tokio::test]
    async fn new_session_refreshes_retained_session_file_from_get_state() {
        use tokio_tungstenite::tungstenite::Message;
        let (host, mut socket, target, mut fake, temp, sessions_root) =
            retained_probe_harness("new", "session-new").await;
        let fresh = sessions_root.join("fresh.jsonl");
        fs::write(
            &fresh,
            "{\"type\":\"session\",\"version\":3,\"id\":\"fresh\"}\n\
             {\"type\":\"message\",\"message\":{\"role\":\"user\",\"content\":\"hi\"}}\n",
        )
        .unwrap();
        let fresh = fresh.canonicalize().unwrap();

        socket
            .send(Message::Text(
                json!({
                    "type": "runtime_request", "requestId": "new-1",
                    "idempotencyKey": "new-key",
                    "target": {
                        "workspaceId": target.workspace_id,
                        "sessionId": target.session_id,
                        "instanceId": target.instance_id
                    },
                    "command": { "type": "new_session" }
                })
                .to_string(),
            ))
            .await
            .unwrap();

        let new_request = fake.read_request().await.expect("new_session dispatched");
        assert_eq!(new_request["type"], "new_session", "{new_request}");
        let new_id = new_request["id"].as_str().unwrap().to_owned();
        fake.write_frame(json!({
            "id": new_id,
            "type": "response",
            "command": "new_session",
            "success": true,
            "data": { "cancelled": false }
        }))
        .await
        .unwrap();

        let probe = tokio::time::timeout(Duration::from_secs(5), fake.read_request())
            .await
            .expect("get_state probe within 5s")
            .expect("get_state probe");
        assert_eq!(probe["type"], "get_state", "{probe}");
        let probe_id = probe["id"].as_str().unwrap().to_owned();
        fake.write_frame(json!({
            "id": probe_id,
            "type": "response",
            "command": "get_state",
            "success": true,
            "data": {
                "sessionFile": fresh.to_string_lossy(),
                "sessionId": "fresh",
                "isStreaming": false
            }
        }))
        .await
        .unwrap();

        let reply = read_runtime_reply(&mut socket, "new-1").await;
        assert_eq!(reply["acceptance"], "accepted_pending", "{reply}");
        assert_eq!(
            host.native_manager().session_file_for(&target),
            Some(fresh.clone())
        );

        let _ = socket.close(None).await;
        host.stop();
        let _ = fs::remove_dir_all(temp);
    }

    /// A `DuplicatePending` replay must not launch its own `get_state` probe:
    /// the original fork is still in flight, so a probe there would read the
    /// old session file and stamp it back.
    #[tokio::test]
    async fn duplicate_pending_fork_does_not_probe_or_clobber_retained_file() {
        use tokio_tungstenite::tungstenite::Message;
        let (host, mut socket, target, mut fake, temp, sessions_root) =
            retained_probe_harness("fork-pending", "session-fork-pending").await;
        let forked = sessions_root.join("forked.jsonl");
        fs::write(
            &forked,
            "{\"type\":\"session\",\"version\":3,\"id\":\"forked\"}\n\
             {\"type\":\"message\",\"message\":{\"role\":\"user\",\"content\":\"hi\"}}\n",
        )
        .unwrap();
        let forked = forked.canonicalize().unwrap();
        let fork_frame = |request_id: &str| {
            Message::Text(
                json!({
                    "type": "runtime_request", "requestId": request_id,
                    "idempotencyKey": "fork-pending-key",
                    "target": {
                        "workspaceId": target.workspace_id,
                        "sessionId": target.session_id,
                        "instanceId": target.instance_id
                    },
                    "command": { "type": "fork", "entryId": "entry-1" }
                })
                .to_string(),
            )
        };

        // First fork: accepted, Pi has received it but not answered yet.
        socket.send(fork_frame("fork-1")).await.unwrap();
        let fork_request = fake.read_request().await.expect("fork dispatched");
        let fork_id = fork_request["id"].as_str().unwrap().to_owned();

        // Same idempotency key while the first is still pending.
        socket.send(fork_frame("fork-2")).await.unwrap();
        let duplicate = read_runtime_reply(&mut socket, "fork-2").await;
        assert_eq!(duplicate["acceptance"], "duplicate_pending", "{duplicate}");
        // The pending replay must not have launched a probe.
        assert!(
            fake.try_read_request().is_none(),
            "a duplicate_pending replay must not probe Pi"
        );

        // The original fork completes; only it earns the refresh probe, which
        // the host awaits before it answers fork-1.
        fake.write_frame(json!({
            "id": fork_id,
            "type": "response",
            "command": "fork",
            "success": true,
            "data": { "text": "entry text", "cancelled": false }
        }))
        .await
        .unwrap();
        let probe = tokio::time::timeout(Duration::from_secs(5), fake.read_request())
            .await
            .expect("get_state probe within 5s")
            .expect("get_state probe");
        assert_eq!(probe["type"], "get_state", "{probe}");
        let probe_id = probe["id"].as_str().unwrap().to_owned();
        fake.write_frame(json!({
            "id": probe_id,
            "type": "response",
            "command": "get_state",
            "success": true,
            "data": {
                "sessionFile": forked.to_string_lossy(),
                "sessionId": "forked",
                "isStreaming": false
            }
        }))
        .await
        .unwrap();
        let original = read_runtime_reply(&mut socket, "fork-1").await;
        assert_eq!(original["acceptance"], "accepted_pending", "{original}");
        assert_eq!(
            host.native_manager().session_file_for(&target),
            Some(forked.clone())
        );

        let _ = socket.close(None).await;
        host.stop();
        let _ = fs::remove_dir_all(temp);
    }

    /// A `DuplicateCompleted` replay follows an `Accepted` send that already
    /// refreshed the retained file, so it must not add a second Pi round-trip.
    #[tokio::test]
    async fn duplicate_completed_fork_does_not_reprobe_retained_file() {
        use tokio_tungstenite::tungstenite::Message;
        let (host, mut socket, target, mut fake, temp, sessions_root) =
            retained_probe_harness("fork-completed", "session-fork-completed").await;
        let forked = sessions_root.join("forked.jsonl");
        fs::write(
            &forked,
            "{\"type\":\"session\",\"version\":3,\"id\":\"forked\"}\n\
             {\"type\":\"message\",\"message\":{\"role\":\"user\",\"content\":\"hi\"}}\n",
        )
        .unwrap();
        let forked = forked.canonicalize().unwrap();

        let fork_frame = |request_id: &str| {
            Message::Text(
                json!({
                    "type": "runtime_request", "requestId": request_id,
                    "idempotencyKey": "fork-completed-key",
                    "target": {
                        "workspaceId": target.workspace_id,
                        "sessionId": target.session_id,
                        "instanceId": target.instance_id
                    },
                    "command": { "type": "fork", "entryId": "entry-1" }
                })
                .to_string(),
            )
        };

        socket.send(fork_frame("fork-1")).await.unwrap();
        let fork_request = fake.read_request().await.expect("fork dispatched");
        let fork_id = fork_request["id"].as_str().unwrap().to_owned();
        fake.write_frame(json!({
            "id": fork_id,
            "type": "response",
            "command": "fork",
            "success": true,
            "data": { "text": "entry text", "cancelled": false }
        }))
        .await
        .unwrap();
        let probe = tokio::time::timeout(Duration::from_secs(5), fake.read_request())
            .await
            .expect("get_state probe within 5s")
            .expect("get_state probe");
        let probe_id = probe["id"].as_str().unwrap().to_owned();
        fake.write_frame(json!({
            "id": probe_id,
            "type": "response",
            "command": "get_state",
            "success": true,
            "data": {
                "sessionFile": forked.to_string_lossy(),
                "sessionId": "forked",
                "isStreaming": false
            }
        }))
        .await
        .unwrap();
        let original = read_runtime_reply(&mut socket, "fork-1").await;
        assert_eq!(original["acceptance"], "accepted_pending", "{original}");
        assert_eq!(
            host.native_manager().session_file_for(&target),
            Some(forked.clone())
        );

        // Replay the same key: recorded result, no second Pi round-trip.
        socket.send(fork_frame("fork-2")).await.unwrap();
        let replay = read_runtime_reply(&mut socket, "fork-2").await;
        assert_eq!(replay["acceptance"], "duplicate_completed", "{replay}");
        assert!(
            fake.try_read_request().is_none(),
            "a duplicate_completed replay must not re-probe Pi"
        );
        assert_eq!(
            host.native_manager().session_file_for(&target),
            Some(forked.clone()),
            "the completed replay must not disturb the retained file"
        );

        let _ = socket.close(None).await;
        host.stop();
        let _ = fs::remove_dir_all(temp);
    }

    #[test]
    fn oauth_runtime_restart_revokes_previous_operation() {
        let mut manager = crate::oauth_manager::OAuthManager::default();
        let first_generation = manager.runtime_started();
        let operation = manager
            .start(
                crate::oauth_manager::OAuthClient::Desktop,
                "owner",
                "oauth-test",
                Duration::from_secs(60),
            )
            .expect("OAuth operation starts");
        assert_eq!(operation.generation, first_generation);
        manager.runtime_stopped();
        let second_generation = manager.runtime_started();
        assert_eq!(
            manager.status("owner", first_generation, "oauth-test"),
            Err(crate::oauth_manager::OAuthError::OperationNotFound)
        );
        assert!(second_generation > first_generation);
    }

    #[tokio::test]
    async fn oauth_host_controls_retired_with_pi_config_bridge() {
        use tokio_tungstenite::tungstenite::Message;

        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let temp = std::env::temp_dir().join(format!("picot-host-oauth-{nonce}"));
        let workspace = temp.join("workspace");
        fs::create_dir_all(&workspace).unwrap();
        let public = temp.join("public");
        fs::create_dir_all(&public).unwrap();
        fs::write(public.join("index.html"), "Picot").unwrap();
        let metadata = Arc::new(Mutex::new(
            MetadataStore::open(&temp.join("picot.sqlite3")).unwrap(),
        ));
        let auth = Arc::new(Mutex::new(RemoteAuth::new(Arc::clone(&metadata))));
        let registry = Arc::new(crate::window_owner::WindowOwnerRegistry::default());
        let host = HostServer::start(public, NativePiManager::new(8), auth, metadata)
            .await
            .expect("host server starts");
        let (_owner, capability) = registry
            .create_owner_with_workspace(
                "oauth-contract-window".into(),
                workspace,
                0,
                host.origin().into(),
                Some("oauth-workspace".into()),
                crate::window_owner::TemporaryKind::DefaultStartup,
            )
            .unwrap();
        host.set_owner_registry(registry);
        host.runtime_started().expect("generation advances");
        let (mut socket, _) = tokio_tungstenite::connect_async(
            // nosemgrep: javascript.lang.security.detect-insecure-websocket.detect-insecure-websocket -- test connects only to HostServer's loopback origin
            host.origin().replacen("http://", "ws://", 1) + "/v2/ws",
        )
        .await
        .unwrap();
        socket
            .send(Message::Text(
                json!({
                    "type": "hello", "protocolVersion": 2, "clientType": "desktop",
                    "clientId": "oauth-contract-window", "desktopCapability": capability
                })
                .to_string(),
            ))
            .await
            .unwrap();
        let ack: Value =
            serde_json::from_str(socket.next().await.unwrap().unwrap().to_text().unwrap()).unwrap();
        assert_eq!(ack["type"], "hello_ack");
        let request = |operation: &str| {
            json!({
                "type": "host_request", "requestId": format!("oauth-{operation}"),
                "operation": operation, "args": {}
            })
            .to_string()
        };
        socket
            .send(Message::Text(request("get_oauth_login_capabilities")))
            .await
            .unwrap();
        let response: Value =
            serde_json::from_str(socket.next().await.unwrap().unwrap().to_text().unwrap()).unwrap();
        // OAuth operations moved to the Pi `/picot-config` bridge. The host
        // surface must not fabricate responses (empty capabilities, a fake
        // cancel state) nor the retired `oauth_pi_bridge_unavailable` code:
        // every retired op falls through to the control handler, which this
        // harness leaves uninstalled (`control_unavailable`).
        assert_eq!(
            response["type"], "error",
            "get_oauth_login_capabilities must not fabricate a host_response: {response}"
        );
        assert_ne!(
            response["error"]["code"], "oauth_pi_bridge_unavailable",
            "the CP7 fail-closed stub is retired: {response}"
        );
        for operation in [
            "start_oauth_login",
            "cancel_oauth_login",
            "get_oauth_login_status",
            "logout_oauth_login",
        ] {
            socket
                .send(Message::Text(request(operation)))
                .await
                .unwrap();
            let error: Value =
                serde_json::from_str(socket.next().await.unwrap().unwrap().to_text().unwrap())
                    .unwrap();
            assert_eq!(
                error["type"], "error",
                "{operation} is retired from the host surface: {error}"
            );
            assert_ne!(error["error"]["code"], "oauth_pi_bridge_unavailable");
        }
        let _ = socket.close(None).await;
        host.stop();
        let _ = fs::remove_dir_all(temp);
    }

    /// Shared harness: temp workspace + host on a random loopback port with
    /// a desktop capability registered. Returns the connected socket and the
    /// workspace id bound to the owner.
    use std::path::PathBuf;

    struct DesktopHarness {
        socket: tokio_tungstenite::WebSocketStream<
            tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>,
        >,
        workspace_id: String,
        owner_id: String,
    }

    async fn desktop_harness(
        label: &str,
        session_root: Option<PathBuf>,
    ) -> (HostServer, DesktopHarness, PathBuf) {
        use tokio_tungstenite::tungstenite::Message;
        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let temp = std::env::temp_dir().join(format!("picot-host-{label}-{nonce}"));
        let workspace = temp.join("workspace");
        fs::create_dir_all(&workspace).unwrap();
        let public = temp.join("public");
        fs::create_dir_all(&public).unwrap();
        fs::write(public.join("index.html"), "Picot").unwrap();
        let metadata = Arc::new(Mutex::new(
            MetadataStore::open(&temp.join("picot.sqlite3")).unwrap(),
        ));
        // Data-plane operations resolve workspaces through the metadata
        // registry (like production startup); register the row and reuse its
        // id for the owner binding so both authorities agree.
        let workspace_row = metadata
            .lock()
            .unwrap()
            .add_workspace(&workspace)
            .unwrap()
            .0;
        let workspace_id = workspace_row.workspace_id;
        let auth = Arc::new(Mutex::new(RemoteAuth::new(Arc::clone(&metadata))));
        let registry = Arc::new(crate::window_owner::WindowOwnerRegistry::default());
        let host = HostServer::start_with_session_root(
            public,
            NativePiManager::new(8),
            auth,
            metadata,
            session_root,
        )
        .await
        .expect("host server starts");
        let (owner, capability) = registry
            .create_owner_with_workspace(
                format!("{label}-window"),
                workspace.clone(),
                0,
                host.origin().into(),
                Some(workspace_id.clone()),
                crate::window_owner::TemporaryKind::DefaultStartup,
            )
            .unwrap();
        host.set_owner_registry(registry);
        host.runtime_started().expect("generation advances");
        let (mut socket, _) = tokio_tungstenite::connect_async(
            // nosemgrep: javascript.lang.security.detect-insecure-websocket.detect-insecure-websocket -- test connects only to HostServer's loopback origin
            host.origin().replacen("http://", "ws://", 1) + "/v2/ws",
        )
        .await
        .unwrap();
        socket
            .send(Message::Text(
                json!({
                    "type": "hello", "protocolVersion": 2, "clientType": "desktop",
                    "clientId": format!("{label}-client"), "desktopCapability": capability
                })
                .to_string(),
            ))
            .await
            .unwrap();
        let ack: Value =
            serde_json::from_str(socket.next().await.unwrap().unwrap().to_text().unwrap()).unwrap();
        assert_eq!(ack["type"], "hello_ack");
        (
            host,
            DesktopHarness {
                socket,
                workspace_id,
                owner_id: owner.as_str().to_string(),
            },
            temp,
        )
    }

    /// A deep link is a *page* route: a session without a live runtime still
    /// gets the SPA shell — the SPA renders the stopped session from disk —
    /// never an API error body in a browser tab (PM finding C10①).
    #[tokio::test]
    async fn a_deep_link_without_a_live_runtime_still_serves_the_shell() {
        let (host, harness, temp) = desktop_harness("deep-link", None).await;
        let client = reqwest::Client::builder().no_proxy().build().unwrap();
        let response = client
            .get(format!(
                "{}/workspaces/{}/sessions/session-not-running",
                host.origin(),
                harness.workspace_id
            ))
            .send()
            .await
            .unwrap();
        assert_eq!(
            response.status(),
            reqwest::StatusCode::OK,
            "a deep link must serve the page, not answer a browser with runtime_not_found JSON"
        );
        let content_type = response
            .headers()
            .get(reqwest::header::CONTENT_TYPE)
            .and_then(|value| value.to_str().ok())
            .unwrap_or_default()
            .to_string();
        assert!(content_type.starts_with("text/html"), "{content_type}");
        assert!(response.text().await.unwrap().contains("Picot"));
        host.stop();
        remove_temp_dir(&temp);
    }

    /// Landing-owner variant of `desktop_harness`: the owner carries NO
    /// workspace binding (TemporaryKind::Landing, like the cold-start
    /// window), so wid-matched data ops must be rejected while owner-scoped
    /// global ops (cost dashboard) are admitted.
    async fn landing_harness(label: &str) -> (HostServer, DesktopHarness, PathBuf) {
        use tokio_tungstenite::tungstenite::Message;
        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let temp = std::env::temp_dir().join(format!("picot-landing-{label}-{nonce}"));
        let session_root = temp.join("sessions");
        fs::create_dir_all(&session_root).unwrap();
        let public = temp.join("public");
        fs::create_dir_all(&public).unwrap();
        fs::write(public.join("index.html"), "Picot").unwrap();
        let metadata = Arc::new(Mutex::new(
            MetadataStore::open(&temp.join("picot.sqlite3")).unwrap(),
        ));
        let auth = Arc::new(Mutex::new(RemoteAuth::new(Arc::clone(&metadata))));
        let registry = Arc::new(crate::window_owner::WindowOwnerRegistry::default());
        let host = HostServer::start_with_session_root(
            public,
            NativePiManager::new(8),
            auth,
            metadata,
            Some(session_root),
        )
        .await
        .expect("host server starts");
        let home = temp.join("home");
        fs::create_dir_all(&home).unwrap();
        let (owner, capability) = registry
            .create_owner_with_workspace(
                format!("{label}-landing"),
                home,
                0,
                host.origin().into(),
                None,
                crate::window_owner::TemporaryKind::Landing,
            )
            .unwrap();
        host.set_owner_registry(registry);
        let (mut socket, _) = tokio_tungstenite::connect_async(
            // nosemgrep: javascript.lang.security.detect-insecure-websocket.detect-insecure-websocket -- test connects only to HostServer's loopback origin
            host.origin().replacen("http://", "ws://", 1) + "/v2/ws",
        )
        .await
        .unwrap();
        socket
            .send(Message::Text(
                json!({
                    "type": "hello", "protocolVersion": 2, "clientType": "desktop",
                    "clientId": format!("{label}-client"), "desktopCapability": capability
                })
                .to_string(),
            ))
            .await
            .unwrap();
        let ack: Value =
            serde_json::from_str(socket.next().await.unwrap().unwrap().to_text().unwrap()).unwrap();
        assert_eq!(ack["type"], "hello_ack");
        (
            host,
            DesktopHarness {
                socket,
                workspace_id: String::new(),
                owner_id: owner.as_str().to_string(),
            },
            temp,
        )
    }

    #[tokio::test]
    async fn cost_dashboard_admitted_and_workspace_ops_rejected_for_landing_owner() {
        use tokio_tungstenite::tungstenite::Message;
        let (host, mut harness, temp) = landing_harness("cost-gate").await;

        // The landing page sends cost_dashboard with NO workspaceId at all.
        harness
            .socket
            .send(Message::Text(
                json!({
                    "type": "data_request", "protocolVersion": 2, "requestId": "landing-cost",
                    "operation": "cost_dashboard",
                    "range": "7d", "granularity": "day", "scope": "all"
                })
                .to_string(),
            ))
            .await
            .unwrap();
        let reply: Value = serde_json::from_str(
            harness
                .socket
                .next()
                .await
                .unwrap()
                .unwrap()
                .to_text()
                .unwrap(),
        )
        .unwrap();
        assert_eq!(
            reply["type"], "data_response",
            "cost_dashboard must be admitted for an unbound landing owner: {reply}"
        );
        assert_eq!(reply["operation"], "cost_dashboard");

        // A workspace-contained data op stays rejected for the same owner.
        harness
            .socket
            .send(Message::Text(
                json!({
                    "type": "data_request", "protocolVersion": 2, "requestId": "landing-file",
                    "operation": "file_mentions", "workspaceId": "ws-any", "query": "re"
                })
                .to_string(),
            ))
            .await
            .unwrap();
        let reply: Value = serde_json::from_str(
            harness
                .socket
                .next()
                .await
                .unwrap()
                .unwrap()
                .to_text()
                .unwrap(),
        )
        .unwrap();
        assert_eq!(reply["type"], "error");
        assert_eq!(reply["error"]["code"], "unauthorized_target");

        host.stop();
        let _ = fs::remove_dir_all(temp);
    }

    #[tokio::test]
    async fn stuck_ephemeral_command_does_not_block_same_socket_frames() {
        use tokio_tungstenite::tungstenite::Message;
        let (host, mut harness, temp) = desktop_harness("ephemeral-block", None).await;

        // Registry-backed ephemeral record + hub target: the same token
        // contract production admission enforces (registry generation).
        let registry = Arc::new(crate::ephemeral_registry::EphemeralRegistry::default());
        let owner = crate::window_owner::OwnerId::from_string(harness.owner_id.clone());
        let reservation = registry
            .reserve_create(&owner, crate::ephemeral_registry::EphemeralKind::SideChat)
            .unwrap();
        registry
            .commit_ready(
                &reservation,
                crate::ephemeral_registry::OwnedProcess {
                    port: 0,
                    pid: 1,
                    child_identity: 1,
                    canonical_cwd: PathBuf::new(),
                    transition_generation: 0,
                    temporary_directory: None,
                },
            )
            .unwrap();
        let instance_id = reservation.instance_id.clone();
        let (sender, _events) = tokio::sync::broadcast::channel(16);
        let hub = Arc::new(crate::host_ephemeral::EphemeralHub::new(
            Arc::clone(&registry),
            crate::host_control::HostEventSink::new(sender),
            temp.clone(),
        ));
        let target = crate::runtime_coordinator::RuntimeTarget::with_owner(
            harness.workspace_id.clone(),
            format!("ephemeral-{instance_id}"),
            instance_id.clone(),
            harness.owner_id.as_str(),
            1,
        );
        hub.install_test_target(target.clone());
        host.set_ephemeral_hub(hub);

        // A live runtime whose reply we control: forward_command parks in
        // bridge.request until WE answer via the in-memory process handle.
        let mut process = host.native_manager().register_in_memory(target).unwrap();

        // A non-mutation payload: mutations without an idempotency key fail
        // fast at admission and would never reach the runtime.
        harness
            .socket
            .send(Message::Text(
                json!({
                    "type": "ephemeral_command", "requestId": "ep-stall",
                    "ephemeralInstanceId": instance_id,
                    "generation": reservation.generation,
                    "payload": { "type": "get_state" }
                })
                .to_string(),
            ))
            .await
            .unwrap();
        // The command reached the runtime: forward_command is now parked in
        // bridge.request awaiting this reply.
        let runtime_request = tokio::time::timeout(std::time::Duration::from_secs(2), async {
            loop {
                let request = process.read_request().await.expect("runtime request");
                if request["type"] == "get_state" {
                    break request;
                }
            }
        })
        .await
        .expect("forward_command must dispatch get_state to the runtime");
        let _ = runtime_request;

        // Same socket, while the ephemeral command is parked: an unrelated
        // data-plane probe must still be served.
        harness
            .socket
            .send(Message::Text(
                json!({
                    "type": "data_request", "protocolVersion": 2,
                    "requestId": "probe-1", "operation": "workspace_info",
                    "workspaceId": harness.workspace_id
                })
                .to_string(),
            ))
            .await
            .unwrap();

        let probe = tokio::time::timeout(std::time::Duration::from_millis(500), async {
            loop {
                let message = harness.socket.next().await.unwrap().unwrap();
                let frame: Value = serde_json::from_str(message.to_text().unwrap()).unwrap();
                if frame["requestId"] == "probe-1" {
                    break frame;
                }
            }
        })
        .await
        .expect("probe must be served while the ephemeral command is parked");
        assert_eq!(probe["type"], "data_response", "{probe}");

        // Unblock the parked command so the (spawned) arm settles quickly.
        process
            .write_frame(json!({
                "id": runtime_request["id"],
                "type": "response",
                "success": true,
                "data": {}
            }))
            .await
            .unwrap();

        // Deliberately no host.stop(): the socket closes with the test.
    }

    fn anydoc_fixture(name: &str) -> std::path::PathBuf {
        [
            env!("PICOT_SRC_TAURI_DIR"),
            "..",
            "extensions",
            "fixtures",
            "anydoc",
            name,
        ]
        .iter()
        .collect()
    }

    async fn send_data_request(
        harness: &mut DesktopHarness,
        request_id: &str,
        operation: &str,
        path: &str,
    ) -> Value {
        use tokio_tungstenite::tungstenite::Message;
        harness
            .socket
            .send(Message::Text(
                json!({
                    "type": "data_request", "protocolVersion": 2,
                    "requestId": request_id, "operation": operation,
                    "workspaceId": harness.workspace_id, "path": path
                })
                .to_string(),
            ))
            .await
            .unwrap();
        tokio::time::timeout(Duration::from_secs(20), async {
            loop {
                let message = harness.socket.next().await.unwrap().unwrap();
                let frame: Value = serde_json::from_str(message.to_text().unwrap()).unwrap();
                if frame["requestId"] == request_id {
                    return frame;
                }
            }
        })
        .await
        .expect("file_read reply within 20s")
    }

    /// Send a `data_request` whose body is spelled out by the caller. Used by
    /// the workspace-file mutation tests, which carry fields `list_files` and
    /// `file_read` do not.
    async fn send_data_request_body(
        harness: &mut DesktopHarness,
        request_id: &str,
        mut body: serde_json::Map<String, Value>,
    ) -> Value {
        use tokio_tungstenite::tungstenite::Message;
        body.insert("type".into(), json!("data_request"));
        body.insert("protocolVersion".into(), json!(2));
        body.insert("requestId".into(), json!(request_id));
        harness
            .socket
            .send(Message::Text(Value::Object(body).to_string()))
            .await
            .unwrap();
        tokio::time::timeout(Duration::from_secs(20), async {
            loop {
                let message = harness.socket.next().await.unwrap().unwrap();
                let frame: Value = serde_json::from_str(message.to_text().unwrap()).unwrap();
                if frame["requestId"] == request_id {
                    return frame;
                }
            }
        })
        .await
        .expect("file mutation reply within 20s")
    }

    async fn send_file_mutation(
        harness: &mut DesktopHarness,
        request_id: &str,
        operation: &str,
        fields: Value,
        idempotency_key: &str,
    ) -> Value {
        let mut body = fields.as_object().cloned().unwrap_or_default();
        body.insert("operation".into(), json!(operation));
        body.insert("workspaceId".into(), json!(harness.workspace_id.clone()));
        body.insert("idempotencyKey".into(), json!(idempotency_key));
        send_data_request_body(harness, request_id, body).await
    }

    #[tokio::test]
    async fn file_mutations_create_rename_and_delete_inside_the_workspace() {
        let (_host, mut harness, temp) = desktop_harness("file-mutations", None).await;
        let workspace = temp.join("workspace");
        // `.` is the workspace root; a directory then a file inside it.
        let directory = send_file_mutation(
            &mut harness,
            "fm-1",
            "file_create",
            json!({ "parentPath": ".", "name": "notes", "kind": "directory" }),
            "fm-key-1",
        )
        .await;
        assert_eq!(directory["type"], "data_response", "{directory:?}");
        assert_eq!(directory["path"], "notes");
        assert_eq!(directory["kind"], "directory");
        assert_eq!(directory["acceptance"], "accepted_pending");
        assert!(workspace.join("notes").is_dir());

        let file = send_file_mutation(
            &mut harness,
            "fm-2",
            "file_create",
            json!({ "parentPath": "notes", "name": "a.md", "kind": "file" }),
            "fm-key-2",
        )
        .await;
        assert_eq!(file["path"], "notes/a.md");
        assert_eq!(
            fs::read_to_string(workspace.join("notes/a.md")).unwrap(),
            ""
        );

        // Create never overwrites, and the refusal carries no OS detail.
        let clash = send_file_mutation(
            &mut harness,
            "fm-3",
            "file_create",
            json!({ "parentPath": "notes", "name": "a.md", "kind": "file" }),
            "fm-key-3",
        )
        .await;
        assert_eq!(clash["type"], "error", "{clash:?}");
        assert_eq!(clash["error"]["code"], "already_exists");
        assert_eq!(clash["error"]["message"], "File create failed");
        assert!(
            !clash.to_string().contains(temp.to_str().unwrap()),
            "{clash}"
        );

        // Rename stays inside the parent directory.
        let renamed = send_file_mutation(
            &mut harness,
            "fm-4",
            "file_rename",
            json!({ "path": "notes/a.md", "name": "b.md" }),
            "fm-key-4",
        )
        .await;
        assert_eq!(renamed["path"], "notes/b.md");
        assert!(!workspace.join("notes/a.md").exists());

        // A separator in the new name would make rename a move API.
        let move_attempt = send_file_mutation(
            &mut harness,
            "fm-5",
            "file_rename",
            json!({ "path": "notes/b.md", "name": "../escaped.md" }),
            "fm-key-5",
        )
        .await;
        assert_eq!(move_attempt["error"]["code"], "invalid_name");
        assert!(!temp.join("escaped.md").exists());

        // A non-empty directory is refused: no recursion, no trash, no undo.
        let not_empty = send_file_mutation(
            &mut harness,
            "fm-6",
            "file_delete",
            json!({ "path": "notes" }),
            "fm-key-6",
        )
        .await;
        assert_eq!(not_empty["error"]["code"], "directory_not_empty");
        assert!(workspace.join("notes/b.md").exists());

        let deleted_file = send_file_mutation(
            &mut harness,
            "fm-7",
            "file_delete",
            json!({ "path": "notes/b.md" }),
            "fm-key-7",
        )
        .await;
        assert_eq!(deleted_file["deletedPath"], "notes/b.md");
        assert!(!workspace.join("notes/b.md").exists());

        let deleted_directory = send_file_mutation(
            &mut harness,
            "fm-8",
            "file_delete",
            json!({ "path": "notes" }),
            "fm-key-8",
        )
        .await;
        assert_eq!(deleted_directory["deletedPath"], "notes");
        assert!(!workspace.join("notes").exists());
    }

    #[tokio::test]
    async fn file_mutations_replay_a_completed_operation_by_idempotency_key() {
        let (_host, mut harness, temp) = desktop_harness("file-idempotency", None).await;
        let create = json!({ "parentPath": ".", "name": "once.txt", "kind": "file" });

        let first = send_file_mutation(
            &mut harness,
            "fi-1",
            "file_create",
            create.clone(),
            "fi-key",
        )
        .await;
        assert_eq!(first["acceptance"], "accepted_pending");
        assert_eq!(first["path"], "once.txt");

        // The replay returns the recorded terminal result and does not re-run
        // the operation, so it never trips `already_exists`.
        let replay =
            send_file_mutation(&mut harness, "fi-2", "file_create", create, "fi-key").await;
        assert_eq!(replay["type"], "data_response", "{replay:?}");
        assert_eq!(replay["acceptance"], "duplicate_completed");
        assert_eq!(replay["path"], "once.txt");
        assert!(temp.join("workspace/once.txt").exists());
    }

    #[tokio::test]
    async fn file_mutations_require_the_registered_workspace() {
        let (_host, mut harness, temp) = desktop_harness("file-gate", None).await;
        let mut body = json!({
            "operation": "file_create",
            "parentPath": ".",
            "name": "escape.txt",
            "kind": "file",
            "idempotencyKey": "fg-key",
            "workspaceId": "some-other-workspace",
        })
        .as_object()
        .cloned()
        .unwrap();
        body.insert("type".into(), json!("data_request"));
        body.insert("protocolVersion".into(), json!(2));
        body.insert("requestId".into(), json!("fg-1"));

        let reply = send_data_request_body(&mut harness, "fg-1", body).await;
        assert_eq!(reply["type"], "error", "{reply:?}");
        assert_eq!(reply["error"]["code"], "unauthorized_target");
        assert!(!temp.join("workspace/escape.txt").exists());
    }

    #[tokio::test]
    async fn runtime_ops_follow_an_in_place_workspace_adoption() {
        use tokio_tungstenite::tungstenite::Message;
        let (host, mut harness, _temp) = desktop_harness("runtime-adopt", None).await;
        // In-place adoption: the registry moves this owner to another
        // workspace while the socket (and its hello-time ctx snapshot) stays
        // on the old one. Every runtime command of the adopted workspace must
        // still be admitted — the operation scope must follow the owner's
        // current binding, not the stale hello snapshot.
        let registry = host.owner_registry_for_tests().expect("registry");
        let owner = crate::window_owner::OwnerId::from_string(harness.owner_id.clone());
        let (generation, _permit) = registry
            .prepare_navigation_with_permit(
                &owner,
                3002,
                std::path::PathBuf::from("/adopted"),
                "http://127.0.0.1:3002/workspaces/adopted/sessions/s1".to_string(),
                Duration::from_secs(30),
            )
            .expect("permit");
        registry
            .commit_workspace_transition_with_workspace(
                &owner,
                generation,
                "http://127.0.0.1:3002/workspaces/adopted/sessions/s1".to_string(),
                Some("adopted-wid".to_string()),
                crate::window_owner::TemporaryKind::DefaultStartup,
            )
            .expect("commit");

        // The adopted session's live runtime, owned by this owner at the
        // post-commit generation (authorize_target's binding).
        let adopted = crate::runtime_coordinator::RuntimeTarget::with_owner(
            "adopted-wid",
            "session-b",
            "instance-b",
            harness.owner_id.as_str(),
            generation,
        );
        let mut fake = host
            .native_manager()
            .register_in_memory(adopted.clone())
            .unwrap();

        harness
            .socket
            .send(Message::Text(
                json!({
                    "type": "runtime_request", "protocolVersion": 2,
                    "requestId": "rr-adopt-1",
                    "target": {
                        "workspaceId": "adopted-wid",
                        "sessionId": "session-b",
                        "instanceId": "instance-b"
                    },
                    "command": { "type": "get_state" },
                    "idempotencyKey": "rr-adopt-key-1"
                })
                .to_string(),
            ))
            .await
            .unwrap();

        // The command must reach the runtime (not die in a scope mismatch).
        let forwarded = tokio::time::timeout(Duration::from_secs(5), fake.read_request())
            .await
            .expect("runtime_request must be forwarded after in-place adoption")
            .expect("runtime request");
        assert_eq!(forwarded["type"], "get_state", "{forwarded}");
        fake.write_frame(json!({
            "id": forwarded["id"],
            "type": "response",
            "success": true,
            "data": { "model": { "provider": "p", "id": "m" } }
        }))
        .await
        .unwrap();
        let reply = tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                let message = harness.socket.next().await.unwrap().unwrap();
                let frame: Value = serde_json::from_str(message.to_text().unwrap()).unwrap();
                if frame["requestId"] == "rr-adopt-1" {
                    break frame;
                }
            }
        })
        .await
        .expect("runtime_response within 5s");
        assert_eq!(reply["type"], "runtime_response", "{reply}");
        host.stop();
    }

    #[tokio::test]
    async fn data_ops_follow_an_in_place_workspace_adoption() {
        let (host, mut harness, _temp) = desktop_harness("data-adopt", None).await;
        // In-place adoption: the registry moves this owner to another
        // workspace while the socket (and its hello-time ctx snapshot) stays
        // on the old one.
        let registry = host.owner_registry_for_tests().expect("registry");
        let owner = crate::window_owner::OwnerId::from_string(harness.owner_id.clone());
        let (generation, _permit) = registry
            .prepare_navigation_with_permit(
                &owner,
                3002,
                std::path::PathBuf::from("/adopted"),
                "http://127.0.0.1:3002/workspaces/adopted/sessions/s1".to_string(),
                Duration::from_secs(30),
            )
            .expect("permit");
        registry
            .commit_workspace_transition_with_workspace(
                &owner,
                generation,
                "http://127.0.0.1:3002/workspaces/adopted/sessions/s1".to_string(),
                Some("adopted-wid".to_string()),
                crate::window_owner::TemporaryKind::DefaultStartup,
            )
            .expect("commit");

        // The adopted workspace passes admission; this test registers no such
        // metadata row, so the reply's failure must be workspace resolution,
        // never admission.
        let adopted = json!({
            "operation": "list_files",
            "workspaceId": "adopted-wid",
            "path": "",
        });
        let reply = send_data_request_body(
            &mut harness,
            "adopt-1",
            adopted.as_object().cloned().unwrap(),
        )
        .await;
        assert_eq!(reply["type"], "error", "{reply:?}");
        assert_ne!(reply["error"]["code"], "unauthorized_target", "{reply:?}");

        // The socket's stale snapshot cannot read the workspace the owner
        // left: the old wid must stay rejected.
        let stale = json!({
            "operation": "list_files",
            "workspaceId": harness.workspace_id,
            "path": "",
        });
        let reply =
            send_data_request_body(&mut harness, "adopt-2", stale.as_object().cloned().unwrap())
                .await;
        assert_eq!(reply["type"], "error", "{reply:?}");
        assert_eq!(reply["error"]["code"], "unauthorized_target", "{reply:?}");
    }

    #[tokio::test]
    async fn list_files_reports_an_unreachable_workspace_as_temporarily_unavailable() {
        let (_host, mut harness, temp) = desktop_harness("list-transient", None).await;
        // An unmounted volume leaves the registered root pointing at nothing.
        fs::rename(temp.join("workspace"), temp.join("unmounted")).unwrap();
        let reply = send_data_request(&mut harness, "lt-1", "list_files", "").await;
        assert_eq!(reply["type"], "error", "{reply:?}");
        assert_eq!(reply["error"]["code"], "temporarily_unavailable");
        assert_eq!(
            reply["error"]["message"],
            "Workspace is temporarily unreachable"
        );
        assert!(
            !reply.to_string().contains(temp.to_str().unwrap()),
            "{reply}"
        );
    }

    #[tokio::test]
    async fn file_read_office_candidate_converts_to_read_only_markdown() {
        let (_host, mut harness, temp) = desktop_harness("anydoc-ready", None).await;
        fs::copy(
            anydoc_fixture("text.docx"),
            temp.join("workspace/report.docx"),
        )
        .unwrap();
        let reply = send_data_request(&mut harness, "prev-1", "file_read", "report.docx").await;
        assert_eq!(reply["type"], "data_response", "{reply:?}");
        assert_eq!(reply["previewStatus"], "ready");
        assert_eq!(reply["renderAs"], "markdown");
        assert_eq!(reply["editable"], false);
        assert_eq!(reply["isBinary"], false);
        assert_eq!(reply["truncated"], false);
        let content = reply["content"].as_str().unwrap();
        assert!(!content.trim().is_empty());
        assert!(reply["mtimeMs"].as_u64().unwrap_or(0) > 0);
    }

    #[tokio::test]
    async fn file_read_candidate_pdf_bytes_fail_closed_without_reroute() {
        let (_host, mut harness, temp) = desktop_harness("anydoc-pdf", None).await;
        fs::copy(
            anydoc_fixture("text.pdf"),
            temp.join("workspace/mislabeled.docx"),
        )
        .unwrap();
        let reply = send_data_request(&mut harness, "prev-2", "file_read", "mislabeled.docx").await;
        assert_eq!(reply["previewStatus"], "conversionFailed", "{reply:?}");
        assert!(reply.get("content").is_none());
        assert_eq!(reply["editable"], false);
    }

    #[tokio::test]
    async fn file_read_plain_text_stays_generic_and_editable() {
        let (_host, mut harness, temp) = desktop_harness("anydoc-plain", None).await;
        fs::write(temp.join("workspace/notes.txt"), "hello").unwrap();
        let reply = send_data_request(&mut harness, "prev-3", "file_read", "notes.txt").await;
        assert_eq!(reply["content"], "hello");
        assert_eq!(reply["editable"], true);
        assert!(reply.get("previewStatus").is_none());
    }

    #[tokio::test]
    async fn file_read_missing_candidate_keeps_established_error_code() {
        let (_host, mut harness, _temp) = desktop_harness("anydoc-missing", None).await;
        let reply = send_data_request(&mut harness, "prev-4", "file_read", "ghost.docx").await;
        assert_eq!(reply["type"], "error", "{reply:?}");
        assert_eq!(reply["error"]["code"], "file_not_found");
    }

    #[tokio::test]
    async fn file_read_candidate_over_input_cap_is_conversion_failed() {
        let (_host, mut harness, temp) = desktop_harness("anydoc-cap", None).await;
        let oversized = vec![0u8; 65 * 1024 * 1024];
        fs::write(temp.join("workspace/huge.docx"), &oversized).unwrap();
        let reply = send_data_request(&mut harness, "prev-5", "file_read", "huge.docx").await;
        assert_eq!(reply["previewStatus"], "conversionFailed", "{reply:?}");
    }

    #[tokio::test]
    async fn file_read_preview_rejects_after_workspace_transition() {
        let (host, mut harness, temp) = desktop_harness("anydoc-scope", None).await;
        fs::copy(
            anydoc_fixture("text.docx"),
            temp.join("workspace/report.docx"),
        )
        .unwrap();
        // Hold both preview permits so the request passes admission, then
        // parks on the permit wait — the window where a transition lands.
        let permit_a = host
            .state
            .preview_permits
            .clone()
            .acquire_owned()
            .await
            .unwrap();
        let permit_b = host
            .state
            .preview_permits
            .clone()
            .acquire_owned()
            .await
            .unwrap();
        let harness_owner_id = harness.owner_id.clone();
        let reply_task = tokio::spawn(async move {
            send_data_request(&mut harness, "prev-6", "file_read", "report.docx").await
        });
        tokio::time::sleep(Duration::from_millis(150)).await;
        // A workspace transition commits while the request is parked on the
        // permit wait: the captured scope's generation is now stale and must
        // fail revalidation after the permit lands.
        let registry = host.owner_registry_for_tests().expect("registry set");
        let owner = crate::window_owner::OwnerId::from_string(harness_owner_id.clone());
        let generation = registry
            .begin_workspace_transition(&owner, temp.join("workspace-b"), 3011)
            .expect("transition begins");
        registry
            .prepare_navigation(
                &owner,
                3011,
                temp.join("workspace-b"),
                "http://127.0.0.1:3011".to_string(),
                Duration::from_secs(30),
            )
            .expect("navigation permit");
        registry
            .commit_workspace_transition(&owner, generation, "http://127.0.0.1:3011".to_string())
            .expect("transition commits");
        drop(permit_a);
        drop(permit_b);
        let reply = reply_task.await.unwrap();
        assert_eq!(reply["type"], "error", "{reply:?}");
        assert_eq!(reply["error"]["code"], "unauthorized_target");
    }

    async fn send_file_stream(
        harness: &mut DesktopHarness,
        request_id: &str,
        operation: &str,
        fields: Value,
    ) -> Value {
        let mut body = fields.as_object().cloned().unwrap_or_default();
        body.insert("operation".into(), json!(operation));
        body.insert("workspaceId".into(), json!(harness.workspace_id.clone()));
        send_data_request_body(harness, request_id, body).await
    }

    async fn open_file_stream(
        harness: &mut DesktopHarness,
        request_id: &str,
        path: &str,
        mode: &str,
    ) -> Value {
        send_file_stream(
            harness,
            request_id,
            "file_stream_open",
            json!({ "path": path, "mode": mode }),
        )
        .await
    }

    #[tokio::test]
    async fn file_stream_reads_large_text_in_chunks_and_stays_read_only() {
        let (_host, mut harness, temp) = desktop_harness("stream-text", None).await;
        let text = format!("{}批量预览", "a".repeat(9 * 1024 * 1024));
        fs::write(temp.join("workspace/big.txt"), &text).unwrap();
        let opened = open_file_stream(&mut harness, "st-1", "big.txt", "read").await;
        assert_eq!(opened["type"], "data_response", "{opened:?}");
        assert_eq!(opened["isBinary"], false);
        assert_eq!(
            opened["editable"], false,
            "9 MiB text cannot be written back under the 8 MiB write cap"
        );
        assert_eq!(opened["size"].as_u64(), Some(text.len() as u64));
        let handle_id = opened["handleId"].as_str().expect("handleId").to_owned();
        let mut assembled = String::new();
        let mut chunks = 0;
        loop {
            let chunk = send_file_stream(
                &mut harness,
                &format!("st-1c{chunks}"),
                "file_stream_read",
                json!({ "handleId": handle_id }),
            )
            .await;
            assert_eq!(chunk["type"], "data_response", "{chunk:?}");
            assert!(
                chunk.to_string().len() < crate::transport_limits::WS_PHYSICAL_FRAME_BYTES,
                "chunk frame must stay under the 16 MiB frame cap"
            );
            assembled.push_str(chunk["data"].as_str().unwrap_or_default());
            chunks += 1;
            if chunk["eof"] == true {
                break;
            }
            assert!(chunks < 20, "text should finish in a bounded chunk count");
        }
        assert!(chunks >= 5, "9 MiB text must span multiple frames");
        assert_eq!(assembled, text);
        let closed = send_file_stream(
            &mut harness,
            "st-1x",
            "file_stream_close",
            json!({ "handleId": handle_id }),
        )
        .await;
        assert_eq!(closed["type"], "data_response", "{closed:?}");
        let after_close = send_file_stream(
            &mut harness,
            "st-1y",
            "file_stream_read",
            json!({ "handleId": handle_id }),
        )
        .await;
        assert_eq!(
            after_close["error"]["code"], "invalid_handle",
            "{after_close:?}"
        );
    }

    #[tokio::test]
    async fn file_stream_serves_pdf_and_image_metadata_then_raw_chunks() {
        let (_host, mut harness, temp) = desktop_harness("stream-pdf", None).await;
        let payload: Vec<u8> = (0..(9 * 1024 * 1024 + 5))
            .map(|index| (index % 251) as u8)
            .collect();
        fs::write(temp.join("workspace/report.pdf"), &payload).unwrap();
        fs::write(temp.join("workspace/photo.png"), b"\x89PNG\r\n").unwrap();
        let pdf = open_file_stream(&mut harness, "pdf-1", "report.pdf", "read").await;
        assert_eq!(pdf["isBinary"], true, "{pdf:?}");
        assert_eq!(pdf["mimeType"], "application/pdf");
        assert_eq!(pdf["editable"], false);
        assert!(
            pdf.get("handleId").is_none(),
            "image/PDF metadata needs no open stream"
        );
        let png = open_file_stream(&mut harness, "png-1", "photo.png", "read").await;
        assert_eq!(png["mimeType"], "image/png");
        assert_eq!(png["isBinary"], true);

        let raw = open_file_stream(&mut harness, "pdf-2", "report.pdf", "raw").await;
        let handle_id = raw["handleId"].as_str().expect("handleId").to_owned();
        let mut joined = String::new();
        let mut chunks = 0;
        loop {
            let chunk = send_file_stream(
                &mut harness,
                &format!("pdf-2c{chunks}"),
                "file_stream_read",
                json!({ "handleId": handle_id }),
            )
            .await;
            assert_eq!(chunk["type"], "data_response", "{chunk:?}");
            assert!(
                chunk.to_string().len() < crate::transport_limits::WS_PHYSICAL_FRAME_BYTES,
                "raw chunk frame must stay under the 16 MiB frame cap"
            );
            joined.push_str(chunk["contentBase64"].as_str().unwrap_or_default());
            chunks += 1;
            if chunk["eof"] == true {
                break;
            }
            assert!(chunks < 20);
        }
        assert!(chunks >= 5, "9 MiB PDF must span multiple frames");
        use base64::Engine;
        assert_eq!(
            joined,
            base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(&payload)
        );
        let closed = send_file_stream(
            &mut harness,
            "pdf-2x",
            "file_stream_close",
            json!({ "handleId": handle_id }),
        )
        .await;
        assert_eq!(closed["type"], "data_response", "{closed:?}");
    }

    #[tokio::test]
    async fn file_stream_enforces_path_safety_caps_and_per_chunk_workspace_scope() {
        let (_host, mut harness, temp) = desktop_harness("stream-scope", None).await;
        fs::write(temp.join("workspace/notes.txt"), "hello").unwrap();
        let oversized = temp.join("workspace/over.bin");
        fs::File::create(&oversized)
            .unwrap()
            .set_len(crate::host_files::PREVIEW_READ_BYTES + 1)
            .unwrap();
        let escape = open_file_stream(&mut harness, "sc-1", "../escape.txt", "read").await;
        assert_eq!(escape["error"]["code"], "invalid_path", "{escape:?}");
        let missing = open_file_stream(&mut harness, "sc-2", "ghost.txt", "read").await;
        assert_eq!(missing["error"]["code"], "file_not_found", "{missing:?}");
        let too_big = open_file_stream(&mut harness, "sc-3", "over.bin", "raw").await;
        assert_eq!(too_big["error"]["code"], "file_too_large", "{too_big:?}");

        let opened = open_file_stream(&mut harness, "sc-4", "notes.txt", "read").await;
        let handle_id = opened["handleId"].as_str().expect("handleId").to_owned();
        assert_eq!(opened["editable"], true);
        let foreign_reply = send_data_request_body(
            &mut harness,
            "sc-5",
            json!({
                "operation": "file_stream_read",
                "handleId": handle_id,
                "workspaceId": "someone-else",
            })
            .as_object()
            .cloned()
            .unwrap(),
        )
        .await;
        assert_eq!(
            foreign_reply["error"]["code"], "unauthorized_target",
            "{foreign_reply:?}"
        );
        let bogus = send_file_stream(
            &mut harness,
            "sc-6",
            "file_stream_read",
            json!({ "handleId": "fs-missing" }),
        )
        .await;
        assert_eq!(bogus["error"]["code"], "invalid_handle", "{bogus:?}");
        let closed = send_file_stream(
            &mut harness,
            "sc-7",
            "file_stream_close",
            json!({ "handleId": handle_id }),
        )
        .await;
        assert_eq!(closed["type"], "data_response", "{closed:?}");
    }

    #[tokio::test]
    async fn file_stream_chunks_are_rejected_after_workspace_transition() {
        let (host, mut harness, temp) = desktop_harness("stream-transition", None).await;
        fs::write(temp.join("workspace/notes.txt"), "hello").unwrap();
        let opened = open_file_stream(&mut harness, "tr-1", "notes.txt", "read").await;
        let handle_id = opened["handleId"].as_str().expect("handleId").to_owned();
        let registry = host.owner_registry_for_tests().expect("registry set");
        let owner = crate::window_owner::OwnerId::from_string(harness.owner_id.clone());
        let generation = registry
            .begin_workspace_transition(&owner, temp.join("workspace-b"), 3011)
            .expect("transition begins");
        registry
            .prepare_navigation(
                &owner,
                3011,
                temp.join("workspace-b"),
                "http://127.0.0.1:3011".to_string(),
                Duration::from_secs(30),
            )
            .expect("navigation permit");
        registry
            .commit_workspace_transition(&owner, generation, "http://127.0.0.1:3011".to_string())
            .expect("transition commits");
        let reply = send_file_stream(
            &mut harness,
            "tr-2",
            "file_stream_read",
            json!({ "handleId": handle_id }),
        )
        .await;
        assert_eq!(reply["type"], "error", "{reply:?}");
        assert_eq!(reply["error"]["code"], "unauthorized_target");
    }

    #[tokio::test]
    async fn file_stream_open_converts_office_candidates_to_markdown() {
        let (_host, mut harness, temp) = desktop_harness("stream-office", None).await;
        fs::copy(
            anydoc_fixture("text.docx"),
            temp.join("workspace/report.docx"),
        )
        .unwrap();
        let reply = open_file_stream(&mut harness, "of-1", "report.docx", "read").await;
        assert_eq!(reply["type"], "data_response", "{reply:?}");
        assert_eq!(reply["previewStatus"], "ready");
        assert_eq!(reply["renderAs"], "markdown");
        assert_eq!(reply["editable"], false);
        assert!(!reply["content"].as_str().unwrap().trim().is_empty());
    }

    /// Real-PDF smoke: stream a real PDF larger than the former 8 MiB read
    /// cap through the chunked preview path and compare the reassembled bytes.
    /// Env-gated: set PICOT_SMOKE_PDF to the PDF path.
    #[tokio::test]
    #[ignore = "real PDF preview smoke; set PICOT_SMOKE_PDF"]
    async fn file_stream_real_pdf_preview_smoke() {
        let source = std::env::var("PICOT_SMOKE_PDF").expect("set PICOT_SMOKE_PDF");
        let expected = fs::read(&source).unwrap();
        assert!(
            expected.len() as u64 > crate::host_files::MAX_FILE_BYTES,
            "smoke PDF must exceed the former 8 MiB read cap"
        );
        let (_host, mut harness, temp) = desktop_harness("stream-real-pdf", None).await;
        fs::copy(&source, temp.join("workspace/report.pdf")).unwrap();
        let opened = open_file_stream(&mut harness, "rp-2", "report.pdf", "raw").await;
        let handle_id = opened["handleId"].as_str().expect("handleId").to_owned();
        let mut base64 = String::new();
        let mut frames = 0;
        loop {
            let chunk = send_file_stream(
                &mut harness,
                &format!("rp-2c{frames}"),
                "file_stream_read",
                json!({ "handleId": handle_id }),
            )
            .await;
            assert_eq!(chunk["type"], "data_response", "{chunk:?}");
            assert!(
                chunk.to_string().len() < crate::transport_limits::WS_PHYSICAL_FRAME_BYTES,
                "raw chunk frame must stay under the 16 MiB frame cap"
            );
            base64.push_str(chunk["contentBase64"].as_str().unwrap_or_default());
            frames += 1;
            if chunk["eof"] == true {
                break;
            }
            let max_frames = (crate::host_files::PREVIEW_READ_BYTES as usize)
                .div_ceil(crate::file_stream::FILE_CHUNK_BYTES);
            assert!(
                frames < max_frames,
                "real PDF should finish in a bounded chunk count"
            );
        }
        use base64::Engine;
        assert_eq!(
            base64::engine::general_purpose::URL_SAFE_NO_PAD
                .decode(&base64)
                .unwrap(),
            expected
        );
        let closed = send_file_stream(
            &mut harness,
            "rp-2x",
            "file_stream_close",
            json!({ "handleId": handle_id }),
        )
        .await;
        assert_eq!(closed["type"], "data_response", "{closed:?}");
    }

    #[tokio::test]
    async fn terminal_commands_route_over_v2_to_the_manager() {
        use tokio_tungstenite::tungstenite::Message;
        let (host, mut harness, temp) = desktop_harness("terminal", None).await;
        let manager = Arc::new(crate::terminal_manager::TerminalManager::new(
            crate::terminal_registry::TerminalRegistry::new(4),
            crate::terminal_state_store::TerminalStateStore::new(temp.join("terminal-state")),
        ));
        host.set_terminal_manager(manager);
        let terminal = |payload: Value, request_id: &str| {
            json!({
                "type": "terminal_command", "requestId": request_id,
                "workspaceGeneration": 1, "payload": payload
            })
            .to_string()
        };
        harness
            .socket
            .send(Message::Text(terminal(
                json!({ "type": "terminal_list" }),
                "term-1",
            )))
            .await
            .unwrap();
        let listed: Value = serde_json::from_str(
            harness
                .socket
                .next()
                .await
                .unwrap()
                .unwrap()
                .to_text()
                .unwrap(),
        )
        .unwrap();
        assert_eq!(listed["type"], "terminal_listed", "{listed}");
        assert_eq!(listed["requestId"], "term-1");

        harness
            .socket
            .send(Message::Text(terminal(
                json!({ "type": "terminal_nonsense" }),
                "term-2",
            )))
            .await
            .unwrap();
        let failed: Value = serde_json::from_str(
            harness
                .socket
                .next()
                .await
                .unwrap()
                .unwrap()
                .to_text()
                .unwrap(),
        )
        .unwrap();
        assert_eq!(failed["type"], "terminal_command_failed", "{failed}");
        assert_eq!(failed["requestId"], "term-2");
        let _ = harness.socket.close(None).await;
        host.stop();
        let _ = fs::remove_dir_all(temp);
    }

    #[tokio::test]
    async fn data_requests_are_not_blocked_by_slow_host_requests() {
        use std::time::Duration;
        use tokio_tungstenite::tungstenite::Message;

        let (host, mut harness, temp) = desktop_harness("data-priority", None).await;
        host.set_control_handler(Arc::new(|_, _, _| {
            Box::pin(async move {
                // Far above the data budget below: the assertion is that the
                // data answer arrives FIRST, and a 300 ms gap is smaller than
                // the scheduling noise of a loaded host.
                tokio::time::sleep(Duration::from_secs(5)).await;
                Ok(json!({ "delayed": true }))
            })
        }));
        harness
            .socket
            .send(Message::Text(
                json!({
                    "type": "host_request", "protocolVersion": 2, "requestId": "slow-host",
                    "operation": "slow_test_operation", "args": {}
                })
                .to_string(),
            ))
            .await
            .unwrap();
        harness
            .socket
            .send(Message::Text(
                json!({
                    "type": "data_request", "protocolVersion": 2, "requestId": "sidebar-count",
                    "operation": "workspace_sessions", "workspaceId": harness.workspace_id,
                    "countOnly": true
                })
                .to_string(),
            ))
            .await
            .unwrap();

        // Ordering, not a wall clock: the first frame back must be the data
        // answer. The budget only has to sit below the slow operation's delay
        // (5 s) and above what a loaded host needs to serve the data path.
        let response = tokio::time::timeout(Duration::from_secs(2), harness.socket.next())
            .await
            .expect("sidebar count must not wait for slow host request")
            .expect("socket stays open")
            .expect("websocket frame");
        let response: Value = serde_json::from_str(response.to_text().unwrap()).unwrap();
        assert_eq!(response["type"], "data_response", "{response}");
        assert_eq!(response["requestId"], "sidebar-count", "{response}");
        assert_eq!(response["operation"], "workspace_sessions", "{response}");
        assert_eq!(response["sessions"], json!([]), "{response}");

        let _ = harness.socket.close(None).await;
        host.stop();
        let _ = fs::remove_dir_all(temp);
    }

    #[tokio::test]
    async fn workspace_sessions_data_plane_returns_scanned_entries() {
        use tokio_tungstenite::tungstenite::Message;
        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let outer = std::env::temp_dir().join(format!("picot-sessions-{nonce}"));
        let session_root = outer.join("sessions");
        fs::create_dir_all(&session_root).unwrap();

        // The bucket is an explicit value returned by Pi in this fixture;
        // Picot must not derive it from the workspace path.
        let (host, mut harness, temp) =
            desktop_harness("sessions", Some(session_root.clone())).await;
        let canonical = fs::canonicalize(temp.join("workspace")).unwrap();
        let bucket_name = "--pi-returned-session-bucket--";
        let bucket = session_root.join(bucket_name);
        host.state
            .data
            .record_pi_session_bucket(
                &harness.workspace_id,
                "/pi/sessions/--pi-returned-session-bucket--/session.jsonl",
            )
            .unwrap();
        fs::create_dir_all(&bucket).unwrap();
        fs::write(
            bucket.join("2026-09-01T00-00-00-000Z_sess-1.jsonl"),
            format!(
                "{{\"type\":\"session\",\"id\":\"sess-1\",\"timestamp\":\"2026-09-01T00:00:00Z\",\"cwd\":\"{cwd}\"}}\n\
                 {{\"type\":\"session_info\",\"name\":\"History probe\"}}\n\
                 {{\"type\":\"message\",\"message\":{{\"role\":\"user\",\"content\":\"hello history\"}}}}\n",
                cwd = canonical.to_string_lossy().replace('\\', "\\\\")
            ),
        )
        .unwrap();

        harness
            .socket
            .send(Message::Text(
                json!({
                    "type": "data_request", "protocolVersion": 2, "requestId": "data-1",
                    "operation": "workspace_sessions",
                    "workspaceId": harness.workspace_id
                })
                .to_string(),
            ))
            .await
            .unwrap();
        let response: Value = serde_json::from_str(
            harness
                .socket
                .next()
                .await
                .unwrap()
                .unwrap()
                .to_text()
                .unwrap(),
        )
        .unwrap();
        assert_eq!(response["type"], "data_response", "{response}");
        assert_eq!(response["operation"], "workspace_sessions");
        let sessions = response["sessions"].as_array().expect("sessions array");
        assert_eq!(sessions.len(), 1, "{response}");
        assert_eq!(sessions[0]["id"], "sess-1");
        assert_eq!(sessions[0]["name"], "History probe");
        assert_eq!(sessions[0]["firstMessage"], "hello history");
        assert_eq!(response["sessionCount"], 1);

        harness
            .socket
            .send(Message::Text(
                json!({
                    "type": "data_request", "protocolVersion": 2, "requestId": "data-count",
                    "operation": "workspace_sessions", "workspaceId": harness.workspace_id,
                    "countOnly": true
                })
                .to_string(),
            ))
            .await
            .unwrap();
        let count_only: Value = serde_json::from_str(
            harness
                .socket
                .next()
                .await
                .unwrap()
                .unwrap()
                .to_text()
                .unwrap(),
        )
        .unwrap();
        assert_eq!(count_only["sessionCount"], 1);
        assert_eq!(count_only["sessions"], json!([]));
        let _ = harness.socket.close(None).await;
        host.stop();
        let _ = fs::remove_dir_all(temp);
        let _ = fs::remove_dir_all(outer);
    }

    #[tokio::test]
    #[ignore = "real host-origin + embedded Pi smoke; run via scripts/smoke-host-origin-p3.mjs"]
    async fn native_smoke_host_origin_p3() {
        use crate::native_pi_manager::NativeRuntimeType;
        use crate::pi_launch::native_launch_spec_for;
        use std::time::Duration;
        use tokio_tungstenite::tungstenite::Message;

        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let temp = std::env::temp_dir().join(format!("picot-host-origin-p3-{nonce}"));
        let workspace = temp.join("workspace");
        fs::create_dir_all(&workspace).unwrap();
        let public = std::path::PathBuf::from(env!("PICOT_SRC_TAURI_DIR"))
            .join("..")
            .join("public");
        let metadata = Arc::new(Mutex::new(
            MetadataStore::open(&temp.join("picot.sqlite3")).unwrap(),
        ));
        let auth = Arc::new(Mutex::new(RemoteAuth::new(Arc::clone(&metadata))));
        let runtimes = NativePiManager::new(32);
        let registry = Arc::new(crate::window_owner::WindowOwnerRegistry::default());
        let host = HostServer::start(public.clone(), runtimes.clone(), auth, metadata)
            .await
            .expect("host server starts");
        let (owner, capability) = registry
            .create_owner_with_workspace(
                "p3-smoke-window".into(),
                workspace.clone(),
                0,
                host.origin().into(),
                Some("p3-workspace".into()),
                crate::window_owner::TemporaryKind::DefaultStartup,
            )
            .unwrap();
        host.set_owner_registry(registry);
        let target = RuntimeTarget::with_owner(
            "p3-workspace",
            "p3-session",
            format!("p3-instance-{nonce}"),
            owner.as_str(),
            0,
        );
        let spec = native_launch_spec_for(&public, NativeRuntimeType::Primary, &workspace, None)
            .expect("native launch spec resolves embedded Pi");
        runtimes
            .spawn(target.clone(), spec)
            .expect("embedded Pi spawns");

        if let Some(output_path) = std::env::var_os("PICOT_P3_PERF_OUTPUT") {
            let samples = std::env::var("PICOT_P3_PERF_SAMPLES")
                .ok()
                .and_then(|value| value.parse::<usize>().ok())
                .filter(|value| *value > 0)
                .unwrap_or(20);
            let warmup = std::env::var("PICOT_P3_PERF_WARMUP")
                .ok()
                .and_then(|value| value.parse::<usize>().ok())
                .unwrap_or(3);
            let client = reqwest::Client::builder().no_proxy().build().unwrap();
            let shell_url = format!(
                "{}/workspaces/{}/sessions/{}",
                host.origin(),
                target.workspace_id,
                target.session_id
            );
            let capability_url = format!(
                "{}/v2/bootstrap?workspaceId={}&sessionId={}",
                host.origin(),
                target.workspace_id,
                target.session_id
            );
            let shell_start = std::time::Instant::now();
            let shell_status = client.get(&shell_url).send().await.unwrap().status();
            let shell_ms = shell_start.elapsed().as_secs_f64() * 1000.0;
            let bootstrap_start = std::time::Instant::now();
            let bootstrap_status = client
                .get(&capability_url)
                .header("x-picot-desktop-capability", &capability)
                .send()
                .await
                .unwrap()
                .status();
            let bootstrap_ms = bootstrap_start.elapsed().as_secs_f64() * 1000.0;
            assert!(shell_status.is_success() && bootstrap_status.is_success());
            // nosemgrep: javascript.lang.security.detect-insecure-websocket.detect-insecure-websocket -- test connects only to HostServer's loopback origin
            let ws_url = host.origin().replacen("http://", "ws://", 1) + "/v2/ws";
            let (mut socket, _) = tokio_tungstenite::connect_async(ws_url).await.unwrap();
            socket
                .send(Message::Text(
                    json!({
                        "type": "hello", "protocolVersion": 2, "clientType": "desktop",
                        "clientId": "p3-perf-window", "desktopCapability": capability
                    })
                    .to_string(),
                ))
                .await
                .unwrap();
            let _: Value =
                serde_json::from_str(socket.next().await.unwrap().unwrap().to_text().unwrap())
                    .unwrap();
            socket
                .send(Message::Text(
                    json!({
                        "type": "runtime_subscribe", "requestId": "perf-sub", "target": target
                    })
                    .to_string(),
                ))
                .await
                .unwrap();
            let _: Value =
                serde_json::from_str(socket.next().await.unwrap().unwrap().to_text().unwrap())
                    .unwrap();
            let mut snapshot_ms = Vec::with_capacity(samples);
            let mut prompt_ms = Vec::with_capacity(samples);
            for index in 0..(warmup + samples) {
                let snapshot_started = std::time::Instant::now();
                let snapshot_id = format!("perf-snapshot-{index}");
                socket
                    .send(Message::Text(
                        json!({
                            "type": "runtime_snapshot_request", "requestId": snapshot_id,
                            "target": target.clone()
                        })
                        .to_string(),
                    ))
                    .await
                    .unwrap();
                let snapshot = loop {
                    let frame: Value = serde_json::from_str(
                        tokio::time::timeout(Duration::from_secs(30), socket.next())
                            .await
                            .unwrap()
                            .unwrap()
                            .unwrap()
                            .to_text()
                            .unwrap(),
                    )
                    .unwrap();
                    if frame["type"] == "runtime_snapshot" && frame["requestId"] == snapshot_id {
                        break snapshot_started.elapsed().as_secs_f64() * 1000.0;
                    }
                };
                let prompt_started = std::time::Instant::now();
                let prompt_id = format!("perf-prompt-{index}");
                socket
                    .send(Message::Text(
                        json!({
                            "type": "runtime_request", "requestId": prompt_id,
                            "idempotencyKey": prompt_id, "target": target.clone(),
                            "command": { "type": "prompt", "message": "Reply with one short word." }
                        })
                        .to_string(),
                    ))
                    .await
                    .unwrap();
                let prompt = loop {
                    let frame: Value = serde_json::from_str(
                        tokio::time::timeout(Duration::from_secs(30), socket.next())
                            .await
                            .unwrap()
                            .unwrap()
                            .unwrap()
                            .to_text()
                            .unwrap(),
                    )
                    .unwrap();
                    if frame["type"] == "runtime_event" {
                        break prompt_started.elapsed().as_secs_f64() * 1000.0;
                    }
                };
                {
                    socket.send(Message::Text(json!({
                        "type": "runtime_request", "requestId": format!("perf-abort-{index}"),
                        "target": target.clone(), "command": { "type": "abort" }
                    }).to_string())).await.unwrap();
                    loop {
                        let frame: Value = serde_json::from_str(
                            socket.next().await.unwrap().unwrap().to_text().unwrap(),
                        )
                        .unwrap();
                        if frame["type"] == "runtime_response"
                            && frame["requestId"] == format!("perf-abort-{index}")
                        {
                            break;
                        }
                    }
                }
                if index >= warmup {
                    snapshot_ms.push(snapshot);
                    prompt_ms.push(prompt);
                }
            }
            fs::write(
                output_path,
                serde_json::to_vec_pretty(&json!({
                    "samples": samples, "warmup": warmup,
                    "shellMs": shell_ms, "bootstrapMs": bootstrap_ms,
                    "snapshotMs": snapshot_ms, "promptToFirstEventMs": prompt_ms
                }))
                .unwrap(),
            )
            .unwrap();
            let _ = socket.close(None).await;
            runtimes.stop(&target).expect("perf runtime stops");
            host.stop();
            let _ = fs::remove_dir_all(temp);
            return;
        }

        // Optional browser harness rendezvous. The Rust test owns real HostServer
        // and embedded Pi; a separate real Chromium process drives browser APIs.
        if let Some(handshake_path) = std::env::var_os("PICOT_P3_BROWSER_HANDSHAKE") {
            let handshake = json!({
                "origin": host.origin(),
                "capability": capability,
                "workspaceId": target.workspace_id,
                "sessionId": target.session_id,
                "owner": owner.as_str(),
            });
            fs::write(handshake_path, serde_json::to_vec(&handshake).unwrap()).unwrap();
            let done_path =
                std::env::var_os("PICOT_P3_BROWSER_DONE").expect("browser harness done path");
            let deadline = std::time::Instant::now() + Duration::from_secs(120);
            while !std::path::Path::new(&done_path).exists() {
                assert!(
                    std::time::Instant::now() < deadline,
                    "browser harness timed out"
                );
                tokio::time::sleep(Duration::from_millis(100)).await;
            }
        }

        let client = reqwest::Client::builder().no_proxy().build().unwrap();
        let shell = client
            .get(format!(
                "{}/workspaces/{}/sessions/{}",
                host.origin(),
                target.workspace_id,
                target.session_id
            ))
            .send()
            .await
            .unwrap();
        assert!(
            shell.status().is_success(),
            "host shell status={}",
            shell.status()
        );
        assert!(shell.text().await.unwrap().contains("<base href="));
        let bootstrap = client
            .get(format!(
                "{}/v2/bootstrap?workspaceId={}&sessionId={}",
                host.origin(),
                target.workspace_id,
                target.session_id
            ))
            .header("x-picot-desktop-capability", &capability)
            .send()
            .await
            .unwrap();
        let bootstrap_status = bootstrap.status();
        let bootstrap_body = bootstrap.text().await.unwrap();
        assert!(
            bootstrap_status.is_success(),
            "bootstrap status={bootstrap_status} body={bootstrap_body}"
        );
        assert_eq!(
            serde_json::from_str::<RuntimeTarget>(&bootstrap_body).unwrap(),
            target
        );
        assert_eq!(
            client
                .get(format!("{}/ws", host.origin()))
                .send()
                .await
                .unwrap()
                .status(),
            reqwest::StatusCode::NOT_FOUND
        );
        assert_eq!(
            client
                .get(format!(
                    "{}/v2/bootstrap?workspaceId=other&sessionId=s",
                    host.origin()
                ))
                .header("x-picot-desktop-capability", &capability)
                .send()
                .await
                .unwrap()
                .status(),
            reqwest::StatusCode::FORBIDDEN
        );
        assert_eq!(
            client
                .get(format!(
                    "{}/v2/bootstrap?workspaceId={}&sessionId={}",
                    host.origin(),
                    target.workspace_id,
                    target.session_id
                ))
                .send()
                .await
                .unwrap()
                .status(),
            reqwest::StatusCode::UNAUTHORIZED
        );

        // nosemgrep: javascript.lang.security.detect-insecure-websocket.detect-insecure-websocket -- test connects only to HostServer's loopback origin
        let ws_url = host.origin().replacen("http://", "ws://", 1) + "/v2/ws";
        let (mut socket, _) = tokio_tungstenite::connect_async(ws_url).await.unwrap();
        socket
            .send(Message::Text(
                json!({
                    "type": "hello", "protocolVersion": 2, "clientType": "desktop",
                    "clientId": "p3-smoke-window", "desktopCapability": capability
                })
                .to_string(),
            ))
            .await
            .unwrap();
        let ack: Value = serde_json::from_str(
            tokio::time::timeout(Duration::from_secs(30), socket.next())
                .await
                .unwrap()
                .unwrap()
                .unwrap()
                .to_text()
                .unwrap(),
        )
        .unwrap();
        assert_eq!(ack["type"], "hello_ack");
        socket
            .send(Message::Text(
                json!({
                    "type": "runtime_subscribe", "requestId": "sub-1", "target": target
                })
                .to_string(),
            ))
            .await
            .unwrap();
        let subscribed: Value =
            serde_json::from_str(socket.next().await.unwrap().unwrap().to_text().unwrap()).unwrap();
        assert_eq!(subscribed["type"], "runtime_subscribed");
        socket
            .send(Message::Text(
                json!({
                    "type": "runtime_snapshot_request", "requestId": "state-1", "target": target
                })
                .to_string(),
            ))
            .await
            .unwrap();
        let response = loop {
            let frame: Value = serde_json::from_str(
                tokio::time::timeout(Duration::from_secs(30), socket.next())
                    .await
                    .unwrap()
                    .unwrap()
                    .unwrap()
                    .to_text()
                    .unwrap(),
            )
            .unwrap();
            if frame["type"] == "runtime_snapshot" && frame["requestId"] == "state-1" {
                break frame;
            }
        };
        assert_eq!(
            response["type"], "runtime_snapshot",
            "read-only snapshot response: {response}"
        );
        assert_eq!(response["requestId"], "state-1");
        assert!(response["state"].is_object());
        assert!(
            response["state"].get("stats").is_none(),
            "snapshot must not fetch stats before an active session is confirmed: {response}"
        );
        let snapshot_sequence = response["sequence"].as_u64().unwrap();

        // Drive one real prompt through HostServer → native bridge → embedded Pi.
        // No model result is required: the accepted response plus first runtime
        // event proves prompt dispatch and event forwarding without asserting
        // provider-specific text.
        socket
            .send(Message::Text(
                json!({
                    "type": "runtime_request", "requestId": "prompt-1",
                    "idempotencyKey": "p3-prompt-1", "target": target,
                    "command": { "type": "prompt", "message": "Reply with one short word." }
                })
                .to_string(),
            ))
            .await
            .unwrap();
        let mut prompt_response = None;
        let mut first_event_sequence = None;
        for _ in 0..16 {
            let frame: Value = serde_json::from_str(
                tokio::time::timeout(Duration::from_secs(30), socket.next())
                    .await
                    .unwrap()
                    .unwrap()
                    .unwrap()
                    .to_text()
                    .unwrap(),
            )
            .unwrap();
            if frame["type"] == "runtime_response" && frame["requestId"] == "prompt-1" {
                prompt_response = Some(frame);
                break;
            }
            if frame["type"] == "runtime_event" {
                first_event_sequence = frame["sequence"].as_u64();
            }
        }
        let prompt_response = prompt_response.expect("prompt response must arrive");
        assert_eq!(
            prompt_response["type"], "runtime_response",
            "prompt response: {prompt_response}"
        );
        assert_eq!(prompt_response["requestId"], "prompt-1");
        assert!(matches!(
            prompt_response["acceptance"].as_str(),
            Some("accepted_pending" | "duplicate_pending" | "duplicate_completed")
        ));

        assert!(
            first_event_sequence.is_some(),
            "prompt must produce runtime event"
        );
        // Bare abort (pi's command carries no turnId): the running turn stops.
        socket
            .send(Message::Text(
                json!({
                    "type": "runtime_request", "requestId": "abort-1", "target": target,
                    "command": { "type": "abort" }
                })
                .to_string(),
            ))
            .await
            .unwrap();
        let abort_response: Value = serde_json::from_str(
            tokio::time::timeout(Duration::from_secs(30), socket.next())
                .await
                .unwrap()
                .unwrap()
                .unwrap()
                .to_text()
                .unwrap(),
        )
        .unwrap();
        assert_eq!(
            abort_response["type"], "runtime_response",
            "abort response: {abort_response}"
        );
        assert_eq!(abort_response["requestId"], "abort-1");
        assert_ne!(abort_response["response"]["disposition"], "stale_turn");

        // Reconnect on same authorized owner, then hydrate from authoritative snapshot.
        let _ = socket.close(None).await;
        let (mut reconnected, _) = tokio_tungstenite::connect_async(
            // nosemgrep: javascript.lang.security.detect-insecure-websocket.detect-insecure-websocket -- test connects only to HostServer's loopback origin
            host.origin().replacen("http://", "ws://", 1) + "/v2/ws",
        )
        .await
        .unwrap();
        reconnected
            .send(Message::Text(
                json!({
                    "type": "hello", "protocolVersion": 2, "clientType": "desktop",
                    "clientId": "p3-smoke-window-reconnect", "desktopCapability": capability
                })
                .to_string(),
            ))
            .await
            .unwrap();
        let reconnect_ack: Value = serde_json::from_str(
            tokio::time::timeout(Duration::from_secs(30), reconnected.next())
                .await
                .unwrap()
                .unwrap()
                .unwrap()
                .to_text()
                .unwrap(),
        )
        .unwrap();
        assert_eq!(reconnect_ack["type"], "hello_ack");
        reconnected
            .send(Message::Text(
                json!({
                    "type": "runtime_subscribe", "requestId": "sub-reconnect", "target": target
                })
                .to_string(),
            ))
            .await
            .unwrap();
        let subscribed: Value = serde_json::from_str(
            reconnected
                .next()
                .await
                .unwrap()
                .unwrap()
                .to_text()
                .unwrap(),
        )
        .unwrap();
        assert_eq!(subscribed["type"], "runtime_subscribed");
        reconnected
            .send(Message::Text(json!({
                "type": "runtime_snapshot_request", "requestId": "state-reconnect", "target": target
            }).to_string()))
            .await.unwrap();
        let reconnect_snapshot = loop {
            let frame: Value = serde_json::from_str(
                tokio::time::timeout(Duration::from_secs(30), reconnected.next())
                    .await
                    .unwrap()
                    .unwrap()
                    .unwrap()
                    .to_text()
                    .unwrap(),
            )
            .unwrap();
            if frame["type"] == "runtime_snapshot" && frame["requestId"] == "state-reconnect" {
                break frame;
            }
        };
        assert_eq!(reconnect_snapshot["type"], "runtime_snapshot");
        assert_eq!(reconnect_snapshot["requestId"], "state-reconnect");
        assert!(reconnect_snapshot["sequence"].as_u64().unwrap() >= snapshot_sequence);
        assert!(first_event_sequence
            .is_none_or(|sequence| reconnect_snapshot["sequence"].as_u64().unwrap() >= sequence));
        let _ = reconnected.close(None).await;
        runtimes.stop(&target).expect("smoke runtime stops");
        host.stop();
        let _ = fs::remove_dir_all(temp);
    }

    #[test]
    fn dialog_response_policy_requires_owner_desktop_class() {
        let owner = crate::window_owner::OwnerId::from_string("owner".into());
        let desktop = HostClientContext::desktop(
            "desktop",
            owner,
            crate::window_owner::OwnerWorkspaceSnapshot::Registered {
                wid: "workspace".into(),
                root: "/workspace".into(),
                generation: 3,
            },
        );
        assert!(dialog_response_allowed(Some(&desktop), Some("owner")));
        assert!(!dialog_response_allowed(
            Some(&HostClientContext::remote("remote")),
            Some("owner")
        ));
        assert!(!dialog_response_allowed(
            Some(&HostClientContext::public("browser")),
            Some("owner")
        ));
        assert!(!dialog_response_allowed(Some(&desktop), None));
        assert!(!dialog_response_allowed(
            Some(&desktop),
            Some("other-owner")
        ));
        let other = HostClientContext::desktop(
            "other",
            crate::window_owner::OwnerId::from_string("other-owner".into()),
            crate::window_owner::OwnerWorkspaceSnapshot::Registered {
                wid: "workspace".into(),
                root: "/workspace".into(),
                generation: 3,
            },
        );
        assert!(!dialog_response_allowed(Some(&other), Some("owner")));
    }

    #[test]
    fn host_bind_address_is_loopback_only() {
        // Task 6 / plan B5: the bind policy is a loopback constant, not a
        // preference. The end-to-end proof lives in
        // `tests/daemon_boot.rs::persisted_lan_preference_leaves_both_listeners_loopback_only`
        // (a real listener, real bound address); this is the cheap guard that
        // fails the moment someone edits the constant.
        assert!(super::BIND_ADDRESS.is_loopback());
    }

    #[tokio::test]
    async fn retained_routes_have_complete_auth_method_and_limit_contract() {
        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let temp = std::env::temp_dir().join(format!("picot-host-api-contract-{nonce}"));
        let workspace_a = temp.join("workspace-a");
        let workspace_b = temp.join("workspace-b");
        fs::create_dir_all(&workspace_a).unwrap();
        fs::create_dir_all(&workspace_b).unwrap();
        fs::write(workspace_a.join("note.txt"), "contract").unwrap();
        let public = temp.join("public");
        fs::create_dir_all(&public).unwrap();
        fs::write(public.join("index.html"), "Picot").unwrap();
        let metadata = Arc::new(Mutex::new(
            MetadataStore::open(&temp.join("picot.sqlite3")).unwrap(),
        ));
        let (workspace_a_id, workspace_b_id) = {
            let store = metadata.lock().unwrap();
            let a = store.add_workspace(&workspace_a).unwrap().0.workspace_id;
            let b = store.add_workspace(&workspace_b).unwrap().0.workspace_id;
            (a, b)
        };
        assert_ne!(workspace_a_id, workspace_b_id);
        let auth = Arc::new(Mutex::new(RemoteAuth::new(Arc::clone(&metadata))));
        let registry = Arc::new(crate::window_owner::WindowOwnerRegistry::default());
        let host = HostServer::start(public, NativePiManager::new(32), auth, metadata)
            .await
            .unwrap();
        let (owner_a, capability_a) = registry
            .create_owner_with_workspace(
                "contract-a".into(),
                workspace_a,
                0,
                host.origin().into(),
                Some(workspace_a_id.clone()),
                crate::window_owner::TemporaryKind::DefaultStartup,
            )
            .unwrap();
        let (_owner_b, capability_b) = registry
            .create_owner_with_workspace(
                "contract-b".into(),
                workspace_b,
                0,
                host.origin().into(),
                Some(workspace_b_id.clone()),
                crate::window_owner::TemporaryKind::DefaultStartup,
            )
            .unwrap();
        host.set_owner_registry(registry);
        let client = reqwest::Client::builder().no_proxy().build().unwrap();

        // Health/version are deliberately public host metadata. They must not
        // accidentally inherit workspace authorization, but remain GET-only.
        for route in ["/health", "/api/health", "/api/pi-version"] {
            let response = client
                .get(format!("{}{}", host.origin(), route))
                .send()
                .await
                .unwrap();
            assert!(response.status().is_success(), "route={route}");
            let response = client
                .post(format!("{}{}", host.origin(), route))
                .send()
                .await
                .unwrap();
            assert_eq!(
                response.status(),
                reqwest::StatusCode::METHOD_NOT_ALLOWED,
                "route={route}"
            );
        }

        let retained = [
            ("/api/files?workspaceId=", "files"),
            ("/api/sessions?workspaceId=", "sessions"),
            ("/api/search?workspaceId=", "search"),
            ("/api/cost-dashboard?workspaceId=", "cost-dashboard"),
        ];
        for (prefix, name) in retained {
            let route_a = if name == "files" {
                format!("{prefix}{workspace_a_id}&path=.")
            } else if name == "search" {
                format!("{prefix}{workspace_a_id}&q=contract")
            } else {
                format!("{prefix}{workspace_a_id}")
            };
            let url = |route: &str| format!("{}{}", host.origin(), route);

            let missing = client.get(url(&route_a)).send().await.unwrap();
            assert_eq!(
                missing.status(),
                reqwest::StatusCode::UNAUTHORIZED,
                "route={name}"
            );
            assert_eq!(
                missing.json::<Value>().await.unwrap()["error"]["code"],
                "unauthenticated"
            );

            let wrong_owner = client
                .get(url(&route_a))
                .header("x-picot-desktop-capability", &capability_b)
                .send()
                .await
                .unwrap();
            let wrong_owner_status = wrong_owner.status();
            let wrong_owner_body = wrong_owner.text().await.unwrap();
            assert_eq!(
                wrong_owner_status,
                reqwest::StatusCode::FORBIDDEN,
                "route={name} body={wrong_owner_body}"
            );
            assert_eq!(
                serde_json::from_str::<Value>(&wrong_owner_body).unwrap()["error"]["code"],
                "unauthorized_target"
            );

            let wrong_workspace = if name == "files" {
                format!("{prefix}{workspace_b_id}&path=.")
            } else if name == "search" {
                format!("{prefix}{workspace_b_id}&q=contract")
            } else {
                format!("{prefix}{workspace_b_id}")
            };
            let wrong_workspace = client
                .get(url(&wrong_workspace))
                .header("x-picot-desktop-capability", &capability_a)
                .send()
                .await
                .unwrap();
            assert_eq!(
                wrong_workspace.status(),
                reqwest::StatusCode::FORBIDDEN,
                "route={name}"
            );
            assert_eq!(
                wrong_workspace.json::<Value>().await.unwrap()["error"]["code"],
                "unauthorized_target"
            );

            let valid = client
                .get(url(&route_a))
                .header("x-picot-desktop-capability", &capability_a)
                .send()
                .await
                .unwrap();
            assert!(valid.status().is_success(), "route={name}");

            let method = client
                .post(url(&route_a))
                .header("x-picot-desktop-capability", &capability_a)
                .send()
                .await
                .unwrap();
            // Retained compatibility routes are read-only GET routes.
            assert_eq!(
                method.status(),
                reqwest::StatusCode::METHOD_NOT_ALLOWED,
                "route={name}"
            );
        }

        // Body limits apply before handler dispatch on a body-bearing route;
        // retained GET routes remain method-rejected without reading a body.
        let oversized = client
            .post(format!("{}/v2/auth/exchange", host.origin()))
            .header("content-type", "application/json")
            .body(vec![b'x'; 2 * 1024 * 1024])
            .send()
            .await;
        assert!(
            oversized.is_err()
                || oversized.unwrap().status() == reqwest::StatusCode::PAYLOAD_TOO_LARGE,
            "HTTP body limit must reject oversized input"
        );

        assert_eq!(owner_a.as_str().len(), 32);
        host.stop();
        remove_temp_dir(&temp);
    }

    #[tokio::test]
    async fn legacy_api_routes_require_owner_capability_and_unknown_routes_fail_closed() {
        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let temp = std::env::temp_dir().join(format!("picot-host-api-auth-{nonce}"));
        let public = temp.join("public");
        fs::create_dir_all(&public).unwrap();
        fs::write(public.join("index.html"), "Picot").unwrap();
        let metadata = Arc::new(Mutex::new(
            MetadataStore::open(&temp.join("picot.sqlite3")).unwrap(),
        ));
        let auth = Arc::new(Mutex::new(RemoteAuth::new(Arc::clone(&metadata))));
        let host = HostServer::start(public, NativePiManager::new(32), auth, metadata)
            .await
            .unwrap();
        let client = reqwest::Client::builder().no_proxy().build().unwrap();
        // Every retained existing-shell route must enforce the same desktop
        // capability boundary. Keep this list in lockstep with the router
        // registrations above; a new retained route without this assertion is
        // an accidental unauthenticated compatibility surface.
        for route in [
            "/api/files?workspaceId=w",
            "/api/sessions?workspaceId=w",
            "/api/search?workspaceId=w&q=ab",
            "/api/cost-dashboard?workspaceId=w",
        ] {
            let response = client
                .get(format!("{}{}", host.origin(), route))
                .send()
                .await
                .unwrap();
            assert_eq!(
                response.status(),
                reqwest::StatusCode::UNAUTHORIZED,
                "retained route must require capability: {route}"
            );
            let body: Value = response.json().await.unwrap();
            assert_eq!(body["error"]["code"], "unauthenticated", "route={route}");
        }

        // D8 (2026-08-29): /api/rpc is retired with an explicit 410 Gone +
        // deprecation header + anonymous client-class hit counting.
        let rpc_gone = client
            .get(format!("{}/api/rpc", host.origin()))
            .send()
            .await
            .unwrap();
        assert_eq!(rpc_gone.status(), reqwest::StatusCode::GONE);
        assert_eq!(
            rpc_gone
                .headers()
                .get("deprecation")
                .and_then(|value| value.to_str().ok()),
            Some("true")
        );
        let rpc_body: Value = rpc_gone.json().await.unwrap();
        assert_eq!(rpc_body["error"]["code"], "gone");
        assert!(rpc_body["removalNotice"].is_string());
        assert!(rpc_body["clientClass"].is_string());
        let rpc_gone_post = client
            .post(format!("{}/api/rpc", host.origin()))
            .send()
            .await
            .unwrap();
        assert_eq!(rpc_gone_post.status(), reqwest::StatusCode::GONE);

        // P6 scope removal: /api/super-agent/tasks is 410 Gone (retired).
        let sa_gone = client
            .get(format!("{}/api/super-agent/tasks", host.origin()))
            .send()
            .await
            .unwrap();
        assert_eq!(sa_gone.status(), reqwest::StatusCode::GONE);

        // Unretained routes without a migration path fail closed (404).
        for route in ["/api/not-retained"] {
            for request in [
                client.get(format!("{}{}", host.origin(), route)),
                client.post(format!("{}{}", host.origin(), route)),
            ] {
                let response = request.send().await.unwrap();
                assert_eq!(
                    response.status(),
                    reqwest::StatusCode::NOT_FOUND,
                    "route={route}"
                );
                let body: Value = response.json().await.unwrap();
                assert_eq!(
                    body["error"]["code"], "unimplemented_route",
                    "route={route}"
                );
            }
        }
        host.stop();
        remove_temp_dir(&temp);
    }

    #[tokio::test]
    async fn serves_health_and_static_assets_from_one_origin() {
        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let temp = std::env::temp_dir().join(format!("picot-host-{nonce}"));
        let public = temp.join("public");
        fs::create_dir_all(&public).unwrap();
        fs::write(public.join("index.html"), "<h1>Picot native host</h1>").unwrap();
        let metadata = Arc::new(Mutex::new(
            MetadataStore::open(&temp.join("picot.sqlite3")).unwrap(),
        ));
        let auth = Arc::new(Mutex::new(RemoteAuth::new(Arc::clone(&metadata))));
        let host = HostServer::start(public, NativePiManager::new(32), auth, metadata)
            .await
            .unwrap();

        let client = reqwest::Client::builder().no_proxy().build().unwrap();
        let health_response = client
            .get(format!("{}/health", host.origin()))
            .send()
            .await
            .unwrap();
        assert!(health_response.status().is_success());
        let health: serde_json::Value =
            serde_json::from_str(&health_response.text().await.unwrap()).unwrap();
        assert_eq!(health["status"], "ok");
        assert_eq!(health["protocolVersion"].as_u64(), Some(2));
        assert!(health["piVersion"].as_str().is_some());
        let index = client
            .get(format!("{}/app/settings", host.origin()))
            .send()
            .await
            .unwrap()
            .text()
            .await
            .unwrap();
        assert!(index.contains("Picot native host"));

        host.stop();
        remove_temp_dir(&temp);
    }

    #[tokio::test]
    async fn serves_static_assets_under_a_content_fingerprinted_path() {
        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let temp = std::env::temp_dir().join(format!("picot-host-versioned-{nonce}"));
        let public = temp.join("public");
        fs::create_dir_all(public.join("native")).unwrap();
        fs::write(
            public.join("index.html"),
            "<html><head><base href=\"/\" /></head><body>Picot</body></html>",
        )
        .unwrap();
        fs::write(public.join("native/app.js"), "export const marker = 1;").unwrap();
        let metadata = Arc::new(Mutex::new(
            MetadataStore::open(&temp.join("picot.sqlite3")).unwrap(),
        ));
        let auth = Arc::new(Mutex::new(RemoteAuth::new(Arc::clone(&metadata))));
        let host = HostServer::start(public.clone(), NativePiManager::new(32), auth, metadata)
            .await
            .unwrap();

        // The entry document's <base> should point at a `/v/<fingerprint>/`
        // path derived from the bundle contents, not the literal "/" that's
        // on disk — every relative script/import resolves under it.
        let client = reqwest::Client::builder().no_proxy().build().unwrap();
        let index = client
            .get(format!("{}/app/settings", host.origin()))
            .send()
            .await
            .unwrap()
            .text()
            .await
            .unwrap();
        let base_start = index.find("<base href=\"").unwrap() + "<base href=\"".len();
        let base_end = index[base_start..].find('"').unwrap();
        let base_href = &index[base_start..base_start + base_end];
        assert!(
            base_href.starts_with("/v/") && base_href.ends_with('/'),
            "expected a versioned base href, got {base_href:?}"
        );

        // The versioned path actually serves the underlying files.
        let app_js = client
            .get(format!("{}{}native/app.js", host.origin(), base_href))
            .send()
            .await
            .unwrap()
            .text()
            .await
            .unwrap();
        assert_eq!(app_js, "export const marker = 1;");

        host.stop();
        remove_temp_dir(&temp);
    }

    #[tokio::test]
    async fn sends_runtime_events_only_after_an_explicit_target_subscription() {
        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let temp = std::env::temp_dir().join(format!("picot-host-ws-{nonce}"));
        let public = temp.join("public");
        fs::create_dir_all(&public).unwrap();
        fs::write(public.join("index.html"), "Picot").unwrap();
        let metadata = Arc::new(Mutex::new(
            MetadataStore::open(&temp.join("picot.sqlite3")).unwrap(),
        ));
        let auth = Arc::new(Mutex::new(RemoteAuth::new(Arc::clone(&metadata))));
        let runtimes = NativePiManager::new(32);
        let registry = Arc::new(crate::window_owner::WindowOwnerRegistry::default());
        let (owner, capability) = registry
            .create_owner_with_workspace(
                "desktop-a".into(),
                temp.clone(),
                0,
                "http://127.0.0.1:1".into(),
                Some("workspace-a".into()),
                crate::window_owner::TemporaryKind::DefaultStartup,
            )
            .unwrap();
        let target =
            RuntimeTarget::with_owner("workspace-a", "session-a", "instance-a", owner.as_str(), 0);
        let mut fake = runtimes.register_in_memory(target.clone()).unwrap();
        let host = HostServer::start(public, runtimes, auth, metadata)
            .await
            .unwrap();
        host.set_owner_registry(registry);
        // nosemgrep: javascript.lang.security.detect-insecure-websocket.detect-insecure-websocket -- test connects only to HostServer's loopback origin
        let ws_url = host.origin().replace("http://", "ws://") + "/v2/ws";
        let (mut socket, _) = tokio_tungstenite::connect_async(ws_url).await.unwrap();
        socket
            .send(tokio_tungstenite::tungstenite::Message::Text(
                json!({
                    "type": "hello",
                    "protocolVersion": 2,
                    "clientType": "desktop",
                    "clientId": "desktop-a",
                    "desktopCapability": capability
                })
                .to_string(),
            ))
            .await
            .unwrap();
        socket.next().await.unwrap().unwrap();
        socket
            .send(tokio_tungstenite::tungstenite::Message::Text(
                json!({
                    "type": "runtime_subscribe",
                    "requestId": "subscribe-1",
                    "target": target,
                })
                .to_string(),
            ))
            .await
            .unwrap();
        socket.next().await.unwrap().unwrap();

        fake.write_frame(json!({ "type": "agent_start" }))
            .await
            .unwrap();
        let event = tokio::time::timeout(std::time::Duration::from_secs(1), socket.next())
            .await
            .expect("subscribed runtime event")
            .unwrap()
            .unwrap();
        let event: serde_json::Value = serde_json::from_str(event.to_text().unwrap()).unwrap();
        assert_eq!(event["type"], "runtime_event");
        assert_eq!(event["target"]["sessionId"], "session-a");
        assert_eq!(event["sequence"], 1);

        host.stop();
        remove_temp_dir(&temp);
    }

    #[tokio::test]
    async fn first_subscriber_cannot_claim_another_owners_extension_ui_response() {
        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let temp = std::env::temp_dir().join(format!("picot-host-dialog-owners-{nonce}"));
        let public = temp.join("public");
        let owner_b_root = temp.join("owner-b");
        fs::create_dir_all(&public).unwrap();
        fs::create_dir_all(&owner_b_root).unwrap();
        fs::write(public.join("index.html"), "Picot").unwrap();
        let metadata = Arc::new(Mutex::new(
            MetadataStore::open(&temp.join("picot.sqlite3")).unwrap(),
        ));
        let auth = Arc::new(Mutex::new(RemoteAuth::new(Arc::clone(&metadata))));
        let runtimes = NativePiManager::new(32);
        let registry = Arc::new(crate::window_owner::WindowOwnerRegistry::default());
        let (owner_a, capability_a) = registry
            .create_owner_with_workspace(
                "desktop-a".into(),
                temp.clone(),
                0,
                "http://127.0.0.1:1".into(),
                Some("workspace-a".into()),
                crate::window_owner::TemporaryKind::DefaultStartup,
            )
            .unwrap();
        let (owner_b, capability_b) = registry
            .create_owner_with_workspace(
                "desktop-b".into(),
                owner_b_root,
                0,
                "http://127.0.0.1:2".into(),
                Some("workspace-b".into()),
                crate::window_owner::TemporaryKind::DefaultStartup,
            )
            .unwrap();
        assert_ne!(owner_a, owner_b);
        let target = RuntimeTarget::with_owner(
            "workspace-b",
            "session-b",
            "instance-b",
            owner_b.as_str(),
            0,
        );
        let mut fake = runtimes.register_in_memory(target.clone()).unwrap();
        fake.write_frame(json!({
            "type": "extension_ui_request",
            "id": "dialog-b",
            "method": "select",
            "title": "Project trust",
            "options": ["Trust once", "Open untrusted"]
        }))
        .await
        .unwrap();
        tokio::task::yield_now().await;

        let host = HostServer::start(public, runtimes, auth, metadata)
            .await
            .unwrap();
        host.set_owner_registry(registry);
        // nosemgrep: javascript.lang.security.detect-insecure-websocket.detect-insecure-websocket -- test connects only to HostServer's loopback origin
        let ws_url = host.origin().replace("http://", "ws://") + "/v2/ws";
        let (mut socket_a, _) = tokio_tungstenite::connect_async(&ws_url).await.unwrap();
        socket_a
            .send(tokio_tungstenite::tungstenite::Message::Text(
                json!({
                    "type": "hello",
                    "protocolVersion": 2,
                    "clientType": "desktop",
                    "clientId": "desktop-a",
                    "desktopCapability": capability_a
                })
                .to_string(),
            ))
            .await
            .unwrap();
        socket_a.next().await.unwrap().unwrap();
        socket_a
            .send(tokio_tungstenite::tungstenite::Message::Text(
                json!({
                    "type": "runtime_subscribe",
                    "requestId": "subscribe-a",
                    "target": target,
                })
                .to_string(),
            ))
            .await
            .unwrap();
        let admitted = socket_a.next().await.unwrap().unwrap();
        let admitted: serde_json::Value =
            serde_json::from_str(admitted.to_text().unwrap()).unwrap();
        assert_eq!(
            admitted["type"], "runtime_subscribed",
            "cross-owner activity subscriptions are admitted: {admitted}"
        );
        // The pending dialog must not replay to the non-owning subscriber;
        // the next frame owner-a can see is ordinary activity.
        fake.write_frame(json!({ "type": "agent_start" }))
            .await
            .unwrap();
        let probe = socket_a.next().await.unwrap().unwrap();
        let probe: serde_json::Value = serde_json::from_str(probe.to_text().unwrap()).unwrap();
        assert_eq!(
            probe["event"]["type"], "agent_start",
            "no dialog replay before the activity probe: {probe}"
        );

        let (mut socket_b, _) = tokio_tungstenite::connect_async(&ws_url).await.unwrap();
        socket_b
            .send(tokio_tungstenite::tungstenite::Message::Text(
                json!({
                    "type": "hello",
                    "protocolVersion": 2,
                    "clientType": "desktop",
                    "clientId": "desktop-b",
                    "desktopCapability": capability_b
                })
                .to_string(),
            ))
            .await
            .unwrap();
        socket_b.next().await.unwrap().unwrap();
        socket_b
            .send(tokio_tungstenite::tungstenite::Message::Text(
                json!({
                    "type": "runtime_subscribe",
                    "requestId": "subscribe-b",
                    "target": target,
                })
                .to_string(),
            ))
            .await
            .unwrap();
        socket_b.next().await.unwrap().unwrap();
        let replay = socket_b.next().await.unwrap().unwrap();
        let replay: serde_json::Value = serde_json::from_str(replay.to_text().unwrap()).unwrap();
        assert_eq!(replay["event"]["id"], "dialog-b");

        // Admission to watch is not admission to answer: owner-a's attempt to
        // claim owner-b's dialog response must stay rejected.
        socket_a
            .send(tokio_tungstenite::tungstenite::Message::Text(
                json!({
                    "type": "runtime_request",
                    "requestId": "dialog-response-a",
                    "target": target,
                    "command": {
                        "type": "extension_ui_response",
                        "id": "dialog-b",
                        "value": "Claimed by A"
                    }
                })
                .to_string(),
            ))
            .await
            .unwrap();
        let claim_denied = socket_a.next().await.unwrap().unwrap();
        let claim_denied: serde_json::Value =
            serde_json::from_str(claim_denied.to_text().unwrap()).unwrap();
        assert_eq!(claim_denied["type"], "error");
        assert_eq!(claim_denied["error"]["code"], "unauthorized_target");

        socket_b
            .send(tokio_tungstenite::tungstenite::Message::Text(
                json!({
                    "type": "runtime_request",
                    "requestId": "dialog-response-b",
                    "target": target,
                    "command": {
                        "type": "extension_ui_response",
                        "id": "dialog-b",
                        "value": "Trust once"
                    }
                })
                .to_string(),
            ))
            .await
            .unwrap();
        socket_b.next().await.unwrap().unwrap();
        assert_eq!(
            fake.read_request().await.unwrap(),
            json!({
                "type": "extension_ui_response",
                "id": "dialog-b",
                "value": "Trust once"
            })
        );

        host.stop();
        remove_temp_dir(&temp);
    }

    #[tokio::test]
    async fn persisted_lan_preference_leaves_mobile_info_loopback_only() {
        use tokio_tungstenite::tungstenite::Message;
        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let temp = std::env::temp_dir().join(format!("picot-host-mobile-disabled-{nonce}"));
        let public = temp.join("public");
        fs::create_dir_all(&public).unwrap();
        fs::write(public.join("index.html"), "Picot").unwrap();
        let metadata = Arc::new(Mutex::new(
            MetadataStore::open(&temp.join("picot.sqlite3")).unwrap(),
        ));
        // The retired feature's persisted row, still set to `true`: Task 6
        // removed every reader, so it must change nothing (no migration).
        metadata
            .lock()
            .unwrap()
            .pref_set("mobile.lanAccessEnabled", &json!(true))
            .unwrap();
        let auth = Arc::new(Mutex::new(RemoteAuth::new(Arc::clone(&metadata))));
        let registry = Arc::new(crate::window_owner::WindowOwnerRegistry::default());
        let host = HostServer::start(public, NativePiManager::new(8), auth, Arc::clone(&metadata))
            .await
            .unwrap();
        // The window URL is loopback even though the stored preference says
        // LAN; `tests/daemon_boot.rs` pins the socket-level bind.
        assert!(host.origin().starts_with("http://127.0.0.1"));
        assert!(host.local_addr().ip().is_loopback());
        let (_owner, capability) = registry
            .create_owner_with_workspace(
                "mobile-disabled-window".into(),
                temp.clone(),
                0,
                host.origin().into(),
                Some("mobile-workspace".into()),
                crate::window_owner::TemporaryKind::DefaultStartup,
            )
            .unwrap();
        host.set_owner_registry(registry);
        host.runtime_started().expect("generation advances");
        let (mut socket, _) = tokio_tungstenite::connect_async(
            // nosemgrep: javascript.lang.security.detect-insecure-websocket.detect-insecure-websocket -- test connects only to HostServer's loopback origin
            host.origin().replacen("http://", "ws://", 1) + "/v2/ws",
        )
        .await
        .unwrap();
        socket
            .send(Message::Text(
                json!({
                    "type": "hello", "protocolVersion": 2, "clientType": "desktop",
                    "clientId": "mobile-disabled", "desktopCapability": capability
                })
                .to_string(),
            ))
            .await
            .unwrap();
        let ack: Value =
            serde_json::from_str(socket.next().await.unwrap().unwrap().to_text().unwrap()).unwrap();
        assert_eq!(ack["type"], "hello_ack");
        socket
            .send(Message::Text(
                json!({
                    "type": "host_request", "requestId": "mobile-info",
                    "operation": "mobile_access_info", "args": {}
                })
                .to_string(),
            ))
            .await
            .unwrap();
        let info: Value =
            serde_json::from_str(socket.next().await.unwrap().unwrap().to_text().unwrap()).unwrap();
        assert_eq!(info["response"]["enabled"], false);
        assert_eq!(info["response"]["lanUrls"], json!([]));
        // The op itself stays: it fronts the pairing machinery Phase 2's relay
        // reuses (spec §4.4), and the token is unusable without a transport that
        // can reach the loopback-only daemon.
        socket
            .send(Message::Text(
                json!({
                    "type": "host_request", "requestId": "mobile-pair",
                    "operation": "mobile_pairing_create", "args": {}
                })
                .to_string(),
            ))
            .await
            .unwrap();
        let pairing: Value =
            serde_json::from_str(socket.next().await.unwrap().unwrap().to_text().unwrap()).unwrap();
        assert_eq!(pairing["type"], "host_response");
        assert!(
            pairing["response"]["pairingToken"]
                .as_str()
                .is_some_and(|token| !token.is_empty()),
            "pairing tokens are still minted for the desktop owner: {pairing}"
        );
        let _ = socket.close(None).await;
        host.stop();
        let _ = fs::remove_dir_all(temp);
    }

    #[tokio::test]
    async fn mobile_pairing_flow_exchanges_token_and_authorizes_status() {
        use tokio_tungstenite::tungstenite::Message;
        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let temp = std::env::temp_dir().join(format!("picot-host-mobile-pair-{nonce}"));
        let public = temp.join("public");
        fs::create_dir_all(&public).unwrap();
        fs::write(public.join("index.html"), "Picot").unwrap();
        let metadata = Arc::new(Mutex::new(
            MetadataStore::open(&temp.join("picot.sqlite3")).unwrap(),
        ));
        metadata
            .lock()
            .unwrap()
            .pref_set("mobile.lanAccessEnabled", &json!(true))
            .unwrap();
        let auth = Arc::new(Mutex::new(RemoteAuth::new(Arc::clone(&metadata))));
        let registry = Arc::new(crate::window_owner::WindowOwnerRegistry::default());
        let host = HostServer::start(public, NativePiManager::new(8), auth, Arc::clone(&metadata))
            .await
            .unwrap();
        // Desktop windows keep using the loopback alias; the persisted LAN
        // preference is inert after Task 6.
        assert!(host.origin().starts_with("http://127.0.0.1"));
        assert!(host.local_addr().ip().is_loopback());
        let (_owner, capability) = registry
            .create_owner_with_workspace(
                "mobile-pair-window".into(),
                temp.clone(),
                0,
                host.origin().into(),
                Some("mobile-workspace".into()),
                crate::window_owner::TemporaryKind::DefaultStartup,
            )
            .unwrap();
        host.set_owner_registry(registry);
        host.runtime_started().expect("generation advances");
        let (mut socket, _) = tokio_tungstenite::connect_async(
            // nosemgrep: javascript.lang.security.detect-insecure-websocket.detect-insecure-websocket -- test connects only to HostServer's loopback origin
            host.origin().replacen("http://", "ws://", 1) + "/v2/ws",
        )
        .await
        .unwrap();
        socket
            .send(Message::Text(
                json!({
                    "type": "hello", "protocolVersion": 2, "clientType": "desktop",
                    "clientId": "mobile-pair", "desktopCapability": capability
                })
                .to_string(),
            ))
            .await
            .unwrap();
        let ack: Value =
            serde_json::from_str(socket.next().await.unwrap().unwrap().to_text().unwrap()).unwrap();
        assert_eq!(ack["type"], "hello_ack");
        socket
            .send(Message::Text(
                json!({
                    "type": "host_request", "requestId": "mobile-info",
                    "operation": "mobile_access_info", "args": {}
                })
                .to_string(),
            ))
            .await
            .unwrap();
        let info: Value =
            serde_json::from_str(socket.next().await.unwrap().unwrap().to_text().unwrap()).unwrap();
        // Loopback-only host: no LAN URLs, whatever the stored preference says.
        assert_eq!(info["response"]["enabled"], false);
        assert_eq!(info["response"]["lanUrls"], json!([]));
        socket
            .send(Message::Text(
                json!({
                    "type": "host_request", "requestId": "mobile-pair",
                    "operation": "mobile_pairing_create", "args": {}
                })
                .to_string(),
            ))
            .await
            .unwrap();
        let response: Value =
            serde_json::from_str(socket.next().await.unwrap().unwrap().to_text().unwrap()).unwrap();
        let pairing_token = response["response"]["pairingToken"]
            .as_str()
            .expect("pairing token")
            .to_owned();

        let client = reqwest::Client::builder().no_proxy().build().unwrap();
        let exchange = client
            .post(format!("{}/v2/auth/exchange", host.origin()))
            .json(&json!({ "pairingToken": pairing_token, "deviceId": "phone-1" }))
            .send()
            .await
            .unwrap();
        assert_eq!(exchange.status(), 200);
        let device_token = exchange.json::<Value>().await.unwrap()["deviceToken"]
            .as_str()
            .expect("device token")
            .to_owned();

        let status_url = format!("{}/v2/mobile/status", host.origin());
        let paired = client
            .get(&status_url)
            .header("authorization", format!("Bearer {device_token}"))
            .send()
            .await
            .unwrap();
        assert_eq!(paired.status(), 200);
        let status = paired.json::<Value>().await.unwrap();
        assert_eq!(status["protocolVersion"], 2);
        assert!(status["appVersion"].is_string());

        for unauthorized in [
            Vec::new(),
            vec![("authorization", "Bearer picot_device_not_a_token")],
        ] {
            let mut request = client.get(&status_url);
            for (key, value) in unauthorized {
                request = request.header(key, value);
            }
            let rejected = request.send().await.unwrap();
            assert_eq!(rejected.status(), 401);
        }

        let _ = socket.close(None).await;
        host.stop();
        let _ = fs::remove_dir_all(temp);
    }

    /// F7 boundary rule: a desktop-only fact push never reaches a paired
    /// device, while ordinary global pushes and owner events keep their
    /// existing reach.
    #[test]
    fn desktop_only_events_never_reach_a_remote_client() {
        use crate::host_control::OwnerEvent;
        use crate::host_router::{DevicePrincipal, HostClientContext};
        let owner = crate::window_owner::OwnerId::from_string("owner-a".to_string());
        let desktop = HostClientContext::desktop(
            "desktop-1",
            owner.clone(),
            crate::window_owner::OwnerWorkspaceSnapshot::Registered {
                wid: "workspace-a".into(),
                generation: 1,
                root: std::path::PathBuf::from("/tmp/workspace-a"),
            },
        );
        let mut remote = HostClientContext::remote("remote-1");
        remote.device = Some(DevicePrincipal {
            device_id: "phone-1".into(),
            owner_id: owner.as_str().to_string(),
            credential_hash: Vec::new(),
        });

        let fact = OwnerEvent {
            owner: None,
            desktop_only: true,
            value: json!({ "type": "session_task_fact" }),
        };
        assert!(super::event_reaches_client(&fact, &desktop));
        assert!(
            !super::event_reaches_client(&fact, &remote),
            "a task fact is the windows' own state, not the phone's"
        );

        // Mirror tab pushes carry every project's tab titles and session
        // paths (design §7) — desktop windows only, same fence as facts.
        let tabs = OwnerEvent {
            owner: None,
            desktop_only: true,
            value: json!({ "type": "project_tabs_changed" }),
        };
        assert!(super::event_reaches_client(&tabs, &desktop));
        assert!(
            !super::event_reaches_client(&tabs, &remote),
            "a project's tab set is not the phone's business"
        );

        let global = OwnerEvent {
            owner: None,
            desktop_only: false,
            value: json!({ "type": "registry_changed" }),
        };
        assert!(super::event_reaches_client(&global, &desktop));
        assert!(
            super::event_reaches_client(&global, &remote),
            "registry stays shared"
        );

        let owner_event = OwnerEvent {
            owner: Some(owner),
            desktop_only: false,
            value: json!({ "type": "git_status" }),
        };
        assert!(super::event_reaches_client(&owner_event, &desktop));
        assert!(
            super::event_reaches_client(&owner_event, &remote),
            "paired owner keeps git"
        );
    }

    #[tokio::test]
    async fn remote_hello_resolves_the_owner_stamped_device_principal() {
        use tokio_tungstenite::tungstenite::Message;
        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let temp = std::env::temp_dir().join(format!("picot-host-device-principal-{nonce}"));
        let public = temp.join("public");
        fs::create_dir_all(&public).unwrap();
        fs::write(public.join("index.html"), "Picot").unwrap();
        let metadata = Arc::new(Mutex::new(
            MetadataStore::open(&temp.join("picot.sqlite3")).unwrap(),
        ));
        let auth = Arc::new(Mutex::new(RemoteAuth::new(Arc::clone(&metadata))));
        let registry = Arc::new(crate::window_owner::WindowOwnerRegistry::default());
        let host = HostServer::start(
            public,
            NativePiManager::new(8),
            Arc::clone(&auth),
            Arc::clone(&metadata),
        )
        .await
        .unwrap();
        let (owner, capability) = registry
            .create_owner_with_workspace(
                "principal-window".into(),
                temp.clone(),
                0,
                host.origin().into(),
                Some("principal-workspace".into()),
                crate::window_owner::TemporaryKind::DefaultStartup,
            )
            .unwrap();
        host.set_owner_registry(registry);
        host.runtime_started().expect("generation advances");

        // The desktop owner mints the pairing token (mobile_pairing_create):
        // the mint records the minting owner (Gate B, spec §2.8).
        let (mut socket, _) = tokio_tungstenite::connect_async(
            // nosemgrep: javascript.lang.security.detect-insecure-websocket.detect-insecure-websocket -- test connects only to HostServer's loopback origin
            host.origin().replacen("http://", "ws://", 1) + "/v2/ws",
        )
        .await
        .unwrap();
        socket
            .send(Message::Text(
                json!({
                    "type": "hello", "protocolVersion": 2, "clientType": "desktop",
                    "clientId": "desktop-principal", "desktopCapability": capability
                })
                .to_string(),
            ))
            .await
            .unwrap();
        let ack: Value =
            serde_json::from_str(socket.next().await.unwrap().unwrap().to_text().unwrap()).unwrap();
        assert_eq!(ack["type"], "hello_ack");
        socket
            .send(Message::Text(
                json!({
                    "type": "host_request", "requestId": "pair",
                    "operation": "mobile_pairing_create", "args": {}
                })
                .to_string(),
            ))
            .await
            .unwrap();
        let response: Value =
            serde_json::from_str(socket.next().await.unwrap().unwrap().to_text().unwrap()).unwrap();
        let pairing_token = response["response"]["pairingToken"]
            .as_str()
            .expect("pairing token")
            .to_owned();
        let _ = socket.close(None).await;

        let client = reqwest::Client::builder().no_proxy().build().unwrap();
        let exchange = client
            .post(format!("{}/v2/auth/exchange", host.origin()))
            .json(&json!({ "pairingToken": pairing_token, "deviceId": "phone-1" }))
            .send()
            .await
            .unwrap();
        assert_eq!(exchange.status(), 200);
        let device_token = exchange.json::<Value>().await.unwrap()["deviceToken"]
            .as_str()
            .expect("device token")
            .to_owned();
        let expected_credential_hash = crate::remote_auth::credential_hash(&device_token);

        // The remote hello authenticates with the device token and the
        // session context resolves the device principal (device + the owner
        // the pairing bound).
        let (mut remote, _) = tokio_tungstenite::connect_async(
            // nosemgrep: javascript.lang.security.detect-insecure-websocket.detect-insecure-websocket -- test connects only to HostServer's loopback origin
            host.origin().replacen("http://", "ws://", 1) + "/v2/ws",
        )
        .await
        .unwrap();
        remote
            .send(Message::Text(
                json!({
                    "type": "hello", "protocolVersion": 2, "clientType": "remote",
                    "clientId": "remote-principal", "deviceToken": device_token
                })
                .to_string(),
            ))
            .await
            .unwrap();
        let remote_ack: Value =
            serde_json::from_str(remote.next().await.unwrap().unwrap().to_text().unwrap()).unwrap();
        assert_eq!(remote_ack["type"], "hello_ack");
        let context = host
            .state
            .router
            .lock()
            .unwrap()
            .client_context("remote-principal")
            .cloned()
            .expect("remote session registered");
        assert_eq!(context.kind, crate::host_router::ClientKind::Remote);
        assert_eq!(
            context.device,
            Some(crate::host_router::DevicePrincipal {
                device_id: "phone-1".into(),
                owner_id: owner.as_str().to_owned(),
                credential_hash: expected_credential_hash,
            })
        );
        // The management plane stays desktop-only regardless of the binding
        // (spec §2.8 matrix).
        remote
            .send(Message::Text(
                json!({
                    "type": "host_request", "requestId": "manage",
                    "operation": "mobile_access_info", "args": {}
                })
                .to_string(),
            ))
            .await
            .unwrap();
        let refusal: Value =
            serde_json::from_str(remote.next().await.unwrap().unwrap().to_text().unwrap()).unwrap();
        assert_eq!(refusal["error"]["code"], "forbidden_class", "{refusal}");
        let _ = remote.close(None).await;

        // A legacy device token (minted without an owner binding)
        // authenticates but carries no principal — the pre-Gate-B shape.
        let legacy_pairing = auth.lock().unwrap().create_pairing(1, None);
        let legacy_token = auth
            .lock()
            .unwrap()
            .exchange(&legacy_pairing.token, "legacy-phone", 2)
            .expect("legacy exchange");
        let (mut legacy, _) = tokio_tungstenite::connect_async(
            // nosemgrep: javascript.lang.security.detect-insecure-websocket.detect-insecure-websocket -- test connects only to HostServer's loopback origin
            host.origin().replacen("http://", "ws://", 1) + "/v2/ws",
        )
        .await
        .unwrap();
        legacy
            .send(Message::Text(
                json!({
                    "type": "hello", "protocolVersion": 2, "clientType": "remote",
                    "clientId": "remote-legacy", "deviceToken": legacy_token
                })
                .to_string(),
            ))
            .await
            .unwrap();
        let legacy_ack: Value =
            serde_json::from_str(legacy.next().await.unwrap().unwrap().to_text().unwrap()).unwrap();
        assert_eq!(legacy_ack["type"], "hello_ack");
        let legacy_context = host
            .state
            .router
            .lock()
            .unwrap()
            .client_context("remote-legacy")
            .cloned()
            .expect("legacy remote session registered");
        assert_eq!(legacy_context.device, None);
        let _ = legacy.close(None).await;
        host.stop();
        let _ = fs::remove_dir_all(temp);
    }

    /// Gate B matrix (spec §2.8): the paired device rides its owner's data
    /// plane — subscribe, runtime round-trip, snapshot read, workspace-bound
    /// and owner-scoped data ops — while the management plane keeps
    /// rejecting it, the legacy token stays data-plane-refused, and losing
    /// the owner registration invalidates admission on the next frame.
    #[tokio::test]
    async fn remote_device_principal_rides_the_owner_data_plane() {
        use tokio_tungstenite::tungstenite::Message;
        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let temp = std::env::temp_dir().join(format!("picot-host-gate-b-{nonce}"));
        let public = temp.join("public");
        fs::create_dir_all(&public).unwrap();
        fs::create_dir_all(temp.join("ws")).unwrap();
        fs::write(public.join("index.html"), "Picot").unwrap();
        let metadata = Arc::new(Mutex::new(
            MetadataStore::open(&temp.join("picot.sqlite3")).unwrap(),
        ));
        let auth = Arc::new(Mutex::new(RemoteAuth::new(Arc::clone(&metadata))));
        let runtimes = NativePiManager::new(8);
        let registry = Arc::new(crate::window_owner::WindowOwnerRegistry::default());
        let (owner, _capability) = registry
            .create_owner_with_workspace(
                "gate-b-window".into(),
                temp.join("ws").canonicalize().unwrap(),
                0,
                "http://127.0.0.1:1".into(),
                Some("gate-b-workspace".into()),
                crate::window_owner::TemporaryKind::DefaultStartup,
            )
            .unwrap();
        let target = crate::runtime_coordinator::RuntimeTarget::with_owner(
            "gate-b-workspace",
            "gate-b-session",
            "gate-b-instance",
            owner.as_str(),
            0,
        );
        let mut fake = runtimes.register_in_memory(target.clone()).unwrap();
        // Answer every runtime request the session pipeline dispatches.
        tokio::spawn(async move {
            while let Some(request) = fake.read_request().await {
                let _ = fake
                    .write_frame(json!({
                        "id": request["id"],
                        "type": "response",
                        "success": true,
                        "data": { "sessionId": "gate-b-session" },
                    }))
                    .await;
            }
        });
        let host = HostServer::start(public, runtimes, Arc::clone(&auth), Arc::clone(&metadata))
            .await
            .unwrap();
        host.set_owner_registry(Arc::clone(&registry));

        // Owner-stamped pairing: exchange mints the device token whose
        // principal is (device, owner).
        let pairing = auth.lock().unwrap().create_pairing(1, Some(owner.as_str()));
        let device_token = auth
            .lock()
            .unwrap()
            .exchange(&pairing.token, "gate-b-phone", 2)
            .expect("owner-stamped exchange");

        let (mut remote, _) = tokio_tungstenite::connect_async(
            // nosemgrep: javascript.lang.security.detect-insecure-websocket.detect-insecure-websocket -- test connects only to HostServer's loopback origin
            host.origin().replacen("http://", "ws://", 1) + "/v2/ws",
        )
        .await
        .unwrap();
        remote
            .send(Message::Text(
                json!({
                    "type": "hello", "protocolVersion": 2, "clientType": "remote",
                    "clientId": "gate-b-remote", "deviceToken": device_token
                })
                .to_string(),
            ))
            .await
            .unwrap();
        let ack: Value =
            serde_json::from_str(remote.next().await.unwrap().unwrap().to_text().unwrap()).unwrap();
        assert_eq!(ack["type"], "hello_ack");

        let wire_target = json!({
            "workspaceId": "gate-b-workspace",
            "sessionId": "gate-b-session",
            "instanceId": "gate-b-instance"
        });
        // Event subscriptions ride the owner's live runtime.
        remote
            .send(Message::Text(
                json!({ "type": "runtime_subscribe", "requestId": "sub", "target": wire_target })
                    .to_string(),
            ))
            .await
            .unwrap();
        let subscribed: Value =
            serde_json::from_str(remote.next().await.unwrap().unwrap().to_text().unwrap()).unwrap();
        assert_eq!(subscribed["type"], "runtime_subscribed", "{subscribed}");

        // A runtime round-trip through the owner's runtime (get_state is a
        // read: no idempotencyKey needed).
        remote
            .send(Message::Text(
                json!({
                    "type": "runtime_request", "requestId": "cmd-1", "target": wire_target,
                    "idempotencyKey": "cmd-1-key", "command": { "type": "get_state" }
                })
                .to_string(),
            ))
            .await
            .unwrap();
        let reply: Value =
            serde_json::from_str(remote.next().await.unwrap().unwrap().to_text().unwrap()).unwrap();
        assert_eq!(reply["requestId"], "cmd-1", "{reply}");
        assert_eq!(reply["type"], "runtime_response", "{reply}");

        // Snapshot read rides the same runtime.
        remote
            .send(Message::Text(
                json!({
                    "type": "runtime_snapshot_request", "requestId": "snap-1",
                    "target": wire_target
                })
                .to_string(),
            ))
            .await
            .unwrap();
        let snapshot: Value =
            serde_json::from_str(remote.next().await.unwrap().unwrap().to_text().unwrap()).unwrap();
        assert_eq!(snapshot["requestId"], "snap-1", "{snapshot}");
        assert_eq!(snapshot["type"], "runtime_snapshot");

        // Workspace-bound data op: the frame workspaceId equals the owner's
        // current registered workspace.
        remote
            .send(Message::Text(
                json!({
                    "type": "data_request", "requestId": "data-1",
                    "operation": "workspace_info", "workspaceId": "gate-b-workspace"
                })
                .to_string(),
            ))
            .await
            .unwrap();
        let data: Value =
            serde_json::from_str(remote.next().await.unwrap().unwrap().to_text().unwrap()).unwrap();
        assert_eq!(data["requestId"], "data-1", "{data}");
        assert_ne!(data["error"]["code"], "unauthorized_target");

        // The management plane keeps rejecting the device class.
        remote
            .send(Message::Text(
                json!({
                    "type": "host_request", "requestId": "manage-1",
                    "operation": "preference_get", "args": {}
                })
                .to_string(),
            ))
            .await
            .unwrap();
        let refusal: Value =
            serde_json::from_str(remote.next().await.unwrap().unwrap().to_text().unwrap()).unwrap();
        assert_eq!(refusal["error"]["code"], "forbidden_class", "{refusal}");

        // D1 / contract 1 (relay phase-2.5 T4): detaching the pairing window no
        // longer invalidates the device. The paired device's own view — seeded
        // at hello, persisted in the relay-reserved namespace — is its
        // authority, so the remote survives the host app quitting. The
        // device-view matrix (stale generation, two devices, restart) lives in
        // `tests/relay_device_authorization.rs`.
        registry.detach_owner(&owner);
        remote
            .send(Message::Text(
                json!({
                    "type": "data_request", "requestId": "data-2",
                    "operation": "workspace_info", "workspaceId": "gate-b-workspace"
                })
                .to_string(),
            ))
            .await
            .unwrap();
        let detached: Value =
            serde_json::from_str(remote.next().await.unwrap().unwrap().to_text().unwrap()).unwrap();
        assert_eq!(detached["requestId"], "data-2", "{detached}");
        assert_ne!(
            detached["error"]["code"], "unauthorized_target",
            "{detached}"
        );
        let _ = remote.close(None).await;

        // The legacy token (no owner stamp) authenticates but every
        // data-plane face refuses it.
        let legacy_pairing = auth.lock().unwrap().create_pairing(3, None);
        let legacy_token = auth
            .lock()
            .unwrap()
            .exchange(&legacy_pairing.token, "gate-b-legacy", 4)
            .expect("legacy exchange");
        let (mut legacy, _) = tokio_tungstenite::connect_async(
            // nosemgrep: javascript.lang.security.detect-insecure-websocket.detect-insecure-websocket -- test connects only to HostServer's loopback origin
            host.origin().replacen("http://", "ws://", 1) + "/v2/ws",
        )
        .await
        .unwrap();
        legacy
            .send(Message::Text(
                json!({
                    "type": "hello", "protocolVersion": 2, "clientType": "remote",
                    "clientId": "gate-b-legacy", "deviceToken": legacy_token
                })
                .to_string(),
            ))
            .await
            .unwrap();
        let legacy_ack: Value =
            serde_json::from_str(legacy.next().await.unwrap().unwrap().to_text().unwrap()).unwrap();
        assert_eq!(legacy_ack["type"], "hello_ack");
        legacy
            .send(Message::Text(
                json!({
                    "type": "data_request", "requestId": "legacy-1",
                    "operation": "workspace_info", "workspaceId": "gate-b-workspace"
                })
                .to_string(),
            ))
            .await
            .unwrap();
        let legacy_reply: Value =
            serde_json::from_str(legacy.next().await.unwrap().unwrap().to_text().unwrap()).unwrap();
        assert_eq!(
            legacy_reply["error"]["code"], "unauthorized_target",
            "{legacy_reply}"
        );
        let _ = legacy.close(None).await;
        host.stop();
        let _ = fs::remove_dir_all(temp);
    }

    #[test]
    fn bounded_agent_text_reader_rejects_growth_beyond_limit() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("AGENTS.md");
        fs::write(&path, vec![b'x'; crate::host_config::MAX_CONFIG_BYTES + 1]).unwrap();

        assert_eq!(read_bounded_utf8(&path), Err("config_too_large"));
    }

    #[test]
    fn bounded_agent_text_reader_rejects_invalid_utf8() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("AGENTS.md");
        fs::write(&path, [0xff, 0xfe]).unwrap();

        assert_eq!(read_bounded_utf8(&path), Err("config_invalid_encoding"));
    }

    #[tokio::test]
    async fn replays_startup_extension_ui_and_routes_the_owners_response_exactly_once() {
        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let temp = std::env::temp_dir().join(format!("picot-host-dialog-{nonce}"));
        let public = temp.join("public");
        fs::create_dir_all(&public).unwrap();
        fs::write(public.join("index.html"), "Picot").unwrap();
        let metadata = Arc::new(Mutex::new(
            MetadataStore::open(&temp.join("picot.sqlite3")).unwrap(),
        ));
        let auth = Arc::new(Mutex::new(RemoteAuth::new(Arc::clone(&metadata))));
        let runtimes = NativePiManager::new(32);
        let registry = Arc::new(crate::window_owner::WindowOwnerRegistry::default());
        let (owner, capability) = registry
            .create_owner_with_workspace(
                "owner".into(),
                temp.clone(),
                0,
                "http://127.0.0.1:1".into(),
                Some("workspace-a".into()),
                crate::window_owner::TemporaryKind::DefaultStartup,
            )
            .unwrap();
        let target =
            RuntimeTarget::with_owner("workspace-a", "session-a", "instance-a", owner.as_str(), 0);
        let mut fake = runtimes.register_in_memory(target.clone()).unwrap();
        fake.write_frame(json!({
            "type": "extension_ui_request",
            "id": "dialog-1",
            "method": "select",
            "title": "Project trust",
            "options": ["Trust once", "Open untrusted"]
        }))
        .await
        .unwrap();
        tokio::task::yield_now().await;

        let host = HostServer::start(public, runtimes, auth, metadata)
            .await
            .unwrap();
        host.set_owner_registry(registry);
        // nosemgrep: javascript.lang.security.detect-insecure-websocket.detect-insecure-websocket -- test connects only to HostServer's loopback origin
        let ws_url = host.origin().replace("http://", "ws://") + "/v2/ws";
        let (mut socket, _) = tokio_tungstenite::connect_async(ws_url).await.unwrap();
        socket
            .send(tokio_tungstenite::tungstenite::Message::Text(
                json!({
                    "type": "hello",
                    "protocolVersion": 2,
                    "clientType": "desktop",
                    "clientId": "owner",
                    "desktopCapability": capability
                })
                .to_string(),
            ))
            .await
            .unwrap();
        socket.next().await.unwrap().unwrap();
        socket
            .send(tokio_tungstenite::tungstenite::Message::Text(
                json!({
                    "type": "runtime_subscribe",
                    "requestId": "subscribe",
                    "target": target,
                })
                .to_string(),
            ))
            .await
            .unwrap();
        socket.next().await.unwrap().unwrap();
        let replay = socket.next().await.unwrap().unwrap();
        let replay: serde_json::Value = serde_json::from_str(replay.to_text().unwrap()).unwrap();
        assert_eq!(replay["event"]["id"], "dialog-1");

        socket
            .send(tokio_tungstenite::tungstenite::Message::Text(
                json!({
                    "type": "runtime_request",
                    "requestId": "dialog-response",
                    "target": target,
                    "command": {
                        "type": "extension_ui_response",
                        "id": "dialog-1",
                        "value": "Trust once"
                    }
                })
                .to_string(),
            ))
            .await
            .unwrap();
        socket.next().await.unwrap().unwrap();
        assert_eq!(
            fake.read_request().await.unwrap(),
            json!({
                "type": "extension_ui_response",
                "id": "dialog-1",
                "value": "Trust once"
            })
        );

        host.stop();
        remove_temp_dir(&temp);
    }

    #[tokio::test]
    async fn routes_extension_ui_response_sent_with_wire_triple_only() {
        // The desktop WebView sends only the routing triple: owner binding and
        // workspace generation never cross the wire. The dialog branch must
        // resolve the live target host-side; exact-equality validation against
        // the wire form would reject every production answer (live targets
        // carry owner Some and generation N) and strand pi's dialog forever.
        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let temp = std::env::temp_dir().join(format!("picot-host-dialog-triple-{nonce}"));
        let public = temp.join("public");
        fs::create_dir_all(&public).unwrap();
        fs::write(public.join("index.html"), "Picot").unwrap();
        let metadata = Arc::new(Mutex::new(
            MetadataStore::open(&temp.join("picot.sqlite3")).unwrap(),
        ));
        let auth = Arc::new(Mutex::new(RemoteAuth::new(Arc::clone(&metadata))));
        let runtimes = NativePiManager::new(32);
        let registry = Arc::new(crate::window_owner::WindowOwnerRegistry::default());
        let (owner, capability) = registry
            .create_owner_with_workspace(
                "owner".into(),
                temp.clone(),
                0,
                "http://127.0.0.1:1".into(),
                Some("workspace-a".into()),
                crate::window_owner::TemporaryKind::DefaultStartup,
            )
            .unwrap();
        let target =
            RuntimeTarget::with_owner("workspace-a", "session-a", "instance-a", owner.as_str(), 0);
        let mut fake = runtimes.register_in_memory(target.clone()).unwrap();
        fake.write_frame(json!({
            "type": "extension_ui_request",
            "id": "dialog-1",
            "method": "select",
            "title": "Project trust",
            "options": ["Trust once", "Open untrusted"]
        }))
        .await
        .unwrap();
        tokio::task::yield_now().await;

        let host = HostServer::start(public, runtimes, auth, metadata)
            .await
            .unwrap();
        host.set_owner_registry(registry);
        // nosemgrep: javascript.lang.security.detect-insecure-websocket.detect-insecure-websocket -- test connects only to HostServer's loopback origin
        let ws_url = host.origin().replace("http://", "ws://") + "/v2/ws";
        let (mut socket, _) = tokio_tungstenite::connect_async(ws_url).await.unwrap();
        socket
            .send(tokio_tungstenite::tungstenite::Message::Text(
                json!({
                    "type": "hello",
                    "protocolVersion": 2,
                    "clientType": "desktop",
                    "clientId": "owner",
                    "desktopCapability": capability
                })
                .to_string(),
            ))
            .await
            .unwrap();
        socket.next().await.unwrap().unwrap();
        let wire_target = json!({
            "workspaceId": "workspace-a",
            "sessionId": "session-a",
            "instanceId": "instance-a"
        });
        socket
            .send(tokio_tungstenite::tungstenite::Message::Text(
                json!({
                    "type": "runtime_subscribe",
                    "requestId": "subscribe",
                    "target": wire_target,
                })
                .to_string(),
            ))
            .await
            .unwrap();
        socket.next().await.unwrap().unwrap();
        let replay = socket.next().await.unwrap().unwrap();
        let replay: serde_json::Value = serde_json::from_str(replay.to_text().unwrap()).unwrap();
        assert_eq!(replay["event"]["id"], "dialog-1");

        socket
            .send(tokio_tungstenite::tungstenite::Message::Text(
                json!({
                    "type": "runtime_request",
                    "requestId": "dialog-response",
                    "target": wire_target,
                    "command": {
                        "type": "extension_ui_response",
                        "id": "dialog-1",
                        "value": "Trust once"
                    }
                })
                .to_string(),
            ))
            .await
            .unwrap();
        let reply = socket.next().await.unwrap().unwrap();
        let reply: serde_json::Value = serde_json::from_str(reply.to_text().unwrap()).unwrap();
        assert_eq!(
            reply["type"], "runtime_response",
            "dialog response was rejected: {reply}"
        );
        assert_eq!(reply["response"]["success"], serde_json::json!(true));
        let delivered = tokio::time::timeout(Duration::from_secs(2), fake.read_request())
            .await
            .expect("dialog answer must reach pi stdin")
            .unwrap();
        assert_eq!(
            delivered,
            json!({
                "type": "extension_ui_response",
                "id": "dialog-1",
                "value": "Trust once"
            })
        );

        host.stop();
        remove_temp_dir(&temp);
    }

    async fn ws_send(
        socket: &mut tokio_tungstenite::WebSocketStream<
            tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>,
        >,
        frame: Value,
    ) {
        socket
            .send(tokio_tungstenite::tungstenite::Message::Text(
                frame.to_string(),
            ))
            .await
            .unwrap();
    }

    async fn ws_next(
        socket: &mut tokio_tungstenite::WebSocketStream<
            tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>,
        >,
    ) -> Value {
        let frame = tokio::time::timeout(Duration::from_secs(5), socket.next())
            .await
            .expect("frame deadline")
            .unwrap()
            .unwrap();
        serde_json::from_str(frame.to_text().unwrap()).unwrap()
    }

    #[tokio::test]
    async fn cross_workspace_activity_events_reach_other_subscribers_but_dialogs_stay_scoped() {
        // Cross-workspace switch (upstream parity): the B page must see A's
        // agent activity (sidebar green/blue dots) while never receiving A's
        // blocking dialogs, and its runtime commands must stay rejected.
        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let temp = std::env::temp_dir().join(format!("picot-host-cross-ws-{nonce}"));
        let public = temp.join("public");
        fs::create_dir_all(public.join("")).unwrap();
        fs::create_dir_all(temp.join("ws-a")).unwrap();
        fs::create_dir_all(temp.join("ws-b")).unwrap();
        fs::write(public.join("index.html"), "Picot").unwrap();
        let metadata = Arc::new(Mutex::new(
            MetadataStore::open(&temp.join("picot.sqlite3")).unwrap(),
        ));
        let auth = Arc::new(Mutex::new(RemoteAuth::new(Arc::clone(&metadata))));
        let runtimes = NativePiManager::new(32);
        let registry = Arc::new(crate::window_owner::WindowOwnerRegistry::default());
        let (owner_a, capability_a) = registry
            .create_owner_with_workspace(
                "owner-a".into(),
                temp.join("ws-a").canonicalize().unwrap(),
                0,
                "http://127.0.0.1:1".into(),
                Some("workspace-a".into()),
                crate::window_owner::TemporaryKind::DefaultStartup,
            )
            .unwrap();
        let (_owner_b, capability_b) = registry
            .create_owner_with_workspace(
                "owner-b".into(),
                temp.join("ws-b").canonicalize().unwrap(),
                0,
                "http://127.0.0.1:1".into(),
                Some("workspace-b".into()),
                crate::window_owner::TemporaryKind::DefaultStartup,
            )
            .unwrap();
        let target = RuntimeTarget::with_owner(
            "workspace-a",
            "session-a",
            "instance-a",
            owner_a.as_str(),
            0,
        );
        let mut fake = runtimes.register_in_memory(target.clone()).unwrap();

        let host = HostServer::start(public, runtimes, auth, metadata)
            .await
            .unwrap();
        host.set_owner_registry(registry);
        // nosemgrep: javascript.lang.security.detect-insecure-websocket.detect-insecure-websocket -- test connects only to HostServer's loopback origin
        let ws_url = host.origin().replace("http://", "ws://") + "/v2/ws";
        let (mut socket_a, _) = tokio_tungstenite::connect_async(&ws_url).await.unwrap();
        let (mut socket_b, _) = tokio_tungstenite::connect_async(&ws_url).await.unwrap();
        ws_send(
            &mut socket_a,
            json!({
                "type": "hello", "protocolVersion": 2, "clientType": "desktop",
                "clientId": "client-a", "desktopCapability": capability_a
            }),
        )
        .await;
        ws_send(
            &mut socket_b,
            json!({
                "type": "hello", "protocolVersion": 2, "clientType": "desktop",
                "clientId": "client-b", "desktopCapability": capability_b
            }),
        )
        .await;
        ws_next(&mut socket_a).await; // hello_ack
        ws_next(&mut socket_b).await; // hello_ack
        let wire_target = json!({
            "workspaceId": "workspace-a",
            "sessionId": "session-a",
            "instanceId": "instance-a"
        });
        ws_send(
            &mut socket_a,
            json!({ "type": "runtime_subscribe", "requestId": "sub-a", "target": wire_target }),
        )
        .await;
        let ack_a = ws_next(&mut socket_a).await;
        assert_eq!(
            ack_a["type"], "runtime_subscribed",
            "owner subscribes: {ack_a}"
        );
        ws_send(
            &mut socket_b,
            json!({ "type": "runtime_subscribe", "requestId": "sub-b", "target": wire_target }),
        )
        .await;
        let ack_b = ws_next(&mut socket_b).await;
        assert_eq!(
            ack_b["type"], "runtime_subscribed",
            "cross-workspace subscribe must be admitted: {ack_b}"
        );

        // Ordinary activity flows to both subscribers (green/blue dot feed).
        fake.write_frame(json!({ "type": "agent_start" }))
            .await
            .unwrap();
        let event_a = ws_next(&mut socket_a).await;
        assert_eq!(event_a["event"]["type"], "agent_start");
        let event_b = ws_next(&mut socket_b).await;
        assert_eq!(
            event_b["event"]["type"], "agent_start",
            "cross-workspace subscriber sees the activity event: {event_b}"
        );

        // Blocking dialogs reach only the owner-scoped subscriber.
        fake.write_frame(json!({
            "type": "extension_ui_request",
            "id": "dialog-1",
            "method": "select",
            "title": "Project trust",
            "options": ["Trust once", "Open untrusted"]
        }))
        .await
        .unwrap();
        let dialog_a = ws_next(&mut socket_a).await;
        assert_eq!(dialog_a["event"]["id"], "dialog-1");

        // Non-blocking UI payloads stay broadcast to every subscriber.
        fake.write_frame(json!({
            "type": "extension_ui_request",
            "id": "widget-1",
            "method": "setWidget",
            "payload": { "kind": "todo" }
        }))
        .await
        .unwrap();
        let widget_b = ws_next(&mut socket_b).await;
        assert_eq!(
            widget_b["event"]["id"], "widget-1",
            "cross-workspace subscriber's next frame is the widget, not the dialog: {widget_b}"
        );

        // Command admission is unchanged: B's runtime requests stay rejected.
        ws_send(
            &mut socket_b,
            json!({
                "type": "runtime_request", "requestId": "prompt-b",
                "target": wire_target,
                "command": { "type": "prompt", "message": "hi" }
            }),
        )
        .await;
        let reply_b = ws_next(&mut socket_b).await;
        assert_eq!(reply_b["requestId"], "prompt-b");
        assert_eq!(
            reply_b["type"], "error",
            "cross-workspace prompt must be rejected"
        );

        host.stop();
        remove_temp_dir(&temp);
    }

    #[tokio::test]
    async fn context_projection_reply_is_directed_and_rechecks_authorization() {
        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let temp = std::env::temp_dir().join(format!("picot-host-context-projection-{nonce}"));
        let public = temp.join("public");
        fs::create_dir_all(&public).unwrap();
        fs::create_dir_all(temp.join("ws")).unwrap();
        fs::write(public.join("index.html"), "Picot").unwrap();
        let metadata = Arc::new(Mutex::new(
            MetadataStore::open(&temp.join("picot.sqlite3")).unwrap(),
        ));
        let auth = Arc::new(Mutex::new(RemoteAuth::new(Arc::clone(&metadata))));
        let runtimes = NativePiManager::new(32);
        let registry = Arc::new(crate::window_owner::WindowOwnerRegistry::default());
        let (owner_a, capability_a) = registry
            .create_owner_with_workspace(
                "owner-a".into(),
                temp.join("ws").canonicalize().unwrap(),
                0,
                "http://127.0.0.1:1".into(),
                Some("workspace-a".into()),
                crate::window_owner::TemporaryKind::DefaultStartup,
            )
            .unwrap();
        let (owner_b, capability_b) = registry
            .create_owner_with_workspace(
                "owner-b".into(),
                temp.join("ws").canonicalize().unwrap(),
                0,
                "http://127.0.0.1:1".into(),
                Some("workspace-a".into()),
                crate::window_owner::TemporaryKind::DefaultStartup,
            )
            .unwrap();
        let target = RuntimeTarget::with_owner(
            "workspace-a",
            "session-a",
            "instance-a",
            owner_a.as_str(),
            0,
        );
        let mut fake = runtimes.register_in_memory(target.clone()).unwrap();
        let host = HostServer::start(public, runtimes, auth, metadata)
            .await
            .unwrap();
        host.set_owner_registry(registry);
        let ws_url = host.origin().replace("http://", "ws://") + "/v2/ws";
        let (mut socket_a, _) = tokio_tungstenite::connect_async(&ws_url).await.unwrap();
        let (mut socket_b, _) = tokio_tungstenite::connect_async(&ws_url).await.unwrap();
        ws_send(
            &mut socket_a,
            json!({
                "type": "hello", "protocolVersion": 2, "clientType": "desktop",
                "clientId": "client-a", "desktopCapability": capability_a
            }),
        )
        .await;
        ws_send(
            &mut socket_b,
            json!({
                "type": "hello", "protocolVersion": 2, "clientType": "desktop",
                "clientId": "client-b", "desktopCapability": capability_b
            }),
        )
        .await;
        ws_next(&mut socket_a).await;
        ws_next(&mut socket_b).await;
        let wire_target = json!({
            "workspaceId": "workspace-a",
            "sessionId": "session-a",
            "instanceId": "instance-a"
        });
        ws_send(
            &mut socket_b,
            json!({ "type": "runtime_subscribe", "requestId": "sub-b", "target": wire_target }),
        )
        .await;
        assert_eq!(ws_next(&mut socket_b).await["type"], "runtime_subscribed");

        // A second window that does not own the runtime cannot ask for it.
        ws_send(
            &mut socket_b,
            json!({
                "type": "data_request", "protocolVersion": 2, "requestId": "proj-b",
                "operation": "context_projection",
                "workspaceId": "workspace-a", "sessionId": "session-a", "instanceId": "instance-a"
            }),
        )
        .await;
        let refused = ws_next(&mut socket_b).await;
        assert_eq!(refused["type"], "error", "{refused}");
        assert_eq!(refused["error"]["code"], "unauthorized_target", "{refused}");

        // The owner's request is answered on its own connection; the reply
        // marker is consumed host-side and never broadcast to subscribers.
        ws_send(
            &mut socket_a,
            json!({
                "type": "data_request", "protocolVersion": 2, "requestId": "proj-a",
                "operation": "context_projection",
                "workspaceId": "workspace-a", "sessionId": "session-a", "instanceId": "instance-a"
            }),
        )
        .await;
        let outbound = tokio::time::timeout(Duration::from_secs(5), fake.read_request())
            .await
            .expect("prompt request deadline")
            .expect("in-memory bridge open");
        assert_eq!(outbound["type"], "prompt", "{outbound}");
        let message = outbound["message"].as_str().expect("prompt message");
        let request: Value = serde_json::from_str(
            message
                .strip_prefix("/picot-config ")
                .expect("picot-config prefix"),
        )
        .expect("config request JSON");
        assert_eq!(request["op"], "context_projection");
        let token = request["id"].as_str().expect("token").to_string();
        let rpc_id = outbound["id"].as_str().expect("rpc id").to_string();
        fake.write_frame(json!({
            "type": "extension_ui_request",
            "id": "ui-proj-1",
            "method": "notify",
            "message": json!({
                "__picotContextProjection": token,
                "ok": true,
                "data": { "sentinel": "SENSITIVE-PROJECTION" }
            }).to_string()
        }))
        .await
        .unwrap();
        fake.write_frame(json!({
            "id": rpc_id, "type": "response", "command": "prompt", "success": true
        }))
        .await
        .unwrap();
        let response = ws_next(&mut socket_a).await;
        assert_eq!(response["type"], "data_response", "{response}");
        assert_eq!(response["operation"], "context_projection");
        assert_eq!(response["projection"]["sentinel"], "SENSITIVE-PROJECTION");
        let leaked = tokio::time::timeout(Duration::from_millis(250), socket_b.next()).await;
        assert!(
            leaked.is_err(),
            "the context projection reply must not broadcast to subscribers: {leaked:?}"
        );

        // The stats data op first asks the cheap Pi budget preflight, then
        // dispatches native get_session_stats only when it allows the read.
        ws_send(
            &mut socket_a,
            json!({
                "type": "data_request", "protocolVersion": 2, "requestId": "stats-a",
                "operation": "session_stats",
                "workspaceId": "workspace-a", "sessionId": "session-a", "instanceId": "instance-a"
            }),
        )
        .await;
        let budget_out = tokio::time::timeout(Duration::from_secs(5), fake.read_request())
            .await
            .expect("budget prompt deadline")
            .expect("in-memory bridge open");
        assert_eq!(budget_out["type"], "prompt", "{budget_out}");
        let budget_message = budget_out["message"].as_str().expect("prompt message");
        let budget_request: Value = serde_json::from_str(
            budget_message
                .strip_prefix("/picot-config ")
                .expect("picot-config prefix"),
        )
        .expect("budget request JSON");
        assert_eq!(budget_request["op"], "context_budget");
        let budget_token = budget_request["id"].as_str().expect("budget token");
        let budget_rpc_id = budget_out["id"].as_str().expect("rpc id");
        fake.write_frame(json!({
            "type": "extension_ui_request",
            "id": "ui-budget-ok",
            "method": "notify",
            "message": json!({
                "__picotContextProjection": budget_token,
                "ok": true,
                "data": { "withinBudget": true }
            }).to_string()
        }))
        .await
        .unwrap();
        fake.write_frame(json!({
            "id": budget_rpc_id, "type": "response", "command": "prompt", "success": true
        }))
        .await
        .unwrap();
        let stats_out = tokio::time::timeout(Duration::from_secs(5), fake.read_request())
            .await
            .expect("stats request deadline")
            .expect("in-memory bridge open");
        assert_eq!(stats_out["type"], "get_session_stats", "{stats_out}");
        let stats_rpc_id = stats_out["id"].as_str().expect("stats rpc id");
        fake.write_frame(json!({
            "id": stats_rpc_id, "type": "response", "command": "get_session_stats", "success": true,
            "data": {
                "sessionFile": "/tmp/s1.jsonl",
                "tokens": {"input": 1, "output": 2, "cacheRead": 3, "cacheWrite": 4, "total": 10},
                "cost": 0.5,
                "totalMessages": 1,
                "userMessages": 0,
                "assistantMessages": 1,
                "toolResults": 0,
                "contextUsage": {"tokens": 5, "contextWindow": 100, "percent": 5}
            }
        }))
        .await
        .unwrap();
        let stats_response = ws_next(&mut socket_a).await;
        assert_eq!(stats_response["type"], "data_response", "{stats_response}");
        assert_eq!(
            stats_response["operation"], "session_stats",
            "{stats_response}"
        );
        assert_eq!(stats_response["stats"]["tokens"]["total"], 10);
        assert_eq!(stats_response["stats"]["totalMessages"], 1);

        // Over-budget sessions return null stats without dispatching the native scan.
        ws_send(
            &mut socket_a,
            json!({
                "type": "data_request", "protocolVersion": 2, "requestId": "stats-over",
                "operation": "session_stats",
                "workspaceId": "workspace-a", "sessionId": "session-a", "instanceId": "instance-a"
            }),
        )
        .await;
        let budget_over = tokio::time::timeout(Duration::from_secs(5), fake.read_request())
            .await
            .expect("budget prompt deadline")
            .expect("in-memory bridge open");
        let message_over = budget_over["message"].as_str().expect("prompt message");
        let request_over: Value = serde_json::from_str(
            message_over
                .strip_prefix("/picot-config ")
                .expect("picot-config prefix"),
        )
        .expect("budget request JSON");
        let token_over = request_over["id"].as_str().expect("budget token");
        let rpc_over = budget_over["id"].as_str().expect("rpc id");
        fake.write_frame(json!({
            "type": "extension_ui_request",
            "id": "ui-budget-over",
            "method": "notify",
            "message": json!({
                "__picotContextProjection": token_over,
                "ok": true,
                "data": { "withinBudget": false }
            }).to_string()
        }))
        .await
        .unwrap();
        fake.write_frame(json!({
            "id": rpc_over, "type": "response", "command": "prompt", "success": true
        }))
        .await
        .unwrap();
        let over_response = ws_next(&mut socket_a).await;
        assert_eq!(over_response["type"], "data_response", "{over_response}");
        assert_eq!(over_response["stats"], Value::Null, "{over_response}");
        assert!(
            tokio::time::timeout(Duration::from_millis(100), fake.read_request())
                .await
                .is_err(),
            "over-budget stats must not dispatch get_session_stats"
        );

        // Revoking the requester while Pi is still computing drops the result.
        ws_send(
            &mut socket_a,
            json!({
                "type": "data_request", "protocolVersion": 2, "requestId": "proj-revoke",
                "operation": "context_projection",
                "workspaceId": "workspace-a", "sessionId": "session-a", "instanceId": "instance-a"
            }),
        )
        .await;
        let outbound2 = tokio::time::timeout(Duration::from_secs(5), fake.read_request())
            .await
            .expect("prompt request deadline")
            .expect("in-memory bridge open");
        let message2 = outbound2["message"].as_str().expect("prompt message");
        let request2: Value = serde_json::from_str(
            message2
                .strip_prefix("/picot-config ")
                .expect("picot-config prefix"),
        )
        .expect("config request JSON");
        let token2 = request2["id"].as_str().expect("token").to_string();
        let rpc_id2 = outbound2["id"].as_str().expect("rpc id").to_string();
        assert!(host.state.runtimes.take_over_runtime_owner(
            owner_a.as_str(),
            owner_b.as_str(),
            "workspace-a",
            "session-a",
            0,
        ));
        fake.write_frame(json!({
            "type": "extension_ui_request",
            "id": "ui-proj-2",
            "method": "notify",
            "message": json!({
                "__picotContextProjection": token2,
                "ok": true,
                "data": { "sentinel": "SENSITIVE-REVOKED" }
            }).to_string()
        }))
        .await
        .unwrap();
        fake.write_frame(json!({
            "id": rpc_id2, "type": "response", "command": "prompt", "success": true
        }))
        .await
        .unwrap();
        let revoked = ws_next(&mut socket_a).await;
        assert_eq!(revoked["type"], "error", "{revoked}");
        assert_eq!(revoked["error"]["code"], "unauthorized_target", "{revoked}");
        assert!(
            !revoked.to_string().contains("SENSITIVE-REVOKED"),
            "{revoked}"
        );
        host.stop();
        remove_temp_dir(&temp);
    }

    #[tokio::test]
    async fn context_projection_rejects_revoked_remote_device_after_await() {
        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let temp = std::env::temp_dir().join(format!("picot-host-context-remote-{nonce}"));
        let public = temp.join("public");
        fs::create_dir_all(&public).unwrap();
        fs::create_dir_all(temp.join("ws")).unwrap();
        fs::write(public.join("index.html"), "Picot").unwrap();
        let metadata = Arc::new(Mutex::new(
            MetadataStore::open(&temp.join("picot.sqlite3")).unwrap(),
        ));
        let auth = Arc::new(Mutex::new(RemoteAuth::new(Arc::clone(&metadata))));
        let runtimes = NativePiManager::new(32);
        let registry = Arc::new(crate::window_owner::WindowOwnerRegistry::default());
        let (owner, _capability) = registry
            .create_owner_with_workspace(
                "owner-a".into(),
                temp.join("ws").canonicalize().unwrap(),
                0,
                "http://127.0.0.1:1".into(),
                Some("workspace-a".into()),
                crate::window_owner::TemporaryKind::DefaultStartup,
            )
            .unwrap();
        let target =
            RuntimeTarget::with_owner("workspace-a", "session-a", "instance-a", owner.as_str(), 0);
        let mut fake = runtimes.register_in_memory(target.clone()).unwrap();
        let host = HostServer::start(public, runtimes, Arc::clone(&auth), metadata)
            .await
            .unwrap();
        host.set_owner_registry(registry);
        let pairing = auth.lock().unwrap().create_pairing(1, Some(owner.as_str()));
        let device_token = auth
            .lock()
            .unwrap()
            .exchange(&pairing.token, "phone-1", 2)
            .expect("device token");
        let ws_url = host.origin().replace("http://", "ws://") + "/v2/ws";
        let (mut remote, _) = tokio_tungstenite::connect_async(&ws_url).await.unwrap();
        ws_send(
            &mut remote,
            json!({
                "type": "hello", "protocolVersion": 2, "clientType": "remote",
                "clientId": "remote-phone", "deviceToken": device_token
            }),
        )
        .await;
        let ack = ws_next(&mut remote).await;
        assert_eq!(ack["type"], "hello_ack", "{ack}");
        ws_send(
            &mut remote,
            json!({
                "type": "data_request", "protocolVersion": 2, "requestId": "proj-remote",
                "operation": "context_projection",
                "workspaceId": "workspace-a", "sessionId": "session-a", "instanceId": "instance-a"
            }),
        )
        .await;
        let outbound = tokio::time::timeout(Duration::from_secs(5), fake.read_request())
            .await
            .expect("prompt request deadline")
            .expect("in-memory bridge open");
        let message = outbound["message"].as_str().expect("prompt message");
        let request: Value = serde_json::from_str(
            message
                .strip_prefix("/picot-config ")
                .expect("picot-config prefix"),
        )
        .expect("config request JSON");
        let token = request["id"].as_str().expect("token").to_string();
        let rpc_id = outbound["id"].as_str().expect("rpc id").to_string();
        // Revocation removes the device record and view while Pi is computing.
        auth.lock().unwrap().revoke("phone-1").unwrap();
        fake.write_frame(json!({
            "type": "extension_ui_request",
            "id": "ui-remote-1",
            "method": "notify",
            "message": json!({
                "__picotContextProjection": token,
                "ok": true,
                "data": { "sentinel": "REVOKED-REMOTE-SECRET" }
            }).to_string()
        }))
        .await
        .unwrap();
        fake.write_frame(json!({
            "id": rpc_id, "type": "response", "command": "prompt", "success": true
        }))
        .await
        .unwrap();
        let reply = ws_next(&mut remote).await;
        assert_eq!(reply["type"], "error", "{reply}");
        assert_eq!(reply["error"]["code"], "unauthorized_target", "{reply}");
        assert!(
            !reply.to_string().contains("REVOKED-REMOTE-SECRET"),
            "{reply}"
        );
        let _ = remote.close(None).await;
        host.stop();
        remove_temp_dir(&temp);
    }

    #[tokio::test]
    async fn context_projection_rejects_old_remote_connection_after_re_paired_device_id() {
        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let temp = std::env::temp_dir().join(format!("picot-host-context-repair-{nonce}"));
        let public = temp.join("public");
        fs::create_dir_all(&public).unwrap();
        fs::create_dir_all(temp.join("ws")).unwrap();
        fs::write(public.join("index.html"), "Picot").unwrap();
        let metadata = Arc::new(Mutex::new(
            MetadataStore::open(&temp.join("picot.sqlite3")).unwrap(),
        ));
        let auth = Arc::new(Mutex::new(RemoteAuth::new(Arc::clone(&metadata))));
        let runtimes = NativePiManager::new(32);
        let registry = Arc::new(crate::window_owner::WindowOwnerRegistry::default());
        let (owner, _capability) = registry
            .create_owner_with_workspace(
                "owner-a".into(),
                temp.join("ws").canonicalize().unwrap(),
                0,
                "http://127.0.0.1:1".into(),
                Some("workspace-a".into()),
                crate::window_owner::TemporaryKind::DefaultStartup,
            )
            .unwrap();
        let target =
            RuntimeTarget::with_owner("workspace-a", "session-a", "instance-a", owner.as_str(), 0);
        let mut fake = runtimes.register_in_memory(target.clone()).unwrap();
        let host = HostServer::start(public, runtimes, Arc::clone(&auth), metadata)
            .await
            .unwrap();
        host.set_owner_registry(registry);
        let pairing = auth.lock().unwrap().create_pairing(1, Some(owner.as_str()));
        let device_token = auth
            .lock()
            .unwrap()
            .exchange(&pairing.token, "phone-1", 2)
            .expect("device token");
        let ws_url = host.origin().replace("http://", "ws://") + "/v2/ws";
        let (mut remote, _) = tokio_tungstenite::connect_async(&ws_url).await.unwrap();
        ws_send(
            &mut remote,
            json!({
                "type": "hello", "protocolVersion": 2, "clientType": "remote",
                "clientId": "remote-phone", "deviceToken": device_token
            }),
        )
        .await;
        let ack = ws_next(&mut remote).await;
        assert_eq!(ack["type"], "hello_ack", "{ack}");
        ws_send(
            &mut remote,
            json!({
                "type": "data_request", "protocolVersion": 2, "requestId": "proj-repair",
                "operation": "context_projection",
                "workspaceId": "workspace-a", "sessionId": "session-a", "instanceId": "instance-a"
            }),
        )
        .await;
        let outbound = tokio::time::timeout(Duration::from_secs(5), fake.read_request())
            .await
            .expect("prompt request deadline")
            .expect("in-memory bridge open");
        let message = outbound["message"].as_str().expect("prompt message");
        let request: Value = serde_json::from_str(
            message
                .strip_prefix("/picot-config ")
                .expect("picot-config prefix"),
        )
        .expect("config request JSON");
        let token = request["id"].as_str().expect("token").to_string();
        let rpc_id = outbound["id"].as_str().expect("rpc id").to_string();
        // Re-pairing the same browser device id replaces the token while Pi is computing.
        let new_pairing = auth.lock().unwrap().create_pairing(2, Some(owner.as_str()));
        let _new_token = auth
            .lock()
            .unwrap()
            .exchange(&new_pairing.token, "phone-1", 3)
            .expect("new device token");
        fake.write_frame(json!({
            "type": "extension_ui_request",
            "id": "ui-remote-repair",
            "method": "notify",
            "message": json!({
                "__picotContextProjection": token,
                "ok": true,
                "data": { "sentinel": "REPAIRED-REMOTE-SECRET" }
            }).to_string()
        }))
        .await
        .unwrap();
        fake.write_frame(json!({
            "id": rpc_id, "type": "response", "command": "prompt", "success": true
        }))
        .await
        .unwrap();
        let reply = ws_next(&mut remote).await;
        assert_eq!(reply["type"], "error", "{reply}");
        assert_eq!(reply["error"]["code"], "unauthorized_target", "{reply}");
        assert!(
            !reply.to_string().contains("REPAIRED-REMOTE-SECRET"),
            "{reply}"
        );
        ws_send(
            &mut remote,
            json!({
                "type": "data_request", "protocolVersion": 2, "requestId": "proj-repair-next",
                "operation": "context_projection",
                "workspaceId": "workspace-a", "sessionId": "session-a", "instanceId": "instance-a"
            }),
        )
        .await;
        let next_reply = ws_next(&mut remote).await;
        assert_eq!(next_reply["type"], "error", "{next_reply}");
        assert_eq!(
            next_reply["error"]["code"], "unauthorized_target",
            "{next_reply}"
        );
        assert!(
            tokio::time::timeout(Duration::from_millis(300), fake.read_request())
                .await
                .is_err(),
            "old credential must be rejected before prompting Pi"
        );
        let _ = remote.close(None).await;
        host.stop();
        remove_temp_dir(&temp);
    }

    #[tokio::test]
    async fn pending_dialog_replay_skips_cross_workspace_subscribers() {
        // A dialog queued before any subscription must replay only to the
        // authorize_target-passing owner; a cross-workspace subscriber gets
        // the ack and later activity, never the pending dialog.
        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let temp = std::env::temp_dir().join(format!("picot-host-cross-replay-{nonce}"));
        let public = temp.join("public");
        fs::create_dir_all(public.join("")).unwrap();
        fs::create_dir_all(temp.join("ws-a")).unwrap();
        fs::create_dir_all(temp.join("ws-b")).unwrap();
        fs::write(public.join("index.html"), "Picot").unwrap();
        let metadata = Arc::new(Mutex::new(
            MetadataStore::open(&temp.join("picot.sqlite3")).unwrap(),
        ));
        let auth = Arc::new(Mutex::new(RemoteAuth::new(Arc::clone(&metadata))));
        let runtimes = NativePiManager::new(32);
        let registry = Arc::new(crate::window_owner::WindowOwnerRegistry::default());
        let (owner_a, capability_a) = registry
            .create_owner_with_workspace(
                "owner-a".into(),
                temp.join("ws-a").canonicalize().unwrap(),
                0,
                "http://127.0.0.1:1".into(),
                Some("workspace-a".into()),
                crate::window_owner::TemporaryKind::DefaultStartup,
            )
            .unwrap();
        let (_owner_b, capability_b) = registry
            .create_owner_with_workspace(
                "owner-b".into(),
                temp.join("ws-b").canonicalize().unwrap(),
                0,
                "http://127.0.0.1:1".into(),
                Some("workspace-b".into()),
                crate::window_owner::TemporaryKind::DefaultStartup,
            )
            .unwrap();
        let target = RuntimeTarget::with_owner(
            "workspace-a",
            "session-a",
            "instance-a",
            owner_a.as_str(),
            0,
        );
        let mut fake = runtimes.register_in_memory(target.clone()).unwrap();
        fake.write_frame(json!({
            "type": "extension_ui_request",
            "id": "dialog-pending",
            "method": "select",
            "title": "Project trust",
            "options": ["Trust once", "Open untrusted"]
        }))
        .await
        .unwrap();
        tokio::task::yield_now().await;

        let host = HostServer::start(public, runtimes, auth, metadata)
            .await
            .unwrap();
        host.set_owner_registry(registry);
        // nosemgrep: javascript.lang.security.detect-insecure-websocket.detect-insecure-websocket -- test connects only to HostServer's loopback origin
        let ws_url = host.origin().replace("http://", "ws://") + "/v2/ws";
        let (mut socket_b, _) = tokio_tungstenite::connect_async(&ws_url).await.unwrap();
        ws_send(
            &mut socket_b,
            json!({
                "type": "hello", "protocolVersion": 2, "clientType": "desktop",
                "clientId": "client-b", "desktopCapability": capability_b
            }),
        )
        .await;
        ws_next(&mut socket_b).await; // hello_ack
        let wire_target = json!({
            "workspaceId": "workspace-a",
            "sessionId": "session-a",
            "instanceId": "instance-a"
        });
        ws_send(
            &mut socket_b,
            json!({ "type": "runtime_subscribe", "requestId": "sub-b", "target": wire_target }),
        )
        .await;
        let ack_b = ws_next(&mut socket_b).await;
        assert_eq!(ack_b["type"], "runtime_subscribed");

        // The very next frame the cross-workspace subscriber may see is
        // ordinary activity — the pending dialog must not have been replayed.
        fake.write_frame(json!({ "type": "agent_start" }))
            .await
            .unwrap();
        let next_b = ws_next(&mut socket_b).await;
        assert_eq!(
            next_b["event"]["type"], "agent_start",
            "pending dialog must not replay to a cross-workspace subscriber: {next_b}"
        );

        // The authorized owner still gets the replay.
        let (mut socket_a, _) = tokio_tungstenite::connect_async(&ws_url).await.unwrap();
        ws_send(
            &mut socket_a,
            json!({
                "type": "hello", "protocolVersion": 2, "clientType": "desktop",
                "clientId": "client-a", "desktopCapability": capability_a
            }),
        )
        .await;
        ws_next(&mut socket_a).await; // hello_ack
        ws_send(
            &mut socket_a,
            json!({ "type": "runtime_subscribe", "requestId": "sub-a", "target": wire_target }),
        )
        .await;
        let _ = ws_next(&mut socket_a).await; // subscribe ack
        let replay_a = ws_next(&mut socket_a).await;
        assert_eq!(replay_a["event"]["id"], "dialog-pending");

        host.stop();
        remove_temp_dir(&temp);
    }
    #[tokio::test]
    async fn subagents_host_ops_scope_gates_over_ws() {
        use tokio_tungstenite::tungstenite::Message;
        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let temp = std::env::temp_dir().join(format!("picot-subagents-ws-{nonce}"));
        let agent_root = temp.join("agent");
        let workspace = temp.join("workspace");
        fs::create_dir_all(agent_root.join("agents")).unwrap();
        fs::create_dir_all(workspace.join(".pi/agents")).unwrap();
        fs::write(
            agent_root.join("agents/global-agent.md"),
            "---\nname: global-agent\ndescription: fixture\ntimeoutMs: 3600000\n---\nWS_RAW_PROMPT",
        )
        .unwrap();
        fs::write(
            workspace.join(".pi/agents/project-agent.md"),
            "---\nname: project-agent\ndescription: fixture\n---\nPROJECT_PROMPT",
        )
        .unwrap();
        fs::write(
            agent_root.join("trust.json"),
            format!("{{\n  {}: true\n}}\n", json_key(&workspace)),
        )
        .unwrap();
        let public = temp.join("public");
        fs::create_dir_all(&public).unwrap();
        fs::write(public.join("index.html"), "Picot").unwrap();
        let metadata = Arc::new(Mutex::new(
            MetadataStore::open(&temp.join("picot.sqlite3")).unwrap(),
        ));
        let workspace_id = metadata
            .lock()
            .unwrap()
            .add_workspace(&workspace)
            .unwrap()
            .0
            .workspace_id;
        let auth = Arc::new(Mutex::new(RemoteAuth::new(Arc::clone(&metadata))));
        let registry = Arc::new(crate::window_owner::WindowOwnerRegistry::default());
        let host = HostServer::start_with_session_root(
            public,
            NativePiManager::new(8),
            auth,
            metadata,
            None,
        )
        .await
        .expect("host server starts");
        let (owner, capability) = registry
            .create_owner_with_workspace(
                "subagents-ws-window".into(),
                workspace.clone(),
                0,
                host.origin().into(),
                Some(workspace_id.clone()),
                crate::window_owner::TemporaryKind::DefaultStartup,
            )
            .unwrap();
        host.set_owner_registry(registry.clone());
        host.set_agent_root_for_tests(agent_root.clone());
        host.runtime_started().expect("generation advances");
        let generation = registry
            .current_workspace_generation(&owner)
            .expect("generation present");
        let (mut socket, _) = tokio_tungstenite::connect_async(
            // nosemgrep: javascript.lang.security.detect-insecure-websocket.detect-insecure-websocket -- test connects only to HostServer's loopback origin
            host.origin().replacen("http://", "ws://", 1) + "/v2/ws",
        )
        .await
        .unwrap();
        socket
            .send(Message::Text(
                json!({
                    "type": "hello", "protocolVersion": 2, "clientType": "desktop",
                    "clientId": "subagents-ws-client", "desktopCapability": capability
                })
                .to_string(),
            ))
            .await
            .unwrap();
        let ack: Value =
            serde_json::from_str(socket.next().await.unwrap().unwrap().to_text().unwrap()).unwrap();
        assert_eq!(ack["type"], "hello_ack");

        async fn roundtrip(
            socket: &mut tokio_tungstenite::WebSocketStream<
                tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>,
            >,
            body: Value,
        ) -> Value {
            socket.send(Message::Text(body.to_string())).await.unwrap();
            serde_json::from_str(socket.next().await.unwrap().unwrap().to_text().unwrap()).unwrap()
        }

        // Global scope from the bound desktop owner: agent-root entries only.
        let global = roundtrip(
            &mut socket,
            json!({
                "type": "host_request", "requestId": "sub-global",
                "operation": "subagents_inventory", "args": {"scope": "global"}
            }),
        )
        .await;
        assert_eq!(global["type"], "host_response", "{global}");
        assert_eq!(global["response"]["workspaceRoot"], Value::Null);
        let entries = global["response"]["entries"].as_array().unwrap();
        assert!(entries
            .iter()
            .any(|entry| entry["runtimeName"] == "global-agent"));
        assert_eq!(
            entries
                .iter()
                .find(|entry| entry["runtimeName"] == "global-agent")
                .unwrap()["timeoutMs"]
                .as_u64(),
            Some(3_600_000)
        );
        assert!(!global.to_string().contains("PROJECT_PROMPT"));

        // Project identity smuggled onto global scope is refused.
        let forged_global = roundtrip(
            &mut socket,
            json!({
                "type": "host_request", "requestId": "sub-forged-global",
                "operation": "subagents_inventory",
                "args": {"scope": "global", "workspaceId": workspace_id}
            }),
        )
        .await;
        assert_eq!(forged_global["type"], "error");
        assert_eq!(forged_global["error"]["code"], "unauthorized_target");

        // Forged wid on project scope: no project paths leak.
        let forged_wid = roundtrip(&mut socket, json!({
            "type": "host_request", "requestId": "sub-forged-wid",
            "operation": "subagents_inventory",
            "args": {"scope": "project", "workspaceId": "forged", "workspaceGeneration": generation}
        }))
        .await;
        assert_eq!(forged_wid["type"], "error");
        assert_eq!(forged_wid["error"]["code"], "unauthorized_target");
        assert!(!forged_wid
            .to_string()
            .contains(&workspace.display().to_string()));

        // Correct binding: project scope returns the trusted project root.
        let project = roundtrip(&mut socket, json!({
            "type": "host_request", "requestId": "sub-project",
            "operation": "subagents_inventory",
            "args": {"scope": "project", "workspaceId": workspace_id, "workspaceGeneration": generation}
        }))
        .await;
        assert_eq!(project["type"], "host_response", "{project}");
        let project_entries = project["response"]["entries"].as_array().unwrap();
        assert!(project_entries
            .iter()
            .any(|entry| entry["runtimeName"] == "project-agent"));
        assert!(project_entries
            .iter()
            .find(|entry| entry["runtimeName"] == "project-agent")
            .unwrap()["timeoutMs"]
            .is_null());

        // Detail over the wire: forged candidate IDs fail closed.
        let forged_detail = roundtrip(
            &mut socket,
            json!({
                "type": "host_request", "requestId": "sub-detail",
                "operation": "subagents_get_detail",
                "args": {"scope": "global", "candidateId": "0".repeat(64)}
            }),
        )
        .await;
        assert_eq!(forged_detail["type"], "error");
        assert_eq!(forged_detail["error"]["code"], "candidate_stale");

        // Write control dispatches but the write-qualification gate refuses.
        let real_candidate = project_entries
            .iter()
            .find(|entry| entry["runtimeName"] == "project-agent")
            .unwrap()["id"]
            .as_str()
            .unwrap()
            .to_owned();
        let refused = roundtrip(&mut socket, json!({
            "type": "host_request", "requestId": "sub-override",
            "operation": "subagents_set_override",
            "args": {
                "scope": "project", "workspaceId": workspace_id, "workspaceGeneration": generation,
                "candidateId": real_candidate, "runtimeName": "project-agent",
                "model": {"op": "keep"}, "thinking": {"op": "keep"}
            }
        }))
        .await;
        assert_eq!(refused["type"], "error");
        assert_eq!(refused["error"]["code"], "revision_conflict");

        let _ = socket.close(None).await;
        host.stop();
        let _ = fs::remove_dir_all(temp);
    }

    /// Adapter-contract tests (relay plan T3): `run_session` must accept any
    /// `Stream + Sink` socket, not just the axum upgrade — this is the seam a
    /// relay data socket plugs into after E2EE termination (spec §2.2).
    mod adapter_contract {
        use super::super::{run_session, HostServer, SessionTransport};
        use crate::host_router::PROTOCOL_VERSION;
        use crate::metadata_store::MetadataStore;
        use crate::native_pi_manager::NativePiManager;
        use crate::remote_auth::RemoteAuth;
        use axum::extract::ws::Message;
        use serde_json::{json, Value};
        use std::pin::Pin;
        use std::sync::{Arc, Mutex};
        use std::task::{Context, Poll};
        use std::time::{Duration, SystemTime, UNIX_EPOCH};

        /// Sink failure marker; the pipeline discards socket errors, so it
        /// never carries information.
        struct ContractError;

        /// In-memory session double: scripted inbound frames flow from
        /// `in_tx`, outbound frames are observable on `out_rx`, and
        /// `fail_sends` kills the sink half on demand.
        struct ContractSocket {
            inbound: tokio::sync::mpsc::UnboundedReceiver<Message>,
            outbound: tokio::sync::mpsc::UnboundedSender<Message>,
            fail_sends: bool,
        }

        impl futures_util::Stream for ContractSocket {
            type Item = Result<Message, ContractError>;

            fn poll_next(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Option<Self::Item>> {
                self.get_mut()
                    .inbound
                    .poll_recv(cx)
                    .map(|frame| frame.map(Ok))
            }
        }

        impl futures_util::Sink<Message> for ContractSocket {
            type Error = ContractError;

            fn poll_ready(
                self: Pin<&mut Self>,
                _: &mut Context<'_>,
            ) -> Poll<Result<(), Self::Error>> {
                Poll::Ready(Ok(()))
            }

            fn start_send(self: Pin<&mut Self>, item: Message) -> Result<(), Self::Error> {
                if self.fail_sends {
                    return Err(ContractError);
                }
                self.outbound.send(item).map_err(|_| ContractError)
            }

            fn poll_flush(
                self: Pin<&mut Self>,
                _: &mut Context<'_>,
            ) -> Poll<Result<(), Self::Error>> {
                Poll::Ready(Ok(()))
            }

            fn poll_close(
                self: Pin<&mut Self>,
                _: &mut Context<'_>,
            ) -> Poll<Result<(), Self::Error>> {
                Poll::Ready(Ok(()))
            }
        }

        /// Bare host with one registered desktop owner, no socket connected:
        /// `run_session` is driven directly through the contract double.
        async fn contract_host(label: &str) -> (HostServer, String, std::path::PathBuf) {
            let nonce = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos();
            let temp = std::env::temp_dir().join(format!("picot-host-contract-{label}-{nonce}"));
            let workspace = temp.join("workspace");
            std::fs::create_dir_all(&workspace).unwrap();
            let public = temp.join("public");
            std::fs::create_dir_all(&public).unwrap();
            std::fs::write(public.join("index.html"), "Picot").unwrap();
            let metadata = Arc::new(Mutex::new(
                MetadataStore::open(&temp.join("picot.sqlite3")).unwrap(),
            ));
            let workspace_id = metadata
                .lock()
                .unwrap()
                .add_workspace(&workspace)
                .unwrap()
                .0
                .workspace_id;
            let auth = Arc::new(Mutex::new(RemoteAuth::new(Arc::clone(&metadata))));
            let registry = Arc::new(crate::window_owner::WindowOwnerRegistry::default());
            let host = HostServer::start_with_session_root(
                public,
                NativePiManager::new(4),
                auth,
                metadata,
                Some(temp.join("sessions")),
            )
            .await
            .expect("host server starts");
            let (_owner, capability) = registry
                .create_owner_with_workspace(
                    format!("{label}-window"),
                    workspace,
                    0,
                    host.origin().into(),
                    Some(workspace_id),
                    crate::window_owner::TemporaryKind::DefaultStartup,
                )
                .unwrap();
            host.set_owner_registry(registry);
            host.runtime_started().expect("generation advances");
            (host, capability, temp)
        }

        fn hello_frame(client_id: &str, capability: &str) -> Message {
            Message::Text(
                json!({
                    "type": "hello",
                    "protocolVersion": PROTOCOL_VERSION,
                    "clientType": "desktop",
                    "clientId": client_id,
                    "desktopCapability": capability,
                })
                .to_string()
                .into(),
            )
        }

        #[tokio::test]
        async fn run_session_round_trips_hello_and_a_request_over_a_non_axum_socket() {
            let (host, capability, temp) = contract_host("round-trip").await;
            let state = host.state.clone();
            let client_id = "adapter-contract-client".to_string();
            let (in_tx, in_rx) = tokio::sync::mpsc::unbounded_channel();
            let (out_tx, mut out_rx) = tokio::sync::mpsc::unbounded_channel();
            let socket = ContractSocket {
                inbound: in_rx,
                outbound: out_tx,
                fail_sends: false,
            };
            let session = tokio::spawn(run_session(
                socket,
                Arc::clone(&state),
                SessionTransport::Loopback,
            ));

            in_tx.send(hello_frame(&client_id, &capability)).unwrap();
            let ack: Value =
                serde_json::from_str(out_rx.recv().await.unwrap().to_text().unwrap()).unwrap();
            assert_eq!(ack["type"], "hello_ack", "handshake ack: {ack}");

            // One business frame through the same entry: routed, dispatched on
            // a spawned task, answered over the outbound writer.
            in_tx
                .send(Message::Text(
                    json!({
                        "type": "data_request",
                        "requestId": "adapter-1",
                        "operation": "definitely_not_an_operation",
                    })
                    .to_string()
                    .into(),
                ))
                .unwrap();
            let response: Value =
                serde_json::from_str(out_rx.recv().await.unwrap().to_text().unwrap()).unwrap();
            assert_eq!(
                response["requestId"], "adapter-1",
                "correlated reply: {response}"
            );
            assert_eq!(
                response["type"], "error",
                "unknown op answers with an error frame"
            );

            // Peer gone (recv -> None): the session task exits and unregisters
            // the declared id — the loopback registration key stays as-is.
            drop(in_tx);
            tokio::time::timeout(Duration::from_secs(5), session)
                .await
                .expect("recv-None ends the session")
                .unwrap();
            assert!(
                state
                    .router
                    .lock()
                    .unwrap()
                    .client_context(&client_id)
                    .is_none(),
                "disconnect unregisters the loopback client"
            );
            host.stop();
            super::remove_temp_dir(&temp);
        }

        #[tokio::test]
        async fn run_session_exits_promptly_when_the_socket_send_half_is_dead() {
            let (host, capability, temp) = contract_host("dead-sink").await;
            let (in_tx, in_rx) = tokio::sync::mpsc::unbounded_channel();
            let (out_tx, mut out_rx) = tokio::sync::mpsc::unbounded_channel();
            let socket = ContractSocket {
                inbound: in_rx,
                outbound: out_tx,
                fail_sends: true,
            };
            let session = tokio::spawn(run_session(
                socket,
                host.state.clone(),
                SessionTransport::Loopback,
            ));

            in_tx
                .send(hello_frame("adapter-dead-sink-client", &capability))
                .unwrap();
            // The sink refuses the hello_ack: the session returns instead of
            // hanging on a dead socket. `in_tx` stays open, so the exit must
            // come from the send failure alone, not from the stream ending.
            tokio::time::timeout(Duration::from_secs(5), session)
                .await
                .expect("send-failure ends the session")
                .unwrap();
            assert!(
                out_rx.try_recv().is_err(),
                "a failed send must not deliver a frame"
            );
            drop(in_tx);
            host.stop();
            super::remove_temp_dir(&temp);
        }
    }

    mod remote_device_sessions {
        use super::super::{RemoteDeviceLease, RemoteDeviceSessions};
        use std::sync::Arc;

        /// T10 registry semantics in isolation: kick flips only the revoked
        /// device's leases (every one of them), an unknown device is a no-op,
        /// and a dropped lease unregisters its session.
        #[tokio::test]
        async fn kick_flips_only_the_revoked_devices_leases() {
            let registry = Arc::new(RemoteDeviceSessions::default());
            let mut a1 = registry.register("phone-a");
            let mut a2 = registry.register("phone-a");
            let mut b = registry.register("phone-b");
            assert_eq!(registry.session_count("phone-a"), 2);

            assert_eq!(registry.kick("phone-a"), 2, "both live sessions kick");
            assert_eq!(
                registry.kick("phone-a"),
                0,
                "a second revoke of the same device is a no-op"
            );
            assert_eq!(registry.kick("phone-unknown"), 0);
            assert_eq!(registry.session_count("phone-a"), 0);
            assert_eq!(
                registry.session_count("phone-b"),
                1,
                "other device untouched"
            );

            tokio::time::timeout(std::time::Duration::from_secs(1), a1.kicked())
                .await
                .expect("the first lease flipped");
            tokio::time::timeout(std::time::Duration::from_millis(50), a2.kicked())
                .await
                .expect("the second lease flipped");
            tokio::time::timeout(std::time::Duration::from_millis(50), b.kicked())
                .await
                .expect_err("phone-b was never revoked");

            // Dropping a lease unregisters it: a later kick finds nothing.
            drop(b);
            assert_eq!(registry.session_count("phone-b"), 0);
        }

        /// The lease outlives a kick in the registry map: the same lease
        /// still unregisters cleanly after the entry was removed by `kick`.
        #[test]
        fn dropped_lease_after_kick_is_a_no_op() {
            let registry = Arc::new(RemoteDeviceSessions::default());
            let lease: RemoteDeviceLease = registry.register("phone-a");
            assert_eq!(registry.kick("phone-a"), 1);
            drop(lease);
            assert_eq!(registry.session_count("phone-a"), 0);
        }
    }

    // -----------------------------------------------------------------------
    // Mirror subscriptions (design §7): the window a project was taken over
    // from keeps read-only visibility of the runtime it lost — snapshots and
    // event streams — and nothing else.
    // -----------------------------------------------------------------------

    type MirrorSocket = tokio_tungstenite::WebSocketStream<
        tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>,
    >;

    struct MirrorFixture {
        host: HostServer,
        deposed: MirrorSocket,
        holder: MirrorSocket,
        temp: std::path::PathBuf,
        workspace_id: String,
    }

    impl MirrorFixture {
        fn wire_target(&self) -> Value {
            json!({
                "workspaceId": self.workspace_id,
                "sessionId": "session-a",
                "instanceId": "instance-a"
            })
        }
    }

    /// Two live desktop windows on one workspace, in the state a take-over
    /// leaves behind: `owner-a` was deposed and is the runtime's mirror,
    /// `owner-b` holds it. The take-over goes through the manager call the
    /// prepare path uses; both windows sit at generation 0 here, so ownership
    /// alone separates them — exactly the fact under test.
    async fn take_over_fixture(label: &str) -> MirrorFixture {
        use tokio_tungstenite::tungstenite::Message;
        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let temp = std::env::temp_dir().join(format!("picot-host-mirror-{label}-{nonce}"));
        let public = temp.join("public");
        fs::create_dir_all(&public).unwrap();
        fs::create_dir_all(temp.join("ws")).unwrap();
        fs::write(public.join("index.html"), "Picot").unwrap();
        let metadata = Arc::new(Mutex::new(
            MetadataStore::open(&temp.join("picot.sqlite3")).unwrap(),
        ));
        let (row, _added) = metadata
            .lock()
            .unwrap()
            .add_workspace(&temp.join("ws"))
            .unwrap();
        let workspace_id = row.workspace_id;
        let auth = Arc::new(Mutex::new(RemoteAuth::new(Arc::clone(&metadata))));
        let runtimes = NativePiManager::new(8);
        let registry = Arc::new(crate::window_owner::WindowOwnerRegistry::default());
        let (deposed_owner, deposed_capability) = registry
            .create_owner_with_workspace(
                "window-a".into(),
                temp.join("ws").canonicalize().unwrap(),
                0,
                "http://127.0.0.1:1".into(),
                Some(workspace_id.clone()),
                crate::window_owner::TemporaryKind::DefaultStartup,
            )
            .unwrap();
        let target = RuntimeTarget::with_owner(
            workspace_id.clone(),
            "session-a",
            "instance-a",
            deposed_owner.as_str(),
            0,
        );
        let mut fake = runtimes.register_in_memory(target.clone()).unwrap();
        // Answer every command the session pipeline forwards to the runtime.
        tokio::spawn(async move {
            while let Some(request) = fake.read_request().await {
                let _ = fake
                    .write_frame(json!({
                        "id": request["id"],
                        "type": "response",
                        "success": true,
                        "data": { "sessionId": "session-a" },
                    }))
                    .await;
            }
        });
        let host = HostServer::start(public, runtimes, auth, metadata)
            .await
            .unwrap();
        host.set_owner_registry(Arc::clone(&registry));
        let (holder_owner, holder_capability) = registry
            .create_owner_with_workspace(
                "window-b".into(),
                temp.join("ws").canonicalize().unwrap(),
                0,
                "http://127.0.0.1:1".into(),
                Some(workspace_id.clone()),
                crate::window_owner::TemporaryKind::DefaultStartup,
            )
            .unwrap();
        assert!(host.native_manager().take_over_runtime_owner(
            deposed_owner.as_str(),
            holder_owner.as_str(),
            &workspace_id,
            "session-a",
            0,
        ));

        // nosemgrep: javascript.lang.security.detect-insecure-websocket.detect-insecure-websocket -- test connects only to HostServer's loopback origin
        let ws_url = host.origin().replace("http://", "ws://") + "/v2/ws";
        let (mut deposed, _) = tokio_tungstenite::connect_async(&ws_url).await.unwrap();
        let (mut holder, _) = tokio_tungstenite::connect_async(&ws_url).await.unwrap();
        for (socket, client_id, capability) in [
            (&mut deposed, "client-a", deposed_capability.as_str()),
            (&mut holder, "client-b", holder_capability.as_str()),
        ] {
            socket
                .send(Message::Text(
                    json!({
                        "type": "hello", "protocolVersion": 2, "clientType": "desktop",
                        "clientId": client_id, "desktopCapability": capability
                    })
                    .to_string(),
                ))
                .await
                .unwrap();
            let ack: Value =
                serde_json::from_str(socket.next().await.unwrap().unwrap().to_text().unwrap())
                    .unwrap();
            assert_eq!(ack["type"], "hello_ack");
        }
        MirrorFixture {
            host,
            deposed,
            holder,
            temp,
            workspace_id,
        }
    }

    /// (a) The deposed window still watches the project it lost: its
    /// subscription is admitted and a snapshot read renders the runtime it no
    /// longer controls.
    #[tokio::test]
    async fn a_deposed_window_reads_snapshots_as_a_mirror() {
        use tokio_tungstenite::tungstenite::Message;
        let mut fixture = take_over_fixture("snapshot").await;
        let wire_target = fixture.wire_target();

        fixture
            .deposed
            .send(Message::Text(
                json!({ "type": "runtime_subscribe", "requestId": "mirror-sub", "target": wire_target })
                    .to_string(),
            ))
            .await
            .unwrap();
        let subscribed = ws_next(&mut fixture.deposed).await;
        assert_eq!(
            subscribed["type"], "runtime_subscribed",
            "a mirror keeps its event stream: {subscribed}"
        );

        fixture
            .deposed
            .send(Message::Text(
                json!({
                    "type": "runtime_snapshot_request", "requestId": "mirror-snap",
                    "target": wire_target
                })
                .to_string(),
            ))
            .await
            .unwrap();
        let snapshot = loop {
            let frame = ws_next(&mut fixture.deposed).await;
            if frame["requestId"] == "mirror-snap" {
                break frame;
            }
        };
        assert_eq!(
            snapshot["type"], "runtime_snapshot",
            "the deposed window renders the runtime it lost: {snapshot}"
        );
        assert_eq!(snapshot["target"]["instanceId"], "instance-a");

        fixture.host.stop();
        remove_temp_dir(&fixture.temp);
    }

    /// (b) Mirror visibility is read-only: the deposed window's prompt is
    /// refused while the holder's own prompt still reaches the runtime.
    #[tokio::test]
    async fn a_deposed_window_still_cannot_send_a_prompt() {
        use tokio_tungstenite::tungstenite::Message;
        let mut fixture = take_over_fixture("prompt").await;
        fixture
            .deposed
            .send(Message::Text(
                json!({
                    "type": "runtime_request", "requestId": "mirror-prompt",
                    "idempotencyKey": "mirror-prompt-key",
                    "target": fixture.wire_target(),
                    "command": { "type": "prompt", "message": "keep going" }
                })
                .to_string(),
            ))
            .await
            .unwrap();
        let reply = ws_next(&mut fixture.deposed).await;
        assert_eq!(reply["type"], "error", "{reply}");
        assert_eq!(
            reply["error"]["code"], "unauthorized_target",
            "a mirror never writes: {reply}"
        );

        fixture
            .holder
            .send(Message::Text(
                json!({
                    "type": "runtime_request", "requestId": "holder-prompt",
                    "idempotencyKey": "holder-prompt-key",
                    "target": fixture.wire_target(),
                    "command": { "type": "prompt", "message": "keep going" }
                })
                .to_string(),
            ))
            .await
            .unwrap();
        let reply = ws_next(&mut fixture.holder).await;
        assert_ne!(
            reply["error"]["code"], "unauthorized_target",
            "the holder keeps the writable binding: {reply}"
        );

        fixture.host.stop();
        remove_temp_dir(&fixture.temp);
    }

    /// (c) Dialog answers stay owner-only: a mirror cannot answer the holder's
    /// blocking dialog (`dialog_response_allowed` unchanged).
    #[tokio::test]
    async fn a_deposed_window_still_cannot_answer_a_dialog() {
        use tokio_tungstenite::tungstenite::Message;
        let mut fixture = take_over_fixture("dialog").await;
        fixture
            .deposed
            .send(Message::Text(
                json!({
                    "type": "runtime_request", "requestId": "mirror-dialog",
                    "target": fixture.wire_target(),
                    "command": {
                        "type": "extension_ui_response",
                        "id": "dialog-1",
                        "value": "Trust once"
                    }
                })
                .to_string(),
            ))
            .await
            .unwrap();
        let reply = ws_next(&mut fixture.deposed).await;
        assert_eq!(reply["type"], "error", "{reply}");
        assert!(
            matches!(
                reply["error"]["code"].as_str(),
                Some("dialog_response_forbidden") | Some("unauthorized_target")
            ),
            "a mirror never answers the holder's dialog: {reply}"
        );

        fixture.host.stop();
        remove_temp_dir(&fixture.temp);
    }

    /// (d) A take-over never severs the subscription a window already holds
    /// (design §7): the runtime keeps its instance identity while owner and
    /// generation move, so the event stream the deposed window subscribed to
    /// has to keep flowing to it.
    #[tokio::test]
    async fn a_take_over_keeps_the_existing_subscription_streaming() {
        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let temp = std::env::temp_dir().join(format!("picot-host-mirror-sub-{nonce}"));
        let public = temp.join("public");
        fs::create_dir_all(&public).unwrap();
        fs::create_dir_all(temp.join("ws")).unwrap();
        fs::write(public.join("index.html"), "Picot").unwrap();
        let metadata = Arc::new(Mutex::new(
            MetadataStore::open(&temp.join("picot.sqlite3")).unwrap(),
        ));
        let (row, _added) = metadata
            .lock()
            .unwrap()
            .add_workspace(&temp.join("ws"))
            .unwrap();
        let workspace_id = row.workspace_id;
        let auth = Arc::new(Mutex::new(RemoteAuth::new(Arc::clone(&metadata))));
        let runtimes = NativePiManager::new(8);
        let registry = Arc::new(crate::window_owner::WindowOwnerRegistry::default());
        let root = temp.join("ws").canonicalize().unwrap();
        let (deposed_owner, deposed_capability) = registry
            .create_owner_with_workspace(
                "window-a".into(),
                root.clone(),
                0,
                "http://127.0.0.1:1".into(),
                Some(workspace_id.clone()),
                crate::window_owner::TemporaryKind::DefaultStartup,
            )
            .unwrap();
        // No responder task: this test only needs the runtime's event stream.
        let mut fake = runtimes
            .register_in_memory(RuntimeTarget::with_owner(
                workspace_id.clone(),
                "session-a",
                "instance-a",
                deposed_owner.as_str(),
                0,
            ))
            .unwrap();
        let host = HostServer::start(public, runtimes, auth, metadata)
            .await
            .unwrap();
        host.set_owner_registry(Arc::clone(&registry));
        let (holder_owner, _holder_capability) = registry
            .create_owner_with_workspace(
                "window-b".into(),
                root,
                0,
                "http://127.0.0.1:1".into(),
                Some(workspace_id.clone()),
                crate::window_owner::TemporaryKind::DefaultStartup,
            )
            .unwrap();

        // nosemgrep: javascript.lang.security.detect-insecure-websocket.detect-insecure-websocket -- test connects only to HostServer's loopback origin
        let ws_url = host.origin().replace("http://", "ws://") + "/v2/ws";
        let (mut deposed, _) = tokio_tungstenite::connect_async(&ws_url).await.unwrap();
        ws_send(
            &mut deposed,
            json!({
                "type": "hello", "protocolVersion": 2, "clientType": "desktop",
                "clientId": "client-a", "desktopCapability": deposed_capability
            }),
        )
        .await;
        assert_eq!(ws_next(&mut deposed).await["type"], "hello_ack");
        // Subscribe while this window still holds the runtime.
        ws_send(
            &mut deposed,
            json!({
                "type": "runtime_subscribe", "requestId": "sub-before-take-over",
                "target": {
                    "workspaceId": workspace_id, "sessionId": "session-a",
                    "instanceId": "instance-a"
                }
            }),
        )
        .await;
        assert_eq!(ws_next(&mut deposed).await["type"], "runtime_subscribed");

        // The holder takes the runtime over: same instance, new owner+generation.
        assert!(host.native_manager().take_over_runtime_owner(
            deposed_owner.as_str(),
            holder_owner.as_str(),
            &workspace_id,
            "session-a",
            1,
        ));

        // Ordinary activity keeps reaching the window that was already
        // subscribed: the subscription outlives the binding it was made under.
        fake.write_frame(json!({ "type": "agent_start" }))
            .await
            .unwrap();
        let event = ws_next(&mut deposed).await;
        assert_eq!(
            event["event"]["type"], "agent_start",
            "a take-over must not sever the existing subscription: {event}"
        );
        assert_eq!(event["target"]["instanceId"], "instance-a");

        host.stop();
        remove_temp_dir(&temp);
    }
    /// Real embedded Pi 1.10.0 through the host harness: the Pi leaf anchor
    /// drives paged reads and branch invalidation, and a mirror take-over on
    /// the same file/branch keeps the anchor and read access (no page reset).
    /// Ignored by default (spawns the real binary, ~2s); run with:
    /// `cargo test --manifest-path src-tauri/Cargo.toml -p picot-host --lib \
    ///  native_smoke_real_pi_interleave_host_anchor_mirror -- --ignored --nocapture`
    #[cfg(unix)]
    #[tokio::test]
    #[ignore = "real embedded Pi 1.10.0 host anchor + mirror smoke"]
    async fn native_smoke_real_pi_interleave_host_anchor_mirror() {
        use crate::native_pi_manager::{
            NativeCleanupResources, NativeLaunchSpec, NativeRuntimeType, ReadinessPolicy,
            RuntimeLeafState,
        };
        use crate::pi_launch;
        use std::os::unix::fs::PermissionsExt;
        use tokio_tungstenite::tungstenite::Message;

        struct RealPiCleanup {
            runtimes: NativePiManager,
            dirs: Vec<PathBuf>,
        }
        impl Drop for RealPiCleanup {
            fn drop(&mut self) {
                self.runtimes.stop_all();
                for dir in &self.dirs {
                    let _ = fs::remove_dir_all(dir);
                }
            }
        }

        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let page_root = std::env::temp_dir().join(format!("picot-real-pi-host-{nonce}"));
        let session_root = page_root.join("sessions");
        let (host, mut harness, temp) =
            desktop_harness("real-pi-host", Some(session_root.clone())).await;
        let workspace = temp.join("workspace");
        let canonical_workspace = workspace.canonicalize().expect("workspace canonicalizes");
        let bucket_name = "--real-pi-host-bucket--";
        host.state
            .data
            .record_pi_session_bucket(
                &harness.workspace_id,
                &format!("/pi/sessions/{bucket_name}/session.jsonl"),
            )
            .unwrap();
        let bucket_dir = session_root.join(bucket_name);
        fs::create_dir_all(&bucket_dir).unwrap();
        let fixture = bucket_dir.join("2026-12-16T00-00-00-000Z_real-pi-session.jsonl");
        let timestamp = "2026-12-16T00:00:00.000Z";
        let mut lines = vec![json!({
            "type": "session", "version": 3, "id": "real-pi-session",
            "timestamp": timestamp, "cwd": canonical_workspace.to_string_lossy()
        })
        .to_string()];
        let mut parent = Value::Null;
        for index in 0..3 {
            let user_id = format!("u{index}");
            let answer_id = format!("a{index}");
            lines.push(
                json!({
                    "type": "message", "id": user_id, "parentId": parent, "timestamp": timestamp,
                    "message": {
                        "role": "user",
                        "content": [{ "type": "text", "text": format!("question {index}") }],
                        "timestamp": 1_798_000_000_000i64 + index as i64
                    }
                })
                .to_string(),
            );
            lines.push(
                json!({
                    "type": "message", "id": answer_id, "parentId": user_id, "timestamp": timestamp,
                    "message": {
                        "role": "assistant",
                        "content": [{ "type": "text", "text": format!("answer {index}") }],
                        "api": "openai-completions", "provider": "picot-smoke",
                        "model": "smoke-model",
                        "usage": {
                            "input": 0, "output": 0, "cacheRead": 0, "cacheWrite": 0,
                            "totalTokens": 0,
                            "cost": { "input": 0, "output": 0, "cacheRead": 0, "cacheWrite": 0, "total": 0 }
                        },
                        "stopReason": "stop",
                        "timestamp": 1_798_000_000_001i64 + index as i64
                    }
                })
                .to_string(),
            );
            parent = json!(answer_id);
        }
        fs::write(&fixture, format!("{}\n", lines.join("\n"))).unwrap();
        let fixture = fixture.canonicalize().expect("fixture canonicalizes");
        let _cleanup = RealPiCleanup {
            runtimes: host.state.runtimes.clone(),
            dirs: vec![temp.clone(), page_root.clone()],
        };

        let static_dir = PathBuf::from(env!("PICOT_SRC_TAURI_DIR")).join("resources");
        let pi = pi_launch::resolve_bundled_pi(&static_dir).expect("embedded Pi resolves");
        let bridge = pi_launch::resolve_picot_bridge_extension_path(&static_dir)
            .expect("picot bridge extension resolves");
        assert!(
            bridge.is_file(),
            "built bridge extension missing at {} (run bun run build:extensions)",
            bridge.display()
        );
        let isolated = page_root.join("isolated");
        let home = isolated.join("home");
        let agent = isolated.join("agent");
        let isolated_tmp = isolated.join("tmp");
        for dir in [&home, &agent, &isolated_tmp] {
            fs::create_dir_all(dir).unwrap();
        }
        let shq =
            |path: &std::path::Path| format!("'{}'", path.to_string_lossy().replace('\'', "'\\''"));
        let wrapper = isolated.join("pi-wrapper.sh");
        fs::write(
            &wrapper,
            format!(
                "#!/bin/sh\nexec /usr/bin/env -i HOME={} PATH=\"$PATH\" TMPDIR={} LANG=C.UTF-8 \
                 PI_CODING_AGENT_DIR={} PI_OFFLINE=1 PI_SKIP_VERSION_CHECK=1 {} \
                 --no-extensions --no-context-files --no-mcp --offline --session-dir {} \"$@\"\n",
                shq(&home),
                shq(&isolated_tmp),
                shq(&agent),
                shq(&pi),
                shq(&bucket_dir),
            ),
        )
        .unwrap();
        fs::set_permissions(&wrapper, fs::Permissions::from_mode(0o755)).unwrap();

        let target = RuntimeTarget::with_owner(
            harness.workspace_id.clone(),
            "real-pi-session",
            "real-pi-instance",
            harness.owner_id.clone(),
            0,
        );
        let spec = NativeLaunchSpec {
            binary: wrapper,
            cwd: workspace.clone(),
            session_path: Some(fixture.clone()),
            extensions: vec![bridge],
            pi_version: pi_launch::locked_pi_version().to_owned(),
            path_env: pi_launch::build_augmented_path(),
            agent_root: Some(agent),
            static_dir: Some(static_dir),
            install_secret: None,
            runtime_type: NativeRuntimeType::Primary,
            no_tools: true,
            readiness: ReadinessPolicy::default(),
            cleanup: NativeCleanupResources::default(),
            mcp_project_root: None,
        };
        host.state
            .runtimes
            .spawn(target.clone(), spec)
            .expect("real embedded Pi spawns");

        let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(30);
        let anchor = loop {
            if let Some(anchor) = host.state.runtimes.runtime_leaf_anchor("real-pi-instance") {
                let file_matches = anchor
                    .session_file
                    .as_ref()
                    .and_then(|file| fs::canonicalize(file).ok())
                    .as_deref()
                    == Some(fixture.as_path());
                if matches!(anchor.leaf, RuntimeLeafState::Known(_))
                    && file_matches
                    && anchor.session_id.as_deref() == Some("real-pi-session")
                {
                    break anchor;
                }
            }
            assert!(
                tokio::time::Instant::now() < deadline,
                "real Pi leaf anchor did not arrive: {:?}",
                host.state.runtimes.runtime_leaf_anchor("real-pi-instance")
            );
            tokio::time::sleep(std::time::Duration::from_millis(100)).await;
        };
        let leaf_id = anchor.leaf.id().expect("known leaf").to_string();
        let disk_tail = fs::read_to_string(&fixture)
            .unwrap()
            .lines()
            .rfind(|line| !line.trim().is_empty())
            .map(|line| serde_json::from_str::<Value>(line).unwrap())
            .expect("fixture has a tail entry");
        assert_eq!(
            disk_tail["id"].as_str(),
            Some(leaf_id.as_str()),
            "Pi startup persists the thinking entry before reporting session_start: {disk_tail}"
        );
        assert_eq!(anchor.branch_generation, 0);
        assert_eq!(anchor.leaf.state_str(), "known");

        // Initial page follows the live Pi leaf anchor, not a guessed tail.
        let initial = send_page_request(
            &mut harness,
            "real-page-1",
            json!({ "sessionId": "real-pi-session", "maxTurns": 2 }),
        )
        .await;
        assert_eq!(initial["type"], "data_response", "{initial}");
        assert_eq!(initial["branch"]["leafState"], "known", "{initial}");
        assert_eq!(initial["branch"]["leafId"], leaf_id, "{initial}");
        assert_eq!(initial["branch"]["branchGeneration"], 0, "{initial}");
        assert_eq!(initial["branch"]["runtimeInstanceId"], "real-pi-instance");
        let message_ids = |response: &Value| -> Vec<String> {
            response["entries"]
                .as_array()
                .unwrap()
                .iter()
                .filter(|entry| entry["type"] == "message")
                .map(|entry| entry["id"].as_str().unwrap().to_string())
                .collect()
        };
        assert_eq!(
            message_ids(&initial),
            vec!["u1", "a1", "u2", "a2"],
            "{initial}"
        );
        assert_eq!(initial["hasMore"], true, "{initial}");
        let owner_token = initial["before"]
            .as_str()
            .expect("owner page cursor")
            .to_string();

        // Mirror take-over on the same runtime/file/branch keeps the anchor.
        let registry = host.owner_registry_for_tests().expect("owner registry");
        let (owner_b, capability_b) = registry
            .create_owner_with_workspace(
                "real-pi-holder".into(),
                workspace.clone(),
                0,
                host.origin().into(),
                Some(harness.workspace_id.clone()),
                crate::window_owner::TemporaryKind::DefaultStartup,
            )
            .unwrap();
        assert!(host.state.runtimes.take_over_runtime_owner(
            &harness.owner_id,
            owner_b.as_str(),
            &harness.workspace_id,
            "real-pi-session",
            0,
        ));
        let mirrored_anchor = host
            .state
            .runtimes
            .runtime_leaf_anchor("real-pi-instance")
            .expect("anchor after takeover");
        assert_eq!(mirrored_anchor.leaf, anchor.leaf);
        assert_eq!(mirrored_anchor.branch_generation, 0);
        assert_eq!(mirrored_anchor.session_file, anchor.session_file);
        assert_eq!(mirrored_anchor.session_id, anchor.session_id);
        assert_eq!(mirrored_anchor.checkpoint, anchor.checkpoint);

        // Holder B connects; the deposed A keeps read-only page access.
        let ws_url = host.origin().replacen("http://", "ws://", 1) + "/v2/ws";
        let (mut socket_b, _) = tokio_tungstenite::connect_async(&ws_url).await.unwrap();
        socket_b
            .send(Message::Text(
                json!({
                    "type": "hello", "protocolVersion": 2, "clientType": "desktop",
                    "clientId": "real-pi-holder-client", "desktopCapability": capability_b
                })
                .to_string(),
            ))
            .await
            .unwrap();
        let ack: Value =
            serde_json::from_str(socket_b.next().await.unwrap().unwrap().to_text().unwrap())
                .unwrap();
        assert_eq!(ack["type"], "hello_ack", "{ack}");

        // A pre-takeover cursor observed through the mirror role.
        let old_cursor_on_mirror = send_page_request(
            &mut harness,
            "real-page-mirror-old",
            json!({ "sessionId": "real-pi-session", "before": owner_token }),
        )
        .await;
        assert_eq!(
            old_cursor_on_mirror["type"], "data_response",
            "desktop->mirror takeover on the same file/branch must keep the existing cursor usable: {old_cursor_on_mirror}"
        );
        assert_eq!(
            old_cursor_on_mirror["branch"]["branchGeneration"], 0,
            "{old_cursor_on_mirror}"
        );

        let mirror_initial = send_page_request(
            &mut harness,
            "real-page-mirror",
            json!({ "sessionId": "real-pi-session", "maxTurns": 2 }),
        )
        .await;
        assert_eq!(mirror_initial["type"], "data_response", "{mirror_initial}");
        assert_eq!(
            mirror_initial["branch"]["leafId"], leaf_id,
            "{mirror_initial}"
        );
        assert_eq!(mirror_initial["branch"]["branchGeneration"], 0);
        let mirror_token = mirror_initial["before"]
            .as_str()
            .expect("mirror page cursor")
            .to_string();
        let holder_initial = data_request_frame(
            &mut socket_b,
            "real-page-holder",
            json!({
                "operation": "read_session_messages_page",
                "workspaceId": harness.workspace_id,
                "sessionId": "real-pi-session",
                "maxTurns": 2
            }),
        )
        .await;
        assert_eq!(holder_initial["type"], "data_response", "{holder_initial}");
        assert_eq!(
            holder_initial["branch"]["leafId"], leaf_id,
            "{holder_initial}"
        );
        assert_eq!(message_ids(&holder_initial), vec!["u1", "a1", "u2", "a2"]);
        let holder_token = holder_initial["before"]
            .as_str()
            .expect("holder page cursor")
            .to_string();

        // Real Pi navigate_tree to the seeded root user: explicit null leaf,
        // branch generation +1, and old cursors invalidated by the host.
        let wire_target = json!({
            "workspaceId": harness.workspace_id,
            "sessionId": "real-pi-session",
            "instanceId": "real-pi-instance",
            "ownerId": owner_b.as_str(),
            "workspaceGeneration": 0
        });
        let nav_message = format!(
            "/picot-config {}",
            json!({
                "id": "real-pi-nav-root",
                "op": "navigate_tree",
                "params": { "targetId": "u0", "summarize": false }
            })
        );
        socket_b
            .send(Message::Text(
                json!({
                    "type": "runtime_request",
                    "requestId": "real-pi-nav-1",
                    "idempotencyKey": "real-pi-nav-1",
                    "target": wire_target,
                    "command": { "type": "prompt", "message": nav_message }
                })
                .to_string(),
            ))
            .await
            .unwrap();
        let nav_reply = loop {
            let frame: Value = serde_json::from_str(
                tokio::time::timeout(std::time::Duration::from_secs(30), socket_b.next())
                    .await
                    .expect("navigation reply deadline")
                    .unwrap()
                    .unwrap()
                    .to_text()
                    .unwrap(),
            )
            .unwrap();
            if frame["requestId"] == "real-pi-nav-1" {
                break frame;
            }
        };
        assert_eq!(nav_reply["type"], "runtime_response", "{nav_reply}");
        assert_eq!(
            nav_reply["response"]["success"], true,
            "navigate_tree command must succeed: {nav_reply}"
        );

        let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(15);
        let null_anchor = loop {
            if let Some(anchor) = host.state.runtimes.runtime_leaf_anchor("real-pi-instance") {
                if anchor.leaf == RuntimeLeafState::Null && anchor.branch_generation == 1 {
                    break anchor;
                }
            }
            assert!(
                tokio::time::Instant::now() < deadline,
                "real Pi session_tree anchor did not arrive: {:?}",
                host.state.runtimes.runtime_leaf_anchor("real-pi-instance")
            );
            tokio::time::sleep(std::time::Duration::from_millis(100)).await;
        };
        assert_eq!(null_anchor.session_file, anchor.session_file);

        // Both old cursors are invalidated by the real branch generation move.
        let stale_mirror = send_page_request(
            &mut harness,
            "real-page-mirror-stale",
            json!({ "sessionId": "real-pi-session", "before": mirror_token }),
        )
        .await;
        assert_eq!(
            stale_mirror["error"]["code"], "invalid_cursor",
            "{stale_mirror}"
        );
        let stale_holder = data_request_frame(
            &mut socket_b,
            "real-page-holder-stale",
            json!({
                "operation": "read_session_messages_page",
                "workspaceId": harness.workspace_id,
                "sessionId": "real-pi-session",
                "before": holder_token
            }),
        )
        .await;
        assert_eq!(
            stale_holder["error"]["code"], "invalid_cursor",
            "{stale_holder}"
        );

        // Explicit null leaf page: no invented tail, empty active history.
        let null_page = send_page_request(
            &mut harness,
            "real-page-null",
            json!({ "sessionId": "real-pi-session", "maxTurns": 2 }),
        )
        .await;
        assert_eq!(null_page["type"], "data_response", "{null_page}");
        assert_eq!(null_page["branch"]["leafState"], "null", "{null_page}");
        assert_eq!(null_page["branch"]["leafId"], Value::Null, "{null_page}");
        assert_eq!(null_page["branch"]["branchGeneration"], 1, "{null_page}");
        assert_eq!(null_page["entries"], json!([]), "{null_page}");
        assert_eq!(null_page["hasMore"], false, "{null_page}");
        assert_eq!(null_page["before"], Value::Null, "{null_page}");
        // The mirror follows the same live branch snapshot.
        let null_mirror = send_page_request(
            &mut harness,
            "real-page-null-mirror",
            json!({ "sessionId": "real-pi-session", "maxTurns": 2 }),
        )
        .await;
        assert_eq!(
            null_mirror["branch"]["branchGeneration"], 1,
            "{null_mirror}"
        );
        assert_eq!(null_mirror["branch"]["leafState"], "null", "{null_mirror}");

        let _ = socket_b.close(None).await;
        let _ = harness.socket.close(None).await;
        host.stop();
    }
}
