import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { after, afterEach, beforeEach, test } from 'node:test';
import { processWeightQueue } from '../../src/services/weight-queue.service.js';
import {
  connectClient, countApplicationRows, snapshotApplicationRows, testUrlString, verifyTestDatabase,
} from './test-database.js';

const guard = await verifyTestDatabase();
process.env.DATABASE_URL = testUrlString;
const { prisma, disconnectDatabase } = await import('../../src/config/database.js');
const id = (n) => `7e000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const [bookcaseId, shelfId, sectionId, unusedSectionId, deviceId, baselineId, adminId] =
  [1, 2, 3, 4, 5, 6, 7].map(id);
const sensorId = 'bench-scale-a';
const copies = [350, 450, 600].map((weight, index) => ({
  copyId: id(20 + index), bookId: id(10 + index), title: `Book ${'ABC'[index]}`, weight,
}));
const token = randomBytes(32).toString('hex');
const controllerConfig = JSON.stringify([{
  tokenDigest: createHash('sha256').update(token).digest('hex'), deviceIds: [deviceId],
}]);
const path = `/api/v1/devices/${deviceId}/readings`;
let baselineAt;
let backend;

// Use a fresh process and Prisma connection on restart while retaining the same database.
async function startBackend() {
  const appUrl = new URL('../../src/app.js', import.meta.url).href;
  const databaseUrl = new URL('../../src/config/database.js', import.meta.url).href;
  const child = spawn(process.execPath, ['--input-type=module', '--eval', `
    import { once } from 'node:events';
    const { app } = await import(${JSON.stringify(appUrl)});
    const server = app.listen(0, '127.0.0.1');
    process.once('disconnect', async () => {
      await new Promise((resolve) => server.close(resolve));
      const { disconnectDatabase } = await import(${JSON.stringify(databaseUrl)});
      await disconnectDatabase();
    });
    await once(server, 'listening');
    process.send(server.address().port);
  `], {
    env: { ...process.env, SMART_BOOKSHELF_DEVICE_CONTROLLERS: controllerConfig,
      SMART_BOOKSHELF_WEIGHT_CAPACITY_GRAMS: '20000' },
    stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
  });
  const exited = once(child, 'exit');
  backend = { child, exited };
  const [port] = await Promise.race([
    once(child, 'message', { signal: AbortSignal.timeout(10_000) }),
    exited.then(([code, signal]) => { throw new Error(`Harness backend exited during startup (${code ?? signal}).`); }),
  ]);
  assert.ok(Number.isInteger(port) && port > 0);
  backend.origin = `http://127.0.0.1:${port}`;
}

async function stopBackend() {
  if (!backend) return;
  const { child, exited } = backend;
  backend = undefined;
  const deadline = setTimeout(() => child.kill(), 10_000);
  try {
    if (child.connected) child.disconnect();
    assert.deepEqual(await exited, [0, null]);
  } finally {
    clearTimeout(deadline);
  }
}

beforeEach(async () => {
  baselineAt = new Date(Date.now() - 30_000);
  await prisma.$transaction(async (tx) => {
    await tx.bookcase.create({ data: { bookcaseId, name: 'HTTP bench fixture' } });
    await tx.shelf.create({ data: { shelfId, bookcaseId, shelfNumber: 1 } });
    await tx.section.createMany({ data: [
      { sectionId, shelfId, position: 1, side: 'left' },
      { sectionId: unusedSectionId, shelfId, position: 2, side: 'right' },
    ] });
    await tx.device.create({ data: {
      deviceId, sectionId, sensorId, type: 'weight_sensor', hardwareAddress: 'bench-fixture',
    } });
    await tx.book.createMany({ data: copies.map(({ bookId, title }) => ({ bookId, title, author: 'Harness fixture' })) });
    await tx.bookCopy.createMany({ data: copies.map(({ copyId, bookId, weight }) => ({
      copyId, bookId, sectionId, registeredWeight: weight, status: 'available',
    })) });
    await tx.weightReading.create({ data: {
      ...payload(40, 1400), readingId: baselineId, deviceMessageId: 'verified-fixture',
      sequence: 40n, measuredAt: baselineAt, receivedAt: baselineAt, processingStatus: 'processed',
    } });
    await tx.section.update({ where: { sectionId }, data: {
      baselineWeightGrams: 1400, baselineReadingId: baselineId, baselineVerifiedAt: baselineAt,
      currentWeightGrams: 1400, weightMeasuredAt: baselineAt, requiresReconciliation: false,
    } });
    await tx.admin.create({ data: { adminId, email: 'http-harness@example.test', passwordHash: 'fixture-only' } });
  });
  await startBackend();
});

