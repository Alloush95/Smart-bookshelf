import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { after, before, test } from 'node:test';
import { promisify } from 'node:util';
import {
  connectClient, countApplicationRows, snapshotApplicationRows, testUrlString, verifyTestDatabase,
} from './test-database.js';

const guard = await verifyTestDatabase();
process.env.DATABASE_URL = testUrlString;
const { app } = await import('../../src/app.js');
const { prisma, disconnectDatabase } = await import('../../src/config/database.js');
const runNode = promisify(execFile);
const id = (number) => `20000000-0000-4000-8000-${String(number).padStart(12, '0')}`;
const books = Array.from({ length: 103 }, (_, i) => ({
  bookId: id(i + 1), title: 'Catalog fixture', author: 'Test Author',
}));
Object.assign(books[0], { title: 'Orbital Atlas', author: 'Mira Chen', isbn: '9781234567890' });
Object.assign(books[1], { title: 'Archived Atlas', author: 'Other Author' });
Object.assign(books[2], { title: '100%_Guide\\Index' });
const catalogPath = '/api/v1/books';
const bookPath = (bookId) => `${catalogPath}/${bookId}`;
const copiesPath = (bookId) => `${bookPath(bookId)}/copies`;
const copyListPath = '/api/v1/copies';
const copyPath = (copyId) => `${copyListPath}/${copyId}`;
const copyLocationPath = (copyId) => `${copyPath(copyId)}/location`;
const bookcaseListPath = '/api/v1/bookcases';
const bookcasePath = (bookcaseId) => `${bookcaseListPath}/${bookcaseId}`;
const sectionPath = (sectionId) => `/api/v1/sections/${sectionId}`;
const sectionCopiesPath = (sectionId) => `${sectionPath(sectionId)}/copies`;
const inventoryPaths = [
  catalogPath, bookPath(id(1)), copiesPath(id(1)), copyListPath, copyPath(id(301)),
  bookcaseListPath, bookcasePath(id(201)),
  sectionPath(id(203)), sectionCopiesPath(id(203)), copyLocationPath(id(301)),
];
const measuredAt = '2026-01-02T03:04:05.000Z';
const emptyBookcases = Array.from({ length: 21 }, (_, i) => ({
  bookcaseId: id(401 + i), name: 'Empty test case',
}));
const bookcases = [
  { bookcaseId: id(201), name: 'Catalog test case', location: 'Internal fixture location' },
  { bookcaseId: id(211), name: 'Second test case' },
  ...emptyBookcases,
];
const shelves = [
  { shelfId: id(205), bookcaseId: id(201), shelfNumber: 2 },
  { shelfId: id(202), bookcaseId: id(201), shelfNumber: 1 },
  { shelfId: id(212), bookcaseId: id(211), shelfNumber: 1 },
];
const sections = [
  { sectionId: id(204), shelfId: id(202), position: 2, side: 'right' },
  { sectionId: id(203), shelfId: id(202), position: 1, side: 'left',
    currentWeightGrams: 812.25, weightMeasuredAt: new Date(measuredAt) },
  { sectionId: id(206), shelfId: id(205), position: 1, side: 'left',
    currentWeightGrams: 0, weightMeasuredAt: new Date(measuredAt) },
  { sectionId: id(207), shelfId: id(205), position: 2, side: 'right' },
  { sectionId: id(213), shelfId: id(212), position: 2, side: 'right' },
];
const devices = [
  { deviceId: id(501), sectionId: id(203), type: 'weight_sensor', status: 'online',
    hardwareAddress: 'internal-sensor-501', sensorId: 'internal-source-501', lastSeenAt: new Date(measuredAt) },
  { deviceId: id(502), sectionId: id(203), type: 'weight_sensor', status: 'error',
    hardwareAddress: 'retired-sensor-502', retiredAt: new Date(measuredAt) },
  { deviceId: id(503), sectionId: id(203), type: 'led', status: 'error', hardwareAddress: 'internal-led-503' },
  { deviceId: id(504), sectionId: id(204), type: 'weight_sensor', status: 'offline', hardwareAddress: 'internal-sensor-504' },
  { deviceId: id(505), sectionId: id(204), type: 'led', status: 'online',
    hardwareAddress: 'retired-led-505', retiredAt: new Date(measuredAt) },
];
let server;
let origin;
let fixturesCreated = false;
let originalRows;

async function closeServer(listener) {
  await new Promise((resolve, reject) => listener.close((error) => error ? reject(error) : resolve()));
}

