const maxReadingAgeMs = 120_000;
const allowedFutureSkewMs = 5_000;
const defaultCapacityGrams = '20000';
const gramLiteral = /^(0|[1-9]\d{0,8})(?:\.(\d{1,3}))?$/;
const sequenceLiteral = /^(0|[1-9]\d{0,15})$/;
const numericLiterals = new WeakMap();
const activeRegistrationStates = ['awaiting_baseline', 'awaiting_book', 'awaiting_stable_reading'];
export const registrationStartAuditReason = 'physical_inventory_confirmed';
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

export function weightCapacityMilligrams() {
  const capacity = weightMilligramsFromLiteral(process.env.SMART_BOOKSHELF_WEIGHT_CAPACITY_GRAMS ?? defaultCapacityGrams);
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

export async function ingestWeightReading(reading, weightMilligrams) {
  const capacity = weightCapacityMilligrams();
  if (capacity === null) return { error: 'READING_SERVICE_UNAVAILABLE' };
  const { prisma } = await import('../config/database.js');
  const { deviceId, sectionId, deviceMessageId, sensorId, weightGrams, stable, sequence, measuredAt, receivedAt } = reading;

  return prisma.$transaction(async (transaction) => {
    // Future matching and registration writers can serialize on the same section row.
    const [section] = await transaction.$queryRaw`
      SELECT last_read_at AS "weightMeasuredAt" FROM sections
      WHERE section_id = ${sectionId}::uuid FOR UPDATE
    `;
    const [device] = await transaction.$queryRaw`
      SELECT section_id AS "sectionId", sensor_id AS "sensorId", type::text AS type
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
    if (weightMilligrams > capacity) return { error: 'VALIDATION_ERROR' };

    const prior = await transaction.weightReading.findFirst({
      where: { deviceId }, orderBy: { sequence: 'desc' },
      select: { sequence: true, measuredAt: true, processingStatus: true },
    });
    if (prior && sequence <= prior.sequence) return { error: 'READING_SEQUENCE_CONFLICT' };
    if (prior && sequence !== prior.sequence + 1n) return { error: 'READING_SEQUENCE_GAP' };

    // Unsafe observations consume their sequence but must not become an ordering reference.
    const lastTrusted = prior?.processingStatus === 'review_required'
      ? await transaction.weightReading.findFirst({
        where: { deviceId, processingStatus: { not: 'review_required' } },
        orderBy: { sequence: 'desc' }, select: { measuredAt: true },
      }) : prior;
    // A request can wait for the Section lock while finalization commits.
    // Measurements from that interval must not become ordinary borrow/return inputs.
    const closedRegistration = await transaction.registrationSession.findFirst({
      where: { sectionId, state: 'completed', createdAt: { lte: receivedAt },
        completedAt: { gte: measuredAt < receivedAt ? measuredAt : receivedAt } },
      select: { registrationId: true },
    });
    const unsafe = Boolean(closedRegistration) || !timelyWeightObservation(measuredAt, receivedAt) ||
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
      await transaction.section.update({ where: { sectionId }, data: { requiresReconciliation: true } });
    } else if (processingStatus === 'queued' && !registration) {
      await transaction.section.update({
        where: { sectionId }, data: { currentWeightGrams: weightGrams, weightMeasuredAt: measuredAt },
      });
    }
    return { created: true, reading: persisted };
  }, { isolationLevel: 'ReadCommitted' });
}
