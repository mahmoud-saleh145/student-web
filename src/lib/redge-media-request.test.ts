import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';
import { RedgeMediaRoutes } from './redge-transport.ts';
import { registerRedgeMedia } from './redge-media-request.ts';
import type { RedgeQaEvent } from './redge-qa-trace.ts';

const origin = 'https://media.example/dash/video/generation';
const tracks = ['audio.mp4', 'video-480.mp4', 'video-720.mp4'];
const signed = (track: string, ticket: string, exp = 60) =>
  origin + '/' + track + '?tid=' + ticket + '&exp=' + exp + '&sig=fixture';

test('Shaka sends current Redge URLs on retries, quality changes, and seeks', { timeout: 5000 }, async () => {
  const requests: { track: string; ticket: string | null; range: string | null }[] = [];
  const manifests: string[] = [];
  let current: string | null = 'initial';
  let clock = 1000;
  let handle: (url: URL, request: RequestInit) => Promise<Response> = async () =>
    new Response(Uint8Array.of(1, 2), { status: 206 });
  const useFetch = (uri: string, request: RequestInit) => {
    const url = new URL(uri);
    requests.push({
      track: url.pathname.split('/').at(-1) ?? '',
      ticket: url.searchParams.get('tid'),
      range: new Headers(request.headers).get('Range'),
    });
    return handle(url, request);
  };
  // The UMD bundle needs browser globals. Use its real networking engine and
  // HTTP fetch plugin with a deterministic media gateway.
  const globals = globalThis as Record<string, unknown>;
  globals.window = globalThis;
  globals.self = globalThis;
  globals.document = {};
  const savedFetch = globalThis.fetch;
  globalThis.fetch = useFetch as typeof fetch;
  const shaka: typeof import('shaka-player') = createRequire(import.meta.url)('shaka-player');
  const engine = new shaka.net.NetworkingEngine();
  const routes = new RedgeMediaRoutes(() => current, async (id) => {
    manifests.push(id);
    return tracks.map((track) => signed(track, id));
  }, () => clock);
  routes.remember('initial', tracks.map((track) => signed(track, 'initial', 30)));
  const observed: RedgeQaEvent[] = [];
  const transport = registerRedgeMedia(shaka, routes, () => current, (event) => observed.push(event));
  const type = shaka.net.NetworkingEngine.RequestType.SEGMENT;
  engine.registerRequestFilter((requestType, request) => {
    if (requestType === type) request.uris = request.uris.map(transport.uri);
  });
  const request = (track: string, range: string) => {
    const req = shaka.net.NetworkingEngine.makeRequest([signed(track, 'initial', 30)], {
      ...shaka.net.NetworkingEngine.defaultRetryParameters(),
      baseDelay: 1,
      fuzzFactor: 0,
      maxAttempts: 2,
    });
    req.headers.Range = range;
    return engine.request(type, req);
  };
  const ok = () => new Response(Uint8Array.of(1, 2), { status: 206 });
  const deny = (reason: string) => new Response('', {
    status: 403, headers: { 'x-deny-reason': reason },
  });

  try {
    assert.equal((await request('video-480.mp4', 'bytes=0-1').promise).status, 206);
    handle = async (url) => {
      if (url.searchParams.get('tid') === 'initial') {
        current = 'renewed';
        throw new TypeError('temporary network failure');
      }
      return ok();
    };
    assert.equal((await request('audio.mp4', 'bytes=10-11').promise).status, 206);
    assert.deepEqual(requests.splice(0), [
      { track: 'video-480.mp4', ticket: 'initial', range: 'bytes=0-1' },
      { track: 'audio.mp4', ticket: 'initial', range: 'bytes=10-11' },
      { track: 'audio.mp4', ticket: 'renewed', range: 'bytes=10-11' },
    ]);
    assert.deepEqual(manifests, ['renewed']);

    // Two in-flight requests straddle the next rotation. The gateway may deny
    // the old route after its hard deadline or after its handoff closes.
    let arrived = 0;
    let release!: () => void;
    const inFlight = new Promise<void>((resolve) => { release = resolve; });
    handle = async (url) => {
      if (url.searchParams.get('tid') === 'renewed') {
        if (++arrived === 2) {
          current = 'latest';
          release();
        }
        await inFlight;
        return deny(url.pathname.endsWith('audio.mp4') ? 'expired' : 'ticket_unverifiable');
      }
      return ok();
    };
    await Promise.all([
      request('audio.mp4', 'bytes=100-101').promise,
      request('video-720.mp4', 'bytes=200-201').promise,
    ]);
    assert.deepEqual(manifests, ['renewed', 'latest']);
    for (const [track, range] of [['audio.mp4', 'bytes=100-101'], ['video-720.mp4', 'bytes=200-201']]) {
      assert.deepEqual(requests.filter((entry) => entry.track === track), [
        { track, ticket: 'renewed', range }, { track, ticket: 'latest', range },
      ]);
    }
    requests.length = 0;
    await request('video-480.mp4', 'bytes=500-501').promise;
    assert.deepEqual(requests.splice(0), [{ track: 'video-480.mp4', ticket: 'latest', range: 'bytes=500-501' }]);

    handle = async () => {
      current = 'next';
      return deny('bad_signature');
    };
    await assert.rejects(request('audio.mp4', 'bytes=510-511').promise);
    assert.equal(requests.splice(0).length, 1);

    handle = async () => {
      current = null;
      return deny('ticket_unverifiable');
    };
    await assert.rejects(request('audio.mp4', 'bytes=520-521').promise);
    assert.equal(requests.splice(0).length, 1);
    await assert.rejects(request('audio.mp4', 'bytes=530-531').promise);
    assert.equal(requests.length, 0);

    current = 'live';
    handle = async (url) => {
      current = url.searchParams.get('tid') === 'live' ? 'replacement' : 'third';
      return deny('expired');
    };
    await assert.rejects(request('audio.mp4', 'bytes=535-536').promise);
    assert.deepEqual(requests.splice(0).map((entry) => entry.ticket), ['live', 'replacement']);

    current = 'unexplained';
    handle = async () => {
      current = 'successor';
      return new Response('', { status: 403 });
    };
    await assert.rejects(request('audio.mp4', 'bytes=535-536').promise);
    assert.deepEqual(requests.splice(0).map((entry) => entry.ticket), ['unexplained']);
    assert.ok(observed.some((entry) => entry.phase === 'media-denied' &&
      entry.reason === 'missing' && entry.ticket === 'unexplained' && entry.current === 'successor'));
    assert.equal(observed.filter((entry) => entry.phase === 'media-retry-ok' && entry.ticket === 'latest').length, 2);

    current = 'before-abort';
    let entered!: () => void;
    let finish!: () => void;
    const fetching = new Promise<void>((resolve) => { entered = resolve; });
    const finishing = new Promise<void>((resolve) => { finish = resolve; });
    handle = async () => {
      entered();
      await finishing;
      return deny('ticket_unverifiable');
    };
    const canceled = request('video-720.mp4', 'bytes=536-537');
    const canceledResult = assert.rejects(canceled.promise);
    await fetching;
    current = 'after-abort';
    const aborted = canceled.abort();
    finish();
    await Promise.all([canceledResult, aborted]);
    assert.deepEqual(requests.splice(0).map((entry) => entry.ticket), ['before-abort']);

    current = 'expired';
    clock = 60_000;
    await assert.rejects(request('audio.mp4', 'bytes=540-541').promise);
    assert.equal(requests.length, 0);
  } finally {
    await engine.destroy();
    transport.unregister();
    globalThis.fetch = savedFetch;
    delete globals.window;
    delete globals.self;
    delete globals.document;
  }
});
