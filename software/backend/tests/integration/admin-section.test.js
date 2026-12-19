import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { after, afterEach, before, test } from 'node:test';
import { createAdminToken, digestAdminToken } from '../../src/services/admin-token.js';
import { classifyQueuedWeightReading } from '../../src/services/weight-detection.service.js';
import { processWeightQueue } from '../../src/services/weight-queue.service.js';
import { recordUnresolvedWeightEvent, resolveUniqueRemoval, resolveUniqueReturn } from '../../src/services/weight-resolution.service.js';
import { assertEventHandshake, openEventStream, readPendingEvent } from './event-stream.js';
import { connectClient, countApplicationRows, snapshotApplicationRows, testUrlString, verifyTestDatabase } from './test-database.js';

const guard = await verifyTestDatabase();
process.env.DATABASE_URL = testUrlString;
const hardwareToken = randomBytes(32).toString('hex');
const provisionedDeviceId = randomUUID();
process.env.SMART_BOOKSHELF_DEVICE_CONTROLLERS = JSON.stringify([{
  tokenDigest: createHash('sha256').update(hardwareToken).digest('hex'), deviceIds: [provisionedDeviceId],
}]);
const { app } = await import('../../src/app.js');
const { prisma, disconnectDatabase } = await import('../../src/config/database.js');
const { publishBorrowingPending } = await import('../../src/services/event-stream.service.js');
const sectionsPath = '/api/v1/sections';
const holdBody = { requiresReconciliation: true };
const tolerances = { noiseToleranceGrams: '5', matchingToleranceGrams: '5' };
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
    prisma.borrowing.deleteMany(), prisma.weightEventCopy.deleteMany(), prisma.weightEvent.deleteMany(),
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
  await prisma.adminSession.create({ data: {
    adminId, tokenHash: digestAdminToken(token), issuedAt: new Date(now.getTime() - 3_600_001),
    expiresAt: new Date(now.getTime() + (status === 'expired' ? -1 : 60_000)),
    revokedAt: status === 'revoked' ? now : null,
  } });
  return { adminId, token };
}

async function request(path, { method = 'GET', token, data, raw, headers = {} } = {}) {
  const response = await fetch(origin + path, { method, signal: AbortSignal.timeout(10_000), headers: {
    ...(data !== undefined || raw !== undefined ? { 'Content-Type': 'application/json' } : {}),
    ...(token ? { Authorization: `Bearer ${token}` } : {}), ...headers,
  }, body: raw ?? (data === undefined ? undefined : JSON.stringify(data)) });
  const text = await response.text();
  return { status: response.status, headers: response.headers, body: text ? JSON.parse(text) : null };
}

const hold = (id, token, options) => request(`${sectionsPath}/${id}`, { method: 'PATCH', token, data: holdBody, ...options });

function assertError(result, status, code, noStore = true) {
  assert.equal(result.status, status);
  if (noStore) assert.equal(result.headers.get('cache-control'), 'no-store');
  assert.equal(result.body.error.code, code);
  assert.match(result.body.error.requestId, /^[0-9a-f-]{36}$/);
  if (noStore) assert.deepEqual(Object.keys(result.body.error).sort(), ['code', 'message', 'requestId']);
  if (status === 401) assert.equal(result.headers.get('www-authenticate'), 'Bearer');
}

function assertHeld(result, { sectionId, shelfId }) {
  assert.equal(result.status, 200);
  assert.equal(result.headers.get('cache-control'), 'no-store');
  assert.deepEqual(result.body, { sectionId, shelfId, position: 1, side: 'left', requiresReconciliation: true });
}

async function bareSection() {
  const { bookcaseId } = await prisma.bookcase.create({ data: { name: 'Hold fixture' } });
  const { shelfId, sections } = await prisma.shelf.create({ data: {
    bookcaseId, shelfNumber: 1, sections: { create: [{ position: 1, side: 'left' }, { position: 2, side: 'right' }] },
  }, include: { sections: { orderBy: { position: 'asc' } } } });
  return { sectionId: sections[0].sectionId, shelfId };
}

function readingData({ sectionId, deviceId, sensorId, at }, sequence, weightGrams, extra = {}) {
  const measuredAt = new Date(at.getTime() + (sequence - 40) * 1000);
  return { sectionId, deviceId, sensorId, sequence: BigInt(sequence), deviceMessageId: `hold-reading-${sequence}`,
    weightGrams, stable: true, measuredAt, receivedAt: measuredAt, processingStatus: 'queued', ...extra };
}

