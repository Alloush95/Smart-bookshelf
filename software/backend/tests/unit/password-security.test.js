import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { test } from 'node:test';
import { hashPassword, isValidNewPassword, verifyPassword } from '../../src/services/password-security.js';

const sample = '  Räksmörgås 😀 phrasé  ';
const format = /^scrypt\$1\$131072\$8\$1\$[a-f0-9]{32}\$[a-f0-9]{128}$/;

test('the production scrypt profile verifies exact Unicode and whitespace with fresh salts', async (t) => {
  const started = performance.now();
  const before = process.resourceUsage().maxRSS;
  const first = await hashPassword(sample);
  const hashed = performance.now();
  assert.ok(format.test(first) && !first.includes(sample));
  assert.ok(await verifyPassword(sample, first));
  const verified = performance.now();
  const pairStart = performance.now();
  const [same, different] = await Promise.all([hashPassword(sample), hashPassword(sample + '!')]);
  const pairMs = performance.now() - pairStart;
  assert.ok(format.test(same) && format.test(different));
  assert.ok(first.split('$')[5] !== same.split('$')[5]);
  assert.ok(first !== same && first !== different);
  assert.ok(await verifyPassword(sample + '!', different));
  assert.equal(await verifyPassword(sample.trim(), first), false);
  assert.equal(await verifyPassword(sample.normalize('NFD'), first), false);
  assert.equal(await verifyPassword('a different fixture password', first), false);
  t.diagnostic(JSON.stringify({ scryptMetrics: {
    hashMs: Math.round(hashed - started), verifyMs: Math.round(verified - hashed), twoHashesMs: Math.round(pairMs),
    peakRssKiB: process.resourceUsage().maxRSS, initialPeakRssKiB: before,
  } }));
});

test('password policy admits its Unicode and byte boundaries and rejects malformed or unsafe input', async () => {
  for (const password of ['x'.repeat(15), 'x'.repeat(128), '😀'.repeat(128), ' '.repeat(15)]) {
    assert.ok(isValidNewPassword(password));
  }
  for (const password of [null, 42, {}, '', 'x'.repeat(14), 'x'.repeat(129), '😀'.repeat(128) + 'x',
    'fixture long phrase\uD800', 'fixture long phrase\uDC00', 'fixture long phrase\n', 'fixture long phrase\u007F',
    'fixture long phrase\u2028', 'fixture long phrase\u202E']) {
    assert.ok(!isValidNewPassword(password));
  }
  await assert.rejects(hashPassword('short'), { message: 'PASSWORD_POLICY' });
  assert.equal(await verifyPassword('', 'anything'), false);
});

test('noncanonical, unknown and oversized hash profiles are rejected before invoking scrypt', async (t) => {
  const expensive = t.mock.method(crypto, 'scrypt', () => assert.fail('Invalid profiles cannot derive keys.'));
  const encoded = ['scrypt', '1', '131072', '8', '1', 'a'.repeat(32), 'b'.repeat(128)];
  for (const [index, value] of [[0, 'sha256'], [1, '2'], [2, '999999'], [2, '0131072'], [3, '9'], [4, '2'],
    [5, 'a'.repeat(31)], [5, 'A'.repeat(32)], [5, 'g'.repeat(32)], [6, 'b'.repeat(126)], [6, 'B'.repeat(128)]]) {
    const invalid = [...encoded];
    invalid[index] = value;
    assert.equal(await verifyPassword(sample, invalid.join('$')), false);
  }
  assert.equal(await verifyPassword(sample, 'x'.repeat(4096)), false);
  assert.equal(await verifyPassword('malformed\uD800', encoded.join('$')), false);
  assert.equal(expensive.mock.callCount(), 0);
});

test('two active derivations reject a third and release capacity after callback and synchronous failures', async (t) => {
  const callbacks = [];
  let throwSynchronously = false;
  const derive = t.mock.method(crypto, 'scrypt', (_password, _salt, _length, _profile, done) => {
    if (throwSynchronously) throw new Error('synthetic internal details');
    callbacks.push(done);
  });
  const first = assert.rejects(hashPassword(sample), { message: 'PASSWORD_HASH_FAILED' });
  const second = hashPassword(sample);
  await assert.rejects(hashPassword(sample), { message: 'PASSWORD_CAPACITY_EXHAUSTED' });
  assert.equal(derive.mock.callCount(), 2);
  callbacks.shift()(new Error('synthetic internal details'));
  await first;
  const third = hashPassword(sample);
  callbacks.shift()(null, Buffer.alloc(64, 1));
  callbacks.shift()(null, Buffer.alloc(64, 2));
  assert.ok(format.test(await second));
  assert.ok(format.test(await third));
  throwSynchronously = true;
  await assert.rejects(hashPassword(sample), { message: 'PASSWORD_HASH_FAILED' });
  throwSynchronously = false;
  const recovered = hashPassword(sample);
  callbacks.shift()(null, Buffer.alloc(64, 3));
  assert.ok(format.test(await recovered));
});
