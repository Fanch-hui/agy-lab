'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { storageWarning } = require('../lab/linux-storage-warning.cjs');

test('warns for basic_text even before saving, and for legacy ciphertext after enabling a keyring', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-storage-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  assert.equal(storageWarning('basic_text', directory), 'basic_text');
  assert.equal(storageWarning('gnome_libsecret', directory), undefined);
  const files = {
    'model-connections.json': blob => [{}, { key: blob }],
    'google-accounts.json': blob => ({ version: 1, encrypted: blob }),
    'chatgpt-siwc.json': blob => ({ version: 1, encrypted: blob }),
    'chatgpt-siwc-01234567-89ab-4def-8123-0123456789ab.json': blob => ({ version: 1, encrypted: blob }),
  };
  for (const [name, envelope] of Object.entries(files)) {
    const file = path.join(directory, name);
    const save = prefix => fs.writeFileSync(file, JSON.stringify(envelope(Buffer.from(prefix + 'fixture').toString('base64'))));
    save('v10');
    assert.equal(storageWarning('gnome_libsecret', directory), 'legacy', name);
    save('v11');
    assert.equal(storageWarning('gnome_libsecret', directory), undefined, name);
  }
});
