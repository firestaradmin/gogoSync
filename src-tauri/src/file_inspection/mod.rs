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
const SUPERSEDED: u8 = 3;
const CANCEL_MESSAGE: &str = "操作已取消。";
const SUPERSEDED_MESSAGE: &str = "已开始新的扫描。";

#[derive(Default, Clone)]
pub struct DiskUsageState {
    jobs: Arc<Mutex<HashMap<Uuid, Arc<AtomicU8>>>>,
    disk: Arc<Mutex<DiskCache>>,
}

#[derive(Default)]
struct DiskCache {
    latest: Option<Uuid>,
    latest_status: Option<Arc<AtomicU8>>,
    snapshot: Option<Arc<disk::Snapshot>>,
}

impl DiskUsageState {
    /// 登记新的根目录磁盘扫描，并立即通知被替代的旧扫描在下一检查点停止读盘。
    fn register_disk_scan(&self, job_id: Uuid, status: Arc<AtomicU8>) {
        let mut cache = self.disk.lock().unwrap();
        if cache.latest != Some(job_id) {
            if let Some(previous) = cache.latest_status.as_ref() {
                let _ = previous.compare_exchange(
                    RUNNING,
                    SUPERSEDED,
                    Ordering::Relaxed,
                    Ordering::Relaxed,
                );
            }
        }
        cache.latest = Some(job_id);
        cache.latest_status = Some(status);
    }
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
        Self::for_test_in(&DiskUsageState::default(), Uuid::nil())
    }

    #[cfg(test)]
    fn for_test_in(state: &DiskUsageState, id: Uuid) -> Self {
        let status = Arc::new(AtomicU8::new(RUNNING));
        state.jobs.lock().unwrap().insert(id, status.clone());
        Self {
            state: state.clone(),
            id,
            status,
            channel: None,
            last_update: Instant::now(),
            progress: InspectionProgress::default(),
        }
    }

    fn checkpoint(&self) -> io::Result<()> {
        match self.status.load(Ordering::Relaxed) {
            CANCELLED => Err(io::Error::other(CANCEL_MESSAGE)),
            SUPERSEDED => Err(io::Error::other(SUPERSEDED_MESSAGE)),
            _ => Ok(()),
        }
    }

    fn begin_finish(&mut self) -> io::Result<()> {
        if let Err(actual) =
            self.status
                .compare_exchange(RUNNING, FINISHING, Ordering::Relaxed, Ordering::Relaxed)
        {
            let message = if actual == SUPERSEDED {
                SUPERSEDED_MESSAGE
            } else {
                CANCEL_MESSAGE
            };
            return Err(io::Error::other(message));
        }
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
        let mut cache = self.state.disk.lock().unwrap();
        if cache.latest == Some(self.id) {
            cache.latest_status = None;
        }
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
    let busy = if output_path.is_some() {
        Some(crate::sync::try_acquire_busy_guard(
            "配置正在恢复或应用正在更新，请稍后重试",
        )?)
    } else {
        None
    };
    let mut job = Job::start(&state, job_id, progress)?;
    background(move || {
        let _busy = busy;
        codecs::convert_text(direction, text, output_path, &mut job)
    })
    .await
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
    let busy = if output_path.is_some() {
        Some(crate::sync::try_acquire_busy_guard(
            "配置正在恢复或应用正在更新，请稍后重试",
        )?)
    } else {
        None
    };
    let mut job = Job::start(&state, job_id, progress)?;
    background(move || {
        let _busy = busy;
        codecs::convert_file(direction, input_path, output_path, &mut job)
    })
    .await
}

#[tauri::command]
pub async fn inspect_disk_scan(
    state: State<'_, DiskUsageState>,
    job_id: Uuid,
    progress: Channel<InspectionProgress>,
    path: std::path::PathBuf,
) -> Result<disk::DiskPage, String> {
    let mut job = Job::start(&state, job_id, progress)?;
    job.state.register_disk_scan(job_id, job.status.clone());
    background(move || {
        let snapshot = Arc::new(disk::scan(path, &mut job)?);
        let page = snapshot.page(job_id, 0, 0)?;
        job.begin_finish().map_err(|error| error.to_string())?;
        let previous = {
            let mut cache = job.state.disk.lock().unwrap();
            if cache.latest != Some(job_id) {
                return Err(SUPERSEDED_MESSAGE.into());
            }
            cache.latest_status = None;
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
