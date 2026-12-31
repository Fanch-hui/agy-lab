'use strict';

// Remote IM channel manager for Master Bot: encrypted config storage, fail-closed whitelist
// and rate-limit gateway, audit log, Telegram/Feishu adapter lifecycle, and proactive alerts.
// Pure Node module: no Electron or CLI imports.
const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const { createTelegramAdapter } = require('./bot-channel-telegram.cjs');
const { createFeishuAdapter } = require('./bot-channel-feishu.cjs');

const CONFIG_FILE = 'bot-channels.json';
const AUDIT_FILE = 'bot-remote-audit.jsonl';
const MAX_AUDIT_LINES = 500;
const MAX_AUDIT_BYTES = 256 * 1024;
const RATE_WINDOW_MS = 60_000;
const RATE_MAX_MESSAGES = 20;

function cleanList(value) {
  if (!Array.isArray(value)) return [];
  return [...new Set(value.map(v => String(v || '').trim()).filter(Boolean))];
}

function writeEncryptedAtomic(file, encryption, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const encrypted = Buffer.from(encryption.encrypt(JSON.stringify(data))).toString('base64');
  const temp = `${file}.${crypto.randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temp, JSON.stringify({ version: 1, encrypted }) + '\n', { flag: 'wx', mode: 0o600 });
    fs.renameSync(temp, file);
  } finally {
    fs.rmSync(temp, { force: true });
  }
}

function readEncrypted(file, encryption) {
  try {
    const envelope = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (envelope?.version !== 1 || typeof envelope.encrypted !== 'string') throw new Error();
    return JSON.parse(encryption.decrypt(Buffer.from(envelope.encrypted, 'base64')));
  } catch (error) {
    if (error.code === 'ENOENT') return {};
    throw new Error('无法读取远程 Bot 通道配置。', { cause: error });
  }
}

function formatEventNotice(event) {
  const labels = { task_review: '待验收', task_stalled: '长时间无进展', task_failed: '执行失败',
    task_waiting: '等待审批或输入', task_uncertain: '请核对派发结果', task_queued: '等待调度' };
  if (labels[event.type]) return labels[event.type] + ' · ' + event.title;
  if (event.type === 'task_cancelled') return '任务已取消 · ' + (event.title || event.conversationId);
  if (event.type === 'task_ended') return '执行结束，待验收 · ' + (event.title || event.conversationId);
  if (event.type === 'task_completed') {
    return `✅ 任务完成 [${event.cloneName || event.cloneId}] ${event.title || event.conversationId}`;
  }
  if (event.type === 'quota_alert') {
    return `⚠️ 账号额度提醒：${event.email} 剩余约 ${event.remainingPercent}%（${event.cloneLabel || event.cloneId}）`;
  }
  return '';
}

function createBotChannelManager({
  masterDir,
  encryption,
  botEngine,
  fetchFn = globalThis.fetch,
  connectWsFn,
  createTelegram = createTelegramAdapter,
  createFeishu = createFeishuAdapter,
  now = () => Date.now(),
} = {}) {
  if (!encryption || typeof encryption.encrypt !== 'function' || typeof encryption.decrypt !== 'function') {
    throw new Error('缺少加密存储适配器，无法初始化远程通道。');
  }
  const configFile = path.join(masterDir, CONFIG_FILE);
  const auditFile = path.join(masterDir, AUDIT_FILE);
  const events = new EventEmitter();
  const adapters = { telegram: null, feishu: null };
  const status = {
    telegram: { connected: false, lastError: null },
    feishu: { connected: false, lastError: null },
  };
  const rateBuckets = new Map();
  const inflight = new Set();
  const threadQueues = new Map();
  let disposed = false;

  function defaultConfigs() {
    return {
      telegram: { enabled: false, token: '', allowedSenders: [], notifyChatIds: [], instanceId: '' },
      feishu: {
        enabled: false, mode: 'webhook', webhookUrl: '', secret: '',
        appId: '', appSecret: '', verificationToken: '', listenPort: 0,
        allowedSenders: [], notifyChatIds: [], instanceId: '',
      },
    };
  }

  function loadConfigs() {
    const base = defaultConfigs();
    const saved = readEncrypted(configFile, encryption);
    const merged = {
      telegram: { ...base.telegram, ...(saved.telegram || {}) },
      feishu: { ...base.feishu, ...(saved.feishu || {}) },
    };
    let generated = false;
    for (const channel of ['telegram', 'feishu']) {
      if (typeof merged[channel].instanceId !== 'string' || !merged[channel].instanceId) {
        merged[channel].instanceId = crypto.randomUUID();
        generated = true;
      }
      if (!Array.isArray(merged[channel].allowedSenders)) merged[channel].allowedSenders = [];
      if (!Array.isArray(merged[channel].notifyChatIds)) merged[channel].notifyChatIds = [];
    }
    if (generated) {
      try { writeEncryptedAtomic(configFile, encryption, merged); } catch { /* retry on next save */ }
    }
    return merged;
  }

  let configs = loadConfigs();

  function accountKeyFor(channel, cfg = configs[channel]) {
    return `bot-${crypto.createHash('sha256').update(`${channel}:${cfg?.instanceId || ''}`).digest('hex').slice(0, 16)}`;
  }

  function cancelInflight(channel, nextCfg, identityChanged) {
    for (const job of [...inflight]) {
      if (job.channel !== channel) continue;
      const stillAllowed = Boolean(nextCfg?.enabled) && !identityChanged
        && Array.isArray(nextCfg?.allowedSenders) && nextCfg.allowedSenders.includes(job.senderId);
      if (!stillAllowed) {
        job.cancelled = true;
        try { job.controller.abort(); } catch { /* ignore */ }
      }
    }
  }

  function saveConfigs() {
    writeEncryptedAtomic(configFile, encryption, configs);
  }

  function appendAudit(channel, senderId, decision, reason = '') {
    const entry = { timestamp: new Date(now()).toISOString(), channel, senderId: String(senderId || ''), decision, ...(reason ? { reason } : {}) };
    const line = JSON.stringify(entry) + '\n';
    try {
      fs.mkdirSync(path.dirname(auditFile), { recursive: true, mode: 0o700 });
      let existing = '';
      try { existing = fs.readFileSync(auditFile, 'utf8'); } catch { /* new */ }
      const lines = (existing + line).split('\n').filter(Boolean);
      let trimmed = lines.slice(-MAX_AUDIT_LINES);
      while (trimmed.length > 1 && Buffer.byteLength(trimmed.join('\n') + '\n') > MAX_AUDIT_BYTES) {
        trimmed = trimmed.slice(1);
      }
      const temp = `${auditFile}.${crypto.randomUUID()}.tmp`;
      fs.writeFileSync(temp, trimmed.join('\n') + '\n', { flag: 'wx', mode: 0o600 });
      fs.renameSync(temp, auditFile);
    } catch { /* audit failure non-fatal */ }
  }

  function readAuditLog(limit = 50) {
    try {
      const lines = fs.readFileSync(auditFile, 'utf8').split('\n').filter(Boolean);
      return lines.slice(-Math.max(1, limit)).map(line => {
        try { return JSON.parse(line); } catch { return null; }
      }).filter(Boolean);
    } catch { return []; }
  }

  function emitChange() {
    events.emit('change');
  }

  function getState() {
    const tg = configs.telegram;
    const fsCfg = configs.feishu;
    return {
      telegram: {
        enabled: tg.enabled,
        hasToken: Boolean(tg.token),
        allowedSenders: tg.allowedSenders.slice(),
        notifyChatIds: tg.notifyChatIds.slice(),
        connected: status.telegram.connected,
        lastError: status.telegram.lastError,
        accountKey: accountKeyFor('telegram', tg),
      },
      feishu: {
        enabled: fsCfg.enabled,
        mode: fsCfg.mode,
        hasWebhookUrl: Boolean(fsCfg.webhookUrl),
        hasSecret: Boolean(fsCfg.secret),
        hasAppId: Boolean(fsCfg.appId),
        hasAppSecret: Boolean(fsCfg.appSecret),
        hasVerificationToken: Boolean(fsCfg.verificationToken),
        listenPort: fsCfg.listenPort || 0,
        allowedSenders: fsCfg.allowedSenders.slice(),
        notifyChatIds: fsCfg.notifyChatIds.slice(),
        connected: status.feishu.connected,
        lastError: status.feishu.lastError,
        accountKey: accountKeyFor('feishu', fsCfg),
      },
    };
  }

  async function handleInbound(channel, { senderId, chatId, text, topicId = '' } = {}) {
    const cfg = configs[channel];
    if (!cfg) return { ok: false, error: '未知通道' };
    const sender = String(senderId || '');
    if (!cfg.enabled) {
      appendAudit(channel, sender, 'denied', 'channel_disabled');
      return { ok: false, denied: true };
    }
    if (!cfg.allowedSenders.length || !cfg.allowedSenders.includes(sender)) {
      appendAudit(channel, sender, 'denied', 'sender_not_allowlisted');
      return { ok: false, denied: true };
    }
    const bucketKey = `${channel}:${sender}`;
    const stamp = now();
    const recent = (rateBuckets.get(bucketKey) || []).filter(ts => stamp - ts < RATE_WINDOW_MS);
    if (recent.length >= RATE_MAX_MESSAGES) {
      appendAudit(channel, sender, 'rate_limited', 'rate_limit_exceeded');
      return { ok: false, rateLimited: true };
    }
    recent.push(stamp);
    rateBuckets.set(bucketKey, recent);
    appendAudit(channel, sender, 'allowed');
    const chat = String(chatId || '');
    const topic = String(topicId || '');
    const accountKey = accountKeyFor(channel, cfg);
    const threadKey = JSON.stringify([channel, accountKey, sender, chat, topic]);
    const previous = threadQueues.get(threadKey) || Promise.resolve();
    const run = previous.catch(() => {}).then(async () => {
      const snapshotCfg = configs[channel];
      if (!snapshotCfg || !snapshotCfg.enabled || !snapshotCfg.allowedSenders.includes(sender)
        || accountKeyFor(channel, snapshotCfg) !== accountKey) {
        appendAudit(channel, sender, 'dropped', 'stale_channel_identity');
        return { ok: false, dropped: true };
      }
      const controller = new AbortController();
      const job = { channel, senderId: sender, accountKey, controller, cancelled: false };
      inflight.add(job);
      const adapter = adapters[channel];
      try {
        const result = await botEngine.sendMessage({
          text, channel, senderId: sender, chatId, accountId: accountKey, topicId: topic,
          signal: controller.signal,
        });
        const current = configs[channel];
        const adapterCurrent = adapters[channel];
        const stillValid = !job.cancelled && !disposed && current && current.enabled
          && current.allowedSenders.includes(sender) && accountKeyFor(channel, current) === accountKey
          && (!adapter || adapterCurrent === adapter);
        if (!stillValid) {
          appendAudit(channel, sender, 'dropped', job.cancelled ? 'request_cancelled' : 'revoked_before_send');
          return { ok: false, dropped: true };
        }
        if (adapter && chat) await adapter.send({ chatId: chat, text: result.reply }).catch(() => {});
        return { ok: true, reply: result.reply };
      } catch (error) {
        if (job.cancelled || controller.signal.aborted) {
          appendAudit(channel, sender, 'dropped', 'request_cancelled');
          return { ok: false, dropped: true, aborted: true };
        }
        throw error;
      } finally {
        inflight.delete(job);
      }
    });
    threadQueues.set(threadKey, run);
    try { return await run; }
    finally { if (threadQueues.get(threadKey) === run) threadQueues.delete(threadKey); }
  }

  function buildAdapter(channel) {
    const onStatus = update => {
      status[channel] = { connected: Boolean(update.connected), lastError: update.lastError || null };
      emitChange();
    };
    const onMessage = msg => handleInbound(channel, msg);
    if (channel === 'telegram') {
      const cfg = configs.telegram;
      if (!cfg.token) throw new Error('请先填写 Telegram Bot Token。');
      return createTelegram({ token: cfg.token, fetchFn, onMessage, onStatus });
    }
    if (channel === 'feishu') {
      const cfg = configs.feishu;
      if (cfg.mode === 'webhook' && !cfg.webhookUrl) throw new Error('请先填写飞书 Webhook 地址。');
      if ((cfg.mode === 'ws' || cfg.mode === 'open-app') && (!cfg.appId || !cfg.appSecret)) {
        throw new Error('请先填写飞书 App ID 和 App Secret。');
      }
      if (!['webhook', 'ws', 'open-app'].includes(cfg.mode)) throw new Error('不支持的飞书模式。');
      return createFeishu({
        mode: cfg.mode, webhookUrl: cfg.webhookUrl, secret: cfg.secret,
        appId: cfg.appId, appSecret: cfg.appSecret, verificationToken: cfg.verificationToken,
        listenPort: cfg.listenPort || 0, fetchFn, connectWsFn, onMessage, onStatus, now,
      });
    }
    throw new Error('不支持的通道类型。');
  }

  function cancelAllInflight() {
    for (const job of inflight) {
      job.cancelled = true;
      try { job.controller.abort(); } catch { /* ignore */ }
    }
  }

  async function stopAdapter(channel) {
    const adapter = adapters[channel];
    if (!adapter) return;
    adapters[channel] = null;
    try { await adapter.stop?.(); } catch { /* ignore */ }
    status[channel] = { connected: false, lastError: status[channel].lastError };
  }

  async function startAdapter(channel) {
    await stopAdapter(channel);
    const adapter = buildAdapter(channel);
    adapters[channel] = adapter;
    const isWs = channel === 'feishu' && configs.feishu.mode === 'ws';
    if (isWs) status[channel] = { connected: false, lastError: null };
    try {
      await adapter.start?.();
      if (!isWs) status[channel] = { connected: true, lastError: null };
    } catch (error) {
      status[channel] = { connected: false, lastError: error.message };
      emitChange();
      throw error;
    }
    emitChange();
    return adapter;
  }

  async function saveChannel(channel, patch = {}) {
    if (channel !== 'telegram' && channel !== 'feishu') throw new Error('不支持的通道类型。');
    const prev = configs[channel];
    const next = { ...prev };
    if (Object.hasOwn(patch, 'enabled')) next.enabled = Boolean(patch.enabled);
    if (Object.hasOwn(patch, 'allowedSenders')) next.allowedSenders = cleanList(patch.allowedSenders);
    if (Object.hasOwn(patch, 'notifyChatIds')) next.notifyChatIds = cleanList(patch.notifyChatIds);
    for (const key of ['token', 'mode', 'webhookUrl', 'secret', 'appId', 'appSecret', 'verificationToken']) {
      if (Object.hasOwn(patch, key) && typeof patch[key] === 'string' && patch[key].trim()) {
        next[key] = patch[key].trim();
      }
    }
    if (Object.hasOwn(patch, 'listenPort')) {
      const port = Number(patch.listenPort);
      if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('无效的监听端口。');
      next.listenPort = port;
    }
    if (channel === 'feishu' && !['webhook', 'ws', 'open-app'].includes(next.mode)) {
      throw new Error('飞书模式仅支持 webhook、ws 或 open-app。');
    }
    const identityFields = channel === 'telegram' ? ['token'] : ['mode', 'webhookUrl', 'secret', 'appId', 'appSecret', 'verificationToken'];
    const identityChanged = identityFields.some(key => prev[key] !== next[key]);
    if (identityChanged) next.instanceId = crypto.randomUUID();
    configs = { ...configs, [channel]: next };
    cancelInflight(channel, next, identityChanged);
    saveConfigs();
    if (next.enabled) await startAdapter(channel);
    else await stopAdapter(channel);
    emitChange();
    return getState();
  }

  async function toggleChannel(channel, enabled) {
    return saveChannel(channel, { enabled: Boolean(enabled) });
  }

  async function testChannel(channel) {
    if (channel !== 'telegram' && channel !== 'feishu') throw new Error('不支持的通道类型。');
    const active = adapters[channel];
    const adapter = active || buildAdapter(channel);
    return adapter.test();
  }

  const offBotEvent = botEngine?.onEvent?.(event => {
    if (botEngine.getState?.().config?.autoNotifyEvents === false) return;
    const text = formatEventNotice(event);
    if (!text) return;
    for (const channel of ['telegram', 'feishu']) {
      const cfg = configs[channel];
      const adapter = adapters[channel];
      if (!cfg.enabled || !adapter) continue;
      if (channel === 'feishu' && cfg.mode === 'webhook') {
        void adapter.send({ text }).catch(() => {});
        continue;
      }
      for (const chatId of (cfg.notifyChatIds || [])) {
        void adapter.send({ chatId, text }).catch(() => {});
      }
    }
  }) || null;

  async function startEnabledChannels() {
    for (const channel of ['telegram', 'feishu']) {
      if (!configs[channel].enabled) continue;
      try { await startAdapter(channel); } catch { /* recorded in status */ }
    }
  }

  async function stopAllAdapters() {
    cancelAllInflight();
    await stopAdapter('telegram');
    await stopAdapter('feishu');
    emitChange();
  }

  async function dispose() {
    if (disposed) return;
    disposed = true;
    cancelAllInflight();
    offBotEvent?.();
    await stopAdapter('telegram');
    await stopAdapter('feishu');
    events.removeAllListeners();
  }

  return {
    getState,
    saveChannel,
    toggleChannel,
    testChannel,
    handleInbound,
    readAuditLog,
    startEnabledChannels,
    stopAll: stopAllAdapters,
    onChange: listener => {
      events.on('change', listener);
      return () => events.off('change', listener);
    },
    getAdapter: channel => adapters[channel] || null,
    dispose,
  };
}

module.exports = { createBotChannelManager, formatEventNotice };
