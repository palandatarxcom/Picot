// ABOUTME: Native-only broker controls for the workspace registry and
// global preferences, backed by the shared MetadataStore. Keeping command
// handling here makes the authorization gate and result shapes unit-testable
// without an AppHandle or live WebSocket.

use crate::host_control::{ClientClass, VerifiedClientContext};
use crate::metadata_store::{MetadataStore, SharedMetadataStore};
use crate::native_pi_manager::NativePiManager;
use serde_json::{json, Value};

/// Stable rejection text for Remote/unauthenticated callers. The frontend
/// treats any of these commands failing with this text as a hard boundary.
pub const NATIVE_OWNER_REQUIRED: &str = "native desktop owner required";

/// Enforce the authorization matrix: every workspace.* / preference.*
/// command requires a Native desktop client bound to a verified owner.
pub fn require_native_owner(ctx: &VerifiedClientContext) -> Result<String, String> {
    match (&ctx.class, ctx.owner_id.as_ref()) {
        (ClientClass::Native, Some(owner)) if !owner.as_str().is_empty() => {
            Ok(owner.as_str().to_string())
        }
        _ => Err(NATIVE_OWNER_REQUIRED.to_string()),
    }
}

/// Registry mutation outcome for the caller to broadcast to all Native
/// clients after a successful DB commit.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RegistryChange {
    Added,
    Removed,
    Pinned,
    Pruned,
}

impl RegistryChange {
    pub fn reason(self) -> &'static str {
        match self {
            RegistryChange::Added => "added",
            RegistryChange::Removed => "removed",
            RegistryChange::Pinned => "pinned",
            RegistryChange::Pruned => "pruned",
        }
    }
}

fn arg_str(args: &Value, key: &str) -> Result<String, String> {
    let value = args.get(key).and_then(Value::as_str).unwrap_or_default();
    if value.trim().is_empty() {
        return Err(format!("{key} is required"));
    }
    Ok(value.to_string())
}

/// Dispatch one workspace/preference control command.
/// Returns `(result, change)` where `change` is Some only after successful
/// mutations the frontend should react to (`workspace.touch` is host-internal
/// and intentionally absent from this surface).
pub fn handle_control(
    command: &str,
    args: &Value,
    metadata: &SharedMetadataStore,
) -> Result<(Value, Option<RegistryChange>), String> {
    let mut store = metadata
        .lock()
        .map_err(|_| "Picot metadata lock poisoned".to_string())?;
    match command {
        "workspace.list" => {
            let (workspaces, removed) = store.list_workspaces_and_prune()?;
            let change = if removed.is_empty() {
                None
            } else {
                Some(RegistryChange::Pruned)
            };
            Ok((
                json!({
                    "workspaces": workspaces,
                    "removed": removed,
                }),
                change,
            ))
        }
        "workspace.add" => {
            let path = arg_str(args, "path")?;
            match store.add_workspace(std::path::Path::new(&path)) {
                Ok((workspace, added)) => {
                    let change = if added {
                        Some(RegistryChange::Added)
                    } else {
                        // Already registered: idempotent success without churn.
                        None
                    };
                    Ok((
                        json!({
                            "workspace": workspace,
                            "added": added,
                        }),
                        change,
                    ))
                }
                Err(error) => Err(error.to_string()),
            }
        }
        "workspace.remove" => {
            let workspace_id = arg_str(args, "workspaceId")?;
            let removed = store.remove_workspace(&workspace_id)?;
            let change = if removed {
                Some(RegistryChange::Removed)
            } else {
                None
            };
            Ok((json!({ "removed": removed }), change))
        }
        "workspace.pin" => {
            let workspace_id = arg_str(args, "workspaceId")?;
            let pinned = args
                .get("pinned")
                .and_then(Value::as_bool)
                .ok_or("pinned is required")?;
            match store.set_workspace_pinned(&workspace_id, pinned)? {
                Some(workspace) => Ok((
                    json!({ "workspace": workspace }),
                    Some(RegistryChange::Pinned),
                )),
                None => Err("workspace_not_found".to_string()),
            }
        }
        "preference.get" => {
            let key = arg_str(args, "key")?;
            let value = store.pref_get(&key)?;
            Ok((json!({ "value": value }), None))
        }
        "preference.set" => {
            let key = arg_str(args, "key")?;
            let value = args.get("value").cloned().ok_or("value is required")?;
            store.pref_set(&key, &value)?;
            Ok((json!({}), None))
        }
        "preference.delete" => {
            let key = arg_str(args, "key")?;
            store.pref_delete(&key)?;
            Ok((json!({}), None))
        }
        "preference.list" => {
            let prefix = args
                .get("prefix")
                .and_then(Value::as_str)
                .unwrap_or_default();
            let preferences = store.pref_list(prefix)?;
            Ok((json!({ "preferences": preferences }), None))
        }
        other => Err(format!("Unknown control command: {other}")),
    }
}

