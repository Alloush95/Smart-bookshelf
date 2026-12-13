import { recordAdminAudit } from './admin-audit.js';
import { afterWeightBoundary, sectionCapacity, capacityConflict } from './section-capacity.service.js';
import { createAuditedBook } from './admin-book.service.js';
import { lockAdminSection } from './admin-section.service.js';
import { authorizeAdminTransaction } from './admin-sessions.js';
import { effectiveDeviceStatus } from './device.service.js';
import { isResolutionLockBusy, lockSectionInventory, lockWeightResolution } from './resolution-locks.js';
import { activeRegistrationStates, baselineBlockReason, baselineEvidenceBlockReason,
  isWeightNoiseTolerance } from './weight-detection.service.js';
import { hasUnanchoredProcessedReading } from './weight-resolution.service.js';
import { registrationStartAuditReason, timelyWeightObservation, weightMilligramsFromLiteral,
  weightCapacityMilligrams } from './weight-reading.service.js';

const lifetimeMs = 15 * 60_000;
const freshnessMs = 120_000;
const maxObservations = 512;
const openLoans = ['awaiting_borrower_name', 'borrowed'];
const active = { in: activeRegistrationStates };
const uuid = { type: 'uuid' };
const nullableUuid = { ...uuid, nullable: true };
const text = { type: 'text' };
const nullableText = { ...text, nullable: true };
const timestamp = { type: 'timestamp' };
const nullableTimestamp = { ...timestamp, nullable: true };
const registrationFields = {
  registrationId: uuid, sectionId: uuid, bookId: uuid, copyId: nullableUuid, state: text,
  beforeReadingId: nullableUuid, afterReadingId: nullableUuid, beforeWeightGrams: nullableText,
  afterWeightGrams: nullableText, createdAt: timestamp, completionRequestedAt: nullableTimestamp,
  completedAt: nullableTimestamp, failedAt: nullableTimestamp,
};
export const registrationSelect = Object.fromEntries(Object.keys(registrationFields).map((field) => [field, true]));
const writeSelect = { ...registrationSelect, failureReason: true };
const policy = { entityType: 'registration_session', idField: 'registrationId',
  fields: { ...registrationFields, failureReason: nullableText } };
const createPolicy = { ...policy, operation: 'create', reasons: [registrationStartAuditReason],
  fields: { ...policy.fields, deviceId: uuid, sensorId: text, previousReadingId: nullableUuid } };
const updatePolicy = { ...policy, operation: 'update',
  reasons: ['capture_before', 'placed', 'finalize', 'abandoned', 'expired', 'incorrect_placement', 'sensor_failure'] };
const copyPolicy = { entityType: 'book_copy', idField: 'copyId', operation: 'create',
  fields: { copyId: uuid, bookId: uuid, sectionId: uuid, status: text, registeredWeight: text } };
const sectionPolicy = { entityType: 'section', idField: 'sectionId', operation: 'update',
  reasons: ['registration_completed', 'registration_cancelled'],
  fields: { sectionId: uuid, requiresReconciliation: { type: 'boolean' }, baselineReadingId: nullableUuid,
    baselineWeightGrams: nullableText, baselineVerifiedAt: nullableTimestamp,
    currentWeightGrams: nullableText, weightMeasuredAt: nullableTimestamp } };
const decimalFields = new Set(['beforeWeightGrams', 'afterWeightGrams', 'registeredWeight',
  'baselineWeightGrams', 'currentWeightGrams']);
const sectionSelect = Object.fromEntries(Object.keys(sectionPolicy.fields).map((field) => [field, true]));
const result = (outcome) => ({ outcome });

function snapshot(row, fields) {
  return Object.fromEntries(Object.keys(fields).map((field) => [
    field, decimalFields.has(field) ? (row[field]?.toFixed() ?? null) : row[field],
  ]));
}

function response(row, status = 200) {
  return { registration: Object.fromEntries(Object.keys(registrationSelect).map((key) => [key, row[key]])), status };
}

