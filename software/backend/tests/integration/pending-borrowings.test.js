import assert from 'node:assert/strict';
import { once } from 'node:events';
import { after, afterEach, before, beforeEach, test } from 'node:test';
import { recordUnresolvedWeightEvent, resolveUniqueRemoval, resolveUniqueReturn } from '../../src/services/weight-resolution.service.js';
import {
  countApplicationRows, snapshotApplicationRows, testUrlString, verifyTestDatabase,
} from './test-database.js';

const guard = await verifyTestDatabase();
process.env.DATABASE_URL = testUrlString;
const { app } = await import('../../src/app.js');
const { prisma, disconnectDatabase } = await import('../../src/config/database.js');
const id = (n) => `81000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const [bookcaseId, shelfId, sectionId, spareId, deviceId, bookId, baselineId] = [1, 2, 3, 4, 5, 6, 7].map(id);
const baselineAt = new Date('2026-01-02T03:04:05.000Z');
const measuredAt = new Date('2026-01-02T03:04:06.000Z');
const book = { bookId, title: 'Pending fixture', author: 'Harness', isbn: null };
const adminId = id(8);
let http;

async function listen() {
  http = app.listen(0, '127.0.0.1');
  await once(http, 'listening');
}

async function close() {
  if (http?.listening) await new Promise((resolve) => http.close(resolve));
}

const addCopy = (number, registeredWeight) => prisma.bookCopy.create({
  data: { copyId: id(number), bookId, sectionId, registeredWeight },
});

function reading(sequence, grams, extra = {}) {
  return {
    deviceId, sectionId, sensorId: 'pending-scale', sequence: BigInt(sequence), deviceMessageId: `pending-${sequence}`,
    weightGrams: grams, stable: true, measuredAt, receivedAt: measuredAt, processingStatus: 'queued', ...extra,
  };
}

async function resolve(sequence, grams, service = resolveUniqueRemoval, at = measuredAt) {
  const { readingId } = await prisma.weightReading.create({
    data: reading(sequence, grams, { measuredAt: at, receivedAt: at }),
  });
  return service({ sectionId, readingId, noiseToleranceGrams: '5', matchingToleranceGrams: '5' });
}

async function event(number, { direction = 'removal', resolutionStatus = 'unmatched', at = measuredAt,
  candidateCombinations = [], stable = true } = {}) {
  const currentWeightGrams = direction === 'removal' ? 1050 : 1750;
  const row = await prisma.weightReading.create({ data: reading(number, currentWeightGrams, {
    processingStatus: 'processed', measuredAt: at, receivedAt: at, stable,
  }) });
  return prisma.weightEvent.create({ data: {
    weightEventId: id(number), readingId: row.readingId, sectionId, direction, resolutionStatus,
    previousWeightGrams: 1400, currentWeightGrams, deltaWeightGrams: currentWeightGrams - 1400,
    detectedAt: new Date(at.getTime() + 1000),
    resolvedAt: ['resolved', 'dismissed'].includes(resolutionStatus) ? new Date(at.getTime() + 1000) : null,
    candidateCombinations,
  } });
}

async function get(query = '') {
  const response = await fetch(`http://127.0.0.1:${http.address().port}/api/v1/borrowings/pending${query}`);
  return { status: response.status, body: await response.json() };
}

async function page(query) {
  const response = await get(query);
  assert.equal(response.status, 200);
  return response.body;
}

before(listen);
beforeEach(async () => {
  await prisma.$transaction(async (tx) => {
    await tx.bookcase.create({ data: { bookcaseId, name: 'Pending fixtures' } });
    await tx.shelf.create({ data: { shelfId, bookcaseId, shelfNumber: 1 } });
    await tx.section.createMany({ data: [
      { sectionId, shelfId, position: 1, side: 'left' }, { sectionId: spareId, shelfId, position: 2, side: 'right' },
    ] });
    await tx.device.create({ data: {
      deviceId, sectionId, type: 'weight_sensor', sensorId: 'pending-scale', hardwareAddress: 'private-test-hardware',
    } });
    await tx.book.create({ data: book });
    await tx.weightReading.create({ data: reading(40, 1400, {
      readingId: baselineId, processingStatus: 'processed', measuredAt: baselineAt, receivedAt: baselineAt,
    }) });
    await tx.section.update({ where: { sectionId }, data: {
      baselineWeightGrams: 1400, baselineReadingId: baselineId, baselineVerifiedAt: baselineAt,
      requiresReconciliation: false, currentWeightGrams: 1400, weightMeasuredAt: baselineAt,
    } });
  });
});

