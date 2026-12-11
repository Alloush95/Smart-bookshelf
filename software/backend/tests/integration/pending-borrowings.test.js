import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { after, afterEach, before, beforeEach, test } from 'node:test';
import { processWeightQueue } from '../../src/services/weight-queue.service.js';
import { recordUnresolvedWeightEvent, resolveUniqueRemoval, resolveUniqueReturn } from '../../src/services/weight-resolution.service.js';
import {
  connectClient, countApplicationRows, snapshotApplicationRows, testUrlString, verifyTestDatabase,
} from './test-database.js';
import {
  assertEventHandshake, openEventStream, readConfirmedFrame, readPendingEvent, readResolutionRequiredFrame, readReturnedFrame,
} from './event-stream.js';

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
  http = createServer((request, response) => {
    // Exercise both socket failure paths deterministically on real HTTP responses.
    const fault = request.headers['x-event-test-fault'];
    if (fault) {
      const write = response.write.bind(response);
      response.write = (frame, ...args) => {
        if (typeof frame === 'string' && frame.startsWith('event: borrowing.pending')) {
          if (fault === 'throw') throw new Error('test delivery failure');
          if (fault === 'backpressure') return false;
        }
        return write(frame, ...args);
      };
    }
    app(request, response);
  }).listen(0, '127.0.0.1');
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
    prisma.book.deleteMany({ where: { bookId: { in: [bookId, id(10), id(11), id(12)] } } }),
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
    assert.deepEqual(await details('history'), {
      status: 200, cache: 'no-store', body: { items: [response.body], nextCursor: null },
    });
    assert.deepEqual(await snapshotApplicationRows(guard), before);
    if (lifecycleStatus === 'returned' || lifecycleStatus === 'awaiting_borrower_name') {
      t.diagnostic(JSON.stringify({ detailEvidence: response }));
    }
  });
}

test('borrowing detail validates UUIDs and query parameters while the static routes remain available', async () => {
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
  assert.deepEqual(history, { status: 200, cache: 'no-store', body: { items: [], nextCursor: null } });
  assert.deepEqual(await page(), { items: [], nextCursor: null });
  assert.deepEqual(await snapshotApplicationRows(guard), before);
});

async function history(query = '') {
  const response = await details('history' + query);
  assert.equal(response.status, 200);
  assert.equal(response.cache, 'no-store');
  return response.body;
}

test('history returns empty pages and excludes unresolved events', async () => {
  await event(60);
  const before = await snapshotApplicationRows(guard);
  for (const query of ['', '?copyId=' + id(99)]) {
    assert.deepEqual(await history(query), { items: [], nextCursor: null });
  }
  assert.deepEqual(await snapshotApplicationRows(guard), before);
});

test('history includes repeat loans for a physical copy and filters on exact measurement boundaries', async (t) => {
  const copyId = '81000000-0000-4000-8000-0000000000ab';
  await prisma.bookCopy.create({ data: { copyId, bookId, sectionId, registeredWeight: 350 } });
  const secondAt = new Date(measuredAt.getTime() + 500);
  assert.equal((await resolve(41, 1050)).outcome, 'resolved');
  const returnAt = new Date(measuredAt.getTime() + 250);
  assert.equal((await resolve(42, 1400, resolveUniqueReturn, returnAt)).outcome, 'resolved');
  assert.equal((await resolve(43, 1050, resolveUniqueRemoval, secondAt)).outcome, 'resolved');
  await addCopy(21, 450);
  const otherAt = new Date(measuredAt.getTime() + 750);
  assert.equal((await resolve(44, 600, resolveUniqueRemoval, otherAt)).outcome, 'resolved');
  await prisma.book.update({ where: { bookId }, data: { title: 'Updated fixture title' } });
  const before = await snapshotApplicationRows(guard);
  const all = await history();
  assert.deepEqual(all.items.map((loan) => [loan.copyId, loan.removedAt, loan.lifecycleStatus]), [
    [id(21), otherAt.toISOString(), 'awaiting_borrower_name'],
    [copyId, secondAt.toISOString(), 'awaiting_borrower_name'],
    [copyId, measuredAt.toISOString(), 'returned_unconfirmed'],
  ]);
  for (const item of all.items) {
    assert.equal(item.book.title, 'Updated fixture title');
    assert.deepEqual((await details(item.borrowingId)).body, item);
  }
  const filtered = await history('?copyId=' + copyId.toUpperCase());
  assert.deepEqual(filtered.items, all.items.slice(1));
  assert.deepEqual((await history('?copyId=' + bookId)).items, []);
  const from = measuredAt.toISOString().replace('.000Z', 'Z');
  const to = secondAt.toISOString();
  const query = `?copyId=${copyId}&from=${from}&to=${to}`;
  const result = await history(query);
  assert.deepEqual(result, { items: [all.items[2]], nextCursor: null });
  assert.deepEqual((await history(`?from=${to}&to=${otherAt.toISOString()}`)).items, [all.items[1]]);
  assert.deepEqual((await history(`?to=${from}`)).items, []);
  assert.deepEqual(await snapshotApplicationRows(guard), before);
  t.diagnostic(JSON.stringify({ historyEvidence: { request: '/api/v1/borrowings/history' + query,
    status: 200, cache: 'no-store', body: result } }));
});

test('history keysets cross timestamp ties without missing rows and reject changed filter scope', async () => {
  const removed = await event(60, { resolutionStatus: 'resolved' });
  const older = await event(61, { resolutionStatus: 'resolved', at: new Date(measuredAt.getTime() - 1) });
  for (const [borrowing, source] of [[43, removed], [41, removed], [44, older], [42, removed]]) {
    const copy = await addCopy(borrowing - 20, 350);
    await prisma.borrowing.create({ data: {
      borrowingId: id(borrowing), copyId: copy.copyId, removalEventId: source.weightEventId,
      removedAt: new Date(source.detectedAt.getTime() - 1000),
    } });
  }
  const before = await snapshotApplicationRows(guard);
  const lower = new Date(measuredAt.getTime() - 1).toISOString();
  const upper = new Date(measuredAt.getTime() + 1000).toISOString();
  const first = await history(`?from=${lower}&to=${upper}&limit=2`);
  assert.deepEqual(first.items.map((row) => row.borrowingId), [id(41), id(42)]);
  assert.ok(first.nextCursor);
  const second = await history(`?from=${lower}&to=${upper.replace('.000Z', 'Z')}&limit=1&cursor=${first.nextCursor}`);
  assert.deepEqual(second.items.map((row) => row.borrowingId), [id(43)]);
  assert.ok(second.nextCursor);
  const third = await history(`?from=${lower}&to=${upper}&cursor=${second.nextCursor}`);
  assert.deepEqual(third.items.map((row) => row.borrowingId), [id(44)]);
  assert.equal(third.nextCursor, null);
  for (const query of [
    '', `&from=${lower}&to=${upper}&copyId=${id(21)}`, `&from=${lower}&to=2026-01-03T00:00:00Z`,
  ]) {
    const rejection = await details(`history?cursor=${first.nextCursor}${query}`);
    assert.equal(rejection.status, 400);
    assert.equal(rejection.body.error.code, 'VALIDATION_ERROR');
    assert.equal(rejection.body.error.details[0].field, 'cursor');
  }
  const pending = await page('?limit=1');
  const inventory = await fetch(`http://127.0.0.1:${http.address().port}/api/v1/copies?limit=1`);
  assert.equal(inventory.status, 200);
  const inventoryPage = await inventory.json();
  const tuple = JSON.parse(Buffer.from(first.nextCursor, 'base64url').toString('utf8'));
  for (const cursor of [
    pending.nextCursor,
    inventoryPage.nextCursor,
    Buffer.from(JSON.stringify([...tuple.slice(0, 3), 'bad-uuid'])).toString('base64url'),
    Buffer.from(JSON.stringify([tuple[0], tuple[1], '2031-01-01T00:00:00.000Z', tuple[3]])).toString('base64url'),
  ]) {
    assert.ok(cursor);
    assert.equal((await details(`history?from=${lower}&to=${upper}&cursor=${cursor}`)).status, 400);
  }
  assert.deepEqual(await snapshotApplicationRows(guard), before);
});

