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
const bookcases = '/api/v1/bookcases';
const layout = [{ position: 1, side: 'left' }, { position: 2, side: 'right' }];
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

const post = (id, token, data, options) => request(`${bookcases}/${id}/shelves`, { method: 'POST', token, data, ...options });
const patch = (id, token, data, options) => request(`/api/v1/shelves/${id}`, { method: 'PATCH', token, data, ...options });

function assertError(result, status, code) {
  assert.equal(result.status, status);
  assert.equal(result.headers.get('cache-control'), 'no-store');
  assert.deepEqual(Object.keys(result.body), ['error']);
  assert.deepEqual(Object.keys(result.body.error).sort(), ['code', 'message', 'requestId']);
  assert.match(result.body.error.requestId, /^[0-9a-f-]{36}$/);
  assert.equal(result.body.error.code, code);
  if (status === 401) assert.equal(result.headers.get('www-authenticate'), 'Bearer');
}

function assertShelf(result, status, bookcaseId, shelfNumber) {
  assert.equal(result.status, status);
  assert.equal(result.headers.get('cache-control'), 'no-store');
  const { shelfId, sections } = result.body;
  assert.match(shelfId, /^[0-9a-f-]{36}$/);
  assert.equal(sections.length, 2);
  assert.notEqual(sections[0].sectionId, sections[1].sectionId);
  for (const section of sections) assert.match(section.sectionId, /^[0-9a-f-]{36}$/);
  assert.deepEqual(result.body, { shelfId, bookcaseId, shelfNumber,
    sections: layout.map((slot, index) => ({ ...slot, sectionId: sections[index].sectionId })),
  });
  return result.body;
}

const createBookcase = () => prisma.bookcase.create({ data: { name: 'Shelf fixture bookcase' } });

function audits() {
  return prisma.auditLog.findMany({ select: {
    adminId: true, action: true, entityType: true, entityId: true, previousData: true, newData: true, reason: true,
  } });
}

function audit(adminId, action, entityId, previousData, newData) {
  return { adminId, action, entityType: action.split('.')[0], entityId, previousData, newData, reason: null };
}

test('creates exactly two unverified sections, audits all three inserts, and preserves public GET and SSE shapes', async () => {
  const { adminId, token } = await actor();
  const { bookcaseId } = await createBookcase();
  const stream = await openEventStream(origin);
  try {
    await assertEventHandshake(stream);
    const { sections, ...shelf } = assertShelf(await post(bookcaseId, token, { shelfNumber: 1 }), 201, bookcaseId, 1);
    assert.deepEqual(await prisma.shelf.findMany(), [shelf]);
    const persisted = await prisma.section.findMany({ orderBy: { position: 'asc' } });
    assert.deepEqual(persisted, sections.map((section) => ({ ...section, shelfId: shelf.shelfId,
      currentWeightGrams: null, weightMeasuredAt: null, baselineWeightGrams: null, baselineVerifiedAt: null,
      baselineReadingId: null, maxWeightGrams: null, weightEvidenceAfter: null, requiresReconciliation: true,
    })));
    const rows = await audits();
    assert.equal(rows.length, 3);
    assert.deepEqual(rows.find((entry) => entry.entityType === 'shelf'), audit(adminId, 'shelf.create', shelf.shelfId, null, shelf));
    for (const section of sections) {
      const { sectionId } = section;
      assert.deepEqual(rows.find((entry) => entry.entityId === sectionId), audit(adminId, 'section.create', sectionId, null,
        { ...section, shelfId: shelf.shelfId, requiresReconciliation: true }));
      const detail = await request(`/api/v1/sections/${sectionId}`);
      assert.equal(detail.status, 200);
      assert.deepEqual(detail.body.devices, { weightSensor: null, led: null });
      assert.deepEqual(detail.body.copies, []);
      assert.equal(detail.body.currentWeightGrams, null);
      assert.equal(detail.body.weightMeasuredAt, null);
    }
    const publicCase = await request(`${bookcases}/${bookcaseId}`);
    assert.equal(publicCase.status, 200);
    assert.deepEqual(publicCase.body.shelves, [{ shelfId: shelf.shelfId, shelfNumber: 1,
      sections: sections.map((section) => ({ ...section, copies: [], currentWeightGrams: null, weightMeasuredAt: null })),
    }]);
    const counts = await countApplicationRows(guard);
    assert.ok(Object.entries(counts).every(([table, count]) =>
      ['admins', 'admin_sessions', 'audit_logs', 'bookcases', 'shelves', 'sections'].includes(table) || count === 0));
    const [{ sqlNulls }] = await prisma.$queryRaw`SELECT count(*)::int AS "sqlNulls" FROM audit_logs WHERE previous_data IS NULL`;
    assert.equal(sqlNulls, 3);
    const marker = { borrowingId: randomUUID(), copyId: randomUUID(), weightEventId: randomUUID() };
    publishBorrowingPending(marker);
    assert.deepEqual(await readPendingEvent(stream), marker);
  } finally {
    stream.close();
  }
});

