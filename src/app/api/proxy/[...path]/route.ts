import { NextRequest, NextResponse } from 'next/server';

import { asApiError, httpStatusFor } from '@/lib/errors';
import { applyProxyCachePolicy } from '@/lib/proxy-cache';
import {
  isBlockedPath,
  isPublicReadPath,
  isResourceLevelUnauthorized,
  RESOURCE_LEVEL_401_RELAY_STATUS,
} from '@/lib/proxy-rules';
import {
  currentSessionGeneration,
  isDefinitiveRefreshRejection,
  isRefreshCoolingDown,
  mayApplyRefreshResult,
  noteRefreshFailure,
  singleFlightRefresh,
  type RefreshOutcome,
} from '@/lib/refresh-lock';
import {
  clearSessionCookies,
  newDeviceId,
  setDeviceIdCookie,
  setSessionCookies,
} from '@/lib/session-cookies';
import { backendRequest, getAccessToken, getDeviceId, getRefreshToken } from '@/lib/session';
import { REDGE_DIAGNOSTIC_ACTIVE, REDGE_DIAGNOSTIC_HEADER, REDGE_DIAGNOSTIC_VIDEO, redgeDiagnosticId } from '@/lib/redge-diagnostic';
import { hasWebRequestHeader } from '@/lib/web-request';
import { contentLocale } from '@/lib/locale';
import { setProfileCookie, type ProfileSnapshot } from '@/lib/session-cookies';

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ path: string[] }> }
) {
  return proxied(request, params, 'GET');
}

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ path: string[] }> }
) {
  return proxied(request, params, 'POST');
}

export async function PUT(
  request: NextRequest,
  { params }: { params: Promise<{ path: string[] }> }
) {
  return proxied(request, params, 'PUT');
}

export async function PATCH(
  request: NextRequest,
  { params }: { params: Promise<{ path: string[] }> }
) {
  return proxied(request, params, 'PATCH');
}

export async function DELETE(
  request: NextRequest,
  { params }: { params: Promise<{ path: string[] }> }
) {
  return proxied(request, params, 'DELETE');
}

/**
 * Every response, success or error, leaves through here so the cache policy is
 * applied once instead of at each of the many return points below (see
 * `lib/proxy-cache.ts`: Library answers are never stored).
 */
async function proxied(
  request: NextRequest,
  params: Promise<{ path: string[] }>,
  method: string
) {
  const response = await handleProxy(request, params, method);
  const { path } = await params;
  applyProxyCachePolicy(response.headers, path.join('/'));
  return response;
}

function jsonError(status: number, code: string, message: string) {
  // Clamped for the same reason httpStatusFor exists: a transport failure
  // carries status 0, and Response rejects it with a RangeError that replaces
  // this structured error with a bodiless 500 — the client then has nothing to
  // show and sits on a spinner.
  const safe = status >= 200 && status <= 599 ? status : 502;
  return NextResponse.json({ success: false, error: { code, message }, code, message }, { status: safe });
}

