import { recordAdminAudit } from './admin-audit.js';
import { authorizeAdminTransaction } from './admin-sessions.js';
import { lockAdminSection, manualHoldBoundary } from './admin-section.service.js';
import { verifyCancellationInventory } from './admin-reconciliation.service.js';
import { isResolutionLockBusy, lockWeightResolution } from './resolution-locks.js';
import { consistentEventReading } from './weight-resolution.service.js';

export const borrowingCancellationReason = 'incorrect_borrowing';

const uuid = { type: 'uuid' };
const text = { type: 'text' };
const timestamp = { type: 'timestamp' };
const optional = (field) => ({ ...field, nullable: true });
const policy = { entityType: 'borrowing', operation: 'update', idField: 'borrowingId',
  reasons: [borrowingCancellationReason], fields: {
    borrowingId: uuid, copyId: uuid, sectionId: uuid, removalEventId: uuid, lifecycleStatus: text,
    copyStatus: text, cancelledAt: optional(timestamp), cancelledByAdminId: optional(uuid),
    cancellationReason: optional(text), readingId: optional(uuid), deviceId: optional(uuid),
    sensorId: optional(text), presentCopyIds: optional(text), physicalInventoryConfirmed: { type: 'boolean' },
  } };

const select = {
  borrowingId: true, copyId: true, removedAt: true, confirmedAt: true, returnedAt: true,
  removalEventId: true, returnEventId: true, lifecycleStatus: true, cancelledAt: true,
  cancelledByAdminId: true, cancellationReason: true,
};
const conflict = { outcome: 'conflict' };

function cancellationReceipt(loan, sectionId, request) {
  return { ...loan, sectionId, readingId: request.readingId, ...(request.presentCopyIds
    ? { presentCopyIds: request.presentCopyIds } : { presentCopyCount: request.presentCopyCount, presentCopyDigest: request.presentCopyDigest }),
    copyStatus: 'available', requiresReconciliation: true };
}

async function replayCancellation(transaction, loan, sectionId, request) {
  const prior = await transaction.auditLog.findFirst({
    where: { entityType: 'borrowing', entityId: loan.borrowingId, action: 'borrowing.update',
      reason: borrowingCancellationReason, adminId: loan.cancelledByAdminId ?? undefined },
    select: { newData: true },
  });
  const evidence = prior?.newData;
  if (!loan.cancelledAt || !loan.cancelledByAdminId || loan.cancellationReason !== request.reason ||
      evidence?.lifecycleStatus !== 'cancelled' || evidence.cancelledAt !== loan.cancelledAt.toISOString() ||
      evidence.sectionId !== sectionId || evidence.copyId !== loan.copyId || evidence.removalEventId !== loan.removalEventId ||
      evidence.readingId !== request.readingId ||
      evidence.presentCopyIds !== (request.presentCopyIds?.join(',') ?? request.presentCopyDigest) ||
      evidence.copyStatus !== 'available' || evidence.physicalInventoryConfirmed !== true) return conflict;
  return { receipt: cancellationReceipt(loan, sectionId, request) };
}

function validOpenLoan(loan, copy, removal, sectionId) {
  const pending = loan.lifecycleStatus === 'awaiting_borrower_name';
  const confirmed = loan.lifecycleStatus === 'borrowed';
  return ((pending && loan.borrowerName === null && loan.confirmedAt === null) ||
      (confirmed && loan.borrowerName?.trim() && loan.confirmedAt >= removal.resolvedAt)) &&
    loan.returnedAt === null && loan.returnEventId === null && loan.cancelledAt === null &&
    loan.cancelledByAdminId === null && loan.cancellationReason === null &&
    copy.sectionId === sectionId && copy.archivedAt === null && copy.status === loan.lifecycleStatus &&
    removal.sectionId === sectionId && removal.direction === 'removal' && removal.resolutionStatus === 'resolved' &&
    removal.resolvedAt && removal.resolvedAt >= removal.detectedAt &&
    removal.copies.some(({ copyId }) => copyId === loan.copyId) &&
    consistentEventReading(removal, removal.reading) && loan.removedAt.getTime() === removal.reading.measuredAt.getTime();
}

