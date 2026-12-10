import { Router } from 'express';
import { getBook, getBookCopies, getBooks, getCopies, getCopy } from '../controllers/inventory.controller.js';

const router = Router();

router.get('/books', getBooks);
router.get('/books/:bookId', getBook);
router.get('/books/:bookId/copies', getBookCopies);
router.get('/copies', getCopies);
router.get('/copies/:copyId', getCopy);

export default router;
