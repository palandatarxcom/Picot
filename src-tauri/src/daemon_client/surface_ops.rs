// ABOUTME: The app-side pump for forwarded surface ops: `app_surface_request` frames decoded onto
// ABOUTME: the app's AppSurface implementation (plan Task 5, rows A2-A13 over the admin channel).

//! # Forwarded surface ops (plan D5, Task 5)
//!
//! The daemon's `app_surface_request` frames are decoded here and executed
//! against the app's [`AppSurface`] — the same seam the in-process dispatcher
//! used before the split, so nothing about a dialog, a window, an updater call
//! or a pane op changes with the process boundary.
//!
//! The op names and argument keys come from
//! [`picot_host::daemon::surface_forward::wire`], the very table the daemon
//! encodes with: one source of truth for both ends.
//!
//! The executor holds `Arc<dyn AppSurface>`, not `TauriAppSurface`, so the
//! decoder is unit-testable with a recording surface (no app process, no
//! `AppHandle`).

use std::future::Future;
use std::sync::Arc;
use std::time::Duration;

use picot_host::daemon::app_surface::{AppSurface, PaneOp};
use picot_host::daemon::surface_forward::wire;
use picot_host::host_control::ProgressSink;
use picot_host::runtime_coordinator::RuntimeTarget;
use serde_json::{json, Value};

use super::admin_client::SurfaceExecutor;

/// How often a native dialog that waits for a human renews the daemon's
/// forwarding deadline.
///
/// That deadline is an **idle** 5s (`picot_host::daemon::admin::
/// SURFACE_FORWARD_TIMEOUT`): it exists so a forwarding call cannot hang, and
/// silence means the app is gone. A modal picker emits no frames of its own, so
/// an unhurried user used to look exactly like a dead app — the op failed with
/// `app_surface_unavailable` and the confirmed folder was thrown away (Dr. Lin
/// 2026-12-04 field report: the FIRST "add project" fails, a quick retry
/// succeeds). Renewing beats raising the deadline: every other op keeps its 5s
/// silence rule, and at this interval one missed renewal still lands inside the
/// deadline (pinned by `one_missed_keepalive_still_lands_inside_the_daemon_deadline`).
pub const SURFACE_KEEPALIVE_INTERVAL: Duration = Duration::from_secs(2);

/// Decodes forwarded ops and runs them on the app surface.
pub struct ForwardedSurfaceOps {
    surface: Arc<dyn AppSurface>,
    /// [`SURFACE_KEEPALIVE_INTERVAL`]; injectable so tests need not wait 2s.
    keepalive_interval: Duration,
}

impl ForwardedSurfaceOps {
    pub fn new(surface: Arc<dyn AppSurface>) -> Self {
        Self {
            surface,
            keepalive_interval: SURFACE_KEEPALIVE_INTERVAL,
        }
    }

    #[cfg(test)]
    fn with_keepalive_interval(mut self, interval: Duration) -> Self {
        self.keepalive_interval = interval;
        self
    }
}

/// Runs one forwarded op while telling the daemon it is still alive.
///
/// The ticker lives only as long as `op`: the picker answering, the user
/// cancelling (`Ok(None)`), a surface error, or the window closing all drop it,
/// so no progress frame outlives the request it belongs to.
async fn keepalive<T>(
    interval: Duration,
    progress: ProgressSink,
    op: impl Future<Output = Result<T, String>>,
) -> Result<T, String> {
    let mut ticker = tokio::time::interval(interval);
    ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    // `interval`'s first tick is immediate; the request itself is the opening
    // word, so the first renewal waits one interval.
    ticker.tick().await;
    let mut op = Box::pin(op);
    loop {
        tokio::select! {
            answer = &mut op => return answer,
            _ = ticker.tick() => progress(json!({"waiting": true})),
        }
    }
}

fn arg(args: &Value, key: &str) -> Result<Value, String> {
    args.get(key)
        .cloned()
        .ok_or_else(|| format!("the forwarded op is missing its {key} argument"))
}

fn arg_str(args: &Value, key: &str) -> Result<String, String> {
    args.get(key)
        .and_then(Value::as_str)
        .map(str::to_owned)
        .ok_or_else(|| format!("the forwarded op requires a string {key} argument"))
}