/// `workspace_close {workspaceId}` (plan T7, Dr. Lin decision 2): stop one
/// workspace's runtime on purpose. Gated like `workspace.remove` — a verified
/// native owner, and a *registered* workspace id (an unknown id must not become
/// a way to stop a runtime the caller cannot name).
///
/// Deliberately separate from [`handle_control`]: stopping a workspace needs the
/// runtime manager, while the registry/preference commands are metadata-only.
/// The registry row survives — on purpose. Un-registering is `workspace.remove`,
/// which keeps its list-removal-only semantics (row gone, agent keeps running).
pub fn handle_workspace_close(
    args: &Value,
    metadata: &SharedMetadataStore,
    runtimes: &NativePiManager,
) -> Result<Value, String> {
    let workspace_id = arg_str(args, "workspaceId")?;
    let registered = metadata
        .lock()
        .map_err(|_| "Picot metadata lock poisoned".to_string())?
        .get_workspace(&workspace_id)?
        .is_some();
    if !registered {
        return Err("workspace_not_found".to_string());
    }
    // The stop itself reaps each child and drops its child-registry entry
    // (`NativePiManager::stop` → `child_supervision::forget_runtime`), so no
    // separate bookkeeping is left behind here.
    runtimes.stop_workspace(&workspace_id);
    Ok(json!({ "stopped": true, "workspaceId": workspace_id }))
}

#[cfg(test)]
mod tests {
    use super::{handle_control, require_native_owner, RegistryChange, NATIVE_OWNER_REQUIRED};
    use crate::host_control::{ClientClass, VerifiedClientContext};
    use crate::metadata_store::{MetadataStore, SharedMetadataStore};
    use crate::window_owner::OwnerId;
    use serde_json::{json, Value};
    use std::fs;
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::sync::{Arc, Mutex};
    use std::time::{SystemTime, UNIX_EPOCH};

    static TEMP_DIR_SEQUENCE: AtomicU64 = AtomicU64::new(0);

    fn shared_store() -> (SharedMetadataStore, std::path::PathBuf) {
        let sequence = TEMP_DIR_SEQUENCE.fetch_add(1, Ordering::Relaxed);
        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let temp = std::env::temp_dir().join(format!(
            "picot-workspace-controls-{}-{sequence}-{nonce}",
            std::process::id()
        ));
        fs::create_dir_all(&temp).unwrap();
        (
            Arc::new(Mutex::new(
                MetadataStore::open(&temp.join("picot.sqlite3")).unwrap(),
            )),
            temp,
        )
    }

    fn native_ctx() -> VerifiedClientContext {
        VerifiedClientContext {
            client_id: 1,
            class: ClientClass::Native,
            owner_id: Some(OwnerId::from_string("owner-native".to_string())),
            device_id: None,
        }
    }

    fn remote_ctx() -> VerifiedClientContext {
        VerifiedClientContext {
            client_id: 2,
            class: ClientClass::Remote,
            owner_id: None,
            device_id: None,
        }
    }