async function handleProxy(
  request: NextRequest,
  params: Promise<{ path: string[] }>,
  method: string
) {
  const { path } = await params;
  const pathStr = path.join('/');

  if (pathStr.includes('..')) {
    return jsonError(400, 'INVALID_PATH', 'Invalid path');
  }

  if (isBlockedPath(pathStr)) {
    return jsonError(403, 'PATH_NOT_ALLOWED', 'Path not allowed');
  }

  if (method !== 'GET') {
    if (!hasWebRequestHeader(request.headers)) {
      return jsonError(403, 'CSRF_PROTECTION', 'CSRF protection');
    }
  }

  // Protected content is refused outright without this header, so it goes on
  // every proxied call rather than on a list of paths that would drift.
  const locale = contentLocale(request.headers.get('accept-language'));

  const existingDeviceId = await getDeviceId();
  const deviceId = existingDeviceId ?? newDeviceId();
  const isNewDevice = existingDeviceId === null;

  // Built BEFORE the auth branch, because it is needed by both.
  //
  // It used to be built after, which meant the unauthenticated path below sent
  // only `pathStr` — silently discarding the whole query string. That is why
  // `?departmentId=…` and `?studyType=…` appeared to work for a signed-in
  // student and did nothing on the registration screen, where nobody is signed
  // in yet: the student was shown the platform-wide year list no matter which
  // college they had just picked.
  const url = new URL(request.url);
  const queryString = url.searchParams.toString();
  const isRedgePlayback = /^playback\/tickets\/[\w-]+\/(?:widevine|dash\/[\w-]+\/manifest\.mpd)$/.test(pathStr);
  const playbackTicketRequest = method === 'POST' && /^playback\/videos\/[\w-]+\/ticket$/.test(pathStr);
  const redgeLessonRequest = process.env.NEXT_PUBLIC_REDGE_WIDEVINE === 'true' && method === 'GET' &&
    /^lessons\/(?:by-video\/)?[\w-]+$/.test(pathStr);
  const userAgent = playbackTicketRequest || redgeLessonRequest
    ? request.headers.get('user-agent')?.slice(0, 512)
    : undefined;
  const backendPath = queryString ? `${pathStr}?${queryString}` : pathStr;

  const accessToken = await getAccessToken();
  if (!accessToken) {
    if (isPublicReadPath(method, pathStr)) {
      // Registration lists, read before the student has an account. No token,
      // no refresh and no cookies are involved, so this path ends here.
      try {
        const result = await backendRequest({ method, path: `/${backendPath}`, locale });
        return NextResponse.json({ success: true, data: result.data, meta: result.meta });
      } catch (e) {
        const apiErr = asApiError(e);
        return jsonError(apiErr.status, apiErr.code, apiErr.message);
      }
    }
    return jsonError(401, 'UNAUTHORIZED', 'Not signed in');
  }

  let body: unknown;
  if (method !== 'GET' && method !== 'DELETE') {
    const text = await request.text();
    if (text) {
      try {
        body = JSON.parse(text);
      } catch {
        return jsonError(400, 'INVALID_JSON', 'Invalid JSON body');
      }
    }
  }

  const redgeBody = body as { videoId?: unknown; kind?: unknown } | undefined;
  const traceKind = redgeBody?.kind === 'certificate' || redgeBody?.kind === 'license' ? redgeBody.kind : undefined;
  const traceId = method === 'POST' && isRedgePlayback && pathStr.endsWith('/widevine') &&
    redgeBody?.videoId === REDGE_DIAGNOSTIC_VIDEO && traceKind && REDGE_DIAGNOSTIC_ACTIVE()
    ? redgeDiagnosticId(request.headers.get(REDGE_DIAGNOSTIC_HEADER)) : undefined;
  const traceResponse = (response: NextResponse, upstreamStatus: number) => {
    if (traceId && traceKind) {
      response.headers.set(REDGE_DIAGNOSTIC_HEADER, traceId);
      response.headers.set('x-redge-trace-kind', traceKind);
      console.info('redge_pilot_transport', { traceId, kind: traceKind, upstreamStatus, status: response.status });
    }
    return response;
  };

  // --- attempt 1 ------------------------------------------------------------
  try {
    const result = await backendRequest({
      method,
      path: `/${backendPath}`,
      body,
      accessToken,
      deviceId,
      locale,
      userAgent,
      requestId: traceId,
    });

    const response = NextResponse.json({ success: true, data: result.data, meta: result.meta });
    if (isNewDevice) setDeviceIdCookie(response, deviceId);
    if (isRedgePlayback) response.headers.set('cache-control', 'private, no-store');
    syncProfileSnapshot(response, method, pathStr, result.data);
    return traceResponse(response, result.status);
  } catch (e) {
    const apiErr = asApiError(e);

    if (apiErr.status !== 401) {
      return traceResponse(jsonError(apiErr.status, apiErr.code, apiErr.message), apiErr.status);
    }

    // A 401 about a playback ticket, not about the session: relay it without
    // refreshing and without touching the cookies (lib/proxy-rules.ts).
    if (isResourceLevelUnauthorized(apiErr.status, apiErr.code)) {
      return jsonError(RESOURCE_LEVEL_401_RELAY_STATUS, apiErr.code, apiErr.message);
    }

    // --- refresh ------------------------------------------------------------
    const refreshToken = await getRefreshToken();
    if (!refreshToken) {
      return jsonError(401, 'UNAUTHORIZED', 'Not signed in');
    }

    if (isRefreshCoolingDown()) {
      // A refresh failed very recently for a reason unrelated to the token.
      // Retrying now would hammer the failing endpoint.
      //
      // Reported as retryable, NOT as the original 401. `endsSession()` treats
      // any 401 as fatal and the client clears the cookies and returns to
      // sign-in, so relaying the upstream 401 here turned one unreachable
      // backend into a logout — while the session itself was still perfectly
      // valid. The student stays signed in and the next request tries again.
      return jsonError(
        503,
        'SESSION_REFRESH_UNAVAILABLE',
        'Your session could not be renewed right now. Please try again.'
      );
    }

    // Captured before the refresh starts. Sign-out and sign-in bump the
    // generation, so a result that arrives afterwards is discarded instead of
    // resurrecting a dead session or overwriting a newer account's tokens.
    const generationAtRefresh = currentSessionGeneration();

    const outcome = await singleFlightRefresh(refreshToken, () =>
      performRefresh(refreshToken)
    );

    if (!outcome.ok) {
      if (isDefinitiveRefreshRejection(outcome)) {
        // The refresh token is gone, expired, revoked or was already rotated by
        // someone else. The session cannot be recovered: drop it so the browser
        // stops presenting dead cookies.
        const response = jsonError(outcome.status || 401, outcome.code, outcome.message);
        clearSessionCookies(response);
        return response;
      }
      // Inconclusive (5xx / 429 / timeout). Keep the session, but stop trying for
      // a cooldown so one broken refresh cannot become a refresh storm.
      //
      // The comment above used to say "report the original 401" — which is
      // exactly the bug: a 401 here ends the session client-side no matter how
      // valid it still is. Retryable is the honest answer, because nothing has
      // said this session is over.
      noteRefreshFailure();
      return jsonError(
        503,
        'SESSION_REFRESH_UNAVAILABLE',
        'Your session could not be renewed right now. Please try again.'
      );
    }

    // The refresh may have been overtaken: the user signed out or signed in
    // again while it was in flight. Writing these cookies would resurrect a dead
    // session or overwrite a newer account's tokens.
    if (currentSessionGeneration() !== generationAtRefresh) {
      return jsonError(401, 'SESSION_CHANGED', 'Session changed during refresh');
    }

    const currentRefreshToken = await getRefreshToken();
    if (!mayApplyRefreshResult(currentRefreshToken, refreshToken)) {
      return jsonError(401, 'SESSION_CHANGED', 'Session changed during refresh');
    }

    // --- attempt 2: exactly one retry, with the new access token ------------
    // Deliberately not wrapped in another refresh attempt. A retry that itself
    // refreshed would be the infinite 401 → refresh → 401 loop; if the fresh
    // access token is already rejected, the answer is a hard 401.
    try {
      const retryResult = await backendRequest({
        method,
        path: `/${backendPath}`,
        body,
        accessToken: outcome.accessToken,
        deviceId,
        locale,
        userAgent,
      });

      const response = NextResponse.json({
        success: true,
        data: retryResult.data,
        meta: retryResult.meta,
      });

      setSessionCookies(response, {
        accessToken: outcome.accessToken,
        refreshToken: outcome.refreshToken,
      });
      if (isNewDevice) setDeviceIdCookie(response, deviceId);
      if (isRedgePlayback) response.headers.set('cache-control', 'private, no-store');
      syncProfileSnapshot(response, method, pathStr, retryResult.data);

      return response;
    } catch (retryErr) {
      const retryApiErr = asApiError(retryErr);
      // The refresh worked, but the retried request answered a ticket-level
      // 401: relay it as 410 and keep (persist) the freshly rotated session.
      const resourceLevel = isResourceLevelUnauthorized(retryApiErr.status, retryApiErr.code);

      const response = jsonError(
        resourceLevel ? RESOURCE_LEVEL_401_RELAY_STATUS : retryApiErr.status,
        retryApiErr.code,
        retryApiErr.message,
      );

      if (retryApiErr.status === 401 && !resourceLevel) {
        // A brand-new access token was rejected straight away. The session is not
        // recoverable, and continuing to hold cookies would only produce the same
        // 401 on the next request.
        clearSessionCookies(response);
      } else {
        // The refresh itself succeeded, so the rotation happened server-side.
        // Persist it regardless, otherwise the rotated-away refresh token is
        // lost and the next request re-presents a spent one — which is precisely
        // the TOKEN_REUSE condition this whole mechanism exists to avoid.
        setSessionCookies(response, {
          accessToken: outcome.accessToken,
          refreshToken: outcome.refreshToken,
        });
      }

      return response;
    }
  }
}

