import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

const seedScript = fileURLToPath(new URL('../../prisma/seed.js', import.meta.url));
const fixtureId = (value) => `00000000-0000-4000-8000-${String(value).padStart(12, '0')}`;
// Delete owned fixture IDs in reverse dependency order.
const fixtures = [
  ['devices', 'device_id', [12, 13, 14, 15]],
  ['book_copies', 'copy_id', [8, 9, 10, 11]],
  ['books', 'book_id', [5, 6, 7]],
  ['sections', 'section_id', [3, 4]],
  ['shelves', 'shelf_id', [2]],
  ['bookcases', 'bookcase_id', [1]],
];
const otherTables = [
  'admins', 'audit_logs', 'borrowings', 'device_commands', 'registration_sessions',
  'weight_event_copies', 'weight_events', 'weight_readings',
];

function runSeed(url, optIn = false) {
  const env = { ...process.env, DATABASE_URL: url, NODE_ENV: 'test' };
  delete env.SMART_BOOKSHELF_ALLOW_DEV_SEED;
  if (optIn) env.SMART_BOOKSHELF_ALLOW_DEV_SEED = '1';
  const result = spawnSync(process.execPath, [seedScript], {
    cwd: tmpdir(),
    env,
    encoding: 'utf8',
    timeout: 45_000,
  });
  assert.ifError(result.error);
  assert.ok(Number.isInteger(result.status), 'Seed subprocess must exit normally.');
  assert.equal((result.stdout + result.stderr).includes(url), false, 'Seed output must omit its connection URL.');
  return result;
}

async function snapshot(client) {
  const rows = {};
  for (const [table, key] of fixtures) {
    rows[table] = (await client.query(`SELECT * FROM public."${table}" ORDER BY "${key}"`)).rows;
  }
  for (const table of otherTables) {
    const { rows: [{ count }] } = await client.query(`SELECT count(*)::int AS count FROM public."${table}"`);
    assert.equal(count, 0, `Unexpected rows in ${table}`);
  }
  return rows;
}

async function clearFixtures(client) {
  await client.query('BEGIN');
  try {
    for (const [table, key, ids] of fixtures) {
      await client.query(`DELETE FROM public."${table}" WHERE "${key}"=ANY($1::uuid[])`, [ids.map(fixtureId)]);
    }
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  }
}

function assertFixtures(rows) {
  assert.equal(Object.values(rows).flat().length, 15);
  for (const [table, key, ids] of fixtures) {
    assert.deepEqual(rows[table].map((row) => row[key]), ids.map(fixtureId));
  }
  const [bookcase] = rows.bookcases;
  const [shelf] = rows.shelves;
  assert.equal(shelf.bookcase_id, bookcase.bookcase_id);
  assert.equal(shelf.shelf_number, 1);
  assert.deepEqual(rows.sections.map(({ shelf_id, position, side }) => [shelf_id, position, side]), [
    [shelf.shelf_id, 1, 'left'],
    [shelf.shelf_id, 2, 'right'],
  ]);
  for (const section of rows.sections) {
    for (const key of ['current_weight_g', 'last_read_at', 'baseline_weight_g', 'baseline_verified_at', 'baseline_reading_id']) {
      assert.equal(section[key], null, key);
    }
    assert.equal(section.requires_reconciliation, true);
  }
  assert.deepEqual(
    rows.book_copies.map(({ book_id, section_id, weight_g, status }) => [book_id, section_id, Number(weight_g), status]),
    [[5, 3, 350], [6, 3, 450], [5, 4, 355], [7, 4, 600]].map(([book, section, weight]) =>
      [fixtureId(book), fixtureId(section), weight, 'available']),
  );
  assert.ok(rows.book_copies.every(({ archived_at, archived_by_admin_id, archive_reason }) =>
    archived_at === null && archived_by_admin_id === null && archive_reason === null));
  assert.deepEqual(rows.devices.map(({ section_id, type, status, last_seen_at, retired_at }) =>
    [section_id, type, status, last_seen_at, retired_at]), [
    [fixtureId(3), 'weight_sensor', 'offline', null, null],
    [fixtureId(3), 'led', 'offline', null, null],
    [fixtureId(4), 'weight_sensor', 'offline', null, null],
    [fixtureId(4), 'led', 'offline', null, null],
  ]);
}

test('Seed entry point protects and initializes its disposable PostgreSQL database', async (t) => {
  assert.equal(process.env.SMART_BOOKSHELF_DB_TEST, '1');
  assert.notEqual(process.env.NODE_ENV?.toLowerCase(), 'production');
  const password = process.env.SMART_BOOKSHELF_TEST_PASSWORD;
  assert.ok(password, 'Set the disposable test cluster password.');
  const url = `postgresql://bookshelf_test:${encodeURIComponent(password)}@127.0.0.1:5432/smart_bookshelf`;
  const client = new pg.Client({ connectionString: url, connectionTimeoutMillis: 4000 });
  try {
    await client.connect();
    const { rows: [identity] } = await client.query(`
      SELECT current_database() AS database, current_setting('server_version_num')::int AS version,
             current_setting('smart_bookshelf.disposable_seed_test', true) AS disposable`);
    assert.equal(identity.database, 'smart_bookshelf');
    assert.equal(Math.floor(identity.version / 10000), 17);
    assert.equal(identity.disposable, 'on', 'The server must be the disposable seed-test instance.');
    const empty = await snapshot(client);
    assert.ok(Object.values(empty).every((rows) => rows.length === 0), 'Seed test database must start empty.');
    try {
      await t.test('refuses missing opt-in without writing', async () => {
        const result = runSeed(url);
        assert.equal(result.status, 1);
        assert.match(result.stderr, /SMART_BOOKSHELF_ALLOW_DEV_SEED=1/);
        assert.deepEqual(await snapshot(client), empty);
      });

      await t.test('creates all 15 fixtures and reuses them unchanged', async () => {
        const first = runSeed(url, true);
        assert.equal(first.status, 0, 'Initial seed must succeed.');
        assert.match(first.stdout, /created 15, reused 0/);
        const created = await snapshot(client);
        assertFixtures(created);

        const second = runSeed(url, true);
        assert.equal(second.status, 0, 'Repeated seed must succeed.');
        assert.match(second.stdout, /created 0, reused 15/);
        assert.deepEqual(await snapshot(client), created);
      });

      await t.test('preserves legitimately modified fixtures and reports a conflict', async () => {
        await client.query("UPDATE devices SET status='online', last_seen_at=now() WHERE device_id=$1", [fixtureId(15)]);
        const changed = await snapshot(client);
        const result = runSeed(url, true);
        assert.equal(result.status, 1);
        assert.match(result.stderr, /Fixture ID conflict for Section B simulated overhead LED/);
        assert.deepEqual(await snapshot(client), changed);
      });

      await t.test('rolls back earlier writes when a later fixture conflicts', async () => {
        await clearFixtures(client);
        await client.query('INSERT INTO books(book_id,title,author) VALUES($1,$2,$3)', [fixtureId(7), 'Existing book', 'Existing author']);
        const existing = await snapshot(client);
        const result = runSeed(url, true);
        assert.equal(result.status, 1);
        assert.match(result.stderr, /Fixture ID conflict for demonstration Databases book metadata/);
        assert.deepEqual(await snapshot(client), existing);
      });
    } finally {
      await clearFixtures(client);
      assert.deepEqual(await snapshot(client), empty);
    }
  } finally {
    await client.end();
  }
});
