import { Prisma } from '../generated/prisma/client.ts';
import { reconciliationAnchorReason, weightCapacityMilligrams } from './weight-reading.service.js';

// PostgreSQL stores weights as DECIMAL(65,30). Use enough precision for subtraction.
const ExactDecimal = Prisma.Decimal.clone({ precision: 66 });
const noiseLiteral = /^(0|[1-9]\d{0,8})(\.\d{1,3})?$/;
const maxSequence = BigInt(Number.MAX_SAFE_INTEGER);
export const activeRegistrationStates = ['awaiting_baseline', 'awaiting_book', 'awaiting_stable_reading'];
const registrationReadingFields = ['beforeReadingId', 'afterReadingId'];
const blocked = (reason) => ({ classification: 'blocked', reason });

export function isWeightNoiseTolerance(value) {
  return typeof value === 'string' && noiseLiteral.test(value);
}

function validWeight(weight) {
  return weight?.isFinite() && weight.gte(0);
}

function validSequence(sequence) {
  return typeof sequence === 'bigint' && sequence >= 0n && sequence <= maxSequence;
}

export function baselineBlockReason(section, baseline, sensor) {
  const { baselineWeightGrams, baselineVerifiedAt, baselineReadingId } = section;
  const metadata = [baselineWeightGrams, baselineVerifiedAt, baselineReadingId];
  if (metadata.every((value) => value == null)) return 'BASELINE_MISSING';
  if (metadata.some((value) => value == null) || !baseline || baseline.readingId !== baselineReadingId ||
      !baseline.stable || !['processed', 'review_required'].includes(baseline.processingStatus) ||
      !validWeight(baselineWeightGrams) || !validWeight(baseline.weightGrams) ||
      !baseline.weightGrams.eq(baselineWeightGrams) || !validSequence(baseline.sequence) ||
      baselineVerifiedAt < baseline.measuredAt || baselineVerifiedAt < baseline.receivedAt) {
    return 'BASELINE_INVALID';
  }
  if (baseline.sectionId !== section.sectionId || baseline.deviceId !== sensor.deviceId ||
      baseline.sensorId !== sensor.sensorId) {
    return 'BASELINE_PROVENANCE';
  }
  return null;
}

function classifyDelta(baseline, measured, tolerance) {
  const delta = new ExactDecimal(measured.toString()).minus(baseline.toString());
  const classification = delta.abs().lte(tolerance) ? 'no_change'
    : delta.isNegative() ? 'possible_removal' : 'possible_return';
  return { classification, deltaWeightGrams: delta.toFixed() };
}

export async function baselineEvidenceBlockReason(transaction, section, baseline) {
  const registrations = await transaction.registrationSession.findMany({
    where: { OR: registrationReadingFields.map((field) => ({ [field]: baseline.readingId })) },
    select: { sectionId: true, state: true, afterReadingId: true, afterWeightGrams: true, completedAt: true },
  });
  const needsProof = baseline.processingStatus === 'review_required' ||
    registrations.some(({ afterReadingId }) => afterReadingId === baseline.readingId);
  if (needsProof && !registrations.some((registration) =>
    registration.sectionId === section.sectionId && registration.state === 'completed' &&
    registration.afterReadingId === baseline.readingId &&
    registration.afterWeightGrams?.eq(baseline.weightGrams) &&
    registration.completedAt <= section.baselineVerifiedAt)) {
    return 'BASELINE_PROVENANCE';
  }
  const event = await transaction.weightEvent.findUnique({
    where: { readingId: baseline.readingId },
    select: {
      sectionId: true, direction: true, resolutionStatus: true, currentWeightGrams: true,
      resolvedAt: true, copies: { select: { copyId: true } },
      removalBorrowings: { select: { copyId: true, removedAt: true } },
      returnBorrowings: { select: { copyId: true, returnedAt: true } },
    },
  });
  if (event) {
    const removal = event.direction === 'removal';
    const loans = removal ? event.removalBorrowings : event.returnBorrowings;
    const unexpectedLoans = removal ? event.returnBorrowings : event.removalBorrowings;
    const copyIds = new Set(event.copies.map(({ copyId }) => copyId));
    if (event.sectionId !== section.sectionId || event.resolutionStatus !== 'resolved' ||
        !event.currentWeightGrams.eq(baseline.weightGrams) ||
        !event.resolvedAt || event.resolvedAt > section.baselineVerifiedAt ||
        !copyIds.size || loans.length !== copyIds.size || unexpectedLoans.length ||
        loans.some(({ copyId, removedAt, returnedAt }) =>
          !copyIds.has(copyId) || (removal ? removedAt : returnedAt)?.getTime() !== baseline.measuredAt.getTime())) {
      return 'BASELINE_PROVENANCE';
    }
  }
  const reconciliation = await transaction.auditLog.findFirst({
    where: { entityType: 'weight_reading', entityId: baseline.readingId, reason: reconciliationAnchorReason },
    select: { adminId: true, previousData: true, newData: true },
  });
  if (reconciliation) {
    const sectionAudit = await transaction.auditLog.findFirst({
      where: { entityType: 'section', entityId: section.sectionId, adminId: reconciliation.adminId,
        reason: reconciliationAnchorReason, newData: { path: ['baselineReadingId'], equals: baseline.readingId } },
      select: { newData: true },
    });
    const evidence = sectionAudit?.newData;
    if (reconciliation.previousData?.processingStatus !== 'queued' ||
        reconciliation.newData?.processingStatus !== 'processed' || evidence?.requiresReconciliation !== false ||
        evidence.deviceId !== baseline.deviceId || evidence.sensorId !== baseline.sensorId ||
        evidence.baselineWeightGrams !== baseline.weightGrams.toFixed() ||
        evidence.baselineVerifiedAt !== section.baselineVerifiedAt.toISOString()) return 'BASELINE_PROVENANCE';
  }
  return null;
}

