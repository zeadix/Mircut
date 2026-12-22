import {readFileSync} from "node:fs";
import {test,expect} from "@playwright/test";

// 可选的本地真实 VP9 解码测量，Playwright 仅模拟工程 IPC，不访问网络。
test("1080p30 预热后连续播放 30 秒的实际画面提交率",async({page})=>{
  const source=process.env.MIRCUT_BENCH_WEBM;
  test.skip(!source,"需指定至少 33 秒的本地 1080p30 WebM");
  test.setTimeout(55000);
  const media=readFileSync(source!);
  await page.route("**/fixture.webm",async route=>{
    const range=route.request().headers().range;
    const [,first,last]=range?.match(/bytes=(\d+)-(\d*)/)??[];
    const start=Number(first)||0,end=last?Number(last):media.length-1;
    await route.fulfill({status:206,body:media.subarray(start,end+1),contentType:"video/webm",headers:{"Accept-Ranges":"bytes","Content-Range":"bytes "+start+"-"+end+"/"+media.length}});
  });
  page.on("console",msg=>{if(msg.text().includes("FRAME"))console.log(msg.text())});
  await page.goto("/");
  await page.locator(".asset-card").first().waitFor();
  await page.evaluate(()=>{
    const d=window.__veditorMock.doc;
    Object.assign(d.assets[0],{path:"/fixture.webm",duration_secs:33,width:1920,height:1080});
    d.clips[0].duration=990;d.clips[0].asset.source_out=33;
  });
  await page.keyboard.press("m");
  await expect(page.locator(".tl-tc")).toContainText("00:33.00");
  await page.getByTitle("画布与播放设置").click();
  await page.locator('[data-select="play-engine"]').click();
  await page.locator('[data-select-popup="play-engine"] [data-value="realtime"]').click();
  await page.getByTitle("播放(空格)",{exact:true}).click();
  const video=page.locator(".continuous-preview").first();
  await expect(video).toBeVisible();
  const result=await video.evaluate(async(el:HTMLVideoElement)=>{
    const frame=()=>new Promise<VideoFrameCallbackMetadata>((resolve,reject)=>{
      const timeout=setTimeout(()=>reject(Error("解码超时 "+[el.currentTime,el.readyState,el.isConnected,el.error?.message,el.paused,el.ended].join("/"))),2000);
      el.requestVideoFrameCallback((_,m)=>{clearTimeout(timeout);resolve(m)});
    });
    while((await frame()).mediaTime<1){}
    const start=performance.now(),a=await frame();
    let b=a;
    while(performance.now()-start<30000)b=await frame();
    return {elapsed:performance.now()-start,mediaSeconds:b.mediaTime-a.mediaTime,frames:b.presentedFrames-a.presentedFrames,dropped:el.getVideoPlaybackQuality().droppedVideoFrames,width:el.videoWidth};
  });
  console.log("1080p30",result);
  expect(result.width).toBe(1920);
  expect(result.frames).toBeGreaterThanOrEqual(855);
  expect(Math.abs(result.mediaSeconds-30)).toBeLessThan(.2);
});
