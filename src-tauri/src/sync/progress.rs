use serde::Serialize;
use std::{
    io::{self, Read},
    sync::{atomic::{AtomicBool, Ordering}, Arc, Mutex},
    time::{Duration, Instant},
};

use uuid::Uuid;

#[derive(Debug)]
pub(super) struct Stopped;

impl std::fmt::Display for Stopped {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("同步已停止")
    }
}

impl std::error::Error for Stopped {}

#[derive(Clone)]
pub(super) struct RunControl {
    pub id: Uuid,
    stopped: Arc<AtomicBool>,
}

impl RunControl {
    pub fn new(id: Option<Uuid>) -> Self {
        Self { id: id.unwrap_or_else(Uuid::new_v4), stopped: Arc::new(AtomicBool::new(false)) }
    }

    pub fn request_stop(&self) {
        self.stopped.store(true, Ordering::Relaxed);
    }

    pub fn is_stopping(&self) -> bool {
        self.stopped.load(Ordering::Relaxed)
    }

    pub fn checkpoint(&self) -> anyhow::Result<()> {
        if self.is_stopping() {
            return Err(Stopped.into());
        }
        Ok(())
    }
}

const INTERVAL: Duration = Duration::from_millis(250);

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Update {
    project_id: String,
    run_id: Uuid,
    stopping: bool,
    cancellable: bool,
    phase: &'static str,
    checked: usize,
    files: Option<usize>,
    transferred: usize,
    path: Option<String>,
    bytes: u64,
    size: Option<u64>,
}

#[derive(Clone)]
pub(super) struct Progress {
    publish: Arc<dyn Fn(&Update) + Send + Sync>,
    last: Arc<Mutex<Option<Instant>>>,
    update: Update,
    pub control: RunControl,
}

impl Progress {
    pub fn start(
        id: &str,
        phase: &'static str,
        control: Option<RunControl>,
        publish: impl Fn(&Update) + Send + Sync + 'static,
    ) -> Self {
        let cancellable = control.is_some();
        let control = control.unwrap_or_else(|| RunControl::new(None));
        let progress = Self {
            publish: Arc::new(publish),
            last: Arc::new(Mutex::new(Some(Instant::now()))),
            update: Update {
                project_id: id.to_owned(),
                run_id: control.id,
                stopping: false,
                cancellable,
                phase,
                checked: 0,
                files: None,
                transferred: 0,
                path: None,
                bytes: 0,
                size: None,
            },
            control,
        };
        (progress.publish)(&progress.update);
        progress
    }

    fn emit(&self, finished: bool, force: bool) {
        let Ok(mut last) = self.last.lock() else {
            return;
        };
        if last.is_some_and(|time| finished || force || time.elapsed() >= INTERVAL) {
            *last = (!finished).then(Instant::now);
            let mut update = self.update.clone();
            update.stopping = self.control.is_stopping();
            (self.publish)(&update);
        }
    }

    pub fn phase(&mut self, phase: &'static str, checked: usize, files: usize, transferred: usize) {
        let changed = self.update.phase != phase || self.update.files.is_none();
        self.update.phase = phase;
        self.update.path = None;
        self.update.bytes = 0;
        self.update.size = None;
        self.update.checked = checked;
        self.update.files = Some(files);
        self.update.transferred = transferred;
        self.emit(false, changed);
    }

    pub fn stage(&mut self, phase: &'static str) {
        self.update.phase = phase;
        self.update.files = None;
        self.update.path = None;
        self.update.size = None;
        self.update.bytes = 0;
        self.emit(false, true);
    }

    pub fn detail(&mut self, path: &str) {
        self.update.path = Some(path.to_owned());
        self.emit(false, false);
    }

    pub fn with_size(mut self, size: Option<u64>) -> Self {
        self.update.size = size.or(self.update.size);
        self
    }

    pub fn finish(mut self) {
        self.update.phase = "done";
        self.emit(true, true);
    }

    pub fn file(&self, phase: &'static str, path: &str, size: Option<u64>) -> Self {
        let mut progress = self.clone();
        progress.update.phase = phase;
        progress.update.path = Some(path.to_owned());
        progress.update.size = size;
        progress.emit(false, false);
        progress
    }
}

pub(super) struct Meter<R> {
    reader: R,
    progress: Option<Progress>,
    last: Instant,
}

impl<R> Meter<R> {
    pub fn new(reader: R, progress: Option<Progress>) -> Self {
        Self {
            reader,
            progress,
            last: Instant::now(),
        }
    }
}

impl<R: Read> Read for Meter<R> {
    fn read(&mut self, buffer: &mut [u8]) -> io::Result<usize> {
        let count = self.reader.read(buffer)?;
        if let Some(progress) = &mut self.progress {
            progress.update.bytes += count as u64;
            if self.last.elapsed() >= INTERVAL {
                progress.emit(false, false);
                self.last = Instant::now();
            }
        }
        Ok(count)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn meters_the_stream_and_stops_updates_after_completion() -> io::Result<()> {
        let events = Arc::new(Mutex::new(Vec::new()));
        let observed = events.clone();
        let progress = Progress::start("project", "checking", None, move |update| {
            observed.lock().unwrap().push((update.phase, update.bytes));
        });
        let file = progress.file("upload", "file.txt", Some(4));
        let mut meter = Meter::new(&b"test"[..], Some(file));
        let mut first = [0; 2];
        meter.read_exact(&mut first)?;
        assert_eq!(&first, b"te");
        let past = Instant::now() - INTERVAL;
        meter.last = past;
        *progress.last.lock().unwrap() = Some(past);
        let mut rest = Vec::new();
        meter.read_to_end(&mut rest)?;
        assert_eq!(&rest, b"st");
        progress.finish();
        meter.last = past;
        assert_eq!(meter.read(&mut first)?, 0);
        let events = events.lock().unwrap();
        assert_eq!(events.first(), Some(&("checking", 0)));
        assert!(events.contains(&("upload", 4)));
        assert_eq!(events.last(), Some(&("done", 0)));
        Ok(())
    }
}