test('history rejects malformed filters, ranges, limits, and repeated or unsupported query keys', async () => {
  const reference = measuredAt.toISOString();
  for (const query of [
    'copyId=bad', 'copyId=', 'from=2026-02-29T00:00:00Z', 'from=2026-01-02',
    'from=2026-01-02T03:04:06%2B01:00', 'from=2026-01-02T24:00:00Z', 'to=2026-01-02T03:04:06.0001Z',
    'from=0000-01-01T00:00:00Z', 'to=', `from=${reference}&to=${reference}`,
    `from=${reference}&to=2025-01-01T00:00:00Z`, 'limit=0', 'limit=101', 'limit=2.5', 'limit=01',
    'status=returned', 'limit=1&limit=2', `from=${reference}&from=${reference}`,
    'cursor=a&cursor=b', 'cursor=', 'cursor=%%%','copyId[]=bad',
  ]) {
    const response = await details('history?' + query);
    assert.equal(response.status, 400, query);
    assert.equal(response.body.error.code, 'VALIDATION_ERROR', query);
    assert.equal(response.body.error.details.length, 1, query);
  }
});

async function createPendingLoan() {
  const { copyId } = await addCopy(20, 350);
  const removal = await resolve(41, 1050);
  assert.equal(removal.outcome, 'resolved');
  return prisma.borrowing.findFirstOrThrow({ where: { copyId } });
}

async function confirmation(borrowingId, payload, { search = '', type = 'application/json' } = {}) {
  const response = await fetch(`http://127.0.0.1:${http.address().port}/api/v1/borrowings/${borrowingId}/confirm${search}`, {
    method: 'POST', headers: { 'Content-Type': type }, body: JSON.stringify(payload),
  });
  return { status: response.status, cache: response.headers.get('cache-control'), body: await response.json() };
}

function assertConfirmationError(response, status, code) {
  assert.equal(response.status, status);
  assert.equal(response.cache, 'no-store');
  assert.equal(response.body.error.code, code);
}

test('confirmation atomically updates the existing loan and copy and supports a later automatic return', async (t) => {
  const loan = await createPendingLoan();
  const copyBefore = await prisma.bookCopy.findUniqueOrThrow({ where: { copyId: loan.copyId } });
  const before = await snapshotApplicationRows(guard);
  const borrowerName = 'Łucja 王 فاطمة';
  const request = { borrowerName: `  ${borrowerName}  ` };
  const first = await subscribeWithMockHeartbeat(t);
  const second = await subscribe(t);
  const confirming = confirmation(loan.borrowingId, request);
  const frame = await readConfirmedFrame(first, loan);
  const copyUrl = `${eventOrigin()}/api/v1/copies/${loan.copyId}`;
  const [detailAtDelivery, inventoryAtDelivery] = await Promise.all([details(loan.borrowingId), fetch(copyUrl)]);
  assert.equal(detailAtDelivery.status, 200);
  assert.equal(detailAtDelivery.body.lifecycleStatus, 'borrowed');
  assert.equal(inventoryAtDelivery.status, 200);
  assert.equal((await inventoryAtDelivery.json()).status, 'borrowed');
  const response = await confirming;
  assert.equal(await readConfirmedFrame(second, response.body), frame);
  assert.equal(response.status, 200);
  assert.equal(response.cache, 'no-store');
  const confirmedAt = new Date(response.body.confirmedAt);
  assert.ok(confirmedAt >= loan.removedAt && confirmedAt <= new Date());
  assert.deepEqual(response.body, {
    borrowingId: loan.borrowingId, copyId: loan.copyId, removedAt: loan.removedAt.toISOString(),
    borrowerName, confirmedAt: confirmedAt.toISOString(), returnedAt: null, lifecycleStatus: 'borrowed',
  });
  const loanAfter = await prisma.borrowing.findUniqueOrThrow({ where: { borrowingId: loan.borrowingId } });
  const copyAfter = await prisma.bookCopy.findUniqueOrThrow({ where: { copyId: loan.copyId } });
  assert.deepEqual(loanAfter, { ...loan, borrowerName, confirmedAt, lifecycleStatus: 'borrowed' });
  assert.deepEqual(copyAfter, { ...copyBefore, status: 'borrowed' });
  const after = await snapshotApplicationRows(guard);
  assert.deepEqual({ ...after, borrowings: undefined, book_copies: undefined },
    { ...before, borrowings: undefined, book_copies: undefined });
  assert.equal(await prisma.borrowing.count(), 1);
  assert.deepEqual(await confirmation(loan.borrowingId, { borrowerName }), response);
  assertConfirmationError(await confirmation(loan.borrowingId, { borrowerName: 'Different name' }), 409, 'BORROWER_NAME_CONFLICT');
  assert.deepEqual(await snapshotApplicationRows(guard), after);
  assert.deepEqual(await page(), { items: [], nextCursor: null });
  const detail = await details(loan.borrowingId);
  assert.equal(detail.body.borrowerName, borrowerName);
  assert.equal(detail.body.lifecycleStatus, 'borrowed');
  assert.deepEqual((await history()).items, [detail.body]);
  const inventory = await fetch(copyUrl);
  assert.equal(inventory.status, 200);
  assert.equal((await inventory.json()).status, 'borrowed');
  const locate = await fetch(copyUrl + '/locate', { method: 'POST' });
  assert.equal(locate.status, 409);
  assert.equal((await locate.json()).error.code, 'COPY_UNAVAILABLE');
  assert.equal((await resolve(42, 1400, resolveUniqueReturn, new Date())).outcome, 'resolved');
  const returned = await details(loan.borrowingId);
  assert.equal(returned.body.lifecycleStatus, 'returned');
  await Promise.all([first, second].map((stream) => readReturnedFrame(stream, loan, sectionId)));
  assert.equal(returned.body.confirmedAt, response.body.confirmedAt);
  assert.equal(returned.body.borrowerName, borrowerName);
  await assertStreamQuiet(t, first, second);
  t.diagnostic(JSON.stringify({ confirmationEvidence: {
    response, frame,
    before: { lifecycle: loan.lifecycleStatus, copy: copyBefore.status, confirmedAt: loan.confirmedAt },
    after: { lifecycle: loanAfter.lifecycleStatus, copy: copyAfter.status, confirmedAt: loanAfter.confirmedAt },
    returned: returned.body.lifecycleStatus,
  } }));
});

test('confirmation validates the UUID, JSON shape, Unicode length, controls and query parameters', async (t) => {
  const loan = await createPendingLoan();
  const stream = await subscribeWithMockHeartbeat(t);
  const before = await snapshotApplicationRows(guard);
  for (const payload of [undefined, [], {}, { borrowerName: 42 }, { borrowerName: '' }, { borrowerName: '   ' },
    { borrowerName: 'x'.repeat(121) }, { borrowerName: '𐐀'.repeat(121) }, { borrowerName: 'A\u0000B' },
    { borrowerName: 'A\u202eB' }, { borrowerName: '\u200d' }, { borrowerName: 'A', copyId: id(20) }]) {
    assertConfirmationError(await confirmation(loan.borrowingId, payload), 400, 'VALIDATION_ERROR');
  }
  for (const options of [{ type: 'text/plain' }, { search: '?x=1&x=2' }]) {
    assertConfirmationError(await confirmation(loan.borrowingId, { borrowerName: 'Alex' }, options), 400, 'VALIDATION_ERROR');
  }
  assertConfirmationError(await confirmation('bad-id', { borrowerName: 'Alex' }), 400, 'VALIDATION_ERROR');
  assertConfirmationError(await confirmation(id(99), { borrowerName: 'Alex' }), 404, 'BORROWING_NOT_FOUND');
  assert.deepEqual(await snapshotApplicationRows(guard), before);
  await assertStreamQuiet(t, stream);
});

