import assert from 'node:assert/strict';
import test from 'node:test';
import { redgeGatewayReason, createRedgeQaTrace } from './redge-qa-trace.ts';

test('records only allowlisted gateway reasons and distinguishes absent and unknown headers', () => {
  assert.equal(redgeGatewayReason({ 'x-deny-reason': 'expired' }), 'expired');
  assert.equal(redgeGatewayReason({ 'x-deny-reason': 'ticket_unverifiable' }), 'ticket_unverifiable');
  assert.equal(redgeGatewayReason({ 'x-deny-reason': 'bad_signature' }), 'bad_signature');
  assert.equal(redgeGatewayReason({}), 'missing');
  assert.equal(redgeGatewayReason({ 'x-deny-reason': 'Bearer PRIVATE' }), 'other');
});

test('correlates events using ticket fingerprints without exposing credentials', async () => {
  const records: unknown[] = [];
  const emit = createRedgeQaTrace((record) => records.push(record), () => 1000);
  const old = 'fixture_ticket_A';
  const next = 'fixture_ticket_B';
  await emit({ phase: 'media-denied', ticket: old, current: next, status: 403,
    reason: 'ticket_unverifiable', expiresInMs: 200 });
  await emit({ phase: 'media-ok', ticket: next, status: 206 });
  assert.doesNotMatch(JSON.stringify(records), /fixture_ticket/);
  assert.deepEqual(JSON.parse(JSON.stringify(records)), [
    { sequence: 1, at: 1000, phase: 'media-denied', ticket: 'd866b0f325d8', current: '5a364c858f03',
      status: 403, reason: 'ticket_unverifiable', expiresInMs: 200 },
    { sequence: 2, at: 1000, phase: 'media-ok', ticket: '5a364c858f03', status: 206 },
  ]);
  for (let i = 0; i < 160; i++) await emit({ phase: 'player-error', code: 6007 });
  assert.equal(records.length, 120);
});
