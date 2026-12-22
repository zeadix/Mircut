//! Private stdio worker for the MCP adapter. No listener, browser automation or raw IPC forwarding.
mod commands;
mod jobs;
mod paths;

use crate::{
    project, rough_cut,
    state::{AppState, EditorState, Inner},
};
use serde_json::{json, Value};
use std::{
    io::{BufRead, Write},
    path::PathBuf,
    sync::{
        atomic::{AtomicBool, Ordering},
        Mutex,
    },
};
use tauri::{Emitter, Manager};
use veditor_core::{Command, CommandStack, Document};

type Answer = Result<Value, String>;

struct Replace(Document);
impl Command for Replace {
    fn label(&self) -> &str {
        "应用 Agent 剪辑草稿"
    }
    fn apply(&mut self, doc: &mut Document) {
        std::mem::swap(doc, &mut self.0);
    }
    fn undo(&mut self, doc: &mut Document) {
        self.apply(doc);
    }
}

struct Draft {
    id: String,
    base: String,
    doc: Document,
    actions: Vec<String>,
    generated: paths::Generated,
}
impl Draft {
    fn discard(self) {
        // Only files created by this transaction, never original media.
        drop(self.generated);
    }
}

#[derive(Default)]
pub(crate) struct Bridge {
    root: Option<PathBuf>,
    draft: Mutex<Option<Draft>>,
    disconnected: AtomicBool,
    jobs: jobs::Jobs,
}
pub(crate) fn isolated(doc: Document, path: Option<PathBuf>) -> AppState {
    let mut inner = Inner {
        isolated: true,
        doc,
        project_path: path,
        ..Default::default()
    };
    inner.ensure();
    inner.saved_revision = rough_cut::revision(&inner).ok();
    AppState {
        inner: Mutex::new(inner),
    }
}

fn summary(d: &Document) -> Value {
    json!({"assets": d.assets.len(), "tracks": d.tracks.len(), "clips": d.clips.len(),
           "cues":d.subtitles.cues.len(),"canvas":[d.width,d.height],"timebase":d.timebase,
           "ticks":d.clips.iter().map(|c|c.end()).max().unwrap_or(0)})
}
fn notice(app: Option<&tauri::AppHandle>, kind: &str) {
    if let Some(app) = app {
        let _ = app.emit("mircut-agent", kind);
    }
}

#[tauri::command]
pub(crate) fn agent_view(
    bridge: tauri::State<'_, Bridge>,
    state: tauri::State<'_, AppState>,
) -> Answer {
    if bridge.root.is_none() {
        return Ok(Value::Null);
    }
    let slot = bridge.draft.lock().unwrap();
    let current = state.inner.lock().unwrap();
    Ok(
        json!({"connected": !bridge.disconnected.load(Ordering::Relaxed), "path": current.project_path,
            "saved":current.saved_revision.as_deref() == Some(&rough_cut::revision(&current)?), "draft":slot.as_ref().map(|d|json!({
            "id":d.id, "doc":d.doc,"actions":d.actions,"stale":rough_cut::check_revision(&current,&d.base).is_err()
        }))}),
    )
}

#[tauri::command]
pub(crate) fn agent_resolve(
    app: tauri::AppHandle,
    bridge: tauri::State<'_, Bridge>,
    state: tauri::State<'_, AppState>,
    id: String,
    apply: bool,
) -> Answer {
    bridge.resolve(&state, Some(&app), &id, apply)
}

impl Bridge {
    pub(crate) fn from_args() -> Self {
        let mut args = std::env::args_os().skip(1);
        let mut bridge = Self::default();
        if args.next().as_deref() == Some(std::ffi::OsStr::new("--mcp-worker")) {
            let root = args
                .next()
                .and_then(|s| std::fs::canonicalize(s).ok())
                .filter(|p| p.is_dir())
                .expect("MCP requires a workspace directory");
            bridge.root = Some(root);
        }
        bridge
    }
    pub(crate) fn enabled(&self) -> bool {
        self.root.is_some()
    }
    fn resolve(
        &self,
        state: &AppState,
        app: Option<&tauri::AppHandle>,
        id: &str,
        apply: bool,
    ) -> Answer {
        let mut slot = self.draft.lock().unwrap();
        let d = slot
            .as_ref()
            .filter(|d| d.id == id)
            .ok_or("草稿已变更或不存在，请刷新")?;
        let mut inner = state.inner.lock().unwrap();
        if apply {
            rough_cut::check_revision(&inner, &d.base)?;
            paths::validate(
                self.root.as_deref().ok_or("MCP 未启用")?,
                &mut slot.as_mut().unwrap().doc,
            )?;
            let mut accepted = slot.take().unwrap();
            accepted.generated.keep();
            let doc = accepted.doc;
            inner.exec(Box::new(Replace(doc)));
        } else {
            slot.take().unwrap().discard();
        }
        let response = json!({"applied":apply,"revision":rough_cut::revision(&inner)?,"summary":summary(&inner.doc)});
        drop(inner);
        drop(slot);
        notice(app, if apply { "edit" } else { "draft" });
        Ok(response)
    }