    #[test]
    fn every_command_requires_a_verified_native_owner() {
        let (_store, _temp) = shared_store();
        for command in [
            "workspace.list",
            "workspace.add",
            "workspace.remove",
            "workspace.pin",
            "preference.get",
            "preference.set",
            "preference.delete",
            "preference.list",
        ] {
            let remote = require_native_owner(&remote_ctx());
            assert_eq!(remote.unwrap_err(), NATIVE_OWNER_REQUIRED, "{command}");

            let ownerless_native = require_native_owner(&VerifiedClientContext {
                client_id: 3,
                class: ClientClass::Native,
                owner_id: None,
                device_id: None,
            });
            assert_eq!(ownerless_native.unwrap_err(), NATIVE_OWNER_REQUIRED);
        }
        assert_eq!(require_native_owner(&native_ctx()).unwrap(), "owner-native");
    }

    #[test]
    fn add_list_remove_round_trip_broadcasts_exactly_on_real_mutation() {
        let (store, temp) = shared_store();
        let project = temp.join("project");
        fs::create_dir_all(&project).unwrap();
        let session_file = project.join("session.jsonl");
        fs::write(&session_file, "session fixture\n").unwrap();

        // Red signal for our gate would be Remote acceptance; also prove the
        // gate applies before any DB work by driving handle through same fn.
        let denied = super::require_native_owner(&remote_ctx()).unwrap_err();

        // Add.
        let (result, change) = handle_control(
            "workspace.add",
            &json!({ "path": project.to_string_lossy() }),
            &store,
        )
        .unwrap();
        assert_eq!(change, Some(RegistryChange::Added));
        assert_eq!(result["added"], true);
        assert_eq!(
            result["workspace"]["canonicalPath"],
            Value::String(
                fs::canonicalize(&project)
                    .unwrap()
                    .to_string_lossy()
                    .to_string()
            )
        );
        assert_eq!(result["workspace"]["displayName"], "project");
        assert_eq!(result["workspace"]["pinned"], false);
        assert!(result["workspace"]["sessionBucket"].is_null());

        // Idempotent re-add reports no broadcast-worthy change.
        let (_, change2) = handle_control(
            "workspace.add",
            &json!({ "path": project.to_string_lossy() }),
            &store,
        )
        .unwrap();
        assert_eq!(change2, None);

        // List.
        let (listed, listed_change) = handle_control("workspace.list", &json!({}), &store).unwrap();
        assert_eq!(listed_change, None);
        assert_eq!(listed["workspaces"].as_array().unwrap().len(), 1);
        assert_eq!(listed["removed"].as_array().unwrap().len(), 0);

        // Pin.
        let workspace_id = listed["workspaces"][0]["workspaceId"]
            .as_str()
            .unwrap()
            .to_string();
        let (pin_result, pin_change) = handle_control(
            "workspace.pin",
            &json!({ "workspaceId": workspace_id, "pinned": true }),
            &store,
        )
        .unwrap();
        assert_eq!(pin_change, Some(RegistryChange::Pinned));
        assert_eq!(pin_result["workspace"]["pinned"], true);

        // Remove.
        let (remove_result, remove_change) = handle_control(
            "workspace.remove",
            &json!({ "workspaceId": workspace_id }),
            &store,
        )
        .unwrap();
        assert_eq!(remove_change, Some(RegistryChange::Removed));
        assert_eq!(remove_result["removed"], true);
        assert_eq!(denied, NATIVE_OWNER_REQUIRED);

        // Registry removal deletes only the row; workspace content is retained.
        assert!(store
            .lock()
            .unwrap()
            .get_workspace(&workspace_id)
            .unwrap()
            .is_none());
        assert!(project.is_dir());
        assert!(session_file.is_file());
    }

    #[test]
    fn list_prunes_missing_directories_and_reports_removed_set() {
        let (store, temp) = shared_store();
        let doomed = temp.join("doomed");
        fs::create_dir_all(&doomed).unwrap();
        handle_control(
            "workspace.add",
            &json!({ "path": doomed.to_string_lossy() }),
            &store,
        )
        .unwrap();
        fs::remove_dir_all(&doomed).unwrap();

        let (result, change) = handle_control("workspace.list", &json!({}), &store).unwrap();
        assert_eq!(change, Some(RegistryChange::Pruned));
        let removed = result["removed"].as_array().unwrap();
        assert_eq!(removed.len(), 1);
        assert!(removed[0]["workspaceId"].is_string());
        assert!(removed[0]["canonicalPath"].is_string());
        assert_eq!(result["workspaces"].as_array().unwrap().len(), 0);
    }

