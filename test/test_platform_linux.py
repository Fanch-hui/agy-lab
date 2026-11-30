from contextlib import ExitStack
import hashlib
import json
import os
import stat
import subprocess
import sys
import tempfile
import unittest
import zipfile
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "scripts"))

import build_app  # noqa: E402
from bundle_base import bundle_google_oauth_client, extract_zip_safely, patch_main  # noqa: E402
from bundle_linux_server import LINUX_X64_SERVER_SHA256  # noqa: E402
from package_installer import package_installer  # noqa: E402
from platform_linux import LINUX_APP_SHA256, identify_verified_source  # noqa: E402


class BuildDispatchTest(unittest.TestCase):
    def test_native_platform_defaults_and_macos_windows_source(self):
        with tempfile.TemporaryDirectory() as temporary:
            windows_source = Path(temporary) / "Antigravity Windows"
            windows_source.mkdir()
            (windows_source / "Antigravity.exe").touch()
            for platform, args, expected in (
                ("linux", [], "linux"),
                ("win32", [], "windows"),
                ("darwin", [], "macos"),
                ("darwin", ["--source", "/Applications/Antigravity.app"], "macos"),
                ("darwin", [f"--source={windows_source}"], "windows"),
            ):
                with self.subTest(platform=platform, args=args):
                    with (
                        patch("sys.platform", platform),
                        patch("sys.argv", ["build_app.py", *args]),
                        patch(f"platform_{expected}.main") as main,
                    ):
                        build_app.main()
                    main.assert_called_once_with()


class GoogleOAuthBuildTest(unittest.TestCase):
    def test_optional_installed_client_is_bundled_with_only_supported_fields(self):
        with tempfile.TemporaryDirectory() as temporary, patch.dict(os.environ, {}, clear=True):
            root = Path(temporary)
            destination = root / "lab"
            destination.mkdir()
            bundled = destination / "google-oauth-client.json"
            with patch("bundle_base.PROJECT_ROOT", root):
                bundle_google_oauth_client(destination)
            self.assertFalse(bundled.exists())

            config = root / "client.json"
            config.write_text(json.dumps({"installed": {
                "client_id": "test-client-id", "client_secret": "test-client-secret",
                "auth_uri": "https://example.test/ignored", "project_id": "ignored",
            }}), encoding="utf-8")
            os.environ["AGY_LAB_GOOGLE_OAUTH_CLIENT_FILE"] = str(config)
            bundle_google_oauth_client(destination)
            self.assertEqual(json.loads(bundled.read_text(encoding="utf-8")), {
                "client_id": "test-client-id", "client_secret": "test-client-secret",
            })

            config.write_text(json.dumps({"installed": {"client_id": "test-public-client"}}), encoding="utf-8")
            bundle_google_oauth_client(destination)
            self.assertEqual(json.loads(bundled.read_text(encoding="utf-8")), {"client_id": "test-public-client"})

    def test_installer_carries_client_to_a_build_with_no_publisher_environment(self):
        with tempfile.TemporaryDirectory() as temporary, patch.dict(os.environ):
            root = Path(temporary)
            source = root / "publisher.json"
            client = {"client_id": "fixture-desktop"}
            source.write_text(json.dumps({"installed": {**client, "project_id": "discard"}}), encoding="utf-8")
            os.environ["AGY_LAB_GOOGLE_OAUTH_CLIENT_FILE"] = str(source)
            output = root / "installer.zip"
            package_installer(output)

            del os.environ["AGY_LAB_GOOGLE_OAUTH_CLIENT_FILE"]
            with zipfile.ZipFile(output) as archive:
                archive.extractall(root)
            installation = root / "Antigravity-Lab-Installer"
            with patch("bundle_base.PROJECT_ROOT", installation):
                bundle_google_oauth_client(installation / "lab")
            bundled = installation / "lab/google-oauth-client.json"
            self.assertEqual(json.loads(bundled.read_text(encoding="utf-8")), client)

    def test_missing_release_client_preserves_previous_installer(self):
        with tempfile.TemporaryDirectory() as temporary, patch.dict(os.environ, {}, clear=True):
            root = Path(temporary)
            output = root / "installer.zip"
            output.write_bytes(b"previous delivery")
            with patch("bundle_base.PROJECT_ROOT", root), self.assertRaisesRegex(RuntimeError, "RT"):
                package_installer(output)
            self.assertEqual(output.read_bytes(), b"previous delivery")

    def test_rejects_invalid_configuration_without_exposing_input(self):
        with tempfile.TemporaryDirectory() as temporary, patch.dict(os.environ, {}, clear=True):
            root = Path(temporary)
            config = root / "client.json"
            os.environ["AGY_LAB_GOOGLE_OAUTH_CLIENT_FILE"] = str(config)
            for contents in (
                '{"installed":',
                json.dumps({"web": {"client_id": "sensitive-input"}}),
                json.dumps({"installed": {"client_id": ""}}),
                json.dumps({"installed": {"client_id": "test-client", "client_secret": 1}}),
            ):
                with self.subTest(contents=contents):
                    config.write_text(contents, encoding="utf-8")
                    with self.assertRaises(RuntimeError) as caught:
                        bundle_google_oauth_client(root)
                    self.assertNotIn("sensitive-input", str(caught.exception))
                    self.assertFalse((root / "google-oauth-client.json").exists())


