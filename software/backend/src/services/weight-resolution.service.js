import { Prisma } from '../generated/prisma/client.ts';
import { matchQueuedWeightReading } from './weight-matching.service.js';
import { isInventoryId } from './inventory.service.js';
import { baselineBlockReason, baselineEvidenceBlockReason, activeRegistrationStates } from './weight-detection.service.js';

const ExactDecimal = Prisma.Decimal.clone({ precision: 70 });
const openBorrowing = {
  returnedAt: null, lifecycleStatus: { in: ['awaiting_borrower_name', 'borrowed'] },
};
const removalProvenance = {
  select: { sectionId: true, direction: true, resolutionStatus: true, copies: { select: { copyId: true } } },
};
const unresolvedStatuses = ['awaiting_candidate_selection', 'unmatched', 'awaiting_admin_resolution'];

function sameCopies(ids, expected) {
  return ids.length === expected.length && new Set(ids).size === expected.length &&
    ids.every((id) => expected.includes(id));
}

function fromSectionRemoval(loan, sectionId) {
  const removal = loan.removalEvent;
  return removal.sectionId === sectionId && removal.direction === 'removal' &&
    removal.resolutionStatus === 'resolved' && removal.copies.some(({ copyId }) => copyId === loan.copyId);
}

export function consistentEventReading(event, reading) {
  return reading.processingStatus === 'processed' && reading.stable && event.sectionId === reading.sectionId &&
    event.detectedAt >= reading.measuredAt && event.detectedAt >= reading.receivedAt &&
    event.currentWeightGrams.eq(reading.weightGrams) &&
    (event.direction === 'return' ? event.deltaWeightGrams.gt(0) : event.deltaWeightGrams.lt(0)) &&
    new ExactDecimal(event.currentWeightGrams.toString()).minus(event.previousWeightGrams.toString())
      .eq(event.deltaWeightGrams.toString());
}

function existingResolutionResult(direction, event, reading) {
  const copyIds = event.copies.map(({ copyId }) => copyId);
  const candidates = event.candidateCombinations;
  const isReturn = direction === 'return';
  const loans = isReturn ? event.returnBorrowings : event.removalBorrowings;
  if (!consistentEventReading(event, reading) ||
      event.direction !== direction || event.resolutionStatus !== 'resolved' || !event.resolvedAt ||
      event.resolvedAt < event.detectedAt ||
      copyIds.length === 0 || !Array.isArray(candidates) || candidates.length !== 1 ||
      !Array.isArray(candidates[0]) || !sameCopies(candidates[0].map((copy) => copy?.copyId), copyIds) ||
      !sameCopies(loans.map(({ copyId }) => copyId), copyIds) ||
      (isReturn && (event.removalBorrowings.length !== 0 || loans.some((loan) =>
        !fromSectionRemoval(loan, reading.sectionId) ||
        loan.returnedAt?.getTime() !== reading.measuredAt.getTime() ||
        loan.lifecycleStatus !== (loan.confirmedAt === null ? 'returned_unconfirmed' : 'returned')
      ))) ||
      (!isReturn && (event.returnBorrowings.length !== 0 || loans.some((borrowing) =>
        borrowing.removedAt.getTime() !== reading.measuredAt.getTime() ||
        (borrowing.lifecycleStatus === 'awaiting_borrower_name' && (
          borrowing.copy.status !== 'awaiting_borrower_name' || borrowing.copy.sectionId !== reading.sectionId
        )))))) {
    return { outcome: 'blocked', reason: isReturn ? 'EXISTING_RETURN_INCONSISTENT' : 'EXISTING_REMOVAL_INCONSISTENT' };
  }
  return { outcome: 'already_resolved', weightEventId: event.weightEventId, copyIds: copyIds.sort() };
}

