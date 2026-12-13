import { recordAdminAudit } from './admin-audit.js';
import { authorizeAdminTransaction } from './admin-sessions.js';
import { isResolutionLockBusy, lockWeightResolution } from './resolution-locks.js';
import { activeRegistrationStates } from './weight-detection.service.js';
import { afterWeightBoundary, sectionCapacity } from './section-capacity.service.js';
import { effectiveDeviceStatus } from './device.service.js';
import { maxReadingAgeMs, timelyWeightObservation } from './weight-reading.service.js';

const select = { sectionId: true, shelfId: true, position: true, side: true, requiresReconciliation: true };
const policy = { entityType: 'section', operation: 'update', idField: 'sectionId',
  reasons: ['manual_reconciliation_required', 'weight_sensor_registered', 'weight_sensor_corrected', 'weight_sensor_retired',
    'inventory_corrected', 'weight_event_dismissed', 'physical_inventory_restored'], fields: {
  sectionId: { type: 'uuid' }, shelfId: { type: 'uuid' }, position: { type: 'number' },
  side: { type: 'text' }, requiresReconciliation: { type: 'boolean' },
} };
const manualHoldReason = 'manual_reconciliation_required';
const capacityReason = 'section_capacity_changed';
const capacityPolicy = { ...policy, reasons: [capacityReason], fields: {
  ...policy.fields, maxWeightGrams: { type: 'text', nullable: true },
  heldAt: { type: 'timestamp', nullable: true },
} };
const manualHoldPolicy = { ...policy, fields: {
  ...policy.fields, baselineReadingId: { type: 'uuid', nullable: true },
  heldAt: { type: 'timestamp', nullable: true },
} };

export async function manualHoldBoundary(transaction, sectionId, baselineReadingId) {
  const audit = await transaction.auditLog.findFirst({
    where: { entityType: 'section', entityId: sectionId, action: 'section.update', reason: manualHoldReason },
    orderBy: [{ createdAt: 'desc' }, { auditId: 'desc' }], select: { newData: true },
  });
  const evidence = audit?.newData;
  if (evidence?.requiresReconciliation !== true || evidence.baselineReadingId !== baselineReadingId) return null;
  const time = Date.parse(evidence.heldAt);
  return Number.isFinite(time) ? new Date(time) : null;
}

export async function lockAdminSections(transaction, sectionIds) {
  const where = { sectionId: { in: sectionIds } };
  const candidates = await transaction.section.findMany({
    where, orderBy: { sectionId: 'asc' },
    select: { sectionId: true, shelfId: true, shelf: { select: { bookcaseId: true } } },
  });
  const parents = new Map(candidates.map(({ shelfId, shelf }) => [shelfId, shelf.bookcaseId]));
  for (const bookcaseId of [...new Set(parents.values())].sort()) {
    const [bookcase] = await transaction.$queryRaw`
      SELECT bookcase_id FROM bookcases WHERE bookcase_id = ${bookcaseId}::uuid FOR KEY SHARE
    `;
    if (!bookcase) return { outcome: 'busy' };
  }
  for (const shelfId of [...parents.keys()].sort()) {
    const [shelf] = await transaction.$queryRaw`
      SELECT shelf_id FROM shelves WHERE shelf_id = ${shelfId}::uuid AND bookcase_id = ${parents.get(shelfId)}::uuid FOR SHARE
    `;
    if (!shelf) return { outcome: 'busy' };
  }
  // These locks also block new registration FK references until commit.
  for (const { sectionId, shelfId } of candidates) {
    const [section] = await transaction.$queryRaw`
      SELECT section_id FROM sections WHERE section_id = ${sectionId}::uuid AND shelf_id = ${shelfId}::uuid FOR UPDATE
    `;
    if (!section) return { outcome: 'busy' };
  }
  const lockedIds = candidates.map(({ sectionId }) => sectionId);
  return { sections: await transaction.section.findMany({
    where: { sectionId: { in: lockedIds } }, orderBy: { sectionId: 'asc' }, select,
  }) };
}

export async function lockAdminSection(transaction, sectionId) {
  const locked = await lockAdminSections(transaction, [sectionId]);
  if (locked.outcome) return locked;
  const [section] = locked.sections;
  return section ? { section } : { outcome: 'missing' };
}

export async function setSectionReconciliation(transaction, authorization, previousData, reason) {
  if (previousData.requiresReconciliation) return previousData;
  const { sectionId } = previousData;
  const section = await transaction.section.update({ where: { sectionId }, data: { requiresReconciliation: true }, select });
  await recordAdminAudit(transaction, authorization, policy, { entityId: sectionId, previousData, newData: section, reason });
  return section;
}

