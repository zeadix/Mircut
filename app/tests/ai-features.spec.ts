import { test, expect } from "@playwright/test";

/// 经窗口菜单开关工作面板(key: 面板英文键;label: 菜单中文名)。
async function toggleWorkPanel(
  page: import("@playwright/test").Page,
  key: string,
  label: string,
) {
  await page.getByRole("button", { name: "视图", exact: true }).click();
  await page.getByRole("menuitem", { name: label }).click();
  return page.locator(`[data-panel="${key}"]`);
}

/**
 * AI 功能链路回归(mock 下走真实 UI 命令):
 * - AI 字幕识别 → cues 写入文档 → 预览/面板可见
 * - 模型管理面板可见(下载/删除入口)
 */

test("AI 字幕:识别按钮写入 cue 并在面板可见", async ({ page }) => {
  await page.goto("/");
  await expect(page.locator(".asset-card").first()).toBeVisible();

  // 字幕工作面板(窗口菜单开启)
  const subPanel = await toggleWorkPanel(page, "subtitle", "字幕");
  await expect(subPanel).toBeVisible();

  // 触发 AI 识别(mock:造 1 条测试 cue)
  await subPanel.getByRole("button", { name: /AI 识别字幕/ }).click();
  await expect
    .poll(
      async () =>
        page.evaluate(() => window.__veditorMock.doc.subtitles!.cues.length),
      { timeout: 10000 },
    )
    .toBeGreaterThan(0);
  await expect(subPanel.getByText("(AI 字幕测试行)").first()).toBeVisible();
});

test("AI 模型面板:清单与下载入口可见", async ({ page }) => {
  await page.goto("/");
  await expect(page.locator(".asset-card").first()).toBeVisible();

  const subPanel = await toggleWorkPanel(page, "subtitle", "字幕");
  await expect(subPanel).toBeVisible();
  await subPanel.getByText("AI 能力中心").click();
  const center = page.getByRole("dialog");
  for (const name of [
    "Whisper base",
    "Whisper small",
    "中文配音 · 华燕",
    "人像抠像",
    "旅行场景识别",
  ])
    await expect(center.getByText(name).first()).toBeVisible();
  const voice = center.locator(".local-model").filter({ hasText: "华燕" });
  await voice.getByText("移除").click();
  await page.locator(".ant-modal-confirm button.ant-btn-primary").click();
  await expect(voice.getByText("未下载")).toBeVisible();
  await voice.getByText("下载", { exact: true }).click();
  await expect(voice.getByText("已就绪")).toBeVisible();
});

test("批量配音可复核、取消，应用单独上轨后撤销", async ({ page }) => {
  await page.goto("/");
  await page.locator(".asset-card").first().waitFor();
  await page.evaluate(
    () =>
      (window.__veditorMock.doc.subtitles!.cues = [
        { start: 5, end: 42, text: "海风吹过栈桥。" },
        { start: 43, end: 90, text: "今天的日落很美。" },
      ]),
  );
  const panel = await toggleWorkPanel(page, "subtitle", "字幕");
  const original = await page.evaluate(() => window.__veditorMock.doc);
  const open = panel.getByText("字幕配音", { exact: true });
  await open.click();
  const modal = page.getByRole("dialog");
  await modal.getByText("生成配音", { exact: true }).click();
  await expect(modal.getByText("已生成 2 / 2 句")).toBeVisible();
  expect(await page.evaluate(() => window.__veditorMock.doc)).toEqual(original);
  await modal.getByText("取消", { exact: true }).click();
  await open.click();
  await modal.getByText("生成配音", { exact: true }).click();
  await modal.getByText("加入配音轨").click();
  await expect(modal).toBeHidden();
  const after = await page.evaluate(() => window.__veditorMock.doc);
  expect(after.tracks.at(-1)?.name).toBe("字幕配音");
  expect(after.clips.slice(-2).map((c) => c.start)).toEqual([5, 43]);
  expect(after.subtitles).toEqual(original.subtitles);
  await page.getByTitle("撤销 (Ctrl+Z)").click();
  await expect
    .poll(() => page.evaluate(() => window.__veditorMock.doc))
    .toEqual(original);
});

test("配音生成后字幕已更改，拒绝旧草稿", async ({ page }) => {
  await page.goto("/");
  await page.locator(".asset-card").first().waitFor();
  await page.evaluate(
    () =>
      (window.__veditorMock.doc.subtitles!.cues = [
        { start: 0, end: 60, text: "第一句。" },
      ]),
  );
  const panel = await toggleWorkPanel(page, "subtitle", "字幕");
  await panel.getByText("字幕配音", { exact: true }).click();
  const modal = page.getByRole("dialog");
  await modal.getByText("生成配音", { exact: true }).click();
  await expect(modal.getByText("加入配音轨")).toBeVisible();
  await page.evaluate(
    () => (window.__veditorMock.doc.subtitles!.cues[0].text = "字幕已经更新"),
  );
  const before = await page.evaluate(() => window.__veditorMock.doc);
  await modal.getByText("加入配音轨").click();
  await expect(modal.getByRole("alert")).toContainText("工程已更改");
  expect(await page.evaluate(() => window.__veditorMock.doc)).toEqual(before);
});

test("按字幕剪辑先试看，剪掉口误和间隔后字幕前移，整批可撤销", async ({
  page,
}) => {
  await page.goto("/");
  await page.locator(".asset-card").first().waitFor();
  await page.evaluate(
    () =>
      (window.__veditorMock.doc.subtitles!.cues = [
        { start: 0, end: 15, text: "第一句" },
        { start: 15, end: 30, text: "这句口误" },
        { start: 60, end: 90, text: "第三句" },
      ]),
  );
  const panel = await toggleWorkPanel(page, "subtitle", "字幕");
  const original = await page.evaluate(() => window.__veditorMock.doc);
  await panel.getByText("按字幕剪辑").click();
  const modal = page.getByRole("dialog");
  await modal.getByText("这句口误").click();
  await modal.getByText(/字幕间隔 · 可缩短/).click();
  await expect(modal.getByRole("status", {name: "影响范围"})).toContainText("图层 1");
  await expect(modal.getByRole("status").filter({hasText: "剪掉 2 段"})).toContainText("1.17 秒");
  await modal.getByText("试看剪辑", { exact: true }).click();
  await expect(modal.getByLabel("剪辑播放位置")).toHaveAttribute("max", "54");
  expect(await page.evaluate(() => window.__veditorMock.doc)).toEqual(original);
  await modal.getByText("返回调整").click();
  await expect(modal.getByRole("checkbox", { checked: true })).toHaveCount(2);
  await modal.getByText("试看剪辑", { exact: true }).click();
  await modal.getByText("应用剪辑", { exact: true }).click();
  await expect(modal).toBeHidden();
  const result = await page.evaluate(() => window.__veditorMock.doc);
  expect(result.subtitles!.cues.map((c) => c.start)).toEqual([0, 25]);
  expect(result.clips.map((c) => c.duration)).toEqual([15, 5, 35]);
  await page.getByTitle("撤销 (Ctrl+Z)").click();
  await expect
    .poll(() => page.evaluate(() => window.__veditorMock.doc))
    .toEqual(original);
});
