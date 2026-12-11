import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { createInterface } from 'node:readline';
import { verifyEmptyDisposableDatabase } from '../tests/integration/disposable-database.js';
import { closeEventStreams } from '../src/services/event-stream.service.js';

const books = { A: 350_000, B: 450_000, C: 600_000 }; // Milligrams.
const sensorId = 'simulated-scale-a';
const help = 'help | status | remove A [B C] | return A [B C] | weight 950 | retry | process | quit';
const frontendOrigins = new Set(['http://localhost:5173', 'http://127.0.0.1:5173']);
const uuidPath = '[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}';
const frontendJsonPosts = new RegExp(
  `^/api/v1/(?:borrowings/${uuidPath}/confirm|weight-events/${uuidPath}/select-copies)/?$`, 'i',
);
const print = (label, data) => console.log(label, JSON.stringify(data));

async function provision(prisma, fixture) {
  const { bookcaseId, shelfId, sectionId, spareId, deviceId, copies } = fixture;
  await prisma.$transaction(async (tx) => {
    await tx.bookcase.create({ data: { bookcaseId, name: 'Hardware simulator' } });
    await tx.shelf.create({ data: { shelfId, bookcaseId, shelfNumber: 1 } });
    await tx.section.createMany({ data: [
      { sectionId, shelfId, position: 1, side: 'left' }, { sectionId: spareId, shelfId, position: 2, side: 'right' },
    ] });
    await tx.device.create({ data: {
      deviceId, sectionId, type: 'weight_sensor', sensorId, hardwareAddress: `sim-${deviceId}`,
    } });
    for (const { copyId, bookId, label } of copies) {
      await tx.book.create({ data: { bookId, title: `Book ${label}`, author: 'Simulator fixture' } });
      await tx.bookCopy.create({ data: { copyId, bookId, sectionId, registeredWeight: books[label] / 1000 } });
    }
    const now = new Date();
    const baseline = await tx.weightReading.create({ data: {
      sectionId, deviceId, sensorId, deviceMessageId: 'sim-baseline', sequence: 40n,
      weightGrams: 1400, stable: true, measuredAt: now, receivedAt: now, processingStatus: 'processed',
    } });
    await tx.section.update({ where: { sectionId }, data: {
      baselineWeightGrams: 1400, baselineReadingId: baseline.readingId, baselineVerifiedAt: now,
      currentWeightGrams: 1400, weightMeasuredAt: now, requiresReconciliation: false,
    } });
  });
}

function cleanup(prisma, { bookcaseId, shelfId, sectionId, spareId, deviceId, copies }) {
  const copyIds = copies.map(({ copyId }) => copyId);
  return prisma.$transaction([
    prisma.borrowing.deleteMany({ where: { copyId: { in: copyIds } } }),
    prisma.weightEventCopy.deleteMany({ where: { weightEvent: { sectionId } } }),
    prisma.weightEvent.deleteMany({ where: { sectionId } }),
    prisma.section.updateMany({ where: { sectionId }, data: {
      baselineReadingId: null, baselineVerifiedAt: null, baselineWeightGrams: null, requiresReconciliation: true,
    } }),
    prisma.weightReading.deleteMany({ where: { deviceId, sectionId } }),
    prisma.bookCopy.deleteMany({ where: { copyId: { in: copyIds } } }),
    prisma.book.deleteMany({ where: { bookId: { in: copies.map(({ bookId }) => bookId) } } }),
    prisma.device.deleteMany({ where: { deviceId, sectionId } }),
    prisma.section.deleteMany({ where: { sectionId: { in: [sectionId, spareId] } } }),
    prisma.shelf.deleteMany({ where: { shelfId } }),
    prisma.bookcase.deleteMany({ where: { bookcaseId } }),
  ]);
}

function physicalWeight(present) {
  return [...present].reduce((total, label) => total + books[label], 0);
}

