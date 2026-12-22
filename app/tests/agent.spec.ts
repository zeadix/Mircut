import { expect, test } from "@playwright/test";

test("Agent 草稿只在确认后修改时间轴，允许取消与一次撤销", async ({ page }) => {
  await page.goto("/");
  await expect(page.locator(".statusbar")).toBeAttached();
  const stage = () =>
    page.evaluate(() => (window as any).__veditorMock.stageAgentDraft());
  const duration = () =>
    page.evaluate(() => (window as any).__veditorMock.doc.clips[0].duration);
  const review = page.getByRole("button", { name: /查看 Agent 草稿/ });
  const dialog = page.getByRole("dialog", { name: "复核 Agent 草稿" });
  await expect(review).toHaveCount(0);
  await stage();
  await review.focus();
  await page.keyboard.press("Enter");
  await expect(dialog).toContainText("1.5 秒");
  await expect(dialog.locator(".framing-player")).toBeVisible();
  expect(await duration()).toBe(90);
  await dialog.getByText("稍后处理").click();
  await review.click();
  await dialog.getByText("放弃草稿").click();
  await expect(review).toHaveCount(0);
  expect(await duration()).toBe(90);
  await stage();
  await review.click();
  await dialog.getByText("应用到时间轴").click();
  await expect(review).toHaveCount(0);
  await expect.poll(duration).toBe(45);
  await page.getByTitle("撤销 (Ctrl+Z)").click();
  await expect.poll(duration).toBe(90);
});