test('concurrent identical confirmations and competing names each publish once', async (t) => {
  await addCopy(20, 350);
  await addCopy(21, 450);
  assert.equal((await resolve(41, 600)).outcome, 'resolved');
  const [first, second] = await prisma.borrowing.findMany({ orderBy: { copyId: 'asc' } });
  const stream = await subscribeWithMockHeartbeat(t);
  const identical = await Promise.all([' Léa ', 'Léa', 'Léa'].map((borrowerName) =>
    confirmation(first.borrowingId, { borrowerName })));
  assert.equal(identical[0].status, 200);
  assert.ok(identical[0].body.confirmedAt);
  assert.deepEqual(identical, Array(3).fill(identical[0]));
  await readConfirmedFrame(stream, identical[0].body);
  await assertStreamQuiet(t, stream);
  const competing = await Promise.all(['Alex', 'Morgan'].map((borrowerName) =>
    confirmation(second.borrowingId, { borrowerName })));
  const winner = competing.find((item) => item.status === 200);
  assert.ok(winner);
  assertConfirmationError(competing.find((item) => item !== winner), 409, 'BORROWER_NAME_CONFLICT');
  assert.equal((await details(second.borrowingId)).body.borrowerName, winner.body.borrowerName);
  assert.equal(await prisma.borrowing.count(), 2);
  await readConfirmedFrame(stream, winner.body);
  await assertStreamQuiet(t, stream);
});

test('confirmation rejects terminal history and leaves a new loan for the same copy untouched', async (t) => {
  const old = await createPendingLoan();
  assert.equal((await resolve(42, 1400, resolveUniqueReturn, new Date())).outcome, 'resolved');
  const returned = await details(old.borrowingId);
  assert.equal(returned.body.lifecycleStatus, 'returned_unconfirmed');
  assert.equal((await resolve(43, 1050, resolveUniqueRemoval, new Date())).outcome, 'resolved');
  const current = await prisma.borrowing.findFirstOrThrow({ where: { copyId: old.copyId, returnedAt: null } });
  const stream = await subscribeWithMockHeartbeat(t);
  const before = await snapshotApplicationRows(guard);
  assertConfirmationError(await confirmation(old.borrowingId, { borrowerName: 'Old name' }), 409, 'BORROWING_NOT_CONFIRMABLE');
  assert.deepEqual(await snapshotApplicationRows(guard), before);
  await assertStreamQuiet(t, stream);
  assert.equal((await confirmation(current.borrowingId, { borrowerName: 'New name' })).status, 200);
  await readConfirmedFrame(stream, current);
  assert.equal((await resolve(44, 1400, resolveUniqueReturn, new Date())).outcome, 'resolved');
  await readReturnedFrame(stream, current, sectionId);
  assert.equal((await details(current.borrowingId)).body.lifecycleStatus, 'returned');
  assert.equal((await resolve(45, 1050, resolveUniqueRemoval, new Date())).outcome, 'resolved');
  const pending = await prisma.borrowing.findFirstOrThrow({ where: { copyId: old.copyId, returnedAt: null } });
  assert.deepEqual(await readPendingEvent(stream), {
    borrowingId: pending.borrowingId, copyId: pending.copyId, weightEventId: pending.removalEventId,
  });
  await prisma.$transaction([
    prisma.borrowing.update({ where: { borrowingId: pending.borrowingId }, data: {
      lifecycleStatus: 'cancelled', cancelledAt: new Date(),
    } }),
    prisma.bookCopy.update({ where: { copyId: old.copyId }, data: { status: 'available' } }),
  ]);
  const terminal = await snapshotApplicationRows(guard);
  for (const loan of [current, pending]) {
    assertConfirmationError(await confirmation(loan.borrowingId, { borrowerName: 'New name' }), 409, 'BORROWING_NOT_CONFIRMABLE');
  }
  assert.deepEqual(await snapshotApplicationRows(guard), terminal);
  await assertStreamQuiet(t, stream);
});

test('confirmation rejects inconsistent copy state, original assignment and removal associations', async (t) => {
  const loan = await createPendingLoan();
  const stream = await subscribeWithMockHeartbeat(t);
  async function check() {
    const before = await snapshotApplicationRows(guard);
    assertConfirmationError(await confirmation(loan.borrowingId, { borrowerName: 'Alex' }), 409, 'BORROWING_INCONSISTENT');
    assert.deepEqual(await snapshotApplicationRows(guard), before);
  }
  await prisma.bookCopy.update({ where: { copyId: loan.copyId }, data: { status: 'available' } });
  await check();
  await prisma.bookCopy.update({ where: { copyId: loan.copyId }, data: { status: 'awaiting_borrower_name', sectionId: spareId } });
  await check();
  await prisma.bookCopy.update({ where: { copyId: loan.copyId }, data: { sectionId } });
  await prisma.weightEventCopy.deleteMany({ where: { weightEventId: loan.removalEventId } });
  await check();
  await assertStreamQuiet(t, stream);
});

test('known earlier and unsafe section evidence blocks confirmation without writes', async (t) => {
  const loan = await createPendingLoan();
  const stream = await subscribeWithMockHeartbeat(t);
  async function deferred() {
    const before = await snapshotApplicationRows(guard);
    assertConfirmationError(await confirmation(loan.borrowingId, { borrowerName: 'Alex' }), 409, 'CONFIRMATION_DEFERRED');
    assert.deepEqual(await snapshotApplicationRows(guard), before);
  }
  const queued = await prisma.weightReading.create({ data: reading(42, 1400) });
  await deferred();
  await prisma.weightReading.update({ where: { readingId: queued.readingId }, data: { processingStatus: 'review_required' } });
  await deferred();
  await prisma.weightReading.delete({ where: { readingId: queued.readingId } });
  const unresolved = await event(60, { direction: 'return', resolutionStatus: 'unmatched' });
  await deferred();
  await prisma.weightEvent.delete({ where: { weightEventId: unresolved.weightEventId } });
  await deferred(); // The processed significant source reading still exists.
  await prisma.weightReading.delete({ where: { readingId: unresolved.readingId } });
  await prisma.section.update({ where: { sectionId }, data: { requiresReconciliation: true } });
  await deferred();
  await assertStreamQuiet(t, stream);
});

test('automatic return wins an actual database lock race against confirmation', async (t) => {
  const loan = await createPendingLoan();
  const stream = await subscribeWithMockHeartbeat(t);
  const client = await connectClient(testUrlString);
  let returning, confirming;
  async function advisoryLockObserved(granted) {
    for (let attempt = 0; attempt < 50; attempt++) {
      const { rows } = await client.query(`SELECT EXISTS (SELECT FROM pg_locks WHERE locktype = 'advisory'
        AND classid = 170024 AND objid = 5 AND granted = $1 AND database =
        (SELECT oid FROM pg_database WHERE datname = current_database())) AS observed`, [granted]);
      if (rows[0].observed) return true;
      await delay(10);
    }
    return false;
  }
  try {
    const { readingId } = await prisma.weightReading.create({ data: reading(42, 1400) });
    await client.query('BEGIN');
    await client.query('SELECT section_id FROM sections WHERE section_id = $1 FOR UPDATE', [sectionId]);
    returning = resolveUniqueReturn({ sectionId, readingId });
    assert.ok(await advisoryLockObserved(true), 'return must hold the shared lock before confirmation competes');
    confirming = confirmation(loan.borrowingId, { borrowerName: 'Alex' });
    assert.ok(await advisoryLockObserved(false), 'confirmation must be waiting on the same lock');
  } finally {
    try { await client.query('ROLLBACK'); } finally { await client.end(); }
  }
  assert.equal((await returning).outcome, 'resolved');
  assertConfirmationError(await confirming, 409, 'BORROWING_NOT_CONFIRMABLE');
  assert.equal((await details(loan.borrowingId)).body.lifecycleStatus, 'returned_unconfirmed');
  await readReturnedFrame(stream, loan, sectionId);
  await assertStreamQuiet(t, stream);
});

