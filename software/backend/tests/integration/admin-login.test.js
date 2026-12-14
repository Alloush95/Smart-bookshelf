import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { once } from 'node:events';
import { performance } from 'node:perf_hooks';
import { isDeepStrictEqual, promisify } from 'node:util';
import { after, afterEach, before, beforeEach, test } from 'node:test';
import {
  connectClient, countApplicationRows, snapshotApplicationRows, testUrlString, verifyTestDatabase,
} from './test-database.js';
import { deactivateAdmin, provisionAdmin, resetAdminPassword } from '../../src/services/admin-accounts.js';

const guard = await verifyTestDatabase();
process.env.DATABASE_URL = testUrlString;
const { app } = await import('../../src/app.js');
const { prisma, disconnectDatabase } = await import('../../src/config/database.js');
const email = 'login-fixture@example.invalid';
const password = '  synthetic login phrasé 😀  ';
const replacement = 'replacement fixture passphrase';
const otherEmail = 'other-login@example.invalid';
const scrypt = crypto.scrypt.bind(crypto);
const digest = (token) => crypto.createHash('sha256').update(token).digest('hex');
let http;
let now = 0;

before(async () => {
  http = app.listen(0, '127.0.0.1');
  await once(http, 'listening');
});

beforeEach((t) => {
  now += 900_000;
  t.mock.method(performance, 'now', () => now);
});

afterEach(async () => {
  // This suite holds the verified empty-database lock and owns all its account fixtures.
  await prisma.$transaction([prisma.adminSession.deleteMany(), prisma.admin.deleteMany()]);
});

after(async () => {
  try {
    if (http?.listening) await new Promise((resolve) => http.close(resolve));
    assert.ok(Object.values(await countApplicationRows(guard)).every((count) => count === 0));
  } finally {
    try { await disconnectDatabase(); } finally { await guard.end(); }
  }
});

