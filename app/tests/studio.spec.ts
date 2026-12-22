import { test, expect, type Page } from "@playwright/test";

const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true });
const selectClip = (page: Page) =>
  page
    .locator('[data-veditor-drop="timeline"] canvas')
    .first()
    .click({ position: { x: 19, y: 45 } });

test("标准布局保持一条时间轴，切换素材、属性和大画面保留选区与时间码", async ({ page }) => {
  await page.setViewportSize({ width: 960, height: 640 });
  await page.goto("/");
  await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
  const library = page.locator(".studio-left");
  const right = page.locator(".studio-right");
  await expect(library).toBeVisible();
  await expect(right).toBeHidden();
  const width = () => page.locator(".studio-preview").evaluate((el) => el.clientWidth);
  const initial = await width();
  expect(initial).toBeGreaterThan(560);
  const first = await page.locator(".asset-card").first().boundingBox();
  const second = await page.locator(".asset-card").nth(1).boundingBox();
  expect(first!.y).toBeCloseTo(second!.y, 0);
  const results = library.locator(".media-results");
  const footer = library.locator(".media-views");
  const footerBefore = await footer.boundingBox();
  await expect(footer).toBeInViewport({ ratio: 1 });
  expect(await results.evaluate(el => {
    el.scrollTop = el.scrollHeight;
    return el.scrollTop;
  })).toBeGreaterThan(0);
  expect(await footer.boundingBox()).toEqual(footerBefore);
  await selectClip(page);
  await expect(library).toBeHidden();
  await expect(right).toBeVisible();
  expect(await width()).toBe(initial);
  const tc = page.locator(".precision-transport input");
  const time = await tc.inputValue();
  await button(page, "音乐").click();
  await expect(library.getByText("mock-audio.mp3")).toBeVisible();
  await expect(library.locator(".asset-card")).toHaveCount(1);
  await button(page, "字幕").click();
  await expect(page.locator('[data-panel="subtitle"]')).toBeVisible();
  await button(page, "调整").click();
  await expect(right.getByRole("tab", { name: "画面" })).toBeVisible();
  const divider = page.getByRole("separator", { name: "时间轴面板高度" });
  await divider.press("ArrowUp");
  await expect(divider).toHaveAttribute("aria-valuenow", "36");
  await divider.press("ArrowDown");
  await button(page, "放大预览").click();
  await expect(page.locator("[data-veditor-player-frame]")).toBeVisible();
  await expect(page.locator("[data-transform-clip]")).toHaveCount(0);
  await expect(page.locator(".studio-track")).toBeHidden();
  await page.keyboard.press("Escape");
  await expect(page.locator('[data-veditor-drop="timeline"]')).toHaveCount(1);
  await expect(page.locator('[data-transform-clip="c1"]')).toBeVisible();
  await expect(tc).toHaveValue(time);
  await expect(right).toBeVisible();
  await button(page, "添加素材").click();
  await expect(library).toBeVisible();
  await expect(right).toBeHidden();
});

test("素材搜索与收藏可用键盘操作，切换面板不丢筛选，撤销保留已有标签", async ({ page }) => {
  await page.goto("/");
  await button(page, "搜索素材").press("Enter");
  const search = page.getByRole("textbox", { name: "搜索素材" });
  await search.fill("mock-audio");
  await expect(page.locator(".asset-card")).toHaveCount(1);
  await button(page, "收藏 mock-audio.mp3").press("Enter");
  const tags = () => page.evaluate(() => window.__veditorMock.doc.assets.find((a) => a.id === "a2")?.tags);
  await expect.poll(tags).toEqual(["音乐", "收藏"]);
  await button(page, "收藏").click();
  await button(page, "文字").click();
  await button(page, "素材").click();
  await expect(search).toHaveValue("mock-audio");
  await expect(button(page, "收藏")).toHaveAttribute("aria-pressed", "true");
  await page.getByTitle("撤销 (Ctrl+Z)").click();
  await expect.poll(tags).toEqual(["音乐"]);
  await expect(page.locator(".asset-card")).toHaveCount(0);
  await page.getByTitle("重做 (Ctrl+Shift+Z)").click();
  await expect(page.locator(".asset-card")).toHaveCount(1);
  await search.press("Escape");
  await expect(search).toBeHidden();
});

