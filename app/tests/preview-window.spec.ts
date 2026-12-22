import { test, expect } from "@playwright/test";

test.beforeEach(async ({ page }) => {
  await page.setViewportSize({ width: 1100, height: 740 });
  await page.goto("/");
  await page.locator(".asset-card").first().waitFor();
});
test("成片预览滚轮后仍居中，片尾保持最后一帧", async ({ page }, info) => {
  await page.getByRole("button", {name:"视图", exact:true}).click();
  await page.getByRole("menuitem", {name:"预览", exact:true}).click();
  const frame = page.locator("[data-veditor-player-frame]");
  const image = frame.locator("img").first();
  await expect
    .poll(() => image.evaluate((el: HTMLImageElement) => el.naturalWidth))
    .toBeGreaterThan(0);
  const first = await image.getAttribute("src");
  await frame.hover();
  const y = (await frame.boundingBox())!.y;
  await page.mouse.wheel(0, 180);
  await page.waitForTimeout(250);
  await page.screenshot({ path: info.outputPath("story.png") });
  expect.soft((await frame.boundingBox())!.y).toBeCloseTo(y, 0);
  await page.keyboard.press("End");
  await expect(image).toBeVisible();
  await expect.poll(() => image.getAttribute("src")).not.toBe(first);
  await expect
    .poll(() => image.evaluate((el: HTMLImageElement) => el.naturalWidth))
    .toBeGreaterThan(0);
});
test("素材单击后保留，回到时间轴再退出", async ({ page }) => {
  await page.locator(".asset-card").first().click();
  await expect(page.getByText("素材预览", { exact: true })).toBeVisible({
    timeout: 1400,
  });
  await page.getByTitle("下一帧", { exact: true }).click();
  await expect(page.locator("[data-veditor-comp-frame]")).toBeVisible();
});
test("30fps 暂停逐帧前进时相邻两帧分别请求", async ({ page }) => {
  await page.evaluate(() => {
    const w = window as any;
    const api = w.__TAURI_INTERNALS__;
    const original = api.invoke;
    w.times = [];
    api.invoke = (cmd: string, args: any) => {
      if (cmd === "preview_asset_frame") w.times.push(args.secs);
      return original(cmd, args);
    };
  });
  const step = page.getByTitle("下一帧", { exact: true });
  for (const frame of [1, 2]) {
    await step.click();
    await expect
      .poll(() => page.evaluate(() => (window as any).times.at(-1)), {
        timeout: 1500,
      })
      .toBeCloseTo(frame / 30, 4);
  }
});

test("小窗口选中镜头时旋转手柄可见，轻拖不会翻转，播放时隐藏", async ({
  page,
}) => {
  await page.setViewportSize({ width: 960, height: 640 });
  await page
    .locator('[data-veditor-drop="timeline"] canvas')
    .first()
    .click({ position: { x: 19, y: 16 } });
  const handles = page.locator(".preview-resize-grip");
  await expect(handles).toHaveCount(8);
  for (const handle of await handles.all()) {
    await expect(handle).toBeInViewport({ ratio: 1 });
  }
  const grip = page.locator(".preview-rotate-grip");
  await expect(grip).toBeInViewport({ ratio: 1 });
  const box = (await grip.boundingBox())!;
  await grip.hover();
  await page.mouse.down();
  await page.mouse.move(box.x + box.width / 2 + 10, box.y + box.height / 2);
  await page.mouse.up();
  const angle = () =>
    page.evaluate(
      () => window.__veditorMock.doc.clips[0].fx?.rotate?.keyframes[0]?.value,
    );
  await expect.poll(angle).toBeGreaterThan(0);
  expect(await angle()).toBeLessThan(15);
  await page.getByTitle("播放(空格)", { exact: true }).click();
  await expect(grip).toBeHidden();
});
