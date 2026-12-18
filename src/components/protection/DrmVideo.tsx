'use client';

import * as React from 'react';
// Bundles shaka-player into this route instead of fetching it from a CDN at
// runtime, so a CDN outage cannot take protected playback down.
//
// The namespace import is REQUIRED, and a bare side-effect import is not enough.
// shaka-player's UMD wrapper only assigns `window.shaka` on its third branch --
// the one taken when there is no module system. Under a bundler `exports` is
// always defined, so the wrapper populates the module's exports and leaves the
// global permanently undefined. Reading `window.shaka` here therefore always
// yielded `undefined`, and this component bailed out before ever constructing a
// player or requesting the manifest. See src/types/shaka-player.d.ts, which
// declares the module boundary so this import resolves at all.
import * as shaka from 'shaka-player';
import 'shaka-player/dist/controls.css';

import {
  needsNativeFairPlayHls,
  streamingConfigForNativeHls,
} from '@/lib/fairplay-native-hls';
import { Watermark } from '@/components/protection/Watermark';
import {
  buildFairPlayLicenseRequest,
  fairPlayStageFromErrorDetail,
  parseFairPlayLicenseResponse,
  traceInitDataTransform,
  videoErrorDetail,
} from '@/lib/fairplay';
import {
  DEFAULT_FAIRPLAY_DIAG_FLAGS,
  appendTraceEvent,
  fairPlayConfigTokens,
  fairPlayKeySystems,
  formatTrace,
  keySystemToken,
  licenceHttpStatusFromError,
  nativeErrorClass,
  nativeErrorDomainCode,
  parseFairPlayDiagFlags,
  type TraceEntry,
} from '@/lib/drm-diagnostics';
import { needsSafariOnMac } from '@/lib/playback-platform';
import { registerRedgeMedia } from '@/lib/redge-media-request';
import { createRedgeQaTrace, REDGE_QA_STORAGE_KEY } from '@/lib/redge-qa-trace';
import {
  createRestoreRetry,
  createSegmentRecovery,
  isTransientLicenceFailure,
  isTransientRestoreFailure,
  isTransientSegmentFailure,
  REDGE_TICKET_UNAVAILABLE,
} from '@/lib/redge-segment-recovery';
import { REDGE_DIAGNOSTIC_ACTIVE, REDGE_DIAGNOSTIC_HEADER, REDGE_DIAGNOSTIC_VIDEO, redgeDiagnosticId, redgeHttpFailure, redgeResponseMetadata } from '@/lib/redge-diagnostic';

/**
 * Shown instead of the generic "not permitted" when a Mac fails key-system
 * negotiation in a non-Safari browser.
 *
 * Chrome, Edge, Firefox and every other non-WebKit browser on macOS implement
 * Widevine in software only (L3); macOS gives them no hardware-secure path,
 * and this component requests `HW_SECURE_ALL` with no software fallback - so
 * `requestMediaKeySystemAccess` refuses them by design. Safari is the one
 * browser on a Mac with a DRM the platform can satisfy (FairPlay), and the
 * ticket request already routes Safari to it (lib/playback-platform.ts).
 * Nothing here changes the DRM request; it only tells the viewer what works.
 */
const MAC_USE_SAFARI_MESSAGE =
  'On a Mac, protected video plays in Safari only. Please open this lesson in Safari.';

/**
 * DRM video playback for Gumlet-backed lessons.
 *
 * WHY A SECOND PLAYER EXISTS
 *
 * hls.js has no EME/DRM support at all, so an HLS.js player can never request a
 * Widevine or FairPlay licence. Gumlet delivers DRM content as CENC-encrypted
 * DASH, which requires a player that speaks EME. Shaka is the player Gumlet's
 * own documentation recommends for browser DRM, so this is the documented
 * integration path rather than a custom one.
 *
 * SECURITY NOTES
 *
 *   * This component receives ONLY the short-lived signed licence URL minted by
 *     our backend. The Gumlet signing secret never reaches the client: the
 *     backend puts it nowhere in the ticket response, and the frontend has no
 *     code that could use it.
 *   * There is deliberately NO fallback to an unprotected source. If DRM init
 *     fails, the user sees an error and the lesson does not play. Silently
 *     swapping in a plain stream would defeat the point of the lesson being
 *     DRM-protected.
 *   * `videoRobustness` is what we REQUEST from the browser. It is not evidence
 *     that the negotiated Widevine security level is L1, and this component
 *     makes no such claim. The level is not observable from EME.
 */

import { allowRedgeLicenseRecovery, REDGE_SERVICE_CERTIFICATE_REQUEST, redgeCertificates, RedgeMediaRoutes, redgeManifestUrls, redgeProxyRoutes, widevineServiceCertificate, wrapRedgeChallenge, unwrapRedgeResponse } from '@/lib/redge-transport';
import { PLAYBACK_RATES, usePlayerStore } from '@/store/stores';
import { WEB_REQUEST_HEADER } from '@/lib/web-request';
import { RedgeClientStats } from '@/lib/redge-client-stats';
import { ticketRemainingMs, ticketServerNow, type TimedTicket } from '@/lib/redge-ticket-clock';

function setProtectedPlaybackRate(player: shaka.Player, video: HTMLVideoElement, rate: number) {
  video.defaultPlaybackRate = rate;
  // Shaka keeps the requested rate while buffering and leaves paused media paused.
  player.cancelTrickPlay();
}
/** What the backend ticket hands the player. */
export type DrmTicket = {
  redgeVideoId?: string;
  /** Short-lived, asset-scoped Widevine/FairPlay licence URL, signed server-side. */
  licenseUrl: string | null;
  certificateUrl: string | null;
  scheme: 'widevine' | 'fairplay' | 'none';
};

type RedgeGrant = TimedTicket & { ticketId: string; heartbeatIntervalSeconds: number };

type Props = {
  manifestUrl: string;
  getRedgeTicket?: () => RedgeGrant | null;
  renewRedgeTicket?: () => Promise<void> | undefined;
  initialPosition?: number;
  drm: DrmTicket;
  captions: { language: string; label: string; url: string; isDefault: boolean }[];
  captionsEnabled: boolean;
  watermark: { primary: string; secondary: string; opacity: number; moveIntervalSeconds: number };
  /** Called when the backend asks us to stop (revoked, capture detected). */
  onTerminate?: (reason: string) => void;
  onError?: (message: string) => void;
  onPlayback?: () => void;
  onPause?: () => void;
  onTimeUpdate?: () => void;
  onEnded?: () => void;
  /** Seek / stall boundaries, so the page's watch clock never credits them. */
  onSeeking?: () => void;
  onSeeked?: () => void;
  onWaiting?: () => void;
  /**
   * The media element once the player is attached, and `null` when it is torn
   * down. Lets the page's playback session read the position and pause on a
   * server stop. Read through a ref: never an effect dependency.
   */
  onMediaElement?: (element: HTMLMediaElement | null) => void;
};


/** How long a licence expiry waits for the session's next ticket before giving up. */
const EXPIRY_RENEWAL_WAIT_MS = 20_000;
/** How often a Redge player reports its counters (and once more when it closes). */
const REDGE_STATS_INTERVAL_MS = 5 * 60_000;
/** Minimum gap between renewal requests while waiting (the session dedups in-flight ones). */
const EXPIRY_RENEWAL_SPACING_MS = 2_000;
/** A second expiry this soon after a reload started is a loop, not a renewal. */
const EXPIRY_RELOAD_COOLDOWN_MS = 10_000;
/** How long an expiry reload waits for its licence outcome before carrying on. */
const RELOAD_LICENCE_WAIT_MS = 15_000;
/** After a play that starts without a live grant, how long requests wait for the session's new ticket. */
const PAUSED_HOLD_PLAYING_WAIT_MS = 15_000;
/** Licence failures that belong to the expiry reload in progress. */
const RELOAD_LICENCE_FAILURES: ReadonlySet<number> = new Set([
  shaka.util.Error.Code.LICENSE_REQUEST_FAILED,
  shaka.util.Error.Code.LICENSE_RESPONSE_REJECTED,
  shaka.util.Error.Code.FAILED_TO_GENERATE_LICENSE_REQUEST,
]);

