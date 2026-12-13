import { createHash } from 'node:crypto';
import { Prisma } from '../generated/prisma/client.ts';
import { recordAdminAudit } from './admin-audit.js';
import { afterWeightBoundary, sectionCapacity } from './section-capacity.service.js';
import { authorizeAdminTransaction } from './admin-sessions.js';
import { lockAdminSection } from './admin-section.service.js';
import { effectiveDeviceStatus } from './device.service.js';
import { isResolutionLockBusy, lockSectionInventory, lockWeightResolution } from './resolution-locks.js';
import { activeRegistrationStates, isWeightNoiseTolerance } from './weight-detection.service.js';
import { findTrustedReadingClock, reconciliationAnchorReason, reconciliationReviewReason,
  timelyWeightObservation, weightCapacityMilligrams, weightMilligramsFromLiteral } from './weight-reading.service.js';

export const reconciliationLimit = 32;
const take = reconciliationLimit + 1;
const unresolved = { notIn: ['resolved', 'dismissed'] };
const pending = { in: ['queued', 'review_required'] };
const openLoanStatuses = ['awaiting_borrower_name', 'borrowed'];
const decimal = Prisma.Decimal.clone({ precision: 70 });
const readingSelect = { readingId: true, deviceId: true, sectionId: true, sensorId: true, sequence: true,
  weightGrams: true, stable: true, processingStatus: true, measuredAt: true, receivedAt: true };
const baselineSelect = { sectionId: true, requiresReconciliation: true, baselineReadingId: true,
  maxWeightGrams: true, weightEvidenceAfter: true, currentWeightGrams: true, weightMeasuredAt: true,
  baselineWeightGrams: true, baselineVerifiedAt: true, baselineReading: { select: readingSelect } };
const eventSelect = { weightEventId: true, readingId: true, direction: true,
  resolutionStatus: true, detectedAt: true, resolvedAt: true };
const uuid = { type: 'uuid' };
const text = { type: 'text' };
const nullable = (field) => ({ ...field, nullable: true });
const instant = { type: 'timestamp' };
const readingPolicy = { entityType: 'weight_reading', operation: 'update', idField: 'readingId',
  reasons: [reconciliationAnchorReason, reconciliationReviewReason],
  fields: { readingId: uuid, sectionId: uuid, deviceId: uuid, sensorId: text, processingStatus: text } };
const sectionPolicy = { entityType: 'section', operation: 'update', idField: 'sectionId',
  reasons: [reconciliationAnchorReason],
  fields: { sectionId: uuid, requiresReconciliation: { type: 'boolean' }, baselineReadingId: nullable(uuid),
    baselineWeightGrams: nullable(text), baselineVerifiedAt: nullable(instant),
    deviceId: nullable(uuid), sensorId: nullable(text), presentCopyIds: nullable(text),
    reviewedReadingIds: nullable(text),
    physicalInventoryConfirmed: nullable({ type: 'boolean' }),
    currentWeightGrams: nullable(text), weightMeasuredAt: nullable(instant) } };
const sectionDigestPolicy = { ...sectionPolicy, fields: {
  ...sectionPolicy.fields, presentCopyCount: nullable({ type: 'number' }), presentInventoryFingerprint: nullable(text),
} };
const historyReviewReason = 'reconciliation_history_reviewed';
const historyPolicy = { entityType: 'section', operation: 'update', idField: 'sectionId',
  reasons: [historyReviewReason],
  fields: { sectionId: uuid, reviewedAt: nullable(instant), reviewedReadingIds: nullable(text) } };
const inventoryAuditReason = 'section_reconciled_inventory_batch';
const inventoryAuditPolicy = { entityType: 'section', operation: 'update', idField: 'sectionId',
  reasons: [inventoryAuditReason], fields: { sectionId: uuid, readingId: uuid,
    batch: { type: 'number' }, presentCopyIds: nullable(text) } };

const bad = (outcome, details) => ({ outcome, details });
const isBusy = (error) => isResolutionLockBusy(error) || ['P2028', 'P2034'].includes(error.code);
const sameIds = (left, right) => left.length === right.length && left.every((id, idx) => id === right[idx]);
const safeSequence = (sequence) => sequence >= 0n && sequence <= BigInt(Number.MAX_SAFE_INTEGER);
const readingView = (row) => row ? { ...row, sequence: row.sequence.toString(), weightGrams: row.weightGrams.toFixed() } : null;
const baselineView = (row) => row.baselineReadingId ? { readingId: row.baselineReadingId,
  weightGrams: row.baselineWeightGrams.toFixed(), verifiedAt: row.baselineVerifiedAt } : null;

