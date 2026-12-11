import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { after, afterEach, before, test } from 'node:test';
import { createAdminToken, digestAdminToken } from '../../src/services/admin-token.js';
import { assertEventHandshake, openEventStream, readPendingEvent } from './event-stream.js';
import { connectClient, countApplicationRows, snapshotApplicationRows, testUrlString, verifyTestDatabase } from './test-database.js';

const guard = await verifyTestDatabase();
process.env.DATABASE_URL = testUrlString;
const hardwareToken = randomBytes(32).toString('hex');
const deviceId = randomUUID();
process.env.SMART_BOOKSHELF_DEVICE_CONTROLLERS = JSON.stringify([{
  tokenDigest: createHash('sha256').update(hardwareToken).digest('hex'), deviceIds: [deviceId],
}]);
const { app } = await import('../../src/app.js');
const { prisma, disconnectDatabase } = await import('../../src/config/database.js');
const { publishBorrowingPending } = await import('../../src/services/event-stream.service.js');
const collection = '/api/v1/bookcases';
const metadata = { name: 'Bookcase A', location: 'Library Room 1' };
let server;
let origin;

before(async () => {
  server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  origin = `http://127.0.0.1:${server.address().port}`;
});

afterEach(async () => {
  await prisma.$transaction([
    prisma.auditLog.deleteMany(), prisma.registrationSession.deleteMany(), prisma.deviceCommand.deleteMany(),
    prisma.borrowing.deleteMany(), prisma.weightEvent.deleteMany(),
    prisma.section.updateMany({ data: {
      baselineReadingId: null, baselineWeightGrams: null, baselineVerifiedAt: null, requiresReconciliation: true,
    } }),
    prisma.weightReading.deleteMany(), prisma.bookCopy.deleteMany(), prisma.device.deleteMany(),
    prisma.section.deleteMany(), prisma.shelf.deleteMany(), prisma.bookcase.deleteMany(), prisma.book.deleteMany(),
    prisma.adminSession.deleteMany(), prisma.admin.deleteMany(),
  ]);
});

after(async () => {
  try {
    if (server?.listening) await new Promise((resolve) => server.close(resolve));
    assert.ok(Object.values(await countApplicationRows(guard)).every((count) => count === 0));
  } finally {
    try { await disconnectDatabase(); } finally { await guard.end(); }
  }
});

async function actor(status = 'active') {
  const { adminId } = await prisma.admin.create({
    data: { email: `${randomUUID()}@example.invalid`, passwordHash: 'Synthetic unused fixture' }, select: { adminId: true },
  });
  const token = createAdminToken();
  const [{ now }] = await prisma.$queryRaw`SELECT date_trunc('milliseconds', clock_timestamp()) AS now`;
  await prisma.adminSession.create({ data: {
    adminId, tokenHash: digestAdminToken(token), issuedAt: new Date(now.getTime() - 3_600_001),
    expiresAt: new Date(now.getTime() + (status === 'expired' ? -1 : 60_000)),
    revokedAt: status === 'revoked' ? now : null,
  } });
  return { adminId, token };
}

