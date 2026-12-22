# MirCut 镜刻 · 开发规则

[当前项目说明](README.md) · [开发计划](PLAN.md)

适用于桌面仓库 `veditor/`。本文内的命令和路径均相对该仓库。可见产品名为 MirCut 镜刻，保留现有包名、工程格式、数据目录和 IPC 名称的兼容性。

## 开发前

1. 先读相关模块、现有测试和工作区差异。只改本次任务所需内容，保留其他未提交工作。桌面端与官网是独立仓库。
2. 区分现有能力、待验证结果和未来目标。实现前先写清用户操作、失败处理、撤销范围和验收方法。
3. 用户优先为日常短视频和旅行 Vlog 新手。每一步突出下一步动作，低频参数按需展开。保留专业用户的多轨、关键帧、快捷键和已有布局。

## 工程与编辑

- Rust `Document` 是工程数据源。统一编辑器只有一条可编辑时间轴。AI 镜头列表由主画面轨生成，试看只能使用临时草稿。忽略旧 mircut-workspace 偏好，保留布局、主题与快捷键。不要用工具面板切换重置播放头或选区。
- 时间轴使用整数 tick。秒与 tick 按工程 `timebase.num / timebase.den` 换算，区分素材时间、片段局部时间和时间轴时间。检查非零入点、变速、定格、边界帧与配对原声。
- 用户的一次确认或一次连续手势应对应一次撤销。先校验锁定、范围、冲突和关联片段，批量修改使用组合命令。拖动期间预览，结束时提交。键入防抖在失焦和卸载时取消旧回调。工程刷新合并在途请求，等最新快照返回，避免撤销后仍用旧时长计算下一次修剪。菜单、按钮与快捷键复用同一编辑逻辑。
- 保留原件。区分移出工程与永久删除文件，永久删除明确提示影响。缓存清理不得删除工程引用的配音、分离音频或原始文件。
- 修改工程结构要提供旧数据默认值或迁移路径，用旧工程验证打开、保存、重开和撤销。更改 Tauri 命令时同步核对 Rust 注册、参数命名、前端调用、模拟实现和回归测试。

## 智能编辑与媒体处理

- 默认优先本地处理。下载前说明模型用途、体积和依赖。不得把素材、字幕、路径、密钥或个人数据上传至未获授权的服务。不要把规则解析、起音分析或模拟结果描述为模型推理。
- 候选方案与正式提交分开。显示选择理由和影响范围，允许改选、试听、取消。异步任务绑定工程版本和目标范围，写回前再次校验，切工程、取消或版本过期时丢弃旧结果。
- 识别无语音、缺模型或引擎失败时保留原字幕。明确区分主画面原声和全时间轴混音。已有字幕先生成待确认草稿。字幕、配音和原片分别保留可撤销边界。
- 耗时解码、转码、网络与推理尽量在工程锁外处理。使用任务专属临时文件，取消后清理未引用产物。预览和导出复用相同时间映射、构图和增益逻辑。
- 修改播放或导出性能时记录输入、机器、编码器、冷暖缓存及前后数据。先验证画面、声音、字幕与剪点正确，再评估耗时。

## MCP 与 Skill

- MCP 通过 `mircut.py mcp --root` 按需启动。标准输出只承载协议消息。新工具在 `app/mcp/catalog.ts` 声明严格参数、用途与读写类别，和 `app/src-tauri/src/agent` 的显式分发、桌面草稿说明及相关 Skill 同步。
- 复用桌面剪辑命令。首次编辑校验正式版本，追加与应用使用最新草稿 ID。验证手剪冲突、整批撤销和失败不污染原工程。文件工具校验实际路径、扩展名、工程引用与输出重名。不得暴露通用 IPC、任意路径读写或永久删除原件。
- 新工作流放在 `skills/mircut-*/SKILL.md`，说明触发条件、实际调用参数、预览与确认边界。修改后执行 `python3 mircut.py test mcp`，联动界面回归 `app/tests/agent.spec.ts`。

## UI 控件规范

所有控件高度、内边距、字号和圆角通过 `app/src/styles.css` 的类与设计变量控制。**禁止在组件中内联覆盖这些属性**。宽度可按需内联。

| 设计变量 | 值 | 用法 |
| --- | --- | --- |
| `--ctl-h` | 26px | 标准按钮、输入和下拉 |
| `--ctl-h-sm` | 22px | 时间轴轨道头、画布悬浮工具、卡片内编辑 |
| `--radius-ctl` | 6px | 按钮、输入和下拉控件 |
| `--radius-pop` | 8px | 弹窗、下拉面板、浮层和卡片 |

1. 按钮用 `.btn`，紧凑按钮用 `.btn.sm`，文字分别为 12px 和 11px。纯图标按钮用 `.btn.icon`，可组合 `.sm`，宽高一致，必须提供 `title` 和可访问名称。
2. 一个视图或弹窗最多一个 `.btn.primary`。危险操作使用 `.btn.danger`。禁用操作要能说明原因。
3. 输入和下拉使用 `.ti` 或 `.ti.sm`。同一行与按钮等高对齐，控件与浮层分别使用规定的圆角，不新增随意的圆角值。
4. 弹窗与行内表单的按钮组右对齐。取消在左，确认或保存的主按钮在右。弹窗内边距 16px，按钮区上距 12px，按钮间距 8px。
5. 保证文字对比、键盘可达、焦点可见。状态同时使用文字或图标，不只依赖颜色。尊重系统减少动效偏好。输入、快捷键录制与弹窗应阻止无关的全局剪辑快捷键。
6. 新控件先复用现有样式。检查 960×640 和 1280×800 的布局、焦点、工具栏高度、溢出、亮暗主题和空状态。不要用缩小字号替代布局调整。

