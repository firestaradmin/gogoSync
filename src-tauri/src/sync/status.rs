use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};

use super::engine::{FileEntry, Report};

#[derive(Deserialize, Serialize)]
pub(super) struct Snapshot {
    pub endpoint_id: String,
    pub local: BTreeMap<String, FileEntry>,
    pub remote: BTreeMap<String, FileEntry>,
    #[serde(default)]
    pub shared_change: bool,
    #[serde(default)]
    pub rules_revision: Option<String>,
    #[serde(default)]
    pub content_equal: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
enum State {
    Equal,
    LocalChanged,
    RemoteChanged,
    BothChanged,
    NeedsAttention,
    Different,
    Unverified,
    Unchanged,
    Failed,
    SyncFailed,
    SyncStopped,
    LocalDirectoryMissing,
    RemoteDirectoryMissing,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Summary {
    state: State,
    checked_at: u64,
    metadata_only: bool,
    error: Option<String>,
}

#[derive(Default)]
pub(super) struct FileCheck {
    reference: Option<Snapshot>,
    verified: Option<State>,
    pub summary: Option<Summary>,
}

impl FileCheck {
    pub fn synced(&mut self, report: Option<&Report>, time: u64) {
        self.reference = None;
        if report.is_some_and(|report| report.cancelled) {
            self.verified = None;
            self.set(State::SyncStopped, time, false, None);
            return;
        }
        self.verified = report.map(|report| {
            if report.conflicts > 0 || report.skipped > 0 {
                State::NeedsAttention
            } else {
                State::Equal
            }
        });
        self.set(
            self.verified.unwrap_or(State::SyncFailed),
            time,
            false,
            None,
        );
    }

    pub fn verified(&mut self, report: &mut Report, time: u64) {
        let state = if report.conflicts > 0 || report.skipped > 0 {
            State::NeedsAttention
        } else {
            directions(
                report.uploaded > 0 || report.moved > 0,
                report.downloaded > 0,
                State::Equal,
            )
        };
        self.reference = report.snapshot.take();
        self.verified = Some(state);
        self.set(state, time, false, None);
    }

    pub fn scanned_from(&mut self, current: Snapshot, saved: Option<Snapshot>, time: u64) {
        if self.reference.as_ref().is_some_and(|old| {
            old.endpoint_id != current.endpoint_id || old.rules_revision != current.rules_revision
        }) {
            self.reference = None;
            self.verified = None;
        }
        if self.reference.is_none() {
            self.reference = saved;
        }
        let fallback = if different_listing(&current) {
            self.verified
                .filter(|state| *state != State::Equal)
                .unwrap_or(State::Different)
        } else if current.local.is_empty() && current.remote.is_empty() {
            State::Equal
        } else if self.reference.is_some()
            && current
                .local
                .values()
                .chain(current.remote.values())
                .all(has_version_hint)
        {
            self.verified.unwrap_or(if self.reference.as_ref().is_some_and(|saved| saved.content_equal) {
                State::Equal
            } else {
                State::Unchanged
            })
        } else {
            State::Unverified
        };
        let state = if let Some(reference) = &self.reference {
            directions(
                listing_changed(&reference.local, &current.local),
                current.shared_change || listing_changed(&reference.remote, &current.remote),
                fallback,
            )
        } else if current.shared_change {
            State::RemoteChanged
        } else {
            fallback
        };
        if self.reference.is_none() {
            self.reference = Some(current);
        }
        self.set(state, time, true, None);
    }

    pub fn failed(&mut self, time: u64, metadata_only: bool, error: &anyhow::Error) {
        let state = if error.is::<super::LocalDirectoryMissing>() {
            State::LocalDirectoryMissing
        } else if error.is::<super::engine::RemoteDirectoryMissing>() {
            State::RemoteDirectoryMissing
        } else {
            State::Failed
        };
        self.set(state, time, metadata_only, Some(format!("{error:#}")));
    }

    fn set(&mut self, state: State, checked_at: u64, metadata_only: bool, error: Option<String>) {
        self.summary = Some(Summary {
            state,
            checked_at,
            metadata_only,
            error,
        });
    }
}

fn listing_changed(
    previous: &BTreeMap<String, FileEntry>,
    current: &BTreeMap<String, FileEntry>,
) -> bool {
    previous.len() != current.len()
        || current.iter().any(|(path, entry)| {
            previous
                .get(path)
                .is_none_or(|old| old != entry && !old.matches(entry))
        })
}

fn different_listing(snapshot: &Snapshot) -> bool {
    snapshot.local.len() != snapshot.remote.len()
        || snapshot.local.iter().any(|(path, local)| {
            snapshot.remote.get(path).is_none_or(|remote| {
                local
                    .size
                    .zip(remote.size)
                    .is_some_and(|(left, right)| left != right)
            })
        })
}

fn has_version_hint(entry: &FileEntry) -> bool {
    entry.tag.is_some()
        || (entry.size.is_some() && (entry.modified.is_some() || entry.remote_modified.is_some()))
}

fn directions(local: bool, remote: bool, fallback: State) -> State {
    match (local, remote) {
        (true, true) => State::BothChanged,
        (true, false) => State::LocalChanged,
        (false, true) => State::RemoteChanged,
        (false, false) => fallback,
    }
}

#[test]
fn scans_keep_unverified_changes_visible_and_reset_when_the_endpoint_changes() {
    let snapshot = |endpoint: &str, local_size, remote_size| Snapshot {
        endpoint_id: endpoint.to_owned(),
        shared_change: false,
        rules_revision: None,
        content_equal: false,
        local: BTreeMap::from([(
            "a.txt".into(),
            FileEntry {
                size: Some(local_size),
                modified: Some(0),
                ..FileEntry::default()
            },
        )]),
        remote: BTreeMap::from([(
            "a.txt".into(),
            FileEntry {
                size: Some(remote_size),
                modified: Some(0),
                ..FileEntry::default()
            },
        )]),
    };
    let state = |check: &FileCheck| check.summary.as_ref().unwrap().state;
    let mut check = FileCheck::default();
    check.scanned_from(snapshot("smb", 6, 6), None, 1);
    assert_eq!(state(&check), State::Unverified);
    check.scanned_from(snapshot("smb", 7, 6), None, 2);
    assert_eq!(state(&check), State::LocalChanged);
    check.scanned_from(snapshot("smb", 7, 6), None, 3);
    assert_eq!(state(&check), State::LocalChanged);

    let mut report = Report {
        snapshot: Some(snapshot("smb", 7, 7)),
        ..Report::default()
    };
    check.verified(&mut report, 4);
    assert_eq!(state(&check), State::Equal);
    assert!(!check.summary.as_ref().unwrap().metadata_only);
    check.scanned_from(snapshot("smb", 7, 7), None, 5);
    assert_eq!(state(&check), State::Equal);
    assert!(check.summary.as_ref().unwrap().metadata_only);
    check.scanned_from(snapshot("smb", 7, 8), None, 6);
    assert_eq!(state(&check), State::RemoteChanged);
    check.scanned_from(snapshot("webdav", 7, 8), None, 7);
    assert_eq!(state(&check), State::Different);

    let mut saved = snapshot("smb", 7, 7);
    saved.content_equal = true;
    let mut restarted = FileCheck::default();
    restarted.scanned_from(snapshot("smb", 7, 7), Some(saved), 8);
    assert_eq!(state(&restarted), State::Equal);
    restarted.scanned_from(snapshot("smb", 7, 8), None, 9);
    assert_eq!(state(&restarted), State::RemoteChanged);
}