    fn call(
        &self,
        state: &AppState,
        app: Option<&tauri::AppHandle>,
        tool: &str,
        args: &Value,
    ) -> Answer {
        let root = self.root.as_deref().ok_or("MCP 未启用")?;
        let id = args["draft_id"].as_str();
        if matches!(tool, "draft_apply" | "draft_discard") {
            if tool == "draft_apply" && args["confirm"] != true {
                return Err("请先确认草稿".into());
            }
            return self.resolve(state, app, id.ok_or("缺少草稿标识")?, tool == "draft_apply");
        }
        if tool == "export_status" || tool == "export_cancel" {
            return self.jobs.status(args, tool == "export_cancel");
        }
        // Keep the live project lock short. The slow command operates on a separate state.
        let (base, mut doc, path, pending, saved) = {
            let slot = self.draft.lock().unwrap();
            let current = state.inner.lock().unwrap();
            let base = rough_cut::revision(&current)?;
            let doc = if let Some(id) = id {
                let d = slot
                    .as_ref()
                    .filter(|d| d.id == id)
                    .ok_or("草稿已变更或不存在")?;
                rough_cut::check_revision(&current, &d.base)?;
                &d.doc
            } else {
                &current.doc
            };
            if let Some(v) = args["revision"].as_str() {
                if v != base {
                    return Err("工程已更改，请重新读取时间轴".into());
                }
            }
            let pending = slot.as_ref().map(|d| d.id.clone());
            (
                base,
                doc.clone(),
                current.project_path.clone(),
                pending,
                current.saved_revision.clone(),
            )
        };
        if let Some(p) = &path {
            paths::resolve(root, &p.to_string_lossy())?;
        }
        paths::validate(root, &mut doc)?;
        if tool == "timeline_get" {
            return Ok(
                json!({"revision":base,"draft_id":id,"pending":pending,"summary":summary(&doc),
                "path":path,"document":if args["summary_only"]==true {None} else {Some(doc)}}),
            );
        }
        if matches!(
            tool,
            "project_create" | "project_open" | "project_save" | "undo" | "redo"
        ) {
            if pending.is_some() {
                return Err("请先应用或放弃待确认草稿".into());
            }
            if args["revision"] != base {
                return Err("请传入 timeline_get 的 revision".into());
            }
            let replacing = matches!(tool, "project_create" | "project_open");
            if replacing && saved.as_ref() != Some(&base) {
                return Err("请先将当前工程保存为新文件".into());
            }
            let opened = if tool == "project_open" {
                let p = paths::input(root, &args["path"], &["json"])?;
                let mut d = project::read_project(&p)?;
                paths::validate(root, &mut d)?;
                Some((d, Some(p)))
            } else if tool == "project_create" {
                Some((
                    isolated(Document::default(), None)
                        .inner
                        .into_inner()
                        .unwrap()
                        .doc,
                    None,
                ))
            } else {
                None
            };
            let mut live = state.inner.lock().unwrap();
            rough_cut::check_revision(&live, &base)?;
            let kind = if let Some((d, p)) = opened {
                live.doc = d;
                live.project_path = p;
                live.stack = CommandStack::default();
                live.sync_renderers();
                "project"
            } else if tool == "project_save" {
                let p = paths::output(root, &args["path"], &["json"])?;
                paths::write_new(
                    &p,
                    &serde_json::to_vec(&live.doc).map_err(|e| e.to_string())?,
                )?;
                live.project_path = Some(p);
                "save"
            } else {
                let Inner { doc, stack, .. } = &mut *live;
                let ok = if tool == "undo" {
                    stack.undo(doc)
                } else {
                    stack.redo(doc)
                };
                if !ok {
                    return Err("没有可撤销或重做的操作".into());
                }
                live.sync_renderers();
                "edit"
            };
            let rev = rough_cut::revision(&live)?;
            if kind != "edit" {
                live.saved_revision = Some(rev.clone());
            }
            let response =
                json!({"revision":rev,"path":live.project_path,"summary":summary(&live.doc)});
            drop(live);
            notice(app, kind);
            return Ok(response);
        }
        if tool == "export_start" {
            if pending.is_some() || id.is_some() || args["revision"] != base {
                return Err("请先确认草稿并传入最新工程版本".into());
            }
            return self.jobs.start(root, doc, args);
        }
        let locked: Vec<_> = doc
            .tracks
            .iter()
            .filter(|t| t.locked)
            .map(|t| {
                (
                    t.id.clone(),
                    doc.clips_on_track(&t.id)
                        .into_iter()
                        .cloned()
                        .collect::<Vec<_>>(),
                )
            })
            .collect();
        let tmp = isolated(doc, path);
        let before = rough_cut::short_revision(EditorState(&tmp))?;
        let mut files = paths::Generated::default();
        let result = commands::run(root, tool, args, EditorState(&tmp), &mut files);
        files.record();
        let result = result?;
        let mut candidate = tmp.inner.into_inner().unwrap();
        let changed = rough_cut::revision(&candidate)? != before;
        if !changed {
            return Ok(json!({"revision":base,"draft_id":id,"result":result}));
        }
        if pending.as_deref() != id {
            return Err("已有草稿，请携带最新 draft_id 继续或放弃".into());
        }
        for (track, clips) in &locked {
            if candidate.doc.track(track).is_none()
                || candidate
                    .doc
                    .clips_on_track(track)
                    .into_iter()
                    .ne(clips.iter())
            {
                return Err("操作会影响已锁定的轨道，未更改草稿".into());
            }
        }
        paths::validate(root, &mut candidate.doc)?;
        let mut slot = self.draft.lock().unwrap();
        if slot.as_ref().map(|d| d.id.as_str()) != id {
            return Err("草稿已更改，未写入".into());
        }
        let current = state.inner.lock().unwrap();
        rough_cut::check_revision(&current, &base)?;
        let next_id = format!("d-{}", paths::nonce());
        let mut actions = Vec::new();
        if let Some(mut previous) = slot.take() {
            actions = previous.actions;
            files.append(&mut previous.generated);
        }
        actions.push(tool.to_string());
        let response = json!({"revision":base,"draft_id":next_id,"result":result,"summary":summary(&candidate.doc),"actions":actions.len()});
        *slot = Some(Draft {
            id: next_id,
            base,
            doc: candidate.doc,
            actions,
            generated: files,
        });
        drop(current);
        drop(slot);
        notice(app, "draft");
        Ok(response)
    }

