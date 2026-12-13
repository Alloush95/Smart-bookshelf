import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { request as httpRequest } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { after, afterEach, before, test } from 'node:test';
import express from 'express';
import { createAdminToken, digestAdminToken } from '../../src/services/admin-token.js';
import { assertEventHandshake, openEventStream, readPendingEvent, readReturnedFrame } from './event-stream.js';
import { connectClient, countApplicationRows, snapshotApplicationRows, testUrlString, verifyTestDatabase } from './test-database.js';

const guard = await verifyTestDatabase();
process.env.DATABASE_URL = testUrlString;
const hardwareToken = randomBytes(32).toString('hex');
const controllerConfig = (deviceIds) => JSON.stringify([{
  tokenDigest: createHash('sha256').update(hardwareToken).digest('hex'), deviceIds,
}]);
const provisionedFixtureId = randomUUID();
process.env.SMART_BOOKSHELF_DEVICE_CONTROLLERS = controllerConfig([provisionedFixtureId]);
const { app } = await import('../../src/app.js');
const { createDeviceRouter } = await import('../../src/routes/device.routes.js');
const { createAdminAuthRouter } = await import('../../src/routes/admin-auth.routes.js');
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
const patch = (token, id, data, options) => request(`${collection}/${id}`, { method: 'PATCH', token, data, ...options });
const retire = (token, id, options) => request(`${collection}/${id}`, { method: 'DELETE', token, ...options });
const sensor = (sectionId, extra) => ({ sectionId, type: 'weight_sensor', hardwareAddress: 'controller-fixture', sensorId: 'scale-a', ...extra });
const led = (sectionId, extra) => ({ sectionId, type: 'led', hardwareAddress: 'controller-fixture', ...extra });

async function fixture(complete = true) {
  const { bookcaseId } = await prisma.bookcase.create({ data: { name: 'Device fixture' } });
  const { shelfId, sections } = await prisma.shelf.create({ data: {
    bookcaseId, shelfNumber: 1, sections: { create: complete
      ? [{ position: 1, side: 'left', maxWeightGrams: 20_000 }, { position: 2, side: 'right', maxWeightGrams: 20_000 }]
      : [{ position: 1, side: 'left', maxWeightGrams: 20_000 }] },
  }, include: { sections: { orderBy: { position: 'asc' } } } });
  return { shelfId, sectionId: sections[0].sectionId, otherSectionId: sections[1]?.sectionId };
}

