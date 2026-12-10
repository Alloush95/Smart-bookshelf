import 'dotenv/config';

const expectedDatabase = 'smart_bookshelf';
const expectedHost = '127.0.0.1';
const expectedPort = '5432';
const seedOptIn = 'SMART_BOOKSHELF_ALLOW_DEV_SEED';

const ids = {
  bookcase: '00000000-0000-4000-8000-000000000001',
  shelf: '00000000-0000-4000-8000-000000000002',
  sectionA: '00000000-0000-4000-8000-000000000003',
  sectionB: '00000000-0000-4000-8000-000000000004',
  bookIot: '00000000-0000-4000-8000-000000000005',
  bookPython: '00000000-0000-4000-8000-000000000006',
  bookDatabases: '00000000-0000-4000-8000-000000000007',
  copyIotA: '00000000-0000-4000-8000-000000000008',
  copyPythonA: '00000000-0000-4000-8000-000000000009',
  copyIotB: '00000000-0000-4000-8000-000000000010',
  copyDatabasesB: '00000000-0000-4000-8000-000000000011',
  deviceWeightA: '00000000-0000-4000-8000-000000000012',
  deviceLedA: '00000000-0000-4000-8000-000000000013',
  deviceWeightB: '00000000-0000-4000-8000-000000000014',
  deviceLedB: '00000000-0000-4000-8000-000000000015',
};

