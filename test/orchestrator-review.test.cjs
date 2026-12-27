'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const review = require('../lab/orchestrator-review.cjs');

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-review-cadence-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('normalizeInterval accepts only integers in 30..60', () => {
  for (const value of [30, 31, 45, 60, '30', ' 45 ', '60']) {
    const expected = typeof value === 'string' ? Number(value.trim()) : value;
    assert.equal(review.normalizeInterval(value), expected);
  }
  for (const bad of [29, 0, -1, 61, 100, 30.5, 45.2, '29', '61', '45.5', '', 'abc', null, undefined, true, false, NaN, Infinity, {}]) {
    assert.equal(review.normalizeInterval(bad), null, `expected rejection for ${JSON.stringify(bad)}`);
  }
  assert.equal(review.DEFAULT_INTERVAL, 30);
  assert.equal(review.MIN_INTERVAL, 30);
  assert.equal(review.MAX_INTERVAL, 60);
  assert.equal(review.RECOMMENDED_INTERVAL, 45);
});

test('readReviewInterval defaults to 30 and recovers from missing or corrupt files', t => {
  const dir = tempDir(t);
  assert.equal(review.readReviewInterval(dir), 30);

  fs.writeFileSync(path.join(dir, review.FILE_NAME), '{not json');
  assert.equal(review.readReviewInterval(dir), 30);

  fs.writeFileSync(path.join(dir, review.FILE_NAME), JSON.stringify({ interval: 25 }));
  assert.equal(review.readReviewInterval(dir), 30);

  fs.writeFileSync(path.join(dir, review.FILE_NAME), JSON.stringify({ interval: 75 }));
  assert.equal(review.readReviewInterval(dir), 30);

  fs.writeFileSync(path.join(dir, review.FILE_NAME), JSON.stringify({ interval: '45' }));
  assert.equal(review.readReviewInterval(dir), 45);
});

test('writeReviewInterval validates, persists atomically, and rejects out-of-range values', t => {
  const dir = tempDir(t);
  assert.equal(review.writeReviewInterval(dir, 45), 45);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, review.FILE_NAME), 'utf8')), { interval: 45 });
  assert.equal(review.readReviewInterval(dir), 45);

  assert.equal(review.writeReviewInterval(dir, '60'), 60);
  assert.equal(review.readReviewInterval(dir), 60);

  assert.equal(review.writeReviewInterval(dir, 30), 30);
  assert.equal(review.readReviewInterval(dir), 30);

  for (const bad of [29, 0, 61, 'abc', 45.5, null, false]) {
    assert.throws(() => review.writeReviewInterval(dir, bad), /30 至 60/);
  }
  assert.equal(review.readReviewInterval(dir), 30);
});

test('applyReviewIntervalEnv sets uppercase variable only above default 30 and strips stale casings', t => {
  const dir = tempDir(t);
  const env = {};
  assert.equal(review.applyReviewIntervalEnv(env, dir), 30);
  assert.deepEqual(env, {});

  review.writeReviewInterval(dir, 45);
  const withStale = { agy_lab_review_interval: '99', Agy_Lab_Review_Interval: '20', KEEP: '1' };
  assert.equal(review.applyReviewIntervalEnv(withStale, dir), 45);
  assert.deepEqual(withStale, { KEEP: '1', AGY_LAB_REVIEW_INTERVAL: '45' });

  const resetStale = { agy_lab_review_interval: '45' };
  review.writeReviewInterval(dir, 30);
  assert.equal(review.applyReviewIntervalEnv(resetStale, dir), 30);
  assert.deepEqual(resetStale, {});
});
