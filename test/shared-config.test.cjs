'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { linkSharedConfig } = require('../lab/shared-config.cjs');

const quiet = { info() {}, error(message) { throw new Error(message); } };

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-shared-'));
  const original = path.join(root, 'original');
  const lab = path.join(root, 'lab');
  fs.mkdirSync(path.join(original, 'skills', 'a'), { recursive: true });
  fs.mkdirSync(path.join(original, 'config', 'skills', 'b'), { recursive: true });
  fs.writeFileSync(path.join(original, 'GEMINI.md'), 'original rules');
  return { root, original, lab };
}

test('links rules and skills, keeps the previous Lab copies, and is idempotent', () => {
  const { root, original, lab } = fixture();
  fs.mkdirSync(path.join(lab, 'skills', 'lab-only'), { recursive: true });
  fs.writeFileSync(path.join(lab, 'GEMINI.md'), 'lab rules');

  linkSharedConfig(lab, original, { log: quiet });
  linkSharedConfig(lab, original, { log: quiet });

  assert.equal(fs.readFileSync(path.join(lab, 'GEMINI.md'), 'utf8'), 'original rules');
  assert.ok(fs.existsSync(path.join(lab, 'skills', 'a')));
  assert.ok(fs.existsSync(path.join(lab, 'config', 'skills', 'b')));
  assert.equal(fs.readFileSync(path.join(lab, 'GEMINI.md.lab-local'), 'utf8'), 'lab rules');
  assert.ok(fs.existsSync(path.join(lab, 'skills.lab-local', 'lab-only')));
  assert.deepEqual(fs.readdirSync(lab).sort(), ['GEMINI.md', 'GEMINI.md.lab-local', 'config', 'skills', 'skills.lab-local']);

  fs.writeFileSync(path.join(lab, 'GEMINI.md'), 'edited in Lab');
  assert.equal(fs.readFileSync(path.join(original, 'GEMINI.md'), 'utf8'), 'edited in Lab');
  fs.rmSync(root, { recursive: true, force: true });
});

test('moves the Lab copy into the original app when the original has none', () => {
  const { root, original, lab } = fixture();
  fs.rmSync(path.join(original, 'GEMINI.md'));
  fs.rmSync(path.join(original, 'config'), { recursive: true });
  fs.mkdirSync(path.join(lab, 'config', 'skills', 'lab-only'), { recursive: true });
  fs.writeFileSync(path.join(lab, 'GEMINI.md'), 'lab rules');

  linkSharedConfig(lab, original, { log: quiet });

  assert.equal(fs.readFileSync(path.join(original, 'GEMINI.md'), 'utf8'), 'lab rules');
  assert.ok(fs.existsSync(path.join(original, 'config', 'skills', 'lab-only')));
  assert.equal(fs.lstatSync(path.join(lab, 'GEMINI.md')).isSymbolicLink(), true);
  assert.equal(fs.lstatSync(path.join(lab, 'config', 'skills')).isSymbolicLink(), true);
  assert.deepEqual(fs.readdirSync(path.join(lab, 'config')), ['skills']);
  fs.rmSync(root, { recursive: true, force: true });
});

test('creates empty Skills directories but no rules file when neither side has them', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-shared-'));
  const original = path.join(root, 'original');
  const lab = path.join(root, 'lab');

  linkSharedConfig(lab, original, { log: quiet });

  assert.deepEqual(fs.readdirSync(path.join(original, 'config', 'skills')), []);
  assert.equal(fs.lstatSync(path.join(lab, 'skills')).isSymbolicLink(), true);
  assert.equal(fs.lstatSync(path.join(lab, 'config', 'skills')).isSymbolicLink(), true);
  assert.equal(fs.existsSync(path.join(original, 'GEMINI.md')), false);
  assert.equal(fs.existsSync(path.join(lab, 'GEMINI.md')), false);
  fs.rmSync(root, { recursive: true, force: true });
});

function failureFixture(context, originalRules) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-shared-failure-'));
  context.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const original = path.join(root, 'original');
  const lab = path.join(root, 'lab');
  const source = path.join(original, 'GEMINI.md');
  const target = path.join(lab, 'GEMINI.md');
  const errors = [];
  fs.mkdirSync(original);
  fs.mkdirSync(lab);
  fs.writeFileSync(target, 'lab rules');
  if (originalRules !== undefined) fs.writeFileSync(source, originalRules);
  return { original, lab, source, target, errors, log: { info() {}, error(message) { errors.push(message); } } };
}

