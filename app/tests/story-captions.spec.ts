import { test, expect, type Page } from "@playwright/test";
const doc = (page: Page) => page.evaluate(() => window.__veditorMock.doc);
async function prepare(page: Page) {
  await page.setViewportSize({ width: 960, height: 640 });
  await page.goto("/");
  await page.getByRole("button", { name:"AI 剪辑", exact: true }).click();
  await page.getByLabel("想剪成什么样？").fill("剪成2秒竖屏，配乐卡点");
  await page.getByText("生成剪辑方案").click();
  await expect(page.getByLabel("短版配乐")).toHaveValue("a2");
  await page.getByText("应用短版").click();
  await page.getByText("生成自动字幕").click();
  await page.getByText("识别原声", { exact: true }).click();
  await expect(page.getByLabel("第 1 句字幕")).toHaveValue("旅途的第一天");
}
test("AI 面板从卡点短版校对字幕、配音到逐步撤销", async ({ page }, info) => {
  await prepare(page);
  const before = await doc(page);
  expect(before.subtitles?.cues).toHaveLength(0);
  const text = page.getByLabel("第 1 句字幕");
  await text.fill(" ");
  await expect(page.getByText("应用字幕", { exact: true })).toBeDisabled();
  await text.fill("沿着海岸出发。");
  await page.getByLabel("应用后试听并制作配音").check();
  await page.screenshot({
    path: info.outputPath("review.png"),
    animations: "disabled",
  });
  await page.getByText("应用并继续配音").click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByText("沿着海岸出发。")).toBeVisible();
  const captioned = await doc(page);
  expect(captioned.subtitles?.cues).toEqual([
    { start: 0, end: 60, text: "沿着海岸出发。" },
  ]);
  await dialog.getByText("生成配音", { exact: true }).click();
  await dialog.getByText("加入配音轨").click();
  await expect(page.getByText("配音已加入", { exact: true })).toBeVisible();
  await expect(page.getByText("导出成片", { exact: true })).toBeInViewport();
  expect((await doc(page)).tracks.at(-1)?.name).toBe("字幕配音");
  await page.getByTitle("撤销 (Ctrl+Z)").click();
  await expect.poll(() => doc(page)).toEqual(captioned);
  await expect(page.getByText("制作字幕配音")).toBeVisible();
  await page.getByTitle("撤销 (Ctrl+Z)").click();
  await expect.poll(() => doc(page)).toEqual(before);
  await expect(page.getByText("生成自动字幕")).toBeVisible();
});
test("放弃字幕草稿不修改工程，拒绝旧版本写入", async ({ page }) => {
  await prepare(page);
  const before = await doc(page);
  await page.getByRole("dialog").getByText("取消", { exact: true }).click();
  await expect(page.getByRole("dialog")).toBeHidden();
  expect(await doc(page)).toEqual(before);
  await page.getByText("生成自动字幕").click();
  await page.getByText("识别原声", { exact: true }).click();
  await page.getByLabel("第 1 句字幕").waitFor();
  await page.evaluate(() => {
    window.__veditorMock.doc.width = 700;
  });
  await page.getByText("应用字幕", { exact: true }).click();
  await expect(page.getByText("工程已变化，请重新识别字幕")).toBeVisible();
  expect((await doc(page)).subtitles?.cues).toEqual([]);
});
test("校对拆分、合并、局部重配和混音试听可撤销",async({page})=>{
  await prepare(page);
  await page.getByText("应用字幕",{exact:true}).click();
  const button=(name:string)=>page.getByRole("button",{name,exact:true});
  await button("字幕").click();
  await page.locator(".caption-text").first().click();
  const line=page.getByLabel("字幕内容",{exact:true});
  await line.press("Home");await line.press("ArrowRight");await line.press("ArrowRight");
  await button("光标处拆分").click();
  await expect(page.locator(".caption-text")).toHaveCount(2);
  await page.locator(".caption-text").first().click();
  await button("合并下一句").click();
  await expect(page.locator(".caption-text")).toHaveCount(1);
  await button("字幕配音").click();
  await button("生成配音").click();await button("加入配音轨").click();
  await page.getByText("查找与替换").click();
  await page.getByLabel("查找字幕").fill("旅途");
  await page.getByLabel("替换为").fill("旅行");
  await button("替换 1 句").click();
  await expect(page.locator(".caption-text")).toContainText("旅行");
  await button("字幕配音").click();await button("仅重配已修改的 1 句").click();
  await button("生成配音").click();await button("加入配音轨").click();
  const original=await doc(page);
  expect(original.tracks.filter(t=>t.name==="字幕配音")).toHaveLength(1);
  await button("AI 剪辑").click();await button("试听智能混音").click();
  await button("原始混音").click();await button("旁白优先").click();
  expect(await doc(page)).toEqual(original);
  await button("应用混音").click();
  await expect.poll(async()=>(await doc(page)).clips.some(c=>c.fx?.duck_voice)).toBe(true);
  await page.getByTitle("撤销 (Ctrl+Z)").click();
  await expect.poll(()=>doc(page)).toEqual(original);
});
