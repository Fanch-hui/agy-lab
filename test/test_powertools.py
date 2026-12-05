import argparse
import json
import os
import subprocess
import sys
import tempfile
import unittest
import zipfile
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
import bundle_base  # noqa: E402
import bundled_resources  # noqa: E402
import install  # noqa: E402
import package_installer  # noqa: E402
import platform_linux  # noqa: E402
import platform_macos  # noqa: E402
import platform_windows  # noqa: E402
import release_manifest  # noqa: E402
import update_build  # noqa: E402


def make_powertools_fixture(root: Path, version="2.19.15"):
    (root / "lib").mkdir(parents=True, exist_ok=True)
    (root / "docs").mkdir(parents=True, exist_ok=True)
    (root / "package.json").write_text(json.dumps({"name": "agy-powertools", "version": version}), encoding="utf-8")
    (root / "LICENSE").write_text("MIT License\n", encoding="utf-8")
    for rel in (
        "lib/native-host.mjs",
        "lib/native-ui.js",
        "lib/native-panels.js",
        "lib/native-i18n.js",
        "lib/native-bindings.js",
        "lib/native-client.js",
    ):
        (root / rel).write_text(f"// {rel}\n", encoding="utf-8")
    (root / "docs" / "CUSTOM_CSS.md").write_text("# CSS\n", encoding="utf-8")
    return root


