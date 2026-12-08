#!/usr/bin/env python3
"""Build the Linux x64 AGY Lab directory from verified local inputs."""

import argparse
import json
import shutil
import tempfile
from pathlib import Path

from bundle_base import (
    ANTIGRAVITY_2360_ASAR_SHA256, ANTIGRAVITY_2370_ASAR_SHA256, ANTIGRAVITY_2380_ASAR_SHA256,
    ANTIGRAVITY_2390_ASAR_SHA256, ANTIGRAVITY_2390_UNPACKED_TREE_SHA256, ANTIGRAVITY_UNPACKED_TREE_SHA256,
    DEFAULT_CHECKSUMS, DISPLAY_NAME, PROJECT_ROOT, assert_ui_exclusive, bundle_chinese,
    bundle_powertools, extract_zip_safely, find_asar, install_lab, patch_preload_powertools,
    run, sha256_file, tree_sha256, verified_electron_archive, write_build_info,
)
from bundle_linux_server import (
    LINUX_SERVER_NAME, LINUX_X64_SERVER_SHA256, patch_linux_server, write_linux_server_metadata,
)
from bundle_source_check import source_asar_hash_hint, source_component_hash_hint
from renderer_patch import patch_renderer


DEFAULT_SOURCE = PROJECT_ROOT / "build" / "source" / "Antigravity-x64"
EXPECTED_ELECTRON_VERSION = "44.9.1"
DEFAULT_ARCHIVE = PROJECT_ROOT / "build" / "source" / f"electron-v{EXPECTED_ELECTRON_VERSION}-linux-x64.zip"
DEFAULT_OUTPUT = PROJECT_ROOT / "dist" / DISPLAY_NAME
LINUX_APP_SHA256 = {
    "2.36.0": ANTIGRAVITY_2360_ASAR_SHA256,
    "2.37.0": ANTIGRAVITY_2370_ASAR_SHA256,
    "2.38.0": ANTIGRAVITY_2380_ASAR_SHA256,
    "2.39.0": ANTIGRAVITY_2390_ASAR_SHA256,
}
LINUX_UNPACKED_TREE_SHA256 = {
    "2.36.0": ANTIGRAVITY_UNPACKED_TREE_SHA256,
    "2.37.0": ANTIGRAVITY_UNPACKED_TREE_SHA256,
    "2.38.0": ANTIGRAVITY_UNPACKED_TREE_SHA256,
    "2.39.0": ANTIGRAVITY_2390_UNPACKED_TREE_SHA256,
}


def identify_source_version(source):
    if not (source / "antigravity").is_file():
        raise RuntimeError("The source must be an extracted Linux x64 Antigravity directory")
    archive = source / "resources" / "app.asar"
    archive_digest = sha256_file(archive)
    versions = [version for version, digest in LINUX_APP_SHA256.items() if digest == archive_digest]
    if len(versions) != 1:
        raise RuntimeError(
            "resources/app.asar does not match a supported official Linux x64 SHA-256\n"
            + source_asar_hash_hint(archive, LINUX_APP_SHA256, archive_digest)
        )
    return versions[0]


def identify_verified_source(source):
    version = identify_source_version(source)
    resources = source / "resources"
    server = resources / "bin" / LINUX_SERVER_NAME
    actual = sha256_file(server)
    expected = LINUX_X64_SERVER_SHA256[version]
    if actual != expected:
        raise RuntimeError(
            f"resources/bin/{LINUX_SERVER_NAME} SHA-256 mismatch: expected {expected}, found {actual}\n"
            + source_component_hash_hint()
        )
    unpacked = resources / "app.asar.unpacked"
    if not unpacked.is_dir():
        raise RuntimeError("Missing official input directory: resources/app.asar.unpacked")
    actual = tree_sha256(unpacked)
    expected_unpacked = LINUX_UNPACKED_TREE_SHA256[version]
    if actual != expected_unpacked:
        raise RuntimeError(
            "resources/app.asar.unpacked SHA-256 tree mismatch: "
            f"expected {expected_unpacked}, found {actual}\n"
            + source_component_hash_hint()
        )
    return version


