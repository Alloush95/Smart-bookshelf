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
const shelves = '/api/v1/shelves';
const layout = [{ position: 1, side: 'left' }, { position: 2, side: 'right' }];
const at = new Date('2026-12-10T12:00:00Z');
let http;
let origin;

before(async () => {
  http = app.listen(0, '127.0.0.1');
  await once(http, 'listening');
  origin = `http://127.0.0.1:${http.address().port}`;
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
    if (http?.listening) await new Promise((resolve) => http.close(resolve));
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
  const { sessionId } = await prisma.adminSession.create({ data: {
    adminId, tokenHash: digestAdminToken(token), issuedAt: new Date(now.getTime() - 3_600_001),
    expiresAt: new Date(now.getTime() + (status === 'expired' ? -1 : 60_000)),
    revokedAt: status === 'revoked' ? now : null,
  }, select: { sessionId: true } });
  return { adminId, sessionId, token };
}

async function request(path, { method = 'GET', token, data, raw } = {}) {
  const response = await fetch(origin + path, { method, signal: AbortSignal.timeout(10_000), headers: {
    ...(data !== undefined || raw !== undefined ? { 'Content-Type': 'application/json' } : {}),
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
  }, body: raw ?? (data === undefined ? undefined : JSON.stringify(data)) });
  const text = await response.text();
  return { status: response.status, headers: response.headers, text, body: text ? JSON.parse(text) : null };
}

const remove = (path, token, options) => request(path, { method: 'DELETE', token, ...options });
const createShelf = (bookcaseId, token, shelfNumber) => request(`${bookcases}/${bookcaseId}/shelves`,
  { method: 'POST', token, data: { shelfNumber } });
const createBookcase = () => prisma.bookcase.create({ data: { name: 'Deletion fixture' } });
const shelfFixture = (bookcaseId, shelfNumber, sections = layout) => prisma.shelf.create({
  data: { bookcaseId, shelfNumber, sections: { create: sections } }, include: { sections: { orderBy: { position: 'asc' } } },
});

function assertError(result, status, code) {
  assert.equal(result.status, status);
  assert.equal(result.headers.get('cache-control'), 'no-store');
  assert.deepEqual(Object.keys(result.body), ['error']);
  assert.deepEqual(Object.keys(result.body.error).sort(), ['code', 'message', 'requestId']);
  assert.match(result.body.error.requestId, /^[0-9a-f-]{36}$/);
  assert.equal(result.body.error.code, code);
  if (status === 401) assert.equal(result.headers.get('www-authenticate'), 'Bearer');
}

function assertDeleted(result) {
  assert.equal(result.status, 204);
  assert.equal(result.text, '');
  assert.equal(result.headers.get('content-type'), null);
  assert.equal(result.headers.get('cache-control'), 'no-store');
}

async function blocker() {
  const client = await connectClient(testUrlString);
  await client.query('BEGIN');
  return client;
}

async function awaitWaiters(pattern, expected = 1) {
  let count;
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const result = await guard.query(`
      SELECT count(*)::int AS count FROM pg_stat_activity
      WHERE datname = current_database() AND wait_event_type = 'Lock' AND query LIKE $1
    `, [pattern]);
    count = result.rows[0].count;
    if (count === expected) return;
    await delay(10);
  }
  assert.equal(count, expected);
}

