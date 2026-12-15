// ABOUTME: The per-window half of the restart migration: each window moves on its own, and a
// ABOUTME: window that cannot move is re-opened on the landing page instead of aborting the rest.

//! # window_migration (multi-window redesign §9)
//!
//! The restart transaction only replaces the daemon; the windows follow on
//! their own. One window's migration is four steps — save the live geometry,
//! destroy, wait for the label to be free, re-create at the new origin — and
//! **any** of them failing (a refused destroy, the 5s label deadline, a
//! re-create the platform rejects) sends *that* window to the landing route
//! instead of failing the transaction: a window on the wrong route beats a
//! window that is gone and beats a restart that never returns.
//!
//! The steps live behind [`WindowOps`] so the failure branches are provable
//! without a real `AppHandle`; the app's implementation is
//! `crate::main`'s `AppWindowOps`.

use super::restart::ViewMigration;

/// The migration step that failed.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MigrationStep {
    Destroy,
    ConfirmDestroyed,
    Recreate,
}

impl MigrationStep {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Destroy => "destroy",
            Self::ConfirmDestroyed => "confirm-destroyed",
            Self::Recreate => "re-create",
        }
    }
}

/// A failed step and why it failed.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MigrationFailure {
    pub step: MigrationStep,
    pub reason: String,
}

/// What became of one window.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ViewOutcome {
    /// Re-created at its captured route under the new origin.
    Migrated,
    /// The migration failed at `failure.step`; the window is on the landing
    /// page instead (never lost, never left pointing at the old daemon).
    Landed(MigrationFailure),
    /// Even the landing fallback failed: no window with this label exists.
    Lost {
        failure: MigrationFailure,
        landing: String,
    },
}

/// The window operations one migration needs, faked in the tests.
#[async_trait::async_trait]
pub trait WindowOps: Send + Sync {
    /// The geometry hand-off before the destroy (best effort, never fatal).
    async fn save_geometry(&self, label: &str);
    async fn destroy(&self, label: &str) -> Result<(), String>;
    /// Bounded wait for the destroyed label to be free again (Tauri refuses a
    /// duplicate label).
    async fn wait_destroyed(&self, label: &str) -> Result<(), String>;
    /// Re-create the window at `row.url` with `row.capability`.
    async fn reopen(&self, row: &ViewMigration) -> Result<(), String>;
    /// Give up the migration binding `row.owner` holds on `row.label`
    /// (`owner.detach`), so a landing owner can take the label: the daemon's
    /// registry refuses a label that any owner still holds.
    async fn release_binding(&self, row: &ViewMigration) -> Result<(), String>;
    /// Re-open the window at the landing route with a fresh landing owner,
    /// freeing the label first when an earlier step left the window in place.
    async fn reopen_landing(&self, row: &ViewMigration) -> Result<(), String>;
}

/// Migrate one window to its new origin, landing it if it cannot get there.
pub async fn migrate_view(ops: &dyn WindowOps, row: &ViewMigration) -> ViewOutcome {
    match relocate(ops, row).await {
        Ok(()) => ViewOutcome::Migrated,
        Err(failure) => {
            log::warn!(
                "[picot] window {} could not be migrated ({}): {}; re-opening it on the landing \
                 page",
                row.label,
                failure.step.as_str(),
                failure.reason
            );
            match land(ops, row).await {
                Ok(()) => {
                    log::warn!("[picot] window {} migrated to landing", row.label);
                    ViewOutcome::Landed(failure)
                }
                Err(landing) => {
                    log::error!(
                        "[picot] window {} could not be re-opened on the landing page ({landing}): \
                         the app no longer has this window",
                        row.label
                    );
                    ViewOutcome::Lost { failure, landing }
                }
            }
        }
    }
}

/// The four steps of one migration, in order.
async fn relocate(ops: &dyn WindowOps, row: &ViewMigration) -> Result<(), MigrationFailure> {
    ops.save_geometry(&row.label).await;
    ops.destroy(&row.label)
        .await
        .map_err(|reason| MigrationFailure {
            step: MigrationStep::Destroy,
            reason,
        })?;
    ops.wait_destroyed(&row.label)
        .await
        .map_err(|reason| MigrationFailure {
            step: MigrationStep::ConfirmDestroyed,
            reason,
        })?;
    ops.reopen(row).await.map_err(|reason| MigrationFailure {
        step: MigrationStep::Recreate,
        reason,
    })
}

