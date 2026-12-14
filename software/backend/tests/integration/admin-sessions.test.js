import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import { once } from 'node:events';
import { request } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import { after, afterEach, before, test } from 'node:test';
import {
  connectClient, countApplicationRows, snapshotApplicationRows, testUrlString, verifyTestDatabase,
} from './test-database.js';
import { deactivateAdmin, provisionAdmin, resetAdminPassword } from '../../src/services/admin-accounts.js';
import { authorizeAdminTransaction, isSessionCurrent } from '../../src/services/admin-sessions.js';
import { createAdminToken, digestAdminToken } from '../../src/services/admin-token.js';

const guard = await verifyTestDatabase();
process.env.DATABASE_URL = testUrlString;
const id = (n) => `43000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const hardwareToken = crypto.randomBytes(32).toString('hex');
process.env.SMART_BOOKSHELF_DEVICE_CONTROLLERS = JSON.stringify([{
  tokenDigest: crypto.createHash('sha256').update(hardwareToken).digest('hex'),
  deviceIds: [id(6)],
}]);
const { app } = await import('../../src/app.js');
const { prisma, disconnectDatabase } = await import('../../src/config/database.js');
const email = 'session-fixture@example.invalid';
const otherEmail = 'other-session-fixture@example.invalid';
const password = 'Synthetic session fixture password';
const replacement = 'New synthetic session fixture password';
const authPath = '/api/v1/admin/auth';
const mePath = '/api/v1/admin/me';
let http;

async function startHttp() {
  http = app.listen(0, '127.0.0.1');
  await once(http, 'listening');
}

before(startHttp);

afterEach(async () => {
  await prisma.$transaction([
    prisma.adminSession.deleteMany(), prisma.admin.deleteMany(), prisma.device.deleteMany(),
    prisma.section.deleteMany(), prisma.shelf.deleteMany(), prisma.bookcase.deleteMany(), prisma.book.deleteMany(),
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

async function call(path, { method = 'GET', token, headers = {}, body } = {}) {
  const result = await fetch(`http://127.0.0.1:${http.address().port}${path}`, {
    method, headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...headers },
    body, signal: AbortSignal.timeout(12_000),
  });
  const data = await result.text();
  return { status: result.status, headers: result.headers, data, body: data ? JSON.parse(data) : null };
}

// Use actual duplicate header lines and permit GET bodies for a defensive protocol check.
function raw(path, method, headers, body) {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port: http.address().port, path, method,
      headers: ['Host', `127.0.0.1:${http.address().port}`, ...headers],
      signal: AbortSignal.timeout(12_000) }, (res) => {
      let data = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { data += chunk; });
      res.on('end', () => resolve({
        status: res.statusCode, headers: new Headers(res.headers), data, body: data ? JSON.parse(data) : null,
      }));
      res.on('error', reject);
    });
    req.on('error', reject);
    req.end(body);
  });
}

const me = (token, options) => call(mePath, { token, ...options });
const logout = (token, options) => call(authPath + '/logout', { method: 'POST', token, ...options });

async function login(accountEmail, supplied = password) {
  return call(authPath + '/login', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: accountEmail, password: supplied }),
  });
}

function assertError(result, status, code, message) {
  assert.equal(result.status, status);
  assert.equal(result.headers.get('cache-control'), 'no-store');
  assert.deepEqual(Object.keys(result.body), ['error']);
  const { error } = result.body;
  assert.deepEqual(Object.keys(error).sort(), ['code', 'message', 'requestId']);
  assert.equal(error.code, code);
  if (message) assert.equal(error.message, message);
  assert.match(error.requestId, /^[0-9a-f-]{36}$/);
}

function unauthorized(result) {
  assertError(result, 401, 'ADMIN_AUTH_REQUIRED', 'Valid administrator authentication is required.');
  assert.equal(result.headers.get('www-authenticate'), 'Bearer');
}

function noContent(result) {
  assert.equal(result.status, 204);
  assert.equal(result.data, '');
  assert.equal(result.headers.get('cache-control'), 'no-store');
}