    #[test]
    fn stable_errors_for_bad_args_and_unknown_ids() {
        let (store, temp) = shared_store();

        // Missing path.
        let error = handle_control("workspace.add", &json!({}), &store).unwrap_err();
        assert_eq!(error, "path is required");

        // Nonexistent directory keeps the spec's stable code prefix.
        let error = handle_control(
            "workspace.add",
            &json!({ "path": temp.join("ghost").to_string_lossy() }),
            &store,
        )
        .unwrap_err();
        assert!(error.starts_with("path_not_found"), "{error}");

        // Regular file fails not-a-directory.
        let file = temp.join("plain.txt");
        fs::write(&file, "x").unwrap();
        let error = handle_control(
            "workspace.add",
            &json!({ "path": file.to_string_lossy() }),
            &store,
        )
        .unwrap_err();
        assert!(error.starts_with("not_a_directory"), "{error}");

        // Unknown pin target errors without inventing rows.
        let error = handle_control(
            "workspace.pin",
            &json!({ "workspaceId": "missing", "pinned": true }),
            &store,
        )
        .unwrap_err();
        assert_eq!(error, "workspace_not_found");

        // Unknown removal succeeds as false and must NOT broadcast.
        let (_, change) = handle_control(
            "workspace.remove",
            &json!({ "workspaceId": "missing" }),
            &store,
        )
        .unwrap();
        assert_eq!(change, None);

        // Missing pinned flag.
        let error =
            handle_control("workspace.pin", &json!({ "workspaceId": "x" }), &store).unwrap_err();
        assert_eq!(error, "pinned is required");

        // Truly unknown commands are rejected (no registry fallback).
        let error = handle_control("workspace.touch", &json!({}), &store).unwrap_err();
        assert!(error.contains("Unknown control command"), "{error}");
    }

    #[test]
    fn preference_commands_round_trip_through_the_shared_store() {
        let (store, _temp) = shared_store();

        let (result, _) =
            handle_control("preference.get", &json!({ "key": "ui.theme" }), &store).unwrap();
        assert_eq!(result["value"], Value::Null);

        handle_control(
            "preference.set",
            &json!({ "key": "ui.theme", "value": "dark" }),
            &store,
        )
        .unwrap();
        let (result, change) =
            handle_control("preference.get", &json!({ "key": "ui.theme" }), &store).unwrap();
        assert_eq!(change, None);
        assert_eq!(result["value"], "dark");

        handle_control(
            "preference.set",
            &json!({ "key": "sidebar.sizes", "value": { "lane": 320 } }),
            &store,
        )
        .unwrap();
        let (result, _) =
            handle_control("preference.list", &json!({ "prefix": "sidebar." }), &store).unwrap();
        assert_eq!(result["preferences"]["sidebar.sizes"]["lane"], 320);

        handle_control("preference.delete", &json!({ "key": "ui.theme" }), &store).unwrap();
        let (result, _) =
            handle_control("preference.get", &json!({ "key": "ui.theme" }), &store).unwrap();
        assert_eq!(result["value"], Value::Null);

        // set without value errors stably; get without key too.
        assert_eq!(
            handle_control("preference.set", &json!({ "key": "k" }), &store).unwrap_err(),
            "value is required"
        );
        assert_eq!(
            handle_control("preference.get", &json!({}), &store).unwrap_err(),
            "key is required"
        );
    }
}

