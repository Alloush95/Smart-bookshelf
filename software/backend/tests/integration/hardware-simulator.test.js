import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { afterEach, test } from 'node:test';
import {
  connectClient, countApplicationRows, snapshotApplicationRows, testDatabase, testUrlString, verifyTestDatabase,
} from './test-database.js';
import {
  assertEventHandshake, openEventStream, readConfirmedFrame, readPendingEvent, readResolutionRequiredFrame, readReturnedFrame,
} from './event-stream.js';

const script = new URL('../../scripts/hardware-simulator.js', import.meta.url);
const empty = async (client) => assert.ok(Object.values(await countApplicationRows(client)).every((count) => count === 0));
const localhostVite = 'http://localhost:5173';
const loopbackVite = 'http://127.0.0.1:5173';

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

async function api(fixture, path, status = 200, options) {
  const response = await fetch(`${fixture.origin}/api/v1${path}`, options);
  const body = await response.json();
  assert.equal(response.status, status, JSON.stringify(body));
  return { body, headers: response.headers };
}

async function frontendPost(fixture, path, payload, status, origin = localhostVite) {
  const response = await api(fixture, path, status, {
    method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
  });
  assert.equal(response.headers.get('access-control-allow-origin'), origin);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  return response.body;
}

async function preflight(fixture, path, { origin = localhostVite, method = 'POST', headers = 'content-type', status = 204 } = {}) {
  const response = await fetch(`${fixture.origin}/api/v1${path}`, {
    method: 'OPTIONS',
    headers: { Origin: origin, 'Access-Control-Request-Method': method, 'Access-Control-Request-Headers': headers },
  });
  assert.equal(response.status, status);
  assert.equal(await response.text(), '');
  assert.equal(response.headers.get('access-control-allow-origin'), status === 204 ? origin : null);
  assert.equal(response.headers.get('access-control-allow-methods'), status === 204 ? 'POST' : null);
  assert.equal(response.headers.get('access-control-allow-headers'), status === 204 ? 'Content-Type' : null);
  assert.deepEqual(response.headers.get('vary').toLowerCase().split(/,\s*/), [
    'origin', 'access-control-request-method', 'access-control-request-headers',
  ]);
}

async function borrowingRows(client) {
  const { rows } = await client.query(`
    SELECT loan.borrowing_id, loan.copy_id, loan.removal_event_id, loan.return_event_id, loan.lifecycle_status,
      loan.removed_at, loan.confirmed_at, loan.returned_at, loan.borrower_name, copy.status, copy.section_id
    FROM borrowings AS loan JOIN book_copies AS copy ON copy.copy_id = loan.copy_id
    ORDER BY loan.removed_at, loan.copy_id
  `);
  return rows;
}

function assertReadMatchesLoan(body, loan) {
  assert.deepEqual([
    body.borrowingId, body.copyId, body.weightEventId, body.lifecycleStatus, body.borrowerName,
    body.removedAt, body.confirmedAt, body.returnedAt,
  ], [
    loan.borrowing_id, loan.copy_id, loan.removal_event_id, loan.lifecycle_status, loan.borrower_name,
    loan.removed_at.toISOString(), loan.confirmed_at?.toISOString() ?? null, loan.returned_at?.toISOString() ?? null,
  ]);
}

async function assertNoConcurrentOpenLoans(client) {
  const { rows } = await client.query(`
    SELECT copy_id FROM borrowings WHERE returned_at IS NULL
      AND lifecycle_status IN ('awaiting_borrower_name', 'borrowed')
    GROUP BY copy_id HAVING count(*) > 1
  `);
  assert.deepEqual(rows, []);
}

async function observe(t, fixture, origin = loopbackVite) {
  const stream = await openEventStream(fixture.origin, { Origin: origin });
  t.after(() => stream.close());
  await assertEventHandshake(stream);
  return stream;
}

