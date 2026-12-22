import { useEffect, useLayoutEffect, useRef, useState, type ComponentType, type RefObject } from "react";
import {
  FolderOpen, MusicNotes, TextT, Subtitles, Star, Sticker, X, Plus,
  SlidersHorizontal, Crop, CornersIn, CornersOut, PushPin, PushPinSlash, ArrowLeft, Sparkle,
} from "@phosphor-icons/react";
import { usePanel } from "./PanelContext";
import { mainShots } from "./story";
import { VisualDraftProvider } from "./VisualAdjustments";
import { studioDefaults, studioWidths, type StudioLayout, type StudioSize } from "./studioLayout";

const sections = [
  ["media", "素材", FolderOpen],
  ["music", "音乐", MusicNotes],
  ["text", "文字", TextT],
  ["subtitles", "字幕", Subtitles],
  ["packs", "特效", Star],
  ["sticker", "贴纸", Sticker],
] as const;

export const workspaceTitles: Record<string, string> = {
  media: "项目素材", music: "音乐", text: "文字", subtitles: "字幕",
  packs: "特效与素材包", assistant: "AI 剪辑", sticker: "贴纸",
  markers: "标记", scopes: "示波器", inspector: "片段调整",
};

export function StudioTools() {
  const { side, reveal, doc, selected, frameShot, studioLayout } = usePanel();
  const clip = selected.length === 1 ? selected[0] : null;
  const crop = clip && mainShots(doc).some((item) => item.id === clip);
  return (
    <nav className="studio-tools" aria-label="编辑工具" hidden={side === "assistant" && !crop}>
      {(!side || side === "inspector") && (
        <button className="btn add-media" onClick={() => reveal("media")}><Plus />添加素材</button>
      )}
      {side !== "inspector" && side !== "assistant" && !studioLayout.pinned && (
        <button className="btn" onClick={() => reveal("inspector")}><SlidersHorizontal />调整</button>
      )}
      {crop && <button className="btn" onClick={() => frameShot(clip)}><Crop />裁剪</button>}
    </nav>
  );
}

export function ExpandPreview() {
  const { expanded, setExpanded } = usePanel();
  const Icon = expanded ? CornersIn : CornersOut;
  const label = expanded ? "退出大画面" : "放大预览";
  return (
    <button className="btn icon" title={label} aria-label={label} aria-pressed={expanded}
      onClick={() => setExpanded(!expanded)}><Icon /></button>
  );
}

type DividerProps = {
  root: RefObject<HTMLDivElement>;
  field: StudioSize;
  value: number;
  min: number;
  max: number;
  label: string;
  setSize: (field: StudioSize, value: number) => void;
};
function Divider({ root, field, value, min, max, label, setSize }: DividerProps) {
  const horizontal = field === "timeline";
  const reversed = horizontal || field === "inspector" || field === "assistant";
  const start = useRef<{ at: number; size: number } | null>(null);
  const change = (next: number) => setSize(field, Math.max(min, Math.min(max, Math.round(next))));
  const reset = () => setSize(field, studioDefaults[field]);
  return (
    <div className="studio-divider" data-field={field} role="separator" aria-label={label} tabIndex={0}
      aria-orientation={horizontal ? "horizontal" : "vertical"} aria-valuenow={value}
      aria-valuemin={min} aria-valuemax={max} aria-valuetext={value + "%"}
      title={label + " · 拖动或按方向键调整，双击复位"}
      onDoubleClick={reset}
      onPointerDown={e => {
        if (e.button !== 0) return;
        start.current = { at: horizontal ? e.clientY : e.clientX, size: value };
        e.currentTarget.setPointerCapture(e.pointerId);
      }}
      onLostPointerCapture={() => { start.current = null; }}
      onPointerMove={e => {
        if (!start.current || !e.currentTarget.hasPointerCapture(e.pointerId)) return;
        const el = root.current!;
        const delta = (horizontal ? e.clientY : e.clientX) - start.current.at;
        change(start.current.size + (reversed ? -1 : 1) * 100 * delta / (horizontal ? el.clientHeight : el.clientWidth));
      }}
      onKeyDown={e => {
        const keys = horizontal ? ["ArrowUp", "ArrowDown"] : ["ArrowLeft", "ArrowRight"];
        if (e.key === "Home") reset();
        else if (keys.includes(e.key)) change(value + (keys[0] === e.key ? -2 : 2) * (reversed ? -1 : 1));
        else return;
        e.preventDefault();
        e.stopPropagation();
      }}
    />
  );
}