test("画面滑杆实时试看，Esc 放弃，松手一次提交，滤镜与关键帧可撤销", async ({ page }) => {
  await page.goto("/");
  await selectClip(page);
  const opacity = page.locator("#visual-opacity");
  await expect(opacity).toBeEnabled();
  const fx = () => page.evaluate(() => window.__veditorMock.doc.clips[0].fx!);
  const layer = page.locator('[data-veditor-layer="c1"]');
  const box = (await opacity.boundingBox())!;
  const drag = async () => {
    await page.mouse.move(box.x + box.width - 6, box.y + box.height / 2);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width * 0.4, box.y + box.height / 2, { steps: 8 });
    await expect.poll(() => layer.evaluate((el) => Number(getComputedStyle(el).opacity))).toBeLessThan(0.5);
    expect((await fx()).opacity.keyframes).toHaveLength(0);
  };
  await drag();
  await page.keyboard.press("Escape");
  await page.mouse.up();
  await expect(opacity).toHaveValue("100");
  expect((await fx()).opacity.keyframes).toHaveLength(0);
  await drag();
  await page.mouse.up();
  await expect.poll(async () => (await fx()).opacity.keyframes.length).toBe(1);
  await page.getByTitle("撤销 (Ctrl+Z)").click();
  await expect(opacity).toHaveValue("100");
  expect((await fx()).opacity.keyframes).toHaveLength(0);
  const scale = page.locator("#visual-scale");
  await scale.press("ArrowRight");
  await expect.poll(async () => (await fx()).rect?.w).toBeCloseTo(0.7575, 4);
  await expect(scale).toBeFocused();
  await button(page, "恢复原始缩放").click();
  await expect(scale).toHaveValue("100");
  await button(page, "晴日").click();
  await expect.poll(async () => (await fx()).grade.saturation).toBe(1.15);
  await button(page, "添加不透明度关键帧").click();
  await expect(button(page, "移除不透明度关键帧")).toBeVisible();
  await page.getByTitle("撤销 (Ctrl+Z)").click();
  await expect(button(page, "添加不透明度关键帧")).toBeVisible();
  expect((await fx()).grade.saturation).toBe(1.15);
  await page.getByTitle("撤销 (Ctrl+Z)").click();
  await expect(button(page, "原图")).toHaveAttribute("aria-pressed", "true");
  await page.locator("#visual-rotate").press("ArrowRight");
  await expect.poll(async () => (await fx()).rotate.keyframes[0]?.value).toBe(1);
  await page.getByTitle("锁定轨道", { exact: true }).first().click();
  await expect(opacity).toBeDisabled();
});

test("视图菜单记住布局，返回标准布局不删已保存的停靠配置", async ({ page }) => {
  await page.goto("/");
  const choose = async (name: string) => {
    await button(page, "视图").click();
    await page.getByRole("menuitem", { name, exact: true }).click();
  };
  await choose("自由停靠布局");
  await expect(page.locator(".flexlayout__tabset").first()).toBeVisible();
  await page.reload();
  await expect(page.locator(".flexlayout__tabset").first()).toBeVisible();
  await page
    .locator(".flexlayout__tab_button")
    .filter({ hasText: /^预览$/ })
    .click();
  const saved = () => page.evaluate(() => localStorage.getItem("veditor-dock-layout"));
  await expect.poll(saved).toBeTruthy();
  const dock = await saved();
  await choose("标准布局");
  await page.reload();
  await expect(page.locator(".studio-rail")).toBeVisible();
  expect(await saved()).toBe(dock);
});

