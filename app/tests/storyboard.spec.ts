import { test, expect } from "@playwright/test";

test("分镜追加、排序、撤销、制作短版和精剪共用工程", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("button", { name:"AI 剪辑", exact: true }).click();
  const cards = page.locator(".story-shot");
  await expect(cards).toHaveCount(1);
  await page.getByTitle("追加 mock-video.mp4").click();
  await expect(cards).toHaveCount(2);
  await page.getByTitle("镜头前移").click();
  const firstStart = () =>
    page.evaluate(
      () => window.__veditorMock.doc.clips.find((c) => c.id === "c1")?.start,
    );
  await expect.poll(firstStart).toBe(90);
  await page.getByTitle("撤销 (Ctrl+Z)").click();
  await expect.poll(firstStart).toBe(0);
  await page.getByText("9:16", { exact: true }).click();
  await expect(page.getByText(/1080 × 1920 ·/)).toBeVisible();
  await page.getByText("制作短版", { exact: true }).click();
  await page.locator(".story-options input").first().uncheck();
  await page.getByText("应用短版", { exact: true }).click();
  await expect(cards).toHaveCount(1);
  await page.getByTitle("撤销 (Ctrl+Z)").click();
  await expect(cards).toHaveCount(2);
  await page.getByRole("button", { name:"素材", exact: true }).click();
  await expect(page.locator('[data-veditor-drop="timeline"]')).toBeVisible();
  await page.getByRole("button", { name:"AI 剪辑", exact: true }).click();
  await expect(cards).toHaveCount(2);
  await page.getByText("AI 字幕与校对", { exact: true }).click();
  await expect(page.locator('[data-panel="subtitle"]')).toBeVisible();
});

test("新工程显示导入入口，导出默认简洁且可展开", async ({ page }) => {
  await page.goto("/");
  await expect(page.locator(".asset-card").first()).toBeVisible();
  await page.keyboard.press("Control+n");
  await page.getByRole("button", { name: /放弃并继续/ }).click();
  await expect(page.getByText("从第一段画面开始")).toBeVisible();
  await expect(page.getByText("选择照片和视频")).toBeEnabled();
  await page.getByRole("button", { name: "导出", exact: true }).click();
  await expect(page.locator('[data-select="export-encoder"]')).toHaveCount(0);
  await page.getByText("高级设置", { exact: true }).click();
  await expect(page.locator('[data-select="export-encoder"]')).toBeVisible();
});

test("智能筛选可复核、完整保留、配乐和剪辑一起撤销", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("button", { name:"AI 剪辑", exact: true }).click();
  await page.getByTitle("追加 mock-video.mp4").click();
  await expect(page.locator(".story-shot")).toHaveCount(2);
  const before = await page.evaluate(() => window.__veditorMock.doc);
  await page.getByText("制作短版", { exact: true }).click();
  const modal = page.getByRole("dialog");
  await modal.getByText("智能筛选").click();
  await expect(modal.getByText(/与第 1 镜取样相似/)).toBeVisible();
  const pin = modal.getByText("完整保留").last();
  await pin.click();
  await expect(modal.getByText("跳过建议项")).toBeDisabled();
  await pin.click();
  await modal.getByText("跳过建议项").click();
  await expect(modal.getByRole("checkbox").last()).not.toBeChecked();
  await modal.getByLabel("短版配乐").selectOption("a2");
  await expect(modal.getByText(/配乐音量 25%/)).toBeVisible();
  expect(await page.evaluate(() => window.__veditorMock.doc)).toEqual(before);
  await modal.getByText("试看", { exact: true }).click();
  const slider = modal.getByLabel("短版播放位置");
  await expect(slider).toHaveAttribute("max", "89");
  await slider.press("End");
  await expect(modal.getByText("重播")).toBeVisible();
  expect(await page.evaluate(() => window.__veditorMock.doc)).toEqual(before);
  await modal.getByText("返回调整").click();
  await expect(modal.getByLabel("短版配乐")).toHaveValue("a2");
  await modal.getByText("应用短版").click();
  await expect(page.locator(".story-shot")).toHaveCount(1);
  await expect(page.getByText(/为保护轨道同步/)).toBeVisible();
  expect(
    await page.evaluate(() =>
      window.__veditorMock.doc.clips.some(
        (c) => c.volume === 0.25 && c.asset.asset_id === "a2",
      ),
    ),
  ).toBe(true);
  await page.getByTitle("撤销 (Ctrl+Z)").click();
  await expect(page.locator(".story-shot")).toHaveCount(2);
  expect(await page.evaluate(() => window.__veditorMock.doc)).toEqual(before);
});

