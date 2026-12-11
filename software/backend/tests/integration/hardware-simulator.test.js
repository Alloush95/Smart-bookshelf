import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { afterEach, test } from 'node:test';
import {
  connectClient, countApplicationRows, snapshotApplicationRows, testDatabase, testUrlString, verifyTestDatabase,
} from './test-database.js';

const script = new URL('../../scripts/hardware-simulator.js', import.meta.url);
const empty = async (client) => assert.ok(Object.values(await countApplicationRows(client)).every((count) => count === 0));

function launch(t, overrides = {}, loseFirstReceipt = false) {
  const args = loseFirstReceipt ? ['--input-type=module', '--eval', `
    const fetchHttp = globalThis.fetch;
    let firstBody;
    globalThis.fetch = async (url, options) => {
      if (firstBody === undefined) {
        firstBody = options.body;
        const response = await fetchHttp(url, options);
        if (response.status !== 201) throw new Error('Expected to discard a successful receipt.');
        await response.body.cancel();
        throw new Error('Fixture lost acknowledgement');
      }
      if (firstBody !== null) {
        if (firstBody !== options.body) throw new Error('Retry changed the wire payload.');
        firstBody = null;
      }
      return fetchHttp(url, options);
    };
    await import(${JSON.stringify(script.href)});
  `] : [fileURLToPath(script)];
  const child = spawn(process.execPath, args, { env: {
    ...process.env, SMART_BOOKSHELF_SIMULATOR: '1', SMART_BOOKSHELF_SIM_DATABASE_URL: testUrlString,
    SMART_BOOKSHELF_SIM_PORT: '0', SMART_BOOKSHELF_WEIGHT_CAPACITY_GRAMS: '20000',
    SMART_BOOKSHELF_WEIGHT_NOISE_GRAMS: '5', SMART_BOOKSHELF_WEIGHT_MATCH_GRAMS: '5', ...overrides,
  } });
  const exited = once(child, 'close');
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  let errors = '';
  child.stderr.setEncoding('utf8').on('data', (data) => { errors += data; });
  t.after(async () => {
    const deadline = setTimeout(() => child.kill(), 3000);
    child.stdin.end();
    try { await exited; } finally { clearTimeout(deadline); }
  });
  return {
    send(line) { child.stdin.write(line + '\n'); },
    async read(prefix) {
      for (let item = await lines.next(); !item.done; item = await lines.next()) {
        if (item.value.startsWith(prefix)) return item.value.slice(prefix.length);
      }
      assert.fail(`Simulator stopped before emitting ${prefix}. ${errors}`);
    },
    async exit() { const [code] = await exited; return { code, errors }; },
  };
}

const json = async (cli, label) => JSON.parse(await cli.read(label + ' '));

async function started(t, options, loseFirstReceipt) {
  const guard = await verifyTestDatabase();
  await guard.end();
  const cli = launch(t, options, loseFirstReceipt);
  const fixture = await json(cli, 'Simulator');
  const initial = await json(cli, 'State');
  return { cli, fixture, initial };
}

async function change(cli, command) {
  cli.send(command);
  const receipt = await json(cli, 'HTTP');
  const queue = await json(cli, 'Queue');
  const state = await json(cli, 'State');
  return { receipt, queue, state };
}

async function quit(cli) {
  cli.send('quit');
  await cli.read('Simulation fixtures removed.');
  assert.equal((await cli.exit()).code, 0);
}