afterEach(async () => {
  try {
    await stopBackend();
  } finally {
    await prisma.$transaction([
      prisma.borrowing.deleteMany({ where: { copy: { sectionId } } }),
      prisma.weightEventCopy.deleteMany({ where: { weightEvent: { sectionId } } }),
      prisma.weightEvent.deleteMany({ where: { sectionId } }),
      prisma.registrationSession.deleteMany({ where: { sectionId } }),
      prisma.section.updateMany({ where: { sectionId }, data: {
        baselineWeightGrams: null, baselineReadingId: null, baselineVerifiedAt: null, requiresReconciliation: true,
      } }),
      prisma.weightReading.deleteMany({ where: { deviceId } }),
      prisma.bookCopy.deleteMany({ where: { sectionId } }),
      prisma.book.deleteMany({ where: { bookId: { in: copies.map(({ bookId }) => bookId) } } }),
      prisma.device.deleteMany({ where: { deviceId } }),
      prisma.section.deleteMany({ where: { sectionId: { in: [sectionId, unusedSectionId] } } }),
      prisma.shelf.deleteMany({ where: { shelfId } }),
      prisma.bookcase.deleteMany({ where: { bookcaseId } }),
      prisma.admin.deleteMany({ where: { adminId } }),
    ]);
  }
});

after(async () => {
  try {
    assert.ok(Object.values(await countApplicationRows(guard)).every((count) => count === 0));
  } finally {
    try { await disconnectDatabase(); } finally { await guard.end(); }
  }
});

function payload(sequence, weightGrams) {
  return {
    readingId: `bench-${sequence}`, deviceId, sectionId, sensorId, weightGrams, stable: true,
    sequence, measuredAt: new Date(baselineAt.getTime() + (sequence - 40) * 1000).toISOString(),
  };
}

async function post(message, credential = token) {
  return fetch(backend.origin + path, {
    method: 'POST', headers: { Authorization: `Bearer ${credential}`, 'Content-Type': 'application/json' },
    body: typeof message === 'string' ? message : JSON.stringify(message), signal: AbortSignal.timeout(5000),
  });
}

async function submit(message, status, disposition) {
  const response = await post(message);
  assert.equal(response.status, status);
  const body = await response.json();
  assert.equal(body.processingStatus, disposition);
  assert.equal(body.deviceMessageId, message.readingId);
  return body;
}

async function reject(message, status, code, credential) {
  const response = await post(message, credential);
  assert.equal(response.status, status);
  assert.equal((await response.json()).error.code, code);
}

async function get(pathname) {
  const response = await fetch(backend.origin + '/api/v1' + pathname, { signal: AbortSignal.timeout(5000) });
  assert.equal(response.status, 200);
  return response.json();
}

async function state() {
  const section = await prisma.section.findUniqueOrThrow({ where: { sectionId } });
  const inventory = await prisma.bookCopy.findMany({
    where: { sectionId }, orderBy: { copyId: 'asc' }, select: { copyId: true, status: true },
  });
  const loans = await prisma.borrowing.findMany({ where: { copy: { sectionId } }, orderBy: { copyId: 'asc' } });
  const events = await prisma.weightEvent.findMany({
    where: { sectionId }, orderBy: { reading: { sequence: 'asc' } },
    include: { copies: { select: { copyId: true } } },
  });
  const readings = await prisma.weightReading.findMany({ where: { deviceId }, orderBy: { sequence: 'asc' } });
  return { section, inventory, loans, events, readings };
}

