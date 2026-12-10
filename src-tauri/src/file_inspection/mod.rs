mod codecs;
mod disk;

use serde::Serialize;
use std::{
    collections::{hash_map::Entry, HashMap},
    io,
    sync::{
        atomic::{AtomicU8, Ordering},
        Arc, Mutex,
    },
    time::{Duration, Instant},
};
use tauri::{ipc::Channel, State};
use uuid::Uuid;

const RUNNING: u8 = 0;
const CANCELLED: u8 = 1;
const FINISHING: u8 = 2;
const CANCEL_MESSAGE: &str = "操作已取消。";

#[derive(Default, Clone)]
pub struct DiskUsageState {
    jobs: Arc<Mutex<HashMap<Uuid, Arc<AtomicU8>>>>,
    disk: Arc<Mutex<DiskCache>>,
}

#[derive(Default)]
struct DiskCache {
    latest: Option<Uuid>,
    snapshot: Option<Arc<disk::Snapshot>>,
}

#[derive(Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InspectionProgress {
    bytes: u64,
    total_bytes: Option<u64>,
    files: u64,
    total_files: Option<u64>,
    directories: u64,
    errors: u64,
    finishing: bool,
}

struct Job {
    state: DiskUsageState,
    id: Uuid,
    status: Arc<AtomicU8>,
    channel: Option<Channel<InspectionProgress>>,
    last_update: Instant,
    progress: InspectionProgress,
}

impl Job {
    fn start(
        state: &DiskUsageState,
        id: Uuid,
        channel: Channel<InspectionProgress>,
    ) -> Result<Self, String> {
        let status = Arc::new(AtomicU8::new(RUNNING));
        {
            let mut jobs = state.jobs.lock().unwrap();
            match jobs.entry(id) {
                Entry::Occupied(_) => return Err("此操作已在运行。".into()),
                Entry::Vacant(slot) => slot.insert(status.clone()),
            };
        }
        let mut job = Self {
            state: state.clone(),
            id,
            status,
            channel: Some(channel),
            last_update: Instant::now(),
            progress: InspectionProgress::default(),
        };
        job.publish();
        Ok(job)
    }

    #[cfg(test)]
    fn for_test() -> Self {
        Self {
            state: DiskUsageState::default(),
            id: Uuid::nil(),
            status: Arc::new(AtomicU8::new(RUNNING)),
            channel: None,
            last_update: Instant::now(),
            progress: InspectionProgress::default(),
        }
    }

    fn checkpoint(&self) -> io::Result<()> {
        if self.status.load(Ordering::Relaxed) == CANCELLED {
            return Err(io::Error::other(CANCEL_MESSAGE));
        }
        Ok(())
    }

    fn begin_finish(&mut self) -> io::Result<()> {
        self.status
            .compare_exchange(RUNNING, FINISHING, Ordering::Relaxed, Ordering::Relaxed)
            .map_err(|_| io::Error::other(CANCEL_MESSAGE))?;
        self.progress.finishing = true;
        self.publish();
        Ok(())
    }

    fn publish(&mut self) {
        self.last_update = Instant::now();
        if let Some(channel) = &self.channel {
            let _ = channel.send(self.progress.clone());
        }
    }

    fn tick(&mut self) {
        if self.last_update.elapsed() >= Duration::from_millis(200) {
            self.publish();
        }
    }
}

impl Drop for Job {
    fn drop(&mut self) {
        self.state.jobs.lock().unwrap().remove(&self.id);
    }
}

#[tauri::command]
pub fn inspect_cancel(state: State<'_, DiskUsageState>, job_id: Uuid) -> bool {
    state
        .jobs
        .lock()
        .unwrap()
        .get(&job_id)
        .is_some_and(|status| {
            status
                .compare_exchange(RUNNING, CANCELLED, Ordering::Relaxed, Ordering::Relaxed)
                .is_ok()
        })
}

async fn background<T: Send + 'static>(
    work: impl FnOnce() -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(work)
        .await
        .map_err(|error| format!("后台操作失败：{error}"))?
}

#[tauri::command]
pub async fn inspect_hash_files(
    state: State<'_, DiskUsageState>,
    job_id: Uuid,
    progress: Channel<InspectionProgress>,
    paths: Vec<std::path::PathBuf>,
    algorithm: codecs::Algorithm,
    expected: String,
) -> Result<Vec<codecs::HashResult>, String> {
    let mut job = Job::start(&state, job_id, progress)?;
    background(move || codecs::hash_files(paths, algorithm, &expected, &mut job)).await
}

#[tauri::command]
pub async fn inspect_base64_text(
    state: State<'_, DiskUsageState>,
    job_id: Uuid,
    progress: Channel<InspectionProgress>,
    direction: codecs::Direction,
    text: String,
    output_path: Option<std::path::PathBuf>,
) -> Result<codecs::Conversion, String> {
    let mut job = Job::start(&state, job_id, progress)?;
    background(move || codecs::convert_text(direction, text, output_path, &mut job)).await
}

#[tauri::command]
pub async fn inspect_base64_file(
    state: State<'_, DiskUsageState>,
    job_id: Uuid,
    progress: Channel<InspectionProgress>,
    direction: codecs::Direction,
    input_path: std::path::PathBuf,
    output_path: Option<std::path::PathBuf>,
) -> Result<codecs::Conversion, String> {
    let mut job = Job::start(&state, job_id, progress)?;
    background(move || codecs::convert_file(direction, input_path, output_path, &mut job)).await
}

#[tauri::command]
pub async fn inspect_disk_scan(
    state: State<'_, DiskUsageState>,
    job_id: Uuid,
    progress: Channel<InspectionProgress>,
    path: std::path::PathBuf,
) -> Result<disk::DiskPage, String> {
    let mut job = Job::start(&state, job_id, progress)?;
    job.state.disk.lock().unwrap().latest = Some(job_id);
    background(move || {
        let snapshot = Arc::new(disk::scan(path, &mut job)?);
        let page = snapshot.page(job_id, 0, 0)?;
        job.begin_finish().map_err(|error| error.to_string())?;
        let previous = {
            let mut cache = job.state.disk.lock().unwrap();
            if cache.latest != Some(job_id) {
                return Err("已开始新的扫描。".into());
            }
            cache.snapshot.replace(snapshot)
        };
        drop(previous);
        Ok(page)
    })
    .await
}

#[tauri::command]
pub async fn inspect_disk_page(
    state: State<'_, DiskUsageState>,
    scan_id: Uuid,
    directory_id: usize,
    offset: usize,
) -> Result<disk::DiskPage, String> {
    let state = state.inner().clone();
    background(move || {
        let snapshot = {
            let cache = state.disk.lock().unwrap();
            cache.snapshot.clone()
        };
        snapshot
            .filter(|snapshot| snapshot.id == scan_id)
            .ok_or("扫描结果已失效，请刷新。")?
            .page(scan_id, directory_id, offset)
    })
    .await
}