test('confirmation lock contention is retryable without changing any record', async (t) => {
  const loan = await createPendingLoan();
  const stream = await subscribeWithMockHeartbeat(t);
  const client = await connectClient(testUrlString);
  const before = await snapshotApplicationRows(guard);
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(170024, 5)');
    assertConfirmationError(await confirmation(loan.borrowingId, { borrowerName: 'Alex' }), 503, 'BORROWING_LOCK_BUSY');
    await client.query('ROLLBACK');
    await client.query('BEGIN');
    await client.query('SELECT copy_id FROM book_copies WHERE copy_id = $1 FOR SHARE', [loan.copyId]);
    assertConfirmationError(await confirmation(loan.borrowingId, { borrowerName: 'Alex' }), 503, 'BORROWING_LOCK_BUSY');
  } finally {
    try { await client.query('ROLLBACK'); } finally { await client.end(); }
  }
  assert.deepEqual(await snapshotApplicationRows(guard), before);
  await assertStreamQuiet(t, stream);
  assert.equal((await confirmation(loan.borrowingId, { borrowerName: 'Alex' })).status, 200);
  await readConfirmedFrame(stream, loan);
  await assertStreamQuiet(t, stream);
});

test('a late database error rolls back both confirmation writes and permits retry', async (t) => {
  const loan = await createPendingLoan();
  const stream = await subscribeWithMockHeartbeat(t);
  const client = await connectClient(testUrlString);
  const before = await snapshotApplicationRows(guard);
  try {
    await client.query(`
      CREATE FUNCTION fail_confirmation_copy() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.status = 'borrowed' AND EXISTS (
          SELECT FROM borrowings WHERE copy_id = OLD.copy_id AND lifecycle_status = 'borrowed'
        ) THEN
          RAISE EXCEPTION 'fixture failure after loan update';
        END IF;
        RETURN NEW;
      END; $$;
      CREATE TRIGGER fail_confirmation_copy BEFORE UPDATE ON book_copies
      FOR EACH ROW EXECUTE FUNCTION fail_confirmation_copy();
    `);
    const failed = await confirmation(loan.borrowingId, { borrowerName: 'Alex' });
    assertConfirmationError(failed, 500, 'INTERNAL_ERROR');
    assert.ok(!JSON.stringify(failed.body).includes('fixture failure'));
    assert.deepEqual(await snapshotApplicationRows(guard), before);
  } finally {
    try {
      await client.query('DROP TRIGGER IF EXISTS fail_confirmation_copy ON book_copies; DROP FUNCTION IF EXISTS fail_confirmation_copy();');
    } finally { await client.end(); }
  }
  await assertStreamQuiet(t, stream);
  const retry = await confirmation(loan.borrowingId, { borrowerName: 'Alex' });
  assert.equal(retry.status, 200);
  await readConfirmedFrame(stream, retry.body);
  await assertStreamQuiet(t, stream);
});

async function createAmbiguity({ equal = false } = {}) {
  const weights = equal ? [350, 350] : [350, 150, 200];
  for (const [index, registeredWeight] of weights.entries()) {
    const candidateBook = await prisma.book.create({
      data: { bookId: id(10 + index), title: `Book ${'ABC'[index]}`, author: 'Selection fixture' },
    });
    await prisma.bookCopy.create({ data: {
      copyId: id(20 + index), bookId: candidateBook.bookId, sectionId, registeredWeight,
    } });
  }
  await prisma.$transaction([
    prisma.weightReading.update({ where: { readingId: baselineId }, data: { weightGrams: 700 } }),
    prisma.section.update({ where: { sectionId }, data: { baselineWeightGrams: 700, currentWeightGrams: 350 } }),
  ]);
  const result = await resolve(41, 350, recordUnresolvedWeightEvent);
  assert.equal(result.resolutionStatus, 'awaiting_candidate_selection');
  return prisma.weightEvent.findUniqueOrThrow({ where: { weightEventId: result.weightEventId } });
}

async function select(weightEventId, copyIds, { search = '', type = 'application/json', payload = { copyIds } } = {}) {
  const response = await fetch(`http://127.0.0.1:${http.address().port}/api/v1/weight-events/${weightEventId}/select-copies${search}`, {
    method: 'POST', headers: { 'Content-Type': type }, body: JSON.stringify(payload),
  });
  return { status: response.status, cache: response.headers.get('cache-control'), body: await response.json() };
}

function assertSelectionError(response, status, code) {
  assert.equal(response.status, status);
  assert.equal(response.cache, 'no-store');
  assert.equal(response.body.error.code, code);
}

test('selects the offered 150 g and 200 g set atomically and resumes the later 150 g return', async (t) => {
  const ambiguous = await createAmbiguity();
  const laterAt = new Date(measuredAt.getTime() + 1000);
  const later = await prisma.weightReading.create({ data: reading(42, 500, { measuredAt: laterAt, receivedAt: laterAt }) });
  await prisma.section.update({ where: { sectionId }, data: { currentWeightGrams: 500, weightMeasuredAt: laterAt } });
  const candidates = ambiguous.candidateCombinations;
  assert.deepEqual(candidates.map((combination) => combination.map(({ copyId }) => copyId)), [[id(20)], [id(21), id(22)]]);
  assert.equal((await page()).items[0].resolutionStatus, 'awaiting_candidate_selection');
  const before = await snapshotApplicationRows(guard);
  const request = [id(22), id(21)];
  const selected = await select(ambiguous.weightEventId.toUpperCase(), request);
  assert.equal(selected.status, 201);
  assert.equal(selected.cache, 'no-store');
  const after = await snapshotApplicationRows(guard);
  assert.deepEqual(after.weight_readings, before.weight_readings);
  assert.equal(after.weight_events.length, 1);
  const associations = await prisma.weightEventCopy.findMany({ where: { weightEventId: ambiguous.weightEventId }, orderBy: { copyId: 'asc' } });
  assert.deepEqual(associations.map(({ copyId }) => copyId), [id(21), id(22)]);
  const refreshed = await prisma.weightEvent.findUniqueOrThrow({ where: { weightEventId: ambiguous.weightEventId } });
  assert.deepEqual(refreshed, { ...ambiguous, resolutionStatus: 'resolved', resolvedAt: refreshed.resolvedAt });
  assert.ok(refreshed.resolvedAt >= refreshed.detectedAt);
  const section = await prisma.section.findUniqueOrThrow({ where: { sectionId } });
  assert.equal(section.baselineReadingId, ambiguous.readingId);
  assert.equal(section.baselineWeightGrams.toString(), '350');
  assert.equal(section.currentWeightGrams.toString(), '500');
  assert.equal(section.weightMeasuredAt.toISOString(), laterAt.toISOString());
  const loans = await prisma.borrowing.findMany({ orderBy: { copyId: 'asc' } });
  assert.equal(loans.length, 2);
  assert.deepEqual(selected.body, {
    weightEventId: ambiguous.weightEventId, resolutionStatus: 'resolved', copyIds: [id(21), id(22)],
    borrowings: loans.map(({ borrowingId, copyId }) => ({
      borrowingId, weightEventId: ambiguous.weightEventId, copyId, removedAt: measuredAt.toISOString(),
      confirmedAt: null, returnedAt: null, lifecycleStatus: 'awaiting_borrower_name',
    })),
  });
  for (const loan of loans) {
    assert.equal(loan.borrowerName, null);
    assert.equal(loan.returnEventId, null);
    const result = await fetch(`http://127.0.0.1:${http.address().port}/api/v1/copies/${loan.copyId}`);
    assert.equal((await result.json()).status, 'awaiting_borrower_name');
  }
  assert.equal((await page()).items.length, 2);
  assert.equal((await history()).items.length, 2);
  const replay = await select(ambiguous.weightEventId, [id(21), id(22)]);
  assert.deepEqual(replay, { ...selected, status: 200 });
  assertSelectionError(await select(ambiguous.weightEventId, [id(20)]), 409, 'SELECTION_CONFLICT');
  assertConfirmationError(await confirmation(loans[0].borrowingId, { borrowerName: 'Alex' }), 409, 'CONFIRMATION_DEFERRED');
  assert.deepEqual(await snapshotApplicationRows(guard), after);
  assert.equal((await prisma.weightReading.findUniqueOrThrow({ where: { readingId: later.readingId } })).processingStatus, 'queued');
  const resumed = await processWeightQueue({ sectionIds: [sectionId] });
  assert.deepEqual(resumed.processed.map(({ readingId, direction, copyIds }) => [readingId, direction, copyIds]),
    [[later.readingId, 'return', [id(21)]]]);
  assert.equal((await details(loans[0].borrowingId)).body.lifecycleStatus, 'returned_unconfirmed');
  assert.equal((await details(loans[1].borrowingId)).body.lifecycleStatus, 'awaiting_borrower_name');
  t.diagnostic(JSON.stringify({ selectionEvidence: {
    request: { copyIds: request }, selected, baselineBefore: '700', baselineAfter: '350', latestObserved: '500', resumed,
  } }));
});

