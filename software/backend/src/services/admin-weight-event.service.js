import { recordAdminAudit } from './admin-audit.js';
import { authorizeAdminTransaction } from './admin-sessions.js';
import { lockAdminSection, setSectionReconciliation } from './admin-section.service.js';
import { encodeCursor } from './inventory.service.js';
import { isResolutionLockBusy, lockWeightResolution } from './resolution-locks.js';
import { consistentEventReading, validUnresolvedCandidates } from './weight-resolution.service.js';
import { verifyRestoredInventory } from './admin-reconciliation.service.js';

export const openEventStatuses = ['awaiting_candidate_selection', 'unmatched', 'awaiting_admin_resolution'];
const summary = { weightEventId: true, sectionId: true, direction: true, resolutionStatus: true,
  previousWeightGrams: true, currentWeightGrams: true, deltaWeightGrams: true, detectedAt: true, resolvedAt: true };
const policy = { entityType: 'weight_event', operation: 'update', idField: 'weightEventId',
  reasons: ['invalid_detection'], fields: {
    weightEventId: { type: 'uuid' }, sectionId: { type: 'uuid' }, direction: { type: 'text' },
    resolutionStatus: { type: 'text' }, resolvedAt: { type: 'timestamp', nullable: true },
  } };
const restoredReason = 'physical_inventory_restored';
const restorationPolicy = { ...policy, reasons: [restoredReason], fields: {
  ...policy.fields, restorationReadingId: { type: 'uuid', nullable: true },
  presentCopyIds: { type: 'text', nullable: true }, physicalInventoryConfirmed: { type: 'boolean' },
} };

export function weightEventCursorScope(filters) {
  return `\0admin-weight-events:${JSON.stringify(filters)}`;
}

export async function listAdminWeightEvents(filters, limit, after) {
  const { prisma } = await import('../config/database.js');
  const { sectionId, resolutionStatus, from, to } = filters;
  const rows = await prisma.weightEvent.findMany({
    where: { sectionId, resolutionStatus, weightEventId: after ? { gt: after } : undefined,
      detectedAt: { gte: from, lt: to } },
    select: summary, orderBy: { weightEventId: 'asc' }, take: limit + 1,
  });
  const items = rows.slice(0, limit);
  return { items, nextCursor: rows.length > limit ? encodeCursor(items.at(-1).weightEventId, weightEventCursorScope(filters)) : null };
}

function projectCandidates(value) {
  if (!Array.isArray(value)) return [];
  return value.slice(0, 64).filter(Array.isArray).map((group) => group.slice(0, 24)
    .filter((copy) => copy && typeof copy.copyId === 'string' && typeof copy.bookId === 'string' && typeof copy.title === 'string')
    .map(({ copyId, bookId, title, originalSectionId }) => ({
      copyId, bookId, title, ...(typeof originalSectionId === 'string' && { originalSectionId }),
    })));
}

export async function getAdminWeightEventDetail(weightEventId) {
  const { prisma } = await import('../config/database.js');
  return prisma.$transaction(async (transaction) => {
    const row = await transaction.weightEvent.findUnique({ where: { weightEventId }, select: {
      ...summary, candidateCombinations: true,
      reading: { select: { readingId: true, deviceId: true, sectionId: true, sensorId: true,
        sequence: true, weightGrams: true, stable: true, processingStatus: true, measuredAt: true, receivedAt: true } },
      section: { select: { baselineReadingId: true, baselineWeightGrams: true,
        baselineVerifiedAt: true, requiresReconciliation: true } },
      copies: { select: { copyId: true }, orderBy: { copyId: 'asc' } },
    } });
    if (!row) return null;
    const { candidateCombinations, reading, section, copies, ...event } = row;
    const history = await transaction.auditLog.findMany({
      where: { entityType: 'weight_event', entityId: weightEventId },
      orderBy: [{ createdAt: 'desc' }, { auditId: 'desc' }], take: 20,
      select: { action: true, createdAt: true, reason: true },
    });
    return { ...event, reading: { ...reading, sequence: reading.sequence.toString() }, baseline: section,
      candidateCombinations: projectCandidates(candidateCombinations),
      confirmedCopyIds: copies.map(({ copyId }) => copyId), resolutionHistory: history };
  }, { isolationLevel: 'RepeatableRead' });
}

