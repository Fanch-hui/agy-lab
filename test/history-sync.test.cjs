'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { HISTORY, readMode, writeMode, applyHistoryMode, originalRunning } = require('../lab/history-sync.cjs');

const quiet = { info() {}, error(message) { throw new Error(message); } };

function fixture(context) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-history-'));
  context.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const originalGemini = path.join(root, 'original-gemini');
  const labGemini = path.join(root, 'lab-gemini');
  const original = path.join(originalGemini, 'antigravity');
  const lab = path.join(labGemini, 'agy-lab');
  const originalProjects = path.join(originalGemini, 'config', 'projects');
  const labProjects = path.join(labGemini, 'config', 'projects');
  fs.mkdirSync(path.join(original, 'conversations'), { recursive: true });
  fs.writeFileSync(path.join(original, 'conversations', 'o.db'), 'original');
  fs.mkdirSync(path.join(lab, 'conversations'), { recursive: true });
  fs.writeFileSync(path.join(lab, 'conversations', 'l.db'), 'lab');
  fs.writeFileSync(path.join(lab, 'conversation_summaries.db'), 'lab index');
  return { root, original, lab, originalProjects, labProjects };
}

function writeProject(directory, project) {
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(path.join(directory, `${project.id}.json`), JSON.stringify(project));
}

function readProject(directory, id) {
  return JSON.parse(fs.readFileSync(path.join(directory, `${id}.json`), 'utf8'));
}

function replaceProject(directory, project) {
  const file = path.join(directory, `${project.id}.json`);
  const temporary = `${file}.tmp`;
  fs.writeFileSync(temporary, JSON.stringify(project));
  fs.renameSync(temporary, file);
}

test('defaults to separate history and rejects unknown modes', context => {
  const { root } = fixture(context);
  assert.equal(readMode(root), 'separate');
  assert.equal(writeMode(root, 'shared'), 'shared');
  assert.equal(readMode(root), 'shared');
  assert.throws(() => writeMode(root, 'merged'), /模式无效/);
});

test('shares the history directories, keeps the Lab history aside and restores it', context => {
  const { original, lab } = fixture(context);
  applyHistoryMode(lab, original, 'shared', { log: quiet });
  applyHistoryMode(lab, original, 'shared', { log: quiet });

  assert.deepEqual(fs.readdirSync(path.join(lab, 'conversations')), ['o.db']);
  assert.deepEqual(fs.readdirSync(path.join(lab, 'conversations.lab-local')), ['l.db']);
  // The original side gets empty directories, never the Lab's history.
  assert.deepEqual(fs.readdirSync(path.join(original, 'brain')), []);
  assert.ok(fs.lstatSync(path.join(lab, 'presence')).isSymbolicLink());
  // The summary database stays the Lab's own.
  assert.equal(fs.readFileSync(path.join(lab, 'conversation_summaries.db'), 'utf8'), 'lab index');
  assert.equal(fs.existsSync(path.join(original, 'conversation_summaries.db')), false);

  fs.writeFileSync(path.join(lab, 'conversations', 'new.db'), 'made in Lab');
  assert.ok(fs.existsSync(path.join(original, 'conversations', 'new.db')));

  applyHistoryMode(lab, original, 'separate', { log: quiet });
  assert.deepEqual(fs.readdirSync(path.join(lab, 'conversations')), ['l.db']);
  assert.equal(fs.existsSync(path.join(lab, 'conversations.lab-local')), false);
  assert.equal(fs.existsSync(path.join(lab, 'brain')), false);
  assert.deepEqual(fs.readdirSync(path.join(original, 'conversations')).sort(), ['new.db', 'o.db']);
});

function populateHistories(lab, original) {
  for (const rel of HISTORY) {
    for (const [directory, text] of [[lab, 'lab'], [original, 'original']]) {
      fs.mkdirSync(path.join(directory, rel), { recursive: true });
      fs.writeFileSync(path.join(directory, rel, 'fixture'), `${text}-${rel}`);
    }
  }
}

