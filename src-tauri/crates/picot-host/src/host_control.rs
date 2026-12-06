// ABOUTME: Defines canonical HostServer control callback types and owner event delivery.
// ABOUTME: Keeps host transport contracts independent from retired broker WebSocket code.

use crate::window_owner::OwnerId;
use futures_util::future::BoxFuture;
use serde_json::Value;
use std::sync::Arc;
use tokio::sync::broadcast;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum ClientClass {
    Native,
    Remote,
}

#[derive(Clone, Debug)]
pub struct VerifiedClientContext {
    pub client_id: u64,
    pub class: ClientClass,
    pub owner_id: Option<OwnerId>,
    /// The paired device behind a `Remote` context (contract 1): its
    /// persisted view is the navigation authority, so the dispatcher branches
    /// on it instead of the window-owner registry. `None` for Native.
    pub device_id: Option<String>,
}

pub type ProgressSink = Arc<dyn Fn(Value) + Send + Sync>;
pub type ControlHandler = Arc<
    dyn Fn(VerifiedClientContext, Value, ProgressSink) -> BoxFuture<'static, Result<Value, String>>
        + Send
        + Sync,
>;

#[derive(Clone)]
pub struct HostEventSink {
    sender: broadcast::Sender<OwnerEvent>,
}

#[derive(Clone, Debug)]
pub struct OwnerEvent {
    pub owner: Option<OwnerId>,
    /// Desktop windows only. Task facts stay inside the machine's own windows:
    /// a paired device gets the same counts from `runtime_instances`, but it is
    /// never pushed a fact it cannot act on and must not be counted on to
    /// reconcile (spec §2.2.3).
    pub desktop_only: bool,
    pub value: Value,
}

impl HostEventSink {
    pub fn new(sender: broadcast::Sender<OwnerEvent>) -> Self {
        Self { sender }
    }

    pub fn send_owner_event(&self, owner: &OwnerId, value: Value) -> bool {
        self.sender
            .send(OwnerEvent {
                owner: Some(owner.clone()),
                desktop_only: false,
                value,
            })
            .is_ok()
    }

    /// Test seam (R5): a subscriber that observes exactly what a WebView's
    /// data-plane connection would receive, so an owner push is assertable
    /// without a real WebSocket. Production subscribers live in the `/v2/ws`
    /// handler, which owns its own receiver.
    pub fn subscribe_for_tests(&self) -> broadcast::Receiver<OwnerEvent> {
        self.sender.subscribe()
    }

    pub fn broadcast_native_event(&self, value: Value) -> usize {
        self.sender
            .send(OwnerEvent {
                owner: None,
                desktop_only: false,
                value,
            })
            .map(|_| 1)
            .unwrap_or(0)
    }

    /// Every desktop window, never a paired device: the push carries facts a
    /// device neither sends nor reconciles.
    pub fn broadcast_desktop_event(&self, value: Value) -> usize {
        self.sender
            .send(OwnerEvent {
                owner: None,
                desktop_only: true,
                value,
            })
            .map(|_| 1)
            .unwrap_or(0)
    }

    pub(crate) fn subscribe(&self) -> broadcast::Receiver<OwnerEvent> {
        self.sender.subscribe()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn desktop_only_broadcasts_are_marked_and_owner_events_are_not() {
        let (sender, mut receiver) = broadcast::channel(8);
        let sink = HostEventSink::new(sender);
        // Task facts: the machine's own windows only.
        sink.broadcast_desktop_event(serde_json::json!({ "type": "session_task_fact" }));
        let event = receiver.try_recv().expect("one fact");
        assert!(event.desktop_only);
        assert!(event.owner.is_none());

        // Registry/global pushes keep reaching every authenticated client.
        sink.broadcast_native_event(serde_json::json!({ "type": "registry_changed" }));
        let event = receiver.try_recv().expect("one registry push");
        assert!(!event.desktop_only);

        // Owner events stay owner-scoped and are not desktop-only.
        let owner = OwnerId::from_string("owner-a".to_string());
        assert!(sink.send_owner_event(&owner, serde_json::json!({ "type": "git_status" })));
        let event = receiver.try_recv().expect("one owner event");
        assert!(!event.desktop_only);
        assert_eq!(event.owner.as_ref().map(OwnerId::as_str), Some("owner-a"));
    }
}