async function commandLoop({ input, server, prisma, fixture, token, canWrite }) {
  const { sectionId, spareId, deviceId, copies } = fixture;
  const origin = `http://127.0.0.1:${server.address().port}`;
  const path = `/api/v1/devices/${deviceId}/readings`;
  const { processWeightQueue } = await import('../src/services/weight-queue.service.js');
  let present = new Set(Object.keys(books));
  let adjustment = 0;
  let sequence = 41;
  let pending;

  async function status() {
    const section = await prisma.section.findUnique({
      where: { sectionId }, include: { copies: true },
    }).catch(() => null);
    print('State', {
      physicalPresent: [...present].sort(), sensorWeightGrams: (physicalWeight(present) + adjustment) / 1000,
      pendingSequence: pending?.sequence ?? null,
      observedWeightGrams: section?.currentWeightGrams ?? null, verifiedBaselineGrams: section?.baselineWeightGrams ?? null,
      requiresReconciliation: section?.requiresReconciliation ?? null,
      copies: section ? copies.map(({ label, copyId }) => ({
        label, status: section.copies.find((copy) => copy.copyId === copyId)?.status,
      })) : null,
    });
  }

  async function process() {
    if (!canWrite()) return;
    try {
      const result = await processWeightQueue({ sectionIds: [sectionId] });
      print('Queue', result);
      if (result.stops.some(({ outcome }) => outcome === 'failed' || outcome === 'deferred')) {
        console.log('Processing remains pending. Use process to retry.');
      }
    } catch {
      console.log('Queue attempt failed. Accepted readings remain durable. Use process to retry.');
    }
    await status();
  }

  async function deliver() {
    if (!canWrite()) return;
    let response, receipt;
    try {
      response = await fetch(origin + path, {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(5000),
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: pending.body,
      });
      receipt = await response.json();
    } catch {
      console.log('Delivery uncertain. Use retry to send the same request.');
      return;
    }
    if (!response.ok) {
      print('HTTP', { status: response.status, code: receipt?.error?.code });
      if (response.status === 400 && receipt?.error?.code === 'VALIDATION_ERROR') {
        pending = undefined;
        console.log('Reading rejected. Physical state and sequence are unchanged.');
      } else {
        console.log('Reading remains pending. Use retry or quit.');
      }
      return;
    }
    if (![200, 201].includes(response.status) || receipt?.deviceMessageId !== pending.readingId ||
        typeof receipt.readingId !== 'string' || typeof receipt.receivedAt !== 'string' ||
        !['queued', 'processed', 'ignored', 'review_required'].includes(receipt.processingStatus)) {
      console.log('Receipt could not be verified. Use retry to send the same request.');
      return;
    }
    print('HTTP', { status: response.status, sequence, ...receipt });
    present = pending.present;
    adjustment = pending.adjustment;
    sequence += 1;
    pending = undefined;
    await process();
  }

  print('Simulator', { origin, path, sectionId, spareId, copies });
  console.log(help);
  await status();
  for await (const line of input) {
    if (!canWrite()) break;
    const [command, ...args] = line.trim().split(/\s+/);
    if (!command) continue;
    if (command === 'quit' && !args.length) break;
    if (command === 'help' && !args.length) { console.log(help); continue; }
    if (command === 'status' && !args.length) { await status(); continue; }
    if (command === 'process' && !args.length) { await process(); continue; }
    if (command === 'retry' && !args.length) {
      if (pending) await deliver();
      else console.log('No reading is pending delivery.');
      continue;
    }
    if (pending) { console.log('Resolve the pending reading with retry before submitting a new measurement.'); continue; }
    const nextPresent = new Set(present);
    let nextAdjustment = adjustment;
    if (command === 'remove' || command === 'return') {
      const removing = command === 'remove';
      if (!args.length || new Set(args).size !== args.length || args.some((label) =>
        !Object.hasOwn(books, label) || present.has(label) !== removing)) {
        console.log('Select distinct books that can make this physical move (A, B, C).');
        continue;
      }
      for (const label of args) {
        if (removing) nextPresent.delete(label);
        else nextPresent.add(label);
      }
    } else if (command === 'weight' && args.length === 1 && /^(0|[1-9]\d{0,8})(\.\d{1,3})?$/.test(args[0])) {
      nextAdjustment = Math.round(Number(args[0]) * 1000) - physicalWeight(present);
    } else { console.log(help); continue; }
    const total = physicalWeight(nextPresent) + nextAdjustment;
    if (total < 0) { console.log('The simulated sensor total would be negative. Set weight first.'); continue; }
    const readingId = randomUUID();
    const body = JSON.stringify({
      readingId, deviceId, sectionId, sensorId, weightGrams: total / 1000, stable: true, sequence,
      measuredAt: new Date().toISOString(),
    });
    pending = { body, readingId, sequence, present: nextPresent, adjustment: nextAdjustment };
    await deliver();
  }
}