def build(source, archive, checksums, output, zh_project=None, ssh=True, powertools_project=None):
    assert_ui_exclusive(zh_project is not None, powertools_project is not None)
    source = source.resolve(strict=True)
    archive = archive.resolve(strict=True)
    checksums = checksums.resolve(strict=True)
    output = output.resolve()
    if zh_project is not None:
        zh_project = zh_project.resolve(strict=True)
    if powertools_project is not None:
        powertools_project = powertools_project.resolve(strict=True)
    if not output.is_relative_to((PROJECT_ROOT / "dist").resolve()):
        raise RuntimeError("The preview directory must be built inside the project's dist directory")
    if output.is_relative_to(source):
        raise RuntimeError("The preview directory must be outside the original Antigravity directory")
    if output.exists():
        raise RuntimeError(f"Output already exists: {output}")
    version = identify_verified_source(source)
    verified_electron_archive(archive, checksums)
    asar = find_asar()
    output.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix=".agy-preview-build-", dir=output.parent) as temporary:
        scratch = Path(temporary)
        staged = scratch / "electron"
        extract_zip_safely(archive, staged, preserve_unix_modes=True)
        electron_version = (staged / "version").read_text(encoding="ascii").strip().removeprefix("v")
        if electron_version != EXPECTED_ELECTRON_VERSION:
            raise RuntimeError(f"Expected Electron {EXPECTED_ELECTRON_VERSION}, found {electron_version!r}")
        (staged / "electron").rename(staged / DISPLAY_NAME)

        resources = staged / "resources"
        (resources / "default_app.asar").unlink(missing_ok=True)
        (resources / "bin").mkdir(parents=True)
        server = resources / "bin" / LINUX_SERVER_NAME
        original_resources = source / "resources"
        shutil.copyfile(original_resources / "bin" / LINUX_SERVER_NAME, server)
        server.chmod(0o755)

        app_root = scratch / "app"
        run(*asar, "extract", original_resources / "app.asar", app_root)
        package_file = app_root / "package.json"
        package = json.loads(package_file.read_text(encoding="utf-8"))
        if package.get("version") != version:
            raise RuntimeError(f"app.asar package version {package.get('version')!r} does not match verified source {version!r}")
        install_lab(app_root, PROJECT_ROOT / "lab", linux_desktop=True, ssh=ssh)
        package["productName"] = "AGY Lab"
        package_file.write_text(json.dumps(package, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")

        patch_linux_server(server, version)
        renderer_source = patch_renderer(server, powertools_scope_bridge=powertools_project is not None)
        # SSH hosts get the desktop's own patched server.
        write_linux_server_metadata(server, app_root)
        if zh_project is not None:
            bundle_chinese(zh_project, renderer_source, scratch, app_root)
        if powertools_project is not None:
            bundle_powertools(powertools_project, renderer_source, scratch, app_root)
            patch_preload_powertools(app_root)
        write_build_info(
            app_root,
            antigravity_version=version,
            platform_name="linux",
            arch="x64",
            electron_version=EXPECTED_ELECTRON_VERSION,
            zh=zh_project is not None,
            powertools=powertools_project is not None,
            ssh=ssh,
            wsl=False,
            google_import=(app_root / "dist" / "lab" / "google-oauth-client.json").is_file(),
        )
        run(*asar, "pack", app_root, resources / "app.asar", "--unpack-dir", "node_modules/chrome-devtools-mcp")
        staged.rename(output)
    print(f"Built {output}")


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--source", type=Path, default=DEFAULT_SOURCE)
    parser.add_argument("--electron-archive", type=Path, default=DEFAULT_ARCHIVE)
    parser.add_argument("--electron-checksums", type=Path, default=DEFAULT_CHECKSUMS)
    parser.add_argument("--output", type=Path, default=DEFAULT_OUTPUT)
    parser.add_argument("--zh", type=Path, help="antigravity-zh checkout whose Chinese UI is built into the copy")
    parser.add_argument("--powertools", type=Path, help="agy-powertools checkout built into the copy (mutually exclusive with --zh)")
    parser.add_argument("--no-ssh", dest="ssh", action="store_false", help="build without SSH remote hosts")
    arguments = parser.parse_args()
    build(
        arguments.source, arguments.electron_archive, arguments.electron_checksums, arguments.output,
        arguments.zh, arguments.ssh, arguments.powertools,
    )


if __name__ == "__main__":
    main()
