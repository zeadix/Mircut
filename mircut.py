#!/usr/bin/env python3
"""MirCut 本地开发入口。只依赖 Python 标准库。"""
import argparse
import json
import os
from pathlib import Path
import platform
import shutil
import subprocess
import sys

ROOT = Path(__file__).resolve().parent
APP = ROOT / "app"
BUNDLES = {
    "Linux": ("deb", "appimage", "rpm"),
    "Windows": ("msi", "nsis"),
    "Darwin": ("app", "dmg"),
}
SMOKE = ("tests/studio.spec.ts", "tests/storyboard.spec.ts", "tests/story-captions.spec.ts", "tests/precision.spec.ts", "tests/workspace-sync.spec.ts", "tests/home-review.spec.ts", "tests/unified.spec.ts", "tests/preview-window.spec.ts", "tests/agent.spec.ts")


def parse_args(argv, system):
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="action", required=True)
    commands.add_parser("doctor", help="检查工具链与依赖")
    setup = commands.add_parser("setup", help="安装锁定版本的前端依赖")
    setup.add_argument("--browser", action="store_true", help="同时安装 Playwright Chromium")
    dev = commands.add_parser("dev", help="启动桌面开发模式")
    dev.add_argument("--mock", action="store_true", help="仅启动浏览器模拟页面")
    dev.add_argument("--perf", action="store_true", help="显示性能统计")
    test = commands.add_parser("test", help="运行测试，默认前端单元测试和 Rust 工作区测试")
    test.add_argument("suite", nargs="?", default="unit",
                      choices=("unit", "frontend", "rust", "smoke", "e2e", "all", "models", "check", "bench", "mcp"))
    commands.add_parser("web", help="检查 TypeScript 并构建正式前端")
    build = commands.add_parser("build", help="编译桌面程序")
    run = commands.add_parser("run", help="直接运行已构建的桌面程序")
    package = commands.add_parser("package", help="生成当前系统的安装包")
    mcp = commands.add_parser("mcp", help="通过标准输入输出连接 MirCut MCP")
    mcp.add_argument("--root", required=True, type=Path, help="授权读写的工程目录")
    mcp.add_argument("--desktop", action="store_true", help="同时启动一个共享时间轴的桌面窗口")
    mcp.add_argument("--binary", type=Path, help="指定已构建的 MirCut 程序路径")
    for cmd in (build, run, package, mcp):
        cmd.add_argument("--debug", action="store_true", help="使用调试版本")
    choices = BUNDLES.get(system)
    if not choices:
        parser.error(f"暂不支持 {system}，请使用 Linux、Windows 或 macOS")
    package.add_argument("--format", nargs="+", choices=choices, default=choices[:2],
                     help="可选一个或多个格式，默认 " + " ".join(choices[:2]))
    package.add_argument("--reuse", action="store_true", help="直接封装已有的同配置桌面程序")
    for command in commands.choices.values():
        command.add_argument("--dry-run", action="store_true", help="只打印命令，不执行")
    return parser.parse_args(argv)


def steps(args):
    action = args.action
    if action == "setup":
        yield "pnpm", "install", "--frozen-lockfile"
        if args.browser:
            yield "pnpm", "exec", "playwright", "install", "chromium"
    elif action == "dev":
        if args.mock:
            yield ("pnpm", "dev", "--open", "/?perf=1" if args.perf else "/")
        else:
            yield "pnpm", "tauri", "dev"
    elif action == "web":
        yield "pnpm", "build"
    elif action == "test":
        suite = args.suite
        if suite in ("unit", "frontend", "all"):
            yield "pnpm", "test"
        if suite in ("unit", "rust", "all", "models", "check", "mcp"):
            # Tauri 编译时可能读取 frontendDist，全新检出时也要可用。
            yield "pnpm", "build"
        if suite in ("unit", "rust", "all"):
            yield "cargo", "test", "--workspace"
        if suite in ("smoke", "e2e", "all"):
            tests = SMOKE if suite == "smoke" else ()
            yield "pnpm", "exec", "playwright", "test", *tests
        if suite in ("all", "mcp"):
            yield "cargo", "build", "-p", "veditor-app", "--features", "tauri/custom-protocol"
            yield "pnpm", "test:mcp"
        if suite == "models":
            for case in ("storyboard_whisper_mix", "local_chinese_dub"):
                yield "cargo", "test", "-p", "veditor-app", case, "--", "--ignored"
        if suite == "check":
            yield "cargo", "fmt", "--all", "--", "--check"
            yield "cargo", "clippy", "--workspace", "--all-targets", "--", "-D", "warnings"
        if suite == "bench":
            yield "cargo", "bench", "-p", "veditor-core", "--bench", "commands"
            yield "cargo", "bench", "-p", "veditor-export", "--bench", "compile"
    elif action in ("build", "package"):
        mode = "bundle" if getattr(args, "reuse", False) else "build"
        flags = ["--debug"] if args.debug else []
        if action == "package":
            flags.extend(("--bundles", ",".join(args.format)))
        else:
            flags.append("--no-bundle")
        yield "pnpm", "tauri", mode, *flags