test('simulator process resumes a queued return after HTTP candidate selection commits',
  { timeout: 25_000 }, async (t) => {
    const { cli, fixture } = await started(t, { SMART_BOOKSHELF_WEIGHT_MATCH_GRAMS: '100' });
    const removed = await change(cli, 'remove B');
    const ambiguous = removed.queue.processed[0];
    assert.equal(ambiguous.resolutionStatus, 'awaiting_candidate_selection');
    const queued = await change(cli, 'return B');
    assert.equal(queued.queue.stops[0].reason, 'WEIGHT_EVENT_UNRESOLVED');
    const expectedCopy = fixture.copies.find(({ label }) => label === 'B').copyId;
    const response = await fetch(`${fixture.origin}/api/v1/weight-events/${ambiguous.weightEventId}/select-copies`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ copyIds: [expectedCopy] }),
    });
    assert.equal(response.status, 201);
    const chosen = await response.json();
    assert.equal(chosen.borrowings[0].lifecycleStatus, 'awaiting_borrower_name');
    const client = await connectClient(testUrlString);
    try {
      await client.query(`
        CREATE FUNCTION fail_selection_queue_baseline() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
          IF OLD.baseline_weight_g = 950 AND NEW.baseline_weight_g = 1400
          THEN RAISE EXCEPTION 'fixture queue failure'; END IF;
          RETURN NEW;
        END; $$;
        CREATE TRIGGER fail_selection_queue_baseline BEFORE UPDATE ON sections
        FOR EACH ROW EXECUTE FUNCTION fail_selection_queue_baseline();
      `);
      const committed = await snapshotApplicationRows(client);
      cli.send('process');
      assert.equal((await json(cli, 'Queue')).stops[0].reason, 'PROCESSING_FAILED');
      assert.equal((await json(cli, 'State')).verifiedBaselineGrams, '950');
      assert.deepEqual(await snapshotApplicationRows(client), committed);
    } finally {
      try {
        await client.query('DROP TRIGGER IF EXISTS fail_selection_queue_baseline ON sections; DROP FUNCTION IF EXISTS fail_selection_queue_baseline();');
      } finally { await client.end(); }
    }
    cli.send('process');
    const result = await json(cli, 'Queue');
    assert.deepEqual(result.processed.map(({ readingId, direction, copyIds }) => [readingId, direction, copyIds]),
      [[queued.receipt.readingId, 'return', [expectedCopy]]]);
    const state = await json(cli, 'State');
    assert.equal(state.verifiedBaselineGrams, '1400');
    const detail = await fetch(`${fixture.origin}/api/v1/borrowings/${chosen.borrowings[0].borrowingId}`);
    assert.equal(detail.status, 200);
    assert.equal((await detail.json()).lifecycleStatus, 'returned_unconfirmed');
    await quit(cli);
  });

afterEach(async () => {
  const guard = await verifyTestDatabase();
  try { await empty(guard); } finally { await guard.end(); }
});

test('refuses missing opt-in, missing dedicated URL and the occupied disposable lock', { timeout: 20_000 }, async (t) => {
  const guard = await verifyTestDatabase();
  try {
    for (const overrides of [
      { SMART_BOOKSHELF_SIMULATOR: '0' },
      { SMART_BOOKSHELF_SIM_DATABASE_URL: '', DATABASE_URL: testUrlString },
      {},
    ]) {
      assert.equal((await launch(t, overrides).exit()).code, 1);
    }
    await empty(guard);
  } finally { await guard.end(); }
});

test('refuses a correctly named database without the server marker and preserves unrelated data',
  { timeout: 20_000 }, async (t) => {
    const guard = await verifyTestDatabase();
    const client = await connectClient(testUrlString);
    await guard.end();
    try {
      await client.query(`ALTER DATABASE "${testDatabase}" SET smart_bookshelf.disposable_seed_test = 'off'`);
      const refused = await launch(t, {
        PGOPTIONS: '-c smart_bookshelf.disposable_seed_test=on',
      }).exit();
      assert.equal(refused.code, 1);
      assert.match(refused.errors, /refused the database/);
      await empty(client);
      await client.query(`ALTER DATABASE "${testDatabase}" RESET smart_bookshelf.disposable_seed_test`);
      await client.query("INSERT INTO books (book_id, title, author) VALUES (gen_random_uuid(), 'Unrelated', 'Fixture')");
      const before = await snapshotApplicationRows(client);
      assert.equal((await launch(t).exit()).code, 1);
      assert.deepEqual(await snapshotApplicationRows(client), before);
    } finally {
      try {
        await client.query("DELETE FROM books WHERE title = 'Unrelated' AND author = 'Fixture'");
        await client.query(`ALTER DATABASE "${testDatabase}" RESET smart_bookshelf.disposable_seed_test`);
      } finally { await client.end(); }
    }
  });