function assertError(result, status, code, details) {
  assert.equal(result.status, status);
  assert.equal(result.headers.get('cache-control'), 'no-store');
  assert.equal(result.body.error.code, code);
  assert.deepEqual(Object.keys(result.body.error).sort(),
    details ? ['code', 'details', 'message', 'requestId'] : ['code', 'message', 'requestId']);
  if (details) assert.deepEqual(result.body.error.details, details);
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

async function waitForLock(pattern, expected) {
  let count;
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const result = await guard.query(`
      SELECT count(*)::int AS count FROM pg_stat_activity
      WHERE datname=current_database() AND wait_event_type='Lock' AND query LIKE $1
    `, [pattern]);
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
    await waitForLock('%pg_advisory_xact_lock(170024, 5)%', 1);
    pending.push(second());
    await waitForLock('%pg_advisory_xact_lock(170024, 5)%', 2);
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

test('sensor reassignment reconciles both sections and audits only actual persisted changes', async () => {
  const { adminId, token } = await actor();
  const source = await fixture();
  const target = await fixture();
  await retiredSensor(source.sectionId);
  await retiredSensor(target.sectionId);
  const device = await prisma.device.create({ data: sensor(source.sectionId) });
  const input = { sectionId: target.sectionId, sensorId: 'scale-b' };
  const before = await snapshotApplicationRows(guard);
  const result = await patch(token, device.deviceId, input);
  const expected = { ...device, ...input };
  assert.equal(result.status, 200);
  assert.equal(result.headers.get('cache-control'), 'no-store');
  assert.deepEqual(result.body, { ...expected, effectiveStatus: 'offline' });
  assert.deepEqual((await patch(token, device.deviceId, input)).body, result.body);
  const audits = await prisma.auditLog.findMany();
  assert.equal(audits.length, 3);
  const changed = audits.find((entry) => entry.action === 'device.update');
  assert.equal(changed.adminId, adminId);
  assert.equal(changed.entityId, device.deviceId);
  assert.deepEqual(changed.previousData, device);
  assert.deepEqual(changed.newData, expected);
  const transitions = audits.filter((entry) => entry.action === 'section.update');
  assert.deepEqual(transitions.map(({ entityId }) => entityId).sort(), [source.sectionId, target.sectionId].sort());
  for (const audit of transitions) {
    assert.equal(audit.adminId, adminId);
    assert.equal(audit.reason, 'weight_sensor_corrected');
    assert.equal(audit.previousData.requiresReconciliation, false);
    assert.deepEqual(audit.newData, { ...audit.previousData, requiresReconciliation: true });
  }
  const after = await snapshotApplicationRows(guard);
  for (const table of Object.keys(before)) {
    if (!['sections', 'devices', 'audit_logs'].includes(table)) assert.deepEqual(after[table], before[table], table);
  }
  assert.deepEqual(after.sections.map((entry) => JSON.parse(entry)), before.sections.map((entry) => {
    const row = JSON.parse(entry);
    return [source.sectionId, target.sectionId].includes(row.section_id) ? { ...row, requires_reconciliation: true } : row;
  }));
  const address = await patch(token, device.deviceId, { hardwareAddress: '  corrected-controller  ' });
  assert.equal(address.status, 200);
  assert.deepEqual(address.body, { ...result.body, hardwareAddress: 'corrected-controller' });
  assert.equal(await prisma.auditLog.count({ where: { entityType: 'section' } }), 2);
});

test('LED moves preserve weight state and retain audit evidence on the original shelf after the device moves away', async () => {
  const { token } = await actor();
  const source = await fixture();
  const target = await fixture();
  await retiredSensor(target.sectionId);
  const device = await prisma.device.create({ data: led(source.sectionId) });
  const before = await snapshotApplicationRows(guard);
  const stream = await openEventStream(origin);
  try {
    await assertEventHandshake(stream);
    const deletedPath = `/api/v1/shelves/${source.shelfId}`;
    const [result, blocked] = await runBehindAdvisory(
      () => patch(token, device.deviceId, { sectionId: target.sectionId, sensorId: null }),
      async () => request(deletedPath, { method: 'DELETE', token: (await actor()).token }),
    );
    assert.equal(result.status, 200);
    assert.deepEqual(result.body, { ...device, sectionId: target.sectionId, effectiveStatus: 'offline' });
    assertError(blocked, 409, 'SHELF_NOT_PRISTINE');
    assert.equal(await prisma.device.count({ where: { sectionId: source.sectionId } }), 0);
    const after = await snapshotApplicationRows(guard);
    assert.deepEqual(after.sections, before.sections);
    assert.deepEqual(after.weight_readings, before.weight_readings);
    assert.equal(await prisma.auditLog.count({ where: { action: 'section.update' } }), 0);
    const marker = { borrowingId: randomUUID(), copyId: randomUUID(), weightEventId: randomUUID() };
    publishBorrowingPending(marker);
    assert.deepEqual(await readPendingEvent(stream), marker);
  } finally {
    stream.close();
  }
});

test('PATCH enforces authentication, allowed fields, device type and retirement before any no-op', async () => {
  const { token } = await actor();
  const expired = await actor('expired');
  const revoked = await actor('revoked');
  const { sectionId } = await fixture();
  const device = await prisma.device.create({ data: sensor(sectionId) });
  const retired = await prisma.device.create({ data: { ...sensor(sectionId), retiredAt: new Date() } });
  const light = await prisma.device.create({ data: led(sectionId) });
  for (const denied of [null, expired.token, revoked.token, hardwareToken]) {
    assertError(await patch(denied, device.deviceId, undefined, { raw: 'x'.repeat(8193) }), 401, 'ADMIN_AUTH_REQUIRED');
  }
  for (const data of [{}, [], { sectionId: 'invalid' }, { sensorId: null }, { sensorId: false }, { sensorId: ' wrong' },
    { hardwareAddress: 'x\u202ey' }, { hardwareAddress: '📚'.repeat(129) },
    ...['deviceId', 'type', 'status', 'effectiveStatus', 'retiredAt', 'lastSeenAt', 'adminId', 'token', 'reason', 'weightGrams']
      .map((field) => ({ [field]: 'unsupported' })),
  ]) assertError(await patch(token, device.deviceId, data), 400, 'VALIDATION_ERROR');
  assertError(await patch(token, light.deviceId, { sensorId: 'scale-a' }), 400, 'VALIDATION_ERROR');
  assertError(await patch(token, '%ZZ', { hardwareAddress: 'fixture' }), 400, 'VALIDATION_ERROR');
  assertError(await patch(token, device.deviceId + '?x=1', { hardwareAddress: 'fixture' }), 400, 'VALIDATION_ERROR');
  assertError(await patch(token, device.deviceId, undefined, { raw: '{"sensorId":' }), 400, 'VALIDATION_ERROR');
  assertError(await patch(token, device.deviceId, undefined, { raw: 'x'.repeat(8193) }), 413, 'PAYLOAD_TOO_LARGE');
  assertError(await patch(token, randomUUID(), { hardwareAddress: 'fixture' }), 404, 'DEVICE_NOT_FOUND');
  assertError(await patch(token, retired.deviceId, { hardwareAddress: retired.hardwareAddress }), 409, 'DEVICE_RETIRED');
  assert.equal(await prisma.auditLog.count(), 0);
});

test('recorded contact, any reading or command, and commissioning audit evidence block effective corrections', async () => {
  const { adminId, token } = await actor();
  const now = new Date();
  for (const evidence of ['status', 'contact', 'ignored', 'review_required', 'command', 'audit']) {
    const { sectionId } = await fixture();
    const data = evidence === 'command' ? led(sectionId) : sensor(sectionId);
    const device = await prisma.device.create({ data: { ...data,
      ...(evidence === 'status' && { status: 'error' }),
      ...(evidence === 'contact' && { lastSeenAt: now }),
    } });
    const { deviceId } = device;
    if (['ignored', 'review_required'].includes(evidence)) {
      await prisma.weightReading.create({ data: {
        deviceId, sectionId, sensorId: 'scale-a', sequence: 1n, deviceMessageId: 'use-fixture',
        weightGrams: 0, stable: evidence !== 'ignored', measuredAt: now, receivedAt: now, processingStatus: evidence,
      } });
    }
    if (evidence === 'command') {
      await prisma.deviceCommand.create({ data: {
        deviceId, sectionId, type: 'set_led', payload: { state: 'on', durationMs: 10000 }, status: 'expired',
        issuedAt: now, expiresAt: new Date(now.getTime() + 30000), expiredAt: new Date(now.getTime() + 30000),
      } });
    }
    if (evidence === 'audit') await prisma.auditLog.create({ data: {
      adminId, action: 'device.update', entityType: 'device', entityId: deviceId, previousData: { lastSeenAt: now.toISOString() },
    } });
    const noOp = await patch(token, deviceId, { hardwareAddress: device.hardwareAddress });
    assert.equal(noOp.status, 200);
    const before = await snapshotApplicationRows(guard);
    assertError(await patch(token, deviceId, { hardwareAddress: 'changed-address' }), 409, 'DEVICE_NOT_PRISTINE');
    assert.deepEqual(await snapshotApplicationRows(guard), before);
  }
});

test('PATCH uses immutable authenticator membership and fails closed under unavailable provisioning', async () => {
  const { token } = await actor();
  const { sectionId } = await fixture();
  const provisioned = await prisma.device.create({ data: { ...sensor(sectionId), deviceId: provisionedFixtureId } });
  const unused = await prisma.device.create({ data: led(sectionId) });
  const startup = process.env.SMART_BOOKSHELF_DEVICE_CONTROLLERS;
  try {
    process.env.SMART_BOOKSHELF_DEVICE_CONTROLLERS = controllerConfig([unused.deviceId]);
    assertError(await patch(token, provisioned.deviceId, { hardwareAddress: 'new-address' }), 409, 'DEVICE_PROVISIONED');
    assert.equal((await patch(token, provisioned.deviceId, { hardwareAddress: provisioned.hardwareAddress })).status, 200);
    assert.equal((await patch(token, unused.deviceId, { hardwareAddress: 'new-address' })).status, 200);
  } finally {
    process.env.SMART_BOOKSHELF_DEVICE_CONTROLLERS = startup;
  }
  const testApp = express();
  const hardware = createDeviceRouter('invalid startup configuration');
  testApp.use('/api/v1/admin', createAdminAuthRouter(hardware.isDeviceProvisioned));
  testApp.use('/api/v1/devices', hardware);
  testApp.use(errorHandler);
  const listener = testApp.listen(0, '127.0.0.1');
  try {
    await once(listener, 'listening');
    const base = `http://127.0.0.1:${listener.address().port}`;
    assertError(await patch(token, unused.deviceId, { hardwareAddress: 'another-address' }, { base }), 503, 'SERVICE_UNAVAILABLE');
    assert.equal((await patch(token, unused.deviceId, { hardwareAddress: 'new-address' }, { base })).status, 200);
    assert.equal((await request(`/api/v1/devices/${unused.deviceId}/heartbeat`, {
      method: 'POST', token: hardwareToken, base, data: { deviceId: unused.deviceId, status: 'online', reportedAt: new Date().toISOString() },
    })).status, 503);
  } finally {
    await new Promise((resolve) => listener.close(resolve));
  }
  assert.equal(await prisma.auditLog.count(), 1);
});

test('PATCH protects both shelves and registration states, serializes assignment and rolls back audit failures', async () => {
  const first = await actor();
  const second = await actor();
  const source = await fixture();
  const target = await fixture();
  const incomplete = await fixture(false);
  await retiredSensor(target.sectionId);
  const device = await prisma.device.create({ data: sensor(source.sectionId) });
  const incompleteDevice = await prisma.device.create({ data: led(incomplete.sectionId) });
  assertError(await patch(first.token, incompleteDevice.deviceId, { sectionId: target.sectionId }), 409, 'SHELF_STRUCTURE_INVALID');
  assertError(await patch(first.token, device.deviceId, { sectionId: incomplete.sectionId }), 409, 'SHELF_STRUCTURE_INVALID');
  assertError(await patch(first.token, device.deviceId, { sectionId: randomUUID() }), 404, 'SECTION_NOT_FOUND');
  const book = await prisma.book.create({ data: { title: 'Active correction fixture', author: 'Fixture author' } });
  for (const sectionId of [source.sectionId, target.sectionId]) {
    const { registrationId } = await prisma.registrationSession.create({ data: {
      sectionId, adminId: first.adminId, bookId: book.bookId,
    } });
    assertError(await patch(first.token, device.deviceId, { sectionId: target.sectionId }), 409, 'SECTION_REGISTRATION_ACTIVE');
    await prisma.registrationSession.delete({ where: { registrationId } });
  }
  const before = await snapshotApplicationRows(guard);
  await prisma.$executeRaw`ALTER TABLE audit_logs ADD CONSTRAINT device_fixture_reject_hold CHECK (action <> 'section.update')`;
  try {
    assertError(await patch(first.token, device.deviceId, { sectionId: target.sectionId }), 500, 'INTERNAL_ERROR');
  } finally {
    await prisma.$executeRaw`ALTER TABLE audit_logs DROP CONSTRAINT device_fixture_reject_hold`;
  }
  assert.deepEqual(await snapshotApplicationRows(guard), before);
  const [registered, changed] = await runBehindAdvisory(
    () => post(second.token, sensor(target.sectionId)),
    () => patch(first.token, device.deviceId, { sectionId: target.sectionId }),
  );
  assert.equal(registered.status, 201);
  assertError(changed, 409, 'DEVICE_ASSIGNMENT_CONFLICT');
  assert.equal((await prisma.device.findUniqueOrThrow({ where: { deviceId: device.deviceId } })).sectionId, source.sectionId);
});

test('heartbeat completing ahead of a waiting correction preserves recorded activity and prevents reassignment', async () => {
  const { token } = await actor();
  const source = await fixture();
  const target = await fixture();
  const device = await prisma.device.create({ data: { ...sensor(source.sectionId), deviceId: provisionedFixtureId } });
  const client = await connectClient(testUrlString);
  let pending;
  try {
    await client.query('BEGIN');
    await client.query('SELECT section_id FROM sections WHERE section_id = $1 FOR UPDATE', [source.sectionId]);
    pending = patch(token, device.deviceId, { sectionId: target.sectionId });
    await waitForLock('%SELECT section_id FROM sections WHERE section_id = %FOR UPDATE%', 1);
    const heartbeat = await request(`/api/v1/devices/${device.deviceId}/heartbeat`, {
      method: 'POST', token: hardwareToken,
      data: { deviceId: device.deviceId, status: 'online', reportedAt: new Date().toISOString() },
    });
    assert.equal(heartbeat.status, 200);
    await client.query('COMMIT');
  } finally {
    await client.end();
    await Promise.allSettled(pending ? [pending] : []);
  }
  assertError(await pending, 409, 'DEVICE_NOT_PRISTINE');
  const current = await prisma.device.findUniqueOrThrow({ where: { deviceId: device.deviceId } });
  assert.equal(current.sectionId, source.sectionId);
  assert.equal(current.status, 'online');
  assert.ok(current.lastSeenAt);
  assert.equal(await prisma.auditLog.count(), 0);
  const blocked = await connectClient(testUrlString);
  try {
    await blocked.query('BEGIN');
    await blocked.query('SELECT device_id FROM devices WHERE device_id = $1 FOR UPDATE', [device.deviceId]);
    assertError(await patch(token, device.deviceId, { sectionId: target.sectionId }), 503, 'SERVICE_UNAVAILABLE');
  } finally {
    await blocked.end();
  }
});

test('retires a used provisioned sensor atomically, rejects hardware requests and allows replacement', async () => {
  const { token, adminId } = await actor();
  const { sectionId } = await fixture();
  const { readingId } = await retiredSensor(sectionId);
  const original = await prisma.device.create({ data: {
    ...sensor(sectionId), deviceId: provisionedFixtureId, status: 'error', lastSeenAt: new Date(),
  } });
  const before = await snapshotApplicationRows(guard);
  const [first, repeated] = await Promise.all([retire(token, original.deviceId), retire(token, original.deviceId)]);
  for (const result of [first, repeated]) {
    assert.equal(result.status, 204);
    assert.equal(result.body, null);
    assert.equal(result.headers.get('cache-control'), 'no-store');
    assert.equal(result.headers.get('content-type'), null);
  }
  const current = await prisma.device.findUniqueOrThrow({ where: { deviceId: original.deviceId } });
  assert.ok(current.retiredAt instanceof Date);
  assert.deepEqual({ ...current, retiredAt: null }, original);
  assert.equal((await list(token, '?lifecycle=retired')).body.items.find((item) => item.deviceId === current.deviceId).effectiveStatus, 'offline');
  assert.equal(await prisma.auditLog.count({ where: { adminId, reason: 'device_retired' } }), 1);
  assert.equal(await prisma.auditLog.count({ where: { adminId, reason: 'weight_sensor_retired' } }), 1);
  const section = await prisma.section.findUniqueOrThrow({ where: { sectionId } });
  assert.equal(section.baselineReadingId, readingId);
  assert.equal(section.requiresReconciliation, true);
  const after = await snapshotApplicationRows(guard);
  for (const table of Object.keys(before)) {
    if (!['sections', 'devices', 'audit_logs'].includes(table)) assert.deepEqual(after[table], before[table], table);
  }
  for (const [method, suffix] of [['POST', 'heartbeat'], ['POST', 'readings'], ['GET', 'commands'], ['POST', `commands/${randomUUID()}/ack`]]) {
    const result = await request(`/api/v1/devices/${current.deviceId}/${suffix}`, { method, token: hardwareToken });
    assert.equal(result.status, 404);
    assert.equal(result.body.error.code, 'DEVICE_NOT_FOUND');
  }
  const replacement = assertCreated(await post(token, sensor(sectionId)), sensor(sectionId));
  assert.notEqual(replacement.deviceId, current.deviceId);
});

test('retirement protects active registrations and unexpired LED commands and rolls back an audit failure', async () => {
  const { token, adminId } = await actor();
  const { sectionId } = await fixture();
  const device = await prisma.device.create({ data: led(sectionId) });
  assertError(await retire(null, device.deviceId), 401, 'ADMIN_AUTH_REQUIRED');
  assertError(await retire(token, device.deviceId, { data: {} }), 400, 'VALIDATION_ERROR');
  assertError(await retire(token, device.deviceId + '?x=1'), 400, 'VALIDATION_ERROR');
  assertError(await retire(token, '%ZZ'), 400, 'VALIDATION_ERROR');
  assertError(await retire(token, randomUUID()), 404, 'DEVICE_NOT_FOUND');
  const { bookId } = await prisma.book.create({ data: { title: 'Retirement fixture', author: 'Fixture' } });
  const { registrationId } = await prisma.registrationSession.create({ data: { adminId, sectionId, bookId } });
  assertError(await retire(token, device.deviceId), 409, 'SECTION_REGISTRATION_ACTIVE');
  await prisma.registrationSession.delete({ where: { registrationId } });
  const { commandId } = await prisma.deviceCommand.create({ data: {
    deviceId: device.deviceId, sectionId, type: 'set_led', payload: { state: 'on', durationMs: 10000 },
    expiresAt: new Date(Date.now() + 30_000),
  } });
  assertError(await retire(token, device.deviceId), 409, 'LED_COMMAND_IN_PROGRESS');
  const issuedAt = new Date(Date.now() - 60_000);
  const original = await prisma.deviceCommand.update({ where: { commandId }, data: {
    issuedAt, expiresAt: new Date(issuedAt.getTime() + 30_000),
  } });
  await prisma.$executeRaw`ALTER TABLE audit_logs ADD CONSTRAINT retire_audit_fixture CHECK (reason IS DISTINCT FROM 'device_retired')`;
  try {
    assertError(await retire(token, device.deviceId), 500, 'INTERNAL_ERROR');
  } finally {
    await prisma.$executeRaw`ALTER TABLE audit_logs DROP CONSTRAINT retire_audit_fixture`;
  }
  assert.equal((await prisma.device.findUniqueOrThrow({ where: { deviceId: device.deviceId } })).retiredAt, null);
  assert.equal(await prisma.auditLog.count(), 0);
  assert.equal((await retire(token, device.deviceId)).status, 204);
  assert.deepEqual(await prisma.deviceCommand.findUniqueOrThrow({ where: { commandId } }), original);
});

test('maintenance pulse shares polling and acknowledgement, deduplicates and rolls back with its audit', async (t) => {
  const { token, adminId } = await actor();
  const { sectionId } = await fixture();
  const path = `/api/v1/admin/sections/${sectionId}/led`;
  const payload = { state: 'on', durationMs: 10000 };
  const pulse = (data = payload) => request(path, { method: 'POST', token, data });
  assertError(await pulse({ state: 'off', durationMs: 10000 }), 400, 'VALIDATION_ERROR');
  assertError(await pulse(), 409, 'LED_NOT_ASSIGNED');
  const { deviceId } = await prisma.device.create({ data: { ...led(sectionId), deviceId: provisionedFixtureId } });
  assertError(await pulse(), 409, 'LED_UNAVAILABLE');
  assert.equal((await request(`/api/v1/devices/${deviceId}/heartbeat`, {
    method: 'POST', token: hardwareToken, data: { deviceId, status: 'online', reportedAt: new Date().toISOString() },
  })).status, 200);
  const [first, second] = await Promise.all([pulse(), pulse()]);
  assert.equal(first.status, 202);
  assert.equal(second.status, 202);
  assert.deepEqual(first.body, second.body);
  const { commandId } = first.body;
  const audit = await prisma.auditLog.findFirstOrThrow({ where: { entityId: commandId } });
  assert.equal(audit.adminId, adminId);
  assert.equal(audit.action, 'device_command.create');
  assert.equal(audit.newData.durationMs, 10000);
  assert.equal(await prisma.auditLog.count(), 1);
  const poll = await request(`/api/v1/devices/${deviceId}/commands`, { token: hardwareToken });
  assert.equal(poll.status, 200);
  assert.deepEqual(poll.body.items.map((row) => [row.commandId, row.payload]), [[commandId, payload]]);
  const ack = (status) => request(`/api/v1/devices/${deviceId}/commands/${commandId}/ack`, {
    method: 'POST', token: hardwareToken, data: { status },
  });
  assert.equal((await ack('accepted')).status, 200);
  assertError(await pulse(), 409, 'LED_COMMAND_IN_PROGRESS');
  t.mock.timers.enable({ apis: ['Date'], now: new Date(Date.now() + 10500) });
  assert.equal((await ack('completed')).status, 200);
  await prisma.$executeRaw`ALTER TABLE audit_logs ADD CONSTRAINT pulse_fixture_audit CHECK (action <> 'device_command.create') NOT VALID`;
  try {
    assertError(await pulse(), 500, 'INTERNAL_ERROR');
  } finally {
    await prisma.$executeRaw`ALTER TABLE audit_logs DROP CONSTRAINT pulse_fixture_audit`;
  }
  assert.equal(await prisma.deviceCommand.count(), 1);
});

test('administrator registration detail exposes only persisted progress and does not advance it', async () => {
  const { token, adminId } = await actor();
  const { sectionId } = await fixture();
  const { bookId } = await prisma.book.create({ data: { title: 'Registration read fixture', author: 'Fixture' } });
  const row = await prisma.registrationSession.create({ data: { sectionId, adminId, bookId } });
  const path = `/api/v1/admin/registrations/${row.registrationId}`;
  assertError(await request(path), 401, 'ADMIN_AUTH_REQUIRED');
  assertError(await request(path + '?x=1', { token }), 400, 'VALIDATION_ERROR');
  assertError(await request(`/api/v1/admin/registrations/${randomUUID()}`, { token }), 404, 'REGISTRATION_NOT_FOUND');
  const before = await snapshotApplicationRows(guard);
  const result = await request(path, { token });
  assert.equal(result.status, 200);
  assert.deepEqual(result.body, {
    registrationId: row.registrationId, sectionId, bookId, copyId: null, state: 'awaiting_baseline',
    beforeReadingId: null, afterReadingId: null, beforeWeightGrams: null, afterWeightGrams: null,
    createdAt: row.createdAt.toISOString(), completionRequestedAt: null, completedAt: null, failedAt: null,
  });
  assert.deepEqual(await snapshotApplicationRows(guard), before);
});

test('copy correction and archive retain assignment evidence and are repeatable without extra writes', async () => {
  const { token, adminId } = await actor();
  const originShelf = await fixture();
  const target = await fixture();
  const { bookId } = await prisma.book.create({ data: { title: 'Copy fixture', author: 'Fixture' } });
  const { copyId } = await prisma.bookCopy.create({ data: { bookId, sectionId: originShelf.sectionId, registeredWeight: 350 } });
  const path = `/api/v1/copies/${copyId}`;
  const move = (bearer = token) => request(path, { method: 'PATCH', token: bearer, data: { sectionId: target.sectionId } });
  const archive = (reason) => request(path + '/archive', { method: 'POST', token, data: { reason } });
  assertError(await move(''), 401, 'ADMIN_AUTH_REQUIRED');
  const moved = await move();
  assert.equal(moved.status, 200);
  assert.equal(moved.body.sectionId, target.sectionId);
  assert.equal(moved.body.registeredWeight, '350');
  assert.deepEqual((await move()).body, moved.body);
  assertError(await request(`/api/v1/shelves/${originShelf.shelfId}`, { method: 'DELETE', token }), 409, 'SHELF_NOT_PRISTINE');
  const archived = await archive('Removed from circulation');
  assert.equal(archived.status, 200);
  assert.equal(archived.body.status, 'archived');
  assert.equal(archived.body.archivedByAdminId, adminId);
  assert.deepEqual((await archive('Removed from circulation')).body, archived.body);
  assertError(await archive('Different reason'), 409, 'COPY_CORRECTION_CONFLICT');
  assert.equal((await request(path)).status, 404);
  const rows = await prisma.auditLog.findMany({ where: { entityId: copyId } });
  assert.equal(rows.length, 2);
  assert.equal(rows.find((row) => row.reason === 'section_reassigned').previousData.sectionId, originShelf.sectionId);
  assert.equal(Object.hasOwn(rows.find((row) => row.reason === 'copy_archived').newData, 'archiveReason'), false);
});

test('copy mutations reject pending section evidence and roll back failed audit inserts', async () => {
  const { token, adminId } = await actor();
  const { sectionId } = await fixture();
  const { bookId } = await prisma.book.create({ data: { title: 'Copy rollback fixture', author: 'Fixture' } });
  const { copyId } = await prisma.bookCopy.create({ data: { bookId, sectionId, registeredWeight: 350 } });
  const archive = () => request(`/api/v1/copies/${copyId}/archive`, { method: 'POST', token, data: { reason: 'Withdrawn' } });
  const { registrationId } = await prisma.registrationSession.create({ data: { adminId, bookId, sectionId } });
  assertError(await archive(), 409, 'SECTION_EVIDENCE_PENDING');
  await prisma.registrationSession.delete({ where: { registrationId } });
  await prisma.$executeRaw`ALTER TABLE audit_logs ADD CONSTRAINT copy_audit_fixture CHECK (entity_type <> 'book_copy')`;
  try {
    assertError(await archive(), 500, 'INTERNAL_ERROR');
    assert.equal((await request(`/api/v1/copies/${copyId}`)).status, 200);
  } finally {
    await prisma.$executeRaw`ALTER TABLE audit_logs DROP CONSTRAINT copy_audit_fixture`;
  }
  assert.equal(await prisma.auditLog.count(), 0);
});

for (const evidence of ['queued', 'review_required', 'processed beyond baseline']) {
  test(`copy mutations preserve all rows with ${evidence} evidence on either affected section`, async () => {
    const { token } = await actor();
    const { sectionId, otherSectionId } = await fixture();
    const { bookId } = await prisma.book.create({ data: { title: 'Evidence guard fixture', author: 'Fixture' } });
    const { copyId } = await prisma.bookCopy.create({ data: { bookId, sectionId, registeredWeight: 350 } });
    const path = `/api/v1/copies/${copyId}`;
    const move = () => request(path, { method: 'PATCH', token, data: { sectionId: otherSectionId } });
    const archive = () => request(path + '/archive', { method: 'POST', token, data: { reason: 'Withdrawn' } });
    const now = new Date(Date.now() - 20_000);
    for (const affectedSectionId of [otherSectionId, sectionId]) {
      const { deviceId } = await prisma.device.create({ data: sensor(affectedSectionId) });
      const reading = {
        deviceId, sectionId: affectedSectionId, sensorId: 'scale-a', stable: true,
        measuredAt: now, receivedAt: now,
      };
      const beyondBaseline = evidence === 'processed beyond baseline';
      const { readingId } = await prisma.weightReading.create({ data: {
        ...reading, weightGrams: 650, sequence: 40n, deviceMessageId: 'baseline',
        processingStatus: beyondBaseline ? 'processed' : evidence,
      } });
      if (beyondBaseline) {
        const later = new Date(now.getTime() + 1000);
        await prisma.weightReading.create({ data: {
          ...reading, measuredAt: later, receivedAt: later, weightGrams: 300, sequence: 41n,
          deviceMessageId: 'later-processed', processingStatus: 'processed',
        } });
      }
      await prisma.section.update({ where: { sectionId: affectedSectionId }, data: {
        requiresReconciliation: false, baselineReadingId: readingId, baselineWeightGrams: 650, baselineVerifiedAt: now,
      } });
      const before = await snapshotApplicationRows(guard);
      assertError(await move(), 409, 'SECTION_EVIDENCE_PENDING');
      if (affectedSectionId === sectionId) {
        assertError(await archive(), 409, 'SECTION_EVIDENCE_PENDING');
      }
      assert.deepEqual(await snapshotApplicationRows(guard), before);
      await prisma.section.update({ where: { sectionId: affectedSectionId }, data: {
        requiresReconciliation: true, baselineReadingId: null, baselineWeightGrams: null, baselineVerifiedAt: null,
      } });
      await prisma.weightReading.deleteMany({ where: { sectionId: affectedSectionId } });
    }
  });
}

test('malformed mixed-case admin URLs return sanitized errors with no-store', async () => {
  const { token } = await actor();
  const before = await snapshotApplicationRows(guard);
  for (const path of ['ReGiStRaTiOnS', 'WeIgHt-EvEnTs']) {
    const result = await request(`/api/v1/AdMiN/${path}/%FF`, { token });
    assertError(result, 400, 'VALIDATION_ERROR');
    assert.equal(result.headers.get('cache-control'), 'no-store');
    assert.equal(result.body.error.message, 'Invalid URL parameter encoding.');
  }
  assert.deepEqual(await snapshotApplicationRows(guard), before);
});

test('administrator event review paginates evidence and dismisses an invalid detection atomically', async () => {
  const { token, adminId } = await actor();
  const events = [];
  for (const _ of [0, 1]) {
    const { sectionId } = await fixture();
    const { readingId, now } = await retiredSensor(sectionId);
    events.push(await prisma.weightEvent.create({ data: {
      sectionId, readingId, direction: 'removal', resolutionStatus: 'unmatched',
      previousWeightGrams: 1000, currentWeightGrams: 650, deltaWeightGrams: -350,
      detectedAt: now, candidateCombinations: [],
    } }));
  }
  const path = '/api/v1/admin/weight-events';
  assertError(await request(path), 401, 'ADMIN_AUTH_REQUIRED');
  const first = await request(path + '?resolutionStatus=unmatched&limit=1', { token });
  assert.equal(first.status, 200);
  assert.equal(first.body.items.length, 1);
  assert.equal(typeof first.body.nextCursor, 'string');
  const second = await request(path + '?resolutionStatus=unmatched&cursor=' + first.body.nextCursor, { token });
  assert.equal(second.body.items.length, 1);
  assert.notEqual(first.body.items[0].weightEventId, second.body.items[0].weightEventId);
  assertError(await request(path + '?cursor=' + first.body.nextCursor, { token }), 400, 'VALIDATION_ERROR');
  const { weightEventId, sectionId, readingId } = events[0];
  const detail = await request(`${path}/${weightEventId}`, { token });
  assert.equal(detail.status, 200);
  assert.equal(detail.body.reading.readingId, readingId);
  assert.equal(detail.body.reading.sequence, '40');
  assert.equal(detail.body.baseline.baselineReadingId, readingId);
  assert.deepEqual(detail.body.confirmedCopyIds, []);
  const resolve = () => request(`${path}/${weightEventId}/resolve`, {
    method: 'POST', token, data: { action: 'dismiss', reason: 'invalid_detection' },
  });
  const before = await snapshotApplicationRows(guard);
  await prisma.$executeRaw`ALTER TABLE audit_logs ADD CONSTRAINT event_audit_fixture CHECK (entity_type <> 'weight_event')`;
  try {
    assertError(await resolve(), 500, 'INTERNAL_ERROR');
  } finally {
    await prisma.$executeRaw`ALTER TABLE audit_logs DROP CONSTRAINT event_audit_fixture`;
  }
  assert.deepEqual(await snapshotApplicationRows(guard), before);
  const results = await Promise.all([resolve(), resolve()]);
  assert.ok(results.every((result) => result.status === 200));
  assert.deepEqual(results[0].body, results[1].body);
  assert.equal(results[0].body.resolutionStatus, 'dismissed');
  assert.equal(await prisma.auditLog.count({ where: { entityId: weightEventId, adminId } }), 1);
  const after = await snapshotApplicationRows(guard);
  assert.deepEqual(after.weight_readings, before.weight_readings);
  assert.deepEqual(after.borrowings, before.borrowings);
  assert.equal((await prisma.section.findUniqueOrThrow({ where: { sectionId } })).requiresReconciliation, true);
});

test('administrator offered removal selection shares verification and emits pending only after commit', async () => {
  const { token, adminId } = await actor();
  const { sectionId } = await fixture();
  const prior = await retiredSensor(sectionId);
  await prisma.device.update({ where: { deviceId: prior.deviceId }, data: { retiredAt: null } });
  await prisma.weightReading.update({ where: { readingId: prior.readingId }, data: { weightGrams: 700 } });
  const queued = await prisma.weightReading.findFirstOrThrow({ where: { sectionId, processingStatus: 'queued' } });
  await prisma.weightReading.update({ where: { readingId: queued.readingId }, data: { weightGrams: 350 } });
  await prisma.section.update({ where: { sectionId }, data: { baselineWeightGrams: 700, currentWeightGrams: 350 } });
  const { bookId } = await prisma.book.create({ data: { title: 'Selection fixture', author: 'Fixture' } });
  const { copyId } = await prisma.bookCopy.create({ data: { bookId, sectionId, registeredWeight: 350 } });
  await prisma.bookCopy.create({ data: { bookId, sectionId, registeredWeight: 350 } });
  const { recordUnresolvedWeightEvent } = await import('../../src/services/weight-resolution.service.js');
  const recorded = await recordUnresolvedWeightEvent({
    sectionId, readingId: queued.readingId, noiseToleranceGrams: '5', matchingToleranceGrams: '5',
  });
  assert.equal(recorded.resolutionStatus, 'awaiting_candidate_selection');
  const resolve = () => request(`/api/v1/admin/weight-events/${recorded.weightEventId}/resolve`, {
    method: 'POST', token, data: { action: 'select_removal', copyIds: [copyId] },
  });
  const stream = await openEventStream(origin);
  try {
    await assertEventHandshake(stream);
    const result = await resolve();
    assert.equal(result.status, 200);
    assert.deepEqual(result.body.copyIds, [copyId]);
    assert.deepEqual(await readPendingEvent(stream), {
      borrowingId: result.body.borrowings[0].borrowingId, copyId, weightEventId: recorded.weightEventId,
    });
    assert.deepEqual((await resolve()).body, result.body);
    assert.equal(await prisma.auditLog.count({ where: { adminId, reason: 'verified_removal_selection' } }), 1);
    assert.equal(await prisma.borrowing.count(), 1);
  } finally {
    stream.close();
  }
});

test('administrator dashboard derives exact empty and populated counts without writing', async () => {
  const { token, adminId } = await actor();
  const path = '/api/v1/admin/dashboard';
  assertError(await request(path), 401, 'ADMIN_AUTH_REQUIRED');
  assertError(await request(path + '?x=1', { token }), 400, 'VALIDATION_ERROR');
  const empty = await request(path, { token });
  assert.equal(empty.status, 200);
  const { observedAt, ...counts } = empty.body;
  assert.ok(Number.isFinite(Date.parse(observedAt)));
  assert.deepEqual(counts, {
    inventory: { books: 0, copies: 0, available: 0, awaitingBorrowerName: 0, borrowed: 0, archived: 0 },
    hierarchy: { bookcases: 0, shelves: 0, sections: 0, requiringReconciliation: 0 },
    devices: { active: 0, retired: 0, online: 0, offline: 0, error: 0 },
    borrowings: { pending: 0, confirmedOpen: 0 }, weightEvents: { unresolved: 0 },
    registrations: { active: 0, failed: 0 }, readings: { queued: 0, reviewRequired: 0 },
  });
  const { sectionId, otherSectionId } = await fixture();
  await retiredSensor(sectionId);
  await prisma.device.createMany({ data: [
    { ...sensor(sectionId), status: 'error', lastSeenAt: new Date() },
    { ...led(sectionId), status: 'online', lastSeenAt: new Date(Date.now() - 31_000) },
  ] });
  const { bookId } = await prisma.book.create({ data: { title: 'Dashboard fixture', author: 'Fixture' } });
  await prisma.bookCopy.create({ data: { sectionId, bookId, registeredWeight: 350 } });
  await prisma.registrationSession.create({ data: { sectionId: otherSectionId, bookId, adminId } });
  const before = await snapshotApplicationRows(guard);
  const { observedAt: _observedAt, ...populated } = (await request(path, { token })).body;
  assert.deepEqual(populated, { ...counts,
    inventory: { ...counts.inventory, books: 1, copies: 1, available: 1 },
    hierarchy: { bookcases: 1, shelves: 1, sections: 2, requiringReconciliation: 1 },
    devices: { active: 2, retired: 1, online: 0, offline: 1, error: 1 },
    registrations: { active: 1, failed: 0 }, readings: { queued: 1, reviewRequired: 0 },
  });
  assert.deepEqual(await snapshotApplicationRows(guard), before);
});

test('operator login through hierarchy, simulated controller, maintenance, retirement and logout', async () => {
  const { provisionAdmin } = await import('../../src/services/admin-accounts.js');
  const email = 'workflow-fixture@example.invalid';
  const password = 'Synthetic workflow fixture password';
  await provisionAdmin(prisma, email, password);
  const login = await request('/api/v1/admin/auth/login', { method: 'POST', data: { email, password } });
  assert.equal(login.status, 200);
  const token = login.body.accessToken;
  const created = await request('/api/v1/bookcases', { method: 'POST', token, data: { name: 'Workflow case' } });
  assert.equal(created.status, 201);
  const shelf = await request(`/api/v1/bookcases/${created.body.bookcaseId}/shelves`, {
    method: 'POST', token, data: { shelfNumber: 1 },
  });
  assert.equal(shelf.status, 201);
  assert.equal(shelf.body.sections.length, 2);
  const { sectionId } = shelf.body.sections[0];
  assertError(await post(token, sensor(sectionId)), 409, 'SECTION_CAPACITY_CONFIGURATION_REQUIRED');
  assert.equal((await configureCapacity(sectionId, token, 5000)).status, 200);
  const scale = assertCreated(await post(token, sensor(sectionId)), sensor(sectionId));
  const light = assertCreated(await post(token, led(sectionId)), led(sectionId));
  const hardwareApp = express();
  hardwareApp.use(express.json({ reviver: captureReadingNumbers }));
  hardwareApp.use('/api/v1/devices', createDeviceRouter(controllerConfig([scale.deviceId, light.deviceId])));
  hardwareApp.use(errorHandler);
  const listener = hardwareApp.listen(0, '127.0.0.1');
  try {
    await once(listener, 'listening');
    const base = `http://127.0.0.1:${listener.address().port}`;
    const send = (deviceId, suffix, data) => request(`/api/v1/devices/${deviceId}/${suffix}`, {
      base, token: hardwareToken, method: 'POST', data,
    });
    for (const { deviceId } of [scale, light]) {
      assert.equal((await send(deviceId, 'heartbeat', {
        deviceId, status: 'online', reportedAt: new Date().toISOString(),
      })).status, 200);
    }
    const observed = await send(scale.deviceId, 'readings', {
      readingId: 'workflow-reading-1', sectionId, deviceId: scale.deviceId, sensorId: 'scale-a',
      weightGrams: 0, stable: true, sequence: 1, measuredAt: new Date().toISOString(),
    });
    assert.equal(observed.status, 201);
    assert.equal(observed.body.processingStatus, 'queued');
    const pulse = await request(`/api/v1/admin/sections/${sectionId}/led`, {
      method: 'POST', token, data: { state: 'on', durationMs: 10000 },
    });
    assert.equal(pulse.status, 202);
    const { commandId } = pulse.body;
    const poll = await request(`/api/v1/devices/${light.deviceId}/commands`, { base, token: hardwareToken });
    assert.deepEqual(poll.body.items.map((row) => row.commandId), [commandId]);
    assert.equal((await send(light.deviceId, `commands/${commandId}/ack`, { status: 'accepted' })).status, 200);
    assertError(await retire(token, light.deviceId), 409, 'LED_COMMAND_IN_PROGRESS');
    assert.equal((await retire(token, scale.deviceId)).status, 204);
    assert.equal((await send(scale.deviceId, 'heartbeat', {
      deviceId: scale.deviceId, status: 'online', reportedAt: new Date().toISOString(),
    })).status, 404);
    assertCreated(await post(token, sensor(sectionId)), sensor(sectionId));
    const dashboard = await request('/api/v1/admin/dashboard', { token });
    assert.equal(dashboard.status, 200);
    assert.deepEqual(dashboard.body.devices, { active: 2, retired: 1, online: 1, offline: 1, error: 0 });
    assert.equal(dashboard.body.readings.queued, 1);
    assert.equal(await prisma.auditLog.count({ where: { adminId: login.body.admin.adminId } }), 10);
    const logout = await request('/api/v1/admin/auth/logout', { method: 'POST', token });
    assert.equal(logout.status, 204);
    assertError(await request('/api/v1/admin/dashboard', { token }), 401, 'ADMIN_AUTH_REQUIRED');
  } finally {
    await new Promise((resolve) => listener.close(resolve));
  }
});

async function registrationHardware(t, sectionId) {
  const scale = await prisma.device.create({ data: sensor(sectionId) });
  const hardwareApp = express();
  hardwareApp.use(express.json({ reviver: captureReadingNumbers }));
  hardwareApp.use('/api/v1/devices', createDeviceRouter(controllerConfig([scale.deviceId])));
  hardwareApp.use(errorHandler);
  const listener = hardwareApp.listen(0, '127.0.0.1');
  await once(listener, 'listening');
  t.after(() => new Promise((resolve) => listener.close(resolve)));
  const base = `http://127.0.0.1:${listener.address().port}`;
  const send = (suffix, data) => request(`/api/v1/devices/${scale.deviceId}/${suffix}`, {
    base, token: hardwareToken, method: 'POST', data,
  });
  const heartbeat = (status = 'online') => send('heartbeat', {
    deviceId: scale.deviceId, status, reportedAt: new Date().toISOString(),
  });
  assert.equal((await heartbeat()).status, 200);
  let sequence = 0;
  return { ...scale, heartbeat, read: async (weightGrams, extra = {}) => {
    await delay(5);
    sequence += 1;
    const [{ now }] = await prisma.$queryRaw`SELECT date_trunc('milliseconds', clock_timestamp()) AS now`;
    const response = await send('readings', {
      readingId: `registration-${sequence}`, sectionId, deviceId: scale.deviceId, sensorId: 'scale-a',
      weightGrams, stable: true, sequence, measuredAt: now.toISOString(), ...extra,
    });
    await delay(15);
    return response;
  } };
}

const registrationStart = (sectionId, token, data) =>
  request(`/api/v1/admin/sections/${sectionId}/registrations`, { method: 'POST', token, data });
const registrationWrite = (id, token, data, operation = 'complete') =>
  request(`/api/v1/admin/registrations/${id}/${operation}`, { method: 'POST', token, data });
const registrationRead = (id, token) => request(`/api/v1/admin/registrations/${id}`, { token });

test('physical registration initializes a new section and a commissioned section and preserves loan history', async (t) => {
  const { provisionAdmin } = await import('../../src/services/admin-accounts.js');
  const email = 'registration-workflow@example.invalid';
  const password = 'Synthetic registration fixture password';
  await provisionAdmin(prisma, email, password);
  const login = () => request('/api/v1/admin/auth/login', { method: 'POST', data: { email, password } });
  const initialLogin = await login();
  assert.equal(initialLogin.status, 200);
  const { accessToken: token, admin: { adminId } } = initialLogin.body;
  const next = await actor();
  const { sectionId } = await fixture();
  const controller = await registrationHardware(t, sectionId);
  const { processNextQueuedWeightReading } = await import('../../src/services/weight-resolution.service.js');
  const metadata = { title: 'Physical Registration', author: 'Fixture', isbn: null, physicalInventoryConfirmed: true };
  const attempts = await Promise.all([registrationStart(sectionId, token, metadata), registrationStart(sectionId, token, metadata)]);
  const created = attempts.find(({ status }) => status === 201);
  assert.ok(created, JSON.stringify(attempts.map(({ body }) => body)));
  const { registrationId, bookId } = created.body;
  const duplicate = attempts.find(({ status }) => status !== 201);
  assertError(duplicate, 409, 'REGISTRATION_ACTIVE', { registrationId });
  assert.equal(await prisma.book.count(), 1);
  assert.equal(created.headers.get('cache-control'), 'no-store');
  assert.deepEqual((await registrationRead(registrationId, token)).body, created.body);
  const action = (action, bearer = token) => registrationWrite(registrationId, bearer, { action });
  assertError(await action('capture_before'), 409, 'REGISTRATION_EVIDENCE_PENDING');
  assertError(await retire(token, controller.deviceId), 409, 'SECTION_REGISTRATION_ACTIVE');
  const before = await controller.read(0);
  assert.equal(before.status, 201);
  assert.equal(before.body.processingStatus, 'queued');
  assert.equal((await processNextQueuedWeightReading({ sectionId })).outcome, 'blocked');
  const captured = await action('capture_before');
  assert.equal(captured.status, 200, JSON.stringify(captured.body));
  assert.equal(captured.body.beforeReadingId, before.body.readingId);
  assert.equal(captured.body.beforeWeightGrams, '0');
  await prisma.adminSession.updateMany({ where: { adminId }, data: {
    issuedAt: new Date(Date.now() - 10_000), expiresAt: new Date(Date.now() - 1_000),
  } });
  assertError(await action('placed'), 401, 'ADMIN_AUTH_REQUIRED');
  const renewed = await login();
  assert.equal(renewed.status, 200);
  assert.equal(renewed.body.admin.adminId, adminId);
  assert.deepEqual((await registrationRead(registrationId, renewed.body.accessToken)).body, captured.body);
  assert.equal((await controller.read(123.456)).status, 201); // Expected placement can precede confirmation.
  const placed = await action('placed', renewed.body.accessToken);
  assert.equal(placed.status, 202, JSON.stringify(placed.body));
  assert.deepEqual((await action('placed', next.token)).body, placed.body);
  assertError(await action('finalize', next.token), 409, 'REGISTRATION_EVIDENCE_PENDING');
  const after = await controller.read(123.456);
  const results = await Promise.all([action('finalize', next.token), action('finalize', next.token)]);
  assert.equal(results[0].status, 200, JSON.stringify(results[0].body));
  assert.deepEqual(results[1].body, results[0].body);
  const { copyId } = results[0].body;
  assert.equal(results[0].body.afterReadingId, after.body.readingId);
  assert.equal(results[0].body.afterWeightGrams, '123.456');
  assert.equal((await prisma.bookCopy.findUnique({ where: { copyId } })).registeredWeight.toString(), '123.456');
  let section = await prisma.section.findUnique({ where: { sectionId } });
  assert.equal(section.baselineReadingId, after.body.readingId);
  assert.equal(section.requiresReconciliation, false);
  assert.deepEqual((await prisma.weightReading.findMany({ orderBy: { sequence: 'asc' } }))
    .map(({ processingStatus }) => processingStatus), ['ignored', 'ignored', 'processed']);
  assert.equal((await prisma.registrationSession.findUnique({ where: { registrationId } })).adminId, adminId);
  assert.equal((await prisma.auditLog.findFirst({ where: { entityId: registrationId, reason: 'finalize' } })).adminId, next.adminId);

  assert.equal((await controller.read(0)).status, 201);
  const removal = await processNextQueuedWeightReading({ sectionId });
  assert.equal((await prisma.bookCopy.findUnique({ where: { copyId } })).status, 'awaiting_borrower_name', JSON.stringify(removal));
  const { borrowingId } = await prisma.borrowing.findFirstOrThrow({ where: { copyId } });
  const confirmation = await request(`/api/v1/borrowings/${borrowingId}/confirm`, {
    method: 'POST', data: { borrowerName: 'Registration Fixture' },
  });
  assert.equal(confirmation.status, 200, JSON.stringify(confirmation.body));
  assert.equal((await controller.read(123.456)).status, 201);
  const returned = await processNextQueuedWeightReading({ sectionId });
  const history = await prisma.borrowing.findUnique({ where: { borrowingId } });
  assert.equal(history.lifecycleStatus, 'returned', JSON.stringify(returned));
  const commissioned = await registrationStart(sectionId, next.token, { bookId, physicalInventoryConfirmed: true });
  assert.equal(commissioned.status, 201, JSON.stringify(commissioned.body));
  const id = commissioned.body.registrationId;
  assert.equal((await controller.read(123.456)).status, 201);
  assert.equal((await registrationWrite(id, next.token, { action: 'capture_before' })).status, 200);
  assert.equal((await registrationWrite(id, next.token, { action: 'placed' })).status, 202);
  assert.equal((await controller.read(345.679)).status, 201);
  const second = await registrationWrite(id, next.token, { action: 'finalize' });
  assert.equal(second.status, 200, JSON.stringify(second.body));
  assert.equal((await prisma.bookCopy.findUnique({ where: { copyId: second.body.copyId } })).registeredWeight.toString(), '222.223');
  assert.equal(await prisma.bookCopy.count(), 2);
  assert.deepEqual(await prisma.borrowing.findUnique({ where: { borrowingId } }), history);
  assertError(await registrationWrite(id, next.token, { reason: 'abandoned' }, 'cancel'), 409, 'REGISTRATION_STATE_CONFLICT');
  const third = await registrationStart(sectionId, next.token, { bookId, physicalInventoryConfirmed: true });
  assert.equal(third.status, 201);
  const thirdId = third.body.registrationId;
  const retained = await controller.read(345.679);
  assert.equal(retained.status, 201);
  assert.equal((await registrationWrite(thirdId, next.token, { action: 'capture_before' })).status, 200);
  const stopped = await registrationWrite(thirdId, next.token, { reason: 'abandoned' }, 'cancel');
  assert.equal(stopped.status, 200);
  assert.equal(stopped.body.beforeReadingId, retained.body.readingId);
  section = await prisma.section.findUnique({ where: { sectionId } });
  assert.equal(section.baselineReadingId, second.body.afterReadingId);
  assert.equal(section.requiresReconciliation, true);
  assert.equal(await prisma.auditLog.count({ where: { entityId: sectionId, reason: 'registration_cancelled' } }), 1);
  assert.equal((await prisma.weightReading.findUnique({ where: { readingId: retained.body.readingId } })).processingStatus, 'queued');
  const late = await controller.read(400, { measuredAt: second.body.completedAt });
  assert.equal(late.status, 201);
  assert.equal(late.body.processingStatus, 'review_required');
  section = await prisma.section.findUnique({ where: { sectionId } });
  assert.equal(section.baselineReadingId, second.body.afterReadingId);
  assert.equal(section.requiresReconciliation, true);
});

test('physical registration rejects stale or unsafe observations, expires, and cancels without losing evidence', async (t) => {
  const { token } = await actor();
  const { sectionId } = await fixture();
  const controller = await registrationHardware(t, sectionId);
  const payload = { title: 'Expired fixture', author: 'Fixture', physicalInventoryConfirmed: true };
  assertError(await registrationStart(sectionId, token, { ...payload, weight: 5 }), 400, 'VALIDATION_ERROR');
  assertError(await registrationStart(sectionId, token, { ...payload, physicalInventoryConfirmed: false }), 400, 'VALIDATION_ERROR');
  const created = await registrationStart(sectionId, token, payload);
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const id = created.body.registrationId;
  const write = (value, operation) => registrationWrite(id, token, value, operation);
  assertError(await write({ reason: 'expired' }, 'cancel'), 409, 'REGISTRATION_STATE_CONFLICT');
  assert.equal((await controller.read(-1)).status, 400);
  const stale = await controller.read(0, { sequence: 1, measuredAt: new Date(Date.now() - 180_000).toISOString() });
  assert.equal(stale.status, 201);
  assert.equal(stale.body.processingStatus, 'review_required');
  const preserved = await snapshotApplicationRows(guard);
  assertError(await write({ action: 'capture_before' }), 409, 'REGISTRATION_EVIDENCE_UNSAFE');
  assert.deepEqual(await snapshotApplicationRows(guard), preserved);
  await prisma.registrationSession.update({ where: { registrationId: id }, data: { createdAt: new Date(Date.now() - 901_000) } });
  const expired = await snapshotApplicationRows(guard);
  assertError(await write({ action: 'capture_before' }), 409, 'REGISTRATION_EXPIRED');
  assertError(await registrationStart(sectionId, token, payload), 409, 'REGISTRATION_ACTIVE', { registrationId: id });
  assert.deepEqual(await snapshotApplicationRows(guard), expired);
  const cancelled = await write({ reason: 'expired' }, 'cancel');
  assert.equal(cancelled.status, 200, JSON.stringify(cancelled.body));
  assert.equal(cancelled.body.state, 'failed');
  assert.deepEqual((await write({ reason: 'expired' }, 'cancel')).body, cancelled.body);
  assert.equal((await prisma.weightReading.findUnique({ where: { readingId: stale.body.readingId } })).processingStatus, 'review_required');
  assert.equal(await prisma.bookCopy.count(), 0);
  assert.equal(await prisma.borrowing.count(), 0);
  assertError(await registrationStart(sectionId, token, payload), 409, 'REGISTRATION_SECTION_UNSAFE');
});

test('physical registration does not skip conflicting observations and rolls back finalization if auditing fails', async (t) => {
  const { token } = await actor();
  const { sectionId, otherSectionId } = await fixture();
  for (const [section, contradictory] of [[sectionId, true], [otherSectionId, false]]) {
    const controller = await registrationHardware(t, section);
    const start = await registrationStart(section, token, { title: 'Rollback fixture', author: 'Fixture', physicalInventoryConfirmed: true });
    assert.equal(start.status, 201, JSON.stringify(start.body));
    const { registrationId } = start.body;
    const advance = (action) => registrationWrite(registrationId, token, { action });
    assert.equal((await controller.read(0)).status, 201);
    assert.equal((await advance('capture_before')).status, 200);
    assert.equal((await advance('placed')).status, 202);
    assert.equal((await controller.read(0)).status, 201);
    assertError(await advance('finalize'), 409, 'REGISTRATION_EVIDENCE_PENDING');
    assert.equal((await controller.read(100)).status, 201);
    if (contradictory) {
      assert.equal((await controller.read(50)).status, 201);
      assert.equal((await controller.read(100)).status, 201);
      const before = await snapshotApplicationRows(guard);
      assertError(await advance('finalize'), 409, 'REGISTRATION_EVIDENCE_UNSAFE');
      assert.deepEqual(await snapshotApplicationRows(guard), before);
    } else {
      await prisma.$executeRaw`ALTER TABLE audit_logs ADD CONSTRAINT registration_audit_fixture CHECK (reason IS DISTINCT FROM 'registration_completed')`;
      try {
        const before = await snapshotApplicationRows(guard);
        assertError(await advance('finalize'), 500, 'INTERNAL_ERROR');
        assert.deepEqual(await snapshotApplicationRows(guard), before);
      } finally {
        await prisma.$executeRaw`ALTER TABLE audit_logs DROP CONSTRAINT registration_audit_fixture`;
      }
      assert.equal((await advance('finalize')).status, 200);
    }
  }
});

const reconciliationPath = (sectionId) => `/api/v1/admin/sections/${sectionId}/reconciliation`;
const reconciliationPreview = (sectionId, token) => request(reconciliationPath(sectionId), { token });
const reconciliationSelection = (preview) => ({
  readingId: preview.reading.readingId, snapshotToken: preview.snapshotToken,
  presentCopyIds: preview.presentCopies.map(({ copyId }) => copyId),
  reviewedReadingIds: preview.readingsToReview.map(({ readingId }) => readingId),
  physicalInventoryConfirmed: true,
});
const reconcile = (sectionId, token, data) =>
  request(reconciliationPath(sectionId), { method: 'POST', token, data });

const configureCapacity = (sectionId, token, maxWeightGrams) =>
  request(`/api/v1/sections/${sectionId}`, { method: 'PATCH', token, data: { maxWeightGrams } });

test('F02 capacity configuration is authenticated, section-specific and atomic', async () => {
  const { token, adminId } = await actor();
  const { sectionId, otherSectionId } = await fixture();
  assertError(await configureCapacity(sectionId, undefined, 3000), 401, 'ADMIN_AUTH_REQUIRED');
  assert.equal((await configureCapacity(sectionId, token, 3000)).body.capacity.maxWeightGrams, '3000');
  assert.equal((await configureCapacity(otherSectionId, token, 5000)).body.capacity.maxWeightGrams, '5000');
  assert.equal((await configureCapacity(sectionId, token, 3000)).status, 200);
  assert.equal(await prisma.auditLog.count({ where: { entityId: sectionId, adminId, reason: 'section_capacity_changed' } }), 1);
  await prisma.$executeRaw`ALTER TABLE audit_logs ADD CONSTRAINT capacity_fixture
    CHECK (reason IS DISTINCT FROM 'section_capacity_changed' OR new_data->>'maxWeightGrams' IS DISTINCT FROM '3500')`;
  try {
    assertError(await configureCapacity(sectionId, token, 3500), 500, 'INTERNAL_ERROR');
    assert.equal((await prisma.section.findUniqueOrThrow({ where: { sectionId } })).maxWeightGrams.toFixed(), '3000');
  } finally {
    await prisma.$executeRaw`ALTER TABLE audit_logs DROP CONSTRAINT capacity_fixture`;
  }
});

test('F02 registers 33 physical copies and reconciles full paginated inventory by digest', async (t) => {
  const { token } = await actor();
  const { sectionId } = await fixture();
  assert.equal((await configureCapacity(sectionId, token, 5000)).status, 200);
  const hardware = await registrationHardware(t, sectionId);
  let bookId;
  const copyIds = [];
  for (let index = 0; index < 33; index++) {
    if (index % 8 === 0) assert.equal((await hardware.heartbeat()).status, 200);
    const started = await registrationStart(sectionId, token, { ...(bookId ? { bookId } :
      { title: 'Lightweight fixture', author: 'Fixture' }), physicalInventoryConfirmed: true });
    assert.equal(started.status, 201, JSON.stringify(started.body));
    bookId = started.body.bookId;
    const advance = (action) => registrationWrite(started.body.registrationId, token, { action });
    assert.equal((await hardware.read(index * 100)).status, 201);
    assert.equal((await advance('capture_before')).status, 200);
    assert.equal((await advance('placed')).status, 202);
    assert.equal((await hardware.read((index + 1) * 100)).status, 201);
    const completed = await advance('finalize');
    assert.equal(completed.status, 200, JSON.stringify(completed.body));
    copyIds.push(completed.body.copyId);
  }
  assert.equal((await placeCancellationHold(sectionId, token)).status, 200);
  assert.equal((await hardware.read(3300)).status, 201);
  const preview = (await reconciliationPreview(sectionId, token)).body;
  assert.equal(preview.eligible, true, JSON.stringify(preview.blockingReasons));
  assert.equal(preview.capacity.reservedWeightGrams, '3300');
  assert.equal(preview.assignedCopyCount, 33);
  assert.equal(preview.inventoryPage.items.length, 32);
  assert.equal(preview.presentCopies, undefined);
  const next = await request(reconciliationPath(sectionId) + '?inventoryCursor=' + preview.inventoryPage.nextCursor, { token });
  assert.equal(next.status, 200);
  assert.deepEqual([...preview.inventoryPage.items, ...next.body.inventoryPage.items].map(({ copyId }) => copyId), copyIds.sort());
  const confirmation = { readingId: preview.reading.readingId, snapshotToken: preview.snapshotToken,
    inventorySnapshotToken: preview.inventorySnapshotToken, reviewedReadingIds: [],
    presentCopyCount: 33, presentCopyDigest: createHash('sha256').update(copyIds.join('\n')).digest('hex'),
    physicalInventoryConfirmed: true };
  assertError(await reconcile(sectionId, token, { ...confirmation, presentCopyDigest: 'a'.repeat(64) }),
    409, 'RECONCILIATION_SELECTION_MISMATCH');
  assert.equal((await reconcile(sectionId, token, confirmation)).status, 200);
  assert.equal(await prisma.auditLog.count({ where: { reason: 'section_reconciled_inventory_batch' } }), 2);
  const ambiguous = await eventRead(hardware, 3200);
  assert.equal(ambiguous.outcome, 'recorded');
  assert.equal(await prisma.borrowing.count(), 0);
  const restored = await hardware.read(3300);
  const restoration = await resolveAdminEvent(ambiguous.weightEventId, token, {
    action: 'confirm_restored_inventory', readingId: restored.body.readingId, physicalInventoryConfirmed: true,
    inventorySnapshotToken: confirmation.inventorySnapshotToken, presentCopyCount: 33, presentCopyDigest: confirmation.presentCopyDigest,
  });
  assert.equal(restoration.status, 200, JSON.stringify(restoration.body));
  await hardware.read(3300);
  const finalPreview = (await reconciliationPreview(sectionId, token)).body;
  assert.equal((await reconcile(sectionId, token, { ...confirmation, readingId: finalPreview.reading.readingId,
    snapshotToken: finalPreview.snapshotToken, reviewedReadingIds: finalPreview.readingsToReview.map(({ readingId }) => readingId),
  })).status, 200);
  const additional = await registrationStart(sectionId, token, { bookId, physicalInventoryConfirmed: true });
  assert.equal(additional.status, 201);
  const additionalStep = (action) => registrationWrite(additional.body.registrationId, token, { action });
  await hardware.read(3300);
  assert.equal((await additionalStep('capture_before')).status, 200);
  assert.equal((await additionalStep('placed')).status, 202);
  await hardware.read(3340);
  const lighter = await additionalStep('finalize');
  assert.equal(lighter.status, 200);
  const removal = await eventRead(hardware, 3300);
  assert.equal(removal.outcome, 'resolved');
  assert.deepEqual(removal.copyIds, [lighter.body.copyId]);
  assert.equal((await eventRead(hardware, 3340)).outcome, 'resolved');
});

test('F02 reservations include absent copies and block overweight registration and relocation', async (t) => {
  const { token } = await actor();
  const { sectionId, otherSectionId } = await fixture();
  await configureCapacity(sectionId, token, 3000);
  await configureCapacity(otherSectionId, token, 5000);
  const { hardware, copies } = await eventSection(t, token, sectionId, [2900]);
  const other = await eventSection(t, token, otherSectionId, [500]);
  assert.equal((await eventRead(hardware, 0)).outcome, 'resolved');
  assertError(await request(`/api/v1/copies/${other.copies[0].copyId}`, {
    method: 'PATCH', token, data: { sectionId },
  }), 409, 'SECTION_WEIGHT_CAPACITY_EXCEEDED', {
    sectionId, maxWeightGrams: '3000', reservedGrams: '2900', attemptedAdditionalGrams: '500', projectedReservedGrams: '3400',
  });
  const started = await registrationStart(sectionId, token, { bookId: copies[0].bookId, physicalInventoryConfirmed: true });
  assert.equal(started.status, 201);
  const advance = (action) => registrationWrite(started.body.registrationId, token, { action });
  assertError(await configureCapacity(sectionId, token, 3100), 409, 'REGISTRATION_ACTIVE',
    { registrationId: started.body.registrationId });
  await hardware.read(0);
  assert.equal((await advance('capture_before')).status, 200);
  assert.equal((await advance('placed')).status, 202);
  await hardware.read(101);
  assertError(await advance('finalize'), 409, 'SECTION_WEIGHT_CAPACITY_EXCEEDED', {
    sectionId, maxWeightGrams: '3000', reservedGrams: '2900', attemptedAdditionalGrams: '101',
    projectedReservedGrams: '3001',
  });
  assert.equal((await registrationWrite(started.body.registrationId, token, { reason: 'incorrect_placement' }, 'cancel')).status, 200);
  await hardware.read(0);
  const preview = (await reconciliationPreview(sectionId, token)).body;
  assert.equal((await reconcile(sectionId, token, reconciliationSelection(preview))).status, 200);
  assert.equal(await prisma.bookCopy.count({ where: { sectionId } }), 1);
});

test('F02 a sensor fault holds matching until fresh verification after heartbeat recovery', async (t) => {
  const { token } = await actor();
  const { sectionId } = await fixture();
  const { hardware } = await eventSection(t, token, sectionId, [350]);
  assert.equal((await hardware.heartbeat('error')).status, 200);
  assert.equal((await hardware.read(0)).body.processingStatus, 'review_required');
  assert.equal((await hardware.heartbeat()).status, 200);
  assert.equal((await hardware.read(350)).body.processingStatus, 'queued');
  assert.equal((await prisma.section.findUniqueOrThrow({ where: { sectionId } })).requiresReconciliation, true);
  const preview = (await reconciliationPreview(sectionId, token)).body;
  assert.equal(preview.eligible, true, JSON.stringify(preview.blockingReasons));
  assert.equal((await reconcile(sectionId, token, reconciliationSelection(preview))).status, 200);
  assert.equal((await eventRead(hardware, 0)).outcome, 'resolved');
});

test('F02 finalization accepts equality and a concurrent reduction cannot overbook the section', async (t) => {
  const { token } = await actor();
  const { sectionId } = await fixture();
  assert.equal((await configureCapacity(sectionId, token, 3000)).status, 200);
  const hardware = await registrationHardware(t, sectionId);
  const metadata = { title: 'Boundary fixture', author: 'Fixture', physicalInventoryConfirmed: true };
  const started = await registrationStart(sectionId, token, metadata);
  assert.equal(started.status, 201);
  const advance = (action) => registrationWrite(started.body.registrationId, token, { action });
  await hardware.read(0);
  assert.equal((await advance('capture_before')).status, 200);
  assert.equal((await advance('placed')).status, 202);
  await hardware.read(3000);
  const [complete, reduction] = await Promise.all([advance('finalize'), configureCapacity(sectionId, token, 2999)]);
  assert.equal(complete.status, 200);
  assert.equal(reduction.status, 409);
  assert.ok(['REGISTRATION_ACTIVE', 'SECTION_CAPACITY_BELOW_RESERVED_WEIGHT'].includes(reduction.body.error.code));
  assert.equal((await registrationStart(sectionId, token, metadata)).body.error.code, 'SECTION_WEIGHT_CAPACITY_EXCEEDED');
  assert.equal((await request(`/api/v1/copies/${complete.body.copyId}/archive`, {
    method: 'POST', token, data: { reason: 'Removed from fixture inventory' },
  })).status, 200);
  const held = (await reconciliationPreview(sectionId, token)).body;
  assert.equal(held.capacity.reservedWeightGrams, '0');
  assert.equal(held.requiresReconciliation, true);
});

test('F02 physical overload during placement can be cancelled and reconciled without resetting sequence', async (t) => {
  const { token } = await actor();
  const { sectionId } = await fixture();
  await configureCapacity(sectionId, token, 3000);
  const { hardware, copies } = await eventSection(t, token, sectionId, [2900]);
  const started = await registrationStart(sectionId, token, { bookId: copies[0].bookId, physicalInventoryConfirmed: true });
  assert.equal(started.status, 201);
  const advance = (action) => registrationWrite(started.body.registrationId, token, { action });
  await hardware.read(2900);
  assert.equal((await advance('capture_before')).status, 200);
  assert.equal((await advance('placed')).status, 202);
  const overload = await hardware.read(3100);
  assert.equal(overload.status, 201);
  assert.equal(overload.body.processingStatus, 'review_required');
  assertError(await advance('finalize'), 409, 'REGISTRATION_SECTION_UNSAFE');
  assert.equal((await registrationWrite(started.body.registrationId, token, { reason: 'incorrect_placement' }, 'cancel')).status, 200);
  assert.equal((await hardware.read(2900)).body.processingStatus, 'queued');
  const preview = (await reconciliationPreview(sectionId, token)).body;
  assert.equal(preview.eligible, true, JSON.stringify(preview.blockingReasons));
  assert.equal((await reconcile(sectionId, token, reconciliationSelection(preview))).status, 200);
  assert.equal(await prisma.bookCopy.count({ where: { sectionId } }), 1);
  assert.equal((await prisma.weightReading.findUniqueOrThrow({ where: { readingId: overload.body.readingId } }))
    .weightGrams.toFixed(), '3100');
});

test('F02 a concurrent capacity reduction and relocation cannot admit excess reserved weight', async (t) => {
  const { token } = await actor();
  const { sectionId, otherSectionId } = await fixture();
  await configureCapacity(sectionId, token, 3000);
  await configureCapacity(otherSectionId, token, 5000);
  await eventSection(t, token, sectionId, [2400]);
  const source = await eventSection(t, token, otherSectionId, [500]);
  const [reduced, moved] = await Promise.all([
    configureCapacity(sectionId, token, 2700),
    request(`/api/v1/copies/${source.copies[0].copyId}`, { method: 'PATCH', token, data: { sectionId } }),
  ]);
  assert.deepEqual([reduced.status, moved.status].sort(), [200, 409]);
  if (reduced.status === 200) assert.equal(moved.body.error.code, 'SECTION_WEIGHT_CAPACITY_EXCEEDED');
  else assert.equal(reduced.body.error.code, 'SECTION_CAPACITY_BELOW_RESERVED_WEIGHT');
});
const reviewSelection = ({ historicalReview }) => ({
  operation: 'review_history', snapshotToken: historicalReview.snapshotToken,
  reviewedReadingIds: historicalReview.readings.map(({ readingId }) => readingId),
});

async function accumulateHoldReadings(hardware, weight, count) {
  const readingIds = [];
  for (let index = 0; index < count; index++) {
    const reading = await hardware.read(weight);
    assert.equal(reading.status, 201);
    readingIds.push(reading.body.readingId);
  }
  return readingIds;
}

test('HTTP reconciliation backlog can be reviewed and cleared with a fresh anchor', async (t) => {
  const { token } = await actor();
  const { sectionId } = await fixture();
  const { hardware, copies } = await eventSection(t, token, sectionId, [350]);
  assert.equal((await placeCancellationHold(sectionId, token)).status, 200);
  const readings = await accumulateHoldReadings(hardware, 350, 34);
  const overflow = (await reconciliationPreview(sectionId, token)).body;
  assert.ok(overflow.blockingReasons.includes('EVIDENCE_LIMIT_EXCEEDED'));
  assert.equal(overflow.snapshotToken, null);
  assert.equal(overflow.reading.readingId, readings.at(-1));
  const blocked = await reconcile(sectionId, token, {
    ...reconciliationSelection(overflow), snapshotToken: 'a'.repeat(64),
  });
  assert.equal(blocked.status, 409);
  assert.equal(blocked.body.error.code, 'RECONCILIATION_BLOCKED');
  assert.ok(blocked.body.error.details.blockingReasons.includes('EVIDENCE_LIMIT_EXCEEDED'));
  assert.ok(overflow.historicalReview, 'Overflow needs an authenticated historical review batch');
  const review = await reconcile(sectionId, token, reviewSelection(overflow));
  assert.equal(review.status, 200, JSON.stringify(review.body));
  assert.equal(review.body.requiresReconciliation, true);
  assert.equal((await reconciliationPreview(sectionId, token)).body.eligible, false);
  const fresh = await hardware.read(350);
  assert.equal(fresh.status, 201);
  const preview = (await reconciliationPreview(sectionId, token)).body;
  assert.equal(preview.eligible, true, JSON.stringify(preview));
  assert.equal(preview.reading.readingId, fresh.body.readingId);
  const selection = reconciliationSelection(preview);
  assertError(await reconcile(sectionId, token, { ...selection, presentCopyIds: [] }),
    409, 'RECONCILIATION_SELECTION_MISMATCH');
  assertError(await reconcile(sectionId, token, { ...selection, readingId: readings[0] }),
    409, 'RECONCILIATION_SELECTION_MISMATCH');
  assert.equal((await reconcile(sectionId, token, selection)).status, 200);
  assert.equal(await prisma.weightReading.count({ where: { readingId: { in: readings } } }), 34);
  assert.equal((await eventRead(hardware, 0)).outcome, 'resolved');
  const loan = await prisma.borrowing.findFirstOrThrow({ where: { copyId: copies[0].copyId } });
  assert.equal((await request(`/api/v1/borrowings/${loan.borrowingId}/confirm`, {
    method: 'POST', data: { borrowerName: 'Reconciliation fixture' },
  })).status, 200);
  assert.equal((await eventRead(hardware, 350)).outcome, 'resolved');
  assert.equal((await prisma.borrowing.findUniqueOrThrow({ where: { borrowingId: loan.borrowingId } }))
    .lifecycleStatus, 'returned');
});

test('historical reconciliation reviews 100 observations in bounded audited batches during ingestion', async (t) => {
  const { token, adminId } = await actor();
  const expired = await actor('expired');
  const { sectionId, otherSectionId } = await fixture();
  const { hardware, total } = await eventSection(t, token, sectionId, [350, 450]);
  assert.equal((await eventRead(hardware, total - 350)).outcome, 'resolved');
  const weight = total - 350;
  assert.equal((await placeCancellationHold(sectionId, token)).status, 200);
  await hardware.read(weight);
  const previousFinal = reconciliationSelection((await reconciliationPreview(sectionId, token)).body);
  const ids = await accumulateHoldReadings(hardware, weight, 99);
  ids.unshift(previousFinal.readingId);
  const other = await registrationHardware(t, otherSectionId);
  const outside = (await other.read(0)).body.readingId;
  const preview = (await reconciliationPreview(sectionId, token)).body;
  const batch = reviewSelection(preview);
  assert.deepEqual(batch.reviewedReadingIds, ids.slice(0, 32));
  assertError(await reconcile(sectionId, undefined, batch), 401, 'ADMIN_AUTH_REQUIRED');
  assertError(await reconcile(sectionId, createAdminToken(), batch), 401, 'ADMIN_AUTH_REQUIRED');
  assertError(await reconcile(sectionId, expired.token, batch), 401, 'ADMIN_AUTH_REQUIRED');
  assertError(await reconcile(sectionId, token, { ...batch, reviewedReadingIds: [ids[0], ids[0].toUpperCase()] }),
    400, 'VALIDATION_ERROR');
  assertError(await reconcile(sectionId, token, { ...batch, reviewedReadingIds: [outside, ...ids.slice(1, 32)] }),
    409, 'RECONCILIATION_SNAPSHOT_CHANGED');
  assertError(await reconcile(sectionId, token, { ...batch, snapshotToken: '0'.repeat(64) }),
    409, 'RECONCILIATION_SNAPSHOT_CHANGED');
  const before = await snapshotApplicationRows(guard);
  await prisma.$executeRaw`ALTER TABLE audit_logs ADD CONSTRAINT history_review_fixture
    CHECK (reason IS DISTINCT FROM 'reconciliation_history_reviewed')`;
  try {
    assertError(await reconcile(sectionId, token, batch), 500, 'INTERNAL_ERROR');
    assert.deepEqual(await snapshotApplicationRows(guard), before);
  } finally {
    await prisma.$executeRaw`ALTER TABLE audit_logs DROP CONSTRAINT history_review_fixture`;
  }
  const [first, retry, final, arrival] = await Promise.all([
    reconcile(sectionId, token, batch), reconcile(sectionId, token, batch),
    reconcile(sectionId, token, previousFinal), hardware.read(weight),
  ]);
  assert.deepEqual([first.status, retry.status].sort(), [200, 409]);
  assert.equal(final.status, 409);
  assert.equal(arrival.status, 201);
  for (const offset of [32, 64]) {
    const next = reviewSelection((await reconciliationPreview(sectionId, token)).body);
    assert.deepEqual(next.reviewedReadingIds, ids.slice(offset, offset + 32));
    const reviewed = await reconcile(sectionId, token, next);
    assert.equal(reviewed.status, 200, JSON.stringify(reviewed.body));
    assert.equal(reviewed.body.remainingPendingReadings, 101 - offset - 32);
  }
  const after = await snapshotApplicationRows(guard);
  for (const table of ['book_copies', 'borrowings', 'weight_events', 'weight_event_copies']) {
    assert.deepEqual(after[table], before[table]);
  }
  const measurements = (snapshot) => snapshot.weight_readings.map(JSON.parse)
    .filter(({ reading_id }) => ids.includes(reading_id))
    .map(({ processing_status: _status, ...reading }) => reading)
    .sort((a, b) => a.reading_id.localeCompare(b.reading_id));
  assert.deepEqual(measurements(after), measurements(before));
  const held = await prisma.section.findUniqueOrThrow({ where: { sectionId } });
  assert.equal(held.baselineReadingId, preview.baseline.readingId);
  assert.equal(held.requiresReconciliation, true);
  const audits = await prisma.auditLog.findMany({ where: { reason: 'reconciliation_history_reviewed', entityId: sectionId } });
  assert.equal(audits.length, 3);
  assert.ok(audits.every((audit) => audit.adminId === adminId && audit.newData.reviewedAt));
  const fresh = await hardware.read(weight);
  const ready = (await reconciliationPreview(sectionId, token)).body;
  assert.equal(ready.reading.readingId, fresh.body.readingId);
  assert.equal((await reconcile(sectionId, token, reconciliationSelection(ready))).status, 200);
  assertError(await reconcile(sectionId, token, batch), 409, 'SECTION_NOT_ON_HOLD');
});

test('historical reconciliation protects linked evidence and leaves unresolved events for their own workflow', async (t) => {
  const { token, adminId } = await actor();
  const { sectionId } = await fixture();
  const { hardware, copies } = await eventSection(t, token, sectionId, [350]);
  const event = await eventRead(hardware, 175);
  assert.equal(event.outcome, 'recorded');
  assert.equal((await placeCancellationHold(sectionId, token)).status, 200);
  const ids = await accumulateHoldReadings(hardware, 350, 36);
  const protectedReading = ids[0];
  const registration = await prisma.registrationSession.create({ data: {
    adminId, sectionId, bookId: copies[0].bookId, state: 'awaiting_book',
    beforeReadingId: protectedReading, beforeWeightGrams: 350,
  } });
  const batch = { operation: 'review_history', snapshotToken: 'a'.repeat(64), reviewedReadingIds: [protectedReading] };
  assertError(await reconcile(sectionId, token, batch), 409, 'RECONCILIATION_BLOCKED',
    { blockingReasons: ['ACTIVE_REGISTRATION'] });
  await prisma.registrationSession.update({ where: { registrationId: registration.registrationId },
    data: { state: 'failed', failedAt: new Date(), failureReason: 'Fixture review' } });
  const preview = (await reconciliationPreview(sectionId, token)).body;
  const offered = reviewSelection(preview);
  assert.deepEqual(offered.reviewedReadingIds, ids.slice(1, 33));
  assertError(await reconcile(sectionId, token, { ...offered, reviewedReadingIds: [protectedReading] }),
    409, 'RECONCILIATION_SNAPSHOT_CHANGED');
  assert.equal((await reconcile(sectionId, token, offered)).status, 200);
  assert.equal((await prisma.weightReading.findUniqueOrThrow({ where: { readingId: protectedReading } }))
    .processingStatus, 'queued');
  assert.equal((await prisma.weightEvent.findUniqueOrThrow({ where: { weightEventId: event.weightEventId } }))
    .resolutionStatus, 'unmatched');
  await hardware.read(350);
  const blocked = (await reconciliationPreview(sectionId, token)).body;
  assert.equal(blocked.eligible, false);
  assert.ok(blocked.blockingReasons.includes('UNRESOLVED_WEIGHT_EVENT'));
});

test('section reconciliation of an empty section detects stale snapshots and audits reviewed readings atomically', async (t) => {
  const { token, adminId } = await actor();
  const { sectionId } = await fixture();
  const controller = await registrationHardware(t, sectionId);
  assertError(await reconciliationPreview(sectionId), 401, 'ADMIN_AUTH_REQUIRED');
  assertError(await request(reconciliationPath(sectionId) + '?extra=1', { token }), 400, 'VALIDATION_ERROR');
  const unsafe = await controller.read(0, { measuredAt: new Date(Date.now() - 150_000).toISOString() });
  assert.equal(unsafe.body.processingStatus, 'review_required');
  const future = await controller.read(0, { measuredAt: new Date(Date.now() + 30_000).toISOString() });
  assert.equal(future.body.processingStatus, 'review_required');
  const untrusted = await reconciliationPreview(sectionId, token);
  assert.equal(untrusted.body.eligible, false);
  assert.ok(untrusted.body.blockingReasons.includes('UNSAFE_READING_EVIDENCE'));
  assert.ok(untrusted.body.readingsToReview.some(({ readingId }) => readingId === unsafe.body.readingId));
  const unstable = await controller.read(0, { stable: false });
  assert.equal(unstable.body.processingStatus, 'ignored');
  assert.ok((await reconciliationPreview(sectionId, token)).body.blockingReasons.includes('STABLE_READING_UNAVAILABLE'));
  const earlier = await controller.read(0);
  assert.equal(earlier.status, 201);
  const old = await reconciliationPreview(sectionId, token);
  assert.equal(old.body.eligible, true, JSON.stringify(old.body));
  const current = await controller.read(0);
  assert.equal(current.status, 201);
  const before = await snapshotApplicationRows(guard);
  assertError(await reconcile(sectionId, token, reconciliationSelection(old.body)), 409, 'RECONCILIATION_SNAPSHOT_CHANGED');
  const preview = await reconciliationPreview(sectionId, token);
  assert.equal(preview.headers.get('cache-control'), 'no-store');
  assert.equal(preview.body.expectedWeightGrams, '0');
  assert.equal(preview.body.differenceGrams, '0');
  const selection = reconciliationSelection(preview.body);
  assert.deepEqual(new Set(selection.reviewedReadingIds), new Set([unsafe.body.readingId, future.body.readingId, earlier.body.readingId]));
  assertError(await reconcile(sectionId, token, { ...selection, reviewedReadingIds: [] }),
    409, 'RECONCILIATION_SELECTION_MISMATCH');
  assertError(await reconcile(sectionId, token, { ...selection,
    reviewedReadingIds: [unsafe.body.readingId, unsafe.body.readingId.toUpperCase()] }), 400, 'VALIDATION_ERROR');
  assert.deepEqual(await snapshotApplicationRows(guard), before);
  await prisma.$executeRaw`ALTER TABLE audit_logs ADD CONSTRAINT reconciliation_fixture
    CHECK (entity_type <> 'section' OR reason IS DISTINCT FROM 'section_reconciled')`;
  try {
    assertError(await reconcile(sectionId, token, selection), 500, 'INTERNAL_ERROR');
    assert.deepEqual(await snapshotApplicationRows(guard), before);
  } finally {
    await prisma.$executeRaw`ALTER TABLE audit_logs DROP CONSTRAINT reconciliation_fixture`;
  }
  const done = await reconcile(sectionId, token, selection);
  assert.equal(done.status, 200, JSON.stringify(done.body));
  assert.equal(done.body.baseline.readingId, current.body.readingId);
  assert.equal(done.body.requiresReconciliation, false);
  assertError(await reconcile(sectionId, token, selection), 409, 'SECTION_NOT_ON_HOLD');
  const records = await prisma.weightReading.findMany({ orderBy: { sequence: 'asc' } });
  assert.deepEqual(records.map(({ processingStatus }) => processingStatus), ['ignored', 'ignored', 'ignored', 'ignored', 'processed']);
  const audits = await prisma.auditLog.findMany({ where: { entityType: 'weight_reading' } });
  assert.equal(audits.length, 4);
  assert.deepEqual(new Set(audits.map((row) => row.adminId)), new Set([adminId]));
  const reviewed = audits.find(({ entityId }) => entityId === unsafe.body.readingId);
  assert.equal(reviewed.previousData.processingStatus, 'review_required');
  assert.equal(reviewed.newData.processingStatus, 'ignored');
  assert.equal((await controller.read(0)).body.processingStatus, 'queued');
  const late = await controller.read(75, { measuredAt: done.body.baseline.verifiedAt });
  assert.equal(late.body.processingStatus, 'review_required');
  assert.equal((await prisma.section.findUnique({ where: { sectionId } })).requiresReconciliation, true);
});

test('section reconciliation requires exact identities, distinguishes open loans, and resumes ordinary matching', async (t) => {
  const { token } = await actor();
  const { sectionId, otherSectionId } = await fixture();
  const controller = await registrationHardware(t, sectionId);
  const { bookId } = await prisma.book.create({ data: { title: 'Reconciliation matching fixture', author: 'Fixture' } });
  const a = await prisma.bookCopy.create({ data: { bookId, sectionId, registeredWeight: '100.125' } });
  const b = await prisma.bookCopy.create({ data: { bookId, sectionId, registeredWeight: '250.375' } });
  const c = await prisma.bookCopy.create({ data: { bookId, sectionId: otherSectionId, registeredWeight: '100.125' } });
  await controller.read(500);
  const wrongWeight = await reconciliationPreview(sectionId, token);
  assert.equal(wrongWeight.body.eligible, false);
  assert.ok(wrongWeight.body.blockingReasons.includes('WEIGHT_MISMATCH'));
  await controller.read(350.5);
  const first = await reconciliationPreview(sectionId, token);
  assert.equal(first.body.eligible, true, JSON.stringify(first.body));
  assert.equal(first.body.expectedWeightGrams, '350.5');
  const selection = reconciliationSelection(first.body);
  assertError(await reconcile(sectionId, token, { ...selection, presentCopyIds: [b.copyId, c.copyId] }),
    409, 'RECONCILIATION_SELECTION_MISMATCH');
  assert.equal((await reconcile(sectionId, token, selection)).status, 200);

  const { processNextQueuedWeightReading } = await import('../../src/services/weight-resolution.service.js');
  assert.equal((await controller.read(250.375)).status, 201);
  assert.equal((await processNextQueuedWeightReading({ sectionId })).outcome, 'resolved');
  const { borrowingId } = await prisma.borrowing.findFirstOrThrow({ where: { copyId: a.copyId } });
  const confirmed = await request(`/api/v1/borrowings/${borrowingId}/confirm`, {
    method: 'POST', data: { borrowerName: 'Reconciliation Fixture' },
  });
  assert.equal(confirmed.status, 200);
  const hold = await request(`/api/v1/sections/${sectionId}`, {
    method: 'PATCH', token, data: { requiresReconciliation: true },
  });
  assert.equal(hold.status, 200, JSON.stringify(hold.body));
  await controller.read(250.375);
  const borrowed = await reconciliationPreview(sectionId, token);
  assert.equal(borrowed.body.eligible, true, JSON.stringify(borrowed.body));
  assert.deepEqual(borrowed.body.presentCopies, [{ copyId: b.copyId, registeredWeight: '250.375' }]);
  assert.deepEqual(borrowed.body.openBorrowings, [{ copyId: a.copyId, borrowingId, lifecycleStatus: 'borrowed' }]);
  assert.equal((await reconcile(sectionId, token, reconciliationSelection(borrowed.body))).status, 200);

  // The spare copy is on another populated section. Give its section a verified anchor
  // so ordinary cross-section safety gates can also be evaluated.
  const spare = await registrationHardware(t, otherSectionId);
  await spare.read(100.125);
  const sparePreview = await reconciliationPreview(otherSectionId, token);
  assert.equal((await reconcile(otherSectionId, token, reconciliationSelection(sparePreview.body))).status, 200);
  assert.equal((await controller.read(350.5)).status, 201);
  assert.equal((await processNextQueuedWeightReading({ sectionId })).outcome, 'resolved');
  assert.equal((await prisma.borrowing.findUnique({ where: { borrowingId } })).lifecycleStatus, 'returned');

  const archived = await request(`/api/v1/copies/${a.copyId}/archive`, {
    method: 'POST', token, data: { reason: 'Audit fixture withdraws the copy' },
  });
  assert.equal(archived.status, 200, JSON.stringify(archived.body));
  await controller.read(250.375);
  const corrected = await reconciliationPreview(sectionId, token);
  assert.equal(corrected.body.eligible, true, JSON.stringify(corrected.body));
  assert.equal((await reconcile(sectionId, token, reconciliationSelection(corrected.body))).status, 200);
  assert.equal((await prisma.bookCopy.findUnique({ where: { copyId: a.copyId } })).status, 'archived');
  assert.equal((await prisma.borrowing.findUnique({ where: { borrowingId } })).lifecycleStatus, 'returned');
});

test('section reconciliation recovers cancelled registration and retired-sensor evidence but blocks open events', async (t) => {
  const { token } = await actor();
  const { sectionId } = await fixture();
  const old = await registrationHardware(t, sectionId);
  const started = await registrationStart(sectionId, token, {
    title: 'Reconciliation recovery fixture', author: 'Fixture', physicalInventoryConfirmed: true,
  });
  assert.equal(started.status, 201);
  const reading = await old.read(0);
  assert.ok((await reconciliationPreview(sectionId, token)).body.blockingReasons.includes('ACTIVE_REGISTRATION'));
  const cancelled = await registrationWrite(started.body.registrationId, token, { reason: 'sensor_failure' }, 'cancel');
  assert.equal(cancelled.status, 200);
  assert.equal((await reconciliationPreview(sectionId, token)).body.reading, null);
  assert.equal((await retire(token, old.deviceId)).status, 204);
  const replacement = await registrationHardware(t, sectionId);
  await replacement.read(0);
  const preview = await reconciliationPreview(sectionId, token);
  assert.equal(preview.body.eligible, true, JSON.stringify(preview.body));
  assert.deepEqual(preview.body.readingsToReview.map(({ readingId }) => readingId), [reading.body.readingId]);
  assertError(await reconcile(sectionId, token, { ...reconciliationSelection(preview.body), readingId: reading.body.readingId }),
    409, 'RECONCILIATION_SELECTION_MISMATCH');
  assert.equal((await reconcile(sectionId, token, reconciliationSelection(preview.body))).status, 200);
  assert.equal((await prisma.weightReading.findUnique({ where: { readingId: reading.body.readingId } })).processingStatus, 'ignored');

  await replacement.read(100);
  const { processNextQueuedWeightReading } = await import('../../src/services/weight-resolution.service.js');
  const event = await processNextQueuedWeightReading({ sectionId });
  assert.equal(event.outcome, 'recorded');
  await replacement.read(0);
  const open = await reconciliationPreview(sectionId, token);
  assert.equal(open.body.eligible, false);
  assert.ok(open.body.blockingReasons.includes('UNRESOLVED_WEIGHT_EVENT'));
  const dismissed = await request(`/api/v1/admin/weight-events/${event.weightEventId}/resolve`, {
    method: 'POST', token, data: { action: 'dismiss', reason: 'invalid_detection' },
  });
  assert.equal(dismissed.status, 200, JSON.stringify(dismissed.body));
  await replacement.read(0);
  const reviewed = await reconciliationPreview(sectionId, token);
  assert.equal(reviewed.body.eligible, true, JSON.stringify(reviewed.body));
  assert.ok(reviewed.body.weightEvents.some(({ weightEventId }) => weightEventId === event.weightEventId));
  assert.equal((await reconcile(sectionId, token, reconciliationSelection(reviewed.body))).status, 200);
  const preserved = await prisma.weightEvent.findUnique({ where: { weightEventId: event.weightEventId } });
  assert.equal(preserved.resolutionStatus, 'dismissed');
  assert.equal((await prisma.weightReading.findUnique({ where: { readingId: preserved.readingId } })).processingStatus, 'processed');
});

test('section reconciliation blocks incomplete previews and serializes with live ingestion', async (t) => {
  const { token } = await actor();
  const { sectionId, otherSectionId } = await fixture();
  const controller = await registrationHardware(t, sectionId);
  const overloaded = await registrationHardware(t, otherSectionId);
  const first = await controller.read(0);
  assert.equal(first.status, 201);
  const preview = await reconciliationPreview(sectionId, token);
  const selection = reconciliationSelection(preview.body);
  const [submitted, newer] = await Promise.all([reconcile(sectionId, token, selection), controller.read(0)]);
  assert.equal(newer.status, 201);
  const state = await prisma.section.findUnique({ where: { sectionId } });
  if (submitted.status === 200) {
    assert.equal(state.baselineReadingId, first.body.readingId);
    assert.equal((await prisma.weightReading.findUnique({ where: { readingId: newer.body.readingId } }))
      .processingStatus, newer.body.processingStatus);
  } else {
    assertError(submitted, 409, 'RECONCILIATION_SNAPSHOT_CHANGED');
    assert.equal(state.baselineReadingId, null);
    assert.equal(state.requiresReconciliation, true);
  }
  const time = new Date(Date.now() - 1_000);
  await prisma.weightReading.createMany({ data: Array.from({ length: 34 }, (_, index) => ({
    sectionId: otherSectionId, deviceId: overloaded.deviceId, sensorId: overloaded.sensorId,
    weightGrams: 0, stable: true, processingStatus: 'queued', measuredAt: time, receivedAt: time,
    sequence: BigInt(index + 1), deviceMessageId: `bounded-${index}`,
  })) });
  const overflow = await reconciliationPreview(otherSectionId, token);
  assert.equal(overflow.body.eligible, false);
  assert.equal(overflow.body.snapshotToken, null);
  assert.equal(overflow.body.readingsToReview.length, 32);
  assert.ok(overflow.body.blockingReasons.includes('EVIDENCE_LIMIT_EXCEEDED'));
  const all = await snapshotApplicationRows(guard);
  assertError(await reconcile(otherSectionId, token, {
    readingId: overflow.body.reading.readingId, snapshotToken: 'a'.repeat(64),
    presentCopyIds: [], reviewedReadingIds: [], physicalInventoryConfirmed: true,
  }), 409, 'RECONCILIATION_BLOCKED', { blockingReasons: overflow.body.blockingReasons });
  assert.deepEqual(await snapshotApplicationRows(guard), all);
});

const resolveAdminEvent = (weightEventId, token, data) =>
  request(`/api/v1/admin/weight-events/${weightEventId}/resolve`, { method: 'POST', token, data });
const returnedCopies = (copyIds) => ({ action: 'select_return', copyIds, physicalReturnConfirmed: true });
const restoredCopies = (readingId, presentCopyIds = []) =>
  ({ action: 'confirm_restored_inventory', readingId, presentCopyIds, physicalInventoryConfirmed: true });

async function eventSection(t, token, sectionId, weights) {
  const hardware = await registrationHardware(t, sectionId);
  const { bookId } = await prisma.book.create({ data: { title: 'Advanced event fixture', author: 'Fixture' } });
  const copies = [];
  for (const weight of weights) {
    copies.push(await prisma.bookCopy.create({ data: { sectionId, bookId, registeredWeight: weight } }));
  }
  const total = weights.reduce((sum, weight) => sum + weight, 0);
  assert.equal((await hardware.read(total)).status, 201);
  const preview = await reconciliationPreview(sectionId, token);
  assert.equal(preview.body.eligible, true, JSON.stringify(preview.body));
  assert.equal((await reconcile(sectionId, token, reconciliationSelection(preview.body))).status, 200);
  return { hardware, copies, total };
}

async function eventRead(hardware, weight, sectionId = hardware.sectionId) {
  const { processNextQueuedWeightReading } = await import('../../src/services/weight-resolution.service.js');
  const reading = await hardware.read(weight);
  assert.equal(reading.status, 201, JSON.stringify(reading.body));
  return { readingId: reading.body.readingId, ...(await processNextQueuedWeightReading({ sectionId })) };
}

test('advanced weight event resolves offered original-section returns atomically and emits each return once', async (t) => {
  const { token, adminId } = await actor();
  const { sectionId, otherSectionId } = await fixture();
  const { hardware, copies: [a, b, c] } = await eventSection(t, token, sectionId, [100, 150, 250]);
  const { hardware: foreign, copies: [d, e] } = await eventSection(t, token, otherSectionId, [150, 250]);
  for (const [sensor, weights] of [[hardware, [400, 250, 0]], [foreign, [250, 0]]]) {
    for (const weight of weights) assert.equal((await eventRead(sensor, weight)).outcome, 'resolved');
  }
  const aLoan = await prisma.borrowing.findFirstOrThrow({ where: { copyId: a.copyId } });
  assert.equal((await request(`/api/v1/borrowings/${aLoan.borrowingId}/confirm`, {
    method: 'POST', data: { borrowerName: 'Advanced event fixture' },
  })).status, 200);
  const recorded = await eventRead(hardware, 250);
  assert.equal(recorded.outcome, 'recorded');
  const { weightEventId } = recorded;
  const before = await prisma.weightEvent.findUnique({ where: { weightEventId } });
  const offered = before.candidateCombinations.map((group) => group.map(({ copyId }) => copyId).sort());
  assert.ok(offered.some((ids) => ids.join() === [a.copyId, d.copyId].sort().join()));
  assert.ok(offered.some((ids) => ids.join() === e.copyId));
  const resolve = (ids) => resolveAdminEvent(weightEventId, token, returnedCopies(ids));
  for (const ids of [[a.copyId], [e.copyId], [a.copyId, d.copyId]]) {
    assertError(await resolve(ids), 409, 'WEIGHT_EVENT_RESOLUTION_CONFLICT');
  }
  await prisma.weightEvent.update({ where: { weightEventId }, data: { candidateCombinations: [] } });
  assertError(await resolve([a.copyId, b.copyId]), 409, 'WEIGHT_EVENT_RESOLUTION_CONFLICT');
  const legacy = before.candidateCombinations.map((group) => group.map(({ registeredWeightGrams: _weight, ...copy }) => copy));
  await prisma.weightEvent.update({ where: { weightEventId }, data: { candidateCombinations: legacy } });
  assertError(await resolve([a.copyId, b.copyId]), 409, 'WEIGHT_EVENT_RESOLUTION_CONFLICT');
  await prisma.weightEvent.update({ where: { weightEventId }, data: { candidateCombinations: before.candidateCombinations } });
  // A drift within tolerance preserves the matching sets but invalidates the historical offer.
  await prisma.bookCopy.update({ where: { copyId: b.copyId }, data: { registeredWeight: 151 } });
  assertError(await resolve([a.copyId, b.copyId]), 409, 'WEIGHT_EVENT_RESOLUTION_CONFLICT');
  await prisma.bookCopy.update({ where: { copyId: b.copyId }, data: { registeredWeight: 150 } });
  assert.equal((await foreign.read(0)).status, 201);
  assertError(await resolve([a.copyId, b.copyId]), 409, 'WEIGHT_EVENT_RESOLUTION_CONFLICT');
  const { processNextQueuedWeightReading } = await import('../../src/services/weight-resolution.service.js');
  assert.equal((await processNextQueuedWeightReading({ sectionId: otherSectionId })).outcome, 'no_change');
  const compatible = await hardware.read(251);
  assert.equal(compatible.status, 201);
  const stream = await openEventStream(origin);
  try {
    await assertEventHandshake(stream);
    await prisma.$executeRaw`ALTER TABLE audit_logs ADD CONSTRAINT return_audit_fixture CHECK (reason IS DISTINCT FROM 'verified_return_selection')`;
    const unchanged = await snapshotApplicationRows(guard);
    try {
      assertError(await resolve([a.copyId, b.copyId]), 500, 'INTERNAL_ERROR');
      assert.deepEqual(await snapshotApplicationRows(guard), unchanged);
    } finally {
      await prisma.$executeRaw`ALTER TABLE audit_logs DROP CONSTRAINT return_audit_fixture`;
    }
    const replies = await Promise.all([resolve([a.copyId, b.copyId]), resolve([b.copyId, a.copyId])]);
    assert.equal(replies[0].status, 200, JSON.stringify(replies[0].body));
    assert.deepEqual(replies[1].body, replies[0].body);
    const result = replies[0].body;
    for (const borrowing of result.borrowings) {
      await readReturnedFrame(stream, borrowing, sectionId);
      assert.equal((await prisma.borrowing.findUnique({ where: { borrowingId: borrowing.borrowingId } }))
        .lifecycleStatus, borrowing.copyId === a.copyId ? 'returned' : 'returned_unconfirmed');
    }
    assert.equal((await prisma.bookCopy.findUnique({ where: { copyId: c.copyId } })).status, 'awaiting_borrower_name');
    assertError(await resolve([c.copyId]), 409, 'WEIGHT_EVENT_RESOLUTION_CONFLICT');
    const marker = { borrowingId: randomUUID(), copyId: randomUUID(), weightEventId: randomUUID() };
    publishBorrowingPending(marker);
    assert.deepEqual(await readPendingEvent(stream), marker);
    assert.equal(await prisma.auditLog.count({ where: { entityId: weightEventId, adminId, reason: 'verified_return_selection' } }), 1);
    assert.deepEqual((await prisma.weightEvent.findUnique({ where: { weightEventId } })).candidateCombinations, before.candidateCombinations);
    assert.equal((await prisma.section.findUnique({ where: { sectionId } })).baselineReadingId, recorded.readingId);
    assert.equal((await prisma.weightReading.findUnique({ where: { readingId: compatible.body.readingId } })).processingStatus, 'queued');
    const { resolveUniqueReturn } = await import('../../src/services/weight-resolution.service.js');
    assert.equal((await resolveUniqueReturn({ sectionId, readingId: recorded.readingId })).outcome, 'already_resolved');
  } finally {
    stream.close();
  }
});

test('advanced weight event refuses a conflicting later observation and preserves the unresolved return', async (t) => {
  const { token } = await actor();
  const { sectionId } = await fixture();
  const { hardware, copies: [a, b] } = await eventSection(t, token, sectionId, [100, 100]);
  assert.equal((await eventRead(hardware, 0)).outcome, 'resolved');
  const recorded = await eventRead(hardware, 100);
  assert.equal(recorded.outcome, 'recorded');
  assert.equal((await hardware.read(0)).status, 201);
  const before = await snapshotApplicationRows(guard);
  assertError(await resolveAdminEvent(recorded.weightEventId, token, returnedCopies([a.copyId])), 409, 'WEIGHT_EVENT_RESOLUTION_CONFLICT');
  assert.deepEqual(await snapshotApplicationRows(guard), before);
  assert.equal((await prisma.bookCopy.findUnique({ where: { copyId: b.copyId } })).status, 'awaiting_borrower_name');
});

test('advanced weight event restores a wrong-section return before reconciliation and correct-section return', async (t) => {
  const { token, adminId } = await actor();
  const { sectionId: original, otherSectionId: detecting } = await fixture();
  const { hardware: home, copies: [loaned] } = await eventSection(t, token, original, [125]);
  const { hardware: wrong, copies: [present] } = await eventSection(t, token, detecting, [125]);
  assert.equal((await eventRead(home, 0)).outcome, 'resolved');
  const loan = await prisma.borrowing.findFirstOrThrow({ where: { copyId: loaned.copyId } });
  const event = await eventRead(wrong, 250);
  assert.equal(event.outcome, 'recorded');
  assertError(await resolveAdminEvent(event.weightEventId, token, returnedCopies([loaned.copyId])),
    409, 'WEIGHT_EVENT_RESOLUTION_CONFLICT');
  const departure = await wrong.read(250);
  assert.equal(departure.status, 201);
  assertError(await resolveAdminEvent(event.weightEventId, token, restoredCopies(departure.body.readingId, [present.copyId])),
    409, 'WEIGHT_EVENT_RESOLUTION_CONFLICT');
  const unsafe = await wrong.read(125, { measuredAt: new Date(Date.now() - 150_000).toISOString() });
  assert.equal(unsafe.body.processingStatus, 'review_required');
  assertError(await resolveAdminEvent(event.weightEventId, token, restoredCopies(unsafe.body.readingId, [present.copyId])),
    409, 'WEIGHT_EVENT_RESOLUTION_CONFLICT');
  const fresh = await wrong.read(125);
  assert.equal(fresh.status, 201);
  const priorSection = await prisma.section.findUnique({ where: { sectionId: detecting } });
  assertError(await resolveAdminEvent(event.weightEventId, token, restoredCopies(fresh.body.readingId, [loaned.copyId])),
    409, 'WEIGHT_EVENT_RESOLUTION_CONFLICT');
  const requested = restoredCopies(fresh.body.readingId, [present.copyId]);
  const completed = await resolveAdminEvent(event.weightEventId, token, requested);
  assert.equal(completed.status, 200, JSON.stringify(completed.body));
  assert.equal(completed.body.resolutionStatus, 'dismissed');
  const section = await prisma.section.findUnique({ where: { sectionId: detecting } });
  assert.equal(section.baselineReadingId, priorSection.baselineReadingId);
  assert.equal(section.requiresReconciliation, true);
  assert.deepEqual(await prisma.borrowing.findUnique({ where: { borrowingId: loan.borrowingId } }), loan);
  const replay = await resolveAdminEvent(event.weightEventId, token, requested);
  assert.deepEqual(replay.body, completed.body);
  assertError(await resolveAdminEvent(event.weightEventId, token, restoredCopies(departure.body.readingId, [present.copyId])),
    409, 'WEIGHT_EVENT_RESOLUTION_CONFLICT');
  assert.equal(await prisma.auditLog.count({ where: { entityId: event.weightEventId, adminId, reason: 'physical_inventory_restored' } }), 1);
  assert.equal((await reconciliationPreview(detecting, token)).body.eligible, false);
  assert.equal((await wrong.read(125)).status, 201);
  const preview = await reconciliationPreview(detecting, token);
  assert.equal(preview.body.eligible, true, JSON.stringify(preview.body));
  assert.equal((await reconcile(detecting, token, reconciliationSelection(preview.body))).status, 200);
  assert.equal((await eventRead(home, 125)).outcome, 'resolved');
  assert.equal((await prisma.borrowing.findUnique({ where: { borrowingId: loan.borrowingId } })).lifecycleStatus, 'returned_unconfirmed');
});

test('advanced weight event verifies restoration of an unmatched change and rolls back a failed audit', async (t) => {
  const { token } = await actor();
  const { sectionId } = await fixture();
  const { hardware } = await eventSection(t, token, sectionId, []);
  const event = await eventRead(hardware, 50);
  assert.equal(event.resolutionStatus, 'unmatched');
  const restored = await hardware.read(0);
  const action = restoredCopies(restored.body.readingId);
  const resolve = () => resolveAdminEvent(event.weightEventId, token, action);
  await prisma.$executeRaw`ALTER TABLE audit_logs ADD CONSTRAINT restoration_audit_fixture CHECK (reason IS DISTINCT FROM 'physical_inventory_restored')`;
  const before = await snapshotApplicationRows(guard);
  try {
    assertError(await resolve(), 500, 'INTERNAL_ERROR');
    assert.deepEqual(await snapshotApplicationRows(guard), before);
  } finally {
    await prisma.$executeRaw`ALTER TABLE audit_logs DROP CONSTRAINT restoration_audit_fixture`;
  }
  assert.equal((await resolve()).status, 200);
  assert.equal((await hardware.read(0)).status, 201);
  const preview = await reconciliationPreview(sectionId, token);
  assert.equal(preview.body.eligible, true, JSON.stringify(preview.body));
  assert.equal((await reconcile(sectionId, token, reconciliationSelection(preview.body))).status, 200);
  assert.equal(await prisma.borrowing.count(), 0);
  assert.equal((await prisma.weightEvent.findUnique({ where: { weightEventId: event.weightEventId } })).resolutionStatus, 'dismissed');
});

const cancelLoan = (borrowingId, token, data) =>
  request(`/api/v1/admin/borrowings/${borrowingId}/cancel`, { method: 'POST', token, data });
const cancellationInput = (readingId, presentCopyIds) =>
  ({ reason: 'incorrect_borrowing', readingId, presentCopyIds, physicalInventoryConfirmed: true });
const placeCancellationHold = (sectionId, token) => request(`/api/v1/sections/${sectionId}`, {
  method: 'PATCH', token, data: { requiresReconciliation: true },
});

async function registerAuditCopy(sectionId, token, hardware, before, weight) {
  const started = await registrationStart(sectionId, token, {
    title: 'Verification fixture', author: 'Fixture', physicalInventoryConfirmed: true,
  });
  assert.equal(started.status, 201);
  const step = (action) => registrationWrite(started.body.registrationId, token, { action });
  await hardware.read(before);
  assert.equal((await step('capture_before')).status, 200);
  assert.equal((await step('placed')).status, 202);
  await hardware.read(before + weight);
  const completed = await step('finalize');
  assert.equal(completed.status, 200);
  assert.deepEqual((await step('finalize')).body, completed.body);
  return completed.body.copyId;
}

for (const commissioned of [false, true]) {
  for (const stage of ['before capture', 'after capture', 'after placement', 'before finalize']) {
    test(`Final audit fault ${stage} during ${commissioned ? 'commissioned' : 'initial'} registration`, async (t) => {
      const { token } = await actor();
      const { sectionId } = await fixture();
      const hardware = commissioned ? (await eventSection(t, token, sectionId, [])).hardware
        : await registrationHardware(t, sectionId);
      const section = () => prisma.section.findUniqueOrThrow({ where: { sectionId } });
      const original = await section();
      const started = await registrationStart(sectionId, token, {
        title: 'Interrupted', author: 'Fixture', physicalInventoryConfirmed: true,
      });
      assert.equal(started.status, 201);
      const step = (action) => registrationWrite(started.body.registrationId, token, { action });
      await hardware.read(0);
      if (stage !== 'before capture') assert.equal((await step('capture_before')).status, 200);
      if (stage === 'after placement' || stage === 'before finalize') assert.equal((await step('placed')).status, 202);
      if (stage === 'before finalize') await hardware.read(100);
      assert.equal((await hardware.heartbeat('error')).status, 200);
      assert.equal((await hardware.heartbeat()).status, 200);
      if (stage === 'after placement') await hardware.read(100);
      const action = stage === 'before capture' ? 'capture_before' : stage === 'after capture' ? 'placed' : 'finalize';
      assert.equal((await step(action)).status, 409);
      assert.equal((await step('finalize')).status, 409);
      const held = await section();
      assert.equal(held.requiresReconciliation, true);
      assert.ok(held.weightEvidenceAfter);
      assert.equal(held.baselineReadingId, original.baselineReadingId);
      assert.deepEqual(held.baselineVerifiedAt, original.baselineVerifiedAt);
      assert.equal(await prisma.bookCopy.count({ where: { sectionId } }), 0);
      assert.equal((await registrationWrite(started.body.registrationId, token, { reason: 'sensor_failure' }, 'cancel')).status, 200);
      await hardware.read(0);
      const preview = (await reconciliationPreview(sectionId, token)).body;
      assert.equal(preview.eligible, true, JSON.stringify(preview.blockingReasons));
      assert.equal((await reconcile(sectionId, token, reconciliationSelection(preview))).status, 200);
      await registerAuditCopy(sectionId, token, hardware, 0, 100);
      assert.equal(await prisma.bookCopy.count({ where: { sectionId } }), 1);
    });
  }
}

test('Final audit rejects either timestamp at the persisted weight boundary', async () => {
  const { afterWeightBoundary } = await import('../../src/services/section-capacity.service.js');
  const cutoff = new Date(1000);
  const later = new Date(1001);
  const section = { weightEvidenceAfter: cutoff };
  assert.equal(afterWeightBoundary(section, { measuredAt: cutoff, receivedAt: later }), false);
  assert.equal(afterWeightBoundary(section, { measuredAt: later, receivedAt: cutoff }), false);
  assert.equal(afterWeightBoundary(section, { measuredAt: later, receivedAt: later }), true);
});

test('Final audit preserves legacy explicit IDs and refuses incomplete digest evidence', async () => {
  const { replayInventory } = await import('../../src/services/admin-reconciliation.service.js');
  const presentCopyIds = [randomUUID(), randomUUID()].sort();
  const legacy = { presentCopyIds: presentCopyIds.join(',') };
  assert.deepEqual(replayInventory(legacy, { presentCopyIds }), { presentCopyIds });
  assert.deepEqual(replayInventory({ presentCopyIds: '' }, { presentCopyIds: [] }), { presentCopyIds: [] });
  const presentCopyDigest = createHash('sha256').update(presentCopyIds.join('\n')).digest('hex');
  assert.equal(replayInventory({ presentCopyIds: presentCopyDigest }, {
    presentCopyCount: 2, presentCopyDigest, inventorySnapshotToken: 'b'.repeat(64),
  }), null);
});

test('Final audit capacity reduction needs a fresh post-fault measurement', async (t) => {
  const { token } = await actor();
  const { sectionId } = await fixture();
  const { hardware } = await eventSection(t, token, sectionId, [100]);
  await hardware.heartbeat('error');
  await hardware.heartbeat();
  const reduce = () => configureCapacity(sectionId, token, 200);
  const before = await snapshotApplicationRows(guard);
  assertError(await reduce(), 409, 'SECTION_CAPACITY_MEASUREMENT_UNVERIFIED', { sectionId, proposedMaxWeightGrams: '200' });
  assert.deepEqual(await snapshotApplicationRows(guard), before);
  await hardware.read(100);
  const changed = await reduce();
  assert.equal(changed.status, 200);
  assert.equal(changed.body.requiresReconciliation, true);
  const committed = await snapshotApplicationRows(guard);
  assert.deepEqual((await reduce()).body, changed.body);
  assert.deepEqual(await snapshotApplicationRows(guard), committed);
});

for (const cancellation of [true, false]) {
  for (const size of [3, 33]) {
    test(`Final audit digest ${cancellation ? 'cancellation' : 'restoration'} with ${size} copies`, async (t) => {
      const { token } = await actor();
      const { sectionId } = await fixture();
      const { hardware, copies, total } = await eventSection(t, token, sectionId, Array(size - 1).fill(100));
      const target = await registerAuditCopy(sectionId, token, hardware, total, 40);
      const ids = [...copies.map(({ copyId }) => copyId), target].sort();
      const event = await eventRead(hardware, cancellation ? total : total + 90);
      if (cancellation) {
        assert.deepEqual(event.copyIds, [target]);
        await placeCancellationHold(sectionId, token);
      } else assert.equal(event.resolutionStatus, 'unmatched');
      const entityId = cancellation ? (await prisma.borrowing.findFirstOrThrow({ where: { copyId: target } })).borrowingId
        : event.weightEventId;
      const send = (body) => cancellation ? cancelLoan(entityId, token, body) : resolveAdminEvent(entityId, token, body);
      const observed = await hardware.read(total + 40);
      const preview = (await reconciliationPreview(sectionId, token)).body;
      const common = { readingId: observed.body.readingId, physicalInventoryConfirmed: true,
        ...(cancellation ? { reason: 'incorrect_borrowing' } : { action: 'confirm_restored_inventory' }) };
      const digest = (values) => createHash('sha256').update(values.join('\n')).digest('hex');
      const data = { ...common, inventorySnapshotToken: preview.inventorySnapshotToken,
        presentCopyCount: size, presentCopyDigest: digest(ids) };
      const conflict = cancellation ? 'BORROWING_CANCELLATION_CONFLICT' : 'WEIGHT_EVENT_RESOLUTION_CONFLICT';
      const reason = cancellation ? 'incorrect_borrowing' : 'physical_inventory_restored';
      if (cancellation) assertError(await send({ ...data, presentCopyCount: size - 1,
        presentCopyDigest: digest(ids.filter((id) => id !== target)) }), 409, conflict);
      const stream = await openEventStream(origin);
      t.after(() => stream.close());
      await assertEventHandshake(stream);
      await prisma.$executeRaw`ALTER TABLE audit_logs ADD CONSTRAINT replay_failure_fixture
        CHECK (reason NOT IN ('incorrect_borrowing', 'physical_inventory_restored'))`;
      try {
        const before = await snapshotApplicationRows(guard);
        assertError(await send(data), 500, 'INTERNAL_ERROR');
        assert.deepEqual(await snapshotApplicationRows(guard), before);
      } finally {
        await prisma.$executeRaw`ALTER TABLE audit_logs DROP CONSTRAINT replay_failure_fixture`;
      }
      const [first, concurrent] = await Promise.all([send(data), send(data)]);
      assert.equal(first.status, 200, JSON.stringify(first.body));
      assert.deepEqual(concurrent.body, first.body);
      if (cancellation) {
        assert.equal(first.body.presentCopyCount, size);
        assert.equal(first.body.presentCopyDigest, data.presentCopyDigest);
        assert.equal(first.body.presentCopyIds, undefined);
        assert.notEqual((await reconciliationPreview(sectionId, token)).body.inventorySnapshotToken, data.inventorySnapshotToken);
      } else assert.equal(first.body.resolutionStatus, 'dismissed');
      assert.equal(await prisma.auditLog.count({ where: { entityId, reason } }), 1);
      const committed = await snapshotApplicationRows(guard);
      assert.deepEqual((await send(data)).body, first.body);
      for (const change of [{ presentCopyCount: 999 }, { inventorySnapshotToken: 'f'.repeat(64) },
        { presentCopyDigest: 'a'.repeat(64) }, { readingId: randomUUID() }]) {
        assertError(await send({ ...data, ...change }), 409, conflict);
      }
      assertError(await send({ ...common, presentCopyIds: ids.slice(0, 32) }), 409, conflict);
      assert.deepEqual(await snapshotApplicationRows(guard), committed);
      const marker = { borrowingId: randomUUID(), copyId: randomUUID(), weightEventId: randomUUID() };
      publishBorrowingPending(marker);
      assert.deepEqual(await readPendingEvent(stream), marker);
    });
  }
}

test('borrowing cancellation corrects a pending loan atomically and requires fresh reconciliation', async (t) => {
  const { token, adminId } = await actor();
  const { sectionId, otherSectionId } = await fixture();
  const { hardware, copies: [target, present] } = await eventSection(t, token, sectionId, [145, 310]);
  const { copies: [substitute] } = await eventSection(t, token, otherSectionId, [145]);
  const removed = await eventRead(hardware, 310);
  assert.equal(removed.outcome, 'resolved');
  const loan = await prisma.borrowing.findFirstOrThrow({ where: { copyId: target.copyId } });
  const ids = [target.copyId, present.copyId];
  const early = await hardware.read(455);
  const oldInput = cancellationInput(early.body.readingId, ids);
  assertError(await cancelLoan(loan.borrowingId, token, oldInput), 409, 'BORROWING_CANCELLATION_CONFLICT');
  assert.equal((await placeCancellationHold(sectionId, token)).status, 200);
  assertError(await cancelLoan(loan.borrowingId, token, oldInput), 409, 'BORROWING_CANCELLATION_CONFLICT');
  const absent = await hardware.read(310);
  assertError(await cancelLoan(loan.borrowingId, token, cancellationInput(absent.body.readingId, ids)),
    409, 'BORROWING_CANCELLATION_CONFLICT');
  const observed = await hardware.read(455);
  const data = cancellationInput(observed.body.readingId, ids);
  const beforeCancellation = await reconciliationPreview(sectionId, token);
  assert.equal(beforeCancellation.body.reading.readingId, data.readingId);
  assert.deepEqual(beforeCancellation.body.presentCopies.map(({ copyId }) => copyId), [present.copyId]);
  assert.ok(beforeCancellation.body.blockingReasons.includes('WEIGHT_MISMATCH'));
  assertError(await cancelLoan(loan.borrowingId, null, data), 401, 'ADMIN_AUTH_REQUIRED');
  assertError(await cancelLoan(loan.borrowingId, hardwareToken, data), 401, 'ADMIN_AUTH_REQUIRED');
  assertError(await cancelLoan(randomUUID(), token, data), 404, 'BORROWING_NOT_FOUND');
  assertError(await cancelLoan(loan.borrowingId, token, { ...data, presentCopyIds: [target.copyId, target.copyId.toUpperCase()] }),
    400, 'VALIDATION_ERROR');
  assertError(await cancelLoan(loan.borrowingId, token, { ...data, presentCopyIds: [substitute.copyId, present.copyId] }),
    409, 'BORROWING_CANCELLATION_CONFLICT');
  assert.deepEqual(await prisma.borrowing.findUnique({ where: { borrowingId: loan.borrowingId } }), loan);

  const stream = await openEventStream(origin);
  let receipt;
  try {
    await assertEventHandshake(stream);
    await prisma.$executeRaw`ALTER TABLE audit_logs ADD CONSTRAINT cancellation_audit_fixture
      CHECK (reason IS DISTINCT FROM 'incorrect_borrowing')`;
    const before = await snapshotApplicationRows(guard);
    try {
      assertError(await cancelLoan(loan.borrowingId, token, data), 500, 'INTERNAL_ERROR');
      assert.deepEqual(await snapshotApplicationRows(guard), before);
    } finally {
      await prisma.$executeRaw`ALTER TABLE audit_logs DROP CONSTRAINT cancellation_audit_fixture`;
    }
    const replies = await Promise.all([cancelLoan(loan.borrowingId, token, data),
      cancelLoan(loan.borrowingId, token, { ...data, presentCopyIds: [...ids].reverse() })]);
    assert.equal(replies[0].status, 200, JSON.stringify(replies[0].body));
    assert.deepEqual(replies[1].body, replies[0].body);
    receipt = replies[0].body;
    assert.equal(receipt.cancelledByAdminId, adminId);
    assert.equal(receipt.copyStatus, 'available');
    assert.equal(receipt.requiresReconciliation, true);
    assert.equal(receipt.lifecycleStatus, 'cancelled');
    assert.equal(receipt.returnEventId, null);
    assert.equal(receipt.returnedAt, null);
    assert.equal(receipt.cancellationReason, 'incorrect_borrowing');
    assert.equal(receipt.removalEventId, loan.removalEventId);
    assert.equal(receipt.readingId, observed.body.readingId);
    assertError(await cancelLoan(loan.borrowingId, token, oldInput), 409, 'BORROWING_CANCELLATION_CONFLICT');
    const marker = { borrowingId: randomUUID(), copyId: randomUUID(), weightEventId: randomUUID() };
    publishBorrowingPending(marker);
    assert.deepEqual(await readPendingEvent(stream), marker);
  } finally {
    stream.close();
  }

  const stored = await prisma.borrowing.findUnique({ where: { borrowingId: loan.borrowingId } });
  assert.deepEqual(stored, { ...loan, lifecycleStatus: 'cancelled',
    cancelledByAdminId: adminId, cancelledAt: new Date(receipt.cancelledAt), cancellationReason: data.reason });
  const [audit] = await prisma.auditLog.findMany({ where: { entityId: loan.borrowingId, reason: data.reason } });
  assert.equal(audit.adminId, adminId);
  assert.equal(audit.previousData.lifecycleStatus, 'awaiting_borrower_name');
  assert.equal(audit.previousData.copyStatus, 'awaiting_borrower_name');
  assert.equal(audit.newData.copyStatus, 'available');
  assert.equal(audit.newData.deviceId, hardware.deviceId);
  assert.equal(audit.newData.sensorId, hardware.sensorId);
  assert.deepEqual(audit.newData.presentCopyIds.split(','), [...ids].sort());
  assert.equal(await prisma.auditLog.count({ where: { entityId: loan.borrowingId, reason: data.reason } }), 1);
  assert.equal(await prisma.weightEvent.count({ where: { sectionId } }), 1);
  assert.equal((await prisma.section.findUnique({ where: { sectionId } })).baselineReadingId, removed.readingId);
  assert.equal((await prisma.weightReading.findUnique({ where: { readingId: data.readingId } })).processingStatus, 'queued');
  assert.equal((await reconciliationPreview(sectionId, token)).body.reading, null);
  const { resolveUniqueRemoval } = await import('../../src/services/weight-resolution.service.js');
  assert.equal((await resolveUniqueRemoval({ sectionId, readingId: removed.readingId })).outcome, 'already_resolved');
  assert.equal((await hardware.read(455)).status, 201);
  const preview = await reconciliationPreview(sectionId, token);
  assert.equal(preview.body.eligible, true, JSON.stringify(preview.body));
  assert.equal((await reconcile(sectionId, token, reconciliationSelection(preview.body))).status, 200);
  assert.equal((await eventRead(hardware, 310)).outcome, 'resolved');
  assert.equal((await eventRead(hardware, 455)).outcome, 'resolved');
  assert.equal(await prisma.borrowing.count({ where: { copyId: target.copyId, lifecycleStatus: 'returned_unconfirmed' } }), 1);
  assert.deepEqual((await cancelLoan(loan.borrowingId, token, data)).body, receipt);
});

test('borrowing cancellation preserves confirmed names and can explicitly establish a timed hold on a held section', async (t) => {
  const { token, adminId } = await actor();
  const { token: otherToken } = await actor();
  const { sectionId, otherSectionId } = await fixture();
  const { hardware, copies: [copy] } = await eventSection(t, token, sectionId, [200]);
  const { hardware: other } = await eventSection(t, token, otherSectionId, []);
  const elsewhere = await other.read(0);
  assert.equal((await eventRead(hardware, 0)).outcome, 'resolved');
  const pending = await prisma.borrowing.findFirstOrThrow({ where: { copyId: copy.copyId } });
  const { borrowingId } = pending;
  assert.equal((await request(`/api/v1/borrowings/${borrowingId}/confirm`, {
    method: 'POST', data: { borrowerName: 'Confirmed Cancellation Fixture' },
  })).status, 200);
  const original = await prisma.borrowing.findUnique({ where: { borrowingId } });
  const unsafe = await hardware.read(200, { measuredAt: new Date(Date.now() - 150_000).toISOString() });
  assert.equal(unsafe.body.processingStatus, 'review_required');
  const early = await hardware.read(200);
  assertError(await cancelLoan(borrowingId, token, cancellationInput(early.body.readingId, [copy.copyId])),
    409, 'BORROWING_CANCELLATION_CONFLICT');
  assert.equal((await placeCancellationHold(sectionId, token)).status, 200);
  assert.equal((await placeCancellationHold(sectionId, token)).status, 200);
  assert.equal(await prisma.auditLog.count({ where: { entityId: sectionId, reason: 'manual_reconciliation_required' } }), 1);
  assertError(await cancelLoan(borrowingId, token, cancellationInput(elsewhere.body.readingId, [copy.copyId])),
    409, 'BORROWING_CANCELLATION_CONFLICT');
  const unstable = await hardware.read(200, { stable: false });
  assertError(await cancelLoan(borrowingId, token, cancellationInput(unstable.body.readingId, [copy.copyId])),
    409, 'BORROWING_CANCELLATION_CONFLICT');
  const future = await hardware.read(200, { measuredAt: new Date(Date.now() + 30_000).toISOString() });
  assert.equal(future.body.processingStatus, 'review_required');
  assertError(await cancelLoan(borrowingId, token, cancellationInput(future.body.readingId, [copy.copyId])),
    409, 'BORROWING_CANCELLATION_CONFLICT');
  const fresh = await hardware.read(200);
  const data = cancellationInput(fresh.body.readingId, [copy.copyId]);
  const response = await cancelLoan(borrowingId, token, data);
  assert.equal(response.status, 200, JSON.stringify(response.body));
  assert.deepEqual(await prisma.borrowing.findUnique({ where: { borrowingId } }), {
    ...original, lifecycleStatus: 'cancelled', cancellationReason: data.reason,
    cancelledByAdminId: adminId, cancelledAt: new Date(response.body.cancelledAt),
  });
  const audit = await prisma.auditLog.findFirstOrThrow({ where: { entityId: borrowingId, reason: data.reason } });
  assert.equal(audit.adminId, adminId);
  assert.equal(audit.previousData.lifecycleStatus, 'borrowed');
  assert.equal(audit.previousData.copyStatus, 'borrowed');
  assert.equal(Object.keys(audit.previousData).some((key) => /borrowerName/.test(key)), false);
  assert.equal(Object.hasOwn(response.body, 'borrowerName'), false);
  assert.deepEqual((await cancelLoan(borrowingId, otherToken, data)).body, response.body);
});

test('borrowing cancellation rejects returned loans, active registration, unresolved events and newer incompatible evidence', async (t) => {
  const { token, adminId } = await actor();
  const { sectionId, otherSectionId } = await fixture();
  const { hardware, copies: [copy] } = await eventSection(t, token, sectionId, [120]);
  const { hardware: other, copies: [otherCopy] } = await eventSection(t, token, otherSectionId, [130]);
  assert.equal((await eventRead(other, 0)).outcome, 'resolved');
  const returnedReading = await eventRead(other, 130);
  assert.equal(returnedReading.outcome, 'resolved');
  const returned = await prisma.borrowing.findFirstOrThrow({ where: { copyId: otherCopy.copyId } });
  assertError(await cancelLoan(returned.borrowingId, token, cancellationInput(returnedReading.readingId, [otherCopy.copyId])),
    409, 'BORROWING_CANCELLATION_CONFLICT');

  assert.equal((await eventRead(hardware, 0)).outcome, 'resolved');
  const open = await prisma.borrowing.findFirstOrThrow({ where: { copyId: copy.copyId } });
  const unresolved = await eventRead(hardware, 159);
  assert.equal(unresolved.outcome, 'recorded');
  assert.equal((await placeCancellationHold(sectionId, token)).status, 200);
  const observed = await hardware.read(120);
  const action = cancellationInput(observed.body.readingId, [copy.copyId]);
  const before = await snapshotApplicationRows(guard);
  assertError(await cancelLoan(open.borrowingId, token, action), 409, 'BORROWING_CANCELLATION_CONFLICT');
  assert.deepEqual(await snapshotApplicationRows(guard), before);
  const restored = await hardware.read(0);
  assert.equal((await resolveAdminEvent(unresolved.weightEventId, token, restoredCopies(restored.body.readingId))).status, 200);

  const evidence = await hardware.read(120);
  const fresh = cancellationInput(evidence.body.readingId, [copy.copyId]);
  const registration = await prisma.registrationSession.create({ data: { adminId, sectionId, bookId: copy.bookId } });
  const active = await snapshotApplicationRows(guard);
  assertError(await cancelLoan(open.borrowingId, token, fresh), 409, 'BORROWING_CANCELLATION_CONFLICT');
  assert.deepEqual(await snapshotApplicationRows(guard), active);
  await prisma.registrationSession.delete({ where: { registrationId: registration.registrationId } });
  const newer = await hardware.read(0);
  assert.equal(newer.status, 201);
  assertError(await cancelLoan(open.borrowingId, token, fresh), 409, 'BORROWING_CANCELLATION_CONFLICT');
  assert.deepEqual(await prisma.borrowing.findUnique({ where: { borrowingId: open.borrowingId } }), open);
});

test('borrowing cancellation serializes against confirmation, ordinary return and newer ingestion', async (t) => {
  const { token } = await actor();
  const { sectionId } = await fixture();
  const { hardware, copies: [copy] } = await eventSection(t, token, sectionId, [125]);
  assert.equal((await eventRead(hardware, 0)).outcome, 'resolved');
  const { borrowingId } = await prisma.borrowing.findFirstOrThrow({ where: { copyId: copy.copyId } });
  assert.equal((await placeCancellationHold(sectionId, token)).status, 200);
  const selected = await hardware.read(125);
  const previous = cancellationInput(selected.body.readingId, [copy.copyId]);
  const { resolveUniqueReturn } = await import('../../src/services/weight-resolution.service.js');
  const [cancellation, confirmation, ordinary, newer] = await Promise.all([
    cancelLoan(borrowingId, token, previous),
    request(`/api/v1/borrowings/${borrowingId}/confirm`, { method: 'POST', data: { borrowerName: 'Racing fixture' } }),
    resolveUniqueReturn({ sectionId, readingId: previous.readingId }),
    hardware.read(125),
  ]);
  assert.equal(confirmation.status, 409);
  assert.equal(ordinary.reason, 'RECONCILIATION_REQUIRED');
  assert.equal(newer.status, 201);
  if (cancellation.status === 409) {
    assert.equal((await prisma.borrowing.findUnique({ where: { borrowingId } })).lifecycleStatus, 'awaiting_borrower_name');
    const recovered = await cancelLoan(borrowingId, token, cancellationInput(newer.body.readingId, [copy.copyId]));
    assert.equal(recovered.status, 200, JSON.stringify(recovered.body));
  } else {
    assert.equal(cancellation.status, 200, JSON.stringify(cancellation.body));
  }
  assert.equal(await prisma.auditLog.count({ where: { entityId: borrowingId, reason: 'incorrect_borrowing' } }), 1);
  const loan = await prisma.borrowing.findUnique({ where: { borrowingId } });
  assert.equal(loan.lifecycleStatus, 'cancelled');
  assert.equal(loan.confirmedAt, null);
  assert.equal(loan.returnedAt, null);
  assert.equal((await prisma.section.findUnique({ where: { sectionId } })).requiresReconciliation, true);
});

function simulatedLed(persisted = { generation: 0 }) {
  let active;
  let revision = 0;
  let deadline = 0;
  function illuminated(now) {
    if (now >= deadline) active = undefined;
    return Boolean(active);
  }
  return { persisted, illuminated, apply({ commandId, payload }, now, trustedClock = true) {
    illuminated(now);
    if (payload.mode === 'locate_lease') {
      if (payload.generation <= persisted.generation) return false;
      persisted.generation = payload.generation;
      active = commandId;
      revision = 0;
      deadline = now + payload.durationMs;
      return true;
    }
    if (!active || payload.targetCommandId !== active || payload.generation !== persisted.generation ||
        payload.revision <= revision || (payload.mode === 'locate_deadline' && !trustedClock)) return false;
    revision = payload.revision;
    if (payload.mode === 'locate_release') active = undefined;
    else {
      deadline = Date.parse(payload.offAt);
      illuminated(now);
    }
    return true;
  } };
}

async function leaseHardware(t, sectionId) {
  const { deviceId } = await prisma.device.create({ data: led(sectionId) });
  const oldControllers = process.env.SMART_BOOKSHELF_DEVICE_CONTROLLERS;
  const oldUpgrade = process.env.SMART_BOOKSHELF_LOCATE_LEASE_DEVICE_IDS;
  const configuration = controllerConfig([deviceId]);
  process.env.SMART_BOOKSHELF_DEVICE_CONTROLLERS = configuration;
  const gate = (value = JSON.stringify([deviceId])) => { process.env.SMART_BOOKSHELF_LOCATE_LEASE_DEVICE_IDS = value; };
  gate();
  let listener;
  let child;
  let base;
  const close = async () => {
    if (listener?.listening) await new Promise((resolve) => listener.close(resolve));
    if (child && child.exitCode === null && child.signalCode === null) {
      child.kill();
      await once(child, 'exit');
    }
  };
  const restart = async () => {
    await close();
    const hardwareApp = express();
    hardwareApp.use(express.json({ reviver: captureReadingNumbers }));
    hardwareApp.use('/api/v1/devices', createDeviceRouter(configuration));
    hardwareApp.use(errorHandler);
    listener = hardwareApp.listen(0, '127.0.0.1');
    await once(listener, 'listening');
    base = `http://127.0.0.1:${listener.address().port}`;
  };
  t.after(async () => {
    await close();
    if (oldUpgrade === undefined) delete process.env.SMART_BOOKSHELF_LOCATE_LEASE_DEVICE_IDS;
    else process.env.SMART_BOOKSHELF_LOCATE_LEASE_DEVICE_IDS = oldUpgrade;
    process.env.SMART_BOOKSHELF_DEVICE_CONTROLLERS = oldControllers;
  });
  await restart();
  const restartBackend = async () => {
    await close();
    child = spawn(process.execPath, ['--input-type=module', '-e', `
      import { app } from './src/app.js';
      const server = app.listen(0, '127.0.0.1', () => process.send(server.address().port));
    `], { env: process.env, stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
    const [port] = await once(child, 'message', { signal: AbortSignal.timeout(10_000) });
    base = `http://127.0.0.1:${port}`;
  };
  const path = `/api/v1/devices/${deviceId}`;
  const send = (suffix, options = {}) => request(path + suffix, { base, token: hardwareToken, ...options });
  const heartbeat = async () => {
    const result = await send('/heartbeat', {
      method: 'POST', data: { deviceId, status: 'online', reportedAt: new Date().toISOString() },
    });
    assert.equal(result.status, 200);
  };
  const poll = async () => {
    const result = await send('/commands');
    assert.equal(result.status, 200, JSON.stringify(result.body));
    return result.body.items;
  };
  const ack = (commandId, status, failureReason) => send(`/commands/${commandId}/ack`, {
    method: 'POST', data: { status, ...(failureReason && { failureReason }) },
  });
  const locate = async (copyId) => {
    const result = await request(`/api/v1/copies/${copyId}/locate`, { method: 'POST' });
    assert.equal(result.status, 202, JSON.stringify(result.body));
    return result.body.commandId;
  };
  await heartbeat();
  return { deviceId, heartbeat, poll, ack, locate, gate, restartBackend };
}

async function completeLedCommand(hardware, command) {
  assert.equal((await hardware.ack(command.commandId, 'accepted')).status, 200);
  assert.equal((await hardware.ack(command.commandId, 'completed')).status, 200);
}

const pulse = (token, sectionId) => request(`/api/v1/admin/sections/${sectionId}/led`, {
  method: 'POST', token, data: { state: 'on', durationMs: 10_000 },
});

test('LED lifecycle simulator applies 30s, removal plus 120s, and return plus 10s without replay or revival', () => {
  const controller = simulatedLed();
  const epoch = Date.parse('2026-12-12T12:00:00.000Z');
  const on = { commandId: randomUUID(), payload: { mode: 'locate_lease', generation: 1, durationMs: 30_000 } };
  const update = (revision, seconds) => ({ payload: { mode: 'locate_deadline', targetCommandId: on.commandId,
    generation: 1, revision, offAt: new Date(epoch + seconds * 1000).toISOString() } });
  assert.equal(controller.apply(on, epoch), true);
  assert.equal(controller.apply(on, epoch + 10_000), false);
  assert.equal(controller.apply(update(1, 140), epoch + 21_000, false), false);
  assert.equal(controller.apply(update(1, 140), epoch + 29_999), true);
  assert.equal(controller.illuminated(epoch + 139_999), true);
  assert.equal(controller.illuminated(epoch + 140_000), false);
  assert.equal(controller.apply(update(2, 150), epoch + 140_001), false);

  const shorter = simulatedLed();
  assert.equal(shorter.apply(on, epoch), true);
  assert.equal(shorter.apply(update(1, 140), epoch + 20_000), true);
  assert.equal(shorter.apply(update(2, 145), epoch + 136_000), true);
  assert.equal(shorter.apply(update(1, 220), epoch + 137_000), false);
  assert.equal(shorter.illuminated(epoch + 144_999), true);
  assert.equal(shorter.illuminated(epoch + 145_000), false);

  const disconnected = simulatedLed();
  assert.equal(disconnected.apply(on, epoch), true);
  assert.equal(disconnected.illuminated(epoch + 29_999), true);
  assert.equal(disconnected.illuminated(epoch + 30_000), false);
  assert.equal(disconnected.apply(update(1, 140), epoch + 30_001), false);
  const restarted = simulatedLed(disconnected.persisted);
  assert.equal(restarted.illuminated(epoch + 30_002), false);
  assert.equal(restarted.apply(on, epoch + 30_003), false);
});

test('LED lifecycle extends a located pending loan, then releases once on confirmation despite preparation failure', async (t) => {
  const { token } = await actor();
  const { sectionId } = await fixture();
  const { hardware: scale, copies: [copy] } = await eventSection(t, token, sectionId, [170]);
  const hardware = await leaseHardware(t, sectionId);
  assert.deepEqual(await hardware.poll(), []);
  const onId = await hardware.locate(copy.copyId);
  assert.equal(await hardware.locate(copy.copyId), onId);
  const before = await snapshotApplicationRows(guard);
  const [on] = await hardware.poll();
  assert.deepEqual(on.payload, { state: 'on', mode: 'locate_lease', copyId: copy.copyId, generation: 1, durationMs: 30000 });
  assert.deepEqual(await snapshotApplicationRows(guard), before);
  await completeLedCommand(hardware, on);
  assertError(await pulse(token, sectionId), 409, 'LED_COMMAND_IN_PROGRESS');
  assertError(await retire(token, hardware.deviceId), 409, 'LED_COMMAND_IN_PROGRESS');
  const removal = await eventRead(scale, 0);
  assert.equal(removal.outcome, 'resolved');
  const observed = await prisma.weightReading.findUnique({ where: { readingId: removal.readingId } });
  const replay = await scale.read(0, { readingId: observed.deviceMessageId, sequence: Number(observed.sequence),
    measuredAt: observed.measuredAt.toISOString() });
  assert.equal(replay.status, 200);
  assert.equal(replay.body.readingId, observed.readingId);
  const event = await prisma.weightEvent.findUnique({ where: { weightEventId: removal.weightEventId } });
  const loan = await prisma.borrowing.findFirstOrThrow({ where: { copyId: copy.copyId } });
  await hardware.heartbeat();
  await hardware.heartbeat();
  const [pending] = await hardware.poll();
  assert.deepEqual(pending.payload, { mode: 'locate_deadline', targetCommandId: onId,
    generation: 1, revision: 1, offAt: new Date(event.resolvedAt.getTime() + 120_000).toISOString() });
  await completeLedCommand(hardware, pending);
  await hardware.heartbeat();
  assert.deepEqual(await hardware.poll(), []);
  assert.equal((await prisma.borrowing.findUnique({ where: { borrowingId: loan.borrowingId } })).lifecycleStatus, 'awaiting_borrower_name');
  const confirm = () => request(`/api/v1/borrowings/${loan.borrowingId}/confirm`, {
    method: 'POST', data: { borrowerName: 'LED lifecycle fixture' },
  });
  await prisma.$executeRaw`ALTER TABLE device_commands ADD CONSTRAINT fixture_no_release CHECK (payload->>'mode' IS DISTINCT FROM 'locate_release')`;
  try {
    assert.equal((await confirm()).status, 200);
    await hardware.heartbeat();
    assert.deepEqual(await hardware.poll(), []);
    assert.equal((await prisma.borrowing.findUnique({ where: { borrowingId: loan.borrowingId } })).lifecycleStatus, 'borrowed');
  } finally {
    await prisma.$executeRaw`ALTER TABLE device_commands DROP CONSTRAINT fixture_no_release`;
  }
  await hardware.restartBackend();
  await hardware.heartbeat();
  assert.equal((await confirm()).status, 200);
  await hardware.heartbeat();
  const [off] = await hardware.poll();
  assert.deepEqual(off.payload, { state: 'off', mode: 'locate_release', targetCommandId: onId, generation: 1, revision: 2 });
  await completeLedCommand(hardware, off);
  assert.equal((await hardware.ack(off.commandId, 'completed')).status, 200);
  await hardware.heartbeat();
  assert.deepEqual(await hardware.poll(), []);
  assert.equal(await prisma.deviceCommand.count({ where: { deviceId: hardware.deviceId } }), 3);
  assert.equal((await pulse(token, sectionId)).status, 202);
  assert.deepEqual((await hardware.poll())[0].payload, { state: 'on', durationMs: 10_000 });
});

test('LED lifecycle delivers an overdue unconfirmed-return deadline and protects a newer Locate', async (t) => {
  const { token } = await actor();
  const { sectionId } = await fixture();
  const { hardware: scale, copies: [copy, other] } = await eventSection(t, token, sectionId, [170, 260]);
  const hardware = await leaseHardware(t, sectionId);
  const onId = await hardware.locate(copy.copyId);
  const [on] = await hardware.poll();
  await completeLedCommand(hardware, on);
  const simulator = simulatedLed();
  const appliedAt = Date.now();
  assert.equal(simulator.apply(on, appliedAt), true);
  assert.equal((await eventRead(scale, 260)).outcome, 'resolved');
  await hardware.heartbeat();
  const [pending] = await hardware.poll();
  assert.equal(simulator.apply(pending, Date.now()), true);
  await completeLedCommand(hardware, pending);
  const returned = await eventRead(scale, 430);
  assert.equal(returned.outcome, 'resolved');
  const event = await prisma.weightEvent.findUnique({ where: { weightEventId: returned.weightEventId } });
  const due = event.resolvedAt.getTime() + 10_000;
  await prisma.$executeRaw`ALTER TABLE device_commands ADD CONSTRAINT fixture_no_terminal CHECK ((payload->>'revision') IS DISTINCT FROM '2')`;
  try {
    await hardware.heartbeat();
    assert.deepEqual(await hardware.poll(), []);
    assert.equal((await prisma.borrowing.findFirstOrThrow({ where: { copyId: copy.copyId } })).lifecycleStatus, 'returned_unconfirmed');
  } finally {
    await prisma.$executeRaw`ALTER TABLE device_commands DROP CONSTRAINT fixture_no_terminal`;
  }
  await delay(Math.max(0, due + 50 - Date.now()));
  await hardware.heartbeat();
  const [terminal] = await hardware.poll();
  assert.deepEqual(terminal.payload, { mode: 'locate_deadline', targetCommandId: onId, generation: 1, revision: 2,
    offAt: new Date(due).toISOString() });
  assert.equal(terminal.expiresAt, new Date(due + 30_000).toISOString());
  assert.equal(simulator.apply(terminal, Date.now()), true);
  assert.equal(simulator.illuminated(Date.now()), false);
  assert.equal((await prisma.borrowing.findFirstOrThrow({ where: { copyId: copy.copyId } })).lifecycleStatus, 'returned_unconfirmed');
  const nextId = await hardware.locate(other.copyId);
  const [next] = await hardware.poll();
  assert.equal(next.commandId, nextId);
  assert.equal(next.payload.generation, 2);
  assert.equal(simulator.apply(next, Date.now()), true);
  assert.equal(simulator.apply(on, Date.now()), false);
  assert.equal(simulator.apply(terminal, Date.now()), false);
  assert.equal(simulator.illuminated(Date.now()), true);
  assert.equal((await hardware.ack(terminal.commandId, 'accepted')).body.error.code, 'COMMAND_STATE_CONFLICT');
  assert.deepEqual((await hardware.poll()).map(({ commandId }) => commandId), [nextId]);
  const sameCopyNew = await hardware.locate(copy.copyId);
  assert.notEqual(sameCopyNew, onId);
  assert.equal((await hardware.poll())[0].payload.generation, 3);
});

test('LED lifecycle never renews an unused timer or resets generations after delivery expiry', async (t) => {
  const { token } = await actor();
  const { sectionId } = await fixture();
  const { copies: [copy] } = await eventSection(t, token, sectionId, [170]);
  const hardware = await leaseHardware(t, sectionId);
  const firstId = await hardware.locate(copy.copyId);
  const [first] = await hardware.poll();
  const simulated = simulatedLed();
  const at = Date.now();
  assert.equal(simulated.apply(first, at), true);
  await completeLedCommand(hardware, first);
  assert.equal(await hardware.locate(copy.copyId), firstId);
  await hardware.heartbeat();
  assert.equal(simulated.illuminated(at + 30_000), false);
  assert.equal(await prisma.borrowing.count(), 0);
  assert.equal(await prisma.deviceCommand.count({ where: { deviceId: hardware.deviceId } }), 1);
  const completedAt = new Date(Date.now() - 31_000);
  await prisma.deviceCommand.update({ where: { commandId: firstId }, data: {
    issuedAt: new Date(completedAt.getTime() - 1000), acceptedAt: completedAt, completedAt,
    expiresAt: new Date(completedAt.getTime() + 29_000),
  } });
  const secondId = await hardware.locate(copy.copyId);
  assert.equal((await hardware.poll())[0].payload.generation, 2);
  const expiry = new Date(Date.now() - 10);
  await prisma.deviceCommand.update({ where: { commandId: secondId }, data: {
    issuedAt: new Date(expiry.getTime() - 30_000), expiresAt: expiry,
  } });
  assert.equal((await hardware.ack(secondId, 'accepted')).body.error.code, 'COMMAND_EXPIRED');
  assert.equal((await hardware.ack(secondId, 'expired')).status, 200);
  assert.deepEqual(await hardware.poll(), []);
  await hardware.locate(copy.copyId);
  assert.equal((await hardware.poll())[0].payload.generation, 3);
});

test('LED lifecycle ignores unacknowledged Locate and borrowing without Locate and gates legacy hardware explicitly', async (t) => {
  const { token } = await actor();
  const { sectionId } = await fixture();
  const { hardware: scale, copies: [copy, other] } = await eventSection(t, token, sectionId, [170, 260]);
  const hardware = await leaseHardware(t, sectionId);
  hardware.gate(JSON.stringify([hardware.deviceId, randomUUID()]));
  const legacyId = await hardware.locate(copy.copyId);
  assert.deepEqual((await hardware.poll())[0].payload, { state: 'on', durationMs: 10000 });
  hardware.gate();
  const conflict = await request(`/api/v1/copies/${copy.copyId}/locate`, { method: 'POST' });
  assert.equal(conflict.status, 409);
  assert.equal(conflict.body.error.code, 'LED_COMMAND_IN_PROGRESS');
  const expiredAt = new Date(Date.now() - 5);
  await prisma.deviceCommand.update({ where: { commandId: legacyId },
    data: { issuedAt: new Date(expiredAt.getTime() - 30_000), expiresAt: expiredAt } });
  assert.equal((await hardware.ack(legacyId, 'expired')).status, 200);
  const unacknowledged = await hardware.locate(copy.copyId);
  assert.equal((await eventRead(scale, 260)).outcome, 'resolved');
  await hardware.heartbeat();
  assert.equal(await prisma.deviceCommand.count({ where: { deviceId: hardware.deviceId } }), 2);
  await completeLedCommand(hardware, { commandId: unacknowledged });
  await hardware.heartbeat();
  assert.deepEqual(await hardware.poll(), []);
  assert.equal((await eventRead(scale, 0)).outcome, 'resolved');
  const loan = await prisma.borrowing.findFirstOrThrow({ where: { copyId: other.copyId } });
  assert.equal((await request(`/api/v1/borrowings/${loan.borrowingId}/confirm`, {
    method: 'POST', data: { borrowerName: 'Borrowing without Locate' },
  })).status, 200);
  await hardware.heartbeat();
  assert.equal(await prisma.deviceCommand.count({ where: { deviceId: hardware.deviceId } }), 2);
});

test('Phase 6 connected HTTP setup, registered inventory, Locate, borrowing, and return', async (t) => {
  const { provisionAdmin } = await import('../../src/services/admin-accounts.js');
  const { readConfirmedFrame } = await import('./event-stream.js');
  const { processNextQueuedWeightReading } = await import('../../src/services/weight-resolution.service.js');
  const email = 'connected-phase-six@example.invalid';
  const password = 'Synthetic connected workflow password';
  await provisionAdmin(prisma, email, password);
  const api = async (path, status, options) => {
    const response = await request('/api/v1' + path, options);
    assert.equal(response.status, status, JSON.stringify(response.body));
    return response.body;
  };
  const write = (path, status, data, token) => api(path, status, { method: 'POST', data, token });
  const { accessToken: token, admin: { adminId } } = await write('/admin/auth/login', 200, { email, password });
  const { bookcaseId } = await write('/bookcases', 201, { name: 'Connected workflow bookcase' }, token);
  const sections = [];
  for (const shelfNumber of [1, 2]) {
    const shelf = await write('/bookcases/' + bookcaseId + '/shelves', 201, { shelfNumber }, token);
    assert.deepEqual(shelf.sections.map(({ position, side }) => [position, side]), [[1, 'left'], [2, 'right']]);
    sections.push(...shelf.sections);
  }

  const devices = [];
  for (const { sectionId } of sections) {
    assert.equal((await request(`/api/v1/sections/${sectionId}`, {
      method: 'PATCH', token, data: { maxWeightGrams: 5000 },
    })).status, 200);
    const scale = assertCreated(await post(token, sensor(sectionId)), sensor(sectionId));
    const light = assertCreated(await post(token, led(sectionId)), led(sectionId));
    devices.push({ scale, light });
  }
  const main = devices[0];
  const configuration = controllerConfig(devices.flatMap(({ scale, light }) => [scale.deviceId, light.deviceId]));
  const previous = [process.env.SMART_BOOKSHELF_DEVICE_CONTROLLERS, process.env.SMART_BOOKSHELF_LOCATE_LEASE_DEVICE_IDS];
  process.env.SMART_BOOKSHELF_DEVICE_CONTROLLERS = configuration;
  process.env.SMART_BOOKSHELF_LOCATE_LEASE_DEVICE_IDS = JSON.stringify([main.light.deviceId]);
  t.after(() => {
    for (const [index, name] of ['SMART_BOOKSHELF_DEVICE_CONTROLLERS', 'SMART_BOOKSHELF_LOCATE_LEASE_DEVICE_IDS'].entries()) {
      if (previous[index] === undefined) delete process.env[name];
      else process.env[name] = previous[index];
    }
  });
  const controller = express();
  controller.use(express.json({ reviver: captureReadingNumbers }));
  controller.use('/api/v1/devices', createDeviceRouter(configuration));
  controller.use(errorHandler);
  const listener = controller.listen(0, '127.0.0.1');
  t.after(() => new Promise((resolve) => listener.close(resolve)));
  await once(listener, 'listening');
  const base = 'http://127.0.0.1:' + listener.address().port;
  const deviceApi = (device, path, status, data) => api('/devices/' + device.deviceId + path, status,
    { base, token: hardwareToken, ...(data !== undefined && { method: 'POST', data }) });
  const heartbeat = (device) => deviceApi(device, '/heartbeat', 200, {
    deviceId: device.deviceId, reportedAt: new Date().toISOString(), status: 'online',
  });
  const sequences = new Map();
  const reading = async (scale, weightGrams) => {
    await delay(5);
    const sequence = (sequences.get(scale.deviceId) ?? 0) + 1;
    sequences.set(scale.deviceId, sequence);
    return deviceApi(scale, '/readings', 201, {
      deviceId: scale.deviceId, sectionId: scale.sectionId, sensorId: scale.sensorId,
      readingId: 'connected-' + sequence, sequence, weightGrams, stable: true, measuredAt: new Date().toISOString(),
    });
  };
  for (const { scale, light } of devices) {
    await heartbeat(scale);
    await heartbeat(light);
    const initial = await reading(scale, 0);
    const preview = await reconciliationPreview(scale.sectionId, token);
    assert.equal(preview.body.eligible, true, JSON.stringify(preview.body));
    assert.equal(preview.body.reading.readingId, initial.readingId);
    assert.equal((await reconcile(scale.sectionId, token, reconciliationSelection(preview.body))).status, 200);
  }
  const listed = await list(token);
  assert.equal(listed.status, 200);
  assert.equal(listed.body.items.length, 8);
  assert.ok(listed.body.items.every(({ effectiveStatus }) => effectiveStatus === 'online'));

  const { sectionId } = main.scale;
  const registered = [];
  for (const [title, beforeWeight, afterWeight, expectedWeight] of [
    ['Connected First Book', 0, 123.456, '123.456'],
    ['Connected Second Book', 123.456, 345.679, '222.223'],
  ]) {
    const start = await registrationStart(sectionId, token, {
      title, author: 'Connected fixture', physicalInventoryConfirmed: true,
    });
    assert.equal(start.status, 201, JSON.stringify(start.body));
    const { registrationId, bookId } = start.body;
    const advance = (action) => registrationWrite(registrationId, token, { action });
    await reading(main.scale, beforeWeight);
    assert.equal((await advance('capture_before')).status, 200);
    assert.equal((await advance('placed')).status, 202);
    await reading(main.scale, afterWeight);
    const finalized = await advance('finalize');
    assert.equal(finalized.status, 200, JSON.stringify(finalized.body));
    const { copyId } = finalized.body;
    assert.deepEqual(await prisma.bookCopy.findUnique({ where: { copyId }, select: {
      sectionId: true, status: true, registeredWeight: true,
    } }).then(({ registeredWeight, ...copy }) => ({ ...copy, registeredWeight: registeredWeight.toFixed() })),
    { sectionId, status: 'available', registeredWeight: expectedWeight });
    assert.equal(await prisma.auditLog.count({ where: { adminId, entityId: registrationId } }), 4);
    assert.equal(await prisma.auditLog.count({ where: { adminId, entityId: copyId, action: 'book_copy.create' } }), 1);
    registered.push({ bookId, copyId });
  }

  const { bookId, copyId } = registered[0];
  const search = await api('/books?q=connected%20first', 200);
  assert.deepEqual(search.items.map((book) => book.bookId), [bookId]);
  const location = await api('/copies/' + copyId + '/location', 200);
  assert.equal(location.sectionId, sectionId);
  assert.equal(location.status, 'available');
  assert.equal((await api('/copies/' + copyId, 200)).status, 'available');
  assert.equal(await prisma.deviceCommand.count(), 0);
  const poll = async () => (await deviceApi(main.light, '/commands', 200)).items;
  const simulator = simulatedLed();
  const apply = async (command) => {
    const now = Date.now();
    const acknowledge = (status) => deviceApi(main.light, '/commands/' + command.commandId + '/ack', 200, { status });
    await acknowledge('accepted');
    assert.equal(simulator.apply(command, now), true);
    await acknowledge('completed');
  };
  const locatePath = '/copies/' + copyId + '/locate';
  const located = await write(locatePath, 202);
  assert.deepEqual(await write(locatePath, 202), located);
  const [on] = await poll();
  assert.equal(on.commandId, located.commandId);
  assert.equal(on.payload.copyId, copyId);
  await apply(on);
  assert.equal(simulator.illuminated(Date.now()), true);

  const firstStream = await openEventStream(origin);
  t.after(() => firstStream.close());
  await assertEventHandshake(firstStream);
  await reading(main.scale, 222.223);
  const removal = await processNextQueuedWeightReading({ sectionId });
  assert.equal(removal.outcome, 'resolved', JSON.stringify(removal));
  const pending = await readPendingEvent(firstStream);
  assert.equal(pending.copyId, copyId);
  assert.equal(pending.weightEventId, removal.weightEventId);
  firstStream.close();
  assert.ok((await api('/borrowings/pending', 200)).items.some(({ borrowingId }) => borrowingId === pending.borrowingId));
  assert.equal((await api('/copies/' + copyId, 200)).status, 'awaiting_borrower_name');
  await heartbeat(main.light);
  const [hold] = await poll();
  assert.equal(hold.payload.revision, 1);
  await apply(hold);
  assert.equal(simulator.illuminated(Date.now()), true);

  const secondStream = await openEventStream(origin);
  t.after(() => secondStream.close());
  await assertEventHandshake(secondStream);
  const confirmation = '/borrowings/' + pending.borrowingId + '/confirm';
  const borrower = { borrowerName: 'Connected fixture borrower' };
  const confirmed = await write(confirmation, 200, borrower);
  await readConfirmedFrame(secondStream, pending);
  assert.deepEqual(await write(confirmation, 200, borrower), confirmed);
  assert.equal((await api('/copies/' + copyId, 200)).status, 'borrowed');
  const history = () => api('/borrowings/history?copyId=' + copyId, 200);
  assert.equal((await history()).items[0].lifecycleStatus, 'borrowed');
  await heartbeat(main.light);
  const [off] = await poll();
  assert.deepEqual(off.payload, { state: 'off', mode: 'locate_release', targetCommandId: on.commandId,
    generation: on.payload.generation, revision: 2 });
  await apply(off);
  assert.equal(simulator.illuminated(Date.now()), false);

  const returnedReading = await reading(main.scale, 345.679);
  const returned = await processNextQueuedWeightReading({ sectionId });
  assert.equal(returned.outcome, 'resolved', JSON.stringify(returned));
  await readReturnedFrame(secondStream, pending, sectionId);
  secondStream.close();
  assert.equal((await api('/copies/' + copyId, 200)).status, 'available');
  assert.equal((await history()).items[0].lifecycleStatus, 'returned');
  assert.equal((await history()).items[0].borrowingId, pending.borrowingId);
  const baseline = await prisma.section.findUniqueOrThrow({ where: { sectionId } });
  assert.equal(baseline.baselineReadingId, returnedReading.readingId);
  assert.equal(baseline.baselineWeightGrams.toFixed(), '345.679');
  assert.equal(await prisma.weightEventCopy.count({ where: { weightEventId: returned.weightEventId, copyId } }), 1);
  assert.equal(await prisma.deviceCommand.count({ where: { deviceId: main.light.deviceId, status: 'completed' } }), 3);
});
