// Requires an empty disposable PostgreSQL 17 database, like test:admin.
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID, randomBytes, createHash } from 'node:crypto';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { createServer } from 'vite';
import { createBackendApi } from '../src/backendApi.js';
import { verifyTestDatabase, testUrlString } from '../../backend/tests/integration/test-database.js';

test('Browser checklist with Express, Vite and simulated controller', { timeout: 120000 }, async (t) => {
  const guard = await verifyTestDatabase();
  t.after(() => guard.end());
  process.env.DATABASE_URL = testUrlString;
  const deviceId = randomUUID(),
    ledId = randomUUID(),
    secret = randomBytes(32).toString('hex');
  process.env.SMART_BOOKSHELF_DEVICE_CONTROLLERS = JSON.stringify([
    { deviceIds: [deviceId, ledId], tokenDigest: createHash('sha256').update(secret).digest('hex') },
  ]);
  const { app } = await import('../../backend/src/app.js');
  const { prisma, disconnectDatabase } = await import('../../backend/src/config/database.js');
  const { provisionAdmin } = await import('../../backend/src/services/admin-accounts.js');
  const { processNextQueuedWeightReading } = await import(
    '../../backend/src/services/weight-resolution.service.js'
  );
  const email = 'browser@example.invalid',
    password = randomBytes(20).toString('hex');
  await provisionAdmin(prisma, email, password);
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const connections = new Set();
  server.on('request', (req, res) => {
    if (req.url === '/api/v1/events') {
      connections.add(res);
      res.on('close', () => connections.delete(res));
    }
  });
  const base = 'http://127.0.0.1:' + server.address().port;
  const api = createBackendApi({ fetcher: (path, opts) => fetch(base + path, opts) });
  const vite = await createServer({
    root: fileURLToPath(new URL('../', import.meta.url)),
    server: {
      port: 0,
      strictPort: false,
      host: '127.0.0.1',
      proxy: { '/api': { target: base, changeOrigin: false } },
    },
    logLevel: 'error',
    define: { 'import.meta.env.VITE_API_MODE': '"backend"' },
  });
  let browser, timer;
  t.after(async () => {
    clearInterval(timer);
    await browser?.close();
    await vite.close();
    server.closeAllConnections();
    server.close();
    await disconnectDatabase();
  });
  await vite.listen();
  const origin = 'http://127.0.0.1:' + vite.httpServer.address().port;
  browser = await chromium.launch();
  const p = await browser.newPage();
  p.setDefaultTimeout(5000);
  const errors = [];
  p.on('pageerror', (err) => {
    errors.push(err.message);
    console.error(err.message);
  });
  p.on('dialog', (dialog) => dialog.accept(dialog.type() === 'prompt' ? '1' : undefined));
  const button = (name) => p.getByRole('button', { name, exact: true });
  const click = (name) => button(name).click();
  const see = (text) => p.getByText(text).first().waitFor();
  const fill = (label, value) => p.getByLabel(label, { exact: true }).fill(value);
  const response = (end, method = 'POST') =>
    p.waitForResponse((r) => r.url().endsWith(end) && r.request().method() === method);
  async function submit(name, end, status = 200, method = 'POST') {
    const [r] = await Promise.all([response(end, method), click(name)]);
    assert.equal(r.status(), status, name + ' ' + r.status());
    return r;
  }
  const login = async () => {
    await click('Admin login');
    await fill('Email', email);
    await fill('Password', password);
    await click('Admin sign in');
    await see('Manage your bookshelf.');
  };
  const refresh = async () => {
    await click('Refresh');
    await p.locator('small[role=status]').waitFor({ state: 'hidden' });
  };

  try {
    await p.goto(origin);
    await see('No matches on this page');
    await see('Live updates');
    assert.equal((await p.request.get(origin + '/api/health')).status(), 200);
    await p.route('**/api/v1/**', (r) => r.abort());
    await click('Library');
    await see('Some data may be unavailable');
    await p.unroute('**/api/v1/**');
    await click('Library');
    await see('No matches on this page');
    t.diagnostic('1 health, empty inventory, connection failure and recovery');
    await login();
    await p.getByPlaceholder('e.g. Bookcase B').fill('x'.repeat(121));
    await click('+ Add bookcase');
    await see('Check name');
    await p.getByPlaceholder('e.g. Bookcase B').fill('Browser case');
    await submit('+ Add bookcase', '/bookcases', 201);
    await submit('+ Add shelf', '/shelves', 201);
    await see('Section maintenance');
    const sectionId = await p.locator('.section-admin select').first().inputValue();
    assert.equal(await p.locator('.section-admin select').first().locator('option').count(), 2);
    await p.getByText('Manage shelves and location').click();
    assert.ok(await button('Delete empty bookcase').isDisabled());
    await click('Capacity & devices');
    const capacity = async (value, status = 200) => {
      await fill('Maximum load (g)', String(value));
      await submit('Save capacity', '/sections/' + sectionId, status, 'PATCH');
    };
    await capacity(3000);
    await see('Capacity saved');
    await p.getByText('LED · not assigned').click();
    const led = p.locator('details').filter({ has: p.locator('summary').filter({ hasText: /^LED/ }) });
    await led.locator('[name=address]').fill('browser-led');
    await submit('Register device', '/devices', 201);
    await see('Device saved');
    await p.getByText('LED · offline').click();
    const retirement = responseForDelete();
    function responseForDelete() {
      return p.waitForResponse((r) => r.request().method() === 'DELETE');
    }
    await click('Retire');
    assert.equal((await retirement).status(), 204);
    await see('Device retired');
    t.diagnostic('6 validation, shelf pair, blocked deletion, device assignment and 204 retirement');
    await api.login({ email, access_code: password });
    const titles = Array.from({ length: 22 }, (_, index) => ({
      bookId: randomUUID(),
      title: 'Index_% ' + index,
      author: 'Example',
    })).sort((a, b) => a.bookId.localeCompare(b.bookId));
    await prisma.book.createMany({ data: titles });
    const { bookId, title } = titles.at(-1);
    const admin = await prisma.admin.findFirstOrThrow();
    const archived = await prisma.bookCopy.create({
      data: {
        sectionId,
        bookId,
        registeredWeight: 100,
        status: 'archived',
        archivedAt: new Date(),
        archivedByAdminId: admin.adminId,
        archiveReason: 'Browser fixture',
      },
    });
    await prisma.device.create({
      data: { deviceId, sectionId, type: 'weight_sensor', sensorId: 'scale-a', hardwareAddress: 'test' },
    });
    for (let i = 0; i < 2; i++)
      await prisma.bookCopy.create({ data: { sectionId, bookId, registeredWeight: 100 } });
    let sequence = 0;
    async function send(id, suffix, body) {
      const r = await fetch(base + '/api/v1/devices/' + id + '/' + suffix, {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + secret, 'Content-Type': 'application/json' },
        body: JSON.stringify({ deviceId: id, ...body }),
      });
      assert.ok(r.ok, await r.text());
    }
    const heartbeat = (id = deviceId) =>
      send(id, 'heartbeat', { status: 'online', reportedAt: new Date().toISOString() });
    await heartbeat();
    timer = setInterval(() => heartbeat().catch((err) => errors.push(err.message)), 10000);
    async function read(weightGrams) {
      await delay(8);
      await send(deviceId, 'readings', {
        readingId: randomUUID(),
        sectionId,
        sensorId: 'scale-a',
        weightGrams,
        sequence: ++sequence,
        stable: true,
        measuredAt: new Date().toISOString(),
      });
      await delay(8);
    }
    async function event(grams) {
      await read(grams);
      const result = await processNextQueuedWeightReading({ sectionId });
      assert.ok(result.weightEventId, JSON.stringify(result));
      return result.weightEventId;
    }
    const preview = async () => {
      await click('Reconciliation');
      await click('Refresh preview');
      await see('Check each physically present copy');
    };
    const checkAll = async () => {
      for (const box of await p.locator('.section-admin input[type=checkbox]').all()) await box.check();
    };
    const reconcile = async (grams) => {
      await read(grams);
      await preview();
      await see('Sequence ' + sequence);
      await checkAll();
      await submit('Confirm reconciliation', '/reconciliation');
      await see('Inventory verified.');
    };
    await refresh();
    await reconcile(200);
    await click('Library');
    const search = p.getByLabel('Search books');
    await search.fill('Index_%');
    const collection = p
      .locator('section')
      .filter({ has: p.getByRole('heading', { name: 'Book collection' }) });
    await collection.getByText('No active copies').first().waitFor();
    await collection.getByRole('button', { name: 'Next' }).click();
    await collection.getByText('Page 2').waitFor();
    await p.getByLabel('Filter by status').selectOption('available');
    await collection.getByText('Page 1').waitFor();
    await collection.getByText(title, { exact: true }).first().waitFor();
    await p.getByLabel('Filter by status').selectOption('all');
    await collection.getByText('No active copies').first().waitFor();
    assert.ok(await collection.getByRole('button', { name: 'Previous' }).isDisabled());
    await p.getByLabel('Filter by section').selectOption(sectionId);
    const locate = button('Locate ' + title).first();
    await locate.waitFor();
    assert.equal(await button('Locate ' + title).count(), 2);
    await p.getByText('Book and copies', { exact: true }).first().click();
    await see('2 active copies');
    assert.equal(await p.getByText(archived.copyId).count(), 0);
    await locate.click();
    await see('LED unavailable.');
    t.diagnostic('2 literal search, paging, cursor reset and combined filters');
    await prisma.device.create({
      data: { deviceId: ledId, sectionId, type: 'led', hardwareAddress: 'online-led' },
    });
    await heartbeat(ledId);
    await locate.click();
    await see('Locate request accepted');
    t.diagnostic('3 shelf directions, unavailable LED and queued Locate');

    const choose = async () => {
      await p.locator('[name=combination]').first().check();
      await submit('Confirm selected books', '/select-copies', 201);
      await see('Borrower name required');
    };
    // Hold a REST read open while a real SSE invalidation arrives.
    let release;
    const gate = new Promise((resolve) => {
      release = resolve;
    });
    let reads = 0;
    await p.route('**/api/v1/borrowings/pending', async (r) => {
      if (++reads === 1) {
        const original = await r.fetch();
        await gate;
        await r.fulfill({ response: original });
      } else await r.continue();
    });
    const started = p.waitForRequest((r) => r.url().endsWith('/borrowings/pending'));
    await click('Library');
    await started;
    await event(100);
    release();
    await choose();
    assert.ok(reads >= 2);
    await p.unroute('**/api/v1/borrowings/pending');
    await p.route('**/api/v1/bookcases', (r) => r.abort());
    await p.reload();
    await see('Some data may be unavailable');
    await p.getByPlaceholder('e.g. Alex').fill('Browser reader');
    await submit('Confirm borrowing', '/confirm');
    await p.unroute('**/api/v1/bookcases');
    await see('Browser reader');
    await event(200);
    await see('Returned');
    await event(100);
    await choose();
    await event(200);
    await see('Returned · unconfirmed');
    t.diagnostic(
      '4 ambiguous offers, name confirmation without hierarchy, confirmed and unconfirmed returns',
    );
    const staleEvent = await event(100);
    await p.locator('[name=combination]').first().check();
    await p.route(
      '**/select-copies',
      async (route) => {
        const selected = route.request().postDataJSON().copyIds[0];
        const detail = await api.eventDetail(staleEvent);
        const other = detail.candidateCombinations.find((group) => group[0].copyId !== selected);
        await api.selectCopies(staleEvent, [other[0].copyId]);
        await route.continue();
      },
      { times: 1 },
    );
    await submit('Confirm selected books', '/select-copies', 409);
    await see('Borrower name required');
    await login();
    const loanSelect = p.getByLabel('Open loans in this section');
    await loanSelect.locator('option').nth(1).waitFor({ state: 'attached' });
    await loanSelect.selectOption({ index: 1 });
    await click('1. Place correction hold');
    await see('Section held.');
    await read(200);
    await click('2. Check restored copies');
    await see('Correct loan for');
    await checkAll();
    await read(200);
    await click('Cancel erroneous loan');
    await see('Evidence changed.');
    await loanSelect.selectOption({ index: 1 });
    await click('1. Place correction hold');
    await see('Section held.');
    await read(200);
    await click('2. Check restored copies');
    await see('Correct loan for');
    await checkAll();
    await submit('Cancel erroneous loan', '/cancel');
    await see('Loan cancelled.');
    await see('Cancelled');
    await reconcile(200);
    await event(165);
    await read(200);
    await click('Events & loan corrections');
    await p.locator('.event-row').first().click();
    await click('Verify restored inventory');
    await see('Restored inventory for event');
    await checkAll();
    await submit('Confirm restored inventory', '/resolve');
    await see('Restoration confirmed.');
    await reconcile(200);
    t.diagnostic('9 changed evidence rejected, erroneous loan cancelled, unmatched event restored');
    await click('Capacity & devices');
    await capacity(100, 409);
    await see('Capacity must cover');
    await read(200);
    await capacity(2800);
    await see('Capacity saved');
    assert.ok((await api.sectionStatus(sectionId)).requiresReconciliation);
    await reconcile(200);
    t.diagnostic('8 unsafe reduction rejected, valid reduction held and recovered');
    const start = async () => {
      await click('+ Register book');
      await p.locator('dialog input[name=title]').fill('Measured title');
      await p.locator('dialog input[name=author]').fill('Example');
      await p.locator('[name=verified]').check();
      const r = await submit('Start registration', '/registrations', 201);
      await see('Time left');
      return (await r.json()).registrationId;
    };
    const interrupted = await start();
    await click('Close');
    await click('Resume registration');
    await see(interrupted);
    await p.clock.setFixedTime(new Date(Date.now() + 901000));
    await see('Registration expired.');
    assert.ok(await button('Capture starting weight').isDisabled());
    await p.clock.setFixedTime(new Date());
    await submit('Cancel registration', '/cancel');
    await see('Registration stopped.');
    await click('Start again');
    await click('Close');
    await reconcile(200);
    await start();
    await read(200);
    await submit('Capture starting weight', '/complete');
    await submit('I placed the book', '/complete', 202);
    await read(325);
    await submit('Finalize registration', '/complete');
    await see('Registered copy');
    await click('Done');
    t.diagnostic(
      '7 interrupted registration, deadline, cancellation, recovery, capture, placement and finalization',
    );
    await click('Reconciliation');
    await click('Place on hold');
    await see('Section held.');
    await prisma.bookCopy.createMany({
      data: Array.from({ length: 30 }, () => ({ sectionId, bookId, registeredWeight: 50 })),
    });
    for (let i = 0; i < 34; i++) await read(1825);
    await preview();
    await see('Historical readings');
    await see('33 assigned');
    await submit('Review historical batch', '/reconciliation');
    await see('Batch reviewed.');
    await reconcile(1825);
    t.diagnostic('10 historical batch and digest across 33 copies');

    await click('Library');
    await see('Live updates');
    assert.equal(connections.size, 1);
    for (const stream of connections) stream.destroy();
    await see('Periodic updates');
    const recovered = response('/bookcases', 'GET');
    await see('Live updates');
    await recovered;
    assert.equal(connections.size, 1);
    await read(1826);
    await click('Library');
    await see(/1[ ,]?826 g/);
    t.diagnostic('11 single SSE connection, interrupted stream, REST recovery, trailing read and telemetry');
    await click('Admin dashboard');
    const nameField = p.getByPlaceholder('e.g. Bookcase B');
    await nameField.fill('Check feedback');
    await p.route(
      '**/api/v1/bookcases',
      (route) =>
        route.fulfill({
          status: 400,
          json: {
            error: {
              code: 'VALIDATION_ERROR',
              message: 'private diagnostics',
              details: [{ field: 'name', issue: 'required' }],
              requestId: 'ref-ui-42',
            },
          },
        }),
      { times: 1 },
    );
    await submit('+ Add bookcase', '/bookcases', 400);
    await see('name: required');
    await see('ref-ui-42');
    assert.equal(await p.getByText('private diagnostics').count(), 0);
    let writes = 0;
    await p.route('**/api/v1/bookcases', async (route) => {
      if (route.request().method() === 'POST') {
        writes++;
        await route.fetch();
        await route.abort();
      } else await route.continue();
    });
    await nameField.fill('Uncertain receipt');
    await click('+ Add bookcase');
    await see('The write may have succeeded');

    assert.equal(await prisma.bookcase.count({ where: { name: 'Uncertain receipt' } }), 1);
    assert.equal(writes, 1);
    await p.unroute('**/api/v1/bookcases');
    t.diagnostic(
      '12 error details and reference, sanitized messages, lost response without automatic replay',
    );
    await submit('Sign out', '/admin/auth/logout', 204);
    await see('Public access');
    assert.equal(await button('Admin dashboard').count(), 0);
    assert.equal((await p.request.get(origin + '/api/v1/admin/dashboard')).status(), 401);
    await login();
    await see(email);
    await prisma.adminSession.updateMany({ where: { revokedAt: null }, data: { revokedAt: new Date() } });
    await click('Library');
    await see('Session expired. Sign in again.');
    assert.equal(await button('Admin dashboard').count(), 0);
    t.diagnostic('5 profile, dashboard, sign-out and revoked session');

    assert.deepEqual(errors, []);
  } catch (err) {
    console.error('Browser errors:', errors);
    throw err;
  }
});
