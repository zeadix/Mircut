import { test, expect } from "@playwright/test";

/**
 * 文件轨音频区域交互回归:
 * 1. 音频块音量包络线可实时拖拽编辑(set_keyframe 提交)
 * 2. 拖拽音频区域可整体移动文件块(视频+音频兄弟块同步 move_clips)
 */

// 用当前主题的颜色对照实际画布像素，允许 2D Canvas 抗锯齿造成的少量混色。
function countInk(page: import("@playwright/test").Page, token: string, area: [number,number,number,number]) {
  return page.evaluate(({token,area}) => {
    const canvas = document.querySelector('[data-veditor-drop="timeline"] canvas') as HTMLCanvasElement;
    const sample = document.createElement("canvas").getContext("2d")!;
    sample.fillStyle = getComputedStyle(document.documentElement).getPropertyValue(token).trim();
    sample.fillRect(0,0,1,1);
    const [r,g,b] = sample.getImageData(0,0,1,1).data;
    const {data} = canvas.getContext("2d")!.getImageData(...area);
    let count = 0;
    for (let i=0; i<data.length; i+=4) {
      if (Math.max(Math.abs(data[i]-r), Math.abs(data[i+1]-g), Math.abs(data[i+2]-b)) < 24) count++;
    }
    return count;
  }, {token,area});
}

