import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { after, afterEach, before, beforeEach, test } from 'node:test';
import { processWeightQueue } from '../../src/services/weight-queue.service.js';
import { matchQueuedWeightReading } from '../../src/services/weight-matching.service.js';
import { assertEventHandshake, openEventStream, readReturnedFrame } from './event-stream.js';
import { recordUnresolvedWeightEvent, resolveUniqueRemoval, resolveUniqueReturn } from '../../src/services/weight-resolution.service.js';
import {
  connectClient, countApplicationRows, snapshotApplicationRows, testUrlString, verifyTestDatabase,
} from './test-database.js';

const guard = await verifyTestDatabase();
process.env.DATABASE_URL = testUrlString;
const id = (n) => `7d000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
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

function readingData(sectionId, sequence, weightGrams, extra = {}) {
  const measuredAt = new Date(baselineAt.getTime() + (sequence - 40) * 1000);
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

async function remove(sectionId, weightGrams) {
  const reading = await addReading(sectionId, 41, weightGrams);
  assert.equal((await resolveUniqueRemoval(options(reading))).outcome, 'resolved');
}

before(async () => {
  http = app.listen(0, '127.0.0.1');
  await once(http, 'listening');
});

beforeEach(async () => {
  await prisma.$transaction(async (tx) => {
    await tx.bookcase.create({ data: { bookcaseId: id(1), name: 'Ordered queue fixtures' } });
    await tx.shelf.create({ data: { shelfId: id(2), bookcaseId: id(1), shelfNumber: 1 } });
    await tx.book.create({ data: { bookId, title: 'Review fixture', author: 'Test' } });
    await tx.admin.create({ data: { adminId, email: 'queue@example.test', passwordHash: 'fixture-only' } });
    for (const [index, sectionId] of sections.entries()) {
      await tx.section.create({
        data: { sectionId, shelfId: id(2), position: index + 1, side: index === 0 ? 'left' : 'right' },
      });
      await tx.device.create({ data: {
        deviceId: id(5 + index), sectionId, type: 'weight_sensor', sensorId: index === 0 ? 'scale-a' : 'scale-b',
        hardwareAddress: `queue-fixture-${index}`,
      } });
      await tx.weightReading.create({
        data: readingData(sectionId, 40, '1400', { readingId: id(7 + index), processingStatus: 'processed' }),
      });
      await tx.section.update({ where: { sectionId }, data: {
        baselineWeightGrams: '1400', baselineReadingId: id(7 + index), baselineVerifiedAt: baselineAt,
        currentWeightGrams: '1400', weightMeasuredAt: baselineAt, requiresReconciliation: false,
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

const run = (sectionIds = [local], extra) => processWeightQueue({
  sectionIds, noiseToleranceGrams: '5', matchingToleranceGrams: '5', ...extra,
});
const sectionState = (sectionId = local) => prisma.section.findUniqueOrThrow({ where: { sectionId } });
const readingStatus = async ({ readingId }) =>
  (await prisma.weightReading.findUniqueOrThrow({ where: { readingId } })).processingStatus;

async function assertStop(reason, sectionIds = [local], extra) {
  const before = await snapshotApplicationRows(guard);
  const result = await run(sectionIds, extra);
  assert.equal(result.outcome, 'stalled');
  assert.deepEqual(result.processed, []);
  assert.deepEqual(result.stops.map((stop) => stop.reason), [reason]);
  assert.deepEqual(await snapshotApplicationRows(guard), before);
  return result.stops[0];
}

async function queueIndependentReturns() {
  await addCopy(20, 350, local);
  await addCopy(21, 450, foreign);
  await remove(local, 1050);
  await remove(foreign, 950);
  return [await addReading(local, 42, 1400), await addReading(foreign, 42, 1400)];
}

async function submitReturnSamples(sectionId, weights) {
  const { deviceId, sensorId } = readingData(sectionId, 42, 1400);
  const samples = [];
  for (const [index, weightGrams] of weights.entries()) {
    const sequence = 42 + index;
    const response = await fetch(`http://127.0.0.1:${http.address().port}/api/v1/devices/${deviceId}/readings`, {
      method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ readingId: `http-${sequence}`, deviceId, sectionId, sensorId,
        weightGrams, stable: true, sequence, measuredAt: new Date().toISOString() }),
    });
    const body = await response.json();
    assert.equal(response.status, 201, JSON.stringify(body));
    assert.equal(body.processingStatus, 'queued');
    samples.push(body.readingId);
  }
  return samples;
}