before(async () => {
  await prisma.$transaction(async (tx) => {
    await tx.bookcase.createMany({ data: bookcases });
    await tx.shelf.createMany({ data: shelves });
    await tx.section.createMany({ data: sections });
    await tx.device.createMany({ data: devices });
    await tx.book.createMany({ data: books });
    await tx.bookCopy.createMany({ data: [
      { copyId: id(303), bookId: id(1), sectionId: id(203), status: 'awaiting_borrower_name', registeredWeight: 335.75 },
      { copyId: id(301), bookId: id(1), sectionId: id(203), status: 'available', registeredWeight: 312.4 },
      { copyId: id(302), bookId: id(1), sectionId: id(204), status: 'borrowed', registeredWeight: 315 },
      { copyId: id(304), bookId: id(1), sectionId: id(203), status: 'archived', registeredWeight: 300, archivedAt: new Date('2026-01-01T00:00:00Z') },
      { copyId: id(305), bookId: id(2), sectionId: id(203), status: 'archived', registeredWeight: 300, archivedAt: new Date('2026-01-01T00:00:00Z') },
      { copyId: id(306), bookId: id(4), sectionId: id(204), status: 'available', registeredWeight: 300 },
    ] });
  });
  fixturesCreated = true;
  originalRows = await snapshotApplicationRows(guard);
  server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  origin = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  try {
    try {
      if (server?.listening) await closeServer(server);
      if (originalRows) assert.deepEqual(await snapshotApplicationRows(guard), originalRows);
    } finally {
      if (fixturesCreated) {
        await prisma.$transaction([
          prisma.bookCopy.deleteMany({ where: { copyId: { in: [301, 302, 303, 304, 305, 306].map(id) } } }),
          prisma.book.deleteMany({ where: { bookId: { in: books.map(({ bookId }) => bookId) } } }),
          prisma.device.deleteMany({ where: { deviceId: { in: devices.map(({ deviceId }) => deviceId) } } }),
          prisma.section.deleteMany({ where: { sectionId: { in: sections.map(({ sectionId }) => sectionId) } } }),
          prisma.shelf.deleteMany({ where: { shelfId: { in: shelves.map(({ shelfId }) => shelfId) } } }),
          prisma.bookcase.deleteMany({ where: { bookcaseId: { in: bookcases.map(({ bookcaseId }) => bookcaseId) } } }),
        ]);
      }
    }
    assert.ok(Object.values(await countApplicationRows(guard)).every((count) => count === 0));
  } finally {
    try {
      await disconnectDatabase();
    } finally {
      await guard.end();
    }
  }
});

async function read(path = catalogPath) {
  const response = await fetch(origin + path);
  assert.match(response.headers.get('content-type'), /^application\/json\b/);
  return { status: response.status, body: await response.json() };
}

function assertError(result, status, code) {
  assert.equal(result.status, status);
  assert.deepEqual(Object.keys(result.body), ['error']);
  const { error } = result.body;
  assert.equal(error.code, code);
  assert.equal(typeof error.message, 'string');
  assert.match(error.requestId, /^[\da-f-]{36}$/);
  return error;
}

test('public catalog uses the exact response shape and counts only active copies', async () => {
  const { status, body } = await read(catalogPath + '?limit=3');
  assert.equal(status, 200);
  assert.deepEqual(Object.keys(body), ['items', 'nextCursor']);
  assert.equal(body.items.length, 3);
  assert.equal(typeof body.nextCursor, 'string');
  assert.deepEqual(body.items[0], {
    ...books[0],
    availability: { availableCopies: 1, activeCopies: 3 },
    copies: [
      { copyId: id(301), sectionId: id(203), status: 'available' },
      { copyId: id(302), sectionId: id(204), status: 'borrowed' },
      { copyId: id(303), sectionId: id(203), status: 'awaiting_borrower_name' },
    ],
  });
  for (const index of [1, 2]) {
    assert.deepEqual(body.items[index], {
      ...books[index],
      isbn: null,
      availability: { availableCopies: 0, activeCopies: 0 },
      copies: [],
    });
  }
});

test('search trims whitespace and matches title, author, and ISBN by partial text', async () => {
  for (const q of ['  bItAl  ', 'mIrA cH', '345678']) {
    const result = await read(`${catalogPath}?q=${encodeURIComponent(q)}`);
    assert.equal(result.status, 200);
    assert.deepEqual(result.body.items.map(({ bookId }) => bookId), [id(1)]);
    assert.equal(result.body.nextCursor, null);
  }
});

