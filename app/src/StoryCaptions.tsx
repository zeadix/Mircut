import { useEffect, useRef, useState } from "react";
import { Modal } from "antd";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import ModelCenter from "./ModelCenter";
import { listModels, type ModelInfo } from "./api";
import type { SubtitleCue } from "./types";

type Segment = { start_secs: number; end_secs: number; text: string };
type Props = {
  fps: number;
  end: number;
  mixdown?:boolean;existing?:number;language?:string;initialModel?:string;
  close: () => void;
  done: (dub: boolean) => void;
};
export default function StoryCaptions({ fps, end, close, done,mixdown=false,existing=0,language="auto",initialModel="" }: Props) {
  const [models, setModels] = useState<ModelInfo[] | null>(null);
  const [model, setModel] = useState(initialModel);
  const [draft, setDraft] = useState<SubtitleCue[]>([]);
  const [revision, setRevision] = useState("");
  const [phase, setPhase] = useState<"idle" | "reading" | "saving">("idle");
  const [progress, setProgress] = useState(0);
  const [error, setError] = useState("");
  const [dub, setDub] = useState(false);
  const stopped = useRef(false);
  const busy = phase !== "idle";
  async function refresh() {
    try {
      const available = (await listModels()).filter(
        (m) => m.id.startsWith("ggml-") && m.downloaded,
      );
      setModels(available);
      setModel(
        (prev) =>
          available.find((m) => m.id === prev)?.id ?? available[0]?.id ?? "",
      );
      setError("");
    } catch (e) {
      setError(String(e));
      setModels([]);
    }
  }
  useEffect(() => {
    void refresh();
  }, []);
  async function recognize() {
    stopped.current = false;
    setPhase("reading");
    setProgress(0);
    setError("");
    let off: (() => void) | undefined;
    try {
      off = await listen<{ percent: number }>("transcribe-progress", (e) =>
        setProgress(e.payload.percent),
      ).catch(() => undefined);
      const version = await invoke<string>("short_revision");
      if (stopped.current) return;
      const { segments } = await invoke<{ segments: Segment[] }>(
        "transcribe_timeline",
        {
          modelId: model,
          language,mixdown,
          replace: existing>0,
          draftRevision: version,
        },
      );
      if (stopped.current) return;
      const tick = (seconds: number) =>
        Math.max(0, Math.min(end, Math.round(seconds * fps)));
      const cues = segments
        .map((s) => ({
          start: tick(s.start_secs),
          end: tick(s.end_secs),
          text: s.text.trim(),
        }))
        .filter((c) => c.text && c.end > c.start);
      if (!cues.length) throw Error("没有检测到对白，可以跳过字幕直接导出。");
      setRevision(version);
      setDraft(cues);
    } catch (e) {
      if (!stopped.current) setError(String(e));
    } finally {
      off?.();
      setPhase("idle");
    }
  }
  const cues = draft
    .map((c) => ({ ...c, text: c.text.trim() }))
    .filter((c) => c.text);
  async function save() {
    setError("");
    setPhase("saving");
    try {
      await invoke("apply_story_captions", {revision,cues,mixdown,replace:existing>0});
      done(dub);
    } catch (e) {
      setError(String(e));
      setPhase("idle");
    }
  }
  return (
    <Modal
      open
      title={draft.length ? "校对字幕" : "自动字幕"}
      width={560}
      footer={null}
      closable={!busy}
      onCancel={() => !busy && close()}
    >
      <div className="cut-dialog">
        {draft.length ? (
          <>
            <p>
              {existing>0&&"应用会替换现有 "+existing+" 句字幕，原配音将保留。"}保留 {cues.length} / {draft.length}{" "}
              句。清空文字可跳过该句，确认前不会修改工程。
            </p>
            <div className="dub-lines">
              {draft.map((c, i) => (
                <label className="story-caption-line" key={i}>
                  <span>{(c.start / fps).toFixed(2)} 秒</span>
                  <textarea
                    className="ti"
                    rows={2}
                    aria-label={`第 ${i + 1} 句字幕`}
                    value={c.text}
                    disabled={busy}
                    onChange={(e) =>
                      setDraft(
                        draft.map((row, j) =>
                          j === i ? { ...row, text: e.target.value } : row,
                        ),
                      )
                    }
                  />
                </label>
              ))}
            </div>
            <label className="story-row">
              <input
                type="checkbox"
                checked={dub}
                disabled={busy}
                onChange={(e) => setDub(e.target.checked)}
              />
              应用后试听并制作配音
            </label>
          </>
        ) : (
          <>
            <p>
              {mixdown?"识别完整混音，包含配乐和旁白。":"只识别主画面轨的原声，跳过独立配乐轨。"}Whisper 在本机运行，无需 API
              Key。
            </p>
            {models?.length ? (
              <label className="story-row">
                识别模型
                <select
                  className="ti"
                  disabled={busy}
                  value={model}
                  onChange={(e) => setModel(e.target.value)}
                >
                  {models.map((m) => (
                    <option key={m.id} value={m.id}>
                      {m.name}
                    </option>
                  ))}
                </select>
              </label>
            ) : (
              <p>
                {models
                  ? "请在 AI 能力中心下载自动字幕模型。"
                  : "正在检查本机模型…"}
              </p>
            )}
            {phase === "reading" ? (
              <p role="status">正在识别原声 · {progress}%</p>
            ) : (
              <ModelCenter refresh={refresh} />
            )}
          </>
        )}
        {error && <p role="alert">{error}</p>}
        <div className="story-caption-actions">
          {phase === "reading" ? (
            <button
              className="btn"
              onClick={() => {
                stopped.current = true;
                void invoke("transcribe_cancel").catch(() => {});
                close();
              }}
            >
              停止识别
            </button>
          ) : (
            <>
              <button className="btn" disabled={busy} onClick={close}>
                取消
              </button>
              {draft.length ? (
                <button
                  className="btn primary"
                  disabled={busy || !cues.length}
                  onClick={save}
                >
                  {dub ? "应用并继续配音" : existing?"替换字幕":"应用字幕"}
                </button>
              ) : (
                <button
                  className="btn primary"
                  disabled={busy || !model}
                  onClick={recognize}
                >
                  {mixdown?"识别混音":"识别原声"}
                </button>
              )}
            </>
          )}
        </div>
      </div>
    </Modal>
  );
}
