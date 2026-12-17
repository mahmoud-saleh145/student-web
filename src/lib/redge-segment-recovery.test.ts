import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  createRestoreRetry,
  createSegmentRecovery,
  isTransientLicenceFailure,
  isTransientRestoreFailure,
  REDGE_TICKET_UNAVAILABLE,
  isTransientSegmentFailure,
  SEGMENT_RECOVERY_LIMIT,
  SEGMENT_RECOVERY_WINDOW_MS,
} from './redge-segment-recovery.ts';

// Shaka 4.11.7 layouts (lib/net/http_plugin_utils.js, http_fetch_plugin.js):
//   BAD_HTTP_STATUS 1001: [uri, status, responseText, headers, requestType, responseURI]
//   HTTP_ERROR      1002: [uri, error, requestType]
//   TIMEOUT         1003: [uri, requestType]
// Category NETWORK = 1; RequestType MANIFEST = 0, SEGMENT = 1, LICENSE = 2.
const badStatus = (status: number, requestType = 1) =>
  ({ category: 1, code: 1001, data: ['redge-media-1://object/x', status, '', {}, requestType, ''] });

test('a gateway 503 on a media segment is transient (the production failure)', () => {
  assert.equal(isTransientSegmentFailure(badStatus(503)), true);
});

test('other temporary segment answers are transient', () => {
  for (const status of [429, 500, 502, 504]) assert.equal(isTransientSegmentFailure(badStatus(status)), true, String(status));
  assert.equal(isTransientSegmentFailure({ category: 1, code: 1002, data: ['u', new Error('net'), 1] }), true);
  assert.equal(isTransientSegmentFailure({ category: 1, code: 1003, data: ['u', 1] }), true);
});

test('authorization refusals are never treated as transient', () => {
  // 401/403 are the gateway's decisions (expired, revoked, bad signature,
  // quality ceiling). They must stay fatal so a refused grant is not retried.
  for (const status of [400, 401, 403, 404, 410, 416]) {
    assert.equal(isTransientSegmentFailure(badStatus(status)), false, String(status));
  }
});

test('manifest and licence failures are out of scope', () => {
  assert.equal(isTransientSegmentFailure(badStatus(503, 0)), false);
  assert.equal(isTransientSegmentFailure(badStatus(503, 2)), false);
  assert.equal(isTransientSegmentFailure({ category: 1, code: 1003, data: ['u', 2] }), false);
  assert.equal(isTransientSegmentFailure({ category: 1, code: 1002, data: ['u', new Error('net'), 0] }), false);
});

test('non-network and malformed errors are not transient', () => {
  assert.equal(isTransientSegmentFailure({ category: 6, code: 6007, data: [badStatus(503)] }), false);
  assert.equal(isTransientSegmentFailure({ category: 3, code: 3016, data: [] }), false);
  assert.equal(isTransientSegmentFailure({ category: 1, code: 1001 }), false);
  assert.equal(isTransientSegmentFailure(null), false);
  assert.equal(isTransientSegmentFailure(undefined), false);
});

test('recovery is bounded per rolling window with growing delays', () => {
  let now = 0;
  const recovery = createSegmentRecovery(() => now);
  assert.equal(SEGMENT_RECOVERY_LIMIT, 3);
  assert.deepEqual([recovery.next(), recovery.next(), recovery.next()], [1, 2, 4]);
  // A gateway that keeps failing ends in the normal reload message.
  assert.equal(recovery.next(), null);
  now += 10_000;
  assert.equal(recovery.next(), null);
});

test('the budget refills only as old attempts leave the window', () => {
  let now = 0;
  const recovery = createSegmentRecovery(() => now);
  recovery.next();
  now = 20_000; recovery.next();
  now = 40_000; recovery.next();
  now = SEGMENT_RECOVERY_WINDOW_MS - 1;
  assert.equal(recovery.next(), null);
  now = SEGMENT_RECOVERY_WINDOW_MS;
  // The first attempt has aged out; two remain in the window.
  assert.equal(recovery.next(), 4);
  assert.equal(recovery.next(), null);
});

test('an isolated failure much later gets the short delay again', () => {
  let now = 0;
  const recovery = createSegmentRecovery(() => now);
  recovery.next();
  now = 10 * 60_000;
  assert.equal(recovery.next(), 1);
});

