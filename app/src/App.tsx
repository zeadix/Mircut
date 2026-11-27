import { useCallback, useEffect, useMemo, useRef, useState, type ReactElement } from "react";
import { convertFileSrc, invoke } from "@tauri-apps/api/core";
import { open as openDialog, save as saveDialog } from "@tauri-apps/plugin-dialog";
import * as api from "./api";
import type { Document, FxRect } from "./types";
import Timeline from "./Timeline";
import Preview, { fitRect, nativeRect, rectsEq } from "./Preview";
import Scopes from "./Scopes";
import ExportDialog from "./ExportDialog";
import AudioBus from "./AudioBus";
import { FilmSlate, Export, Crosshair, FrameCorners, GearSix, Magnet, ChartLine, Play, Pause, Stop } from "@phosphor-icons/react";
import TimecodeScrub from "./TimecodeScrub";
import {
  Layout,
  Model,
  Actions,
  DockLocation,
  type TabNode,
  type IJsonModel,
  type IJsonTabNode,
  Rect,
} from "flexlayout-react";
import "flexlayout-react/style/dark.css";
import { useEditor } from "./store";
import { loadLayoutPresets, saveLayoutPresets, applyLayoutPresetByName, activeLayoutName } from "./layouts";
import LayoutsModal from "./LayoutsModal";
import { toggleTheme, THEME_NAMES, applyTheme, setGlassEffect, type Theme as ThemeName } from "./theme";
import { t } from "./i18n";
import { useLang } from "./useLang";
import MediaLibrary from "./MediaLibrary";
import RightPanel from "./RightPanel";
import SubtitlePanel from "./SubtitlePanel";
import TextPanel from "./TextPanel";
import StickerPanel from "./StickerPanel";
import PackPanel from "./PackPanel";
import MarkersPanel from "./MarkersPanel";
import SettingsModal, { type SettingsTabKey } from "./components/SettingsModal";
import ResPresetSelect from "./ResPreset";
import PopupSelect from "./PopupSelect";
import ErrorBoundary from "./ErrorBoundary";
import MenuBar, { type MenuItem } from "./MenuBar";
import { ConfigProvider, Button as AntdButton, Tag, Modal as AntdModal, Progress } from "antd";
import zhCN from "antd/locale/zh_CN";
import enUS from "antd/locale/en_US";
import { buildAntdTheme } from "./ui/antdTheme";
import type { UpdateResult } from "./api";
import { APP_VERSION } from "./version";
import { listen } from "@tauri-apps/api/event";
import { useAppSettings, DEFAULT_SHORTCUTS, normalizeCombo, isShortcutCapturing } from "./settings";
import ClickSpark from "./bits/ClickSpark";
import SplitText from "./bits/SplitText";
import AnimatedContent from "./bits/AnimatedContent";
import { PanelContext, usePanel } from "./PanelContext";

/// 时间码显示:mm:ss.ff。
function fmtTimecode(secs: number): string {
  if (!Number.isFinite(secs) || secs < 0) secs = 0;
  const m = Math.floor(secs / 60);
  const s = secs - m * 60;
  return `${String(m).padStart(2, "0")}:${s < 10 ? "0" : ""}${s.toFixed(2)}`;
}

/// 时间码解析:支持 "12.5" / "1:05" / "1:02.5"(逐段 60 进制)。
function parseTimecode(s: string): number {
  const parts = s.trim().split(":").map((p) => parseFloat(p));
  if (parts.length === 0 || parts.some((p) => !Number.isFinite(p))) return NaN;
  return parts.reduce((acc, p) => acc * 60 + p, 0);
}

// ===== 面板注册(模块级:引用稳定,杜绝面板重挂载/整体失效) =====
// 面板经 Portal 挂载,props 闭包会陈旧 —— 状态/回调一律经 PanelContext 读取;
// 这里只做 usePanel() -> 实体组件 props 的转发。
const panelComponents: Record<string, () => ReactElement> = {
  media: () => {
    const c = usePanel();
    return (
      <div style={{ height: "100%", overflow: "hidden" }}>
        <ErrorBoundary label="媒体库">
          <MediaLibrary
            doc={c.doc}
            thumbs={c.thumbs}
            waveforms={c.waveforms}
            onPickFolder={c.onPickFolder}
            onImportFiles={c.onImportFiles}
            onImportFolder={c.onImportFolder}
            onDragKind={c.setDragKind}
            onDragAsset={c.setDragAssetId}
            onAssetPreview={c.setAssetPreview}
            onAddToTimeline={c.addToTimeline}
            onImportPack={c.onImportPack}
            onApplyPackItem={c.onApplyPackItem}
            onRefresh={c.refresh}
            onRemoveAsset={c.onRemoveAsset}
            onDeleteAssetFile={c.onDeleteAssetFile}
            spaceHeld={c.spaceHeld}
          />
        </ErrorBoundary>
      </div>
    );
  },
  preview: () => {
    const c = usePanel();
    /// 合成分辨率:预设下拉(含自定义)。
    const docW = c.doc?.width ?? 1920;
    const docH = c.doc?.height ?? 1080;
    const applyCompSize = useCallback(
      async (w: number, h: number) => {
        if (w === docW && h === docH) return;
        try {
          await import("./api").then((m) => m.setCompSize(w, h));
          await c.refresh();
        } catch {
          /* 后端不可用时忽略 */
        }
      },
      [docW, docH]
    );
    return (
      <div style={{ height: "100%", display: "flex", flexDirection: "column", overflow: "hidden" }}>
        <div
          style={{
            display: "grid",
            gridTemplateColumns: "1fr auto 1fr",
            alignItems: "center",
            gap: 8,
            padding: "4px 8px",
            background: "var(--panel)",
          }}
        >
          {/* 分辨率:最左贴边 */}
          <div style={{ justifySelf: "start" }}>
          <ResPresetSelect width={docW} height={docH} onApply={applyCompSize} />
          </div>
          {/* 居中:倍速 + 播放控制组(三键常显,按状态置灰) */}
          <div style={{ display: "flex", justifyContent: "center", alignItems: "center", gap: 8 }}>
            <PopupSelect
              testId="play-speed"
              title={t("play.speed")}
              value={String(Math.abs(c.playSpeed))}
              onChange={(v) => c.setPlaySpeed(parseFloat(v))}
              options={[0.25, 0.5, 1, 1.5, 2, 4, 8, 16].map((s) => ({ value: String(s), label: `${s}x` }))}
            />
            <div style={{ display: "flex" }}>
              <button
                className="btn"
                style={{ borderRadius: "var(--radius-ctl) 0 0 var(--radius-ctl)" }}
                disabled={c.playing}
                onClick={() => c.setPlaying(true)}
                title="播放(空格)"
              >
                <Play size={14} weight="fill" />
              </button>
              <button
                className="btn"
                style={{ borderRadius: 0, borderLeft: "none", borderRight: "none" }}
                disabled={!c.playing}
                onClick={() => {
                  c.setPlayhead(c.playheadRef.current);
                  c.setPlaying(false);
                }}
                title="暂停(停留当前帧,空格)"
              >
                <Pause size={14} weight="fill" />
              </button>
              <button
                className="btn"
                style={{ borderRadius: "0 var(--radius-ctl) var(--radius-ctl) 0" }}
                disabled={!c.playing}
                onClick={() => {
                  c.setPlaying(false);
                  c.playheadRef.current = 0;
                  c.setPlayhead(0);
                }}
                title="停止(回到第一帧)"
              >
                <Stop size={14} weight="fill" />
              </button>
              <TimecodeScrub
                playhead={useEditor((st) => st.playhead)}
                tps={c.tps}
                fps={c.fps}
                onSeek={(t) => {
                  c.playheadRef.current = t;
                  c.setPlayhead(t);
                }}
                fmtTimecode={c.fmtTimecode}
                parseTimecode={c.parseTimecode}
              />
            </div>
          </div>
          {/* 画布工具组 + 引擎:最右贴边 */}
          <div style={{ justifySelf: "end", display: "flex", alignItems: "center", gap: 8 }}>
            <div className="seg-group" role="group" aria-label="预览画布工具">
              <button
                className={`seg-btn${c.autoSelect ? " on" : ""}`}
                title={c.autoSelect ? "自动选取开:点击画面中任意视频框直接选中" : "自动选取关"}
                onClick={() => c.setAutoSelect(!c.autoSelect)}
              >
                <Crosshair size={13} weight={c.autoSelect ? "fill" : "regular"} />
              </button>
              <button
                className={`seg-btn${c.editMode ? " on" : ""}`}
                title={c.editMode ? "变换开:选中层显示调整框(拖拽移动/缩放/旋转)" : "变换关"}
                onClick={() => c.setEditMode(!c.editMode)}
              >
                <FrameCorners size={13} weight={c.editMode ? "fill" : "regular"} />
              </button>
              <button
                className={`seg-btn${c.snapOn ? " on" : ""}`}
                title={c.snapOn ? "磁吸开(拖拽吸附到边界/其他层)" : "磁吸关"}
                onClick={() => c.setSnapOn(!c.snapOn)}
              >
                <Magnet size={13} weight={c.snapOn ? "fill" : "regular"} />
              </button>
              <button
                className={`seg-btn${c.progressMode !== "hide" ? " on" : ""}`}
                title={`进度条:${c.progressMode === "show" ? "常显" : c.progressMode === "hide" ? "隐藏" : "自动"}(点击切换)`}
                onClick={() => c.setProgressMode(c.progressMode === "show" ? "hide" : c.progressMode === "hide" ? "auto" : "show")}
              >
                <ChartLine size={13} weight={c.progressMode !== "hide" ? "fill" : "light"} />
              </button>
            </div>
            <PopupSelect
              testId="play-engine"
              value={c.renderMode}
              onChange={(v) => c.onSwitchRenderMode(v as "proxy" | "realtime")}
              title={t("play.engine")}
              options={[
                { value: "proxy", label: t("play.proxy") },
                { value: "realtime", label: t("play.realtime") },
              ]}
            />
          </div>
        </div>
        <div style={{ flex: 1, minHeight: 0 }}>
          <Preview
            variant="canvas"
            spaceHeld={c.spaceHeld}
            playheadTicks={useEditor((st) => st.playhead)}
            playheadRef={c.playheadRef}
            fps={c.fps}
            playing={c.playing}
            renderMode={c.renderMode}
            assetPreview={c.assetPreview}
            onAssetPreviewDone={c.clearAssetPreview}
            doc={c.doc}
            selectedClipIds={c.selected}
            onSetRect={c.onSetRect}
            onStickerMove={c.onStickerMove}
            onSelectClip={c.onSelectClipPlain}
            onEditTextClip={(id) => c.beginTextEdit(id)}
            onSetRotate={c.onSetRotate}
            autoSelect={c.autoSelect}
            editMode={c.editMode}
            snapOn={c.snapOn}
            onToggleAutoSelect={() => c.setAutoSelect(!c.autoSelect)}
            onToggleEditMode={() => c.setEditMode(!c.editMode)}
            onToggleSnap={() => c.setSnapOn(!c.snapOn)}
            onSeek={(t) => {
              c.playheadRef.current = t;
              c.setPlayhead(t);
            }}
          />
        </div>
      </div>
    );
  },
  scopes: () => {
    const c = usePanel();
    return (
      <div data-panel="scopes" style={{ height: "100%", overflowY: "auto" }}>
        <ErrorBoundary label="示波器面板">
          <Scopes playheadTicks={useEditor((st) => st.playhead)} playing={c.playing} />
        </ErrorBoundary>
      </div>
    );
  },
  markers: () => {
    const c = usePanel();
    return (
      <div data-panel="markers" style={{ height: "100%", overflow: "hidden" }}>
        <ErrorBoundary label="标记面板">
          <MarkersPanel
            markers={c.doc?.markers ?? []}
            tps={c.tps}
            onSeek={c.setPlayhead}
            onSetMarker={c.onSetMarker}
            onRemoveMarker={c.onRemoveMarker}
          />
        </ErrorBoundary>
      </div>
    );
  },
  player: () => {
    const c = usePanel();
    return (
      <div data-panel="player" style={{ height: "100%", overflow: "hidden" }}>
        <ErrorBoundary label="预览面板">
          <Preview
            variant="player"
            spaceHeld={c.spaceHeld}
            playheadTicks={useEditor((st) => st.playhead)}
            playheadRef={c.playheadRef}
            fps={c.fps}
            playing={c.playing}
            renderMode={c.renderMode}
            assetPreview={null}
            onAssetPreviewDone={() => {}}
            doc={c.doc}
            selectedClipIds={[]}
            onSeek={(t) => {
              c.playheadRef.current = t;
              c.setPlayhead(t);
            }}
          />
        </ErrorBoundary>
      </div>
    );
  },
  timeline: () => {
    const c = usePanel();
    return (
      <div style={{ height: "100%", display: "flex", flexDirection: "column", overflow: "hidden" }}>
        <ErrorBoundary label="时间轴">
          <Timeline
            doc={c.doc}
            playheadTicks={useEditor((st) => st.playhead)}
            playing={c.playing}
            livePlayheadRef={c.playheadRef}
            onSeek={c.setPlayhead}
            onClipClick={c.onClipClick}
            onSelectMany={c.selectMany}
            onClipAction={c.onClipAction}
            onSetVolumeKeyframe={c.onSetVolumeKeyframe}
            spaceHeld={c.spaceHeld}
            markSpacePan={c.markSpacePan}
            curveEditIds={c.curveEditIds}
            onOpenMarkersPanel={c.openMarkersPanel}
            onSetAudioFade={c.onSetAudioFade}
            onRollEdit={c.onRollEdit}
            onRemoveMarker={c.onRemoveMarker}
            onSetMarker={c.onSetMarker}
            onMoveClips={c.onMoveClips}
            onDropPackItem={c.onDropPackItem}
            selectedClipIds={c.selected}
            onClipMove={c.onClipMove}
            onClipTrim={c.onClipTrim}
            onToggleTrack={c.onToggleTrack}
            onToggleTrackMedia={c.onToggleTrackMedia}
            onToggleLaneView={c.onToggleLaneView}
            waveforms={c.waveforms}
            thumbs={c.thumbs}
            alignEdges={c.alignEdges}
            onDropAsset={c.onDropAsset}
            dragKind={c.dragKind}
            dragAssetId={c.dragAssetId}
            onReorderTrack={c.onReorderTrack}
            onClipRangeSet={c.onClipRangeSet}
            onRenameTrack={c.onRenameTrack}
            onRemoveTrack={c.onRemoveTrack}
            onDuplicateClip={c.onDuplicateClip}
            onEditTextClip={(id) => c.beginTextEdit(id)}
          />
        </ErrorBoundary>
      </div>
    );
  },
  inspector: () => {
    const c = usePanel();
    return (
      <div style={{ height: "100%", overflow: "hidden" }}>
        <ErrorBoundary label="属性面板">
          <RightPanel
            doc={c.doc}
            selectedClipIds={c.selected}
            curveEditIds={c.curveEditIds}
            onCurveEditEnter={c.enterCurveEdit}
            onCurveEditDone={c.exitCurveEdit}
            playhead={useEditor((st) => st.playhead)}
            fps={c.fps}
            onRefresh={c.refresh}
            onBatchRemove={c.onBatchRemove}
            onBatchAudio={c.onBatchAudio}
            editingTextClipId={c.editingTextClipId}
            onEndTextEdit={() => c.beginTextEdit(null)}
          />
        </ErrorBoundary>
      </div>
    );
  },
  /// 项目级工作面板(窗口菜单开关;默认不在布局中)
  subtitles: () => {
    const c = usePanel();
    return (
      <div data-panel="subtitle" style={{ height: "100%", overflowY: "auto" }}>
        <ErrorBoundary label="字幕面板">
          <SubtitlePanel
            assetPaths={(c.doc?.assets ?? []).map((a: { path: string }) => a.path)}
            fps={c.fps}
            onRefresh={c.refresh}
          />
        </ErrorBoundary>
      </div>
    );
  },
  text: () => {
    const c = usePanel();
    return (
      <div data-panel="text" style={{ height: "100%", overflowY: "auto" }}>
        <ErrorBoundary label="文字面板">
          <TextPanel
            doc={c.doc}
            playheadTicks={useEditor((st) => st.playhead)}
            onSeek={c.setPlayhead}
            onRefresh={c.refresh}
          />
        </ErrorBoundary>
      </div>
    );
  },
  sticker: () => {
    const c = usePanel();
    return (
      <div data-panel="sticker" style={{ height: "100%", overflowY: "auto" }}>
        <ErrorBoundary label="贴纸面板">
          <StickerPanel doc={c.doc} onAddToTimeline={c.addToTimeline} onRefresh={c.refresh} />
        </ErrorBoundary>
      </div>
    );
  },
  packs: () => {
    const c = usePanel();
    return (
      <div data-panel="packs" style={{ height: "100%", overflowY: "auto" }}>
        <ErrorBoundary label="素材包面板">
          <PackPanel doc={c.doc} playheadTicks={useEditor((st) => st.playhead)} onRefresh={c.refresh} onStatus={c.setStatus} />
        </ErrorBoundary>
      </div>
    );
  },
};