/// Re-open one window on the landing page.
///
/// The migration's own binding goes first: the binding rebuild already minted
/// an owner for this label on the replacement daemon, and the registry refuses
/// to mint a second owner for a label that is still owned — minting the landing
/// owner first would be rejected and the window lost.
async fn land(ops: &dyn WindowOps, row: &ViewMigration) -> Result<(), String> {
    ops.release_binding(row).await?;
    ops.reopen_landing(row).await
}

/// A failed fallback must free its own binding before windowless redemption retries.
pub async fn finish_landing(
    result: Result<(), String>,
    owner: &str,
    detach: impl AsyncFnOnce(&str) -> Result<(), String>,
) -> Result<(), String> {
    if let Err(error) = result {
        if let Err(detach_error) = detach(owner).await {
            return Err(format!(
                "{error}; cannot release the fallback owner: {detach_error}"
            ));
        }
        return Err(error);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use picot_host::window_owner::{OwnerId, WindowOwnerRegistry};
    use std::path::PathBuf;
    use std::sync::Mutex;

    const ORIGIN: &str = "http://127.0.0.1:6001";

    /// One window that records every step it is asked to take, and the steps it
    /// refuses.
    #[derive(Default)]
    struct FakeWindow {
        journal: Mutex<Vec<String>>,
        destroy_fails: bool,
        stuck_after_destroy: bool,
        recreate_fails: bool,
        landing_fails: bool,
    }

    impl FakeWindow {
        fn journal(&self) -> Vec<String> {
            self.journal.lock().unwrap().clone()
        }

        fn record(&self, step: String) {
            self.journal.lock().unwrap().push(step);
        }
    }

    #[async_trait::async_trait]
    impl WindowOps for FakeWindow {
        async fn save_geometry(&self, label: &str) {
            self.record(format!("save:{label}"));
        }

        async fn destroy(&self, label: &str) -> Result<(), String> {
            self.record(format!("destroy:{label}"));
            if self.destroy_fails {
                return Err(format!(
                    "cannot close window {label} for migration: refused"
                ));
            }
            Ok(())
        }

        async fn wait_destroyed(&self, label: &str) -> Result<(), String> {
            if self.stuck_after_destroy {
                // The real wait polls for 5s and then gives up on the label.
                tokio::time::sleep(std::time::Duration::from_millis(50)).await;
                return Err(format!("window {label} was still alive 5s after destroy"));
            }
            self.record(format!("gone:{label}"));
            Ok(())
        }

        async fn reopen(&self, row: &ViewMigration) -> Result<(), String> {
            self.record(format!("open:{}", row.url));
            if self.recreate_fails {
                return Err(format!("cannot re-create {} at {}", row.label, row.url));
            }
            Ok(())
        }

        async fn release_binding(&self, row: &ViewMigration) -> Result<(), String> {
            self.record(format!("release:{}", row.label));
            Ok(())
        }

        async fn reopen_landing(&self, row: &ViewMigration) -> Result<(), String> {
            self.record(format!("landing:{}", row.label));
            if self.landing_fails {
                return Err(format!("cannot re-open {} on the landing page", row.label));
            }
            Ok(())
        }
    }

    /// A window fake whose label bookkeeping is the daemon's real owner
    /// registry: `create_owner` refuses a label that an owner still holds,
    /// which is the refusal a failed migration's landing re-open runs into.
    #[derive(Default)]
    struct RegistryWindow {
        registry: WindowOwnerRegistry,
        journal: Mutex<Vec<String>>,
    }

    impl RegistryWindow {
        /// Mint the owner the transaction's binding rebuild mints for a window
        /// on the replacement daemon, so the label is taken.
        fn mint_migration_owner(&self, label: &str) -> OwnerId {
            let (owner, _) = self
                .registry
                .create_owner(
                    label.to_string(),
                    PathBuf::from("/Users/x"),
                    0,
                    ORIGIN.to_string(),
                )
                .expect("the migration owner is the first owner of this label");
            self.record(format!("mint:{label}"));
            owner
        }

        fn mint_landing_owner(&self, label: &str) -> Result<(), String> {
            self.registry
                .create_owner(
                    label.to_string(),
                    PathBuf::from("/Users/x"),
                    0,
                    ORIGIN.to_string(),
                )
                .map(|_| ())
                .map_err(|error| format!("cannot mint a landing owner for {label}: {error}"))
        }

        fn journal(&self) -> Vec<String> {
            self.journal.lock().unwrap().clone()
        }

        fn record(&self, step: String) {
            self.journal.lock().unwrap().push(step);
        }
    }

    #[async_trait::async_trait]
    impl WindowOps for RegistryWindow {
        async fn save_geometry(&self, label: &str) {
            self.record(format!("save:{label}"));
        }

        async fn destroy(&self, label: &str) -> Result<(), String> {
            self.record(format!("destroy:{label}"));
            Err(format!(
                "cannot close window {label} for migration: refused"
            ))
        }

        async fn wait_destroyed(&self, label: &str) -> Result<(), String> {
            self.record(format!("gone:{label}"));
            Ok(())
        }

        async fn reopen(&self, row: &ViewMigration) -> Result<(), String> {
            self.record(format!("open:{}", row.url));
            Ok(())
        }

        async fn release_binding(&self, row: &ViewMigration) -> Result<(), String> {
            self.record(format!("release:{}", row.label));
            self.registry
                .detach_owner(&OwnerId::from_string(row.owner.clone()));
            Ok(())
        }

        async fn reopen_landing(&self, row: &ViewMigration) -> Result<(), String> {
            self.record(format!("landing:{}", row.label));
            self.mint_landing_owner(&row.label)
        }
    }

    fn row() -> ViewMigration {
        ViewMigration {
            label: "native-workspace-w1".to_string(),
            owner: "owner-w1".to_string(),
            capability: "cap-w1".to_string(),
            url: "http://127.0.0.1:6001/workspaces/w1".to_string(),
            workspace_id: Some("w1".to_string()),
            degraded: false,
        }
    }

    #[tokio::test]
    async fn a_failed_landing_open_releases_only_its_owner_so_redemption_can_retry() {
        let ops = RegistryWindow::default();
        let other = ops.mint_migration_owner("native-landing-2");
        let label = "native-workspace-w1";
        let failed = ops.mint_migration_owner(label);
        let result = finish_landing(
            Err("injected window creation failure".to_string()),
            failed.as_str(),
            async |owner| {
                ops.registry
                    .detach_owner(&OwnerId::from_string(owner.to_string()));
                Ok(())
            },
        )
        .await;
        assert_eq!(result, Err("injected window creation failure".to_string()));

        ops.mint_landing_owner(label)
            .expect("the windowless retry can mint the same label");
        assert_ne!(ops.registry.owner_for_label(label), Some(failed));
        assert_eq!(
            ops.registry.owner_for_label("native-landing-2"),
            Some(other)
        );
    }

    #[tokio::test]
    async fn a_healthy_window_moves_to_its_captured_route() {
        let ops = FakeWindow::default();
        let outcome = migrate_view(&ops, &row()).await;
        assert_eq!(outcome, ViewOutcome::Migrated);
        assert_eq!(
            ops.journal(),
            vec![
                "save:native-workspace-w1".to_string(),
                "destroy:native-workspace-w1".to_string(),
                "gone:native-workspace-w1".to_string(),
                format!("open:{}", row().url),
            ],
            "the geometry is saved while the window is alive, then it is destroyed, then \
             re-created at its route — and the landing page is never involved"
        );
    }

    #[tokio::test]
    async fn a_destroy_that_fails_lands_the_window_instead_of_failing_the_restart() {
        let ops = FakeWindow {
            destroy_fails: true,
            ..FakeWindow::default()
        };
        let outcome = migrate_view(&ops, &row()).await;
        assert_eq!(
            outcome,
            ViewOutcome::Landed(MigrationFailure {
                step: MigrationStep::Destroy,
                reason: "cannot close window native-workspace-w1 for migration: refused"
                    .to_string(),
            })
        );
        assert_eq!(
            ops.journal(),
            vec![
                "save:native-workspace-w1".to_string(),
                "destroy:native-workspace-w1".to_string(),
                "release:native-workspace-w1".to_string(),
                "landing:native-workspace-w1".to_string(),
            ],
            "a window that cannot be destroyed is re-opened on the landing page, never dropped"
        );
    }

    /// The replacement daemon's registry refuses a label that an owner still
    /// holds, and the binding rebuild already minted one for this label: the
    /// landing re-open has to give that binding up first, or the landing owner
    /// is refused and the window is reported lost.
    #[tokio::test]
    async fn a_landed_window_releases_its_migration_binding_before_taking_the_label() {
        let ops = RegistryWindow::default();
        let owner = ops.mint_migration_owner("native-workspace-w1");
        let mut row = row();
        row.owner = owner.as_str().to_string();
        let outcome = migrate_view(&ops, &row).await;
        assert_eq!(
            outcome,
            ViewOutcome::Landed(MigrationFailure {
                step: MigrationStep::Destroy,
                reason: "cannot close window native-workspace-w1 for migration: refused"
                    .to_string(),
            }),
            "the owner the migration still holds on the label must not cost the window its \
             landing page"
        );
        assert_eq!(
            ops.journal(),
            vec![
                "mint:native-workspace-w1".to_string(),
                "save:native-workspace-w1".to_string(),
                "destroy:native-workspace-w1".to_string(),
                "release:native-workspace-w1".to_string(),
                "landing:native-workspace-w1".to_string(),
            ],
            "the migration binding is released before the landing owner asks for the label"
        );
    }
    #[tokio::test]
    async fn a_window_that_is_still_alive_after_destroy_lands_instead_of_hanging() {
        let ops = FakeWindow {
            stuck_after_destroy: true,
            ..FakeWindow::default()
        };
        let outcome = migrate_view(&ops, &row()).await;
        assert!(
            matches!(
                outcome,
                ViewOutcome::Landed(MigrationFailure {
                    step: MigrationStep::ConfirmDestroyed,
                    ..
                })
            ),
            "the 5s label deadline must land the window, not wait forever: {outcome:?}"
        );
        assert_eq!(
            ops.journal().last().map(String::as_str),
            Some("landing:native-workspace-w1")
        );
    }

    #[tokio::test]
    async fn a_re_create_that_fails_lands_the_window() {
        let ops = FakeWindow {
            recreate_fails: true,
            ..FakeWindow::default()
        };
        let outcome = migrate_view(&ops, &row()).await;
        assert_eq!(
            outcome,
            ViewOutcome::Landed(MigrationFailure {
                step: MigrationStep::Recreate,
                reason: format!("cannot re-create native-workspace-w1 at {}", row().url),
            })
        );
        assert_eq!(
            ops.journal().last().map(String::as_str),
            Some("landing:native-workspace-w1")
        );
    }

    #[tokio::test]
    async fn a_window_that_cannot_even_land_is_reported_lost() {
        let ops = FakeWindow {
            recreate_fails: true,
            landing_fails: true,
            ..FakeWindow::default()
        };
        let outcome = migrate_view(&ops, &row()).await;
        assert_eq!(
            outcome,
            ViewOutcome::Lost {
                failure: MigrationFailure {
                    step: MigrationStep::Recreate,
                    reason: format!("cannot re-create native-workspace-w1 at {}", row().url),
                },
                landing: "cannot re-open native-workspace-w1 on the landing page".to_string(),
            },
            "a lost window must say so, so the caller can redeem a window-less app"
        );
    }

    #[tokio::test]
    async fn one_stuck_window_does_not_hold_up_another() {
        let stuck = FakeWindow {
            stuck_after_destroy: true,
            ..FakeWindow::default()
        };
        let healthy = FakeWindow::default();
        let healthy_row = ViewMigration {
            label: "native-landing".to_string(),
            owner: "owner-l".to_string(),
            capability: "cap-l".to_string(),
            url: "http://127.0.0.1:6001/".to_string(),
            workspace_id: None,
            degraded: false,
        };
        let stuck_row = row();
        let (stuck_outcome, healthy_outcome) = tokio::join!(
            migrate_view(&stuck, &stuck_row),
            migrate_view(&healthy, &healthy_row)
        );
        assert_eq!(
            healthy_outcome,
            ViewOutcome::Migrated,
            "the healthy window migrates while the stuck one waits out its deadline"
        );
        assert!(
            matches!(stuck_outcome, ViewOutcome::Landed(_)),
            "{stuck_outcome:?}"
        );
        assert_eq!(
            healthy.journal(),
            vec![
                "save:native-landing".to_string(),
                "destroy:native-landing".to_string(),
                "gone:native-landing".to_string(),
                "open:http://127.0.0.1:6001/".to_string(),
            ]
        );
    }
}
