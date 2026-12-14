import { isDeviceInControllerConfiguration } from '../middleware/device-auth.js';
import { isInventoryId } from './inventory.service.js';
import { effectiveDeviceStatus } from './device.service.js';
import { consistentEventReading } from './weight-resolution.service.js';

export const locateDurationMs = 30_000;
const pendingDurationMs = 120_000;
const returnDurationMs = 10_000;
const deliveryMs = 30_000;
const uuid = (value) => typeof value === 'string' && isInventoryId(value);
const safeGeneration = (value) => Number.isSafeInteger(value) && value > 0;
const utc = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

let cachedConfig;
let cachedControllers;
let enabled = new Set();

export function supportsLocateLease(deviceId) {
  const config = process.env.SMART_BOOKSHELF_LOCATE_LEASE_DEVICE_IDS;
  const controllers = process.env.SMART_BOOKSHELF_DEVICE_CONTROLLERS;
  if (config !== cachedConfig || controllers !== cachedControllers) {
    cachedConfig = config;
    cachedControllers = controllers;
    enabled = new Set();
    let ids;
    try {
      ids = JSON.parse(config ?? '[]');
    } catch {
      return false;
    }
    if (Array.isArray(ids) && ids.every(uuid)) {
      const normalized = ids.map((id) => id.toLowerCase());
      if (new Set(normalized).size === normalized.length &&
          normalized.every((id) => isDeviceInControllerConfiguration(controllers, id))) enabled = new Set(normalized);
    }
  }
  return enabled.has(deviceId);
}

export function leaseProfile(payload) {
  if (!payload || Object.getPrototypeOf(payload) !== Object.prototype || !safeGeneration(payload.generation)) return null;
  const size = Object.keys(payload).length;
  if (payload.mode === 'locate_lease' && size === 5 && payload.state === 'on' &&
      uuid(payload.copyId) && payload.durationMs === locateDurationMs) return 'on';
  if (!uuid(payload.targetCommandId) || !uuid(payload.borrowingId)) return null;
  if (payload.mode === 'locate_deadline' && size === 6 && [1, 2].includes(payload.revision) &&
      typeof payload.offAt === 'string' && utc.test(payload.offAt) && Number.isFinite(Date.parse(payload.offAt)) &&
      new Date(payload.offAt).toISOString() === payload.offAt) return 'deadline';
  if (payload.mode === 'locate_release' && size === 6 && payload.state === 'off' && payload.revision === 2) return 'off';
  return null;
}

const commandFields = {
  commandId: true, deviceId: true, sectionId: true, type: true, payload: true,
  issuedAt: true, expiresAt: true, status: true, acceptedAt: true, completedAt: true,
};

export async function latestLocateLease(transaction, deviceId) {
  const [command] = await transaction.$queryRaw`
    SELECT command_id AS "commandId" FROM device_commands
    WHERE device_id = ${deviceId}::uuid AND type = 'set_led' AND payload->>'mode' = 'locate_lease'
      AND jsonb_typeof(payload->'generation') = 'number' AND payload->>'generation' ~ '^[1-9][0-9]{0,15}$'
    ORDER BY length(payload->>'generation') DESC, payload->>'generation' DESC, issued_at DESC, command_id DESC
    LIMIT 1
  `;
  if (!command) return null;
  return transaction.deviceCommand.findUnique({ where: { commandId: command.commandId }, select: commandFields });
}

async function leaseActions(transaction, lease) {
  const rows = await transaction.deviceCommand.findMany({
    where: { deviceId: lease.deviceId, sectionId: lease.sectionId, type: 'set_led',
      payload: { path: ['targetCommandId'], equals: lease.commandId } },
    select: commandFields,
  });
  return rows.filter(({ payload }) => leaseProfile(payload) && payload.generation === lease.payload.generation)
    .sort((a, b) => b.payload.revision - a.payload.revision);
}

export async function currentLeaseCommand(transaction, deviceId, sectionId) {
  const lease = await latestLocateLease(transaction, deviceId);
  if (!lease || lease.sectionId !== sectionId || leaseProfile(lease.payload) !== 'on') return null;
  return (await leaseActions(transaction, lease))[0] ?? lease;
}

