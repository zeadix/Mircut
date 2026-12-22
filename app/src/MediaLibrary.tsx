import MEDIA_EXTS from "./mediaExtensions.json";
import { memo, useEffect, useMemo, useRef, useState } from "react";
import * as api from "./api";
import type { Document } from "./types";
import MiniWaveform from "./MiniWaveform";
import TransPreview from "./TransPreview";
import PopupPortal from "./PopupPortal";
import {
  FolderOpen, MagnifyingGlass, Star, X, VideoCamera, MusicNotes, Image as Picture,
  Plus,
  SquaresFour,
  Rows,
  ListDashes,
  GridFour,
  File as FileIcon,
  DotsThreeOutlineVertical,
} from "@phosphor-icons/react";
import FadeContent from "./bits/FadeContent";
import { Dropdown, Modal } from "antd";
import type { MenuProps } from "antd";

interface Props {
  studio?: boolean;
  music?: boolean;
  previewPath?: string;
  onClose?: () => void;
  onStatus?: (message: string) => void;
  doc: Document;
  thumbs: Record<string, string>;
  waveforms: Record<string, number[]>;
  onPickFolder: () => void;
  onImportFiles: (files: FileList | null) => void;
  onImportFolder: () => void;
  onDragKind: (k: "video" | "audio") => void;
  /// 拖拽开始(id)/结束(null)上报:时间轴据此显示块状落点轮廓
  onDragAsset?: (assetId: string | null) => void;
  onAssetPreview: (p: { path: string; secs: number }) => void;
  onAddToTimeline: (assetId: string | string[]) => void;
  onImportPack: () => void;
  onApplyPackItem: (packId: string, item: Record<string, unknown>, kind: string) => void;
  onRefresh: () => Promise<void>;
  /// 从列表移除素材(可撤销)/ 删除素材磁盘文件(不可撤销)。
  onRemoveAsset: (assetId: string) => void;
  onDeleteAssetFile: (assetId: string) => void;
  /// 按住空格手型拖拽滚动列表。
  spaceHeld?: boolean;
}

type MediaView = "grid" | "cards" | "list" | "compact";

function mediaKind(a: { path: string; has_video: boolean; has_audio: boolean }): "video" | "audio" | "image" | "other" {
  const ext = a.path.split(".").pop()?.toLowerCase() ?? "";
  if (MEDIA_EXTS.image.includes(ext) || ext === "svg") return "image";
  if (a.has_video) return "video";
  if (a.has_audio) return "audio";
  return "other";
}

