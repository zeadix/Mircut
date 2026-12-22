import { createContext, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ArrowCounterClockwise, Crop, Diamond } from "@phosphor-icons/react";
import { setClipFx } from "./api";
import { valueAt } from "./anim";
import { fitRect, nativeRect } from "./Preview";
import { mainTrack } from "./story";
import { useEditor } from "./store";
import { usePanel } from "./PanelContext";
import type { Document, Clip, ClipFx, ColorGrade, Keyframe } from "./types";

type Draft = { doc: Document; clip: Clip; fx: ClipFx };
const DraftValue = createContext<Draft | null>(null);
const SetDraft = createContext<(next: Draft | null) => void>(() => {});
export function VisualDraftProvider({ children }: { children: ReactNode }) {
  const [draft, setDraft] = useState<Draft | null>(null);
  return (
    <SetDraft.Provider value={setDraft}>
      <DraftValue.Provider value={draft}>{children}</DraftValue.Provider>
    </SetDraft.Provider>
  );
}

// During a drag only the canvas receives the temporary clip. The timeline and
// save/export paths keep reading the last confirmed document.
export function usePreviewDocument(doc: Document) {
  const draft = useContext(DraftValue);
  return useMemo(
    () =>
      draft?.doc === doc
        ? { ...doc, clips: doc.clips.map((c) => (c === draft.clip ? { ...c, fx: draft.fx } : c)) }
        : doc,
    [doc, draft],
  );
}

const fields = [
  { prop: "scale", label: "缩放", unit: "%", min: 5, max: 200, factor: 100 },
  { prop: "rotate", label: "旋转", unit: "°", min: -180, max: 180, factor: 1 },
  { prop: "opacity", label: "不透明度", unit: "%", min: 0, max: 100, factor: 100 },
] as const;
type Prop = (typeof fields)[number]["prop"];
const filters: { name: string; grade: ColorGrade; preview: string }[] = [
  { name: "原图", grade: { brightness: 0, contrast: 1, saturation: 1, temperature: 0 }, preview: "none" },
  {
    name: "晴日",
    grade: { brightness: 0.05, contrast: 1.05, saturation: 1.15, temperature: 0.1 },
    preview: "brightness(1.09) saturate(1.15)",
  },
  {
    name: "胶片",
    grade: { brightness: -0.03, contrast: 1.12, saturation: 0.7, temperature: 0.15 },
    preview: "sepia(.2) saturate(.7) contrast(1.12)",
  },
];