class DesktopMainPatchTest(unittest.TestCase):
    def test_linux_owns_protocol_registration_but_reuses_upstream_uri_dispatch(self):
        original = """\"use strict\";
const electron_1 = require("electron");
const gotTheLock = electron_1.app.requestSingleInstanceLock();
if (!gotTheLock) {
    electron_1.app.quit();
    process.exit(0);
}
// RUN_REST
        await (0, ideInstall_1.maybeShowIdeInstallWizard)(storageManager);
const PROTOCOL = (0, signInReturn_1.protocolSchemeFor)(electron_1.app.getName());
if (!electron_1.app.isDefaultProtocolClient(PROTOCOL, ...protocolClientArgs)) {
    electron_1.app.setAsDefaultProtocolClient(PROTOCOL, ...protocolClientArgs);
}
electron_1.app.on('second-instance', (_event, commandLine) => {
    const url = commandLine.find((arg) => arg.startsWith(`${PROTOCOL}://`));
    handleDeepLink(url);
});
        });
        // The app menu bar isn't reachable on Windows (hidden title bar), so"""
        with tempfile.TemporaryDirectory() as temporary:
            app = Path(temporary)
            main = app / "dist" / "main.js"
            main.parent.mkdir()
            for linux_desktop in (False, True):
                with self.subTest(linux_desktop=linux_desktop):
                    main.write_text(original, encoding="utf-8")
                    patch_main(app, linux_desktop=linux_desktop)
                    patched = main.read_text(encoding="utf-8")
                    self.assertLess(patched.index("process.exit(0);"), patched.index('require("./lab/main.cjs");'))
                    self.assertIn("const PROTOCOL = 'agy-lab';", patched)
                    self.assertIn("    handleDeepLink(url);", patched)
                    if linux_desktop:
                        self.assertNotIn("setAsDefaultProtocolClient", patched)
                        self.assertIn("if (!HEADLESS) require('./lab/main.cjs').registerLinuxDesktop();", patched)
                        self.assertIn("if (!url && !HEADLESS && require('./lab/main.cjs').linuxDesktopAction.handle(commandLine)) return;", patched)
                        self.assertIn("lab.addTrayMenu(tray_1.insertTrayMenuItem);\n        lab.linuxDesktopAction.ready();", patched)
                    else:
                        self.assertIn("setAsDefaultProtocolClient(PROTOCOL, ...protocolClientArgs);", patched)
                        self.assertNotIn("linuxDesktopAction", patched)

                    # Exercise the patched startup prefix with a simulated Electron process.
                    # A second instance must exit before Lab can change history directories.
                    script = r"""
const fs = require('node:fs');
const vm = require('node:vm');
const source = fs.readFileSync(process.argv[1], 'utf8').split('// RUN_REST')[0] +
  "\nevents.push('start-language-server');";
function run(hasLock, fail) {
  const events = [];
  const exit = Symbol('exit');
  let ready;
  const app = {
    getPath() { return '/tmp'; }, setName() {}, setPath() {},
    requestSingleInstanceLock() { events.push('lock'); return hasLock; },
    quit() { events.push('quit'); }, exit(code) { events.push('app.exit:' + code); },
    once(event, callback) { events.push('once:' + event); ready = callback; },
  };
  const electron = { app, dialog: { showErrorBox(title, message) { events.push('dialog:' + message); } } };
  const fakeRequire = name => {
    if (name === 'electron') return electron;
    if (name === 'node:fs') return { mkdirSync() {} };
    if (name === 'node:path') return require(name);
    if (name === './lab/main.cjs') {
      events.push('init');
      if (fail) throw new Error('fixture failure');
      return {};
    }
    throw new Error('unexpected import: ' + name);
  };
  try {
    vm.runInNewContext('(function() {\n' + source + '\n})()', {
      require: fakeRequire,
      process: { platform: 'linux', exit(code) { events.push('exit:' + code); throw exit; } },
      console: { error() { events.push('error'); } },
      events,
    });
  } catch (error) { if (error !== exit) throw error; }
  if (ready) { events.push('ready'); ready(); }
  return events;
}
process.stdout.write(JSON.stringify([run(false, false), run(true, false), run(true, true)]));
"""
                    result = subprocess.run(["node", "-e", script, str(main)], check=True, capture_output=True, text=True)
                    self.assertEqual(json.loads(result.stdout), [
                        ["lock", "quit", "exit:0"],
                        ["lock", "init", "start-language-server"],
                        ["lock", "init", "error", "once:ready", "ready", "dialog:fixture failure", "app.exit:1"],
                    ])


