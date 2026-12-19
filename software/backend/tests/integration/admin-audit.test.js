import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, afterEach, test } from 'node:test';
import { countApplicationRows, testUrlString, verifyTestDatabase } from './test-database.js';
import { deactivateAdmin, resetAdminPassword } from '../../src/services/admin-accounts.js';
import { recordAdminAudit } from '../../src/services/admin-audit.js';
import { authorizeAdminTransaction, logOutAdmin } from '../../src/services/admin-sessions.js';
import { createAdminToken, digestAdminToken } from '../../src/services/admin-token.js';

const guard = await verifyTestDatabase();
process.env.DATABASE_URL = testUrlString;
const { prisma, disconnectDatabase } = await import('../../src/config/database.js');
const fields = { bookcaseId: { type: 'uuid' }, name: { type: 'text' }, location: { type: 'text', nullable: true } };
const create = { entityType: 'bookcase', operation: 'create', idField: 'bookcaseId', fields };
const update = { ...create, operation: 'update', reasons: ['label_correction'] };
const select = { bookcaseId: true, name: true, location: true };

afterEach(async () => {
  await prisma.$transaction([
    prisma.auditLog.deleteMany(), prisma.bookcase.deleteMany(), prisma.adminSession.deleteMany(), prisma.admin.deleteMany(),
  ]);
});

after(async () => {
  try {
    assert.ok(Object.values(await countApplicationRows(guard)).every((count) => count === 0));
  } finally {
    try { await disconnectDatabase(); } finally { await guard.end(); }
  }
});

async function actor(email = 'audit-fixture@example.invalid') {
  const admin = await prisma.admin.create({
    data: { email, passwordHash: 'Synthetic unused fixture' }, select: { adminId: true, email: true },
  });
  const [{ now }] = await prisma.$queryRaw`SELECT date_trunc('milliseconds', clock_timestamp()) AS now`;
  const { sessionId } = await prisma.adminSession.create({
    data: { adminId: admin.adminId, tokenHash: digestAdminToken(createAdminToken()),
      issuedAt: now, expiresAt: new Date(now.getTime() + 3_600_000) },
    select: { sessionId: true },
  });
  return { ...admin, sessionId };
}

async function mutate(context, operation) {
  return prisma.$transaction(async (transaction) => {
    const authorization = await authorizeAdminTransaction(transaction, context);
    if (!authorization) throw new Error('Fixture authorization rejected.');
    return operation(transaction, authorization);
  });
}

async function createFixture(transaction, authorization) {
  const newData = await transaction.bookcase.create({ data: { name: 'Initial label' }, select });
  const { auditId } = await recordAdminAudit(transaction, authorization, create, {
    entityId: newData.bookcaseId, previousData: null, newData,
  });
  return { auditId, newData };
}

test('create and update commit exact persisted snapshots and preserve prior audit evidence', async () => {
  const admin = await actor();
  const other = await actor('other-audit-fixture@example.invalid');
  const { auditId, newData: initial } = await mutate(admin, async (transaction, authorization) => {
    authorization.admin.adminId = other.adminId;
    return createFixture(transaction, authorization);
  });
  const original = await prisma.auditLog.findUniqueOrThrow({ where: { auditId } });
  assert.deepEqual(original, {
    auditId, adminId: admin.adminId, action: 'bookcase.create', entityType: 'bookcase',
    entityId: initial.bookcaseId, previousData: null, newData: initial, reason: null, createdAt: original.createdAt,
  });
  const [storage] = await prisma.$queryRaw`
    SELECT previous_data IS NULL AS "sqlNull", created_at AS "createdAt"
    FROM audit_logs WHERE audit_id = ${auditId}::uuid
  `;
  assert.equal(storage.sqlNull, true);
  assert.ok(storage.createdAt instanceof Date);

  const where = { bookcaseId: initial.bookcaseId };
  const nextId = await mutate(admin, async (transaction, authorization) => {
    await transaction.$queryRaw`SELECT bookcase_id FROM bookcases WHERE bookcase_id = ${initial.bookcaseId}::uuid FOR UPDATE`;
    const previousData = await transaction.bookcase.findUniqueOrThrow({ where, select });
    const newData = await transaction.bookcase.update({ where, data: { name: 'Updated label', location: 'Lab' }, select });
    return (await recordAdminAudit(transaction, authorization, update, {
      entityId: initial.bookcaseId, previousData, newData, reason: 'label_correction',
    })).auditId;
  });
  const persisted = await prisma.bookcase.findUniqueOrThrow({ where, select });
  const changed = await prisma.auditLog.findUniqueOrThrow({ where: { auditId: nextId } });
  assert.deepEqual(changed, {
    auditId: nextId, adminId: admin.adminId, action: 'bookcase.update', entityType: 'bookcase',
    entityId: initial.bookcaseId, previousData: initial, newData: persisted, reason: 'label_correction',
    createdAt: changed.createdAt,
  });
  assert.deepEqual(await prisma.auditLog.findUniqueOrThrow({ where: { auditId } }), original);
  assert.equal(await prisma.auditLog.count(), 2);
});