async function login(payload = { email, password }, { raw, headers, query = '' } = {}) {
  const response = await fetch(`http://127.0.0.1:${http.address().port}/api/v1/admin/auth/login${query}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...headers },
    body: raw ?? JSON.stringify(payload), signal: AbortSignal.timeout(12_000),
  });
  assert.equal(response.headers.get('cache-control'), 'no-store');
  return { status: response.status, headers: response.headers, body: await response.json() };
}

function assertError(result, status, code, message) {
  assert.equal(result.status, status);
  assert.deepEqual(Object.keys(result.body), ['error']);
  const { error } = result.body;
  assert.deepEqual(Object.keys(error).sort(), ['code', 'message', 'requestId']);
  assert.equal(error.code, code);
  if (message) assert.equal(error.message, message);
  assert.match(error.requestId, /^[0-9a-f-]{36}$/);
  const rendered = JSON.stringify(result.body);
  assert.ok(!rendered.includes(password) && !rendered.includes(replacement) && !rendered.includes(testUrlString));
}

const invalidCredentials = (result) => assertError(result, 401, 'INVALID_CREDENTIALS', 'Invalid email or password.');
const clock = async () => (await prisma.$queryRaw`SELECT clock_timestamp()::timestamptz(3) AS now`)[0].now;

async function assertSession(result, admin, earliest, latest) {
  assert.equal(result.status, 200);
  const body = result.body;
  assert.deepEqual(Object.keys(body).sort(), ['accessToken', 'admin', 'expiresAt', 'expiresIn', 'tokenType']);
  assert.deepEqual(body.admin, admin);
  assert.equal(body.tokenType, 'Bearer');
  assert.equal(body.expiresIn, 3600);
  const bytes = Buffer.from(body.accessToken, 'base64url');
  assert.ok(/^[A-Za-z0-9_-]{43}$/.test(body.accessToken) && bytes.length === 32 &&
    bytes.toString('base64url') === body.accessToken, 'The token must be canonical unpadded base64url.');
  const session = await prisma.adminSession.findUniqueOrThrow({ where: { tokenHash: digest(body.accessToken) } });
  assert.equal(session.adminId, admin.adminId);
  assert.ok(session.issuedAt >= earliest && session.issuedAt <= latest);
  assert.equal(session.expiresAt.getTime() - session.issuedAt.getTime(), 3_600_000);
  assert.equal(session.expiresAt.toISOString(), body.expiresAt);
  assert.equal(session.revokedAt, null);
  assert.ok(!JSON.stringify(session).includes(body.accessToken));
  return session;
}

test('concurrent logins commit independent sessions, preserve exact passwords and retain existing account state', async (t) => {
  const admin = await provisionAdmin(prisma, email, password);
  const before = await prisma.admin.findUniqueOrThrow({ where: { adminId: admin.adminId } });
  const earliest = await clock();
  const [first, second] = await Promise.all([login({ email: `  ${email.toUpperCase()}  `, password }), login()]);
  const latest = await clock();
  const one = await assertSession(first, admin, earliest, latest);
  const two = await assertSession(second, admin, earliest, latest);
  assert.ok(first.body.accessToken !== second.body.accessToken);
  assert.ok(one.sessionId !== two.sessionId);
  assert.equal(await prisma.adminSession.count(), 2);
  assert.ok(isDeepStrictEqual(await prisma.admin.findUniqueOrThrow({ where: { adminId: admin.adminId } }), before));

  const start = process.hrtime.bigint();
  const timed = await login();
  const validMs = Number(process.hrtime.bigint() - start) / 1e6;
  assert.equal(timed.status, 200);
  const wrongStart = process.hrtime.bigint();
  invalidCredentials(await login({ email, password: password.trim() }));
  const wrongMs = Number(process.hrtime.bigint() - wrongStart) / 1e6;
  const unknownStart = process.hrtime.bigint();
  invalidCredentials(await login({ email: 'unknown-timing@example.invalid', password }));
  const unknownMs = Number(process.hrtime.bigint() - unknownStart) / 1e6;
  assert.equal(await prisma.adminSession.count(), 3);
  assert.ok(isDeepStrictEqual(await prisma.adminSession.findUnique({ where: { sessionId: one.sessionId } }), one));
  t.diagnostic(JSON.stringify({ loginMetrics: { validMs: Math.round(validMs), wrongMs: Math.round(wrongMs), unknownMs: Math.round(unknownMs) } }));
});

test('verification accepts a safe stored legacy password below the creation minimum', async () => {
  const earlierPassword = 'old fixture';
  const salt = crypto.randomBytes(16);
  const key = await promisify(scrypt)(earlierPassword, salt, 64, { N: 131072, r: 8, p: 1, maxmem: 256 * 1024 * 1024 });
  await prisma.admin.create({ data: {
    email, passwordHash: `scrypt$1$131072$8$1$${salt.toString('hex')}$${key.toString('hex')}`,
  } });
  assert.equal((await login({ email, password: earlierPassword })).status, 200);
  assert.equal(await prisma.adminSession.count(), 1);
});

test('all credential failure classes return the same envelope and use one bounded derivation', async (t) => {
  await provisionAdmin(prisma, email, password);
  await prisma.admin.createMany({ data: [
    { email: 'inactive@example.invalid', passwordHash: 'invalid', isActive: false },
    { email: 'invalid@example.invalid', passwordHash: 'invalid' },
    { email: ' Noncanonical@Example.Invalid ', passwordHash: 'invalid' },
    { email: ' Ambiguous@Example.Invalid ', passwordHash: 'invalid' },
    { email: 'ambiguous@example.invalid', passwordHash: 'invalid' },
  ] });
  const cryptoCalls = t.mock.method(crypto, 'scrypt', scrypt);
  const labels = ['unknown', 'inactive', 'invalid', 'noncanonical', 'ambiguous'];
  const responses = [];
  for (const label of labels) responses.push(await login({ email: `${label}@example.invalid`, password }));
  responses.push(await login({ email, password: replacement }));
  responses.forEach(invalidCredentials);
  assert.equal(new Set(responses.map(({ body }) => body.error.requestId)).size, responses.length);
  assert.equal(cryptoCalls.mock.callCount(), responses.length);
  assert.equal(await prisma.adminSession.count(), 0);
});

test('login validates body and query shape, charset and size with no-store before derivation', async (t) => {
  const cryptoCalls = t.mock.method(crypto, 'scrypt', () => assert.fail('Unexpected derivation.'));
  for (const [body, opts] of [
    [[], {}], [null, { raw: 'null' }], [null, { raw: '{' }], [null, { raw: '"string"' }],
    [{ password }, {}], [{ email }, {}], [{ email, password, extra: true }, {}],
    [{ email, password: 1 }, {}], [{ email: 1, password }, {}],
    [{ email, password: '' }, {}], [{ email, password: 'a'.repeat(129) }, {}], [{ email, password: '\uD800' }, {}],
    [{ email, password }, { query: '?extra=1&extra=2' }],
    [{ email, password }, { headers: { 'Content-Type': 'text/plain' } }],
    [{ email, password }, { headers: { 'Content-Type': 'application/json; charset=iso-8859-1' } }],
    [{ email, password }, { headers: { 'Content-Encoding': 'gzip' } }],
  ]) {
    assertError(await login(body, opts), 400, 'VALIDATION_ERROR');
  }
  assertError(await login({ email, password: 'x'.repeat(4096) }), 413, 'PAYLOAD_TOO_LARGE');
  assert.equal(cryptoCalls.mock.callCount(), 0);
  assert.equal(await prisma.adminSession.count(), 0);
});

test('successful and unknown-account attempts share normalized email limits without disclosing identity', async (t) => {
  await provisionAdmin(prisma, email, password);
  const calls = t.mock.method(crypto, 'scrypt', scrypt);
  for (let index = 0; index < 5; index++) {
    assert.equal((await login(index % 2 ? { email: ` ${email.toUpperCase()} `, password } : undefined)).status, 200);
  }
  const blocked = await login();
  assertError(blocked, 429, 'LOGIN_RATE_LIMITED');
  assert.equal(blocked.headers.get('retry-after'), '900');
  assert.equal(calls.mock.callCount(), 5);
  const missing = { email: 'missing-rate@example.invalid', password };
  for (let index = 0; index < 5; index++) invalidCredentials(await login(missing));
  const unknownBlocked = await login(missing);
  assertError(unknownBlocked, 429, 'LOGIN_RATE_LIMITED', blocked.body.error.message);
  assert.equal(calls.mock.callCount(), 10);
  now += 899_999;
  const almost = await login();
  assertError(almost, 429, 'LOGIN_RATE_LIMITED');
  assert.equal(almost.headers.get('retry-after'), '1');
  now += 1;
  assert.equal((await login()).status, 200);
  assert.equal(await prisma.adminSession.count(), 6);
});

test('spoofed forwarding headers do not bypass the source limit or trigger a blocked derivation', async (t) => {
  const calls = t.mock.method(crypto, 'scrypt', (_password, _salt, _length, _profile, done) => {
    done(null, Buffer.alloc(64));
  });
  for (let index = 0; index < 30; index++) {
    invalidCredentials(await login({ email: `different-${index}@example.invalid`, password }, {
      headers: { 'X-Forwarded-For': `203.0.113.${index + 1}` },
    }));
  }
  const blocked = await login({ email: 'source-limit@example.invalid', password }, {
    headers: { 'X-Forwarded-For': '198.51.100.1' },
  });
  assertError(blocked, 429, 'LOGIN_RATE_LIMITED');
  assert.equal(blocked.headers.get('retry-after'), '900');
  assert.equal(calls.mock.callCount(), 30);
  assert.equal(await prisma.adminSession.count(), 0);
});

test('the actual HTTP route returns busy for a third derivation and recovers after failure and success', async (t) => {
  const entered = Promise.withResolvers();
  const callbacks = [];
  const derivation = t.mock.method(crypto, 'scrypt', (_password, _salt, _length, _profile, done) => {
    callbacks.push(done);
    if (callbacks.length === 2) entered.resolve();
  });
  const first = login();
  const second = login();
  try {
    await Promise.race([entered.promise, first.then(() => assert.fail('First login did not pause.')),
      second.then(() => assert.fail('Second login did not pause.'))]);
    const busy = await login();
    assertError(busy, 503, 'AUTHENTICATION_BUSY');
    assert.equal(busy.headers.get('retry-after'), '1');
    callbacks.shift()(new Error('private engine details'));
    callbacks.shift()(null, Buffer.alloc(64));
    const results = await Promise.all([first, second]);
    assertError(results.find(({ status }) => status === 500), 500, 'INTERNAL_ERROR');
    invalidCredentials(results.find(({ status }) => status === 401));
  } finally {
    for (const done of callbacks.splice(0)) done(null, Buffer.alloc(64));
  }
  derivation.mock.restore();
  invalidCredentials(await login());
  assert.equal(await prisma.adminSession.count(), 0);
});

function pauseNextTransaction() {
  const entered = Promise.withResolvers();
  const resume = Promise.withResolvers();
  const original = prisma.$transaction;
  prisma.$transaction = async (...args) => {
    prisma.$transaction = original;
    entered.resolve();
    await resume.promise;
    return original.apply(prisma, args);
  };
  return { entered: entered.promise, resume() {
    prisma.$transaction = original;
    resume.resolve();
  } };
}

for (const action of ['password reset', 'deactivation']) {
  const mutate = action === 'password reset'
    ? () => resetAdminPassword(prisma, email, replacement) : () => deactivateAdmin(prisma, email);

  test(`${action} committed after verification but before the login transaction prevents issuance`, async () => {
    await provisionAdmin(prisma, email, password);
    await provisionAdmin(prisma, otherEmail, password);
    const barrier = pauseNextTransaction();
    const attempting = login();
    try {
      await Promise.race([barrier.entered, attempting.then(() => assert.fail('Login did not pause before its transaction.'))]);
      await mutate();
    } finally { barrier.resume(); }
    invalidCredentials(await attempting);
    assert.equal(await prisma.adminSession.count(), 0);
  });

  test(`a session committed before ${action} is revoked without changing unrelated sessions`, async () => {
    const admin = await provisionAdmin(prisma, email, password);
    const unrelated = await provisionAdmin(prisma, otherEmail, password);
    const earliest = await clock();
    const result = await login();
    const otherResult = await login({ email: otherEmail, password });
    const latest = await clock();
    const session = await assertSession(result, admin, earliest, latest);
    const other = await assertSession(otherResult, unrelated, earliest, latest);
    const otherAdmin = await prisma.admin.findUniqueOrThrow({ where: { adminId: unrelated.adminId } });
    await mutate();
    const revoked = await prisma.adminSession.findUniqueOrThrow({ where: { sessionId: session.sessionId } });
    assert.ok(revoked.revokedAt >= session.issuedAt);
    assert.ok(isDeepStrictEqual({ ...revoked, revokedAt: null }, session));
    assert.ok(isDeepStrictEqual(await prisma.adminSession.findUnique({ where: { sessionId: other.sessionId } }), other));
    assert.ok(isDeepStrictEqual(await prisma.admin.findUnique({ where: { adminId: unrelated.adminId } }), otherAdmin));
    invalidCredentials(await login());
    assert.equal(await prisma.adminSession.count(), 2);
  });
}

test('locking contention returns service unavailable and succeeds once the lock is released', async () => {
  const { adminId } = await provisionAdmin(prisma, email, password);
  const client = await connectClient(testUrlString);
  try {
    await client.query('BEGIN');
    await client.query('SELECT admin_id FROM admins WHERE admin_id = $1 FOR UPDATE', [adminId]);
    assertError(await login(), 503, 'SERVICE_UNAVAILABLE');
    assert.equal(await prisma.adminSession.count(), 0);
  } finally {
    try { await client.query('ROLLBACK'); } finally { await client.end(); }
  }
  assert.equal((await login()).status, 200);
});

test('session insertion failure rolls back and the next login can commit', async () => {
  await provisionAdmin(prisma, email, password);
  const before = await snapshotApplicationRows(guard);
  const client = await connectClient(testUrlString);
  try {
    await client.query('ALTER TABLE admin_sessions ADD CONSTRAINT fixture_no_sessions CHECK (false) NOT VALID');
    assertError(await login(), 500, 'INTERNAL_ERROR');
    assert.ok(isDeepStrictEqual(await snapshotApplicationRows(guard), before));
  } finally {
    try { await client.query('ALTER TABLE admin_sessions DROP CONSTRAINT IF EXISTS fixture_no_sessions'); } finally { await client.end(); }
  }
  assert.equal((await login()).status, 200);
  assert.equal(await prisma.adminSession.count(), 1);
});

test('entropy failure and a digest collision expose no credential and do not overwrite sessions', async (t) => {
  await provisionAdmin(prisma, email, password);
  const existing = await login();
  assert.equal(existing.status, 200);
  const original = crypto.randomBytes;
  let fail = true;
  t.mock.method(crypto, 'randomBytes', (size) => {
    if (size !== 32) return original(size);
    if (fail) throw new Error('test entropy failure');
    return Buffer.from(existing.body.accessToken, 'base64url');
  });
  const before = await snapshotApplicationRows(guard);
  for (const failure of [true, false]) {
    fail = failure;
    const error = await login();
    assertError(error, 500, 'INTERNAL_ERROR');
    assert.ok(!JSON.stringify(error.body).includes(existing.body.accessToken));
    assert.ok(isDeepStrictEqual(await snapshotApplicationRows(guard), before));
  }
});
