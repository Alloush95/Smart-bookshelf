import assert from 'node:assert/strict';
import { once } from 'node:events';
import { after, before, beforeEach, test } from 'node:test';
import {
  connectClient, countApplicationRows, snapshotApplicationRows, testUrlString, verifyTestDatabase,
} from './test-database.js';

const guard = await verifyTestDatabase();
process.env.DATABASE_URL = testUrlString;
const { app } = await import('../../src/app.js');
const { prisma, disconnectDatabase } = await import('../../src/config/database.js');
const id = (number) => `73000000-0000-4000-8000-${String(number).padStart(12, '0')}`;
const available = id(6), sameSection = id(7), archived = id(8), borrowed = id(9);
const pending = id(10), noLed = id(11), led = id(12), retiredLed = id(13);
let server;
let origin;
let fixturesCreated = false;

before(async () => {
  await prisma.$transaction(async (tx) => {
    await tx.bookcase.create({ data: { bookcaseId: id(1), name: 'Locate fixture' } });
    await tx.shelf.create({ data: { shelfId: id(2), bookcaseId: id(1), shelfNumber: 1 } });
    await tx.section.createMany({ data: [
      { sectionId: id(3), shelfId: id(2), position: 1, side: 'left' },
      { sectionId: id(4), shelfId: id(2), position: 2, side: 'right' },
    ] });
    await tx.book.create({ data: { bookId: id(5), title: 'Locate fixture', author: 'Test' } });
    await tx.bookCopy.createMany({ data: [
      { copyId: available, status: 'available' },
      { copyId: sameSection, status: 'available' },
      { copyId: archived, status: 'archived', archivedAt: new Date() },
      { copyId: borrowed, status: 'borrowed' },
      { copyId: pending, status: 'awaiting_borrower_name' },
      { copyId: noLed, status: 'available', sectionId: id(4) },
    ].map((copy) => ({ bookId: id(5), sectionId: id(3), registeredWeight: 300, ...copy })) });
    await tx.device.createMany({ data: [
      { deviceId: led, sectionId: id(3), type: 'led', hardwareAddress: 'locate-test-led' },
      { deviceId: retiredLed, sectionId: id(4), type: 'led', hardwareAddress: 'locate-test-retired', retiredAt: new Date() },
      { deviceId: id(14), sectionId: id(4), type: 'weight_sensor', hardwareAddress: 'locate-test-sensor' },
    ] });
  });
  fixturesCreated = true;
  server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  origin = `http://127.0.0.1:${server.address().port}`;
});

beforeEach(async () => {
  await prisma.deviceCommand.deleteMany({ where: { deviceId: led } });
  await prisma.device.update({ where: { deviceId: led }, data: { status: 'online', lastSeenAt: new Date() } });
});