async function updateCapacity(transaction, proof, previous, proposed) {
  const where = { sectionId: previous.sectionId };
  const section = await transaction.section.findUniqueOrThrow({ where });
  const capacity = await sectionCapacity(transaction, section);
  if (section.maxWeightGrams?.equals(proposed)) return { section: { ...previous, capacity: capacity.view } };
  const active = await transaction.registrationSession.findFirst({
    where: { ...where, state: { in: activeRegistrationStates } }, select: { registrationId: true },
  });
  if (active) return { outcome: 'capacityRegistration', details: active };
  const details = { sectionId: previous.sectionId, proposedMaxWeightGrams: proposed };
  if (capacity.reserved.gt(proposed)) return { outcome: 'capacityReserved', details: {
    ...details, reservedWeightGrams: capacity.reserved.toFixed(),
  } };
  const [sensor] = await transaction.$queryRaw`
    SELECT device_id AS "deviceId", status::text, sensor_id AS "sensorId", last_seen_at AS "lastSeenAt"
    FROM devices WHERE section_id = ${previous.sectionId}::uuid AND type = 'weight_sensor'
      AND retired_at IS NULL FOR UPDATE NOWAIT
  `;
  const [{ heldAt }] = await transaction.$queryRaw`SELECT date_trunc('milliseconds', clock_timestamp()) AS "heldAt"`;
  const commissioned = Boolean(sensor || section.baselineReadingId || section.weightMeasuredAt);
  const reduction = capacity.maximum?.gt(proposed) ?? true;
  const latest = sensor && await transaction.weightReading.findFirst({
    where: { deviceId: sensor.deviceId }, orderBy: [{ sequence: 'desc' }, { readingId: 'desc' }],
  });
  const trustworthy = latest && effectiveDeviceStatus(sensor, heldAt) === 'online' &&
    latest.sectionId === previous.sectionId && latest.sensorId === sensor.sensorId &&
    latest.stable && ['queued', 'processed'].includes(latest.processingStatus) &&
    afterWeightBoundary(section, latest) && latest.measuredAt <= heldAt && latest.receivedAt <= heldAt &&
    heldAt - latest.measuredAt <= maxReadingAgeMs && heldAt - latest.receivedAt <= maxReadingAgeMs &&
    timelyWeightObservation(latest.measuredAt, latest.receivedAt);
  if (commissioned && reduction && !trustworthy) return { outcome: 'capacityMeasurement', details };
  if (trustworthy && latest.weightGrams.gt(proposed)) return { outcome: 'capacityMeasured', details: {
    ...details, currentMeasuredWeightGrams: latest.weightGrams.toFixed(),
  } };
  const next = await transaction.section.update({ where, data: { maxWeightGrams: proposed,
    ...(commissioned && { weightEvidenceAfter: new Date(Math.max(heldAt, section.weightEvidenceAfter ?? 0)) }),
    requiresReconciliation: commissioned || previous.requiresReconciliation }, select });
  await recordAdminAudit(transaction, proof, capacityPolicy, { entityId: previous.sectionId, reason: capacityReason,
    previousData: { ...previous, maxWeightGrams: section.maxWeightGrams?.toFixed() ?? null, heldAt: null },
    newData: { ...next, maxWeightGrams: proposed, heldAt } });
  return { section: { ...next, capacity: { ...capacity.view, source: 'configured', maxWeightGrams: proposed,
    effectiveMaxWeightGrams: proposed, remainingWeightGrams: capacity.reserved.negated().plus(proposed).toFixed() } } };
}

export async function holdSection(context, sectionId, proposedCapacity) {
  const { prisma } = await import('../config/database.js');
  try {
    return await prisma.$transaction(async (transaction) => {
      await transaction.$queryRaw`SELECT set_config('lock_timeout', '2s', true)`;
      const authorization = await authorizeAdminTransaction(transaction, context);
      if (!authorization) return { outcome: 'unauthorized' };
      await lockWeightResolution(transaction);

      const locked = await lockAdminSection(transaction, sectionId);
      if (locked.outcome) return locked;
      if (proposedCapacity !== undefined) return updateCapacity(transaction, authorization, locked.section, proposedCapacity);

      const registration = await transaction.registrationSession.findFirst({
        where: { sectionId, state: { in: activeRegistrationStates } }, select: { registrationId: true },
      });
      if (registration) return { outcome: 'registrationActive' };
      const previous = locked.section;
      const where = { sectionId };
      const { baselineReadingId } = await transaction.section.findUniqueOrThrow({ where, select: { baselineReadingId: true } });
      if (previous.requiresReconciliation) {
        if (await manualHoldBoundary(transaction, sectionId, baselineReadingId)) return { section: previous };
        const openLoan = await transaction.borrowing.findFirst({
          where: { copy: { sectionId }, lifecycleStatus: { in: ['awaiting_borrower_name', 'borrowed'] } },
          select: { borrowingId: true },
        });
        if (!openLoan) return { section: previous };
      }
      const section = previous.requiresReconciliation ? previous :
        await transaction.section.update({ where, data: { requiresReconciliation: true }, select });
      const [{ heldAt }] = await transaction.$queryRaw`SELECT date_trunc('milliseconds', clock_timestamp()) AS "heldAt"`;
      await recordAdminAudit(transaction, authorization, manualHoldPolicy, {
        entityId: sectionId, reason: manualHoldReason,
        previousData: { ...previous, baselineReadingId, heldAt: null },
        newData: { ...section, baselineReadingId, heldAt },
      });
      return { section };
    }, { isolationLevel: 'ReadCommitted', maxWait: 2000, timeout: 5000 });
  } catch (error) {
    if (isResolutionLockBusy(error) || ['P2028', 'P2034'].includes(error.code)) return { outcome: 'busy' };
    throw error;
  }
}
