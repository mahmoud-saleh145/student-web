import { expect, test, type BrowserContext, type Page, type Request } from '@playwright/test';

/**
 * The web player against a stand-in backend, in real Chrome with Widevine.
 *
 * PUBLIC TEST CONTENT ONLY: Google's Shaka demo "Sintel" and Google's Widevine
 * test proxy. No Gumlet, R2, lecture, account or backend is involved.
 */

const EXPECT = (process.env.PLAYBACK_EXPECT_MODE ?? 'legacy') as 'legacy' | 'session';
const MANIFEST = 'https://storage.googleapis.com/shaka-demo-assets/sintel-widevine/dash.mpd';
const LICENSE = 'https://cwip-shaka-proxy.appspot.com/no_auth';
const VIDEO_ID = 'vid-e2e';
const USER = { id: 'stu-e2e-1', fullName: 'E2E Student', phone: '01000000000' };

type Call = { method: string; path: string; body: unknown; at: number };

function ticketFor(n: number, ttlSeconds = 300) {
  return {
    ticketId: `tk-${n}`,
    // A renewed ticket carries DIFFERENT URLs, as the real backend's would. If
    // the page handed them to the player, it would reload - which is what the
    // test is watching for.
    manifestUrl: n === 0 ? MANIFEST : `${MANIFEST}?renewed=${n}`,
    playbackHeaders: {},
    drm: { scheme: 'widevine', licenseUrl: n === 0 ? LICENSE : `${LICENSE}?renewed=${n}`, certificateUrl: null, licenseHeaders: {} },
    embedUrl: null,
    watermark: { primary: 'E2E Student', secondary: 'ID: e2e', sessionTag: 'e2e', opacity: 0.3, moveIntervalSeconds: 20 },
    captions: [],
    expiresAt: new Date(Date.now() + ttlSeconds * 1000).toISOString(),
    ttlSeconds,
    resumePositionSeconds: 0,
    streamSessionId: 'stream-e2e',
    heartbeatIntervalSeconds: 10,
  };
}

async function signIn(context: BrowserContext, baseURL: string) {
  const url = new URL(baseURL);
  const profile = encodeURIComponent(
    JSON.stringify({ ...USER, role: 'STUDENT', status: 'ACTIVE', avatarUrl: null }),
  );
  await context.addInitScript(() => {
    try {
      localStorage.setItem('edu-web-language', JSON.stringify({ state: { language: 'en' }, version: 0 }));
    } catch {
      /* ignore */
    }
  });
  await context.addCookies([
    { name: 'edu_at', value: 'test-access', domain: url.hostname, path: '/' },
    { name: 'edu_rt', value: 'test-refresh', domain: url.hostname, path: '/' },
    { name: 'edu_pf', value: profile, domain: url.hostname, path: '/' },
  ]);
}

type BeatPlan = { delayMs?: number; rotate?: boolean | 'due'; status?: number | null; terminate?: string };