/// 工作面板(独立浮动窗口语义)—— 打开时加入布局后立即转浮动。
const FLOAT_PANELS = new Set(["scopes", "markers", "subtitles", "text", "sticker", "packs"]);

/// 面板 tab json(固定 id = 面板 id:窗口菜单显隐/hiddenPanels 同步依赖它)。
const tabJson = (id: string): IJsonTabNode => ({
  type: "tab",
  id,
  name: panelTitle(id),
  component: id,
  enableFloat: true,
  enableFloatIcon: true,
});

/// 默认布局:左媒体库 | 中上预览 + 中下时间轴 | 右属性面板(比例近似原 280px 侧栏)。
const buildDefaultLayout = (): IJsonModel => ({
  global: {
    tabEnableClose: true,
    tabEnableFloatIcon: true,
    // 全部 tab 保活渲染(dockview 行为):非激活面板内容仍在 DOM,
    // 媒体库/时间轴等切换标签不丢状态
    tabEnableRenderOnDemand: false,
    tabSetEnableMaximize: true,
    tabSetAutoSelectTab: true,
    tabSetEnableDivide: true,
  },
  borders: [],
  layout: {
    id: "root",
    type: "row",
    weight: 100,
    children: [
      { type: "tabset", weight: 20, children: [tabJson("media")] },
      {
        // 中央列纵向分割:预览在上(占大头),时间轴在下 —— 新版设计的核心比例
        type: "row",
        weight: 60,
        children: [
          { type: "tabset", weight: 58, children: [tabJson("preview"), tabJson("player")] },
          { type: "tabset", weight: 42, children: [tabJson("timeline")] },
        ],
      },
      { type: "tabset", weight: 20, children: [tabJson("inspector")] },
    ],
  },
});

/// 从 localStorage 加载模型;旧 dockview 结构/损坏数据回退默认布局。
const loadModel = (): Model => {
  try {
    const saved = localStorage.getItem("veditor-dock-layout");
    if (saved) {
      const json = JSON.parse(saved);
      // flexlayout 顶层必有 layout 节点;dockview 旧结构没有 → 回退
      if (json && typeof json === "object" && json.layout) return Model.fromJson(json);
    }
  } catch {
    /* 布局数据损坏:回退默认 */
  }
  return Model.fromJson(buildDefaultLayout());
};

/// 布局中第一个 tabset 的 id(菜单打开面板的落点)。
const firstTabsetId = (m: Model): string | null => {
  for (const child of m.getRootRow()!.getChildren()) {
    if (child.getType() === "tabset") return child.getId();
  }
  return null;
};

/// 窗口菜单管理的面板 id 与标题。
const PANEL_IDS = [
  "media",
  "preview",
  "player",
  "timeline",
  "inspector",
  "scopes",
  "markers",
  "subtitles",
  "text",
  "sticker",
  "packs",
] as const;
const panelTitle = (id: string): string =>
  id === "media"
    ? t("menu.panelMedia")
    : id === "preview"
      ? t("menu.panelCanvas")
      : id === "player"
        ? t("menu.panelPlayer")
        : id === "timeline"
        ? t("menu.panelTimeline")
          : id === "inspector"
            ? t("menu.panelInspector")
            : id === "scopes"
              ? t("panel.scopes")
              : id === "markers"
                ? t("panel.markers")
                : id === "subtitles"
                ? t("panel.subtitles")
                : id === "text"
                  ? t("panel.texts")
                  : id === "sticker"
                    ? t("panel.stickers")
                    : t("panel.packs");

