import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { after, afterEach, before, beforeEach, test } from 'node:test';
import { matchQueuedWeightReading } from '../../src/services/weight-matching.service.js';
import { processWeightQueue } from '../../src/services/weight-queue.service.js';
import { recordUnresolvedWeightEvent, resolveUniqueRemoval } from '../../src/services/weight-resolution.service.js';
import { publishWeightEventResolutionRequired } from '../../src/services/event-stream.service.js';
import { assertEventHandshake, openEventStream, readResolutionRequiredFrame } from './event-stream.js';
import {
  connectClient, countApplicationRows, snapshotApplicationRows, testUrlString, verifyTestDatabase,
} from './test-database.js';

const guard = await verifyTestDatabase();
process.env.DATABASE_URL = testUrlString;
const id = (n) => `7c000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const local = id(3), foreign = id(4), bookId = id(9), adminId = id(10);
const sections = [local, foreign];
const baselineAt = new Date('2026-01-02T03:04:05.000Z');
const token = randomBytes(32).toString('hex');
process.env.SMART_BOOKSHELF_DEVICE_CONTROLLERS = JSON.stringify([{
  tokenDigest: createHash('sha256').update(token).digest('hex'), deviceIds: [id(5), id(6)],
}]);
const { app } = await import('../../src/app.js');
const { prisma, disconnectDatabase } = await import('../../src/config/database.js');
let http;

const origin = () => `http://127.0.0.1:${http.address().port}`;

async function subscribe(t) {
  const stream = await openEventStream(origin());
  t.after(() => stream.close());
  await assertEventHandshake(stream);
  return stream;
}

async function assertQuiet(t, ...streams) {
  t.mock.timers.tick(15_000);
  for (const stream of streams) assert.equal(await stream.read(), ': keep-alive');
}

async function pending() {
  const response = await fetch(origin() + '/api/v1/borrowings/pending');
  assert.equal(response.status, 200);
  return (await response.json()).items;
}

async function assertCommittedFrame(t, stream, event) {
  const frame = await readResolutionRequiredFrame(stream, event);
  await assertQuiet(t, stream);
  t.diagnostic(JSON.stringify({ unresolvedSseEvidence: { scenario: t.name, frame } }));
}

async function assertSelectionUnavailable(t, stream, event) {
  const before = await snapshotApplicationRows(guard);
  const response = await fetch(`${origin()}/api/v1/weight-events/${event.weightEventId}/select-copies`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ copyIds: [id(30)] }),
  });
  assert.equal(response.status, 409);
  assert.equal((await response.json()).error.code, 'WEIGHT_EVENT_NOT_SELECTABLE');
  assert.deepEqual(await snapshotApplicationRows(guard), before);
  await assertQuiet(t, stream);
}

function readingData(sectionId, sequence, weightGrams, extra = {}) {
  const measuredAt = new Date(baselineAt.getTime() + (sequence - 10) * 1000);
  return {
    deviceId: sectionId === local ? id(5) : id(6), sectionId, sensorId: sectionId === local ? 'scale-a' : 'scale-b',
    deviceMessageId: `reading-${sequence}`, weightGrams, stable: true,
    sequence: BigInt(sequence), measuredAt, receivedAt: measuredAt, processingStatus: 'queued', ...extra,
  };
}

function addReading(sectionId, sequence, grams, extra) {
  return prisma.weightReading.create({ data: readingData(sectionId, sequence, grams, extra) });
}

function addCopy(n, registeredWeight, sectionId = local) {
  return prisma.bookCopy.create({ data: { copyId: id(n), bookId, sectionId, registeredWeight } });
}

function options(reading, extra) {
  return { sectionId: reading.sectionId, readingId: reading.readingId,
    noiseToleranceGrams: '5', matchingToleranceGrams: '5', ...extra };
}

const record = (reading, extra) => recordUnresolvedWeightEvent(options(reading, extra));

