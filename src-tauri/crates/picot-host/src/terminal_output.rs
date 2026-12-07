// ABOUTME: Per-terminal opaque output journal with monotonic sequence numbers,
// ABOUTME: checkpoint watermarking, bounded retention, and history-gap detection.
// ABOUTME: Stores opaque bytes only; never parses ANSI or runs an emulator.

#![allow(dead_code)]

use std::collections::VecDeque;

/// Default bounded sizes per terminal. A checkpoint caps retained screen state;
/// the journal caps post-checkpoint output retained for reattachment replay.
pub const DEFAULT_CHECKPOINT_BYTES: usize = 2 * 1024 * 1024;
pub const DEFAULT_JOURNAL_BYTES: usize = 4 * 1024 * 1024;

/// Unparsed bytes a viewer may hold in transport before it must acknowledge:
/// the downstream credit window. PTY read chunks are at most 8 KiB.
pub const DELIVERY_WINDOW_BYTES: usize = 32 * 1024;
/// New live output that may queue for a viewer that is not draining. Crossing
/// this is a resync condition, never a reason to block the PTY reader.
pub const DELIVERY_PENDING_BYTES: usize = 256 * 1024;

/// Per-terminal retention limits. Exact aggregate limits across all terminals
/// are enforced by `TerminalManager`, not by this store.
#[derive(Clone, Copy, Debug)]
pub struct TerminalLimits {
    pub checkpoint_bytes: usize,
    pub journal_bytes: usize,
}

impl Default for TerminalLimits {
    fn default() -> Self {
        Self {
            checkpoint_bytes: DEFAULT_CHECKPOINT_BYTES,
            journal_bytes: DEFAULT_JOURNAL_BYTES,
        }
    }
}

/// A merged run of retained journal output. `first_sequence` and
/// `last_sequence` are inclusive and refer to the underlying sequence space.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct JournalBatch {
    pub first_sequence: u64,
    pub last_sequence: u64,
    pub bytes: Vec<u8>,
}

/// Source geometry of an accepted checkpoint. It is carried next to the opaque
/// snapshot bytes so a restore replays at the size the capture was taken at;
/// it is never inferred from the current PTY size.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct CheckpointGeometry {
    pub cols: u16,
    pub rows: u16,
}

/// One viewer's delivery pressure. All byte counts are raw retained bytes, never
/// Base64/JSON wire size, and `ack_lag_sequences` is a sequence count, not bytes.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct DeliveryMetrics {
    pub pending_bytes: usize,
    pub unacked_bytes: usize,
    pub ack_lag_sequences: u64,
    pub resync_required: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum OutputError {
    /// An ACK named a delivery epoch that is no longer current.
    StaleDeliveryEpoch { epoch: u64, current: u64 },
    /// An ACK was ahead of the highest sequence emitted to the viewer.
    AckAhead { sequence: u64, last_sent: u64 },
    /// An ACK did not match an emitted batch boundary.
    NonBoundaryAck { sequence: u64 },
    /// A checkpoint carried a zero width or height.
    InvalidGeometry { cols: u16, rows: u16 },
    /// A serialized checkpoint exceeded the per-terminal checkpoint limit.
    CheckpointTooLarge { size: usize, limit: usize },
    /// A checkpoint watermark was below the highest already-accepted watermark.
    WatermarkRegressed { watermark: u64, current: u64 },
    /// A checkpoint watermark was ahead of the highest produced sequence.
    WatermarkAhead { watermark: u64, produced_top: u64 },
}

#[derive(Debug)]
struct JournalEntry {
    sequence: u64,
    bytes: Vec<u8>,
}

