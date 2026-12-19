import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { PassThrough, Writable } from 'node:stream';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { runAdminCli, terminalQuestion } from '../../scripts/admin-cli.js';

const script = fileURLToPath(new URL('../../scripts/admin.js', import.meta.url));
const target = 'postgresql://fixture-user:fixture-secret@127.0.0.1:6543/fixture_db';
const fixturePassword = 'synthetic-only fixture';

function harness(overrides = {}) {
  const promptResults = ['fixture@example.invalid', fixturePassword, fixturePassword, 'create'];
  const output = [];
  const prompts = [];
  let connectionCount = 0;
  const args = {
    args: ['create'], url: target, interactive: true,
    ask: async (label, options) => {
      prompts.push([label, options]);
      return promptResults.shift();
    },
    write: (line) => output.push(line), writeError: (line) => output.push(line),
    connect: async () => { connectionCount += 1; throw new Error(target); },
    ...overrides,
  };
  return { run: () => runAdminCli(args), output, prompts, promptResults, connections: () => connectionCount };
}

test('CLI validation rejects unknown command, extra arguments, implicit database and noninteractive input', async () => {
  for (const options of [{ args: ['unknown'] }, { args: ['create', fixturePassword] }, { url: undefined },
    { url: 'https://example.invalid' }, { url: target + '?host=other.example.invalid' },
    { url: 'postgresql://fixture-user@127.0.0.1/db' }, { interactive: false }]) {
    const cli = harness(options);
    assert.equal(await cli.run(), 2);
    assert.equal(cli.connections(), 0);
    assert.deepEqual(cli.prompts, []);
    assert.ok(!cli.output.join('\n').includes(fixturePassword));
  }
});

test('CLI requires explicit write confirmation and matching passwords before connecting', async () => {
  const cancelled = harness();
  cancelled.promptResults[3] = 'no';
  assert.equal(await cancelled.run(), 130);
  assert.equal(cancelled.connections(), 0);
  assert.deepEqual(cancelled.prompts.slice(1, 3).map(([, options]) => options), [{ secret: true }, { secret: true }]);
  const mismatch = harness();
  mismatch.promptResults[2] += '!';
  assert.equal(await mismatch.run(), 2);
  assert.equal(mismatch.connections(), 0);
  assert.ok(mismatch.output.some((line) => line.includes('do not match')));
  const deactivate = harness({ args: ['deactivate'] });
  deactivate.promptResults.splice(1, 3, 'no');
  assert.equal(await deactivate.run(), 130);
  assert.equal(deactivate.prompts.length, 2);
  assert.equal(deactivate.connections(), 0);
});

test('CLI reports sanitized database failures and closes a connection with the wrong identity', async () => {
  const unreachable = harness();
  assert.equal(await unreachable.run(), 1);
  assert.equal(unreachable.connections(), 1);
  assert.ok(unreachable.output.includes('Database target 127.0.0.1:6543/fixture_db'));
  assert.ok(!unreachable.output.join('\n').includes('fixture-secret'));
  assert.ok(!unreachable.output.join('\n').includes(fixturePassword));

  let closed = 0;
  const wrongIdentity = harness({ connect: async () => ({
    prisma: { $queryRaw: async () => [{ database: 'different_database' }] },
    close: async () => { closed += 1; },
  }) });
  assert.equal(await wrongIdentity.run(), 1);
  assert.equal(closed, 1);
  assert.ok(!wrongIdentity.output.join('\n').includes('different_database'));
});

test('terminal adapter suppresses password echo and restores raw mode on submit, Ctrl+C and input error', async () => {
  const input = new PassThrough();
  input.isRaw = false;
  input.setRawMode = (mode) => { input.isRaw = mode; };
  const captured = [];
  const output = new Writable({ write(chunk, _encoding, done) { captured.push(chunk.toString()); done(); } });
  const ask = terminalQuestion(input, output);
  const first = ask('Password: ', { secret: true });
  assert.equal(input.isRaw, true);
  input.write(fixturePassword + '\r');
  assert.ok(await first === fixturePassword);
  assert.equal(input.isRaw, false);
  assert.ok(!captured.join('').includes(fixturePassword));

  const cancelled = runAdminCli({
    args: ['create'], url: target, interactive: true, ask, write: () => {}, writeError: () => {},
    connect: () => assert.fail('Cancelled terminal input cannot open a database connection.'),
  });
  input.write('\u0003');
  assert.equal(await cancelled, 130);
  assert.equal(input.isRaw, false);

  const failed = ask('Password: ', { secret: true });
  input.emit('error', new Error('test input error'));
  await assert.rejects(failed, /test input error/);
  assert.equal(input.isRaw, false);
  input.destroy();
  output.end();
});

test('the executable refuses piped passwords with a usage exit code', () => {
  const child = spawnSync(process.execPath, [script, 'create'], {
    env: { ...process.env, SMART_BOOKSHELF_ADMIN_DATABASE_URL: target },
    input: fixturePassword + '\n', encoding: 'utf8', timeout: 5000,
  });
  assert.ifError(child.error);
  assert.equal(child.status, 2);
  assert.match(child.stderr, /interactive terminal/);
  assert.ok(!(child.stdout + child.stderr).includes(fixturePassword));
});
