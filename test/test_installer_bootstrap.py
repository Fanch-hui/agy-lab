import argparse
import gzip
import hashlib
import io
import json
import os
import subprocess
import sys
import tempfile
import unittest
import zipfile
from contextlib import redirect_stdout
from pathlib import Path
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "scripts"))
import bundle_base
import bundled_resources
import install
import installer_bootstrap as bootstrap
import installer_components as components
import update_build


class BootstrapTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.cache = self.root / 'cache'
        self.bundle = self.root / 'bundled'
        self.bundle.mkdir()
        self.version = '2.42.0'
        self.files = {}
        self.requests = []
        self.index = {'labVersion': '1.4.0-rc.1', 'assets': {}, 'components': {}}
        for module in (bootstrap, bundled_resources, bundle_base, install, update_build):
            self.replace(patch.object(module, 'PROJECT_ROOT', self.root))
        (self.root / 'package.json').write_text('{"version":"1.4.0-rc.1"}')
        self.replace(patch('urllib.request.OpenerDirector.open', side_effect=self.download))
        self.replace(patch.dict(os.environ, {'AGY_LAB_UPDATE_CURRENT_ARCH': 'arm64'}))
        self.replace(patch.object(sys, 'platform', 'darwin'))
        self.replace(patch.object(update_build, 'source_version', return_value=self.version))
        self.replace(patch.object(update_build, 'update_source_arch', return_value='arm64'))
        self.replace(patch.object(update_build, 'staged_desktop_arch', return_value='arm64'))
        for module in (update_build, install):
            self.replace(patch.object(module, 'prepare_dependencies', side_effect=lambda *a, **kw: ('archive', 'sha', {})))
        self.replace(patch.object(subprocess, 'run', side_effect=self.build))
        self.replace(redirect_stdout(io.StringIO()))
        self.ui = None
        self.command = []

    def replace(self, context):
        context.__enter__()
        self.addCleanup(context.__exit__, None, None, None)

    def build(self, command, env, **kwargs):
        self.command = command
        if '--zh' in command:
            self.ui = Path(command[command.index('--zh') + 1])
            self.assertTrue((self.ui / 'src/test.js').is_file())
        output = Path(command[command.index('--output') + 1])
        output.mkdir()
        (output / 'built').write_text('staged')
        return subprocess.CompletedProcess(command, 0, '', '')

    def download(self, url, **kwargs):
        self.assertTrue(url.startswith(components.RELEASES + '/v1.4.0-rc.1/'))
        name = url.rsplit('/', 1)[-1]
        self.requests.append(name)
        return io.BytesIO(self.files[name])

    def register(self, name, data, fmt):
        self.files[name] = data
        self.index['assets'][name] = {'size': len(data), 'sha256': hashlib.sha256(data).hexdigest()}
        return {'asset': name, 'format': fmt}

    def write_catalog(self, **flags):
        (self.bundle / 'manifest.json').write_text(json.dumps({'component_bootstrap': True, **flags}))
        (self.bundle / 'components.json').write_text(json.dumps(self.index))

    def add_resources(self):
        ui = io.BytesIO()
        with zipfile.ZipFile(ui, 'w') as archive:
            for name in ('src', 'runtime', 'locales'):
                archive.writestr(name + '/test.js', 'fixture')
        self.index['components']['zh'] = self.register('zh.zip', ui.getvalue(), 'zip')
        servers = {}
        for arch, registry in [('x64', components.LINUX_X64_SERVER_SHA256), ('arm64', components.LINUX_ARM64_SERVER_SHA256)]:
            data = arch.encode()
            self.replace(patch.dict(registry, {self.version: hashlib.sha256(data).hexdigest()}))
            servers[arch] = self.register(arch + '.gz', gzip.compress(data), 'gzip')
        self.index['components']['linuxServer'] = {self.version: servers}

    def update(self, target, args):
        argv = ['update_build.py', '--source', str(self.root / 'official'), '--cache-dir', str(self.cache),
                '--output-staged', str(self.root / target), '--json-progress', *args]
        with patch.object(sys, 'argv', argv):
            update_build.main()
        self.assertTrue((self.root / target / 'built').is_file())

    def test_legacy_flags_download_only_requested_features_and_reuse_cache(self):
        self.add_resources()
        self.write_catalog(ssh_disabled=True)  # Legacy updaters can select Lite on an SSH cache hit.
        self.update('first', ['--no-zh', '--no-powertools', '--no-ssh'])
        self.assertEqual(self.requests, [])
        self.update('second', ['--zh', '--no-powertools', '--ssh'])
        self.assertEqual(self.requests, ['zh.zip', 'x64.gz', 'arm64.gz'])
        self.assertFalse(self.ui.exists())
        self.requests.clear()
        self.update('third', ['--zh', '--no-powertools', '--ssh', '--ssh-arches', 'arm64'])
        self.assertEqual(self.requests, [])
        self.assertNotIn('--linux-server', self.command)
        self.assertIn('--linux-server-arm64', self.command)

    def test_modern_updater_external_paths_do_not_redownload(self):
        self.add_resources()
        self.write_catalog()
        zh = self.root / 'provided'
        for name in ('src', 'runtime', 'locales'):
            (zh / name).mkdir(parents=True)
        (zh / 'src/test.js').write_text('provided')
        server = self.root / 'arm'
        server.write_bytes(b'arm64')
        self.update('stage', ['--zh', '--zh-dir', str(zh), '--ssh', '--ssh-arches', 'arm64',
                              '--linux-server-arm64', str(server)])
        self.assertEqual(self.ui, zh.resolve())
        self.assertEqual(self.requests, [])

    def test_first_install_lite_and_explicit_single_arch(self):
        self.add_resources()
        self.write_catalog(ssh_disabled=True)
        args = argparse.Namespace(zh=None, powertools=None, no_zh=False, no_powertools=False)
        with bootstrap.open_bootstrap(self.cache) as active:
            with patch.object(install, 'ask_ui_choice', return_value='default'):
                self.assertEqual(install.resolve_ui_selection(args, self.version, active), (None, None))
            install.install_standalone(self.root / 'official', self.root / 'lite', version=self.version, bootstrap=active)
        self.assertIn('--no-ssh', self.command)
        self.assertEqual(self.requests, [])
        self.write_catalog()
        with bootstrap.open_bootstrap(self.cache) as active:
            install.install_standalone(self.root / 'official', self.root / 'full', version=self.version,
                                       bootstrap=active, ssh_arches=['arm64'])
        self.assertEqual(self.requests, ['arm64.gz'])

    def test_wsl_only_never_downloads_other_arch(self):
        self.add_resources()
        self.write_catalog()
        with bootstrap.open_bootstrap(self.cache) as active:
            result = update_build.resolve_remote_servers(self.version, {'x64': None, 'arm64': None}, self.cache,
                desktop_arch='x64', wsl_arch='arm64', ssh=False, bootstrap=active)
        self.assertEqual(list(result), ['arm64'])
        self.assertEqual(self.requests, ['arm64.gz'])

    def test_import_variant_only_and_temporary_file_cleanup(self):
        self.index['components']['googleOAuth'] = self.register('client.json', b'{"client_id":"fixture.invalid"}', 'json')
        self.write_catalog(google_import=True)
        env = {bootstrap.OAUTH_ENV: 'existing'}
        with bootstrap.open_bootstrap(self.cache) as active:
            active.configure_build(env, updating=True)
            self.assertEqual(self.requests, [])
            active.configure_build(env, updating=False)
            path = Path(env[bootstrap.OAUTH_ENV])
            self.assertTrue(path.is_file())
        self.assertFalse(path.exists())
        self.write_catalog()
        with bootstrap.open_bootstrap(self.cache) as active:
            active.configure_build(env, updating=False)
        self.assertNotIn(bootstrap.OAUTH_ENV, env)
        self.assertEqual(self.requests, ['client.json'])

    def test_mismatched_index_aborts_before_network(self):
        self.index['labVersion'] = '1.4.0'
        self.write_catalog()
        with self.assertRaisesRegex(RuntimeError, '版本不一致'), bootstrap.open_bootstrap(self.cache):
            self.fail('invalid index accepted')
        self.assertEqual(self.requests, [])
