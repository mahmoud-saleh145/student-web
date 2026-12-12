import type { RedgeMediaRoutes } from './redge-transport';

let nextScheme = 0;

export function registerRedgeMedia(
  shaka: typeof import('shaka-player'),
  routes: RedgeMediaRoutes,
  currentTicket: () => string | null,
) {
  const engine = shaka.net.NetworkingEngine;
  const scheme = 'redge-media-' + ++nextScheme;
  const prefix = scheme + '://object/';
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
      const url = await resolve(object);
      cancellation.signal.throwIfAborted();
      if (!url) throw new Error('Playback media access unavailable');
      const ticket = new URL(url).searchParams.get('tid');
      if (!ticket || currentTicket() !== ticket) throw new Error('Playback ticket changed');
      active = shaka.net.HttpFetchPlugin.parse(url, request, type, progress, headers, config);
      return { ticket, response: active.promise };
    };
    const work = async () => {
      if (type !== engine.RequestType.SEGMENT || !uri.startsWith(prefix)) {
        throw new Error('Invalid playback media request');
      }
      const object = decodeURIComponent(uri.slice(prefix.length));
      const first = await send(object);
      try {
        return await first.response;
      } catch (error) {
        const successor = currentTicket();
        if (cancellation.signal.aborted || !successor || successor === first.ticket ||
            !(error instanceof shaka.util.Error) || error.code !== shaka.util.Error.Code.BAD_HTTP_STATUS ||
            error.data[1] !== 403) throw error;
        // The DASH gateway uses 403 ticket_unverifiable for a proven non-live grant.
        const reason = error.data[3]?.['x-deny-reason'];
        if (reason !== 'expired' && reason !== 'ticket_unverifiable') throw error;
        // Only retry when the previous signed URL has a distinct live successor.
        // The gateway still verifies that successor on the replayed byte range.
        return (await send(object)).response;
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
