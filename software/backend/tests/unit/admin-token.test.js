import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createAdminToken, parseAdminBearer } from '../../src/services/admin-token.js';

test('administrator credentials require one header and canonical unpadded 32-byte tokens', () => {
  const token = createAdminToken();
  const asHeader = (value) => ['Authorization', value];
  assert.ok(parseAdminBearer(asHeader(`bEaReR ${token}`)) === token);
  const noncanonical = Buffer.alloc(32).toString('base64url').slice(0, -1) + 'B';
  for (const header of ['', 'Bearer', 'Bearer ', `Basic ${token}`, `Bearer  ${token}`, `Bearer ${token} `,
    `Bearer ${token}=`, `Bearer ${token}, Bearer ${token}`, `Bearer ${token} ${token}`,
    `Bearer ${noncanonical}`, `Bearer ${token.slice(1)}`, `Bearer ${token}A`,
    `Bearer ${token.slice(0, -1)}+`, `Bearer ${'A'.repeat(8192)}`]) {
    assert.ok(parseAdminBearer(asHeader(header)) === null);
  }
  assert.ok(parseAdminBearer([]) === null);
  assert.ok(parseAdminBearer([...asHeader(`Bearer ${token}`), 'authorization', `Bearer ${token}`]) === null);
});