/// Opaque per-terminal output store.
///
/// Sequence numbers are strictly increasing `u64` values assigned on append.
/// A checkpoint discards journal entries at or below its watermark. When the
/// journal overflows after checkpointing, the oldest post-checkpoint entry is
/// dropped and `history_gap` is set so callers can warn that some background
/// output can no longer be reconstructed. The shell itself keeps running.
#[derive(Debug)]
pub struct TerminalOutputStore {
    limits: TerminalLimits,
    next_sequence: u64,
    journal: VecDeque<JournalEntry>,
    journal_bytes: usize,
    checkpoint: Option<Vec<u8>>,
    checkpoint_geometry: Option<CheckpointGeometry>,
    checkpoint_watermark: u64,
    highest_ack: u64,
    history_gap: bool,
    /// Monotonic delivery epoch; a new viewer page starts a new one.
    delivery_epoch: u64,
    delivery_active: bool,
    /// Highest sequence handed to the current viewer's transport.
    delivery_sent: u64,
    /// Highest sequence the current viewer confirmed pars.
    delivery_acked: u64,
    /// Sent-but-unparsed receipts: (batch boundary sequence, byte count).
    delivery_receipts: VecDeque<(u64, usize)>,
    /// Retained replay baseline exempt from the new-live-backlog trigger.
    delivery_baseline_bytes: usize,
    resync_required: bool,
    resync_announced: bool,
}

impl TerminalOutputStore {
    pub fn new(limits: TerminalLimits) -> Self {
        Self {
            limits,
            next_sequence: 1,
            journal: VecDeque::new(),
            journal_bytes: 0,
            checkpoint: None,
            checkpoint_geometry: None,
            checkpoint_watermark: 0,
            highest_ack: 0,
            history_gap: false,
            delivery_epoch: 0,
            delivery_active: false,
            delivery_sent: 0,
            delivery_acked: 0,
            delivery_receipts: VecDeque::new(),
            delivery_baseline_bytes: 0,
            resync_required: false,
            resync_announced: false,
        }
    }

    /// The sequence that will be assigned to the next appended batch.
    pub fn next_sequence(&self) -> u64 {
        self.next_sequence
    }

    pub fn checkpoint_watermark(&self) -> u64 {
        self.checkpoint_watermark
    }

    /// The latest accepted serialized checkpoint, if any.
    pub fn checkpoint(&self) -> Option<&[u8]> {
        self.checkpoint.as_deref()
    }

    /// The geometry the accepted checkpoint was captured at, if any.
    pub fn checkpoint_geometry(&self) -> Option<CheckpointGeometry> {
        self.checkpoint_geometry
    }

    pub fn history_gap(&self) -> bool {
        self.history_gap
    }

    pub fn highest_ack(&self) -> u64 {
        self.highest_ack
    }

    pub fn retained_journal_bytes(&self) -> usize {
        self.journal_bytes
    }

    /// The highest sequence appended so far.
    pub fn produced_top(&self) -> u64 {
        self.next_sequence.saturating_sub(1)
    }

    pub fn delivery_epoch(&self) -> u64 {
        self.delivery_epoch
    }

    /// Current viewer pressure. Detached output has no delivery backlog at all.
    pub fn delivery_metrics(&self) -> DeliveryMetrics {
        if !self.delivery_active {
            return DeliveryMetrics {
                pending_bytes: 0,
                unacked_bytes: 0,
                ack_lag_sequences: 0,
                resync_required: false,
            };
        }
        DeliveryMetrics {
            pending_bytes: self.pending_delivery_bytes(),
            unacked_bytes: self.delivery_receipts.iter().map(|(_, bytes)| bytes).sum(),
            ack_lag_sequences: self.delivery_sent.saturating_sub(self.delivery_acked),
            resync_required: self.resync_required,
        }
    }

    fn pending_delivery_bytes(&self) -> usize {
        self.journal
            .iter()
            .filter(|entry| entry.sequence > self.delivery_sent)
            .map(|entry| entry.bytes.len())
            .sum()
    }

