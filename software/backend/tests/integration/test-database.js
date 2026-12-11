import assert from 'node:assert/strict';
import pg from 'pg';
import { disposableApplicationTables, disposableDatabaseName, verifyEmptyDisposableDatabase } from './disposable-database.js';
export { countApplicationRows } from './disposable-database.js';

const { Client } = pg;
const testOptIn = 'SMART_BOOKSHELF_DB_TEST';
export const testUrlString = process.env.SMART_BOOKSHELF_TEST_DATABASE_URL;

assert.equal(process.env[testOptIn], '1', `Set ${testOptIn}=1 to run database integration tests.`);
assert.notEqual(process.env.NODE_ENV?.toLowerCase(), 'production', 'Database integration tests are disabled in production.');
assert.ok(testUrlString, 'SMART_BOOKSHELF_TEST_DATABASE_URL must point to an isolated local test database.');

export const testDatabase = disposableDatabaseName(testUrlString);

export async function connectClient(url) {
  const client = new Client({ connectionString: url });
  await client.connect();
  return client;
}

export async function snapshotApplicationRows(client) {
  const snapshot = {};
  for (const table of disposableApplicationTables) {
    const result = await client.query(`
      SELECT to_jsonb(row)::text AS record FROM public."${table}" AS row ORDER BY record
    `);
    snapshot[table] = result.rows.map(({ record }) => record);
  }
  return snapshot;
}

export function verifyTestDatabase() {
  return verifyEmptyDisposableDatabase(testUrlString);
}
