//! The operation order of a shared workspace, kept apart from Tauri so it can be tested on its own.
//!
//! The sequencer never looks inside an operation or a snapshot: both are opaque JSON. Meaning belongs to the
//! deterministic `apply` in dock-core, which every window runs on the same operations in the same order.

use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::VecDeque;

/// An operation that has been put in order.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Applied {
    /// The number of the workspace the operation belongs to (see `Sequencer::numbered`).
    pub workspace: u64,
    pub seq: u64,
    /// Label of the window that submitted it.
    pub origin: String,
    /// The submitting window's own counter, so it can recognise its operation when it comes back.
    pub client_seq: u64,
    pub op: Value,
}

/// A copy of the workspace as it was after operation `seq`.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Snapshot {
    pub seq: u64,
    pub blob: Value,
}

/// What a window needs to catch up: an optional snapshot to start from, then the operations after it, in order.
#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct CatchUp {
    /// The newest sequence number handed out, i.e. where the window is after applying everything here.
    pub seq: u64,
    pub snapshot: Option<Snapshot>,
    pub tail: Vec<Applied>,
}

#[derive(Clone, Debug, PartialEq)]
pub enum Error {
    /// No snapshot has been stored yet, so there is nothing for operations to apply to.
    NotInitialized,
    /// The first snapshot must describe the state before any operation.
    InitialSnapshotMustBeZero(u64),
    /// A snapshot cannot describe a state that has not happened yet.
    SnapshotFromTheFuture { snapshot: u64, current: u64 },
    /// A snapshot older than the stored one would grow the tail back.
    SnapshotBehindStored { snapshot: u64, stored: u64 },
}

impl std::fmt::Display for Error {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Error::NotInitialized => write!(f, "no snapshot has been stored yet"),
            Error::InitialSnapshotMustBeZero(s) => write!(f, "the first snapshot must be at seq 0, got {s}"),
            Error::SnapshotFromTheFuture { snapshot, current } => write!(f, "snapshot at seq {snapshot} is ahead of seq {current}"),
            Error::SnapshotBehindStored { snapshot, stored } => write!(f, "snapshot at seq {snapshot} is behind the stored one at seq {stored}"),
        }
    }
}

impl std::error::Error for Error {}

/// Invariant: `tail` holds exactly the operations `snapshot.seq + 1 ..= seq`, in order.
#[derive(Default)]
pub struct Sequencer {
    workspace: u64,
    seq: u64,
    snapshot: Option<Snapshot>,
    tail: VecDeque<Applied>,
    /// How many snapshots have been stored, so a caller can tell that a new one arrived.
    stored: u64,
}

impl Sequencer {
    /// The order of the workspace with this number. An app that changes workspace while it runs starts a new order at 0,
    /// and the number tells whatever is still on its way from the old one apart from the new one's.
    pub fn numbered(workspace: u64) -> Self {
        Self { workspace, ..Self::default() }
    }

    pub fn workspace(&self) -> u64 {
        self.workspace
    }

    #[cfg(test)]
    pub fn seq(&self) -> u64 {
        self.seq
    }

    /// How many operations are kept after the newest snapshot.
    pub fn tail_len(&self) -> usize {
        self.tail.len()
    }

    /// How many snapshots have been stored since the start.
    pub fn snapshots_stored(&self) -> u64 {
        self.stored
    }

    /// Whether a window has started the workspace, or a stored one was put in.
    pub fn is_initialized(&self) -> bool {
        self.snapshot.is_some()
    }

    /// Puts an operation next in order.
    pub fn submit(&mut self, origin: &str, client_seq: u64, op: Value) -> Result<Applied, Error> {
        if self.snapshot.is_none() {
            return Err(Error::NotInitialized);
        }
        self.seq += 1;
        let applied = Applied { workspace: self.workspace, seq: self.seq, origin: origin.to_owned(), client_seq, op };
        self.tail.push_back(applied.clone());
        Ok(applied)
    }

