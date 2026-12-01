'use strict';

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
const { withCliLock } = require('./cli-lock.cjs');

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
  const proxy = await startCloudProxy({
    upstream,
    inventoryFile: path.join(stateDir, 'cloud-request-inventory.json'),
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
  return { url: proxy.url, close: () => proxy.close() };
}

module.exports = { startCliRuntime, startCliCloudProxy };