test('upgrades shared history to share complete projects and restores the Lab projects on separation', context => {
  const { lab, original, labProjects, originalProjects } = fixture(context);
  populateHistories(lab, original);
  for (const rel of HISTORY) {
    fs.renameSync(path.join(lab, rel), path.join(lab, `${rel}.lab-local`));
    fs.symlinkSync(path.join(original, rel), path.join(lab, rel), 'dir');
  }

  const originalProject = {
    id: 'original-project',
    name: 'Shared name',
    projectResources: { resources: [{ folderUri: 'file:///tmp/original-project' }] },
    settings: { shellSetupScript: 'export ORIGINAL=1', fileAccessPolicy: 'AGENT_SETTING_POLICY_ASK' },
  };
  const labProject = {
    id: 'lab-project',
    name: 'Shared name',
    projectResources: { resources: [{ folderUri: 'file:///tmp/lab-project' }] },
    settings: { shellSetupScript: 'export LAB=1', internetPolicy: 'AGENT_SETTING_POLICY_DENY' },
  };
  const originalDuplicate = { id: 'same-id', name: 'Original copy', settings: { shellSetupScript: 'original' } };
  const labDuplicate = { id: 'same-id', name: 'Lab copy', settings: { shellSetupScript: 'lab' } };
  writeProject(originalProjects, originalProject);
  writeProject(originalProjects, originalDuplicate);
  writeProject(labProjects, labProject);
  writeProject(labProjects, labDuplicate);

  applyHistoryMode(lab, original, 'shared', { log: quiet });
  applyHistoryMode(lab, original, 'shared', { log: quiet });

  assert.deepEqual(fs.readdirSync(originalProjects).sort(), ['lab-project.json', 'original-project.json', 'same-id.json']);
  assert.deepEqual(readProject(labProjects, 'original-project'), originalProject);
  assert.deepEqual(readProject(labProjects, 'same-id'), originalDuplicate);
  const mergedLabProject = readProject(originalProjects, 'lab-project');
  assert.notEqual(mergedLabProject.name.toLowerCase(), originalProject.name.toLowerCase());
  assert.deepEqual({ ...mergedLabProject, name: labProject.name }, labProject);
  for (const rel of HISTORY) assert.ok(fs.lstatSync(path.join(lab, rel)).isSymbolicLink());

  const changedInLab = {
    ...mergedLabProject,
    name: 'Changed in Lab',
    settings: { ...mergedLabProject.settings, shellSetupScript: 'export LAB=2' },
  };
  replaceProject(labProjects, changedInLab);
  assert.deepEqual(readProject(originalProjects, changedInLab.id), changedInLab);
  const changedInOriginal = {
    ...originalProject,
    name: 'Changed in original',
    settings: { ...originalProject.settings, shellSetupScript: 'export ORIGINAL=2' },
  };
  replaceProject(originalProjects, changedInOriginal);
  assert.deepEqual(readProject(labProjects, changedInOriginal.id), changedInOriginal);
  const createdInLab = { id: 'new-lab', name: 'New in Lab' };
  const createdInOriginal = { id: 'new-original', name: 'New in original' };
  writeProject(labProjects, createdInLab);
  writeProject(originalProjects, createdInOriginal);
  assert.deepEqual(readProject(originalProjects, createdInLab.id), createdInLab);
  assert.deepEqual(readProject(labProjects, createdInOriginal.id), createdInOriginal);

  applyHistoryMode(lab, original, 'separate', { log: quiet });
  assert.deepEqual(fs.readdirSync(labProjects).sort(), ['lab-project.json', 'same-id.json']);
  assert.deepEqual(readProject(labProjects, 'lab-project'), labProject);
  assert.deepEqual(readProject(labProjects, 'same-id'), labDuplicate);
  assert.deepEqual(readProject(originalProjects, changedInLab.id), changedInLab);
  assert.deepEqual(readProject(originalProjects, changedInOriginal.id), changedInOriginal);
  assert.deepEqual(readProject(originalProjects, createdInLab.id), createdInLab);
  assert.deepEqual(readProject(originalProjects, createdInOriginal.id), createdInOriginal);
});

