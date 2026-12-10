import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { after, before, test } from 'node:test';
import { countApplicationRows, snapshotApplicationRows, testUrlString, verifyTestDatabase } from './test-database.js';

const guard = await verifyTestDatabase();
process.env.DATABASE_URL = testUrlString;
const id = (number) => `75000000-0000-4000-8000-${String(number).padStart(12, '0')}`;
const sensor = id(5), led = id(6), retired = id(7);
const clock = Date.parse('2026-12-10T12:01:00Z');
const token = randomBytes(32).toString('hex');
const tokenDigest = createHash('sha256').update(token).digest('hex');
process.env.SMART_BOOKSHELF_DEVICE_CONTROLLERS = JSON.stringify([{ tokenDigest, deviceIds: [sensor, led] }]);
const { app } = await import('../../src/app.js');
const { prisma, disconnectDatabase } = await import('../../src/config/database.js');
let http;
let origin;
let fixturesCreated = false;

before(async () => {
  await prisma.$transaction(async (tx) => {
    await tx.bookcase.create({ data: { bookcaseId: id(1), name: 'Status fixture' } });
    await tx.shelf.create({ data: { shelfId: id(2), bookcaseId: id(1), shelfNumber: 1 } });
    await tx.section.createMany({ data: [
      { sectionId: id(3), shelfId: id(2), position: 1, side: 'left' },
      { sectionId: id(4), shelfId: id(2), position: 2, side: 'right' },
    ] });
    await tx.device.createMany({ data: [
      { deviceId: sensor, sectionId: id(3), type: 'weight_sensor', status: 'online',
        lastSeenAt: new Date(clock - 31_000), hardwareAddress: 'status-test-sensor', sensorId: 'private-test-sensor' },
      { deviceId: led, sectionId: id(3), type: 'led', status: 'online',
        lastSeenAt: new Date(clock - 30_000), hardwareAddress: 'status-test-led' },
      { deviceId: retired, sectionId: id(4), type: 'led', retiredAt: new Date(), hardwareAddress: 'status-test-retired' },
    ] });
  });
  fixturesCreated = true;
  http = app.listen(0, '127.0.0.1');
  await once(http, 'listening');
  origin = `http://127.0.0.1:${http.address().port}`;
});

after(async () => {
  try {
    if (http?.listening) await new Promise((resolve) => http.close(resolve));
    if (fixturesCreated) {
      await prisma.$transaction([
        prisma.device.deleteMany({ where: { deviceId: { in: [sensor, led, retired] } } }),
        prisma.section.deleteMany({ where: { sectionId: { in: [id(3), id(4)] } } }),
        prisma.shelf.delete({ where: { shelfId: id(2) } }),
        prisma.bookcase.delete({ where: { bookcaseId: id(1) } }),
      ]);
    }
    assert.ok(Object.values(await countApplicationRows(guard)).every((count) => count === 0));
  } finally {
    try { await disconnectDatabase(); } finally { await guard.end(); }
  }
});

async function get(path) {
  const response = await fetch(origin + '/api/v1' + path);
  assert.equal(response.status, 200);
  const body = await response.text();
  for (const privateValue of [token, tokenDigest, 'status-test-sensor', 'private-test-sensor', 'status-test-led', 'status-test-retired']) {
    assert.ok(!body.includes(privateValue));
  }
  return JSON.parse(body);
}

const readSection = (sectionId = id(3)) => get('/sections/' + sectionId);

test('section device status preserves existing fields and uses the exact shared freshness boundary', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: clock });
  const before = await snapshotApplicationRows(guard);
  const body = await readSection();
  assert.deepEqual(body, {
    sectionId: id(3), position: 1, side: 'left',
    weightMeasuredAt: null, currentWeightGrams: null, copies: [],
    bookcase: { bookcaseId: id(1), name: 'Status fixture' },
    shelf: { shelfId: id(2), shelfNumber: 1 },
    devices: {
      weightSensor: { status: 'online', effectiveStatus: 'offline', lastSeenAt: '2026-12-10T12:00:29.000Z' },
      led: { status: 'online', effectiveStatus: 'online', lastSeenAt: '2026-12-10T12:00:30.000Z' },
    },
  });
  t.mock.timers.setTime(clock + 1);
  assert.deepEqual((await readSection()).devices.led, { ...body.devices.led, effectiveStatus: 'offline' });
  assert.deepEqual(await snapshotApplicationRows(guard), before);
  t.diagnostic(JSON.stringify({ sectionResponse: body, evaluatedAt: new Date(clock) }));
});

test('both device types independently preserve recent error and recorded offline status', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: clock });
  const lastSeenAt = new Date(clock - 1000);
  await prisma.device.update({ where: { deviceId: sensor }, data: { status: 'error', lastSeenAt } });
  await prisma.device.update({ where: { deviceId: led }, data: { status: 'offline', lastSeenAt } });
  const before = await snapshotApplicationRows(guard);
  assert.deepEqual((await readSection()).devices, {
    weightSensor: { status: 'error', effectiveStatus: 'error', lastSeenAt: lastSeenAt.toISOString() },
    led: { status: 'offline', effectiveStatus: 'offline', lastSeenAt: lastSeenAt.toISOString() },
  });
  assert.deepEqual(await snapshotApplicationRows(guard), before);
});

test('missing contact is offline and a fresh authenticated sensor heartbeat restores its status only', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: clock });
  await prisma.device.update({ where: { deviceId: sensor }, data: { status: 'online', lastSeenAt: null } });
  const before = (await readSection()).devices;
  assert.deepEqual(before.weightSensor, { status: 'online', effectiveStatus: 'offline', lastSeenAt: null });
  const response = await fetch(`${origin}/api/v1/devices/${sensor}/heartbeat`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ deviceId: sensor, status: 'online', reportedAt: new Date().toISOString() }),
  });
  assert.equal(response.status, 200);
  const { receivedAt } = await response.json();
  const after = await snapshotApplicationRows(guard);
  assert.deepEqual((await readSection()).devices, {
    weightSensor: { status: 'online', effectiveStatus: 'online', lastSeenAt: receivedAt },
    led: before.led,
  });
  assert.deepEqual(await snapshotApplicationRows(guard), after);
});

test('missing and retired device entries are null and bookcase hierarchy stays unchanged', async () => {
  assert.deepEqual((await readSection(id(4))).devices, { weightSensor: null, led: null });
  const detail = await get('/bookcases/' + id(1));
  const list = await get('/bookcases');
  assert.deepEqual(list.items, [detail]);
  for (const section of detail.shelves[0].sections) assert.ok(!Object.hasOwn(section, 'devices'));
});