async function transactionFor(context, operation) {
  const { prisma } = await import('../config/database.js');
  try {
    return await prisma.$transaction(async (transaction) => {
      await transaction.$queryRaw`SELECT set_config('lock_timeout', '2s', true)`;
      const proof = await authorizeAdminTransaction(transaction, context);
      if (!proof) return result('unauthorized');
      await lockWeightResolution(transaction);
      return operation(transaction, proof);
    }, { isolationLevel: 'ReadCommitted', maxWait: 2000, timeout: 5000 });
  } catch (error) {
    if (isResolutionLockBusy(error) || ['P2028', 'P2034'].includes(error.code)) return result('busy');
    throw error;
  }
}

async function dbNow(transaction) {
  const [{ now }] = await transaction.$queryRaw`SELECT date_trunc('milliseconds', clock_timestamp()) AS now`;
  return now;
}

async function eligibility(transaction, sectionId, now, starting) {
  const [device] = await transaction.$queryRaw`
    SELECT device_id AS "deviceId" FROM devices WHERE section_id = ${sectionId}::uuid
      AND type = 'weight_sensor' AND retired_at IS NULL FOR UPDATE NOWAIT
  `;
  if (!device) return result('sensor');
  const sensor = await transaction.device.findUnique({ where: { deviceId: device.deviceId } });
  if (!sensor.sensorId?.trim() || effectiveDeviceStatus(sensor, now) !== 'online') return result('sensor');
  await lockSectionInventory(transaction, sectionId);
  const section = await transaction.section.findUniqueOrThrow({
    where: { sectionId }, include: { baselineReading: true },
  });
  const noise = process.env.SMART_BOOKSHELF_WEIGHT_NOISE_GRAMS ?? '5';
  const capacity = weightCapacityMilligrams(section);
  if (!capacity || !isWeightNoiseTolerance(noise)) return result('busy');
  const noiseMg = weightMilligramsFromLiteral(noise);
  const [invalidInventory] = await transaction.$queryRaw`
    SELECT copy.copy_id FROM book_copies AS copy
    LEFT JOIN borrowings AS loan ON loan.copy_id = copy.copy_id
      AND loan.lifecycle_status IN ('awaiting_borrower_name', 'borrowed')
    WHERE copy.section_id = ${sectionId}::uuid AND (
      (copy.status IN ('available', 'archived') AND loan.borrowing_id IS NOT NULL)
      OR (copy.status = 'awaiting_borrower_name' AND loan.lifecycle_status IS DISTINCT FROM 'awaiting_borrower_name')
      OR (copy.status = 'borrowed' AND loan.lifecycle_status IS DISTINCT FROM 'borrowed')
    ) LIMIT 1
  `;
  const event = await transaction.weightEvent.findFirst({
    where: { sectionId, resolutionStatus: { notIn: ['resolved', 'dismissed'] } }, select: { weightEventId: true },
  });
  if (invalidInventory || event) return result('sectionUnsafe');
  if (section.baselineReadingId) {
    if (section.requiresReconciliation || baselineBlockReason(section, section.baselineReading, sensor) ||
        await baselineEvidenceBlockReason(transaction, section, section.baselineReading) ||
        await hasUnanchoredProcessedReading(transaction, sectionId, noise)) return result('sectionUnsafe');
  } else {
    // A pristine commissioning hold has no verification boundary. Once one
    // exists, only reconciliation can establish the first trusted baseline.
    if (section.weightEvidenceAfter) return result('sectionUnsafe');
    const [used] = await transaction.$queryRaw`
      SELECT 1 WHERE EXISTS (SELECT FROM book_copies WHERE section_id = ${sectionId}::uuid)
        OR EXISTS (SELECT FROM weight_events WHERE section_id = ${sectionId}::uuid)
        OR EXISTS (SELECT FROM registration_sessions WHERE section_id = ${sectionId}::uuid
          AND (${starting} OR state IN ('completed','failed')))
        OR EXISTS (SELECT FROM devices WHERE section_id = ${sectionId}::uuid
          AND type = 'weight_sensor' AND retired_at IS NOT NULL)
        OR (${starting} AND EXISTS (SELECT FROM weight_readings WHERE section_id = ${sectionId}::uuid))
    `;
    if (used || section.currentWeightGrams !== null || section.weightMeasuredAt !== null) return result('sectionUnsafe');
  }
  if (starting) {
    const full = capacityConflict(sectionId, await sectionCapacity(transaction, section));
    if (full) return full;
    const pending = await transaction.weightReading.findFirst({
      where: { OR: [{ sectionId }, { deviceId: sensor.deviceId }],
        readingId: section.baselineReadingId ? { not: section.baselineReadingId } : undefined,
        processingStatus: { in: ['queued', 'review_required'] } },
      select: { readingId: true },
    });
    if (pending) return result('sectionUnsafe');
  }
  return { section, sensor, noiseMg, capacity };
}

