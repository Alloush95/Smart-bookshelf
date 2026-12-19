import assert from 'node:assert/strict';
import test from 'node:test';
import { createBackendApi } from '../software/frontend/src/backendApi.js';

const section = {
  bookcaseId: 'case-uuid',
  bookcaseName: 'Bookcase A',
  shelfNumber: 1,
  side: 'left',
  currentWeightGrams: 846.2,
  weightMeasuredAt: '2026-12-10T12:00:00Z',
};
const copy = {
  copyId: 'copy-uuid',
  bookId: 'book-uuid',
  book: { title: 'The Left Hand of Darkness', author: 'Ursula K. Le Guin', isbn: '9780441478125' },
  sectionId: 'section-a-uuid',
  registeredWeight: 312.4,
  status: 'awaiting_borrower_name',
  section,
};
const loan = {
  type: 'borrowing',
  borrowingId: 'borrowing-uuid',
  copyId: copy.copyId,
  book: copy.book,
  removedAt: '2026-12-10T12:00:02Z',
  confirmedAt: null,
  returnedAt: null,
  lifecycleStatus: 'awaiting_borrower_name',
};
const candidate = {
  type: 'weight_event',
  weightEventId: 'weight-event-uuid',
  sectionId: copy.sectionId,
  direction: 'removal',
  resolutionStatus: 'awaiting_candidate_selection',
  candidateCombinations: [[{ copyId: copy.copyId, title: copy.book.title }]],
};
const items = (value, nextCursor = null) => Response.json({ items: value, nextCursor });
const noContent = () => new Response(null, { status: 204 });

function fixture() {
  const calls = [];
  const routes = new Map([
    ['GET /books', () => items([])],
    [
      'GET /copies/copy-uuid/location',
      () => Response.json({ sectionId: copy.sectionId, status: 'available' }),
    ],
    [
      'GET /sections/section-a-uuid',
      () => Response.json({ devices: { led: { effectiveStatus: 'online' } } }),
    ],
    ['GET /copies', () => items([copy], 'page/2')],
    ['GET /copies?cursor=page%2F2', () => items([{ ...copy, copyId: 'archive-uuid', status: 'archived' }])],
    [
      'GET /bookcases',
      () =>
        items([
          {
            bookcaseId: section.bookcaseId,
            name: section.bookcaseName,
            shelves: [
              {
                shelfId: 'shelf-uuid',
                shelfNumber: 1,
                sections: [{ sectionId: copy.sectionId, side: 'left', currentWeightGrams: 846.2 }],
              },
            ],
          },
        ]),
    ],
    ['GET /borrowings/pending', () => items([loan, candidate])],
    ['GET /borrowings/history', () => items([loan])],
    ['POST /admin/auth/login', () => Response.json({ accessToken: 'fixture-token' })],
    [
      'GET /admin/devices?lifecycle=all',
      () => items([{ deviceId: 'sensor_01', sectionId: copy.sectionId, status: 'online' }]),
    ],
    ['GET /admin/me', () => Response.json({ isActive: true, email: 'admin@example.test' })],
    ['GET /admin/dashboard', () => Response.json({ devices: { offline: 2 } })],
    ['GET /admin/weight-events', () => items([])],
  ]);
  const api = createBackendApi({
    fetcher(path, options) {
      assert.ok(path.startsWith('/api/v1/'), path);
      const key = `${options.method} ${path.slice('/api/v1'.length)}`;
      calls.push({ key, headers: options.headers, body: options.body && JSON.parse(options.body) });
      return (
        routes.get(key)?.() ?? Response.json({ error: { message: 'Unexpected request' } }, { status: 404 })
      );
    },
  });
  return { api, calls, routes };
}

test('loads paginated inventory and distinguishes pending names from weight events', async () => {
  const { api, calls, routes } = fixture();
  await api.refresh();
  const data = api.getSnapshot();
  assert.equal(data.ready, true);
  assert.equal(data.books.length, 1);
  assert.equal(data.books[0].copy_id, 'copy-uuid');
  assert.equal(data.books[0].weight_g, 312.4);
  assert.equal(data.sections[0].bookcase_id, 'case-uuid');
  assert.equal(data.sections[0].side, 'A');
  assert.equal(data.pending[0].location.section_id, 'section-a-uuid');
  assert.equal(data.weightEvents[0].weightEventId, 'weight-event-uuid');
  assert.ok(calls.some(({ key }) => key === 'GET /copies?cursor=page%2F2'));
  routes.set(
    'GET /copies',
    () => new Response('<html></html>', { headers: { 'Content-Type': 'text/html' } }),
  );
  await api.refresh();
  assert.equal(api.getSnapshot().books[0].title, copy.book.title);
  assert.match(api.getSnapshot().error, /Expected JSON/);
});

