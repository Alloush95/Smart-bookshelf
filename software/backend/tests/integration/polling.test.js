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
      const ack = await fetch('http://127.0.0.1:' + server.address().port + '/api/v1/devices/' +
        process.env.POLL_TEST_DEVICE_ID + '/commands/' + process.env.ACK_TEST_COMMAND_ID + '/ack', {
          method: 'POST',
          headers: { Authorization: 'Bearer ' + process.env.POLL_TEST_TOKEN, 'Content-Type': 'application/json' },
          body: '{"status":"accepted"}',
        });
      console.log(JSON.stringify(await Promise.all([response, ack].map(async (item) =>
        ({ status: item.status, body: await item.json() })))));
    } finally {
      server.close();
      await disconnectDatabase();
    }
  `], {
    cwd: new URL('../../', import.meta.url),
    env: {
      ...process.env, DATABASE_URL: url.toString(), POLL_TEST_DEVICE_ID: led,
      POLL_TEST_TOKEN: token, ACK_TEST_COMMAND_ID: id(90),
    },
    timeout: 15_000,
  });
  const results = JSON.parse(stdout);
  assert.equal(results.length, 2);
  for (const result of results) {
    assertError(result, 503, 'SERVICE_UNAVAILABLE');
    assert.equal(result.body.error.message, 'The database is temporarily unavailable.');
  }
  assert.deepEqual(stderr.trim().split('\n').map((line) => JSON.parse(line)), results.map(({ body: { error } }) => ({
    code: error.code, requestId: error.requestId,
  })));
});

async function acknowledge(commandId, body, { deviceId = led, credential = token, raw = false } = {}) {
  const response = await fetch(`${origin}/api/v1/devices/${deviceId}/commands/${commandId}/ack`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(credential && { Authorization: `Bearer ${credential}` }) },
    body: raw ? body : JSON.stringify(body),
  });
  return { status: response.status, body: await response.json() };
}

function assertAcknowledgement(result, commandId, status) {
  assert.deepEqual(result, { status: 200, body: { commandId, status } });
}

function readCommand(commandId) {
  return prisma.deviceCommand.findUniqueOrThrow({ where: { commandId } });
}

test('simulated heartbeat, Locate, poll, acknowledgement, completion, replay and fresh Locate', async (t) => {
  const heartbeat = await fetch(`${origin}/api/v1/devices/${led}/heartbeat`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ deviceId: led, status: 'online', reportedAt: new Date().toISOString() }),
  });
  assert.equal(heartbeat.status, 200);
  const locatePath = `${origin}/api/v1/copies/${id(6)}/locate`;
  const locate = await fetch(locatePath, { method: 'POST' });
  assert.equal(locate.status, 202);
  const { commandId, status } = await locate.json();
  assert.equal(status, 'queued');
  const queued = await readCommand(commandId);
  assert.equal(queued.status, 'queued');
  assert.deepEqual((await poll()).body.items.map((command) => command.commandId), [commandId]);
  const before = await snapshotApplicationRows(guard);
  const acceptance = await acknowledge(commandId, { status: 'accepted' });
  assertAcknowledgement(acceptance, commandId, 'accepted');
  const accepted = await readCommand(commandId);
  assert.equal(accepted.status, 'accepted');
  assert.ok(accepted.acceptedAt >= queued.issuedAt && accepted.acceptedAt.getTime() <= Date.now());
  assert.deepEqual(accepted, { ...queued, acceptedAt: accepted.acceptedAt, status: 'accepted' });
  assert.deepEqual(await poll(), { status: 200, body: { items: [] } });
  assertAcknowledgement(await acknowledge(commandId, { status: 'accepted' }), commandId, 'accepted');
  assert.deepEqual(await readCommand(commandId), accepted);

  t.mock.timers.enable({ apis: ['Date'], now: accepted.acceptedAt.getTime() + 1 });
  const premature = await acknowledge(commandId, { status: 'completed' });
  assertError(premature, 409, 'COMMAND_COMPLETION_TOO_EARLY');
  assert.deepEqual(await readCommand(commandId), accepted);
  t.mock.timers.setTime(accepted.acceptedAt.getTime() + queued.payload.durationMs);
  const completion = await acknowledge(commandId, { status: 'completed' });
  assertAcknowledgement(completion, commandId, 'completed');
  const completed = await readCommand(commandId);
  assert.ok(completed.completedAt >= accepted.acceptedAt && completed.completedAt.getTime() <= Date.now());
  assert.deepEqual(completed, { ...accepted, completedAt: completed.completedAt, status: 'completed' });
  assertAcknowledgement(await acknowledge(commandId, { status: 'completed' }), commandId, 'completed');
  assert.deepEqual(await readCommand(commandId), completed);
  assert.deepEqual({ ...await snapshotApplicationRows(guard), device_commands: before.device_commands }, before);
  const next = await fetch(locatePath, { method: 'POST' });
  assert.equal(next.status, 202);
  assert.notEqual((await next.json()).commandId, commandId);
  assert.deepEqual(await readCommand(commandId), completed);
  t.diagnostic(JSON.stringify({ led, queued, acceptance: acceptance.body, acceptedAt: accepted.acceptedAt, premature,
    completion: completion.body, completedAt: completed.completedAt }));
});

test('accepted commands can fail before the duration elapses with a faulted heartbeat and preserve exact replay', async (t) => {
  const command = await prisma.deviceCommand.create({ data: commandData({ status: 'accepted' }) });
  await prisma.device.update({ where: { deviceId: led }, data: { status: 'error' } });
  const before = await snapshotApplicationRows(guard);
  const failed = { status: 'failed', failureReason: 'LED execution failed' };
  t.mock.timers.enable({ apis: ['Date'], now: command.acceptedAt.getTime() + 1 });
  assertAcknowledgement(await acknowledge(command.commandId, failed), command.commandId, 'failed');
  const stored = await readCommand(command.commandId);
  assert.ok(stored.failedAt >= command.acceptedAt && stored.failedAt.getTime() <= Date.now());
  assert.deepEqual(stored, { ...command, ...failed, failedAt: stored.failedAt });
  assertAcknowledgement(await acknowledge(command.commandId, failed), command.commandId, 'failed');
  assertError(await acknowledge(command.commandId, { ...failed, failureReason: 'Different outcome' }),
    409, 'COMMAND_STATE_CONFLICT');
  assertError(await acknowledge(command.commandId, { status: 'completed' }), 409, 'COMMAND_STATE_CONFLICT');
  assert.deepEqual(await readCommand(command.commandId), stored);
  assert.deepEqual({ ...await snapshotApplicationRows(guard), device_commands: before.device_commands }, before);
});

test('completion remains eligible with offline heartbeat and exact terminal replay survives expiry', async (t) => {
  const command = await prisma.deviceCommand.create({ data: commandData({ status: 'accepted' }) });
  await prisma.device.update({ where: { deviceId: led }, data: { status: 'offline' } });
  t.mock.timers.enable({ apis: ['Date'], now: command.acceptedAt.getTime() + command.payload.durationMs + 1 });
  assertAcknowledgement(await acknowledge(command.commandId, { status: 'completed' }), command.commandId, 'completed');
  const completed = await readCommand(command.commandId);
  t.mock.timers.setTime(command.expiresAt.getTime());
  assertAcknowledgement(await acknowledge(command.commandId, { status: 'completed' }), command.commandId, 'completed');
  assertError(await acknowledge(command.commandId, { status: 'accepted' }), 409, 'COMMAND_STATE_CONFLICT');
  assert.deepEqual(await readCommand(command.commandId), completed);
});

test('completion rejects one millisecond before minimum duration and succeeds exactly at it', async (t) => {
  const command = await prisma.deviceCommand.create({ data: commandData({ status: 'accepted' }) });
  const earliest = command.acceptedAt.getTime() + command.payload.durationMs;
  t.mock.timers.enable({ apis: ['Date'], now: earliest - 1 });
  const before = await snapshotApplicationRows(guard);
  assertError(await acknowledge(command.commandId, { status: 'completed' }), 409, 'COMMAND_COMPLETION_TOO_EARLY');
  assert.deepEqual(await snapshotApplicationRows(guard), before);
  t.mock.timers.setTime(earliest);
  assertAcknowledgement(await acknowledge(command.commandId, { status: 'completed' }), command.commandId, 'completed');
  assert.deepEqual(await readCommand(command.commandId), {
    ...command, status: 'completed', completedAt: new Date(earliest),
  });
});

test('first completion at or after expiry is rejected without changing an accepted command', async (t) => {
  const command = await prisma.deviceCommand.create({ data: commandData({ status: 'accepted' }) });
  const deadline = command.expiresAt.getTime();
  t.mock.timers.enable({ apis: ['Date'], now: deadline });
  const before = await snapshotApplicationRows(guard);
  assertError(await acknowledge(command.commandId, { status: 'completed' }), 409, 'COMMAND_EXPIRED');
  t.mock.timers.setTime(deadline + 1);
  assertError(await acknowledge(command.commandId, { status: 'completed' }), 409, 'COMMAND_EXPIRED');
  assert.deepEqual(await snapshotApplicationRows(guard), before);
});

test('acknowledgement deadlines are strict and expiry is allowed exactly at the boundary', async (t) => {
  const queued = await prisma.deviceCommand.create({ data: commandData() });
  const accepted = await prisma.deviceCommand.create({
    data: commandData({ status: 'accepted', expiresAt: queued.expiresAt }),
  });
  t.mock.timers.enable({ apis: ['Date'], now: queued.expiresAt.getTime() - 10_000 });
  assertError(await acknowledge(queued.commandId, { status: 'expired' }), 409, 'COMMAND_NOT_EXPIRED');
  assertError(await acknowledge(queued.commandId, { status: 'accepted' }), 409, 'COMMAND_INSUFFICIENT_TIME');
  assertError(await acknowledge(accepted.commandId, { status: 'accepted' }), 409, 'COMMAND_INSUFFICIENT_TIME');
  t.mock.timers.setTime(queued.expiresAt.getTime());
  assertError(await acknowledge(queued.commandId, { status: 'accepted' }), 409, 'COMMAND_EXPIRED');
  assertError(await acknowledge(accepted.commandId, { status: 'accepted' }), 409, 'COMMAND_EXPIRED');
  assertError(await acknowledge(accepted.commandId, { status: 'completed' }), 409, 'COMMAND_EXPIRED');
  assertError(await acknowledge(accepted.commandId, { status: 'failed', failureReason: 'Output fault' }),
    409, 'COMMAND_EXPIRED');
  for (const command of [queued, accepted]) {
    assert.deepEqual(await readCommand(command.commandId), command);
    assertAcknowledgement(await acknowledge(command.commandId, { status: 'expired' }), command.commandId, 'expired');
    t.mock.timers.setTime(queued.expiresAt.getTime() + 1);
    const stored = await readCommand(command.commandId);
    assert.deepEqual(stored, { ...command, status: 'expired', expiredAt: new Date(Date.now() - 1) });
    assertAcknowledgement(await acknowledge(command.commandId, { status: 'expired' }), command.commandId, 'expired');
    assertError(await acknowledge(command.commandId, { status: 'accepted' }), 409, 'COMMAND_STATE_CONFLICT');
    assert.deepEqual(await readCommand(command.commandId), stored);
    t.mock.timers.setTime(queued.expiresAt.getTime());
  }
});

test('the acknowledgement API rejects invalid payloads, ownership and section mismatches', async () => {
  const command = await prisma.deviceCommand.create({ data: commandData() });
  const wrongOwner = await prisma.deviceCommand.create({ data: commandData({ deviceId: otherLed, sectionId: id(4) }) });
  const wrongSection = await prisma.deviceCommand.create({ data: commandData({ sectionId: id(4) }) });
  const unsupported = await prisma.deviceCommand.create({ data: commandData({ payload: { state: 'off' } }) });
  const before = await snapshotApplicationRows(guard);
  const body = { status: 'accepted' };
  assertError(await acknowledge(command.commandId, body, { credential: null }), 401, 'DEVICE_UNAUTHENTICATED');
  assertError(await acknowledge(command.commandId, body, { credential: '0'.repeat(64) }), 401, 'DEVICE_UNAUTHENTICATED');
  assertError(await acknowledge(command.commandId, body, { credential: otherToken }), 403, 'DEVICE_FORBIDDEN');
  assertError(await acknowledge(command.commandId, body, { deviceId: 'invalid' }), 400, 'VALIDATION_ERROR');
  assertError(await acknowledge('invalid', body), 400, 'VALIDATION_ERROR');
  assertError(await acknowledge(command.commandId, body, { deviceId: sensor }), 403, 'DEVICE_TYPE_UNSUPPORTED');
  for (const deviceId of [retired, missing]) {
    assertError(await acknowledge(command.commandId, body, { deviceId }), 404, 'DEVICE_NOT_FOUND');
  }
  const invisible = await acknowledge(wrongOwner.commandId, body);
  const absent = await acknowledge(id(150), body);
  assertError(invisible, 404, 'COMMAND_NOT_FOUND');
  assertError(absent, 404, 'COMMAND_NOT_FOUND');
  assert.equal(invisible.body.error.message, absent.body.error.message);
  assertError(await acknowledge(wrongSection.commandId, body), 409, 'DEVICE_ASSIGNMENT_CHANGED');
  assertError(await acknowledge(unsupported.commandId, body), 409, 'COMMAND_UNSUPPORTED');
  for (const invalidBody of [[], { status: 'queued' }, { ...body, field: true },
    { ...body, failureReason: 'unexpected' }, { status: 'failed' }, { status: 'failed', failureReason: ' ' },
    { status: 'failed', failureReason: 'a'.repeat(161) }, { status: 'failed', failureReason: 'a\nb' }]) {
    assertError(await acknowledge(command.commandId, invalidBody), 400, 'VALIDATION_ERROR');
  }
  assertError(await acknowledge(command.commandId, '{', { raw: true }), 400, 'VALIDATION_ERROR');
  assertError(await acknowledge(command.commandId, { status: 'failed', failureReason: 'a'.repeat(110_000) }),
    413, 'PAYLOAD_TOO_LARGE');
  assertError(await acknowledge(command.commandId, { status: 'completed' }), 409, 'COMMAND_STATE_CONFLICT');
  assertError(await acknowledge(command.commandId, { status: 'failed', failureReason: 'Failure' }),
    409, 'COMMAND_STATE_CONFLICT');
  assert.deepEqual(await snapshotApplicationRows(guard), before);
});

test('concurrent acceptance, Locate, and conflicting terminal reports preserve a single outcome', async (t) => {
  const command = await prisma.deviceCommand.create({ data: commandData() });
  const body = { status: 'accepted' };
  const [locate, ...replies] = await Promise.all([
    fetch(`${origin}/api/v1/copies/${id(6)}/locate`, { method: 'POST' }),
    ...Array.from({ length: 5 }, () => acknowledge(command.commandId, body)),
  ]);
  if (locate.status === 202) assert.equal((await locate.json()).commandId, command.commandId);
  else assertError({ status: locate.status, body: await locate.json() }, 409, 'LED_COMMAND_IN_PROGRESS');
  for (const reply of replies) assertAcknowledgement(reply, command.commandId, 'accepted');
  const accepted = await readCommand(command.commandId);
  t.mock.timers.enable({ apis: ['Date'], now: accepted.acceptedAt.getTime() + command.payload.durationMs });
  const reports = [{ status: 'completed' }, { status: 'failed', failureReason: 'Output fault' }];
  const outcomes = await Promise.all(reports.map((report) => acknowledge(command.commandId, report)));
  assert.deepEqual(outcomes.map((outcome) => outcome.status).sort(), [200, 409]);
  const winner = outcomes.find(({ status }) => status === 200);
  const stored = await readCommand(command.commandId);
  assert.equal(stored.status, winner.body.status);
  assert.equal(stored.acceptedAt.getTime(), accepted.acceptedAt.getTime());
  assert.equal(await prisma.deviceCommand.count(), 1);
  assertError(outcomes.find(({ status }) => status === 409), 409, 'COMMAND_STATE_CONFLICT');
});

test('unexpected acknowledgement database errors return redacted JSON without changing application rows', async () => {
  const command = await prisma.deviceCommand.create({ data: commandData() });
  const before = await snapshotApplicationRows(guard);
  const client = await connectClient(testUrlString);
  try {
    await client.query('ALTER TABLE public.device_commands RENAME TO ack_test_hidden_commands');
    try {
      const result = await acknowledge(command.commandId, { status: 'accepted' });
      assertError(result, 500, 'INTERNAL_ERROR');
      assert.equal(result.body.error.message, 'An unexpected error occurred.');
    } finally {
      await client.query('ALTER TABLE public.ack_test_hidden_commands RENAME TO device_commands');
    }
  } finally {
    await client.end();
  }
  assert.deepEqual(await snapshotApplicationRows(guard), before);
});