test('rolls back a partially merged project library when its link cannot be installed', context => {
  const { lab, original, labProjects, originalProjects } = fixture(context);
  populateHistories(lab, original);
  const originalProject = { id: 'original-project', name: 'Original' };
  const labProject = { id: 'lab-project', name: 'Lab' };
  writeProject(originalProjects, originalProject);
  writeProject(labProjects, labProject);

  const rename = fs.renameSync;
  const mock = context.mock.method(fs, 'renameSync', (from, to) => {
    if (String(from).endsWith('projects.link') && to === labProjects) throw new Error('fixture project link denied');
    return rename(from, to);
  });
  assert.throws(() => applyHistoryMode(lab, original, 'shared', { log: quiet }), /fixture project link denied/);
  mock.mock.restore();

  assert.deepEqual(fs.readdirSync(originalProjects), ['original-project.json']);
  assert.deepEqual(readProject(originalProjects, originalProject.id), originalProject);
  assert.deepEqual(fs.readdirSync(labProjects), ['lab-project.json']);
  assert.deepEqual(readProject(labProjects, labProject.id), labProject);
  assert.equal(fs.existsSync(`${labProjects}.lab-local`), false);
  for (const rel of HISTORY) {
    assert.equal(fs.lstatSync(path.join(lab, rel)).isSymbolicLink(), false);
    assert.equal(fs.readFileSync(path.join(lab, rel, 'fixture'), 'utf8'), `lab-${rel}`);
  }
});

test('rolls back every directory when sharing fails partway through', context => {
  const { lab, original } = fixture(context);
  populateHistories(lab, original);
  const rename = fs.renameSync;
  const destination = path.join(lab, 'presence');
  const mock = context.mock.method(fs, 'renameSync', (from, to) => {
    if (String(from).endsWith('presence.link') && to === destination) throw new Error('fixture access denied');
    return rename(from, to);
  });
  assert.throws(() => applyHistoryMode(lab, original, 'shared', { log: quiet }), /fixture access denied/);
  mock.mock.restore();
  for (const rel of HISTORY) {
    const target = path.join(lab, rel);
    assert.equal(fs.lstatSync(target).isSymbolicLink(), false);
    assert.equal(fs.readFileSync(path.join(target, 'fixture'), 'utf8'), `lab-${rel}`);
    assert.equal(fs.existsSync(`${target}.lab-local`), false);
  }
  assert.equal(fs.readdirSync(lab).some(name => name.startsWith('.agy-history-')), false);
});

test('rolls back every directory when separating fails partway through', context => {
  const { lab, original } = fixture(context);
  populateHistories(lab, original);
  applyHistoryMode(lab, original, 'shared', { log: quiet });
  const rename = fs.renameSync;
  const backup = path.join(lab, 'presence.lab-local');
  const destination = path.join(lab, 'presence');
  const mock = context.mock.method(fs, 'renameSync', (from, to) => {
    if (from === backup && to === destination) throw new Error('fixture access denied');
    return rename(from, to);
  });
  assert.throws(() => applyHistoryMode(lab, original, 'separate', { log: quiet }), /fixture access denied/);
  mock.mock.restore();
  for (const rel of HISTORY) {
    const target = path.join(lab, rel);
    assert.equal(fs.lstatSync(target).isSymbolicLink(), true);
    assert.equal(fs.readFileSync(path.join(target, 'fixture'), 'utf8'), `original-${rel}`);
    assert.equal(fs.readFileSync(path.join(`${target}.lab-local`, 'fixture'), 'utf8'), `lab-${rel}`);
  }
  assert.equal(fs.readdirSync(lab).some(name => name.startsWith('.agy-history-')), false);
});

test('preserves the backup and reports its location when rollback also fails', context => {
  const { lab, original } = fixture(context);
  populateHistories(lab, original);
  const rename = fs.renameSync;
  const backup = path.join(lab, 'conversations.lab-local');
  const target = path.join(lab, 'conversations');
  const mock = context.mock.method(fs, 'renameSync', (from, to) => {
    if ((String(from).endsWith('presence.link') && to === path.join(lab, 'presence')) ||
        (from === backup && to === target)) throw new Error('fixture access denied');
    return rename(from, to);
  });
  assert.throws(() => applyHistoryMode(lab, original, 'shared', { log: quiet }), /回滚未完成.*中间文件保留在/);
  mock.mock.restore();
  assert.equal(fs.readFileSync(path.join(backup, 'fixture'), 'utf8'), 'lab-conversations');
  assert.equal(fs.readdirSync(lab).some(name => name.startsWith('.agy-history-')), true);
});