test("调整被拒绝后恢复已确认的画面，收藏失败不修改标签", async ({ page }) => {
  await page.goto("/");
  await page.locator(".asset-card").first().waitFor();
  await page.evaluate(() => {
    const ipc = (window as any).__TAURI_INTERNALS__;
    const invoke = ipc.invoke;
    ipc.invoke = (cmd: string, args: unknown) =>
      ["set_clip_fx", "set_asset_meta"].includes(cmd) ? Promise.resolve(false) : invoke(cmd, args);
  });
  const star = button(page, "收藏 mock-video.mp4");
  await star.press("Enter");
  await expect(page.locator(".statusbar")).toContainText("无法更新收藏");
  await expect(star).toHaveAttribute("aria-pressed", "false");
  await selectClip(page);
  const opacity = page.locator("#visual-opacity");
  await opacity.press("ArrowLeft");
  await expect(page.locator(".statusbar")).toContainText("画面调整未完成");
  await expect(opacity).toHaveValue("100");
  await expect(page.locator('[data-veditor-layer="c1"]')).toHaveCSS("opacity", "1");
  expect(await page.evaluate(() => window.__veditorMock.doc.clips[0].fx?.opacity.keyframes)).toEqual([]);
});

test("选择片段不移动画布，固定属性、折叠工具和打开 AI 不改变剪辑现场", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto("/");
  const frame = page.locator("[data-veditor-comp-frame]");
  const inspector = page.locator(".studio-right");
  const library = page.locator(".studio-left");
  await frame.waitFor();
  await expect.poll(async () => (await frame.boundingBox())?.width ?? 0).toBeGreaterThan(300);
  const box = await frame.boundingBox();
  await selectClip(page);
  await expect(inspector).toBeVisible();
  await expect.poll(() => frame.boundingBox()).toEqual(box);
  const snapshot = () => page.evaluate(() => window.__veditorMock.doc);
  const before = await snapshot();
  const clock = page.locator(".precision-transport input");
  const position = await clock.inputValue();
  await button(page, "固定属性到右侧").click();
  await expect(library).toBeVisible();
  await expect(inspector).toBeVisible();
  const preview = page.locator(".studio-preview");
  expect((await inspector.boundingBox())!.x).toBeGreaterThan((await preview.boundingBox())!.x);
  await button(page,"文字").click();
  await expect(page.locator('[data-panel="text"]')).toBeVisible();
  await selectClip(page);
  await expect(page.locator('[data-panel="text"]')).toBeVisible();
  await button(page,"AI 剪辑").click();
  await expect(inspector).toBeHidden();
  await expect(page.locator(".studio-assistant")).toBeVisible();
  await button(page,"20 秒").click();
  await button(page,"制作短版").click();
  await expect(page.getByRole("dialog").getByRole("button",{name:"20 秒"})).toHaveAttribute("aria-pressed","true");
  await button(page,"取消").click();
  await button(page,"关闭 AI 剪辑").click();
  await expect(page.locator('[data-panel="text"]')).toBeVisible();
  await expect(inspector).toBeVisible();
  await expect(clock).toHaveValue(position);
  expect(await snapshot()).toEqual(before);
  await expect(page.locator('[data-veditor-drop="timeline"]')).toHaveCount(1);
  await button(page,"收起工具栏").click();
  await expect(library).toBeHidden();
  await expect(inspector).toBeVisible();
  await page.reload();
  await expect(inspector).toBeVisible();
  await expect(library).toBeHidden();
  await button(page,"添加素材").click();
  await expect(library).toBeVisible();
  await button(page,"取消固定属性").click();
  await expect(library).toBeHidden();
  await expect(inspector).toBeVisible();
});