/** Stand-in backend. `terminateOnBeat` makes that heartbeat answer with a stop. */
async function serve(
  page: Page,
  options: {
    terminateOnBeat?: number;
    terminateReason?: string;
    /** Answer that heartbeat with an HTTP error, as the proxy would relay it. */
    errorOnBeat?: { beat: number; status: number; code: string; when?: () => boolean };
    redgeManifest?: string;
    /** HTTP status to answer the Redge manifest with, or null to serve it. */
    manifestStatus?: () => number | null;
    /** HTTP status to answer a Redge LICENCE (not certificate) request with, or null to serve it. */
    licenseStatus?: () => number | null;
    /**
     * Per-heartbeat behaviour, read when each heartbeat arrives: hold it for
     * `delayMs`, answer with an HTTP `status`, or answer 200 without rotating
     * (the real server rotates only a ticket within two heartbeats of expiry,
     * which is what `rotate: 'due'` does), or end the ticket with `terminate`.
     */
    heartbeat?: () => BeatPlan;
    /** Lifetime of every ticket issued from now on (default 300 s). */
    ttlSeconds?: () => number;
  } = {},
) {
  const calls: Call[] = [];
  const stats = { beatsInFlight: 0, maxBeatsInFlight: 0, rotations: 0 };
  let issued = 0;
  let beats = 0;
  let resumePosition = 0;
  const videoId = options.redgeManifest ? 'sintel-fixture' : VIDEO_ID;
  /** Server-side (Node clock) expiry of every ticket handed out. */
  const expiries = new Map<string, number>();
  const grant = (n: number) => {
    const ticket = ticketFor(n, options.ttlSeconds?.());
    expiries.set(ticket.ticketId, Date.parse(ticket.expiresAt));
    return options.redgeManifest
      ? { ...ticket, resumePositionSeconds: resumePosition, drm: { ...ticket.drm, licenseTransport: 'redge-proxy' } }
      : ticket;
  };
  await page.route('**/api/proxy/**', async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    const path = url.pathname.replace(/^.*\/api\/proxy\//, '');
    let body: unknown;
    try {
      body = req.postDataJSON();
    } catch {
      body = undefined;
    }
    calls.push({ method: req.method(), path, body, at: Date.now() });
    const ok = (data: unknown) => route.fulfill({ status: 200, contentType: 'application/json', json: { success: true, data } });

    if (path === 'auth/me') return ok({ ...USER, role: 'STUDENT', status: 'ACTIVE', avatarUrl: null });
    if (path === `lessons/by-video/${videoId}`) {
      return ok({
        id: 'lesson-e2e',
        courseId: 'course-e2e',
        title: 'Sintel (public demo)',
        video: { id: videoId },
        progress: null,
        nextVideoId: null,
      });
    }
    if (path === `playback/videos/${videoId}/ticket`) return ok(grant(issued++ === 0 ? 0 : 100 + issued));
    if (path === `playback/videos/${videoId}/allowance`) return ok({ used: 0, limit: 3, remaining: 3 });
    const manifest = /^playback\/tickets\/(tk-\d+)\/dash\/sintel-fixture\/manifest\.mpd$/.exec(path);
    if (options.redgeManifest && manifest) {
      const status = options.manifestStatus?.() ?? null;
      if (status !== null) {
        return route.fulfill({ status, contentType: 'application/json', json: { success: false, error: { code: 'E2E', message: 'E2E' } } });
      }
      return ok({ manifest: options.redgeManifest.replace(/<BaseURL>([^<]+)<\/BaseURL>/g, (_, relative: string) => {
        const signed = new URL(relative, MANIFEST);
        signed.searchParams.set('tid', manifest[1]!);
        signed.searchParams.set('sig', 'browser-test');
        signed.searchParams.set('exp', String(Math.floor(expiries.get(manifest[1]!)! / 1000)));
        return `<BaseURL>${signed.href.replaceAll('&', '&amp;')}</BaseURL>`;
      }) });
    }
    if (options.redgeManifest && /^playback\/tickets\/tk-\d+\/widevine$/.test(path)) {
      // The public demo keys are licensed only by the public demo endpoint.
      const request = body as { payload?: string };
      // A certificate request is a 2-byte challenge; only licences can fail here.
      const isLicence = Buffer.from(request.payload ?? '', 'base64').byteLength >= 50;
      const status = isLicence ? options.licenseStatus?.() ?? null : null;
      if (status !== null) {
        return route.fulfill({ status, contentType: 'application/json', json: { success: false, error: { code: 'E2E', message: 'E2E' } } });
      }
      const response = await page.request.post(LICENSE, {
        data: Buffer.from(request.payload ?? '', 'base64'),
        headers: { 'content-type': 'application/octet-stream' },
      });
      return response.ok() ? ok({ payload: (await response.body()).toString('base64') }) : route.fulfill({ status: 502 });
    }
    const hb = /^playback\/tickets\/([^/]+)\/heartbeat$/.exec(path);
    if (hb) {
      beats += 1;
      const error = options.errorOnBeat;
      if (error && (error.when ? beats >= error.beat && error.when() : beats === error.beat)) {
        const { status, code } = error;
        return route.fulfill({
          status,
          contentType: 'application/json',
          json: { success: false, error: { code, message: code }, code, message: code },
        });
      }
      if (options.terminateOnBeat === beats) {
        return ok({ ok: false, terminate: { reason: options.terminateReason ?? 'Session revoked' } });
      }
      resumePosition = Math.max(resumePosition, (body as { positionSeconds?: number })?.positionSeconds ?? 0);
      const plan = options.heartbeat?.() ?? {};
      stats.beatsInFlight += 1;
      stats.maxBeatsInFlight = Math.max(stats.maxBeatsInFlight, stats.beatsInFlight);
      try {
        if (plan.delayMs) await new Promise((resolve) => setTimeout(resolve, plan.delayMs));
        if (plan.status) {
          return await route.fulfill({
            status: plan.status,
            contentType: 'application/json',
            json: { success: false, error: { code: 'PLAYBACK_DENIED', message: 'E2E' } },
          });
        }
        if (plan.terminate) return await ok({ ok: false, terminate: { reason: plan.terminate } });
        const due = (expiries.get(hb[1]!) ?? 0) - Date.now() < 2 * 10_000;
        if (plan.rotate === false || (plan.rotate === 'due' && !due)) return await ok({ ok: true, terminate: null, ticket: null });
        stats.rotations += 1;
        return await ok({ ok: true, terminate: null, ticket: grant(beats) });
      } finally {
        stats.beatsInFlight -= 1;
      }
    }
    if (path === 'progress') return ok({});
    if (/^playback\/tickets\//.test(path) && req.method() === 'DELETE') return ok({ ok: true });
    return ok({});
  });
  return Object.assign(calls, { stats, expiries });
}

function watchLicenceAndManifest(page: Page) {
  const seen = { licence: 0, manifest: 0, renewedUrlsUsed: 0 };
  page.on('request', (r: Request) => {
    const u = r.url();
    if (u.startsWith(LICENSE) && r.method() === 'POST') seen.licence += 1;
    if (u.startsWith(MANIFEST)) seen.manifest += 1;
    if (u.includes('renewed=')) seen.renewedUrlsUsed += 1;
  });
  return seen;
}

/** Waits until Chrome's Widevine component is installed (first run of a fresh profile). */
async function ensureWidevine(page: Page) {
  await page.goto('/favicon.ico').catch(() => undefined);
  await page.waitForFunction(
    async () => {
      try {
        await navigator.requestMediaKeySystemAccess('com.widevine.alpha', [
          { initDataTypes: ['cenc'], videoCapabilities: [{ contentType: 'video/mp4; codecs="avc1.42E01E"' }] },
        ]);
        return true;
      } catch {
        return false;
      }
    },
    undefined,
    { timeout: 120_000, polling: 2_000 },
  );
}

async function startPlaying(page: Page) {
  const video = page.locator('video').first();
  await expect(video).toBeAttached();
  await page.waitForFunction(() => {
    const v = document.querySelector('video');
    return !!v && v.readyState >= 2;
  });
  await page.evaluate(async () => {
    const v = document.querySelector('video') as HTMLVideoElement & { __e2eMark?: string };
    v.muted = true;
    v.__e2eMark = 'original-element';
    await v.play();
  });
}

const currentTime = (page: Page) =>
  page.evaluate(() => (document.querySelector('video') as HTMLVideoElement | null)?.currentTime ?? -1);
const sameElement = (page: Page) =>
  page.evaluate(() => (document.querySelector('video') as (HTMLVideoElement & { __e2eMark?: string }) | null)?.__e2eMark ?? null);

test(`player session in a ${EXPECT} build`, async ({ page, context, baseURL }) => {
  await signIn(context, baseURL!);
  const calls = await serve(page);
  await ensureWidevine(page);
  const seen = watchLicenceAndManifest(page);
  await page.goto(`/player/${VIDEO_ID}`);
  await startPlaying(page);

  // Let the first licence settle, then measure across ~3 renewal periods.
  await page.waitForTimeout(3_000);
  const licenceAfterStart = seen.licence;
  const manifestAfterStart = seen.manifest;
  const t0 = await currentTime(page);
  await page.waitForTimeout(34_000);
  const t1 = await currentTime(page);

  const beats = calls.filter((c) => /heartbeat$/.test(c.path));
  const tickets = calls.filter((c) => /\/ticket$/.test(c.path));

  test.info().annotations.push(
    { type: 'heartbeats', description: String(beats.length) },
    { type: 'heartbeat ticket ids', description: beats.map((b) => b.path.split('/')[2]).join(',') },
    { type: 'licence POSTs at start / end', description: `${licenceAfterStart} / ${seen.licence}` },
    { type: 'manifest loads at start / end', description: `${manifestAfterStart} / ${seen.manifest}` },
    { type: 'currentTime t0 / t1', description: `${t0.toFixed(1)} / ${t1.toFixed(1)}` },
    { type: 'ticket requests', description: String(tickets.length) },
  );

  console.log(`[e2e-measure] mode=${EXPECT} ` + JSON.stringify({ heartbeats: beats.length, heartbeatTickets: beats.map((b) => b.path.split("/")[2]), watchedDeltas: beats.map((b) => (b.body as { watchedDeltaSeconds?: number })?.watchedDeltaSeconds ?? null), positions: beats.map((b) => (b.body as { positionSeconds?: number })?.positionSeconds ?? null), licencePostsStart: licenceAfterStart, licencePostsEnd: seen.licence, manifestLoadsStart: manifestAfterStart, manifestLoadsEnd: seen.manifest, renewedUrlsUsed: seen.renewedUrlsUsed, ticketRequests: tickets.length, progressPosts: calls.filter((c) => c.path === "progress").length, t0, t1, sameElement: await sameElement(page) }));

  // The video kept playing on the same element in every build.
  expect(await sameElement(page)).toBe('original-element');
  expect(t1).toBeGreaterThan(t0 + 25);

  if (EXPECT === 'legacy') {
    // Flag OFF: exactly today's behaviour - the DRM player sends no heartbeat.
    expect(beats.length).toBe(0);
    expect(tickets.length).toBe(1);
    return;
  }

  // Flag ON: heartbeats flow and renew the ticket...
  expect(beats.length).toBeGreaterThanOrEqual(3);
  const ids = beats.map((b) => b.path.split('/')[2]);
  expect(ids[0]).toBe('tk-0');
  expect(ids[1]).toBe('tk-1');
  expect(ids[2]).toBe('tk-2');
  const watched = beats.reduce((s, b) => s + ((b.body as { watchedDeltaSeconds?: number })?.watchedDeltaSeconds ?? 0), 0);
  expect(watched).toBeGreaterThanOrEqual(20);
  const positions = beats.map((b) => (b.body as { positionSeconds: number }).positionSeconds);
  expect(positions.at(-1)!).toBeGreaterThan(positions[0]!);
  // ...WITHOUT a remount, a new manifest load, a new licence, or a new ticket request.
  expect(seen.licence).toBe(licenceAfterStart);
  expect(seen.manifest).toBe(manifestAfterStart);
  expect(seen.renewedUrlsUsed).toBe(0);
  expect(tickets.length).toBe(1);
  // Progress is reported after beats.
  expect(calls.filter((c) => c.path === 'progress').length).toBeGreaterThanOrEqual(2);
});

test(`revocation in a ${EXPECT} build`, async ({ page, context, baseURL }) => {
  test.skip(EXPECT !== 'session', 'revocation is only reachable with heartbeats (flag ON)');
  await signIn(context, baseURL!);
  await serve(page, { terminateOnBeat: 2, terminateReason: 'Session revoked' });
  await ensureWidevine(page);
  await page.goto(`/player/${VIDEO_ID}`);
  await startPlaying(page);
  // Beat 1 at ~10 s renews; beat 2 at ~20 s is answered with a stop.
  await expect(page.getByText(/not allowed to play this video/i)).toBeVisible({ timeout: 40_000 });
  await expect(page.locator('video')).toHaveCount(0);
});

test(`a second tab stops the first in a ${EXPECT} build`, async ({ context, baseURL }) => {
  test.skip(EXPECT !== 'session', 'the tab lock belongs to the session (flag ON)');
  await signIn(context, baseURL!);
  const first = await context.newPage();
  const firstCalls = await serve(first);
  await ensureWidevine(first);
  await first.goto(`/player/${VIDEO_ID}`);
  await startPlaying(first);

  const second = await context.newPage();
  const secondCalls = await serve(second);
  await second.goto(`/player/${VIDEO_ID}`);
  await startPlaying(second);

  await expect(first.getByText(/watching on another session/i)).toBeVisible({ timeout: 20_000 });
  await expect(first.locator('video')).toHaveCount(0);
  expect(await sameElement(second)).toBe('original-element');

  // M1: the first tab's release removed the browser's shared stream slot on
  // the server; the second tab must re-assert it straight away (a heartbeat
  // right after the release), not at its next scheduled beat.
  const isRelease = (c: Call) => c.method === 'DELETE' && /^playback\/tickets\//.test(c.path);
  await expect.poll(() => firstCalls.some(isRelease), { timeout: 10_000 }).toBe(true);
  const release = firstCalls.find(isRelease)!;
  const isBeatAfter = (c: Call) => /heartbeat$/.test(c.path) && c.at >= release.at;
  await expect.poll(() => secondCalls.some(isBeatAfter), { timeout: 10_000 }).toBe(true);
  const reassert = secondCalls.find(isBeatAfter)!;
  const secondIssued = secondCalls.find((c) => /\/ticket$/.test(c.path))!;
  console.log(
    `[e2e-measure] reassert heartbeat ${reassert.at - release.at} ms after the other tab's release ` +
      `(${reassert.at - secondIssued.at} ms after this tab's ticket)`,
  );
  expect(reassert.at - release.at).toBeLessThan(1_500);
  // And it is the release-triggered beat, not this tab's early beat (~5 s after start).
  expect(reassert.at - secondIssued.at).toBeLessThan(4_500);
});

// Client-side handling of the proxy's 410 relay. The stand-in backend answers
// the browser directly, so the proxy route itself is NOT exercised here; its
// 401 -> 410 relay is covered by src/lib/proxy-401-relay.test.ts.
test(`a ticket-level 410 ends playback without signing out (client side) in a ${EXPECT} build`, async ({ page, context, baseURL }) => {
  test.skip(EXPECT !== 'session', 'heartbeats only run with the flag ON');
  await signIn(context, baseURL!);
  let playbackStarted = false;
  const calls = await serve(page, {
    errorOnBeat: { beat: 1, status: 410, code: 'PLAYBACK_TICKET_EXPIRED', when: () => playbackStarted },
  });
  await ensureWidevine(page);
  await page.goto(`/player/${VIDEO_ID}`);
  await startPlaying(page);
  playbackStarted = true;
  await expect(page.getByText(/playback session expired/i)).toBeVisible({ timeout: 30_000 });
  await expect(page.locator('video')).toHaveCount(0);
  // Still signed in: no logout, no redirect to sign-in, session cookies intact.
  expect(page.url()).toContain(`/player/${VIDEO_ID}`);
  expect(calls.some((c) => c.path.startsWith('auth/logout'))).toBe(false);
  const names = (await context.cookies()).map((c) => c.name);
  expect(names).toEqual(expect.arrayContaining(['edu_at', 'edu_rt']));
  // And no silent re-issue on a ticket the server does not know.
  expect(calls.filter((c) => /\/ticket$/.test(c.path)).length).toBe(1);
});

test('Redge-shaped DASH selects a rendition, preserves the watermark in fullscreen and resumes after refresh', async ({ page, context, baseURL }) => {
  test.skip(process.env.PLAYBACK_REDGE_SHAPE !== '1', 'requires an ON build with sintel-fixture selected');
  await signIn(context, baseURL!);
  const source = await page.request.get(MANIFEST);
  expect(source.ok()).toBe(true);
  const fixture = (await source.text()).replace(/<AdaptationSet\b[^>]*>[\s\S]*?<\/AdaptationSet>/g, (set) => {
    if (/contentType="text"/.test(set)) return '';
    if (/contentType="video"/.test(set) && !/avc1\./.test(set)) return '';
    return set;
  });
  const calls = await serve(page, { redgeManifest: fixture });
  await ensureWidevine(page);
  await page.goto('/player/sintel-fixture');
  await startPlaying(page);
  const quality = page.getByLabel('Video quality');
  await expect(quality).toBeVisible();
  await quality.selectOption({ index: 1 });
  const chosen = await quality.inputValue();
  expect(chosen).toMatch(/^\d+$/);
  await expect.poll(() => page.locator('video').evaluate((video) => (video as HTMLVideoElement).videoHeight)).toBe(Number(chosen));

  await page.getByRole('button', { name: 'Toggle fullscreen' }).click();
  await expect.poll(() => page.evaluate(() =>
    document.fullscreenElement?.textContent?.includes('E2E Student') ?? false)).toBe(true);
  await page.getByRole('button', { name: 'Toggle fullscreen' }).click();
  await expect.poll(() => page.evaluate(() => document.fullscreenElement)).toBeNull();

  await page.getByLabel('Playback speed').selectOption('1.25');
  await page.locator('video').evaluate((element) => { (element as HTMLVideoElement).currentTime = 36; });
  await expect.poll(() => calls.some(({ path, body }) =>
    path.endsWith('/heartbeat') && ((body as { positionSeconds?: number })?.positionSeconds ?? 0) >= 36)).toBe(true);
  await expect.poll(() => page.locator('video').evaluate((video) => (video as HTMLVideoElement).playbackRate)).toBe(1.25);
  const licenseRequests = calls.filter(({ path }) => path.endsWith('/widevine')).length;
  expect(licenseRequests).toBeGreaterThan(0);
  await expect(quality).toHaveValue(chosen);
  expect(calls.filter(({ path }) => path.endsWith('/widevine'))).toHaveLength(licenseRequests);

  await page.reload();
  await startPlaying(page);
  expect(await currentTime(page)).toBeGreaterThanOrEqual(35);
  await expect(page.getByLabel('Playback speed')).toHaveValue('1.25');
});

/** The Redge fixture manifest: public Sintel, AVC video and audio only. */
async function redgeFixture(page: Page) {
  const source = await page.request.get(MANIFEST);
  expect(source.ok()).toBe(true);
  return (await source.text()).replace(/<AdaptationSet\b[^>]*>[\s\S]*?<\/AdaptationSet>/g, (set) => {
    if (/contentType="text"/.test(set)) return '';
    if (/contentType="video"/.test(set) && !/avc1\./.test(set)) return '';
    return set;
  });
}

/**
 * Lets a test mark every current Widevine key `expired`, which is what the CDM
 * reports when a licence's duration ends. Shaka then raises EXPIRED (6014) and
 * the player runs its expiry reload. Sessions created by that reload are new
 * and report their real statuses.
 */
async function installKeyExpiry(page: Page) {
  await page.addInitScript(() => {
    const sessions: MediaKeySession[] = [];
    const expired = new WeakSet<MediaKeySession>();
    const create = MediaKeys.prototype.createSession;
    MediaKeys.prototype.createSession = function (this: MediaKeys, ...args: Parameters<typeof create>) {
      const session = create.apply(this, args);
      sessions.push(session);
      return session;
    };
    const real = Object.getOwnPropertyDescriptor(MediaKeySession.prototype, 'keyStatuses')!.get!;
    Object.defineProperty(MediaKeySession.prototype, 'keyStatuses', {
      configurable: true,
      get(this: MediaKeySession) {
        const map = real.call(this) as MediaKeyStatusMap;
        if (!expired.has(this)) return map;
        const ids: BufferSource[] = [];
        map.forEach((_status, id) => ids.push(id));
        return {
          size: ids.length,
          has: () => true,
          get: () => 'expired',
          forEach: (cb: (status: string, id: BufferSource, m: unknown) => void) => ids.forEach((id) => cb('expired', id, map)),
        };
      },
    });
    (window as unknown as { __e2eExpireKeys: () => number }).__e2eExpireKeys = () => {
      let count = 0;
      for (const session of sessions) {
        if (real.call(session).size === 0) continue;
        expired.add(session);
        session.dispatchEvent(new Event('keystatuseschange'));
        count += 1;
      }
      return count;
    };
  });
}

const FATAL = /Protected playback could not resume/;
const isRedgeManifest = (c: Call) => /\/dash\/sintel-fixture\/manifest\.mpd$/.test(c.path);
const isRedgeLicence = (c: Call) =>
  /\/widevine$/.test(c.path) && Buffer.from((c.body as { payload?: string })?.payload ?? '', 'base64').byteLength >= 50;
const isTicketIssue = (c: Call) => /\/ticket$/.test(c.path);

async function playThenExpire(
  page: Page,
  context: BrowserContext,
  baseURL: string,
  failures: (n: number) => number | null,
  target: 'manifest' | 'licence' = 'manifest',
) {
  await signIn(context, baseURL);
  const fixture = await redgeFixture(page);
  let expiredAt = Infinity;
  let failed = 0;
  const calls = await serve(page, {
    redgeManifest: fixture,
    [target === 'manifest' ? 'manifestStatus' : 'licenseStatus']: () => {
      if (Date.now() < expiredAt) return null;
      const status = failures(failed);
      if (status !== null) failed += 1;
      return status;
    },
  });
  await installKeyExpiry(page);
  await ensureWidevine(page);
  await page.goto('/player/sintel-fixture');
  await startPlaying(page);
  await expect.poll(() => currentTime(page)).toBeGreaterThan(2);
  const before = await currentTime(page);
  expiredAt = Date.now();
  expect(await page.evaluate(() => (window as unknown as { __e2eExpireKeys: () => number }).__e2eExpireKeys())).toBeGreaterThan(0);
  const manifestsAfter = () => calls.filter((c) => isRedgeManifest(c) && c.at >= expiredAt).length;
  const licencesAfter = () => calls.filter((c) => isRedgeLicence(c) && c.at >= expiredAt).length;
  return { calls, before, expiredAt, manifestsAfter, licencesAfter, failedCount: () => failed };
}

test('Redge expiry reload recovers from a temporary 503 on the manifest without a page reload', async ({ page, context, baseURL }) => {
  test.skip(process.env.PLAYBACK_REDGE_SHAPE !== '1', 'requires an ON build with sintel-fixture selected');
  // Two 503s: Shaka's own manifest retry spends both, so the first reload
  // attempt fails. Before the fix that was fatal.
  const run = await playThenExpire(page, context, baseURL!, (n) => (n < 2 ? 503 : null));
  await expect.poll(run.manifestsAfter, { timeout: 20_000 }).toBeGreaterThanOrEqual(3);
  await page.evaluate(() => document.querySelector('video')?.play()).catch(() => undefined);
  await expect.poll(() => currentTime(page), { timeout: 30_000 }).toBeGreaterThan(run.before + 2);
  await expect(page.getByText(FATAL)).toHaveCount(0);
  expect(run.failedCount()).toBe(2);
  // No extra playback ticket: the reload reuses the session's current grant.
  expect(run.calls.filter(isTicketIssue)).toHaveLength(1);
});

test('Redge expiry reload gives up after its retry limit when the 503s persist', async ({ page, context, baseURL }) => {
  test.skip(process.env.PLAYBACK_REDGE_SHAPE !== '1', 'requires an ON build with sintel-fixture selected');
  const run = await playThenExpire(page, context, baseURL!, () => 503);
  await expect(page.getByText(FATAL)).toBeVisible({ timeout: 30_000 });
  const attempts = run.manifestsAfter();
  // Three loads (first + 2 retries), each with Shaka's own retry.
  expect(attempts).toBeGreaterThanOrEqual(3);
  expect(attempts).toBeLessThanOrEqual(6);
  await page.waitForTimeout(5_000);
  expect(run.manifestsAfter()).toBe(attempts);
  expect(run.calls.filter(isTicketIssue)).toHaveLength(1);
});

for (const status of [401, 403]) {
  test(`Redge expiry reload stays fatal at once on ${status}`, async ({ page, context, baseURL }) => {
    test.skip(process.env.PLAYBACK_REDGE_SHAPE !== '1', 'requires an ON build with sintel-fixture selected');
    const run = await playThenExpire(page, context, baseURL!, () => status);
    await expect(page.getByText(FATAL)).toBeVisible({ timeout: 20_000 });
    await page.waitForTimeout(4_000);
    expect(run.manifestsAfter()).toBe(1);
    expect(run.calls.filter(isTicketIssue)).toHaveLength(1);
  });
}

test('Redge expiry reload recovers when its licence request fails once with a 503', async ({ page, context, baseURL }) => {
  test.skip(process.env.PLAYBACK_REDGE_SHAPE !== '1', 'requires an ON build with sintel-fixture selected');
  // Before the fix: the failure arrived while the reload was running, the
  // error was dropped, and the video froze ~9 s later with no message.
  const run = await playThenExpire(page, context, baseURL!, (n) => (n < 1 ? 503 : null), 'licence');
  await expect.poll(run.licencesAfter, { timeout: 20_000 }).toBeGreaterThanOrEqual(2);
  await expect.poll(() => currentTime(page), { timeout: 45_000 }).toBeGreaterThan(run.before + 20);
  await expect(page.getByText(FATAL)).toHaveCount(0);
  expect(run.failedCount()).toBe(1);
  expect(run.calls.filter(isTicketIssue)).toHaveLength(1);
});

test('Redge expiry reload reports a persistent licence 503 after its retry limit', async ({ page, context, baseURL }) => {
  test.skip(process.env.PLAYBACK_REDGE_SHAPE !== '1', 'requires an ON build with sintel-fixture selected');
  const run = await playThenExpire(page, context, baseURL!, () => 503, 'licence');
  await expect(page.getByText(FATAL)).toBeVisible({ timeout: 40_000 });
  const attempts = run.licencesAfter();
  expect(attempts).toBeGreaterThanOrEqual(2);
  expect(attempts).toBeLessThanOrEqual(3);
  await page.waitForTimeout(5_000);
  expect(run.licencesAfter()).toBe(attempts);
  expect(run.calls.filter(isTicketIssue)).toHaveLength(1);
});

for (const status of [401, 403]) {
  test(`Redge expiry reload reports a ${status} licence refusal at once`, async ({ page, context, baseURL }) => {
    test.skip(process.env.PLAYBACK_REDGE_SHAPE !== '1', 'requires an ON build with sintel-fixture selected');
    const run = await playThenExpire(page, context, baseURL!, () => status, 'licence');
    await expect(page.getByText(FATAL)).toBeVisible({ timeout: 20_000 });
    await page.waitForTimeout(4_000);
    expect(run.licencesAfter()).toBe(1);
    expect(run.manifestsAfter()).toBeLessThanOrEqual(2);
    expect(run.calls.filter(isTicketIssue)).toHaveLength(1);
  });
}

test('Redge expiry reload ends as soon as its new licence makes a key usable', async ({ page, context, baseURL }) => {
  test.skip(process.env.PLAYBACK_REDGE_SHAPE !== '1', 'requires an ON build with sintel-fixture selected');
  const run = await playThenExpire(page, context, baseURL!, () => null);
  const quality = page.getByLabel('Video quality');
  // The quality menu is disabled while the reload runs; the licence wait is
  // capped at 15 s, so finishing well before that proves the key-usable signal.
  await expect.poll(run.licencesAfter, { timeout: 10_000 }).toBeGreaterThanOrEqual(1);
  await expect(quality).toBeEnabled({ timeout: 8_000 });
  await expect.poll(() => currentTime(page), { timeout: 20_000 }).toBeGreaterThan(run.before + 5);
  await expect(page.getByText(FATAL)).toHaveCount(0);
  expect(run.calls.filter(isTicketIssue)).toHaveLength(1);
});

const isRedgeCertificate = (c: Call) =>
  /\/widevine$/.test(c.path) && Buffer.from((c.body as { payload?: string })?.payload ?? '', 'base64').byteLength < 50;

/**
 * Cost: an expiry reload builds a new MediaKeys, and its CDM used to ask the
 * licence route for the Widevine service certificate every time - one more
 * Redge request and one more API round trip per reload. The certificate is now
 * fetched once per tab and handed to every load, so the reload sends licence
 * requests only. Logs the request counts for the report.
 */
test('Redge expiry reload sends no certificate request and only the licences it needs', async ({ page, context, baseURL }) => {
  test.skip(process.env.PLAYBACK_REDGE_SHAPE !== '1', 'requires an ON build with sintel-fixture selected');
  const run = await playThenExpire(page, context, baseURL!, () => null);
  await expect.poll(run.licencesAfter, { timeout: 10_000 }).toBeGreaterThanOrEqual(1);
  await expect.poll(() => currentTime(page), { timeout: 20_000 }).toBeGreaterThan(run.before + 5);
  await expect(page.getByText(FATAL)).toHaveCount(0);
  const before = run.calls.filter((c) => c.at < run.expiredAt);
  const after = run.calls.filter((c) => c.at >= run.expiredAt);
  const counts = {
    certificatesBefore: before.filter(isRedgeCertificate).length,
    licencesBefore: before.filter(isRedgeLicence).length,
    certificatesAfter: after.filter(isRedgeCertificate).length,
    licencesAfter: after.filter(isRedgeLicence).length,
    manifestsAfter: after.filter(isRedgeManifest).length,
  };
  console.log('[e2e-redge-requests] ' + JSON.stringify(counts));
  expect(counts.certificatesBefore).toBeLessThanOrEqual(1);
  expect(counts.certificatesAfter).toBe(0);
  expect(counts.licencesAfter).toBe(counts.licencesBefore);
  expect(run.calls.filter(isTicketIssue)).toHaveLength(1);
});


/**
 * Production 2026-12-17 01:11:27Z: the licence (bound to ticket 2) expired one
 * second before the session's rotation to ticket 3 landed - the heartbeat was
 * throttled in a background tab and the API took 5 s. The player found no
 * newer ticket at that instant and went fatal (EXPIRED).
 *
 * `rotate: false` stands in for the real server, which rotates only a ticket
 * within a minute of expiry; the fixture otherwise rotates on every beat.
 */
async function playRedgeWithControlledBeats(
  page: Page,
  context: BrowserContext,
  baseURL: string,
  initial: BeatPlan & { ttlSeconds?: number } = {},
) {
  await signIn(context, baseURL);
  const fixture = await redgeFixture(page);
  const plan: BeatPlan & { ttlSeconds?: number } = { rotate: true, ...initial };
  const calls = await serve(page, { redgeManifest: fixture, heartbeat: () => ({ ...plan }), ttlSeconds: () => plan.ttlSeconds ?? 300 });
  await installKeyExpiry(page);
  await ensureWidevine(page);
  await page.goto('/player/sintel-fixture');
  await startPlaying(page);
  await expect.poll(() => currentTime(page)).toBeGreaterThan(2);
  const expire = async () => {
    const at = Date.now();
    expect(await page.evaluate(() => (window as unknown as { __e2eExpireKeys: () => number }).__e2eExpireKeys())).toBeGreaterThan(0);
    return at;
  };
  const licencesSince = (at: number) => calls.filter((c) => isRedgeLicence(c) && c.at >= at);
  const beatsSince = (at: number) => calls.filter((c) => /heartbeat$/.test(c.path) && c.at >= at);
  return { calls, plan, expire, licencesSince, beatsSince };
}

/** Renewal 1 as in production: rotation lands first, then the licence expires. */
async function normalRenewal(page: Page, run: Awaited<ReturnType<typeof playRedgeWithControlledBeats>>) {
  run.plan.rotate = true;
  const rotated = run.calls.stats.rotations;
  await expect.poll(() => run.calls.stats.rotations, { timeout: 25_000 }).toBeGreaterThan(rotated);
  const at = await run.expire();
  await expect.poll(() => run.licencesSince(at).length, { timeout: 20_000 }).toBeGreaterThanOrEqual(1);
  const t = await currentTime(page);
  await expect.poll(() => currentTime(page), { timeout: 20_000 }).toBeGreaterThan(t + 2);
  await expect(page.getByText(FATAL)).toHaveCount(0);
  return at;
}

const EXPIRED_FATAL = /Protected playback failed \(EXPIRED\)|could not resume/;

test('Redge recovers when the licence expires one second before an in-flight rotation lands', async ({ page, context, baseURL }) => {
  test.skip(process.env.PLAYBACK_REDGE_SHAPE !== '1', 'requires an ON build with sintel-fixture selected');
  const run = await playRedgeWithControlledBeats(page, context, baseURL!);
  await normalRenewal(page, run);
  // Renewal 2: the reload licensed the current ticket; nothing rotates until a
  // slow heartbeat (3 s) that is already in flight when the licence expires.
  run.plan.rotate = false;
  await page.waitForTimeout(1_000);
  run.plan.rotate = true;
  run.plan.delayMs = 3_000;
  await page.waitForRequest((r) => /\/heartbeat$/.test(r.url()), { timeout: 25_000 });
  await page.waitForTimeout(2_000);
  const at = await run.expire();
  // The rotation lands ~1 s after the expiry; the player waits for it.
  await expect.poll(() => run.licencesSince(at).length, { timeout: 25_000 }).toBeGreaterThanOrEqual(1);
  run.plan.delayMs = 0;
  const t = await currentTime(page);
  await expect.poll(() => currentTime(page), { timeout: 25_000 }).toBeGreaterThan(t + 3);
  await expect(page.getByText(EXPIRED_FATAL)).toHaveCount(0);
  // It joined the heartbeat in flight: never two at once, no new ticket.
  expect(run.calls.stats.maxBeatsInFlight).toBe(1);
  expect(run.calls.filter(isTicketIssue)).toHaveLength(1);
});

test('Redge renews on demand when the licence expires between heartbeats', async ({ page, context, baseURL }) => {
  test.skip(process.env.PLAYBACK_REDGE_SHAPE !== '1', 'requires an ON build with sintel-fixture selected');
  const run = await playRedgeWithControlledBeats(page, context, baseURL!);
  const renewedAt = await normalRenewal(page, run);
  // No rotation pending; the next timer beat is up to 10 s away and slow.
  // Expire just after a timer beat that is clear of the 10 s reload-loop
  // guard (a second expiry inside it is a loop, and fatal by design).
  run.plan.rotate = false;
  do {
    await page.waitForRequest((r) => /\/heartbeat$/.test(r.url()), { timeout: 25_000 });
  } while (Date.now() - renewedAt < 10_500);
  await page.waitForTimeout(500);
  run.plan.rotate = true;
  run.plan.delayMs = 2_500;
  const at = await run.expire();
  await expect.poll(() => run.licencesSince(at).length, { timeout: 25_000 }).toBeGreaterThanOrEqual(1);
  // The renewal came from the expiry, not the 10 s timer.
  expect(run.beatsSince(at)[0]!.at - at).toBeLessThan(2_000);
  run.plan.delayMs = 0;
  const t = await currentTime(page);
  await expect.poll(() => currentTime(page), { timeout: 25_000 }).toBeGreaterThan(t + 3);
  await expect(page.getByText(EXPIRED_FATAL)).toHaveCount(0);
  expect(run.calls.stats.maxBeatsInFlight).toBe(1);
  expect(run.calls.filter(isTicketIssue)).toHaveLength(1);
});

test('Redge reports a renewal that never produces a new ticket, after a bounded wait', async ({ page, context, baseURL }) => {
  test.skip(process.env.PLAYBACK_REDGE_SHAPE !== '1', 'requires an ON build with sintel-fixture selected');
  // A ticket close to its end: with more time left, the player would license one
  // reload with it again (see the clock tests at the end of this file).
  const run = await playRedgeWithControlledBeats(page, context, baseURL!, { ttlSeconds: 28 });
  await normalRenewal(page, run);
  run.plan.rotate = false;
  // Past the 10 s reload-loop guard, so this exercises the renewal wait.
  await page.waitForTimeout(11_000);
  const at = await run.expire();
  await expect(page.getByText(/could not resume/)).toBeVisible({ timeout: 35_000 });
  const elapsed = Date.now() - at;
  // It waited (20 s bound), then gave up.
  expect(elapsed).toBeGreaterThanOrEqual(19_000);
  expect(elapsed).toBeLessThan(32_000);
  // Bounded: spaced renewals only, never two at once, no reload, no ticket.
  expect(run.beatsSince(at).length).toBeGreaterThanOrEqual(2);
  // At most 10 spaced renewals, 2 timer beats, and 4 on-demand ones (5 s apart)
  // from media requests once the 28 s ticket itself has ended.
  expect(run.beatsSince(at).length).toBeLessThanOrEqual(16);
  expect(run.calls.stats.maxBeatsInFlight).toBe(1);
  expect(run.licencesSince(at)).toHaveLength(0);
  expect(run.calls.filter(isTicketIssue)).toHaveLength(1);
});

test('Redge stays fail-closed when the renewal heartbeat is refused with 403', async ({ page, context, baseURL }) => {
  test.skip(process.env.PLAYBACK_REDGE_SHAPE !== '1', 'requires an ON build with sintel-fixture selected');
  const run = await playRedgeWithControlledBeats(page, context, baseURL!);
  await normalRenewal(page, run);
  run.plan.rotate = false;
  await page.waitForTimeout(11_000);
  const refusedFrom = Date.now();
  run.plan.status = 403;
  const at = await run.expire();
  // A renewal heartbeat is refused (the expiry's own, or a timer beat that
  // raced it); the session ends and the player never reloads with any ticket.
  await expect.poll(() => run.beatsSince(refusedFrom).length, { timeout: 10_000 }).toBeGreaterThanOrEqual(1);
  await expect(page.getByText(/not allowed to play/)).toBeVisible({ timeout: 10_000 });
  await page.waitForTimeout(5_000);
  expect(run.licencesSince(at)).toHaveLength(0);
  expect(run.calls.filter((c) => isRedgeManifest(c) && c.at >= at)).toHaveLength(0);
  expect(run.calls.filter(isTicketIssue)).toHaveLength(1);
  const playing = await page.evaluate(() => {
    const v = document.querySelector('video');
    return !!v && !v.paused && v.readyState >= 3;
  });
  expect(playing).toBe(false);
});

// --- Redge licence lifetime decoupled from the ticket (2026-12-17) -----------

const REDGE_SHAPE = () => process.env.PLAYBACK_REDGE_SHAPE !== '1';
const isTicketRelease = (c: Call) => c.method === 'DELETE' && /^playback\/tickets\//.test(c.path);
const FATAL_ANY = /Protected playback (could not resume|failed)/;
const PARK_AFTER_MS = 640_000;

async function startRedge(page: Page, context: BrowserContext, baseURL: string, clock = false) {
  await signIn(context, baseURL);
  const fixture = await redgeFixture(page);
  const calls = await serve(page, { redgeManifest: fixture });
  await installKeyExpiry(page);
  if (clock) await page.clock.install({ time: Date.now() });
  await ensureWidevine(page);
  await page.goto('/player/sintel-fixture');
  await startPlaying(page);
  await expect.poll(() => currentTime(page)).toBeGreaterThan(2);
  return calls;
}

test('Redge ticket rotations re-sign media without a licence request, reload or new ticket', async ({ page, context, baseURL }) => {
  test.skip(REDGE_SHAPE(), 'requires PLAYBACK_REDGE_SHAPE=1');
  const calls = await startRedge(page, context, baseURL!);
  await page.waitForTimeout(3_000);
  const licencesAtStart = calls.filter(isRedgeLicence).length;
  const t0 = await currentTime(page);
  const start = Date.now();
  // Heartbeats every 10 s; the stand-in backend rotates the ticket on EVERY beat.
  await page.waitForTimeout(36_000);
  const t1 = await currentTime(page);
  const beats = calls.filter((c) => /heartbeat$/.test(c.path) && c.at >= start);
  const rotatedIds = new Set(beats.map((b) => b.path.split('/')[2]));
  const refreshes = calls.filter((c) => isRedgeManifest(c) && c.at >= start);
  console.log('[e2e-measure] rotations ' + JSON.stringify({ beats: beats.length, distinctTickets: rotatedIds.size,
    manifestRefreshes: refreshes.length, licencesAtStart, licencesAfter: calls.filter(isRedgeLicence).length, t0, t1 }));
  expect(rotatedIds.size).toBeGreaterThanOrEqual(3);
  expect(calls.filter(isRedgeLicence)).toHaveLength(licencesAtStart);
  expect(calls.filter(isTicketIssue)).toHaveLength(1);
  expect(await sameElement(page)).toBe('original-element');
  expect(t1).toBeGreaterThan(t0 + 28);
  await expect(page.getByText(FATAL_ANY)).toHaveCount(0);
});

test('a Redge licence that expires while paused is renewed only when playback resumes', async ({ page, context, baseURL }) => {
  test.skip(REDGE_SHAPE(), 'requires PLAYBACK_REDGE_SHAPE=1');
  const calls = await startRedge(page, context, baseURL!);
  await page.evaluate(() => document.querySelector('video')!.pause());
  const position = await currentTime(page);
  const expiredAt = Date.now();
  expect(await page.evaluate(() => (window as unknown as { __e2eExpireKeys: () => number }).__e2eExpireKeys())).toBeGreaterThan(0);
  await page.waitForTimeout(8_000);
  const whilePaused = calls.filter((c) => isRedgeLicence(c) && c.at >= expiredAt).length;
  const reloadsWhilePaused = calls.filter((c) => isRedgeManifest(c) && c.at >= expiredAt).length;
  await expect(page.getByText(FATAL_ANY)).toHaveCount(0);
  const resumedAt = Date.now();
  await page.evaluate(() => document.querySelector('video')!.play()).catch(() => undefined);
  await expect.poll(() => currentTime(page), { timeout: 30_000 }).toBeGreaterThan(position + 5);
  const afterPlay = calls.filter((c) => isRedgeLicence(c) && c.at >= resumedAt).length;
  console.log('[e2e-measure] paused-expiry ' + JSON.stringify({ whilePaused, reloadsWhilePaused, afterPlay, position,
    resumedFrom: position }));
  expect(whilePaused).toBe(0);
  expect(afterPlay).toBe(1);
  expect(await currentTime(page)).toBeGreaterThanOrEqual(position);
  await expect(page.getByText(FATAL_ANY)).toHaveCount(0);
  expect(calls.filter(isTicketIssue)).toHaveLength(1);
});

test('a Redge licence that expires after the idle release resumes on play instead of failing', async ({ page, context, baseURL }) => {
  test.skip(REDGE_SHAPE(), 'requires PLAYBACK_REDGE_SHAPE=1');
  const calls = await startRedge(page, context, baseURL!, true);
  await page.evaluate(() => document.querySelector('video')!.pause());
  const position = await currentTime(page);
  // Paused past the 10-minute idle release: the next heartbeat parks the session
  // and gives the ticket back.
  await page.clock.fastForward(PARK_AFTER_MS);
  await expect.poll(() => calls.some(isTicketRelease), { timeout: 30_000 }).toBe(true);
  const parkedAt = Date.now();
  expect(await page.evaluate(() => (window as unknown as { __e2eExpireKeys: () => number }).__e2eExpireKeys())).toBeGreaterThan(0);
  await page.waitForTimeout(6_000);
  const fatalWhileParked = await page.getByText(FATAL_ANY).count();
  const licencesWhileParked = calls.filter((c) => isRedgeLicence(c) && c.at >= parkedAt).length;
  const resumedAt = Date.now();
  await page.evaluate(() => document.querySelector('video')?.play()).catch(() => undefined);
  await expect.poll(() => currentTime(page), { timeout: 40_000 }).toBeGreaterThan(position + 5);
  const issuedAfter = calls.filter((c) => isTicketIssue(c) && c.at >= resumedAt).length;
  const licencesAfter = calls.filter((c) => isRedgeLicence(c) && c.at >= resumedAt).length;
  console.log('[e2e-measure] parked-expiry ' + JSON.stringify({ fatalWhileParked, licencesWhileParked, issuedAfter, licencesAfter, position }));
  expect(fatalWhileParked).toBe(0);
  expect(licencesWhileParked).toBe(0);
  expect(issuedAfter).toBe(1);
  expect(licencesAfter).toBe(1);
  await expect(page.getByText(FATAL_ANY)).toHaveCount(0);
});

test('seeking a Redge lesson while parked waits for play instead of failing', async ({ page, context, baseURL }) => {
  test.skip(REDGE_SHAPE(), 'requires PLAYBACK_REDGE_SHAPE=1');
  const calls = await startRedge(page, context, baseURL!, true);
  await page.evaluate(() => document.querySelector('video')!.pause());
  await page.clock.fastForward(PARK_AFTER_MS);
  await expect.poll(() => calls.some(isTicketRelease), { timeout: 30_000 }).toBe(true);
  // Far outside the buffer: needs new segments, which need a ticket.
  await page.evaluate(() => { document.querySelector('video')!.currentTime = 60; });
  await page.waitForTimeout(5_000);
  const fatalWhileParked = await page.getByText(FATAL_ANY).count();
  const resumedAt = Date.now();
  await page.evaluate(() => document.querySelector('video')?.play()).catch(() => undefined);
  await expect.poll(() => currentTime(page), { timeout: 40_000 }).toBeGreaterThan(64);
  console.log('[e2e-measure] parked-seek ' + JSON.stringify({ fatalWhileParked,
    issuedAfter: calls.filter((c) => isTicketIssue(c) && c.at >= resumedAt).length,
    licencesAfter: calls.filter((c) => isRedgeLicence(c) && c.at >= resumedAt).length }));
  expect(fatalWhileParked).toBe(0);
  expect(calls.filter((c) => isTicketIssue(c) && c.at >= resumedAt)).toHaveLength(1);
  await expect(page.getByText(FATAL_ANY)).toHaveCount(0);
});

/**
 * The 30-minute pilot: a licence that outlives its 300 s ticket. Public UAT
 * licences do not expire on their own, which is exactly that shape. Ticket
 * rotations must then cost nothing - no reload, no licence, no certificate -
 * and when the long licence finally ends there is exactly one reload with one
 * licence. The player's own report (playback/redge/client-stats) must agree
 * with what the stand-in backend saw.
 */
test('a licence that outlives its ticket rides through rotations, then reloads once with one licence', async ({ page, context, baseURL }) => {
  test.skip(process.env.PLAYBACK_REDGE_SHAPE !== '1', 'requires an ON build with sintel-fixture selected');
  test.setTimeout(240_000);
  const run = await playRedgeWithControlledBeats(page, context, baseURL!);
  const licences = () => run.calls.filter(isRedgeLicence).length;
  const certificates = () => run.calls.filter(isRedgeCertificate).length;
  const [licencesAtStart, certificatesAtStart, rotated] = [licences(), certificates(), run.calls.stats.rotations];
  await expect.poll(() => run.calls.stats.rotations, { timeout: 90_000 }).toBeGreaterThanOrEqual(rotated + 4);
  const t = await currentTime(page);
  await expect.poll(() => currentTime(page)).toBeGreaterThan(t + 2);
  expect(licences()).toBe(licencesAtStart);
  expect(certificates()).toBe(certificatesAtStart);
  expect(await sameElement(page)).toBe('original-element');

  const at = await run.expire();
  await expect.poll(() => run.licencesSince(at).length, { timeout: 20_000 }).toBe(1);
  const resumed = await currentTime(page);
  await expect.poll(() => currentTime(page), { timeout: 20_000 }).toBeGreaterThan(resumed + 2);
  await expect(page.getByText(FATAL)).toHaveCount(0);
  expect(run.calls.filter((c) => isRedgeCertificate(c) && c.at >= at)).toHaveLength(0);
  expect(run.calls.filter(isTicketIssue)).toHaveLength(1);

  await page.getByRole('link', { name: 'Back' }).click(); // in-app navigation unmounts the player
  const reports = () => run.calls.filter((c) => c.method === 'POST' && c.path === 'playback/redge/client-stats');
  await expect.poll(() => reports().length, { timeout: 15_000 }).toBeGreaterThan(0);
  const totals: Record<string, number> = {};
  for (const { body } of reports()) {
    for (const [key, value] of Object.entries(body as Record<string, unknown>)) {
      if (typeof value === 'number') totals[key] = (totals[key] ?? 0) + value;
    }
  }
  console.log('[e2e-long-licence] ' + JSON.stringify({ rotations: run.calls.stats.rotations - rotated, ...totals }));
  expect(totals).toMatchObject({ loads: 1, expiryReloads: 1, certificateRequests: certificatesAtStart, licenceRequests: licencesAtStart + 1, segmentRecoveries: 0 });
  expect(totals.playingSeconds).toBeGreaterThan(30);
  expect(reports().every(({ body }) => !('fatal' in (body as object)))).toBe(true);
});

// --- The computer's clock is wrong, or changes while playing (2026-12-18) ----
//
// Only the page's wall clock (`Date`) is moved here; `performance.now()` and the
// stand-in backend keep real time, as on a computer whose clock is set wrong.

async function installWallClock(page: Page, offsetMs: number) {
  await page.addInitScript((initial) => {
    const Real = Date;
    const state = window as unknown as { __e2eClockOffset: number };
    state.__e2eClockOffset = initial;
    const now = () => Real.now() + state.__e2eClockOffset;
    window.Date = new Proxy(Real, {
      construct: (target, args, self) => Reflect.construct(target, args.length ? args : [now()], self),
      apply: () => new Real(now()).toString(),
      get: (target, key) => (key === 'now' ? now : Reflect.get(target, key)),
    });
  }, offsetMs);
}
const setWallClock = (page: Page, offsetMs: number) =>
  page.evaluate((ms) => { (window as unknown as { __e2eClockOffset: number }).__e2eClockOffset = ms; }, offsetMs);
const advances = async (page: Page, seconds: number) => {
  const from = await currentTime(page);
  await expect.poll(() => currentTime(page), { timeout: 30_000 }).toBeGreaterThan(from + seconds);
};
const spentTicketUses = (calls: Awaited<ReturnType<typeof serve>>) => calls.filter((c) => {
  const id = /^playback\/tickets\/(tk-\d+)\/(?:dash|widevine)/.exec(c.path)?.[1];
  return id !== undefined && c.at > calls.expiries.get(id)!;
});

for (const minutes of [0, 6, -6, 30, -30]) {
  test(`Redge plays, rotates and renews once with the computer clock ${minutes} minutes off`, async ({ page, context, baseURL }) => {
    test.skip(REDGE_SHAPE(), 'requires PLAYBACK_REDGE_SHAPE=1');
    await installWallClock(page, minutes * 60_000);
    // Short tickets, rotated only when due, as the real server does.
    const run = await playRedgeWithControlledBeats(page, context, baseURL!, { rotate: 'due', ttlSeconds: 40 });
    expect(Math.round(await page.evaluate(() => Date.now()) / 60_000 - Date.now() / 60_000) - minutes).toBeCloseTo(0);
    const atStart = run.calls.filter(isRedgeLicence).length;
    await expect.poll(() => run.calls.stats.rotations, { timeout: 60_000 }).toBeGreaterThanOrEqual(2);
    await advances(page, 2);
    expect(run.calls.filter(isRedgeLicence)).toHaveLength(atStart);
    expect(await sameElement(page)).toBe('original-element');

    const at = await run.expire();
    await expect.poll(() => run.licencesSince(at).length, { timeout: 20_000 }).toBe(1);
    await advances(page, 4);
    expect(run.licencesSince(at)).toHaveLength(1);
    expect(run.calls.filter(isTicketIssue)).toHaveLength(1);
    expect(run.calls.stats.maxBeatsInFlight).toBe(1);
    expect(spentTicketUses(run.calls)).toHaveLength(0);
    await expect(page.getByText(FATAL_ANY)).toHaveCount(0);
    console.log('[e2e-clock] ' + JSON.stringify({ minutes, licencesAtStart: atStart, rotations: run.calls.stats.rotations,
      certificates: run.calls.filter(isRedgeCertificate).length, licencesAfterExpiry: run.licencesSince(at).length }));
  });
}

test('changing the computer clock while a Redge lesson plays costs no request and no interruption', async ({ page, context, baseURL }) => {
  test.skip(REDGE_SHAPE(), 'requires PLAYBACK_REDGE_SHAPE=1');
  await installWallClock(page, 0);
  const run = await playRedgeWithControlledBeats(page, context, baseURL!, { rotate: 'due', ttlSeconds: 40 });
  const atStart = run.calls.filter(isRedgeLicence).length;
  for (const minutes of [30, -30, 6, 0]) {
    await setWallClock(page, minutes * 60_000);
    // Outside the buffer, so segments are really requested under the new clock.
    await page.evaluate(() => { document.querySelector('video')!.currentTime += 60; });
    await advances(page, 10);
  }
  expect(run.calls.stats.rotations).toBeGreaterThanOrEqual(1);
  expect(run.calls.filter(isRedgeLicence)).toHaveLength(atStart);
  expect(run.calls.filter(isTicketIssue)).toHaveLength(1);
  expect(spentTicketUses(run.calls)).toHaveLength(0);
  expect(await sameElement(page)).toBe('original-element');
  await expect(page.getByText(FATAL_ANY)).toHaveCount(0);
});

test('a licence the CDM ends early is renewed once on the same live ticket, never repeatedly', async ({ page, context, baseURL }) => {
  test.skip(REDGE_SHAPE(), 'requires PLAYBACK_REDGE_SHAPE=1');
  await installWallClock(page, 0);
  const run = await playRedgeWithControlledBeats(page, context, baseURL!, { rotate: 'due' });
  await setWallClock(page, 30 * 60_000);
  const first = await run.expire();
  await expect.poll(() => run.licencesSince(first).length, { timeout: 20_000 }).toBe(1);
  // The server was asked before the ticket was used again.
  expect(run.beatsSince(first)[0]!.at).toBeLessThanOrEqual(run.licencesSince(first)[0]!.at);
  expect(run.licencesSince(first)[0]!.path).toContain('tk-0/');
  await advances(page, 4);
  // Past the 10 s reload-loop guard, so only the once-per-ticket rule applies.
  await expect.poll(() => Date.now() - run.licencesSince(first)[0]!.at, { timeout: 20_000 }).toBeGreaterThan(11_000);
  const second = await run.expire();
  await expect(page.getByText(FATAL)).toBeVisible({ timeout: 35_000 });
  expect(run.licencesSince(second)).toHaveLength(0);
  expect(run.calls.filter(isTicketIssue)).toHaveLength(1);
});

test('a slow computer clock does not keep an expired Redge ticket in use', async ({ page, context, baseURL }) => {
  test.skip(REDGE_SHAPE(), 'requires PLAYBACK_REDGE_SHAPE=1');
  await installWallClock(page, -30 * 60_000);
  const run = await playRedgeWithControlledBeats(page, context, baseURL!, { rotate: false, ttlSeconds: 15 });
  await expect.poll(() => Date.now() > run.calls.expiries.get('tk-0')! + 500, { timeout: 20_000 }).toBe(true);
  const at = Date.now();
  const segments: string[] = [];
  page.on('request', (r) => { if (/[?&]tid=/.test(r.url())) segments.push(r.url()); });
  await page.evaluate(() => { document.querySelector('video')!.currentTime += 300; });
  await expect(page.getByText(FATAL_ANY)).toBeVisible({ timeout: 30_000 });
  expect(segments).toHaveLength(0);
  expect(run.licencesSince(at)).toHaveLength(0);
  expect(spentTicketUses(run.calls)).toHaveLength(0);
});

test('a revoked Redge ticket ends playback whatever the computer clock says', async ({ page, context, baseURL }) => {
  test.skip(REDGE_SHAPE(), 'requires PLAYBACK_REDGE_SHAPE=1');
  await installWallClock(page, -30 * 60_000);
  const run = await playRedgeWithControlledBeats(page, context, baseURL!, { rotate: false });
  run.plan.terminate = 'Session revoked';
  const at = Date.now();
  await expect(page.locator('video')).toHaveCount(0, { timeout: 20_000 });
  await page.waitForTimeout(3_000);
  expect(run.licencesSince(at)).toHaveLength(0);
  expect(run.calls.filter((c) => isRedgeManifest(c) && c.at >= at)).toHaveLength(0);
  expect(run.calls.filter(isTicketIssue)).toHaveLength(1);
});

test('a Redge tab frozen past its ticket recovers through one server-checked ticket request', async ({ page, context, baseURL }) => {
  test.skip(REDGE_SHAPE(), 'requires PLAYBACK_REDGE_SHAPE=1');
  await page.clock.install({ time: Date.now() + 30 * 60_000 });
  const run = await playRedgeWithControlledBeats(page, context, baseURL!, { rotate: 'due' });
  run.plan.terminate = 'PLAYBACK_TICKET_EXPIRED';
  const at = Date.now();
  page.on('request', (r) => { if (/\/playback\/videos\/[^/]+\/ticket$/.test(r.url())) run.plan.terminate = undefined; });
  // Six minutes pass for the page in one step, as after a frozen background tab.
  await page.clock.fastForward(360_000);
  const expired = await run.expire();
  await expect.poll(() => run.licencesSince(expired).length, { timeout: 30_000 }).toBe(1);
  await page.evaluate(() => document.querySelector('video')?.play()).catch(() => undefined);
  await advances(page, 4);
  expect(run.calls.filter((c) => isTicketIssue(c) && c.at >= at)).toHaveLength(1);
  expect(run.licencesSince(expired)).toHaveLength(1);
  expect(run.calls.stats.maxBeatsInFlight).toBe(1);
  await expect(page.getByText(FATAL_ANY)).toHaveCount(0);
});