const run = (limit) => processWeightQueue({
  sectionIds: [sectionId], limit, noiseToleranceGrams: '5', matchingToleranceGrams: '5',
});

test('authenticated HTTP readings survive restart and complete an ordered removal and return lifecycle', async (t) => {
  const initial = await state();
  const emptySection = await get(`/sections/${unusedSectionId}`);
  assert.equal(emptySection.currentWeightGrams, null);
  assert.deepEqual(emptySection.copies, []);
  assert.equal(await prisma.device.count({ where: { sectionId: unusedSectionId } }), 0);
  const statuses = ({ inventory }) => inventory.map(({ status }) => status);
  assert.deepEqual(statuses(initial), ['available', 'available', 'available']);
  assert.equal(initial.section.baselineWeightGrams.toString(), '1400');
  assert.deepEqual(initial.loans, []);
  assert.deepEqual(initial.events, []);
  const [a, b, returned] = [payload(41, 1050), payload(42, 600), payload(43, 950)];
  const initialSnapshot = await snapshotApplicationRows(guard);
  await reject(a, 401, 'DEVICE_UNAUTHENTICATED', 'invalid');
  await reject(b, 409, 'READING_SEQUENCE_GAP');
  assert.deepEqual(await snapshotApplicationRows(guard), initialSnapshot);

  // The harness checks the server status and discards the acknowledgement body.
  // The simulated controller has only its original serialized journal entry.
  const journalEntry = JSON.stringify(a);
  const lost = await post(journalEntry);
  assert.equal(lost.status, 201);
  await lost.body.cancel();
  const accepted = await prisma.weightReading.findUniqueOrThrow({
    where: { deviceId_deviceMessageId: { deviceId, deviceMessageId: a.readingId } },
  });
  await stopBackend();
  await startBackend();
  const replay = await post(journalEntry);
  assert.equal(replay.status, 200);
  const receipt41 = await replay.json();
  assert.deepEqual(receipt41, { readingId: accepted.readingId, deviceMessageId: a.readingId,
    processingStatus: 'queued', receivedAt: accepted.receivedAt.toISOString() });
  const replaySnapshot = await snapshotApplicationRows(guard);
  await reject({ ...a, weightGrams: 1049 }, 409, 'READING_ID_CONFLICT');
  await reject(payload(0, 1050), 409, 'READING_SEQUENCE_CONFLICT');
  assert.deepEqual(await snapshotApplicationRows(guard), replaySnapshot);
  const receipt42 = await submit(b, 201, 'queued');
  const receipt43 = await submit(returned, 201, 'queued');
  const ingested = await state();
  assert.deepEqual(ingested.readings.slice(1).map(({ processingStatus }) => processingStatus),
    ['queued', 'queued', 'queued']);
  assert.deepEqual(ingested.inventory, initial.inventory);
  assert.deepEqual(ingested.loans, []);
  assert.deepEqual(ingested.events, []);
  assert.equal(ingested.section.baselineReadingId, baselineId);
  assert.equal(ingested.section.currentWeightGrams.toString(), '950');

  const first = await run(2);
  assert.equal(first.outcome, 'budget_exhausted');
  assert.deepEqual(first.processed.map(({ readingId, direction, copyIds }) => [readingId, direction, copyIds]), [
    [receipt41.readingId, 'removal', [copies[0].copyId]], [receipt42.readingId, 'removal', [copies[1].copyId]],
  ]);
  const halfway = await state();
  assert.deepEqual(statuses(halfway), ['awaiting_borrower_name', 'awaiting_borrower_name', 'available']);
  assert.deepEqual(halfway.loans.map(({ lifecycleStatus }) => lifecycleStatus),
    ['awaiting_borrower_name', 'awaiting_borrower_name']);
  assert.equal(halfway.section.baselineWeightGrams.toString(), '600');
  assert.equal(halfway.section.currentWeightGrams.toString(), '950');
  assert.equal(halfway.readings.at(-1).processingStatus, 'queued');
  const second = await run();
  assert.equal(second.outcome, 'drained');
  assert.deepEqual(second.processed.map(({ readingId, direction, copyIds }) => [readingId, direction, copyIds]),
    [[receipt43.readingId, 'return', [copies[0].copyId]]]);
  const final = await state();
  assert.deepEqual(statuses(final), ['available', 'awaiting_borrower_name', 'available']);
  assert.deepEqual(final.readings.map(({ processingStatus }) => processingStatus), Array(4).fill('processed'));
  assert.deepEqual(final.events.map(({ direction, resolutionStatus, deltaWeightGrams, copies }) =>
    [direction, resolutionStatus, deltaWeightGrams.toString(), copies.map(({ copyId }) => copyId)]), [
    ['removal', 'resolved', '-350', [copies[0].copyId]], ['removal', 'resolved', '-450', [copies[1].copyId]],
    ['return', 'resolved', '350', [copies[0].copyId]],
  ]);
  assert.deepEqual(final.loans.map(({ copyId, lifecycleStatus, returnedAt, confirmedAt, removalEventId, returnEventId }) =>
    [copyId, lifecycleStatus, returnedAt?.toISOString() ?? null, confirmedAt, removalEventId, returnEventId]), [
    [copies[0].copyId, 'returned_unconfirmed', returned.measuredAt, null,
      final.events[0].weightEventId, final.events[2].weightEventId],
    [copies[1].copyId, 'awaiting_borrower_name', null, null, final.events[1].weightEventId, null],
  ]);
  assert.equal(final.section.baselineReadingId, receipt43.readingId);
  assert.equal(final.section.baselineWeightGrams.toString(), '950');
  assert.ok(final.section.baselineVerifiedAt >= final.readings.at(-1).receivedAt);
  assert.equal(final.section.requiresReconciliation, false);
  const httpSection = await get(`/sections/${sectionId}`);
  assert.equal(httpSection.currentWeightGrams, 950);
  const httpCopies = await Promise.all(copies.map(({ copyId }) => get(`/copies/${copyId}`)));
  assert.deepEqual(httpCopies.map(({ copyId, status }) => ({ copyId, status })), final.inventory);
  assert.deepEqual(await get(`/sections/${unusedSectionId}`), emptySection);
  const finalSnapshot = await snapshotApplicationRows(guard);
  assert.deepEqual(await submit(a, 200, 'processed'), { ...receipt41, processingStatus: 'processed' });
  assert.deepEqual(await run(), { outcome: 'drained', processed: [], stops: [] });
  assert.deepEqual(await snapshotApplicationRows(guard), finalSnapshot);
  t.diagnostic(JSON.stringify({ harnessEvidence: {
    http: [
      { path, request: a, firstStatus: 201, replayStatus: 200, response: receipt41 },
      { path, request: b, status: 201, response: receipt42 },
      { path, request: returned, status: 201, response: receipt43 },
    ],
    before: { baseline: initial.section.baselineWeightGrams, copies: statuses(initial), loans: initial.loans },
    after: { baseline: final.section.baselineWeightGrams, copies: statuses(final),
      loans: final.loans.map(({ lifecycleStatus }) => lifecycleStatus),
      events: final.events.map(({ deltaWeightGrams }) => deltaWeightGrams) },
  } }));
});