test('search treats SQL pattern characters literally and returns an empty success for no matches', async () => {
  for (const q of ['%_', '\\Index']) {
    const result = await read(`${catalogPath}?q=${encodeURIComponent(q)}`);
    assert.equal(result.status, 200);
    assert.deepEqual(result.body.items.map(({ bookId }) => bookId), [id(3)]);
  }
  assert.deepEqual(await read(catalogPath + '?q=unmatched-catalog-title'), {
    status: 200, body: { items: [], nextCursor: null },
  });
});

test('catalog defaults to 20 items and accepts the maximum page size of 100', async () => {
  const first = await read();
  assert.equal(first.status, 200);
  assert.equal(first.body.items.length, 20);
  assert.equal(typeof first.body.nextCursor, 'string');
  const maximum = await read(catalogPath + '?limit=100');
  assert.equal(maximum.status, 200);
  assert.equal(maximum.body.items.length, 100);
  assert.equal(typeof maximum.body.nextCursor, 'string');
});

test('cursors traverse pages in a stable order with no duplicates or skipped books', async () => {
  const ids = [];
  let cursor = null;
  for (const expectedSize of [40, 40, 23]) {
    const suffix = cursor ? `&cursor=${encodeURIComponent(cursor)}` : '';
    const { status, body } = await read(catalogPath + '?limit=40' + suffix);
    assert.equal(status, 200);
    assert.equal(body.items.length, expectedSize);
    ids.push(...body.items.map(({ bookId }) => bookId));
    cursor = body.nextCursor;
  }
  assert.equal(cursor, null);
  assert.deepEqual(ids, books.map(({ bookId }) => bookId));
});

test('search cursors preserve the filter and reject reuse with another search', async () => {
  const first = await read(catalogPath + '?q=atlas&limit=1');
  assert.equal(first.status, 200);
  const cursor = first.body.nextCursor;
  assert.equal(typeof cursor, 'string');
  const next = await read(catalogPath + `?q=%20atlas%20&limit=1&cursor=${cursor}`);
  assert.equal(next.status, 200);
  assert.deepEqual(next.body.items.map(({ bookId }) => bookId), [id(2)]);
  assert.equal(next.body.nextCursor, null);
  assertError(await read(catalogPath + `?q=orbital&cursor=${cursor}`), 400, 'VALIDATION_ERROR');
});

test('malformed, repeated, and non-scalar query parameters receive safe validation errors', async () => {
  let previousRequestId;
  for (const query of [
    'limit=0', 'limit=-1', 'limit=1.5', 'limit=foo', 'limit=101', 'limit=',
    'cursor=', 'cursor=invalid%21', `cursor=${'A'.repeat(138)}`,
    'q=atlas&q=other', 'limit=1&limit=2', 'cursor=x&cursor=y',
    'q%5B%5D=atlas', 'limit%5Bx%5D=1', 'cursor%5B%5D=x', 'q=%00',
  ]) {
    const error = assertError(await read(catalogPath + '?' + query), 400, 'VALIDATION_ERROR');
    assert.ok(Array.isArray(error.details));
    assert.notEqual(error.requestId, previousRequestId);
    previousRequestId = error.requestId;
  }
});

test('an unexpected Prisma query failure returns a redacted 500 and a matching diagnostic', async (t) => {
  const diagnostic = t.mock.method(console, 'error', () => {});
  const client = await connectClient(testUrlString);
  try {
    // Hide the relation briefly so a real query fails in the already verified test database.
    await client.query('ALTER TABLE public.books RENAME TO inventory_test_hidden_books');
    try {
      for (const [index, path] of inventoryPaths.entries()) {
        const error = assertError(await read(path), 500, 'INTERNAL_ERROR');
        assert.deepEqual(Object.keys(error), ['code', 'message', 'requestId']);
        assert.equal(error.message, 'An unexpected error occurred.');
        assert.deepEqual(diagnostic.mock.calls[index]?.arguments, [
          JSON.stringify({ code: error.code, requestId: error.requestId }),
        ]);
      }
    } finally {
      await client.query('ALTER TABLE public.inventory_test_hidden_books RENAME TO books');
    }
  } finally {
    await client.end();
  }
});

