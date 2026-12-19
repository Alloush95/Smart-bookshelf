import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { after, before, beforeEach, test } from 'node:test';
import {
  connectClient, countApplicationRows, snapshotApplicationRows, testUrlString, verifyTestDatabase,
} from './test-database.js';

const guard = await verifyTestDatabase();
process.env.DATABASE_URL = testUrlString;
process.env.SMART_BOOKSHELF_WEIGHT_CAPACITY_GRAMS = '12000.125';
const id = (n) => `77000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const section = id(3), otherSection = id(4), sensor = id(7), otherSensor = id(8), led = id(9), retired = id(10);
const clock = Date.parse('2026-12-10T12:00:00Z');
const baselineAt = new Date(clock - 15_000);
const token = randomBytes(32).toString('hex');
const otherToken = randomBytes(32).toString('hex');
const digest = (value) => createHash('sha256').update(value).digest('hex');
process.env.SMART_BOOKSHELF_DEVICE_CONTROLLERS = JSON.stringify([
  { tokenDigest: digest(token), deviceIds: [sensor, led, retired, id(99)] },
  { tokenDigest: digest(otherToken), deviceIds: [otherSensor] },
]);
const { app } = await import('../../src/app.js');
const { prisma, disconnectDatabase } = await import('../../src/config/database.js');
let http;
let origin;
let fixturesCreated = false;

const baseline = {
  currentWeightGrams: '1200.125', weightMeasuredAt: baselineAt,
  baselineWeightGrams: '1200.125', baselineVerifiedAt: baselineAt,
  baselineReadingId: id(11), requiresReconciliation: false,
};

before(async () => {
  await prisma.$transaction(async (tx) => {
    await tx.bookcase.create({ data: { bookcaseId: id(1), name: 'Weight reading fixture' } });
    await tx.shelf.create({ data: { shelfId: id(2), bookcaseId: id(1), shelfNumber: 1 } });
    await tx.section.createMany({ data: [
      { sectionId: section, shelfId: id(2), position: 1, side: 'left' },
      { sectionId: otherSection, shelfId: id(2), position: 2, side: 'right' },
    ] });
    await tx.book.create({ data: { bookId: id(5), title: 'Sensor fixture', author: 'Test' } });
    await tx.bookCopy.create({ data: {
      copyId: id(6), bookId: id(5), sectionId: section, registeredWeight: 350, status: 'available',
    } });
    await tx.device.createMany({ data: [
      { deviceId: sensor, sectionId: section, type: 'weight_sensor', sensorId: 'sensor-a', hardwareAddress: 'private-a' },
      { deviceId: otherSensor, sectionId: otherSection, type: 'weight_sensor', sensorId: 'sensor-b', hardwareAddress: 'private-b' },
      { deviceId: led, sectionId: section, type: 'led', hardwareAddress: 'private-led' },
      { deviceId: retired, sectionId: section, type: 'weight_sensor', hardwareAddress: 'retired-test', retiredAt: new Date() },
    ] });
    await tx.weightReading.create({ data: {
      readingId: id(11), deviceId: sensor, sectionId: section, sensorId: 'sensor-a',
      deviceMessageId: 'baseline-fixture', weightGrams: baseline.baselineWeightGrams, stable: true,
      sequence: 40n, measuredAt: baselineAt, receivedAt: baselineAt, processingStatus: 'processed',
    } });
    await tx.section.update({ where: { sectionId: section }, data: baseline });
    await tx.admin.create({ data: { adminId: id(12), email: 'weight-fixture@example.test', passwordHash: 'fixture-only' } });
  });
  fixturesCreated = true;
  http = app.listen(0, '127.0.0.1');
  await once(http, 'listening');
  origin = `http://127.0.0.1:${http.address().port}`;
});