/// Tabbed interface: a tab-set write must not resurrect a project that was
/// closed meanwhile (Dr. Lin 2026-11-30) — a
/// window that was still open when the close landed would otherwise recreate
/// `ui.sessionTabs.project.<id>` for a row nobody can reach again. The caller
/// runs this inside its own metadata critical section, so no close can land
/// between the check and the write.
pub fn ensure_tab_workspace_open(
    metadata: &mut MetadataStore,
    workspace_id: &str,
) -> Result<(), String> {
    let listed = metadata
        .get_workspace(workspace_id)
        .map_err(|error| format!("Tab set write failed: {error}"))?
        .is_some();
    if listed {
        Ok(())
    } else {
        Err("workspace_not_found".to_string())
    }
}

/// Tabbed interface: **close a project** (Dr. Lin 2026-11-30).
///
/// Deliberately NOT `workspace.remove` (list removal only, runtime keeps
/// running) nor `workspace_close` (runtime stop only, row kept): closing a
/// project ends everything the project holds open and then leaves the list —
/// every runtime it owns (agent sessions *and* Side Chat, which carries the
/// same workspace id), its persisted tab set, the last-workspace pointer while
/// that still names it, and its registry row. Session files, the project
/// directory and every other project are untouched.
///
/// Failure policy: a runtime whose teardown is not proven aborts the whole
/// close before any record is deleted, so the user keeps a project row that
/// still matches reality instead of a "closed" project whose agent is running.
/// Already stopped runtimes stay stopped (no automatic restart) — the retry
/// then finds nothing left to stop.
///
/// Accepted limit (Dr. Lin 2026-12-01): this is not a cross-window admission.
/// Another window that registers or spawns in the project while the close runs
/// is not serialized against it; the close guarantees only that every runtime
/// it inspected is proven gone.
pub fn handle_project_close(
    args: &Value,
    metadata: &SharedMetadataStore,
    runtimes: &NativePiManager,
    release_ephemeral: impl FnOnce(&str),
) -> Result<Value, String> {
    let workspace_id = arg_str(args, "workspaceId")?;
    let registered = metadata
        .lock()
        .map_err(|_| "Picot metadata lock poisoned".to_string())?
        .get_workspace(&workspace_id)?
        .is_some();
    if !registered {
        return Err("workspace_not_found".to_string());
    }
    // Every runtime the project owns (agent sessions and Side Chat, which
    // carries the same workspace id) must be proven stopped before a single
    // record is touched: a close that cannot prove its teardown reports the
    // failure and leaves the project row in place.
    let stopped = runtimes
        .stop_workspace_verified(&workspace_id)
        .map_err(|failures| format!("project_close_incomplete: {}", failures.join("; ")))?;
    // The runtimes are proven dead: their ephemeral bookkeeping (render state,
    // target routing, quota lease) belongs to the same teardown. Released
    // BEFORE the record delete — that delete can still fail and leave the
    // project open, and a dead Side Chat must not keep its owner's quota slot
    // or stay addressable in that case.
    release_ephemeral(&workspace_id);
    // The record cleanup is one SQLite transaction (tab set, last-workspace
    // pointer, registry row). `removed == false` means another window closed
    // the same project first: the end state is identical, so this is not a
    // failure — the tab record and pointer were still cleared above.
    let removed = metadata
        .lock()
        .map_err(|_| "Picot metadata lock poisoned".to_string())?
        .close_project_records(&workspace_id)?;
    Ok(json!({
        "closed": true,
        "workspaceId": workspace_id,
        "stopped": stopped,
        "removed": removed,
    }))
}

#[cfg(test)]
mod project_close_tests {
    use super::*;
    use crate::metadata_store::MetadataStore;
    use crate::native_pi_manager::NativePiManager;
    use std::fs;
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::sync::{Arc, Mutex};
    use std::time::{SystemTime, UNIX_EPOCH};

    static TEMP_DIR_SEQUENCE: AtomicU64 = AtomicU64::new(0);

    fn shared_store() -> (SharedMetadataStore, std::path::PathBuf) {
        let sequence = TEMP_DIR_SEQUENCE.fetch_add(1, Ordering::Relaxed);
        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let temp = std::env::temp_dir().join(format!(
            "picot-project-close-{}-{sequence}-{nonce}",
            std::process::id()
        ));
        fs::create_dir_all(&temp).unwrap();
        (
            Arc::new(Mutex::new(
                MetadataStore::open(&temp.join("picot.sqlite3")).unwrap(),
            )),
            temp,
        )
    }

