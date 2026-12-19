import { createHash } from 'node:crypto';
import { Prisma } from '../generated/prisma/client.ts';
import { isInventoryId } from './inventory.service.js';
import { publishBorrowingConfirmed } from './event-stream.service.js';
import { consistentEventReading, hasUnanchoredProcessedReading, validUnresolvedCandidates } from './weight-resolution.service.js';
import {
  activeRegistrationStates, baselineBlockReason, baselineEvidenceBlockReason, isWeightNoiseTolerance,
} from './weight-detection.service.js';
import {
  isResolutionLockBusy, lockResolutionSection, lockSectionInventory, lockSectionWeightSensor, lockWeightResolution,
} from './resolution-locks.js';

const cursorScope = 'pending-borrowings-v1';
const historyCursorScope = 'borrowing-history-v1';
const publicBook = Prisma.sql`jsonb_build_object(
  'bookId', book.book_id, 'title', book.title, 'author', book.author, 'isbn', book.isbn
) AS book`;
const borrowingProjection = Prisma.sql`
  loan.borrowing_id AS "borrowingId", loan.copy_id AS "copyId",
  loan.removal_event_id AS "weightEventId", ${publicBook}, loan.borrower_name AS "borrowerName",
  loan.removed_at AS "removedAt", loan.confirmed_at AS "confirmedAt",
  loan.returned_at AS "returnedAt", loan.lifecycle_status::text AS "lifecycleStatus"
`;
const borrowingWithBook = Prisma.sql`
  FROM borrowings AS loan
  JOIN book_copies AS copy ON copy.copy_id = loan.copy_id
  JOIN books AS book ON book.book_id = copy.book_id
`;
const confirmationFields = {
  borrowingId: true, copyId: true, removedAt: true, borrowerName: true,
  confirmedAt: true, returnedAt: true, lifecycleStatus: true,
};

function serializeBorrowing(row) {
  return {
    borrowingId: row.borrowingId, copyId: row.copyId, weightEventId: row.weightEventId, book: row.book,
    borrowerName: row.borrowerName, removedAt: row.removedAt, confirmedAt: row.confirmedAt,
    returnedAt: row.returnedAt, lifecycleStatus: row.lifecycleStatus,
  };
}

export async function findBorrowing(borrowingId) {
  const { prisma } = await import('../config/database.js');
  const [row] = await prisma.$queryRaw`
    SELECT ${borrowingProjection} ${borrowingWithBook}
    WHERE loan.borrowing_id = ${borrowingId}::uuid
  `;
  return row ? serializeBorrowing(row) : null;
}

async function confirmationEvidenceIsUnsafe(transaction, sectionId, sensor) {
  const section = await transaction.section.findUniqueOrThrow({
    where: { sectionId }, include: { baselineReading: true },
  });
  if (section.requiresReconciliation || !sensor?.sensorId?.trim() ||
      baselineBlockReason(section, section.baselineReading, sensor) ||
      await baselineEvidenceBlockReason(transaction, section, section.baselineReading)) return true;

  const activeRegistration = await transaction.registrationSession.findFirst({
    where: { sectionId, state: { in: activeRegistrationStates } }, select: { registrationId: true },
  });
  if (activeRegistration) return true;
  const unresolvedEvent = await transaction.weightEvent.findFirst({
    where: { sectionId, resolutionStatus: { notIn: ['resolved', 'dismissed'] } }, select: { weightEventId: true },
  });
  if (unresolvedEvent) return true;
  const pendingReading = await transaction.weightReading.findFirst({
    where: {
      sectionId, readingId: { not: section.baselineReadingId },
      processingStatus: { in: ['queued', 'review_required'] },
    },
    select: { readingId: true },
  });
  if (pendingReading) return true;
  const noise = process.env.SMART_BOOKSHELF_WEIGHT_NOISE_GRAMS ?? '5';
  return !isWeightNoiseTolerance(noise) || await hasUnanchoredProcessedReading(transaction, sectionId, noise);
}

