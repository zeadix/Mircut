import { test, expect, type Page } from "@playwright/test";
const doc = (page:Page)=>page.evaluate(()=>window.__veditorMock.doc);
const button = (page:Page,name:string)=>page.getByRole("button",{name,exact:true});
const sample = (page:Page,name:string)=>button(page,"打开示例 · "+name).click();
const home = (page:Page)=>button(page,"返回主页").click();

test("晨光主页可用键盘启动，深浅主题和小窗口无裁切",async({page},info)=>{
  await page.goto("/?home");
  await expect(page.locator(".launch-card")).toHaveCount(3);
  await expect(page.locator(".editor-header")).toHaveCount(0);
  await expect(page.locator(".launch-resume")).toHaveCount(0);
  for(const [width,height] of [[1440,900],[1280,800],[960,640]]){
    await page.setViewportSize({width,height});
    await expect(page.locator(".launch-card").last()).toBeInViewport({ratio:0.99});
    expect(await page.locator(".launch-main").evaluate(el=>el.scrollWidth-el.clientWidth)).toBe(0);
    await page.screenshot({path:info.outputPath("launch-"+width+".png"),animations:"disabled"});
  }
  await page.evaluate(()=>document.documentElement.dataset.theme="dark");
  await page.screenshot({path:info.outputPath("launch-dark.png"),animations:"disabled"});
  await button(page,"快捷键").click();
  await expect(page.getByRole("dialog")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).toBeHidden();
  await button(page,"新建工程").focus();
  await page.keyboard.press("Enter");
  await expect(page.getByText("选择照片和视频")).toBeVisible();
});

test("示例可以实际编辑，回主页不丢修改，取消切换和撤销后能打开其他示例",async({page})=>{
  await page.goto("/?home");
  await sample(page,"沿海旅行 Vlog");
  await expect(page.locator(".project-save")).toContainText("示例副本");
  const initial=await doc(page);
  expect(initial.clips).toHaveLength(4);
  await page.locator('[data-veditor-drop="timeline"] canvas').first().click({position:{x:19,y:16}});
  await button(page,"分割选中片段").click();
  await expect.poll(async()=>(await doc(page)).clips.length).toBe(5);
  await home(page);
  const edited=await doc(page);
  await page.keyboard.press("Control+z");
  expect(await doc(page)).toEqual(edited);
  await sample(page,"车窗边的日记");
  await page.getByRole("dialog").getByRole("button",{name:/取.*消/}).click();
  await expect(page.locator(".launch-resume")).toBeEnabled();
  expect(await doc(page)).toEqual(edited);
  await page.locator(".launch-resume").click();
  await page.keyboard.press("Control+z");
  await expect.poll(()=>doc(page)).toEqual(initial);
  await home(page);
  await sample(page,"车窗边的日记");
  await expect(page.locator(".project-save")).toContainText("车窗边");
  expect((await doc(page)).subtitles?.cues).toHaveLength(3);
  await home(page);
  await button(page,"字幕配音").click();
  await expect(page.getByRole("dialog")).toContainText("字幕配音");
  await page.keyboard.press("Escape");
  await home(page);
  await button(page,"示例工程").click();
  await sample(page,"八秒追光");
  await expect(page.locator(".project-save")).toContainText("八秒追光");
  const music=await doc(page);
  expect(music.tracks).toHaveLength(2);
  expect(music.clips.filter(c=>c.lane==="Video")).toHaveLength(8);
  expect(music.clips.find(c=>c.lane==="Audio")?.duration).toBe(240);
});

test("打开示例失败保留原工程，收藏搜索与保存副本",async({page})=>{
  await page.goto("/?home");
  await sample(page,"沿海旅行 Vlog");
  await page.evaluate(()=>{
    const api=(window as any).__TAURI_INTERNALS__,invoke=api.invoke;
    api.invoke=async(cmd:string,args:any)=>{
      if(cmd==="plugin:dialog|save") return "/tmp/练习作品.json";
      if(cmd==="open_example") throw Error("示例素材不可写");
      return invoke(cmd,args);
    };
  });
  await page.locator(".project-save").click();
  await expect(page.locator(".project-save")).toContainText("已保存");
  const saved=await doc(page);
  await home(page);
  await sample(page,"车窗边的日记");
  await expect(page.getByRole("status")).toContainText("示例素材不可写");
  expect(await doc(page)).toEqual(saved);
  await button(page,"收藏练习作品").click();
  await button(page,"我的收藏").click();
  await button(page,"列表视图").click();
  await page.getByLabel("搜索工程").fill("不存在");
  await expect(page.getByText("没有匹配的工程")).toBeVisible();
  await page.getByLabel("搜索工程").fill("练习");
  await page.locator(".launch-card .launch-cover-btn").click();
  await expect(page.locator(".project-save")).toContainText("练习作品");
  await home(page);
  await button(page,"我的收藏").click();
  await button(page,"取消收藏练习作品").click();
  await expect(page.locator(".launch-card")).toHaveCount(0);
});

test("恢复工程从主页继续，AI 和字幕入口保留当前工程",async({page})=>{
  await page.goto("/");
  await home(page);
  const before=await doc(page);
  await button(page,"AI 成片").click();
  await expect(page.locator(".story-assist textarea")).toBeVisible();
  await home(page);
  await button(page,"自动字幕").click();
  await expect(page.getByRole("dialog")).toBeVisible();
  await page.keyboard.press("Escape");
  expect(await doc(page)).toEqual(before);
});

test("首页卡点先选镜头与音乐，取消草稿不改切点",async({page})=>{
  await page.goto("/?home");
  await page.evaluate(()=>{
    const api=(window as any).__TAURI_INTERNALS__,invoke=api.invoke;
    const picks=[["/tmp/one.mp4","/tmp/two.mp4"],"/tmp/music.wav"];
    api.invoke=async(cmd:string,args:unknown)=>cmd==="plugin:dialog|open"?picks.shift():invoke(cmd,args);
  });
  await button(page,"音乐卡点").click();
  await expect(page.getByLabel("短版配乐")).not.toHaveValue("");
  const before=await doc(page);
  expect(before.clips.filter(c=>c.lane==="Video")).toHaveLength(2);
  await page.getByRole("dialog").getByText("取消",{exact:true}).click();
  expect(await doc(page)).toEqual(before);
});
