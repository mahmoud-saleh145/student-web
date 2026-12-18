/**
 * How long a Redge playback ticket is still usable, without the computer's clock.
 *
 * The player used to compare the server's `expiresAt` with `Date.now()`. On a
 * computer whose clock is more than one ticket lifetime (5 minutes) fast, every
 * ticket looked expired on arrival and no licence was ever requested; on a slow
 * one, a spent ticket looked live.
 *
 * Every ticket response is freshly minted and states its lifetime
 * (`ttlSeconds`). That lifetime is counted on `performance.now()`, which
 * setting the computer's clock cannot move, from the moment the request was
 * SENT. The server mints after that moment, so network delay can only make this
 * estimate end early, never late.
 *
 * This is a scheduling hint, not an authorization: the API and the media gate
 * check the ticket with their own clocks on every request, and a ticket without
 * a usable lifetime counts as expired.
 */
export interface TimedTicket {
  expiresAt: string;
  ttlSeconds: number;
  /** `performance.now()` just before the request that returned this ticket. */
  requestedAtMs?: number;
}

export function withRequestTime<T extends object>(ticket: T, requestedAtMs: number): T & { requestedAtMs: number } {
  return { ...ticket, requestedAtMs };
}

/** Milliseconds left; 0 when expired or when the ticket carries no usable lifetime. */
export function ticketRemainingMs(ticket: TimedTicket | null | undefined, now: number): number {
  if (!ticket || ticket.requestedAtMs === undefined) return 0;
  const left = ticket.requestedAtMs + ticket.ttlSeconds * 1000 - now;
  return Number.isFinite(left) ? Math.max(0, left) : 0;
}

/**
 * The server's current time (epoch ms) as this ticket implies it, for comparing
 * with other server timestamps such as a signed media URL's `exp`. Infinity
 * (everything has expired) when the ticket is not live.
 */
export function ticketServerNow(ticket: TimedTicket | null | undefined, now: number): number {
  const remaining = ticketRemainingMs(ticket, now);
  const serverNow = ticket && remaining > 0 ? Date.parse(ticket.expiresAt) - remaining : Infinity;
  return Number.isFinite(serverNow) ? serverNow : Infinity;
}