beforeEach(async () => {
  await prisma.$transaction([
    prisma.registrationSession.deleteMany({ where: { sectionId: section } }),
    prisma.weightReading.deleteMany({ where: { deviceId: { in: [sensor, otherSensor] }, readingId: { not: id(11) } } }),
    prisma.section.update({ where: { sectionId: section }, data: { ...baseline, weightEvidenceAfter: null } }),
    prisma.section.update({ where: { sectionId: otherSection }, data: {
      currentWeightGrams: null, weightMeasuredAt: null, weightEvidenceAfter: null,
    } }),
  ]);
});

after(async () => {
  try {
    if (http?.listening) await new Promise((resolve) => http.close(resolve));
    if (fixturesCreated) {
      await prisma.$transaction([
        prisma.registrationSession.deleteMany({ where: { sectionId: section } }),
        prisma.section.update({ where: { sectionId: section }, data: {
          baselineWeightGrams: null, baselineVerifiedAt: null, baselineReadingId: null, requiresReconciliation: true,
        } }),
        prisma.weightReading.deleteMany({ where: { deviceId: { in: [sensor, otherSensor] } } }),
        prisma.device.deleteMany({ where: { deviceId: { in: [sensor, otherSensor, led, retired] } } }),
        prisma.bookCopy.delete({ where: { copyId: id(6) } }),
        prisma.book.delete({ where: { bookId: id(5) } }),
        prisma.admin.delete({ where: { adminId: id(12) } }),
        prisma.section.deleteMany({ where: { sectionId: { in: [section, otherSection] } } }),
        prisma.shelf.delete({ where: { shelfId: id(2) } }),
        prisma.bookcase.delete({ where: { bookcaseId: id(1) } }),
      ]);
    }
    assert.ok(Object.values(await countApplicationRows(guard)).every((count) => count === 0));
  } finally {
    try { await disconnectDatabase(); } finally { await guard.end(); }
  }
});

function payload(overrides = {}) {
  return {
    readingId: 'sensor-a-41', deviceId: sensor, sectionId: section, sensorId: 'sensor-a',
    weightGrams: 846.201, stable: true, sequence: 41, measuredAt: new Date(clock).toISOString(),
    ...overrides,
  };
}

async function submit(body = payload(), { deviceId = sensor, credential = token, raw = false } = {}) {
  const response = await fetch(`${origin}/api/v1/devices/${deviceId}/readings`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(credential && { Authorization: `Bearer ${credential}` }) },
    body: raw ? body : JSON.stringify(body),
  });
  return { status: response.status, body: await response.json() };
}

function assertError(result, status, code) {
  assert.equal(result.status, status);
  assert.equal(result.body.error.code, code);
  assert.match(result.body.error.requestId, /^[\da-f-]{36}$/);
  for (const secret of [token, otherToken, digest(token), digest(otherToken), 'private-a', 'private-b']) {
    assert.ok(!JSON.stringify(result.body).includes(secret));
  }
}

const readSection = () => prisma.section.findUniqueOrThrow({ where: { sectionId: section } });
const countReadings = () => prisma.weightReading.count({ where: { deviceId: sensor } });

