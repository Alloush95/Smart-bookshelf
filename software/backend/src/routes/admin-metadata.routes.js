import express from 'express';
import { postBookMetadata, patchBookMetadata } from '../controllers/admin-book.controller.js';
import { postBookcaseMetadata, patchBookcaseMetadata } from '../controllers/admin-bookcase.controller.js';
import { authenticateAdmin } from '../middleware/admin-auth.js';
import { sendError } from '../middleware/error-handler.js';

const router = express.Router();
const utf8 = new TextDecoder('utf-8', { fatal: true });
const parse = express.json({
  limit: '8kb',
  inflate: false,
  verify(_request, _response, bytes, encoding) {
    if (encoding !== 'utf-8') throw new Error('Expected UTF-8.');
    utf8.decode(bytes);
  },
});

function parseMetadata(resource) {
  return (request, response, next) => parse(request, response, (error) => {
    if (error?.status === 415 || error?.type === 'entity.verify.failed') {
      return sendError(response, 400, 'VALIDATION_ERROR', `${resource} metadata requires uncompressed UTF-8 JSON.`);
    }
    return next(error);
  });
}

const parseBook = parseMetadata('Book');
const parseBookcase = parseMetadata('Bookcase');
router.post('/books', authenticateAdmin, parseBook, postBookMetadata);
router.patch('/books/:bookId', authenticateAdmin, parseBook, patchBookMetadata);
router.post('/bookcases', authenticateAdmin, parseBookcase, postBookcaseMetadata);
router.patch('/bookcases/:bookcaseId', authenticateAdmin, parseBookcase, patchBookcaseMetadata);
router.use((error, _request, response, next) => {
  // Express can reject malformed path encoding before invoking authentication.
  response.set('Cache-Control', 'no-store');
  return next(error);
});

export default router;