async function dbNow(transaction) {
  const [{ now }] = await transaction.$queryRaw`SELECT date_trunc('milliseconds', clock_timestamp()) AS now`;
  return now;
}

async function safeAnchor(transaction, section, sensor, candidate, now, capacity) {
  if (!candidate || !sensor || candidate.sectionId !== section.sectionId || candidate.sensorId !== sensor.sensorId ||
      !candidate.stable || candidate.processingStatus !== 'queued' || !safeSequence(candidate.sequence) ||
      !timelyWeightObservation(candidate.measuredAt, candidate.receivedAt) ||
      now - candidate.measuredAt > 120_000 || candidate.measuredAt > now || candidate.receivedAt > now) return false;
  const mg = weightMilligramsFromLiteral(candidate.weightGrams.toFixed());
  if (mg === null || mg > capacity) return false;

  const old = section.baselineReading;
  if (!afterWeightBoundary(section, candidate)) return false;
  if (section.baselineVerifiedAt && (candidate.measuredAt <= section.baselineVerifiedAt ||
      candidate.receivedAt <= section.baselineVerifiedAt)) return false;
  if (old?.deviceId === candidate.deviceId && candidate.sequence <= old.sequence) return false;
  const [stream] = await transaction.$queryRaw`
    SELECT count(*) AS count, count(DISTINCT sequence) AS "uniqueCount", min(sequence) AS first,
      bool_and(section_id = ${section.sectionId}::uuid AND sensor_id = ${sensor.sensorId}) AS "sameSource"
    FROM weight_readings
    WHERE device_id = ${sensor.deviceId}::uuid AND sequence <= ${candidate.sequence}
      AND (${old?.deviceId === candidate.deviceId ? old.sequence : null}::bigint IS NULL
        OR sequence >= ${old?.deviceId === candidate.deviceId ? old.sequence : null}::bigint)
  `;
  if (!stream.sameSource || !safeSequence(stream.first) || stream.count !== stream.uniqueCount ||
      stream.count !== candidate.sequence - stream.first + 1n) return false;
  const previous = await findTrustedReadingClock(transaction, sensor.deviceId, candidate.sequence);
  if (previous && (candidate.measuredAt < previous.measuredAt || candidate.receivedAt < previous.receivedAt)) return false;
  const [cutover] = await transaction.$queryRaw`
    SELECT GREATEST(
      (SELECT max(failed_at) FROM registration_sessions WHERE section_id = ${section.sectionId}::uuid),
      (SELECT max(resolved_at) FROM weight_events WHERE section_id = ${section.sectionId}::uuid),
      (SELECT max(loan.cancelled_at) FROM borrowings AS loan
        JOIN weight_events AS removal ON removal.weight_event_id = loan.removal_event_id
        WHERE removal.section_id = ${section.sectionId}::uuid AND loan.lifecycle_status = 'cancelled'),
      (SELECT max(COALESCE((new_data->>'heldAt')::timestamptz, created_at)) FROM audit_logs WHERE entity_type = 'section'
        AND entity_id = ${section.sectionId}::uuid AND new_data->>'requiresReconciliation' = 'true'),
      (SELECT max((new_data->>'reviewedAt')::timestamptz) FROM audit_logs WHERE entity_type = 'section'
        AND entity_id = ${section.sectionId}::uuid AND reason = ${historyReviewReason})
    ) AS boundary
  `;
  if (cutover.boundary && (candidate.measuredAt <= cutover.boundary || candidate.receivedAt <= cutover.boundary)) return false;

  const event = await transaction.weightEvent.findUnique({ where: { readingId: candidate.readingId }, select: { readingId: true } });
  const registration = await transaction.registrationSession.findFirst({
    where: { OR: [{ beforeReadingId: candidate.readingId }, { afterReadingId: candidate.readingId }] },
    select: { registrationId: true },
  });
  return !event && !registration;
}

function historyToken(section, sensor, rows) {
  return createHash('sha256').update(JSON.stringify({
    operation: 'review_history', sectionId: section.sectionId, baseline: baselineView(section),
    deviceId: sensor?.deviceId, sensorId: sensor?.sensorId, readings: rows.map(readingView),
  })).digest('hex');
}

