import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { request as httpRequest } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { after, afterEach, before, test } from 'node:test';
import express from 'express';
import { createAdminToken, digestAdminToken } from '../../src/services/admin-token.js';
import { assertEventHandshake, openEventStream, readPendingEvent } from './event-stream.js';
import { connectClient, countApplicationRows, snapshotApplicationRows, testUrlString, verifyTestDatabase } from './test-database.js';

const guard = await verifyTestDatabase();
process.env.DATABASE_URL = testUrlString;
const hardwareToken = randomBytes(32).toString('hex');
const controllerConfig = (deviceIds) => JSON.stringify([{
  tokenDigest: createHash('sha256').update(hardwareToken).digest('hex'), deviceIds,
}]);
process.env.SMART_BOOKSHELF_DEVICE_CONTROLLERS = controllerConfig([randomUUID()]);
const { app } = await import('../../src/app.js');
const { createDeviceRouter } = await import('../../src/routes/device.routes.js');
const { errorHandler } = await import('../../src/middleware/error-handler.js');
const { captureReadingNumbers } = await import('../../src/services/weight-reading.service.js');
const { prisma, disconnectDatabase } = await import('../../src/config/database.js');
const { publishBorrowingPending } = await import('../../src/services/event-stream.service.js');
const collection = '/api/v1/admin/devices';
const fixtureId = (n) => `abcdef00-0000-4000-8000-${String(n).padStart(12, '0')}`;
let http;
let origin;

before(async () => {
  http = app.listen(0, '127.0.0.1');
  await once(http, 'listening');
  origin = `http://127.0.0.1:${http.address().port}`;
});

