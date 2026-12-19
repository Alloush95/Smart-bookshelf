import { adminAuthRequired } from '../middleware/admin-auth.js';
import { sendError } from '../middleware/error-handler.js';
import { deleteBookcase, deleteShelf } from '../services/admin-hierarchy-deletion.js';
import { isInventoryId } from '../services/inventory.service.js';

const errors = {
  bookcaseMissing: [404, 'BOOKCASE_NOT_FOUND', 'Bookcase not found.'],
  shelfMissing: [404, 'SHELF_NOT_FOUND', 'Shelf not found.'],
  bookcaseNotEmpty: [409, 'BOOKCASE_NOT_EMPTY', 'The bookcase still contains shelves.'],
  shelfNotEmpty: [409, 'SHELF_NOT_EMPTY', 'The shelf has dependent records.'],
  notPristine: [409, 'SHELF_NOT_PRISTINE', 'The shelf has recorded evidence of commissioning or use.'],
  invalidStructure: [409, 'SHELF_STRUCTURE_INVALID', 'The shelf does not have the required section structure.'],
  busy: [503, 'SERVICE_UNAVAILABLE', 'Hierarchy deletion is temporarily unavailable.'],
};

async function remove(request, response, id, operation) {
  if (!isInventoryId(id) || Object.keys(request.query).length || request.body !== undefined ||
      Number(request.get('Content-Length')) > 0 || request.get('Transfer-Encoding')) {
    return sendError(response, 400, 'VALIDATION_ERROR', 'Supply a valid UUID without a query or request body.');
  }
  const outcome = await operation(response.locals.adminAuth, id.toLowerCase());
  if (outcome === 'unauthorized') return adminAuthRequired(response);
  if (outcome === 'deleted') return response.status(204).end();
  return sendError(response, ...errors[outcome]);
}

export const removeBookcase = (request, response) => remove(request, response, request.params.bookcaseId, deleteBookcase);
export const removeShelf = (request, response) => remove(request, response, request.params.shelfId, deleteShelf);
