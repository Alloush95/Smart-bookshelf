import { Prisma } from '../generated/prisma/client.ts';
import { matchAmbiguousRemoval, matchAmbiguousReturn, matchQueuedWeightReading, matchingLimits } from './weight-matching.service.js';
import { isInventoryId } from './inventory.service.js';
import { authorizeAdminTransaction } from './admin-sessions.js';
import { recordAdminAudit } from './admin-audit.js';
import {
  publishBorrowingPending, publishCopyReturned, publishWeightEventResolutionRequired,
} from './event-stream.service.js';
import { baselineBlockReason, baselineEvidenceBlockReason, activeRegistrationStates } from './weight-detection.service.js';
import { allowedFutureSkewMs, maxReadingAgeMs, timelyWeightObservation,
  weightCapacityMilligrams, weightMilligramsFromLiteral } from './weight-reading.service.js';
import {
  isResolutionLockBusy, lockResolutionSection, lockSectionInventory, lockSectionWeightSensor, lockWeightResolution,
} from './resolution-locks.js';

const ExactDecimal = Prisma.Decimal.clone({ precision: 70 });
const openBorrowing = {
  returnedAt: null, lifecycleStatus: { in: ['awaiting_borrower_name', 'borrowed'] },
};
const removalProvenance = {
  select: { sectionId: true, direction: true, resolutionStatus: true, copies: { select: { copyId: true } } },
};
const unresolvedStatuses = ['awaiting_candidate_selection', 'unmatched', 'awaiting_admin_resolution'];
const selectionStatus = 'awaiting_candidate_selection';
const returnSelectionStatus = 'awaiting_admin_resolution';
const returnSelectionReason = 'verified_return_selection';
const adminSelectionPolicy = { entityType: 'weight_event', operation: 'update', idField: 'weightEventId',
  reasons: ['verified_removal_selection'], fields: {
    weightEventId: { type: 'uuid' }, sectionId: { type: 'uuid' },
    resolutionStatus: { type: 'text' }, resolvedAt: { type: 'timestamp', nullable: true },
  } };
const selectionBorrowingFields = {
  borrowingId: true, copyId: true, removedAt: true, confirmedAt: true, returnedAt: true, lifecycleStatus: true,
};
const adminReturnPolicy = { ...adminSelectionPolicy, reasons: [returnSelectionReason],
  fields: { ...adminSelectionPolicy.fields, readingId: { type: 'uuid' },
    selectedCopyIds: { type: 'text', nullable: true }, physicalReturnConfirmed: { type: 'boolean' } } };
const resolutionRelations = {
  copies: { select: { copyId: true } },
  removalBorrowings: { select: { ...selectionBorrowingFields, copy: { select: { status: true, sectionId: true } } } },
  returnBorrowings: { select: { ...selectionBorrowingFields, removalEvent: removalProvenance } },
};

function sameCopies(ids, expected) {
  return ids.length === expected.length && new Set(ids).size === expected.length &&
    ids.every((id) => expected.includes(id));
}

function combinationKey(copyIds) {
  return JSON.stringify(copyIds.map((id) => id.toLowerCase()).sort());
}

