import { Prisma } from '../generated/prisma/client.ts';
import { isInventoryId } from './inventory.service.js';
import { consistentEventReading, validUnresolvedCandidates } from './weight-resolution.service.js';

const cursorScope = 'pending-borrowings-v1';
const publicBook = Prisma.sql`jsonb_build_object(
  'bookId', book.book_id, 'title', book.title, 'author', book.author, 'isbn', book.isbn
) AS book`;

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
    SELECT loan.borrowing_id AS "borrowingId", loan.copy_id AS "copyId",
      loan.removal_event_id AS "weightEventId", ${publicBook}, loan.borrower_name AS "borrowerName",
      loan.removed_at AS "removedAt", loan.confirmed_at AS "confirmedAt",
      loan.returned_at AS "returnedAt", loan.lifecycle_status::text AS "lifecycleStatus"
    FROM borrowings AS loan
    JOIN book_copies AS copy ON copy.copy_id = loan.copy_id
    JOIN books AS book ON book.book_id = copy.book_id
    WHERE loan.borrowing_id = ${borrowingId}::uuid
  `;
  return row ? serializeBorrowing(row) : null;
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