// A pending generation may never reach the controller. An older applied lease
// remains a maintenance/retirement concern until a newer ON is acknowledged.
export async function hasPotentiallyActiveLease(transaction, deviceId, now) {
  const leases = (await transaction.deviceCommand.findMany({
    where: { deviceId, type: 'set_led', acceptedAt: { not: null },
      expiresAt: { gt: new Date(now.getTime() - (locateDurationMs + pendingDurationMs + returnDurationMs)) },
      payload: { path: ['mode'], equals: 'locate_lease' } },
    select: commandFields,
  })).filter(({ payload }) => leaseProfile(payload) === 'on')
    .sort((a, b) => b.payload.generation - a.payload.generation);
  for (const lease of leases) {
    const actions = await leaseActions(transaction, lease);
    const released = actions.some(({ payload, status }) => leaseProfile(payload) === 'off' && status === 'completed');
    const base = (lease.completedAt ?? lease.expiresAt).getTime() + locateDurationMs;
    const terminalDeadline = actions.find(({ payload, status }) =>
      payload.revision === 2 && leaseProfile(payload) === 'deadline' && status === 'completed');
    const potentialDeadline = terminalDeadline ? Date.parse(terminalDeadline.payload.offAt) : actions.reduce((deadline, action) =>
      leaseProfile(action.payload) === 'deadline' && action.acceptedAt
        ? Math.max(deadline, Date.parse(action.payload.offAt)) : deadline, base);
    if (!released && potentialDeadline > now.getTime()) return true;
    if (lease.completedAt) return false;
  }
  return false;
}

export async function queueManagedLocate(transaction, led, sectionId, copyId, now) {
  const latest = await latestLocateLease(transaction, led.deviceId);
  if (latest && leaseProfile(latest.payload) !== 'on') return { error: 'LED_COMMAND_IN_PROGRESS' };
  const reusableUntil = latest?.completedAt
    ? latest.completedAt.getTime() + locateDurationMs : latest?.expiresAt.getTime();
  if (latest && latest.sectionId === sectionId && latest.payload.copyId === copyId &&
      ['queued', 'accepted', 'completed'].includes(latest.status) && reusableUntil > now.getTime()) {
    const intervening = await transaction.borrowing.findFirst({
      where: { copyId, removalEvent: { sectionId, resolvedAt: { gte: latest.issuedAt } } },
      select: { borrowingId: true },
    });
    if (!intervening) return { commandId: latest.commandId };
  }
  const generation = (latest?.payload.generation ?? 0) + 1;
  if (!safeGeneration(generation)) return { error: 'LED_COMMAND_IN_PROGRESS' };
  return transaction.deviceCommand.create({
    data: { deviceId: led.deviceId, sectionId, type: 'set_led', issuedAt: now,
      expiresAt: new Date(now.getTime() + deliveryMs),
      payload: { state: 'on', mode: 'locate_lease', copyId, generation, durationMs: locateDurationMs } },
    select: { commandId: true },
  });
}

async function findLeaseBorrowing(transaction, lease) {
  const { sectionId, completedAt } = lease;
  const initialDeadline = new Date(completedAt.getTime() + locateDurationMs);
  const borrowing = await transaction.borrowing.findFirst({
    where: { copyId: lease.payload.copyId, removedAt: { gt: completedAt },
      removalEvent: { sectionId, direction: 'removal', resolutionStatus: 'resolved',
        resolvedAt: { gt: completedAt, lt: initialDeadline },
        reading: { receivedAt: { gt: completedAt } },
        copies: { some: { copyId: lease.payload.copyId } } } },
    orderBy: [{ removedAt: 'asc' }, { borrowingId: 'asc' }],
    include: { removalEvent: { include: { reading: true } }, returnEvent: {
      include: { reading: true, copies: { select: { copyId: true } } },
    } },
  });
  if (!borrowing || !consistentEventReading(borrowing.removalEvent, borrowing.removalEvent.reading) ||
      borrowing.removedAt.getTime() !== borrowing.removalEvent.reading.measuredAt.getTime() ||
      borrowing.removalEvent.resolvedAt < borrowing.removalEvent.detectedAt) return null;
  return borrowing;
}

