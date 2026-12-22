import { create } from "zustand";
import * as api from "./api";

import type { Document } from "./types";

/**
 * 编辑器全局状态(Zustand):文档真值 + 选中 + 播放控制。
 * 目标:
 * - 消除 App->Timeline/Preview/Inspector 的选中态穿透传参
 * - 合并同时在途的读取，等待最新工程到达后再完成 refresh
 * - 播放头保持 ref 直写 + 5Hz 低频 state(渲染性能不回退)
 */
interface EditorState {
  doc: Document | null;
  selected: string[];
  playing: boolean;
  playSpeed: number;
  playhead: number;
  status: string;
  /// 是否正在从后端拉取文档(防并发)。
  refreshing: boolean;
  /// 正在编辑的文字片段 id(双击预览文字/时间轴文字块进入;null = 未在编辑)。
  /// 选中该片段并聚焦属性面板文字编辑区。
  editingTextClipId: string | null;

  setDoc: (d: Document | null) => void;
  setPlaying: (p: boolean) => void;
  setPlaySpeed: (s: number) => void;
  setPlayhead: (t: number) => void;
  setStatus: (msg: string) => void;
  /// 进入/退出文字编辑模式(自动选中该片段)。
  beginTextEdit: (clipId: string | null) => void;

  /// 单选(plain=替换,additive=切换增减)。
  selectClip: (clipId: string, additive?: boolean) => void;
  /// 批量设置选中(框选/清空)。
  selectMany: (clipIds: string[]) => void;
  /// 移除选中(删除片段后清理)。
  pruneSelected: (validIds: Set<string>) => void;

  /// 拉取最新文档并归一化 File 轨 lane。
  refresh: () => Promise<void>;
}

/// 归一化:文件轨上 lane 缺失的旧片段视为视频块(渲染/命中一致)。
export function normalizeDocForTest(d: Document): Document {
  return normalizeDoc(d);
}

export function normalizeDoc(d: Document): Document {
  for (const c of d.clips) {
    const track = d.tracks.find((t) => t.id === c.track_id);
    if (track?.kind === "File" && (c.lane === null || c.lane === undefined)) {
      c.lane = "Video";
    }
  }
  return d;
}

let currentRefresh: Promise<void> | null = null;
let refreshQueued = false;

export const useEditor = create<EditorState>((set) => ({
  doc: null,
  selected: [],
  playing: false,
  playSpeed: 1,
  playhead: 0,
  status: "",
  refreshing: false,
  editingTextClipId: null,

  setDoc: (d) => set({ doc: d }),
  setPlaying: (p) => set({ playing: p }),
  setPlaySpeed: (s) => set({ playSpeed: s }),
  setPlayhead: (t) => set({ playhead: Math.max(0, t) }),
  setStatus: (status) => set({ status }),

  beginTextEdit: (clipId) =>
    set((s) => {
      if (clipId && s.selected.length === 1 && s.selected[0] === clipId) {
        return { editingTextClipId: clipId };
      }
      return clipId ? { editingTextClipId: clipId, selected: [clipId] } : { editingTextClipId: null };
    }),

  selectClip: (clipId, additive = false) =>
    set((s) =>
      additive
        ? {
            selected: s.selected.includes(clipId)
              ? s.selected.filter((id) => id !== clipId)
              : [...s.selected, clipId],
          }
        : s.selected[0] === clipId && s.selected.length === 1
          ? s
          : { selected: [clipId] }
    ),

  selectMany: (clipIds) => set({ selected: clipIds }),

  pruneSelected: (validIds) =>
    set((s) => {
      const next = s.selected.filter((id) => validIds.has(id));
      return next.length === s.selected.length ? s : { selected: next };
    }),

  refresh: () => {
    if (currentRefresh) {
      refreshQueued = true;
      return currentRefresh;
    }
    // 同一时刻只发一个 IPC。若等待中发生新修改，丢弃过期结果并立即补读。
    // 所有调用者都等待最后一次读取，撤销后可立刻继续修剪。
    currentRefresh = Promise.resolve().then(async () => {
      set({ refreshing: true });
      try {
        do {
          refreshQueued = false;
          let latest: Document;
          try {
            latest = await api.getDocument();
          } catch {
            // 读取失败保留原工程，新排队的修改仍需重试。
            continue;
          }
          if (refreshQueued) continue;
          const doc = normalizeDoc(latest);
          const valid = new Set(doc.clips.map(c => c.id));
          set(state => {
            const remaining = state.selected.filter(id => valid.has(id));
            return { doc, selected: remaining.length === state.selected.length ? state.selected : remaining };
          });
        } while (refreshQueued);
      } finally {
        currentRefresh = null;
        set({ refreshing: false });
      }
    });
    return currentRefresh;
  },
}));