test('stable ingestion persists exact grams and updates only the latest observation', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: clock + 250 });
  const before = await snapshotApplicationRows(guard);
  const priorSection = await readSection();
  const request = payload();
  const result = await submit(request);
  assert.equal(result.status, 201);
  assert.match(result.body.readingId, /^[\da-f-]{36}$/);
  assert.deepEqual(result.body, { readingId: result.body.readingId, deviceMessageId: request.readingId,
    processingStatus: 'queued', receivedAt: new Date(clock + 250).toISOString() });
  const persisted = await prisma.weightReading.findUniqueOrThrow({ where: { readingId: result.body.readingId } });
  assert.equal(persisted.weightGrams.toString(), '846.201');
  assert.deepEqual({ ...persisted, weightGrams: persisted.weightGrams.toString(), sequence: String(persisted.sequence),
    measuredAt: persisted.measuredAt.toISOString(), receivedAt: persisted.receivedAt.toISOString() }, {
    ...result.body, deviceId: sensor, sectionId: section, sensorId: 'sensor-a',
    weightGrams: '846.201', sequence: '41', stable: true, measuredAt: request.measuredAt,
  });
  const updated = await readSection();
  assert.equal(updated.currentWeightGrams.toString(), '846.201');
  assert.equal(updated.weightMeasuredAt.toISOString(), request.measuredAt);
  assert.deepEqual(updated, { ...priorSection, currentWeightGrams: updated.currentWeightGrams, weightMeasuredAt: updated.weightMeasuredAt });
  const after = await snapshotApplicationRows(guard);
  assert.deepEqual({ ...after, sections: before.sections, weight_readings: before.weight_readings }, before);
  assert.equal(after.weight_events.length + after.weight_event_copies.length + after.borrowings.length, 0);

  t.mock.timers.setTime(clock + 180_000);
  assert.deepEqual(await submit(request), { status: 200, body: result.body });
  assert.deepEqual(await snapshotApplicationRows(guard), after);
  assert.equal(await countReadings(), 2);
  t.diagnostic(JSON.stringify({ request, response: result.body, persisted: { ...persisted, sequence: String(persisted.sequence) },
    beforeWeight: priorSection.currentWeightGrams, afterWeight: updated.currentWeightGrams, verifiedBaseline: updated.baselineWeightGrams }));
});

test('authentication, sensor type, assignment, and provisioning checks leave records unchanged', async () => {
  const before = await snapshotApplicationRows(guard);
  assertError(await submit(payload(), { credential: null }), 401, 'DEVICE_UNAUTHENTICATED');
  assertError(await submit(payload(), { credential: '0'.repeat(64) }), 401, 'DEVICE_UNAUTHENTICATED');
  assertError(await submit(payload(), { credential: otherToken }), 403, 'DEVICE_FORBIDDEN');
  assertError(await submit(payload(), { deviceId: 'invalid' }), 400, 'VALIDATION_ERROR');
  assertError(await submit(payload({ deviceId: led }), { deviceId: led }), 403, 'DEVICE_TYPE_UNSUPPORTED');
  for (const deviceId of [retired, id(99)]) {
    assertError(await submit(payload({ deviceId }), { deviceId }), 404, 'DEVICE_NOT_FOUND');
  }
  assertError(await submit(payload({ deviceId: otherSensor })), 400, 'VALIDATION_ERROR');
  assertError(await submit(payload({ sectionId: otherSection })), 409, 'DEVICE_ASSIGNMENT_CHANGED');
  assertError(await submit(payload({ sensorId: 'wrong-sensor' })), 409, 'DEVICE_ASSIGNMENT_CHANGED');
  assert.deepEqual(await snapshotApplicationRows(guard), before);

  await prisma.device.update({ where: { deviceId: otherSensor }, data: { sensorId: null } });
  try {
    assertError(await submit(payload({ deviceId: otherSensor, sectionId: otherSection, sensorId: 'sensor-b' }),
      { deviceId: otherSensor, credential: otherToken }), 409, 'SENSOR_NOT_CONFIGURED');
  } finally {
    await prisma.device.update({ where: { deviceId: otherSensor }, data: { sensorId: 'sensor-b' } });
  }
  assert.deepEqual(await snapshotApplicationRows(guard), before);
});