export async function confirmBorrowing(borrowingId, borrowerName) {
  const { prisma } = await import('../config/database.js');
  let committed;
  try {
    committed = await prisma.$transaction(async (transaction) => {
      await lockWeightResolution(transaction);
      const target = await transaction.borrowing.findUnique({
        where: { borrowingId }, select: { removalEvent: { select: { sectionId: true } } },
      });
      if (!target) return { error: 'BORROWING_NOT_FOUND' };
      const { sectionId } = target.removalEvent;
      if (!await lockResolutionSection(transaction, sectionId)) return { error: 'BORROWING_INCONSISTENT' };
      const sensor = await lockSectionWeightSensor(transaction, sectionId);
      await lockSectionInventory(transaction, sectionId);
      const borrowing = await transaction.borrowing.findUnique({
        where: { borrowingId },
        include: {
          copy: { select: { sectionId: true, status: true, archivedAt: true } },
          removalEvent: { include: { reading: true, copies: { select: { copyId: true } } } },
        },
      });
      if (!borrowing) return { error: 'BORROWING_NOT_FOUND' };
      const { copyId, copy, removalEvent, lifecycleStatus } = borrowing;
      if (!['awaiting_borrower_name', 'borrowed'].includes(lifecycleStatus)) {
        return { error: 'BORROWING_NOT_CONFIRMABLE' };
      }
      if (copy.sectionId !== sectionId || removalEvent.sectionId !== sectionId || copy.archivedAt ||
          copy.status !== lifecycleStatus || borrowing.returnedAt || borrowing.returnEventId || borrowing.cancelledAt ||
          removalEvent.direction !== 'removal' || removalEvent.resolutionStatus !== 'resolved' ||
          !removalEvent.resolvedAt || !removalEvent.copies.some((entry) => entry.copyId === copyId) ||
          !consistentEventReading(removalEvent, removalEvent.reading) ||
          borrowing.removedAt.getTime() !== removalEvent.reading.measuredAt.getTime()) {
        return { error: 'BORROWING_INCONSISTENT' };
      }
      if (lifecycleStatus === 'borrowed') {
        if (borrowing.borrowerName !== borrowerName) return { error: 'BORROWER_NAME_CONFLICT' };
        return { borrowing: await transaction.borrowing.findUniqueOrThrow({ where: { borrowingId }, select: confirmationFields }) };
      }
      if (borrowing.borrowerName !== null || borrowing.confirmedAt !== null) return { error: 'BORROWING_INCONSISTENT' };

      // Ingestion shares the section lock. Resolve known potentially earlier evidence before setting a server timestamp.
      if (await confirmationEvidenceIsUnsafe(transaction, sectionId, sensor)) return { error: 'CONFIRMATION_DEFERRED' };
      const confirmedAt = new Date();
      if (confirmedAt < removalEvent.resolvedAt) return { error: 'CONFIRMATION_DEFERRED' };
      const loanUpdate = await transaction.borrowing.updateMany({
        where: {
          borrowingId, copyId, removalEventId: borrowing.removalEventId, lifecycleStatus,
          borrowerName: null, confirmedAt: null, returnedAt: null, returnEventId: null, cancelledAt: null,
        },
        data: { borrowerName, confirmedAt, lifecycleStatus: 'borrowed' },
      });
      if (loanUpdate.count !== 1) return { error: 'BORROWING_INCONSISTENT' };
      const copyUpdate = await transaction.bookCopy.updateMany({
        where: { copyId, sectionId, status: lifecycleStatus, archivedAt: null },
        data: { status: 'borrowed' },
      });
      if (copyUpdate.count !== 1) throw new Error('Borrowing confirmation could not update the copy.');
      return {
        freshlyConfirmed: true,
        borrowing: await transaction.borrowing.findUniqueOrThrow({ where: { borrowingId }, select: confirmationFields }),
      };
    }, { isolationLevel: 'ReadCommitted' });
  } catch (error) {
    if (isResolutionLockBusy(error)) return { error: 'BORROWING_LOCK_BUSY' };
    throw error;
  }
  const { freshlyConfirmed, ...result } = committed;
  if (freshlyConfirmed) {
    const { borrowingId, copyId } = result.borrowing;
    publishBorrowingConfirmed({ borrowingId, copyId });
  }
  return result;
}

export function parseHistoryTime(value) {
  const parts = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d{1,3}))?Z$/.exec(value);
  if (!parts || parts[1].startsWith('0000-')) return null;
  const canonical = `${parts[1]}.${(parts[2] ?? '').padEnd(3, '0')}Z`;
  const date = new Date(canonical);
  return Number.isFinite(date.getTime()) && date.toISOString() === canonical ? date : null;
}

