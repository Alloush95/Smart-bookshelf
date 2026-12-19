// Run only against a fresh disposable PostgreSQL 17 database with the backend test guard.
// The fixture remains in the disposable database for inspection. Discard it after the run.
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID, createHash } from 'node:crypto';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { createBackendApi } from '../software/frontend/src/backendApi.js';
import { registrationContext } from '../software/frontend/src/contract.js';
import {
  selectionDecision,
  correctionProof,
  reconciliationProof,
} from '../software/frontend/src/sectionProof.js';

test('frontend admin client against Express, simulated readings and PostgreSQL', async (t) => {
  const { verifyTestDatabase, testUrlString } = await import(
    '../software/backend/tests/integration/test-database.js'
  );
  const guard = await verifyTestDatabase();
  t.after(() => guard.end());
  process.env.DATABASE_URL = testUrlString;
  const deviceId = randomUUID(),
    secret = randomBytes(32).toString('hex');
  process.env.SMART_BOOKSHELF_DEVICE_CONTROLLERS = JSON.stringify([
    { deviceIds: [deviceId], tokenDigest: createHash('sha256').update(secret).digest('hex') },
  ]);
  const { app } = await import('../software/backend/src/app.js');
  const { prisma, disconnectDatabase } = await import('../software/backend/src/config/database.js');
  const { provisionAdmin } = await import('../software/backend/src/services/admin-accounts.js');
  const { processNextQueuedWeightReading } = await import(
    '../software/backend/src/services/weight-resolution.service.js'
  );
  t.after(disconnectDatabase);
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = 'http://127.0.0.1:' + server.address().port;
  const api = createBackendApi({ fetcher: (path, opts) => fetch(base + path, opts) });
  const email = 'admin@example.invalid',
    password = randomBytes(24).toString('hex');
  await provisionAdmin(prisma, email, password);
  await api.login({ email, access_code: password });
  const { bookcaseId } = await api.createBookcase('Test case', 'Room');
  await api.renameBookcase(bookcaseId, undefined, 'Second room');
  const { shelfId } = await api.createShelf(bookcaseId, 1);
  await api.renumberShelf(shelfId, 2);
  assert.equal(api.getSnapshot().sections[0].shelf, 2);
  await api.deleteShelf(shelfId);
  await api.deleteBookcase(bookcaseId);
  const bookcase = await api.createBookcase('Corrections');
  await api.createShelf(bookcase.bookcaseId, 1);
  const sectionId = api.getSnapshot().sections[0].id;
  await api.configureSection(sectionId, { maxWeightGrams: 3000 });
  const led = await api.saveDevice(null, { sectionId, type: 'led', hardwareAddress: 'test-led' });
  const spare = api.getSnapshot().sections[1].id;
  await api.saveDevice(led.deviceId, { sectionId: spare, hardwareAddress: 'test-led' });
  await api.retireDevice(led.deviceId);
  assert.equal(api.getSnapshot().retiredDevices[0].deviceId, led.deviceId);
  const { bookId } = await api.saveTitle(null, { title: 'Alpha', author: 'Example' });
  await api.saveTitle(bookId, { title: 'Two identical copies' });
  await prisma.device.create({
    data: { deviceId, sectionId, type: 'weight_sensor', sensorId: 'scale-a', hardwareAddress: 'test' },
  });
  for (let i = 0; i < 2; i++)
    await prisma.bookCopy.create({ data: { sectionId, bookId, registeredWeight: 100 } });
  let sequence = 0;
  async function send(suffix, body) {
    const response = await fetch(base + '/api/v1/devices/' + deviceId + '/' + suffix, {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + secret, 'Content-Type': 'application/json' },
      body: JSON.stringify({ deviceId, ...body }),
    });
    assert.ok(response.ok, await response.text());
  }
  await send('heartbeat', { status: 'online', reportedAt: new Date().toISOString() });
  async function read(weightGrams) {
    await delay(15);
    await send('readings', {
      readingId: randomUUID(),
      sectionId,
      sensorId: 'scale-a',
      weightGrams,
      sequence: ++sequence,
      stable: true,
      measuredAt: new Date().toISOString(),
    });
    await delay(15);
  }
  async function event(weight) {
    await read(weight);
    const result = await processNextQueuedWeightReading({ sectionId });
    assert.ok(result.weightEventId, JSON.stringify(result));
    await api.refresh();
    return api.eventDetail(result.weightEventId);
  }
  async function reconcile() {
    await read(200);
    const p = await api.preview(sectionId);
    assert.ok(p.eligible, p.blockingReasons.join(','));
    await api.verifyPreview(p);
    await api.reconcile(
      sectionId,
      await reconciliationProof(
        p,
        p.inventory.map((item) => item.copyId),
      ),
    );
  }
  await reconcile();
  assert.equal((await api.sectionStatus(sectionId)).requiresReconciliation, false);
  const filters = { bookId, sectionId, status: 'available', limit: 1 };
  const first = await api.copyPage(filters);
  assert.ok(first.nextCursor);
  const secondPage = await api.copyPage({ ...filters, cursor: first.nextCursor });
  assert.notEqual(first.items[0].copyId, secondPage.items[0].copyId);
  assert.equal((await api.cataloguePage({ q: 'identical', limit: 1 })).items[0].bookId, bookId);
  assert.equal((await api.copyDetail(first.items[0].copyId)).bookId, bookId);
  assert.equal((await api.bookDetail(bookId)).title, 'Two identical copies');
  assert.equal((await api.bookCopies(bookId)).length, 2);
  assert.equal((await api.sectionCopies(sectionId)).length, 2);
  assert.equal((await api.sectionDetail(sectionId)).bookcase.bookcaseId, bookcase.bookcaseId);
  assert.equal((await api.caseDetail(bookcase.bookcaseId)).shelves.length, 1);
  const removal = await event(100);
  assert.equal(removal.candidateCombinations.length, 2);
  await api.resolveEvent(removal.weightEventId, selectionDecision(removal, 0, false));
  assert.equal(api.getSnapshot().pending.length, 1);
  await event(0);
  const returned = await event(100);
  await api.resolveEvent(returned.weightEventId, selectionDecision(returned, 0, true));
  assert.equal(api.getSnapshot().pending.length, 1);
  const loan = api.getSnapshot().pending[0];
  assert.equal((await api.loanDetail(loan.id)).book.title, 'Two identical copies');
  const history = await api.historyPage({
    copyId: loan.copy_id,
    from: new Date(Date.now() - 60000).toISOString(),
    to: new Date(Date.now() + 60000).toISOString(),
  });
  assert.ok(history.items.some((item) => item.borrowingId === loan.id));
  const source = await api.eventDetail(loan.eventId);
  assert.ok(source.confirmedCopyIds.includes(loan.copy_id));
  await api.configureSection(sectionId, { requiresReconciliation: true });
  await read(200);
  const p = await api.preview(sectionId);
  const target = { ...loan, kind: 'loan', sectionId };
  const ids = p.inventory.map((item) => item.copyId);
  const stale = await correctionProof(p, ids, target);
  await read(200);
  await assert.rejects(
    api.cancelBorrowing(loan.id, stale),
    (error) => error.code === 'BORROWING_CANCELLATION_CONFLICT',
  );
  const proof = await correctionProof(await api.preview(sectionId), ids, target);
  const receipt = await api.cancelBorrowing(loan.id, proof);
  assert.equal(receipt.lifecycleStatus, 'cancelled');
  assert.equal(receipt.requiresReconciliation, true);
  assert.equal(api.getSnapshot().pending.length, 0);
  await reconcile();
  const unmatched = await event(165);
  await read(200);
  const restored = await correctionProof(await api.preview(sectionId), ids, unmatched);
  assert.equal((await api.resolveEvent(unmatched.weightEventId, restored)).resolutionStatus, 'dismissed');
  await reconcile();
  const invalid = await event(145);
  await api.resolveEvent(invalid.weightEventId, { action: 'dismiss', reason: 'invalid_detection' });
  assert.equal((await api.eventDetail(invalid.weightEventId)).resolutionStatus, 'dismissed');
  await reconcile();
  // Confirm a named loan, then correct it with a paginated inventory and a digest.
  const second = await event(100);
  await api.resolveEvent(second.weightEventId, selectionDecision(second, 1, false));
  const named = api.getSnapshot().pending[0];
  await api.confirmBorrowing(named.id, { borrower_name: 'Test reader' });
  await api.configureSection(sectionId, { requiresReconciliation: true });
  await prisma.bookCopy.createMany({
    data: Array.from({ length: 31 }, () => ({ sectionId, bookId, registeredWeight: 50 })),
  });
  await read(1750);
  const large = await api.preview(sectionId);
  assert.equal(large.inventory.length, 33);
  assert.equal(large.inventoryConfirmationMode, 'digest');
  const allIds = large.inventory.map((item) => item.copyId);
  const namedProof = await correctionProof(large, allIds, { ...named, kind: 'loan', sectionId });
  assert.equal((await api.cancelBorrowing(named.id, namedProof)).lifecycleStatus, 'cancelled');
  assert.equal((await api.cancelBorrowing(named.id, namedProof)).presentCopyCount, 33);
  await read(1750);
  const final = await api.preview(sectionId);
  await api.reconcile(sectionId, await reconciliationProof(final, allIds));
  assert.equal(
    api.getSnapshot().borrowings.find((item) => item.id === named.id).borrower_name,
    'Test reader',
  );
  const context = registrationContext(api.getSnapshot(), sectionId);
  const reg = await api.registerVerified(
    sectionId,
    { bookId, physicalInventoryConfirmed: true },
    context.key,
  );
  await read(1750);
  await api.completeRegistration(reg.registrationId, 'capture_before');
  await api.completeRegistration(reg.registrationId, 'placed');
  await read(1875);
  const completed = await api.completeRegistration(reg.registrationId, 'finalize');
  assert.equal(completed.state, 'completed');
  assert.ok(completed.copyId);
  await api.signOut();
  await assert.rejects(api.eventDetail(invalid.weightEventId), /Sign in/);
});