async function remove(sectionId, weightGrams) {
  const reading = await addReading(sectionId, 11, weightGrams);
  assert.equal((await resolveUniqueRemoval(options(reading))).outcome, 'resolved');
}

before(async () => {
  http = app.listen(0, '127.0.0.1');
  await once(http, 'listening');
});

beforeEach(async () => {
  await prisma.$transaction(async (tx) => {
    await tx.bookcase.create({ data: { bookcaseId: id(1), name: 'Unresolved fixtures' } });
    await tx.shelf.create({ data: { shelfId: id(2), bookcaseId: id(1), shelfNumber: 1 } });
    await tx.book.create({ data: { bookId, title: 'Review fixture', author: 'Test' } });
    await tx.admin.create({ data: { adminId, email: 'unresolved@example.test', passwordHash: 'fixture-only' } });
    for (const [index, sectionId] of sections.entries()) {
      await tx.section.create({
        data: { sectionId, shelfId: id(2), position: index + 1, side: index === 0 ? 'left' : 'right' },
      });
      await tx.device.create({ data: {
        deviceId: id(5 + index), sectionId, type: 'weight_sensor', sensorId: index === 0 ? 'scale-a' : 'scale-b',
        hardwareAddress: `unresolved-fixture-${index}`,
      } });
      await tx.weightReading.create({
        data: readingData(sectionId, 10, '1500', { readingId: id(7 + index), processingStatus: 'processed' }),
      });
      await tx.section.update({ where: { sectionId }, data: {
        baselineWeightGrams: '1500', baselineReadingId: id(7 + index), baselineVerifiedAt: baselineAt,
        currentWeightGrams: '1500', weightMeasuredAt: baselineAt, requiresReconciliation: false,
      } });
    }
  });
});