async function assertInventory(fixture, copyId, status) {
  const { body: copy } = await api(fixture, `/copies/${copyId}`);
  assert.equal(copy.status, status);
  const { body: catalog } = await api(fixture, '/books');
  const book = catalog.items.find(({ bookId }) => bookId === copy.bookId);
  assert.deepEqual(book.availability, { activeCopies: 1, availableCopies: status === 'available' ? 1 : 0 });
  assert.equal(book.copies.find((item) => item.copyId === copyId).status, status);
  const { body: section } = await api(fixture, `/sections/${fixture.sectionId}`);
  assert.equal(section.copies.find((item) => item.copyId === copyId).status, status);
  const { body: bookcase } = await api(fixture, `/bookcases/${section.bookcase.bookcaseId}`);
  const nested = bookcase.shelves.flatMap(({ sections }) => sections).find(({ sectionId }) => sectionId === fixture.sectionId);
  assert.equal(nested.copies.find((item) => item.copyId === copyId).status, status);
  return { copyStatus: copy.status, availability: book.availability, sectionStatus: status, bookcaseStatus: status };
}

test('simulator delivers SSE to both Vite origins and quits with live streams before cleaning its database',
  { timeout: 20_000 }, async (t) => {
    const { cli, fixture } = await started(t);
    const before = await Promise.all([localhostVite, loopbackVite].map(async (origin) => {
      const stream = await openEventStream(fixture.origin, { Origin: origin });
      t.after(() => stream.close());
      await assertEventHandshake(stream);
      assert.equal(stream.headers.get('access-control-allow-origin'), origin);
      assert.equal(stream.headers.get('access-control-allow-credentials'), null);
      return stream;
    }));
    const denied = await fetch(fixture.origin + '/api/v1/events', { headers: { Origin: 'https://other.example' } });
    assert.equal(denied.status, 403);
    assert.equal(denied.headers.get('access-control-allow-origin'), null);
    await denied.json();
    const device = await fetch(fixture.origin + fixture.path, { method: 'POST' });
    assert.equal(device.status, 401);
    await device.json();

    const removed = await change(cli, 'remove A');
    const [first, second] = await Promise.all(before.map(readPendingEvent));
    assert.deepEqual(first, second);
    assert.equal(first.weightEventId, removed.queue.processed[0].weightEventId);
    const { body: { items: [loan] } } = await api(fixture, '/borrowings/pending');
    assert.equal(loan.borrowingId, first.borrowingId);
    await preflight(fixture, `/borrowings/${loan.borrowingId}/confirm`);
    const endings = Promise.all(before.map((stream) => stream.read()));
    await quit(cli);
    assert.deepEqual(await endings, [null, null]);
    // The existing afterEach guard verifies all fixture tables are empty.
  });

