import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { after, before, test } from 'node:test';
import { effectiveDeviceStatus, recordHeartbeat } from '../../src/services/device.service.js';
import { countApplicationRows, snapshotApplicationRows, testUrlString, verifyTestDatabase } from './test-database.js';

const guard = await verifyTestDatabase();
process.env.DATABASE_URL = testUrlString;
const { prisma, disconnectDatabase } = await import('../../src/config/database.js');
const id = (number) => `72000000-0000-4000-8000-${String(number).padStart(12, '0')}`;
const sensor = id(4), led = id(5), other = id(6), retired = id(7), unknown = id(8);
const token = randomBytes(32).toString('hex');
const otherToken = randomBytes(32).toString('hex');
const digest = (value) => createHash('sha256').update(value).digest('hex');
const configuration = [
  { tokenDigest: digest(token), deviceIds: [sensor, led, retired, unknown] },
  { tokenDigest: digest(otherToken), deviceIds: [other] },
];
const listeners = [];
let origin;
let fixturesCreated = false;

async function listen(configurationValue, variant) {
  if (configurationValue === undefined) delete process.env.SMART_BOOKSHELF_DEVICE_CONTROLLERS;
  else process.env.SMART_BOOKSHELF_DEVICE_CONTROLLERS = configurationValue;
  const { app } = await import(`../../src/app.js?${variant}`);
  const server = app.listen(0, '127.0.0.1');
  listeners.push(server);
  await once(server, 'listening');
  return `http://127.0.0.1:${server.address().port}`;
}

before(async () => {
  await prisma.$transaction(async (tx) => {
    await tx.bookcase.create({ data: { bookcaseId: id(1), name: 'Device heartbeat fixture' } });
    await tx.shelf.create({ data: { shelfId: id(2), bookcaseId: id(1), shelfNumber: 1 } });
    await tx.section.createMany({ data: [
      { sectionId: id(3), shelfId: id(2), position: 1, side: 'left' },
      { sectionId: id(9), shelfId: id(2), position: 2, side: 'right' },
    ] });
    await tx.device.createMany({ data: [
      { deviceId: sensor, sectionId: id(3), type: 'weight_sensor', hardwareAddress: 'test-sensor' },
      { deviceId: led, sectionId: id(3), type: 'led', hardwareAddress: 'test-led' },
      { deviceId: other, sectionId: id(9), type: 'led', hardwareAddress: 'test-other' },
      { deviceId: retired, sectionId: id(3), type: 'led', hardwareAddress: 'test-retired', retiredAt: new Date() },
    ] });
  });
  fixturesCreated = true;
  origin = await listen(JSON.stringify(configuration), 'configured');
});

after(async () => {
  try {
    await Promise.all(listeners.map((server) => new Promise((resolve) => server.close(resolve))));
    if (fixturesCreated) {
      await prisma.$transaction([
        prisma.device.deleteMany({ where: { deviceId: { in: [sensor, led, other, retired] } } }),
        prisma.section.deleteMany({ where: { sectionId: { in: [id(3), id(9)] } } }),
        prisma.shelf.delete({ where: { shelfId: id(2) } }),
        prisma.bookcase.delete({ where: { bookcaseId: id(1) } }),
      ]);
    }
    assert.ok(Object.values(await countApplicationRows(guard)).every((count) => count === 0));
  } finally {
    try { await disconnectDatabase(); } finally { await guard.end(); }
  }
});

function heartbeat(deviceId, { base = origin, credential = token, fields = {}, noAuth = false } = {}) {
  return fetch(`${base}/api/v1/devices/${deviceId}/heartbeat`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(noAuth ? {} : { Authorization: `Bearer ${credential}` }),
    },
    body: JSON.stringify({ deviceId, status: 'online', reportedAt: new Date().toISOString(), ...fields }),
  });
}

async function expectError(response, status, code) {
  assert.equal(response.status, status);
  const body = await response.text();
  for (const secret of [token, otherToken, digest(token), digest(otherToken)]) {
    assert.ok(!body.includes(secret));
  }
  const { error } = JSON.parse(body);
  assert.equal(error.code, code);
  assert.match(error.requestId, /^[\da-f-]{36}$/);
}

test('one controller reports independent status for its sensor and LED using server receipt timestamps', async (t) => {
  const before = await snapshotApplicationRows(guard);
  const started = Date.now();
  const reportedAt = new Date(started - 10_000).toISOString();
  const response = await heartbeat(sensor, {
    fields: { firmwareVersion: '1.0.0', reportedAt },
  });
  assert.equal(response.status, 200);
  const receipt = await response.json();
  assert.deepEqual(Object.keys(receipt).sort(), ['deviceId', 'receivedAt']);
  assert.equal(receipt.deviceId, sensor);
  assert.ok(Date.parse(receipt.receivedAt) >= started && Date.parse(receipt.receivedAt) <= Date.now());
  const ledResponse = await heartbeat(led, { fields: { status: 'error' } });
  assert.equal(ledResponse.status, 200);
  const rows = await prisma.device.findMany({ where: { deviceId: { in: [sensor, led] } }, orderBy: { deviceId: 'asc' } });
  assert.deepEqual(rows.map(({ status, lastSeenAt }) => [status, lastSeenAt.toISOString()]), [
    ['online', receipt.receivedAt], ['error', (await ledResponse.json()).receivedAt],
  ]);
  for (const { deviceId, status, lastSeenAt } of rows) {
    const prior = before.devices.map((record) => JSON.parse(record)).find((record) => record.device_id === deviceId);
    t.diagnostic(JSON.stringify({
      deviceId, before: { status: prior.status, lastSeenAt: prior.last_seen_at },
      after: { status, lastSeenAt }, ...(deviceId === sensor && { reportedAt, receipt }),
    }));
  }
  const after = await snapshotApplicationRows(guard);
  for (const snapshot of [before, after]) {
    snapshot.devices = snapshot.devices.filter((record) => ![sensor, led].includes(JSON.parse(record).device_id));
  }
  assert.deepEqual(after, before);
});

