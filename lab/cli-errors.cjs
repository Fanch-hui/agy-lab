'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { parseArgs } = require('node:util');
const { readCliErrors } = require('./cli-error-records.cjs');
const { conversationGroupId, errorScopes, formatErrorReport } = require('./error-report.cjs');

const USAGE = 'agy-lab errors [会话ID | --all | --list] [--output 文件]';
const HELP = `${USAGE}\n默认将最近出错的会话导出为当前目录下的文本文件。\n--list 列出有错误的会话；--all 导出全部会话的错误。`;

function runCliErrors(args, directory, version) {
  const { values, positionals } = parseArgs({
    args, allowPositionals: true,
    options: {
      all: { type: 'boolean' }, list: { type: 'boolean' }, output: { type: 'string' }, help: { type: 'boolean', short: 'h' },
    },
  });
  if (values.help) return console.log(HELP);
  const [id] = positionals;
  const scopeCount = positionals.length + [values.all, values.list].filter(Boolean).length;
  if (scopeCount > 1 || id === '' || values.output === '' || (values.list && values.output)) throw new Error(HELP);

  const { records, warnings } = readCliErrors(directory, id);
  if (warnings.length) {
    const message = '部分 CLI 会话未能完整读取：\n' + warnings.join('\n');
    if (!records.length) throw new Error(message);
    console.error(message);
  }
  if (!records.length) {
    if (id) throw new Error('该会话最近 7 天没有可导出的错误。运行 agy-lab errors --list 查看有记录的会话。');
    return console.log('最近 7 天没有可导出的 CLI 会话错误。');
  }
  if (values.list) {
    console.log('会话 ID\t错误数\t最近错误（UTC）');
    for (const { id, count, latest } of errorScopes(records).groups) console.log(`${id}\t${count}\t${latest}`);
    return;
  }

  // This command runs in a separate shell process, outside the interactive conversation.
  const latest = conversationGroupId(records[0]);
  const selected = id || values.all ? records : records.filter(record => conversationGroupId(record) === latest);
  const now = new Date();
  const report = formatErrorReport(selected, {
    exportedAt: now, appVersion: version && `agy CLI ${version}`, platform: process.platform,
  });
  if (!report) throw new Error('所选会话暂无可导出的错误。');
  const text = warnings.length ? `${report}\n有 ${warnings.length} 个会话未能完整读取，报告只包含已读取的错误。\n` : report;
  const file = path.resolve(values.output ?? `Antigravity-Lab-CLI-错误-${now.toISOString().replace(/:/g, '-')}.txt`);
  try {
    fs.writeFileSync(file, text, { mode: 0o600, flag: 'wx' });
  } catch (error) {
    if (error.code === 'EEXIST') throw new Error(`文件已存在：${file}。请用 --output 指定新文件。`);
    throw error;
  }
  console.log(`已导出 ${selected.length} 条错误：${file}`);
}

module.exports = { runCliErrors };