test('stale buffered HTTP reading is durable review evidence and holds the later queue', async () => {
  const stale = { ...payload(41, 1050), measuredAt: new Date(Date.now() - 180_000).toISOString() };
  const receipt = await submit(stale, 201, 'review_required');
  assert.deepEqual(await submit(stale, 200, 'review_required'), receipt);
  const held = await state();
  assert.equal(held.section.requiresReconciliation, true);
  assert.equal(held.section.currentWeightGrams.toString(), '1400');
  const next = await submit(payload(42, 600), 201, 'queued');
  const snapshot = await snapshotApplicationRows(guard);
  const result = await run();
  assert.equal(result.outcome, 'stalled');
  assert.equal(result.stops[0].reason, 'RECONCILIATION_REQUIRED');
  assert.equal(result.stops[0].readingId, next.readingId);
  assert.equal((await state()).section.baselineReadingId, baselineId);
  assert.deepEqual(await snapshotApplicationRows(guard), snapshot);
});

test('resolver failure after HTTP receipt rolls back processing and permits explicit retry', async (t) => {
  const reading = payload(41, 1050);
  const receipt = await submit(reading, 201, 'queued');
  const client = await connectClient(testUrlString);
  try {
    await client.query(`
      CREATE FUNCTION fail_harness_baseline() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.baseline_weight_g = 1050 THEN RAISE EXCEPTION 'fixture failure'; END IF;
        RETURN NEW;
      END; $$;
      CREATE TRIGGER fail_harness_baseline BEFORE UPDATE ON sections
      FOR EACH ROW EXECUTE FUNCTION fail_harness_baseline();
    `);
    const snapshot = await snapshotApplicationRows(guard);
    const failed = await run();
    assert.deepEqual(failed, { outcome: 'stalled', processed: [],
      stops: [{ sectionId, outcome: 'failed', reason: 'PROCESSING_FAILED' }] });
    assert.deepEqual(await submit(reading, 200, 'queued'), receipt);
    assert.deepEqual(await snapshotApplicationRows(guard), snapshot);
    t.diagnostic(JSON.stringify({ harnessEvidence: { durableReceipt: receipt, failed } }));
  } finally {
    try {
      await client.query('DROP TRIGGER IF EXISTS fail_harness_baseline ON sections; DROP FUNCTION IF EXISTS fail_harness_baseline();');
    } finally { await client.end(); }
  }
  const retried = await run();
  assert.equal(retried.processed[0].readingId, receipt.readingId);
  assert.equal(retried.processed[0].outcome, 'resolved');
  const final = await state();
  assert.equal(final.events.length, 1);
  assert.equal(final.loans.length, 1);
  assert.equal(final.section.baselineReadingId, receipt.readingId);
  assert.deepEqual(await submit(reading, 200, 'processed'), { ...receipt, processingStatus: 'processed' });
});