afterEach(async () => {
  await prisma.$transaction([
    prisma.borrowing.deleteMany({ where: { copy: { sectionId } } }),
    prisma.weightEventCopy.deleteMany({ where: { weightEvent: { sectionId } } }),
    prisma.weightEvent.deleteMany({ where: { sectionId } }),
    prisma.registrationSession.deleteMany({ where: { sectionId } }),
    prisma.section.update({ where: { sectionId }, data: {
      baselineReadingId: null, baselineVerifiedAt: null, baselineWeightGrams: null, requiresReconciliation: true,
    } }),
    prisma.weightReading.deleteMany({ where: { deviceId } }),
    prisma.bookCopy.deleteMany({ where: { sectionId } }),
    prisma.book.delete({ where: { bookId } }),
    prisma.device.delete({ where: { deviceId } }),
    prisma.section.deleteMany({ where: { shelfId } }),
    prisma.shelf.delete({ where: { shelfId } }),
    prisma.bookcase.delete({ where: { bookcaseId } }),
    prisma.admin.deleteMany({ where: { adminId } }),
  ]);
});

after(async () => {
  try {
    await close();
    assert.ok(Object.values(await countApplicationRows(guard)).every((count) => count === 0));
  } finally {
    try { await disconnectDatabase(); } finally { await guard.end(); }
  }
});

test('empty feed returns an empty page', async (t) => {
  const response = await get();
  assert.deepEqual(response, { status: 200, body: { items: [], nextCursor: null } });
  t.diagnostic(JSON.stringify({ pendingEvidence: response }));
});

test('one removal exposes only public fields and survives reconnect without writes', async () => {
  const copy = await addCopy(20, 350);
  const removal = await resolve(41, 1050);
  assert.equal(removal.outcome, 'resolved');
  const loan = await prisma.borrowing.findFirstOrThrow({ where: { removalEventId: removal.weightEventId } });
  const before = await snapshotApplicationRows(guard);
  const expected = { items: [{
    type: 'borrowing', borrowingId: loan.borrowingId, copyId: copy.copyId, weightEventId: removal.weightEventId,
    book, removedAt: measuredAt.toISOString(), confirmedAt: null, returnedAt: null,
    lifecycleStatus: 'awaiting_borrower_name',
  }], nextCursor: null };
  assert.deepEqual(await page(), expected);
  await close();
  await listen();
  assert.deepEqual(await page(), expected);
  assert.deepEqual(await snapshotApplicationRows(guard), before);
});

test('mixed feed preserves copy grouping and paginates across deterministic timestamp ties', async (t) => {
  for (const [number, grams] of [[20, 350], [21, 450], [22, 600], [23, 600]]) await addCopy(number, grams);
  const removal = await resolve(41, 600);
  assert.equal(removal.outcome, 'resolved');
  const ambiguity = await resolve(42, 0, recordUnresolvedWeightEvent);
  assert.equal(ambiguity.resolutionStatus, 'awaiting_candidate_selection');
  const unmatched = await event(60);
  const reviewAt = new Date(measuredAt.getTime() - 1000);
  const review = await event(61, {
    resolutionStatus: 'awaiting_admin_resolution',
    candidateCombinations: [[{ copyId: id(22), bookId, title: book.title, private: 'do not expose' }]],
    at: reviewAt,
  });
  const before = await snapshotApplicationRows(guard);
  const result = await page();
  assert.equal(result.nextCursor, null);
  const loans = await prisma.borrowing.findMany({
    where: { removalEventId: removal.weightEventId }, orderBy: { borrowingId: 'asc' },
  });
  assert.deepEqual(result.items.slice(0, 2), loans.map(({ borrowingId, copyId, removalEventId }) => ({
    type: 'borrowing', borrowingId, copyId, weightEventId: removalEventId, book,
    removedAt: measuredAt.toISOString(), confirmedAt: null, returnedAt: null, lifecycleStatus: 'awaiting_borrower_name',
  })));
  const tiedEvents = [
    { weightEventId: ambiguity.weightEventId, resolutionStatus: 'awaiting_candidate_selection',
      candidateCombinations: [22, 23].map((number) => [{ copyId: id(number), bookId, title: book.title }]) },
    { weightEventId: unmatched.weightEventId, resolutionStatus: 'unmatched', candidateCombinations: [] },
  ].sort((a, b) => a.weightEventId.localeCompare(b.weightEventId));
  assert.deepEqual(result.items.slice(2), [
    ...tiedEvents.map((item) => ({
      type: 'weight_event', sectionId, direction: 'removal', removedAt: measuredAt.toISOString(), ...item,
    })),
    { type: 'weight_event', weightEventId: review.weightEventId, sectionId, direction: 'removal',
      removedAt: reviewAt.toISOString(),
      resolutionStatus: 'awaiting_admin_resolution', candidateCombinations: [] },
  ]);
  const collected = [];
  let cursor;
  do {
    const resultPage = await page(`?limit=1${cursor ? '&cursor=' + cursor : ''}`);
    assert.equal(resultPage.items.length, 1);
    collected.push(...resultPage.items);
    assert.ok(collected.length <= 5, 'pagination must terminate');
    cursor = resultPage.nextCursor;
  } while (cursor);
  assert.deepEqual(collected, result.items);
  assert.deepEqual(await snapshotApplicationRows(guard), before);
  t.diagnostic(JSON.stringify({ pendingEvidence: result }));
});

