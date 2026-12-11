import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { after, before, test } from 'node:test';
import { promisify } from 'node:util';
import { app } from '../../src/app.js';
import { lockDisposableDatabase } from './disposable-database.js';

const runNode = promisify(execFile);
let server;
let origin;

before(async () => {
  server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  origin = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  if (server?.listening) await new Promise((resolve) => server.close(resolve));
});

test('an oversized JSON request returns a redacted 413', async () => {
  const response = await fetch(origin + '/api/v1/copies', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ secret: 'private value'.repeat(10_000) }),
  });
  assert.equal(response.status, 413);
  const { error } = await response.json();
  assert.match(error.requestId, /^[\da-f-]{36}$/);
  assert.deepEqual(error, {
    code: 'PAYLOAD_TOO_LARGE', message: 'JSON body is too large.', requestId: error.requestId,
  });
});

test('unsupported v1 routes and methods return JSON 404 while health stays available', async () => {
  for (const [path, method] of [['/api/v1/unknown', 'GET'], ['/api/v1/books', 'DELETE']]) {
    const response = await fetch(origin + path, { method });
    assert.equal(response.status, 404);
    const { error } = await response.json();
    assert.match(error.requestId, /^[\da-f-]{36}$/);
    assert.deepEqual(error, {
      code: 'ROUTE_NOT_FOUND', message: 'API route not found.', requestId: error.requestId,
    });
  }
  const health = await fetch(origin + '/api/health');
  assert.equal(health.status, 200);
  assert.deepEqual(await health.json(), { status: 'ok', message: 'Backend is running' });
});

test('write-based host suites reject development and marker override URLs before connecting', async () => {
  const prefix = 'postgresql://bookshelf_test:disposable@127.0.0.1';
  for (const suite of ['inventory', 'database']) {
    for (const [target, error] of [
      [`${prefix}:5432/smart_bookshelf`, /disposable server on a separate port/],
      [`${prefix}:65432/smart_bookshelf`, /smart_bookshelf_test/],
      [`${prefix}:65432/smart_bookshelf_test?options=marker`, /must not override/],
    ]) {
      await assert.rejects(runNode(process.execPath, [`tests/integration/${suite}.test.js`], {
        cwd: new URL('../../', import.meta.url),
        env: {
          ...process.env, NODE_ENV: 'test', SMART_BOOKSHELF_DB_TEST: '1',
          SMART_BOOKSHELF_TEST_DATABASE_URL: target,
        },
        timeout: 5000,
      }), (failure) => failure.code === 1 && error.test(failure.stderr));
    }
  }
});

test('shutdown finishes an in-flight HTTP request and closes an active SSE stream and listener', async () => {
  const appUrl = new URL('../../src/app.js', import.meta.url).href;
  const serverUrl = new URL('../../src/server.js', import.meta.url).href;
  const { stdout, stderr } = await runNode(process.execPath, ['--input-type=module', '-e', `
    import assert from 'node:assert/strict';
    import { once } from 'node:events';
    const { app } = await import(${JSON.stringify(appUrl)});
    let listener;
    const listen = app.listen.bind(app);
    app.listen = (_, callback) => (listener = listen(0, '127.0.0.1', callback));
    app.get('/shutdown-fixture', (_, response) => {
      process.emit('SIGTERM');
      assert.equal(listener.listening, false);
      setTimeout(() => response.end('finished'), 50);
    });
    await import(${JSON.stringify(serverUrl)});
    if (!listener.listening) await once(listener, 'listening');
    const origin = 'http://127.0.0.1:' + listener.address().port;
    const events = await fetch(origin + '/api/v1/events', { signal: AbortSignal.timeout(2000) });
    assert.equal(events.status, 200);
    assert.equal(events.headers.get('content-type'), 'text/event-stream; charset=utf-8');
    const response = await fetch(origin + '/shutdown-fixture');
    assert.equal(await response.text(), 'finished');
    assert.equal(await events.text(), ': connected\\n\\nretry: 3000\\n\\n');
    console.log('request drained');
  `], { env: { ...process.env, DATABASE_URL: '' }, timeout: 5000 });
  assert.match(stdout, /request drained/);
  assert.equal(stderr, '');
});

test('an unmarked server is rejected after the read-only identity check', async () => {
  let queries = 0;
  const client = {
    async query(statement) {
      assert.match(statement, /SELECT current_database\(\)/);
      queries += 1;
      return { rows: [{ database: 'smart_bookshelf_test', username: 'bookshelf_test', version: 170000, disposable: null }] };
    },
  };
  await assert.rejects(lockDisposableDatabase(client, 'smart_bookshelf_test', 'bookshelf_test'), /disposable integration-test instance/);
  assert.equal(queries, 1);
});