def environment(args):
    env = os.environ.copy()
    # 显式写入 0，避免继承 shell 或 .env 文件中的模拟开关。
    env["VITE_MOCK_TAURI"] = "1" if getattr(args, "mock", False) else "0"
    if getattr(args, "perf", False):
        env["VEDITOR_PERF"] = "1"
    return env


def doctor(system):
    print(f"{system} {platform.machine()} · Python {platform.python_version()} · {ROOT}")
    missing = []
    for tool in ("node", "pnpm", "cargo", "rustc", "ffmpeg", "ffprobe"):
        path = shutil.which(tool)
        print(f"{tool}: {path or '未找到，请安装并加入 PATH'}")
        if not path:
            missing.append(tool)
    if not (APP / "node_modules" / ".bin" / ("tauri.cmd" if system == "Windows" else "tauri")).exists():
        print("缺少前端依赖，请先运行 mircut.py setup")
        missing.append("tauri")
    return int(bool(missing))


def output_location(args, system):
    target = ROOT / "target"
    if not args.dry_run:
        metadata = subprocess.check_output(
            ["cargo", "metadata", "--no-deps", "--format-version", "1"], cwd=ROOT)
        target = Path(json.loads(metadata)["target_directory"])
    binary = "veditor-app.exe" if system == "Windows" else "veditor-app"
    return target / ("debug" if args.debug else "release") / binary


def start_mcp(args, system):
    # MCP 的 stdout 为协议专用，启动提示和错误只能写 stderr。
    root = args.root.resolve()
    binary = args.binary.resolve() if args.binary else output_location(args, system)
    node = shutil.which("node")
    command = [node or "node", "--import", "tsx", "mcp/server.ts", str(binary), str(root)]
    if args.desktop:
        command.append("--desktop")
    if args.dry_run:
        print(f"[app] {subprocess.list2cmdline(command)}")
        return 0
    if not root.is_dir():
        print("--root 必须指向已存在的工程目录", file=sys.stderr)
        return 1
    if not binary.is_file():
        print(f"未找到 {binary}，请先运行 mircut.py build" + (" --debug" if args.debug else ""), file=sys.stderr)
        return 1
    if not node or not (APP / "node_modules" / "tsx").is_dir():
        print("请安装 Node.js 并先运行 mircut.py setup", file=sys.stderr)
        return 1
    if system == "Windows":
        return subprocess.run(command, cwd=APP).returncode
    os.chdir(APP)
    os.execv(node, command)


def main(argv=None):
    system = platform.system()
    args = parse_args(argv, system)
    if args.action == "doctor":
        return doctor(system)
    if args.action == "mcp":
        return start_mcp(args, system)
    env = environment(args)
    print(f"{system} · {ROOT}", flush=True)
    if getattr(args, "mock", False):
        print("VITE_MOCK_TAURI=1 · http://localhost:8560")
    if getattr(args, "perf", False):
        print("VEDITOR_PERF=1")
    if args.action in ("run", "build", "package"):
        binary = output_location(args, system)
        if args.action == "run" or getattr(args, "reuse", False):
            if not args.dry_run and not binary.is_file():
                flag = " --debug" if args.debug else ""
                print(f"未找到 {binary}，请先执行 mircut.py build{flag}", file=sys.stderr)
                return 1
        if args.action == "run":
            print(binary, flush=True)
            if not args.dry_run:
                subprocess.run([str(binary)], cwd=ROOT, env=env, check=True)
            return 0
    for command in steps(args):
        cwd = APP if command[0] == "pnpm" else ROOT
        print(f"[{cwd.name}] {' '.join(command)}", flush=True)
        if args.dry_run:
            continue
        # Windows 上 pnpm 通常是 pnpm.cmd，按 PATH/PATHEXT 解析绝对路径。
        executable = shutil.which(command[0])
        if not executable:
            print(f"未找到 {command[0]}，请检查 PATH 并运行 mircut.py doctor", file=sys.stderr)
            return 1
        subprocess.run([executable, *command[1:]], cwd=cwd, env=env, check=True)
    if not args.dry_run and args.action in ("build", "package"):
        print("产物位置", binary.parent / "bundle" if args.action == "package" else binary)
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except KeyboardInterrupt:
        sys.exit(130)
    except subprocess.CalledProcessError as error:
        print(f"执行失败，退出码 {error.returncode}", file=sys.stderr)
        sys.exit(error.returncode)
    except OSError as error:
        print(f"无法执行命令，{error}", file=sys.stderr)
        sys.exit(1)