// Call inside a database transaction. Any writes must use this same transaction.
export function classifyQueuedWeightReading(transaction, options) {
  return classifyWeightReading(transaction, options);
}

export function classifyAmbiguousRemovalReading(transaction, event, noiseToleranceGrams) {
  if (event.direction !== 'removal' || event.resolutionStatus !== 'awaiting_candidate_selection' || event.resolvedAt !== null) {
    return blocked('WEIGHT_EVENT_NOT_SELECTABLE');
  }
  return classifyWeightReading(transaction, { sectionId: event.sectionId, readingId: event.readingId, noiseToleranceGrams }, event);
}

export function classifyAmbiguousReturnReading(transaction, event, noiseToleranceGrams) {
  if (event.direction !== 'return' || event.resolutionStatus !== 'awaiting_admin_resolution' || event.resolvedAt !== null) {
    return blocked('WEIGHT_EVENT_NOT_SELECTABLE');
  }
  return classifyWeightReading(transaction, { sectionId: event.sectionId, readingId: event.readingId, noiseToleranceGrams }, event);
}

async function classifyWeightReading(transaction, {
  sectionId, readingId, noiseToleranceGrams = process.env.SMART_BOOKSHELF_WEIGHT_NOISE_GRAMS ?? '5',
}, selection) {
  if (!isWeightNoiseTolerance(noiseToleranceGrams)) {
    return blocked('NOISE_TOLERANCE_INVALID');
  }
  const [lockedSection] = await transaction.$queryRaw`
    SELECT section_id FROM sections WHERE section_id = ${sectionId}::uuid FOR UPDATE
  `;
  if (!lockedSection) return blocked('SECTION_NOT_FOUND');
  const section = await transaction.section.findUniqueOrThrow({
    where: { sectionId }, include: { baselineReading: true },
  });
  if (section.baselineReadingId === null && section.baselineWeightGrams === null &&
      section.baselineVerifiedAt === null) return blocked('BASELINE_MISSING');
  if (section.requiresReconciliation) return blocked('RECONCILIATION_REQUIRED');

  const [sensor] = await transaction.$queryRaw`
    SELECT device_id AS "deviceId", sensor_id AS "sensorId"
    FROM devices WHERE section_id = ${sectionId}::uuid AND retired_at IS NULL
      AND type = 'weight_sensor' FOR UPDATE
  `;
  if (!sensor?.sensorId?.trim()) return blocked('SENSOR_NOT_CONFIGURED');

  const baseline = section.baselineReading;
  const capacity = weightCapacityMilligrams(section);
  if (capacity === null || (baseline && baseline.weightGrams.gt(new ExactDecimal(capacity.toString()).div(1000)))) {
    return blocked('BASELINE_CAPACITY_UNSAFE');
  }
  const baselineProblem = baselineBlockReason(section, baseline, sensor);
  if (baselineProblem) return blocked(baselineProblem);
  if (selection && (!section.baselineWeightGrams.eq(selection.previousWeightGrams) ||
      section.baselineVerifiedAt > selection.detectedAt)) return blocked('BASELINE_CHANGED');

  const activeRegistration = await transaction.registrationSession.findFirst({
    where: { sectionId, state: { in: activeRegistrationStates } }, select: { registrationId: true },
  });
  if (activeRegistration) return blocked('REGISTRATION_ACTIVE');
  const unresolvedEvent = await transaction.weightEvent.findFirst({
    where: {
      sectionId, resolutionStatus: { notIn: ['resolved', 'dismissed'] },
      ...(selection && { weightEventId: { not: selection.weightEventId } }),
    },
    select: { weightEventId: true },
  });
  if (unresolvedEvent) return blocked('WEIGHT_EVENT_UNRESOLVED');

  const evidenceProblem = await baselineEvidenceBlockReason(transaction, section, baseline);
  if (evidenceProblem) return blocked(evidenceProblem);

  const reading = await transaction.weightReading.findUnique({ where: { readingId } });
  if (!reading) return blocked('READING_NOT_FOUND');
  if (reading.sectionId !== sectionId || reading.deviceId !== sensor.deviceId || reading.sensorId !== sensor.sensorId) {
    return blocked('READING_ASSIGNMENT_INVALID');
  }
  const expectedStatus = selection ? 'processed' : 'queued';
  if (!reading.stable || reading.processingStatus !== expectedStatus || !validWeight(reading.weightGrams) ||
      reading.weightGrams.gt(new ExactDecimal(capacity.toString()).div(1000)) ||
      (section.weightEvidenceAfter && (reading.measuredAt <= section.weightEvidenceAfter ||
        reading.receivedAt <= section.weightEvidenceAfter))) {
    return blocked('READING_INELIGIBLE');
  }
  const registrationReading = await transaction.registrationSession.findFirst({
    where: { OR: registrationReadingFields.map((field) => ({ [field]: readingId })) },
    select: { registrationId: true },
  });
  if (registrationReading) return blocked('REGISTRATION_READING');
  if (!validSequence(reading.sequence) || reading.sequence <= baseline.sequence ||
      reading.measuredAt < baseline.measuredAt || reading.receivedAt < baseline.receivedAt) {
    return blocked('READING_ORDER_UNSAFE');
  }

  const earlier = await transaction.weightReading.findFirst({
    where: {
      deviceId: sensor.deviceId, sequence: { lt: reading.sequence }, readingId: { not: baseline.readingId },
      processingStatus: { in: ['queued', 'review_required'] },
    },
    orderBy: [{ sequence: 'asc' }, { readingId: 'asc' }], select: { processingStatus: true },
  });
  if (earlier) {
    return blocked(earlier.processingStatus === 'queued' ? 'EARLIER_READING_QUEUED' : 'EARLIER_READING_UNSAFE');
  }

  const laterWork = await transaction.weightReading.findFirst({
    where: { deviceId: sensor.deviceId, sequence: { gt: reading.sequence }, processingStatus: 'processed' },
    select: { readingId: true },
  });
  if (laterWork) return blocked('READING_ORDER_UNSAFE');

  const [stream] = await transaction.$queryRaw`
    SELECT count(*) AS count, count(DISTINCT sequence) AS "uniqueCount",
           bool_and(section_id = ${sectionId}::uuid AND sensor_id = ${sensor.sensorId}) AS "sameSource",
           max(measured_at) FILTER (WHERE sequence < ${reading.sequence}) AS "previousMeasuredAt"
    FROM weight_readings
    WHERE device_id = ${sensor.deviceId}::uuid AND sequence BETWEEN ${baseline.sequence} AND ${reading.sequence}
  `;
  if (stream.count !== stream.uniqueCount || stream.count !== reading.sequence - baseline.sequence + 1n ||
      !stream.sameSource || reading.measuredAt < stream.previousMeasuredAt) {
    return blocked('READING_ORDER_UNSAFE');
  }

  return classifyDelta(baseline.weightGrams, reading.weightGrams, noiseToleranceGrams);
}