test("文件轨:音频包络编辑 + 音频区拖拽整体移动", async ({ page }) => {
  // 注入:包装 invoke 记录调用;mock 文档就绪后补一个音频块(与视频块同位)
  await page.addInitScript(() => {
    const timer = setInterval(() => {
      const w = window as unknown as {
        __TAURI_INTERNALS__?: { invoke: (cmd: string, args?: Record<string, unknown>) => Promise<unknown> };
        __mockDoc?: {
          clips: Record<string, unknown>[];
        };
        __calls?: { cmd: string; args: Record<string, unknown> }[];
      };
      if (w.__TAURI_INTERNALS__ && w.__mockDoc) {
        clearInterval(timer);
        const orig = w.__TAURI_INTERNALS__.invoke.bind(w.__TAURI_INTERNALS__);
        w.__calls = [];
        w.__TAURI_INTERNALS__.invoke = (cmd, args) => {
          w.__calls!.push({ cmd, args: args ?? {} });
          return orig(cmd, args);
        };
        // 文档替换为仅纯音频块(音乐素材 a2):包络/淡入淡出只属纯音频块,
        // 且避免与视频块同位重叠(hitTest 命中视频代表导致编辑被拒)
        w.__mockDoc.clips = [{
          id: "cAudio", track_id: "f1", start: 0, duration: 90,
          asset: { asset_id: "a2", source_in: 0, source_out: 2 },
          speed: 1, volume: 1, muted: false, lane: "Audio",
          fx: undefined, text: undefined,
        }];
      }
    }, 5);
  });

  await page.goto("/");
  await expect(page.locator(".asset-card").first()).toBeVisible();

  // 触发 refresh 让补入的音频块进入应用状态(m 键打点会 refresh)
  await page.keyboard.press("m");
  await page.waitForTimeout(600);

  const canvas = page.locator('[data-veditor-drop="timeline"] canvas').first();
  const box = await canvas.boundingBox();
  expect(box).toBeTruthy();

  // File 轨几何(未折叠):时间行[0,20) + 单一内容行[20,120)
  // 纯音频块波形铺满内容行;包络铺满内容行(ENV_MAX=1.5):
  // 层高 90(标题 30+内容 60):envLaneTop=32,envLaneH=56
  // v=1 → envY = 32+56-3-(1/1.5)×48 ≈ 53;v=0.8 → ≈ 59
  // 音频块 x: start=0 dur=90ticks @0.5px/tick = 45px;主体中部 x=22(避开 ±10px 边缘区)
  const midX = box!.x + 22;

  const envelopePixels = () => countInk(page, "--clip-env", [12, 50, 24, 8]);
  const wavePixels = await countInk(page, "--clip-wave", [6, 32, 36, 54]);
  expect(wavePixels, "普通模式音频区应显示波形").toBeGreaterThan(10);
  // 曲线常显(新行为):非编辑模式也显示包络线,但不可编辑 ——
  // 拖拽节点应被忽略(不提交 set_keyframe)
  expect(await envelopePixels(), "曲线常显").toBeGreaterThan(5);
  await page.mouse.click(midX, box!.y + 78); // 先选中音频块
  await page.waitForTimeout(200);
  // 确保未进入编辑模式(退出按钮不存在)
  expect(page.locator("aside").last().getByRole("button", { name: "完成" })).toHaveCount(0);
  await page.mouse.move(midX, box!.y + 53);
  await page.mouse.down();
  await page.mouse.move(midX + 8, box!.y + 63, { steps: 5 });
  await page.mouse.up();
  await page.waitForTimeout(400);
  expect(
    await page.evaluate(() => {
      const calls = (window as unknown as { __calls?: { cmd: string; args: Record<string, unknown> }[] }).__calls ?? [];
      return calls.filter((c) => c.cmd === "set_keyframe").length;
    }),
    "非编辑模式拖节点不应提交"
  ).toBe(0);

  // ===== 1. 音频包络编辑:属性面板「曲线编辑」进入,按住音量线(v=1 → y≈96)拖拽 =====
  const rightAside = page.locator("aside").last();
  await rightAside.getByRole("button", { name: "曲线编辑" }).click();
  await expect(rightAside.getByText("音量曲线编辑中")).toBeVisible({ timeout: 5000 });
  await page.waitForTimeout(200);
  // 编辑模式下包络线节点可编辑
  expect(await envelopePixels(), "编辑模式应显示音量节点曲线").toBeGreaterThan(5);
  const envY = box!.y + 53;
  await page.mouse.move(midX, envY);
  await page.mouse.down();
  await page.mouse.move(midX + 8, envY + 10, { steps: 5 });
  await page.mouse.up();
  await page.waitForTimeout(400);

  const envCall = await page.evaluate(() => {
    const calls = (window as unknown as { __calls?: { cmd: string; args: Record<string, unknown> }[] }).__calls ?? [];
    return calls.find((c) => c.cmd === "set_keyframe") ?? null;
  });
  expect(envCall).toBeTruthy();
  expect(envCall!.args.clipId).toBe("cAudio");
  expect(envCall!.args.prop).toBe("volume");

  // 完成(保存)退出:包络线仍在(常显),但退出编辑态
  await rightAside.getByRole("button", { name: "完成" }).click();
  await page.waitForTimeout(200);

  // ===== 2. 音频区拖拽整体移动:在包络线之外(y=110)按下拖动 =====
  await page.mouse.move(midX, box!.y + 78);
  await page.mouse.down();
  await page.mouse.move(midX + 60, box!.y + 78, { steps: 8 });
  await page.mouse.up();
  await page.waitForTimeout(400);

  const moveCall = await page.evaluate(() => {
    const calls = (window as unknown as { __calls?: { cmd: string; args: Record<string, unknown> }[] }).__calls ?? [];
    const mc = calls.filter((c) => c.cmd === "move_clips").pop() ?? null;
    if (mc) return mc;
    const singles = calls.filter((c) => c.cmd === "move_clip");
    return singles.length > 0 ? { cmd: "move_clip", args: { count: singles.length } } : null;
  });
  expect(moveCall).toBeTruthy();

  // 纯音频块移动:提交条目为该音频块
  const movedIds = await page.evaluate(() => {
    const calls = (window as unknown as { __calls?: { cmd: string; args: Record<string, unknown> }[] }).__calls ?? [];
    const mc = calls.filter((c) => c.cmd === "move_clips").pop();
    if (!mc) return null;
    const entries = mc.args.entries as { clip_id: string }[];
    return entries.map((e) => e.clip_id).sort();
  });
  expect(movedIds).toContain("cAudio");
});

