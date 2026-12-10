import assert from 'node:assert/strict';
import { once } from 'node:events';
import { after, before, beforeEach, test } from 'node:test';
import { resolveUniqueRemoval } from '../../src/services/weight-resolution.service.js';
import {
  connectClient, countApplicationRows, snapshotApplicationRows, testUrlString, verifyTestDatabase,
} from './test-database.js';

const guard = await verifyTestDatabase();
process.env.DATABASE_URL = testUrlString;
const { app } = await import('../../src/app.js');
const { prisma, disconnectDatabase } = await import('../../src/config/database.js');
const id = (n) => `7a000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const sectionId = id(3), sensorId = id(5), baselineReadingId = id(6), bookId = id(7), adminId = id(8);
const baselineAt = new Date('2026-01-02T03:04:05.000Z');
const baseline = {
  baselineWeightGrams: '1400', baselineReadingId, baselineVerifiedAt: baselineAt,
  currentWeightGrams: '1400', weightMeasuredAt: baselineAt, requiresReconciliation: false,
};
let fixturesCreated = false;
let http;

function readingData(sequence, weightGrams, extra = {}) {
  const measuredAt = new Date(baselineAt.getTime() + (sequence - 10) * 1000);
  return {
    deviceId: sensorId, sectionId, sensorId: 'removal-scale', deviceMessageId: `reading-${sequence}`,
    weightGrams, stable: true, sequence: BigInt(sequence), measuredAt, receivedAt: measuredAt,
    processingStatus: 'queued', ...extra,
  };
}

function addReading(sequence, weightGrams, extra) {
  return prisma.weightReading.create({ data: readingData(sequence, weightGrams, extra) });
}

function addCopy(n, registeredWeight, extra = {}) {
  return prisma.bookCopy.create({ data: { copyId: id(n), bookId, sectionId, registeredWeight, ...extra } });
}

function resolve(reading) {
  return resolveUniqueRemoval({ sectionId, readingId: reading.readingId, noiseToleranceGrams: '5', matchingToleranceGrams: '5' });
}

function readSection() {
  return prisma.section.findUniqueOrThrow({ where: { sectionId } });
}

async function resetFixtures() {
  await prisma.$transaction([
    prisma.borrowing.deleteMany({ where: { copy: { sectionId } } }),
    prisma.weightEventCopy.deleteMany({ where: { weightEvent: { sectionId } } }),
    prisma.weightEvent.deleteMany({ where: { sectionId } }),
    prisma.registrationSession.deleteMany({ where: { sectionId } }),
    prisma.section.update({ where: { sectionId }, data: baseline }),
    prisma.weightReading.deleteMany({ where: { sectionId, readingId: { not: baselineReadingId } } }),
    prisma.bookCopy.deleteMany({ where: { sectionId } }),
    prisma.weightReading.update({ where: { readingId: baselineReadingId }, data: { weightGrams: '1400' } }),
  ]);
}

before(async () => {
  await prisma.$transaction(async (tx) => {
    await tx.bookcase.create({ data: { bookcaseId: id(1), name: 'Removal fixture' } });
    await tx.shelf.create({ data: { shelfId: id(2), bookcaseId: id(1), shelfNumber: 1 } });
    await tx.section.createMany({ data: [
      { sectionId, shelfId: id(2), position: 1, side: 'left' },
      { sectionId: id(4), shelfId: id(2), position: 2, side: 'right' },
    ] });
    await tx.device.create({ data: {
      deviceId: sensorId, sectionId, type: 'weight_sensor', sensorId: 'removal-scale', hardwareAddress: 'removed-fixture-sensor',
    } });
    await tx.weightReading.create({ data: readingData(10, '1400', { readingId: baselineReadingId, processingStatus: 'processed' }) });
    await tx.section.update({ where: { sectionId }, data: baseline });
    await tx.book.create({ data: { bookId, title: 'Removal fixture', author: 'Test' } });
    await tx.admin.create({ data: { adminId, email: 'removal@example.test', passwordHash: 'fixture-only' } });
  });
  fixturesCreated = true;
  http = app.listen(0, '127.0.0.1');
  await once(http, 'listening');
});

beforeEach(resetFixtures);

after(async () => {
  try {
    if (http?.listening) await new Promise((resolve) => http.close(resolve));
    if (fixturesCreated) {
      await resetFixtures();
      await prisma.$transaction([
        prisma.section.update({ where: { sectionId }, data: {
          baselineWeightGrams: null, baselineVerifiedAt: null, baselineReadingId: null, requiresReconciliation: true,
        } }),
        prisma.weightReading.delete({ where: { readingId: baselineReadingId } }),
        prisma.device.delete({ where: { deviceId: sensorId } }),
        prisma.section.deleteMany({ where: { sectionId: { in: [sectionId, id(4)] } } }),
        prisma.shelf.delete({ where: { shelfId: id(2) } }),
        prisma.bookcase.delete({ where: { bookcaseId: id(1) } }),
        prisma.book.delete({ where: { bookId } }),
        prisma.admin.delete({ where: { adminId } }),
      ]);
    }
    assert.ok(Object.values(await countApplicationRows(guard)).every((count) => count === 0));
  } finally {
    try { await disconnectDatabase(); } finally { await guard.end(); }
  }
});

async function assertNoWrite(reading, expected) {
  const before = await snapshotApplicationRows(guard);
  assert.deepEqual(await resolve(reading), expected);
  assert.deepEqual(await snapshotApplicationRows(guard), before);
}

async function verifyRemoval(reading, { outcome, weightEventId, copyIds }, previous, measured, delta) {
  assert.equal(outcome, 'resolved');
  const event = await prisma.weightEvent.findUniqueOrThrow({
    where: { weightEventId }, include: { copies: true, removalBorrowings: true },
  });
  assert.equal(event.readingId, reading.readingId);
  assert.equal(event.sectionId, sectionId);
  assert.equal(event.direction, 'removal');
  assert.equal(event.resolutionStatus, 'resolved');
  assert.equal(event.previousWeightGrams.toString(), previous);
  assert.equal(event.currentWeightGrams.toString(), measured);
  assert.equal(event.deltaWeightGrams.toString(), delta);
  assert.deepEqual(event.candidateCombinations, [copyIds.map((copyId) => ({ copyId, bookId, title: 'Removal fixture' }))]);
  assert.deepEqual(event.detectedAt, event.resolvedAt);
  assert.ok(event.resolvedAt >= reading.receivedAt && event.resolvedAt >= reading.measuredAt);
  assert.deepEqual(event.copies.map(({ copyId }) => copyId).sort(), copyIds);
  assert.deepEqual(event.removalBorrowings.map(({ copyId }) => copyId).sort(), copyIds);
  for (const loan of event.removalBorrowings) {
    assert.equal(loan.removalEventId, weightEventId);
    assert.equal(loan.lifecycleStatus, 'awaiting_borrower_name');
    assert.deepEqual(loan.removedAt, reading.measuredAt);
    for (const field of ['borrowerName', 'confirmedAt', 'returnedAt', 'returnEventId']) {
      assert.equal(loan[field], null);
    }
  }
  const copies = await prisma.bookCopy.findMany({ where: { copyId: { in: copyIds } } });
  assert.ok(copies.every((copy) => copy.sectionId === sectionId && copy.status === 'awaiting_borrower_name'));
  const selected = await prisma.weightReading.findUniqueOrThrow({ where: { readingId: reading.readingId } });
  assert.deepEqual(selected, { ...reading, processingStatus: 'processed' });
  const updated = await readSection();
  assert.equal(updated.baselineWeightGrams.toString(), measured);
  assert.equal(updated.baselineReadingId, reading.readingId);
  assert.deepEqual(updated.baselineVerifiedAt, event.resolvedAt);
  assert.equal(updated.requiresReconciliation, false);
  return event;
}

test('one removal preserves a newer observation and exposes consistent public inventory', async (t) => {
  const removed = await addCopy(20, 350);
  const remaining = await addCopy(21, 450);
  await addCopy(22, 600);
  const reading = await addReading(11, '1049.875');
  const later = await addReading(12, '599.875');
  const before = await readSection();
  await prisma.section.update({ where: { sectionId }, data: {
    currentWeightGrams: later.weightGrams, weightMeasuredAt: later.measuredAt,
  } });

  const result = await resolve(reading);
  assert.deepEqual(result.copyIds, [removed.copyId]);
  const event = await verifyRemoval(reading, result, '1400', '1049.875', '-350.125');
  let updated = await readSection();
  assert.equal(updated.currentWeightGrams.toString(), '599.875');
  assert.deepEqual(updated.weightMeasuredAt, later.measuredAt);
  assert.deepEqual(await prisma.bookCopy.findUnique({ where: { copyId: remaining.copyId } }), remaining);
  assert.deepEqual(await prisma.bookCopy.findUnique({ where: { copyId: removed.copyId } }),
    { ...removed, status: 'awaiting_borrower_name' });
  assert.deepEqual(await prisma.weightReading.findUnique({ where: { readingId: later.readingId } }), later);

  const base = `http://127.0.0.1:${http.address().port}/api/v1`;
  async function get(path) {
    const response = await fetch(base + path);
    assert.equal(response.status, 200);
    return response.json();
  }
  const includesPending = (copies) => copies.some(({ copyId, status }) =>
    copyId === removed.copyId && status === 'awaiting_borrower_name');
  const book = (await get('/books')).items[0];
  assert.equal(book.availability.availableCopies, 2);
  assert.ok(includesPending(book.copies));
  assert.equal((await get(`/books/${bookId}`)).bookId, bookId);
  assert.ok(includesPending((await get(`/books/${bookId}/copies`)).items));
  assert.ok(includesPending((await get('/copies')).items));
  assert.equal((await get(`/copies/${removed.copyId}`)).status, 'awaiting_borrower_name');
  assert.equal((await get(`/copies/${removed.copyId}/location`)).status, 'awaiting_borrower_name');
  assert.ok(includesPending((await get(`/sections/${sectionId}`)).copies));
  assert.ok(includesPending((await get(`/sections/${sectionId}/copies`)).items));
  for (const bookcase of [(await get('/bookcases')).items[0], await get(`/bookcases/${id(1)}`)]) {
    assert.ok(includesPending(bookcase.shelves[0].sections[0].copies));
  }

  const next = await resolve(later);
  assert.deepEqual(next.copyIds, [remaining.copyId]);
  await verifyRemoval(later, next, '1049.875', '599.875', '-450');
  updated = await readSection();
  const beforeRetry = await snapshotApplicationRows(guard);
  assert.deepEqual(await resolve(reading), { ...result, outcome: 'already_resolved' });
  assert.deepEqual(await snapshotApplicationRows(guard), beforeRetry);
  t.diagnostic(JSON.stringify({ removalEvidence: {
    before: before.baselineWeightGrams, afterFirst: event.currentWeightGrams,
    afterSecond: updated.baselineWeightGrams, latest: updated.currentWeightGrams, event,
  } }));
});

