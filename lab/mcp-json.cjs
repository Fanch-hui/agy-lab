'use strict';

// Parses native Antigravity mcp_config.json files.
// Native language_server (mcp.standardizeJSON + extractSpecsFromBytes) strips a UTF-8 BOM,
// accepts JWCC/JSONC comments and trailing commas via hujson.Standardize, treats empty or
// comment-only files as zero servers (fs.MaybeMakeFile creates 0-byte files by default),
// and accepts JSON objects without mcpServers or with mcpServers: null.

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const isSpace = ch => ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n';

function stripJsoncComments(text) {
  let out = '';
  let inString = false;
  let escaped = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (inString) {
      out += ch;
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }
    if (ch === '/' && text[i + 1] === '/') {
      i += 2;
      while (i < text.length && text[i] !== '\n' && text[i] !== '\r') i += 1;
      if (i < text.length) out += text[i];
      continue;
    }
    if (ch === '/' && text[i + 1] === '*') {
      const close = text.indexOf('*/', i + 2);
      if (close < 0) throw new SyntaxError('Unterminated block comment');
      out += ' ';
      i = close + 1;
      continue;
    }
    out += ch;
  }
  return out;
}

function stripTrailingCommas(text) {
  let out = '';
  let inString = false;
  let escaped = false;
  let prev = '';
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (inString) {
      out += ch;
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') {
        inString = false;
        prev = '"';
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }
    if (ch === ',' && prev !== '' && prev !== '{' && prev !== '[' && prev !== ',' && prev !== ':') {
      let next = i + 1;
      while (next < text.length && isSpace(text[next])) next += 1;
      if (text[next] === '}' || text[next] === ']') continue;
    }
    out += ch;
    if (!isSpace(ch)) prev = ch;
  }
  return out;
}

function standardizeMcpJson(text) {
  const withoutBom = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  return stripTrailingCommas(stripJsoncComments(withoutBom));
}

function parseMcpConfig(text, label = 'MCP 配置') {
  let standardized;
  try {
    standardized = standardizeMcpJson(text);
  } catch {
    throw new Error(`${label}不是有效的 JSON 文件。`);
  }
  if (!standardized.trim()) {
    return { empty: true, document: { mcpServers: {} }, serverCount: 0 };
  }
  let document;
  try {
    document = JSON.parse(standardized);
  } catch {
    throw new Error(`${label}不是有效的 JSON 文件。`);
  }
  if (!isObject(document)) {
    throw new Error(`${label}不是有效的 JSON 文件。`);
  }
  const servers = document.mcpServers;
  if (servers !== undefined && servers !== null && !isObject(servers)) {
    throw new Error(`${label}的 mcpServers 不是有效的对象。`);
  }
  return {
    empty: false,
    document,
    serverCount: isObject(servers) ? Object.keys(servers).length : 0,
  };
}

module.exports = { isObject, standardizeMcpJson, parseMcpConfig };