export default function DrmVideo({
  manifestUrl,
  getRedgeTicket,
  renewRedgeTicket,
  initialPosition,
  drm,
  captions,
  captionsEnabled,
  watermark,
  onTerminate,
  onError,
  onPlayback,
  onPause,
  onTimeUpdate,
  onEnded,
  onSeeking,
  onSeeked,
  onWaiting,
  onMediaElement,
}: Props) {
  const protectedAreaRef = React.useRef<HTMLDivElement | null>(null);
  const videoRef = React.useRef<HTMLVideoElement | null>(null);
  const playerRef = React.useRef<shaka.Player | null>(null);
  const [qualityHeights, setQualityHeights] = React.useState<number[]>([]);
  const [quality, setQuality] = React.useState('auto');
  const [qualityBusy, setQualityBusy] = React.useState(false);
  const rate = usePlayerStore((state) => state.rate);
  const setRate = usePlayerStore((state) => state.setRate);
  const arabic = typeof document !== 'undefined' && document.documentElement.lang.startsWith('ar');
  const [fatal, setFatal] = React.useState<string | null>(null);
  // Sanitised stage code, rendered on screen as well as logged. A student on a
  // phone has no console, so a code only in the console is a code nobody can
  // report back. Always a fixed token: never a URL, token, certificate or
  // Shaka message.
  const [stage, setStage] = React.useState<string | null>(null);
  // Ordered, sanitised trace of how far playback actually got. A single error
  // code cannot say whether the licence was ever requested, and that is the one
  // thing that separates a FairPlay contract failure from a media-layer failure.
  // Every token here is a fixed literal, a small integer, or a pattern-checked
  // identifier (lib/drm-diagnostics.ts). Each carries the ms since this player
  // effect started, and a repeat count, so timing and duplicate events (e.g. a
  // second `encrypted` event) are visible rather than inferred from ordering.
  const [trace, setTrace] = React.useState<TraceEntry[]>([]);
  const traceStartRef = React.useRef(0);
  const mark = React.useCallback((token: string) => {
    const atMs = performance.now() - traceStartRef.current;
    setTrace((prev) => appendTraceEvent(prev, token, atMs));
  }, []);

  /**
   * Safe snapshot of the media element: whether MediaKeys were attached at that
   * moment and, on failure, Safari's native error domain/code (never the
   * message text), readyState and networkState.
   */
  const markMediaState = React.useCallback(
    (where: 'ERR' | 'ENC') => {
      const element = videoRef.current;
      if (!element) return;
      mark(`MK_AT_${where}_${element.mediaKeys ? 1 : 0}`);
      if (where === 'ERR') {
        const native = nativeErrorDomainCode(element.error?.message);
        if (native) mark(`NERR_${native}`);
        // Subject of the native message as a FIXED token. The message itself
        // quotes the source URL, so it is classified and dropped - never
        // returned, logged or rendered. See lib/drm-diagnostics.ts for why
        // there is deliberately no codec/format category.
        mark(`NMSG_${nativeErrorClass(element.error?.message)}`);
        mark(`RS_${element.readyState}_NS_${element.networkState}`);
      }
    },
    [mark],
  );

  /**
   * Which engine Shaka actually chose.
   *
   * `video.mediaSource` is non-null only while the element is under Media
   * Source Extensions control, so this reads the routing decision directly
   * through a public DOM API instead of inferring it. That matters because
   * Shaka's native-vs-MSE choice is not purely configuration: it also depends on
   * the manifest response's Content-Type, so a ticket can be routed onto MSE
   * even with every native flag set. FairPlay over MSE is the exact failure
   * this branch exists to prevent, and `LIC_REQ` only proves the DRM engine ran
   * - which is itself the tell. Recording the route makes it unambiguous on a
   * device report instead of something to be inferred from mark ordering.
   */
  const markRoute = React.useCallback(() => {
    // `HTMLMediaElement.mediaSource` is a standard DOM property but is absent
    // from this project's TypeScript DOM lib, so it is read through one narrow
    // optional property rather than a cast of the whole element. The value is
    // only ever tested for truthiness - nothing about it is ever emitted.
    const element = videoRef.current as (HTMLVideoElement & { mediaSource?: unknown }) | null;
    mark(element?.mediaSource ? 'ROUTE_MSE' : 'ROUTE_NATIVE');
  }, [mark]);

  // Keep the latest callbacks reachable without making them effect dependencies,
  // which would tear down and rebuild the player on every parent render.
  const cbs = React.useRef({
    onTerminate,
    onError,
    onPlayback,
    onPause,
    onTimeUpdate,
    onEnded,
    onSeeking,
    onSeeked,
    onWaiting,
    onMediaElement,
  });
  const redgeCallbacks = React.useRef({ getRedgeTicket, renewRedgeTicket, initialPosition });
  redgeCallbacks.current = { getRedgeTicket, renewRedgeTicket, initialPosition };
  cbs.current = {
    onTerminate,
    onError,
    onPlayback,
    onPause,
    onTimeUpdate,
    onEnded,
    onSeeking,
    onSeeked,
    onWaiting,
    onMediaElement,
  };

  React.useEffect(() => {
    let disposed = false;
    let abortRedge: (() => void) | undefined;
    let video: HTMLVideoElement | null = null;
    // Redge only: licences, reloads, recoveries and failures per watched time,
    // reported as counts (no ticket, video or position) every few minutes and
    // when the player closes. Best effort: a refused report changes nothing.
    const redgeStats = drm.redgeVideoId ? new RedgeClientStats() : null;
    const reportRedgeStats = () => {
      const report = redgeStats?.take();
      if (!report) return;
      void fetch('/api/proxy/playback/redge/client-stats', {
        method: 'POST', keepalive: true, credentials: 'same-origin', cache: 'no-store',
        headers: { 'content-type': 'application/json', [WEB_REQUEST_HEADER]: '1' },
        body: JSON.stringify(report),
      }).catch(() => undefined);
    };
    const redgeStatsTimer = redgeStats ? window.setInterval(reportRedgeStats, REDGE_STATS_INTERVAL_MS) : undefined;
    if (redgeStats) window.addEventListener('pagehide', reportRedgeStats);

    traceStartRef.current = performance.now();
    setTrace([]);
    if (drm.redgeVideoId) {
      setQualityHeights([]);
      setQuality('auto');
      setQualityBusy(false);
    }

    (async () => {
      if (!videoRef.current) return;

      // --- contract checks: refuse, do not downgrade -----------------------
      if (drm.scheme === 'none' || !drm.licenseUrl) {
        setStage('FP_NO_LICENSE');
        setFatal('This lesson requires DRM, but the server did not return a licence. Playback is blocked.');
        return;
      }
      if (!manifestUrl) {
        setStage('FP_NO_MANIFEST');
        setFatal('This lesson has no manifest URL. Playback is blocked.');
        return;
      }

      // Shaka is imported as a module (see the import at the top of this file),
      // so it is available here in every bundler context. The previous
      // `window.shaka` lookup was always undefined and short-circuited this
      // effect before a player or manifest request was ever made.
      if (disposed || !videoRef.current) return;

      shaka.polyfill.installAll();
      if (!shaka.Player.isBrowserSupported()) {
        setStage('BROWSER_UNSUPPORTED');
        setFatal('This browser cannot play protected video. Try the latest Chrome or Edge.');
        return;
      }

      const player = new shaka.Player();
      playerRef.current = player;
      video = videoRef.current;

      const widevine = 'com.widevine.alpha';
      const isFairPlay = drm.scheme === 'fairplay';
      // A Mac in a non-Safari browser holds a Widevine ticket it can never
      // satisfy at HW_SECURE_ALL (see MAC_USE_SAFARI_MESSAGE). Decided once,
      // up front, from the user agent only; recorded as a fixed trace token so
      // a device report says which case this was.
      const macNeedsSafari =
        !isFairPlay && needsSafariOnMac(typeof navigator === 'undefined' ? null : navigator);
      if (macNeedsSafari) mark('UA_MAC_NONSAFARI');
      // Diagnostic experiments (lib/drm-diagnostics.ts). OFF unless the page URL
      // carries exactly `fpks=1_0` or `fpcors=0`, and FairPlay-only: a
      // Widevine ticket never reads them. With no flag the FairPlay key systems
      // are `com.apple.fps` then `com.apple.fps.1_0`, both with a licence
      // server and the certificate - the production configuration.
      const diag = isFairPlay
        ? parseFairPlayDiagFlags(typeof window === 'undefined' ? '' : window.location.search)
        : DEFAULT_FAIRPLAY_DIAG_FLAGS;
      const fairPlayKeySystemList = fairPlayKeySystems(diag);
      if (isFairPlay) {
        for (const token of fairPlayConfigTokens(diag)) mark(token);
        // `fpcors=0`: drop the attribute before Shaka assigns any source.
        if (diag.omitCrossOrigin) video.removeAttribute('crossorigin');
      }

      // FairPlay on Safari: use the native HLS engine.
      //
      // Shaka supports FairPlay ONLY through native `src=` playback, never
      // through MSE - shaka-project/shaka-player#2096, Shaka maintainer:
      // "We only support FairPlay through native src= playback, we don't
      //  support it through MSE playback."
      //
      // `preferNativeHls` is what selects that route. `attach()` must STILL be
      // called, and that is the subtle part: attach() is not "switch MSE on".
      // In shaka-player 4.11.7 it is the ONLY thing that assigns the player's
      // internal media element (`c.h = a`), and `load()` opens with
      // `if (!d.h) throw new T(2, 7, 7002)` - CONTENT.NO_VIDEO_ELEMENT.
      //
      // So skipping attach() on this path produced exactly that: every FairPlay
      // ticket failed at load() with DRM_PLAYBACK_NO_VIDEO_ELEMENT, before any
      // manifest request. An earlier revision of this file guarded attach() with
      // `if (!useNativeHls)`; that was wrong. With preferNativeHls set, attach()
      // binds the element and load() then routes to the native engine instead of
      // the MSE one - which is the supported FairPlay path and the fix for the
      // MEDIA_3 decode failure.
      const useNativeHls = needsNativeFairPlayHls(drm);
      if (useNativeHls) {
        mark('NATIVE_HLS');
        player.configure(streamingConfigForNativeHls());
      }

      // Always attach. Required on BOTH paths; see above.
      await player.attach(video);
      if (disposed) return;

      const redgeVideoId = drm.redgeVideoId;
      const updateQualityOptions = () => {
        const heights = player.getVariantTracks().flatMap(({ height }) => height ? [height] : []);
        setQualityHeights([...new Set(heights)].sort((a, b) => a - b));
      };
      const redgeCompatibilityMessage = () => document.documentElement.lang.startsWith('ar')
        ? 'لا يمكن تشغيل هذا الفيديو على جهازك بالإعدادات الحالية لأن متطلبات الحماية غير متوفرة. جرّب إصدارًا حديثًا من Chrome أو Edge، أو استخدم تطبيق Student Center.'
        : 'This browser could not enable the required video protection. Try an updated Chrome or Edge, or use the Student Center app.';
      const currentRedgeGrant = () => {
        const ticket = redgeCallbacks.current.getRedgeTicket?.();
        return ticketRemainingMs(ticket, performance.now()) > 0 ? ticket! : null;
      };
      // The ticket the CDM's current licence was requested with. Its duration
      // is bound to that ticket's remaining life, so when the licence expires
      // that ticket is spent: only a newer one can license the reload.
      let licensedTicketId: string | null = null;
      // A licence that expired while the video was paused, waiting for play.
      // Renewing it at once would spend a licence (and a heartbeat) on a paused
      // player, and after the idle release there is no ticket to renew it with.
      let expiryPending = false;
      // Until when requests wait for the session's re-issued ticket after a
      // play that started without one (the page resumes a parked session on
      // that same 'play' event). Plays with a live grant leave this alone.
      let resumeHoldUntil = -Infinity;
      let qaEnabled = false;
      try {
        qaEnabled = Boolean(redgeVideoId && sessionStorage.getItem(REDGE_QA_STORAGE_KEY) === redgeVideoId);
      } catch {
        // The diagnostic is optional when session storage is unavailable.
      }
      const qaTrace = qaEnabled
        ? createRedgeQaTrace((entry) => console.info('redge_qa_trace', entry))
        : undefined;
      if (redgeVideoId) {
        const engine = player.getNetworkingEngine();
        if (!engine) throw new Error('Protected playback unavailable');
        const types = shaka.net.NetworkingEngine.RequestType;
        const currentTicket = () => disposed ? null : currentRedgeGrant()?.ticketId ?? null;
        const manifestRequests = new AbortController();
        /**
         * Resolves once a live grant exists, or the player is gone, or playback
         * has run for PAUSED_HOLD_PLAYING_WAIT_MS since a play that started
         * without one (the request then goes on and fails exactly as before).
         * No bound while paused: a parked player may stay parked for as long
         * as the student is away, and nothing is fetched while it waits.
         */
        const waitForGrantAfterPause = async () => {
          while (!disposed && !currentRedgeGrant()) {
            if (video && !video.paused && performance.now() >= resumeHoldUntil) return;
            await new Promise((resolve) => window.setTimeout(resolve, 250));
          }
        };
        // Every Redge request (filter, and each segment send including retries)
        // passes here: no live grant while paused or right after a resume waits.
        const holdWhileParked = async () => {
          if (currentTicket() || !(video?.paused || performance.now() < resumeHoldUntil)) return;
          mark('RD_PAUSED_HOLD');
          await waitForGrantAfterPause();
        };
        const routes = new RedgeMediaRoutes(currentTicket, async (ticketId) => {
          const response = await fetch(redgeProxyRoutes(ticketId, redgeVideoId).manifest, {
            cache: 'no-store',
            redirect: 'error',
            credentials: 'same-origin',
            signal: AbortSignal.any([manifestRequests.signal, AbortSignal.timeout(10_000)]),
          });
          void qaTrace?.({ phase: 'manifest-refresh', ticket: ticketId, status: response.status });
          if (!response.ok) throw new Error('Playback manifest unavailable');
          return redgeManifestUrls(new TextDecoder().decode(unwrapRedgeResponse(await response.arrayBuffer(), 'manifest')));
        }, () => ticketServerNow(currentRedgeGrant(), performance.now()));
        const media = registerRedgeMedia(shaka, routes, currentTicket, qaTrace, holdWhileParked);
        abortRedge = () => {
          manifestRequests.abort();
          media.unregister();
        };
        let lastRenewal = -Infinity;
        let renewing: Promise<void> | undefined;
        const tracing = redgeVideoId === REDGE_DIAGNOSTIC_VIDEO && REDGE_DIAGNOSTIC_ACTIVE() &&
          new URLSearchParams(window.location.search).get('redgeTrace') === '1';
        let traceEvents = 0;
        function trace(event: string, metadata: Record<string, string | number | null | undefined> = {}) {
          if (tracing && !disposed && traceEvents < 24) {
            traceEvents += 1;
            mark(event);
            console.info('redge_pilot_browser', { event, ...metadata });
          }
        }
        if (tracing) {
          const recordCdmUpdate = () => trace('RD_CDM_UPDATE');
          player.addEventListener('drmsessionupdate', recordCdmUpdate);
          player.addEventListener('keystatuschanged', () => {
            const statuses = Object.values(player.getKeyStatuses());
            trace('RD_KEY_STATUS', {
              usable: statuses.filter((status) => status === 'usable').length,
              expired: statuses.filter((status) => status === 'expired').length,
              restricted: statuses.filter((status) => status === 'output-restricted').length,
            });
          });
          player.addEventListener('error', (event) => {
            const detail = (event as CustomEvent<{ code?: number; category?: number; severity?: number }>).detail;
            trace('RD_DRM_ERROR', {
              code: detail?.code ?? null,
              category: detail?.category ?? null,
              severity: detail?.severity ?? null,
              ...redgeHttpFailure(detail),
            });
          });
        }
        engine.registerRequestFilter(async (type, request) => {
          if (type !== types.LICENSE && type !== types.SEGMENT && type !== types.MANIFEST) return;
          // Paused with no live grant (the session's idle release gave the
          // ticket back), or just resumed from that: hold this request until
          // the session has re-issued a ticket through the normal server
          // checks. Failing it instead (a seek or buffer refill while parked)
          // ended the lesson with "Protected playback failed". Nothing is
          // fetched meanwhile, so this widens no access.
          await holdWhileParked();
          if (!currentTicket() && !renewing && performance.now() - lastRenewal >= 5000) {
            lastRenewal = performance.now();
            renewing = Promise.resolve(redgeCallbacks.current.renewRedgeTicket?.()).finally(() => { renewing = undefined; });
          }
          if (renewing) await renewing;
          const ticketId = currentTicket();
          if (!ticketId || disposed) throw new Error('Playback ticket unavailable');
          if (type === types.SEGMENT) {
            request.uris = request.uris.map(media.uri);
            return;
          }
          const target = redgeProxyRoutes(ticketId, redgeVideoId);
          request.uris = [type === types.LICENSE ? target.license : target.manifest];
          if (type !== types.LICENSE) return;
          if (!request.body) throw new Error('Invalid playback challenge');
          const challenge = request.body;
          mark(challenge.byteLength < 50 ? 'RD_CERT_REQ' : 'RD_LICENSE_REQ');
          redgeStats?.count(challenge.byteLength < 50 ? 'certificateRequests' : 'licenceRequests');
          if (challenge.byteLength >= 50) licensedTicketId = ticketId;
          if (qaTrace) {
            void qaTrace({ phase: 'license-request', ticket: ticketId,
              expiresInMs: ticketRemainingMs(currentRedgeGrant(), performance.now()) });
          }
          request.body = new TextEncoder().encode(wrapRedgeChallenge(challenge, redgeVideoId)).buffer;
          request.headers['content-type'] = 'application/json';
          request.headers[WEB_REQUEST_HEADER] = '1';
          if (tracing && REDGE_DIAGNOSTIC_ACTIVE() && typeof crypto.randomUUID === 'function') {
            const traceId = crypto.randomUUID();
            request.headers[REDGE_DIAGNOSTIC_HEADER] = traceId;
            trace('RD_TRACE_SEND', {
              traceId,
              kind: challenge.byteLength < 50 ? 'certificate' : 'license',
              bytes: redgeResponseMetadata(undefined, undefined, challenge.byteLength).bytes,
            });
          }
          request.retryParameters = { ...request.retryParameters, maxAttempts: 1 };
        });
        engine.registerResponseFilter((type, response) => {
          if (type === types.LICENSE || type === types.MANIFEST) {
            if (qaTrace) {
              const ticketId = /\/playback\/tickets\/([\w-]{1,64})\//.exec(response.originalUri ?? response.uri)?.[1];
              void qaTrace({ phase: type === types.LICENSE ? 'license-response' : 'manifest',
                ticket: ticketId, status: response.status });
            }
            const traceId = tracing && type === types.LICENSE
              ? redgeDiagnosticId(response.headers[REDGE_DIAGNOSTIC_HEADER]) : undefined;
            if (tracing && type === types.LICENSE) {
              const kind = response.headers['x-redge-trace-kind'];
              trace('RD_TRACE_RESPONSE', {
                traceId,
                kind: kind === 'certificate' || kind === 'license' ? kind : undefined,
                ...redgeResponseMetadata(response.status, response.headers['content-type'], response.data.byteLength),
              });
            }
            try {
              response.data = unwrapRedgeResponse(response.data, type === types.LICENSE ? 'payload' : 'manifest');
            } catch (error) {
              if (type === types.LICENSE) trace('RD_TRACE_DECODE_FAILED', { traceId });
              throw error;
            }
            if (type === types.LICENSE) trace('RD_TRACE_DECODE_OK', { traceId });
            if (type === types.LICENSE) mark('RD_DRM_RESPONSE');
            if (type === types.MANIFEST) {
              const urls = redgeManifestUrls(new TextDecoder().decode(response.data));
              const manifestTicket = urls[0] ? new URL(urls[0]).searchParams.get('tid') : null;
              if (!manifestTicket) throw new Error('Playback manifest has no ticket');
              routes.remember(manifestTicket, urls);
            }
          }
        });
      }

      // Shaka's own default init-data transform, read before anything overrides
      // it. The FairPlay branch below wraps it for the trace and delegates to it.
      const shakaDefaultInitDataTransform = player.getConfiguration().drm.initDataTransform;

      // Redge only: the licence service's public Widevine certificate, fetched
      // once per tab. With it set, no load (first or expiry reload) makes the
      // CDM send its own certificate request: one Redge request and one API
      // round trip fewer per reload. If it cannot be fetched the CDM asks for
      // it itself, exactly as before.
      const redgeCertificate = redgeVideoId ? await redgeCertificates.get(async () => {
        const grant = currentRedgeGrant();
        if (!grant) return null;
        redgeStats?.count('certificateRequests');
        const response = await fetch(redgeProxyRoutes(grant.ticketId, redgeVideoId).license, {
          method: 'POST',
          cache: 'no-store',
          redirect: 'error',
          credentials: 'same-origin',
          headers: { 'content-type': 'application/json', [WEB_REQUEST_HEADER]: '1' },
          body: wrapRedgeChallenge(REDGE_SERVICE_CERTIFICATE_REQUEST, redgeVideoId),
          // Short: on failure the CDM asks itself, so a slow API must not hold the first frame long.
          signal: AbortSignal.timeout(5_000),
        });
        if (!response.ok) return null;
        const certificate = widevineServiceCertificate(unwrapRedgeResponse(await response.arrayBuffer(), 'payload'));
        if (!certificate) return null;
        // Proven on a throwaway MediaKeys before any load relies on it: a
        // certificate this CDM refuses is never kept, and the CDM asks itself.
        const access = await navigator.requestMediaKeySystemAccess(widevine, [{
          initDataTypes: ['cenc'],
          videoCapabilities: [{ contentType: 'video/mp4; codecs="avc1.42E01E"', robustness: 'SW_SECURE_DECODE' }],
          audioCapabilities: [{ contentType: 'audio/mp4; codecs="mp4a.40.2"', robustness: 'SW_SECURE_CRYPTO' }],
        }]);
        const probe = await access.createMediaKeys();
        return (await probe.setServerCertificate(certificate)) ? certificate : null;
      }) : null;
      if (disposed) return;
      mark(redgeCertificate ? 'RD_CERT_KEPT' : redgeVideoId ? 'RD_CERT_BY_CDM' : 'NO_RD_CERT');

      player.configure({
        drm: {
          // FairPlay ONLY - see below. Left at its default for every other key
          // system, because Widevine DASH depends on in-band PSSH parsing.
          //
          // WHY, for FairPlay only.
          //
          // Gumlet's HLS media playlist carries TWO `#EXT-X-KEY` lines: a
          // Widevine CENC PSSH as a `data:text/plain;base64,...` URI under
          // `KEYFORMAT="urn:uuid:edef8ba9-..."`, and the FairPlay entry under
          // `KEYFORMAT="com.apple.streamingkeydelivery"` with an `skd://` URI.
          // Both are `METHOD=SAMPLE-AES` over CMAF (`#EXT-X-MAP` present).
          //
          // Shaka's DRM engine registers its handler for the <video> element's
          // `encrypted` event - the ONLY thing that delivers the `skd://` init
          // data the Apple CDM needs to derive a content id - under exactly
          // this condition:
          //
          //     if (!drmInfo.initData.length && !queuedInitData &&
          //         !config.parseInbandPsshEnabled) { listenFor('encrypted') }
          //
          // With in-band PSSH parsing on, that handler is never registered.
          // Shaka instead takes the PSSH out of the CMAF init segment, requests
          // a licence for it, gets an HTTP answer, and installs a CKC the Apple
          // CDM cannot use for these segments: the track never decrypts and the
          // element reports MediaError.code 3.
          //
          // The observable signature of that state is a licence exchange with
          // NO `IDT_*` marker - `drm.initDataTransform` above marks on entry,
          // and it is only ever reached from the `encrypted` handler. That is
          // what the reported trace showed.
          //
          // This removes the Widevine PSSH from consideration on the FairPlay
          // path ONLY. It grants no access and disables no protection: the same
          // signed manifest, the same licence server and certificate, the same
          // key systems and the same entitlement checks all still apply.
          ...(isFairPlay ? { parseInbandPsshEnabled: false } : {}),
          // ...and the same PSSH still competes for the session.
          //
          // Shaka's parser maps the two key entries to two DrmInfos on the
          // SAME stream:
          //
          //   com.apple.fps       initDataType 'sinf', initData = Uint8Array(0)
          //   com.widevine.alpha  initDataType 'cenc', initData = the PSSH
          //
          // `DrmUtils.fixDrmInfo` does NOT drop a key system just because we
          // serve no licence URL for it, so both survive on the stream and
          // compete in `chooseDecodingInfo`. That chooser is the only thing
          // that decides which one the session is built from, and it is driven
          // by `preferredKeySystems`:
          //
          //   chooseDecodingInfo(tracks, current, drm.preferredKeySystems)
          //
          // with an empty list it picks by codec/key-system support alone, and
          // the PSSH-bearing DrmInfo wins. The session is then created from
          // the PSSH, `drmInfo.initData` is non-empty, and
          // `DrmEngine.attach` takes this branch instead of registering the
          // `encrypted` handler:
          //
          //   if (initData.length || queued.length || parseInbandPsshEnabled)
          //       -> no `encrypted` listener
          //
          // which is exactly the observed state: `ENC_skd` present (Safari did
          // hand us the `skd://` init data) but no `IDT_*` (our
          // `initDataTransform` was never reached), so the licence request went
          // out for the Widevine PSSH and the CKC it returned is not one the
          // Apple CDM can use for these segments.
          //
          // Naming the key systems we actually serve makes the chooser pick the
          // FairPlay DrmInfo, whose initData is legitimately empty because
          // FairPlay signalling arrives via the `encrypted` event. FairPlay
          // ONLY - Widevine must keep its own ordering untouched.
          ...(isFairPlay
            ? { preferredKeySystems: fairPlayKeySystemList }
            : {}),
          servers: isFairPlay
            ? Object.fromEntries(fairPlayKeySystemList.map((ks) => [ks, drm.licenseUrl]))
            : { [widevine]: drm.licenseUrl },
          advanced: {
            // Redge admits protected software decoding on the supported
            // desktop browsers. Shaka 4 expects a robustness string.
            [widevine]: redgeVideoId ? {
              videoRobustness: 'SW_SECURE_DECODE',
              audioRobustness: 'SW_SECURE_CRYPTO',
              ...(redgeCertificate ? { serverCertificate: new Uint8Array(redgeCertificate) } : {}),
            } : {
              videoRobustness: ['HW_SECURE_ALL'],
              audioRobustness: ['HW_SECURE_ALL'],
            },
            // The certificate goes in the nested object. `configure()` takes a
            // '.'-separated path as its first argument, so passing
            // 'drm.advanced.com.apple.fps.serverCertificateUri' would split the
            // key-system name at its dots and never reach the key system.
            ...(isFairPlay && drm.certificateUrl
              ? Object.fromEntries(
                  fairPlayKeySystemList.map((ks) => [ks, { serverCertificateUri: drm.certificateUrl }]),
                )
              : {}),
          },
          // FairPlay ONLY, at the `drm` level (Shaka 4.11.7 reads
          // `initDataTransform` only there, never from `advanced`).
          //
          // It changes nothing about the init data. It records which init-data
          // type Safari delivered (`IDT_*`) and hands the call to Shaka's own
          // default, which passes Modern EME init data through untouched and
          // rebuilds the legacy Apple layout only when Shaka's legacy media-keys
          // polyfill is installed. See `traceInitDataTransform` in
          // lib/fairplay.ts for why our previous rebuild was wrong on this path.
          ...(isFairPlay && shakaDefaultInitDataTransform
            ? {
                initDataTransform: traceInitDataTransform(shakaDefaultInitDataTransform, (initDataType) =>
                  mark(`IDT_${initDataType || 'NONE'}`),
                ),
              }
            : {}),
        },
        abr: { enabled: true },
      });

      if (isFairPlay) {
        // Whether the element ever announced encrypted media at all.
        //
        // This is the discriminator the whole diagnosis turns on. Safari only
        // fires `encrypted` once it has actually found encrypted content AND
        // EME is live on the element; Shaka's `encrypted` handler - the only
        // route to the `skd://` init data, and therefore to `IDT_*` and a
        // usable FairPlay content id - is registered behind the same conditions
        // described above. If `ENC_*` is absent the licence exchange that
        // produced LIC_REQ cannot have come from FairPlay signalling.
        //
        // Observes only. Nothing about the event is modified, and `initData` is
        // deliberately never read: it is key-adjacent material. Only the fixed
        // `initDataType` string is reported, which is a constant per spec.
        video?.addEventListener('encrypted', (event: Event) => {
          const type = (event as Event & { initDataType?: string }).initDataType;
          mark(`ENC_${type || 'NONE'}`);
          // Registered before Shaka's own listener, so this is the state Safari
          // had when it announced encrypted media.
          markMediaState('ENC');
        });
        // Safari is stalled waiting for a key (observe only).
        video?.addEventListener('waitingforkey', () => mark('WAIT_KEY'));
        // Shaka fires this only after `session.update(ckc)` RESOLVED - i.e. the
        // CDM accepted the licence. An HTTP response alone (LIC_RES) is not that.
        player.addEventListener('drmsessionupdate', () => mark('LIC_OK'));

        // Gumlet's licence server speaks JSON: it wants {"spc": "<base64>"} and
        // answers {"ckc": "<base64>"}. Shaka's generic FairPlay contract (and
        // shaka.util.FairPlayUtils.commonFairPlayResponse, which implements it)
        // expects a form-encoded `spc=` body and an optional <ckc> XML wrapper,
        // so that helper would not decode Gumlet's response. See lib/fairplay.ts
        // for the full rationale.
        const ne = player.getNetworkingEngine();
        if (!ne) {
          // Without these filters the licence exchange cannot work, so fail
          // loudly rather than degrading to a request Gumlet will reject.
          setStage('FP_NO_NETWORK_ENGINE');
          setFatal('Protected playback is unavailable: the player network stack failed to initialise.');
          return;
        }
        ne.registerRequestFilter((type, request) => {
          if (type !== shaka.net.NetworkingEngine.RequestType.LICENSE) return;
          mark('LIC_REQ');
          request.headers['Content-Type'] = 'application/json';
          request.body = buildFairPlayLicenseRequest(request.body);
        });
        ne.registerResponseFilter((type, response) => {
          if (type !== shaka.net.NetworkingEngine.RequestType.LICENSE) return;
          mark('LIC_RES');
          if (typeof response.status === 'number') mark(`LIC_HTTP_${response.status}`);
          response.data = parseFairPlayLicenseResponse(response.data);
        });
      } else {
        // Widevine/PlayReady branch: observe only. No payload is touched and no
        // DRM configuration changes - this exists so a healthy desktop/Android
        // run produces the same trace and can be compared against iOS.
        const ne = player.getNetworkingEngine();
        if (ne) {
          ne.registerRequestFilter((type) => {
            if (type === shaka.net.NetworkingEngine.RequestType.LICENSE) mark('LIC_REQ');
          });
          ne.registerResponseFilter((type) => {
            if (type === shaka.net.NetworkingEngine.RequestType.LICENSE) mark('LIC_RES');
          });
        }
        // Shaka fires this only after `session.update(ckc)` RESOLVED - i.e. the
        // CDM accepted the licence. An HTTP response alone (LIC_RES) is not
        // that. The FairPlay branch has always had this marker; without it on
        // Widevine a media-layer failure (VIDEO_ERROR) cannot say whether the
        // CDM ever accepted a licence, which is the one observation separating
        // a licence refusal from a device that cannot secure-decode. Scope
        // limit, verified in shaka 4.11.7 drm_engine.js: this event fires only
        // after `session.update()` RESOLVED - the CDM accepted the licence. It
        // does NOT imply decryption or playback; MEDIA_*, PLAYING and CANPLAY
        // remain the evidence for those stages. Observe only - no payload or
        // configuration changes.
        player.addEventListener('drmsessionupdate', () => mark('LIC_OK'));
        // The reload's licence is in once a key is usable again.
        player.addEventListener('keystatuschanged', () => {
          if (reloadLicence && Object.values(player.getKeyStatuses()).includes('usable')) reloadLicence.settle();
        });
        if (qaTrace) {
          player.addEventListener('drmsessionupdate', () => {
            // The CDM's own expiry is on this computer's clock, so Date.now() is right here.
            const expiresAt = player.getExpiration();
            void qaTrace({ phase: 'cdm-update', current: currentRedgeGrant()?.ticketId,
              expiresInMs: Number.isFinite(expiresAt) ? expiresAt - Date.now() : undefined });
          });
        }
      }

      // --- lifecycle --------------------------------------------------------
      let redgeLoaded = false;
      // Bounded restarts after a temporary gateway failure on a segment. See
      // redge-segment-recovery.ts for why, and for what it does not relax.
      const segmentRecovery = createSegmentRecovery();
      let restoringLicense = false;
      let lastLicenseRestore: { ticketId: string; startedAt: number } | null = null;
      // The licence outcome of the reload attempt in progress. Shaka does not
      // wait for the licence in `load()`, so its failure arrives as an error
      // event while the reload is still running; it used to be dropped there,
      // leaving the video frozen with no message and no retry.
      let reloadLicence: { settle: (error?: unknown) => void } | null = null;
      const restoreExpiredLicense = async () => {
        if (!video) return;
        setQualityBusy(true);
        // Read once: a failed load leaves the element empty, so a retry must
        // not take its position or state from it.
        let position = video.currentTime;
        const speed = usePlayerStore.getState().rate;
        const playing = !video.paused;
        const selected = player.getVariantTracks().find((track) => track.active);
        const automatic = player.getConfiguration().abr.enabled;
        // A temporary failure (API 5xx/timeout on the manifest or the licence,
        // or no live grant for a moment while a heartbeat renews it) is retried
        // a bounded number of times. Every attempt goes through the same
        // request filter and is verified again by the API; refusals stay fatal
        // at once.
        const restoreRetry = createRestoreRetry();
        try {
          for (;;) {
            const licensed = new Promise<void>((resolve, reject) => {
              reloadLicence = { settle: (error) => (error === undefined ? resolve() : reject(error)) };
            });
            licensed.catch(() => undefined);
            try {
              await player.load(manifestUrl, position);
              if (disposed) return;
              if (!currentRedgeGrant()) {
                video.pause();
                await player.unload();
                throw new Error(REDGE_TICKET_UNAVAILABLE);
              }
              setProtectedPlaybackRate(player, video, speed);
              if (!automatic && selected) {
                const matching = player.getVariantTracks().find((track) =>
                  track.height === selected.height && track.bandwidth === selected.bandwidth &&
                  track.language === selected.language);
                if (matching) {
                  player.selectVariantTrack(matching, true);
                } else {
                  player.configure({ abr: { enabled: true } });
                  setQuality('auto');
                }
              }
              updateQualityOptions();
              if (playing) void video.play().catch(() => undefined);
              // Bounded: with no outcome in time, carry on exactly as before
              // (a later licence failure then takes the normal fatal path).
              await Promise.race([
                licensed,
                new Promise((resolve) => window.setTimeout(resolve, RELOAD_LICENCE_WAIT_MS)),
              ]);
              if (disposed) return;
              break;
            } catch (error) {
              if (disposed) return;
              const transient = isTransientRestoreFailure(error) || isTransientLicenceFailure(error);
              const delay = transient ? restoreRetry.next() : null;
              if (delay === null) throw error;
              mark('RD_EXPIRY_RETRY');
              position = Math.max(position, video.currentTime);
              await new Promise((resolve) => window.setTimeout(resolve, delay));
              if (disposed) return;
              continue;
            }
          }
          void qaTrace?.({ phase: 'reload-ok', current: currentRedgeGrant()?.ticketId });
        } catch (error) {
          if (qaTrace) {
            const detail = error instanceof shaka.util.Error ? error : undefined;
            void qaTrace({ phase: 'reload-error', current: currentRedgeGrant()?.ticketId,
              code: detail?.code, ...redgeHttpFailure(detail) });
          }
          if (!disposed) setFatal('Protected playback could not resume. Please reload the lesson.');
        } finally {
          restoringLicense = false;
          reloadLicence = null;
          if (!disposed) setQualityBusy(false);
        }
      };
      // A grant that can license the reload: newer than the ticket whose
      // licence just expired, still valid, and not a reload loop.
      const isFreshGrant = (grant: { ticketId: string }, now: number) =>
        grant.ticketId !== licensedTicketId && allowRedgeLicenseRecovery(grant, lastLicenseRestore, now);
      // The licence normally ends with its ticket. When the CDM reports it expired
      // well before that (the CDM measures it on the computer's clock, which may
      // have been set forward), the server does not rotate: its ticket still has
      // time left. After the heartbeat has put that to the server, the SAME live
      // ticket may license one reload; the licence route verifies it again.
      let relicensedTicketId: string | null = null;
      const canRelicense = (grant: RedgeGrant, now: number) => {
        if (grant.ticketId !== licensedTicketId || grant.ticketId === relicensedTicketId ||
            ticketRemainingMs(grant, now) <= grant.heartbeatIntervalSeconds * 2 * 1000) return false;
        relicensedTicketId = grant.ticketId;
        return true;
      };
      // Expiry before rotation: ask the session for its next ticket and reload
      // with it, within a bound. `renewRedgeTicket` is the session heartbeat,
      // which joins a heartbeat already in flight and never runs two at once;
      // the server rotates a ticket that is within a minute of expiring, and
      // refuses or ends one that is past its grace. The player never issues a
      // ticket itself, so a renewal cannot start a second session or play.
      const renewThenRestore = async () => {
        const deadline = performance.now() + EXPIRY_RENEWAL_WAIT_MS;
        let lastBeat = -Infinity;
        for (;;) {
          if (disposed) return;
          const live = currentRedgeGrant();
          const now = performance.now();
          if (live && (isFreshGrant(live, now) || (lastBeat > -Infinity && canRelicense(live, now)))) {
            lastLicenseRestore = { ticketId: live.ticketId, startedAt: now };
            mark('RD_EXPIRY_RELOAD');
            redgeStats?.count('expiryReloads');
            await restoreExpiredLicense();
            return;
          }
          const left = deadline - now;
          if (left <= 0) break;
          // Spaced, so a session that answers at once without a new ticket
          // (stopped, parked, refused) is not asked again in a tight loop.
          const wait = Math.max(0, lastBeat + EXPIRY_RENEWAL_SPACING_MS - now);
          if (wait > 0) {
            await new Promise((resolve) => window.setTimeout(resolve, Math.min(wait, left)));
            continue;
          }
          lastBeat = now;
          await Promise.race([
            Promise.resolve(redgeCallbacks.current.renewRedgeTicket?.()).catch(() => undefined),
            new Promise((resolve) => window.setTimeout(resolve, left)),
          ]);
        }
        restoringLicense = false;
        if (!disposed) setFatal('Protected playback could not resume. Please reload the lesson.');
      };
      // The expiry recovery of PR 26, unchanged: reload at once with a newer
      // valid ticket, otherwise (outside the loop guard) wait for the session's
      // next ticket through its heartbeat. False when neither applies.
      const recoverExpiredLicence = (): boolean => {
        const live = currentRedgeGrant();
        const now = performance.now();
        if (live && isFreshGrant(live, now)) {
          lastLicenseRestore = { ticketId: live.ticketId, startedAt: now };
          restoringLicense = true;
          mark('RD_EXPIRY_RELOAD');
          redgeStats?.count('expiryReloads');
          void restoreExpiredLicense();
          return true;
        }
        if (!lastLicenseRestore || now - lastLicenseRestore.startedAt >= EXPIRY_RELOAD_COOLDOWN_MS) {
          // The licence ran out before the session's next rotation landed
          // (a heartbeat throttled in a background tab, a slow API, or - for
          // a deferred expiry - the session re-issuing after its idle release).
          restoringLicense = true;
          mark('RD_EXPIRY_WAIT');
          void renewThenRestore();
          return true;
        }
        return false;
      };
      // Play after an expiry deferred while paused: the same recovery as an
      // expiry during playback. The page resumes a parked session on this same
      // 'play' event, and renewThenRestore waits (bounded) for its new ticket.
      const resumeDeferredExpiry = () => {
        if (!expiryPending || restoringLicense || disposed) return;
        expiryPending = false;
        if (recoverExpiredLicence()) return;
        setFatal('Protected playback could not resume. Please reload the lesson.');
      };
      if (redgeVideoId) {
        video?.addEventListener('play', () => {
          if (!currentRedgeGrant()) resumeHoldUntil = performance.now() + PAUSED_HOLD_PLAYING_WAIT_MS;
          resumeDeferredExpiry();
        });
      }
      player.addEventListener('error', (event: unknown) => {
        if (disposed) return;
        const detail = (event as {
          detail?: { code?: number; category?: number; message?: string; data?: unknown; handled?: boolean };
        }).detail;
        const code = detail?.code ?? 0;
        if (qaTrace) {
          void qaTrace({ phase: code === shaka.util.Error.Code.EXPIRED ? 'cdm-expiry' : 'player-error',
            current: currentRedgeGrant()?.ticketId, code, ...redgeHttpFailure(detail) });
        }
        if (redgeVideoId && code === shaka.util.Error.Code.INVALID_SERVER_CERTIFICATE) {
          // The CDM refused the kept certificate: from the next load on, it
          // asks for its own again (the behaviour before the certificate was kept).
          redgeCertificates.forget();
          mark('RD_CERT_REFUSED');
        }
        if (redgeVideoId && redgeLoaded && isTransientSegmentFailure(detail)) {
          const delay = segmentRecovery.next();
          if (delay !== null) {
            // Shaka either switched to another rendition already (handled) or
            // stopped this stream; restart it instead of asking for a reload.
            // Also during an expiry reload: the reload's outcome cannot restart
            // a stream Shaka stopped after it started.
            mark('RD_SEGMENT_RECOVERY');
            redgeStats?.count('segmentRecoveries');
            if (!detail?.handled) player.retryStreaming(delay);
            return;
          }
        }
        if (restoringLicense && reloadLicence && RELOAD_LICENCE_FAILURES.has(code)) {
          // Hand the reload's own licence failure to the reload, which retries
          // a temporary one and reports everything else.
          reloadLicence.settle(detail);
          return;
        }
        if (restoringLicense) return;
        if (redgeVideoId && redgeLoaded && code === shaka.util.Error.Code.EXPIRED) {
          mark('RD_CDM_EXPIRED');
          // Already waiting for play: one deferred renewal is enough.
          if (expiryPending) return;
          if (video?.paused) {
            // Paused (and, after the idle release, without a ticket): renew
            // only when the student plays again. Nothing is requested now.
            expiryPending = true;
            mark('RD_EXPIRY_DEFERRED');
            void qaTrace?.({ phase: 'expiry-deferred', current: currentRedgeGrant()?.ticketId });
            return;
          }
          if (recoverExpiredLicence()) return;
        }
        const name = Object.entries(shaka.util.Error.Code).find(([, v]) => v === code)?.[0] ?? 'UNKNOWN';

        // A licence rejection is a distinct, reportable class of failure: it
        // means the backend issued a token but the CDM was refused.
        const licenceCodes = [
          shaka.util.Error.Code.REQUESTED_KEY_SYSTEM_CONFIG_UNAVAILABLE,
          shaka.util.Error.Code.FAILED_TO_CREATE_CDM,
          shaka.util.Error.Code.LICENSE_REQUEST_FAILED,
          shaka.util.Error.Code.LICENSE_RESPONSE_REJECTED,
          shaka.util.Error.Code.FAILED_TO_GENERATE_LICENSE_REQUEST,
        ];
        const isLicence = licenceCodes.includes(code);
        // Key-system negotiation is the step macOS Chrome/Edge/Firefox fail by
        // design (software-only Widevine against HW_SECURE_ALL). Name the
        // browser that works on that Mac instead of a dead-end refusal.
        const macNoKeySystem =
          macNeedsSafari && code === shaka.util.Error.Code.REQUESTED_KEY_SYSTEM_CONFIG_UNAVAILABLE;
        setFatal(
          macNoKeySystem
            ? MAC_USE_SAFARI_MESSAGE
            : isLicence
            ? redgeVideoId && code === shaka.util.Error.Code.REQUESTED_KEY_SYSTEM_CONFIG_UNAVAILABLE
              ? redgeCompatibilityMessage()
              : 'This browser or device is not permitted to play protected video.'
            : !isFairPlay && code === shaka.util.Error.Code.VIDEO_ERROR
              ? // VIDEO_ERROR (3016) is raised from the media element for ANY
                // media failure after load: its payload carries MediaError.code
                // 1 ABORTED, 2 NETWORK, 3 DECODE or 4 SRC_NOT_SUPPORTED (see
                // videoErrorDetail), so codec gaps, mid-stream network loss and
                // corrupted data are all in this class - not only a decryption
                // failure. EME exposes no API for the CDM's security level, and
                // a device that CANNOT satisfy our HW_SECURE_ALL request is
                // refused earlier, at requestMediaKeySystemAccess, as
                // REQUESTED_KEY_SYSTEM_CONFIG_UNAVAILABLE - which keeps its own
                // specific diagnostic in the licence class above. So a 3016 on
                // its own is no evidence of missing Widevine L1, and naming it
                // here would misdiagnose ordinary Android/Web media failures.
                // The message stays cause-neutral and actionable; the stage
                // token and the MEDIA_* markers below carry the evidence for
                // support. (Reported case: Huawei phone, build 4854b79.)
                'Protected playback could not continue on this browser or device. Try reloading once; if it keeps failing, try the latest Chrome or Edge, or another supported device, and contact support with the technical information on this screen.'
              : `Protected playback failed (${name}). Please reload the lesson.`,
        );
        // Our own init-data failures carry a stage tag so the failing step is
        // identifiable in production. Only the tag is emitted - never the
        // surrounding message, which could quote a URL or payload.
        const fpStage = fairPlayStageFromErrorDetail(detail);
        // VIDEO_ERROR (3016) is raised only from the <video> element's error by
        // StreamingEngine, which runs after DRM init and after the licence
        // exchange. Its payload is [code, MediaError.code, msExtendedCode,
        // message]; we read the two NUMBERS and never the message.
        const media = videoErrorDetail(detail);
        if (media) mark(`MEDIA_${media.code}${media.ext ? '_' + media.ext : ''}`);
        if (media) markMediaState('ERR');
        const licenceHttp = licenceHttpStatusFromError(detail);
        if (licenceHttp) mark(`LIC_HTTP_${licenceHttp}`);
        mark(`KS_${keySystemToken(player.keySystem())}`);
        // Record the route on failure too - this is where it matters most, and
        // a run that never reached LOADED has no other route evidence.
        markRoute();
        const reported = fpStage
          ? `DRM_FAIRPLAY_${fpStage}`
          : isLicence
            ? `DRM_LICENCE_${name}`
            : `DRM_PLAYBACK_${name}`;
        mark(fpStage ? `ERR_${fpStage}` : media ? `ERR_${name}_${media.code}` : `ERR_${name}`);
        setStage(reported);
        redgeStats?.failed(name);
        cbs.current.onError?.(reported);
      });

      try {
        mark('MANIFEST');
        if (redgeVideoId) {
          mark('RD_INITIAL_LOAD');
          redgeStats?.count('loads');
          await player.load(manifestUrl, redgeCallbacks.current.initialPosition);
        }
        else await player.load(manifestUrl);
        redgeLoaded = Boolean(redgeVideoId);
      } catch (e) {
        if (disposed) return;
        const code = (e as { code?: number })?.code;
        if (redgeVideoId && code === shaka.util.Error.Code.INVALID_SERVER_CERTIFICATE) redgeCertificates.forget();
        const name = code ? (Object.entries(shaka.util.Error.Code).find(([, v]) => v === code)?.[0] ?? 'UNKNOWN') : 'UNKNOWN';
        const fpStage = fairPlayStageFromErrorDetail(
          e as { message?: unknown; data?: unknown },
        );
        // The native-HLS path reports a media failure by REJECTING load() with
        // the same VIDEO_ERROR (3016) Shaka's error event carries, so this catch
        // is where MediaError.code lives on exactly the path that is supposed to
        // work. Decoding it here is what stops the screen showing a bare
        // ERR_VIDEO_ERROR with the code missing.
        const media = videoErrorDetail({
          code: typeof code === 'number' ? code : undefined,
          data: (e as { data?: unknown })?.data,
        });
        if (media) mark(`MEDIA_${media.code}${media.ext ? '_' + media.ext : ''}`);
        if (media) markMediaState('ERR');
        mark(`KS_${keySystemToken(player.keySystem())}`);
        setFatal(
          fpStage
            ? `Protected playback failed (${fpStage}). Please reload the lesson.`
            : code === shaka.util.Error.Code.REQUESTED_KEY_SYSTEM_CONFIG_UNAVAILABLE
              ? macNeedsSafari
                ? MAC_USE_SAFARI_MESSAGE
                : redgeVideoId
                  ? redgeCompatibilityMessage()
                  : 'This browser or device is not permitted to play protected video.'
              : `Could not start protected playback (${name}). Please reload the lesson.`,
        );
        const reported = fpStage ? `DRM_FAIRPLAY_${fpStage}` : `DRM_PLAYBACK_${name}`;
        mark(fpStage ? `ERR_${fpStage}` : media ? `ERR_${name}_${media.code}` : `ERR_${name}`);
        setStage(reported);
        redgeStats?.failed(name);
        cbs.current.onError?.(reported);
        return;
      }
      if (disposed) return;
      if (redgeVideoId) {
        if (video) setProtectedPlaybackRate(player, video, usePlayerStore.getState().rate);
        updateQualityOptions();
      }
      mark('LOADED');
      markRoute();
      mark(`KS_${keySystemToken(player.keySystem())}`);

      // Backstop for the media layer. Shaka raises VIDEO_ERROR from the same
      // signal, but a native-source failure can reach the element without it, and
      // MediaError.code is the single most useful discriminator on Safari:
      // 1 ABORTED, 2 NETWORK, 3 DECODE, 4 SRC_NOT_SUPPORTED. Numbers only - the
      // MediaError message is never read, let alone logged.
      video?.addEventListener('error', () => {
        const err = video?.error;
        mark(`MEDIA_${err ? err.code : 'X'}`);
        markMediaState('ERR');
      });

      // Track-level discriminator. MediaError.code cannot say WHICH track
      // failed, and this asset carries audio in a separate rendition, so an
      // audio-only failure is otherwise indistinguishable from a video one.
      video?.addEventListener('loadedmetadata', () => mark('META'));
      video?.addEventListener('canplay', () => mark('CANPLAY'));
      video?.addEventListener('playing', () => mark('PLAYING'));

      // Captions: Gumlet delivers them as URLs, so push them into Shaka rather
      // than into <track> elements, which Shaka does not read.
      if (captionsEnabled && captions.length > 0) {
        for (const c of captions) {
          try {
            await player.addTextTrackAsync(c.url, c.language, 'subtitles', c.label, c.isDefault ? 'default' : 'none');
          } catch {
            // A missing caption must never block playback of the lesson.
          }
        }
      }

      // The player is attached on every path, so `getMediaElement()` always
      // resolves. The `?? video` fallback keeps this safe if a future change ever
      // restores a genuinely unattached state.
      const mediaElement = player.getMediaElement() ?? video;
      mediaElement?.addEventListener('ended', () => cbs.current.onEnded?.());
      mediaElement?.addEventListener('play', () => cbs.current.onPlayback?.());
      mediaElement?.addEventListener('pause', () => cbs.current.onPause?.());
      mediaElement?.addEventListener('timeupdate', () => cbs.current.onTimeUpdate?.());
      if (redgeStats && mediaElement) {
        // Wall-clock playing time between progress events (played() ignores gaps > 2 s).
        let lastTick = performance.now();
        mediaElement.addEventListener('timeupdate', () => {
          const now = performance.now();
          if (!mediaElement.paused && !mediaElement.seeking) redgeStats.played((now - lastTick) / 1000);
          lastTick = now;
        });
      }
      mediaElement?.addEventListener('seeking', () => cbs.current.onSeeking?.());
      mediaElement?.addEventListener('seeked', () => cbs.current.onSeeked?.());
      mediaElement?.addEventListener('waiting', () => cbs.current.onWaiting?.());
      if (mediaElement && !disposed) cbs.current.onMediaElement?.(mediaElement);
    })().catch((e: unknown) => {
      if (disposed) return;
      if (drm.redgeVideoId) {
        setFatal(document.documentElement.lang.startsWith('ar')
          ? 'تعذّر بدء تشغيل الفيديو المحمي. أعد تحميل الدرس وحاول مرة أخرى.'
          : 'Protected playback could not start. Reload the lesson and try again.');
        setStage('DRM_REDGE_INIT_FAILED');
        cbs.current.onError?.('DRM_REDGE_INIT_FAILED');
        return;
      }
      const msg = e instanceof Error ? e.message : String(e);
      setFatal(msg);
      cbs.current.onError?.(`DRM_INIT_${msg}`);
    });

    return () => {
      disposed = true;
      abortRedge?.();
      if (redgeStats) {
        window.clearInterval(redgeStatsTimer);
        window.removeEventListener('pagehide', reportRedgeStats);
        reportRedgeStats();
      }
      cbs.current.onMediaElement?.(null);
      // Stop the CDM and release the licence immediately on unmount/navigation.
      if (playerRef.current) {
        void playerRef.current.destroy().catch(() => undefined);
        playerRef.current = null;
      }
      void video;
    };
  }, [manifestUrl, drm.scheme, drm.licenseUrl, drm.certificateUrl, drm.redgeVideoId, captionsEnabled, captions, mark, markMediaState]);

  const changeQuality = (value: string) => {
    const player = playerRef.current;
    if (!player || qualityBusy) return;
    if (value === 'auto') {
      player.configure({ abr: { enabled: true } });
      setQuality(value);
      return;
    }
    const variants = player.getVariantTracks();
    const active = variants.find((track) => track.active);
    const target = variants.find((track) => track.height === Number(value) && track.audioId === active?.audioId)
      ?? variants.find((track) => track.height === Number(value));
    if (!target) return;
    player.configure({ abr: { enabled: false } });
    player.selectVariantTrack(target, true);
    setQuality(value);
  };
  const toggleProtectedFullscreen = () => {
    const area = protectedAreaRef.current;
    if (!area) return;
    const change = document.fullscreenElement === area
      ? document.exitFullscreen()
      : area.requestFullscreen();
    void change.catch(() => undefined);
  };

  return (
    <div
      ref={protectedAreaRef}
      className="group relative mx-auto w-full max-w-5xl fullscreen:max-w-none fullscreen:bg-black fullscreen:text-white"
      data-protected
      data-redge-test-trace={process.env.NODE_ENV === 'development' && drm.redgeVideoId ? formatTrace(trace, '>') : undefined}
    >
      <video
        ref={videoRef}
        controls
        controlsList={drm.redgeVideoId ? 'nofullscreen noplaybackrate' : undefined}
        playsInline
        crossOrigin="anonymous"
        className="aspect-video w-full select-none rounded-lg bg-black group-fullscreen:max-h-[calc(100dvh-3rem)]"
      />

      {drm.redgeVideoId && !fatal && qualityHeights.length > 0 ? (
        <>
          <button
            type="button"
            className="mt-2 me-3 rounded border border-current px-2 py-1 text-sm"
            onClick={toggleProtectedFullscreen}
          >
            {arabic ? 'ملء الشاشة' : 'Toggle fullscreen'}
          </button>
          <label className="me-3 inline-flex items-center gap-2 text-sm">
            {arabic ? 'سرعة التشغيل' : 'Playback speed'}
            <select
              className="rounded border border-current bg-transparent px-2 py-1"
              value={rate}
              disabled={qualityBusy}
              onChange={(event) => {
                const selected = PLAYBACK_RATES.find((speed) => String(speed) === event.target.value);
                if (selected === undefined || !playerRef.current || !videoRef.current) return;
                setProtectedPlaybackRate(playerRef.current, videoRef.current, selected);
                setRate(selected);
              }}
            >
              {PLAYBACK_RATES.map((speed) => <option key={speed} value={speed}>{speed}×</option>)}
            </select>
          </label>
        </>
      ) : null}

      {drm.redgeVideoId && !fatal && qualityHeights.length > 1 ? (
        <label className="mt-2 inline-flex items-center gap-2 text-sm">
          {arabic ? 'جودة الفيديو' : 'Video quality'}
          <select
            className="rounded border border-current bg-transparent px-2 py-1"
            value={quality}
            disabled={qualityBusy}
            onChange={(event) => changeQuality(event.target.value)}
          >
            <option value="auto">{arabic ? 'تلقائية' : 'Auto'}</option>
            {qualityHeights.map((height) => <option key={height} value={height}>{height}p</option>)}
          </select>
        </label>
      ) : null}

      {fatal ? (
        <div
          role="alert"
          className="absolute inset-0 flex flex-col items-center justify-center gap-2 rounded-lg bg-black/95 p-6 text-center text-white"
        >
          <p className="text-sm font-semibold text-danger">
            {drm.redgeVideoId && arabic ? 'تشغيل الفيديو المحمي غير متاح' : 'Protected playback unavailable'}
          </p>
          <p className="max-w-md text-xs text-white/70">{fatal}</p>
          {stage ? (
            <p
              data-drm-stage={stage}
              className="max-w-md font-mono text-[11px] tracking-wider text-white/50 select-none"
            >
              {stage}
            </p>
          ) : null}
          {trace.length ? (
            <div
              data-drm-trace={formatTrace(trace, '>')}
              className="max-h-40 max-w-md overflow-y-auto whitespace-pre break-all font-mono text-[11px] leading-tight tracking-wider text-white/45 select-none"
            >
              {/* One marker per line. The trace is the only DRM telemetry a
                  student can read back (there is no console on a phone), and as
                  a single wrapped paragraph it collided with the watermark -
                  markers went missing and timestamps looked non-monotonic. Each
                  entry is its own line so `TOKEN@ms` and its `xN` count can
                  never be split or misread. `whitespace-pre` preserves the
                  newlines; `break-all` keeps a long token inside the box. */}
              {formatTrace(trace, '\n')}
            </div>
          ) : null}
          <p className="max-w-md text-[11px] text-white/40">
            This lesson is DRM-protected. Protected video cannot be shown in this browser or on this device.
          </p>
        </div>
      ) : null}

      <Watermark
        primary={watermark.primary}
        secondary={watermark.secondary}
        opacity={watermark.opacity}
        intervalMs={Math.max(5, watermark.moveIntervalSeconds || 12) * 1000}
      />
    </div>
  );
}