test("回归:抓音频区拖到视频行,lane 保持 Audio 且配对同行", async ({ page }) => {
  await page.addInitScript(() => {
    const timer = setInterval(() => {
      const w = window as unknown as {
        __TAURI_INTERNALS__?: { invoke: (cmd: string, args?: Record<string, unknown>) => Promise<unknown> };
        __mockDoc?: { clips: Record<string, unknown>[] };
        __calls?: { cmd: string; args: Record<string, unknown> }[];
      };
      if (w.__TAURI_INTERNALS__ && w.__mockDoc) {
        clearInterval(timer);
        const orig = w.__TAURI_INTERNALS__.invoke.bind(w.__TAURI_INTERNALS__);
        w.__calls = [];
        w.__TAURI_INTERNALS__.invoke = (cmd, args) => {
          w.__calls!.push({ cmd, args: args ?? {} });
          return orig(cmd, args);
        };
        const mk = (id: string, asset: string, start: number, lane: string) => ({
          id, track_id: "f1", start, duration: 90,
          asset: { asset_id: asset, source_in: 0, source_out: 3 },
          lane, speed: 1, volume: 1, muted: false, fx: undefined,
        });
        w.__mockDoc.clips = [
          mk("c1", "a1", 0, "Video"), mk("cAudio", "a1", 0, "Audio"),
          mk("Bv", "a2", 180, "Video"), mk("Ba", "a2", 180, "Audio"),
        ];
      }
    }, 5);
  });

  await page.goto("/");
  await page.locator(".asset-card").first().waitFor({ timeout: 10000 });
  await page.keyboard.press("m");
  await page.waitForTimeout(600);

  const canvas = page.locator('[data-veditor-drop="timeline"] canvas').first();
  const box = await canvas.boundingBox();
  expect(box).toBeTruthy();

  // 从音频行(y=110)抓起,拖到视频行(y=50)释放 —— lane 不得被改成 Video
  await page.mouse.move(box!.x + 22, box!.y + 78);
  await page.mouse.down();
  await page.mouse.move(box!.x + 100, box!.y + 60, { steps: 8 });
  await page.mouse.up();
  await page.waitForTimeout(400);

  const entries = await page.evaluate(() => {
    const calls = (window as unknown as { __calls?: { cmd: string; args: { entries?: { clip_id: string; new_start: number; lane?: string }[] } }[] }).__calls ?? [];
    const mc = calls.filter((c) => c.cmd === "move_clips").pop();
    return mc?.args.entries ?? null;
  });
  expect(entries).toBeTruthy();
  const byId = new Map((entries ?? []).map((e) => [e.clip_id, e]));
  const audioEntry = byId.get("cAudio");
  const videoEntry = byId.get("c1");
  expect(audioEntry, "音频块在移动条目中").toBeTruthy();
  expect(videoEntry, "视频块在移动条目中").toBeTruthy();
  // 关键回归:lane 保持 Audio(旧实现按光标行改成 Video → 同素材两 clip 同 lane 叠加)
  expect(audioEntry!.lane).toBe("Audio");
  expect(videoEntry!.lane).toBe("Video");
  // 配对同起点
  expect(audioEntry!.new_start).toBe(videoEntry!.new_start);
});

test("编辑模式:拖拽既有音量节点 → 提交同时间新值", async ({ page }) => {
  await page.addInitScript(() => {
    const timer = setInterval(() => {
      const w = window as unknown as {
        __TAURI_INTERNALS__?: { invoke: (cmd: string, args?: Record<string, unknown>) => Promise<unknown> };
        __mockDoc?: { clips: Record<string, unknown>[] };
        __calls?: { cmd: string; args: Record<string, unknown> }[];
      };
      if (w.__TAURI_INTERNALS__ && w.__mockDoc) {
        clearInterval(timer);
        const orig = w.__TAURI_INTERNALS__.invoke.bind(w.__TAURI_INTERNALS__);
        w.__calls = [];
        w.__TAURI_INTERNALS__.invoke = (cmd, args) => {
          w.__calls!.push({ cmd, args: args ?? {} });
          return orig(cmd, args);
        };
        // 文档替换为仅纯音频块(带音量节点):包络编辑仅纯音频块
        w.__mockDoc.clips = [{
          id: "cAudio",
          track_id: "f1",
          start: 0,
          duration: 90,
          asset: { asset_id: "a2", source_in: 0, source_out: 2 },
          speed: 1,
          volume: 1,
          muted: false,
          lane: "Audio",
          fx: { volume: { keyframes: [{ t: 30, value: 0.8, interp: "Smooth" }] } },
          text: undefined,
        }];
      }
    }, 5);
  });

  await page.goto("/");
  await page.locator(".asset-card").first().waitFor({ timeout: 10000 });
  await page.keyboard.press("m");
  await page.waitForTimeout(600);

  // 选中音频块 → 属性面板进入曲线编辑
  const canvas0 = page.locator('[data-veditor-drop="timeline"] canvas').first();
  const box0 = await canvas0.boundingBox();
  await page.mouse.click(box0!.x + 20, box0!.y + 78);
  await page.waitForTimeout(200);
  const aside0 = page.locator("aside").last();
  await aside0.getByRole("button", { name: "曲线编辑" }).click();
  await expect(aside0.getByText("音量曲线编辑中")).toBeVisible({ timeout: 5000 });
  await page.waitForTimeout(200);

  const canvas = page.locator('[data-veditor-drop="timeline"] canvas').first();
  const box = await canvas.boundingBox();
  expect(box).toBeTruthy();

  // 节点:t=30 → x=15px;v=0.8 → envY(0.8, 14, 56) ≈ 41(canvas 内)
  const nodeX = box!.x + 15;
  const nodeY = box!.y + 59;
  await page.mouse.move(nodeX, nodeY);
  await page.mouse.down();
  await page.mouse.move(nodeX, nodeY + 12, { steps: 5 });
  await page.mouse.up();
  await page.waitForTimeout(400);

  const envCall = await page.evaluate(() => {
    const calls = (window as unknown as { __calls?: { cmd: string; args: Record<string, unknown> }[] }).__calls ?? [];
    return calls.find((c) => c.cmd === "set_keyframe") ?? null;
  });
  expect(envCall, "节点拖拽应提交 set_keyframe").toBeTruthy();
  expect(envCall!.args.clipId).toBe("cAudio");
  expect(envCall!.args.prop).toBe("volume");
  // 时间固定为节点原位(仅调值)
  expect(envCall!.args.t).toBe(30);
  const val = envCall!.args.value as number;
  expect(val).toBeLessThan(0.8); // 向下拖 → 音量降低
});