function historyFilterKey({ copyId, from, to }) {
  return createHash('sha256').update(JSON.stringify([copyId ?? null, from ?? null, to ?? null])).digest('hex');
}

function encodeHistoryCursor({ removedAt, borrowingId }, filters) {
  return Buffer.from(JSON.stringify([
    historyCursorScope, historyFilterKey(filters), removedAt.toISOString(), borrowingId,
  ])).toString('base64url');
}

export function decodeHistoryCursor(cursor, filters) {
  if (!/^[A-Za-z0-9_-]{1,224}$/.test(cursor)) return null;
  try {
    const tuple = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
    if (!Array.isArray(tuple) || tuple.length !== 4) return null;
    const [scope, , timestamp, borrowingId] = tuple;
    if (scope !== historyCursorScope || typeof timestamp !== 'string' || typeof borrowingId !== 'string' ||
        borrowingId !== borrowingId.toLowerCase() || !isInventoryId(borrowingId)) return null;
    const removedAt = parseHistoryTime(timestamp);
    if (!removedAt || (filters.from && removedAt < filters.from) || (filters.to && removedAt >= filters.to)) return null;
    const boundary = { removedAt, borrowingId };
    return cursor === encodeHistoryCursor(boundary, filters) ? boundary : null;
  } catch {
    return null;
  }
}

export async function listBorrowingHistory({ filters, limit, after }) {
  const { prisma } = await import('../config/database.js');
  const { copyId, from, to } = filters;
  const conditions = [];
  if (copyId) conditions.push(Prisma.sql`loan.copy_id = ${copyId}::uuid`);
  if (from) conditions.push(Prisma.sql`loan.removed_at >= ${from}::timestamptz`);
  if (to) conditions.push(Prisma.sql`loan.removed_at < ${to}::timestamptz`);
  if (after) conditions.push(Prisma.sql`(loan.removed_at < ${after.removedAt}::timestamptz
    OR (loan.removed_at = ${after.removedAt}::timestamptz AND loan.borrowing_id > ${after.borrowingId}::uuid))`);
  const where = conditions.length ? Prisma.sql`WHERE ${Prisma.join(conditions, ' AND ')}` : Prisma.empty;
  const rows = await prisma.$queryRaw`
    SELECT ${borrowingProjection} ${borrowingWithBook}
    ${where}
    ORDER BY loan.removed_at DESC, loan.borrowing_id ASC
    LIMIT ${limit + 1}
  `;
  const page = rows.slice(0, limit);
  return {
    items: page.map(serializeBorrowing),
    nextCursor: rows.length > limit ? encodeHistoryCursor(page.at(-1), filters) : null,
  };
}

function encodePendingCursor({ removedAt, rank, id }) {
  return Buffer.from(JSON.stringify([cursorScope, removedAt.toISOString(), rank, id])).toString('base64url');
}

export function decodePendingCursor(cursor) {
  if (!/^[A-Za-z0-9_-]{1,160}$/.test(cursor)) return null;
  try {
    const tuple = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
    if (!Array.isArray(tuple) || tuple.length !== 4) return null;
    const [scope, timestamp, rank, id] = tuple;
    if (scope !== cursorScope || typeof timestamp !== 'string' || !/^\d{4}-/.test(timestamp) ||
        (rank !== 0 && rank !== 1) ||
        typeof id !== 'string' || id !== id.toLowerCase() || !isInventoryId(id)) return null;
    const removedAt = new Date(timestamp);
    if (!Number.isFinite(removedAt.getTime()) || timestamp.slice(0, 4) === '0000') return null;
    const result = { removedAt, rank, id };
    return cursor === encodePendingCursor(result) ? result : null;
  } catch {
    return null;
  }
}