test('locates by copy ID, submits candidate IDs, and confirms a name on an existing loan', async () => {
  const { api, calls, routes } = fixture();
  routes.set('POST /copies/copy-uuid/locate', () => Response.json({ status: 'queued' }, { status: 202 }));
  routes.set('POST /weight-events/weight-event-uuid/select-copies', () =>
    Response.json({ resolutionStatus: 'resolved' }, { status: 201 }),
  );
  routes.set('POST /borrowings/borrowing-uuid/confirm', () => {
    routes.set('GET /borrowings/pending', () => items([]));
    routes.set('GET /borrowings/history', () => items([{ ...loan, borrowerName: 'Alex' }]));
    return Response.json({ ...loan, borrowerName: 'Alex' });
  });
  assert.match(await api.locate(copy.copyId), /queued/);
  await api.selectCopies(candidate.weightEventId, [copy.copyId]);
  await assert.rejects(
    api.confirmBorrowing(loan.borrowingId, { borrower_name: '  ' }),
    /Enter a borrower name/,
  );
  await api.confirmBorrowing(loan.borrowingId, { borrower_name: ' Alex ' });
  assert.deepEqual(api.getSnapshot().pending, []);
  assert.equal(api.getSnapshot().borrowings[0].borrower_name, 'Alex');
  assert.deepEqual(
    calls.filter(({ key }) => key.startsWith('POST')).map(({ key, body }) => [key, body]),
    [
      ['POST /copies/copy-uuid/locate', undefined],
      ['POST /weight-events/weight-event-uuid/select-copies', { copyIds: ['copy-uuid'] }],
      ['POST /borrowings/borrowing-uuid/confirm', { borrowerName: 'Alex' }],
    ],
  );
});

test('uses the protected measured registration lifecycle without sending a weight', async () => {
  const { api, calls, routes } = fixture();
  const id = 'registration-uuid';
  routes.set('POST /admin/sections/section-a-uuid/registrations', () =>
    Response.json(
      { registrationId: id, state: 'awaiting_baseline', beforeWeightGrams: null },
      { status: 201 },
    ),
  );
  routes.set('POST /admin/registrations/registration-uuid/complete', () =>
    Response.json({ state: 'awaiting_stable_reading' }, { status: 202 }),
  );
  routes.set('GET /admin/registrations/registration-uuid', () =>
    Response.json({
      registrationId: id,
      state: 'completed',
      copyId: 'new-copy',
    }),
  );
  routes.set('POST /copies/copy-uuid/archive', () =>
    Response.json({ error: { code: 'ADMIN_AUTH_REQUIRED', message: 'Expired token' } }, { status: 401 }),
  );
  routes.set('PATCH /books/book-uuid', noContent);
  routes.set('PATCH /copies/copy-uuid', noContent);

  await assert.rejects(api.archiveCopy(copy.copyId, 'Damaged'), /Sign in/);
  await api.login({ email: 'admin@example.test', access_code: 'fixture-code' });
  assert.equal(api.getSnapshot().devices[0].status, 'online');
  const registration = await api.startRegistration(copy.sectionId, {
    bookId: copy.bookId,
    physicalInventoryConfirmed: true,
  });
  assert.equal(registration.state, 'awaiting_baseline');
  for (const action of ['capture_before', 'placed', 'finalize']) await api.completeRegistration(id, action);
  assert.deepEqual(
    calls.filter(({ key }) => key.endsWith('/complete')).map(({ body }) => body),
    [{ action: 'capture_before' }, { action: 'placed' }, { action: 'finalize' }],
  );
  assert.equal((await api.getRegistration(id)).copyId, 'new-copy');
  const start = calls.find(({ key }) => key === 'POST /admin/sections/section-a-uuid/registrations');
  assert.deepEqual(start.body, { bookId: 'book-uuid', physicalInventoryConfirmed: true });
  assert.equal(start.headers.Authorization, 'Bearer fixture-token');
  assert.equal(calls.find(({ key }) => key === 'GET /copies').headers.Authorization, undefined);
  assert.deepEqual(calls.find(({ key }) => key === 'POST /admin/auth/login').body, {
    email: 'admin@example.test',
    password: 'fixture-code',
  });
  await api.saveCopy(copy.copyId, {
    book_id: copy.bookId,
    section_id: 'section-b-uuid',
    title: 'New title',
    author: 'Author',
    isbn: '',
    updateMetadata: true,
    moveCopy: true,
  });
  assert.deepEqual(calls.find(({ key }) => key === 'PATCH /copies/copy-uuid').body, {
    sectionId: 'section-b-uuid',
  });
  await assert.rejects(api.archiveCopy(copy.copyId, 'Damaged'), /Session expired/);
  assert.equal(api.getSnapshot().admin, false);
  assert.deepEqual(api.getSnapshot().devices, []);
});

