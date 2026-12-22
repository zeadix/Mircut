import { test, expect } from "@playwright/test";

/**
 * 性能覆盖层(M0-B0)E2E:?perf=1(mock 模拟 VEDITOR_PERF=1)时
 * 覆盖层出现且播放时画面更新率非零;无参数时不出现在 DOM。
 */

/// 素材上轨(双击第一张卡片追加到播放头)并等预览出现层。
async function addAssetToTimeline(page: import("@playwright/test").Page) {
  await page.goto("/?perf=1");
  await expect(page.locator(".asset-card").first()).toBeVisible();
  await page.locator(".asset-card").first().dblclick();
  await expect(page.locator("[data-veditor-layer]").first()).toBeVisible({ timeout: 10000 });
}

test("性能覆盖层:?perf=1 显示,播放时画面更新率非零", async ({ page }) => {
  await addAssetToTimeline(page);
  const overlay = page.locator("[data-perf-overlay]");
  await expect(overlay).toBeVisible();
  await expect(overlay).toContainText("模式 proxy");
  await expect(overlay).toContainText("复制诊断");

  await page.locator("button[title='播放(空格)']").click();
  // 覆盖层 2s 轮询刷新;播放中秒桶逐帧提交 → 画面更新率应远大于 0
  await expect(overlay).toContainText(/[1-9][\d.]* 帧\/s/, { timeout: 10000 });
  await expect(overlay).toContainText(/取帧 \d+ms/);
  await page.getByTitle("画布与播放设置").click();
  await page.locator("button[title='停止(回到第一帧)']").click();
});

test("性能覆盖层:无 ?perf 参数时不渲染", async ({ page }) => {
  await page.goto("/");
  await expect(page.locator(".asset-card").first()).toBeVisible();
  await expect(page.locator("[data-perf-overlay]")).toHaveCount(0);
});
