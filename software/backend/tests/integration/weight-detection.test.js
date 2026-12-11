import assert from 'node:assert/strict';
import { after, before, beforeEach, test } from 'node:test';
import { baselineBlockReason, classifyQueuedWeightReading } from '../../src/services/weight-detection.service.js';
import { countApplicationRows, snapshotApplicationRows, testUrlString, verifyTestDatabase } from './test-database.js';

const guard = await verifyTestDatabase();
process.env.DATABASE_URL = testUrlString;
const { prisma, disconnectDatabase } = await import('../../src/config/database.js');
const id = (n) => `78000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const sectionId = id(3), otherSection = id(4), sensor = id(5), foreignSensor = id(6), baselineId = id(7);
const baselineAt = new Date('2026-01-02T03:04:05.000Z');
const baselineFields = {
  currentWeightGrams: '750', weightMeasuredAt: baselineAt,
  baselineWeightGrams: '750', baselineReadingId: baselineId, baselineVerifiedAt: baselineAt,
  requiresReconciliation: false,
};
let fixturesCreated = false;

function readingData(sequence, weightGrams, extra = {}) {
  const measuredAt = new Date(baselineAt.getTime() + (sequence - 10) * 1000);
  return {
    deviceId: sensor, sectionId, sensorId: 'scale-a', deviceMessageId: `test-${sequence}`,
    weightGrams, stable: true, sequence: BigInt(sequence), measuredAt, receivedAt: measuredAt,
    processingStatus: 'queued', ...extra,
  };
}

function addReading(sequence, weight, extra) {
  return prisma.weightReading.create({ data: readingData(sequence, weight, extra) });
}

function classify(reading, noiseToleranceGrams = '5') {
  return prisma.$transaction((transaction) => classifyQueuedWeightReading(transaction, {
    sectionId, readingId: reading.readingId, noiseToleranceGrams,
  }));
}

async function assertBlocked(reading, reason, tolerance) {
  assert.deepEqual(await classify(reading, tolerance), { classification: 'blocked', reason });
}

before(async () => {
  await prisma.$transaction(async (tx) => {
    await tx.bookcase.create({ data: { bookcaseId: id(1), name: 'Detection fixture' } });
    await tx.shelf.create({ data: { shelfId: id(2), bookcaseId: id(1), shelfNumber: 1 } });
    await tx.section.createMany({ data: [
      { sectionId, shelfId: id(2), position: 1, side: 'left' },
      { sectionId: otherSection, shelfId: id(2), position: 2, side: 'right' },
    ] });
    await tx.device.createMany({ data: [
      { deviceId: sensor, sectionId, type: 'weight_sensor', sensorId: 'scale-a', hardwareAddress: 'detection-a' },
      { deviceId: foreignSensor, sectionId: otherSection, type: 'weight_sensor', sensorId: 'scale-b', hardwareAddress: 'detection-b' },
    ] });
    await tx.weightReading.create({ data: readingData(10, '750', {
      readingId: baselineId, processingStatus: 'processed',
    }) });
    await tx.section.update({ where: { sectionId }, data: baselineFields });
    await tx.book.create({ data: { bookId: id(8), title: 'Detection fixture', author: 'Test' } });
    await tx.bookCopy.create({ data: { copyId: id(9), bookId: id(8), sectionId, registeredWeight: 350 } });
    await tx.admin.create({ data: { adminId: id(10), email: 'detection@example.test', passwordHash: 'fixture-only' } });
  });
  fixturesCreated = true;
});

beforeEach(async () => {
  await prisma.$transaction([
    prisma.weightEvent.deleteMany({ where: { sectionId } }),
    prisma.registrationSession.deleteMany({ where: { sectionId } }),
    prisma.section.update({ where: { sectionId }, data: baselineFields }),
    prisma.weightReading.deleteMany({
      where: { deviceId: { in: [sensor, foreignSensor] }, readingId: { not: baselineId } },
    }),
    prisma.weightReading.update({
      where: { readingId: baselineId },
      data: readingData(10, '750', { processingStatus: 'processed' }),
    }),
    prisma.device.update({ where: { deviceId: sensor }, data: { retiredAt: null, sensorId: 'scale-a' } }),
  ]);
});

after(async () => {
  try {
    if (fixturesCreated) {
      await prisma.$transaction([
        prisma.weightEvent.deleteMany({ where: { sectionId } }),
        prisma.registrationSession.deleteMany({ where: { sectionId } }),
        prisma.section.update({ where: { sectionId }, data: {
          baselineWeightGrams: null, baselineVerifiedAt: null, baselineReadingId: null, requiresReconciliation: true,
        } }),
        prisma.weightReading.deleteMany({ where: { deviceId: { in: [sensor, foreignSensor] } } }),
        prisma.device.deleteMany({ where: { deviceId: { in: [sensor, foreignSensor] } } }),
        prisma.bookCopy.delete({ where: { copyId: id(9) } }),
        prisma.book.delete({ where: { bookId: id(8) } }),
        prisma.admin.delete({ where: { adminId: id(10) } }),
        prisma.section.deleteMany({ where: { sectionId: { in: [sectionId, otherSection] } } }),
        prisma.shelf.delete({ where: { shelfId: id(2) } }),
        prisma.bookcase.delete({ where: { bookcaseId: id(1) } }),
      ]);
    }
    assert.ok(Object.values(await countApplicationRows(guard)).every((count) => count === 0));
  } finally {
    try { await disconnectDatabase(); } finally { await guard.end(); }
  }
});

test('classification uses the selected persisted reading and performs no application writes', async (t) => {
  const reading = await addReading(11, '400');
  await addReading(12, '999');
  await prisma.section.update({
    where: { sectionId }, data: { currentWeightGrams: '999', weightMeasuredAt: new Date(baselineAt.getTime() + 2000) },
  });
  const before = await snapshotApplicationRows(guard);
  const result = await classify(reading);
  assert.deepEqual(result, { classification: 'possible_removal', deltaWeightGrams: '-350' });
  assert.deepEqual(await Promise.all([classify(reading), classify(reading)]), [result, result]);
  assert.deepEqual(await snapshotApplicationRows(guard), before);
  assert.equal(before.weight_events.length + before.weight_event_copies.length + before.borrowings.length, 0);
  t.diagnostic(JSON.stringify({ baseline: '750', reading: reading.weightGrams, latestObservedWeight: '999', ...result }));
});

test('fractional differences and inclusive positive and negative noise boundaries are exact', async () => {
  const reading = await addReading(11, '750');
  for (const [weight, tolerance, classification, deltaWeightGrams] of [
    ['750', '5', 'no_change', '0'],
    ['1100', '5', 'possible_return', '350'],
    ['745', '5', 'no_change', '-5'],
    ['755', '5', 'no_change', '5'],
    ['744.999', '5', 'possible_removal', '-5.001'],
    ['755.001', '5', 'possible_return', '5.001'],
    ['750.125', '0.125', 'no_change', '0.125'],
  ]) {
    await prisma.weightReading.update({ where: { readingId: reading.readingId }, data: { weightGrams: weight } });
    assert.deepEqual(await classify(reading, tolerance), { classification, deltaWeightGrams });
  }
  await prisma.weightReading.update({ where: { readingId: baselineId }, data: { weightGrams: '1200.125' } });
  await prisma.section.update({ where: { sectionId }, data: { baselineWeightGrams: '1200.125' } });
  await prisma.weightReading.update({ where: { readingId: reading.readingId }, data: { weightGrams: '846.201' } });
  assert.deepEqual(await classify(reading), { classification: 'possible_removal', deltaWeightGrams: '-353.924' });
  for (const tolerance of ['-1', 'NaN', '1e2', '1.0001', ' 5', 5]) {
    await assertBlocked(reading, 'NOISE_TOLERANCE_INVALID', tolerance);
  }
});

test('small changes accumulate relative to the original baseline after earlier noise is disposed', async () => {
  const first = await addReading(11, '748');
  const second = await addReading(12, '746');
  const third = await addReading(13, '740');
  assert.deepEqual(await classify(first), { classification: 'no_change', deltaWeightGrams: '-2' });
  await assertBlocked(second, 'EARLIER_READING_QUEUED');
  // Straight fixture updates stand in for a future processing transaction.
  await prisma.weightReading.update({ where: { readingId: first.readingId }, data: { processingStatus: 'ignored' } });
  assert.deepEqual(await classify(second), { classification: 'no_change', deltaWeightGrams: '-4' });
  await prisma.weightReading.update({ where: { readingId: second.readingId }, data: { processingStatus: 'ignored' } });
  const before = await snapshotApplicationRows(guard);
  assert.deepEqual(await classify(third), { classification: 'possible_removal', deltaWeightGrams: '-10' });
  assert.deepEqual(await snapshotApplicationRows(guard), before);
});

test('missing, incomplete, unverified and inconsistent baselines are blocked', async () => {
  const input = await addReading(11, '400');
  const section = await prisma.section.findUniqueOrThrow({ where: { sectionId } });
  const baseline = await prisma.weightReading.findUniqueOrThrow({ where: { readingId: baselineId } });
  const currentSensor = { deviceId: sensor, sensorId: 'scale-a' };
  assert.equal(baselineBlockReason({ ...section, baselineVerifiedAt: null }, baseline, currentSensor), 'BASELINE_INVALID');
  assert.equal(baselineBlockReason({ sectionId }, null, currentSensor), 'BASELINE_MISSING');
  assert.equal(baselineBlockReason(section, null, currentSensor), 'BASELINE_INVALID');
  await prisma.section.update({ where: { sectionId }, data: { baselineVerifiedAt: new Date(baselineAt.getTime() - 1) } });
  await assertBlocked(input, 'BASELINE_INVALID');
  await prisma.section.update({ where: { sectionId }, data: { baselineVerifiedAt: baselineAt, baselineWeightGrams: '751' } });
  await assertBlocked(input, 'BASELINE_INVALID');
  await prisma.section.update({ where: { sectionId }, data: { baselineWeightGrams: '750' } });
  for (const condition of [{ stable: false }, { stable: true, processingStatus: 'queued' }]) {
    await prisma.weightReading.update({ where: { readingId: baselineId }, data: condition });
    await assertBlocked(input, 'BASELINE_INVALID');
  }
  await prisma.section.update({ where: { sectionId }, data: { requiresReconciliation: true } });
  await assertBlocked(input, 'RECONCILIATION_REQUIRED');
  await prisma.section.update({ where: { sectionId }, data: {
    baselineWeightGrams: null, baselineVerifiedAt: null, baselineReadingId: null, requiresReconciliation: true,
  } });
  await assertBlocked(input, 'BASELINE_MISSING');
});

test('baseline provenance blocks an incorrect section, different source, and replacement sensor', async () => {
  const input = await addReading(11, '400');
  await prisma.weightReading.update({ where: { readingId: baselineId }, data: { sectionId: otherSection } });
  await assertBlocked(input, 'BASELINE_PROVENANCE');
  await prisma.weightReading.update({ where: { readingId: baselineId }, data: { sectionId } });
  await prisma.device.update({ where: { deviceId: sensor }, data: { sensorId: 'replacement-channel' } });
  await assertBlocked(input, 'BASELINE_PROVENANCE');
  await prisma.device.update({ where: { deviceId: sensor }, data: { retiredAt: baselineAt } });
  await assertBlocked(input, 'SENSOR_NOT_CONFIGURED');
  await prisma.device.update({ where: { deviceId: foreignSensor }, data: { sectionId } });
  try {
    await assertBlocked(input, 'BASELINE_PROVENANCE');
  } finally {
    await prisma.device.update({ where: { deviceId: foreignSensor }, data: { sectionId: otherSection } });
  }
});

test('registration and unresolved events block normal queued detection', async () => {
  const reading = await addReading(11, '400');
  const registration = await prisma.registrationSession.create({
    data: { adminId: id(10), sectionId, bookId: id(8) },
  });
  await assertBlocked(reading, 'REGISTRATION_ACTIVE');
  await prisma.registrationSession.delete({ where: { registrationId: registration.registrationId } });
  await prisma.weightEvent.create({
    data: {
      readingId: reading.readingId, sectionId, previousWeightGrams: 750, currentWeightGrams: 400,
      deltaWeightGrams: -350, direction: 'removal', resolutionStatus: 'unmatched', detectedAt: reading.receivedAt,
    },
  });
  const before = await snapshotApplicationRows(guard);
  await assertBlocked(reading, 'WEIGHT_EVENT_UNRESOLVED');
  assert.deepEqual(await snapshotApplicationRows(guard), before);
});

test('review-required baseline needs completed registration evidence even when no session references the reading', async () => {
  await prisma.weightReading.update({ where: { readingId: baselineId }, data: { processingStatus: 'review_required' } });
  const input = await addReading(11, '400');
  await assertBlocked(input, 'BASELINE_PROVENANCE');
});

test('a verified completed-registration after-reading can be the baseline, but linked queued readings stay blocked', async () => {
  const beforeRegistration = await addReading(9, '400', { processingStatus: 'processed' });
  await prisma.weightReading.update({ where: { readingId: baselineId }, data: { processingStatus: 'review_required' } });
  const input = await addReading(11, '400');
  const registration = await prisma.registrationSession.create({
    data: {
      adminId: id(10), sectionId, bookId: id(8), copyId: id(9), state: 'completed',
      beforeReadingId: beforeRegistration.readingId, beforeWeightGrams: 400,
      afterReadingId: baselineId, afterWeightGrams: 750, createdAt: beforeRegistration.measuredAt,
      completionRequestedAt: beforeRegistration.measuredAt, completedAt: baselineAt,
    },
  });
  assert.deepEqual(await classify(input), { classification: 'possible_removal', deltaWeightGrams: '-350' });
  await prisma.registrationSession.update({ where: { registrationId: registration.registrationId }, data: { afterWeightGrams: 749 } });
  await assertBlocked(input, 'BASELINE_PROVENANCE');
  await prisma.registrationSession.update({ where: { registrationId: registration.registrationId }, data: {
    afterWeightGrams: 750, beforeReadingId: input.readingId, beforeWeightGrams: 400,
  } });
  await assertBlocked(input, 'REGISTRATION_READING');
});

test('nonqueued, unstable, missing, and wrongly assigned readings cannot be classified', async () => {
  const input = await addReading(11, '400');
  for (const processingStatus of ['ignored', 'processed', 'review_required']) {
    await prisma.weightReading.update({ where: { readingId: input.readingId }, data: { processingStatus } });
    await assertBlocked(input, 'READING_INELIGIBLE');
  }
  await prisma.weightReading.update({ where: { readingId: input.readingId }, data: { processingStatus: 'queued', stable: false } });
  await assertBlocked(input, 'READING_INELIGIBLE');
  await prisma.weightReading.update({ where: { readingId: input.readingId }, data: { stable: true, sectionId: otherSection } });
  await assertBlocked(input, 'READING_ASSIGNMENT_INVALID');
  await assertBlocked({ readingId: id(99) }, 'READING_NOT_FOUND');
});

test('review-required predecessors, gaps, resets, duplicates and later processed work block ordering', async () => {
  const input = await addReading(12, '400');
  await assertBlocked(input, 'READING_ORDER_UNSAFE');
  const earlier = await addReading(11, '749', { processingStatus: 'review_required' });
  await assertBlocked(input, 'EARLIER_READING_UNSAFE');
  await prisma.weightReading.update({ where: { readingId: earlier.readingId }, data: { processingStatus: 'ignored' } });
  const duplicate = await addReading(11, '748', { deviceMessageId: 'duplicate-sequence', processingStatus: 'ignored' });
  await assertBlocked(input, 'READING_ORDER_UNSAFE');
  await prisma.weightReading.delete({ where: { readingId: duplicate.readingId } });
  const reset = await addReading(0, '400');
  await assertBlocked(reset, 'READING_ORDER_UNSAFE');
  await prisma.weightReading.delete({ where: { readingId: reset.readingId } });
  await prisma.weightReading.update({ where: { readingId: input.readingId }, data: { measuredAt: baselineAt } });
  await assertBlocked(input, 'READING_ORDER_UNSAFE');
  await prisma.weightReading.update({ where: { readingId: input.readingId }, data: { measuredAt: input.measuredAt } });
  await addReading(13, '399', { processingStatus: 'processed' });
  await assertBlocked(input, 'READING_ORDER_UNSAFE');
});
