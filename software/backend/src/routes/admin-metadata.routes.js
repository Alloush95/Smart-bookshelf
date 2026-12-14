import express from 'express';
import { postBookMetadata, patchBookMetadata } from '../controllers/admin-book.controller.js';
import { postBookcaseMetadata, patchBookcaseMetadata } from '../controllers/admin-bookcase.controller.js';
import { postShelf, patchShelf } from '../controllers/admin-shelf.controller.js';
import { removeBookcase, removeShelf } from '../controllers/admin-hierarchy-deletion.controller.js';
import { patchSectionHold } from '../controllers/admin-section.controller.js';
import { authenticateAdmin } from '../middleware/admin-auth.js';
import { parseAdminMetadata } from '../middleware/admin-json.js';
import { patchAdminCopy, postAdminCopyArchive } from '../controllers/admin-operations.controller.js';

const router = express.Router();
const parseBook = parseAdminMetadata('Book');
const parseBookcase = parseAdminMetadata('Bookcase');
const parseSection = parseAdminMetadata('Section', (key, value, context) =>
  key === 'maxWeightGrams' && typeof value === 'number' &&
    !/^(0|[1-9]\d{0,8})(\.\d{1,3})?$/.test(context?.source) ? NaN : value);
const parseShelf = parseAdminMetadata('Shelf', (key, value, context) =>
  // Validate the literal before a fraction can round to an integer.
  key === 'shelfNumber' && typeof value === 'number' && !/^[1-9]\d{0,9}$/.test(context?.source) ? NaN : value);
router.post('/books', authenticateAdmin, parseBook, postBookMetadata);
router.patch('/books/:bookId', authenticateAdmin, parseBook, patchBookMetadata);
router.post('/bookcases', authenticateAdmin, parseBookcase, postBookcaseMetadata);
router.patch('/bookcases/:bookcaseId', authenticateAdmin, parseBookcase, patchBookcaseMetadata);
router.post('/bookcases/:bookcaseId/shelves', authenticateAdmin, parseShelf, postShelf);
router.patch('/shelves/:shelfId', authenticateAdmin, parseShelf, patchShelf);
router.patch('/sections/:sectionId', authenticateAdmin, parseSection, patchSectionHold);
const parseCopy = parseAdminMetadata('Copy');
router.patch('/copies/:copyId', authenticateAdmin, parseCopy, patchAdminCopy);
router.post('/copies/:copyId/archive', authenticateAdmin, parseCopy, postAdminCopyArchive);
router.delete('/bookcases/:bookcaseId', authenticateAdmin, removeBookcase);
router.delete('/shelves/:shelfId', authenticateAdmin, removeShelf);
router.use((error, _request, response, next) => {
  // Express can reject malformed path encoding before invoking authentication.
  response.set('Cache-Control', 'no-store');
  return next(error);
});

export default router;