export default function StudioWorkspace({ panels }: { panels: Record<string, ComponentType> }) {
  const { side, reveal, expanded, setExpanded, projectEpoch, assetPreview, clearAssetPreview, selected,
    studioLayout, updateStudio, toggleAssistant, pinInspector } = usePanel();
  const prefs: StudioLayout = studioLayout;
  const { preview: Preview, timeline: Timeline, media: Media, inspector: Inspector, assistant: Assistant } = panels;
  const other = side && !["media", "music", "inspector", "assistant"].includes(side) ? side : null;
  const [visited, setVisited] = useState<string[]>([]);
  const root = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(window.innerWidth);
  const ai = side === "assistant" && !expanded;
  const tools = !!side && !ai && !expanded;
  const inspect = !expanded && !ai && (prefs.pinned || side === "inspector");
  const dims = studioWidths(width, prefs, tools);
  const setSize = (field: StudioSize, value: number) => updateStudio({ [field]: value });
  useLayoutEffect(() => {
    const el = root.current!;
    const observer = new ResizeObserver(([entry]) => {
      if (entry.contentRect.width > 0) setWidth(entry.contentRect.width);
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, []);
  useEffect(() => {
    if (other || ai) {
      const id = other || "assistant";
      setVisited(list => list.includes(id) ? list : [...list, id]);
    }
  }, [other, ai]);
  useEffect(() => {
    const escape = (event: KeyboardEvent) => {
      if (
        event.key !== "Escape" || event.defaultPrevented || event.isComposing ||
        (event.target as HTMLElement)?.closest("input,textarea,select,[contenteditable=true]") ||
        [...document.querySelectorAll("[role=dialog],.ant-popover,.ant-dropdown")].some(el => el.getClientRects().length > 0)
      ) return;
      if (expanded) setExpanded(false);
      else if (assetPreview) clearAssetPreview();
    };
    window.addEventListener("keydown", escape);
    return () => window.removeEventListener("keydown", escape);
  }, [expanded, assetPreview, clearAssetPreview, setExpanded]);

  const pinLabel = prefs.pinned ? "取消固定属性" : "固定属性到右侧";
  const Pin = prefs.pinned ? PushPinSlash : PushPin;
  const leftCols = tools ? dims.library.px + "px 10px" : "0px 0px";
  const rightCols = inspect && prefs.pinned ? "10px " + dims.inspector.px + "px" : "0px 0px";
  return (
    <div ref={root} className="studio" data-expanded={expanded} data-assistant={ai} data-pinned={prefs.pinned}
      style={{
        gridTemplateColumns: ai ? "minmax(0,1fr) 10px " + dims.assistant.px + "px" : "minmax(0,1fr)",
        gridTemplateRows: expanded ? "1fr" : "minmax(0,1fr) 10px clamp(194px, " + prefs.timeline + "%, calc(100% - 254px))",
      }}>
      <VisualDraftProvider>
        <div className="studio-stage" style={{ gridTemplateColumns: leftCols + " minmax(0,1fr) " + rightCols }}>
          <nav className="studio-rail" aria-label="工具分类" hidden={!tools}>
            {sections.map(([id, label, Icon]) => (
              <button key={id} className="btn" aria-pressed={side === id} onClick={() => reveal(id)}>
                <Icon />{label}
              </button>
            ))}
          </nav>
          <div className="studio-side studio-left" hidden={!tools || side === "inspector"}>
            {other && (
              <div className="studio-heading">
                <h2>{workspaceTitles[other]}</h2>
                <button className="btn icon" aria-label="收起工具栏" title="收起工具栏" onClick={() => reveal("")}><X /></button>
              </div>
            )}
            <div className="studio-content" hidden={!!other}>
              <Media key={projectEpoch} />
            </div>
            {[...new Set(other ? [...visited, other] : visited)].map((id) => {
              const Panel = panels[id];
              return id !== "assistant" && Panel && (
                <div key={id} className="studio-content" hidden={id !== other}><Panel /></div>
              );
            })}
          </div>
          {tools && <Divider root={root} {...dims.library} label="左侧工具宽度" setSize={setSize} />}
          <div className="studio-preview"><Preview /></div>
          {inspect && prefs.pinned && <Divider root={root} {...dims.inspector} label="右侧属性宽度" setSize={setSize} />}
          <div className="studio-side studio-right" hidden={!inspect}>
            <div className="studio-heading">
              {!prefs.pinned && <button className="btn icon" aria-label="返回素材库" title="返回素材库" onClick={() => reveal("media")}><ArrowLeft /></button>}
              <h2>{selected.length ? "片段调整" : "工程信息"}</h2>
              <button className="btn icon" title={pinLabel} aria-label={pinLabel} aria-pressed={prefs.pinned}
                onClick={() => pinInspector(!prefs.pinned)}><Pin /></button>
              <button className="btn icon" aria-label="收起属性" title="收起属性"
                onClick={() => prefs.pinned ? pinInspector(false, true) : reveal("")}><X /></button>
            </div>
            <div className="studio-content"><Inspector /></div>
          </div>
        </div>
      </VisualDraftProvider>
      {!expanded && <Divider root={root} label="时间轴面板高度" field="timeline"
        value={prefs.timeline} min={25} max={60} setSize={setSize} />}
      <div className="studio-track" hidden={expanded}><Timeline /></div>
      {ai && <Divider root={root} {...dims.assistant} label="AI 剪辑宽度" setSize={setSize} />}
      <div className="studio-side studio-assistant" hidden={!ai}>
        <div className="studio-heading">
          <h2><Sparkle />AI 剪辑</h2>
          <button className="btn" onClick={() => reveal("media")}><FolderOpen />素材</button>
          <button className="btn" onClick={() => reveal("subtitles")}><Subtitles />字幕</button>
          <button className="btn" onClick={() => reveal("inspector")}><SlidersHorizontal />调整</button>
          <button className="btn icon" aria-label="关闭 AI 剪辑" title="关闭 AI 剪辑" onClick={toggleAssistant}><X /></button>
        </div>
        <div className="studio-content">{(ai || visited.includes("assistant")) && <Assistant />}</div>
      </div>
    </div>
  );
}
