import { adminAuthRequired } from '../middleware/admin-auth.js';
import { sendError } from '../middleware/error-handler.js';
import { saveBookMetadata } from '../services/admin-book.service.js';
import { isInventoryId } from '../services/inventory.service.js';
import { validatedMetadata } from './metadata-validation.js';

export const bookMetadataLimits = new Map([['title', 300], ['author', 200], ['isbn', 32]]);

async function writeMetadata(request, response, isUpdate) {
  const { bookId } = request.params;
  const data = validatedMetadata(request, bookMetadataLimits, isUpdate ? [] : ['title', 'author'], 'isbn');
  if (!data || (isUpdate && !isInventoryId(bookId))) {
    return sendError(response, 400, 'VALIDATION_ERROR', 'Invalid book metadata request.');
  }
  const result = await saveBookMetadata(response.locals.adminAuth, data, bookId?.toLowerCase());
  if (result.outcome === 'unauthorized') return adminAuthRequired(response);
  if (result.outcome === 'missing') return sendError(response, 404, 'BOOK_NOT_FOUND', 'Book not found.');
  if (result.outcome === 'busy') return sendError(response, 503, 'SERVICE_UNAVAILABLE', 'The book service is temporarily unavailable.');
  return response.status(isUpdate ? 200 : 201).json(result.book);
}

export const postBookMetadata = (request, response) => writeMetadata(request, response, false);
export const patchBookMetadata = (request, response) => writeMetadata(request, response, true);