test('rejects invalid action, IDs, unexpected fields, private data, and unsafe or oversized evidence', async () => {
  const admin = await actor();
  await mutate(admin, async (transaction, authorization) => {
    const newData = { bookcaseId: randomUUID(), name: 'Fixture', location: null };
    const input = { entityId: newData.bookcaseId, previousData: null, newData };
    const rejected = async (policy, evidence) => assert.rejects(
      recordAdminAudit(transaction, authorization, policy, evidence), { code: 'INVALID_ADMIN_AUDIT' },
    );
    for (const [policy, evidence] of [
      [{ ...create, operation: 'archive' }, input],
      [{ ...create, entityType: 'bad.entity' }, input],
      [create, { ...input, entityId: 'invalid' }],
      [create, { ...input, entityId: randomUUID() }],
      [create, { ...input, previousData: newData }],
      [update, input],
      [create, { ...input, adminId: admin.adminId }],
      [create, { ...input, reason: 'unapproved_note' }],
      [create, { ...input, newData: { ...newData, unsupported: true } }],
      [create, { ...input, newData: { ...newData, name: 'é'.repeat(5000) } }],
      [create, { ...input, newData: { ...newData, name: '\u0000' } }],
    ]) await rejected(policy, evidence);
    for (const field of ['passwordHash', 'accessToken', 'tokenDigest', 'deviceCredentials', 'authorization',
      'databaseUrl', 'requestBody', 'borrowerName']) {
      await rejected({ ...create, fields: { ...fields, [field]: { type: 'text' } } },
        { ...input, newData: { ...newData, [field]: 'synthetic rejected fixture' } });
    }
  });
  assert.equal(await prisma.auditLog.count(), 0);
});

test('rejects fabricated and cross-transaction authorization proofs', async () => {
  const admin = await actor();
  await assert.rejects(authorizeAdminTransaction(prisma, admin), /interactive transaction is required/);
  const prior = await mutate(admin, (_transaction, authorization) => authorization);
  const newData = { bookcaseId: randomUUID(), name: 'Fixture', location: null };
  const input = { entityId: newData.bookcaseId, previousData: null, newData };
  await prisma.$transaction(async (transaction) => {
    for (const proof of [null, { ...prior }, prior]) {
      await assert.rejects(recordAdminAudit(transaction, proof, create, input),
        { code: 'ADMIN_AUDIT_AUTHORIZATION_REQUIRED' });
    }
  });
  assert.equal(await prisma.auditLog.count(), 0);
});

test('delete requires same-transaction proof and a valid previous snapshot with SQL NULL new data', async () => {
  const admin = await actor();
  const { newData: previousData } = await mutate(admin, createFixture);
  const entityId = previousData.bookcaseId;
  const policy = { ...create, operation: 'delete' };
  const evidence = { entityId, previousData, newData: null };
  const staleProof = await mutate(admin, (_transaction, authorization) => authorization);
  const auditId = await mutate(admin, async (transaction, authorization) => {
    for (const proof of [staleProof, { ...authorization }]) {
      await assert.rejects(recordAdminAudit(transaction, proof, policy, evidence), { code: 'ADMIN_AUDIT_AUTHORIZATION_REQUIRED' });
    }
    for (const invalid of [{ ...evidence, newData: previousData }, { ...evidence, previousData: null },
      { ...evidence, previousData: { ...previousData, passwordHash: 'synthetic rejected value' } }]) {
      await assert.rejects(recordAdminAudit(transaction, authorization, policy, invalid), { code: 'INVALID_ADMIN_AUDIT' });
    }
    await transaction.bookcase.delete({ where: { bookcaseId: entityId } });
    return (await recordAdminAudit(transaction, authorization, policy, evidence)).auditId;
  });
  const row = await prisma.auditLog.findUniqueOrThrow({ where: { auditId } });
  assert.equal(row.action, 'bookcase.delete');
  assert.equal(row.adminId, admin.adminId);
  assert.deepEqual(row.previousData, previousData);
  const [stored] = await prisma.$queryRaw`SELECT new_data IS NULL AS "sqlNull" FROM audit_logs WHERE audit_id = ${auditId}::uuid`;
  assert.equal(stored.sqlNull, true);
  assert.equal(await prisma.auditLog.count({ where: { entityId } }), 2);
});

test('rolls back on database audit failure, business failure, or failure after audit insertion', async () => {
  const admin = await actor();
  await assert.rejects(mutate(admin, async (transaction, authorization) => {
    await transaction.$executeRaw`ALTER TABLE audit_logs ADD CONSTRAINT audit_fixture_reject_create CHECK (action <> 'bookcase.create')`;
    await createFixture(transaction, authorization);
  }), (error) => error.message.includes('audit_fixture_reject_create'));
  await assert.rejects(mutate(admin, async (transaction, authorization) => {
    const data = { bookcaseId: randomUUID(), name: 'Duplicate identity fixture' };
    await transaction.bookcase.create({ data });
    const invalid = await transaction.bookcase.create({ data, select });
    await recordAdminAudit(transaction, authorization, create, {
      entityId: invalid.bookcaseId, previousData: null, newData: invalid,
    });
  }), { code: 'P2002' });
  await assert.rejects(mutate(admin, async (transaction, authorization) => {
    await createFixture(transaction, authorization);
    throw new Error('Fixture rollback after insert.');
  }), /Fixture rollback after insert/);
  assert.equal(await prisma.bookcase.count(), 0);
  assert.equal(await prisma.auditLog.count(), 0);
});

test('logout, password reset and deactivation prevent audited mutations and preserve history', async () => {
  const loggedOut = await actor();
  const reset = await actor('reset-audit-fixture@example.invalid');
  const inactive = await actor('deactivate-audit-fixture@example.invalid');
  const { auditId } = await mutate(loggedOut, createFixture);
  const before = await prisma.auditLog.findUniqueOrThrow({ where: { auditId } });
  assert.equal(await logOutAdmin(prisma, loggedOut), 'revoked');
  await resetAdminPassword(prisma, reset.email, 'Synthetic replacement fixture password');
  await deactivateAdmin(prisma, inactive.email);
  for (const context of [loggedOut, reset, inactive]) {
    await assert.rejects(mutate(context, createFixture), /Fixture authorization rejected/);
  }
  assert.deepEqual(await prisma.auditLog.findMany(), [before]);
  assert.equal(await prisma.bookcase.count(), 1);
});
