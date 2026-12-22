import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: "./tests",
  timeout: 30_000,
  retries: 1,
  workers: 3,
  use: {
    baseURL: "http://localhost:5199",
    viewport: { width: 1440, height: 900 },
  },
  webServer: {
    // 将模拟构建与 Tauri 读取的正式 dist 分开，避免使用平台专属的 shell 语法。
    // 编辑器用例预载测试工程，启动页用例以 /?home 进入空白会话。
    env: { VITE_MOCK_TAURI: "1", VITE_MOCK_WORKSPACE: "1" },
    command:
      "pnpm exec tsc && pnpm exec vite build --outDir dist-mock && pnpm exec vite preview --outDir dist-mock --port 5199 --strictPort",
    url: "http://localhost:5199",
    reuseExistingServer: false,
    timeout: 120_000,
  },
});
