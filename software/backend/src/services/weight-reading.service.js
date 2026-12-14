export const maxReadingAgeMs = 120_000;
export const allowedFutureSkewMs = 5_000;
const defaultCapacityGrams = '20000';
const gramLiteral = /^(0|[1-9]\d{0,8})(?:\.(\d{1,3}))?$/;
const sequenceLiteral = /^(0|[1-9]\d{0,15})$/;
const numericLiterals = new WeakMap();
const activeRegistrationStates = ['awaiting_baseline', 'awaiting_book', 'awaiting_stable_reading'];
export const registrationStartAuditReason = 'physical_inventory_confirmed';
export const reconciliationAnchorReason = 'section_reconciled';
export const reconciliationReviewReason = 'reconciliation_reading_reviewed';
const receiptFields = { readingId: true, deviceMessageId: true, processingStatus: true, receivedAt: true };
export const sourceIdentifier = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

// JSON.parse exposes the original token even when its JavaScript Number was rounded.
export function captureReadingNumbers(key, value, context) {
  if ((key === 'weightGrams' || key === 'sequence') && typeof value === 'number') {
    let literals = numericLiterals.get(this);
    if (!literals) {
      literals = new Map();
      numericLiterals.set(this, literals);
    }
    literals.set(key, context.source);
  }
  return value;
}

export function weightMilligramsFromLiteral(literal) {
  const parts = typeof literal === 'string' && gramLiteral.exec(literal);
  return parts ? BigInt(parts[1]) * 1000n + BigInt((parts[2] ?? '').padEnd(3, '0')) : null;
}

export function weightCapacityMilligrams(section) {
  const capacity = weightMilligramsFromLiteral(section?.maxWeightGrams?.toFixed() ??
    process.env.SMART_BOOKSHELF_WEIGHT_CAPACITY_GRAMS ?? defaultCapacityGrams);
  return capacity > 0n ? capacity : null;
}

export function timelyWeightObservation(measuredAt, receivedAt) {
  const age = receivedAt - measuredAt;
  return age <= maxReadingAgeMs && age >= -allowedFutureSkewMs;
}

export function parseReadingNumbers(body) {
  const literals = numericLiterals.get(body);
  const weightGrams = literals?.get('weightGrams');
  const count = literals?.get('sequence');
  const weightMilligrams = weightMilligramsFromLiteral(weightGrams);
  if (weightMilligrams === null || !Number.isSafeInteger(body.sequence) ||
      typeof count !== 'string' || !sequenceLiteral.test(count)) return null;
  return { weightGrams, weightMilligrams, sequence: BigInt(count) };
}

function receipt(reading) {
  const { readingId, deviceMessageId, processingStatus, receivedAt } = reading;
  return { readingId, deviceMessageId, processingStatus, receivedAt };
}

export async function findTrustedReadingClock(transaction, deviceId, beforeSequence) {
  const [reading] = await transaction.$queryRaw`
    SELECT reading.measured_at AS "measuredAt", reading.received_at AS "receivedAt"
    FROM weight_readings AS reading
    WHERE reading.device_id = ${deviceId}::uuid AND reading.sequence < ${beforeSequence}::bigint
      AND reading.processing_status <> 'review_required'
      AND (reading.processing_status <> 'ignored' OR NOT EXISTS (
        SELECT FROM audit_logs AS audit WHERE audit.entity_type = 'weight_reading'
          AND audit.entity_id = reading.reading_id AND audit.reason = ${reconciliationReviewReason}
      ))
    ORDER BY reading.sequence DESC LIMIT 1
  `;
  return reading;
}

