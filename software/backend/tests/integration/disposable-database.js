import assert from 'node:assert/strict';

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