test('validates input and authentication, keeps incomplete shelf reads, and rejects incomplete shelf writes', async () => {
  const { token } = await actor();
  const expired = await actor('expired');
  const revoked = await actor('revoked');
  const { bookcaseId } = await createBookcase();
  const { shelfId } = await prisma.shelf.create({ data: { bookcaseId, shelfNumber: 1 } });
  await prisma.section.create({ data: { shelfId, ...layout[0] } });
  for (const denied of [null, expired.token, revoked.token, hardwareToken]) {
    assertError(await post(bookcaseId, denied, { shelfNumber: 2 }), 401, 'ADMIN_AUTH_REQUIRED');
    assertError(await patch(shelfId, denied, { shelfNumber: 2 }), 401, 'ADMIN_AUTH_REQUIRED');
  }
  for (const data of [{}, [], { shelfNumber: '2' }, { shelfNumber: 1.5 }, { shelfNumber: null }, { shelfNumber: true },
    { shelfNumber: 0 }, { shelfNumber: -1 }, { shelfNumber: 2147483648 },
    ...['shelfId', 'bookcaseId', 'sections', 'devices', 'position', 'weight', 'adminId', 'reason'].map(
      (field) => ({ shelfNumber: 2, [field]: 'unsupported' })),
  ]) assertError(await post(bookcaseId, token, data), 400, 'VALIDATION_ERROR');
  for (const raw of ['{"shelfNumber":', '{"shelfNumber":1.00000000000000001}', '{"shelfNumber":1e0}']) {
    assertError(await post(bookcaseId, token, undefined, { raw }), 400, 'VALIDATION_ERROR');
  }
  assertError(await post(bookcaseId, token, { shelfNumber: 2 }, { headers: { 'Content-Encoding': 'gzip' } }), 400, 'VALIDATION_ERROR');
  assertError(await post(bookcaseId, token, undefined, { raw: '{"shelfNumber":2}'.padEnd(8193) }), 413, 'PAYLOAD_TOO_LARGE');
  assertError(await request(`/api/v1/shelves/${shelfId}?debug=1`, { method: 'PATCH', token, data: { shelfNumber: 2 } }),
    400, 'VALIDATION_ERROR');
  assertError(await post('%ZZ', token, { shelfNumber: 2 }), 400, 'VALIDATION_ERROR');
  assertError(await patch('invalid', token, { shelfNumber: 2 }), 400, 'VALIDATION_ERROR');
  assertError(await post(randomUUID(), token, { shelfNumber: 2 }), 404, 'BOOKCASE_NOT_FOUND');
  assertError(await patch(randomUUID(), token, { shelfNumber: 2 }), 404, 'SHELF_NOT_FOUND');
  assertError(await patch(shelfId, token, { shelfNumber: 1 }), 409, 'SHELF_STRUCTURE_INVALID');
  assertError(await patch(shelfId, token, { shelfNumber: 2 }), 409, 'SHELF_STRUCTURE_INVALID');
  const publicCase = await request(`${bookcases}/${bookcaseId}`);
  assert.equal(publicCase.status, 200);
  assert.equal(publicCase.body.shelves[0].sections.length, 1);
  assert.equal(await prisma.auditLog.count(), 0);
  assertShelf(await post(bookcaseId, token, undefined, { raw: '{"shelfNumber":2147483647}'.padEnd(8192) }),
    201, bookcaseId, 2147483647);
});