export function VisualAdjustments({
  doc,
  clip,
  fx,
  thumb,
}: {
  doc: Document;
  clip: Clip;
  fx: ClipFx;
  thumb?: string;
}) {
  const { refresh, frameShot, side, expanded } = usePanel();
  const setDraft = useContext(SetDraft);
  const draft = useContext(DraftValue);
  const tick = useEditor((s) => s.playhead);
  const playing = useEditor((s) => s.playing);
  const setStatus = useEditor((s) => s.setStatus);
  const gesture = useRef<Draft | null>(null);
  const [busy, setBusy] = useState(false);
  const locked = doc.tracks.find((t) => t.id === clip.track_id)?.locked;
  const local = Math.min(Math.max(0, tick - clip.start), Math.max(0, clip.duration - 1));
  const asset = doc.assets.find((a) => a.id === clip.asset.asset_id);
  const main = mainTrack(doc)?.id === clip.track_id;
  const base =
    asset?.width && asset.height
      ? (main ? fitRect : nativeRect)(asset.width, asset.height, doc.width || 1920, doc.height || 1080)
      : { x: 0.5, y: 0.5, w: 1, h: 1 };
  const active = draft?.clip === clip && draft.doc === doc ? draft.fx : fx;
  const disabled = !!locked || playing;
  const scaleHelp =
    fx.fill_anchor != null && !fx.rect
      ? "使用调整构图更改填满画幅的镜头"
      : fx.scale?.keyframes.length ||
          (fx.x_offset?.keyframes.length ?? 0) > 1 ||
          (fx.y_offset?.keyframes.length ?? 0) > 1
        ? "已有动画，请在关键帧编辑器调整缩放"
        : "";
  const cancel = () => {
    gesture.current = null;
    setDraft(null);
  };
  useEffect(
    () => () => {
      gesture.current = null;
      setDraft(null);
    },
    [doc, clip, side, expanded, playing, tick, setDraft],
  );

  function read(prop: Prop) {
    const animated = valueAt(active[prop]?.keyframes, local);
    if (prop === "scale") {
      const rect = active.rect ?? base;
      return active.scale?.keyframes.length >= 2 ? animated! : rect.w / base.w;
    }
    return animated ?? (prop === "rotate" ? 0 : 1);
  }

  function update(prop: Prop, value: number, mark = false): ClipFx {
    // 主轨导出使用静态 rect。不要把比例写成画中画动画，也不要改写已有运动。
    if (prop === "scale") {
      const rect = fx.rect ?? base;
      const ratio = (base.w * value) / rect.w;
      return { ...fx, rect: { ...rect, w: base.w * value, h: rect.h * ratio } };
    }
    const frames = fx[prop]?.keyframes ?? [];
    const found = frames.find((k) => k.t === local);
    const keys = frames.filter((k) => k.t !== local);
    if (!(mark && found)) {
      const key: Keyframe = found ? { ...found, value } : { t: local, value, interp: "Smooth" };
      keys.push(key);
      keys.sort((a, b) => a.t - b.t);
    }
    return { ...fx, [prop]: { keyframes: keys } };
  }

  async function commit(next: ClipFx) {
    if (disabled || busy || useEditor.getState().doc !== doc) {
      cancel();
      return;
    }
    setBusy(true);
    try {
      if (!(await setClipFx(clip.id, next))) throw new Error("片段已变化或轨道已锁定");
      await refresh();
    } catch (error) {
      setStatus("画面调整未完成，" + String(error));
    } finally {
      cancel();
      setBusy(false);
    }
  }
  function finish() {
    const next = gesture.current;
    gesture.current = null;
    if (!next) return;
    if (next.doc === doc && next.clip === clip) void commit(next.fx);
    else cancel();
  }

  return (
    <section className="visual-adjustments" aria-label="画面调整">
      {fields.map(({ prop, label, min, max, unit, factor }) => {
        const value = Math.round(read(prop) * factor);
        const marked = fx[prop]?.keyframes.some((k) => k.t === local);
        const framing = prop === "scale" && !!scaleHelp;
        const action = (marked ? "移除" : "添加") + label + "关键帧";
        return (
          <div key={prop} className="visual-row" title={framing ? scaleHelp : undefined}>
            <label htmlFor={"visual-" + prop}>{label}</label>
            <input
              id={"visual-" + prop}
              type="range"
              min={Math.min(min, value)}
              max={Math.max(max, value)}
              value={value}
              style={{ "--fill": ((value - Math.min(min, value)) / (Math.max(max, value) - Math.min(min, value))) * 100 + "%" } as React.CSSProperties}
              aria-valuetext={value + unit}
              disabled={disabled || framing}
              onPointerDown={(e) => e.currentTarget.setPointerCapture(e.pointerId)}
              onChange={(e) => {
                if (busy) return;
                const next = { doc, clip, fx: update(prop, Number(e.currentTarget.value) / factor) };
                gesture.current = next;
                setDraft(next);
              }}
              onPointerUp={finish}
              onPointerCancel={cancel}
              onBlur={finish}
              onKeyDown={(e) => {
                if (e.key === "Escape") {
                  e.stopPropagation();
                  cancel();
                }
              }}
              onKeyUp={(e) => {
                if (e.key !== "Escape" && gesture.current) finish();
              }}
            />
            <output htmlFor={"visual-" + prop}>
              {value}
              {unit}
            </output>
            {prop === "scale" ? (
              <button
                className="btn icon"
                title="恢复原始缩放"
                aria-label="恢复原始缩放"
                disabled={disabled || busy || framing || value === 100}
                onClick={() => void commit(update("scale", 1))}
              >
                <ArrowCounterClockwise />
              </button>
            ) : (
              <button
                className="btn icon"
                aria-label={action}
                title={action}
                aria-pressed={!!marked}
                disabled={disabled || busy || tick < clip.start || tick >= clip.start + clip.duration}
                onClick={() => void commit(update(prop, read(prop), true))}
              >
                <Diamond weight={marked ? "fill" : "regular"} />
              </button>
            )}
          </div>
        );
      })}
      {scaleHelp && <small>{scaleHelp}</small>}
      <h3>滤镜</h3>
      <div className="visual-presets">
        {filters.map(({ name, grade, preview }) => {
          const on = (Object.keys(grade) as (keyof ColorGrade)[]).every(
            (k) => (fx.grade?.[k] ?? filters[0].grade[k]) === grade[k],
          );
          return (
            <button
              key={name}
              className="btn"
              aria-pressed={on}
              disabled={disabled || busy}
              onClick={() => {
                if (!on) void commit({ ...fx, grade });
              }}
            >
              {thumb && <img src={thumb} alt="" style={{ filter: preview }} />}
              {name}
            </button>
          );
        })}
      </div>
      {main && (
        <button className="btn" disabled={disabled || busy} onClick={() => frameShot(clip.id)}>
          <Crop />
          调整构图
        </button>
      )}
      {locked && <p>解锁轨道后可调整画面。</p>}
    </section>
  );
}
