import { adminAuthRequired } from '../middleware/admin-auth.js';
import { sendError } from '../middleware/error-handler.js';
import { saveBookcaseMetadata } from '../services/admin-bookcase.service.js';
import { isInventoryId } from '../services/inventory.service.js';
import { validatedMetadata } from './metadata-validation.js';

const limits = new Map([['name', 120], ['location', 240]]);

async function writeMetadata(request, response, isUpdate) {
  const { bookcaseId } = request.params;
  const data = validatedMetadata(request, limits, isUpdate ? [] : ['name'], 'location');
  if (!data || (isUpdate && !isInventoryId(bookcaseId))) {
    return sendError(response, 400, 'VALIDATION_ERROR', 'Invalid bookcase metadata request.');
  }
  const result = await saveBookcaseMetadata(response.locals.adminAuth, data, bookcaseId?.toLowerCase());
  if (result.outcome === 'unauthorized') return adminAuthRequired(response);
  if (result.outcome === 'missing') return sendError(response, 404, 'BOOKCASE_NOT_FOUND', 'Bookcase not found.');
  if (result.outcome === 'busy') return sendError(response, 503, 'SERVICE_UNAVAILABLE', 'The bookcase service is temporarily unavailable.');
  return response.status(isUpdate ? 200 : 201).json(result.bookcase);
}

export const postBookcaseMetadata = (request, response) => writeMetadata(request, response, false);
export const patchBookcaseMetadata = (request, response) => writeMetadata(request, response, true);