afterEach(async () => {
  await prisma.$transaction([
    prisma.borrowing.deleteMany({ where: { copy: { bookId } } }),
    prisma.weightEventCopy.deleteMany({ where: { weightEvent: { sectionId: { in: sections } } } }),
    prisma.weightEvent.deleteMany({ where: { sectionId: { in: sections } } }),
    prisma.registrationSession.deleteMany({ where: { sectionId: { in: sections } } }),
    prisma.section.updateMany({ where: { sectionId: { in: sections } }, data: {
      baselineWeightGrams: null, baselineReadingId: null, baselineVerifiedAt: null, requiresReconciliation: true,
    } }),
    prisma.weightReading.deleteMany({ where: { sectionId: { in: sections } } }),
    prisma.bookCopy.deleteMany({ where: { bookId } }),
    prisma.device.deleteMany({ where: { sectionId: { in: sections } } }),
    prisma.section.deleteMany({ where: { sectionId: { in: sections } } }),
    prisma.shelf.deleteMany({ where: { shelfId: id(2) } }),
    prisma.bookcase.deleteMany({ where: { bookcaseId: id(1) } }),
    prisma.book.deleteMany({ where: { bookId } }),
    prisma.admin.deleteMany({ where: { adminId } }),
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

async function assertNoWrite(reading, expected, extra) {
  const before = await snapshotApplicationRows(guard);
  assert.deepEqual(await record(reading, extra), expected);
  assert.deepEqual(await snapshotApplicationRows(guard), before);
}

const candidate = (n, originalSectionId, registeredWeightGrams) => ({
  copyId: id(n), bookId, title: 'Review fixture', ...(originalSectionId && { originalSectionId }),
  ...(registeredWeightGrams && { registeredWeightGrams }),
});

async function verifyEvent(reading, result, { direction, status, candidates, previous = '1500', delta }, before) {
  assert.deepEqual(result, { outcome: 'recorded', weightEventId: result.weightEventId, resolutionStatus: status });
  const event = await prisma.weightEvent.findUniqueOrThrow({ where: { weightEventId: result.weightEventId } });
  assert.equal(event.readingId, reading.readingId);
  assert.equal(event.sectionId, reading.sectionId);
  assert.equal(event.direction, direction);
  assert.equal(event.resolutionStatus, status);
  assert.equal(event.previousWeightGrams.toString(), previous);
  assert.equal(event.currentWeightGrams.toString(), reading.weightGrams.toString());
  assert.equal(event.deltaWeightGrams.toString(), delta);
  assert.deepEqual(event.candidateCombinations, candidates);
  assert.equal(event.resolvedAt, null);
  assert.ok(event.detectedAt >= reading.measuredAt && event.detectedAt >= reading.receivedAt);
  assert.deepEqual(await prisma.weightReading.findUnique({ where: { readingId: reading.readingId } }),
    { ...reading, processingStatus: 'processed' });
  const after = await snapshotApplicationRows(guard);
  const withoutReading = (rows) => rows.filter((row) => JSON.parse(row).reading_id !== reading.readingId);
  const withoutEvent = after.weight_events.filter((row) => JSON.parse(row).weight_event_id !== event.weightEventId);
  assert.deepEqual({ ...after, weight_events: withoutEvent, weight_readings: withoutReading(after.weight_readings) },
    { ...before, weight_readings: withoutReading(before.weight_readings) });
  return event;
}

test('complete individual-versus-pair ambiguity records all exact physical-copy candidates once', async (t) => {
  await addCopy(20, '350.125');
  await addCopy(21, 450);
  await addCopy(22, '800.125');
  const reading = await addReading(local, 11, '699.875');
  await prisma.section.update({ where: { sectionId: local }, data: {
    currentWeightGrams: 777, weightMeasuredAt: new Date(reading.measuredAt.getTime() + 1000),
  } });
  const before = await snapshotApplicationRows(guard);
  t.mock.timers.enable({ apis: ['setInterval'] });
  const [first, second] = await Promise.all([subscribe(t), subscribe(t)]);
  const recording = Promise.all(Array.from({ length: 5 }, () => record(reading)));
  const frame = await first.read();
  const [item] = await pending();
  assert.equal(item.type, 'weight_event');
  assert.deepEqual(item.candidateCombinations, [[candidate(20), candidate(21)], [candidate(22)]]);
  assert.equal(await readResolutionRequiredFrame(second, item), frame);
  const results = await recording;
  const result = results.find(({ outcome }) => outcome === 'recorded');
  const event = await verifyEvent(reading, result, {
    direction: 'removal', status: 'awaiting_candidate_selection', delta: '-800.125',
    candidates: [[candidate(20), candidate(21)], [candidate(22)]],
  }, before);
  assert.equal(item.weightEventId, event.weightEventId);
  for (const duplicate of results.filter((item) => item !== result)) {
    assert.deepEqual(duplicate, { ...result, outcome: 'already_recorded' });
  }
  await assertNoWrite(reading, { ...result, outcome: 'already_recorded' });
  const snapshot = await snapshotApplicationRows(guard);
  const replay = await fetch(`${origin()}/api/v1/devices/${reading.deviceId}/readings`, {
    method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      readingId: reading.deviceMessageId, deviceId: reading.deviceId, sectionId: local, sensorId: reading.sensorId,
      weightGrams: 699.875, stable: true, sequence: Number(reading.sequence), measuredAt: reading.measuredAt.toISOString(),
    }),
  });
  assert.equal(replay.status, 200);
  assert.equal((await replay.json()).readingId, reading.readingId);
  assert.deepEqual(await snapshotApplicationRows(guard), snapshot);
  const section = await prisma.section.findUniqueOrThrow({ where: { sectionId: local } });
  assert.equal(section.currentWeightGrams.toString(), '777');
  assert.equal(section.baselineWeightGrams.toString(), '1500');
  assert.equal(section.requiresReconciliation, false);
  t.diagnostic(JSON.stringify({ unresolvedEvidence: event, results, observation: section.currentWeightGrams,
    baseline: section.baselineWeightGrams }));

  await prisma.weightEvent.update({ where: { weightEventId: result.weightEventId }, data: {
    candidateCombinations: [[candidate(20)]],
  } });
  await assertNoWrite(reading, { outcome: 'blocked', reason: 'EXISTING_UNRESOLVED_EVENT_INCONSISTENT' });
  await assertQuiet(t, first, second);
  t.diagnostic(JSON.stringify({ unresolvedSseEvidence: { scenario: 'ambiguous removal', frame, pending: item } }));
});

test('a healthy stream observes unresolved events while measurements and device health update silently', async (t) => {
  await addCopy(20, 350);
  await addCopy(21, 350);
  t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: baselineAt.getTime() + 1000 });
  const stream = await subscribe(t);
  const auth = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
  const sectionState = async () => {
    const response = await fetch(`${origin()}/api/v1/sections/${local}`);
    assert.equal(response.status, 200);
    return response.json();
  };
  async function ingest(sequence, weightGrams) {
    const measuredAt = new Date().toISOString();
    const response = await fetch(`${origin()}/api/v1/devices/${id(5)}/readings`, {
      method: 'POST', headers: auth,
      body: JSON.stringify({
        readingId: `telemetry-${sequence}`, deviceId: id(5), sectionId: local, sensorId: 'scale-a',
        weightGrams, stable: true, sequence, measuredAt,
      }),
    });
    assert.equal(response.status, 201);
    const receipt = await response.json();
    assert.equal(receipt.processingStatus, 'queued');
    const state = await sectionState();
    assert.equal(state.currentWeightGrams, weightGrams);
    assert.equal(state.weightMeasuredAt, measuredAt);
    assert.ok(state.copies.every(({ status }) => status === 'available'));
    return prisma.weightReading.findUniqueOrThrow({ where: { readingId: receipt.readingId } });
  }

  const insignificance = await ingest(11, 1498);
  await assertQuiet(t, stream);
  const noChange = await processWeightQueue({ sectionIds: [local] });
  assert.deepEqual(noChange.processed.map(({ readingId, outcome }) => [readingId, outcome]),
    [[insignificance.readingId, 'no_change']]);
  assert.equal((await sectionState()).currentWeightGrams, 1498);
  await assertQuiet(t, stream);

  const reading = await ingest(12, 1150);
  await assertQuiet(t, stream);
  const before = await snapshotApplicationRows(guard);
  const event = await verifyEvent(reading, await record(reading), {
    direction: 'removal', status: 'awaiting_candidate_selection', delta: '-350',
    candidates: [[candidate(20)], [candidate(21)]],
  }, before);
  await readResolutionRequiredFrame(stream, event);
  const later = await ingest(13, 800);
  assert.equal(later.processingStatus, 'queued');
  const section = await prisma.section.findUniqueOrThrow({ where: { sectionId: local } });
  assert.equal(section.currentWeightGrams.toString(), '800');
  assert.equal(section.baselineWeightGrams.toString(), '1500');
  const matched = await prisma.$transaction((transaction) => matchQueuedWeightReading(transaction, options(later)));
  assert.equal(matched.reason, 'WEIGHT_EVENT_UNRESOLVED');
  await assertNoWrite(later, { outcome: 'blocked', reason: 'WEIGHT_EVENT_UNRESOLVED' });
  assert.equal(await prisma.weightEvent.count(), 1);
  await assertQuiet(t, stream);

  const beforeHeartbeat = (await sectionState()).devices.weightSensor;
  assert.equal(beforeHeartbeat.lastSeenAt, null);
  assert.equal(beforeHeartbeat.effectiveStatus, 'offline');
  const receivedAt = new Date();
  const heartbeat = await fetch(`${origin()}/api/v1/devices/${id(5)}/heartbeat`, {
    method: 'POST', headers: auth,
    body: JSON.stringify({ deviceId: id(5), reportedAt: receivedAt.toISOString(), status: 'error' }),
  });
  assert.equal(heartbeat.status, 200);
  await heartbeat.json();
  const fresh = (await sectionState()).devices.weightSensor;
  assert.deepEqual(fresh, { status: 'error', effectiveStatus: 'error', lastSeenAt: receivedAt.toISOString() });
  await assertQuiet(t, stream);
  t.mock.timers.setTime(receivedAt.getTime() + 30_000);
  assert.deepEqual((await sectionState()).devices.weightSensor, fresh);
  t.mock.timers.setTime(receivedAt.getTime() + 30_001);
  const expired = (await sectionState()).devices.weightSensor;
  assert.deepEqual(expired, { ...fresh, effectiveStatus: 'offline' });
  await assertQuiet(t, stream);
  t.diagnostic(JSON.stringify({ telemetrySseEvidence: {
    weights: [1498, 1150, 800], queuedTimestamp: later.measuredAt, beforeHeartbeat, fresh, expired,
  } }));
});