export function validUnresolvedCandidates(event) {
  const { candidateCombinations: combinations, direction, resolutionStatus, sectionId } = event;
  if (!Array.isArray(combinations)) return false;
  if (resolutionStatus === 'unmatched') return combinations.length === 0;
  if (resolutionStatus === 'awaiting_candidate_selection' && (direction !== 'removal' || combinations.length < 2)) {
    return false;
  }
  if (resolutionStatus === 'awaiting_admin_resolution' && direction === 'removal') {
    return combinations.length === 0;
  }
  const seen = new Set();
  for (const combination of combinations) {
    if (!Array.isArray(combination) || combination.length === 0 || !combination.every((copy) =>
      typeof copy?.copyId === 'string' && isInventoryId(copy.copyId) &&
      typeof copy.bookId === 'string' && isInventoryId(copy.bookId) && typeof copy.title === 'string' &&
      (direction === 'removal' || (typeof copy.originalSectionId === 'string' && isInventoryId(copy.originalSectionId))))) return false;
    const ids = combination.map(({ copyId }) => copyId);
    if (new Set(ids).size !== ids.length) return false;
    const key = JSON.stringify(ids.sort());
    if (seen.has(key)) return false;
    seen.add(key);
  }
  return direction !== 'return' || combinations.length !== 1 ||
    combinations[0].some(({ originalSectionId }) => originalSectionId !== sectionId);
}

function existingUnresolvedResult(event, reading) {
  if (!consistentEventReading(event, reading) || !unresolvedStatuses.includes(event.resolutionStatus) ||
      event.resolvedAt !== null || event.copies.length || event.removalBorrowings.length || event.returnBorrowings.length ||
      !validUnresolvedCandidates(event)) {
    return { outcome: 'blocked', reason: 'EXISTING_UNRESOLVED_EVENT_INCONSISTENT' };
  }
  return { outcome: 'already_recorded', weightEventId: event.weightEventId, resolutionStatus: event.resolutionStatus };
}

function unresolvedStatus(match) {
  if (match.outcome === 'search_limit_exceeded') return 'awaiting_admin_resolution';
  if (!match.searchComplete) return null;
  if (match.outcome === 'unmatched') return 'unmatched';
  if (match.outcome === 'ambiguous') return match.direction === 'removal' ? 'awaiting_candidate_selection' : 'awaiting_admin_resolution';
  if (match.disposition === 'suspected_wrong_section_return') return 'awaiting_admin_resolution';
  return null;
}

async function loadCandidateEvidence(transaction, match) {
  if (!match.searchComplete || match.outcome === 'unmatched') return [];
  const copyIds = [...new Set(match.combinations.flatMap((combination) => combination.copyIds))];
  const copies = await transaction.bookCopy.findMany({
    where: { copyId: { in: copyIds } },
    select: { copyId: true, bookId: true, sectionId: true, book: { select: { title: true } } },
  });
  if (copies.length !== copyIds.length) return null;

  const summaries = new Map(copies.map(({ copyId, bookId, book }) => [copyId, { copyId, bookId, title: book.title }]));
  if (match.direction === 'return') {
    const sections = new Map(copies.map(({ copyId, sectionId }) => [copyId, sectionId]));
    const loans = await transaction.borrowing.findMany({
      where: { ...openBorrowing, copyId: { in: copyIds } },
      select: { copyId: true, removalEvent: removalProvenance },
    });
    if (!sameCopies(loans.map(({ copyId }) => copyId), copyIds) ||
        loans.some((loan) => !fromSectionRemoval(loan, sections.get(loan.copyId)))) return null;
    for (const { copyId, removalEvent } of loans) summaries.get(copyId).originalSectionId = removalEvent.sectionId;
  }
  return match.combinations.map(({ copyIds: ids }) => ids.map((copyId) => summaries.get(copyId)));
}

function requireCount(operation, expected, actual) {
  if (actual !== expected) throw new Error(`Weight resolution could not complete ${operation}.`);
}

async function markReadingProcessed(transaction, sectionId, readingId) {
  const processed = await transaction.weightReading.updateMany({
    where: { readingId, sectionId, processingStatus: 'queued' }, data: { processingStatus: 'processed' },
  });
  requireCount('reading status update', 1, processed.count);
}