test('two continuous simulator streams observe the committed removal, confirmation and return of the same loan',
  { timeout: 25_000 }, async (t) => {
    const { cli, fixture, initial } = await started(t);
    const { copyId } = fixture.copies.find(({ label }) => label === 'A');
    const subscribers = await Promise.all([observe(t, fixture, localhostVite), observe(t, fixture)]);
    const client = await connectClient(testUrlString);
    try {
      assert.equal(initial.verifiedBaselineGrams, '1400');
      assert.deepEqual(await borrowingRows(client), []);
      await assertInventory(fixture, copyId, 'available');
      assert.deepEqual((await api(fixture, '/borrowings/pending')).body.items, []);
      assert.deepEqual((await api(fixture, '/borrowings/history')).body.items, []);
      const removing = change(cli, 'remove A');
      const observedPending = await Promise.all(subscribers.map(readPendingEvent));
      const before = await borrowingRows(client);
      assert.equal(before.length, 1);
      const expectedPending = { borrowingId: before[0].borrowing_id, copyId, weightEventId: before[0].removal_event_id };
      assert.deepEqual(observedPending, [expectedPending, expectedPending]);
      const removedInventory = await assertInventory(fixture, copyId, 'awaiting_borrower_name');
      const removal = await removing;
      assert.equal(removal.receipt.status, 201);
      assert.equal(removal.receipt.processingStatus, 'queued');
      assert.equal(removal.state.verifiedBaselineGrams, '1050');
      assert.equal(before[0].copy_id, copyId);
      assert.equal(before[0].status, 'awaiting_borrower_name');
      const pending = (await api(fixture, '/borrowings/pending')).body;
      assert.deepEqual(await api(fixture, '/borrowings/pending').then(({ body }) => body), pending);
      assert.deepEqual(pending.items.map(({ borrowingId, weightEventId }) => [borrowingId, weightEventId]),
        [[before[0].borrowing_id, removal.queue.processed[0].weightEventId]]);
      const path = `/borrowings/${before[0].borrowing_id}`;
      const { body: removedDetail } = await api(fixture, path);
      assertReadMatchesLoan(removedDetail, before[0]);
      assert.deepEqual((await api(fixture, '/borrowings/history')).body.items, [removedDetail]);

      const snapshot = await snapshotApplicationRows(client);
      for (const origin of [localhostVite, loopbackVite]) await preflight(fixture, path + '/confirm', { origin });
      for (const options of [
        { origin: 'https://example.test' }, { origin: 'http://localhost:5174' }, { method: 'DELETE' },
        { headers: 'content-type, authorization' }, { headers: 'x-test' },
      ]) await preflight(fixture, path + '/confirm', { ...options, status: 403 });
      await preflight(fixture, fixture.path.replace('/api/v1', ''), { status: 403 });
      assert.deepEqual(await snapshotApplicationRows(client), snapshot);

      const payload = { borrowerName: 'Alex Fixture' };
      const confirming = frontendPost(fixture, path + '/confirm', payload, 200, loopbackVite);
      const [confirmedFrame] = await Promise.all(subscribers.map((stream) => readConfirmedFrame(stream, expectedPending)));
      const confirmedInventory = await assertInventory(fixture, copyId, 'borrowed');
      const confirmed = await confirming;
      const committed = await snapshotApplicationRows(client);
      assert.deepEqual(await frontendPost(fixture, path + '/confirm', payload, 200), confirmed);
      assert.equal((await frontendPost(fixture, path + '/confirm', { borrowerName: 'Different name' }, 409)).error.code,
        'BORROWER_NAME_CONFLICT');
      assert.deepEqual(await snapshotApplicationRows(client), committed);
      const confirmedRows = await borrowingRows(client);
      assert.equal(confirmedRows.length, 1);
      assert.equal(confirmedRows[0].status, 'borrowed');
      const detail = (await api(fixture, path)).body;
      assertReadMatchesLoan(detail, confirmedRows[0]);
      assert.deepEqual((await api(fixture, '/borrowings/history')).body.items, [detail]);
      assert.equal(detail.confirmedAt, confirmed.confirmedAt);
      assert.deepEqual((await api(fixture, '/borrowings/pending')).body.items, []);
      assert.equal((await api(fixture, `/copies/${copyId}`)).body.status, 'borrowed');
      await assertNoConcurrentOpenLoans(client);

      const returning = change(cli, 'return A');
      const [returnedFrame] = await Promise.all(subscribers.map((stream) =>
        readReturnedFrame(stream, expectedPending, fixture.sectionId)));
      const returnedInventory = await assertInventory(fixture, copyId, 'available');
      const returned = await returning;
      assert.equal(returned.receipt.status, 201);
      assert.equal(returned.state.verifiedBaselineGrams, '1400');
      const [after] = await borrowingRows(client);
      assert.deepEqual(await borrowingRows(client), [{
        ...confirmedRows[0], lifecycle_status: 'returned', status: 'available',
        returned_at: after.returned_at, return_event_id: returned.queue.processed[0].weightEventId,
      }]);
      const ledger = (await api(fixture, '/borrowings/history')).body;
      assert.equal(ledger.items.length, 1);
      assertReadMatchesLoan(ledger.items[0], after);
      assert.deepEqual((await api(fixture, path)).body, ledger.items[0]);
      assert.deepEqual((await api(fixture, '/borrowings/pending')).body.items, []);
      assert.equal((await api(fixture, `/copies/${copyId}`)).body.status, 'available');
      assert.equal(after.section_id, fixture.sectionId);
      const { rows: [section] } = await client.query(
        'SELECT baseline_weight_g, baseline_reading_id, current_weight_g FROM sections WHERE section_id = $1',
        [fixture.sectionId],
      );
      assert.equal(Number(section.baseline_weight_g), 1400);
      assert.equal(Number(section.current_weight_g), 1400);
      assert.equal(section.baseline_reading_id, returned.receipt.readingId);
      assert.equal((await client.query('SELECT count(*)::int AS count FROM weight_events')).rows[0].count, 2);
      assert.equal((await client.query('SELECT count(*)::int AS count FROM weight_event_copies')).rows[0].count, 2);
      t.diagnostic(JSON.stringify({ phase5Evidence: {
        remove: removal.receipt, pending: pending.items[0], confirm: confirmed, detail,
        return: returned.receipt, history: ledger.items[0], before: before[0], after, baseline: section,
      } }));
      t.diagnostic(JSON.stringify({ lifecycleSseEvidence: {
        frames: [`event: borrowing.pending\ndata: ${JSON.stringify(observedPending[0])}`, confirmedFrame, returnedFrame],
        rest: [[removedDetail.lifecycleStatus, removedInventory], [detail.lifecycleStatus, confirmedInventory],
          [ledger.items[0].lifecycleStatus, returnedInventory]],
      } }));
      await quit(cli);
    } finally { await client.end(); }
  });