function fault(code, message) {
  return Object.assign(new Error(message), { code });
}

function missing(entry) {
  assert.equal(fs.lstatSync(entry, { throwIfNoEntry: false }), undefined, `${entry} should be absent`);
}

function artifacts(entry) {
  const parent = path.dirname(entry);
  const base = path.basename(entry);
  const entries = fs.existsSync(parent) ? fs.readdirSync(parent) : [];
  const suffixes = ['.agy-lab-link', '.agy-lab-copy', '.lab-local'];
  return entries.filter(name => suffixes.some(suffix => name.startsWith(`${base}${suffix}`)));
}

function noArtifacts(entry) {
  assert.deepEqual(artifacts(entry), []);
}

function assertRules(files, originalRules) {
  assert.equal(fs.lstatSync(files.target, { throwIfNoEntry: false })?.isFile(), true, 'Lab rules should be a regular file');
  assert.equal(fs.readFileSync(files.target, 'utf8'), 'lab rules');
  if (originalRules === undefined) {
    missing(files.source);
  } else {
    assert.equal(fs.readFileSync(files.source, 'utf8'), originalRules);
  }
  noArtifacts(files.source);
  noArtifacts(files.target);
}

function assertLogged(errors, messages) {
  assert.equal(errors.length, messages.length);
  for (const [index, message] of messages.entries()) {
    assert.ok(errors[index].includes('GEMINI.md'), errors[index]);
    assert.ok(errors[index].includes(message), errors[index]);
  }
}

function mockRulesSymlink(context, source, error) {
  const realSymlink = fs.symlinkSync;
  const calls = [];
  context.mock.method(fs, 'symlinkSync', (from, pending, type) => {
    if (from !== source) return realSymlink(from, pending, type);
    calls.push(pending);
    if (error) throw error;
    fs.writeFileSync(pending, '', { flag: 'wx' });
  });
  return calls;
}

test('restores Lab-only rules after two denied symlink attempts', context => {
  const files = failureFixture(context);
  const error = fault('EPERM', 'rules symlink denied');
  const attempts = mockRulesSymlink(context, files.source, error);
  const states = [1, 2].map(() => {
    linkSharedConfig(files.lab, files.original, { log: files.log });
    const regular = fs.lstatSync(files.target, { throwIfNoEntry: false })?.isFile() === true;
    return {
      attempts: attempts.length,
      contents: regular ? fs.readFileSync(files.target, 'utf8') : undefined,
      originalExists: Boolean(fs.lstatSync(files.source, { throwIfNoEntry: false })),
      artifacts: [...artifacts(files.target), ...artifacts(files.source)],
    };
  });
  assertLogged(files.errors, [error.message, error.message]);
  assert.deepEqual(states, [1, 2].map(attempt => ({
    attempts: attempt, contents: 'lab rules', originalExists: false, artifacts: [],
  })));
});

for (const originalRules of [undefined, 'original rules']) {
  test(`restores Lab rules after a pending-link rename fails with original rules ${originalRules ? 'present' : 'absent'}`, context => {
    const files = failureFixture(context, originalRules);
    const error = fault('EACCES', 'pending rules link rename denied');
    const symlinks = mockRulesSymlink(context, files.source);
    const realRename = fs.renameSync;
    const installs = [];
    context.mock.method(fs, 'renameSync', (from, to) => {
      if (to === files.target && symlinks.includes(from)) {
        installs.push(from);
        assert.equal(fs.existsSync(from), true);
        throw error;
      }
      return realRename(from, to);
    });

    linkSharedConfig(files.lab, files.original, { log: files.log });

    assert.equal(symlinks.length, 1);
    assert.deepEqual(installs, symlinks);
    assertLogged(files.errors, [error.message]);
    assertRules(files, originalRules);
  });
}

test('discards a partial cross-device copy and leaves Lab-only rules in place', context => {
  const files = failureFixture(context);
  const error = fault('EIO', 'rules copy interrupted');
  const realRename = fs.renameSync;
  const realCopy = fs.cpSync;
  let migrations = 0;
  let copies = 0;
  context.mock.method(fs, 'renameSync', (from, to) => {
    if (from === files.target && to === files.source) {
      migrations += 1;
      throw fault('EXDEV', 'rules are on another device');
    }
    return realRename(from, to);
  });
  context.mock.method(fs, 'cpSync', (from, to, options) => {
    if (from === files.target) {
      copies += 1;
      fs.writeFileSync(to, 'partial rules', { flag: 'wx' });
      throw error;
    }
    return realCopy(from, to, options);
  });

  linkSharedConfig(files.lab, files.original, { log: files.log });

  assert.equal(migrations, 1);
  assert.equal(copies, 1);
  assertLogged(files.errors, [error.message]);
  assertRules(files);
});