function assertDevelopmentTarget() {
  if (process.env[seedOptIn] !== '1') {
    throw new Error(`Set ${seedOptIn}=1 to explicitly allow development seeding.`);
  }

  if (process.env.NODE_ENV?.toLowerCase() === 'production') {
    throw new Error('Development seeding is disabled when NODE_ENV=production.');
  }

  let url;
  try {
    url = new URL(process.env.DATABASE_URL);
  } catch {
    throw new Error('DATABASE_URL must target the local smart_bookshelf development database.');
  }

  const database = decodeURIComponent(url.pathname.replace(/^\//, ''));
  if (
    !['postgres:', 'postgresql:'].includes(url.protocol) ||
    url.hostname !== expectedHost ||
    (url.port || expectedPort) !== expectedPort ||
    database !== expectedDatabase
  ) {
    throw new Error('Refusing to seed: DATABASE_URL must target 127.0.0.1:5432/smart_bookshelf.');
  }
}

function matchesFixture(existing, expected) {
  return Object.entries(expected).every(([key, value]) => {
    const actual = existing[key];
    if (key === 'registeredWeight') {
      const actualNumber = typeof actual?.toNumber === 'function' ? actual.toNumber() : Number(actual);
      return actualNumber === Number(value);
    }
    return actual === value;
  });
}

async function ensureFixture(transaction, { label, delegate, key, data }) {
  const existing = await transaction[delegate].findUnique({ where: { [key]: data[key] } });
  if (existing) {
    if (!matchesFixture(existing, data)) {
      throw new Error(`Fixture ID conflict for ${label}; existing data differs. No changes were committed.`);
    }
    return false;
  }

  await transaction[delegate].create({ data });
  return true;
}

async function main() {
  assertDevelopmentTarget();

  const { prisma, disconnectDatabase } = await import('../src/config/database.js');
  try {
    const result = await prisma.$transaction(async (transaction) => {
      const [identity] = await transaction.$queryRaw`
        SELECT current_database() AS database, current_setting('server_version_num')::int AS version_num
      `;
      if (
        identity.database !== expectedDatabase ||
        Math.floor(identity.version_num / 10000) !== 17
      ) {
        throw new Error('Connected database identity or PostgreSQL version did not match the development target.');
      }

      const fixtures = [
        {
          label: 'demonstration bookcase',
          delegate: 'bookcase',
          key: 'bookcaseId',
          data: {
            bookcaseId: ids.bookcase,
            name: 'DEMO DATA: Smart Bookshelf',
            location: 'Local development fixture',
          },
        },
        {
          label: 'demonstration shelf',
          delegate: 'shelf',
          key: 'shelfId',
          data: {
            shelfId: ids.shelf,
            bookcaseId: ids.bookcase,
            shelfNumber: 1,
          },
        },
        {
          label: 'demonstration section A',
          delegate: 'section',
          key: 'sectionId',
          data: {
            sectionId: ids.sectionA,
            shelfId: ids.shelf,
            position: 1,
            side: 'left',
            currentWeightGrams: null,
            weightMeasuredAt: null,
            baselineWeightGrams: null,
            baselineVerifiedAt: null,
            baselineReadingId: null,
            requiresReconciliation: true,
          },
        },
        {
          label: 'demonstration section B',
          delegate: 'section',
          key: 'sectionId',
          data: {
            sectionId: ids.sectionB,
            shelfId: ids.shelf,
            position: 2,
            side: 'right',
            currentWeightGrams: null,
            weightMeasuredAt: null,
            baselineWeightGrams: null,
            baselineVerifiedAt: null,
            baselineReadingId: null,
            requiresReconciliation: true,
          },
        },
        {
          label: 'demonstration IoT book metadata',
          delegate: 'book',
          key: 'bookId',
          data: {
            bookId: ids.bookIot,
            title: 'DEMO DATA: Internet of Things',
            author: 'Smart Bookshelf demonstration',
            isbn: null,
          },
        },
        {
          label: 'demonstration Python book metadata',
          delegate: 'book',
          key: 'bookId',
          data: {
            bookId: ids.bookPython,
            title: 'DEMO DATA: Python Fundamentals',
            author: 'Smart Bookshelf demonstration',
            isbn: null,
          },
        },
        {
          label: 'demonstration Databases book metadata',
          delegate: 'book',
          key: 'bookId',
          data: {
            bookId: ids.bookDatabases,
            title: 'DEMO DATA: Database Systems',
            author: 'Smart Bookshelf demonstration',
            isbn: null,
          },
        },
        {
          label: 'Section A IoT copy',
          delegate: 'bookCopy',
          key: 'copyId',
          data: {
            copyId: ids.copyIotA,
            bookId: ids.bookIot,
            sectionId: ids.sectionA,
            registeredWeight: '350',
            status: 'available',
            archivedAt: null,
            archivedByAdminId: null,
            archiveReason: null,
          },
        },
        {
          label: 'Section A Python copy',
          delegate: 'bookCopy',
          key: 'copyId',
          data: {
            copyId: ids.copyPythonA,
            bookId: ids.bookPython,
            sectionId: ids.sectionA,
            registeredWeight: '450',
            status: 'available',
            archivedAt: null,
            archivedByAdminId: null,
            archiveReason: null,
          },
        },
        {
          label: 'Section B IoT copy',
          delegate: 'bookCopy',
          key: 'copyId',
          data: {
            copyId: ids.copyIotB,
            bookId: ids.bookIot,
            sectionId: ids.sectionB,
            registeredWeight: '355',
            status: 'available',
            archivedAt: null,
            archivedByAdminId: null,
            archiveReason: null,
          },
        },
        {
          label: 'Section B Databases copy',
          delegate: 'bookCopy',
          key: 'copyId',
          data: {
            copyId: ids.copyDatabasesB,
            bookId: ids.bookDatabases,
            sectionId: ids.sectionB,
            registeredWeight: '600',
            status: 'available',
            archivedAt: null,
            archivedByAdminId: null,
            archiveReason: null,
          },
        },
        {
          label: 'Section A simulated weight sensor',
          delegate: 'device',
          key: 'deviceId',
          data: {
            deviceId: ids.deviceWeightA,
            sectionId: ids.sectionA,
            type: 'weight_sensor',
            hardwareAddress: 'SIM-DEMO-A-WEIGHT-SENSOR',
            sensorId: 'SIM-DEMO-SENSOR-A',
            status: 'offline',
            lastSeenAt: null,
            retiredAt: null,
          },
        },
        {
          label: 'Section A simulated overhead LED',
          delegate: 'device',
          key: 'deviceId',
          data: {
            deviceId: ids.deviceLedA,
            sectionId: ids.sectionA,
            type: 'led',
            hardwareAddress: 'SIM-DEMO-A-OVERHEAD-LED',
            sensorId: null,
            status: 'offline',
            lastSeenAt: null,
            retiredAt: null,
          },
        },
        {
          label: 'Section B simulated weight sensor',
          delegate: 'device',
          key: 'deviceId',
          data: {
            deviceId: ids.deviceWeightB,
            sectionId: ids.sectionB,
            type: 'weight_sensor',
            hardwareAddress: 'SIM-DEMO-B-WEIGHT-SENSOR',
            sensorId: 'SIM-DEMO-SENSOR-B',
            status: 'offline',
            lastSeenAt: null,
            retiredAt: null,
          },
        },
        {
          label: 'Section B simulated overhead LED',
          delegate: 'device',
          key: 'deviceId',
          data: {
            deviceId: ids.deviceLedB,
            sectionId: ids.sectionB,
            type: 'led',
            hardwareAddress: 'SIM-DEMO-B-OVERHEAD-LED',
            sensorId: null,
            status: 'offline',
            lastSeenAt: null,
            retiredAt: null,
          },
        },
      ];

      let created = 0;
      for (const fixture of fixtures) {
        if (await ensureFixture(transaction, fixture)) {
          created += 1;
        }
      }
      return { created, reused: fixtures.length - created };
    }, { maxWait: 10000, timeout: 30000 });

    console.log(`Development seed complete: created ${result.created}, reused ${result.reused} matching fixtures.`);
  } finally {
    await disconnectDatabase();
  }
}

main().catch((error) => {
  const message = (error?.message || String(error)).split(process.env.DATABASE_URL || '\u0000').join('[redacted DATABASE_URL]');
  console.error(`Development seed failed: ${message}`);
  process.exitCode = 1;
});