test('a concurrent multiple-copy removal produces one event and one pending borrowing per copy', async (t) => {
  const first = await addCopy(20, 350);
  const second = await addCopy(21, 450);
  const unrelated = await addCopy(22, 600);
  const reading = await addReading(11, 600);
  const results = await Promise.all(Array.from({ length: 5 }, () => resolve(reading)));
  const applied = results.find(({ outcome }) => outcome === 'resolved');
  assert.ok(applied);
  assert.equal(results.filter(({ outcome }) => outcome === 'resolved').length, 1);
  assert.deepEqual(applied.copyIds, [first.copyId, second.copyId]);
  for (const result of results.filter((result) => result !== applied)) {
    assert.deepEqual(result, { ...applied, outcome: 'already_resolved' });
  }
  const event = await verifyRemoval(reading, applied, '1400', '600', '-800');
  assert.deepEqual(await prisma.bookCopy.findUnique({ where: { copyId: unrelated.copyId } }), unrelated);
  assert.equal(await prisma.weightEvent.count(), 1);
  assert.equal(await prisma.weightEventCopy.count(), 2);
  assert.equal(await prisma.borrowing.count(), 2);
  t.diagnostic(JSON.stringify({ removalEvidence: { concurrentOutcomes: results.map(({ outcome }) => outcome), event } }));
});