test('simulator process resumes a queued return after HTTP candidate selection commits',
  { timeout: 25_000 }, async (t) => {
    const { cli, fixture } = await started(t, { SMART_BOOKSHELF_WEIGHT_MATCH_GRAMS: '100' });
    const stream = await observe(t, fixture);
    const removed = await change(cli, 'remove B');
    const ambiguous = removed.queue.processed[0];
    assert.equal(ambiguous.resolutionStatus, 'awaiting_candidate_selection');
    await readResolutionRequiredFrame(stream, { ...ambiguous, sectionId: fixture.sectionId, direction: 'removal' });
    const queued = await change(cli, 'return B');
    assert.equal(queued.queue.stops[0].reason, 'WEIGHT_EVENT_UNRESOLVED');
    const expectedCopy = fixture.copies.find(({ label }) => label === 'B').copyId;
    const client = await connectClient(testUrlString);
    let chosen;
    try {
      const { items } = (await api(fixture, '/borrowings/pending')).body;
      assert.equal(items.length, 1);
      assert.equal(items[0].weightEventId, ambiguous.weightEventId);
      assert.equal(items[0].resolutionStatus, 'awaiting_candidate_selection');
      const expectedOptions = fixture.copies.filter(({ label }) => label === 'A' || label === 'B')
        .map(({ copyId }) => copyId).sort();
      assert.deepEqual(items[0].candidateCombinations.map((combination) => {
        assert.equal(combination.length, 1);
        return combination[0].copyId;
      }).sort(), expectedOptions);
      const selectionPath = `/weight-events/${ambiguous.weightEventId}/select-copies`;
      const before = await snapshotApplicationRows(client);
      await preflight(fixture, selectionPath, { origin: loopbackVite });
      await preflight(fixture, selectionPath, { origin: 'https://example.test', status: 403 });
      await preflight(fixture, selectionPath, { headers: 'content-type, x-custom', status: 403 });
      await preflight(fixture, selectionPath, { method: 'PUT', status: 403 });
      assert.equal((await frontendPost(fixture, selectionPath, { copyIds: expectedOptions }, 409)).error.code,
        'SELECTION_NOT_OFFERED');
      assert.deepEqual(await snapshotApplicationRows(client), before);
      chosen = await frontendPost(fixture, selectionPath, { copyIds: [expectedCopy] }, 201, loopbackVite);
      assert.deepEqual(chosen.copyIds, [expectedCopy]);
      assert.equal(chosen.borrowings.length, 1);
      assert.equal(chosen.borrowings[0].lifecycleStatus, 'awaiting_borrower_name');
      assert.deepEqual(await readPendingEvent(stream), {
        borrowingId: chosen.borrowings[0].borrowingId, copyId: expectedCopy, weightEventId: ambiguous.weightEventId,
      });
      const { rows } = await client.query(
        'SELECT candidate_combinations, resolution_status FROM weight_events WHERE weight_event_id = $1',
        [ambiguous.weightEventId],
      );
      assert.deepEqual(rows[0], { candidate_combinations: items[0].candidateCombinations, resolution_status: 'resolved' });
      const { rows: [weights] } = await client.query(`
        SELECT section.baseline_weight_g, section.current_weight_g, section.last_read_at,
          pending.measured_at AS pending_measured_at, pending.processing_status
        FROM sections AS section JOIN weight_readings AS pending ON pending.section_id = section.section_id
        WHERE section.section_id = $1 AND pending.reading_id = $2
      `, [fixture.sectionId, queued.receipt.readingId]);
      assert.equal(Number(weights.baseline_weight_g), 950);
      assert.equal(Number(weights.current_weight_g), 1400);
      assert.equal(weights.last_read_at.toISOString(), weights.pending_measured_at.toISOString());
      assert.equal(weights.processing_status, 'queued');
      assert.equal((await api(fixture, '/borrowings/pending')).body.items[0].borrowingId, chosen.borrowings[0].borrowingId);
      assert.ok((await api(fixture, '/borrowings/pending')).body.items.every(({ type }) => type === 'borrowing'));
      await assertNoConcurrentOpenLoans(client);
      const selectionSnapshot = await snapshotApplicationRows(client);
      assert.deepEqual(await frontendPost(fixture, selectionPath, { copyIds: [expectedCopy] }, 200), chosen);
      assert.equal((await frontendPost(fixture, selectionPath,
        { copyIds: [expectedOptions.find((copyId) => copyId !== expectedCopy)] }, 409)).error.code, 'SELECTION_CONFLICT');
      assert.equal((await frontendPost(fixture, `/borrowings/${chosen.borrowings[0].borrowingId}/confirm`,
        { borrowerName: 'Alex Fixture' }, 409)).error.code, 'CONFIRMATION_DEFERRED');
      assert.deepEqual(await snapshotApplicationRows(client), selectionSnapshot);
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
    await readReturnedFrame(stream, chosen.borrowings[0], fixture.sectionId);
    const detail = await fetch(`${fixture.origin}/api/v1/borrowings/${chosen.borrowings[0].borrowingId}`);
    assert.equal(detail.status, 200);
    assert.equal((await detail.json()).lifecycleStatus, 'returned_unconfirmed');
    const replay = await api(fixture, `/weight-events/${ambiguous.weightEventId}/select-copies`, 200, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ copyIds: [expectedCopy] }),
    });
    assert.equal(replay.body.borrowings[0].borrowingId, chosen.borrowings[0].borrowingId);
    assert.equal(replay.body.borrowings[0].lifecycleStatus, 'returned_unconfirmed');
    t.diagnostic(JSON.stringify({ phase5Evidence: { selection: chosen, queueFailureRecovered: result, replay: replay.body } }));
    await quit(cli);
  });

