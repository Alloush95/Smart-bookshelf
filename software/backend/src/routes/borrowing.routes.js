import { Router } from 'express';
import { getPendingBorrowings } from '../controllers/borrowing.controller.js';

const router = Router();

router.get('/borrowings/pending', getPendingBorrowings);

export default router;
