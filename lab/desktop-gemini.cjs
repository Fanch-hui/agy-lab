'use strict';

const { randomBytes } = require('node:crypto');
const { createDesktopGeminiHandler } = require('./gemini-rest.cjs');

// Only the desktop's secondary, custom-model client uses these two variables.
// The primary client keeps its native saved Gemini key and Google endpoint.
function desktopGemini({ route, listConnections, appDataDir }) {
  const token = randomBytes(32).toString('hex');
  return {
    environment(url) {
      return { AGY_LAB_GM_KEY: token, AGY_LAB_GEMINI_API_URL: url };
    },
    owns(request) {
      return request.url.startsWith('/v1beta/') || request.headers['x-goog-api-key'] === token;
    },
    handler(inventory) {
      return createDesktopGeminiHandler({ route, listConnections, appDataDir, token, inventory });
    },
    models() {
      // Use the exact same slots, labels, visibility and effort groups as Cloud Code.
      const catalogue = route.rewriteCatalogue({ agentModelSorts: [{ groups: [] }] });
      const ids = catalogue.agentModelSorts[0].groups[0]?.modelIds ?? [];
      return {
        models: ids.map(id => ({ id, ...catalogue.models[id] })),
        groupedModels: catalogue.groupedModels ?? {},
      };
    },
  };
}

module.exports = { desktopGemini };
