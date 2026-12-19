import { sendError } from '../middleware/error-handler.js';
import {
  confirmBorrowing, decodeHistoryCursor, decodePendingCursor, findBorrowing,
  listBorrowingHistory, listPendingBorrowings, parseHistoryTime,
} from '../services/borrowing.service.js';
import { isInventoryId } from '../services/inventory.service.js';
import { matchingLimits } from '../services/weight-matching.service.js';
import { selectAmbiguousRemoval } from '../services/weight-resolution.service.js';
import { queryIssue } from './query-validation.js';

const parameters = new Set(['limit', 'cursor']);
const detailParameters = new Set();
const historyParameters = new Set([...parameters, 'copyId', 'from', 'to']);
const confirmationErrors = {
  BORROWING_NOT_FOUND: [404, 'Borrowing not found.'],
  BORROWING_NOT_CONFIRMABLE: [409, 'This borrowing can no longer be confirmed.'],
  BORROWING_INCONSISTENT: [409, 'The borrowing or its copy has inconsistent state.'],
  BORROWER_NAME_CONFLICT: [409, 'This borrowing already has a different name.'],
  CONFIRMATION_DEFERRED: [409, 'Resolve pending or unsafe section evidence before confirming.'],
  BORROWING_LOCK_BUSY: [503, 'Borrowing confirmation is temporarily busy. Retry the request.'],
};
const selectionErrors = {
  WEIGHT_EVENT_NOT_FOUND: [404, 'Weight event not found.'],
  WEIGHT_EVENT_NOT_SELECTABLE: [409, 'This weight event is not eligible for public selection.'],
  WEIGHT_EVENT_INCONSISTENT: [409, 'The stored weight event evidence is inconsistent.'],
  SELECTION_NOT_OFFERED: [409, 'The selected set does not match an offered combination.'],
  SELECTION_CONFLICT: [409, 'A different combination has already been selected.'],
  SELECTION_UNSAFE: [409, 'Section evidence does not currently permit selection.'],
  CANDIDATE_EVIDENCE_CHANGED: [409, 'The persisted candidate evidence no longer matches current inventory.'],
  SELECTION_LOCK_BUSY: [503, 'Copy selection is temporarily busy. Retry the request.'],
};

function selectionIssue(request, copyIds) {
  if (!isInventoryId(request.params.weightEventId)) return ['weightEventId', 'must be a UUID'];
  const queryError = queryIssue(request.query, detailParameters);
  if (queryError) return queryError;
  const body = request.body;
  if (!request.is('application/json') || !body || typeof body !== 'object' || Array.isArray(body) ||
      Object.keys(body).some((field) => field !== 'copyIds')) {
    return ['body', 'must be an application/json object containing only copyIds'];
  }
  if (!copyIds || copyIds.length === 0 || copyIds.length > matchingLimits.candidates ||
      !copyIds.every((id) => typeof id === 'string' && isInventoryId(id)) ||
      new Set(copyIds.map((id) => id.toLowerCase())).size !== copyIds.length) {
    return ['copyIds', `must contain between 1 and ${matchingLimits.candidates} distinct UUIDs`];
  }
  return null;
}

export async function postWeightEventSelection(request, response) {
  response.set('Cache-Control', 'no-store');
  const copyIds = Array.isArray(request.body?.copyIds) ? request.body.copyIds : null;
  const issue = selectionIssue(request, copyIds);
  if (issue) {
    const [field, reason] = issue;
    return sendError(response, 400, 'VALIDATION_ERROR', 'Invalid copy selection.', [{ field, issue: reason }]);
  }
  const result = await selectAmbiguousRemoval({
    weightEventId: request.params.weightEventId.toLowerCase(), copyIds: copyIds.map((id) => id.toLowerCase()).sort(),
  });
  if (result.error) {
    const [status, message] = selectionErrors[result.error];
    return sendError(response, status, result.error, message);
  }
  return response.status(result.created ? 201 : 200).json(result.selection);
}