export function startRegistration(context, sectionId, metadata) {
  return transactionFor(context, async (transaction, proof) => {
    const locked = await lockAdminSection(transaction, sectionId);
    if (!locked.section) return result(locked.outcome === 'missing' ? 'sectionMissing' : locked.outcome);
    const existing = await transaction.registrationSession.findFirst({
      where: { sectionId, state: active }, select: { registrationId: true },
    });
    if (existing) return { outcome: 'active', details: existing };
    const now = await dbNow(transaction);
    const check = await eligibility(transaction, sectionId, now, true);
    if (check.outcome) return check;
    const previous = await transaction.weightReading.findFirst({
      where: { deviceId: check.sensor.deviceId }, orderBy: { sequence: 'desc' },
    });
    if (previous && (previous.sectionId !== sectionId || previous.sensorId !== check.sensor.sensorId ||
        (!check.section.baselineReadingId || previous.sequence < check.section.baselineReading.sequence))) {
      return result('sectionUnsafe');
    }
    const book = metadata.bookId
      ? await transaction.book.findUnique({ where: { bookId: metadata.bookId }, select: { bookId: true } })
      : await createAuditedBook(transaction, proof, metadata);
    if (!book) return result('bookMissing');
    const registration = await transaction.registrationSession.create({
      data: { adminId: proof.admin.adminId, sectionId, bookId: book.bookId, createdAt: now }, select: writeSelect,
    });
    const newData = { ...snapshot(registration, policy.fields), deviceId: check.sensor.deviceId,
      sensorId: check.sensor.sensorId, previousReadingId: previous?.readingId ?? null };
    await recordAdminAudit(transaction, proof, createPolicy, {
      entityId: registration.registrationId, previousData: null, newData, reason: registrationStartAuditReason,
    });
    return response(registration, 201);
  });
}

async function registrationObservations(transaction, registration, check, now) {
  const { section, sensor, capacity } = check;
  const start = await transaction.auditLog.findFirst({
    where: { entityType: 'registration_session', entityId: registration.registrationId,
      action: 'registration_session.create', reason: registrationStartAuditReason },
    select: { newData: true },
  });
  if (start?.newData?.deviceId !== sensor.deviceId || start.newData.sensorId !== sensor.sensorId) {
    return result('unsafeEvidence');
  }
  const previousReadingId = start.newData.previousReadingId;
  const previous = previousReadingId && await transaction.weightReading.findUnique({
    where: { readingId: previousReadingId },
  });
  if (previousReadingId && (!previous || previous.deviceId !== sensor.deviceId ||
      previous.sectionId !== section.sectionId || previous.sensorId !== sensor.sensorId)) {
    return result('unsafeEvidence');
  }
  const foreign = await transaction.weightReading.findFirst({
    where: { sectionId: section.sectionId, deviceId: { not: sensor.deviceId },
      OR: [{ receivedAt: { gte: registration.createdAt } }, { processingStatus: { in: ['queued', 'review_required'] } }] },
    select: { readingId: true },
  });
  if (foreign) return result('unsafeEvidence');
  const rows = await transaction.weightReading.findMany({
    where: { deviceId: sensor.deviceId, ...(previous && { sequence: { gt: previous.sequence } }) },
    orderBy: [{ sequence: 'asc' }, { readingId: 'asc' }], take: maxObservations + 1,
    include: { weightEvent: { select: { weightEventId: true } },
      registrationsBefore: { select: { registrationId: true }, take: 2 },
      registrationsAfter: { select: { registrationId: true }, take: 1 } },
  });
  if (rows.length > maxObservations) return result('unsafeEvidence');
  let prior = previous;
  for (const row of rows) {
    const mg = weightMilligramsFromLiteral(row.weightGrams.toFixed());
    if (row.sectionId !== section.sectionId || row.sensorId !== sensor.sensorId || !afterWeightBoundary(section, row) ||
        row.receivedAt <= registration.createdAt || row.measuredAt <= registration.createdAt ||
        row.receivedAt > now || row.measuredAt > now || !timelyWeightObservation(row.measuredAt, row.receivedAt) ||
        (prior && (row.sequence !== prior.sequence + 1n || row.measuredAt < prior.measuredAt ||
          row.receivedAt < prior.receivedAt)) || row.sequence < 0n || row.sequence > BigInt(Number.MAX_SAFE_INTEGER) ||
        mg === null || mg > capacity || row.processingStatus !== (row.stable ? 'queued' : 'ignored') ||
        row.weightEvent || row.registrationsAfter.length ||
        row.registrationsBefore.some(({ registrationId }) => registrationId !== registration.registrationId)) {
      return result('unsafeEvidence');
    }
    prior = row;
  }
  return { rows };
}