function historicalReadings(transaction, sectionId, current) {
  return transaction.weightReading.findMany({
    where: { sectionId, processingStatus: pending, ...(current && { readingId: { not: current.readingId } }),
      weightEvent: null, verifiedBaselineFor: null,
      registrationsBefore: { none: {} }, registrationsAfter: { none: {} } },
    orderBy: [{ receivedAt: 'asc' }, { readingId: 'asc' }], take: reconciliationLimit, select: readingSelect,
  });
}

const hash = (value) => createHash('sha256').update(value).digest('hex');
const presentDigest = (copies) => hash(copies.map(({ copyId }) => copyId).join('\n'));

async function snapshot(transaction, sectionId, now, { restorationEventId, cancelledCopyId, history = false } = {}) {
  const section = await transaction.section.findUnique({ where: { sectionId }, select: baselineSelect });
  if (!section) return bad('missing');
  const device = await transaction.device.findFirst({
    where: { sectionId, type: 'weight_sensor', retiredAt: null },
    select: { deviceId: true, sensorId: true, status: true, lastSeenAt: true },
  });
  const sensor = device ? { deviceId: device.deviceId, sensorId: device.sensorId,
    status: effectiveDeviceStatus(device, now) } : null;
  const current = sensor && await transaction.weightReading.findFirst({
    where: { deviceId: sensor.deviceId }, orderBy: [{ sequence: 'desc' }, { readingId: 'desc' }],
    select: readingSelect,
  });
  const capacity = weightCapacityMilligrams(section);
  const capacityState = await sectionCapacity(transaction, section);
  const noise = process.env.SMART_BOOKSHELF_WEIGHT_NOISE_GRAMS ?? '5';
  const configured = capacity !== null && isWeightNoiseTolerance(noise);
  const eligibleReading = configured && await safeAnchor(transaction, section, sensor, current, now, capacity);
  const copies = [];
  const loans = [];
  let after;
  for (;;) {
    const page = await transaction.bookCopy.findMany({
      where: { sectionId, ...(after && { copyId: { gt: after } }), OR: [
        { status: { not: 'archived' } }, { borrowings: { some: { lifecycleStatus: { in: openLoanStatuses } } } },
      ] }, orderBy: { copyId: 'asc' }, take: reconciliationLimit,
      select: { copyId: true, status: true, registeredWeight: true, archivedAt: true, borrowings: {
        where: { lifecycleStatus: { in: openLoanStatuses } }, orderBy: { borrowingId: 'asc' },
        select: { copyId: true, borrowingId: true, lifecycleStatus: true, returnedAt: true },
      } },
    });
    for (const { borrowings, ...copy } of page) {
      copies.push(copy);
      loans.push(...borrowings);
    }
    if (page.length < reconciliationLimit) break;
    after = page.at(-1).copyId;
  }
  loans.sort((a, b) => a.borrowingId.localeCompare(b.borrowingId));
  const anchor = section.baselineReading;
  const priorWeight = anchor && configured && new decimal(anchor.weightGrams.toFixed());
  const unanchored = priorWeight ? { OR: [
    { deviceId: anchor.deviceId, sequence: { gt: anchor.sequence }, OR: [
      { weightEvent: { isNot: null } },
      { weightGrams: { lt: priorWeight.minus(noise).toFixed() } },
      { weightGrams: { gt: priorWeight.plus(noise).toFixed() } },
    ] },
    { deviceId: { not: anchor.deviceId }, receivedAt: { gt: section.baselineVerifiedAt } },
  ] } : {};
  const readings = await transaction.weightReading.findMany({
    where: { sectionId, ...(eligibleReading && { readingId: { not: current.readingId } }),
      OR: [{ processingStatus: pending }, { processingStatus: 'processed', ...unanchored }] },
    orderBy: { readingId: 'asc' }, take, select: readingSelect,
  });
  const events = await transaction.weightEvent.findMany({
    where: { sectionId, ...(section.baselineVerifiedAt && { OR: [
      { resolutionStatus: unresolved }, { resolvedAt: { gte: section.baselineVerifiedAt } },
    ] }) },
    orderBy: { weightEventId: 'asc' }, take, select: eventSelect,
  });
  const active = await transaction.registrationSession.findFirst({
    where: { sectionId, state: { in: activeRegistrationStates } }, select: { registrationId: true },
  });
  const foreignPending = sensor && await transaction.weightReading.findFirst({
    where: { deviceId: sensor.deviceId, sectionId: { not: sectionId }, processingStatus: pending },
    select: { readingId: true },
  });
  const bounded = [readings, events].every((rows) => rows.length <= reconciliationLimit);
  const loansByCopy = new Map(loans.map((loan) => [loan.copyId, loan]));
  const validInventory = loansByCopy.size === loans.length &&
    loans.every((loan) => !loan.returnedAt) &&
    copies.every((copy) => copy.archivedAt === null && copy.registeredWeight.isFinite() &&
      copy.registeredWeight.gt(0) && (copy.status === 'available' ? !loansByCopy.has(copy.copyId)
        : loansByCopy.get(copy.copyId)?.lifecycleStatus === copy.status));

  const presentCopies = copies.filter(({ status, copyId }) => status === 'available' || copyId === cancelledCopyId)
    .map(({ copyId, registeredWeight }) => ({ copyId, registeredWeight: registeredWeight.toFixed() }));
  const total = bounded && validInventory ? presentCopies.reduce(
    (sum, copy) => sum.plus(copy.registeredWeight), new decimal(0),
  ) : null;
  const difference = eligibleReading && total ? new decimal(current.weightGrams.toFixed()).minus(total) : null;
  const blockers = [
    [!section.requiresReconciliation && !restorationEventId, 'SECTION_NOT_ON_HOLD'],
    [!sensor?.sensorId?.trim() || sensor.status !== 'online', 'SENSOR_UNAVAILABLE'],
    [Boolean(active), 'ACTIVE_REGISTRATION'],
    [events.some(({ resolutionStatus, weightEventId }) => weightEventId !== restorationEventId &&
      !['resolved', 'dismissed'].includes(resolutionStatus)), 'UNRESOLVED_WEIGHT_EVENT'],
    [!bounded, 'EVIDENCE_LIMIT_EXCEEDED'],
    [bounded && !validInventory, 'INCONSISTENT_INVENTORY'],
    [!configured, 'WEIGHT_POLICY_UNAVAILABLE'],
    [capacityState.maximum && capacityState.reserved.gt(capacityState.maximum), 'SECTION_WEIGHT_CAPACITY_EXCEEDED'],
    [!current || !current.stable, 'STABLE_READING_UNAVAILABLE'],
    [Boolean(foreignPending) || (current?.stable && configured && !eligibleReading), 'UNSAFE_READING_EVIDENCE'],
    [difference && difference.abs().gt(noise), 'WEIGHT_MISMATCH'],
  ].filter(([condition]) => condition).map(([, code]) => code);
  const inventory = copies.map(({ copyId, status, registeredWeight }) => ({
    copyId, status, registeredWeight: registeredWeight.toFixed(), openBorrowingId: loansByCopy.get(copyId)?.borrowingId ?? null,
  }));
  const inventorySnapshotToken = hash(JSON.stringify({ sectionId, inventory, loans }));
  const large = copies.length > reconciliationLimit;
  const view = { sectionId, requiresReconciliation: section.requiresReconciliation, sensor,
    capacity: capacityState.view, inventorySnapshotToken, assignedCopyCount: copies.length,
    expectedPresentCopyCount: presentCopies.length, inventoryConfirmationMode: large ? 'digest' : 'ids',
    baseline: baselineView(section), reading: eligibleReading ? readingView(current) : null,
    ...(!large && { presentCopies, openBorrowings: loans.map(({ returnedAt: _returnedAt, ...loan }) => loan) }),
    expectedWeightGrams: total?.toFixed() ?? null, differenceGrams: difference?.toFixed() ?? null,
    readingsToReview: readings.slice(0, reconciliationLimit).map(readingView),
    weightEvents: events.slice(0, reconciliationLimit), eligible: blockers.length === 0, blockingReasons: blockers };
  const snapshotToken = view.eligible && !restorationEventId && !cancelledCopyId ? createHash('sha256')
    .update(JSON.stringify({ view, boundary: section.weightEvidenceAfter, policy: [capacity.toString(), noise] })).digest('hex') : null;
  const historyRows = history && section.requiresReconciliation && !active && readings.length > reconciliationLimit
    ? await historicalReadings(transaction, sectionId, current) : [];
  const historicalReview = historyRows.length ? {
    readings: historyRows.map(readingView), snapshotToken: historyToken(section, sensor, historyRows),
  } : null;
  return { preview: { ...view, snapshotToken, ...(historicalReview && { historicalReview }) },
    section, current, readings, historyRows, presentCopies, inventory };
}