const clock = async () => (await prisma.$queryRaw`SELECT date_trunc('milliseconds', clock_timestamp()) AS now`)[0].now;
const at = (date, offset) => new Date(date.getTime() + offset);
const stored = (sessionId) => prisma.adminSession.findUniqueOrThrow({ where: { sessionId } });

async function fixtureAdmin(accountEmail = email, isActive = true) {
  return prisma.admin.create({ data: { email: accountEmail, isActive, passwordHash: 'synthetic unused fixture' },
    select: { adminId: true, email: true, isActive: true } });
}

async function fixtureSession(admin, overrides = {}) {
  const token = createAdminToken();
  const now = await clock();
  const session = await prisma.adminSession.create({
    data: { adminId: admin.adminId, tokenHash: digestAdminToken(token),
      issuedAt: at(now, -60_000), expiresAt: at(now, 60_000), ...overrides },
    select: { sessionId: true, issuedAt: true, expiresAt: true, revokedAt: true },
  });
  return { ...session, token, context: { ...admin, sessionId: session.sessionId } };
}

function assertPreserved(session, record, revoked) {
  assert.equal(record.sessionId, session.sessionId);
  assert.equal(record.issuedAt.getTime(), session.issuedAt.getTime());
  assert.equal(record.expiresAt.getTime(), session.expiresAt.getTime());
  if (revoked) assert.ok(record.revokedAt >= session.issuedAt);
  else assert.equal(record.revokedAt, null);
}

async function assertUnchanged(snapshot) {
  assert.ok(isDeepStrictEqual(await snapshotApplicationRows(guard), snapshot), 'Unexpected change to persisted fixtures.');
}

test('malformed, duplicated and alternative credentials return generic 401 before database access', async () => {
  const original = prisma.$queryRaw;
  let queries = 0;
  prisma.$queryRaw = () => { queries += 1; throw new Error('Malformed headers should never reach the database.'); };
  try {
    const token = createAdminToken();
    const body = JSON.stringify({ accessToken: token });
    const badHeaders = ['', 'Bearer ', `Basic ${token}`, `Bearer ${token}, ${token}`, `Bearer ${token} ${token}`,
      `Bearer ${token}=`, `Bearer ${token.slice(1)}`, `Bearer ${token.slice(0, -1)}+`, `Bearer ${'a'.repeat(512)}`];
    unauthorized(await me());
    for (const authorization of badHeaders) unauthorized(await me(undefined, { headers: { authorization } }));
    unauthorized(await raw(mePath, 'GET', ['Authorization', `Bearer ${token}`, 'authorization', `Bearer ${token}`]));
    unauthorized(await call(`${mePath}?accessToken=${token}`));
    unauthorized(await me(undefined, { headers: { Cookie: `accessToken=${token}` } }));
    unauthorized(await call(authPath + '/logout', { method: 'POST', body, headers: { 'Content-Type': 'application/json' } }));
    assert.equal(queries, 0);
  } finally { prisma.$queryRaw = original; }
});

test('bodyless GET and HEAD expose only the authenticated profile and leave all records untouched', async () => {
  const admin = await fixtureAdmin();
  const other = await fixtureAdmin(otherEmail);
  const first = await fixtureSession(admin);
  const second = await fixtureSession(other);
  const before = await snapshotApplicationRows(guard);
  for (const { token, expected } of [{ token: first.token, expected: admin }, { token: second.token, expected: other }]) {
    const response = await me(undefined, { headers: { Authorization: `bEaReR ${token}` } });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.deepEqual(response.body, expected);
    assert.ok(!response.data.includes(token) && !response.data.includes(digestAdminToken(token)));
  }
  const head = await me(first.token, { method: 'HEAD' });
  assert.equal(head.status, 200);
  assert.equal(head.data, '');
  assert.equal(head.headers.get('cache-control'), 'no-store');
  const unauthenticatedHead = await me(undefined, { method: 'HEAD' });
  assert.equal(unauthenticatedHead.status, 401);
  assert.equal(unauthenticatedHead.headers.get('www-authenticate'), 'Bearer');
  assert.equal(unauthenticatedHead.headers.get('cache-control'), 'no-store');
  assert.equal(unauthenticatedHead.data, '');
  assert.deepEqual((await me(first.token)).body, admin);
  assertError(await call(`${mePath}?adminId=${other.adminId}`, { token: first.token }), 400, 'VALIDATION_ERROR');
  assertError(await raw(mePath, 'GET', ['Authorization', `Bearer ${first.token}`, 'Content-Length', '2'], '{}'),
    400, 'VALIDATION_ERROR');
  await assertUnchanged(before);
});