test("分析后工程内容变化则阻止提交", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("button", { name:"AI 剪辑", exact: true }).click();
  await page.getByText("制作短版", { exact: true }).click();
  const modal = page.getByRole("dialog");
  await expect(modal.getByText("应用短版")).toBeEnabled();
  await page.evaluate(() => {
    window.__veditorMock.doc.clips[0].asset.source_in = 1;
  });
  await modal.getByText("应用短版").click();
  await expect(modal.getByRole("alert")).toContainText("工程已更改");
  expect(
    await page.evaluate(
      () => window.__veditorMock.doc.clips[0].asset.source_in,
    ),
  ).toBe(1);
});

test("构图预览不写工程，确认后可以一键还原", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("button", { name:"AI 剪辑", exact: true }).click();
  await page.getByText("9:16", { exact: true }).click();
  await expect(page.getByText(/1080 × 1920 ·/)).toBeVisible();
  const original = await page.evaluate(() => window.__veditorMock.doc);
  await page.getByText("调整当前镜头构图", { exact: true }).click();
  const modal = page.getByRole("dialog");
  await modal.getByText("推荐构图").click();
  await expect(modal.getByText(/已按取样/)).toBeVisible();
  await modal.getByLabel("裁切位置").press("End");
  expect(await page.evaluate(() => window.__veditorMock.doc)).toEqual(original);
  await modal.getByText("应用构图").click();
  await expect(modal).toBeHidden();
  expect(
    await page.evaluate(() => window.__veditorMock.doc.clips[0].fx.fill_anchor),
  ).toBe(1);
  await page.getByTitle("撤销 (Ctrl+Z)").click();
  await expect
    .poll(() => page.evaluate(() => window.__veditorMock.doc))
    .toEqual(original);
});

test("一句话选取海边并生成竖屏短片，试看不改画布，确认后一起撤销", async ({
  page,
}) => {
  await page.goto("/");
  await page.getByRole("button", { name:"AI 剪辑", exact: true }).click();
  await page.getByTitle("追加 mock-video.mp4").click();
  await expect(page.locator(".story-shot")).toHaveCount(2);
  const before = await page.evaluate(() => window.__veditorMock.doc);
  await page.getByText("制作短版", { exact: true }).click();
  const modal = page.getByRole("dialog");
  const input = modal.getByLabel("一句话剪辑");
  await input.fill("剪成2秒竖屏旅行Vlog，只保留海边，配乐卡点");
  await modal.getByRole("button", { name: "生成方案", exact: true }).click();
  await expect(modal.getByText("画面识别 · 海边")).toBeVisible();
  await expect(modal.getByLabel("短版画幅")).toHaveValue("9:16");
  await expect(modal.getByLabel("短版配乐")).toHaveValue("a2");
  await expect(modal.getByRole("checkbox").last()).not.toBeChecked();
  await modal.getByText("试看", { exact: true }).click();
  await expect(modal.getByLabel("短版播放位置")).toHaveAttribute("max", "59");
  expect(await page.evaluate(() => window.__veditorMock.doc)).toEqual(before);
  await modal.getByText("应用短版").click();
  await expect(page.locator(".story-shot")).toHaveCount(1);
  await expect(page.getByText(/1080 × 1920 ·/)).toBeVisible();
  await page.getByTitle("撤销 (Ctrl+Z)").click();
  await expect
    .poll(() => page.evaluate(() => window.__veditorMock.doc))
    .toEqual(before);
});

test("新指令生成前不能应用旧方案，未匹配时保留已选项", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("button", { name:"AI 剪辑", exact: true }).click();
  await page.getByText("制作短版", { exact: true }).click();
  const dialog = page.getByRole("dialog");
  const input = dialog.getByLabel("一句话剪辑");
  await input.fill("2秒竖屏");
  await dialog.getByRole("button", { name: "生成方案", exact: true }).click();
  await expect(dialog.getByLabel("短版画幅")).toHaveValue("9:16");
  await input.fill("横屏，只要山景");
  await expect(dialog.getByText("应用短版")).toBeDisabled();
  await input.press("Enter");
  await expect(dialog.getByRole("alert")).toContainText("未找到");
  await expect(dialog.getByLabel("短版画幅")).toHaveValue("9:16");
  await expect(dialog.getByRole("checkbox")).toBeChecked();
  await expect(dialog.getByText("试看", { exact: true })).toBeDisabled();
  await input.clear();
  await expect(dialog.getByText("应用短版")).toBeEnabled();
});