for (const [first, second] of [[local, foreign], [foreign, local]]) {
  test(`F01 resolves returns with stable tails when ${first === local ? 'left' : 'right'} runs first`, async () => {
    await addCopy(20, 350, local);
    await addCopy(21, 450, foreign);
    await remove(local, 1050);
    await remove(foreign, 950);
    const [head, tail] = await submitReturnSamples(first, [1400, 1400]);
    const [otherHead, otherTail] = await submitReturnSamples(second, [1400, 1400]);
    const priorBaseline = (await sectionState(second)).baselineReadingId;
    const loans = await prisma.borrowing.findMany({ where: { copy: { bookId } }, include: { copy: true } });
    const stream = await openEventStream(`http://127.0.0.1:${http.address().port}`);
    try {
      await assertEventHandshake(stream);
      const step = await run([first], { limit: 1 });
      assert.deepEqual(step.stops, [], 'An unchanged foreign tail must not stall an independent return');
      assert.deepEqual(step.processed.map(({ readingId }) => readingId), [head]);
      assert.equal((await sectionState(second)).baselineReadingId, priorBaseline);
      assert.equal(await readingStatus({ readingId: otherHead }), 'queued');
      assert.equal(await readingStatus({ readingId: otherTail }), 'queued');
      const otherLoan = loans.find(({ copy }) => copy.sectionId === second);
      assert.equal((await prisma.borrowing.findUniqueOrThrow({ where: { borrowingId: otherLoan.borrowingId } }))
        .lifecycleStatus, 'awaiting_borrower_name');
      assert.deepEqual((await run([second])).processed.map(({ readingId, outcome }) => [readingId, outcome]),
        [[otherHead, 'resolved'], [otherTail, 'no_change']]);
      assert.deepEqual((await run([first])).processed.map(({ readingId, outcome }) => [readingId, outcome]),
        [[tail, 'no_change']]);
      for (const [sectionId, returnId] of [[first, head], [second, otherHead]]) {
        const before = loans.find(({ copy }) => copy.sectionId === sectionId);
        const loan = await prisma.borrowing.findUniqueOrThrow({ where: { borrowingId: before.borrowingId },
          include: { copy: true, returnEvent: { include: { copies: true } } } });
        assert.equal(loan.lifecycleStatus, 'returned_unconfirmed');
        assert.equal(loan.removalEventId, before.removalEventId);
        assert.equal(loan.copy.status, 'available');
        assert.equal(loan.returnEvent.readingId, returnId);
        assert.deepEqual(loan.returnEvent.copies.map(({ copyId }) => copyId), [loan.copyId]);
        const section = await sectionState(sectionId);
        assert.equal(section.baselineReadingId, returnId);
        assert.equal(section.baselineWeightGrams.toString(), '1400');
        await readReturnedFrame(stream, loan, sectionId);
      }
      assert.equal(await readingStatus({ readingId: tail }), 'processed');
      assert.equal(await readingStatus({ readingId: otherTail }), 'processed');
      assert.equal(await prisma.weightEvent.count({ where: { direction: 'return' } }), 2);
      assert.deepEqual(await run(sections), { outcome: 'drained', processed: [], stops: [] });
      assert.equal(await Promise.race([stream.read(), delay(75, 'no extra frame')]), 'no extra frame');
    } finally {
      stream.close();
    }
  });
}

for (const first of sections) {
  test(`independent correct-section returns progress with ${first === local ? 'left' : 'right'} processed first`, async () => {
    const readings = await queueIndependentReturns();
    const firstReading = readings.find(({ sectionId }) => sectionId === first);
    const secondReading = readings.find(({ sectionId }) => sectionId !== first);
    const loans = await prisma.borrowing.findMany({ where: { copy: { bookId } }, include: { copy: true } });
    const stream = await openEventStream(`http://127.0.0.1:${http.address().port}`);
    try {
      await assertEventHandshake(stream);
      const firstPass = await run([first]);
      assert.deepEqual(firstPass.stops, [], 'An independently matched foreign return must not defer the local return');
      assert.deepEqual(firstPass.processed.map(({ readingId }) => readingId), [firstReading.readingId]);
      const secondPass = await run(sections);
      assert.equal(secondPass.outcome, 'drained');
      assert.deepEqual(secondPass.processed.map(({ readingId }) => readingId), [secondReading.readingId]);
      for (const reading of [firstReading, secondReading]) {
        const prior = loans.find(({ copy }) => copy.sectionId === reading.sectionId);
        const loan = await prisma.borrowing.findUniqueOrThrow({
          where: { borrowingId: prior.borrowingId }, include: { copy: true, returnEvent: { include: { copies: true } } },
        });
        assert.equal(loan.lifecycleStatus, 'returned_unconfirmed');
        assert.equal(loan.borrowerName, null);
        assert.equal(loan.removalEventId, prior.removalEventId);
        assert.deepEqual(loan.returnedAt, reading.measuredAt);
        assert.equal(loan.copy.status, 'available');
        assert.equal(loan.returnEvent.readingId, reading.readingId);
        assert.equal(loan.returnEvent.sectionId, reading.sectionId);
        assert.deepEqual(loan.returnEvent.copies.map(({ copyId }) => copyId), [loan.copyId]);
        const section = await sectionState(reading.sectionId);
        assert.equal(section.baselineReadingId, reading.readingId);
        assert.equal(section.baselineWeightGrams.toString(), '1400');
        assert.equal(await readingStatus(reading), 'processed');
        await readReturnedFrame(stream, loan, reading.sectionId);
      }
      const snapshot = await snapshotApplicationRows(guard);
      assert.deepEqual(await run(sections), { outcome: 'drained', processed: [], stops: [] });
      assert.deepEqual(await snapshotApplicationRows(guard), snapshot);
      assert.equal(await Promise.race([stream.read(), delay(75, 'no extra frame')]), 'no extra frame');
    } finally {
      stream.close();
    }
  });
}

