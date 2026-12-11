import { adminAuthRequired } from '../middleware/admin-auth.js';
import { sendError } from '../middleware/error-handler.js';
import { createShelf, renumberShelf } from '../services/admin-shelf.service.js';
import { isInventoryId } from '../services/inventory.service.js';

const errors = {
  parentMissing: [404, 'BOOKCASE_NOT_FOUND', 'Bookcase not found.'],
  missing: [404, 'SHELF_NOT_FOUND', 'Shelf not found.'],
  duplicate: [409, 'SHELF_NUMBER_CONFLICT', 'That shelf number is already used in this bookcase.'],
  invalidStructure: [409, 'SHELF_STRUCTURE_INVALID', 'The shelf does not have the required section structure.'],
  busy: [503, 'SERVICE_UNAVAILABLE', 'The shelf service is temporarily unavailable.'],
};

async function writeShelf(request, response, id, operation, status) {
  const { body, query } = request;
  const shelfNumber = body?.shelfNumber;
  if (!isInventoryId(id) || Object.keys(query).length || !request.is('application/json') ||
      !body || Object.getPrototypeOf(body) !== Object.prototype ||
      Object.keys(body).length !== 1 || !Object.hasOwn(body, 'shelfNumber') ||
      !Number.isInteger(shelfNumber) || shelfNumber < 1 || shelfNumber > 2_147_483_647) {
    return sendError(response, 400, 'VALIDATION_ERROR', 'Invalid shelf request.');
  }
  const result = await operation(response.locals.adminAuth, id.toLowerCase(), shelfNumber);
  if (result.outcome === 'unauthorized') return adminAuthRequired(response);
  if (result.outcome) return sendError(response, ...errors[result.outcome]);
  return response.status(status).json(result.shelf);
}

export const postShelf = (request, response) => writeShelf(request, response, request.params.bookcaseId, createShelf, 201);
export const patchShelf = (request, response) => writeShelf(request, response, request.params.shelfId, renumberShelf, 200);