test('invalid or inconsistent candidate evidence stays visible without selectable combinations', async () => {
  await addCopy(20, 350);
  await addCopy(21, 350);
  const candidate = (number) => ({ copyId: id(number), bookId, title: book.title });
  const valid = [[{ ...candidate(20), internal: 'secret' }], [candidate(21)]];
  for (const [number, candidateCombinations, stable] of [
    [60, valid, true], [61, [[candidate(20)]], true], [62, [[candidate(20)], [candidate(20)]], true],
    [63, valid, false], [64, [[candidate(20)], [{ ...candidate(21), copyId: 'bad' }]], true],
  ]) {
    await event(number, { resolutionStatus: 'awaiting_candidate_selection', candidateCombinations, stable });
  }
  const before = await snapshotApplicationRows(guard);
  const { items } = await page();
  assert.equal(items.length, 5);
  assert.deepEqual(items.map(({ candidateCombinations }) => candidateCombinations),
    [[[candidate(20)], [candidate(21)]], [], [], [], []]);
  assert.deepEqual(await snapshotApplicationRows(guard), before);
});

test('confirmed and terminal borrowings and non-pending events are excluded', async () => {
  const removal = await event(60, { resolutionStatus: 'resolved' });
  const returned = await event(61, { direction: 'return', resolutionStatus: 'resolved' });
  await event(62, { direction: 'return', resolutionStatus: 'awaiting_admin_resolution' });
  await event(63, { resolutionStatus: 'dismissed' });
  for (const [i, lifecycleStatus] of ['borrowed', 'returned', 'returned_unconfirmed', 'cancelled'].entries()) {
    const copy = await addCopy(20 + i, 350);
    const confirmed = lifecycleStatus === 'borrowed' || lifecycleStatus === 'returned';
    const closed = lifecycleStatus.startsWith('returned');
    await prisma.borrowing.create({ data: {
      copyId: copy.copyId, removalEventId: removal.weightEventId, removedAt: measuredAt, lifecycleStatus,
      ...(confirmed && { borrowerName: 'Private fixture name', confirmedAt: measuredAt }),
      ...(closed && { returnEventId: returned.weightEventId, returnedAt: measuredAt }),
      ...(lifecycleStatus === 'cancelled' && { cancelledAt: measuredAt, cancellationReason: 'Private reason' }),
    } });
  }
  assert.deepEqual(await page(), { items: [], nextCursor: null });
});

test('rejects invalid limits, ambiguous parameters and malformed ordering tuples', async () => {
  const encode = (tuple) => Buffer.from(JSON.stringify(tuple)).toString('base64url');
  const timestamp = measuredAt.toISOString();
  const before = await snapshotApplicationRows(guard);
  for (const query of ['limit=0', 'limit=101', 'limit=1.5', 'limit=01', 'limit=1&limit=2',
    'cursor=a&cursor=b', 'limit[]=1', 'status=all', 'cursor=', 'cursor=%%%', ...[
      ['other-endpoint', timestamp, 0, id(20)], ['pending-borrowings-v1', 'not-a-date', 0, id(20)],
      ['pending-borrowings-v1', timestamp, 2, id(20)], ['pending-borrowings-v1', timestamp, '1', id(20)],
      ['pending-borrowings-v1', timestamp, 0, 'not-a-uuid'],
      ['pending-borrowings-v1', timestamp.replace('.000Z', 'Z'), 0, id(20)],
    ].map((tuple) => 'cursor=' + encode(tuple))]) {
    const { status, body } = await get('?' + query);
    assert.equal(status, 400, query);
    assert.equal(body.error.code, 'VALIDATION_ERROR', query);
    assert.equal(body.error.details.length, 1, query);
  }
  assert.deepEqual(await snapshotApplicationRows(guard), before);
});

test('default page is 20 and the maximum accepted limit is 100', async () => {
  for (let i = 0; i < 21; i++) await event(70 + i);
  const first = await page();
  assert.equal(first.items.length, 20);
  assert.ok(first.nextCursor);
  const next = await page('?cursor=' + first.nextCursor);
  assert.deepEqual(next.items.map(({ weightEventId }) => weightEventId), [id(90)]);
  assert.equal(next.nextCursor, null);
  assert.equal((await page('?limit=100')).items.length, 21);
});