function isProfileSnapshot(value: unknown): value is ProfileSnapshot {
  if (value === null || typeof value !== 'object') return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v.id === 'string' &&
    typeof v.fullName === 'string' &&
    typeof v.phone === 'string' &&
    typeof v.role === 'string' &&
    typeof v.status === 'string'
  );
}

/**
 * Keeps the header's user snapshot current. A successful read of `/auth/me`
 * is the authoritative user, so it replaces the cookie written at sign-in —
 * the web equivalent of the mobile app's `refreshUser()`.
 */
function syncProfileSnapshot(response: NextResponse, method: string, pathStr: string, data: unknown): void {
  if (method !== 'GET' || pathStr.replace(/^\/+|\/+$/g, '') !== 'auth/me') return;
  if (isProfileSnapshot(data)) setProfileCookie(response, data);
}

/**
 * Performs the one refresh permitted for a given refresh token.
 *
 * Isolated so `singleFlightRefresh` has a single, auditable call site, and so
 * the mapping from backend failure to `RefreshOutcome` can be tested without a
 * request context.
 */
async function performRefresh(refreshToken: string): Promise<RefreshOutcome> {
  try {
    const result = await backendRequest<{
      accessToken: string;
      refreshToken: string;
    }>({
      method: 'POST',
      path: '/auth/refresh',
      body: { refreshToken },
    });

    return {
      ok: true,
      accessToken: result.data.accessToken,
      refreshToken: result.data.refreshToken,
    };
  } catch (e) {
    const apiErr = asApiError(e);

    return {
      ok: false,
      status: httpStatusFor(apiErr),
      code: apiErr.code,
      message: apiErr.message,
    };
  }
}