// Persist the verified inventory separately from the operation's reading ID.
export const confirmationFields = {
  confirmationMode: nullable(text), presentCopyIds: nullable(text), presentCopyCount: nullable({ type: 'number' }),
  presentInventoryFingerprint: nullable(text), inventorySnapshotFingerprint: nullable(text),
};

export function confirmationAudit(request) {
  return {
    confirmationMode: request ? (request.presentCopyIds ? 'ids' : 'digest') : null,
    presentCopyIds: request?.presentCopyIds?.join(',') ?? null,
    presentCopyCount: request?.presentCopyCount ?? null,
    presentInventoryFingerprint: request?.presentCopyDigest ?? null,
    inventorySnapshotFingerprint: request?.inventorySnapshotToken ?? null,
  };
}

export function replayInventory(evidence, request) {
  // Legacy ID lists are complete. A legacy digest alone cannot prove the
  // original count or snapshot, so it cannot authorize a replay.
  if (request.presentCopyIds) {
    if ((evidence.confirmationMode !== undefined && evidence.confirmationMode !== 'ids') ||
        evidence.presentCopyIds !== request.presentCopyIds.join(',')) return null;
    return { presentCopyIds: evidence.presentCopyIds ? evidence.presentCopyIds.split(',') : [] };
  }
  if (evidence.confirmationMode !== 'digest' || evidence.presentCopyCount !== request.presentCopyCount ||
      evidence.presentInventoryFingerprint !== request.presentCopyDigest ||
      evidence.inventorySnapshotFingerprint !== request.inventorySnapshotToken) return null;
  return { presentCopyCount: evidence.presentCopyCount, presentCopyDigest: evidence.presentInventoryFingerprint };
}

