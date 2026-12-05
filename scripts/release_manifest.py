#!/usr/bin/env python3
"""Generate update-manifest.json for a GitHub Release of AGY Lab."""

import argparse
import json
import sys
import zipfile
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

from bundle_base import PROJECT_ROOT, read_lab_version, sha256_file  # noqa: E402
from bundle_linux_server import LINUX_X64_SERVER_SHA256  # noqa: E402
from bundle_login import MACOS_LAYOUTS  # noqa: E402
from bundle_macos_x64 import MACOS_X64_LAYOUTS  # noqa: E402
from bundled_resources import MANIFEST as BUNDLED_MANIFEST, POWERTOOLS_ROOT  # noqa: E402
from install_cli import SUPPORTED_CLI_VERSION  # noqa: E402
from platform_linux import EXPECTED_ELECTRON_VERSION, LINUX_APP_SHA256  # noqa: E402
from platform_windows import WINDOWS_INPUT_SHA256  # noqa: E402


REPO_SLUG = "Fanch-hui/agy-lab"


def version_key(value):
    return tuple(int(part) for part in value.split("."))


def sorted_versions(values):
    return sorted(values, key=version_key)


def detect_ssh_server_version(assets):
    for asset in assets:
        path = Path(asset)
        if not path.is_file() or path.suffix.lower() != ".zip":
            continue
        try:
            with zipfile.ZipFile(path) as archive:
                for name in archive.namelist():
                    if name.endswith("/" + BUNDLED_MANIFEST.as_posix()) or name == BUNDLED_MANIFEST.as_posix():
                        data = json.loads(archive.read(name).decode("utf-8"))
                        if isinstance(data, dict) and isinstance(data.get("ssh_server_version"), str):
                            return data["ssh_server_version"]
        except (OSError, zipfile.BadZipFile, ValueError):
            continue
    return max(LINUX_X64_SERVER_SHA256, key=version_key)


def detect_bundled_powertools(assets):
    """Return (has_zip_assets, has_powertools, version) across release ZIP assets."""
    saw_zip = False
    found_dir = False
    found_version = None
    pt_marker = POWERTOOLS_ROOT.as_posix().rstrip("/") + "/lib/native-host.mjs"
    for asset in assets:
        path = Path(asset)
        if not path.is_file() or path.suffix.lower() != ".zip":
            continue
        saw_zip = True
        try:
            with zipfile.ZipFile(path) as archive:
                for name in archive.namelist():
                    if name.endswith("/" + pt_marker) or name == pt_marker:
                        found_dir = True
                    if name.endswith("/" + BUNDLED_MANIFEST.as_posix()) or name == BUNDLED_MANIFEST.as_posix():
                        data = json.loads(archive.read(name).decode("utf-8"))
                        if isinstance(data, dict) and isinstance(data.get("powertools_version"), str):
                            found_version = data["powertools_version"]
        except (OSError, zipfile.BadZipFile, ValueError):
            continue
    return saw_zip, found_dir, found_version


def build_manifest(
    asset_paths,
    *,
    lab_version=None,
    tag_name=None,
    notes="",
    zh_compatible=None,
    powertools_compatible=None,
    min_updater_version=None,
    repo_slug=REPO_SLUG,
):
    version = (lab_version or read_lab_version()).lstrip("v")
    tag = tag_name or f"v{version}"
    assets = {}
    resolved_paths = [Path(item).resolve() for item in asset_paths]
    for path in resolved_paths:
        if not path.is_file():
            raise RuntimeError(f"找不到发布资产：{path}")
        assets[path.name] = {
            "name": path.name,
            "size": path.stat().st_size,
            "sha256": sha256_file(path),
            "url": f"https://github.com/{repo_slug}/releases/download/{tag}/{path.name}",
        }
    manifest = {
        "schemaVersion": 1,
        "labVersion": version,
        "tagName": tag,
        "releaseUrl": f"https://github.com/{repo_slug}/releases/tag/{tag}",
        "electronVersion": EXPECTED_ELECTRON_VERSION,
        "supportedAntigravity": {
            "darwin-arm64": sorted_versions(MACOS_LAYOUTS.keys()),
            "darwin-x64": sorted_versions(MACOS_X64_LAYOUTS.keys()),
            "win32-x64": sorted_versions(WINDOWS_INPUT_SHA256.keys()),
            "linux-x64": sorted_versions(LINUX_APP_SHA256.keys()),
        },
        "sshServerVersion": detect_ssh_server_version(resolved_paths),
        "cliSupportedVersion": SUPPORTED_CLI_VERSION,
        "notes": notes.strip(),
        "assets": assets,
    }
    saw_zip, has_bundled_pt, pt_version = detect_bundled_powertools(resolved_paths)
    if pt_version:
        manifest["powertoolsVersion"] = pt_version
    if zh_compatible is not None:
        manifest["zhCompatible"] = sorted_versions(zh_compatible)
    if powertools_compatible is not None:
        manifest["powertoolsCompatible"] = sorted_versions(powertools_compatible)
    elif saw_zip and not has_bundled_pt:
        manifest["powertoolsCompatible"] = []
    if min_updater_version:
        manifest["minUpdaterVersion"] = min_updater_version.lstrip("v")
    return manifest


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--assets", type=Path, nargs="+", required=True, help="Release ZIP files to index")
    parser.add_argument("--output", type=Path, required=True, help="Output update-manifest.json path")
    parser.add_argument("--version", help="Override Lab version (defaults to package.json)")
    parser.add_argument("--tag", help="Override release tag (defaults to v<version>)")
    parser.add_argument("--notes-file", type=Path, help="Optional release notes markdown file")
    parser.add_argument("--zh-compatible", nargs="*", help="Antigravity versions verified compatible with bundled zh")
    parser.add_argument("--powertools-compatible", nargs="*", help="Antigravity versions verified compatible with bundled Agy Powertools")
    parser.add_argument("--min-updater-version", help="Optional minimum in-app updater version required")
    args = parser.parse_args()
    notes = args.notes_file.read_text(encoding="utf-8") if args.notes_file else ""
    manifest = build_manifest(
        args.assets,
        lab_version=args.version,
        tag_name=args.tag,
        notes=notes,
        zh_compatible=args.zh_compatible,
        powertools_compatible=args.powertools_compatible,
        min_updater_version=args.min_updater_version,
    )
    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text(json.dumps(manifest, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(f"已生成更新清单：{args.output}")


if __name__ == "__main__":
    main()
