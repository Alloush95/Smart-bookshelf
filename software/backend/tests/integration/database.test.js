import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import {
  connectClient, countApplicationRows, testDatabase, testUrlString, verifyTestDatabase,
} from './test-database.js';

const testId = (value) => `10000000-0000-4000-8000-${String(value).padStart(12, '0')}`;
const removedAt = '2026-01-01T10:00:00.000Z';
const confirmedAt = '2026-01-01T10:01:00.000Z';
const returnedAt = '2026-01-01T10:02:00.000Z';
const rollbackSignal = new Error('test transaction rollback');

const guard = await verifyTestDatabase();
process.env.DATABASE_URL = testUrlString;
const { prisma, disconnectDatabase } = await import('../../src/config/database.js');

after(async () => {
  try {
    await disconnectDatabase();
    const counts = await countApplicationRows(guard);
    assert.ok(Object.values(counts).every((count) => count === 0), 'Integration test records must be rolled back.');
  } finally {
    await guard.end();
  }
});

async function inPrismaRollback(callback) {
  try {
    await prisma.$transaction(async (transaction) => {
      await callback(transaction);
      throw rollbackSignal;
    }, { maxWait: 10000, timeout: 30000 });
  } catch (error) {
    if (error !== rollbackSignal) {
      throw error;
    }
  }
}

async function inRawRollback(callback) {
  const client = await connectClient(testUrlString);
  try {
    await client.query('BEGIN');
    await callback(client);
  } finally {
    await client.query('ROLLBACK').catch(() => {});
    await client.end();
  }
}

async function expectConstraint(client, statement, params, constraint, code = '23514') {
  await client.query('SAVEPOINT expected_constraint');
  let error;
  try {
    await client.query(statement, params);
  } catch (caught) {
    error = caught;
  }
  assert.ok(error, `Expected ${constraint} to reject the statement.`);
  assert.equal(error.code, code);
  assert.equal(error.constraint, constraint);
  await client.query('ROLLBACK TO SAVEPOINT expected_constraint');
  await client.query('RELEASE SAVEPOINT expected_constraint');
}

async function insertBase(client, { includeAdmin = false } = {}) {
  await client.query(
    'INSERT INTO bookcases(bookcase_id,name,location) VALUES($1,$2,$3)',
    [testId(101), 'Integration test bookcase', 'Disposable test fixture'],
  );
  await client.query(
    'INSERT INTO shelves(shelf_id,bookcase_id,shelf_number) VALUES($1,$2,1)',
    [testId(102), testId(101)],
  );
  await client.query(
    "INSERT INTO sections(section_id,shelf_id,position,side) VALUES($1,$2,1,'left'),($3,$2,2,'right')",
    [testId(103), testId(102), testId(104)],
  );
  await client.query(
    'INSERT INTO books(book_id,title,author,isbn) VALUES($1,$2,$3,NULL)',
    [testId(105), 'Integration test book', 'Synthetic test author'],
  );
  await client.query(
    'INSERT INTO book_copies(copy_id,book_id,section_id,weight_g) VALUES($1,$2,$3,350)',
    [testId(106), testId(105), testId(103)],
  );
  await client.query(
    "INSERT INTO devices(device_id,section_id,type,hardware_address,sensor_id,status) VALUES($1,$2,'weight_sensor','SIM-TEST-SENSOR','SIM-TEST-SENSOR-A','offline')",
    [testId(107), testId(103)],
  );
  if (includeAdmin) {
    await client.query(
      'INSERT INTO admins(admin_id,email,password_hash) VALUES($1,$2,$3)',
      [testId(108), 'integration-test@example.invalid', 'not-a-real-password-hash'],
    );
  }
}