test('a selected ambiguity can be confirmed through HTTP before a later simulated return',
  { timeout: 25_000 }, async (t) => {
    const { cli, fixture } = await started(t, { SMART_BOOKSHELF_WEIGHT_MATCH_GRAMS: '100' });
    const removed = await change(cli, 'remove B');
    const { copyId } = fixture.copies.find(({ label }) => label === 'B');
    const eventId = removed.queue.processed[0].weightEventId;
    const selectionPath = `/weight-events/${eventId}/select-copies`;
    const stream = await openEventStream(fixture.origin, { Origin: loopbackVite });
    t.after(() => stream.close());
    await assertEventHandshake(stream);
    await preflight(fixture, selectionPath, { origin: loopbackVite });
    const { borrowings: [loan] } = await frontendPost(fixture, selectionPath, { copyIds: [copyId] }, 201, loopbackVite);
    assert.deepEqual(await readPendingEvent(stream), {
      borrowingId: loan.borrowingId, copyId, weightEventId: eventId,
    });
    const confirmPath = `/borrowings/${loan.borrowingId}/confirm`;
    await preflight(fixture, confirmPath, { origin: loopbackVite });
    const confirmation = await frontendPost(fixture, confirmPath, { borrowerName: 'Alex Fixture' }, 200, loopbackVite);
    await readConfirmedFrame(stream, confirmation);
    assert.equal(confirmation.lifecycleStatus, 'borrowed');
    assert.deepEqual((await api(fixture, '/borrowings/pending')).body.items, []);
    const returned = await change(cli, 'return B');
    assert.equal(returned.queue.processed[0].direction, 'return');
    await readReturnedFrame(stream, confirmation, fixture.sectionId);
    assert.equal(returned.state.verifiedBaselineGrams, '1400');
    const client = await connectClient(testUrlString);
    try {
      const { items } = (await api(fixture, '/borrowings/history')).body;
      const loans = await borrowingRows(client);
      assert.equal(loans.length, 1);
      assert.equal(items.length, 1);
      assertReadMatchesLoan(items[0], loans[0]);
      assert.equal(items[0].borrowingId, loan.borrowingId);
      assert.equal(items[0].confirmedAt, confirmation.confirmedAt);
      assert.equal(items[0].borrowerName, 'Alex Fixture');
      assert.equal(items[0].lifecycleStatus, 'returned');
      assert.equal(loans[0].section_id, fixture.sectionId);
      assert.equal(loans[0].return_event_id, returned.queue.processed[0].weightEventId);
      assert.equal(loans[0].status, 'available');
      assert.equal((await client.query('SELECT count(*)::int AS count FROM weight_event_copies')).rows[0].count, 2);
      await quit(cli);
    } finally { await client.end(); }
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
      const [unconfirmed] = (await api(fixture, '/borrowings/pending')).body.items;
      const stream = await openEventStream(fixture.origin);
      t.after(() => stream.close());
      await assertEventHandshake(stream);
      const returned = await change(cli, 'return A');
      await readReturnedFrame(stream, unconfirmed, fixture.sectionId);
      assert.equal(returned.queue.processed[0].direction, 'return');
      assert.equal(returned.state.verifiedBaselineGrams, '1400');
      assert.deepEqual((await api(fixture, '/borrowings/pending')).body.items, []);
      const unconfirmedHistory = (await api(fixture, '/borrowings/history')).body.items;
      assert.equal(unconfirmedHistory.length, 1);
      assert.equal(unconfirmedHistory[0].borrowingId, unconfirmed.borrowingId);
      assert.equal(unconfirmedHistory[0].lifecycleStatus, 'returned_unconfirmed');
      assert.equal(unconfirmedHistory[0].borrowerName, null);
      assert.equal(unconfirmedHistory[0].confirmedAt, null);
      assert.equal((await api(fixture, `/copies/${unconfirmed.copyId}`)).body.status, 'available');
      const terminalSnapshot = await snapshotApplicationRows(client);
      assert.equal((await frontendPost(fixture, `/borrowings/${unconfirmed.borrowingId}/confirm`,
        { borrowerName: 'Late Fixture' }, 409)).error.code, 'BORROWING_NOT_CONFIRMABLE');
      assert.deepEqual(await snapshotApplicationRows(client), terminalSnapshot);
      const multiple = await change(cli, 'remove A B');
      assert.equal(multiple.state.verifiedBaselineGrams, '600');
      assert.deepEqual(multiple.state.copies.map(({ status }) => status),
        ['awaiting_borrower_name', 'awaiting_borrower_name', 'available']);
      assert.equal(multiple.queue.processed[0].copyIds.length, 2);
      const simultaneous = (await api(fixture, '/borrowings/pending')).body.items;
      assert.equal(simultaneous.length, 2);
      const [a, b] = ['A', 'B'].map((label) => simultaneous.find(({ copyId }) =>
        copyId === fixture.copies.find((copy) => copy.label === label).copyId));
      assert.ok(a && b && a.borrowingId !== b.borrowingId);
      assert.equal(a.weightEventId, multiple.queue.processed[0].weightEventId);
      assert.equal(b.weightEventId, a.weightEventId);
      await assertNoConcurrentOpenLoans(client);
      const confirmed = await frontendPost(fixture, `/borrowings/${a.borrowingId}/confirm`,
        { borrowerName: 'Fixture Reader' }, 200);
      assert.equal(confirmed.lifecycleStatus, 'borrowed');
      assert.deepEqual((await api(fixture, '/borrowings/pending')).body.items, [b]);
      assert.equal((await api(fixture, `/borrowings/${b.borrowingId}`)).body.confirmedAt, null);
      const final = await change(cli, 'return A B');
      assert.equal(final.queue.processed[0].direction, 'return');
      assert.ok(final.state.copies.every(({ status }) => status === 'available'));
      assert.equal(final.state.verifiedBaselineGrams, '1400');
      const loans = await borrowingRows(client);
      assert.deepEqual(loans.map(({ lifecycle_status }) => lifecycle_status).sort(),
        ['returned', 'returned_unconfirmed', 'returned_unconfirmed']);
      const ledger = (await api(fixture, '/borrowings/history')).body.items;
      assert.equal(ledger.length, 3);
      for (const loan of loans) {
        assertReadMatchesLoan(ledger.find(({ borrowingId }) => borrowingId === loan.borrowing_id), loan);
        assert.equal(loan.section_id, fixture.sectionId);
        assert.equal(loan.status, 'available');
      }
      const paired = loans.filter(({ removal_event_id }) => removal_event_id === a.weightEventId);
      assert.deepEqual(paired.map(({ return_event_id }) => return_event_id), Array(2).fill(final.queue.processed[0].weightEventId));
      assert.equal(paired.find(({ borrowing_id }) => borrowing_id === a.borrowingId).confirmed_at.toISOString(), confirmed.confirmedAt);
      assert.equal(paired.find(({ borrowing_id }) => borrowing_id === b.borrowingId).borrower_name, null);
      assert.deepEqual((await api(fixture, '/borrowings/pending')).body.items, []);
      assert.equal((await client.query('SELECT count(*)::int AS count FROM weight_readings WHERE sequence = 41')).rows[0].count, 1);
      assert.equal((await client.query('SELECT count(*)::int AS count FROM weight_events')).rows[0].count, 4);
      assert.equal((await client.query('SELECT count(*)::int AS count FROM weight_event_copies')).rows[0].count, 6);
      t.diagnostic(JSON.stringify({ simulatorEvidence: { replay: removed, multiple, final, loans } }));
      await quit(cli);
      await empty(client);
    } finally { await client.end(); }
  });