function absolute(value) { return value < 0n ? -value : value; }

function beforeEvidence(rows, check, now) {
  const expected = check.section.baselineReadingId ? weightMilligramsFromLiteral(check.section.baselineWeightGrams.toFixed()) : 0n;
  if (expected === null || rows.some((row) =>
    absolute(weightMilligramsFromLiteral(row.weightGrams.toFixed()) - expected) > (check.section.baselineReadingId ? check.noiseMg : 0n))) {
    return result('unsafeEvidence');
  }
  const reading = rows.at(-1);
  return reading?.stable && now - reading.measuredAt <= freshnessMs ? { reading } : result('pending');
}

function afterEvidence(rows, registration, now, noise) {
  const beforeIndex = rows.findIndex(({ readingId }) => readingId === registration.beforeReadingId);
  if (beforeIndex < 0 || !rows[beforeIndex].stable ||
      !rows[beforeIndex].weightGrams.eq(registration.beforeWeightGrams)) return result('unsafeEvidence');
  const original = weightMilligramsFromLiteral(registration.beforeWeightGrams.toFixed());
  const tail = rows.slice(beforeIndex + 1);
  let high = original;
  let plateau = null;
  let after = null;
  for (const row of tail) {
    const mg = weightMilligramsFromLiteral(row.weightGrams.toFixed());
    if (mg < high - noise || (plateau !== null && absolute(mg - plateau) > noise)) return result('unsafeEvidence');
    if (mg > high) high = mg;
    if (row.stable && mg - original > noise && plateau === null) plateau = mg;
    if (row.stable && mg - original > noise && row.measuredAt > registration.completionRequestedAt &&
        row.receivedAt > registration.completionRequestedAt) after = row;
  }
  // An unstable tail is preserved for the next retry rather than skipped.
  if (!after || after !== rows.at(-1) || now - after.measuredAt > freshnessMs) return result('pending');
  const difference = weightMilligramsFromLiteral(after.weightGrams.toFixed()) - original;
  const weight = `${difference / 1000n}.${String(difference % 1000n).padStart(3, '0')}`;
  return { after, weight };
}

async function auditUpdate(transaction, proof, before, data, reason) {
  const registration = await transaction.registrationSession.update({
    where: { registrationId: before.registrationId }, data, select: writeSelect,
  });
  await recordAdminAudit(transaction, proof, updatePolicy, {
    entityId: before.registrationId, previousData: snapshot(before, policy.fields),
    newData: snapshot(registration, policy.fields), reason,
  });
  return registration;
}

async function updateSection(transaction, proof, section, data, reason) {
  const updated = await transaction.section.update({ where: { sectionId: section.sectionId }, data, select: sectionSelect });
  await recordAdminAudit(transaction, proof, sectionPolicy, {
    entityId: section.sectionId, previousData: snapshot(section, sectionPolicy.fields),
    newData: snapshot(updated, sectionPolicy.fields), reason,
  });
}

