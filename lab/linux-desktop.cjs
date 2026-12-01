'use strict';
const fs = require('node:fs/promises');
const path = require('node:path');
const { homedir } = require('node:os');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const actions = require('./menu-actions.cjs');

const DESKTOP_ID = 'com.local.agy-lab.desktop';
const HANDLER = 'x-scheme-handler/agy-lab';

function desktopEntry(executable) {
  if (!path.isAbsolute(executable) || /[\x00-\x1f\x7f]/.test(executable)) {
    throw new Error('Invalid Lab executable path for the desktop entry');
  }
  const command = '"' + executable.replace(/[%\\`"$]/g, char => char === '%' ? '%%' : '\\' + char)
    .replace(/\\/g, '\\\\') + '"';
  const shortcuts = actions.map(({ actionId, label, flag }) =>
    `[Desktop Action ${actionId}]\nName=${label}\nExec=${command} ${flag}\n`);
  return `[Desktop Entry]
Type=Application
Name=Antigravity Lab
Exec=${command} %u
Terminal=false
MimeType=${HANDLER};
Actions=${actions.map(action => action.actionId).join(';')};

${shortcuts.join('\n')}`;
}

async function registerDesktop({
  executable = process.execPath,
  dataHome = process.env.XDG_DATA_HOME || path.join(homedir(), '.local', 'share'),
  run = promisify(execFile),
} = {}) {
  const directory = path.join(dataHome, 'applications');
  const file = path.join(directory, DESKTOP_ID);
  const content = desktopEntry(executable);
  await fs.mkdir(directory, { recursive: true });
  const existing = await fs.readFile(file, 'utf8').catch(error => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (existing !== content) {
    const staging = await fs.mkdtemp(path.join(directory, '.agy-lab-'));
    try {
      const temporary = path.join(staging, DESKTOP_ID);
      await fs.writeFile(temporary, content);
      await fs.rename(temporary, file);
    } finally {
      await fs.rm(staging, { recursive: true, force: true });
    }
  }
  const options = { timeout: 5000 };
  const { stdout } = await run('xdg-mime', ['query', 'default', HANDLER], options);
  if (stdout.trim() !== DESKTOP_ID) await run('xdg-mime', ['default', DESKTOP_ID, HANDLER], options);
}

function createDesktopAction(handlers, launchArgs = process.argv) {
  const pending = new Set();
  let ready = false;

  function handle(args) {
    const action = actions.find(({ flag }) => args.includes(flag, 1));
    if (!action) return false;
    if (ready) handlers[action.actionId]();
    else pending.add(action.actionId);
    return true;
  }

  handle(launchArgs);
  return {
    handle,
    ready() {
      if (ready) return;
      ready = true;
      for (const id of pending) handlers[id]();
      pending.clear();
    },
  };
}

module.exports = { registerDesktop, createDesktopAction };