function matchesInventory(state, request) {
  if (request.presentCopyIds) return sameIds(request.presentCopyIds, state.presentCopies.map(({ copyId }) => copyId));
  return request.inventorySnapshotToken === state.preview.inventorySnapshotToken &&
    request.presentCopyCount === state.presentCopies.length && request.presentCopyDigest === presentDigest(state.presentCopies);
}

// The event writer holds the shared resolution and Section locks. The assessment
// consumes no observations and cannot establish a baseline.
async function lockEvidenceInventory(transaction, sectionId, readingId) {
  await transaction.$queryRaw`
    SELECT device_id FROM devices WHERE section_id = ${sectionId}::uuid AND type = 'weight_sensor'
      AND retired_at IS NULL FOR UPDATE NOWAIT
  `;
  const [reading] = await transaction.$queryRaw`
    SELECT reading_id FROM weight_readings WHERE reading_id = ${readingId}::uuid
      AND section_id = ${sectionId}::uuid FOR UPDATE NOWAIT
  `;
  if (!reading) return false;
  await lockSectionInventory(transaction, sectionId);
  return true;
}

export async function verifyRestoredInventory(transaction, event, request) {
  const { sectionId, weightEventId, detectedAt } = event;
  if (!await lockEvidenceInventory(transaction, sectionId, request.readingId)) return false;
  const state = await snapshot(transaction, sectionId, await dbNow(transaction), { restorationEventId: weightEventId });
  const { preview, current } = state;
  return preview.eligible && current.readingId === request.readingId &&
    current.measuredAt > detectedAt && current.receivedAt > detectedAt &&
    matchesInventory(state, request);
}

// The cancellation writer already holds the resolution and Section locks.
export async function verifyCancellationInventory(transaction, { sectionId, copyId, boundary }, request) {
  if (!await lockEvidenceInventory(transaction, sectionId, request.readingId)) return null;
  const state = await snapshot(transaction, sectionId, await dbNow(transaction), { cancelledCopyId: copyId });
  const { preview, current } = state;
  if (!preview.eligible || current.readingId !== request.readingId ||
      current.measuredAt <= boundary || current.receivedAt <= boundary ||
      !state.presentCopies.some((copy) => copy.copyId === copyId) || !matchesInventory(state, request)) return null;
  return current;
}

