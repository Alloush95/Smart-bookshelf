import assert from 'node:assert/strict';
import pg from 'pg';
import { lockDisposableDatabase } from './disposable-database.js';

const { Client } = pg;
const migrationNames = [
  '20261210172756_init_database',
  '20261210190000_registration_reading_dependencies',
];
const testOptIn = 'SMART_BOOKSHELF_DB_TEST';
export const testUrlString = process.env.SMART_BOOKSHELF_TEST_DATABASE_URL;

assert.equal(process.env[testOptIn], '1', `Set ${testOptIn}=1 to run database integration tests.`);
assert.notEqual(process.env.NODE_ENV?.toLowerCase(), 'production', 'Database integration tests are disabled in production.');
assert.ok(testUrlString, 'SMART_BOOKSHELF_TEST_DATABASE_URL must point to an isolated local test database.');

let testUrl;
try {
  testUrl = new URL(testUrlString);
} catch {
  assert.fail('SMART_BOOKSHELF_TEST_DATABASE_URL must be a valid PostgreSQL URL.');
}
export const testDatabase = decodeURIComponent(testUrl.pathname.replace(/^\//, ''));
assert.equal(testUrl.protocol, 'postgresql:');
assert.equal(testUrl.hostname, '127.0.0.1');
assert.ok(testUrl.port && testUrl.port !== '5432', 'Use the disposable server on a separate port.');
assert.ok(testUrl.username === 'bookshelf_test', 'Use the dedicated bookshelf_test account.');
assert.ok(!testUrl.search, 'The isolated test URL must not override its connection parameters.');
assert.match(testDatabase, /^smart_bookshelf_test(?:_[a-z0-9_]+)?$/i);
assert.notEqual(testDatabase, 'smart_bookshelf');

const applicationTables = [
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

export async function connectClient(url) {
  const client = new Client({ connectionString: url });
  await client.connect();
  return client;
}

export async function countApplicationRows(client) {
  const counts = {};
  for (const table of applicationTables) {
    const result = await client.query(`SELECT count(*)::int AS count FROM public."${table}"`);
    counts[table] = result.rows[0].count;
  }
  return counts;
}

export async function snapshotApplicationRows(client) {
  const snapshot = {};
  for (const table of applicationTables) {
    const result = await client.query(`
      SELECT to_jsonb(row)::text AS record FROM public."${table}" AS row ORDER BY record
    `);
    snapshot[table] = result.rows.map(({ record }) => record);
  }
  return snapshot;
}

export async function verifyTestDatabase() {
  // A fixed startup option prevents inherited PGOPTIONS from supplying a fake marker.
  const client = new Client({
    connectionString: testUrlString,
    options: '-c default_transaction_read_only=on',
    connectionTimeoutMillis: 4000,
  });
  try {
    await client.connect();
    await lockDisposableDatabase(client, testDatabase, 'bookshelf_test');

    const tables = await client.query(
      "SELECT tablename FROM pg_catalog.pg_tables WHERE schemaname='public' AND tablename <> '_prisma_migrations' ORDER BY tablename",
    );
    assert.deepEqual(tables.rows.map((row) => row.tablename).sort(), [...applicationTables].sort());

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
