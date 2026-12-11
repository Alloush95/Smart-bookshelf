import { Router } from 'express';
import {
  getBorrowing, getBorrowingHistory, getPendingBorrowings, postBorrowingConfirmation,
} from '../controllers/borrowing.controller.js';

const router = Router();

router.get('/borrowings/pending', getPendingBorrowings);
router.get('/borrowings/history', getBorrowingHistory);
router.get('/borrowings/:borrowingId', getBorrowing);
router.post('/borrowings/:borrowingId/confirm', postBorrowingConfirmation);

export default router;
