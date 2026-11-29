'use strict';

// SSH hosts run Lab's own patched Linux server, uploaded from this computer,
// under Lab's own directories: the original app's SSH install and its
// ~/.gemini (and the Google account signed in there) stay untouched.

const fs = require('node:fs');
const { bundledLinuxServer } = require('./linux-server.cjs');
const { LINK_SCRIPT } = require('./wsl.cjs');

const INSTALL_ROOT = '.agy-lab-hub-server';
const GEMINI_DIR = '.agy-lab/gemini';
// Never fetched: the bootstrap is patched to always ask for an upload, and
// upload() reads the bundled file for these instead.
const UPLOAD_URL = 'https://agy-lab.invalid/language_server-linux-';
const MISSING_SERVER = '此 Lab 构建未包含 Linux 语言服务，不能连接 SSH 主机，请在构建时加上 --linux-server。';
const ARM64_UNSUPPORTED = 'Lab 只带有 Linux x64 语言服务，暂不支持 arm64 的 SSH 主机。';

// Part of the install directory name, so a rebuilt patch for the same release
// is uploaded again instead of reusing the host's older copy.
function serverTag() {
  const server = bundledLinuxServer();
  return server ? server.sha256.slice(0, 12) : 'missing';
}

function artifacts(version) {
  return {
    version,
    x64: { url: `${UPLOAD_URL}x64` },
    arm64: { url: `${UPLOAD_URL}arm64` },
  };
}

// The local file to upload for `url`, or the reason there is none.
function uploadSource(url) {
  if (url === `${UPLOAD_URL}arm64`) return { error: ARM64_UNSUPPORTED };
  if (url !== `${UPLOAD_URL}x64`) return { error: `Unexpected server URL: ${url}` };
  const server = bundledLinuxServer();
  if (!server) return { error: MISSING_SERVER };
  return { stream: () => fs.createReadStream(server.path) };
}

// Run by the bootstrap before it starts a server; failures only cost sharing.
const SHARE_SCRIPT = `(
  set +u
  ${LINK_SCRIPT}
) </dev/null >/dev/null 2>&1 || :`;

module.exports = {
  INSTALL_ROOT,
  GEMINI_DIR,
  SHARE_SCRIPT,
  artifacts,
  serverTag,
  uploadSource,
};