after(async () => {
  try {
    if (server?.listening) await new Promise((resolve) => server.close(resolve));
    if (fixturesCreated) {
      await prisma.$transaction([
        prisma.deviceCommand.deleteMany({ where: { deviceId: led } }),
        prisma.device.deleteMany({ where: { deviceId: { in: [led, retiredLed, id(14)] } } }),
        prisma.bookCopy.deleteMany({ where: { bookId: id(5) } }),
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

async function locate(copyId = available, options) {
  const response = await fetch(`${origin}/api/v1/copies/${copyId}/locate`, { method: 'POST', ...options });
  assert.match(response.headers.get('content-type'), /^application\/json\b/);
  return { status: response.status, body: await response.json() };
}

function assertError(result, status, code) {
  assert.equal(result.status, status);
  assert.equal(result.body.error.code, code);
  assert.match(result.body.error.requestId, /^[\da-f-]{36}$/);
}

function insertCommand({ status = 'queued', expired = false, payload = { state: 'on', durationMs: 10000 } } = {}) {
  const now = Date.now();
  const issuedAt = new Date(now - (expired ? 60_000 : 1000));
  return prisma.deviceCommand.create({ data: {
    deviceId: led, sectionId: id(3), type: 'set_led', status, payload, issuedAt,
    expiresAt: new Date(issuedAt.getTime() + 30_000),
    acceptedAt: status === 'accepted' ? new Date(now) : null,
    completedAt: status === 'completed' ? new Date(now) : null,
  } });
}

test('public Locate persists one queued LED command and changes no other application rows', async (t) => {
  const before = await snapshotApplicationRows(guard);
  const started = Date.now();
  const result = await locate();
  assert.equal(result.status, 202);
  const [command] = await prisma.deviceCommand.findMany();
  assert.deepEqual(result.body, { commandId: command.commandId, status: 'queued' });
  assert.equal(command.deviceId, led);
  assert.equal(command.sectionId, id(3));
  assert.equal(command.type, 'set_led');
  assert.equal(command.status, 'queued');
  assert.deepEqual(command.payload, { state: 'on', durationMs: 10000 });
  assert.ok(command.issuedAt.getTime() >= started && command.issuedAt.getTime() <= Date.now());
  assert.equal(command.expiresAt - command.issuedAt, 30_000);
  for (const field of ['acceptedAt', 'completedAt', 'failedAt', 'expiredAt', 'failureReason']) {
    assert.equal(command[field], null);
  }
  const after = await snapshotApplicationRows(guard);
  assert.equal(after.device_commands.length, 1);
  assert.deepEqual({ ...after, device_commands: [] }, before);
  t.diagnostic(JSON.stringify({ copyId: available, response: result.body, command }));
});

test('Locate rejects malformed identifiers, malformed JSON, and request bodies', async () => {
  assertError(await locate('not-a-uuid'), 400, 'VALIDATION_ERROR');
  for (const [type, body] of [['application/json', '{}'], ['application/json', '{'], ['text/plain', 'unexpected']]) {
    assertError(await locate(available, { headers: { 'Content-Type': type }, body }), 400, 'VALIDATION_ERROR');
  }
  assert.equal(await prisma.deviceCommand.count(), 0);
});

test('archived and missing copies are hidden, while borrowed and pending copies cannot be located', async () => {
  const missing = await locate(id(99));
  const hidden = await locate(archived);
  assertError(missing, 404, 'COPY_NOT_FOUND');
  assertError(hidden, 404, 'COPY_NOT_FOUND');
  assert.equal(missing.body.error.message, hidden.body.error.message);
  assertError(await locate(borrowed), 409, 'COPY_UNAVAILABLE');
  assertError(await locate(pending), 409, 'COPY_UNAVAILABLE');
  assert.equal(await prisma.deviceCommand.count(), 0);
});

test('Locate rejects a missing or retired LED, and online sensors cannot substitute', async () => {
  await prisma.device.update({
    where: { deviceId: id(14) }, data: { status: 'online', lastSeenAt: new Date() },
  });
  assertError(await locate(noLed), 409, 'LED_NOT_ASSIGNED');
  await prisma.device.update({ where: { deviceId: led }, data: { retiredAt: new Date() } });
  try {
    assertError(await locate(), 409, 'LED_NOT_ASSIGNED');
    assert.equal(await prisma.deviceCommand.count(), 0);
  } finally {
    await prisma.device.update({ where: { deviceId: led }, data: { retiredAt: null } });
  }
});

test('Locate rejects missing contact, stale contact, and recorded offline or error states', async () => {
  for (const [status, lastSeenAt] of [
    ['online', null], ['online', new Date(Date.now() - 31_000)], ['offline', new Date()], ['error', new Date()],
  ]) {
    await prisma.device.update({ where: { deviceId: led }, data: { status, lastSeenAt } });
    assertError(await locate(), 409, 'LED_UNAVAILABLE');
  }
  assert.equal(await prisma.deviceCommand.count(), 0);
});

test('sequential retries reuse the queued command without extending its expiry', async () => {
  const first = await locate();
  assert.equal(first.status, 202);
  const original = await prisma.deviceCommand.findUniqueOrThrow({ where: { commandId: first.body.commandId } });
  assert.deepEqual(await locate(), first);
  assert.deepEqual(await locate(sameSection), first);
  assert.deepEqual(await prisma.deviceCommand.findMany(), [original]);
});

test('concurrent requests for copies in one section create a single command', async () => {
  const results = await Promise.all(Array.from({ length: 10 }, (_, index) => locate(index % 2 ? available : sameSection)));
  const commands = await prisma.deviceCommand.findMany();
  assert.equal(commands.length, 1);
  for (const result of results) {
    assert.deepEqual(result, { status: 202, body: { commandId: commands[0].commandId, status: 'queued' } });
  }
});

test('expired and completed commands stay unchanged and do not block a new command', async () => {
  const expired = await insertCommand({ expired: true });
  const completed = await insertCommand({ status: 'completed' });
  const result = await locate();
  assert.equal(result.status, 202);
  assert.ok(![expired.commandId, completed.commandId].includes(result.body.commandId));
  assert.equal(await prisma.deviceCommand.count(), 3);
  for (const original of [expired, completed]) {
    assert.deepEqual(await prisma.deviceCommand.findUnique({ where: { commandId: original.commandId } }), original);
  }
});

test('accepted or incompatible live commands are preserved and block a new Locate', async () => {
  const accepted = await insertCommand({ status: 'accepted' });
  assertError(await locate(), 409, 'LED_COMMAND_IN_PROGRESS');
  assert.deepEqual(await prisma.deviceCommand.findMany(), [accepted]);
  await prisma.deviceCommand.delete({ where: { commandId: accepted.commandId } });
  const incompatible = await insertCommand({ payload: { state: 'off' } });
  assertError(await locate(), 409, 'LED_COMMAND_IN_PROGRESS');
  assert.deepEqual(await prisma.deviceCommand.findMany(), [incompatible]);
});

test('unexpected PostgreSQL errors return a redacted 500 and leave rows unchanged', async () => {
  const before = await snapshotApplicationRows(guard);
  const client = await connectClient(testUrlString);
  try {
    await client.query('ALTER TABLE public.device_commands RENAME TO locate_test_hidden_commands');
    try {
      const result = await locate();
      assertError(result, 500, 'INTERNAL_ERROR');
      assert.deepEqual(Object.keys(result.body.error).sort(), ['code', 'message', 'requestId']);
      assert.equal(result.body.error.message, 'An unexpected error occurred.');
    } finally {
      await client.query('ALTER TABLE public.locate_test_hidden_commands RENAME TO device_commands');
    }
  } finally {
    await client.end();
  }
  assert.deepEqual(await snapshotApplicationRows(guard), before);
});