afterEach(async () => {
  await prisma.$transaction([
    prisma.auditLog.deleteMany(), prisma.registrationSession.deleteMany(), prisma.deviceCommand.deleteMany(),
    prisma.borrowing.deleteMany(), prisma.weightEventCopy.deleteMany(), prisma.weightEvent.deleteMany(),
    prisma.section.updateMany({ data: {
      baselineReadingId: null, baselineWeightGrams: null, baselineVerifiedAt: null, requiresReconciliation: true,
    } }),
    prisma.weightReading.deleteMany(), prisma.bookCopy.deleteMany(), prisma.device.deleteMany(),
    prisma.section.deleteMany(), prisma.shelf.deleteMany(), prisma.bookcase.deleteMany(), prisma.book.deleteMany(),
    prisma.adminSession.deleteMany(), prisma.admin.deleteMany(),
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

async function actor(status = 'active') {
  const { adminId } = await prisma.admin.create({
    data: { email: `${randomUUID()}@example.invalid`, passwordHash: 'Synthetic unused fixture' }, select: { adminId: true },
  });
  const token = createAdminToken();
  const [{ now }] = await prisma.$queryRaw`SELECT date_trunc('milliseconds', clock_timestamp()) AS now`;
  await prisma.adminSession.create({ data: {
    adminId, tokenHash: digestAdminToken(token), issuedAt: new Date(now.getTime() - 3_600_001),
    expiresAt: new Date(now.getTime() + (status === 'expired' ? -1 : 60_000)),
    revokedAt: status === 'revoked' ? now : null,
  } });
  return { adminId, token };
}

async function request(path, { method = 'GET', token, data, raw, headers = {}, base = origin } = {}) {
  const response = await fetch(base + path, { method, signal: AbortSignal.timeout(10_000), headers: {
    ...(data !== undefined || raw !== undefined ? { 'Content-Type': 'application/json' } : {}),
    ...(token ? { Authorization: `Bearer ${token}` } : {}), ...headers,
  }, body: raw ?? (data === undefined ? undefined : JSON.stringify(data)) });
  const text = await response.text();
  return { status: response.status, headers: response.headers, body: text ? JSON.parse(text) : null };
}

const list = (token, query = '') => request(collection + query, { token });
const post = (token, data, options) => request(collection, { method: 'POST', token, data, ...options });
const sensor = (sectionId, extra) => ({ sectionId, type: 'weight_sensor', hardwareAddress: 'controller-fixture', sensorId: 'scale-a', ...extra });
const led = (sectionId, extra) => ({ sectionId, type: 'led', hardwareAddress: 'controller-fixture', ...extra });

async function fixture(complete = true) {
  const { bookcaseId } = await prisma.bookcase.create({ data: { name: 'Device fixture' } });
  const { shelfId, sections } = await prisma.shelf.create({ data: {
    bookcaseId, shelfNumber: 1, sections: { create: complete
      ? [{ position: 1, side: 'left' }, { position: 2, side: 'right' }] : [{ position: 1, side: 'left' }] },
  }, include: { sections: { orderBy: { position: 'asc' } } } });
  return { shelfId, sectionId: sections[0].sectionId, otherSectionId: sections[1]?.sectionId };
}

function assertError(result, status, code) {
  assert.equal(result.status, status);
  assert.equal(result.headers.get('cache-control'), 'no-store');
  assert.equal(result.body.error.code, code);
  assert.deepEqual(Object.keys(result.body.error).sort(), ['code', 'message', 'requestId']);
  assert.match(result.body.error.requestId, /^[0-9a-f-]{36}$/);
  if (status === 401) assert.equal(result.headers.get('www-authenticate'), 'Bearer');
}

function assertCreated(result, data) {
  assert.equal(result.status, 201);
  assert.equal(result.headers.get('cache-control'), 'no-store');
  assert.match(result.body.deviceId, /^[0-9a-f-]{36}$/);
  assert.deepEqual(result.body, { deviceId: result.body.deviceId, ...data, sensorId: data.sensorId ?? null,
    status: 'offline', effectiveStatus: 'offline', lastSeenAt: null, retiredAt: null });
  return result.body;
}

async function waitForAdvisory(expected) {
  let count;
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const result = await guard.query(`
      SELECT count(*)::int AS count FROM pg_stat_activity
      WHERE datname=current_database() AND wait_event_type='Lock' AND query LIKE '%pg_advisory_xact_lock(170024, 5)%'
    `);
    count = result.rows[0].count;
    if (count === expected) return;
    await delay(10);
  }
  assert.equal(count, expected);
}

async function runBehindAdvisory(first, second) {
  const client = await connectClient(testUrlString);
  const pending = [];
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(170024, 5)');
    pending.push(first());
    await waitForAdvisory(1);
    pending.push(second());
    await waitForAdvisory(2);
    await client.query('COMMIT');
  } finally {
    await client.end();
    await Promise.allSettled(pending);
  }
  return Promise.all(pending);
}

test('lists exact device fields, consistent freshness, normalized filtered pages and historical retired devices without writes', async (t) => {
  const { token } = await actor();
  const { sectionId, otherSectionId } = await fixture();
  await fixture();
  const now = new Date();
  const at = (age) => new Date(now.getTime() - age);
  const fixtures = [
    { ...sensor(sectionId), deviceId: fixtureId(1), status: 'error', lastSeenAt: at(30_000) },
    { ...led(sectionId), deviceId: fixtureId(2), status: 'online', lastSeenAt: at(30_001) },
    { ...sensor(sectionId), deviceId: fixtureId(3), status: 'online', lastSeenAt: at(100), retiredAt: now },
    { ...sensor(sectionId), deviceId: fixtureId(4), status: 'online', lastSeenAt: null, retiredAt: now },
    { ...sensor(otherSectionId), deviceId: fixtureId(5), status: 'online', lastSeenAt: null },
    { ...led(otherSectionId), deviceId: fixtureId(6), status: 'online', lastSeenAt: at(10) },
  ];
  await prisma.device.createMany({ data: fixtures });
  t.mock.timers.enable({ apis: ['Date'], now });
  const before = await snapshotApplicationRows(guard);
  const all = await list(token, '?lifecycle=all');
  assert.equal(all.status, 200);
  assert.equal(all.headers.get('cache-control'), 'no-store');
  assert.deepEqual(all.body, { items: fixtures.map((device, index) => ({
    ...device, sensorId: device.sensorId ?? null, lastSeenAt: device.lastSeenAt?.toISOString() ?? null,
    retiredAt: device.retiredAt?.toISOString() ?? null,
    effectiveStatus: ['error', 'offline', 'offline', 'offline', 'offline', 'online'][index],
  })), nextCursor: null });
  assert.deepEqual((await list(token)).body.items.map(({ deviceId }) => deviceId), [1, 2, 5, 6].map(fixtureId));
  const defaultPage = await list(token, '?limit=1');
  const nextDefaultPage = await list(token, `?lifecycle=active&limit=2&cursor=${defaultPage.body.nextCursor}`);
  assert.deepEqual(nextDefaultPage.body.items.map(({ deviceId }) => deviceId), [2, 5].map(fixtureId));
  const filter = `?sectionId=${sectionId}&type=weight_sensor&lifecycle=retired`;
  const first = await list(token, filter + '&limit=1');
  assert.equal(first.status, 200);
  assert.equal(first.body.items[0].deviceId, fixtureId(3));
  assert.equal(typeof first.body.nextCursor, 'string');
  const second = await list(token, filter.replace(sectionId, sectionId.toUpperCase()) + '&limit=2&cursor=' + first.body.nextCursor);
  assert.deepEqual(second.body, { items: [all.body.items[3]], nextCursor: null });
  for (const query of ['?limit=0', '?limit=101', '?x=1', '?type=led&type=led', '?lifecycle=', '?cursor=invalid',
    '?sectionId=bad', filter.replace('retired', 'all') + '&cursor=' + first.body.nextCursor]) {
    assertError(await list(token, query), 400, 'VALIDATION_ERROR');
  }
  const publicCursor = (await request('/api/v1/bookcases?limit=1')).body.nextCursor;
  assert.equal(typeof publicCursor, 'string');
  assertError(await list(token, '?cursor=' + publicCursor), 400, 'VALIDATION_ERROR');
  assert.deepEqual((await list(token, `?sectionId=${randomUUID()}`)).body, { items: [], nextCursor: null });
  assert.deepEqual(await snapshotApplicationRows(guard), before);
});

test('separates credentials and validates bodies, hardware addresses, sensor IDs and shelf eligibility', async () => {
  const { token } = await actor();
  const expired = await actor('expired');
  const revoked = await actor('revoked');
  const { sectionId } = await fixture();
  const incomplete = await fixture(false);
  for (const denied of [null, expired.token, revoked.token, hardwareToken]) {
    assertError(await list(denied), 401, 'ADMIN_AUTH_REQUIRED');
    assertError(await post(denied, undefined, { raw: 'x'.repeat(8193) }), 401, 'ADMIN_AUTH_REQUIRED');
  }
  const withGetBody = await new Promise((resolve, reject) => {
    const req = httpRequest(origin + collection, { method: 'GET', headers: { Authorization: `Bearer ${token}`, 'Content-Length': 2 } }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { text += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, headers: new Headers(res.headers), body: JSON.parse(text) }));
    });
    req.on('error', reject);
    req.setTimeout(5000, () => req.destroy(new Error('GET body validation timed out.')));
    req.end('{}');
  });
  assertError(withGetBody, 400, 'VALIDATION_ERROR');
  for (const data of [{}, [], sensor('invalid'), sensor(sectionId, { type: 'sensor' }), sensor(sectionId, { sensorId: null }),
    sensor(sectionId, { sensorId: ' scale' }), sensor(sectionId, { sensorId: 'x y' }), sensor(sectionId, { sensorId: 'q'.repeat(129) }),
    led(sectionId, { sensorId: 'forbidden' }), led(sectionId, { hardwareAddress: ' ' }),
    led(sectionId, { hardwareAddress: '📚'.repeat(129) }), led(sectionId, { hardwareAddress: '\ud800' }),
    led(sectionId, { hardwareAddress: 'x\u202ey' }), led(sectionId, { hardwareAddress: 'x\ty' }),
    ...['deviceId', 'status', 'effectiveStatus', 'retiredAt', 'lastSeenAt', 'adminId', 'token', 'reason']
      .map((key) => ({ ...led(sectionId), [key]: 'unsupported' })),
  ]) assertError(await post(token, data), 400, 'VALIDATION_ERROR');
  assertError(await post(token, undefined, { raw: '{"sectionId":' }), 400, 'VALIDATION_ERROR');
  assertError(await post(token, led(sectionId), { headers: { 'Content-Encoding': 'gzip' } }), 400, 'VALIDATION_ERROR');
  assertError(await post(token, undefined, { raw: JSON.stringify(led(sectionId)).padEnd(8193) }), 413, 'PAYLOAD_TOO_LARGE');
  assertError(await request(collection + '?x=1', { method: 'POST', token, data: led(sectionId) }), 400, 'VALIDATION_ERROR');
  assertError(await post(token, led(randomUUID())), 404, 'SECTION_NOT_FOUND');
  assertError(await post(token, led(incomplete.sectionId)), 409, 'SHELF_STRUCTURE_INVALID');
  const boundary = led(sectionId, { hardwareAddress: '📚'.repeat(128) });
  const json = JSON.stringify(boundary);
  assertCreated(await post(token, undefined, { raw: json + ' '.repeat(8192 - Buffer.byteLength(json, 'utf8')) }), boundary);
  assert.equal(await prisma.device.count(), 1);
});