test('a repeat with missing historical borrowing is blocked instead of acknowledged', async () => {
  await addCopy(20, 350);
  const reading = await addReading(11, 1050);
  const result = await resolve(reading);
  assert.equal(result.outcome, 'resolved');
  await prisma.borrowing.deleteMany({ where: { removalEventId: result.weightEventId } });
  await assertNoWrite(reading, { outcome: 'blocked', reason: 'EXISTING_REMOVAL_INCONSISTENT' });
});

test('a conflicting open borrowing blocks resolution and is never duplicated', async () => {
  const copy = await addCopy(20, 350);
  const older = await addReading(9, 1400, { processingStatus: 'processed' });
  const original = await prisma.weightEvent.create({
    data: {
      readingId: older.readingId, sectionId, previousWeightGrams: 1750, currentWeightGrams: 1400,
      deltaWeightGrams: -350, direction: 'removal', resolutionStatus: 'resolved',
      detectedAt: older.receivedAt, resolvedAt: older.receivedAt,
    },
  });
  await prisma.borrowing.create({
    data: { copyId: copy.copyId, removalEventId: original.weightEventId, removedAt: older.measuredAt },
  });
  const reading = await addReading(11, 1050);
  await assertNoWrite(reading, { outcome: 'blocked', reason: 'INVENTORY_INCONSISTENT' });
  assert.equal(await prisma.borrowing.count({ where: { copyId: copy.copyId, returnedAt: null } }), 1);
});