test('refuses to overwrite an existing Lab history backup', context => {
  const { lab, original } = fixture(context);
  const backup = path.join(lab, 'conversations.lab-local');
  fs.mkdirSync(backup);
  fs.writeFileSync(path.join(backup, 'existing'), 'previous history');
  assert.throws(() => applyHistoryMode(lab, original, 'shared', { log: quiet }), /已存在/);
  assert.equal(fs.readFileSync(path.join(lab, 'conversations', 'l.db'), 'utf8'), 'lab');
  assert.equal(fs.readFileSync(path.join(backup, 'existing'), 'utf8'), 'previous history');
});

test('restores a backup left after an interrupted switch to separate history', context => {
  const { lab, original } = fixture(context);
  populateHistories(lab, original);
  applyHistoryMode(lab, original, 'shared', { log: quiet });
  const interrupted = path.join(lab, 'presence.interrupted-link');
  fs.renameSync(path.join(lab, 'presence'), interrupted);
  applyHistoryMode(lab, original, 'separate', { log: quiet });
  for (const rel of HISTORY) {
    const target = path.join(lab, rel);
    assert.equal(fs.lstatSync(target).isSymbolicLink(), false);
    assert.equal(fs.readFileSync(path.join(target, 'fixture'), 'utf8'), `lab-${rel}`);
    assert.equal(fs.existsSync(`${target}.lab-local`), false);
  }
});

test('detects the original app by its own executable only', () => {
  const run = (status, stdout = '') => () => ({ status, stdout });
  assert.equal(originalRunning('darwin', run(0)), true);
  assert.equal(originalRunning('linux', run(1)), false);
  assert.equal(originalRunning('win32', run(0, '"Antigravity.exe","1234","Console"')), true);
  assert.equal(originalRunning('win32', run(0, 'INFO: No tasks are running')), false);
  assert.equal(originalRunning('darwin', () => ({ error: new Error('missing') })), false);
});

function externalDirectory(context) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-history-external-'));
  context.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return directory;
}

function linkDirectory(source, target) {
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.symlinkSync(source, target, process.platform === 'win32' ? 'junction' : 'dir');
  return fs.readlinkSync(target);
}

function linkState(target) {
  const entry = fs.lstatSync(target, { throwIfNoEntry: false });
  return !entry ? undefined : entry.isSymbolicLink() ? fs.readlinkSync(target) : null;
}

function assertLink(target, linkText, resolved) {
  const actual = linkState(target);
  assert.equal(actual, linkText, `expected an unchanged directory link at ${target}`);
  assert.equal(path.resolve(path.dirname(target), actual), resolved);
}

function assertAbsent(target) {
  assert.equal(fs.lstatSync(target, { throwIfNoEntry: false }), undefined, `expected no entry at ${target}`);
}

function historyStaging(lab) {
  return fs.readdirSync(lab).filter(name => name.startsWith('.agy-history-'));
}

for (const dangling of [false, true]) {
  test(`keeps an ${dangling ? 'absolute dangling' : 'absolute external'} history link on repeated separate startup`, context => {
    const { lab, original } = fixture(context);
    const owner = externalDirectory(context);
    const external = dangling ? path.join(owner, 'not-created') : owner;
    if (!dangling) fs.writeFileSync(path.join(external, 'user.db'), 'external history');
    const target = path.join(lab, 'brain');
    const linkText = linkDirectory(external, target);

    applyHistoryMode(lab, original, 'separate', { log: quiet });
    applyHistoryMode(lab, original, 'separate', { log: quiet });

    assertLink(target, linkText, external);
    assertAbsent(`${target}.lab-local`);
    if (dangling) assertAbsent(external);
    else assert.equal(fs.readFileSync(path.join(target, 'user.db'), 'utf8'), 'external history');
  });
}