test('one multi-copy simulator removal supports independent confirmations and a mixed return',
  { timeout: 25_000 }, async (t) => {
    const { cli, fixture } = await started(t);
    const stream = await observe(t, fixture);
    const removed = await change(cli, 'remove A B C');
    assert.equal(removed.receipt.status, 201);
    assert.equal(removed.state.verifiedBaselineGrams, '0');
    const items = (await api(fixture, '/borrowings/pending')).body.items.sort((a, b) => a.copyId.localeCompare(b.copyId));
    assert.equal(items.length, 3);
    for (const { borrowingId, copyId, weightEventId } of items) {
      assert.equal(weightEventId, removed.queue.processed[0].weightEventId);
      assert.deepEqual(await readPendingEvent(stream), { borrowingId, copyId, weightEventId });
    }
    const names = ['First Fixture', 'Second Fixture'];
    for (const [index, item] of items.slice(0, names.length).entries()) {
      const { lifecycleStatus } = await frontendPost(fixture, `/borrowings/${item.borrowingId}/confirm`,
        { borrowerName: names[index] }, 200);
      assert.equal(lifecycleStatus, 'borrowed');
      await readConfirmedFrame(stream, item);
      assert.deepEqual((await api(fixture, '/borrowings/pending')).body.items.map(({ borrowingId }) => borrowingId).sort(),
        items.slice(index + 1).map(({ borrowingId }) => borrowingId).sort());
    }
    const returned = await change(cli, 'return A B C');
    assert.equal(returned.queue.processed[0].direction, 'return');
    assert.equal(returned.state.verifiedBaselineGrams, '1400');
    const client = await connectClient(testUrlString);
    try {
      const loans = await borrowingRows(client);
      assert.equal(loans.length, 3);
      const { body: ledger } = await api(fixture, '/borrowings/history');
      assert.equal(ledger.items.length, 3);
      for (const [index, item] of items.entries()) {
        await readReturnedFrame(stream, item, fixture.sectionId);
        const row = loans.find(({ borrowing_id }) => borrowing_id === item.borrowingId);
        assert.equal(row.borrower_name, names[index] ?? null);
        assert.equal(row.lifecycle_status, index < names.length ? 'returned' : 'returned_unconfirmed');
        assert.equal(row.return_event_id, returned.queue.processed[0].weightEventId);
        assertReadMatchesLoan(ledger.items.find(({ borrowingId }) => borrowingId === item.borrowingId), row);
        await assertInventory(fixture, item.copyId, 'available');
        assert.equal((await frontendPost(fixture, `/borrowings/${item.borrowingId}/confirm`,
          { borrowerName: 'Late Fixture' }, 409)).error.code, 'BORROWING_NOT_CONFIRMABLE');
      }
      assert.deepEqual((await api(fixture, '/borrowings/pending')).body.items, []);
      assert.deepEqual(await borrowingRows(client), loans);
      assert.equal((await client.query('SELECT count(*)::int AS count FROM weight_events')).rows[0].count, 2);
      assert.equal((await client.query('SELECT count(*)::int AS count FROM weight_event_copies')).rows[0].count, 6);
      await quit(cli);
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
    const { cli, fixture } = await started(t, options);
    const stream = await openEventStream(fixture.origin, { Origin: loopbackVite });
    t.after(() => stream.close());
    await assertEventHandshake(stream);
    const review = await change(cli, command);
    assert.equal(review.queue.processed[0].resolutionStatus, resolutionStatus);
    await readResolutionRequiredFrame(stream, {
      weightEventId: review.queue.processed[0].weightEventId, sectionId: fixture.sectionId,
      direction: 'removal', resolutionStatus,
    });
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