test('single-copy selection publishes once and historical retries remain silent throughout the loan lifecycle', async (t) => {
  const ambiguous = await createAmbiguity({ equal: true });
  t.mock.timers.enable({ apis: ['setInterval'] });
  const stream = await subscribe(t);
  const chosen = await select(ambiguous.weightEventId, [id(20)]);
  assert.equal(chosen.status, 201);
  const { borrowingId } = chosen.body.borrowings[0];
  assert.deepEqual(await readPendingEvent(stream), selectionNotifications(chosen.body)[0]);
  assert.equal((await select(ambiguous.weightEventId, [id(20)])).status, 200);
  assert.equal((await confirmation(borrowingId, { borrowerName: 'Alex' })).status, 200);
  await readConfirmedFrame(stream, chosen.body.borrowings[0]);
  assert.equal((await select(ambiguous.weightEventId, [id(20)])).status, 200);
  assert.equal((await resolve(42, 700, resolveUniqueReturn, new Date())).outcome, 'resolved');
  await readReturnedFrame(stream, chosen.body.borrowings[0], sectionId);
  assert.equal((await select(ambiguous.weightEventId, [id(20)])).status, 200);
  // The next equal-weight removal is a distinct event and loan for the same copy.
  const next = await resolve(43, 350, recordUnresolvedWeightEvent, new Date());
  await readResolutionRequiredFrame(stream, { ...next, sectionId, direction: 'removal' });
  const reborrow = await select(next.weightEventId, [id(20)]);
  assert.equal(reborrow.status, 201);
  assert.deepEqual(await readPendingEvent(stream), selectionNotifications(reborrow.body)[0]);
  const before = await snapshotApplicationRows(guard);
  const replay = await select(ambiguous.weightEventId, [id(20)]);
  assert.equal(replay.status, 200);
  assert.equal(replay.body.borrowings[0].borrowingId, borrowingId);
  assert.equal(replay.body.borrowings[0].lifecycleStatus, 'returned');
  assert.ok(replay.body.borrowings[0].confirmedAt);
  assert.ok(replay.body.borrowings[0].returnedAt);
  assert.equal((await resolveUniqueRemoval({ sectionId, readingId: ambiguous.readingId })).outcome, 'already_resolved');
  assert.notEqual(reborrow.body.borrowings[0].borrowingId, borrowingId);
  assert.deepEqual(await snapshotApplicationRows(guard), before);
  await assertStreamQuiet(t, stream);
});

test('selection validates UUIDs, bounded distinct arrays and exact offered sets without publishing', async (t) => {
  const ambiguous = await createAmbiguity();
  t.mock.timers.enable({ apis: ['setInterval'] });
  const stream = await subscribe(t);
  const eventId = ambiguous.weightEventId;
  const before = await snapshotApplicationRows(guard);
  for (const copyIds of [undefined, 'not-an-array', [], [null], ['bad-id'], [id(20), id(20)],
    ['81000000-0000-4000-8000-0000000000ab', '81000000-0000-4000-8000-0000000000AB'],
    Array.from({ length: 25 }, (_, index) => id(20 + index))]) {
    assertSelectionError(await select(eventId, copyIds), 400, 'VALIDATION_ERROR');
  }
  for (const options of [{ search: '?x=1&x=2' }, { type: 'text/plain' },
    { payload: { copyIds: [id(20)], borrowerName: 'Alex' } }, { payload: [] }]) {
    assertSelectionError(await select(eventId, [id(20)], options), 400, 'VALIDATION_ERROR');
  }
  assertSelectionError(await select('bad-id', [id(20)]), 400, 'VALIDATION_ERROR');
  assertSelectionError(await select(id(99), [id(20)]), 404, 'WEIGHT_EVENT_NOT_FOUND');
  for (const ids of [[id(21)], [id(20), id(21)], [id(20), id(21), id(22)], [id(99)]]) {
    assertSelectionError(await select(eventId, ids), 409, 'SELECTION_NOT_OFFERED');
  }
  assert.deepEqual(await snapshotApplicationRows(guard), before);
  await assertStreamQuiet(t, stream);
});

test('return, review-only, dismissed and automatically resolved events cannot be selected or publish again', async (t) => {
  await addCopy(20, 350);
  const unique = await resolve(41, 1050);
  const ineligible = [
    unique.weightEventId,
    (await event(60)).weightEventId,
    (await event(61, { resolutionStatus: 'awaiting_admin_resolution' })).weightEventId,
    (await event(62, { resolutionStatus: 'dismissed' })).weightEventId,
    (await event(63, { direction: 'return', resolutionStatus: 'awaiting_admin_resolution' })).weightEventId,
  ];
  t.mock.timers.enable({ apis: ['setInterval'] });
  const stream = await subscribe(t);
  const before = await snapshotApplicationRows(guard);
  for (const eventId of ineligible) {
    assertSelectionError(await select(eventId, [id(20)]), 409, 'WEIGHT_EVENT_NOT_SELECTABLE');
  }
  assert.deepEqual(await snapshotApplicationRows(guard), before);
  await assertStreamQuiet(t, stream);
});

test('selection rejects altered candidate evidence, changed weights, assignments, book identities and open loans', async () => {
  const ambiguous = await createAmbiguity();
  const where = { weightEventId: ambiguous.weightEventId };
  const copy = { copyId: id(21) };
  async function check(code) {
    const before = await snapshotApplicationRows(guard);
    assertSelectionError(await select(ambiguous.weightEventId, [id(21), id(22)]), 409, code);
    assert.deepEqual(await snapshotApplicationRows(guard), before);
  }
  await prisma.weightEvent.update({ where, data: { candidateCombinations: [ambiguous.candidateCombinations[1]] } });
  await check('WEIGHT_EVENT_INCONSISTENT');
  await prisma.weightEvent.update({ where, data: { candidateCombinations: ambiguous.candidateCombinations } });
  await prisma.bookCopy.update({ where: copy, data: { registeredWeight: 170 } });
  await check('CANDIDATE_EVIDENCE_CHANGED');
  await prisma.bookCopy.update({ where: copy, data: { registeredWeight: 150, sectionId: spareId } });
  await check('CANDIDATE_EVIDENCE_CHANGED');
  await prisma.bookCopy.update({ where: copy, data: { sectionId, bookId } });
  await check('CANDIDATE_EVIDENCE_CHANGED');
  await prisma.bookCopy.update({ where: copy, data: { bookId: id(11), status: 'archived', archivedAt: measuredAt } });
  await check('CANDIDATE_EVIDENCE_CHANGED');
  await prisma.bookCopy.update({ where: copy, data: { status: 'awaiting_borrower_name', archivedAt: null } });
  const priorAt = new Date(baselineAt.getTime() - 1000);
  const competing = await event(39, { resolutionStatus: 'resolved', at: priorAt });
  await prisma.borrowing.create({ data: { ...copy, removalEventId: competing.weightEventId, removedAt: priorAt } });
  await check('CANDIDATE_EVIDENCE_CHANGED');
});

