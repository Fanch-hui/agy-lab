'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createBotChannelManager } = require('../lab/bot-channels.cjs');

function makeEncryption() {
  const key = crypto.randomBytes(32);
  return {
    isAvailable: () => true,
    encrypt(text) {
      const iv = crypto.randomBytes(12);
      const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
      const out = Buffer.concat([cipher.update(text), cipher.final()]);
      return Buffer.concat([iv, cipher.getAuthTag(), out]);
    },
    decrypt(buf) {
      const decipher = crypto.createDecipheriv('aes-256-gcm', key, buf.subarray(0, 12));
      decipher.setAuthTag(buf.subarray(12, 28));
      return Buffer.concat([decipher.update(buf.subarray(28)), decipher.final()]).toString('utf8');
    },
  };
}

test('remote channels isolate account identity/topic, serialize threads, and drop revoked late replies', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-bot-ch-iso-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const engineCalls = [];
  const pending = [];
  const sent = [];
  let hold = false;
  const botEngine = {
    onEvent() { return () => {}; },
    sendMessage(args) {
      engineCalls.push(args);
      if (!hold) return Promise.resolve({ reply: `reply:${args.text}` });
      return new Promise((resolve, reject) => {
        const entry = { args, resolve, reject };
        pending.push(entry);
        args.signal?.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })), { once: true });
      });
    },
  };
  const adapters = [];
  const manager = createBotChannelManager({
    masterDir: dir, encryption: makeEncryption(), botEngine,
    createTelegram: () => {
      const adapter = {
        started: false, stopped: false,
        start() { this.started = true; }, stop() { this.stopped = true; },
        async send(msg) { sent.push(msg); }, async test() { return { ok: true }; },
      };
      adapters.push(adapter);
      return adapter;
    },
  });
  t.after(() => manager.dispose());

  await manager.saveChannel('telegram', { token: 'token-a', allowedSenders: ['u1'], enabled: true });
  const stateA = manager.getState().telegram;
  assert.match(stateA.accountKey, /^bot-[0-9a-f]{16}$/);
  assert.equal(JSON.stringify(stateA).includes('token-a'), false);
  await manager.handleInbound('telegram', { senderId: 'u1', chatId: 'chat1', topicId: 'topic-a', text: 'hello' });
  assert.equal(engineCalls[0].accountId, stateA.accountKey);
  assert.equal(engineCalls[0].topicId, 'topic-a');
  assert.equal(engineCalls[0].channel, 'telegram');

  // Different topic in the same chat is a different thread.
  await manager.handleInbound('telegram', { senderId: 'u1', chatId: 'chat1', topicId: 'topic-b', text: 'other topic' });
  assert.equal(engineCalls[1].topicId, 'topic-b');
  assert.equal(engineCalls[1].accountId, stateA.accountKey);

  // Changing the bot credential rotates the account identity so old thread history cannot be reused.
  await manager.saveChannel('telegram', { token: 'token-b' });
  const stateB = manager.getState().telegram;
  assert.notEqual(stateB.accountKey, stateA.accountKey);
  await manager.handleInbound('telegram', { senderId: 'u1', chatId: 'chat1', text: 'new account' });
  assert.equal(engineCalls[2].accountId, stateB.accountKey);
  assert.equal(engineCalls[2].text, 'new account');

  // Same thread serializes: the second inbound starts only after the first resolves.
  hold = true;
  const first = manager.handleInbound('telegram', { senderId: 'u1', chatId: 'chat1', topicId: 'serial', text: 'first' });
  await new Promise(setImmediate);
  const second = manager.handleInbound('telegram', { senderId: 'u1', chatId: 'chat1', topicId: 'serial', text: 'second' });
  await new Promise(setImmediate);
  assert.equal(pending.length, 1, 'second message in the same thread must wait');
  pending[0].resolve({ reply: 'first reply' });
  await first;
  await new Promise(setImmediate);
  assert.equal(pending.length, 2);
  pending[1].resolve({ reply: 'second reply' });
  await second;
  assert.deepEqual(sent.map(item => item.text), ['reply:hello', 'reply:other topic', 'reply:new account', 'first reply', 'second reply']);

  // Revoking the whitelist while a request is generating aborts it and drops the late outbound reply.
  hold = true;
  pending.length = 0;
  sent.length = 0;
  const beforeCalls = engineCalls.length;
  const revoked = manager.handleInbound('telegram', { senderId: 'u1', chatId: 'chat2', topicId: 'revoke', text: 'late' });
  await new Promise(setImmediate);
  assert.equal(pending.length, 1);
  await manager.saveChannel('telegram', { allowedSenders: [] });
  const outcome = await revoked;
  assert.equal(outcome.ok, false);
  assert.equal(outcome.dropped, true);
  assert.equal(pending[0].args.signal.aborted, true);
  assert.equal(sent.length, 0, 'revoked request must not send externally');
  assert.equal(engineCalls.length, beforeCalls + 1);
  const audit = manager.readAuditLog(20);
  assert.ok(audit.some(entry => entry.decision === 'dropped'));
});