async function details(path) {
  const response = await fetch(`http://127.0.0.1:${http.address().port}/api/v1/borrowings/${path}`);
  return { status: response.status, cache: response.headers.get('cache-control'), body: await response.json() };
}

for (const lifecycleStatus of ['awaiting_borrower_name', 'borrowed', 'returned', 'returned_unconfirmed', 'cancelled']) {
  test(`borrowing details preserve the ${lifecycleStatus} lifecycle without exposing private fields`, async (t) => {
    const { copyId } = await addCopy(20, 350);
    const removal = await resolve(41, 1050);
    assert.equal(removal.outcome, 'resolved');
    const { borrowingId } = await prisma.borrowing.findFirstOrThrow({ where: { copyId } });
    const hasName = ['borrowed', 'returned', 'cancelled'].includes(lifecycleStatus);
    const isReturned = lifecycleStatus.startsWith('returned');
    const confirmation = new Date(measuredAt.getTime() + 500);
    const returnAt = new Date(measuredAt.getTime() + 2000);
    const name = 'Alex Fixture';
    if (hasName) {
      await prisma.$transaction([
        prisma.borrowing.update({ where: { borrowingId }, data: {
          borrowerName: name, confirmedAt: confirmation, lifecycleStatus: 'borrowed',
        } }),
        prisma.bookCopy.update({ where: { copyId }, data: { status: 'borrowed' } }),
      ]);
    }
    if (isReturned) {
      assert.equal((await resolve(42, 1400, resolveUniqueReturn, returnAt)).outcome, 'resolved');
    }
    if (lifecycleStatus === 'cancelled') {
      await prisma.admin.create({ data: { adminId, email: 'private-details@example.test', passwordHash: 'secret-fixture' } });
      await prisma.$transaction([
        prisma.borrowing.update({ where: { borrowingId }, data: {
          lifecycleStatus, cancelledAt: returnAt, cancelledByAdminId: adminId, cancellationReason: 'Internal reason',
        } }),
        prisma.bookCopy.update({ where: { copyId }, data: { status: 'available' } }),
      ]);
    }
    if (lifecycleStatus === 'returned') {
      await prisma.admin.create({ data: { adminId, email: 'private-archive@example.test', passwordHash: 'secret-fixture' } });
      await prisma.bookCopy.update({ where: { copyId }, data: {
        status: 'archived', archivedAt: returnAt, archivedByAdminId: adminId, archiveReason: 'Internal archive reason',
      } });
    }

    const before = await snapshotApplicationRows(guard);
    const response = await details(borrowingId.toUpperCase());
    assert.deepEqual(response, { status: 200, cache: 'no-store', body: {
      borrowingId, copyId, weightEventId: removal.weightEventId, book,
      borrowerName: hasName ? name : null, removedAt: measuredAt.toISOString(),
      confirmedAt: hasName ? confirmation.toISOString() : null,
      returnedAt: isReturned ? returnAt.toISOString() : null, lifecycleStatus,
    } });
    const pending = await page();
    assert.deepEqual(pending.items.map((item) => item.borrowingId),
      lifecycleStatus === 'awaiting_borrower_name' ? [borrowingId] : []);
    assert.deepEqual(await snapshotApplicationRows(guard), before);
    if (lifecycleStatus === 'returned' || lifecycleStatus === 'awaiting_borrower_name') {
      t.diagnostic(JSON.stringify({ detailEvidence: response }));
    }
  });
}

test('borrowing detail validates UUIDs and query parameters while leaving static paths available', async () => {
  const before = await snapshotApplicationRows(guard);
  const invalid = await details('bad-id');
  assert.equal(invalid.status, 400);
  assert.equal(invalid.body.error.code, 'VALIDATION_ERROR');
  assert.deepEqual(invalid.body.error.details, [{ field: 'borrowingId', issue: 'must be a UUID' }]);
  const missing = await details(id(99));
  assert.equal(missing.status, 404);
  assert.equal(missing.body.error.code, 'BORROWING_NOT_FOUND');
  for (const suffix of ['?limit=1', '?cursor=a&cursor=b']) {
    const response = await details(id(99) + suffix);
    assert.equal(response.status, 400);
    assert.equal(response.body.error.code, 'VALIDATION_ERROR');
  }
  const history = await details('history');
  assert.equal(history.status, 404);
  assert.equal(history.body.error.code, 'ROUTE_NOT_FOUND');
  assert.deepEqual(await page(), { items: [], nextCursor: null });
  assert.deepEqual(await snapshotApplicationRows(guard), before);
});
