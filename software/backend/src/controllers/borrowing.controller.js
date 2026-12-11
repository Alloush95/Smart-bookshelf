import { sendError } from '../middleware/error-handler.js';
import { decodePendingCursor, findBorrowing, listPendingBorrowings } from '../services/borrowing.service.js';
import { isInventoryId } from '../services/inventory.service.js';
import { queryIssue } from './query-validation.js';

const parameters = new Set(['limit', 'cursor']);
const detailParameters = new Set();

export async function getBorrowing(request, response, next) {
  const { borrowingId } = request.params;
  // Keep the static history path available for its future handler.
  if (borrowingId.toLowerCase() === 'history') return next('route');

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