test('F01 checks all unchanged observations beyond the queue processing budget', async () => {
  const [returned, candidate] = await queueIndependentReturns();
  await addReading(local, 43, 1395);
  const unstable = await addReading(foreign, 43, 800, { stable: false, processingStatus: 'ignored' });
  const foreignTails = await prisma.weightReading.createManyAndReturn({
    data: Array.from({ length: 102 }, (_, index) => readingData(foreign, 44 + index, index % 2 ? 1405 : 1395)),
    select: { readingId: true, sequence: true },
  });
  foreignTails.sort((a, b) => Number(a.sequence - b.sequence));
  // A meaningful change at the very end must still defer the other return.
  const last = foreignTails.at(-1);
  await prisma.weightReading.update({ where: { readingId: last.readingId }, data: { weightGrams: 1406 } });
  await assertStop('FOREIGN_READING_PENDING');
  await prisma.weightReading.update({ where: { readingId: last.readingId }, data: { weightGrams: 1405 } });
  const first = await run([local]);
  assert.equal(first.outcome, 'drained');
  assert.deepEqual(first.processed.map(({ outcome }) => outcome), ['resolved', 'no_change']);
  assert.equal((await sectionState()).baselineReadingId, returned.readingId);
  assert.equal(await prisma.weightReading.count({ where: { sectionId: foreign, processingStatus: 'queued' } }), 103);
  const batch = await run([foreign], { limit: 100 });
  const remaining = await run([foreign]);
  assert.equal(batch.outcome, 'budget_exhausted');
  assert.equal(remaining.outcome, 'drained');
  const processed = [...batch.processed, ...remaining.processed];
  assert.deepEqual(processed.map(({ readingId }) => readingId), [candidate.readingId, ...foreignTails.map(({ readingId }) => readingId)]);
  assert.equal(processed[0].outcome, 'resolved');
  assert.ok(processed.slice(1).every(({ outcome }) => outcome === 'no_change'));
  assert.equal(await readingStatus(unstable), 'ignored');
  assert.equal((await sectionState(foreign)).baselineReadingId, candidate.readingId);
});

test('F01 rejects cumulative drift, gaps, unsafe timestamps, and a conflicting sensor assignment', async () => {
  const [, candidate] = await queueIndependentReturns();
  await addReading(foreign, 43, 1402);
  await addReading(foreign, 44, 1404);
  const tail = await addReading(foreign, 45, 1406);
  const where = { readingId: tail.readingId };
  await assertStop('FOREIGN_READING_PENDING');
  await prisma.weightReading.update({ where, data: { weightGrams: 1405, sequence: 46n } });
  await assertStop('FOREIGN_READING_PENDING');
  await prisma.weightReading.update({ where, data: { sequence: 45n, measuredAt: candidate.measuredAt } });
  await assertStop('FOREIGN_READING_PENDING');
  await prisma.weightReading.update({ where, data: { measuredAt: tail.measuredAt,
    receivedAt: new Date(tail.measuredAt.getTime() + 120_001) } });
  await assertStop('FOREIGN_READING_PENDING');
  await prisma.weightReading.update({ where, data: { receivedAt: tail.receivedAt, sensorId: 'old-scale' } });
  await assertStop('FOREIGN_READING_PENDING');
  await prisma.weightReading.update({ where, data: { sensorId: tail.sensorId } });
  await prisma.registrationSession.create({ data: { sectionId: foreign, adminId, bookId } });
  await assertStop('FOREIGN_READING_PENDING');
});

test('foreign return proof rejects a meaningful queue tail, wrong-section match, and reconciliation hold', async () => {
  const [returned, candidate] = await queueIndependentReturns();
  const tail = await addReading(foreign, 43, 950);
  await assertStop('FOREIGN_READING_PENDING');
  await prisma.weightReading.delete({ where: { readingId: tail.readingId } });

  // The foreign sensor now reports the weight of the local loan instead.
  await prisma.weightReading.update({ where: { readingId: candidate.readingId }, data: { weightGrams: 1300 } });
  await assertStop('FOREIGN_READING_PENDING');
  await prisma.weightReading.update({ where: { readingId: candidate.readingId }, data: { weightGrams: 1400 } });

  await prisma.section.update({ where: { sectionId: foreign }, data: { requiresReconciliation: true } });
  await assertStop('FOREIGN_READING_PENDING');
  assert.equal(await readingStatus(returned), 'queued');
});

test('foreign return proof rejects ambiguous same-section candidates even when the local return is unique', async () => {
  const [returned, candidate] = await queueIndependentReturns();
  await prisma.weightReading.delete({ where: { readingId: candidate.readingId } });
  await addCopy(22, 450, foreign);
  const secondRemoval = await addReading(foreign, 42, 500);
  assert.equal((await resolveUniqueRemoval(options(secondRemoval))).outcome, 'resolved');
  await addReading(foreign, 43, 950);
  await assertStop('FOREIGN_READING_PENDING');
  assert.equal(await readingStatus(returned), 'queued');
});