async function loadReturnBorrowings(transaction, copies, sectionId, measuredAt) {
  const loans = await transaction.borrowing.findMany({
    where: { ...openBorrowing, copyId: { in: copies.map(({ copyId }) => copyId) } },
    orderBy: { borrowingId: 'asc' }, include: { removalEvent: removalProvenance },
  });
  if (!sameCopies(loans.map(({ copyId }) => copyId), copies.map(({ copyId }) => copyId))) {
    return { reason: 'COPY_ELIGIBILITY_CHANGED' };
  }
  const statusByCopy = new Map(copies.map(({ copyId, status }) => [copyId, status]));
  for (const loan of loans) {
    const confirmed = loan.lifecycleStatus === 'borrowed';
    if (loan.lifecycleStatus !== statusByCopy.get(loan.copyId) || loan.returnEventId !== null ||
        !fromSectionRemoval(loan, sectionId) ||
        (confirmed ? !loan.borrowerName?.trim() || !loan.confirmedAt : loan.borrowerName !== null || loan.confirmedAt !== null)) {
      return { reason: 'RETURN_BORROWING_INCONSISTENT' };
    }
    if (measuredAt < loan.removedAt || (confirmed && measuredAt < loan.confirmedAt)) {
      return { reason: 'RETURN_CHRONOLOGY_INVALID' };
    }
  }
  return { loans };
}

export function resolveUniqueRemoval(options) {
  return resolveWeightChange('removal', options);
}

export function resolveUniqueReturn(options) {
  return resolveWeightChange('return', options);
}

export function recordUnresolvedWeightEvent(options) {
  return resolveWeightChange('unresolved', options);
}

function findQueuedForOtherAssignment(transaction, sectionId, sensor) {
  return transaction.weightReading.findFirst({
    where: {
      sectionId, processingStatus: 'queued',
      NOT: { deviceId: sensor.deviceId, sensorId: sensor.sensorId },
    },
    orderBy: [{ sequence: 'asc' }, { readingId: 'asc' }],
    select: { readingId: true },
  });
}

async function selectQueuedReading(transaction, sectionId, sensor) {
  const where = { sectionId, processingStatus: 'queued' };
  const reading = await transaction.weightReading.findFirst({
    where, orderBy: [{ sequence: 'asc' }, { readingId: 'asc' }], select: { readingId: true },
  });
  if (!reading) return { outcome: 'idle' };
  if (!sensor?.sensorId?.trim()) return { outcome: 'blocked', reason: 'SENSOR_NOT_CONFIGURED' };
  const replacementEvidence = await findQueuedForOtherAssignment(transaction, sectionId, sensor);
  if (replacementEvidence) return { outcome: 'blocked', reason: 'QUEUED_SENSOR_MISMATCH', ...replacementEvidence };
  return reading;
}

async function hasUnanchoredProcessedReading(transaction, sectionId, noiseToleranceGrams) {
  const [unanchored] = await transaction.$queryRaw`
    SELECT reading.reading_id
    FROM sections AS section
    JOIN weight_readings AS baseline ON baseline.reading_id = section.baseline_reading_id
    JOIN weight_readings AS reading ON reading.section_id = section.section_id
      AND reading.device_id = baseline.device_id AND reading.sequence > baseline.sequence
    LEFT JOIN weight_events AS event ON event.reading_id = reading.reading_id
    WHERE section.section_id = ${sectionId}::uuid AND reading.processing_status = 'processed'
      AND (event.reading_id IS NOT NULL OR
        abs(reading.weight_g - baseline.weight_g) > ${noiseToleranceGrams}::numeric)
    LIMIT 1
  `;
  return Boolean(unanchored);
}