test('a refused PostgreSQL connection returns a redacted 503', async () => {
  const socket = createServer().listen(0, '127.0.0.1');
  await once(socket, 'listening');
  const url = new URL(testUrlString);
  url.port = String(socket.address().port);
  await closeServer(socket);
  const result = await runNode(process.execPath, ['--input-type=module', '-e', `
    import { once } from 'node:events';
    import { app } from './src/app.js';
    import { disconnectDatabase } from './src/config/database.js';
    const http = app.listen(0, '127.0.0.1');
    await once(http, 'listening');
    try {
      const results = [];
      for (const [path, method] of JSON.parse(process.argv[1])) {
        const response = await fetch('http://127.0.0.1:' + http.address().port + path, { method });
        results.push({ status: response.status, body: await response.json() });
      }
      console.log(JSON.stringify(results));
    } finally {
      http.close();
      await disconnectDatabase();
    }
  `, JSON.stringify([...inventoryPaths.map((path) => [path, 'GET']), [copyPath(id(301)) + '/locate', 'POST']])], {
    env: { ...process.env, DATABASE_URL: url.toString() }, timeout: 15_000,
  });
  const responses = JSON.parse(result.stdout);
  const diagnostics = result.stderr.trim().split('\n').map((line) => JSON.parse(line));
  assert.equal(responses.length, inventoryPaths.length + 1);
  for (const response of responses) {
    const error = assertError(response, 503, 'SERVICE_UNAVAILABLE');
    assert.deepEqual(Object.keys(error), ['code', 'message', 'requestId']);
    assert.equal(error.message, 'The database is temporarily unavailable.');
  }
  assert.deepEqual(diagnostics, responses.map(({ body: { error: { code, requestId } } }) => ({ code, requestId })));
});

test('detail query handling preserves current compatibility', async () => {
  for (const path of [bookPath(id(1)), copyPath(id(301)), bookcasePath(id(201)), copyLocationPath(id(301))]) {
    assert.deepEqual(await read(path + '?unexpected=1&unexpected=2'), await read(path));
  }
  assertError(await read(sectionPath(id(203)) + '?unexpected=1'), 400, 'VALIDATION_ERROR');
});

test('all inventory reads preserve fixture values and row counts', async () => {
  const before = await snapshotApplicationRows(guard);
  for (const path of inventoryPaths) assert.equal((await read(path)).status, 200);
  assert.deepEqual(await snapshotApplicationRows(guard), before);
});

test('a concurrent suite cannot acquire the database guard', async () => {
  await assert.rejects(verifyTestDatabase(), /Another integration suite is using this test database/);
});

test('public book details return only metadata, including a null ISBN without active copies', async () => {
  assert.deepEqual(await read(bookPath(id(1))), { status: 200, body: books[0] });
  assert.deepEqual(await read(bookPath(id(2))), {
    status: 200, body: { ...books[1], isbn: null },
  });
});

test('book reads distinguish malformed IDs and missing books', async () => {
  for (const path of [bookPath, copiesPath]) {
    const invalid = assertError(await read(path('not-a-uuid')), 400, 'VALIDATION_ERROR');
    assert.deepEqual(invalid.details, [{ field: 'bookId', issue: 'must be a UUID' }]);
    assertError(await read(path('%E0%A4%A')), 400, 'VALIDATION_ERROR');
    const missing = assertError(await read(path(id(999))), 404, 'BOOK_NOT_FOUND');
    assert.deepEqual(Object.keys(missing), ['code', 'message', 'requestId']);
  }
});

test('public book copies return only active copies for that book in the documented format', async () => {
  const { status, body } = await read(copiesPath(id(1)));
  assert.equal(status, 200);
  const { bookId, ...book } = books[0];
  const expectedCopies = [
    { copyId: id(301), sectionId: id(203), status: 'available', registeredWeight: 312.4 },
    { copyId: id(302), sectionId: id(204), status: 'borrowed', registeredWeight: 315 },
    { copyId: id(303), sectionId: id(203), status: 'awaiting_borrower_name', registeredWeight: 335.75 },
  ];
  assert.deepEqual(body, {
    items: expectedCopies.map((copy) => ({
      ...copy,
      bookId,
      book,
      archive: { archivedAt: null, archivedByAdminId: null, reason: null },
      section: {
        bookcaseId: id(201),
        bookcaseName: 'Catalog test case',
        shelfNumber: 1,
        side: copy.sectionId === id(203) ? 'left' : 'right',
        currentWeightGrams: copy.sectionId === id(203) ? 812.25 : null,
        weightMeasuredAt: copy.sectionId === id(203) ? measuredAt : null,
      },
    })),
    nextCursor: null,
  });
  assert.deepEqual((await read(copiesPath(id(4)))).body.items.map(({ copyId }) => copyId), [id(306)]);
});