test('restores Lab-only rules when migration and rollback both cross devices', context => {
  const files = failureFixture(context);
  const error = fault('EPERM', 'rules symlink denied after cross-device migration');
  const realRename = fs.renameSync;
  const crossDeviceMoves = [];
  context.mock.method(fs, 'renameSync', (from, to) => {
    if ((from === files.target && to === files.source) || (from === files.source && to === files.target)) {
      crossDeviceMoves.push([from, to]);
      throw fault('EXDEV', 'rules are on another device');
    }
    return realRename(from, to);
  });
  const attempts = mockRulesSymlink(context, files.source, error);

  linkSharedConfig(files.lab, files.original, { log: files.log });

  assert.equal(attempts.length, 1);
  assertLogged(files.errors, [error.message]);
  assert.deepEqual(crossDeviceMoves, [[files.target, files.source], [files.source, files.target]]);
  assertRules(files);
});

test('leaves both existing rules files in place when symlink creation is denied', context => {
  const files = failureFixture(context, 'original rules');
  const error = fault('EPERM', 'rules symlink denied');
  const attempts = mockRulesSymlink(context, files.source, error);

  linkSharedConfig(files.lab, files.original, { log: files.log });

  assert.equal(attempts.length, 1);
  assertLogged(files.errors, [error.message]);
  assertRules(files, 'original rules');
});

test('reports the recoverable original rules path if installation and rollback fail', context => {
  const files = failureFixture(context);
  const installError = fault('EPERM', 'rules symlink denied');
  const rollbackError = fault('EACCES', 'rules rollback rename denied');
  const attempts = mockRulesSymlink(context, files.source, installError);
  const realRename = fs.renameSync;
  let rollbacks = 0;
  context.mock.method(fs, 'renameSync', (from, to) => {
    if (from === files.source && to === files.target) {
      rollbacks += 1;
      throw rollbackError;
    }
    return realRename(from, to);
  });

  linkSharedConfig(files.lab, files.original, { log: files.log });

  assert.equal(attempts.length, 1);
  assertLogged(files.errors, [installError.message]);
  assert.equal(fs.readFileSync(files.source, 'utf8'), 'lab rules');
  assert.deepEqual({ rollbacks, reportedRecoveryPath: files.errors[0].includes(files.source) },
    { rollbacks: 1, reportedRecoveryPath: true });
});

for (const [platform, directoryLinkType] of [['win32', 'junction'], ['linux', 'dir']]) {
  test(`restores both Lab-only Skills directories after ${platform} link failures`, context => {
    const files = failureFixture(context);
    const skillPaths = ['skills', path.join('config', 'skills')];
    for (const relative of skillPaths) {
      const directory = path.join(files.lab, relative, 'lab-only');
      fs.mkdirSync(directory, { recursive: true });
      fs.writeFileSync(path.join(directory, 'SKILL.md'), `Lab skills under ${relative}`);
    }
    const attempts = [];
    context.mock.method(fs, 'symlinkSync', (source, pending, type) => {
      attempts.push([source, type]);
      throw fault('EPERM', 'link denied');
    });

    linkSharedConfig(files.lab, files.original, { platform, log: files.log });

    const skillSources = skillPaths.map(relative => path.join(files.original, relative));
    assert.deepEqual(attempts, [[files.source, 'file'], ...skillSources.map(source => [source, directoryLinkType])]);
    assert.equal(files.errors.length, 3);
    for (const [index, relative] of skillPaths.entries()) {
      const source = skillSources[index];
      const target = path.join(files.lab, relative);
      assert.ok(files.errors[index + 1].includes(`could not share ${relative} `), files.errors[index + 1]);
      assert.ok(files.errors[index + 1].includes('link denied'), files.errors[index + 1]);
      assert.equal(fs.lstatSync(target, { throwIfNoEntry: false })?.isDirectory(), true, `${relative} should be a regular directory`);
      assert.equal(fs.readFileSync(path.join(target, 'lab-only', 'SKILL.md'), 'utf8'), `Lab skills under ${relative}`);
      missing(source);
      noArtifacts(source);
      noArtifacts(target);
    }
    assertRules(files);
  });
}