test('foreign return proof rejects an incomplete search even when the local return is unique', async () => {
  const [returned, candidate] = await queueIndependentReturns();
  await prisma.weightReading.delete({ where: { readingId: candidate.readingId } });
  for (let copy = 22; copy < 31; copy++) await addCopy(copy, 60, foreign);
  const removal = await addReading(foreign, 42, 410);
  assert.equal((await resolveUniqueRemoval(options(removal))).outcome, 'resolved');
  const incomplete = await addReading(foreign, 43, 710);
  const match = await prisma.$transaction((transaction) => matchQueuedWeightReading(transaction, options(incomplete)));
  assert.equal(match.reason, 'COMBINATION_LIMIT');
  assert.equal(match.searchComplete, false);
  await assertStop('FOREIGN_READING_PENDING');
  assert.equal(await readingStatus(returned), 'queued');
});

test('independent returns preserve history after rollback and concurrent retries', async () => {
  const readings = await queueIndependentReturns();
  const before = await snapshotApplicationRows(guard);
  const [, foreignReading] = readings;
  const retry = await fetch(`http://127.0.0.1:${http.address().port}/api/v1/devices/${foreignReading.deviceId}/readings`, {
    method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      readingId: foreignReading.deviceMessageId, deviceId: foreignReading.deviceId, sectionId: foreign,
      sensorId: foreignReading.sensorId, weightGrams: 1400, stable: true, sequence: 42,
      measuredAt: foreignReading.measuredAt.toISOString(),
    }),
  });
  assert.equal(retry.status, 200);
  assert.equal((await retry.json()).readingId, foreignReading.readingId);
  assert.deepEqual(await snapshotApplicationRows(guard), before);
  const client = await connectClient(testUrlString);
  try {
    await client.query(`
    CREATE FUNCTION fail_independent_return() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF NEW.baseline_weight_g = 1400 THEN RAISE EXCEPTION 'injected baseline failure'; END IF;
      RETURN NEW;
    END; $$;
    CREATE TRIGGER fail_independent_return BEFORE UPDATE ON sections
    FOR EACH ROW EXECUTE FUNCTION fail_independent_return();
    `);
    try {
      await assertStop('PROCESSING_FAILED');
      assert.deepEqual(await snapshotApplicationRows(guard), before);
    } finally {
      await client.query('DROP TRIGGER fail_independent_return ON sections; DROP FUNCTION fail_independent_return();');
    }
  } finally {
    await client.end();
  }
  const results = await Promise.all([run(sections), run(sections)]);
  results.push(await run(sections));
  assert.deepEqual(results.flatMap(({ processed }) => processed.map(({ readingId }) => readingId)).sort(),
    readings.map(({ readingId }) => readingId).sort());
  const events = await prisma.weightEvent.findMany({
    where: { sectionId: { in: sections } }, include: { copies: true },
  });
  assert.equal(events.length, 4);
  assert.ok(events.every(({ copies }) => copies.length === 1));
  for (const reading of readings) {
    const loan = await prisma.borrowing.findFirstOrThrow({ where: { copy: { sectionId: reading.sectionId } } });
    assert.equal(loan.removalEventId, events.find(({ sectionId, direction }) =>
      sectionId === reading.sectionId && direction === 'removal').weightEventId);
    assert.equal(loan.returnEventId, events.find(({ readingId }) => readingId === reading.readingId).weightEventId);
  }
});

test('ordered removal, removal and unconfirmed return use their own measurements', async (t) => {
  await addCopy(20, 350);
  await addCopy(21, 450);
  await addCopy(22, 600);
  const readings = [];
  for (const [sequence, weight] of [[43, 950], [42, 600], [41, 1050]]) {
    readings.unshift(await addReading(local, sequence, weight));
  }
  await prisma.section.update({ where: { sectionId: local }, data: {
    currentWeightGrams: 954, weightMeasuredAt: new Date(baselineAt.getTime() + 4000),
  } });
  const copies = () => prisma.bookCopy.findMany({
    where: { bookId }, orderBy: { copyId: 'asc' }, select: { copyId: true, status: true },
  });
  const loans = () => prisma.borrowing.findMany({ where: { copy: { bookId } }, orderBy: { copyId: 'asc' } });
  const before = { copies: await copies(), loans: await loans() };
  assert.deepEqual(before.copies.map(({ status }) => status), ['available', 'available', 'available']);
  assert.deepEqual(before.loans, []);
  const result = await run();
  assert.equal(result.outcome, 'drained');
  assert.deepEqual(result.stops, []);
  assert.deepEqual(result.processed.map(({ readingId, direction, copyIds }) => [readingId, direction, copyIds]),
    [[readings[0].readingId, 'removal', [id(20)]], [readings[1].readingId, 'removal', [id(21)]],
      [readings[2].readingId, 'return', [id(20)]]]);
  assert.deepEqual(await Promise.all(readings.map(readingStatus)), ['processed', 'processed', 'processed']);
  const events = await prisma.weightEvent.findMany({
    where: { sectionId: local }, orderBy: { reading: { sequence: 'asc' } },
  });
  assert.deepEqual(events.map((event) => [event.resolutionStatus, event.previousWeightGrams.toString(),
    event.currentWeightGrams.toString(), event.deltaWeightGrams.toString()]),
  [['resolved', '1400', '1050', '-350'], ['resolved', '1050', '600', '-450'], ['resolved', '600', '950', '350']]);
  const after = { copies: await copies(), loans: await loans() };
  assert.deepEqual(after.copies.map(({ status }) => status), ['available', 'awaiting_borrower_name', 'available']);
  assert.deepEqual(after.loans.map(({ copyId, lifecycleStatus, returnedAt, removalEventId, returnEventId }) =>
    [copyId, lifecycleStatus, returnedAt, removalEventId, returnEventId]), [
    [id(20), 'returned_unconfirmed', readings[2].measuredAt, events[0].weightEventId, events[2].weightEventId],
    [id(21), 'awaiting_borrower_name', null, events[1].weightEventId, null],
  ]);
  const section = await sectionState();
  assert.equal(section.baselineReadingId, readings[2].readingId);
  assert.equal(section.baselineWeightGrams.toString(), '950');
  assert.equal(section.currentWeightGrams.toString(), '954');
  assert.equal(section.weightMeasuredAt.getTime(), baselineAt.getTime() + 4000);
  const snapshot = await snapshotApplicationRows(guard);
  assert.deepEqual(await run(), { outcome: 'drained', processed: [], stops: [] });
  assert.deepEqual(await snapshotApplicationRows(guard), snapshot);
  t.diagnostic(JSON.stringify({ queueEvidence: { before, after, events, baseline: '950', latest: '954' } }));
});

