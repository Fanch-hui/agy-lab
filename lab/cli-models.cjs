'use strict';

// Queries providers for their model lists and records the results in connections.json.
const { discoverModels } = require('./model-discovery.cjs');
const { CHATGPT, parseRows, readRows, writeRows } = require('./cli-config.cjs');

const USAGE = 'agy-lab discover <连接 ID | chatgpt> [--add <模型>...]';

// Connections that reach the same service with the same credential share one model list.
function sourceKey(row) {
  return row.authType === 'siwc' ? CHATGPT : `${row.baseUrl}\n${row.apiKeyEnv ?? ''}`;
}

function sourceFields(raw) {
  if (raw.auth === CHATGPT) return { auth: CHATGPT };
  return Object.fromEntries(['baseUrl', 'apiKeyEnv', 'wireApi'].filter(key => raw[key] !== undefined)
    .map(key => [key, raw[key]]));
}

function newId(model, taken) {
  const base = model.toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 12) || 'model';
  if (!taken.has(base)) return base;
  for (let index = 2; ; index++) {
    const id = base.slice(0, 12 - String(index).length) + index;
    if (!taken.has(id)) return id;
  }
}

// Desktop keeps a size the user set and replaces reported reasoning levels on every fetch.
function applyReport(raw, reported) {
  if (reported.reasoningEfforts?.length) raw.reasoningEfforts = reported.reasoningEfforts;
  else delete raw.reasoningEfforts;
  if (raw.contextTokens === undefined && reported.contextTokens) raw.contextTokens = reported.contextTokens;
}

function createModelCatalog(directory, connections) {
  async function fetchFor(row, signal) {
    const connection = await connections.getConnection(row.id, signal);
    return discoverModels(connection, signal);
  }

  async function discover(target, signal) {
    if (target === CHATGPT) {
      const apiKey = await connections.chatgptToken(signal);
      return discoverModels({ authType: 'siwc', apiKey }, signal);
    }
    const row = connections.listConnections().find(item => item.id === target);
    if (!row) throw new Error(`没有 ID 为 ${target} 的连接。` + USAGE);
    return fetchFor(row, signal);
  }

  async function add(target, models, signal) {
    const available = new Map((await discover(target, signal)).map(model => [model.id, model]));
    const missing = models.filter(model => !available.has(model));
    if (missing.length) throw new Error(`服务未提供这些模型：${missing.join(', ')}`);
    const values = readRows(directory);
    const template = target === CHATGPT ? { auth: CHATGPT } : sourceFields(values.find(raw => raw.id === target));
    const taken = new Set(values.map(raw => raw.id));
    const added = [];
    for (const model of new Set(models)) {
      const raw = { id: newId(model, taken), model, ...template };
      taken.add(raw.id);
      applyReport(raw, available.get(model));
      values.push(raw);
      added.push(raw.id);
    }
    writeRows(directory, values);
    return added;
  }

  // Updates every connection from one request per service; failures are reported per service.
  async function refresh(signal) {
    const values = readRows(directory);
    const rows = parseRows(values);
    const groups = new Map();
    for (const [index, row] of rows.entries()) {
      const key = sourceKey(row);
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(index);
    }
    const report = [];
    for (const indexes of groups.values()) {
      let models;
      try {
        models = new Map((await fetchFor(rows[indexes[0]], signal)).map(model => [model.id, model]));
      } catch (error) {
        report.push(`${indexes.map(index => rows[index].id).join(', ')}：${error.message}`);
        continue;
      }
      for (const index of indexes) {
        const reported = models.get(rows[index].model);
        if (reported) applyReport(values[index], reported);
        else report.push(`${rows[index].id}：服务未列出模型 ${rows[index].model}`);
      }
    }
    writeRows(directory, values);
    return report;
  }

  return { discover, add, refresh };
}

function describeModel({ id, reasoningEfforts, contextTokens }) {
  return [id, reasoningEfforts?.join('/') ?? '', contextTokens ? `${Math.round(contextTokens / 1000)}K` : '']
    .join('\t').trimEnd();
}

async function runDiscoverCommand(args, catalog, print = console.log) {
  const [target, flag, ...models] = args;
  if (!target || target.startsWith('-')) throw new Error(USAGE);
  if (flag === undefined) {
    for (const model of await catalog.discover(target)) print(describeModel(model));
    return;
  }
  if (flag !== '--add' || !models.length) throw new Error(USAGE);
  const added = await catalog.add(target, models);
  print(`已添加：${added.map(id => 'agy-ext-' + id).join(', ')}`);
}

module.exports = { createModelCatalog, runDiscoverCommand };