test('existing books with archived-only or no copies return an empty collection', async () => {
  for (const bookId of [id(2), id(3)]) {
    assert.deepEqual(await read(copiesPath(bookId)), {
      status: 200, body: { items: [], nextCursor: null },
    });
  }
});

test('book-copy pagination is stable and cursors are specific to the book and resource', async () => {
  const path = copiesPath(id(1));
  const first = await read(path + '?limit=1');
  assert.equal(first.status, 200);
  assert.deepEqual(first.body.items.map(({ copyId }) => copyId), [id(301)]);
  const cursor = first.body.nextCursor;
  assert.equal(typeof cursor, 'string');
  const next = await read(path + `?limit=2&cursor=${cursor}`);
  assert.equal(next.status, 200);
  assert.deepEqual(next.body.items.map(({ copyId }) => copyId), [id(302), id(303)]);
  assert.equal(next.body.nextCursor, null);
  assertError(await read(copiesPath(id(4)) + '?cursor=' + cursor), 400, 'VALIDATION_ERROR');
  assertError(await read(catalogPath + '?cursor=' + cursor), 400, 'VALIDATION_ERROR');
  const catalog = await read(catalogPath + '?limit=1');
  assertError(await read(path + '?cursor=' + catalog.body.nextCursor), 400, 'VALIDATION_ERROR');
  for (const query of ['limit=0', 'limit=101', 'cursor=invalid%21', 'limit=1&limit=2', 'cursor=x&cursor=y']) {
    assertError(await read(path + '?' + query), 400, 'VALIDATION_ERROR');
  }
});

test('public copies support individual and combined filters', async () => {
  for (const [filters, expected] of [
    ['', [301, 302, 303, 306]],
    [`bookId=${id(1)}`, [301, 302, 303]],
    [`sectionId=${id(204)}`, [302, 306]],
    ['status=available', [301, 306]],
    ['status=borrowed', [302]],
    ['status=awaiting_borrower_name', [303]],
    [`bookId=${id(1)}&sectionId=${id(203)}&status=awaiting_borrower_name`, [303]],
    [`bookId=${id(1)}&sectionId=${id(204)}&status=available`, []],
    [`bookId=${id(999)}`, []],
    [`sectionId=${id(999)}`, []],
  ]) {
    const result = await read(copyListPath + (filters ? '?' + filters : ''));
    assert.equal(result.status, 200);
    assert.deepEqual(result.body.items.map(({ copyId }) => copyId), expected.map(id));
    assert.equal(result.body.nextCursor, null);
  }
});

test('copy details agree with the documented public list item and retain assigned sections', async () => {
  const nested = await read(copiesPath(id(1)));
  const list = await read(copyListPath + `?bookId=${id(1)}`);
  assert.deepEqual(list, nested);
  for (const copy of list.body.items) {
    assert.deepEqual(await read(copyPath(copy.copyId)), { status: 200, body: copy });
  }
  const borrowed = await read(copyPath(id(302)));
  assert.equal(borrowed.body.status, 'borrowed');
  assert.equal(borrowed.body.sectionId, id(204));
  assert.equal(borrowed.body.section.currentWeightGrams, null);
  assert.equal(borrowed.body.section.weightMeasuredAt, null);
});

test('public copy reads hide archived copies', async () => {
  for (const query of ['status=archived', `bookId=${id(2)}`]) {
    assert.deepEqual(await read(copyListPath + '?' + query), {
      status: 200, body: { items: [], nextCursor: null },
    });
  }
  for (const copyId of [id(304), id(305), id(999)]) {
    const error = assertError(await read(copyPath(copyId)), 404, 'COPY_NOT_FOUND');
    assert.deepEqual(Object.keys(error), ['code', 'message', 'requestId']);
  }
});