test('ambiguous, unmatched, incomplete, return and insignificant results leave records unchanged', async () => {
  await addCopy(20, 350);
  await addCopy(21, 450);
  await addCopy(22, 800);
  const reading = await addReading(11, 600);
  await assertNoWrite(reading, { outcome: 'ambiguous', reason: 'REMOVAL_NOT_UNIQUE' });
  await prisma.weightReading.update({ where: { readingId: reading.readingId }, data: { weightGrams: 1240 } });
  await assertNoWrite(reading, { outcome: 'unmatched', reason: 'REMOVAL_NOT_UNIQUE' });
  await prisma.weightReading.update({ where: { readingId: reading.readingId }, data: { weightGrams: 1396 } });
  await assertNoWrite(reading, { outcome: 'blocked', reason: 'NO_MEANINGFUL_CHANGE' });
  await prisma.weightReading.update({ where: { readingId: reading.readingId }, data: { weightGrams: 1750 } });
  await assertNoWrite(reading, { outcome: 'deferred', reason: 'RETURN_NOT_IMPLEMENTED' });
  await prisma.bookCopy.createMany({ data: Array.from({ length: 22 }, (_, n) => ({
    copyId: id(30 + n), bookId, sectionId, registeredWeight: 900,
  })) });
  await prisma.weightReading.update({ where: { readingId: reading.readingId }, data: { weightGrams: 1050 } });
  await assertNoWrite(reading, { outcome: 'search_limit_exceeded', reason: 'CANDIDATE_LIMIT' });
});