test('no-change updates only reading state, and drift still reaches -10 grams', async (t) => {
  await prisma.weightReading.update({ where: { readingId: id(7) }, data: { weightGrams: 750 } });
  await prisma.section.update({ where: { sectionId: local }, data: {
    baselineWeightGrams: 750, currentWeightGrams: 740, weightMeasuredAt: new Date(baselineAt.getTime() + 4000),
  } });
  const r1 = await addReading(local, 41, 748);
  const r2 = await addReading(local, 42, 746);
  const r3 = await addReading(local, 43, 740);
  const before = await snapshotApplicationRows(guard);
  const first = await run([local], { limit: 2 });
  assert.equal(first.outcome, 'budget_exhausted');
  assert.deepEqual(first.processed.map(({ outcome }) => outcome), ['no_change', 'no_change']);
  assert.deepEqual(await Promise.all([r1, r2, r3].map(readingStatus)), ['processed', 'processed', 'queued']);
  const after = await snapshotApplicationRows(guard);
  assert.deepEqual({ ...after, weight_readings: undefined }, { ...before, weight_readings: undefined });
  const next = await run();
  assert.equal(next.outcome, 'stalled');
  assert.equal(next.processed[0].resolutionStatus, 'unmatched');
  const event = await prisma.weightEvent.findUniqueOrThrow({ where: { readingId: r3.readingId } });
  assert.equal(event.deltaWeightGrams.toString(), '-10');
  const section = await sectionState();
  assert.equal(section.baselineWeightGrams.toString(), '750');
  assert.equal(section.baselineReadingId, id(7));
  assert.equal(section.baselineVerifiedAt.getTime(), baselineAt.getTime());
  assert.equal(section.currentWeightGrams.toString(), '740');
  t.diagnostic(JSON.stringify({ queueEvidence: { noChange: first, drift: '-10', baseline: '750', latest: '740' } }));
});

test('records an ambiguity once, preserves later local work and makes independent progress', async () => {
  await addCopy(20, 350);
  await addCopy(21, 350);
  const ambiguous = await addReading(local, 41, 1050);
  const later = await addReading(local, 42, 700);
  const other = await addReading(foreign, 41, 1398);
  const result = await run([foreign, local, local]);
  assert.equal(result.outcome, 'stalled');
  assert.deepEqual(result.processed.map(({ readingId, outcome }) => [readingId, outcome]),
    [[ambiguous.readingId, 'recorded'], [other.readingId, 'no_change']]);
  assert.equal(result.processed[0].resolutionStatus, 'awaiting_candidate_selection');
  assert.deepEqual(await Promise.all([ambiguous, later, other].map(readingStatus)), ['processed', 'queued', 'processed']);
  assert.equal((await sectionState()).baselineReadingId, id(7));
  assert.equal(await prisma.borrowing.count(), 0);
  assert.equal(await prisma.weightEventCopy.count(), 0);
  await assertStop('WEIGHT_EVENT_UNRESOLVED');
  await prisma.weightEvent.delete({ where: { readingId: ambiguous.readingId } });
  await assertStop('UNSAFE_QUEUE_REPLAY');
});

test('replays only after controlled resolution establishes a fresh verified anchor', async () => {
  const ambiguous = await addReading(local, 41, 1050);
  await addCopy(20, 350);
  await addCopy(21, 350);
  const next = await addReading(local, 42, 1047);
  await run();
  await prisma.weightEvent.update({ where: { readingId: ambiguous.readingId }, data: {
    resolutionStatus: 'resolved', resolvedAt: new Date(),
  } });
  await assertStop('UNSAFE_QUEUE_REPLAY');
  await prisma.section.update({ where: { sectionId: local }, data: {
    baselineWeightGrams: 1050, baselineReadingId: ambiguous.readingId, baselineVerifiedAt: new Date(),
  } });
  await assertStop('BASELINE_PROVENANCE');
  // Simulate the atomic result of a future operator-confirmed removal.
  await prisma.$transaction(async (tx) => {
    const event = await tx.weightEvent.findUniqueOrThrow({ where: { readingId: ambiguous.readingId } });
    await tx.weightEventCopy.create({ data: { weightEventId: event.weightEventId, copyId: id(20) } });
    await tx.borrowing.create({ data: {
      copyId: id(20), removalEventId: event.weightEventId,
      lifecycleStatus: 'awaiting_borrower_name', removedAt: ambiguous.measuredAt,
    } });
    await tx.bookCopy.update({ where: { copyId: id(20) }, data: { status: 'awaiting_borrower_name' } });
    await tx.section.update({ where: { sectionId: local }, data: {
      baselineWeightGrams: 1050, baselineReadingId: ambiguous.readingId, baselineVerifiedAt: new Date(),
    } });
  });
  assert.equal((await run()).processed[0].outcome, 'no_change');
  assert.equal(await readingStatus(next), 'processed');
  assert.equal((await sectionState()).baselineReadingId, ambiguous.readingId);
});

