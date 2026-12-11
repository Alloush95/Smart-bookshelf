import { sendError } from '../middleware/error-handler.js';
import { decodePendingCursor, listPendingBorrowings } from '../services/borrowing.service.js';
import { queryIssue } from './query-validation.js';

const parameters = new Set(['limit', 'cursor']);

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
