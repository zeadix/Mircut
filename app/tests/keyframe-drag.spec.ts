import { test, expect } from "@playwright/test";

/**
 * 关键帧竖线拖拽 + 时间轴「点击定位」开关回归。
 */

/// 选中片段并给 scale 属性打两帧关键帧(t=0 与 t=3s),返回右栏定位器。
async function setupKeyframes(page: import("@playwright/test").Page) {
  await page.goto("/");
  await expect(page.locator(".asset-card").first()).toBeVisible();
  await page.locator(".asset-card").first().dblclick();
  await expect(page.locator("[data-veditor-layer]").first()).toBeVisible({ timeout: 10000 });

  const canvas = page.locator('[data-veditor-drop="timeline"] canvas').first();
  const cb = await canvas.boundingBox();
  await page.mouse.click(cb!.x + 20, cb!.y + 30);
  // 「点击定位」开启:单击元素块会把播放头切到点击处;打帧前先回到 0
  await page.keyboard.press("Home");

  const rightAside = page.locator("aside").last();
  await rightAside.getByRole("tab", { name: "动画" }).click(); // 关键帧在「动画」标签页
  // 两帧:播放头 0 与片段末尾(End = 3s)
  await rightAside.getByRole("button", { name: "+ 缩放帧" }).click();
  await page.keyboard.press("End");
  await rightAside.getByRole("button", { name: "+ 缩放帧" }).click();
  await expect(rightAside.getByText("缩放 (2 帧)")).toBeVisible({ timeout: 5000 });
  await rightAside.locator("legend", { hasText: "关键帧" }).scrollIntoViewIfNeeded();
  return rightAside;
}

test("关键帧:竖线拖拽改变时间(6px 触发区)", async ({ page }) => {
  const aside = await setupKeyframes(page);
  await expect(aside.locator("text=/^0\\.00s$/")).toBeVisible();

  const svg = aside.locator("fieldset").filter({ hasText: "关键帧" }).locator("svg").first();
  const sb = await svg.boundingBox();
  // 首帧竖线在 x=0%;触发区 6px(中心 ±3px),从竖线处向右拖 48px
  await page.mouse.move(sb!.x + 2, sb!.y + sb!.height / 2);
  await page.mouse.down();
  await page.mouse.move(sb!.x + sb!.width * 0.18, sb!.y + sb!.height / 2, { steps: 5 });
  await page.mouse.up();
  await page.waitForTimeout(600);

  // 0.00s 行消失,出现非零时刻行(拖拽把首帧移离 0)
  await expect(aside.locator("text=/^0\\.00s$/")).toHaveCount(0);
  await expect(aside.locator("text=/^0\\.[0-9]{2}s$/").first()).toBeVisible();
});

test("点击定位:单击元素块(非空白)也 seek", async ({ page }) => {
  await page.goto("/");
  await expect(page.locator(".asset-card").first()).toBeVisible();
  await page.locator(".asset-card").first().dblclick();
  await expect(page.locator("[data-veditor-layer]").first()).toBeVisible({ timeout: 10000 });

  const canvas = page.locator('[data-veditor-drop="timeline"] canvas').first();
  const cb = await canvas.boundingBox();
  const tc = page.locator("input[title^='时间码']");

  // 单击 mock 文件块内部(0-90 ticks,默认 pxPerTick=0.5 → 块宽 45px):
  // 元素块上的单击同样把帧指示器切到点击位置
  await page.mouse.click(cb!.x + 60, cb!.y + 60);
  await expect.poll(async () => await tc.inputValue(), { timeout: 5000 }).not.toBe("00:00.00");
  const afterClipClick = await tc.inputValue();

  // 拖动元素块(位移 >5px)= 移动,不应触发 seek 到松手点之外的行为差异
  await tc.fill("0");
  await tc.press("Enter");
  await page.mouse.move(cb!.x + 20, cb!.y + 60);
  await page.mouse.down();
  await page.mouse.move(cb!.x + 120, cb!.y + 60, { steps: 6 });
  await page.mouse.up();
  await page.waitForTimeout(200);
  // 拖拽不 seek(播放头保持 0;块被移动)
  expect(await tc.inputValue()).toBe("00:00.00");
  expect(afterClipClick).not.toBe("00:00.00");
});

test("点击定位:开关开启时空白单击 seek,关闭时不 seek", async ({ page }) => {
  await page.goto("/");
  await expect(page.locator(".asset-card").first()).toBeVisible();
  await page.locator(".asset-card").first().dblclick();

  const canvas = page.locator('[data-veditor-drop="timeline"] canvas').first();
  const cb = await canvas.boundingBox();
  const tc = page.locator("input[title^='时间码']"); // 传输栏时间码(原预览顶栏)
  // 注意:右侧 inspector 停靠列会盖住画布右段,点击点须在其左侧
  const clickX = cb!.x + 200;

  // 开启(默认):点击空白处 → 播放头跳转
  await page.mouse.click(clickX, cb!.y + 15);
  await expect.poll(async () => await tc.inputValue()).not.toBe("00:00.00");

  // 关闭开关:seek 回 0 后空白单击,播放头保持 0
  await tc.fill("0");
  await tc.press("Enter");
  await expect.poll(async () => await tc.inputValue()).toBe("00:00.00");
  await page.getByRole("button", { name: "时间轴更多选项" }).click();
  await page.locator("label[title*='点击定位'] input").uncheck();
  await page.keyboard.press("Escape");
  await page.mouse.click(clickX, cb!.y + 15);
  await page.waitForTimeout(300);
  expect(await tc.inputValue()).toBe("00:00.00");
});