test('invalid, oversized, imprecise and out-of-protocol inputs never persist', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: clock });
  const before = await snapshotApplicationRows(guard);
  for (const invalid of [
    { sectionId: 'invalid' }, { readingId: '' }, { readingId: 'a'.repeat(129) }, { sensorId: 'invalid space' },
    { stable: 'true' }, { stable: undefined }, { weightGrams: -1 }, { weightGrams: '1' },
    { weightGrams: 1000000000 }, { weightGrams: 1.2345 }, { sequence: -1 }, { sequence: 1.2 },
    { sequence: Number.MAX_SAFE_INTEGER + 1 }, { measuredAt: '2026-02-30T12:00:00Z' },
    { measuredAt: '2026-12-10T12:00:00+00:00' }, { unexpected: true },
  ]) assertError(await submit(payload(invalid)), 400, 'VALIDATION_ERROR');
  const json = JSON.stringify(payload());
  for (const literal of ['846.20000000000001', '1e309', '1e-999']) {
    assertError(await submit(json.replace('846.201', literal), { raw: true }), 400, 'VALIDATION_ERROR');
  }
  assertError(await submit(json.replace('"sequence":41', '"sequence":41.000000000000001'), { raw: true }), 400, 'VALIDATION_ERROR');
  assertError(await submit('{', { raw: true }), 400, 'VALIDATION_ERROR');
  assertError(await submit(payload({ readingId: 'a'.repeat(110000) })), 413, 'PAYLOAD_TOO_LARGE');
  assert.deepEqual(await snapshotApplicationRows(guard), before);
  assert.equal((await submit(payload({ weightGrams: 12000.125 }))).status, 201);
});

test('overweight readings preserve evidence and consume their sequence without clearing the hold', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: clock });
  const heavy = payload({ weightGrams: 12000.126 });
  const first = await submit(heavy);
  assert.equal(first.status, 201);
  assert.equal(first.body.processingStatus, 'review_required');
  assert.equal((await submit(heavy)).status, 200);
  t.mock.timers.setTime(clock + 10);
  const next = await submit(payload({ readingId: 'sensor-a-42', sequence: 42, measuredAt: new Date(clock + 10).toISOString() }));
  assert.equal(next.status, 201);
  assert.equal(next.body.processingStatus, 'queued');
  const recorded = await prisma.weightReading.findUniqueOrThrow({ where: { readingId: first.body.readingId } });
  assert.equal(recorded.weightGrams.toFixed(), '12000.126');
  assert.equal((await prisma.section.findUniqueOrThrow({ where: { sectionId: recorded.sectionId } }))
    .requiresReconciliation, true);
});

test('identities and sequence order survive retries, gaps and counter resets', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: clock });
  const late = payload({ readingId: 'sensor-a-42', sequence: 42 });
  assertError(await submit(late), 409, 'READING_SEQUENCE_GAP');
  assertError(await submit(payload({ sequence: 0 })), 409, 'READING_SEQUENCE_CONFLICT');
  assert.equal(await countReadings(), 1);
  assert.equal((await submit()).status, 201);
  for (const change of [{ weightGrams: 847 }, { stable: false }, { sequence: 42 },
    { measuredAt: new Date(clock + 1).toISOString() }]) {
    assertError(await submit(payload(change)), 409, 'READING_ID_CONFLICT');
  }
  assertError(await submit(payload({ readingId: 'another-id' })), 409, 'READING_SEQUENCE_CONFLICT');
  assert.equal((await submit(late)).status, 201);
  const initial = await submit(payload({ readingId: 'sensor-b-start', deviceId: otherSensor, sectionId: otherSection,
    sensorId: 'sensor-b', sequence: Number.MAX_SAFE_INTEGER }), { deviceId: otherSensor, credential: otherToken });
  assert.equal(initial.status, 201);
  assert.equal((await prisma.weightReading.findUnique({ where: { readingId: initial.body.readingId } })).sequence,
    BigInt(Number.MAX_SAFE_INTEGER));
  assert.equal(await countReadings(), 3);
});

test('concurrent retries persist once and concurrent distinct sequences cannot skip predecessors', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: clock });
  const duplicates = await Promise.all(Array.from({ length: 8 }, () => submit()));
  assert.equal(duplicates.filter(({ status }) => status === 201).length, 1);
  assert.equal(duplicates.filter(({ status }) => status === 200).length, 7);
  assert.equal(new Set(duplicates.map(({ body }) => body.readingId)).size, 1);
  const next = payload({ readingId: 'sensor-a-42', sequence: 42 });
  const following = payload({ readingId: 'sensor-a-43', sequence: 43 });
  const [later, first] = await Promise.all([submit(following), submit(next)]);
  assert.equal(first.status, 201);
  if (later.status !== 201) {
    assertError(later, 409, 'READING_SEQUENCE_GAP');
    assert.equal((await submit(following)).status, 201);
  }
  const rows = await prisma.weightReading.findMany({ where: { deviceId: sensor }, orderBy: { sequence: 'asc' } });
  assert.deepEqual(rows.map(({ sequence }) => sequence), [40n, 41n, 42n, 43n]);
});