test('deletes only an eligible shelf and then its empty bookcase, preserving history, REST, and SSE', async () => {
  const { adminId, token } = await actor();
  const createdCase = await request(bookcases, { method: 'POST', token, data: { name: 'Audit fixture' } });
  assert.equal(createdCase.status, 201);
  const { bookcaseId } = createdCase.body;
  const created = await createShelf(bookcaseId, token, 1);
  assert.equal(created.status, 201);
  const { shelfId, sections } = created.body;
  assert.equal((await request(`${shelves}/${shelfId}`, {
    method: 'PATCH', token, data: { shelfNumber: 2 },
  })).status, 200);
  const other = await createBookcase();
  const unrelatedShelf = await shelfFixture(other.bookcaseId, 9);
  const { sectionId } = unrelatedShelf.sections[0];
  const { bookId } = await prisma.book.create({ data: { title: 'Unrelated fixture', author: 'Fixture author' } });
  const { copyId } = await prisma.bookCopy.create({ data: {
    sectionId, bookId, registeredWeight: 350, status: 'awaiting_borrower_name',
  } });
  await prisma.device.create({ data: {
    deviceId, sectionId, type: 'weight_sensor', hardwareAddress: 'unrelated-fixture-scale', sensorId: 'fixture-scale',
  } });
  const { readingId } = await prisma.weightReading.create({ data: {
    sectionId, deviceId, sensorId: 'fixture-scale', sequence: 1n, deviceMessageId: 'unrelated-fixture-reading',
    weightGrams: 650, stable: true, measuredAt: at, receivedAt: at, processingStatus: 'processed',
  } });
  await prisma.section.update({ where: { sectionId }, data: {
    currentWeightGrams: 650, weightMeasuredAt: at, baselineWeightGrams: 650,
    baselineReadingId: readingId, baselineVerifiedAt: at, requiresReconciliation: false,
  } });
  const { weightEventId } = await prisma.weightEvent.create({ data: {
    sectionId, readingId, direction: 'removal', resolutionStatus: 'resolved', previousWeightGrams: 1000,
    currentWeightGrams: 650, deltaWeightGrams: -350, detectedAt: at, resolvedAt: at, candidateCombinations: [],
  } });
  await prisma.borrowing.create({ data: { copyId, removalEventId: weightEventId, removedAt: at } });
  await prisma.registrationSession.create({ data: { sectionId, adminId, bookId } });
  const unrelated = await request(`${bookcases}/${other.bookcaseId}`);
  const before = await snapshotApplicationRows(guard);
  const history = await prisma.auditLog.findMany();
  const stream = await openEventStream(origin);
  try {
    await assertEventHandshake(stream);
    assertError(await remove(`${bookcases}/${bookcaseId}`, token), 409, 'BOOKCASE_NOT_EMPTY');
    assertDeleted(await remove(`${shelves}/${shelfId}`, token));
    assertError(await remove(`${shelves}/${shelfId}`, token), 404, 'SHELF_NOT_FOUND');
    assert.deepEqual((await request(`${bookcases}/${bookcaseId}`)).body,
      { bookcaseId, name: createdCase.body.name, shelves: [] });
    for (const section of sections) assert.equal((await request(`/api/v1/sections/${section.sectionId}`)).status, 404);
    assertDeleted(await remove(`${bookcases}/${bookcaseId}`, token));
    assertError(await remove(`${bookcases}/${bookcaseId}`, token), 404, 'BOOKCASE_NOT_FOUND');
    assert.equal((await request(`${bookcases}/${bookcaseId}`)).status, 404);
    assert.deepEqual((await request(`${bookcases}/${other.bookcaseId}`)).body, unrelated.body);
    const after = await snapshotApplicationRows(guard);
    for (const table of Object.keys(before)) {
      if (!['bookcases', 'shelves', 'sections', 'audit_logs'].includes(table)) assert.deepEqual(after[table], before[table], table);
    }
    assert.deepEqual(after.sections, before.sections.filter((record) => JSON.parse(record).shelf_id === unrelatedShelf.shelfId));
    for (const row of history) assert.deepEqual(await prisma.auditLog.findUnique({ where: { auditId: row.auditId } }), row);

    const deletions = await prisma.$queryRaw`
      SELECT admin_id AS "adminId", action, entity_id AS "entityId", previous_data AS "previousData",
             new_data IS NULL AS "sqlNull", reason
      FROM audit_logs WHERE action IN ('bookcase.delete', 'shelf.delete', 'section.delete')
    `;
    const expected = [
      ['bookcase.delete', bookcaseId, createdCase.body],
      ['shelf.delete', shelfId, { shelfId, bookcaseId, shelfNumber: 2 }],
      ...sections.map((section) => ['section.delete', section.sectionId, { ...section, shelfId, requiresReconciliation: true }]),
    ];
    assert.equal(deletions.length, expected.length);
    for (const [action, entityId, previousData] of expected) {
      assert.deepEqual(deletions.find((row) => row.entityId === entityId),
        { adminId, action, entityId, previousData, sqlNull: true, reason: null });
    }
    const marker = { borrowingId: randomUUID(), copyId: randomUUID(), weightEventId: randomUUID() };
    publishBorrowingPending(marker);
    assert.deepEqual(await readPendingEvent(stream), marker);
  } finally {
    stream.close();
  }
});