test('selection refuses an invalid baseline, unsafe stream, registration and other unanchored evidence', async () => {
  const ambiguous = await createAmbiguity();
  const sectionWhere = { sectionId };
  const source = { readingId: ambiguous.readingId };
  async function check() {
    const before = await snapshotApplicationRows(guard);
    assertSelectionError(await select(ambiguous.weightEventId, [id(20)]), 409, 'SELECTION_UNSAFE');
    assert.deepEqual(await snapshotApplicationRows(guard), before);
  }
  await prisma.section.update({ where: sectionWhere, data: { requiresReconciliation: true } });
  await check();
  await prisma.section.update({ where: sectionWhere, data: { requiresReconciliation: false, baselineWeightGrams: 699 } });
  await check();
  await prisma.section.update({ where: sectionWhere, data: { baselineWeightGrams: 700 } });
  await prisma.weightReading.update({ where: source, data: { sensorId: 'changed-sensor' } });
  await check();
  await prisma.weightReading.update({ where: source, data: {
    sensorId: 'pending-scale', measuredAt: new Date(baselineAt.getTime() - 1),
  } });
  await check();
  await prisma.weightReading.update({ where: source, data: { measuredAt } });
  await prisma.weightReading.update({ where: source, data: { sensorId: 'pending-scale', sequence: 42n } });
  await check();
  const earlier = await prisma.weightReading.create({ data: reading(41, 600, {
    deviceMessageId: 'unanchored-earlier', processingStatus: 'processed',
  }) });
  await check();
  await prisma.weightReading.delete({ where: { readingId: earlier.readingId } });
  await prisma.weightReading.update({ where: source, data: { sequence: 41n } });
  await prisma.admin.create({ data: { adminId, email: 'selection-fixture@example.test', passwordHash: 'fixture' } });
  const registration = await prisma.registrationSession.create({ data: { adminId, sectionId, bookId } });
  await check();
  await prisma.registrationSession.delete({ where: { registrationId: registration.registrationId } });
  const later = await prisma.weightReading.create({ data: reading(42, 500, { processingStatus: 'processed' }) });
  await check();
  await prisma.weightReading.delete({ where: { readingId: later.readingId } });
  assert.equal((await select(ambiguous.weightEventId, [id(20)])).status, 201);
});

test('public selection rejects a real incomplete search and matching tolerance changes that alter offered sets', async (t) => {
  const ambiguous = await createAmbiguity();
  const previous = process.env.SMART_BOOKSHELF_WEIGHT_MATCH_GRAMS;
  t.after(() => {
    if (previous === undefined) delete process.env.SMART_BOOKSHELF_WEIGHT_MATCH_GRAMS;
    else process.env.SMART_BOOKSHELF_WEIGHT_MATCH_GRAMS = previous;
  });
  process.env.SMART_BOOKSHELF_WEIGHT_MATCH_GRAMS = '200';
  const before = await snapshotApplicationRows(guard);
  assertSelectionError(await select(ambiguous.weightEventId, [id(20)]), 409, 'CANDIDATE_EVIDENCE_CHANGED');
  assert.deepEqual(await snapshotApplicationRows(guard), before);

  await prisma.weightEvent.delete({ where: { weightEventId: ambiguous.weightEventId } });
  await prisma.weightReading.update({ where: { readingId: ambiguous.readingId }, data: { processingStatus: 'queued' } });
  for (let number = 30; number < 52; number++) await addCopy(number, 100);
  const result = await recordUnresolvedWeightEvent({ sectionId, readingId: ambiguous.readingId });
  assert.equal(result.resolutionStatus, 'awaiting_admin_resolution');
  const review = await snapshotApplicationRows(guard);
  assertSelectionError(await select(result.weightEventId, [id(20)]), 409, 'WEIGHT_EVENT_NOT_SELECTABLE');
  assert.deepEqual(await snapshotApplicationRows(guard), review);
});

test('concurrent identical and competing selections create and publish only the winning loans', async (t) => {
  const ambiguous = await createAmbiguity();
  t.mock.timers.enable({ apis: ['setInterval'] });
  const stream = await subscribe(t);
  const attempts = [[id(20)], [id(21), id(22)], [id(20)], [id(22), id(21)]];
  const results = await Promise.all(attempts.map((copyIds) => select(ambiguous.weightEventId, copyIds)));
  const winner = results.find((result) => result.status === 201);
  assert.ok(winner);
  assert.equal(results.filter((result) => result.status === 201).length, 1);
  for (const result of results.filter((item) => item !== winner)) {
    if (result.status === 200) assert.deepEqual(result.body, winner.body);
    else assertSelectionError(result, 409, 'SELECTION_CONFLICT');
  }
  assert.equal(results.filter((result) => result.status === 200).length, 1);
  assert.equal(await prisma.borrowing.count(), winner.body.copyIds.length);
  assert.equal(await prisma.weightEventCopy.count(), winner.body.copyIds.length);
  for (const notification of selectionNotifications(winner.body)) {
    assert.deepEqual(await readPendingEvent(stream), notification);
  }
  await assertStreamQuiet(t, stream);
});

test('selection lock contention and rollback are silent while a successful retry publishes', async (t) => {
  const ambiguous = await createAmbiguity();
  t.mock.timers.enable({ apis: ['setInterval'] });
  const stream = await subscribe(t);
  const client = await connectClient(testUrlString);
  const before = await snapshotApplicationRows(guard);
  const apply = () => select(ambiguous.weightEventId, [id(21), id(22)]);
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(170024, 5)');
    assertSelectionError(await apply(), 503, 'SELECTION_LOCK_BUSY');
    assert.deepEqual(await snapshotApplicationRows(guard), before);
    await client.query('ROLLBACK');
    await client.query('BEGIN');
    await client.query('SELECT copy_id FROM book_copies WHERE copy_id = $1 FOR SHARE', [id(21)]);
    assertSelectionError(await apply(), 503, 'SELECTION_LOCK_BUSY');
    await client.query('ROLLBACK');
    await client.query(`
      CREATE FUNCTION fail_selection_baseline() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.baseline_weight_g = 350 AND EXISTS (
          SELECT FROM weight_events WHERE reading_id = NEW.baseline_reading_id AND resolution_status = 'resolved'
        ) THEN RAISE EXCEPTION 'fixture selection failure'; END IF;
        RETURN NEW;
      END; $$;
      CREATE TRIGGER fail_selection_baseline BEFORE UPDATE ON sections
        FOR EACH ROW EXECUTE FUNCTION fail_selection_baseline();
    `);
    const failure = await apply();
    assertSelectionError(failure, 500, 'INTERNAL_ERROR');
    assert.ok(!JSON.stringify(failure.body).includes('fixture selection failure'));
    assert.deepEqual(await snapshotApplicationRows(guard), before);
  } finally {
    try {
      await client.query('ROLLBACK');
      await client.query('DROP TRIGGER IF EXISTS fail_selection_baseline ON sections; DROP FUNCTION IF EXISTS fail_selection_baseline();');
    } finally { await client.end(); }
  }
  await assertStreamQuiet(t, stream);
  const retry = await apply();
  assert.equal(retry.status, 201);
  for (const notification of selectionNotifications(retry.body)) {
    assert.deepEqual(await readPendingEvent(stream), notification);
  }
  await assertStreamQuiet(t, stream);
});

const eventOrigin = () => `http://127.0.0.1:${http.address().port}`;