for (const [direction, measured, delta] of [['removal', 1350, '-150'], ['return', 1650, '150']]) {
  test(`complete unmatched ${direction} records an empty candidate array`, async (t) => {
    const reading = await addReading(local, 11, measured);
    const before = await snapshotApplicationRows(guard);
    t.mock.timers.enable({ apis: ['setInterval'] });
    const stream = await subscribe(t);
    const event = await verifyEvent(reading, await record(reading), {
      direction, status: 'unmatched', delta, candidates: [],
    }, before);
    await assertCommittedFrame(t, stream, event);
    const items = await pending();
    assert.deepEqual(items.map(({ weightEventId, candidateCombinations }) => [weightEventId, candidateCombinations]),
      direction === 'removal' ? [[event.weightEventId, []]] : []);
    if (direction === 'removal') await assertSelectionUnavailable(t, stream, event);
  });
}

for (const [label, localWeight, foreignWeight, returnedGrams, candidates] of [
  ['wrong-section', null, 350, 350, [[candidate(21, foreign)]]],
  ['mixed-section', 350, 450, 800, [[candidate(20, local), candidate(21, foreign)]]],
  ['ambiguous local versus foreign', 350, 352, 350, [[candidate(20, local, '350')], [candidate(21, foreign, '352')]]],
]) {
  test(`${label} return persists source section evidence for admin review without changing loans`, async (t) => {
    if (localWeight) {
      await addCopy(20, localWeight);
      await remove(local, 1500 - localWeight);
    }
    await addCopy(21, foreignWeight, foreign);
    await remove(foreign, 1500 - foreignWeight);
    const previous = 1500 - (localWeight ?? 0);
    const reading = await addReading(local, localWeight ? 12 : 11, previous + returnedGrams);
    const before = await snapshotApplicationRows(guard);
    t.mock.timers.enable({ apis: ['setInterval'] });
    const stream = await subscribe(t);
    const event = await verifyEvent(reading, await record(reading), {
      direction: 'return', status: 'awaiting_admin_resolution', previous: String(previous),
      delta: String(returnedGrams), candidates,
    }, before);
    await assertCommittedFrame(t, stream, event);
    assert.ok((await pending()).every(({ weightEventId }) => weightEventId !== event.weightEventId));
    t.diagnostic(JSON.stringify({ unresolvedEvidence: event }));
  });
}