test('direct event writers also reject replay once unresolved evidence is deleted', async () => {
  await addCopy(20, 350);
  const unknown = await addReading(local, 41, 1369);
  const returnToBaseline = await run();
  assert.equal(returnToBaseline.processed[0].resolutionStatus, 'unmatched');
  const next = await addReading(local, 42, 1050);
  await prisma.weightEvent.delete({ where: { readingId: unknown.readingId } });
  const before = await snapshotApplicationRows(guard);
  for (const resolve of [resolveUniqueRemoval, resolveUniqueReturn, recordUnresolvedWeightEvent]) {
    assert.deepEqual(await resolve(options(next)), { outcome: 'blocked', reason: 'UNSAFE_QUEUE_REPLAY' });
  }
  assert.deepEqual(await snapshotApplicationRows(guard), before);
});

test('blocks a missing baseline, registration, unsafe review evidence and invalid configuration', async () => {
  const reading = await addReading(local, 42, 1050);
  await assertStop('NOISE_TOLERANCE_INVALID', [local], { noiseToleranceGrams: 'invalid' });
  const registration = await prisma.registrationSession.create({ data: { sectionId: local, adminId, bookId } });
  await assertStop('REGISTRATION_ACTIVE');
  await prisma.registrationSession.delete({ where: { registrationId: registration.registrationId } });
  await assertStop('READING_ORDER_UNSAFE');
  const earlier = await addReading(local, 41, 1396, { processingStatus: 'review_required' });
  await assertStop('EARLIER_READING_UNSAFE');
  await prisma.weightReading.update({ where: { readingId: earlier.readingId }, data: {
    processingStatus: 'ignored', stable: false,
  } });
  await assertStop('MATCH_TOLERANCE_INVALID', [local], { matchingToleranceGrams: 'invalid' });
  await prisma.section.update({ where: { sectionId: local }, data: { baselineWeightGrams: 1399 } });
  await assertStop('BASELINE_INVALID');
  await prisma.section.update({ where: { sectionId: local }, data: {
    baselineWeightGrams: null, baselineReadingId: null, baselineVerifiedAt: null, requiresReconciliation: true,
  } });
  await assertStop('BASELINE_MISSING');
  assert.equal(await readingStatus(reading), 'queued');
  assert.equal(await readingStatus(earlier), 'ignored');
});

test('stops at a queued reading from a replaced sensor', async () => {
  const earlier = await addReading(local, 41, 1050);
  await prisma.device.update({ where: { deviceId: id(5) }, data: { retiredAt: new Date() } });
  await prisma.device.create({ data: {
    deviceId: id(30), sectionId: local, type: 'weight_sensor', sensorId: 'replacement', hardwareAddress: 'queue-new',
  } });
  const later = await addReading(local, 1, 1200, { deviceId: id(30), sensorId: 'replacement' });
  const result = await assertStop('QUEUED_SENSOR_MISMATCH');
  assert.equal(result.readingId, earlier.readingId);
  assert.equal(await readingStatus(later), 'queued');
  const before = await snapshotApplicationRows(guard);
  assert.deepEqual(await resolveUniqueRemoval(options(later)), { outcome: 'blocked', reason: 'QUEUED_SENSOR_MISMATCH' });
  assert.deepEqual(await snapshotApplicationRows(guard), before);
});

test('resolves a pair removal and returns a confirmed loan', async () => {
  await addCopy(20, 350);
  await addCopy(21, 450);
  await addCopy(22, 600);
  const removal = await addReading(local, 41, 600);
  const removed = await run();
  assert.deepEqual(removed.processed[0].copyIds, [id(20), id(21)]);
  await prisma.$transaction([
    prisma.borrowing.updateMany({ where: { copyId: id(20) }, data: {
      lifecycleStatus: 'borrowed', borrowerName: 'Fixture borrower', confirmedAt: removal.measuredAt,
    } }),
    prisma.bookCopy.update({ where: { copyId: id(20) }, data: { status: 'borrowed' } }),
  ]);
  await addReading(local, 42, 950);
  assert.equal((await run()).processed[0].direction, 'return');
  const loan = await prisma.borrowing.findFirstOrThrow({ where: { copyId: id(20) } });
  assert.equal(loan.lifecycleStatus, 'returned');
  assert.equal(loan.borrowerName, 'Fixture borrower');
  assert.ok(loan.returnEventId);
});

