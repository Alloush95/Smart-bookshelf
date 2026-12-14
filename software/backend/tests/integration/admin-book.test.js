import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { after, afterEach, before, test } from 'node:test';
import { assertEventHandshake, openEventStream, readPendingEvent } from './event-stream.js';
import { connectClient, countApplicationRows, snapshotApplicationRows, testUrlString, verifyTestDatabase } from './test-database.js';
import { createAdminToken, digestAdminToken } from '../../src/services/admin-token.js';

const guard = await verifyTestDatabase();
process.env.DATABASE_URL = testUrlString;
const hardwareToken = randomBytes(32).toString('hex');
const fixtureDeviceId = randomUUID();
process.env.SMART_BOOKSHELF_DEVICE_CONTROLLERS = JSON.stringify([{
  tokenDigest: createHash('sha256').update(hardwareToken).digest('hex'),
  deviceIds: [fixtureDeviceId],
}]);
const { app } = await import('../../src/app.js');
const { prisma, disconnectDatabase } = await import('../../src/config/database.js');
const { publishBorrowingPending } = await import('../../src/services/event-stream.service.js');
const books = '/api/v1/books';
const metadata = { title: 'Introduction to IoT', author: 'Example Author', isbn: '9781234567897' };
let http;
let origin;

before(async () => {
  http = app.listen(0, '127.0.0.1');
  await once(http, 'listening');
  origin = `http://127.0.0.1:${http.address().port}`;
});

