import assert from 'node:assert/strict';
import test from 'node:test';
import { allowRedgeLicenseRecovery, redgeProxyRoutes, unwrapRedgeResponse, wrapRedgeChallenge } from './redge-transport.ts';
import { REDGE_DIAGNOSTIC_ACTIVE, REDGE_DIAGNOSTIC_VIDEO, redgeDiagnosticId, redgeHttpFailure, redgeResponseMetadata } from './redge-diagnostic.ts';

test('production diagnostic targets the legacy preview and expires automatically', () => {
  assert.equal(REDGE_DIAGNOSTIC_VIDEO, 'cmv1inl46000beh01a2xe4ele');
  assert.equal(REDGE_DIAGNOSTIC_ACTIVE(Date.parse('2026-12-10T23:59:59Z')), true);
  assert.equal(REDGE_DIAGNOSTIC_ACTIVE(Date.parse('2026-12-11T00:00:00Z')), false);
});

test('Redge HTTP diagnostics report only status and request type for direct and wrapped failures', () => {
  const error = { code: 1001, data: ['private URI', 403, 'private body', { authorization: 'secret' }, 1] };
  assert.deepEqual(redgeHttpFailure(error), { status: 403, requestType: 1 });
  assert.deepEqual(redgeHttpFailure({ code: 6007, data: [error] }), { status: 403, requestType: 1 });
  assert.deepEqual(redgeHttpFailure({ code: 1001, data: ['', 999, '', {}, 'license'] }), { status: null, requestType: null });
});

test('Redge diagnostics retain only bounded response metadata and validated request IDs', () => {
  const id = '12345678-1234-4123-8123-123456789abc';
  assert.equal(redgeDiagnosticId(id), id);
  assert.equal(redgeDiagnosticId('https://secret.example/?token=secret'), undefined);
  assert.deepEqual(redgeResponseMetadata(200, 'application/json; charset=utf-8', 512), {
    status: 200, contentType: 'json', bytes: 512,
  });
  assert.deepEqual(redgeResponseMetadata(undefined, 'secret-format; token=secret', -1), {
    status: null, contentType: 'other', bytes: null,
  });
});

test('license expiry recovery requires a live grant and cannot loop across quick rotations', () => {
  const now = 40_000;
  const grant = { ticketId: 'current', expiresAt: new Date(now + 20_000).toISOString() };
  assert.equal(allowRedgeLicenseRecovery(grant, null, now), true);
  assert.equal(allowRedgeLicenseRecovery(null, null, now), false);
  assert.equal(allowRedgeLicenseRecovery({ ...grant, expiresAt: new Date(now).toISOString() }, null, now), false);
  assert.equal(allowRedgeLicenseRecovery(grant, { ticketId: 'current', startedAt: 0 }, now), false);
  assert.equal(allowRedgeLicenseRecovery(grant, { ticketId: 'past', startedAt: now - 9_999 }, now), false);
  assert.equal(allowRedgeLicenseRecovery(grant, { ticketId: 'past', startedAt: now - 10_000 }, now), true);
});

test('Redge proxy paths only accept ticket and video identifiers', () => {
  assert.deepEqual(redgeProxyRoutes('ticket_1', 'video-1'), {
    manifest: '/api/proxy/playback/tickets/ticket_1/dash/video-1/manifest.mpd',
    license: '/api/proxy/playback/tickets/ticket_1/widevine',
  });
  assert.throws(() => redgeProxyRoutes('../admin', 'video-1'));
});

test('Redge distinguishes certificate and license challenges and preserves bytes', () => {
  assert.deepEqual(JSON.parse(wrapRedgeChallenge(Uint8Array.of(0, 255).buffer, 'v')), {
    videoId: 'v', kind: 'certificate', payload: 'AP8=',
  });
  assert.equal(JSON.parse(wrapRedgeChallenge(new ArrayBuffer(50), 'v')).kind, 'license');
  assert.equal(JSON.parse(wrapRedgeChallenge(Uint8Array.of(42, 0, 255, 42).subarray(1, 3), 'v')).payload, 'AP8=');
  assert.throws(() => wrapRedgeChallenge(new ArrayBuffer(0), 'v'));
});