test('the player routes transient segment failures through the bounded recovery before any fatal message', async () => {
  const { readFile } = await import('node:fs/promises');
  const source = await readFile(new URL('../components/protection/DrmVideo.tsx', import.meta.url), 'utf8');
  const listener = source.indexOf("player.addEventListener('error', (event: unknown)");
  assert.ok(listener > 0, 'player error listener not found');
  const body = source.slice(listener);
  const check = body.indexOf('isTransientSegmentFailure(detail)');
  const fatal = body.indexOf('setFatal(');
  assert.ok(check > 0 && fatal > check, 'transient check must come before setFatal');
  const branch = body.slice(body.lastIndexOf('if (', check), fatal);
  assert.match(branch, /redgeVideoId && redgeLoaded && isTransientSegmentFailure\(detail\)/);
  assert.match(branch, /segmentRecovery\.next\(\)/);
  assert.match(branch, /if \(!detail\?\.handled\) player\.retryStreaming\(delay\)/);
  assert.match(source, /const segmentRecovery = createSegmentRecovery\(\);/);
});

// --- Expiry-reload retry (incident: "Protected playback could not resume") ---
// Category NETWORK = 1; REQUEST_FILTER_ERROR = 1006 with data [thrownError].

test('a temporary failure of the expiry reload is retried, not fatal', () => {
  // The reload's manifest goes through the same API whose slowness produced
  // the segment 503s just before the incident.
  assert.equal(isTransientRestoreFailure(badStatus(503, 0)), true);
  assert.equal(isTransientRestoreFailure(badStatus(504, 0)), true);
  assert.equal(isTransientRestoreFailure({ category: 1, code: 1003, data: ['u', 0] }), true);
  assert.equal(isTransientRestoreFailure({ category: 1, code: 1002, data: ['u', new Error('net'), 0] }), true);
  // The request filter found no live grant yet (renewal still in flight or
  // throttled): the filter stays the gate on every retry.
  assert.equal(isTransientRestoreFailure(
    { category: 1, code: 1006, data: [new Error(REDGE_TICKET_UNAVAILABLE)] }), true);
  assert.equal(isTransientRestoreFailure(new Error(REDGE_TICKET_UNAVAILABLE)), true);
});

test('a refused or malformed expiry reload stays fatal', () => {
  for (const status of [400, 401, 403, 404]) {
    assert.equal(isTransientRestoreFailure(badStatus(status, 0)), false, String(status));
  }
  assert.equal(isTransientRestoreFailure(
    { category: 1, code: 1006, data: [new Error('Invalid playback route')] }), false);
  assert.equal(isTransientRestoreFailure(new Error('Playback manifest has no ticket')), false);
  assert.equal(isTransientRestoreFailure({ category: 6, code: 6007, data: [] }), false);
  assert.equal(isTransientRestoreFailure(null), false);
});

test('the expiry reload is retried at most twice, with growing delays', () => {
  const retry = createRestoreRetry();
  assert.deepEqual([retry.next(), retry.next(), retry.next(), retry.next()], [1000, 2000, null, null]);
});

// --- Licence failure during an expiry reload ---
// LICENSE_REQUEST_FAILED (category DRM 6, code 6007) carries the network error as data[0].
const licenceFailed = (inner: unknown) => ({ category: 6, code: 6007, data: [inner] });

test('a temporary licence failure during the expiry reload is retried', () => {
  assert.equal(isTransientLicenceFailure(licenceFailed(badStatus(503, 2))), true);
  assert.equal(isTransientLicenceFailure(licenceFailed({ category: 1, code: 1003, data: ['u', 2] })), true);
  assert.equal(isTransientLicenceFailure(licenceFailed(
    { category: 1, code: 1006, data: [new Error(REDGE_TICKET_UNAVAILABLE)] })), true);
});

test('a refused or rejected licence during the expiry reload stays fatal', () => {
  for (const status of [400, 401, 403, 404]) {
    assert.equal(isTransientLicenceFailure(licenceFailed(badStatus(status, 2))), false, String(status));
  }
  // The CDM rejecting a delivered licence is never retried.
  assert.equal(isTransientLicenceFailure({ category: 6, code: 6008, data: [] }), false);
  assert.equal(isTransientLicenceFailure(licenceFailed(null)), false);
  assert.equal(isTransientLicenceFailure(badStatus(503, 2)), false);
  assert.equal(isTransientLicenceFailure(undefined), false);
});
