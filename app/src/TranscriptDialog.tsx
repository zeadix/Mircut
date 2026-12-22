import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { Modal } from "antd";
import { DraftPlayer } from "./ShortCutDialog";
import type { Document, SubtitleCue } from "./types";

type Props = {
  doc: Document;
  cues: SubtitleCue[];
  fps: number;
  close: () => void;
  done: () => void;
};
export default function TranscriptDialog({ doc, cues, fps, close, done }: Props) {
  const [source] = useState(cues);
  const [selected, setSelected] = useState(new Set<string>());
  const [version, setVersion] = useState("");
  const [draft, setDraft] = useState<Document | null>(null);
  const [error, setError] = useState("");
  const [working, setWorking] = useState(false);
  useEffect(() => {
    let alive = true;
    invoke<string>("short_revision")
      .then((v) => {
        if (alive) setVersion(v);
      })
      .catch((e) => setError(String(e)));
    return () => {
      alive = false;
    };
  }, []);
  const pad = Math.round(0.15 * fps);
  const items = source.flatMap((cue, i) => {
    const entries = [
      {
        id: "line" + i,
        start: cue.start,
        end: cue.end,
        index: i,
        text: cue.text,
        gap: false,
      },
    ];
    if (i && cue.start - source[i - 1].end >= Math.round(0.8 * fps))
      entries.unshift({
        id: "gap" + i,
        start: source[i - 1].end + pad,
        end: cue.start - pad,
        index: i,
        text: "字幕间隔",
        gap: true,
      });
    return entries;
  });
  const marked = items.filter((c) => selected.has(c.id));
  const first = marked[0]?.start ?? Infinity;
  const affected = new Set(doc.clips.filter(c => c.start + c.duration > first).map(c => c.track_id));
  const tracks = doc.tracks.filter(t => affected.has(t.id)).map(t => t.name + (t.locked ? "（已锁定）" : ""));
  const markers = doc.markers?.filter(m => m.t >= first).length ?? 0;
  let removed = 0;
  const cuts = marked
    .map((c) => {
      const tick = c.start - removed;
      removed += c.end - c.start;
      return { tick, aligned: false };
    })
    .filter((c, i, a) => !i || c.tick !== a[i - 1].tick);
  const total =
    draft?.clips.reduce((n, c) => Math.max(n, c.start + c.duration), 0) ?? 0;
  const stale = JSON.stringify(cues) !== JSON.stringify(source);
  async function run() {
    setWorking(true);
    setError("");
    try {
      const result = await invoke<Document | null>("cut_transcript", {
        revision: version,
        expected: source,
        lines: marked.filter((c) => !c.gap).map((c) => c.index),
        gaps: marked.filter((c) => c.gap).map((c) => c.index),
        preview: !draft,
      });
      if (result) setDraft(result);
      else done();
    } catch (e) {
      setError(String(e));
    } finally {
      setWorking(false);
    }
  }
  return (
    <Modal
      title={draft ? "试看剪辑结果" : "按字幕剪辑"}
      open
      width={600}
      footer={null}
      onCancel={() => {
        if (!working) {
          if (draft) setDraft(null);
          else close();
        }
      }}
    >
      <div className="cut-dialog">
        {marked.length > 0 && (
          <p role="status" aria-label="影响范围">
            本次影响 {tracks.length} 条轨道　{tracks.join("、")}
            {markers > 0 && `，另有 ${markers} 个标记将移除或前移`}
          </p>
        )}
        {draft ? (
          <DraftPlayer
            doc={draft}
            fps={fps}
            total={total}
            cuts={cuts}
            transcript
          />
        ) : (
          <>
            <p>
              勾选要剪掉的句子或间隔。所有轨道会同步剪掉这段时间，后续字幕和标记一起前移。请留意配乐和环境声。
            </p>
            <div className="transcript-list">
              {items.map((c) => (
                <label key={c.id} className={c.gap ? "speech-gap" : ""}>
                  <input
                    disabled={working}
                    type="checkbox"
                    checked={selected.has(c.id)}
                    onChange={() => {
                      const next = new Set(selected);
                      if (!next.delete(c.id)) next.add(c.id);
                      setSelected(next);
                      setError("");
                    }}
                  />
                  <time>
                    {(c.start / fps).toFixed(2)} – {(c.end / fps).toFixed(2)}
                  </time>
                  <span>
                    {c.gap
                      ? `字幕间隔 · 可缩短 ${((c.end - c.start) / fps).toFixed(2)} 秒`
                      : c.text}
                  </span>
                </label>
              ))}
            </div>
            {items.some((c) => c.gap) && (
              <p>
                列出至少 0.8 秒的字幕间隔，前后各留约 0.15
                秒。间隔内可能仍有声音。
              </p>
            )}
          </>
        )}
        {(stale || error) && (
          <p role="alert">{stale ? "字幕已更改，请重新打开" : error}</p>
        )}
        <div className="story-row">
          <span role="status">
            剪掉 {marked.length} 段 · 共 {(removed / fps).toFixed(2)} 秒
          </span>
          <button
            className="btn"
            disabled={working}
            onClick={() => (draft ? setDraft(null) : close())}
          >
            {draft ? "返回调整" : "取消"}
          </button>
          <button
            className="btn primary"
            disabled={!version || stale || working || !marked.length}
            onClick={run}
          >
            {draft ? "应用剪辑" : "试看剪辑"}
          </button>
        </div>
      </div>
    </Modal>
  );
}