afterEach(async () => {
  await prisma.$transaction([
    prisma.auditLog.deleteMany(), prisma.registrationSession.deleteMany(), prisma.borrowing.deleteMany(),
    prisma.weightEvent.deleteMany(), prisma.weightReading.deleteMany(), prisma.bookCopy.deleteMany(),
    prisma.device.deleteMany(), prisma.section.deleteMany(), prisma.shelf.deleteMany(), prisma.bookcase.deleteMany(),
    prisma.book.deleteMany(), prisma.adminSession.deleteMany(), prisma.admin.deleteMany(),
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

async function actor(email = 'book-admin-fixture@example.invalid', status = 'active') {
  const { adminId } = await prisma.admin.create({
    data: { email, passwordHash: 'Synthetic unused fixture' }, select: { adminId: true },
  });
  const token = createAdminToken();
  const [{ now }] = await prisma.$queryRaw`SELECT date_trunc('milliseconds', clock_timestamp()) AS now`;
  const issuedAt = new Date(now.getTime() - 3_600_001);
  const { sessionId } = await prisma.adminSession.create({
    data: { adminId, tokenHash: digestAdminToken(token), issuedAt,
      expiresAt: status === 'expired' ? new Date(now.getTime() - 1) : new Date(now.getTime() + 60_000),
      revokedAt: status === 'revoked' ? now : null },
    select: { sessionId: true },
  });
  return { adminId, sessionId, token };
}

async function request(path, { method = 'GET', token, data, raw, headers = {} } = {}) {
  const response = await fetch(origin + path, { method, signal: AbortSignal.timeout(10_000),
    headers: {
      ...(data !== undefined || raw !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...(token ? { Authorization: `Bearer ${token}` } : {}), ...headers,
    },
    body: raw ?? (data === undefined ? undefined : JSON.stringify(data)),
  });
  return { status: response.status, headers: response.headers, body: await response.json() };
}

const post = (token, data, options) => request(books, { method: 'POST', token, data, ...options });
const patch = (id, token, data, options) => request(`${books}/${id}`, { method: 'PATCH', token, data, ...options });

function assertError(result, status, code) {
  assert.equal(result.status, status);
  assert.equal(result.headers.get('cache-control'), 'no-store');
  assert.deepEqual(Object.keys(result.body), ['error']);
  assert.deepEqual(Object.keys(result.body.error).sort(), ['code', 'message', 'requestId']);
  assert.match(result.body.error.requestId, /^[0-9a-f-]{36}$/);
  assert.equal(result.body.error.code, code);
  if (status === 401) assert.equal(result.headers.get('www-authenticate'), 'Bearer');
}

function assertSuccess(result, status, expected) {
  assert.equal(result.status, status);
  assert.equal(result.headers.get('cache-control'), 'no-store');
  assert.match(result.body.bookId, /^[0-9a-f-]{36}$/);
  assert.deepEqual(result.body, { bookId: result.body.bookId, ...expected });
  return result.body;
}

async function auditRows(entityId) {
  return prisma.auditLog.findMany({ where: { entityId },
    select: { adminId: true, action: true, entityType: true, entityId: true, previousData: true, newData: true, reason: true } });
}

function audit(adminId, action, previousData, newData) {
  return { adminId, action, entityType: 'book', entityId: newData.bookId, previousData, newData, reason: null };
}

test('creates exact metadata, permits duplicate ISBN, and exposes new books with zero copies without an SSE notification', async () => {
  const { adminId, token } = await actor();
  const stream = await openEventStream(origin);
  try {
    await assertEventHandshake(stream);
    const first = assertSuccess(await post(token, metadata), 201, metadata);
    const duplicate = assertSuccess(await post(token, metadata), 201, metadata);
    assert.notEqual(first.bookId, duplicate.bookId);
    const { isbn: _isbn, ...withoutIsbn } = metadata;
    const third = assertSuccess(await post(token, withoutIsbn), 201, { ...withoutIsbn, isbn: null });
    for (const book of [first, duplicate, third]) {
      assert.deepEqual(await auditRows(book.bookId), [audit(adminId, 'book.create', null, book)]);
      assert.deepEqual(await prisma.book.findUnique({ where: { bookId: book.bookId } }), book);
      assert.deepEqual((await request(`${books}/${book.bookId}`)).body, book);
      assert.deepEqual((await request(`${books}/${book.bookId}/copies`)).body, { items: [], nextCursor: null });
    }
    const [{ sqlNulls }] = await prisma.$queryRaw`SELECT count(*)::int AS "sqlNulls" FROM audit_logs WHERE previous_data IS NULL`;
    assert.equal(sqlNulls, 3);
    const catalog = await request(books + '?q=IoT');
    assert.equal(catalog.status, 200);
    assert.equal(catalog.body.items.length, 3);
    for (const item of catalog.body.items) {
      assert.deepEqual(item.availability, { availableCopies: 0, activeCopies: 0 });
      assert.deepEqual(item.copies, []);
    }
    const marker = { borrowingId: randomUUID(), copyId: randomUUID(), weightEventId: randomUUID() };
    publishBorrowingPending(marker);
    assert.deepEqual(await readPendingEvent(stream), marker);
  } finally {
    stream.close();
  }
});

test('updates persisted fields, clears ISBN, and leaves copies, loans, registration, and telemetry unchanged', async () => {
  const { adminId, token } = await actor();
  const book = await prisma.book.create({ data: metadata });
  const bookcase = await prisma.bookcase.create({ data: { name: 'Lab' } });
  const shelf = await prisma.shelf.create({ data: { bookcaseId: bookcase.bookcaseId, shelfNumber: 1 } });
  const at = new Date('2026-12-10T12:00:00Z');
  const { sectionId } = await prisma.section.create({ data: {
    shelfId: shelf.shelfId, position: 1, side: 'left', currentWeightGrams: 650, weightMeasuredAt: at,
  } });
  const { deviceId } = await prisma.device.create({ data: {
    deviceId: fixtureDeviceId, sectionId, type: 'weight_sensor', hardwareAddress: 'admin-book-fixture', sensorId: 'fixture-scale',
  } });
  assert.equal((await request(`/api/v1/devices/${deviceId}/heartbeat`, {
    method: 'POST', token: hardwareToken, data: { deviceId, status: 'online', reportedAt: new Date().toISOString() },
  })).status, 200);
  const { readingId } = await prisma.weightReading.create({ data: {
    deviceId, sectionId, sensorId: 'fixture-scale', sequence: 1n, deviceMessageId: 'fixture-1',
    weightGrams: 650, stable: true, measuredAt: at, receivedAt: at, processingStatus: 'processed',
  } });
  const { weightEventId } = await prisma.weightEvent.create({ data: {
    sectionId, readingId, direction: 'removal', resolutionStatus: 'resolved', previousWeightGrams: 1000,
    currentWeightGrams: 650, deltaWeightGrams: -350, detectedAt: at, resolvedAt: at, candidateCombinations: [],
  } });
  const { copyId } = await prisma.bookCopy.create({ data: {
    bookId: book.bookId, sectionId, registeredWeight: 350, status: 'awaiting_borrower_name',
  } });
  const { borrowingId } = await prisma.borrowing.create({ data: { copyId, removalEventId: weightEventId, removedAt: at } });
  await prisma.registrationSession.create({ data: { adminId, sectionId, bookId: book.bookId } });
  const before = await snapshotApplicationRows(guard);
  const title = 'IoT  för bibliotek 📚';
  const updated = assertSuccess(await patch(book.bookId, token, { title: ' ' + title + ' ', isbn: null }),
    200, { title, author: book.author, isbn: null });
  assertSuccess(await patch(book.bookId, token, { title }), 200, { title, author: book.author, isbn: null });
  assert.deepEqual(await auditRows(book.bookId), [audit(adminId, 'book.update', book, updated)]);
  const after = await snapshotApplicationRows(guard);
  for (const table of Object.keys(before)) {
    if (!['books', 'audit_logs'].includes(table)) assert.deepEqual(after[table], before[table], table);
  }
  for (const [path, getTitle] of [
    [`${books}/${book.bookId}`, (body) => body.title],
    [`${books}/${book.bookId}/copies`, (body) => body.items[0].book.title],
    [`${books}?q=bibliotek`, (body) => body.items[0].title],
    [`/api/v1/copies/${copyId}`, (body) => body.book.title],
    [`/api/v1/borrowings/${borrowingId}`, (body) => body.book.title],
  ]) {
    const response = await request(path);
    assert.equal(response.status, 200);
    assert.equal(getTitle(response.body), title);
  }
});

test('enforces input bounds, Unicode, content type, parser size, and UUID validation', async () => {
  const { token } = await actor();
  const boundary = { title: '📚'.repeat(300), author: 'Å'.repeat(200), isbn: 'x'.repeat(32) };
  assertSuccess(await post(token, boundary), 201, boundary);
  for (const data of [
    {}, [], { title: 'missing author' }, { ...metadata, title: null }, { ...metadata, title: '   ' },
    { ...metadata, author: 'Å'.repeat(201) }, { ...metadata, title: '📚'.repeat(301) },
    { ...metadata, isbn: 'x'.repeat(33) }, { ...metadata, isbn: ' ' }, { ...metadata, isbn: 42 },
    { ...metadata, title: '\ud800' }, { ...metadata, title: 'x\u202ey' }, { ...metadata, author: 'x\ty' },
    ...['adminId', 'copyId', 'registeredWeight', 'sectionId', 'availability', 'reason'].map(
      (key) => ({ ...metadata, [key]: 'unsupported' })),
  ]) assertError(await post(token, data), 400, 'VALIDATION_ERROR');
  for (const options of [
    { raw: '{"title":' }, { raw: Buffer.from([0x22, 0xc3, 0x22]) },
    { data: metadata, headers: { 'Content-Type': 'text/plain' } },
    { data: metadata, headers: { 'Content-Encoding': 'gzip' } },
  ]) assertError(await post(token, undefined, options), 400, 'VALIDATION_ERROR');
  const json = JSON.stringify(metadata);
  assertSuccess(await post(token, undefined, { raw: json.padEnd(8192) }), 201, metadata);
  assertError(await post(token, undefined, { raw: json.padEnd(8193) }), 413, 'PAYLOAD_TOO_LARGE');
  assertError(await request(books + '?x=1', { method: 'POST', token, data: metadata }), 400, 'VALIDATION_ERROR');
  for (const id of ['invalid', '%ZZ']) assertError(await patch(id, token, { isbn: null }), 400, 'VALIDATION_ERROR');
  assertError(await patch(randomUUID(), token, {}), 400, 'VALIDATION_ERROR');
  assertError(await patch(randomUUID(), token, { isbn: null }), 404, 'BOOK_NOT_FOUND');
  assert.equal(await prisma.book.count(), 2);
  assert.equal(await prisma.auditLog.count(), 2);
});

test('both writes reject missing, expired, revoked and provisioned hardware credentials', async () => {
  const expired = await actor('expired-book-fixture@example.invalid', 'expired');
  const revoked = await actor('revoked-book-fixture@example.invalid', 'revoked');
  const book = await prisma.book.create({ data: metadata });
  for (const token of [null, expired.token, revoked.token, hardwareToken]) {
    assertError(await post(token, metadata), 401, 'ADMIN_AUTH_REQUIRED');
    assertError(await patch(book.bookId, token, { title: 'Unauthorized' }), 401, 'ADMIN_AUTH_REQUIRED');
  }
  assert.deepEqual(await prisma.book.findMany(), [book]);
  assert.equal(await prisma.auditLog.count(), 0);
});

test('a held Book lock returns sanitized 503 and leaves both metadata and audit history unchanged', async () => {
  const { token } = await actor();
  const book = await prisma.book.create({ data: metadata });
  const blocker = await connectClient(testUrlString);
  try {
    await blocker.query('BEGIN');
    await blocker.query('SELECT book_id FROM books WHERE book_id = $1 FOR NO KEY UPDATE', [book.bookId]);
    assertError(await patch(book.bookId, token, { title: 'Blocked' }), 503, 'SERVICE_UNAVAILABLE');
  } finally {
    await blocker.end();
  }
  assert.deepEqual(await prisma.book.findMany(), [book]);
  assert.equal(await prisma.auditLog.count(), 0);
});

test('an audit constraint failure returns sanitized 500 and rolls back both create and update', async () => {
  const { token } = await actor();
  const book = await prisma.book.create({ data: metadata });
  await prisma.$executeRaw`ALTER TABLE audit_logs ADD CONSTRAINT admin_book_fixture_reject CHECK (entity_type <> 'book')`;
  try {
    for (const result of [await post(token, metadata), await patch(book.bookId, token, { title: 'Rollback' })]) {
      assertError(result, 500, 'INTERNAL_ERROR');
      assert.equal(result.body.error.message, 'An unexpected error occurred.');
    }
    assert.deepEqual(await prisma.book.findMany(), [book]);
    assert.equal(await prisma.auditLog.count(), 0);
  } finally {
    await prisma.$executeRaw`ALTER TABLE audit_logs DROP CONSTRAINT admin_book_fixture_reject`;
  }
});

test('concurrent partial PATCH requests preserve both fields and create chained audit snapshots', async () => {
  const first = await actor();
  const second = await actor('second-book-fixture@example.invalid');
  const book = await prisma.book.create({ data: metadata });
  const blocker = await connectClient(testUrlString);
  let pending = [];
  try {
    await blocker.query('BEGIN');
    await blocker.query('SELECT book_id FROM books WHERE book_id = $1 FOR NO KEY UPDATE', [book.bookId]);
    pending = [patch(book.bookId, first.token, { title: 'Concurrent title' }),
      patch(book.bookId, second.token, { author: 'Concurrent author' })];
    let waiters = 0;
    for (let attempt = 0; attempt < 75 && waiters !== 2; attempt += 1) {
      const { rows } = await guard.query(`
        SELECT count(*)::int AS count FROM pg_stat_activity
        WHERE datname = current_database() AND wait_event_type = 'Lock'
          AND query LIKE '%SELECT book_id FROM books WHERE book_id = %FOR NO KEY UPDATE%'
      `);
      waiters = rows[0].count;
      if (waiters !== 2) await delay(10);
    }
    assert.equal(waiters, 2);
    await blocker.query('COMMIT');
  } finally {
    await blocker.end();
    await Promise.allSettled(pending);
  }
  const responses = await Promise.all(pending);
  assert.deepEqual(responses.map(({ status }) => status), [200, 200]);
  const both = { ...book, title: 'Concurrent title', author: 'Concurrent author' };
  const rows = await auditRows(book.bookId);
  assert.equal(rows.length, 2);
  const initial = rows.find((row) => row.previousData.title === book.title && row.previousData.author === book.author);
  assert.ok(initial);
  const initialIndex = initial.adminId === first.adminId ? 0 : 1;
  assert.deepEqual(initial, audit([first, second][initialIndex].adminId, 'book.update', book, responses[initialIndex].body));
  assert.deepEqual(rows.find((row) => row !== initial), audit(
    [second, first][initialIndex].adminId, 'book.update', initial.newData, both,
  ));
  assert.deepEqual(responses[1 - initialIndex].body, both);
  assert.deepEqual(await prisma.book.findUnique({ where: { bookId: book.bookId } }), both);
});
