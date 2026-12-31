'use strict';

// Synchronizes non-account Master settings, projects, and summary cache hygiene to Clones.
// Account-specific credentials and session files never pass through here.
// Pure Node module: no Electron or CLI imports.
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { replaceWithLink } = require('./shared-config.cjs');

const MAX_CONFIG_BYTES = 4 * 1024 * 1024;
const MAX_POWERTOOLS_BYTES = 1024 * 1024;
const CONFIG_LINK_DIRS = ['plugins', 'rules', 'agents', 'workflows'];
const CONFIG_COPY_FILES = [
  'gemini/config/config.json',
  'gemini/config/mcp_config.json',
  'proxy-config.json',
  'orchestrator-review.json',
];
const POWERTOOLS_ALLOWLIST = ['settings.json', 'pricing-overrides.json', 'custom.css'];
const SUMMARY_CACHE_FILES = [
  'conversation_summaries.db',
  'conversation_summaries.db-wal',
  'conversation_summaries.db-shm',
  'agyhub_summaries_proto.pb',
];
// Key-value entries in Antigravity app_storage.json that stay per-window to avoid tray/quit conflicts.
const STORAGE_CLONE_OVERRIDES = [
  ['runInBackground', 'false'],
  ['autoCheckForUpdates', 'false'],
];

function resolveExistingDir(dir) {
  try {
    return fs.realpathSync(dir);
  } catch {
    return dir;
  }
}

function writeFileAtomic(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.${crypto.randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temp, data, { flag: 'wx', mode: 0o600 });
    fs.renameSync(temp, file);
  } finally {
    fs.rmSync(temp, { force: true });
  }
}

function copyRegularFileBounded(source, target, maxBytes = MAX_CONFIG_BYTES) {
  let stat;
  try {
    stat = fs.lstatSync(source);
  } catch (error) {
    if (error.code === 'ENOENT') {
      fs.rmSync(target, { force: true });
      return false;
    }
    throw error;
  }
  if (!stat.isFile() || stat.size > maxBytes) throw new Error('配置不是普通文件或超过大小限制');
  writeFileAtomic(target, fs.readFileSync(source));
  return true;
}

function linkSharedSubdirs(masterDir, cloneDir, platform, log) {
  for (const name of CONFIG_LINK_DIRS) {
    const source = path.join(masterDir, 'gemini', 'config', name);
    try {
      if (!fs.statSync(source, { throwIfNoEntry: false })?.isDirectory()) continue;
      const target = path.join(cloneDir, 'gemini', 'config', name);
      replaceWithLink(target, source, true, platform);
    } catch (error) {
      log?.warn?.(`[agy-lab] clone shared dir ${name} failed: ${error.message}`);
    }
  }
}

function syncPowertoolsThemes(masterDir, cloneDir) {
  const source = path.join(masterDir, 'powertools', 'themes');
  const target = path.join(cloneDir, 'powertools', 'themes');
  const stat = fs.lstatSync(source, { throwIfNoEntry: false });
  if (!stat) return;
  const dest = fs.lstatSync(target, { throwIfNoEntry: false });
  if (!stat.isDirectory() || (dest && !dest.isDirectory())) throw new Error('主题目录无效');
  const index = path.join(source, 'index.json');
  const info = fs.lstatSync(index, { throwIfNoEntry: false });
  if (!info) return;
  if (!info.isFile() || info.size > 64 * 1024) throw new Error('主题索引无效');
  const data = fs.readFileSync(index, 'utf8');
  const { themes } = JSON.parse(data);
  if (!Array.isArray(themes) || themes.length > 50) throw new Error('主题列表无效');
  for (const theme of themes) {
    const id = theme?.id;
    if (typeof id !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,47}$/.test(id)) continue;
    const file = `${id}.css`;
    copyRegularFileBounded(path.join(source, file), path.join(target, file), 256 * 1024);
  }
  writeFileAtomic(path.join(target, 'index.json'), data);
}

