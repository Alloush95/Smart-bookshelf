import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { after, before, beforeEach, test } from 'node:test';
import { promisify } from 'node:util';
import {
  connectClient, countApplicationRows, snapshotApplicationRows, testUrlString, verifyTestDatabase,
} from './test-database.js';

const guard = await verifyTestDatabase();
process.env.DATABASE_URL = testUrlString;
const id = (number) => `74000000-0000-4000-8000-${String(number).padStart(12, '0')}`;
const led = id(7), otherLed = id(8), sensor = id(9), retired = id(10), missing = id(11);
const token = randomBytes(32).toString('hex');
const otherToken = randomBytes(32).toString('hex');
const digest = (value) => createHash('sha256').update(value).digest('hex');
process.env.SMART_BOOKSHELF_DEVICE_CONTROLLERS = JSON.stringify([
  { tokenDigest: digest(token), deviceIds: [led, sensor, retired, missing] },
  { tokenDigest: digest(otherToken), deviceIds: [otherLed] },
]);
const { app } = await import('../../src/app.js');
const { prisma, disconnectDatabase } = await import('../../src/config/database.js');
let http;
let origin;
let fixturesCreated = false;

before(async () => {
  await prisma.$transaction(async (tx) => {
    await tx.bookcase.create({ data: { bookcaseId: id(1), name: 'Polling fixture' } });
    await tx.shelf.create({ data: { shelfId: id(2), bookcaseId: id(1), shelfNumber: 1 } });
    await tx.section.createMany({ data: [
      { sectionId: id(3), shelfId: id(2), position: 1, side: 'left' },
      { sectionId: id(4), shelfId: id(2), position: 2, side: 'right' },
    ] });
    await tx.book.create({ data: { bookId: id(5), title: 'Polling fixture', author: 'Test' } });
    await tx.bookCopy.create({ data: {
      copyId: id(6), bookId: id(5), sectionId: id(3), registeredWeight: 300, status: 'available',
    } });
    await tx.device.createMany({ data: [
      { deviceId: led, sectionId: id(3), type: 'led', hardwareAddress: 'polling-led' },
      { deviceId: otherLed, sectionId: id(4), type: 'led', hardwareAddress: 'polling-other-led' },
      { deviceId: sensor, sectionId: id(3), type: 'weight_sensor', hardwareAddress: 'polling-sensor' },
      { deviceId: retired, sectionId: id(3), type: 'led', hardwareAddress: 'polling-retired', retiredAt: new Date() },
    ] });
  });
  fixturesCreated = true;
  http = app.listen(0, '127.0.0.1');
  await once(http, 'listening');
  origin = `http://127.0.0.1:${http.address().port}`;
});

beforeEach(async () => {
  await prisma.deviceCommand.deleteMany({ where: { deviceId: { in: [led, otherLed] } } });
  await prisma.device.updateMany({
    where: { deviceId: { in: [led, otherLed] } },
    data: { status: 'online', lastSeenAt: new Date() },
  });
});

