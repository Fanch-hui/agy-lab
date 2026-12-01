'use strict';

// Desktop ChatGPT accounts, encrypted with Electron safeStorage in the Lab data directory.
const { createSiwcAccounts } = require('./siwc-accounts.cjs');

let singleton;
function defaults() {
  if (!singleton) {
    const { app, safeStorage } = require('electron');
    singleton = createSiwcAccounts({ directory: app.getPath('userData'), encryption: {
      isAvailable: () => safeStorage.isEncryptionAvailable(), encrypt: s => safeStorage.encryptString(s), decrypt: b => safeStorage.decryptString(b),
    } });
  }
  return singleton;
}
module.exports = Object.fromEntries(['list', 'add', 'signIn', 'setActive', 'remove', 'getAccessToken']
  .map(key => [key, (...args) => defaults()[key](...args)]));
