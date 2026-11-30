'use strict';

// Global rules and Skills carry no account state, so the Lab links them to the original app's
// copies: edits on either side show up in both. Everything else in the gemini directory
// (conversations, plugins, config.json, MCP config) stays Lab-only. When the original app has no
// copy yet, the Lab seeds it (moving its own copy there, or creating an empty Skills directory),
// otherwise the two sides would stay apart until the original app happened to create one.
const fs = require('node:fs');
const path = require('node:path');

const SHARED = [
  { rel: 'GEMINI.md', dir: false },
  { rel: 'skills', dir: true },
  { rel: path.join('config', 'skills'), dir: true },
];

function stripWindowsPrefix(value) {
  return value.replace(/^\\\\\?\\UNC\\/i, '\\\\').replace(/^\\\\\?\\/, '');
}

// 按字面链接目标比对而非 realpath，以便识别悬空链接且不误判指向同一目录的用户自建链接。
function sameLink(target, source, platform = process.platform) {
  let linkTarget;
  try {
    linkTarget = fs.readlinkSync(target);
  } catch {
    return false;
  }
  if (platform !== 'win32') return path.resolve(path.dirname(target), linkTarget) === path.resolve(source);
  const resolvedLink = path.resolve(path.dirname(target), stripWindowsPrefix(linkTarget));
  const resolvedSource = path.resolve(stripWindowsPrefix(source));
  return stripWindowsPrefix(resolvedLink).toLowerCase() === stripWindowsPrefix(resolvedSource).toLowerCase();
}

function freeName(base) {
  let name = base;
  for (let suffix = 2; fs.lstatSync(name, { throwIfNoEntry: false }); suffix++) name = `${base}-${suffix}`;
  return name;
}

function moveInto(from, to) {
  fs.mkdirSync(path.dirname(to), { recursive: true });
  try {
    fs.renameSync(from, to);
    return;
  } catch (error) {
    if (error.code !== 'EXDEV') throw error;
  }
  // Across volumes: copy under a temporary name first, so a failed copy never leaves a partial original.
  const staging = freeName(`${to}.agy-lab-copy`);
  try {
    fs.cpSync(from, staging, { recursive: true, verbatimSymlinks: true });
    fs.renameSync(staging, to);
  } catch (error) {
    fs.rmSync(staging, { recursive: true, force: true });
    throw error;
  }
  fs.rmSync(from, { recursive: true });
}

function seedOriginal(target, source, dir, originalDir, seed) {
  const current = fs.lstatSync(target, { throwIfNoEntry: false });
  const migrate = current && !current.isSymbolicLink();
  if (!migrate && !dir) return null;

  const directory = path.resolve(migrate ? path.dirname(source) : source);
  const originalRoot = path.resolve(originalDir);
  const firstCreated = fs.mkdirSync(directory, { recursive: true });
  if (firstCreated) {
    for (let entry = directory; ; entry = path.dirname(entry)) {
      seed.directories.push(entry);
      if (entry === firstCreated || entry === originalRoot || path.dirname(entry) === entry) break;
    }
  }
  if (migrate) {
    moveInto(target, source);
    seed.migrated = true;
    return `moved the Lab copy to ${source}`;
  }
  return `created ${source}`;
}

function removeEmptyDirectories(directories) {
  for (const directory of directories) {
    try {
      fs.rmdirSync(directory);
    } catch (error) {
      if (error.code !== 'ENOENT' && error.code !== 'ENOTEMPTY') throw error;
    }
  }
}

function linkOne(labDir, originalDir, { rel, dir }, platform) {
  const source = path.join(originalDir, rel);
  const target = path.join(labDir, rel);
  const notes = [];
  const seed = { migrated: false, directories: [] };
  try {
    if (!fs.lstatSync(source, { throwIfNoEntry: false })) {
      const seeded = seedOriginal(target, source, dir, originalDir, seed);
      if (!seeded) return notes;
      notes.push(seeded);
    }
    const linked = replaceWithLink(target, source, dir, platform);
    if (linked) notes.push(linked.kept ? `linked; previous Lab copy kept at ${linked.kept}` : 'linked');
    return notes;
  // 建链或安装失败时回滚本次迁移或新建的空目录；若回滚失败则保留原版副本并上报路径。
  } catch (linkError) {
    try {
      if (seed.migrated) moveInto(source, target);
      removeEmptyDirectories(seed.directories);
    } catch (rollbackError) {
      throw new Error(`${linkError.message}; rollback failed at ${source}: ${rollbackError.message}`, { cause: linkError });
    }
    throw linkError;
  }
}

// Points `target` at `source`, keeping a Lab copy at `target` as `*.lab-local`. Returns null
// when it already points there, otherwise where the previous copy was kept (or null).
function replaceWithLink(target, source, dir, platform = process.platform) {
  const current = fs.lstatSync(target, { throwIfNoEntry: false });
  if (current?.isSymbolicLink() && sameLink(target, source, platform)) return null;

  fs.mkdirSync(path.dirname(target), { recursive: true });
  // Create the link beside the target first, so a failed link never leaves the Lab without its copy.
  const pending = freeName(`${target}.agy-lab-link`);
  const type = dir ? (platform === 'win32' ? 'junction' : 'dir') : 'file';
  let kept = null;
  let oldLink = null;
  let moved = null;
  let installed = false;
  try {
    fs.symlinkSync(source, pending, type);
    if (current) {
      if (current.isSymbolicLink()) oldLink = freeName(`${target}.agy-lab-old`);
      else kept = freeName(`${target}.lab-local`);
      fs.renameSync(target, oldLink || kept);
      moved = oldLink || kept;
    }
    fs.renameSync(pending, target);
    installed = true;
    if (oldLink) fs.unlinkSync(oldLink);
  // 建链或替换失败时清理临时链接并还原原路径，旧链接仅在安装成功后删除。
  } catch (linkError) {
    const failures = [];
    try {
      if (fs.lstatSync(pending, { throwIfNoEntry: false })) fs.unlinkSync(pending);
    } catch (rollbackError) {
      failures.push(`${pending}: ${rollbackError.message}`);
    }
    try {
      if (installed) fs.unlinkSync(target);
      if (moved) fs.renameSync(moved, target);
    } catch (rollbackError) {
      failures.push(`${moved || target}: ${rollbackError.message}`);
    }
    if (failures.length) {
      throw new Error(`${linkError.message}; rollback failed: ${failures.join('; ')}`, { cause: linkError });
    }
    throw linkError;
  }
  return { kept };
}

function linkSharedConfig(labDir, originalDir, { platform = process.platform, log = console } = {}) {
  for (const entry of SHARED) {
    try {
      const notes = linkOne(labDir, originalDir, entry, platform);
      if (notes.length) log.info(`[agy-lab] shared ${entry.rel}: ${notes.join('; ')}`);
    } catch (error) {
      log.error(`[agy-lab] could not share ${entry.rel} with the original app: ${error.message}`);
    }
  }
}

module.exports = { linkSharedConfig, replaceWithLink, sameLink, SHARED };