for (const [label, count, measured, limit] of [
  ['state budget', 24, 250, 'STATE_LIMIT'], ['retained candidate limit', 12, 900, 'COMBINATION_LIMIT'],
]) {
  test(`incomplete search at the ${label} retains no selectable candidate evidence`, async (t) => {
    await prisma.bookCopy.createMany({ data: Array.from({ length: count }, (_, n) =>
      ({ copyId: id(30 + n), bookId, sectionId: local, registeredWeight: 100 })) });
    const reading = await addReading(local, 11, measured);
    const before = await snapshotApplicationRows(guard);
    const result = await prisma.$transaction((transaction) => matchQueuedWeightReading(transaction, options(reading)));
    assert.equal(result.reason, limit);
    if (limit === 'COMBINATION_LIMIT') assert.equal(result.combinations.length, 64);
    t.mock.timers.enable({ apis: ['setInterval'] });
    const stream = await subscribe(t);
    const event = await verifyEvent(reading, await record(reading), {
      direction: 'removal', status: 'awaiting_admin_resolution', delta: String(measured - 1500), candidates: [],
    }, before);
    await assertCommittedFrame(t, stream, event);
    assert.deepEqual((await pending())[0].candidateCombinations, []);
    await assertSelectionUnavailable(t, stream, event);
  });
}

