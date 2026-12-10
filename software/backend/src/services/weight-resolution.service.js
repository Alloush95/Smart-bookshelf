import { Prisma } from '../generated/prisma/client.ts';
import { matchQueuedWeightReading } from './weight-matching.service.js';

const ExactDecimal = Prisma.Decimal.clone({ precision: 70 });
const openBorrowing = {
  returnedAt: null, lifecycleStatus: { in: ['awaiting_borrower_name', 'borrowed'] },
};

function sameCopies(ids, expected) {
  return ids.length === expected.length && new Set(ids).size === expected.length &&
    ids.every((id) => expected.includes(id));
}

function existingRemovalResult(event, reading) {
  const copyIds = event.copies.map(({ copyId }) => copyId);
  const candidates = event.candidateCombinations;
  if (reading.processingStatus !== 'processed' || !reading.stable || event.sectionId !== reading.sectionId ||
      event.direction !== 'removal' || event.resolutionStatus !== 'resolved' || !event.resolvedAt ||
      event.detectedAt < reading.measuredAt || event.detectedAt < reading.receivedAt || event.resolvedAt < event.detectedAt ||
      !event.currentWeightGrams.eq(reading.weightGrams) || !event.deltaWeightGrams.lt(0) ||
      !new ExactDecimal(event.currentWeightGrams.toString()).minus(event.previousWeightGrams.toString())
        .eq(event.deltaWeightGrams.toString()) ||
      copyIds.length === 0 || !Array.isArray(candidates) || candidates.length !== 1 ||
      !Array.isArray(candidates[0]) || !sameCopies(candidates[0].map((copy) => copy?.copyId), copyIds) ||
      !sameCopies(event.removalBorrowings.map(({ copyId }) => copyId), copyIds) ||
      event.removalBorrowings.some((borrowing) =>
        borrowing.removedAt.getTime() !== reading.measuredAt.getTime() ||
        (borrowing.lifecycleStatus === 'awaiting_borrower_name' && (
          borrowing.copy.status !== 'awaiting_borrower_name' || borrowing.copy.sectionId !== reading.sectionId
        )))) {
    return { outcome: 'blocked', reason: 'EXISTING_REMOVAL_INCONSISTENT' };
  }
  return { outcome: 'already_resolved', weightEventId: event.weightEventId, copyIds: copyIds.sort() };
}

function requireCount(operation, expected, actual) {
  if (actual !== expected) throw new Error(`Removal resolution could not complete ${operation}.`);
}