async function seedSection(sectionId, adminId) {
  const at = new Date('2026-12-10T12:00:00Z');
  const sensorId = 'shelf-fixture-scale';
  await prisma.device.create({ data: { deviceId, sectionId, type: 'weight_sensor', hardwareAddress: sensorId, sensorId } });
  const { deviceId: ledId } = await prisma.device.create({ data: {
    sectionId, type: 'led', hardwareAddress: 'shelf-fixture-led',
  } });
  await prisma.deviceCommand.create({ data: { deviceId: ledId, sectionId, type: 'set_led',
    payload: { state: 'on', durationMs: 10000 }, issuedAt: at, expiresAt: new Date(at.getTime() + 30000) } });
  const { readingId } = await prisma.weightReading.create({ data: {
    deviceId, sectionId, sensorId, sequence: 1n, deviceMessageId: 'shelf-fixture-measurement',
    weightGrams: 650, stable: true, measuredAt: at, receivedAt: at, processingStatus: 'processed',
  } });
  await prisma.section.update({ where: { sectionId }, data: {
    currentWeightGrams: 650, weightMeasuredAt: at, baselineReadingId: readingId, baselineWeightGrams: 650,
    baselineVerifiedAt: at, requiresReconciliation: false,
  } });
  const { weightEventId } = await prisma.weightEvent.create({ data: {
    sectionId, readingId, direction: 'removal', resolutionStatus: 'resolved', previousWeightGrams: 1000,
    currentWeightGrams: 650, deltaWeightGrams: -350, detectedAt: at, resolvedAt: at, candidateCombinations: [],
  } });
  const { bookId } = await prisma.book.create({ data: { title: 'Shelf fixture book', author: 'Fixture author' } });
  const { copyId } = await prisma.bookCopy.create({ data: {
    bookId, sectionId, registeredWeight: 350, status: 'awaiting_borrower_name',
  } });
  await prisma.borrowing.create({ data: { copyId, removalEventId: weightEventId, removedAt: at } });
  await prisma.registrationSession.create({ data: { adminId, sectionId, bookId } });
  const heartbeat = await request(`/api/v1/devices/${deviceId}/heartbeat`, {
    method: 'POST', token: hardwareToken, data: { deviceId, status: 'online', reportedAt: new Date().toISOString() },
  });
  assert.equal(heartbeat.status, 200);
}

test('renumbers a populated shelf without replacing sections or changing dependent records, and audits actual changes only', async () => {
  const { adminId, token } = await actor();
  const { bookcaseId } = await createBookcase();
  const { sections, ...initial } = assertShelf(await post(bookcaseId, token, { shelfNumber: 1 }), 201, bookcaseId, 1);
  await seedSection(sections[0].sectionId, adminId);
  const before = await snapshotApplicationRows(guard);
  const updated = { ...initial, shelfNumber: 7 };
  for (const _ of [0, 1]) {
    const response = await patch(initial.shelfId, token, { shelfNumber: 7 });
    assertShelf(response, 200, bookcaseId, 7);
    assert.deepEqual(response.body, { ...updated, sections });
  }
  const after = await snapshotApplicationRows(guard);
  for (const table of Object.keys(before)) {
    if (!['shelves', 'audit_logs'].includes(table)) assert.deepEqual(after[table], before[table], table);
  }
  assert.deepEqual((await audits()).filter((row) => row.action === 'shelf.update'),
    [audit(adminId, 'shelf.update', initial.shelfId, initial, updated)]);
  assert.equal(await prisma.auditLog.count(), 4);
  const detail = await request(`/api/v1/sections/${sections[0].sectionId}`);
  assert.equal(detail.status, 200);
  assert.deepEqual(detail.body.shelf, { shelfId: initial.shelfId, shelfNumber: 7 });
});

