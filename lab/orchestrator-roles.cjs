'use strict';

// The CLI picks Orchestrator planners and executors from the `orchestrator-model-roles`
// experiment flag: {"orchestrators": [...], "executors": [...]}, model names without the
// effort suffix. Lab models are added to both lists, as the desktop renderer patch does.
const { variantsFor } = require('./native-models.cjs');

const ROLE_FLAG = 'orchestrator-model-roles';

function labModelNames(connections) {
  return connections.flatMap(connection => {
    const { group, variants } = variantsFor(connection);
    return [group, ...variants.map(variant => variant.id)];
  });
}

function allowLabRoles(document, connections) {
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