test('PostgreSQL clock boundaries and invalid persisted sessions fail closed with one generic error', async () => {
  const admin = await fixtureAdmin();
  const inactive = await fixtureAdmin(otherEmail, false);
  const noncanonical = await fixtureAdmin(' Noncanonical@Example.Invalid ');
  const ambiguous = await fixtureAdmin('ambiguous@example.invalid');
  await fixtureAdmin(' AMBIGUOUS@EXAMPLE.INVALID ');
  const now = await clock();
  const boundary = { isActive: true, issuedAt: at(now, -1000), expiresAt: now, revokedAt: null };
  assert.equal(isSessionCurrent(boundary, at(now, -1)), true);
  assert.equal(isSessionCurrent(boundary, now), false);
  assert.equal(isSessionCurrent(boundary, at(now, 1)), false);
  assert.equal(isSessionCurrent({ ...boundary, issuedAt: now, expiresAt: at(now, 1) }, now), true);

  const sessions = [
    { token: createAdminToken() },
    await fixtureSession(admin, { issuedAt: at(now, -3000), expiresAt: at(now, -1000) }),
    await fixtureSession(admin, { issuedAt: at(now, -1000), expiresAt: now }),
    await fixtureSession(admin, { issuedAt: at(now, 30_000), expiresAt: at(now, 90_000) }),
    await fixtureSession(admin, { issuedAt: at(now, -1000), revokedAt: now }),
    await fixtureSession(inactive),
    await fixtureSession(noncanonical),
    await fixtureSession(ambiguous),
  ];
  const before = await snapshotApplicationRows(guard);
  const ids = new Set();
  for (const { token } of sessions) {
    const profile = await me(token);
    const revoke = await logout(token);
    unauthorized(profile);
    unauthorized(revoke);
    ids.add(profile.body.error.requestId);
    ids.add(revoke.body.error.requestId);
  }
  assert.equal(ids.size, sessions.length * 2);
  await assertUnchanged(before);
});

test('database availability and unexpected lookup failures are sanitized and fail closed', async () => {
  const token = createAdminToken();
  const original = prisma.$queryRaw;
  try {
    for (const [dbCode, status, code] of [
      ['P1001', 503, 'SERVICE_UNAVAILABLE'], ['synthetic-unexpected', 500, 'INTERNAL_ERROR'],
    ]) {
      prisma.$queryRaw = () => { throw Object.assign(new Error('private database details'), { code: dbCode }); };
      for (const operation of [me, logout]) {
        const result = await operation(token);
        assertError(result, status, code);
        assert.ok(!result.data.includes('private database details') && !result.data.includes(token));
      }
    }
  } finally { prisma.$queryRaw = original; }
});