test('records mixed-section return evidence without closing either loan', async () => {
  await addCopy(20, 350);
  await addCopy(21, 450, foreign);
  await remove(local, 1050);
  await remove(foreign, 950);
  const reading = await addReading(local, 42, 1850);
  const result = await run();
  assert.equal(result.processed[0].resolutionStatus, 'awaiting_admin_resolution');
  const event = await prisma.weightEvent.findUniqueOrThrow({ where: { readingId: reading.readingId } });
  assert.deepEqual(event.candidateCombinations[0].map(({ originalSectionId }) => originalSectionId), [local, foreign]);
  assert.equal(await prisma.borrowing.count({ where: { returnedAt: null } }), 2);
  assert.equal((await sectionState()).baselineWeightGrams.toString(), '1050');
});

test('records an incomplete search for review without transitioning inventory', async () => {
  await prisma.bookCopy.createMany({ data: Array.from({ length: 25 }, (_, index) => ({
    copyId: id(50 + index), bookId, sectionId: local, registeredWeight: 100,
  })) });
  const reading = await addReading(local, 41, 1300);
  const result = await run();
  assert.equal(result.processed[0].resolutionStatus, 'awaiting_admin_resolution');
  const event = await prisma.weightEvent.findUniqueOrThrow({ where: { readingId: reading.readingId } });
  assert.deepEqual(event.candidateCombinations, []);
  assert.equal(await prisma.bookCopy.count({ where: { status: 'available' } }), 25);
  assert.equal(await prisma.borrowing.count(), 0);
  assert.equal((await sectionState()).baselineReadingId, id(7));
});

async function queueLocalReturn() {
  await addCopy(20, 350);
  await remove(local, 1050);
  return addReading(local, 42, 1400);
}

test('direct return defers on foreign queued evidence and populated sections without an active sensor', async () => {
  const returned = await queueLocalReturn();
  const pending = await addReading(foreign, 41, 1050);
  const before = await snapshotApplicationRows(guard);
  assert.deepEqual(await resolveUniqueReturn(options(returned)),
    { outcome: 'deferred', reason: 'FOREIGN_READING_PENDING' });
  assert.deepEqual(await snapshotApplicationRows(guard), before);

  await prisma.weightReading.delete({ where: { readingId: pending.readingId } });
  await addCopy(21, 350, foreign);
  await prisma.device.update({ where: { deviceId: id(6) }, data: { retiredAt: new Date() } });
  await assertStop('FOREIGN_SECTION_UNSAFE');
  const uninstrumented = await snapshotApplicationRows(guard);
  assert.deepEqual(await resolveUniqueReturn(options(returned)),
    { outcome: 'deferred', reason: 'FOREIGN_SECTION_UNSAFE' });
  assert.deepEqual(await snapshotApplicationRows(guard), uninstrumented);
});

test('considers clock-uncertain foreign readings, unresolved removals and unsafe foreign baselines', async () => {
  const returned = await queueLocalReturn();
  const pending = await addReading(foreign, 41, 1050, {
    measuredAt: new Date(baselineAt.getTime() + 30_000), receivedAt: new Date(baselineAt.getTime() + 30_000),
  });
  assert.equal((await assertStop('FOREIGN_READING_PENDING')).outcome, 'deferred');
  await prisma.weightReading.update({ where: { readingId: pending.readingId }, data: {
    processingStatus: 'review_required',
  } });
  await assertStop('FOREIGN_READING_PENDING');
  await prisma.weightReading.update({ where: { readingId: pending.readingId }, data: { processingStatus: 'queued' } });
  const review = await run([foreign]);
  assert.equal(review.processed[0].resolutionStatus, 'unmatched');
  await assertStop('FOREIGN_UNRESOLVED_REMOVAL');
  await prisma.weightEvent.delete({ where: { readingId: pending.readingId } });
  await assertStop('FOREIGN_SECTION_UNSAFE');
  await prisma.weightReading.delete({ where: { readingId: pending.readingId } });
  await prisma.section.update({ where: { sectionId: foreign }, data: {
    baselineReadingId: null, baselineWeightGrams: null, baselineVerifiedAt: null, requiresReconciliation: true,
  } });
  await assertStop('FOREIGN_SECTION_UNSAFE');
  assert.equal(await readingStatus(returned), 'queued');
});

test('foreign section contention defers a return and concurrent HTTP ingestion remains queued', async () => {
  const returned = await queueLocalReturn();
  const client = await connectClient(testUrlString);
  let ingestion;
  try {
    await client.query('BEGIN');
    await client.query('SELECT section_id FROM sections WHERE section_id = $1 FOR UPDATE', [foreign]);
    ingestion = ingestForeignReading();
    const result = await run();
    assert.equal(result.stops[0].reason, 'FOREIGN_SECTION_LOCK_BUSY');
    assert.equal(await readingStatus(returned), 'queued');
  } finally {
    try { await client.query('ROLLBACK'); } finally { await client.end(); }
  }
  const response = await ingestion;
  assert.equal(response.status, 201);
  assert.equal(await readingStatus(await response.json()), 'queued');
  await assertStop('FOREIGN_READING_PENDING');
});

function ingestForeignReading() {
  return fetch(`http://127.0.0.1:${http.address().port}/api/v1/devices/${id(6)}/readings`, {
    method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      readingId: 'foreign-http', deviceId: id(6), sectionId: foreign, sensorId: 'scale-b',
      weightGrams: 1050, stable: true, sequence: 41, measuredAt: new Date().toISOString(),
    }),
  });
}

