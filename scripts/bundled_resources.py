"""Locate the SSH server, Chinese UI, and Agy Powertools resources bundled inside the installer ZIP."""

import json
import os
from pathlib import Path

from bundle_base import PROJECT_ROOT, sha256_file
from bundle_linux_server import BUNDLED_SERVER_NAME, LINUX_X64_SERVER_SHA256

BUNDLED_ROOT = Path("bundled")
SSH_SERVER = BUNDLED_ROOT / "linux-server" / BUNDLED_SERVER_NAME
ZH_ROOT = BUNDLED_ROOT / "zh"
POWERTOOLS_ROOT = BUNDLED_ROOT / "powertools"
MANIFEST = BUNDLED_ROOT / "manifest.json"
ZH_SUBDIRS = ("src", "runtime", "locales")
POWERTOOLS_REQUIRED = (
    "package.json",
    "LICENSE",
    "lib/native-host.mjs",
    "lib/native-ui.js",
    "lib/native-panels.js",
    "lib/native-i18n.js",
    "lib/native-bindings.js",
    "lib/native-client.js",
)
LINUX_SERVER_ENV = "AGY_LAB_LINUX_SERVER"
ZH_PROJECT_ENV = "AGY_LAB_ZH_PROJECT"
POWERTOOLS_PROJECT_ENV = "AGY_LAB_POWERTOOLS_PROJECT"


def resolve_ssh_server(path=None):
    override = os.environ.get(LINUX_SERVER_ENV)
    if path is None and override:
        path = Path(override)
    if path is None:
        version = max(LINUX_X64_SERVER_SHA256, key=lambda v: tuple(map(int, v.split("."))))
        path = PROJECT_ROOT / "build" / "source" / f"linux-server-{version}" / BUNDLED_SERVER_NAME
        accepted = (LINUX_X64_SERVER_SHA256[version],)
    else:
        accepted = LINUX_X64_SERVER_SHA256.values()
    if not path.is_file():
        raise RuntimeError(f"找不到 Linux x64 语言服务：{path}。请用 --linux-server 指定官方原件。")
    if sha256_file(path) not in accepted:
        raise RuntimeError(f"Linux 语言服务哈希与登记值不符：{path}。请确认文件版本与来源。")
    return path


def ssh_server_version(path):
    checksum = sha256_file(path)
    for version, expected in LINUX_X64_SERVER_SHA256.items():
        if checksum == expected:
            return version
    return None


def find_zh_project():
    override = os.environ.get(ZH_PROJECT_ENV)
    candidates = [Path(override)] if override else [
        PROJECT_ROOT.parent / "agy汉化补丁",
        PROJECT_ROOT.parent / "antigravity-zh",
        PROJECT_ROOT / "build" / "source" / "antigravity-zh",
    ]
    for candidate in candidates:
        if all((candidate / name).is_dir() for name in ZH_SUBDIRS):
            return candidate
    return None


def zh_files(project):
    """Yield (source, archive path) for the files the Chinese runtime build needs."""
    for name in ZH_SUBDIRS:
        directory = project / name
        for path in sorted(directory.rglob("*")):
            if path.is_file():
                yield path, ZH_ROOT / name / path.relative_to(directory)


def has_powertools_files(project):
    return all((project / relative).is_file() for relative in POWERTOOLS_REQUIRED)


def find_powertools_project():
    override = os.environ.get(POWERTOOLS_PROJECT_ENV)
    candidates = [Path(override)] if override else [
        PROJECT_ROOT.parent / "agy-powertools",
        PROJECT_ROOT / "build" / "source" / "agy-powertools",
    ]
    for candidate in candidates:
        if has_powertools_files(candidate):
            return candidate
    return None


def powertools_version(project):
    try:
        data = json.loads((project / "package.json").read_text(encoding="utf-8"))
        version = data.get("version")
        return version.strip() if isinstance(version, str) and version.strip() else None
    except (OSError, UnicodeError, ValueError):
        return None


def powertools_files(project):
    """Yield (source, archive path) for the Agy Powertools runtime files."""
    lib_dir = project / "lib"
    for path in sorted(lib_dir.rglob("*")):
        if path.is_file() and path.name != ".DS_Store":
            yield path, POWERTOOLS_ROOT / "lib" / path.relative_to(lib_dir)
    for name in ("package.json", "project.json", "LICENSE"):
        path = project / name
        if path.is_file():
            yield path, POWERTOOLS_ROOT / name
    for doc_name in ("CUSTOM_CSS.md", "SYNC_AGENT.md"):
        path = project / "docs" / doc_name
        if path.is_file():
            yield path, POWERTOOLS_ROOT / "docs" / doc_name


def read_manifest():
    path = PROJECT_ROOT / MANIFEST
    if not path.is_file():
        return {}
    try:
        value = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, UnicodeError, ValueError):
        return {}
    return value if isinstance(value, dict) else {}


def bundled_server(version):
    """Return the bundled server when it matches the original app's version."""
    if read_manifest().get("ssh_server_version") != version:
        return None
    path = PROJECT_ROOT / SSH_SERVER
    return path if path.is_file() else None