test('reconnect and a burst during an active read trigger one trailing refresh', async () => {
  const { api, calls } = fixture();
  let stream;
  class Stream {
    constructor(url) {
      assert.equal(url, '/api/v1/events');
      stream = this;
    }
    addEventListener(name, listener) {
      this[name] = listener;
    }
    close() {
      this.closed = true;
    }
  }
  const close = api.connect(Stream);
  stream.onopen();
  stream['copy.returned']();
  stream['borrowing.pending']();
  await api.refresh();
  assert.equal(calls.filter(({ key }) => key === 'GET /copies').length, 2);
  stream.onerror();
  assert.equal(api.getSnapshot().connected, false);
  close();
  assert.equal(stream.closed, true);
});

test('offline LED gives directions without a POST and invalid borrower names stay local', async () => {
  const { api, calls, routes } = fixture();
  routes.set('GET /sections/section-a-uuid', () =>
    Response.json({
      devices: { led: null },
      bookcase: { name: 'East' },
      shelf: { shelfNumber: 4 },
      side: 'left',
    }),
  );
  assert.match(await api.locate(copy.copyId), /East · Shelf 4/);
  await assert.rejects(api.confirmBorrowing('loan', { borrower_name: 'a'.repeat(121) }));
  assert.ok(calls.every(({ key }) => key.startsWith('GET')));
});

test('shelf creation, archive and registration cancellation send the required fields', async () => {
  const { api, calls, routes } = fixture();
  await api.login({ email: 'admin@example.test', access_code: 'fixture' });
  assert.equal(api.getSnapshot().dashboard.devices.offline, 2);
  routes.set('POST /bookcases/case/shelves', () => Response.json({ shelfNumber: 3 }));
  routes.set('POST /copies/item/archive', () => Response.json({ status: 'archived' }));
  routes.set('POST /admin/registrations/reg/cancel', () => Response.json({ state: 'failed' }));
  assert.throws(() => api.startRegistration('section', { bookId: 'title' }), /Verify/);
  await api.createShelf('case', 3);
  await api.archiveCopy('item', ' Damaged ');
  await api.cancelRegistration('reg', 'sensor_failure');
  assert.deepEqual(
    calls
      .filter(({ key }) => key.startsWith('POST'))
      .slice(1)
      .map(({ body }) => body),
    [{ shelfNumber: 3 }, { reason: 'Damaged' }, { reason: 'sensor_failure' }],
  );
});

import { capacityValue, reconciliationProof } from '../software/frontend/src/sectionProof.js';

test('capacity uses plain positive decimal grams with at most three decimals', () => {
  assert.equal(capacityValue('3000.125'), 3000.125);
  for (const invalid of ['0', '-1', '+3', '2e3', '1.2345', '1000000000'])
    assert.throws(() => capacityValue(invalid));
});

test('reconciliation requires the complete verified set and uses the correct token', async () => {
  const preview = {
    eligible: true,
    snapshotToken: 'final',
    inventorySnapshotToken: 'inventory',
    inventoryConfirmationMode: 'ids',
    reading: { readingId: 'r' },
    readingsToReview: [{ readingId: 'previous' }],
    inventory: [
      { copyId: 'a', status: 'available' },
      { copyId: 'b', status: 'borrowed' },
    ],
  };
  await assert.rejects(reconciliationProof(preview, []));
  await assert.rejects(reconciliationProof(preview, ['a', 'b']));
  await assert.rejects(reconciliationProof({ ...preview, eligible: false }, ['a']));
  assert.deepEqual(await reconciliationProof(preview, ['a']), {
    snapshotToken: 'final',
    readingId: 'r',
    reviewedReadingIds: ['previous'],
    physicalInventoryConfirmed: true,
    presentCopyIds: ['a'],
  });
  const result = await reconciliationProof({ ...preview, inventoryConfirmationMode: 'digest' }, ['a']);
  assert.equal(result.inventorySnapshotToken, 'inventory');
  assert.equal(result.presentCopyDigest, 'ca978112ca1bbdcafac231b39a23dc4da786eff8147c4e72b9807785afee48bb');
  assert.equal(result.presentCopyIds, undefined);
});

test('preview rejects a changed inventory snapshot and retirement has no body', async () => {
  const { api, routes, calls } = fixture();
  await api.login({ email: 'admin@example.test', access_code: 'test' });
  const page = (token, cursor) =>
    Response.json({
      inventorySnapshotToken: token,
      assignedCopyCount: 2,
      inventoryPage: { items: [{ copyId: cursor ? 'a' : 'b' }], nextCursor: cursor },
    });
  routes.set('GET /admin/sections/one/reconciliation', () => page('first', 'next/2'));
  routes.set('GET /admin/sections/one/reconciliation?inventoryCursor=next%2F2', () => page('changed', null));
  await assert.rejects(api.preview('one'), /Inventory changed/);
  routes.set('GET /admin/sections/one/reconciliation?inventoryCursor=next%2F2', () => page('first', null));
  assert.equal((await api.preview('one')).inventory.length, 2);
  routes.set('DELETE /admin/devices/led', noContent);
  await api.retireDevice('led');
  const removal = calls.find(({ key }) => key.startsWith('DELETE'));
  assert.equal(removal.body, undefined);
  assert.equal(removal.headers.Authorization, 'Bearer fixture-token');
});

