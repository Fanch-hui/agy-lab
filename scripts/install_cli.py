#!/usr/bin/env python3
"""Install the independent Antigravity Lab terminal command."""

import argparse
import json
import os
import shlex
import shutil
import stat
import subprocess
import sys
import tempfile
from pathlib import Path


SUPPORTED_CLI_VERSION = "1.5.16"
PRODUCT = "Antigravity Lab CLI"
PROJECT_ROOT = Path(__file__).resolve().parents[1]
LAUNCHER = PROJECT_ROOT / "lab" / "cli-launcher.cjs"


def user_data_dir():
    if sys.platform == "darwin":
        return Path.home() / "Library" / "Application Support" / "AGY Lab"
    if sys.platform == "win32":
        return Path(os.environ["APPDATA"]) / "AGY Lab"
    config = os.environ.get("XDG_CONFIG_HOME")
    return (Path(config) if config else Path.home() / ".config") / "AGY Lab"


def default_bin_dir():
    if sys.platform == "win32":
        return Path(os.environ["LOCALAPPDATA"]) / "agy-lab" / "bin"
    return Path.home() / ".local" / "bin"


def find_executable(requested, name):
    result = str(requested.expanduser()) if requested else shutil.which(name)
    if not result or not Path(result).is_file():
        raise RuntimeError(f"找不到 {name}。请先安装它或指定其路径。")
    return Path(result).resolve()


def check_node(node):
    result = subprocess.run([str(node), "--version"], capture_output=True, text=True, timeout=10, check=True)
    version = result.stdout.strip().lstrip("v").split(".")
    if not version[0].isdigit() or int(version[0]) < 22:
        raise RuntimeError("agy-lab 需要 Node.js 22 或更新版本。")


def check_cli(source):
    # --version runs with an empty user profile, not the user's authenticated CLI state.
    with tempfile.TemporaryDirectory(prefix="agy-lab-version-") as temporary:
        env = {
            "HOME": temporary, "USERPROFILE": temporary, "APPDATA": temporary,
            "LOCALAPPDATA": temporary, "XDG_CONFIG_HOME": temporary,
            "PATH": os.environ.get("PATH", ""), "AGY_CLI_DISABLE_AUTO_UPDATE": "true",
        }
        if "SYSTEMROOT" in os.environ:
            env["SYSTEMROOT"] = os.environ["SYSTEMROOT"]
        result = subprocess.run([str(source), "--version"], cwd=temporary, env=env,
                                capture_output=True, text=True, timeout=10, check=True)
    version = result.stdout.strip()
    if version != SUPPORTED_CLI_VERSION:
        raise RuntimeError(f"目前支持 agy {SUPPORTED_CLI_VERSION}，检测到 {version!r}。")


def entry_text(node, launcher, windows):
    if windows:
        def quote(value):
            text = str(value)
            if any(char in text for char in '"\r\n'):
                raise RuntimeError("安装路径含有无法用于命令脚本的字符。")
            return '"' + text.replace("%", "%%") + '"'
        return f"@rem {PRODUCT}\r\n@echo off\r\n{quote(node)} {quote(launcher)} %*\r\nexit /b %errorlevel%\r\n"
    return f"#!/bin/sh\n# {PRODUCT}\nexec {shlex.quote(str(node))} {shlex.quote(str(launcher))} \"$@\"\n"


def is_owned_entry(file, windows):
    with file.open("r", encoding="utf-8") as stream:
        first = stream.readline().rstrip("\r\n")
        if windows:
            return first == f"@rem {PRODUCT}"
        return first == "#!/bin/sh" and stream.readline().rstrip("\r\n") == f"# {PRODUCT}"