/** 媒体库(左栏):导入(文件/文件夹)/分类浏览/搜索/四种排列形态/素材卡片。 */
function MediaLibraryInner({
  studio, music, previewPath, onClose, onStatus,
  doc,
  thumbs,
  waveforms,
  onPickFolder,
  onImportFiles,
  onImportFolder,
  onDragKind,
  onDragAsset,
  onAssetPreview,
  onAddToTimeline,
  onImportPack,
  onApplyPackItem,
  onRefresh,
  onRemoveAsset,
  onDeleteAssetFile,
  spaceHeld = false,
}: Props) {
  const [dialogs, dialogHost] = Modal.useModal();
  const [importMenu, setImportMenu] = useState(false);
  const importBtnRef = useRef<HTMLButtonElement>(null);
  /// 内容排列形态:grid 平铺 / cards 卡片列表 / list 文件名列表 / compact 密集。
  const [mediaView, setMediaView] = useState<MediaView>(() => {
    const v = localStorage.getItem("veditor-media-view");
    return v === "cards" || v === "list" || v === "compact" ? (v as MediaView) : "grid";
  });
  useEffect(() => {
    localStorage.setItem("veditor-media-view", mediaView);
  }, [mediaView]);
  const [category, setMediaCat] = useState<
    "all" | "video" | "audio" | "image" | "templates" | "favorites"
  >("all");
  const mediaCat = music ? "audio" : category;
  const searchButton = useRef<HTMLButtonElement>(null);
  const [searchOpen, setSearchOpen] = useState(false);
  const [savingStar, setSavingStar] = useState(false);
  async function favorite(asset: Document["assets"][number]) {
    const tags = asset.tags ?? [];
    setSavingStar(true);
    try {
      const next = tags.includes("收藏") ? tags.filter(t => t !== "收藏") : [...tags, "收藏"];
      if (!await api.setAssetMeta(asset.id, asset.name ?? null, next)) throw Error("无法更新收藏");
      await onRefresh();
    } catch (error) { onStatus?.(String(error)); }
    finally { setSavingStar(false); }
  }
  /// 素材包(模板分类用)。
  const [packs, setPacks] = useState<api.PackInfo[]>([]);
  /// 切到模板分类时加载/刷新素材包。
  useEffect(() => {
    if (mediaCat !== "templates") return;
    let on = true;
    api.listPacks().then((p) => { if (on) setPacks(p); }).catch(() => {});
    return () => {
      on = false;
    };
  }, [mediaCat]);
  const [mediaQuery, setMediaQuery] = useState("");
  /// 搜索防抖:每敲一个字符全量过滤+重渲卡顿,150ms 合并。
  const [mediaQueryDebounced, setMediaQueryDebounced] = useState("");
  useEffect(() => {
    const id = setTimeout(() => setMediaQueryDebounced(mediaQuery), 150);
    return () => clearTimeout(id);
  }, [mediaQuery]);
  const [editingAsset, setEditingAsset] = useState<string | null>(null);
  const [assetDraft, setAssetDraft] = useState({ name: "", tags: "" });
  /// 卡片右下角竖三点菜单(锚点按素材 id 记录)。
  const [assetMenuFor, setAssetMenuFor] = useState<string | null>(null);
  const assetMenuRef = useRef<HTMLButtonElement>(null);
  const [assetMenuPos, setAssetMenuPos] = useState<{ id: string; x: number; y: number } | null>(null);
  /// 素材多选(Ctrl/Shift 点击;批量上轨用)。
  const [mediaSel, setMediaSel] = useState<Set<string>>(new Set());
  const fileRef = useRef<HTMLInputElement>(null);
  const KIND_LABEL: Record<string, string> = {
    stickers: "贴纸",
    "text-styles": "文字样式",
    "subtitle-styles": "字幕样式",
    filters: "滤镜",
    transitions: "转场",
  };

  /// 过滤后的素材列表(分类 + 防抖后的搜索词)。
  const visibleAssets = useMemo(
    () =>
      doc.assets.filter((a) => {
        if (mediaCat !== "all") {
          const kind = mediaKind(a);
          if (mediaCat === "favorites" && !a.tags?.includes("收藏")) return false;
          if (mediaCat === "audio" && !(kind === "audio" || (a.tags ?? []).includes("音乐"))) return false;
          if (mediaCat === "video" && kind !== "video") return false;
          if (mediaCat === "image" && kind !== "image") return false;
        }
        if (music || !mediaQueryDebounced.trim()) return true;
        const q = mediaQueryDebounced.trim().toLowerCase();
        return (
          a.path.toLowerCase().includes(q) ||
          (a.name ?? "").toLowerCase().includes(q) ||
          (a.tags ?? []).some((t) => t.toLowerCase().includes(q))
        );
      }),
    [doc.assets, mediaCat, mediaQueryDebounced, music]
  );

  /// 渐进渲染:数百素材时先渲染前 120 张,「显示更多」按需追加。
  const [renderLimit, setRenderLimit] = useState(120);
  useEffect(() => {
    setRenderLimit(120);
  }, [mediaCat, mediaQueryDebounced]);
  const shownAssets = visibleAssets.slice(0, renderLimit);

  /// 文件大小展示(0/缺省 = 未知)。
  function fmtSize(n?: number): string {
    if (!n) return "—";
    if (n < 1024) return `${n} B`;
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
    if (n < 1024 ** 3) return `${(n / 1024 / 1024).toFixed(1)} MB`;
    return `${(n / 1024 ** 3).toFixed(2)} GB`;
  }
  /// 文本素材(txt/srt/ass 等文本文件,拖入轨道生成文字块)。
  const isTextAsset = (a: { path: string }): boolean => {
    const ext = a.path.split(".").pop()?.toLowerCase() ?? "";
    return ["txt", "srt", "ass", "md", "lrc"].includes(ext);
  };
  /// 是否显示时长秒数:视频/音频显示;图片/文本不显示。
  const showDuration = (a: { has_video: boolean; has_audio: boolean; path: string }): boolean =>
    !isTextAsset(a) && mediaKind(a) !== "image" && (a.has_video || a.has_audio);

  function durationLabel(duration: number) {
    if (!studio) return duration.toFixed(1) + "s";
    if (duration < 1) return duration.toFixed(2) + "s";
    const seconds = Math.round(duration);
    return String(Math.floor(seconds / 60)).padStart(2, "0") + ":" + String(seconds % 60).padStart(2, "0");
  }

  /// 类型图标色:视频绿 / 音频蓝 / 其他灰(与拖拽虚影配色一致)。
  function kindColor(a: { has_video: boolean; has_audio: boolean }): string {
    return a.has_video ? "#5f9e73" : a.has_audio ? "#5f83b8" : "#8b93a1";
  }
  /// 拖拽公共处理(卡片/列表/紧凑三视图共用;含虚影跟随图)。
  function mediaDragStart(a: { id: string; has_video: boolean }) {
    return (e: React.DragEvent) => {
      e.dataTransfer.setData("application/x-veditor-asset", a.id);
      onDragKind(a.has_video ? "video" : "audio");
      onDragAsset?.(a.id);
      try {
        let ghost = document.getElementById("veditor-drag-ghost") as HTMLDivElement | null;
        if (!ghost) {
          ghost = document.createElement("div");
          ghost.id = "veditor-drag-ghost";
          document.body.appendChild(ghost);
        }
        const isAudio = !a.has_video;
        ghost.style.cssText =
          "position:fixed;left:-1000px;top:-1000px;width:140px;height:84px;" +
          "border:2px dashed " +
          (isAudio ? "#5f83b8" : "#5f9e73") +
          ";border-radius:8px;background:rgba(126,217,87,0.12);" +
          "display:flex;align-items:center;justify-content:center;" +
          `color:${isAudio ? "#5f83b8" : "#5f9e73"};font-size:11px;`;
        ghost.textContent = isAudio ? "音频块" : "视频块";
        e.dataTransfer.setDragImage(ghost, 70, 42);
      } catch {
        /* setDragImage 不可用时回退默认跟随 */
      }
      e.dataTransfer.effectAllowed = "copy";
    };
  }

  function onCardClick(e: React.MouseEvent, assetId: string, path: string, secs: number) {
    if (e.ctrlKey || e.metaKey || e.shiftKey) {
      e.stopPropagation();
      setMediaSel((prev) => {
        const next = new Set(prev);
        if (next.has(assetId)) next.delete(assetId);
        else next.add(assetId);
        return next;
      });
      return;
    }
    onAssetPreview({ path, secs });
  }

  async function onBatchAddToTimeline() {
    onAddToTimeline([...mediaSel]);
    setMediaSel(new Set());
  }

  /// 打开素材编辑浮动窗(独立于面板的 Modal)。
  function openAssetEdit(a: { id: string; name?: string | null; tags?: string[] }) {
    setEditingAsset(a.id);
    setAssetDraft({ name: a.name ?? "", tags: (a.tags ?? []).join(", ") });
  }

  /// 保存编辑浮窗。
  async function saveAssetEdit() {
    if (!editingAsset) return;
    const saved = await api.setAssetMeta(
      editingAsset,
      assetDraft.name.trim() || null,
      assetDraft.tags.split(/[,，]/).map((t) => t.trim()).filter(Boolean)
    );
    if (!saved) { onStatus?.("素材已不存在，无法保存修改"); return; }
    setEditingAsset(null);
    await onRefresh();
  }

  /// 行内交互 props(卡片/列表/紧凑共用)。
  const rowHandlers = (a: { id: string; path: string; has_video: boolean; duration_secs: number }) => ({
    draggable: true,
    onDragStart: mediaDragStart(a),
    onDragEnd: () => onDragAsset?.(null),
    tabIndex: 0,
    onKeyDown: (e: React.KeyboardEvent) => {
      if (e.target !== e.currentTarget || (e.key !== "Enter" && e.key !== " ")) return;
      e.preventDefault();
      e.stopPropagation();
      if (e.repeat) return;
      if (e.key === "Enter") onAddToTimeline(a.id);
      else onAssetPreview({ path: a.path, secs: a.duration_secs / 2 });
    },
    onDoubleClick: (e: React.MouseEvent) => {
      if (!(e.target as HTMLElement).closest("button")) onAddToTimeline(a.id);
    },
    onClick: (e: React.MouseEvent) => onCardClick(e, a.id, a.path, a.duration_secs / 2),
    title: "单击或空格预览，双击或回车加入时间轴，Ctrl / Shift 多选",
  });

  const starButton = (a: Document["assets"][number]) => studio && (
    <button className="btn icon sm media-star" disabled={savingStar}
          aria-pressed={a.tags?.includes("收藏") ?? false} aria-label={`收藏 ${a.name || a.path.split(/[\\/]/).pop()}`}
          title={a.tags?.includes("收藏") ? "取消收藏" : "收藏素材"}
          onClick={e => { e.stopPropagation(); if(e.detail <= 1) void favorite(a); }}>
          <Star weight={a.tags?.includes("收藏") ? "fill" : "regular"}/>
        </button>
  );

  /// 文件名列表行:左 = 类型图标 + 文件名(超长在大小前截断加…),右 = 大小。
  const listRow = (a: (typeof shownAssets)[number]) => {
    const selected = mediaSel.has(a.id);
    return (
      <div
        key={a.id}
        className="media-list-row"
        {...rowHandlers(a)}
        style={{
          borderColor: selected ? "var(--primary)" : undefined,
          background: selected ? "var(--primary-dim)" : undefined,
        }}
      >
        <FileIcon size={14} weight="fill" style={{ color: kindColor(a), flexShrink: 0 }} />
        <span className="media-list-name">{a.name ?? a.path.split(/[\\/]/).pop()}</span>
        <span style={{ flexShrink: 0, color: "var(--text-dim)", fontSize: 11 }}>
          {showDuration(a) ? `${a.duration_secs.toFixed(1)}s` : ""}
        </span>
        <span className="media-list-size">{fmtSize(a.size_bytes)}</span>
        {starButton(a)}
        <button
          className="btn sm"
          style={{ padding: "0 4px", flexShrink: 0, opacity: 0.7 }}
          title="编辑素材(名称/标签)"
          onClick={(e) => {
            e.stopPropagation();
            openAssetEdit(a);
          }}
        >
          ✎
        </button>
      </div>
    );
  };

  /// 密集形态:小缩略图(或类型图标)+ 单行文件名,收窄自适应多显示。
  const compactCell = (a: (typeof shownAssets)[number]) => (
    <div
      key={a.id}
      className="media-compact-cell"
      {...rowHandlers(a)}
      style={{ borderColor: mediaSel.has(a.id) ? "var(--primary)" : undefined }}
    >
      {a.has_video && thumbs[a.id] ? (
        <img
          src={thumbs[a.id]}
          style={{ width: "100%", height: 40, objectFit: "cover", borderRadius: 4, display: "block" }}
        />
      ) : (
        <div style={{ height: 40, display: "flex", alignItems: "center", justifyContent: "center" }}>
          <FileIcon size={22} weight="fill" style={{ color: kindColor(a) }} />
        </div>
      )}
      {starButton(a)}
      <span className="media-compact-name">{a.name ?? a.path.split(/[\\/]/).pop()}</span>
    </div>
  );

  /// 平铺/卡片:完整缩略图卡片(现有形态;React Bits · FadeContent 渐入)。
  const mediaCard = (a: (typeof shownAssets)[number]) => (
    <FadeContent key={a.id}>
    <div
      className="asset-card"
      data-previewing={previewPath === a.path}
      {...rowHandlers(a)}
      style={{
        cursor: "grab",
        borderColor: mediaSel.has(a.id) ? "var(--primary)" : undefined,
        outline: mediaSel.has(a.id) ? "1px solid var(--primary)" : undefined,
      }}
    >
      {/* 统一 16:9 缩略图(裁切填充;时长角标) */}
      <div className="media-thumb">
        {!a.has_video && a.has_audio ? (
          <MiniWaveform peaks={waveforms[a.id] ?? []} />
        ) : thumbs[a.id] ? (
          <img src={thumbs[a.id]} alt={a.name ?? a.path} />
        ) : (
          <div className="media-thumb-ph">
            {isTextAsset(a) ? "文本" : a.has_video ? "视频" : "音频"}
          </div>
        )}
        {starButton(a)}
        <button className="btn icon sm media-add" title="加入时间轴"
          aria-label={`加入时间轴 ${a.name || a.path.split(/[\\/]/).pop()}`}
          onClick={(e) => {
            e.stopPropagation();
            if (e.detail <= 1) onAddToTimeline(a.id);
          }}>
          <Plus size={14} weight="bold" />
        </button>
        {showDuration(a) && <span className="media-dur">{durationLabel(a.duration_secs)}</span>}
      </div>
      {/* 文件名只占一行，悬停可读完整名称。 */}
      <div className="media-name" title={a.name ?? a.path}>
        {studio && (isTextAsset(a) ? <FileIcon /> : mediaKind(a)==="image" ? <Picture /> : a.has_video ? <VideoCamera /> : <MusicNotes />)}
        <span>{a.name ?? a.path.split(/[\\/]/).pop()}</span>
      </div>
      <div className="media-meta">
        <span>{(a.tags ?? []).length > 0 ? a.tags!.join(" ") : isTextAsset(a) ? "文本" : a.has_video ? (a.width ? `${a.width}×${a.height}` : "视频") : "音频"}</span>
        <Dropdown
          trigger={["click"]}
          placement="bottomRight"
          menu={{
            items: [
              { key: "edit", label: "编辑" },
              { key: "remove", label: "从列表中删除" },
              { type: "divider" },
              { key: "delfile", label: "删除文件", danger: true },
            ],
            onClick: ({ key, domEvent }: { key: string; domEvent: { stopPropagation: () => void } }) => {
              domEvent.stopPropagation();
              if (key === "edit") openAssetEdit(a);
              if (key === "remove") void onRemoveAsset(a.id);
              if (key === "delfile")
                dialogs.confirm({
                  title: "删除文件",
                  content: `将从磁盘永久删除「${a.name || a.path}」,此操作不可撤销。`,
                  okText: "删除",
                  okButtonProps: { danger: true },
                  cancelText: "取消",
                  maskClosable: true,
                  onOk: () => onDeleteAssetFile(a.id),
                });
            },
          }}
        >
          <button
            className="btn icon sm"
            style={{ fontSize: 10, flexShrink: 0 }}
            title="素材操作:编辑 / 从列表中删除 / 删除文件"
            onClick={(e) => e.stopPropagation()}
          >
            <DotsThreeOutlineVertical size={12} weight="fill" />
          </button>
        </Dropdown>
      </div>
    </div>
    </FadeContent>
  );

  return (
    <aside
      className={music ? "media-library music-library" : "media-library"} style={{ cursor: spaceHeld ? "grab" : undefined }}
      onPointerDown={(e) => {
        if (!spaceHeld || e.button !== 0) return;
        const el = (studio && e.currentTarget.querySelector<HTMLElement>(".media-results")) || e.currentTarget;
        const sx = e.clientX;
        const sy = e.clientY;
        const st = el.scrollTop;
        const sl = el.scrollLeft;
        el.setPointerCapture(e.pointerId);
        const move = (ev: PointerEvent) => {
          el.scrollTop = st - (ev.clientY - sy);
          el.scrollLeft = sl - (ev.clientX - sx);
        };
        const up = () => {
          el.removeEventListener("pointermove", move);
          el.removeEventListener("pointerup", up);
        };
        el.addEventListener("pointermove", move);
        el.addEventListener("pointerup", up);
      }}
    >
      {dialogHost}
      <div className="media-actions">
        {studio && <>
          <h2>{music ? "音乐" : "项目素材"}{mediaCat !== "templates" && <span className="media-count">{visibleAssets.length}</span>}</h2>
          {!music && <button ref={searchButton} className="btn icon" title="搜索素材" aria-label="搜索素材" aria-expanded={searchOpen}
            onClick={() => { if (searchOpen) setMediaQuery(""); setSearchOpen(!searchOpen); }}><MagnifyingGlass/></button>}
        </>}
        <button
          ref={importBtnRef}
          className="btn"
          title="导入媒体:选择文件(可多选)或文件夹(递归批量)"
          onClick={() => setImportMenu((v) => !v)}
        >
          <Plus size={14} /> 导入
        </button>
        <PopupPortal open={importMenu} onClose={() => setImportMenu(false)} anchorRef={importBtnRef} minWidth={190}>
          <button
            className="btn"
            style={{ width: "100%", justifyContent: "flex-start" }}
            title="选择一个或多个媒体文件"
            onClick={() => {
              setImportMenu(false);
              onPickFolder();
            }}
          >
            文件…(可多选)
          </button>
          <button
            className="btn"
            style={{ width: "100%", justifyContent: "flex-start", marginTop: 4 }}
            title="选择文件夹,递归批量导入(已导入自动跳过)"
            onClick={() => {
              setImportMenu(false);
              onImportFolder();
            }}
          >
            文件夹…(递归批量)
          </button>
        </PopupPortal>
        {studio && <button className="btn icon" aria-label="收起素材库" title="收起素材库" onClick={onClose}><X/></button>}
      </div>
      <div className="media-categories">
        {!music && ([
          ["all", "全部"], ["video", "视频"], ["image", "图片"], ["audio", "音频"],
          ["favorites", "收藏"], ["templates", "模板"],
        ] as const).map(([k, label]) => (
          <button key={k} className={`btn sm${mediaCat===k?" on":""}`}
            aria-pressed={mediaCat===k} onClick={()=>setMediaCat(k)}>
            {k==="favorites" && <Star/>}{label}
          </button>
        ))}
        {music && <span>项目中的音频</span>}
      </div>
      {(!music && (searchOpen || !studio)) && <input className="ti media-search" autoFocus={studio}
        aria-label="搜索素材" placeholder="搜索素材名称或标签" value={mediaQuery}
        onChange={e=>setMediaQuery(e.target.value)}
        onKeyDown={e=>{if(e.key==="Escape"){setMediaQuery("");setSearchOpen(false);searchButton.current?.focus();}}}/>}
      <div className="media-views">
        {mediaSel.size > 0 && (
          <button
            className="btn"
            title="批量上轨(追加到播放头后)"
            onClick={onBatchAddToTimeline}
          >
            ⤒ {mediaSel.size}
          </button>
        )}
        {/* 排列形态按钮组:平铺 / 卡片 / 文件名列表 / 密集 */}
        <div className="seg-group" role="group" title="内容排列方式">
          {([
            ["grid", <SquaresFour size={13} key="i" />, "平铺(缩略图网格)"],
            ["cards", <Rows size={13} key="i" />, "卡片列表(单列)"],
            ["list", <ListDashes size={13} key="i" />, "文件名列表(含大小)"],
            ["compact", <GridFour size={13} key="i" />, "密集(小图标,尽量多显示)"],
          ] as const).map(([v, icon, tip]) => (
            <button
              key={v}
              className={`seg-btn${mediaView === v ? " on" : ""}`}
              title={tip} aria-label={tip}
              aria-pressed={mediaView === v}
              onClick={() => setMediaView(v)}
            >
              {icon}
            </button>
          ))}
        </div>
        <input
          ref={fileRef}
          type="file"
          multiple
          style={{ display: "none" }}
          onChange={(e) => onImportFiles(e.target.files)}
        />
      </div>
      <div className="media-results">
        {mediaCat !== "templates" && !shownAssets.length && <p className="media-empty">
          {mediaQueryDebounced && !music ? "没有匹配的素材" : mediaCat === "favorites" ? "点击缩略图上的星标收藏素材" :
            music ? "导入音频文件后，点加号加入时间轴。" : "点击「导入」添加素材"}
        </p>}
        {mediaCat === "templates" ? (
          <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
            <button
              className="btn"
              onClick={async () => {
                await onImportPack();
                try {
                  setPacks(await api.listPacks());
                } catch {
                  /* 列表刷新失败不阻塞 */
                }
              }}
            >
              导入素材包…
            </button>
            {packs.length === 0 && (
              <div style={{ color: "var(--text-dim)", fontSize: 11 }}>
                暂无素材包:~/.veditor/packs 或点上方导入
              </div>
            )}
            {packs.map((p) => (
              <div key={p.id} className="asset-card">
                <div style={{ fontSize: 11, color: "var(--text)", marginBottom: 4 }}>
                  {p.name}
                  <span style={{ color: "var(--text-dim)", marginLeft: 6 }}>
                    {KIND_LABEL[p.kind] ?? p.kind} · {p.items.length}
                  </span>
                </div>
                <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr 1fr", gap: 4 }}>
                  {p.items.map((it, i) => {
                    const item = it as Record<string, unknown>;
                    const st = item.style as Record<string, unknown> | undefined;
                    if (p.kind === "transitions") {
                      return (
                        <TransPreview
                          key={i}
                          kind={String(item.kind ?? item.id ?? "fade")}
                          label={`${String(item.name ?? "")} - 转场预览`}
                          size={84}
                        />
                      );
                    }
                    return (
                      <div
                        key={i}
                        draggable
                        onDragStart={(e) => {
                          e.dataTransfer.setData(
                            "application/x-veditor-pack-item",
                            JSON.stringify({ packId: p.id, item, kind: p.kind })
                          );
                          e.dataTransfer.effectAllowed = "copy";
                        }}
                        onClick={() => onApplyPackItem(p.id, item, p.kind)}
                        title={`${String(item.name ?? "")} - 拖到时间轴放置(3s)/单击应用到播放头`}
                        style={{
                          cursor: "grab",
                          borderRadius: "var(--radius-ctl)",
                          border: "1px solid var(--border)",
                          height: 52,
                          display: "flex",
                          alignItems: "flex-end",
                          background:
                            p.kind === "text-styles" || p.kind === "subtitle-styles"
                              ? String(st?.color ?? "#ffffff")
                              : p.kind === "filters"
                                ? "linear-gradient(135deg,#355,#577)"
                                : "var(--surface)",
                          borderLeft: `6px solid ${String(st?.outline ?? "#000000")}`,
                          padding: 2,
                        }}
                      >
                        <span
                          style={{
                            fontSize: 9,
                            color: "var(--text)",
                            background: "rgba(0,0,0,0.45)",
                            borderRadius: "var(--radius-ctl)",
                            padding: "0 4px",
                            maxWidth: "100%",
                            overflow: "hidden",
                            textOverflow: "ellipsis",
                            whiteSpace: "nowrap",
                          }}
                        >
                          {String(item.name ?? "")}
                        </span>
                      </div>
                    );
                  })}
                </div>
              </div>
            ))}
          </div>
        ) : mediaView === "list" ? (
          <div className="media-list">
            {shownAssets.map((a) => listRow(a))}
          </div>
        ) : mediaView === "compact" ? (
          <div className="media-compact">
            {shownAssets.map((a) => compactCell(a))}
          </div>
        ) : (
          <div className={mediaView === "grid" ? "media-grid" : "media-cards"}>
            {shownAssets.map((a) => mediaCard(a))}
          </div>
        )}
        {mediaCat !== "templates" && visibleAssets.length > shownAssets.length && (
          <button className="btn" onClick={() => setRenderLimit(v => v + 120)} title="渲染更多素材卡片">
            显示更多(还有 {visibleAssets.length - shownAssets.length} 个)
          </button>
        )}
      </div>
      {/* 素材编辑浮动窗(独立于面板的 Modal) */}
      <Modal
        open={!!editingAsset}
        title="编辑素材"
        okText="保存"
        cancelText="取消"
        width={380}
        onOk={() => void saveAssetEdit()}
        onCancel={() => setEditingAsset(null)}
        destroyOnHidden
      >
        <div style={{ display: "flex", flexDirection: "column", gap: 10, paddingTop: 4 }}>
          <label style={{ display: "flex", flexDirection: "column", gap: 4 }}>
            <span style={{ fontSize: 11, color: "var(--text-dim)" }}>显示名(空 = 文件名)</span>
            <input
              className="ti"
              value={assetDraft.name}
              onChange={(e) => setAssetDraft({ ...assetDraft, name: e.target.value })}
            />
          </label>
          <label style={{ display: "flex", flexDirection: "column", gap: 4 }}>
            <span style={{ fontSize: 11, color: "var(--text-dim)" }}>标签(逗号分隔)</span>
            <input
              className="ti"
              value={assetDraft.tags}
              onChange={(e) => setAssetDraft({ ...assetDraft, tags: e.target.value })}
            />
          </label>
        </div>
      </Modal>
    </aside>
  );
}

/// memo:播放期面板包装层随 Context 重渲染,props 不变则整体跳过。
const MediaLibrary = memo(MediaLibraryInner);
export default MediaLibrary;