async function foreignReturnBlockReason(transaction, sectionId, noiseToleranceGrams) {
  // Ingestion takes the section lock first. Read evidence after locking, and keep
  // the locks through commit. NOWAIT avoids cycles with other section users.
  await transaction.$queryRaw`
    SELECT section_id FROM sections WHERE section_id <> ${sectionId}::uuid
    ORDER BY section_id FOR UPDATE NOWAIT
  `;
  const unresolvedRemoval = await transaction.weightEvent.findFirst({
    where: { sectionId: { not: sectionId }, direction: 'removal', resolutionStatus: { in: unresolvedStatuses } },
    select: { weightEventId: true },
  });
  if (unresolvedRemoval) return 'FOREIGN_UNRESOLVED_REMOVAL';

  const [pending] = await transaction.$queryRaw`
    SELECT reading.reading_id FROM weight_readings AS reading
    JOIN sections AS section ON section.section_id = reading.section_id
    WHERE section.section_id <> ${sectionId}::uuid
      AND ((reading.processing_status = 'queued') OR
        (reading.processing_status = 'review_required' AND
          reading.reading_id IS DISTINCT FROM section.baseline_reading_id))
    LIMIT 1
  `;
  if (pending) return 'FOREIGN_READING_PENDING';

  const activeSensor = { type: 'weight_sensor', retiredAt: null };
  const sections = await transaction.section.findMany({
    where: {
      sectionId: { not: sectionId },
      OR: [
        { devices: { some: activeSensor } }, { baselineReadingId: { not: null } },
        { copies: { some: { archivedAt: null } } },
      ],
    },
    include: {
      devices: { where: activeSensor, select: { deviceId: true, sensorId: true } },
      baselineReading: true,
      registrationSessions: { where: { state: { in: activeRegistrationStates } }, take: 1 },
      copies: { where: { archivedAt: null }, take: 1, select: { copyId: true } },
    },
  });
  for (const section of sections) {
    const [sensor] = section.devices;
    if ((!sensor && section.copies.length) ||
        (sensor && (section.requiresReconciliation || section.registrationSessions.length ||
        !sensor.sensorId?.trim() || baselineBlockReason(section, section.baselineReading, sensor) ||
        await baselineEvidenceBlockReason(transaction, section, section.baselineReading))) ||
        await hasUnanchoredProcessedReading(transaction, section.sectionId, noiseToleranceGrams)) {
      return 'FOREIGN_SECTION_UNSAFE';
    }
  }
  return null;
}

export function processNextQueuedWeightReading(options) {
  return resolveWeightChange('queue', options);
}