test("人物跟随可取消，键盘选人和试看不改工程，应用后可撤销", async ({
  page,
}) => {
  await page.goto("/");
  await page.getByRole("button", { name:"AI 剪辑", exact: true }).click();
  await page.getByText("9:16", { exact: true }).click();
  await expect(page.getByText(/1080 × 1920 ·/)).toBeVisible();
  const before = await page.evaluate(() => window.__veditorMock.doc);
  await page.getByText("调整当前镜头构图", { exact: true }).click();
  const modal = page.getByRole("dialog");
  await modal.getByText("人物跟随").click();
  await modal.getByText("停止分析").click();
  await expect(modal.getByText("应用构图")).toBeDisabled();
  await modal.getByText("人物跟随").click();
  await modal.getByText("人物 2").press("Enter");
  await modal.getByLabel("跟随播放位置").press("End");
  await expect(modal.getByText("重播")).toBeVisible();
  expect(await page.evaluate(() => window.__veditorMock.doc)).toEqual(before);
  await modal.getByText("应用构图").click();
  await expect(modal).toBeHidden();
  const path = await page.evaluate(
    () => window.__veditorMock.doc.clips[0].fx.follow_path,
  );
  expect(path[0][1]).toBeCloseTo(0.85);
  expect(path.at(-1)[1]).toBeCloseTo(0.63);
  await page.getByTitle("撤销 (Ctrl+Z)").click();
  await expect
    .poll(() => page.evaluate(() => window.__veditorMock.doc))
    .toEqual(before);
});