export async function previewReconciliation(sectionId, { limit = reconciliationLimit, cursor } = {}) {
  const { prisma } = await import('../config/database.js');
  try {
    return await prisma.$transaction(async (transaction) => {
      await transaction.$queryRaw`SET TRANSACTION READ ONLY`;
      const state = await snapshot(transaction, sectionId, await dbNow(transaction), { history: true });
      if (state.outcome) return state;
      const { preview, inventory } = state;
      let start = 0;
      if (cursor) {
        const [token, last] = cursor.split('.');
        const index = inventory.findIndex(({ copyId }) => copyId === last);
        if (token !== preview.inventorySnapshotToken || index < 0) return bad('changed');
        start = index + 1;
      }
      const items = inventory.slice(start, start + limit);
      preview.inventoryPage = { items, nextCursor: start + items.length < inventory.length
        ? `${preview.inventorySnapshotToken}.${items.at(-1).copyId}` : null };
      return { preview };
    }, { isolationLevel: 'RepeatableRead', maxWait: 2000, timeout: 5000 });
  } catch (error) {
    if (isBusy(error)) return bad('busy');
    throw error;
  }
}

function readingAudit(row, processingStatus) {
  const { readingId, sectionId, deviceId, sensorId } = row;
  return { readingId, sectionId, deviceId, sensorId, processingStatus };
}

async function writeReading(transaction, proof, row, status, reason) {
  if (row.processingStatus !== status) {
    await transaction.weightReading.update({ where: { readingId: row.readingId }, data: { processingStatus: status } });
  }
  await recordAdminAudit(transaction, proof, readingPolicy, { entityId: row.readingId, reason,
    previousData: readingAudit(row, row.processingStatus), newData: readingAudit(row, status) });
}

function sectionAudit(section, reading, request) {
  return { sectionId: section.sectionId, requiresReconciliation: section.requiresReconciliation,
    baselineReadingId: section.baselineReadingId, baselineWeightGrams: section.baselineWeightGrams?.toFixed() ?? null,
    baselineVerifiedAt: section.baselineVerifiedAt, deviceId: reading?.deviceId ?? null,
    sensorId: reading?.sensorId ?? null, presentCopyIds: request?.presentCopyIds?.join(',') ?? null,
    reviewedReadingIds: request?.reviewedReadingIds.join(',') ?? null,
    physicalInventoryConfirmed: request ? true : null,
    currentWeightGrams: section.currentWeightGrams?.toFixed() ?? null, weightMeasuredAt: section.weightMeasuredAt };
}

async function reviewHistory(transaction, proof, state, request) {
  const { section, preview, historyRows } = state;
  const sectionId = section.sectionId;
  if (preview.blockingReasons.includes('ACTIVE_REGISTRATION')) {
    return bad('blocked', { blockingReasons: ['ACTIVE_REGISTRATION'] });
  }
  // Newer arrivals may extend the offer. Only the exact oldest prefix
  // previously reviewed by the administrator must remain unchanged.
  const rows = historyRows.slice(0, request.reviewedReadingIds.length);
  const ids = rows.map(({ readingId }) => readingId).sort();
  if (!sameIds(ids, request.reviewedReadingIds) ||
      historyToken(section, preview.sensor, rows) !== request.snapshotToken) return bad('changed');
  await transaction.$queryRaw`
    SELECT reading_id FROM weight_readings WHERE reading_id = ANY(${ids}::uuid[])
    ORDER BY reading_id FOR UPDATE NOWAIT
  `;
  for (const row of rows) await writeReading(transaction, proof, row, 'ignored', reconciliationReviewReason);
  const reviewedAt = await dbNow(transaction);
  await recordAdminAudit(transaction, proof, historyPolicy, { entityId: sectionId, reason: historyReviewReason,
    previousData: { sectionId, reviewedAt: null, reviewedReadingIds: null },
    newData: { sectionId, reviewedAt, reviewedReadingIds: ids.join(',') } });
  const remainingPendingReadings = await transaction.weightReading.count({ where: { sectionId, processingStatus: pending } });
  return { receipt: { operation: 'review_history', sectionId, requiresReconciliation: true,
    reviewedReadingIds: ids, reviewedAt, remainingPendingReadings } };
}

