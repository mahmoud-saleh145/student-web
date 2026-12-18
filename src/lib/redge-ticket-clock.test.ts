import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ticketRemainingMs, ticketServerNow, withRequestTime } from './redge-ticket-clock.ts';

const SERVER_NOW = Date.parse('2026-12-18T10:00:00Z');
const minted = { ticketId: 't', ttlSeconds: 300, expiresAt: new Date(SERVER_NOW + 300_000).toISOString() };
const ticket = withRequestTime(minted, 5_000);

test('a ticket lives for its own lifetime, whatever the computer clock says or becomes', (t) => {
  t.mock.timers.enable({ apis: ['Date'] });
  for (const minutes of [0, 6, -6, 30, -30]) {
    t.mock.timers.setTime(SERVER_NOW + minutes * 60_000);
    assert.equal(ticketRemainingMs(ticket, 5_000), 300_000);
    assert.equal(ticketRemainingMs(ticket, 304_999), 1);
    assert.equal(ticketRemainingMs(ticket, 305_000), 0);
    assert.equal(ticketServerNow(ticket, 65_000), SERVER_NOW + 60_000);
  }
});

test('network delay ends the ticket early, never late', () => {
  // Sent at 5 s, minted by the server 8 s later: truly expires at 313 s.
  assert.equal(ticketRemainingMs(ticket, 305_000), 0);
});

test('a ticket without a usable lifetime is expired, and so is everything signed with it', () => {
  const bad = [null, undefined, minted, { ...ticket, ttlSeconds: 0 }, { ...ticket, ttlSeconds: -1 },
    { ...ticket, ttlSeconds: NaN }, { ...ticket, ttlSeconds: undefined as unknown as number }];
  for (const value of bad) {
    assert.equal(ticketRemainingMs(value, 5_000), 0);
    assert.equal(ticketServerNow(value, 5_000), Infinity);
  }
  assert.equal(ticketServerNow({ ...ticket, expiresAt: 'nonsense' }, 5_000), Infinity);
  assert.equal(ticketServerNow(ticket, 305_000), Infinity);
});
