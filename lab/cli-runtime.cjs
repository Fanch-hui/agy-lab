'use strict';

const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { randomBytes } = require('node:crypto');
const { once } = require('node:events');
const { createCliHandler } = require('./cli-gemini.cjs');
const { startCloudProxy } = require('./cloud-proxy.cjs');
const { SlotTable } = require('./native-models.cjs');
const { createNativeRoute } = require('./native-route.cjs');
const { allowLabRoles } = require('./orchestrator-roles.cjs');
const { SignatureStore } = require('./native-signatures.cjs');
const { PromptStability } = require('./prompt-stability.cjs');
const { generate } = require('./provider.cjs');
const { withCliLock, cliProcessIsRunning } = require('./cli-lock.cjs');

const RETAINED_INVENTORIES = 10;
const INVENTORY_RUN = /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}\.\d{3}Z-(\d+)-[a-z0-9]{6}$/i;

function pruneInventories(directory) {
  try {
    const finished = [];
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const run = INVENTORY_RUN.exec(entry.name);
      if (!entry.isDirectory() || !run) continue;
      const folder = path.join(directory, entry.name);
      const marker = fs.statSync(path.join(folder, '.completed'), { throwIfNoEntry: false });
      if (!marker && cliProcessIsRunning(Number(run[1]))) continue;
      const stats = marker || fs.statSync(folder, { throwIfNoEntry: false });
      if (stats) finished.push({ folder, time: stats.mtimeMs });
    }
    finished.sort((a, b) => b.time - a.time || b.folder.localeCompare(a.folder));
    for (const { folder } of finished.slice(RETAINED_INVENTORIES)) {
      fs.rmSync(folder, { recursive: true, force: true });
    }
  } catch (error) {
    console.error('无法清理 CLI 请求清单：', error.message);
  }
}

function cliInventory(stateDir) {
  const directory = path.join(stateDir, 'request-inventories');
  let folder;
  return {
    file() {
      fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
      pruneInventories(directory);
      const started = new Date().toISOString().replace(/:/g, '-');
      folder = fs.mkdtempSync(path.join(directory, `${started}-${process.pid}-`));
      return path.join(folder, 'cloud-request-inventory.json');
    },
    close() {
      if (!folder) return;
      try {
        fs.writeFileSync(path.join(folder, '.completed'), '', { mode: 0o600 });
      } catch (error) {
        console.error('无法标记 CLI 请求清单已结束：', error.message);
      }
      pruneInventories(directory);
    },
  };
}

async function startCliRuntime({ listConnections, getConnection }, stateDir) {
  const key = randomBytes(32).toString('hex');
  const route = createNativeRoute({
    listConnections,
    getConnection,
    generate,
    signatures: new SignatureStore(undefined, { cliDirectory: path.join(stateDir, 'signatures') }),
    stability: new PromptStability(path.join(stateDir, 'native-tool-catalog.json'), withCliLock),
  });
  const server = http.createServer(createCliHandler({
    route, listConnections, token: key, appDataDir: path.join(stateDir, 'gemini', 'agy-lab-cli'),
  }));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return {
    port: server.address().port,
    key,
    close() {
      return new Promise((resolve, reject) => {
        server.close(error => error ? reject(error) : resolve());
        server.closeAllConnections();
      });
    },
  };
}

// Google sign-in mode: the official CLI talks to Cloud Code through this proxy. Google requests
// are forwarded byte for byte; Lab's models are added to the catalogue and the Orchestrator role
// lists and answered locally,
// with the same state files the desktop keeps.
async function startCliCloudProxy({ listConnections, getConnection }, stateDir, upstream) {
  const inventory = cliInventory(stateDir);
  const proxy = await startCloudProxy({
    upstream,
    inventoryFile: inventory.file,
    external: {
      ...createNativeRoute({
        listConnections,
        getConnection,
        generate,
        slotTable: new SlotTable(path.join(stateDir, 'native-model-slots.json')),
        signatures: new SignatureStore(path.join(stateDir, 'native-signatures.json'), { withLock: withCliLock }),
        stability: new PromptStability(path.join(stateDir, 'native-tool-catalog.json'), withCliLock),
      }),
      // The desktop allows Lab models in its renderer; the CLI filters roles in its own binary.
      rewriteExperiments: document => allowLabRoles(document, listConnections()),
    },
  });
  return {
    url: proxy.url,
    async close() {
      await proxy.close();
      inventory.close();
    },
  };
}

module.exports = { startCliRuntime, startCliCloudProxy };