export async function ingestWeightReading(reading, weightMilligrams) {
  const { prisma } = await import('../config/database.js');
  const { deviceId, sectionId, deviceMessageId, sensorId, weightGrams, stable, sequence, measuredAt, receivedAt } = reading;

  return prisma.$transaction(async (transaction) => {
    // Future matching and registration writers can serialize on the same section row.
    const [section] = await transaction.$queryRaw`
      SELECT last_read_at AS "weightMeasuredAt", max_weight_g AS "maxWeightGrams",
        weight_evidence_after AS "weightEvidenceAfter" FROM sections
      WHERE section_id = ${sectionId}::uuid FOR UPDATE
    `;
    const [device] = await transaction.$queryRaw`
      SELECT section_id AS "sectionId", sensor_id AS "sensorId", type::text AS type, status::text
      FROM devices WHERE device_id = ${deviceId}::uuid AND retired_at IS NULL FOR UPDATE
    `;
    if (!device) return { error: 'DEVICE_NOT_FOUND' };
    if (device.type !== 'weight_sensor') return { error: 'DEVICE_TYPE_UNSUPPORTED' };
    if (!section || device.sectionId !== sectionId) return { error: 'DEVICE_ASSIGNMENT_CHANGED' };
    if (!device.sensorId?.trim()) return { error: 'SENSOR_NOT_CONFIGURED' };
    if (device.sensorId !== sensorId) return { error: 'DEVICE_ASSIGNMENT_CHANGED' };

    const previousMessage = await transaction.weightReading.findUnique({
      where: { deviceId_deviceMessageId: { deviceId, deviceMessageId } },
    });
    if (previousMessage) {
      if (previousMessage.sectionId !== sectionId || previousMessage.sensorId !== sensorId ||
          !previousMessage.weightGrams.equals(weightGrams) || previousMessage.stable !== stable ||
          previousMessage.sequence !== sequence || previousMessage.measuredAt.getTime() !== measuredAt.getTime()) {
        return { error: 'READING_ID_CONFLICT' };
      }
      return { created: false, reading: receipt(previousMessage) };
    }
    const capacity = weightCapacityMilligrams(section);
    if (capacity === null) return { error: 'READING_SERVICE_UNAVAILABLE' };

    const prior = await transaction.weightReading.findFirst({
      where: { deviceId }, orderBy: { sequence: 'desc' },
      select: { sequence: true, measuredAt: true, processingStatus: true },
    });
    if (prior && sequence <= prior.sequence) return { error: 'READING_SEQUENCE_CONFLICT' };
    if (prior && sequence !== prior.sequence + 1n) return { error: 'READING_SEQUENCE_GAP' };

    // Unsafe observations consume their sequence but must not become an ordering reference.
    const lastTrusted = ['ignored', 'review_required'].includes(prior?.processingStatus)
      ? await findTrustedReadingClock(transaction, deviceId, sequence) : prior;
    // A request can wait for the Section lock while finalization commits.
    // Measurements from that interval must not become ordinary borrow/return inputs.
    const closedRegistration = await transaction.registrationSession.findFirst({
      where: { sectionId, state: 'completed', createdAt: { lte: receivedAt },
        completedAt: { gte: measuredAt < receivedAt ? measuredAt : receivedAt } },
      select: { registrationId: true },
    });
    const [lastReconciliation] = await transaction.$queryRaw`
      SELECT new_data->>'baselineVerifiedAt' AS boundary FROM audit_logs
      WHERE entity_type = 'section' AND entity_id = ${sectionId}::uuid AND reason = ${reconciliationAnchorReason}
      ORDER BY boundary DESC NULLS FIRST LIMIT 1
    `;
    const reconciledAt = lastReconciliation && Date.parse(lastReconciliation.boundary);
    const beforeReconciliation = lastReconciliation &&
      (!Number.isFinite(reconciledAt) || measuredAt <= reconciledAt || receivedAt <= reconciledAt);
    const overload = weightMilligrams > capacity;
    const unsafe = overload || device.status === 'error' ||
      (section.weightEvidenceAfter && (measuredAt <= section.weightEvidenceAfter || receivedAt <= section.weightEvidenceAfter)) ||
      Boolean(closedRegistration) || beforeReconciliation || !timelyWeightObservation(measuredAt, receivedAt) ||
      (lastTrusted && measuredAt < lastTrusted.measuredAt) ||
      (section.weightMeasuredAt !== null && measuredAt < section.weightMeasuredAt);
    const registration = !unsafe && await transaction.registrationSession.findFirst({
      where: { sectionId, state: { in: activeRegistrationStates } },
      select: { registrationId: true },
    });
    const start = registration && await transaction.auditLog.findFirst({
      where: { entityType: 'registration_session', entityId: registration.registrationId,
        action: 'registration_session.create', reason: registrationStartAuditReason },
      select: { auditId: true },
    });
    const processingStatus = unsafe || (stable && registration && !start) ? 'review_required' : stable ? 'queued' : 'ignored';
    const persisted = await transaction.weightReading.create({
      data: { ...reading, processingStatus }, select: receiptFields,
    });
    if (unsafe) {
      await transaction.section.update({ where: { sectionId }, data: { requiresReconciliation: true,
        ...(overload && { weightEvidenceAfter: new Date(Math.max(receivedAt, section.weightEvidenceAfter ?? 0)) }) } });
    } else if (processingStatus === 'queued' && !registration) {
      await transaction.section.update({
        where: { sectionId }, data: { currentWeightGrams: weightGrams, weightMeasuredAt: measuredAt },
      });
    }
    return { created: true, reading: persisted };
  }, { isolationLevel: 'ReadCommitted' });
}
