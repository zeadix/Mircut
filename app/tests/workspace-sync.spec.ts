import { test, expect } from "@playwright/test";

test("旧偏好下时间轴分割、AI 面板排序，撤销重做保留同一剪点和素材入点", async ({
  page,
}) => {
  await page.addInitScript(()=>localStorage.setItem("mircut-workspace","story"));
  await page.goto("/");
  await expect(page.getByRole("button",{name:/分镜快剪|多轨精剪/})).toHaveCount(0);
  const mode = (name: string) =>
    page.getByRole("button", { name, exact: true }).click();
  const canvas = page.locator('[data-veditor-drop="timeline"] canvas').first();
  await canvas.click({ position: { x: 19, y: 16 } });
  const time = page.locator(".precision-transport input");
  const position = await time.inputValue();
  await mode("分割选中片段");
  await mode("AI 剪辑");
  const cards = page.locator(".story-shot");
  await expect(cards).toHaveCount(2);
  await expect(cards.last()).toHaveAttribute("aria-current", "true");
  await expect(cards.last()).toContainText(position);
  await expect(time).toHaveValue(position);
  await cards.last().scrollIntoViewIfNeeded();
  await expect
    .poll(async () => {
      const images = await cards
        .locator("img")
        .evaluateAll((images) => images.map((el) => el.getAttribute("src")));
      return images.every(Boolean) && images[0] !== images[1];
    })
    .toBe(true);
  await page.getByTitle("镜头前移").click();
  await expect(cards.first()).toHaveAttribute("data-clip-id", "c1-s38");

  await expect(time).toHaveValue("00:00.00");
  await expect(page.locator('[data-veditor-layer="c1-s38"]')).toBeVisible();
  await page.getByTitle("撤销 (Ctrl+Z)").click();

  await expect(cards.first()).toHaveAttribute("data-clip-id", "c1");
  await page.getByTitle("撤销 (Ctrl+Z)").click();
  await expect(cards).toHaveCount(1);
  await page.getByTitle("重做 (Ctrl+Shift+Z)").click();
  await expect(cards).toHaveCount(2);
  await cards.last().click();

  await expect(time).toHaveValue(position);
  await expect(page.locator('[data-veditor-layer="c1-s38"]')).toBeVisible();
});

test("主画面下有文字轨，AI 面板可定位叠加画面、字幕、音频和空隙", async ({
  page,
}, info) => {
  await page.setViewportSize({ width: 960, height: 640 });
  await page.goto("/");
  await page.getByRole("button", { name:"AI 剪辑", exact: true }).click();
  await expect(page.locator(".story-shot")).toHaveCount(1);
  await page.evaluate(() => {
    const d = window.__veditorMock.doc;
    const track = d.tracks[0];
    d.tracks.unshift({ ...track, id: "pip", name: "画中画" });
    d.tracks.push(
      { ...track, id: "music", name: "配乐" },
      { ...track, id: "title", name: "标题" },
    );
    const c = d.clips[0];
    c.start = 15;
    d.clips.push(
      { ...c, id: "pip1", track_id: "pip", start: 30, duration: 30 },
      {
        ...c,
        id: "music1",
        track_id: "music",
        start: 0,
        duration: 120,
        lane: "Audio",
        asset: { ...c.asset, asset_id: "a2" },
      },
      {
        ...c,
        id: "title1",
        track_id: "title",
        start: 0,
        duration: 30,
        text: { content: "海边", font_size: 32, color: "#fff" },
      },
    );
    d.subtitles = {
      cues: [{ start: 45, end: 60, text: "出发" }],
      style: { font_size: 32, color: "#fff", outline: null, bold: false },
    };
  });
  await page.getByText("9:16", { exact: true }).click();
  await expect(page.locator(".shot-actions h3")).toContainText("主画面");
  await expect(page.locator(".story-shot")).toHaveCount(1);
  const related = page.locator(".story-related");
  await expect(related.getByText(/文字 · 标题/)).toBeVisible();
  await expect(related.getByText(/音频 · 配乐/)).toBeVisible();
  await expect(related.getByText("主轨空隙")).toHaveCount(2);
  await related.getByText(/字幕 · 出发/).click();
  await expect(page.locator(".precision-transport input")).toHaveValue("00:01.50");
  await related.getByText(/叠加画面 · 画中画/).click();
  await expect(page.getByTitle("镜头前移")).toHaveCount(0);
  await page.screenshot({ path: info.outputPath("related.png") });
  await expect(page.locator(".precision-transport input")).toHaveValue(
    "00:01.00",
  );
  await expect(page.locator('[data-veditor-layer="pip1"]')).toBeVisible();
  await expect(related.getByText(/叠加画面 · 画中画/).locator("..")).toHaveAttribute("aria-pressed","true");
  await page.getByTitle("追加 mock-video.mp4").click();
  await expect(page.locator(".story-shot")).toHaveCount(2);
  await expect(page.locator(".precision-transport input")).toHaveValue("00:03.50");
});
