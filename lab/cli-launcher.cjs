#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { spawn } = require('node:child_process');

const START_LAB = '请先打开支持 CLI 的 Antigravity Lab 桌面版。首次安装命令后，需要重新打开一次桌面版。';
const MODEL_HINT = '运行 agy-lab models 查看可用模型，再用 agy-lab --model <ID> 选择。';
const ROLE_LIMIT = 'agy 1.5.16 的原生 Orchestrator 暂不支持 Lab 的第三方模型角色。';
const VALUE_FLAGS = new Set(['add-dir', 'agent', 'conversation', 'r', 'resume', 'effort', 'i', 'input-format',
  'json-schema', 'log-file', 'mode', 'model', 'new-project', 'output-format', 'p', 'print', 'print-timeout',
  'project', 'prompt', 'prompt-interactive']);

function sessionOptions(args) {
  let model;
  let print = false;
  const forwarded = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--') {
      forwarded.push(...args.slice(i));
      break;
    }
    forwarded.push(arg);
    const flag = /^--?([^=]+)(?:=([\s\S]*))?$/.exec(arg);
    if (!flag) continue;
    const [, name, inline] = flag;
    if (['settings', 'gemini_dir', 'app_data_dir', 'remote-agent', 'remote-control'].includes(name)) {
      throw new Error('agy-lab 管理本机专用配置，不能指定 ' + arg.split('=')[0] + '。');
    }
    if (!VALUE_FLAGS.has(name)) continue;
    const value = inline ?? args[++i];
    if (name === 'model') {
      if (!value || model !== undefined) throw new Error(MODEL_HINT);
      model = value;
      forwarded.pop();
    } else if (inline === undefined && value !== undefined) {
      forwarded.push(value);
    }
    if (['p', 'print', 'prompt', 'input-format'].includes(name)) print = true;
  }
  return { model, print, forwarded };
}

function selectModel(models, requested, profile, headless) {
  const file = path.join(profile, 'settings.json');
  let choice = requested;
  if (!choice && fs.existsSync(file)) choice = JSON.parse(fs.readFileSync(file, 'utf8')).model;
  if (choice) {
    const matches = models.filter(([id, item]) => id === choice || item.label === choice);
    if (matches.length === 1) return matches[0][0];
    if (/orchestrator/i.test(choice)) throw new Error(ROLE_LIMIT);
    throw new Error('模型不可用或名称不唯一。' + MODEL_HINT);
  }
  if (models.length === 1) return models[0][0];
  if (headless) throw new Error(MODEL_HINT);
  const [id, { label }] = models[0];
  process.stderr.write(`当前模型：${label}。在官方终端中输入 /model 可切换 Lab 模型。\n`);
  return id;
}

function openSession({ port, key }) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1', port, path: '/session', method: 'POST',
      headers: { 'x-agy-lab-launcher': key }, agent: false,
    }, res => {
      if (res.statusCode !== 200) {
        res.resume();
        reject(new Error(res.statusCode === 503 ? '无法读取桌面 Lab 的模型连接。请检查桌面连接设置。' : START_LAB));
        return;
      }
      let line = '';
      const onData = chunk => {
        line += chunk;
        const end = line.indexOf('\n');
        if (end === -1) return;
        req.setTimeout(0);
        res.off('data', onData);
        try {
          const { key: sessionKey } = JSON.parse(line.slice(0, end));
          resolve({ key: sessionKey, port, lease: res });
        } catch (error) {
          res.destroy();
          reject(error);
        }
      };
      res.setEncoding('utf8');
      res.on('data', onData);
      res.on('error', reject);
      res.once('close', () => reject(new Error(START_LAB)));
    });
    req.setTimeout(5000, () => req.destroy(new Error(START_LAB)));
    req.on('error', () => reject(new Error(START_LAB)));
    req.end();
  });
}

