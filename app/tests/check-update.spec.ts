import { APP_VERSION } from "../src/version";
import { test, expect } from "@playwright/test";

/**
 * 检查更新回归:
 * - 项目菜单「检查更新」打开结果弹窗(当前版本/最新版本)
 * - 公开清单地址未发布时显示错误而不崩溃(占位 URL 场景)
 */
test("检查更新:弹窗显示当前版本,错误不崩溃", async ({ page }) => {
  await page.goto("/");
  await expect(page.locator(".asset-card").first()).toBeVisible();

  await page.getByRole("button", { name: "文件", exact: true }).click();
  await page.getByRole("menuitem", { name: "检查更新" }).click();
  const modal = page.locator(".ant-modal").filter({ hasText: "软件更新" });
  await expect(modal).toBeVisible({ timeout: 5000 });
  await expect(modal.getByText("当前版本")).toBeVisible();
});

test("首页后台下载、稍后安装及启动偏好", async ({ page }) => {
  await page.goto("/?home&update=available");
  await page.getByRole("button", { name: "新版本 0.3.0" }).click();
  await page.getByText("发现新版本时后台下载，安装前询问").click();
  await page.reload();
  await page.getByRole("button", {name:"安装更新",exact:true}).click();
  await expect(page.getByText(/安装包已验证/)).toBeVisible();
  await page.getByText("启动时自动检查更新").click();
  await page.getByText("稍后安装").click();
  await page.getByRole("button", {name:"安装更新",exact:true}).click();
  await page.getByRole("button", {name:"安装并重启",exact:true}).click();
  await expect(page.getByText(/模拟模式不会安装/)).toBeVisible();
  await page.reload();
  await page.getByRole("button", {name:"检查更新",exact:true}).click();
  await expect(page.getByText(/安装包已验证/)).toBeVisible();
});

test("编辑器手动下载，关闭设置后保留待安装状态", async ({ page }) => {
  await page.goto("/?update=available");
  await page.getByRole("button", { name: "新版本 0.3.0" }).click();
  await page.getByText("下载更新", {exact:true}).click();
  await page.getByText("稍后安装").click();
  await expect(page.getByRole("button", {name:"安装更新", exact:true})).toBeVisible();
});

for (const mode of ["manual", "error"]) {
  test("手动下载回退 " + mode, async ({ page }) => {
    await page.goto("/?home&update=" + mode);
    await page.locator(".update-entry").click();
    await expect(page.getByRole("button", {name:"官网下载"})).toBeVisible();
    await expect(page.getByRole("button", {name:"下载更新"})).toHaveCount(0);
    if (mode === "error") await expect(page.getByRole("alert")).toContainText("暂不可用");
  });
}

test("取消工程另存时不调用安装，保存成功后才提交安装请求", async ({ page }) => {
  await page.goto("/?home&update=available");
  await page.getByRole("button",{name:"打开示例 · 沿海旅行 Vlog"}).click();
  await page.evaluate(() => {
    const api = (window as any).__TAURI_INTERNALS__, invoke = api.invoke;
    let canceled = false;
    api.invoke = async (cmd:string, args:unknown) => {
      if (cmd === "plugin:dialog|save") {
        if (canceled) return "/tmp/升级前的工程.json";
        canceled = true;
        return null;
      }
      return invoke(cmd, args);
    };
  });
  await page.locator(".update-entry").click();
  await page.getByText("下载更新", {exact:true}).click();
  const install = page.getByRole("button",{name:"保存、安装并重启"});
  await install.click();
  await expect(page.getByText(/已取消安装/)).toBeVisible();
  await install.click();
  await expect(page.getByText(/模拟模式不会安装/)).toBeVisible();
  await expect(page.locator(".project-save")).toContainText("已保存");
});

test("版本按钮常驻，弹出更新说明，按顺序下载及请求安装", async ({page}) => {
  await page.goto("/?home&update=available");
  const entry = page.locator(".update-entry");
  await expect(entry).toContainText("v" + APP_VERSION);
  await expect(entry).toContainText("有更新");
  await entry.click();
  await expect(page.getByText(/曲线变速与速度关键帧/)).toBeVisible();
  await page.evaluate(() => {
    const api = (window as any).__TAURI_INTERNALS__, invoke = api.invoke;
    let downloaded = false;
    api.invoke = async (cmd:string,args:unknown) => {
      if (cmd === "download_update") downloaded = true;
      if (cmd === "install_update" && !downloaded) throw Error("下载前调用安装");
      return invoke(cmd,args);
    };
  });
  await page.getByRole("button",{name:"更新并重启",exact:true}).click();
  await expect(page.getByText(/模拟模式不会安装/)).toBeVisible();
});

test("无更新时编辑器仍显示版本号与更新入口", async ({page}) => {
  await page.goto("/");
  const entry = page.locator(".editor-header .update-entry");
  await expect(entry).toContainText("v" + APP_VERSION);
  await expect(entry).toContainText("检查更新");
  for (const width of [1440,1280,1024,960]) {
    await page.setViewportSize({width,height:720});
    await expect(entry).toBeInViewport({ratio:0.99});
    expect(await page.locator(".editor-header").evaluate(el => el.scrollWidth-el.clientWidth)).toBe(0);
  }
  await entry.click();
  await expect(page.getByText("已是最新版本")).toBeVisible();
});

test("下载时关闭更新说明只保留安装包", async ({page}) => {
  await page.goto("/?home&update=available");
  await page.evaluate(() => {
    const api = (window as any).__TAURI_INTERNALS__, invoke = api.invoke;
    api.invoke = async (cmd:string,args:unknown) => {
      if (cmd === "download_update") return new Promise(resolve => { api.finishDownload = resolve; });
      if (cmd === "install_update") api.installAttempted = true;
      return invoke(cmd,args);
    };
  });
  await page.locator(".update-entry").click();
  await page.getByRole("button",{name:"更新并重启",exact:true}).click();
  await expect(page.getByRole("progressbar")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).toBeHidden();
  await page.evaluate(() => (window as any).__TAURI_INTERNALS__.finishDownload(null));
  await expect(page.locator(".update-entry")).toContainText("安装更新");
  expect(await page.evaluate(() => !!(window as any).__TAURI_INTERNALS__.installAttempted)).toBe(false);
});
