'use strict';

const http = require('node:http');
const path = require('node:path');
const { randomBytes } = require('node:crypto');
const { once } = require('node:events');
const { createCliHandler } = require('./cli-gemini.cjs');
const { createNativeRoute } = require('./native-route.cjs');
const { SignatureStore } = require('./native-signatures.cjs');
const { PromptStability } = require('./prompt-stability.cjs');
const { generate } = require('./provider.cjs');

async function startCliRuntime({ listConnections, getConnection }, stateDir) {
  const key = randomBytes(32).toString('hex');
  const route = createNativeRoute({
    listConnections,
    getConnection,
    generate,
    signatures: new SignatureStore(undefined, { cliDirectory: path.join(stateDir, 'signatures') }),
    stability: new PromptStability(),
  });
  const server = http.createServer(createCliHandler({ route, listConnections, token: key }));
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

module.exports = { startCliRuntime };
