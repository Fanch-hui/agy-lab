'use strict';

// Recipient identity, stable Bot cache keys, and one-time authorization challenges.
const crypto = require('node:crypto');

const RECIPIENT_CHOICES = new Set(['once', 'session', 'cancel']);
const CHALLENGE_TTL_MS = 2 * 60 * 1000;

function digest(...parts) {
  return crypto.createHash('sha256').update(parts.map(value => String(value ?? '')).join('\u0000')).digest('hex').slice(0, 24);
}

function recipientHashOf(connection) {
  return digest(
    'bot-recipient', connection?.id || connection?.connectionId || '', connection?.authType || 'api',
    connection?.siwcAccountId || '', connection?.baseUrl || '', connection?.wireApi || '',
  );
}

function cacheFor(connection, recipientHash, scopeKey, isolated) {
  if (isolated) return undefined;
  const modelKey = digest('bot-cache-model', recipientHash, connection?.model || '', connection?.wireApi || '', connection?.authType || 'api');
  return {
    session: `agy-bot-${digest('bot-cache-session', modelKey, scopeKey)}`,
    key: `agy-bot-${digest('bot-cache-key', modelKey, scopeKey)}`,
  };
}

function dataVersionOf(sessionId, session, priorMessages, memoryEntries, extra = []) {
  const last = priorMessages[priorMessages.length - 1];
  return digest(
    'bot-data', sessionId, session?.generation || 0, session?.revision || 0,
    priorMessages.length, last?.messageId || '', memoryEntries.map(entry => `${entry.id}:${entry.version}`).join(','),
    ...extra,
  );
}

function createRecipientChallenges({ ttlMs = CHALLENGE_TTL_MS, max = 64, now = () => Date.now() } = {}) {
  const challenges = new Map();

  function prune() {
    const stamp = now();
    for (const [token, item] of challenges) if (item.expiresAt <= stamp) challenges.delete(token);
    while (challenges.size >= max) challenges.delete(challenges.keys().next().value);
  }

  function issue(binding) {
    prune();
    const token = `rc-${crypto.randomUUID()}`;
    challenges.set(token, { ...binding, expiresAt: now() + ttlMs });
    return token;
  }

  function consume(token, binding, choice) {
    if (typeof token !== 'string' || !token || !RECIPIENT_CHOICES.has(choice)) return false;
    prune();
    const saved = challenges.get(token);
    if (!saved) return false;
    const matches = saved.recipientHash === binding.recipientHash
      && saved.windowKey === binding.windowKey && saved.sessionId === binding.sessionId
      && saved.requestId === binding.requestId && saved.questionHash === binding.questionHash
      && saved.dataVersion === binding.dataVersion && saved.generation === binding.generation
      && (saved.referencesVersion || '') === (binding.referencesVersion || '');
    if (!matches) return false;
    challenges.delete(token);
    return true;
  }

  function deleteForWindow(windowKey) {
    for (const [token, item] of [...challenges]) if (item.windowKey === windowKey) challenges.delete(token);
  }

  return { issue, consume, deleteForWindow };
}

function decideRecipientAccess({
  hasOldData = false, alreadyGranted = false, recipientChallenge = null, recipientChoice = null,
  challenges, binding,
} = {}) {
  const supplied = (recipientChallenge !== null && recipientChallenge !== undefined)
    || (recipientChoice !== null && recipientChoice !== undefined);
  const choice = RECIPIENT_CHOICES.has(recipientChoice) ? recipientChoice : null;
  if (supplied) {
    if (challenges.consume(recipientChallenge, binding, choice)) {
      if (choice === 'cancel') return { action: 'cancel' };
      return {
        action: 'proceed',
        isolated: choice === 'once',
        implicitGrant: choice === 'session',
        consumed: true,
      };
    }
    return { action: 'authorize', challenge: challenges.issue(binding), invalid: true };
  }
  if (!hasOldData) return { action: 'proceed', isolated: false, implicitGrant: true, consumed: false };
  if (!alreadyGranted) return { action: 'authorize', challenge: challenges.issue(binding) };
  return { action: 'proceed', isolated: false, implicitGrant: false, consumed: false };
}

module.exports = {
  RECIPIENT_CHOICES, CHALLENGE_TTL_MS, digest, recipientHashOf, cacheFor,
  dataVersionOf, createRecipientChallenges, decideRecipientAccess,
};
