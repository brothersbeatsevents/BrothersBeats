import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolveRoleFromGroups } from '../middleware/auth';
import { escapeCsvCell } from '../services/csv';
import { signTicket, verifyTicketSignature } from '../services/tickets';

test('resolveRoleFromGroups never falls back to stale admin role when Cognito is active', () => {
  assert.equal(resolveRoleFromGroups(undefined, 'SUPER_ADMIN', true), 'CUSTOMER');
  assert.equal(resolveRoleFromGroups([], 'ADMIN', true), 'CUSTOMER');
  assert.equal(resolveRoleFromGroups(['OTHER_GROUP'], 'ADMIN', true), 'CUSTOMER');
  assert.equal(resolveRoleFromGroups(['ADMIN'], 'CUSTOMER', true), 'ADMIN');
  assert.equal(resolveRoleFromGroups(['SUPER_ADMIN', 'ADMIN'], 'CUSTOMER', true), 'SUPER_ADMIN');
  // Non-Cognito local dev mode preserves fallback when groups are omitted
  assert.equal(resolveRoleFromGroups(undefined, 'ADMIN', false), 'ADMIN');
});

test('escapeCsvCell neutralizes spreadsheet formula prefixes and escapes quotes', () => {
  assert.equal(escapeCsvCell('=CMD|"/C calc"!A0'), '"\'=CMD|""/C calc""!A0"');
  assert.equal(escapeCsvCell('+123456789'), '"\'+123456789"');
  assert.equal(escapeCsvCell('-1+1'), '"\'-1+1"');
  assert.equal(escapeCsvCell('@SUM(A1:A2)'), '"\'@SUM(A1:A2)"');
  assert.equal(escapeCsvCell('  =1+1'), '"\'  =1+1"');
  assert.equal(escapeCsvCell('\t=1+1'), '"\'\t=1+1"');
  assert.equal(escapeCsvCell('Normal "Name"'), '"Normal ""Name"""');
  assert.equal(escapeCsvCell(null), '""');
});

test('verifyTicketSignature enforces exact signature length and secret', () => {
  const secret = 'unit-test-signing-secret';
  const ticketId = 'ticket-00000000-0000-4000-8000-000000000001';
  const sig = signTicket(ticketId, secret);
  assert.equal(verifyTicketSignature(ticketId, sig, secret), true);
  assert.equal(verifyTicketSignature(ticketId, sig.slice(0, 16), secret), false);
  assert.equal(verifyTicketSignature(ticketId, `${sig}0`, secret), false);
  assert.equal(verifyTicketSignature(ticketId, sig, 'wrong-secret'), false);
});