test('authenticates before rejecting bodies and validates identifiers, queries and missing targets', async () => {
  const active = await actor();
  const expired = await actor('expired');
  const revoked = await actor('revoked');
  const { bookcaseId } = await createBookcase();
  const shelf = await shelfFixture(bookcaseId, 1);
  for (const path of [`${bookcases}/${bookcaseId}`, `${shelves}/${shelf.shelfId}`]) {
    for (const token of [null, expired.token, revoked.token, hardwareToken]) {
      assertError(await remove(path, token, { raw: '{x'.repeat(60_000) }), 401, 'ADMIN_AUTH_REQUIRED');
    }
    assertError(await remove(path, active.token, { raw: '{x'.repeat(60_000) }), 400, 'VALIDATION_ERROR');
    assertError(await remove(path + '?x=1', active.token), 400, 'VALIDATION_ERROR');
  }
  assertError(await remove(`${bookcases}/%ZZ`, active.token), 400, 'VALIDATION_ERROR');
  assertError(await remove(`${shelves}/invalid`, active.token), 400, 'VALIDATION_ERROR');
  assertError(await remove(`${bookcases}/${randomUUID()}`, active.token), 404, 'BOOKCASE_NOT_FOUND');
  assertError(await remove(`${shelves}/${randomUUID()}`, active.token), 404, 'SHELF_NOT_FOUND');
  assert.equal(await prisma.auditLog.count(), 0);
});

test('all section dependency types block deletion without touching any inventory or historical rows', async () => {
  const { adminId, token } = await actor();
  const { bookcaseId } = await createBookcase();
  const { bookId } = await prisma.book.create({ data: { title: 'Archived fixture', author: 'Fixture author' } });
  const support = await shelfFixture(bookcaseId, 1);
  const supportId = support.sections[0].sectionId;
  await prisma.device.create({ data: {
    deviceId, sectionId: supportId, type: 'weight_sensor', hardwareAddress: 'deletion-weight-fixture', sensorId: 'fixture-scale',
  } });
  const { deviceId: ledId } = await prisma.device.create({ data: { sectionId: supportId, type: 'led', hardwareAddress: 'deletion-led-fixture' } });
  assert.equal((await request(`/api/v1/devices/${deviceId}/heartbeat`, {
    method: 'POST', token: hardwareToken, data: { deviceId, status: 'online', reportedAt: new Date().toISOString() },
  })).status, 200);
  let sequence = 0n;
  const reading = (sectionId) => prisma.weightReading.create({ data: {
    deviceId, sectionId, sensorId: 'fixture-scale', sequence: ++sequence, deviceMessageId: String(sequence),
    weightGrams: 650, stable: true, measuredAt: at, receivedAt: at, processingStatus: 'processed',
  } });
  const supportReading = await reading(supportId);
  // Cross-section references in selected fixtures isolate each direct FK guard.
  const dependencies = [
    (sectionId) => prisma.bookCopy.create({ data: { sectionId, bookId, registeredWeight: 350, status: 'archived', archivedAt: at } }),
    (sectionId) => prisma.bookCopy.create({ data: { sectionId, bookId, registeredWeight: 350, status: 'borrowed' } }),
    (sectionId) => prisma.device.create({ data: {
      sectionId, type: 'led', hardwareAddress: 'retired-deletion-fixture', retiredAt: at,
    } }),
    reading,
    (sectionId) => prisma.weightEvent.create({ data: {
      sectionId, readingId: supportReading.readingId, direction: 'removal', resolutionStatus: 'unmatched',
      previousWeightGrams: 1000, currentWeightGrams: 650, deltaWeightGrams: -350, detectedAt: at, candidateCombinations: [],
    } }),
    (sectionId) => prisma.registrationSession.create({ data: { sectionId, adminId, bookId } }),
    (sectionId) => prisma.deviceCommand.create({ data: {
      sectionId, deviceId: ledId, type: 'set_led', payload: { state: 'on', durationMs: 10000 },
      issuedAt: at, expiresAt: new Date(at.getTime() + 30000),
    } }),
  ];
  for (const [index, addDependency] of dependencies.entries()) {
    const shelf = await shelfFixture(bookcaseId, index + 2);
    const { sectionId } = shelf.sections[0];
    await addDependency(sectionId);
    if (index === 0) await prisma.section.update({ where: { sectionId }, data: { currentWeightGrams: 0, weightMeasuredAt: at } });
    const snapshot = await snapshotApplicationRows(guard);
    assertError(await remove(`${shelves}/${shelf.shelfId}`, token), 409, 'SHELF_NOT_EMPTY');
    assert.deepEqual(await snapshotApplicationRows(guard), snapshot);
  }
  const initialized = await shelfFixture(bookcaseId, 20);
  await prisma.section.update({ where: { sectionId: initialized.sections[0].sectionId }, data: {
    baselineWeightGrams: 650, baselineVerifiedAt: at, baselineReadingId: supportReading.readingId,
    requiresReconciliation: false,
  } });
  const snapshot = await snapshotApplicationRows(guard);
  assertError(await remove(`${shelves}/${initialized.shelfId}`, token), 409, 'SHELF_NOT_PRISTINE');
  assert.deepEqual(await snapshotApplicationRows(guard), snapshot);
});