test('uniqueness is scoped to the parent and competing create and renumber requests serialize on that parent', async () => {
  const first = await actor();
  const second = await actor();
  const { bookcaseId } = await createBookcase();
  const other = await createBookcase();
  const source = assertShelf(await post(bookcaseId, first.token, { shelfNumber: 1 }), 201, bookcaseId, 1);
  assertShelf(await post(other.bookcaseId, first.token, { shelfNumber: 1 }), 201, other.bookcaseId, 1);
  assertError(await post(bookcaseId, second.token, { shelfNumber: 1 }), 409, 'SHELF_NUMBER_CONFLICT');
  const blocker = await connectClient(testUrlString);
  let pending = [];
  try {
    await blocker.query('BEGIN');
    await blocker.query('SELECT bookcase_id FROM bookcases WHERE bookcase_id = $1 FOR NO KEY UPDATE', [bookcaseId]);
    pending = [post(bookcaseId, first.token, { shelfNumber: 2 }), patch(source.shelfId, second.token, { shelfNumber: 2 })];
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
  const [created, changed] = await Promise.all(pending);
  if (created.status === 201) assertError(changed, 409, 'SHELF_NUMBER_CONFLICT');
  else {
    assertError(created, 409, 'SHELF_NUMBER_CONFLICT');
    assertShelf(changed, 200, bookcaseId, 2);
    assert.deepEqual(changed.body.sections, source.sections);
  }
  assert.equal(await prisma.shelf.count({ where: { bookcaseId, shelfNumber: 2 } }), 1);
  assert.equal(await prisma.auditLog.count(), created.status === 201 ? 9 : 7);
  const spare = assertShelf(await post(bookcaseId, first.token, { shelfNumber: 3 }), 201, bookcaseId, 3);
  assertError(await patch(spare.shelfId, second.token, { shelfNumber: 2 }), 409, 'SHELF_NUMBER_CONFLICT');
});

test('section or audit failure rolls back the full hierarchy, and lock timeout is sanitized', async () => {
  const { token } = await actor();
  const { bookcaseId } = await createBookcase();
  // The second section violates a test-only uniqueness constraint unrelated to shelf numbers.
  await prisma.$executeRaw`ALTER TABLE sections ADD CONSTRAINT shelf_fixture_one_section UNIQUE (shelf_id)`;
  try {
    assertError(await post(bookcaseId, token, { shelfNumber: 1 }), 500, 'INTERNAL_ERROR');
  } finally {
    await prisma.$executeRaw`ALTER TABLE sections DROP CONSTRAINT shelf_fixture_one_section`;
  }
  await prisma.$executeRaw`ALTER TABLE audit_logs ADD CONSTRAINT shelf_fixture_audit_failure
    CHECK (action <> 'section.create' OR new_data->>'position' <> '2')`;
  try {
    assertError(await post(bookcaseId, token, { shelfNumber: 1 }), 500, 'INTERNAL_ERROR');
  } finally {
    await prisma.$executeRaw`ALTER TABLE audit_logs DROP CONSTRAINT shelf_fixture_audit_failure`;
  }
  const blocker = await connectClient(testUrlString);
  try {
    await blocker.query('BEGIN');
    await blocker.query('SELECT bookcase_id FROM bookcases WHERE bookcase_id = $1 FOR NO KEY UPDATE', [bookcaseId]);
    assertError(await post(bookcaseId, token, { shelfNumber: 1 }), 503, 'SERVICE_UNAVAILABLE');
  } finally {
    await blocker.end();
  }
  assert.equal(await prisma.shelf.count(), 0);
  assert.equal(await prisma.section.count(), 0);
  assert.equal(await prisma.auditLog.count(), 0);
});