async function modelSettings(session) {
  const reply = await fetch(`http://127.0.0.1:${session.port}/models`, {
    headers: { 'x-goog-api-key': session.key }, redirect: 'error', signal: AbortSignal.timeout(5000),
  });
  if (!reply.ok) throw new Error(`无法获取 Lab 模型列表（HTTP ${reply.status}）。`);
  const { models } = await reply.json();
  const customModels = Object.create(null);
  for (const { id, label, contextTokens } of models) {
    customModels[id] = {
      modelName: `gemini-api://127.0.0.1:${session.port}/models/${id}`, label, maxTokens: contextTokens,
    };
  }
  return { modelProvider: 'gemini', customModelsConfig: { customModels } };
}

function launch(binary, args, env, lease) {
  return new Promise((resolve, reject) => {
    const child = spawn(binary, args, { stdio: 'inherit', env });
    const disconnected = () => {
      process.stderr.write('Antigravity Lab 已退出，本次终端连接已结束。\n');
      child.kill();
    };
    // The child shares the terminal foreground group and gets interactive Ctrl+C itself.
    const interrupt = () => {};
    const terminate = () => child.kill('SIGTERM');
    process.on('SIGINT', interrupt);
    process.on('SIGTERM', terminate);
    lease?.once('close', disconnected);
    if (lease?.destroyed) disconnected();
    child.once('error', reject);
    child.once('close', (code, signal) => {
      process.off('SIGINT', interrupt);
      process.off('SIGTERM', terminate);
      lease?.off('close', disconnected);
      resolve(code ?? (signal === 'SIGINT' ? 130 : 1));
    });
  });
}

async function main(args, directory = __dirname) {
  const binary = path.join(directory, 'bin', process.platform === 'win32' ? 'agy.exe' : 'agy');
  const root = path.join(directory, 'gemini');
  const profile = ['--gemini_dir', root, '--app_data_dir', 'agy-lab-cli'];
  const env = { ...process.env, AGY_CLI_DISABLE_AUTO_UPDATE: 'true' };
  if (args.length === 1 && ['--version', '--help', '-h'].includes(args[0])) {
    return launch(binary, [...profile, ...args], env);
  }
  if (['update', 'install', 'remote-control'].includes(args[0])) {
    throw new Error('agy-lab 管理本机专用配置。更新 CLI 请使用独立安装脚本。');
  }
  const options = sessionOptions(args);
  const file = path.join(directory, 'bridge.json');
  if (!fs.existsSync(file)) throw new Error(START_LAB);
  const session = await openSession(JSON.parse(fs.readFileSync(file, 'utf8')));
  let temporary;
  try {
    const settings = await modelSettings(session);
    const models = Object.entries(settings.customModelsConfig.customModels);
    if (!models.length) throw new Error('请先在桌面 Lab 的「账号与模型连接」添加模型。');
    if (args.length === 1 && args[0] === 'models') {
      for (const [id, { label }] of models) console.log(`${id}\t${label}`);
      return 0;
    }
    const selected = selectModel(models, options.model, path.join(root, 'agy-lab-cli'), options.print);
    env.GEMINI_API_KEY = session.key;
    env.GOOGLE_GEMINI_BASE_URL = `http://127.0.0.1:${session.port}`;
    const noProxy = [env.NO_PROXY, env.no_proxy, '127.0.0.1', 'localhost'].filter(Boolean).join(',');
    env.NO_PROXY = env.no_proxy = noProxy;
    // A catalogue with many reasoning levels can exceed the Windows command-line limit.
    temporary = fs.mkdtempSync(path.join(directory, 'session-'));
    const config = path.join(temporary, 'settings.json');
    fs.writeFileSync(config, JSON.stringify(settings), { mode: 0o600 });
    return await launch(binary, [...profile, '--settings', config, '--model', selected, ...options.forwarded], env, session.lease);
  } finally {
    session.lease.destroy();
    if (temporary) fs.rmSync(temporary, { recursive: true, force: true });
  }
}

if (require.main === module) main(process.argv.slice(2)).then(
  code => { process.exitCode = code; },
  error => { console.error(error.message); process.exitCode = 1; },
);

module.exports = { main };
