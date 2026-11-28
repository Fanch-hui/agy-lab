'use strict';
const { execFile } = require('node:child_process');

function runCommand(command, args, input) {
  return new Promise((resolve, reject) => {
    const child = execFile(command, args, { timeout: 10000 }, (error, stdout, stderr) => {
      if (error && typeof error.code !== 'number') reject(error);
      else resolve({ code: error?.code ?? 0, stdout, stderr });
    });
    child.stdin.on('error', () => {});
    child.stdin.end(input);
  });
}

function createLinuxCredentialSlot({ service, account, run = runCommand }) {
  const attributes = ['service', service, 'username', account];
  async function isAvailable() {
    try {
      await run('secret-tool', ['--help']);
      const { code, stdout } = await run('gdbus', ['call', '--session', '--dest', 'org.freedesktop.secrets',
        '--object-path', '/org/freedesktop/secrets', '--method', 'org.freedesktop.Secret.Service.ReadAlias', 'default']);
      return code === 0 && /objectpath '\/org\/freedesktop\/secrets\//.test(stdout);
    } catch {
      return false;
    }
  }
  function payloadOf(value) {
    if (typeof value !== 'string' || !value || value.includes('\0')) throw new Error('无法识别 Lab 的 Google 登录格式。');
    return value;
  }
  async function execute(args, message, input) {
    try { return await run('secret-tool', args, input); } catch { throw new Error(message); }
  }
  async function lookup() {
    const message = '无法读取系统密钥环中的 Google 登录。';
    const { code, stdout, stderr } = await execute(['lookup', ...attributes], message);
    if (code === 1 && !stderr) return undefined;
    if (code !== 0) throw new Error(message);
    return stdout;
  }
  async function read() {
    const value = await lookup();
    if (value !== undefined) {
      let data;
      try { data = JSON.parse(value); } catch {}
      if (data?.token === null) return undefined;
    }
    return value;
  }
  async function write(value) {
    payloadOf(value);
    const message = '无法写入系统密钥环中的 Google 登录。';
    const { code } = await execute(['store', '--label=AGY Lab Google 登录', ...attributes], message, value);
    if (code !== 0) throw new Error(message);
    const written = await lookup().catch(() => { throw new Error(message); });
    if (written !== value) throw new Error(message);
  }
  async function remove() {
    const message = '无法移除系统密钥环中的 Google 登录。';
    const { code, stderr } = await execute(['clear', ...attributes], message);
    if (code !== 0 && !(code === 1 && !stderr)) throw new Error(message);
  }
  return { isAvailable, read, write, remove, payloadOf };
}

module.exports = { createLinuxCredentialSlot };