function isAmbiguousRemovalEvidence(event) {
  return event.direction === 'removal' && validUnresolvedCandidates({ ...event, resolutionStatus: selectionStatus });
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

function existingResolutionResult(direction, event, reading, auditedReturn) {
  const copyIds = event.copies.map(({ copyId }) => copyId);
  const candidates = event.candidateCombinations;
  const isReturn = direction === 'return';
  const loans = isReturn ? event.returnBorrowings : event.removalBorrowings;
  const validCandidates = Array.isArray(candidates) && (candidates.length === 1
    ? Array.isArray(candidates[0]) && sameCopies(candidates[0].map((copy) => copy?.copyId), copyIds)
    : isReturn
      ? auditedReturn?.selectedCopyIds === combinationKey(copyIds) && isAmbiguousReturnEvidence(event) &&
        candidates.some((combination) => combination.every(({ originalSectionId }) => originalSectionId === event.sectionId) &&
          sameCopies(combination.map(({ copyId }) => copyId), copyIds))
      : isAmbiguousRemovalEvidence(event) &&
        candidates.some((combination) => combinationKey(combination.map(({ copyId }) => copyId)) === combinationKey(copyIds)));
  if (!consistentEventReading(event, reading) ||
      event.direction !== direction || event.resolutionStatus !== 'resolved' || !event.resolvedAt ||
      event.resolvedAt < event.detectedAt ||
      copyIds.length === 0 || !validCandidates ||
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

function isAmbiguousReturnEvidence(event) {
  return event.direction === 'return' && event.candidateCombinations?.length >= 2 &&
    validUnresolvedCandidates({ ...event, resolutionStatus: returnSelectionStatus }) &&
    event.candidateCombinations.every((group) => group.every(({ registeredWeightGrams }) =>
      typeof registeredWeightGrams === 'string' && /^\d+(?:\.\d+)?$/.test(registeredWeightGrams)));
}

async function auditedReturnSelection(transaction, event) {
  if (!isAmbiguousReturnEvidence(event)) return null;
  const audit = await transaction.auditLog.findFirst({
    where: { entityType: 'weight_event', entityId: event.weightEventId, action: 'weight_event.update', reason: returnSelectionReason },
    select: { previousData: true, newData: true },
  });
  const data = audit?.newData;
  return audit?.previousData?.resolutionStatus === returnSelectionStatus &&
    data?.weightEventId === event.weightEventId && data.sectionId === event.sectionId && data.readingId === event.readingId &&
    data.resolutionStatus === 'resolved' && data.resolvedAt === event.resolvedAt?.toISOString() &&
    data.physicalReturnConfirmed === true ? data : null;
}

export function validUnresolvedCandidates(event) {
  const { candidateCombinations: combinations, direction, resolutionStatus, sectionId } = event;
  if (!Array.isArray(combinations) || combinations.length > matchingLimits.combinations) return false;
  if (resolutionStatus === 'unmatched') return combinations.length === 0;
  if (resolutionStatus === 'awaiting_candidate_selection' && (direction !== 'removal' || combinations.length < 2)) {
    return false;
  }
  if (resolutionStatus === 'awaiting_admin_resolution' && direction === 'removal') {
    return combinations.length === 0;
  }
  const seen = new Set();
  for (const combination of combinations) {
    if (!Array.isArray(combination) || combination.length === 0 || combination.length > matchingLimits.candidates ||
        !combination.every((copy) =>
      typeof copy?.copyId === 'string' && isInventoryId(copy.copyId) &&
      typeof copy.bookId === 'string' && isInventoryId(copy.bookId) && typeof copy.title === 'string' &&
      (direction === 'removal' || (typeof copy.originalSectionId === 'string' && isInventoryId(copy.originalSectionId))))) return false;
    const ids = combination.map(({ copyId }) => copyId.toLowerCase());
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
    select: { copyId: true, bookId: true, sectionId: true, registeredWeight: true, book: { select: { title: true } } },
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
    if (match.outcome === 'ambiguous') {
      for (const { copyId, registeredWeight } of copies) summaries.get(copyId).registeredWeightGrams = registeredWeight.toFixed();
    }
  }
  return match.combinations.map(({ copyIds: ids }) => ids.map((copyId) => summaries.get(copyId)));
}

function requireCount(operation, expected, actual) {
  if (actual !== expected) throw new Error(`Weight resolution could not complete ${operation}.`);
}

async function attachResolutionCopies(transaction, weightEventId, copyIds, eligibleCopies, status) {
  const associations = await transaction.weightEventCopy.createMany({
    data: copyIds.map((copyId) => ({ copyId, weightEventId })),
  });
  requireCount('copy association', copyIds.length, associations.count);
  const updatedCopies = await transaction.bookCopy.updateMany({ where: eligibleCopies, data: { status } });
  requireCount('copy status update', copyIds.length, updatedCopies.count);
}

async function createPendingRemovalBorrowings(transaction, weightEventId, copyIds, removedAt) {
  const loans = await transaction.borrowing.createManyAndReturn({
    data: copyIds.map((copyId) => ({
      copyId, removalEventId: weightEventId, lifecycleStatus: 'awaiting_borrower_name',
      borrowerName: null, removedAt, confirmedAt: null, returnedAt: null, returnEventId: null,
    })),
    select: selectionBorrowingFields,
  });
  requireCount('pending borrowing creation', copyIds.length, loans.length);
  return loans;
}

async function advanceVerifiedBaseline(transaction, sectionId, readingId, baselineWeightGrams, verifiedAt) {
  const advanced = await transaction.section.updateMany({
    where: { sectionId, requiresReconciliation: false },
    data: { baselineWeightGrams, baselineReadingId: readingId, baselineVerifiedAt: verifiedAt },
  });
  requireCount('baseline update', 1, advanced.count);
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

async function closeReturnBorrowings(transaction, loans, weightEventId, measuredAt) {
  const closedBorrowings = [];
  for (const loan of loans) {
    const lifecycleStatus = loan.confirmedAt ? 'returned' : 'returned_unconfirmed';
    const closed = await transaction.borrowing.updateMany({
      where: {
        borrowingId: loan.borrowingId, copyId: loan.copyId, removalEventId: loan.removalEventId,
        lifecycleStatus: loan.lifecycleStatus, removedAt: loan.removedAt, confirmedAt: loan.confirmedAt,
        returnedAt: null, returnEventId: null,
      },
      data: { lifecycleStatus, returnedAt: measuredAt, returnEventId: weightEventId },
    });
    requireCount('borrowing closure', 1, closed.count);
    closedBorrowings.push({ ...loan, lifecycleStatus, returnedAt: measuredAt });
  }
  return closedBorrowings;
}

function eligibleReturnCopies(sectionId, copyIds) {
  return { copyId: { in: copyIds }, sectionId, archivedAt: null, status: { in: openBorrowing.lifecycleStatus.in } };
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

function findPendingForOtherAssignment(transaction, sectionId, sensor, processingStatus = 'queued') {
  return transaction.weightReading.findFirst({
    where: {
      sectionId, processingStatus,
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
  const replacementEvidence = await findPendingForOtherAssignment(transaction, sectionId, sensor);
  if (replacementEvidence) return { outcome: 'blocked', reason: 'QUEUED_SENSOR_MISMATCH', ...replacementEvidence };
  return reading;
}

export async function hasUnanchoredProcessedReading(transaction, sectionId, noiseToleranceGrams, excludedReadingId = null) {
  const [unanchored] = await transaction.$queryRaw`
    SELECT reading.reading_id
    FROM sections AS section
    JOIN weight_readings AS baseline ON baseline.reading_id = section.baseline_reading_id
    JOIN weight_readings AS reading ON reading.section_id = section.section_id
      AND reading.device_id = baseline.device_id AND reading.sequence > baseline.sequence
    LEFT JOIN weight_events AS event ON event.reading_id = reading.reading_id
    WHERE section.section_id = ${sectionId}::uuid AND reading.processing_status = 'processed'
      AND reading.reading_id IS DISTINCT FROM ${excludedReadingId}::uuid
      AND (event.reading_id IS NOT NULL OR
        abs(reading.weight_g - baseline.weight_g) > ${noiseToleranceGrams}::numeric)
    LIMIT 1
  `;
  return Boolean(unanchored);
}

function isUniqueLocalReturn(match) {
  return match.direction === 'return' && match.outcome === 'unique' && match.searchComplete &&
    match.disposition === 'possible_correct_section_return' && match.combinations.length === 1 &&
    match.combinations[0].copyIds.length > 0;
}

async function hasUnchangedTail(transaction, head, now, referenceWeight, noiseToleranceGrams) {
  if (head.pendingCount === 1n) return true;
  const capacity = weightCapacityMilligrams(head);
  if (capacity === null) return false;
  // Inspect the entire sequence through the last queued observation. Return
  // only the aggregate proof, so memory and matching work do not grow with the tail.
  const [{ complete }] = await transaction.$queryRaw`
    WITH tail AS (
      SELECT reading_id, section_id, sensor_id, sequence, weight_g, stable, processing_status,
        measured_at, received_at,
        lag(sequence, 1, ${head.sequence}::bigint) OVER stream AS previous_sequence,
        lag(measured_at, 1, ${head.measuredAt}::timestamptz) OVER stream AS previous_measured_at,
        lag(received_at, 1, ${head.receivedAt}::timestamptz) OVER stream AS previous_received_at
      FROM weight_readings AS reading
      WHERE device_id = ${head.deviceId}::uuid AND sequence > ${head.sequence}::bigint
        AND sequence <= ${head.lastSequence}::bigint
      WINDOW stream AS (ORDER BY sequence, reading_id)
    )
    SELECT count(*) FILTER (WHERE processing_status = 'queued') = ${head.pendingCount - 1n}::bigint
      AND COALESCE(bool_and(
        tail.section_id = ${head.sectionId}::uuid AND tail.sensor_id = ${head.sensorId}
        AND sequence = previous_sequence + 1 AND sequence <= ${BigInt(Number.MAX_SAFE_INTEGER)}::bigint
        AND measured_at >= previous_measured_at AND received_at >= previous_received_at
        AND measured_at <= ${now}::timestamptz AND received_at <= ${now}::timestamptz
        AND EXTRACT(EPOCH FROM (received_at - measured_at)) * 1000
          BETWEEN ${-allowedFutureSkewMs}::numeric AND ${maxReadingAgeMs}::numeric
        AND weight_g BETWEEN 0 AND ${capacity}::numeric / 1000 AND weight_g = trunc(weight_g, 3)
        AND ((processing_status = 'queued' AND stable
          AND abs(weight_g - ${referenceWeight}::numeric) <= ${noiseToleranceGrams}::numeric)
          OR (processing_status = 'ignored' AND NOT stable))
        AND NOT EXISTS (SELECT 1 FROM weight_events WHERE reading_id = tail.reading_id)
        AND NOT EXISTS (SELECT 1 FROM registration_sessions
          WHERE before_reading_id = tail.reading_id OR after_reading_id = tail.reading_id)
      ), false) AS complete
    FROM tail
  `;
  return complete;
}

async function isNonConflictingForeignStream(transaction, reading, localCopyIds, tolerances) {
  const { sectionId, readingId, measuredAt, receivedAt, hasEvent } = reading;
  const now = new Date();
  if (hasEvent || measuredAt > now || receivedAt > now || !timelyWeightObservation(measuredAt, receivedAt)) return false;

  // The matcher locks this sensor again. Take the lock without waiting first,
  // since the transaction already holds the other section locks.
  await transaction.$queryRaw`
    SELECT device_id FROM devices WHERE section_id = ${sectionId}::uuid
      AND type = 'weight_sensor' AND retired_at IS NULL FOR UPDATE NOWAIT
  `;
  const match = await matchQueuedWeightReading(transaction, { sectionId, readingId, ...tolerances });
  if (match.reason === 'NO_MEANINGFUL_CHANGE') {
    // A previous queue invocation may have committed the return and stopped
    // at its work budget. Compare its remaining observations to the baseline.
    return hasUnchangedTail(transaction, reading, now, reading.baselineWeightGrams, tolerances.noiseToleranceGrams);
  }
  if (!isUniqueLocalReturn(match)) return false;

  // Resolving this return can only remove its own copies from the open-loan
  // candidate set. It cannot add candidates or remove any used by the local match.
  const { copyIds } = match.combinations[0];
  if (copyIds.some((copyId) => localCopyIds.includes(copyId))) return false;
  const copies = await transaction.bookCopy.findMany({
    where: eligibleReturnCopies(sectionId, copyIds), select: { copyId: true, status: true },
  });
  return copies.length === copyIds.length &&
    !(await loadReturnBorrowings(transaction, copies, sectionId, measuredAt)).reason &&
    await hasUnchangedTail(transaction, reading, now, reading.weightGrams, tolerances.noiseToleranceGrams);
}

async function foreignReturnBlockReason(transaction, sectionId, noiseToleranceGrams, independentReturn) {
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

  const pendingEvidence = Prisma.sql`
    FROM weight_readings AS reading
    JOIN sections AS section ON section.section_id = reading.section_id
    WHERE section.section_id <> ${sectionId}::uuid
      AND ((reading.processing_status = 'queued') OR
        (reading.processing_status = 'review_required' AND
          reading.reading_id IS DISTINCT FROM section.baseline_reading_id))
  `;
  const pending = independentReturn ? await transaction.$queryRaw`
    SELECT DISTINCT ON (reading.section_id)
      reading.reading_id AS "readingId", reading.section_id AS "sectionId",
      reading.device_id AS "deviceId", reading.sensor_id AS "sensorId",
      reading.measured_at AS "measuredAt", reading.received_at AS "receivedAt",
      reading.sequence, reading.weight_g::text AS "weightGrams",
      section.baseline_weight_g::text AS "baselineWeightGrams",
      section.max_weight_g AS "maxWeightGrams",
      count(*) OVER section_stream AS "pendingCount",
      max(reading.sequence) OVER section_stream AS "lastSequence",
      bool_or(reading.processing_status <> 'queued') OVER section_stream AS "requiresReview",
      EXISTS (SELECT 1 FROM weight_events WHERE reading_id = reading.reading_id) AS "hasEvent"
    ${pendingEvidence}
    WINDOW section_stream AS (PARTITION BY reading.section_id)
    ORDER BY reading.section_id, reading.sequence, reading.reading_id
    LIMIT ${matchingLimits.candidates + 1}
  ` : await transaction.$queryRaw`SELECT 1 ${pendingEvidence} LIMIT 1`;
  // Existing candidate bounds also cap the number of foreign streams inspected
  // here. Streams with only no-change work can be drained on their own.
  if ((!independentReturn && pending.length) || pending.length > matchingLimits.candidates ||
      pending.some(({ requiresReview }) => requiresReview)) {
    return 'FOREIGN_READING_PENDING';
  }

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
      return pending.length ? 'FOREIGN_READING_PENDING' : 'FOREIGN_SECTION_UNSAFE';
    }
  }
  for (const reading of pending) {
    if (!await isNonConflictingForeignStream(transaction, reading, independentReturn.copyIds, {
      noiseToleranceGrams, matchingToleranceGrams: independentReturn.matchingToleranceGrams,
    })) {
      return 'FOREIGN_READING_PENDING';
    }
  }
  return null;
}

export function processNextQueuedWeightReading(options) {
  return resolveWeightChange('queue', options);
}

function selectionResponse(weightEventId, copyIds, borrowings) {
  return {
    weightEventId, resolutionStatus: 'resolved', copyIds,
    borrowings: borrowings.map(({ borrowingId, copyId, removedAt, confirmedAt, returnedAt, lifecycleStatus }) => ({
      borrowingId, weightEventId, copyId, removedAt, confirmedAt, returnedAt, lifecycleStatus,
    })).sort((a, b) => a.copyId < b.copyId ? -1 : a.copyId > b.copyId ? 1 : 0),
  };
}

export async function selectAmbiguousRemoval({ weightEventId, copyIds, adminContext }) {
  const { prisma } = await import('../config/database.js');
  const noise = process.env.SMART_BOOKSHELF_WEIGHT_NOISE_GRAMS ?? '5';
  let committed;
  try {
    committed = await prisma.$transaction(async (transaction) => {
      let proof;
      if (adminContext) {
        await transaction.$queryRaw`SELECT set_config('lock_timeout', '2s', true)`;
        proof = await authorizeAdminTransaction(transaction, adminContext);
        if (!proof) return { error: 'ADMIN_AUTH_REQUIRED' };
      }
      await lockWeightResolution(transaction);
      const target = await transaction.weightEvent.findUnique({
        where: { weightEventId }, select: { sectionId: true, readingId: true },
      });
      if (!target) return { error: 'WEIGHT_EVENT_NOT_FOUND' };
      const { sectionId, readingId } = target;
      if (!await lockResolutionSection(transaction, sectionId)) return { error: 'WEIGHT_EVENT_INCONSISTENT' };
      const sensor = await lockSectionWeightSensor(transaction, sectionId);
      await transaction.$queryRaw`
        SELECT reading_id FROM weight_readings WHERE reading_id = ${readingId}::uuid FOR UPDATE
      `;
      await transaction.$queryRaw`
        SELECT weight_event_id FROM weight_events WHERE weight_event_id = ${weightEventId}::uuid FOR UPDATE
      `;
      await lockSectionInventory(transaction, sectionId);

      const event = await transaction.weightEvent.findUnique({
        where: { weightEventId }, include: { ...resolutionRelations, reading: true },
      });
      if (!event) return { error: 'WEIGHT_EVENT_NOT_FOUND' };
      if (event.sectionId !== sectionId || event.readingId !== readingId) return { error: 'WEIGHT_EVENT_INCONSISTENT' };
      if (event.direction !== 'removal' || ![selectionStatus, 'resolved'].includes(event.resolutionStatus)) {
        return { error: 'WEIGHT_EVENT_NOT_SELECTABLE' };
      }
      if (event.resolutionStatus === 'resolved') {
        if (event.candidateCombinations?.length === 1) return { error: 'WEIGHT_EVENT_NOT_SELECTABLE' };
        if (!isAmbiguousRemovalEvidence(event)) return { error: 'WEIGHT_EVENT_INCONSISTENT' };
        const replay = existingResolutionResult('removal', event, event.reading);
        if (replay.outcome !== 'already_resolved') return { error: 'WEIGHT_EVENT_INCONSISTENT' };
        if (!sameCopies(copyIds, replay.copyIds)) return { error: 'SELECTION_CONFLICT' };
        return { created: false, selection: selectionResponse(weightEventId, replay.copyIds, event.removalBorrowings) };
      }
      if (existingUnresolvedResult(event, event.reading).outcome !== 'already_recorded') {
        return { error: 'WEIGHT_EVENT_INCONSISTENT' };
      }

      const stored = new Map(event.candidateCombinations.map((combination) => [
        combinationKey(combination.map(({ copyId }) => copyId)), combination,
      ]));
      const selected = stored.get(combinationKey(copyIds));
      if (!selected) return { error: 'SELECTION_NOT_OFFERED' };
      if (sensor?.sensorId?.trim() && await findPendingForOtherAssignment(transaction, sectionId, sensor, {
        in: ['queued', 'review_required'],
      })) {
        return { error: 'SELECTION_UNSAFE' };
      }
      const match = await matchAmbiguousRemoval(transaction, event, noise);
      if (match.outcome === 'blocked') return { error: 'SELECTION_UNSAFE' };
      if (await hasUnanchoredProcessedReading(transaction, sectionId, noise, readingId)) {
        return { error: 'SELECTION_UNSAFE' };
      }
      // Re-run the bounded matcher to confirm current evidence without replacing the detected options.
      if (match.outcome !== 'ambiguous' || !match.searchComplete || match.direction !== 'removal' ||
          !event.deltaWeightGrams.eq(match.deltaWeightGrams) || match.combinations.length !== stored.size ||
          match.combinations.some((combination) => !stored.has(combinationKey(combination.copyIds)))) {
        return { error: 'CANDIDATE_EVIDENCE_CHANGED' };
      }
      const eligibleCopies = availableRemovalCopies(sectionId, copyIds);
      const current = await transaction.bookCopy.findMany({
        where: eligibleCopies, select: { copyId: true, bookId: true },
      });
      const selectedBooks = new Map(selected.map(({ copyId, bookId }) => [copyId.toLowerCase(), bookId.toLowerCase()]));
      if (current.length !== copyIds.length || current.some((copy) => selectedBooks.get(copy.copyId) !== copy.bookId)) {
        return { error: 'CANDIDATE_EVIDENCE_CHANGED' };
      }
      const resolvedAt = new Date();
      if (resolvedAt < event.detectedAt) return { error: 'SELECTION_UNSAFE' };

      await attachResolutionCopies(transaction, weightEventId, copyIds, eligibleCopies, 'awaiting_borrower_name');
      const borrowings = await createPendingRemovalBorrowings(transaction, weightEventId, copyIds, event.reading.measuredAt);
      const updated = await transaction.weightEvent.updateMany({
        where: { weightEventId, sectionId, readingId, direction: 'removal', resolutionStatus: selectionStatus, resolvedAt: null },
        data: { resolutionStatus: 'resolved', resolvedAt },
      });
      requireCount('event resolution', 1, updated.count);
      await advanceVerifiedBaseline(transaction, sectionId, readingId, event.reading.weightGrams, resolvedAt);
      if (proof) {
        await recordAdminAudit(transaction, proof, adminSelectionPolicy, {
          entityId: weightEventId, reason: 'verified_removal_selection',
          previousData: { weightEventId, sectionId, resolutionStatus: event.resolutionStatus, resolvedAt: event.resolvedAt },
          newData: { weightEventId, sectionId, resolutionStatus: 'resolved', resolvedAt },
        });
      }
      return { created: true, selection: selectionResponse(weightEventId, copyIds, borrowings) };
    }, { isolationLevel: 'ReadCommitted', ...(adminContext && { maxWait: 2000, timeout: 5000 }) });
  } catch (error) {
    if (isResolutionLockBusy(error) || (adminContext && ['P2028', 'P2034'].includes(error.code))) {
      return { error: 'SELECTION_LOCK_BUSY' };
    }
    throw error;
  }
  if (committed.created === true) {
    for (const { borrowingId, copyId } of committed.selection.borrowings) {
      publishBorrowingPending({ borrowingId, copyId, weightEventId: committed.selection.weightEventId });
    }
  }
  return committed;
}

function availableRemovalCopies(sectionId, copyIds) {
  return { copyId: { in: copyIds }, sectionId, archivedAt: null, status: 'available', borrowings: { none: openBorrowing } };
}

async function safeReturnObservation(transaction, reading, noise) {
  const section = await transaction.section.findUniqueOrThrow({ where: { sectionId: reading.sectionId },
    select: { maxWeightGrams: true } });
  const capacity = weightCapacityMilligrams(section);
  const weight = weightMilligramsFromLiteral(reading.weightGrams.toFixed());
  if (!capacity || weight === null || weight > capacity || !timelyWeightObservation(reading.measuredAt, reading.receivedAt)) {
    return false;
  }
  const later = await transaction.weightReading.findMany({
    where: { deviceId: reading.deviceId, sequence: { gt: reading.sequence } },
    orderBy: { sequence: 'asc' }, take: matchingLimits.combinations + 1,
    include: { weightEvent: { select: { readingId: true } },
      _count: { select: { registrationsBefore: true, registrationsAfter: true } } },
  });
  if (later.length > matchingLimits.combinations) return false;
  const now = new Date();
  let prior = reading;
  for (const row of later) {
    const laterWeight = weightMilligramsFromLiteral(row.weightGrams.toFixed());
    if (row.sectionId !== reading.sectionId || row.sensorId !== reading.sensorId ||
        row.sequence !== prior.sequence + 1n || row.sequence > BigInt(Number.MAX_SAFE_INTEGER) ||
        row.measuredAt < prior.measuredAt || row.receivedAt < prior.receivedAt ||
        row.measuredAt > now || row.receivedAt > now || !timelyWeightObservation(row.measuredAt, row.receivedAt) ||
        !row.stable || row.processingStatus !== 'queued' || laterWeight === null || laterWeight > capacity ||
        row.weightEvent || row._count.registrationsBefore || row._count.registrationsAfter ||
        new ExactDecimal(row.weightGrams.toFixed()).minus(reading.weightGrams.toFixed()).abs().gt(noise)) return false;
    prior = row;
  }
  return true;
}

function sameReturnOffers(stored, current) {
  if (!current || stored.size !== current.length) return false;
  return current.every((group) => {
    const offered = stored.get(combinationKey(group.map(({ copyId }) => copyId)));
    if (!offered) return false;
    return group.every((copy) => offered.some((old) =>
      old.copyId === copy.copyId && old.bookId === copy.bookId && old.originalSectionId === copy.originalSectionId &&
      old.registeredWeightGrams === copy.registeredWeightGrams));
  });
}

export async function selectAmbiguousReturn({ weightEventId, copyIds, adminContext }) {
  const { prisma } = await import('../config/database.js');
  const noise = process.env.SMART_BOOKSHELF_WEIGHT_NOISE_GRAMS ?? '5';
  let result;
  try {
    result = await prisma.$transaction(async (transaction) => {
      await transaction.$queryRaw`SELECT set_config('lock_timeout', '2s', true)`;
      const proof = await authorizeAdminTransaction(transaction, adminContext);
      if (!proof) return { error: 'ADMIN_AUTH_REQUIRED' };
      await lockWeightResolution(transaction);
      const where = { weightEventId };
      const target = await transaction.weightEvent.findUnique({ where, select: { sectionId: true, readingId: true } });
      if (!target) return { error: 'WEIGHT_EVENT_NOT_FOUND' };
      const { sectionId, readingId } = target;
      const conflict = { error: 'RETURN_SELECTION_CONFLICT' };
      if (!await lockResolutionSection(transaction, sectionId)) return conflict;
      const sensor = await lockSectionWeightSensor(transaction, sectionId);
      await transaction.$queryRaw`SELECT reading_id FROM weight_readings WHERE reading_id = ${readingId}::uuid FOR UPDATE`;
      await transaction.$queryRaw`SELECT weight_event_id FROM weight_events WHERE weight_event_id = ${weightEventId}::uuid FOR UPDATE`;
      const event = await transaction.weightEvent.findUnique({ where, include: { ...resolutionRelations, reading: true } });
      if (!event || event.sectionId !== sectionId || event.readingId !== readingId || !isAmbiguousReturnEvidence(event)) {
        return conflict;
      }
      if (event.resolutionStatus === 'resolved') {
        const audit = await auditedReturnSelection(transaction, event);
        const replay = existingResolutionResult('return', event, event.reading, audit);
        if (replay.outcome !== 'already_resolved' || !sameCopies(copyIds, replay.copyIds)) return conflict;
        return { selection: selectionResponse(weightEventId, copyIds, event.returnBorrowings) };
      }
      if (event.resolutionStatus !== returnSelectionStatus ||
          existingUnresolvedResult(event, event.reading).outcome !== 'already_recorded' || !sensor?.sensorId?.trim()) return conflict;
      const stored = new Map(event.candidateCombinations.map((group) => [
        combinationKey(group.map(({ copyId }) => copyId)), group,
      ]));
      const key = combinationKey(copyIds);
      const selected = stored.get(key);
      if (!selected || selected.some(({ originalSectionId }) => originalSectionId !== sectionId)) return conflict;
      if (await findPendingForOtherAssignment(transaction, sectionId, sensor, {
        in: ['queued', 'review_required'],
      })) return conflict;
      await lockSectionInventory(transaction, sectionId);
      const match = await matchAmbiguousReturn(transaction, event, noise);
      if (match.outcome !== 'ambiguous' || !match.searchComplete || match.direction !== 'return' ||
          !event.deltaWeightGrams.eq(match.deltaWeightGrams) ||
          !match.combinations.some((group) => combinationKey(group.copyIds) === key && group.location === 'local') ||
          await hasUnanchoredProcessedReading(transaction, sectionId, noise, readingId) ||
          !await safeReturnObservation(transaction, event.reading, noise) ||
          await foreignReturnBlockReason(transaction, sectionId, noise) ||
          !sameReturnOffers(stored, await loadCandidateEvidence(transaction, match))) return conflict;
      const eligibleCopies = eligibleReturnCopies(sectionId, copyIds);
      const copies = await transaction.bookCopy.findMany({ where: eligibleCopies, select: { copyId: true, status: true } });
      if (copies.length !== copyIds.length) return conflict;
      const returns = await loadReturnBorrowings(transaction, copies, sectionId, event.reading.measuredAt);
      if (returns.reason) return conflict;
      const resolvedAt = new Date();
      if (resolvedAt < event.detectedAt) return conflict;
      await attachResolutionCopies(transaction, weightEventId, copyIds, eligibleCopies, 'available');
      const closed = await closeReturnBorrowings(transaction, returns.loans, weightEventId, event.reading.measuredAt);
      await transaction.weightEvent.update({ where, data: { resolutionStatus: 'resolved', resolvedAt } });
      await advanceVerifiedBaseline(transaction, sectionId, readingId, event.reading.weightGrams, resolvedAt);
      await recordAdminAudit(transaction, proof, adminReturnPolicy, { entityId: weightEventId, reason: returnSelectionReason,
        previousData: { weightEventId, sectionId, readingId, resolutionStatus: returnSelectionStatus, resolvedAt: null,
          selectedCopyIds: null, physicalReturnConfirmed: false },
        newData: { weightEventId, sectionId, readingId, resolutionStatus: 'resolved', resolvedAt,
          selectedCopyIds: key, physicalReturnConfirmed: true },
      });
      return { changed: true, sectionId, selection: selectionResponse(weightEventId, copyIds, closed) };
    }, { isolationLevel: 'ReadCommitted', maxWait: 2000, timeout: 5000 });
  } catch (error) {
    if (isResolutionLockBusy(error) || ['P2028', 'P2034'].includes(error.code)) return { error: 'SELECTION_LOCK_BUSY' };
    throw error;
  }
  if (result.changed) {
    for (const { borrowingId, copyId } of result.selection.borrowings) {
      publishCopyReturned({ borrowingId, copyId, sectionId: result.sectionId });
    }
  }
  return result;
}

async function resolveWeightChange(mode, {
  sectionId, readingId, noiseToleranceGrams = process.env.SMART_BOOKSHELF_WEIGHT_NOISE_GRAMS ?? '5',
  matchingToleranceGrams,
}) {
  const { prisma } = await import('../config/database.js');
  const queue = mode === 'queue';
  let contentionReason = 'RESOLUTION_LOCK_BUSY';
  let committed;
  try {
    committed = await prisma.$transaction(async (transaction) => {
      // Across sections a new removal can change a return's plausible candidate set.
      await lockWeightResolution(transaction);
      contentionReason = 'INVENTORY_LOCK_BUSY';
      const section = await lockResolutionSection(transaction, sectionId);
      if (!section) return { outcome: 'blocked', reason: 'SECTION_NOT_FOUND' };
      const sensor = await lockSectionWeightSensor(transaction, sectionId);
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
        where: { readingId }, include: resolutionRelations,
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
        const audited = mode === 'return' ? await auditedReturnSelection(transaction, existing) : null;
        return existingResolutionResult(mode, existing, reading, audited);
      }

      if (!queue && sensor?.sensorId?.trim() && await findPendingForOtherAssignment(transaction, sectionId, sensor)) {
        return { outcome: 'blocked', reason: 'QUEUED_SENSOR_MISMATCH' };
      }

      await lockSectionInventory(transaction, sectionId);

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
        const unresolvedEvent = await transaction.weightEvent.create({
          data: {
            readingId, sectionId, previousWeightGrams: section.baselineWeightGrams,
            currentWeightGrams: reading.weightGrams, deltaWeightGrams: match.deltaWeightGrams,
            direction: match.direction, resolutionStatus, candidateCombinations, detectedAt, resolvedAt: null,
          },
          select: { weightEventId: true, sectionId: true, direction: true, resolutionStatus: true },
        });
        await markReadingProcessed(transaction, sectionId, readingId);
        return {
          outcome: 'recorded', weightEventId: unresolvedEvent.weightEventId,
          resolutionStatus: unresolvedEvent.resolutionStatus, unresolvedEvent,
        };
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
        const reason = await foreignReturnBlockReason(transaction, sectionId, noiseToleranceGrams, {
          copyIds: match.combinations[0].copyIds, matchingToleranceGrams,
        });
        if (reason) return { outcome: 'deferred', reason };
        contentionReason = 'INVENTORY_LOCK_BUSY';
      }

      // A verified baseline timestamp cannot precede the measurement or its receipt.
      const verifiedAt = new Date();
      if (verifiedAt < reading.measuredAt || verifiedAt < reading.receivedAt) {
        return { outcome: 'deferred', reason: 'READING_TIME_NOT_REACHED' };
      }

      const { copyIds, totalWeightGrams } = match.combinations[0];
      const eligibleCopies = isReturn ? eligibleReturnCopies(sectionId, copyIds) : availableRemovalCopies(sectionId, copyIds);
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
      await attachResolutionCopies(transaction, weightEventId, copyIds, eligibleCopies,
        isReturn ? 'available' : 'awaiting_borrower_name');
      let newPendingBorrowings;
      let closedBorrowings;
      if (isReturn) {
        const closed = await closeReturnBorrowings(transaction, returns.loans, weightEventId, reading.measuredAt);
        closedBorrowings = closed
          .map(({ borrowingId, copyId }) => ({ borrowingId, copyId, sectionId }))
          .sort((a, b) => a.copyId.localeCompare(b.copyId));
      } else {
        newPendingBorrowings = await createPendingRemovalBorrowings(transaction, weightEventId, copyIds, reading.measuredAt);
      }
      await markReadingProcessed(transaction, sectionId, readingId);
      await advanceVerifiedBaseline(transaction, sectionId, readingId, reading.weightGrams, verifiedAt);
      return {
        outcome: 'resolved', weightEventId, copyIds, ...(queue ? { direction } : {}),
        newPendingBorrowings, closedBorrowings,
      };
    }, { isolationLevel: 'ReadCommitted' });
  } catch (error) {
    if (isResolutionLockBusy(error)) {
      return { outcome: 'deferred', reason: contentionReason, ...(queue ? { sectionId, readingId } : {}) };
    }
    throw error;
  }
  const { newPendingBorrowings, closedBorrowings, unresolvedEvent, ...result } = committed;
  const pendingInCopyOrder = (newPendingBorrowings ?? []).sort((a, b) => a.copyId.localeCompare(b.copyId));
  for (const { borrowingId, copyId } of pendingInCopyOrder) {
    publishBorrowingPending({ borrowingId, copyId, weightEventId: result.weightEventId });
  }
  for (const borrowing of closedBorrowings ?? []) publishCopyReturned(borrowing);
  if (unresolvedEvent) publishWeightEventResolutionRequired(unresolvedEvent);
  return queue ? { ...result, sectionId, ...(readingId ? { readingId } : {}) } : result;
}
