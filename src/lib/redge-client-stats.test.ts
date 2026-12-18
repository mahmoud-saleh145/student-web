import assert from 'node:assert/strict';
import test from 'node:test';
import { RedgeClientStats } from './redge-client-stats.ts';

test('reports counts and whole playing seconds since the last report, then resets', () => {
  const stats = new RedgeClientStats();
  assert.equal(stats.take(), null);
  stats.count('loads');
  stats.count('certificateRequests');
  stats.count('licenceRequests');
  for (let i = 0; i < 9; i++) stats.played(0.25);
  assert.deepEqual(stats.take(), {
    playingSeconds: 2, loads: 1, expiryReloads: 0, licenceRequests: 1, certificateRequests: 1, segmentRecoveries: 0,
  });
  stats.played(0.75); // carries the 0.25 left over
  assert.equal(stats.take()?.playingSeconds, 1);
  assert.equal(stats.take(), null);
});

test('ignores gaps that are not watching and clamps to the API bounds', () => {
  const stats = new RedgeClientStats();
  stats.played(30);
  stats.played(-1);
  stats.played(Number.NaN);
  assert.equal(stats.take(), null);
  for (let i = 0; i < 1000; i++) { stats.played(1); stats.count('expiryReloads'); }
  const report = stats.take()!;
  assert.equal(report.playingSeconds, 900);
  assert.equal(report.expiryReloads, 50);
});

test('reports a fatal error by its Shaka name only', () => {
  const stats = new RedgeClientStats();
  stats.failed('not a code');
  assert.equal(stats.take(), null);
  stats.failed('LICENSE_REQUEST_FAILED');
  assert.deepEqual(stats.take(), {
    playingSeconds: 0, loads: 0, expiryReloads: 0, licenceRequests: 0, certificateRequests: 0, segmentRecoveries: 0,
    fatal: 'LICENSE_REQUEST_FAILED',
  });
});