fn arg_opt_str(args: &Value, key: &str) -> Option<String> {
    args.get(key).and_then(Value::as_str).map(str::to_owned)
}

#[async_trait::async_trait]
impl SurfaceExecutor for ForwardedSurfaceOps {
    async fn execute(
        &self,
        op: &str,
        args: Value,
        progress: ProgressSink,
    ) -> Result<Value, String> {
        match op {
            wire::OP_OPEN_WORKSPACE_WINDOW => {
                let target: RuntimeTarget = serde_json::from_value(arg(&args, wire::ARG_TARGET)?)
                    .map_err(|error| {
                    format!("the forwarded workspace target is malformed: {error}")
                })?;
                self.surface
                    .open_workspace_window(
                        &arg_str(&args, wire::ARG_HOST_ORIGIN)?,
                        &target,
                        &arg_str(&args, wire::ARG_LABEL)?,
                        &arg_str(&args, wire::ARG_OWNER)?,
                        &arg_str(&args, wire::ARG_CAPABILITY)?,
                    )
                    .await?;
                Ok(Value::Null)
            }
            wire::OP_OPEN_DEVTOOLS => {
                self.surface
                    .open_devtools(&arg_str(&args, wire::ARG_LABEL)?)
                    .await?;
                Ok(Value::Null)
            }
            wire::OP_FOCUS_WINDOW => {
                self.surface
                    .focus_window(&arg_str(&args, wire::ARG_LABEL)?)
                    .await?;
                Ok(Value::Null)
            }
            wire::OP_NOTIFICATION_ACTIVATED => {
                self.surface
                    .notification_activated(arg(&args, wire::ARG_PAYLOAD)?)
                    .await?;
                Ok(Value::Null)
            }
            wire::OP_CLOSE_WINDOW => {
                self.surface
                    .close_window(
                        &arg_str(&args, wire::ARG_LABEL)?,
                        &arg_str(&args, wire::ARG_REQUEST_ID)?,
                    )
                    .await?;
                Ok(Value::Null)
            }
            wire::OP_CANCEL_WINDOW_CLOSE => {
                self.surface
                    .cancel_window_close(
                        &arg_str(&args, wire::ARG_LABEL)?,
                        &arg_str(&args, wire::ARG_REQUEST_ID)?,
                    )
                    .await?;
                Ok(Value::Null)
            }
            wire::OP_MENU_STATE_CHANGED => {
                self.surface.menu_state_changed().await?;
                Ok(Value::Null)
            }
            wire::OP_RELAUNCH_APP => {
                self.surface.relaunch_app().await?;
                Ok(Value::Null)
            }
            wire::OP_PANE => {
                let pane_op: PaneOp = serde_json::from_value(arg(&args, wire::ARG_OP)?)
                    .map_err(|error| format!("the forwarded pane op is malformed: {error}"))?;
                self.surface.pane(pane_op).await
            }
            // A native dialog answers when the HUMAN is done, which can take
            // minutes: these three renew the daemon's idle deadline while they
            // wait (see SURFACE_KEEPALIVE_INTERVAL). Every other op keeps its
            // plain 5s silence rule.
            wire::OP_PICK_FOLDER => {
                let picked = keepalive(
                    self.keepalive_interval,
                    progress,
                    self.surface.pick_folder(),
                )
                .await?;
                Ok(match picked {
                    Some(path) => Value::from(path),
                    None => Value::Null,
                })
            }
            wire::OP_PICK_IMAGE_FILES => {
                keepalive(
                    self.keepalive_interval,
                    progress,
                    self.surface
                        .pick_image_files(arg_opt_str(&args, wire::ARG_INITIAL_DIR)),
                )
                .await
            }
            wire::OP_SAVE_TEXT_FILE => {
                self.surface
                    .save_text_file(
                        &arg_str(&args, wire::ARG_SUGGESTED_NAME)?,
                        &arg_str(&args, wire::ARG_CONTENTS)?,
                        arg_opt_str(&args, wire::ARG_INITIAL_DIR),
                    )
                    .await
            }
            wire::OP_SAVE_SESSION_EXPORT => {
                keepalive(
                    self.keepalive_interval,
                    progress,
                    self.surface.save_session_export(
                        &arg_str(&args, wire::ARG_HOST_ORIGIN)?,
                        &arg_str(&args, wire::ARG_EXPORT_URL)?,
                        &arg_str(&args, wire::ARG_FILE_NAME)?,
                        arg_opt_str(&args, wire::ARG_INITIAL_DIR),
                    ),
                )
                .await
            }
            wire::OP_CHECK_FOR_UPDATE => self.surface.check_for_update().await,
            wire::OP_DOWNLOAD_AND_INSTALL_UPDATE => {
                self.surface.download_and_install_update(progress).await
            }
            other => Err(format!("unknown forwarded app-surface op {other}")),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use picot_host::host_server::PaneRect;
    use serde_json::json;
    use std::sync::Mutex;

    /// Records what the decoder handed to the surface. Every method answers a
    /// recognizable value so a wrong decode cannot pass as the right one.
    #[derive(Default)]
    struct RecordingSurface {
        calls: Mutex<Vec<(String, Value)>>,
        /// What the human at a native dialog does: how long they browse before
        /// answering, and what the picker then returns. `None` = an immediate
        /// answer, which is what every other test wants.
        dialog: Mutex<Option<DialogAnswer>>,
    }

    /// One human at one native dialog.
    struct DialogAnswer {
        delay: Duration,
        pick: Result<Option<String>, String>,
    }

    impl RecordingSurface {
        fn record(&self, op: &str, detail: Value) {
            self.calls.lock().unwrap().push((op.to_string(), detail));
        }

        fn calls(&self) -> Vec<(String, Value)> {
            self.calls.lock().unwrap().clone()
        }

        fn set_dialog(&self, delay: Duration, pick: Result<Option<String>, String>) {
            *self.dialog.lock().unwrap() = Some(DialogAnswer { delay, pick });
        }

        /// Sleeps for as long as the configured human takes, then hands back
        /// their answer (clone: `String` and `Option` are both cheap here).
        async fn wait_for_human(&self) {
            let dialog = self.dialog.lock().unwrap().take();
            if let Some(dialog) = dialog {
                tokio::time::sleep(dialog.delay).await;
                *self.dialog.lock().unwrap() = Some(dialog);
            }
        }

        fn human_answer(&self, fallback: Option<String>) -> Result<Option<String>, String> {
            match self.dialog.lock().unwrap().as_ref() {
                Some(dialog) => dialog.pick.clone(),
                None => Ok(fallback),
            }
        }
    }

    #[async_trait::async_trait]
    impl AppSurface for RecordingSurface {
        async fn open_workspace_window(
            &self,
            host_origin: &str,
            target: &RuntimeTarget,
            label: &str,
            owner: &str,
            capability: &str,
        ) -> Result<(), String> {
            self.record(
                "open_workspace_window",
                json!({
                    "hostOrigin": host_origin,
                    "target": target,
                    "label": label,
                    "owner": owner,
                    "capability": capability,
                }),
            );
            Ok(())
        }

        async fn open_devtools(&self, label: &str) -> Result<(), String> {
            self.record("open_devtools", json!(label));
            Ok(())
        }

        async fn focus_window(&self, label: &str) -> Result<(), String> {
            self.record("focus_window", json!(label));
            Ok(())
        }

        async fn notification_activated(&self, payload: Value) -> Result<(), String> {
            self.record("notification_activated", payload);
            Ok(())
        }

        async fn close_window(&self, label: &str, request_id: &str) -> Result<(), String> {
            self.record("close_window", json!([label, request_id]));
            Ok(())
        }

        async fn cancel_window_close(&self, label: &str, request_id: &str) -> Result<(), String> {
            self.record("cancel_window_close", json!([label, request_id]));
            Ok(())
        }

        async fn menu_state_changed(&self) -> Result<(), String> {
            self.record("menu_state_changed", Value::Null);
            Ok(())
        }

        async fn relaunch_app(&self) -> Result<(), String> {
            self.record("relaunch_app", Value::Null);
            Ok(())
        }

        async fn pane(&self, op: PaneOp) -> Result<Value, String> {
            self.record("pane", serde_json::to_value(&op).unwrap());
            Ok(Value::from("pane-answer"))
        }

        async fn pick_folder(&self) -> Result<Option<String>, String> {
            self.record("pick_folder", Value::Null);
            self.wait_for_human().await;
            self.human_answer(Some("/tmp/picked".to_string()))
        }

        async fn pick_image_files(&self, initial_dir: Option<String>) -> Result<Value, String> {
            self.record("pick_image_files", json!(initial_dir));
            self.wait_for_human().await;
            match self.dialog.lock().unwrap().as_ref() {
                Some(dialog) => match &dialog.pick {
                    Ok(_) => Ok(json!([{"name": "a.png"}])),
                    Err(error) => Err(error.clone()),
                },
                None => Ok(json!([{"name": "a.png"}])),
            }
        }

        async fn save_text_file(
            &self,
            suggested_name: &str,
            contents: &str,
            initial_dir: Option<String>,
        ) -> Result<Value, String> {
            self.record(
                "save_text_file",
                json!([suggested_name, contents, initial_dir]),
            );
            Ok(Value::from("/tmp/handoff.md"))
        }

        async fn save_session_export(
            &self,
            host_origin: &str,
            export_url: &str,
            file_name: &str,
            initial_dir: Option<String>,
        ) -> Result<Value, String> {
            self.record(
                "save_session_export",
                json!([host_origin, export_url, file_name, initial_dir]),
            );
            self.wait_for_human().await;
            match self.dialog.lock().unwrap().as_ref() {
                Some(dialog) => match &dialog.pick {
                    Ok(_) => Ok(Value::from("/tmp/session.md")),
                    Err(error) => Err(error.clone()),
                },
                None => Ok(Value::from("/tmp/session.md")),
            }
        }

        async fn check_for_update(&self) -> Result<Value, String> {
            self.record("check_for_update", Value::Null);
            Ok(json!({"available": true}))
        }

        async fn download_and_install_update(
            &self,
            progress: ProgressSink,
        ) -> Result<Value, String> {
            progress(json!({"phase": "download"}));
            self.record("download_and_install_update", Value::Null);
            Ok(json!({"installed": true}))
        }
    }

    fn no_progress() -> ProgressSink {
        Arc::new(|_event: Value| {})
    }

    async fn run(surface: Arc<RecordingSurface>, op: &str, args: Value) -> Result<Value, String> {
        ForwardedSurfaceOps::new(surface)
            .execute(op, args, no_progress())
            .await
    }

    /// A sink that keeps every progress event, exactly what the admin client
    /// forwards to the daemon as a `surface_progress` frame.
    fn progress_log() -> (ProgressSink, Arc<Mutex<Vec<Value>>>) {
        let events: Arc<Mutex<Vec<Value>>> = Arc::new(Mutex::new(Vec::new()));
        let recorded = Arc::clone(&events);
        (
            Arc::new(move |event: Value| recorded.lock().unwrap().push(event)),
            events,
        )
    }

    async fn run_with_progress(
        surface: Arc<RecordingSurface>,
        op: &str,
        args: Value,
        progress: ProgressSink,
        interval: Duration,
    ) -> Result<Value, String> {
        ForwardedSurfaceOps::new(surface)
            .with_keepalive_interval(interval)
            .execute(op, args, progress)
            .await
    }

    // Dr. Lin 2026-12-04 field report: adding a project failed on the FIRST try
    // when the folder dialog stayed open longer than the daemon's idle
    // forwarding deadline, and a quick retry worked. The dialog itself is not
    // the problem: silence is. This is the isolated reproduction — a picker held
    // open past the deadline must still deliver the confirmed folder, because
    // the app now renews the deadline while it waits.
    #[tokio::test]
    async fn a_pick_longer_than_the_daemon_idle_deadline_still_delivers_the_folder() {
        let surface = Arc::new(RecordingSurface::default());
        surface.set_dialog(
            Duration::from_millis(5_500),
            Ok(Some("/tmp/slow-browse".to_string())),
        );
        let (progress, events) = progress_log();

        let picked = run_with_progress(
            Arc::clone(&surface),
            wire::OP_PICK_FOLDER,
            json!({}),
            progress,
            Duration::from_secs(1),
        )
        .await
        .expect("a slow pick must succeed");

        assert_eq!(picked, Value::from("/tmp/slow-browse"));
        let frames = events.lock().unwrap().clone();
        // One renewal per second, none of them later than the deadline: the
        // daemon's idle clock is renewed, never raised.
        // Five renewals fit in 5.5s at one per second; one may slip under
        // scheduling jitter, so four is the honest floor.
        assert!(
            frames.len() >= 4,
            "a 5.5s pick must renew the deadline repeatedly, got {frames:?}"
        );
    }

    // The renewal must not outlive the request: the ticker dies with the op, so
    // a cancelled or failed dialog leaves no frames behind (and no timer).
    #[tokio::test]
    async fn a_cancelled_pick_answers_empty_and_stops_its_keepalive() {
        let surface = Arc::new(RecordingSurface::default());
        surface.set_dialog(Duration::from_millis(260), Ok(None));
        let (progress, events) = progress_log();

        let picked = run_with_progress(
            Arc::clone(&surface),
            wire::OP_PICK_FOLDER,
            json!({}),
            Arc::clone(&progress),
            Duration::from_millis(60),
        )
        .await
        .expect("cancelling is not an error");

        assert_eq!(picked, Value::Null);
        let after_answer = events.lock().unwrap().len();
        assert!(after_answer >= 1, "the wait itself must be reported");
        tokio::time::sleep(Duration::from_millis(200)).await;
        assert_eq!(
            events.lock().unwrap().len(),
            after_answer,
            "no progress frame may outlive the request it belongs to"
        );
    }

    #[tokio::test]
    async fn a_failed_dialog_reports_the_error_and_stops_its_keepalive() {
        let surface = Arc::new(RecordingSurface::default());
        surface.set_dialog(
            Duration::from_millis(260),
            Err("the folder dialog is unavailable".to_string()),
        );
        let (progress, events) = progress_log();

        let error = run_with_progress(
            Arc::clone(&surface),
            wire::OP_PICK_IMAGE_FILES,
            json!({}),
            progress,
            Duration::from_millis(60),
        )
        .await
        .expect_err("a picker failure is an error, not a cancel");

        assert!(error.contains("folder dialog is unavailable"), "{error}");
        let after_error = events.lock().unwrap().len();
        tokio::time::sleep(Duration::from_millis(200)).await;
        assert_eq!(events.lock().unwrap().len(), after_error);
    }

    // The other dialog ops wait for a human too, so they renew as well.
    #[tokio::test]
    async fn the_save_dialog_renews_the_deadline_while_it_waits() {
        let surface = Arc::new(RecordingSurface::default());
        surface.set_dialog(
            Duration::from_millis(260),
            Ok(Some("/tmp/ignored".to_string())),
        );
        let (progress, events) = progress_log();

        let saved = run_with_progress(
            Arc::clone(&surface),
            wire::OP_SAVE_SESSION_EXPORT,
            json!({"hostOrigin": "http://127.0.0.1:51000", "exportUrl": "/export/1", "fileName": "a.md"}),
            progress,
            Duration::from_millis(60),
        )
        .await
        .expect("the save dialog answers");

        assert_eq!(saved, Value::from("/tmp/session.md"));
        assert!(!events.lock().unwrap().is_empty());
    }

    // Nothing else changes: an op that does not wait for a human keeps its plain
    // silence rule, so the daemon's 5s deadline still catches a dead app.
    #[tokio::test]
    async fn ops_that_do_not_wait_for_a_human_emit_no_progress() {
        let (progress, events) = progress_log();
        run_with_progress(
            Arc::new(RecordingSurface::default()),
            wire::OP_OPEN_DEVTOOLS,
            json!({"label": "native-landing"}),
            progress,
            Duration::from_millis(1),
        )
        .await
        .expect("open_devtools");
        assert!(events.lock().unwrap().is_empty());
    }

    // The renewal interval is only safe while one MISSED frame still fits inside
    // the daemon's idle deadline. This pins the two constants to each other
    // across the crate boundary, so raising either one alone is a test failure
    // instead of a field report.
    #[test]
    fn one_missed_keepalive_still_lands_inside_the_daemon_deadline() {
        assert!(
            SURFACE_KEEPALIVE_INTERVAL * 2 <= picot_host::daemon::admin::SURFACE_FORWARD_TIMEOUT,
            "keepalive {:?} must survive one missed frame inside the daemon deadline {:?}",
            SURFACE_KEEPALIVE_INTERVAL,
            picot_host::daemon::admin::SURFACE_FORWARD_TIMEOUT
        );
    }

    #[tokio::test]
    async fn every_forwarded_row_decodes_onto_the_app_surface() {
        let surface = Arc::new(RecordingSurface::default());

        run(
            Arc::clone(&surface),
            wire::OP_OPEN_WORKSPACE_WINDOW,
            json!({
                "hostOrigin": "http://127.0.0.1:51000",
                "target": {
                    "workspaceId": "w1",
                    "sessionId": "s1",
                    "instanceId": "i1",
                    "ownerId": "o1",
                    "workspaceGeneration": 4,
                },
                "label": "native-workspace-w1",
                "owner": "o1",
                "capability": "cap-1",
            }),
        )
        .await
        .expect("open_workspace_window");

        run(
            Arc::clone(&surface),
            wire::OP_OPEN_DEVTOOLS,
            json!({"label": "native-landing"}),
        )
        .await
        .expect("open_devtools");
        run(
            Arc::clone(&surface),
            wire::OP_FOCUS_WINDOW,
            json!({"label": "native-workspace-w1"}),
        )
        .await
        .expect("focus_window");
        run(
            Arc::clone(&surface),
            wire::OP_NOTIFICATION_ACTIVATED,
            json!({
                "payload": {
                    "type": "notification_activated",
                    "workspaceId": "w1",
                    "sessionId": "s1",
                    "sessionFile": "/tmp/sessions/w1/s1.jsonl",
                    "cwd": "/tmp/proj",
                }
            }),
        )
        .await
        .expect("notification_activated");
        run(
            Arc::clone(&surface),
            wire::OP_CLOSE_WINDOW,
            json!({"label": "native-landing", "requestId": "close-1"}),
        )
        .await
        .expect("close_window");
        run(
            Arc::clone(&surface),
            wire::OP_CANCEL_WINDOW_CLOSE,
            json!({"label": "native-landing", "requestId": "close-1"}),
        )
        .await
        .expect("cancel_window_close");
        run(Arc::clone(&surface), wire::OP_MENU_STATE_CHANGED, json!({}))
            .await
            .expect("menu_state_changed");
        run(Arc::clone(&surface), wire::OP_RELAUNCH_APP, json!({}))
            .await
            .expect("relaunch_app");

        let pane = run(
            Arc::clone(&surface),
            wire::OP_PANE,
            json!({"op": {"kind": "create", "paneId": "p1", "windowLabel": "native-landing", "url": "https://example.com", "rect": {"x": 1.0, "y": 2.0, "width": 3.0, "height": 4.0}}}),
        )
        .await
        .expect("pane");
        assert_eq!(pane, Value::from("pane-answer"));

        let picked = run(Arc::clone(&surface), wire::OP_PICK_FOLDER, json!({}))
            .await
            .expect("pick_folder");
        assert_eq!(picked, Value::from("/tmp/picked"));
        run(
            Arc::clone(&surface),
            wire::OP_PICK_IMAGE_FILES,
            json!({"initialDir": "/tmp/images"}),
        )
        .await
        .expect("pick_image_files");
        run(
            Arc::clone(&surface),
            wire::OP_SAVE_TEXT_FILE,
            json!({
                "suggestedName": "handoff.md",
                "contents": "## brief",
                "initialDir": "/tmp/exports",
            }),
        )
        .await
        .expect("save_text_file");
        run(
            Arc::clone(&surface),
            wire::OP_SAVE_SESSION_EXPORT,
            json!({
                "hostOrigin": "http://127.0.0.1:51000",
                "exportUrl": "/v2/session-export/0123456789abcdef0123456789abcdef",
                "fileName": "session.md",
                "initialDir": null,
            }),
        )
        .await
        .expect("save_session_export");
        run(Arc::clone(&surface), wire::OP_CHECK_FOR_UPDATE, json!({}))
            .await
            .expect("check_for_update");
        run(
            Arc::clone(&surface),
            wire::OP_DOWNLOAD_AND_INSTALL_UPDATE,
            json!({}),
        )
        .await
        .expect("download_and_install_update");

        let calls = surface.calls();
        assert_eq!(calls.len(), 15, "one call per forwarded row: {calls:?}");
        assert_eq!(calls[0].0, "open_workspace_window");
        assert_eq!(
            calls[0].1,
            json!({
                "hostOrigin": "http://127.0.0.1:51000",
                "target": {
                    "workspaceId": "w1",
                    "sessionId": "s1",
                    "instanceId": "i1",
                    "ownerId": "o1",
                    "workspaceGeneration": 4,
                },
                "label": "native-workspace-w1",
                "owner": "o1",
                "capability": "cap-1",
            })
        );
        assert_eq!(calls[2].0, "focus_window");
        assert_eq!(calls[2].1, json!("native-workspace-w1"));
        assert_eq!(
            calls[3].0, "notification_activated",
            "the notification op is decoded between focus_window and close_window"
        );
        assert_eq!(
            calls[3].1,
            json!({
                "type": "notification_activated",
                "workspaceId": "w1",
                "sessionId": "s1",
                "sessionFile": "/tmp/sessions/w1/s1.jsonl",
                "cwd": "/tmp/proj",
            }),
            "the payload reaches the surface exactly as the daemon sent it"
        );
        assert_eq!(calls[4].1, json!(["native-landing", "close-1"]));
        assert_eq!(
            calls[8].1,
            json!({
                "kind": "create",
                "paneId": "p1",
                "windowLabel": "native-landing",
                "url": "https://example.com",
                "rect": {"x": 1.0, "y": 2.0, "width": 3.0, "height": 4.0},
            }),
            "the pane op survives the round trip with its exact shape"
        );
        assert_eq!(calls[9].0, "pick_folder");
        assert_eq!(calls[10].1, json!("/tmp/images"));
        assert_eq!(
            calls[11].1,
            json!(["handoff.md", "## brief", "/tmp/exports"])
        );
        assert_eq!(
            calls[12].1,
            json!([
                "http://127.0.0.1:51000",
                "/v2/session-export/0123456789abcdef0123456789abcdef",
                "session.md",
                null
            ])
        );
        assert_eq!(calls[14].0, "download_and_install_update");
    }

    #[tokio::test]
    async fn progress_frames_reach_the_sink_the_pump_handed_over() {
        // The pump's sink is what turns an updater callback into a
        // `surface_progress` frame; here it is a recording closure.
        let surface = Arc::new(RecordingSurface::default());
        let seen = Arc::new(Mutex::new(Vec::<Value>::new()));
        let sink: ProgressSink = {
            let seen = Arc::clone(&seen);
            Arc::new(move |event: Value| seen.lock().unwrap().push(event))
        };
        ForwardedSurfaceOps::new(surface)
            .execute(wire::OP_DOWNLOAD_AND_INSTALL_UPDATE, json!({}), sink)
            .await
            .expect("the streaming op completes");
        assert_eq!(
            *seen.lock().unwrap(),
            vec![json!({"phase": "download"})],
            "the updater's progress must reach the pump's sink"
        );
    }

    #[tokio::test]
    async fn a_missing_or_unknown_argument_never_reaches_the_app_surface() {
        let surface = Arc::new(RecordingSurface::default());
        let unknown = run(Arc::clone(&surface), "not_an_op", json!({}))
            .await
            .expect_err("an unknown op is refused");
        assert!(unknown.contains("not_an_op"), "{unknown}");

        let missing = run(
            Arc::clone(&surface),
            wire::OP_CLOSE_WINDOW,
            json!({"label": "x"}),
        )
        .await
        .expect_err("a missing requestId is refused");
        assert!(missing.contains("requestId"), "{missing}");

        let malformed = run(
            Arc::clone(&surface),
            wire::OP_PANE,
            json!({"op": {"kind": "create"}}),
        )
        .await
        .expect_err("a malformed pane op is refused");
        assert!(malformed.contains("pane op"), "{malformed}");

        assert!(
            surface.calls().is_empty(),
            "a refused decode must not touch the app: {:?}",
            surface.calls()
        );
    }

    #[tokio::test]
    async fn a_cancelled_picker_answers_null() {
        struct NoPick;
        #[async_trait::async_trait]
        impl AppSurface for NoPick {
            async fn open_workspace_window(
                &self,
                _host_origin: &str,
                _target: &RuntimeTarget,
                _label: &str,
                _owner: &str,
                _capability: &str,
            ) -> Result<(), String> {
                Err("unused".into())
            }
            async fn open_devtools(&self, _label: &str) -> Result<(), String> {
                Err("unused".into())
            }
            async fn focus_window(&self, _label: &str) -> Result<(), String> {
                Err("unused".into())
            }
            async fn close_window(&self, _label: &str, _request_id: &str) -> Result<(), String> {
                Err("unused".into())
            }
            async fn cancel_window_close(
                &self,
                _label: &str,
                _request_id: &str,
            ) -> Result<(), String> {
                Err("unused".into())
            }
            async fn menu_state_changed(&self) -> Result<(), String> {
                Err("unused".into())
            }
            async fn relaunch_app(&self) -> Result<(), String> {
                Err("unused".into())
            }
            async fn pane(&self, _op: PaneOp) -> Result<Value, String> {
                Err("unused".into())
            }
            async fn pick_folder(&self) -> Result<Option<String>, String> {
                Ok(None)
            }
            async fn pick_image_files(
                &self,
                _initial_dir: Option<String>,
            ) -> Result<Value, String> {
                Err("unused".into())
            }
            async fn save_text_file(
                &self,
                _suggested_name: &str,
                _contents: &str,
                _initial_dir: Option<String>,
            ) -> Result<Value, String> {
                Ok(Value::Null)
            }

            async fn save_session_export(
                &self,
                _host_origin: &str,
                _export_url: &str,
                _file_name: &str,
                _initial_dir: Option<String>,
            ) -> Result<Value, String> {
                Err("unused".into())
            }
            async fn check_for_update(&self) -> Result<Value, String> {
                Err("unused".into())
            }
            async fn download_and_install_update(
                &self,
                _progress: ProgressSink,
            ) -> Result<Value, String> {
                Err("unused".into())
            }
        }
        let ops = ForwardedSurfaceOps::new(Arc::new(NoPick));
        let cancelled = ops
            .execute(wire::OP_PICK_FOLDER, json!({}), no_progress())
            .await
            .expect("a cancelled picker is not an error");
        assert_eq!(cancelled, Value::Null);
    }

    #[test]
    fn the_pane_wire_shape_round_trips_every_variant() {
        let variants = vec![
            PaneOp::Create {
                pane_id: "p".into(),
                window_label: "w".into(),
                url: "https://example.com".into(),
                rect: PaneRect {
                    x: 0.0,
                    y: 0.0,
                    width: 10.0,
                    height: 20.0,
                },
            },
            PaneOp::SetRect {
                pane_id: "p".into(),
                rect: PaneRect {
                    x: 1.0,
                    y: 2.0,
                    width: 3.0,
                    height: 4.0,
                },
            },
            PaneOp::SetVisible {
                pane_id: "p".into(),
                visible: true,
            },
            PaneOp::EvalJson {
                pane_id: "p".into(),
                expression: "1+1".into(),
            },
            PaneOp::Navigate {
                pane_id: "p".into(),
                url: "https://example.com".into(),
            },
            PaneOp::Url {
                pane_id: "p".into(),
            },
            PaneOp::Destroy {
                pane_id: "p".into(),
            },
        ];
        for op in variants {
            let wire = serde_json::to_value(&op).expect("serializes");
            let decoded: PaneOp = serde_json::from_value(wire.clone()).expect("deserializes");
            assert_eq!(decoded, op, "round trip changed the op: {wire}");
        }
    }
}
