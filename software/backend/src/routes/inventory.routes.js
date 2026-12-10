import { Router } from 'express';
import { getBook, getBookCopies, getBooks } from '../controllers/inventory.controller.js';

const router = Router();

router.get('/books', getBooks);
router.get('/books/:bookId', getBook);
router.get('/books/:bookId/copies', getBookCopies);

export default router;