async function resolveWeightChange(mode, {
  sectionId, readingId, noiseToleranceGrams = process.env.SMART_BOOKSHELF_WEIGHT_NOISE_GRAMS ?? '5',
  matchingToleranceGrams,
}) {
  const { prisma } = await import('../config/database.js');
  const queue = mode === 'queue';
  let contentionReason = 'RESOLUTION_LOCK_BUSY';
  try {
    const result = await prisma.$transaction(async (transaction) => {
      // Across sections a new removal can change a return's plausible candidate set.
      await transaction.$queryRaw`SELECT set_config('lock_timeout', '2s', true)`;
      await transaction.$queryRaw`SELECT pg_advisory_xact_lock(170024, 5)::text`;
      contentionReason = 'INVENTORY_LOCK_BUSY';
      const [section] = await transaction.$queryRaw`
        SELECT baseline_weight_g AS "baselineWeightGrams"
        FROM sections WHERE section_id = ${sectionId}::uuid FOR UPDATE
      `;
      if (!section) return { outcome: 'blocked', reason: 'SECTION_NOT_FOUND' };
      const [sensor] = await transaction.$queryRaw`
        SELECT device_id AS "deviceId", sensor_id AS "sensorId" FROM devices
        WHERE section_id = ${sectionId}::uuid AND retired_at IS NULL AND type = 'weight_sensor'
        FOR UPDATE
      `;
      if (queue) {
        const selected = await selectQueuedReading(transaction, sectionId, sensor);
        readingId = selected.readingId;
        if (selected.outcome) return selected;
      }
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
          returnBorrowings: { select: {
            copyId: true, returnedAt: true, confirmedAt: true, lifecycleStatus: true, removalEvent: removalProvenance,
          } },
        },
      });
      if (existing) {
        if (queue) return { outcome: 'blocked', reason: 'QUEUED_READING_HAS_EVENT' };
        if (mode === 'unresolved') {
          return unresolvedStatuses.includes(existing.resolutionStatus)
            ? existingUnresolvedResult(existing, reading)
            : { outcome: 'deferred', reason: 'READING_HAS_TERMINAL_EVENT' };
        }
        if (unresolvedStatuses.includes(existing.resolutionStatus)) {
          return { outcome: 'blocked', reason: 'WEIGHT_EVENT_UNRESOLVED' };
        }
        return existingResolutionResult(mode, existing, reading);
      }

      if (!queue && sensor?.sensorId?.trim() && await findQueuedForOtherAssignment(transaction, sectionId, sensor)) {
        return { outcome: 'blocked', reason: 'QUEUED_SENSOR_MISMATCH' };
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
      const noChange = match.reason === 'NO_MEANINGFUL_CHANGE';
      if ((match.outcome !== 'blocked' || (queue && noChange)) &&
          await hasUnanchoredProcessedReading(transaction, sectionId, noiseToleranceGrams)) {
        return { outcome: 'blocked', reason: 'UNSAFE_QUEUE_REPLAY' };
      }
      if (queue && noChange) {
        await markReadingProcessed(transaction, sectionId, readingId);
        return { outcome: 'no_change' };
      }
      const resolutionStatus = unresolvedStatus(match);
      if (mode === 'unresolved' || (queue && resolutionStatus)) {
        if (match.outcome === 'blocked') return { outcome: 'blocked', reason: match.reason };
        if (!resolutionStatus) return { outcome: 'deferred', reason: 'UNIQUE_MATCH_REQUIRES_RESOLUTION' };
        const detectedAt = new Date();
        if (detectedAt < reading.measuredAt || detectedAt < reading.receivedAt) {
          return { outcome: 'deferred', reason: 'READING_TIME_NOT_REACHED' };
        }
        const candidateCombinations = await loadCandidateEvidence(transaction, match);
        if (!candidateCombinations) return { outcome: 'blocked', reason: 'CANDIDATE_EVIDENCE_CHANGED' };
        const { weightEventId } = await transaction.weightEvent.create({
          data: {
            readingId, sectionId, previousWeightGrams: section.baselineWeightGrams,
            currentWeightGrams: reading.weightGrams, deltaWeightGrams: match.deltaWeightGrams,
            direction: match.direction, resolutionStatus, candidateCombinations, detectedAt, resolvedAt: null,
          },
          select: { weightEventId: true },
        });
        await markReadingProcessed(transaction, sectionId, readingId);
        return { outcome: 'recorded', weightEventId, resolutionStatus };
      }
      const direction = queue ? match.direction : mode;
      const isReturn = direction === 'return';
      if (match.direction && match.direction !== direction && match.outcome !== 'blocked') {
        return { outcome: 'deferred', reason: isReturn ? 'REMOVAL_REQUIRES_REMOVAL_RESOLVER' : 'RETURN_NOT_IMPLEMENTED' };
      }
      if (match.direction !== direction || match.outcome !== 'unique' || !match.searchComplete ||
          match.combinations.length !== 1 || match.combinations[0].copyIds.length === 0) {
        return { outcome: match.outcome, reason: match.reason ?? match.disposition ?? 'REMOVAL_NOT_UNIQUE' };
      }
      if (isReturn && match.disposition !== 'possible_correct_section_return') {
        return { outcome: 'deferred', reason: 'WRONG_SECTION_RETURN' };
      }
      if (isReturn) {
        contentionReason = 'FOREIGN_SECTION_LOCK_BUSY';
        const reason = await foreignReturnBlockReason(transaction, sectionId, noiseToleranceGrams);
        if (reason) return { outcome: 'deferred', reason };
        contentionReason = 'INVENTORY_LOCK_BUSY';
      }

      // A verified baseline timestamp cannot precede the measurement or its receipt.
      const verifiedAt = new Date();
      if (verifiedAt < reading.measuredAt || verifiedAt < reading.receivedAt) {
        return { outcome: 'deferred', reason: 'READING_TIME_NOT_REACHED' };
      }

      const { copyIds, totalWeightGrams } = match.combinations[0];
      const eligibleCopies = {
        copyId: { in: copyIds }, sectionId, archivedAt: null,
        ...(isReturn ? { status: { in: openBorrowing.lifecycleStatus.in } }
          : { status: 'available', borrowings: { none: openBorrowing } }),
      };
      const copies = await transaction.bookCopy.findMany({
        where: eligibleCopies, orderBy: { copyId: 'asc' },
        select: { copyId: true, bookId: true, status: true, registeredWeight: true, book: { select: { title: true } } },
      });
      const total = copies.reduce(
        (grams, copy) => grams.plus(copy.registeredWeight.toString()), new ExactDecimal(0),
      );
      if (copies.length !== copyIds.length || !total.eq(totalWeightGrams)) {
        return { outcome: 'blocked', reason: 'COPY_ELIGIBILITY_CHANGED' };
      }
      const returns = isReturn ? await loadReturnBorrowings(transaction, copies, sectionId, reading.measuredAt) : null;
      if (returns?.reason) return { outcome: 'blocked', reason: returns.reason };

      const candidateCombinations = [copies.map(({ copyId, bookId, book }) => ({ copyId, bookId, title: book.title }))];
      const { weightEventId } = await transaction.weightEvent.create({
        data: {
          readingId, sectionId, previousWeightGrams: section.baselineWeightGrams,
          currentWeightGrams: reading.weightGrams, deltaWeightGrams: match.deltaWeightGrams,
          direction, resolutionStatus: 'resolved', candidateCombinations,
          detectedAt: verifiedAt, resolvedAt: verifiedAt,
        },
        select: { weightEventId: true },
      });
      const associations = await transaction.weightEventCopy.createMany({
        data: copyIds.map((copyId) => ({ copyId, weightEventId })),
      });
      requireCount('copy association', copyIds.length, associations.count);
      const updatedCopies = await transaction.bookCopy.updateMany({
        where: eligibleCopies, data: { status: isReturn ? 'available' : 'awaiting_borrower_name' },
      });
      requireCount('copy status update', copyIds.length, updatedCopies.count);
      if (isReturn) {
        for (const loan of returns.loans) {
          const closed = await transaction.borrowing.updateMany({
            where: {
              borrowingId: loan.borrowingId, copyId: loan.copyId, removalEventId: loan.removalEventId,
              lifecycleStatus: loan.lifecycleStatus, removedAt: loan.removedAt, confirmedAt: loan.confirmedAt,
              returnedAt: null, returnEventId: null,
            },
            data: {
              lifecycleStatus: loan.confirmedAt ? 'returned' : 'returned_unconfirmed',
              returnedAt: reading.measuredAt, returnEventId: weightEventId,
            },
          });
          requireCount('borrowing closure', 1, closed.count);
        }
      } else {
        const loans = await transaction.borrowing.createMany({
          data: copyIds.map((copyId) => ({
            copyId, removalEventId: weightEventId, lifecycleStatus: 'awaiting_borrower_name',
            borrowerName: null, removedAt: reading.measuredAt, confirmedAt: null, returnedAt: null, returnEventId: null,
          })),
        });
        requireCount('pending borrowing creation', copyIds.length, loans.count);
      }
      await markReadingProcessed(transaction, sectionId, readingId);
      const advanced = await transaction.section.updateMany({
        where: { sectionId, requiresReconciliation: false },
        data: { baselineWeightGrams: reading.weightGrams, baselineReadingId: readingId, baselineVerifiedAt: verifiedAt },
      });
      requireCount('baseline update', 1, advanced.count);
      return { outcome: 'resolved', weightEventId, copyIds, ...(queue ? { direction } : {}) };
    }, { isolationLevel: 'ReadCommitted' });
    return queue ? { ...result, sectionId, ...(readingId ? { readingId } : {}) } : result;
  } catch (error) {
    if (error.code === 'P2010' && error.meta?.driverAdapterError?.cause?.originalCode === '55P03') {
      return { outcome: 'deferred', reason: contentionReason, ...(queue ? { sectionId, readingId } : {}) };
    }
    throw error;
  }
}