async function waitForBlockedBackend(client, blockerPid) {
  for (let attempt = 0; attempt < 75; attempt += 1) {
    const { rows: [blocked] } = await client.query(`
      SELECT pid FROM pg_stat_activity
      WHERE datname = current_database() AND $1::integer = ANY (pg_blocking_pids(pid))
      LIMIT 1
    `, [blockerPid]);
    if (blocked) return blocked.pid;
    await delay(10);
  }
  assert.fail('Expected a database lock wait.');
}

test('foreign ingestion waits when the return gate already holds the section lock', async () => {
  const returned = await queueLocalReturn();
  const client = await connectClient(testUrlString);
  let processing;
  let ingestion;
  try {
    // Pause the final write after the return has checked and locked foreign evidence.
    await client.query(`
      CREATE FUNCTION pause_queue_return() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.baseline_weight_g = 1400 THEN PERFORM pg_advisory_xact_lock(170024, 77); END IF;
        RETURN NEW;
      END; $$;
      CREATE TRIGGER pause_queue_return BEFORE UPDATE ON sections
      FOR EACH ROW EXECUTE FUNCTION pause_queue_return();
    `);
    const { rows: [{ pid }] } = await client.query('SELECT pg_backend_pid() AS pid');
    await client.query('SELECT pg_advisory_lock(170024, 77)');
    processing = run();
    const processorPid = await waitForBlockedBackend(client, pid);
    ingestion = ingestForeignReading();
    await waitForBlockedBackend(client, processorPid);
    assert.equal(await readingStatus(returned), 'queued');
  } finally {
    try {
      await client.query('SELECT pg_advisory_unlock(170024, 77)');
      await Promise.allSettled([processing, ingestion]);
      await client.query('DROP TRIGGER IF EXISTS pause_queue_return ON sections; DROP FUNCTION IF EXISTS pause_queue_return();');
    } finally {
      await client.end();
    }
  }
  assert.equal((await processing).processed[0].direction, 'return');
  assert.equal(await readingStatus(returned), 'processed');
  const response = await ingestion;
  assert.equal(response.status, 201);
  assert.equal(await readingStatus(await response.json()), 'queued');
});

test('advisory contention defers and concurrent calls cannot consume a reading twice', async () => {
  await addCopy(20, 350);
  const reading = await addReading(local, 41, 1050);
  const client = await connectClient(testUrlString);
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(170024, 5)');
    assert.equal((await assertStop('RESOLUTION_LOCK_BUSY')).outcome, 'deferred');
  } finally {
    try { await client.query('ROLLBACK'); } finally { await client.end(); }
  }
  const results = await Promise.all([run(), run(), run(), run()]);
  assert.equal(results.flatMap(({ processed }) => processed).length, 1);
  assert.equal(await readingStatus(reading), 'processed');
  assert.equal(await prisma.weightEvent.count(), 1);
  assert.equal(await prisma.borrowing.count(), 1);
});

test('a late write failure rolls back only its reading and permits an explicit retry', async () => {
  await addCopy(20, 350);
  await addCopy(21, 450);
  const first = await addReading(local, 41, 1050);
  const second = await addReading(local, 42, 600);
  const client = await connectClient(testUrlString);
  try {
    await client.query(`
    CREATE FUNCTION fail_queue_baseline() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF NEW.baseline_weight_g = 600 THEN RAISE EXCEPTION 'fixture failure'; END IF;
      RETURN NEW;
    END; $$;
    CREATE TRIGGER fail_queue_baseline BEFORE UPDATE ON sections
    FOR EACH ROW EXECUTE FUNCTION fail_queue_baseline();
    `);
    const result = await run();
    assert.equal(result.outcome, 'stalled');
    assert.deepEqual(result.processed.map(({ readingId }) => readingId), [first.readingId]);
    assert.deepEqual(result.stops, [{ sectionId: local, outcome: 'failed', reason: 'PROCESSING_FAILED' }]);
    assert.equal(await readingStatus(second), 'queued');
    assert.equal((await sectionState()).baselineReadingId, first.readingId);
    assert.equal(await prisma.weightEvent.count(), 1);
    assert.equal(await prisma.weightEventCopy.count(), 1);
    assert.equal(await prisma.borrowing.count(), 1);
    assert.equal((await prisma.bookCopy.findUnique({ where: { copyId: id(21) } })).status, 'available');
  } finally {
    try {
      await client.query('DROP TRIGGER IF EXISTS fail_queue_baseline ON sections; DROP FUNCTION IF EXISTS fail_queue_baseline();');
    } finally {
      await client.end();
    }
  }
  assert.equal((await run()).processed[0].readingId, second.readingId);
  assert.equal(await prisma.borrowing.count(), 2);
});

test('rejects invalid limits and section lists before attempting work', async () => {
  await assert.rejects(run([local], { limit: 0 }), RangeError);
  await assert.rejects(run([local], { limit: 101 }), RangeError);
  await assert.rejects(run(['invalid']), TypeError);
  await assert.rejects(run(Array(1)), TypeError);
  await assert.rejects(run([]), TypeError);
});