export async function confirmReconciliation(context, sectionId, request) {
  const { prisma } = await import('../config/database.js');
  try {
    return await prisma.$transaction(async (transaction) => {
      await transaction.$queryRaw`SELECT set_config('lock_timeout', '2s', true)`;
      const proof = await authorizeAdminTransaction(transaction, context);
      if (!proof) return bad('unauthorized');
      await lockWeightResolution(transaction);
      const locked = await lockAdminSection(transaction, sectionId);
      if (!locked.section) return bad(locked.outcome);
      if (!locked.section.requiresReconciliation) return bad('notOnHold');
      await transaction.$queryRaw`
        SELECT device_id FROM devices WHERE section_id = ${sectionId}::uuid AND type = 'weight_sensor'
          AND retired_at IS NULL FOR UPDATE NOWAIT
      `;
      await lockSectionInventory(transaction, sectionId);
      const now = await dbNow(transaction);
      const history = request.operation === 'review_history';
      const state = await snapshot(transaction, sectionId, now, { history });
      if (history) return reviewHistory(transaction, proof, state, request);
      const { preview, section, current, readings } = state;
      if (!preview.eligible) return bad('blocked', { blockingReasons: preview.blockingReasons });
      if (request.snapshotToken !== preview.snapshotToken) return bad('changed');
      const presentCopyIds = state.presentCopies.map(({ copyId }) => copyId);
      const reviewedReadingIds = readings.map(({ readingId }) => readingId);
      if (request.inventorySnapshotToken && request.inventorySnapshotToken !== preview.inventorySnapshotToken) return bad('changed');
      if (request.readingId !== current.readingId || !matchesInventory(state, request) ||
          !sameIds(request.reviewedReadingIds, reviewedReadingIds)) return bad('selection');
      await transaction.$queryRaw`
        SELECT reading_id FROM weight_readings WHERE reading_id = ANY(${[current.readingId, ...reviewedReadingIds]}::uuid[])
        ORDER BY reading_id FOR UPDATE NOWAIT
      `;
      for (const row of readings) {
        const status = row.processingStatus === 'processed' ? 'processed' : 'ignored';
        await writeReading(transaction, proof, row, status, reconciliationReviewReason);
      }
      await writeReading(transaction, proof, current, 'processed', reconciliationAnchorReason);
      const prior = await transaction.section.findUniqueOrThrow({ where: { sectionId } });
      const next = await transaction.section.update({ where: { sectionId }, data: {
        baselineReadingId: current.readingId, baselineWeightGrams: current.weightGrams, baselineVerifiedAt: now,
        currentWeightGrams: current.weightGrams, weightMeasuredAt: current.measuredAt, requiresReconciliation: false,
      } });
      const previousData = sectionAudit(prior, section.baselineReading);
      const newData = sectionAudit(next, current, request);
      const digest = !request.presentCopyIds;
      if (digest) {
        Object.assign(previousData, { presentCopyCount: null, presentInventoryFingerprint: null });
        Object.assign(newData, { presentCopyCount: request.presentCopyCount, presentInventoryFingerprint: request.presentCopyDigest });
      }
      await recordAdminAudit(transaction, proof, digest ? sectionDigestPolicy : sectionPolicy, {
        entityId: sectionId, reason: reconciliationAnchorReason, previousData, newData,
      });
      if (!request.presentCopyIds) {
        for (let offset = 0; offset < presentCopyIds.length; offset += reconciliationLimit) {
          const batch = { sectionId, readingId: current.readingId, batch: offset / reconciliationLimit };
          await recordAdminAudit(transaction, proof, inventoryAuditPolicy, { entityId: sectionId, reason: inventoryAuditReason,
            previousData: { ...batch, presentCopyIds: null },
            newData: { ...batch, presentCopyIds: presentCopyIds.slice(offset, offset + reconciliationLimit).join(',') } });
        }
      }
      return { receipt: { sectionId, requiresReconciliation: false, baseline: baselineView(next), reviewedReadingIds,
        ...(request.presentCopyIds ? { presentCopyIds } : {
          presentCopyCount: presentCopyIds.length, presentCopyDigest: request.presentCopyDigest,
        }) } };
    }, { isolationLevel: 'ReadCommitted', maxWait: 2000, timeout: 5000 });
  } catch (error) {
    if (isBusy(error)) return bad('busy');
    throw error;
  }
}
