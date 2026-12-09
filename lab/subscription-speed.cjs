'use strict';

// Standard omits service_tier. Ultra Fast is subscription-only.
const SUBSCRIPTION_SPEEDS = [
  { id: 'fast', field: 'fastMode', label: 'Fast', requestTier: 'priority' },
  { id: 'ultrafast', field: 'ultraFastMode', label: 'Ultra Fast', requestTier: 'ultrafast' },
];

function subscriptionSpeed(id) {
  return SUBSCRIPTION_SPEEDS.find(speed => speed.id === id);
}

const GPT_MODEL_PATTERN = /(?:^|\/)(?:gpt(?:[-.\s_\d]|$)|o[1-9](?:[-.\s_]|$)|chatgpt|codex(?:[-.\s_\d]|$))/i;
const OPENAI_ORIGIN = 'https://api.openai.com';
const RESPONSE_SERVICE_TIERS = new Set(['auto', 'default', 'flex', 'scale', 'fast', 'priority', 'ultrafast']);
const API_SPEEDS = SUBSCRIPTION_SPEEDS.slice(0, 1);

function isGptSpeedConnection(connection) {
  if (connection?.authType === 'siwc' || GPT_MODEL_PATTERN.test(String(connection?.model || '').trim())) return true;
  if (!connection?.baseUrl) return false;
  try { return new URL(connection.baseUrl).origin === OPENAI_ORIGIN; }
  catch { return false; }
}

function speedsFor(connection) {
  if (connection?.authType === 'siwc') return SUBSCRIPTION_SPEEDS;
  return isGptSpeedConnection(connection) ? API_SPEEDS : [];
}

function supportsSpeed(connection, selectionOrField) {
  return speedsFor(connection).some(speed => speed.id === selectionOrField || speed.field === selectionOrField);
}

function requestServiceTier(connection, selection) {
  if (!selection || !supportsSpeed(connection, selection)) return undefined;
  return subscriptionSpeed(selection)?.requestTier;
}

module.exports = { SUBSCRIPTION_SPEEDS, RESPONSE_SERVICE_TIERS, subscriptionSpeed, speedsFor, supportsSpeed, requestServiceTier };