test('copy-list cursors keep their normalized filters and cannot cross resources', async () => {
  const filters = `bookId=${id(1)}&sectionId=${id(203)}`;
  const first = await read(copyListPath + `?${filters}&limit=1`);
  assert.equal(first.status, 200);
  assert.deepEqual(first.body.items.map(({ copyId }) => copyId), [id(301)]);
  const cursor = first.body.nextCursor;
  assert.equal(typeof cursor, 'string');
  const next = await read(copyListPath + `?sectionId=${id(203)}&bookId=${id(1)}&cursor=${cursor}&limit=100`);
  assert.equal(next.status, 200);
  assert.deepEqual(next.body.items.map(({ copyId }) => copyId), [id(303)]);
  assert.equal(next.body.nextCursor, null);
  for (const changed of [
    `bookId=${id(4)}&sectionId=${id(203)}`,
    `bookId=${id(1)}&sectionId=${id(204)}`,
    `${filters}&status=available`,
    `bookId=${id(1)}`,
  ]) {
    assertError(await read(copyListPath + `?${changed}&cursor=${cursor}`), 400, 'VALIDATION_ERROR');
  }
  for (const path of [catalogPath, copiesPath(id(1))]) {
    assertError(await read(path + '?cursor=' + cursor), 400, 'VALIDATION_ERROR');
    const other = await read(path + '?limit=1');
    assertError(await read(copyListPath + '?cursor=' + other.body.nextCursor), 400, 'VALIDATION_ERROR');
  }
});

test('copy reads return safe validation errors for malformed IDs, status, and page parameters', async () => {
  for (const [query, field] of [
    ['bookId=not-a-uuid', 'bookId'], ['sectionId=', 'sectionId'], ['status=unknown', 'status'],
    ['status=available&status=borrowed', 'status'], ['limit=0', 'limit'], ['limit=101', 'limit'],
    ['cursor=invalid%21', 'cursor'], ['cursor=x&cursor=y', 'cursor'],
  ]) {
    const error = assertError(await read(copyListPath + '?' + query), 400, 'VALIDATION_ERROR');
    assert.equal(error.details[0].field, field);
  }
  const invalid = assertError(await read(copyPath('not-a-uuid')), 400, 'VALIDATION_ERROR');
  assert.equal(invalid.details[0].field, 'copyId');
  assertError(await read(copyPath('%E0%A4%A')), 400, 'VALIDATION_ERROR');
});

test('public bookcase list returns the ordered recorded hierarchy and active copy summaries', async () => {
  const { status, body } = await read(bookcaseListPath + '?limit=100');
  assert.equal(status, 200);
  assert.equal(body.items.length, 23);
  assert.equal(body.nextCursor, null);
  assert.deepEqual(body.items[0], {
    bookcaseId: id(201),
    name: 'Catalog test case',
    shelves: [
      {
        shelfId: id(202),
        shelfNumber: 1,
        sections: [
          {
            sectionId: id(203), position: 1, side: 'left', currentWeightGrams: 812.25,
            weightMeasuredAt: measuredAt,
            copies: [
              { copyId: id(301), bookId: id(1), title: 'Orbital Atlas', status: 'available' },
              { copyId: id(303), bookId: id(1), title: 'Orbital Atlas', status: 'awaiting_borrower_name' },
            ],
          },
          {
            sectionId: id(204), position: 2, side: 'right', currentWeightGrams: null, weightMeasuredAt: null,
            copies: [
              { copyId: id(302), bookId: id(1), title: 'Orbital Atlas', status: 'borrowed' },
              { copyId: id(306), bookId: id(4), title: 'Catalog fixture', status: 'available' },
            ],
          },
        ],
      },
      {
        shelfId: id(205), shelfNumber: 2,
        sections: [
          { sectionId: id(206), position: 1, side: 'left', currentWeightGrams: 0, weightMeasuredAt: measuredAt, copies: [] },
          { sectionId: id(207), position: 2, side: 'right', currentWeightGrams: null, weightMeasuredAt: null, copies: [] },
        ],
      },
    ],
  });
  assert.deepEqual(body.items[1], {
    bookcaseId: id(211), name: 'Second test case',
    shelves: [{
      shelfId: id(212), shelfNumber: 1,
      sections: [{ sectionId: id(213), position: 2, side: 'right', currentWeightGrams: null, weightMeasuredAt: null, copies: [] }],
    }],
  });
});

test('bookcase detail matches the list item and preserves empty shelves', async () => {
  const list = await read(bookcaseListPath);
  for (const bookcase of list.body.items.slice(0, 3)) {
    assert.deepEqual(await read(bookcasePath(bookcase.bookcaseId)), { status: 200, body: bookcase });
  }
  assert.deepEqual(await read(bookcasePath(id(401))), {
    status: 200, body: { bookcaseId: id(401), name: 'Empty test case', shelves: [] },
  });
});