test('Redge only unwraps successful envelopes', () => {
  const encode = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).buffer;
  assert.deepEqual(new Uint8Array(unwrapRedgeResponse(
    encode({ success: true, data: { payload: 'AP8=' } }), 'payload',
  )), Uint8Array.of(0, 255));
  assert.equal(new TextDecoder().decode(unwrapRedgeResponse(
    encode({ success: true, data: { manifest: '<MPD/>' } }), 'manifest',
  )), '<MPD/>');
  assert.throws(() => unwrapRedgeResponse(encode({ success: false }), 'payload'));
});

test('decodes certificate and content-license JSON responses from byte views', () => {
  const fixtures = [
    { payload: 'AP8=', bytes: [0, 255] },
    { payload: 'AQJ/gP8=', bytes: [1, 2, 127, 128, 255] },
  ];
  for (const { payload, bytes } of fixtures) {
    const json = new TextEncoder().encode(JSON.stringify({ success: true, data: { payload } }));
    const received = new Uint8Array(json.length + 2).fill(255);
    received.set(json, 1);
    const view = new DataView(received.buffer, 1, json.length);
    assert.deepEqual(Array.from(new Uint8Array(unwrapRedgeResponse(view, 'payload'))), bytes);
  }
});

test('refuses empty, malformed, and wrong-shape HTTP 200 response bodies', () => {
  for (const body of [
    '',
    '<html>Unexpected gateway response</html>',
    '{"success":true,"data":{}}',
    '{"success":true,"data":{"payload":""}}',
    '{"success":true,"data":{"payload":"!invalid!"}}',
    '{"success":true,"payload":"AP8="}',
  ]) {
    assert.throws(() => unwrapRedgeResponse(new TextEncoder().encode(body), 'payload'));
  }
});

test('coalesces media refresh after a short-lived ticket rotates without changing the media object', async () => {
  const { RedgeMediaRoutes } = await import('./redge-transport.ts');
  let now = 1000;
  let ticketId = 'old';
  let loads = 0;
  const media = (ticket: string, exp: number, object = 'video-480.mp4') =>
    'https://media.example/dash/v/g/' + object + '?tid=' + ticket + '&exp=' + exp + '&sig=test';
  const routes = new RedgeMediaRoutes(
    () => ticketId,
    async () => { loads++; return [media('new', 4)]; },
    () => now,
  );
  routes.remember('old', [media('old', 2)]);
  assert.deepEqual(await routes.media([media('old', 2)]), [media('old', 2)]);
  now = 2000;
  ticketId = 'new';
  const results = await Promise.all([routes.media([media('old', 2)]), routes.media([media('old', 2)])]);
  assert.deepEqual(results, [[media('new', 4)], [media('new', 4)]]);
  assert.equal(loads, 1);
  await assert.rejects(routes.media([media('old', 2, 'video-720.mp4')]));
  now = 4000;
  await assert.rejects(routes.media([media('old', 2)]));
});

test('refuses a manifest refreshed for a superseded ticket and never substitutes another generation', async () => {
  const { RedgeMediaRoutes } = await import('./redge-transport.ts');
  let ticketId = 'new';
  const original = 'https://media.example/dash/v/g/video-480.mp4?tid=old&exp=2&sig=test';
  const later = 'https://media.example/dash/v/other/video-480.mp4?tid=latest&exp=4&sig=test';
  const routes = new RedgeMediaRoutes(() => ticketId, async (id) => {
    if (id === 'new') ticketId = 'latest';
    return [later];
  }, () => 2000);
  await assert.rejects(routes.media([original]));
  await assert.rejects(routes.media([original]));
});

test('denies a revoked ticket after its manifest request has started', async () => {
  const { RedgeMediaRoutes } = await import('./redge-transport.ts');
  let active: string | null = 'new';
  const old = 'https://media.example/dash/v/g/audio.mp4?tid=old&exp=2&sig=test';
  const next = 'https://media.example/dash/v/g/audio.mp4?tid=new&exp=4&sig=test';
  const routes = new RedgeMediaRoutes(() => active, async () => {
    active = null;
    return [next];
  }, () => 2000);
  await assert.rejects(routes.media([old]));
});

test('cannot adopt a response bound to a different ticket or use an alternate origin', async () => {
  const { RedgeMediaRoutes } = await import('./redge-transport.ts');
  const next = 'https://media.example/dash/v/g/audio.mp4?tid=new&exp=4&sig=test';
  const routes = new RedgeMediaRoutes(() => 'new', async () => [next], () => 1000);
  assert.throws(() => routes.remember('new', [next.replace('tid=new', 'tid=other')]));
  await assert.rejects(routes.media([next.replace('media.example', 'other.example')]));
});