test('keeps the native relative history link text and its meaning on repeated separate startup', context => {
  const { lab, original } = fixture(context);
  const external = path.join(path.dirname(lab), 'custom-dir');
  fs.mkdirSync(external);
  fs.writeFileSync(path.join(external, 'user.db'), 'relative history');
  const target = path.join(lab, 'brain');
  const relative = path.relative(path.dirname(target), external);
  try {
    fs.symlinkSync(relative, target, 'dir');
  } catch (error) {
    if (error.code !== 'EPERM' && error.code !== 'ENOTSUP') throw error;
    context.skip(`relative directory symlinks unavailable: ${error.code}`);
    return;
  }
  const linkText = fs.readlinkSync(target);
  assert.equal(path.isAbsolute(linkText), false);

  applyHistoryMode(lab, original, 'separate', { log: quiet });
  applyHistoryMode(lab, original, 'separate', { log: quiet });

  assertLink(target, linkText, external);
  assert.equal(fs.readFileSync(path.join(target, 'user.db'), 'utf8'), 'relative history');
  assertAbsent(`${target}.lab-local`);
});

test('does not move or unlink a user link with a relative readlink result', context => {
  const { lab, original } = fixture(context);
  const target = path.join(lab, 'brain');
  const relative = '../custom-dir';
  const external = path.resolve(path.dirname(target), relative);
  fs.mkdirSync(external);
  const { lstatSync, readlinkSync, renameSync, unlinkSync, rmSync } = fs;
  const mutations = [];
  let present = true;
  context.mock.method(fs, 'lstatSync', (file, options) =>
    file === target && present ? { isSymbolicLink: () => true } : lstatSync(file, options));
  context.mock.method(fs, 'readlinkSync', (file, options) =>
    file === target && present ? relative : readlinkSync(file, options));
  context.mock.method(fs, 'renameSync', (from, to) => {
    if (from !== target) return renameSync(from, to);
    mutations.push('rename');
    present = false;
  });
  context.mock.method(fs, 'unlinkSync', file => {
    if (file !== target) return unlinkSync(file);
    mutations.push('unlink');
    present = false;
  });
  context.mock.method(fs, 'rmSync', (file, options) => {
    if (file !== target) return rmSync(file, options);
    mutations.push('remove');
    present = false;
  });

  applyHistoryMode(lab, original, 'separate', { log: quiet });
  applyHistoryMode(lab, original, 'separate', { log: quiet });

  assert.deepEqual(mutations, []);
  assertLink(target, relative, external);
  assertAbsent(`${target}.lab-local`);
});

for (const kind of ['external history', 'dangling history', 'external projects', 'dangling projects']) {
  test(`backs up and restores a user-owned ${kind} link across history mode changes`, context => {
    const { lab, original, labProjects, originalProjects } = fixture(context);
    const owner = externalDirectory(context);
    const dangling = kind.startsWith('dangling');
    const projects = kind.endsWith('projects');
    const external = dangling ? path.join(owner, 'not-created') : owner;
    const target = projects ? labProjects : path.join(lab, 'brain');
    const source = projects ? originalProjects : path.join(original, 'brain');
    const backup = `${target}.lab-local`;
    const project = { id: 'custom-project', name: 'Custom project', settings: { shellSetupScript: 'echo custom' } };
    if (!dangling && projects) writeProject(external, project);
    const linkText = linkDirectory(external, target);
    const projectFile = path.join(originalProjects, `${project.id}.json`);
    const state = mode => {
      applyHistoryMode(lab, original, mode, { log: quiet });
      const link = linkState(target);
      return {
        mode, link: mode === 'shared' && link ? path.resolve(path.dirname(target), link) : link,
        backup: linkState(backup),
        project: projects && fs.existsSync(projectFile) ? readProject(originalProjects, project.id) : undefined,
      };
    };
    const merged = projects && !dangling ? project : undefined;
    const separate = { mode: 'separate', link: linkText, backup: undefined, project: merged };
    const shared = { mode: 'shared', link: source, backup: linkText, project: merged };

    assert.deepEqual(['separate', 'shared', 'shared', 'separate', 'separate'].map(state), [
      { ...separate, project: undefined }, shared, shared, separate, separate,
    ]);
    if (dangling) assertAbsent(external);
    if (projects && !dangling) assert.deepEqual(readProject(target, project.id), project);
  });
}