test("回归:点击音频行即选中整个文件块(主题色手柄)", async ({ page }) => {
  await page.addInitScript(() => {
    const timer = setInterval(() => {
      const w = window as unknown as {
        __TAURI_INTERNALS__?: { invoke: (cmd: string, args?: Record<string, unknown>) => Promise<unknown> };
        __mockDoc?: { clips: Record<string, unknown>[] };
      };
      if (w.__TAURI_INTERNALS__ && w.__mockDoc) {
        clearInterval(timer);
        const mk = (id: string, lane: string) => ({
          id, track_id: "f1", start: 0, duration: 90,
          asset: { asset_id: "a1", source_in: 0, source_out: 3 },
          lane, speed: 1, volume: 1, muted: false, fx: undefined,
        });
        w.__mockDoc.clips = [mk("c1", "Video"), mk("cAudio", "Audio")];
      }
    }, 5);
  });

  await page.goto("/");
  await page.locator(".asset-card").first().waitFor({ timeout: 10000 });
  await page.keyboard.press("m");
  await page.waitForTimeout(600);

  const canvas = page.locator('[data-veditor-drop="timeline"] canvas').first();
  const box = await canvas.boundingBox();
  expect(box).toBeTruthy();

  const handlePixels = () => countInk(page, "--accent", [0, 53, 8, 14]);
  const before = await handlePixels();
  // 点击音频行中部(x=22 在块主体,y=110 在音频行)
  await page.mouse.click(box!.x + 22, box!.y + 78);
  await page.waitForTimeout(300);
  const after = await handlePixels();

  expect(after, "点击音频行后应出现选中主题色手柄").toBeGreaterThan(before);
  expect(after).toBeGreaterThan(10);
});

