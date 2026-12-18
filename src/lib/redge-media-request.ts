import { redgeGatewayReason, type RedgeQaEvent } from './redge-qa-trace.ts';
import type { RedgeMediaRoutes } from './redge-transport';

let nextScheme = 0;

export function registerRedgeMedia(
  shaka: typeof import('shaka-player'),
  routes: RedgeMediaRoutes,
  currentTicket: () => string | null,
  observe?: (event: RedgeQaEvent) => void,
  /** Awaited before each send looks up the live grant (the player's paused hold). */
  beforeSend?: () => Promise<void>,
) {
  const engine = shaka.net.NetworkingEngine;
  const scheme = 'redge-media-' + ++nextScheme;
  const prefix = scheme + '://object/';
  let lastAcceptedTicket: string | undefined;
  const resolve = async (object: string) => {
    const before = currentTicket();
    const [url] = await routes.media([object]).catch((error: unknown) => {
      const after = currentTicket();
      if (!before || !after || before === after) throw error;
      return routes.media([object]);
    });
    return url;
  };

  // Shaka runs request filters once per logical request. A scheme plugin runs
  // for each send, including retries after backoff, so it can use the live grant.
  const plugin: shaka.extern.SchemePlugin = (uri, request, type, progress, headers, config) => {
    let active: shaka.extern.IAbortableOperation<shaka.extern.Response> | undefined;
    const cancellation = new AbortController();
    const send = async (object: string) => {
      cancellation.signal.throwIfAborted();
      await beforeSend?.();
      cancellation.signal.throwIfAborted();
      const url = await resolve(object);
      cancellation.signal.throwIfAborted();
      if (!url) throw new Error('Playback media access unavailable');
      const signed = new URL(url);
      const ticket = signed.searchParams.get('tid');
      if (!ticket || currentTicket() !== ticket) throw new Error('Playback ticket changed');
      active = shaka.net.HttpFetchPlugin.parse(url, request, type, progress, headers, config);
      return { ticket, expires: Number(signed.searchParams.get('exp')) * 1000, response: active.promise };
    };
    const work = async () => {
      if (type !== engine.RequestType.SEGMENT || !uri.startsWith(prefix)) {
        throw new Error('Invalid playback media request');
      }
      const object = decodeURIComponent(uri.slice(prefix.length));
      const track = object.endsWith('/audio.mp4') ? 'audio'
        : object.endsWith('/video-480.mp4') ? '480p'
        : object.endsWith('/video-720.mp4') ? '720p' : undefined;
      const first = await send(object);
      async function accepted(attempt: typeof first) {
        const response = await attempt.response;
        if (observe && lastAcceptedTicket !== attempt.ticket) {
          lastAcceptedTicket = attempt.ticket;
          observe({ phase: 'media-ok', ticket: attempt.ticket, status: response.status, track });
        }
        return response;
      }
      try {
        return await accepted(first);
      } catch (error) {
        const successor = currentTicket();
        const failure = error instanceof shaka.util.Error &&
          error.code === shaka.util.Error.Code.BAD_HTTP_STATUS ? error.data : undefined;
        const reason = redgeGatewayReason(failure?.[3]);
        if (failure?.[1] === 403) {
          observe?.({ phase: 'media-denied', ticket: first.ticket, current: successor ?? undefined,
            status: 403, reason, expiresInMs: first.expires - routes.now(), track });
        }
        if (cancellation.signal.aborted || !successor || successor === first.ticket ||
            failure?.[1] !== 403 || (reason !== 'expired' && reason !== 'ticket_unverifiable')) throw error;
        // The gateway still verifies the successor on the replayed byte range.
        observe?.({ phase: 'media-retry', ticket: first.ticket, current: successor, reason, track });
        let retryTicket = successor;
        try {
          const attempt = await send(object);
          retryTicket = attempt.ticket;
          const response = await accepted(attempt);
          observe?.({ phase: 'media-retry-ok', ticket: retryTicket, status: response.status, track });
          return response;
        } catch (retryError) {
          const retry = retryError instanceof shaka.util.Error &&
            retryError.code === shaka.util.Error.Code.BAD_HTTP_STATUS ? retryError.data : undefined;
          observe?.({ phase: 'media-retry-error', ticket: retryTicket, status: retry?.[1],
            reason: redgeGatewayReason(retry?.[3]), track });
          throw retryError;
        }
      }
    };

    return new shaka.util.AbortableOperation(work(), async () => {
      cancellation.abort();
      await active?.abort();
    });
  };
  engine.registerScheme(scheme, plugin, engine.PluginPriority.APPLICATION, true);

  return {
    uri(original: string) {
      const url = new URL(original);
      if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) {
        throw new Error('Invalid playback media request');
      }
      return prefix + encodeURIComponent(url.origin + url.pathname);
    },
    unregister() {
      engine.unregisterScheme(scheme);
    },
  };
}