async function main() {
  const url = process.env.SMART_BOOKSHELF_SIM_DATABASE_URL;
  const port = Number(process.env.SMART_BOOKSHELF_SIM_PORT ?? '3000');
  if (process.env.SMART_BOOKSHELF_SIMULATOR !== '1' || process.env.NODE_ENV?.toLowerCase() === 'production' ||
      !url || !Number.isInteger(port) || port < 0 || port > 65535) {
    console.error('Simulator requires opt-in, an explicit disposable database URL, and a valid loopback port.');
    process.exitCode = 1;
    return;
  }
  const guard = await verifyEmptyDisposableDatabase(url).catch(() => null);
  if (!guard) {
    console.error('Simulator refused the database. Verify the disposable marker, account, port, migrations, empty tables and exclusive lock.');
    process.exitCode = 1;
    return;
  }
  const fixture = {
    bookcaseId: randomUUID(), shelfId: randomUUID(), sectionId: randomUUID(), spareId: randomUUID(), deviceId: randomUUID(),
    copies: Object.keys(books).map((label) => ({ label, bookId: randomUUID(), copyId: randomUUID() })),
  };
  const token = randomBytes(32).toString('hex');
  process.env.DATABASE_URL = url;
  process.env.SMART_BOOKSHELF_DEVICE_CONTROLLERS = JSON.stringify([{
    tokenDigest: createHash('sha256').update(token).digest('hex'), deviceIds: [fixture.deviceId],
  }]);
  let database, server, input, provisioned = false, guardLost = false, stopping = false;
  function stop() {
    stopping = true;
    closeEventStreams();
    input?.close();
  }
  guard.on('error', () => { guardLost = true; stop(); });
  guard.on('end', () => { guardLost = true; stop(); });
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  try {
    database = await import('../src/config/database.js');
    const { app } = await import('../src/app.js');
    if (stopping) return;
    await provision(database.prisma, fixture);
    provisioned = true;
    if (stopping) return;
    server = createServer((request, response) => {
      // Local development UI access. The ordinary server and auth middleware are untouched.
      const { origin, 'access-control-request-method': method, 'access-control-request-headers': headers } = request.headers;
      const allowedOrigin = frontendOrigins.has(origin);
      if (request.method === 'OPTIONS' && origin !== undefined) {
        response.setHeader('Vary', 'Origin, Access-Control-Request-Method, Access-Control-Request-Headers');
        const requestedHeaders = headers?.split(',').map((header) => header.trim().toLowerCase()) ?? [];
        if (!allowedOrigin || method !== 'POST' || !frontendJsonPosts.test(request.url.split('?')[0]) ||
            requestedHeaders.some((header) => header !== 'content-type')) {
          response.writeHead(403).end();
          return;
        }
        response.writeHead(204, {
          'Access-Control-Allow-Origin': origin,
          'Access-Control-Allow-Methods': 'POST',
          'Access-Control-Allow-Headers': 'Content-Type',
        }).end();
        return;
      }
      response.setHeader('Vary', 'Origin');
      if (allowedOrigin) response.setHeader('Access-Control-Allow-Origin', origin);
      app(request, response);
    }).listen(port, '127.0.0.1');
    await once(server, 'listening');
    if (stopping) return;
    input = createInterface({ input: process.stdin, crlfDelay: Infinity });
    input.on('SIGINT', stop);
    await commandLoop({ input, server, prisma: database.prisma, fixture, token, canWrite: () => !stopping });
  } catch {
    console.error('Simulator could not start or continue. Check the loopback port and disposable database.');
    process.exitCode = 1;
  } finally {
    input?.close();
    closeEventStreams();
    if (server?.listening) await new Promise((resolve) => server.close(resolve));
    try {
      if (provisioned && !guardLost) {
        await cleanup(database.prisma, fixture);
        console.log('Simulation fixtures removed.');
      } else if (provisioned) {
        throw new Error('Disposable lock lost.');
      }
    } catch {
      console.error('Fixture cleanup could not be verified. Dispose of the dedicated PostgreSQL instance.');
      process.exitCode = 1;
    } finally {
      try { await database?.disconnectDatabase(); } finally { await guard.end(); }
    }
  }
}

await main().catch(() => {
  console.error('Simulator shutdown did not complete cleanly.');
  process.exitCode = 1;
});