async function retiredSensor(sectionId) {
  const now = new Date(Date.now() - 20_000);
  const { deviceId } = await prisma.device.create({ data: { ...sensor(sectionId), retiredAt: now } });
  const reading = { deviceId, sectionId, sensorId: 'scale-a', stable: true, measuredAt: now, receivedAt: now };
  const { readingId } = await prisma.weightReading.create({ data: {
    ...reading, weightGrams: 650, sequence: 40n, deviceMessageId: 'old-baseline', processingStatus: 'processed',
  } });
  await prisma.weightReading.create({ data: {
    ...reading, weightGrams: 300, sequence: 41n, deviceMessageId: 'old-queued', processingStatus: 'queued',
  } });
  await prisma.section.update({ where: { sectionId }, data: {
    requiresReconciliation: false, baselineReadingId: readingId, baselineWeightGrams: 650, baselineVerifiedAt: now,
    currentWeightGrams: 300, weightMeasuredAt: now,
  } });
  return { readingId, deviceId, now };
}

test('registers both types, reuses a retired slot, and only the sensor holds reconciliation with atomic audit evidence', async () => {
  const { adminId, token } = await actor();
  const { sectionId, otherSectionId, shelfId } = await fixture();
  const old = await retiredSensor(sectionId);
  const { bookId } = await prisma.book.create({ data: { title: 'Device inventory fixture', author: 'Fixture author' } });
  const { copyId } = await prisma.bookCopy.create({ data: {
    sectionId, bookId, registeredWeight: 350, status: 'borrowed',
  } });
  const { weightEventId } = await prisma.weightEvent.create({ data: {
    sectionId, readingId: old.readingId, direction: 'removal', resolutionStatus: 'resolved',
    previousWeightGrams: 1000, currentWeightGrams: 650, deltaWeightGrams: -350,
    detectedAt: old.now, resolvedAt: old.now, candidateCombinations: [],
  } });
  await prisma.borrowing.create({ data: {
    copyId, removalEventId: weightEventId, removedAt: old.now, lifecycleStatus: 'borrowed',
    confirmedAt: old.now, borrowerName: 'Fixture Reader',
  } });
  const before = await snapshotApplicationRows(guard);
  const stream = await openEventStream(origin);
  try {
    await assertEventHandshake(stream);
    const light = assertCreated(await post(token, led(sectionId, { sensorId: null })), led(sectionId));
    assert.deepEqual((await snapshotApplicationRows(guard)).sections, before.sections);
    const scale = assertCreated(await post(token, sensor(sectionId, { hardwareAddress: ' controller-fixture ' })), sensor(sectionId));
    const second = assertCreated(await post(token, sensor(otherSectionId)), sensor(otherSectionId));
    const after = await snapshotApplicationRows(guard);
    for (const table of Object.keys(before)) {
      if (!['sections', 'devices', 'audit_logs'].includes(table)) assert.deepEqual(after[table], before[table], table);
    }
    const current = await prisma.section.findUniqueOrThrow({ where: { sectionId } });
    const previous = before.sections.map((entry) => JSON.parse(entry)).find((row) => row.section_id === sectionId);
    const updated = after.sections.map((entry) => JSON.parse(entry)).find((row) => row.section_id === sectionId);
    assert.deepEqual(updated, { ...previous, requires_reconciliation: true });
    assert.equal(current.baselineReadingId, old.readingId);
    const audits = await prisma.auditLog.findMany();
    assert.equal(audits.length, 4);
    for (const { effectiveStatus: _derived, ...device } of [light, scale, second]) {
      const entry = audits.find((record) => record.entityId === device.deviceId);
      assert.deepEqual(entry, { auditId: entry.auditId, adminId, action: 'device.create', entityType: 'device',
        entityId: device.deviceId, previousData: null, newData: device, reason: null, createdAt: entry.createdAt });
    }
    const hold = audits.find((record) => record.action === 'section.update');
    assert.equal(hold.adminId, adminId);
    assert.equal(hold.reason, 'weight_sensor_registered');
    assert.deepEqual(hold.previousData, { sectionId, shelfId, position: 1, side: 'left', requiresReconciliation: false });
    assert.deepEqual(hold.newData, { ...hold.previousData, requiresReconciliation: true });
    const [{ sqlNulls }] = await prisma.$queryRaw`SELECT count(*)::int AS "sqlNulls" FROM audit_logs WHERE action='device.create' AND previous_data IS NULL`;
    assert.equal(sqlNulls, 3);
    const visible = await request(`/api/v1/sections/${sectionId}`);
    assert.equal(visible.status, 200);
    assert.equal(visible.body.devices.weightSensor.effectiveStatus, 'offline');
    assert.equal(visible.body.devices.led.effectiveStatus, 'offline');
    assert.equal((await request(`/api/v1/copies/${copyId}`)).status, 200);
    const marker = { borrowingId: randomUUID(), copyId: randomUUID(), weightEventId: randomUUID() };
    publishBorrowingPending(marker);
    assert.deepEqual(await readPendingEvent(stream), marker);
  } finally {
    stream.close();
  }
});