function leaseDecision(lease, borrowing) {
  const common = { targetCommandId: lease.commandId, generation: lease.payload.generation, borrowingId: borrowing.borrowingId };
  const removalTime = borrowing.removalEvent.resolvedAt.getTime();
  const pendingDeadline = removalTime + pendingDurationMs;
  if (borrowing.confirmedAt) {
    const confirmed = borrowing.confirmedAt.getTime();
    if (confirmed < removalTime || confirmed >= pendingDeadline) return null;
    return { payload: { ...common, state: 'off', mode: 'locate_release', revision: 2 },
      expiresAt: new Date(confirmed + deliveryMs) };
  }
  if (borrowing.lifecycleStatus === 'returned_unconfirmed') {
    const returned = borrowing.returnEvent;
    if (!returned?.resolvedAt || returned.sectionId !== lease.sectionId || returned.direction !== 'return' ||
        returned.resolutionStatus !== 'resolved' || returned.resolvedAt < returned.detectedAt ||
        !returned.copies.some(({ copyId }) => copyId === borrowing.copyId) ||
        !consistentEventReading(returned, returned.reading) ||
        borrowing.returnedAt?.getTime() !== returned.reading.measuredAt.getTime() ||
        returned.reading.measuredAt < borrowing.removedAt || returned.resolvedAt.getTime() >= pendingDeadline) return null;
    const offAt = new Date(returned.resolvedAt.getTime() + returnDurationMs);
    return { payload: { ...common, mode: 'locate_deadline', revision: 2, offAt: offAt.toISOString() },
      expiresAt: new Date(offAt.getTime() + deliveryMs) };
  }
  if (borrowing.lifecycleStatus !== 'awaiting_borrower_name') return null;
  const offAt = new Date(pendingDeadline);
  return { payload: { ...common, mode: 'locate_deadline', revision: 1, offAt: offAt.toISOString() }, expiresAt: offAt };
}

export async function prepareLocateLease(device) {
  if (device.type !== 'led' || !supportsLocateLease(device.deviceId)) return;
  const { prisma } = await import('../config/database.js');
  await prisma.$transaction(async (transaction) => {
    const [section] = await transaction.$queryRaw`
      SELECT section_id FROM sections WHERE section_id = ${device.sectionId}::uuid FOR KEY SHARE NOWAIT
    `;
    if (!section) return;
    const [led] = await transaction.$queryRaw`
      SELECT status::text AS status, last_seen_at AS "lastSeenAt" FROM devices
      WHERE device_id = ${device.deviceId}::uuid AND section_id = ${device.sectionId}::uuid
        AND type = 'led' AND retired_at IS NULL FOR UPDATE NOWAIT
    `;
    const [{ now }] = await transaction.$queryRaw`SELECT date_trunc('milliseconds', clock_timestamp()) AS now`;
    if (!led || effectiveDeviceStatus(led, now) !== 'online') return;
    const lease = await latestLocateLease(transaction, device.deviceId);
    if (!lease || lease.sectionId !== device.sectionId || leaseProfile(lease.payload) !== 'on' ||
        lease.status !== 'completed' || !lease.completedAt ||
        now.getTime() >= lease.completedAt.getTime() + locateDurationMs + pendingDurationMs + returnDurationMs + deliveryMs) return;
    const existing = (await leaseActions(transaction, lease))[0];
    if (existing?.payload.revision === 2) return;
    const borrowing = await findLeaseBorrowing(transaction, lease);
    if (!borrowing || (existing && existing.payload.borrowingId !== borrowing.borrowingId)) return;
    const decision = leaseDecision(lease, borrowing);
    if (!decision || decision.expiresAt <= now || existing?.payload.revision === decision.payload.revision) return;
    await transaction.deviceCommand.create({ data: {
      deviceId: device.deviceId, sectionId: device.sectionId, type: 'set_led', issuedAt: now, ...decision,
    } });
  }, { isolationLevel: 'ReadCommitted', maxWait: 1000, timeout: 2000 });
}