test("回归:左缘向左拖=向左修剪(非移动);右缘同理", async ({ page }) => {
  await page.addInitScript(() => {
    const timer = setInterval(() => {
      const w = window as unknown as {
        __TAURI_INTERNALS__?: { invoke: (cmd: string, args?: Record<string, unknown>) => Promise<unknown> };
        __mockDoc?: { clips: Record<string, unknown>[] };
        __calls?: { cmd: string; args: Record<string, unknown> }[];
      };
      if (w.__TAURI_INTERNALS__ && w.__mockDoc) {
        clearInterval(timer);
        const orig = w.__TAURI_INTERNALS__.invoke.bind(w.__TAURI_INTERNALS__);
        w.__calls = [];
        w.__TAURI_INTERNALS__.invoke = (cmd, args) => {
          w.__calls!.push({ cmd, args: args ?? {} });
          return orig(cmd, args);
        };
        const mk = (id: string, asset: string, start: number, lane: string, sIn = 0) => ({
          id, track_id: "f1", start, duration: 90,
          asset: { asset_id: asset, source_in: sIn, source_out: sIn + 3 },
          lane, speed: 1, volume: 1, muted: false, fx: undefined,
        });
        // 两块首尾相接:A[0,90) B[90,180) —— B 左缘 = A 右缘(贴缝)
        // B 的源入点=1s:左缘可向左修 1s(测试源边界内修剪)
        w.__mockDoc.clips = [
          mk("c1", "a1", 0, "Video"), mk("cAudio", "a1", 0, "Audio"),
          mk("Bv", "a2", 90, "Video", 1), mk("Ba", "a2", 90, "Audio", 1),
        ];
      }
    }, 5);
  });

  await page.goto("/");
  await page.locator(".asset-card").first().waitFor({ timeout: 10000 });
  await page.keyboard.press("m");
  await page.waitForTimeout(600);

  const canvas = page.locator('[data-veditor-drop="timeline"] canvas').first();
  const box = await canvas.boundingBox();
  expect(box).toBeTruthy();

  const lastTrim = () =>
    page.evaluate(() => {
      const calls = (window as unknown as { __calls?: { cmd: string; args: Record<string, unknown> }[] }).__calls ?? [];
      const tc = calls.filter((c) => c.cmd === "trim_clip").pop();
      if (tc) return tc.args;
      return null;
    });

  // B 块左缘在 x=45px;抓缝(B 左缘 ±10px 内),从 x=48 向左拖 30px
  // 期望:trim_clip(clipId=Bv, edge=left, newStart < 90) —— 而非 move_clips
  await page.evaluate(() => {
    (window as unknown as { __calls?: unknown[] }).__calls!.length = 0;
  });
  await page.mouse.move(box!.x + 48, box!.y + 60);
  await page.mouse.down();
  await page.mouse.move(box!.x + 18, box!.y + 60, { steps: 8 });
  await page.mouse.up();
  await page.waitForTimeout(400);
  // 边缘拖拽绝不允许变成移动
  const movesL = await page.evaluate(() => {
    const calls = (window as unknown as { __calls?: { cmd: string }[] }).__calls ?? [];
    return calls.filter((c) => c.cmd === "move_clips" || c.cmd === "move_clip").length;
  });
  expect(movesL, "左缘拖拽不得产生移动命令").toBe(0);

  // 双块联动:主块+兄弟块各提交一次 trim;取最后两条
  const trimsL = await page.evaluate(() => {
    const calls = (window as unknown as { __calls?: { cmd: string; args: Record<string, unknown> }[] }).__calls ?? [];
    return calls.filter((c) => c.cmd === "trim_clip").slice(-2).map((c) => c.args);
  });
  expect(trimsL, "一次拖边只提交一个修剪命令").toHaveLength(1);
  const linkedL=await page.evaluate((id)=>{
    const doc=window.__veditorMock.doc;
    const ref=doc.clips.find(c=>c.id===id)!;
    return doc.clips.filter(c=>c.track_id===ref.track_id&&c.asset.asset_id===ref.asset.asset_id&&c.start===ref.start&&c.duration===ref.duration).length;
  },String(trimsL[0].clipId));
  expect(linkedL).toBe(2);
  for (const t of trimsL) {
    expect(t.edge).toBe("left");
    // 源边界钳制:start ≥ 90 - 1s×30tps = 60
    const ns = t.newStart as number;
    expect(ns).toBeGreaterThanOrEqual(60);
    expect(ns).toBeLessThan(90);
  }

  // 正中边缘抓取:x=45px(恰在 B 左缘线上)向左拖 → 仍是修剪
  // mock 现在会真实应用编辑;重载重置种子文档,再跑下一段
  await page.reload();
  await page.locator(".asset-card").first().waitFor({ timeout: 10000 });
  await page.keyboard.press("m");
  await page.waitForTimeout(600);
  await page.evaluate(() => {
    (window as unknown as { __calls?: unknown[] }).__calls!.length = 0;
  });
  await page.mouse.move(box!.x + 45, box!.y + 60);
  await page.mouse.down();
  await page.mouse.move(box!.x + 25, box!.y + 60, { steps: 6 });
  await page.mouse.up();
  await page.waitForTimeout(400);
  const trimsE = await page.evaluate(() => {
    const calls = (window as unknown as { __calls?: { cmd: string; args: Record<string, unknown> }[] }).__calls ?? [];
    return calls.filter((c) => c.cmd === "trim_clip").map((c) => c.args);
  });
  expect(trimsE, "一次拖边只提交一个修剪命令").toHaveLength(1);
  const linkedE=await page.evaluate((id)=>{
    const doc=window.__veditorMock.doc;
    const ref=doc.clips.find(c=>c.id===id)!;
    return doc.clips.filter(c=>c.track_id===ref.track_id&&c.asset.asset_id===ref.asset.asset_id&&c.start===ref.start&&c.duration===ref.duration).length;
  },String(trimsE[0].clipId));
  expect(linkedE).toBe(2);
  for (const t of trimsE) {
    expect(t.edge).toBe("left");
    expect(t.newStart as number).toBeLessThan(90);
  }

  // 块外贴边抓取:x=43px(B 左缘外 2px)向左拖 → 仍是修剪(不落空成框选)
  // mock 现在会真实应用编辑;重载重置种子文档,再跑下一段
  await page.reload();
  await page.locator(".asset-card").first().waitFor({ timeout: 10000 });
  await page.keyboard.press("m");
  await page.waitForTimeout(600);
  await page.evaluate(() => {
    (window as unknown as { __calls?: unknown[] }).__calls!.length = 0;
  });
  await page.mouse.move(box!.x + 43, box!.y + 60);
  await page.mouse.down();
  await page.mouse.move(box!.x + 30, box!.y + 60, { steps: 5 });
  await page.mouse.up();
  await page.waitForTimeout(400);
  const trimsO = await page.evaluate(() => {
    const calls = (window as unknown as { __calls?: { cmd: string; args: Record<string, unknown> }[] }).__calls ?? [];
    return calls.filter((c) => c.cmd === "trim_clip").map((c) => c.args);
  });
  expect(trimsO, "一次拖边只提交一个修剪命令").toHaveLength(1);
  const linkedO=await page.evaluate((id)=>{
    const doc=window.__veditorMock.doc;
    const ref=doc.clips.find(c=>c.id===id)!;
    return doc.clips.filter(c=>c.track_id===ref.track_id&&c.asset.asset_id===ref.asset.asset_id&&c.start===ref.start&&c.duration===ref.duration).length;
  },String(trimsO[0].clipId));
  expect(linkedO).toBe(2);
  for (const t of trimsO) {
    expect(t.edge).toBe("right");
  }

  // 上一项启用了自动前移，先恢复原剪点再测试 B 的右缘。
  await page.keyboard.press("Control+z");
  await expect.poll(()=>page.evaluate(()=>window.__veditorMock.doc.clips.find(c=>c.id==="Bv")?.start)).toBe(90);
  await page.waitForTimeout(200);
  // 右缘:B 块右缘 = 180ticks = 90px,抓 x=87(块内近右缘)向右拖 30px
  await page.evaluate(() => {
    (window as unknown as { __calls?: unknown[] }).__calls!.length = 0;
  });
  await page.mouse.move(box!.x + 87, box!.y + 60);
  await page.mouse.down();
  await page.mouse.move(box!.x + 117, box!.y + 60, { steps: 8 });
  await page.mouse.up();
  await page.waitForTimeout(400);
  const movesR = await page.evaluate(() => {
    const calls = (window as unknown as { __calls?: { cmd: string }[] }).__calls ?? [];
    return calls.filter((c) => c.cmd === "move_clips" || c.cmd === "move_clip").length;
  });
  expect(movesR, "右缘拖拽不得产生移动命令").toBe(0);
  const trimsR = await page.evaluate(() => {
    const calls = (window as unknown as { __calls?: { cmd: string; args: Record<string, unknown> }[] }).__calls ?? [];
    return calls.filter((c) => c.cmd === "trim_clip").slice(-2).map((c) => c.args);
  });
  expect(trimsR, "一次拖边只提交一个修剪命令").toHaveLength(1);
  const linkedR=await page.evaluate((id)=>{
    const doc=window.__veditorMock.doc;
    const ref=doc.clips.find(c=>c.id===id)!;
    return doc.clips.filter(c=>c.track_id===ref.track_id&&c.asset.asset_id===ref.asset.asset_id&&c.start===ref.start&&c.duration===ref.duration).length;
  },String(trimsR[0].clipId));
  expect(linkedR).toBe(2);
  for (const t of trimsR) {
    expect(t.edge).toBe("right");
  }
});