    /// Start a delivery for a (re)attached viewer: a new epoch, receipts cleared,
    /// and the acknowledged baseline taken from the accepted checkpoint — never
    /// from a previous viewer's ACK.
    pub fn begin_delivery(&mut self) -> u64 {
        self.delivery_epoch += 1;
        self.delivery_active = true;
        self.delivery_acked = self.checkpoint_watermark;
        self.delivery_sent = self.delivery_acked;
        self.delivery_receipts.clear();
        self.delivery_baseline_bytes = self.pending_delivery_bytes();
        self.resync_required = false;
        self.resync_announced = false;
        self.delivery_epoch
    }

    /// One resync notification per resync condition, so a stuck viewer produces
    /// exactly one event until the next `begin_delivery`.
    pub fn take_resync_notification(&mut self) -> bool {
        if !self.delivery_active || !self.resync_required || self.resync_announced {
            return false;
        }
        self.resync_announced = true;
        true
    }

    /// Hand out the next merged run of retained bytes within the caller's window.
    /// Whole journal entries only; `None` when the window is full, the epoch is
    /// stale, or a resync is required.
    pub fn take_delivery(&mut self, epoch: u64, max_bytes: usize) -> Option<JournalBatch> {
        if epoch != self.delivery_epoch || !self.delivery_active || self.resync_required {
            return None;
        }
        let window = max_bytes.min(DELIVERY_WINDOW_BYTES);
        let used: usize = self.delivery_receipts.iter().map(|(_, bytes)| bytes).sum();
        let free = window.saturating_sub(used);
        if free == 0 {
            return None;
        }
        let mut bytes = Vec::new();
        let mut first: Option<u64> = None;
        let mut last = 0;
        for entry in self.journal.iter() {
            if entry.sequence <= self.delivery_sent {
                continue;
            }
            // Read chunks are bounded well below the window, so the first
            // eligible entry always fits; later ones must stay inside it.
            if !bytes.is_empty() && bytes.len() + entry.bytes.len() > free {
                break;
            }
            first.get_or_insert(entry.sequence);
            last = entry.sequence;
            bytes.extend_from_slice(&entry.bytes);
        }
        let first = first?;
        let sent_bytes = bytes.len();
        self.delivery_sent = last;
        self.delivery_receipts.push_back((last, sent_bytes));
        self.delivery_baseline_bytes = self.delivery_baseline_bytes.saturating_sub(sent_bytes);
        Some(JournalBatch {
            first_sequence: first,
            last_sequence: last,
            bytes,
        })
    }

    /// A parsed-output acknowledgement: releases transport credit for the emitted
    /// batches it covers. It never deletes recovery history — only an accepted
    /// checkpoint does that.
    pub fn ack_delivery(&mut self, epoch: u64, sequence: u64) -> Result<(), OutputError> {
        if epoch != self.delivery_epoch {
            return Err(OutputError::StaleDeliveryEpoch {
                epoch,
                current: self.delivery_epoch,
            });
        }
        if sequence > self.delivery_sent {
            return Err(OutputError::AckAhead {
                sequence,
                last_sent: self.delivery_sent,
            });
        }
        // Duplicates are no-ops; anything else must be an emitted batch boundary.
        if sequence == self.delivery_acked {
            return Ok(());
        }
        if !self
            .delivery_receipts
            .iter()
            .any(|(boundary, _)| *boundary == sequence)
        {
            return Err(OutputError::NonBoundaryAck { sequence });
        }
        while let Some((boundary, _)) = self.delivery_receipts.front() {
            if *boundary > sequence {
                break;
            }
            self.delivery_receipts.pop_front();
        }
        self.delivery_acked = sequence;
        Ok(())
    }

    /// Append a batch of raw PTY bytes, assign the next sequence, and enforce
    /// the journal bound. Returns the assigned sequence.
    pub fn append(&mut self, bytes: &[u8]) -> u64 {
        // Empty batches must not consume a sequence number: doing so would create
        // a gap (the next real batch would jump a number the frontend expects).
        if bytes.is_empty() {
            return self.next_sequence;
        }
        let sequence = self.next_sequence;
        self.next_sequence += 1;
        self.journal_bytes += bytes.len();
        self.journal.push_back(JournalEntry {
            sequence,
            bytes: bytes.to_vec(),
        });
        self.enforce_journal_bound();
        self.enforce_delivery_backlog();
        sequence
    }

