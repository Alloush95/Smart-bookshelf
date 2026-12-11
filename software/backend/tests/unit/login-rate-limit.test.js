import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createLoginRateLimiter } from '../../src/services/login-rate-limit.js';

const windowMs = 900_000;

test('account windows are sliding, count admissions across sources and do not extend on rejection', () => {
  let time = 0;
  const admit = createLoginRateLimiter(() => time);
  assert.equal(admit('a', 'first'), 0);
  time = 100;
  for (let index = 0; index < 4; index++) assert.equal(admit('a', 'second'), 0);
  assert.equal(admit('a', 'third'), 900);
  assert.equal(admit('b', 'third'), 0);
  time = windowMs - 1;
  assert.equal(admit('a', 'third'), 1);
  time += 1;
  assert.equal(admit('a', 'third'), 0);
  assert.equal(admit('a', 'third'), 1);
});

test('source limit is independent of email and blocked requests consume neither allowance', async () => {
  let time = 0;
  const admit = createLoginRateLimiter(() => time);
  const results = await Promise.all(Array.from({ length: 60 }, (_, index) =>
    Promise.resolve().then(() => admit(`email-${index}`, 'one-source'))));
  assert.equal(results.filter((wait) => wait === 0).length, 30);
  assert.equal(results.filter((wait) => wait === 900).length, 30);
  for (let index = 0; index < 5; index++) assert.equal(admit('email-59', 'other-source'), 0);
  assert.equal(admit('email-59', 'other-source'), 900);
  time = windowMs;
  assert.equal(admit('email-59', 'one-source'), 0);
});

test('both key maps remain bounded without evicting live identities and reclaim expired keys', () => {
  let time = 0;
  const admit = createLoginRateLimiter(() => time);
  for (let index = 0; index < 4096; index++) assert.equal(admit(`account-${index}`, `source-${index}`), 0);
  time = 123;
  for (let index = 0; index < 8192; index++) {
    assert.equal(admit(`new-${index}`, 'source-0'), 900);
    assert.equal(admit('account-0', `new-${index}`), 900);
  }
  for (let index = 0; index < 4; index++) assert.equal(admit('account-0', 'source-0'), 0);
  assert.equal(admit('account-0', 'source-0'), 900);
  time = windowMs;
  assert.equal(admit('new-account', 'new-source'), 0);
});