test('bookcase pages use the default limit and resource-specific cursors without gaps', async () => {
  const first = await read(bookcaseListPath);
  assert.equal(first.status, 200);
  assert.equal(first.body.items.length, 20);
  const cursor = first.body.nextCursor;
  assert.equal(typeof cursor, 'string');
  const next = await read(bookcaseListPath + '?cursor=' + cursor);
  assert.equal(next.status, 200);
  assert.equal(next.body.items.length, 3);
  assert.equal(next.body.nextCursor, null);
  assert.deepEqual(
    [...first.body.items, ...next.body.items].map(({ bookcaseId }) => bookcaseId),
    bookcases.map(({ bookcaseId }) => bookcaseId),
  );
  assertError(await read(copyListPath + '?cursor=' + cursor), 400, 'VALIDATION_ERROR');
  const copies = await read(copyListPath + '?limit=1');
  assertError(await read(bookcaseListPath + '?cursor=' + copies.body.nextCursor), 400, 'VALIDATION_ERROR');
});

test('bookcase reads use shared validation and missing-resource errors', async () => {
  for (const query of ['limit=0', 'limit=101', 'limit=1&limit=2', 'cursor=invalid%21', 'cursor=x&cursor=y']) {
    assertError(await read(bookcaseListPath + '?' + query), 400, 'VALIDATION_ERROR');
  }
  const invalid = assertError(await read(bookcasePath('not-a-uuid')), 400, 'VALIDATION_ERROR');
  assert.deepEqual(invalid.details, [{ field: 'bookcaseId', issue: 'must be a UUID' }]);
  assertError(await read(bookcasePath('%E0%A4%A')), 400, 'VALIDATION_ERROR');
  const missing = assertError(await read(bookcasePath(id(999))), 404, 'BOOKCASE_NOT_FOUND');
  assert.deepEqual(Object.keys(missing), ['code', 'message', 'requestId']);
});

test('public section details match the hierarchy and expose recorded and effective device status', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse(measuredAt) + 31_000 });
  const { body: bookcase } = await read(bookcasePath(id(201)));
  const [left, right] = bookcase.shelves[0].sections;
  const parent = {
    bookcase: { bookcaseId: id(201), name: 'Catalog test case' },
    shelf: { shelfId: id(202), shelfNumber: 1 },
  };
  assert.deepEqual(await read(sectionPath(id(203))), {
    status: 200,
    body: {
      ...left,
      ...parent,
      devices: {
        weightSensor: { status: 'online', effectiveStatus: 'offline', lastSeenAt: measuredAt },
        led: { status: 'error', effectiveStatus: 'offline', lastSeenAt: null },
      },
    },
  });
  assert.deepEqual(await read(sectionPath(id(204))), {
    status: 200,
    body: {
      ...right,
      ...parent,
      devices: { weightSensor: { status: 'offline', effectiveStatus: 'offline', lastSeenAt: null }, led: null },
    },
  });
});

test('empty sections preserve actual zero and unknown measurements and missing devices', async () => {
  for (const [sectionId, position, side, weight, timestamp] of [
    [id(206), 1, 'left', 0, measuredAt],
    [id(207), 2, 'right', null, null],
  ]) {
    assert.deepEqual(await read(sectionPath(sectionId)), {
      status: 200,
      body: {
        sectionId, position, side, currentWeightGrams: weight, weightMeasuredAt: timestamp, copies: [],
        bookcase: { bookcaseId: id(201), name: 'Catalog test case' },
        shelf: { shelfId: id(205), shelfNumber: 2 },
        devices: { weightSensor: null, led: null },
      },
    });
    assert.deepEqual(await read(sectionCopiesPath(sectionId)), {
      status: 200, body: { items: [], nextCursor: null },
    });
  }
});

test('section copy lists reuse the public copy shape for active assignments only', async () => {
  for (const [sectionId, expected] of [[id(203), [301, 303]], [id(204), [302, 306]]]) {
    const result = await read(sectionCopiesPath(sectionId));
    assert.equal(result.status, 200);
    assert.deepEqual(result.body.items.map(({ copyId }) => copyId), expected.map(id));
    assert.deepEqual(result, await read(copyListPath + '?sectionId=' + sectionId));
  }
});