test("分隔线可拖动和键盘复位，宽度跨刷新保留，小屏工具栏不溢出",async ({ page }) => {
  await page.goto("/");
  const left = page.getByRole("separator",{name:"左侧工具宽度"});
  const height = page.getByRole("separator",{name:"时间轴面板高度"});
  await left.press("ArrowRight");
  await height.press("ArrowUp");
  await expect(left).toHaveAttribute("aria-valuenow","34");
  await page.reload();
  await expect(left).toHaveAttribute("aria-valuenow","34");
  await expect(height).toHaveAttribute("aria-valuenow","36");
  await left.dblclick();
  await expect(left).toHaveAttribute("aria-valuenow","32");
  await selectClip(page);
  await button(page,"固定属性到右侧").click();
  const right = page.getByRole("separator",{name:"右侧属性宽度"});
  const rect = (await right.boundingBox())!;
  await page.mouse.move(rect.x+5,rect.y+55);
  await page.mouse.down();
  await page.mouse.move(rect.x-55,rect.y+55,{steps:6});
  await page.mouse.up();
  await expect(right).toHaveAttribute("aria-valuenow","27");
  await page.setViewportSize({ width:960, height:640 });
  const overflow = () => page.evaluate(() =>
    [...document.querySelectorAll(".studio-rail,.media-actions,.media-categories,.studio-heading,.tl-tools,.precision-transport,.editor-header")]
      .filter(node=>node.clientWidth && node.scrollWidth > node.clientWidth+1).map(node=>node.className)
  );
  await expect.poll(overflow).toEqual([]);
  await button(page,"AI 剪辑").click();
  await page.getByRole("separator",{ name:"AI 剪辑宽度" }).press("ArrowLeft");
  await expect.poll(overflow).toEqual([]);
  await button(page,"关闭 AI 剪辑").click();
  await page.setViewportSize({ width:1440, height:900 });
  await expect(right).toHaveAttribute("aria-valuenow","27");
});

test("减少动效下能够关闭设置和工程确认窗口并继续剪辑", async ({page}) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.goto("/");
  const settings = page.locator(".editor-header>.btn.icon");
  const modal = page.getByRole("dialog");
  const overlays = page.locator(".ant-modal-wrap:visible, .ant-modal-mask:visible");
  await settings.click();
  await modal.getByRole("button", { name: "快捷键", exact: true }).press("Enter");
  await page.keyboard.press("Escape");
  await expect(overlays).toHaveCount(0);
  await expect(settings).toBeFocused();
  await page.keyboard.press("Control+n");
  await modal.getByRole("button", { name: "取消" }).click();
  await expect(overlays).toHaveCount(0);
  await selectClip(page);
  await expect(page.locator("#visual-opacity")).toBeEnabled();
  await button(page, "放大预览").click();
  await page.keyboard.press("Escape");
  await expect(page.locator(".studio-track")).toBeVisible();
});


test("布局管理区分标准布局与自由停靠，应用后保留剪点、播放头和撤销记录", async ({ page }) => {
  await page.goto("/");
  const view = async (name: string) => {
    await button(page, "视图").click();
    await page.getByRole("menuitem", { name, exact: true }).click();
  };
  await selectClip(page);
  await page.keyboard.press("s");
  const clipCount = () => page.evaluate(() => window.__veditorMock.doc.clips.length);
  await expect.poll(clipCount).toBe(2);
  const time = await page.locator(".precision-transport input").inputValue();
  await view("布局方案管理…");
  await expect(button(page, "保存当前布局")).toHaveCount(0);
  await button(page, "切换到自由停靠布局").click();
  await expect(page.locator(".flexlayout__tabset").first()).toBeVisible();
  await view("布局方案管理…");
  await page.getByRole("textbox", { name: "方案名称" }).fill("双屏剪辑");
  await button(page, "保存当前布局").click();
  await expect(page.getByRole("dialog").getByText("双屏剪辑", { exact: true })).toBeVisible();
  await expect(page.getByRole("textbox", { name: "方案名称" })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await view("标准布局");
  await view("布局方案管理…");
  await button(page, "应用").click();
  await expect(page.locator(".flexlayout__tabset").first()).toBeVisible();
  await view("标准布局");
  await expect(page.locator(".precision-transport input")).toHaveValue(time);
  expect(await clipCount()).toBe(2);
  await page.keyboard.press("Control+z");
  await expect.poll(clipCount).toBe(1);
});