test('logout revokes the current session only, preserves timestamps and rejects caller-selected IDs', async () => {
  const admin = await fixtureAdmin();
  const other = await fixtureAdmin(otherEmail);
  const current = await fixtureSession(admin);
  const sameAdmin = await fixtureSession(admin);
  const unrelated = await fixtureSession(other);
  const accountBefore = await prisma.admin.findUniqueOrThrow({ where: { adminId: admin.adminId } });
  const before = await snapshotApplicationRows(guard);
  assertError(await call(`${authPath}/logout?sessionId=${unrelated.sessionId}`, {
    method: 'POST', token: current.token,
  }), 400, 'VALIDATION_ERROR');
  assertError(await logout(current.token, { body: JSON.stringify({ adminId: other.adminId }) }), 400, 'VALIDATION_ERROR');
  unauthorized(await logout());
  await assertUnchanged(before);

  const earliest = await clock();
  noContent(await logout(current.token));
  const saved = await stored(current.sessionId);
  assertPreserved(current, saved, true);
  assert.ok(saved.revokedAt >= earliest && saved.revokedAt <= await clock());
  unauthorized(await me(current.token));
  unauthorized(await logout(current.token));
  assertPreserved(sameAdmin, await stored(sameAdmin.sessionId), false);
  assertPreserved(unrelated, await stored(unrelated.sessionId), false);
  assert.deepEqual((await me(sameAdmin.token)).body, admin);
  assert.deepEqual((await me(unrelated.token)).body, other);
  assert.equal((await stored(current.sessionId)).revokedAt.getTime(), saved.revokedAt.getTime());
  assert.equal(await prisma.adminSession.count(), 3);
  assert.ok(isDeepStrictEqual(await prisma.admin.findUniqueOrThrow({ where: { adminId: admin.adminId } }), accountBefore));
});

test('logout rollback and lock contention fail without revocation and allow retry', async () => {
  const admin = await fixtureAdmin();
  const session = await fixtureSession(admin);
  const before = await snapshotApplicationRows(guard);
  const client = await connectClient(testUrlString);
  try {
    await client.query('ALTER TABLE admin_sessions ADD CONSTRAINT fixture_no_revoke CHECK (revoked_at IS NULL) NOT VALID');
    try {
      assertError(await logout(session.token), 500, 'INTERNAL_ERROR');
      await assertUnchanged(before);
    } finally { await client.query('ALTER TABLE admin_sessions DROP CONSTRAINT fixture_no_revoke'); }
    await client.query('BEGIN');
    try {
      await client.query('SELECT admin_id FROM admins WHERE admin_id = $1 FOR UPDATE', [admin.adminId]);
      assertError(await logout(session.token), 503, 'SERVICE_UNAVAILABLE');
      await assertUnchanged(before);
    } finally { await client.query('ROLLBACK'); }
  } finally { await client.end(); }
  noContent(await logout(session.token));
  assertPreserved(session, await stored(session.sessionId), true);
});

function pauseTransactions(count) {
  const original = prisma.$transaction;
  const ready = Promise.withResolvers();
  const release = Array.from({ length: count }, () => Promise.withResolvers());
  let arrivals = 0;
  prisma.$transaction = async (...args) => {
    const gate = release[arrivals++];
    if (arrivals === count) {
      prisma.$transaction = original;
      ready.resolve();
    }
    await gate.promise;
    return original.apply(prisma, args);
  };
  return {
    entered: ready.promise,
    resume(index) { release[index].resolve(); },
    close() {
      prisma.$transaction = original;
      for (const gate of release) gate.resolve();
    },
  };
}

test('overlapping authenticated logouts record one revocation and preserve its timestamp', async () => {
  const admin = await fixtureAdmin();
  const session = await fixtureSession(admin);
  const other = await fixtureSession(admin);
  const gate = pauseTransactions(2);
  const first = logout(session.token);
  const second = logout(session.token);
  try {
    await Promise.race([gate.entered, first.then(() => assert.fail('First logout did not pause.')),
      second.then(() => assert.fail('Second logout did not pause.'))]);
    gate.resume(0);
    noContent(await Promise.race([first, second]));
    const original = (await stored(session.sessionId)).revokedAt;
    assert.ok(original);
    gate.resume(1);
    const results = await Promise.all([first, second]);
    unauthorized(results.find(({ status }) => status !== 204));
    assert.equal((await stored(session.sessionId)).revokedAt.getTime(), original.getTime());
    assertPreserved(other, await stored(other.sessionId), false);
  } finally { gate.close(); }
});