async function request(path, { method = 'GET', token, data, raw, headers = {} } = {}) {
  const result = await fetch(origin + path, { method, signal: AbortSignal.timeout(10_000),
    headers: {
      ...(data !== undefined || raw !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...(token ? { Authorization: `Bearer ${token}` } : {}), ...headers,
    },
    body: raw ?? (data === undefined ? undefined : JSON.stringify(data)),
  });
  return { status: result.status, headers: result.headers, body: await result.json() };
}

const post = (token, data, options) => request(collection, { method: 'POST', token, data, ...options });
const patch = (id, token, data, options) => request(`${collection}/${id}`, { method: 'PATCH', token, data, ...options });

function assertError(result, status, code) {
  assert.equal(result.status, status);
  assert.equal(result.headers.get('cache-control'), 'no-store');
  assert.deepEqual(Object.keys(result.body), ['error']);
  assert.deepEqual(Object.keys(result.body.error).sort(), ['code', 'message', 'requestId']);
  assert.match(result.body.error.requestId, /^[0-9a-f-]{36}$/);
  assert.equal(result.body.error.code, code);
  if (status === 401) assert.equal(result.headers.get('www-authenticate'), 'Bearer');
}

function assertMetadata(result, status, expected) {
  assert.equal(result.status, status);
  assert.equal(result.headers.get('cache-control'), 'no-store');
  assert.match(result.body.bookcaseId, /^[0-9a-f-]{36}$/);
  assert.deepEqual(result.body, { bookcaseId: result.body.bookcaseId, ...expected });
  return result.body;
}

async function auditRows(entityId) {
  return prisma.auditLog.findMany({ where: { entityId },
    select: { adminId: true, action: true, entityType: true, entityId: true, previousData: true, newData: true, reason: true } });
}

function audit(adminId, action, previousData, newData) {
  return { adminId, action, entityType: 'bookcase', entityId: newData.bookcaseId, previousData, newData, reason: null };
}

test('create writes exact metadata and audit evidence, permits duplicate names, and exposes empty public hierarchies', async () => {
  const { adminId, token } = await actor();
  const stream = await openEventStream(origin);
  try {
    await assertEventHandshake(stream);
    const first = assertMetadata(await post(token, metadata), 201, metadata);
    const second = assertMetadata(await post(token, { name: metadata.name }), 201, { name: metadata.name, location: null });
    assert.notEqual(first.bookcaseId, second.bookcaseId);
    const publicPage = await request(collection);
    assert.equal(publicPage.status, 200);
    assert.equal(publicPage.body.items.length, 2);
    for (const bookcase of [first, second]) {
      const { bookcaseId, name } = bookcase;
      assert.deepEqual(await prisma.bookcase.findUnique({ where: { bookcaseId } }), bookcase);
      assert.deepEqual(await auditRows(bookcaseId), [audit(adminId, 'bookcase.create', null, bookcase)]);
      const published = { bookcaseId, name, shelves: [] };
      assert.deepEqual(publicPage.body.items.find((item) => item.bookcaseId === bookcaseId), published);
      const detail = await request(`${collection}/${bookcaseId}`);
      assert.equal(detail.status, 200);
      assert.deepEqual(detail.body, published);
    }
    const [{ sqlNulls }] = await prisma.$queryRaw`SELECT count(*)::int AS "sqlNulls" FROM audit_logs WHERE previous_data IS NULL`;
    assert.equal(sqlNulls, 2);
    const rows = await countApplicationRows(guard);
    assert.ok(Object.entries(rows).every(([table, count]) =>
      ['admins', 'admin_sessions', 'audit_logs', 'bookcases'].includes(table) || count === 0));
    const marker = { borrowingId: randomUUID(), copyId: randomUUID(), weightEventId: randomUUID() };
    publishBorrowingPending(marker);
    assert.deepEqual(await readPendingEvent(stream), marker);
  } finally {
    stream.close();
  }
});

async function seedHierarchy(bookcaseId, adminId) {
  const { shelfId } = await prisma.shelf.create({ data: { bookcaseId, shelfNumber: 3 } });
  const measuredAt = new Date('2026-12-10T12:00:00Z');
  const { sectionId } = await prisma.section.create({ data: {
    shelfId, position: 1, side: 'left', currentWeightGrams: 650, weightMeasuredAt: measuredAt,
  } });
  await prisma.section.create({ data: { shelfId, position: 2, side: 'right' } });
  const sensorId = 'bookcase-fixture-scale';
  await prisma.device.create({ data: { deviceId, sectionId, type: 'weight_sensor', hardwareAddress: sensorId, sensorId } });
  const { deviceId: ledId } = await prisma.device.create({ data: {
    sectionId, type: 'led', hardwareAddress: 'bookcase-fixture-led',
  } });
  await prisma.deviceCommand.create({ data: { deviceId: ledId, sectionId, type: 'set_led',
    payload: { state: 'on', durationMs: 10000 }, issuedAt: measuredAt, expiresAt: new Date(measuredAt.getTime() + 30000) } });
  const { readingId } = await prisma.weightReading.create({ data: {
    deviceId, sectionId, sensorId, sequence: 1n, deviceMessageId: 'bookcase-fixture-measurement',
    weightGrams: 650, stable: true, measuredAt, receivedAt: measuredAt, processingStatus: 'processed',
  } });
  await prisma.section.update({ where: { sectionId }, data: {
    baselineReadingId: readingId, baselineWeightGrams: 650, baselineVerifiedAt: measuredAt, requiresReconciliation: false,
  } });
  const { weightEventId } = await prisma.weightEvent.create({ data: {
    sectionId, readingId, direction: 'removal', resolutionStatus: 'resolved', previousWeightGrams: 1000,
    currentWeightGrams: 650, deltaWeightGrams: -350, detectedAt: measuredAt, resolvedAt: measuredAt, candidateCombinations: [],
  } });
  const { bookId } = await prisma.book.create({ data: { title: 'Fixture metadata', author: 'Fixture author' } });
  const { copyId } = await prisma.bookCopy.create({ data: {
    bookId, sectionId, registeredWeight: 350, status: 'awaiting_borrower_name',
  } });
  await prisma.borrowing.create({ data: { copyId, removalEventId: weightEventId, removedAt: measuredAt } });
  await prisma.registrationSession.create({ data: { adminId, sectionId, bookId } });
}

test('update and no-op preserve the public hierarchy, inventory, telemetry, borrowing, and registrations', async () => {
  const { adminId, token } = await actor();
  const row = await prisma.bookcase.create({ data: metadata });
  const { bookcaseId } = row;
  await seedHierarchy(bookcaseId, adminId);
  const { status } = await request(`/api/v1/devices/${deviceId}/heartbeat`, {
    method: 'POST', token: hardwareToken, data: { deviceId, status: 'online', reportedAt: new Date().toISOString() },
  });
  assert.equal(status, 200);
  const before = await snapshotApplicationRows(guard);
  const original = await request(`${collection}/${bookcaseId}`);
  assert.equal(original.status, 200);
  const name = 'Bokhylla  É 📚';
  const renamed = assertMetadata(await patch(bookcaseId, token, { name: ` ${name} ` }), 200, { name, location: metadata.location });
  const cleared = assertMetadata(await patch(bookcaseId, token, { location: null }), 200, { name, location: null });
  assertMetadata(await patch(bookcaseId, token, { name, location: null }), 200, { name, location: null });
  const rows = await auditRows(bookcaseId);
  assert.equal(rows.length, 2);
  assert.deepEqual(rows.find((entry) => entry.newData.location !== null), audit(adminId, 'bookcase.update', row, renamed));
  assert.deepEqual(rows.find((entry) => entry.newData.location === null), audit(adminId, 'bookcase.update', renamed, cleared));
  const after = await snapshotApplicationRows(guard);
  for (const table of Object.keys(before)) {
    if (!['bookcases', 'audit_logs'].includes(table)) assert.deepEqual(after[table], before[table], table);
  }
  const detail = await request(`${collection}/${bookcaseId}`);
  assert.equal(detail.status, 200);
  assert.deepEqual(detail.body, { ...original.body, name });
  assert.deepEqual((await request(collection)).body, { items: [detail.body], nextCursor: null });
});

test('validates input and body limits, and rejects unauthenticated, expired, revoked and controller requests', async () => {
  const { token } = await actor();
  const expired = await actor('expired');
  const revoked = await actor('revoked');
  const boundary = { name: '📚'.repeat(120), location: 'Å'.repeat(240) };
  const { bookcaseId } = assertMetadata(await post(token, boundary), 201, boundary);
  for (const denied of [null, expired.token, revoked.token, hardwareToken]) {
    assertError(await post(denied, metadata), 401, 'ADMIN_AUTH_REQUIRED');
    assertError(await patch(bookcaseId, denied, { name: 'Unauthorized' }), 401, 'ADMIN_AUTH_REQUIRED');
  }
  for (const data of [
    {}, [], { location: 'Missing name' }, { name: null }, { name: ' ' }, { name: '📚'.repeat(121) },
    { ...metadata, location: 'Å'.repeat(241) }, { ...metadata, location: ' ' }, { ...metadata, location: 42 },
    { name: '\ud800' }, { name: 'x\u202ey' }, { ...metadata, location: 'x\ty' },
    ...['bookcaseId', 'shelves', 'sections', 'devices', 'weight', 'adminId', 'reason', 'previousData'].map(
      (field) => ({ ...metadata, [field]: 'unsupported' })),
  ]) assertError(await post(token, data), 400, 'VALIDATION_ERROR');
  assertError(await post(token, undefined, { raw: '{"name":' }), 400, 'VALIDATION_ERROR');
  assertError(await post(token, undefined, { raw: Buffer.from([0x22, 0xc3, 0x22]) }), 400, 'VALIDATION_ERROR');
  assertError(await post(token, metadata, { headers: { 'Content-Type': 'text/plain' } }), 400, 'VALIDATION_ERROR');
  assertError(await post(token, metadata, { headers: { 'Content-Encoding': 'gzip' } }), 400, 'VALIDATION_ERROR');
  const json = JSON.stringify(metadata);
  assertMetadata(await post(token, undefined, { raw: json.padEnd(8192) }), 201, metadata);
  assertError(await post(token, undefined, { raw: json.padEnd(8193) }), 413, 'PAYLOAD_TOO_LARGE');
  assertError(await request(collection + '?x=1', { method: 'POST', token, data: metadata }), 400, 'VALIDATION_ERROR');
  for (const id of ['invalid', '%ZZ']) assertError(await patch(id, token, { location: null }), 400, 'VALIDATION_ERROR');
  assertError(await patch(bookcaseId, token, {}), 400, 'VALIDATION_ERROR');
  assertError(await patch(randomUUID(), token, { location: null }), 404, 'BOOKCASE_NOT_FOUND');
  assert.equal(await prisma.bookcase.count(), 2);
  assert.equal(await prisma.auditLog.count(), 2);
});

test('audit failure rolls back create and update and a blocked row returns sanitized 503', async () => {
  const { token } = await actor();
  const row = await prisma.bookcase.create({ data: metadata });
  await prisma.$executeRaw`ALTER TABLE audit_logs ADD CONSTRAINT bookcase_fixture_reject CHECK (entity_type <> 'bookcase')`;
  try {
    for (const result of [await post(token, metadata), await patch(row.bookcaseId, token, { name: 'Rollback' })]) {
      assertError(result, 500, 'INTERNAL_ERROR');
      assert.equal(result.body.error.message, 'An unexpected error occurred.');
    }
  } finally {
    await prisma.$executeRaw`ALTER TABLE audit_logs DROP CONSTRAINT bookcase_fixture_reject`;
  }
  const blocker = await connectClient(testUrlString);
  try {
    await blocker.query('BEGIN');
    await blocker.query('SELECT bookcase_id FROM bookcases WHERE bookcase_id = $1 FOR NO KEY UPDATE', [row.bookcaseId]);
    assertError(await patch(row.bookcaseId, token, { name: 'Blocked' }), 503, 'SERVICE_UNAVAILABLE');
  } finally {
    await blocker.end();
  }
  assert.deepEqual(await prisma.bookcase.findMany(), [row]);
  assert.equal(await prisma.auditLog.count(), 0);
});

test('concurrent partial PATCH requests preserve both fields and create chained audit snapshots', async () => {
  const first = await actor();
  const second = await actor();
  const row = await prisma.bookcase.create({ data: metadata });
  const { bookcaseId } = row;
  const blocker = await connectClient(testUrlString);
  let pending = [];
  try {
    await blocker.query('BEGIN');
    await blocker.query('SELECT bookcase_id FROM bookcases WHERE bookcase_id = $1 FOR NO KEY UPDATE', [bookcaseId]);
    pending = [patch(bookcaseId, first.token, { name: 'Concurrent name' }),
      patch(bookcaseId, second.token, { location: 'Concurrent location' })];
    let waiters = 0;
    for (let attempt = 0; attempt < 75 && waiters !== 2; attempt += 1) {
      const { rows } = await guard.query(`
        SELECT count(*)::int AS count FROM pg_stat_activity
        WHERE datname = current_database() AND wait_event_type = 'Lock'
          AND query LIKE '%SELECT bookcase_id FROM bookcases WHERE bookcase_id = %FOR NO KEY UPDATE%'
      `);
      waiters = rows[0].count;
      if (waiters !== 2) await delay(10);
    }
    assert.equal(waiters, 2);
    await blocker.query('COMMIT');
  } finally {
    await blocker.end();
    await Promise.allSettled(pending);
  }
  const responses = await Promise.all(pending);
  assert.deepEqual(responses.map(({ status }) => status), [200, 200]);
  const final = { bookcaseId, name: 'Concurrent name', location: 'Concurrent location' };
  const rows = await auditRows(bookcaseId);
  assert.equal(rows.length, 2);
  const initial = rows.find((entry) => entry.previousData.name === row.name && entry.previousData.location === row.location);
  assert.ok(initial);
  const initialIndex = initial.adminId === first.adminId ? 0 : 1;
  assert.deepEqual(initial, audit([first, second][initialIndex].adminId, 'bookcase.update', row, responses[initialIndex].body));
  assert.deepEqual(rows.find((entry) => entry !== initial), audit(
    [second, first][initialIndex].adminId, 'bookcase.update', initial.newData, final,
  ));
  assert.deepEqual(responses[1 - initialIndex].body, final);
  assert.deepEqual(await prisma.bookcase.findUnique({ where: { bookcaseId } }), final);
});
