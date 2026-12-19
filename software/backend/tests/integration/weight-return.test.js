import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { after, afterEach, before, beforeEach, test } from 'node:test';
import { resolveUniqueRemoval, resolveUniqueReturn } from '../../src/services/weight-resolution.service.js';
import { processWeightQueue } from '../../src/services/weight-queue.service.js';
import {
  assertEventHandshake, openEventStream, readPendingEvent, readReturnedFrame,
} from './event-stream.js';
import {
  connectClient, countApplicationRows, snapshotApplicationRows, testUrlString, verifyTestDatabase,
} from './test-database.js';

const guard = await verifyTestDatabase();
process.env.DATABASE_URL = testUrlString;
const { prisma, disconnectDatabase } = await import('../../src/config/database.js');
const id = (n) => `7b000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const local = id(3), foreign = id(4), bookId = id(9), adminId = id(10);
const sections = [local, foreign];
const baselineAt = new Date('2026-01-02T03:04:05.000Z');
const token = randomBytes(32).toString('hex');
process.env.SMART_BOOKSHELF_DEVICE_CONTROLLERS = JSON.stringify([
  { tokenDigest: createHash('sha256').update(token).digest('hex'), deviceIds: [id(5)] },
]);
const { app } = await import('../../src/app.js');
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

async function get(path) {
  const response = await fetch(origin() + '/api/v1' + path);
  assert.equal(response.status, 200);
  return response.json();
}

function readingData(sectionId, sequence, weightGrams, extra = {}) {
  const measuredAt = new Date(baselineAt.getTime() + (sequence - 10) * 1000);
  const localSection = sectionId === local;
  return {
    deviceId: localSection ? id(5) : id(6), sectionId, sensorId: localSection ? 'scale-a' : 'scale-b',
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

function resolve(reading, service = resolveUniqueReturn) {
  return service({
    sectionId: reading.sectionId, readingId: reading.readingId, noiseToleranceGrams: '5', matchingToleranceGrams: '5',
  });
}

async function remove(sectionId, weightGrams) {
  const reading = await addReading(sectionId, 11, weightGrams);
  const result = await resolve(reading, resolveUniqueRemoval);
  assert.equal(result.outcome, 'resolved');
  return result;
}

async function confirm(copyId, confirmedAt = new Date(baselineAt.getTime() + 1500)) {
  await prisma.$transaction([
    prisma.borrowing.updateMany({
      where: { copyId, lifecycleStatus: 'awaiting_borrower_name' },
      data: { lifecycleStatus: 'borrowed', borrowerName: 'Fixture borrower', confirmedAt },
    }),
    prisma.bookCopy.update({ where: { copyId }, data: { status: 'borrowed' } }),
  ]);
}

before(async () => {
  http = app.listen(0, '127.0.0.1');
  await once(http, 'listening');
});

beforeEach(async () => {
  await prisma.$transaction(async (tx) => {
    await tx.bookcase.create({ data: { bookcaseId: id(1), name: 'Return fixtures' } });
    await tx.shelf.create({ data: { shelfId: id(2), bookcaseId: id(1), shelfNumber: 1 } });
    await tx.book.create({ data: { bookId, title: 'Return fixture', author: 'Test' } });
    await tx.admin.create({ data: { adminId, email: 'return@example.test', passwordHash: 'fixture-only' } });
    for (const [index, sectionId] of sections.entries()) {
      await tx.section.create({
        data: { sectionId, shelfId: id(2), position: index + 1, side: index === 0 ? 'left' : 'right' },
      });
      await tx.device.create({ data: {
        deviceId: id(5 + index), sectionId, type: 'weight_sensor', sensorId: index === 0 ? 'scale-a' : 'scale-b',
        hardwareAddress: `return-fixture-${index}`,
      } });
      await tx.weightReading.create({
        data: readingData(sectionId, 10, '1400', { readingId: id(7 + index), processingStatus: 'processed' }),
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

async function assertNoWrite(reading, expected) {
  const before = await snapshotApplicationRows(guard);
  assert.deepEqual(await resolve(reading), expected);
  assert.deepEqual(await snapshotApplicationRows(guard), before);
}

function readLoans(copyIds) {
  return prisma.borrowing.findMany({ where: { copyId: { in: copyIds } }, orderBy: { copyId: 'asc' } });
}

async function verifyReturn(reading, result, originalLoans, previousGrams, delta) {
  assert.equal(result.outcome, 'resolved');
  const copyIds = originalLoans.map(({ copyId }) => copyId);
  assert.deepEqual(result.copyIds, copyIds);
  const event = await prisma.weightEvent.findUniqueOrThrow({
    where: { weightEventId: result.weightEventId }, include: { copies: true, returnBorrowings: true },
  });
  assert.equal(event.readingId, reading.readingId);
  assert.equal(event.sectionId, reading.sectionId);
  assert.equal(event.direction, 'return');
  assert.equal(event.resolutionStatus, 'resolved');
  assert.equal(event.previousWeightGrams.toString(), previousGrams);
  assert.equal(event.currentWeightGrams.toString(), reading.weightGrams.toString());
  assert.equal(event.deltaWeightGrams.toString(), delta);
  assert.deepEqual(event.candidateCombinations, [copyIds.map((copyId) => ({ copyId, bookId, title: 'Return fixture' }))]);
  assert.deepEqual(event.copies.map(({ copyId }) => copyId).sort(), copyIds);
  assert.deepEqual(event.detectedAt, event.resolvedAt);
  assert.ok(event.resolvedAt >= reading.measuredAt && event.resolvedAt >= reading.receivedAt);
  const expectedLoans = originalLoans.map((loan) => ({
    ...loan, returnedAt: reading.measuredAt, returnEventId: event.weightEventId,
    lifecycleStatus: loan.confirmedAt ? 'returned' : 'returned_unconfirmed',
  }));
  assert.deepEqual(await readLoans(copyIds), expectedLoans);
  assert.deepEqual(event.returnBorrowings.sort((a, b) => a.copyId.localeCompare(b.copyId)), expectedLoans);
  const copies = await prisma.bookCopy.findMany({ where: { copyId: { in: copyIds } } });
  assert.ok(copies.every((copy) => copy.sectionId === reading.sectionId && copy.status === 'available'));
  const processed = await prisma.weightReading.findUniqueOrThrow({ where: { readingId: reading.readingId } });
  assert.deepEqual(processed, { ...reading, processingStatus: 'processed' });
  const section = await prisma.section.findUniqueOrThrow({ where: { sectionId: reading.sectionId } });
  assert.equal(section.baselineWeightGrams.toString(), reading.weightGrams.toString());
  assert.equal(section.baselineReadingId, reading.readingId);
  assert.deepEqual(section.baselineVerifiedAt, event.resolvedAt);
  assert.equal(section.requiresReconciliation, false);
  return { event, section };
}

test('confirmed remove-and-return preserves loan history, the newer observation and public inventory', async (t) => {
  const copy = await addCopy(20, 350);
  const untouched = await addCopy(21, 450);
  await remove(local, '1050');
  await confirm(copy.copyId);
  const loans = await readLoans([copy.copyId]);
  const reading = await addReading(local, 12, '1400.125');
  const newer = await addReading(local, 13, '1410');
  await prisma.section.update({ where: { sectionId: local }, data: {
    currentWeightGrams: newer.weightGrams, weightMeasuredAt: newer.measuredAt,
  } });
  const before = await prisma.section.findUniqueOrThrow({ where: { sectionId: local } });
  t.mock.timers.enable({ apis: ['setInterval'] });
  const stream = await subscribe(t);
  const resolving = resolve(reading);
  const frame = await readReturnedFrame(stream, loans[0], local);
  const [detail, inventory] = await Promise.all([
    get(`/borrowings/${loans[0].borrowingId}`), get(`/copies/${copy.copyId}`),
  ]);
  assert.equal(detail.lifecycleStatus, 'returned');
  assert.equal(detail.returnedAt, reading.measuredAt.toISOString());
  assert.equal(inventory.copyId, copy.copyId);
  assert.equal(inventory.status, 'available');
  const result = await resolving;
  const { event, section } = await verifyReturn(reading, result, loans, '1050', '350.125');
  assert.equal(section.currentWeightGrams.toString(), '1410');
  assert.deepEqual(section.weightMeasuredAt, newer.measuredAt);
  assert.deepEqual(await prisma.bookCopy.findUnique({ where: { copyId: copy.copyId } }), copy);
  assert.deepEqual(await prisma.bookCopy.findUnique({ where: { copyId: untouched.copyId } }), untouched);
  assert.deepEqual(await prisma.weightReading.findUnique({ where: { readingId: newer.readingId } }), newer);

  const showsAvailable = (copies) => copies.some(({ copyId, status }) => copyId === copy.copyId && status === 'available');
  const book = (await get('/books')).items[0];
  assert.equal(book.availability.availableCopies, 2);
  assert.ok(showsAvailable(book.copies));
  assert.equal((await get(`/books/${bookId}`)).bookId, bookId);
  assert.ok(showsAvailable((await get(`/books/${bookId}/copies`)).items));
  assert.ok(showsAvailable((await get('/copies')).items));
  assert.equal((await get(`/copies/${copy.copyId}`)).status, 'available');
  assert.equal((await get(`/copies/${copy.copyId}/location`)).status, 'available');
  assert.ok(showsAvailable((await get(`/sections/${local}`)).copies));
  assert.ok(showsAvailable((await get(`/sections/${local}/copies`)).items));
  for (const bookcase of [(await get('/bookcases')).items[0], await get(`/bookcases/${id(1)}`)]) {
    assert.ok(showsAvailable(bookcase.shelves[0].sections[0].copies));
  }
  await assertQuiet(t, stream);
  t.diagnostic(JSON.stringify({ returnSseEvidence: { frame, lifecycleStatus: detail.lifecycleStatus,
    returnedAt: detail.returnedAt, copyStatus: inventory.status } }));
  t.diagnostic(JSON.stringify({ returnEvidence: { priorLoan: loans[0], baselineBefore: before.baselineWeightGrams,
    baselineAfter: section.baselineWeightGrams, latest: section.currentWeightGrams, event } }));
});

test('unconfirmed return closes the original pending loan and keeps borrower fields null', async (t) => {
  const copy = await addCopy(20, 350);
  await remove(local, '1050');
  const loans = await readLoans([copy.copyId]);
  const reading = await addReading(local, 12, 1400);
  t.mock.timers.enable({ apis: ['setInterval'] });
  const stream = await subscribe(t);
  const result = await resolve(reading);
  const { event } = await verifyReturn(reading, result, loans, '1050', '350');
  assert.equal(event.returnBorrowings[0].lifecycleStatus, 'returned_unconfirmed');
  await readReturnedFrame(stream, loans[0], local);
  const snapshot = await snapshotApplicationRows(guard);
  const replay = await fetch(`${origin()}/api/v1/devices/${reading.deviceId}/readings`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({
      readingId: reading.deviceMessageId, deviceId: reading.deviceId, sectionId: local, sensorId: reading.sensorId,
      weightGrams: 1400, stable: true, sequence: Number(reading.sequence), measuredAt: reading.measuredAt.toISOString(),
    }),
  });
  assert.equal(replay.status, 200);
  assert.equal((await replay.json()).readingId, reading.readingId);
  assert.deepEqual(await snapshotApplicationRows(guard), snapshot);
  await assertQuiet(t, stream);
  t.diagnostic(JSON.stringify({ returnEvidence: { before: loans[0], after: event.returnBorrowings[0] } }));
});

for (const mixed of [false, true]) {
  test(`multiple ${mixed ? 'mixed' : 'confirmed'} returns share one event and preserve historic loans`, async (t) => {
    const first = await addCopy(20, 350);
    const second = await addCopy(21, 450);
    await addCopy(22, 600);
    await remove(local, '600');
    await confirm(first.copyId);
    if (!mixed) await confirm(second.copyId);
    const loans = await readLoans([first.copyId, second.copyId]);
    const reading = await addReading(local, 12, 1400);
    t.mock.timers.enable({ apis: ['setInterval'] });
    const subscribers = await Promise.all([subscribe(t), subscribe(t)]);
    const results = await Promise.all(Array.from({ length: 4 }, () => resolve(reading)));
    const result = results.find(({ outcome }) => outcome === 'resolved');
    assert.ok(result);
    for (const replay of results.filter((item) => item !== result)) {
      assert.deepEqual(replay, { ...result, outcome: 'already_resolved' });
    }
    const { event, section } = await verifyReturn(reading, result, loans, '600', '800');
    assert.equal(await prisma.borrowing.count(), 2);
    const frames = [];
    for (const loan of loans) {
      const [firstFrame, secondFrame] = await Promise.all(subscribers.map((stream) => readReturnedFrame(stream, loan, local)));
      assert.equal(firstFrame, secondFrame);
      frames.push(firstFrame);
    }
    await assertQuiet(t, ...subscribers);
    if (mixed) {
      const rest = await Promise.all(loans.map(async ({ borrowingId, copyId }) => ({
        borrowingId, copyId, lifecycleStatus: (await get(`/borrowings/${borrowingId}`)).lifecycleStatus,
        copyStatus: (await get(`/copies/${copyId}`)).status,
      })));
      assert.deepEqual(rest.map(({ lifecycleStatus, copyStatus }) => [lifecycleStatus, copyStatus]),
        [['returned', 'available'], ['returned_unconfirmed', 'available']]);
      t.diagnostic(JSON.stringify({ returnSseEvidence: { frames, rest } }));
    }
    t.diagnostic(JSON.stringify({ returnEvidence: { results, event, baselineAfter: section.baselineWeightGrams } }));
  });
}

test('a historical retry after re-borrowing leaves the newer borrowing untouched', async (t) => {
  const copy = await addCopy(20, 350);
  await remove(local, '1050');
  const reading = await addReading(local, 12, 1400);
  const result = await resolve(reading);
  const later = await addReading(local, 13, 1050);
  assert.equal((await resolve(later, resolveUniqueRemoval)).outcome, 'resolved');
  assert.equal(await prisma.borrowing.count({ where: { copyId: copy.copyId, returnedAt: null } }), 1);
  t.mock.timers.enable({ apis: ['setInterval'] });
  const stream = await subscribe(t);
  await assertNoWrite(reading, { ...result, outcome: 'already_resolved' });

  await prisma.weightEventCopy.deleteMany({ where: { weightEventId: result.weightEventId } });
  await assertNoWrite(reading, { outcome: 'blocked', reason: 'EXISTING_RETURN_INCONSISTENT' });
  await assertQuiet(t, stream);
});

test('foreign, mixed-section, and competing local and foreign explanations are left unresolved', async (t) => {
  await addCopy(20, 350, foreign);
  await remove(foreign, '1050');
  t.mock.timers.enable({ apis: ['setInterval'] });
  const stream = await subscribe(t);
  const foreignReturn = await addReading(local, 11, 1750);
  await assertNoWrite(foreignReturn, { outcome: 'deferred', reason: 'WRONG_SECTION_RETURN' });
  await prisma.weightReading.delete({ where: { readingId: foreignReturn.readingId } });

  await addCopy(21, 350, local);
  await remove(local, '1050');
  assert.equal((await readPendingEvent(stream)).copyId, id(21));
  const reading = await addReading(local, 12, 1400);
  await assertNoWrite(reading, { outcome: 'ambiguous', reason: 'ambiguous_return' });
  await prisma.weightReading.update({ where: { readingId: reading.readingId }, data: { weightGrams: 1750 } });
  await assertNoWrite(reading, { outcome: 'deferred', reason: 'WRONG_SECTION_RETURN' });
  await prisma.weightReading.update({ where: { readingId: reading.readingId }, data: { weightGrams: 1450 } });
  await assertNoWrite(reading, { outcome: 'unmatched', reason: 'unmatched_return' });
  await assertQuiet(t, stream);
});

test('search-state exhaustion preserves the entire candidate set and the reading', async () => {
  await prisma.bookCopy.createMany({ data: Array.from({ length: 24 }, (_, n) => ({
    copyId: id(30 + n), bookId, sectionId: local, registeredWeight: 100,
  })) });
  // Provide a complete historical removal and its open loans without running a search for that removal.
  const copies = await prisma.bookCopy.findMany({ where: { sectionId: local }, orderBy: { copyId: 'asc' } });
  const historical = await addReading(local, 9, 1000, { processingStatus: 'processed' });
  const event = await prisma.weightEvent.create({
    data: {
      readingId: historical.readingId, sectionId: local, previousWeightGrams: 3400, currentWeightGrams: 1000,
      deltaWeightGrams: -2400, direction: 'removal', resolutionStatus: 'resolved',
      detectedAt: historical.receivedAt, resolvedAt: historical.receivedAt,
    },
  });
  await prisma.$transaction([
    prisma.weightEventCopy.createMany({ data: copies.map(({ copyId }) => ({ copyId, weightEventId: event.weightEventId })) }),
    prisma.borrowing.createMany({ data: copies.map(({ copyId }) => ({
      copyId, removalEventId: event.weightEventId, removedAt: historical.measuredAt,
    })) }),
    prisma.bookCopy.updateMany({ where: { sectionId: local }, data: { status: 'awaiting_borrower_name' } }),
  ]);
  const reading = await addReading(local, 11, 2650);
  await assertNoWrite(reading, { outcome: 'search_limit_exceeded', reason: 'STATE_LIMIT' });
});

test('missing original associations and impossible confirmation chronology cannot close a loan', async (t) => {
  const copy = await addCopy(20, 350);
  const removal = await remove(local, '1050');
  const reading = await addReading(local, 12, 1400);
  await confirm(copy.copyId, new Date(reading.measuredAt.getTime() + 1));
  t.mock.timers.enable({ apis: ['setInterval'] });
  const stream = await subscribe(t);
  await assertNoWrite(reading, { outcome: 'blocked', reason: 'RETURN_CHRONOLOGY_INVALID' });
  await prisma.weightEventCopy.deleteMany({ where: { weightEventId: removal.weightEventId } });
  await assertNoWrite(reading, { outcome: 'blocked', reason: 'BASELINE_PROVENANCE' });
  await assertQuiet(t, stream);
});

test('registration, missing baseline and unresolved events block a plausible return', async (t) => {
  await addCopy(20, 350);
  await remove(local, '1050');
  const reading = await addReading(local, 12, 1400);
  const baseline = await prisma.section.findUniqueOrThrow({ where: { sectionId: local } });
  t.mock.timers.enable({ apis: ['setInterval'] });
  const stream = await subscribe(t);
  const registration = await prisma.registrationSession.create({ data: { sectionId: local, adminId, bookId } });
  await assertNoWrite(reading, { outcome: 'blocked', reason: 'REGISTRATION_ACTIVE' });
  await prisma.registrationSession.delete({ where: { registrationId: registration.registrationId } });
  await prisma.section.update({ where: { sectionId: local }, data: {
    baselineWeightGrams: null, baselineVerifiedAt: null, baselineReadingId: null, requiresReconciliation: true,
  } });
  await assertNoWrite(reading, { outcome: 'blocked', reason: 'BASELINE_MISSING' });
  const { baselineWeightGrams, baselineVerifiedAt, baselineReadingId, requiresReconciliation } = baseline;
  await prisma.section.update({ where: { sectionId: local }, data: {
    baselineWeightGrams: '1049', baselineVerifiedAt, baselineReadingId, requiresReconciliation,
  } });
  await assertNoWrite(reading, { outcome: 'blocked', reason: 'BASELINE_INVALID' });
  await prisma.section.update({ where: { sectionId: local }, data: { baselineWeightGrams } });
  await prisma.weightEvent.create({ data: {
    readingId: reading.readingId, sectionId: local, direction: 'return', resolutionStatus: 'unmatched',
    previousWeightGrams: 1050, currentWeightGrams: 1400, deltaWeightGrams: 350, detectedAt: reading.receivedAt,
  } });
  await assertNoWrite(reading, { outcome: 'blocked', reason: 'WEIGHT_EVENT_UNRESOLVED' });
  await assertQuiet(t, stream);
});

test('a no-change reading and an unsafe return sequence leave the stream silent', async (t) => {
  await addCopy(20, 350);
  await remove(local, '1050');
  await addReading(local, 12, 1052);
  t.mock.timers.enable({ apis: ['setInterval'] });
  const stream = await subscribe(t);
  const noChange = await processWeightQueue({ sectionIds: [local] });
  assert.deepEqual(noChange.processed.map(({ outcome }) => outcome), ['no_change']);
  const gap = await addReading(local, 14, 1400);
  await assertNoWrite(gap, { outcome: 'blocked', reason: 'READING_ORDER_UNSAFE' });
  await assertQuiet(t, stream);
});

test('a cross-section resolver sees a competing removal committed under the shared lock', async () => {
  await addCopy(20, 350);
  await remove(local, '1050');
  await addCopy(21, 350, foreign);
  const returning = await addReading(local, 12, 1400);
  const removing = await addReading(foreign, 11, 1050);
  const client = await connectClient(testUrlString);
  let removalPromise;
  let returnPromise;
  try {
    await client.query('BEGIN');
    await client.query('SELECT section_id FROM sections WHERE section_id = $1 FOR UPDATE', [foreign]);
    removalPromise = resolve(removing, resolveUniqueRemoval);
    let lockHeld = false;
    for (let attempt = 0; attempt < 50 && !lockHeld; attempt++) {
      const { rows } = await client.query(`
        SELECT EXISTS (SELECT FROM pg_locks WHERE locktype = 'advisory' AND classid = 170024
          AND objid = 5 AND database = (SELECT oid FROM pg_database WHERE datname = current_database())
          AND granted) AS held
      `);
      lockHeld = rows[0].held;
      if (!lockHeld) await delay(10);
    }
    assert.ok(lockHeld, 'removal must hold the shared lock while waiting for its section');
    returnPromise = resolve(returning);
  } finally {
    await client.query('ROLLBACK');
    await client.end();
  }
  assert.equal((await removalPromise).outcome, 'resolved');
  assert.deepEqual(await returnPromise, { outcome: 'ambiguous', reason: 'ambiguous_return' });
  assert.equal(await prisma.borrowing.count({ where: { returnedAt: null } }), 2);
  assert.equal(await prisma.weightEvent.count({ where: { direction: 'return' } }), 0);
});

test('shared advisory lock contention defers safely without touching records', async (t) => {
  await addCopy(20, 350);
  await remove(local, '1050');
  const reading = await addReading(local, 12, 1400);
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

test('forced late baseline update failure rolls back borrowing closures, copies and event records', async (t) => {
  await addCopy(20, 350);
  await addCopy(21, 450);
  await remove(local, '600');
  const loans = await readLoans([id(20), id(21)]);
  const reading = await addReading(local, 12, 1400);
  t.mock.timers.enable({ apis: ['setInterval'] });
  const stream = await subscribe(t);
  const before = await snapshotApplicationRows(guard);
  const client = await connectClient(testUrlString);
  try {
    await client.query('ALTER TABLE sections ADD CONSTRAINT return_test_reject_baseline CHECK (baseline_weight_g IS DISTINCT FROM 1400) NOT VALID');
    try {
      await assert.rejects(resolve(reading), /return_test_reject_baseline/);
      assert.deepEqual(await snapshotApplicationRows(guard), before);
    } finally {
      await client.query('ALTER TABLE sections DROP CONSTRAINT return_test_reject_baseline');
    }
  } finally {
    await client.end();
  }
  await assertQuiet(t, stream);
  assert.equal((await resolve(reading)).outcome, 'resolved');
  for (const loan of loans) await readReturnedFrame(stream, loan, local);
  await assertQuiet(t, stream);
});