for (const winner of ['password reset', 'deactivation', 'expiration']) {
  test(`${winner} after middleware authentication prevents logout authorization`, async () => {
    const admin = await fixtureAdmin();
    await fixtureAdmin(otherEmail);
    const session = await fixtureSession(admin);
    const gate = pauseTransactions(1);
    const attempting = logout(session.token);
    try {
      await Promise.race([gate.entered, attempting.then(() => assert.fail('Logout did not pause after authentication.'))]);
      if (winner === 'password reset') await resetAdminPassword(prisma, email, replacement);
      if (winner === 'deactivation') await deactivateAdmin(prisma, email);
      if (winner === 'expiration') {
        await prisma.adminSession.update({ where: { sessionId: session.sessionId }, data: { expiresAt: await clock() } });
      }
      const before = await snapshotApplicationRows(guard);
      gate.resume(0);
      unauthorized(await attempting);
      await assertUnchanged(before);
      const saved = await stored(session.sessionId);
      if (winner === 'expiration') assert.equal(saved.revokedAt, null);
      else assertPreserved(session, saved, true);
    } finally { gate.close(); }
  });
}

for (const mutation of ['logout', 'password reset', 'deactivation']) {
  test(`transactional authorization holds the Admin lock through a write while ${mutation} waits`, async () => {
    const admin = await fixtureAdmin();
    const session = await fixtureSession(admin);
    await fixtureAdmin(otherEmail);
    const inactive = await fixtureSession(await fixtureAdmin('inactive-fixture@example.invalid', false));
    const authorized = Promise.withResolvers();
    const commit = Promise.withResolvers();
    const writing = prisma.$transaction(async (transaction) => {
      const current = await authorizeAdminTransaction(transaction, session.context);
      assert.deepEqual(current?.admin, session.context);
      authorized.resolve();
      await commit.promise;
      await transaction.book.create({ data: { bookId: id(1), title: 'Authorization fixture', author: 'Test' } });
    });
    let competing;
    try {
      await Promise.race([authorized.promise, writing.then(() => assert.fail('Write did not wait for commit barrier.'))]);
      if (mutation === 'logout') competing = logout(session.token);
      if (mutation === 'password reset') competing = resetAdminPassword(prisma, email, replacement);
      if (mutation === 'deactivation') competing = deactivateAdmin(prisma, email);
      const client = await connectClient(testUrlString);
      try {
        let waiting = false;
        for (let attempt = 0; attempt < 120 && !waiting; attempt++) {
          const { rows } = await client.query(`
            SELECT EXISTS (SELECT 1 FROM pg_stat_activity WHERE datname = current_database()
              AND wait_event_type = 'Lock' AND query LIKE '%FROM admins WHERE admin_id = % FOR UPDATE%') AS waiting
          `);
          waiting = rows[0].waiting;
          if (!waiting) await delay(10);
        }
        assert.ok(waiting, 'The competing operation must wait on the authorized transaction.');
      } finally { await client.end(); }
    } finally { commit.resolve(); }
    await writing;
    const result = await competing;
    if (mutation === 'logout') noContent(result);
    else assert.equal(result.adminId, admin.adminId);
    assert.equal(await prisma.book.count(), 1);
    assertPreserved(session, await stored(session.sessionId), true);
    await prisma.$transaction(async (transaction) => {
      assert.equal(await authorizeAdminTransaction(transaction, session.context), null);
      assert.equal(await authorizeAdminTransaction(transaction, inactive.context), null);
    });
  });
}

test('login, profile, selective logout, reset and deactivation form the implemented HTTP lifecycle', async () => {
  const admin = await provisionAdmin(prisma, email, password);
  await fixtureAdmin(otherEmail);
  const first = await login(email);
  const second = await login(email);
  assert.equal(first.status, 200);
  assert.equal(second.status, 200);
  assert.deepEqual((await me(first.body.accessToken)).body, admin);
  noContent(await logout(first.body.accessToken));
  unauthorized(await me(first.body.accessToken));
  assert.deepEqual((await me(second.body.accessToken)).body, admin);
  const firstLogout = await prisma.adminSession.findUniqueOrThrow({ where: { tokenHash: digestAdminToken(first.body.accessToken) } });
  await resetAdminPassword(prisma, email, replacement);
  unauthorized(await me(second.body.accessToken));
  assert.equal((await stored(firstLogout.sessionId)).revokedAt.getTime(), firstLogout.revokedAt.getTime());
  assertError(await login(email), 401, 'INVALID_CREDENTIALS');
  const last = await login(email, replacement);
  assert.equal(last.status, 200);
  assert.deepEqual((await me(last.body.accessToken)).body, admin);
  await deactivateAdmin(prisma, email);
  unauthorized(await me(last.body.accessToken));
  assertError(await login(email, replacement), 401, 'INVALID_CREDENTIALS');
  assert.equal(await prisma.adminSession.count(), 3);
});

