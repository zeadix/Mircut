import { useEffect, useState, useRef, type ReactNode } from "react";
import { Modal } from "antd";
import { invoke } from "@tauri-apps/api/core";
import { PanelContext, usePanel } from "./PanelContext";
import type { Document } from "./types";
import { suggestAnchor, type Sample } from "./roughCut";

import { tracker, type Batch, type Point } from "./faceTracking";
import { DraftPlayer } from "./ShortCutDialog";

type Props = { children: ReactNode; clipId: string; close: () => void };
export default function FramingDialog({ children, clipId, close }: Props) {
  const ctx = usePanel();
  const doc: Document = ctx.doc;
  const [source] = useState(doc);
  const clip = source.clips.find((c) => c.id === clipId)!;
  const asset = source.assets.find((a) => a.id === clip.asset.asset_id);
  const ratio = (asset?.width || 1) / (asset?.height || 1);
  const target = (source.width || 1920) / (source.height || 1080);
  const horizontal = ratio > target;
  const visible = Math.min(ratio / target, target / ratio);
  const [anchor, setAnchor] = useState<number | null>(
    clip.fx?.fill_anchor ?? null,
  );
  const [revision, setRevision] = useState("");
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  const [thinking, setThinking] = useState(false);
  const [note, setNote] = useState("");
  const [path, setPath] = useState<Point[]>(
    clip.fx?.rect ? [] : (clip.fx?.follow_path ?? []),
  );
  const [changed, setChanged] = useState(false);
  const [choice, setChoice] = useState<{ batch: Batch; chunk: number } | null>(
    null,
  );
  const [scanning, setScanning] = useState(false);
  const token = useRef(0);
  const busy = scanning || !!choice || thinking || saving;
  function fixed(value: number | null) {
    setAnchor(value);
    setPath([]);
    setNote("");
    setChanged(true);
  }
  function cancelScan() {
    token.current++;
    setScanning(false);
    setChoice(null);
    setNote("");
  }
  async function scan(person?: number) {
    const id = ++token.current;
    setScanning(true);
    setChoice(null);
    setError("");
    let track: ReturnType<typeof tracker> | undefined;
    try {
      for (let chunk = choice?.chunk ?? 0; ; chunk++) {
        setNote(
          (track ? "正在跟随" : "正在查找正脸") +
            " · 已分析 " +
            Math.floor(
              ((chunk * 5 * ctx.tps) / (clip.duration * clip.speed)) * 100,
            ) +
            "%",
        );
        const batch: Batch =
          choice?.chunk === chunk
            ? choice.batch
            : await invoke<Batch>("face_samples", {
                clipId,
                revision,
                chunk,
                thumbnails: !track,
              });
        if (id !== token.current) return;
        for (const [i, boxes] of batch.frames.entries()) {
          const t = batch.start + i / 4;
          if (!track && boxes.length) {
            if (person === undefined) {
              setChoice({ batch, chunk });
              setNote("请选择要跟随的人物，缩略图按从左到右排列。");
              return;
            }
            track = tracker(boxes[person], t);
          } else track?.add(t, boxes);
          if (track?.stopped) break;
        }
        if (!batch.more || track?.stopped) break;
      }
      const result = track?.finish();
      if (!result?.path.length) {
        setNote(
          track
            ? "跟随时间太短，请选择正脸更清晰的镜头。"
            : "没有检测到正脸，已保留当前构图。",
        );
        return;
      }
      setPath(result.path);
      setChanged(true);
      setAnchor(0.5);
      setNote(
        result.lost
          ? "从第 " +
              ((result.until - clip.asset.source_in) / clip.speed).toFixed(1) +
              " 秒起无法可靠跟随，后续保持固定。请先试看。"
          : "播放或拖动进度条，检查人物是否始终在画面中。",
      );
    } catch (e) {
      if (id === token.current) setNote(String(e));
    } finally {
      if (id === token.current) setScanning(false);
    }
  }
  const stale =
    source !== doc && JSON.stringify(source) !== JSON.stringify(doc);
  useEffect(() => {
    let alive = true;
    invoke<string>("short_revision")
      .then((r) => {
        if (alive) setRevision(r);
      })
      .catch((e) => {
        if (alive) setError(String(e));
      });
    return () => {
      alive = false;
      token.current++;
    };
  }, []);
  const preview = {
    ...source,
    clips: source.clips.map((c) =>
      changed && c === clip
        ? {
            ...clip,
            fx: {
              ...clip.fx!,
              rect: undefined,
              follow_path: path,
              fill_anchor: anchor ?? undefined,
            },
          }
        : c,
    ),
  };
  async function recommend() {
    setThinking(true);
    try {
      const samples = await invoke<Sample[]>("sample_shot", { clipId });
      const pos = suggestAnchor(samples, horizontal, visible);
      fixed(pos);
      setNote("已按取样画面中的细节分布推荐固定位置，可拖动微调。");
    } catch {
      setNote("无法分析画面，请手动选择位置。");
    } finally {
      setThinking(false);
    }
  }
  async function save() {
    setSaving(true);
    try {
      await invoke("frame_shot", {
        clipId,
        revision,
        anchor,
        followPath: path,
      });
      await ctx.refresh();
      ctx.setStatus("已更新当前镜头构图，可撤销");
      close();
    } catch (e) {
      setError(String(e));
      setSaving(false);
    }
  }
  return (
    <Modal
      title="调整当前镜头构图"
      open
      width={620}
      footer={null}
      onCancel={() => {
        if (!saving) close();
      }}
    >
      <div className="cut-dialog">
        {path.length ? (
          <DraftPlayer
            framing
            doc={{
              ...preview,
              clips: [
                { ...preview.clips.find((c) => c.id === clipId)!, start: 0 },
              ],
              transitions: [],
              text_overlays: [],
              image_overlays: [],
              subtitles: undefined,
            }}
            total={clip.duration}
            fps={ctx.tps}
          />
        ) : (
          <div className="framing-player">
            <PanelContext.Provider
              value={{ ...ctx, doc: preview, playing: false }}
            >
              {children}
            </PanelContext.Provider>
          </div>
        )}
        <div className="story-row">
          <button
            className="btn"
            disabled={busy}
            aria-pressed={anchor === null}
            onClick={() => {
              fixed(null);
              setNote("");
            }}
          >
            完整显示
          </button>
          <button
            className="btn"
            disabled={busy}
            aria-pressed={!path.length && anchor === 0.5}
            onClick={() => {
              fixed(0.5);
              setNote("");
            }}
          >
            居中裁满
          </button>
          <span />
          <button
            className="btn"
            disabled={busy || visible >= 1}
            onClick={recommend}
          >
            {thinking ? "正在取样…" : "推荐构图"}
          </button>
          {visible < 1 &&
            asset?.has_video &&
            clip.speed > 0 &&
            !clip.fx?.speed?.keyframes?.length && (
              <button
                className="btn"
                disabled={busy || stale || !revision}
                aria-pressed={!!path.length}
                onClick={() => scan()}
              >
                人物跟随
              </button>
            )}
        </div>
        {choice && (
          <div className="face-options" role="group" aria-label="选择人物">
            {choice.batch.thumbs.map((src, i) => (
              <button key={i} className="btn" onClick={() => scan(i)}>
                {src && <img alt="" src={"data:image/jpeg;base64," + src} />}
                人物 {i + 1}
              </button>
            ))}
          </div>
        )}
        {(scanning || choice) && (
          <button className="btn" onClick={cancelScan}>
            停止分析
          </button>
        )}
        {!path.length && anchor !== null && visible < 1 && (
          <label className="story-row">
            {horizontal ? "左" : "上"}
            <input
              type="range"
              min={0}
              max={100}
              value={Math.round(anchor * 100)}
              aria-label="裁切位置"
              disabled={busy}
              onChange={(e) => fixed(Number(e.target.value) / 100)}
            />
            {horizontal ? "右" : "下"}
          </label>
        )}
        <p aria-live="polite">
          {note ||
            (path.length
              ? "人物跟随已开启，可播放检查。"
              : "仅调整当前镜头，原素材保持不变。")}
          {clip.fx?.rect ? "应用会替换该镜头已有的尺寸和位置。" : ""}
        </p>
        {(stale || error) && (
          <p role="alert">{stale ? "工程已变化，请重新调整" : error}</p>
        )}
        <div className="story-row">
          <span>
            {source.width} × {source.height}
          </span>
          <button className="btn" disabled={saving} onClick={close}>
            取消
          </button>
          <button
            className="btn primary"
            disabled={busy || !changed || stale || !revision}
            onClick={save}
          >
            应用构图
          </button>
        </div>
      </div>
    </Modal>
  );
}
