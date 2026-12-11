import { Router } from 'express';
import { getBorrowing, getPendingBorrowings } from '../controllers/borrowing.controller.js';

const router = Router();

router.get('/borrowings/pending', getPendingBorrowings);
router.get('/borrowings/:borrowingId', getBorrowing);

export default router;