async function finalize(transaction, proof, section, registration, rows, { after, weight }, now) {
  const copy = await transaction.bookCopy.create({ data: {
    sectionId: section.sectionId, bookId: registration.bookId, registeredWeight: weight, status: 'available',
  } });
  await recordAdminAudit(transaction, proof, copyPolicy, {
    entityId: copy.copyId, previousData: null, newData: snapshot(copy, copyPolicy.fields),
  });
  const completed = await auditUpdate(transaction, proof, registration, {
    state: 'completed', copyId: copy.copyId, afterReadingId: after.readingId, afterWeightGrams: after.weightGrams, completedAt: now,
  }, 'finalize');
  await transaction.weightReading.updateMany({
    where: { readingId: { in: rows.filter((row) => row !== after && row.stable).map((row) => row.readingId) } },
    data: { processingStatus: 'ignored' },
  });
  await transaction.weightReading.update({
    where: { readingId: after.readingId }, data: { processingStatus: 'processed' },
  });
  await updateSection(transaction, proof, section, {
    baselineReadingId: after.readingId, baselineWeightGrams: after.weightGrams, baselineVerifiedAt: now,
    currentWeightGrams: after.weightGrams, weightMeasuredAt: after.measuredAt, requiresReconciliation: false,
  }, 'registration_completed');
  return response(completed);
}

const transitions = {
  capture_before: ['awaiting_baseline', 200], placed: ['awaiting_book', 202], finalize: ['awaiting_stable_reading', 200],
};
const order = [...activeRegistrationStates, 'completed'];

export function advanceRegistration(context, registrationId, { action, reason }) {
  return transactionFor(context, async (transaction, proof) => {
    const where = { registrationId };
    const found = await transaction.registrationSession.findUnique({ where, select: { sectionId: true } });
    if (!found) return result('missing');
    const locked = await lockAdminSection(transaction, found.sectionId);
    if (!locked.section) return result('busy');
    await transaction.$queryRaw`
      SELECT registration_id FROM registration_sessions WHERE registration_id = ${registrationId}::uuid FOR UPDATE NOWAIT
    `;
    const registration = await transaction.registrationSession.findUniqueOrThrow({ where, select: writeSelect });
    const now = await dbNow(transaction);
    const expired = now - registration.createdAt >= lifetimeMs;
    if (reason) {
      if (registration.state === 'failed' && registration.failureReason === reason) return response(registration);
      if (!activeRegistrationStates.includes(registration.state) || (reason === 'expired' && !expired)) return result('state');
      const failed = await auditUpdate(transaction, proof, registration, { state: 'failed', failedAt: now, failureReason: reason }, reason);
      const section = await transaction.section.findUniqueOrThrow({ where: { sectionId: found.sectionId } });
      if (!section.requiresReconciliation) await updateSection(transaction, proof, section,
        { requiresReconciliation: true }, 'registration_cancelled');
      return response(failed);
    }
    if (activeRegistrationStates.includes(registration.state) && expired) return result('expired');
    const [expected, status] = transitions[action];
    if (order.indexOf(registration.state) > order.indexOf(expected)) return response(registration, status);
    if (registration.state !== expected) return result('state');
    const check = await eligibility(transaction, found.sectionId, now, false);
    if (check.outcome) return check;
    const evidence = await registrationObservations(transaction, registration, check, now);
    if (evidence.outcome) return evidence;
    if (action === 'capture_before') {
      const selection = beforeEvidence(evidence.rows, check, now);
      if (selection.outcome) return selection;
      return response(await auditUpdate(transaction, proof, registration, {
        state: 'awaiting_book', beforeReadingId: selection.reading.readingId, beforeWeightGrams: selection.reading.weightGrams,
      }, action));
    }
    if (action === 'placed') {
      // Validate the interval up to this server-owned boundary. A placement may have arrived already.
      const observation = afterEvidence(evidence.rows, { ...registration, completionRequestedAt: now }, now, check.noiseMg);
      if (observation.outcome === 'unsafeEvidence') return observation;
      return response(await auditUpdate(transaction, proof, registration, {
        state: 'awaiting_stable_reading', completionRequestedAt: now,
      }, action), status);
    }
    const post = afterEvidence(evidence.rows, registration, now, check.noiseMg);
    if (post.outcome) return post;
    const full = capacityConflict(found.sectionId, await sectionCapacity(transaction, check.section), post.weight);
    if (full) return full;
    return finalize(transaction, proof, check.section, registration, evidence.rows, post, now);
  });
}
