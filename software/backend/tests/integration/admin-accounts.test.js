import assert from 'node:assert/strict';
import { after, afterEach, test } from 'node:test';
import { isDeepStrictEqual } from 'node:util';
import {
  connectClient, countApplicationRows, snapshotApplicationRows, testUrlString, verifyTestDatabase,
} from './test-database.js';
import { deactivateAdmin, provisionAdmin, resetAdminPassword } from '../../src/services/admin-accounts.js';
import { verifyPassword } from '../../src/services/password-security.js';
import { runAdminCli } from '../../scripts/admin-cli.js';

const guard = await verifyTestDatabase();
process.env.DATABASE_URL = testUrlString;
const { prisma, disconnectDatabase } = await import('../../src/config/database.js');
const original = 'Initial synthetic phrase 👋';
const replacement = 'Updated synthetic phrase 🎛';
const rid = (n) => `a6000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const syntheticHash = 'fixture placeholder';
const target = 'target@example.invalid';
const other = 'other@example.invalid';

afterEach(async () => {
  await prisma.$transaction([
    prisma.auditLog.deleteMany({ where: { entityType: 'admin-account-test' } }),
    prisma.adminSession.deleteMany({ where: { admin: { email: { endsWith: '@example.invalid' } } } }),
    prisma.admin.deleteMany({ where: { email: { in: [target, other, ' TARGET@Example.Invalid '] } } }),
  ]);
});

after(async () => {
  try {
    assert.ok(Object.values(await countApplicationRows(guard)).every((count) => count === 0));
  } finally {
    try { await disconnectDatabase(); } finally { await guard.end(); }
  }
});

async function assertUnchanged(snapshot) {
  assert.ok(isDeepStrictEqual(await snapshotApplicationRows(guard), snapshot), 'Unexpected change to persisted fixtures.');
}

function assertSafeResult(actual, admin) {
  assert.ok(isDeepStrictEqual(actual, { adminId: admin.adminId, email: admin.email, isActive: admin.isActive }),
    'The service should return only administrator metadata.');
}

async function addFixtures({ isActive = true, future = false, realPassword = false } = {}) {
  const first = realPassword
    ? await provisionAdmin(prisma, target, original)
    : await prisma.admin.create({ data: { adminId: rid(1), email: target, passwordHash: syntheticHash, isActive } });
  const second = await prisma.admin.create({ data: { adminId: rid(2), email: other, passwordHash: syntheticHash } });
  const now = Date.now();
  const dates = [
    [future ? 60_000 : -10_000, future ? 120_000 : 60_000, null],
    [-120_000, -60_000, null],
    [-25_000, 65_000, -15_000],
    [-2_000, 60_000, null],
  ];
  await prisma.adminSession.createMany({ data: dates.map(([issued, expires, revoked], index) => ({
    sessionId: rid(10 + index), tokenHash: String(index + 1).padStart(64, '0'),
    adminId: index === 3 ? second.adminId : first.adminId,
    issuedAt: new Date(now + issued), expiresAt: new Date(now + expires),
    revokedAt: revoked === null ? null : new Date(now + revoked),
  })) });
  return { first, second, beforeSessions: await sessions() };
}

const sessions = () => prisma.adminSession.findMany({ orderBy: { sessionId: 'asc' } });

async function assertRevocation(before) {
  const after = await sessions();
  assert.equal(after.length, before.length);
  for (const [index, originalSession] of before.entries()) {
    const updated = after[index];
    if (index < 2) {
      assert.ok(updated.revokedAt >= originalSession.issuedAt);
      assert.ok(isDeepStrictEqual({ ...updated, revokedAt: null }, originalSession));
    } else {
      assert.ok(isDeepStrictEqual(updated, originalSession));
    }
  }
  assert.equal(after[0].revokedAt.getTime(), after[1].revokedAt.getTime());
}

async function withRejectedWrite(table, field, operation) {
  const allowed = (table === 'admins' && ['password_hash', 'is_active'].includes(field)) ||
    (table === 'admin_sessions' && field === 'revoked_at');
  assert.ok(allowed);
  const client = await connectClient(testUrlString);
  try {
    await client.query(`
      CREATE FUNCTION reject_admin_fixture_write() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF OLD.${field} IS DISTINCT FROM NEW.${field} THEN RAISE EXCEPTION 'fixture write rejected'; END IF;
        RETURN NEW;
      END; $$;
      CREATE TRIGGER reject_admin_fixture_write BEFORE UPDATE ON ${table}
      FOR EACH ROW EXECUTE FUNCTION reject_admin_fixture_write();
    `);
    await operation();
  } finally {
    try {
      await client.query(`DROP TRIGGER IF EXISTS reject_admin_fixture_write ON ${table}; DROP FUNCTION IF EXISTS reject_admin_fixture_write();`);
    } finally { await client.end(); }
  }
}

test('provisioning normalizes email, persists only a password hash and preserves existing accounts', async () => {
  const existing = await prisma.admin.create({ data: { email: other, passwordHash: syntheticHash } });
  const result = await provisionAdmin(prisma, '  TARGET@Example.Invalid ', original);
  const stored = await prisma.admin.findUniqueOrThrow({ where: { email: target } });
  assertSafeResult(result, stored);
  assert.equal(stored.isActive, true);
  assert.ok(stored.passwordHash.startsWith('scrypt$1$131072$8$1$') && !stored.passwordHash.includes(original));
  assert.ok(await verifyPassword(original, stored.passwordHash));
  assert.equal(await prisma.adminSession.count(), 0);
  const before = await snapshotApplicationRows(guard);
  for (const email of [target, ' TARGET@EXAMPLE.INVALID ']) {
    await assert.rejects(provisionAdmin(prisma, email, replacement), { code: 'ADMIN_ALREADY_EXISTS' });
  }
  assert.ok(isDeepStrictEqual(await prisma.admin.findUniqueOrThrow({ where: { email: other } }), existing));
  await assertUnchanged(before);
});

test('concurrent normalized provisioning requests cannot create duplicate accounts', async () => {
  const results = await Promise.allSettled([
    provisionAdmin(prisma, target, original), provisionAdmin(prisma, ' TARGET@EXAMPLE.INVALID ', replacement),
  ]);
  assert.equal(results.filter(({ status }) => status === 'fulfilled').length, 1);
  assert.equal(results.find(({ status }) => status === 'rejected').reason.code, 'ADMIN_ALREADY_EXISTS');
  assert.equal(await prisma.admin.count(), 1);
  assert.equal(await prisma.adminSession.count(), 0);
});

test('invalid input and legacy email variants leave administrator records unchanged', async () => {
  const empty = await snapshotApplicationRows(guard);
  for (const email of ['', 'a..b@example.invalid', 'x@y', 'é@example.invalid', 'x@-zone.invalid', `${'a'.repeat(65)}@example.invalid`]) {
    await assert.rejects(provisionAdmin(prisma, email, original), { code: 'ADMIN_EMAIL_INVALID' });
  }
  await assert.rejects(provisionAdmin(prisma, target, 'short'), { code: 'PASSWORD_POLICY' });
  await assertUnchanged(empty);
  await prisma.admin.createMany({ data: [
    { email: ' TARGET@Example.Invalid ', passwordHash: syntheticHash },
    { email: target, passwordHash: syntheticHash },
  ] });
  const before = await snapshotApplicationRows(guard);
  await assert.rejects(provisionAdmin(prisma, target, original), { code: 'ADMIN_EMAIL_REQUIRES_REVIEW' });
  await assert.rejects(resetAdminPassword(prisma, target, replacement), { code: 'ADMIN_EMAIL_REQUIRES_REVIEW' });
  await assert.rejects(deactivateAdmin(prisma, target), { code: 'ADMIN_EMAIL_REQUIRES_REVIEW' });
  await assertUnchanged(before);
});

test('password reset invalidates the old credential and revokes only the target unrevoked sessions', async () => {
  const { first, second, beforeSessions } = await addFixtures({ realPassword: true });
  const result = await resetAdminPassword(prisma, ' TARGET@EXAMPLE.INVALID ', replacement);
  const stored = await prisma.admin.findUniqueOrThrow({ where: { adminId: first.adminId } });
  assertSafeResult(result, stored);
  assert.ok(await verifyPassword(replacement, stored.passwordHash));
  assert.equal(await verifyPassword(original, stored.passwordHash), false);
  await assertRevocation(beforeSessions);
  assert.ok(isDeepStrictEqual(await prisma.admin.findUniqueOrThrow({ where: { adminId: second.adminId } }), second));
});

test('invalid and unknown resets are safe and concurrent resets preserve inactive status and session history', async () => {
  const { first, beforeSessions } = await addFixtures({ isActive: false });
  const snapshot = await snapshotApplicationRows(guard);
  await assert.rejects(resetAdminPassword(prisma, target, 'short'), { code: 'PASSWORD_POLICY' });
  await assert.rejects(resetAdminPassword(prisma, 'missing@example.invalid', original), { code: 'ADMIN_NOT_FOUND' });
  await assertUnchanged(snapshot);
  const results = await Promise.all([
    resetAdminPassword(prisma, target, original), resetAdminPassword(prisma, target, replacement),
  ]);
  for (const result of results) assertSafeResult(result, first);
  const stored = await prisma.admin.findUniqueOrThrow({ where: { adminId: first.adminId } });
  assert.equal(stored.isActive, false);
  const matches = await Promise.all([verifyPassword(original, stored.passwordHash), verifyPassword(replacement, stored.passwordHash)]);
  assert.equal(matches.filter(Boolean).length, 1);
  await assertRevocation(beforeSessions);
});

test('password reset rolls back on password and revocation failures and can be retried', async () => {
  const { beforeSessions } = await addFixtures();
  const snapshot = await snapshotApplicationRows(guard);
  for (const [table, column] of [['admins', 'password_hash'], ['admin_sessions', 'revoked_at']]) {
    await withRejectedWrite(table, column, async () => {
      await assert.rejects(resetAdminPassword(prisma, target, replacement), { message: 'ADMIN_OPERATION_FAILED' });
      await assertUnchanged(snapshot);
    });
  }
  await resetAdminPassword(prisma, target, replacement);
  await assertRevocation(beforeSessions);
});

test('future-issued sessions cause reset and deactivation to roll back without backdating revocation', async () => {
  await addFixtures({ future: true });
  const snapshot = await snapshotApplicationRows(guard);
  await assert.rejects(resetAdminPassword(prisma, target, replacement), { code: 'ADMIN_SESSION_CLOCK_CONFLICT' });
  await assert.rejects(deactivateAdmin(prisma, target), { code: 'ADMIN_SESSION_CLOCK_CONFLICT' });
  await assertUnchanged(snapshot);
});

test('deactivation is atomic, preserves history, and is safe to repeat after a failed attempt', async () => {
  const { first, second, beforeSessions } = await addFixtures();
  const historical = await prisma.auditLog.create({ data: {
    adminId: first.adminId, entityType: 'admin-account-test', entityId: first.adminId, action: 'historical fixture',
  } });
  const snapshot = await snapshotApplicationRows(guard);
  await withRejectedWrite('admin_sessions', 'revoked_at', async () => {
    await assert.rejects(deactivateAdmin(prisma, target), { message: 'ADMIN_OPERATION_FAILED' });
    await assertUnchanged(snapshot);
  });
  const deactivated = await deactivateAdmin(prisma, target);
  assertSafeResult(deactivated, { ...first, isActive: false });
  assert.equal(await prisma.admin.count(), 2);
  assert.ok(isDeepStrictEqual(await prisma.admin.findUniqueOrThrow({ where: { adminId: second.adminId } }), second));
  assert.ok(isDeepStrictEqual(await prisma.auditLog.findUniqueOrThrow({ where: { auditId: historical.auditId } }), historical));
  await assertRevocation(beforeSessions);
  const completed = await snapshotApplicationRows(guard);
  assertSafeResult(await deactivateAdmin(prisma, target), { ...first, isActive: false });
  await assert.rejects(deactivateAdmin(prisma, other), { code: 'ADMIN_LAST_ACTIVE' });
  await assertUnchanged(completed);
});

test('concurrent deactivation transactions cannot deactivate the last active administrator', async () => {
  await addFixtures();
  const results = await Promise.allSettled([deactivateAdmin(prisma, target), deactivateAdmin(prisma, other)]);
  assert.equal(results.filter(({ status }) => status === 'fulfilled').length, 1);
  assert.equal(results.find(({ status }) => status === 'rejected').reason.code, 'ADMIN_LAST_ACTIVE');
  const active = await prisma.admin.findMany({ where: { isActive: true }, select: { adminId: true } });
  assert.equal(active.length, 1);
  assert.ok((await sessions()).every((session) => session.adminId === active[0].adminId || session.revokedAt !== null));
});

test('operator CLI orchestration creates, resets and deactivates using the guarded database', async () => {
  await prisma.admin.create({ data: { email: other, passwordHash: syntheticHash } });
  let closes = 0;
  async function execute(command, password) {
    const answers = [target, ...(password ? [password, password] : []), command];
    const output = [];
    const errors = [];
    const exitCode = await runAdminCli({
      args: [command], url: testUrlString, interactive: true, ask: async () => answers.shift(),
      write: (line) => output.push(line), writeError: (line) => errors.push(line),
      connect: async () => ({
        prisma, close: async () => { closes += 1; await disconnectDatabase(); },
      }),
    });
    assert.equal(exitCode, 0, 'Operator operation failed unexpectedly.');
    assert.equal(errors.length, 0);
    assert.ok(!output.join('\n').includes(testUrlString));
    if (password) assert.ok(!output.join('\n').includes(password));
    return JSON.parse(output.at(-1));
  }
  const created = await execute('create', original);
  const reset = await execute('reset-password', replacement);
  assertSafeResult(reset, created);
  const stored = await prisma.admin.findUniqueOrThrow({ where: { adminId: created.adminId } });
  assert.ok(await verifyPassword(replacement, stored.passwordHash));
  assert.ok(!(await verifyPassword(original, stored.passwordHash)));
  const deactivated = await execute('deactivate');
  assertSafeResult(deactivated, { ...created, isActive: false });
  assert.equal(closes, 3);
  assert.equal(await prisma.adminSession.count(), 0);
});