test('credentials are required and access is scoped before checking device existence', async () => {
  const before = await snapshotApplicationRows(guard);
  await expectError(await heartbeat(sensor, { noAuth: true }), 401, 'DEVICE_UNAUTHENTICATED');
  await expectError(await heartbeat(sensor, { credential: '0'.repeat(64) }), 401, 'DEVICE_UNAUTHENTICATED');
  await expectError(await heartbeat(other), 403, 'DEVICE_FORBIDDEN');
  await expectError(await heartbeat(unknown, { credential: otherToken }), 403, 'DEVICE_FORBIDDEN');
  await expectError(await heartbeat(unknown), 404, 'DEVICE_NOT_FOUND');
  await expectError(await heartbeat(retired), 404, 'DEVICE_NOT_FOUND');
  assert.deepEqual(await snapshotApplicationRows(guard), before);
});

test('invalid and stale heartbeat requests leave every row unchanged', async () => {
  const before = await snapshotApplicationRows(guard);
  await expectError(await heartbeat('invalid'), 400, 'VALIDATION_ERROR');
  for (const fields of [
    { deviceId: led }, { status: 'offline' }, { firmwareVersion: null },
    { firmwareVersion: 'v'.repeat(65) }, { reportedAt: '2026-02-30T12:00:00Z' },
    { reportedAt: '2026-02-01T12:00:00+00:00' }, { output: 'on' }, { reportedAt: undefined },
  ]) {
    await expectError(await heartbeat(sensor, { fields }), 400, 'VALIDATION_ERROR');
  }
  for (const offset of [-31_000, 6_000]) {
    await expectError(await heartbeat(sensor, {
      fields: { reportedAt: new Date(Date.now() + offset).toISOString() },
    }), 409, 'HEARTBEAT_STALE');
  }
  assert.deepEqual(await snapshotApplicationRows(guard), before);
});

test('concurrent and repeated heartbeats do not rewind lastSeenAt', async () => {
  const reports = await Promise.all(Array.from({ length: 5 }, () => heartbeat(sensor)));
  const receipts = await Promise.all(reports.map(async (response) => {
    assert.equal(response.status, 200);
    return Date.parse((await response.json()).receivedAt);
  }));
  assert.equal(await recordHeartbeat(sensor, 'error', new Date(Math.min(...receipts) - 1000)), true);
  const row = await prisma.device.findUniqueOrThrow({ where: { deviceId: sensor } });
  assert.equal(row.status, 'online');
  assert.equal(row.lastSeenAt.getTime(), Math.max(...receipts));
  assert.equal(await recordHeartbeat(retired, 'online', new Date()), false);
});

test('effective status derives offline at the documented boundary and a fresh heartbeat restores it', async () => {
  const now = new Date();
  assert.equal(effectiveDeviceStatus({ status: 'online', lastSeenAt: null }, now), 'offline');
  const boundary = new Date(now.getTime() - 30_000);
  assert.equal(effectiveDeviceStatus({ status: 'online', lastSeenAt: boundary }, now), 'online');
  assert.equal(effectiveDeviceStatus({ status: 'error', lastSeenAt: boundary }, now), 'error');
  await prisma.device.update({
    where: { deviceId: led }, data: { lastSeenAt: new Date(boundary.getTime() - 1), status: 'error' },
  });
  const loadLed = () => prisma.device.findUniqueOrThrow({ where: { deviceId: led } });
  assert.equal(effectiveDeviceStatus(await loadLed(), now), 'offline');
  assert.equal((await heartbeat(led)).status, 200);
  assert.equal(effectiveDeviceStatus(await loadLed()), 'online');
});

test('missing or invalid controller configuration fails closed while inventory and health still work', async () => {
  const before = await snapshotApplicationRows(guard);
  for (const [value, variant] of [
    [undefined, 'missing'],
    [JSON.stringify([...configuration, { tokenDigest: digest(token), deviceIds: [other] }]), 'duplicate'],
    [JSON.stringify([configuration[0], { tokenDigest: 'invalid', deviceIds: [other] }]), 'invalid'],
  ]) {
    const base = await listen(value, variant);
    await expectError(await heartbeat(sensor, { base }), 503, 'SERVICE_UNAVAILABLE');
    assert.equal((await fetch(base + '/api/health')).status, 200);
    const section = await fetch(base + `/api/v1/sections/${id(3)}`);
    assert.equal(section.status, 200);
    assert.deepEqual(Object.keys((await section.json()).devices.led).sort(), ['effectiveStatus', 'lastSeenAt', 'status']);
  }
  assert.deepEqual(await snapshotApplicationRows(guard), before);
});