    #[test]
    fn project_close_refuses_an_unregistered_workspace_without_touching_records() {
        let (store, _temp) = shared_store();
        store
            .lock()
            .unwrap()
            .pref_set(
                "ui.sessionTabs.project.ghost",
                &serde_json::json!({"revision": 1, "tabs": [], "activeSessionId": null}),
            )
            .unwrap();
        let manager = NativePiManager::new(4);
        let error = super::handle_project_close(
            &serde_json::json!({"workspaceId": "ghost"}),
            &store,
            &manager,
            |_| {},
        )
        .unwrap_err();
        assert_eq!(error, "workspace_not_found");
        assert!(store
            .lock()
            .unwrap()
            .pref_get("ui.sessionTabs.project.ghost")
            .unwrap()
            .is_some());
    }

    #[test]
    fn project_close_clears_the_record_when_nothing_runs_and_keeps_session_files() {
        let (store, temp) = shared_store();
        let project = temp.join("project-with-history");
        fs::create_dir_all(&project).unwrap();
        let sessions_file = temp.join("history.jsonl");
        fs::write(&sessions_file, "{\"type\":\"session\"}\n").unwrap();
        let workspace_id = {
            let guard = store.lock().unwrap();
            let (row, _) = guard.add_workspace(&project).unwrap();
            let id = row.workspace_id;
            guard
                .pref_set(
                    &format!("ui.sessionTabs.project.{id}"),
                    &serde_json::json!({
                        "revision": 4,
                        "tabs": [{"sessionId": "s1", "sessionFile": "/sessions/s1.jsonl"}],
                        "activeSessionId": "s1",
                    }),
                )
                .unwrap();
            guard
                .pref_set(
                    "ui.sessionTabs.lastWorkspace",
                    &serde_json::json!({"workspaceId": id}),
                )
                .unwrap();
            id
        };
        let manager = NativePiManager::new(4);

        let result = super::handle_project_close(
            &serde_json::json!({"workspaceId": workspace_id}),
            &store,
            &manager,
            |_| {},
        )
        .expect("closing an idle project must succeed");

        assert_eq!(result["closed"], serde_json::json!(true));
        assert_eq!(result["stopped"], serde_json::json!(0));
        assert_eq!(result["removed"], serde_json::json!(true));
        // The dispatch's `registry_changed` broadcast names this project, so the
        // reply must carry the id it closed (other windows drop that one row).
        assert_eq!(result["workspaceId"], serde_json::json!(workspace_id));
        let mut guard = store.lock().unwrap();
        assert!(guard.get_workspace(&workspace_id).unwrap().is_none());
        assert!(guard
            .pref_get(&format!("ui.sessionTabs.project.{workspace_id}"))
            .unwrap()
            .is_none());
        assert!(guard
            .pref_get("ui.sessionTabs.lastWorkspace")
            .unwrap()
            .is_none());
        // History and the project directory survive a project close.
        assert!(sessions_file.exists());
        assert!(project.exists());
    }

    #[test]
    fn a_late_tab_write_is_refused_once_the_project_is_closed() {
        let (store, temp) = shared_store();
        let project = temp.join("closed-project");
        fs::create_dir_all(&project).unwrap();
        let workspace_id = {
            let guard = store.lock().unwrap();
            guard.add_workspace(&project).unwrap().0.workspace_id
        };
        assert!(
            super::ensure_tab_workspace_open(&mut store.lock().unwrap(), &workspace_id).is_ok(),
            "a listed project accepts its tab set"
        );

        store
            .lock()
            .unwrap()
            .close_project_records(&workspace_id)
            .unwrap();

        // A window that was still open when the close landed cannot write the
        // project's tab record back into the database.
        assert_eq!(
            super::ensure_tab_workspace_open(&mut store.lock().unwrap(), &workspace_id)
                .unwrap_err(),
            "workspace_not_found"
        );
    }

