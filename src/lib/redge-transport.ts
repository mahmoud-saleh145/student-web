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

/**
 * The Widevine "service certificate request" a CDM sends before its first
 * licence request in a MediaKeys instance (protobuf: SignedMessage type 4).
 * Answered by the same licence route, as kind "certificate".
 */
export const REDGE_SERVICE_CERTIFICATE_REQUEST = new Uint8Array([0x08, 0x04]);

/**
 * The certificate inside a licence server's answer to
 * REDGE_SERVICE_CERTIFICATE_REQUEST.
 *
 * The answer is a Widevine SignedMessage (type 5, SERVICE_CERTIFICATE) whose
 * field 2 carries the signed DRM certificate. A CDM accepts the whole message
 * through a session update, but `MediaKeys.setServerCertificate` refuses it
 * (Chrome: INVALID_SERVER_CERTIFICATE, verified 2026-12-18), so only field 2
 * is kept. Returns null for anything else.
 */
export function widevineServiceCertificate(response: ArrayBuffer): ArrayBuffer | null {
  const bytes = new Uint8Array(response);
  let offset = 0;
  let type: number | null = null;
  let msg: Uint8Array<ArrayBuffer> | null = null;
  const varint = (): number => {
    let value = 0;
    for (let shift = 0; shift < 35; shift += 7) {
      if (offset >= bytes.length) throw new Error('truncated');
      const byte = bytes[offset++]!;
      value += (byte & 0x7f) * 2 ** shift;
      if (byte < 0x80) return value;
    }
    throw new Error('varint too long');
  };
  try {
    while (offset < bytes.length) {
      const key = varint();
      const field = Math.floor(key / 8);
      const wire = key % 8;
      if (wire === 0) {
        const value = varint();
        if (field === 1) type = value;
      } else if (wire === 2) {
        const length = varint();
        if (offset + length > bytes.length) return null;
        if (field === 2) msg = bytes.slice(offset, offset + length);
        offset += length;
      } else if (wire === 5) offset += 4;
      else if (wire === 1) offset += 8;
      else return null;
    }
  } catch {
    return null;
  }
  if (offset !== bytes.length || type !== 5 || !msg || msg.length === 0) return null;
  return msg.buffer;
}

/**
 * Keeps the Redge Widevine service certificate for the life of the tab.
 *
 * Without it every Shaka load builds a new MediaKeys, whose CDM asks the
 * licence route for the certificate again: one extra API round trip and one
 * extra Redge request per expiry reload. The certificate is the licence
 * service's public certificate - the same for every viewer and video - so it
 * authorises nothing; reusing it only skips that request.
 *
 * A failed or empty load is not kept, so the next caller tries again; until
 * then the player simply lets the CDM ask, as it always did.
 */
export class RedgeCertificateCache {
  private pending: Promise<ArrayBuffer | null> | null = null;

  async get(load: () => Promise<ArrayBuffer | null>): Promise<ArrayBuffer | null> {
    const current = this.pending ??= load().then((value) => (value && value.byteLength > 0 ? value : null), () => null);
    const certificate = await current;
    if (!certificate && this.pending === current) this.pending = null;
    return certificate;
  }

  /** Drops the kept certificate (for example after the CDM refused it). */
  forget(): void {
    this.pending = null;
  }
}

export const redgeCertificates = new RedgeCertificateCache();

export function allowRedgeLicenseRecovery(
  /** The session's live grant: null once it has expired (lib/redge-ticket-clock.ts). */
  ticket: { ticketId: string } | null | undefined,
  previous: { ticketId: string; startedAt: number } | null,
  now: number,
): boolean {
  return Boolean(ticket &&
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
  /** The SERVER's current time (epoch ms): signed `exp` values are never compared with the computer's clock. */
  readonly now: () => number;

  constructor(currentTicket: () => string | null, fetchUrls: (ticketId: string) => Promise<string[]>, now: () => number) {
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
