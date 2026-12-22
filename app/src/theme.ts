/// 主题:data-theme 属性 + localStorage 持久化。
/// 三套主题 = 暗房 / 晨光 / 胶片(同一套结构,只换 token);
/// 毛玻璃为独立开关(data-glass),可叠在任意主题上,默认关闭。
export type ThemeName = Theme;
export type Theme = "dark" | "light" | "film";
export const THEME_NAMES: Record<Theme, { zh: string; en: string }> = {
  dark: { zh: "暗房", en: "Darkroom" },
  light: { zh: "晨光", en: "Daylight" },
  film: { zh: "胶片", en: "Film" },
};

/// 旧九套主题迁移:深邃暗色→暗房、清爽浅色→晨光、胶片暗房/复古暖棕/影院暗房→胶片,其余→暗房。
export const THEME_MIGRATE: Record<string, Theme> = {
  dark: "dark",
  film: "film",
  light: "light",
  filmlab: "film",
  sepia: "film",
  cinema: "film",
  ocean: "dark",
  glass: "dark",
  platinum: "dark",
  aurora: "dark",
};

export function migrateTheme(t: unknown): Theme {
  return THEME_MIGRATE[String(t)] ?? "light";
}

const KEY = "veditor-theme";
const GLASS_KEY = "veditor-glass";

/// canvas 主题色缓存失效钩子(由 Timeline 注册;canvas 不接 CSS var,
/// 切主题后需重读绘制色)。
let invalidateCanvasColors: () => void = () => {};
export function registerThemeInvalidate(fn: () => void) {
  invalidateCanvasColors = fn;
}

export function applyTheme(t: Theme) {
  document.documentElement.dataset.theme = t;
  invalidateCanvasColors();
  try {
    localStorage.setItem(KEY, t);
  } catch {
    /* 隐私模式忽略 */
  }
}

/// 毛玻璃开关(读写 veditor-glass,应用 data-glass 属性)。
export function glassEffect(): boolean {
  try {
    return localStorage.getItem(GLASS_KEY) === "1";
  } catch {
    return false;
  }
}
export function applyGlass(on: boolean) {
  if (on) document.documentElement.dataset.glass = "1";
  else delete document.documentElement.dataset.glass;
}
export function setGlassEffect(on: boolean) {
  try {
    localStorage.setItem(GLASS_KEY, on ? "1" : "0");
  } catch {
    /* 隐私模式忽略 */
  }
  applyGlass(on);
}

/// 启动时恢复主题(默认浅色;旧主题名自动迁移)与毛玻璃开关。
export function initTheme() {
  let t: Theme = "light";
  try {
    const saved = localStorage.getItem(KEY);
    if (saved) t = migrateTheme(saved);
  } catch {
    /* 忽略 */
  }
  applyTheme(t);
  applyGlass(glassEffect());
  return t;
}

/// 亮/暗互换(胶片视为暗系,切到暗房)。
export function toggleTheme(): Theme {
  const cur = (document.documentElement.dataset.theme ?? "dark") as Theme;
  const next: Theme = cur === "light" ? "dark" : "light";
  applyTheme(next);
  return next;
}