    /// New live output beyond the pending threshold means the viewer cannot keep
    /// up: stop normal delivery and let the caller issue exactly one resync. The
    /// retained replay baseline taken at `begin_delivery` is exempt, so a large
    /// reattachment cannot resync forever.
    fn enforce_delivery_backlog(&mut self) {
        if !self.delivery_active || self.resync_required {
            return;
        }
        let pending = self.pending_delivery_bytes();
        if pending.saturating_sub(self.delivery_baseline_bytes) > DELIVERY_PENDING_BYTES {
            self.resync_required = true;
        }
    }

    /// Accept a serialized checkpoint covering all output through `watermark`.
    /// Stores the snapshot, discards journal entries at or below the watermark,
    /// and rejects oversized checkpoints or regressing watermarks without
    /// mutating state. The snapshot bytes are opaque and never parsed.
    pub fn accept_checkpoint(
        &mut self,
        watermark: u64,
        snapshot: Vec<u8>,
        geometry: CheckpointGeometry,
    ) -> Result<(), OutputError> {
        // Validate every tuple member before mutating a field or popping a
        // journal entry: a rejected checkpoint leaves the old tuple intact.
        if geometry.cols == 0 || geometry.rows == 0 {
            return Err(OutputError::InvalidGeometry {
                cols: geometry.cols,
                rows: geometry.rows,
            });
        }
        if snapshot.len() > self.limits.checkpoint_bytes {
            return Err(OutputError::CheckpointTooLarge {
                size: snapshot.len(),
                limit: self.limits.checkpoint_bytes,
            });
        }
        if watermark < self.checkpoint_watermark {
            return Err(OutputError::WatermarkRegressed {
                watermark,
                current: self.checkpoint_watermark,
            });
        }
        // A watermark ahead of the highest produced sequence would let a caller
        // discard not-yet-generated output. Highest legal watermark is next_sequence - 1.
        if watermark >= self.next_sequence {
            return Err(OutputError::WatermarkAhead {
                watermark,
                produced_top: self.next_sequence.saturating_sub(1),
            });
        }
        self.checkpoint_watermark = watermark;
        self.checkpoint = Some(snapshot);
        self.checkpoint_geometry = Some(geometry);
        while let Some(front) = self.journal.front() {
            if front.sequence <= watermark {
                let entry = self.journal.pop_front().expect("front exists");
                self.journal_bytes -= entry.bytes.len();
            } else {
                break;
            }
        }
        Ok(())
    }

    /// Record the highest sequence the frontend has acknowledged applying.
    pub fn ack(&mut self, sequence: u64) {
        if sequence > self.highest_ack {
            self.highest_ack = sequence;
        }
    }

    /// Return a merged batch of every retained journal entry whose sequence is
    /// strictly greater than `after_sequence`. Returns `None` when the journal
    /// holds nothing past that point.
    pub fn journal_from(&self, after_sequence: u64) -> Option<JournalBatch> {
        let mut bytes = Vec::new();
        let mut first: Option<u64> = None;
        let mut last = 0;
        for entry in self.journal.iter() {
            if entry.sequence > after_sequence {
                first.get_or_insert(entry.sequence);
                last = entry.sequence;
                bytes.extend_from_slice(&entry.bytes);
            }
        }
        first.map(|f| JournalBatch {
            first_sequence: f,
            last_sequence: last,
            bytes,
        })
    }