function serializePending(row) {
  const { id, rank, removedAt, weightEventId } = row;
  if (rank === 0) {
    return {
      type: 'borrowing', borrowingId: id, copyId: row.copyId, weightEventId, book: row.book,
      removedAt, confirmedAt: row.confirmedAt, returnedAt: row.returnedAt, lifecycleStatus: row.lifecycleStatus,
    };
  }
  const candidates = row.resolutionStatus === 'awaiting_candidate_selection' && row.unresolvedWithoutLinks &&
    consistentEventReading(row, {
      processingStatus: row.processingStatus, stable: row.stable, sectionId: row.readingSectionId,
      weightGrams: row.readingWeight, measuredAt: removedAt, receivedAt: row.receivedAt,
    }) && validUnresolvedCandidates(row)
    ? row.candidateCombinations.map((combination) => combination.map(({ copyId, bookId, title }) => ({
      copyId, bookId, title,
    })))
    : [];
  return {
    type: 'weight_event', weightEventId: id, sectionId: row.sectionId, direction: row.direction,
    removedAt, resolutionStatus: row.resolutionStatus, candidateCombinations: candidates,
  };
}

export async function listPendingBorrowings({ limit, after }) {
  const { prisma } = await import('../config/database.js');
  const boundary = after ? Prisma.sql`
    WHERE removed_at < ${after.removedAt}::timestamptz
       OR (removed_at = ${after.removedAt}::timestamptz AND (rank, id) > (${after.rank}::integer, ${after.id}::uuid))
  ` : Prisma.empty;
  // A single statement reads one snapshot and limits the page before loading response fields.
  const rows = await prisma.$queryRaw`
    WITH pending AS (
      SELECT borrowing_id AS id, removed_at, 0 AS rank
      FROM borrowings
      WHERE lifecycle_status = 'awaiting_borrower_name' AND returned_at IS NULL
      UNION ALL
      SELECT event.weight_event_id, reading.measured_at, 1
      FROM weight_events AS event JOIN weight_readings AS reading USING (reading_id)
      WHERE event.direction = 'removal' AND event.resolution_status IN (
        'awaiting_candidate_selection', 'unmatched', 'awaiting_admin_resolution'
      )
    ), page AS MATERIALIZED (
      SELECT id, removed_at, rank FROM pending
      ${boundary}
      ORDER BY removed_at DESC, rank, id
      LIMIT ${limit + 1}
    )
    SELECT page.id, page.rank, page.removed_at AS "removedAt",
      loan.removal_event_id AS "weightEventId", loan.copy_id AS "copyId",
      loan.confirmed_at AS "confirmedAt", loan.returned_at AS "returnedAt",
      loan.lifecycle_status::text AS "lifecycleStatus",
      ${publicBook},
      event.section_id AS "sectionId", event.direction::text AS direction,
      event.resolution_status::text AS "resolutionStatus", event.detected_at AS "detectedAt",
      event.current_weight_g AS "currentWeightGrams", event.previous_weight_g AS "previousWeightGrams",
      event.delta_weight_g AS "deltaWeightGrams",
      CASE WHEN event.resolution_status = 'awaiting_candidate_selection'
        THEN event.candidate_combinations END AS "candidateCombinations",
      reading.stable, reading.section_id AS "readingSectionId", reading.weight_g AS "readingWeight",
      reading.received_at AS "receivedAt", reading.processing_status::text AS "processingStatus",
      (event.resolved_at IS NULL
        AND NOT EXISTS (SELECT 1 FROM weight_event_copies WHERE weight_event_id = event.weight_event_id)
        AND NOT EXISTS (SELECT 1 FROM borrowings WHERE removal_event_id = event.weight_event_id)
        AND NOT EXISTS (SELECT 1 FROM borrowings WHERE return_event_id = event.weight_event_id)
      ) AS "unresolvedWithoutLinks"
    FROM page
    LEFT JOIN borrowings AS loan ON page.rank = 0 AND loan.borrowing_id = page.id
    LEFT JOIN book_copies AS copy ON copy.copy_id = loan.copy_id
    LEFT JOIN books AS book ON book.book_id = copy.book_id
    LEFT JOIN weight_events AS event ON page.rank = 1 AND event.weight_event_id = page.id
    LEFT JOIN weight_readings AS reading ON reading.reading_id = event.reading_id
    ORDER BY page.removed_at DESC, page.rank, page.id
  `;
  const page = rows.slice(0, limit);
  return { items: page.map(serializePending), nextCursor: rows.length > limit ? encodePendingCursor(page.at(-1)) : null };
}