class LinuxSourceTest(unittest.TestCase):
    def setUp(self):
        contexts = ExitStack()
        self.addCleanup(contexts.close)
        self.source = Path(contexts.enter_context(tempfile.TemporaryDirectory()))
        (self.source / "antigravity").touch()
        self.archive = self.write("app.asar", b"official archive")
        self.server = self.write("bin/language_server", b"official server")
        self.unpacked = self.write("app.asar.unpacked/assets/data.bin", b"official asset")
        contexts.enter_context(patch("platform_linux.LINUX_APP_SHA256", {
            "2.36.0": hashlib.sha256(self.archive.read_bytes()).hexdigest(),
        }))
        contexts.enter_context(patch("platform_linux.LINUX_X64_SERVER_SHA256", {
            "2.36.0": hashlib.sha256(self.server.read_bytes()).hexdigest(),
        }))
        tree_stream = b"assets/data.bin\0" + hashlib.sha256(self.unpacked.read_bytes()).digest()
        contexts.enter_context(patch("platform_linux.ANTIGRAVITY_UNPACKED_TREE_SHA256", hashlib.sha256(tree_stream).hexdigest()))

    def write(self, relative, data):
        path = self.source / "resources" / relative
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(data)
        return path

    def test_accepts_exact_official_inputs(self):
        self.assertEqual(identify_verified_source(self.source), "2.36.0")

    def test_rejects_changed_asar(self):
        self.archive.write_bytes(b"tampered")
        with self.assertRaisesRegex(RuntimeError, r"app\.asar does not match"):
            identify_verified_source(self.source)

    def test_rejects_changed_language_server(self):
        self.server.write_bytes(b"tampered")
        with self.assertRaisesRegex(RuntimeError, "language_server SHA-256 mismatch"):
            identify_verified_source(self.source)

    def test_rejects_changed_unpacked_tree(self):
        self.unpacked.write_bytes(b"tampered")
        with self.assertRaisesRegex(RuntimeError, r"app\.asar\.unpacked SHA-256 tree mismatch"):
            identify_verified_source(self.source)


class LinuxVersionAndArchiveTest(unittest.TestCase):
    def test_registered_app_versions_are_supported_by_the_shared_elf_patch(self):
        self.assertEqual(set(LINUX_APP_SHA256), {"2.36.0"})
        self.assertLessEqual(set(LINUX_APP_SHA256), set(LINUX_X64_SERVER_SHA256))

    @unittest.skipUnless(sys.platform.startswith("linux"), "requires Unix executable modes")
    def test_extracts_electron_executable_modes_without_privileged_bits(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            archive = root / "electron.zip"
            with zipfile.ZipFile(archive, "w") as zip_file:
                for name, mode in (("electron", 0o755), ("chrome-sandbox", 0o4755), ("version", 0o644)):
                    member = zipfile.ZipInfo(name)
                    member.create_system = 3
                    member.external_attr = (stat.S_IFREG | mode) << 16
                    zip_file.writestr(member, b"file content")
            output = root / "extract"
            extract_zip_safely(archive, output, preserve_unix_modes=True)
            self.assertEqual(stat.S_IMODE((output / "electron").stat().st_mode), 0o755)
            self.assertEqual(stat.S_IMODE((output / "chrome-sandbox").stat().st_mode), 0o755)
            self.assertEqual(stat.S_IMODE((output / "version").stat().st_mode), 0o644)


if __name__ == "__main__":
    unittest.main()
