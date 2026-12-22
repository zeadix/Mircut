//! One local export per MCP session, independent from the desktop export queue.
use super::{paths, Answer};
use serde_json::{json, Value};
use std::{
    path::Path,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex,
    },
    thread,
};
use veditor_export::ExportProgress;

struct Job {
    id: String,
    status: Arc<Mutex<Value>>,
    cancel: Arc<AtomicBool>,
    handle: thread::JoinHandle<()>,
}
#[derive(Default)]
pub struct Jobs(Mutex<Option<Job>>);

impl Jobs {
    pub fn start(&self, root: &Path, doc: veditor_core::Document, args: &Value) -> Answer {
        let mut job = self.0.lock().unwrap();
        if job.as_ref().is_some_and(|j| !j.handle.is_finished()) {
            return Err("上一项导出仍在运行".into());
        }
        if doc.clips.is_empty() {
            return Err("时间轴为空".into());
        }
        let allowed: Vec<_> = veditor_export::FORMATS.iter().map(|f| f.ext).collect();
        let dest = paths::output(root, &args["path"], &allowed)?;
        let profile = veditor_export::output_format(
            dest.extension()
                .and_then(|s| s.to_str())
                .unwrap_or_default(),
        )
        .ok_or("不支持的导出格式")?;
        let codec = args["vcodec"]
            .as_str()
            .unwrap_or_else(|| profile.default_encoder())
            .to_string();
        veditor_export::validate_format(&codec, profile.ext)?;
        let id = paths::nonce();
        let cancel = Arc::new(AtomicBool::new(false));
        let status = Arc::new(Mutex::new(
            json!({"job_id":id,"state":"running","percent":0,"path":dest}),
        ));
        let initial = status.lock().unwrap().clone();
        let stop = cancel.clone();
        let progress = status.clone();
        let args = args.clone();
        let handle = thread::spawn(move || {
            let render = || -> Result<(), String> {
                let mut temp = paths::Generated::default();
                let p = temp
                    .directory(dest.parent().unwrap())?
                    .join(dest.file_name().unwrap());
                let req = serde_json::from_value(json!({
                    "out_path": p,
                    "width": args["width"].as_u64().unwrap_or(0),
                    "height": args["height"].as_u64().unwrap_or(0),
                    "fps": args["fps"].as_u64().unwrap_or(doc.timebase.fps().round() as u64),
                    "quality": args["quality"].as_u64().unwrap_or(50),
                    "vcodec": codec,
                    "audio_only": profile.audio_only(),
                    "loudness_normalize": args["normalize"] == true
                }))
                .map_err(|e| e.to_string())?;
                let (cmd, duration) = crate::export::prepare_export(req, doc)?;
                veditor_export::run_export_tracked(
                    &cmd,
                    duration,
                    &|evt| {
                        if let ExportProgress::Running(percent) = evt {
                            progress.lock().unwrap()["percent"] = json!(percent);
                        }
                    },
                    stop.clone(),
                )
                .map_err(|e| e.to_string())?;
                if stop.load(Ordering::Relaxed) {
                    return Err("已取消".into());
                }
                // Publish without replacing a file another process created after the initial check.
                std::fs::hard_link(&p, &dest)
                    .map_err(|e| format!("无法创建导出文件，请检查目标文件系统和重名文件 · {e}"))?;
                Ok(())
            };
            let result = render();
            let mut s = progress.lock().unwrap();
            if let Err(e) = result {
                s["state"] = json!(if stop.load(Ordering::Relaxed) {
                    "cancelled"
                } else {
                    "failed"
                });
                s["error"] = json!(e);
            } else {
                s["state"] = json!("done");
                s["percent"] = json!(100);
            }
        });
        *job = Some(Job {
            id,
            status,
            cancel,
            handle,
        });
        Ok(initial)
    }
    pub fn status(&self, args: &Value, cancel: bool) -> Answer {
        let lock = self.0.lock().unwrap();
        let job = lock
            .as_ref()
            .filter(|j| args["job_id"] == j.id)
            .ok_or("找不到此导出任务")?;
        if cancel {
            job.cancel.store(true, Ordering::Relaxed);
        }
        let value = job.status.lock().unwrap().clone();
        Ok(value)
    }
    pub fn shutdown(&self) {
        if let Some(job) = self.0.lock().unwrap().take() {
            job.cancel.store(true, Ordering::Relaxed);
            let _ = job.handle.join();
        }
    }
}