test('interactive lifecycle uses authenticated HTTP, retries an identical lost receipt and cleans its fixture',
  { timeout: 30_000 }, async (t) => {
    const { cli, fixture, initial } = await started(t, {}, true);
    assert.match(fixture.origin, /^http:\/\/127\.0\.0\.1:\d+$/);
    assert.equal(initial.verifiedBaselineGrams, '1400');
    assert.deepEqual(initial.physicalPresent, ['A', 'B', 'C']);
    const client = await connectClient(testUrlString);
    try {
      const { rows } = await client.query('SELECT section_id FROM sections ORDER BY position');
      assert.deepEqual(rows.map(({ section_id }) => section_id), [fixture.sectionId, fixture.spareId]);
      assert.deepEqual((await client.query('SELECT section_id FROM devices')).rows, [{ section_id: fixture.sectionId }]);
      const catalog = await fetch(fixture.origin + '/api/v1/books', { headers: { Origin: 'http://localhost:5173' } });
      assert.equal(catalog.status, 200);
      assert.equal(catalog.headers.get('access-control-allow-origin'), 'http://localhost:5173');
      assert.equal((await catalog.json()).items.length, 3);
      const unauthenticated = await fetch(fixture.origin + fixture.path, { method: 'POST' });
      assert.equal(unauthenticated.status, 401);
      await unauthenticated.json();

      cli.send('remove A');
      await cli.read('Delivery uncertain.');
      cli.send('return A');
      await cli.read('Resolve the pending reading');
      cli.send('status');
      const pending = await json(cli, 'State');
      assert.deepEqual(pending.physicalPresent, initial.physicalPresent);
      assert.equal(pending.pendingSequence, 41);
      assert.equal(pending.observedWeightGrams, '1050');
      const removed = await change(cli, 'retry');
      assert.equal(removed.receipt.status, 200);
      assert.equal(removed.receipt.sequence, 41);
      assert.equal(removed.queue.processed[0].direction, 'removal');
      assert.deepEqual(removed.state.physicalPresent, ['B', 'C']);
      const returned = await change(cli, 'return A');
      assert.equal(returned.queue.processed[0].direction, 'return');
      assert.equal(returned.state.verifiedBaselineGrams, '1400');
      const multiple = await change(cli, 'remove A B');
      assert.equal(multiple.state.verifiedBaselineGrams, '600');
      assert.deepEqual(multiple.state.copies.map(({ status }) => status),
        ['awaiting_borrower_name', 'awaiting_borrower_name', 'available']);
      assert.equal(multiple.queue.processed[0].copyIds.length, 2);
      // Controlled PostgreSQL fixture for an already-confirmed borrowing.
      await client.query('BEGIN');
      try {
        await client.query("UPDATE borrowings SET lifecycle_status = 'borrowed', borrower_name = 'Fixture', confirmed_at = removed_at WHERE copy_id = $1 AND returned_at IS NULL", [fixture.copies[0].copyId]);
        await client.query("UPDATE book_copies SET status = 'borrowed' WHERE copy_id = $1", [fixture.copies[0].copyId]);
        await client.query('COMMIT');
      } catch (error) { await client.query('ROLLBACK'); throw error; }
      const final = await change(cli, 'return A B');
      assert.equal(final.queue.processed[0].direction, 'return');
      assert.ok(final.state.copies.every(({ status }) => status === 'available'));
      assert.equal(final.state.verifiedBaselineGrams, '1400');
      const { rows: loans } = await client.query('SELECT lifecycle_status FROM borrowings ORDER BY lifecycle_status');
      assert.deepEqual(loans.map(({ lifecycle_status }) => lifecycle_status).sort(),
        ['returned', 'returned_unconfirmed', 'returned_unconfirmed']);
      assert.equal((await client.query('SELECT count(*)::int AS count FROM weight_readings WHERE sequence = 41')).rows[0].count, 1);
      assert.equal((await client.query('SELECT count(*)::int AS count FROM weight_events')).rows[0].count, 4);
      t.diagnostic(JSON.stringify({ simulatorEvidence: { replay: removed, multiple, final, loans } }));
      await quit(cli);
      await empty(client);
    } finally { await client.end(); }
  });