    fn enforce_journal_bound(&mut self) {
        if self.journal_bytes <= self.limits.journal_bytes {
            return;
        }
        // First reclaim entries already covered by the checkpoint; those are
        // reconstructable from the snapshot and must not set a gap.
        while self.journal_bytes > self.limits.journal_bytes {
            let drop_below_watermark = self
                .journal
                .front()
                .map(|e| e.sequence <= self.checkpoint_watermark)
                .unwrap_or(false);
            if !drop_below_watermark {
                break;
            }
            let entry = self.journal.pop_front().expect("front exists");
            self.journal_bytes -= entry.bytes.len();
        }
        // Still over: drop the oldest post-checkpoint entry and signal that
        // continuity can no longer be guaranteed. The shell keeps running.
        while self.journal_bytes > self.limits.journal_bytes {
            let entry = match self.journal.pop_front() {
                Some(e) => e,
                None => break,
            };
            self.journal_bytes -= entry.bytes.len();
            self.history_gap = true;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn limits() -> TerminalLimits {
        TerminalLimits::default()
    }

    fn full_geometry() -> CheckpointGeometry {
        CheckpointGeometry { cols: 80, rows: 24 }
    }

    #[test]
    fn append_assigns_strictly_increasing_sequences() {
        let mut output = TerminalOutputStore::new(limits());
        assert_eq!(output.append(b"one"), 1);
        assert_eq!(output.append(b"two"), 2);
        assert_eq!(output.append(b"three"), 3);
    }

    #[test]
    fn checkpoint_discards_only_journal_through_its_watermark() {
        let mut output = TerminalOutputStore::new(limits());
        output.append(b"one"); // sequence 1
        output.append(b"two"); // sequence 2
        output
            .accept_checkpoint(2, vec![1], full_geometry())
            .unwrap();
        output.append(b"three"); // sequence 3
        let batch = output.journal_from(2).expect("journal past watermark");
        assert_eq!(batch.first_sequence, 3);
        assert_eq!(batch.last_sequence, 3);
        assert_eq!(batch.bytes, b"three");
    }

    #[test]
    fn journal_overflow_sets_gap_but_does_not_drop_running_status() {
        let mut output = TerminalOutputStore::new(TerminalLimits {
            journal_bytes: 3,
            ..limits()
        });
        output.append(b"1234");
        assert!(output.history_gap());
    }

    #[test]
    fn oversized_checkpoint_is_rejected_without_mutating_state() {
        let mut output = TerminalOutputStore::new(TerminalLimits {
            checkpoint_bytes: 4,
            ..limits()
        });
        output.append(b"data"); // sequence 1
        let err = output
            .accept_checkpoint(1, vec![0u8; 10], full_geometry())
            .unwrap_err();
        assert!(matches!(err, OutputError::CheckpointTooLarge { .. }));
        assert_eq!(output.checkpoint_watermark(), 0);
        assert!(output.checkpoint().is_none());
    }

    #[test]
    fn regressing_watermark_is_rejected() {
        let mut output = TerminalOutputStore::new(limits());
        for _ in 0..5 {
            output.append(b"x");
        }
        // watermark 5 is legal (== highest produced, next_sequence - 1).
        output
            .accept_checkpoint(5, vec![1], full_geometry())
            .unwrap();
        // watermark 3 regresses below the accepted 5.
        assert!(output
            .accept_checkpoint(3, vec![1], full_geometry())
            .is_err());
    }

    #[test]
    fn future_watermark_is_rejected() {
        let mut output = TerminalOutputStore::new(limits());
        output.append(b"a"); // sequence 1; next_sequence 2
                             // watermark 5 has not been produced yet; accepting it would let a caller
                             // discard not-yet-generated output.
        assert!(output
            .accept_checkpoint(5, vec![1], full_geometry())
            .is_err());
    }

    #[test]
    fn journal_from_returns_none_when_empty_past_watermark() {
        let output = TerminalOutputStore::new(limits());
        assert!(output.journal_from(0).is_none());
    }

    #[test]
    fn checkpoint_below_watermark_entries_reclaim_without_gap() {
        let mut output = TerminalOutputStore::new(TerminalLimits {
            journal_bytes: 10,
            ..limits()
        });
        output.append(b"aaaa"); // sequence 1
        output.append(b"bbbb"); // sequence 2
        output
            .accept_checkpoint(1, vec![1], full_geometry())
            .unwrap(); // reclaims sequence 1
        assert!(!output.history_gap());
        let batch = output.journal_from(1).expect("sequence 2 remains");
        assert_eq!(batch.bytes, b"bbbb");
    }

    #[test]
    fn retained_journal_bytes_tracks_inserts_and_reclaims() {
        let mut output = TerminalOutputStore::new(TerminalLimits {
            journal_bytes: 100,
            ..limits()
        });
        output.append(b"hello");
        assert_eq!(output.retained_journal_bytes(), 5);
        output
            .accept_checkpoint(1, vec![], full_geometry())
            .unwrap();
        assert_eq!(output.retained_journal_bytes(), 0);
    }

    #[test]
    fn checkpoint_geometry_round_trip() {
        let mut output = TerminalOutputStore::new(limits());
        output.append(b"data"); // sequence 1
        let geometry = CheckpointGeometry { cols: 80, rows: 24 };
        output.accept_checkpoint(1, vec![7], geometry).unwrap();
        assert_eq!(output.checkpoint_geometry(), Some(geometry));
        assert_eq!(output.checkpoint(), Some(&[7u8][..]));
        assert_eq!(output.checkpoint_watermark(), 1);
    }

    #[test]
    fn invalid_geometry_preserves_checkpoint_and_journal() {
        let mut output = TerminalOutputStore::new(limits());
        output.append(b"one"); // sequence 1
        output.append(b"two"); // sequence 2
        let geometry = CheckpointGeometry {
            cols: 120,
            rows: 40,
        };
        output.accept_checkpoint(1, vec![9], geometry).unwrap();
        let retained = output.retained_journal_bytes();
        for invalid in [
            CheckpointGeometry { cols: 0, rows: 40 },
            CheckpointGeometry { cols: 120, rows: 0 },
        ] {
            let error = output
                .accept_checkpoint(2, vec![1, 2, 3], invalid)
                .unwrap_err();
            assert!(matches!(error, OutputError::InvalidGeometry { .. }));
        }
        // Nothing about the accepted tuple moved: bytes, watermark, geometry and
        // the retained journal all survive a rejected checkpoint.
        assert_eq!(output.checkpoint(), Some(&[9u8][..]));
        assert_eq!(output.checkpoint_geometry(), Some(geometry));
        assert_eq!(output.checkpoint_watermark(), 1);
        assert_eq!(output.retained_journal_bytes(), retained);
    }

    #[test]
    fn resync_is_announced_once_per_delivery_epoch() {
        let mut output = TerminalOutputStore::new(TerminalLimits::default());
        output.append(b"first");
        output.begin_delivery();
        for _ in 0..100 {
            output.append(&vec![b'z'; 8192]);
        }
        assert!(output.take_resync_notification());
        assert!(!output.take_resync_notification());
        // A new epoch clears the announcement so the next overflow is reported.
        output.begin_delivery();
        for _ in 0..100 {
            output.append(&vec![b'w'; 8192]);
        }
        assert!(output.take_resync_notification());
    }

    #[test]
    fn parsed_ack_releases_credit_without_deleting_recovery_history() {
        let mut output = TerminalOutputStore::new(TerminalLimits::default());
        output.append(&vec![b'x'; 8192]);
        output.append(&vec![b'y'; 8192]);
        let epoch = output.begin_delivery();
        let batch = output.take_delivery(epoch, 32768).unwrap();
        assert_eq!(output.delivery_metrics().unacked_bytes, 16384);
        output.ack_delivery(epoch, batch.last_sequence).unwrap();
        assert_eq!(output.delivery_metrics().unacked_bytes, 0);
        assert_eq!(output.retained_journal_bytes(), 16384);
        assert!(output.journal_from(0).is_some());
    }

    #[test]
    fn delivery_stops_at_byte_window() {
        let mut output = TerminalOutputStore::new(TerminalLimits::default());
        for _ in 0..8 {
            output.append(&vec![b'a'; 8192]);
        }
        let epoch = output.begin_delivery();
        let first = output.take_delivery(epoch, DELIVERY_WINDOW_BYTES).unwrap();
        assert_eq!(first.bytes.len(), DELIVERY_WINDOW_BYTES);
        assert_eq!(first.first_sequence, 1);
        assert_eq!(first.last_sequence, 4);
        // The 32 KiB window is full: no further batch until an ACK frees it.
        assert!(output.take_delivery(epoch, DELIVERY_WINDOW_BYTES).is_none());
        let metrics = output.delivery_metrics();
        assert_eq!(metrics.unacked_bytes, DELIVERY_WINDOW_BYTES);
        assert_eq!(metrics.ack_lag_sequences, 4);
        output.ack_delivery(epoch, first.last_sequence).unwrap();
        let second = output.take_delivery(epoch, DELIVERY_WINDOW_BYTES).unwrap();
        assert_eq!(second.first_sequence, 5);
        assert_eq!(second.bytes.len(), DELIVERY_WINDOW_BYTES);
    }

    #[test]
    fn stale_epoch_ack_does_not_release_credit() {
        let mut output = TerminalOutputStore::new(TerminalLimits::default());
        output.append(b"one");
        let old = output.begin_delivery();
        let batch = output.take_delivery(old, DELIVERY_WINDOW_BYTES).unwrap();
        let new = output.begin_delivery();
        assert!(new > old);
        let before = output.delivery_metrics();
        assert!(output.ack_delivery(old, batch.last_sequence).is_err());
        assert_eq!(output.delivery_metrics(), before);
        assert_eq!(output.delivery_epoch(), new);
    }

    #[test]
    fn future_ack_rejected_without_mutation() {
        let mut output = TerminalOutputStore::new(TerminalLimits::default());
        output.append(b"one");
        output.append(b"two");
        let epoch = output.begin_delivery();
        output.take_delivery(epoch, DELIVERY_WINDOW_BYTES).unwrap();
        let before = output.delivery_metrics();
        assert!(output.ack_delivery(epoch, 99).is_err());
        // Inside the emitted range but not an emitted batch boundary: the merged
        // batch ends at 2, so 1 never became a receipt.
        assert!(output.ack_delivery(epoch, 1).is_err());
        assert_eq!(output.delivery_metrics(), before);
    }

    #[test]
    fn pending_overflow_requires_one_resync() {
        let mut output = TerminalOutputStore::new(TerminalLimits::default());
        output.append(b"first");
        let epoch = output.begin_delivery();
        // A viewer that never takes a batch: 100 x 8 KiB of new live output.
        for _ in 0..100 {
            output.append(&vec![b'z'; 8192]);
        }
        let metrics = output.delivery_metrics();
        assert!(metrics.resync_required);
        // Nothing of the backlog reached the transport, and the journal stayed
        // inside its own bound instead of queueing 800 KiB for the viewer.
        assert_eq!(metrics.unacked_bytes, 0);
        assert!(metrics.pending_bytes <= DEFAULT_JOURNAL_BYTES);
        assert!(output.retained_journal_bytes() <= DEFAULT_JOURNAL_BYTES);
        // Delivery stops instead of flooding the transport; the journal survives.
        assert!(output.take_delivery(epoch, DELIVERY_WINDOW_BYTES).is_none());
        // A resync notification is one event: the next list starts a fresh epoch.
        let next = output.begin_delivery();
        assert!(!output.delivery_metrics().resync_required);
        assert!(output.take_delivery(next, DELIVERY_WINDOW_BYTES).is_some());
    }

    #[test]
    fn checkpoint_trims_journal_but_preserves_unacked_receipts() {
        let mut output = TerminalOutputStore::new(TerminalLimits::default());
        output.append(b"one");
        output.append(b"two");
        let epoch = output.begin_delivery();
        let batch = output.take_delivery(epoch, DELIVERY_WINDOW_BYTES).unwrap();
        assert_eq!(batch.bytes.len(), 6);
        output
            .accept_checkpoint(2, vec![1], full_geometry())
            .unwrap();
        assert_eq!(output.retained_journal_bytes(), 0);
        // The transport still holds those bytes: only an ACK releases them.
        assert_eq!(output.delivery_metrics().unacked_bytes, 6);
        assert_eq!(output.delivery_metrics().ack_lag_sequences, 2);
        output.ack_delivery(epoch, 2).unwrap();
        assert_eq!(output.delivery_metrics().unacked_bytes, 0);
    }

    #[test]
    fn no_viewer_has_no_delivery_backlog() {
        let mut output = TerminalOutputStore::new(TerminalLimits::default());
        for _ in 0..40 {
            output.append(&vec![b'q'; 8192]);
        }
        let metrics = output.delivery_metrics();
        assert_eq!(metrics.pending_bytes, 0);
        assert_eq!(metrics.unacked_bytes, 0);
        assert_eq!(metrics.ack_lag_sequences, 0);
        assert!(!metrics.resync_required);
        // Detached output stays journal-bounded.
        assert!(output.retained_journal_bytes() <= DEFAULT_JOURNAL_BYTES);
    }

    #[test]
    fn new_delivery_replays_from_checkpoint_not_old_ack() {
        let mut output = TerminalOutputStore::new(TerminalLimits::default());
        output.append(b"one");
        output.append(b"two");
        let epoch = output.begin_delivery();
        let batch = output.take_delivery(epoch, DELIVERY_WINDOW_BYTES).unwrap();
        output.ack_delivery(epoch, batch.last_sequence).unwrap();
        output
            .accept_checkpoint(1, vec![1], full_geometry())
            .unwrap();
        // A new page must not inherit the previous viewer's ACK as a baseline.
        let next = output.begin_delivery();
        let metrics = output.delivery_metrics();
        assert_eq!(metrics.ack_lag_sequences, 0);
        let replayed = output.take_delivery(next, DELIVERY_WINDOW_BYTES).unwrap();
        assert_eq!(replayed.first_sequence, 2);
        assert_eq!(replayed.bytes, b"two");
        assert_eq!(output.produced_top(), 2);
    }

    #[test]
    fn receipt_bytes_do_not_assume_a_fixed_size_per_sequence() {
        let mut output = TerminalOutputStore::new(TerminalLimits::default());
        output.append(b"a"); // sequence 1, one byte
        output.append(&vec![b'b'; 5000]); // sequence 2, 5000 bytes
        let epoch = output.begin_delivery();
        let first = output.take_delivery(epoch, 1).unwrap();
        assert_eq!((first.first_sequence, first.bytes.len()), (1, 1));
        assert_eq!(output.delivery_metrics().unacked_bytes, 1);
        let second = output.take_delivery(epoch, DELIVERY_WINDOW_BYTES).unwrap();
        assert_eq!((second.last_sequence, second.bytes.len()), (2, 5000));
        assert_eq!(output.delivery_metrics().unacked_bytes, 5001);
        output.ack_delivery(epoch, 1).unwrap();
        assert_eq!(output.delivery_metrics().unacked_bytes, 5000);
        output.ack_delivery(epoch, 2).unwrap();
        assert_eq!(output.delivery_metrics().unacked_bytes, 0);
    }

    #[test]
    fn ack_records_only_the_highest_sequence() {
        let mut output = TerminalOutputStore::new(limits());
        output.ack(3);
        output.ack(2); // stale, ignored
        output.ack(5);
        assert_eq!(output.highest_ack(), 5);
    }

    #[test]
    fn empty_append_does_not_consume_a_sequence() {
        let mut output = TerminalOutputStore::new(limits());
        // An empty batch returns the next sequence but does not advance it, so
        // the following real batch is not forced to skip a number.
        assert_eq!(output.append(b""), 1);
        assert_eq!(output.append(b"a"), 1);
        assert_eq!(output.append(b"b"), 2);
    }
}