test('active physical registration blocks both types, and either audit failure rolls back the sensor', async () => {
  const { adminId, token } = await actor();
  const { sectionId, otherSectionId } = await fixture();
  await retiredSensor(sectionId);
  const { bookId } = await prisma.book.create({ data: { title: 'Registration fixture', author: 'Fixture author' } });
  await prisma.registrationSession.create({ data: { adminId, sectionId: otherSectionId, bookId } });
  assertError(await post(token, sensor(otherSectionId)), 409, 'SECTION_REGISTRATION_ACTIVE');
  assertError(await post(token, led(otherSectionId)), 409, 'SECTION_REGISTRATION_ACTIVE');
  const before = await snapshotApplicationRows(guard);
  await prisma.$executeRaw`ALTER TABLE audit_logs ADD CONSTRAINT device_fixture_reject_device CHECK (action <> 'device.create')`;
  try {
    assertError(await post(token, sensor(sectionId)), 500, 'INTERNAL_ERROR');
  } finally {
    await prisma.$executeRaw`ALTER TABLE audit_logs DROP CONSTRAINT device_fixture_reject_device`;
  }
  await prisma.$executeRaw`ALTER TABLE audit_logs ADD CONSTRAINT device_fixture_reject_section CHECK (action <> 'section.update')`;
  try {
    assertError(await post(token, sensor(sectionId)), 500, 'INTERNAL_ERROR');
  } finally {
    await prisma.$executeRaw`ALTER TABLE audit_logs DROP CONSTRAINT device_fixture_reject_section`;
  }
  assert.deepEqual(await snapshotApplicationRows(guard), before);
});