test('eligibility rejects invalid structure before dependents and rejects recorded commissioning or use', async () => {
  const { adminId, token } = await actor();
  const { bookcaseId } = await createBookcase();
  const incomplete = await shelfFixture(bookcaseId, 1, layout.slice(0, 1));
  const measured = await shelfFixture(bookcaseId, 2);
  const used = await shelfFixture(bookcaseId, 3);
  await prisma.device.create({ data: {
    sectionId: incomplete.sections[0].sectionId, type: 'led', hardwareAddress: 'incomplete-fixture-led',
  } });
  await prisma.section.update({ where: { sectionId: measured.sections[0].sectionId },
    data: { currentWeightGrams: 0, weightMeasuredAt: at } });
  await prisma.auditLog.create({ data: {
    adminId, action: 'section.fixture_commissioned', entityType: 'section', entityId: used.sections[0].sectionId,
  } });
  const before = await snapshotApplicationRows(guard);
  assertError(await remove(`${shelves}/${incomplete.shelfId}`, token), 409, 'SHELF_STRUCTURE_INVALID');
  assertError(await remove(`${shelves}/${measured.shelfId}`, token), 409, 'SHELF_NOT_PRISTINE');
  assertError(await remove(`${shelves}/${used.shelfId}`, token), 409, 'SHELF_NOT_PRISTINE');
  assert.deepEqual(await snapshotApplicationRows(guard), before);
});

test('deletion or audit failure rolls back the full operation and lock contention is sanitized', async () => {
  const { token } = await actor();
  const { bookcaseId } = await createBookcase();
  const emptyCase = await createBookcase();
  const shelf = await shelfFixture(bookcaseId, 1);
  const before = await snapshotApplicationRows(guard);
  await prisma.$executeRaw`ALTER TABLE audit_logs ADD CONSTRAINT deletion_fixture_audit_failure
    CHECK (action NOT IN ('shelf.delete', 'bookcase.delete'))`;
  try {
    assertError(await remove(`${shelves}/${shelf.shelfId}`, token), 500, 'INTERNAL_ERROR');
    assertError(await remove(`${bookcases}/${emptyCase.bookcaseId}`, token), 500, 'INTERNAL_ERROR');
  } finally {
    await prisma.$executeRaw`ALTER TABLE audit_logs DROP CONSTRAINT deletion_fixture_audit_failure`;
  }
  // The Section deletes and their audit inserts have run when this trigger fails the Shelf delete.
  await prisma.$executeRaw`CREATE FUNCTION deletion_fixture_fail() RETURNS trigger LANGUAGE plpgsql
    AS $$ BEGIN RAISE EXCEPTION 'fixture deletion failure'; END; $$`;
  try {
    await prisma.$executeRaw`CREATE TRIGGER deletion_fixture_fail BEFORE DELETE ON shelves
      FOR EACH ROW EXECUTE FUNCTION deletion_fixture_fail()`;
    try {
      const failure = await remove(`${shelves}/${shelf.shelfId}`, token);
      assertError(failure, 500, 'INTERNAL_ERROR');
      assert.equal(failure.body.error.message, 'An unexpected error occurred.');
    } finally {
      await prisma.$executeRaw`DROP TRIGGER deletion_fixture_fail ON shelves`;
    }
  } finally {
    await prisma.$executeRaw`DROP FUNCTION deletion_fixture_fail()`;
  }
  const client = await blocker();
  try {
    await client.query('SELECT pg_advisory_xact_lock(170024, 5)');
    assertError(await remove(`${shelves}/${shelf.shelfId}`, token), 503, 'SERVICE_UNAVAILABLE');
  } finally {
    await client.end();
  }
  assert.deepEqual(await snapshotApplicationRows(guard), before);
});