test('unstable readings persist as ignored and consume a sequence without updating stable weight', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: clock });
  const before = await readSection();
  const unstable = await submit(payload({ stable: false }));
  assert.equal(unstable.status, 201);
  assert.equal(unstable.body.processingStatus, 'ignored');
  assert.deepEqual(await readSection(), before);
  assertError(await submit(payload({ readingId: 'different-id' })), 409, 'READING_SEQUENCE_CONFLICT');
  assert.equal((await submit(payload({ readingId: 'sensor-a-42', sequence: 42 }))).body.processingStatus, 'queued');
});

test('freshness boundaries are inclusive and unsafe timestamps are retained without regressing observations', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: clock });
  // The other sensor starts without any previous observation, isolating the age test.
  const other = { deviceId: otherSensor, sectionId: otherSection, sensorId: 'sensor-b' };
  const opts = { deviceId: otherSensor, credential: otherToken };
  const atPastLimit = await submit(payload({ ...other, sequence: 0, measuredAt: new Date(clock - 120_000).toISOString() }), opts);
  assert.equal(atPastLimit.status, 201);
  assert.equal(atPastLimit.body.processingStatus, 'queued');
  const atFutureLimit = await submit(payload({ measuredAt: new Date(clock + 5000).toISOString() }));
  assert.equal(atFutureLimit.status, 201);
  assert.equal(atFutureLimit.body.processingStatus, 'queued');

  const trustworthy = await readSection();
  for (const [sequence, time] of [[42, clock + 5001], [43, clock - 120001], [44, clock + 4999]]) {
    const unsafe = await submit(payload({ readingId: `unsafe-${sequence}`, sequence, measuredAt: new Date(time).toISOString() }));
    assert.equal(unsafe.status, 201);
    assert.equal(unsafe.body.processingStatus, 'review_required');
    assert.deepEqual(await readSection(), { ...trustworthy, requiresReconciliation: true });
  }
  t.mock.timers.setTime(clock + 5001);
  assert.equal((await submit(payload({ readingId: 'sensor-a-45', sequence: 45, measuredAt: new Date().toISOString() })))
    .body.processingStatus, 'queued');
  assert.equal((await readSection()).requiresReconciliation, true);
});

test('stable readings during active registration are retained outside normal matching', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: clock });
  await prisma.registrationSession.create({ data: { adminId: id(12), sectionId: section, bookId: id(5) } });
  const before = await snapshotApplicationRows(guard);
  const result = await submit();
  assert.equal(result.status, 201);
  assert.equal(result.body.processingStatus, 'review_required');
  const after = await snapshotApplicationRows(guard);
  assert.deepEqual({ ...after, weight_readings: before.weight_readings }, before);
});

test('section write failure rolls back the inserted reading and keeps the response redacted', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: clock });
  const before = await snapshotApplicationRows(guard);
  const client = await connectClient(testUrlString);
  try {
    await client.query('ALTER TABLE public.sections ADD CONSTRAINT reading_test_reject_fixture_weight CHECK (current_weight_g IS DISTINCT FROM 999)');
    try {
      assertError(await submit(payload({ weightGrams: 999 })), 500, 'INTERNAL_ERROR');
      assert.deepEqual(await snapshotApplicationRows(guard), before);
    } finally {
      await client.query('ALTER TABLE public.sections DROP CONSTRAINT reading_test_reject_fixture_weight');
    }
  } finally {
    await client.end();
  }
  assert.equal((await submit()).status, 201);
});