async function insertReadingAndEvent(client, sequence, direction = 'removal') {
  const readingId = testId(2000 + sequence);
  const eventId = testId(3000 + sequence);
  const isRemoval = direction === 'removal';
  await client.query(
    `INSERT INTO weight_readings
      (reading_id,device_id,section_id,device_message_id,sensor_id,weight_g,stable,sequence,measured_at)
     VALUES($1,$2,$3,$4,$5,1000,true,$6,$7)`,
    [readingId, testId(107), testId(103), `test-message-${sequence}`, 'SIM-TEST-SENSOR-A', sequence, removedAt],
  );
  await client.query(
    `INSERT INTO weight_events
      (weight_event_id,reading_id,section_id,previous_weight_g,current_weight_g,delta_weight_g,direction,resolution_status,detected_at)
     VALUES($1,$2,$3,$4,$5,$6,$7,'awaiting_candidate_selection',$8)`,
    [
      eventId,
      readingId,
      testId(103),
      isRemoval ? 1000 : 900,
      isRemoval ? 900 : 1000,
      isRemoval ? -100 : 100,
      direction,
      confirmedAt,
    ],
  );
  return eventId;
}

async function insertBorrowing(client, {
  borrowingId,
  copyId = testId(106),
  removalEventId,
  returnEventId = null,
  lifecycleStatus = 'awaiting_borrower_name',
  borrowerName = null,
  confirmed = null,
  returned = null,
  cancelled = null,
}) {
  await client.query(
    `INSERT INTO borrowings
      (borrowing_id,copy_id,borrower_name,removed_at,confirmed_at,returned_at,removal_event_id,return_event_id,lifecycle_status,cancelled_at)
     VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
    [borrowingId, copyId, borrowerName, removedAt, confirmed, returned, removalEventId, returnEventId, lifecycleStatus, cancelled],
  );
}

const sessionIssuedAt = new Date('2026-01-02T10:00:00.123+01:00');
const sessionExpiresAt = new Date('2026-01-02T10:15:00.123+01:00');
const sessionDigest = (number) => number.toString(16).padStart(64, '0');
const insertSession = `
  INSERT INTO admin_sessions(session_id, admin_id, token_hash, issued_at, expires_at, revoked_at)
  VALUES ($1, $2, $3, $4, $5, $6)
`;

test('Prisma creates independent sessions for administrators and preserves nullable and late revocation', async () => {
  await inPrismaRollback(async (tx) => {
    const first = await tx.admin.create({ data: {
      email: 'session-first@example.invalid', passwordHash: 'synthetic-credential-fixture',
    } });
    const second = await tx.admin.create({ data: {
      email: 'session-second@example.invalid', passwordHash: 'synthetic-credential-fixture',
    } });
    const lateRevocation = new Date('2026-01-02T09:30:00.123Z');
    const sessions = await Promise.all([
      { adminId: first.adminId, tokenHash: sessionDigest(1) },
      { adminId: first.adminId, tokenHash: sessionDigest(2), revokedAt: lateRevocation },
      { adminId: second.adminId, tokenHash: sessionDigest(3), revokedAt: sessionIssuedAt },
    ].map((data) => tx.adminSession.create({ data: {
      ...data, issuedAt: sessionIssuedAt, expiresAt: sessionExpiresAt,
    } })));
    assert.equal(new Set(sessions.map(({ sessionId }) => sessionId)).size, 3);
    assert.ok(sessions.every(({ sessionId }) => /^[0-9a-f-]{36}$/.test(sessionId)));
    const owner = await tx.admin.findUniqueOrThrow({
      where: { adminId: first.adminId }, include: { sessions: { orderBy: { tokenHash: 'asc' } } },
    });
    assert.deepEqual(owner.sessions, sessions.slice(0, 2));
    const byDigest = await tx.adminSession.findUniqueOrThrow({
      where: { tokenHash: sessionDigest(3) }, include: { admin: true },
    });
    assert.equal(byDigest.admin.adminId, second.adminId);
    assert.equal(sessions[0].revokedAt, null);
    assert.deepEqual(sessions[1].revokedAt, lateRevocation);
    assert.deepEqual(byDigest.revokedAt, sessionIssuedAt);
    assert.equal(sessions[0].issuedAt.toISOString(), '2026-01-02T09:00:00.123Z');
    assert.deepEqual(sessions[0].expiresAt, sessionExpiresAt);
  });
});

test('PostgreSQL rejects duplicate or malformed session digests and protects the administrator relationship', async () => {
  await inRawRollback(async (client) => {
    await client.query(
      'INSERT INTO admins(admin_id,email,password_hash) VALUES($1,$2,$3)',
      [testId(970), 'session-constraints@example.invalid', 'synthetic-credential-fixture'],
    );
    const valid = [testId(971), testId(970), sessionDigest(1), sessionIssuedAt, sessionExpiresAt, null];
    await client.query(insertSession, valid);
    const invalid = [testId(972), testId(970), sessionDigest(2), sessionIssuedAt, sessionExpiresAt, null];
    await expectConstraint(client, insertSession, [invalid[0], ...valid.slice(1)],
      'admin_sessions_token_hash_key', '23505');
    for (const digest of ['a'.repeat(63), 'a'.repeat(65), 'A'.repeat(64), 'g'.repeat(64), 'a'.repeat(63) + '\n']) {
      const params = [...invalid];
      params[2] = digest;
      await expectConstraint(client, insertSession, params, 'admin_sessions_token_hash_format_check');
    }
    await expectConstraint(client, insertSession, [invalid[0], testId(973), ...invalid.slice(2)],
      'admin_sessions_admin_id_fkey', '23503');
    await expectConstraint(client, 'DELETE FROM admins WHERE admin_id = $1', [testId(970)],
      'admin_sessions_admin_id_fkey', '23503');
  });
});

test('PostgreSQL requires session expiry after issuance and rejects early revocation', async () => {
  await inRawRollback(async (client) => {
    await client.query(
      'INSERT INTO admins(admin_id,email,password_hash) VALUES($1,$2,$3)',
      [testId(974), 'session-time@example.invalid', 'synthetic-credential-fixture'],
    );
    const prefix = [testId(975), testId(974), sessionDigest(4), sessionIssuedAt];
    const beforeIssuance = new Date(sessionIssuedAt.getTime() - 1);
    for (const expiresAt of [beforeIssuance, sessionIssuedAt]) {
      await expectConstraint(client, insertSession, [...prefix, expiresAt, null],
        'admin_sessions_expiration_after_issuance_check');
    }
    await expectConstraint(client, insertSession, [...prefix, sessionExpiresAt, beforeIssuance],
      'admin_sessions_revocation_after_issuance_check');
  });
});

test('a committed administrator session survives disconnect and a new database connection', async () => {
  const [adminId, sessionId] = [976, 977].map(testId);
  try {
    await prisma.$transaction(async (tx) => {
      await tx.admin.create({ data: {
        adminId, email: 'session-reconnect@example.invalid', passwordHash: 'synthetic-credential-fixture',
      } });
      await tx.adminSession.create({ data: {
        adminId, sessionId, tokenHash: sessionDigest(5), issuedAt: sessionIssuedAt, expiresAt: sessionExpiresAt,
      } });
    });
    await disconnectDatabase();
    const client = await connectClient(testUrlString);
    try {
      const { rows } = await client.query(
        'SELECT session_id, admin_id, issued_at, expires_at, revoked_at FROM admin_sessions WHERE token_hash = $1',
        [sessionDigest(5)],
      );
      assert.deepEqual(rows, [{
        session_id: sessionId, admin_id: adminId, issued_at: sessionIssuedAt,
        expires_at: sessionExpiresAt, revoked_at: null,
      }]);
    } finally { await client.end(); }
  } finally {
    await prisma.$transaction([
      prisma.adminSession.deleteMany({ where: { sessionId } }),
      prisma.admin.deleteMany({ where: { adminId } }),
    ]);
  }
});

test('Prisma connects to the isolated database and all 15 model delegates query', async () => {
  const [identity] = await prisma.$queryRaw`
    SELECT current_database() AS database, current_setting('server_version_num')::int AS version_num
  `;
  assert.equal(identity.database, testDatabase);
  assert.equal(Math.floor(identity.version_num / 10000), 17);

  const delegates = [
    'book', 'admin', 'bookcase', 'shelf', 'section', 'bookCopy', 'device',
    'weightReading', 'weightEvent', 'weightEventCopy', 'borrowing',
    'registrationSession', 'deviceCommand', 'auditLog', 'adminSession',
  ];
  for (const delegate of delegates) {
    assert.equal(await prisma[delegate].count(), 0, `${delegate}.count()`);
  }
});

test('Book create, read, update, and delete work through Prisma', async () => {
  await inPrismaRollback(async (transaction) => {
    const created = await transaction.book.create({
      data: { bookId: testId(401), title: 'Before update', author: 'Synthetic author', isbn: null },
    });
    assert.equal((await transaction.book.findUnique({ where: { bookId: created.bookId } })).title, 'Before update');
    const updated = await transaction.book.update({
      where: { bookId: created.bookId },
      data: { title: 'After update' },
    });
    assert.equal(updated.title, 'After update');
    await transaction.book.delete({ where: { bookId: created.bookId } });
    assert.equal(await transaction.book.findUnique({ where: { bookId: created.bookId } }), null);
  });
});

test('Bookcase, Shelf, and Section relationships work through Prisma', async () => {
  await inPrismaRollback(async (transaction) => {
    await transaction.bookcase.create({
      data: {
        bookcaseId: testId(411),
        name: 'Integration relationship case',
        shelves: {
          create: {
            shelfId: testId(412),
            shelfNumber: 1,
            sections: {
              create: [
                { sectionId: testId(413), position: 1, side: 'left', requiresReconciliation: true },
                { sectionId: testId(414), position: 2, side: 'right', requiresReconciliation: true },
              ],
            },
          },
        },
      },
    });
    const hierarchy = await transaction.bookcase.findUnique({
      where: { bookcaseId: testId(411) },
      include: { shelves: { include: { sections: true } } },
    });
    assert.equal(hierarchy.shelves.length, 1);
    assert.deepEqual(
      hierarchy.shelves[0].sections.map(({ position, side }) => [position, side]).sort((a, b) => a[0] - b[0]),
      [[1, 'left'], [2, 'right']],
    );
  });
});

test('Multiple BookCopies can reference the same Book', async () => {
  await inPrismaRollback(async (transaction) => {
    await transaction.bookcase.create({
      data: {
        bookcaseId: testId(421),
        name: 'Copy relationship case',
        shelves: { create: { shelfId: testId(422), shelfNumber: 1, sections: { create: { sectionId: testId(423), position: 1, side: 'left' } } } },
      },
    });
    await transaction.book.create({
      data: { bookId: testId(424), title: 'One title', author: 'Synthetic author' },
    });
    await transaction.bookCopy.createMany({
      data: [
        { copyId: testId(425), bookId: testId(424), sectionId: testId(423), registeredWeight: '350' },
        { copyId: testId(426), bookId: testId(424), sectionId: testId(423), registeredWeight: '355' },
      ],
    });
    const book = await transaction.book.findUnique({
      where: { bookId: testId(424) },
      include: { copies: true },
    });
    assert.equal(book.copies.length, 2);
    assert.ok(book.copies.every((copy) => copy.bookId === book.bookId));
  });
});

test('Required foreign keys reject missing parents and restrictive deletion is enforced', async () => {
  await inRawRollback(async (client) => {
    await insertBase(client);
    await expectConstraint(
      client,
      `INSERT INTO book_copies(copy_id,book_id,section_id,weight_g) VALUES($1,$2,$3,350)`,
      [testId(431), testId(999), testId(103)],
      'book_copies_book_id_fkey',
      '23503',
    );
    await expectConstraint(
      client,
      'DELETE FROM bookcases WHERE bookcase_id=$1',
      [testId(101)],
      'shelves_bookcase_id_fkey',
      '23503',
    );
  });
});

test('Positive registered book weight is required', async () => {
  await inRawRollback(async (client) => {
    await insertBase(client);
    await client.query(
      'INSERT INTO book_copies(copy_id,book_id,section_id,weight_g) VALUES($1,$2,$3,0.25)',
      [testId(441), testId(105), testId(103)],
    );
    await expectConstraint(
      client,
      'INSERT INTO book_copies(copy_id,book_id,section_id,weight_g) VALUES($1,$2,$3,0)',
      [testId(442), testId(105), testId(103)],
      'book_copies_registered_weight_positive_finite_check',
    );
  });
});

test('Section position and side pairing accepts valid values and rejects invalid values', async () => {
  await inRawRollback(async (client) => {
    await insertBase(client);
    await client.query('INSERT INTO bookcases(bookcase_id,name) VALUES($1,$2)', [testId(451), 'Second test case']);
    await client.query('INSERT INTO shelves(shelf_id,bookcase_id,shelf_number) VALUES($1,$2,1)', [testId(452), testId(451)]);
    await expectConstraint(
      client,
      "INSERT INTO sections(section_id,shelf_id,position,side) VALUES($1,$2,1,'right')",
      [testId(453), testId(452)],
      'sections_position_side_check',
    );
  });
});

test('Baseline fields must be consistent and missing baselines require reconciliation', async () => {
  await inRawRollback(async (client) => {
    await insertBase(client);
    await expectConstraint(
      client,
      'UPDATE sections SET baseline_weight_g=350 WHERE section_id=$1',
      [testId(103)],
      'sections_baseline_fields_pair_check',
    );
    await expectConstraint(
      client,
      'UPDATE sections SET requires_reconciliation=false WHERE section_id=$1',
      [testId(104)],
      'sections_missing_baseline_requires_reconciliation_check',
    );
  });
});

test('Duplicate hardware device-message IDs are rejected', async () => {
  await inRawRollback(async (client) => {
    await insertBase(client);
    const readingSql = `INSERT INTO weight_readings
      (reading_id,device_id,section_id,device_message_id,sensor_id,weight_g,stable,sequence,measured_at)
      VALUES($1,$2,$3,$4,$5,1000,true,1,$6)`;
    const values = [testId(461), testId(107), testId(103), 'same-device-message', 'SIM-TEST-SENSOR-A', removedAt];
    await client.query(readingSql, values);
    await expectConstraint(
      client,
      readingSql,
      [testId(462), ...values.slice(1)],
      'weight_readings_device_id_device_message_id_key',
      '23505',
    );
  });
});

test('Only one open borrowing per copy is allowed and return releases the slot', async () => {
  await inRawRollback(async (client) => {
    await insertBase(client);
    const firstEvent = await insertReadingAndEvent(client, 1);
    const secondEvent = await insertReadingAndEvent(client, 2);
    await insertBorrowing(client, { borrowingId: testId(471), removalEventId: firstEvent });
    await expectConstraint(
      client,
      `INSERT INTO borrowings(borrowing_id,copy_id,removed_at,removal_event_id,lifecycle_status)
       VALUES($1,$2,$3,$4,'awaiting_borrower_name')`,
      [testId(472), testId(106), removedAt, secondEvent],
      'borrowings_one_open_per_copy_idx',
      '23505',
    );
    const returnEvent = await insertReadingAndEvent(client, 3, 'return');
    await client.query(
      "UPDATE borrowings SET lifecycle_status='returned_unconfirmed', return_event_id=$1, returned_at=$2 WHERE borrowing_id=$3",
      [returnEvent, returnedAt, testId(471)],
    );
    await insertBorrowing(client, { borrowingId: testId(472), removalEventId: secondEvent });
  });
});

test('Only one active device of a type per section is allowed and retirement releases the slot', async () => {
  await inRawRollback(async (client) => {
    await insertBase(client);
    const sql = `INSERT INTO devices(device_id,section_id,type,hardware_address,sensor_id,status)
                 VALUES($1,$2,'weight_sensor','SIM-SECOND-SENSOR','SIM-SECOND-SENSOR','offline')`;
    const values = [testId(481), testId(103)];
    await expectConstraint(client, sql, values, 'devices_one_active_type_per_section_idx', '23505');
    await client.query('UPDATE devices SET retired_at=now() WHERE device_id=$1', [testId(107)]);
    await client.query(sql, values);
  });
});

test('Only one active registration per section is allowed and failure releases the slot', async () => {
  await inRawRollback(async (client) => {
    await insertBase(client, { includeAdmin: true });
    const registrationSql = `INSERT INTO registration_sessions
      (registration_id,admin_id,section_id,book_id,state)
      VALUES($1,$2,$3,$4,'awaiting_baseline')`;
    await client.query(registrationSql, [testId(491), testId(108), testId(103), testId(105)]);
    await expectConstraint(
      client,
      registrationSql,
      [testId(492), testId(108), testId(103), testId(105)],
      'registration_sessions_one_active_per_section_idx',
      '23505',
    );
    await client.query("UPDATE registration_sessions SET state='failed', failed_at=now() WHERE registration_id=$1", [testId(491)]);
    await client.query(registrationSql, [testId(492), testId(108), testId(103), testId(105)]);
  });
});

test('Registration reading dependencies preserve valid progress and reject impossible failed states', async () => {
  await inRawRollback(async (client) => {
    await insertBase(client, { includeAdmin: true });
    const before = testId(610);
    const after = testId(611);
    await client.query(
      `INSERT INTO weight_readings
       (reading_id,device_id,section_id,device_message_id,sensor_id,weight_g,stable,sequence,measured_at)
       VALUES ($1,$3,$4,'registration-before','synthetic',1000,true,1,$5),
              ($2,$3,$4,'registration-after','synthetic',1350,true,2,$6)`,
      [before, after, testId(107), testId(103), removedAt, returnedAt],
    );
    const sql = `INSERT INTO registration_sessions
      (registration_id,admin_id,section_id,book_id,copy_id,before_reading_id,before_weight_g,
       after_reading_id,after_weight_g,completion_requested_at,state,created_at,completed_at,failed_at)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`;
    function values(id, {
      beforeId = null, beforeWeight = null, afterId = null, afterWeight = null,
      requested = null, completed = false,
    } = {}) {
      return [
        testId(id), testId(108), testId(103), testId(105), completed ? testId(106) : null,
        beforeId, beforeWeight, afterId, afterWeight, requested, completed ? 'completed' : 'failed',
        removedAt, completed ? returnedAt : null, completed ? null : returnedAt,
      ];
    }
    const baseline = { beforeId: before, beforeWeight: 1000 };
    const placement = { afterId: after, afterWeight: 1350 };
    const requested = { requested: confirmedAt };
    await client.query(sql, values(612));
    await client.query(sql, values(613, baseline));
    await client.query(sql, values(614, { ...baseline, ...requested }));
    await client.query(sql, values(615, { ...baseline, ...requested, ...placement, completed: true }));
    await client.query(sql, values(622, { ...baseline, ...requested, ...placement }));
    const dependency = 'registration_sessions_reading_dependencies_check';
    await expectConstraint(client, sql, values(616, { ...requested, ...placement }), dependency);
    await expectConstraint(client, sql, values(617, { ...baseline, ...placement }), dependency);
    await expectConstraint(client, sql, values(618, requested), dependency);
    await expectConstraint(client, sql, values(619, placement), dependency);
    await expectConstraint(client, sql, values(620, { beforeId: before }), 'registration_sessions_reading_weight_pair_check');
    await expectConstraint(client, sql, values(621, { ...baseline, ...requested, afterWeight: 1350 }), 'registration_sessions_reading_weight_pair_check');
  });
});

test('Duplicate removal-event/copy and return-event/copy pairs are rejected', async () => {
  await inRawRollback(async (client) => {
    await insertBase(client);
    const removalOne = await insertReadingAndEvent(client, 1, 'removal');
    const removalTwo = await insertReadingAndEvent(client, 2, 'removal');
    const removalThree = await insertReadingAndEvent(client, 3, 'removal');
    const returnEvent = await insertReadingAndEvent(client, 4, 'return');

    await insertBorrowing(client, {
      borrowingId: testId(501),
      removalEventId: removalOne,
      lifecycleStatus: 'cancelled',
      cancelled: returnedAt,
    });
    await expectConstraint(
      client,
      `INSERT INTO borrowings(borrowing_id,copy_id,removed_at,removal_event_id,lifecycle_status,cancelled_at)
       VALUES($1,$2,$3,$4,'cancelled',$5)`,
      [testId(502), testId(106), removedAt, removalOne, returnedAt],
      'borrowings_removal_event_id_copy_id_key',
      '23505',
    );

    await insertBorrowing(client, {
      borrowingId: testId(503),
      removalEventId: removalTwo,
      returnEventId: returnEvent,
      lifecycleStatus: 'returned',
      borrowerName: 'Synthetic borrower',
      confirmed: confirmedAt,
      returned: returnedAt,
    });
    await expectConstraint(
      client,
      `INSERT INTO borrowings
       (borrowing_id,copy_id,borrower_name,removed_at,confirmed_at,returned_at,removal_event_id,return_event_id,lifecycle_status)
       VALUES($1,$2,'Synthetic borrower',$3,$4,$5,$6,$7,'returned')`,
      [testId(504), testId(106), removedAt, confirmedAt, returnedAt, removalThree, returnEvent],
      'borrowings_return_event_id_copy_id_key',
      '23505',
    );
  });
});

test('Borrowing lifecycle checks accept pending/unconfirmed-return rows and reject inconsistent confirmation', async () => {
  await inRawRollback(async (client) => {
    await insertBase(client);
    const removalEvent = await insertReadingAndEvent(client, 1);
    const returnEvent = await insertReadingAndEvent(client, 2, 'return');
    await insertBorrowing(client, { borrowingId: testId(511), removalEventId: removalEvent });
    await client.query(
      "UPDATE borrowings SET lifecycle_status='returned_unconfirmed', return_event_id=$1, returned_at=$2 WHERE borrowing_id=$3",
      [returnEvent, returnedAt, testId(511)],
    );
    const invalidNameEvent = await insertReadingAndEvent(client, 3);
    await client.query('SAVEPOINT invalid_borrower_name');
    let error;
    try {
      await client.query(
        `INSERT INTO borrowings
         (borrowing_id,copy_id,borrower_name,removed_at,confirmed_at,removal_event_id,lifecycle_status)
         VALUES($1,$2,$3,$4,$5,$6,'borrowed')`,
        [testId(513), testId(106), ' \t ', removedAt, confirmedAt, invalidNameEvent],
      );
    } catch (caught) {
      error = caught;
    }
    assert.ok(error);
    assert.equal(error.code, '23514');
    assert.ok([
      'borrowings_lifecycle_consistency_check',
      'borrowings_confirmed_name_nonblank_check',
    ].includes(error.constraint));
    await client.query('ROLLBACK TO SAVEPOINT invalid_borrower_name');
    await client.query('RELEASE SAVEPOINT invalid_borrower_name');
  });
});

test('A failed transaction leaves no partial Bookcase or Book writes', async () => {
  const client = await connectClient(testUrlString);
  try {
    await client.query('BEGIN');
    await client.query('INSERT INTO bookcases(bookcase_id,name) VALUES($1,$2)', [testId(521), 'Rollback test']);
    await client.query('INSERT INTO books(book_id,title,author) VALUES($1,$2,$3)', [testId(522), 'Rollback test', 'Synthetic author']);
    await assert.rejects(
      client.query('INSERT INTO books(book_id,title,author) VALUES($1,$2,$3)', [testId(522), 'Duplicate book', 'Synthetic author']),
      { code: '23505', constraint: 'books_pkey' },
    );
    await assert.rejects(client.query('SELECT 1'), { code: '25P02' });
    await client.query('ROLLBACK');
    const result = await client.query(
      'SELECT (SELECT count(*)::int FROM bookcases WHERE bookcase_id=$1) AS bookcases, (SELECT count(*)::int FROM books WHERE book_id=$2) AS books',
      [testId(521), testId(522)],
    );
    assert.equal(result.rows[0].bookcases, 0);
    assert.equal(result.rows[0].books, 0);
  } finally {
    await client.query('ROLLBACK').catch(() => {});
    await client.end();
  }
});

async function verifyConcurrentIndex(observer, sql, first, second, constraint) {
  const winner = await connectClient(testUrlString);
  try {
    const contender = await connectClient(testUrlString);
    try {
      await winner.query('BEGIN');
      await contender.query('BEGIN');
      await contender.query("SET LOCAL statement_timeout = '8s'");
      const { rows: [{ pid }] } = await contender.query('SELECT pg_backend_pid() AS pid');
      await winner.query(sql, first);
      const pending = contender.query(sql, second).then(
        () => ({ error: null }),
        (error) => ({ error }),
      );
      let blocked = false;
      for (let attempt = 0; attempt < 100; attempt += 1) {
        const { rows: [lock] } = await observer.query(
          'SELECT $1::int = ANY(pg_blocking_pids($2::int)) AS blocked',
          [winner.processID, pid],
        );
        if (lock.blocked) {
          blocked = true;
          break;
        }
        await delay(25);
      }
      assert.ok(blocked, 'The contender must wait for the uncommitted winner.');
      await winner.query('COMMIT');
      const { error } = await pending;
      assert.equal(error?.code, '23505');
      assert.equal(error.constraint, constraint);
    } finally {
      await winner.query('ROLLBACK');
      await contender.end();
    }
  } finally {
    await winner.end();
  }
}

test('Concurrent writes contend on all three partial unique indexes', async (t) => {
  const client = await connectClient(testUrlString);
  try {
    await client.query('BEGIN');
    await insertBase(client, { includeAdmin: true });
    const firstEvent = await insertReadingAndEvent(client, 1);
    const secondEvent = await insertReadingAndEvent(client, 2);
    await client.query('COMMIT');
    try {
      await t.test('open borrowings', () => verifyConcurrentIndex(
        client,
        'INSERT INTO borrowings(borrowing_id,copy_id,removed_at,removal_event_id) VALUES($1,$2,$3,$4)',
        [testId(701), testId(106), removedAt, firstEvent],
        [testId(702), testId(106), removedAt, secondEvent],
        'borrowings_one_open_per_copy_idx',
      ));
      await t.test('active devices', () => verifyConcurrentIndex(
        client,
        "INSERT INTO devices(device_id,section_id,type,hardware_address) VALUES($1,$2,'led',$3)",
        [testId(703), testId(104), 'SIM-CONCURRENT-LED-1'],
        [testId(704), testId(104), 'SIM-CONCURRENT-LED-2'],
        'devices_one_active_type_per_section_idx',
      ));
      await t.test('active registrations', () => verifyConcurrentIndex(
        client,
        'INSERT INTO registration_sessions(registration_id,admin_id,section_id,book_id) VALUES($1,$2,$3,$4)',
        [testId(705), testId(108), testId(103), testId(105)],
        [testId(706), testId(108), testId(103), testId(105)],
        'registration_sessions_one_active_per_section_idx',
      ));
    } finally {
      await client.query('BEGIN');
      await client.query('DELETE FROM borrowings WHERE borrowing_id=ANY($1::uuid[])', [[testId(701), testId(702)]]);
      await client.query('DELETE FROM registration_sessions WHERE registration_id=ANY($1::uuid[])', [[testId(705), testId(706)]]);
      await client.query('DELETE FROM weight_events WHERE weight_event_id=ANY($1::uuid[])', [[firstEvent, secondEvent]]);
      await client.query('DELETE FROM weight_readings WHERE reading_id=ANY($1::uuid[])', [[testId(2001), testId(2002)]]);
      await client.query('DELETE FROM devices WHERE device_id=ANY($1::uuid[])', [[testId(107), testId(703), testId(704)]]);
      await client.query('DELETE FROM book_copies WHERE copy_id=$1', [testId(106)]);
      await client.query('DELETE FROM books WHERE book_id=$1', [testId(105)]);
      await client.query('DELETE FROM sections WHERE section_id=ANY($1::uuid[])', [[testId(103), testId(104)]]);
      await client.query('DELETE FROM shelves WHERE shelf_id=$1', [testId(102)]);
      await client.query('DELETE FROM bookcases WHERE bookcase_id=$1', [testId(101)]);
      await client.query('DELETE FROM admins WHERE admin_id=$1', [testId(108)]);
      await client.query('COMMIT');
    }
  } finally {
    await client.end();
  }
});

test('Prisma Client disconnect resolves without throwing', async () => {
  await assert.doesNotReject(disconnectDatabase());
});
