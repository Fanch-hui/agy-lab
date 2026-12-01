'use strict';

const { timingSafeEqual } = require('node:crypto');
const { readBody } = require('./http-body.cjs');
const { cliConversationId } = require('./cli-session.cjs');
const { variantsFor } = require('./native-models.cjs');
const { CLI_SIGNATURE_PREFIX, PLACEHOLDER_SIGNATURE } = require('./native-signatures.cjs');

const STREAM_PATH = /^\/v1beta\/models\/(?:(?:127\.0\.0\.1|localhost)(?::\d+)?\/models\/)?(agy-ext-[a-z0-9-]+):streamGenerateContent$/;
const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);

function reply(response, status, message) {
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  response.end(JSON.stringify({ error: { code: status, message } }));
}

function matchesToken(value, token) {
  const incoming = Buffer.from(typeof value === 'string' ? value : '');
  return incoming.length === token.length && timingSafeEqual(incoming, token);
}

// This endpoint only accepts Lab's local capability key; provider credentials are resolved
// by the existing native route and do not come from the caller's request headers.
function createCliHandler({ route, listConnections, token, appDataDir }) {
  const accessKey = Buffer.from(token);
  if (!accessKey.length) throw new Error('CLI access key is required');

  async function handle(request, response) {
    if (!LOOPBACK.has(request.socket.remoteAddress) || request.headers.authorization ||
        request.headers['proxy-authorization'] || !matchesToken(request.headers['x-goog-api-key'], accessKey)) {
      return reply(response, 401, 'CLI access denied');
    }

    const pathname = new URL(request.url, 'http://127.0.0.1').pathname;
    if (request.method === 'GET' && pathname === '/models') {
      const models = listConnections().flatMap(connection => variantsFor(connection).variants)
        .map(({ id, label, contextTokens }) => ({ id, label, contextTokens }));
      response.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
      response.end(JSON.stringify({ models }));
      return;
    }

    const match = request.method === 'POST' && STREAM_PATH.exec(pathname);
    if (!match || !listConnections().some(connection =>
      variantsFor(connection).variants.some(variant => variant.id === match[1]))) {
      return reply(response, 404, 'Unknown CLI model or request');
    }
    let body;
    try {
      body = await readBody(request);
    } catch {
      return reply(response, 413, 'Request body exceeds the proxy limit');
    }
    let generation;
    try {
      generation = JSON.parse(body);
    } catch {
      return reply(response, 400, 'Invalid JSON request');
    }
    if (!generation || typeof generation !== 'object' || Array.isArray(generation) ||
        !Array.isArray(generation.contents) ||
        generation.contents.some(content => !content || typeof content !== 'object' ||
          !Array.isArray(content.parts) || content.parts.some(part =>
            !part || typeof part !== 'object' || Array.isArray(part) ||
            (part.thoughtSignature !== undefined && typeof part.thoughtSignature !== 'string')))) {
      return reply(response, 400, 'Invalid Gemini request');
    }
    // Gemini's REST JSON uses base64 for byte fields, while the desktop host passes the
    // placeholder as text. The provider's own state remains in the native signature store.
    for (const content of generation.contents) {
      for (const part of content.parts) {
        if (!part.thoughtSignature) continue;
        const signature = Buffer.from(part.thoughtSignature, 'base64').toString('utf8');
        if (signature === PLACEHOLDER_SIGNATURE || signature.startsWith(CLI_SIGNATURE_PREFIX)) {
          part.thoughtSignature = signature;
        } else {
          delete part.thoughtSignature;
        }
      }
    }
    // Gemini REST has no session field; use the CLI's own session metadata for cache routing.
    const cacheSessionId = cliConversationId(generation.systemInstruction, appDataDir);
    delete generation.sessionId;
    await route.handle({ model: match[1], request: generation }, response, { geminiRest: true, cacheSessionId });
  }

  return function cliHandler(request, response) {
    return handle(request, response).catch(error => {
      if (response.headersSent) response.destroy(error);
      else reply(response, 500, 'Unable to process CLI request');
    });
  };
}

module.exports = { createCliHandler };