    pub(crate) fn serve(&self, state: &AppState, app: Option<&tauri::AppHandle>) {
        let stdin = std::io::stdin();
        for line in stdin.lock().lines().map_while(Result::ok) {
            let response = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| -> Answer {
                let msg: Value = serde_json::from_str(&line).map_err(|e| e.to_string())?;
                self.call(
                    state,
                    app,
                    msg["tool"].as_str().ok_or("缺少工具名")?,
                    &msg["args"],
                )
            }))
            .unwrap_or_else(|_| Err("命令执行失败，请检查工程".into()));
            let response = match response {
                Ok(v) => json!({"data":v}),
                Err(e) => json!({"error":e}),
            };
            if writeln!(std::io::stdout().lock(), "@mircut:{response}").is_err() {
                break;
            }
        }
        if app.is_none() {
            if let Some(draft) = self.draft.lock().unwrap().take() {
                draft.discard();
            }
            self.jobs.shutdown();
        } else {
            self.disconnected.store(true, Ordering::Relaxed);
            notice(app, "draft");
        }
    }
}

pub(crate) fn attach(app: &tauri::AppHandle) {
    if app.state::<Bridge>().enabled() {
        let app = app.clone();
        std::thread::spawn(move || {
            app.state::<Bridge>()
                .serve(&app.state::<AppState>(), Some(&app))
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::timeline;

    #[test]
    fn desktop_change_invalidates_draft_without_losing_work() {
        let state = isolated(Document::default(), None);
        let bridge = Bridge {
            root: Some(std::env::temp_dir()),
            ..Default::default()
        };
        let edit = |t| {
            bridge
                .call(&state, None, "marker_add", &json!({"label":"Agent","t":t}))
                .unwrap()
        };
        let first = edit(5);
        let id = first["draft_id"].as_str().unwrap();
        assert!(timeline::add_marker(10, "桌面".into(), EditorState(&state)));
        assert!(bridge.resolve(&state, None, id, true).is_err());
        bridge.resolve(&state, None, id, false).unwrap();
        let second = edit(20);
        let more = bridge
            .call(
                &state,
                None,
                "marker_add",
                &json!({"label":"复核","t":30,"draft_id":second["draft_id"]}),
            )
            .unwrap();
        assert!(bridge
            .resolve(&state, None, second["draft_id"].as_str().unwrap(), true)
            .is_err());
        bridge
            .resolve(&state, None, more["draft_id"].as_str().unwrap(), true)
            .unwrap();
        let markers = || state.inner.lock().unwrap().doc.markers.clone();
        assert_eq!(markers().len(), 3);
        assert!(timeline::undo(EditorState(&state)));
        assert_eq!(markers().len(), 1);
        assert_eq!(markers()[0].label, "桌面");
        assert!(timeline::redo(EditorState(&state)));
        assert_eq!(markers().len(), 3);
    }

    #[test]
    fn cannot_remove_locked_track_in_a_draft() {
        let state = isolated(Document::default(), None);
        let bridge = Bridge {
            root: Some(std::env::temp_dir()),
            ..Default::default()
        };
        let track_id = state.inner.lock().unwrap().doc.tracks[0].id.clone();
        let lock = bridge
            .call(
                &state,
                None,
                "track_flags",
                &json!({"track_id":track_id,"locked":true}),
            )
            .unwrap();
        assert!(bridge
            .call(
                &state,
                None,
                "track_remove",
                &json!({"track_id":track_id,"draft_id":lock["draft_id"]})
            )
            .is_err());
        assert!(!state.inner.lock().unwrap().doc.tracks[0].locked);
    }
}
