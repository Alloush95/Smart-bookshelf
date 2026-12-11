import express from 'express';
import { postBookMetadata, patchBookMetadata } from '../controllers/admin-book.controller.js';
import { postBookcaseMetadata, patchBookcaseMetadata } from '../controllers/admin-bookcase.controller.js';
import { postShelf, patchShelf } from '../controllers/admin-shelf.controller.js';
import { removeBookcase, removeShelf } from '../controllers/admin-hierarchy-deletion.controller.js';
import { patchSectionHold } from '../controllers/admin-section.controller.js';
import { authenticateAdmin } from '../middleware/admin-auth.js';
import { sendError } from '../middleware/error-handler.js';

const router = express.Router();
const utf8 = new TextDecoder('utf-8', { fatal: true });
const jsonOptions = {
  limit: '8kb',
  inflate: false,
  verify(_request, _response, bytes, encoding) {
    if (encoding !== 'utf-8') throw new Error('Expected UTF-8.');
    utf8.decode(bytes);
  },
};

function parseMetadata(resource, reviver) {
  const parse = express.json({ ...jsonOptions, reviver });
  return (request, response, next) => parse(request, response, (error) => {
    if (error?.status === 415 || error?.type === 'entity.verify.failed') {
      return sendError(response, 400, 'VALIDATION_ERROR', `${resource} metadata requires uncompressed UTF-8 JSON.`);
    }
    return next(error);
  });
}

const parseBook = parseMetadata('Book');
const parseBookcase = parseMetadata('Bookcase');
const parseSection = parseMetadata('Section');
const parseShelf = parseMetadata('Shelf', (key, value, context) =>
  // Validate the literal before a fraction can round to an integer.
  key === 'shelfNumber' && typeof value === 'number' && !/^[1-9]\d{0,9}$/.test(context?.source) ? NaN : value);
router.post('/books', authenticateAdmin, parseBook, postBookMetadata);
router.patch('/books/:bookId', authenticateAdmin, parseBook, patchBookMetadata);
router.post('/bookcases', authenticateAdmin, parseBookcase, postBookcaseMetadata);
router.patch('/bookcases/:bookcaseId', authenticateAdmin, parseBookcase, patchBookcaseMetadata);
router.post('/bookcases/:bookcaseId/shelves', authenticateAdmin, parseShelf, postShelf);
router.patch('/shelves/:shelfId', authenticateAdmin, parseShelf, patchShelf);
router.patch('/sections/:sectionId', authenticateAdmin, parseSection, patchSectionHold);
router.delete('/bookcases/:bookcaseId', authenticateAdmin, removeBookcase);
router.delete('/shelves/:shelfId', authenticateAdmin, removeShelf);
router.use((error, _request, response, next) => {
  // Express can reject malformed path encoding before invoking authentication.
  response.set('Cache-Control', 'no-store');
  return next(error);
});

export default router;