async function subscribe(t, headers) {
  const stream = await openEventStream(eventOrigin(), headers);
  t.after(() => stream.close());
  await assertEventHandshake(stream);
  return stream;
}

function selectionNotifications({ weightEventId, borrowings }) {
  return borrowings.map(({ borrowingId, copyId }) => ({ borrowingId, copyId, weightEventId }));
}

async function subscribeWithMockHeartbeat(t) {
  t.mock.timers.enable({ apis: ['setInterval'] });
  return subscribe(t);
}

async function assertStreamQuiet(t, ...streams) {
  t.mock.timers.tick(15_000);
  for (const stream of streams) assert.equal(await stream.read(), ': keep-alive');
}

test('multi-copy selection publishes ordered committed IDs to both subscribers', async (t) => {
  const { weightEventId } = await createAmbiguity();
  t.mock.timers.enable({ apis: ['setInterval'] });
  const first = await subscribe(t);
  const second = await subscribe(t);
  const selection = select(weightEventId, [id(22), id(21)]);
  const notifications = [];
  for (const copyId of [id(21), id(22)]) {
    const notification = await readPendingEvent(first);
    assert.equal(notification.copyId, copyId);
    assert.deepEqual(await readPendingEvent(second), notification);
    const loan = await details(notification.borrowingId);
    assert.equal(loan.status, 200);
    assert.equal(loan.body.lifecycleStatus, 'awaiting_borrower_name');
    assert.equal(loan.body.copyId, copyId);
    assert.equal(loan.body.weightEventId, weightEventId);
    notifications.push(notification);
  }
  const response = await selection;
  assert.equal(response.status, 201);
  assert.deepEqual(notifications, selectionNotifications(response.body));
  assert.deepEqual((await page()).items.map(({ borrowingId }) => borrowingId).sort(),
    notifications.map(({ borrowingId }) => borrowingId).sort());
  await assertStreamQuiet(t, first, second);
  t.diagnostic(JSON.stringify({ selectionSseEvidence: { response, frames: notifications.map((notification) =>
    `event: borrowing.pending\ndata: ${JSON.stringify(notification)}`) } }));
});

test('SSE negotiates headers and sends a shared keep-alive without database writes', async (t) => {
  const before = await snapshotApplicationRows(guard);
  const invalid = await fetch(eventOrigin() + '/api/v1/events?unknown=1');
  assert.equal(invalid.status, 400);
  assert.equal((await invalid.json()).error.code, 'VALIDATION_ERROR');
  const foreign = await fetch(eventOrigin() + '/api/v1/events', { headers: { Origin: 'https://other.example' } });
  assert.equal(foreign.status, 403);
  assert.equal(foreign.headers.get('access-control-allow-origin'), null);
  await foreign.json();
  t.mock.timers.enable({ apis: ['setInterval'] });
  const first = await subscribe(t, { Origin: eventOrigin() });
  const second = await subscribe(t);
  t.mock.timers.tick(15_000);
  assert.deepEqual(await Promise.all([first.read(), second.read()]), [': keep-alive', ': keep-alive']);
  assert.deepEqual(await snapshotApplicationRows(guard), before);
});

test('two SSE subscribers receive one notification per committed copy and a historical retry stays silent', async (t) => {
  await addCopy(20, 350);
  await addCopy(21, 450);
  t.mock.timers.enable({ apis: ['setInterval'] });
  const first = await subscribe(t);
  const second = await subscribe(t);
  const resolution = resolve(41, 600);
  const seen = await readPendingEvent(first);
  const firstLoan = await details(seen.borrowingId);
  assert.equal(firstLoan.status, 200);
  assert.equal(firstLoan.body.lifecycleStatus, 'awaiting_borrower_name');
  assert.deepEqual(seen, {
    borrowingId: firstLoan.body.borrowingId, copyId: firstLoan.body.copyId, weightEventId: firstLoan.body.weightEventId,
  });
  const [next, others] = await Promise.all([
    readPendingEvent(first), (async () => [await readPendingEvent(second), await readPendingEvent(second)])(),
  ]);
  const result = await resolution;
  assert.equal(result.outcome, 'resolved');
  assert.deepEqual([seen, next], others);
  assert.deepEqual([seen.copyId, next.copyId].sort(), [id(20), id(21)]);
  const pending = await page();
  assert.deepEqual(pending.items.map(({ borrowingId }) => borrowingId).sort(), [seen.borrowingId, next.borrowingId].sort());
  const event = await prisma.weightEvent.findUniqueOrThrow({ where: { weightEventId: result.weightEventId } });
  assert.equal((await resolveUniqueRemoval({ sectionId, readingId: event.readingId })).outcome, 'already_resolved');
  t.mock.timers.tick(15_000);
  assert.deepEqual(await Promise.all([first.read(), second.read()]), [': keep-alive', ': keep-alive']);
  t.diagnostic(JSON.stringify({ sseEvidence: { status: first.status, headers: Object.fromEntries(first.headers), seen, next } }));
});

test('SSE keeps committed removal and return notifications when a later queue transaction rolls back', async (t) => {
  await addCopy(20, 350);
  await addCopy(21, 450);
  await prisma.weightReading.createMany({ data: [reading(41, 1050), reading(42, 1400), reading(43, 600)] });
  const client = await connectClient(testUrlString);
  try {
    await client.query(`
      CREATE FUNCTION fail_sse_late_baseline() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.baseline_weight_g = 600 THEN RAISE EXCEPTION 'fixture rollback'; END IF;
        RETURN NEW;
      END; $$;
      CREATE TRIGGER fail_sse_late_baseline BEFORE UPDATE ON sections
        FOR EACH ROW EXECUTE FUNCTION fail_sse_late_baseline();
    `);
    t.mock.timers.enable({ apis: ['setInterval'] });
    const stream = await subscribe(t);
    const run = await processWeightQueue({ sectionIds: [sectionId] });
    assert.deepEqual(run.processed.map(({ direction }) => direction), ['removal', 'return']);
    assert.equal(run.stops[0].reason, 'PROCESSING_FAILED');
    const message = await readPendingEvent(stream);
    assert.equal(message.copyId, id(20));
    await readReturnedFrame(stream, message, sectionId);
    assert.equal((await details(message.borrowingId)).body.lifecycleStatus, 'returned_unconfirmed');
    assert.equal((await page()).items.length, 0);
    assert.equal(await prisma.borrowing.count(), 1);
    assert.equal(await prisma.weightEvent.count(), 2);
    assert.equal((await prisma.section.findUniqueOrThrow({ where: { sectionId } })).baselineWeightGrams.toString(), '1400');
    t.mock.timers.tick(15_000);
    assert.equal(await stream.read(), ': keep-alive');
  } finally {
    try {
      await client.query('DROP TRIGGER IF EXISTS fail_sse_late_baseline ON sections; DROP FUNCTION IF EXISTS fail_sse_late_baseline();');
    } finally { await client.end(); }
  }
  const recovered = await processWeightQueue({ sectionIds: [sectionId] });
  assert.deepEqual(recovered.processed.map(({ direction }) => direction), ['removal']);
});

