import { Router } from 'express';
import {
  getBook, getBookcase, getBookcases, getBookCopies, getBooks, getCopies, getCopy, getCopyLocation,
  getSection, getSectionCopies, postCopyLocate,
} from '../controllers/inventory.controller.js';

const router = Router();

router.get('/books', getBooks);
router.get('/books/:bookId', getBook);
router.get('/books/:bookId/copies', getBookCopies);
router.get('/copies', getCopies);
router.get('/copies/:copyId', getCopy);
router.get('/copies/:copyId/location', getCopyLocation);
router.post('/copies/:copyId/locate', postCopyLocate);
router.get('/bookcases', getBookcases);
router.get('/bookcases/:bookcaseId', getBookcase);
router.get('/sections/:sectionId', getSection);
router.get('/sections/:sectionId/copies', getSectionCopies);

export default router;