test('active registration consumes HTTP evidence without ordinary processing', async () => {
  await submit(payload(41, 1050), 201, 'queued');
  await prisma.registrationSession.create({ data: { sectionId, adminId, bookId: copies[0].bookId } });
  await submit(payload(42, 1400), 201, 'review_required');
  const snapshot = await snapshotApplicationRows(guard);
  const result = await run();
  assert.equal(result.outcome, 'stalled');
  assert.equal(result.stops[0].reason, 'REGISTRATION_ACTIVE');
  assert.deepEqual(await snapshotApplicationRows(guard), snapshot);
  const { section, readings } = await state();
  assert.equal(section.baselineReadingId, baselineId);
  assert.equal(section.currentWeightGrams.toString(), '1050');
  assert.deepEqual(readings.slice(1).map(({ processingStatus }) => processingStatus), ['queued', 'review_required']);
});

test('unresolved HTTP change holds subsequent readings against the verified baseline', async () => {
  const unknown = await submit(payload(41, 1370), 201, 'queued');
  const later = await submit(payload(42, 1050), 201, 'queued');
  const result = await run();
  assert.equal(result.outcome, 'stalled');
  assert.equal(result.processed.length, 1);
  assert.equal(result.processed[0].readingId, unknown.readingId);
  assert.equal(result.processed[0].resolutionStatus, 'unmatched');
  const final = await state();
  assert.equal(final.events.length, 1);
  assert.equal(final.loans.length, 0);
  assert.ok(final.inventory.every(({ status }) => status === 'available'));
  assert.equal(final.section.baselineReadingId, baselineId);
  assert.deepEqual(final.readings.slice(1).map(({ processingStatus }) => processingStatus), ['processed', 'queued']);
  const snapshot = await snapshotApplicationRows(guard);
  assert.deepEqual((await run()).stops, [{
    sectionId, readingId: later.readingId, outcome: 'blocked', reason: 'WEIGHT_EVENT_UNRESOLVED',
  }]);
  assert.deepEqual(await snapshotApplicationRows(guard), snapshot);
});