test('failed ingestion preserves sequence and a post-commit failure can be retried without another reading',
  { timeout: 30_000 }, async (t) => {
    const { cli, initial } = await started(t);
    const client = await connectClient(testUrlString);
    try {
      const before = await snapshotApplicationRows(client);
      cli.send('weight 20001');
      assert.deepEqual(await json(cli, 'HTTP'), { status: 400, code: 'VALIDATION_ERROR' });
      cli.send('status');
      assert.deepEqual(await json(cli, 'State'), initial);
      assert.deepEqual(await snapshotApplicationRows(client), before);
      await client.query(`
        CREATE FUNCTION fail_simulator_baseline() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
          IF NEW.baseline_weight_g = 1050 THEN RAISE EXCEPTION 'fixture failure'; END IF;
          RETURN NEW;
        END; $$;
        CREATE TRIGGER fail_simulator_baseline BEFORE UPDATE ON sections
        FOR EACH ROW EXECUTE FUNCTION fail_simulator_baseline();
      `);
      try {
        const failed = await change(cli, 'remove A');
        assert.equal(failed.receipt.status, 201);
        assert.equal(failed.receipt.sequence, 41);
        assert.equal(failed.queue.stops[0].reason, 'PROCESSING_FAILED');
        assert.equal(failed.state.verifiedBaselineGrams, '1400');
        assert.equal(failed.state.copies[0].status, 'available');
        const row = await client.query('SELECT processing_status FROM weight_readings WHERE reading_id = $1',
          [failed.receipt.readingId]);
        assert.deepEqual(row.rows, [{ processing_status: 'queued' }]);
        t.diagnostic(JSON.stringify({ simulatorEvidence: { failed } }));
      } finally {
        await client.query('DROP TRIGGER fail_simulator_baseline ON sections; DROP FUNCTION fail_simulator_baseline();');
      }
      cli.send('process');
      assert.equal((await json(cli, 'Queue')).processed[0].direction, 'removal');
      const recovered = await json(cli, 'State');
      assert.equal(recovered.verifiedBaselineGrams, '1050');
      const unchanged = await change(cli, 'weight 1048');
      assert.equal(unchanged.receipt.sequence, 42);
      assert.equal(unchanged.queue.processed[0].outcome, 'no_change');
      assert.equal(unchanged.state.verifiedBaselineGrams, '1050');
      await quit(cli);
    } finally { await client.end(); }
  });

for (const [command, options, resolutionStatus] of [
  ['remove B', { SMART_BOOKSHELF_WEIGHT_MATCH_GRAMS: '100' }, 'awaiting_candidate_selection'],
  ['weight 1369', {}, 'unmatched'],
]) {
  test(`an interactive ${resolutionStatus} event holds subsequent readings`, { timeout: 20_000 }, async (t) => {
    const { cli } = await started(t, options);
    const review = await change(cli, command);
    assert.equal(review.queue.processed[0].resolutionStatus, resolutionStatus);
    assert.ok(review.state.copies.every(({ status }) => status === 'available'));
    if (resolutionStatus === 'awaiting_candidate_selection') assert.deepEqual(review.state.physicalPresent, ['A', 'C']);
    const held = await change(cli, 'weight 950');
    assert.equal(held.receipt.processingStatus, 'queued');
    assert.deepEqual(held.queue.processed, []);
    assert.equal(held.queue.stops[0].reason, 'WEIGHT_EVENT_UNRESOLVED');
    assert.equal(held.state.verifiedBaselineGrams, '1400');
    await quit(cli);
  });
}