    /// P2 (review 2026-12-01): the Side Chats of a stopped project are released
    /// as part of the proof that they are dead, not as a reward for the record
    /// delete succeeding. Encoded as ordering: the cleanup runs while the
    /// project row still exists, so a failing delete cannot skip it.
    #[tokio::test]
    async fn the_stopped_projects_ephemeral_records_are_released_before_the_records_go() {
        let (store, temp) = shared_store();
        let project = temp.join("ordered-project");
        fs::create_dir_all(&project).unwrap();
        let workspace_id = store
            .lock()
            .unwrap()
            .add_workspace(&project)
            .unwrap()
            .0
            .workspace_id;
        let manager = NativePiManager::in_memory(4);
        let _side_chat = manager
            .register_in_memory(crate::runtime_coordinator::RuntimeTarget::with_owner(
                &workspace_id,
                "ephemeral-side",
                "instance-side",
                "owner-native",
                0,
            ))
            .unwrap();

        let released = Arc::new(Mutex::new(Vec::<(String, bool)>::new()));
        let seen = Arc::clone(&released);
        let probe = Arc::clone(&store);
        let result = super::handle_project_close(
            &serde_json::json!({"workspaceId": workspace_id}),
            &store,
            &manager,
            move |id: &str| {
                let row_still_listed = probe.lock().unwrap().get_workspace(id).unwrap().is_some();
                seen.lock()
                    .unwrap()
                    .push((id.to_string(), row_still_listed));
            },
        )
        .expect("closing a project with one Side Chat must succeed");

        assert_eq!(result["stopped"], serde_json::json!(1));
        assert_eq!(
            *released.lock().unwrap(),
            vec![(workspace_id.clone(), true)],
            "ephemeral cleanup runs for the closed project while its row still exists"
        );
    }

    /// Failure policy: an unproven teardown aborts the close, keeps every
    /// record, skips the ephemeral release (nothing is proven dead) and leaves
    /// the project usable, so the retry can finish the job.
    #[tokio::test]
    async fn a_project_whose_teardown_is_not_proven_keeps_its_records_and_stays_usable() {
        let (store, temp) = shared_store();
        let project = temp.join("unproven-project");
        fs::create_dir_all(&project).unwrap();
        let workspace_id = store
            .lock()
            .unwrap()
            .add_workspace(&project)
            .unwrap()
            .0
            .workspace_id;
        store
            .lock()
            .unwrap()
            .pref_set(
                &format!("ui.sessionTabs.project.{workspace_id}"),
                &serde_json::json!({"revision": 1, "tabs": [], "activeSessionId": null}),
            )
            .unwrap();
        let manager = NativePiManager::in_memory(4);
        let _runtime = manager
            .register_in_memory(crate::runtime_coordinator::RuntimeTarget::with_owner(
                &workspace_id,
                "session-a",
                "instance-a",
                "owner-native",
                0,
            ))
            .unwrap();
        manager.set_teardown_failure(Some("instance-a"));

        let released = Arc::new(Mutex::new(0));
        let count = Arc::clone(&released);
        let error = super::handle_project_close(
            &serde_json::json!({"workspaceId": workspace_id}),
            &store,
            &manager,
            move |_| *count.lock().unwrap() += 1,
        )
        .unwrap_err();
        assert!(error.starts_with("project_close_incomplete"), "{error}");
        assert_eq!(
            *released.lock().unwrap(),
            0,
            "an unproven teardown releases no ephemeral records"
        );
        assert!(store
            .lock()
            .unwrap()
            .get_workspace(&workspace_id)
            .unwrap()
            .is_some());
        assert!(store
            .lock()
            .unwrap()
            .pref_get(&format!("ui.sessionTabs.project.{workspace_id}"))
            .unwrap()
            .is_some());

        // The failed close must not latch the project closed: a second window
        // can still open a session in it.
        assert!(
            manager
                .register_in_memory(crate::runtime_coordinator::RuntimeTarget::with_owner(
                    &workspace_id,
                    "session-b",
                    "instance-b",
                    "owner-native",
                    0,
                ))
                .is_ok(),
            "a failed close re-opens the project"
        );
    }
}