test('a fresh backend process accepts a persisted live session and rejects expired and revoked sessions', async () => {
  const restartEmail = 'restart-session-fixture@example.invalid';
  const admin = await provisionAdmin(prisma, restartEmail, password);
  const live = await login(restartEmail);
  const revoked = await login(restartEmail);
  assert.equal(live.status, 200);
  assert.equal(revoked.status, 200);
  noContent(await logout(revoked.body.accessToken));
  const now = await clock();
  const expired = await fixtureSession(admin, { issuedAt: at(now, -3_600_001), expiresAt: at(now, -1) });
  unauthorized(await me(expired.token));
  const before = await snapshotApplicationRows(guard);
  await new Promise((resolve) => http.close(resolve));

  const child = spawn(process.execPath, ['--input-type=module', '-e', `
    import { app } from './src/app.js';
    const server = app.listen(0, '127.0.0.1', () => process.send(server.address().port));
  `], { env: { ...process.env, DATABASE_URL: testUrlString }, stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
  const closed = once(child, 'close');
  const deadline = setTimeout(() => child.kill(), 12_000);
  try {
    const port = await Promise.race([
      once(child, 'message').then(([value]) => value),
      closed.then(() => assert.fail('Fresh backend process exited before listening.')),
    ]);
    const profile = async (token) => fetch(`http://127.0.0.1:${port}${mePath}`, {
      headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(5000),
    });
    const current = await profile(live.body.accessToken);
    assert.equal(current.status, 200);
    assert.deepEqual(await current.json(), admin);
    for (const token of [revoked.body.accessToken, expired.token]) {
      const rejected = await profile(token);
      assert.equal(rejected.status, 401);
      assert.equal((await rejected.json()).error.code, 'ADMIN_AUTH_REQUIRED');
    }
    await assertUnchanged(before);
  } finally {
    clearTimeout(deadline);
    child.kill();
    await closed;
    await startHttp();
  }
});

test('hardware and administrator credentials remain isolated and public APIs stay public', async () => {
  const admin = await fixtureAdmin();
  const session = await fixtureSession(admin);
  await prisma.bookcase.create({ data: { bookcaseId: id(3), name: 'Auth fixture' } });
  await prisma.shelf.create({ data: { shelfId: id(4), bookcaseId: id(3), shelfNumber: 1 } });
  await prisma.section.create({ data: { sectionId: id(5), shelfId: id(4), position: 1, side: 'left' } });
  await prisma.device.create({ data: { deviceId: id(6), sectionId: id(5), type: 'led',
    hardwareAddress: 'auth-fixture', status: 'online', lastSeenAt: new Date() } });
  const path = `/api/v1/devices/${id(6)}/commands`;
  assert.equal((await call(path, { token: hardwareToken })).status, 200);
  assertError(await call(path, { token: session.token }), 401, 'DEVICE_UNAUTHENTICATED');
  unauthorized(await me(hardwareToken));
  unauthorized(await logout(hardwareToken));
  assert.equal((await call('/api/v1/books')).status, 200);
  assert.equal((await call('/api/v1/borrowings/pending')).status, 200);
  const events = await fetch(`http://127.0.0.1:${http.address().port}/api/v1/events`, { signal: AbortSignal.timeout(5000) });
  assert.equal(events.status, 200);
  await events.body.cancel();
});