test("强拍优先可试听、切换仅配乐，应用后音画一起撤销", async ({ page }) => {
  // 给浏览器提供两秒可解码的合成鼓点，验证试听期间播放器确实在运行。
  const wav = Buffer.alloc(32044);
  wav.write("RIFF");
  wav.writeUInt32LE(wav.length - 8, 4);
  wav.write("WAVEfmt ", 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(8000, 24);
  wav.writeUInt32LE(16000, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write("data", 36);
  wav.writeUInt32LE(32000, 40);
  for (let i = 0; i < 16000; i++)
    if ((i + 2000) % 4000 < 480)
      wav.writeInt16LE(
        Math.round(12000 * Math.sin(i * Math.PI * 0.03)),
        44 + i * 2,
      );
  await page.route("**/mock-audio.mp3", (r) => {
    const offset = Number(
      r
        .request()
        .headers()
        .range?.match(/bytes=(\d+)/)?.[1] ?? 0,
    );
    return r.fulfill({
      status: 206,
      headers: {
        "Accept-Ranges": "bytes",
        "Content-Range": `bytes ${offset}-${wav.length - 1}/${wav.length}`,
      },
      contentType: "audio/wav",
      body: wav.subarray(offset),
    });
  });
  await page.goto("/");
  await page.getByRole("button", { name:"AI 剪辑", exact: true }).click();
  await page.getByTitle("追加 mock-video.mp4").click();
  await expect(page.locator(".story-shot")).toHaveCount(2);
  const before = await page.evaluate(() => window.__veditorMock.doc);
  await page.getByText("制作短版", { exact: true }).click();
  const modal = page.getByRole("dialog");
  const prompt = modal.getByLabel("一句话剪辑");
  await modal.getByLabel("短版配乐").selectOption("a2");
  await modal.getByText("试试 4 秒").click();
  await expect(modal.getByText(/已对齐 1 \/ 1/)).toBeVisible();
  await prompt.fill("剪成3秒，强拍优先");
  await prompt.press("Enter");
  await expect(modal.getByText("强拍优先", { exact: true })).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  await expect(modal.getByText(/已对齐 1 \/ 1/)).toBeVisible();
  await modal.getByText("仅配乐", { exact: true }).click();
  await expect(modal.getByText(/保留原切点/)).toBeVisible();
  await expect(modal.getByLabel("短版配乐")).toHaveValue("a2");
  await modal.getByText("强拍优先", { exact: true }).click();
  await modal.getByText("试看", { exact: true }).click();
  await modal.getByText("试听切点").click();
  await expect(modal.getByText(/1.27 秒 · 已卡点/)).toBeVisible();
  const music = page.locator('video[src*="mock-audio.mp3"]').last();
  await expect
    .poll(() =>
      music.evaluate(
        (v: HTMLVideoElement) =>
          !v.paused &&
          v.readyState >= 2 &&
          v.currentTime > 0.4 &&
          v.volume === 0.25,
      ),
    )
    .toBe(true);
  await modal.getByText("再听一次").click();
  expect(await page.evaluate(() => window.__veditorMock.doc)).toEqual(before);
  await modal.getByText("应用短版").click();
  await expect(modal).toBeHidden();
  expect(
    await page.evaluate(() =>
      window.__veditorMock.doc.clips
        .filter((c) => c.lane !== "Audio" && c.asset.asset_id === "a1")
        .map((c) => c.duration),
    ),
  ).toEqual([38, 52]);
  await page.getByTitle("撤销 (Ctrl+Z)").click();
  await expect
    .poll(() => page.evaluate(() => window.__veditorMock.doc))
    .toEqual(before);
});

test("精彩片段可还原原入点，试看和应用同步裁剪原声", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("button", { name:"AI 剪辑", exact: true }).click();
  await page.getByTitle("追加 mock-video.mp4").click();
  await expect(page.locator(".story-shot")).toHaveCount(2);
  const original = await page.evaluate(() => window.__veditorMock.doc);
  await page.getByText("制作短版", { exact: true }).click();
  const modal = page.getByRole("dialog");
  const prompt = modal.getByLabel("一句话剪辑");
  await prompt.fill("剪成3秒");
  await prompt.press("Enter");
  await modal.getByText("提取精彩片段").click();
  await expect(modal.getByText("已调整 2 个入点")).toBeVisible();
  await modal.getByLabel("第 1 镜恢复原入点").click();
  await expect(modal.getByText("已调整 1 个入点")).toBeVisible();
  await modal.getByText("试看", { exact: true }).click();
  await expect(modal.getByLabel("短版播放位置")).toBeVisible();
  expect(await page.evaluate(() => window.__veditorMock.doc)).toEqual(original);
  await modal.getByText("应用短版").click();
  await expect(modal).toBeHidden();
  const clips = await page.evaluate(() => window.__veditorMock.doc.clips);
  expect(clips.map((c) => c.asset.source_in)).toEqual([0, 1.5, 1.5]);
  await page.getByTitle("撤销 (Ctrl+Z)").click();
  await expect
    .poll(() => page.evaluate(() => window.__veditorMock.doc))
    .toEqual(original);
});

test("新工程先选素材，空白工作区隐藏剪辑控件", async ({ page }) => {
  await page.goto("/");
  await expect(page.locator(".asset-card").first()).toBeVisible();
  await page.keyboard.press("Control+n");
  await page.getByRole("button", { name: /放弃并继续/ }).click();
  await expect(page.getByText("选择照片和视频")).toBeVisible();
  await expect(page.getByText("打开工程", { exact: true })).toBeVisible();
  await expect(page.locator(".story-deck,.story-side")).toHaveCount(0);
  await expect(page.locator(".home-still")).toHaveCSS(
    "background-image",
    /coast/,
  );
});

test("AI 面板直接生成待确认方案，可用键盘排序并撤销", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("button", { name:"AI 剪辑", exact: true }).click();
  await page.getByTitle("追加 mock-video.mp4").click();
  const shots = page.locator(".story-shot");
  await expect(shots).toHaveCount(2);
  await shots.first().press("ArrowRight");
  await expect(shots.last()).toBeFocused();
  await expect(shots.last()).toHaveAttribute("aria-current", "true");
  const original = await page.evaluate(() => window.__veditorMock.doc);
  await shots.last().press("Alt+ArrowLeft");
  await expect
    .poll(() =>
      page.evaluate(
        () => window.__veditorMock.doc.clips.find((c) => c.id === "c1")!.start,
      ),
    )
    .toBe(90);
  await page.keyboard.press("Control+z");
  await expect
    .poll(() => page.evaluate(() => window.__veditorMock.doc))
    .toEqual(original);
  const entry = page.getByLabel("想剪成什么样？");
  await entry.fill("剪成 4 秒竖屏");
  await entry.press("Enter");
  const modal = page.getByRole("dialog");
  await expect(modal.getByText(/方案已生成/)).toBeVisible();
  await expect(modal.getByLabel("短版画幅")).toHaveValue("9:16");
  await expect(modal.getByText(/→ 4.0 秒/)).toBeVisible();
  expect(await page.evaluate(() => window.__veditorMock.doc)).toEqual(original);
  await modal.getByText("取消", { exact: true }).click();
  await expect(entry).toHaveValue("剪成 4 秒竖屏");
});