test('section-copy pagination preserves order and rejects cursors from other sections or routes', async () => {
  const path = sectionCopiesPath(id(203));
  const first = await read(path + '?limit=1');
  assert.equal(first.status, 200);
  assert.deepEqual(first.body.items.map(({ copyId }) => copyId), [id(301)]);
  const cursor = first.body.nextCursor;
  assert.equal(typeof cursor, 'string');
  const next = await read(path + '?limit=100&cursor=' + cursor);
  assert.equal(next.status, 200);
  assert.deepEqual(next.body.items.map(({ copyId }) => copyId), [id(303)]);
  assert.equal(next.body.nextCursor, null);
  assertError(await read(sectionCopiesPath(id(204)) + '?cursor=' + cursor), 400, 'VALIDATION_ERROR');
  assertError(await read(copyListPath + '?cursor=' + cursor), 400, 'VALIDATION_ERROR');
  const copies = await read(copyListPath + '?limit=1');
  assertError(await read(path + '?cursor=' + copies.body.nextCursor), 400, 'VALIDATION_ERROR');
});

test('section reads use shared validation and missing-resource errors', async () => {
  for (const path of [sectionPath, sectionCopiesPath]) {
    const invalid = assertError(await read(path('not-a-uuid')), 400, 'VALIDATION_ERROR');
    assert.deepEqual(invalid.details, [{ field: 'sectionId', issue: 'must be a UUID' }]);
    assertError(await read(path('%E0%A4%A')), 400, 'VALIDATION_ERROR');
    const missing = assertError(await read(path(id(999))), 404, 'SECTION_NOT_FOUND');
    assert.deepEqual(Object.keys(missing), ['code', 'message', 'requestId']);
  }
  assertError(await read(sectionPath(id(203)) + '?limit=1'), 400, 'VALIDATION_ERROR');
  for (const query of ['limit=0', 'limit=101', 'limit=1&limit=2', 'cursor=invalid%21', 'cursor=x&cursor=y', 'status=available']) {
    assertError(await read(sectionCopiesPath(id(203)) + '?' + query), 400, 'VALIDATION_ERROR');
  }
});

test('public copy location returns the assigned section and ignores section and device timestamps', async () => {
  const { body: section } = await read(sectionPath(id(203)));
  assert.equal(section.currentWeightGrams, 812.25);
  assert.equal(section.weightMeasuredAt, measuredAt);
  assert.equal(section.devices.weightSensor.lastSeenAt, measuredAt);
  assert.deepEqual(await read(copyLocationPath(id(301))), {
    status: 200,
    body: { copyId: id(301), book: books[0], sectionId: id(203), status: 'available', lastVerifiedAt: null },
  });
});

test('borrowed and pending copies retain their assignment and status with unknown verification', async () => {
  for (const [copyId, sectionId, status] of [
    [id(302), id(204), 'borrowed'],
    [id(303), id(203), 'awaiting_borrower_name'],
  ]) {
    assert.deepEqual(await read(copyLocationPath(copyId)), {
      status: 200, body: { copyId, book: books[0], sectionId, status, lastVerifiedAt: null },
    });
  }
});

test('copy location preserves a null ISBN', async () => {
  assert.deepEqual(await read(copyLocationPath(id(306))), {
    status: 200,
    body: {
      copyId: id(306), book: { ...books[3], isbn: null }, sectionId: id(204),
      status: 'available', lastVerifiedAt: null,
    },
  });
});

test('copy location uses the shared error shape for invalid, missing, and archived copies', async () => {
  const invalid = assertError(await read(copyLocationPath('not-a-uuid')), 400, 'VALIDATION_ERROR');
  assert.deepEqual(invalid.details, [{ field: 'copyId', issue: 'must be a UUID' }]);
  assertError(await read(copyLocationPath('%E0%A4%A')), 400, 'VALIDATION_ERROR');

  const archived = assertError(await read(copyLocationPath(id(304))), 404, 'COPY_NOT_FOUND');
  const missing = assertError(await read(copyLocationPath(id(999))), 404, 'COPY_NOT_FOUND');
  assert.deepEqual(Object.keys(archived), ['code', 'message', 'requestId']);
  assert.deepEqual(Object.keys(missing), Object.keys(archived));
  assert.equal(archived.message, missing.message);
  assert.notEqual(archived.requestId, missing.requestId);
});

test('health still responds and later inventory routes remain absent', async () => {
  assert.deepEqual(await read('/api/health'), {
    status: 200, body: { status: 'ok', message: 'Backend is running' },
  });
  assert.equal((await fetch(origin + sectionPath(id(203)) + '/led', { method: 'POST' })).status, 404);
});