test('only the committed unresolved event publishes before candidate selection releases the queue', async (t) => {
  await addCopy(20, 350);
  await addCopy(21, 350);
  await prisma.weightReading.createMany({ data: [reading(41, 1398), reading(42, 1050)] });
  const later = await prisma.weightReading.create({ data: reading(43, 1400) });
  t.mock.timers.enable({ apis: ['setInterval'] });
  const stream = await subscribe(t);
  const run = await processWeightQueue({ sectionIds: [sectionId] });
  assert.deepEqual(run.processed.map(({ outcome }) => outcome), ['no_change', 'recorded']);
  assert.equal(run.processed[1].resolutionStatus, 'awaiting_candidate_selection');
  const [item] = (await page()).items;
  assert.equal(item.type, 'weight_event');
  assert.equal(item.weightEventId, run.processed[1].weightEventId);
  assert.deepEqual(item.candidateCombinations.map((set) => set.map(({ copyId }) => copyId)), [[id(20)], [id(21)]]);
  await readResolutionRequiredFrame(stream, item);
  assert.equal(await prisma.borrowing.count(), 0);
  assert.equal((await prisma.weightReading.findUniqueOrThrow({ where: { readingId: later.readingId } }))
    .processingStatus, 'queued');
  assert.equal(run.stops[0].reason, 'WEIGHT_EVENT_UNRESOLVED');
  await assertStreamQuiet(t, stream);
  const chosen = await select(item.weightEventId, [id(20)]);
  assert.equal(chosen.status, 201);
  assert.deepEqual(await readPendingEvent(stream), selectionNotifications(chosen.body)[0]);
  await assertStreamQuiet(t, stream);
  const resumed = await processWeightQueue({ sectionIds: [sectionId] });
  assert.deepEqual(resumed.processed.map(({ readingId, direction }) => [readingId, direction]), [[later.readingId, 'return']]);
  await readReturnedFrame(stream, chosen.body.borrowings[0], sectionId);
  await assertStreamQuiet(t, stream);
});

test('SSE isolates delivery failures and disconnects a backpressured client', async (t) => {
  await addCopy(20, 350);
  const slow = await subscribe(t, { 'x-event-test-fault': 'backpressure' });
  const broken = await subscribe(t, { 'x-event-test-fault': 'throw' });
  const healthy = await subscribe(t);
  const closed = Promise.all([slow, broken].map(async (stream) =>
    stream.read().catch((error) => {
      assert.equal(error.name, 'TypeError'); // Undici reports a destroyed response as a terminated stream.
      return null;
    })));
  assert.equal((await resolve(41, 1050)).outcome, 'resolved');
  const message = await readPendingEvent(healthy);
  assert.equal(message.copyId, id(20));
  assert.equal((await page()).items[0].borrowingId, message.borrowingId);
  assert.deepEqual(await closed, [null, null]);
});

test('SSE HEAD completes without streaming or using a subscriber slot', async () => {
  const response = await fetch(eventOrigin() + '/api/v1/events', {
    method: 'HEAD', signal: AbortSignal.timeout(2000),
  });
  assert.equal(response.status, 405);
  assert.equal(response.headers.get('allow'), 'GET');
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.equal(await response.text(), '');
});

test('SSE caps active subscriptions at 32 and reclaims a slot on disconnect', async (t) => {
  const streams = await Promise.all(Array.from({ length: 32 }, () => subscribe(t)));
  const excess = await fetch(eventOrigin() + '/api/v1/events');
  assert.equal(excess.status, 429);
  assert.equal((await excess.json()).error.code, 'EVENT_STREAM_FULL');
  streams[0].close();
  // Closing a browser connection and observing that close on the server are asynchronous.
  for (let attempt = 0; attempt < 30; attempt++) {
    const response = await fetch(eventOrigin() + '/api/v1/events');
    if (response.status === 200) {
      await response.body.cancel();
      return;
    }
    assert.equal(response.status, 429);
    await response.body.cancel();
    await delay(10);
  }
  assert.fail('subscriber slot was not reclaimed');
});

test('reconnected SSE clients recover a missed loan through REST without notification replay', async (t) => {
  await addCopy(20, 350);
  t.mock.timers.enable({ apis: ['setInterval'] });
  const disconnected = await subscribe(t);
  disconnected.close();
  const result = await resolve(41, 1050);
  assert.equal(result.outcome, 'resolved');
  const connected = await subscribe(t, { 'Last-Event-ID': 'not-a-replay-cursor' });
  const pending = await page();
  assert.equal(pending.items.length, 1);
  assert.equal(pending.items[0].weightEventId, result.weightEventId);
  t.mock.timers.tick(15_000);
  assert.equal(await connected.read(), ': keep-alive');
});

test('a continuous subscriber sees what a reconnecting client recovers through REST', async (t) => {
  await addCopy(20, 350);
  await addCopy(21, 450);
  await addCopy(22, 450);
  assert.equal((await resolve(41, 1050)).outcome, 'resolved');
  const [loan] = (await page()).items;
  const continuous = await subscribeWithMockHeartbeat(t);
  const reconnect = () => subscribe(t, { 'Last-Event-ID': 'not-a-replay-cursor' });
  let reconnecting = await reconnect();

  async function recoverInventory(loan, lifecycleStatus, copyStatus) {
    const detail = await details(loan.borrowingId);
    assert.equal(detail.status, 200);
    assert.equal(detail.body.lifecycleStatus, lifecycleStatus);
    assert.deepEqual((await history()).items.find((item) => item.borrowingId === loan.borrowingId), detail.body);
    const copy = await fetch(`${eventOrigin()}/api/v1/copies/${loan.copyId}`);
    assert.equal(copy.status, 200);
    assert.equal((await copy.json()).status, copyStatus);
  }

  reconnecting.close();
  assert.equal((await confirmation(loan.borrowingId, { borrowerName: 'Reconnect fixture' })).status, 200);
  await readConfirmedFrame(continuous, loan);
  reconnecting = await reconnect();
  assert.deepEqual((await page()).items, []);
  await recoverInventory(loan, 'borrowed', 'borrowed');
  await assertStreamQuiet(t, continuous, reconnecting);

  reconnecting.close();
  assert.equal((await resolve(42, 1400, resolveUniqueReturn, new Date())).outcome, 'resolved');
  await readReturnedFrame(continuous, loan, sectionId);
  reconnecting = await reconnect();
  assert.deepEqual((await page()).items, []);
  await recoverInventory(loan, 'returned', 'available');
  await assertStreamQuiet(t, continuous, reconnecting);

  reconnecting.close();
  const ambiguity = await resolve(43, 950, recordUnresolvedWeightEvent, new Date());
  await readResolutionRequiredFrame(continuous, { ...ambiguity, sectionId, direction: 'removal' });
  reconnecting = await reconnect();
  const [review] = (await page()).items;
  assert.equal(review.weightEventId, ambiguity.weightEventId);
  assert.equal(review.resolutionStatus, 'awaiting_candidate_selection');
  assert.deepEqual(review.candidateCombinations.map((set) => set.map(({ copyId }) => copyId)), [[id(21)], [id(22)]]);
  await assertStreamQuiet(t, continuous, reconnecting);

  reconnecting.close();
  const chosen = await select(review.weightEventId, [id(21)]);
  assert.equal(chosen.status, 201);
  assert.deepEqual(await readPendingEvent(continuous), selectionNotifications(chosen.body)[0]);
  reconnecting = await reconnect();
  const [selectedLoan] = chosen.body.borrowings;
  assert.deepEqual((await page()).items.map(({ type, borrowingId }) => [type, borrowingId]),
    [['borrowing', selectedLoan.borrowingId]]);
  await recoverInventory(selectedLoan, 'awaiting_borrower_name', 'awaiting_borrower_name');
  await assertStreamQuiet(t, continuous, reconnecting);

  reconnecting.close();
  const unresolvedReturn = await resolve(44, 1050, recordUnresolvedWeightEvent, new Date());
  assert.equal(unresolvedReturn.resolutionStatus, 'unmatched');
  const frame = await readResolutionRequiredFrame(continuous, { ...unresolvedReturn, sectionId, direction: 'return' });
  reconnecting = await reconnect();
  assert.deepEqual((await page()).items.map(({ weightEventId }) => weightEventId), [review.weightEventId]);
  await recoverInventory(selectedLoan, 'awaiting_borrower_name', 'awaiting_borrower_name');
  await assertStreamQuiet(t, continuous, reconnecting);
  t.diagnostic(JSON.stringify({ recoverySseEvidence: {
    confirmation: 'borrowed', automaticReturn: 'returned', unresolvedRemoval: review.weightEventId,
    selection: selectedLoan.borrowingId, unresolvedReturnFrame: frame,
  } }));
});