async function calibratedSection(weights = [350], deviceId = randomUUID()) {
  const section = await bareSection();
  const { sectionId } = section;
  const sensorId = 'hold-fixture-scale';
  const at = new Date(Date.now() - 20_000);
  const fixture = { ...section, deviceId, sensorId, at };
  await prisma.device.create({ data: { sectionId, deviceId, sensorId, type: 'weight_sensor', hardwareAddress: deviceId } });
  const weight = weights.reduce((sum, grams) => sum + grams, 0);
  const { readingId } = await prisma.weightReading.create({ data: readingData(fixture, 40, weight, { processingStatus: 'processed' }) });
  await prisma.section.update({ where: { sectionId }, data: {
    baselineReadingId: readingId, baselineWeightGrams: weight, baselineVerifiedAt: at,
    currentWeightGrams: weight, weightMeasuredAt: at, requiresReconciliation: false,
  } });
  const { bookId } = await prisma.book.create({ data: { title: 'Hold fixture book', author: 'Fixture author' } });
  const copies = [];
  for (const registeredWeight of weights) {
    copies.push(await prisma.bookCopy.create({ data: { sectionId, bookId, registeredWeight } }));
  }
  return { ...fixture, bookId, baselineReadingId: readingId, copies };
}

async function ingest(fixture, sequence, weightGrams) {
  const { sectionId, deviceId, sensorId, deviceMessageId, measuredAt } = readingData(fixture, sequence, weightGrams);
  const result = await request(`/api/v1/devices/${deviceId}/readings`, { method: 'POST', token: hardwareToken, data: {
    readingId: deviceMessageId, sectionId, deviceId, sensorId, weightGrams, sequence, measuredAt, stable: true,
  } });
  assert.equal(result.status, 201);
  assert.equal(result.body.processingStatus, 'queued');
  return result.body;
}

async function waitForAdvisory(count) {
  let actual;
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const result = await guard.query(`
      SELECT count(*)::int AS count FROM pg_stat_activity
      WHERE datname=current_database() AND wait_event_type='Lock' AND query LIKE '%pg_advisory_xact_lock(170024, 5)%'
    `);
    actual = result.rows[0].count;
    if (actual === count) return;
    await delay(10);
  }
  assert.equal(actual, count);
}

async function serializeOnResolutionLock(first, second) {
  const client = await connectClient(testUrlString);
  const pending = [];
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(170024, 5)');
    pending.push(first());
    await waitForAdvisory(1);
    pending.push(second());
    await waitForAdvisory(2);
    await client.query('COMMIT');
  } finally {
    await client.end();
    await Promise.allSettled(pending);
  }
  return Promise.all(pending);
}

test('records an exact hold audit once, preserves the public projection and existing data, and accepts subsequent readings', async () => {
  const { adminId, token } = await actor();
  const fixture = await calibratedSection([350], provisionedDeviceId);
  const { sectionId, shelfId } = fixture;
  const first = await ingest(fixture, 41, 0);
  const original = await request(`${sectionsPath}/${sectionId}`);
  assert.equal(original.status, 200);
  assert.equal(Object.hasOwn(original.body, 'requiresReconciliation'), false);
  const before = await snapshotApplicationRows(guard);
  const stream = await openEventStream(origin);
  try {
    await assertEventHandshake(stream);
    const [{ now: beforeHold }] = await prisma.$queryRaw`SELECT date_trunc('milliseconds', clock_timestamp()) AS now`;
    assertHeld(await hold(sectionId, token), fixture);
    const [{ now: afterHold }] = await prisma.$queryRaw`SELECT date_trunc('milliseconds', clock_timestamp()) AS now`;
    assertHeld(await hold(sectionId, token), fixture);
    const [audit] = await prisma.auditLog.findMany();
    const previousData = { sectionId, shelfId, position: 1, side: 'left', requiresReconciliation: false,
      baselineReadingId: fixture.baselineReadingId, heldAt: null };
    const heldAt = Date.parse(audit.newData.heldAt);
    assert.ok(heldAt >= beforeHold.getTime() && heldAt <= afterHold.getTime());
    assert.deepEqual(audit, { auditId: audit.auditId, adminId, action: 'section.update', entityType: 'section',
      entityId: sectionId, previousData, newData: { ...previousData, requiresReconciliation: true, heldAt: audit.newData.heldAt },
      reason: 'manual_reconciliation_required', createdAt: audit.createdAt,
    });
    const after = await snapshotApplicationRows(guard);
    for (const table of Object.keys(before)) {
      if (!['sections', 'audit_logs'].includes(table)) assert.deepEqual(after[table], before[table], table);
    }
    const expectedSections = before.sections.map((entry) => {
      const row = JSON.parse(entry);
      return row.section_id === sectionId ? { ...row, requires_reconciliation: true } : row;
    });
    assert.deepEqual(after.sections.map((entry) => JSON.parse(entry)), expectedSections);
    assert.deepEqual((await request(`${sectionsPath}/${sectionId}`)).body, original.body);
    const classification = await prisma.$transaction((transaction) =>
      classifyQueuedWeightReading(transaction, { sectionId, readingId: first.readingId }));
    assert.equal(classification.reason, 'RECONCILIATION_REQUIRED');
    const marker = { borrowingId: randomUUID(), copyId: randomUUID(), weightEventId: randomUUID() };
    publishBorrowingPending(marker);
    assert.deepEqual(await readPendingEvent(stream), marker);
    await ingest(fixture, 42, 350);
    const current = await prisma.section.findUniqueOrThrow({ where: { sectionId } });
    assert.equal(current.currentWeightGrams.toString(), '350');
    assert.equal(current.baselineReadingId, fixture.baselineReadingId);
    assert.equal(current.baselineVerifiedAt.getTime(), fixture.at.getTime());
    assert.equal(current.requiresReconciliation, true);
    assert.equal(await prisma.weightReading.count({ where: { sectionId, processingStatus: 'queued' } }), 2);
  } finally {
    stream.close();
  }
});