test('baseline, reconciliation, registration, unresolved events and reading order remain gates', async () => {
  await addCopy(20, 350);
  const reading = await addReading(11, 1050);
  const later = await addReading(12, 700);
  await assertNoWrite(later, { outcome: 'blocked', reason: 'EARLIER_READING_QUEUED' });
  await prisma.section.update({ where: { sectionId }, data: {
    baselineWeightGrams: null, baselineReadingId: null, baselineVerifiedAt: null, requiresReconciliation: true,
  } });
  await assertNoWrite(reading, { outcome: 'blocked', reason: 'BASELINE_MISSING' });
  await prisma.section.update({ where: { sectionId }, data: { ...baseline, baselineWeightGrams: '1399' } });
  await assertNoWrite(reading, { outcome: 'blocked', reason: 'BASELINE_INVALID' });
  await prisma.section.update({ where: { sectionId }, data: { ...baseline, requiresReconciliation: true } });
  await assertNoWrite(reading, { outcome: 'blocked', reason: 'RECONCILIATION_REQUIRED' });
  await prisma.section.update({ where: { sectionId }, data: baseline });
  const registration = await prisma.registrationSession.create({
    data: { sectionId, bookId, adminId, createdAt: baselineAt },
  });
  await assertNoWrite(reading, { outcome: 'blocked', reason: 'REGISTRATION_ACTIVE' });
  await prisma.registrationSession.update({ where: { registrationId: registration.registrationId }, data: {
    state: 'failed', failedAt: reading.receivedAt, beforeReadingId: reading.readingId, beforeWeightGrams: reading.weightGrams,
  } });
  await assertNoWrite(reading, { outcome: 'blocked', reason: 'REGISTRATION_READING' });
  const older = await addReading(9, 1400, { processingStatus: 'review_required' });
  await prisma.weightEvent.create({
    data: {
      readingId: older.readingId, sectionId, previousWeightGrams: 1750, currentWeightGrams: 1400,
      deltaWeightGrams: -350, direction: 'removal', resolutionStatus: 'unmatched', detectedAt: older.receivedAt,
    },
  });
  await assertNoWrite(reading, { outcome: 'blocked', reason: 'WEIGHT_EVENT_UNRESOLVED' });
});

test('a future-skewed reading defers without using a fabricated baseline verification time', async (t) => {
  await addCopy(20, 350);
  const reading = await addReading(11, 1050, { receivedAt: baselineAt });
  t.mock.timers.enable({ apis: ['Date'], now: baselineAt });
  await assertNoWrite(reading, { outcome: 'deferred', reason: 'READING_TIME_NOT_REACHED' });
  t.mock.timers.setTime(reading.measuredAt.getTime());
  const result = await resolve(reading);
  await verifyRemoval(reading, result, '1400', '1050', '-350');
  assert.deepEqual((await readSection()).baselineVerifiedAt, reading.measuredAt);
});

test('a non-winning copy locked by another writer defers the entire candidate set', async () => {
  await addCopy(20, 350);
  const other = await addCopy(21, 450);
  const reading = await addReading(11, 1050);
  const client = await connectClient(testUrlString);
  try {
    await client.query('BEGIN');
    await client.query('SELECT copy_id FROM book_copies WHERE copy_id = $1 FOR SHARE', [other.copyId]);
    await assertNoWrite(reading, { outcome: 'deferred', reason: 'INVENTORY_LOCK_BUSY' });
  } finally {
    await client.query('ROLLBACK');
    await client.end();
  }
  assert.deepEqual((await resolve(reading)).copyIds, [id(20)]);
});

test('a late section update failure rolls back the event, associations, loans, statuses and baseline', async () => {
  await addCopy(20, 350);
  await addCopy(21, 450);
  const reading = await addReading(11, 600);
  const before = await snapshotApplicationRows(guard);
  const client = await connectClient(testUrlString);
  try {
    await client.query('ALTER TABLE sections ADD CONSTRAINT removal_test_reject_baseline CHECK (baseline_weight_g IS DISTINCT FROM 600)');
    try {
      await assert.rejects(resolve(reading), /removal_test_reject_baseline/);
      assert.deepEqual(await snapshotApplicationRows(guard), before);
    } finally {
      await client.query('ALTER TABLE sections DROP CONSTRAINT removal_test_reject_baseline');
    }
  } finally {
    await client.end();
  }
  const result = await resolve(reading);
  assert.deepEqual(result.copyIds, [id(20), id(21)]);
});
