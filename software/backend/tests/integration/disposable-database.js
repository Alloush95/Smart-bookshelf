import assert from 'node:assert/strict';
import pg from 'pg';

const { Client } = pg;

export async function lockDisposableDatabase(client, database, user) {
  const { rows: [identity] } = await client.query(`
    SELECT current_database() AS database, session_user AS username,
           current_setting('server_version_num')::int AS version,
           current_setting('smart_bookshelf.disposable_seed_test', true) AS disposable
  `);
  assert.equal(identity.database, database);
  assert.equal(identity.username, user);
  assert.equal(Math.floor(identity.version / 10000), 17);
  assert.equal(identity.disposable, 'on', 'The server must be a disposable integration-test instance.');

  // Keep this session open for the entire suite so another suite cannot race the fixture checks.
  const { rows: [{ locked }] } = await client.query(
    'SELECT pg_try_advisory_lock(170024, 2) AS locked',
  );
  assert.ok(locked, 'Another integration suite is using this test database.');
}

const migrationNames = [
  '20261210172756_init_database',
  '20261210190000_registration_reading_dependencies',
  '20261211172301_admin_session_foundation',
  '20261213090000_section_weight_capacity',
];
export const disposableApplicationTables = [
  'admin_sessions',
  'admins',
  'audit_logs',
  'book_copies',
  'bookcases',
  'books',
  'borrowings',
  'device_commands',
  'devices',
  'registration_sessions',
  'sections',
  'shelves',
  'weight_event_copies',
  'weight_events',
  'weight_readings',
];

export function disposableDatabaseName(url) {
  let testUrl;
  try {
    testUrl = new URL(url);
  } catch {
    assert.fail('SMART_BOOKSHELF_TEST_DATABASE_URL must be a valid PostgreSQL URL.');
  }
  const testDatabase = decodeURIComponent(testUrl.pathname.replace(/^\//, ''));
  assert.equal(testUrl.protocol, 'postgresql:');
  assert.equal(testUrl.hostname, '127.0.0.1');
  assert.ok(testUrl.port && testUrl.port !== '5432', 'Use the disposable server on a separate port.');
  assert.ok(testUrl.username === 'bookshelf_test', 'Use the dedicated bookshelf_test account.');
  assert.ok(!testUrl.search, 'The isolated test URL must not override its connection parameters.');
  assert.match(testDatabase, /^smart_bookshelf_test(?:_[a-z0-9_]+)?$/i);
  assert.notEqual(testDatabase, 'smart_bookshelf');
  return testDatabase;
}

export async function countApplicationRows(client) {
  const counts = {};
  for (const table of disposableApplicationTables) {
    const result = await client.query(`SELECT count(*)::int AS count FROM public."${table}"`);
    counts[table] = result.rows[0].count;
  }
  return counts;
}

export async function verifyEmptyDisposableDatabase(url) {
  const database = disposableDatabaseName(url);
  // A fixed startup option prevents inherited PGOPTIONS from supplying a fake marker.
  const client = new Client({
    connectionString: url,
    options: '-c default_transaction_read_only=on',
    connectionTimeoutMillis: 4000,
  });
  try {
    await client.connect();
    await lockDisposableDatabase(client, database, 'bookshelf_test');

    const tables = await client.query(
      "SELECT tablename FROM pg_catalog.pg_tables WHERE schemaname='public' AND tablename <> '_prisma_migrations' ORDER BY tablename",
    );
    assert.deepEqual(tables.rows.map((row) => row.tablename).sort(), [...disposableApplicationTables].sort());

    const enums = await client.query(
      "SELECT count(*)::int AS count FROM pg_catalog.pg_type t JOIN pg_catalog.pg_namespace n ON n.oid=t.typnamespace WHERE n.nspname='public' AND t.typtype='e'",
    );
    assert.equal(enums.rows[0].count, 11);

    const history = await client.query(
      'SELECT migration_name, finished_at, rolled_back_at FROM public._prisma_migrations ORDER BY started_at',
    );
    assert.deepEqual(history.rows.map((row) => row.migration_name), migrationNames);
    for (const migration of history.rows) {
      assert.ok(migration.finished_at);
      assert.equal(migration.rolled_back_at, null);
    }

    const counts = await countApplicationRows(client);
    assert.ok(Object.values(counts).every((count) => count === 0), 'Isolated test database must be empty before testing.');
    return client;
  } catch (error) {
    await client.end();
    throw error;
  }
}
