import { theme as antdTheme, type ThemeConfig } from "antd";
import type { Theme } from "../theme";

/**
 * antd 主题桥:三套主题独立完整色板(与 styles.css 的 CSS 变量同源取值),
 * 主交互色可由用户设置覆盖(accent)。
 */

interface Palette {
  bg: string; panel: string; header: string; card: string;
  border: string; borderStrong: string; text: string; textDim: string;
  surface: string; elev: string; primary: string; ok: string;
}

const PALETTES: Record<Theme, Palette> = {
  dark: {
    bg: "#0d0d0f", panel: "#151518", header: "#151518", card: "#1c1c20",
    border: "#26262b", borderStrong: "#3a3a42", text: "#ededf0", textDim: "#a6a6b0",
    surface: "#26262b", elev: "#26262b", primary: "#f5b544", ok: "#39c99a",
  },
  light: {
    bg: "#e9e9ec", panel: "#f7f7f9", header: "#f7f7f9", card: "#ffffff",
    border: "#d9dade", borderStrong: "#b9bcc4", text: "#1a1a1f", textDim: "#585862",
    surface: "#e9e9ee", elev: "#ffffff", primary: "#eb9f1f", ok: "#0b9c74",
  },
  film: {
    bg: "#110e0b", panel: "#191511", header: "#191511", card: "#211c17",
    border: "#2e2820", borderStrong: "#453b2d", text: "#f1e9dc", textDim: "#b3a793",
    surface: "#2c251e", elev: "#2a241d", primary: "#ffb454", ok: "#5cc9a0",
  },
};

const DARK_THEMES: Theme[] = ["dark", "film"];

export function buildAntdTheme(theme: Theme, accent?: string): ThemeConfig {
  const dark = DARK_THEMES.includes(theme);
  const c = PALETTES[theme] ?? PALETTES.dark;
  const primary = accent || c.primary;
  const hoverBg = dark ? "rgba(255, 255, 255, 0.08)" : "rgba(0, 0, 0, 0.05)";
  return {
    algorithm: dark ? antdTheme.darkAlgorithm : antdTheme.defaultAlgorithm,
    token: {
      colorPrimary: primary,
      colorInfo: primary,
      colorSuccess: c.ok,
      colorWarning: dark ? "#ffd75e" : "#b8860b",
      colorError: dark ? "#e5484d" : "#d64545",
      colorText: c.text,
      colorTextSecondary: c.textDim,
      colorTextTertiary: c.textDim,
      // 实心按钮文字:琥珀底配深墨字(白字在琥珀底上对比度只有 1.9:1)
      colorTextLightSolid: "#1c1303",
      colorBgBase: c.bg,
      colorBgContainer: c.card,
      colorBgElevated: c.elev,
      colorBgLayout: c.bg,
      colorBorder: c.borderStrong,
      colorBorderSecondary: c.border,
      borderRadius: 6,
      controlHeight: 28,
      fontSize: 12,
      fontFamily: "inherit",
      wireframe: false,
    },
    components: {
      Menu: {
        itemHeight: 30, fontSize: 12, itemMarginInline: 6, itemBorderRadius: 5,
        itemColor: c.text, itemHoverColor: primary, itemSelectedColor: primary,
        itemSelectedBg: hoverBg,
        popupBg: c.elev,
      },
      Button: { paddingInlineSM: 8, primaryShadow: "0 2px 6px rgba(0, 0, 0, 0.22)", defaultShadow: "none" },
      Dropdown: { fontSize: 12 },
      Modal: { paddingContentHorizontalLG: 20, titleFontSize: 13 },
      Tooltip: { fontSize: 11 },
      Checkbox: { fontSize: 12 },
      Slider: { handleSize: 12 },
    },
  };
}
