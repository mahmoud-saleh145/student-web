/**
 * Bounded recovery from TEMPORARY media-gateway failures on Redge DASH segments.
 *
 * Why this exists (production, 2026-12-13 22:20Z): the media gate checks every
 * segment's ticket with the API before reading R2, and answers
 * `503 ticket_unverifiable` when that check takes longer than 5 s. That is a
 * deliberate fail-closed answer meaning "nothing was decided, try again".
 *
 * Shaka 4.11.7 retries a segment once, then marks the failure CRITICAL and
 * stops that stream. For VOD its default failure callback does nothing, so the
 * audio stream, which has no alternative to switch to, never resumes. On top
 * of that the player showed "Protected playback failed (BAD_HTTP_STATUS).
 * Please reload the lesson." for any error. A student had to reload even when
 * the API had answered normally one second later.
 *
 * What this does NOT change:
 *   - Authorization: every retried request goes through the same scheme plugin,
 *     resolves the CURRENT ticket and is verified again by the gateway.
 *   - Refusals: 401/403 (expired, revoked, bad signature, quality ceiling) and
 *     404 are never retried here; they stay fatal exactly as before.
 *   - Ticket rotation, licences and manifests: only SEGMENT requests qualify.
 *   - Volume: at most SEGMENT_RECOVERY_LIMIT restarts per rolling window. Each
 *     restart is one Shaka retry cycle, then the normal reload message returns.
 */

const CATEGORY_NETWORK = 1;
const BAD_HTTP_STATUS = 1001;
const HTTP_ERROR = 1002;
const TIMEOUT = 1003;
const REQUEST_SEGMENT = 1;
const TEMPORARY_STATUS = new Set([429, 500, 502, 503, 504]);

export const SEGMENT_RECOVERY_LIMIT = 3;
export const SEGMENT_RECOVERY_WINDOW_MS = 60_000;

export interface ShakaErrorLike {
  category?: unknown;
  code?: unknown;
  data?: unknown;
}

/**
 * True only for a temporary network failure of a media SEGMENT. Reads the
 * status and request type, never the URI (which carries a signed grant).
 */
export function isTransientSegmentFailure(error: ShakaErrorLike | null | undefined): boolean {
  if (!error || error.category !== CATEGORY_NETWORK || !Array.isArray(error.data)) return false;
  const data = error.data as unknown[];
  if (error.code === BAD_HTTP_STATUS) {
    return data[4] === REQUEST_SEGMENT && typeof data[1] === 'number' && TEMPORARY_STATUS.has(data[1]);
  }
  if (error.code === HTTP_ERROR) return data[2] === REQUEST_SEGMENT;
  if (error.code === TIMEOUT) return data[1] === REQUEST_SEGMENT;
  return false;
}

/**
 * A rolling budget of stream restarts. `next()` returns the delay in seconds
 * before restarting streaming (1, 2, 4), or null once the budget is spent.
 */
export function createSegmentRecovery(
  now: () => number = Date.now,
  limit = SEGMENT_RECOVERY_LIMIT,
  windowMs = SEGMENT_RECOVERY_WINDOW_MS,
) {
  const attempts: number[] = [];
  return {
    next(): number | null {
      const at = now();
      while (attempts.length > 0 && at - attempts[0]! >= windowMs) attempts.shift();
      if (attempts.length >= limit) return null;
      attempts.push(at);
      return 2 ** (attempts.length - 1);
    },
  };
}