test('one retained match after search exhaustion cannot resolve a removal', async (t) => {
  await addCopy(20, 1250);
  await prisma.bookCopy.createMany({ data: Array.from({ length: 23 }, (_, index) => ({
    copyId: id(30 + index), bookId, sectionId: local, registeredWeight: 100,
  })) });
  const reading = await addReading(local, 11, 250);
  const snapshot = await snapshotApplicationRows(guard);
  const match = await prisma.$transaction((transaction) => matchQueuedWeightReading(transaction, options(reading)));
  assert.equal(match.searchComplete, false);
  assert.equal(match.reason, 'STATE_LIMIT');
  assert.deepEqual(match.combinations.map(({ copyIds }) => copyIds), [[id(20)]]);
  assert.deepEqual(await resolveUniqueRemoval(options(reading)), { outcome: 'search_limit_exceeded', reason: 'STATE_LIMIT' });
  assert.deepEqual(await snapshotApplicationRows(guard), snapshot);

  t.mock.timers.enable({ apis: ['setInterval'] });
  const stream = await subscribe(t);
  const event = await verifyEvent(reading, await record(reading), {
    direction: 'removal', status: 'awaiting_admin_resolution', delta: '-1250', candidates: [],
  }, snapshot);
  await assertCommittedFrame(t, stream, event);
  assert.deepEqual((await pending())[0].candidateCombinations, []);
});

test('invalid configuration, baseline, registration, reading order and insignificant changes block without writes', async (t) => {
  const reading = await addReading(local, 11, 1350);
  const later = await addReading(local, 12, 1000);
  t.mock.timers.enable({ apis: ['setInterval'] });
  const stream = await subscribe(t);
  await assertNoWrite(later, { outcome: 'blocked', reason: 'EARLIER_READING_QUEUED' });
  await assertNoWrite(reading, { outcome: 'blocked', reason: 'MATCH_TOLERANCE_INVALID' }, { matchingToleranceGrams: '-1' });
  await prisma.weightReading.update({ where: { readingId: reading.readingId }, data: { stable: false } });
  await assertNoWrite(reading, { outcome: 'blocked', reason: 'READING_INELIGIBLE' });
  await prisma.weightReading.update({ where: { readingId: reading.readingId }, data: { stable: true } });
  await prisma.section.update({ where: { sectionId: local }, data: {
    baselineWeightGrams: null, baselineVerifiedAt: null, baselineReadingId: null, requiresReconciliation: true,
  } });
  await assertNoWrite(reading, { outcome: 'blocked', reason: 'BASELINE_MISSING' });
  await prisma.section.update({ where: { sectionId: local }, data: {
    baselineWeightGrams: 1499, baselineVerifiedAt: baselineAt, baselineReadingId: id(7), requiresReconciliation: false,
  } });
  await assertNoWrite(reading, { outcome: 'blocked', reason: 'BASELINE_INVALID' });
  await prisma.section.update({ where: { sectionId: local }, data: { baselineWeightGrams: 1500 } });
  const registration = await prisma.registrationSession.create({ data: { sectionId: local, adminId, bookId } });
  await assertNoWrite(reading, { outcome: 'blocked', reason: 'REGISTRATION_ACTIVE' });
  await prisma.registrationSession.delete({ where: { registrationId: registration.registrationId } });
  await prisma.weightReading.update({ where: { readingId: reading.readingId }, data: { weightGrams: 1496 } });
  await assertNoWrite(reading, { outcome: 'blocked', reason: 'NO_MEANINGFUL_CHANGE' });
  await assertQuiet(t, stream);
});

