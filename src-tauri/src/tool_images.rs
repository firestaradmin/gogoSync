mod engine;

use base64::{engine::general_purpose::STANDARD, Engine as _};
use engine::{BatchRequest, BatchSummary, ItemResult};
use serde::Serialize;
use std::{
    path::PathBuf,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex,
    },
    time::{Duration, Instant},
};
use tauri::{async_runtime::spawn_blocking, ipc::Channel};
use uuid::Uuid;

// One decoder/encoder at a time, shared by every window and preview.
static ACTIVE: Mutex<Option<Job>> = Mutex::new(None);

#[derive(Clone)]
struct Job {
    id: Uuid,
    cancelled: Arc<AtomicBool>,
}

struct JobGuard(Job);

impl JobGuard {
    fn start(id: Uuid) -> Result<Self, String> {
        let mut active = ACTIVE.lock().unwrap_or_else(|error| error.into_inner());
        if active.is_some() {
            return Err("图片工具正在处理另一项任务，请稍后再试。".into());
        }
        let job = Job { id, cancelled: Arc::new(AtomicBool::new(false)) };
        *active = Some(job.clone());
        Ok(Self(job))
    }

    fn cancelled(&self) -> bool {
        self.0.cancelled.load(Ordering::Relaxed)
    }
}

impl Drop for JobGuard {
    fn drop(&mut self) {
        *ACTIVE.lock().unwrap_or_else(|error| error.into_inner()) = None;
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase", tag = "kind")]
pub enum BatchEvent {
    Started,
    Items { items: Vec<ProgressItem> },
}

#[derive(Serialize)]
pub struct ProgressItem {
    index: usize,
    result: ItemResult,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Preview {
    width: u32,
    height: u32,
    png_base64: String,
}

#[tauri::command]
pub async fn tool_images_run(job_id: Uuid, request: BatchRequest, progress: Channel<BatchEvent>) -> Result<BatchSummary, String> {
    let busy = crate::sync::try_acquire_busy_guard("配置正在恢复或应用正在更新，请稍后重试")?;
    let job = JobGuard::start(job_id)?;
    spawn_blocking(move || {
        let _busy = busy;
        request.validate()?;
        progress.send(BatchEvent::Started).map_err(|_| "无法连接图片任务进度。".to_string())?;
        let mut pending = Vec::new();
        let mut published = Instant::now();
        let summary = engine::run_batch(&request, || job.cancelled(), |index, result| {
            pending.push(ProgressItem { index, result: result.clone() });
            if pending.len() >= 16 || published.elapsed() >= Duration::from_millis(150) {
                let items = std::mem::take(&mut pending);
                if progress.send(BatchEvent::Items { items }).is_err() {
                    job.0.cancelled.store(true, Ordering::Relaxed);
                }
                published = Instant::now();
            }
        });
        if !pending.is_empty() {
            let _ = progress.send(BatchEvent::Items { items: pending });
        }
        Ok(summary)
    })
    .await
    .map_err(|error| format!("图片处理任务中断：{error}"))?
}

#[tauri::command]
pub fn tool_images_cancel(job_id: Uuid) {
    let active = ACTIVE.lock().unwrap_or_else(|error| error.into_inner());
    if let Some(job) = active.as_ref().filter(|job| job.id == job_id) {
        job.cancelled.store(true, Ordering::Relaxed);
    }
}

#[tauri::command]
pub async fn tool_images_preview(job_id: Uuid, path: PathBuf, progress: Channel<BatchEvent>) -> Result<Preview, String> {
    let job = JobGuard::start(job_id)?;
    spawn_blocking(move || {
        progress.send(BatchEvent::Started).map_err(|_| "无法连接预览任务。".to_string())?;
        if job.cancelled() {
            return Err("预览已取消。".into());
        }
        let (width, height, png) = engine::thumbnail(&path)?;
        if job.cancelled() {
            return Err("预览已取消。".into());
        }
        Ok(Preview { width, height, png_base64: STANDARD.encode(png) })
    })
    .await
    .map_err(|error| format!("图片预览任务中断：{error}"))?
}
