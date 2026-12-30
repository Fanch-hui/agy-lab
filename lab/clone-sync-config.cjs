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
  'proxy.json',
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
    if (error.code === 'ENOENT') return false;
    throw error;
  }
  if (!stat.isFile() || stat.size > maxBytes) return false;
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

function sanitizeCloneStorage(masterDir, cloneDir) {
  const source = path.join(masterDir, 'app_storage.json');
  const target = path.join(cloneDir, 'app_storage.json');
  let data = {};
  try {
    const stat = fs.lstatSync(source);
    if (stat.isFile() && stat.size <= MAX_CONFIG_BYTES) {
      const parsed = JSON.parse(fs.readFileSync(source, 'utf8'));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) data = { ...parsed };
    }
  } catch {
    // Master may not have written app_storage.json yet; still enforce clone overrides.
  }
  for (const [key, value] of STORAGE_CLONE_OVERRIDES) {
    data[key] = value;
  }
  writeFileAtomic(target, JSON.stringify(data, null, 2) + '\n');
}

function syncMasterConfigToClone(masterDir, cloneDir, { platform = process.platform, log = console } = {}) {
  if (!masterDir || !cloneDir) return { ok: false };
  fs.mkdirSync(path.join(cloneDir, 'gemini', 'config'), { recursive: true, mode: 0o700 });
  linkSharedSubdirs(masterDir, cloneDir, platform, log);
  for (const rel of CONFIG_COPY_FILES) {
    try {
      copyRegularFileBounded(path.join(masterDir, rel), path.join(cloneDir, rel));
    } catch (error) {
      log?.warn?.(`[agy-lab] clone config copy ${rel} failed: ${error.message}`);
    }
  }
  try {
    sanitizeCloneStorage(masterDir, cloneDir);
  } catch (error) {
    log?.warn?.(`[agy-lab] clone storage snapshot failed: ${error.message}`);
  }
  for (const name of POWERTOOLS_ALLOWLIST) {
    try {
      copyRegularFileBounded(
        path.join(masterDir, 'powertools', name),
        path.join(cloneDir, 'powertools', name),
        MAX_POWERTOOLS_BYTES,
      );
    } catch (error) {
      log?.warn?.(`[agy-lab] clone powertools ${name} copy failed: ${error.message}`);
    }
  }
  try {
    const slotSource = path.join(masterDir, 'native-model-slots.json');
    const slotTarget = path.join(cloneDir, 'native-model-slots.json');
    if (!fs.existsSync(slotTarget)) copyRegularFileBounded(slotSource, slotTarget);
  } catch (error) {
    log?.warn?.(`[agy-lab] clone model slots seed failed: ${error.message}`);
  }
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
  } catch {
    return [];
  }
}

function readValidProject(directory, file, log) {
  const location = path.join(directory, file);
  try {
    const stat = fs.lstatSync(location);
    if (!stat.isFile() || stat.size > MAX_CONFIG_BYTES) return null;
    const contents = fs.readFileSync(location, 'utf8');
    const project = JSON.parse(contents);
    if (!project || typeof project !== 'object' || Array.isArray(project)) return null;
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

  const masterFiles = listProjectFiles(realMaster);
  const cloneFiles = listProjectFiles(cloneProjectsDir);
  const masterSet = new Set(masterFiles);
  const cloneSet = new Set(cloneFiles);

  // Clone -> Master for IDs absent on Master (with collision-safe name suffix).
  const cloneOnly = cloneFiles.filter(file => !masterSet.has(file));
  if (cloneOnly.length) {
    const incoming = cloneOnly.map(file => readValidProject(cloneProjectsDir, file, log)).filter(Boolean);
    if (incoming.length) {
      const used = new Set();
      for (const file of masterFiles) {
        const row = readValidProject(realMaster, file, log);
        const key = nameKey(row?.project?.name);
        if (key) used.add(key);
      }
      const reserved = new Set([...used, ...incoming.map(({ project }) => nameKey(project.name))]);
      for (const { file, project, contents } of incoming) {
        if (masterSet.has(file)) continue;
        const target = path.join(realMaster, file);
        let output = contents;
        const key = nameKey(project.name);
        if (key && used.has(key)) {
          const base = project.name.trim();
          let suffix = 2;
          while (reserved.has(nameKey(`${base} ${suffix}`))) suffix++;
          project.name = `${base} ${suffix}`;
          reserved.add(nameKey(project.name));
          output = JSON.stringify(project, null, 2) + '\n';
        }
        used.add(nameKey(project.name));
        if (!fs.existsSync(target)) writeFileAtomic(target, output);
      }
    }
  }

  // Master -> Clone: copy missing or strictly newer project files.
  for (const file of masterFiles) {
    const row = readValidProject(realMaster, file, log);
    if (!row) continue;
    const target = path.join(cloneProjectsDir, file);
    let copy = !cloneSet.has(file);
    if (!copy) {
      try {
        const targetStat = fs.lstatSync(target);
        if (targetStat.isFile() && row.mtimeMs > targetStat.mtimeMs + 500) copy = true;
      } catch {
        copy = true;
      }
    }
    if (copy) writeFileAtomic(target, row.contents);
  }
  return { ok: true };
}

module.exports = {
  syncMasterConfigToClone,
  clearCloneSummaryCaches,
  syncProjectsResilient,
  resolveExistingDir,
};