/// 全局编辑器状态(store):doc/selected/playing/playhead/status。
export default function App() {
  const doc = useEditor((s) => s.doc);
  const selected = useEditor((s) => s.selected);
  /// playhead 状态不再进 App:消费方经 useEditor 选择器各自订阅(整树 5Hz 提交的根治);
  /// App 内只保留权威 playheadRef 与 setPlayhead。
  const playing = useEditor((s) => s.playing);
  const playSpeed = useEditor((s) => s.playSpeed);
  const status = useEditor((s) => s.status);
  const setPlaying = useEditor((s) => s.setPlaying);
  const setPlaySpeed = useEditor((s) => s.setPlaySpeed);
  const setStatus = useEditor((s) => s.setStatus);
  const selectClip = useEditor((s) => s.selectClip);
  const selectMany = useEditor((s) => s.selectMany);
  const refreshStore = useEditor((s) => s.refresh);
  const beginTextEdit = useEditor((s) => s.beginTextEdit);
  const editingTextClipId = useEditor((s) => s.editingTextClipId);
  const setPlayheadStore = useEditor((s) => s.setPlayhead);
  /// 播放头真值(rAF 播放循环直写;seek 一律经下方 setPlayhead 回写)。
  const playheadRef = useRef(0);
  /// seek 唯一入口:先写 ref 再写 store。渲染期不再把 ref 拉回 state 值
  /// (否则播放中 rAF 领先的 ref 会被 5Hz 渲染回拨,产生微顿挫)。
  const setPlayhead = useCallback(
    (t: number) => {
      const v = Math.max(0, t);
      playheadRef.current = v;
      setPlayheadStore(v);
    },
    [setPlayheadStore]
  );
  const [thumbs, setThumbs] = useState<Record<string, string>>({});
  const [waveforms, setWaveforms] = useState<Record<string, number[]>>({});

  const [exportDialog, setExportDialog] = useState(false);
  const [fileMenuOpen, setFileMenuOpen] = useState(false);
  const [projectPath, setProjectPath] = useState<string | null>(null);
  const [recentProjects, setRecentProjects] = useState<string[]>([]);
  /// 时间码草稿(非 null = 正在编辑,否则显示当前时间)。
  const [tcDraft, setTcDraft] = useState<string | null>(null);
  /// 预览交互三开关(提升到 App:按钮在预览顶栏,舞台不再浮动)。
  const [autoSelect, setAutoSelect] = useState(true);
  const [editMode, setEditMode] = useState(true);
  const [snapOn, setSnapOn] = useState(true);
  /// 预览底部进度条显示模式(show/hide/auto),顶栏按钮组用。
  const [progressMode, setProgressMode] = useState<"show" | "hide" | "auto">("auto");
  /// 主题(仅用于触发重渲染;真值在 documentElement.dataset.theme)。
  /// 检查更新结果(Modal 展示)。
  const [updateInfo, setUpdateInfo] = useState<UpdateResult | null>(null);
  const [updateChecking, setUpdateChecking] = useState(false);
  const [updateError, setUpdateError] = useState<string | null>(null);
  const [updateOpen, setUpdateOpen] = useState(false);
  /// 布局方案弹窗。
  const [layoutsOpen, setLayoutsOpen] = useState(false);
  /// 顶栏徽标:服务端存在新版本时为 true(按钮显示「有新版本」)。
  const [updateAvailable, setUpdateAvailable] = useState(false);
  /// 升级流程:downloading(进度条)/ done(提示运行安装包)。
  const [updatePhase, setUpdatePhase] = useState<"idle" | "downloading" | "done">("idle");
  const [updatePercent, setUpdatePercent] = useState(0);
  const [updatePath, setUpdatePath] = useState("");
  const [aboutOpen, setAboutOpen] = useState(false);
  const [helpOpen, setHelpOpen] = useState(false);

  /// 检查更新:openModal = 用户点按钮(弹窗展示);启动时静默检查只更新顶栏徽标。
  const applyCheck = useCallback(async (openModal: boolean) => {
    if (openModal) setUpdateOpen(true);
    setUpdateChecking(true);
    setUpdateError(null);
    setUpdateInfo(null);
    setUpdatePhase("idle");
    setUpdatePercent(0);
    try {
      const r = await api.checkUpdate();
      setUpdateInfo(r);
      setUpdateAvailable(r.updateAvailable);
    } catch (e) {
      setUpdateError(String(e).slice(0, 160));
    } finally {
      setUpdateChecking(false);
    }
  }, []);

  const checkForUpdates = useCallback(() => void applyCheck(true), [applyCheck]);
  /// 启动静默检查一次:服务端有新版本时顶栏按钮自动变「有新版本」。
  useEffect(() => {
    void applyCheck(false);
  }, [applyCheck]);

  /// 升级:下载清单里的平台安装包(进度条),完成后后端自动打开所在文件夹。
  const startUpgrade = useCallback(async () => {
    if (!updateInfo?.downloadUrl || updatePhase === "downloading") return;
    setUpdatePhase("downloading");
    setUpdatePercent(0);
    setUpdateError(null);
    try {
      const path = await api.downloadUpdate(updateInfo.downloadUrl);
      setUpdatePath(path);
      setUpdatePercent(100);
      setUpdatePhase("done");
    } catch (e) {
      setUpdateError(String(e).slice(0, 160));
      setUpdatePhase("idle");
    }
  }, [updateInfo, updatePhase]);

  /// 下载进度事件(后端流式推送;mock 模式无事件,靠命令 resolve 兜底)。
  useEffect(() => {
    if (updatePhase !== "downloading") return;
    let unlisten: (() => void) | undefined;
    let alive = true;
    (async () => {
      const p = await listen<{ percent: number; done?: boolean; path?: string }>(
        "update-download-progress",
        (e) => {
          if (!alive) return;
          setUpdatePercent(Math.round(e.payload.percent ?? 0));
          if (e.payload.done) {
            if (e.payload.path) setUpdatePath(e.payload.path);
            setUpdatePhase("done");
          }
        }
      );
      if (alive) unlisten = p;
      else p();
    })();
    return () => {
      alive = false;
      unlisten?.();
    };
  }, [updatePhase]);

  /// 主题 state 与 main.tsx initTheme() 同源(data-theme 已在启动时恢复,
  /// antd ConfigProvider 需要同值,否则持久化浅色重启后 antd 组件仍是暗色白字)
  const [theme, setTheme] = useState<ThemeName>(
    (document.documentElement.dataset.theme as ThemeName) || "dark"
  );
  /// 语言(zh/en)。
  const [lang, setLangState] = useLang();
  const [renderMode, setRenderMode] = useState<"proxy" | "realtime">("proxy");
  const spaceHandSetting = useAppSettings((st) => st.spaceHand);
  const setSettings = useAppSettings((st) => st.set);



  const [assetPreview, setAssetPreview] = useState<{ path: string; secs: number } | null>(null);
  // 拖拽中的素材类型(缝隙建轨提示用)
  const [dragKind, setDragKind] = useState<"video" | "audio">("video");
  // 拖拽中的素材 id(时间轴块状落点轮廓用)
  const [dragAssetId, setDragAssetId] = useState<string | null>(null);
  // flexlayout:布局模型(含拖出浮动的面板) + 隐藏面板(窗口菜单可见性)
  const dockHostRef = useRef<HTMLDivElement | null>(null);
  const modelRef0 = useRef<Model | null>(null);
  if (modelRef0.current === null) modelRef0.current = loadModel();
  const [model, setModel] = useState<Model>(modelRef0.current);
  const [hiddenPanels, setHiddenPanels] = useState<string[]>(() =>
    PANEL_IDS.filter((id) => modelRef0.current!.getNodeById(id) === undefined)
  );

  /// 按布局真实可见性重算窗口菜单勾选态(含浮动 subLayouts 中的面板)。
  const syncHiddenFromLayout = (m: Model) => {
    setHiddenPanels(PANEL_IDS.filter((id) => m.getNodeById(id) === undefined));
  };

  /// 持久化 + 菜单勾选同步(onModelChange / 显隐切换共用)。
  const persistLayout = (m: Model) => {
    try {
      localStorage.setItem("veditor-dock-layout", JSON.stringify(m.toJson()));
    } catch {
      /* 隐私模式忽略 */
    }
    syncHiddenFromLayout(m);
  };

  const exportCurrentLayout = useCallback(async () => {
    try {
      const path = await saveDialog({
        defaultPath: "mircut-layout.velayout.json",
        filters: [{ name: "MirCut Layout", extensions: ["velayout"] }],
      });
      if (!path) return;
      await invoke("write_text_file", {
        path,
        content: JSON.stringify({ app: "MirCut", type: "layout", version: 1, name: activeLayoutName() || "我的布局", savedAt: new Date().toISOString().slice(0, 10), layout: model.toJson() }, null, 2),
      });
      setStatus("布局已导出");
    } catch (e) {
      setStatus(`导出失败:${String(e).slice(0, 120)}`);
    }
  }, [model, setStatus]);

  const importLayoutFromFile = useCallback(async () => {
    try {
      const picked = await openDialog({
        multiple: false,
        filters: [{ name: "MirCut Layout", extensions: ["velayout"] }],
      });
      const path = Array.isArray(picked) ? picked[0] : picked;
      if (!path) return;
      const content = await invoke<string>("read_text_file", { path });
      const obj = JSON.parse(content) as { name?: string; savedAt?: string; layout?: unknown };
      if (!obj?.name || !obj?.layout) {
        setStatus("无效的布局文件");
        return;
      }
      const presets = loadLayoutPresets();
      const n = String(obj.name || "导入布局").slice(0, 40);
      presets[n] = { name: n, savedAt: obj.savedAt ?? new Date().toISOString().slice(0, 10), json: obj.layout };
      saveLayoutPresets(presets);
      localStorage.setItem("veditor-dock-layout", JSON.stringify(obj.layout));
      localStorage.setItem("veditor-layout-active", obj.name);
      window.location.reload();
    } catch (e) {
      setStatus(`导入失败:${String(e).slice(0, 120)}`);
    }
  }, [setStatus, loadLayoutPresets]);
  // 稳定引用:Preview effect 依赖此回调,内联箭头函数会致其循环重建(崩溃教训)
  const clearAssetPreview = useCallback(() => setAssetPreview(null), []);
  const rafRef = useRef<number>(0);
  const lastTsRef = useRef<number>(0);
  const fps = doc ? doc.timebase.num / doc.timebase.den : 30;

  // 存量素材缩略图/波形回填(幂等:ref 去重)
  const backfillRef = useRef<Set<string>>(new Set());
  useEffect(() => {
    if (!doc) return;
    for (const a of doc.assets) {
      if (a.has_video && !thumbs[a.id] && !backfillRef.current.has(`t:${a.id}`)) {
        backfillRef.current.add(`t:${a.id}`);
        api
          .genThumbnails(a.path, 4)
          .then(async (r) => {
            if (r.files[0]) {
              const url = await invoke<string>("read_media_base64", { path: r.files[0] });
              setThumbs((prev) => ({ ...prev, [a.id]: url }));
            }
          })
          .catch(() => {});
      }
      if (a.has_audio && !waveforms[a.id] && !backfillRef.current.has(`w:${a.id}`)) {
        backfillRef.current.add(`w:${a.id}`);
        api
          .genWaveform(a.path)
          .then((w) => setWaveforms((prev) => ({ ...prev, [a.id]: w.peaks })))
          .catch(() => {});
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [doc?.assets]);

  /// 空格手型(按住空格拖拽滚动/画布)。
  const [spaceHeld, setSpaceHeld] = useState(false);
  const spacePanUsedRef = useRef(false);
  const markSpacePan = useCallback(() => {
    spacePanUsedRef.current = true;
  }, []);
  /// 设置弹窗。
  const [settingsOpen, setSettingsOpen] = useState(false);
  /// 设置弹窗初始 tab(菜单直达:设置 -> 快捷键/外观;null = 记住上次)。
  const [settingsTab, setSettingsTab] = useState<SettingsTabKey | null>(null);
  /// 外观设置:主色 / 界面字体(设置弹窗配置,即时应用)。
  const appAccent = useAppSettings((st) => st.accent);
  const appFont = useAppSettings((st) => st.fontFamily);
  const appGlass = useAppSettings((st) => st.glass);

  /// 外观应用:主色覆盖 --primary 组;界面字体写到根元素。
  useEffect(() => {
    const root = document.documentElement;
    if (appAccent) {
      root.style.setProperty("--primary", appAccent);
      root.style.setProperty("--link", appAccent);
    } else {
      root.style.removeProperty("--primary");
      root.style.removeProperty("--link");
    }
  }, [appAccent]);

  useEffect(() => {
    document.body.style.fontFamily = appFont ? appFont : "";
  }, [appFont]);

  /// 空格手型松开:未发生拖拽 → 切换播放;拖拽过 → 不切换。
  useEffect(() => {
    const onKeyUp = (e: KeyboardEvent) => {
      if (e.key !== " " || !spaceHeld) return;
      setSpaceHeld(false);
      if (!spacePanUsedRef.current && !playing) setPlaying(true);
      else if (!spacePanUsedRef.current && playing) setPlaying(false);
      spacePanUsedRef.current = false;
    };
    window.addEventListener("keyup", onKeyUp);
    return () => window.removeEventListener("keyup", onKeyUp);
  }, [spaceHeld, playing]);


  /// 空格手型拖拽发生标记(Timeline 上报;松开空格时不切换播放)。


  // 播放循环:推进播放头(JKL 变速);超出最末片段自动停
  useEffect(() => {
    if (!playing || !doc) return;
    lastTsRef.current = performance.now();
    let acc = 0;
    // 末尾自动暂停(原独立 effect 依赖 5Hz playhead 状态 → App 全树提交;移入泵内零渲染)
    const endTick = doc.clips.reduce((m, c) => Math.max(m, c.start + c.duration), 0);
    const step = (ts: number) => {
      const dt = (ts - lastTsRef.current) / 1000;
      lastTsRef.current = ts;
      playheadRef.current = Math.max(
        0,
        playheadRef.current + Math.round(dt * fps * playSpeed)
      );
      if (endTick > 0 && playheadRef.current >= endTick) {
        setPlaying(false);
        setPlaySpeed(1);
        setPlayhead(endTick);
        return;
      }
      acc += dt;
      // 低频同步 state(5Hz):驱动 Preview/Scopes/时间码,不经每帧 React
      if (acc >= 0.2) {
        acc = 0;
        setPlayhead(playheadRef.current);
      }
      rafRef.current = requestAnimationFrame(step);
    };
    rafRef.current = requestAnimationFrame(step);
    return () => cancelAnimationFrame(rafRef.current);
  }, [playing, doc, fps, playSpeed]);



  /// 统一 refresh:store 节流版本(归一化在 store 内完成)。
  const refresh = refreshStore;

  useEffect(() => {
    refresh();
    refreshProjectPath();
    loadRecentProjects();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /// 以下回调一律 useCallback:PanelContext value 经 useMemo 依赖它们,
  /// 引号不稳定会让 memo 化的面板在每次渲染时全部失效。

  const onImportFiles = useCallback(async (files: FileList | null) => {
    if (!files) return;
    for (const f of Array.from(files)) {
      const path = (f as unknown as { path?: string }).path;
      if (!path) {
        setStatus("WebView 未提供本地路径,请使用按钮导入");
        continue;
      }
      setStatus(`导入 ${f.name} ...`);
      const { asset } = await api.importMedia(path);
      setStatus(`已导入 ${f.name},生成缩略图...`);
      api
        .genThumbnails(path, 4)
        .then((r) => setThumbs((prev) => ({ ...prev, [asset.id]: r.files[0] ?? "" })))
        .catch(() => {});
      api.makeProxy(path, asset.id).catch(() => {});
      setStatus(`已导入 ${f.name}`);
    }
    await refresh();
  }, []);

  /// 导入单/多文件后的公共处理:缩略图 + 代理 + 波形(失败静默)。
  const importOnePath = useCallback(
    async (path: string) => {
      setStatus(`导入 ${path} ...`);
      try {
        const { asset } = await api.importMedia(path);
        api
          .genThumbnails(path, 4)
          .then(async (r) => {
            if (r.files[0]) {
              const url = `veditor://preview/${encodeURIComponent(r.files[0])}`;
              setThumbs((prev) => ({ ...prev, [asset.id]: url }));
            }
          })
          .catch(() => {});
        api.makeProxy(path, asset.id).catch(() => {});
        if (asset.has_audio) {
          api.genWaveform(path)
            .then((w) => setWaveforms((prev) => ({ ...prev, [asset.id]: w.peaks })))
            .catch(() => {});
        }
        setStatus(`已导入 ${path.split("/").pop()}`);
      } catch (e) {
        setStatus(`导入失败: ${e}`);
      }
    },
    []
  );

  /// 导入文件(对话框可单选/多选)。
  const onPickFolder = useCallback(async () => {
    const picked = await openDialog({
      multiple: true,
      filters: [{ name: "媒体", extensions: ["mp4", "mov", "mkv", "webm", "mp3", "wav", "aac", "jpg", "png"] }],
    });
    const paths = Array.isArray(picked) ? picked : picked ? [picked] : [];
    if (paths.length === 0) return;
    for (const path of paths) {
      await importOnePath(path);
    }
    await refresh();
  }, [importOnePath]);

  /// 导入文件夹:递归扫描媒体文件批量导入,已导入的路径自动跳过。
  const onImportFolder = useCallback(async () => {
    const picked = await openDialog({ multiple: false, directory: true });
    const dir = Array.isArray(picked) ? picked[0] : picked;
    if (!dir) return;
    setStatus("扫描文件夹...");
    try {
      const paths = await api.scanMediaDir(dir);
      const known = new Set(useEditor.getState().doc?.assets.map((a) => a.path) ?? []);
      let n = 0;
      for (const path of paths) {
        if (known.has(path)) continue;
        await importOnePath(path);
        n += 1;
      }
      await refresh();
      setStatus(`文件夹导入完成:新增 ${n} 个(跳过已导入 ${paths.length - n} 个)`);
    } catch (e) {
      setStatus(`扫描失败: ${e}`);
    }
  }, [importOnePath]);

  const addToTimeline = useCallback(
    async (assetId: string) => {
      if (!doc) return;
      try {
        await api.dropAsset(assetId, "__newlayer__", playheadRef.current, null);
      } catch (e) {
        setStatus(`添加失败: ${String(e).slice(0, 120)}`);
      }
      setAssetPreview(null);
      await refresh();
    },
    [doc]
  );

  const onSplit = useCallback(async () => {
    if (selected.length !== 1) return;
    await api.splitClip(selected[0], playheadRef.current);
    await refresh();
  }, [selected]);

  /// 删除:多选走组合命令(一次撤销),单选走原命令。
  const onRemove = useCallback(async () => {
    if (selected.length === 0) return;
    if (selected.length === 1) await api.removeClip(selected[0]);
    else await api.removeClips(selected);
    selectMany([]);
    await refresh();
  }, [selected]);

  const onBatchRemove = useCallback(async () => {
    if (selected.length === 0) return;
    await api.removeClips(selected);
    selectMany([]);
    await refresh();
  }, [selected]);

  const onBatchAudio = useCallback(async (volume: number | null, muted: boolean | null) => {
    if (selected.length === 0) return;
    await api.setClipsAudio(selected, volume, muted);
    await refresh();
  }, [selected]);

  const onRippleDelete = useCallback(async () => {
    if (selected.length !== 1) return;
    await api.rippleDelete(selected[0]);
    selectMany([]);
    await refresh();
  }, [selected]);

  const onUndo = useCallback(async () => {
    await api.undo();
    await refresh();
  }, []);

  const onRedo = useCallback(async () => {
    await api.redo();
    await refresh();
  }, []);

  /// 播放头处标记开关(±半帧内已有则移除)。
  const toggleMarkerAtPlayhead = useCallback(async () => {
    if (!doc) return;
    const t = playheadRef.current;
    const existing = (doc.markers ?? []).find((m) => Math.abs(m.t - t) <= 2);
    try {
      if (existing) await api.removeMarker(existing.t);
      else await api.addMarker(t, "");
    } catch (e) {
      setStatus(`标记操作失败: ${String(e).slice(0, 120)}`);
    }
    await refresh();
  }, [doc]);

  /// 片段右键菜单动作(Timeline 上下文菜单转发)。
  const onClipAction = useCallback(
    async (action: string, clipId: string) => {
      if (action === "toggle-marker") {
        await toggleMarkerAtPlayhead();
        return;
      }
      const c = doc?.clips.find((x) => x.id === clipId);
      if (!c) return;
      try {
        switch (action) {
          case "split":
            if (playheadRef.current > c.start && playheadRef.current < c.start + c.duration) {
              await api.splitClip(clipId, playheadRef.current);
            }
            break;
          case "duplicate": {
            const { invoke } = await import("@tauri-apps/api/core");
            await invoke("duplicate_clip", { clipId, trackId: c.track_id, start: playheadRef.current });
            break;
          }
          case "remove":
            await api.removeClip(clipId);
            selectMany(selected.filter((id) => id !== clipId));
            break;
          case "ripple-remove":
            await api.rippleDelete(clipId);
            selectMany(selected.filter((id) => id !== clipId));
            break;
          case "detach-audio":
            await api.detachAudio(clipId);
            break;
          case "freeze": {
            const { invoke } = await import("@tauri-apps/api/core");
            await invoke("freeze_frame", {
              clipId,
              pos: c.start + Math.max(0, playheadRef.current - c.start),
              freezeSecs: 1.0,
            });
            break;
          }
          case "toggle-mute":
            await api.setClipAudio(clipId, null, !c.muted);
            break;
          case "add-transition": {
            const right = doc!.clips
              .filter((x) => x.track_id === c.track_id && x.start >= c.start + c.duration)
              .sort((a, b) => a.start - b.start)[0];
            if (right) await api.setTransition(clipId, right.id, "fade", 0.5);
            break;
          }
          case "remove-transition":
            await api.removeTransition(clipId);
            break;
          default:
            break;
        }
      } catch (e) {
        setStatus(`操作失败: ${String(e).slice(0, 120)}`);
      }
      await refresh();
    },
    [doc, selected, toggleMarkerAtPlayhead]
  );

  const refreshProjectPath = useCallback(async () => {
    try {
      setProjectPath(await api.getProjectPath());
    } catch {
      /* 忽略 */
    }
  }, []);

  const loadRecentProjects = useCallback(async () => {
    try {
      setRecentProjects(await api.listRecentProjects());
    } catch {
      /* 忽略 */
    }
  }, []);

  /// 新建/打开/导入都会替换当前工程:有内容时先确认,防丢稿。
  const confirmDiscard = useCallback(
    () =>
      new Promise<boolean>((resolve) => {
        if (!doc?.clips.length && !doc?.assets.length) return resolve(true);
        AntdModal.confirm({
          title: "当前工程尚未保存",
          content: "继续操作将丢失未保存的内容。",
          okText: "继续",
          cancelText: "取消",
          maskClosable: true,
          onOk: () => resolve(true),
          onCancel: () => resolve(false),
        });
      }),
    [doc]
  );

  const onNewProject = useCallback(async () => {
    if (!(await confirmDiscard())) return;
    try {
      await api.newProject();
      setProjectPath(null);
      await refresh();
      setStatus("已新建工程");
    } catch (e) {
      setStatus(`新建失败: ${e}`);
    }
    setFileMenuOpen(false);
  }, [confirmDiscard]);

  /// 保存:已有路径则直接存,否则弹框(等价另存为)。
  const onSaveProject = useCallback(async () => {
    let target = projectPath;
    if (!target) {
      const picked = await saveDialog({
        defaultPath: "veditor-project.json",
        filters: [{ name: "VEditor 项目", extensions: ["json"] }],
      });
      target = picked ?? null;
      if (!target) return;
    }
    try {
      await api.saveProject(target);
      setProjectPath(target);
      await loadRecentProjects();
      setStatus("项目已保存");
    } catch (e) {
      setStatus(`保存失败: ${e}`);
    }
    setFileMenuOpen(false);
  }, [projectPath, loadRecentProjects]);

  const onSaveAsProject = useCallback(async () => {
    const picked = await saveDialog({
      defaultPath: projectPath ?? "veditor-project.json",
      filters: [{ name: "VEditor 项目", extensions: ["json"] }],
    });
    if (!picked) return;
    try {
      await api.saveProject(picked);
      setProjectPath(picked);
      await loadRecentProjects();
      setStatus("项目已另存为");
    } catch (e) {
      setStatus(`另存失败: ${e}`);
    }
    setFileMenuOpen(false);
  }, [projectPath, loadRecentProjects]);

  const openProjectPath = useCallback(
    async (path: string) => {
    if (!(await confirmDiscard())) return;
    try {
      await api.openProject(path);
      setProjectPath(path);
      await loadRecentProjects();
      await refresh();
      setStatus("项目已打开");
    } catch (e) {
      setStatus(`打开失败: ${e}`);
    }
    setFileMenuOpen(false);
    },
    [confirmDiscard, loadRecentProjects]
  );

  const onOpenProject = useCallback(async () => {
    const picked = await openDialog({
      multiple: false,
      filters: [{ name: "VEditor 项目", extensions: ["json"] }],
    });
    const path = Array.isArray(picked) ? picked[0] : picked;
    if (!path) return;
    await openProjectPath(path);
  }, [openProjectPath]);

  const onImportJianying = useCallback(async () => {
    setFileMenuOpen(false);
    const picked = await openDialog({ multiple: false, directory: true });
    const dir = Array.isArray(picked) ? picked[0] : picked;
    if (!dir) return;
    if (!(await confirmDiscard())) return;
    setStatus("导入剪映草稿...");
    try {
      await invoke("import_jianying", { draftDir: dir });
      setProjectPath(null);
      await refresh();
      setStatus("剪映草稿已导入");
    } catch (e) {
      setStatus(`导入失败: ${e}`);
    }
  }, [confirmDiscard]);

  const onClipMove = useCallback(
    async (clipId: string, newStart: number, trackId: string, laneHint?: "Video" | "Audio") => {
      await api.moveClip(clipId, newStart, trackId, laneHint ?? null);
      await refresh();
    },
    []
  );

  /// 多选点击:直接用 store action。
  const onClipClick = selectClip;

  /// 移除标记。
  /// 编辑标记标签/颜色(属性面板/列表内联编辑)。
  const onSetMarker = useCallback(async (t: number, label: string | null, color: string | null) => {
    try {
      await api.setMarker(t, label, color);
    } catch (e) {
      setStatus(`标记编辑失败: ${String(e).slice(0, 120)}`);
    }
    await refresh();
  }, []);

  /// 媒体库:从列表移除素材(可撤销)。
  const onRemoveAsset = useCallback(
    async (assetId: string) => {
      try {
        await api.removeAsset(assetId);
        setStatus("素材已从列表移除(可撤销)");
      } catch (e) {
        setStatus(`移除失败: ${String(e).slice(0, 120)}`);
      }
      await refresh();
    },
    []
  );

  /// 媒体库:删除素材文件(列表 + 磁盘,不可撤销;由前端确认后调用)。
  const onDeleteAssetFile = useCallback(
    async (assetId: string) => {
      try {
        await api.deleteAssetFile(assetId);
        setStatus("素材文件已删除");
      } catch (e) {
        setStatus(`删除失败: ${String(e).slice(0, 120)}`);
      }
      await refresh();
    },
    []
  );

  const onRemoveMarker = useCallback(async (t: number) => {
    try {
      await api.removeMarker(t);
    } catch (e) {
      setStatus(`移除标记失败: ${String(e).slice(0, 120)}`);
    }
    await refresh();
  }, []);

  /// 导入素材包(目录选择)。
  const onImportPack = useCallback(async () => {
    const picked = await openDialog({ multiple: false, directory: true });
    const dir = Array.isArray(picked) ? picked[0] : picked;
    if (!dir) return;
    try {
      const info = await api.importPack(dir);
      setStatus(`素材包已导入: ${info.name}`);
    } catch (e) {
      setStatus(`导入失败: ${String(e).slice(0, 160)}`);
    }
  }, []);

  /// 应用素材包条目到播放头(媒体库模板分类单击)。
  const onApplyPackItem = useCallback(
    async (packId: string, item: Record<string, unknown>, kind: string) => {
      if (!doc) return;
      const tps = doc.timebase.num / doc.timebase.den;
      try {
        if (kind === "filters") {
          if (selected.length !== 1) {
            setStatus("滤镜:请先选中一个片段");
            return;
          }
          const clip = doc.clips.find((c) => c.id === selected[0]);
          if (!clip) return;
          const grade = (item.grade ?? {}) as Partial<{
            brightness: number; contrast: number; saturation: number; temperature: number;
          }>;
          const fx: import("./types").ClipFx = {
            ...(clip.fx as import("./types").ClipFx),
            grade: {
              brightness: grade.brightness ?? 0,
              contrast: grade.contrast ?? 1,
              saturation: grade.saturation ?? 1,
              temperature: grade.temperature ?? 0,
            },
          };
          await api.setClipFx(clip.id, fx);
        } else if (kind === "transitions") {
          setStatus("转场素材包:请在检查器转场画廊选择");
          return;
        } else {
          await api.applyPackItem(packId, { ...item, _kind: kind }, playheadRef.current, Math.round(3 * tps));
        }
        await refresh();
        setStatus(`已应用: ${String(item.name ?? "")}`);
      } catch (e) {
        setStatus(`应用失败: ${String(e).slice(0, 160)}`);
      }
    },
    [doc, selected]
  );

  /// 模板条目拖放(时间轴位置)。
  const onDropPackItem = useCallback(
    async (packId: string, item: Record<string, unknown>, kind: string, t: number) => {
      if (!doc) return;
      const tps = doc.timebase.num / doc.timebase.den;
      try {
        await api.applyPackItem(packId, { ...item, _kind: kind }, t, Math.round(3 * tps));
        await refresh();
        setStatus(`已放置到 ${(t / tps).toFixed(1)}s: ${String(item.name ?? "")}`);
      } catch (e) {
        setStatus(`放置失败: ${String(e).slice(0, 160)}`);
      }
    },
    [doc]
  );

  /// 贴纸拖拽提交(更新位置)。
  const onStickerMove = useCallback(
    async (id: string, x: number, y: number) => {
      if (!doc) return;
      const idx = (doc.image_overlays ?? []).findIndex((o) => o.id === id);
      if (idx < 0) return;
      const o = doc.image_overlays![idx];
      try {
        await api.updateImageOverlay(idx, { ...o, x, y });
      } catch (e) {
        setStatus(`贴纸移动失败: ${String(e).slice(0, 120)}`);
      }
      await refresh();
    },
    [doc]
  );

  /// 批量移动提交(组合命令,一次撤销)。
  const onMoveClips = useCallback(
    async (entries: { clipId: string; newStart: number; newTrackId: string; lane: string | null }[]) => {
      try {
        await api.moveClips(
          entries.map((e) => ({
            clipId: e.clipId,
            newStart: e.newStart,
            newTrackId: e.newTrackId,
            lane: e.lane as "Video" | "Audio" | null,
          }))
        );
      } catch (e) {
        setStatus(`批量移动失败: ${String(e).slice(0, 120)}`);
      }
      await refresh();
    },
    []
  );

  /// 滚动修剪提交(Timeline Ctrl+边缘拖拽)。
  const onRollEdit = useCallback(async (leftId: string, rightId: string, delta: number) => {
    try {
      await api.rollEdit(leftId, rightId, delta);
    } catch (e) {
      setStatus(`滚动修剪失败: ${String(e).slice(0, 120)}`);
    }
    await refresh();
  }, []);

  /// 淡入淡出手柄提交(保留其余音频滤镜)。
  const onSetAudioFade = useCallback(
    async (clipId: string, fadeIn: number, fadeOut: number) => {
      const c = doc?.clips.find((x) => x.id === clipId);
      if (!c) return;
      const a = c.fx?.audio_fx;
      try {
        await invoke("set_audio_fx", {
          clipId,
          fx: {
            fade_in: fadeIn,
            fade_out: fadeOut,
            denoise: a?.denoise ?? 0,
            pitch_semitones: a?.pitch_semitones ?? 0,
            eq_low: a?.eq_low ?? 0,
            eq_mid: a?.eq_mid ?? 0,
            eq_high: a?.eq_high ?? 0,
            stem: a?.stem ?? "None",
          },
        });
      } catch (e) {
        setStatus(`淡入淡出设置失败: ${String(e).slice(0, 120)}`);
      }
      await refresh();
    },
    [doc]
  );

  /// 音量包络拖拽提交(Timeline 音频块音量线)。
  /// 音量曲线编辑模式:进入编辑的纯音频块集合;进入前快照(取消时还原)。
  const [curveEditIds, setCurveEditIds] = useState<Set<string> | null>(null);
  const curveSnapshotRef = useRef<Map<string, { kfs: { t: number; value: number; interp: string; bezier?: { c1x: number; c1y: number; c2x: number; c2y: number } }[] }>>(new Map());

  /// 打开标记面板:已在布局中则激活该标签;否则加入并转独立浮窗。
  const openMarkersPanel = useCallback(() => {
    const m = modelRef0.current!;
    if (m.getNodeById("markers")) {
      m.doAction(Actions.selectTab("markers"));
      persistLayout(m);
      return;
    }
    const toId = firstTabsetId(m);
    if (!toId) return;
    m.doAction(Actions.addTab(tabJson("markers"), toId, DockLocation.CENTER, -1, false));
    setTimeout(() => {
      m.doAction(Actions.popoutTab("markers", "float"));
      persistLayout(m);
    }, 50);
  }, []);

  /// 进入曲线编辑(传入选中的片段 id,内部过滤出纯音频块)。
  const enterCurveEdit = useCallback((ids: string[]) => {
    const d = useEditor.getState().doc;
    if (!d || ids.length === 0) return;
    const snap = new Map<string, { kfs: { t: number; value: number; interp: string; bezier?: { c1x: number; c1y: number; c2x: number; c2y: number } }[] }>();
    for (const id of ids) {
      const c = d.clips.find((x) => x.id === id);
      if (!c || c.text || c.lane !== "Audio") continue; // 仅纯音频块
      snap.set(id, { kfs: (c.fx?.volume?.keyframes ?? []).map((k) => ({ ...k })) });
    }
    if (snap.size === 0) {
      setStatus("曲线编辑仅支持纯音频块(音乐/旁白),请先选中音频块");
      return;
    }
    curveSnapshotRef.current = snap;
    setCurveEditIds(new Set(snap.keys()));
    setStatus(`音量曲线编辑中(${snap.size} 个块):拖拽节点/点击曲线加点;完成后「完成」保存,「取消」还原`);
  }, []);

  /// 退出曲线编辑。save=true:完成(保留修改);save=false:取消(还原
  /// 进入前的音量曲线快照,逐点恢复关键帧)。
  const exitCurveEdit = useCallback(async (save: boolean) => {
    const snap = curveSnapshotRef.current;
    if (!save) {
      const d = useEditor.getState().doc;
      for (const [id, s0] of snap) {
        const c = d?.clips.find((x) => x.id === id);
        const cur = c?.fx?.volume?.keyframes ?? [];
        for (const k of cur) {
          if (!s0.kfs.some((sk) => sk.t === k.t)) await api.removeKeyframe(id, "volume", k.t);
        }
        for (const k of s0.kfs) {
          await api.setKeyframe(id, "volume", k.t, k.value, k.interp.toLowerCase() as "linear" | "hold" | "smooth" | "bezier", k.bezier);
        }
      }
      await refresh();
    }
    curveSnapshotRef.current = new Map();
    setCurveEditIds(null);
    setStatus(save ? "音量曲线编辑完成" : "已取消音量曲线编辑(还原修改)");
  }, [refresh]);

  const onSetVolumeKeyframe = useCallback(async (clipId: string, tLocal: number, value: number) => {
    try {
      await api.setKeyframe(clipId, "volume", tLocal, value, "smooth");
    } catch (e) {
      setStatus(`音量关键帧失败: ${String(e).slice(0, 120)}`);
    }
    await refresh();
  }, []);

  const onClipTrim = useCallback(
    async (clipId: string, edge: "left" | "right", newStart: number, newDuration: number, ripple: boolean) => {
      try {
        await api.trimClip(clipId, edge, newStart, newDuration, ripple);
      } catch (e) {
        setStatus(`修剪失败: ${String(e).slice(0, 120)}`);
      }
      await refresh();
    },
    []
  );

  const onCreateFileTrack = useCallback(async () => {
    try {
      await api.createFileTrack();
    } catch (e) {
      setStatus(`创建失败: ${e}`);
    }
    await refresh();
  }, []);

  const onDuplicateClip = useCallback(async (clipId: string, trackId: string, start: number) => {
    try {
      const { invoke } = await import("@tauri-apps/api/core");
      await invoke("duplicate_clip", { clipId, trackId, start });
    } catch (e) {
      setStatus(`复制失败: ${String(e).slice(0, 120)}`);
    }
    await refresh();
  }, []);

  /// 预览窗口画中画变换提交:fx.rect(保留其余 fx)。
  const onSetRect = useCallback(
    async (clipId: string, rect: FxRect) => {
      if (!doc) return;
      const clip = doc.clips.find((c) => c.id === clipId);
      if (!clip) return;
      const fx = clip.fx ?? {
        opacity: { keyframes: [] },
        scale: { keyframes: [] },
        rotate: { keyframes: [] },
        x_offset: { keyframes: [] },
        y_offset: { keyframes: [] },
        speed: { keyframes: [] },
        grade: { brightness: 0, contrast: 1, saturation: 1, temperature: 0 },
        volume: { keyframes: [] },
      };
      fx.rect = rect;
      const { invoke } = await import("@tauri-apps/api/core");
      await invoke("set_clip_fx", { clipId, fx });
      await refresh();
    },
    [doc]
  );

  /// 图像尺寸:将选中的视频片段按指定模式适配合成画布(经 fx.rect 持久化,
  /// 预览与导出同步)。fill=强行铺满(不保比例,四边对齐);fit=等比 contain
  /// (不超出画布,至少一边贴齐);native=素材自身分辨率。
  const onSetImageSize = useCallback(
    async (mode: "fill" | "fit" | "native") => {
      if (!doc || selected.length !== 1) return;
      const clip = doc.clips.find((c) => c.id === selected[0]);
      if (!clip) return;
      const asset = doc.assets.find((a) => a.id === clip.asset.asset_id);
      if (!asset?.width || !asset?.height) return;
      const compW = doc.width ?? 1920;
      const compH = doc.height ?? 1080;
      const rect: FxRect =
        mode === "fill"
          ? { x: 0.5, y: 0.5, w: 1, h: 1, stretch: true }
          : mode === "fit"
            ? fitRect(asset.width, asset.height, compW, compH)
            : nativeRect(asset.width, asset.height, compW, compH);
      await onSetRect(clip.id, rect);
    },
    [doc, selected, onSetRect]
  );

  /// 当前选中片段的图像尺寸模式(菜单勾选态)。
  /// imageSelReady = 已选中带尺寸信息的视频片段(菜单可用);
  /// mode 为 null = 当前 rect 不属于三种预设(如画中画自由拖过的),不勾选。
  const imageSelReady = (() => {
    if (!doc || selected.length !== 1) return false;
    const clip = doc.clips.find((c) => c.id === selected[0]);
    const asset = clip ? doc.assets.find((a) => a.id === clip.asset.asset_id) : null;
    return !!(asset?.width && asset?.height);
  })();
  const imageSizeMode = (() => {
    if (!imageSelReady || !doc) return null;
    const clip = doc.clips.find((c) => c.id === selected[0])!;
    const asset = doc.assets.find((a) => a.id === clip.asset.asset_id)!;
    const aw = asset.width!;
    const ah = asset.height!;
    const compW = doc.width ?? 1920;
    const compH = doc.height ?? 1080;
    const r = clip.fx?.rect;
    if (!r) return null;
    if (r.stretch && Math.abs(r.w - 1) < 1e-3 && Math.abs(r.h - 1) < 1e-3) return "fill";
    if (rectsEq(r, fitRect(aw, ah, compW, compH))) return "fit";
    if (rectsEq(r, nativeRect(aw, ah, compW, compH))) return "native";
    return null;
  })();

  const onRenameTrack = useCallback(async (trackId: string, name: string) => {
    await api.renameTrack(trackId, name);
    await refresh();
  }, []);

  const onRemoveTrack = useCallback(
    async (trackId: string) => {
      try {
        await api.removeTrack(trackId);
        if (doc?.clips.some((c) => selected.includes(c.id) && c.track_id === trackId)) {
          selectMany(selected.filter((id) => !doc.clips.some((c) => c.id === id && c.track_id === trackId)));
        }
      } catch (e) {
        setStatus(`删除轨道失败: ${String(e).slice(0, 120)}`);
      }
      await refresh();
    },
    [doc, selected]
  );

  const onReorderTrack = useCallback(async (fromIdx: number, toIdx: number) => {
    await api.reorderTrack(fromIdx, toIdx);
    await refresh();
  }, []);

  const onClipRangeSet = useCallback(async (clipId: string, startSecs: number, durSecs: number, srcInSecs: number) => {
    try {
      await api.setClipRange(clipId, startSecs, durSecs, srcInSecs);
    } catch (e) {
      setStatus(`设置失败: ${String(e).slice(0, 120)}`);
    }
    await refresh();
  }, []);

  const onDropAsset = useCallback(
    async (assetId: string, trackId: string | null, start: number, laneHint: "Video" | "Audio" | null) => {
      try {
        await api.dropAsset(assetId, trackId, start, laneHint);
      } catch (e) {
        setStatus(`放置失败: ${String(e).slice(0, 120)}`);
      }
      await refresh();
    },
    []
  );


  /// 跨轨对齐边缘:非当前操作轨道的片段头尾(供吸附)。
  const alignEdges = useMemo(() => {
    if (!doc) return [];
    const edges: number[] = [];
    for (const c of doc.clips) {
      edges.push(c.start, c.start + c.duration);
    }
    return edges;
  }, [doc]);

  const onAddTrack = useCallback(
    async (kind: "video" | "audio") => {
      await api.addTrack(kind, kind === "video" ? `V${doc!.tracks.filter(t => t.kind === "Video").length + 1}` : `A${doc!.tracks.filter(t => t.kind === "Audio").length + 1}`);
      await refresh();
    },
    [doc]
  );

  /// File 轨视频/音频合成开关(预览+导出同时生效;可撤销)。
  const onToggleTrackMedia = useCallback(
    async (trackId: string, which: "video" | "audio" | "image" | "text") => {
      const track = doc!.tracks.find((t) => t.id === trackId)!;
      const curOf = (w: typeof which) =>
        w === "video"
          ? track.video_on !== false
          : w === "audio"
            ? track.audio_on !== false
            : w === "image"
              ? track.image_on !== false
              : track.text_on !== false;
      const cur = curOf(which);
      try {
        await api.setTrackMedia(
          trackId,
          which === "video" ? !cur : null,
          which === "audio" ? !cur : null,
          which === "image" ? !cur : null,
          which === "text" ? !cur : null
        );
      } catch (e) {
        setStatus(`切换失败: ${String(e).slice(0, 120)}`);
      }
      await refresh();
    },
    [doc]
  );

  /// 时间轴显示屏蔽(仅 UI;不改合成)。
  const onToggleLaneView = useCallback((_lane: "video" | "audio", _on: boolean) => {
    // 纯前端显示状态(Timeline 内部 useState),无需后端
  }, []);

  const onToggleTrack = useCallback(
    async (trackId: string, flag: "hidden" | "muted" | "locked") => {
      const track = doc!.tracks.find(t => t.id === trackId)!;
      await api.setTrackFlags(
        trackId,
        flag === "locked" ? !track.locked : null,
        flag === "hidden" ? !track.hidden : null,
        flag === "muted" ? !track.muted : null
      );
      await refresh();
    },
    [doc]
  );

  const onSwitchRenderMode = useCallback(async (m: "proxy" | "realtime") => {
    setRenderMode(m);
    await invoke("set_render_mode", { mode: m });
  }, []);

  const onDetectBeats = useCallback(async () => {
    const asset = doc?.assets.find((a) => a.has_audio);
    if (!asset) {
      setStatus("无音频素材");
      return;
    }
    setStatus("节拍检测中...");
    try {
      const beats = await invoke<number[]>("detect_beats", { path: asset.path });
      setStatus(`检测到 ${beats.length} 个节拍点: ${beats.slice(0, 8).map((b) => b.toFixed(1) + "s").join(", ")}${beats.length > 8 ? " ..." : ""}`);
    } catch (e) {
      setStatus(`节拍检测失败: ${e}`);
    }
  }, [doc]);

  const onRemoveSilence = useCallback(async () => {
    const asset = doc?.assets.find((a) => a.has_audio);
    if (!asset) {
      setStatus("无音频素材");
      return;
    }
    setStatus("去静音处理中...");
    try {
      const n = await invoke<number>("remove_silence", { path: asset.path });
      await refresh();
      setStatus(`已去除静音,重剪为 ${n} 段`);
    } catch (e) {
      setStatus(`去静音失败: ${e}`);
    }
  }, [doc]);

  /// Preview 单选(面板包装层不再传内联箭头,保住 memo)。
  const onSelectClipPlain = useCallback((id: string) => selectClip(id, false), [selectClip]);

  /// 变换工具旋转提交:rotate 静态单帧关键帧(t=0 全程生效)。
  const onSetRotate = useCallback(
    async (clipId: string, deg: number) => {
      const { setKeyframe } = await import("./api");
      await setKeyframe(clipId, "rotate", 0, deg, "linear");
      await refreshStore();
    },
    [refreshStore]
  );

  // 键盘快捷键(含 JKL 变速播放)。修饰键组合与单键逻辑互斥:
  // Ctrl/Meta 只走文件/撤销分支(修复 Ctrl+S 误触发分割、Ctrl+O 误设出点)。
  // 依赖不含 playhead:播放头一律读 playheadRef,否则播放期间监听器 5Hz 反复解绑重绑。
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      // 焦点在可编辑控件(输入框/下拉/文本域)时快捷键全部让位给编辑
      // —— 曾漏掉 textarea:编辑文字内容按退格触发全局删除,把文字块删掉
      const tgt = e.target as HTMLElement | null;
      if (
        tgt instanceof HTMLInputElement ||
        tgt instanceof HTMLSelectElement ||
        tgt instanceof HTMLTextAreaElement ||
        tgt?.isContentEditable
      ) {
        return;
      }
      // 设置弹窗正在录制新快捷键:全局按键让位,避免按 S 录制时真的分割片段
      if (isShortcutCapturing()) {
        return;
      }
      // 任何弹窗打开(设置/关于/更新/布局/导出)时,单键快捷键全部让位
      if ([...document.querySelectorAll(".ant-modal-wrap")].some((m) => getComputedStyle(m).display !== "none")) {
        return;
      }
      const seekTo = (t: number) => {
        playheadRef.current = Math.max(0, t);
        setPlayhead(playheadRef.current);
      };
      if (e.ctrlKey || e.metaKey) {
        const k = e.key.toLowerCase();
        if (k === "z") {
          e.shiftKey ? onRedo() : onUndo();
        } else if (k === "n") {
          e.preventDefault();
          onNewProject();
        } else if (k === "o") {
          e.preventDefault();
          onOpenProject();
        } else if (k === "s") {
          e.preventDefault();
          onSaveProject();
        } else if (k === ",") {
          e.preventDefault();
          setSettingsTab(null);
          setSettingsOpen(true);
        }
        return;
      }
      if (e.altKey) return;
      const { playhead: ph, doc: docNow, selected: selNow } = useEditor.getState();
      // 快捷键可配置(设置 -> 快捷键):按键 -> 动作,用户映射优先,缺项回退默认表。
      // 字母键统一小写比较(i/I 同键),空格/方向键用规范名。
      const combo = normalizeCombo(e);
      if (!combo) return;
      const bound = { ...DEFAULT_SHORTCUTS, ...useAppSettings.getState().shortcuts };
      const action = Object.entries(bound).find(([, c]) => c === combo)?.[0];
      if (!action) return;
      e.preventDefault();
      switch (action) {
        case "split":
          onSplit();
          break;
        case "remove":
          // 退格(Backspace)专用于文字编辑,不承担删除元素功能
          onRemove();
          break;
        case "playPause":
          if (e.repeat) break; // 按住空格的按键重复不触发
          // 空格手型模式(设置开启):按住 = 手型拖拽,松开时若未拖拽才切换播放
          if (useAppSettings.getState().spaceHand) {
            setSpaceHeld(true);
            spacePanUsedRef.current = false;
            break;
          }
          if (playing) setPlayhead(playheadRef.current); // C4 同上
          setPlaying(!playing);
          break;
        case "speedReverse": {
          setPlaying(true);
          const cur = useEditor.getState().playSpeed;
          setPlaySpeed(
            cur > 0 ? -1 : cur === -1 ? -2 : cur === -2 ? -4 : cur === -4 ? -8 : cur === -8 ? -16 : -1
          );
          break;
        }
        case "pause":
          // C4:暂停先回写播放头真值(rAF 直写领先 store 最多 200ms,
          // 否则下一次渲染把 ref 拉回旧值 -> 播放头回跳)
          setPlayhead(playheadRef.current);
          setPlaying(false);
          setPlaySpeed(1);
          break;
        case "speedForward": {
          setPlaying(true);
          const cur = useEditor.getState().playSpeed;
          setPlaySpeed(
            cur < 0 ? 1 : cur === 1 ? 2 : cur === 2 ? 4 : cur === 4 ? 8 : cur === 8 ? 16 : 1
          );
          break;
        }
        case "setIn": {
          // 播放头设为选中片段入点(剪映/PR 习惯)
          if (selNow.length === 1 && docNow) {
            const c = docNow.clips.find((x) => x.id === selNow[0]);
            if (c && ph > c.start) {
              const delta = ph - c.start;
              api
                .trimClip(selNow[0], "left", ph, Math.max(1, c.duration - delta), false)
                .then(refresh)
                .catch(() => setStatus("入点设置失败"));
            }
          }
          break;
        }
        case "setOut": {
          if (selNow.length === 1 && docNow) {
            const c = docNow.clips.find((x) => x.id === selNow[0]);
            if (c && ph > c.start) {
              api
                .trimClip(selNow[0], "right", c.start, Math.max(1, ph - c.start), false)
                .then(refresh)
                .catch(() => setStatus("出点设置失败"));
            }
          }
          break;
        }
        case "marker":
          void toggleMarkerAtPlayhead();
          break;
        case "prevFrame":
          seekTo(playheadRef.current - (e.shiftKey ? Math.round(fps) : 1));
          break;
        case "nextFrame":
          seekTo(playheadRef.current + (e.shiftKey ? Math.round(fps) : 1));
          break;
        case "jumpStart":
          seekTo(0);
          break;
        case "jumpEnd": {
          const end = doc?.clips.reduce((m, c) => Math.max(m, c.start + c.duration), 0) ?? 0;
          seekTo(end);
          break;
        }
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
    // playhead 故意不在依赖里(读 ref);selected/doc 经 getState() 在回调内取新值。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [playing, fps, doc, onUndo, onRedo, onNewProject, onOpenProject, onSaveProject, onSplit, onRemove, toggleMarkerAtPlayhead]);

  /// PanelContext value:memo 化 + 回调全部 useCallback ——
  /// 引用只在数据真正变化时更新,播放期 5Hz playhead 更新不再重渲染无关面板
  /// (MediaLibrary/RightPanel/各 memo Tab 由子组件 memo 拦截)。
  const panelValue = useMemo(
    () => ({
      doc, thumbs, waveforms, selected, playing, playSpeed, playheadRef,
      renderMode, assetPreview, status, fps, dragKind, dragAssetId, alignEdges,
      setPlaying, setPlayhead, setPlaySpeed, setDragKind, setDragAssetId,
      setAssetPreview, setTcDraft, setStatus, selectMany, onClipClick, onClipAction,
      onClipMove, onClipTrim, onSetVolumeKeyframe, onSetAudioFade, onRollEdit,
      onRemoveMarker, onSetMarker, markSpacePan, curveEditIds, enterCurveEdit, exitCurveEdit, openMarkersPanel,
      onMoveClips, onDropPackItem, onDropAsset, onReorderTrack,
      onClipRangeSet, onRenameTrack, onRemoveTrack, onDuplicateClip,
      onToggleTrack, onToggleTrackMedia, onToggleLaneView,
      onPickFolder, onImportFiles, onImportFolder, onImportPack, onApplyPackItem,
      addToTimeline, refresh, onSwitchRenderMode, onSetRect, onStickerMove,
      clearAssetPreview, fmtTimecode, parseTimecode, onBatchRemove, onBatchAudio,
      onRemoveAsset, onDeleteAssetFile, spaceHeld,
      tcDraft, onDetectBeats, onRemoveSilence, onSelectClipPlain,
      editingTextClipId, beginTextEdit, onSetRotate,
      tps: doc ? doc.timebase.num / Math.max(1, doc.timebase.den) : 30,
      autoSelect, setAutoSelect, editMode, setEditMode, snapOn, setSnapOn,
      progressMode, setProgressMode,
    }),
    [
      doc, thumbs, waveforms, selected, playing, playSpeed, renderMode, curveEditIds,
      assetPreview, status, fps, dragKind, dragAssetId, alignEdges, tcDraft,
      autoSelect, editMode, snapOn, doc?.timebase,
      setPlayhead, clearAssetPreview, onImportFiles, onPickFolder, addToTimeline,
      onSplit, onRemove, onBatchRemove, onBatchAudio, onClipAction, onClipMove,
      onClipClick, onRemoveMarker, onImportPack, onApplyPackItem, onDropPackItem,
      onStickerMove, onMoveClips, onRollEdit, onSetAudioFade, onSetVolumeKeyframe,
      onClipTrim, onDuplicateClip, onSetRect, onRenameTrack, onRemoveTrack,
      onReorderTrack, onClipRangeSet, onDropAsset, onImportFolder, onToggleTrackMedia,
      onToggleLaneView, onToggleTrack, onSwitchRenderMode, onDetectBeats,
      onRemoveSilence, onSelectClipPlain, editingTextClipId, beginTextEdit, onSetRotate,
      spaceHeld,
    ]
  );

  if (!doc) return <div style={{ color: "var(--text)", padding: 24 }}>{t("status.loading")}</div>;

  const factory = (node: TabNode) => {
    const comp = panelComponents[node.getComponent() ?? ""];
    // React Bits · AnimatedContent:面板内容进入动画(激活切换时有轻反馈)
    return (
      <AnimatedContent distance={10} duration={0.28}>
        {comp ? comp() : <div style={{ padding: 12 }}>未知面板:{node.getComponent()}</div>}
      </AnimatedContent>
    );
  };

  /// 窗口菜单面板显隐:显示 = 加入第一个 tabset(工作面板随后转独立浮动
  /// 窗口);隐藏 = deleteTab(浮动/停靠均从布局移除,菜单勾选随动)。
  const togglePanelVisible = (id: string) => {
    const show = hiddenPanels.includes(id);
    if (show) {
      const toId = firstTabsetId(model);
      if (!toId) {
        // 布局空了:直接作为唯一 tabset 重建(极端兜底)
        model.doAction(Actions.addTab({ ...tabJson(id), id }, model.getRootRow()!.getId(), DockLocation.CENTER, -1));
      } else {
        // 工作面板 select=false(随即转浮窗,不抢激活);主面板激活显示
        model.doAction(Actions.addTab(tabJson(id), toId, DockLocation.CENTER, -1, !FLOAT_PANELS.has(id)));
      }
      if (FLOAT_PANELS.has(id)) {
        // 转浮动需读取新 tab 的容器矩形:等 React 渲染出 tab 后再 popout。
        // 级联错开:每个新浮动窗按既有浮窗数量偏移(不再全部叠在默认位置),
        // 并给足宽高 —— 面板内容不再挤压堆叠。
        setTimeout(() => {
          const layouts = (model as unknown as { getLayouts: () => Map<string, unknown> }).getLayouts();
          const before = new Set(layouts.keys());
          model.doAction(Actions.popoutTab(id, "float"));
          const newIds = [...layouts.keys()].filter((k) => !before.has(k));
          const n = [...before].filter((k) => k !== Model.MAIN_LAYOUT_ID).length;
          const newId = newIds[0];
          if (newId) {
            model.doAction(
              Actions.moveFloat(
                newId,
                new Rect(
                  16 + (n % 5) * 36,
                  92 + (n % 5) * 30,
                  420,
                  Math.max(340, Math.round(window.innerHeight * 0.62))
                )
              )
            );
          }
          persistLayout(model);
        }, 50);
      } else {
        persistLayout(model);
      }
    } else {
      model.doAction(Actions.deleteTab(id));
      persistLayout(model);
    }
  };

  return (
    <ConfigProvider theme={buildAntdTheme(theme, appAccent)} locale={lang === "zh" ? zhCN : enUS} autoInsertSpaceInButton={false}>
    <ClickSpark sparkColor={theme !== "light" ? "#4ec9ff" : "#1c7ed6"}>
    <div style={{ background: "var(--bg)", color: "var(--text)", minHeight: "100vh", display: "flex", flexDirection: "column" }}>
      {/* 顶栏:Logo + 菜单栏 + 导出 */}
      <header style={{ display: "flex", alignItems: "center", gap: 12, padding: "6px 16px", background: "var(--header)", borderBottom: "1px solid var(--border)" }}>
        <FilmSlate size={22} />
        <strong style={{ marginRight: 8 }}>
          <SplitText text="MirCut" />
        </strong>
        <MenuBar
          menus={[
            {
              label: t("menu.file"),
              items: [
                { label: t("menu.new"), hint: "Ctrl+N", fn: onNewProject },
                { label: t("menu.open"), hint: "Ctrl+O", fn: onOpenProject },
                { label: t("menu.save"), hint: "Ctrl+S", fn: onSaveProject },
                { label: t("menu.saveAs"), fn: onSaveAsProject },
                { label: t("menu.importJianying"), fn: onImportJianying },
                { separator: true },
                { label: t("menu.checkUpdate"), fn: () => { void checkForUpdates(); setUpdateOpen(true); } },
                ...(recentProjects.length > 0
                  ? ([{ label: t("menu.recent"), disabled: true }] as MenuItem[])
                  : []),
                ...recentProjects.map((p) => ({
                  label: p.split("/").pop() || p,
                  hint: undefined as string | undefined,
                  fn: () => openProjectPath(p),
                })),
              ],
            },
            {
              label: t("menu.clips"),
              items: [
                { label: t("menu.undo"), hint: "Ctrl+Z", fn: onUndo },
                { label: t("menu.redo"), hint: "Ctrl+Shift+Z", fn: onRedo },
                { separator: true },
                { label: t("menu.split"), hint: "S", fn: onSplit, disabled: !selected },
                { label: t("menu.delete"), hint: "Del", fn: onRemove, disabled: !selected },
                { label: t("menu.ripple"), fn: onRippleDelete, disabled: !selected },
                { separator: true },
                { label: t("menu.newFileTrack"), fn: onCreateFileTrack },
                { separator: true },
                {
                  label: t("menu.imageSize"),
                  children: [
                    { label: t("image.fill"), hint: t("image.fillHint"), checked: imageSizeMode === "fill", disabled: !imageSelReady, fn: () => void onSetImageSize("fill") },
                    { label: t("image.fit"), hint: t("image.fitHint"), checked: imageSizeMode === "fit", disabled: !imageSelReady, fn: () => void onSetImageSize("fit") },
                    { label: t("image.native"), checked: imageSizeMode === "native", disabled: !imageSelReady, fn: () => void onSetImageSize("native") },
                  ],
                },
                { separator: true },
                { label: t("menu.beats"), fn: onDetectBeats },
                { label: t("menu.removeSilence"), fn: onRemoveSilence },
              ],
            },
            {
              label: t("menu.view"),
              items: [
                { label: t("menu.panelMedia"), checked: !hiddenPanels.includes("media"), fn: () => togglePanelVisible("media") },
                { label: t("menu.panelCanvas"), checked: !hiddenPanels.includes("preview"), fn: () => togglePanelVisible("preview") },
                { label: t("menu.panelPlayer"), checked: !hiddenPanels.includes("player"), fn: () => togglePanelVisible("player") },
                { label: t("menu.panelTimeline"), checked: !hiddenPanels.includes("timeline"), fn: () => togglePanelVisible("timeline") },
                { label: t("menu.panelInspector"), checked: !hiddenPanels.includes("inspector"), fn: () => togglePanelVisible("inspector") },
                { separator: true },
                ...PANEL_IDS.slice(5).map((id) => ({
                  label: panelTitle(id),
                  checked: !hiddenPanels.includes(id),
                  fn: () => togglePanelVisible(id),
                })),
                { separator: true },
                { label: t("menu.saveLayout"), fn: () => persistLayout(model) },
                {
                  label: t("menu.resetLayout"),
                  fn: () => {
                    localStorage.removeItem("veditor-dock-layout");
                    localStorage.removeItem("veditor-layout-active");
                    const fresh = Model.fromJson(buildDefaultLayout());
                    modelRef0.current = fresh;
                    setModel(fresh);
                    setHiddenPanels([]);
                  },
                },
                {
                  label: t("menu.layoutPresets"),
                  children: Object.entries(loadLayoutPresets()).length
                    ? Object.entries(loadLayoutPresets()).map(([n, p]) => ({
                        label: n,
                        checked: localStorage.getItem("veditor-layout-active") === n,
                        fn: () => applyLayoutPresetByName(n),
                      }))
                    : [{ label: t("layouts.empty"), disabled: true }],
                },
                { label: t("menu.manageLayouts"), fn: () => setLayoutsOpen(true) },
                { separator: true },
                { label: t("menu.exportLayout"), fn: () => void exportCurrentLayout() },
                { label: t("menu.importLayout"), fn: () => void importLayoutFromFile() },
                { separator: true },
                {
                  label: t("menu.theme"),
                  children: [
                    ...(["dark", "light", "film"] as ThemeName[]).map((name) => ({
                      label: THEME_NAMES[name][lang === "en" ? "en" : "zh"],
                      checked: theme === name,
                      fn: () => {
                        setTheme(name);
                        applyTheme(name);
                        useAppSettings.getState().set({ theme: name });
                      },
                    })),
                    { separator: true },
                    { label: t("menu.themeToggle"), fn: () => { const n = toggleTheme(); setTheme(n); useAppSettings.getState().set({ theme: n }); } },
                    { label: t("menu.glass"), checked: appGlass, fn: () => { const on = !useAppSettings.getState().glass; setGlassEffect(on); useAppSettings.getState().set({ glass: on }); } },
                  ],
                },
                {
                  label: t("menu.language"),
                  children: [
                    { label: "中文", checked: lang === "zh", fn: () => setLangState("zh") },
                    { label: "English", checked: lang === "en", fn: () => setLangState("en") },
                  ],
                },
                { separator: true },
                { label: t("menu.openSettings"), hint: "Ctrl+,", fn: () => { setSettingsTab(null); setSettingsOpen(true); } },
              ],
            },
            {
              label: t("menu.help"),
              items: [
                { label: t("menu.about"), fn: () => setAboutOpen(true) },
                { label: t("menu.helpTopics"), fn: () => setHelpOpen(true) },
              ],
            },
          ]}
        />
        <span style={{ flex: 1 }} />
        {updateAvailable && (
          <button
            className="update-hint"
            onClick={() => { void checkForUpdates(); setUpdateOpen(true); }}
            title={t("update.hasNew")}
          >
            <i className="dot" />
            {t("update.hasNew")}
          </button>
        )}
        <button
          className="btn sm icon"
          title={`${t("menu.openSettings")} Ctrl+,`}
          aria-label={t("menu.openSettings")}
          onClick={() => { setSettingsTab(null); setSettingsOpen(true); }}
        >
          <GearSix size={14} />
        </button>
        <AntdButton type="primary" icon={<Export size={14} />} onClick={() => setExportDialog(true)} style={{ display: "inline-flex", alignItems: "center", gap: 6, height: 28 }}>{t("menu.export")}</AntdButton>
        <span
          title={`${t("about.version")} ${APP_VERSION}`}
          style={{ fontFamily: "monospace", fontSize: 12, color: "var(--text-dim)", letterSpacing: "0.02em", userSelect: "none" }}
        >
          v{APP_VERSION}
        </span>
      </header>

      <div style={{ flex: 1, minHeight: 0, display: "flex", flexDirection: "column" }}>
        <div style={{ flex: 1, minHeight: 0 }}>
          <PanelContext.Provider value={panelValue}>
            <div ref={dockHostRef} className="dock-host" style={{ width: "100%", height: "100%" }}>
              <Layout
                model={model}
                factory={factory}
                onModelChange={(m) => persistLayout(m)}
              />
            </div>
          </PanelContext.Provider>
        </div>
        <div className="statusbar">
          <span className="statusbar-dot" />
          <span className="statusbar-text">{status}</span>
        </div>
      </div>

      {/* 设置弹窗(左 tab 右内容) */}
      <SettingsModal open={settingsOpen} onClose={() => setSettingsOpen(false)} initialTab={settingsTab} />

      {/* 软件更新窗口:检查结果 / 升级下载进度 / 已是最新 */}
      <AntdModal
        open={updateOpen}
        title={t("update.windowTitle")}
        footer={null}
        onCancel={() => setUpdateOpen(false)}
        width={440}
      >
        {updateChecking && <div style={{ fontSize: 12, color: "var(--text-dim)" }}>{t("update.checking")}</div>}
        {updateError && <div style={{ fontSize: 12, color: "#e5484d" }}>{updateError}</div>}
        {updateInfo && !updateChecking && updateInfo.updateAvailable && (
          <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
            <div style={{ display: "flex", flexDirection: "column", gap: 6, fontSize: 12 }}>
              <div style={{ display: "flex", justifyContent: "space-between" }}>
                <span style={{ color: "var(--text-dim)" }}>{t("update.current")}</span>
                <span style={{ fontFamily: "monospace" }}>v{updateInfo.current}</span>
              </div>
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                <span style={{ color: "var(--text-dim)" }}>{t("update.latest")}</span>
                <span style={{ display: "inline-flex", alignItems: "center", gap: 8 }}>
                  <span style={{ fontFamily: "monospace", color: "var(--primary)" }}>v{updateInfo.latest}</span>
                  <span style={{ fontSize: 10, padding: "1px 8px", borderRadius: 999, fontWeight: 600, color: "#fff", background: "var(--primary)" }}>
                    {t("update.available")}
                  </span>
                </span>
              </div>
            </div>
            {updateInfo.changes.length > 0 && (
              <div>
                <div style={{ fontSize: 12, fontWeight: 600, color: "var(--text-dim)", marginBottom: 4 }}>{t("update.releaseNotes")}</div>
                <ul style={{ margin: 0, paddingLeft: 18, fontSize: 12, lineHeight: 1.7 }}>
                  {(lang === "en" && updateInfo.changesEn.length > 0 ? updateInfo.changesEn : updateInfo.changes).map((c, i) => (
                    <li key={i}>{c}</li>
                  ))}
                </ul>
              </div>
            )}
            {updatePhase === "idle" && (
              <AntdButton type="primary" block onClick={() => void startUpgrade()} disabled={!updateInfo.downloadUrl}>
                {t("update.upgrade")}
              </AntdButton>
            )}
            {updatePhase === "downloading" && (
              <div>
                <Progress percent={updatePercent} size="small" />
                <div style={{ fontSize: 12, color: "var(--text-dim)", marginTop: 4 }}>{t("update.downloading")}</div>
              </div>
            )}
            {updatePhase === "done" && (
              <div style={{ fontSize: 12, lineHeight: 1.7 }}>
                <div style={{ color: "var(--ok)", fontWeight: 600 }}>✓ {t("update.downloaded")}</div>
                <div style={{ color: "var(--text-dim)", wordBreak: "break-all", fontFamily: "monospace", fontSize: 11 }}>{updatePath}</div>
                <div style={{ color: "var(--text-dim)" }}>{t("update.downloadedHint")}</div>
              </div>
            )}
            {updateInfo.downloadUrl && (
              <a href={updateInfo.downloadUrl} target="_blank" rel="noreferrer" style={{ fontSize: 12, color: "var(--primary)" }}>
                {t("update.gotoDownload")}
              </a>
            )}
          </div>
        )}
        {updateInfo && !updateChecking && !updateInfo.updateAvailable && (
          <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
            <div style={{ fontSize: 13, fontWeight: 600, color: "var(--ok)" }}>✓ {t("update.upToDateMsg")}</div>
            <div style={{ display: "flex", justifyContent: "space-between", fontSize: 12 }}>
              <span style={{ color: "var(--text-dim)" }}>{t("update.current")}</span>
              <span style={{ fontFamily: "monospace" }}>v{updateInfo.current}</span>
            </div>
            {updateInfo.changes.length > 0 && (
              <div>
                <div style={{ fontSize: 12, fontWeight: 600, color: "var(--text-dim)", marginBottom: 4 }}>{t("update.releaseNotes")}</div>
                <ul style={{ margin: 0, paddingLeft: 18, fontSize: 12, lineHeight: 1.7 }}>
                  {(lang === "en" && updateInfo.changesEn.length > 0 ? updateInfo.changesEn : updateInfo.changes).map((c, i) => (
                    <li key={i}>{c}</li>
                  ))}
                </ul>
              </div>
            )}
            <AntdButton onClick={() => void checkForUpdates()}>{t("update.recheck")}</AntdButton>
          </div>
        )}
      </AntdModal>

      {/* 布局方案管理弹窗 */}
      <LayoutsModal open={layoutsOpen} onClose={() => setLayoutsOpen(false)} model={model} />

      {/* 关于弹窗(结构参考 opennex 关于窗口) */}
      <AntdModal open={aboutOpen} title={null} footer={null} onCancel={() => setAboutOpen(false)} width={460}>
        <div style={{ display: "flex", flexDirection: "column", alignItems: "center", gap: 6, textAlign: "center", marginBottom: 14 }}>
          <FilmSlate size={40} />
          <div style={{ fontSize: 18, fontWeight: 700, marginTop: 4 }}>{t("about.title")}</div>
          <span style={{ fontFamily: "monospace", fontSize: 12, color: "var(--text-dim)" }}>v{APP_VERSION}</span>
          <p style={{ fontSize: 12, color: "var(--text-dim)", lineHeight: 1.8, margin: "6px 0 0" }}>{t("about.desc")}</p>
        </div>
        <div style={{ display: "flex", flexDirection: "column", gap: 2, fontSize: 12, marginBottom: 16 }}>
          <div style={{ display: "flex", justifyContent: "space-between", padding: "4px 0" }}>
            <span style={{ color: "var(--text-dim)" }}>{t("about.version")}</span>
            <span style={{ fontFamily: "monospace" }}>v{APP_VERSION}</span>
          </div>
          <div style={{ display: "flex", justifyContent: "space-between", padding: "4px 0" }}>
            <span style={{ color: "var(--text-dim)" }}>{t("about.homepage")}</span>
            <a href="https://mircut.zeadix.com" target="_blank" rel="noreferrer" style={{ color: "var(--primary)" }}>mircut.zeadix.com ↗</a>
          </div>
          <div style={{ display: "flex", justifyContent: "space-between", padding: "4px 0" }}>
            <span style={{ color: "var(--text-dim)" }}>{t("about.source")}</span>
            <a href="https://github.com/zeadix/Mircut" target="_blank" rel="noreferrer" style={{ color: "var(--primary)" }}>GitHub ↗</a>
          </div>
          <div style={{ display: "flex", justifyContent: "space-between", padding: "4px 0" }}>
            <span style={{ color: "var(--text-dim)" }}>{t("about.license")}</span>
            <span>{t("about.licenseValue")}</span>
          </div>
        </div>
        <div style={{ fontSize: 12, color: "var(--text-dim)", lineHeight: 1.8, marginBottom: 16 }}>
          <span style={{ fontWeight: 600 }}>{t("about.credits")}</span>
          <span style={{ marginLeft: 8 }}>{t("about.creditsText")}</span>
        </div>
        <div style={{ display: "flex", justifyContent: "center" }}>
          <AntdButton onClick={() => setAboutOpen(false)}>{t("about.close")}</AntdButton>
        </div>
      </AntdModal>

      {/* 使用帮助弹窗 */}
      <AntdModal open={helpOpen} title={t("help.title")} footer={null} onCancel={() => setHelpOpen(false)} width={540}>
        <div style={{ display: "flex", flexDirection: "column", gap: 14, fontSize: 12, lineHeight: 1.85 }}>
          <div>
            <div style={{ fontWeight: 600, marginBottom: 4 }}>{t("help.quick")}</div>
            <div style={{ color: "var(--text-dim)", whiteSpace: "pre-line" }}>{t("help.quickSteps")}</div>
          </div>
          <div>
            <div style={{ fontWeight: 600, marginBottom: 4 }}>{t("help.keys")}</div>
            <div style={{ color: "var(--text-dim)", whiteSpace: "pre-line", fontFamily: "monospace", fontSize: 11.5 }}>{t("help.keysRows")}</div>
          </div>
          <div>
            <div style={{ fontWeight: 600, marginBottom: 4 }}>{t("help.ai")}</div>
            <div style={{ color: "var(--text-dim)" }}>{t("help.aiText")}</div>
          </div>
          <div>
            <div style={{ fontWeight: 600, marginBottom: 4 }}>{t("help.feedback")}</div>
            <div style={{ color: "var(--text-dim)" }}>
              {t("help.feedbackText")}{" "}
              <a href="https://github.com/zeadix/Mircut/issues" target="_blank" rel="noreferrer" style={{ color: "var(--primary)" }}>GitHub Issues ↗</a>
            </div>
          </div>
        </div>
      </AntdModal>

      {/* 导出操作窗口(所有导出配置集中于此) */}
      {exportDialog && doc && (
        <ExportDialog doc={doc} fps={fps} onClose={() => setExportDialog(false)} onStatus={setStatus} />
      )}

      {/* 预览音频监听(隐藏 <video> 混音,与导出混音语义对齐) */}
      <AudioBus doc={doc} playing={playing} playheadRef={playheadRef} />
    </div>
    </ClickSpark>
    </ConfigProvider>
  );
}
