'use strict';

const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { randomBytes } = require('node:crypto');
const { once } = require('node:events');

function accessKey() {
  return randomBytes(32).toString('hex');
}

async function startCliService(directory, createHandler) {
  const launcherKey = accessKey();
  const clients = new Map();
  const descriptor = path.join(directory, 'bridge.json');
  const server = http.createServer((req, res) => {
    if (req.method === 'POST' && req.url === '/session' && req.headers['x-agy-lab-launcher'] === launcherKey) {
      const key = accessKey();
      let handle;
      try {
        handle = createHandler(key);
      } catch {
        res.writeHead(503);
        res.end('Lab model connections are unavailable');
        return;
      }
      const client = { handle, active: new Set() };
      clients.set(key, client);
      res.once('close', () => {
        clients.delete(key);
        for (const pending of client.active) pending.destroy();
      });
      // This open connection ties the provider key and its in-flight calls to one launcher.
      res.writeHead(200, { 'content-type': 'application/x-ndjson', 'cache-control': 'no-store' });
      res.write(JSON.stringify({ key }) + '\n');
      return;
    }
    const client = clients.get(req.headers['x-goog-api-key']);
    if (!client) {
      res.writeHead(401);
      res.end();
      return;
    }
    client.active.add(res);
    res.once('close', () => client.active.delete(res));
    Promise.resolve().then(() => client.handle(req, res)).catch(() => {
      if (res.headersSent) return res.destroy();
      res.writeHead(500);
      res.end('CLI model request failed');
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const data = { port: server.address().port, key: launcherKey };
    const tmp = descriptor + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(data), { mode: 0o600 });
    fs.renameSync(tmp, descriptor);
  } catch (error) {
    server.close();
    throw error;
  }
  return () => {
    server.close();
    server.closeAllConnections();
    fs.rmSync(descriptor, { force: true });
  };
}

function enableInstalledCli(app) {
  const dir = path.join(app.getPath('userData'), 'cli');
  const name = process.platform === 'win32' ? 'agy.exe' : 'agy';
  if (!fs.existsSync(path.join(dir, 'bin', name))) return;
  const { createCliHandler } = require('./cli-gemini.cjs');
  const { nativeRoute } = require('./cloud-proxy.cjs');
  const { listConnections } = require('./connections.cjs');
  startCliService(dir, token => createCliHandler({ route: nativeRoute(), listConnections, token }))
    .then(stop => app.once('will-quit', stop))
    .catch(error => console.error('[agy-lab] CLI 启动失败：', error.message));
}

module.exports = { startCliService, enableInstalledCli };