function confirmationIssue(request) {
  if (!isInventoryId(request.params.borrowingId)) return ['borrowingId', 'must be a UUID'];
  const queryError = queryIssue(request.query, detailParameters);
  if (queryError) return queryError;
  const body = request.body;
  if (!request.is('application/json') || !body || typeof body !== 'object' || Array.isArray(body)) {
    return ['body', 'must be an application/json object'];
  }
  if (Object.keys(body).some((field) => field !== 'borrowerName')) {
    return ['body', 'may only contain borrowerName'];
  }
  if (typeof body.borrowerName !== 'string' || /[\p{Cc}\p{Cs}\p{Bidi_Control}\u2028\u2029]/u.test(body.borrowerName)) {
    return ['borrowerName', 'must be a string without control characters'];
  }
  const name = body.borrowerName.trim();
  if (!name || [...name].length > 120 || !/[^\p{Cf}\s]/u.test(name)) {
    return ['borrowerName', 'must contain a nonblank name of at most 120 characters'];
  }
  return null;
}

export async function postBorrowingConfirmation(request, response) {
  response.set('Cache-Control', 'no-store');
  const issue = confirmationIssue(request);
  if (issue) {
    const [field, reason] = issue;
    return sendError(response, 400, 'VALIDATION_ERROR', 'Invalid borrowing confirmation.', [{ field, issue: reason }]);
  }
  const result = await confirmBorrowing(request.params.borrowingId, request.body.borrowerName.trim());
  if (result.error) {
    const [status, message] = confirmationErrors[result.error];
    return sendError(response, status, result.error, message);
  }
  return response.status(200).json(result.borrowing);
}

function invalidHistoryQuery(response, [field, issue]) {
  return sendError(response, 400, 'VALIDATION_ERROR', 'Invalid borrowing history query.', [{ field, issue }]);
}

export async function getBorrowingHistory(request, response) {
  response.set('Cache-Control', 'no-store');
  const query = request.query;
  const issue = queryIssue(query, historyParameters);
  if (issue) return invalidHistoryQuery(response, issue);
  if (query.copyId !== undefined && !isInventoryId(query.copyId)) {
    return invalidHistoryQuery(response, ['copyId', 'must be a UUID']);
  }
  const filters = { copyId: query.copyId?.toLowerCase() };
  for (const field of ['from', 'to']) {
    if (query[field] === undefined) continue;
    filters[field] = parseHistoryTime(query[field]);
    if (!filters[field]) return invalidHistoryQuery(response, [field, 'must be a valid UTC timestamp']);
  }
  if (filters.from && filters.to && filters.from >= filters.to) {
    return invalidHistoryQuery(response, ['to', 'must be later than from']);
  }
  const after = query.cursor === undefined ? undefined : decodeHistoryCursor(query.cursor, filters);
  if (after === null) return invalidHistoryQuery(response, ['cursor', 'must be a valid history cursor for these filters']);
  return response.status(200).json(await listBorrowingHistory({ filters, limit: Number(query.limit ?? 20), after }));
}

export async function getBorrowing(request, response) {
  const { borrowingId } = request.params;
  response.set('Cache-Control', 'no-store');
  const issue = !isInventoryId(borrowingId)
    ? ['borrowingId', 'must be a UUID']
    : queryIssue(request.query, detailParameters);
  if (issue) {
    const [field, reason] = issue;
    return sendError(response, 400, 'VALIDATION_ERROR', 'Invalid borrowing parameter.', [{ field, issue: reason }]);
  }
  const borrowing = await findBorrowing(borrowingId);
  if (!borrowing) return sendError(response, 404, 'BORROWING_NOT_FOUND', 'Borrowing not found.');
  return response.status(200).json(borrowing);
}

export async function getPendingBorrowings(request, response) {
  const query = request.query;
  const queryError = queryIssue(query, parameters);
  const after = queryError || query.cursor === undefined ? undefined : decodePendingCursor(query.cursor);
  const issue = queryError ?? (after === null ? ['cursor', 'must be a valid pending borrowing cursor'] : null);
  if (issue) {
    const [field, reason] = issue;
    return sendError(response, 400, 'VALIDATION_ERROR', 'Invalid pending borrowings query.', [{ field, issue: reason }]);
  }
  const page = await listPendingBorrowings({ limit: Number(query.limit ?? 20), after });
  return response.set('Cache-Control', 'no-store').status(200).json(page);
}
