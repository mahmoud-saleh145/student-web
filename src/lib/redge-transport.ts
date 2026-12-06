const identifier = /^[a-zA-Z0-9_-]{1,64}$/;

export function redgeProxyRoutes(ticketId: string, videoId: string) {
  if (!identifier.test(ticketId) || !identifier.test(videoId)) {
    throw new Error('Invalid playback route');
  }
  const base = `/api/proxy/playback/tickets/${ticketId}`;
  return {
    manifest: `${base}/dash/${videoId}/manifest.mpd`,
    license: `${base}/widevine`,
  };
}

export function wrapRedgeChallenge(body: ArrayBuffer | ArrayBufferView, videoId: string): string {
  const bytes = ArrayBuffer.isView(body)
    ? new Uint8Array(body.buffer, body.byteOffset, body.byteLength)
    : new Uint8Array(body);
  if (!identifier.test(videoId) || bytes.length === 0 || bytes.length > 65_536) {
    throw new Error('Invalid playback challenge');
  }
  const binary = Array.from(bytes, (byte) => String.fromCharCode(byte)).join('');
  return JSON.stringify({
    videoId,
    kind: bytes.length < 50 ? 'certificate' : 'license',
    payload: btoa(binary),
  });
}

export function unwrapRedgeResponse(buffer: ArrayBuffer | ArrayBufferView, field: 'manifest' | 'payload'): ArrayBuffer {
  const response = JSON.parse(new TextDecoder().decode(buffer));
  const value: unknown = response.data?.[field];
  if (response.success !== true || typeof value !== 'string' || !value) {
    throw new Error('Invalid playback response');
  }
  if (field === 'manifest') return new TextEncoder().encode(value).buffer;
  return Uint8Array.from(atob(value), (byte) => byte.charCodeAt(0)).buffer;
}

type MediaRouteSet = { ticketId: string; urls: Map<string, URL> };

export function allowRedgeLicenseRecovery(
  ticket: { ticketId: string; expiresAt: string } | null | undefined,
  previous: { ticketId: string; startedAt: number } | null,
  now: number,
): boolean {
  return Boolean(ticket && Date.parse(ticket.expiresAt) > now &&
    (!previous || (previous.ticketId !== ticket.ticketId && now - previous.startedAt >= 10_000)));
}

function mediaObject(url: URL): string {
  return url.origin + url.pathname;
}

export function redgeManifestUrls(xml: string): string[] {
  const document = new DOMParser().parseFromString(xml, 'application/xml');
  if (document.documentElement.localName !== 'MPD' || document.querySelector('parsererror')) {
    throw new Error('Invalid playback manifest');
  }
  return Array.from(document.getElementsByTagNameNS('*', 'BaseURL'), (node) => node.textContent?.trim() ?? '');
}

/** Re-sign only the exact immutable object already selected by Shaka. */
export class RedgeMediaRoutes {
  private cached?: MediaRouteSet;
  private pending?: { ticketId: string; work: Promise<MediaRouteSet> };
  private readonly currentTicket: () => string | null;
  private readonly fetchUrls: (ticketId: string) => Promise<string[]>;
  private readonly now: () => number;

  constructor(currentTicket: () => string | null, fetchUrls: (ticketId: string) => Promise<string[]>, now = Date.now) {
    this.currentTicket = currentTicket;
    this.fetchUrls = fetchUrls;
    this.now = now;
  }

  remember(ticketId: string, urls: string[]): void {
    const set = this.validate(ticketId, urls);
    if (this.currentTicket() === ticketId) this.cached = set;
  }

  async media(original: string[]): Promise<string[]> {
    const ticketId = this.currentTicket();
    if (!ticketId || !original.length) throw new Error('Playback ticket unavailable');
    const set = this.cached?.ticketId === ticketId ? this.cached : await this.refresh(ticketId);
    if (this.currentTicket() !== ticketId) throw new Error('Playback ticket changed');
    return original.map((uri) => {
      const url = set.urls.get(mediaObject(new URL(uri)));
      if (!url || Number(url.searchParams.get('exp')) * 1000 <= this.now()) {
        throw new Error('Playback media access unavailable');
      }
      return url.href;
    });
  }

  private async refresh(ticketId: string): Promise<MediaRouteSet> {
    if (this.pending?.ticketId === ticketId) return this.pending.work;
    const work = this.fetchUrls(ticketId).then((urls) => {
      if (this.currentTicket() !== ticketId) throw new Error('Playback ticket changed');
      const set = this.validate(ticketId, urls);
      this.cached = set;
      return set;
    });
    this.pending = { ticketId, work };
    try {
      return await work;
    } finally {
      if (this.pending?.work === work) this.pending = undefined;
    }
  }

  private validate(ticketId: string, urls: string[]): MediaRouteSet {
    const parsed = new Map<string, URL>();
    for (const uri of urls) {
      const url = new URL(uri);
      const object = mediaObject(url);
      if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.hash ||
          url.searchParams.get('tid') !== ticketId || !url.searchParams.get('sig') ||
          !/^\d+$/.test(url.searchParams.get('exp') ?? '') || parsed.has(object)) {
        throw new Error('Invalid playback media route');
      }
      parsed.set(object, url);
    }
    if (!parsed.size) throw new Error('Empty playback manifest');
    return { ticketId, urls: parsed };
  }
}
