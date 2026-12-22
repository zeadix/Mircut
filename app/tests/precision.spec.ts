import { test, expect } from "@playwright/test";
test("精剪布局", async ({ page }, info) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto("/");
  await page.locator(".asset-card").first().waitFor();
  const split = page.getByRole("button", { name: "分割选中片段", exact: true });
  await expect(split).toBeDisabled();
  const canvas = page.locator('[data-veditor-drop="timeline"] canvas').first();
  await canvas.click({ position: { x: 19, y: 16 } });
  await expect(split).toBeEnabled();
  await expect(page.getByText("截取范围(素材内,秒)")).toBeVisible();
  await page.screenshot({ path: info.outputPath("editor.png") });
  await page.setViewportSize({ width: 960, height: 640 });
  for (const selector of [
    ".precision-view-tools",
    ".precision-transport",
    ".tl-tools",
  ]) {
    const bar = page.locator(selector);
    await expect
      .poll(() => bar.evaluate((el) => el.scrollWidth - el.clientWidth))
      .toBeLessThanOrEqual(1);
  }
  const sliders = page.locator(".tl-range input");
  await expect(sliders).toHaveCount(1);
  await expect(sliders).toHaveCSS("opacity", "1");
  const options = page.getByRole("button", { name: "时间轴更多选项" });
  await options.press("Enter");
  const height = page.getByRole("slider", { name: "轨道高度" });
  await expect(height).toBeVisible();
  await height.press("ArrowRight");
  await expect(height).toHaveValue("57");
  await height.press("Escape");
  await expect(options).toBeFocused();
  await expect(height).toBeHidden();
  await page.screenshot({ path: info.outputPath("small.png") });
  const time = page.locator(".precision-transport input");
  const before = await time.inputValue();
  await page.getByTitle("下一帧", { exact: true }).click();
  await expect(time).not.toHaveValue(before);
  await page.getByTitle("上一帧", { exact: true }).click();
  await expect(time).toHaveValue(before);
  const zoom = await sliders.last().inputValue();
  await page.getByText("适合全片", { exact: true }).click();
  await expect(sliders.last()).not.toHaveValue(zoom);
  await split.click();
  await expect(split).toBeDisabled();
  const durations = () =>
    page.evaluate(() =>
      window.__veditorMock.doc.clips
        .filter((clip) => clip.lane === "Video")
        .map((clip) => clip.duration),
    );
  await expect.poll(durations).toEqual([38, 52]);
  const remove = page.getByRole("button", {
    name: "删除选中片段",
    exact: true,
  });
  await remove.click();
  await expect.poll(durations).toEqual([52]);
  await expect(remove).toBeDisabled();
});
test("素材卡片按钮和回车均可加入时间轴", async ({ page }) => {
  await page.goto("/");
  const card = page.locator(".asset-card").first();
  await card.getByTitle("加入时间轴", { exact: true }).click();
  await expect(page.locator(".tl-tc")).toContainText("00:06.00");
  await card.press("Enter");
  await expect(page.locator(".tl-tc")).toContainText("00:09.00");
});