test('competing registrations serialize and the named index alone maps to assignment conflict', async () => {
  const first = await actor();
  const second = await actor();
  const { sectionId } = await fixture();
  const results = await runBehindAdvisory(
    () => post(first.token, led(sectionId)), () => post(second.token, led(sectionId)),
  );
  assertCreated(results.find(({ status }) => status === 201), led(sectionId));
  assertError(results.find(({ status }) => status !== 201), 409, 'DEVICE_ASSIGNMENT_CONFLICT');
  assert.equal(await prisma.device.count(), 1);
  assert.equal(await prisma.auditLog.count(), 1);
  await prisma.$executeRaw`CREATE UNIQUE INDEX device_fixture_address_idx ON devices (hardware_address)`;
  try {
    assertError(await post(second.token, sensor(sectionId)), 500, 'INTERNAL_ERROR');
  } finally {
    await prisma.$executeRaw`DROP INDEX device_fixture_address_idx`;
  }
  assert.equal(await prisma.device.count(), 1);
});

test('shelf deletion ahead of registration returns missing, and advisory contention returns sanitized 503', async () => {
  const first = await actor();
  const second = await actor();
  const { sectionId, shelfId } = await fixture();
  const [deleted, registration] = await runBehindAdvisory(
    () => request(`/api/v1/shelves/${shelfId}`, { method: 'DELETE', token: first.token }),
    () => post(second.token, sensor(sectionId)),
  );
  assert.equal(deleted.status, 204);
  assertError(registration, 404, 'SECTION_NOT_FOUND');
  const next = await fixture();
  const client = await connectClient(testUrlString);
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(170024, 5)');
    assertError(await post(second.token, sensor(next.sectionId)), 503, 'SERVICE_UNAVAILABLE');
  } finally {
    await client.end();
  }
  assert.equal(await prisma.device.count(), 0);
  assert.equal(await prisma.auditLog.count({ where: { adminId: second.adminId } }), 0);
  const [registered, blockedDeletion] = await runBehindAdvisory(
    () => post(second.token, led(next.sectionId)),
    () => request(`/api/v1/shelves/${next.shelfId}`, { method: 'DELETE', token: first.token }),
  );
  assertCreated(registered, led(next.sectionId));
  assertError(blockedDeletion, 409, 'SHELF_NOT_EMPTY');
});