test('separate removes app-managed history and projects links even without backups', context => {
  const { lab, original, labProjects, originalProjects } = fixture(context);
  const source = path.join(original, 'brain');
  const target = path.join(lab, 'brain');
  const project = { id: 'original-project', name: 'Original project' };
  fs.mkdirSync(source);
  fs.writeFileSync(path.join(source, 'original.db'), 'original history');
  writeProject(originalProjects, project);
  linkDirectory(source, target);
  linkDirectory(originalProjects, labProjects);

  applyHistoryMode(lab, original, 'separate', { log: quiet });

  for (const managed of [target, labProjects]) {
    assertAbsent(managed);
    assertAbsent(`${managed}.lab-local`);
  }
  assert.equal(fs.readFileSync(path.join(source, 'original.db'), 'utf8'), 'original history');
  assert.deepEqual(readProject(originalProjects, project.id), project);
});

test('refuses to share a user history link when a Lab backup already exists', context => {
  const { lab, original } = fixture(context);
  const external = externalDirectory(context);
  const target = path.join(lab, 'brain');
  const backup = `${target}.lab-local`;
  const linkText = linkDirectory(external, target);
  fs.mkdirSync(backup);
  fs.writeFileSync(path.join(backup, 'saved.db'), 'existing backup');

  assert.throws(() => applyHistoryMode(lab, original, 'shared', { log: quiet }), /\u5df2\u5b58\u5728/u);
  assertLink(target, linkText, external);
  assert.equal(fs.lstatSync(backup).isDirectory(), true);
  assert.equal(fs.readFileSync(path.join(backup, 'saved.db'), 'utf8'), 'existing backup');
  assert.deepEqual(historyStaging(lab), []);
});

for (const failRollback of [false, true]) {
  const title = failRollback ? 'keeps and reports user link recovery material when rollback fails'
    : 'restores all user links and clears staging when sharing fails midway';
  test(title, context => {
    const { lab, original } = fixture(context);
    const external = externalDirectory(context);
    const missing = path.join(external, 'not-created');
    const brain = path.join(lab, 'brain');
    const annotations = path.join(lab, 'annotations');
    const brainLink = linkDirectory(external, brain);
    const annotationsLink = linkDirectory(missing, annotations);
    const installError = new Error('injected annotations link installation failure');
    const rollbackError = new Error('injected brain link restore failure');
    const { renameSync } = fs;
    let recovery;
    context.mock.method(fs, 'renameSync', (from, to) => {
      if (to === annotations && path.basename(from) === 'annotations.link') throw installError;
      if (failRollback && to === brain &&
          (from === `${brain}.lab-local` || path.basename(from) === 'brain.previous')) {
        recovery = from;
        throw rollbackError;
      }
      return renameSync(from, to);
    });

    let reported;
    assert.throws(() => applyHistoryMode(lab, original, 'shared', { log: quiet }), error => {
      reported = error.message;
      assert.ok(reported.includes(installError.message));
      return true;
    });
    assertLink(annotations, annotationsLink, missing);
    assertAbsent(`${annotations}.lab-local`);
    assert.equal(fs.readFileSync(path.join(lab, 'conversations', 'l.db'), 'utf8'), 'lab');
    assertAbsent(path.join(lab, 'conversations.lab-local'));
    if (failRollback) {
      assert.match(reported, /\u56de\u6eda\u672a\u5b8c\u6210.*\u4e2d\u95f4\u6587\u4ef6\u4fdd\u7559\u5728/u);
      assert.ok(reported.includes(rollbackError.message));
      const staging = historyStaging(lab);
      assert.equal(staging.length, 1);
      assert.ok(reported.includes(path.join(lab, staging[0])));
      assert.ok(recovery, 'expected a recovery move to fail');
      assertLink(recovery, brainLink, external);
      assertAbsent(brain);
    } else {
      assertLink(brain, brainLink, external);
      assertAbsent(`${brain}.lab-local`);
      assert.deepEqual(historyStaging(lab), []);
    }
  });
}
