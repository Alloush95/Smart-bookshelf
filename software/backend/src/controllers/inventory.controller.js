import { sendError } from '../middleware/error-handler.js';
import { queueLocate } from '../services/device-command.service.js';
import {
  bookcasesCursorScope, bookCopiesCursorScope, copiesCursorScope, decodeCursor, findBook,
  findBookcase, findCopy, findCopyLocation, findSection, isInventoryId, listBookcases, listBookCopies,
  listBooks, listCopies, listSectionCopies, sectionCopiesCursorScope,
} from '../services/inventory.service.js';

const catalogParameters = new Set(['q', 'limit', 'cursor']);
const paginationParameters = new Set(['limit', 'cursor']);
const copyListParameters = new Set([...paginationParameters, 'bookId', 'sectionId', 'status']);
const copyStatuses = new Set(['available', 'borrowed', 'awaiting_borrower_name', 'archived']);
const sectionDetailParameters = new Set();
const locateErrors = {
  COPY_NOT_FOUND: [404, 'Copy not found.'],
  COPY_UNAVAILABLE: [409, 'This copy is not available to locate.'],
  LED_NOT_ASSIGNED: [409, 'The assigned section has no active LED.'],
  LED_UNAVAILABLE: [409, 'The assigned LED is not online.'],
  LED_COMMAND_IN_PROGRESS: [409, 'The assigned LED already has an outstanding command.'],
};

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
  if (!isInventoryId(bookId)) return invalidParameter(response, 'bookId', 'must be a UUID');
  return sendBookResult(response, await findBook(bookId));
}

export async function getBookCopies(request, response) {
  const bookId = request.params.bookId.toLowerCase();
  if (!isInventoryId(bookId)) return invalidParameter(response, 'bookId', 'must be a UUID');

  const query = request.query;
  const issue = queryIssue(query, paginationParameters);
  if (issue) return invalidParameter(response, ...issue);

  const afterCopyId = query.cursor === undefined ? undefined : decodeCursor(query.cursor, bookCopiesCursorScope(bookId));
  if (afterCopyId === null) {
    return invalidParameter(response, 'cursor', 'must be a valid copy cursor for this book');
  }
  return sendBookResult(response, await listBookCopies({ bookId, limit: Number(query.limit ?? 20), afterCopyId }));
}

export async function getCopies(request, response) {
  const query = request.query;
  const issue = queryIssue(query, copyListParameters);
  if (issue) return invalidParameter(response, ...issue);

  for (const field of ['bookId', 'sectionId']) {
    if (query[field] !== undefined && !isInventoryId(query[field])) {
      return invalidParameter(response, field, 'must be a UUID');
    }
  }
  if (query.status !== undefined && !copyStatuses.has(query.status)) {
    return invalidParameter(response, 'status', 'must be a valid book-copy status');
  }

  const filters = {
    bookId: query.bookId?.toLowerCase(),
    sectionId: query.sectionId?.toLowerCase(),
    status: query.status,
  };
  const afterCopyId = query.cursor === undefined ? undefined : decodeCursor(query.cursor, copiesCursorScope(filters));
  if (afterCopyId === null) {
    return invalidParameter(response, 'cursor', 'must be a valid copy-list cursor for these filters');
  }

  const result = await listCopies({ filters, limit: Number(query.limit ?? 20), afterCopyId });
  return response.status(200).json(result);
}

function sendCopyResult(response, copy) {
  if (copy === null) return sendError(response, 404, 'COPY_NOT_FOUND', 'Copy not found.');
  return response.status(200).json(copy);
}

export async function getCopy(request, response) {
  const { copyId } = request.params;
  if (!isInventoryId(copyId)) return invalidParameter(response, 'copyId', 'must be a UUID');

  return sendCopyResult(response, await findCopy(copyId));
}

export async function getCopyLocation(request, response) {
  const { copyId } = request.params;
  if (!isInventoryId(copyId)) return invalidParameter(response, 'copyId', 'must be a UUID');

  return sendCopyResult(response, await findCopyLocation(copyId));
}

export async function postCopyLocate(request, response) {
  const { copyId } = request.params;
  if (!isInventoryId(copyId)) return invalidParameter(response, 'copyId', 'must be a UUID');
  if (request.body !== undefined || Number(request.get('content-length')) > 0 ||
      request.get('transfer-encoding')) {
    return invalidParameter(response, 'body', 'must be omitted');
  }

  const result = await queueLocate(copyId);
  if (result.error) {
    const [status, message] = locateErrors[result.error];
    return sendError(response, status, result.error, message);
  }
  return response.status(202).json({ commandId: result.commandId, status: 'queued' });
}

export async function getBookcases(request, response) {
  const query = request.query;
  const issue = queryIssue(query, paginationParameters);
  if (issue) return invalidParameter(response, ...issue);

  const afterBookcaseId = query.cursor === undefined ? undefined : decodeCursor(query.cursor, bookcasesCursorScope);
  if (afterBookcaseId === null) {
    return invalidParameter(response, 'cursor', 'must be a valid bookcase-list cursor');
  }

  const result = await listBookcases({ limit: Number(query.limit ?? 20), afterBookcaseId });
  return response.status(200).json(result);
}

export async function getBookcase(request, response) {
  const { bookcaseId } = request.params;
  if (!isInventoryId(bookcaseId)) return invalidParameter(response, 'bookcaseId', 'must be a UUID');

  const bookcase = await findBookcase(bookcaseId);
  if (bookcase === null) return sendError(response, 404, 'BOOKCASE_NOT_FOUND', 'Bookcase not found.');
  return response.status(200).json(bookcase);
}

function sendSectionResult(response, section) {
  if (section === null) return sendError(response, 404, 'SECTION_NOT_FOUND', 'Section not found.');
  return response.status(200).json(section);
}

export async function getSection(request, response) {
  const { sectionId } = request.params;
  if (!isInventoryId(sectionId)) return invalidParameter(response, 'sectionId', 'must be a UUID');

  const issue = queryIssue(request.query, sectionDetailParameters);
  if (issue) return invalidParameter(response, ...issue);

  return sendSectionResult(response, await findSection(sectionId));
}

export async function getSectionCopies(request, response) {
  const sectionId = request.params.sectionId.toLowerCase();
  if (!isInventoryId(sectionId)) return invalidParameter(response, 'sectionId', 'must be a UUID');

  const query = request.query;
  const issue = queryIssue(query, paginationParameters);
  if (issue) return invalidParameter(response, ...issue);

  const afterCopyId = query.cursor === undefined ? undefined : decodeCursor(query.cursor, sectionCopiesCursorScope(sectionId));
  if (afterCopyId === null) {
    return invalidParameter(response, 'cursor', 'must be a valid copy cursor for this section');
  }

  return sendSectionResult(response, await listSectionCopies({ sectionId, limit: Number(query.limit ?? 20), afterCopyId }));
}