test('a registered logical device needs separate operator scope before existing heartbeat and ingestion accept it', async () => {
  const { token } = await actor();
  const { sectionId } = await fixture();
  const { deviceId } = assertCreated(await post(token, sensor(sectionId)), sensor(sectionId));
  const heartbeat = `/api/v1/devices/${deviceId}/heartbeat`;
  const report = () => ({ deviceId, status: 'online', reportedAt: new Date().toISOString() });
  assert.equal((await request(heartbeat, { method: 'POST', token: hardwareToken, data: report() })).body.error.code, 'DEVICE_FORBIDDEN');
  assert.equal((await request(heartbeat, { method: 'POST', token, data: report() })).body.error.code, 'DEVICE_UNAUTHENTICATED');
  const hardwareApp = express();
  hardwareApp.use(express.json({ reviver: captureReadingNumbers }));
  hardwareApp.use('/api/v1/devices', createDeviceRouter(controllerConfig([deviceId])));
  hardwareApp.use(errorHandler);
  const listener = hardwareApp.listen(0, '127.0.0.1');
  try {
    await once(listener, 'listening');
    const base = `http://127.0.0.1:${listener.address().port}`;
    const contact = await request(heartbeat, { method: 'POST', token: hardwareToken, data: report(), base });
    assert.equal(contact.status, 200);
    const receipt = await request(`/api/v1/devices/${deviceId}/readings`, { method: 'POST', token: hardwareToken, base, data: {
      readingId: 'provisioned-fixture-1', sectionId, deviceId, sensorId: 'scale-a', weightGrams: 350,
      stable: true, sequence: 1, measuredAt: new Date().toISOString(),
    } });
    assert.equal(receipt.status, 201);
    assert.equal(receipt.body.processingStatus, 'queued');
  } finally {
    await new Promise((resolve) => listener.close(resolve));
  }
  const page = await list(token);
  assert.equal(page.body.items[0].status, 'online');
  assert.equal(page.body.items[0].effectiveStatus, 'online');
  const section = await prisma.section.findUniqueOrThrow({ where: { sectionId } });
  assert.equal(section.requiresReconciliation, true);
  assert.equal(section.baselineReadingId, null);
});
