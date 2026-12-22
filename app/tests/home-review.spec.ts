import { test, expect } from "@playwright/test";
test("小窗口保留撤销与重做，短版确认后直接进入导出", async ({ page }, info) => {
  await page.setViewportSize({ width: 960, height: 640 });
  await page.goto("/");
  await page.getByRole("button", { name:"AI 剪辑", exact: true }).click();
  await expect(page.getByTitle("撤销 (Ctrl+Z)").locator("svg")).toBeVisible();
  await expect(
    page.getByTitle("重做 (Ctrl+Shift+Z)").locator("svg"),
  ).toBeVisible();
  await expect(page.locator(".story-assist textarea")).toBeInViewport();
  await page.getByLabel("想剪成什么样？").fill("剪成2秒");
  await page.getByText("生成剪辑方案").click();
  const modal = page.getByRole("dialog");
  await expect(modal.getByText(/方案已生成/)).toBeVisible();
  await modal.getByText("应用短版").click();
  await expect(page.getByText("短版已应用", { exact: true })).toBeVisible();
  await page.getByText("导出成片", { exact: true }).click();
  await expect(page.getByText("高级设置", { exact: true })).toBeVisible();
  await page.keyboard.press("Tab");
  await expect(page.getByTitle("关闭导出窗口")).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(page.getByText("高级设置", { exact: true })).toBeHidden();
  await page.getByTitle("撤销 (Ctrl+Z)").click();
  await expect(page.getByLabel("想剪成什么样？")).toBeVisible();
  await page.keyboard.press("Control+n");
  await page.getByRole("button", { name: /放弃并继续/ }).click();
  await page.getByText("选择照片和视频").waitFor();
  await expect(page.locator(".studio-right")).toBeHidden();
  await page.getByRole("button", { name: "调整", exact: true }).click();
  await expect(page.locator("aside").last().getByText("0.00s", { exact: true })).toBeVisible();
  for (const [width, height] of [
    [960, 640],
    [1280, 800],
  ]) {
    await page.setViewportSize({ width, height });
    await expect(page.getByText("选择照片和视频")).toBeInViewport();
    await expect
      .poll(() =>
        page
          .locator(".story-home")
          .evaluate((el) => el.scrollWidth - el.clientWidth),
      )
      .toBe(0);
    await page.screenshot({
      path: info.outputPath("home-" + width + ".png"),
      animations: "disabled",
    });
  }
});