test('validates request shape and rejects missing, expired, revoked and controller credentials', async () => {
  const { token } = await actor();
  const { sectionId } = await calibratedSection();
  const expired = await actor('expired');
  const revoked = await actor('revoked');
  for (const denied of [null, expired.token, revoked.token, hardwareToken]) {
    assertError(await hold(sectionId, denied), 401, 'ADMIN_AUTH_REQUIRED');
  }
  for (const data of [{}, [], { requiresReconciliation: false }, { requiresReconciliation: null },
    { requiresReconciliation: 'true' }, { requiresReconciliation: 1 },
    ...['shelfId', 'sectionId', 'position', 'side', 'weightMeasuredAt', 'baselineReadingId', 'deviceId', 'copyId', 'reason', 'adminId']
      .map((field) => ({ ...holdBody, [field]: 'unsupported' })),
  ]) assertError(await hold(sectionId, token, { data }), 400, 'VALIDATION_ERROR');
  assertError(await hold(sectionId, token, { raw: '{"requiresReconciliation":' }), 400, 'VALIDATION_ERROR');
  assertError(await hold(sectionId, token, { headers: { 'Content-Encoding': 'gzip' } }), 400, 'VALIDATION_ERROR');
  assertError(await hold(sectionId, token, { raw: JSON.stringify(holdBody).padEnd(8193) }), 413, 'PAYLOAD_TOO_LARGE');
  assertError(await hold(sectionId + '?x=1', token), 400, 'VALIDATION_ERROR');
  assertError(await hold('%ZZ', token), 400, 'VALIDATION_ERROR');
  assertError(await hold(randomUUID(), token), 404, 'SECTION_NOT_FOUND');
  assert.equal((await prisma.section.findUniqueOrThrow({ where: { sectionId } })).requiresReconciliation, false);
  assert.equal(await prisma.auditLog.count(), 0);
});

test('active registration blocks a transition and an already-held no-op', async () => {
  const { adminId, token } = await actor();
  const calibrated = await calibratedSection();
  const held = await bareSection();
  for (const { sectionId } of [calibrated, held]) {
    await prisma.registrationSession.create({ data: { adminId, sectionId, bookId: calibrated.bookId } });
  }
  const before = await snapshotApplicationRows(guard);
  for (const { sectionId } of [calibrated, held]) {
    assertError(await hold(sectionId, token), 409, 'SECTION_REGISTRATION_ACTIVE');
  }
  assert.deepEqual(await snapshotApplicationRows(guard), before);
});

