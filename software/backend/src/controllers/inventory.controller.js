import { sendError } from '../middleware/error-handler.js';
import {
  bookCopiesCursorScope, decodeCursor, findBook, isBookId, listBookCopies, listBooks,
} from '../services/inventory.service.js';

const catalogParameters = new Set(['q', 'limit', 'cursor']);
const copyParameters = new Set(['limit', 'cursor']);

function invalidParameter(response, field, issue, message = 'Invalid inventory parameter.') {
  return sendError(response, 400, 'VALIDATION_ERROR', message, [{ field, issue }]);
}

function queryIssue(query, parameters) {
  for (const [field, value] of Object.entries(query)) {
    if (!parameters.has(field)) {
      return [field, 'is not a supported query parameter'];
    }
    if (typeof value !== 'string') {
      return [field, 'must be supplied as a single string'];
    }
  }

  if (query.limit !== undefined && (!/^[1-9]\d{0,2}$/.test(query.limit) || Number(query.limit) > 100)) {
    return ['limit', 'must be an integer from 1 to 100'];
  }
  return null;
}

function sendBookResult(response, book) {
  if (book === null) return sendError(response, 404, 'BOOK_NOT_FOUND', 'Book not found.');
  return response.status(200).json(book);
}

export async function getBooks(request, response) {
  const query = request.query;
  const issue = queryIssue(query, catalogParameters);
  if (issue) return invalidParameter(response, ...issue, 'Invalid catalog query.');

  const search = query.q?.trim() ?? '';
  if (search.includes('\0')) {
    return invalidParameter(response, 'q', 'must not contain a null character', 'Invalid catalog query.');
  }
  const afterBookId = query.cursor === undefined ? undefined : decodeCursor(query.cursor, search);
  if (afterBookId === null) {
    return invalidParameter(response, 'cursor', 'must be a valid catalog cursor for this search', 'Invalid catalog query.');
  }

  const result = await listBooks({ search, limit: Number(query.limit ?? 20), afterBookId });
  return response.status(200).json(result);
}

export async function getBook(request, response) {
  const { bookId } = request.params;
  if (!isBookId(bookId)) return invalidParameter(response, 'bookId', 'must be a UUID');
  return sendBookResult(response, await findBook(bookId));
}

export async function getBookCopies(request, response) {
  const bookId = request.params.bookId.toLowerCase();
  if (!isBookId(bookId)) return invalidParameter(response, 'bookId', 'must be a UUID');

  const query = request.query;
  const issue = queryIssue(query, copyParameters);
  if (issue) return invalidParameter(response, ...issue);

  const afterCopyId = query.cursor === undefined ? undefined : decodeCursor(query.cursor, bookCopiesCursorScope(bookId));
  if (afterCopyId === null) {
    return invalidParameter(response, 'cursor', 'must be a valid copy cursor for this book');
  }
  return sendBookResult(response, await listBookCopies({ bookId, limit: Number(query.limit ?? 20), afterCopyId }));
}