test('bookcase deletion and shelf creation serialize on the same parent', async () => {
  const first = await actor();
  const second = await actor();
  const { bookcaseId } = await createBookcase();
  const client = await blocker();
  let pending = [];
  try {
    await client.query('SELECT bookcase_id FROM bookcases WHERE bookcase_id = $1 FOR UPDATE', [bookcaseId]);
    pending = [remove(`${bookcases}/${bookcaseId}`, first.token), createShelf(bookcaseId, second.token, 1)];
    await awaitWaiters('%SELECT bookcase_id FROM bookcases WHERE bookcase_id = %FOR%UPDATE%', 2);
    await client.query('COMMIT');
  } finally {
    await client.end();
    await Promise.allSettled(pending);
  }
  const [deleted, created] = await Promise.all(pending);
  if (deleted.status === 204) {
    assertDeleted(deleted);
    assertError(created, 404, 'BOOKCASE_NOT_FOUND');
    assert.equal(await prisma.shelf.count(), 0);
  } else {
    assert.equal(created.status, 201);
    assertError(deleted, 409, 'BOOKCASE_NOT_EMPTY');
    assert.equal(await prisma.section.count(), 2);
  }
});

test('a concurrent FK insert blocks the section lock and deletion sees the committed dependent', async () => {
  const { token } = await actor();
  const { bookcaseId } = await createBookcase();
  const { shelfId, sections } = await shelfFixture(bookcaseId, 1);
  const { bookId } = await prisma.book.create({ data: { title: 'Concurrent fixture', author: 'Fixture author' } });
  const client = await blocker();
  let pending;
  try {
    await client.query('INSERT INTO book_copies(copy_id, book_id, section_id, weight_g) VALUES ($1, $2, $3, 350)',
      [randomUUID(), bookId, sections[0].sectionId]);
    pending = remove(`${shelves}/${shelfId}`, token);
    await awaitWaiters('%SELECT section_id FROM sections WHERE shelf_id = %FOR UPDATE%');
    await client.query('COMMIT');
  } finally {
    await client.end();
    await Promise.allSettled(pending ? [pending] : []);
  }
  assertError(await pending, 409, 'SHELF_NOT_EMPTY');
  assert.equal(await prisma.section.count({ where: { shelfId } }), 2);
  assert.equal(await prisma.bookCopy.count(), 1);
});

test('concurrent deletion and renumbering cannot change a deleted shelf', async () => {
  const first = await actor();
  const second = await actor();
  const { bookcaseId } = await createBookcase();
  const { shelfId } = await shelfFixture(bookcaseId, 1);
  const client = await blocker();
  let pending = [];
  try {
    await client.query('SELECT bookcase_id FROM bookcases WHERE bookcase_id = $1 FOR UPDATE', [bookcaseId]);
    pending.push(remove(`${shelves}/${shelfId}`, first.token));
    await awaitWaiters('%SELECT bookcase_id FROM bookcases WHERE bookcase_id = %FOR UPDATE%');
    pending.push(request(`${shelves}/${shelfId}`, { method: 'PATCH', token: second.token, data: { shelfNumber: 2 } }));
    await awaitWaiters('%SELECT bookcase_id FROM bookcases WHERE bookcase_id = %FOR%UPDATE%', 2);
    await client.query('COMMIT');
  } finally {
    await client.end();
    await Promise.allSettled(pending);
  }
  const [deleted, changed] = await Promise.all(pending);
  assertDeleted(deleted);
  assertError(changed, 404, 'SHELF_NOT_FOUND');
  assert.equal(await prisma.auditLog.count(), 3);
});

test('revocation while transactional authorization waits prevents deletion and audit insertion', async () => {
  const { adminId, sessionId, token } = await actor();
  const { bookcaseId } = await createBookcase();
  const client = await blocker();
  let pending;
  try {
    await client.query('SELECT admin_id FROM admins WHERE admin_id = $1 FOR UPDATE', [adminId]);
    pending = remove(`${bookcases}/${bookcaseId}`, token);
    await awaitWaiters('%FROM admins WHERE admin_id = %FOR UPDATE%');
    await client.query('UPDATE admin_sessions SET revoked_at = clock_timestamp() WHERE session_id = $1', [sessionId]);
    await client.query('COMMIT');
  } finally {
    await client.end();
    await Promise.allSettled(pending ? [pending] : []);
  }
  assertError(await pending, 401, 'ADMIN_AUTH_REQUIRED');
  assert.equal(await prisma.bookcase.count(), 1);
  assert.equal(await prisma.auditLog.count(), 0);
});
