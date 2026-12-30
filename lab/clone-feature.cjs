'use strict';

// Master-only opt-in toggle for multi-clone + Master Bot (default OFF).
// Pure Node module: no Electron or CLI imports.
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const FILE_NAME = 'clone-feature.json';

function readCloneFeatureEnabled(masterDir) {
  if (!masterDir) return false;
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(masterDir, FILE_NAME), 'utf8'));
    return parsed?.enabled === true;
  } catch {
    return false;
  }
}

function writeCloneFeatureEnabled(masterDir, enabled) {
  const file = path.join(masterDir, FILE_NAME);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.${crypto.randomUUID()}.tmp`;
  const value = Boolean(enabled);
  try {
    fs.writeFileSync(temp, JSON.stringify({ enabled: value }, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    fs.renameSync(temp, file);
  } finally {
    fs.rmSync(temp, { force: true });
  }
  return value;
}

module.exports = {
  FILE_NAME,
  readCloneFeatureEnabled,
  writeCloneFeatureEnabled,
};