def check_existing(cli_dir, entry, source, windows):
    if source == cli_dir or cli_dir in source.parents:
        raise RuntimeError("请选择原版 agy，不能将 Lab 副本作为安装源。")
    marker = cli_dir / "install.json"
    if marker.exists():
        with marker.open(encoding="utf-8") as stream:
            if json.load(stream).get("product") != PRODUCT:
                raise RuntimeError(f"无法覆盖未知目录：{cli_dir}")
    elif any((cli_dir / relative).exists() for relative in ("bin/agy", "bin/agy.exe", "cli-launcher.cjs")):
        raise RuntimeError(f"无法覆盖未知目录：{cli_dir}")
    if os.path.lexists(entry) and (entry.is_symlink() or not entry.is_file() or not is_owned_entry(entry, windows)):
        raise RuntimeError(f"命令已存在，已保留：{entry}")


def install(source, cli_dir, bin_dir, node, launcher_source=LAUNCHER):
    windows = sys.platform == "win32"
    executable = cli_dir / "bin" / ("agy.exe" if windows else "agy")
    launcher = cli_dir / "cli-launcher.cjs"
    marker = cli_dir / "install.json"
    entry = bin_dir / ("agy-lab.cmd" if windows else "agy-lab")
    check_existing(cli_dir, entry, source, windows)
    check_node(node)
    check_cli(source)
    if not launcher_source.is_file():
        raise RuntimeError(f"缺少 Lab CLI 启动器：{launcher_source}")

    cli_dir.mkdir(parents=True, exist_ok=True)
    executable.parent.mkdir(parents=True, exist_ok=True)
    bin_dir.mkdir(parents=True, exist_ok=True)
    staging = Path(tempfile.mkdtemp(prefix=".agy-cli-install-", dir=cli_dir))
    pending_entry = None
    installed = []
    keep_staging = False
    try:
        staged_executable = staging / "agy"
        shutil.copy2(source, staged_executable)
        staged_executable.chmod(staged_executable.stat().st_mode | stat.S_IXUSR)
        staged_launcher = staging / "launcher"
        shutil.copy2(launcher_source, staged_launcher)
        staged_marker = staging / "marker"
        staged_marker.write_text(json.dumps({"product": PRODUCT, "version": SUPPORTED_CLI_VERSION}) + "\n", encoding="utf-8")
        with tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", newline="", delete=False,
                                         prefix=".agy-lab-", dir=bin_dir) as stream:
            pending_entry = Path(stream.name)
            stream.write(entry_text(node, launcher, windows))
        pending_entry.chmod(0o755)
        for index, (staged, target) in enumerate(((staged_executable, executable), (staged_launcher, launcher),
                                                  (staged_marker, marker), (pending_entry, entry))):
            backup = staging / f"previous-{index}"
            existed = target.exists()
            if existed:
                shutil.copy2(target, backup)
            os.replace(staged, target)
            installed.append((target, backup if existed else None))
        pending_entry = None
    except (Exception, KeyboardInterrupt) as error:
        failures = []
        for target, backup in reversed(installed):
            try:
                if backup:
                    os.replace(backup, target)
                else:
                    target.unlink()
            except OSError as undo_error:
                failures.append(f"{target}: {undo_error}")
        if failures:
            keep_staging = True
            raise RuntimeError(f"安装失败且回滚未完成，备份保留在 {staging}：{'; '.join(failures)}") from error
        raise
    finally:
        if pending_entry:
            pending_entry.unlink(missing_ok=True)
        if not keep_staging:
            shutil.rmtree(staging)
    return entry


def main():
    parser = argparse.ArgumentParser(description="安装独立的 agy-lab 终端命令")
    parser.add_argument("--source", type=Path, help="官方 agy 可执行文件；默认从 PATH 查找")
    parser.add_argument("--bin-dir", type=Path, help="agy-lab 命令存放目录")
    args = parser.parse_args()
    try:
        source = find_executable(args.source, "agy")
        node = find_executable(None, "node")
        entry = install(source, user_data_dir() / "cli", (args.bin_dir or default_bin_dir()).expanduser().resolve(), node)
    except (OSError, RuntimeError, subprocess.SubprocessError) as error:
        parser.exit(1, f"安装失败：{error}\n")
    print(f"已安装：{entry}")
    print("请确保该目录在 PATH 中，然后运行 agy-lab。")


if __name__ == "__main__":
    main()