import { selectionDecision, correctionProof } from '../software/frontend/src/sectionProof.js';

test('administrator return selection only permits a whole original-section offer with confirmation', () => {
  const event = {
    sectionId: 'home',
    direction: 'return',
    resolutionStatus: 'awaiting_admin_resolution',
    candidateCombinations: [
      [
        { copyId: 'a', originalSectionId: 'home' },
        { copyId: 'b', originalSectionId: 'home' },
      ],
      [{ copyId: 'c', originalSectionId: 'elsewhere' }],
    ],
  };
  assert.throws(() => selectionDecision(event, 0, false));
  assert.throws(() => selectionDecision(event, 1, true));
  assert.throws(() => selectionDecision(event, 2, true));
  assert.deepEqual(selectionDecision(event, 0, true), {
    action: 'select_return',
    copyIds: ['a', 'b'],
    physicalReturnConfirmed: true,
  });
});

test('loan proof requires the target, original open loan, hold and complete verified inventory in digest mode', async () => {
  const target = { kind: 'loan', sectionId: 's', id: 'loan', copy_id: 'target' };
  const inventory = Array.from({ length: 32 }, (_, i) => ({ copyId: 'copy-' + i, status: 'available' }));
  const otherIds = inventory.map((item) => item.copyId);
  inventory.push({ copyId: 'target', status: 'borrowed', openBorrowingId: 'loan' });
  const p = {
    sectionId: 's',
    inventory,
    inventoryConfirmationMode: 'digest',
    inventorySnapshotToken: 'original',
    reading: { readingId: 'r', stable: true, processingStatus: 'queued' },
    blockingReasons: ['WEIGHT_MISMATCH'],
    requiresReconciliation: true,
  };
  const ids = [...otherIds, 'target'];
  await assert.rejects(correctionProof(p, otherIds, target));
  await assert.rejects(correctionProof(p, ids, { ...target, id: 'wrong' }));
  await assert.rejects(correctionProof({ ...p, requiresReconciliation: false }, ids, target));
  await assert.rejects(correctionProof({ ...p, blockingReasons: ['ACTIVE_REGISTRATION'] }, ids, target));
  const proof = await correctionProof(p, ids, target);
  assert.equal(proof.presentCopyCount, 33);
  assert.equal(proof.inventorySnapshotToken, 'original');
  assert.equal(proof.presentCopyIds, undefined);
  assert.equal(proof.snapshotToken, undefined);
  assert.equal(proof.presentCopyDigest, (await correctionProof(p, ids.reverse(), target)).presentCopyDigest);
});

test('uncertain decisions are never automatically repeated and cannot cross sessions', async () => {
  const { api, routes, calls } = fixture();
  const path = 'POST /admin/borrowings/loan/cancel';
  routes.set(path, () => Response.json({ error: { code: 'SERVICE_UNAVAILABLE' } }, { status: 503 }));
  await api.login({ email: 'admin@example.test', access_code: 'fixture' });
  const body = { reason: 'incorrect_borrowing', readingId: 'r', inventorySnapshotToken: 'original' };
  const error = await api.cancelBorrowing('loan', body).catch((error) => error);
  assert.equal(calls.filter((item) => item.key === path).length, 1);
  routes.set(path, () => Response.json({ lifecycleStatus: 'cancelled' }));
  await error.retryDecision();
  assert.deepEqual(
    calls.filter((item) => item.key === path).map((item) => item.body),
    [body, body],
  );
  await api.signOut();
  assert.throws(() => error.retryDecision(), /Session changed/);
});

test('retired device pages retain filters and never fill active assignments', async () => {
  const { api, routes } = fixture();
  const path = 'GET /admin/devices?lifecycle=all';
  routes.set(path, () => items([{ deviceId: 'old', retiredAt: '2026-01-01' }], 'next/2'));
  routes.set(path + '&cursor=next%2F2', () => items([{ deviceId: 'active', retiredAt: null }]));
  await api.login({ email: 'admin@example.test', access_code: 'fixture' });
  assert.deepEqual(
    api.getSnapshot().devices.map((item) => item.device_id),
    ['active'],
  );
  assert.deepEqual(
    api.getSnapshot().retiredDevices.map((item) => item.deviceId),
    ['old'],
  );
  await api.signOut();
  assert.deepEqual(api.getSnapshot().retiredDevices, []);
});
