'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { AICODE_SCOPE, configureClient } = require('../lab/google-oauth.cjs');
const { refreshStoredAccount } = require('../lab/google-renewal.cjs');
const { fixture, payload, encoded, legacy } = require('./helpers/google-accounts.cjs');

configureClient({ client_id: 'fixture' });
const email = 'saved@example.test';
const granted = { access_token: 'candidate', token_type: 'Bearer', expires_in: 3600, scope: AICODE_SCOPE };
const verified = { email, email_verified: true };

function setup(t, fetchImpl) {
  let now = Date.parse('2026-12-01T00:00:00Z');
  t.mock.method(Date, 'now', () => now);
  const state = fixture(t, { refresh: (token, options) => refreshStoredAccount(token, { ...options, fetchImpl }) });
  state.seedStore({ accounts: [legacy(email, 'original')] });
  return { ...state, advance: ms => { now += ms; } };
}

test('starts 15 minutes early, retries at 30s, 1m and 3m, then slows down', async t => {
  let attempts = 0;
  const { accounts, seedStore, advance } = setup(t, async () => {
    attempts++;
    return Response.json({}, { status: 503 });
  });
  const saved = payload(email, 'original');
  saved.token.expiry = new Date(Date.now() + 900_001).toISOString();
  seedStore({ accounts: [{ email, value: encoded(saved) }] });
  const deadlines = [];
  accounts.onRenewalChange(at => { if (at) deadlines.push(at); });
  await accounts.renewSavedAccounts();
  assert.equal(attempts, 0);
  advance(1);
  await accounts.renewSavedAccounts();
  for (const [index, delay] of [30_000, 60_000, 180_000, 900_000].entries()) {
    assert.equal(deadlines[index], Date.now() + delay);
    advance(delay - 1);
    await accounts.renewSavedAccounts();
    assert.equal(attempts, index + 1);
    advance(1);
    await accounts.renewSavedAccounts();
    assert.equal(attempts, index + 2);
  }
});

test('retries verification without exchanging twice, even after rotation', async t => {
  const calls = [];
  const { accounts, stored, slot, advance } = setup(t, async (url, opts) => {
    calls.push(url.split('/').pop());
    if (url.endsWith('/token')) return Response.json({ ...granted, refresh_token: 'rotated' });
    assert.equal(opts.headers.authorization, 'Bearer candidate');
    if (calls.length === 2) throw new Error('offline');
    return Response.json(verified);
  });
  await accounts.renewSavedAccounts();
  assert.match((await accounts.list()).accounts[0].refreshError, /核实账号信息/);
  assert.equal(stored().accounts[0].pendingRefreshToken, 'rotated');
  assert.doesNotMatch(JSON.stringify(stored()), /candidate/);
  assert.equal(slot.writes, 0);
  advance(30_000);
  await accounts.renewSavedAccounts();
  assert.deepEqual(calls, ['token', 'userinfo', 'userinfo']);
  assert.equal((await accounts.list()).accounts[0].refreshError, undefined);
  assert.equal(stored().accounts[0].pendingRefreshToken, undefined);
  await accounts.switchTo(email);
  const installed = JSON.parse(slot.payloadOf(slot.value));
  assert.equal(installed.id_token_email, email);
  assert.equal(installed.token.access_token, 'candidate');
  assert.equal(installed.token.refresh_token, 'rotated');
  assert.equal(Date.parse(installed.token.expiry), Date.now() + 3570000);
});

test('does not reuse an expired or superseded candidate', async t => {
  for (const scenario of ['expire', 'replace', 'remove']) {
    await t.test(scenario, async t => {
      const tokens = [];
      const { accounts, advance } = setup(t, async (url, opts) => {
        if (!url.endsWith('/token')) throw new Error('offline');
        tokens.push(opts.body.get('refresh_token'));
        return Response.json(granted);
      });
      await accounts.renewSavedAccounts();
      if (scenario === 'expire') advance(3600000);
      else {
        if (scenario === 'remove') await accounts.remove(email);
        const replacement = payload(email, scenario === 'remove' ? 'original' : 'new');
        replacement.token.expiry = new Date(Date.now() - 1).toISOString();
        await accounts.restore(replacement);
      }
      await accounts.renewSavedAccounts();
      assert.deepEqual(tokens, ['original', scenario === 'replace' ? 'new' : 'original']);
    });
  }
});

test('missing scope pauses background renewal and identifies the permission', async t => {
  let attempts = 0;
  const { accounts, advance } = setup(t, async () => {
    attempts++;
    return Response.json({ ...granted, scope: 'email' });
  });
  await accounts.renewSavedAccounts();
  assert.match((await accounts.list()).accounts[0].refreshError, /aicode.*重新授权/);
  advance(3600000);
  await accounts.renewSavedAccounts();
  assert.equal(attempts, 1);
});
