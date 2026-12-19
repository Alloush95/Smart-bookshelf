import assert from 'node:assert/strict';
import { after, before, beforeEach, test } from 'node:test';
import { matchQueuedWeightReading } from '../../src/services/weight-matching.service.js';
import { countApplicationRows, snapshotApplicationRows, testUrlString, verifyTestDatabase } from './test-database.js';

const guard = await verifyTestDatabase();
process.env.DATABASE_URL = testUrlString;
const { prisma, disconnectDatabase } = await import('../../src/config/database.js');
const id = (n) => `79000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const local = id(3), foreign = id(4), localSensor = id(5), foreignSensor = id(6);
const baselineReadingId = id(7), bookId = id(8), adminId = id(9);
const baselineAt = new Date('2026-01-02T03:04:05.000Z');
const earlierAt = new Date(baselineAt.getTime() - 10_000);
let fixturesCreated = false;

function readingData(weightGrams, extra) {
  const measuredAt = new Date(baselineAt.getTime() + 1000);
  return {
    deviceId: localSensor, sectionId: local, sensorId: 'scale-a',
    deviceMessageId: 'observation', weightGrams, stable: true,
    sequence: 11n, measuredAt, receivedAt: measuredAt, processingStatus: 'queued', ...extra,
  };
}

async function observe(deltaGrams) {
  return prisma.weightReading.create({ data: readingData(String(1500 + deltaGrams)) });
}

async function addCopy(number, weight, extra = {}) {
  return prisma.bookCopy.create({ data: {
    copyId: id(number), bookId, sectionId: local, registeredWeight: weight, ...extra,
  } });
}

async function openBorrowing(copy, lifecycleStatus = 'borrowed', origin = copy.sectionId) {
  const data = origin === local ? { deviceId: localSensor, sensorId: 'scale-a' }
    : { deviceId: foreignSensor, sensorId: 'scale-b' };
  const removalId = origin === local ? id(20) : id(21);
  await prisma.weightEvent.upsert({
    where: { weightEventId: removalId }, update: {},
    create: {
      weightEventId: removalId, section: { connect: { sectionId: origin } },
      previousWeightGrams: 2000, currentWeightGrams: 1500,
      deltaWeightGrams: -500, direction: 'removal', resolutionStatus: 'resolved',
      detectedAt: earlierAt, resolvedAt: earlierAt,
      reading: { create: readingData('1500', {
        ...data, sectionId: origin, deviceMessageId: 'previous-removal', sequence: 9n,
        measuredAt: earlierAt, receivedAt: earlierAt, processingStatus: 'processed',
      }) },
    },
  });
  await prisma.weightEventCopy.create({ data: { weightEventId: removalId, copyId: copy.copyId } });
  return prisma.borrowing.create({ data: {
    copyId: copy.copyId, removalEventId: removalId, lifecycleStatus, removedAt: earlierAt,
    ...(lifecycleStatus === 'borrowed' && { borrowerName: 'Private fixture name', confirmedAt: earlierAt }),
  } });
}

function match(reading, options = {}) {
  return prisma.$transaction((transaction) => matchQueuedWeightReading(transaction, {
    sectionId: local, readingId: reading.readingId, noiseToleranceGrams: '5',
    matchingToleranceGrams: '5', ...options,
  }));
}

async function resetFixtures() {
  await prisma.$transaction([
    prisma.borrowing.deleteMany({ where: { copy: { bookId } } }),
    prisma.weightEventCopy.deleteMany({ where: { copy: { bookId } } }),
    prisma.weightEvent.deleteMany({ where: { sectionId: { in: [local, foreign] } } }),
    prisma.registrationSession.deleteMany({ where: { sectionId: local } }),
    prisma.bookCopy.deleteMany({ where: { bookId } }),
    prisma.weightReading.deleteMany({
      where: { deviceId: { in: [localSensor, foreignSensor] }, readingId: { not: baselineReadingId } },
    }),
    prisma.section.update({ where: { sectionId: local }, data: { requiresReconciliation: false } }),
  ]);
}

before(async () => {
  await prisma.$transaction(async (tx) => {
    await tx.bookcase.create({ data: { bookcaseId: id(1), name: 'Matching fixture' } });
    await tx.shelf.create({ data: { shelfId: id(2), bookcaseId: id(1), shelfNumber: 1 } });
    await tx.section.createMany({ data: [
      { sectionId: local, shelfId: id(2), position: 1, side: 'left' },
      { sectionId: foreign, shelfId: id(2), position: 2, side: 'right' },
    ] });
    await tx.device.createMany({ data: [
      { deviceId: localSensor, sectionId: local, type: 'weight_sensor', sensorId: 'scale-a', hardwareAddress: 'match-a' },
      { deviceId: foreignSensor, sectionId: foreign, type: 'weight_sensor', sensorId: 'scale-b', hardwareAddress: 'match-b' },
    ] });
    await tx.weightReading.create({ data: readingData('1500', {
      readingId: baselineReadingId, deviceMessageId: 'baseline', sequence: 10n,
      measuredAt: baselineAt, receivedAt: baselineAt, processingStatus: 'processed',
    }) });
    await tx.section.update({ where: { sectionId: local }, data: {
      baselineWeightGrams: 1500, baselineReadingId, baselineVerifiedAt: baselineAt,
      requiresReconciliation: false, currentWeightGrams: 999, weightMeasuredAt: baselineAt,
    } });
    await tx.book.create({ data: { bookId, title: 'Matching fixture', author: 'Test' } });
    await tx.admin.create({ data: { adminId, email: 'matching@example.test', passwordHash: 'fixture-only' } });
  });
  fixturesCreated = true;
});

beforeEach(resetFixtures);

after(async () => {
  try {
    if (fixturesCreated) {
      await resetFixtures();
      await prisma.$transaction([
        prisma.section.update({ where: { sectionId: local }, data: {
          baselineWeightGrams: null, baselineReadingId: null, baselineVerifiedAt: null, requiresReconciliation: true,
        } }),
        prisma.weightReading.delete({ where: { readingId: baselineReadingId } }),
        prisma.device.deleteMany({ where: { deviceId: { in: [localSensor, foreignSensor] } } }),
        prisma.section.deleteMany({ where: { sectionId: { in: [local, foreign] } } }),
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

test('one selected removal matches two real copies with exact decimal evidence and no mutations', async (t) => {
  await addCopy(30, '350.125');
  await addCopy(31, '449.875');
  await addCopy(32, '600');
  const reading = await observe(-800);
  const before = await snapshotApplicationRows(guard);
  const expected = {
    sectionId: local, readingId: reading.readingId, direction: 'removal', deltaWeightGrams: '-800',
    targetWeightGrams: '800', matchingToleranceGrams: '0',
    outcome: 'unique', searchComplete: true,
    combinations: [{ copyIds: [id(30), id(31)], totalWeightGrams: '800', differenceGrams: '0' }],
  };
  const results = await Promise.all([match(reading, { matchingToleranceGrams: '0' }), match(reading, { matchingToleranceGrams: '0' })]);
  assert.deepEqual(results, [expected, expected]);
  assert.deepEqual(await snapshotApplicationRows(guard), before);
  assert.equal(before.weight_events.length + before.weight_event_copies.length + before.borrowings.length, 0);
  t.diagnostic(JSON.stringify({ matchingEvidence: results[0], recordsUnchanged: true }));
});

test('individual removal excludes archived, borrowed and unrelated copies', async () => {
  const localCopy = await addCopy(30, 350);
  await addCopy(31, 350, { status: 'archived', archivedAt: earlierAt });
  await openBorrowing(await addCopy(32, 350, { status: 'borrowed' }));
  await addCopy(33, 350, { sectionId: foreign });
  const result = await match(await observe(-350));
  assert.equal(result.outcome, 'unique');
  assert.deepEqual(result.combinations.map(({ copyIds }) => copyIds), [[localCopy.copyId]]);
});

test('an available copy with an open borrowing blocks removal instead of yielding a false unique match', async () => {
  await addCopy(30, 350);
  await openBorrowing(await addCopy(31, 400));
  const result = await match(await observe(-350));
  assert.equal(result.outcome, 'blocked');
  assert.equal(result.reason, 'INVENTORY_INCONSISTENT');
});

test('individual and combined removal matches of the same title remain distinct', async () => {
  await addCopy(30, 350);
  await addCopy(31, 450);
  await addCopy(32, 800);
  const result = await match(await observe(-800));
  assert.equal(result.outcome, 'ambiguous');
  assert.deepEqual(result.combinations.map(({ copyIds }) => copyIds), [[id(30), id(31)], [id(32)]]);
});

test('a complete no-match search and the eligible candidate cap are kept distinct', async () => {
  const reading = await observe(-350);
  const empty = await match(reading);
  assert.equal(empty.outcome, 'unmatched');
  assert.equal(empty.searchComplete, true);
  await prisma.bookCopy.createMany({ data: Array.from({ length: 25 }, (_, index) => ({
    copyId: id(index + 30), bookId, sectionId: local, registeredWeight: index ? 1000 : 350,
  })) });
  const reduced = await match(reading);
  assert.equal(reduced.outcome, 'unique');
  assert.deepEqual(reduced.combinations[0].copyIds, [id(30)]);
  await prisma.bookCopy.updateMany({ where: { sectionId: local }, data: { registeredWeight: 350 } });
  const exceeded = await match(reading);
  assert.equal(exceeded.outcome, 'search_limit_exceeded');
  assert.equal(exceeded.reason, 'CANDIDATE_LIMIT');
  assert.equal(exceeded.searchComplete, false);
  assert.deepEqual(exceeded.combinations, []);
});

test('a possible original-section return includes both confirmed and pending loans without changing either', async (t) => {
  await openBorrowing(await addCopy(30, 350, { status: 'borrowed' }));
  await openBorrowing(await addCopy(31, 450, { status: 'awaiting_borrower_name' }), 'awaiting_borrower_name');
  const reading = await observe(800);
  const before = await snapshotApplicationRows(guard);
  const result = await match(reading);
  assert.equal(result.outcome, 'unique');
  assert.equal(result.disposition, 'possible_correct_section_return');
  assert.deepEqual(result.combinations, [{
    copyIds: [id(30), id(31)], totalWeightGrams: '800', differenceGrams: '0', location: 'local',
  }]);
  assert.ok(!JSON.stringify(result).includes('Private fixture name'));
  assert.deepEqual(await snapshotApplicationRows(guard), before);
  t.diagnostic(JSON.stringify({ matchingEvidence: result, recordsUnchanged: true }));
});

test('foreign and local returns with similar weights are ambiguous, and a foreign-only result requires review', async () => {
  await openBorrowing(await addCopy(30, 350, { status: 'borrowed', sectionId: foreign }));
  const reading = await observe(350);
  const wrongSection = await match(reading);
  assert.equal(wrongSection.outcome, 'unique');
  assert.equal(wrongSection.disposition, 'suspected_wrong_section_return');
  assert.equal(wrongSection.combinations[0].location, 'foreign');
  await openBorrowing(await addCopy(31, 352, { status: 'borrowed' }));
  const ambiguous = await match(reading);
  assert.equal(ambiguous.outcome, 'ambiguous');
  assert.equal(ambiguous.disposition, 'ambiguous_return');
  assert.deepEqual(ambiguous.combinations.map(({ location }) => location), ['foreign', 'local']);
});

test('a mixed-section combination is review-only and can compete with a local combination', async () => {
  await openBorrowing(await addCopy(30, 350, { status: 'borrowed' }));
  await openBorrowing(await addCopy(31, 450, { status: 'borrowed', sectionId: foreign }));
  const reading = await observe(800);
  const mixed = await match(reading);
  assert.equal(mixed.outcome, 'unique');
  assert.equal(mixed.disposition, 'suspected_wrong_section_return');
  assert.equal(mixed.combinations[0].location, 'mixed');
  await openBorrowing(await addCopy(32, 800, { status: 'borrowed' }));
  const ambiguous = await match(reading);
  assert.equal(ambiguous.outcome, 'ambiguous');
  assert.deepEqual(ambiguous.combinations.map(({ location }) => location), ['mixed', 'local']);
});

test('a pending local return is eligible, while an assignment or lifecycle conflict blocks return matching', async () => {
  await openBorrowing(await addCopy(30, 350, { status: 'awaiting_borrower_name' }), 'awaiting_borrower_name');
  const reading = await observe(350);
  assert.equal((await match(reading)).disposition, 'possible_correct_section_return');
  const conflicting = await addCopy(31, 450, { status: 'borrowed' });
  const noLoan = await match(reading);
  assert.equal(noLoan.reason, 'INVENTORY_INCONSISTENT');
  await openBorrowing(conflicting, 'borrowed', foreign);
  const wrongOrigin = await match(reading);
  assert.equal(wrongOrigin.reason, 'INVENTORY_INCONSISTENT');
});

test('unmatched returns and classification gates never invent candidates', async () => {
  const reading = await observe(350);
  const none = await match(reading);
  assert.equal(none.outcome, 'unmatched');
  assert.equal(none.disposition, 'unmatched_return');
  assert.equal((await match(reading, { matchingToleranceGrams: '-1' })).reason, 'MATCH_TOLERANCE_INVALID');
  await prisma.section.update({ where: { sectionId: local }, data: { requiresReconciliation: true } });
  assert.equal((await match(reading)).reason, 'RECONCILIATION_REQUIRED');
  await prisma.section.update({ where: { sectionId: local }, data: { requiresReconciliation: false } });
  const registration = await prisma.registrationSession.create({ data: { adminId, bookId, sectionId: local } });
  assert.equal((await match(reading)).reason, 'REGISTRATION_ACTIVE');
  await prisma.registrationSession.delete({ where: { registrationId: registration.registrationId } });
  await prisma.weightEvent.create({
    data: {
      readingId: reading.readingId, sectionId: local, previousWeightGrams: 1500, currentWeightGrams: 1850,
      deltaWeightGrams: 350, direction: 'return', resolutionStatus: 'unmatched', detectedAt: reading.receivedAt,
    },
  });
  assert.equal((await match(reading)).reason, 'WEIGHT_EVENT_UNRESOLVED');
  await prisma.weightEvent.delete({ where: { readingId: reading.readingId } });
  await prisma.weightReading.update({ where: { readingId: reading.readingId }, data: { weightGrams: 1504 } });
  assert.equal((await match(reading)).reason, 'NO_MEANINGFUL_CHANGE');
});
