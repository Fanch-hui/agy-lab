'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { readProxyConfig, writeProxyConfig, normalizeProxyUrl, parsePacResult, resolveEnvProxy,
  proxyEnvFor, applyProxyEnv } = require('../lab/proxy-config.cjs');
const { initProxy } = require('../lab/proxy-desktop.cjs');
const { resolveProxyForUrl, setProxyResolver } = require('../lab/proxy-transport.cjs');

function fixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'lab-proxy-config-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return directory;
}

test('normalizes and persists settings without accepting credentials', t => {
  const dir = fixture(t);
  assert.deepEqual(readProxyConfig(dir), { mode: 'system', url: '' });
  assert.equal(normalizeProxyUrl(' [::1]:7890 '), 'http://[::1]:7890');
  assert.equal(normalizeProxyUrl('https://proxy.invalid'), 'https://proxy.invalid:443');
  assert.equal(normalizeProxyUrl('socks5h://proxy.invalid'), 'socks5://proxy.invalid:1080');
  assert.deepEqual(writeProxyConfig(dir, { mode: 'custom', url: 'proxy.invalid:3128' }), {
    mode: 'custom', url: 'http://proxy.invalid:3128',
  });
  for (const url of ['http://fixture:demo@proxy.invalid', 'http://proxy.invalid/?example', 'http://proxy.invalid:0']) {
    assert.throws(() => writeProxyConfig(dir, { mode: 'custom', url }), /代理/);
  }
  assert.equal(readProxyConfig(dir).url, 'http://proxy.invalid:3128');
  assert.deepEqual(fs.readdirSync(dir), ['proxy-config.json']);
  fs.writeFileSync(path.join(dir, 'proxy-config.json'), 'broken');
  assert.throws(() => readProxyConfig(dir), /无法读取/);
});

test('honors explicit PAC directives and rejects unknown or empty routes', () => {
  assert.equal(parsePacResult('SOCKS5 proxy.invalid:1081; DIRECT').url, 'socks5://proxy.invalid:1081');
  assert.equal(parsePacResult('HTTPS proxy.invalid:443').type, 'https');
  assert.equal(parsePacResult('DIRECT; PROXY proxy.invalid:3128').type, 'direct');
  for (const value of ['', null, 'SOCKS4 proxy.invalid:1080', 'SOCKS proxy.invalid:1080; DIRECT']) {
    assert.throws(() => parsePacResult(value), /系统代理/);
  }
});

test('honors local bypass and preserves existing proxy environment', () => {
  const env = { HTTPS_PROXY: 'socks5h://proxy.invalid:1081', http_proxy: 'proxy.invalid:3128', NO_PROXY: '.internal.invalid,special.invalid:8443' };
  assert.equal(resolveEnvProxy('https://external.invalid', env).url, 'socks5://proxy.invalid:1081');
  assert.equal(resolveEnvProxy('http://external.invalid', env).url, 'http://proxy.invalid:3128');
  for (const url of ['http://127.2.3.4', 'https://[::1]', 'https://foo.localhost', 'https://team.internal.invalid', 'https://special.invalid:8443']) {
    assert.equal(resolveEnvProxy(url, env).type, 'direct');
  }
  const descriptor = { env: proxyEnvFor(resolveEnvProxy('https://external.invalid', env)) };
  applyProxyEnv(env, descriptor);
  assert.equal(env.http_proxy, 'proxy.invalid:3128');
  assert.equal(env.HTTPS_PROXY, 'socks5h://proxy.invalid:1081');
  const worker = { NO_PROXY: 'local.invalid,localhost', no_proxy: 'other.invalid' };
  applyProxyEnv(worker, descriptor);
  assert.equal(worker.HTTPS_PROXY, 'socks5://proxy.invalid:1081');
  assert.equal(worker.NO_PROXY, 'local.invalid,localhost,other.invalid,127.0.0.1,::1');
  assert.equal(worker.no_proxy, worker.NO_PROXY);
});

test('desktop uses system routing, explicit modes and inherited constraints', async t => {
  const dir = fixture(t);
  const env = process.env;
  process.env = {};
  t.after(() => { process.env = env; setProxyResolver(); });
  const applied = [];
  let pacResult = 'PROXY proxy.invalid:3128';
  const settings = initProxy({ getPath: () => dir, isReady: () => true }, { defaultSession: {
    setProxy: async next => { applied.push(next); },
    async resolveProxy() { if (pacResult instanceof Error) throw pacResult; return pacResult; },
  } });
  const target = 'https://cloud.invalid';
  assert.equal((await resolveProxyForUrl(target)).port, 3128);
  assert.equal((await settings.languageServerProxyEnv(target)).env.HTTPS_PROXY, 'http://proxy.invalid:3128');
  for (const broken of ['', new Error('mock resolution failure')]) {
    pacResult = broken;
    await assert.rejects(resolveProxyForUrl(target));
    await assert.rejects(settings.languageServerProxyEnv(target));
  }
  await settings.saveProxySettings({ mode: 'custom', url: 'socks5://proxy.invalid' }, { restart: false });
  assert.equal((await resolveProxyForUrl(target)).url, 'socks5://proxy.invalid:1080');
  await settings.saveProxySettings({ mode: 'direct' }, { restart: false });
  assert.equal((await resolveProxyForUrl(target)).type, 'direct');
  assert.deepEqual(applied.map(({ mode }) => mode), ['system', 'fixed_servers', 'direct']);
  process.env.HTTPS_PROXY = 'http://inherited.invalid:8118';
  assert.equal((await resolveProxyForUrl(target)).url, 'http://inherited.invalid:8118');
  assert.deepEqual((await settings.languageServerProxyEnv(target)).env, {});
});
