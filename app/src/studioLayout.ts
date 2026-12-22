// 只保存窗口偏好。工程、选区、播放头和自由停靠布局各自独立。
export const studioDefaults = {
  pinned: false,
  collapsed: false,
  library: 32,
  compactLibrary: 24,
  inspector: 23,
  assistant: 30,
  timeline: 34,
};
export type StudioLayout = typeof studioDefaults;
export type StudioSize = Exclude<keyof StudioLayout, "pinned" | "collapsed">;
const key = "mircut-studio-layout-v1";

export function restoreStudioLayout(): StudioLayout {
  const prefs = { ...studioDefaults };
  try {
    const saved = JSON.parse(localStorage.getItem(key) || "{}");
    prefs.pinned = saved?.pinned === true;
    prefs.collapsed = saved?.collapsed === true;
    for (const field of ["library", "compactLibrary", "inspector", "assistant", "timeline"] as const) {
      const value = saved?.[field];
      if (Number.isFinite(value) && value >= 10 && value <= 70) prefs[field] = field === "timeline" ? clamp(value, 25, 60) : value;
    }
  } catch { /* 存储不可用或 JSON 损坏时使用默认值 */ }
  return prefs;
}
export function saveStudioLayout(prefs: StudioLayout) {
  try { localStorage.setItem(key, JSON.stringify(prefs)); } catch { /* 隐私模式 */ }
}

const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(value, max));

// CSS 网格里每条竖向分隔线占 10px。缩小窗口只限制当前显示尺寸，不覆盖用户保存的比例。
export function studioWidths(width: number, prefs: StudioLayout, left: boolean) {
  const minPlayer = Math.min(356, width * .37);
  const available = width - minPlayer - 10;
  const key = prefs.pinned ? "compactLibrary" : "library";
  const minLeft = Math.min(prefs.pinned ? 250 : 286, width * .31);
  const minRight = Math.min(264, width * .30);
  const maxLeft = Math.min(width * .48, available - (prefs.pinned ? minRight + 10 : 0));
  const library = clamp(width * prefs[key] / 100, minLeft, maxLeft);
  const maxRight = Math.min(width * .45, available - (left ? library + 10 : 0));
  const inspector = clamp(width * prefs.inspector / 100, minRight, maxRight);
  const bounds = (field: StudioSize, min: number, max: number, px: number) => ({
    field, min: Math.round(min / width * 100), max: Math.round(max / width * 100),
    value: Math.round(px / width * 100), px: Math.round(px),
  });
  const aiMin = Math.min(324, width * .37);
  return {
    library: bounds(key, minLeft, maxLeft, library),
    inspector: bounds("inspector", minRight, maxRight, inspector),
    assistant: bounds("assistant", aiMin, width * .46, clamp(width * prefs.assistant / 100, aiMin, width * .46)),
  };
}
