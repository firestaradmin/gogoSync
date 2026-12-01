use std::collections::BTreeMap;

use serde::Serialize;

use super::engine::{FileEntry, Report};

pub(super) struct Snapshot {
    pub endpoint_id: String,
    pub local: BTreeMap<String, FileEntry>,
    pub remote: BTreeMap<String, FileEntry>,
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
    pub fn verified(&mut self, report: &mut Report, time: u64) {
        let state = if report.conflicts > 0 || report.skipped > 0 {
            State::NeedsAttention
        } else {
            directions(report.uploaded > 0, report.downloaded > 0, State::Equal)
        };
        self.reference = report.snapshot.take();
        self.verified = Some(state);
        self.set(state, time, false, None);
    }

    pub fn scanned(&mut self, current: Snapshot, time: u64) {
        if self
            .reference
            .as_ref()
            .is_some_and(|old| old.endpoint_id != current.endpoint_id)
        {
            self.reference = None;
            self.verified = None;
        }
        let fallback = if different_listing(&current) {
            self.verified
                .filter(|state| *state != State::Equal)
                .unwrap_or(State::Different)
        } else if self.reference.is_some()
            && current
                .local
                .values()
                .chain(current.remote.values())
                .all(has_version_hint)
        {
            self.verified.unwrap_or(State::Unchanged)
        } else {
            State::Unverified
        };
        let state = if let Some(reference) = &self.reference {
            directions(
                reference.local != current.local,
                reference.remote != current.remote,
                fallback,
            )
        } else {
            fallback
        };
        if self.reference.is_none() {
            self.reference = Some(current);
        }
        self.set(state, time, true, None);
    }

    pub fn failed(&mut self, time: u64, metadata_only: bool, error: String) {
        self.set(State::Failed, time, metadata_only, Some(error));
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
    use std::time::UNIX_EPOCH;

    let snapshot = |endpoint: &str, local_size, remote_size| Snapshot {
        endpoint_id: endpoint.to_owned(),
        local: BTreeMap::from([(
            "a.txt".into(),
            FileEntry {
                size: Some(local_size),
                modified: Some(UNIX_EPOCH),
                ..FileEntry::default()
            },
        )]),
        remote: BTreeMap::from([(
            "a.txt".into(),
            FileEntry {
                size: Some(remote_size),
                modified: Some(UNIX_EPOCH),
                ..FileEntry::default()
            },
        )]),
    };
    let state = |check: &FileCheck| check.summary.as_ref().unwrap().state;
    let mut check = FileCheck::default();
    check.scanned(snapshot("smb", 6, 6), 1);
    assert_eq!(state(&check), State::Unverified);
    check.scanned(snapshot("smb", 7, 6), 2);
    assert_eq!(state(&check), State::LocalChanged);
    check.scanned(snapshot("smb", 7, 6), 3);
    assert_eq!(state(&check), State::LocalChanged);

    let mut report = Report {
        snapshot: Some(snapshot("smb", 7, 7)),
        ..Report::default()
    };
    check.verified(&mut report, 4);
    assert_eq!(state(&check), State::Equal);
    assert!(!check.summary.as_ref().unwrap().metadata_only);
    check.scanned(snapshot("smb", 7, 7), 5);
    assert_eq!(state(&check), State::Equal);
    assert!(check.summary.as_ref().unwrap().metadata_only);
    check.scanned(snapshot("smb", 7, 8), 6);
    assert_eq!(state(&check), State::RemoteChanged);
    check.scanned(snapshot("webdav", 7, 8), 7);
    assert_eq!(state(&check), State::Different);
}
