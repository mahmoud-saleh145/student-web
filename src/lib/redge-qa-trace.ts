export const REDGE_QA_STORAGE_KEY = 'student-center:redge-qa-trace';

export function redgeGatewayReason(headers: unknown) {
  const value = headers && typeof headers === 'object' && 'x-deny-reason' in headers
    ? headers['x-deny-reason'] : undefined;
  switch (value) {
    case 'expired':
    case 'ticket_unverifiable':
    case 'bad_signature':
    case 'unsigned':
    case 'quality_ceiling':
    case 'rate_limited':
    case 'not_found':
      return value;
    default:
      return value == null || value === '' ? 'missing' : 'other';
  }
}

export type RedgeQaEvent = {
  phase: 'media-denied' | 'media-ok' | 'media-retry' | 'media-retry-ok' | 'media-retry-error' |
    'manifest' | 'manifest-refresh' | 'license-request' | 'license-response' |
    'player-error' | 'cdm-update' | 'cdm-expiry' | 'expiry-deferred' | 'reload-ok' | 'reload-error';
  ticket?: string;
  current?: string;
  status?: number | null;
  reason?: ReturnType<typeof redgeGatewayReason>;
  expiresInMs?: number;
  code?: number;
  requestType?: number | null;
  track?: 'audio' | '480p' | '720p';
};

export function createRedgeQaTrace(
  write: (record: object) => void,
  now = Date.now,
) {
  let sequence = 0;
  const fingerprints = new Map<string, Promise<string>>();
  function fingerprint(id: string | undefined) {
    if (!id || !/^[\w-]{1,64}$/.test(id)) return undefined;
    const cached = fingerprints.get(id);
    if (cached) return cached;
    const digest = crypto.subtle.digest('SHA-256', new TextEncoder().encode(id)).then((bytes) =>
      Array.from(new Uint8Array(bytes, 0, 6), (byte) => byte.toString(16).padStart(2, '0')).join(''),
    );
    fingerprints.set(id, digest);
    return digest;
  }
  return async ({
    phase, ticket, current, status, reason, expiresInMs, code, requestType, track,
  }: RedgeQaEvent) => {
    if (sequence >= 120) return;
    const seq = ++sequence;
    const at = now();
    try {
      const [ticketHash, currentHash] = await Promise.all([fingerprint(ticket), fingerprint(current)]);
      write({ sequence: seq, at, phase, ticket: ticketHash, current: currentHash,
        status, reason, expiresInMs, code, requestType, track });
    } catch {
      // Local diagnostics never affect an authorized playback operation.
    }
  };
}