test('inconsistent inventory and valid unique matches are not recorded as unresolved candidates', async (t) => {
  const copy = await addCopy(20, 350);
  const reading = await addReading(local, 11, 1150);
  t.mock.timers.enable({ apis: ['setInterval'] });
  const stream = await subscribe(t);
  await assertNoWrite(reading, { outcome: 'deferred', reason: 'UNIQUE_MATCH_REQUIRES_RESOLUTION' });
  await prisma.bookCopy.update({ where: { copyId: copy.copyId }, data: { status: 'borrowed' } });
  await assertNoWrite(reading, { outcome: 'blocked', reason: 'INVENTORY_INCONSISTENT' });
  await assertQuiet(t, stream);
});

test('future-skewed measurement defers until server time can record it', async (t) => {
  const reading = await addReading(local, 11, 1350, { receivedAt: baselineAt });
  t.mock.timers.enable({ apis: ['Date'], now: baselineAt });
  await assertNoWrite(reading, { outcome: 'deferred', reason: 'READING_TIME_NOT_REACHED' });
  t.mock.timers.setTime(reading.measuredAt.getTime());
  const result = await record(reading);
  assert.equal(result.outcome, 'recorded');
  const event = await prisma.weightEvent.findUniqueOrThrow({ where: { weightEventId: result.weightEventId } });
  assert.deepEqual(event.detectedAt, reading.measuredAt);
});

test('advisory lock contention defers safely', async (t) => {
  const reading = await addReading(local, 11, 1350);
  t.mock.timers.enable({ apis: ['setInterval'] });
  const stream = await subscribe(t);
  const client = await connectClient(testUrlString);
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(170024, 5)');
    await assertNoWrite(reading, { outcome: 'deferred', reason: 'RESOLUTION_LOCK_BUSY' });
  } finally {
    await client.query('ROLLBACK');
    await client.end();
  }
  await assertQuiet(t, stream);
});

test('a late reading update failure rolls back the unresolved event without publishing and permits retry', async (t) => {
  const reading = await addReading(local, 11, 1350);
  t.mock.timers.enable({ apis: ['setInterval'] });
  const stream = await subscribe(t);
  const before = await snapshotApplicationRows(guard);
  const client = await connectClient(testUrlString);
  try {
    await client.query(`
      ALTER TABLE weight_readings ADD CONSTRAINT unresolved_test_reject_processing
      CHECK (device_message_id <> 'reading-11' OR processing_status <> 'processed') NOT VALID
    `);
    try {
      await assert.rejects(record(reading), /unresolved_test_reject_processing/);
      assert.deepEqual(await snapshotApplicationRows(guard), before);
    } finally {
      await client.query('ALTER TABLE weight_readings DROP CONSTRAINT unresolved_test_reject_processing');
    }
  } finally {
    await client.end();
  }
  await assertQuiet(t, stream);
  const event = await verifyEvent(reading, await record(reading), {
    direction: 'removal', status: 'unmatched', delta: '-150', candidates: [],
  }, before);
  await assertCommittedFrame(t, stream, event);
});

test('the unresolved-event publisher rejects invalid IDs, directions and status combinations', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const stream = await subscribe(t);
  const valid = { weightEventId: id(90), sectionId: local, direction: 'removal', resolutionStatus: 'awaiting_candidate_selection' };
  for (const invalid of [{ weightEventId: 'invalid' }, { sectionId: null }, { direction: 'other' },
    { direction: 'return' }, { resolutionStatus: 'resolved' }]) {
    publishWeightEventResolutionRequired({ ...valid, ...invalid });
  }
  await assertQuiet(t, stream);
});