class PowertoolsIntegrationTest(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        self.root = Path(self.temporary.name)

    def test_zh_and_powertools_are_strictly_mutually_exclusive(self):
        with self.assertRaisesRegex(RuntimeError, "二选一"):
            bundle_base.assert_ui_exclusive(True, True)
        app_root = self.root / "app"
        (app_root / "dist" / "lab").mkdir(parents=True)
        with self.assertRaisesRegex(RuntimeError, "二选一"):
            bundle_base.write_build_info(
                app_root,
                antigravity_version="2.38.0",
                platform_name="darwin",
                arch="arm64",
                electron_version="44.9.1",
                zh=True,
                powertools=True,
                ssh=False,
                wsl=False,
                google_import=False,
            )
        bundle_base.write_build_info(
            app_root,
            antigravity_version="2.38.0",
            platform_name="darwin",
            arch="arm64",
            electron_version="44.9.1",
            zh=False,
            powertools=True,
            ssh=False,
            wsl=False,
            google_import=False,
        )
        info = json.loads((app_root / "dist" / "lab" / "build-info.json").read_text(encoding="utf-8"))
        self.assertEqual(info["zh"], False)
        self.assertEqual(info["powertools"], True)

        dummy = self.root / "dummy"
        dummy.mkdir()
        with self.assertRaisesRegex(RuntimeError, "二选一"):
            platform_macos.build(dummy, dummy, dummy, dummy, zh_project=dummy, powertools_project=dummy)
        with self.assertRaisesRegex(RuntimeError, "二选一"):
            platform_windows.build(dummy, dummy, dummy, dummy, zh_project=dummy, powertools_project=dummy)
        with self.assertRaisesRegex(RuntimeError, "二选一"):
            platform_linux.build(dummy, dummy, dummy, dummy, zh_project=dummy, powertools_project=dummy)
        with self.assertRaisesRegex(RuntimeError, "二选一"):
            install.install_standalone(dummy, dummy, zh=dummy, powertools=dummy)
        with self.assertRaisesRegex(RuntimeError, "二选一"):
            update_build.update_build(dummy, dummy / "cache", dummy / "staged", zh=True, powertools=True)

    def test_patch_preload_powertools_is_idempotent(self):
        app_root = self.root / "app"
        preload = app_root / "dist" / "preload.js"
        preload.parent.mkdir(parents=True)
        preload.write_text('"use strict";\nconst electron_1 = require("electron");\n', encoding="utf-8")
        bundle_base.patch_preload_powertools(app_root)
        once = preload.read_text(encoding="utf-8")
        self.assertIn("__agyPowertoolsHost", once)
        self.assertIn("__agyPowertoolsPasteHost", once)
        self.assertIn("agy-lab:powertools-host", once)
        bundle_base.patch_preload_powertools(app_root)
        self.assertEqual(preload.read_text(encoding="utf-8"), once)

    def test_bundled_resources_and_package_installer_embed_powertools(self):
        pt = make_powertools_fixture(self.root / "agy-powertools", version="2.19.15")
        self.assertTrue(bundled_resources.has_powertools_files(pt))
        self.assertEqual(bundled_resources.powertools_version(pt), "2.19.15")
        with patch.dict(os.environ, {bundled_resources.POWERTOOLS_PROJECT_ENV: str(pt)}):
            self.assertEqual(bundled_resources.find_powertools_project(), pt)

        output = self.root / "installer.zip"
        package_installer.package_installer(output, ssh=False, powertools_project=pt)
        with zipfile.ZipFile(output) as zf:
            names = set(zf.namelist())
            self.assertIn("Antigravity-Lab-Installer/bundled/powertools/LICENSE", names)
            self.assertIn("Antigravity-Lab-Installer/bundled/powertools/lib/native-host.mjs", names)
            manifest = json.loads(zf.read("Antigravity-Lab-Installer/bundled/manifest.json").decode("utf-8"))
            self.assertEqual(manifest["powertools_version"], "2.19.15")

    def test_install_interactive_choice_and_cli_resolution(self):
        zh = self.root / bundled_resources.ZH_ROOT
        for name in bundled_resources.ZH_SUBDIRS:
            (zh / name).mkdir(parents=True)
        pt = make_powertools_fixture(self.root / bundled_resources.POWERTOOLS_ROOT)

        with patch.object(install, "PROJECT_ROOT", self.root):
            self.assertEqual(install.bundled_powertools(), pt)

            # Non-TTY defaults to English.
            with patch.object(install.sys.stdin, "isatty", return_value=False):
                self.assertEqual(install.ask_ui_choice(has_zh=True, has_powertools=True), "default")

            # TTY 3-way mutually exclusive selection.
            with patch.object(install.sys.stdin, "isatty", return_value=True):
                with patch("builtins.input", return_value=""):
                    self.assertEqual(install.ask_ui_choice(has_zh=True, has_powertools=True), "default")
                with patch("builtins.input", return_value="2"):
                    self.assertEqual(install.ask_ui_choice(has_zh=True, has_powertools=True), "zh")
                with patch("builtins.input", return_value="3"):
                    self.assertEqual(install.ask_ui_choice(has_zh=True, has_powertools=True), "powertools")
                with patch("builtins.input", side_effect=["9", "3"]):
                    self.assertEqual(install.ask_ui_choice(has_zh=True, has_powertools=True), "powertools")

            # Explicit CLI flags resolve cleanly and reject conflicting pair.
            args_pt = argparse.Namespace(zh=None, no_zh=False, powertools=install.USE_BUNDLED_POWERTOOLS, no_powertools=False)
            self.assertEqual(install.resolve_ui_selection(args_pt), (None, pt))

            args_both = argparse.Namespace(zh=zh, no_zh=False, powertools=install.USE_BUNDLED_POWERTOOLS, no_powertools=False)
            with self.assertRaisesRegex(ValueError, "二选一"):
                install.resolve_ui_selection(args_both)

    def test_update_build_and_release_manifest_preserve_powertools(self):
        pt = make_powertools_fixture(self.root / bundled_resources.POWERTOOLS_ROOT)
        source = self.root / "official"
        source.mkdir()
        commands = []

        def fake_run(cmd, *, env=None, capture_output=False, text=False, check=False, **_kwargs):
            commands.append(cmd)
            built = Path(cmd[cmd.index("--output") + 1])
            built.mkdir(parents=True)
            (built / "ok").write_text("1", encoding="utf-8")
            return subprocess.CompletedProcess(cmd, 0, "", "")

        with patch.object(install, "PROJECT_ROOT", self.root), \
             patch.object(update_build, "PROJECT_ROOT", self.root), \
             patch.object(update_build, "source_version", return_value="2.38.0"), \
             patch.object(update_build, "prepare_dependencies", return_value=(self.root / "e.zip", self.root / "sha.txt", {})), \
             patch.object(update_build, "publish"), \
             patch.object(update_build.subprocess, "run", side_effect=fake_run):
            result = update_build.update_build(
                source, self.root / "cache", self.root / "staged",
                zh=False, powertools=True, ssh=False, json_progress=True,
            )
        self.assertTrue(result["powertools"])
        self.assertFalse(result["zh"])
        self.assertIn("--powertools", commands[0])
        self.assertIn(str(pt), commands[0])
        self.assertNotIn("--zh", commands[0])

        lite = self.root / "Antigravity-Lab-Installer-Lite.zip"
        with zipfile.ZipFile(lite, "w") as zf:
            zf.writestr("Antigravity-Lab-Installer/bundled/manifest.json", json.dumps({"ssh_disabled": True}))
        manifest = release_manifest.build_manifest(
            [lite],
            lab_version="0.10.0",
            powertools_compatible=["2.38.0"],
        )
        self.assertEqual(manifest["powertoolsCompatible"], ["2.38.0"])

        # Release ZIP without bundled/powertools auto-marks powertoolsCompatible: []
        no_pt_zip = self.root / "no-pt.zip"
        with zipfile.ZipFile(no_pt_zip, "w") as zf:
            zf.writestr("Antigravity-Lab-Installer/bundled/manifest.json", json.dumps({"ssh_disabled": True}))
        no_pt_manifest = release_manifest.build_manifest([no_pt_zip], lab_version="0.9.7")
        self.assertEqual(no_pt_manifest["powertoolsCompatible"], [])

    def test_ask_ui_choice_propagates_keyboard_interrupt(self):
        with patch("sys.stdin.isatty", return_value=True), \
             patch("builtins.input", side_effect=KeyboardInterrupt):
            with self.assertRaises(KeyboardInterrupt):
                install.ask_ui_choice(has_zh=True, has_powertools=True)


if __name__ == "__main__":
    unittest.main()