## 验证与交付

按改动范围选择验证。首次运行 Playwright 需安装 Chromium。下列命令与 `.github/workflows/ci.yml` 对照维护。

```bash
python3 mircut.py setup --browser
python3 mircut.py test
python3 mircut.py test smoke
python3 mircut.py test e2e
python3 mircut.py test check
```

- 根目录 `mircut.py` 统一调度本地开发、测试和打包。Windows 可使用 `py -3`。Playwright 使用 5199 端口及 `app/dist-mock/`，不得覆盖正式的 `app/dist/`。调整脚本后运行 `python3 scripts/test_mircut.py`。
- 统一入口优先回归 `app/tests/unified.spec.ts`、`workspace-sync.spec.ts`、`precision.spec.ts`。AI 与字幕还要回归 `storyboard.spec.ts`、`story-captions.spec.ts`，播放可用 `MIRCUT_BENCH_WEBM` 启用真实视频测试。增加失败、取消、撤销和重做用例。
- 本地依赖就绪后用 `cargo test -p veditor-app storyboard_whisper_mix -- --ignored` 与 `cargo test -p veditor-app local_chinese_dub -- --ignored` 分别验证真实识别和配音。前者需要带 flite 的 FFmpeg 及 Whisper base，后者需要 Piper、华燕音色与 FFmpeg。可选场景测试使用 `cargo test -p veditor-app coast_inference -- --ignored`，设置 `MIRCUT_TEST_IMAGE` 为仓库内 `app/src/assets/coast.png` 的绝对路径，`MIRCUT_TEST_MODEL` 指向本机 `mobilenetv2-12.onnx`。
- 涉及音画质量或持久化时，在桌面运行真实素材，复核保存重开、预览和导出。报告中分别列出自动化结果、真实媒体验证以及未验证项。不要将浏览器模拟通过等同于真实模型或完整桌面通过。
- 文档变更检查相对链接、命令、版本与废弃引用。提交前检查 `git diff --check` 和新增文件。用户可见行为写入 README，待办写入 PLAN，长期约束写入本文。

## 发布与更新

1. 发布前核对工作区 Cargo 版本、Tauri 版本和版本标签。发布流程见 `.github/workflows/release.yml`，支持 `v*` 标签与手动触发。发布、推送标签和替换线上文件需有明确授权。
2. 发布说明优先取标签注释，缺省从提交标题提取。桌面安装包、便携包校验值、双语变更及历史写入 `latest.json`。结构示例见 `docs/latest.manifest.example.json`。
3. 工作流向 R2 发布清单和 Ed25519 分离签名 `latest.json.sig`。核对 CI 的 `CLOUDFLARE_ACCOUNT_ID`、`CLOUDFLARE_API_TOKEN` 和 `VEDITOR_UPDATE_SIGNING_KEY`。不要提交私钥、凭据、真实用户素材或日志中的敏感信息。
4. `scripts/prepare_update.py` 检查稳定版标签、Cargo、Tauri、前端版本和七个包，为五种升级目标生成 Tauri 签名。临时私钥不得上传。公钥、签名、URL、SHA-256 和版本均由清单签名保护。CI 核对签名密钥和 `main.rs` 固定公钥。可选的 `CF_DEPLOY_HOOK_URL` 在发布完成后触发官网构建。
5. 客户端在 `app/src-tauri/src/updates.rs` 中读取并验签，缺失或无效签名应被拒绝。安装前必须经用户确认、工程保存和导出检查。更新域名变化时同步检查工作流、客户端两个 URL、官网配置、关于页、下载页与 R2。素材包的 `packs.json` 是独立通道。
6. R2 仅保留最新稳定版安装包和签名。先归档 GitHub Release，再上传 R2 并验包。切换清单后必须核对中英文官网的静态下载链接及摘要、公开更新源、旧包与 GitHub 归档。任何验收失败都要保留旧包。配置 `CF_DEPLOY_HOOK_URL` 或另行重建官网，确保静态页面同步。
7. 清理中断后用 Actions 的 `Retry MirCut R2 cleanup` 重试。默认只预览，勾选 `apply` 才执行。不要重发同一版本或配置按时间自动过期整个桶。清理脚本只识别更早的稳定版本和既定命名，不删除其他对象。发行与重试共用并发锁。回归测试运行 `python3 -m unittest discover -s scripts -p test_r2_release.py`。
8. 无 Cloudflare 凭据时，发布工作流会先归档 GitHub 安装包与签名清单。补齐后在 main 分支手动运行 Release，填写已有的 `sync_tag`（例如 `v0.2.0`）即可从 GitHub 验证并同步原始安装包。线上已是此版本时使用独立清理工作流，不重复切换清单。
