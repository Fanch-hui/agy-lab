#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');

const { configDirectory, initializeCliConfig, openCliConnections } = require('./cli-config.cjs');
const { createCliChatgpt, runChatgptCommand } = require('./cli-chatgpt.cjs');
const { createModelCatalog, runDiscoverCommand } = require('./cli-models.cjs');
const { startCliRuntime } = require('./cli-runtime.cjs');
const { variantsFor } = require('./native-models.cjs');
const HELP = `agy-lab init                    创建模型配置并显示文件路径
agy-lab models [--refresh]      列出模型 ID；--refresh 从服务商更新推理档位和上下文
agy-lab discover <ID|chatgpt>   列出服务商提供的模型，加 --add <模型>... 写入配置
agy-lab chatgpt [list|login|use|logout]  管理 ChatGPT 订阅账号
`;
const MODEL_HINT = '运行 agy-lab models 查看可用模型，再用 agy-lab --model <ID> 选择。';
const ROLE_LIMIT = '当前 CLI 构建尚未接入原生 Orchestrator 的第三方规划与执行角色。';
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
    const matches = models.filter(({ id, label }) => id === choice || id === 'agy-ext-' + choice || label === choice);
    if (matches.length === 1) return matches[0].id;
    if (/orchestrator/i.test(choice)) throw new Error(ROLE_LIMIT);
    throw new Error('模型不可用或名称不唯一。' + MODEL_HINT);
  }
  if (models.length === 1) return models[0].id;
  if (headless) throw new Error(MODEL_HINT);
  const { id, label } = models[0];
  process.stderr.write(`当前模型：${label}。在官方终端中输入 /model 可切换 Lab 模型。\n`);
  return id;
}

function modelSettings(models, port) {
  const customModels = Object.create(null);
  for (const { id, label, contextTokens } of models) {
    customModels[id] = {
      modelName: `gemini-api://127.0.0.1:${port}/models/${id}`, label, maxTokens: contextTokens,
    };
  }
  return { modelProvider: 'gemini', customModelsConfig: { customModels } };
}

function launch(binary, args, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(binary, args, { stdio: 'inherit', env });
    // The child shares the terminal foreground group and gets interactive Ctrl+C itself.
    const interrupt = () => {};
    const terminate = () => child.kill('SIGTERM');
    process.on('SIGINT', interrupt);
    process.on('SIGTERM', terminate);
    child.once('error', reject);
    child.once('close', (code, signal) => {
      process.off('SIGINT', interrupt);
      process.off('SIGTERM', terminate);
      resolve(code ?? (signal === 'SIGINT' ? 130 : 1));
    });
  });
}

async function main(args, directory = __dirname) {
  const binary = path.join(directory, 'bin', process.platform === 'win32' ? 'agy.exe' : 'agy');
  const data = configDirectory();
  const root = path.join(data, 'gemini');
  const profile = ['--gemini_dir', root, '--app_data_dir', 'agy-lab-cli'];
  const env = { ...process.env, AGY_CLI_DISABLE_AUTO_UPDATE: 'true' };
  if (args.length === 1 && args[0] === 'init') {
    console.log(initializeCliConfig(data));
    return 0;
  }
  if (args.length === 1 && ['--version', '--help', '-h'].includes(args[0])) {
    if (args[0] !== '--version') console.log(HELP);
    return launch(binary, [...profile, ...args], env);
  }
  if (['update', 'install', 'remote-control'].includes(args[0])) {
    throw new Error('agy-lab 管理本机专用配置。更新 CLI 请使用独立安装脚本。');
  }
  // The keychain is touched only when a ChatGPT command or connection needs it.
  let chatgpt;
  const account = () => (chatgpt ??= createCliChatgpt(data));
  const connections = openCliConnections(data, process.env, { chatgptToken: signal => account().getAccessToken(signal) });
  if (args[0] === 'chatgpt') {
    await runChatgptCommand(args.slice(1), account());
    return 0;
  }
  if (args[0] === 'discover') {
    await runDiscoverCommand(args.slice(1), createModelCatalog(data, connections));
    return 0;
  }
  if (args.length === 2 && args[0] === 'models' && args[1] === '--refresh') {
    const problems = await createModelCatalog(data, connections).refresh();
    for (const problem of problems) process.stderr.write(problem + '\n');
    return problems.length ? 1 : 0;
  }
  const options = sessionOptions(args);
  const models = connections.listConnections().flatMap(item => variantsFor(item).variants);
  if (!models.length) throw new Error('请运行 agy-lab init，并在 connections.json 中添加模型。');
  if (args.length === 1 && args[0] === 'models') {
    for (const { id, label } of models) console.log(`${id}\t${label}`);
    return 0;
  }
  const selected = selectModel(models, options.model, path.join(root, 'agy-lab-cli'), options.print);
  const runtime = await startCliRuntime(connections, data);
  let temporary;
  try {
    const capabilities = new Set(connections.credentialEnvNames().map(name =>
      process.platform === 'win32' ? name.toUpperCase() : name));
    for (const name of Object.keys(env)) {
      if (capabilities.has(process.platform === 'win32' ? name.toUpperCase() : name)) delete env[name];
    }
    env.GEMINI_API_KEY = runtime.key;
    env.GOOGLE_GEMINI_BASE_URL = `http://127.0.0.1:${runtime.port}`;
    const noProxy = [env.NO_PROXY, env.no_proxy, '127.0.0.1', 'localhost'].filter(Boolean).join(',');
    env.NO_PROXY = env.no_proxy = noProxy;
    // A catalogue with many reasoning levels can exceed the Windows command-line limit.
    temporary = fs.mkdtempSync(path.join(data, 'session-'));
    const config = path.join(temporary, 'settings.json');
    fs.writeFileSync(config, JSON.stringify(modelSettings(models, runtime.port)), { mode: 0o600 });
    return await launch(binary, [...profile, '--settings', config, '--model', selected, ...options.forwarded], env);
  } finally {
    try {
      await runtime.close();
    } finally {
      if (temporary) fs.rmSync(temporary, { recursive: true, force: true });
    }
  }
}

if (require.main === module) main(process.argv.slice(2)).then(
  code => { process.exitCode = code; },
  error => { console.error(error.message); process.exitCode = 1; },
);

module.exports = { main };