function snapshot({ weightEventId, sectionId, direction, resolutionStatus, resolvedAt }) {
  return { weightEventId, sectionId, direction, resolutionStatus, resolvedAt };
}

export async function dismissAdminWeightEvent(context, weightEventId, restoration) {
  const { prisma } = await import('../config/database.js');
  const where = { weightEventId };
  try {
    return await prisma.$transaction(async (transaction) => {
      await transaction.$queryRaw`SELECT set_config('lock_timeout', '2s', true)`;
      const proof = await authorizeAdminTransaction(transaction, context);
      if (!proof) return { outcome: 'unauthorized' };
      await lockWeightResolution(transaction);
      const candidate = await transaction.weightEvent.findUnique({ where, select: { sectionId: true } });
      if (!candidate) return { outcome: 'missing' };
      const section = await lockAdminSection(transaction, candidate.sectionId);
      if (section.outcome) return { outcome: 'busy' };
      const [locked] = await transaction.$queryRaw`
        SELECT weight_event_id FROM weight_events WHERE weight_event_id = ${weightEventId}::uuid FOR UPDATE
      `;
      if (!locked) return { outcome: 'missing' };
      const prior = await transaction.weightEvent.findUniqueOrThrow({ where, select: { ...summary,
        reading: true, candidateCombinations: true,
        _count: { select: { copies: true, removalBorrowings: true, returnBorrowings: true } },
      } });
      const { reading, _count, candidateCombinations: _candidates, ...event } = prior;
      if (prior.sectionId !== candidate.sectionId || Object.values(_count).some(Boolean) ||
          !consistentEventReading(prior, reading)) return { outcome: 'conflict' };
      const reason = restoration ? restoredReason : 'invalid_detection';
      if (prior.resolutionStatus === 'dismissed') {
        const evidence = await transaction.auditLog.findFirst({ where: {
          entityType: 'weight_event', entityId: weightEventId, reason,
        }, select: { newData: true } });
        const sameRestoration = !restoration || (evidence?.newData?.restorationReadingId === restoration.readingId &&
          evidence.newData.presentCopyIds === (restoration.presentCopyIds?.join(',') ?? restoration.presentCopyDigest) &&
          evidence.newData.resolvedAt === event.resolvedAt?.toISOString() &&
          evidence.newData.physicalInventoryConfirmed === true);
        return evidence && sameRestoration ? { event } : { outcome: 'conflict' };
      }
      if (!openEventStatuses.includes(prior.resolutionStatus) || prior.resolvedAt !== null) return { outcome: 'conflict' };
      if (restoration && (!(event.resolutionStatus === 'unmatched' ||
          (event.direction === 'return' && event.resolutionStatus === 'awaiting_admin_resolution') ||
          (restoration.presentCopyDigest && event.direction === 'removal')) ||
          !validUnresolvedCandidates(prior) || !await verifyRestoredInventory(transaction, event, restoration))) {
        return { outcome: 'conflict' };
      }
      const [{ now }] = await transaction.$queryRaw`SELECT date_trunc('milliseconds', clock_timestamp()) AS now`;
      if (now < prior.detectedAt) return { outcome: 'conflict' };
      const updated = await transaction.weightEvent.update({ where, data: { resolutionStatus: 'dismissed', resolvedAt: now }, select: summary });
      await recordAdminAudit(transaction, proof, restoration ? restorationPolicy : policy, {
        entityId: weightEventId, reason,
        previousData: { ...snapshot(prior), ...(restoration && {
          restorationReadingId: null, presentCopyIds: null, physicalInventoryConfirmed: false,
        }) },
        newData: { ...snapshot(updated), ...(restoration && {
          restorationReadingId: restoration.readingId,
          presentCopyIds: restoration.presentCopyIds?.join(',') ?? restoration.presentCopyDigest,
          physicalInventoryConfirmed: true,
        }) },
      });
      await setSectionReconciliation(transaction, proof, section.section, restoration ? restoredReason : 'weight_event_dismissed');
      return { event: updated };
    }, { isolationLevel: 'ReadCommitted', maxWait: 2000, timeout: 5000 });
  } catch (error) {
    if (isResolutionLockBusy(error) || ['P2028', 'P2034'].includes(error.code)) return { outcome: 'busy' };
    throw error;
  }
}
