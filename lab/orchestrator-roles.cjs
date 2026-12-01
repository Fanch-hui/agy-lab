'use strict';

// The CLI picks Orchestrator planners and executors from the `orchestrator-model-roles`
// experiment flag: {"orchestrators": [...], "executors": [...]}, model names without the
// effort suffix. Lab models are added to both lists, as the desktop renderer patch does.
const { variantsFor } = require('./native-models.cjs');

const ROLE_FLAG = 'orchestrator-model-roles';
// When these are on, the CLI polls experiments from aicode.googleapis.com and may send generations
// there, both outside CLOUD_CODE_URL: the next poll would restore Google's role lists and Lab
// models would leave the proxy. It falls back to Cloud Code on its own, so this only keeps it there.
const AICODE_ROUTING = new Set(['use-aicode-mendel', 'shadow-call-aicode-mendel', 'use-aicode-jetski-endpoint']);

function labModelNames(connections) {
  return connections.flatMap(connection => {
    const { group, variants } = variantsFor(connection);
    return [group, ...variants.map(variant => variant.id)];
  });
}

function allowLabRoles(document, connections) {
  for (const item of document?.flags ?? []) {
    if (AICODE_ROUTING.has(item?.name) && item.boolValue === true) item.boolValue = false;
  }
  const flag = document?.flags?.find(item => item?.name === ROLE_FLAG && typeof item.stringValue === 'string');
  if (!flag) return document;
  const roles = JSON.parse(flag.stringValue);
  const names = labModelNames(connections);
  for (const key of ['orchestrators', 'executors']) {
    if (!Array.isArray(roles[key])) throw new Error(`Unsupported ${ROLE_FLAG} flag`);
    roles[key] = [...new Set([...roles[key], ...names])];
  }
  flag.stringValue = JSON.stringify(roles);
  return document;
}

module.exports = { allowLabRoles };