after(async () => {
  try {
    if (http?.listening) await new Promise((resolve) => http.close(resolve));
    if (fixturesCreated) {
      await prisma.$transaction([
        prisma.deviceCommand.deleteMany({ where: { deviceId: { in: [led, otherLed] } } }),
        prisma.device.deleteMany({ where: { deviceId: { in: [led, otherLed, sensor, retired] } } }),
        prisma.bookCopy.delete({ where: { copyId: id(6) } }),
        prisma.book.delete({ where: { bookId: id(5) } }),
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

async function poll(deviceId = led, credential = token, query = '') {
  const response = await fetch(`${origin}/api/v1/devices/${deviceId}/commands${query}`, {
    headers: credential ? { Authorization: `Bearer ${credential}` } : {},
  });
  assert.equal(response.headers.get('cache-control'), 'no-store');
  return { status: response.status, body: await response.json() };
}

function assertError(result, status, code) {
  assert.equal(result.status, status);
  const { error } = result.body;
  assert.deepEqual(Object.keys(error).sort(), ['code', 'message', 'requestId']);
  assert.equal(error.code, code);
  assert.match(error.requestId, /^[\da-f-]{36}$/);
  for (const secret of [token, otherToken, digest(token), digest(otherToken)]) {
    assert.ok(!JSON.stringify(result.body).includes(secret));
  }
}

function commandData({ status = 'queued', elapsed = false, ...overrides } = {}) {
  const now = Date.now();
  const issuedAt = new Date(now - (elapsed ? 60_000 : 1000));
  const expiresAt = new Date(issuedAt.getTime() + 30_000);
  return {
    deviceId: led, sectionId: id(3), type: 'set_led', status,
    payload: { state: 'on', durationMs: 10000 }, issuedAt, expiresAt,
    acceptedAt: status === 'accepted' ? new Date(now) : null,
    completedAt: status === 'completed' ? new Date(now) : null,
    failedAt: status === 'failed' ? new Date(now) : null,
    expiredAt: status === 'expired' ? expiresAt : null,
    ...overrides,
  };
}

test('authenticated polling reads the real Locate command without changing any records', async (t) => {
  const locate = await fetch(`${origin}/api/v1/copies/${id(6)}/locate`, { method: 'POST' });
  assert.equal(locate.status, 202);
  const locateResponse = await locate.json();
  const stored = await prisma.deviceCommand.findUniqueOrThrow({ where: { commandId: locateResponse.commandId } });
  const before = await snapshotApplicationRows(guard);
  const result = await poll();
  assert.deepEqual(result, { status: 200, body: { items: [{
    commandId: stored.commandId, deviceId: led, sectionId: id(3), type: 'set_led',
    payload: { state: 'on', durationMs: 10000 },
    issuedAt: stored.issuedAt.toISOString(), expiresAt: stored.expiresAt.toISOString(),
  }] } });
  assert.equal(stored.expiresAt - stored.issuedAt, 30_000);
  assert.equal(stored.status, 'queued');
  assert.equal(stored.acceptedAt, null);
  assert.equal(stored.completedAt, null);
  assert.deepEqual(await snapshotApplicationRows(guard), before);
  t.diagnostic(JSON.stringify({ copyId: id(6), locateResponse, pollResponse: result.body }));
});

test('polling an empty authorized queue returns an empty page', async () => {
  assert.deepEqual(await poll(), { status: 200, body: { items: [] } });
});

test('polling excludes other devices, old assignments, expired and nonqueued commands, and invalid payloads', async () => {
  await prisma.deviceCommand.createMany({ data: [
    { deviceId: otherLed, sectionId: id(4) }, { sectionId: id(4) },
    { elapsed: true }, { status: 'expired', elapsed: true }, { status: 'accepted' },
    { status: 'completed' }, { status: 'failed' }, { payload: { state: 'on', durationMs: '10000' } },
    { payload: { state: 'on', durationMs: 10000, unexpected: true } }, { payload: { state: 'off' } },
  ].map(commandData) });
  const eligible = await prisma.deviceCommand.create({ data: commandData() });
  const before = await snapshotApplicationRows(guard);
  const result = await poll();
  assert.equal(result.status, 200);
  assert.deepEqual(result.body.items.map(({ commandId }) => commandId), [eligible.commandId]);
  const secondController = await poll(otherLed, otherToken);
  assert.equal(secondController.status, 200);
  assert.equal(secondController.body.items.length, 1);
  assert.equal(secondController.body.items[0].deviceId, otherLed);
  assert.deepEqual(await snapshotApplicationRows(guard), before);
});

test('eligible commands are bounded and ordered by issuance then UUID on repeat and concurrent polls', async () => {
  const issuedAt = new Date(Date.now() - 2000);
  await prisma.deviceCommand.createMany({ data: [
    ...Array.from({ length: 22 }, (_, index) => commandData({ commandId: id(121 - index), issuedAt })),
    commandData({ commandId: id(125), issuedAt: new Date(issuedAt.getTime() - 1) }),
    ...Array.from({ length: 21 }, () => commandData({
      issuedAt: new Date(issuedAt.getTime() - 2), payload: { state: 'invalid' },
    })),
  ] });
  const before = await snapshotApplicationRows(guard);
  const expected = [id(125), ...Array.from({ length: 19 }, (_, index) => id(100 + index))];
  for (const result of [await poll(), ...await Promise.all(Array.from({ length: 6 }, () => poll()))]) {
    assert.equal(result.status, 200);
    assert.deepEqual(result.body.items.map(({ commandId }) => commandId), expected);
  }
  assert.deepEqual(await snapshotApplicationRows(guard), before);
});

test('validation and authentication errors are redacted and leave records unchanged', async () => {
  const before = await snapshotApplicationRows(guard);
  assertError(await poll(led, null), 401, 'DEVICE_UNAUTHENTICATED');
  assertError(await poll(led, '0'.repeat(64)), 401, 'DEVICE_UNAUTHENTICATED');
  assertError(await poll('invalid'), 400, 'VALIDATION_ERROR');
  assertError(await poll(otherLed), 403, 'DEVICE_FORBIDDEN');
  assertError(await poll(missing, otherToken), 403, 'DEVICE_FORBIDDEN');
  assertError(await poll(missing), 404, 'DEVICE_NOT_FOUND');
  assertError(await poll(retired), 404, 'DEVICE_NOT_FOUND');
  assertError(await poll(sensor), 403, 'DEVICE_TYPE_UNSUPPORTED');
  assertError(await poll(led, token, '?limit=100'), 400, 'VALIDATION_ERROR');
  assertError(await poll(led, token, '?limit=1&limit=2'), 400, 'VALIDATION_ERROR');
  assert.deepEqual(await snapshotApplicationRows(guard), before);
});

test('offline and faulted devices cannot poll until a fresh online heartbeat', async () => {
  const command = await prisma.deviceCommand.create({ data: commandData() });
  for (const [status, lastSeenAt] of [
    ['online', null], ['online', new Date(Date.now() - 31_000)], ['offline', new Date()], ['error', new Date()],
  ]) {
    await prisma.device.update({ where: { deviceId: led }, data: { status, lastSeenAt } });
    const before = await snapshotApplicationRows(guard);
    assertError(await poll(), 409, 'LED_UNAVAILABLE');
    assert.deepEqual(await snapshotApplicationRows(guard), before);
  }
  const heartbeat = await fetch(`${origin}/api/v1/devices/${led}/heartbeat`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ deviceId: led, status: 'online', reportedAt: new Date().toISOString() }),
  });
  assert.equal(heartbeat.status, 200);
  const result = await poll();
  assert.equal(result.status, 200);
  assert.equal(result.body.items[0].commandId, command.commandId);
  assert.deepEqual(await prisma.deviceCommand.findUnique({ where: { commandId: command.commandId } }), command);
});

test('an unexpected polling query failure returns a redacted 500', async () => {
  const client = await connectClient(testUrlString);
  try {
    await client.query('ALTER TABLE public.device_commands RENAME TO polling_test_hidden_commands');
    try {
      const result = await poll();
      assertError(result, 500, 'INTERNAL_ERROR');
      assert.equal(result.body.error.message, 'An unexpected error occurred.');
    } finally {
      await client.query('ALTER TABLE public.polling_test_hidden_commands RENAME TO device_commands');
    }
  } finally {
    await client.end();
  }
});

test('a refused PostgreSQL connection returns a redacted 503', async () => {
  const reserved = createServer().listen(0, '127.0.0.1');
  await once(reserved, 'listening');
  const url = new URL(testUrlString);
  url.port = String(reserved.address().port);
  await new Promise((resolve) => reserved.close(resolve));
  const { stdout, stderr } = await promisify(execFile)(process.execPath, ['--input-type=module', '-e', `
    import { once } from 'node:events';
    import { app } from './src/app.js';
    import { disconnectDatabase } from './src/config/database.js';
    const server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    try {
      const response = await fetch('http://127.0.0.1:' + server.address().port + '/api/v1/devices/' +
        process.env.POLL_TEST_DEVICE_ID + '/commands', {
          headers: { Authorization: 'Bearer ' + process.env.POLL_TEST_TOKEN },
        });
      console.log(JSON.stringify({ status: response.status, body: await response.json() }));
    } finally {
      server.close();
      await disconnectDatabase();
    }
  `], {
    cwd: new URL('../../', import.meta.url),
    env: { ...process.env, DATABASE_URL: url.toString(), POLL_TEST_DEVICE_ID: led, POLL_TEST_TOKEN: token },
    timeout: 15_000,
  });
  const result = JSON.parse(stdout);
  assertError(result, 503, 'SERVICE_UNAVAILABLE');
  assert.equal(result.body.error.message, 'The database is temporarily unavailable.');
  assert.deepEqual(JSON.parse(stderr), { code: 'SERVICE_UNAVAILABLE', requestId: result.body.error.requestId });
});