test('a committed hold defers fresh confirmation and selection and blocks automatic returns', async () => {
  const { token } = await actor();
  const removal = await calibratedSection();
  const reading = await prisma.weightReading.create({ data: readingData(removal, 41, 0) });
  const resolved = await resolveUniqueRemoval({ sectionId: removal.sectionId, readingId: reading.readingId, ...tolerances });
  assert.equal(resolved.outcome, 'resolved');
  const loan = await prisma.borrowing.findFirstOrThrow({ where: { copyId: removal.copies[0].copyId } });
  assertHeld(await hold(removal.sectionId, token), removal);
  const confirm = await request(`/api/v1/borrowings/${loan.borrowingId}/confirm`, {
    method: 'POST', data: { borrowerName: 'Fixture Reader' },
  });
  assertError(confirm, 409, 'CONFIRMATION_DEFERRED', false);
  const returned = await prisma.weightReading.create({ data: readingData(removal, 42, 350) });
  const result = await resolveUniqueReturn({ sectionId: removal.sectionId, readingId: returned.readingId, ...tolerances });
  assert.equal(result.reason, 'RECONCILIATION_REQUIRED');
  assert.deepEqual(await prisma.borrowing.findUniqueOrThrow({ where: { borrowingId: loan.borrowingId } }), loan);

  const selection = await calibratedSection([350, 350]);
  const ambiguous = await prisma.weightReading.create({ data: readingData(selection, 41, 350) });
  const event = await recordUnresolvedWeightEvent({ sectionId: selection.sectionId, readingId: ambiguous.readingId, ...tolerances });
  assert.equal(event.resolutionStatus, 'awaiting_candidate_selection');
  assertHeld(await hold(selection.sectionId, token), selection);
  const before = await snapshotApplicationRows(guard);
  assertError(await request(`/api/v1/weight-events/${event.weightEventId}/select-copies`, {
    method: 'POST', data: { copyIds: [selection.copies[0].copyId] },
  }), 409, 'SELECTION_UNSAFE', false);
  assert.deepEqual(await snapshotApplicationRows(guard), before);
});

test('a hold ahead of the weight queue prevents a pending automatic removal', async () => {
  const { token } = await actor();
  const fixture = await calibratedSection();
  const { sectionId } = fixture;
  const reading = await prisma.weightReading.create({ data: readingData(fixture, 41, 0) });
  const [held, queue] = await serializeOnResolutionLock(
    () => hold(sectionId, token),
    () => processWeightQueue({ sectionIds: [sectionId], ...tolerances }),
  );
  assertHeld(held, fixture);
  assert.equal(queue.outcome, 'stalled');
  assert.deepEqual(queue.processed, []);
  assert.equal(queue.stops[0].reason, 'RECONCILIATION_REQUIRED');
  const automatic = await resolveUniqueRemoval({ sectionId, readingId: reading.readingId, ...tolerances });
  assert.equal(automatic.reason, 'RECONCILIATION_REQUIRED');
  assert.equal((await prisma.bookCopy.findUniqueOrThrow({ where: { copyId: fixture.copies[0].copyId } })).status, 'available');
  assert.equal(await prisma.weightEvent.count(), 0);
});

test('a prior hierarchy deletion prevents a queued hold and leaves deletion audit history intact', async () => {
  const deleting = await actor();
  const managing = await actor();
  const { sectionId, shelfId } = await bareSection();
  const [deleted, held] = await serializeOnResolutionLock(
    () => request(`/api/v1/shelves/${shelfId}`, { method: 'DELETE', token: deleting.token }),
    () => hold(sectionId, managing.token),
  );
  assert.equal(deleted.status, 204);
  assertError(held, 404, 'SECTION_NOT_FOUND');
  assert.equal(await prisma.auditLog.count({ where: { adminId: deleting.adminId } }), 3);
  assert.equal(await prisma.auditLog.count({ where: { adminId: managing.adminId } }), 0);
});

test('audit failure rolls the hold back and advisory contention returns sanitized 503', async () => {
  const { token } = await actor();
  const { sectionId } = await calibratedSection();
  const before = await snapshotApplicationRows(guard);
  await prisma.$executeRaw`ALTER TABLE audit_logs ADD CONSTRAINT section_hold_fixture_failure CHECK (action <> 'section.update')`;
  try {
    const failure = await hold(sectionId, token);
    assertError(failure, 500, 'INTERNAL_ERROR');
    assert.equal(failure.body.error.message, 'An unexpected error occurred.');
  } finally {
    await prisma.$executeRaw`ALTER TABLE audit_logs DROP CONSTRAINT section_hold_fixture_failure`;
  }
  const client = await connectClient(testUrlString);
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(170024, 5)');
    assertError(await hold(sectionId, token), 503, 'SERVICE_UNAVAILABLE');
  } finally {
    await client.end();
  }
  assert.deepEqual(await snapshotApplicationRows(guard), before);
});