export async function resolveUniqueRemoval({ sectionId, readingId, noiseToleranceGrams, matchingToleranceGrams }) {
  const { prisma } = await import('../config/database.js');
  try {
    return await prisma.$transaction(async (transaction) => {
      const [section] = await transaction.$queryRaw`
        SELECT baseline_weight_g AS "baselineWeightGrams"
        FROM sections WHERE section_id = ${sectionId}::uuid FOR UPDATE
      `;
      if (!section) return { outcome: 'blocked', reason: 'SECTION_NOT_FOUND' };
      await transaction.$queryRaw`
        SELECT device_id FROM devices
        WHERE section_id = ${sectionId}::uuid AND retired_at IS NULL AND type = 'weight_sensor'
        FOR UPDATE
      `;
      const [reading] = await transaction.$queryRaw`
        SELECT stable, weight_g AS "weightGrams", section_id AS "sectionId",
               measured_at AS "measuredAt", received_at AS "receivedAt",
               processing_status::text AS "processingStatus"
        FROM weight_readings
        WHERE reading_id = ${readingId}::uuid AND section_id = ${sectionId}::uuid FOR UPDATE
      `;
      if (!reading) return { outcome: 'blocked', reason: 'READING_NOT_FOUND' };

      const existing = await transaction.weightEvent.findUnique({
        where: { readingId },
        include: {
          copies: { select: { copyId: true } },
          removalBorrowings: { select: {
            copyId: true, removedAt: true, lifecycleStatus: true, copy: { select: { status: true, sectionId: true } },
          } },
        },
      });
      if (existing) {
        if (['awaiting_candidate_selection', 'unmatched', 'awaiting_admin_resolution'].includes(existing.resolutionStatus)) {
          return { outcome: 'blocked', reason: 'WEIGHT_EVENT_UNRESOLVED' };
        }
        return existingRemovalResult(existing, reading);
      }

      // Locate locks a copy before creating a command that references this section.
      // Fail without waiting for inventory locks to avoid a lock cycle with Locate.
      await transaction.$queryRaw`
        SELECT copy_id FROM book_copies WHERE section_id = ${sectionId}::uuid
        ORDER BY copy_id FOR UPDATE NOWAIT
      `;
      await transaction.$queryRaw`
        SELECT loan.borrowing_id FROM borrowings AS loan
        JOIN book_copies AS copy ON copy.copy_id = loan.copy_id
        WHERE copy.section_id = ${sectionId}::uuid
        ORDER BY loan.borrowing_id FOR UPDATE OF loan NOWAIT
      `;

      const match = await matchQueuedWeightReading(transaction, {
        sectionId, readingId, noiseToleranceGrams, matchingToleranceGrams,
      });
      if (match.direction === 'return' && match.outcome !== 'blocked') {
        return { outcome: 'deferred', reason: 'RETURN_NOT_IMPLEMENTED' };
      }
      if (match.direction !== 'removal' || match.outcome !== 'unique' || !match.searchComplete ||
          match.combinations.length !== 1 || match.combinations[0].copyIds.length === 0) {
        return { outcome: match.outcome, reason: match.reason ?? 'REMOVAL_NOT_UNIQUE' };
      }

      // A verified baseline timestamp cannot precede the measurement or its receipt.
      const verifiedAt = new Date();
      if (verifiedAt < reading.measuredAt || verifiedAt < reading.receivedAt) {
        return { outcome: 'deferred', reason: 'READING_TIME_NOT_REACHED' };
      }

      const { copyIds, totalWeightGrams } = match.combinations[0];
      const eligibleCopies = {
        copyId: { in: copyIds }, sectionId, status: 'available', archivedAt: null,
        borrowings: { none: openBorrowing },
      };
      const copies = await transaction.bookCopy.findMany({
        where: eligibleCopies, orderBy: { copyId: 'asc' },
        select: { copyId: true, bookId: true, registeredWeight: true, book: { select: { title: true } } },
      });
      const total = copies.reduce(
        (grams, copy) => grams.plus(copy.registeredWeight.toString()), new ExactDecimal(0),
      );
      if (copies.length !== copyIds.length || !total.eq(totalWeightGrams)) {
        return { outcome: 'blocked', reason: 'COPY_ELIGIBILITY_CHANGED' };
      }

      const candidateCombinations = [copies.map(({ copyId, bookId, book }) => ({ copyId, bookId, title: book.title }))];
      const { weightEventId } = await transaction.weightEvent.create({
        data: {
          readingId, sectionId, previousWeightGrams: section.baselineWeightGrams,
          currentWeightGrams: reading.weightGrams, deltaWeightGrams: match.deltaWeightGrams,
          direction: 'removal', resolutionStatus: 'resolved', candidateCombinations,
          detectedAt: verifiedAt, resolvedAt: verifiedAt,
        },
        select: { weightEventId: true },
      });
      const associations = await transaction.weightEventCopy.createMany({
        data: copyIds.map((copyId) => ({ copyId, weightEventId })),
      });
      requireCount('copy association', copyIds.length, associations.count);
      const updatedCopies = await transaction.bookCopy.updateMany({
        where: eligibleCopies, data: { status: 'awaiting_borrower_name' },
      });
      requireCount('copy status update', copyIds.length, updatedCopies.count);
      const loans = await transaction.borrowing.createMany({
        data: copyIds.map((copyId) => ({
          copyId, removalEventId: weightEventId, lifecycleStatus: 'awaiting_borrower_name',
          borrowerName: null, removedAt: reading.measuredAt, confirmedAt: null, returnedAt: null, returnEventId: null,
        })),
      });
      requireCount('pending borrowing creation', copyIds.length, loans.count);
      const processed = await transaction.weightReading.updateMany({
        where: { readingId, sectionId, processingStatus: 'queued' }, data: { processingStatus: 'processed' },
      });
      requireCount('reading status update', 1, processed.count);
      const advanced = await transaction.section.updateMany({
        where: { sectionId, requiresReconciliation: false },
        data: { baselineWeightGrams: reading.weightGrams, baselineReadingId: readingId, baselineVerifiedAt: verifiedAt },
      });
      requireCount('baseline update', 1, advanced.count);
      return { outcome: 'resolved', weightEventId, copyIds };
    }, { isolationLevel: 'ReadCommitted' });
  } catch (error) {
    if (error.code === 'P2010' && error.meta?.driverAdapterError?.cause?.originalCode === '55P03') {
      return { outcome: 'deferred', reason: 'INVENTORY_LOCK_BUSY' };
    }
    throw error;
  }
}