    /// Stores a snapshot. The first one starts the workspace (`seq` 0); later ones may be taken from any window at
    /// any `seq` it has reached, which lets the tail before it be dropped.
    pub fn put_snapshot(&mut self, snapshot: Snapshot) -> Result<(), Error> {
        match &self.snapshot {
            None if snapshot.seq != 0 => return Err(Error::InitialSnapshotMustBeZero(snapshot.seq)),
            Some(stored) if snapshot.seq < stored.seq => return Err(Error::SnapshotBehindStored { snapshot: snapshot.seq, stored: stored.seq }),
            _ => {}
        }
        if snapshot.seq > self.seq {
            return Err(Error::SnapshotFromTheFuture { snapshot: snapshot.seq, current: self.seq });
        }
        while self.tail.front().is_some_and(|a| a.seq <= snapshot.seq) {
            self.tail.pop_front();
        }
        self.snapshot = Some(snapshot);
        self.stored += 1;
        Ok(())
    }

    /// What a window that has applied everything up to `last_seq` (`None`: nothing at all) must be given.
    pub fn sync(&self, last_seq: Option<u64>) -> CatchUp {
        let Some(stored) = &self.snapshot else {
            return CatchUp { seq: self.seq, snapshot: None, tail: Vec::new() };
        };
        match last_seq {
            Some(last) if last >= stored.seq && last <= self.seq => {
                CatchUp { seq: self.seq, snapshot: None, tail: self.tail.iter().filter(|a| a.seq > last).cloned().collect() }
            }
            _ => CatchUp { seq: self.seq, snapshot: Some(stored.clone()), tail: self.tail.iter().cloned().collect() },
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn started() -> Sequencer {
        let mut s = Sequencer::numbered(1);
        s.put_snapshot(Snapshot { seq: 0, blob: json!({ "w": 0 }) }).unwrap();
        s
    }

    fn op(n: u64) -> Value {
        json!({ "type": "activate", "panel": format!("p{n}") })
    }

    fn seqs(tail: &[Applied]) -> Vec<u64> {
        tail.iter().map(|a| a.seq).collect()
    }

    #[test]
    fn operations_need_a_snapshot_to_apply_to() {
        let mut s = Sequencer::numbered(1);
        assert_eq!(s.submit("main", 1, op(1)), Err(Error::NotInitialized));
        assert_eq!(s.seq(), 0);
    }

    #[test]
    fn the_first_snapshot_is_the_state_before_any_operation() {
        let mut s = Sequencer::numbered(1);
        assert_eq!(s.put_snapshot(Snapshot { seq: 3, blob: json!(null) }), Err(Error::InitialSnapshotMustBeZero(3)));
        assert!(!s.is_initialized());
        s.put_snapshot(Snapshot { seq: 0, blob: json!(null) }).unwrap();
        assert!(s.is_initialized());
    }

    #[test]
    fn sequence_numbers_are_dense_and_carry_origin_and_client_counter() {
        let mut s = started();
        let a = s.submit("main", 7, op(1)).unwrap();
        let b = s.submit("dock-1", 1, op(2)).unwrap();
        assert_eq!((a.seq, b.seq), (1, 2));
        assert_eq!((a.origin.as_str(), a.client_seq), ("main", 7));
        assert_eq!((b.origin.as_str(), b.client_seq), ("dock-1", 1));
        assert_eq!(s.seq(), 2);
    }

    #[test]
    fn a_window_with_nothing_gets_the_snapshot_and_the_whole_tail() {
        let mut s = started();
        s.submit("main", 1, op(1)).unwrap();
        s.submit("main", 2, op(2)).unwrap();
        let sync = s.sync(None);
        assert_eq!(sync.seq, 2);
        assert_eq!(sync.snapshot, Some(Snapshot { seq: 0, blob: json!({ "w": 0 }) }));
        assert_eq!(seqs(&sync.tail), [1, 2]);
    }

    #[test]
    fn a_window_that_is_behind_gets_only_what_it_misses() {
        let mut s = started();
        for n in 1..=4 {
            s.submit("main", n, op(n)).unwrap();
        }
        let sync = s.sync(Some(2));
        assert_eq!(sync.snapshot, None);
        assert_eq!(seqs(&sync.tail), [3, 4]);
        assert_eq!(s.sync(Some(4)).tail, Vec::new());
    }

    #[test]
    fn a_window_at_seq_zero_is_not_a_window_with_nothing() {
        let mut s = started();
        s.submit("main", 1, op(1)).unwrap();
        assert_eq!(s.sync(Some(0)).snapshot, None);
        assert!(s.sync(None).snapshot.is_some());
    }

    #[test]
    fn a_later_snapshot_drops_the_tail_it_covers() {
        let mut s = started();
        for n in 1..=5 {
            s.submit("main", n, op(n)).unwrap();
        }
        s.put_snapshot(Snapshot { seq: 3, blob: json!({ "w": 3 }) }).unwrap();
        let from_scratch = s.sync(None);
        assert_eq!(from_scratch.snapshot.as_ref().map(|x| x.seq), Some(3));
        assert_eq!(seqs(&from_scratch.tail), [4, 5]);
        // a window that was behind the snapshot cannot be served from the tail any more: it starts over
        assert_eq!(s.sync(Some(1)).snapshot.as_ref().map(|x| x.seq), Some(3));
        // one that was at or past it still only needs the tail
        let ahead = s.sync(Some(4));
        assert_eq!(ahead.snapshot, None);
        assert_eq!(seqs(&ahead.tail), [5]);
    }

    #[test]
    fn a_snapshot_cannot_come_from_the_future_or_the_past() {
        let mut s = started();
        s.submit("main", 1, op(1)).unwrap();
        s.submit("main", 2, op(2)).unwrap();
        assert_eq!(s.put_snapshot(Snapshot { seq: 3, blob: json!(null) }), Err(Error::SnapshotFromTheFuture { snapshot: 3, current: 2 }));
        s.put_snapshot(Snapshot { seq: 2, blob: json!(null) }).unwrap();
        assert_eq!(s.put_snapshot(Snapshot { seq: 1, blob: json!(null) }), Err(Error::SnapshotBehindStored { snapshot: 1, stored: 2 }));
    }

    #[test]
    fn a_window_ahead_of_the_sequencer_starts_over() {
        // the sequencer was restarted while the window kept running
        let mut s = started();
        s.submit("main", 1, op(1)).unwrap();
        assert!(s.sync(Some(9)).snapshot.is_some());
    }

    #[test]
    fn the_snapshot_is_stored_exactly_as_given() {
        let mut s = started();
        let blob = json!({ "version": 1, "roots": { "r": { "children": [1, 2.5, "x", null] } } });
        s.put_snapshot(Snapshot { seq: 0, blob: blob.clone() }).unwrap();
        assert_eq!(s.sync(None).snapshot.unwrap().blob, blob);
    }

    #[test]
    fn key_order_survives_a_round_trip_through_the_wire_format() {
        // windows iterate objects in key order, so a snapshot and an operation must come back exactly as they went in
        let text = r#"{"version":1,"roots":{"zeta":{"id":"zeta"},"alpha":{"id":"alpha"}},"panels":{"b":{},"a":{}}}"#;
        let blob: Value = serde_json::from_str(text).unwrap();
        let mut s = started();
        s.put_snapshot(Snapshot { seq: 0, blob }).unwrap();
        let applied = s.submit("main", 1, serde_json::from_str(r#"{"type":"add-root","root":"x","z":1,"a":2}"#).unwrap()).unwrap();
        let sync = s.sync(None);
        assert_eq!(serde_json::to_string(&sync.snapshot.unwrap().blob).unwrap(), text);
        assert_eq!(serde_json::to_string(&applied.op).unwrap(), r#"{"type":"add-root","root":"x","z":1,"a":2}"#);
    }

    #[test]
    fn the_tail_is_what_a_snapshot_has_not_yet_covered() {
        let mut s = started();
        assert_eq!(s.tail_len(), 0);
        for n in 1..=3 {
            s.submit("main", n, op(n)).unwrap();
        }
        assert_eq!(s.tail_len(), 3);
        s.put_snapshot(Snapshot { seq: 2, blob: json!(null) }).unwrap();
        assert_eq!(s.tail_len(), 1);
        assert_eq!(s.snapshots_stored(), 2);
    }
}
