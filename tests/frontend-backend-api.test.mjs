import assert from 'node:assert/strict';
import test from 'node:test';
import { createBackendApi } from '../software/frontend/src/backendApi.js';

const location = { bookcase: 'Bookcase A', shelf: 1, section: 'A', section_id: 1 };
const book = {
  book_id: 1,
  copy_id: 103,
  title: 'Atomic Habits',
  author: 'James Clear',
  weight_g: 350,
  status: 'awaiting_borrower_name',
  location,
};
const loan = {
  id: 42,
  copy_id: 103,
  title: book.title,
  location,
  borrower_name: null,
  removed_at: '2026-12-10T12:00:00Z',
  returned_at: null,
};

function fixture() {
  const calls = [];
  const routes = new Map([
    ['GET /api/books', () => Response.json({ books: [book] })],
    [
      'GET /api/bookcases',
      () =>
        Response.json({
          bookcases: [
            {
              id: 1,
              name: 'Bookcase A',
              shelves: [
                {
                  number: 1,
                  sections: [
                    {
                      id: 1,
                      side: 'A',
                      weight_g: 1200,
                      led_on: false,
                    },
                  ],
                },
              ],
            },
          ],
        }),
    ],
    ['GET /api/borrowings/pending', () => Response.json({ borrowings: [loan] })],
    ['GET /api/borrowings/history', () => Response.json({ borrowings: [loan] })],
  ]);
  const api = createBackendApi({
    fetcher(path, options) {
      const key = `${options.method} ${path}`;
      calls.push({ key, headers: options.headers, body: options.body && JSON.parse(options.body) });
      return routes.get(key)?.() ?? Response.json({ message: 'Unexpected request' }, { status: 404 });
    },
  });
  return { api, calls, routes };
}

test('loads public API data and keeps the last snapshot on a failed refresh', async () => {
  const { api, routes } = fixture();
  await api.refresh();
  assert.equal(api.getSnapshot().ready, true);
  assert.equal(api.getSnapshot().books[0].isbn, '');
  assert.equal(api.getSnapshot().sections[0].bookcase_id, 1);
  assert.equal(api.getSnapshot().pending[0].id, 42);
  routes.set(
    'GET /api/books',
    () => new Response('<html></html>', { headers: { 'Content-Type': 'text/html' } }),
  );
  await api.refresh();
  assert.equal(api.getSnapshot().books[0].title, 'Atomic Habits');
  assert.match(api.getSnapshot().error, /Expected JSON/);
});

test('sends locate and name confirmation, then reads the updated backend data', async () => {
  const { api, calls, routes } = fixture();
  routes.set('POST /api/sections/1/locate', () => new Response(null, { status: 204 }));
  routes.set('POST /api/borrowings/42/confirm', () => {
    routes.set('GET /api/borrowings/pending', () => Response.json({ borrowings: [] }));
    routes.set('GET /api/borrowings/history', () =>
      Response.json({
        borrowings: [{ ...loan, borrower_name: 'Alex' }],
      }),
    );
    return new Response(null, { status: 204 });
  });
  await api.locate(1);
  await assert.rejects(api.confirmBorrowing(42, { borrower_name: '  ' }), /Enter a borrower name/);
  await api.confirmBorrowing(42, { borrower_name: ' Alex ' });
  assert.equal(api.getSnapshot().pending.length, 0);
  assert.equal(api.getSnapshot().borrowings[0].borrower_name, 'Alex');
  assert.deepEqual(
    calls.filter(({ key }) => key.startsWith('POST')).map(({ key, body }) => [key, body]),
    [
      ['POST /api/sections/1/locate', undefined],
      ['POST /api/borrowings/42/confirm', { borrower_name: 'Alex' }],
    ],
  );
});

test('protects admin calls and discards admin state when a token expires', async () => {
  const { api, calls, routes } = fixture();
  await assert.rejects(api.archiveCopy(103), /Sign in/);
  routes.set('POST /api/admin/login', () => Response.json({ access_token: 'fixture-token' }));
  routes.set('GET /api/admin/devices', () => Response.json({ devices: [{ device_id: 'sensor_01' }] }));
  routes.set('GET /api/admin/events', () => Response.json({ events: [] }));
  routes.set('POST /api/admin/books', () => Response.json({ copy_id: 104 }, { status: 201 }));
  routes.set('DELETE /api/admin/book-copies/103', () =>
    Response.json({ message: 'Expired token' }, { status: 401 }),
  );
  await api.login({ email: 'admin@example.test', access_code: 'fixture-password' });
  assert.equal(api.getSnapshot().devices[0].device_id, 'sensor_01');
  assert.equal(
    await api.saveCopy(null, { title: 'New book', author: 'Author', isbn: '', section_id: 1, total_g: 2000 }),
    104,
  );
  const create = calls.find(({ key }) => key === 'POST /api/admin/books');
  assert.deepEqual(create.body, { title: 'New book', author: 'Author', isbn: '', section_id: 1 });
  assert.equal(create.headers.Authorization, 'Bearer fixture-token');
  assert.equal(calls.find(({ key }) => key === 'GET /api/books').headers.Authorization, undefined);
  await assert.rejects(api.archiveCopy(103), /Expired token/);
  assert.equal(api.getSnapshot().admin, false);
  assert.deepEqual(api.getSnapshot().devices, []);
});