function sanitizeCloneStorage(masterDir, cloneDir) {
  const source = path.join(masterDir, 'app_storage.json');
  const target = path.join(cloneDir, 'app_storage.json');
  let data = {};
  try {
    const stat = fs.lstatSync(source);
    if (!stat.isFile() || stat.size > MAX_CONFIG_BYTES) throw new Error('应用设置格式或大小异常');
    const parsed = JSON.parse(fs.readFileSync(source, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('应用设置格式异常');
    data = { ...parsed };
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  for (const [key, value] of STORAGE_CLONE_OVERRIDES) {
    data[key] = value;
  }
  writeFileAtomic(target, JSON.stringify(data, null, 2) + '\n');
}

function syncMasterConfigToClone(masterDir, cloneDir, { platform = process.platform, log = console } = {}) {
  if (!masterDir || !cloneDir) return { ok: false };
  fs.mkdirSync(path.join(cloneDir, 'gemini', 'config'), { recursive: true, mode: 0o700 });
  const errors = [];
  const report = { warn(message) { errors.push(message); log?.warn?.(message); } };
  linkSharedSubdirs(masterDir, cloneDir, platform, report);
  for (const rel of CONFIG_COPY_FILES) {
    try {
      copyRegularFileBounded(path.join(masterDir, rel), path.join(cloneDir, rel));
    } catch (error) {
      report.warn(`[agy-lab] clone config copy ${rel} failed: ${error.message}`);
    }
  }
  try {
    sanitizeCloneStorage(masterDir, cloneDir);
  } catch (error) {
    report.warn(`[agy-lab] clone storage snapshot failed: ${error.message}`);
  }
  try {
    syncPowertoolsThemes(masterDir, cloneDir);
  } catch (error) {
    log?.warn?.(`[agy-lab] clone theme sync failed: ${error.code || error.name}`);
  }
  for (const name of POWERTOOLS_ALLOWLIST) {
    try {
      copyRegularFileBounded(
        path.join(masterDir, 'powertools', name),
        path.join(cloneDir, 'powertools', name),
        MAX_POWERTOOLS_BYTES,
      );
    } catch (error) {
      report.warn(`[agy-lab] clone powertools ${name} copy failed: ${error.message}`);
    }
  }
  try {
    const slotSource = path.join(masterDir, 'native-model-slots.json');
    const slotTarget = path.join(cloneDir, 'native-model-slots.json');
    if (!fs.existsSync(slotTarget)) copyRegularFileBounded(slotSource, slotTarget);
  } catch (error) {
    report.warn(`[agy-lab] clone model slots seed failed: ${error.message}`);
  }
  if (errors.length) throw new Error(errors.join('\n'));
  return { ok: true };
}

function clearCloneSummaryCaches(cloneAppDir) {
  for (const name of SUMMARY_CACHE_FILES) {
    try {
      fs.rmSync(path.join(cloneAppDir, name), { force: true });
    } catch { /* non-fatal */ }
  }
}

function listProjectFiles(directory) {
  try {
    return fs.readdirSync(directory, { withFileTypes: true })
      .filter(entry => entry.isFile() && entry.name.endsWith('.json') && !entry.name.startsWith('.'))
      .map(entry => entry.name)
      .sort();
  } catch (error) {
    throw new Error('无法列出项目', { cause: error });
  }
}

function readValidProject(directory, file, log) {
  const location = path.join(directory, file);
  try {
    const stat = fs.lstatSync(location);
    if (!stat.isFile() || stat.size > MAX_CONFIG_BYTES) return null;
    const contents = fs.readFileSync(location, 'utf8');
    const project = JSON.parse(contents);
    if (project?.id !== file.slice(0, -5) || (project.name != null && typeof project.name !== 'string')) return null;
    return { file, project, contents, mtimeMs: stat.mtimeMs };
  } catch (error) {
    log?.warn?.(`[agy-lab] skip malformed project ${file}: ${error.message}`);
    return null;
  }
}

function nameKey(name) {
  return String(name ?? '').trim().toLowerCase();
}

function syncProjectsResilient(masterProjectsDir, cloneProjectsDir, { log = console } = {}) {
  const realMaster = resolveExistingDir(masterProjectsDir);
  fs.mkdirSync(realMaster, { recursive: true, mode: 0o700 });
  fs.mkdirSync(cloneProjectsDir, { recursive: true, mode: 0o700 });

  const baseline = path.join(cloneProjectsDir, '.lab-sync.json');
  const known = fs.existsSync(baseline) ? JSON.parse(fs.readFileSync(baseline, 'utf8')) : {};
  const masterFiles = listProjectFiles(realMaster);
  const cloneFiles = listProjectFiles(cloneProjectsDir);
  const used = new Set(masterFiles.map(file => nameKey(readValidProject(realMaster, file, log)?.project.name)));
  const hash = row => row ? crypto.createHash('sha256').update(row.contents).digest('hex') : null;
  const conflicts = [];
  for (const file of new Set([...masterFiles, ...cloneFiles])) {
    const m = masterFiles.includes(file) && readValidProject(realMaster, file, log);
    const c = cloneFiles.includes(file) && readValidProject(cloneProjectsDir, file, log);
    if (m === null || c === null) continue;
    const before = known[file];
    const left = hash(m);
    const right = hash(c);
    if (left === right) { known[file] = left; continue; }
    const masterFile = path.join(realMaster, file);
    const cloneFile = path.join(cloneProjectsDir, file);
    if (before && left !== before && right !== before) {
      conflicts.push(file);
      continue;
    }
    if (before && !m) {
      fs.renameSync(cloneFile, cloneFile + '.removed-' + crypto.randomUUID());
      delete known[file];
    } else if (m && (!c || !before || right === before)) {
      if (!before && c) writeFileAtomic(cloneFile + '.local-' + crypto.randomUUID(), c.contents);
      writeFileAtomic(cloneFile, m.contents);
      known[file] = left;
    } else if (c) {
      const base = String(c.project.name || '').trim();
      if (!m && base && used.has(nameKey(base))) {
        let i = 2;
        while (used.has(nameKey(base + ' ' + i))) i++;
        c.project.name = base + ' ' + i;
        c.contents = JSON.stringify(c.project, null, 2) + '\n';
        writeFileAtomic(cloneFile, c.contents);
      }
      used.add(nameKey(c.project.name));
      writeFileAtomic(masterFile, c.contents);
      known[file] = hash(c);
    }
  }
  writeFileAtomic(baseline, JSON.stringify(known));
  if (conflicts.length) throw new Error('项目两端均已更改，保留各自版本：' + conflicts.join(', '));
  return { ok: true };
}

module.exports = {
  syncMasterConfigToClone,
  clearCloneSummaryCaches,
  syncProjectsResilient,
  resolveExistingDir,
};
