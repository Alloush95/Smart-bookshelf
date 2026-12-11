import { adminAuthRequired } from '../middleware/admin-auth.js';
import { sendError } from '../middleware/error-handler.js';
import { saveBookMetadata } from '../services/admin-book.service.js';
import { isInventoryId } from '../services/inventory.service.js';

const limits = new Map([['title', 300], ['author', 200], ['isbn', 32]]);
const unsafeText = /[\p{Cc}\p{Bidi_Control}\u2028\u2029]/u;

function validatedMetadata(request, isUpdate) {
  const { body, query } = request;
  if (Object.keys(query).length || !request.is('application/json') ||
      !body || Object.getPrototypeOf(body) !== Object.prototype) return null;

  const entries = Object.entries(body);
  if (!entries.length || (!isUpdate && (!Object.hasOwn(body, 'title') || !Object.hasOwn(body, 'author')))) return null;
  const data = {};
  for (const [field, value] of entries) {
    if (!limits.has(field)) return null;
    if (field === 'isbn' && value === null) {
      data.isbn = null;
      continue;
    }
    if (typeof value !== 'string' || !value.isWellFormed() || unsafeText.test(value)) return null;
    const text = value.trim();
    if (!text || [...text].length > limits.get(field)) return null;
    data[field] = text;
  }
  return data;
}

async function writeMetadata(request, response, isUpdate) {
  const { bookId } = request.params;
  const data = validatedMetadata(request, isUpdate);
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
