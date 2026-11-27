/**
 * 布局方案(多套工作区布局):保存/切换/删除/导入导出。
 * - 当前生效布局:veditor-dock-layout(localStorage,兼容旧入口)
 * - 已保存方案:veditor-layout-presets(localStorage JSON)
 * - 激活方案名:veditor-layout-active
 * 文件格式:.velayout.json(文本 JSON,含 app/type/version 元信息)
 */

export const LAYOUT_PRESETS_KEY = "veditor-layout-presets";
export const LAYOUT_ACTIVE_KEY = "veditor-layout-active";
export const LAYOUT_FILE_EXT = "velayout.json";

export interface LayoutPreset {
  name: string;
  savedAt: string;
  json: unknown;
}

export function loadLayoutPresets(): Record<string, LayoutPreset> {
  try {
    const raw = localStorage.getItem(LAYOUT_PRESETS_KEY);
    if (raw) return JSON.parse(raw);
  } catch {
    /* 数据损坏:回退空表 */
  }
  return {};
}

export function saveLayoutPresets(p: Record<string, LayoutPreset>) {
  localStorage.setItem(LAYOUT_PRESETS_KEY, JSON.stringify(p));
}

export function activeLayoutName(): string {
  return localStorage.getItem(LAYOUT_ACTIVE_KEY) ?? "";
}

export function setActiveLayoutName(name: string) {
  localStorage.setItem(LAYOUT_ACTIVE_KEY, name);
}

/** 应用方案:写入生效布局并刷新整页(布局树重建最可靠)。 */
export function applyLayoutPresetByName(name: string): boolean {
  const p = loadLayoutPresets();
  const preset = p[name];
  if (!preset) return false;
  localStorage.setItem("veditor-dock-layout", JSON.stringify(preset.json));
  setActiveLayoutName(name);
  window.location.reload();
  return true;
}