function cancellationAudit(loan, sectionId, copyStatus, evidence) {
  const { borrowingId, copyId, removalEventId, lifecycleStatus, cancelledAt, cancelledByAdminId, cancellationReason } = loan;
  return { borrowingId, copyId, sectionId, removalEventId, lifecycleStatus, copyStatus, cancelledAt,
    cancelledByAdminId, cancellationReason, readingId: evidence?.readingId ?? null,
    deviceId: evidence?.deviceId ?? null, sensorId: evidence?.sensorId ?? null,
    presentCopyIds: evidence?.presentCopyIds?.join(',') ?? evidence?.presentCopyDigest ?? null, physicalInventoryConfirmed: Boolean(evidence) };
}

export async function cancelAdminBorrowing(context, borrowingId, request) {
  const { prisma } = await import('../config/database.js');
  try {
    return await prisma.$transaction(async (transaction) => {
      await transaction.$queryRaw`SELECT set_config('lock_timeout', '2s', true)`;
      const proof = await authorizeAdminTransaction(transaction, context);
      if (!proof) return { outcome: 'unauthorized' };
      await lockWeightResolution(transaction);
      const where = { borrowingId };
      const target = await transaction.borrowing.findUnique({
        where, select: { removalEvent: { select: { sectionId: true } } },
      });
      if (!target) return { outcome: 'missing' };
      const { sectionId } = target.removalEvent;
      const locked = await lockAdminSection(transaction, sectionId);
      if (!locked.section) return { outcome: 'busy' };
      const existing = await transaction.borrowing.findUniqueOrThrow({ where, select });
      if (existing.lifecycleStatus === 'cancelled') return replayCancellation(transaction, existing, sectionId, request);
      if (!locked.section.requiresReconciliation ||
          !['awaiting_borrower_name', 'borrowed'].includes(existing.lifecycleStatus)) return conflict;
      const section = await transaction.section.findUniqueOrThrow({
        where: { sectionId }, select: { baselineReadingId: true, baselineVerifiedAt: true },
      });
      const heldAt = await manualHoldBoundary(transaction, sectionId, section.baselineReadingId);
      if (!heldAt || (section.baselineVerifiedAt && heldAt < section.baselineVerifiedAt)) return conflict;
      const boundary = new Date(Math.max(heldAt, existing.removedAt, existing.confirmedAt ?? 0));
      const reading = await verifyCancellationInventory(transaction, {
        sectionId, copyId: existing.copyId, boundary,
      }, request);
      if (!reading) return conflict;

      // The inventory assessment locks the Section's copies and loans before
      // rereading the target and committing either lifecycle change.
      const { copy, removalEvent, ...prior } = await transaction.borrowing.findUniqueOrThrow({
        where, include: { copy: true, removalEvent: {
          include: { reading: true, copies: { select: { copyId: true } } },
        } },
      });
      if (!validOpenLoan(prior, copy, removalEvent, sectionId) ||
          reading.measuredAt <= removalEvent.resolvedAt || reading.receivedAt <= removalEvent.resolvedAt) return conflict;
      const [{ now }] = await transaction.$queryRaw`SELECT date_trunc('milliseconds', clock_timestamp()) AS now`;
      if (now < reading.measuredAt || now < reading.receivedAt) return conflict;

      const updated = await transaction.borrowing.update({ where, select, data: {
        lifecycleStatus: 'cancelled', cancelledAt: now, cancelledByAdminId: proof.admin.adminId,
        cancellationReason: request.reason,
      } });
      await transaction.bookCopy.update({ where: { copyId: copy.copyId }, data: { status: 'available' } });
      await recordAdminAudit(transaction, proof, policy, {
        entityId: borrowingId, reason: request.reason,
        previousData: cancellationAudit(prior, sectionId, copy.status),
        newData: cancellationAudit(updated, sectionId, 'available', { ...reading,
          presentCopyIds: request.presentCopyIds, presentCopyDigest: request.presentCopyDigest }),
      });
      return { receipt: cancellationReceipt(updated, sectionId, request) };
    }, { isolationLevel: 'ReadCommitted', maxWait: 2000, timeout: 5000 });
  } catch (error) {
    if (isResolutionLockBusy(error) || ['P2028', 'P2034'].includes(error.code)) return { outcome: 'busy' };
    throw error;
  }
}
